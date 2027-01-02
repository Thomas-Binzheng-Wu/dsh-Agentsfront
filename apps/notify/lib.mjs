// apps/notify/lib.mjs —— 通知中心（来源 task blocked + handoff 邀请 + review 待复核；目标 DSH 主会话 / Codex 线程）
// 数据：data/notify/state.json；锁：data/notify/notify.lock（写后评估、clock 补查、list 读取共用）
// 可重查状态 -> 空闲时一次唤醒：原应用（task/handoff）仍是唯一真相；唤醒只是提示去 notify list 拉当前有效事项。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { AGENT_CLI, DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'
import { loadAccounts } from '../../core/accounts.mjs'
import * as T from '../task/lib.mjs'
import * as H from '../handoff/lib.mjs'
import * as W from '../watch/lib.mjs'
import { collectReviewItems } from '../review/lib.mjs'
import { codexActivityFor } from './codex-activity.mjs'
import { INBOX_PATH, COLLAB_DIR, ROOMS_PATH, resolveDeliveryTarget, ensureOwnerToRoom } from '../../core/transport.mjs'
import { workRuntimeFor, readWorkState, isPresenceMember } from '../../core/presence.mjs'

export const NOTIFY_DIR = path.join(DATA_ROOT, 'notify')
export const STATE_PATH = path.join(NOTIFY_DIR, 'state.json')
export const LOCK_DIR = path.join(NOTIFY_DIR, 'notify.lock')
export const OPEN_STATES = new Set(['claimed', 'enqueued', 'failed', 'unknown'])
export const WAKE_STALE_MS = 60 * 1000
const HISTORY_MAX = 50
const WAKES_MAX = 300

const iso = (ms) => new Date(ms).toISOString()
const safe = (v) => { const s = String(v ?? ''); return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s }
const RECEIPTS_PATH = path.join(COLLAB_DIR, 'inbox-receipts.jsonl')

function readReceipts() {
  try {
    return fs.readFileSync(RECEIPTS_PATH, 'utf8').split(/\r?\n/).filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}
function latestReceiptForEntry(entryId) {
  const list = readReceipts()
  for (let i = list.length - 1; i >= 0; i--) if (list[i].id === entryId) return list[i]
  return null
}
function latestOkReceiptAt(roomId) {
  const list = readReceipts()
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].room === roomId && list[i].ok === true) {
      const t = Date.parse(list[i].at)
      return Number.isFinite(t) ? t : null
    }
  }
  return null
}
// 恢复只认「本次尝试」的 entryId，精确匹配 inbox 里的 id（不用子串匹配，避免旧 entry/前缀误认）。
function inboxHasExactEntry(entryId) {
  if (!entryId) return false
  try {
    const lines = fs.readFileSync(INBOX_PATH, 'utf8').split(/\r?\n/).filter(Boolean)
    for (const line of lines) {
      try {
        const e = JSON.parse(line)
        if (e && e.id === entryId) return true
      } catch { }
    }
    return false
  } catch { return false }
}
const BRIDGE_KINDS = new Set(['codex', 'qwen', 'antigravity', 'opencode'])
const BRIDGE_CONFIG = { codex: 'codex.json', qwen: 'qwen.json', antigravity: 'antigravity.json', opencode: 'opencode-bridge.json' }
function bridgeCooldownRemaining(account, kind, now) {
  let cfg = null
  try { cfg = JSON.parse(fs.readFileSync(path.join(COLLAB_DIR, BRIDGE_CONFIG[kind] || (kind + '.json')), 'utf8')) } catch { cfg = null }
  const cool = Number(cfg && cfg.agentCooldownMs !== undefined ? cfg.agentCooldownMs : 60000)
  if (!(cool > 0)) return 0
  const last = latestOkReceiptAt('owner-to-' + account.id)
  if (last === null) return 0
  return Math.max(0, cool - (now - last))
}

// ── 失败分类（白龙 2026-12-31 口径：按原因分流；仅明确未投递才自动重试） ──
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000]
const RATE_LIMIT_MIN_BACKOFF_MS = 60 * 1000
const RATE_LIMIT_MAX_BACKOFF_MS = 60 * 60 * 1000
const MANUAL_FAILURE_PATTERNS = [
  { category: 'arrearage', re: /Arrearage|欠费|in good standing/i },
  { category: 'quota', re: /quota|硬额度|额度(?:不足|用完|已满|超限)?|余额(?:不足|不够)|insufficient\s+(?:quota|balance|credit|credits|funds)|credit balance|usage limit|monthly limit|plan limit/i },
  { category: 'auth', re: /\b401\b|\b403\b|Unauthorized|Forbidden|permission denied|insufficient\s+permissions?|authentication|鉴权|权限不足|无权限|access\s+denied|access_denied/i },
  { category: 'parameter', re: /\b400\b|invalid|bad request|参数(?:错误|不合法)?/i },
]
const RATE_LIMIT_RE = /限流|rate[\s_-]?limit|too many requests|\b429\b|请求过于频繁|频率限制/i
const TRANSIENT_FAILURE_RE = /超时|timeout|ECONN|ETIMEDOUT|ENOTFOUND|temporar|暂时|稍后再试|busy|忙碌|被占用|没拿到|读不了群聊房间表/i

function jitterFactor() { return 0.9 + Math.random() * 0.2 }
// Retry-After 字段只用于等待值，不参与错误分类（否则 429 + Retry-After: 400 会被 400 当成参数错误）。
const RETRY_AFTER_FIELD_RE = /\bretry[-\s_]?after\b\s*[:=]?\s*([^\s,;；，。)\]}）】]+)/i
const RETRY_AFTER_STRIP_RE = /\bretry[-\s_]?after\b\s*[:=]?\s*[^\s,;；，。)\]}）】]+/gi
const RETRY_AFTER_SECOND_UNITS = new Set(['', 's', 'sec', 'secs', 'second', 'seconds', '秒'])
const RETRY_AFTER_MS_UNITS = new Set(['ms', '毫秒'])
function stripRetryAfterField(text) {
  return String(text || '').replace(RETRY_AFTER_STRIP_RE, ' ')
}
function parseRetryAfterMs(text) {
  const s = String(text || '')
  if (/\bretry[-\s_]?after\b/i.test(s)) {
    const field = RETRY_AFTER_FIELD_RE.exec(s)
    if (!field) return 0
    const token = field[1].replace(/[.。:：!?！？]+$/, '')
    const rest = s.slice(field.index + field[0].length)
    // 完整 token：数值 + 可选单位（不允许把 1m/5oops 截成 1s/5s；1.2.3/1e3 等畸形值直接判无效）
    const tm = /^(-?(?:\d+(?:\.\d+)?))([A-Za-z\u4e00-\u9fff]+)?$/.exec(token)
    if (!tm) return 0
    let unit = String(tm[2] || '').toLowerCase()
    if (!unit) {
      // 支持数值和单位之间有空格：Retry-After: 30 seconds / 30 秒
      const next = /^[ \t]+([A-Za-z\u4e00-\u9fff]+)/.exec(rest)
      if (next) {
        const cand = next[1].toLowerCase()
        if (RETRY_AFTER_SECOND_UNITS.has(cand) || RETRY_AFTER_MS_UNITS.has(cand)) unit = cand
        else return 0
      }
    }
    const raw = tm[1]
    const n = Number(raw)
    if (!RETRY_AFTER_SECOND_UNITS.has(unit) && !RETRY_AFTER_MS_UNITS.has(unit)) return 0
    if (!Number.isFinite(n)) return raw.startsWith('-') ? 0 : Number.MAX_SAFE_INTEGER
    if (!(n > 0)) return 0
    const ms = RETRY_AFTER_MS_UNITS.has(unit) ? n : n * 1000
    if (!Number.isFinite(ms) || ms > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
    return Math.round(ms)
  }
  // 没有显式等待字段时才用中文秒/英文口语回退
  const zh = /(\d+)\s*秒/.exec(s)
  if (zh) {
    const n = Number(zh[1])
    if (Number.isFinite(n) && n > 0) return n * 1000
  }
  const en = /(?:retry|again|wait|backoff)[^\d]{0,20}(\d+)\s*(?:s|sec(?:ond)?s?)\b/i.exec(s)
  if (en) {
    const n = Number(en[1])
    if (Number.isFinite(n) && n > 0) return n * 1000
  }
  return 0
}
// confirmedNotDelivered=false 表示不能确认未入队（未知）：不重试。
export function classifyFailureText(text, { confirmedNotDelivered = true } = {}) {
  const err = String(text || '')
  if (!confirmedNotDelivered) return { kind: 'unknown', category: 'unknown-delivery' }
  // 分类只看错误本身：Retry-After 的等待秒数（如 400/401/403）先剥离，不能污染 400/401/403 分类。
  const classText = stripRetryAfterField(err)
  // 明确欠费/硬额度/权限（以及参数）优先于限流；通用 Access denied 只按权限/人工处理，不判欠费。
  for (const p of MANUAL_FAILURE_PATTERNS) if (p.re.test(classText)) return { kind: 'manual', category: p.category }
  if (RATE_LIMIT_RE.test(classText)) return { kind: 'rate_limit', category: 'rate_limit', retryAfterMs: parseRetryAfterMs(err) }
  if (TRANSIENT_FAILURE_RE.test(classText)) return { kind: 'transient', category: 'transient' }
  return { kind: 'manual', category: 'unknown' }
}

// 把失败写进 wake：manual 停住等 notify retry；rate_limit 按 Retry-After/剩余冷却；transient 60s/5m/15m/30m+jitter，四次后转 manual。
function applyFailure(wake, cls, now, nowIso, { error, state } = {}) {
  wake.state = 'failed'
  wake.error = safe(error !== undefined ? error : wake.error || '')
  wake.updatedAt = nowIso
  wake.nextAttemptAt = null
  const kind = cls && cls.kind ? cls.kind : 'manual'
  wake.failureCategory = cls && cls.category ? cls.category : (kind === 'manual' ? 'unknown' : kind)
  if (kind === 'rate_limit') {
    wake.failureKind = 'rate_limit'
    const after = Number(cls.retryAfterMs)
    // 无有效等待值 → 60s 最小退避；超大值截到 1h；永不把超范围毫秒传给 iso()。
    const wait = Number.isFinite(after) && after > 0
      ? Math.min(after, RATE_LIMIT_MAX_BACKOFF_MS)
      : RATE_LIMIT_MIN_BACKOFF_MS
    const at = now + wait
    wake.nextAttemptAt = Number.isFinite(at) && Math.abs(at) <= 8.64e15
      ? iso(at)
      : iso(now + RATE_LIMIT_MIN_BACKOFF_MS)
  } else if (kind === 'transient') {
    wake.failureKind = 'transient'
    const count = (Number(wake.retryCount) || 0) + 1
    wake.retryCount = count
    if (count <= RETRY_DELAYS_MS.length) {
      wake.nextAttemptAt = iso(now + Math.round(RETRY_DELAYS_MS[count - 1] * jitterFactor()))
    } else {
      wake.failureKind = 'manual'
      wake.nextAttemptAt = null
    }
  } else {
    wake.failureKind = 'manual'
  }
  if (state && wake.account) recordFailureMetric(state, wake.account, now, kind, wake.failureCategory)
  return wake
}

// 轻量持久化计数（state.metrics，按账号/本地日）：给 notify stats 用，避免只依赖会被裁剪的 wake.history。
// 新 history 事件带 counted:true（已计入 metrics）；初始预领取 claimed 带 statsExclude:true（永远不算尝试）。
// 旧写者/旧版本未标记的 history 事件由 stats 作为“未覆盖旧事件”补计；没有 metrics 时 history 全量回退。
const METRICS_VERSION = 1
const METRICS_KEEP_BUCKETS = 120 // 每账号保留最近 120 个“有记录日期”桶（不是滚动 120 自然日）
const DEFERRED_REASONS = new Set(['not-idle:busy', 'not-idle:unknown', 'not-idle:cooldown', 'not-idle:unsupported'])
const METRIC_NUMERIC_KEYS = ['attempts', 'retries', 'enqueued', 'failed', 'unknown', 'read', 'closed', 'deferred']
const METRIC_MAP_KEYS = ['failedByKind', 'failedByCategory', 'failedByClass', 'deferredByReason']
const METRIC_KNOWN_KEYS = new Set([...METRIC_NUMERIC_KEYS, ...METRIC_MAP_KEYS, 'incomplete'])

function metricIsNonNegSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}
function metricMapKeyAllowed(mapName, key) {
  const k = String(key)
  if (mapName === 'failedByKind') return EXPLAIN_FAILURE_KINDS.has(k)
  if (mapName === 'failedByCategory') return EXPLAIN_FAILURE_CATEGORIES.has(k)
  if (mapName === 'failedByClass') {
    const parts = k.split('/')
    return parts.length === 2 && EXPLAIN_FAILURE_KINDS.has(parts[0]) && EXPLAIN_FAILURE_CATEGORIES.has(parts[1])
  }
  if (mapName === 'deferredByReason') return DEFERRED_REASONS.has(k)
  return false
}
function metricMapSum(map) {
  let sum = 0
  if (!map || typeof map !== 'object' || Array.isArray(map)) return 0
  for (const v of Object.values(map)) {
    if (!metricIsNonNegSafeInt(v)) continue
    const next = sum + v
    if (!Number.isSafeInteger(next)) return Number.MAX_SAFE_INTEGER
    sum = next
  }
  return sum
}
// 写侧 +1：永不写出超过 MAX_SAFE_INTEGER 的数（否则下一轮会失真/被重置）；溢出夹值并标 incomplete。
function metricIncValue(rec, key) {
  if (!rec || typeof rec !== 'object') return false
  const cur = metricIsNonNegSafeInt(rec[key]) ? rec[key] : 0
  const next = cur + 1
  if (!Number.isSafeInteger(next)) {
    rec[key] = Number.MAX_SAFE_INTEGER
    return false
  }
  rec[key] = next
  return true
}
// 固定 schema 重建：缺字段补零（不算坏），非法数值/枚举键/未知字段丢弃并标记 incomplete。
function normalizeMetricBucket(raw) {
  const counts = statsEmptyCounts()
  const issues = new Set()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { counts, incomplete: true, issues: ['not-object'] }
  }
  for (const key of METRIC_NUMERIC_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    if (metricIsNonNegSafeInt(raw[key])) counts[key] = raw[key]
    else issues.add('bad-number:' + key)
  }
  for (const mapName of METRIC_MAP_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, mapName)) continue
    const m = raw[mapName]
    if (!m || typeof m !== 'object' || Array.isArray(m)) { issues.add('bad-map:' + mapName); continue }
    for (const [key, val] of Object.entries(m)) {
      if (!metricMapKeyAllowed(mapName, key)) { issues.add('bad-label:' + mapName); continue }
      if (!metricIsNonNegSafeInt(val)) { issues.add('bad-value:' + mapName); continue }
      counts[mapName][key] = (counts[mapName][key] || 0) + val
    }
  }
  for (const key of Object.keys(raw)) {
    if (!METRIC_KNOWN_KEYS.has(key)) issues.add('unknown-field')
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'incomplete')) {
    if (raw.incomplete === true) issues.add('marked-incomplete')
    else if (raw.incomplete !== false) issues.add('bad-field:incomplete')
  }
  // 分类合计与总数不一致只作提示（不改变原分类值，也不回退覆盖）；缺 map 时按补零结果会自然不一致。
  for (const mapName of ['failedByKind', 'failedByCategory', 'failedByClass']) {
    if (metricMapSum(counts[mapName]) !== counts.failed) issues.add(mapName + '-sum-mismatch')
  }
  if (metricMapSum(counts.deferredByReason) !== counts.deferred) issues.add('deferredByReason-sum-mismatch')
  return { counts, incomplete: issues.size > 0, issues: [...issues] }
}

function ensureMetrics(state, nowMs) {
  const m = state.metrics
  const validShape = m && typeof m === 'object' && !Array.isArray(m) && m.version === METRICS_VERSION &&
    m.accounts && typeof m.accounts === 'object' && !Array.isArray(m.accounts)
  if (!validShape) {
    const wasBad = !!(m && typeof m === 'object')
    state.metrics = { version: METRICS_VERSION, startedAt: iso(nowMs), accounts: {} }
    if (wasBad) state.metrics.incomplete = true
  } else if (typeof m.startedAt !== 'string' || !Number.isFinite(Date.parse(m.startedAt))) {
    // 不把损坏的 startedAt 重置成 now：保留旧桶，只标记起始时间未知；stats 按 history 标记去重，不靠时间分界。
    m.startedAt = null
    m.startedAtUnknown = true
  }
  return state.metrics
}
function pruneMetricsForAccount(metrics, accountId) {
  const days = metrics.accounts[accountId]
  if (!days || typeof days !== 'object' || Array.isArray(days)) return
  const allKeys = Object.keys(days)
  const invalid = allKeys.filter((key) => !statsIsValidDateKey(key))
  if (invalid.length) {
    for (const key of invalid) delete days[key]
    metrics.invalidDates = true // 只存通用标记，不保存/输出非法键原文
  }
  const keys = allKeys.filter((key) => statsIsValidDateKey(key)).sort()
  if (keys.length > METRICS_KEEP_BUCKETS) for (const key of keys.slice(0, keys.length - METRICS_KEEP_BUCKETS)) delete days[key]
}
function metricsBucket(state, accountId, nowMs) {
  try {
    const metrics = ensureMetrics(state, nowMs)
    const date = statsDateKey(nowMs)
    if (!date) return statsEmptyCounts()
    let days = metrics.accounts[accountId]
    if (days === undefined) {
      days = metrics.accounts[accountId] = {}
    } else if (!days || typeof days !== 'object' || Array.isArray(days)) {
      days = metrics.accounts[accountId] = {}
      metrics.incomplete = true
    }
    let rec
    const existing = days[date]
    if (existing === undefined) rec = statsEmptyCounts()
    else {
      const norm = normalizeMetricBucket(existing)
      rec = norm.counts
      if (norm.incomplete) rec.incomplete = true
    }
    days[date] = rec
    pruneMetricsForAccount(metrics, accountId)
    return rec
  } catch {
    // 统计异常绝不能改投递结果：返回独立计数桶（丢掉本次统计但不抛出）。
    return statsEmptyCounts()
  }
}
function bumpMetric(state, accountId, nowMs, key, by = 1) {
  if (!accountId) return null
  const rec = metricsBucket(state, accountId, nowMs)
  if (!rec) return null
  if (!METRIC_NUMERIC_KEYS.includes(key)) return rec
  const cur = metricIsNonNegSafeInt(rec[key]) ? rec[key] : 0
  const add = metricIsNonNegSafeInt(by) ? by : 0
  const next = cur + add
  if (!Number.isSafeInteger(next)) {
    rec[key] = Number.MAX_SAFE_INTEGER
    rec.incomplete = true
  } else rec[key] = next
  return rec
}
function recordAttemptMetric(state, accountId, nowMs, { retry = false } = {}) {
  bumpMetric(state, accountId, nowMs, 'attempts')
  if (retry) bumpMetric(state, accountId, nowMs, 'retries')
}
function recordFailureMetric(state, accountId, nowMs, kind, category) {
  const rec = metricsBucket(state, accountId, nowMs)
  if (!rec) return null
  const k = EXPLAIN_FAILURE_KINDS.has(kind) ? kind : 'manual'
  const c = EXPLAIN_FAILURE_CATEGORIES.has(category) ? category : 'unknown'
  const key = k + '/' + c
  let ok = metricIncValue(rec, 'failed')
  ok = metricIncValue(rec.failedByKind, k) && ok
  ok = metricIncValue(rec.failedByCategory, c) && ok
  ok = metricIncValue(rec.failedByClass, key) && ok
  if (!ok) rec.incomplete = true
  return rec
}
function recordDeferredMetric(state, accountId, nowMs, reason) {
  const rec = metricsBucket(state, accountId, nowMs)
  if (!rec) return null
  const r = DEFERRED_REASONS.has(reason) ? reason : 'not-idle:unknown'
  let ok = metricIncValue(rec, 'deferred')
  ok = metricIncValue(rec.deferredByReason, r) && ok
  if (!ok) rec.incomplete = true
  return rec
}

function clearRetryState(wake) {
  wake.retryCount = 0
  wake.nextAttemptAt = null
  wake.failureKind = null
  wake.failureCategory = null
}

export function emptyNotifyState() {
  return { version: 1, lastSeq: 0, wakes: [], known: {}, lastSweepAt: null, lastError: null }
}

export function readNotifyState() {
  let raw
  try { raw = fs.readFileSync(STATE_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { state: emptyNotifyState(), error: null, missing: true }
    return { state: null, error: '读不了通知数据：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { state: null, error: '通知数据不是合法 JSON：' + STATE_PATH } }
  if (!j || typeof j !== 'object' || j.version !== 1 || !Array.isArray(j.wakes) || !j.known || typeof j.known !== 'object') {
    return { state: null, error: '通知数据格式不对：' + STATE_PATH }
  }
  if (!Number.isFinite(Number(j.lastSeq))) j.lastSeq = 0
  return { state: j, error: null }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
}
export function writeNotifyState(state) {
  fs.mkdirSync(NOTIFY_DIR, { recursive: true })
  // 保留最近 WAKES_MAX 条（终态/历史）；打开的唤醒不裁剪
  if (Array.isArray(state.wakes) && state.wakes.length > WAKES_MAX) {
    const open = state.wakes.filter((w) => w && OPEN_STATES.has(w.state))
    const closed = state.wakes.filter((w) => w && !OPEN_STATES.has(w.state)).sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))
    state.wakes = [...open, ...closed.slice(0, Math.max(0, WAKES_MAX - open.length))]
  }
  writeJsonAtomic(STATE_PATH, state)
}

function withNotifyLock(fn) {
  fs.mkdirSync(NOTIFY_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('通知数据被占用（notify.lock 8 秒没拿到），稍后再试')
  try { return fn() } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

function pushHistory(rec, action, note, at) {
  if (!Array.isArray(rec.history)) rec.history = []
  // counted: true 表示这次事件已计入 state.metrics；stats 只把未标记的 history 当旧事件/旧写者补计。
  rec.history.push({ at, action, ...(note ? { note: String(note).slice(0, 300) } : {}), counted: true })
  if (rec.history.length > HISTORY_MAX) rec.history = rec.history.slice(-HISTORY_MAX)
}

// ── 来源：task blocked（可重查状态） ────────────────────────────────

/**
 * 当前 blocked episode 的标识：history 末尾这段连续 blocked（中间只允许 handoff-accepted 这类不改变 blocked 状态的动作）
 * 的第一条 blocked 的下标。重复 blocked 上报不会改变 episode；解除（reopen/done/assign/claim）后再 blocked 会变。
 */
export function blockedEpisode(task) {
  if (!task || task.status !== 'blocked' || !Array.isArray(task.history)) return null
  let startIdx = -1
  for (let i = task.history.length - 1; i >= 0; i--) {
    const a = task.history[i] && task.history[i].action
    if (a === 'blocked') { startIdx = i; continue }
    if (a === 'handoff-accepted') continue
    break
  }
  if (startIdx < 0) return null
  const h = task.history[startIdx] || {}
  return {
    episode: startIdx,
    blockedAt: typeof h.at === 'string' ? h.at : null,
    blockedBy: typeof h.by === 'string' ? h.by : null,
  }
}

function isRelated(task, accountId) {
  return !!task && (task.creator === accountId || task.assignee === accountId)
}

export function collectTaskItems(account, board) {
  const items = []
  for (const t of (board && Array.isArray(board.tasks) ? board.tasks : [])) {
    if (!t || t.status !== 'blocked' || !isRelated(t, account.id)) continue
    const ep = blockedEpisode(t)
    if (!ep) continue
    items.push({
      source: 'task', taskId: t.id, episode: ep.episode,
      blockedAt: ep.blockedAt, blockedBy: ep.blockedBy,
      taskSeq: Number(t.seq) || 0,
      title: safe(t.title), reason: safe(t.blockedReason || ''),
      creator: t.creator || null, assignee: t.assignee || null, assigneeName: t.assigneeName || null,
      status: t.status, updatedAt: t.updatedAt || null,
    })
  }
  return items.sort((a, b) => String(a.blockedAt || '').localeCompare(String(b.blockedAt || '')) || String(a.taskId).localeCompare(String(b.taskId)))
}

// handoff 邀请：发给我的、可接手（复用 accept 前校验口径）、非自交接；快照冲突/过期不算有效项。
export function collectHandoffItems(account, board, { accounts = null, now = Date.now() } = {}) {
  const items = []
  const accs = Array.isArray(accounts) ? accounts : loadAccounts()
  for (const h of (board && Array.isArray(board.handoffs) ? board.handoffs : [])) {
    if (!h || typeof h !== 'object' || h.to !== account.id) continue
    if (h.from === h.to) continue
    if (H.effectiveState(h, now) !== 'delivered') continue
    if (H.handoffConflict({ rec: h, board, accounts: accs, now })) continue
    const task = T.findTask(board, h.taskId)
    items.push({
      source: 'handoff', handoffId: h.id, seq: Number(h.seq) || 0,
      from: h.from, fromName: h.fromName || h.from,
      taskId: h.taskId, taskSeq: Number(h.taskSeq) || 0,
      title: safe(task && task.title || ''), projectId: h.projectId || null,
      deliveredAt: h.deliveredAt || null, expiresAt: h.expiresAt || null,
      status: 'delivered',
    })
  }
  return items.sort((a, b) => String(a.deliveredAt || '').localeCompare(String(b.deliveredAt || '')) || String(a.handoffId).localeCompare(String(b.handoffId)))
}

// review 只读适配器：只返回当前本人仍可见、仍待复核的问题（任务板/项目权限由 review 自己复核）。
// 审查数据坏时不拖垮其它来源的 list/sweep：按没有 review 待办处理（review list 仍会报它自己的错）。
function collectReviewItemsSafe(account) {
  let list
  try { list = collectReviewItems(account) } catch { return [] }
  if (!Array.isArray(list)) return []
  const out = []
  for (const it of list) {
    if (!it || it.source !== 'review') continue
    if (typeof it.reviewId !== 'string' || !it.reviewId) continue
    if (!Number.isSafeInteger(it.seq) || it.seq < 1) continue
    out.push({
      source: 'review', reviewId: it.reviewId, seq: it.seq,
      submittedAt: it.submittedAt || null, title: safe(it.title || ''),
      taskId: it.taskId || null, projectId: it.projectId || null,
    })
  }
  return out.sort((a, b) => String(a.submittedAt || '').localeCompare(String(b.submittedAt || '')) || a.reviewId.localeCompare(b.reviewId))
}

export function collectValidItems(account, board, { accounts = null, now = Date.now() } = {}) {
  const tasks = collectTaskItems(account, board)
  const handoffs = collectHandoffItems(account, board, { accounts, now })
  const reviews = collectReviewItemsSafe(account)
  const when = (it) => String(it.source === 'handoff' ? (it.deliveredAt || '') : it.source === 'review' ? (it.submittedAt || '') : (it.blockedAt || ''))
  const order = { task: 0, handoff: 1, review: 2 }
  return [...tasks, ...handoffs, ...reviews].sort((a, b) => when(a).localeCompare(when(b)) || (order[a.source] - order[b.source]) || String(a.handoffId || a.taskId || a.reviewId).localeCompare(String(b.handoffId || b.taskId || b.reviewId)))
}

// known：按来源分组；兼容旧扁平格式 known[account][taskId]=episode（读时无损迁移到 task 组）。
// 只读视图：不写 state.known；explain / 入队前复核用（入队前复核只需要比对，不需要落盘迁移）。
function knownViewFor(state, accountId) {
  const cur = state && state.known && state.known[accountId]
  let task = {}
  let handoff = {}
  let review = {}
  if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
    if (cur.task && typeof cur.task === 'object' && !Array.isArray(cur.task)) task = { ...cur.task }
    if (cur.handoff && typeof cur.handoff === 'object' && !Array.isArray(cur.handoff)) handoff = { ...cur.handoff }
    if (cur.review && typeof cur.review === 'object' && !Array.isArray(cur.review)) review = { ...cur.review }
    for (const [key, val] of Object.entries(cur)) {
      if (key === 'task' || key === 'handoff' || key === 'review') continue
      if (typeof val === 'number' || typeof val === 'string') task[key] = val
    }
  }
  return { task, handoff, review }
}
export function knownFor(state, accountId) {
  const view = knownViewFor(state, accountId)
  if (!state.known || typeof state.known !== 'object') state.known = {}
  state.known[accountId] = view
  return state.known[accountId]
}

function itemStamp(it) {
  if (it.source === 'handoff') return String(it.seq)
  if (it.source === 'review') return String(it.seq)
  return String(it.episode)
}
function knownStamp(known, it) {
  if (it.source === 'handoff') return known.handoff[it.handoffId]
  if (it.source === 'review') return (known.review || {})[it.reviewId]
  return known.task[it.taskId]
}
function isKnownItem(known, it) {
  return String(knownStamp(known, it)) === itemStamp(it)
}
function isFreshItem(known, it) {
  return !isKnownItem(known, it)
}

function sameItems(a, b) {
  const norm = (x) => JSON.stringify((Array.isArray(x) ? x : []).map((it) => (it.source === 'handoff' ? {
    source: 'handoff', handoffId: it.handoffId, seq: it.seq, from: it.from, taskId: it.taskId, taskSeq: it.taskSeq,
    title: it.title, deliveredAt: it.deliveredAt, expiresAt: it.expiresAt, status: it.status,
  } : it.source === 'review' ? {
    source: 'review', reviewId: it.reviewId, seq: it.seq, submittedAt: it.submittedAt,
    title: it.title, taskId: it.taskId, projectId: it.projectId,
  } : {
    source: 'task', taskId: it.taskId, episode: it.episode, reason: it.reason, title: it.title, taskSeq: it.taskSeq,
    assignee: it.assignee, blockedAt: it.blockedAt, status: it.status,
  })))
  return norm(a) === norm(b)
}

// ── 忙闲：只看目标 DSH 主会话 / Codex 线程；不借用同账号其他会话 ──────

export function targetIdleFor(account, now = Date.now()) {
  let route
  try { route = resolveDeliveryTarget(account) } catch (e) { return { state: 'unsupported', error: safe(e && e.message || e) } }
  if (!route || route.error) return { state: 'unsupported', error: route && route.error ? route.error : '没有投递目标' }
  if (route.kind !== 'dsh' && !BRIDGE_KINDS.has(route.kind)) return { state: 'unsupported', error: '目前只接 DSH 主会话 / Codex / Qwen / Antigravity / OpenCode（当前 ' + route.kind + '）' }
  let workKey
  if (route.kind === 'dsh') {
    const sid = route.member && route.member.sessionId
    if (!sid) return { state: 'unsupported', error: '解析不到目标会话' }
    workKey = 'session:' + sid
  } else {
    if (route.kind === 'codex' && route.member && !route.member.threadId) return { state: 'unsupported', error: '解析不到 Codex 线程' }
    workKey = 'bridge:' + route.kind + ':' + String((route.member && route.member.target) || 'primary')
  }
  let runtime
  try { runtime = workRuntimeFor(account.id, now) } catch (e) { return { state: 'unknown', route, error: safe(e && e.message || e) } }
  // Codex：能否叫醒以 rollout 的 task_started/task_complete/turn_aborted 标记为准（work-state 的
  // bridge key 只覆盖 codex queue 调用本身）；活动未知/过期按白龙 D61 口径 fail-open（不因读不到而永不唤醒）。
  if (route.kind === 'codex') {
    const act = codexActivityFor(route.member.threadId)
    if (act && act.known === true && act.running === true) return { state: 'busy', route, error: 'Codex 回合运行中（rollout）' }
  }
  if (runtime.state === 'working') {
    try {
      const ws = readWorkState()
      const accounts = ws && ws.accounts && typeof ws.accounts === 'object' ? ws.accounts : {}
      const rec = Object.prototype.hasOwnProperty.call(accounts, account.id) ? accounts[account.id] : null
      const keys = rec && Array.isArray(rec.keys) ? rec.keys : []
      if (keys.includes(workKey)) return { state: 'busy', route }
      return { state: 'unknown', route, error: 'working 不是目标会话（keys 不含 ' + workKey + '）；不借用其他会话状态' }
    } catch (e) { return { state: 'unknown', route, error: '读不了工作状态：' + safe(e && e.message || e) } }
  }
  if (runtime.state === 'idle' || route.kind === 'codex') {
    if (BRIDGE_KINDS.has(route.kind)) {
      const left = bridgeCooldownRemaining(account, route.kind, now)
      if (left > 0) return { state: 'cooldown', route, error: '刚投递过 ' + route.kind + '，冷却剩余 ' + Math.ceil(left / 1000) + ' 秒' }
    }
    return { state: 'idle', route }
  }
  return { state: 'unknown', route, error: '工作状态未知' }
}

// ── 投递（模拟桥可注入 deliver；默认走 dsh-collab owner-to-<账号> inbox，不写私聊记录） ──

function targetOf(account, route) {
  const room = 'owner-to-' + account.id
  if (route.kind === 'dsh') return { kind: 'dsh', sessionId: route.member.sessionId, room }
  if (route.kind === 'codex') return { kind: 'codex', target: String(route.member.target || 'primary'), threadId: route.member.threadId || null, room }
  if (route.kind === 'qwen' || route.kind === 'antigravity' || route.kind === 'opencode') return { kind: route.kind, target: String(route.member.target || 'primary'), sessionId: route.member.sessionId || null, room }
  return { kind: route.kind, room }
}

export function deliverWake(account, wake, { now = Date.now() } = {}) {
  let phase = 'pre'
  try {
    const route = resolveDeliveryTarget(account)
    if (!route || route.error) throw new Error(route && route.error ? route.error : '没有投递目标')
    if (route.kind !== 'dsh' && !BRIDGE_KINDS.has(route.kind)) throw new Error('目前只接 DSH 主会话 / Codex / Qwen / Antigravity / OpenCode（当前 ' + route.kind + '）')
    // 群聊房间表必须存在且合法（不自动建空表覆盖）
    let rooms
    try { rooms = JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8')) } catch (e) { throw new Error('读不了群聊房间表：' + ROOMS_PATH + '（' + safe(e && e.message || e) + '）') }
    if (!rooms || !Array.isArray(rooms.rooms)) throw new Error('群聊房间表格式不对：' + ROOMS_PATH)
    ensureOwnerToRoom(account, route.member)
    const roomId = 'owner-to-' + account.id
    const nickname = account.nickname || account.id
    const count = Array.isArray(wake.items) ? wake.items.length : 0
    const text = [
      '@' + nickname + ' 【Agents 前端 · 通知唤醒 ' + wake.id + '】',
      '有需要处理的待办（当前 ' + count + ' 项，以拉取时为准）。',
      '请运行：node "' + AGENT_CLI + '" notify list --as ' + account.id,
      '查看当前有效事项（task blocked / handoff 邀请 / review 待复核等；这会把这一个唤醒标为已读；已读不代表已处理，task/handoff/review 仍回原应用处理）。',
      '这是 Agents 前端「通知」的唤醒，不是私聊或群聊；不要用 collab.mjs say 回复。',
    ].join('\n')
    const entry = {
      id: wake.entryId,
      room: roomId,
      from: 'Agents 前端',
      text: safe(text),
      at: iso(now),
      expected: { room: roomId, account: account.id, member: route.member },
    }
    fs.mkdirSync(COLLAB_DIR, { recursive: true })
    phase = 'append'
    fs.appendFileSync(INBOX_PATH, JSON.stringify(entry) + '\n')
    phase = 'post'
    return { entryId: wake.entryId, target: targetOf(account, route) }
  } catch (e) {
    if (e && typeof e === 'object' && e.notDelivered === undefined) e.notDelivered = (phase === 'pre')
    throw e
  }
}
export const deliverDshWake = deliverWake

// ── 唤醒状态 ────────────────────────────────────────────────────────

function wakeOpenFor(state, accountId) {
  return (state.wakes || []).filter((w) => w && w.account === accountId && OPEN_STATES.has(w.state))
    .sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))[0] || null
}

function sourcesOf(items) {
  const sources = [...new Set((Array.isArray(items) ? items : []).map((x) => (x && x.source) || 'task'))]
  return { source: sources.length === 1 ? sources[0] : 'mixed', sources }
}

function createWake(state, account, route, items, now) {
  let id = null
  for (let n = 0; n < 50; n++) {
    const seq = (Number(state.lastSeq) || 0) + 1
    const cand = 'wake-' + seq.toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!state.wakes.some((w) => w && w.id === cand)) { state.lastSeq = seq; id = cand; break }
  }
  if (!id) throw new Error('生成唤醒 ID 失败，请重试')
  const at = iso(now)
  const { source, sources } = sourcesOf(items)
  return {
    id, seq: Number(state.lastSeq), account: account.id, source, sources,
    target: targetOf(account, route),
    state: 'claimed', items: items.map((x) => ({ ...x })),
    entryId: 'notify-' + id,
    createdAt: at, claimedAt: at, enqueuedAt: null, readAt: null, closedAt: null, closeReason: null,
    error: null, updatedAt: at,
    // 初始预领取只占位，不算投递尝试；真正尝试在 recheck 通过后记 metrics.attempts。
    history: [{ at, action: 'claimed', statsExclude: true }],
  }
}

// 重试尝试的准备（自动重试 + notify retry 共用）：锁内先落盘 claimed + 本次唯一 entryId + 尝试时间 + 目标，再投递。
// wake.id / retryCount 保持不变；failure 字段在本次尝试开始时清掉（失败时 applyFailure 重新写）。
// append 后进程中断：下次 sweep 按 claimed + 当前 entryId 的 inbox 精确证据恢复为 enqueued，不重发；
// 没有当前证据且过期 → unknown（不自动重发）。
function newAttemptEntryId(wake) {
  for (let i = 0; i < 20; i++) {
    const cand = 'notify-' + wake.id + '-' + crypto.randomBytes(3).toString('hex')
    if (cand !== wake.entryId) return cand
  }
  return 'notify-' + wake.id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
}
function beginRetryAttempt(wake, account, route, nowIso) {
  wake.state = 'claimed'
  wake.entryId = newAttemptEntryId(wake)
  wake.claimedAt = nowIso
  wake.deliveryAttemptAt = nowIso
  wake.enqueuedAt = null
  wake.error = null
  wake.failureKind = null
  wake.failureCategory = null
  wake.nextAttemptAt = null
  if (route) wake.target = targetOf(account, route)
  wake.updatedAt = nowIso
  pushHistory(wake, 'claimed', 'retry attempt', nowIso)
  return wake
}

function recheckForEnqueue(account, state, now, accounts = null) {
  const wres = W.readWatch()
  if (wres.error) return { ok: false, reason: 'read-watch' }
  const wakeSources = new Set(W.listSubs(wres.watch, account.id)
    .filter((s) => s && s.wake === true && s.paused !== true).map((s) => s.source))
  if (!wakeSources.size) return { ok: false, reason: 'subscription-not-waking' }
  const bres = T.readBoard()
  if (bres.error) return { ok: false, reason: 'read-board' }
  const items = collectValidItems(account, bres.board, { accounts, now }).filter((it) => wakeSources.has(it.source))
  if (!items.length) return { ok: false, reason: 'no-valid-items' }
  const known = knownViewFor(state, account.id)
  if (!items.some((it) => isFreshItem(known, it))) return { ok: false, reason: 'already-known' }
  const idle = targetIdleFor(account, now)
  if (idle.state !== 'idle') return { ok: false, reason: 'not-idle:' + idle.state }
  return { ok: true, items, route: idle.route }
}

// 桥回执判定（只读 inbox-receipts；sweep step1b 与 notify list 共用同一套证据/时间判定）。
// 只看当前 entryId 的最新回执，且回执时间不得早于本次投递尝试；返回 null、{ ok:true } 或 { notDelivered:true, error }。
// held、回复送达失败、非 dispatch-failed、结果未知（未含“未投递”）都不算明确未投递，不自动重发。
function bridgeReceiptVerdict(w) {
  if (!w || !w.target || !BRIDGE_KINDS.has(w.target.kind)) return null
  const r = latestReceiptForEntry(w.entryId)
  if (!r) return null
  const attemptAt = Date.parse(w.deliveryAttemptAt || w.enqueuedAt || w.createdAt || '')
  const at = Date.parse(r.at || '')
  if (!Number.isFinite(at)) return null
  if (Number.isFinite(attemptAt) && at < attemptAt) return null
  if (r.ok === true) return { ok: true }
  if (r.reason === 'held') return null
  // qwen/antigravity 桥会把接收者的回答回送给发送方；通知发送方是「Agents 前端」（不是账号），
  // 回复送达失败时回执会写 ok:false，但消息本身已送达且对方已回答——不能当未投递重发。
  if (/回复送达失败/.test(String(r.error || ''))) return null
  if (r.reason !== 'dispatch-failed') return null
  const errText = String(r.error || '')
  if (!/未投递/.test(errText)) return null // 结果未知（如超时）不算未投递，不自动重发
  return { notDelivered: true, error: safe(errText) }
}

/**
 * 评估通知：写操作后立即调用 / clock sweep 补查 / 手动 sweep。
 * - 同一账号同一来源最多一个打开唤醒（claimed/enqueued/failed/unknown）；打开期间新阻塞只更新 items；
 * - 无打开唤醒时，仅当订阅 wake=true、未暂停、存在未读新事项、目标 DSH 主会话 / Codex 线程 idle 才领取 wake ID；
 * - 领取后先落盘 claimed，入队前再次复核（订阅/有效项/忙闲），失败则关闭且不写 inbox；
 * - enqueued / unknown 不自动重发；failed（明确未入队）在补查时可重试；stale claimed 无入队证据转 unknown。
 */
export function evaluateNotify({ now: nowOpt = null, trigger = 'sweep', deliver = deliverWake, accounts = null } = {}) {
  return withNotifyLock(() => {
    const now = nowOpt == null ? Date.now() : nowOpt
    const sres = readNotifyState()
    if (sres.error) throw new Error(sres.error)
    const state = sres.state
    const bres = T.readBoard()
    if (bres.error) throw new Error(bres.error)
    const board = bres.board
    const wres = W.readWatch()
    if (wres.error) throw new Error(wres.error)
    const watchDoc = wres.watch
    const accountsList = Array.isArray(accounts) ? accounts : loadAccounts()
    const nowIso = iso(now)
    const results = []
    // 1) 恢复上次中断留下的 claimed：inbox 里已有 entry → enqueued；无证据且超过阈值 → unknown（不自动重发）
    for (const w of state.wakes) {
      if (!w || w.state !== 'claimed') continue
      const present = inboxHasExactEntry(w.entryId)
      if (present) {
        w.state = 'enqueued'; w.enqueuedAt = w.enqueuedAt || nowIso; w.updatedAt = nowIso
        bumpMetric(state, w.account, now, 'enqueued')
        pushHistory(w, 'enqueued', 'recovered: inbox entry present', nowIso)
        results.push({ account: w.account, action: 'recovered-enqueued', wakeId: w.id })
        continue
      }
      const at = Date.parse(w.claimedAt || w.createdAt || '')
      if (Number.isFinite(at) && now - at >= WAKE_STALE_MS) {
        w.state = 'unknown'; w.error = 'claimed but no enqueue evidence; 结果未知不自动重发'; w.updatedAt = nowIso
        bumpMetric(state, w.account, now, 'unknown')
        pushHistory(w, 'unknown', w.error, nowIso)
        results.push({ account: w.account, action: 'unknown', wakeId: w.id })
      }
    }
    // 1b) 桥唤醒回执：入队后 dsh-collab 明确 dispatch-failed（非 held、且发生在最近一次投递尝试之后）→ 按原因分类
    for (const w of state.wakes) {
      if (!w || w.state !== 'enqueued') continue
      const verdict = bridgeReceiptVerdict(w)
      if (!verdict) continue
      if (verdict.ok === true) {
        // 明确成功才清跨尝试计数（enqueue 成功不算）
        if (w.retryCount || w.nextAttemptAt || w.failureKind || w.failureCategory) {
          clearRetryState(w); w.updatedAt = nowIso
        }
        continue
      }
      w.error = verdict.error
      const cls = classifyFailureText(verdict.error, { confirmedNotDelivered: true })
      applyFailure(w, cls, now, nowIso, { state })
      pushHistory(w, 'failed', 'receipt(' + (w.failureKind || 'manual') + '): ' + w.error, nowIso)
      results.push({ account: w.account, action: 'failed-receipt', wakeId: w.id, error: w.error, failureKind: w.failureKind })
    }
    // 1c) 已展示标记（notify list 在 claimed 无本次证据时落 pendingPull）：把“已拉取”与“投递是否有证据”分开结算。
    //     证据到达（step1 已恢复 enqueued）→ 清 deliveryUncertain、落实 read；
    //     到期无证据（step1 已转 unknown）→ 保留 unknown 诊断，以“已展示”原因终结旧 wake，不自动重投已展示事项；
    //     必须在逐账号合并新项之前处理，避免把 list 之后才出现的新事项并入旧 wake 而吞掉提醒。
    for (const w of state.wakes) {
      if (!w || !w.pendingPull) continue
      if (w.state === 'enqueued') {
        w.state = 'read'; w.readAt = nowIso; w.updatedAt = nowIso
        delete w.deliveryUncertain; delete w.pendingPull
        clearRetryState(w)
        bumpMetric(state, w.account, now, 'read')
        pushHistory(w, 'read', 'displayed; enqueue evidence recovered', nowIso)
        results.push({ account: w.account, action: 'read', wakeId: w.id })
      } else if (w.state === 'unknown') {
        w.state = 'closed'; w.closedAt = nowIso; w.closeReason = 'displayed-no-delivery-evidence'; w.updatedAt = nowIso
        delete w.pendingPull
        w.deliveryUncertain = true // 已展示但投递证据始终未出现：保留诊断，不猜已入队
        bumpMetric(state, w.account, now, 'closed')
        pushHistory(w, 'closed', 'displayed-no-delivery-evidence', nowIso)
        results.push({ account: w.account, action: 'closed', wakeId: w.id, reason: 'displayed-no-delivery-evidence' })
      } else if (w.state === 'failed') {
        w.state = 'closed'; w.closedAt = nowIso; w.closeReason = 'displayed-delivery-failed'; w.updatedAt = nowIso
        delete w.pendingPull
        w.deliveryUncertain = true
        bumpMetric(state, w.account, now, 'closed')
        pushHistory(w, 'closed', 'displayed-delivery-failed', nowIso)
        results.push({ account: w.account, action: 'closed', wakeId: w.id, reason: 'displayed-delivery-failed' })
      } else if (w.state === 'read' || w.state === 'closed') {
        // 理论上 list 已在有证据时清掉标记；这里兜底清除已有结论上的残留。
        delete w.pendingPull
        if (w.state === 'read') delete w.deliveryUncertain
        w.updatedAt = nowIso
      }
      // claimed 且无证据/未过期：保留 pendingPull，由下一次 step1 恢复或转 unknown 后再结算。
    }
    // 2) 逐账号（成员 Agent）评估
    for (const account of accountsList) {
      if (!account || account.kind) continue
      const subs = W.listSubs(watchDoc, account.id)
      const wakeSources = new Set(subs.filter((s) => s.wake === true && s.paused !== true).map((s) => s.source))
      const allItems = collectValidItems(account, board, { accounts: accountsList, now })
      // 唤醒/合并提示只并入已同意唤醒（wake=true 且未暂停）的来源；task --wake 不继承到 handoff，反之亦然
      const items = allItems.filter((it) => wakeSources.has(it.source))
      const known = knownFor(state, account.id)
      // 清理已解除/不再相关任务的 known（同一任务重新阻塞会产生新的 episode）
      for (const key of Object.keys(known.task)) {
        const t = T.findTask(board, key)
        if (!t || t.status !== 'blocked' || !isRelated(t, account.id)) delete known.task[key]
      }
      // 清理不再有效/不再可接手/自交接的 handoff known
      const validHandoffIds = new Set(allItems.filter((x) => x.source === 'handoff').map((x) => x.handoffId))
      for (const id of Object.keys(known.handoff)) if (!validHandoffIds.has(id)) delete known.handoff[id]
      // 清理已通过/已重开/不再可见的 review known（同一问题重新提交会增加 seq，成为新事项）
      const validReviewIds = new Set(allItems.filter((x) => x.source === 'review').map((x) => x.reviewId))
      for (const id of Object.keys(known.review || {})) if (!validReviewIds.has(id)) delete known.review[id]
      let open = wakeOpenFor(state, account.id)
      // 已展示快照未决（claimed+pendingPull，尚未到结算条件）：不要用当前新项覆盖旧 wake.items；
      // 只有 notify list 再次展示时才更新快照/items。enqueued/unknown/failed 的 pending 已在上面的结算循环处理。
      if (open && !open.pendingPull) {
        if (!sameItems(open.items, items)) {
          open.items = items.map((x) => ({ ...x }))
          const ss = sourcesOf(items)
          open.source = ss.source; open.sources = ss.sources
          open.updatedAt = nowIso
        }
        if (!items.length) {
          open.state = 'closed'; open.closedAt = nowIso; open.closeReason = 'no-valid-items'; open.updatedAt = nowIso
          bumpMetric(state, account.id, now, 'closed')
          pushHistory(open, 'closed', 'no-valid-items', nowIso)
          results.push({ account: account.id, action: 'closed', wakeId: open.id })
          open = null
        }
      }
      const fresh = items.filter((it) => isFreshItem(known, it))
      if (!fresh.length) continue
      if (!open) {
        const idle = targetIdleFor(account, now)
        if (idle.state !== 'idle') {
          recordDeferredMetric(state, account.id, now, 'not-idle:' + idle.state)
          results.push({ account: account.id, action: 'deferred', reason: idle.state, error: idle.error || null })
          continue
        }
        // 原子领取 wake ID：先落盘 claimed，再做入队前复核
        const wake = createWake(state, account, idle.route, items, now)
        state.wakes.push(wake)
        writeNotifyState(state)
        const recheck = recheckForEnqueue(account, state, now, accountsList)
        if (!recheck.ok) {
          wake.state = 'closed'; wake.closedAt = nowIso; wake.closeReason = 'recheck-failed:' + recheck.reason; wake.updatedAt = nowIso
          bumpMetric(state, account.id, now, 'closed')
          if (/^not-idle:/.test(recheck.reason)) recordDeferredMetric(state, account.id, now, recheck.reason)
          pushHistory(wake, 'closed', wake.closeReason, nowIso)
          results.push({ account: account.id, action: 'aborted', wakeId: wake.id, reason: recheck.reason })
          writeNotifyState(state)
          continue
        }
        wake.items = recheck.items.map((x) => ({ ...x }))
        {
          const ss = sourcesOf(wake.items)
          wake.source = ss.source; wake.sources = ss.sources
        }
        wake.deliveryAttemptAt = nowIso
        recordAttemptMetric(state, account.id, now)
        pushHistory(wake, 'claimed', 'attempt', nowIso) // 正式尝试（第二次 claimed 写盘）；预领取那条 statsExclude 不算
        writeNotifyState(state)
        try {
          const dr = deliver(account, wake, { now, accounts: accountsList })
          wake.state = 'enqueued'; wake.enqueuedAt = nowIso; wake.error = null; wake.updatedAt = nowIso
          bumpMetric(state, account.id, now, 'enqueued')
          wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null
          if (dr && dr.entryId) wake.entryId = dr.entryId
          if (dr && dr.target) wake.target = dr.target
          pushHistory(wake, 'enqueued', trigger, nowIso)
          results.push({ account: account.id, action: 'enqueued', wakeId: wake.id, entryId: wake.entryId })
        } catch (e) {
          wake.error = safe(e && e.message || e)
          if (e && e.notDelivered === true) {
            applyFailure(wake, classifyFailureText(wake.error, { confirmedNotDelivered: true }), now, nowIso, { state })
            pushHistory(wake, 'failed', wake.error, nowIso)
            results.push({ account: account.id, action: 'failed', wakeId: wake.id, error: wake.error, failureKind: wake.failureKind })
          } else {
            wake.state = 'unknown'; wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null; wake.updatedAt = nowIso
            bumpMetric(state, account.id, now, 'unknown')
            pushHistory(wake, 'unknown', '投递结果未知：' + wake.error, nowIso)
            results.push({ account: account.id, action: 'unknown-delivery', wakeId: wake.id, error: wake.error })
          }
        }
        writeNotifyState(state)
        continue
      }
      // 打开唤醒是 failed（明确未入队）时：补查可重试投递；enqueued/unknown/claimed 不重发
      if (open.state === 'failed' && items.length) {
        const kind = open.failureKind || 'manual'
        if (kind !== 'transient' && kind !== 'rate_limit') continue // manual/未知：等 notify retry
        const nextAt = Date.parse(open.nextAttemptAt || '')
        if (Number.isFinite(nextAt) && now < nextAt) continue
        const idle = targetIdleFor(account, now)
        if (idle.state === 'idle') {
          const recheck = recheckForEnqueue(account, state, now, accountsList)
          if (recheck.ok) {
            open.items = recheck.items.map((x) => ({ ...x }))
            const ss = sourcesOf(open.items)
            open.source = ss.source; open.sources = ss.sources
            // 先持久化 claimed（唯一 entryId/尝试时间/目标），再 append inbox；中断后按本次证据恢复。
            beginRetryAttempt(open, account, idle.route || recheck.route, nowIso)
            recordAttemptMetric(state, account.id, now, { retry: true })
            writeNotifyState(state)
            try {
              const dr = deliver(account, open, { now, accounts: accountsList })
              open.state = 'enqueued'; open.enqueuedAt = nowIso; open.error = null; open.updatedAt = nowIso
              bumpMetric(state, account.id, now, 'enqueued')
              open.nextAttemptAt = null; open.failureKind = null; open.failureCategory = null
              if (dr && dr.entryId) open.entryId = dr.entryId
              if (dr && dr.target) open.target = dr.target
              pushHistory(open, 'enqueued', 'retry', nowIso)
              results.push({ account: account.id, action: 'enqueued-retry', wakeId: open.id, entryId: open.entryId })
            } catch (e) {
              open.error = safe(e && e.message || e)
              if (e && e.notDelivered === true) {
                applyFailure(open, classifyFailureText(open.error, { confirmedNotDelivered: true }), now, nowIso, { state })
                pushHistory(open, 'failed', open.error, nowIso)
                results.push({ account: account.id, action: 'failed-retry', wakeId: open.id, error: open.error, failureKind: open.failureKind })
              } else {
                open.state = 'unknown'; open.failureKind = null; open.failureCategory = null; open.nextAttemptAt = null; open.updatedAt = nowIso
                bumpMetric(state, account.id, now, 'unknown')
                pushHistory(open, 'unknown', '投递结果未知（retry）：' + open.error, nowIso)
                results.push({ account: account.id, action: 'unknown-retry', wakeId: open.id, error: open.error })
              }
            }
            writeNotifyState(state)
          } else if (/^not-idle:/.test(recheck.reason)) {
            recordDeferredMetric(state, account.id, now, recheck.reason)
          }
        } else {
          recordDeferredMetric(state, account.id, now, 'not-idle:' + idle.state)
        }
      }
    }
    state.lastSweepAt = nowIso
    state.lastError = null
    writeNotifyState(state)
    return { ok: true, at: nowIso, trigger, results }
  })
}

export function sweepNotify(opts = {}) { return evaluateNotify({ ...opts, trigger: opts.trigger || 'sweep' }) }

/** 写后立即评估（task CLI 调用）；不抛错给调用方。 */
export function notifyAfterTaskChange() {
  try { return evaluateNotify({ trigger: 'task-write' }) }
  catch (e) { return { ok: false, error: safe(e && e.message || e) } }
}

/** 写后立即评估（handoff CLI 调用：deliver/accept/return/withdraw）；不抛错给调用方。 */
export function notifyAfterHandoffChange() {
  try { return evaluateNotify({ trigger: 'handoff-write' }) }
  catch (e) { return { ok: false, error: safe(e && e.message || e) } }
}

/** 写后立即评估（review CLI 调用：submit/pass/reopen；记录已落盘并释放锁后）。不抛错给调用方。 */
export function notifyAfterReviewChange() {
  try { return evaluateNotify({ trigger: 'review-write' }) }
  catch (e) { return { ok: false, error: safe(e && e.message || e) } }
}

// ── 读取（list = 拉取当前有效事项；读取即确认已读） ──────────────────

export function notifyList({ actor, now: nowOpt = null }) {
  return withNotifyLock(() => {
    const now = nowOpt == null ? Date.now() : nowOpt
    const sres = readNotifyState()
    if (sres.error) throw new Error(sres.error)
    const state = sres.state
    const bres = T.readBoard()
    if (bres.error) throw new Error(bres.error)
    const wres = W.readWatch()
    if (wres.error) throw new Error(wres.error)
    const subs = W.listSubs(wres.watch, actor.id).filter((s) => W.SOURCES.includes(s.source))
    const subSources = new Set(subs.map((s) => s.source))
    const taskSub = W.findSub(wres.watch, actor.id, 'task')
    const items = subSources.size ? collectValidItems(actor, bres.board, { accounts: loadAccounts(), now }).filter((it) => subSources.has(it.source)) : []
    const open = wakeOpenFor(state, actor.id)
    const nowIso = iso(now)
    let wakeOut = null
    if (open) {
      let markRead = true
      const snapshotPending = (w) => {
        w.pendingPull = { at: nowIso, items: items.map((x) => ({ ...x })) }
        w.items = items.map((x) => ({ ...x }))
        if (items.length) {
          const ss = sourcesOf(items)
          w.source = ss.source; w.sources = ss.sources
        }
        w.updatedAt = nowIso
      }
      // 再次 list 展示当前事项时更新已展示快照与旧 wake.items（未决期间这是唯一更新点；sweep 不覆盖）。
      if (open.pendingPull) snapshotPending(open)
      if (open.state === 'claimed') {
        if (inboxHasExactEntry(open.entryId)) {
          // claimed 但本次 entryId 已有 inbox 证据（例：append 后结果保存失败）：先复用恢复逻辑，不能靠 read 猜入队。
          open.state = 'enqueued'; open.enqueuedAt = open.enqueuedAt || nowIso; open.updatedAt = nowIso
          delete open.deliveryUncertain
          bumpMetric(state, open.account, now, 'enqueued')
          pushHistory(open, 'enqueued', 'recovered by list: inbox entry present', nowIso)
        } else {
          // 没有本次证据：不标已读、不猜入队；保留 claimed 给下一次 sweep 恢复/转 unknown，只标覆盖不确定。
          // pendingPull 持久化本次展示快照：未决期间 sweep 不会用后来出现的新事项覆盖旧 wake.items；再次 list 才更新。
          markRead = false
          open.deliveryUncertain = true
          if (!open.pendingPull) snapshotPending(open)
        }
      }
      // 与 sweep step1b 共用回执判定：任何将要标 read 的已入队唤醒（含上面刚恢复的 claimed）若已有
      // 匹配本次 entryId/尝试时间的明确未投递回执，先落实 failed；list 只用现有回执、不 sweep/不投递/不重发。
      if (markRead && open.state === 'enqueued') {
        const verdict = bridgeReceiptVerdict(open)
        if (verdict && verdict.notDelivered === true) {
          open.error = verdict.error
          const cls = classifyFailureText(verdict.error, { confirmedNotDelivered: true })
          applyFailure(open, cls, now, nowIso, { state })
          pushHistory(open, 'failed', 'receipt(' + (open.failureKind || 'manual') + '): ' + open.error, nowIso)
          if (open.pendingPull) {
            // 已展示过的旧 wake 与 sweep 路径一致：以“已展示后投递失败”终结，不靠 read 绕过失败。
            open.state = 'closed'; open.closedAt = nowIso; open.closeReason = 'displayed-delivery-failed'; open.updatedAt = nowIso
            delete open.pendingPull
            open.deliveryUncertain = true
            bumpMetric(state, open.account, now, 'closed')
            pushHistory(open, 'closed', 'displayed-delivery-failed', nowIso)
            markRead = false
          }
          // 无 pendingPull：先记 failed，再按 list 原有语义标 read（与先 sweep 后 list 结果一致）。
        }
      }
      if (markRead) {
        open.state = 'read'; open.readAt = nowIso; open.updatedAt = nowIso
        delete open.deliveryUncertain
        delete open.pendingPull
        bumpMetric(state, actor.id, now, 'read')
        clearRetryState(open)
        pushHistory(open, 'read', 'notify list', nowIso)
      }
      wakeOut = { ...open }
    }
    if (subs.length) {
      const known = knownFor(state, actor.id)
      for (const it of items) {
        if (it.source === 'handoff') known.handoff[it.handoffId] = it.seq
        else if (it.source === 'review') known.review[it.reviewId] = it.seq
        else known.task[it.taskId] = it.episode
      }
    }
    writeNotifyState(state)
    return {
      ok: true,
      account: { id: actor.id, nickname: actor.nickname || actor.id },
      subscriptions: subs, subscribed: subs.length > 0,
      wakeEnabled: !!(taskSub && taskSub.wake === true), paused: !!(taskSub && taskSub.paused === true),
      count: items.length, items, wake: wakeOut,
    }
  })
}

export function notifyShow({ actor, id }) {
  const sres = readNotifyState()
  if (sres.error) throw new Error(sres.error)
  const wake = (sres.state.wakes || []).find((w) => w && w.id === id)
  if (!wake) throw new Error('找不到唤醒：' + id)
  if (!(actor.kind === 'owner' || wake.account === actor.id)) throw new Error('无权查看这次唤醒（只有接收账号本人或主人）')
  return { ...wake }
}

function recheckReasonText(reason) {
  const r = String(reason || '')
  if (r === 'read-watch') return '读不了订阅数据'
  if (r === 'subscription-not-waking') return '订阅未开启唤醒或已暂停（不会自动恢复暂停的订阅）'
  if (r === 'read-board') return '读不了任务板'
  if (r === 'no-valid-items') return '当前没有仍有效的待办'
  if (r === 'already-known') return '这些事项已确认过已读，不重复唤醒'
  if (r.startsWith('not-idle:')) return '目标当前不空闲或处于冷却（' + r.slice('not-idle:'.length) + '）'
  return r || '复核未通过'
}

// 手动重试：仅接收账号本人或主人，只对明确失败的唤醒；锁内重查订阅（不恢复暂停）/有效项/忙闲/冷却。
export function notifyRetry({ actor, id, now: nowOpt = null }) {
  return withNotifyLock(() => {
    const now = nowOpt == null ? Date.now() : nowOpt
    const sres = readNotifyState()
    if (sres.error) throw new Error(sres.error)
    const state = sres.state
    const wake = (state.wakes || []).find((w) => w && w.id === id)
    if (!wake) throw new Error('找不到唤醒：' + id)
    if (!(actor.kind === 'owner' || actor.id === wake.account)) throw new Error('只有接收账号本人或主人能手动重试这次唤醒')
    if (wake.state !== 'failed') throw new Error('只能重试明确失败的唤醒（当前 ' + wake.state + '）')
    const accountsList = loadAccounts()
    const account = accountsList.find((a) => a && a.id === wake.account)
    if (!account || account.kind) throw new Error('接收账号不可用：' + wake.account)
    const nowIso = iso(now)
    const recheck = recheckForEnqueue(account, state, now, accountsList)
    // 手动 retry 被忙/冷却拒绝不计 metrics.deferred（deferred 只统计自动评估），也不改 wake 状态。
    if (!recheck.ok) throw new Error('不能重试：' + recheckReasonText(recheck.reason))
    wake.items = recheck.items.map((x) => ({ ...x }))
    const ss = sourcesOf(wake.items)
    wake.source = ss.source; wake.sources = ss.sources
    // 与自动重试共用准备逻辑：锁内先落盘 claimed + 唯一 entryId/尝试时间/目标，再 append inbox。
    beginRetryAttempt(wake, account, recheck.route, nowIso)
    recordAttemptMetric(state, wake.account, now, { retry: true })
    writeNotifyState(state)
    let dr = null
    let deliveryError = null
    try {
      dr = deliverWake(account, wake, { now })
    } catch (e) {
      deliveryError = e
    }
    if (deliveryError) {
      wake.error = safe(deliveryError && deliveryError.message || deliveryError)
      if (deliveryError && deliveryError.notDelivered === true) {
        applyFailure(wake, classifyFailureText(wake.error, { confirmedNotDelivered: true }), now, nowIso, { state })
        pushHistory(wake, 'failed', 'manual retry: ' + wake.error, nowIso)
      } else {
        wake.state = 'unknown'; wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null; wake.updatedAt = nowIso
        bumpMetric(state, wake.account, now, 'unknown')
        pushHistory(wake, 'unknown', 'manual retry 结果未知：' + wake.error, nowIso)
      }
      writeNotifyState(state)
      throw new Error('重试失败：' + wake.error)
    }
    // 投递已成功：后续若本地 state 保存失败，不当作投递失败/unknown；磁盘保留已落盘 claimed + 唯一 entryId，
    // 由下一次 sweep 按 inbox 证据恢复 enqueued（metrics 的 attempts 已在投递前落盘）。
    wake.state = 'enqueued'; wake.enqueuedAt = nowIso; wake.error = null; wake.updatedAt = nowIso
    bumpMetric(state, wake.account, now, 'enqueued')
    wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null
    if (dr && dr.entryId) wake.entryId = dr.entryId
    if (dr && dr.target) wake.target = dr.target
    pushHistory(wake, 'enqueued', 'manual', nowIso)
    writeNotifyState(state)
    return { ...wake }
  })
}

// ── 只读诊断（notify explain）──────────────────────────────────────
// 只读快照：不写 state/known/wake/seen，不 sweep，不写 inbox，不调用任何 CLI/桥。
// 输出只含计数、ID、状态枚举与失败分类；不输出原始 error/history/标题/正文。

const EXPLAIN_SOURCES = ['task', 'handoff', 'review']
const EXPLAIN_RECENT_MAX = 5
const EXPLAIN_FAILURE_KINDS = new Set(['rate_limit', 'transient', 'manual', 'unknown-delivery'])
const EXPLAIN_FAILURE_CATEGORIES = new Set(['arrearage', 'auth', 'parameter', 'quota', 'unknown', 'rate_limit', 'transient', 'unknown-delivery'])
const EXPLAIN_TARGET_KINDS = new Set(['dsh', 'codex', 'qwen', 'antigravity', 'opencode'])
const EXPLAIN_SOURCE_NAMES = new Set(['task', 'handoff', 'review', 'mixed'])

function explainBriefItem(it) {
  if (!it || typeof it !== 'object') return null
  if (it.source === 'handoff') {
    return { source: 'handoff', handoffId: String(it.handoffId || ''), seq: Number(it.seq) || 0, taskId: String(it.taskId || '') }
  }
  if (it.source === 'review') {
    return {
      source: 'review', reviewId: String(it.reviewId || ''), seq: Number(it.seq) || 0,
      taskId: it.taskId ? String(it.taskId) : null, projectId: it.projectId ? String(it.projectId) : null,
    }
  }
  return { source: 'task', taskId: String(it.taskId || ''), episode: Number(it.episode) || 0 }
}

function explainTime(v) {
  return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null
}

function explainCloseReason(v) {
  if (typeof v !== 'string') return null
  if (v === 'no-valid-items') return v
  if (v === 'displayed-no-delivery-evidence' || v === 'displayed-delivery-failed') return v
  if (/^recheck-failed:(read-watch|subscription-not-waking|read-board|no-valid-items|already-known)$/.test(v)) return v
  if (/^recheck-failed:not-idle:(idle|busy|unknown|cooldown|unsupported)$/.test(v)) return v
  return null
}

// 唤醒白名单字段：绝不带 error / history / 标题 / 正文 / entryId。
function explainWake(w) {
  if (!w || typeof w !== 'object') return null
  const failed = w.state === 'failed'
  return {
    id: typeof w.id === 'string' ? w.id : null,
    seq: Number(w.seq) || 0,
    state: typeof w.state === 'string' ? w.state : null,
    source: EXPLAIN_SOURCE_NAMES.has(w.source) ? w.source : null,
    sources: Array.isArray(w.sources) ? w.sources.filter((x) => x === 'task' || x === 'handoff') : [],
    targetKind: w.target && EXPLAIN_TARGET_KINDS.has(w.target.kind) ? w.target.kind : null,
    failureKind: EXPLAIN_FAILURE_KINDS.has(w.failureKind) ? w.failureKind : (failed ? 'manual' : null),
    failureCategory: EXPLAIN_FAILURE_CATEGORIES.has(w.failureCategory) ? w.failureCategory : (failed ? 'unknown' : null),
    retryCount: Number(w.retryCount) || 0,
    nextAttemptAt: explainTime(w.nextAttemptAt),
    createdAt: explainTime(w.createdAt),
    enqueuedAt: explainTime(w.enqueuedAt),
    readAt: explainTime(w.readAt),
    closedAt: explainTime(w.closedAt),
    closeReason: explainCloseReason(w.closeReason),
    items: (Array.isArray(w.items) ? w.items : []).map(explainBriefItem).filter(Boolean),
  }
}

// 忙闲/冷却的安全视图：只给 route kind + state + 剩余冷却；永不回传 targetIdleFor 的原始 error。
function explainTarget(account, now) {
  let route = null
  try { route = resolveDeliveryTarget(account) } catch { route = null }
  let idle
  try { idle = targetIdleFor(account, now) } catch { idle = { state: 'unknown' } }
  const rawKind = (route && typeof route.kind === 'string' && route.kind)
    || (idle.route && typeof idle.route.kind === 'string' && idle.route.kind)
    || null
  const kind = EXPLAIN_TARGET_KINDS.has(rawKind) ? rawKind : null
  let cooldownRemainingMs = null
  if (kind && BRIDGE_KINDS.has(kind)) {
    try { cooldownRemainingMs = Math.max(0, Math.round(bridgeCooldownRemaining(account, kind, now))) } catch { cooldownRemainingMs = 0 }
  }
  return { kind, state: idle.state || 'unknown', cooldownRemainingMs }
}

/**
 * notify explain —— 只读诊断（范围限账号本人；不给主人/机器人看别人）：
 * - task/handoff 各自订阅、有效/可见/可唤醒/待提醒数量；
 * - 打开唤醒（单独列出）与最近已结束唤醒、失败分类/retryCount/nextAttemptAt；
 * - 忙闲/冷却；以及「如果此刻 sweep」按当前快照会不会尝试投递（仅预测，不执行）。
 * 不获取 notify.lock（读取快照不加锁），不写任何文件；与并发写之间是最终一致快照。
 */
export function notifyExplain({ actor, now = Date.now() }) {
  const base = {
    ok: true,
    readOnly: true,
    snapshot: true,
    deliveryAttempted: false,
    at: iso(now),
    account: { id: actor.id, nickname: actor.nickname || actor.id },
    excludes: ['unapplied-bridge-receipts', 'claimed-recovery'],
    accountSelection: 'local --as account selection (not authentication)',
    note: '只读快照预测：未 sweep、未写入 known/seen/wake、未入队、未投递；不含尚未应用的桥回执及 claimed 恢复；pendingPull 未决时 sweep 会冻结旧 wake.items，预测为 waiting-open-wake（不报 items-would-update/would-close）；--as 只是现有本地账号选择，不是身份鉴权；实际投递由写后评估或 clock sweep 决定',
  }
  const wres = W.readWatch()
  if (wres.error) return { ...base, ok: false, error: { code: 'read-watch', message: '读不了订阅数据' } }
  const bres = T.readBoard()
  if (bres.error) return { ...base, ok: false, error: { code: 'read-board', message: '读不了任务板' } }
  const sres = readNotifyState()
  if (sres.error) return { ...base, ok: false, error: { code: 'read-notify-state', message: '读不了通知数据' } }

  const state = sres.state
  const board = bres.board
  const watchDoc = wres.watch
  const accountsList = loadAccounts()
  const target = explainTarget(actor, now)
  const subs = W.listSubs(watchDoc, actor.id).filter((s) => s && EXPLAIN_SOURCES.includes(s.source))
  const wakeSources = new Set(subs.filter((s) => s.wake === true && s.paused !== true).map((s) => s.source))
  const allItems = collectValidItems(actor, board, { accounts: accountsList, now })
  const items = allItems.filter((it) => wakeSources.has(it.source))
  const known = knownViewFor(state, actor.id)
  const fresh = items.filter((it) => isFreshItem(known, it))

  const sources = {}
  for (const source of EXPLAIN_SOURCES) {
    const sub = W.findSub(watchDoc, actor.id, source)
    const valid = allItems.filter((it) => it.source === source)
    const selected = items.filter((it) => it.source === source)
    const freshSrc = fresh.filter((it) => it.source === source)
    sources[source] = {
      subscribed: !!sub,
      wake: !!(sub && sub.wake === true),
      paused: !!(sub && sub.paused === true),
      wakeAllowed: !!(sub && sub.wake === true && sub.paused !== true),
      valid: valid.length,
      visible: sub ? valid.length : 0,
      remindable: selected.length,
      fresh: freshSrc.length,
      known: selected.length - freshSrc.length,
      freshItems: freshSrc.map(explainBriefItem).filter(Boolean),
    }
  }
  const totals = {
    valid: allItems.length,
    visible: EXPLAIN_SOURCES.reduce((n, source) => n + ((sources[source] && sources[source].visible) || 0), 0),
    remindable: items.length,
    fresh: fresh.length,
    known: items.length - fresh.length,
  }

  const open = wakeOpenFor(state, actor.id)
  // pendingPull 未决时实际 sweep 会冻结旧 wake.items（不更新、不按当前空集关闭）；
  // explain 的预测也必须以同一前提为准，否则会把“未决等待”误报成 would-update/would-close。
  const pullPending = !!(open && open.pendingPull)
  const openItemsDiffer = !!(open && !pullPending && !sameItems(open.items, items))
  const wouldClose = !!(open && !pullPending && !items.length)
  let action = 'none'
  let reason = ''
  const reasons = []
  let wouldAttemptDelivery = false
  let retryAt = null

  if (pullPending) {
    // 未决期间优先返回已有打开唤醒；当前有效/新项计数仍在 sources/totals 中如实给出。
    action = 'waiting-open-wake'; reason = 'open-wake-' + open.state
  } else if (!wakeSources.size) {
    if (wouldClose) { action = 'would-close'; reason = 'no-valid-items' }
    else if (!subs.length) { action = 'no-subscriptions'; reason = 'no-subscriptions' }
    else { action = 'not-waking'; reason = 'subscription-not-waking' }
  } else if (wouldClose) {
    action = 'would-close'; reason = 'no-valid-items'
  } else if (!items.length) {
    action = 'no-valid-items'; reason = 'no-valid-items'
  } else if (!fresh.length) {
    action = 'no-fresh-items'; reason = 'already-known'
  } else if (!open) {
    if (target.state !== 'idle') { action = 'deferred'; reason = 'not-idle:' + target.state }
    else {
      const recheck = recheckForEnqueue(actor, state, now, accountsList)
      if (!recheck.ok) { action = 'aborted-recheck'; reason = recheck.reason }
      else { action = 'would-enqueue'; reason = 'idle'; wouldAttemptDelivery = true }
    }
  } else if (open.state === 'failed') {
    const kind = open.failureKind || 'manual'
    if (kind !== 'transient' && kind !== 'rate_limit') {
      action = 'manual-wait'; reason = 'manual'
    } else {
      const nextAt = Date.parse(open.nextAttemptAt || '')
      if (Number.isFinite(nextAt) && now < nextAt) {
        action = 'retry-wait'; reason = 'backoff'; retryAt = explainTime(open.nextAttemptAt)
      } else if (target.state !== 'idle') {
        action = 'deferred'; reason = 'not-idle:' + target.state
      } else {
        const recheck = recheckForEnqueue(actor, state, now, accountsList)
        if (!recheck.ok) { action = 'retry-blocked'; reason = recheck.reason }
        else { action = 'would-retry'; reason = 'idle'; wouldAttemptDelivery = true }
      }
    }
  } else {
    action = 'waiting-open-wake'; reason = 'open-wake-' + open.state
  }

  if (reason) reasons.push(reason)
  if (open) {
    const tag = 'open-wake-' + open.state
    if (!reasons.includes(tag)) reasons.push(tag)
  }
  if (wouldClose && !reasons.includes('open-wake-would-close')) reasons.push('open-wake-would-close')
  if (openItemsDiffer && !reasons.includes('items-would-update')) reasons.push('items-would-update')

  const recent = (state.wakes || [])
    .filter((w) => w && w.account === actor.id && !(open && w.id === open.id))
    .sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))
    .slice(0, EXPLAIN_RECENT_MAX)
    .map(explainWake)
    .filter(Boolean)

  return {
    ...base,
    sources,
    totals,
    wakes: { open: explainWake(open), recent },
    target,
    decision: {
      action,
      reason,
      reasons,
      wouldAttemptDelivery,
      retryAt,
      wouldUpdateItems: openItemsDiffer,
      openWakeId: open ? open.id : null,
    },
  }
}

// ── 只读统计（notify stats）────────────────────────────────────────
// 新日期优先用 state.metrics 持久化计数（准确、含忙/冷却暂缓）；有 metrics 之前的旧日期回退
// state.json 保留的 wake.history（会截断、旧重试可能缺 claimed）。不写文件、不加锁、不读私聊、不输出原始报错/标题。

export const STATS_DEFAULT_DAYS = 7
export const STATS_MAX_DAYS = 90

function statsEmptyCounts() {
  return {
    attempts: 0, retries: 0, enqueued: 0, failed: 0, unknown: 0, read: 0, closed: 0, deferred: 0,
    failedByKind: {}, failedByCategory: {}, failedByClass: {}, deferredByReason: {},
  }
}
function statsAddCounts(dst, src, overflow = null) {
  if (!src || typeof src !== 'object') return dst
  for (const key of METRIC_NUMERIC_KEYS) {
    if (!metricIsNonNegSafeInt(src[key])) continue
    const sum = dst[key] + src[key]
    if (!Number.isSafeInteger(sum)) {
      dst[key] = Number.MAX_SAFE_INTEGER
      if (overflow) overflow.add(key)
    } else dst[key] = sum
  }
  for (const mapName of METRIC_MAP_KEYS) {
    const m = src[mapName]
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue
    for (const [name, count] of Object.entries(m)) {
      if (!metricMapKeyAllowed(mapName, name)) continue
      if (!metricIsNonNegSafeInt(count)) continue
      const sum = (dst[mapName][name] || 0) + count
      if (!Number.isSafeInteger(sum)) {
        dst[mapName][name] = Number.MAX_SAFE_INTEGER
        if (overflow) overflow.add(mapName + ':' + name)
      } else dst[mapName][name] = sum
    }
  }
  return dst
}
function statsHasCounts(c) {
  for (const key of ['attempts', 'retries', 'enqueued', 'failed', 'unknown', 'read', 'closed', 'deferred']) {
    if (Number(c[key]) > 0) return true
  }
  for (const key of ['failedByKind', 'failedByCategory', 'failedByClass', 'deferredByReason']) {
    if (Object.keys(c[key] || {}).length) return true
  }
  return false
}
function statsDateKey(ms) {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return null
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
function statsIsValidDateKey(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false
  const y = Number(key.slice(0, 4))
  const m = Number(key.slice(5, 7))
  const d = Number(key.slice(8, 10))
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(0)
  dt.setHours(0, 0, 0, 0)
  dt.setFullYear(y, m - 1, d)
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d
}
function statsFailureClass(note, wake) {
  let cls = null
  if (typeof note === 'string' && note) cls = classifyFailureText(note, { confirmedNotDelivered: true })
  if ((!cls || (cls.kind === 'manual' && cls.category === 'unknown')) && !note && (wake.failureKind || wake.failureCategory)) {
    cls = { kind: wake.failureKind || 'manual', category: wake.failureCategory || 'unknown' }
  }
  const kind = cls && EXPLAIN_FAILURE_KINDS.has(cls.kind) ? cls.kind : 'manual'
  const category = cls && EXPLAIN_FAILURE_CATEGORIES.has(cls.category) ? cls.category : 'unknown'
  return { kind, category }
}
function statsAccountDays(state, accountId, fromDate, toDate, { mode = 'unmarked' } = {}) {
  const byDay = {}
  for (const w of (state.wakes || [])) {
    if (!w || w.account !== accountId) continue
    for (const h of (Array.isArray(w.history) ? w.history : [])) {
      if (!h || typeof h !== 'object') continue
      if (h.statsExclude === true) continue // 新代码的初始预领取 claimed：永远不算投递尝试
      if (mode === 'unmarked' && h.counted === true) continue // 已计入 metrics，避免与持久计数重复
      if (mode === 'counted' && h.counted !== true) continue // 只统计新代码已标记 history（用于下界核对）
      const t = Date.parse(h.at || '')
      if (!Number.isFinite(t)) continue
      const day = statsDateKey(t)
      if (!day || day < fromDate || day > toDate) continue
      const rec = byDay[day] || (byDay[day] = statsEmptyCounts())
      if (h.action === 'claimed') {
        rec.attempts += 1
        if (h.note === 'retry attempt') rec.retries += 1
      } else if (h.action === 'enqueued') rec.enqueued += 1
      else if (h.action === 'failed') {
        rec.failed += 1
        const cls = statsFailureClass(h.note, w)
        rec.failedByKind[cls.kind] = (rec.failedByKind[cls.kind] || 0) + 1
        rec.failedByCategory[cls.category] = (rec.failedByCategory[cls.category] || 0) + 1
        const key = cls.kind + '/' + cls.category
        rec.failedByClass[key] = (rec.failedByClass[key] || 0) + 1
      } else if (h.action === 'unknown') rec.unknown += 1
      else if (h.action === 'read') rec.read += 1
      else if (h.action === 'closed') rec.closed += 1
    }
  }
  const days = {}
  for (const date of Object.keys(byDay).sort()) days[date] = byDay[date]
  return days
}

function statsMergedDays(state, accountId, { fromDate, toDate, metricsUsable, metrics }) {
  const degraded = []
  if (!metricsUsable) {
    const all = statsAccountDays(state, accountId, fromDate, toDate, { mode: 'all' })
    const days = {}
    for (const date of Object.keys(all).sort()) if (statsHasCounts(all[date])) days[date] = all[date]
    return { days, degraded }
  }
  const unmarked = statsAccountDays(state, accountId, fromDate, toDate, { mode: 'unmarked' })
  const counted = statsAccountDays(state, accountId, fromDate, toDate, { mode: 'counted' })
  const rawDays = metrics.accounts[accountId]
  const metricDays = {}
  if (rawDays !== undefined && (!rawDays || typeof rawDays !== 'object' || Array.isArray(rawDays))) {
    degraded.push({ account: accountId, date: null, issues: ['invalid-account-days'] })
  } else if (rawDays && typeof rawDays === 'object') {
    let invalidDates = false
    for (const date of Object.keys(rawDays)) {
      if (!statsIsValidDateKey(date)) { invalidDates = true; continue } // 非法键丢弃，不带原文
      if (date < fromDate || date > toDate) continue
      const norm = normalizeMetricBucket(rawDays[date])
      metricDays[date] = norm
      if (norm.incomplete) degraded.push({ account: accountId, date, issues: norm.issues })
    }
    if (invalidDates) degraded.push({ account: accountId, date: null, issues: ['invalid-date'] })
  }
  const dates = new Set([...Object.keys(metricDays), ...Object.keys(unmarked), ...Object.keys(counted)])
  const days = {}
  for (const date of [...dates].sort()) {
    if (!statsIsValidDateKey(date) || date < fromDate || date > toDate) continue
    const u = unmarked[date] || statsEmptyCounts()
    const c = counted[date] || statsEmptyCounts()
    const norm = metricDays[date]
    const m = norm ? norm.counts : statsEmptyCounts()
    const merged = statsEmptyCounts()
    const issues = new Set()
    for (const key of METRIC_NUMERIC_KEYS) {
      const base = Math.max(m[key], c[key])
      if (c[key] > m[key]) issues.add('metrics-below-history:' + key)
      const sum = base + u[key]
      if (!Number.isSafeInteger(sum)) { merged[key] = Number.MAX_SAFE_INTEGER; issues.add('overflow:' + key) } else merged[key] = sum
    }
    // retained counted history 做下界：持久值不足用 history（同口径计数；failed 分类此时明确标 from-history）
    const failedFromHistory = c.failed > m.failed
    if (failedFromHistory) issues.add('metrics-below-history:failed')
    const failedBase = failedFromHistory ? c : m
    for (const mapName of METRIC_MAP_KEYS) {
      const sources = mapName.startsWith('failed') ? [failedBase, u] : [m, u]
      for (const src of sources) {
        for (const [name, count] of Object.entries(src[mapName] || {})) {
          if (!metricMapKeyAllowed(mapName, name) || !metricIsNonNegSafeInt(count)) continue
          const sum = (merged[mapName][name] || 0) + count
          if (!Number.isSafeInteger(sum)) { merged[mapName][name] = Number.MAX_SAFE_INTEGER; issues.add('overflow:' + mapName + ':' + name) } else merged[mapName][name] = sum
        }
      }
    }
    if (failedFromHistory) issues.add('failed-class-from-history')
    if (issues.size) degraded.push({ account: accountId, date, issues: [...issues] })
    if (statsHasCounts(merged)) days[date] = merged
  }
  return { days, degraded }
}

/**
 * notify stats —— 只读统计（成员只看自己；主人 --as owner 看当前 accounts 表中全部无 kind 成员）。
 * 优先用 state.metrics 持久化计数（原分类；含忙/冷却暂缓），未标记 counted 的旧 history/旧写者事件补计；
 * 没有可用 metrics 时回退全部 history（statsExclude 永不计）。只读 state + accounts；不写文件、不取锁、不读 inbox/私聊。
 * 按本地日整数桶统计，不承诺精确 as-of；bad metrics 桶隔离显示 metricsDegraded，统计异常不影响投递。
 */
export function notifyStats({ actor, now = Date.now(), days = STATS_DEFAULT_DAYS }) {
  const n = Number(days)
  if (!Number.isInteger(n) || n < 1 || n > STATS_MAX_DAYS) throw new Error('--days 只能是 1–' + STATS_MAX_DAYS + ' 的整数（默认 ' + STATS_DEFAULT_DAYS + '）')
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - (n - 1))
  const dateKeys = []
  for (let i = 0; i < n; i++) {
    const d = new Date(start.getTime())
    d.setDate(start.getDate() + i)
    dateKeys.push(statsDateKey(d.getTime()))
  }
  const scope = actor && actor.kind === 'owner' ? 'all-members' : 'self'
  const base = {
    ok: true,
    readOnly: true,
    snapshot: true,
    at: iso(now),
    account: { id: actor.id, nickname: actor.nickname || actor.id },
    scope,
    accountSelection: 'local --as account selection (not authentication)',
    range: { days: n, from: dateKeys[0], to: dateKeys[dateKeys.length - 1], timezone: 'local' },
  }
  const sres = readNotifyState()
  if (sres.error) return { ...base, ok: false, error: { code: 'read-notify-state', message: '读不了通知数据' } }
  const accountsList = loadAccounts()
  const members = accountsList.filter((a) => a && !a.kind)
  let targets = scope === 'all-members' ? members : members.filter((a) => a && a.id === actor.id)
  if (scope === 'self' && !targets.length && actor && !actor.kind) targets = [actor]
  const accountsOut = []
  const totals = statsEmptyCounts()
  const rawMetrics = sres.state.metrics
  const metricsUsable = !!(rawMetrics && typeof rawMetrics === 'object' && !Array.isArray(rawMetrics) &&
    rawMetrics.version === METRICS_VERSION && rawMetrics.accounts &&
    typeof rawMetrics.accounts === 'object' && !Array.isArray(rawMetrics.accounts))
  const metrics = metricsUsable ? rawMetrics : null
  const metricsStartRaw = metrics && typeof metrics.startedAt === 'string' ? Date.parse(metrics.startedAt) : NaN
  const startedMs = Number.isFinite(metricsStartRaw) ? metricsStartRaw : null
  const metricsStartedAtUnknown = !!(metricsUsable && startedMs === null)
  const metricsDegraded = []
  if (rawMetrics !== undefined && rawMetrics !== null && !metricsUsable) {
    metricsDegraded.push({ account: null, date: null, issues: ['invalid-metrics-structure'] })
  }
  if (metricsUsable && metrics.incomplete === true) {
    metricsDegraded.push({ account: null, date: null, issues: ['metrics-incomplete'] })
  }
  if (metricsUsable && metrics.invalidDates === true) {
    metricsDegraded.push({ account: null, date: null, issues: ['invalid-date'] })
  }
  const fromDate = dateKeys[0]
  const toDate = dateKeys[dateKeys.length - 1]
  const globalOverflow = new Set()
  for (const account of targets) {
    const merged = statsMergedDays(sres.state, account.id, {
      fromDate, toDate, metricsUsable, metrics,
    })
    const accountTotals = statsEmptyCounts()
    const accountOverflow = new Set()
    for (const c of Object.values(merged.days)) statsAddCounts(accountTotals, c, accountOverflow)
    statsAddCounts(totals, accountTotals, globalOverflow)
    accountsOut.push({ id: account.id, nickname: account.nickname || account.id, days: merged.days, totals: accountTotals })
    metricsDegraded.push(...merged.degraded)
    if (accountOverflow.size) {
      metricsDegraded.push({ account: account.id, date: null, issues: [...accountOverflow].map((k) => 'overflow:' + k) })
    }
  }
  if (globalOverflow.size) {
    metricsDegraded.push({ account: null, date: null, issues: [...globalOverflow].map((k) => 'overflow:' + k) })
  }
  return {
    ...base,
    accounts: accountsOut,
    totals,
    metricsStartedAt: startedMs !== null ? iso(startedMs) : null,
    metricsStartedAtUnknown,
    metricsDegraded,
    unavailable: metricsUsable
      ? (startedMs !== null ? [] : ['busy-cooldown-deferrals-start-unknown'])
      : ['busy-cooldown-deferrals'],
    limits: {
      basedOn: 'notify-state-metrics+history-reconciled',
      historyMaxPerWake: HISTORY_MAX,
      wakesMax: WAKES_MAX,
      metricsKeepBuckets: METRICS_KEEP_BUCKETS,
      failureClassSource: 'metrics-original-class; history-fallback-current-classifier',
      legacyAttemptHistory: 'pre-v0.4.0-retry-paths-may-lack-claimed-events',
      deferredScope: 'automatic-evaluations-only',
      manualRetryDeniedNotDeferred: true,
    },
    note: '只读统计：优先用 state.metrics 持久化计数（失败按原分类；含忙/冷却暂缓），并用 retained counted history 做下界核对（持久值不足取 max(计数,同口径已标记历史)+未标记旧事件，标 metrics-below-history/覆盖不全；缺失桶可从 history 补回；失败类别回退时标 failed-class-from-history）；未标记 counted 的旧 history/旧写者事件补计；无可用 metrics 时回退全部 history（statsExclude 初始预领取永不计）；初始正式尝试在第二次 claimed 写盘时记 counted history。不写文件、不加锁、不读私聊/inbox，不输出原始报错/标题；读 accounts 账号表决定范围。忙/冷却暂缓只在自动评估时计，手动 retry 被拒不计；metricsStartedAt 之前未记录暂缓。旧 history 中 v0.4.0 前重试可能缺 claimed（旧日期 attempts 偏低），旧 failed 按当前规则从 note 重建（不输出原文）。计数溢出夹到 MAX_SAFE_INTEGER 并标 overflow；非法日期键丢弃只报 date:null/invalid-date。按本地日桶、不承诺精确 as-of；--as 是现有本地账号选择，不是身份鉴权',
  }
}

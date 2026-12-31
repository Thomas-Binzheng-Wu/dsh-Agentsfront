// apps/notify/lib.mjs —— 通知中心（来源 task blocked + handoff 邀请；目标 DSH 主会话 / Codex 线程）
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
import { codexActivityFor } from './codex-activity.mjs'
import { INBOX_PATH, COLLAB_DIR, ROOMS_PATH, resolveDeliveryTarget, ensureOwnerToRoom, inboxHas } from '../../core/transport.mjs'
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
const BRIDGE_KINDS = new Set(['codex', 'qwen', 'antigravity'])
const BRIDGE_CONFIG = { codex: 'codex.json', qwen: 'qwen.json', antigravity: 'antigravity.json' }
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
const MANUAL_FAILURE_PATTERNS = [
  { category: 'arrearage', re: /Arrearage|good standing|Access denied|access denied|欠费|in good standing/i },
  { category: 'auth', re: /\b401\b|\b403\b|Unauthorized|Forbidden|鉴权|权限不足|permission denied|authentication/i },
  { category: 'parameter', re: /\b400\b|invalid|bad request|参数(?:错误|不合法)?/i },
  { category: 'quota', re: /quota|额度|余额不足|insufficient|exceeded.*limit/i },
]
const TRANSIENT_FAILURE_RE = /超时|timeout|ECONN|ETIMEDOUT|ENOTFOUND|temporar|暂时|稍后再试|busy|忙碌|被占用|没拿到|读不了群聊房间表/i

function jitterFactor() { return 0.9 + Math.random() * 0.2 }
function parseRetryAfterMs(text) {
  const m = /([0-9]+)\s*秒/.exec(String(text || ''))
  return m ? Math.max(0, Number(m[1]) * 1000) : 0
}
// confirmedNotDelivered=false 表示不能确认未入队（未知）：不重试。
export function classifyFailureText(text, { confirmedNotDelivered = true } = {}) {
  const err = String(text || '')
  if (!confirmedNotDelivered) return { kind: 'unknown', category: 'unknown-delivery' }
  if (/限流/.test(err)) return { kind: 'rate_limit', category: 'rate_limit', retryAfterMs: parseRetryAfterMs(err) }
  for (const p of MANUAL_FAILURE_PATTERNS) if (p.re.test(err)) return { kind: 'manual', category: p.category }
  if (TRANSIENT_FAILURE_RE.test(err)) return { kind: 'transient', category: 'transient' }
  return { kind: 'manual', category: 'unknown' }
}

// 把失败写进 wake：manual 停住等 notify retry；rate_limit 按 Retry-After/剩余冷却；transient 60s/5m/15m/30m+jitter，四次后转 manual。
function applyFailure(wake, cls, now, nowIso, { error } = {}) {
  wake.state = 'failed'
  wake.error = safe(error !== undefined ? error : wake.error || '')
  wake.updatedAt = nowIso
  wake.nextAttemptAt = null
  const kind = cls && cls.kind ? cls.kind : 'manual'
  wake.failureCategory = cls && cls.category ? cls.category : (kind === 'manual' ? 'unknown' : kind)
  if (kind === 'rate_limit') {
    wake.failureKind = 'rate_limit'
    const after = Number.isFinite(Number(cls.retryAfterMs)) ? Number(cls.retryAfterMs) : 0
    if (after > 0) wake.nextAttemptAt = iso(now + after)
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
  return wake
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
  rec.history.push({ at, action, ...(note ? { note: String(note).slice(0, 300) } : {}) })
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

export function collectValidItems(account, board, { accounts = null, now = Date.now() } = {}) {
  const tasks = collectTaskItems(account, board)
  const handoffs = collectHandoffItems(account, board, { accounts, now })
  const when = (it) => String(it.source === 'handoff' ? (it.deliveredAt || '') : (it.blockedAt || ''))
  const order = { task: 0, handoff: 1 }
  return [...tasks, ...handoffs].sort((a, b) => when(a).localeCompare(when(b)) || (order[a.source] - order[b.source]) || String(a.handoffId || a.taskId).localeCompare(String(b.handoffId || b.taskId)))
}

// known：按来源分组；兼容旧扁平格式 known[account][taskId]=episode（读时无损迁移到 task 组）。
export function knownFor(state, accountId) {
  const cur = state.known && state.known[accountId]
  let task = {}
  let handoff = {}
  if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
    if (cur.task && typeof cur.task === 'object' && !Array.isArray(cur.task)) task = { ...cur.task }
    if (cur.handoff && typeof cur.handoff === 'object' && !Array.isArray(cur.handoff)) handoff = { ...cur.handoff }
    for (const [key, val] of Object.entries(cur)) {
      if (key === 'task' || key === 'handoff') continue
      if (typeof val === 'number' || typeof val === 'string') task[key] = val
    }
  }
  if (!state.known || typeof state.known !== 'object') state.known = {}
  state.known[accountId] = { task, handoff }
  return state.known[accountId]
}

function itemStamp(it) {
  return it.source === 'handoff' ? String(it.seq) : String(it.episode)
}
function knownStamp(known, it) {
  return it.source === 'handoff' ? known.handoff[it.handoffId] : known.task[it.taskId]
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
  if (route.kind !== 'dsh' && !BRIDGE_KINDS.has(route.kind)) return { state: 'unsupported', error: '目前只接 DSH 主会话 / Codex / Qwen / Antigravity（当前 ' + route.kind + '）' }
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
  if (route.kind === 'qwen' || route.kind === 'antigravity') return { kind: route.kind, target: String(route.member.target || 'primary'), sessionId: route.member.sessionId || null, room }
  return { kind: route.kind, room }
}

export function deliverWake(account, wake, { now = Date.now() } = {}) {
  let phase = 'pre'
  try {
    const route = resolveDeliveryTarget(account)
    if (!route || route.error) throw new Error(route && route.error ? route.error : '没有投递目标')
    if (route.kind !== 'dsh' && !BRIDGE_KINDS.has(route.kind)) throw new Error('目前只接 DSH 主会话 / Codex / Qwen / Antigravity（当前 ' + route.kind + '）')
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
      '查看当前有效事项（task blocked / handoff 邀请等；这会把这一个唤醒标为已读；已读不代表已处理，task/handoff 仍回原应用处理）。',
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
    history: [{ at, action: 'claimed' }],
  }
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
  const known = knownFor(state, account.id)
  if (!items.some((it) => isFreshItem(known, it))) return { ok: false, reason: 'already-known' }
  const idle = targetIdleFor(account, now)
  if (idle.state !== 'idle') return { ok: false, reason: 'not-idle:' + idle.state }
  return { ok: true, items }
}

/**
 * 评估通知：写操作后立即调用 / clock sweep 补查 / 手动 sweep。
 * - 同一账号同一来源最多一个打开唤醒（claimed/enqueued/failed/unknown）；打开期间新阻塞只更新 items；
 * - 无打开唤醒时，仅当订阅 wake=true、未暂停、存在未读新事项、目标 DSH 主会话 / Codex 线程 idle 才领取 wake ID；
 * - 领取后先落盘 claimed，入队前再次复核（订阅/有效项/忙闲），失败则关闭且不写 inbox；
 * - enqueued / unknown 不自动重发；failed（明确未入队）在补查时可重试；stale claimed 无入队证据转 unknown。
 */
export function evaluateNotify({ now = Date.now(), trigger = 'sweep', deliver = deliverWake, accounts = null } = {}) {
  return withNotifyLock(() => {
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
      let present = false
      try { present = inboxHas(w.entryId) } catch { present = false }
      if (present) {
        w.state = 'enqueued'; w.enqueuedAt = w.enqueuedAt || nowIso; w.updatedAt = nowIso
        pushHistory(w, 'enqueued', 'recovered: inbox entry present', nowIso)
        results.push({ account: w.account, action: 'recovered-enqueued', wakeId: w.id })
        continue
      }
      const at = Date.parse(w.claimedAt || w.createdAt || '')
      if (Number.isFinite(at) && now - at >= WAKE_STALE_MS) {
        w.state = 'unknown'; w.error = 'claimed but no enqueue evidence; 结果未知不自动重发'; w.updatedAt = nowIso
        pushHistory(w, 'unknown', w.error, nowIso)
        results.push({ account: w.account, action: 'unknown', wakeId: w.id })
      }
    }
    // 1b) 桥唤醒回执：入队后 dsh-collab 明确 dispatch-failed（非 held、且发生在最近一次投递尝试之后）→ 按原因分类
    for (const w of state.wakes) {
      if (!w || w.state !== 'enqueued') continue
      if (!w.target || !BRIDGE_KINDS.has(w.target.kind)) continue
      const r = latestReceiptForEntry(w.entryId)
      if (!r) continue
      const attemptAt = Date.parse(w.deliveryAttemptAt || w.enqueuedAt || w.createdAt || '')
      const at = Date.parse(r.at || '')
      if (!Number.isFinite(at)) continue
      if (Number.isFinite(attemptAt) && at < attemptAt) continue
      if (r.ok === true) {
        // 明确成功才清跨尝试计数（enqueue 成功不算）
        if (w.retryCount || w.nextAttemptAt || w.failureKind || w.failureCategory) {
          clearRetryState(w); w.updatedAt = nowIso
        }
        continue
      }
      if (r.reason === 'held') continue
      // qwen/antigravity 桥会把接收者的回答回送给发送方；通知发送方是「Agents 前端」（不是账号），
      // 回复送达失败时回执会写 ok:false，但消息本身已送达且对方已回答——不能当未投递重发。
      if (/回复送达失败/.test(String(r.error || ''))) continue
      if (r.reason !== 'dispatch-failed') continue
      const errText = String(r.error || '')
      if (!/未投递/.test(errText)) continue // 结果未知（如超时）不算未投递，不自动重发
      w.error = safe(errText)
      const cls = classifyFailureText(errText, { confirmedNotDelivered: true })
      applyFailure(w, cls, now, nowIso)
      pushHistory(w, 'failed', 'receipt(' + (w.failureKind || 'manual') + '): ' + w.error, nowIso)
      results.push({ account: w.account, action: 'failed-receipt', wakeId: w.id, error: w.error, failureKind: w.failureKind })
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
      let open = wakeOpenFor(state, account.id)
      if (open) {
        if (!sameItems(open.items, items)) {
          open.items = items.map((x) => ({ ...x }))
          const ss = sourcesOf(items)
          open.source = ss.source; open.sources = ss.sources
          open.updatedAt = nowIso
        }
        if (!items.length) {
          open.state = 'closed'; open.closedAt = nowIso; open.closeReason = 'no-valid-items'; open.updatedAt = nowIso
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
        try {
          const dr = deliver(account, wake, { now, accounts: accountsList })
          wake.state = 'enqueued'; wake.enqueuedAt = nowIso; wake.error = null; wake.updatedAt = nowIso
          wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null
          if (dr && dr.entryId) wake.entryId = dr.entryId
          if (dr && dr.target) wake.target = dr.target
          pushHistory(wake, 'enqueued', trigger, nowIso)
          results.push({ account: account.id, action: 'enqueued', wakeId: wake.id, entryId: wake.entryId })
        } catch (e) {
          wake.error = safe(e && e.message || e)
          if (e && e.notDelivered === true) {
            applyFailure(wake, classifyFailureText(wake.error, { confirmedNotDelivered: true }), now, nowIso)
            pushHistory(wake, 'failed', wake.error, nowIso)
            results.push({ account: account.id, action: 'failed', wakeId: wake.id, error: wake.error, failureKind: wake.failureKind })
          } else {
            wake.state = 'unknown'; wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null; wake.updatedAt = nowIso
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
            open.deliveryAttemptAt = nowIso
            open.nextAttemptAt = null
            try {
              const dr = deliver(account, open, { now, accounts: accountsList })
              open.state = 'enqueued'; open.enqueuedAt = nowIso; open.error = null; open.updatedAt = nowIso
              open.nextAttemptAt = null; open.failureKind = null; open.failureCategory = null
              if (dr && dr.entryId) open.entryId = dr.entryId
              if (dr && dr.target) open.target = dr.target
              pushHistory(open, 'enqueued', 'retry', nowIso)
              results.push({ account: account.id, action: 'enqueued-retry', wakeId: open.id, entryId: open.entryId })
            } catch (e) {
              open.error = safe(e && e.message || e)
              if (e && e.notDelivered === true) {
                applyFailure(open, classifyFailureText(open.error, { confirmedNotDelivered: true }), now, nowIso)
                pushHistory(open, 'failed', open.error, nowIso)
                results.push({ account: account.id, action: 'failed-retry', wakeId: open.id, error: open.error, failureKind: open.failureKind })
              } else {
                open.state = 'unknown'; open.failureKind = null; open.failureCategory = null; open.nextAttemptAt = null; open.updatedAt = nowIso
                pushHistory(open, 'unknown', '投递结果未知（retry）：' + open.error, nowIso)
                results.push({ account: account.id, action: 'unknown-retry', wakeId: open.id, error: open.error })
              }
            }
            writeNotifyState(state)
          }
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

// ── 读取（list = 拉取当前有效事项；读取即确认已读） ──────────────────

export function notifyList({ actor, now = Date.now() }) {
  return withNotifyLock(() => {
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
      open.state = 'read'; open.readAt = nowIso; open.updatedAt = nowIso
      clearRetryState(open)
      pushHistory(open, 'read', 'notify list', nowIso)
      wakeOut = { ...open }
    }
    if (subs.length) {
      const known = knownFor(state, actor.id)
      for (const it of items) {
        if (it.source === 'handoff') known.handoff[it.handoffId] = it.seq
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
export function notifyRetry({ actor, id, now = Date.now() }) {
  return withNotifyLock(() => {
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
    if (!recheck.ok) throw new Error('不能重试：' + recheckReasonText(recheck.reason))
    wake.items = recheck.items.map((x) => ({ ...x }))
    const ss = sourcesOf(wake.items)
    wake.source = ss.source; wake.sources = ss.sources
    wake.deliveryAttemptAt = nowIso
    wake.nextAttemptAt = null
    wake.updatedAt = nowIso
    try {
      const dr = deliverWake(account, wake, { now })
      wake.state = 'enqueued'; wake.enqueuedAt = nowIso; wake.error = null; wake.updatedAt = nowIso
      wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null
      if (dr && dr.entryId) wake.entryId = dr.entryId
      if (dr && dr.target) wake.target = dr.target
      pushHistory(wake, 'enqueued', 'manual', nowIso)
      writeNotifyState(state)
      return { ...wake }
    } catch (e) {
      wake.error = safe(e && e.message || e)
      if (e && e.notDelivered === true) {
        applyFailure(wake, classifyFailureText(wake.error, { confirmedNotDelivered: true }), now, nowIso)
        pushHistory(wake, 'failed', 'manual retry: ' + wake.error, nowIso)
      } else {
        wake.state = 'unknown'; wake.failureKind = null; wake.failureCategory = null; wake.nextAttemptAt = null; wake.updatedAt = nowIso
        pushHistory(wake, 'unknown', 'manual retry 结果未知：' + wake.error, nowIso)
      }
      writeNotifyState(state)
      throw new Error('重试失败：' + wake.error)
    }
  })
}

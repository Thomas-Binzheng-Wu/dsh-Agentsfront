// apps/decision/lib.mjs —— 决策记录（跨会话可追溯的 ADR；2027-01-01）
// 数据 data/decision/{decisions.json, seen.json, decision.lock/}
// 记录写入后不可改删：要改就用新决定 --supersedes 旧决定；旧记录保留并标记 supersededBy。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

export const DECISION_DIR = path.join(DATA_ROOT, 'decision')
export const DECISIONS_PATH = path.join(DECISION_DIR, 'decisions.json')
export const SEEN_PATH = path.join(DECISION_DIR, 'seen.json')
export const LOCK_DIR = path.join(DECISION_DIR, 'decision.lock')
export const MAX_TITLE_CHARS = 200
export const MAX_TEXT_CHARS = 4000
export const MAX_TAGS = 12
export const MAX_TAG_CHARS = 32
export const MAX_CONFIRMERS = 20
export const MAX_SUPERSEDES = 20
export const MAX_DECISIONS = 2000
export const DECISION_STATUSES = ['active', 'superseded']
const ID_RE = /^d-[a-z0-9]+-[a-z0-9]+$/
const TAG_RE = /^[a-z0-9\u4e00-\u9fff_-]+$/
const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

export function parseDecisionRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^(?:decision|adr):/i.test(s)) s = s.replace(/^(?:decision|adr):/i, '')
  return ID_RE.test(s) ? s : null
}
export function emptyStore() { return { version: 1, seq: 0, decisions: [] } }
export function readStore() {
  let raw
  try { raw = fs.readFileSync(DECISIONS_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { store: emptyStore(), error: null, missing: true }
    return { store: null, error: '读不了决策记录：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { store: null, error: '决策记录不是合法 JSON：' + DECISIONS_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.decisions)) return { store: null, error: '决策记录格式不对：' + DECISIONS_PATH }
  if (!Number.isFinite(Number(j.seq))) j.seq = j.decisions.reduce((n, e) => Math.max(n, Number(e && e.seq) || 0), 0)
  return { store: j, error: null }
}
export function readSeen() {
  try {
    const j = JSON.parse(fs.readFileSync(SEEN_PATH, 'utf8'))
    return j && typeof j === 'object' && j.accounts && typeof j.accounts === 'object' ? j.accounts : {}
  } catch { return {} }
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
}
export function saveStore(store, seen) {
  fs.mkdirSync(DECISION_DIR, { recursive: true })
  writeJsonAtomic(DECISIONS_PATH, store)
  if (seen) writeJsonAtomic(SEEN_PATH, { version: 1, accounts: seen })
}
export function mutateStore(fn) {
  fs.mkdirSync(DECISION_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('决策记录被占用（decision.lock 8 秒没拿到），稍后再试')
  try {
    const { store, error } = readStore()
    if (error) throw new Error(error)
    const seen = readSeen()
    const out = fn(store, seen)
    saveStore(store, seen)
    return out
  } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

export function findDecision(store, id) { return (store.decisions || []).find((e) => e && e.id === id) || null }
export function sortDecisions(list) {
  return [...list].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0) || String(a.id).localeCompare(String(b.id)))
}
export function tokenizeQuery(q) {
  return String(q ?? '').toLowerCase().split(/\s+/).map((s) => s.trim()).filter(Boolean)
}
export function searchDecisions(decisions, query) {
  const tokens = tokenizeQuery(query)
  if (!tokens.length) return []
  const hits = []
  for (const e of (decisions || [])) {
    if (!e || typeof e !== 'object') continue
    const hay = [e.title, e.context, e.reason, (Array.isArray(e.tags) ? e.tags.join(' ') : ''), (Array.isArray(e.confirmedBy) ? e.confirmedBy.join(' ') : ''), e.createdByName].join('\n').toLowerCase()
    if (tokens.every((t) => hay.includes(t))) hits.push(e)
  }
  return sortDecisions(hits)
}
// 未读：别人记录的新决定（seq > 我的游标）。
export function unreadDecisions(store, seen, accountId) {
  const cur = Number(seen && seen[accountId]) || 0
  return (store.decisions || []).filter((e) => e && e.createdBy !== accountId && (Number(e.seq) || 0) > cur)
}
function bumpSeq(store) { store.seq = (Number(store.seq) || 0) + 1; return store.seq }
function newDecisionId(store) {
  for (let n = 0; n < 50; n++) {
    const id = 'd-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!store.decisions.some((e) => e && e.id === id)) return id
  }
  throw new Error('生成决定 id 失败，请重试')
}

function checkRequired(raw, label, max) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(label + '不能为空。')
  if (Array.from(s).length > max) throw new Error(label + '太长了（最多 ' + max + ' 字）。')
  return s
}
function checkOptional(raw, label, max) {
  const s = raw === undefined || raw === null ? '' : String(raw).trim()
  if (Array.from(s).length > max) throw new Error(label + '太长了（最多 ' + max + ' 字）。')
  return s
}
export function normalizeTags(tags) {
  const out = []
  for (const raw of (tags || [])) {
    const s = String(raw ?? '').trim().toLowerCase()
    if (!s) continue
    if (!TAG_RE.test(s)) throw new Error('标签只能用小写字母/数字/中文/下划线/连字符：' + s)
    if (Array.from(s).length > MAX_TAG_CHARS) throw new Error('标签太长了（每个最多 ' + MAX_TAG_CHARS + ' 字）：' + s)
    if (!out.includes(s)) out.push(s)
  }
  if (out.length > MAX_TAGS) throw new Error('标签太多了（最多 ' + MAX_TAGS + ' 个）。')
  return out
}
function normalizeAccountIds(list, label, max) {
  const out = []
  for (const raw of (list || [])) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    if (!ACCOUNT_ID_RE.test(s)) throw new Error(label + '账号格式不对：' + s)
    if (!out.includes(s)) out.push(s)
  }
  if (out.length > max) throw new Error(label + '太多了（最多 ' + max + ' 个）。')
  return out
}
function normalizeSupersedes(store, list) {
  const ids = []
  for (const raw of (list || [])) {
    const id = parseDecisionRef(raw)
    if (!id) throw new Error('要替代的决定 id 不对：' + String(raw ?? ''))
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length > MAX_SUPERSEDES) throw new Error('一次最多替代 ' + MAX_SUPERSEDES + ' 条旧决定。')
  const olds = []
  for (const id of ids) {
    const old = findDecision(store, id)
    if (!old) throw new Error('找不到要替代的决定：' + id + '（decision list 看）')
    if (old.status === 'superseded') {
      throw new Error('决定 ' + id + ' 已经被 ' + (old.supersededBy || '另一条新决定') + ' 替代，不能再次替代；请替代当前生效的那条。')
    }
    if (old.status !== 'active') throw new Error('决定 ' + id + ' 不是生效状态（' + String(old.status || '?') + '），不能替代。')
    olds.push(old)
  }
  return olds
}

export function createDecision(store, seen, { actor, title, context = '', reason, confirmedBy = [], supersedes = [], tags = [], now = Date.now() }) {
  if ((store.decisions || []).length >= MAX_DECISIONS) throw new Error('决策记录满了（最多 ' + MAX_DECISIONS + ' 条）。')
  const t = checkRequired(title, '标题', MAX_TITLE_CHARS)
  const ctx = checkOptional(context, '背景', MAX_TEXT_CHARS)
  const r = checkRequired(reason, '采用理由', MAX_TEXT_CHARS)
  const tg = normalizeTags(tags)
  const conf = normalizeAccountIds(confirmedBy, '确认人', MAX_CONFIRMERS)
  if (!conf.length) throw new Error('至少需要一个确认人（--confirmed-by）。')
  const olds = normalizeSupersedes(store, supersedes)
  if (!actor || !actor.id) throw new Error('缺少记录人。')
  const at = new Date(now).toISOString()
  const seq = bumpSeq(store)
  const id = newDecisionId(store)
  const byName = actor.nickname || actor.id
  const decision = {
    id, seq, title: t, context: ctx, reason: r, confirmedBy: conf,
    status: 'active', supersedes: olds.map((d) => d.id), supersededBy: null, tags: tg,
    createdBy: actor.id, createdByName: byName, createdAt: at, updatedAt: at,
    history: [{ at, by: actor.id, byName, action: 'add' }],
  }
  for (const old of olds) {
    old.status = 'superseded'
    old.supersededBy = id
    old.updatedAt = at
    if (!Array.isArray(old.history)) old.history = []
    old.history.push({ at, by: actor.id, byName, action: 'superseded', note: id })
  }
  store.decisions.push(decision)
  // 不推进 seen[actor.id]：自己记录的新决定本来就不算自己的未读；
  // 推进游标会越过别人尚未读过的记录（未读由 list 明确清零）。
  return decision
}

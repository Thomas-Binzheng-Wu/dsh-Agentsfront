// apps/handoff/lib.mjs —— 交接单（v0.3.0 第一步）
// 数据：草稿 data/handoff/drafts.json、未读游标 data/handoff/seen.json；已送达记录在 data/task/board.json 的 handoffs。
// 锁：handoff 的所有写操作共用 data/task/board.lock；涉及项目校验时按 project.lock → board.lock 顺序拿锁。
// 提交：涉及归属/交接结果的写入只做一次 board.json 原子替换（tasks 与 handoffs 同文件）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'
import { findAccount, loadAccounts } from '../../core/accounts.mjs'
import * as T from '../task/lib.mjs'
import * as P from '../project/lib.mjs'

export const HANDOFF_DIR = path.join(DATA_ROOT, 'handoff')
export const DRAFTS_PATH = path.join(HANDOFF_DIR, 'drafts.json')
export const SEEN_PATH = path.join(HANDOFF_DIR, 'seen.json')

export const FIELD_MAX = 1000
export const REFS_MAX = 20
export const TTL_MIN_MS = 60 * 1000
export const TTL_MAX_MS = 30 * 24 * 60 * 60 * 1000
export const TTL_DEFAULT_MS = 7 * 24 * 60 * 60 * 1000
export const STATES = ['delivered', 'accepted', 'returned', 'withdrawn', 'expired']

const ID_RE = /^h-[a-z0-9]+-[a-z0-9]+$/
const cpLen = (s) => Array.from(String(s ?? '')).length

export function parseHandoffRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^handoff:/i.test(s)) s = s.slice(8)
  return ID_RE.test(s) ? s : null
}

export function parseTtl(raw) {
  const m = /^(\d+)\s*(s|m|h|d)?$/i.exec(String(raw ?? '').trim())
  if (!m) throw new Error('--ttl 格式应为 60s / 5m / 2h / 7d（60s–30d）')
  const unit = (m[2] || 's').toLowerCase()
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000
  const ms = Number(m[1]) * mult
  if (!Number.isFinite(ms) || ms < TTL_MIN_MS || ms > TTL_MAX_MS) throw new Error('--ttl 超出范围（60s–30d）')
  return ms
}

export function emptyDrafts() { return { version: 1, drafts: [] } }

export function readDrafts() {
  let raw
  try { raw = fs.readFileSync(DRAFTS_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') {
      const doc = emptyDrafts()
      return { doc, drafts: doc.drafts, error: null, missing: true }
    }
    return { doc: null, drafts: null, error: '读不了交接草稿：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { doc: null, drafts: null, error: '交接草稿不是合法 JSON：' + DRAFTS_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.drafts)) return { doc: null, drafts: null, error: '交接草稿格式不对：' + DRAFTS_PATH }
  return { doc: j, drafts: j.drafts, error: null }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
}
export function writeDrafts(draftsDoc) {
  fs.mkdirSync(HANDOFF_DIR, { recursive: true })
  writeJsonAtomic(DRAFTS_PATH, draftsDoc)
}
export function readSeen() {
  try {
    const j = JSON.parse(fs.readFileSync(SEEN_PATH, 'utf8'))
    return j && typeof j === 'object' && j.accounts && typeof j.accounts === 'object' ? j.accounts : {}
  } catch { return {} }
}
function writeSeen(seen) {
  fs.mkdirSync(HANDOFF_DIR, { recursive: true })
  writeJsonAtomic(SEEN_PATH, { version: 1, accounts: seen })
}

function acquireBoardLock() {
  const token = acquireLock(T.LOCK_DIR, 8000)
  if (!token) throw new Error('任务板被占用（board.lock 8 秒没拿到），稍后再试')
  return token
}
function acquireProjectLock() {
  const token = acquireLock(P.LOCK_DIR, 8000)
  if (!token) throw new Error('项目数据被占用（project.lock 8 秒没拿到），稍后再试')
  return token
}

/** 只拿 board.lock（不涉及项目校验）。 */
function withBoardLock(fn) {
  fs.mkdirSync(T.TASK_DIR, { recursive: true })
  const token = acquireBoardLock()
  try {
    const { board, error } = T.readBoard()
    if (error) throw new Error(error)
    return fn(board)
  } finally { try { releaseLock(T.LOCK_DIR, token) } catch { } }
}

/** 锁顺序固定 project.lock → board.lock；projectId=null 时只拿 board.lock。 */
function withLocks(projectId, fn) {
  fs.mkdirSync(T.TASK_DIR, { recursive: true })
  let pToken = null
  let bToken = null
  try {
    if (projectId) pToken = acquireProjectLock()
    bToken = acquireBoardLock()
    let projects = null
    if (projectId) {
      const { projects: pj, error: pe } = P.readProjects()
      if (pe) throw new Error(pe)
      projects = pj
    }
    const { board, error } = T.readBoard()
    if (error) throw new Error(error)
    return fn(board, projects)
  } finally {
    if (bToken) { try { releaseLock(T.LOCK_DIR, bToken) } catch { } }
    if (pToken) { try { releaseLock(P.LOCK_DIR, pToken) } catch { } }
  }
}

export function effectiveState(rec, now = Date.now()) {
  if (rec && rec.state === 'delivered' && rec.expiresAt && Date.parse(rec.expiresAt) <= now) return 'expired'
  return rec && rec.state
}

export function canViewHandoff(rec, caller) {
  return !!rec && !!caller && (caller.kind === 'owner' || rec.from === caller.id || rec.to === caller.id)
}

function isAgentAccount(account) { return !!account && !account.kind }
function canManageTask(task, account) {
  return !!task && !!account && (account.kind === 'owner' || task.creator === account.id || task.assignee === account.id)
}

// 待接手邀请当前是否仍可接手/退回（只读；复用 accept/return 前的快照与权限口径）。
// 返回 null = 可接手；否则 { kind, message } 说明冲突（task-missing / task-changed / changed）。
export function handoffConflict({ rec, board, accounts = null, projects = undefined, now = Date.now() } = {}) {
  if (!rec || rec.state !== 'delivered') return null
  if (effectiveState(rec, now) !== 'delivered') return null
  const task = T.findTask(board, rec.taskId)
  if (!task) return { kind: 'task-missing', message: '任务已删除，无法接手或退回。请联系发起人撤回旧邀请。' }
  if (!Number.isFinite(Number(task.seq)) || Number(task.seq) !== Number(rec.taskSeq) ||
      (task.assignee ?? null) !== (rec.taskAssignee ?? null) || task.status === 'done') {
    return { kind: 'task-changed', message: '任务已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。' }
  }
  const accs = Array.isArray(accounts) ? accounts : loadAccounts()
  const from = findAccount(accs, rec.from)
  if (!from || from.kind === 'bridge' || !canManageTask(task, from)) {
    return { kind: 'changed', message: '交接条件已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。' }
  }
  const target = findAccount(accs, rec.to)
  if (!target || !isAgentAccount(target)) {
    return { kind: 'changed', message: '交接条件已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。' }
  }
  if (rec.projectId) {
    let projectsDoc = projects
    if (projectsDoc === undefined) {
      const pr = P.readProjects()
      if (pr && pr.error) return { kind: 'changed', message: '交接条件已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。' }
      projectsDoc = pr && pr.projects
    }
    const project = P.findProject(projectsDoc, rec.projectId)
    if (!project || !P.isProjectMember(project, rec.from) || !P.isProjectMember(project, rec.to)) {
      return { kind: 'changed', message: '交接条件已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。' }
    }
  }
  return null
}

export function unreadHandoffs(board, seenDoc, accountId, now = Date.now()) {
  const cur = Number(seenDoc && seenDoc[accountId]) || 0
  return (board.handoffs || []).filter((h) => h && h.to === accountId && effectiveState(h, now) === 'delivered' && (Number(h.seq) || 0) > cur)
}

export function normalizeBody(body) {
  const out = {}
  for (const f of ['verified', 'open', 'next', 'acceptance']) {
    const s = String(body && body[f] !== undefined ? body[f] : '').trim()
    if (!s) throw new Error('交接单正文缺少必填字段：--' + f + '（去空白后不能为空）')
    if (cpLen(s) > FIELD_MAX) throw new Error('字段 ' + f + ' 太长了（最多 ' + FIELD_MAX + ' 个字符）')
    out[f] = s
  }
  const note = String(body && body.note !== undefined ? body.note : '').trim()
  if (cpLen(note) > FIELD_MAX) throw new Error('--note 太长了（最多 ' + FIELD_MAX + ' 个字符）')
  out.note = note
  return out
}

export function normalizeReason(reason) {
  const s = String(reason ?? '').trim()
  if (!s) throw new Error('退回必须说明理由（--reason）')
  if (cpLen(s) > FIELD_MAX) throw new Error('退回理由太长了（最多 ' + FIELD_MAX + ' 个字符）')
  return s
}

export function normalizeRefs(refs) {
  if (!Array.isArray(refs)) return []
  if (refs.length > REFS_MAX) throw new Error('资料引用最多 ' + REFS_MAX + ' 条')
  const out = []
  for (const r of refs) {
    if (!r || typeof r !== 'object') throw new Error('资料引用格式应为 app:id（如 drop:d-… / kb:k-…）')
    const app = String(r.app ?? '').trim()
    const id = String(r.id ?? '').trim()
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(app) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(id)) {
      throw new Error('资料引用格式应为 app:id（如 drop:d-… / kb:k-…）')
    }
    out.push({ app, id })
  }
  return out
}

function newHandoffId(usedIds) {
  for (let n = 0; n < 50; n++) {
    const id = 'h-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!usedIds.has(id)) return id
  }
  throw new Error('生成交接单 id 失败，请重试')
}

function handoffHistoryPush(rec, by, action, note = '') {
  if (!Array.isArray(rec.history)) rec.history = []
  const at = new Date().toISOString()
  rec.history.push({ at, by: by.id, byName: by.nickname || by.id, action, ...(note ? { note: String(note) } : {}) })
  return at
}

// ── 草稿 ────────────────────────────────────────────────────────────

export function createDraft({ accounts, actor, taskId, toId, projectId = null, body, refs = [] }) {
  const to = findAccount(accounts, toId)
  if (!to) throw new Error('找不到接收账号：' + toId + '（用 accounts 看账号表）')
  if (!isAgentAccount(to)) throw new Error('交接单只能交给 Agent 账号（不能是主人或微信机器人）：' + toId)
  const cleanBody = normalizeBody(body)
  const cleanRefs = normalizeRefs(refs)
  return withBoardLock((board) => {
    const task = T.findTask(board, taskId)
    if (!task) throw new Error('找不到任务：' + taskId + '（先 task add）')
    if (!canManageTask(task, actor)) throw new Error('只有任务创建者、负责人或主人能发起交接（' + taskId + '）')
    let pid = null
    if (projectId) {
      pid = P.parseProjectRef(projectId)
      if (!pid) throw new Error('项目 id 格式不对：' + projectId)
      const { projects, error } = P.readProjects()
      if (error) throw new Error(error)
      const pr = P.findProject(projects, pid)
      if (!pr) throw new Error('找不到项目：' + pid)
      if (!P.isProjectMember(pr, actor.id) || !P.isProjectMember(pr, to.id)) {
        throw new Error('带项目关联的交接单要求发起人与接收人都是项目 ' + pid + ' 的成员')
      }
    }
    const { doc, drafts: list, error } = readDrafts()
    if (error) throw new Error(error)
    const used = new Set([...list.map((d) => d && d.id), ...(board.handoffs || []).map((h) => h && h.id)])
    const id = newHandoffId(used)
    const at = new Date().toISOString()
    const draft = {
      id, projectId: pid, taskId, from: actor.id, fromName: actor.nickname || actor.id,
      to: to.id, toName: to.nickname || to.id, body: cleanBody, refs: cleanRefs,
      createdAt: at, updatedAt: at,
    }
    list.push(draft)
    writeDrafts(doc)
    return draft
  })
}

export function listDrafts({ actor }) {
  const { drafts: list, error } = readDrafts()
  if (error) throw new Error(error)
  return list.filter((d) => d && d.from === actor.id)
}

export function removeDraft({ actor, id }) {
  return withBoardLock((board) => {
    const existing = (board.handoffs || []).find((h) => h && h.id === id)
    if (existing) throw new Error('交接单 ' + id + ' 已经送达，不能删草稿（handoff show ' + id + '）')
    const { doc, drafts: list, error } = readDrafts()
    if (error) throw new Error(error)
    const i = list.findIndex((d) => d && d.id === id)
    if (i < 0) throw new Error('找不到交接单草稿：' + id + '（handoff drafts 看）')
    if (list[i].from !== actor.id) throw new Error('只有发起人能删除草稿（' + list[i].from + '）')
    const [removed] = list.splice(i, 1)
    writeDrafts(doc)
    return removed
  })
}

// ── 送达 ────────────────────────────────────────────────────────────

export function deliverHandoff({ accounts, actor, draftId, ttlMs = TTL_DEFAULT_MS }) {
  const ttl = Number(ttlMs)
  if (!Number.isFinite(ttl) || ttl < TTL_MIN_MS || ttl > TTL_MAX_MS) throw new Error('TTL 超出范围（60s–30d）')
  for (let attempt = 0; attempt < 3; attempt++) {
    const peek = readDrafts()
    if (peek.error) throw new Error(peek.error)
    const peekDraft = peek.drafts.find((d) => d && d.id === draftId)
    const peekProject = peekDraft ? (peekDraft.projectId || null) : null
    let out = null
    let retry = false
    withLocks(peekDraft ? peekProject : null, (board, projects) => {
      const existing = (board.handoffs || []).find((h) => h && h.id === draftId)
      if (existing) {
        // 幂等结果只给原发起人；不是发起人的重试不给记录、不清残稿
        if (existing.from !== actor.id) throw new Error('只有发起人能查看/重试这份交接单的送达结果（' + existing.from + '）')
        // 幂等：board 已提交、草稿残留 → 清草稿、不重复发单
        const { doc, drafts: list, error } = readDrafts()
        if (error) throw new Error(error)
        const i = list.findIndex((d) => d && d.id === draftId)
        if (i >= 0) { list.splice(i, 1); writeDrafts(doc) }
        out = { alreadyDelivered: true, handoff: existing }
        return
      }
      const { doc, drafts: list, error } = readDrafts()
      if (error) throw new Error(error)
      const draft = list.find((d) => d && d.id === draftId)
      if (!draft) throw new Error('找不到交接单草稿：' + draftId + '（handoff drafts 看）')
      if ((draft.projectId || null) !== (peekProject || null)) { retry = true; return }
      if (draft.from !== actor.id) throw new Error('只有发起人能把交接单送达（' + draft.from + '）')
      const from = findAccount(accounts, draft.from)
      if (!from || from.kind === 'bridge') throw new Error('发起人账号不可用：' + draft.from)
      const to = findAccount(accounts, draft.to)
      if (!to) throw new Error('找不到接收账号：' + draft.to)
      if (!isAgentAccount(to)) throw new Error('交接单只能交给 Agent 账号（不能是主人或微信机器人）：' + draft.to)
      const task = T.findTask(board, draft.taskId)
      if (!task) throw new Error('找不到任务：' + draft.taskId + '（任务被删，交接无效）')
      if (!canManageTask(task, from)) throw new Error('发起人已没有任务管理权（任务负责人变了），不能送达')
      if (task.status === 'done') throw new Error('任务已完成（done），先 task reopen 再交接')
      const taskSeq = Number(task.seq)
      if (!Number.isFinite(taskSeq) || taskSeq <= 0 || Math.floor(taskSeq) !== taskSeq) {
        throw new Error('任务缺少有效的变更序号（task.seq），不能送达')
      }
      if (draft.projectId) {
        const pr = P.findProject(projects, draft.projectId)
        if (!pr) throw new Error('找不到项目：' + draft.projectId)
        if (!P.isProjectMember(pr, draft.from) || !P.isProjectMember(pr, draft.to)) {
          throw new Error('带项目关联的交接单要求发起人与接收人都是项目 ' + draft.projectId + ' 的成员')
        }
      }
      const now = Date.now()
      const at = new Date(now).toISOString()
      const seq = (Number(board.handoffSeq) || 0) + 1
      board.handoffSeq = seq
      const rec = {
        id: draft.id, seq, state: 'delivered',
        from: draft.from, fromName: draft.fromName || from.nickname || from.id,
        to: draft.to, toName: draft.toName || to.nickname || to.id,
        projectId: draft.projectId || null,
        taskId: draft.taskId,
        taskSeq, taskAssignee: task.assignee ?? null, taskStatus: task.status,
        body: draft.body, refs: draft.refs || [],
        createdAt: draft.createdAt, deliveredAt: at, expiresAt: new Date(now + ttl).toISOString(),
        resolvedAt: null, resolvedBy: null, resolutionNote: null,
        history: [{ at, by: from.id, byName: from.nickname || from.id, action: 'delivered', note: '' }],
      }
      board.handoffs.push(rec)
      T.saveBoard(board) // 一次原子替换；不碰 task/seen
      const i = list.findIndex((d) => d && d.id === draftId)
      if (i >= 0) { list.splice(i, 1); writeDrafts(doc) }
      out = { handoff: rec }
    })
    if (retry) continue
    return out
  }
  throw new Error('草稿在送达期间被修改，请重试')
}

// ── 接手 / 退回 / 撤回 ────────────────────────────────────────────────

export function acceptHandoff({ accounts, actor, id }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const peekRes = T.readBoard()
    if (peekRes.error) throw new Error(peekRes.error)
    const peekRec = (peekRes.board.handoffs || []).find((h) => h && h.id === id)
    const peekProject = peekRec ? (peekRec.projectId || null) : null
    let out = null
    let retry = false
    withLocks(peekProject, (board, projects) => {
      const rec = (board.handoffs || []).find((h) => h && h.id === id)
      if (!rec) throw new Error('找不到交接单：' + id)
      if (!canViewHandoff(rec, actor)) throw new Error('无权查看这份交接单（只有发起人、接收人或主人）')
      if ((rec.projectId || null) !== (peekProject || null)) { retry = true; return }
      if (actor.id !== rec.to) throw new Error('只有指定接收人（' + (rec.toName || rec.to) + '）能接手')
      if (rec.state !== 'delivered') throw new Error('交接单当前是 ' + rec.state + '，不能接手')
      const now = Date.now()
      if (rec.expiresAt && now >= Date.parse(rec.expiresAt)) {
        rec.state = 'expired'
        rec.resolvedAt = new Date(now).toISOString()
        rec.resolvedBy = actor.id
        handoffHistoryPush(rec, actor, 'expired', '接手时已过期')
        T.saveBoard(board)
        out = { expired: true, handoff: rec, message: '交接单已过期（' + rec.expiresAt + ' 前有效），不能接手' }
        return
      }
      const task = T.findTask(board, rec.taskId)
      if (!task) throw new Error('冲突：任务已被删除（' + rec.taskId + '），不能接手')
      if (!Number.isFinite(Number(task.seq))) throw new Error('冲突：任务缺少变更序号，不能接手')
      if (Number(task.seq) !== Number(rec.taskSeq) || (task.assignee ?? null) !== (rec.taskAssignee ?? null)) {
        throw new Error('冲突：任务在交接单送达后已变化（当前负责人 ' + (task.assigneeName || task.assignee || '未认领') + '，状态 ' + task.status + '），请复核后再处理')
      }
      if (task.status === 'done') throw new Error('冲突：任务已完成（done），不能接手')
      if (rec.projectId) {
        const pr = P.findProject(projects, rec.projectId)
        if (!pr) throw new Error('冲突：关联项目已不存在（' + rec.projectId + '），不能接手')
        if (!P.isProjectMember(pr, rec.from) || !P.isProjectMember(pr, rec.to)) {
          throw new Error('冲突：发起人或接收人已不是项目 ' + rec.projectId + ' 的成员，不能接手')
        }
      }
      const from = findAccount(accounts, rec.from)
      if (!from || from.kind === 'bridge' || !canManageTask(task, from)) {
        throw new Error('冲突：发起人已无任务管理权，不能接手')
      }
      const target = findAccount(accounts, rec.to)
      if (!target || !isAgentAccount(target)) throw new Error('冲突：接收人账号不可用（只能是 Agent 账号）')
      // 同一次 board.json 替换：接手结果 + 负责人 + 任务历史（touch 一次）
      task.assignee = target.id
      task.assigneeName = target.nickname || target.id
      if (task.status === 'blocked') {
        // 保留 blocked 状态与 blockedReason，不因换人自动解除阻塞
      } else {
        task.status = 'doing'
      }
      // 公开的 task.history 不带私有交接单号或正文（只用动作名；接手人记在 by/byName）
      T.touchTask(board, task, actor, 'handoff-accepted', '')
      rec.state = 'accepted'
      rec.resolvedAt = new Date(now).toISOString()
      rec.resolvedBy = actor.id
      handoffHistoryPush(rec, actor, 'accepted', '')
      T.saveBoard(board)
      out = { handoff: rec, task }
    })
    if (retry) continue
    return out
  }
  throw new Error('交接单在校验期间发生变化，请重试')
}

export function returnHandoff({ accounts, actor, id, reason }) {
  const cleanReason = normalizeReason(reason)
  return withLocks(null, (board) => {
    const rec = (board.handoffs || []).find((h) => h && h.id === id)
    if (!rec) throw new Error('找不到交接单：' + id)
    if (!canViewHandoff(rec, actor)) throw new Error('无权查看这份交接单（只有发起人、接收人或主人）')
    if (actor.id !== rec.to) throw new Error('只有指定接收人（' + (rec.toName || rec.to) + '）能退回')
    if (rec.state !== 'delivered') throw new Error('交接单当前是 ' + rec.state + '，不能退回')
    const now = Date.now()
    if (rec.expiresAt && now >= Date.parse(rec.expiresAt)) {
      rec.state = 'expired'
      rec.resolvedAt = new Date(now).toISOString()
      rec.resolvedBy = actor.id
      handoffHistoryPush(rec, actor, 'expired', '退回时已过期')
      T.saveBoard(board)
      return { expired: true, handoff: rec, message: '交接单已过期（' + rec.expiresAt + ' 前有效），不能退回' }
    }
    const task = T.findTask(board, rec.taskId)
    if (!task) throw new Error('冲突：任务已被删除（' + rec.taskId + '），不能退回')
    if (!Number.isFinite(Number(task.seq))) throw new Error('冲突：任务缺少变更序号，不能退回')
    if (Number(task.seq) !== Number(rec.taskSeq) || (task.assignee ?? null) !== (rec.taskAssignee ?? null)) {
      throw new Error('冲突：任务在交接单送达后已变化（当前负责人 ' + (task.assigneeName || task.assignee || '未认领') + '，状态 ' + task.status + '），不能退回')
    }
    rec.state = 'returned'
    rec.resolutionNote = cleanReason
    rec.resolvedAt = new Date(now).toISOString()
    rec.resolvedBy = actor.id
    handoffHistoryPush(rec, actor, 'returned', cleanReason)
    T.saveBoard(board)
    return { handoff: rec }
  })
}

export function withdrawHandoff({ accounts, actor, id }) {
  return withLocks(null, (board) => {
    const rec = (board.handoffs || []).find((h) => h && h.id === id)
    if (!rec) throw new Error('找不到交接单：' + id)
    if (!canViewHandoff(rec, actor)) throw new Error('无权查看这份交接单（只有发起人、接收人或主人）')
    if (actor.id !== rec.from) throw new Error('只有发起人能撤回交接单（' + rec.from + '）')
    if (rec.state !== 'delivered') throw new Error('交接单当前是 ' + rec.state + '，不能撤回')
    const now = Date.now()
    if (rec.expiresAt && now >= Date.parse(rec.expiresAt)) {
      // 先验身份及状态；过期按 expired，不能覆盖为 withdrawn；不依赖任务/项目仍在
      rec.state = 'expired'
      rec.resolvedAt = new Date(now).toISOString()
      rec.resolvedBy = actor.id
      handoffHistoryPush(rec, actor, 'expired', '撤回时已过期')
      T.saveBoard(board)
      return { expired: true, handoff: rec, message: '交接单已过期（' + rec.expiresAt + ' 前有效），按 expired 处理，不能撤回' }
    }
    rec.state = 'withdrawn'
    rec.resolvedAt = new Date(now).toISOString()
    rec.resolvedBy = actor.id
    handoffHistoryPush(rec, actor, 'withdrawn', '')
    T.saveBoard(board)
    return { handoff: rec }
  })
}

// ── 查询 ────────────────────────────────────────────────────────────

export function listHandoffs({ actor, states = null, accounts = null }) {
  fs.mkdirSync(T.TASK_DIR, { recursive: true })
  const token = acquireBoardLock()
  try {
    const { board, error } = T.readBoard()
    if (error) throw new Error(error)
    const now = Date.now()
    const accs = Array.isArray(accounts) ? accounts : loadAccounts()
    let list = (board.handoffs || []).filter((h) => h && typeof h === 'object' && canViewHandoff(h, actor))
    if (states && states.length) list = list.filter((h) => states.includes(effectiveState(h, now)))
    list = [...list].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))
    const out = list.map((h) => {
      const f = P.filterVisibleRefs(h.refs, actor)
      const conflict = handoffConflict({ rec: h, board, accounts: accs, now })
      return { ...h, refs: f.visible, hiddenRefCount: f.hiddenCount, effectiveState: effectiveState(h, now), ...(conflict ? { conflict } : {}) }
    })
    let cleared = 0
    if (!states || !states.length) {
      // 无筛选：推进到本次快照的 handoffSeq 上限（锁内取 max(旧值, 快照上限)）；之后新到的 seq 仍未读
      const seen = readSeen()
      const old = Number(seen[actor.id]) || 0
      cleared = unreadHandoffs(board, seen, actor.id, now).length
      const snapshotSeq = Number(board.handoffSeq) || 0
      if (snapshotSeq > old) { seen[actor.id] = snapshotSeq; writeSeen(seen) }
    }
    return { handoffs: out, cleared }
  } finally { try { releaseLock(T.LOCK_DIR, token) } catch { } }
}

export function showHandoff({ actor, id, accounts = null }) {
  const { board, error } = T.readBoard()
  if (error) throw new Error(error)
  const rec = (board.handoffs || []).find((h) => h && h.id === id)
  if (!rec) throw new Error('找不到交接单：' + id)
  if (!canViewHandoff(rec, actor)) throw new Error('无权查看这份交接单（只有发起人、接收人或主人）')
  const f = P.filterVisibleRefs(rec.refs, actor)
  const now = Date.now()
  const accs = Array.isArray(accounts) ? accounts : loadAccounts()
  const conflict = handoffConflict({ rec, board, accounts: accs, now })
  return { ...rec, refs: f.visible, hiddenRefCount: f.hiddenCount, effectiveState: effectiveState(rec, now), ...(conflict ? { conflict } : {}) }
}

// apps/task/lib.mjs —— 任务板（本地最小版，2026-12-29）：数据 data/task/{board.json,seen.json,board.lock/}
// 状态：open（待认领）→ doing（已认领/被指派）→ blocked（卡住，带原因）/ done（完成）；可 reopen。
// 并发：所有写操作在 data/task/board.lock（core/lock 稳定目录锁）下串行 → claim 原子独占。
// 未读：见 seen.json 的每账号游标（全局 seq）；跟任务有关（创建者/负责人）的任务 seq > 游标 即未读；list 清零。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

export const TASK_DIR = path.join(DATA_ROOT, 'task')
export const BOARD_PATH = path.join(TASK_DIR, 'board.json')
export const SEEN_PATH = path.join(TASK_DIR, 'seen.json')
export const LOCK_DIR = path.join(TASK_DIR, 'board.lock')
export const PRIORITIES = ['P0', 'P1', 'P2']
export const STATUSES = ['open', 'doing', 'blocked', 'done']
export const STATUS_ZH = { open: '待认领', doing: '进行中', blocked: '卡住了', done: '已完成' }
export const MAX_TITLE_CHARS = 200
export const MAX_DESC_CHARS = 4000
export const MAX_REASON_CHARS = 1000
const ID_RE = /^t-[a-z0-9]+-[a-z0-9]+$/
const PR_RANK = { P0: 0, P1: 1, P2: 2 }

export function parseTaskRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^task:/i.test(s)) s = s.slice(5)
  return ID_RE.test(s) ? s : null
}
export function emptyBoard() { return { version: 1, seq: 0, handoffSeq: 0, tasks: [], handoffs: [] } }

export function readBoard() {
  let raw
  try { raw = fs.readFileSync(BOARD_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { board: emptyBoard(), error: null, missing: true }
    return { board: null, error: '读不了任务板：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { board: null, error: '任务板不是合法 JSON：' + BOARD_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.tasks)) return { board: null, error: '任务板格式不对：' + BOARD_PATH }
  if (!Number.isFinite(Number(j.seq))) j.seq = j.tasks.reduce((n, t) => Math.max(n, Number(t && t.seq) || 0), 0)
  // v0.3.0 step 1：已送达的交接单与任务归属同写 board.json（旧板缺这两个字段时补默认值）
  if (!Array.isArray(j.handoffs)) j.handoffs = []
  if (!Number.isFinite(Number(j.handoffSeq))) j.handoffSeq = 0
  j.handoffSeq = Math.max(Number(j.handoffSeq) || 0, ...j.handoffs.map((h) => Number(h && h.seq) || 0))
  return { board: j, error: null }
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
export function saveBoard(board, seen) {
  fs.mkdirSync(TASK_DIR, { recursive: true })
  writeJsonAtomic(BOARD_PATH, board)
  if (seen) writeJsonAtomic(SEEN_PATH, { version: 1, accounts: seen })
}
// 读-改-写 都在任务板锁里（claim 原子；读方不需要锁，rename 保证完整）。
export function mutateBoard(fn) {
  fs.mkdirSync(TASK_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('任务板被占用（board.lock 8 秒没拿到），稍后再试')
  try {
    const { board, error } = readBoard()
    if (error) throw new Error(error)
    const seen = readSeen()
    const out = fn(board, seen)
    saveBoard(board, seen)
    return out
  } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

export function findTask(board, id) { return (board.tasks || []).find((t) => t && t.id === id) || null }
export function isRelated(task, accountId) { return !!task && (task.creator === accountId || task.assignee === accountId) }
export function unreadTasks(board, seen, accountId) {
  const cur = Number(seen && seen[accountId]) || 0
  return (board.tasks || []).filter((t) => t && isRelated(t, accountId) && (Number(t.seq) || 0) > cur)
}
function newTaskId(board) {
  for (let n = 0; n < 50; n++) {
    const id = 't-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!board.tasks.some((t) => t && t.id === id)) return id
  }
  throw new Error('生成任务 id 失败，请重试')
}
function bumpSeq(board) { board.seq = (Number(board.seq) || 0) + 1; return board.seq }
function touch(board, task, actor, action, note) {
  const at = new Date().toISOString()
  const seq = bumpSeq(board)
  task.seq = seq
  task.updatedAt = at
  if (!Array.isArray(task.history)) task.history = []
  const h = { at, by: actor.id, byName: actor.nickname || actor.id, action }
  if (note) h.note = String(note)
  task.history.push(h)
  return seq
}

/** 供 handoff 在同一把 board.lock / 同一份 board.json 里改任务时使用（只给任务本身变更调用）。 */
export function touchTask(board, task, actor, action, note) {
  return touch(board, task, actor, action, note)
}

export function createTask(board, seen, { actor, title, desc = '', priority = 'P2', assignee = null, now = Date.now() }) {
  const at = new Date(now).toISOString()
  const seq = bumpSeq(board)
  const id = newTaskId(board)
  const task = {
    id, seq, title, desc, priority,
    status: assignee ? 'doing' : 'open',
    creator: actor.id, creatorName: actor.nickname || actor.id,
    assignee: assignee ? assignee.id : null, assigneeName: assignee ? (assignee.nickname || assignee.id) : null,
    createdAt: at, updatedAt: at, blockedReason: null, doneAt: null, doneBy: null,
    history: [{ at, by: actor.id, byName: actor.nickname || actor.id, action: 'add', ...(assignee ? { note: '指派给 ' + (assignee.nickname || assignee.id) } : {}) }],
  }
  board.tasks.push(task)
  seen[actor.id] = seq
  return task
}

export function claimTask(board, seen, { actor, id }) {
  const task = findTask(board, id)
  if (!task) throw new Error('找不到任务：' + id)
  if (task.status === 'done') throw new Error('任务已完成，不能认领（要重开用 task reopen）')
  if (task.assignee) {
    if (task.assignee === actor.id) throw new Error('这个任务已经在你名下（' + task.status + '）')
    throw new Error('任务已被 ' + (task.assigneeName || task.assignee) + ' 认领/指派（' + task.status + '）')
  }
  if (task.status !== 'open') throw new Error('当前状态是 ' + task.status + '，不能认领')
  task.assignee = actor.id
  task.assigneeName = actor.nickname || actor.id
  task.status = 'doing'
  const seq = touch(board, task, actor, 'claim')
  seen[actor.id] = seq
  return task
}

export function assignTask(board, seen, { actor, id, target }) {
  const task = findTask(board, id)
  if (!task) throw new Error('找不到任务：' + id)
  if (task.status === 'done') throw new Error('任务已完成，先 task reopen 再改派')
  task.assignee = target.id
  task.assigneeName = target.nickname || target.id
  task.status = 'doing'
  task.blockedReason = null
  const seq = touch(board, task, actor, 'assign', '→ ' + (target.nickname || target.id))
  seen[actor.id] = seq
  return task
}

export function blockedTask(board, seen, { actor, id, reason }) {
  const task = findTask(board, id)
  if (!task) throw new Error('找不到任务：' + id)
  if (task.status === 'done') throw new Error('任务已完成，不能标 blocked（先 reopen）')
  const r = String(reason ?? '').trim()
  if (!r) throw new Error('要说卡住的原因（--reason）')
  task.status = 'blocked'
  task.blockedReason = r
  const seq = touch(board, task, actor, 'blocked', r)
  seen[actor.id] = seq
  return task
}

export function doneTask(board, seen, { actor, id, now = Date.now() }) {
  const task = findTask(board, id)
  if (!task) throw new Error('找不到任务：' + id)
  if (task.status === 'done') throw new Error('任务已经完成了')
  const at = new Date(now).toISOString()
  task.status = 'done'
  task.doneAt = at
  task.doneBy = actor.id
  task.blockedReason = null
  if (!task.assignee) { task.assignee = actor.id; task.assigneeName = actor.nickname || actor.id }
  const seq = touch(board, task, actor, 'done')
  seen[actor.id] = seq
  return task
}

export function reopenTask(board, seen, { actor, id }) {
  const task = findTask(board, id)
  if (!task) throw new Error('找不到任务：' + id)
  if (task.status === 'open' || task.status === 'doing') throw new Error('任务还没关（' + task.status + '），不用重开')
  task.status = task.assignee ? 'doing' : 'open'
  task.doneAt = null
  task.doneBy = null
  task.blockedReason = null
  const seq = touch(board, task, actor, 'reopen')
  seen[actor.id] = seq
  return task
}

export function removeTask(board, id) {
  const i = board.tasks.findIndex((t) => t && t.id === id)
  if (i < 0) return null
  const [task] = board.tasks.splice(i, 1)
  return task
}

export function sortTasks(list) {
  return [...list].sort((a, b) => {
    const ad = a.status === 'done' ? 1 : 0
    const bd = b.status === 'done' ? 1 : 0
    if (ad !== bd) return ad - bd
    const ap = Number(PR_RANK[a.priority]); const bp = Number(PR_RANK[b.priority])
    if (Number.isFinite(ap) && Number.isFinite(bp) && ap !== bp) return ap - bp
    return (Number(a.seq) || 0) - (Number(b.seq) || 0)
  })
}

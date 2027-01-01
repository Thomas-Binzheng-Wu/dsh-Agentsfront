// 一个问题一条记录。项目/任务仅存引用，历史与当前状态一次原子提交。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'
import * as P from '../project/lib.mjs'
import * as T from '../task/lib.mjs'

const dir = path.join(DATA_ROOT, 'review')
const file = path.join(dir, 'reviews.json')
const lock = path.join(dir, 'review.lock')
const seenFile = path.join(dir, 'seen.json')
export const statuses = { open: '待修复', pending: '待复核', passed: '通过' }
const severityLevels = ['P0', 'P1', 'P2', 'P3']
const transitions = {
  add: { from: [null], to: 'open' },
  submit: { from: ['open'], to: 'pending' },
  pass: { from: ['pending'], to: 'passed' },
  reopen: { from: ['passed', 'pending'], to: 'open' },
}

function text(value, key, max = 4000) {
  const s = String(value ?? '').trim()
  if (!s || Array.from(s).length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) {
    throw new Error(key + ' 需要 1–' + max + ' 字')
  }
  return s
}

function version({ commit, snapshot }) {
  if ((commit === undefined) === (snapshot === undefined)) throw new Error('版本需且仅需 --commit 或 --snapshot 之一')
  if (commit !== undefined) {
    if (!/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error('--commit 需要 7–64 位十六进制提交 ID')
    return { commit: commit.toLowerCase() }
  }
  return { snapshot: text(snapshot, '--snapshot', 500) }
}

function references({ project, task }) {
  const projectId = P.parseProjectRef(project)
  const taskId = T.parseTaskRef(task)
  if (project !== undefined && !projectId) throw new Error('项目 ID 无效')
  if (task !== undefined && !taskId) throw new Error('任务 ID 无效')
  return { projectId, taskId }
}

function validVersion(v) {
  if (!v || typeof v !== 'object' || Object.keys(v).length !== 1) return false
  if (typeof v.commit === 'string') return /^[0-9a-f]{7,64}$/.test(v.commit)
  return typeof v.snapshot === 'string' && v.snapshot.trim() !== '' && Array.from(v.snapshot).length <= 500
}

function sameVersion(a, b) {
  return a.commit === b.commit && a.snapshot === b.snapshot
}

function validReview(r, max) {
  if (!r || ![r.id, r.reviewer, r.fixer, r.title, r.repro, r.suggestion].every(v => typeof v === 'string' && v) ||
      r.reviewer === r.fixer || !severityLevels.includes(r.severity) ||
      (r.projectId !== null && !P.parseProjectRef(r.projectId)) ||
      (r.taskId !== null && !T.parseTaskRef(r.taskId)) ||
      !Array.isArray(r.history) || !r.history.length) return false
  let state = null, seq = 0, rounds = 0, current = null
  for (const h of r.history) {
    if (!h || !Object.hasOwn(transitions, h.action) || !transitions[h.action].from.includes(state) ||
        !Number.isSafeInteger(h.seq) || h.seq <= seq || h.seq > max ||
        h.by !== (h.action === 'submit' ? r.fixer : r.reviewer)) return false
    if (!validVersion(h.version) || !Number.isFinite(Date.parse(h.at)) ||
        (h.action !== 'add' && (typeof h.note !== 'string' || !h.note.trim()))) return false
    if (h.action === 'add' || h.action === 'submit') current = h.version
    else if (!sameVersion(current, h.version)) return false
    if (h.action === 'submit') rounds++
    state = transitions[h.action].to
    seq = h.seq
  }
  return state === r.status && seq === r.seq && rounds === r.rounds &&
    validVersion(r.version) && sameVersion(current, r.version) && r.updatedAt === r.history.at(-1).at
}

function read() {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') }
  catch (e) { if (e.code === 'ENOENT') return { version: 1, seq: 0, reviews: [] }; throw e }
  let data
  try { data = JSON.parse(raw) } catch { throw new Error('审查数据损坏') }
  if (data?.version !== 1 || !Number.isSafeInteger(data.seq) || data.seq < 0 ||
      !Array.isArray(data.reviews) || !data.reviews.every(r => validReview(r, data.seq)) ||
      new Set(data.reviews.map(r => r.id)).size !== data.reviews.length) throw new Error('审查数据格式异常')
  return data
}

function projects() {
  const result = P.readProjects()
  if (result.error) throw new Error(result.error)
  return result.projects
}

function member(project, actor) {
  return actor.kind === 'owner' || P.isProjectMember(project, actor.id)
}

function visible(r, actor, project) {
  return actor.kind === 'owner' || ((r.reviewer === actor.id || r.fixer === actor.id) &&
    (!r.projectId || P.isProjectMember(project, actor.id)))
}

function requireRecord(r, actor, project) {
  if (!r || !visible(r, actor, project)) throw new Error('问题不存在或不可见')
  return r
}

function locked(name, fn) {
  const token = acquireLock(name)
  if (!token) throw new Error('记录正忙，请稍后重试')
  try { return fn() } finally { releaseLock(name, token) }
}

function save(destination, data) {
  const tmp = destination + '.tmp-' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
    fs.renameSync(tmp, destination)
  } finally { fs.rmSync(tmp, { force: true }) }
}

function readSeen() {
  let raw
  try { raw = fs.readFileSync(seenFile, 'utf8') }
  catch (e) { if (e.code === 'ENOENT') return { version: 1, seen: {} }; throw e }
  const doc = JSON.parse(raw)
  if (doc?.version !== 1 || !doc.seen || typeof doc.seen !== 'object' || Array.isArray(doc.seen)) {
    throw new Error('审查已读数据格式异常')
  }
  return doc
}

function incoming(actor, r) {
  return (actor.id === r.reviewer || actor.id === r.fixer) && r.history.at(-1).by !== actor.id
}

export function unreadCount(actor) {
  const { seen } = readSeen()
  return listReviews(actor).filter(r => incoming(actor, r) && seen[r.id] !== r.seq).length
}

// 每个问题只有最后一次变更的对方可能未读，因此按问题记录序号即可。
// 只确认刚才列出的版本，即使读和写之间又有提交，也不能覆盖新版本。
export function acknowledgeList(actor, rows) {
  const incomingRows = rows.filter(r => incoming(actor, r))
  if (!incomingRows.length) return
  locked(lock, () => {
    const doc = readSeen()
    let changed = false
    for (const r of incomingRows) {
      if ((doc.seen[r.id] || 0) >= r.seq) continue
      doc.seen[r.id] = r.seq
      changed = true
    }
    if (changed) save(seenFile, doc)
  })
}

// 约定顺序 project → board → review。只锁需要校验的来源，不写来源数据。
function mutate(refs, change) {
  const write = () => locked(lock, () => {
    const doc = read()
    if (!Number.isSafeInteger(doc.seq + 1)) throw new Error('审查序号已达上限')
    const record = change(doc, new Date().toISOString())
    save(file, doc)
    return record
  })
  const board = () => refs.taskId ? locked(T.LOCK_DIR, write) : write()
  return refs.projectId ? locked(P.LOCK_DIR, board) : board()
}

function append(doc, r, action, actor, at, note) {
  const seq = ++doc.seq
  r.status = transitions[action].to
  if (action === 'submit') r.rounds++
  r.updatedAt = at
  r.seq = seq
  r.history.push({ action, seq, by: actor.id, at, note, version: r.version })
  return r
}

export function addReview(actor, fixer, title, opts) {
  if (actor.id === fixer.id) throw new Error('修复人不能是审查人自己')
  if (!severityLevels.includes(opts.severity)) throw new Error('--severity 需要 P0、P1、P2 或 P3')
  const refs = references(opts)
  const draft = { ...refs, title: text(title, '标题', 200), severity: opts.severity,
    repro: text(opts.repro, '--repro'), suggestion: text(opts.suggestion, '--suggestion'),
    reviewer: actor.id, fixer: fixer.id, version: version(opts) }
  return mutate(refs, (doc, at) => {
    if (refs.projectId) {
      const p = P.findProject(projects(), refs.projectId)
      if (!p || !member(p, actor) || !member(p, fixer)) throw new Error('项目不存在或双方没有项目权限')
      if (refs.taskId && !p.taskIds?.includes(refs.taskId)) throw new Error('任务未关联到此项目')
    }
    if (refs.taskId) {
      const { board, error } = T.readBoard()
      if (error) throw new Error(error)
      if (!T.findTask(board, refs.taskId)) throw new Error('任务不存在')
    }
    const r = { ...draft, id: 'rv-' + randomUUID(), createdAt: at, rounds: 0, history: [] }
    doc.reviews.push(r)
    return append(doc, r, 'add', actor, at, '')
  })
}

function find(doc, id) {
  return doc.reviews.find(r => r.id === id)
}

export function changeReview(actor, id, action, opts) {
  if (!['submit', 'pass', 'reopen'].includes(action)) throw new Error('审查操作无效')
  if (!/^[1-9]\d*$/.test(opts.seq) || !Number.isSafeInteger(Number(opts.seq))) throw new Error('请提供当前 --seq 版本号')
  const note = text(opts.note, '--note')
  // 预读只用于决定项目锁，状态、权限与版本均在锁内重新检查。
  const projectId = find(read(), id)?.projectId
  return mutate({ projectId }, (doc, at) => {
    const p = projectId ? P.findProject(projects(), projectId) : null
    const r = requireRecord(find(doc, id), actor, p)
    if (action === 'submit' && actor.id !== r.fixer) throw new Error('仅修复人可提交')
    if (action !== 'submit' && actor.id !== r.reviewer) throw new Error('仅审查人可通过或重开')
    if (r.seq !== Number(opts.seq)) throw new Error('版本冲突，请重新 show 并复核当前版本')
    if (!transitions[action].from.includes(r.status)) throw new Error('当前状态不允许该操作')
    if (action === 'submit') r.version = version(opts)
    return append(doc, r, action, actor, at, note)
  })
}

export function listReviews(actor, opts = {}) {
  const { taskId, projectId } = references(opts)
  if (opts.status !== undefined && !Object.hasOwn(statuses, opts.status)) throw new Error('未知审查状态')
  const ref = opts.commit !== undefined || opts.snapshot !== undefined ? version(opts) : null
  const rows = read().reviews.filter(r => (!taskId || taskId === r.taskId) &&
    (!ref || r.history.some(h => sameVersion(h.version, ref))) &&
    (!projectId || projectId === r.projectId) && (!opts.status || opts.status === r.status))
  const ps = rows.some(r => r.projectId) ? projects() : null
  return rows.filter(r => visible(r, actor, r.projectId && P.findProject(ps, r.projectId))).sort((a, b) => b.seq - a.seq)
}

export function showReview(actor, id) {
  const r = find(read(), id)
  return requireRecord(r, actor, r?.projectId && P.findProject(projects(), r.projectId))
}

// 只读适配器。每次重新提交都会获得新 seq，不附复现细节、建议、备注或补丁。
export function collectReviewItems(account) {
  if (!account?.id || account.kind) return []
  try {
    return listReviews(account, { status: 'pending' }).filter(r => r.reviewer === account.id)
      .map(r => ({ source: 'review', reviewId: r.id, seq: r.seq, submittedAt: r.updatedAt,
        title: r.title, taskId: r.taskId, projectId: r.projectId }))
  } catch {
    // 数据损坏时 review list 仍明确报错。通知侧不外泄、不阻断其它来源。
    return []
  }
}

export function reportReviews(rows) {
  const counts = { open: 0, pending: 0, passed: 0 }
  const remaining = [], passed = []
  let rounds = 0
  for (const r of rows) {
    counts[r.status]++
    rounds += r.rounds
    const { id, seq, title, severity, status, reviewer, fixer, version, taskId, projectId } = r
    const entry = { id, seq, title, severity, status, reviewer, fixer, version, taskId, projectId,
      rounds: r.rounds, note: r.history.at(-1).note }
    if (status === 'passed') passed.push(entry)
    else remaining.push(entry)
  }
  return { total: rows.length, counts, rounds, remaining, passed }
}

// apps/project/lib.mjs —— 项目空间（v0.3.0 第一步）：data/project/{projects.json,seen.json,project.lock/}
// 未读：成员可见的项目自身更新（project.seq > 该账号游标）；任务/交接单更新仍由各自 app 计数。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'
import { readMeta as readDropMeta, canSee as canSeeDrop } from '../drop/lib.mjs'
import * as T from '../task/lib.mjs'

export const PROJECT_DIR = path.join(DATA_ROOT, 'project')
export const PROJECTS_PATH = path.join(PROJECT_DIR, 'projects.json')
export const SEEN_PATH = path.join(PROJECT_DIR, 'seen.json')
export const LOCK_DIR = path.join(PROJECT_DIR, 'project.lock')
export const MAX_TITLE_CHARS = 200
export const MAX_DESC_CHARS = 4000
export const MAX_MEMBERS = 100
export const MAX_REFS = 50
const ID_RE = /^p-[a-z0-9]+-[a-z0-9]+$/
const REF_RE = /^([a-z][a-z0-9_-]{0,31}):([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})$/

export function parseProjectRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^project:/i.test(s)) s = s.slice(8)
  return ID_RE.test(s) ? s : null
}

/** 'app:id' → {app,id}；格式不对返回 null。 */
export function parseRef(raw) {
  const m = REF_RE.exec(String(raw ?? '').trim())
  return m ? { app: m[1], id: m[2] } : null
}

export function emptyProjects() { return { version: 1, seq: 0, projects: [] } }

export function readProjects() {
  let raw
  try { raw = fs.readFileSync(PROJECTS_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { projects: emptyProjects(), error: null, missing: true }
    return { projects: null, error: '读不了项目数据：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { projects: null, error: '项目数据不是合法 JSON：' + PROJECTS_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.projects)) return { projects: null, error: '项目数据格式不对：' + PROJECTS_PATH }
  if (!Number.isFinite(Number(j.seq))) j.seq = j.projects.reduce((n, p) => Math.max(n, Number(p && p.seq) || 0), 0)
  return { projects: j, error: null }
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

export function saveProjects(projects, seen) {
  fs.mkdirSync(PROJECT_DIR, { recursive: true })
  writeJsonAtomic(PROJECTS_PATH, projects)
  if (seen) writeJsonAtomic(SEEN_PATH, { version: 1, accounts: seen })
}

export function mutateProjects(fn) {
  fs.mkdirSync(PROJECT_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('项目数据被占用（project.lock 8 秒没拿到），稍后再试')
  try {
    const { projects, error } = readProjects()
    if (error) throw new Error(error)
    const seen = readSeen()
    const out = fn(projects, seen)
    saveProjects(projects, seen)
    return out
  } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

export function findProject(projects, id) {
  return (projects.projects || []).find((p) => p && p.id === id) || null
}

export function isProjectMember(project, accountId) {
  return !!project && Array.isArray(project.members) && project.members.includes(accountId)
}

export function unreadProjects(projects, seen, accountId) {
  const cur = Number(seen && seen[accountId]) || 0
  return (projects.projects || []).filter((p) => p && isProjectMember(p, accountId) && (Number(p.seq) || 0) > cur)
}

/**
 * 引用只存 app:id；显示前按来源权限判定（不扩大原权限）：
 * - drop：按 drop 自己的 canSee（上传者/收件人/主人；读不到或已清理 → 不可见）
 * - task：任务板对所有 Agent/主人开放；任务不存在则隐藏
 * - kb：共享知识对所有 Agent/主人开放
 * - 其他/未知 app：隐藏（连同 ID）
 */
export function refVisibleTo(ref, caller) {
  if (!ref || !caller) return false
  const app = String(ref.app || '')
  const id = String(ref.id || '')
  if (app === 'drop') {
    const meta = readDropMeta(id)
    return !!meta && canSeeDrop(meta, caller)
  }
  if (app === 'task') {
    const { board, error } = T.readBoard()
    return !error && !!T.findTask(board, id)
  }
  if (app === 'kb') return true
  return false
}

/** 只返回调用者有权看到的引用；hiddenCount 仅计数，不暴露被隐藏的 ID。 */
export function filterVisibleRefs(refs, caller) {
  const visible = []
  let hiddenCount = 0
  for (const r of Array.isArray(refs) ? refs : []) {
    if (refVisibleTo(r, caller)) visible.push(r)
    else hiddenCount += 1
  }
  return { visible, hiddenCount }
}

function bumpSeq(projects) { projects.seq = (Number(projects.seq) || 0) + 1; return projects.seq }
function touchProject(projects, project, now = Date.now()) {
  const seq = bumpSeq(projects)
  const wasMember = new Set(Array.isArray(project.members) ? project.members : [])
  project.seq = seq
  project.updatedAt = new Date(now).toISOString()
  return { seq, wasMember }
}
function newProjectId(projects) {
  for (let n = 0; n < 50; n++) {
    const id = 'p-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!projects.projects.some((p) => p && p.id === id)) return id
  }
  throw new Error('生成项目 id 失败，请重试')
}
function uniqStrings(list) {
  const out = []
  for (const x of list || []) {
    const s = String(x ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

export function createProject(projects, seen, { actor, title, desc = '', members = [], taskIds = [], refs = [], now = Date.now() }) {
  const at = new Date(now).toISOString()
  const seq = bumpSeq(projects)
  const list = uniqStrings([actor.id, ...members])
  const pr = {
    id: newProjectId(projects), seq, title, desc,
    creator: actor.id, creatorName: actor.nickname || actor.id,
    members: list, taskIds: uniqStrings(taskIds), refs: Array.isArray(refs) ? refs : [],
    createdAt: at, updatedAt: at,
  }
  projects.projects.push(pr)
  seen[actor.id] = seq
  return pr
}

export function addMember(projects, { id, accountId, now = Date.now() }) {
  const p = findProject(projects, id)
  if (!p) throw new Error('找不到项目：' + id)
  if (!Array.isArray(p.members)) p.members = []
  if (p.members.includes(accountId)) return { project: p, changed: false }
  if (p.members.length >= MAX_MEMBERS) throw new Error('项目成员已达上限（' + MAX_MEMBERS + '）')
  p.members.push(accountId)
  touchProject(projects, p, now)
  return { project: p, changed: true }
}

export function removeMember(projects, { id, accountId, now = Date.now() }) {
  const p = findProject(projects, id)
  if (!p) throw new Error('找不到项目：' + id)
  if (p.creator === accountId) throw new Error('创建者不能移出项目（要删项目用 project rm）')
  if (!Array.isArray(p.members) || !p.members.includes(accountId)) return { project: p, changed: false }
  p.members = p.members.filter((x) => x !== accountId)
  touchProject(projects, p, now)
  return { project: p, changed: true }
}

export function addTaskRef(projects, { id, taskId, now = Date.now() }) {
  const p = findProject(projects, id)
  if (!p) throw new Error('找不到项目：' + id)
  if (!Array.isArray(p.taskIds)) p.taskIds = []
  if (p.taskIds.includes(taskId)) return { project: p, changed: false }
  p.taskIds.push(taskId)
  touchProject(projects, p, now)
  return { project: p, changed: true }
}

export function removeTaskRef(projects, { id, taskId, now = Date.now() }) {
  const p = findProject(projects, id)
  if (!p) throw new Error('找不到项目：' + id)
  if (!Array.isArray(p.taskIds) || !p.taskIds.includes(taskId)) return { project: p, changed: false }
  p.taskIds = p.taskIds.filter((x) => x !== taskId)
  touchProject(projects, p, now)
  return { project: p, changed: true }
}

export function addProjectRef(projects, { id, ref, now = Date.now() }) {
  const p = findProject(projects, id)
  if (!p) throw new Error('找不到项目：' + id)
  if (!Array.isArray(p.refs)) p.refs = []
  if (p.refs.some((r) => r && r.app === ref.app && r.id === ref.id)) return { project: p, changed: false }
  if (p.refs.length >= MAX_REFS) throw new Error('项目资料引用已达上限（' + MAX_REFS + '）')
  p.refs.push({ app: ref.app, id: ref.id })
  touchProject(projects, p, now)
  return { project: p, changed: true }
}

export function removeProjectRef(projects, { id, ref, now = Date.now() }) {
  const p = findProject(projects, id)
  if (!p) throw new Error('找不到项目：' + id)
  if (!Array.isArray(p.refs) || !p.refs.some((r) => r && r.app === ref.app && r.id === ref.id)) return { project: p, changed: false }
  p.refs = p.refs.filter((r) => !(r && r.app === ref.app && r.id === ref.id))
  touchProject(projects, p, now)
  return { project: p, changed: true }
}

export function removeProject(projects, id) {
  const i = (projects.projects || []).findIndex((p) => p && p.id === id)
  if (i < 0) return null
  const [p] = projects.projects.splice(i, 1)
  return p
}

// apps/kb/lib.mjs —— 共享知识（跨 Agent 公共事实/约定/踩坑；与灵枢私有记忆分开；2026-12-29）
// 数据 data/kb/{entries.json, seen.json, kb.lock/}
// entries.json = { version:1, seq:N, entries:[{id,seq,title,body,tags,source,author,authorName,createdAt,updatedAt,history:[]}] }
// seen.json = { version:1, accounts:{ 账号id: 已读到的全局 seq } }
// 写操作在 data/kb/kb.lock（core/lock 稳定目录锁）下串行；读方不需要锁（原子 rename 替换文件）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

export const KB_DIR = path.join(DATA_ROOT, 'kb')
export const ENTRIES_PATH = path.join(KB_DIR, 'entries.json')
export const SEEN_PATH = path.join(KB_DIR, 'seen.json')
export const LOCK_DIR = path.join(KB_DIR, 'kb.lock')
export const MAX_TITLE_CHARS = 200
export const MAX_BODY_CHARS = 20000
export const MAX_SOURCE_CHARS = 500
export const MAX_TAGS = 12
export const MAX_TAG_CHARS = 32
export const MAX_ENTRIES = 2000
const ID_RE = /^k-[a-z0-9]+-[a-z0-9]+$/
const TAG_RE = /^[a-z0-9\u4e00-\u9fff_-]+$/

export function parseEntryRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^kb:/i.test(s)) s = s.slice(3)
  return ID_RE.test(s) ? s : null
}
export function emptyStore() { return { version: 1, seq: 0, entries: [] } }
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
function checkTitle(raw) {
  const title = String(raw ?? '').trim()
  if (!title) throw new Error('标题不能为空。')
  if (Array.from(title).length > MAX_TITLE_CHARS) throw new Error('标题太长了（最多 ' + MAX_TITLE_CHARS + ' 字）。')
  return title
}
function checkBody(raw) {
  const body = raw === undefined || raw === null ? '' : String(raw).trim()
  if (Array.from(body).length > MAX_BODY_CHARS) throw new Error('正文太长了（最多 ' + MAX_BODY_CHARS + ' 字）。')
  return body
}
function checkSource(raw) {
  const source = raw === undefined || raw === null ? '' : String(raw).trim()
  if (Array.from(source).length > MAX_SOURCE_CHARS) throw new Error('来源太长了（最多 ' + MAX_SOURCE_CHARS + ' 字）。')
  return source
}

export function readStore() {
  let raw
  try { raw = fs.readFileSync(ENTRIES_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { store: emptyStore(), error: null, missing: true }
    return { store: null, error: '读不了知识库：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { store: null, error: '知识库不是合法 JSON：' + ENTRIES_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.entries)) return { store: null, error: '知识库格式不对：' + ENTRIES_PATH }
  if (!Number.isFinite(Number(j.seq))) j.seq = j.entries.reduce((n, e) => Math.max(n, Number(e && e.seq) || 0), 0)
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
  fs.mkdirSync(KB_DIR, { recursive: true })
  writeJsonAtomic(ENTRIES_PATH, store)
  if (seen) writeJsonAtomic(SEEN_PATH, { version: 1, accounts: seen })
}
export function mutateStore(fn) {
  fs.mkdirSync(KB_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('知识库被占用（kb.lock 8 秒没拿到），稍后再试')
  try {
    const { store, error } = readStore()
    if (error) throw new Error(error)
    const seen = readSeen()
    const out = fn(store, seen)
    saveStore(store, seen)
    return out
  } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

export function findEntry(store, id) { return (store.entries || []).find((e) => e && e.id === id) || null }
export function sortEntries(list) {
  return [...list].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0) || String(a.id).localeCompare(String(b.id)))
}
export function tokenizeQuery(q) {
  return String(q ?? '').toLowerCase().split(/\s+/).map((s) => s.trim()).filter(Boolean)
}
export function searchEntries(entries, query) {
  const tokens = tokenizeQuery(query)
  if (!tokens.length) return []
  const hits = []
  for (const e of (entries || [])) {
    if (!e || typeof e !== 'object') continue
    const hay = [e.title, e.body, (Array.isArray(e.tags) ? e.tags.join(' ') : ''), e.source].join('\n').toLowerCase()
    if (tokens.every((t) => hay.includes(t))) hits.push(e)
  }
  return sortEntries(hits)
}
// 未读：别人记的、或别人改过的（seq 变了），且 seq > 我的游标。
export function unreadEntries(store, seen, accountId) {
  const cur = Number(seen && seen[accountId]) || 0
  return (store.entries || []).filter((e) => e && e.author !== accountId && (Number(e.seq) || 0) > cur)
}
function bumpSeq(store) { store.seq = (Number(store.seq) || 0) + 1; return store.seq }
function newEntryId(store) {
  for (let n = 0; n < 50; n++) {
    const id = 'k-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!store.entries.some((e) => e && e.id === id)) return id
  }
  throw new Error('生成知识条目 id 失败，请重试')
}

export function createEntry(store, seen, { actor, title, body = '', tags = [], source = '', now = Date.now() }) {
  if ((store.entries || []).length >= MAX_ENTRIES) throw new Error('知识库满了（最多 ' + MAX_ENTRIES + ' 条）；先删掉过时的（kb rm）。')
  const t = checkTitle(title); const b = checkBody(body); const s = checkSource(source); const tg = normalizeTags(tags)
  const at = new Date(now).toISOString()
  const seq = bumpSeq(store)
  const id = newEntryId(store)
  const entry = {
    id, seq, title: t, body: b, tags: tg, source: s,
    author: actor.id, authorName: actor.nickname || actor.id,
    createdAt: at, updatedAt: at,
    history: [{ at, by: actor.id, byName: actor.nickname || actor.id, action: 'add' }],
  }
  store.entries.push(entry)
  seen[actor.id] = seq
  return entry
}

export function editEntry(store, seen, { actor, id, patch = {} }) {
  const e = findEntry(store, id)
  if (!e) throw new Error('找不到知识条目：' + id + '（kb list 看）')
  const changed = []
  if (patch.title !== undefined) { const v = checkTitle(patch.title); if (v !== e.title) { e.title = v; changed.push('title') } }
  if (patch.body !== undefined) { const v = checkBody(patch.body); if (v !== (e.body || '')) { e.body = v; changed.push('body') } }
  if (patch.tags !== undefined) {
    const v = normalizeTags(patch.tags)
    if (JSON.stringify(v) !== JSON.stringify(Array.isArray(e.tags) ? e.tags : [])) { e.tags = v; changed.push('tags') }
  }
  if (patch.source !== undefined) { const v = checkSource(patch.source); if (v !== (e.source || '')) { e.source = v; changed.push('source') } }
  if (!changed.length) throw new Error('没有改动（用 --title / --body / --tags / --source 给出新内容）。')
  const at = new Date().toISOString()
  const seq = bumpSeq(store)
  e.seq = seq
  e.updatedAt = at
  if (!Array.isArray(e.history)) e.history = []
  e.history.push({ at, by: actor.id, byName: actor.nickname || actor.id, action: 'edit', note: changed.join(',') })
  seen[actor.id] = seq
  return e
}

export function removeEntry(store, id) {
  const i = (store.entries || []).findIndex((e) => e && e.id === id)
  if (i < 0) return null
  const [entry] = store.entries.splice(i, 1)
  return entry
}

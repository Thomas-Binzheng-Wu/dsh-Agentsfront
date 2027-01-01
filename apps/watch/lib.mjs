// apps/watch/lib.mjs —— 事件订阅偏好（v0.3.0 第二步）：data/watch/{subscriptions.json,watch.lock/}
// 默认 wake=false；订阅不产生未读（红点仍由原应用管理）。
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

export const WATCH_DIR = path.join(DATA_ROOT, 'watch')
export const SUBS_PATH = path.join(WATCH_DIR, 'subscriptions.json')
export const LOCK_DIR = path.join(WATCH_DIR, 'watch.lock')
export const SOURCES = ['task', 'handoff', 'review']

export function emptyWatch() { return { version: 1, subscriptions: [] } }

export function readWatch() {
  let raw
  try { raw = fs.readFileSync(SUBS_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { watch: emptyWatch(), error: null, missing: true }
    return { watch: null, error: '读不了订阅数据：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { watch: null, error: '订阅数据不是合法 JSON：' + SUBS_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.subscriptions)) return { watch: null, error: '订阅数据格式不对：' + SUBS_PATH }
  return { watch: j, error: null }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

export function mutateWatch(fn) {
  fs.mkdirSync(WATCH_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('订阅数据被占用（watch.lock 8 秒没拿到），稍后再试')
  try {
    const { watch, error } = readWatch()
    if (error) throw new Error(error)
    const out = fn(watch)
    writeJsonAtomic(SUBS_PATH, watch)
    return out
  } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

export function findSub(watchDoc, accountId, source) {
  return (watchDoc && Array.isArray(watchDoc.subscriptions) ? watchDoc.subscriptions : [])
    .find((s) => s && s.account === accountId && s.source === source) || null
}

export function listSubs(watchDoc, accountId) {
  return (watchDoc && Array.isArray(watchDoc.subscriptions) ? watchDoc.subscriptions : [])
    .filter((s) => s && s.account === accountId)
    .sort((a, b) => String(a.source).localeCompare(String(b.source)))
}

export function upsertSub(watchDoc, { account, source, wake, paused = false, now = Date.now() }) {
  const cur = findSub(watchDoc, account, source)
  const at = new Date(now).toISOString()
  if (cur) {
    if (wake !== undefined) cur.wake = wake === true
    if (paused !== undefined) cur.paused = paused === true
    cur.updatedAt = at
    return { sub: cur, changed: true }
  }
  const sub = { account, source, wake: wake === true, paused: paused === true, createdAt: at, updatedAt: at }
  watchDoc.subscriptions.push(sub)
  return { sub, changed: true }
}

export function removeSub(watchDoc, account, source) {
  const i = watchDoc.subscriptions.findIndex((s) => s && s.account === account && s.source === source)
  if (i < 0) return null
  const [removed] = watchDoc.subscriptions.splice(i, 1)
  return removed
}

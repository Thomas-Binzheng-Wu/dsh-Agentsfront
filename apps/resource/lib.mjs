// 协作声明。有效性取决于 expiresAt，查询无需清理，写入按持锁时刻判定。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

const dir = path.join(DATA_ROOT, 'resource')
const file = path.join(dir, 'leases.json')
const lock = path.join(dir, 'resource.lock')
const types = ['mouse', 'browser', 'workspace']

function target(type, raw) {
  if (!types.includes(type)) throw new Error('资源类型须为 mouse、browser 或 workspace')
  if (type !== 'workspace') {
    if (raw !== undefined) throw new Error('只有 workspace 可带目录路径参数')
    return { type, path: null }
  }
  if (!raw?.trim()) throw new Error('workspace 需要一个已存在的目录')
  try {
    const real = fs.realpathSync.native(path.resolve(raw))
    if (fs.statSync(real).isDirectory()) return { type, path: real }
  } catch { /* 统一报错 */ }
  throw new Error('工作区目录不存在或不可访问')
}

function contains(a, b) {
  const rel = path.relative(a, b)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

function overlaps(a, b) {
  return a.type === b.type && (a.type !== 'workspace' || contains(a.path, b.path) || contains(b.path, a.path))
}

function validLease(l) {
  return l && types.includes(l.type) &&
    (l.type === 'workspace' ? typeof l.path === 'string' && path.isAbsolute(l.path) : l.path === null) &&
    ['id', 'holder', 'holderName', 'createdAt', 'expiresAt'].every(k => typeof l[k] === 'string' && l[k]) &&
    Date.parse(l.createdAt) < Date.parse(l.expiresAt) && typeof l.reason === 'string'
}

function active(now) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') }
  catch (e) { if (e.code === 'ENOENT') return []; throw e }
  let doc
  try { doc = JSON.parse(raw) } catch { throw new Error('资源数据损坏') }
  if (doc?.version !== 1 || !Array.isArray(doc.leases) || !doc.leases.every(validLease) ||
      new Set(doc.leases.map(l => l.id)).size !== doc.leases.length) throw new Error('资源数据格式异常，停止写入')
  return doc.leases.filter(l => Date.parse(l.expiresAt) > now)
}

export function listLeases(type, raw) {
  const query = type === undefined ? null : target(type, raw)
  const leases = active(Date.now())
  return query ? leases.filter(l => overlaps(l, query)) : leases
}

function mutate(change) {
  const token = acquireLock(lock)
  if (!token) throw new Error('资源记录正忙，请重试')
  try {
    const now = Date.now()
    const leases = active(now)
    const result = change(leases, now)
    const tmp = file + '.tmp-' + randomUUID()
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, leases }, null, 2) + '\n', { flag: 'wx' })
      fs.renameSync(tmp, file)
    } finally { fs.rmSync(tmp, { force: true }) }
    return result
  } finally { releaseLock(lock, token) }
}

function expiry(now, ttl = '900') {
  if (!/^[1-9]\d{0,4}$/.test(ttl) || Number(ttl) > 86400) throw new Error('--ttl 必须是 1–86400 的整数秒')
  return new Date(now + Number(ttl) * 1000).toISOString()
}

export function describe(l) {
  return [l.type, l.path, l.holderName + ' (' + l.holder + ')', '截至 ' + l.expiresAt, l.id, l.reason].filter(Boolean).join(' · ')
}

export function claim(actor, type, raw, { ttl, reason = '' }) {
  if (Array.from(reason).length > 300 || /[\x00-\x1f]/.test(reason)) throw new Error('用途限一行 300 字以内')
  return mutate((leases, now) => {
    const key = target(type, raw)
    const expiresAt = expiry(now, ttl)
    const conflicts = leases.filter(l => overlaps(l, key))
    if (conflicts.length) {
      throw Object.assign(new Error('占用中，资源冲突 ' + conflicts.map(describe).join(' / ')), { conflicts })
    }
    const lease = { ...key, id: 'l-' + randomUUID(), holder: actor.id, holderName: actor.nickname || actor.id,
      createdAt: new Date(now).toISOString(), expiresAt, reason: reason.trim() }
    leases.push(lease)
    return lease
  })
}

// 只接受本次租约 ID。过期后即使由同一账号重新声明，旧命令也不能影响新租约。
export function changeLease(actor, id, op, ttl) {
  return mutate((leases, now) => {
    const i = leases.findIndex(l => l.id === id)
    if (i < 0) throw new Error('租约不存在或已过期')
    const lease = leases[i]
    if (lease.holder !== actor.id) throw new Error('只有本次租约的持有者能续期或释放')
    if (op === 'release') leases.splice(i, 1)
    else if (op === 'renew') lease.expiresAt = expiry(now, ttl)
    else throw new Error('未知租约操作')
    return lease
  })
}

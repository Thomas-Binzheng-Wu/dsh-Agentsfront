// apps/drop/lib.mjs —— 文件中转站（drop）本地最小版：存储、权限、过期清理。
// 数据：<DATA_ROOT>/drop/<id>/{meta.json,<文件名>,acks/<账号>.json}；临时目录 .tmp-*。
// 权限只是 AgentsFront 账号层（本机所有 Agent 同一个 Windows 用户，不是 OS 级隔离）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'

export const DROP_ROOT = path.join(DATA_ROOT, 'drop')
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MIN_TTL_MS = 60 * 1000
export const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_FILE_BYTES = 100 * 1024 * 1024
export const MAX_NOTE_CHARS = 1000
export const MAX_NAME_CHARS = 120
export const STALE_TMP_AGE_MS = 60 * 60 * 1000
const ID_RE = /^d-[a-z0-9]+-[a-z0-9]+$/

export function refOf(id) { return 'drop:' + id }
export function parseRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^drop:/i.test(s)) s = s.slice(5)
  return ID_RE.test(s) ? s : null
}
export function dropDir(id) { return path.join(DROP_ROOT, String(id)) }
export function metaPath(id) { return path.join(dropDir(id), 'meta.json') }

export function newId() {
  for (let n = 0; n < 100; n++) {
    const id = 'd-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
    if (!fs.existsSync(dropDir(id))) return id
  }
  throw new Error('生成 drop id 失败，请重试')
}

export function toWellFormedStr(v) {
  const s = String(v ?? '')
  return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s
}

export function sanitizeName(raw, fallback = 'file') {
  let s = toWellFormedStr(raw)
  s = s.replace(/\\/g, '/')
  s = s.split('/').pop() || ''
  s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  s = s.replace(/[. ]+$/g, '')
  if (!s || s === '.' || s === '..') s = fallback
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = '_' + s
  let chars = Array.from(s)
  if (chars.length > MAX_NAME_CHARS) s = chars.slice(0, MAX_NAME_CHARS).join('').replace(/[. ]+$/g, '')
  return s || fallback
}

export function parseTtl(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TTL_MS
  const m = /^(\d+)\s*([smhd])$/i.exec(String(raw).trim())
  if (!m) throw new Error('--ttl 格式是「数字+单位」：s/m/h/d，例：30m、12h、7d')
  const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]
  const ms = Number(m[1]) * unit
  if (!Number.isSafeInteger(ms) || ms < MIN_TTL_MS || ms > MAX_TTL_MS) throw new Error('--ttl 要在 1 分钟到 30 天之间')
  return ms
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (!n) break
      hash.update(buf.subarray(0, n))
    }
  } finally { try { fs.closeSync(fd) } catch { } }
  return hash.digest('hex')
}

export function readMeta(id) {
  if (!ID_RE.test(String(id || ''))) return null
  try {
    const j = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'))
    if (!j || typeof j !== 'object' || j.id !== id) return null
    if (typeof j.name !== 'string' || !j.name) return null
    if (typeof j.uploader !== 'string' || !j.uploader) return null
    if (!Array.isArray(j.to)) return null
    if (!Number.isFinite(Date.parse(j.expiresAt))) return null
    return j
  } catch { return null }
}
export function isExpired(meta, now = Date.now()) { return Date.parse(meta.expiresAt) <= now }

export function canSee(meta, account) {
  if (!meta || !account) return false
  if (account.kind === 'owner') return true
  if (meta.uploader === account.id) return true
  return Array.isArray(meta.to) && meta.to.includes(account.id)
}
export function canRemove(meta, account) { return !!meta && !!account && (account.kind === 'owner' || meta.uploader === account.id) }

function acctFile(accountId) { return String(accountId).replace(/[^A-Za-z0-9_-]/g, '_') + '.json' }
function acksDir(id) { return path.join(dropDir(id), 'acks') }
export function hasAck(id, accountId) { try { return fs.existsSync(path.join(acksDir(id), acctFile(accountId))) } catch { return false } }
export function ackDrop(id, accountId, via = 'get') {
  const d = acksDir(id)
  fs.mkdirSync(d, { recursive: true })
  const p = path.join(d, acctFile(accountId))
  const tmp = p + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), via: String(via) }) + '\n')
  fs.renameSync(tmp, p)
}
export function ackInfo(id, accountId) {
  const p = path.join(acksDir(id), acctFile(accountId))
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    return { at: j && typeof j.at === 'string' ? j.at : null, via: j && typeof j.via === 'string' ? j.via : null }
  } catch (e) {
    if (e && e.code === 'ENOENT') return null
    return { at: null, via: null } // 存在但读不了/格式老：按已 ack 算（与 hasAck 一致）
  }
}
// pending 待取 / seen 已看（只是 list 过，未取）/ fetched 已取（get 过）
export function recipientState(id, accountId) {
  const a = ackInfo(id, accountId)
  if (!a) return 'pending'
  return a.via === 'get' ? 'fetched' : 'seen'
}
export function ackStates(meta) {
  const out = {}
  for (const t of (meta.to || [])) out[t] = recipientState(meta.id, t)
  return out
}

export function listIds() {
  try {
    return fs.readdirSync(DROP_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && ID_RE.test(e.name)).map((e) => e.name)
  } catch { return [] }
}
export function activeDrops(now = Date.now()) {
  const out = []
  for (const id of listIds()) {
    const m = readMeta(id)
    if (m && !isExpired(m, now)) out.push(m)
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  return out
}
export function fileOf(meta) {
  const base = path.basename(String(meta.name || ''))
  if (!base || base !== meta.name) throw new Error('drop 里的文件名不合法')
  return path.join(dropDir(meta.id), base)
}
export function dirSize(dir) {
  let total = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      try { const st = fs.statSync(p); if (st.isDirectory()) total += dirSize(p); else total += st.size } catch { }
    }
  } catch { }
  return total
}

export function cleanupExpired(now = Date.now(), { dryRun = false } = {}) {
  const removed = []
  for (const id of listIds()) {
    const dir = dropDir(id)
    const meta = readMeta(id)
    if (!meta || !isExpired(meta, now)) continue
    const size = dirSize(dir)
    const item = { id, ref: refOf(id), name: meta.name, size }
    removed.push(item)
    if (!dryRun) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) { item.error = String((e && e.message) || e) }
    }
  }
  const bytes = removed.reduce((n, r) => n + (r.size || 0), 0)
  const tmpRemoved = []
  try {
    for (const e of fs.readdirSync(DROP_ROOT, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith('.tmp-')) continue
      const p = path.join(DROP_ROOT, e.name)
      let st; try { st = fs.statSync(p) } catch { continue }
      if (now - st.mtimeMs < STALE_TMP_AGE_MS) continue
      tmpRemoved.push({ name: e.name, size: dirSize(p) })
      if (!dryRun) { try { fs.rmSync(p, { recursive: true, force: true }) } catch { } }
    }
  } catch { }
  return { removed, bytes, tmpRemoved }
}

export function storeDrop({ file, account, to = [], note = '', name, ttlMs, now = Date.now() }) {
  let st
  try { st = fs.statSync(file) } catch { throw new Error('找不到要存入的文件：' + file) }
  if (!st.isFile()) throw new Error('不是普通文件：' + file)
  if (st.size <= 0) throw new Error('文件是空的：' + file)
  if (st.size > MAX_FILE_BYTES) throw new Error('文件太大（上限 ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + 'MB）：' + file)
  const safeName = sanitizeName(name || path.basename(file), 'file')
  const srcHash = sha256File(file)
  fs.mkdirSync(DROP_ROOT, { recursive: true })
  const id = newId()
  const tmpDir = path.join(DROP_ROOT, '.tmp-' + id)
  try {
    fs.mkdirSync(tmpDir)
    const dest = path.join(tmpDir, safeName)
    fs.copyFileSync(file, dest)
    const st2 = fs.statSync(dest)
    if (st2.size !== st.size) throw new Error('文件在复制后大小变了，请重试')
    if (sha256File(dest) !== srcHash) throw new Error('文件在复制过程中发生了变化，请重试')
    const meta = {
      version: 1, id, name: safeName, size: st.size, sha256: srcHash,
      uploader: account.id, uploaderName: account.nickname || account.id,
      to: [...to], note: toWellFormedStr(note).trim(),
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString(),
    }
    fs.writeFileSync(path.join(tmpDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
    fs.renameSync(tmpDir, dropDir(id))
    return meta
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { }
    throw e
  }
}

// unread：只读，不删文件；收件人里除上传者外、没 ack、没过期的。
export function unreadDrops(accountId, now = Date.now()) {
  if (!accountId) return []
  return activeDrops(now).filter((m) => Array.isArray(m.to) && m.to.includes(accountId) && m.uploader !== accountId && !hasAck(m.id, accountId))
}

// 主人微信文件递送记录（drop deliver / send owner 成功后写）：<id>/weixin.json
export function readWeixinDelivery(id) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dropDir(id), 'weixin.json'), 'utf8'))
    return j && typeof j === 'object' ? j : null
  } catch { return null }
}
export function writeWeixinDelivery(id, info) {
  const p = path.join(dropDir(id), 'weixin.json')
  const tmp = p + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...info }, null, 2) + '\n')
  fs.renameSync(tmp, p)
}

// —— 工作区收件箱附件（owner-to 发来的图片/文件、drop get 默认落点）：查看 + 按时间清理 ——
export const INBOX_SUBDIRS = [
  { key: 'files', rel: '.agentsfront/inbox-files' },
  { key: 'images', rel: '.agentsfront/inbox-images' },
]
export function inboxRoots(workspace) {
  return INBOX_SUBDIRS.map((s) => ({ key: s.key, path: path.join(workspace, ...s.rel.split('/')) }))
}
function scanInboxDir(dir, key) {
  const files = []
  let error = null
  let exists = true
  try { if (!fs.statSync(dir).isDirectory()) exists = false } catch (e) { exists = false; if (!e || e.code !== 'ENOENT') error = String((e && e.message) || e) }
  if (exists) {
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue
        const fp = path.join(dir, ent.name)
        try {
          const st = fs.lstatSync(fp)
          if (!st.isFile()) continue
          files.push({ key, name: ent.name, path: fp, size: st.size, mtimeMs: st.mtimeMs })
        } catch { }
      }
    } catch (e) { error = String((e && e.message) || e) }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  return { files, error, exists }
}
export function scanInbox(workspace) {
  const dirs = inboxRoots(workspace).map(({ key, path: dir }) => {
    const { files, error, exists } = scanInboxDir(dir, key)
    const bytes = files.reduce((n, f) => n + f.size, 0)
    return {
      key, dir, exists, error, count: files.length, bytes,
      oldestAt: files.length ? new Date(files[0].mtimeMs).toISOString() : null,
      newestAt: files.length ? new Date(files[files.length - 1].mtimeMs).toISOString() : null,
      files,
    }
  })
  const total = { count: 0, bytes: 0 }
  for (const d of dirs) { total.count += d.count; total.bytes += d.bytes }
  return { dirs, total, files: dirs.flatMap((d) => d.files) }
}
export function parseOlderThan(raw, def = '30d') {
  const s = String(raw === undefined ? def : raw).trim()
  const m = /^(\d{1,5})([dh])$/i.exec(s)
  if (!m) throw new Error('--older-than 要写成 <数字><d|h>，例如 30d / 12h（1h–3650d）。')
  const n = Number(m[1]); const unit = m[2].toLowerCase()
  const ms = n * (unit === 'd' ? 86400000 : 3600000)
  if (!Number.isFinite(ms) || ms < 3600000) throw new Error('--older-than 至少 1h。')
  if (ms > 3650 * 86400000) throw new Error('--older-than 最多 3650d。')
  return { raw: s, ms }
}
export function cleanInbox(workspace, { olderThanMs, dryRun = false, now = Date.now() } = {}) {
  const scan = scanInbox(workspace)
  const cutoff = now - Math.max(0, Number(olderThanMs) || 0)
  const matched = scan.files.filter((f) => f.mtimeMs < cutoff)
  const removed = []
  const failed = []
  for (const f of matched) {
    if (dryRun) continue
    try { fs.unlinkSync(f.path); removed.push(f) }
    catch (e) {
      if (e && e.code === 'ENOENT') removed.push(f)
      else failed.push({ name: f.name, path: f.path, error: String((e && e.message) || e) })
    }
  }
  const done = dryRun ? matched : removed
  const bytes = done.reduce((n, f) => n + f.size, 0)
  return {
    dryRun, cutoffAt: new Date(cutoff).toISOString(), scanned: scan.total,
    matched: { count: matched.length, bytes: matched.reduce((n, f) => n + f.size, 0) },
    removed: done.map((f) => ({ key: f.key, name: f.name, path: f.path, size: f.size, mtimeAt: new Date(f.mtimeMs).toISOString() })),
    removedBytes: bytes, failed,
    kept: { count: scan.total.count - (dryRun ? 0 : removed.length), bytes: scan.total.bytes - bytes },
  }
}

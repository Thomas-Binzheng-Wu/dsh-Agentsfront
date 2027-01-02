// 定向、限时的应用内剪贴板。数据和已取标记同文件提交，不访问操作系统剪贴板。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { localStore, person } from '../../core/local-app.mjs'

const MiB = 1024 * 1024
const imageLimit = 4 * MiB
const extensions = new Map([
  ['image/png', ['.png']], ['image/jpeg', ['.jpg', '.jpeg']],
  ['image/gif', ['.gif']], ['image/webp', ['.webp']],
])

// 检查容器特征，不做图片解码或内容安全判定。
function mimeOf(b) {
  const tag = offset => b.toString('latin1', offset, offset + 4)
  if (b.length >= 33 && b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && tag(12) === 'IHDR') return 'image/png'
  if (b.length >= 12 && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg'
  if (b.length >= 13 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'image/gif'
  if (b.length >= 20 && tag(0) === 'RIFF' && tag(8) === 'WEBP' && /^VP8[ LX]$/.test(tag(12))) return 'image/webp'
  return null
}

function validText(text) {
  return typeof text === 'string' && !!text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) &&
    text.length <= 8192 && Array.from(text).length <= 4096
}
function valid(clip) {
  if (!clip || !['id', 'to', 'from', 'body'].every(k => typeof clip[k] === 'string' && clip[k]) ||
      typeof clip.read !== 'boolean' || !(Date.parse(clip.createdAt) < Date.parse(clip.expiresAt))) return false
  if (clip.mime === 'text/plain') return validText(clip.body) && Buffer.byteLength(clip.body) === clip.bytes
  if (!extensions.has(clip.mime) || !(clip.bytes <= imageLimit)) return false
  const b = Buffer.from(clip.body, 'base64')
  return b.length === clip.bytes && b.toString('base64') === clip.body && mimeOf(b) === clip.mime
}

const store = localStore('clipboard', 'clips', valid)
function metadata({ id, from, to, mime, bytes, createdAt, expiresAt }) {
  return { id, from, to, mime, bytes, createdAt, expiresAt }
}

function payload({ text, image }) {
  if ((text === undefined) === (image === undefined)) throw new Error('--text 与 --image 必须二选一')
  if (text !== undefined) {
    const body = text === '-' ? fs.readFileSync(0, 'utf8') : text
    if (!validText(body)) throw new Error('文本须非空且不超过 4096 字，不接受终端控制字符')
    return { body, bytes: Buffer.byteLength(body), mime: 'text/plain' }
  }
  const stat = fs.statSync(image)
  if (!stat.isFile() || stat.size > imageLimit) throw new Error('图片须为不超过 4 MiB 的普通文件')
  const buf = fs.readFileSync(image)
  const mime = mimeOf(buf)
  if (!mime || buf.length > imageLimit) throw new Error('图片格式或大小不支持，限 PNG、JPEG、GIF、WebP，最大 4 MiB')
  return { body: buf.toString('base64'), bytes: buf.length, mime }
}

function activeTransaction(fn) {
  return store.transact((rows, now) => {
    const count = rows.length
    for (let i = rows.length - 1; i >= 0; i--) {
      if (Date.parse(rows[i].expiresAt) <= now) rows.splice(i, 1)
    }
    const removed = count - rows.length
    const { result, changed } = fn(rows, now, removed)
    return { result, save: removed > 0 || !!changed }
  })
}

export function put(from, accounts, values) {
  if (values.to === undefined) throw new Error('须以 --to 指定收件人')
  const to = person(accounts, values.to).id
  const ttl = values.ttl ?? '600'
  if (!/^[1-9]\d{0,4}$/.test(ttl) || Number(ttl) > 86400) throw new Error('--ttl 须为 1–86400 整数秒')
  const data = payload(values)
  return activeTransaction((rows, now) => {
    if (rows.length >= 256 || rows.reduce((n, r) => n + r.bytes, data.bytes) > 16 * MiB)
      throw new Error('剪贴板已满，请撤回旧件或稍后重试，大文件请用 drop')
    const clip = { id: 'clip-' + randomUUID(), from, to, ...data, read: false,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + Number(ttl) * 1000).toISOString() }
    rows.push(clip)
    return { changed: true, result: metadata(clip) }
  })
}

export function list(who, sent) {
  return activeTransaction(rows => ({
    result: rows.filter(c => (sent ? c.from : c.to) === who).reverse().map(metadata),
  }))
}
export function clean() {
  return activeTransaction((rows, now, removed) => ({ result: removed }))
}
export function unreadCount(who) {
  const rows = store.read()
  const now = Date.now()
  return rows.filter(c => !c.read && c.to === who && Date.parse(c.expiresAt) > now).length
}

function find(rows, id, key, who) {
  const index = rows.findIndex(c => c.id === id && c[key] === who)
  if (index === -1) throw new Error('条目不存在、已过期或无权操作')
  return index
}
export function revoke(who, id) {
  return activeTransaction(rows => {
    rows.splice(find(rows, id, 'from', who), 1)
    return { result: id, changed: true }
  })
}
export function get(who, id, out) {
  return activeTransaction(rows => {
    const clip = rows[find(rows, id, 'to', who)]
    const result = { clip: metadata(clip) }
    if (clip.mime === 'text/plain') {
      if (out !== undefined) throw new Error('文本直接输出，不带 --out')
      result.text = clip.body
    } else {
      if (!out) throw new Error('图片请指定 --out <新图片路径>')
      if (!extensions.get(clip.mime).includes(path.extname(out).toLowerCase()))
        throw new Error('扩展名须与图片格式一致 ' + clip.mime)
      try { fs.writeFileSync(out, Buffer.from(clip.body, 'base64'), { flag: 'wx', mode: 0o600 }) }
      catch (e) {
        if (e.code === 'EEXIST') throw new Error('目标已存在，拒绝覆盖')
        throw e
      }
      result.path = path.resolve(out)
    }
    const changed = !clip.read
    clip.read = true
    return { result, changed }
  })
}

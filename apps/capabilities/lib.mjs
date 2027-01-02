// apps/capabilities/lib.mjs —— 能力登记（成员自报；来源 + 最近验证时间；可按成员/能力查询；支持更新与撤销）
// 数据 data/capabilities/capabilities.json；撤销保留记录，默认查询只看有效能力。
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

export const CAP_DIR = path.join(DATA_ROOT, 'capabilities')
export const STORE_PATH = path.join(CAP_DIR, 'capabilities.json')
export const LOCK_DIR = path.join(CAP_DIR, 'capabilities.lock')
export const MAX_ENTRIES = 2000
export const MAX_NAME_CHARS = 80
export const MAX_SOURCE_CHARS = 500
export const MAX_DETAILS_CHARS = 2000
export const MAX_REASON_CHARS = 500

export function emptyStore() { return { version: 1, nextSeq: 1, items: [] } }
export function iso(now = Date.now()) { return new Date(now).toISOString() }
function isIsoDate(v) { return typeof v === 'string' && Number.isFinite(Date.parse(v)) }
function bad(why) { throw new Error('能力登记数据坏了：' + why + '（' + STORE_PATH + '）') }
export function idFor(seq) { return 'cap-' + String(seq).padStart(4, '0') }

export function validateStore(store) {
  if (!store || typeof store !== 'object' || Array.isArray(store)) bad('顶层不是对象')
  if (store.version !== undefined && store.version !== 1) bad('不认识的 version：' + JSON.stringify(store.version))
  if (!Array.isArray(store.items)) bad('items 不是数组')
  if (store.nextSeq !== undefined && (!Number.isInteger(store.nextSeq) || store.nextSeq < 1)) bad('nextSeq 不合法')
  const seqs = new Set()
  const ids = new Set()
  for (const e of store.items) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) bad('有一条不是对象')
    if (!Number.isInteger(e.seq) || e.seq < 1) bad('序号不合法：' + JSON.stringify(e && e.seq))
    if (seqs.has(e.seq)) bad('序号重复：' + e.seq)
    seqs.add(e.seq)
    if (typeof e.id !== 'string' || e.id !== idFor(e.seq)) bad('id 不合法：' + JSON.stringify(e.id))
    if (ids.has(e.id)) bad('id 重复：' + e.id)
    ids.add(e.id)
    for (const k of ['member', 'memberName', 'capability', 'source', 'details']) {
      if (typeof e[k] !== 'string') bad(e.id + ' 的 ' + k + ' 不是字符串')
    }
    if (!e.member) bad(e.id + ' 缺 member')
    if (!e.capability.trim()) bad(e.id + ' 缺 capability')
    if (!e.source.trim()) bad(e.id + ' 缺来源')
    if (Array.from(e.capability).length > MAX_NAME_CHARS) bad(e.id + ' 的能力名太长')
    if (Array.from(e.source).length > MAX_SOURCE_CHARS) bad(e.id + ' 的来源太长')
    if (Array.from(e.details).length > MAX_DETAILS_CHARS) bad(e.id + ' 的说明太长')
    for (const k of ['lastVerifiedAt', 'createdAt', 'updatedAt']) {
      if (!isIsoDate(e[k])) bad(e.id + ' 的 ' + k + ' 不合法')
    }
    if (e.status !== 'active' && e.status !== 'revoked') bad(e.id + ' 的状态不合法')
    if (e.revokedAt !== null && e.revokedAt !== undefined && e.revokedAt !== '' && !isIsoDate(e.revokedAt)) bad(e.id + ' 的撤销时间不合法')
    if (e.revokedBy !== null && e.revokedBy !== undefined && typeof e.revokedBy !== 'string') bad(e.id + ' 的撤销人不合法')
    if (e.revokeReason !== null && e.revokeReason !== undefined && typeof e.revokeReason !== 'string') bad(e.id + ' 的撤销原因不合法')
  }
  return true
}

export function readStore() {
  let raw
  try { raw = fs.readFileSync(STORE_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return emptyStore()
    throw new Error('能力登记数据读不了：' + STORE_PATH + '（' + (e && e.message ? e.message : e) + '）')
  }
  raw = raw.replace(/^\uFEFF/, '')
  let store
  try { store = JSON.parse(raw) } catch { throw new Error('能力登记数据坏了（JSON 解析失败）：' + STORE_PATH) }
  validateStore(store)
  const maxSeq = store.items.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0)
  return { version: 1, nextSeq: Math.max(Number(store.nextSeq) || 1, maxSeq + 1), items: store.items }
}

function writeStore(store) {
  validateStore(store)
  fs.mkdirSync(CAP_DIR, { recursive: true })
  const tmp = STORE_PATH + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, STORE_PATH)
  } finally { try { fs.rmSync(tmp, { force: true }) } catch { } }
}

export function withStore(fn) {
  const token = acquireLock(LOCK_DIR, 5000)
  if (!token) throw new Error('能力登记数据被占用（' + LOCK_DIR + ' 5 秒没拿到）；稍后重试。')
  try { return fn() } finally { releaseLock(LOCK_DIR, token) }
}

export function parseCapRef(raw) {
  let s = String(raw ?? '').trim().toLowerCase()
  if (s.startsWith('cap-')) s = s.slice(4)
  else if (s.startsWith('#')) s = s.slice(1)
  if (!/^\d+$/.test(s)) return null
  const seq = Number(s)
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null
}
export function findEntry(store, ref) {
  const seq = parseCapRef(ref)
  return seq === null ? null : (store.items.find((e) => Number(e.seq) === seq) || null)
}

function text(raw, label, max, { multiline = false, optional = false } = {}) {
  let s = String(raw ?? '').trim()
  if (!s && !optional) throw new Error(label + '不能为空。')
  if (Array.from(s).length > max) throw new Error(label + '太长了（最多 ' + max + ' 字）。')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) throw new Error(label + '包含不允许的控制字符。')
  if (!multiline && /[\r\n]/.test(s)) throw new Error(label + '要写一行。')
  return s
}

function validCalendar(y, mo, da) {
  if (!Number.isInteger(y) || y < 1 || y > 9999 || !Number.isInteger(mo) || mo < 1 || mo > 12 || !Number.isInteger(da) || da < 1 || da > 31) return false
  const d = new Date(0)
  d.setUTCFullYear(y, mo - 1, da)
  d.setUTCHours(0, 0, 0, 0)
  return d.getUTCFullYear() === y && d.getUTCMonth() === mo - 1 && d.getUTCDate() === da
}
function validClock(h, mi, se) {
  return Number.isInteger(h) && h >= 0 && h <= 23 && Number.isInteger(mi) && mi >= 0 && mi <= 59
    && Number.isInteger(se) && se >= 0 && se <= 59
}

// 只接受 now、本地 "YYYY-MM-DD HH:mm[:ss]"、严格 ISO（T 分隔，必须带 Z 或 ±HH:MM，可带秒和小数秒）。
// 先校验日历/时钟字段，再换算时区，最后统一规范化为 UTC ISO；不允许未来时间。
export function parseVerifiedAt(raw, now = Date.now()) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error('--verified-at 不能是空的。')
  if (s.toLowerCase() === 'now') return iso(now)
  let ms
  const local = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (local) {
    const y = +local[1], mo = +local[2], da = +local[3], h = +local[4], mi = +local[5], se = local[6] ? +local[6] : 0
    if (!validCalendar(y, mo, da) || !validClock(h, mi, se)) throw new Error('最近验证时间不合法：' + raw + '（日期或时间不存在）')
    const d = new Date(0)
    d.setFullYear(y, mo - 1, da)
    d.setHours(h, mi, se, 0)
    if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da
      || d.getHours() !== h || d.getMinutes() !== mi || d.getSeconds() !== se) {
      throw new Error('最近验证时间不合法：' + raw + '（本地日期或时间不存在）')
    }
    ms = d.getTime()
  } else {
    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(s)
    if (!isoMatch) {
      throw new Error('最近验证时间格式不对："' + raw + '"。只接受 now、本地 "YYYY-MM-DD HH:mm[:ss]" 或带 Z / ±HH:MM 的严格 ISO 时间。')
    }
    const y = +isoMatch[1], mo = +isoMatch[2], da = +isoMatch[3], h = +isoMatch[4], mi = +isoMatch[5], se = isoMatch[6] ? +isoMatch[6] : 0
    if (!validCalendar(y, mo, da) || !validClock(h, mi, se)) {
      throw new Error('最近验证时间不合法：' + raw + '（日期或时间不存在）')
    }
    const zone = isoMatch[8]
    let offsetMin = 0
    if (zone !== 'Z') {
      const sign = zone[0] === '+' ? 1 : -1
      const oh = Number(zone.slice(1, 3))
      const om = Number(zone.slice(4, 6))
      if (oh > 23 || om > 59) throw new Error('最近验证时间不合法：' + raw + '（时区偏移无效）')
      offsetMin = sign * (oh * 60 + om)
    }
    const fracMs = isoMatch[7] ? Number((isoMatch[7] + '000').slice(0, 3)) : 0
    const d = new Date(0)
    d.setUTCFullYear(y, mo - 1, da)
    d.setUTCHours(h, mi, se, fracMs)
    ms = d.getTime() - offsetMin * 60000
  }
  if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms).getTime())) {
    throw new Error('最近验证时间不合法：' + raw)
  }
  if (ms > now) throw new Error('最近验证时间不能晚于现在：' + raw)
  return new Date(ms).toISOString()
}

function assertWriter(actor) {
  if (!actor || !actor.id) throw new Error('缺少调用者。')
  if (actor.kind === 'bridge') throw new Error('微信机器人不用能力登记。')
  if (actor.kind) throw new Error('能力登记由成员自报：只有成员账号能登记/更新/撤销；主人只读查询。')
}

export function canSee(e, viewer) {
  if (!e || !viewer) return false
  if (viewer.kind === 'owner') return true
  if (e.member === viewer.id) return true
  return e.status === 'active'
}

export function listEntries(store, viewer, { member, capability, includeRevoked = false } = {}) {
  let items = store.items.filter((e) => canSee(e, viewer) && (includeRevoked || e.status === 'active'))
  if (member) items = items.filter((e) => e.member === member)
  const q = capability ? String(capability).trim().toLowerCase() : ''
  if (q) items = items.filter((e) => e.capability.toLowerCase().includes(q))
  return items.sort((a, b) => String(b.lastVerifiedAt).localeCompare(String(a.lastVerifiedAt))
    || String(a.member).localeCompare(String(b.member)) || a.seq - b.seq)
}

export function addCapability(actor, { capability, source, details = '', verifiedAt, now = Date.now() }) {
  assertWriter(actor)
  const name = text(capability, '能力', MAX_NAME_CHARS)
  const src = text(source, '来源', MAX_SOURCE_CHARS)
  const det = text(details, '说明', MAX_DETAILS_CHARS, { multiline: true, optional: true })
  const last = verifiedAt === undefined ? iso(now) : parseVerifiedAt(verifiedAt, now)
  return withStore(() => {
    const store = readStore()
    if (store.items.length >= MAX_ENTRIES) throw new Error('能力登记满了（最多 ' + MAX_ENTRIES + ' 条）。')
    const dup = store.items.find((e) => e.member === actor.id && e.status === 'active'
      && e.capability.toLowerCase() === name.toLowerCase())
    if (dup) throw new Error('你已经登记过“' + dup.capability + '”（' + dup.id + '）；要改来源/时间用 capabilities update ' + dup.id + '。')
    const seq = Math.max(Number(store.nextSeq) || 1, store.items.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0) + 1)
    if (!Number.isSafeInteger(seq + 1)) throw new Error('能力登记序号已达上限')
    const at = iso(now)
    const item = {
      id: idFor(seq), seq, member: actor.id, memberName: actor.nickname || actor.id,
      capability: name, source: src, details: det, lastVerifiedAt: last,
      status: 'active', createdAt: at, updatedAt: at,
      revokedAt: null, revokedBy: null, revokeReason: null,
    }
    store.items.push(item)
    store.nextSeq = seq + 1
    writeStore(store)
    return item
  })
}

function entryOrThrow(store, ref) {
  const entry = findEntry(store, ref)
  if (!entry) throw new Error('找不到能力记录 ' + String(ref ?? '') + '（capabilities list 看）。')
  return entry
}

export function updateCapability(actor, ref, patch = {}, { now = Date.now() } = {}) {
  assertWriter(actor)
  const fields = []
  if (patch.capability !== undefined) fields.push('capability')
  if (patch.source !== undefined) fields.push('source')
  if (patch.details !== undefined) fields.push('details')
  if (patch.verifiedAt !== undefined) fields.push('verifiedAt')
  if (!fields.length) throw new Error('update 至少要改一个字段：--capability / --source / --details / --verified-at。')
  return withStore(() => {
    const store = readStore()
    const entry = entryOrThrow(store, ref)
    if (entry.member !== actor.id) throw new Error('只能更新自己登记的能力（' + entry.id + ' 属于 ' + entry.member + '）。')
    if (entry.status === 'revoked') throw new Error('能力 ' + entry.id + ' 已撤销，不能更新；需要重新 add。')
    const name = patch.capability === undefined ? entry.capability : text(patch.capability, '能力', MAX_NAME_CHARS)
    const src = patch.source === undefined ? entry.source : text(patch.source, '来源', MAX_SOURCE_CHARS)
    const det = patch.details === undefined ? entry.details : text(patch.details, '说明', MAX_DETAILS_CHARS, { multiline: true, optional: true })
    const last = patch.verifiedAt === undefined ? entry.lastVerifiedAt : parseVerifiedAt(patch.verifiedAt, now)
    if (name.toLowerCase() !== entry.capability.toLowerCase()) {
      const dup = store.items.find((e) => e !== entry && e.member === actor.id && e.status === 'active'
        && e.capability.toLowerCase() === name.toLowerCase())
      if (dup) throw new Error('你已经有有效的能力“' + dup.capability + '”（' + dup.id + '），不能重复。')
    }
    entry.capability = name
    entry.source = src
    entry.details = det
    entry.lastVerifiedAt = last
    entry.updatedAt = iso(now)
    writeStore(store)
    return entry
  })
}

export function revokeCapability(actor, ref, { reason = '', now = Date.now() } = {}) {
  assertWriter(actor)
  const why = text(reason, '撤销原因', MAX_REASON_CHARS, { optional: true })
  return withStore(() => {
    const store = readStore()
    const entry = entryOrThrow(store, ref)
    if (entry.member !== actor.id) throw new Error('只能撤销自己登记的能力（' + entry.id + ' 属于 ' + entry.member + '）。')
    if (entry.status === 'revoked') throw new Error('能力 ' + entry.id + ' 已经撤销了。')
    entry.status = 'revoked'
    entry.revokedAt = iso(now)
    entry.revokedBy = actor.id
    entry.revokeReason = why
    entry.updatedAt = iso(now)
    writeStore(store)
    return entry
  })
}

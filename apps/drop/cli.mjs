#!/usr/bin/env node
// Agents 前端 · 文件中转站（drop）—— 本地最小版（2026-12-29）
// 数据：<DATA_ROOT>/drop/<id>/{meta.json,<文件名>,acks/}；默认 7 天过期，命令触发懒清理 + drop gc。
// 主人微信文件直达（sendFile）；工作区收件箱附件可查（inbox）/按时间清理（clean）。
// 不做 HTTP 取件链接、不叫醒任何人（只挂 unread 红点）。
import fs from 'node:fs'
import path from 'node:path'
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as L from './lib.mjs'
import { sendWeixinFile } from '../wechat/weixin-send.mjs'
import { readQuietConfig, inQuietWindow } from '../wechat/quiet.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }

function humanSize(n) {
  const b = Number(n) || 0
  if (b < 1024) return b + ' B'
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB'
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB'
  return (b / 1024 / 1024 / 1024).toFixed(1) + ' GB'
}
function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return String(iso)
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

export const HELP = [
  '文件中转站 drop —— 本地文件中转（Agent 之间、或给主人递文件）',
  '',
  '用法：node "' + AGENT_CLI + '" drop <命令> [参数]',
  '',
  '  put <文件> [--to 账号[,账号…]]… [--ttl 7d] [--note "备注"] [--name 下载名]',
  '      存入一个文件，得到取件路径 drop:<id>；不给 --to 时只有上传者和主人能看。',
  '      --to owner（没加 --no-wechat）时：存好后立刻把文件发到主人微信（静默时段默认不发，--urgent 立即发）。',
  '  send <账号[,账号…]> <文件> [--ttl 7d] [--note "备注"] [--name 下载名]',
  '      put 的简写（收件人含主人时同样会发到主人微信；只亮收件人未读红点，不叫醒）。',
  '  list                 看我能看到的 drop（收件人看一次就把发给自己的未读清掉）',
  '  show <取件路径>      看一个 drop 的详情（drop:<id> 或 id）',
  '  get <取件路径> [--out <文件或目录>] [--force]',
  '      取件：校验权限/过期/sha256 后复制到你工作区的 .agentsfront\\inbox-files\\（--out 另指位置）；取完清未读。',
  '  deliver <取件路径> [--urgent]',
  '      把已存好的 drop 再发一次到主人微信（仅当收件人含主人；上传者或主人可调用；失败重试用它）。',
  '  rm <取件路径>        删除（只有上传者或主人能删）',
  '  gc [--dry-run]       清理已过期的 drop（平时任何 drop 命令也会顺手清理）',
  '  inbox [--json]       看我工作区里的收件箱附件（.agentsfront\\inbox-files、inbox-images）：数量/大小/最老最新（只读）',
  '  clean [--older-than 30d] [--dry-run] [--json]',
  '      清理我工作区里超过指定时间的旧收件箱附件（默认 30 天；支持 12h/30d；只删这两个目录里的普通文件，不递归）；',
  '      --dry-run 只看不删。这些附件（owner-to 发来的、drop get 复制来的）平时不会自动清理。',
  '',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出；--no-wechat 不发主人微信；--urgent 静默时段也立即发。',
  '规则：单文件 1B–100MB；过期 1 分钟–30 天（默认 7 天）；文件名会做安全清洗；取件路径带账号权限',
  '      （上传者、收件人、主人）；微信机器人不参与；本机同一 Windows 用户下这不是系统级隔离。',
].join('\n')

const BOOL = new Set(['json', 'help', 'force', 'dry-run', 'urgent', 'no-wechat'])
const VALUE = { as: 'one', to: 'many', ttl: 'one', note: 'one', name: 'one', out: 'one', 'older-than': 'one' }

function parseOpts(argv) {
  const out = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--json') { out.json = true; continue }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a)
    if (m) {
      const name = m[1]; let val = m[2]
      if (BOOL.has(name)) { if (val !== undefined) fail('--' + name + ' 不带值。'); out[name] = true; continue }
      const mode = VALUE[name]
      if (!mode) fail('不认识的参数：' + a + '（drop help 看用法）')
      if (val === undefined) {
        if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。')
        val = argv[++i]
      }
      if (mode === 'many') { if (!out[name]) out[name] = []; out[name].push(val) } else out[name] = val
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（drop help 看用法）')
    out.pos.push(a)
  }
  return out
}

function resolveCaller(accounts, opts) {
  let a
  if (opts.as !== undefined) {
    a = findAccount(accounts, opts.as)
    if (!a) fail('找不到账号 "' + opts.as + '"（--as 只认 accounts 里的 id / 昵称 / 别名）。')
  } else {
    a = whoAmI(accounts)
    if (!a) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。用 --as <账号> 指定。')
  }
  if (a.kind === 'bridge') fail('微信机器人不用 drop（它是主人那一侧的桥）。')
  return a
}

function resolveRecipients(accounts, values, caller) {
  const out = []
  for (const raw of (values || [])) {
    for (const part of String(raw).split(',')) {
      const q = part.trim()
      if (!q) continue
      const a = findAccount(accounts, q)
      if (!a) fail('找不到收件人 "' + q + '"（用 accounts 看账号列表）')
      if (a.kind === 'bridge') fail('微信机器人不是 drop 收件人。')
      if (a.id === caller.id) fail('不能把 drop 发给自己（你是上传者 ' + caller.id + '）。')
      if (!out.includes(a.id)) out.push(a.id)
    }
  }
  return out
}

function nameOf(accounts, id) {
  const a = findAccount(accounts, id)
  return a ? (a.nickname || a.id) + '（' + a.id + '）' : id
}

function ownerAccount(accounts) { return accounts.find((a) => a.kind === 'owner') || null }
function quietNow() {
  try {
    const q = readQuietConfig()
    return inQuietWindow(q && q.config ? q.config : null, new Date())
  } catch { return false }
}
// 把 drop 的文件发到主人微信；返回 { status: 'sent'|'failed'|'quiet-skipped'|'skipped', ... }
async function deliverOwnerDrop(meta, opts) {
  if (opts && opts['no-wechat']) return { status: 'skipped', reason: '--no-wechat' }
  if (quietNow() && !(opts && opts.urgent)) return { status: 'quiet-skipped', error: '当前在静默时段，未发到主人微信（加 --urgent 可立即发，或稍后 drop deliver ' + L.refOf(meta.id) + '）。' }
  let res
  try { res = await sendWeixinFile(L.fileOf(meta)) }
  catch (e) { return { status: 'failed', error: String((e && e.message) || e), uncertain: !!(e && e.uncertain === true) } }
  if (!res || !res.ok) return { status: 'failed', error: String((res && res.error) || '发送失败'), uncertain: !!(res && res.uncertain) }
  const info = { at: new Date().toISOString(), fileName: meta.name, size: meta.size, messageId: res.messageId || null, uploader: meta.uploader }
  try { L.writeWeixinDelivery(meta.id, info) } catch { }
  return { status: 'sent', ...info }
}

function ackLabel(state) { return state === 'fetched' ? '已取' : state === 'seen' ? '已看（未取）' : '待取' }

function uniqueDest(dest) {
  if (!fs.existsSync(dest)) return dest
  const p = path.parse(dest)
  for (let i = 2; i < 1000; i++) {
    const c = path.join(p.dir, p.name + '-' + i + p.ext)
    if (!fs.existsSync(c)) return c
  }
  fail('同名文件太多了，请用 --out 换个名字。')
}

async function cmdPut(accounts, argv, sendMode) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const toValues = (opts.to || []).slice()
  let fileArg = ''
  if (sendMode) {
    if (opts.pos.length < 2) fail('用法：' + cli('drop send <账号> <文件> [--ttl 7d] [--note "备注"]'))
    toValues.push(opts.pos[0])
    fileArg = opts.pos.slice(1).join(' ').trim()
  } else {
    fileArg = opts.pos.join(' ').trim()
    if (!fileArg) fail('用法：' + cli('drop put <文件> [--to 账号] [--ttl 7d] [--note "备注"]'))
  }
  const recipients = resolveRecipients(accounts, toValues, caller)
  let ttlMs
  try { ttlMs = L.parseTtl(opts.ttl) } catch (e) { fail(e.message) }
  const note = opts.note === undefined ? '' : L.toWellFormedStr(opts.note).trim()
  if (Array.from(note).length > L.MAX_NOTE_CHARS) fail('--note 太长了（最多 ' + L.MAX_NOTE_CHARS + ' 字）。')
  let name
  if (opts.name !== undefined) {
    if (!String(opts.name).trim()) fail('--name 不能为空。')
    name = L.sanitizeName(opts.name, 'file')
  }
  const srcAbs = path.resolve(process.cwd(), fileArg)
  let st
  try { st = fs.statSync(srcAbs) } catch { fail('找不到文件：' + srcAbs) }
  if (!st.isFile()) fail('不是普通文件：' + srcAbs)
  if (st.size <= 0) fail('文件是空的：' + srcAbs)
  if (st.size > L.MAX_FILE_BYTES) fail('文件太大（上限 ' + Math.round(L.MAX_FILE_BYTES / 1024 / 1024) + 'MB）：' + srcAbs)
  try { L.cleanupExpired() } catch { }
  let meta
  try { meta = L.storeDrop({ file: srcAbs, account: caller, to: recipients, note, name, ttlMs }) }
  catch (e) { fail('存入失败：' + (e && e.message ? e.message : e)) }
  const ref = L.refOf(meta.id)
  const ownerId = (ownerAccount(accounts) || {}).id
  const ownerRequested = !!(ownerId && recipients.includes(ownerId))
  let delivery = null
  if (ownerRequested) delivery = await deliverOwnerDrop(meta, opts)
  const failed = !!(delivery && delivery.status === 'failed')
  if (opts.json) {
    console.log(JSON.stringify({ ok: !failed, ...meta, ref, weixin: delivery }, null, 2))
    if (failed) process.exitCode = 1
    return
  }
  console.log('✔ 已存入 drop：' + meta.name + '（' + humanSize(meta.size) + '，sha256 ' + meta.sha256.slice(0, 12) + '…）')
  console.log('  取件路径：' + ref)
  console.log('  上传者：' + meta.uploaderName + '（' + meta.uploader + '）')
  console.log('  收件人：' + (recipients.length ? recipients.map((id) => nameOf(accounts, id)).join('、') : '（未指定：只有上传者和主人能看）'))
  if (meta.note) console.log('  备注：' + meta.note)
  console.log('  过期：' + localTime(meta.expiresAt))
  if (ownerRequested) console.log('  主人本机文件：' + L.fileOf(meta))
  if (delivery) {
    if (delivery.status === 'sent') console.log('  ✔ 已发到主人微信：' + meta.name + '（' + humanSize(meta.size) + '，messageId ' + (delivery.messageId || '?') + '）')
    else if (delivery.status === 'quiet-skipped') console.log('  ⏳ ' + delivery.error)
    else if (delivery.status === 'skipped') console.log('  （--no-wechat：没发主人微信）')
    else {
      console.log('  ⚠ 发到主人微信失败：' + delivery.error + (delivery.uncertain ? '（结果不确定，可能已送达）' : ''))
      console.log('    重试：' + cli('drop deliver ' + ref + ' [--urgent]'))
    }
  }
  if (recipients.length) console.log('  取件命令：' + cli('drop get ' + ref + ' [--out <保存路径>]') + '（收件人用自己的身份）')
  console.log('  drop 不叫醒任何人：收件人下次 status 会看到未读红点；要通知就把取件路径随私聊发给对方。')
  if (failed) process.exitCode = 1
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  try { L.cleanupExpired() } catch { }
  const items = L.activeDrops().filter((m) => L.canSee(m, caller))
  for (const m of items) {
    if (Array.isArray(m.to) && m.to.includes(caller.id) && m.uploader !== caller.id && !L.hasAck(m.id, caller.id)) {
      try { L.ackDrop(m.id, caller.id, 'list') } catch { }
    }
  }
  if (opts.json) {
    const rows = items.map((m) => ({ ...m, ref: L.refOf(m.id), acks: L.ackStates(m), weixinDelivery: L.readWeixinDelivery(m.id) }))
    console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, count: rows.length, items: rows }, null, 2))
    return
  }
  if (!items.length) { console.log('drop · ' + caller.nickname + '：没有可取的 drop。'); return }
  console.log('drop · ' + caller.nickname + '（' + caller.id + '） · 可见 ' + items.length + ' 个')
  for (const m of items) {
    const acks = L.ackStates(m)
    const wd = L.readWeixinDelivery(m.id)
    const toTxt = m.to.length ? m.to.map((t) => nameOf(accounts, t) + (' ' + ackLabel(acks[t]))).join('、') : '（未指定）'
    console.log('  ' + L.refOf(m.id) + '  ' + m.name + '（' + humanSize(m.size) + '） · ' + m.uploaderName + ' → ' + toTxt + ' · 过期 ' + localTime(m.expiresAt) + (wd ? ' · 微信已递送' : '') + (m.note ? ' · 备注：' + m.note : ''))
  }
  console.log('  取件：' + cli('drop get <取件路径> [--out <路径>]') + '  · 详情：' + cli('drop show <取件路径>'))
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseRef(opts.pos[0])
  if (!id) fail('用法：' + cli('drop show drop:<id>'))
  try { L.cleanupExpired() } catch { }
  const meta = L.readMeta(id)
  if (!meta || L.isExpired(meta)) fail('找不到这个 drop（可能已过期被清理，或 id 不对）。')
  if (!L.canSee(meta, caller)) fail('找不到这个 drop（或你没有权限）。')
  const acks = L.ackStates(meta)
  const wd = L.readWeixinDelivery(meta.id)
  if (opts.json) { console.log(JSON.stringify({ ok: true, ...meta, ref: L.refOf(meta.id), acks, weixinDelivery: wd }, null, 2)); return }
  console.log('drop：' + meta.name + '（' + humanSize(meta.size) + '）')
  console.log('  取件路径：' + L.refOf(meta.id))
  console.log('  上传者：' + meta.uploaderName + '（' + meta.uploader + '）')
  console.log('  收件人：' + (meta.to.length ? meta.to.map((t) => nameOf(accounts, t) + (' ' + ackLabel(acks[t]))).join('、') : '（未指定）'))
  console.log('  创建：' + localTime(meta.createdAt) + ' · 过期：' + localTime(meta.expiresAt))
  console.log('  大小：' + meta.size + ' 字节 · sha256：' + meta.sha256)
  if (meta.note) console.log('  备注：' + meta.note)
  if (wd) console.log('  微信递送：' + localTime(wd.at) + (wd.messageId ? '（messageId ' + wd.messageId + '）' : ''))
  if (caller.kind === 'owner') console.log('  本机文件：' + L.fileOf(meta))
  else console.log('  取件：' + cli('drop get ' + L.refOf(meta.id) + ' [--out <路径>]'))
}

function cmdGet(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseRef(opts.pos[0])
  if (!id) fail('用法：' + cli('drop get drop:<id> [--out <文件或目录>] [--force]'))
  try { L.cleanupExpired() } catch { }
  const meta = L.readMeta(id)
  if (!meta || L.isExpired(meta)) fail('找不到这个 drop（可能已过期被清理，或 id 不对）。')
  if (!L.canSee(meta, caller)) fail('找不到这个 drop（或你没有权限）。')
  let src
  try { src = L.fileOf(meta) } catch (e) { fail(e.message) }
  let st
  try { st = fs.statSync(src) } catch { fail('drop 里的文件不见了：' + src) }
  if (st.size !== meta.size) fail('drop 里的文件大小对不上（可能损坏）。')
  let sha
  try { sha = L.sha256File(src) } catch (e) { fail('读 drop 文件失败：' + (e && e.message ? e.message : e)) }
  if (sha !== meta.sha256) fail('drop 里的文件 sha256 对不上（可能损坏或被改动）。')
  let dest
  try {
    if (opts.out !== undefined && String(opts.out).trim() !== '') {
      const outRaw = String(opts.out)
      const outAbs = path.resolve(process.cwd(), outRaw)
      let stOut = null
      try { stOut = fs.statSync(outAbs) } catch { }
      const isDir = /[\\/]$/.test(outRaw) || (stOut && stOut.isDirectory())
      if (isDir) {
        fs.mkdirSync(outAbs, { recursive: true })
        dest = uniqueDest(path.join(outAbs, meta.name))
      } else {
        if (stOut && !stOut.isFile()) fail('--out 不是文件：' + outAbs)
        if (stOut && !opts.force) fail('目标已存在：' + outAbs + '（加 --force 覆盖，或换一个 --out）')
        fs.mkdirSync(path.dirname(outAbs), { recursive: true })
        dest = outAbs
      }
    } else {
      if (!caller.workspace) fail('这个账号没有工作区，请用 --out <文件或目录> 指定保存位置。')
      const dir = path.join(caller.workspace, '.agentsfront', 'inbox-files')
      fs.mkdirSync(dir, { recursive: true })
      dest = uniqueDest(path.join(dir, meta.name))
    }
    const part = dest + '.part-' + process.pid + '-' + Math.random().toString(36).slice(2, 6)
    fs.copyFileSync(src, part)
    try {
      const st2 = fs.statSync(part)
      if (st2.size !== meta.size) throw new Error('复制后大小对不上')
      if (L.sha256File(part) !== meta.sha256) throw new Error('复制后 sha256 对不上')
      fs.renameSync(part, dest)
    } catch (e) { try { fs.rmSync(part, { force: true }) } catch { } throw e }
  } catch (e) { fail('取件失败：' + (e && e.message ? e.message : e)) }
  let acked = false
  if (Array.isArray(meta.to) && meta.to.includes(caller.id)) {
    try { L.ackDrop(meta.id, caller.id, 'get'); acked = true } catch { }
  }
  if (opts.json) { console.log(JSON.stringify({ ok: true, id: meta.id, ref: L.refOf(meta.id), name: meta.name, size: meta.size, sha256: meta.sha256, path: dest, acked }, null, 2)); return }
  console.log('✔ 已取件：' + meta.name + '（' + humanSize(meta.size) + '）')
  console.log('  保存到：' + dest)
  if (acked) console.log('  已清掉你（' + caller.id + '）的 drop 未读。')
  else console.log('  （你不是收件人：未读不受影响。）')
}

async function cmdDeliver(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseRef(opts.pos[0])
  if (!id) fail('用法：' + cli('drop deliver drop:<id> [--urgent]'))
  try { L.cleanupExpired() } catch { }
  const meta = L.readMeta(id)
  if (!meta || L.isExpired(meta)) fail('找不到这个 drop（可能已过期被清理，或 id 不对）。')
  if (!L.canSee(meta, caller)) fail('找不到这个 drop（或你没有权限）。')
  const owner = ownerAccount(accounts)
  if (!owner || !Array.isArray(meta.to) || !meta.to.includes(owner.id)) fail('这个 drop 没有指定主人收件（put/send 时加 --to owner）才能发到主人微信。')
  if (!(caller.kind === 'owner' || meta.uploader === caller.id)) fail('只有上传者或主人能把这个 drop 发到主人微信。')
  const delivery = await deliverOwnerDrop(meta, opts)
  const failed = delivery.status === 'failed'
  if (opts.json) {
    console.log(JSON.stringify({ ok: !failed, id: meta.id, ref: L.refOf(meta.id), name: meta.name, weixin: delivery }, null, 2))
    if (failed) process.exitCode = 1
    return
  }
  if (delivery.status === 'sent') console.log('✔ 已发到主人微信：' + meta.name + '（' + humanSize(meta.size) + '，messageId ' + (delivery.messageId || '?') + '）')
  else if (delivery.status === 'quiet-skipped') console.log('⏳ ' + delivery.error)
  else if (delivery.status === 'skipped') console.log('（--no-wechat：没发主人微信）')
  else {
    console.log('⚠ 发到主人微信失败：' + delivery.error + (delivery.uncertain ? '（结果不确定，可能已送达）' : ''))
    console.log('  重试：' + cli('drop deliver ' + L.refOf(meta.id) + ' [--urgent]'))
    if (failed) process.exitCode = 1
  }
}

function cmdRm(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseRef(opts.pos[0])
  if (!id) fail('用法：' + cli('drop rm drop:<id>'))
  try { L.cleanupExpired() } catch { }
  const meta = L.readMeta(id)
  if (!meta) fail('找不到这个 drop（可能已过期被清理，或 id 不对）。')
  if (!L.canRemove(meta, caller)) fail('只有上传者或主人能删除这个 drop。')
  const dir = L.dropDir(id)
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) { fail('删除失败：' + (e && e.message ? e.message : e)) }
  if (opts.json) { console.log(JSON.stringify({ ok: true, id, ref: L.refOf(id), removed: !fs.existsSync(dir), name: meta.name }, null, 2)); return }
  console.log('✔ 已删除 drop：' + meta.name + '（' + L.refOf(id) + '）')
}

function cmdGc(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts)
  const dry = !!opts['dry-run']
  const res = L.cleanupExpired(Date.now(), { dryRun: dry })
  if (opts.json) { console.log(JSON.stringify({ ok: true, dryRun: dry, count: res.removed.length, bytes: res.bytes, removed: res.removed, tmpRemoved: res.tmpRemoved }, null, 2)); return }
  const verb = dry ? '将清理' : '已清理'
  console.log(verb + ' ' + res.removed.length + ' 个过期 drop（' + humanSize(res.bytes) + '）' + (res.tmpRemoved.length ? '，另清临时目录 ' + res.tmpRemoved.length + ' 个' : ''))
  for (const r of res.removed) console.log('  ' + r.ref + '  ' + (r.name || '') + (r.error ? '  ⚠ ' + r.error : ''))
  if (dry && res.removed.length) console.log('  （dry-run：什么都没删）')
}

function requireWorkspace(caller) {
  if (!caller.workspace) fail('「' + (caller.nickname || caller.id) + '」没有工作区，看不了/清不了收件箱附件；用 --as <Agent 账号> 指定。')
  return caller.workspace
}
const inboxDirLabel = (key) => (key === 'files' ? 'inbox-files' : 'inbox-images')

function cmdInbox(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const ws = requireWorkspace(caller)
  const scan = L.scanInbox(ws)
  const dirs = scan.dirs.map((d) => ({
    key: d.key, path: d.dir, exists: d.exists, count: d.count, bytes: d.bytes,
    oldestAt: d.oldestAt, newestAt: d.newestAt, ...(d.error ? { error: d.error } : {}),
  }))
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, workspace: ws, dirs, total: scan.total }, null, 2))
    return
  }
  console.log('收件箱附件 · ' + caller.nickname + '（' + caller.id + '） · ' + ws)
  for (const d of scan.dirs) {
    const label = '.agentsfront\\' + inboxDirLabel(d.key)
    const body = !d.exists ? '（还没有这个目录）'
      : d.count ? d.count + ' 个 / ' + humanSize(d.bytes) + ' · 最老 ' + localTime(d.oldestAt) + ' · 最新 ' + localTime(d.newestAt)
        : '0 个'
    console.log('  ' + label + '  ' + body + (d.error ? '  ⚠ ' + d.error : ''))
  }
  console.log('  合计：' + scan.total.count + ' 个 / ' + humanSize(scan.total.bytes) + '（平时不会自动清理；drop clean [--older-than 30d] [--dry-run]）')
}

function cmdClean(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const ws = requireWorkspace(caller)
  let older
  try { older = L.parseOlderThan(opts['older-than']) } catch (e) { fail(e && e.message ? e.message : String(e)) }
  const dry = !!opts['dry-run']
  const res = L.cleanInbox(ws, { olderThanMs: older.ms, dryRun: dry })
  const ok = res.failed.length === 0
  if (opts.json) {
    console.log(JSON.stringify({
      ok, dryRun: dry, olderThan: older, caller: { id: caller.id, nickname: caller.nickname }, workspace: ws,
      cutoffAt: res.cutoffAt, scanned: res.scanned, matched: res.matched, removed: res.removed, removedBytes: res.removedBytes,
      failed: res.failed, kept: res.kept,
    }, null, 2))
    if (!ok) process.exit(1)
    return
  }
  const verb = dry ? '将清理' : '已清理'
  console.log('收件箱附件 · ' + caller.nickname + '（' + caller.id + '） · 超过 ' + older.raw + ' 的旧附件：' + verb + ' ' + res.removed.length + ' 个 / ' + humanSize(res.removedBytes) + '（保留 ' + res.kept.count + ' 个 / ' + humanSize(res.kept.bytes) + '）')
  for (const f of res.removed) console.log('  [' + inboxDirLabel(f.key) + '] ' + f.name + '  ' + humanSize(f.size) + '  ' + localTime(f.mtimeAt))
  for (const f of res.failed) console.log('  ⚠ 删不掉 ' + f.path + '：' + f.error)
  if (!res.matched.count) console.log('  （没有超过 ' + older.raw + ' 的附件）')
  else if (dry) console.log('  （dry-run：什么都没删；去掉 --dry-run 才会删）')
  if (!ok) process.exit(1)
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'put') await cmdPut(accounts, rest, false)
  else if (sub === 'send') await cmdPut(accounts, rest, true)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'get') cmdGet(accounts, rest)
  else if (sub === 'deliver') await cmdDeliver(accounts, rest)
  else if (sub === 'rm' || sub === 'del') cmdRm(accounts, rest)
  else if (sub === 'gc') cmdGc(accounts, rest)
  else if (sub === 'inbox') cmdInbox(accounts, rest)
  else if (sub === 'clean') cmdClean(accounts, rest)
  else fail('不认识的 drop 子命令：' + sub + '\n用 ' + cli('drop help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

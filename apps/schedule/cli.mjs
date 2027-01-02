#!/usr/bin/env node
// Agents 前端 · 定时任务（schedule）—— 基于 memo 的周期提醒（2027-01-01）。
// 每次到期生成一条普通 memo 提醒；由现有 memo clock 统一驱动，不另起守护进程，不执行命令。
import fs from 'node:fs'
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import { localTime, accountName, parseAt, parseIn, MAX_ADD_MS } from '../memo/lib.mjs'
import * as L from './lib.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }
const wf = (v) => { const s = String(v ?? ''); return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s }

const HELP = [
  '定时任务 schedule —— 基于备忘录的周期提醒（只提醒，不执行命令）',
  '',
  '用法：' + cli('schedule') + ' <命令> [参数]',
  '',
  '  add "<正文>" --every 1h [--at "YYYY-MM-DD HH:mm" | --in 30m] [--to 账号]',
  '      新建周期提醒。--every 必填（1m / 2h / 1d / 1w，最少 1 分钟、最多 10 年）；',
  '      --at 首次提醒的本地时间（必须是将来的时间）；--in 距现在多久后首次提醒；都不写就从下一个周期开始；',
  '      --to 指定到点叫醒谁；不写就只在你的备忘录里亮红点（不叫醒）。正文写 - 时从 stdin 读。',
  '  list [--json]                看自己能看到的周期提醒（主人看全部；成员看自己创建或接收的）',
  '  show <编号> [--json]         看一条的周期、下次时间、状态和最近执行',
  '  pause <编号>                 暂停：暂停期间不生成新提醒；已生成的备忘不撤回',
  '  resume <编号>                恢复：从下一个未来周期继续；暂停期间不补发',
  '  rm <编号>                    删除周期提醒（已生成的备忘保留；之后不再生成）',
  '  runs <编号> [--limit N] [--json]   执行记录（默认最近 20 条；最多 100 条）',
  '',
  '怎么响：到期时由现有 memo clock 自动生成一条普通备忘录提醒（memo #N，正文带【周期提醒 #编号】）；',
  '  是否叫醒/暂存/重试完全沿用 memo 规则。也可用 memo tick --as owner 手动跑一轮（会同时生成到期周期和结算 memo）。',
  '边界：暂停期间不生成；恢复会把下次时间跳到未来，不补暂停期间；clock 停掉后错过多个周期只补最近一次，',
  '  并在执行记录里记 skipped；同一 schedule+occurrenceAt 只生成一条 memo（崩溃后重跑也会找回，不重复）。',
  '权限：创建者或主人可以暂停/恢复/删除；提醒接收人和主人可查看；微信机器人不用。',
  '本 app 只写提醒，不读取或执行正文里的任何命令。数据：' + L.SCHEDULES_PATH,
].join('\n')

const BOOL = new Set(['json', 'help'])
const VALUE = { as: 'one', every: 'one', at: 'one', in: 'one', to: 'one', limit: 'one' }
function parseOpts(argv) {
  const out = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a)
    if (m) {
      const name = m[1]; let val = m[2]
      if (BOOL.has(name)) { if (val !== undefined) fail('--' + name + ' 不带值。'); out[name] = true; continue }
      const mode = VALUE[name]
      if (!mode) fail('不认识的参数：' + a + '（schedule help 看用法）')
      if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
      out[name] = val
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（schedule help 看用法）')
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
    if (!a) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。用 --as 账号 指定。')
  }
  if (a.kind === 'bridge') fail('微信机器人不用定时任务（它是主人那一侧的桥）。')
  return a
}
function parseLimit(raw, def = 20) {
  if (raw === undefined) return def
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) fail('--limit 要跟正整数。')
  return Math.min(n, 100)
}
function statusLabel(s) { return s.status === 'paused' ? '已暂停' : '运行中' }
function statusDetail(s) {
  if (s.status === 'paused') return s.pausedAt ? '（暂停于 ' + localTime(s.pausedAt) + '）' : ''
  if (s.resumedAt) {
    const bits = []
    if (s.pausedAt) bits.push('上次暂停于 ' + localTime(s.pausedAt))
    bits.push('恢复于 ' + localTime(s.resumedAt))
    return '（' + bits.join('；') + '）'
  }
  return ''
}
function targetText(accounts, s) { return s.to ? accountName(accounts, s.to) + '（' + s.to + '）' : '只亮备忘红点' }
function oneLine(s) { return String(s ?? '').replace(/\r?\n/g, ' ').trim() }

function readText(pos) {
  const raw = wf(pos.join(' ')).trim()
  if (raw === '-') return wf(fs.readFileSync(0, 'utf8')).replace(/\r\n/g, '\n').trim()
  return raw
}
function resolveTarget(accounts, raw, caller) {
  const t = findAccount(accounts, raw)
  if (!t) fail('找不到接收人账号 "' + raw + '"（用 accounts 看账号列表）。')
  if (t.kind === 'bridge') fail('微信机器人不能作为周期提醒的接收人；要提醒主人请用 --to owner。')
  if (caller.id === 'owner' && t.id === 'owner') fail('主人不用提醒自己。')
  return t
}

function cmdAdd(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const text = readText(opts.pos)
  if (!text) fail('用法：' + cli('schedule add "<正文>" --every 1h [--at "YYYY-MM-DD HH:mm" | --in 30m] [--to 账号]'))
  if (opts.every === undefined) fail('schedule add 必须写 --every（例：--every 30m / 2h / 1d）。')
  if (opts.at !== undefined && opts.in !== undefined) fail('--at 和 --in 只写一个。')
  const everyMs = parseIn(opts.every)
  if (everyMs === null) fail('--every 格式不对："' + opts.every + '"。例：1m / 30m / 2h / 1d / 1w。')
  if (everyMs < L.MIN_EVERY_MS) fail('周期太短：最少 1 分钟。')
  if (everyMs > L.MAX_EVERY_MS) fail('周期太长了（最多 10 年）。')
  const now = Date.now()
  let firstAtMs
  if (opts.at !== undefined) {
    const d = parseAt(opts.at)
    if (!d) fail('--at 时间格式不对："' + opts.at + '"。要 "YYYY-MM-DD HH:mm"（本地时间）。')
    if (d.getTime() <= now) fail('首次提醒时间已经过了：' + localTime(d.toISOString()) + '（现在 ' + localTime(new Date(now).toISOString()) + '）。')
    firstAtMs = d.getTime()
  } else if (opts.in !== undefined) {
    const ms = parseIn(opts.in)
    if (ms === null || ms <= 0) fail('--in 格式不对："' + opts.in + '"。例：30m / 2h / 1d。')
    if (ms > MAX_ADD_MS) fail('--in 太长了（最多 10 年）。')
    firstAtMs = now + ms
  } else {
    firstAtMs = now + everyMs
  }
  let target = null
  if (opts.to !== undefined) target = resolveTarget(accounts, opts.to, caller)
  const schedule = L.addSchedule(caller, {
    text, everyMs, every: String(opts.every).trim(), firstAtMs,
    to: target ? target.id : null, now,
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, schedule }, null, 2)); return }
  console.log('✔ 已创建周期提醒 #' + schedule.seq + '：' + schedule.text.split('\n')[0])
  console.log('  周期：每 ' + schedule.every + ' · 首次 ' + localTime(schedule.nextRunAt) + ' · 接收：' + targetText(accounts, schedule))
  console.log('  到点会生成一条 memo 提醒（由现有 memo clock 处理）；不执行正文里的命令。')
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const doc = L.readDoc()
  const list = doc.schedules.filter((s) => L.canSee(s, caller)).sort((a, b) => a.seq - b.seq)
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, total: list.length, schedules: list }, null, 2)); return }
  if (!list.length) {
    console.log('定时任务 · ' + caller.nickname + '（' + caller.id + '）：没有周期提醒。')
    console.log('  建一条：' + cli('schedule add "<正文>" --every 1h [--to 账号]'))
    return
  }
  console.log('定时任务 · ' + caller.nickname + '（' + caller.id + '） · 共 ' + list.length + ' 条')
  for (const s of list) {
    const last = s.runs && s.runs.length ? s.runs[s.runs.length - 1] : null
    console.log('  #' + s.seq + ' [' + statusLabel(s) + '] ' + (s.owner === caller.id ? '' : (s.ownerName || s.owner) + ' 的 ') + '每 ' + s.every + ' · 下次 ' + localTime(s.nextRunAt) + ' · → ' + targetText(accounts, s))
    console.log('      ' + oneLine(s.text))
    if (last) console.log('      最近执行：' + localTime(last.at) + (last.ok ? ' 生成备忘 #' + last.memoSeq : ' ⚠ ' + last.error))
  }
  console.log('  详情 ' + cli('schedule show <编号>') + ' · 记录 ' + cli('schedule runs <编号>'))
}

function findVisibleOrFail(doc, ref, caller) {
  const s = L.findSchedule(doc, ref)
  if (!s) fail('找不到周期提醒 #' + String(ref ?? '').replace(/^#/, '') + '。先 schedule list 看看。')
  if (!L.canSee(s, caller)) fail('周期提醒 #' + s.seq + ' 不可见（只有创建者、接收人和主人能看）。')
  return s
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const doc = L.readDoc()
  if (opts.pos.length !== 1) fail('用法：' + cli('schedule show <编号>'))
  const s = findVisibleOrFail(doc, opts.pos[0], caller)
  if (opts.json) { console.log(JSON.stringify({ ok: true, schedule: s }, null, 2)); return }
  console.log('#' + s.seq + ' ' + s.text)
  console.log('  状态：' + statusLabel(s) + statusDetail(s))
  console.log('  创建者：' + (s.ownerName || s.owner) + '（' + s.owner + '） · 创建于 ' + localTime(s.createdAt))
  console.log('  周期：每 ' + s.every + ' · 下次 ' + localTime(s.nextRunAt))
  console.log('  接收：' + targetText(accounts, s))
  if (s.lastRunAt) console.log('  最近执行：' + localTime(s.lastRunAt) + '（到期 ' + localTime(s.lastOccurrenceAt) + ' · memo #' + s.lastMemoSeq + '）')
  if (s.lastError) console.log('  ⚠ 最近错误：' + s.lastError)
  console.log('  执行记录：' + (s.runs ? s.runs.length : 0) + ' 条（schedule runs ' + s.seq + '）')
  if (s.runs && s.runs.length) {
    const last = s.runs[s.runs.length - 1]
    console.log('  最近一条：' + localTime(last.at) + ' 到期 ' + localTime(last.occurrenceAt) + (last.ok ? ' → 生成备忘 #' + last.memoSeq : ' → ⚠ ' + last.error) + (last.skipped ? '（跳过 ' + last.skipped + ' 个错过周期）' : ''))
  }
}

function cmdRuns(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const doc = L.readDoc()
  if (opts.pos.length !== 1) fail('用法：' + cli('schedule runs <编号> [--limit N]'))
  const s = findVisibleOrFail(doc, opts.pos[0], caller)
  const limit = parseLimit(opts.limit)
  const runs = (s.runs || []).slice(-limit).reverse()
  if (opts.json) { console.log(JSON.stringify({ ok: true, scheduleSeq: s.seq, total: (s.runs || []).length, shown: runs.length, runs }, null, 2)); return }
  console.log('周期提醒 #' + s.seq + ' 的执行记录（共 ' + (s.runs || []).length + ' 条' + (runs.length < (s.runs || []).length ? '，显示最近 ' + runs.length + ' 条' : '') + '）：')
  if (!runs.length) { console.log('  （还没有执行记录；等 memo clock 或手动 memo tick --as owner）'); return }
  for (const r of runs) {
    console.log('  ' + localTime(r.at) + '  到期 ' + localTime(r.occurrenceAt) + '  ' + (r.ok ? '✔ 生成备忘 #' + r.memoSeq : '⚠ ' + r.error) + (r.skipped ? '（跳过 ' + r.skipped + ' 个错过周期）' : '') + (r.recovered ? '（崩溃后找回已有备忘，未重复）' : ''))
  }
}

function cmdPause(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  if (opts.pos.length !== 1) fail('用法：' + cli('schedule pause <编号>'))
  const out = L.pauseSchedule(opts.pos[0], caller)
  if (opts.json) { console.log(JSON.stringify({ ok: true, ...out }, null, 2)); return }
  console.log(out.already ? '周期提醒 #' + out.schedule.seq + ' 已经是暂停状态。' : '✔ 已暂停周期提醒 #' + out.schedule.seq + '（暂停期间不生成新提醒；已生成的备忘不撤回）。');
}

function cmdResume(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  if (opts.pos.length !== 1) fail('用法：' + cli('schedule resume <编号>'))
  const out = L.resumeSchedule(opts.pos[0], caller)
  if (opts.json) { console.log(JSON.stringify({ ok: true, ...out }, null, 2)); return }
  if (out.already) { console.log('周期提醒 #' + out.schedule.seq + ' 已经在运行。'); return }
  console.log('✔ 已恢复周期提醒 #' + out.schedule.seq + '；下次 ' + localTime(out.schedule.nextRunAt)
    + (out.skippedPaused ? '（暂停期间跳过了 ' + out.skippedPaused + ' 个周期，不补发）' : '') + '。');
}

function cmdRm(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  if (opts.pos.length !== 1) fail('用法：' + cli('schedule rm <编号>'))
  const removed = L.removeSchedule(opts.pos[0], caller)
  if (opts.json) { console.log(JSON.stringify({ ok: true, removed }, null, 2)); return }
  console.log('已删除周期提醒 #' + removed.seq + '：' + removed.text.split('\n')[0])
  console.log('  已生成的备忘保留；之后不再生成。')
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'add' || sub === 'new') cmdAdd(accounts, rest)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'runs' || sub === 'history') cmdRuns(accounts, rest)
  else if (sub === 'pause') cmdPause(accounts, rest)
  else if (sub === 'resume') cmdResume(accounts, rest)
  else if (sub === 'rm' || sub === 'remove') cmdRm(accounts, rest)
  else fail('不认识的 schedule 子命令：' + sub + '\n用 ' + cli('schedule help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

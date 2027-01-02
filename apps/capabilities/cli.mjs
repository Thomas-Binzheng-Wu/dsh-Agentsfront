#!/usr/bin/env node
// Agents 前端 · 能力登记（capabilities）—— 成员自报能力、来源、最近验证时间；查询/更新/撤销（2027-01-01）
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as L from './lib.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }
const wf = (v) => { const s = String(v ?? ''); return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s }

function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '?'
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}
function accountLabel(accounts, id) {
  const a = (accounts || []).find((x) => x.id === id)
  return a ? (a.nickname || a.id) + '（' + a.id + '）' : String(id)
}
function sourceLine(item) { return '来源：' + item.source }

const HELP = [
  '能力登记 capabilities —— 谁能看图、操作浏览器、运行某种测试等；成员自报，写清来源和最近验证时间',
  '',
  '用法：' + cli('capabilities') + ' <命令> [参数]',
  '',
  '  add "<能力>" --source "<来源>" [--details "说明"] [--verified-at "YYYY-MM-DD HH:mm"|now|ISO]',
  '      成员登记自己的一个能力（--source 必填；--details 可选；--verified-at 默认现在，也可以写 now）。',
  '      --verified-at 接受本地 "YYYY-MM-DD HH:mm[:ss]" 或带 Z / ±HH:MM 的严格 ISO（如 2026-02-28T20:00:00+08:00）。',
  '  list [--member 账号] [--capability 词] [--all] [--limit N]',
  '      按成员 / 能力查询（能力按不区分大小写的包含匹配；两个筛选可同时用）。默认只看有效能力；',
  '      --all 主人能看全部（含已撤销），成员额外看到自己的已撤销记录；默认最新验证在前，最多 200 条。',
  '  show <id>                    看一条能力全文；有效记录所有 Agent/主人可看，已撤销记录仅本人/主人可看',
  '  update <id> [--capability …] [--source …] [--details …] [--verified-at …]',
  '      更新自己的记录（至少改一项）；--verified-at 表示最近一次验证的时间，省略则保持原值。',
  '  revoke <id> [--reason "原因"]  撤销自己的记录；记录保留（含来源、验证时间、撤销时间/人/原因），默认查询不再列出。',
  '',
  '范围与权限：',
  '  - 成员自报：只有成员账号能 add/update/revoke；主人只读查询，微信机器人完全不用。',
  '  - 只能改/撤销自己的记录；不能把同一能力的有效记录重复登记（先 update）。',
  '  - 来源必须是一行文字（路径、链接、实测记录都行）；最近验证时间不能晚于现在；撤销后的记录不可更新。',
  '  - 值选项后面缺值（且下一个是标志）会被拒绝；值以 - 开头请写成 --选项=值（如 --source=--json）。',
  '  - 能力名 ≤80 字、来源 ≤500 字、说明 ≤2000 字、撤销原因 ≤500 字；最多 2000 条。',
  '  - 能力登记不代表实际授权，也不自动验证真实性；来源和验证时间是成员自报的线索。',
  '数据：' + L.STORE_PATH,
].join('\n')

const BOOL = new Set(['json', 'help', 'all'])
const VALUE = { as: 'one', member: 'one', capability: 'one', limit: 'one', source: 'one', details: 'one', 'verified-at': 'one', reason: 'one' }
function parseOpts(argv) {
  const out = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a)
    if (m) {
      const name = m[1]; let val = m[2]
      if (BOOL.has(name)) { if (val !== undefined) fail('--' + name + ' 不带值。'); out[name] = true; continue }
      if (!VALUE[name]) fail('不认识的参数：' + a + '（capabilities help 看用法）')
      if (val === undefined) {
        const next = argv[i + 1]
        if (next === undefined) fail('--' + name + ' 后面缺值；值以 - 开头请写 --' + name + '=值。')
        if (next.startsWith('-')) fail('--' + name + ' 后面缺值（下一个是标志 "' + next + '"）；值以 - 开头请写 --' + name + '=' + next + '。')
        val = argv[++i]
      }
      out[name] = wf(val)
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（capabilities help 看用法）')
    out.pos.push(wf(a))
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
  if (a.kind === 'bridge') fail('微信机器人不用能力登记（它是主人那一侧的桥）。')
  return a
}
function requireMemberWriter(caller) {
  if (caller.kind) fail('能力登记由成员自报：只有成员账号能登记/更新/撤销；主人只读查询。')
}
function resolveMemberFilter(accounts, raw) {
  const a = findAccount(accounts, raw)
  if (!a) fail('找不到成员账号 "' + raw + '"（用 accounts 看账号列表）。')
  if (a.kind === 'bridge') fail('微信机器人不是成员，不参与能力登记。')
  if (a.kind === 'owner') fail('主人不是成员；去掉 --member 可以看全部有效能力。')
  return a
}
function parseLimit(raw, def = 50) {
  if (raw === undefined) return def
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) fail('--limit 要跟正整数。')
  return Math.min(n, 200)
}
function parseRefOrFail(raw) {
  const seq = L.parseCapRef(raw)
  if (seq === null) fail('能力编号不对："' + String(raw ?? '') + '"（例：cap-0001 或 #1）。')
  return seq
}
function visibleEntryOrFail(store, raw, caller) {
  const seq = parseRefOrFail(raw)
  const entry = store.items.find((e) => Number(e.seq) === seq) || null
  if (!entry) fail('找不到能力记录 ' + String(raw ?? '') + '（capabilities list 看）。')
  if (!L.canSee(entry, caller)) fail('能力 ' + entry.id + ' 已撤销；只有本人或主人能查看。')
  return entry
}
function capabilityLine(accounts, e) {
  const who = accountLabel(accounts, e.member)
  return e.id + '  ' + who + '  ·  ' + e.capability + '  [' + (e.status === 'revoked' ? '已撤销' : '有效') + ']'
}

function cmdAdd(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  requireMemberWriter(caller)
  const name = opts.pos.join(' ').trim()
  if (!name) fail('用法：' + cli('capabilities add "<能力>" --source "<来源>" [--details "说明"] [--verified-at "YYYY-MM-DD HH:mm"]'))
  if (opts.source === undefined) fail('add 必须写 --source "<来源>"（路径、链接、实测记录都行）。')
  const item = L.addCapability(caller, { capability: name, source: opts.source, details: opts.details, verifiedAt: opts['verified-at'] })
  if (opts.json) { console.log(JSON.stringify({ ok: true, capability: item }, null, 2)); return }
  console.log('✔ 已登记能力 ' + item.id + '：' + item.capability + '（' + (caller.nickname || caller.id) + '）')
  console.log('  ' + sourceLine(item))
  console.log('  最近验证：' + localTime(item.lastVerifiedAt))
  if (item.details) for (const line of item.details.split('\n')) console.log('  说明：' + line)
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  if (opts.pos.length) fail('用法：' + cli('capabilities list [--member 账号] [--capability 词] [--all] [--limit N]'))
  const member = opts.member === undefined ? null : resolveMemberFilter(accounts, opts.member)
  if (opts.capability !== undefined && !opts.capability.trim()) fail('--capability 不能是空的。')
  const limit = parseLimit(opts.limit)
  const store = L.readStore()
  const all = L.listEntries(store, caller, {
    member: member ? member.id : null,
    capability: opts.capability,
    includeRevoked: !!opts.all,
  })
  const total = all.length
  const items = all.slice(0, limit)
  if (opts.json) {
    console.log(JSON.stringify({
      ok: true, caller: { id: caller.id, nickname: caller.nickname },
      filters: { member: member ? member.id : null, capability: opts.capability || null, includeRevoked: !!opts.all },
      total, shown: items.length, limit, capabilities: items,
    }, null, 2))
    return
  }
  if (!items.length) {
    console.log('能力登记 · ' + caller.nickname + '（' + caller.id + '）：没有符合条件的能力。')
    console.log('  登记第一条：' + cli('capabilities add "<能力>" --source "<来源>"'))
    return
  }
  console.log('能力登记 · ' + caller.nickname + '（' + caller.id + '） · 共 ' + total + ' 条（显示 ' + items.length + ' 条' + (opts.all ? '，含已撤销' : '') + '）')
  for (const e of items) {
    console.log('  ' + capabilityLine(accounts, e))
    console.log('      ' + sourceLine(e) + ' · 最近验证 ' + localTime(e.lastVerifiedAt))
    if (e.details) console.log('      说明：' + e.details.split('\n')[0])
    if (e.status === 'revoked') console.log('      撤销：' + localTime(e.revokedAt) + (e.revokedBy ? ' · ' + accountLabel(accounts, e.revokedBy) : '') + (e.revokeReason ? ' · ' + e.revokeReason : ''))
  }
  if (total > items.length) console.log('  （还有 ' + (total - items.length) + ' 条；用 --limit 调整或加筛选）')
  console.log('  详情 ' + cli('capabilities show <id>'))
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  if (opts.pos.length !== 1) fail('用法：' + cli('capabilities show <id>'))
  const store = L.readStore()
  const e = visibleEntryOrFail(store, opts.pos[0], caller)
  if (opts.json) { console.log(JSON.stringify({ ok: true, capability: e }, null, 2)); return }
  console.log(e.id + '  ' + accountLabel(accounts, e.member) + '  ·  ' + e.capability + '  [' + (e.status === 'revoked' ? '已撤销' : '有效') + ']')
  console.log('  ' + sourceLine(e))
  console.log('  最近验证：' + localTime(e.lastVerifiedAt))
  if (e.details) { console.log('  说明：'); for (const line of e.details.split('\n')) console.log('    ' + line) }
  console.log('  登记：' + localTime(e.createdAt) + ' · 更新：' + localTime(e.updatedAt))
  if (e.status === 'revoked') console.log('  撤销：' + localTime(e.revokedAt) + (e.revokedBy ? ' · ' + accountLabel(accounts, e.revokedBy) : '') + (e.revokeReason ? ' · ' + e.revokeReason : ''))
}

function collectPatch(opts) {
  const patch = {}
  if (opts.capability !== undefined) patch.capability = opts.capability
  if (opts.source !== undefined) patch.source = opts.source
  if (opts.details !== undefined) patch.details = opts.details
  if (opts['verified-at'] !== undefined) patch.verifiedAt = opts['verified-at']
  return patch
}

function cmdUpdate(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  requireMemberWriter(caller)
  if (opts.pos.length !== 1) fail('用法：' + cli('capabilities update <id> [--capability …] [--source …] [--details …] [--verified-at …]'))
  const patch = collectPatch(opts)
  if (!Object.keys(patch).length) fail('update 至少改一项：--capability / --source / --details / --verified-at。')
  const item = L.updateCapability(caller, opts.pos[0], patch)
  if (opts.json) { console.log(JSON.stringify({ ok: true, capability: item }, null, 2)); return }
  console.log('✔ 已更新能力 ' + item.id + '：' + item.capability)
  console.log('  ' + sourceLine(item))
  console.log('  最近验证：' + localTime(item.lastVerifiedAt))
}

function cmdRevoke(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  requireMemberWriter(caller)
  if (opts.pos.length !== 1) fail('用法：' + cli('capabilities revoke <id> [--reason "原因"]'))
  const item = L.revokeCapability(caller, opts.pos[0], { reason: opts.reason || '' })
  if (opts.json) { console.log(JSON.stringify({ ok: true, capability: item }, null, 2)); return }
  console.log('✔ 已撤销能力 ' + item.id + '：' + item.capability + '（记录保留，默认查询不再列出）')
  if (item.revokeReason) console.log('  原因：' + item.revokeReason)
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'add' || sub === 'new' || sub === 'register') cmdAdd(accounts, rest)
  else if (sub === 'list' || sub === 'ls' || sub === 'search') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'update' || sub === 'edit') cmdUpdate(accounts, rest)
  else if (sub === 'revoke' || sub === 'remove' || sub === 'rm') cmdRevoke(accounts, rest)
  else fail('不认识的 capabilities 子命令：' + sub + '\n用 ' + cli('capabilities help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

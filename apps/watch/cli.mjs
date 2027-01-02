#!/usr/bin/env node
// Agents 前端 · 事件订阅（watch）—— v0.3.0 第二步
// 默认 wake=false；订阅不等于提醒：红点归原应用，只有 wake=true 且未暂停才会被 notify 唤醒。
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as L from './lib.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }
function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '?'
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}
const HELP = [
  '事件订阅 watch —— 按来源订阅事件（task=任务受阻、handoff=交接邀请、review=待复核）',
  '',
  '用法：' + cli('watch <命令> [参数]'),
  '',
  '  add <来源> [--wake]             订阅来源（默认 wake=false：只看 notify 待办、不唤醒；--wake 明确同意）',
  '  list                            我的订阅',
  '  on <来源> / off <来源>          开启 / 关闭唤醒同意',
  '  pause <来源> / resume <来源>    暂停 / 恢复该来源的通知（暂停期间不新建唤醒）',
  '  rm <来源>                       退订',
  '',
  '来源：' + L.SOURCES.join(' / ') + '（task = 任务板 task blocked；handoff = 发给我、仍可接手的交接邀请；review = 我作为审查人、仍待复核且可见的问题）',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出。',
  '默认 wake=false；各来源各自订阅/开关/暂停（--wake 不互相继承）；只有订阅 wake=true、未暂停、且你的目标（DSH 主会话 / Codex 线程 / Qwen / Antigravity / OpenCode 桥）空闲，notify 才会投递唤醒。',
  '订阅本身不产生未读红点（红点仍由原应用管）；微信机器人/主人不用。',
].join('\n')

const BOOL = new Set(['json', 'help', 'wake'])
const SINGLE = new Set(['as'])
function parseOpts(argv) {
  const out = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a)
    if (m) {
      const name = m[1]; let val = m[2]
      if (BOOL.has(name)) { if (val !== undefined) fail('--' + name + ' 不带值。'); out[name] = true; continue }
      if (SINGLE.has(name)) {
        if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
        out[name] = val; continue
      }
      fail('不认识的参数：' + a + '（watch help 看用法）')
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（watch help 看用法）')
    out.pos.push(a)
  }
  return out
}
function resolveMember(accounts, opts) {
  let a
  if (opts.as !== undefined) {
    a = findAccount(accounts, opts.as)
    if (!a) fail('找不到账号 "' + opts.as + '"（--as 只认 accounts 里的 id / 昵称 / 别名）。')
  } else {
    a = whoAmI(accounts)
    if (!a) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。用 --as <账号> 指定。')
  }
  if (a.kind) fail('watch 只给成员 Agent 账号用（主人/微信机器人不用通知唤醒）。')
  return a
}
function parseSource(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (!L.SOURCES.includes(s)) fail('不支持的订阅来源：' + raw + '（目前只支持 ' + L.SOURCES.join(' / ') + '：task=任务受阻、handoff=交接邀请、review=待复核）')
  return s
}
function subLine(s) {
  const flags = []
  flags.push(s.wake ? 'wake=true' : 'wake=false')
  if (s.paused) flags.push('paused')
  return '  ' + s.source + '  · ' + flags.join(' · ') + ' · 更新 ' + localTime(s.updatedAt)
}

function cmdAdd(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveMember(accounts, opts)
  const source = parseSource(opts.pos[0])
  const out = L.mutateWatch((watchDoc) => {
    const cur = L.findSub(watchDoc, caller.id, source)
    const res = L.upsertSub(watchDoc, { account: caller.id, source, wake: opts.wake ? true : (cur ? cur.wake : false), paused: cur ? cur.paused : false })
    return res.sub
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, subscription: out }, null, 2)); return }
  console.log('✔ 已订阅 ' + source + '（' + caller.nickname + '，' + (out.wake ? 'wake=true：同意被唤醒' : 'wake=false：只看 notify 待办，不唤醒') + (out.paused ? '，当前暂停' : '') + '）')
  console.log('  查看待办 ' + cli('notify list --as ' + caller.id) + ' · 开启唤醒 ' + cli('watch on ' + source + ' --as ' + caller.id))
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveMember(accounts, opts)
  const { watch, error } = L.readWatch()
  if (error) fail(error)
  const subs = L.listSubs(watch, caller.id)
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, count: subs.length, subscriptions: subs }, null, 2)); return }
  if (!subs.length) { console.log('订阅 · ' + caller.nickname + '：还没有订阅（' + cli('watch add task') + ' / ' + cli('watch add handoff') + '；默认 wake=false）'); return }
  console.log('订阅 · ' + caller.nickname + '（' + caller.id + '）')
  for (const s of subs) console.log(subLine(s))
  console.log('  开启/关闭唤醒 ' + cli('watch on <来源>') + ' / ' + cli('watch off <来源>') + ' · 暂停 ' + cli('watch pause <来源>') + ' · 退订 ' + cli('watch rm <来源>'))
}

function cmdSet(accounts, argv, kind) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveMember(accounts, opts)
  const source = parseSource(opts.pos[0])
  const out = L.mutateWatch((watchDoc) => {
    const cur = L.findSub(watchDoc, caller.id, source)
    if (!cur) fail('你还没有订阅 ' + source + '（先 watch add ' + source + '）')
    if (kind === 'on') cur.wake = true
    else if (kind === 'off') cur.wake = false
    else if (kind === 'pause') cur.paused = true
    else if (kind === 'resume') cur.paused = false
    cur.updatedAt = new Date().toISOString()
    return cur
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, subscription: out }, null, 2)); return }
  const what = { on: '已开启唤醒同意', off: '已关闭唤醒同意（仍可看 notify 待办）', pause: '已暂停通知', resume: '已恢复通知' }[kind]
  console.log('✔ ' + what + '：' + source + (out.wake ? '（wake=true）' : '（wake=false）') + (out.paused ? ' · paused' : ''))
}

function cmdRm(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveMember(accounts, opts)
  const source = parseSource(opts.pos[0])
  const removed = L.mutateWatch((watchDoc) => L.removeSub(watchDoc, caller.id, source))
  if (opts.json) { console.log(JSON.stringify({ ok: true, removed: !!removed, source, subscription: removed }, null, 2)); return }
  console.log(removed ? '✔ 已退订 ' + source : '（没有订阅 ' + source + '）')
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'add') cmdAdd(accounts, rest)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'on') cmdSet(accounts, rest, 'on')
  else if (sub === 'off') cmdSet(accounts, rest, 'off')
  else if (sub === 'pause') cmdSet(accounts, rest, 'pause')
  else if (sub === 'resume') cmdSet(accounts, rest, 'resume')
  else if (sub === 'rm' || sub === 'remove' || sub === 'del') cmdRm(accounts, rest)
  else fail('不认识的 watch 子命令：' + sub + '\n用 ' + cli('watch help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

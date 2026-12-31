#!/usr/bin/env node
// Agents 前端 · 通知中心（notify）—— task blocked / handoff 邀请；目标 DSH / Codex / Qwen / Antigravity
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
const STATE_ZH = { claimed: '已领取待投递', enqueued: '已入队', failed: '投递失败', unknown: '结果未知（不自动重发）', read: '已读', closed: '已关闭' }
const HELP = [
  '通知中心 notify —— AgentsFront（来源：task blocked / handoff 邀请；目标：DSH 主会话 / Codex 线程 / Qwen / Antigravity 桥）',
  '',
  '用法：' + cli('notify <命令> [参数]'),
  '',
  '  list [--json]             拉取我当前有效的待办（按已订阅来源：task blocked / handoff 邀请）',
  '                             读取即确认：把当前打开的唤醒标为已读，并确认已展示事项（已读≠处理完；不代替 handoff accept）',
  '  show <wakeId> [--json]    看一次唤醒的详情（接收账号本人或主人；只读）',
  '  sweep [--json]            手动补查一次（clock 每 15 秒也会跑）：清过期/更新打开唤醒/恢复明确未投递/空闲后补唤醒',
  '  retry <wakeId> [--json]   手动重试一个明确失败的唤醒（仅接收账号本人或主人；锁内重查订阅/有效项/忙闲/冷却；不恢复暂停订阅）',
  '',
  '规则：默认 wake=false（watch 按来源明确开启才允许唤醒；task --wake 不继承到 handoff）；原应用（任务板/交接单）管红点，notify 不新增未读；',
  '写后立即评估；入队前重查订阅/有效项/忙闲；同一账号跨来源最多一个打开唤醒（合并，不重复叫醒）；',
  '自交接只留 handoff 红点、不唤醒不并入；快照冲突/过期不算有效项（红点仍按 handoff 规则）；handoff 过期红点自然消失；',
  '失败分类：欠费/鉴权/参数/硬额度/未知错误 → failed(manual)，等 notify retry；仅可恢复的速率限制按剩余冷却/Retry-After；',
  '明确未投递的临时故障退避 60s/5m/15m/30m + 抖动，四次后转 manual；held/结果未知/回复送达失败不算未投递；',
  'notify list 不改 handoff 未读游标、不接手；已入队或结果未知不自动重发；忙闲缺失/过期=未知（不唤醒，等补查）；serve/status 只读；微信机器人不用。',
  '数据 data/notify/state.json；锁 data/notify/notify.lock；唤醒经 dsh-collab inbox 投到账号的 DSH 主会话、Codex 线程或 Qwen/Antigravity 桥（不写私聊记录）。',
].join('\n')

const BOOL = new Set(['json', 'help'])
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
      fail('不认识的参数：' + a + '（notify help 看用法）')
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（notify help 看用法）')
    out.pos.push(a)
  }
  return out
}
function resolveCaller(accounts, opts, { allowOwner = false } = {}) {
  let a
  if (opts.as !== undefined) {
    a = findAccount(accounts, opts.as)
    if (!a) fail('找不到账号 "' + opts.as + '"（--as 只认 accounts 里的 id / 昵称 / 别名）。')
  } else {
    a = whoAmI(accounts)
    if (!a) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。用 --as <账号> 指定。')
  }
  if (a.kind === 'bridge') fail('微信机器人不用 notify。')
  if (!allowOwner && a.kind) fail('notify list 只给成员 Agent 账号用。')
  return a
}
function itemLine(it) {
  if (it && it.source === 'handoff') {
    return '  · [handoff] ' + it.handoffId + ' · 邀请 ' + (it.fromName || it.from) + ' → 我 · 任务 ' + it.taskId + (it.title ? '「' + it.title + '」' : '') + ' · 有效至 ' + localTime(it.expiresAt) + '（' + cli('handoff show ' + it.handoffId) + ' / ' + cli('handoff accept ' + it.handoffId) + '）'
  }
  const who = it.assignee ? (it.assigneeName || it.assignee) : '（未认领）'
  const why = String(it.reason || '').slice(0, 120)
  return '  · [task] ' + it.taskId + ' · 阻塞：' + why + ' — ' + it.title + '（负责 ' + who + '；负责人可处理' + (it.blockedBy ? '；由 ' + it.blockedBy + ' 标记' : '') + '；' + localTime(it.blockedAt) + '）'
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const out = L.notifyList({ actor: caller })
  if (opts.json) { console.log(JSON.stringify(out, null, 2)); return }
  const subs = out.subscriptions || []
  const subDesc = subs.length ? subs.map((s) => s.source + ' ' + (s.wake ? 'wake=true' : 'wake=false') + (s.paused ? '（已暂停）' : '')).join(' · ') : '未订阅'
  console.log('通知 · ' + (caller.nickname || caller.id) + '（' + caller.id + '） · 当前待办 ' + out.count + ' 项（' + subDesc + '）')
  if (!subs.length) {
    console.log('  还没订阅：先 ' + cli('watch add task --as ' + caller.id) + ' 或 ' + cli('watch add handoff --as ' + caller.id) + '（默认 wake=false，只看待办、不唤醒；要唤醒用 watch on <来源>）')
  }
  if (!out.items.length) console.log('  目前没有仍有效的待办。')
  else for (const it of out.items) console.log(itemLine(it))
  if (out.wake) console.log('  （本次查看已把唤醒 ' + out.wake.id + ' 标为已读：' + (STATE_ZH[out.wake.state] || out.wake.state) + '；已读不等于已处理：task 回任务板、handoff 回 handoff accept/return）')
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts, { allowOwner: true })
  const id = String(opts.pos[0] || '').trim()
  if (!id) fail('用法：' + cli('notify show <wakeId>'))
  const w = L.notifyShow({ actor: caller, id })
  if (opts.json) { console.log(JSON.stringify({ ok: true, wake: w }, null, 2)); return }
  const sourceLabel = Array.isArray(w.sources) && w.sources.length ? w.sources.join(' / ') : (w.source || '—')
  console.log('唤醒 ' + w.id + ' [' + (STATE_ZH[w.state] || w.state) + '/' + w.state + '] · 账号 ' + w.account + ' · 来源 ' + sourceLabel)
  console.log('  目标：' + JSON.stringify(w.target) + ' · entryId ' + (w.entryId || '—'))
  console.log('  创建 ' + localTime(w.createdAt) + (w.enqueuedAt ? ' · 入队 ' + localTime(w.enqueuedAt) : '') + (w.readAt ? ' · 已读 ' + localTime(w.readAt) : '') + (w.closedAt ? ' · 关闭 ' + localTime(w.closedAt) : ''))
  if (w.error) console.log('  错误/诊断：' + w.error)
  if (w.closeReason) console.log('  关闭原因：' + w.closeReason)
  console.log('  事项（' + (w.items || []).length + '）：')
  for (const it of (w.items || [])) console.log(itemLine(it))
  console.log('  历史：' + (w.history || []).map((h) => h.action + (h.note ? '(' + h.note + ')' : '')).join(' → '))
}

function cmdSweep(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts, { allowOwner: true })
  const out = L.sweepNotify()
  if (opts.json) { console.log(JSON.stringify(out, null, 2)); return }
  const counts = {}
  for (const r of out.results || []) counts[r.action] = (counts[r.action] || 0) + 1
  console.log('通知补查完成（' + out.at + '）：' + (out.results.length ? Object.entries(counts).map(([k, v]) => k + '=' + v).join(' ') : '没有变化'))
  for (const r of out.results || []) {
    if (r.action === 'enqueued' || r.action === 'enqueued-retry') console.log('  ✔ ' + r.account + ' 唤醒 ' + r.wakeId + ' 已入队（' + (r.entryId || '') + '）')
    else if (r.action === 'failed' || r.action === 'failed-retry') console.log('  ✖ ' + r.account + ' 唤醒 ' + r.wakeId + ' 投递失败：' + r.error)
    else console.log('  · ' + r.account + ' ' + r.action + (r.wakeId ? ' ' + r.wakeId : '') + (r.reason ? '（' + r.reason + '）' : ''))
  }
}

function cmdRetry(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts, { allowOwner: true })
  const id = String(opts.pos[0] || '').trim()
  if (!id) fail('用法：' + cli('notify retry <wakeId>'))
  const w = L.notifyRetry({ actor: caller, id })
  if (opts.json) { console.log(JSON.stringify({ ok: true, wake: w }, null, 2)); return }
  console.log('✔ 已手动重试唤醒 ' + w.id + '：已入队 ' + (w.entryId || '') + '（状态 ' + w.state + '）')
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'sweep' || sub === 'tick') cmdSweep(accounts, rest)
  else if (sub === 'retry') cmdRetry(accounts, rest)
  else fail('不认识的 notify 子命令：' + sub + '\n用 ' + cli('notify help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

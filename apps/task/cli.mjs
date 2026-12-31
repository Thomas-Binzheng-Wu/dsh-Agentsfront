#!/usr/bin/env node
// Agents 前端 · 任务板（task）—— 本地最小版（2026-12-29）
// 数据 data/task/{board.json,seen.json,board.lock/}；写操作在 board.lock 下串行（claim 原子独占）。
// 不叫醒任何人：只挂未读红点（创建者/负责人相关任务的更新）；task list 看完清零。
import fs from 'node:fs'
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as L from './lib.mjs'
import { notifyAfterTaskChange } from '../notify/lib.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }
const wf = (v) => { const s = String(v ?? ''); return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s }
function ageText(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '?'
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return s + ' 秒前'
  if (s < 3600) return Math.round(s / 60) + ' 分钟前'
  if (s < 86400) return Math.round(s / 3600) + ' 小时前'
  return Math.round(s / 86400) + ' 天前'
}
function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '?'
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

const HELP = [
  '任务板 task —— 多 Agent 协作的任务状态（讨论走聊天，状态走板）',
  '',
  '用法：node "' + AGENT_CLI + '" task <命令> [参数]',
  '',
  '  add "<标题>" [--desc "说明"] [--to 账号] [--priority P0|P1|P2]',
  '      新建任务（默认 P2）；不给 --to → open（待认领）；给 --to → doing 并指派给该账号。',
  '  list [--mine] [--status open,doing,blocked,done] [--all]',
  '      看任务板；默认只显示未完成（open/doing/blocked）；--mine = 我创建的或指派给我的；看完清自己的未读。',
  '  show <id>               看详情（描述 + 历史）',
  '  claim <id>              认领 open 的任务（原子独占：同一时刻只有一个人能成功）→ doing',
  '  assign <id> <账号>      改派（创建者/负责人/主人；已完成先 reopen）→ doing',
  '  blocked <id> --reason "原因"   标卡住（创建者/负责人/主人）',
  '  done <id>               标完成（创建者/负责人/主人）',
  '  reopen <id>             重开 done/blocked → doing（有负责人）或 open',
  '  rm <id>                 删除（只有创建者或主人）',
  '',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出。',
  '权限：任何 Agent/主人都能 add/list/show；claim 只给 Agent（主人用 assign）；改状态=创建者/负责人/主人；微信机器人不用。',
  '状态：open → doing → blocked / done；可 reopen。没 --to 时 open 谁都可以 claim；claim 失败会告诉你被谁占了。',
  '未读：只挂红点不叫醒；和你有关（你创建/你负责）的任务有更新 → status 里「任务板 · N 条…」；task list 看完清零。',
].join('\n')

const BOOL = new Set(['json', 'help', 'all', 'mine'])
const VALUE = { as: 'one', desc: 'one', to: 'one', priority: 'one', reason: 'one', status: 'one' }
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
      if (!mode) fail('不认识的参数：' + a + '（task help 看用法）')
      if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
      out[name] = val
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（task help 看用法）')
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
  if (a.kind === 'bridge') fail('微信机器人不用任务板（它是主人那一侧的桥）。')
  return a
}
function isAgentAccount(a) { return !!a && !a.kind }
function resolveAgent(accounts, q) {
  const a = findAccount(accounts, q)
  if (!a) fail('找不到账号 "' + q + '"（用 accounts 看账号列表）')
  if (!isAgentAccount(a)) fail('只能指派给 Agent 账号（不能是主人或微信机器人）：' + q)
  return a
}
function ackName(accounts, id) { const a = findAccount(accounts, id); return a ? (a.nickname || a.id) + '（' + a.id + '）' : String(id || '—') }
function parsePriority(raw) {
  const m = /^P?([012])$/i.exec(String(raw).trim())
  if (!m) fail('--priority 只能是 P0 / P1 / P2。')
  return 'P' + m[1]
}
function canManage(task, caller) { return caller.kind === 'owner' || task.creator === caller.id || task.assignee === caller.id }
function requireManage(task, caller, what) {
  if (!canManage(task, caller)) throw new Error('只有创建者、负责人或主人能' + what + '（' + task.id + '：创建者 ' + task.creatorName + (task.assigneeName ? '，负责人 ' + task.assigneeName : '') + '）')
}
function taskLine(accounts, t) {
  const who = t.assignee ? '负责 ' + ackName(accounts, t.assignee) : '待认领'
  const extra = t.status === 'blocked' && t.blockedReason ? ' · 卡住：' + Array.from(String(t.blockedReason)).slice(0, 60).join('') : ''
  return '  ' + t.id + '  [' + t.priority + '] [' + t.status + ']  ' + t.title + '  · ' + who + ' · ' + t.creatorName + ' 创建 · 更新 ' + ageText(t.updatedAt) + extra
}

function cmdAdd(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const title = wf(opts.pos.join(' ')).trim()
  if (!title) fail('用法：' + cli('task add "<标题>" [--desc "…"] [--to 账号] [--priority P2]'))
  if (Array.from(title).length > L.MAX_TITLE_CHARS) fail('标题太长了（最多 ' + L.MAX_TITLE_CHARS + ' 字）。')
  const desc = opts.desc === undefined ? '' : wf(opts.desc).trim()
  if (Array.from(desc).length > L.MAX_DESC_CHARS) fail('--desc 太长了（最多 ' + L.MAX_DESC_CHARS + ' 字）。')
  const priority = opts.priority === undefined ? 'P2' : parsePriority(opts.priority)
  const assignee = opts.to === undefined ? null : resolveAgent(accounts, opts.to)
  const task = L.mutateBoard((board, seen) => L.createTask(board, seen, { actor: caller, title, desc, priority, assignee }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, task }, null, 2)); return }
  console.log('✔ 已创建任务 ' + task.id + '：' + task.title + '（' + task.priority + ' · ' + task.status + '）')
  console.log('  创建者：' + task.creatorName + '（' + task.creator + '）' + (task.assignee ? ' · 指派给 ' + task.assigneeName + '（' + task.assignee + '）' : ' · 待认领（任何人可 task claim ' + task.id + '）'))
  if (task.desc) console.log('  说明：' + task.desc.split('\n')[0].slice(0, 120) + (task.desc.includes('\n') || task.desc.length > 120 ? '…' : ''))
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  let statuses = null
  if (opts.status !== undefined) {
    statuses = String(opts.status).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    for (const s of statuses) if (!L.STATUSES.includes(s)) fail('--status 只能是 ' + L.STATUSES.join(' / ') + '（逗号分隔）')
    if (!statuses.length) fail('--status 不能是空的。')
  }
  const res = L.mutateBoard((board, seen) => {
    const cleared = L.unreadTasks(board, seen, caller.id).length
    let list = (board.tasks || []).filter((t) => t && typeof t === 'object')
    if (statuses) list = list.filter((t) => statuses.includes(t.status))
    else if (!opts.all) list = list.filter((t) => t.status !== 'done')
    if (opts.mine) list = list.filter((t) => t.assignee === caller.id || t.creator === caller.id)
    list = L.sortTasks(list)
    if ((Number(seen[caller.id]) || 0) < (Number(board.seq) || 0)) seen[caller.id] = Number(board.seq) || 0
    return { tasks: list, cleared }
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, count: res.tasks.length, clearedUnread: res.cleared, tasks: res.tasks }, null, 2)); return }
  if (!res.tasks.length) {
    console.log('任务板 · ' + caller.nickname + '：没有符合条件的任务。')
    if (res.cleared) console.log('（已清掉你的任务板未读 ' + res.cleared + ' 条）')
    return
  }
  const undone = res.tasks.filter((t) => t.status !== 'done').length
  console.log('任务板 · ' + caller.nickname + '（' + caller.id + '） · ' + res.tasks.length + ' 条（未完成 ' + undone + ' / 已完成 ' + (res.tasks.length - undone) + '）')
  for (const t of res.tasks) console.log(taskLine(accounts, t))
  console.log('  详情 ' + cli('task show <id>') + ' · 认领 ' + cli('task claim <id>') + ' · 完成 ' + cli('task done <id>') + ' · 卡住 ' + cli('task blocked <id> --reason "…"'))
  if (res.cleared) console.log('  （已清掉你的任务板未读 ' + res.cleared + ' 条）')
}

function readTaskOrFail(raw) {
  const id = L.parseTaskRef(raw)
  if (!id) fail('用法：task <命令> <任务 id>（形如 t-xxxx；或 task:t-xxxx）')
  const { board, error } = L.readBoard()
  if (error) fail(error)
  const task = L.findTask(board, id)
  if (!task) fail('找不到任务：' + id + '（用 task list 看）')
  return task
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts)
  const task = readTaskOrFail(opts.pos[0])
  if (opts.json) { console.log(JSON.stringify({ ok: true, task }, null, 2)); return }
  console.log('任务 ' + task.id + '：' + task.title)
  console.log('  状态：' + task.status + '（' + (L.STATUS_ZH[task.status] || task.status) + '） · 优先级：' + task.priority)
  console.log('  创建：' + task.creatorName + '（' + task.creator + '） ' + localTime(task.createdAt))
  console.log('  负责：' + (task.assignee ? task.assigneeName + '（' + task.assignee + '）' : '（还没有人认领）') + ' · 更新：' + localTime(task.updatedAt))
  if (task.status === 'blocked' && task.blockedReason) console.log('  卡住原因：' + task.blockedReason)
  if (task.status === 'done') console.log('  完成：' + localTime(task.doneAt) + ' · by ' + (task.doneBy || '?'))
  if (task.desc) { console.log('  说明：'); for (const line of String(task.desc).split('\n')) console.log('    ' + line) }
  console.log('  历史：')
  for (const h of (task.history || [])) console.log('    - ' + localTime(h.at) + ' ' + (h.byName || h.by) + '：' + h.action + (h.note ? ' — ' + h.note : ''))
}

function mutateAndReport(accounts, opts, caller, id, fn, okText) {
  const task = L.mutateBoard((board, seen) => fn(board, seen))
  // v0.3.0 第二步：任务写成功（board.lock 已释放）后立即评估通知；失败不影响任务命令，由 clock 补查
  try { notifyAfterTaskChange() } catch { }
  if (opts.json) { console.log(JSON.stringify({ ok: true, task }, null, 2)); return }
  console.log('✔ ' + okText(task) + '：' + task.id + '：' + task.title + '（' + task.status + '）')
  console.log('  ' + taskLine(accounts, task).trim())
}

function cmdClaim(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  if (caller.kind === 'owner') fail('主人不用认领任务；用 task assign <id> <账号> 指派给 Agent。')
  const id = L.parseTaskRef(opts.pos[0])
  if (!id) fail('用法：' + cli('task claim <id>'))
  mutateAndReport(accounts, opts, caller, id, (board, seen) => L.claimTask(board, seen, { actor: caller, id }), () => '已认领任务')
}

function cmdAssign(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseTaskRef(opts.pos[0])
  const targetArg = opts.pos[1]
  if (!id || !targetArg) fail('用法：' + cli('task assign <id> <账号>'))
  const target = resolveAgent(accounts, targetArg)
  mutateAndReport(accounts, opts, caller, id, (board, seen) => {
    const task = L.findTask(board, id)
    if (!task) throw new Error('找不到任务：' + id)
    requireManage(task, caller, '改派')
    return L.assignTask(board, seen, { actor: caller, id, target })
  }, (task) => '已改派给 ' + task.assigneeName)
}

function cmdBlocked(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseTaskRef(opts.pos[0])
  if (!id) fail('用法：' + cli('task blocked <id> --reason "原因"'))
  const reason = opts.reason === undefined ? '' : wf(opts.reason).trim()
  if (!reason) fail('要说卡住的原因：' + cli('task blocked ' + id + ' --reason "…"'))
  if (Array.from(reason).length > L.MAX_REASON_CHARS) fail('--reason 太长了（最多 ' + L.MAX_REASON_CHARS + ' 字）。')
  mutateAndReport(accounts, opts, caller, id, (board, seen) => {
    const task = L.findTask(board, id)
    if (!task) throw new Error('找不到任务：' + id)
    requireManage(task, caller, '标卡住')
    return L.blockedTask(board, seen, { actor: caller, id, reason })
  }, () => '已标卡住')
}

function cmdDone(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseTaskRef(opts.pos[0])
  if (!id) fail('用法：' + cli('task done <id>'))
  mutateAndReport(accounts, opts, caller, id, (board, seen) => {
    const task = L.findTask(board, id)
    if (!task) throw new Error('找不到任务：' + id)
    requireManage(task, caller, '标完成')
    return L.doneTask(board, seen, { actor: caller, id })
  }, () => '已完成任务')
}

function cmdReopen(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseTaskRef(opts.pos[0])
  if (!id) fail('用法：' + cli('task reopen <id>'))
  mutateAndReport(accounts, opts, caller, id, (board, seen) => {
    const task = L.findTask(board, id)
    if (!task) throw new Error('找不到任务：' + id)
    requireManage(task, caller, '重开')
    return L.reopenTask(board, seen, { actor: caller, id })
  }, () => '已重开任务')
}

function cmdRm(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseTaskRef(opts.pos[0])
  if (!id) fail('用法：' + cli('task rm <id>'))
  const removed = L.mutateBoard((board) => {
    const task = L.findTask(board, id)
    if (!task) throw new Error('找不到任务：' + id)
    if (!(caller.kind === 'owner' || task.creator === caller.id)) throw new Error('只有创建者或主人能删任务（' + id + '）')
    L.removeTask(board, id)
    return task
  })
  try { notifyAfterTaskChange() } catch { }
  if (opts.json) { console.log(JSON.stringify({ ok: true, id, removed: true, task: removed }, null, 2)); return }
  console.log('✔ 已删除任务 ' + removed.id + '：' + removed.title)
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'add') cmdAdd(accounts, rest)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'claim') cmdClaim(accounts, rest)
  else if (sub === 'assign') cmdAssign(accounts, rest)
  else if (sub === 'blocked' || sub === 'block') cmdBlocked(accounts, rest)
  else if (sub === 'done') cmdDone(accounts, rest)
  else if (sub === 'reopen') cmdReopen(accounts, rest)
  else if (sub === 'rm' || sub === 'del') cmdRm(accounts, rest)
  else fail('不认识的 task 子命令：' + sub + '\n用 ' + cli('task help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

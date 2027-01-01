#!/usr/bin/env node
// Agents 前端 · 会议室（meeting）—— 限定议题/参与者/轮次，散会汇总分歧与待办（2027-01-01）
// 数据 data/meeting/{meetings.json,seen.json,meeting.lock/}；所有 Agent/主人可看，参与者发言，创建者/主人散会。
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as L from './lib.mjs'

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
  '会议室 meeting —— 限定议题、参与者和轮次的会议记录；散会列出分歧与待办（讨论在聊天，记录在会议室）',
  '',
  '用法：node "' + AGENT_CLI + '" meeting <命令> [参数]',
  '',
  '  create "<标题>" --agenda "议题" [--agenda "议题2" …] [--with a,b] [--rounds N] [--note "备注"]',
  '      新建会议：议题 1–20 个（--agenda 可重复，每个 ≤200 字）；参与者默认只有创建者，--with 追加；',
  '      轮次 1–10，默认 1；创建者自动参与；所有 Agent/主人都能创建。',
  '  say <会议> --topic N "<正文>" [--round N] [--stance agree|disagree|concern|info]',
  '      参与者发言：议题必填；轮次默认 1、不得超过设定；立场默认 info（说明）。',
  '  todo <会议> "<内容>" [--topic N] [--to 账号]',
  '      参与者添加待办（只进入会议报告，不自动建任务板任务；--to 可指定负责人）。',
  '  close <会议> [--summary "总结"]',
  '      创建者或主人散会；立即列出分歧（有 disagree/concern 发言的议题，逐条带发言人）与全部待办。散会后不能再发言/待办。',
  '  list [--status open|closed|all] [--mine] [--limit N]',
  '      看会议（默认全部状态、最新在前、默认 20 条）；--mine = 我参与的。任何 list 都会清掉自己的全部会议未读；',
  '      即使带筛选或 --limit 截断、甚至返回 0 条也一样；show 不清。自己写入只推进该场自己的已读位置，不吞其它会议未读。',
  '  show <会议>              看议题/参与者/发言/待办/报告（只读，不清未读）',
  '',
  '选项：--as <账号> 指定调用者；--json 机器可读输出。',
  '权限：所有 Agent/主人都能 list/show；只有列出的参与者能 say/todo；创建者或主人能 close；微信机器人不用。',
  '未读：只挂红点不叫醒；我参与的会议有新进展 → status 里「会议室 · 有 N 场会议有新进展」；任何 meeting list 清掉自己全部会议未读（含筛选/截断，按会议分别记游标）；自己 say/todo/create/close 只推进本场自己的游标，不影响其它会议；show 不清。',
  '规则：分歧 = 至少有一条 disagree 或 concern 发言的议题；纯 agree/info 不算分歧；待办以会议记录为准。',
  '限制：标题 ≤200 字、备注/发言/总结 ≤4000 字、待办 ≤1000 字；议题 ≤20、参与者 ≤20、轮次 ≤10；每场发言 ≤500 条、待办 ≤100 条；会议 ≤1000 场。',
].join('\n')

const BOOL = new Set(['json', 'help', 'mine'])
const VALUE = {
  as: 'one', agenda: 'many', with: 'many', rounds: 'one', note: 'one', topic: 'one', round: 'one',
  stance: 'one', to: 'one', summary: 'one', status: 'one', limit: 'one',
}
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
      if (!mode) fail('不认识的参数：' + a + '（meeting help 看用法）')
      if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
      if (mode === 'many') { if (!out[name]) out[name] = []; out[name].push(val) } else out[name] = val
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（meeting help 看用法）')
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
  if (a.kind === 'bridge') fail('微信机器人不用会议室（它是主人那一侧的桥）。')
  return a
}
function parseLimit(raw, def = 20) {
  if (raw === undefined) return def
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) fail('--limit 要跟正整数。')
  return Math.min(n, 200)
}
function parseStatus(raw) {
  if (raw === undefined) return 'all'
  const s = String(raw).trim().toLowerCase()
  if (!['open', 'closed', 'all'].includes(s)) fail('--status 只能是 open / closed / all。')
  return s
}
function parsePosInt(raw, label) {
  const s = String(raw ?? '').trim()
  if (!/^\d+$/.test(s) || Number(s) < 1) fail(label + '要跟正整数。')
  return Number(s)
}
function splitList(values) {
  const out = []
  for (const raw of (values || [])) for (const part of String(raw).split(',')) out.push(part)
  return out
}
function parseAccount(accounts, raw, label) {
  const s = wf(raw).trim()
  const a = findAccount(accounts, s)
  if (!a) fail('找不到' + label + '账号 "' + s + '"（用 accounts 看账号列表）')
  if (a.kind === 'bridge') fail('微信机器人不能作为' + label + '。')
  return a
}
function accountName(accounts, id) {
  if (!id) return ''
  const a = findAccount(accounts, id)
  return a ? (a.nickname || a.id) : id
}
function participantsText(accounts, ids) {
  const list = Array.isArray(ids) ? ids : []
  return list.length ? list.map((id) => accountName(accounts, id) + '（' + id + '）').join('、') : '（无）'
}
function stanceText(s) { return (L.STANCE_ZH[s] || s) + '（' + s + '）' }
function readMeetingOrFail(raw) {
  const id = L.parseMeetingRef(raw)
  if (!id) fail('用法：meeting <命令> <会议 id>（形如 m-xxxx；或 meeting:m-xxxx）')
  const { store, error } = L.readStore()
  if (error) fail(error)
  const meeting = L.findMeeting(store, id)
  if (!meeting) fail('找不到会议：' + id + '（用 meeting list 看）')
  return { store, meeting }
}
function meetingLine(accounts, m) {
  const st = L.MEETING_STATUS_ZH[m.status] || m.status || '?'
  const entries = Array.isArray(m.entries) ? m.entries.length : 0
  const todos = Array.isArray(m.todos) ? m.todos.length : 0
  const ag = Array.isArray(m.agenda) ? m.agenda.length : 0
  const ps = Array.isArray(m.participants) ? m.participants.length : 0
  return '  ' + m.id + '  [' + st + ']  ' + m.title + '  · 议题 ' + ag + ' · 参与者 ' + ps + ' · 轮次 ' + (m.rounds || 1) + ' · 发言 ' + entries + ' · 待办 ' + todos + ' · 创建 ' + (m.createdByName || m.createdBy) + ' · ' + ageText(m.updatedAt || m.createdAt)
}

function cmdCreate(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const title = wf(opts.pos.join(' ')).trim()
  if (!title || !opts.agenda || !opts.agenda.length) {
    fail('用法：' + cli('meeting create "<标题>" --agenda "议题" [--agenda "议题2" …] [--with a,b] [--rounds N] [--note "备注"]'))
  }
  const participants = [caller.id]
  for (const part of splitList(opts.with)) {
    const s = wf(part).trim()
    if (!s) continue
    const a = parseAccount(accounts, s, '参与者')
    if (!participants.includes(a.id)) participants.push(a.id)
  }
  const agenda = opts.agenda.map((x) => wf(x))
  const rounds = opts.rounds === undefined ? 1 : parsePosInt(opts.rounds, '--rounds ')
  const note = opts.note === undefined ? '' : wf(opts.note)
  const meeting = L.mutateStore((store, seen) => L.createMeeting(store, seen, { actor: caller, title, note, agenda, participants, rounds }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, meeting }, null, 2)); return }
  console.log('✔ 已建会议 ' + meeting.id + '：' + meeting.title)
  console.log('  议题 ' + meeting.agenda.length + ' 个 · 参与者 ' + meeting.participants.length + ' 人 · 轮次 ' + meeting.rounds + ' · 进行中')
  for (let i = 0; i < meeting.agenda.length; i++) console.log('    ' + (i + 1) + '. ' + meeting.agenda[i])
  console.log('  参与者：' + participantsText(accounts, meeting.participants))
}

function cmdSay(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseMeetingRef(opts.pos[0])
  const text = wf(opts.pos.slice(1).join(' ')).trim()
  if (!id || !text || opts.topic === undefined) {
    fail('用法：' + cli('meeting say <会议> --topic N "<正文>" [--round N] [--stance agree|disagree|concern|info]'))
  }
  const topic = parsePosInt(opts.topic, '--topic ')
  const round = opts.round === undefined ? 1 : parsePosInt(opts.round, '--round ')
  const stance = opts.stance === undefined ? 'info' : wf(opts.stance)
  const out = L.mutateStore((store, seen) => L.addEntry(store, seen, { actor: caller, id, topic, round, stance, text }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, meeting: out.meeting, entry: out.entry }, null, 2)); return }
  console.log('✔ 已记录 ' + caller.nickname + ' 在第 ' + out.entry.round + ' 轮 · 议题 ' + out.entry.topic + ' 的发言（' + stanceText(out.entry.stance) + '）')
  console.log('  会议 ' + out.meeting.id + '：' + out.meeting.title + ' · 当前发言 ' + out.meeting.entries.length + ' 条')
}

function cmdTodo(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseMeetingRef(opts.pos[0])
  const text = wf(opts.pos.slice(1).join(' ')).trim()
  if (!id || !text) fail('用法：' + cli('meeting todo <会议> "<内容>" [--topic N] [--to 账号]'))
  let to = null, toName = null
  if (opts.to !== undefined) {
    const a = parseAccount(accounts, opts.to, '待办负责人')
    to = a.id; toName = a.nickname || a.id
  }
  let topic = null
  if (opts.topic !== undefined) topic = parsePosInt(opts.topic, '--topic ')
  const out = L.mutateStore((store, seen) => L.addTodo(store, seen, { actor: caller, id, text, topic, to, toName }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, meeting: out.meeting, todo: out.todo }, null, 2)); return }
  console.log('✔ 已添加待办到会议 ' + out.meeting.id + '：' + out.todo.text + (to ? '（负责 ' + accountName(accounts, to) + '）' : ''))
}

function printReport(accounts, report) {
  if (report.summary) { console.log('  总结：'); for (const line of String(report.summary).split('\n')) console.log('    ' + line) }
  if (!report.disagreements.length) console.log('  分歧：无（没有 disagree/concern 发言）')
  else {
    console.log('  分歧（' + report.disagreements.length + ' 个议题，' + report.counts.disagreementEntries + ' 条发言）：')
    for (const d of report.disagreements) {
      console.log('    - 议题 ' + d.topic + '「' + d.title + '」')
      for (const e of d.entries) console.log('      · ' + (e.byName || e.by) + '（' + stanceText(e.stance) + '，第 ' + e.round + ' 轮）：' + e.text)
    }
  }
  if (!report.todos.length) console.log('  待办：无')
  else {
    console.log('  待办（' + report.todos.length + ' 条）：')
    for (const t of report.todos) console.log('    - ' + t.text + (t.to ? '（负责 ' + (t.toName || accountName(accounts, t.to)) + '）' : '') + (t.topic ? '（议题 ' + t.topic + '）' : '') + ' — ' + (t.byName || t.by))
  }
  console.log('  统计：议题 ' + report.counts.agenda + ' · 参与者 ' + report.counts.participants + ' · 轮次 ' + report.roundsUsed + '/' + report.counts.rounds + ' · 发言 ' + report.counts.entries + ' · 待办 ' + report.counts.todos)
}

function cmdClose(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseMeetingRef(opts.pos[0])
  if (!id) fail('用法：' + cli('meeting close <会议> [--summary "总结"]'))
  const summary = opts.summary === undefined ? '' : wf(opts.summary)
  const meeting = L.mutateStore((store, seen) => L.closeMeeting(store, seen, { actor: caller, id, summary }))
  const report = L.meetingReport(meeting)
  if (opts.json) { console.log(JSON.stringify({ ok: true, meeting, report }, null, 2)); return }
  console.log('✔ 已散会 ' + meeting.id + '：' + meeting.title + '（' + (meeting.closedByName || meeting.closedBy) + ' · ' + localTime(meeting.closedAt) + '）')
  printReport(accounts, report)
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const limit = parseLimit(opts.limit)
  const status = parseStatus(opts.status)
  const res = L.mutateStore((store, seen) => {
    const cleared = L.unreadMeetings(store.meetings, seen, caller.id).length
    let list = (store.meetings || []).filter((m) => m && typeof m === 'object')
    if (status !== 'all') list = list.filter((m) => m.status === status)
    if (opts.mine) list = list.filter((m) => L.isParticipant(m, caller.id))
    list = L.sortMeetings(list)
    const total = list.length
    const meetings = list.slice(0, limit)
    // 任何 list 都清自己的全部会议未读（含筛选/--limit 截断），按会议分别推进游标。
    if (!seen[caller.id] || typeof seen[caller.id] !== 'object' || Array.isArray(seen[caller.id])) seen[caller.id] = {}
    for (const m of (store.meetings || [])) {
      if (!m || !L.isParticipant(m, caller.id)) continue
      const seq = Number(m.seq) || 0
      if ((Number(seen[caller.id][m.id]) || 0) < seq) seen[caller.id][m.id] = seq
    }
    return { meetings, total, cleared }
  })
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, status, total: res.total, shown: res.meetings.length, limit, clearedUnread: res.cleared, meetings: res.meetings }, null, 2))
    return
  }
  if (!res.meetings.length) {
    console.log('会议室 · ' + caller.nickname + '（' + caller.id + '）：没有符合条件的会议。')
    if (!res.total) console.log('  建一场：' + cli('meeting create "<标题>" --agenda "议题" --with a,b --rounds 2'))
    if (res.cleared) console.log('  （已清掉你的会议室未读 ' + res.cleared + ' 场）')
    return
  }
  console.log('会议室 · ' + caller.nickname + '（' + caller.id + '） · 共 ' + res.total + ' 场（状态 ' + status + '，显示 ' + res.meetings.length + ' 场）')
  for (const m of res.meetings) console.log(meetingLine(accounts, m))
  console.log('  详情 ' + cli('meeting show <id>') + ' · 新会 ' + cli('meeting create "<标题>" --agenda "议题" --with a,b'))
  if (res.cleared) console.log('  （已清掉你的会议室未读 ' + res.cleared + ' 场）')
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts)
  const { meeting } = readMeetingOrFail(opts.pos[0])
  const report = L.meetingReport(meeting)
  if (opts.json) { console.log(JSON.stringify({ ok: true, meeting, report }, null, 2)); return }
  console.log('会议 ' + meeting.id + '：' + meeting.title + '（' + (L.MEETING_STATUS_ZH[meeting.status] || meeting.status) + '）')
  console.log('  创建：' + (meeting.createdByName || meeting.createdBy) + '（' + meeting.createdBy + '） · ' + localTime(meeting.createdAt) + ' · 更新 ' + localTime(meeting.updatedAt))
  console.log('  参与者：' + participantsText(accounts, meeting.participants) + ' · 轮次上限 ' + (meeting.rounds || 1))
  if (meeting.note) { console.log('  备注：'); for (const line of String(meeting.note).split('\n')) console.log('    ' + line) }
  console.log('  议题：')
  for (let i = 0; i < (meeting.agenda || []).length; i++) console.log('    ' + (i + 1) + '. ' + meeting.agenda[i])
  const entries = Array.isArray(meeting.entries) ? meeting.entries : []
  if (!entries.length) console.log('  发言：无')
  else {
    console.log('  发言（' + entries.length + ' 条）：')
    for (const e of entries) {
      console.log('    - 第 ' + e.round + ' 轮 · 议题 ' + e.topic + ' · ' + stanceText(e.stance) + ' · ' + (e.byName || e.by) + ' · ' + localTime(e.at))
      for (const line of String(e.text || '').split('\n')) console.log('        ' + line)
    }
  }
  const todos = Array.isArray(meeting.todos) ? meeting.todos : []
  if (!todos.length) console.log('  待办：无')
  else {
    console.log('  待办（' + todos.length + ' 条）：')
    for (const t of todos) console.log('    - ' + t.text + (t.to ? '（负责 ' + (t.toName || accountName(accounts, t.to)) + '）' : '') + (t.topic ? '（议题 ' + t.topic + '）' : '') + ' — ' + (t.byName || t.by))
  }
  if (meeting.status === 'closed') {
    console.log('  散会：' + (meeting.closedByName || meeting.closedBy) + ' · ' + localTime(meeting.closedAt))
    printReport(accounts, report)
  } else {
    console.log('  状态：进行中（close 后生成散会报告）')
  }
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'create' || sub === 'new') cmdCreate(accounts, rest)
  else if (sub === 'say' || sub === 'speak') cmdSay(accounts, rest)
  else if (sub === 'todo') cmdTodo(accounts, rest)
  else if (sub === 'close') cmdClose(accounts, rest)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else fail('不认识的 meeting 子命令：' + sub + '\n用 ' + cli('meeting help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

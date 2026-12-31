#!/usr/bin/env node
// Agents 前端 · 交接单（handoff）—— v0.3.0 第一步
// 草稿 data/handoff/drafts.json；已送达记录在 data/task/board.json 的 handoffs（同任务归属一次提交）。
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as T from '../task/lib.mjs'
import * as L from './lib.mjs'
import { notifyAfterHandoffChange } from '../notify/lib.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }
const wf = (v) => { const s = String(v ?? ''); return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s }
const cpLen = (s) => Array.from(String(s ?? '')).length
function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '?'
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}
const STATE_ZH = { delivered: '待接手', accepted: '已接手', returned: '已退回', withdrawn: '已撤回', expired: '已过期' }

const HELP = [
  '交接单 handoff —— 跨会话/跨成员的交接（v0.3.0 第一步）',
  '',
  '用法：' + cli('handoff <命令> [参数]'),
  '',
  '  draft <任务id> --to <账号> [--project <项目>]',
  '        --verified "已验证…" --open "还没验证…" --next "下一步…" --acceptance "完成条件…"',
  '        [--note "…"] [--ref app:id]…',
  '        写草稿（发起人须有任务管理权；四项正文去空白后必填，各≤1000 字符；--to 只能是 Agent 账号；可交给自己）',
  '  drafts                              我的草稿',
  '  rm-draft <草稿id>                  删自己的草稿',
  '  deliver <草稿id> [--ttl 7d]        送达（TTL 60s–30d，从送达算；快照 task.seq/负责人；任务 done 需先 reopen）',
  '  list [--state delivered,accepted,returned,withdrawn,expired]',
  '        与我相关（发起/接收/主人）；无筛选 list 清交接未读；带 --state 不推进游标',
  '  show <id>                         详情（与我相关/主人；只读，不清未读、不改负责人）',
  '  accept <id>                       指定接收人接手（核对任务 seq/负责人/项目成员；blocked 保留状态与原因）',
  '  return <id> --reason "…"          指定接收人退回（≤1000 字符；不改负责人）',
  '  withdraw <id>                     发起人撤回（不校验任务快照；过期按 expired 处理）',
  '',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出。',
  '规则：全程 board.lock；送达/接手遇到项目校验按 project.lock → board.lock；删任务/缺 seq/改派后改回都按冲突。',
  '未读：只挂红点不叫醒；handoff 红点=发给我的待接手邀请（handoff list 清零；show 不清）。',
  '通知：handoff 邀请可单独 watch add handoff --wake（默认不唤醒；task --wake 不继承；自交接只留红点）。',
].join('\n')

const BOOL = new Set(['json', 'help'])
const SINGLE = new Set(['as', 'to', 'project', 'verified', 'open', 'next', 'acceptance', 'note', 'ttl', 'state', 'reason'])
const MULTI = new Set(['ref'])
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
      if (MULTI.has(name)) {
        if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
        if (!out[name]) out[name] = []
        out[name].push(val); continue
      }
      fail('不认识的参数：' + a + '（handoff help 看用法）')
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（handoff help 看用法）')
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
  if (a.kind === 'bridge') fail('微信机器人不用交接单（它是主人那一侧的桥）。')
  return a
}
function parseRefArg(raw) {
  const m = /^([a-z][a-z0-9_-]{0,31}):([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})$/.exec(String(raw ?? '').trim())
  if (!m) fail('资料引用格式应为 app:id（如 drop:d-… / kb:k-…）：' + raw)
  return { app: m[1], id: m[2] }
}
function parseStateList(raw) {
  if (raw === undefined) return null
  const states = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  if (!states.length) fail('--state 不能是空的。')
  for (const s of states) if (!L.STATES.includes(s)) fail('--state 只能是 ' + L.STATES.join(' / ') + '（逗号分隔）')
  return states
}
function parseTaskOrFail(raw) {
  const id = T.parseTaskRef(raw)
  if (!id) fail('用法：handoff draft <任务id> --to <账号> --verified … --open … --next … --acceptance …')
  return id
}
function parseHandoffOrFail(raw) {
  const id = L.parseHandoffRef(raw)
  if (!id) fail('交接单 id 格式不对：' + raw + '（形如 h-xxxx）')
  return id
}
function who(accounts, id) {
  const a = findAccount(accounts, id)
  return a ? (a.nickname || a.id) + '（' + a.id + '）' : String(id || '—')
}

function cmdDraft(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const taskId = parseTaskOrFail(opts.pos[0])
  if (opts.to === undefined) fail('要指定接收人：--to <账号>')
  const body = {
    verified: wf(opts.verified), open: wf(opts.open), next: wf(opts.next), acceptance: wf(opts.acceptance),
    note: opts.note === undefined ? '' : wf(opts.note),
  }
  const refs = (opts.ref || []).map(parseRefArg)
  const draft = L.createDraft({ accounts, actor: caller, taskId, toId: opts.to, projectId: opts.project || null, body, refs })
  if (opts.json) { console.log(JSON.stringify({ ok: true, draft }, null, 2)); return }
  console.log('✔ 已写交接草稿 ' + draft.id + '：' + caller.nickname + ' → ' + (findAccount(accounts, draft.to)?.nickname || draft.to) + ' · 任务 ' + draft.taskId)
  console.log('  下一步：handoff deliver ' + draft.id + '（送达时会核对任务与成员；可先 handoff drafts 看草稿）')
}

function cmdDrafts(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const drafts = L.listDrafts({ actor: caller })
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, count: drafts.length, drafts }, null, 2)); return }
  if (!drafts.length) { console.log('交接单 · ' + caller.nickname + '：没有草稿。'); return }
  console.log('交接单草稿 · ' + caller.nickname + '（' + caller.id + '） · ' + drafts.length + ' 份')
  for (const d of drafts) console.log('  ' + d.id + '  ' + (d.fromName || d.from) + ' → ' + (d.toName || d.to) + ' · 任务 ' + d.taskId + ' · 更新 ' + localTime(d.updatedAt) + ' · 下一步：' + String(d.body?.next || '').slice(0, 60))
  console.log('  送达 ' + cli('handoff deliver <草稿id>') + ' · 删除 ' + cli('handoff rm-draft <草稿id>'))
}

function cmdRmDraft(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = parseHandoffOrFail(opts.pos[0])
  const removed = L.removeDraft({ actor: caller, id })
  if (opts.json) { console.log(JSON.stringify({ ok: true, id, removed: true, draft: removed }, null, 2)); return }
  console.log('✔ 已删除交接草稿 ' + removed.id)
}

function cmdDeliver(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = parseHandoffOrFail(opts.pos[0])
  const ttlMs = opts.ttl === undefined ? L.TTL_DEFAULT_MS : L.parseTtl(opts.ttl)
  const res = L.deliverHandoff({ accounts, actor: caller, draftId: id, ttlMs })
  notifyAfterHandoffChange()
  if (opts.json) { console.log(JSON.stringify({ ok: true, ...res }, null, 2)); return }
  const h = res.handoff
  if (res.alreadyDelivered) {
    console.log('（交接单 ' + h.id + ' 已送达过，未重复发单；残留草稿已清）')
    return
  }
  console.log('✔ 已送达交接单 ' + h.id + '：' + (h.fromName || h.from) + ' → ' + (h.toName || h.to) + ' · 任务 ' + h.taskId)
  console.log('  快照：task.seq=' + h.taskSeq + ' · 负责人 ' + (h.taskAssignee || '（未认领）') + ' · 状态 ' + h.taskStatus + ' · 有效期至 ' + localTime(h.expiresAt))
  console.log('  ' + (h.toName || h.to) + ' 收到红点后：handoff list / handoff show ' + h.id + ' / handoff accept ' + h.id)
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const states = parseStateList(opts.state)
  const res = L.listHandoffs({ actor: caller, states, accounts })
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, count: res.handoffs.length, clearedUnread: res.cleared, handoffs: res.handoffs }, null, 2)); return }
  if (!res.handoffs.length) {
    console.log('交接单 · ' + caller.nickname + '：没有符合条件的交接单。')
    if (res.cleared) console.log('（已清掉你的交接单未读 ' + res.cleared + ' 条）')
    return
  }
  console.log('交接单 · ' + caller.nickname + '（' + caller.id + '） · ' + res.handoffs.length + ' 份')
  for (const h of res.handoffs) {
    const conflictNote = h.conflict
      ? ' · 冲突：' + (h.conflict.kind === 'task-missing' ? '任务已删除（需发起人撤回）' : '任务或条件已变化（需发起人撤回，核对后按需重新发起）')
      : ''
    console.log('  ' + h.id + '  [' + (STATE_ZH[h.effectiveState] || h.effectiveState) + '/' + h.effectiveState + ']  ' + (h.fromName || h.from) + ' → ' + (h.toName || h.to) + ' · 任务 ' + h.taskId + ' · 送达 ' + localTime(h.deliveredAt) + ' · 有效至 ' + localTime(h.expiresAt) + conflictNote)
  }
  const delivered = res.handoffs.filter((h) => h.effectiveState === 'delivered')
  const anyCanAccept = delivered.some((h) => !h.conflict && h.to === caller.id)
  const anyCanWithdraw = delivered.some((h) => h.from === caller.id)
  const hints = ['详情 ' + cli('handoff show <id>')]
  if (anyCanAccept) hints.push('接手 ' + cli('handoff accept <id>'), '退回 ' + cli('handoff return <id> --reason "…"'))
  if (anyCanWithdraw) hints.push('撤回 ' + cli('handoff withdraw <id>'))
  console.log('  ' + hints.join(' · '))
  if (res.cleared) console.log('  （已清掉你的交接单未读 ' + res.cleared + ' 条）')
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = parseHandoffOrFail(opts.pos[0])
  const h = L.showHandoff({ actor: caller, id, accounts })
  if (opts.json) { console.log(JSON.stringify({ ok: true, handoff: h }, null, 2)); return }
  console.log('交接单 ' + h.id + ' [' + (STATE_ZH[h.effectiveState] || h.effectiveState) + '/' + h.effectiveState + ']')
  console.log('  ' + (h.fromName || h.from) + ' → ' + (h.toName || h.to) + (h.projectId ? ' · 项目 ' + h.projectId : ''))
  console.log('  任务 ' + h.taskId + ' · 送达时 task.seq=' + h.taskSeq + ' · 负责人 ' + (h.taskAssignee || '（未认领）') + ' · 状态 ' + h.taskStatus)
  console.log('  送达：' + localTime(h.deliveredAt) + ' · 有效至：' + localTime(h.expiresAt) + (h.resolvedAt ? ' · 结束：' + localTime(h.resolvedAt) + ' by ' + (h.resolvedBy || '?') : ''))
  if (h.resolutionNote) console.log('  说明/理由：' + h.resolutionNote)
  console.log('  已验证：' + (h.body?.verified || '—'))
  console.log('  还没验证：' + (h.body?.open || '—'))
  console.log('  下一步：' + (h.body?.next || '—'))
  console.log('  完成条件：' + (h.body?.acceptance || '—'))
  if (h.body?.note) console.log('  留言：' + h.body.note)
  if (Array.isArray(h.refs) && h.refs.length) {
    console.log('  资料（只存 ID；详情请按自己权限到原 app 查看）：')
    for (const r of h.refs) console.log('    ' + r.app + ':' + r.id)
  }
  if (h.hiddenRefCount) console.log('  （另有 ' + h.hiddenRefCount + ' 条引用无权查看，已隐藏）')
  console.log('  历史：')
  for (const e of (h.history || [])) console.log('    - ' + localTime(e.at) + ' ' + (e.byName || e.by) + '：' + e.action + (e.note ? ' — ' + e.note : ''))
  if (h.effectiveState === 'delivered') {
    if (h.conflict) {
      console.log('  ' + h.conflict.message)
      if (caller.id === h.from) console.log('  处理：' + cli('handoff withdraw ' + h.id))
    } else {
      const hints = []
      if (caller.id === h.to) hints.push(cli('handoff accept ' + h.id), cli('handoff return ' + h.id + ' --reason "…"'))
      if (caller.id === h.from) hints.push(cli('handoff withdraw ' + h.id))
      if (hints.length) console.log('  处理：' + hints.join(' · '))
      else console.log('  处理：仅指定接收人可接手/退回；发起人可撤回。')
    }
  }
}

function cmdAccept(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = parseHandoffOrFail(opts.pos[0])
  const res = L.acceptHandoff({ accounts, actor: caller, id })
  notifyAfterHandoffChange()
  if (res.expired) fail(res.message)
  if (opts.json) { console.log(JSON.stringify({ ok: true, handoff: res.handoff, task: res.task }, null, 2)); return }
  console.log('✔ 已接手交接单 ' + res.handoff.id + '：任务 ' + res.task.id + '「' + res.task.title + '」负责人 → ' + res.task.assigneeName + '（状态 ' + res.task.status + '）')
  if (res.task.status === 'blocked' && res.task.blockedReason) console.log('  保留阻塞状态与原因：' + res.task.blockedReason)
}

function cmdReturn(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = parseHandoffOrFail(opts.pos[0])
  const res = L.returnHandoff({ accounts, actor: caller, id, reason: opts.reason === undefined ? '' : wf(opts.reason) })
  notifyAfterHandoffChange()
  if (res.expired) fail(res.message)
  if (opts.json) { console.log(JSON.stringify({ ok: true, handoff: res.handoff }, null, 2)); return }
  console.log('✔ 已退回交接单 ' + res.handoff.id + '（任务负责人不变）：' + res.handoff.resolutionNote)
}

function cmdWithdraw(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = parseHandoffOrFail(opts.pos[0])
  const res = L.withdrawHandoff({ accounts, actor: caller, id })
  notifyAfterHandoffChange()
  if (res.expired) fail(res.message)
  if (opts.json) { console.log(JSON.stringify({ ok: true, handoff: res.handoff }, null, 2)); return }
  console.log('✔ 已撤回交接单 ' + res.handoff.id + '（任务负责人不变）')
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'draft') cmdDraft(accounts, rest)
  else if (sub === 'drafts' || sub === 'list-drafts') cmdDrafts(accounts, rest)
  else if (sub === 'rm-draft' || sub === 'rmdraft') cmdRmDraft(accounts, rest)
  else if (sub === 'deliver' || sub === 'send') cmdDeliver(accounts, rest)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'accept') cmdAccept(accounts, rest)
  else if (sub === 'return') cmdReturn(accounts, rest)
  else if (sub === 'withdraw') cmdWithdraw(accounts, rest)
  else fail('不认识的 handoff 子命令：' + sub + '\n用 ' + cli('handoff help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

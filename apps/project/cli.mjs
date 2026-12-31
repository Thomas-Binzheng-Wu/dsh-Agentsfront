#!/usr/bin/env node
// Agents 前端 · 项目空间（project）—— v0.3.0 第一步
// 数据 data/project/{projects.json,seen.json,project.lock/}；只关联 task/kb/drop 的原始 ID，不扩大原权限。
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as T from '../task/lib.mjs'
import * as L from './lib.mjs'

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

const HELP = [
  '项目空间 project —— 多 Agent 项目的成员与关联（v0.3.0 第一步）',
  '',
  '用法：' + cli('project <命令> [参数]'),
  '',
  '  create "<标题>" [--desc "说明"] [--member a,b] [--task t-…] [--ref app:id]',
  '      新建项目（创建者自动是成员；成员=非微信机器人的账号；任务须已存在；ref 只存 app:id）',
  '  add-member <项目> <账号> · remove-member <项目> <账号>',
  '  add-task <项目> <任务id> · remove-task <项目> <任务id>',
  '  add-ref <项目> <app:id> · remove-ref <项目> <app:id>',
  '  list                  我可见的项目（成员/主人）；看完清我的项目未读',
  '  show <项目>           项目详情（成员/主人）；含关联任务状态与可见交接单；不清未读',
  '  rm <项目>             删除项目（创建者/主人）',
  '',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出。',
  '权限：成员/主人可见；修改=创建者/主人；微信机器人不用项目空间。',
  '项目只存 task/kb/drop 的原始 ID 引用，不复制内容、不扩大原权限。未读只挂红点不叫醒；project list 清零。',
].join('\n')

const BOOL = new Set(['json', 'help'])
const SINGLE = new Set(['as', 'desc'])
const MULTI = new Set(['member', 'members', 'task', 'ref'])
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
        const key = name === 'members' ? 'member' : name
        if (!out[key]) out[key] = []
        out[key].push(val); continue
      }
      fail('不认识的参数：' + a + '（project help 看用法）')
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（project help 看用法）')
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
  if (a.kind === 'bridge') fail('微信机器人不用项目空间（它是主人那一侧的桥）。')
  return a
}
function resolveMember(accounts, q) {
  const a = findAccount(accounts, q)
  if (!a) fail('找不到账号 "' + q + '"（用 accounts 看账号列表）')
  if (a.kind === 'bridge') fail('不能把微信机器人加进项目：' + q)
  return a
}
function canManageProject(project, caller) {
  return caller.kind === 'owner' || project.creator === caller.id
}
function requireManage(project, caller) {
  if (!canManageProject(project, caller)) throw new Error('只有创建者或主人能改项目（' + project.id + '：创建者 ' + (project.creatorName || project.creator) + '）')
}
function canViewProject(project, caller) {
  return caller.kind === 'owner' || L.isProjectMember(project, caller.id)
}
function effectiveHandoffState(h, now = Date.now()) {
  if (h && h.state === 'delivered' && h.expiresAt && Date.parse(h.expiresAt) <= now) return 'expired'
  return h && h.state
}
function handoffVisible(h, caller) {
  return caller.kind === 'owner' || h.from === caller.id || h.to === caller.id
}
function splitIds(values) {
  const out = []
  for (const v of values || []) for (const x of String(v).split(',')) { const s = x.trim(); if (s) out.push(s) }
  return out
}
function projectLine(accounts, p, caller) {
  const memberNames = (p.members || []).map((id) => {
    const a = findAccount(accounts, id)
    return a ? (a.nickname || a.id) : id
  }).join('、')
  return '  ' + p.id + '  ' + p.title + '  · 成员 ' + (p.members || []).length + (memberNames ? '（' + memberNames + '）' : '') +
    ' · 任务 ' + (p.taskIds || []).length + ' · 资料 ' + (p.refs || []).length + ' · 创建 ' + (p.creatorName || p.creator) + ' · 更新 ' + localTime(p.updatedAt)
}

function cmdCreate(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const title = wf(opts.pos.join(' ')).trim()
  if (!title) fail('用法：' + cli('project create "<标题>" [--desc "…"] [--member a,b] [--task t-…] [--ref app:id]'))
  if (cpLen(title) > L.MAX_TITLE_CHARS) fail('标题太长了（最多 ' + L.MAX_TITLE_CHARS + ' 字）。')
  const desc = opts.desc === undefined ? '' : wf(opts.desc).trim()
  if (cpLen(desc) > L.MAX_DESC_CHARS) fail('--desc 太长了（最多 ' + L.MAX_DESC_CHARS + ' 字）。')
  const members = splitIds(opts.member).map((q) => resolveMember(accounts, q).id)
  const taskIds = splitIds(opts.task).map((raw) => {
    const id = T.parseTaskRef(raw)
    if (!id) fail('任务 id 格式不对：' + raw)
    const { board, error } = T.readBoard()
    if (error) fail(error)
    if (!T.findTask(board, id)) fail('找不到任务：' + id + '（先 task add）')
    return id
  })
  const refs = splitIds(opts.ref).map((raw) => {
    const r = L.parseRef(raw)
    if (!r) fail('资料引用格式应为 app:id（如 drop:d-… / kb:k-…）：' + raw)
    return r
  })
  const project = L.mutateProjects((projects, seen) => L.createProject(projects, seen, { actor: caller, title, desc, members, taskIds, refs }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, project }, null, 2)); return }
  console.log('✔ 已创建项目 ' + project.id + '：' + project.title + '（成员 ' + project.members.length + ' · 任务 ' + project.taskIds.length + ' · 资料 ' + project.refs.length + '）')
  console.log('  创建者：' + project.creatorName + '（' + project.creator + '） · 邀请：' + (project.members.filter((x) => x !== caller.id).map((id) => (findAccount(accounts, id) || {}).nickname || id).join('、') || '（暂无其他成员）'))
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const res = L.mutateProjects((projects, seen) => {
    const cleared = L.unreadProjects(projects, seen, caller.id).length
    let list = (projects.projects || []).filter((p) => p && typeof p === 'object')
    if (caller.kind !== 'owner') list = list.filter((p) => L.isProjectMember(p, caller.id))
    list = [...list].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))
    // 无权限的引用（如 drop）连 ID 都隐藏：列表/JSON 只带可见引用
    list = list.map((p) => {
      const f = L.filterVisibleRefs(p.refs, caller)
      return { ...p, refs: f.visible, hiddenRefCount: f.hiddenCount }
    })
    if ((Number(seen[caller.id]) || 0) < (Number(projects.seq) || 0)) seen[caller.id] = Number(projects.seq) || 0
    return { projects: list, cleared }
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, count: res.projects.length, clearedUnread: res.cleared, projects: res.projects }, null, 2)); return }
  if (!res.projects.length) {
    console.log('项目空间 · ' + caller.nickname + '：没有可见的项目。')
    if (res.cleared) console.log('（已清掉你的项目未读 ' + res.cleared + ' 条）')
    return
  }
  console.log('项目空间 · ' + caller.nickname + '（' + caller.id + '） · ' + res.projects.length + ' 个')
  for (const p of res.projects) console.log(projectLine(accounts, p, caller))
  console.log('  详情 ' + cli('project show <id>') + ' · 成员 ' + cli('project add-member <id> <账号>') + ' · 关联任务 ' + cli('project add-task <id> <任务id>'))
  if (res.cleared) console.log('  （已清掉你的项目未读 ' + res.cleared + ' 条）')
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseProjectRef(opts.pos[0])
  if (!id) fail('用法：' + cli('project show <项目id>'))
  const { projects, error } = L.readProjects()
  if (error) fail(error)
  const p = L.findProject(projects, id)
  if (!p) fail('找不到项目：' + id + '（用 project list 看）')
  if (!canViewProject(p, caller)) fail('你不是项目 ' + id + ' 的成员，无权查看（只有成员或主人能看）。')
  const { board, error: be } = T.readBoard()
  if (be) fail(be)
  const tasks = (p.taskIds || []).map((tid) => T.findTask(board, tid)).filter(Boolean)
  // 待交接摘要（含 --json）只给 from/to/owner；其中的引用再按来源权限过滤
  const handoffs = (board.handoffs || []).filter((h) => h && h.projectId === p.id && handoffVisible(h, caller)).map((h) => {
    const f = L.filterVisibleRefs(h.refs, caller)
    return { ...h, refs: f.visible, hiddenRefCount: f.hiddenCount, effectiveState: effectiveHandoffState(h) }
  })
  const refsShown = L.filterVisibleRefs(p.refs, caller)
  const projectShown = { ...p, refs: refsShown.visible, hiddenRefCount: refsShown.hiddenCount }
  if (opts.json) { console.log(JSON.stringify({ ok: true, project: projectShown, tasks, handoffs, hiddenRefCount: refsShown.hiddenCount }, null, 2)); return }
  console.log('项目 ' + p.id + '：' + p.title)
  if (p.desc) { console.log('  说明：'); for (const line of String(p.desc).split('\n')) console.log('    ' + line) }
  console.log('  创建：' + (p.creatorName || p.creator) + '（' + p.creator + '） ' + localTime(p.createdAt) + ' · 更新：' + localTime(p.updatedAt))
  console.log('  成员：' + ((p.members || []).map((id2) => { const a = findAccount(accounts, id2); return a ? (a.nickname || a.id) + '（' + a.id + '）' : id2 }).join('、') || '（无）'))
  console.log('  关联任务：')
  if (!tasks.length) console.log('    （暂无；project add-task ' + p.id + ' <任务id>）')
  else for (const t of tasks) console.log('    ' + t.id + ' [' + t.status + '] ' + t.title + ' · 负责 ' + (t.assigneeName || '（未认领）') + (t.status === 'blocked' && t.blockedReason ? ' · 卡住：' + t.blockedReason : ''))
  console.log('  交接单（我可见的）：')
  if (!handoffs.length) console.log('    （暂无）')
  else for (const h of handoffs) console.log('    ' + h.id + ' [' + h.effectiveState + '] ' + (h.fromName || h.from) + ' → ' + (h.toName || h.to) + ' · 任务 ' + h.taskId)
  console.log('  资料引用（只存 ID，详情请按自己权限到原 app 查看）：')
  if (!refsShown.visible.length) console.log('    （暂无可见引用' + (refsShown.hiddenCount ? '；另有 ' + refsShown.hiddenCount + ' 条无权查看，已隐藏' : '') + '）')
  else {
    for (const r of refsShown.visible) console.log('    ' + r.app + ':' + r.id)
    if (refsShown.hiddenCount) console.log('    （另有 ' + refsShown.hiddenCount + ' 条引用无权查看，已隐藏）')
  }
}

function cmdAddMember(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseProjectRef(opts.pos[0]); const q = opts.pos[1]
  if (!id || !q) fail('用法：' + cli('project add-member <项目id> <账号>'))
  const target = resolveMember(accounts, q)
  const res = L.mutateProjects((projects) => {
    const p = L.findProject(projects, id)
    if (!p) throw new Error('找不到项目：' + id)
    requireManage(p, caller)
    return L.addMember(projects, { id, accountId: target.id })
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, changed: res.changed, project: res.project }, null, 2)); return }
  console.log(res.changed ? '✔ 已把 ' + (target.nickname || target.id) + '（' + target.id + '） 加入项目 ' + id : '（' + (target.nickname || target.id) + ' 已经是项目 ' + id + ' 的成员）')
}

function cmdRemoveMember(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseProjectRef(opts.pos[0]); const q = opts.pos[1]
  if (!id || !q) fail('用法：' + cli('project remove-member <项目id> <账号>'))
  const target = resolveMember(accounts, q)
  const res = L.mutateProjects((projects) => {
    const p = L.findProject(projects, id)
    if (!p) throw new Error('找不到项目：' + id)
    requireManage(p, caller)
    return L.removeMember(projects, { id, accountId: target.id })
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, changed: res.changed, project: res.project }, null, 2)); return }
  console.log(res.changed ? '✔ 已把 ' + (target.nickname || target.id) + '（' + target.id + '） 移出项目 ' + id : '（' + (target.nickname || target.id) + ' 不是项目 ' + id + ' 的成员）')
}

function cmdTaskRef(accounts, argv, add) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseProjectRef(opts.pos[0]); const raw = opts.pos[1]
  if (!id || !raw) fail('用法：' + cli('project ' + (add ? 'add-task' : 'remove-task') + ' <项目id> <任务id>'))
  const taskId = T.parseTaskRef(raw)
  if (!taskId) fail('任务 id 格式不对：' + raw)
  if (add) {
    const { board, error } = T.readBoard()
    if (error) fail(error)
    if (!T.findTask(board, taskId)) fail('找不到任务：' + taskId + '（先 task add）')
  }
  const res = L.mutateProjects((projects) => {
    const p = L.findProject(projects, id)
    if (!p) throw new Error('找不到项目：' + id)
    requireManage(p, caller)
    return add ? L.addTaskRef(projects, { id, taskId }) : L.removeTaskRef(projects, { id, taskId })
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, changed: res.changed, project: res.project }, null, 2)); return }
  console.log(res.changed ? '✔ 项目 ' + id + (add ? ' 已关联任务 ' : ' 已移除任务 ') + taskId : '（项目 ' + id + ' 的任务关联没有变化）')
}

function cmdRef(accounts, argv, add) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseProjectRef(opts.pos[0]); const raw = opts.pos[1]
  if (!id || !raw) fail('用法：' + cli('project ' + (add ? 'add-ref' : 'remove-ref') + ' <项目id> <app:id>'))
  const ref = L.parseRef(raw)
  if (!ref) fail('资料引用格式应为 app:id（如 drop:d-… / kb:k-…）：' + raw)
  const res = L.mutateProjects((projects) => {
    const p = L.findProject(projects, id)
    if (!p) throw new Error('找不到项目：' + id)
    requireManage(p, caller)
    return add ? L.addProjectRef(projects, { id, ref }) : L.removeProjectRef(projects, { id, ref })
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, changed: res.changed, project: res.project }, null, 2)); return }
  console.log(res.changed ? '✔ 项目 ' + id + (add ? ' 已关联资料 ' : ' 已移除资料 ') + ref.app + ':' + ref.id : '（项目 ' + id + ' 的资料引用没有变化）')
}

function cmdRm(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseProjectRef(opts.pos[0])
  if (!id) fail('用法：' + cli('project rm <项目id>'))
  const removed = L.mutateProjects((projects) => {
    const p = L.findProject(projects, id)
    if (!p) throw new Error('找不到项目：' + id)
    requireManage(p, caller)
    return L.removeProject(projects, id)
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, id, removed: true, project: removed }, null, 2)); return }
  console.log('✔ 已删除项目 ' + removed.id + '：' + removed.title)
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'create' || sub === 'add') cmdCreate(accounts, rest)
  else if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'add-member' || sub === 'invite') cmdAddMember(accounts, rest)
  else if (sub === 'remove-member' || sub === 'rm-member') cmdRemoveMember(accounts, rest)
  else if (sub === 'add-task') cmdTaskRef(accounts, rest, true)
  else if (sub === 'remove-task') cmdTaskRef(accounts, rest, false)
  else if (sub === 'add-ref') cmdRef(accounts, rest, true)
  else if (sub === 'remove-ref') cmdRef(accounts, rest, false)
  else if (sub === 'rm' || sub === 'del') cmdRm(accounts, rest)
  else fail('不认识的 project 子命令：' + sub + '\n用 ' + cli('project help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

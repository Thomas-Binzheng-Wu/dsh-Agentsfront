#!/usr/bin/env node
// Agents 前端 · 决策记录（decision）—— 跨会话可追溯的采用理由、确认人与替代关系（2027-01-01）
// 数据 data/decision/{decisions.json,seen.json,decision.lock/}；记录不可改删，用新决定 --supersedes 替代旧决定。
import fs from 'node:fs'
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
const STATUS_ZH = { active: '生效', superseded: '已被替代' }

const HELP = [
  '决策记录 decision —— 跨会话追溯当初为什么这样设计（讨论走聊天；决定记这里）',
  '',
  '用法：node "' + AGENT_CLI + '" decision <命令> [参数]',
  '',
  '  add "<决定标题>" --reason "采用理由" [--context "背景"] [--confirmed-by a,b] [--supersedes d-…] [--tags a,b]',
  '      记一条决定。--reason 必填（--reason - 从标准输入读）；--confirmed-by 默认记录人；',
  '      --supersedes 可重复/逗号分隔：旧决定保留，标记为被新决定替代（已被替代的旧决定不能再替代）。',
  '  list [--status active|superseded|all] [--tag 标签] [--author 账号] [--confirmed-by 账号] [--mine] [--limit N]',
  '      看决定（默认全部状态、最新在前、默认 20 条）；--mine = 我记录或确认的。任何 list 都会清自己的全部决策未读；',
  '      即使加了 --tag/--status/--limit 等筛选或截断、甚至返回 0 条也一样；show/search 不清。',
  '  show <id>                看一条决定全文、确认人、替代链、历史（只读，不清未读）',
  '  search "<词>" [--status active|superseded|all] [--tag 标签] [--limit N]',
  '      搜索：空格分词 AND，匹配标题/背景/理由/标签/确认人/记录人（不区分大小写）；只读，不清未读。',
  '',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出。',
  '权限：任何 Agent/主人都能 add/list/show/search；微信机器人不用。',
  '不可改删：决定一旦记录就保留；要改采用新决定 --supersedes 旧决定（双链保留，旧决定不消失）。',
  '未读：只挂红点不叫醒；别人记录的新决定 → status 里「决策记录 · 有 N 条新决定」；任何 decision list 都清掉自己的全部决策未读（含筛选/截断）；show/search 不清；自己 add 不推进已读游标。',
  '限制：标题 ≤200 字、背景与理由各 ≤4000 字；确认人最多 20 个、一次最多替代 20 条旧决定；标签最多 12 个、每个 ≤32 字；最多 2000 条。',
].join('\n')

const BOOL = new Set(['json', 'help', 'mine'])
const VALUE = {
  as: 'one', context: 'one', reason: 'one', tags: 'many', 'confirmed-by': 'many', supersedes: 'many',
  status: 'one', author: 'one', tag: 'one', limit: 'one',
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
      if (!mode) fail('不认识的参数：' + a + '（decision help 看用法）')
      if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
      if (mode === 'many') { if (!out[name]) out[name] = []; out[name].push(val) } else out[name] = val
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（decision help 看用法）')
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
  if (a.kind === 'bridge') fail('微信机器人不用决策记录（它是主人那一侧的桥）。')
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
  if (!['active', 'superseded', 'all'].includes(s)) fail('--status 只能是 active / superseded / all。')
  return s
}
function splitList(values) {
  const out = []
  for (const raw of (values || [])) for (const part of String(raw).split(',')) out.push(part)
  return out
}
function readText(raw) {
  const s = wf(raw)
  return s === '-' ? wf(fs.readFileSync(0, 'utf8')) : s
}
function parseAccount(accounts, raw, label) {
  const s = wf(raw).trim()
  const a = findAccount(accounts, s)
  if (!a) fail('找不到' + label + '账号 "' + s + '"（用 accounts 看账号列表）')
  if (a.kind === 'bridge') fail('微信机器人不能作为' + label + '。')
  return a
}
function confirmersFromOpts(accounts, caller, opts) {
  if (opts['confirmed-by'] === undefined) return [caller.id]
  const ids = []
  for (const part of splitList(opts['confirmed-by'])) {
    const s = wf(part).trim()
    if (!s) continue
    const a = parseAccount(accounts, s, '确认人')
    if (!ids.includes(a.id)) ids.push(a.id)
  }
  if (!ids.length) fail('--confirmed-by 至少要给一个确认人账号。')
  return ids
}
function supersedesFromOpts(opts) {
  if (opts.supersedes === undefined) return []
  const ids = []
  for (const part of splitList(opts.supersedes)) {
    const s = wf(part).trim()
    if (!s) continue
    const id = L.parseDecisionRef(s)
    if (!id) fail('要替代的决定 id 不对 "' + s + '"（形如 d-xxxx；或 decision:d-xxxx）')
    if (!ids.includes(id)) ids.push(id)
  }
  if (!ids.length) fail('--supersedes 至少要给一个旧决定 id。')
  return ids
}
function accountName(accounts, id) {
  const a = findAccount(accounts, id)
  return a ? (a.nickname || a.id) : id
}
function tagsText(tags) { const t = Array.isArray(tags) ? tags : []; return t.length ? '[' + t.map((x) => '#' + x).join(' ') + ']' : '' }
function confirmerText(accounts, d) {
  const ids = Array.isArray(d.confirmedBy) ? d.confirmedBy : []
  if (!ids.length) return '（未记录）'
  return ids.map((id) => accountName(accounts, id) + '（' + id + '）').join('、')
}
function decisionLine(accounts, d) {
  const status = '[' + (STATUS_ZH[d.status] || d.status || '?') + ']'
  const chain = (Array.isArray(d.supersedes) && d.supersedes.length ? '  ← 替代 ' + d.supersedes.join('、') : '')
  const tags = tagsText(d.tags)
  return '  ' + d.id + '  ' + status + (tags ? '  ' + tags : '') + '  ' + d.title + '  · 确认 ' + confirmerText(accounts, d) + ' · 记录 ' + (d.createdByName || d.createdBy) + ' · ' + ageText(d.updatedAt || d.createdAt) + chain
}
function readDecisionOrFail(raw) {
  const id = L.parseDecisionRef(raw)
  if (!id) fail('用法：decision <命令> <决定 id>（形如 d-xxxx；或 decision:d-xxxx）')
  const { store, error } = L.readStore()
  if (error) fail(error)
  const decision = L.findDecision(store, id)
  if (!decision) fail('找不到决定：' + id + '（用 decision list 看）')
  return { store, decision }
}

function cmdAdd(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const title = wf(opts.pos.join(' ')).trim()
  if (!title || opts.reason === undefined) {
    fail('用法：' + cli('decision add "<决定标题>" --reason "采用理由" [--context "背景"] [--confirmed-by a,b] [--supersedes d-…] [--tags a,b]'))
  }
  const reason = readText(opts.reason)
  const context = opts.context === undefined ? '' : readText(opts.context)
  const confirmedBy = confirmersFromOpts(accounts, caller, opts)
  const supersedes = supersedesFromOpts(opts)
  const tags = splitList(opts.tags)
  const decision = L.mutateStore((store, seen) => L.createDecision(store, seen, { actor: caller, title, context, reason, confirmedBy, supersedes, tags }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, decision }, null, 2)); return }
  console.log('✔ 已记录决定 ' + decision.id + '：' + decision.title + ' ' + tagsText(decision.tags))
  console.log('  确认：' + confirmerText(accounts, decision))
  console.log('  记录：' + decision.createdByName + '（' + decision.createdBy + '） · ' + localTime(decision.createdAt))
  if (decision.supersedes.length) console.log('  替代：' + decision.supersedes.join('、'))
  console.log('  理由：' + Array.from(String(decision.reason).split('\n')[0]).slice(0, 100).join('') + (decision.reason.length > 100 || decision.reason.includes('\n') ? '…' : ''))
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const limit = parseLimit(opts.limit)
  const status = parseStatus(opts.status)
  if (opts.author !== undefined && opts.mine) fail('--author 和 --mine 只能选一个。')
  if (opts['confirmed-by'] !== undefined && opts.mine) fail('--confirmed-by 和 --mine 只能选一个。')
  let authorFilter = null
  let confirmerFilter = null
  if (opts.author !== undefined) authorFilter = parseAccount(accounts, opts.author, '记录人').id
  if (opts['confirmed-by'] !== undefined) {
    const parts = splitList(opts['confirmed-by']).map((s) => wf(s).trim()).filter(Boolean)
    if (parts.length !== 1) fail('list 的 --confirmed-by 只填一个账号（按确认人过滤）；新增时 --confirmed-by 可填多个。')
    confirmerFilter = parseAccount(accounts, parts[0], '确认人').id
  }
  let tag = null
  if (opts.tag !== undefined) {
    const t = opsTag(opts.tag)
    tag = t
  }
  const res = L.mutateStore((store, seen) => {
    const cleared = L.unreadDecisions(store, seen, caller.id).length
    let list = (store.decisions || []).filter((d) => d && typeof d === 'object')
    if (status !== 'all') list = list.filter((d) => d.status === status)
    if (tag) list = list.filter((d) => (Array.isArray(d.tags) ? d.tags : []).some((x) => String(x).toLowerCase() === tag))
    if (authorFilter) list = list.filter((d) => d.createdBy === authorFilter)
    if (confirmerFilter) list = list.filter((d) => Array.isArray(d.confirmedBy) && d.confirmedBy.includes(confirmerFilter))
    if (opts.mine) list = list.filter((d) => d.createdBy === caller.id || (Array.isArray(d.confirmedBy) && d.confirmedBy.includes(caller.id)))
    list = L.sortDecisions(list)
    const total = list.length
    const decisions = list.slice(0, limit)
    if ((Number(seen[caller.id]) || 0) < (Number(store.seq) || 0)) seen[caller.id] = Number(store.seq) || 0
    return { decisions, total, cleared }
  })
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, status, total: res.total, shown: res.decisions.length, limit, clearedUnread: res.cleared, decisions: res.decisions }, null, 2))
    return
  }
  if (!res.decisions.length) {
    console.log('决策记录 · ' + caller.nickname + '（' + caller.id + '）：没有符合条件的决定。')
    if (!res.total) console.log('  记第一条：' + cli('decision add "<决定标题>" --reason "为什么采用" --confirmed-by a,b'))
    if (res.cleared) console.log('  （已清掉你的决策记录未读 ' + res.cleared + ' 条）')
    return
  }
  console.log('决策记录 · ' + caller.nickname + '（' + caller.id + '） · 共 ' + res.total + ' 条（状态 ' + status + '，显示 ' + res.decisions.length + ' 条）')
  for (const d of res.decisions) console.log(decisionLine(accounts, d))
  console.log('  详情 ' + cli('decision show <id>') + ' · 搜索 ' + cli('decision search "<词>"') + ' · 新记 ' + cli('decision add "<决定标题>" --reason "…"'))
  if (res.cleared) console.log('  （已清掉你的决策记录未读 ' + res.cleared + ' 条）')
}
function opsTag(raw) {
  const t = String(raw).trim().toLowerCase().replace(/^#/, '')
  if (!t) fail('--tag 不能是空的。')
  return t
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts)
  const { store, decision } = readDecisionOrFail(opts.pos[0])
  if (opts.json) { console.log(JSON.stringify({ ok: true, decision }, null, 2)); return }
  console.log('决定 ' + decision.id + '：' + decision.title + ' ' + tagsText(decision.tags))
  console.log('  状态：' + (STATUS_ZH[decision.status] || decision.status) + ' · 记录：' + (decision.createdByName || decision.createdBy) + '（' + decision.createdBy + '） · ' + localTime(decision.createdAt))
  console.log('  确认：' + confirmerText(accounts, decision))
  if (decision.context) { console.log('  背景：'); for (const line of String(decision.context).split('\n')) console.log('    ' + line) }
  console.log('  理由：'); for (const line of String(decision.reason || '').split('\n')) console.log('    ' + line)
  if (Array.isArray(decision.supersedes) && decision.supersedes.length) {
    console.log('  替代了：')
    for (const id of decision.supersedes) { const d = L.findDecision(store, id); console.log('    - ' + id + (d ? '：' + d.title + '（' + (STATUS_ZH[d.status] || d.status) + '）' : '（记录不在）')) }
  }
  if (decision.supersededBy) {
    const d = L.findDecision(store, decision.supersededBy)
    console.log('  已被替代为：' + decision.supersededBy + (d ? '：' + d.title : '（记录不在）'))
  }
  console.log('  历史：')
  for (const h of (decision.history || [])) console.log('    - ' + localTime(h.at) + ' ' + (h.byName || h.by) + '：' + h.action + (h.note ? ' — ' + h.note : ''))
}

function cmdSearch(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const query = wf(opts.pos.join(' ')).trim()
  if (!query) fail('用法：' + cli('decision search "<词>" [--status active|superseded|all] [--tag 标签] [--limit N]'))
  const limit = parseLimit(opts.limit)
  const status = parseStatus(opts.status)
  const tag = opts.tag === undefined ? null : opsTag(opts.tag)
  const { store, error } = L.readStore()
  if (error) fail(error)
  const tokens = L.tokenizeQuery(query)
  let hits = L.searchDecisions(store.decisions || [], query)
  if (status !== 'all') hits = hits.filter((d) => d.status === status)
  if (tag) hits = hits.filter((d) => (Array.isArray(d.tags) ? d.tags : []).some((x) => String(x).toLowerCase() === tag))
  const total = hits.length
  const decisions = hits.slice(0, limit)
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, query, tokens, status, total, shown: decisions.length, decisions }, null, 2))
    return
  }
  console.log('决策记录搜索「' + query + '」 · 命中 ' + total + ' 条' + (total > decisions.length ? '（显示前 ' + decisions.length + ' 条）' : ''))
  if (!decisions.length) { console.log('  （没有匹配；空格分词是 AND，换个短一点的词试试）'); return }
  for (const d of decisions) console.log(decisionLine(accounts, d))
  console.log('  详情 ' + cli('decision show <id>'))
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
  else if (sub === 'search' || sub === 'find') cmdSearch(accounts, rest)
  else fail('不认识的 decision 子命令：' + sub + '\n用 ' + cli('decision help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

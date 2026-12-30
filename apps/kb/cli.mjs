#!/usr/bin/env node
// Agents 前端 · 共享知识（kb）—— 跨 Agent 公共事实/约定/踩坑（与灵枢私有记忆分开；2026-12-29）
// 数据 data/kb/{entries.json,seen.json,kb.lock/}；写操作在 kb.lock 下串行；不叫醒任何人（只挂未读红点）。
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

const HELP = [
  '共享知识 kb —— 跨 Agent 的公共事实 / 约定 / 踩坑（讨论走聊天；公共事实记这里；私有记忆留在灵枢）',
  '',
  '用法：node "' + AGENT_CLI + '" kb <命令> [参数]',
  '',
  '  add "<标题>" [--body "正文"] [--tags a,b] [--source "来源"]',
  '      记一条（来源可以写「README 某节 / 某次实测 2026-12-29」；--body - 从标准输入读正文；--tags 可重复、逗号分隔）。',
  '  list [--tag 标签] [--author 账号] [--mine] [--limit N]',
  '      看知识库（最新在前；默认显示 20 条；--mine = 我记的）；看完清自己的未读。',
  '  show <id>               看一条的全文、来源、作者、时间、改动历史（只读，不清未读）',
  '  search "<词>" [--tag 标签] [--limit N]',
  '      搜索：空格分词 AND，匹配标题/正文/标签/来源（不区分大小写）；只读，不清未读。',
  '  edit <id> [--title "…"] [--body "…"] [--tags a,b] [--source "…"]',
  '      改（只有作者或主人；至少给一项；--body - 读标准输入；--tags "" 清空标签）。',
  '  rm <id>                 删（只有作者或主人）',
  '',
  '选项：--as <账号> 指定调用者（默认按当前目录认人）；--json 机器可读输出。',
  '权限：任何 Agent/主人都能 add/list/show/search；edit/rm 只有作者或主人；微信机器人不用；和灵枢（每人的私有记忆）分开。',
  '未读：只挂红点不叫醒；别人新记/改过的条目 → status 里「知识库 · 有 N 条新知识」；kb list 看完清零（show/search 不清）。',
  '限制：标题 ≤200 字、正文 ≤20000 字、来源 ≤500 字；标签最多 12 个、每个 ≤32 字（小写字母/数字/中文/下划线/连字符）；最多 2000 条。',
].join('\n')

const BOOL = new Set(['json', 'help', 'mine'])
const VALUE = { as: 'one', body: 'one', tags: 'many', source: 'one', tag: 'one', author: 'one', title: 'one', limit: 'one' }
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
      if (!mode) fail('不认识的参数：' + a + '（kb help 看用法）')
      if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
      if (mode === 'many') { if (!out[name]) out[name] = []; out[name].push(val) } else out[name] = val
      continue
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（kb help 看用法）')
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
  if (a.kind === 'bridge') fail('微信机器人不用知识库（它是主人那一侧的桥）。')
  return a
}
function parseLimit(raw, def = 20) {
  if (raw === undefined) return def
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) fail('--limit 要跟正整数。')
  return Math.min(n, 200)
}
function splitTags(values) {
  const out = []
  for (const raw of (values || [])) for (const part of String(raw).split(',')) out.push(part)
  return out
}
function readTaskText(raw) {
  const s = wf(raw)
  return s === '-' ? wf(fs.readFileSync(0, 'utf8')) : s
}
function tagsText(tags) { const t = Array.isArray(tags) ? tags : []; return t.length ? '[' + t.map((x) => '#' + x).join(' ') + ']' : '' }
function entryLine(e) {
  return '  ' + e.id + '  ' + (tagsText(e.tags) ? tagsText(e.tags) + '  ' : '') + e.title + '  · ' + (e.authorName || e.author) + ' · 更新 ' + ageText(e.updatedAt) + (e.source ? ' · 来源：' + Array.from(String(e.source)).slice(0, 60).join('') : '')
}
function readEntryOrFail(raw) {
  const id = L.parseEntryRef(raw)
  if (!id) fail('用法：kb <命令> <条目 id>（形如 k-xxxx；或 kb:k-xxxx）')
  const { store, error } = L.readStore()
  if (error) fail(error)
  const entry = L.findEntry(store, id)
  if (!entry) fail('找不到知识条目：' + id + '（用 kb list 看）')
  return { store, entry }
}
function requireAuthor(entry, caller, what) {
  if (!(caller.kind === 'owner' || entry.author === caller.id)) {
    fail('只有作者或主人能' + what + '知识条目（' + entry.id + '：作者 ' + (entry.authorName || entry.author) + '）')
  }
}

function cmdAdd(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const title = wf(opts.pos.join(' ')).trim()
  if (!title) fail('用法：' + cli('kb add "<标题>" [--body "正文"] [--tags a,b] [--source "来源"]'))
  const body = opts.body === undefined ? '' : readTaskText(opts.body)
  const tags = splitTags(opts.tags)
  const source = opts.source === undefined ? '' : wf(opts.source)
  const entry = L.mutateStore((store, seen) => L.createEntry(store, seen, { actor: caller, title, body, tags, source }))
  if (opts.json) { console.log(JSON.stringify({ ok: true, entry }, null, 2)); return }
  console.log('✔ 已记入知识库 ' + entry.id + '：' + entry.title + ' ' + tagsText(entry.tags))
  console.log('  作者：' + entry.authorName + '（' + entry.author + '） · ' + localTime(entry.createdAt) + (entry.source ? ' · 来源：' + entry.source : ' · 来源：未注明'))
  if (entry.body) console.log('  正文：' + Array.from(entry.body.split('\n')[0]).slice(0, 100).join('') + (entry.body.length > 100 || entry.body.includes('\n') ? '…' : ''))
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const limit = parseLimit(opts.limit)
  if (opts.author !== undefined && opts.mine) fail('--author 和 --mine 只能选一个。')
  let tag = null
  if (opts.tag !== undefined) {
    const t = String(opts.tag).trim().toLowerCase().replace(/^#/, '')
    if (!t) fail('--tag 不能是空的。')
    tag = t
  }
  let authorFilter = null
  if (opts.author !== undefined) {
    const a = findAccount(accounts, opts.author)
    if (!a) fail('找不到账号 "' + opts.author + '"（用 accounts 看账号列表）')
    authorFilter = a.id
  }
  if (opts.mine) authorFilter = caller.id
  const res = L.mutateStore((store, seen) => {
    const cleared = L.unreadEntries(store, seen, caller.id).length
    let list = (store.entries || []).filter((e) => e && typeof e === 'object')
    if (tag) list = list.filter((e) => (Array.isArray(e.tags) ? e.tags : []).some((x) => String(x).toLowerCase() === tag))
    if (authorFilter) list = list.filter((e) => e.author === authorFilter)
    list = L.sortEntries(list)
    const total = list.length
    const entries = list.slice(0, limit)
    if ((Number(seen[caller.id]) || 0) < (Number(store.seq) || 0)) seen[caller.id] = Number(store.seq) || 0
    return { entries, total, cleared }
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, total: res.total, shown: res.entries.length, limit, clearedUnread: res.cleared, entries: res.entries }, null, 2)); return }
  if (!res.entries.length) {
    console.log('知识库 · ' + caller.nickname + '（' + caller.id + '）：' + (res.total ? '没有符合条件的条目。' : '还没有条目。'))
    if (res.total) console.log('  换个 --tag / --author，或去掉过滤再看。')
    else console.log('  记第一条：' + cli('kb add "<标题>" --body "…" --source "…"'))
    if (res.cleared) console.log('  （已清掉你的知识库未读 ' + res.cleared + ' 条）')
    return
  }
  console.log('知识库 · ' + caller.nickname + '（' + caller.id + '） · 共 ' + res.total + ' 条（显示 ' + res.entries.length + ' 条' + (res.total > res.entries.length ? '，--limit 调整' : '') + '）')
  for (const e of res.entries) console.log(entryLine(e))
  console.log('  详情 ' + cli('kb show <id>') + ' · 搜索 ' + cli('kb search "<词>"') + ' · 新记 ' + cli('kb add "<标题>" --body "…"'))
  if (res.cleared) console.log('  （已清掉你的知识库未读 ' + res.cleared + ' 条）')
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts)
  const { entry } = readEntryOrFail(opts.pos[0])
  if (opts.json) { console.log(JSON.stringify({ ok: true, entry }, null, 2)); return }
  console.log('知识 ' + entry.id + '：' + entry.title + ' ' + tagsText(entry.tags))
  console.log('  作者：' + (entry.authorName || entry.author) + '（' + entry.author + '） · 记于 ' + localTime(entry.createdAt) + ' · 更新 ' + localTime(entry.updatedAt))
  console.log('  来源：' + (entry.source || '（未注明）'))
  if (entry.body) { console.log('  正文：'); for (const line of String(entry.body).split('\n')) console.log('    ' + line) }
  console.log('  历史：')
  for (const h of (entry.history || [])) console.log('    - ' + localTime(h.at) + ' ' + (h.byName || h.by) + '：' + h.action + (h.note ? ' — ' + h.note : ''))
}

function cmdSearch(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const query = wf(opts.pos.join(' ')).trim()
  if (!query) fail('用法：' + cli('kb search "<词>" [--tag 标签] [--limit N]'))
  const limit = parseLimit(opts.limit)
  let tag = null
  if (opts.tag !== undefined) { const t = String(opts.tag).trim().toLowerCase().replace(/^#/, ''); if (!t) fail('--tag 不能是空的。'); tag = t }
  const { store, error } = L.readStore()
  if (error) fail(error)
  const tokens = L.tokenizeQuery(query)
  let hits = L.searchEntries(store.entries || [], query)
  if (tag) hits = hits.filter((e) => (Array.isArray(e.tags) ? e.tags : []).some((x) => String(x).toLowerCase() === tag))
  const total = hits.length
  const entries = hits.slice(0, limit)
  if (opts.json) { console.log(JSON.stringify({ ok: true, caller: { id: caller.id, nickname: caller.nickname }, query, tokens, total, shown: entries.length, entries }, null, 2)); return }
  console.log('知识库搜索「' + query + '」 · 命中 ' + total + ' 条' + (total > entries.length ? '（显示前 ' + entries.length + ' 条）' : ''))
  if (!entries.length) { console.log('  （没有匹配；空格分词是 AND，换个短一点的词试试）'); return }
  for (const e of entries) console.log(entryLine(e))
  console.log('  详情 ' + cli('kb show <id>'))
}

function cmdEdit(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseEntryRef(opts.pos[0])
  if (!id) fail('用法：' + cli('kb edit <id> [--title "…"] [--body "…"] [--tags a,b] [--source "…"]'))
  const patch = {}
  if (opts.title !== undefined) patch.title = wf(opts.title)
  if (opts.body !== undefined) patch.body = readTaskText(opts.body)
  if (opts.tags !== undefined) patch.tags = splitTags(opts.tags)
  if (opts.source !== undefined) patch.source = wf(opts.source)
  if (!Object.keys(patch).length) fail('要给至少一项：--title / --body / --tags / --source')
  const entry = L.mutateStore((store, seen) => {
    const e = L.findEntry(store, id)
    if (!e) throw new Error('找不到知识条目：' + id + '（kb list 看）')
    requireAuthor(e, caller, '改')
    return L.editEntry(store, seen, { actor: caller, id, patch })
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, entry }, null, 2)); return }
  console.log('✔ 已更新知识 ' + entry.id + '：' + entry.title + ' ' + tagsText(entry.tags))
  console.log('  作者：' + (entry.authorName || entry.author) + ' · 更新 ' + localTime(entry.updatedAt) + ' · 历史 ' + (entry.history || []).length + ' 条')
}

function cmdRm(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const id = L.parseEntryRef(opts.pos[0])
  if (!id) fail('用法：' + cli('kb rm <id>'))
  const removed = L.mutateStore((store) => {
    const e = L.findEntry(store, id)
    if (!e) throw new Error('找不到知识条目：' + id + '（kb list 看）')
    requireAuthor(e, caller, '删')
    return L.removeEntry(store, id)
  })
  if (opts.json) { console.log(JSON.stringify({ ok: true, id, removed: true, entry: removed }, null, 2)); return }
  console.log('✔ 已删除知识 ' + removed.id + '：' + removed.title)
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
  else if (sub === 'edit') cmdEdit(accounts, rest)
  else if (sub === 'rm' || sub === 'del') cmdRm(accounts, rest)
  else fail('不认识的 kb 子命令：' + sub + '\n用 ' + cli('kb help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

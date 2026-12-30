import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-29：kb 共享知识（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-kb-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), yu: path.join(root, 'ws-yu'), wechat: path.join(root, 'ws-wechat') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, transport: { kind: 'qwen' } },
    { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: ws.yu, transport: { kind: 'dsh' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ] }, null, 2))
  fs.mkdirSync(path.join(data, 'wechat'), { recursive: true })
  fs.writeFileSync(path.join(data, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: false, start: '23:00', end: '08:00' }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, 'kb', ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000, input: opts.input })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const runJson = (args, opts = {}) => { const r = run([...args, '--json'], opts); let j = null; try { j = JSON.parse(r.stdout) } catch { } return { ...r, json: j } }
  const status = (who) => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const kbCount = (st) => { const a = ((st && st.apps) || []).find((x) => x.app === 'kb'); return a ? Number(a.count) || 0 : 0 }
  return { root, data, ws, env, run, runJson, status, kbCount, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const runAsync = (env, args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [AGENT, 'kb', ...args], { cwd: env.ws.aheng, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { out += d })
  c.on('close', (code) => resolve({ code, out: out.trim() }))
  c.on('error', (e) => resolve({ code: -1, out: 'spawn error: ' + e.message }))
})

test('kb：add→list/show→未读→edit→rm；发现（help/guide）；kb: 前缀', () => {
  const env = makeEnv()
  try {
    const help = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(help.stdout, /kb（共享知识）/)
    const guide = spawnSync(process.execPath, [AGENT, 'guide'], { env: env.env, encoding: 'utf8' })
    assert.match(guide.stdout, /共享知识 kb/)
    const h = env.run(['help'])
    assert.equal(h.code, 0)
    assert.match(h.out, /add "<标题>"/)

    const add = env.runJson(['add', 'drop 默认 7 天过期', '--body', 'TTL 7d；过期由 drop 命令懒清理', '--tags', 'drop,TTL', '--source', 'README 文件中转站 2026-12-29', '--as', 'aheng'])
    assert.equal(add.code, 0, add.out)
    const e = add.json.entry
    assert.match(e.id, /^k-[a-z0-9]+-[a-z0-9]+$/)
    assert.equal(e.title, 'drop 默认 7 天过期')
    assert.equal(e.body, 'TTL 7d；过期由 drop 命令懒清理')
    assert.deepEqual(e.tags, ['drop', 'ttl'])
    assert.equal(e.source, 'README 文件中转站 2026-12-29')
    assert.equal(e.author, 'aheng'); assert.equal(e.authorName, '阿衡')
    assert.equal(e.history.length, 1); assert.equal(e.history[0].action, 'add')
    const id = e.id
    assert.equal(env.kbCount(env.status('aheng')), 0)
    assert.equal(env.kbCount(env.status('qwen')), 1)
    assert.equal(env.kbCount(env.status('yu')), 1)

    // qwen list：看到并清未读
    const lq = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq.code, 0, lq.out)
    assert.equal(lq.json.clearedUnread, 1)
    assert.equal(lq.json.total, 1); assert.equal(lq.json.shown, 1)
    assert.equal(lq.json.entries[0].id, id)
    assert.equal(lq.json.caller.id, 'qwen')
    assert.equal(env.kbCount(env.status('qwen')), 0)
    assert.equal(env.kbCount(env.status('yu')), 1)

    // show 只读，不清未读
    const sh = env.run(['show', id, '--as', 'yu'])
    assert.equal(sh.code, 0, sh.out)
    assert.match(sh.out, /drop 默认 7 天过期/); assert.match(sh.out, /TTL 7d/); assert.match(sh.out, /README 文件中转站/)
    assert.equal(env.kbCount(env.status('yu')), 1)
    const l = env.run(['list', '--as', 'yu'])
    assert.match(l.out, /知识库 · 蓝色大肥鱼/)
    assert.match(l.out, /已清掉你的知识库未读 1 条/)
    assert.equal(env.kbCount(env.status('yu')), 0)

    // kb: 前缀可读
    assert.equal(env.run(['show', 'kb:' + id, '--as', 'qwen']).code, 0)

    // edit：作者可以改；qwen 变未读；show 不清，list 清
    const ed = env.runJson(['edit', id, '--source', 'README 更新 2026-12-29', '--tags', '', '--as', 'aheng'])
    assert.equal(ed.code, 0, ed.out)
    assert.equal(ed.json.entry.source, 'README 更新 2026-12-29')
    assert.deepEqual(ed.json.entry.tags, [])
    assert.equal(ed.json.entry.history.length, 2)
    assert.equal(ed.json.entry.history[1].action, 'edit')
    assert.ok(Date.parse(ed.json.entry.updatedAt) >= Date.parse(ed.json.entry.createdAt))
    assert.equal(env.kbCount(env.status('qwen')), 1)
    env.run(['show', id, '--as', 'qwen'])
    assert.equal(env.kbCount(env.status('qwen')), 1)
    const lq2 = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq2.json.clearedUnread, 1)
    assert.equal(lq2.json.entries[0].source, 'README 更新 2026-12-29')

    // 再记一条 → 未读；--limit 1
    const add2 = env.runJson(['add', '第二条', '--body', 'b2', '--as', 'aheng'])
    assert.equal(add2.code, 0, add2.out)
    assert.equal(env.kbCount(env.status('qwen')), 1)
    const lim = env.runJson(['list', '--limit', '1', '--as', 'qwen'])
    assert.equal(lim.json.total, 2); assert.equal(lim.json.shown, 1); assert.equal(lim.json.clearedUnread, 1)
    assert.equal(lim.json.entries[0].id, add2.json.entry.id)

    // rm
    const rm = env.runJson(['rm', id, '--as', 'aheng'])
    assert.equal(rm.code, 0, rm.out)
    assert.equal(rm.json.removed, true)
    assert.equal(env.runJson(['list', '--as', 'aheng']).json.total, 1)
    assert.equal(env.run(['show', id, '--as', 'aheng']).code, 1)
    // 无子命令 / 未知子命令
    assert.equal(env.run([]).code, 0)
    assert.equal(env.run(['bogus']).code, 1)
  } finally { env.cleanup() }
})

test('kb：搜索（AND/中文/大小写/来源/标签过滤）、list 过滤/排序/limit', () => {
  const env = makeEnv()
  try {
    const e1 = env.runJson(['add', 'Drop 默认 7 天过期', '--body', 'TTL 7d，过期由 drop 命令懒清理', '--tags', 'drop,ttl', '--source', 'README 文件中转站 2026-12-29', '--as', 'aheng']).json.entry
    const e2 = env.runJson(['add', '环境自检 sys', '--body', '只读体检 11 项', '--tags', 'sys,体检', '--source', '实测 2026-12-29', '--as', 'qwen']).json.entry
    const e3 = env.runJson(['add', '微信机器人转发文件', '--body', 'owner-to --file 复制到工作区', '--tags', 'wechat,文件', '--source', 'docs/AGENTS.md', '--as', 'aheng']).json.entry
    assert.equal(env.kbCount(env.status('yu')), 3)
    const s1 = env.runJson(['search', 'drop', '--as', 'yu'])
    assert.equal(s1.code, 0, s1.out)
    assert.equal(s1.json.total, 1); assert.equal(s1.json.entries[0].id, e1.id)
    assert.deepEqual(s1.json.tokens, ['drop'])
    assert.equal(env.runJson(['search', 'DROP TTL', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['search', 'drop 11', '--as', 'yu']).json.total, 0)
    assert.equal(env.runJson(['search', 'sys', '--as', 'yu']).json.entries[0].id, e2.id)
    assert.equal(env.runJson(['search', 'SYS', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['search', '体检', '--as', 'yu']).json.entries[0].id, e2.id)
    assert.equal(env.runJson(['search', 'owner-to 文件', '--as', 'yu']).json.entries[0].id, e3.id)
    assert.equal(env.runJson(['search', 'README', '--as', 'yu']).json.entries[0].id, e1.id)
    // 搜索只读：不清未读；show 也不清
    assert.equal(env.kbCount(env.status('yu')), 3)
    env.run(['show', e1.id, '--as', 'yu'])
    assert.equal(env.kbCount(env.status('yu')), 3)
    // 中文/无结果
    const none = env.runJson(['search', '不存在的东西', '--as', 'yu'])
    assert.equal(none.code, 0); assert.equal(none.json.total, 0)
    // 搜索 + 标签过滤
    assert.equal(env.runJson(['search', '过期', '--tag', 'drop', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['search', 'drop', '--tag', 'sys', '--as', 'yu']).json.total, 0)
    assert.equal(env.kbCount(env.status('yu')), 3)

    // list 排序：最新在前（seq 降序）
    const all = env.runJson(['list', '--as', 'yu'])
    assert.deepEqual(all.json.entries.map((x) => x.id), [e3.id, e2.id, e1.id])
    assert.equal(all.json.clearedUnread, 3)
    assert.equal(env.kbCount(env.status('yu')), 0)
    // 标签 / 作者 / --mine 过滤
    assert.equal(env.runJson(['list', '--tag', 'drop', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['list', '--tag', '#TTL', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['list', '--tag', 'nope', '--as', 'yu']).json.total, 0)
    assert.equal(env.runJson(['list', '--author', 'qwen', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['list', '--author', '鱼', '--as', 'yu']).json.total, 0)
    assert.equal(env.runJson(['list', '--mine', '--as', 'qwen']).json.total, 1)
    assert.equal(env.runJson(['list', '--mine', '--as', 'aheng']).json.total, 2)
    assert.equal(env.run(['list', '--author', 'nobody', '--as', 'yu']).code, 1)
    assert.equal(env.run(['list', '--author', 'qwen', '--mine', '--as', 'yu']).code, 1)
    // --limit：排序后截断；非法被拒
    const lim = env.runJson(['list', '--limit', '2', '--as', 'yu'])
    assert.equal(lim.json.total, 3); assert.equal(lim.json.shown, 2)
    assert.deepEqual(lim.json.entries.map((x) => x.id), [e3.id, e2.id])
    for (const bad of ['0', '-1', 'abc', '1.5']) assert.equal(env.run(['list', '--limit', bad, '--as', 'yu']).code, 1, bad)
  } finally { env.cleanup() }
})

test('kb：权限（作者/主人/bridge）、参数校验、--body - 标准输入、cwd 认人', () => {
  const env = makeEnv()
  try {
    const e = env.runJson(['add', '权限测试条目', '--body', '原正文', '--tags', 'a', '--as', 'aheng']).json.entry
    const id = e.id
    // 非作者不能改/删
    for (const who of ['qwen', 'yu']) {
      const r1 = env.run(['edit', id, '--title', '改', '--as', who]); assert.equal(r1.code, 1); assert.match(r1.out, /只有作者或主人/)
      const r2 = env.run(['rm', id, '--as', who]); assert.equal(r2.code, 1); assert.match(r2.out, /只有作者或主人/)
    }
    // 作者改：title / tags 清空 / body 从 stdin
    const ed1 = env.runJson(['edit', id, '--title', '权限测试（改）', '--as', 'aheng'])
    assert.equal(ed1.code, 0, ed1.out); assert.equal(ed1.json.entry.title, '权限测试（改）')
    const ed2 = env.runJson(['edit', id, '--tags', '', '--as', 'aheng'])
    assert.equal(ed2.code, 0, ed2.out); assert.deepEqual(ed2.json.entry.tags, [])
    const ed3 = env.runJson(['edit', id, '--body', '-', '--as', 'aheng'], { input: '从标准输入来\n第二行\n' })
    assert.equal(ed3.code, 0, ed3.out); assert.equal(ed3.json.entry.body, '从标准输入来\n第二行')
    assert.equal(env.run(['edit', id, '--as', 'aheng']).code, 1) // 没有要给的项目
    assert.equal(env.run(['edit', id, '--title', '权限测试（改）', '--as', 'aheng']).code, 1) // 没有实际改动
    // 主人可以改任何人的、可以删
    const oe = env.runJson(['edit', id, '--source', '主人补的来源', '--as', 'owner'])
    assert.equal(oe.code, 0, oe.out); assert.equal(oe.json.entry.source, '主人补的来源')
    // 千问记自己的 → 可改可删
    const q = env.runJson(['add', '千问的条目', '--body', 'q', '--as', 'qwen']).json.entry
    assert.equal(env.runJson(['edit', q.id, '--source', '千问实测', '--as', 'qwen']).code, 0)
    assert.equal(env.runJson(['rm', q.id, '--as', 'qwen']).code, 0)
    // 主人可以 add / list / show / rm
    const own = env.runJson(['add', '主人的条目', '--tags', 'owner', '--as', 'owner'])
    assert.equal(own.code, 0, own.out)
    assert.equal(env.runJson(['rm', id, '--as', 'owner']).code, 0)
    assert.equal(env.runJson(['rm', own.json.entry.id, '--as', 'owner']).code, 0)
    // bridge / 未知账号
    for (const args of [['list'], ['add', 'x'], ['show', id], ['search', 'x']]) {
      const r = env.run([...args, '--as', 'wechat'])
      assert.equal(r.code, 1, 'wechat ' + args[0]); assert.match(r.out, /微信机器人不用/)
    }
    assert.equal(env.run(['list', '--as', 'nobody']).code, 1)
    // cwd 认人
    assert.equal(env.run(['list'], { cwd: env.ws.qwen }).code, 0)
    const noWho = env.run(['list'], { cwd: env.root })
    assert.equal(noWho.code, 1); assert.match(noWho.out, /认不出你是谁/)
    // 参数校验
    assert.equal(env.run(['add', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', '   ', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x'.repeat(201), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--body', 'b'.repeat(20001), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--source', 's'.repeat(501), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--tags', Array.from({ length: 13 }, (_, i) => 't' + i).join(','), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--tags', 't'.repeat(33), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--tags', 'a b', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--bogus', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['show', 'not-an-id', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['show', 'k-zzzz-0000', '--as', 'aheng']).code, 1)
    // 失败不写数据
    assert.equal(env.runJson(['list', '--as', 'aheng']).json.total, 0)
  } finally { env.cleanup() }
})

test('kb：并发 add 全部成功且 id 不撞；坏数据不崩；上限 2000 条', async () => {
  const env = makeEnv()
  try {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => runAsync(env, ['add', '并发 ' + i, '--body', 'b' + i, '--as', i % 2 ? 'qwen' : 'yu'])))
    for (const r of results) assert.equal(r.code, 0, r.out)
    const store = JSON.parse(fs.readFileSync(path.join(env.data, 'kb', 'entries.json'), 'utf8'))
    assert.equal(store.entries.length, 6)
    assert.equal(new Set(store.entries.map((e) => e.id)).size, 6)
    assert.equal(new Set(store.entries.map((e) => e.seq)).size, 6)
    assert.equal(fs.existsSync(path.join(env.data, 'kb', 'kb.lock', 'owner')), false)

    const storePath = path.join(env.data, 'kb', 'entries.json')
    fs.writeFileSync(storePath, '{ broken')
    const st = env.status('aheng')
    assert.ok(st, 'status should still output json')
    assert.equal(env.kbCount(st), 1)
    const lb = env.run(['list', '--as', 'aheng'])
    assert.equal(lb.code, 1); assert.match(lb.out, /JSON|格式|读不了/)
    assert.equal(env.run(['search', '并发', '--as', 'aheng']).code, 1)

    // 坏 seen 当作没看过
    fs.writeFileSync(path.join(env.data, 'kb', 'seen.json'), '{oops')
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, seq: 2, entries: [
      { id: 'k-aaa-1111', seq: 1, title: 'A 写的', body: '', tags: [], source: '', author: 'aheng', authorName: '阿衡', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [] },
      { id: 'k-bbb-2222', seq: 2, title: '千问写的', body: '', tags: [], source: '', author: 'qwen', authorName: '千问', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [] },
    ] }))
    assert.equal(env.kbCount(env.status('qwen')), 1) // 只算别人写的
    assert.equal(env.kbCount(env.status('aheng')), 1)
    assert.equal(env.kbCount(env.status('yu')), 2)

    // 上限 2000 条：写满后 add 被拒
    const many = []
    for (let i = 0; i < 2000; i++) many.push({ id: 'k-f' + i.toString(36) + '-0000', seq: i + 1, title: 't' + i, body: '', tags: [], source: '', author: 'aheng', authorName: '阿衡', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [] })
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, seq: 2000, entries: many }))
    const full = env.run(['add', '第 2001 条', '--as', 'qwen'])
    assert.equal(full.code, 1); assert.match(full.out, /知识库满了/)
    // 恢复空库
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, seq: 0, entries: [] }))
    assert.equal(env.kbCount(env.status('qwen')), 0)
  } finally { env.cleanup() }
})

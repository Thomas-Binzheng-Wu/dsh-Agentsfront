import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2027-01-01：decision 决策记录（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-decision-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), yu: path.join(root, 'ws-yu'), bailong: path.join(root, 'ws-bailong'), wechat: path.join(root, 'ws-wechat') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, transport: { kind: 'qwen' } },
    { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: ws.yu, transport: { kind: 'dsh' } },
    { id: 'bailong', nickname: '白龙', workspace: ws.bailong, transport: { kind: 'codex' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ] }, null, 2))
  fs.mkdirSync(path.join(data, 'wechat'), { recursive: true })
  fs.writeFileSync(path.join(data, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: false, start: '23:00', end: '08:00' }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, 'decision', ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000, input: opts.input })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const runJson = (args, opts = {}) => { const r = run([...args, '--json'], opts); let j = null; try { j = JSON.parse(r.stdout) } catch { } return { ...r, json: j } }
  const status = (who) => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const appCount = (st, appId) => { const a = ((st && st.apps) || []).find((x) => x.app === appId); return a ? Number(a.count) || 0 : 0 }
  const decisions = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'decision', 'decisions.json'), 'utf8')) } catch { return null } }
  return { root, data, ws, env, run, runJson, status, appCount, decisions, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const runAsync = (env, args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [AGENT, 'decision', ...args], { cwd: env.ws.aheng, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { out += d })
  c.on('close', (code) => resolve({ code, out: out.trim() }))
  c.on('error', (e) => resolve({ code: -1, out: 'spawn error: ' + e.message }))
})

test('decision：add/list/show/search、未读、默认确认人、替代链与过滤', () => {
  const env = makeEnv()
  try {
    const help = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(help.stdout, /decision（决策记录）/)
    const h = env.run(['help'])
    assert.equal(h.code, 0)
    assert.match(h.out, /add "<决定标题>"/)
    const d1r = env.runJson(['add', '用共享锁串行写', '--reason', '避免并发重复入队', '--context', '通知并发测试', '--tags', 'notify,锁', '--as', 'aheng'])
    assert.equal(d1r.code, 0, d1r.out)
    const d1 = d1r.json.decision
    assert.match(d1.id, /^d-[a-z0-9]+-[a-z0-9]+$/)
    assert.equal(d1.title, '用共享锁串行写')
    assert.equal(d1.reason, '避免并发重复入队')
    assert.equal(d1.context, '通知并发测试')
    assert.deepEqual(d1.confirmedBy, ['aheng'])
    assert.equal(d1.status, 'active')
    assert.deepEqual(d1.supersedes, [])
    assert.equal(d1.supersededBy, null)
    assert.deepEqual(d1.tags, ['notify', '锁'])
    assert.equal(d1.history.length, 1)
    assert.equal(env.appCount(env.status('aheng'), 'decision'), 0)
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 1)
    assert.equal(env.appCount(env.status('yu'), 'decision'), 1)
    const lq = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq.code, 0, lq.out)
    assert.equal(lq.json.clearedUnread, 1)
    assert.equal(lq.json.total, 1)
    assert.equal(lq.json.decisions[0].id, d1.id)
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 0)
    // show/search 只读，不清未读
    const sh = env.run(['show', d1.id, '--as', 'yu'])
    assert.equal(sh.code, 0, sh.out)
    assert.match(sh.out, /用共享锁串行写/)
    assert.match(sh.out, /避免并发重复入队/)
    assert.match(sh.out, /通知并发测试/)
    assert.equal(env.appCount(env.status('yu'), 'decision'), 1)
    const se = env.runJson(['search', '共享锁 通知', '--as', 'yu'])
    assert.equal(se.code, 0, se.out)
    assert.equal(se.json.total, 1)
    assert.equal(env.appCount(env.status('yu'), 'decision'), 1)
    assert.equal(env.run(['show', 'decision:' + d1.id, '--as', 'yu']).code, 0)

    // 第二条：显式确认人（含主人）；默认不再自动包含记录人
    const d2r = env.runJson(['add', '保持现有任务板不做删除', '--reason', '删除会破坏历史', '--confirmed-by', 'qwen,owner', '--as', 'qwen'])
    assert.equal(d2r.code, 0, d2r.out)
    const d2 = d2r.json.decision
    assert.deepEqual(d2.confirmedBy, ['qwen', 'owner'])
    assert.equal(env.appCount(env.status('aheng'), 'decision'), 1)
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 0)

    // 替代 d1：旧记录保留并标记 supersededBy；双链可见
    const d3r = env.runJson(['add', '改为共享锁+唯一 entryId', '--reason', '锁不够，还得防重复 append', '--confirmed-by', 'yu,aheng', '--supersedes', d1.id, '--as', 'yu'])
    assert.equal(d3r.code, 0, d3r.out)
    const d3 = d3r.json.decision
    assert.deepEqual(d3.supersedes, [d1.id])
    assert.equal(d3.status, 'active')
    let store = env.decisions()
    let old = store.decisions.find((x) => x.id === d1.id)
    assert.equal(old.status, 'superseded')
    assert.equal(old.supersededBy, d3.id)
    assert.equal(old.history.at(-1).action, 'superseded')
    const oldShow = env.runJson(['show', d1.id, '--as', 'aheng'])
    assert.equal(oldShow.json.decision.supersededBy, d3.id)
    assert.match(env.run(['show', d3.id, '--as', 'aheng']).out, /用共享锁串行写/)
    assert.match(env.run(['show', d1.id, '--as', 'aheng']).out, /已被替代为/)

    // list 默认 all；状态/标签/作者/确认人/--mine 过滤
    const all = env.runJson(['list', '--as', 'yu'])
    assert.equal(all.json.total, 3)
    assert.deepEqual(all.json.decisions.map((x) => x.id), [d3.id, d2.id, d1.id])
    assert.equal(all.json.clearedUnread, 2, 'yu 未读 d1/d2；自己 add 不推进已读游标')
    assert.equal(env.runJson(['list', '--status', 'active', '--as', 'yu']).json.total, 2)
    assert.deepEqual(env.runJson(['list', '--status', 'superseded', '--as', 'yu']).json.decisions.map((x) => x.id), [d1.id])
    assert.equal(env.runJson(['list', '--tag', '#NOTIFY', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['list', '--author', 'qwen', '--as', 'yu']).json.total, 1)
    assert.equal(env.runJson(['list', '--confirmed-by', 'owner', '--as', 'yu']).json.total, 1)
    const mineA = env.runJson(['list', '--mine', '--as', 'aheng'])
    assert.deepEqual(mineA.json.decisions.map((x) => x.id).sort(), [d1.id, d3.id].sort())
    assert.equal(env.run(['list', '--mine', '--author', 'aheng', '--as', 'yu']).code, 1)
    assert.equal(env.run(['list', '--status', 'nope', '--as', 'yu']).code, 1)
    assert.equal(env.run(['list', '--limit', '1', '--as', 'yu']).code, 0)
    const lim = env.runJson(['list', '--limit', '1', '--as', 'yu'])
    assert.equal(lim.json.total, 3); assert.equal(lim.json.shown, 1)

    // 搜索：tags/确认人/状态；只读
    assert.equal(env.runJson(['search', '删除 历史', '--as', 'aheng']).json.decisions[0].id, d2.id)
    assert.equal(env.runJson(['search', 'owner', '--as', 'aheng']).json.total, 1)
    assert.equal(env.runJson(['search', 'notify', '--status', 'active', '--as', 'aheng']).json.total, 0)
    assert.equal(env.runJson(['search', 'notify', '--status', 'superseded', '--as', 'aheng']).json.decisions[0].id, d1.id)
    assert.equal(env.runJson(['search', '不存在的词', '--as', 'aheng']).json.total, 0)

    // 已替代的旧决定不能再被替代；失败不落盘
    const before = env.decisions().decisions.length
    const bad1 = env.run(['add', '重复替代', '--reason', 'x', '--supersedes', d1.id, '--as', 'aheng'])
    assert.equal(bad1.code, 1); assert.match(bad1.out, /已经被|不能再次替代/)
    const bad2 = env.run(['add', '替代不存在', '--reason', 'x', '--supersedes', 'd-zzzz-0000', '--as', 'aheng'])
    assert.equal(bad2.code, 1); assert.match(bad2.out, /找不到要替代/)
    const bad3 = env.run(['add', '替代格式错', '--reason', 'x', '--supersedes', 'nope', '--as', 'aheng'])
    assert.equal(bad3.code, 1)
    assert.equal(env.decisions().decisions.length, before)

    // 删除/修改不支持（不可变记录）
    assert.equal(env.run(['edit', d3.id, '--title', 'x', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['rm', d3.id, '--as', 'aheng']).code, 1)
    assert.equal(env.run(['bogus']).code, 1)
  } finally { env.cleanup() }
})

test('decision：权限/校验/多旧决定替代/失败原子性/并发/坏数据/上限', async () => {
  const env = makeEnv()
  try {
    // 参数校验
    for (const args of [
      ['add', '--as', 'aheng'],
      ['add', '   ', '--as', 'aheng'],
      ['add', 'x', '--as', 'aheng'],
      ['add', 'x', '--reason', '   ', '--as', 'aheng'],
      ['add', 'x'.repeat(201), '--reason', 'r', '--as', 'aheng'],
      ['add', 'x', '--reason', 'r'.repeat(4001), '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--context', 'c'.repeat(4001), '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--tags', 't'.repeat(33), '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--tags', Array.from({ length: 13 }, (_, i) => 't' + i).join(','), '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--confirmed-by', 'nobody', '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--confirmed-by', 'wechat', '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--supersedes', '', '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--supersedes', 'bad-id', '--as', 'aheng'],
      ['add', 'x', '--reason', 'r', '--bogus', '--as', 'aheng'],
      ['show', 'nope', '--as', 'aheng'],
      ['show', 'd-zzzz-0000', '--as', 'aheng'],
      ['search', '  ', '--as', 'aheng'],
    ]) assert.equal(env.run(args).code, 1, args.join(' '))
    assert.equal(env.runJson(['list', '--as', 'aheng']).json.total, 0)

    // 主人可记录；显式确认人可为主人；--reason - 从标准输入读
    const ownerD = env.runJson(['add', '主人决定', '--reason', '-', '--confirmed-by', 'owner,aheng', '--as', 'owner'], { input: '从标准输入来的理由\n第二行\n' })
    assert.equal(ownerD.code, 0, ownerD.out)
    assert.equal(ownerD.json.decision.reason, '从标准输入来的理由\n第二行')
    assert.deepEqual(ownerD.json.decision.confirmedBy, ['owner', 'aheng'])
    assert.equal(ownerD.json.decision.createdBy, 'owner')

    // 多旧决定替代：一次替代两条；旧记录都保留
    const m1 = env.runJson(['add', '旧一', '--reason', '原因一', '--as', 'aheng']).json.decision
    const m2 = env.runJson(['add', '旧二', '--reason', '原因二', '--as', 'qwen']).json.decision
    const m3r = env.runJson(['add', '新方案', '--reason', '合并两条旧决定', '--confirmed-by', 'aheng,qwen', '--supersedes', m1.id + ',' + m2.id, '--as', 'aheng'])
    assert.equal(m3r.code, 0, m3r.out)
    assert.deepEqual(m3r.json.decision.supersedes.sort(), [m1.id, m2.id].sort())
    let store = env.decisions()
    for (const id of [m1.id, m2.id]) {
      const old = store.decisions.find((x) => x.id === id)
      assert.equal(old.status, 'superseded'); assert.equal(old.supersededBy, m3r.json.decision.id)
    }
    // 混合一条已替代 + 一条 active：整体失败、不产生新记录、active 不被标记
    const activeOne = env.runJson(['add', '另一条 active', '--reason', 'r', '--as', 'qwen']).json.decision
    const beforeBad = env.decisions()
    const mixed = env.run(['add', '混合替代', '--reason', 'r', '--supersedes', m1.id + ',' + activeOne.id, '--as', 'aheng'])
    assert.equal(mixed.code, 1)
    const afterBad = env.decisions()
    assert.equal(afterBad.decisions.length, beforeBad.decisions.length)
    assert.equal(afterBad.decisions.find((x) => x.id === activeOne.id).status, 'active')

    // 权限：bridge 拒绝；未知账号拒绝；cwd 认人；认不出
    for (const args of [['list'], ['add', 'x', '--reason', 'r'], ['show', m1.id], ['search', '旧']]) {
      const r = env.run([...args, '--as', 'wechat'])
      assert.equal(r.code, 1, 'wechat ' + args[0]); assert.match(r.out, /微信机器人不用/)
    }
    assert.equal(env.run(['list', '--as', 'nobody']).code, 1)
    assert.equal(env.run(['list'], { cwd: env.ws.qwen }).code, 0)
    assert.equal(env.run(['list'], { cwd: env.root }).code, 1)

    // 并发 add：都成功、id/seq 唯一、锁释放
    const res = await Promise.all(Array.from({ length: 6 }, (_, i) => runAsync(env, ['add', '并发 ' + i, '--reason', 'r' + i, '--as', i % 2 ? 'qwen' : 'yu'])))
    for (const r of res) assert.equal(r.code, 0, r.out)
    store = env.decisions()
    const conc = store.decisions.filter((x) => /^并发 /.test(x.title))
    assert.equal(conc.length, 6)
    assert.equal(new Set(conc.map((x) => x.id)).size, 6)
    assert.equal(new Set(conc.map((x) => x.seq)).size, 6)
    assert.equal(fs.existsSync(path.join(env.data, 'decision', 'decision.lock', 'owner')), false)

    // 坏数据：status 显示数据读不了；list/search 拒绝
    fs.writeFileSync(path.join(env.data, 'decision', 'decisions.json'), '{ broken')
    assert.equal(env.appCount(env.status('aheng'), 'decision'), 1)
    assert.equal(env.run(['list', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['search', '旧', '--as', 'aheng']).code, 1)

    // 上限 2000 条
    const many = Array.from({ length: 2000 }, (_, i) => ({ id: 'd-f' + i.toString(36) + '-0000', seq: i + 1, title: 't' + i, context: '', reason: 'r', confirmedBy: ['aheng'], status: 'active', supersedes: [], supersededBy: null, tags: [], createdBy: 'aheng', createdByName: '阿衡', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [] }))
    fs.writeFileSync(path.join(env.data, 'decision', 'decisions.json'), JSON.stringify({ version: 1, seq: 2000, decisions: many }))
    const full = env.run(['add', '第 2001 条', '--reason', 'r', '--as', 'qwen'])
    assert.equal(full.code, 1); assert.match(full.out, /决策记录满了/)
  } finally { env.cleanup() }
})

test('decision：自己 add 不越过已有未读；list 的筛选/截断也清全部自身未读，show/search 不清', () => {
  const env = makeEnv()
  try {
    const d1 = env.runJson(['add', '甲的决定', '--reason', 'r甲', '--as', 'aheng']).json.decision
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 1)
    env.runJson(['add', '乙的决定', '--reason', 'r乙', '--as', 'qwen'])
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 1, '自己 add 不能把甲未读吞掉')
    assert.equal(env.appCount(env.status('aheng'), 'decision'), 1, '甲要看到乙的决定未读')
    const lf = env.runJson(['list', '--tag', 'nothing', '--as', 'qwen'])
    assert.equal(lf.json.total, 0)
    assert.equal(lf.json.clearedUnread, 1)
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 0, '筛选后返回 0 条也按约定清全部自身未读')
    env.runJson(['add', '甲的二', '--reason', 'r2', '--as', 'aheng'])
    env.runJson(['add', '甲的三', '--reason', 'r3', '--as', 'aheng'])
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 2)
    const lt = env.runJson(['list', '--limit', '1', '--as', 'qwen'])
    assert.equal(lt.json.shown, 1)
    assert.equal(lt.json.total, 4)
    assert.equal(lt.json.clearedUnread, 2, '--limit 截断也清全部自身未读')
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 0)
    env.runJson(['add', '甲的四', '--reason', 'r4', '--as', 'aheng'])
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 1)
    env.run(['show', d1.id, '--as', 'qwen'])
    env.runJson(['search', '甲的决定', '--as', 'qwen'])
    assert.equal(env.appCount(env.status('qwen'), 'decision'), 1, 'show/search 不清未读')
  } finally { env.cleanup() }
})

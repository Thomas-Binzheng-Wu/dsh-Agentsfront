import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-29：task 任务板（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-task-'))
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
    const r = spawnSync(process.execPath, [AGENT, 'task', ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const runJson = (args, opts = {}) => {
    const r = run([...args, '--json'], opts)
    let j = null
    try { j = JSON.parse(r.stdout) } catch { }
    return { ...r, json: j }
  }
  const status = (who) => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const taskCount = (st) => { const a = ((st && st.apps) || []).find((x) => x.app === 'task'); return a ? Number(a.count) || 0 : 0 }
  return { root, data, ws, env, run, runJson, status, taskCount, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const runAsync = (env, args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [AGENT, 'task', ...args], { cwd: env.ws.aheng, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', (d) => { out += d })
  c.stderr.on('data', (d) => { out += d })
  c.on('close', (code) => resolve({ code, out: out.trim() }))
  c.on('error', (e) => resolve({ code: -1, out: 'spawn error: ' + e.message }))
})

test('task：基本流 add→claim→blocked→done→reopen→rm；未读只给相关人；list 清零', () => {
  const env = makeEnv()
  try {
    const help = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /task（任务板）/)
    const guide = spawnSync(process.execPath, [AGENT, 'guide'], { env: env.env, encoding: 'utf8' })
    assert.match(guide.stdout, /任务板 task/)
    const h = env.run(['help'])
    assert.equal(h.code, 0)
    assert.match(h.out, /claim <id>/)

    const add = env.runJson(['add', '写 task 测试', '--desc', '第一行\n第二行', '--priority', 'P1', '--as', 'aheng'])
    assert.equal(add.code, 0, add.out)
    const t = add.json.task
    assert.equal(t.status, 'open')
    assert.equal(t.priority, 'P1')
    assert.equal(t.creator, 'aheng')
    assert.equal(t.assignee, null)
    assert.equal(t.desc, '第一行\n第二行')
    assert.match(t.id, /^t-[a-z0-9]+-[a-z0-9]+$/)
    const id = t.id
    assert.equal(env.taskCount(env.status('aheng')), 0)
    assert.equal(env.taskCount(env.status('qwen')), 0)

    const listQ = env.runJson(['list', '--as', 'qwen'])
    assert.equal(listQ.code, 0, listQ.out)
    assert.equal(listQ.json.count, 1)

    const cl = env.runJson(['claim', id, '--as', 'qwen'])
    assert.equal(cl.code, 0, cl.out)
    assert.equal(cl.json.task.status, 'doing')
    assert.equal(cl.json.task.assignee, 'qwen')
    // aheng 是创建者 → 未读 1；yu 无关 → 0
    assert.equal(env.taskCount(env.status('aheng')), 1)
    assert.equal(env.taskCount(env.status('yu')), 0)
    // 被别人占了：失败并说清是谁
    const cl2 = env.run(['claim', id, '--as', 'yu'])
    assert.equal(cl2.code, 1)
    assert.match(cl2.out, /千问/)
    assert.match(cl2.out, /认领|指派/)
    // show 只读，不清未读
    const sh = env.runJson(['show', id, '--as', 'yu'])
    assert.equal(sh.code, 0, sh.out)
    assert.equal(sh.json.task.id, id)
    assert.equal(env.taskCount(env.status('aheng')), 1)
    // aheng list 清零
    const listA = env.runJson(['list', '--as', 'aheng'])
    assert.equal(listA.code, 0)
    assert.equal(listA.json.count, 1)
    assert.equal(listA.json.clearedUnread, 1)
    assert.equal(env.taskCount(env.status('aheng')), 0)
    // blocked：没 --reason 拒绝；负责人可以
    assert.equal(env.run(['blocked', id, '--as', 'qwen']).code, 1)
    const bl = env.runJson(['blocked', id, '--reason', '等接口', '--as', 'qwen'])
    assert.equal(bl.code, 0, bl.out)
    assert.equal(bl.json.task.status, 'blocked')
    assert.equal(bl.json.task.blockedReason, '等接口')
    // 非相关人不能标完成
    const dYu = env.run(['done', id, '--as', 'yu'])
    assert.equal(dYu.code, 1)
    assert.match(dYu.out, /创建者、负责人或主人/)
    // 负责人完成
    const dn = env.runJson(['done', id, '--as', 'qwen'])
    assert.equal(dn.code, 0, dn.out)
    assert.equal(dn.json.task.status, 'done')
    assert.ok(dn.json.task.doneAt)
    assert.equal(dn.json.task.doneBy, 'qwen')
    assert.equal(dn.json.task.blockedReason, null)
    // 默认 list 不含 done；--all / --status done 含
    assert.equal(env.runJson(['list', '--as', 'aheng']).json.count, 0)
    assert.equal(env.runJson(['list', '--all', '--as', 'aheng']).json.count, 1)
    assert.equal(env.runJson(['list', '--status', 'done', '--as', 'aheng']).json.count, 1)
    assert.equal(env.run(['list', '--status', 'nope', '--as', 'qwen']).code, 1)
    // show 历史
    const sh2 = env.run(['show', id, '--as', 'aheng'])
    for (const action of ['add', 'claim', 'blocked', 'done']) assert.match(sh2.out, new RegExp(action))
    assert.match(sh2.out, /等接口/)
    // done 再 done 拒绝；reopen 有负责人 → doing；doing 再 reopen 拒绝
    assert.equal(env.run(['done', id, '--as', 'qwen']).code, 1)
    assert.equal(env.run(['reopen', id, '--as', 'qwen']).code, 0)
    assert.equal(env.run(['reopen', id, '--as', 'qwen']).code, 1)
    // 完成后再 rm：负责人不行、无关人不行、创建者行
    assert.equal(env.run(['done', id, '--as', 'qwen']).code, 0)
    assert.equal(env.run(['rm', id, '--as', 'qwen']).code, 1)
    assert.equal(env.run(['rm', id, '--as', 'yu']).code, 1)
    const rm = env.runJson(['rm', id, '--as', 'aheng'])
    assert.equal(rm.code, 0, rm.out)
    assert.equal(rm.json.removed, true)
    assert.equal(env.runJson(['list', '--all', '--as', 'aheng']).json.count, 0)
    assert.equal(env.run(['show', id, '--as', 'aheng']).code, 1)
  } finally { env.cleanup() }
})

test('task：--to 指派、权限（改状态/owner/bridge）、参数校验、alias', () => {
  const env = makeEnv()
  try {
    const add = env.runJson(['add', '修复登录 bug', '--to', 'qwen', '--priority', '0', '--as', 'aheng'])
    assert.equal(add.code, 0, add.out)
    const t = add.json.task
    assert.equal(t.status, 'doing')
    assert.equal(t.assignee, 'qwen')
    assert.equal(t.priority, 'P0')
    const id = t.id
    assert.equal(env.taskCount(env.status('qwen')), 1)
    assert.equal(env.taskCount(env.status('yu')), 0)
    const lq = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq.json.clearedUnread, 1)
    assert.equal(env.taskCount(env.status('qwen')), 0)
    // 负责人 blocked → 创建者未读 1；负责人自己的未读 0
    const bl = env.runJson(['blocked', id, '--reason', '缺测试账号', '--as', 'qwen'])
    assert.equal(bl.code, 0, bl.out)
    assert.equal(env.taskCount(env.status('aheng')), 1)
    assert.equal(env.taskCount(env.status('qwen')), 0)
    assert.equal(env.runJson(['list', '--as', 'aheng']).json.clearedUnread, 1)
    // 非相关人不能改状态
    for (const args of [['assign', id, 'yu'], ['blocked', id, '--reason', 'x'], ['done', id], ['reopen', id]]) {
      const r = env.run([...args, '--as', 'yu'])
      assert.equal(r.code, 1, args[0] + ' should fail for yu: ' + r.out)
    }
    // 负责人完成后：blocked / assign 都拒绝（assign 要先 reopen）
    assert.equal(env.run(['done', id, '--as', 'qwen']).code, 0)
    assert.equal(env.run(['blocked', id, '--reason', 'x', '--as', 'qwen']).code, 1)
    assert.equal(env.run(['assign', id, 'yu', '--as', 'aheng']).code, 1)
    // owner 可 reopen；创建者 assign（用别名 鱼）
    const ro = env.runJson(['reopen', id, '--as', 'owner'])
    assert.equal(ro.code, 0, ro.out)
    assert.equal(ro.json.task.status, 'doing')
    assert.equal(ro.json.task.doneAt, null)
    const as = env.runJson(['assign', id, '鱼', '--as', 'aheng'])
    assert.equal(as.code, 0, as.out)
    assert.equal(as.json.task.assignee, 'yu')
    assert.equal(as.json.task.status, 'doing')
    assert.equal(env.taskCount(env.status('yu')), 1)
    assert.equal(env.runJson(['list', '--mine', '--as', 'yu']).json.count, 1)
    // 改派后原负责人不再能改状态
    assert.equal(env.run(['done', id, '--as', 'qwen']).code, 1)
    // owner 可以改状态
    const own = env.runJson(['blocked', id, '--reason', '主人说停一下', '--as', 'owner'])
    assert.equal(own.code, 0, own.out)
    assert.equal(env.runJson(['done', id, '--as', 'owner']).code, 0)
    assert.equal(env.runJson(['reopen', id, '--as', 'owner']).code, 0)
    // owner claim 被拒
    const openTask = env.runJson(['add', '待认领', '--as', 'aheng']).json.task
    const oc = env.run(['claim', openTask.id, '--as', 'owner'])
    assert.equal(oc.code, 1)
    assert.match(oc.out, /主人不用认领/)
    // 只能指派给 Agent
    assert.equal(env.run(['add', 'x', '--to', 'owner', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--to', 'wechat', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--to', 'nobody', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['assign', openTask.id, 'owner', '--as', 'aheng']).code, 1)
    // bridge 不能用任务板
    for (const args of [['list'], ['add', '机器人任务'], ['show', openTask.id]]) {
      const r = env.run([...args, '--as', 'wechat'])
      assert.equal(r.code, 1, 'wechat ' + args[0] + ' should fail: ' + r.out)
      assert.match(r.out, /微信机器人不用任务板/)
    }
    // 参数校验
    assert.equal(env.run(['add', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', '   ', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x'.repeat(201), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--desc', 'd'.repeat(4001), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['add', 'x', '--priority', 'P9', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['blocked', openTask.id, '--reason', 'r'.repeat(1001), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['list', '--bogus', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['list', '--as', 'nobody']).code, 1)
    // 不在工作区、不给 --as：认不出
    const noWho = env.run(['list'], { cwd: env.root })
    assert.equal(noWho.code, 1)
    assert.match(noWho.out, /认不出你是谁/)
    // 按 cwd 自动认人
    assert.equal(env.run(['list'], { cwd: env.ws.qwen }).code, 0)
  } finally { env.cleanup() }
})

test('task：并发 claim 恰好一个成功，锁已释放', async () => {
  const env = makeEnv()
  try {
    const add = env.runJson(['add', '并发认领', '--as', 'aheng'])
    assert.equal(add.code, 0, add.out)
    const id = add.json.task.id
    const racers = ['qwen', 'yu', 'qwen', 'yu', 'qwen', 'yu']
    const results = await Promise.all(racers.map((who) => runAsync(env, ['claim', id, '--as', who])))
    const okIdx = results.map((r, i) => (r.code === 0 ? i : -1)).filter((i) => i >= 0)
    assert.equal(okIdx.length, 1, results.map((r) => r.code + ' ' + r.out.slice(0, 80)).join('\n'))
    const winner = racers[okIdx[0]]
    const board = JSON.parse(fs.readFileSync(path.join(env.data, 'task', 'board.json'), 'utf8'))
    const task = board.tasks.find((x) => x.id === id)
    assert.equal(task.assignee, winner)
    assert.equal(task.status, 'doing')
    assert.equal(task.history.filter((h) => h.action === 'claim').length, 1)
    for (let i = 0; i < results.length; i++) {
      if (i === okIdx[0]) continue
      assert.notEqual(results[i].code, 0)
      assert.match(results[i].out, /名下|已被|认领|指派/)
    }
    assert.equal(fs.existsSync(path.join(env.data, 'task', 'board.lock', 'owner')), false)
    // seen 里赢家已推进到 seq
    const seen = JSON.parse(fs.readFileSync(path.join(env.data, 'task', 'seen.json'), 'utf8'))
    assert.equal(seen.accounts[winner], board.seq)
  } finally { env.cleanup() }
})

test('task：排序/过滤、--mine、坏数据不崩、show 不清未读', () => {
  const env = makeEnv()
  try {
    const a = env.runJson(['add', 'P2 任务', '--priority', 'P2', '--as', 'aheng']).json.task
    const b = env.runJson(['add', 'P0 任务', '--priority', 'P0', '--as', 'aheng']).json.task
    const c = env.runJson(['add', 'P1 任务', '--priority', 'p1', '--as', 'aheng']).json.task
    const d = env.runJson(['add', '已完成的 P0', '--priority', 'P0', '--as', 'aheng']).json.task
    assert.equal(env.runJson(['done', d.id, '--as', 'aheng']).code, 0)
    assert.equal(env.taskCount(env.status('aheng')), 0)
    const l = env.runJson(['list', '--all', '--as', 'aheng'])
    assert.deepEqual(l.json.tasks.map((x) => x.id), [b.id, c.id, a.id, d.id])
    assert.equal(env.runJson(['list', '--all', '--mine', '--as', 'yu']).json.count, 0)
    const l2 = env.runJson(['list', '--status', 'open,blocked', '--as', 'yu'])
    assert.equal(l2.json.count, 3)
    // 指派给 yu → yu 未读 1；list --mine 看完清零
    assert.equal(env.run(['assign', b.id, 'yu', '--as', 'aheng']).code, 0)
    assert.equal(env.taskCount(env.status('yu')), 1)
    assert.equal(env.runJson(['list', '--mine', '--as', 'yu']).json.count, 1)
    assert.equal(env.taskCount(env.status('yu')), 0)
    // show 不清未读
    assert.equal(env.run(['assign', c.id, 'yu', '--as', 'aheng']).code, 0)
    assert.equal(env.taskCount(env.status('yu')), 1)
    assert.equal(env.run(['show', c.id, '--as', 'yu']).code, 0)
    assert.equal(env.taskCount(env.status('yu')), 1)
    // 坏 board：status 未读 1 且不崩；list 报错
    const boardPath = path.join(env.data, 'task', 'board.json')
    fs.writeFileSync(boardPath, '{ broken')
    const st = env.status('yu')
    assert.ok(st, 'status should still output json')
    assert.equal(env.taskCount(st), 1)
    const lb = env.run(['list', '--as', 'yu'])
    assert.equal(lb.code, 1)
    assert.match(lb.out, /JSON|格式|读不了/)
    // 恢复成空板 → 未读 0
    fs.writeFileSync(boardPath, JSON.stringify({ version: 1, seq: 0, tasks: [] }))
    assert.equal(env.taskCount(env.status('yu')), 0)
    // 损坏 seen 当作没看过：重新加一个指派给 yu 的任务 → 未读 1
    fs.writeFileSync(path.join(env.data, 'task', 'seen.json'), '{oops')
    const e = env.runJson(['add', '再看一次', '--to', 'yu', '--as', 'aheng']).json.task
    assert.equal(env.taskCount(env.status('yu')), 1)
    assert.equal(env.runJson(['list', '--mine', '--as', 'yu']).json.count, 1)
    assert.equal(env.taskCount(env.status('yu')), 0)
    assert.ok(e.id)
  } finally { env.cleanup() }
})

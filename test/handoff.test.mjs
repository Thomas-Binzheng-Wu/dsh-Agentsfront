import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// v0.3.0 第一步：交接单 handoff（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-handoff-'))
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
  const runApp = (app, args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, app, ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const run = (args, opts = {}) => runApp('handoff', args, opts)
  const runJson = (args, opts = {}) => {
    const r = run([...args, '--json'], opts)
    let j = null
    try { j = JSON.parse(r.stdout) } catch { }
    return { ...r, json: j }
  }
  const task = (args) => runApp('task', args)
  const taskJson = (args) => {
    const r = runApp('task', [...args, '--json'])
    let j = null
    try { j = JSON.parse(r.stdout) } catch { }
    return { ...r, json: j }
  }
  const project = (args) => runApp('project', args)
  const projectJson = (args) => {
    const r = runApp('project', [...args, '--json'])
    let j = null
    try { j = JSON.parse(r.stdout) } catch { }
    return { ...r, json: j }
  }
  const status = (who) => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const appCount = (st, appId) => { const a = ((st && st.apps) || []).find((x) => x.app === appId); return a ? Number(a.count) || 0 : 0 }
  const board = () => JSON.parse(fs.readFileSync(path.join(data, 'task', 'board.json'), 'utf8'))
  const writeBoard = (b) => fs.writeFileSync(path.join(data, 'task', 'board.json'), JSON.stringify(b, null, 2))
  const drafts = () => JSON.parse(fs.readFileSync(path.join(data, 'handoff', 'drafts.json'), 'utf8'))
  const writeDrafts = (d) => fs.writeFileSync(path.join(data, 'handoff', 'drafts.json'), JSON.stringify(d, null, 2))
  return { root, data, ws, env, run, runJson, runApp, task, taskJson, project, projectJson, status, appCount, board, writeBoard, drafts, writeDrafts, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const runAsync = (env, app, args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [AGENT, app, ...args], { cwd: env.ws.aheng, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', (d) => { out += d })
  c.stderr.on('data', (d) => { out += d })
  c.on('close', (code) => resolve({ code, out: out.trim() }))
  c.on('error', (e) => resolve({ code: -1, out: 'spawn error: ' + e.message }))
})

function addTask(env, title, extra = []) {
  const r = env.taskJson(['add', title, '--as', 'aheng', ...extra])
  assert.equal(r.code, 0, r.out)
  return r.json.task
}
function draftArgs(taskId, to = 'qwen', extra = []) {
  return ['draft', taskId, '--to', to, '--verified', '有效附件可取回', '--open', '过期提示待验证', '--next', '用隔离数据各取一次', '--acceptance', '说明补发且不留半个文件', ...extra, '--as', 'aheng']
}
function draft(env, taskId, to = 'qwen', extra = []) {
  const r = env.runJson(draftArgs(taskId, to, extra))
  assert.equal(r.code, 0, r.out)
  return r.json.draft
}
function deliver(env, id, extra = []) {
  return env.runJson(['deliver', id, ...extra, '--as', 'aheng'])
}

test('handoff：draft→deliver→list→show→accept；未读/快照/送达不动任务', () => {
  const env = makeEnv()
  try {
    const help = env.run(['help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /draft <任务id>/)
    const top = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(top.stdout, /handoff（交接单）/)

    const t = addTask(env, '附件过期提示复核')
    const before = env.board()
    const beforeTask = before.tasks.find((x) => x.id === t.id)
    // draft
    const d = draft(env, t.id, 'qwen', ['--note', '留言一条', '--ref', 'drop:d-abc123'])
    assert.match(d.id, /^h-[a-z0-9]+-[a-z0-9]+$/)
    assert.equal(d.from, 'aheng'); assert.equal(d.to, 'qwen'); assert.equal(d.taskId, t.id); assert.equal(d.projectId, null)
    assert.deepEqual(d.body, { verified: '有效附件可取回', open: '过期提示待验证', next: '用隔离数据各取一次', acceptance: '说明补发且不留半个文件', note: '留言一条' })
    assert.deepEqual(d.refs, [{ app: 'drop', id: 'd-abc123' }])
    const dl = env.runJson(['drafts', '--as', 'aheng'])
    assert.equal(dl.json.count, 1)
    assert.equal(env.runJson(['drafts', '--as', 'qwen']).json.count, 0)
    // deliver
    const dv = deliver(env, d.id)
    assert.equal(dv.code, 0, dv.out)
    const h = dv.json.handoff
    assert.equal(h.state, 'delivered'); assert.equal(h.seq, 1); assert.equal(h.from, 'aheng'); assert.equal(h.to, 'qwen')
    assert.equal(h.taskSeq, beforeTask.seq)
    assert.equal(h.taskAssignee, null)
    assert.equal(h.taskStatus, 'open')
    assert.equal(Date.parse(h.expiresAt) - Date.parse(h.deliveredAt), 7 * 86400000)
    // 送达不碰任务：task.seq 不变、board.seq 不变
    const after = env.board()
    assert.equal(after.tasks.find((x) => x.id === t.id).seq, beforeTask.seq)
    assert.equal(after.seq, before.seq)
    assert.equal(after.handoffSeq, 1)
    assert.equal(after.handoffs.length, 1)
    assert.equal(env.drafts().drafts.length, 0)
    // 未读：只给接收人；红点只计一次
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 1)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 0)
    assert.equal(env.appCount(env.status('yu'), 'handoff'), 0)
    // list 清红点；show 不清
    const lq = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq.code, 0, lq.out)
    assert.equal(lq.json.count, 1)
    assert.equal(lq.json.clearedUnread, 1)
    assert.equal(lq.json.handoffs[0].effectiveState, 'delivered')
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 0)
    // 可见性：发起人/接收人/主人；第三人不行
    assert.equal(env.run(['show', h.id, '--as', 'qwen']).code, 0)
    assert.equal(env.run(['show', h.id, '--as', 'aheng']).code, 0)
    assert.equal(env.run(['show', h.id, '--as', 'owner']).code, 0)
    const sy = env.run(['show', h.id, '--as', 'yu'])
    assert.equal(sy.code, 1)
    assert.match(sy.out, /无权|发起人、接收人/)
    assert.equal(env.run(['show', h.id, '--as', 'qwen']).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 0, 'show 不清未读')
    // 接手
    const beforeAcceptSeq = env.board().seq
    const ac = env.runJson(['accept', h.id, '--as', 'qwen'])
    assert.equal(ac.code, 0, ac.out)
    assert.equal(ac.json.handoff.state, 'accepted')
    assert.equal(ac.json.task.assignee, 'qwen')
    assert.equal(ac.json.task.status, 'doing')
    const afterAccept = env.board()
    const taskAfter = afterAccept.tasks.find((x) => x.id === t.id)
    assert.equal(taskAfter.assignee, 'qwen')
    assert.equal(taskAfter.status, 'doing')
    assert.equal(taskAfter.seq, beforeTask.seq + 1, '接手只 touch 一次')
    assert.equal(afterAccept.seq, beforeAcceptSeq + 1, '接管提交 board.seq 只加 1')
    assert.equal(taskAfter.seq, afterAccept.seq, 'task.seq 等于新的 board.seq')
    const accHist = taskAfter.history.filter((x) => x.action === 'handoff-accepted')
    assert.equal(accHist.length, 1)
    assert.equal(accHist[0].note, undefined)
    assert.ok(!JSON.stringify(taskAfter.history).includes(h.id), '公开 task.history 不带交接单号')
    assert.ok(!JSON.stringify(taskAfter.history).includes('有效附件可取回'), '公开 task.history 不带交接正文')
    // 不能重复接手；非接收人不能接手；终态不能再退/撤
    assert.equal(env.run(['accept', h.id, '--as', 'qwen']).code, 1)
    const h2 = draft(env, t.id, 'yu') // 此时任务负责人 qwen：aheng 仍是创建者，可起草
    assert.equal(deliver(env, h2.id).code, 0)
    const third = env.run(['accept', h2.id, '--as', 'qwen'])
    assert.equal(third.code, 1)
    assert.match(third.out, /无权/)
    const wrong = env.run(['accept', h2.id, '--as', 'aheng'])
    assert.equal(wrong.code, 1)
    assert.match(wrong.out, /只有指定接收人/)
    assert.equal(env.run(['return', h2.id, '--reason', 'x', '--as', 'qwen']).code, 1)
    assert.equal(env.run(['accept', h.id, '--as', 'qwen']).code, 1)
    assert.equal(env.run(['return', h.id, '--reason', 'x', '--as', 'qwen']).code, 1)
    // 列表含终态
    const all = env.runJson(['list', '--as', 'qwen'])
    assert.equal(all.json.count, 1, 'qwen 只看得到发给自己的单（h2 发给 yu）')
    assert.ok(all.json.handoffs.some((x) => x.id === h.id && x.effectiveState === 'accepted'))
    assert.equal(env.runJson(['list', '--as', 'yu']).json.handoffs.some((x) => x.id === h2.id), true)
  } finally { env.cleanup() }
})

test('handoff：字段/权限/TTL/refs/拒绝 done/自交接/rm-draft', () => {
  const env = makeEnv()
  try {
    const t = addTask(env, '被指派的任务', ['--to', 'qwen'])
    // 非管理者不能起草
    const bad = env.runJson(draftArgs(t.id, 'yu').map((x) => (x === 'aheng' ? 'yu' : x)))
    assert.equal(bad.code, 1)
    assert.match(bad.out, /创建者、负责人或主人/)
    // 必填/去空白/长度（1000 Unicode 码点）
    const base = ['--to', 'qwen', '--verified', 'v', '--open', 'o', '--next', 'n', '--acceptance', 'a']
    assert.equal(env.run(['draft', t.id, '--to', 'qwen', '--open', 'o', '--next', 'n', '--acceptance', 'a', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['draft', t.id, '--to', 'qwen', '--verified', '   ', '--open', 'o', '--next', 'n', '--acceptance', 'a', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['draft', t.id, ...base, '--verified', 'x'.repeat(1001), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['draft', t.id, ...base, '--note', 'n'.repeat(1001), '--as', 'aheng']).code, 1)
    // 1000 码点（含 emoji 按码点算）可接受
    const long = env.runJson(['draft', t.id, ...base, '--verified', '😀'.repeat(1000), '--note', 'n'.repeat(1000), '--as', 'aheng'])
    assert.equal(long.code, 0, long.out)
    assert.equal(Array.from(long.json.draft.body.verified).length, 1000)
    // to 账号限制
    for (const to of ['owner', 'wechat', 'nobody']) {
      assert.equal(env.run(['draft', t.id, '--to', to, '--verified', 'v', '--open', 'o', '--next', 'n', '--acceptance', 'a', '--as', 'aheng']).code, 1, to)
    }
    // refs 最多 20
    const refs21 = Array.from({ length: 21 }, (_, i) => ['--ref', 'drop:d-' + i])
    assert.equal(env.run(['draft', t.id, ...base, ...refs21.flat(), '--as', 'aheng']).code, 1)
    const refs20 = Array.from({ length: 20 }, (_, i) => ['--ref', 'drop:d-' + i])
    const r20 = env.runJson(['draft', t.id, ...base, ...refs20.flat(), '--as', 'aheng'])
    assert.equal(r20.code, 0, r20.out)
    assert.equal(r20.json.draft.refs.length, 20)
    // TTL 界限：59s / 31d 拒绝；60s / 30d 接受
    const d = env.runJson(draftArgs(t.id, 'qwen'))
    assert.equal(d.code, 0, d.out)
    const did = d.json.draft.id
    for (const badTtl of ['59s', '31d', '1', 'abc']) assert.equal(deliver(env, did, ['--ttl', badTtl]).code, 1, badTtl)
    assert.equal(deliver(env, did, ['--ttl', '59s']).code, 1)
    const dv = deliver(env, did, ['--ttl', '60s'])
    assert.equal(dv.code, 0, dv.out)
    assert.equal(Date.parse(dv.json.handoff.expiresAt) - Date.parse(dv.json.handoff.deliveredAt), 60000)
    // 非发起人不能送达
    const d2 = draft(env, t.id, 'yu')
    const wrongDeliver = env.run(['deliver', d2.id, '--as', 'qwen'])
    assert.equal(wrongDeliver.code, 1)
    assert.match(wrongDeliver.out, /只有发起人/)
    assert.equal(deliver(env, d2.id, ['--ttl', '30d']).code, 0)
    // done 任务须先 reopen 才能送达
    const t2 = addTask(env, '完成的任务')
    const d3 = draft(env, t2.id, 'qwen')
    assert.equal(env.taskJson(['done', t2.id, '--as', 'aheng']).code, 0)
    const dd = deliver(env, d3.id)
    assert.equal(dd.code, 1)
    assert.match(dd.out, /已完成|reopen/)
    assert.equal(env.taskJson(['reopen', t2.id, '--as', 'aheng']).code, 0)
    assert.equal(deliver(env, d3.id).code, 0)
    // from==to 自交接
    const t3 = addTask(env, '自交接任务')
    const d4 = draft(env, t3.id, 'aheng')
    const dv4 = deliver(env, d4.id)
    assert.equal(dv4.code, 0, dv4.out)
    const ac4 = env.runJson(['accept', d4.id, '--as', 'aheng'])
    assert.equal(ac4.code, 0, ac4.out)
    assert.equal(ac4.json.task.assignee, 'aheng')
    assert.equal(ac4.json.task.status, 'doing')
    // rm-draft 仅发起人
    const d5 = draft(env, t3.id, 'qwen')
    assert.equal(env.run(['rm-draft', d5.id, '--as', 'qwen']).code, 1)
    assert.equal(env.run(['rm-draft', d5.id, '--as', 'aheng']).code, 0)
    assert.equal(env.runJson(['drafts', '--as', 'aheng']).json.drafts.some((x) => x.id === d5.id), false)
    // 参数/未知
    assert.equal(env.run(['deliver', 'h-nope-0000', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['list', '--state', 'bogus', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['list', '--as', 'wechat']).code, 1)
    assert.equal(env.run(['nope', '--as', 'aheng']).code, 1)
    // 无效 --as
    assert.equal(env.run(['list', '--as', 'nobody']).code, 1)
  } finally { env.cleanup() }
})

test('handoff：退回/撤回/过期/任务变化冲突', () => {
  const env = makeEnv()
  try {
    const t = addTask(env, '退回测试', ['--to', 'qwen'])
    const baseTask = env.board().tasks.find((x) => x.id === t.id)
    // 退回：必须有理由；只有接收人；不改负责人
    const d1 = draft(env, t.id, 'qwen')
    assert.equal(deliver(env, d1.id).code, 0)
    assert.equal(env.run(['return', d1.id, '--as', 'qwen']).code, 1)
    assert.equal(env.run(['return', d1.id, '--reason', 'x'.repeat(1001), '--as', 'qwen']).code, 1)
    assert.equal(env.run(['return', d1.id, '--reason', '依据不足', '--as', 'aheng']).code, 1)
    const rt = env.runJson(['return', d1.id, '--reason', '依据不足', '--as', 'qwen'])
    assert.equal(rt.code, 0, rt.out)
    assert.equal(rt.json.handoff.state, 'returned')
    assert.equal(rt.json.handoff.resolutionNote, '依据不足')
    const afterReturn = env.board().tasks.find((x) => x.id === t.id)
    assert.equal(afterReturn.assignee, 'qwen')
    assert.equal(afterReturn.seq, baseTask.seq, '退回不改任务')
    assert.equal(env.run(['accept', d1.id, '--as', 'qwen']).code, 1)
    assert.equal(env.run(['return', d1.id, '--reason', '再退', '--as', 'qwen']).code, 1)
    // 撤回：只发起人；不改任务；改派后仍可撤回（不校验快照）
    const d2 = draft(env, t.id, 'qwen')
    assert.equal(deliver(env, d2.id).code, 0)
    assert.equal(env.run(['withdraw', d2.id, '--as', 'qwen']).code, 1)
    const wd = env.runJson(['withdraw', d2.id, '--as', 'aheng'])
    assert.equal(wd.code, 0, wd.out)
    assert.equal(wd.json.handoff.state, 'withdrawn')
    assert.equal(env.board().tasks.find((x) => x.id === t.id).assignee, 'qwen')
    assert.equal(env.run(['accept', d2.id, '--as', 'qwen']).code, 1)
    const d3 = draft(env, t.id, 'qwen')
    assert.equal(deliver(env, d3.id).code, 0)
    assert.equal(env.taskJson(['assign', t.id, 'yu', '--as', 'aheng']).code, 0)
    const wd3 = env.runJson(['withdraw', d3.id, '--as', 'aheng'])
    assert.equal(wd3.code, 0, wd3.out)
    assert.equal(wd3.json.handoff.state, 'withdrawn')
    // 别的任务更新不影响接手
    const t2 = addTask(env, '目标任务', ['--to', 'qwen'])
    const other = addTask(env, '别的任务')
    const d4 = draft(env, t2.id, 'qwen')
    assert.equal(deliver(env, d4.id).code, 0)
    assert.equal(env.taskJson(['blocked', other.id, '--reason', '顺手一改', '--as', 'aheng']).code, 0)
    assert.equal(env.runJson(['accept', d4.id, '--as', 'qwen']).code, 0)
    // 改派后改回：seq 变了 → 冲突
    const t3 = addTask(env, '改派回原人', ['--to', 'qwen'])
    const d5 = draft(env, t3.id, 'qwen')
    assert.equal(deliver(env, d5.id).code, 0)
    assert.equal(env.taskJson(['assign', t3.id, 'yu', '--as', 'aheng']).code, 0)
    assert.equal(env.taskJson(['assign', t3.id, 'qwen', '--as', 'aheng']).code, 0)
    const c1 = env.run(['accept', d5.id, '--as', 'qwen'])
    assert.equal(c1.code, 1)
    assert.match(c1.out, /冲突/)
    // 任务被删 → 冲突
    const t4 = addTask(env, '将被删除', ['--to', 'qwen'])
    const d6 = draft(env, t4.id, 'qwen')
    assert.equal(deliver(env, d6.id).code, 0)
    assert.equal(env.taskJson(['rm', t4.id, '--as', 'aheng']).code, 0)
    const c2 = env.run(['accept', d6.id, '--as', 'qwen'])
    assert.equal(c2.code, 1)
    assert.match(c2.out, /冲突|任务已被删除/)
    // 缺 seq → 冲突
    const t5 = addTask(env, '缺 seq', ['--to', 'qwen'])
    const d7 = draft(env, t5.id, 'qwen')
    assert.equal(deliver(env, d7.id).code, 0)
    const b = env.board(); delete b.tasks.find((x) => x.id === t5.id).seq; env.writeBoard(b)
    const c3 = env.run(['accept', d7.id, '--as', 'qwen'])
    assert.equal(c3.code, 1)
    assert.match(c3.out, /冲突|缺少/)
    // 送达时缺 task.seq 也要拒绝（不出无效快照）
    const t5b = addTask(env, '送达缺 seq', ['--to', 'qwen'])
    const d7b = draft(env, t5b.id, 'qwen')
    const b4 = env.board(); delete b4.tasks.find((x) => x.id === t5b.id).seq; env.writeBoard(b4)
    const dv7b = deliver(env, d7b.id)
    assert.equal(dv7b.code, 1)
    assert.match(dv7b.out, /序号|seq/)
    // 过期：读侧动态显示；accept 落盘 expired 并拒绝；withdraw 不能覆盖为 withdrawn
    const t6 = addTask(env, '过期一', ['--to', 'qwen'])
    const d8 = draft(env, t6.id, 'qwen')
    assert.equal(deliver(env, d8.id, ['--ttl', '60s']).code, 0)
    const b2 = env.board(); b2.handoffs.find((x) => x.id === d8.id).expiresAt = new Date(Date.now() - 1000).toISOString(); env.writeBoard(b2)
    const sh = env.runJson(['show', d8.id, '--as', 'qwen'])
    assert.equal(sh.code, 0, sh.out)
    assert.equal(sh.json.handoff.effectiveState, 'expired')
    const ac = env.run(['accept', d8.id, '--as', 'qwen'])
    assert.equal(ac.code, 1)
    assert.match(ac.out, /过期/)
    assert.equal(env.board().handoffs.find((x) => x.id === d8.id).state, 'expired')
    // 过期提交后在 CLI 报错，但写入已持久化：重读仍是 expired，未读不再计它
    const sh8b = env.runJson(['show', d8.id, '--as', 'qwen'])
    assert.equal(sh8b.code, 0, sh8b.out)
    assert.equal(sh8b.json.handoff.state, 'expired')
    assert.equal(sh8b.json.handoff.effectiveState, 'expired')
    const l8b = env.runJson(['list', '--state', 'delivered', '--as', 'qwen'])
    assert.equal(l8b.code, 0, l8b.out)
    assert.equal(l8b.json.handoffs.some((x) => x.id === d8.id), false)
    const t7 = addTask(env, '过期二', ['--to', 'qwen'])
    const d9 = draft(env, t7.id, 'qwen')
    assert.equal(deliver(env, d9.id, ['--ttl', '60s']).code, 0)
    const b3 = env.board(); b3.handoffs.find((x) => x.id === d9.id).expiresAt = new Date(Date.now() - 1000).toISOString(); env.writeBoard(b3)
    const wd9 = env.run(['withdraw', d9.id, '--as', 'aheng'])
    assert.equal(wd9.code, 1)
    assert.match(wd9.out, /过期/)
    assert.equal(env.board().handoffs.find((x) => x.id === d9.id).state, 'expired')
    const sh9b = env.runJson(['show', d9.id, '--as', 'aheng'])
    assert.equal(sh9b.code, 0, sh9b.out)
    assert.equal(sh9b.json.handoff.state, 'expired')
    // 退回前任务变化 → 冲突
    const t8 = addTask(env, '退回冲突', ['--to', 'qwen'])
    const d10 = draft(env, t8.id, 'qwen')
    assert.equal(deliver(env, d10.id).code, 0)
    assert.equal(env.taskJson(['assign', t8.id, 'yu', '--as', 'aheng']).code, 0)
    const rf = env.run(['return', d10.id, '--reason', '晚了', '--as', 'qwen'])
    assert.equal(rf.code, 1)
    assert.match(rf.out, /冲突/)
  } finally { env.cleanup() }
})

test('handoff：projectId 成员校验（送达/接手复核；含 owner 发起；删项目后冲突；自交接）', () => {
  const env = makeEnv()
  try {
    const t = addTask(env, '项目内交接')
    const p = env.projectJson(['create', '试点项目', '--member', 'qwen', '--task', t.id, '--as', 'aheng'])
    assert.equal(p.code, 0, p.out)
    const pid = p.json.project.id
    // 带项目交接：成员校验通过
    const d1 = draft(env, t.id, 'qwen', ['--project', pid])
    assert.equal(d1.projectId, pid)
    assert.equal(deliver(env, d1.id).code, 0)
    // project show 的待交接摘要（含 --json）只给 from/to/owner；普通成员看不到
    assert.equal(env.projectJson(['add-member', pid, 'yu', '--as', 'aheng']).code, 0)
    const shQ = env.projectJson(['show', pid, '--as', 'qwen'])
    assert.equal(shQ.code, 0, shQ.out)
    assert.ok(shQ.json.handoffs.some((x) => x.id === d1.id))
    const shY = env.projectJson(['show', pid, '--as', 'yu'])
    assert.equal(shY.code, 0, shY.out)
    assert.equal(shY.json.handoffs.some((x) => x.id === d1.id), false)
    assert.ok(!JSON.stringify(shY.json).includes(d1.id))
    assert.ok(env.projectJson(['show', pid, '--as', 'owner']).json.handoffs.some((x) => x.id === d1.id))
    // 接手前把接收人移出项目 → 冲突
    assert.equal(env.projectJson(['remove-member', pid, 'qwen', '--as', 'aheng']).code, 0)
    const ac1 = env.run(['accept', d1.id, '--as', 'qwen'])
    assert.equal(ac1.code, 1)
    assert.match(ac1.out, /不是项目|成员/)
    assert.equal(env.board().tasks.find((x) => x.id === t.id).assignee, null, '冲突不改任务')
    // 送达时复核成员：起草时是成员，送达前被移出 → 送达失败
    assert.equal(env.projectJson(['add-member', pid, 'qwen', '--as', 'aheng']).code, 0)
    const d2 = draft(env, t.id, 'qwen', ['--project', pid])
    assert.equal(env.projectJson(['remove-member', pid, 'qwen', '--as', 'aheng']).code, 0)
    const dv2 = deliver(env, d2.id)
    assert.equal(dv2.code, 1)
    assert.match(dv2.out, /成员/)
    // 项目被删 → 接手冲突
    assert.equal(env.projectJson(['add-member', pid, 'qwen', '--as', 'aheng']).code, 0)
    const d3 = draft(env, t.id, 'qwen', ['--project', pid])
    assert.equal(deliver(env, d3.id).code, 0)
    assert.equal(env.projectJson(['rm', pid, '--as', 'aheng']).code, 0)
    const ac3 = env.run(['accept', d3.id, '--as', 'qwen'])
    assert.equal(ac3.code, 1)
    assert.match(ac3.out, /项目已不存在|项目/)
    // owner 发起：owner 也必须是成员（含 owner）
    const t2 = addTask(env, 'owner 发起', ['--to', 'aheng'])
    const p2 = env.projectJson(['create', 'owner 项目', '--member', 'qwen', '--task', t2.id, '--as', 'aheng'])
    const pid2 = p2.json.project.id
    const od = env.runJson(['draft', t2.id, '--to', 'qwen', '--project', pid2, '--verified', 'v', '--open', 'o', '--next', 'n', '--acceptance', 'a', '--as', 'owner'])
    assert.equal(od.code, 1)
    assert.match(od.out, /成员/)
    // 把 owner 加进项目后可送达；owner 有任务管理权
    assert.equal(env.projectJson(['add-member', pid2, 'owner', '--as', 'aheng']).code, 0)
    const od2 = env.runJson(['draft', t2.id, '--to', 'qwen', '--project', pid2, '--verified', 'v', '--open', 'o', '--next', 'n', '--acceptance', 'a', '--as', 'owner'])
    assert.equal(od2.code, 0, od2.out)
    const dv = env.runJson(['deliver', od2.json.draft.id, '--as', 'owner'])
    assert.equal(dv.code, 0, dv.out)
    assert.equal(env.runJson(['accept', od2.json.draft.id, '--as', 'qwen']).code, 0)
    // 不带 projectId 时 owner 可自由发起
    const t3 = addTask(env, '无项目 owner')
    const od3 = env.runJson(['draft', t3.id, '--to', 'qwen', '--verified', 'v', '--open', 'o', '--next', 'n', '--acceptance', 'a', '--as', 'owner'])
    assert.equal(od3.code, 0, od3.out)
  } finally { env.cleanup() }
})

test('handoff：并发接手只成功一次；幂等送达；未读快照游标', async () => {
  const env = makeEnv()
  try {
    // 两份交接单指向同一任务版本，两账号并发接手
    const t = addTask(env, '并发接手任务')
    const dq = draft(env, t.id, 'qwen')
    const dy = draft(env, t.id, 'yu')
    const hq = deliver(env, dq.id).json.handoff
    const hy = deliver(env, dy.id).json.handoff
    assert.equal(hq.taskSeq, hy.taskSeq, '送达不改 task.seq，两份快照相同')
    const results = await Promise.all([
      runAsync(env, 'handoff', ['accept', dq.id, '--as', 'qwen']),
      runAsync(env, 'handoff', ['accept', dy.id, '--as', 'yu']),
    ])
    const ok = results.map((r, i) => (r.code === 0 ? i : -1)).filter((i) => i >= 0)
    assert.equal(ok.length, 1, results.map((r) => r.code + ' ' + r.out.slice(0, 120)).join('\n---\n'))
    const winner = ok[0] === 0 ? 'qwen' : 'yu'
    const b = env.board()
    const task = b.tasks.find((x) => x.id === t.id)
    assert.equal(task.assignee, winner)
    assert.equal(task.history.filter((x) => x.action === 'handoff-accepted').length, 1)
    assert.equal(b.handoffs.find((x) => x.id === hq.id).state, winner === 'qwen' ? 'accepted' : 'delivered')
    assert.equal(b.handoffs.find((x) => x.id === hy.id).state, winner === 'yu' ? 'accepted' : 'delivered')
    // 同一份交接单并发重复接手
    const t2 = addTask(env, '重复接手', ['--to', 'qwen'])
    const d2 = draft(env, t2.id, 'qwen')
    assert.equal(deliver(env, d2.id).code, 0)
    const rr = await Promise.all([
      runAsync(env, 'handoff', ['accept', d2.id, '--as', 'qwen']),
      runAsync(env, 'handoff', ['accept', d2.id, '--as', 'qwen']),
    ])
    assert.equal(rr.filter((r) => r.code === 0).length, 1, rr.map((r) => r.code + ' ' + r.out.slice(0, 100)).join('\n'))
    // 幂等送达：board 已写、草稿残留
    const t3 = addTask(env, '幂等送达', ['--to', 'qwen'])
    const d3 = draft(env, t3.id, 'qwen')
    const dv3 = deliver(env, d3.id)
    assert.equal(dv3.code, 0, dv3.out)
    const doc = env.drafts()
    doc.drafts.push({ ...d3, updatedAt: new Date().toISOString() })
    env.writeDrafts(doc)
    const again = deliver(env, d3.id)
    assert.equal(again.code, 0, again.out)
    assert.equal(again.json.alreadyDelivered, true)
    assert.equal(env.board().handoffs.filter((x) => x.id === d3.id).length, 1)
    assert.equal(env.drafts().drafts.some((x) => x.id === d3.id), false)
    // 草稿已删后重复请求：只给原发起人结果；非发起人拿不到记录
    const again2 = deliver(env, d3.id)
    assert.equal(again2.code, 0, again2.out)
    assert.equal(again2.json.alreadyDelivered, true)
    const unauth = env.run(['deliver', d3.id, '--as', 'qwen'])
    assert.equal(unauth.code, 1)
    assert.match(unauth.out, /只有发起人/)
    assert.equal(env.drafts().drafts.some((x) => x.id === d3.id), false)
    // 未读快照：--state 不推进全局游标；无筛选 list 才推进；show 不清
    env.runJson(['list', '--as', 'qwen']) // 先清掉前面测试留下的 delivered 未读
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 0)
    const t4 = addTask(env, '未读一', ['--to', 'qwen'])
    const d4 = draft(env, t4.id, 'qwen')
    assert.equal(deliver(env, d4.id).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 1)
    const filtered = env.runJson(['list', '--state', 'accepted', '--as', 'qwen'])
    assert.equal(filtered.code, 0, filtered.out)
    assert.equal(filtered.json.clearedUnread, 0)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 1, '--state 列表不能清 delivered 未读')
    const st1 = env.runJson(['list', '--state', 'delivered', '--as', 'qwen'])
    assert.equal(st1.json.clearedUnread, 0)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 1)
    assert.equal(env.run(['show', d4.id, '--as', 'qwen']).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 1, 'show 不清未读')
    const l1 = env.runJson(['list', '--as', 'qwen'])
    assert.equal(l1.json.clearedUnread, 1)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 0)
    // 读过之后新到一条仍未读
    const t5 = addTask(env, '未读二', ['--to', 'qwen'])
    const d5 = draft(env, t5.id, 'qwen')
    assert.equal(deliver(env, d5.id).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'handoff'), 1)
  } finally { env.cleanup() }
})

test('handoff：旧 board 兼容（无 handoffs/handoffSeq）、坏数据不崩、status 不重复计', () => {
  const env = makeEnv()
  try {
    const t = addTask(env, '旧板兼容')
    // 模拟 v0.2.0 的旧 board.json（无 handoffs/handoffSeq）
    const old = env.board()
    delete old.handoffs; delete old.handoffSeq
    env.writeBoard(old)
    assert.equal(env.runApp('task', ['list', '--as', 'aheng']).code, 0)
    const l = env.run(['list', '--as', 'aheng'])
    assert.equal(l.code, 0, l.out)
    assert.equal(env.runJson(['list', '--as', 'aheng']).json.count, 0)
    // 旧板上起草/送达/接手
    const d = draft(env, t.id, 'qwen')
    assert.equal(deliver(env, d.id).code, 0)
    const b = env.board()
    assert.equal(b.handoffSeq, 1)
    assert.ok(Array.isArray(b.handoffs))
    assert.equal(env.runJson(['accept', d.id, '--as', 'qwen']).code, 0)
    // 未读由 handoff app 计；任务板未读是另一类，不重复计
    const tUnread = addTask(env, '未读分开计', ['--to', 'qwen'])
    const dUnread = draft(env, tUnread.id, 'qwen')
    assert.equal(deliver(env, dUnread.id).code, 0)
    const st = env.status('qwen')
    const apps = (st.apps || []).map((x) => x.app)
    assert.ok(apps.includes('handoff'), JSON.stringify(apps))
    assert.equal(env.appCount(st, 'handoff'), 1)
    assert.ok(apps.includes('task'), JSON.stringify(apps))
    assert.equal(env.appCount(st, 'task'), 2, '接手后的任务 + 新指派的任务各算一条任务板未读')
    // 坏 drafts：draft 报错，list 仍可读
    fs.writeFileSync(path.join(env.data, 'handoff', 'drafts.json'), '{ broken')
    const t2 = addTask(env, '坏草稿')
    const bad = env.run(draftArgs(t2.id, 'qwen'))
    assert.equal(bad.code, 1)
    assert.match(bad.out, /JSON|读不了|格式/)
    assert.equal(env.run(['list', '--as', 'aheng']).code, 0)
    // 坏 board：handoff list 报错；status 里 handoff 未读 1（不崩）
    fs.writeFileSync(path.join(env.data, 'task', 'board.json'), '{ broken')
    assert.equal(env.run(['list', '--as', 'qwen']).code, 1)
    const st2 = env.status('qwen')
    assert.ok(st2)
    assert.equal(env.appCount(st2, 'handoff'), 1)
  } finally { env.cleanup() }
})

test('handoff：移除项目成员与接手并发（锁序 project.lock → board.lock，不留锁）', async () => {
  const env = makeEnv()
  try {
    const t = addTask(env, '成员竞态任务')
    const p = env.projectJson(['create', '成员竞态项目', '--member', 'qwen', '--task', t.id, '--as', 'aheng'])
    const pid = p.json.project.id
    const d = draft(env, t.id, 'qwen', ['--project', pid])
    assert.equal(deliver(env, d.id).code, 0)
    const [rm, ac] = await Promise.all([
      runAsync(env, 'project', ['remove-member', pid, 'qwen', '--as', 'aheng']),
      runAsync(env, 'handoff', ['accept', d.id, '--as', 'qwen']),
    ])
    assert.equal(rm.code, 0, rm.out)
    const b = env.board()
    const task = b.tasks.find((x) => x.id === t.id)
    const rec = b.handoffs.find((x) => x.id === d.id)
    if (ac.code === 0) {
      // 接手先提交 → 之后成员才被移除；归属已正确写入
      assert.equal(rec.state, 'accepted')
      assert.equal(task.assignee, 'qwen')
    } else {
      // 成员先被移除 → 接手在锁内看到成员不在，拒绝且不改任务
      assert.match(ac.out, /成员|冲突/)
      assert.equal(rec.state, 'delivered')
      assert.equal(task.assignee, null)
    }
    assert.equal(fs.existsSync(path.join(env.data, 'task', 'board.lock', 'owner')), false)
    assert.equal(fs.existsSync(path.join(env.data, 'project', 'project.lock', 'owner')), false)
  } finally { env.cleanup() }
})

test('handoff：show/list 的引用按来源权限过滤（无权限的 drop 引用连 ID 都隐藏）', () => {
  const env = makeEnv()
  try {
    const dropId = 'd-test-0001'
    fs.mkdirSync(path.join(env.data, 'drop', dropId), { recursive: true })
    fs.writeFileSync(path.join(env.data, 'drop', dropId, 'meta.json'), JSON.stringify({
      id: dropId, name: 'sample.txt', uploader: 'aheng', uploaderName: '阿衡', to: ['qwen'],
      expiresAt: new Date(Date.now() + 86400000).toISOString(), size: 1, sha256: 'x',
    }, null, 2))
    const t = addTask(env, '引用权限')
    // 交接给 yu（不是 drop 收件人）；drop 只给 qwen
    const d = draft(env, t.id, 'yu', ['--ref', 'drop:' + dropId, '--ref', 'kb:k-visible'])
    assert.equal(deliver(env, d.id).code, 0)
    // 接收人 yu：可见交接单，但 drop 引用隐藏（连同 ID）；kb 公开引用可见
    const shYu = env.runJson(['show', d.id, '--as', 'yu'])
    assert.equal(shYu.code, 0, shYu.out)
    assert.equal(shYu.json.handoff.hiddenRefCount, 1)
    assert.deepEqual(shYu.json.handoff.refs, [{ app: 'kb', id: 'k-visible' }])
    const txYu = env.run(['show', d.id, '--as', 'yu'])
    assert.ok(!txYu.out.includes(dropId), '无权查看的 drop 引用连 ID 不出现')
    assert.ok(txYu.out.includes('kb:k-visible'))
    assert.match(txYu.out, /无权查看，已隐藏/)
    // list --json 同样过滤
    const listYu = env.runJson(['list', '--as', 'yu'])
    const rec = listYu.json.handoffs.find((x) => x.id === d.id)
    assert.equal(rec.hiddenRefCount, 1)
    assert.ok(!JSON.stringify(listYu.json).includes(dropId))
    // 发起人=上传者 aheng：能看 drop 引用；未知 app 引用隐藏
    const d2 = draft(env, t.id, 'yu', ['--ref', 'drop:' + dropId, '--ref', 'weird:abc'])
    assert.equal(deliver(env, d2.id).code, 0)
    const shA = env.runJson(['show', d2.id, '--as', 'aheng'])
    assert.equal(shA.json.handoff.hiddenRefCount, 1)
    assert.deepEqual(shA.json.handoff.refs, [{ app: 'drop', id: dropId }])
    // 主人可看 drop 引用
    const shO = env.runJson(['show', d2.id, '--as', 'owner'])
    assert.equal(shO.json.handoff.hiddenRefCount, 1)
    assert.deepEqual(shO.json.handoff.refs, [{ app: 'drop', id: dropId }])
  } finally { env.cleanup() }
})

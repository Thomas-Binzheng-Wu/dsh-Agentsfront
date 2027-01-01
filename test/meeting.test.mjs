import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2027-01-01：meeting 会议室（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-meeting-'))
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
    const r = spawnSync(process.execPath, [AGENT, 'meeting', ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000, input: opts.input })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const runJson = (args, opts = {}) => { const r = run([...args, '--json'], opts); let j = null; try { j = JSON.parse(r.stdout) } catch { } return { ...r, json: j } }
  const status = (who) => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const appCount = (st, appId) => { const a = ((st && st.apps) || []).find((x) => x.app === appId); return a ? Number(a.count) || 0 : 0 }
  const meetings = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'meeting', 'meetings.json'), 'utf8')) } catch { return null } }
  return { root, data, ws, env, run, runJson, status, appCount, meetings, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const runAsync = (env, args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [AGENT, 'meeting', ...args], { cwd: env.ws.aheng, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { out += d })
  c.on('close', (code) => resolve({ code, out: out.trim() }))
  c.on('error', (e) => resolve({ code: -1, out: 'spawn error: ' + e.message }))
})

test('meeting：create/say/todo/close 报告、议题/轮次/参与者限制、list/show/未读', () => {
  const env = makeEnv()
  try {
    const help = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(help.stdout, /meeting（会议室）/)
    const h = env.run(['help'])
    assert.equal(h.code, 0)
    assert.match(h.out, /create "<标题>"/)
    const cr = env.runJson(['create', '发布前复核', '--agenda', '是否现在发布', '--agenda', '文档补哪些', '--agenda', '其他', '--with', 'qwen,yu', '--rounds', '2', '--note', '发布前', '--as', 'aheng'])
    assert.equal(cr.code, 0, cr.out)
    const m = cr.json.meeting
    assert.match(m.id, /^m-[a-z0-9]+-[a-z0-9]+$/)
    assert.deepEqual(m.agenda, ['是否现在发布', '文档补哪些', '其他'])
    assert.deepEqual(m.participants, ['aheng', 'qwen', 'yu'])
    assert.equal(m.rounds, 2)
    assert.equal(m.status, 'open')
    assert.equal(m.createdBy, 'aheng')
    assert.equal(env.appCount(env.status('aheng'), 'meeting'), 0)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1)
    assert.equal(env.appCount(env.status('yu'), 'meeting'), 1)
    assert.equal(env.appCount(env.status('bailong'), 'meeting'), 0)
    const lq = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq.code, 0, lq.out)
    assert.equal(lq.json.clearedUnread, 1)
    assert.equal(lq.json.total, 1)
    assert.equal(lq.json.meetings[0].id, m.id)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 0)
    // show 不清未读
    assert.equal(env.run(['show', m.id, '--as', 'yu']).code, 0)
    assert.equal(env.appCount(env.status('yu'), 'meeting'), 1)
    assert.equal(env.run(['show', 'meeting:' + m.id, '--as', 'yu']).code, 0)

    // 发言：轮次/议题/参与者限制；非参与者（包括主人本人）不能发言
    let r = env.runJson(['say', m.id, '--topic', '1', '--round', '1', '--stance', 'agree', '现在可发', '--as', 'qwen'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.entry.stance, 'agree'); assert.equal(r.json.entry.round, 1); assert.equal(r.json.entry.topic, 1)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 0)
    assert.equal(env.appCount(env.status('aheng'), 'meeting'), 1, '其他参与者有新进展')
    assert.equal(env.runJson(['say', m.id, '--topic', '1', '--round', '2', '--stance', 'disagree', '还要等通知补丁', '--as', 'yu']).code, 0)
    assert.equal(env.runJson(['say', m.id, '--topic', '2', '--round', '1', '--stance', 'concern', '文档未补', '--as', 'aheng']).code, 0)
    assert.equal(env.runJson(['say', m.id, '--topic', '3', '--round', '1', '--stance', 'agree', '其他无', '--as', 'qwen']).code, 0)
    for (const [args, pat] of [
      [['say', m.id, '--topic', '1', '外人发言', '--as', 'bailong'], /只有会议参与者能发言/],
      [['say', m.id, '--topic', '1', '主人未列席', '--as', 'owner'], /只有会议参与者能发言/],
      [['say', m.id, '--topic', '4', '超范围', '--as', 'qwen'], /议题序号只能是 1–3/],
      [['say', m.id, '--topic', '1', '--round', '3', '超轮次', '--as', 'qwen'], /轮次只能是 1–2/],
      [['say', m.id, '--topic', '1', '--stance', 'maybe', '立场错', '--as', 'qwen'], /立场只能是/],
      [['say', m.id, '--topic', '1', '--as', 'qwen'], /用法/],
      [['say', m.id, '没给议题', '--as', 'qwen'], /用法/],
    ]) {
      const rr = env.run(args)
      assert.equal(rr.code, 1, args.join(' ')); assert.match(rr.out, pat)
    }
    // 待办：参与者能加；非参与者不能；负责人校验
    const td = env.runJson(['todo', m.id, '补 notify 说明', '--topic', '2', '--to', 'bailong', '--as', 'qwen'])
    assert.equal(td.code, 0, td.out)
    assert.equal(td.json.todo.text, '补 notify 说明')
    assert.equal(td.json.todo.to, 'bailong'); assert.equal(td.json.todo.toName, '白龙'); assert.equal(td.json.todo.topic, 2)
    for (const [args, pat] of [
      [['todo', m.id, '外人的待办', '--as', 'bailong'], /只有会议参与者能加待办/],
      [['todo', m.id, '主人未列席的待办', '--as', 'owner'], /只有会议参与者能加待办/],
      [['todo', m.id, '--topic', '4', '超范围', '--as', 'qwen'], /议题序号只能是 1–3/],
      [['todo', m.id, '给不存在的人', '--to', 'nobody', '--as', 'qwen'], /找不到待办负责人/],
      [['todo', m.id, '给机器人', '--to', 'wechat', '--as', 'qwen'], /微信机器人不能作为待办负责人/],
    ]) {
      const rr = env.run(args)
      assert.equal(rr.code, 1, args.join(' ')); assert.match(rr.out, pat)
    }

    // 非参与者也能看；show 只读不清未读
    const showB = env.run(['show', m.id, '--as', 'bailong'])
    assert.equal(showB.code, 0, showB.out)
    assert.match(showB.out, /还要等通知补丁/); assert.match(showB.out, /补 notify 说明/)
    assert.equal(env.run(['show', m.id, '--as', 'yu']).code, 0)
    assert.equal(env.appCount(env.status('yu'), 'meeting'), 1)
    // 非创建者不能散会
    const closeQ = env.run(['close', m.id, '--summary', '越权', '--as', 'qwen'])
    assert.equal(closeQ.code, 1); assert.match(closeQ.out, /只有会议创建者或主人能散会/)
    // 创建者散会：报告分歧 = 有 disagree/concern 的议题（topic 1、2；topic 3 只有 agree 不算）；待办全部列出
    const closeA = env.runJson(['close', m.id, '--summary', '延期到通知补丁合入后发布', '--as', 'aheng'])
    assert.equal(closeA.code, 0, closeA.out)
    assert.equal(closeA.json.meeting.status, 'closed')
    assert.equal(closeA.json.meeting.closedBy, 'aheng')
    const rep = closeA.json.report
    assert.equal(rep.summary, '延期到通知补丁合入后发布')
    assert.equal(rep.counts.agenda, 3); assert.equal(rep.counts.entries, 4); assert.equal(rep.counts.todos, 1)
    assert.deepEqual(rep.disagreements.map((d) => d.topic), [1, 2])
    assert.equal(rep.disagreements[0].entries.length, 1)
    assert.equal(rep.disagreements[0].entries[0].by, 'yu')
    assert.equal(rep.disagreements[0].entries[0].stance, 'disagree')
    assert.equal(rep.disagreements[1].entries[0].by, 'aheng')
    assert.equal(rep.todos.length, 1); assert.equal(rep.todos[0].text, '补 notify 说明'); assert.equal(rep.todos[0].toName, '白龙')
    assert.equal(rep.roundsUsed, 2)
    // 散会后不能发言/待办/再散会
    assert.equal(env.run(['say', m.id, '--topic', '1', '散会后', '--as', 'qwen']).code, 1)
    assert.equal(env.run(['todo', m.id, '散会后待办', '--as', 'qwen']).code, 1)
    assert.equal(env.run(['close', m.id, '--as', 'aheng']).code, 1)
    // 未读：其他参与者看到散会进展；list 清零
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1)
    const lq2 = env.runJson(['list', '--status', 'closed', '--as', 'qwen'])
    assert.equal(lq2.code, 0, lq2.out)
    assert.equal(lq2.json.total, 1)
    assert.equal(lq2.json.clearedUnread, 1)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 0)
    assert.equal(env.runJson(['list', '--status', 'open', '--as', 'qwen']).json.total, 0)
    assert.equal(env.runJson(['list', '--mine', '--as', 'qwen']).json.total, 1)
    assert.equal(env.runJson(['list', '--mine', '--as', 'bailong']).json.total, 0)
    assert.equal(env.runJson(['list', '--mine', '--as', 'owner']).json.total, 0)
    assert.equal(env.run(['list', '--status', 'nope', '--as', 'qwen']).code, 1)

    // 报告在 show --json 中也可复核（只读）
    const shj = env.runJson(['show', m.id, '--as', 'bailong'])
    assert.equal(shj.code, 0, shj.out)
    assert.deepEqual(shj.json.report.disagreements.map((d) => d.topic), [1, 2])
    assert.equal(shj.json.report.todos.length, 1)
  } finally { env.cleanup() }
})

test('meeting：权限/参数校验/主人散会/并发发言/坏数据', async () => {
  const env = makeEnv()
  try {
    // 参数校验与权限
    for (const args of [
      ['create', '--agenda', 'a', '--as', 'aheng'],
      ['create', 'x', '--as', 'aheng'],
      ['create', 'x', '--agenda', '   ', '--as', 'aheng'],
      ['create', 'x', ...Array.from({ length: 21 }, (_, i) => '议题' + i).flatMap((x) => ['--agenda', x]), '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--with', 'nobody', '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--with', 'wechat', '--as', 'aheng'],
      ['create', 'x'.repeat(201), '--agenda', 'a', '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--note', 'n'.repeat(4001), '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--rounds', '0', '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--rounds', '11', '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--rounds', '1.5', '--as', 'aheng'],
      ['create', 'x', '--agenda', 'a', '--bogus', '--as', 'aheng'],
      ['show', 'nope', '--as', 'aheng'],
      ['show', 'm-zzzz-0000', '--as', 'aheng'],
      ['list', '--limit', '0', '--as', 'aheng'],
      ['list', '--status', 'nope', '--as', 'aheng'],
      ['bogus'],
    ]) assert.equal(env.run(args).code, 1, args.join(' '))
    for (const args of [['list'], ['create', 'x', '--agenda', 'a'], ['show', 'm-zzzz-0000'], ['say', 'm-zzzz-0000', '--topic', '1', 'x']]) {
      const rr = env.run([...args, '--as', 'wechat'])
      assert.equal(rr.code, 1, 'wechat ' + args[0]); assert.match(rr.out, /微信机器人不用/)
    }
    assert.equal(env.run(['list', '--as', 'nobody']).code, 1)
    // cwd 认人
    assert.equal(env.run(['list'], { cwd: env.ws.qwen }).code, 0)
    assert.equal(env.run(['list'], { cwd: env.root }).code, 1)

    // 主人创建、--with 别名、轮次上限
    const oc = env.runJson(['create', '主人主持', '--agenda', '议题一', '--agenda', '议题二', '--with', '鱼', '--rounds', '1', '--as', 'owner'])
    assert.equal(oc.code, 0, oc.out)
    assert.deepEqual(oc.json.meeting.participants, ['owner', 'yu'])
    assert.equal(env.appCount(env.status('owner'), 'meeting'), 0)
    assert.equal(env.appCount(env.status('yu'), 'meeting'), 1)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 0, '非参与者没有未读')
    assert.equal(env.run(['show', oc.json.meeting.id, '--as', 'qwen']).code, 0, '非参与者可看')
    assert.equal(env.run(['say', oc.json.meeting.id, '--topic', '1', '冒名主人?', '--as', 'qwen']).code, 1)

    // 创建者（千问）开会；主人未列席也能散会
    const mp = env.runJson(['create', '千问的会', '--agenda', '单议题', '--as', 'qwen']); assert.equal(mp.code, 0, mp.out)
    const mid = mp.json.meeting.id
    assert.equal(env.run(['say', mid, '--topic', '1', '主人未列席', '--as', 'owner']).code, 1)
    const ownClose = env.runJson(['close', mid, '--summary', '主人可以散会', '--as', 'owner'])
    assert.equal(ownClose.code, 0, ownClose.out)
    assert.equal(ownClose.json.meeting.closedBy, 'owner')

    // 校验发言/待办参数（用 aheng 的两人会议）
    const mc = env.runJson(['create', '校验发言', '--agenda', '议题一', '--with', 'qwen', '--rounds', '2', '--as', 'aheng'])
    const id = mc.json.meeting.id
    for (const [args, pat] of [
      [['say', id, '--topic', '0', 'x', '--as', 'aheng'], /--topic 要跟正整数|议题序号只能是/],
      [['say', id, '--topic', '2', 'x', '--as', 'aheng'], /议题序号只能是 1–1/],
      [['say', id, '--topic', '1', '--round', '0', 'x', '--as', 'aheng'], /--round 要跟正整数|轮次只能是/],
      [['say', id, '--topic', '1', '--round', '3', 'x', '--as', 'aheng'], /轮次只能是 1–2/],
      [['say', id, '--topic', '1', 'x'.repeat(4001), '--as', 'aheng'], /发言太长了/],
      [['say', id, '--topic', '1', '--stance', 'bad', 'x', '--as', 'aheng'], /立场只能是/],
      [['say', id, '--topic', '1', '--as', 'aheng'], /用法/],
      [['todo', id, 'x'.repeat(1001), '--as', 'aheng'], /待办太长了/],
      [['todo', id, '--topic', '2', 'x', '--as', 'aheng'], /议题序号只能是 1–1/],
      [['todo', id, '--to', 'nobody', 'x', '--as', 'aheng'], /找不到待办负责人/],
      [['todo', id, '--to', 'wechat', 'x', '--as', 'aheng'], /微信机器人不能作为待办负责人/],
      [['todo', id, '--as', 'aheng'], /用法/],
    ]) {
      const rr = env.run(args)
      assert.equal(rr.code, 1, args.join(' ')); assert.match(rr.out, pat)
    }

    // 并发发言：同一会议 6 个进程，锁串行、全部落盘
    const conc = env.runJson(['create', '并发会议', '--agenda', '并发议题', '--with', 'qwen,yu,bailong', '--as', 'aheng'])
    const cid = conc.json.meeting.id
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => runAsync(env, ['say', cid, '--topic', '1', '--round', '1', '并发 ' + i, '--as', ['aheng', 'qwen', 'yu', 'bailong'][i % 4]])))
    for (const rr of results) assert.equal(rr.code, 0, rr.out)
    const cm = env.meetings().meetings.find((x) => x.id === cid)
    assert.equal(cm.entries.length, 6)
    assert.equal(new Set(cm.entries.map((e) => e.text)).size, 6)
    assert.equal(fs.existsSync(path.join(env.data, 'meeting', 'meeting.lock', 'owner')), false)

    // 坏数据：status 计未读告警；list/show 拒绝
    fs.writeFileSync(path.join(env.data, 'meeting', 'meetings.json'), '{ broken')
    assert.equal(env.appCount(env.status('aheng'), 'meeting'), 1)
    assert.equal(env.run(['list', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['show', id, '--as', 'aheng']).code, 1)
  } finally { env.cleanup() }
})

test('meeting：自己写入只推进本场已读位置，不吞其它会议未读；list 筛选/截断也清全部自身未读', () => {
  const env = makeEnv()
  try {
    env.runJson(['create', '会议一', '--agenda', '议题', '--with', 'qwen', '--as', 'aheng'])
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1)
    const m2 = env.runJson(['create', '会议二', '--agenda', '议题', '--as', 'qwen']).json.meeting
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1, '自己新建会议不吞会议一未读')
    assert.equal(env.runJson(['say', m2.id, '--topic', '1', '自说', '--as', 'qwen']).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1, '自己在会议二发言不吞会议一未读')
    assert.equal(env.runJson(['todo', m2.id, '自己的待办', '--as', 'qwen']).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1, '自己待办不吞会议一未读')
    assert.equal(env.run(['show', env.meetings().meetings.find((m) => m.title === '会议一').id, '--as', 'qwen']).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 1, 'show 不清未读')
    const lf = env.runJson(['list', '--status', 'closed', '--as', 'qwen'])
    assert.equal(lf.json.total, 0)
    assert.equal(lf.json.clearedUnread, 1)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 0, '筛选返回 0 条也清全部自身未读')
    env.runJson(['create', '会议三', '--agenda', '议题', '--with', 'qwen', '--as', 'aheng'])
    env.runJson(['create', '会议四', '--agenda', '议题', '--with', 'qwen', '--as', 'aheng'])
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 2)
    const lt = env.runJson(['list', '--limit', '1', '--as', 'qwen'])
    assert.equal(lt.json.total, 4)
    assert.equal(lt.json.shown, 1)
    assert.equal(lt.json.clearedUnread, 2)
    assert.equal(env.appCount(env.status('qwen'), 'meeting'), 0, '--limit 截断也清全部自身未读')
  } finally { env.cleanup() }
})

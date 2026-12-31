import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// v0.3.0 第二步：watch + notify 首轮（task blocked + DSH 主会话；隔离 AGENTS_FRONT_DATA + 临时 dsh-collab inbox 模拟桥）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-notify-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), yu: path.join(root, 'ws-yu'), wechat: path.join(root, 'ws-wechat') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  const accounts = [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, sessionId: 'session-main-aheng', transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, sessionId: 'session-main-qwen', transport: { kind: 'dsh' } },
    { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: ws.yu, sessionId: 'session-main-yu', transport: { kind: 'dsh' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ]
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts }, null, 2))
  const collab = path.join(data, 'collab')
  fs.mkdirSync(collab, { recursive: true })
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ version: 1, rooms: [{ id: 'default', name: '群聊', members: [] }] }, null, 2))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const runApp = (app, args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, app, ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const runJson = (app, args) => {
    const r = runApp(app, [...args, '--json'])
    let j = null
    try { j = JSON.parse(r.stdout) } catch { }
    return { ...r, json: j }
  }
  const watch = (args) => runApp('watch', args)
  const watchJson = (args) => runJson('watch', args)
  const notify = (args) => runApp('notify', args)
  const notifyJson = (args) => runJson('notify', args)
  const task = (args) => runApp('task', args)
  const taskJson = (args) => runJson('task', args)
  const status = (who) => {
    const r = runApp('status', ['--as', who, '--json'])
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const appCount = (st, appId) => { const a = ((st && st.apps) || []).find((x) => x.app === appId); return a ? Number(a.count) || 0 : 0 }
  const inboxEntries = () => {
    try { return fs.readFileSync(path.join(collab, 'inbox.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
  }
  const notifyState = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'notify', 'state.json'), 'utf8')) } catch { return null } }
  const writeNotifyState = (s) => { fs.mkdirSync(path.join(data, 'notify'), { recursive: true }); fs.writeFileSync(path.join(data, 'notify', 'state.json'), JSON.stringify(s, null, 2)) }
  const startWork = (who, label = 'test-turn') => {
    const r = runJson('presence', ['hook', 'start', '--as', who, '--ttl', '10m', '--label', label])
    assert.equal(r.code, 0, r.out)
    assert.ok(r.json && r.json.lease && r.json.lease.id, 'hook start should return a lease id: ' + r.out)
    return r.json.lease.id
  }
  const endWork = (who, leaseId) => {
    const r = runJson('presence', ['hook', 'end', leaseId, '--as', who])
    assert.equal(r.code, 0, r.out)
    return r
  }
  const setIdle = (who) => { const lease = startWork(who); endWork(who, lease) }
  const setBusy = (who) => startWork(who)
  return { root, data, ws, env, runApp, runJson, watch, watchJson, notify, notifyJson, task, taskJson, status, appCount, inboxEntries, notifyState, writeNotifyState, startWork, endWork, setIdle, setBusy, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function subscribeWake(env, who = 'aheng', wake = true) {
  const args = ['add', 'task', ...(wake ? ['--wake'] : []), '--as', who]
  const r = env.watchJson(args)
  assert.equal(r.code, 0, r.out)
  return r.json.subscription
}

test('watch：默认 wake=false、显式开启、暂停/恢复、退订；不产生未读；账号限制', () => {
  const env = makeEnv()
  try {
    const help = env.watch(['help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /add <来源> \[--wake\]/)
    const top = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(top.stdout, /watch（事件订阅）/)
    assert.match(top.stdout, /notify（通知中心）/)

    const add = env.watchJson(['add', 'task', '--as', 'aheng'])
    assert.equal(add.code, 0, add.out)
    assert.equal(add.json.subscription.source, 'task')
    assert.equal(add.json.subscription.wake, false)
    assert.equal(add.json.subscription.paused, false)
    const l1 = env.watchJson(['list', '--as', 'aheng'])
    assert.equal(l1.json.count, 1)
    assert.equal(l1.json.subscriptions[0].wake, false)
    // 显式开启/关闭/暂停/恢复
    assert.equal(env.watchJson(['on', 'task', '--as', 'aheng']).json.subscription.wake, true)
    assert.equal(env.watchJson(['off', 'task', '--as', 'aheng']).json.subscription.wake, false)
    assert.equal(env.watchJson(['pause', 'task', '--as', 'aheng']).json.subscription.paused, true)
    assert.equal(env.watchJson(['resume', 'task', '--as', 'aheng']).json.subscription.paused, false)
    assert.equal(env.watchJson(['rm', 'task', '--as', 'aheng']).json.removed, true)
    assert.equal(env.watchJson(['list', '--as', 'aheng']).json.count, 0)
    // 参数/账号限制
    assert.equal(env.watch(['add', 'bogus', '--as', 'aheng']).code, 1)
    assert.equal(env.watch(['on', 'task', '--as', 'aheng']).code, 1, '未订阅不能 on')
    assert.equal(env.watch(['add', 'task', '--as', 'wechat']).code, 1)
    assert.equal(env.watch(['add', 'task', '--as', 'owner']).code, 1)
    // 不产生未读：status 里没有 watch/notify
    const st = env.status('aheng')
    assert.equal(env.appCount(st, 'watch'), 0)
    assert.equal(env.appCount(st, 'notify'), 0)
  } finally { env.cleanup() }
})

test('notify：空闲 blocked 立即一次唤醒（inbox）→ list 读取即读 → 重复 blocked 不重醒 → 解除后再阻塞可再醒', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', true)
    const t = env.taskJson(['add', '复核任务', '--to', 'qwen', '--as', 'aheng']).json.task
    const bl = env.taskJson(['blocked', t.id, '--reason', '缺样本', '--as', 'qwen'])
    assert.equal(bl.code, 0, bl.out)
    // 写后立即评估：不等 sweep / clock
    let inbox = env.inboxEntries()
    assert.equal(inbox.length, 1, 'blocked 返回后应已入队一条唤醒')
    const entry = inbox[0]
    assert.match(entry.id, /^notify-wake-/)
    assert.equal(entry.room, 'owner-to-aheng')
    assert.equal(entry.expected.account, 'aheng')
    assert.equal(entry.expected.member.sessionId, 'session-main-aheng')
    assert.match(entry.text, /通知唤醒/)
    assert.match(entry.text, /notify list --as aheng/)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].items.length, 1)
    assert.equal(st.wakes[0].items[0].taskId, t.id)
    assert.equal(st.wakes[0].items[0].episode, st.wakes[0].items[0].episode)
    // 非订阅账号 list 为空，不报错
    const ly = env.notifyJson(['list', '--as', 'yu'])
    assert.equal(ly.code, 0, ly.out)
    assert.equal(ly.json.count, 0)
    assert.equal(ly.json.subscribed, false)
    // 读取：当前事项 + 把打开的唤醒标为已读
    const l1 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l1.code, 0, l1.out)
    assert.equal(l1.json.count, 1)
    assert.equal(l1.json.items[0].taskId, t.id)
    assert.equal(l1.json.items[0].reason, '缺样本')
    assert.ok(l1.json.wake)
    assert.equal(l1.json.wake.state, 'read')
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'read')
    // 再读：事项仍在（阻塞未解除），但没有打开的唤醒
    const l2 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l2.json.count, 1)
    assert.equal(l2.json.wake, null)
    // 同一阻塞重复上报：不再醒（已读且 episode 未变）
    const bl2 = env.taskJson(['blocked', t.id, '--reason', '再报一次', '--as', 'qwen'])
    assert.equal(bl2.code, 0, bl2.out)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    // 解除（reopen）→ 再阻塞：新 episode → 可再醒
    assert.equal(env.taskJson(['reopen', t.id, '--as', 'qwen']).code, 0)
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 0)
    const bl3 = env.taskJson(['blocked', t.id, '--reason', '又缺样本', '--as', 'qwen'])
    assert.equal(bl3.code, 0, bl3.out)
    inbox = env.inboxEntries()
    assert.equal(inbox.length, 2)
    st = env.notifyState()
    assert.equal(st.wakes.length, 2)
    assert.equal(st.wakes[1].state, 'enqueued')
    assert.notEqual(st.wakes[1].items[0].episode, st.wakes[0].items[0].episode)
    // show 权限：本人/主人可看，第三人不行；只读
    const wid = st.wakes[1].id
    assert.equal(env.notify(['show', wid, '--as', 'aheng']).code, 0)
    assert.equal(env.notify(['show', wid, '--as', 'owner']).code, 0)
    assert.equal(env.notify(['show', wid, '--as', 'yu']).code, 1)
    assert.equal(env.notifyState().wakes[1].state, 'enqueued', 'show 不改状态')
    // 未读归任务板；notify/watch 不新增未读；唤醒不写私聊记录
    const stStatus = env.status('aheng')
    const apps = (stStatus.apps || []).map((x) => x.app)
    const taskApp = (stStatus.apps || []).find((x) => x.app === 'task')
    assert.ok(taskApp && Number(taskApp.count) > 0, '任务板未读仍在')
    assert.ok(!apps.includes('notify'))
    assert.ok(!apps.includes('watch'))
    assert.equal(fs.existsSync(path.join(env.data, 'wechat', 'dm')), false, '唤醒不写私聊记录')
    // bridge 不能用 notify list
    assert.equal(env.notify(['list', '--as', 'wechat']).code, 1)
  } finally { env.cleanup() }
})

test('notify 场景①：空闲三批进度更新后，同一阻塞重复上报只醒一次', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', true)
    const t = env.taskJson(['add', '进度任务', '--to', 'aheng', '--as', 'aheng']).json.task
    // 三批纯进度更新（不产生 blocked）：不唤醒
    for (let i = 0; i < 3; i++) {
      const r = env.taskJson(['assign', t.id, 'aheng', '--as', 'aheng'])
      assert.equal(r.code, 0, r.out)
      assert.equal(env.inboxEntries().length, 0, '进度更新不唤醒')
      assert.equal(env.notifyState().wakes.length, 0)
    }
    // 同一阻塞重复上报（同 episode）：未读前合并，只有一次唤醒
    for (const reason of ['缺人', '还缺人', '再等等']) {
      assert.equal(env.taskJson(['blocked', t.id, '--reason', reason, '--as', 'aheng']).code, 0)
    }
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    // 读取后再次重复上报同一阻塞：仍不重醒
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 1)
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '第四次报', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
  } finally { env.cleanup() }
})

test('notify 场景②：忙时阻塞在空闲前解除则不醒；忙时阻塞仍有效则空闲补查醒一次', () => {
  const env = makeEnv()
  try {
    subscribeWake(env, 'aheng', true)
    const lease = env.setBusy('aheng')
    const t1 = env.taskJson(['add', '忙时任务', '--to', 'aheng', '--as', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t1.id, '--reason', '缺资料', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 0, '忙时不投递')
    assert.equal(env.notifyState().wakes.length, 0)
    // 空闲前解除
    assert.equal(env.taskJson(['reopen', t1.id, '--as', 'aheng']).code, 0)
    env.endWork('aheng', lease)
    const sw1 = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw1.code, 0, sw1.out)
    assert.equal(env.inboxEntries().length, 0, '解除后空闲不唤醒')
    assert.equal(env.notifyState().wakes.length, 0)
    // 忙时阻塞，空闲时仍有效 → 补查醒一次
    const lease2 = env.setBusy('aheng')
    const t2 = env.taskJson(['add', '忙时仍有效', '--to', 'aheng', '--as', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t2.id, '--reason', '仍缺资料', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 0)
    env.endWork('aheng', lease2)
    const sw2 = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw2.code, 0, sw2.out)
    assert.equal(env.inboxEntries().length, 1, '空闲后补查唤醒一次')
    assert.equal(env.notifyState().wakes.length, 1)
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    // 再 sweep 不重发
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
  } finally { env.cleanup() }
})

test('notify 场景③⑤：两项阻塞合并一次唤醒且两项可见；解除一项后只报剩余一项', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', true)
    const t1 = env.taskJson(['add', '阻塞一', '--to', 'aheng', '--as', 'aheng']).json.task
    const t2 = env.taskJson(['add', '阻塞二', '--to', 'aheng', '--as', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t1.id, '--reason', '缺A', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.taskJson(['blocked', t2.id, '--reason', '缺B', '--as', 'aheng']).code, 0)
    // 打开唤醒未读：合并更新 items，不新增唤醒
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.deepEqual(st.wakes[0].items.map((x) => x.taskId).sort(), [t1.id, t2.id].sort())
    assert.equal(env.inboxEntries().length, 1)
    // 拉取：两项都可见；唤醒标为已读
    const l1 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l1.json.count, 2)
    assert.deepEqual(l1.json.items.map((x) => x.taskId).sort(), [t1.id, t2.id].sort())
    assert.equal(l1.json.wake.state, 'read')
    // 解除一项：只剩剩余一项可报（不新唤醒）
    assert.equal(env.taskJson(['reopen', t1.id, '--as', 'aheng']).code, 0)
    const l2 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l2.json.count, 1)
    assert.equal(l2.json.items[0].taskId, t2.id)
    assert.equal(l2.json.wake, null)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    // 再解除剩余一项：没有待办
    assert.equal(env.taskJson(['reopen', t2.id, '--as', 'aheng']).code, 0)
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 0)
  } finally { env.cleanup() }
})

test('notify：默认 wake=false 不唤醒 → watch on 后补查才醒；pause 时不新唤醒、resume 后补查醒', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', false) // 默认 wake=false
    const t1 = env.taskJson(['add', '默认不醒', '--to', 'qwen', '--as', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t1.id, '--reason', '缺X', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 0)
    assert.equal(env.notifyState().wakes.length, 0)
    // 任务板红点仍在（默认只亮红点）
    assert.ok(env.appCount(env.status('aheng'), 'task') > 0)
    // 明确开启 wake：之前未读过的阻塞在下一次补查时唤醒一次
    assert.equal(env.watchJson(['on', 'task', '--as', 'aheng']).json.subscription.wake, true)
    const sw = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw.code, 0, sw.out)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    // 先读掉第一个唤醒（t1 已读但仍 blocked）
    const l1 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l1.json.count, 1)
    assert.equal(l1.json.wake.state, 'read')
    // 暂停：新的阻塞不唤醒
    assert.equal(env.watchJson(['pause', 'task', '--as', 'aheng']).json.subscription.paused, true)
    const t2 = env.taskJson(['add', '暂停期阻塞', '--to', 'qwen', '--as', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t2.id, '--reason', '缺Y', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    // 恢复后补查：新的阻塞可醒（旧唤醒已读，t1 已读不重复；t2 未读）
    assert.equal(env.watchJson(['resume', 'task', '--as', 'aheng']).json.subscription.paused, false)
    assert.equal(env.notifyJson(['sweep', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 2)
    const st = env.notifyState()
    assert.equal(st.wakes.length, 2)
    const last = st.wakes[1]
    assert.deepEqual(last.items.map((x) => x.taskId).sort(), [t1.id, t2.id].sort(), '打开唤醒包含当前全部有效项')
  } finally { env.cleanup() }
})

test('notify：投递明确失败留诊断、补查可重试；unknown 不自动重发；入队前复核不通过不写 inbox', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', true)
    const t1 = env.taskJson(['add', '投递失败任务', '--to', 'aheng', '--as', 'aheng']).json.task
    // 让群聊房间表不可读 → 投递明确失败；任务命令本身仍成功
    const roomsPath = path.join(env.data, 'collab', 'rooms.json')
    const roomsBackup = fs.readFileSync(roomsPath, 'utf8')
    fs.unlinkSync(roomsPath)
    const bl = env.taskJson(['blocked', t1.id, '--reason', '缺Z', '--as', 'aheng'])
    assert.equal(bl.code, 0, '任务 blocked 不应因通知投递失败而失败')
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'failed')
    assert.match(st.wakes[0].error, /房间表|group|rooms/i)
    assert.equal(env.inboxEntries().length, 0)
    // 仍失败时补查：保持 failed，不写 inbox
    const sw1 = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw1.code, 0, sw1.out)
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    assert.equal(env.inboxEntries().length, 0)
    // 恢复房间表 → 补查重试成功（明确未入队才重试）
    fs.writeFileSync(roomsPath, roomsBackup)
    const sw2 = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw2.code, 0, sw2.out)
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    assert.equal(env.inboxEntries().length, 1)
    // 再 sweep 不再重发
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    // unknown：stale claimed + inbox 无证据 → 转 unknown，仍是打开唤醒，不自动重发/不新建
    const t2 = env.taskJson(['add', '未知结果任务', '--to', 'aheng', '--as', 'aheng']).json.task
    const old = new Date(Date.now() - 120000).toISOString()
    const current = env.notifyState()
    current.wakes.push({
      id: 'wake-old-1', seq: (Number(current.lastSeq) || 0) + 1, account: 'aheng', source: 'task',
      target: { kind: 'dsh', sessionId: 'session-main-aheng', room: 'owner-to-aheng' },
      state: 'claimed', items: [], entryId: 'notify-wake-old-1',
      createdAt: old, claimedAt: old, enqueuedAt: null, readAt: null, closedAt: null, closeReason: null, error: null,
      history: [{ at: old, action: 'claimed' }],
    })
    current.lastSeq = current.wakes[current.wakes.length - 1].seq
    env.writeNotifyState(current)
    const bl2 = env.taskJson(['blocked', t2.id, '--reason', '缺W', '--as', 'aheng'])
    assert.equal(bl2.code, 0, bl2.out)
    st = env.notifyState()
    const oldWake = st.wakes.find((w) => w.id === 'wake-old-1')
    assert.equal(oldWake.state, 'unknown')
    assert.match(oldWake.error, /no enqueue evidence|未知/)
    assert.equal(env.inboxEntries().length, 1, 'unknown 不自动重发（没有新的 inbox 条目）')
    const wakesBefore = st.wakes.length
    env.notifyJson(['sweep', '--as', 'aheng'])
    st = env.notifyState()
    assert.equal(st.wakes.length, wakesBefore, 'unknown 打开期间不新建唤醒')
    assert.equal(env.inboxEntries().length, 1)
  } finally { env.cleanup() }
})

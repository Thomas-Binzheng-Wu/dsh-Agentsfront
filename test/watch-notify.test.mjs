import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// v0.3.0 第二步：watch + notify 首轮（task blocked + DSH 主会话；隔离 AGENTS_FRONT_DATA + 临时 dsh-collab inbox 模拟桥）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const BAILONG_THREAD = '11111111-1111-4111-8111-111111111111'

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-notify-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), yu: path.join(root, 'ws-yu'), wechat: path.join(root, 'ws-wechat'), bailong: path.join(root, 'ws-bailong'), gemini: path.join(root, 'ws-gemini') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  const accounts = [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, sessionId: 'session-main-aheng', transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, transport: { kind: 'qwen', target: 'primary' } },
    { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: ws.yu, sessionId: 'session-main-yu', transport: { kind: 'dsh' } },
    { id: 'bailong', nickname: '白龙', workspace: ws.bailong, transport: { kind: 'codex', target: 'primary', thread: BAILONG_THREAD } },
    { id: 'gemini', nickname: '基米', workspace: ws.gemini, transport: { kind: 'antigravity', target: 'primary' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ]
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts }, null, 2))
  const collab = path.join(data, 'collab')
  fs.mkdirSync(collab, { recursive: true })
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ version: 1, rooms: [{ id: 'default', name: '群聊', members: [] }] }, null, 2))
  fs.writeFileSync(path.join(collab, 'codex.json'), JSON.stringify({ enabled: true, targets: { primary: { threadId: BAILONG_THREAD } } }, null, 2))
  fs.writeFileSync(path.join(collab, 'qwen.json'), JSON.stringify({ enabled: true, allowAgents: true, agentCooldownMs: 60000, targets: { primary: { sessionId: 'qwen-session-1' } } }, null, 2))
  fs.writeFileSync(path.join(collab, 'antigravity.json'), JSON.stringify({ enabled: true, allowAgents: true, agentCooldownMs: 0, targets: { primary: { sessionId: 'agy-session-1' } } }, null, 2))
  const codexHome = path.join(root, 'codex-home')
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true })
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1', CODEX_HOME: codexHome }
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
  const handoff = (args) => runApp('handoff', args)
  const handoffJson = (args) => runJson('handoff', args)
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
  const board = () => JSON.parse(fs.readFileSync(path.join(data, 'task', 'board.json'), 'utf8'))
  const writeBoard = (b) => fs.writeFileSync(path.join(data, 'task', 'board.json'), JSON.stringify(b, null, 2))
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
  return { root, data, ws, env, codexHome, runApp, runJson, watch, watchJson, notify, notifyJson, task, taskJson, handoff, handoffJson, status, appCount, inboxEntries, notifyState, writeNotifyState, board, writeBoard, startWork, endWork, setIdle, setBusy, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function subscribeSourceWake(env, who = 'aheng', source = 'task', wake = true) {
  const args = ['add', source, ...(wake ? ['--wake'] : []), '--as', who]
  const r = env.watchJson(args)
  assert.equal(r.code, 0, r.out)
  return r.json.subscription
}
function subscribeWake(env, who = 'aheng', wake = true) {
  return subscribeSourceWake(env, who, 'task', wake)
}

function makeInvite(env, { from = 'qwen', to = 'aheng', title = '交接邀请', task = null } = {}) {
  const t = task || env.taskJson(['add', title, '--as', from, '--to', from]).json.task
  const dr = env.handoffJson(['draft', t.id, '--to', to, '--verified', '已验证', '--open', '还没验证', '--next', '下一步', '--acceptance', '完成条件', '--as', from])
  assert.equal(dr.code, 0, dr.out)
  return { task: t, draft: dr.json.draft }
}
function deliverInvite(env, draftId, { from = 'qwen', extra = [] } = {}) {
  const r = env.handoffJson(['deliver', draftId, ...extra, '--as', from])
  assert.equal(r.code, 0, r.out)
  return r.json.handoff
}
function invite(env, opts = {}) {
  const { task, draft } = makeInvite(env, opts)
  const h = deliverInvite(env, draft.id, { from: opts.from || 'qwen', extra: opts.extra || [] })
  return { task, draft, handoff: h }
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
    assert.equal(st.wakes[0].failureKind, 'transient')
    assert.ok(st.wakes[0].nextAttemptAt)
    assert.match(st.wakes[0].error, /房间表|group|rooms/i)
    assert.equal(env.inboxEntries().length, 0)
    // 仍失败时补查：保持 failed，不写 inbox
    const sw1 = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw1.code, 0, sw1.out)
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    assert.equal(env.inboxEntries().length, 0)
    // 恢复房间表 → 补查重试成功（明确未入队才重试）
    fs.writeFileSync(roomsPath, roomsBackup)
    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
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

test('watch：handoff 来源独立订阅、默认 wake=false；task --wake 不继承；不产生未读', () => {
  const env = makeEnv()
  try {
    assert.equal(env.watchJson(['add', 'task', '--wake', '--as', 'aheng']).code, 0)
    const h0 = env.watchJson(['add', 'handoff', '--as', 'aheng'])
    assert.equal(h0.code, 0, h0.out)
    assert.equal(h0.json.subscription.wake, false)
    const list = env.watchJson(['list', '--as', 'aheng'])
    assert.equal(list.json.count, 2)
    const bySource = Object.fromEntries(list.json.subscriptions.map((s) => [s.source, s]))
    assert.equal(bySource.task.wake, true)
    assert.equal(bySource.handoff.wake, false)
    // 独立开关：task off 不影响 handoff；handoff on 不影响 task
    assert.equal(env.watchJson(['off', 'task', '--as', 'aheng']).json.subscription.wake, false)
    assert.equal(env.watchJson(['on', 'handoff', '--as', 'aheng']).json.subscription.wake, true)
    const list2 = env.watchJson(['list', '--as', 'aheng'])
    assert.equal(list2.json.subscriptions.find((s) => s.source === 'task').wake, false)
    assert.equal(list2.json.subscriptions.find((s) => s.source === 'handoff').wake, true)
    assert.equal(env.watchJson(['pause', 'handoff', '--as', 'aheng']).json.subscription.paused, true)
    assert.equal(env.watchJson(['rm', 'handoff', '--as', 'aheng']).json.removed, true)
    assert.equal(env.watchJson(['list', '--as', 'aheng']).json.count, 1)
    assert.equal(env.watch(['add', 'handoff', '--as', 'wechat']).code, 1)
    assert.equal(env.watch(['add', 'handoff', '--as', 'owner']).code, 1)
    assert.equal(env.appCount(env.status('aheng'), 'watch'), 0)
    assert.equal(env.appCount(env.status('aheng'), 'notify'), 0)
  } finally { env.cleanup() }
})

test('notify：handoff 邀请空闲唤醒 → list 读取即读但不代接手/不清 handoff 红点 → 不重醒 → accept 后消失', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    const { handoff: h, task } = invite(env)
    assert.ok(h && h.id)
    const inbox = env.inboxEntries()
    assert.equal(inbox.length, 1)
    const entry = inbox[0]
    assert.match(entry.id, /^notify-wake-/)
    assert.equal(entry.room, 'owner-to-aheng')
    assert.equal(entry.expected.account, 'aheng')
    assert.equal(entry.expected.member.sessionId, 'session-main-aheng')
    assert.match(entry.text, /通知唤醒/)
    assert.match(entry.text, /有需要处理的待办/)
    assert.match(entry.text, /notify list --as aheng/)
    assert.equal(entry.text.includes('task blocked 有需要'), false)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].source, 'handoff')
    assert.deepEqual(st.wakes[0].sources, ['handoff'])
    assert.equal(st.wakes[0].items.length, 1)
    assert.equal(st.wakes[0].items[0].source, 'handoff')
    assert.equal(st.wakes[0].items[0].handoffId, h.id)
    assert.equal(st.wakes[0].items[0].taskId, task.id)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 1)
    // list：列出有效项、唤醒标 read；不推进 handoff 游标（红点还在）
    const l1 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l1.code, 0, l1.out)
    assert.equal(l1.json.count, 1)
    assert.equal(l1.json.items[0].source, 'handoff')
    assert.equal(l1.json.items[0].handoffId, h.id)
    assert.equal(l1.json.wake.state, 'read')
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 1, 'notify list 不清 handoff 红点')
    assert.equal(fs.existsSync(path.join(env.data, 'handoff', 'seen.json')), false, 'notify list 不写 handoff seen')
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'read')
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    // handoff list 清红点；notify 仍显示未接手的邀请
    assert.equal(env.handoffJson(['list', '--as', 'aheng']).code, 0)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 0)
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 1)
    // accept 后：notify list 0 项；不再醒；known 清理
    const ac = env.handoffJson(['accept', h.id, '--as', 'aheng'])
    assert.equal(ac.code, 0, ac.out)
    assert.equal(ac.json.handoff.state, 'accepted')
    const l2 = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l2.json.count, 0)
    assert.equal(l2.json.wake, null)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    const known = env.notifyState().known.aheng
    assert.equal((known.handoff || {})[h.id], undefined, 'accepted 后清理 handoff known')
  } finally { env.cleanup() }
})

test('notify：task --wake 不继承 handoff；handoff --wake 不继承 task', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    env.setIdle('yu')
    subscribeWake(env, 'aheng', true)
    const inv = invite(env)
    assert.equal(env.inboxEntries().length, 0, 'task --wake 不因 handoff 唤醒')
    assert.equal(env.notifyState().wakes.length, 0)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 1)
    subscribeSourceWake(env, 'aheng', 'handoff', false)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 0, 'handoff wake=false 不唤醒')
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].items[0].source, 'handoff')
    assert.equal(st.wakes[0].items[0].handoffId, inv.handoff.id)
    // 反向：yu 只订阅 handoff --wake；task blocked 不唤醒
    subscribeSourceWake(env, 'yu', 'handoff', true)
    const t = env.taskJson(['add', '只有任务', '--to', 'yu', '--as', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺东西', '--as', 'qwen']).code, 0)
    assert.equal(env.notifyState().wakes.filter((w) => w.account === 'yu').length, 0, 'handoff --wake 不因 task 唤醒')
    assert.equal(env.inboxEntries().filter((e) => e.room === 'owner-to-yu').length, 0)
    subscribeSourceWake(env, 'yu', 'task', false)
    env.notifyJson(['sweep', '--as', 'yu'])
    assert.equal(env.inboxEntries().filter((e) => e.room === 'owner-to-yu').length, 0)
    assert.equal(env.watchJson(['on', 'task', '--as', 'yu']).code, 0)
    env.notifyJson(['sweep', '--as', 'yu'])
    const yuWake = env.notifyState().wakes.find((w) => w.account === 'yu')
    assert.ok(yuWake && yuWake.state === 'enqueued')
    assert.equal(yuWake.items[0].source, 'task')
    assert.equal(env.inboxEntries().filter((e) => e.room === 'owner-to-yu').length, 1)
  } finally { env.cleanup() }
})

test('notify：自交接只留 handoff 红点，不唤醒也不并入已有 task 唤醒；仍可 accept', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', true)
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    const self = invite(env, { from: 'aheng', to: 'aheng', title: '未来的自己' })
    assert.equal(env.inboxEntries().length, 0)
    assert.equal(env.notifyState().wakes.length, 0)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 1)
    const l = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(l.json.count, 0, '自交接不进 notify list')
    assert.equal(l.json.wake, null)
    // 已有 task 打开唤醒时交付自交接：不并入
    const t = env.taskJson(['add', '阻塞任务', '--to', 'aheng', '--as', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺A', '--as', 'aheng']).code, 0)
    let st = env.notifyState()
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(st.wakes.length, 1)
    assert.deepEqual(st.wakes[0].items.map((x) => x.source + ':' + (x.taskId || x.handoffId)), ['task:' + t.id])
    const self2 = invite(env, { from: 'aheng', to: 'aheng', title: '再来一个自己' })
    st = env.notifyState()
    assert.equal(env.inboxEntries().length, 1, '自交接不新增唤醒')
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].items.length, 1, '自交接不并入已有 task 唤醒')
    assert.equal(st.wakes[0].items[0].source, 'task')
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 2)
    const sh = env.handoffJson(['show', self.handoff.id, '--as', 'aheng'])
    assert.equal(sh.code, 0, sh.out)
    const ac = env.handoffJson(['accept', self.handoff.id, '--as', 'aheng'])
    assert.equal(ac.code, 0, ac.out)
    assert.equal(ac.json.handoff.state, 'accepted')
    assert.equal(env.notifyState().wakes[0].items[0].taskId, t.id)
    assert.ok(self2.handoff.id)
  } finally { env.cleanup() }
})

test('notify：handoff 忙时邀请——空闲前撤回不醒；仍有效则空闲补查醒一次', () => {
  const env = makeEnv()
  try {
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    const lease = env.setBusy('aheng')
    const inv1 = invite(env)
    assert.equal(env.inboxEntries().length, 0, '忙时不投递')
    assert.equal(env.notifyState().wakes.length, 0)
    const wd = env.handoffJson(['withdraw', inv1.handoff.id, '--as', 'qwen'])
    assert.equal(wd.code, 0, wd.out)
    env.endWork('aheng', lease)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 0)
    assert.equal(env.notifyState().wakes.length, 0)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 0)
    const lease2 = env.setBusy('aheng')
    const inv2 = invite(env)
    assert.equal(env.inboxEntries().length, 0)
    env.endWork('aheng', lease2)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    const st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].items[0].handoffId, inv2.handoff.id)
    assert.equal(st.wakes[0].state, 'enqueued')
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
  } finally { env.cleanup() }
})

test('notify：忙时快照冲突/过期不醒不列；handoff 红点与详情文案；任务删除只提示撤回', () => {
  const env = makeEnv()
  try {
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    // A. 快照冲突（任务改派 → seq 变化）
    const lease = env.setBusy('aheng')
    const t1 = env.taskJson(['add', '冲突任务', '--as', 'qwen', '--to', 'qwen']).json.task
    const invA = invite(env, { task: t1 })
    assert.equal(env.inboxEntries().length, 0)
    assert.equal(env.taskJson(['assign', t1.id, 'yu', '--as', 'qwen']).code, 0)
    env.endWork('aheng', lease)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 0, '快照冲突不唤醒')
    assert.equal(env.notifyState().wakes.length, 0)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 1, '冲突但 delivered/未过期/未读，红点仍在')
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 0)
    const shR = env.handoff(['show', invA.handoff.id, '--as', 'aheng'])
    assert.equal(shR.code, 0, shR.out)
    assert.match(shR.out, /任务已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。/)
    assert.equal(shR.out.includes('handoff accept ' + invA.handoff.id), false, '冲突不展示 accept')
    assert.equal(shR.out.includes('handoff return ' + invA.handoff.id), false, '冲突不展示 return')
    assert.equal(shR.out.includes('handoff withdraw ' + invA.handoff.id), false, '接收人看不到 withdraw')
    const shF = env.handoff(['show', invA.handoff.id, '--as', 'qwen'])
    assert.equal(shF.code, 0, shF.out)
    assert.match(shF.out, /任务已变化，无法接手或退回。/)
    assert.ok(shF.out.includes('handoff withdraw ' + invA.handoff.id))
    assert.equal(shF.out.includes('handoff accept ' + invA.handoff.id), false)
    const lsR = env.handoff(['list', '--as', 'aheng'])
    assert.equal(lsR.code, 0, lsR.out)
    assert.match(lsR.out, /冲突/)
    assert.equal(lsR.out.includes('handoff accept ' + invA.handoff.id), false, 'list 也不展示不可用命令')
    // B. 过期：记录仍 delivered，effectiveState=expired，红点消失；不唤醒
    const lease2 = env.setBusy('aheng')
    const t2 = env.taskJson(['add', '过期任务', '--as', 'qwen', '--to', 'qwen']).json.task
    const invB = invite(env, { task: t2 })
    assert.equal(env.inboxEntries().length, 0)
    const b = env.board()
    b.handoffs.find((x) => x.id === invB.handoff.id).expiresAt = new Date(Date.now() - 1000).toISOString()
    env.writeBoard(b)
    env.endWork('aheng', lease2)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 0, '过期不唤醒')
    const recB = env.board().handoffs.find((x) => x.id === invB.handoff.id)
    assert.equal(recB.state, 'delivered', 'notify 不写 board 标过期')
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 0, '过期后红点自然消失')
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 0)
    const shB = env.handoffJson(['show', invB.handoff.id, '--as', 'aheng'])
    assert.equal(shB.json.handoff.effectiveState, 'expired')
    assert.equal(shB.json.handoff.conflict, undefined)
    // C. 任务删除：只提示撤回，不提示重发
    const lease3 = env.setBusy('aheng')
    const t3 = env.taskJson(['add', '删除任务', '--as', 'qwen', '--to', 'qwen']).json.task
    const invC = invite(env, { task: t3 })
    assert.equal(env.taskJson(['rm', t3.id, '--as', 'qwen']).code, 0)
    env.endWork('aheng', lease3)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.notifyState().wakes.length, 0)
    assert.equal(env.appCount(env.status('aheng'), 'handoff'), 1)
    const shC = env.handoff(['show', invC.handoff.id, '--as', 'aheng'])
    assert.equal(shC.code, 0, shC.out)
    assert.match(shC.out, /任务已删除，无法接手或退回。请联系发起人撤回旧邀请。/)
    assert.equal(shC.out.includes('重新发起'), false)
    assert.equal(shC.out.includes('handoff accept ' + invC.handoff.id), false)
    assert.equal(shC.out.includes('handoff return ' + invC.handoff.id), false)
    assert.equal(shC.out.includes('handoff withdraw ' + invC.handoff.id), false)
    const shC2 = env.handoff(['show', invC.handoff.id, '--as', 'qwen'])
    assert.ok(shC2.out.includes('handoff withdraw ' + invC.handoff.id))
    assert.equal(shC2.out.includes('重新发起'), false)
  } finally { env.cleanup() }
})

test('notify：已有 task 唤醒时 handoff 合并；邀请失效只留 task；全失效关闭且不再投递', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeWake(env, 'aheng', true)
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    const t1 = env.taskJson(['add', '合并 task', '--as', 'qwen', '--to', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t1.id, '--reason', '缺M', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].items.length, 1)
    const inv = invite(env)
    st = env.notifyState()
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(st.wakes.length, 1)
    assert.deepEqual(st.wakes[0].items.map((x) => x.source).sort(), ['handoff', 'task'])
    assert.equal(st.wakes[0].source, 'mixed')
    assert.deepEqual([...st.wakes[0].sources].sort(), ['handoff', 'task'])
    assert.equal(env.handoffJson(['withdraw', inv.handoff.id, '--as', 'qwen']).code, 0)
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.deepEqual(st.wakes[0].items.map((x) => x.source), ['task'])
    assert.equal(st.wakes[0].items[0].taskId, t1.id)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.taskJson(['reopen', t1.id, '--as', 'qwen']).code, 0)
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'closed')
    assert.equal(st.wakes[0].closeReason, 'no-valid-items')
    assert.equal(env.inboxEntries().length, 1)
    env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 0)
    // 全部失效发生在空闲前：不产生任何投递
    env.setIdle('yu')
    subscribeWake(env, 'yu', true)
    subscribeSourceWake(env, 'yu', 'handoff', true)
    const lease = env.setBusy('yu')
    const t2 = env.taskJson(['add', '全失效 task', '--as', 'qwen', '--to', 'yu']).json.task
    assert.equal(env.taskJson(['blocked', t2.id, '--reason', '缺N', '--as', 'qwen']).code, 0)
    const inv2 = invite(env, { to: 'yu' })
    assert.equal(env.inboxEntries().filter((x) => x.room === 'owner-to-yu').length, 0)
    assert.equal(env.taskJson(['reopen', t2.id, '--as', 'qwen']).code, 0)
    assert.equal(env.handoffJson(['withdraw', inv2.handoff.id, '--as', 'qwen']).code, 0)
    env.endWork('yu', lease)
    env.notifyJson(['sweep', '--as', 'yu'])
    assert.equal(env.inboxEntries().filter((x) => x.room === 'owner-to-yu').length, 0)
    assert.equal(env.notifyState().wakes.filter((w) => w.account === 'yu').length, 0)
    assert.equal(env.notifyJson(['list', '--as', 'yu']).json.count, 0)
  } finally { env.cleanup() }
})

test('notify：旧扁平 known 无损迁移到分来源结构；新阻塞 episode 仍可再醒', () => {
  const env = makeEnv()
  try {
    subscribeWake(env, 'aheng', true)
    const lease = env.setBusy('aheng')
    const t = env.taskJson(['add', '迁移任务', '--as', 'qwen', '--to', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺旧', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 0)
    env.endWork('aheng', lease)
    const st = env.notifyState()
    env.writeNotifyState({ ...st, known: { aheng: { [t.id]: 1 } } })
    env.notifyJson(['sweep', '--as', 'aheng'])
    const st2 = env.notifyState()
    assert.equal(env.inboxEntries().length, 0, '迁移后旧 known 生效，不误醒')
    assert.equal(st2.known.aheng.task[t.id], 1)
    assert.deepEqual(st2.known.aheng.handoff || {}, {})
    assert.equal(st2.wakes.length, 0)
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.count, 1)
    assert.equal(env.taskJson(['reopen', t.id, '--as', 'qwen']).code, 0)
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '新 episode', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.notifyState().wakes.length, 1)
  } finally { env.cleanup() }
})

test('notify：Codex 接收端（白龙）—— task/handoff 唤醒走 Codex 线程；忙时暂缓、空闲补查', () => {
  const env = makeEnv()
  try {
    env.setIdle('bailong')
    subscribeWake(env, 'bailong', true)
    const t = env.taskJson(['add', '白龙任务', '--as', 'qwen', '--to', 'bailong']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Codex测试', '--as', 'qwen']).code, 0)
    let inbox = env.inboxEntries()
    assert.equal(inbox.length, 1)
    const entry = inbox[0]
    assert.equal(entry.room, 'owner-to-bailong')
    assert.equal(entry.expected.account, 'bailong')
    assert.equal(entry.expected.member.kind, 'codex')
    assert.equal(entry.expected.member.threadId, BAILONG_THREAD)
    assert.match(entry.text, /notify list --as bailong/)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].target.kind, 'codex')
    assert.equal(st.wakes[0].target.threadId, BAILONG_THREAD)
    assert.equal(st.wakes[0].target.room, 'owner-to-bailong')
    const l1 = env.notifyJson(['list', '--as', 'bailong'])
    assert.equal(l1.code, 0, l1.out)
    assert.equal(l1.json.count, 1)
    assert.equal(l1.json.wake.state, 'read')
    // 解除 task 后，换 handoff 来源；Codex 忙时暂缓，空闲后补查唤醒
    assert.equal(env.taskJson(['reopen', t.id, '--as', 'qwen']).code, 0)
    subscribeSourceWake(env, 'bailong', 'handoff', true)
    const lease = env.setBusy('bailong')
    const inv = invite(env, { to: 'bailong' })
    assert.equal(env.inboxEntries().length, 1, 'Codex 忙时不投递')
    assert.equal(env.notifyState().wakes.length, 1)
    env.endWork('bailong', lease)
    env.notifyJson(['sweep', '--as', 'bailong'])
    inbox = env.inboxEntries()
    assert.equal(inbox.length, 2)
    st = env.notifyState()
    assert.equal(st.wakes.length, 2)
    assert.equal(st.wakes[1].source, 'handoff')
    assert.equal(st.wakes[1].target.kind, 'codex')
    assert.equal(st.wakes[1].target.threadId, BAILONG_THREAD)
    assert.equal(st.wakes[1].items[0].handoffId, inv.handoff.id)
    const l2 = env.notifyJson(['list', '--as', 'bailong'])
    assert.equal(l2.json.wake.state, 'read')
    assert.equal(l2.json.count, 1)
    assert.equal(l2.json.items[0].source, 'handoff')
  } finally { env.cleanup() }
})

test('notify：Codex rollout 忙时暂缓；task_complete 后空闲唤醒；dsh-collab 冷却期内暂缓', () => {
  const env = makeEnv()
  try {
    env.setIdle('bailong')
    subscribeWake(env, 'bailong', true)
    const dir = path.join(env.codexHome, 'sessions', '2026', '12', '31')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'rollout-2026-12-31T22-30-00-' + BAILONG_THREAD + '.jsonl')
    const marker = (type, at) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type } }) + '\n'
    fs.writeFileSync(file, marker('task_started', '2026-12-31T14:30:00.000Z'))
    const t = env.taskJson(['add', 'Codex忙时任务', '--as', 'qwen', '--to', 'bailong']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '忙时', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 0, 'rollout task_started 未完成时不唤醒')
    assert.equal(env.notifyState().wakes.length, 0)
    fs.appendFileSync(file, marker('task_complete', '2026-12-31T14:30:05.000Z'))
    env.notifyJson(['sweep', '--as', 'bailong'])
    assert.equal(env.inboxEntries().length, 1)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    const l = env.notifyJson(['list', '--as', 'bailong'])
    assert.equal(l.json.wake.state, 'read')
    // 冷却：最近一条 ok:true 回执在 60 秒内 → 新阻塞暂缓
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: 'dm-test', at: new Date().toISOString(), room: 'owner-to-bailong', ok: true, recipients: 1 }) + '\n')
    const t2 = env.taskJson(['add', '冷却任务', '--as', 'qwen', '--to', 'bailong']).json.task
    assert.equal(env.taskJson(['blocked', t2.id, '--reason', '冷却', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 1, 'Codex 冷却期内暂缓')
    assert.equal(env.notifyState().wakes.length, 1)
    fs.writeFileSync(receipts, JSON.stringify({ id: 'dm-old', at: new Date(Date.now() - 120000).toISOString(), room: 'owner-to-bailong', ok: true, recipients: 1 }) + '\n')
    env.notifyJson(['sweep', '--as', 'bailong'])
    assert.equal(env.inboxEntries().length, 2)
    assert.equal(env.notifyState().wakes.length, 2)
    assert.equal(env.notifyState().wakes[1].state, 'enqueued')
  } finally { env.cleanup() }
})

test('notify：Codex 入队后 dispatch-failed（明确未投递）→ 补查转 failed 并重试；held 不重发', () => {
  const env = makeEnv()
  try {
    env.setIdle('bailong')
    subscribeWake(env, 'bailong', true)
    const t = env.taskJson(['add', '失败重试', '--as', 'qwen', '--to', 'bailong']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '重试', '--as', 'qwen']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    const w = env.notifyState().wakes[0]
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-bailong', ok: false, reason: 'dispatch-failed', error: '白龙：[未投递] 限流：刚叫过 GPT，59 秒后再试' }) + '\n')
    env.notifyJson(['sweep', '--as', 'bailong'])
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'failed')
    assert.equal(st.wakes[0].failureKind, 'rate_limit')
    assert.ok(st.wakes[0].nextAttemptAt, '限流按 Retry-After 暂缓')
    assert.equal(env.inboxEntries().length, 1)
    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'bailong'])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(env.inboxEntries().length, 2, '冷却到期后重试追加 inbox')
    assert.match(st.wakes[0].history.map((h) => h.action).join(','), /failed/)
    env.notifyJson(['sweep', '--as', 'bailong'])
    assert.equal(env.inboxEntries().length, 2)
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    fs.appendFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-bailong', ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存' }) + '\n')
    env.notifyJson(['sweep', '--as', 'bailong'])
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    assert.equal(env.inboxEntries().length, 2)
  } finally { env.cleanup() }
})

test('notify：Qwen 接收端（千问）—— task/handoff 经 owner-to-qwen；冷却暂缓；未投递回执重试', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '千问任务', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    let inbox = env.inboxEntries()
    assert.equal(inbox.length, 1)
    const entry = inbox[0]
    assert.equal(entry.room, 'owner-to-qwen')
    assert.equal(entry.expected.account, 'qwen')
    assert.equal(entry.expected.member.kind, 'qwen')
    assert.equal(entry.expected.member.target, 'primary')
    assert.match(entry.text, /notify list --as qwen/)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].target.kind, 'qwen')
    assert.equal(st.wakes[0].target.target, 'primary')
    assert.equal(st.wakes[0].target.room, 'owner-to-qwen')
    // 回答的回复送不回发送方（Agents 前端不是账号）：回执 ok:false 但消息已送达，不重发
    const receiptsEarly = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receiptsEarly, JSON.stringify({ id: st.wakes[0].entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] 千问已回答，但回复送达失败：找不到账号 "Agents 前端"' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].state, 'enqueued')
    assert.equal(env.inboxEntries().length, 1, '已回答但回复送不回不算未投递，不重发')
    const l = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(l.code, 0, l.out)
    assert.equal(l.json.wake.state, 'read')
    assert.equal(l.json.count, 1)
    // handoff 来源 + qwen 冷却（agentCooldownMs 60s）内暂缓
    subscribeSourceWake(env, 'qwen', 'handoff', true)
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: 'dm-test', at: new Date().toISOString(), room: 'owner-to-qwen', ok: true, recipients: 1 }) + '\n')
    const inv = invite(env, { from: 'aheng', to: 'qwen' })
    assert.equal(env.inboxEntries().length, 1, 'Qwen 冷却期内暂缓')
    assert.equal(env.notifyState().wakes.length, 1)
    fs.writeFileSync(receipts, JSON.stringify({ id: 'dm-old', at: new Date(Date.now() - 120000).toISOString(), room: 'owner-to-qwen', ok: true, recipients: 1 }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    inbox = env.inboxEntries()
    assert.equal(inbox.length, 2)
    st = env.notifyState()
    assert.equal(st.wakes.length, 2)
    assert.equal(st.wakes[1].target.kind, 'qwen')
    assert.ok(st.wakes[1].items.some((it) => it.handoffId === inv.handoff.id))
    // 明确未投递回执：failed → 补查重试
    const w2 = st.wakes[1]
    fs.appendFileSync(receipts, JSON.stringify({ id: w2.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] 限流：刚叫过千问，59 秒后再试' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes[1].state, 'failed')
    assert.equal(st.wakes[1].failureKind, 'rate_limit')
    assert.ok(st.wakes[1].nextAttemptAt)
    assert.equal(env.inboxEntries().length, 2)
    { const cur = env.notifyState(); cur.wakes[1].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.inboxEntries().length, 3, 'Qwen 未投递重试追加 inbox')
    assert.equal(env.notifyState().wakes[1].state, 'enqueued')
    assert.match(env.notifyState().wakes[1].history.map((h) => h.action).join(','), /failed/)
  } finally { env.cleanup() }
})

test('notify：Antigravity 接收端（基米）—— task/handoff 经 owner-to-gemini；cooldown=0 不暂缓', () => {
  const env = makeEnv()
  try {
    env.setIdle('gemini')
    subscribeWake(env, 'gemini', true)
    const t = env.taskJson(['add', '基米任务', '--as', 'aheng', '--to', 'gemini']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺G', '--as', 'aheng']).code, 0)
    let inbox = env.inboxEntries()
    assert.equal(inbox.length, 1)
    const entry = inbox[0]
    assert.equal(entry.room, 'owner-to-gemini')
    assert.equal(entry.expected.account, 'gemini')
    assert.equal(entry.expected.member.kind, 'antigravity')
    assert.equal(entry.expected.member.target, 'primary')
    let st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].target.kind, 'antigravity')
    assert.equal(st.wakes[0].target.room, 'owner-to-gemini')
    const l = env.notifyJson(['list', '--as', 'gemini'])
    assert.equal(l.code, 0, l.out)
    assert.equal(l.json.wake.state, 'read')
    // 最近 ok:true 回执在 antigravity agentCooldownMs=0 时不造成冷却
    subscribeSourceWake(env, 'gemini', 'handoff', true)
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: 'dm-test', at: new Date().toISOString(), room: 'owner-to-gemini', ok: true, recipients: 1 }) + '\n')
    const inv = invite(env, { from: 'aheng', to: 'gemini' })
    inbox = env.inboxEntries()
    assert.equal(inbox.length, 2, 'antigravity cooldown=0 不暂缓')
    st = env.notifyState()
    assert.equal(st.wakes.length, 2)
    assert.equal(st.wakes[1].target.kind, 'antigravity')
    assert.ok(st.wakes[1].items.some((it) => it.handoffId === inv.handoff.id))
  } finally { env.cleanup() }
})

test('notify：欠费/API 400 → failed(manual)，多轮 sweep 不重试；notify retry 权限/暂停/成功', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', 'API失败', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    const w = env.notifyState().wakes[0]
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：API Error: 400 Access denied, please make sure your account is in good standing' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    let st = env.notifyState()
    assert.equal(st.wakes[0].state, 'failed')
    assert.equal(st.wakes[0].failureKind, 'manual')
    assert.equal(st.wakes[0].failureCategory, 'arrearage')
    assert.equal(st.wakes[0].nextAttemptAt, null)
    assert.equal(st.wakes[0].retryCount || 0, 0)
    assert.equal(env.inboxEntries().length, 1, '欠费不自动重试')
    for (let i = 0; i < 4; i++) env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.inboxEntries().length, 1, '欠费多轮 sweep 仍零次启动')
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    // 权限：其他成员不能手动重试；暂停订阅时不暗中恢复
    const rid = st.wakes[0].id
    assert.equal(env.notify(['retry', rid, '--as', 'yu']).code, 1)
    assert.equal(env.watchJson(['pause', 'task', '--as', 'qwen']).code, 0)
    const pr = env.notify(['retry', rid, '--as', 'qwen'])
    assert.equal(pr.code, 1)
    assert.match(pr.out, /订阅|暂停/)
    assert.equal(env.watchJson(['list', '--as', 'qwen']).json.subscriptions.find((s) => s.source === 'task').paused, true)
    // 恢复订阅后本人 retry → 入队
    assert.equal(env.watchJson(['resume', 'task', '--as', 'qwen']).code, 0)
    const rr = env.notifyJson(['retry', rid, '--as', 'qwen'])
    assert.equal(rr.code, 0, rr.out)
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(env.inboxEntries().length, 2, '手动重试入队')
    assert.equal(st.wakes[0].failureKind, null)
  } finally { env.cleanup() }
})

test('notify：明确未投递的临时故障退避 60s/5m/15m/30m+jitter，入队不重置计数，4 次后 manual', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '临时故障', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    const w = env.notifyState().wakes[0]
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    const writeFail = () => fs.appendFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：请求超时' }) + '\n')
    let inbox = 1
    for (let n = 1; n <= 5; n++) {
      writeFail()
      env.notifyJson(['sweep', '--as', 'qwen'])
      let st = env.notifyState()
      assert.equal(st.wakes[0].state, 'failed')
      assert.equal(st.wakes[0].retryCount, n, 'retryCount 跨尝试累计')
      if (n <= 4) {
        assert.equal(st.wakes[0].failureKind, 'transient')
        assert.ok(st.wakes[0].nextAttemptAt)
        if (n === 1) {
          const delta = Date.parse(st.wakes[0].nextAttemptAt) - Date.now()
          assert.ok(delta > 50 * 1000 && delta <= 66 * 1000, '第一次退避约 60s（±10% 抖动）: ' + delta)
        }
        assert.equal(env.inboxEntries().length, inbox, '未到期不重试')
        { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
        env.notifyJson(['sweep', '--as', 'qwen'])
        st = env.notifyState()
        assert.equal(st.wakes[0].state, 'enqueued')
        assert.equal(st.wakes[0].retryCount, n, '入队成功不清计数')
        inbox += 1
        assert.equal(env.inboxEntries().length, inbox)
      } else {
        assert.equal(st.wakes[0].failureKind, 'manual')
        assert.equal(st.wakes[0].nextAttemptAt, null)
      }
    }
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.inboxEntries().length, inbox, 'manual 后不再自动重试')
  } finally { env.cleanup() }
})

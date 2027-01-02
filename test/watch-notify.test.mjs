import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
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

// explain 只读检查：整棵数据根的文件名/目录/字节内容必须完全不变（新增 notify.lock 也算变）。
function snapshotTree(root) {
  const out = []
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name)
      const rel = path.relative(root, p).replace(/\\/g, '/')
      if (e.isDirectory()) { out.push(['d', rel]); walk(p) }
      else if (e.isFile()) out.push(['f', rel, fs.readFileSync(p, 'utf8')])
      else out.push(['o', rel])
    }
  }
  walk(root)
  return out
}
function assertTreeUnchanged(after, before) {
  assert.deepEqual(after, before, 'explain 不得改任何文件/新建锁目录')
}

function spawnAppAsync(env, app, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGENT, app, ...args], {
      cwd: opts.cwd || env.ws.aheng, env: env.env, encoding: 'utf8', windowsHide: true, timeout: 60000,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => resolve({ code: -1, out, err: err + String(e) }))
    child.on('close', (code) => resolve({ code, out, err }))
  })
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
    // 帮助分层：默认只给常规用法，边界细节在 notify help detail
    const nh = env.notify(['help'])
    assert.equal(nh.code, 0, nh.out)
    assert.match(nh.out, /常规用法/)
    assert.match(nh.out, /notify help detail/)
    assert.doesNotMatch(nh.out, /claimed\+deliveryUncertain/)
    const nd = env.notify(['help', 'detail'])
    assert.equal(nd.code, 0, nd.out)
    assert.match(nd.out, /边界与细节/)
    assert.match(nd.out, /claimed\+deliveryUncertain/)
    assert.match(nd.out, /stats 是只读统计/)
    const lh = env.notify(['list', '--help'])
    assert.equal(lh.code, 0, lh.out)
    assert.match(lh.out, /常规用法/)
    assert.doesNotMatch(lh.out, /claimed\+deliveryUncertain/)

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
    fs.appendFileSync(receipts, JSON.stringify({ id: env.notifyState().wakes[0].entryId, at: new Date().toISOString(), room: 'owner-to-bailong', ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存' }) + '\n')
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
    const writeFail = () => fs.appendFileSync(receipts, JSON.stringify({ id: env.notifyState().wakes[0].entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：请求超时' }) + '\n')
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

test('notify explain：只读诊断（不改文件/不 sweep/不投递）、按来源计数；忙时 deferred → 空闲 would-enqueue', () => {
  const env = makeEnv()
  try {
    subscribeWake(env, 'aheng', true)
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    const busyLease = env.setBusy('aheng')
    const t = env.taskJson(['add', '诊断任务-sk-TITLE-秘密标题', '--as', 'qwen', '--to', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '诊断阻塞-私聊原文-秘密', '--as', 'qwen']).code, 0)
    const inv = invite(env, { from: 'qwen', to: 'aheng', title: '交接秘密标题' })
    assert.equal(env.notifyState().wakes.length, 0, '忙时写后评估不建唤醒')
    assert.equal(env.inboxEntries().length, 0)

    const beforeBusy = snapshotTree(env.data)
    const busy = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(busy.code, 0, busy.out)
    const j = busy.json
    assert.equal(j.ok, true)
    assert.equal(j.readOnly, true)
    assert.equal(j.snapshot, true)
    assert.equal(j.deliveryAttempted, false)
    assert.deepEqual(j.excludes, ['unapplied-bridge-receipts', 'claimed-recovery'])
    assert.match(j.accountSelection, /not authentication/)
    assert.match(j.note, /不含尚未应用的桥回执及 claimed 恢复/)
    assert.match(j.note, /--as 只是现有本地账号选择，不是身份鉴权/)
    assert.equal(j.sources.task.subscribed, true)
    assert.equal(j.sources.task.wake, true)
    assert.equal(j.sources.task.paused, false)
    assert.equal(j.sources.task.wakeAllowed, true)
    assert.equal(j.sources.task.valid, 1)
    assert.equal(j.sources.task.visible, 1)
    assert.equal(j.sources.task.remindable, 1)
    assert.equal(j.sources.task.fresh, 1)
    assert.equal(j.sources.task.known, 0)
    assert.equal(j.sources.handoff.subscribed, true)
    assert.equal(j.sources.handoff.wake, true)
    assert.equal(j.sources.handoff.valid, 1)
    assert.equal(j.sources.handoff.remindable, 1)
    assert.equal(j.sources.handoff.fresh, 1)
    assert.ok(j.sources.handoff.freshItems.some((it) => it.handoffId === inv.handoff.id))
    assert.equal(j.totals.valid, 2)
    assert.equal(j.totals.visible, 2)
    assert.equal(j.totals.fresh, 2)
    assert.equal(j.totals.known, 0)
    assert.equal(j.wakes.open, null)
    assert.deepEqual(j.wakes.recent, [])
    assert.equal(j.target.state, 'busy')
    assert.equal(j.decision.action, 'deferred')
    assert.equal(j.decision.reason, 'not-idle:busy')
    assert.equal(j.decision.wouldAttemptDelivery, false)
    const busyRaw = JSON.stringify(j)
    assert.ok(!busyRaw.includes('sk-TITLE'), '不输出任务标题')
    assert.ok(!busyRaw.includes('私聊原文'), '不输出阻塞原因/私聊原文')
    assert.ok(!busyRaw.includes('交接秘密标题'), '不输出 handoff 标题')
    const noAs = env.notifyJson(['explain'])
    assert.equal(noAs.code, 0, noAs.out)
    assert.equal(noAs.json.account.id, 'aheng', '缺省 --as 用当前工作区账号')
    assertTreeUnchanged(snapshotTree(env.data), beforeBusy)
    assert.equal(env.inboxEntries().length, 0)
    assert.equal(env.notifyState().wakes.length, 0)

    env.endWork('aheng', busyLease)
    assert.equal(env.notifyState().wakes.length, 0, '空闲不自动 sweep，explain 前仍无唤醒')
    const beforeIdle = snapshotTree(env.data)
    const idle = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(idle.code, 0, idle.out)
    assert.equal(idle.json.target.state, 'idle')
    assert.equal(idle.json.decision.action, 'would-enqueue')
    assert.equal(idle.json.decision.reason, 'idle')
    assert.equal(idle.json.decision.wouldAttemptDelivery, true, '只预测会尝试投递')
    assert.equal(idle.json.deliveryAttempted, false, '但本次 explain 没有投递')
    assert.equal(env.notifyState().wakes.length, 0, 'explain 不 sweep、不建 wake')
    assert.equal(env.inboxEntries().length, 0, 'explain 不入队')
    assertTreeUnchanged(snapshotTree(env.data), beforeIdle)

    const beforeText = snapshotTree(env.data)
    const txt = env.notify(['explain', '--as', 'aheng'])
    assert.equal(txt.code, 0, txt.out)
    assert.match(txt.out, /通知只读诊断/)
    assert.match(txt.out, /不 sweep、不改 known\/seen\/wake、不入队、不投递/)
    assert.match(txt.out, /不含尚未应用的桥回执及 claimed 恢复/)
    assert.match(txt.out, /--as 是现有本地账号选择，不是身份鉴权/)
    assert.match(txt.out, /would-enqueue/)
    assert.match(txt.out, /task\s+已订阅/)
    assert.match(txt.out, /handoff\s+已订阅/)
    assert.ok(!txt.out.includes('sk-TITLE'))
    assert.ok(!txt.out.includes('私聊原文'))
    assert.ok(!txt.out.includes('交接秘密标题'))
    assertTreeUnchanged(snapshotTree(env.data), beforeText)
    assert.equal(env.inboxEntries().length, 0)

    // 暂停 handoff：有效仍在，但不再可唤醒/待提醒；task 仍预测会发
    assert.equal(env.watchJson(['pause', 'handoff', '--as', 'aheng']).code, 0)
    const paused = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(paused.code, 0, paused.out)
    assert.equal(paused.json.sources.handoff.subscribed, true)
    assert.equal(paused.json.sources.handoff.wake, true)
    assert.equal(paused.json.sources.handoff.paused, true)
    assert.equal(paused.json.sources.handoff.wakeAllowed, false)
    assert.equal(paused.json.sources.handoff.valid, 1)
    assert.equal(paused.json.sources.handoff.visible, 1)
    assert.equal(paused.json.sources.handoff.remindable, 0)
    assert.equal(paused.json.sources.handoff.fresh, 0)
    assert.equal(paused.json.sources.task.fresh, 1)
    assert.equal(paused.json.totals.remindable, 1)
    assert.equal(paused.json.totals.fresh, 1)
    assert.equal(paused.json.decision.action, 'would-enqueue')

    // 再关 task 唤醒：订阅还在但都不唤醒 → not-waking
    assert.equal(env.watchJson(['off', 'task', '--as', 'aheng']).code, 0)
    const off = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(off.code, 0, off.out)
    assert.equal(off.json.sources.task.wake, false)
    assert.equal(off.json.sources.task.wakeAllowed, false)
    assert.equal(off.json.sources.task.valid, 1)
    assert.equal(off.json.totals.remindable, 0)
    assert.equal(off.json.decision.action, 'not-waking')
    assert.equal(off.json.decision.reason, 'subscription-not-waking')
    assert.equal(off.json.decision.wouldAttemptDelivery, false)

    // 退订 handoff：未订阅 → 有效事项仍可数，但不可见/不可唤醒；没有订阅来源
    assert.equal(env.watchJson(['rm', 'handoff', '--as', 'aheng']).code, 0)
    const rm = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(rm.code, 0, rm.out)
    assert.equal(rm.json.sources.handoff.subscribed, false)
    assert.equal(rm.json.sources.handoff.valid, 1)
    assert.equal(rm.json.sources.handoff.visible, 0)
    assert.equal(rm.json.sources.handoff.remindable, 0)
    assert.equal(rm.json.sources.handoff.fresh, 0)
    assert.equal(rm.json.decision.action, 'not-waking')

    // notify list 确认后：可唤醒仍在但 fresh/known 变化，explain 不改它
    assert.equal(env.watchJson(['on', 'task', '--as', 'aheng']).code, 0)
    const li = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(li.code, 0, li.out)
    assert.equal(li.json.count, 1)
    const known = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(known.code, 0, known.out)
    assert.equal(known.json.sources.task.valid, 1)
    assert.equal(known.json.sources.task.remindable, 1)
    assert.equal(known.json.sources.task.known, 1)
    assert.equal(known.json.sources.task.fresh, 0)
    assert.equal(known.json.totals.fresh, 0)
    assert.equal(known.json.decision.action, 'no-fresh-items')
    assert.equal(known.json.decision.reason, 'already-known')
    assert.equal(known.json.decision.wouldAttemptDelivery, false)
    assert.equal(env.inboxEntries().length, 0)

    // 新阻塞 episode 且空闲 → 写后评估建 wake；暂停订阅后 explain 只预测 would-close
    assert.equal(env.taskJson(['reopen', t.id, '--as', 'qwen']).code, 0)
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '再阻塞', '--as', 'qwen']).code, 0)
    const opened = env.notifyState()
    assert.equal(opened.wakes.length, 1, '新 episode 空闲后写后评估建 wake')
    assert.equal(env.inboxEntries().length, 1)
    assert.equal(env.watchJson(['pause', 'task', '--as', 'aheng']).code, 0)
    const beforeClose = snapshotTree(env.data)
    const close = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(close.code, 0, close.out)
    assert.equal(close.json.wakes.open.id, opened.wakes[0].id)
    assert.equal(close.json.wakes.open.state, 'enqueued')
    assert.equal(close.json.sources.task.paused, true)
    assert.equal(close.json.sources.task.remindable, 0)
    assert.equal(close.json.decision.action, 'would-close')
    assert.equal(close.json.decision.reason, 'no-valid-items')
    assert.equal(close.json.decision.wouldAttemptDelivery, false)
    assertTreeUnchanged(snapshotTree(env.data), beforeClose)
    assert.equal(env.inboxEntries().length, 1, 'would-close 不投递')
    assert.equal(env.notifyState().wakes[0].state, 'enqueued', 'explain 不改 wake 状态')
  } finally { env.cleanup() }
})

test('notify explain：失败分类/退避/冷却预测，隐私白名单，只读且不开主人/机器人后门', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '诊断失败', '--as', 'aheng', '--to', 'qwen']).json.task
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
    assert.equal(env.inboxEntries().length, 1)

    // 往 error / history 里塞原始报错、私聊内容、假密钥：explain 一个都不许输出
    st.wakes[0].error = 'sk-SECRET-123 私聊内容 原文错误'
    st.wakes[0].history.push({ at: new Date().toISOString(), action: 'failed', note: 'sk-SECRET-123 私聊内容' })
    st.wakes.push({
      id: 'wake-old', seq: 0, account: 'qwen', source: 'task', state: 'closed', target: { kind: 'qwen' },
      items: [{ source: 'task', taskId: 't-old', episode: 1, title: '秘密标题', reason: '私聊原文' }],
      error: 'sk-SECRET-123 原始报错', history: [{ at: new Date().toISOString(), action: 'failed', note: 'sk-SECRET-123' }],
      createdAt: new Date(Date.now() - 60000).toISOString(), closedAt: new Date(Date.now() - 30000).toISOString(),
      closeReason: 'no-valid-items',
    })
    // 模拟桥日志：explain 若启动桥/写入日志就会改变它
    const qwenLog = path.join(env.data, 'collab', 'qwen.log')
    fs.writeFileSync(qwenLog, 'sentinel-qwen-log 2027-01-01\n')
    env.writeNotifyState(st)
    const before = snapshotTree(env.data)
    const ex = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(ex.code, 0, ex.out)
    const j = ex.json
    assert.equal(j.ok, true)
    assert.equal(j.readOnly, true)
    assert.equal(j.deliveryAttempted, false)
    assert.equal(j.account.id, 'qwen')
    assert.equal(j.wakes.open.id, w.id)
    assert.equal(j.wakes.open.state, 'failed')
    assert.equal(j.wakes.open.failureKind, 'manual')
    assert.equal(j.wakes.open.failureCategory, 'arrearage')
    assert.equal(j.wakes.open.retryCount, 0)
    assert.equal(j.wakes.open.nextAttemptAt, null)
    assert.equal(j.decision.action, 'manual-wait')
    assert.equal(j.decision.reason, 'manual')
    assert.equal(j.decision.wouldAttemptDelivery, false)
    const rawOut = JSON.stringify(j)
    assert.ok(!rawOut.includes('sk-SECRET-123'), '不能露密钥')
    assert.ok(!rawOut.includes('私聊内容'), '不能露私聊/原始正文')
    assert.ok(!rawOut.includes('API Error'), '不能露原始报错')
    assert.ok(!('error' in j.wakes.open), '唤醒只给白名单分类字段')
    assert.ok(!('history' in j.wakes.open), '不输出 history note')
    assert.equal(j.wakes.recent.length, 1)
    assert.equal(j.wakes.recent[0].id, 'wake-old')
    assert.equal(j.wakes.recent[0].state, 'closed')
    assert.ok(!('error' in j.wakes.recent[0]))
    assert.ok(!JSON.stringify(j.wakes.recent).includes('秘密标题'))
    assert.ok(!JSON.stringify(j.wakes.recent).includes('私聊原文'))
    const txt = env.notify(['explain', '--as', 'qwen'])
    assert.equal(txt.code, 0, txt.out)
    assert.ok(!txt.out.includes('sk-SECRET-123'))
    assert.ok(!txt.out.includes('私聊内容'))
    assert.ok(!txt.out.includes('API Error'))
    assert.ok(!txt.out.includes('秘密标题'))
    assert.ok(!txt.out.includes('私聊原文'))
    assert.match(txt.out, /manual/)
    assert.match(txt.out, /欠费\/账号状态/)
    assert.equal(env.inboxEntries().length, 1, 'explain 不重发')
    assertTreeUnchanged(snapshotTree(env.data), before)

    // 欠费转人工后多次查看：每次都不启动桥（inbox/qwen.log 不变），state/known/wake/seen 也不变
    const stateBeforeRepeat = env.notifyState()
    const inboxBeforeRepeat = env.inboxEntries().length
    const seenTask = path.join(env.data, 'task', 'seen.json')
    const seenHandoff = path.join(env.data, 'handoff', 'seen.json')
    const readSeen = () => [fs.existsSync(seenTask) ? fs.readFileSync(seenTask, 'utf8') : null, fs.existsSync(seenHandoff) ? fs.readFileSync(seenHandoff, 'utf8') : null]
    const seenBeforeRepeat = readSeen()
    const beforeRepeat = snapshotTree(env.data)
    for (let i = 0; i < 5; i++) {
      const r = env.notifyJson(['explain', '--as', 'qwen'])
      assert.equal(r.code, 0, r.out)
      assert.equal(r.json.decision.action, 'manual-wait')
      assert.equal(r.json.decision.wouldAttemptDelivery, false)
      assert.equal(r.json.wakes.open.state, 'failed')
      assert.equal(r.json.wakes.open.failureKind, 'manual')
      assert.equal(r.json.wakes.open.failureCategory, 'arrearage')
    }
    const txtRepeat = env.notify(['explain', '--as', 'qwen'])
    assert.equal(txtRepeat.code, 0, txtRepeat.out)
    assertTreeUnchanged(snapshotTree(env.data), beforeRepeat)
    assert.deepEqual(env.notifyState(), stateBeforeRepeat, '多次 explain 不改 state/known/wake')
    assert.equal(env.inboxEntries().length, inboxBeforeRepeat, '多次 explain 不新增 inbox')
    assert.equal(fs.readFileSync(qwenLog, 'utf8'), 'sentinel-qwen-log 2027-01-01\n', '多次 explain 不启动桥/写日志')
    assert.deepEqual(readSeen(), seenBeforeRepeat, '多次 explain 不改 task/handoff seen')

    // transient 到期 → 预测会重试（仍不入队）
    { const cur = env.notifyState(); cur.wakes[0].failureKind = 'transient'; cur.wakes[0].failureCategory = 'transient'; cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); cur.wakes[0].retryCount = 1; env.writeNotifyState(cur) }
    const retry = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(retry.code, 0, retry.out)
    assert.equal(retry.json.target.state, 'idle')
    assert.equal(retry.json.wakes.open.failureKind, 'transient')
    assert.equal(retry.json.wakes.open.retryCount, 1)
    assert.equal(retry.json.decision.action, 'would-retry')
    assert.equal(retry.json.decision.wouldAttemptDelivery, true)
    assert.equal(env.inboxEntries().length, 1, 'explain 不重试投递')

    // 退避未到期 → retry-wait
    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() + 60000).toISOString(); env.writeNotifyState(cur) }
    const wait = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(wait.code, 0, wait.out)
    assert.equal(wait.json.decision.action, 'retry-wait')
    assert.equal(wait.json.decision.reason, 'backoff')
    assert.ok(wait.json.decision.retryAt)

    // 近期 ok:true 回执 → qwen 冷却 60s：即使退避到期也 deferred，不投递
    fs.appendFileSync(receipts, JSON.stringify({ id: 'dm-ok', at: new Date().toISOString(), room: 'owner-to-qwen', ok: true, recipients: 1 }) + '\n')
    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
    const cool = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(cool.code, 0, cool.out)
    assert.equal(cool.json.target.state, 'cooldown')
    assert.ok(cool.json.target.cooldownRemainingMs > 0 && cool.json.target.cooldownRemainingMs <= 60000)
    assert.equal(cool.json.decision.action, 'deferred')
    assert.equal(cool.json.decision.reason, 'not-idle:cooldown')
    assert.equal(cool.json.decision.wouldAttemptDelivery, false)
    assert.equal(env.inboxEntries().length, 1)

    // 范围限本人：主人/机器人/不存在的账号都拒绝；别人看自己的，不含 qwen 的 wake
    assert.equal(env.notify(['explain', '--as', 'owner']).code, 1)
    assert.equal(env.notify(['explain', '--as', 'wechat']).code, 1)
    assert.equal(env.notify(['explain', '--as', 'nobody']).code, 1)
    const other = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(other.code, 0, other.out)
    assert.equal(other.json.wakes.open, null)
    assert.ok(!JSON.stringify(other.json).includes(w.id))
    assert.equal(env.inboxEntries().length, 1)
  } finally { env.cleanup() }
})

test('notify explain：忙时已暂缓，解除阻塞后无需提醒；多次查看不改 seen/known/wake/inbox', () => {
  const env = makeEnv()
  try {
    subscribeWake(env, 'aheng', true)
    subscribeSourceWake(env, 'aheng', 'handoff', true)
    const lease = env.setBusy('aheng')
    const t = env.taskJson(['add', '忙时暂缓任务', '--as', 'qwen', '--to', 'aheng']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '忙时阻塞', '--as', 'qwen']).code, 0)
    const inv = invite(env, { from: 'qwen', to: 'aheng' })
    assert.equal(env.notifyState().wakes.length, 0, '忙时写后评估不建 wake')
    assert.equal(env.inboxEntries().length, 0)

    const busy = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(busy.code, 0, busy.out)
    assert.equal(busy.json.target.state, 'busy')
    assert.equal(busy.json.sources.task.fresh, 1)
    assert.equal(busy.json.sources.handoff.fresh, 1)
    assert.equal(busy.json.decision.action, 'deferred')
    assert.equal(busy.json.decision.reason, 'not-idle:busy')
    assert.equal(busy.json.decision.wouldAttemptDelivery, false)

    // 忙时解除阻塞：任务 done、handoff 撤回（此时仍 busy）
    assert.equal(env.taskJson(['done', t.id, '--as', 'qwen']).code, 0)
    assert.equal(env.handoffJson(['withdraw', inv.handoff.id, '--as', 'qwen']).code, 0)
    // 让 seen 文件落盘（清红点游标），之后只验证 explain 不会改它们
    env.taskJson(['list', '--as', 'aheng'])
    env.handoffJson(['list', '--as', 'aheng'])
    const seenTask = path.join(env.data, 'task', 'seen.json')
    const seenHandoff = path.join(env.data, 'handoff', 'seen.json')
    const readSeen = () => [fs.existsSync(seenTask) ? fs.readFileSync(seenTask, 'utf8') : null, fs.existsSync(seenHandoff) ? fs.readFileSync(seenHandoff, 'utf8') : null]
    const seenBefore = readSeen()
    const stateBefore = env.notifyState()
    const inboxBefore = env.inboxEntries().length
    const treeBefore = snapshotTree(env.data)

    for (let i = 0; i < 3; i++) {
      const r = env.notifyJson(['explain', '--as', 'aheng'])
      assert.equal(r.code, 0, r.out)
      assert.equal(r.json.sources.task.valid, 0)
      assert.equal(r.json.sources.handoff.valid, 0)
      assert.equal(r.json.totals.fresh, 0)
      assert.equal(r.json.decision.action, 'no-valid-items')
      assert.equal(r.json.decision.reason, 'no-valid-items')
      assert.equal(r.json.decision.wouldAttemptDelivery, false)
      assert.equal(r.json.wakes.open, null)
      assert.equal(r.json.target.state, 'busy')
    }
    const text = env.notify(['explain', '--as', 'aheng'])
    assert.equal(text.code, 0, text.out)
    assertTreeUnchanged(snapshotTree(env.data), treeBefore)
    assert.deepEqual(env.notifyState(), stateBefore, 'explain 不改 state/known/wake')
    assert.equal(env.inboxEntries().length, inboxBefore, 'explain 不写 inbox')
    assert.deepEqual(readSeen(), seenBefore, 'explain 不改 task/handoff seen')
    const st = env.notifyState()
    assert.equal(st.wakes.length, 0)
    const known = (st.known && st.known.aheng) || {}
    assert.deepEqual(Object.keys(known.task || {}), [])
    assert.deepEqual(Object.keys(known.handoff || {}), [])

    // 忙状态解除后仍不补提醒：没有有效项、不建 wake、不写 inbox
    env.endWork('aheng', lease)
    const idleBefore = snapshotTree(env.data)
    const idle = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(idle.code, 0, idle.out)
    assert.equal(idle.json.target.state, 'idle')
    assert.equal(idle.json.decision.action, 'no-valid-items')
    assert.equal(idle.json.decision.wouldAttemptDelivery, false)
    assert.equal(env.notifyState().wakes.length, 0)
    assert.equal(env.inboxEntries().length, 0)
    assertTreeUnchanged(snapshotTree(env.data), idleBefore)
  } finally { env.cleanup() }
})

test('notify explain 并发：与并发 retry 同时跑不额外投递，恰一次入队；explain 都只读', async () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '并发重试', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    const w = env.notifyState().wakes[0]
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：API Error: 400 Access denied' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    let st = env.notifyState()
    assert.equal(st.wakes[0].state, 'failed')
    assert.equal(st.wakes[0].failureKind, 'manual')
    assert.equal(env.inboxEntries().length, 1)

    const run = (args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [AGENT, ...args], { cwd: env.ws.qwen, env: env.env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.on('error', (e) => resolve({ code: -1, out, err: err + String(e) }))
      child.on('close', (code) => resolve({ code, out, err }))
    })
    const retries = Array.from({ length: 4 }, () => run(['notify', 'retry', w.id, '--as', 'qwen']))
    const explains = Array.from({ length: 4 }, () => run(['notify', 'explain', '--as', 'qwen', '--json']))
    const [rr, ee] = await Promise.all([Promise.all(retries), Promise.all(explains)])

    const okRetries = rr.filter((r) => r.code === 0)
    assert.equal(okRetries.length, 1, '并发 retry 恰一次成功: ' + JSON.stringify(rr.map((r) => ({ code: r.code, out: r.out.slice(0, 120), err: r.err.slice(0, 180) }))))
    for (const r of rr.filter((x) => x.code !== 0)) {
      assert.match(r.out + r.err, /只能重试明确失败的唤醒|当前 enqueued/)
    }
    for (const e of ee) {
      assert.equal(e.code, 0, e.out + e.err)
      const out = JSON.parse(e.out)
      assert.equal(out.ok, true)
      assert.equal(out.readOnly, true)
      assert.equal(out.deliveryAttempted, false)
      assert.ok(['manual-wait', 'waiting-open-wake'].includes(out.decision.action), out.decision.action)
      assert.equal(out.decision.wouldAttemptDelivery, false)
    }
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(env.inboxEntries().length, 2, '原始 wake + 唯一一次 retry 入队')
    assert.equal(Number(st.wakes[0].retryCount) || 0, 0)
  } finally { env.cleanup() }
})

test('notify：自动重试先落 claimed+唯一 entryId；写入后中断恢复不重发、旧回执不串用、无本次证据转 unknown', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '重试尝试', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const w0 = env.notifyState().wakes[0]
    const entry0 = w0.entryId
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: entry0, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：请求超时' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    let st = env.notifyState()
    assert.equal(st.wakes[0].state, 'failed')
    assert.equal(st.wakes[0].failureKind, 'transient')
    assert.equal(st.wakes[0].retryCount, 1)
    assert.equal(env.inboxEntries().length, 1)

    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    const w1 = st.wakes[0]
    assert.equal(w1.state, 'enqueued')
    assert.notEqual(w1.entryId, entry0, '重试生成新的唯一 entryId')
    assert.match(w1.entryId, /^notify-wake-/)
    assert.equal(w1.retryCount, 1, 'retryCount 跨尝试保留')
    assert.equal(w1.target.kind, 'qwen')
    assert.ok(w1.claimedAt && w1.deliveryAttemptAt)
    assert.ok(w1.history.some((h) => h.action === 'claimed' && /retry attempt/.test(h.note || '')), '本次尝试先 claimed')
    assert.equal(env.inboxEntries().length, 2)
    const entry1 = w1.entryId

    // 旧 entryId 的回执不串到本次尝试（即使时间很新、内容明确未投递）
    fs.appendFileSync(receipts, JSON.stringify({ id: entry0, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] 限流：Retry-After: 1' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'enqueued', '旧 entryId 回执不干扰当前尝试')
    assert.equal(st.wakes[0].entryId, entry1)
    assert.equal(env.inboxEntries().length, 2)

    // 模拟 append 后、enqueued 落盘前中断：claimed + 当前 entryId 的 inbox 证据 → 恢复 enqueued，不重复 append
    { const cur = env.notifyState(); const w = cur.wakes[0]; w.state = 'claimed'; w.claimedAt = new Date().toISOString(); w.deliveryAttemptAt = new Date().toISOString(); w.enqueuedAt = null; w.error = null; w.failureKind = null; w.failureCategory = null; w.nextAttemptAt = null; env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].entryId, entry1)
    assert.equal(env.inboxEntries().length, 2, '恢复不重复 append')
    assert.ok(st.wakes[0].history.some((h) => /recovered: inbox entry present/.test(h.note || '')), '恢复只认当前 entryId 证据')

    // 模拟 append 未发生/结果不确定：claimed 且过阈值 → unknown；旧 entry 仍不算本次证据
    const inboxPath = path.join(env.data, 'collab', 'inbox.jsonl')
    const lines = fs.readFileSync(inboxPath, 'utf8').split(/\r?\n/).filter(Boolean)
    const kept = lines.filter((l) => { try { return JSON.parse(l).id !== entry1 } catch { return true } })
    fs.writeFileSync(inboxPath, kept.join('\n') + (kept.length ? '\n' : ''))
    { const cur = env.notifyState(); const w = cur.wakes[0]; w.state = 'claimed'; w.claimedAt = new Date(Date.now() - 120000).toISOString(); w.deliveryAttemptAt = new Date(Date.now() - 120000).toISOString(); w.enqueuedAt = null; env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'unknown', '没有本次 inbox 证据且 stale → unknown')
    assert.equal(st.wakes[0].entryId, entry1)
    assert.equal(env.inboxEntries().length, 1, '只剩更早的 entry；未被当成本次证据')
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].state, 'unknown')
    assert.equal(env.inboxEntries().length, 1, 'unknown 不自动重发')
    assert.equal(st.wakes[0].retryCount, 1, 'unknown 仍保留 retryCount')
  } finally { env.cleanup() }
})

test('notify：手动 retry 也先落 claimed+唯一 entryId，保留 retryCount，中断恢复不重复', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '手动重试尝试', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const w0 = env.notifyState().wakes[0]
    const entry0 = w0.entryId
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: entry0, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：API Error: 400 Access denied, please make sure your account is in good standing' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    { const cur = env.notifyState(); cur.wakes[0].retryCount = 2; env.writeNotifyState(cur) }
    assert.equal(env.inboxEntries().length, 1)

    const rr = env.notifyJson(['retry', w0.id, '--as', 'qwen'])
    assert.equal(rr.code, 0, rr.out)
    let st = env.notifyState()
    const w1 = st.wakes[0]
    assert.equal(w1.state, 'enqueued')
    assert.notEqual(w1.entryId, entry0)
    assert.equal(w1.retryCount, 2, '手动 retry 保留 retryCount')
    assert.equal(w1.target.kind, 'qwen')
    assert.ok(w1.history.some((h) => h.action === 'claimed' && /retry attempt/.test(h.note || '')))
    assert.equal(env.inboxEntries().length, 2)
    const entry1 = w1.entryId

    // 旧回执不串用
    fs.appendFileSync(receipts, JSON.stringify({ id: entry0, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] 限流：Retry-After: 1' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].entryId, entry1)
    assert.equal(env.inboxEntries().length, 2)

    // append 后、enqueued 落盘前中断：claimed + 当前 inbox 证据 → 恢复且不重复入队
    { const cur = env.notifyState(); const w = cur.wakes[0]; w.state = 'claimed'; w.claimedAt = new Date().toISOString(); w.deliveryAttemptAt = new Date().toISOString(); w.enqueuedAt = null; w.error = null; w.failureKind = null; w.failureCategory = null; w.nextAttemptAt = null; env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].entryId, entry1)
    assert.equal(st.wakes[0].retryCount, 2)
    assert.equal(env.inboxEntries().length, 2, '恢复不重复 append')
  } finally { env.cleanup() }
})

test('notify：失败分类优先级（欠费/硬额度/权限 > 限流）、通用 Access denied 不判欠费、限流无等待值退避 60s、Retry-After 秒', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '分类优先级', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const wakeId = env.notifyState().wakes[0].id
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    const fail = (error) => {
      const cur = env.notifyState().wakes[0]
      fs.appendFileSync(receipts, JSON.stringify({ id: cur.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error }) + '\n')
      env.notifyJson(['sweep', '--as', 'qwen'])
      return env.notifyState().wakes[0]
    }
    const reenqueue = () => {
      const r = env.notifyJson(['retry', wakeId, '--as', 'qwen'])
      assert.equal(r.code, 0, r.out)
    }
    // 限流 + 明确欠费（good standing）→ manual/arrearage，不按限流重试
    let cur = fail('千问：[未投递] 限流：429 Too Many Requests；API Error: 400 Access denied, please make sure your account is in good standing')
    assert.equal(cur.failureKind, 'manual')
    assert.equal(cur.failureCategory, 'arrearage')
    assert.equal(cur.nextAttemptAt, null)
    reenqueue()
    // 限流 + 硬额度 → manual/quota
    cur = fail('千问：[未投递] 限流；insufficient quota')
    assert.equal(cur.failureKind, 'manual')
    assert.equal(cur.failureCategory, 'quota')
    assert.equal(cur.nextAttemptAt, null)
    reenqueue()
    // 限流 + 通用 Access denied（无 good standing）→ manual，但不是欠费
    cur = fail('千问：[未投递] 限流；API Error: 400 Access denied')
    assert.equal(cur.failureKind, 'manual')
    assert.notEqual(cur.failureCategory, 'arrearage', '通用 Access denied 不直接判欠费')
    assert.equal(cur.failureCategory, 'auth')
    assert.equal(cur.nextAttemptAt, null)
    reenqueue()
    // 限流 + 明确权限（401）→ manual/auth
    cur = fail('千问：[未投递] 限流；401 Unauthorized')
    assert.equal(cur.failureKind, 'manual')
    assert.equal(cur.failureCategory, 'auth')
    reenqueue()
    // 明确限流但无等待值 → 至少 60s 退避，不每轮 15s 重试
    cur = fail('千问：[未投递] 限流：请求过于频繁')
    assert.equal(cur.failureKind, 'rate_limit')
    assert.equal(cur.failureCategory, 'rate_limit')
    let delta = Date.parse(cur.nextAttemptAt) - Date.now()
    assert.ok(delta > 55 * 1000 && delta <= 66 * 1000, '无等待值最小退避约 60s，实际 ' + delta)
    const inboxAt = env.inboxEntries().length
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    assert.equal(env.inboxEntries().length, inboxAt, '退避未到期不重新投递')
    reenqueue()
    // Retry-After 秒数（30s）
    cur = fail('千问：[未投递] Rate limit exceeded; Retry-After: 30')
    assert.equal(cur.failureKind, 'rate_limit')
    delta = Date.parse(cur.nextAttemptAt) - Date.now()
    assert.ok(delta > 25 * 1000 && delta <= 36 * 1000, 'Retry-After: 30 应按 30s，实际 ' + delta)
    const inboxAfterRetry = env.inboxEntries().length
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    assert.equal(env.inboxEntries().length, inboxAfterRetry, 'Retry-After 未到期不重新投递')
  } finally { env.cleanup() }
})

test('notify：Retry-After 等待字段与分类分离；429+400秒、真实401/403优先、1m/5oops/超大值安全', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '等待字段边界', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const wakeId = env.notifyState().wakes[0].id
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    const fail = (error) => {
      const cur = env.notifyState().wakes[0]
      fs.appendFileSync(receipts, JSON.stringify({ id: cur.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error }) + '\n')
      env.notifyJson(['sweep', '--as', 'qwen'])
      return env.notifyState().wakes[0]
    }
    const reenqueue = () => {
      const r = env.notifyJson(['retry', wakeId, '--as', 'qwen'])
      assert.equal(r.code, 0, r.out)
    }

    // 明确的欠费仍优先，等待字段里的 400 不参与分类
    let cur = fail('千问：[未投递] API Error: 400 Access denied, please make sure your account is in good standing; Retry-After: 400')
    assert.equal(cur.failureKind, 'manual')
    assert.equal(cur.failureCategory, 'arrearage')
    assert.equal(cur.nextAttemptAt, null)
    reenqueue()

    // HTTP 429 + 等待值 400 秒：等待值不能被当成参数错误 400
    cur = fail('千问：[未投递] HTTP 429 Too Many Requests; Retry-After: 400')
    assert.equal(cur.failureKind, 'rate_limit', '429+Retry-After: 400 仍应判限流，不是 manual/parameter')
    assert.equal(cur.failureCategory, 'rate_limit')
    let delta = Date.parse(cur.nextAttemptAt) - Date.now()
    assert.ok(delta > 395 * 1000 && delta <= 410 * 1000, '等待值 400 秒应生效，实际 ' + delta)
    reenqueue()

    // 真正的 HTTP 401 + 等待秒数：仍按权限/人工优先，不被等待值或限流抢走
    cur = fail('千问：[未投递] HTTP 401 Unauthorized; Retry-After: 30')
    assert.equal(cur.failureKind, 'manual')
    assert.equal(cur.failureCategory, 'auth')
    assert.equal(cur.nextAttemptAt, null)
    reenqueue()

    // 真正的 HTTP 403 + 等待值 401 秒：403 优先，等待值 401 不能被当成权限错误
    cur = fail('千问：[未投递] HTTP 403 Forbidden; Retry-After: 401')
    assert.equal(cur.failureKind, 'manual')
    assert.equal(cur.failureCategory, 'auth')
    assert.equal(cur.nextAttemptAt, null)
    reenqueue()

    // 1m：不支持的单位，不能截成 1 秒；回退 60s 保守退避
    cur = fail('千问：[未投递] HTTP 429 Too Many Requests; Retry-After: 1m')
    assert.equal(cur.failureKind, 'rate_limit')
    delta = Date.parse(cur.nextAttemptAt) - Date.now()
    assert.ok(delta > 55 * 1000 && delta <= 66 * 1000, '1m 不能截成 1s；应保守退避约 60s，实际 ' + delta)
    reenqueue()

    // 5oops：畸形值，不能截成 5 秒
    cur = fail('千问：[未投递] HTTP 429 Too Many Requests; Retry-After: 5oops')
    assert.equal(cur.failureKind, 'rate_limit')
    delta = Date.parse(cur.nextAttemptAt) - Date.now()
    assert.ok(delta > 55 * 1000 && delta <= 66 * 1000, '5oops 不能截成 5s；应保守退避约 60s，实际 ' + delta)
    reenqueue()

    // 超大值：必须被上限截断，nextAttemptAt 仍合法，sweep 不因 iso() 抛异常
    cur = fail('千问：[未投递] HTTP 429 Too Many Requests; Retry-After: 999999999999999999999999999999999999')
    assert.equal(cur.failureKind, 'rate_limit')
    assert.ok(typeof cur.nextAttemptAt === 'string' && Number.isFinite(Date.parse(cur.nextAttemptAt)), '超大等待值不能产生非法日期')
    delta = Date.parse(cur.nextAttemptAt) - Date.now()
    assert.ok(delta > 3500 * 1000 && delta <= 3700 * 1000, '超大等待值应截到约 1h，实际 ' + delta)
    const sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    assert.equal(env.notifyState().wakes[0].state, 'failed')
  } finally { env.cleanup() }
})

test('notify 并发：retry 与 sweep 双进程争抢只入队一次；新尝试 claimed+唯一 entryId', async () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', 'retry-sweep 并发', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const oldEntryId = env.notifyState().wakes[0].entryId
    const wakeId = env.notifyState().wakes[0].id
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: oldEntryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：请求超时' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    let st = env.notifyState()
    assert.equal(st.wakes[0].state, 'failed')
    assert.equal(st.wakes[0].failureKind, 'transient')
    assert.equal(st.wakes[0].retryCount, 1)
    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
    assert.equal(env.inboxEntries().length, 1)

    const [rr, sw] = await Promise.all([
      spawnAppAsync(env, 'notify', ['retry', wakeId, '--as', 'qwen'], { cwd: env.ws.qwen }),
      spawnAppAsync(env, 'notify', ['sweep', '--as', 'qwen'], { cwd: env.ws.qwen }),
    ])
    assert.equal(sw.code, 0, sw.out + sw.err)
    if (rr.code !== 0) assert.match(rr.out + rr.err, /只能重试明确失败的唤醒|当前 enqueued|当前 claimed|通知数据被占用/)
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.notEqual(st.wakes[0].entryId, oldEntryId)
    assert.equal(st.wakes[0].retryCount, 1, '并发下 retryCount 保留')
    const entries = env.inboxEntries()
    assert.equal(entries.length, 2, 'retry 与 sweep 争抢只追加一次 inbox')
    assert.equal(new Set(entries.map((e) => e.id)).size, 2, '两次尝试的 entryId 唯一')
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.inboxEntries().length, 2)
  } finally { env.cleanup() }
})

test('notify stats：只读按账号/天统计尝试/重试/成功入队/失败分类；owner 汇总；范围与隐私', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '统计任务', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    let w = env.notifyState().wakes[0]
    fs.writeFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：请求超时' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].failureKind, 'transient')
    { const cur = env.notifyState(); cur.wakes[0].nextAttemptAt = new Date(Date.now() - 1000).toISOString(); env.writeNotifyState(cur) }
    env.notifyJson(['sweep', '--as', 'qwen'])
    w = env.notifyState().wakes[0]
    assert.equal(w.state, 'enqueued')
    assert.equal(w.retryCount, 1)
    // 第二次失败：欠费（history note 含原始报错+假密钥，stats 不得输出）
    fs.appendFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：API Error: 400 Access denied, please make sure your account is in good standing；sk-STATS-SECRET' }) + '\n')
    env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(env.notifyState().wakes[0].failureKind, 'manual')
    assert.equal(env.notifyState().wakes[0].failureCategory, 'arrearage')
    const li = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    assert.equal(env.notifyState().wakes[0].state, 'read')

    const before = snapshotTree(env.data)
    const st = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(st.code, 0, st.out)
    const j = st.json
    assert.equal(j.ok, true)
    assert.equal(j.readOnly, true)
    assert.equal(j.scope, 'self')
    assert.equal(j.range.days, 7)
    assert.match(j.accountSelection, /not authentication/)
    assert.deepEqual(j.unavailable, [])
    assert.ok(j.metricsStartedAt, 'events should create metrics with startedAt')
    assert.equal(j.limits.basedOn, 'notify-state-metrics+history-reconciled')
    assert.deepEqual(j.metricsDegraded, [])
    assert.equal(j.limits.legacyAttemptHistory, 'pre-v0.4.0-retry-paths-may-lack-claimed-events')
    assert.equal(j.accounts.length, 1)
    assert.equal(j.accounts[0].id, 'qwen')
    const totals = j.accounts[0].totals
    assert.equal(totals.attempts, 2)
    assert.equal(totals.retries, 1)
    assert.equal(totals.enqueued, 2)
    assert.equal(totals.failed, 2)
    assert.equal(totals.unknown, 0)
    assert.equal(totals.read, 1)
    assert.equal(totals.closed, 0)
    assert.equal(totals.deferred, 0)
    assert.deepEqual(totals.failedByKind, { transient: 1, manual: 1 })
    assert.deepEqual(totals.failedByCategory, { transient: 1, arrearage: 1 })
    assert.deepEqual(totals.failedByClass, { 'transient/transient': 1, 'manual/arrearage': 1 })
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    assert.ok(j.accounts[0].days[today], '今天的统计')
    assert.equal(j.accounts[0].days[today].attempts, 2)
    assert.equal(j.accounts[0].days[today].retries, 1)
    assert.equal(j.accounts[0].days[today].read, 1)
    const raw = JSON.stringify(j)
    assert.ok(!raw.includes('sk-STATS-SECRET'), '不能露密钥')
    assert.ok(!raw.includes('请求超时'), '不能露原始报错')
    assert.ok(!raw.includes('Access denied'))
    assert.ok(!raw.includes('good standing'))
    assert.ok(!raw.includes('receipt('), '不能输出 history note')
    const beforeText = snapshotTree(env.data)
    const txt = env.notify(['stats', '--as', 'qwen'])
    assert.equal(txt.code, 0, txt.out)
    assert.match(txt.out, /通知只读统计/)
    assert.match(txt.out, /仅本人/)
    assert.match(txt.out, /尝试 2（重试 1）/)
    assert.match(txt.out, /成功入队 2/)
    assert.match(txt.out, /manual\/arrearage 1/)
    assert.match(txt.out, /忙\/冷却暂缓/)
    assert.match(txt.out, /v0\.4\.0 之前的重试可能未写 claimed history/)
    assert.ok(!txt.out.includes('sk-STATS-SECRET'))
    assert.ok(!txt.out.includes('请求超时'))
    assert.ok(!txt.out.includes('Access denied'))
    assertTreeUnchanged(snapshotTree(env.data), before)
    assertTreeUnchanged(snapshotTree(env.data), beforeText)

    // 主人汇总全部成员；成员只能看自己；机器人/不存在账号拒绝
    const own = env.notifyJson(['stats', '--as', 'owner'])
    assert.equal(own.code, 0, own.out)
    assert.equal(own.json.scope, 'all-members')
    const ownQwen = own.json.accounts.find((a) => a.id === 'qwen')
    assert.deepEqual(ownQwen.totals, totals)
    assert.equal(own.json.totals.attempts, 2)
    assert.ok(own.json.accounts.some((a) => a.id === 'aheng'))
    assert.ok(!own.json.accounts.some((a) => a.id === 'wechat' || a.id === 'owner'))
    const selfOther = env.notifyJson(['stats', '--as', 'aheng'])
    assert.equal(selfOther.code, 0, selfOther.out)
    assert.equal(selfOther.json.scope, 'self')
    assert.equal(selfOther.json.accounts.length, 1)
    assert.equal(selfOther.json.accounts[0].id, 'aheng')
    assert.equal(selfOther.json.totals.attempts, 0)
    assert.ok(!JSON.stringify(selfOther.json).includes('"qwen"'))
    assert.equal(env.notify(['stats', '--as', 'wechat']).code, 1)
    assert.equal(env.notify(['stats', '--as', 'nobody']).code, 1)

    // --days：10 天前的 retry claimed 事件在默认 7 天外、30 天内
    const old = new Date()
    old.setDate(old.getDate() - 10)
    const oldDate = dateKey(old)
    { const cur = env.notifyState(); cur.wakes[0].history.push({ at: old.toISOString(), action: 'claimed', note: 'retry attempt' }); env.writeNotifyState(cur) }
    const d7 = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(d7.json.totals.attempts, 2, '默认 7 天不含 10 天前事件')
    assert.equal(d7.json.totals.retries, 1)
    assert.ok(!d7.json.accounts[0].days[oldDate])
    const d30 = env.notifyJson(['stats', '--days', '30', '--as', 'qwen'])
    assert.equal(d30.code, 0, d30.out)
    assert.equal(d30.json.range.days, 30)
    assert.equal(d30.json.totals.attempts, 3)
    assert.equal(d30.json.totals.retries, 2)
    assert.equal(d30.json.accounts[0].days[oldDate].attempts, 1)
    assert.equal(d30.json.accounts[0].days[oldDate].retries, 1)
    assert.equal(env.notify(['stats', '--days', '0', '--as', 'qwen']).code, 1)
    assert.equal(env.notify(['stats', '--days', '91', '--as', 'qwen']).code, 1)
    assert.equal(env.notify(['stats', '--days', 'abc', '--as', 'qwen']).code, 1)
  } finally { env.cleanup() }
})

test('notify stats：持久化 metrics 记录忙/冷却暂缓；history 裁剪后新计数仍保留', () => {
  const env = makeEnv()
  try {
    subscribeWake(env, 'qwen', true)
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())

    // 还没有任何写入：没有 metrics，暂缓明确 unavailable（只读，不创建 state）
    const legacy = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(legacy.code, 0, legacy.out)
    assert.equal(legacy.json.metricsStartedAt, null)
    assert.deepEqual(legacy.json.unavailable, ['busy-cooldown-deferrals'])

    // 目标忙：写后评估产生 deferred（metrics），不建 wake
    const lease = env.setBusy('qwen')
    const t = env.taskJson(['add', '忙时统计', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 0)
    assert.ok(st.metrics && st.metrics.startedAt, '状态里应有持久化 metrics/startedAt')
    const firstDeferred = st.metrics.accounts.qwen[today].deferred
    assert.ok(firstDeferred >= 1)
    assert.equal(st.metrics.accounts.qwen[today].deferredByReason['not-idle:busy'], firstDeferred)

    // 每次 sweep 仍忙 → 暂缓计数增加；stats 直接读取
    env.notifyJson(['sweep', '--as', 'qwen'])
    env.notifyJson(['sweep', '--as', 'qwen'])
    let stats = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(stats.code, 0, stats.out)
    assert.ok(stats.json.metricsStartedAt)
    assert.deepEqual(stats.json.unavailable, [])
    assert.equal(stats.json.totals.deferred, firstDeferred + 2)
    assert.equal(stats.json.totals.deferredByReason['not-idle:busy'], firstDeferred + 2)
    assert.match(env.notify(['stats', '--as', 'qwen']).out, /暂缓 \d+（not-idle:busy \d+）/)

    // 空闲后补查：产生一次真实投递尝试/入队（metrics）
    env.endWork('qwen', lease)
    env.notifyJson(['sweep', '--as', 'qwen'])
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    stats = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(stats.json.totals.attempts, 1)
    assert.equal(stats.json.totals.enqueued, 1)
    assert.equal(stats.json.totals.deferred, firstDeferred + 2)

    // 清空 wake.history（模拟保留上限裁剪/历史损坏）：今日 metrics 计数仍完整保留
    { const cur = env.notifyState(); for (const w of cur.wakes) w.history = []; env.writeNotifyState(cur) }
    const afterTrim = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(afterTrim.code, 0, afterTrim.out)
    assert.equal(afterTrim.json.totals.attempts, 1)
    assert.equal(afterTrim.json.totals.enqueued, 1)
    assert.equal(afterTrim.json.totals.deferred, firstDeferred + 2)
    assert.equal(afterTrim.json.totals.deferredByReason['not-idle:busy'], firstDeferred + 2)
  } finally { env.cleanup() }
})

test('notify stats：metrics+未标记旧 history 合并；初始预领取排除；startedAt 损坏不重复；无 metrics 回退', () => {
  const env = makeEnv()
  try {
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    const at = new Date().toISOString()
    const metricsBucket = {
      attempts: 0, retries: 0, enqueued: 1, failed: 0, unknown: 0, read: 0, closed: 0, deferred: 0,
      failedByKind: {}, failedByCategory: {}, failedByClass: {}, deferredByReason: {},
    }
    env.writeNotifyState({
      version: 1, lastSeq: 1, known: {}, lastSweepAt: null, lastError: null,
      wakes: [{
        id: 'wake-stats-mix', seq: 1, account: 'qwen', source: 'task', sources: ['task'], state: 'read',
        target: { kind: 'qwen' }, entryId: 'notify-wake-stats-mix', createdAt: at,
        history: [
          { at, action: 'claimed', statsExclude: true }, // 新代码初始预领取：永不算尝试
          { at, action: 'enqueued', counted: true }, // 已计入 metrics.enqueued=1，不能重复
          { at, action: 'failed', note: '千问：[未投递] 限流：请求过于频繁' }, // 旧写者：未标记，应补计
          { at, action: 'enqueued' }, // 旧写者：未标记
          { at, action: 'read' }, // 旧写者：未标记
          { at, action: 'closed' }, // 旧写者：未标记
        ],
      }],
      metrics: {
        version: 1,
        // 故意把 startedAt 设到未来：stats 不能靠时间线去重，只能靠 counted/statsExclude 标记
        startedAt: new Date(Date.now() + 100000).toISOString(),
        accounts: { qwen: { [today]: metricsBucket } },
      },
    })
    let s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.ok(s.json.metricsStartedAt)
    assert.deepEqual(s.json.metricsDegraded, [])
    assert.equal(s.json.totals.attempts, 0, '初始预领取 statsExclude 不算尝试')
    assert.equal(s.json.totals.enqueued, 2, 'metrics 1 + 未标记旧 history 1；counted history 不重复')
    assert.equal(s.json.totals.failed, 1)
    assert.equal(s.json.totals.read, 1)
    assert.equal(s.json.totals.closed, 1)
    assert.equal(s.json.totals.failedByClass['rate_limit/rate_limit'], 1)

    // startedAt 损坏：不重置成 now、不靠时间线；统计不重复
    { const cur = env.notifyState(); cur.metrics.startedAt = 'not-a-date'; env.writeNotifyState(cur) }
    s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.metricsStartedAt, null)
    assert.equal(s.json.metricsStartedAtUnknown, true)
    assert.equal(s.json.totals.enqueued, 2)
    assert.equal(s.json.totals.failed, 1)
    assert.equal(s.json.totals.read, 1)
    assert.equal(s.json.totals.closed, 1)

    // 没有 metrics：回退全部非 statsExclude 的 history（counted 也计入）；初始预领取仍排除
    { const cur = env.notifyState(); delete cur.metrics; env.writeNotifyState(cur) }
    s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.metricsStartedAt, null)
    assert.ok(s.json.unavailable.includes('busy-cooldown-deferrals'))
    assert.equal(s.json.totals.attempts, 0)
    assert.equal(s.json.totals.enqueued, 2)
    assert.equal(s.json.totals.failed, 1)
    assert.equal(s.json.totals.read, 1)
    assert.equal(s.json.totals.closed, 1)
  } finally { env.cleanup() }
})

test('notify metrics：缺字段/坏标签/非法值不拖垮 sweep 与投递；stats 隔离坏桶并标覆盖不全', () => {
  const env = makeEnv()
  try {
    subscribeWake(env, 'qwen', true)
    const lease = env.setBusy('qwen')
    const t = env.taskJson(['add', '损坏桶', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    let st = env.notifyState()
    assert.ok(st.metrics && st.metrics.accounts.qwen[today], '忙时应该有 metrics 桶')
    assert.ok(st.metrics.accounts.qwen[today].deferred >= 1)

    // 缺 deferredByReason：busy sweep 仍要成功并补记
    { const cur = env.notifyState(); delete cur.metrics.accounts.qwen[today].deferredByReason; env.writeNotifyState(cur) }
    let sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    st = env.notifyState()
    assert.ok(st.metrics.accounts.qwen[today].deferredByReason['not-idle:busy'] >= 1)

    env.endWork('qwen', lease)
    assert.equal(env.notifyJson(['sweep', '--as', 'qwen']).code, 0)
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')

    // 缺 failedByKind + 坏数值/坏标签/未知字段：stats 隔离坏桶，不把它们带入 JSON/文本
    { const cur = env.notifyState(); const b = cur.metrics.accounts.qwen[today]
      delete b.failedByKind; delete b.deferredByReason
      b.attempts = 'BAD_VALUE'
      b.failedByCategory = { BAD_LABEL: 9, arrearage: 2 }
      b.failedByClass = { 'bad/label': 5 }
      b.unknownExtra = 'BAD_EXTRA'
      env.writeNotifyState(cur)
    }
    const s1 = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s1.code, 0, s1.out)
    assert.ok(s1.json.metricsDegraded.length > 0, '坏桶要标覆盖不全')
    const raw1 = JSON.stringify(s1.json)
    assert.ok(!raw1.includes('BAD_LABEL') && !raw1.includes('BAD_VALUE') && !raw1.includes('BAD_EXTRA'))

    // 明确未投递 + 欠费回执：applyFailure 的 metrics 落点不能因缺 failedByKind/坏值抛错
    const w = env.notifyState().wakes[0]
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.appendFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] API Error: 400 Access denied, please make sure your account is in good standing' }) + '\n')
    sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'failed')
    assert.equal(st.wakes[0].failureKind, 'manual')
    assert.equal(st.wakes[0].failureCategory, 'arrearage')
    const rawState = JSON.stringify(st)
    assert.ok(!rawState.includes('BAD_LABEL') && !rawState.includes('BAD_VALUE') && !rawState.includes('BAD_EXTRA'), '写入时坏桶应被清洗')
    const s2 = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s2.code, 0, s2.out)
    assert.ok(s2.json.metricsDegraded.length > 0, '清洗后的 incomplete 标记继续显示覆盖不全')
    assert.ok(s2.json.totals.failed >= 1)
    assert.ok(s2.json.totals.failedByCategory.arrearage >= 1)
    const txt = env.notify(['stats', '--as', 'qwen'])
    assert.match(txt.out, /覆盖不全/)
    assert.ok(!txt.out.includes('BAD_LABEL') && !txt.out.includes('BAD_VALUE'))
  } finally { env.cleanup() }
})

test('notify stats：手动 retry 因忙被拒不计 deferred；startedAt 损坏写入不重置、不重复', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '手动拒绝', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const wakeId = env.notifyState().wakes[0].id
    let w = env.notifyState().wakes[0]
    const receipts = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    fs.writeFileSync(receipts, JSON.stringify({ id: w.entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] Qwen Code 运行失败：API Error: 400 Access denied, please make sure your account is in good standing' }) + '\n')
    assert.equal(env.notifyJson(['sweep', '--as', 'qwen']).code, 0)
    assert.equal(env.notifyState().wakes[0].state, 'failed')
    const before = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(before.code, 0, before.out)
    assert.equal(before.json.totals.attempts, 1)
    assert.equal(before.json.totals.deferred, 0)

    const lease = env.setBusy('qwen')
    const denied = env.notify(['retry', wakeId, '--as', 'qwen'])
    assert.equal(denied.code, 1)
    assert.match(denied.out, /不空闲|冷却|不能重试/)
    let after = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(after.json.totals.deferred, 0, '手动 retry 被拒不是自动暂缓，不计 deferred')
    assert.equal(env.notifyState().wakes[0].state, 'failed', '被拒的手动 retry 不改状态')
    env.endWork('qwen', lease)

    // startedAt 损坏时下一次写入不重置为 now/不保留导致重复的旧分界；只标未知并保留旧桶
    { const cur = env.notifyState(); cur.metrics.startedAt = 'BAD_STARTED_AT'; env.writeNotifyState(cur) }
    const ok = env.notifyJson(['retry', wakeId, '--as', 'qwen'])
    assert.equal(ok.code, 0, ok.out)
    let st = env.notifyState()
    assert.equal(st.metrics.startedAt, null)
    assert.equal(st.metrics.startedAtUnknown, true)
    after = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(after.code, 0, after.out)
    assert.equal(after.json.metricsStartedAt, null)
    assert.equal(after.json.metricsStartedAtUnknown, true)
    assert.equal(after.json.totals.attempts, before.json.totals.attempts + 1)
    assert.equal(after.json.totals.retries, before.json.totals.retries + 1)
    assert.equal(after.json.totals.enqueued, before.json.totals.enqueued + 1)
  } finally { env.cleanup() }
})

test('notify stats：非法日期键丢弃只报 date:null/invalid-date；不挤掉正常桶', () => {
  const env = makeEnv()
  try {
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    const nowIso = new Date().toISOString()
    const emptyBucket = () => ({
      attempts: 0, retries: 0, enqueued: 0, failed: 0, unknown: 0, read: 0, closed: 0, deferred: 0,
      failedByKind: {}, failedByCategory: {}, failedByClass: {}, deferredByReason: {},
    })
    const todayBucket = emptyBucket()
    todayBucket.attempts = 1
    const days = { [today]: todayBucket, '2027-01-01_SENTINEL': { attempts: 88 }, '2027-13-01': null }
    env.writeNotifyState({
      version: 1, lastSeq: 1, known: {}, lastSweepAt: null, lastError: null, wakes: [],
      metrics: { version: 1, startedAt: nowIso, accounts: { qwen: days } },
    })
    let s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.totals.attempts, 1, '非法键值不计入合计')
    assert.ok(s.json.accounts[0].days[today])
    const keys = Object.keys(s.json.accounts[0].days)
    assert.ok(!keys.some((k) => k.includes('SENTINEL') || k === '2027-13-01'))
    const raw = JSON.stringify(s.json)
    assert.ok(!raw.includes('SENTINEL') && !raw.includes('2027-13-01'))
    assert.ok(s.json.metricsDegraded.some((d) => d.date === null && d.issues.includes('invalid-date')))
    const txt = env.notify(['stats', '--as', 'qwen'])
    assert.ok(!txt.out.includes('SENTINEL') && !txt.out.includes('2027-13-01'))
    assert.match(txt.out, /覆盖不全/)

    // 120 个有效旧桶 + 今天 + 非法键 → 裁剪后保留今天、只留 120 个有效日期桶，非法键不挤掉正常桶
    const days2 = { [today]: todayBucket }
    for (let i = 1; i <= 120; i++) {
      const d = new Date(); d.setDate(d.getDate() - i)
      days2[dateKey(d)] = emptyBucket()
    }
    days2['2027-01-01_SENTINEL'] = { attempts: 88 }
    days2['2027-13-01'] = null
    const openAt = nowIso
    env.writeNotifyState({
      version: 1, lastSeq: 1, known: {}, lastSweepAt: null, lastError: null,
      wakes: [{
        id: 'wake-prune', seq: 1, account: 'qwen', source: 'task', sources: ['task'], state: 'enqueued',
        target: { kind: 'qwen' }, entryId: 'notify-wake-prune', createdAt: openAt, enqueuedAt: openAt, items: [],
        history: [{ at: openAt, action: 'claimed', statsExclude: true }, { at: openAt, action: 'claimed', note: 'attempt', counted: true }, { at: openAt, action: 'enqueued', counted: true }],
      }],
      metrics: { version: 1, startedAt: nowIso, accounts: { qwen: days2 } },
    })
    const li = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    const st = env.notifyState()
    const bucketKeys = Object.keys(st.metrics.accounts.qwen)
    assert.ok(bucketKeys.includes(today), '今天正常桶不能被非法键挤掉')
    assert.ok(!bucketKeys.includes('2027-01-01_SENTINEL') && !bucketKeys.includes('2027-13-01'))
    assert.equal(bucketKeys.length, 120)
    assert.equal(st.metrics.invalidDates, true)
    const s2 = env.notifyJson(['stats', '--as', 'qwen'])
    assert.ok(s2.json.metricsDegraded.some((d) => d.issues.includes('invalid-date') && d.date === null))
    assert.ok(!JSON.stringify(s2.json).includes('SENTINEL'))
  } finally { env.cleanup() }
})

test('notify stats：合计溢出夹到 MAX_SAFE_INTEGER 并标 overflow（总计不变 0）', () => {
  const env = makeEnv()
  try {
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    const yest = new Date(); yest.setDate(yest.getDate() - 1)
    const yKey = dateKey(yest)
    const bucket = (attempts) => ({
      attempts, retries: 0, enqueued: 0, failed: 0, unknown: 0, read: 0, closed: 0, deferred: 0,
      failedByKind: {}, failedByCategory: {}, failedByClass: {}, deferredByReason: {},
    })
    env.writeNotifyState({
      version: 1, lastSeq: 0, known: {}, wakes: [], lastSweepAt: null, lastError: null,
      metrics: { version: 1, startedAt: new Date().toISOString(), accounts: { qwen: { [yKey]: bucket(Number.MAX_SAFE_INTEGER), [today]: bucket(1) } } },
    })
    const s = env.notifyJson(['stats', '--days', '2', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.accounts[0].totals.attempts, Number.MAX_SAFE_INTEGER)
    assert.equal(s.json.totals.attempts, Number.MAX_SAFE_INTEGER, '总计不能被溢出跳过成 0')
    assert.ok(s.json.metricsDegraded.some((d) => (d.issues || []).some((i) => i.startsWith('overflow:attempts'))))
  } finally { env.cleanup() }
})

test('notify stats：metrics 桶缺失时 counted history 补下界并标覆盖不全；初始正式尝试可回退', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '缺桶', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    let st = env.notifyState()
    assert.ok(st.wakes[0].history.some((h) => h.action === 'claimed' && h.note === 'attempt' && h.counted === true), '初始正式尝试有 counted history')
    assert.ok(st.wakes[0].history.some((h) => h.action === 'claimed' && h.statsExclude === true))

    // 删除当天桶但保留 metrics 外壳：stats 应用 counted history 下界补回并标覆盖不全
    { const cur = env.notifyState(); delete cur.metrics.accounts.qwen[today]; env.writeNotifyState(cur) }
    let s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.totals.attempts, 1)
    assert.equal(s.json.totals.enqueued, 1)
    assert.ok(s.json.metricsDegraded.some((d) => (d.issues || []).some((i) => i.startsWith('metrics-below-history:'))))

    // 之后 notify list 重建了当天桶（加 read）：历史 enqueued 不能因此变 0，仍由下界补回
    const li = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    assert.ok(env.notifyState().metrics.accounts.qwen[today], 'list 触发重建当天桶')
    s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.json.totals.attempts, 1)
    assert.equal(s.json.totals.enqueued, 1)
    assert.equal(s.json.totals.read, 1)
    assert.ok(s.json.metricsDegraded.some((d) => (d.issues || []).some((i) => i.startsWith('metrics-below-history:'))))

    // metrics 整块移除：回退全部 history（statsExclude 跳过；正式 claimed counted 计入）
    { const cur = env.notifyState(); delete cur.metrics; env.writeNotifyState(cur) }
    s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.metricsStartedAt, null)
    assert.ok(s.json.unavailable.includes('busy-cooldown-deferrals'))
    assert.equal(s.json.totals.attempts, 1)
    assert.equal(s.json.totals.enqueued, 1)
    assert.equal(s.json.totals.read, 1)
  } finally { env.cleanup() }
})

test('notify list：claimed 有本次 entryId 证据先恢复 enqueued 再标已读；无证据只标不确定不猜入队', () => {
  const env = makeEnv()
  try {
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', 'list恢复', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    let st = env.notifyState()
    const wakeId = st.wakes[0].id
    // 模拟 append 成功但 enqueued 保存失败：磁盘 claimed + attempts=1，enqueued=0，history 无 enqueued
    { const cur = env.notifyState(); const w = cur.wakes[0]
      w.state = 'claimed'; w.enqueuedAt = null; w.history = w.history.filter((h) => h.action !== 'enqueued')
      const b = cur.metrics.accounts.qwen[today]; b.enqueued = 0
      env.writeNotifyState(cur)
    }
    assert.equal(env.notifyState().wakes[0].state, 'claimed')
    const li = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'read')
    assert.equal(st.metrics.accounts.qwen[today].enqueued, 1, '有证据先恢复 enqueued')
    assert.equal(st.metrics.accounts.qwen[today].read, 1)
    assert.equal(env.inboxEntries().length, 1, '不重复 append')
    let s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.json.totals.enqueued, 1)
    assert.equal(s.json.totals.read, 1)
    assert.equal(s.json.totals.attempts, 1)
    const events = st.wakes[0].history.map((h) => h.action)
    assert.ok(events.indexOf('enqueued') >= 0 && events.indexOf('read') > events.indexOf('enqueued'))
  } finally { env.cleanup() }

  const env2 = makeEnv()
  try {
    env2.setIdle('qwen')
    subscribeWake(env2, 'qwen', true)
    const t = env2.taskJson(['add', 'list无证据', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env2.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    { const cur = env2.notifyState(); const w = cur.wakes[0]
      w.state = 'claimed'; w.enqueuedAt = null; w.entryId = 'notify-missing-evidence'
      w.history = w.history.filter((h) => h.action !== 'enqueued')
      const p = (x) => String(x).padStart(2, '0'); const d = cur.metrics.accounts.qwen
      for (const day of Object.values(d)) day.enqueued = 0
      env2.writeNotifyState(cur)
    }
    const li = env2.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    const st = env2.notifyState()
    assert.equal(st.wakes[0].state, 'claimed', '无证据不能靠 read 猜入队/已读')
    assert.equal(st.wakes[0].deliveryUncertain, true)
    assert.equal(st.wakes[0].readAt, null)
    const s = env2.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.json.totals.read, 0)
    const txt = env2.notify(['list', '--as', 'qwen'])
    assert.match(txt.out, /暂无本次投递证据，未标已读、不猜入队/)
  } finally { env2.cleanup() }
})

test('notify list：已展示标记与投递证据分开——A 不变不重发、A→B、A+B、迟到证据、未 list 的 unknown 保持原策略', () => {
  const p = (x) => String(x).padStart(2, '0')
  const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
  const today = dateKey(new Date())
  const setup = () => {
    const env = makeEnv()
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const a = env.taskJson(['add', '事项A', '--as', 'aheng', '--to', 'qwen']).json.task
    const b = env.taskJson(['add', '事项B', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', a.id, '--reason', '缺A', '--as', 'aheng']).code, 0)
    assert.equal(env.inboxEntries().length, 1)
    return { env, a, b }
  }
  // 模拟 append 后结果保存失败/无证据：磁盘停 claimed + 正式尝试，指标里没有 enqueued。
  const toClaimedNoEvidence = (env) => {
    const cur = env.notifyState()
    const w = cur.wakes[0]
    w.state = 'claimed'; w.enqueuedAt = null; w.entryId = 'notify-missing-' + w.id
    w.history = w.history.filter((h) => h.action !== 'enqueued')
    w.claimedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    w.updatedAt = w.claimedAt
    if (cur.metrics && cur.metrics.accounts.qwen && cur.metrics.accounts.qwen[today]) cur.metrics.accounts.qwen[today].enqueued = 0
    env.writeNotifyState(cur)
  }
  const blockInBoard = (env, id) => {
    const b = env.board()
    const t = b.tasks.find((x) => x.id === id)
    t.status = 'blocked'; t.blockedReason = '缺B'
    if (!Array.isArray(t.history)) t.history = []
    t.history.push({ at: new Date().toISOString(), by: 'aheng', byName: '阿衡', action: 'blocked', note: '缺B' })
    env.writeBoard(b)
  }
  const finishInBoard = (env, id) => {
    const b = env.board()
    const t = b.tasks.find((x) => x.id === id)
    t.status = 'done'; t.doneAt = new Date().toISOString(); t.blockedReason = null
    env.writeBoard(b)
  }

  // 1) A 不变不重发；随后 A→B 直接切换（中间无空集 sweep），B 必须独立投递
  {
    const { env, a, b } = setup()
    try {
      toClaimedNoEvidence(env)
      assert.equal(env.notifyJson(['list', '--as', 'qwen']).code, 0)
      let st = env.notifyState()
      assert.equal(st.wakes[0].state, 'claimed')
      assert.ok(st.wakes[0].pendingPull && typeof st.wakes[0].pendingPull === 'object', 'list 无证据要持久化已展示快照')
      assert.deepEqual(st.wakes[0].pendingPull.items.map((x) => x.taskId), [a.id])
      assert.equal(st.wakes[0].deliveryUncertain, true)
      let sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      st = env.notifyState()
      const old = st.wakes[0]
      assert.equal(old.state, 'closed', '到期无证据要终结已展示的旧 wake')
      assert.equal(old.closeReason, 'displayed-no-delivery-evidence')
      assert.equal(old.pendingPull, undefined)
      assert.equal(old.deliveryUncertain, true, '保留 unknown 投递不确定诊断')
      const bucket = st.metrics.accounts.qwen[today]
      assert.equal(bucket.read, 0, '无证据不记 read')
      assert.equal(bucket.enqueued, 0)
      assert.equal(bucket.unknown, 1)
      assert.equal(bucket.closed, 1)
      assert.equal(env.inboxEntries().length, 1)
      sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      st = env.notifyState()
      assert.equal(st.wakes.length, 1, 'A 不变不新建/不重发')
      assert.equal(env.inboxEntries().length, 1)
      // 直接改板：A 完成、B 阻塞；不经过空集 sweep
      finishInBoard(env, a.id)
      blockInBoard(env, b.id)
      sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      st = env.notifyState()
      assert.equal(st.wakes.length, 2, 'A→B 要新建唤醒，不能把 B 并入旧 wake')
      const w2 = st.wakes.find((w) => w.id !== old.id)
      assert.equal(w2.state, 'enqueued')
      assert.deepEqual(w2.items.map((x) => x.taskId), [b.id])
      assert.equal(env.inboxEntries().length, 2, 'B 独立投递一次')
    } finally { env.cleanup() }
  }

  // 2) A+B：旧 wake 展示 A 后新增 B，先终结旧 wake，再只为 B 新建提醒（B 仍是新事项）
  {
    const { env, a, b } = setup()
    try {
      toClaimedNoEvidence(env)
      assert.equal(env.notifyJson(['list', '--as', 'qwen']).code, 0)
      assert.equal(env.notifyJson(['sweep', '--as', 'qwen']).code, 0)
      let st = env.notifyState()
      assert.equal(st.wakes[0].state, 'closed')
      blockInBoard(env, b.id)
      const sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      st = env.notifyState()
      assert.equal(st.wakes.length, 2, 'A+B 新增 B 要能提醒')
      const freshWake = st.wakes.find((w) => w.state === 'enqueued')
      assert.ok(freshWake)
      assert.deepEqual(freshWake.items.map((x) => x.taskId).sort(), [a.id, b.id].sort())
      assert.equal(env.inboxEntries().length, 2)
      assert.equal(st.known.qwen.task[b.id], undefined, '首次 list 之后来的 B 不能被当成已读')
    } finally { env.cleanup() }
  }

  // 3) 迟到证据：sweep 先恢复 enqueued，再落实 read 并清 deliveryUncertain
  {
    const { env } = setup()
    try {
      toClaimedNoEvidence(env)
      assert.equal(env.notifyJson(['list', '--as', 'qwen']).code, 0)
      const cur = env.notifyState()
      const entryId = cur.wakes[0].entryId
      assert.equal(cur.wakes[0].deliveryUncertain, true)
      fs.appendFileSync(path.join(env.data, 'collab', 'inbox.jsonl'),
        JSON.stringify({ id: entryId, room: 'owner-to-qwen', at: new Date().toISOString() }) + '\n')
      const sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      const st = env.notifyState()
      const w = st.wakes[0]
      assert.equal(w.state, 'read', '迟到证据恢复后落实已展示已读')
      assert.equal(w.deliveryUncertain, undefined, '证据到达后清除 deliveryUncertain')
      assert.equal(w.pendingPull, undefined)
      const bucket = st.metrics.accounts.qwen[today]
      assert.equal(bucket.enqueued, 1)
      assert.equal(bucket.read, 1)
      assert.equal(bucket.unknown, 0)
      assert.equal(bucket.closed, 0)
      const s = env.notifyJson(['stats', '--as', 'qwen'])
      assert.equal(s.code, 0, s.out)
      assert.equal(s.json.totals.enqueued, 1)
      assert.equal(s.json.totals.read, 1)
    } finally { env.cleanup() }
  }

  // 4) 未 list 的 unknown 保持原策略：不结算已展示标记，B 仍并入旧 unknown（不新建）
  {
    const { env, a, b } = setup()
    try {
      toClaimedNoEvidence(env)
      const sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      let st = env.notifyState()
      assert.equal(st.wakes[0].state, 'unknown', '没 list 过的 unknown 保持原策略')
      assert.equal(st.wakes[0].pendingPull, undefined)
      assert.equal(st.metrics.accounts.qwen[today].unknown, 1)
      finishInBoard(env, a.id)
      blockInBoard(env, b.id)
      assert.equal(env.notifyJson(['sweep', '--as', 'qwen']).code, 0)
      st = env.notifyState()
      assert.equal(st.wakes.length, 1)
      assert.equal(st.wakes[0].state, 'unknown')
      assert.equal(env.inboxEntries().length, 1, '未 list 的 unknown 不自动重发/不新建')
    } finally { env.cleanup() }
  }
})

test('notify metrics：写侧计数溢出夹到 MAX_SAFE_INTEGER 并标降级，不写出 9007199254740992', () => {
  const env = makeEnv()
  try {
    env.setBusy('qwen')
    subscribeWake(env, 'qwen', true)
    const t = env.taskJson(['add', '写侧溢出', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', t.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    let st = env.notifyState()
    assert.ok(st.metrics.accounts.qwen[today].deferred >= 1)
    { const cur = env.notifyState(); const b = cur.metrics.accounts.qwen[today]
      b.deferred = Number.MAX_SAFE_INTEGER
      b.deferredByReason['not-idle:busy'] = Number.MAX_SAFE_INTEGER
      env.writeNotifyState(cur)
    }
    for (let i = 0; i < 2; i++) {
      const sw = env.notifyJson(['sweep', '--as', 'qwen'])
      assert.equal(sw.code, 0, sw.out)
      st = env.notifyState()
      const b = st.metrics.accounts.qwen[today]
      assert.equal(b.deferred, Number.MAX_SAFE_INTEGER, '写侧溢出要夹值，不能变 9007199254740992 或重置成 1')
      assert.equal(b.deferredByReason['not-idle:busy'], Number.MAX_SAFE_INTEGER)
      assert.equal(b.incomplete, true, '写侧溢出要标降级')
    }
    assert.ok(!JSON.stringify(env.notifyState()).includes('9007199254740992'))
    const s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.totals.deferred, Number.MAX_SAFE_INTEGER)
    assert.ok(s.json.metricsDegraded.some((d) => (d.issues || []).includes('marked-incomplete')))
  } finally { env.cleanup() }
})

test('notify stats：failed 分类合计与总数不一致时给提示，不覆盖原分类', () => {
  const env = makeEnv()
  try {
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    const at = new Date().toISOString()
    env.writeNotifyState({
      version: 1, lastSeq: 1, known: {}, lastSweepAt: null, lastError: null,
      wakes: [{
        id: 'wake-class-sum', seq: 1, account: 'qwen', source: 'task', sources: ['task'], state: 'failed',
        target: { kind: 'qwen' }, entryId: 'notify-wake-class-sum', createdAt: at, claimedAt: at, enqueuedAt: at,
        failureKind: 'manual', failureCategory: 'arrearage',
        history: [
          { at, action: 'claimed', statsExclude: true },
          { at, action: 'claimed', note: 'attempt', counted: true },
          { at, action: 'failed', note: '千问：[未投递] 欠费', counted: true },
        ],
      }],
      metrics: {
        version: 1, startedAt: at,
        accounts: { qwen: { [today]: {
          attempts: 1, retries: 0, enqueued: 0, failed: 1, unknown: 0, read: 0, closed: 0, deferred: 0,
          failedByKind: { manual: 1 }, failedByCategory: { arrearage: 1 }, deferredByReason: {},
        } } },
      },
    })
    const s = env.notifyJson(['stats', '--as', 'qwen'])
    assert.equal(s.code, 0, s.out)
    assert.equal(s.json.totals.failed, 1)
    assert.deepEqual(s.json.totals.failedByClass, {}, '不从 counted history note 覆盖/补造原分类')
    assert.ok(s.json.metricsDegraded.some((d) => (d.issues || []).includes('failedByClass-sum-mismatch')), '缺 failedByClass 要提示覆盖不全')
  } finally { env.cleanup() }
})

test('notify list：pendingPull 保存最近一次展示快照；未决期间 sweep 不覆盖旧 wake.items，迟到证据后旧 read items 仍是 A', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const a = env.taskJson(['add', '事项A', '--as', 'aheng', '--to', 'qwen']).json.task
    const b = env.taskJson(['add', '事项B', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', a.id, '--reason', '缺A', '--as', 'aheng']).code, 0)
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    { const cur = env.notifyState(); const w = cur.wakes[0]
      w.state = 'claimed'; w.enqueuedAt = null; w.entryId = 'notify-missing-' + w.id
      w.history = w.history.filter((h) => h.action !== 'enqueued')
      w.claimedAt = new Date().toISOString(); w.updatedAt = w.claimedAt
      cur.metrics.accounts.qwen[today].enqueued = 0
      env.writeNotifyState(cur)
    }
    let li = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    let st = env.notifyState()
    assert.equal(st.wakes[0].state, 'claimed')
    assert.deepEqual(st.wakes[0].pendingPull.items.map((x) => x.taskId), [a.id])
    assert.deepEqual(st.wakes[0].items.map((x) => x.taskId), [a.id])
    // 事项直接换成 B（A 完成、B 阻塞；不经过 list/sweep）
    { const board = env.board()
      const ta = board.tasks.find((x) => x.id === a.id); ta.status = 'done'; ta.blockedReason = null
      const tb = board.tasks.find((x) => x.id === b.id); tb.status = 'blocked'; tb.blockedReason = '缺B'
      if (!Array.isArray(tb.history)) tb.history = []
      tb.history.push({ at: new Date().toISOString(), by: 'aheng', byName: '阿衡', action: 'blocked', note: '缺B' })
      env.writeBoard(board)
    }
    // 未过期、无证据的中间 sweep：不能把旧 wake.items/展示快照覆盖成 B
    assert.equal(env.notifyJson(['sweep', '--as', 'qwen']).code, 0)
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'claimed')
    assert.deepEqual(st.wakes[0].pendingPull.items.map((x) => x.taskId), [a.id], '未决期间的展示快照仍是 A')
    assert.deepEqual(st.wakes[0].items.map((x) => x.taskId), [a.id], 'sweep 不能用后来出现的 B 覆盖旧 wake.items')
    assert.equal(env.inboxEntries().length, 1, '中间 sweep 不投递 B')
    // 迟到证据：step1 恢复 enqueued，pending 结算为 read；旧 read items 仍应是 A，B 独立新建唤醒
    fs.appendFileSync(path.join(env.data, 'collab', 'inbox.jsonl'),
      JSON.stringify({ id: st.wakes[0].entryId, room: 'owner-to-qwen', at: new Date().toISOString() }) + '\n')
    const before = env.inboxEntries().length
    const sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    st = env.notifyState()
    const oldWake = st.wakes[0]
    assert.equal(oldWake.state, 'read')
    assert.deepEqual(oldWake.items.map((x) => x.taskId), [a.id], '旧 read 不能把只看过的 A 显示成 B')
    assert.equal(oldWake.pendingPull, undefined)
    assert.equal(oldWake.deliveryUncertain, undefined)
    const freshWake = st.wakes.find((w) => w.id !== oldWake.id)
    assert.ok(freshWake, 'B 应独立新建唤醒')
    assert.equal(freshWake.state, 'enqueued')
    assert.deepEqual(freshWake.items.map((x) => x.taskId), [b.id])
    assert.equal(env.inboxEntries().length, before + 1, 'B 独立投递一次')
    // 再次 list 才更新展示快照：此时 B 已另建唤醒（非 pending），旧 read 仍保持 A
    li = env.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    st = env.notifyState()
    assert.deepEqual(st.wakes.find((w) => w.id === oldWake.id).items.map((x) => x.taskId), [a.id])
  } finally { env.cleanup() }

  // 未决期间再次 list（已带入队证据）：本次实际展示 B，旧 wake 快照/items 更新为 B 并落实 read；B 已展示不另投递
  {
    const env = makeEnv()
    try {
      env.setIdle('qwen')
      subscribeWake(env, 'qwen', true)
      const a = env.taskJson(['add', '快照A', '--as', 'aheng', '--to', 'qwen']).json.task
      const b = env.taskJson(['add', '快照B', '--as', 'aheng', '--to', 'qwen']).json.task
      assert.equal(env.taskJson(['blocked', a.id, '--reason', '缺A', '--as', 'aheng']).code, 0)
      const p2 = (x) => String(x).padStart(2, '0')
      const dateKey2 = (d) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
      const today2 = dateKey2(new Date())
      { const cur = env.notifyState(); const w = cur.wakes[0]
        w.state = 'claimed'; w.enqueuedAt = null; w.entryId = 'notify-missing-' + w.id
        w.history = w.history.filter((h) => h.action !== 'enqueued')
        w.claimedAt = new Date().toISOString(); w.updatedAt = w.claimedAt
        cur.metrics.accounts.qwen[today2].enqueued = 0
        env.writeNotifyState(cur)
      }
      assert.equal(env.notifyJson(['list', '--as', 'qwen']).code, 0)
      // A 换 B
      { const board = env.board()
        const ta = board.tasks.find((x) => x.id === a.id); ta.status = 'done'; ta.blockedReason = null
        const tb = board.tasks.find((x) => x.id === b.id); tb.status = 'blocked'; tb.blockedReason = '缺B'
        if (!Array.isArray(tb.history)) tb.history = []
        tb.history.push({ at: new Date().toISOString(), by: 'aheng', byName: '阿衡', action: 'blocked', note: '缺B' })
        env.writeBoard(board)
      }
      // 入队证据先到（尚未 sweep）
      const entryId2 = env.notifyState().wakes[0].entryId
      fs.appendFileSync(path.join(env.data, 'collab', 'inbox.jsonl'),
        JSON.stringify({ id: entryId2, room: 'owner-to-qwen', at: new Date().toISOString() }) + '\n')
      const before = env.inboxEntries().length
      const li = env.notifyJson(['list', '--as', 'qwen'])
      assert.equal(li.code, 0, li.out)
      assert.deepEqual(li.json.items.map((x) => x.taskId), [b.id], '第二次 list 实际展示 B')
      const st = env.notifyState()
      const w = st.wakes[0]
      assert.equal(w.state, 'read')
      assert.deepEqual(w.items.map((x) => x.taskId), [b.id], '再次 list 才更新展示快照')
      assert.equal(w.pendingPull, undefined)
      assert.equal(w.deliveryUncertain, undefined)
      assert.ok(st.known.qwen.task[b.id] !== undefined, 'B 已展示记 known')
      assert.equal(env.inboxEntries().length, before, 'list 不投递/不重发')
      // 之后 sweep 不为已展示的 B 新建唤醒
      assert.equal(env.notifyJson(['sweep', '--as', 'qwen']).code, 0)
      const st2 = env.notifyState()
      assert.equal(st2.wakes.length, 1)
      assert.equal(env.inboxEntries().length, before)
    } finally { env.cleanup() }
  }
})

test('notify list/sweep：pendingPull 同时有本次入队证据与明确未投递回执时两路结果一致，不靠 read 绕过失败', () => {
  const p = (x) => String(x).padStart(2, '0')
  const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
  const today = dateKey(new Date())
  const prep = () => {
    const env = makeEnv()
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const a = env.taskJson(['add', '回执顺序', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', a.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    { const cur = env.notifyState(); const w = cur.wakes[0]
      w.state = 'claimed'; w.enqueuedAt = null; w.entryId = 'notify-missing-' + w.id
      w.history = w.history.filter((h) => h.action !== 'enqueued')
      w.claimedAt = new Date().toISOString(); w.updatedAt = w.claimedAt
      for (const day of Object.values(cur.metrics.accounts.qwen)) day.enqueued = 0
      env.writeNotifyState(cur)
    }
    assert.equal(env.notifyJson(['list', '--as', 'qwen']).code, 0)
    const cur = env.notifyState()
    const w = cur.wakes[0]
    assert.ok(w.pendingPull, '先有已展示 pendingPull 快照')
    const entryId = w.entryId
    // 同一时刻同时具备：本次 entryId 的入队证据 + 匹配本次尝试时间的明确未投递回执
    fs.appendFileSync(path.join(env.data, 'collab', 'inbox.jsonl'),
      JSON.stringify({ id: entryId, room: 'owner-to-qwen', at: new Date().toISOString() }) + '\n')
    fs.appendFileSync(path.join(env.data, 'collab', 'inbox-receipts.jsonl'),
      JSON.stringify({ id: entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] HTTP 403 Forbidden' }) + '\n')
    return env
  }
  const envA = prep()
  let bucketA
  try {
    const sw = envA.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    const st = envA.notifyState()
    const w = st.wakes[0]
    bucketA = st.metrics.accounts.qwen[today]
    assert.equal(w.state, 'closed')
    assert.equal(w.closeReason, 'displayed-delivery-failed')
    assert.equal(bucketA.read, 0)
    assert.equal(bucketA.failed, 1)
    assert.equal(bucketA.closed, 1)
    assert.equal(bucketA.enqueued, 1)
    assert.ok(w.history.some((h) => h.action === 'failed'))
  } finally { envA.cleanup() }
  const envB = prep()
  try {
    const beforeInbox = envB.inboxEntries().length
    const li = envB.notifyJson(['list', '--as', 'qwen'])
    assert.equal(li.code, 0, li.out)
    let st = envB.notifyState()
    let w = st.wakes[0]
    assert.equal(w.state, 'closed', 'list 要用已有回执判定，不能靠 read 绕过失败')
    assert.equal(w.closeReason, 'displayed-delivery-failed')
    assert.equal(st.metrics.accounts.qwen[today].read, 0)
    assert.equal(st.metrics.accounts.qwen[today].failed, 1)
    assert.equal(envB.inboxEntries().length, beforeInbox, 'list 不投递/不重发')
    assert.equal(envB.notifyJson(['sweep', '--as', 'qwen']).code, 0)
    st = envB.notifyState()
    w = st.wakes[0]
    assert.equal(w.state, 'closed')
    assert.deepEqual(st.metrics.accounts.qwen[today], bucketA, '先 list 后 sweep 与先 sweep 的统计一致')
  } finally { envB.cleanup() }
  // 已入队（非 pending）且已有有效明确未投递回执：list 先也要先落实 failed 再标 read，与先 sweep 后 list 一致
  const prepEnqueued = () => {
    const env = makeEnv()
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const a = env.taskJson(['add', '已入队回执顺序', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', a.id, '--reason', '缺Q', '--as', 'aheng']).code, 0)
    const entryId = env.notifyState().wakes[0].entryId
    fs.appendFileSync(path.join(env.data, 'collab', 'inbox-receipts.jsonl'),
      JSON.stringify({ id: entryId, at: new Date().toISOString(), room: 'owner-to-qwen', ok: false, reason: 'dispatch-failed', error: '千问：[未投递] HTTP 403 Forbidden' }) + '\n')
    return env
  }
  const envC = prepEnqueued()
  let bucketC
  try {
    const beforeInbox = envC.inboxEntries().length
    assert.equal(envC.notifyJson(['list', '--as', 'qwen']).code, 0)
    let st = envC.notifyState()
    assert.equal(st.wakes[0].state, 'read')
    bucketC = st.metrics.accounts.qwen[today]
    assert.equal(bucketC.failed, 1, 'list 先用已有回执记 failed，不靠 read 绕过')
    assert.equal(bucketC.read, 1)
    assert.equal(bucketC.closed, 0)
    assert.equal(envC.inboxEntries().length, beforeInbox, 'list 不投递/不重发')
    assert.equal(envC.notifyJson(['sweep', '--as', 'qwen']).code, 0)
    st = envC.notifyState()
    assert.deepEqual(st.metrics.accounts.qwen[today], bucketC, 'list 已应用的回执 sweep 不能重复计')
  } finally { envC.cleanup() }
  const envD = prepEnqueued()
  try {
    assert.equal(envD.notifyJson(['sweep', '--as', 'qwen']).code, 0)
    assert.equal(envD.notifyState().wakes[0].state, 'failed')
    assert.equal(envD.notifyJson(['list', '--as', 'qwen']).code, 0)
    const st = envD.notifyState()
    assert.equal(st.wakes[0].state, 'read')
    assert.equal(st.metrics.accounts.qwen[today].failed, 1)
    assert.equal(st.metrics.accounts.qwen[today].read, 1)
    assert.equal(st.metrics.accounts.qwen[today].closed, 0)
    assert.deepEqual(st.metrics.accounts.qwen[today], bucketC, '先 sweep 后 list 与先 list 统计一致')
  } finally { envD.cleanup() }
})

test('notify explain：pendingPull 未决时预测 waiting-open-wake，不报 wouldUpdateItems/would-close，实际 sweep 不改 items', () => {
  const env = makeEnv()
  try {
    env.setIdle('qwen')
    subscribeWake(env, 'qwen', true)
    const a = env.taskJson(['add', '诊断快照A', '--as', 'aheng', '--to', 'qwen']).json.task
    const b = env.taskJson(['add', '诊断快照B', '--as', 'aheng', '--to', 'qwen']).json.task
    assert.equal(env.taskJson(['blocked', a.id, '--reason', '缺A', '--as', 'aheng']).code, 0)
    const p = (x) => String(x).padStart(2, '0')
    const dateKey = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    const today = dateKey(new Date())
    { const cur = env.notifyState(); const w = cur.wakes[0]
      w.state = 'claimed'; w.enqueuedAt = null; w.entryId = 'notify-missing-' + w.id
      w.history = w.history.filter((h) => h.action !== 'enqueued')
      w.claimedAt = new Date().toISOString(); w.updatedAt = w.claimedAt
      cur.metrics.accounts.qwen[today].enqueued = 0
      env.writeNotifyState(cur)
    }
    assert.equal(env.notifyJson(['list', '--as', 'qwen']).code, 0)
    // A 换成 B（不 sweep；claimed 未过期）
    { const board = env.board()
      const ta = board.tasks.find((x) => x.id === a.id); ta.status = 'done'; ta.blockedReason = null
      const tb = board.tasks.find((x) => x.id === b.id); tb.status = 'blocked'; tb.blockedReason = '缺B'
      if (!Array.isArray(tb.history)) tb.history = []
      tb.history.push({ at: new Date().toISOString(), by: 'aheng', byName: '阿衡', action: 'blocked', note: '缺B' })
      env.writeBoard(board)
    }
    let ex = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(ex.code, 0, ex.out)
    assert.equal(ex.json.wakes.open.state, 'claimed')
    assert.deepEqual(ex.json.wakes.open.items.map((x) => x.taskId), [a.id])
    assert.equal(ex.json.decision.action, 'waiting-open-wake', '未决时优先返回已有打开唤醒')
    assert.equal(ex.json.decision.wouldUpdateItems, false, '未决不覆盖旧 items，不预测更新')
    assert.equal(ex.json.decision.wouldAttemptDelivery, false)
    assert.ok(!ex.json.decision.reasons.includes('items-would-update'))
    assert.ok(!ex.json.decision.reasons.includes('open-wake-would-close'))
    assert.equal(ex.json.totals.fresh, 1, '保留当前新项计数')
    assert.equal(ex.json.sources.task.fresh, 1)
    let sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    assert.deepEqual(sw.json.results, [], '实际 sweep 不应更新 items')
    let st = env.notifyState()
    assert.equal(st.wakes[0].state, 'claimed')
    assert.deepEqual(st.wakes[0].items.map((x) => x.taskId), [a.id])
    assert.equal(env.inboxEntries().length, 1)

    // 当前没有任何有效项：explain 也不报 would-close
    { const board = env.board()
      const tb = board.tasks.find((x) => x.id === b.id); tb.status = 'done'; tb.blockedReason = null
      env.writeBoard(board)
    }
    ex = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(ex.code, 0, ex.out)
    assert.equal(ex.json.decision.action, 'waiting-open-wake')
    assert.equal(ex.json.decision.wouldUpdateItems, false)
    assert.ok(!ex.json.decision.reasons.includes('open-wake-would-close'))
    sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    assert.deepEqual(sw.json.results, [])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'claimed')
    assert.deepEqual(st.wakes[0].items.map((x) => x.taskId), [a.id])

    // 暂停订阅：explain 仍优先 waiting-open-wake（不预测关闭/不变成 no-subscriptions），sweep 不动
    assert.equal(env.watchJson(['pause', 'task', '--as', 'qwen']).code, 0)
    ex = env.notifyJson(['explain', '--as', 'qwen'])
    assert.equal(ex.code, 0, ex.out)
    assert.equal(ex.json.decision.action, 'waiting-open-wake')
    assert.ok(!ex.json.decision.reasons.includes('open-wake-would-close'))
    sw = env.notifyJson(['sweep', '--as', 'qwen'])
    assert.equal(sw.code, 0, sw.out)
    assert.deepEqual(sw.json.results, [])
    st = env.notifyState()
    assert.equal(st.wakes[0].state, 'claimed')
    assert.deepEqual(st.wakes[0].items.map((x) => x.taskId), [a.id])
    assert.equal(env.inboxEntries().length, 1, 'explain 全程只读，无新增投递')
  } finally { env.cleanup() }
})

test('notify review 来源：默认不唤醒，watch on 后待复核入队；reviewId+seq 去重，重开/再提交与通过正确联动', () => {
  const env = makeEnv()
  try {
    env.setIdle('aheng')
    subscribeSourceWake(env, 'aheng', 'review', false)
    const add = env.runJson('review', ['add', '待复核问题', '--to', 'qwen', '--severity', 'P1', '--repro', '复现步骤', '--suggestion', '建议', '--commit', '1234abc', '--as', 'aheng'])
    assert.equal(add.code, 0, add.out)
    const rv = add.json.review
    assert.equal(rv.status, 'open')
    const sub1 = env.runJson('review', ['submit', rv.id, '--seq', String(rv.seq), '--note', '已修复', '--commit', 'abcdef1', '--as', 'qwen'])
    assert.equal(sub1.code, 0, sub1.out)
    const p1 = sub1.json.review
    assert.equal(p1.status, 'pending')
    assert.ok(p1.seq > rv.seq)
    let st = env.notifyState()
    assert.equal(st.wakes.length, 0, 'review 来源默认 wake=false，不唤醒')
    assert.equal(env.inboxEntries().length, 0)
    const ex0 = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(ex0.code, 0, ex0.out)
    assert.equal(ex0.json.sources.review.subscribed, true)
    assert.equal(ex0.json.sources.review.wake, false)
    assert.equal(ex0.json.sources.review.valid, 1)
    assert.equal(ex0.json.sources.review.visible, 1)
    assert.equal(ex0.json.sources.review.remindable, 0)
    assert.equal(ex0.json.sources.review.fresh, 0)
    assert.equal(ex0.json.totals.valid, 1)

    // 明确开启唤醒后，下一次补查发现待复核项并只入队一次
    assert.equal(env.watchJson(['on', 'review', '--as', 'aheng']).json.subscription.wake, true)
    const sw = env.notifyJson(['sweep', '--as', 'aheng'])
    assert.equal(sw.code, 0, sw.out)
    st = env.notifyState()
    assert.equal(st.wakes.length, 1)
    assert.equal(st.wakes[0].state, 'enqueued')
    assert.equal(st.wakes[0].source, 'review')
    assert.deepEqual(st.wakes[0].sources, ['review'])
    assert.equal(st.wakes[0].items[0].source, 'review')
    assert.equal(st.wakes[0].items[0].reviewId, rv.id)
    assert.equal(st.wakes[0].items[0].seq, p1.seq)
    assert.equal(env.inboxEntries().length, 1)
    const ex1 = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(ex1.code, 0, ex1.out)
    assert.equal(ex1.json.sources.review.fresh, 1)
    assert.equal(ex1.json.sources.review.freshItems[0].reviewId, rv.id)
    assert.equal(ex1.json.sources.review.freshItems[0].seq, p1.seq)
    assert.equal(ex1.json.sources.review.remindable, 1)
    assert.equal(ex1.json.decision.action, 'waiting-open-wake')
    assert.ok(!JSON.stringify(ex1.json).includes('待复核问题'), 'explain 不泄露 review 标题')

    // list：显示 review 待办并标已读；known.review 记录 reviewId→seq
    const li = env.notifyJson(['list', '--as', 'aheng'])
    assert.equal(li.code, 0, li.out)
    assert.equal(li.json.count, 1)
    assert.equal(li.json.items[0].source, 'review')
    assert.equal(li.json.wake.state, 'read')
    assert.match(env.notify(['list', '--as', 'aheng']).out, /\[review\].*review pass/)
    st = env.notifyState()
    assert.equal(st.known.aheng.review[rv.id], p1.seq)
    assert.equal(env.notifyJson(['sweep', '--as', 'aheng']).code, 0)
    st = env.notifyState()
    assert.equal(st.wakes.length, 1, '同一 reviewId+seq 不再重复唤醒')
    assert.equal(env.inboxEntries().length, 1)

    // 重开（待复核项消失）→ 清理 known；再次提交获得新 seq → 新唤醒
    const reopen = env.runJson('review', ['reopen', rv.id, '--seq', String(p1.seq), '--note', '还要改', '--as', 'aheng'])
    assert.equal(reopen.code, 0, reopen.out)
    assert.equal(reopen.json.review.status, 'open')
    st = env.notifyState()
    assert.equal(st.known.aheng.review[rv.id], undefined, '不再待复核的 review known 被清理')
    assert.equal(st.wakes.length, 1)
    const sub2 = env.runJson('review', ['submit', rv.id, '--seq', String(reopen.json.review.seq), '--note', '又修', '--snapshot', 'patch-v2', '--as', 'qwen'])
    assert.equal(sub2.code, 0, sub2.out)
    const p2 = sub2.json.review
    assert.ok(p2.seq > p1.seq)
    st = env.notifyState()
    assert.equal(st.wakes.length, 2, '新提交新 seq 产生一次新唤醒')
    const w2 = st.wakes.find((w) => w.state === 'enqueued')
    assert.ok(w2)
    assert.equal(w2.items[0].reviewId, rv.id)
    assert.equal(w2.items[0].seq, p2.seq)
    assert.equal(env.inboxEntries().length, 2)
    assert.equal(env.notifyJson(['list', '--as', 'aheng']).json.wake.state, 'read')
    st = env.notifyState()
    assert.equal(st.known.aheng.review[rv.id], p2.seq)
    const ex2 = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(ex2.json.sources.review.valid, 1)
    assert.equal(ex2.json.sources.review.fresh, 0)

    // 通过：待复核项消失，不产生新唤醒，known 清理；review 验证不泄露标题
    const pass = env.runJson('review', ['pass', rv.id, '--seq', String(p2.seq), '--note', '通过', '--as', 'aheng'])
    assert.equal(pass.code, 0, pass.out)
    st = env.notifyState()
    assert.equal(st.wakes.length, 2)
    assert.equal(st.known.aheng.review[rv.id], undefined)
    const ex3 = env.notifyJson(['explain', '--as', 'aheng'])
    assert.equal(ex3.json.sources.review.valid, 0)
    assert.equal(ex3.json.sources.review.fresh, 0)
  } finally { env.cleanup() }
})

test('notify：空数据根无 accounts.json 时合法子命令 --help/-h 可用；普通命令仍报错且不写盘', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsfront-notify-empty-'))
  const data = path.join(root, 'data')
  fs.mkdirSync(data)
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args) => {
    const r = spawnSync(process.execPath, [AGENT, ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const tree = (dir) => {
    const out = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        out.push(path.relative(dir, p).replace(/\\/g, '/') + (e.isDirectory() ? '/' : ''))
        if (e.isDirectory()) walk(p)
      }
    }
    walk(dir)
    return out.sort()
  }
  try {
    const before = tree(root)
    for (const cmd of ['list', 'ls', 'show', 'sweep', 'tick', 'retry', 'explain', 'stats']) {
      for (const flag of ['--help', '-h']) {
        const r = run(['notify', cmd, flag])
        assert.equal(r.code, 0, cmd + ' ' + flag + '：' + r.out)
        assert.match(r.stdout, /常规用法/)
        assert.match(r.stdout, /notify help detail/)
        assert.doesNotMatch(r.out, /读不了账号表|ENOENT/)
      }
    }
    const withAs = run(['notify', 'list', '--as', 'nobody', '--help'])
    assert.equal(withAs.code, 0, withAs.out)
    assert.match(withAs.stdout, /常规用法/)
    const detail = run(['notify', 'help', 'detail'])
    assert.equal(detail.code, 0, detail.out)
    assert.match(detail.stdout, /边界与细节/)
    assert.match(detail.stdout, /OpenCode 通知仅单向送达/)
    assert.match(detail.stdout, /收件人需自己运行 notify list/)
    // 不带 help 时仍按正常业务校验：空库读账号表失败
    for (const cmd of ['list', 'show', 'sweep', 'retry', 'explain', 'stats']) {
      const r = run(['notify', cmd])
      assert.notEqual(r.code, 0, cmd + ' 应因缺账号表失败')
      assert.match(r.stderr, /账号表/)
    }
    const badSub = run(['notify', 'nope'])
    assert.notEqual(badSub.code, 0)
    assert.match(badSub.stderr, /不认识的 notify 子命令/)
    const badArg = run(['notify', 'list', '--help', '--bogus'])
    assert.notEqual(badArg.code, 0)
    assert.match(badArg.stderr, /不认识的参数/)
    assert.deepEqual(tree(root), before, '查看帮助不应在空数据根或根目录落盘')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

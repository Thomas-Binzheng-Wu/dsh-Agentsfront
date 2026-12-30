import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-30：工作钩子（runtime lease）+ 总览工作中暂存（held.json，由 dsh-collab 写、此处只读）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const T = (s) => '2026-12-30T' + s + 'Z'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-work-hold-'))
  const data = path.join(root, 'data')
  const wsA = path.join(root, 'ws-alice'), wsB = path.join(root, 'ws-bob'), wsW = path.join(root, 'ws-wechat'), wsProto = path.join(root, 'ws-proto')
  for (const p of [data, wsA, wsB, wsW, wsProto]) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'alice', nickname: 'Alice', workspace: wsA, transport: { kind: 'dsh' }, sessionId: 's-a' },
    { id: 'bob', nickname: 'Bob', workspace: wsB, transport: { kind: 'qwen', target: 'primary' } },
    { id: '__proto__', nickname: '原型', workspace: wsProto, transport: { kind: 'dsh' }, sessionId: 's-proto' },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: wsW },
  ] }, null, 2))
  const collab = path.join(data, 'collab')
  const dshHome = path.join(root, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const env = { ...process.env, AGENTS_FRONT_DATA: data, AGENTS_FRONT_DSH_HOME: dshHome, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, ...args], { cwd: opts.cwd || root, env, encoding: 'utf8', timeout: 60000 })
    let json = null; try { json = JSON.parse(r.stdout || '') } catch { }
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '', json }
  }
  const pr = (args) => { const r = run(['presence', ...args]); return r }
  const prj = (args) => {
    const r = pr([...args, '--json'])
    let json = null; try { json = JSON.parse(r.stdout || '') } catch { }
    return { ...r, json }
  }
  return { root, data, collab, wsA, wsB, env, run, pr, prj, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('presence hook：lease/token 并发、心跳、TTL 过期 unknown、不改自报/签名；坏 work-state 拒写保原件', async () => {
  const env = makeEnv()
  try {
    // 自报与签名先设好，后面验证钩子完全不动它们
    assert.equal(env.pr(['set', 'away', '--note', '自报暂离', '--as', 'alice']).code, 0)
    assert.equal(env.pr(['signature', 'set', '签名甲', '--as', 'alice']).code, 0)
    // 1) start（带 label / ttl）
    let a = env.prj(['hook', 'start', '--label', '写文档', '--ttl', '30m', '--as', 'alice'])
    assert.equal(a.code, 0, a.out)
    assert.equal(a.json.ok, true)
    assert.equal(a.json.action, 'hook.start')
    assert.equal(a.json.lease.label, '写文档')
    assert.equal(a.json.runtime.state, 'working')
    assert.equal(a.json.runtime.active, 1)
    const lease1 = a.json.lease.id
    assert.match(lease1, /^hook-/)
    const wsFile = path.join(env.collab, 'work-state.json')
    let ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    assert.equal(ws.version, 1)
    assert.equal(ws.accounts.alice.state, 'working')
    assert.equal(ws.accounts.alice.leases.length, 1)
    assert.ok(ws.accounts.alice.keys.includes('id:alice'))
    assert.ok(ws.accounts.alice.keys.includes('session:s-a'))
    assert.ok(ws.accounts.alice.keys.some((k) => k.startsWith('ws:')))

    // 2) 自报仍是 away，签名不变；runtime 是独立一层
    let show = env.prj(['show', '--as', 'alice'])
    assert.equal(show.code, 0, show.out)
    let me = show.json.members[0]
    assert.equal(me.status.state, 'away')
    assert.equal(me.status.note, '自报暂离')
    assert.equal(me.signature.text, '签名甲')
    assert.equal(me.runtime.state, 'working')
    assert.equal(me.runtime.source, 'hook')
    assert.equal(me.runtime.label, '写文档')

    // 3) 桥账号 keys 用 bridge:kind:target
    const b = env.prj(['hook', 'start', '--as', 'bob'])
    assert.equal(b.code, 0, b.out)
    ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    assert.deepEqual(ws.accounts.bob.keys.sort(), ['bridge:qwen:primary', 'id:bob'].concat(ws.accounts.bob.keys.filter((k) => k.startsWith('ws:'))).sort())
    assert.ok(ws.accounts.bob.keys.some((k) => k.startsWith('ws:')))
    assert.equal(env.prj(['hook', 'end', b.json.lease.id, '--as', 'bob']).code, 0)

    // 4) 同账号并发 lease；别人的 token 不能结束
    const a2 = env.prj(['hook', 'start', '--label', '第二个', '--as', 'alice'])
    assert.equal(a2.code, 0, a2.out)
    assert.notEqual(a2.json.lease.id, lease1)
    assert.equal(a2.json.runtime.active, 2)
    let r = env.run(['presence', 'hook', 'end', lease1, '--as', 'bob'])
    assert.equal(r.code, 1, r.out)
    show = env.prj(['show', '--as', 'alice'])
    assert.equal(show.json.members[0].runtime.active, 2)
    // 结束第一个 → 仍 working（active 1）；结束第二个 → idle
    let e1 = env.prj(['hook', 'end', lease1, '--as', 'alice'])
    assert.equal(e1.code, 0, e1.out)
    assert.equal(e1.json.runtime.state, 'working')
    assert.equal(e1.json.runtime.active, 1)
    let e2 = env.prj(['hook', 'end', a2.json.lease.id, '--as', 'alice'])
    assert.equal(e2.code, 0, e2.out)
    assert.equal(e2.json.runtime.state, 'idle')
    assert.equal(e2.json.runtime.active, 0)
    assert.equal(e2.json.idle, true)
    show = env.prj(['show', '--as', 'alice'])
    assert.equal(show.json.members[0].runtime.state, 'idle')
    assert.equal(show.json.members[0].status.state, 'away')
    assert.equal(show.json.members[0].signature.text, '签名甲')

    // 5) heartbeat 续期（--ttl 1h）后 expiresAt 变晚
    const c = env.prj(['hook', 'start', '--as', 'alice'])
    const before = c.json.lease.expiresAt
    await sleep(80)
    const hb = env.prj(['hook', 'heartbeat', c.json.lease.id, '--ttl', '1h', '--as', 'alice'])
    assert.equal(hb.code, 0, hb.out)
    assert.ok(Date.parse(hb.json.lease.expiresAt) > Date.parse(before), 'heartbeat extends expiresAt')
    assert.equal(env.prj(['hook', 'end', c.json.lease.id, '--as', 'alice']).code, 0)

    // 6) TTL 过期：读取时变 unknown（不显示空闲），过期 lease 的 end 仍能收尾
    const e = env.prj(['hook', 'start', '--ttl', '1s', '--as', 'alice'])
    assert.equal(e.code, 0, e.out)
    await sleep(1150)
    show = env.prj(['show', '--as', 'alice'])
    assert.equal(show.json.members[0].runtime.state, 'unknown')
    assert.equal(show.json.members[0].runtime.expired, true)
    assert.equal(show.json.members[0].status.state, 'away')
    const expEnd = env.prj(['hook', 'end', e.json.lease.id, '--as', 'alice'])
    assert.equal(expEnd.code, 0, expEnd.out)
    assert.equal(expEnd.json.runtime.state, 'idle')

    // 7) 非法：owner 不能 start；超过 24h 的 ttl 拒绝；hook end 不接受 --ttl
    assert.equal(env.run(['presence', 'hook', 'start', '--as', 'owner']).code, 1)
    assert.equal(env.run(['presence', 'hook', 'start', '--ttl', '25h', '--as', 'alice']).code, 1)
    const tt = env.run(['presence', 'hook', 'start', '--label', '文本', '--as', 'alice'])
    assert.equal(tt.code, 0, tt.out)
    assert.match(tt.out, /工作钩子已开始/)
    const m = /lease：(hook-[A-Za-z0-9-]+)/.exec(tt.out)
    assert.ok(m, 'text output includes lease id: ' + tt.out.slice(0, 200))
    assert.equal(env.run(['presence', 'hook', 'end', m[1], '--ttl', '1m', '--as', 'alice']).code, 1)
    assert.equal(env.run(['presence', 'hook', 'end', m[1], '--as', 'alice']).code, 0)

    // 7b) 标签从有效 lease 派生：并发 A/B，先 end B 仍显示 A 的标签
    const la = env.prj(['hook', 'start', '--label', '甲任务', '--as', 'alice'])
    assert.equal(la.code, 0, la.out)
    const lb = env.prj(['hook', 'start', '--label', '乙任务', '--as', 'alice'])
    assert.equal(lb.code, 0, lb.out)
    const endB = env.prj(['hook', 'end', lb.json.lease.id, '--as', 'alice'])
    assert.equal(endB.code, 0, endB.out)
    assert.equal(endB.json.runtime.label, '甲任务', 'label must come from active lease')
    assert.equal(env.prj(['hook', 'end', la.json.lease.id, '--as', 'alice']).code, 0)

    // 7c) 特殊账号 id __proto__：自有键写入 + runtime working（不是 unknown / 空 accounts）
    const pst = env.prj(['hook', 'start', '--label', '原型任务', '--as', '__proto__'])
    assert.equal(pst.code, 0, pst.out)
    assert.equal(pst.json.runtime.state, 'working')
    const wsRaw = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    assert.ok(Object.prototype.hasOwnProperty.call(wsRaw.accounts, '__proto__'))
    assert.equal(wsRaw.accounts['__proto__'].state, 'working')
    assert.ok(wsRaw.accounts['__proto__'].intervals.length === 0)
    const ownShow = env.prj(['show', '--as', 'owner'])
    const protoMem = ownShow.json.members.find((m) => m.id === '__proto__')
    assert.equal(protoMem.runtime.state, 'working')
    assert.equal(protoMem.runtime.label, '原型任务')
    assert.equal(env.prj(['hook', 'end', pst.json.lease.id, '--as', '__proto__']).code, 0)

    // 8) 坏 work-state：hook 写入拒绝并保留原件；presence show 仍能读（runtime unknown）
    const bad = '{not-json'
    fs.writeFileSync(wsFile, bad)
    r = env.run(['presence', 'hook', 'start', '--as', 'alice'])
    assert.equal(r.code, 1, r.out)
    assert.equal(fs.readFileSync(wsFile, 'utf8'), bad)
    show = env.prj(['show', '--as', 'alice'])
    assert.equal(show.code, 0, show.out)
    assert.equal(show.json.members[0].runtime.state, 'unknown')
  } finally { env.cleanup() }
})

function startServe(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AGENT, 'serve', '--port', '0'], { cwd: env.root, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { } reject(new Error('serve start timeout: ' + out.slice(0, 300))) }, 15000)
    child.stdout.on('data', (d) => {
      out += String(d)
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out)
      if (m) { clearTimeout(timer); resolve({ child, port: Number(m[1]) }) }
    })
    child.stderr.on('data', (d) => { out += String(d) })
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error('serve exited ' + code + ': ' + out.slice(0, 300))) })
  })
}

test('总览页：工作中暂存 held.json 直接可见且文本转义；/api.json 有 held/heldTotal 与 runtime；只读不改文件', async () => {
  const env = makeEnv()
  const srv = await startServe(env)
  try {
    const start = env.prj(['hook', 'start', '--label', '<b>任务</b>', '--as', 'alice'])
    assert.equal(start.code, 0, start.out)
    const heldObj = { version: 1, updatedAt: T('11:00:00.000'), working: { alice: true }, items: [
      { id: 'held-1', heldAt: T('11:00:00.000'), at: T('10:59:00.000'), account: 'alice', scope: 'dm', room: 'owner-to-alice', roomName: '私聊', from: '主人', text: '<img src=x onerror=alert(1)> 新消息', hops: 0, member: { kind: 'session', sessionId: 's-a', label: 'Alice', cwd: env.wsA }, inbox: { id: 'im1', room: 'owner-to-alice', from: '主人', text: '<img src=x onerror=alert(1)> 新消息', at: T('10:59:00.000') } },
      { id: 'held-2', heldAt: T('11:01:00.000'), at: T('10:58:00.000'), account: 'bob', scope: 'group', room: 'default', roomName: '群聊', from: 'Alice', text: '群里的第二条', hops: 0, member: { kind: 'qwen', alias: 'Bob', label: 'Bob', target: 'primary' }, inbox: null, status: 'failed', error: '<b>失败了</b>' },
    ] }
    const heldFile = path.join(env.collab, 'held.json')
    fs.writeFileSync(heldFile, JSON.stringify(heldObj, null, 2) + '\n')
    const workFile = path.join(env.collab, 'work-state.json')
    const beforeHeld = fs.readFileSync(heldFile, 'utf8'), beforeWork = fs.readFileSync(workFile, 'utf8')
    const resp = await fetch('http://127.0.0.1:' + srv.port + '/api.json')
    assert.equal(resp.status, 200)
    const api = await resp.json()
    assert.equal(api.heldTotal, 2)
    assert.equal(api.held.length, 2)
    // 与释放顺序一致：按 at（到达时间）再 heldAt；held-2 的 at 更早但 heldAt 更晚 → 排第一
    assert.deepEqual(api.held.map((x) => x.id), ['held-2', 'held-1'])
    assert.equal(api.held[0].accountName, 'Bob')
    assert.equal(api.held[0].scope, 'group')
    assert.equal(api.held[0].roomName, '群聊')
    assert.equal(api.held[0].targetLabel, 'Bob')
    assert.equal(api.held[0].status, 'failed')
    assert.equal(api.held[0].error, '<b>失败了</b>')
    assert.equal(api.held[1].accountName, 'Alice')
    const alice = api.presence.find((p) => p.id === 'alice')
    assert.equal(alice.runtime.state, 'working')
    assert.equal(alice.runtime.label, '<b>任务</b>')
    const html = await (await fetch('http://127.0.0.1:' + srv.port + '/')).text()
    assert.ok(html.includes('<h2>工作中暂存'), 'held section title present')
    assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'raw HTML from held text must be escaped')
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt; 新消息'))
    assert.ok(html.includes('&lt;b&gt;任务&lt;/b&gt;'), 'runtime label escaped')
    assert.ok(html.includes('群里的第二条'))
    assert.ok(!html.includes('<b>失败了</b>'), 'held error must be escaped')
    assert.ok(html.includes('&lt;b&gt;失败了&lt;/b&gt;'))
    assert.ok(html.includes('释放失败'))
    // 只读：serve 不改 held.json / work-state.json
    assert.equal(fs.readFileSync(heldFile, 'utf8'), beforeHeld)
    assert.equal(fs.readFileSync(workFile, 'utf8'), beforeWork)

    // 旧 held（9579259：无 cycleSeen/status/cycle）可读；坏格式显式告警
    fs.writeFileSync(heldFile, JSON.stringify({ version: 1, updatedAt: T('11:02:00.000'), working: { alice: true }, items: [
      { id: 'held-old', heldAt: T('11:02:00.000'), at: T('11:01:30.000'), account: 'alice', scope: 'dm', room: 'owner-to-alice', roomName: '私聊', from: '主人', text: '旧格式暂存', hops: 0, member: { kind: 'session', sessionId: 's-a', label: 'Alice' }, inbox: { id: 'im-old', room: 'owner-to-alice', from: '主人', text: '旧格式暂存', at: T('11:01:30.000') } },
    ] }))
    const oldApi = await (await fetch('http://127.0.0.1:' + srv.port + '/api.json?t=' + Date.now())).json()
    assert.equal(oldApi.heldError, null)
    assert.equal(oldApi.heldTotal, 1)
    assert.equal(oldApi.held[0].status, 'held')
    fs.writeFileSync(heldFile, JSON.stringify({ version: 2, items: [] }))
    const badApi = await (await fetch('http://127.0.0.1:' + srv.port + '/api.json?t=' + Date.now())).json()
    assert.equal(typeof badApi.heldError, 'string')
    assert.ok(badApi.heldError.length > 0)
    assert.equal(badApi.heldTotal, 0)
    const badHtml = await (await fetch('http://127.0.0.1:' + srv.port + '/?t=' + Date.now())).text()
    assert.ok(badHtml.includes('读不了暂存消息'), 'bad held must show explicit overview warning')
  } finally {
    try { srv.child.kill() } catch { }
    await new Promise((resolve) => {
      if (srv.child.exitCode !== null) { resolve(); return }
      const t = setTimeout(resolve, 3000)
      srv.child.once('exit', () => { clearTimeout(t); resolve() })
    })
    try { env.cleanup() } catch { }
  }
})

test('held 回执进入白名单（outcome/code=held、固定说明、不回传 error）；未知参与方的 held 仍显示在主人总览', async () => {
  const env = makeEnv()
  try {
    fs.mkdirSync(env.collab, { recursive: true })
    fs.writeFileSync(path.join(env.collab, 'inbox-receipts.jsonl'), JSON.stringify({ id: 'r-held', at: T('10:15:00.000'), room: 'owner-to-alice', ok: false, reason: 'held', held: true, error: 'SECRET_HELD_BODY 收件人工作中' }) + '\n')
    let show = env.prj(['show', '--as', 'owner'])
    assert.equal(show.code, 0, show.out)
    const alice = show.json.members.find((m) => m.id === 'alice')
    assert.equal(alice.communication.lastDelivery.outcome, 'held')
    assert.equal(alice.communication.lastDelivery.code, 'held')
    assert.match(alice.communication.lastDelivery.message, /^已暂存/)
    assert.ok(!show.out.includes('SECRET_HELD_BODY'))
    // 文本输出也带固定说明
    const txt = env.pr(['show', '--as', 'owner'])
    assert.match(txt.out, /已暂存（收件人工作中，空闲后送进对话）/)
    assert.ok(!txt.out.includes('SECRET_HELD_BODY'))
  } finally { env.cleanup() }
})

test('memo/sys 把 held 当待释放：settle 不重试、list 显示暂存、retry 拒绝、sys 不计失败', () => {
  const env = makeEnv()
  try {
    const memoDir = path.join(env.data, 'memo')
    fs.mkdirSync(memoDir, { recursive: true })
    fs.mkdirSync(env.collab, { recursive: true })
    const now = Date.now()
    const deliveryId = 'memo-1-alice-test'
    const attemptId = deliveryId + '-a1'
    const due = new Date(now - 302000).toISOString()
    const notes = { version: 1, nextSeq: 2, notes: [{ seq: 1, owner: 'owner', ownerName: '主人', text: '提醒测试', at: due, to: 'alice', status: 'open', deliveryId, attemptId, attemptQueuedAt: due, attempts: 1, firedAt: due, delivery: { state: 'queued', deliveryId, attemptId, room: 'owner-to-alice', queuedAt: due, attempt: 1 } }] }
    fs.writeFileSync(path.join(memoDir, 'notes.json'), JSON.stringify(notes, null, 2) + '\n')
    fs.writeFileSync(path.join(env.collab, 'inbox-receipts.jsonl'), JSON.stringify({ id: attemptId, deliveryId, at: new Date(now - 300000).toISOString(), room: 'owner-to-alice', ok: false, reason: 'held', held: true, error: 'SECRET_HELD_MEMO' }) + '\n')

    // list：识别为工作中暂存，不显示失败
    let r = env.run(['memo', 'list', '--all', '--as', 'owner'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /工作中|暂存/)
    assert.doesNotMatch(r.out, /投递失败/)
    assert.ok(!r.out.includes('SECRET_HELD_MEMO'))

    // tick：到点后 +302s 也不新开 attempt（a2）/不写 inbox
    r = env.run(['memo', 'tick', '--as', 'owner', '--json'])
    const tick = r.json
    assert.ok(tick && Array.isArray(tick.results), r.out)
    const res1 = tick.results.find((x) => x.seq === 1)
    assert.ok(res1 && res1.kind === 'held', JSON.stringify(tick).slice(0, 500))
    assert.equal(fs.existsSync(path.join(env.collab, 'inbox.jsonl')) ? fs.readFileSync(path.join(env.collab, 'inbox.jsonl'), 'utf8').includes(deliveryId) : false, false)
    const afterNotes = JSON.parse(fs.readFileSync(path.join(memoDir, 'notes.json'), 'utf8'))
    const n = afterNotes.notes[0]
    assert.equal(n.attemptId, attemptId, 'held 期间不能开出 a2')
    assert.equal(n.attempts, 1)
    assert.equal(n.nextAttemptAt, undefined)
    assert.equal(n.delivery && n.delivery.state, 'held')
    assert.ok(!fs.readFileSync(path.join(memoDir, 'notes.json'), 'utf8').includes('SECRET_HELD_MEMO'))

    // retry：暂存期间拒绝重试
    r = env.run(['memo', 'retry', '1', '--as', 'owner'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /工作中|暂存/)

    // sys：held 不算失败
    r = env.run(['sys', '--json'])
    assert.ok(r.json && Array.isArray(r.json.checks), r.out.slice(0, 500))
    const collab = r.json.checks.find((c) => c.id === 'collab')
    assert.ok(collab, 'collab check present')
    assert.equal(collab.status, 'ok', collab.detail)
    assert.match(collab.detail, /近 30 分钟失败 0/)
    assert.match(collab.detail, /暂存 1 条，不计失败/)
  } finally { env.cleanup() }
})

test('work-state 旧格式无损迁移、按账号校验（坏记录只影响该账号）、end 区间按最后到期截断', async () => {
  const env = makeEnv()
  try {
    const wsFile = path.join(env.collab, 'work-state.json')
    const now = Date.now()
    const oldStart = new Date(now - 60000).toISOString()
    const oldExp = new Date(now + 600000).toISOString()
    const oldDoc = { version: 1, updatedAt: oldStart, accounts: {
      alice: { state: 'working', since: oldStart, updatedAt: oldStart, keys: ['id:alice', 'session:s-a'], label: '旧任务', leases: [{ id: 'hook-old-a', label: '旧任务', ttlMs: 1800000, startedAt: oldStart, updatedAt: oldStart, expiresAt: oldExp }] },
      bob: { state: 'idle', since: oldStart, updatedAt: oldStart, keys: ['id:bob', 'bridge:qwen:primary'], label: null, leases: [] },
    } }
    fs.mkdirSync(env.collab, { recursive: true })
    fs.writeFileSync(wsFile, JSON.stringify(oldDoc, null, 2) + '\n')
    // 旧格式（1274f03：缺 cycle/intervals）读取可用
    let show = env.prj(['show', '--as', 'owner'])
    assert.equal(show.code, 0, show.out)
    let alice = show.json.members.find((m) => m.id === 'alice')
    let bob = show.json.members.find((m) => m.id === 'bob')
    assert.equal(alice.runtime.state, 'working')
    assert.equal(alice.runtime.label, '旧任务')
    assert.equal(bob.runtime.state, 'idle')
    // 空闲旧记录 start 成功，写入新 schema
    const bs = env.prj(['hook', 'start', '--label', 'Bob 新任务', '--as', 'bob'])
    assert.equal(bs.code, 0, bs.out)
    let ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    assert.equal(ws.accounts.bob.state, 'working')
    assert.ok(Number.isSafeInteger(ws.accounts.bob.cycle) && ws.accounts.bob.cycle >= 2)
    assert.ok(Array.isArray(ws.accounts.bob.intervals))
    // 旧 working 记录的 end 成功：区间按 cycle1 记录，新字段写回
    const ae = env.prj(['hook', 'end', 'hook-old-a', '--as', 'alice'])
    assert.equal(ae.code, 0, ae.out)
    assert.equal(ae.json.runtime.state, 'idle')
    ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    assert.equal(ws.accounts.alice.cycle, 1)
    assert.equal(ws.accounts.alice.intervals.length, 1)
    assert.equal(ws.accounts.alice.intervals[0].cycle, 1)
    assert.equal(ws.accounts.alice.intervals[0].startedAt, oldStart)
    // 按账号校验：删掉 Bob lease.id → Bob unknown，但 Alice 仍 working；坏账号拒绝覆盖并保原件
    const as = env.prj(['hook', 'start', '--label', 'Alice 任务', '--as', 'alice'])
    assert.equal(as.code, 0, as.out)
    const bobLease = JSON.parse(fs.readFileSync(wsFile, 'utf8')).accounts.bob.leases[0]
    ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    delete ws.accounts.bob.leases[0].id
    fs.writeFileSync(wsFile, JSON.stringify(ws, null, 2) + '\n')
    const rawBad = fs.readFileSync(wsFile, 'utf8')
    show = env.prj(['show', '--as', 'owner'])
    assert.equal(show.code, 0, show.out)
    alice = show.json.members.find((m) => m.id === 'alice')
    bob = show.json.members.find((m) => m.id === 'bob')
    assert.equal(alice.runtime.state, 'working')
    assert.equal(bob.runtime.state, 'unknown')
    const badEnd = env.run(['presence', 'hook', 'end', bobLease.id, '--as', 'bob'])
    assert.equal(badEnd.code, 1, badEnd.out)
    assert.equal(fs.readFileSync(wsFile, 'utf8'), rawBad, 'corrupt account record must be preserved byte-for-byte')
    const badStart = env.run(['presence', 'hook', 'start', '--as', 'bob'])
    assert.equal(badStart.code, 1, badStart.out)
    assert.equal(fs.readFileSync(wsFile, 'utf8'), rawBad)
    assert.equal(env.prj(['hook', 'end', as.json.lease.id, '--as', 'alice']).code, 0)
    // 区间结束时间按“最后有效到期和 end 中较早者”：租约 1s，1.3s 后 end → 区间结束 = 到期时间
    const short = env.prj(['hook', 'start', '--ttl', '1s', '--as', 'alice'])
    assert.equal(short.code, 0, short.out)
    const exp = short.json.lease.expiresAt
    await sleep(1300)
    const beforeEnd = Date.now()
    const ended = env.prj(['hook', 'end', short.json.lease.id, '--as', 'alice'])
    assert.equal(ended.code, 0, ended.out)
    ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
    const iv = ws.accounts.alice.intervals[ws.accounts.alice.intervals.length - 1]
    assert.equal(iv.endedAt, exp)
    assert.ok(Date.parse(iv.endedAt) < beforeEnd, 'endedAt must be the earlier lease expiry, not end time')
  } finally { env.cleanup() }
})

test('memo retry：有 attemptId 但无回执且不在 inbox 时不抛 TypeError；held failed 仍待释放，settleDue 不新开 attempt', () => {
  const env = makeEnv()
  try {
    const memoDir = path.join(env.data, 'memo')
    fs.mkdirSync(memoDir, { recursive: true })
    fs.mkdirSync(env.collab, { recursive: true })
    const now = Date.now()
    const due = new Date(now - 302000).toISOString()
    const deliveryId = 'memo-2-alice-test'
    const attemptId = deliveryId + '-a1'
    const notes = { version: 1, nextSeq: 3, notes: [
      { seq: 2, owner: 'owner', ownerName: '主人', text: '无回执旧尝试', at: due, to: 'alice', status: 'open', deliveryId, attemptId, attemptQueuedAt: due, attempts: 1, firedAt: due, delivery: { state: 'failed', deliveryId, attemptId, room: 'owner-to-alice', receiptAt: due, reason: '旧失败' } },
      { seq: 3, owner: 'owner', ownerName: '主人', text: '释放失败的暂存', at: due, to: 'alice', status: 'open', deliveryId: 'memo-3-alice-test', attemptId: 'memo-3-alice-test-a1', attemptQueuedAt: due, attempts: 1, firedAt: due, delivery: { state: 'queued', deliveryId: 'memo-3-alice-test', attemptId: 'memo-3-alice-test-a1', room: 'owner-to-alice', queuedAt: due } },
    ] }
    fs.writeFileSync(path.join(memoDir, 'notes.json'), JSON.stringify(notes, null, 2) + '\n')
    fs.writeFileSync(path.join(env.collab, 'inbox-receipts.jsonl'), JSON.stringify({ id: 'memo-3-alice-test-a1', deliveryId: 'memo-3-alice-test', at: new Date(now - 300000).toISOString(), room: 'owner-to-alice', ok: false, reason: 'dispatch-failed', error: '模拟释放失败' }) + '\n')
    fs.writeFileSync(path.join(env.collab, 'held.json'), JSON.stringify({ version: 1, updatedAt: due, working: { alice: false }, cycleSeen: { alice: 0 }, items: [
      { id: 'held-memo-3', heldAt: due, at: due, account: 'alice', scope: 'dm', room: 'owner-to-alice', roomName: '私聊', from: '主人', text: '释放失败的暂存', hops: 0, member: { kind: 'session', sessionId: 's-a', alias: 'Alice', label: 'Alice' }, inbox: { id: 'memo-3-alice-test-a1', deliveryId: 'memo-3-alice-test', room: 'owner-to-alice', from: '主人', text: '释放失败的暂存', at: due }, status: 'failed', cycle: 1, error: '模拟释放失败' },
    ] }, null, 2) + '\n')
    // 2 号：dry-run 与实际 retry 都不抛 TypeError，真实 retry 成功打标
    let r = env.run(['memo', 'retry', '2', '--as', 'owner', '--dry-run', '--json'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.retryRequested, true)
    r = env.run(['memo', 'retry', '2', '--as', 'owner', '--json'])
    assert.equal(r.code, 0, r.out)
    assert.ok(!/TypeError/.test(r.out), r.out)
    assert.equal(r.json.retryRequested, true)
    // 3 号：held.json 里的 failed 项仍待释放 → tick +302s 不新开 a2
    r = env.run(['memo', 'tick', '--as', 'owner', '--json'])
    const tick = r.json
    assert.ok(tick && Array.isArray(tick.results), r.out)
    const res3 = tick.results.find((x) => x.seq === 3)
    assert.ok(res3 && res3.kind === 'held', JSON.stringify(tick).slice(0, 600))
    const after = JSON.parse(fs.readFileSync(path.join(memoDir, 'notes.json'), 'utf8'))
    const n3 = after.notes.find((x) => x.seq === 3)
    assert.equal(n3.attemptId, 'memo-3-alice-test-a1', 'held 释放失败期间不能开出 a2')
    assert.equal(n3.attempts, 1)
    const inboxFile = path.join(env.collab, 'inbox.jsonl')
    assert.ok(!fs.existsSync(inboxFile) || !fs.readFileSync(inboxFile, 'utf8').includes('memo-3-alice-test-a2'))
    // 手动 retry 同样拒绝
    r = env.run(['memo', 'retry', '3', '--as', 'owner'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /暂存|队列|工作中/)
  } finally { env.cleanup() }
})

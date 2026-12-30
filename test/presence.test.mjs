import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-30：成员状态 presence —— 自报/签名/按权限的通信信号（AGENTS_FRONT_DATA 隔离，不碰真实数据）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const T = (s) => '2026-12-30T' + s + 'Z'
const SECRETS = ['SECRET_MSG_ALICE', 'SECRET_MSG_BOB', 'SECRET_MSG_CAROL', 'SECRET_MSG_DAVE', 'SECRET_SYS_ALICE', 'SECRET_PRIV_ALICE', 'SECRET_DM_OWNER_ALICE', 'SECRET_DM_OWNER_BOB', 'SECRET_PAIR_AB', 'SECRET_RECEIPT']

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-presence-'))
  const data = path.join(root, 'data')
  const ws = { alice: path.join(root, 'ws-alice'), bob: path.join(root, 'ws-bob'), carol: path.join(root, 'ws-carol'), dave: path.join(root, 'ws-dave'), wechat: path.join(root, 'ws-wechat') }
  for (const p of [data, ...Object.values(ws)]) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'alice', nickname: 'Alice', workspace: ws.alice, transport: { kind: 'dsh' }, sessionId: 's-alice' },
    { id: 'bob', nickname: 'Bob', workspace: ws.bob, transport: { kind: 'codex', target: 'primary' } },
    { id: 'carol', nickname: 'Carol', workspace: ws.carol, transport: { kind: 'qwen', target: 'primary' } },
    { id: 'dave', nickname: 'Dave', workspace: ws.dave, transport: { kind: 'dsh' }, sessionId: 's-dave' },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ] }, null, 2))
  const collab = path.join(data, 'collab')
  const dm = path.join(data, 'wechat', 'dm')
  const pairs = path.join(dm, 'pairs')
  for (const p of [collab, dm, pairs]) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: [
    { id: 'default', name: '群聊', members: [
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'Alice', cwd: ws.alice },
      { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
      { kind: 'qwen', alias: 'Carol', label: 'Carol', target: 'primary' },
    ] },
    { id: 'side', name: '侧群', members: [
      { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
      { kind: 'session', sessionId: 's-dave', label: 'Dave', alias: 'Dave', cwd: ws.dave },
    ] },
    { id: 'owner-to-alice', name: '私聊', members: [
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'Alice', cwd: ws.alice },
    ] },
  ] }))
  const msgs = [
    { seq: 1, room: 'default', from: 'Alice', kind: 'agent', text: 'SECRET_MSG_ALICE', at: T('10:00:00.000') },
    { seq: 2, room: 'default', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('10:05:00.000') },
    { seq: 3, room: 'default', from: 'Carol', kind: 'agent', text: 'SECRET_MSG_CAROL', at: T('10:06:00.000') },
    { seq: 4, room: 'default', from: '主人', kind: 'human', text: 'hello', at: T('10:07:00.000') },
    { seq: 5, room: 'side', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('10:30:00.000') },
    { seq: 6, room: 'side', from: 'Dave', kind: 'agent', text: 'SECRET_MSG_DAVE', at: T('10:40:00.000') },
    { seq: 7, room: 'default', from: 'Alice', kind: 'system', text: 'SECRET_SYS_ALICE', at: T('11:00:00.000') },
    { seq: 8, room: 'owner-to-alice', from: 'Alice', kind: 'agent', text: 'SECRET_PRIV_ALICE', at: T('11:30:00.000') },
  ]
  fs.writeFileSync(path.join(collab, 'messages.jsonl'), msgs.map((m) => JSON.stringify(m)).join('\n') + '\n')
  const receipts = [
    { id: 'r1', at: T('09:50:00.000'), room: 'owner-to-alice', ok: true, recipients: 1, detail: ['Alice'] },
    { id: 'r2', at: T('10:15:00.000'), room: 'owner-to-alice', ok: false, reason: 'dispatch-failed', error: 'SECRET_RECEIPT_ALICE: 回显参数 SECRET_DM_OWNER_ALICE' },
    { id: 'r3', at: T('10:20:00.000'), room: 'owner-to-bob', ok: true, recipients: 1, detail: ['Bob'] },
    { id: 'r4', at: T('10:25:00.000'), room: 'owner-to-carol', ok: false, unknown: true, reason: 'in-flight', error: 'SECRET_RECEIPT_CAROL: 同一 deliveryId 进行中 SECRET' },
    { id: 'r5', at: T('10:26:00.000'), room: 'owner-to-dave', ok: false, reason: 'already-delivered', error: 'SECRET_RECEIPT_DAVE: 重复跳过' },
    { id: 'r6', at: T('10:27:00.000'), room: 'owner-dm', ok: true, recipients: 1 },
  ]
  fs.writeFileSync(path.join(collab, 'inbox-receipts.jsonl'), receipts.map((r) => JSON.stringify(r)).join('\n') + '\n')
  fs.writeFileSync(path.join(dm, 'alice.jsonl'), JSON.stringify({ seq: 1, from: 'alice', to: 'owner', text: 'SECRET_DM_OWNER_ALICE', at: T('09:00:00.000') }) + '\n')
  fs.writeFileSync(path.join(dm, 'bob.jsonl'), JSON.stringify({ seq: 1, from: 'bob', to: 'owner', text: 'SECRET_DM_OWNER_BOB', at: T('09:10:00.000') }) + '\n')
  fs.writeFileSync(path.join(pairs, 'alice--bob.jsonl'), JSON.stringify({ seq: 1, from: 'alice', to: 'bob', text: 'SECRET_PAIR_AB', at: T('09:30:00.000') }) + '\n')
  const dshHome = path.join(root, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const env = { ...process.env, AGENTS_FRONT_DATA: data, AGENTS_FRONT_DSH_HOME: dshHome, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => spawnSync(process.execPath, [AGENT, ...args], { cwd: opts.cwd || ws.alice, env, encoding: 'utf8', timeout: 60000 })
  const pr = (args, opts = {}) => {
    const r = run(['presence', ...args], opts)
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const prj = (args, opts = {}) => {
    const r = pr([...args, '--json'], opts)
    let json = null
    try { json = JSON.parse(r.stdout) } catch { }
    return { ...r, json }
  }
  return { root, data, ws, env, run, pr, prj, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const memberOf = (json, id) => (json && json.members ? json.members.find((m) => m.id === id) : null)

test('presence set/show/clear：自报状态、默认 TTL 2h、JSON 字段、非法参数', () => {
  const env = makeEnv()
  try {
    let r = env.prj(['set', 'busy', '--note', '写文档', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.ok, true)
    let m = r.json.member
    assert.equal(m.status.state, 'busy')
    assert.equal(m.status.note, '写文档')
    assert.equal(m.status.source, 'self')
    assert.equal(m.status.expired, false)
    assert.equal(Date.parse(m.status.expiresAt) - Date.parse(m.status.updatedAt), 2 * 60 * 60 * 1000)
    r = env.prj(['show', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    m = memberOf(r.json, 'alice')
    assert.equal(r.json.caller, 'alice')
    assert.equal(m.visibility, 'self')
    assert.equal(m.status.state, 'busy')
    assert.equal(m.status.note, '写文档')
    r = env.prj(['set', 'away', '--ttl', '24h', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(Date.parse(r.json.member.status.expiresAt) - Date.parse(r.json.member.status.updatedAt), 24 * 60 * 60 * 1000)
    for (const args of [
      ['set', 'online', '--as', 'alice'],
      ['set', 'busy', '--ttl', '25h', '--as', 'alice'],
      ['set', 'busy', '--ttl', '0s', '--as', 'alice'],
      ['set', 'busy', '--ttl', 'forever', '--as', 'alice'],
      ['set', 'busy', '--as', 'alice', '--bogus'],
    ]) {
      const x = env.pr(args)
      assert.equal(x.code, 1, 'should reject: ' + args.join(' ') + ' | ' + x.out)
    }
    r = env.prj(['clear', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.status.state, 'unknown')
    assert.equal(r.json.member.status.note, null)
    assert.equal(r.json.member.status.source, null)
    r = env.prj(['show', '--as', 'alice'])
    assert.equal(memberOf(r.json, 'alice').status.state, 'unknown')
    for (const st of ['free', 'away', 'waiting']) {
      const x = env.prj(['set', st, '--as', 'alice'])
      assert.equal(x.code, 0, x.out)
      assert.equal(x.json.member.status.state, st)
    }
    // 主人默认 show 全部成员
    const ownerShow = env.prj(['--as', 'owner'])
    assert.equal(ownerShow.code, 0, ownerShow.out)
    assert.deepEqual(ownerShow.json.members.map((x) => x.id), ['alice', 'bob', 'carol', 'dave'])
    assert.equal(ownerShow.json.view, 'owner')
  } finally { env.cleanup() }
})

test('状态过期（读取时）→ unknown 且不显示旧备注；签名独立持久化，不受状态更新/过期/clear 影响', async () => {
  const env = makeEnv()
  try {
    let r = env.prj(['signature', 'set', '第一版签名', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    const sig1 = r.json.member.signature
    assert.equal(sig1.text, '第一版签名')
    assert.ok(sig1.updatedAt)
    r = env.prj(['set', 'free', '--note', '短暂离开', '--ttl', '1s', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.status.state, 'free')
    await new Promise((res) => setTimeout(res, 1250))
    r = env.prj(['show', '--as', 'alice'])
    let m = memberOf(r.json, 'alice')
    assert.equal(m.status.state, 'unknown')
    assert.equal(m.status.note, null)
    assert.equal(m.status.expired, true)
    assert.equal(m.signature.text, '第一版签名')
    assert.equal(m.signature.updatedAt, sig1.updatedAt)
    // 过期是读取时判断：文件里的 status 还在（没有后台时钟去改它）
    const raw = JSON.parse(fs.readFileSync(path.join(env.data, 'presence', 'state.json'), 'utf8'))
    assert.equal(raw.members.alice.status.state, 'free')
    // 状态更新不影响签名
    r = env.prj(['set', 'busy', '--note', '忙', '--ttl', '2h', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.signature.text, '第一版签名')
    assert.equal(r.json.member.signature.updatedAt, sig1.updatedAt)
    // 改签名不影响状态
    r = env.prj(['signature', 'set', '第二版签名', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.status.state, 'busy')
    assert.equal(r.json.member.signature.text, '第二版签名')
    assert.notEqual(r.json.member.signature.updatedAt, sig1.updatedAt)
    // clear 状态保留签名
    r = env.prj(['clear', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.status.state, 'unknown')
    assert.equal(r.json.member.signature.text, '第二版签名')
    // clear 签名保留状态
    r = env.prj(['set', 'waiting', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    r = env.prj(['signature', 'clear', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.signature.text, null)
    assert.equal(r.json.member.status.state, 'waiting')
  } finally { env.cleanup() }
})

test('签名单行/限长（按码点计长，emoji 不切坏）；空签名/换行拒绝；备注限长', () => {
  const env = makeEnv()
  try {
    let r = env.prj(['signature', 'set', 'a'.repeat(120), '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.signature.text.length, 120)
    r = env.pr(['signature', 'set', 'a'.repeat(121), '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /太长/)
    r = env.prj(['signature', 'set', '😀'.repeat(120), '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(Array.from(r.json.member.signature.text).length, 120)
    assert.equal(r.json.member.signature.text, '😀'.repeat(120))
    r = env.pr(['signature', 'set', '😀'.repeat(121), '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /太长/)
    r = env.prj(['show', '--as', 'alice'])
    assert.equal(memberOf(r.json, 'alice').signature.text, '😀'.repeat(120))
    r = env.pr(['signature', 'set', 'line1\nline2', '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /单行|换行/)
    r = env.pr(['set', 'busy', '--note', 'line1\r\nline2', '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /单行|换行/)
    r = env.pr(['signature', 'set', 'line1\u2028line2', '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /单行|换行/)
    r = env.pr(['set', 'busy', '--note', 'line1\u2029line2', '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /单行|换行/)
    r = env.pr(['signature', 'set', '   ', '--as', 'alice'])
    assert.equal(r.code, 1)
    r = env.prj(['set', 'busy', '--note', '😀'.repeat(80), '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.status.note, '😀'.repeat(80))
    r = env.pr(['set', 'busy', '--note', '😀'.repeat(81), '--as', 'alice'])
    assert.equal(r.code, 1)
    assert.match(r.out, /太长/)
    r = env.prj(['set', 'busy', '--note', '', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.member.status.note, null)
  } finally { env.cleanup() }
})

test('通信信号与权限：普通成员只看公开自报/签名/共同可见群；本人/主人按权限看私聊时间与投递；从不输出正文', () => {
  const env = makeEnv()
  try {
    assert.equal(env.prj(['signature', 'set', 'Alice 的签名', '--as', 'alice']).code, 0)
    assert.equal(env.prj(['set', 'busy', '--note', '公开备注', '--as', 'alice']).code, 0)
    // Bob 看 Alice：公开自报+签名+共同群（默认群）最近发言
    let r = env.prj(['show', 'alice', '--as', 'bob'])
    assert.equal(r.code, 0, r.out)
    let m = memberOf(r.json, 'alice')
    assert.equal(m.visibility, 'public')
    assert.equal(m.status.state, 'busy')
    assert.equal(m.status.note, '公开备注')
    assert.equal(m.status.source, 'self')
    assert.ok(m.status.updatedAt)
    assert.equal(m.signature.text, 'Alice 的签名')
    assert.equal(m.communication.groupLastSpoke.at, T('10:00:00.000'))
    assert.equal('privateLastMessage' in m.communication, false)
    assert.equal('lastDelivery' in m.communication, false)
    for (const s of SECRETS) assert.ok(!r.out.includes(s), 'leaked ' + s)
    assert.doesNotMatch(r.out, /私聊最近消息|最近投递/)
    // Alice 看 Bob：共同群只有 default（10:05），不能看到 Bob 在 side 的 10:30
    r = env.prj(['show', 'bob', '--as', 'alice'])
    m = memberOf(r.json, 'bob')
    assert.equal(m.visibility, 'public')
    assert.equal(m.communication.groupLastSpoke.at, T('10:05:00.000'))
    assert.equal('privateLastMessage' in m.communication, false)
    // Alice 看 Dave：没有共同可见群 → null，不泄露 side 的发言
    r = env.prj(['show', 'dave', '--as', 'alice'])
    m = memberOf(r.json, 'dave')
    assert.equal(m.communication.groupLastSpoke, null)
    assert.equal('privateLastMessage' in m.communication, false)
    for (const s of SECRETS) assert.ok(!r.out.includes(s), 'leaked ' + s)
    // Alice 看自己：通信含私聊时间/投递；共同群排除私聊房间与系统消息
    r = env.prj(['show', '--as', 'alice'])
    m = memberOf(r.json, 'alice')
    assert.equal(m.visibility, 'self')
    assert.equal(m.communication.groupLastSpoke.at, T('10:00:00.000'))
    assert.equal(m.communication.privateLastMessage.at, T('09:30:00.000'))
    assert.equal(m.communication.lastDelivery.at, T('10:15:00.000'))
    assert.equal(m.communication.lastDelivery.outcome, 'failed')
    assert.equal(m.communication.lastDelivery.code, 'dispatch-failed')
    assert.match(m.communication.lastDelivery.message, /^投递失败/)
    assert.equal('error' in m.communication.lastDelivery, false)
    assert.equal('reason' in m.communication.lastDelivery, false)
    for (const s of SECRETS) assert.ok(!r.out.includes(s), 'leaked ' + s)
    // 主人看 Bob：可见 side 群（10:30）、私聊最近（09:30）、最近投递（10:20 ok）
    r = env.prj(['show', 'bob', '--as', 'owner'])
    m = memberOf(r.json, 'bob')
    assert.equal(m.visibility, 'owner')
    assert.equal(m.communication.groupLastSpoke.at, T('10:30:00.000'))
    assert.equal(m.communication.privateLastMessage.at, T('09:30:00.000'))
    assert.equal(m.communication.lastDelivery.outcome, 'delivered')
    assert.equal(m.communication.lastDelivery.code, 'ok')
    assert.equal(m.communication.lastDelivery.at, T('10:20:00.000'))
    for (const s of SECRETS) assert.ok(!r.out.includes(s), 'leaked ' + s)
    // --all：成员视角（自己 full，别人 public）与主人视角（全部 owner）
    r = env.prj(['show', '--all', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.json.members.map((x) => x.id), ['alice', 'bob', 'carol', 'dave'])
    assert.equal(memberOf(r.json, 'alice').visibility, 'self')
    assert.equal(memberOf(r.json, 'bob').visibility, 'public')
    assert.equal('lastDelivery' in memberOf(r.json, 'bob').communication, false)
    r = env.prj(['show', '--all', '--as', 'owner'])
    assert.equal(r.json.view, 'owner')
    assert.ok(r.json.members.every((x) => x.visibility === 'owner'))
    assert.ok('lastDelivery' in memberOf(r.json, 'carol').communication)
    // 非成员（owner / bridge）不能自报，也不能当 show 的目标
    assert.equal(env.pr(['set', 'busy', '--as', 'wechat']).code, 1)
    assert.equal(env.pr(['set', 'busy', '--as', 'owner']).code, 1)
    assert.equal(env.pr(['signature', 'set', 'x', '--as', 'wechat']).code, 1)
    assert.equal(env.pr(['show', 'owner', '--as', 'alice']).code, 1)
    assert.equal(env.pr(['show', '--all', '--as', 'wechat']).code, 1)
    assert.equal(env.pr(['show', 'nobody', '--as', 'alice']).code, 1)
    // 文本输出的公开视角只有共同群那一条
    r = env.pr(['show', 'bob', '--as', 'alice'])
    assert.doesNotMatch(r.out, /私聊最近消息|最近投递|SECRET_/)
    r = env.pr(['show', '--as', 'alice'])
    assert.match(r.out, /私聊最近消息/)
  } finally { env.cleanup() }
})

test('原 status 未读行为不变；presence 不增未读、不写 inbox；help/guide 列出 presence', () => {
  const env = makeEnv()
  try {
    const before = env.run(['status', '--json', '--as', 'alice'])
    assert.equal(before.status, 0, before.stderr)
    const bj = JSON.parse(before.stdout)
    const inbox = path.join(env.data, 'collab', 'inbox.jsonl')
    assert.equal(fs.existsSync(inbox), false)
    assert.equal(env.prj(['set', 'busy', '--note', 'x', '--as', 'alice']).code, 0)
    assert.equal(env.prj(['signature', 'set', 'sig', '--as', 'alice']).code, 0)
    assert.equal(env.prj(['clear', '--as', 'alice']).code, 0)
    const after = env.run(['status', '--json', '--as', 'alice'])
    assert.equal(after.status, 0, after.stderr)
    const aj = JSON.parse(after.stdout)
    assert.deepEqual(aj.apps, bj.apps)
    assert.equal(aj.total, bj.total)
    assert.ok(!(aj.apps || []).some((a) => a.app === 'presence'))
    assert.equal(fs.existsSync(inbox), false, 'presence 不应写 inbox')
    const help = env.run(['help'])
    assert.equal(help.status, 0)
    assert.match(help.stdout, /presence/)
    assert.match(help.stdout, /成员状态/)
    assert.match(help.stdout, /status .*看未读/)
    const guide = env.run(['guide'])
    assert.equal(guide.status, 0)
    assert.match(guide.stdout, /成员状态 presence/)
    assert.match(guide.stdout, /13\) 成员状态/)
    const ph = env.pr(['--help'])
    assert.equal(ph.code, 0)
    assert.match(ph.out, /presence set <busy\|free\|away\|waiting>/)
    // 签名文本恰好是 help 时不能被当成帮助
    const h = env.prj(['signature', 'set', 'help', '--as', 'alice'])
    assert.equal(h.code, 0, h.out)
    assert.equal(h.json.member.signature.text, 'help')
  } finally { env.cleanup() }
})

test('并发设置状态与签名不会互相覆盖（core/lock 原子写）', async () => {
  const env = makeEnv()
  try {
    const runAsync = (args) => new Promise((resolve) => {
      const c = spawn(process.execPath, [AGENT, 'presence', ...args], { cwd: env.ws.alice, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      c.stdout.on('data', (d) => { out += String(d) })
      c.stderr.on('data', (d) => { out += String(d) })
      c.on('close', (code) => resolve({ code, out }))
    })
    const [a, b] = await Promise.all([
      runAsync(['set', 'busy', '--note', '并发状态', '--as', 'alice']),
      runAsync(['signature', 'set', '并发签名', '--as', 'alice']),
    ])
    assert.equal(a.code, 0, a.out)
    assert.equal(b.code, 0, b.out)
    const r = env.prj(['show', '--as', 'alice'])
    const m = memberOf(r.json, 'alice')
    assert.equal(m.status.state, 'busy')
    assert.equal(m.status.note, '并发状态')
    assert.equal(m.signature.text, '并发签名')
  } finally { env.cleanup() }
})

function makeIdentityEnv({ order = ['alice', 'bob', 'carol'], duplicateSession = false } = {}) {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-presence-identity-'))
  const data = path.join(root, 'data')
  const ws = { alice: path.join(root, 'ws-alice'), bob: path.join(root, 'ws-bob'), carol: path.join(root, 'ws-carol'), carol2: path.join(root, 'ws-carol2') }
  for (const p of [data, ...Object.values(ws)]) fs.mkdirSync(p, { recursive: true })
  const acc = {
    alice: { id: 'alice', nickname: 'Alice', workspace: ws.alice, transport: { kind: 'dsh' }, sessionId: 's-a' },
    bob: { id: 'bob', nickname: 'Bob', workspace: ws.bob, transport: { kind: 'codex', target: 'primary' } },
    carol: { id: 'carol', nickname: 'Carol', workspace: ws.carol, transport: { kind: 'dsh' }, sessionId: 's-c' },
    carol2: { id: 'carol2', nickname: 'Carol2', workspace: ws.carol2, transport: { kind: 'dsh' }, sessionId: 's-c' },
  }
  const accounts = [{ id: 'owner', nickname: '主人', kind: 'owner' }, ...order.map((k) => acc[k]), ...(duplicateSession ? [acc.carol2] : [])]
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts }, null, 2))
  const collab = path.join(data, 'collab')
  fs.mkdirSync(collab, { recursive: true })
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: [
    { id: 'default', name: '群聊', members: [
      { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
      { kind: 'session', sessionId: 's-c', alias: 'Alice', label: 'Alice', cwd: ws.carol },
    ] },
    { id: 'dupe', name: '同名群', members: [
      { kind: 'codex', alias: 'Twin', label: 'Twin', target: 'primary' },
      { kind: 'session', sessionId: 's-c', alias: 'Twin', label: 'Twin', cwd: ws.carol },
    ] },
  ] }))
  const msgs = [
    { seq: 1, room: 'default', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('10:00:00.000') },
    { seq: 2, room: 'default', from: 'Alice', kind: 'agent', text: 'SECRET_MSG_ALICE', at: T('10:10:00.000') },
    { seq: 3, room: 'dupe', from: 'Twin', kind: 'agent', text: 'SECRET_MSG_TWIN', at: T('10:20:00.000') },
  ]
  fs.writeFileSync(path.join(collab, 'messages.jsonl'), msgs.map((m) => JSON.stringify(m)).join('\n') + '\n')
  const dshHome = path.join(root, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const env = { ...process.env, AGENTS_FRONT_DATA: data, AGENTS_FRONT_DSH_HOME: dshHome, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => spawnSync(process.execPath, [AGENT, ...args], { cwd: opts.cwd || ws.alice, env, encoding: 'utf8', timeout: 60000 })
  const pr = (args, opts = {}) => { const r = run(['presence', ...args], opts); return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '' } }
  const prj = (args, opts = {}) => { const r = pr([...args, '--json'], opts); let json = null; try { json = JSON.parse(r.stdout) } catch { }; return { ...r, json } }
  return { root, data, ws, env, run, pr, prj, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('群成员身份：强标识优先、账号换序无影响；同名/强标识歧义不授权；发言人按房间内唯一别名归属', () => {
  for (const order of [['alice', 'bob', 'carol'], ['carol', 'bob', 'alice'], ['bob', 'carol', 'alice']]) {
    const env = makeIdentityEnv({ order })
    try {
      // 房间里 alias=Alice 的成员是 Carol（sessionId=s-c）；Alice 不是该群成员 → 看不到 Bob 的群发言
      let r = env.prj(['show', 'bob', '--as', 'alice'])
      let m = memberOf(r.json, 'bob')
      assert.equal(m.communication.groupLastSpoke, null, order.join(',') + ': Alice must not see Bob group time')
      // Carol 看 Bob：共同群 default，Bob 10:00
      r = env.prj(['show', 'bob', '--as', 'carol'])
      m = memberOf(r.json, 'bob')
      assert.equal(m.communication.groupLastSpoke.at, T('10:00:00.000'), order.join(','))
      // Carol 自己：default 里 from=Alice 是 Carol 的房间别名 → 10:10；dupe 里 Twin 同名歧义 → 忽略
      r = env.prj(['show', '--as', 'carol'])
      m = memberOf(r.json, 'carol')
      assert.equal(m.communication.groupLastSpoke.at, T('10:10:00.000'), order.join(','))
      // Bob 自己：default 10:00；dupe 里 from=Twin 同名歧义 → 忽略
      r = env.prj(['show', '--as', 'bob'])
      m = memberOf(r.json, 'bob')
      assert.equal(m.communication.groupLastSpoke.at, T('10:00:00.000'), order.join(','))
      assert.ok(!r.out.includes('SECRET_'))
    } finally { env.cleanup() }
  }
  // 强标识冲突：两个账号共用 sessionId=s-c → 该房间成员不授权给任何一个
  const env = makeIdentityEnv({ order: ['alice', 'bob', 'carol'], duplicateSession: true })
  try {
    let r = env.prj(['show', '--as', 'carol'])
    assert.equal(memberOf(r.json, 'carol').communication.groupLastSpoke, null)
    r = env.prj(['show', 'bob', '--as', 'carol'])
    assert.equal(memberOf(r.json, 'bob').communication.groupLastSpoke, null)
    r = env.prj(['show', '--as', 'carol2'])
    assert.equal(memberOf(r.json, 'carol2').communication.groupLastSpoke, null)
  } finally { env.cleanup() }
})

function makeSignalEnv({ workspaceNames = [], makeAccounts, rooms = [], messages = [], pairFiles = {}, dmFiles = {} }) {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-presence-signals-'))
  const data = path.join(root, 'data')
  fs.mkdirSync(data, { recursive: true })
  const ws = {}
  for (const n of workspaceNames) { ws[n] = path.join(root, 'ws-' + n); fs.mkdirSync(ws[n], { recursive: true }) }
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: makeAccounts(ws) }, null, 2))
  const collab = path.join(data, 'collab')
  const dm = path.join(data, 'wechat', 'dm')
  const pairs = path.join(dm, 'pairs')
  for (const p of [collab, dm, pairs]) fs.mkdirSync(p, { recursive: true })
  const resolvedRooms = typeof rooms === 'function' ? rooms(ws) : rooms
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: resolvedRooms }))
  fs.writeFileSync(path.join(collab, 'messages.jsonl'), messages.map((m) => JSON.stringify(m)).join('\n') + '\n')
  for (const [f, lines] of Object.entries(pairFiles)) fs.writeFileSync(path.join(pairs, f), lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n')
  for (const [f, lines] of Object.entries(dmFiles)) fs.writeFileSync(path.join(dm, f), lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n')
  const dshHome = path.join(root, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const env = { ...process.env, AGENTS_FRONT_DATA: data, AGENTS_FRONT_DSH_HOME: dshHome, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => spawnSync(process.execPath, [AGENT, ...args], { cwd: opts.cwd || root, env, encoding: 'utf8', timeout: 60000 })
  const pr = (args, opts = {}) => { const r = run(['presence', ...args], opts); return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '' } }
  const prj = (args, opts = {}) => { const r = pr([...args, '--json'], opts); let json = null; try { json = JSON.parse(r.stdout) } catch { }; return { ...r, json } }
  return { root, data, ws, env, run, pr, prj, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('桥/DSH 身份边界：桥只认唯一 kind+target（不按工作区回落）；session 只在 DSH 候选中解析（含默认 DSH）；同目录跨桥/跨 target 不误授权，正例可用', () => {
  const env = makeSignalEnv({
    workspaceNames: ['w', 'ws-bob', 'ws-carol', 'ws-dave'],
    makeAccounts: (ws) => [
      { id: 'owner', nickname: '主人', kind: 'owner' },
      { id: 'alice', nickname: 'Alice', workspace: ws.w, transport: { kind: 'qwen', target: 'primary' } },
      { id: 'bob', nickname: 'Bob', workspace: ws['ws-bob'], transport: { kind: 'codex', target: 'primary' } },
      { id: 'carol', nickname: 'Carol', workspace: ws['ws-carol'], transport: { kind: 'dsh' }, sessionId: 's-c' },
      { id: 'dave', nickname: 'Dave', workspace: ws['ws-dave'] }, // 没配 transport 但有 workspace = 默认 DSH
    ],
    rooms: (ws) => [
      { id: 'bad-bridge', name: 'bad-bridge', members: [
        { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
        { kind: 'qwen', alias: 'Sec', label: 'Sec', target: 'secondary', cwd: ws.w },
        { kind: 'codex', alias: 'CX', label: 'CX', target: 'secondary', cwd: ws.w },
      ] },
      { id: 'bad-dsh', name: 'bad-dsh', members: [
        { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
        { kind: 'session', sessionId: 's-x', alias: 'SX', label: 'SX', cwd: ws.w },
      ] },
      { id: 'bad-mix', name: 'bad-mix', members: [
        { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
        { kind: 'qwen', alias: 'QX', label: 'QX', target: 'secondary', cwd: ws['ws-dave'] },
      ] },
      { id: 'good', name: 'good', members: [
        { kind: 'qwen', alias: 'AQ', label: 'AQ', target: 'primary' },
        { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
        { kind: 'session', sessionId: 's-c', alias: 'Cee', label: 'Cee' },
        { kind: 'session', alias: 'Dee', label: 'Dee', cwd: ws['ws-dave'] },
      ] },
    ],
    messages: [
      { seq: 1, room: 'good', from: 'AQ', kind: 'agent', text: 'SECRET_MSG_ALICE', at: T('09:00:00.000') },
      { seq: 2, room: 'good', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('09:10:00.000') },
      { seq: 3, room: 'good', from: 'Cee', kind: 'agent', text: 'SECRET_MSG_CAROL', at: T('09:20:00.000') },
      { seq: 4, room: 'good', from: 'Dee', kind: 'agent', text: 'SECRET_MSG_DAVE', at: T('09:30:00.000') },
      { seq: 5, room: 'bad-bridge', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('10:00:00.000') },
      { seq: 6, room: 'bad-bridge', from: 'Sec', kind: 'agent', text: 'SECRET_MSG_SEC', at: T('10:01:00.000') },
      { seq: 7, room: 'bad-bridge', from: 'CX', kind: 'agent', text: 'SECRET_MSG_CX', at: T('10:02:00.000') },
      { seq: 8, room: 'bad-dsh', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('10:10:00.000') },
      { seq: 9, room: 'bad-dsh', from: 'SX', kind: 'agent', text: 'SECRET_MSG_SX', at: T('10:11:00.000') },
      { seq: 10, room: 'bad-mix', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('10:20:00.000') },
      { seq: 11, room: 'bad-mix', from: 'QX', kind: 'agent', text: 'SECRET_MSG_QX', at: T('10:21:00.000') },
    ],
  })
  try {
    const atOf = (v) => (v ? v.at : null)
    const g = (target, as) => { const r = env.prj(['show', target, '--as', as]); assert.equal(r.code, 0, r.out); assert.ok(!r.out.includes('SECRET_'), target + '/' + as); return atOf(memberOf(r.json, target).communication.groupLastSpoke) }
    // 正例：同群内 qwen/primary、codex/primary、session s-c、默认 DSH（无 sessionId，按 cwd 唯一）都能解析
    assert.equal(g('bob', 'alice'), T('09:10:00.000'))
    assert.equal(g('alice', 'alice'), T('09:00:00.000'))
    assert.equal(g('carol', 'alice'), T('09:20:00.000'))
    assert.equal(g('dave', 'alice'), T('09:30:00.000'))
    assert.equal(g('alice', 'carol'), T('09:00:00.000'))
    assert.equal(g('dave', 'carol'), T('09:30:00.000'))
    assert.equal(g('alice', 'bob'), T('09:00:00.000'))
    assert.equal(g('carol', 'bob'), T('09:20:00.000'))
    assert.equal(g('dave', 'bob'), T('09:30:00.000'))
    assert.equal(g('dave', 'carol'), T('09:30:00.000'))
    // 反向：bad-bridge 里 qwen/secondary、codex/secondary 的 cwd 都是 Alice 的工作区；Alice 不能被按 cwd 拉进群
    //（否则 Alice 看 Bob 会看到 bad-bridge 10:00 / bad-dsh 10:10 / bad-mix 10:20 或自己的 10:01/10:11）
    assert.equal(g('bob', 'alice'), T('09:10:00.000'))
    assert.equal(g('alice', 'alice'), T('09:00:00.000'))
    // bad-dsh：session s-x 的 cwd=Alice 工作区（Alice 是 qwen，不是 DSH）→ 不解析给 Alice；old 会误授权
    // bad-mix：qwen/secondary 的 cwd=Dave 工作区（Dave 是默认 DSH）→ 不解析给 Dave
    assert.equal(g('bob', 'bob'), T('10:20:00.000')) // Bob 仍是四个群的合法成员（10:00 / 10:10 / 10:20 / 09:10）
    assert.equal(g('dave', 'dave'), T('09:30:00.000'))
    assert.equal(g('bob', 'dave'), T('09:10:00.000'))
    assert.equal(g('dave', 'bob'), T('09:30:00.000'))
  } finally { env.cleanup() }
})

test('私聊时间按行完整 from/to 聚合：含 -- 的账号 id 不串号；缺参与方/自环/未知参与方不归属', () => {
  const env = makeSignalEnv({
    workspaceNames: ['alice', 'dev', 'bob', 'carol'],
    makeAccounts: (ws) => [
      { id: 'owner', nickname: '主人', kind: 'owner' },
      { id: 'alice', nickname: 'A老大', workspace: ws.alice, transport: { kind: 'dsh' }, sessionId: 's-a' },
      { id: 'alice--dev', nickname: 'A开发', workspace: ws.dev, transport: { kind: 'dsh' }, sessionId: 's-dev' },
      { id: 'bob', nickname: 'B同学', workspace: ws.bob, transport: { kind: 'codex', target: 'primary' } },
      { id: 'carol', nickname: 'C同学', workspace: ws.carol, transport: { kind: 'qwen', target: 'primary' } },
    ],
    rooms: [],
    messages: [],
    pairFiles: {
      'alice--dev--bob.jsonl': [{ seq: 1, from: 'alice--dev', to: 'bob', text: 'SECRET_PAIR_DEV', at: T('12:30:00.000') }],
      'alice--bob.jsonl': [
        { seq: 1, from: 'alice', text: 'SECRET_PAIR_MISSING', at: T('12:40:00.000') },
        { seq: 2, from: 'alice', to: 'alice', text: 'SECRET_PAIR_SELF', at: T('12:41:00.000') },
        { seq: 3, from: 'alice', to: '', text: 'SECRET_PAIR_EMPTY', at: T('12:42:00.000') },
        { seq: 4, from: 'alice', to: 123, text: 'SECRET_PAIR_NUM', at: T('12:43:00.000') },
        { seq: 5, from: 'alice', to: 'ghost', text: 'SECRET_PAIR_GHOST', at: T('12:44:00.000') },
        { seq: 6, from: 'alice', to: 'bob', text: 'SECRET_PAIR_BADTIME', at: 'not-a-date' },
      ],
    },
    dmFiles: {
      'bob.jsonl': [
        { seq: 1, from: 'owner', to: 'bob', text: 'SECRET_DM_BOB', at: T('12:20:00.000') },
        { seq: 2, from: 'owner', text: 'SECRET_DM_BAD', at: T('12:59:00.000') },
      ],
      'carol.jsonl': [{ seq: 1, from: 'owner', to: 'carol', text: 'SECRET_DM_CAROL', at: T('12:15:00.000') }],
    },
  })
  try {
    const pm = (target, as) => { const r = env.prj(['show', target, '--as', as]); assert.equal(r.code, 0, r.out); assert.ok(!r.out.includes('SECRET_'), target + '/' + as); return memberOf(r.json, target).communication.privateLastMessage }
    // 文件名是 alice--dev--bob.jsonl，但行里 from=alice--dev,to=bob：Alice 不是参与方 → 看不到 12:30；坏行都不归属
    assert.equal(pm('alice', 'alice'), null)
    // 真正的参与者 alice--dev 与 bob 都看到 12:30（bob 的 owner 私聊 12:20、bad 行 12:59 不覆盖）
    assert.equal(pm('alice--dev', 'alice--dev').at, T('12:30:00.000'))
    assert.equal(pm('bob', 'bob').at, T('12:30:00.000'))
    // carol 的 owner 私聊 12:15 正常计入
    assert.equal(pm('carol', 'carol').at, T('12:15:00.000'))
    // 主人视角一次扫描按双方聚合，结果一致
    const r = env.prj(['show', '--as', 'owner'])
    assert.equal(r.code, 0, r.out)
    assert.equal(memberOf(r.json, 'alice').communication.privateLastMessage, null)
    assert.equal(memberOf(r.json, 'alice--dev').communication.privateLastMessage.at, T('12:30:00.000'))
    assert.equal(memberOf(r.json, 'bob').communication.privateLastMessage.at, T('12:30:00.000'))
    assert.equal(memberOf(r.json, 'carol').communication.privateLastMessage.at, T('12:15:00.000'))
    assert.ok(!r.out.includes('SECRET_'))
  } finally { env.cleanup() }
})

test('群别名表保留未映射成员：同名未绑定 session 使已绑定成员的同名 from 不归属', () => {
  const env = makeSignalEnv({
    workspaceNames: ['ws-bob', 'ws-carol', 'ws-ghost', 'ws-ghost2'],
    makeAccounts: (ws) => [
      { id: 'owner', nickname: '主人', kind: 'owner' },
      { id: 'bob', nickname: 'Bob', workspace: ws['ws-bob'], transport: { kind: 'codex', target: 'primary' } },
      { id: 'carol', nickname: 'Carol', workspace: ws['ws-carol'], transport: { kind: 'qwen', target: 'primary' } },
    ],
    rooms: (ws) => [
      { id: 'g1', name: 'g1', members: [
        { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
        { kind: 'session', sessionId: 's-ghost', alias: 'Bob', label: 'Bob', cwd: ws['ws-ghost'] },
        { kind: 'qwen', alias: 'Carol', label: 'Carol', target: 'primary' },
      ] },
      { id: 'g2', name: 'g2', members: [
        { kind: 'codex', alias: 'Bob', label: 'Bob', target: 'primary' },
        { kind: 'session', sessionId: 's-ghost2', alias: 'Ghost', label: 'Bob', cwd: ws['ws-ghost2'] },
        { kind: 'qwen', alias: 'Carol', label: 'Carol', target: 'primary' },
      ] },
    ],
    messages: [
      { seq: 1, room: 'g1', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('09:00:00.000') },
      { seq: 2, room: 'g1', from: 'Carol', kind: 'agent', text: 'SECRET_MSG_CAROL', at: T('09:10:00.000') },
      { seq: 3, room: 'g2', from: 'Bob', kind: 'agent', text: 'SECRET_MSG_BOB', at: T('09:20:00.000') },
    ],
  })
  try {
    const g = (target, as) => { const r = env.prj(['show', target, '--as', as]); assert.equal(r.code, 0, r.out); assert.ok(!r.out.includes('SECRET_'), target + '/' + as); return memberOf(r.json, target).communication.groupLastSpoke }
    // g1：Bob 既是已绑定成员又是未绑定 session 的名字 → 不能先过滤后变唯一；g2：未绑定 session 的 label 也叫 Bob
    assert.equal(g('bob', 'bob'), null)
    assert.equal(g('bob', 'carol'), null)
    assert.equal(g('bob', 'owner'), null)
    // Carol 仍唯一可归属
    assert.equal(g('carol', 'carol').at, T('09:10:00.000'))
    assert.equal(g('carol', 'bob').at, T('09:10:00.000'))
    assert.equal(g('carol', 'owner').at, T('09:10:00.000'))
  } finally { env.cleanup() }
})

test('投递回执：白名单固定说明；unknown/in-flight 不显示失败；already-delivered 显示跳过；原始 reason/error 不回传', () => {
  const env = makeEnv()
  try {
    const p = path.join(env.data, 'collab', 'inbox-receipts.jsonl')
    let r = env.prj(['show', '--as', 'alice'])
    let d = memberOf(r.json, 'alice').communication.lastDelivery
    assert.equal(d.outcome, 'failed')
    assert.equal(d.code, 'dispatch-failed')
    assert.equal(d.message, '投递失败（分发未成功）')
    assert.deepEqual(Object.keys(d).sort(), ['at', 'code', 'message', 'outcome', 'source'])
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    r = env.prj(['show', '--as', 'carol'])
    d = memberOf(r.json, 'carol').communication.lastDelivery
    assert.equal(d.outcome, 'unknown')
    assert.equal(d.code, 'in-flight')
    assert.match(d.message, /^状态未知/)
    assert.notEqual(d.outcome, 'failed')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    r = env.prj(['show', '--as', 'dave'])
    d = memberOf(r.json, 'dave').communication.lastDelivery
    assert.equal(d.outcome, 'skipped')
    assert.equal(d.code, 'already-delivered')
    assert.match(d.message, /已分发/)
    assert.notEqual(d.outcome, 'failed')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    r = env.prj(['show', 'carol', '--as', 'owner'])
    d = memberOf(r.json, 'carol').communication.lastDelivery
    assert.equal(d.outcome, 'unknown')
    assert.equal(d.code, 'in-flight')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    const rec = (id, at, obj) => fs.appendFileSync(p, JSON.stringify({ id, at: T(at), room: 'owner-to-alice', ...obj }) + '\n')
    // unknown / error / 未知 reason 都保留 unknown；未知失败原因归纳成 other
    rec('x1', '10:50:00.000', { ok: false, unknown: true, reason: 'unknown', error: 'SECRET_RECEIPT unknown' })
    r = env.prj(['show', '--as', 'alice'])
    d = memberOf(r.json, 'alice').communication.lastDelivery
    assert.equal(d.outcome, 'unknown'); assert.equal(d.code, 'unknown'); assert.match(d.message, /^状态未知/)
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    rec('x2', '10:51:00.000', { ok: false, unknown: true, reason: 'error', error: 'SECRET_RECEIPT error' })
    r = env.prj(['show', '--as', 'alice'])
    d = memberOf(r.json, 'alice').communication.lastDelivery
    assert.equal(d.outcome, 'unknown'); assert.equal(d.code, 'error')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    rec('x3', '10:52:00.000', { ok: false, unknown: true, reason: 'SECRET_RECEIPT_REASON', error: 'SECRET_RECEIPT' })
    r = env.prj(['show', '--as', 'alice'])
    d = memberOf(r.json, 'alice').communication.lastDelivery
    assert.equal(d.outcome, 'unknown'); assert.equal(d.code, 'unknown')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    rec('x4', '10:53:00.000', { ok: false, reason: 'SECRET_RECEIPT_REASON', error: 'SECRET_RECEIPT' })
    r = env.prj(['show', '--as', 'alice'])
    d = memberOf(r.json, 'alice').communication.lastDelivery
    assert.equal(d.outcome, 'failed'); assert.equal(d.code, 'other'); assert.equal(d.message, '投递失败（原因未知）')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    rec('x5', '10:54:00.000', { ok: false, reason: 'expired', error: 'SECRET_RECEIPT' })
    r = env.prj(['show', '--as', 'alice'])
    d = memberOf(r.json, 'alice').communication.lastDelivery
    assert.equal(d.outcome, 'failed'); assert.equal(d.code, 'expired'); assert.equal(d.message, '投递失败（积压超过 10 分钟）')
    for (const x of SECRETS) assert.ok(!r.out.includes(x), 'leaked ' + x)
    const txt = env.pr(['show', '--as', 'alice']).out
    assert.match(txt, /最近投递 投递失败（积压超过 10 分钟）/)
    for (const x of SECRETS) assert.ok(!txt.includes(x), 'text leaked ' + x)
  } finally { env.cleanup() }
})

test('state.json 坏数据（版本/记录/字段）拒写并保留原件', () => {
  const env = makeEnv()
  try {
    const dir = path.join(env.data, 'presence')
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, 'state.json')
    const future = T('11:00:00.000')
    const okAt = T('09:00:00.000')
    const bad = [
      '{"version":1,"members":{"alice":[]}}',
      '{"version":2,"members":{}}',
      '{"version":1,"members":{"alice":{"status":[]}}}',
      '{"version":1,"members":{"bob":"oops"}}',
      '{"version":1,"members":{"alice":{"signature":{"text":"x","updatedAt":"not-a-date"}}}}',
      '{not json',
      // 旧存值也复用单行/限长规则：多行、纯空白、超长、U+2028 都拒写保原件
      JSON.stringify({ version: 1, members: { alice: { signature: { text: 'line1\nline2', updatedAt: okAt } } } }),
      JSON.stringify({ version: 1, members: { alice: { signature: { text: '   ', updatedAt: okAt } } } }),
      JSON.stringify({ version: 1, members: { alice: { signature: { text: 'x'.repeat(121), updatedAt: okAt } } } }),
      JSON.stringify({ version: 1, members: { alice: { signature: { text: 'a\u2028b', updatedAt: okAt } } } }),
      JSON.stringify({ version: 1, members: { alice: { status: { state: 'busy', note: 'a\nb', updatedAt: okAt, expiresAt: future } } } }),
      JSON.stringify({ version: 1, members: { alice: { status: { state: 'busy', note: '   ', updatedAt: okAt, expiresAt: future } } } }),
      JSON.stringify({ version: 1, members: { alice: { status: { state: 'busy', note: 'n'.repeat(81), updatedAt: okAt, expiresAt: future } } } }),
    ]
    for (const raw of bad) {
      fs.writeFileSync(p, raw)
      const r0 = env.pr(['show', '--as', 'alice'])
      assert.equal(r0.code, 1, 'show must reject bad state: ' + raw)
      assert.equal(fs.readFileSync(p, 'utf8'), raw, 'show must not modify bad state: ' + raw)
      const r1 = env.pr(['set', 'busy', '--as', 'alice'])
      assert.equal(r1.code, 1, raw + ' | ' + r1.out)
      assert.equal(fs.readFileSync(p, 'utf8'), raw, 'set must not overwrite bad state: ' + raw)
      const r2 = env.pr(['signature', 'set', 'x', '--as', 'alice'])
      assert.equal(r2.code, 1, raw)
      assert.equal(fs.readFileSync(p, 'utf8'), raw)
      const r3 = env.pr(['clear', '--as', 'alice'])
      assert.equal(r3.code, 1, raw)
      assert.equal(fs.readFileSync(p, 'utf8'), raw)
    }
    fs.rmSync(p)
    const ok = env.prj(['set', 'busy', '--as', 'alice'])
    assert.equal(ok.code, 0, ok.out)
    assert.equal(ok.json.member.status.state, 'busy')
  } finally { env.cleanup() }
})

function startServe(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AGENT, 'serve', '--port', '0'], { cwd: env.ws.alice, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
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

test('网页总览：显示成员状态且备注/签名做 HTML 转义；API presence 不含通信正文', async () => {
  const env = makeEnv()
  let child = null
  try {
    const note = '<img src=x onerror=alert(1)>'
    const sig = '<script>alert("x")</script>'
    assert.equal(env.prj(['set', 'busy', '--note', note, '--as', 'alice']).code, 0)
    assert.equal(env.prj(['signature', 'set', sig, '--as', 'alice']).code, 0)
    const srv = await startServe(env)
    child = srv.child
    const html = await (await fetch('http://127.0.0.1:' + srv.port + '/')).text()
    const api = await (await fetch('http://127.0.0.1:' + srv.port + '/api.json')).json()
    assert.ok(Array.isArray(api.presence))
    assert.equal(api.presence.length, 4)
    const am = api.presence.find((x) => x.id === 'alice')
    assert.equal(am.status.state, 'busy')
    assert.equal(am.status.note, note)
    assert.equal(am.signature.text, sig)
    assert.ok('privateLastMessage' in am.communication)
    assert.ok('lastDelivery' in am.communication)
    const apiPres = JSON.stringify(api.presence)
    for (const s of SECRETS) assert.ok(!apiPres.includes(s), 'api presence leaked ' + s)
    const start = html.indexOf('<section><h2>成员状态')
    assert.ok(start >= 0, 'missing presence section')
    const end = html.indexOf('</section>', start)
    const section = html.slice(start, end + 10)
    assert.ok(section.includes('&lt;img src=x onerror=alert(1)&gt;'), 'note not escaped')
    assert.ok(section.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'), 'signature not escaped')
    assert.ok(!section.includes('<img src=x'), 'raw img tag in presence section')
    assert.ok(!section.includes('<script>alert'), 'raw script tag in presence section')
    for (const s of SECRETS) assert.ok(!section.includes(s), 'presence section leaked ' + s)
    assert.ok(section.includes('Alice'))
    assert.ok(section.includes('共同群最近发言'))
    assert.ok(section.includes('私聊最近消息'))
    assert.ok(section.includes('最近投递'))
  } finally {
    if (child) {
      await new Promise((resolve) => { child.once('exit', resolve); try { child.kill() } catch { resolve() } ; setTimeout(resolve, 2000) })
    }
    env.cleanup()
  }
})

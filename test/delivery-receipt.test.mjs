import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2027-01-01：finishDelivery 只按当前 entryId 查回执，不再扫描全局「没送到」。
// 全部在临时数据根 + 临时 collab 目录里跑；假消费者只取 inbox 并写回执，不触发真实投递。
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CORE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsfront-delivery-receipt-'))
const CORE_DATA = path.join(CORE_ROOT, 'data')
const CORE_COLLAB = path.join(CORE_ROOT, 'collab')
fs.mkdirSync(CORE_DATA, { recursive: true })
fs.mkdirSync(CORE_COLLAB, { recursive: true })
process.env.AGENTS_FRONT_DATA = CORE_DATA
process.env.AGENTS_FRONT_COLLAB_DIR = CORE_COLLAB
const { classifyReceipt, finishDelivery } = await import('../core/transport.mjs')

const CORE_INBOX = path.join(CORE_COLLAB, 'inbox.jsonl')
const CORE_RECEIPTS = path.join(CORE_COLLAB, 'inbox-receipts.jsonl')
const CORE_MESSAGES = path.join(CORE_COLLAB, 'messages.jsonl')
const NOISE_TEXT = '没送到 白龙：GLOBAL_NOISE_ONLY'
const TAKEN = '  ✔ 已从收件箱取走（测试）；等待本条目回执…'

function resetCore() {
  for (const f of [CORE_INBOX, CORE_RECEIPTS, CORE_MESSAGES]) fs.rmSync(f, { force: true })
}
function writeCoreMessages() {
  fs.writeFileSync(CORE_MESSAGES, JSON.stringify({
    seq: 1, room: 'owner-to-bob', from: '系统', kind: 'system', text: NOISE_TEXT, at: new Date().toISOString(),
  }) + '\n')
}
function writeReceipt(receipt) {
  fs.appendFileSync(CORE_RECEIPTS, JSON.stringify({ at: new Date().toISOString(), room: 'owner-to-bob', ...receipt }) + '\n')
}
async function waitFor(fn, ms = 2500) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await sleep(20)
  }
  return false
}
async function capture(fn) {
  const lines = []
  const old = console.log
  console.log = (...args) => lines.push(args.map(String).join(' '))
  try { return { lines, value: await fn() } } finally { console.log = old }
}

function makeCliEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsfront-delivery-cli-'))
  const data = path.join(root, 'data')
  const collab = path.join(root, 'collab')
  const ws = {
    wechat: path.join(root, 'ws-wechat'),
    alice: path.join(root, 'ws-alice'),
    bob: path.join(root, 'ws-bob'),
  }
  for (const p of [data, collab, ...Object.values(ws)]) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
    { id: 'alice', nickname: '阿丽', workspace: ws.alice, transport: { kind: 'qwen', target: 'primary' } },
    { id: 'bob', nickname: '阿博', workspace: ws.bob, transport: { kind: 'qwen', target: 'primary' } },
  ] }, null, 2))
  fs.mkdirSync(path.join(data, 'wechat'), { recursive: true })
  fs.writeFileSync(path.join(data, 'wechat', 'bridge.json'), JSON.stringify({
    wechatSessionId: 'session-wechat', collabRoom: 'wechat-room', collabAlias: '微信机器人',
  }))
  // 测试不依赖当前时钟：显式关闭静默时段，避免 to-owner 在夜间先暂存。
  fs.writeFileSync(path.join(data, 'wechat', 'quiet-hours.json'), JSON.stringify({
    version: 1, enabled: false, start: '23:00', end: '08:00',
  }))
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: [
    { id: 'wechat-room', name: '私聊', members: [
      { kind: 'session', sessionId: 'session-wechat', alias: '微信机器人', label: '微信机器人' },
    ] },
  ] }))
  fs.writeFileSync(path.join(collab, 'qwen.json'), JSON.stringify({
    enabled: true, targets: { primary: { model: 'test' } },
  }))
  const env = {
    ...process.env,
    AGENTS_FRONT_DATA: data,
    AGENTS_FRONT_COLLAB_DIR: collab,
    AGENTS_FRONT_DSH_HOME: path.join(root, 'dsh-home'),
    NO_COLOR: '1',
  }
  delete env.AGENTS_FRONT_ALLOW_REAL_SEND
  return {
    root, data, collab, env,
    inbox: path.join(collab, 'inbox.jsonl'),
    receipts: path.join(collab, 'inbox-receipts.jsonl'),
    messages: path.join(collab, 'messages.jsonl'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

function runCliAsync(env, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AGENT, ...args], {
      cwd: env.root, env: env.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { }
      reject(new Error('CLI 超时：' + args.join(' ')))
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out: (out + err).trim(), stdout: out, stderr: err })
    })
  })
}

// 假消费者：收齐 expected 条后，从 inbox 取走并写回执。只在隔离 collab 目录里操作。
function startFakeConsumer(env, { expected = 1, receiptFor }) {
  let stopped = false
  let stopPromise = null
  let failure = null
  const handled = []
  const loop = (async () => {
    while (!stopped) {
      try {
        if (fs.existsSync(env.inbox)) {
          const raw = fs.readFileSync(env.inbox, 'utf8')
          const entries = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l))
          const batch = entries.slice(0, expected)
          if (batch.length === expected) {
            const ids = new Set(batch.map((e) => e.id))
            const rest = entries.filter((e) => !ids.has(e.id))
            fs.writeFileSync(env.inbox, rest.map((e) => JSON.stringify(e)).join('\n') + (rest.length ? '\n' : ''))
            for (const e of batch) {
              handled.push(e)
              const r = await receiptFor(e)
              if (r) fs.appendFileSync(env.receipts, JSON.stringify({ at: new Date().toISOString(), ...r }) + '\n')
            }
          }
        }
      } catch (e) {
        failure = e
        stopped = true
      }
      await sleep(20)
    }
  })()
  return {
    handled,
    stop: async () => {
      stopped = true
      if (!stopPromise) stopPromise = loop
      await stopPromise
      if (failure) throw failure
    },
  }
}

after(() => fs.rmSync(CORE_ROOT, { recursive: true, force: true }))

test('classifyReceipt：成功 / held / 明确未投递 / unknown / 无回执', () => {
  assert.equal(classifyReceipt(null), 'none')
  assert.equal(classifyReceipt({ ok: true, recipients: 1 }), 'success')
  assert.equal(classifyReceipt({ ok: false, held: true, reason: 'held' }), 'held')
  assert.equal(classifyReceipt({ ok: false, reason: 'dispatch-failed', error: '未投递' }), 'failed')
  assert.equal(classifyReceipt({ ok: false, unknown: true, reason: 'unknown' }), 'unknown')
  assert.equal(classifyReceipt({ ok: false, status: '状态未知' }), 'unknown')
  assert.equal(classifyReceipt({ ok: false, reason: 'something-new' }), 'unknown')
})

test('成功：取走不宣称送达，收到本条目回执后才报成功；全局失败消息不串入', async () => {
  resetCore()
  writeCoreMessages()
  const id = 'test-success-1'
  fs.appendFileSync(CORE_INBOX, JSON.stringify({ id, room: 'owner-to-bob', text: 'x' }) + '\n')
  const lines = []
  const old = console.log
  console.log = (...args) => lines.push(args.map(String).join(' '))
  let p
  try {
    p = finishDelivery(id, TAKEN, { waitMs: 1500, pollMs: 20 })
    await sleep(50)
    fs.writeFileSync(CORE_INBOX, '')
    assert.ok(await waitFor(() => lines.some((l) => l.includes('已从收件箱取走'))), '应先提示已取走')
    assert.ok(!lines.some((l) => l.includes('已送达投递端')), '回执前不得宣称送达')
    assert.ok(!lines.some((l) => l.includes('没送到')), '不得引用全局“没送到”')
    // 回执在等待窗口内迟到
    writeReceipt({ id, ok: true, recipients: 1, detail: ['阿博'] })
    const r = await p
    assert.equal(r.status, 'success')
    assert.equal(r.drained, true)
    assert.equal(r.held, false)
    assert.deepEqual(r.receipt.detail, ['阿博'])
    const takeAt = lines.findIndex((l) => l.includes('已从收件箱取走'))
    const okAt = lines.findIndex((l) => l.includes('已送达投递端'))
    assert.ok(takeAt >= 0 && okAt > takeAt, '取走在前、成功在后')
    assert.match(lines[okAt], /本条目回执成功/)
    assert.match(lines[okAt], /收件目标 1 个/)
    assert.doesNotMatch(lines.join('\n'), /没送到|GLOBAL_NOISE_ONLY/)
  } finally {
    if (p) { try { await p } catch { } }
    console.log = old
  }
})

test('held：显示已暂存（不叫醒），不误报失败', async () => {
  resetCore()
  const id = 'test-held-1'
  writeReceipt({ id, ok: false, held: true, reason: 'held', error: 'SECRET_HELD_DETAIL' })
  const { lines, value } = await capture(() => finishDelivery(id, TAKEN, { waitMs: 200, pollMs: 20 }))
  assert.equal(value.status, 'held')
  assert.equal(value.held, true)
  const out = lines.join('\n')
  assert.match(out, /已暂存/)
  assert.doesNotMatch(out, /明确未投递|已送达投递端|没送到|SECRET_HELD_DETAIL/)
})

test('dispatch-failed：只报本 entry 的错误，不输出全局“没送到”或其他条目', async () => {
  resetCore()
  const id = 'test-failed-1'
  writeCoreMessages()
  writeReceipt({ id, ok: false, reason: 'dispatch-failed', error: '阿博：[未投递] 限流：本条失败标记 FAIL_OWN_ONLY' })
  const { lines, value } = await capture(() => finishDelivery(id, TAKEN, { waitMs: 200, pollMs: 20 }))
  assert.equal(value.status, 'failed')
  const out = lines.join('\n')
  assert.match(out, /本条目明确未投递/)
  assert.match(out, /FAIL_OWN_ONLY/)
  assert.doesNotMatch(out, /没送到|GLOBAL_NOISE_ONLY|已送达投递端/)
})

test('unknown / 回执缺失：只显示暂无结果，不出现“没送到”', async () => {
  resetCore()
  const unknownId = 'test-unknown-1'
  writeCoreMessages()
  writeReceipt({ id: unknownId, ok: false, unknown: true, reason: 'unknown', error: 'SECRET_UNKNOWN_DETAIL' })
  let cap = await capture(() => finishDelivery(unknownId, TAKEN, { waitMs: 200, pollMs: 20 }))
  assert.equal(cap.value.status, 'unknown')
  let out = cap.lines.join('\n')
  assert.match(out, /暂无结果/)
  assert.match(out, /状态未知/)
  assert.doesNotMatch(out, /没送到|GLOBAL_NOISE_ONLY|SECRET_UNKNOWN_DETAIL|已送达投递端/)

  resetCore()
  const missingId = 'test-missing-1'
  writeCoreMessages()
  cap = await capture(() => finishDelivery(missingId, TAKEN, { waitMs: 100, pollMs: 20 }))
  assert.equal(cap.value.status, 'none')
  assert.equal(cap.value.receipt, null)
  out = cap.lines.join('\n')
  assert.match(out, /暂无结果/)
  assert.match(out, /已从收件箱取走不等于已送达/)
  assert.doesNotMatch(out, /没送到|GLOBAL_NOISE_ONLY|已送达投递端/)
  // 超出等待窗口后才到的回执不会回溯改变这次结果
  writeReceipt({ id: missingId, ok: true, recipients: 1, detail: ['阿博'] })
  assert.doesNotMatch(cap.lines.join('\n'), /已送达投递端/)
})

test('三处共用入口 to-owner / owner-to / dm-to：取走不宣称送达，收到本条成功回执才报成功', async () => {
  const cases = [
    { name: 'to-owner', args: ['to-owner', '给主人的回执测试', '--as', 'alice'], targetRoom: 'wechat-room' },
    { name: 'owner-to', args: ['owner-to', 'alice', '主人给成员的回执测试', '--as', 'owner'], targetRoom: 'owner-to-alice' },
    { name: 'dm-to', args: ['dm-to', 'bob', '成员私聊回执测试', '--as', 'alice'], targetRoom: 'owner-to-bob' },
  ]
  for (const c of cases) {
    const env = makeCliEnv()
    let consumer = null
    try {
      consumer = startFakeConsumer(env, {
        receiptFor: (e) => ({ id: e.id, room: e.room, ok: true, recipients: 1, detail: ['测试收件人'] }),
      })
      const r = await runCliAsync(env, c.args)
      await consumer.stop()
      assert.equal(r.code, 0, c.name + '：' + r.out)
      assert.equal(consumer.handled.length, 1, c.name + ' 应取走 1 条')
      assert.equal(consumer.handled[0].room, c.targetRoom, c.name + ' 房间不符')
      assert.match(r.out, /已从收件箱取走/, c.name)
      assert.match(r.out, /等待.*本条目回执/, c.name)
      const takeAt = r.out.indexOf('已从收件箱取走')
      const okAt = r.out.indexOf('已送达投递端：本条目回执成功')
      assert.ok(takeAt >= 0 && okAt > takeAt, c.name + '：取走在成功之前')
      assert.doesNotMatch(r.out, /没送到/, c.name + ' 不应出现全局“没送到”')
    } finally {
      if (consumer) { try { await consumer.stop() } catch { } }
      env.cleanup()
    }
  }
})

test('并发同一收件人一成一败：成功命令不带失败条目的错误，失败命令只报自己的错误', async () => {
  const env = makeCliEnv()
  let consumer = null
  try {
    fs.writeFileSync(env.messages, JSON.stringify({
      seq: 1, room: 'owner-to-bob', from: '系统', kind: 'system',
      text: '没送到 白龙：GLOBAL_NOISE_ONLY', at: new Date().toISOString(),
    }) + '\n')
    consumer = startFakeConsumer(env, {
      expected: 2,
      receiptFor: (e) => e.text.includes('CASE_FAIL')
        ? { id: e.id, room: e.room, ok: false, reason: 'dispatch-failed', error: '阿博：[未投递] 并发失败标记 CONCURRENT_FAIL_ONLY' }
        : { id: e.id, room: e.room, ok: true, recipients: 1, detail: ['阿博'] },
    })
    const [r1, r2] = await Promise.all([
      runCliAsync(env, ['dm-to', 'bob', 'CASE_OK 第一条回执测试', '--as', 'alice']),
      runCliAsync(env, ['dm-to', 'bob', 'CASE_FAIL 第二条回执测试', '--as', 'alice']),
    ])
    await consumer.stop()
    const okRun = [r1, r2].find((r) => r.out.includes('CASE_OK 第一条回执测试'))
    const failRun = [r1, r2].find((r) => r.out.includes('CASE_FAIL 第二条回执测试'))
    assert.ok(okRun && failRun, '两条命令都应有输出')
    assert.equal(okRun.code, 0, okRun.out)
    assert.equal(failRun.code, 0, failRun.out)
    assert.match(okRun.out, /已送达投递端：本条目回执成功/)
    assert.doesNotMatch(okRun.out, /CONCURRENT_FAIL_ONLY|没送到|GLOBAL_NOISE_ONLY|明确未投递/)
    assert.match(failRun.out, /本条目明确未投递/)
    assert.match(failRun.out, /CONCURRENT_FAIL_ONLY/)
    assert.doesNotMatch(failRun.out, /没送到|GLOBAL_NOISE_ONLY|已送达投递端/)
    assert.equal(consumer.handled.length, 2)
    assert.deepEqual(consumer.handled.map((e) => e.room), ['owner-to-bob', 'owner-to-bob'])
    assert.match(fs.readFileSync(env.messages, 'utf8'), /GLOBAL_NOISE_ONLY/, '全局失败消息仍在，但不应被引用')
  } finally {
    if (consumer) { try { await consumer.stop() } catch { } }
    env.cleanup()
  }
})

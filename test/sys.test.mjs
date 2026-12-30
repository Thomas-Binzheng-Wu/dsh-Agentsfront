import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-29：sys 环境自检（只读）隔离测试
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.dirname(AGENT)
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-sys-'))
  const data = path.join(root, 'data')
  const dsh = path.join(root, 'dsh-home')
  const collab = path.join(data, 'collab')
  const ws = path.join(root, 'ws-aheng')
  for (const d of [collab, dsh, ws, path.join(data, 'wechat')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws, transport: { kind: 'dsh' } },
  ] }, null, 2))
  fs.writeFileSync(path.join(data, 'wechat', 'weixin-target.json'), JSON.stringify({ version: 1, botId: 'bot1', ownerUserId: 'owner1' }))
  const acctDir = path.join(dsh, 'integrations', 'dsh-weixin', 'accounts', 'bot1')
  fs.mkdirSync(acctDir, { recursive: true })
  fs.writeFileSync(path.join(acctDir, 'state.json'), JSON.stringify({ recentOutboundMessages: [{ at: Date.now(), text: 'hi' }] }))
  fs.writeFileSync(path.join(collab, 'qwen.json'), JSON.stringify({ version: 1, enabled: true, targets: { primary: { workspace: ws, model: 'qwen4-max', sessionId: 'abcdef12-3456-4789-8abc-def012345678' } } }))
  fs.writeFileSync(path.join(collab, 'qwen.log'), new Date().toISOString() + ' ok room=default from=阿衡 session=abcdef12 resumed=true chars=2\n')
  fs.writeFileSync(path.join(collab, 'codex.json'), JSON.stringify({ version: 1, enabled: true, targets: { primary: { threadId: '11111111-2222-4333-8444-555555555555' } } }))
  // clock fixture：用测试进程 pid（CLI 子进程跑的时候它活着）
  const memoDir = path.join(data, 'memo')
  fs.mkdirSync(path.join(memoDir, 'clock.lock'), { recursive: true })
  fs.writeFileSync(path.join(memoDir, 'clock.pid'), String(process.pid))
  fs.writeFileSync(path.join(memoDir, 'clock-state.json'), JSON.stringify({ pid: process.pid, running: true, intervalMs: 15000, lastTickAt: new Date().toISOString() }))
  fs.writeFileSync(path.join(memoDir, 'clock.lock', 'owner'), JSON.stringify({ pid: process.pid, token: 'test-token', at: new Date().toISOString() }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, AGENTS_FRONT_DSH_HOME: dsh, TEMP: root, TMP: root, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const sys = (extra = []) => {
    const r = spawnSync(process.execPath, [AGENT, 'sys', ...extra], { cwd: ws, env, encoding: 'utf8', timeout: 60000 })
    let j = null
    if (extra.includes('--json')) { try { j = JSON.parse(r.stdout) } catch { } }
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), json: j }
  }
  const status = (who = 'aheng') => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  return { root, data, dsh, collab, ws, env, sys, status, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const get = (rep, id) => rep.checks.find((c) => c.id === id)
const sysCount = (st) => { const a = ((st && st.apps) || []).find((x) => x.app === 'sys'); return a ? Number(a.count) || 0 : 0 }

test('sys：干净环境全部 ok（除 DSH 进程探测），退出码 0，帮助/发现可用', () => {
  const env = makeEnv()
  try {
    const r = env.sys(['--json'])
    assert.equal(r.code, 0, r.out)
    assert.ok(r.json && Array.isArray(r.json.checks))
    const ids = r.json.checks.map((c) => c.id)
    for (const id of ['dsh', 'front', 'clock', 'collab', 'qwen', 'codex', 'weixin', 'quiet', 'locks', 'disk', 'data']) assert.ok(ids.includes(id), 'missing check ' + id)
    for (const c of r.json.checks) if (c.id !== 'dsh') assert.equal(c.status, 'ok', c.id + ': ' + c.detail)
    assert.equal(r.json.summary.fail, 0)
    assert.equal(get(r.json, 'front').detail.includes('账号 2 个'), true)
    assert.equal(get(r.json, 'collab').status, 'ok')
    assert.equal(get(r.json, 'weixin').detail.includes('已 pin'), true)
    const human = env.sys()
    assert.equal(human.code, 0, human.out)
    assert.match(human.out, /环境自检/)
    assert.match(human.out, /共 11 项/)
    assert.match(human.out, /\[OK\]\s+静默队列/)
    const help = spawnSync(process.execPath, [AGENT, 'sys', 'help'], { env: env.env, encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /--json/)
    const st = env.status('aheng')
    assert.equal(sysCount(st), 0, '干净环境 sys 未读应为 0')
  } finally { env.cleanup() }
})

test('sys：inbox 积压(fail+未读)、plugin-error(warn)、陈旧锁(warn)、--strict、clock/qwen/weixin 异常', () => {
  const env = makeEnv()
  try {
    // 20 分钟前的 inbox 积压 → fail，退出码 1，sys 未读 1
    const oldAt = new Date(Date.now() - 20 * 60000).toISOString()
    fs.writeFileSync(path.join(env.collab, 'inbox.jsonl'), JSON.stringify({ id: 'x1', room: 'default', text: 'hi', at: oldAt }) + '\n')
    let r = env.sys(['--json'])
    assert.equal(r.code, 1, r.out)
    assert.equal(get(r.json, 'collab').status, 'fail')
    assert.match(get(r.json, 'collab').detail, /积压 1 条/)
    assert.equal(env.status('aheng') && sysCount(env.status('aheng')), 1)
    // 清空 inbox → 恢复 ok
    fs.writeFileSync(path.join(env.collab, 'inbox.jsonl'), '')
    r = env.sys(['--json'])
    assert.equal(get(r.json, 'collab').status, 'ok')
    // plugin-error.log 近期有记录 → warn；默认退出码 0，--strict → 1
    fs.writeFileSync(path.join(env.collab, 'plugin-error.log'), new Date().toISOString() + ' apply failed: test\n')
    r = env.sys(['--json'])
    assert.equal(r.code, 0, r.out)
    assert.equal(get(r.json, 'collab').status, 'warn')
    assert.match(get(r.json, 'collab').detail, /plugin-error/)
    assert.equal(env.sys(['--json', '--strict']).code, 1)
    // 陈旧锁（pid 不存在）
    fs.mkdirSync(path.join(env.data, 'stale.lock'), { recursive: true })
    fs.writeFileSync(path.join(env.data, 'stale.lock', 'owner'), JSON.stringify({ pid: 999999, token: 't', at: new Date().toISOString() }))
    r = env.sys(['--json'])
    assert.equal(get(r.json, 'locks').status, 'warn')
    assert.match(get(r.json, 'locks').detail, /陈旧锁占用.*stale\.lock/)
    // 闹钟没在跑 → warn
    fs.rmSync(path.join(env.data, 'memo', 'clock.pid'))
    r = env.sys(['--json'])
    assert.equal(get(r.json, 'clock').status, 'warn')
    // qwen 关掉 → warn
    const q = JSON.parse(fs.readFileSync(path.join(env.collab, 'qwen.json'), 'utf8')); q.enabled = false
    fs.writeFileSync(path.join(env.collab, 'qwen.json'), JSON.stringify(q))
    r = env.sys(['--json'])
    assert.equal(get(r.json, 'qwen').status, 'warn')
    // 微信 pin 缺失 → warn
    fs.rmSync(path.join(env.data, 'wechat', 'weixin-target.json'))
    r = env.sys(['--json'])
    assert.equal(get(r.json, 'weixin').status, 'warn')
  } finally { env.cleanup() }
})

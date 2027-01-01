import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const agent = fileURLToPath(new URL('../agent.mjs', import.meta.url))

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'front-resource-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, AGENTS_FRONT_DATA: root, AGENTS_FRONT_COLLAB_DIR: path.join(root, 'collab') }
  const accounts = [
    { id: 'a', nickname: '甲', workspace: root }, { id: 'b', nickname: '乙' }, { id: 'c', nickname: '丙' },
    { id: 'owner', kind: 'owner' }, { id: 'bot', kind: 'bridge' },
  ]
  fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify({ accounts }))
  const opts = { cwd: root, env, encoding: 'utf8', timeout: 30000 }
  function run(...args) {
    const r = spawnSync(process.execPath, [agent, ...args, '--json'], opts)
    assert.ifError(r.error)
    assert.equal(r.status, 0, r.stderr + r.stdout)
    return JSON.parse(r.stdout)
  }
  const ok = (...args) => run('resource', ...args)
  function denied(pattern, ...args) {
    const r = spawnSync(process.execPath, [agent, 'resource', ...args, '--json'], opts)
    assert.ifError(r.error)
    assert.notEqual(r.status, 0)
    assert.match(r.stdout + r.stderr, pattern)
  }
  async function race(...args) {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [agent, 'resource', ...args, '--json'], opts)
      return JSON.parse(stdout)
    } catch (e) {
      assert.match(e.stderr + e.stdout, /冲突|版本|占用中/)
      return null
    }
  }
  return { root, opts, run, ok, denied, race }
}

test('鼠标独占，冲突可查，续期和释放校验本人及租约 ID', t => {
  const { ok, denied, root } = setup(t)
  assert.deepEqual(ok('list').leases, [])
  assert.equal(fs.existsSync(path.join(root, 'resource')), false)
  const { lease } = ok('claim', 'mouse', '--ttl', '60', '--reason', '录制')
  assert.equal(lease.holder, 'a')
  assert.equal(Date.parse(lease.expiresAt) - Date.parse(lease.createdAt), 60000)
  denied(/占用中.*甲.*Z/, 'claim', 'mouse', '--as', 'b')
  denied(/占用中/, 'claim', 'mouse')
  assert.equal(ok('show', 'mouse', '--as', 'b').leases[0].reason, '录制')
  denied(/持有者/, 'renew', lease.id, '--as', 'b')
  denied(/持有者/, 'release', lease.id, '--as', 'owner')
  const next = ok('renew', lease.id, '--ttl', '300').lease
  assert.equal(next.id, lease.id)
  assert.ok(next.expiresAt > lease.expiresAt)
  ok('release', lease.id)
  const again = ok('claim', 'mouse').lease
  assert.notEqual(again.id, lease.id)
  denied(/过期|不存在/, 'release', lease.id)
  assert.equal(ok('show', 'mouse').leases[0].id, again.id)
})

test('两名成员并发占浏览器仅一人成功，鼠标独立', async t => {
  const { race, ok } = setup(t)
  const result = await Promise.all(['a', 'b'].map(who => race('claim', 'browser', '--as', who)))
  assert.equal(result.filter(Boolean).length, 1)
  assert.equal(ok('list').leases[0].id, result.find(Boolean).lease.id)
  ok('claim', 'mouse')
  assert.equal(ok('list').leases.length, 2)
})

test('工作区解析实路径，父子双向冲突，同名前缀兄弟不冲突', t => {
  const { root, denied, ok } = setup(t)
  for (const dir of ['src', 'src/child', 'src2']) fs.mkdirSync(path.join(root, dir))
  const { lease } = ok('claim', 'workspace', './src/child')
  denied(/占用中/, 'claim', 'workspace', 'src', '--as', 'b')
  denied(/占用中/, 'claim', 'workspace', 'src/../src/child')
  ok('claim', 'workspace', 'src2')
  ok('release', lease.id)
  ok('claim', 'workspace', 'src')
  assert.equal(ok('show', 'workspace', 'src/child').leases.length, 1)
  denied(/占用中/, 'claim', 'workspace', 'src/child')
  if (process.platform === 'win32') denied(/占用中/, 'claim', 'workspace', 'SRC')
  denied(/目录/, 'claim', 'workspace', 'accounts.json')
  denied(/目录/, 'claim', 'workspace', 'missing')
})

test('到期即不可续，查询不改文件，新租约不被旧 ID 释放', t => {
  const { root, ok, denied } = setup(t)
  const old = ok('claim', 'browser').lease
  const file = path.join(root, 'resource', 'leases.json')
  const doc = JSON.parse(fs.readFileSync(file))
  Object.assign(doc.leases[0], { createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:01:00.000Z' })
  fs.writeFileSync(file, JSON.stringify(doc))
  assert.deepEqual(ok('list').leases, [])
  denied(/过期|不存在/, 'renew', old.id)
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(doc))
  const other = ok('claim', 'browser', '--as', 'b').lease
  denied(/过期|不存在/, 'release', old.id)
  assert.equal(ok('list').leases[0].id, other.id)
})

test('拒绝异常时长、身份、参数及坏存档，不能覆盖原占用', t => {
  const { ok, root, denied } = setup(t)
  for (const n of ['0', '1.5', '86401', '1e3']) denied(/ttl/, 'claim', 'mouse', '--ttl', n)
  denied(/账号|机器人/, 'claim', 'mouse', '--as', 'bot')
  denied(/账号/, 'claim', 'browser', '--as', 'missing')
  denied(/参数|路径/, 'claim', 'mouse', 'other')
  denied(/资源/, 'claim', 'file')
  ok('claim', 'mouse')
  const file = path.join(root, 'resource', 'leases.json')
  const bad = '{"version":1,"leases":[{}]}'
  fs.writeFileSync(file, bad)
  denied(/格式|损坏/, 'claim', 'mouse')
  assert.equal(fs.readFileSync(file, 'utf8'), bad)
})

test('目录别名仍受真实工作区的租约保护，冲突返回可用的持有人和截止信息', t => {
  const { root, opts, ok } = setup(t)
  const real = path.join(root, 'original')
  fs.mkdirSync(real)
  try { fs.symlinkSync(real, path.join(root, 'alias'), 'junction') }
  catch (e) {
    if (e.code === 'EPERM' || e.code === 'ENOTSUP') return t.skip('当前环境禁止目录联接')
    throw e
  }
  const lease = ok('claim', 'workspace', 'original').lease
  const result = spawnSync(process.execPath, [agent, 'resource', 'claim', 'workspace', 'alias', '--as', 'b', '--json'], opts)
  assert.equal(result.status, 1, result.stderr)
  const conflict = JSON.parse(result.stdout).conflicts[0]
  assert.equal(conflict.holder, 'a')
  assert.equal(conflict.expiresAt, lease.expiresAt)
  assert.equal(conflict.id, lease.id)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture } from './local-cli-fixture.mjs'

const b = ['--as', 'b']
const dest = ['--to', '乙']
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')

test('定向短文本保留空格换行，列表和红点不含正文，非收件人不能取件', t => {
  const { raw, ok, deny } = fixture(t, 'clipboard')
  const text = '  第一行\n第二行正文不外泄 🔔\n'
  const result = raw(['clipboard', 'put', ...dest, '--text', '-', '--json'], text)
  assert.doesNotMatch(result, /第一行|正文不外泄/)
  const { clip } = JSON.parse(result)
  assert.equal(clip.to, 'b')
  assert.equal(clip.from, 'a')
  assert.equal(Date.parse(clip.expiresAt) - Date.parse(clip.createdAt), 600000)
  assert.deepEqual(ok('list', ...b).clips, [clip])
  assert.deepEqual(ok('list', '--sent').clips, [clip])
  assert.deepEqual(ok('list', '--as', 'owner').clips, [])
  for (const who of ['a', 'owner', 'c']) deny(/不存在|无权/, 'get', clip.id, '--as', who)
  const status = raw(['status', ...b])
  assert.match(status, /剪贴板/)
  assert.doesNotMatch(status, /正文不外泄/)
  assert.equal(ok('get', clip.id, ...b).text, text)
  assert.doesNotMatch(raw(['status', ...b]), /剪贴板/)
  assert.equal(ok('get', clip.id, ...b).text, text)
  deny(/不存在|无权/, 'revoke', clip.id, ...b)
  ok('revoke', clip.id)
  deny(/不存在|撤回/, 'get', clip.id, ...b)
})

test('图片取自发送时的快照，显式创建新图片，不覆盖已有文件，失败不清红点', t => {
  const { root, ok, raw, deny } = fixture(t, 'clipboard')
  fs.writeFileSync(path.join(root, '图.png'), png)
  const { clip } = ok('put', ...dest, '--image', '图.png', '--ttl', '300')
  assert.equal(clip.mime, 'image/png')
  assert.equal(Date.parse(clip.expiresAt) - Date.parse(clip.createdAt), 300000)
  assert.doesNotMatch(JSON.stringify(ok('list', ...b)), /图\.png|iVBOR/)
  fs.writeFileSync(path.join(root, '图.png'), 'keep')
  deny(/--out/, 'get', clip.id, ...b)
  deny(/存在|覆盖/, 'get', clip.id, ...b, '--out', '图.png')
  deny(/格式|扩展名/, 'get', clip.id, ...b, '--out', '图.cmd')
  assert.equal(fs.readFileSync(path.join(root, '图.png'), 'utf8'), 'keep')
  assert.match(raw(['status', ...b]), /剪贴板/)
  ok('get', clip.id, ...b, '--out', '新.png')
  assert.deepEqual(fs.readFileSync(path.join(root, '新.png')), png)
  assert.doesNotMatch(raw(['status', ...b]), /剪贴板/)
})

test('过期即不可见且不可取，清理过期项不影响有效项', t => {
  const { root, ok, deny, raw } = fixture(t, 'clipboard')
  const id = ok('put', ...dest, '--text', '过期内容').clip.id
  const file = path.join(root, 'clipboard', 'clips.json')
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  state.clips[0].createdAt = '2025-01-01T00:00:00.000Z'
  state.clips[0].expiresAt = '2025-01-01T00:10:00.000Z'
  fs.writeFileSync(file, JSON.stringify(state))
  assert.doesNotMatch(raw(['status', ...b]), /剪贴板/)
  deny(/过期|不存在/, 'get', id, ...b)
  assert.deepEqual(ok('list', ...b).clips, [])
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /过期内容/)
  const kept = ok('put', ...dest, '--text', '新').clip
  ok('clean')
  assert.equal(ok('get', kept.id, ...b).text, '新')
})

test('拒绝无效账号、歧义命令、超限正文、伪图片和损坏记录', t => {
  const { root, ok, deny } = fixture(t, 'clipboard')
  deny(/成员|账号/, 'list', '--as', 'bot')
  deny(/成员|账号/, 'put', '--to', 'bot', '--text', 'x')
  deny(/--to/, 'put', '--text', 'x')
  deny(/重复/, 'put', ...dest, '--to', 'c', '--text', 'x')
  deny(/文本|字/, 'put', ...dest, '--text', 'x'.repeat(4097))
  deny(/文本|字/, 'put', ...dest, '--text', '   ')
  deny(/--text/, 'put', ...dest, '--text', 'x', '--image', 'a.png')
  for (const ttl of ['0', '86401', '1.2']) deny(/ttl/, 'put', ...dest, '--text', 'x', '--ttl', ttl)
  fs.writeFileSync(path.join(root, 'bad.png'), 'not png')
  deny(/格式|图片/, 'put', ...dest, '--image', 'bad.png')
  fs.writeFileSync(path.join(root, 'big.png'), Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]))
  deny(/图片|MiB/, 'put', ...dest, '--image', 'big.png')
  assert.deepEqual(ok('list', '--sent').clips, [])
  const file = path.join(root, 'clipboard', 'clips.json')
  fs.writeFileSync(file, '{')
  deny(/损坏|格式/, 'put', ...dest, '--text', 'hello')
  assert.equal(fs.readFileSync(file, 'utf8'), '{')
})

test('并发写入不丢失，撤回仅限发送人', async t => {
  const { ok, race } = fixture(t, 'clipboard')
  await Promise.all(['a', 'c'].map(s => race('put', ...dest, '--text', s, '--as', s)))
  const items = ok('list', ...b).clips
  assert.deepEqual(items.map(c => c.from).sort(), ['a', 'c'])
  assert.notEqual(items[0].id, items[1].id)
})

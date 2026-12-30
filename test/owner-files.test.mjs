import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-29：主人从微信发文件 → 微信机器人 owner-to --file → 目标账号工作区 inbox-files
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.dirname(AGENT)
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-ownerfiles-'))
  const data = path.join(root, 'data')
  const collab = path.join(data, 'collab')
  const wsWechat = path.join(root, 'ws-wechat')
  const wsQwen = path.join(root, 'ws-qwen')
  fs.mkdirSync(collab, { recursive: true })
  fs.mkdirSync(wsWechat, { recursive: true })
  fs.mkdirSync(wsQwen, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: wsWechat },
    { id: 'qwen', nickname: '千问', workspace: wsQwen, transport: { kind: 'qwen', target: 'primary' } },
  ] }, null, 2))
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: [{ id: 'default', name: '群聊', members: [] }] }))
  fs.writeFileSync(path.join(collab, 'qwen.json'), JSON.stringify({ version: 1, enabled: true, targets: { primary: { workspace: wsQwen } } }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, TEMP: root, TMP: root, NO_COLOR: '1' }
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, 'owner-to', ...args], { cwd: opts.cwd || wsWechat, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() }
  }
  return { root, data, collab, wsWechat, wsQwen, env, run, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('owner-to --file：校验/复制到目标工作区/inbox 附文件段/dm files 记录', () => {
  const env = makeEnv()
  try {
    const srcDir = path.join(env.wsWechat, 'inbound')
    fs.mkdirSync(srcDir, { recursive: true })
    const src = path.join(srcDir, '报告 第1版.txt')
    fs.writeFileSync(src, '主人从微信发来的报告\n')
    const dry = env.run(['qwen', '主人发来的报告', '--file', 'inbound/报告 第1版.txt', '--dry-run'])
    assert.equal(dry.code, 0, dry.out)
    assert.match(dry.out, /\[文件\]/)
    assert.match(dry.out, /文件会复制到/)
    assert.equal(fs.existsSync(path.join(env.wsQwen, '.agentsfront', 'inbox-files')), false)
    const r = env.run(['qwen', '主人发来的报告', '--file', 'inbound/报告 第1版.txt'], { cwd: env.wsWechat })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /\[文件\]/)
    const destList = fs.readdirSync(path.join(env.wsQwen, '.agentsfront', 'inbox-files'))
    assert.equal(destList.length, 1)
    assert.match(destList[0], /^owner-\d{8}-\d{6}-[a-z0-9]{4}-01-报告 第1版\.txt$/)
    const dest = path.join(env.wsQwen, '.agentsfront', 'inbox-files', destList[0])
    assert.equal(fs.readFileSync(dest, 'utf8'), '主人从微信发来的报告\n')
    const dm = fs.readFileSync(path.join(env.data, 'wechat', 'dm', 'qwen.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(dm.length, 1)
    assert.equal(dm[0].from, 'owner')
    assert.equal(dm[0].text, '主人发来的报告')
    assert.deepEqual(dm[0].files, [dest])
    const inbox = fs.readFileSync(path.join(env.collab, 'inbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(inbox.length, 1)
    assert.match(inbox[0].text, /【文件附件 · 主人发来（用文件\/终端工具读取）】/)
    assert.ok(inbox[0].text.includes(dest))
    assert.match(inbox[0].text, /主人发来的报告/)
    const rooms = JSON.parse(fs.readFileSync(path.join(env.collab, 'rooms.json'), 'utf8'))
    assert.ok(rooms.rooms.some((x) => x.id === 'owner-to-qwen' && x.members && x.members[0].kind === 'qwen'))
    const dry2 = env.run(['qwen', '--file', 'inbound/报告 第1版.txt', '--dry-run'])
    assert.equal(dry2.code, 0, dry2.out)
  } finally { env.cleanup() }
})

test('owner-to --file：缺失/空文件/目录/超 100MB/非主人侧调用 都被拒', () => {
  const env = makeEnv()
  try {
    const dir = path.join(env.root, 'files')
    fs.mkdirSync(dir, { recursive: true })
    const empty = path.join(dir, 'empty.txt')
    fs.writeFileSync(empty, '')
    const big = path.join(dir, 'big.bin')
    fs.writeFileSync(big, 'x')
    fs.truncateSync(big, 100 * 1024 * 1024 + 1)
    let r = env.run(['qwen', 'x', '--file', path.join(dir, 'nope.txt'), '--dry-run'])
    assert.equal(r.code, 1)
    assert.match(r.out, /找不到文件/)
    r = env.run(['qwen', 'x', '--file', empty, '--dry-run'])
    assert.equal(r.code, 1)
    assert.match(r.out, /文件是空的/)
    r = env.run(['qwen', 'x', '--file', dir, '--dry-run'])
    assert.equal(r.code, 1)
    assert.match(r.out, /不是普通文件/)
    r = env.run(['qwen', 'x', '--file', big, '--dry-run'])
    assert.equal(r.code, 1)
    assert.match(r.out, /太大/)
    fs.rmSync(big)
    r = env.run(['qwen', 'x', '--file', empty, '--as', 'qwen'])
    assert.equal(r.code, 1)
    assert.match(r.out, /只有微信机器人/)
    assert.equal(fs.existsSync(path.join(env.collab, 'inbox.jsonl')), false)
  } finally { env.cleanup() }
})

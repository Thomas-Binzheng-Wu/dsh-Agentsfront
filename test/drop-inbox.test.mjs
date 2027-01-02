import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-29：drop 收尾 —— 工作区收件箱附件 inbox / clean（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const DAY = 86400000

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-dropinbox-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), empty: path.join(root, 'ws-empty'), wechat: path.join(root, 'ws-wechat') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, transport: { kind: 'qwen' } },
    { id: 'empty', nickname: '空号', workspace: ws.empty, transport: { kind: 'dsh' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ] }, null, 2))
  fs.mkdirSync(path.join(data, 'wechat'), { recursive: true })
  fs.writeFileSync(path.join(data, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: false, start: '23:00', end: '08:00' }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, 'drop', ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '' }
  }
  const runJson = (args, opts = {}) => { const r = run([...args, '--json'], opts); let j = null; try { j = JSON.parse(r.stdout) } catch { } return { ...r, json: j } }
  const inbox = (who, rel) => path.join(ws[who], '.agentsfront', rel)
  const putFile = (who, rel, name, content, ageMs) => {
    const dir = inbox(who, rel)
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, name)
    fs.writeFileSync(p, content)
    if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(p, t, t) }
    return p
  }
  return { root, data, ws, env, run, runJson, inbox, putFile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('drop inbox：列出工作区收件箱附件（数量/大小/最老最新）；空目录/缺目录；help 有 inbox/clean', () => {
  const env = makeEnv()
  try {
    const old = env.putFile('aheng', 'inbox-files', 'owner-old.txt', 'old-content', 40 * DAY)
    const fresh = env.putFile('aheng', 'inbox-files', 'owner-new.txt', 'new-content', 1 * DAY)
    const png = env.putFile('aheng', 'inbox-images', 'owner-old.png', 'fake-png', 40 * DAY)
    const nestedDir = env.inbox('aheng', 'inbox-files') + path.sep + 'nested'
    fs.mkdirSync(nestedDir, { recursive: true })
    const nested = path.join(nestedDir, 'inside-old.txt')
    fs.writeFileSync(nested, 'nested')
    const t = new Date(Date.now() - 40 * DAY); fs.utimesSync(nested, t, t)

    const help = env.run(['help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /inbox \[--json\]/)
    assert.match(help.out, /clean \[--older-than 30d\]/)
    const coreHelp = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(coreHelp.stdout, /drop（文件中转站）/)
    assert.match(coreHelp.stdout, /<app> help/)
    assert.doesNotMatch(coreHelp.stdout, /inbox \[--json\]/)

    const r = env.runJson(['inbox', '--as', 'aheng'])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.json.ok, true)
    assert.equal(r.json.total.count, 3)
    assert.equal(r.json.total.bytes, Buffer.byteLength('old-content') + Buffer.byteLength('new-content') + Buffer.byteLength('fake-png'))
    const files = r.json.dirs.find((d) => d.key === 'files')
    const images = r.json.dirs.find((d) => d.key === 'images')
    assert.equal(files.count, 2); assert.equal(images.count, 1)
    assert.ok(files.oldestAt && files.newestAt && Date.parse(files.newestAt) >= Date.parse(files.oldestAt))

    // 按 cwd 认人（不带 --as）
    const byCwd = env.runJson(['inbox'], { cwd: env.ws.aheng })
    assert.equal(byCwd.code, 0, byCwd.out)
    assert.equal(byCwd.json.total.count, 3)

    const human = env.run(['inbox', '--as', 'aheng'])
    assert.equal(human.code, 0)
    assert.match(human.out, /收件箱附件 · 阿衡/)
    assert.match(human.out, /inbox-files/)
    assert.match(human.out, /合计：3 个/)
    assert.match(human.out, /不会自动清理/)

    // 别的账号只看到自己的
    const qwen = env.runJson(['inbox', '--as', 'qwen'])
    assert.equal(qwen.code, 0, qwen.out)
    assert.equal(qwen.json.total.count, 0)
    // 没 .agentsfront 的账号：0 个，不报错
    const empty = env.runJson(['inbox', '--as', 'empty'])
    assert.equal(empty.code, 0, empty.out)
    assert.equal(empty.json.total.count, 0)
    const emptyHuman = env.run(['inbox', '--as', 'empty'])
    assert.match(emptyHuman.out, /还没有这个目录/)

    // owner 没工作区 / bridge 不能用 / 未知账号
    const own = env.run(['inbox', '--as', 'owner'])
    assert.equal(own.code, 1); assert.match(own.out, /没有工作区/)
    const wc = env.run(['inbox', '--as', 'wechat'])
    assert.equal(wc.code, 1); assert.match(wc.out, /微信机器人不用 drop/)
    assert.equal(env.run(['inbox', '--as', 'nobody']).code, 1)
    assert.ok(fs.existsSync(old) && fs.existsSync(fresh) && fs.existsSync(png))
  } finally { env.cleanup() }
})

test('drop clean：默认只清 30 天前的普通文件；--dry-run 不删；不递归；不动别人工作区', () => {
  const env = makeEnv()
  try {
    const oldTxt = env.putFile('aheng', 'inbox-files', 'owner-old.txt', 'old-content', 40 * DAY)
    const fresh = env.putFile('aheng', 'inbox-files', 'owner-new.txt', 'new-content', 1 * DAY)
    const png = env.putFile('aheng', 'inbox-images', 'owner-old.png', 'fake-png', 40 * DAY)
    const qwenOld = env.putFile('qwen', 'inbox-files', 'qwen-old.txt', 'q', 40 * DAY)
    const nestedDir = env.inbox('aheng', 'inbox-files') + path.sep + 'nested'
    fs.mkdirSync(nestedDir, { recursive: true })
    const nested = path.join(nestedDir, 'inside-old.txt')
    fs.writeFileSync(nested, 'nested')
    const t = new Date(Date.now() - 40 * DAY); fs.utimesSync(nested, t, t)

    const dry = env.runJson(['clean', '--dry-run', '--as', 'aheng'])
    assert.equal(dry.code, 0, dry.out)
    assert.equal(dry.json.ok, true)
    assert.equal(dry.json.dryRun, true)
    assert.equal(dry.json.matched.count, 2)
    assert.equal(dry.json.removed.length, 2)
    assert.equal(dry.json.failed.length, 0)
    assert.ok(fs.existsSync(oldTxt) && fs.existsSync(png) && fs.existsSync(fresh), 'dry-run must not delete')
    const humanDry = env.run(['clean', '--dry-run', '--as', 'aheng'])
    assert.match(humanDry.out, /将清理 2 个/)
    assert.match(humanDry.out, /dry-run：什么都没删/)

    const real = env.runJson(['clean', '--as', 'aheng'])
    assert.equal(real.code, 0, real.out)
    assert.equal(real.json.ok, true)
    assert.equal(real.json.dryRun, false)
    assert.equal(real.json.removed.length, 2)
    assert.equal(real.json.kept.count, 1)
    assert.equal(real.json.removedBytes, Buffer.byteLength('old-content') + Buffer.byteLength('fake-png'))
    assert.equal(fs.existsSync(oldTxt), false)
    assert.equal(fs.existsSync(png), false)
    assert.equal(fs.existsSync(fresh), true)
    assert.equal(fs.existsSync(nested), true, 'nested dirs must not be touched')
    assert.equal(fs.existsSync(qwenOld), true, 'other workspace must not be touched')

    const again = env.runJson(['clean', '--as', 'aheng'])
    assert.equal(again.code, 0, again.out)
    assert.equal(again.json.matched.count, 0)
    assert.equal(again.json.removed.length, 0)

    // --older-than 2h：3 小时前的 new 文件也被清掉（qwen 的旧文件仍不动）
    const t3 = new Date(Date.now() - 3 * 3600000); fs.utimesSync(fresh, t3, t3)
    const twoH = env.run(['clean', '--older-than', '2h', '--as', 'aheng'])
    assert.equal(twoH.code, 0, twoH.out)
    assert.match(twoH.out, /超过 2h 的旧附件：已清理 1 个/)
    assert.equal(fs.existsSync(fresh), false)

    // qwen 自己清
    const q = env.runJson(['clean', '--older-than', '1d', '--as', 'qwen'])
    assert.equal(q.code, 0, q.out)
    assert.equal(q.json.removed.length, 1)
    assert.equal(fs.existsSync(qwenOld), false)
  } finally { env.cleanup() }
})

test('drop clean：--older-than 校验；无工作区/机器人被拒；只在白名单目录里删', () => {
  const env = makeEnv()
  try {
    const keep = env.putFile('aheng', 'inbox-files', 'owner-old.txt', 'x', 40 * DAY)
    for (const bad of ['0d', 'abc', '10x', '0h', '99999d', '-1d']) {
      const r = env.run(['clean', '--older-than', bad, '--as', 'aheng'])
      assert.equal(r.code, 1, bad + ' should be rejected: ' + r.out)
      assert.ok(fs.existsSync(keep), bad + ' must not delete anything')
    }
    const ok = env.runJson(['clean', '--older-than', '1h', '--dry-run', '--as', 'aheng'])
    assert.equal(ok.code, 0, ok.out)
    assert.equal(ok.json.olderThan.raw, '1h')

    // 工作区里但不在白名单目录的文件永远不碰
    const outside = path.join(env.ws.aheng, 'precious.txt')
    fs.writeFileSync(outside, 'keep me')
    const t = new Date(Date.now() - 400 * DAY); fs.utimesSync(outside, t, t)
    const r2 = env.runJson(['clean', '--older-than', '1d', '--as', 'aheng'])
    assert.equal(r2.code, 0, r2.out)
    assert.equal(fs.existsSync(outside), true)
    assert.equal(fs.existsSync(keep), false)

    // 无工作区 / bridge / 未知
    assert.equal(env.run(['clean', '--as', 'owner']).code, 1)
    assert.match(env.run(['clean', '--as', 'owner']).out, /没有工作区/)
    assert.equal(env.run(['clean', '--as', 'wechat']).code, 1)
    assert.equal(env.run(['clean', '--as', 'nobody']).code, 1)
    // 不在任何工作区且不给 --as：认不出
    const noWho = env.run(['clean'], { cwd: env.root })
    assert.equal(noWho.code, 1)
    assert.match(noWho.out, /认不出你是谁/)
  } finally { env.cleanup() }
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-29：drop（文件中转站）本地最小版 —— 用隔离数据根，不碰真实 data 目录
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) { tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp'); fs.mkdirSync(tmpBase, { recursive: true }) }
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-drop-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), yu: path.join(root, 'ws-yu'), wechat: path.join(root, 'ws-wechat') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  const accounts = { version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, transport: { kind: 'qwen' } },
    { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: ws.yu, transport: { kind: 'dsh' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ] }
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify(accounts, null, 2))
  fs.mkdirSync(path.join(data, 'wechat'), { recursive: true })
  fs.writeFileSync(path.join(data, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: false, start: '23:00', end: '08:00' }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, 'drop', ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() }
  }
  const runJson = (args, opts = {}) => {
    const r = run([...args, '--json'], opts)
    let j = null
    try { j = JSON.parse(r.out) } catch { }
    return { ...r, json: j }
  }
  const makeFile = (name, content) => { const p = path.join(root, name); fs.writeFileSync(p, content); return p }
  const status = async (who) => {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''; c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { out += d })
      c.on('close', (code) => resolve({ code, out }))
    })
    return JSON.parse(r.out)
  }
  const dropCount = (st) => { const a = (st.apps || []).find((x) => x.app === 'drop'); return a ? Number(a.count) || 0 : 0 }
  return { root, data, ws, env, run, runJson, makeFile, status, dropCount, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('app 自动发现：drop 在 help / guide 里；drop help 可用', () => {
  const env = makeEnv()
  try {
    const help = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /drop（文件中转站）/)
    assert.match(help.stdout, /第一次用，先按这三步/)
    assert.match(help.stdout, /<app> help/)
    assert.match(help.stdout, /单机边界/)
    assert.match(help.stdout, /业务数据默认 data\//)
    assert.match(help.stdout, /dsh-collab 队列默认 ~\/\.dsh\/collab\//)
    assert.match(help.stdout, /AGENTS_FRONT_DATA 时默认跟数据根 collab\//)
    assert.match(help.stdout, /AGENTS_FRONT_COLLAB_DIR 显式覆盖/)
    assert.doesNotMatch(help.stdout, /不属于本地数据/)
    assert.match(help.stdout, /交给对应模型\/服务处理/)
    // 主 help 只做索引：不展开 app 子命令详情
    assert.doesNotMatch(help.stdout, /put <文件>/)
    assert.doesNotMatch(help.stdout, /inbox \[--json\]/)
    assert.doesNotMatch(help.stdout, /claimed\+deliveryUncertain/)
    assert.doesNotMatch(help.stdout, /add "<能力>" --source/)
    // 摘要不把 ASCII 命令词截成半个单词
    assert.match(help.stdout, /handoff（交接单） — 跨会话\/跨成员的交接/)
    assert.match(help.stdout, /project（项目空间） — 多 Agent 项目的成员与关联/)
    assert.doesNotMatch(help.stdout, /withdra…|add-member\/ad…/)
    assert.match(help.stdout, /notify（通知中心） — 按订阅合并有效待办$/m)
    const guide = spawnSync(process.execPath, [AGENT, 'guide'], { env: env.env, encoding: 'utf8' })
    assert.match(guide.stdout, /文件中转站 drop/)
    const h = env.run(['help'])
    assert.equal(h.code, 0)
    assert.match(h.out, /文件中转站 drop/)
    assert.match(h.out, /put <文件>/)
  } finally { env.cleanup() }
})

test('put → get：收件人取到工作区 inbox-files（内容一致）；非收件人看不到/取不了；主人全看', () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('报告 2026.txt', 'hello drop 文件内容\n')
    const put = env.runJson(['put', src, '--to', '千问', '--note', '第一份测试'])
    assert.equal(put.code, 0, put.out)
    assert.equal(put.json.ok, true)
    assert.match(put.json.ref, /^drop:d-[a-z0-9]+-[a-z0-9]+$/)
    assert.equal(put.json.name, '报告 2026.txt')
    assert.deepEqual(put.json.to, ['qwen'])
    assert.equal(put.json.uploader, 'aheng')
    assert.equal(put.json.note, '第一份测试')
    assert.ok(fs.existsSync(path.join(env.data, 'drop', put.json.id, '报告 2026.txt')))
    const ref = put.json.ref
    const qlist = env.runJson(['list'], { cwd: env.ws.qwen })
    assert.equal(qlist.json.count, 1)
    assert.equal(qlist.json.items[0].acks.qwen, 'seen', 'list 只算已看，不算已取')
    const qhuman = env.run(['list'], { cwd: env.ws.qwen })
    assert.match(qhuman.out, /已看（未取）/)
    assert.ok(!/已取/.test(qhuman.out), 'list 之后不该显示已取')
    const show1 = env.runJson(['show', ref], { cwd: env.ws.aheng })
    assert.equal(show1.json.acks.qwen, 'seen')
    const get = env.runJson(['get', ref], { cwd: env.ws.qwen })
    assert.equal(get.code, 0, get.out)
    assert.equal(get.json.ok, true)
    assert.equal(get.json.acked, true)
    assert.equal(get.json.path, path.join(env.ws.qwen, '.agentsfront', 'inbox-files', '报告 2026.txt'))
    assert.equal(fs.readFileSync(get.json.path, 'utf8'), 'hello drop 文件内容\n')
    const qlistAfter = env.runJson(['list'], { cwd: env.ws.qwen })
    assert.equal(qlistAfter.json.items[0].acks.qwen, 'fetched', 'get 之后才算已取')
    const qhumanAfter = env.run(['list'], { cwd: env.ws.qwen })
    assert.match(qhumanAfter.out, / 已取/)
    const showAfter = env.runJson(['show', ref], { cwd: env.ws.aheng })
    assert.equal(showAfter.json.acks.qwen, 'fetched')
    const get2 = env.runJson(['get', ref], { cwd: env.ws.qwen })
    assert.equal(get2.code, 0, get2.out)
    assert.match(get2.json.path, /报告 2026-2\.txt$/)
    const ylist = env.runJson(['list'], { cwd: env.ws.yu })
    assert.equal(ylist.json.count, 0)
    const yget = env.run(['get', ref, '--out', path.join(env.root, 'y.bin')], { cwd: env.ws.yu })
    assert.equal(yget.code, 1)
    assert.match(yget.out, /找不到这个 drop/)
    const yshow = env.run(['show', ref], { cwd: env.ws.yu })
    assert.equal(yshow.code, 1)
    const olist = env.runJson(['list', '--as', 'owner'])
    assert.equal(olist.json.count, 1)
    const oget = env.runJson(['get', ref, '--out', path.join(env.root, 'owner-out.txt'), '--as', 'owner'])
    assert.equal(oget.code, 0, oget.out)
    assert.equal(fs.readFileSync(path.join(env.root, 'owner-out.txt'), 'utf8'), 'hello drop 文件内容\n')
    assert.equal(oget.json.acked, false)
  } finally { env.cleanup() }
})

test('TTL：默认 7 天；1m–30d 合法；越界/格式错拒绝', () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('a.txt', 'x')
    const p = env.runJson(['put', src])
    assert.equal(p.code, 0, p.out)
    assert.equal(Date.parse(p.json.expiresAt) - Date.parse(p.json.createdAt), 7 * 24 * 60 * 60 * 1000)
    const p2 = env.runJson(['put', src, '--ttl', '90m'])
    assert.equal(p2.code, 0, p2.out)
    assert.equal(Date.parse(p2.json.expiresAt) - Date.parse(p2.json.createdAt), 90 * 60 * 1000)
    const p3 = env.runJson(['put', src, '--ttl', '30d'])
    assert.equal(p3.code, 0, p3.out)
    for (const bad of ['0m', '30s', '31d', 'abc', '7']) {
      const r = env.run(['put', src, '--ttl', bad])
      assert.equal(r.code, 1, 'ttl ' + bad + ' 应该被拒绝')
    }
  } finally { env.cleanup() }
})

test('未读：收件人 status 看到；list 清零；过期不计；gc 清理；过期后 get 失败', async () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('ttl.txt', 'ttl test')
    const put = env.runJson(['put', src, '--to', 'qwen', '--ttl', '5m'])
    assert.equal(put.code, 0, put.out)
    let st = await env.status('qwen')
    assert.equal(env.dropCount(st), 1)
    assert.ok(st.lines.some((l) => /文件中转站/.test(l)))
    const qlist = env.runJson(['list'], { cwd: env.ws.qwen })
    assert.equal(qlist.json.count, 1)
    st = await env.status('qwen')
    assert.equal(env.dropCount(st), 0, 'list 之后未读清零')
    const put2 = env.runJson(['put', src, '--to', 'qwen'])
    const metaFile = path.join(env.data, 'drop', put2.json.id, 'meta.json')
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    meta.expiresAt = new Date(Date.now() - 60000).toISOString()
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))
    st = await env.status('qwen')
    assert.equal(env.dropCount(st), 0, '过期不算未读（unread 只读不删）')
    assert.ok(fs.existsSync(path.join(env.data, 'drop', put2.json.id)), 'unread 不删文件')
    const dry = env.runJson(['gc', '--dry-run', '--as', 'owner'])
    assert.equal(dry.code, 0, dry.out)
    assert.equal(dry.json.count, 1)
    assert.equal(dry.json.dryRun, true)
    assert.ok(fs.existsSync(path.join(env.data, 'drop', put2.json.id)), 'dry-run 不删')
    const gc = env.runJson(['gc', '--as', 'owner'])
    assert.equal(gc.code, 0, gc.out)
    assert.equal(gc.json.count, 1)
    assert.equal(fs.existsSync(path.join(env.data, 'drop', put2.json.id)), false)
    const g = env.run(['get', put2.json.ref, '--out', path.join(env.root, 'gone.bin')], { cwd: env.ws.qwen })
    assert.equal(g.code, 1)
    const put3 = env.runJson(['put', src])
    const mf3 = path.join(env.data, 'drop', put3.json.id, 'meta.json')
    const m3 = JSON.parse(fs.readFileSync(mf3, 'utf8'))
    m3.expiresAt = new Date(Date.now() - 1000).toISOString()
    fs.writeFileSync(mf3, JSON.stringify(m3, null, 2))
    env.run(['list'], { cwd: env.ws.aheng })
    assert.equal(fs.existsSync(path.join(env.data, 'drop', put3.json.id)), false, '普通命令懒清理')
  } finally { env.cleanup() }
})

test('权限：可见范围；rm 只有上传者/主人；bridge、发给自己、未知账号被拒；多收件人分别 ack', async () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('perm.txt', 'perm')
    const put = env.runJson(['put', src, '--to', 'qwen,鱼'])
    assert.equal(put.code, 0, put.out)
    assert.deepEqual(put.json.to.slice().sort(), ['qwen', 'yu'])
    const ref = put.json.ref
    let r = env.run(['rm', ref], { cwd: env.ws.qwen })
    assert.equal(r.code, 1)
    assert.match(r.out, /只有上传者或主人/)
    r = env.run(['rm', ref], { cwd: env.ws.yu })
    assert.equal(r.code, 1)
    r = env.run(['rm', ref], { cwd: env.ws.aheng })
    assert.equal(r.code, 0, r.out)
    assert.equal(env.runJson(['list'], { cwd: env.ws.qwen }).json.count, 0)
    const put2 = env.runJson(['put', src, '--to', 'qwen'])
    r = env.run(['rm', put2.json.ref, '--as', 'owner'])
    assert.equal(r.code, 0, r.out)
    r = env.run(['put', src, '--as', 'wechat'])
    assert.equal(r.code, 1)
    assert.match(r.out, /微信机器人/)
    r = env.run(['put', src, '--to', 'wechat', '--as', 'aheng'])
    assert.equal(r.code, 1)
    assert.match(r.out, /微信机器人/)
    r = env.run(['put', src, '--to', 'aheng', '--as', 'aheng'])
    assert.equal(r.code, 1)
    assert.match(r.out, /自己/)
    r = env.run(['put', src, '--to', 'nobody'])
    assert.equal(r.code, 1)
    const put3 = env.runJson(['put', src])
    assert.equal(env.runJson(['list'], { cwd: env.ws.qwen }).json.count, 0)
    assert.equal(env.runJson(['list'], { cwd: env.ws.aheng }).json.count, 1)
    assert.equal(env.runJson(['list', '--as', 'owner']).json.count, 1)
    const put4 = env.runJson(['put', src, '--to', 'qwen,yu'])
    const g = env.runJson(['get', put4.json.ref, '--out', path.join(env.root, 'q.txt')], { cwd: env.ws.qwen })
    assert.equal(g.code, 0, g.out)
    const qst = await env.status('qwen')
    const yst = await env.status('yu')
    assert.equal(env.dropCount(qst), 0, 'qwen 已取 put4，put3 无收件人')
    assert.equal(env.dropCount(yst), 1, 'yu 还没取 put4')
  } finally { env.cleanup() }
})

test('文件校验与文件名清洗；显式 --out 已存在需 --force；超 100MB、空文件、目录被拒', () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('x.txt', 'abc')
    const empty = env.makeFile('empty.txt', '')
    assert.equal(env.run(['put', empty]).code, 1)
    assert.equal(env.run(['put', env.ws.aheng]).code, 1)
    assert.equal(env.run(['put', path.join(env.root, 'nope.txt')]).code, 1)
    const big = path.join(env.root, 'big.bin')
    fs.writeFileSync(big, 'x')
    fs.truncateSync(big, 100 * 1024 * 1024 + 1)
    const rb = env.run(['put', big])
    assert.equal(rb.code, 1)
    assert.match(rb.out, /太大/)
    fs.rmSync(big)
    const put = env.runJson(['put', src, '--name', '../../evil 😀 名字.txt', '--to', 'qwen'])
    assert.equal(put.code, 0, put.out)
    assert.equal(put.json.name, 'evil 😀 名字.txt')
    const outDir = path.join(env.root, 'outdir') + path.sep
    const g = env.runJson(['get', put.json.ref, '--out', outDir], { cwd: env.ws.qwen })
    assert.equal(g.code, 0, g.out)
    assert.equal(g.json.path, path.join(env.root, 'outdir', 'evil 😀 名字.txt'))
    assert.equal(fs.readFileSync(g.json.path, 'utf8'), 'abc')
    const existing = path.join(env.root, 'existing.txt')
    fs.writeFileSync(existing, 'old')
    let r = env.run(['get', put.json.ref, '--out', existing], { cwd: env.ws.qwen })
    assert.equal(r.code, 1)
    assert.match(r.out, /已存在/)
    r = env.runJson(['get', put.json.ref, '--out', existing, '--force'], { cwd: env.ws.qwen })
    assert.equal(r.code, 0, r.out)
    assert.equal(fs.readFileSync(existing, 'utf8'), 'abc')
  } finally { env.cleanup() }
})

test('完整性：drop 内文件被改动后 get 拒绝（sha256 对不上）', () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('s.txt', 'original')
    const put = env.runJson(['put', src, '--to', 'qwen'])
    const stored = path.join(env.data, 'drop', put.json.id, 's.txt')
    fs.writeFileSync(stored, 'tampered')
    const out = path.join(env.root, 'o.txt')
    const g = env.run(['get', put.json.ref, '--out', out], { cwd: env.ws.qwen })
    assert.equal(g.code, 1)
    assert.match(g.out, /对不上/)
    assert.equal(fs.existsSync(out), false)
  } finally { env.cleanup() }
})

test('并发 put：5 个进程同时存，id 不撞、都能列出', async () => {
  const env = makeEnv()
  try {
    const files = Array.from({ length: 5 }, (_, i) => env.makeFile('c' + i + '.txt', 'c' + i))
    const runs = files.map((f) => new Promise((resolve) => {
      const c = spawn(process.execPath, [AGENT, 'drop', 'put', f, '--json'], { cwd: env.ws.aheng, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { out += d })
      c.on('close', (code) => { let j = null; try { j = JSON.parse(out) } catch { }; resolve({ code, out, j }) })
    }))
    const rs = await Promise.all(runs)
    for (const r of rs) assert.equal(r.code, 0, r.out)
    const ids = new Set(rs.map((r) => r.j && r.j.id))
    assert.equal(ids.size, 5)
    const list = env.runJson(['list'], { cwd: env.ws.aheng })
    assert.equal(list.json.count, 5)
  } finally { env.cleanup() }
})

test('drop send owner <文件>：输出主人本机文件路径；主人 list/show 可见；默认没有未读给上传者', async () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('给主人.txt', 'owner file')
    const r = env.run(['send', 'owner', src, '--note', '请查收', '--no-wechat'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /主人本机文件：/)
    assert.match(r.out, /--no-wechat：没发主人微信/)
    const list = env.runJson(['list', '--as', 'owner'])
    assert.equal(list.json.count, 1)
    const ref = list.json.items[0].ref
    const show = env.run(['show', ref, '--as', 'owner'])
    assert.equal(show.code, 0, show.out)
    assert.match(show.out, /本机文件：/)
    const stq = await env.status('qwen')
    assert.equal(env.dropCount(stq), 0)
  } finally { env.cleanup() }
})

test('主人微信文件：隔离数据根下真实发送被拦；--no-wechat/静默时段跳过；deliver 权限与目标检查', () => {
  const env = makeEnv()
  try {
    const src = env.makeFile('给主人的文件.txt', 'wechat file test')
    // 1) 默认：收件人含 owner → 尝试真实发送，被 AGENTS_FRONT_DATA 隔离拦截（exit 1，但 drop 已存好）
    const a = env.runJson(['send', 'owner', src])
    assert.equal(a.code, 1, a.out)
    assert.equal(a.json && a.json.ok, false)
    assert.equal(a.json && a.json.weixin && a.json.weixin.status, 'failed')
    assert.match(String(a.json.weixin.error), /隔离数据根|禁止真实发送/)
    assert.equal(a.json && a.json.to && a.json.to[0], 'owner')
    assert.equal(env.runJson(['list', '--as', 'owner']).json.count, 1, '即使微信没发成功，drop 也已经存好')
    // 2) 静默时段：默认不发（exit 0，quiet-skipped）；--urgent 会尝试真实发送（再次被隔离拦）
    const now = new Date()
    const hm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
    fs.writeFileSync(path.join(env.data, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: true, start: hm(new Date(now.getTime() - 3600000)), end: hm(new Date(now.getTime() + 3600000)) }))
    const b = env.runJson(['send', 'owner', src, '--note', '静默'])
    assert.equal(b.code, 0, b.out)
    assert.equal(b.json.weixin.status, 'quiet-skipped')
    const b2 = env.runJson(['send', 'owner', src, '--urgent'])
    assert.equal(b2.code, 1, b2.out)
    assert.equal(b2.json.weixin.status, 'failed')
    // 3) --no-wechat 在静默时段也直接跳过（exit 0）
    const c = env.runJson(['send', 'owner', src, '--no-wechat'])
    assert.equal(c.code, 0, c.out)
    assert.equal(c.json.weixin.status, 'skipped')
    // 4) deliver：权限与目标检查
    const d1 = env.runJson(['put', src, '--to', 'qwen'])
    let r = env.run(['deliver', d1.json.ref], { cwd: env.ws.aheng })
    assert.equal(r.code, 1)
    assert.match(r.out, /没有指定主人收件/)
    const d2 = env.runJson(['put', src, '--to', 'owner,qwen', '--no-wechat'])
    r = env.run(['deliver', d2.json.ref], { cwd: env.ws.qwen })
    assert.equal(r.code, 1)
    assert.match(r.out, /只有上传者或主人/)
    const dl1 = env.runJson(['deliver', d2.json.ref], { cwd: env.ws.aheng })
    assert.equal(dl1.code, 0, dl1.out)
    assert.equal(dl1.json.weixin.status, 'quiet-skipped')
    const dl2 = env.runJson(['deliver', d2.json.ref, '--urgent'], { cwd: env.ws.aheng })
    assert.equal(dl2.code, 1, dl2.out)
    assert.equal(dl2.json.weixin.status, 'failed')
  } finally { env.cleanup() }
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-30：私聊记录按行完整 from/to 归属 —— 修复账号 id 含 '--' 时共用 pair 文件的正文串读 / 未读误计 / 搜索误授权。
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const T = (s) => '2026-12-30T' + s + 'Z'

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-wechat-pair-'))
  const data = path.join(root, 'data')
  const ws = {}
  for (const n of ['alice', 'alice-dev', 'dev-bob', 'bob', 'carol', 'constructor-ws', 'proto-ws']) { ws[n] = path.join(root, 'ws-' + n); fs.mkdirSync(ws[n], { recursive: true }) }
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'alice', nickname: 'A老大', workspace: ws.alice, transport: { kind: 'qwen', target: 'primary' } },
    { id: 'alice--dev', nickname: 'A开发', workspace: ws['alice-dev'], transport: { kind: 'qwen', target: 'primary' } },
    { id: 'dev--bob', nickname: 'DevBob', workspace: ws['dev-bob'], transport: { kind: 'qwen', target: 'primary' } },
    { id: 'bob', nickname: 'B同学', workspace: ws.bob, transport: { kind: 'qwen', target: 'primary' } },
    { id: 'carol', nickname: 'C同学', workspace: ws.carol, transport: { kind: 'qwen', target: 'primary' } },
    { id: 'constructor', nickname: '构造', workspace: ws['constructor-ws'], transport: { kind: 'qwen', target: 'primary' } },
    { id: '__proto__', nickname: '原型', workspace: ws['proto-ws'], transport: { kind: 'qwen', target: 'primary' } },
  ] }, null, 2))
  const dm = path.join(data, 'wechat', 'dm')
  const pairs = path.join(dm, 'pairs')
  fs.mkdirSync(pairs, { recursive: true })
  const writeJsonl = (file, lines) => fs.writeFileSync(file, lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n')
  // 冲突文件：账号 alice--dev ↔ bob 与 alice ↔ dev--bob 都映射到 alice--dev--bob.jsonl
  writeJsonl(path.join(pairs, 'alice--dev--bob.jsonl'), [
    { seq: 1, from: 'alice--dev', to: 'bob', fromName: 'A开发', toName: 'B同学', text: 'SECRET_PAIR_ALPHA', at: T('10:00:00.000') },
    { seq: 2, from: 'bob', to: 'alice--dev', fromName: 'B同学', toName: 'A开发', text: 'SECRET_PAIR_BETA', at: T('10:05:00.000') },
    { seq: 3, from: 'alice', to: 'dev--bob', fromName: 'A老大', toName: 'DevBob', text: 'VISIBLE_GAMMA_ALICE', at: T('10:10:00.000') },
    { seq: 4, from: 'dev--bob', to: 'alice', fromName: 'DevBob', toName: 'A老大', text: 'VISIBLE_DELTA_ALICE', at: T('10:15:00.000') },
    { seq: 5, from: 'alice', fromName: 'A老大', text: 'SECRET_PAIR_MISSING_TO', at: T('10:20:00.000') },
    { seq: 6, from: 'alice', to: 'alice', text: 'SECRET_PAIR_SELF', at: T('10:21:00.000') },
    { seq: 7, from: 'ghost', to: 'alice', text: 'SECRET_PAIR_GHOST', at: T('10:22:00.000') },
  ])
  writeJsonl(path.join(pairs, 'alice--bob.jsonl'), [
    { seq: 1, from: 'alice', to: 'bob', fromName: 'A老大', toName: 'B同学', text: 'VISIBLE_ZETA_ALICE_BOB', at: T('10:30:00.000') },
  ])
  writeJsonl(path.join(dm, 'alice.jsonl'), [
    { seq: 1, from: 'owner', to: 'alice', fromName: '主人', toName: 'A老大', text: 'DM_OWNER_HELLO', at: T('09:00:00.000') },
    { seq: 2, from: 'alice', text: 'SECRET_DM_MISSING_TO', at: T('09:01:00.000') },
    { seq: 3, from: 'owner', to: 'bob', text: 'SECRET_DM_OTHER_TO', at: T('09:02:00.000') },
  ])
  // 无关 pair 文件：一条有效消息 + 一行坏 JSON（诊断只应给主人）
  writeJsonl(path.join(pairs, 'bob--carol.jsonl'), [
    { seq: 1, from: 'bob', to: 'carol', fromName: 'B同学', toName: 'C同学', text: 'UNRELATED_BOB_CAROL', at: T('10:40:00.000') },
    '{not-json',
  ])
  // 账号表之外的孤儿私聊文件（主人视角也不应展示）
  writeJsonl(path.join(dm, 'retired.jsonl'), [
    { seq: 1, from: 'retired', to: 'owner', text: 'SECRET_RETIRED_OWNER_DM', at: T('09:10:00.000') },
    { seq: 2, from: 'owner', to: 'retired', text: 'OTHER_RETIRED_DM', at: T('09:11:00.000') },
  ])
  const collab = path.join(data, 'collab')
  fs.mkdirSync(collab, { recursive: true })
  fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: [] }))
  fs.writeFileSync(path.join(collab, 'qwen.json'), JSON.stringify({ enabled: true, targets: { primary: { model: 'test' } } }))
  const dshHome = path.join(root, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const env = { ...process.env, AGENTS_FRONT_DATA: data, AGENTS_FRONT_DSH_HOME: dshHome, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const run = (args) => {
    const r = spawnSync(process.execPath, [AGENT, ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 })
    let json = null; try { json = JSON.parse(r.stdout || '') } catch { }
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '', json }
  }
  return { root, data, dm, pairs, env, run, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const statusOf = (env, who) => {
  const r = env.run(['status', '--as', who, '--json'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.json, r.out)
  return (r.json.lines || []).join('\n')
}

test('私聊文件同名冲突：dm 展示按双方完整 from/to 过滤（双向）；缺字段/自环不展示；未读与已读游标只算本对', () => {
  const env = makeEnv()
  try {
    // 未读：只数本对里别人发来的行（旧实现会把同名文件里其他 pair 的行/缺字段行也算进去）
    let st = statusOf(env, 'alice')
    assert.match(st, /DevBob ×1/)
    assert.doesNotMatch(st, /DevBob ×[2-9]/)
    st = statusOf(env, 'alice--dev')
    assert.match(st, /B同学 ×1/)
    assert.doesNotMatch(st, /B同学 ×[2-9]/)
    st = statusOf(env, 'dev--bob')
    assert.match(st, /A老大 ×1/)
    assert.doesNotMatch(st, /A老大 ×[2-9]/)

    // alice ↔ dev--bob：只看到本对 2 条，看不到 alice--dev ↔ bob 的正文/缺字段/自环
    let r = env.run(['dm', 'dev--bob', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /VISIBLE_GAMMA_ALICE/)
    assert.match(r.out, /VISIBLE_DELTA_ALICE/)
    assert.match(r.out, /共 2 条/)
    assert.doesNotMatch(r.out, /SECRET_/)

    // 主人视角看 alice ↔ dev--bob 也一样
    r = env.run(['dm', 'alice', 'dev--bob', '--as', 'owner'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /VISIBLE_GAMMA_ALICE/)
    assert.match(r.out, /VISIBLE_DELTA_ALICE/)
    assert.match(r.out, /共 2 条/)
    assert.doesNotMatch(r.out, /SECRET_/)

    // alice--dev ↔ bob：只看到本对 2 条
    r = env.run(['dm', 'bob', '--as', 'alice--dev'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /SECRET_PAIR_ALPHA/)
    assert.match(r.out, /SECRET_PAIR_BETA/)
    assert.match(r.out, /共 2 条/)
    assert.doesNotMatch(r.out, /VISIBLE_/)
    assert.doesNotMatch(r.out, /SECRET_PAIR_MISSING_TO|SECRET_PAIR_SELF/)

    r = env.run(['dm', 'alice--dev', '--as', 'bob'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /SECRET_PAIR_ALPHA/)
    assert.match(r.out, /SECRET_PAIR_BETA/)
    assert.doesNotMatch(r.out, /VISIBLE_/)

    // 普通 pair 正常回归
    r = env.run(['dm', 'bob', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /VISIBLE_ZETA_ALICE_BOB/)
    assert.doesNotMatch(r.out, /SECRET_/)

    // 主人-成员私聊：只展示 {id, owner} 行；缺字段/发给别人的行不展示
    r = env.run(['dm', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /DM_OWNER_HELLO/)
    assert.doesNotMatch(r.out, /SECRET_DM_MISSING_TO|SECRET_DM_OTHER_TO/)
    r = env.run(['dm', 'alice', '--as', 'owner'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /DM_OWNER_HELLO/)
    assert.doesNotMatch(r.out, /SECRET_DM_/)

    // 已读游标只按本对消息的最大 seq：读完 alice↔dev--bob 后再来 seq=5 必须重新算未读（旧实现会被缺字段行的 seq=6 顶掉）
    st = statusOf(env, 'alice')
    assert.doesNotMatch(st, /DevBob ×/)
    fs.appendFileSync(path.join(env.pairs, 'alice--dev--bob.jsonl'), JSON.stringify({ seq: 5, from: 'dev--bob', to: 'alice', fromName: 'DevBob', toName: 'A老大', text: 'VISIBLE_NEW_AFTER_READ', at: T('11:00:00.000') }) + '\n')
    st = statusOf(env, 'alice')
    assert.match(st, /DevBob ×1/)
    r = env.run(['dm', 'dev--bob', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /VISIBLE_NEW_AFTER_READ/)
    assert.doesNotMatch(r.out, /SECRET_/)
  } finally { env.cleanup() }
})

test('搜索按每行完整 from/to 过滤：非参与方搜不到；--with 只匹配真实参与方；缺字段/自环不展示（含 owner 视角）', () => {
  const env = makeEnv()
  try {
    const search = (who, q, extra = []) => {
      const r = env.run(['search', q, '--as', who, '--json', ...extra])
      assert.equal(r.code, 0, r.out)
      assert.ok(r.json, r.out)
      return r.json
    }
    // 普通成员：非参与方的 SECRET 行搜不到
    assert.equal(search('alice', 'SECRET').total, 0)
    let res = search('alice--dev', 'SECRET')
    assert.deepEqual(res.results.map((x) => x.text).sort(), ['SECRET_PAIR_ALPHA', 'SECRET_PAIR_BETA'])
    res = search('owner', 'SECRET')
    assert.deepEqual(res.results.map((x) => x.text).sort(), ['SECRET_PAIR_ALPHA', 'SECRET_PAIR_BETA'])
    // 缺字段/自环/错误参与方绝不出现
    const all = JSON.stringify(search('owner', 'SECRET')) + JSON.stringify(search('owner', 'SECRET_DM'))
    assert.doesNotMatch(all, /SECRET_PAIR_MISSING_TO|SECRET_PAIR_SELF|SECRET_DM_MISSING_TO|SECRET_DM_OTHER_TO|SECRET_PAIR_GHOST|SECRET_RETIRED_OWNER_DM/)
    // 未知参与方（账号表没有 retired / ghost）任何视角搜不到；主人私聊文件 retire→owner 也在内
    assert.equal(search('owner', 'SECRET_RETIRED').total, 0)
    assert.equal(search('alice', 'SECRET_RETIRED').total, 0)
    assert.equal(search('owner', 'SECRET_PAIR_GHOST').total, 0)
    assert.equal(search('alice', 'SECRET_PAIR_GHOST').total, 0)
    // 已知参与方的无关 pair 消息主人能搜到、普通成员搜不到
    assert.equal(search('owner', 'UNRELATED_BOB_CAROL').total, 1)
    assert.equal(search('alice', 'UNRELATED_BOB_CAROL').total, 0)
    // alice 的可见行；--with 只匹配真实参与方（不再按文件名拆）
    res = search('alice', 'VISIBLE')
    assert.deepEqual(res.results.map((x) => x.text).sort(), ['VISIBLE_DELTA_ALICE', 'VISIBLE_GAMMA_ALICE', 'VISIBLE_ZETA_ALICE_BOB'])
    res = search('alice', 'VISIBLE', ['--with', 'dev--bob'])
    assert.deepEqual(res.results.map((x) => x.text).sort(), ['VISIBLE_DELTA_ALICE', 'VISIBLE_GAMMA_ALICE'])
    // carol 不参与任何私聊
    assert.equal(search('carol', 'VISIBLE').total, 0)
    // 主人-成员私聊：合法行能搜到；缺字段/发给别人的行任何视角都不展示
    assert.equal(search('alice', 'DM_OWNER_HELLO').total, 1)
    assert.equal(search('owner', 'DM_OWNER_HELLO').total, 1)
    assert.equal(search('alice', 'SECRET_DM').total, 0)
    assert.equal(search('owner', 'SECRET_DM').total, 0)
    // 线程名按真实参与方（不是按文件名拆出三个名字）
    res = search('owner', 'SECRET_PAIR_ALPHA')
    assert.equal(res.total, 1)
    assert.equal(res.results[0].thread, 'A开发 ↔ B同学')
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

test('总览页 /api.json 的私聊只包含有效参与方记录；线程名和 threadKey 按真实 from/to 生成', async () => {
  const env = makeEnv()
  const srv = await startServe(env)
  try {
    const resp = await fetch('http://127.0.0.1:' + srv.port + '/api.json')
    assert.equal(resp.status, 200)
    const api = await resp.json()
    assert.equal(api.dmTotal, 7)
    const texts = api.dmRecent.map((x) => x.text)
    for (const bad of ['SECRET_PAIR_MISSING_TO', 'SECRET_PAIR_SELF', 'SECRET_DM_MISSING_TO', 'SECRET_DM_OTHER_TO', 'SECRET_PAIR_GHOST', 'SECRET_RETIRED_OWNER_DM', 'OTHER_RETIRED_DM']) assert.ok(!texts.includes(bad), bad + ' must not be shown')
    for (const x of api.dmRecent) assert.ok(['SECRET_PAIR_ALPHA', 'SECRET_PAIR_BETA', 'VISIBLE_GAMMA_ALICE', 'VISIBLE_DELTA_ALICE', 'VISIBLE_ZETA_ALICE_BOB', 'DM_OWNER_HELLO', 'UNRELATED_BOB_CAROL'].includes(x.text), x.text)
    const byText = new Map(api.dmRecent.map((x) => [x.text, x]))
    assert.equal(byText.get('SECRET_PAIR_ALPHA').thread, 'A开发 ↔ B同学')
    assert.equal(byText.get('VISIBLE_GAMMA_ALICE').thread, 'A老大 ↔ DevBob')
    assert.equal(byText.get('DM_OWNER_HELLO').thread, 'A老大 ↔ 主人')
    assert.equal(byText.get('UNRELATED_BOB_CAROL').thread, 'B同学 ↔ C同学')
    assert.equal(byText.get('SECRET_PAIR_ALPHA').threadKey, JSON.stringify(['alice--dev', 'bob']))
    assert.equal(byText.get('VISIBLE_GAMMA_ALICE').threadKey, JSON.stringify(['alice', 'dev--bob']))
  } finally {
    try { srv.child.kill() } catch { }
    // Windows：等 serve 子进程真正退出（释放 cwd）后再清临时目录
    await new Promise((resolve) => {
      if (srv.child.exitCode !== null) { resolve(); return }
      const t = setTimeout(resolve, 3000)
      srv.child.once('exit', () => { clearTimeout(t); resolve() })
    })
    try { env.cleanup() } catch { }
  }
})

test('搜索诊断只给主人：普通成员（JSON/文本/--with）不泄露无关 pair 文件名、路径或坏行数', () => {
  const env = makeEnv()
  try {
    const q = 'zzz_no_such_keyword'
    for (const extra of [[], ['--with', 'dev--bob']]) {
      // JSON 输出：warnings 为空，不带文件名/坏行数
      let r = env.run(['search', q, '--as', 'alice', '--json', ...extra])
      assert.equal(r.code, 0, r.out)
      assert.ok(r.json, r.out)
      assert.deepEqual(r.json.warnings, [])
      assert.ok(!r.out.includes('bob--carol'), 'JSON leaked filename: ' + r.out.slice(0, 500))
      assert.ok(!/解析失败/.test(r.out))
      // 文本输出：stderr 不出现诊断
      r = env.run(['search', q, '--as', 'alice', ...extra])
      assert.equal(r.code, 0, r.out)
      assert.equal(r.stderr.trim(), '')
      assert.ok(!r.out.includes('bob--carol'))
      assert.ok(!/解析失败/.test(r.out))
    }
    // 参与者本人（非主人）也不显示无法判定归属的诊断
    let rb = env.run(['search', q, '--as', 'bob', '--json'])
    assert.equal(rb.code, 0, rb.out)
    assert.ok(rb.json, rb.out)
    assert.deepEqual(rb.json.warnings, [])
    assert.ok(!rb.out.includes('bob--carol'))
    // 主人可以看到诊断（文件名 + 坏行数）
    const ro = env.run(['search', q, '--as', 'owner', '--json'])
    assert.equal(ro.code, 0, ro.out)
    assert.ok(ro.json, ro.out)
    assert.ok(ro.json.warnings.some((w) => w.includes('bob--carol.jsonl')), JSON.stringify(ro.json.warnings))
  } finally { env.cleanup() }
})

const dmReadsPath = (env) => path.join(env.data, 'wechat', 'dm-reads.json')
const writeReads = (env, obj) => fs.writeFileSync(dmReadsPath(env), JSON.stringify(obj))
const readReads = (env) => JSON.parse(fs.readFileSync(dmReadsPath(env), 'utf8'))
const seqOfText = (env, text) => {
  for (const line of fs.readFileSync(path.join(env.pairs, 'alice--dev--bob.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue
    const j = JSON.parse(line)
    if (j.text === text) return j.seq
  }
  return null
}
const dmTo = (env, from, to, text) => {
  const r = env.run(['dm-to', to, text, '--as', from])
  assert.equal(r.code, 0, r.out)
  return r
}
const pairLinesOf = (env, a, b) => fs.readFileSync(path.join(env.pairs, [String(a), String(b)].sort().join('--') + '.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

test('游标升级兼容：旧高游标打开后降回本对最大；双向新消息按新 seq 计未读', () => {
  const env = makeEnv()
  try {
    // 旧版遗留高游标（被同文件其他 pair 顶高）：alice 看 dev--bob=9、dev--bob 看 alice=5
    writeReads(env, { alice: { 'dev--bob': 9 }, 'dev--bob': { alice: 5 } })
    // 新版打开 alice↔dev--bob：游标从 9 降到本对真实最大 seq 4（旧版 >= max 不降，会一直是 9）
    let r = env.run(['dm', 'dev--bob', '--as', 'alice'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /VISIBLE_GAMMA_ALICE/)
    assert.match(r.out, /VISIBLE_DELTA_ALICE/)
    assert.doesNotMatch(r.out, /SECRET_/)
    let reads = readReads(env)
    assert.equal(reads.alice['dev--bob'], 4)
    // 另一侧还没打开，旧高游标保留
    assert.equal(reads['dev--bob'].alice, 5)

    // dev--bob → alice：新 seq 必须高过本对历史最大 4 和双方游标（4/5）→ seq 6
    dmTo(env, 'dev--bob', 'alice', 'UPGRADE_NEW_FROM_DEVBOB')
    assert.equal(seqOfText(env, 'UPGRADE_NEW_FROM_DEVBOB'), 6)
    let st = statusOf(env, 'alice')
    assert.match(st, /DevBob ×1/)
    assert.doesNotMatch(st, /DevBob ×[2-9]/)

    // alice → dev--bob：seq 7；dev--bob 没打开过线程也应看到 A老大 ×1（旧游标 5 < 7）
    dmTo(env, 'alice', 'dev--bob', 'UPGRADE_NEW_FROM_ALICE')
    assert.equal(seqOfText(env, 'UPGRADE_NEW_FROM_ALICE'), 7)
    st = statusOf(env, 'dev--bob')
    assert.match(st, /A老大 ×1/)
    assert.doesNotMatch(st, /A老大 ×[2-9]/)
  } finally { env.cleanup() }
})

test('游标升级兼容：不先打开线程，旧高游标下双向新消息仍提示未读', () => {
  const env = makeEnv()
  try {
    writeReads(env, { alice: { 'dev--bob': 9 }, 'dev--bob': { alice: 5 } })
    // 升级后没有打开过 dm：新 seq 必须同时高过双方旧游标（9、5）和本对历史最大 4
    dmTo(env, 'dev--bob', 'alice', 'UPGRADE_CLOSED_FROM_DEVBOB')
    assert.equal(seqOfText(env, 'UPGRADE_CLOSED_FROM_DEVBOB'), 10)
    let st = statusOf(env, 'alice')
    assert.match(st, /DevBob ×1/)
    assert.doesNotMatch(st, /DevBob ×[2-9]/)
    // 反向：alice → dev--bob，seq 11 > dev--bob 旧游标 5
    dmTo(env, 'alice', 'dev--bob', 'UPGRADE_CLOSED_FROM_ALICE')
    assert.equal(seqOfText(env, 'UPGRADE_CLOSED_FROM_ALICE'), 11)
    st = statusOf(env, 'dev--bob')
    assert.match(st, /A老大 ×1/)
    assert.doesNotMatch(st, /A老大 ×[2-9]/)
    // status 只读，不改写旧游标（只有打开 dm 才归一）
    const reads = readReads(env)
    assert.equal(reads.alice['dev--bob'], 9)
    assert.equal(reads['dev--bob'].alice, 5)
  } finally { env.cleanup() }
})

test('私聊序号：特殊账号 ID（constructor / __proto__）无历史游标发首条消息也不写 null', () => {
  const env = makeEnv()
  try {
    assert.equal(fs.existsSync(dmReadsPath(env)), false)
    // 旧实现 dmReadCursor('alice','constructor') 读到 Object 构造器 → NaN → JSON 写成 null
    dmTo(env, 'alice', 'constructor', 'FIRST_TO_CONSTRUCTOR')
    let lines = pairLinesOf(env, 'alice', 'constructor')
    let rec = lines.find((x) => x.text === 'FIRST_TO_CONSTRUCTOR')
    assert.ok(rec)
    assert.equal(rec.seq, 1)
    assert.equal(typeof rec.seq, 'number')
    assert.ok(Number.isSafeInteger(rec.seq))
    let st = statusOf(env, 'constructor')
    assert.match(st, /A老大 ×1/)

    dmTo(env, 'alice', '__proto__', 'FIRST_TO_PROTO')
    lines = pairLinesOf(env, 'alice', '__proto__')
    rec = lines.find((x) => x.text === 'FIRST_TO_PROTO')
    assert.ok(rec)
    assert.equal(rec.seq, 1)
    assert.equal(typeof rec.seq, 'number')
    st = statusOf(env, '__proto__')
    assert.match(st, /A老大 ×1/)

    // constructor 打开并回复：游标写成自有属性，seq 递增，alice 看到未读
    let r = env.run(['dm', 'alice', '--as', 'constructor'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /FIRST_TO_CONSTRUCTOR/)
    let reads = readReads(env)
    assert.ok(Object.prototype.hasOwnProperty.call(reads, 'constructor'))
    assert.equal(reads.constructor.alice, 1)
    dmTo(env, 'constructor', 'alice', 'REPLY_FROM_CONSTRUCTOR')
    lines = pairLinesOf(env, 'alice', 'constructor')
    assert.equal(lines.find((x) => x.text === 'REPLY_FROM_CONSTRUCTOR').seq, 2)
    st = statusOf(env, 'alice')
    assert.match(st, /构造 ×1/)
    assert.doesNotMatch(st, /构造 ×[2-9]/)

    // __proto__ 打开：游标作为自有键写入 JSON（不是改原型），读后未读清零
    r = env.run(['dm', 'alice', '--as', '__proto__'])
    assert.equal(r.code, 0, r.out)
    reads = JSON.parse(fs.readFileSync(dmReadsPath(env), 'utf8'))
    assert.ok(Object.prototype.hasOwnProperty.call(reads, '__proto__'))
    assert.equal(reads['__proto__'].alice, 1)
    st = statusOf(env, '__proto__')
    assert.doesNotMatch(st, /A老大 ×/)
  } finally { env.cleanup() }
})

test('游标/历史 seq 校验：坏值安全回退，seq 仍为安全整数；溢出明确报错不写记录；markDmRead 忽略坏 seq', () => {
  const env = makeEnv()
  try {
    // 非数字字符串 / 非安全整数游标：按 0 回退，不再产生 NaN/null
    writeReads(env, { alice: { bob: 'abc' }, bob: { alice: 1e30 } })
    dmTo(env, 'alice', 'bob', 'BAD_CURSOR_NEW')
    let lines = pairLinesOf(env, 'alice', 'bob')
    let rec = lines.find((x) => x.text === 'BAD_CURSOR_NEW')
    assert.ok(rec)
    assert.equal(rec.seq, 2)
    assert.equal(typeof rec.seq, 'number')
    assert.ok(Number.isSafeInteger(rec.seq))
    // bob 的坏游标 1e30 按 0：本对 alice→bob 的 seq1（旧）和 seq2（新）都算未读
    let st = statusOf(env, 'bob')
    assert.match(st, /A老大 ×2/)
    assert.doesNotMatch(st, /A老大 ×[3-9]/)

    // 历史里混入坏 seq：markDmRead 只取合法最大 2；后续新消息继续正常编号 3
    fs.appendFileSync(path.join(env.pairs, 'alice--bob.jsonl'), JSON.stringify({ seq: 'x', from: 'alice', to: 'bob', text: 'BAD_SEQ_HISTORY', at: T('10:50:00.000') }) + '\n')
    let r = env.run(['dm', 'alice', '--as', 'bob'])
    assert.equal(r.code, 0, r.out)
    let reads = readReads(env)
    assert.equal(reads.bob.alice, 2)
    assert.equal(typeof reads.bob.alice, 'number')
    dmTo(env, 'alice', 'bob', 'AFTER_BAD_SEQ')
    lines = pairLinesOf(env, 'alice', 'bob')
    rec = lines.find((x) => x.text === 'AFTER_BAD_SEQ')
    assert.ok(rec)
    assert.equal(rec.seq, 3)

    // 溢出：游标是合法安全整数 MAX_SAFE_INTEGER，但 +1 不可用 → 明确报错且不写任何记录/收件箱
    writeReads(env, { bob: { alice: Number.MAX_SAFE_INTEGER } })
    const file = path.join(env.pairs, 'alice--bob.jsonl')
    const before = fs.readFileSync(file, 'utf8')
    const inboxFile = path.join(env.data, 'collab', 'inbox.jsonl')
    const inboxBefore = fs.existsSync(inboxFile) ? fs.readFileSync(inboxFile, 'utf8') : ''
    const ro = env.run(['dm-to', 'bob', 'OVERFLOW_SHOULD_NOT_WRITE', '--as', 'alice'])
    assert.equal(ro.code, 1, ro.out)
    assert.match(ro.out, /序号|超出|上限/)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(fs.existsSync(inboxFile) ? fs.readFileSync(inboxFile, 'utf8') : '', inboxBefore)
  } finally { env.cleanup() }
})

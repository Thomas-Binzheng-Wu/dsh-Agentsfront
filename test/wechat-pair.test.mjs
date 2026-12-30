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
  for (const n of ['alice', 'alice-dev', 'dev-bob', 'bob', 'carol']) { ws[n] = path.join(root, 'ws-' + n); fs.mkdirSync(ws[n], { recursive: true }) }
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'alice', nickname: 'A老大', workspace: ws.alice, transport: { kind: 'dsh' }, sessionId: 's-a' },
    { id: 'alice--dev', nickname: 'A开发', workspace: ws['alice-dev'], transport: { kind: 'dsh' }, sessionId: 's-dev' },
    { id: 'dev--bob', nickname: 'DevBob', workspace: ws['dev-bob'], transport: { kind: 'dsh' }, sessionId: 's-devbob' },
    { id: 'bob', nickname: 'B同学', workspace: ws.bob, transport: { kind: 'codex', target: 'primary' } },
    { id: 'carol', nickname: 'C同学', workspace: ws.carol, transport: { kind: 'qwen', target: 'primary' } },
  ] }, null, 2))
  const dm = path.join(data, 'wechat', 'dm')
  const pairs = path.join(dm, 'pairs')
  fs.mkdirSync(pairs, { recursive: true })
  const writeJsonl = (file, lines) => fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  // 冲突文件：账号 alice--dev ↔ bob 与 alice ↔ dev--bob 都映射到 alice--dev--bob.jsonl
  writeJsonl(path.join(pairs, 'alice--dev--bob.jsonl'), [
    { seq: 1, from: 'alice--dev', to: 'bob', fromName: 'A开发', toName: 'B同学', text: 'SECRET_PAIR_ALPHA', at: T('10:00:00.000') },
    { seq: 2, from: 'bob', to: 'alice--dev', fromName: 'B同学', toName: 'A开发', text: 'SECRET_PAIR_BETA', at: T('10:05:00.000') },
    { seq: 3, from: 'alice', to: 'dev--bob', fromName: 'A老大', toName: 'DevBob', text: 'VISIBLE_GAMMA_ALICE', at: T('10:10:00.000') },
    { seq: 4, from: 'dev--bob', to: 'alice', fromName: 'DevBob', toName: 'A老大', text: 'VISIBLE_DELTA_ALICE', at: T('10:15:00.000') },
    { seq: 5, from: 'alice', fromName: 'A老大', text: 'SECRET_PAIR_MISSING_TO', at: T('10:20:00.000') },
    { seq: 6, from: 'alice', to: 'alice', text: 'SECRET_PAIR_SELF', at: T('10:21:00.000') },
  ])
  writeJsonl(path.join(pairs, 'alice--bob.jsonl'), [
    { seq: 1, from: 'alice', to: 'bob', fromName: 'A老大', toName: 'B同学', text: 'VISIBLE_ZETA_ALICE_BOB', at: T('10:30:00.000') },
  ])
  writeJsonl(path.join(dm, 'alice.jsonl'), [
    { seq: 1, from: 'owner', to: 'alice', fromName: '主人', toName: 'A老大', text: 'DM_OWNER_HELLO', at: T('09:00:00.000') },
    { seq: 2, from: 'alice', text: 'SECRET_DM_MISSING_TO', at: T('09:01:00.000') },
    { seq: 3, from: 'owner', to: 'bob', text: 'SECRET_DM_OTHER_TO', at: T('09:02:00.000') },
  ])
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
    assert.doesNotMatch(all, /SECRET_PAIR_MISSING_TO|SECRET_PAIR_SELF|SECRET_DM_MISSING_TO|SECRET_DM_OTHER_TO/)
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
    assert.equal(api.dmTotal, 6)
    const texts = api.dmRecent.map((x) => x.text)
    for (const bad of ['SECRET_PAIR_MISSING_TO', 'SECRET_PAIR_SELF', 'SECRET_DM_MISSING_TO', 'SECRET_DM_OTHER_TO']) assert.ok(!texts.includes(bad), bad + ' must not be shown')
    for (const x of api.dmRecent) assert.ok(['SECRET_PAIR_ALPHA', 'SECRET_PAIR_BETA', 'VISIBLE_GAMMA_ALICE', 'VISIBLE_DELTA_ALICE', 'VISIBLE_ZETA_ALICE_BOB', 'DM_OWNER_HELLO'].includes(x.text), x.text)
    const byText = new Map(api.dmRecent.map((x) => [x.text, x]))
    assert.equal(byText.get('SECRET_PAIR_ALPHA').thread, 'A开发 ↔ B同学')
    assert.equal(byText.get('VISIBLE_GAMMA_ALICE').thread, 'A老大 ↔ DevBob')
    assert.equal(byText.get('DM_OWNER_HELLO').thread, 'A老大 ↔ 主人')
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

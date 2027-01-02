import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2027-01-01：capabilities 能力登记（隔离 AGENTS_FRONT_DATA；不碰真实数据）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsfront-capabilities-'))
const DATA = path.join(TMP_ROOT, 'data')
const WS = {
  aheng: path.join(TMP_ROOT, 'ws-aheng'),
  qwen: path.join(TMP_ROOT, 'ws-qwen'),
  yu: path.join(TMP_ROOT, 'ws-yu'),
  wechat: path.join(TMP_ROOT, 'ws-wechat'),
}
for (const p of [DATA, ...Object.values(WS)]) fs.mkdirSync(p, { recursive: true })
fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
  { id: 'owner', nickname: '主人', kind: 'owner' },
  { id: 'aheng', nickname: '阿衡', workspace: WS.aheng, transport: { kind: 'dsh' } },
  { id: 'qwen', nickname: '千问', workspace: WS.qwen, transport: { kind: 'qwen', target: 'primary' } },
  { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: WS.yu, transport: { kind: 'dsh' } },
  { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: WS.wechat },
] }, null, 2))
const ENV = { ...process.env, AGENTS_FRONT_DATA: DATA, NO_COLOR: '1' }
delete ENV.AGENTS_FRONT_COLLAB_DIR

function resetWorld() {
  fs.rmSync(path.join(DATA, 'capabilities'), { recursive: true, force: true })
}
function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [AGENT, 'capabilities', ...args], { cwd: opts.cwd || WS.aheng, env: ENV, encoding: 'utf8', timeout: 60000, input: opts.input })
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
}
function runJson(args, opts = {}) {
  const r = run([...args, '--json'], opts)
  let json = null
  try { json = JSON.parse(r.stdout) } catch { }
  return { ...r, json }
}
function runAsync(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGENT, 'capabilities', ...args], {
      cwd: opts.cwd || WS.aheng, env: ENV, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => resolve({ code: -1, out: 'spawn error: ' + e.message, stdout: '', json: null }))
    child.on('close', (code) => {
      let json = null
      try { json = JSON.parse(out) } catch { }
      resolve({ code, out: (out + err).trim(), stdout: out, stderr: err, json })
    })
  })
}
const store = () => JSON.parse(fs.readFileSync(path.join(DATA, 'capabilities', 'capabilities.json'), 'utf8'))

after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }))

test('capabilities：自报/查询/来源与最近验证时间/更新/撤销/权限', () => {
  resetWorld()
  const helps = spawnSync(process.execPath, [AGENT, 'help'], { env: ENV, encoding: 'utf8' })
  assert.match(helps.stdout, /capabilities（能力登记）/)
  const h = run(['help'])
  assert.equal(h.code, 0, h.out)
  assert.match(h.out, /add "<能力>" --source "<来源>"/)

  // 成员自报：来源必填；缺省验证时间=现在；显式历史时间可记录
  const a1 = runJson(['add', '读图', '--source', '实测：截图识别 2026-12-30', '--details', '能读取 png/jpg\n支持多图', '--verified-at', '2026-12-31 22:00', '--as', 'aheng'])
  assert.equal(a1.code, 0, a1.out)
  const c1 = a1.json.capability
  assert.equal(c1.id, 'cap-0001')
  assert.equal(c1.member, 'aheng')
  assert.equal(c1.capability, '读图')
  assert.equal(c1.source, '实测：截图识别 2026-12-30')
  assert.equal(c1.lastVerifiedAt, new Date(2026, 11, 31, 22, 0, 0).toISOString())
  assert.equal(c1.status, 'active')
  assert.equal(c1.revokedAt, null)
  assert.equal(c1.details, '能读取 png/jpg\n支持多图')
  const a2 = runJson(['add', '运行测试', '--source', 'E:/AgentsFront npm test', '--as', 'aheng'])
  assert.equal(a2.code, 0, a2.out)
  const c2 = a2.json.capability
  assert.equal(c2.id, 'cap-0002')
  assert.ok(Math.abs(Date.now() - Date.parse(c2.lastVerifiedAt)) < 60000, '验证时间默认现在')

  const q1 = runJson(['add', 'Browser-Test', '--source', '2027-01-01 实测 playwright', '--as', 'qwen'])
  assert.equal(q1.code, 0, q1.out)
  const qc = q1.json.capability
  const q2 = runJson(['add', '浏览器操作', '--source', '2026-12-31 实测', '--as', 'qwen'])
  assert.equal(q2.code, 0, q2.out)

  // 同一成员有效能力不能重复（不区分大小写）；不同成员可以同名
  const dup = run(['add', 'browser-test', '--source', '重复', '--as', 'qwen'])
  assert.equal(dup.code, 1)
  assert.match(dup.out, /已经登记过|update/)
  const allQ = runJson(['list', '--as', 'qwen'])
  assert.equal(allQ.code, 0, allQ.out)
  assert.equal(allQ.json.total, 4)
  assert.equal(allQ.json.capabilities.filter((x) => x.member === 'qwen').length, 2)

  // 来源是必需，能力名不能为空；最近验证时间不能在未来
  for (const args of [
    ['add', 'x', '--as', 'aheng'],
    ['add', 'x', '--source', '   ', '--as', 'aheng'],
    ['add', '   ', '--source', 's', '--as', 'aheng'],
    ['add', 'x', '--source', 's', '--verified-at', '2999-01-01 00:00', '--as', 'aheng'],
    ['add', 'x', '--source', 's', '--verified-at', 'not-a-time', '--as', 'aheng'],
    ['add', 'x'.repeat(81), '--source', 's', '--as', 'aheng'],
    ['add', 'x', '--source', 's'.repeat(501), '--as', 'aheng'],
  ]) assert.equal(run(args).code, 1, args.join(' '))

  // 按成员 / 能力 / 两者组合查询；默认只看有效；接收者与主人可看全部有效
  let l = runJson(['list', '--as', 'yu'])
  assert.equal(l.code, 0, l.out)
  assert.equal(l.json.total, 4)
  assert.ok(l.json.capabilities.every((x) => x.status === 'active'))
  const byMember = runJson(['list', '--member', '千问', '--as', 'yu'])
  assert.equal(byMember.code, 0, byMember.out)
  assert.equal(byMember.json.total, 2)
  assert.ok(byMember.json.capabilities.every((x) => x.member === 'qwen'))
  assert.equal(runJson(['list', '--capability', 'browser-test', '--as', 'yu']).json.total, 1)
  assert.equal(runJson(['list', '--member', 'aheng', '--capability', '读', '--as', 'yu']).json.total, 1)
  assert.equal(runJson(['list', '--as', 'owner']).json.total, 4)
  assert.equal(runJson(['list', '--limit', '2', '--as', 'yu']).json.shown, 2)
  assert.equal(runJson(['list', '--limit', '2', '--as', 'yu']).json.total, 4)
  assert.equal(run(['list', '--member', 'wechat', '--as', 'owner']).code, 1)
  assert.equal(run(['list', '--capability', '   ', '--as', 'yu']).code, 1)

  // show 有效能力对成员可见；更新/撤销只有本人；主人只读
  const shown = runJson(['show', 'cap-0001', '--as', 'yu'])
  assert.equal(shown.code, 0, shown.out)
  assert.equal(shown.json.capability.capability, '读图')
  assert.match(run(['show', '1', '--as', 'yu']).out, /实测：截图识别/)
  assert.equal(runJson(['show', '#1', '--as', 'qwen']).code, 0)
  assert.equal(run(['show', 'cap-9999', '--as', 'aheng']).code, 1)

  // update：改来源 + 更新最近验证时间；只改说明保留验证时间
  const up1 = runJson(['update', 'cap-0001', '--source', '新来源：2027-01-01 重测', '--verified-at', 'now', '--as', 'aheng'])
  assert.equal(up1.code, 0, up1.out)
  assert.equal(up1.json.capability.source, '新来源：2027-01-01 重测')
  assert.ok(Date.parse(up1.json.capability.lastVerifiedAt) > new Date(2026, 11, 31, 22, 0, 0).getTime())
  const verifiedBefore = up1.json.capability.lastVerifiedAt
  const up2 = runJson(['update', 'cap-0001', '--details', '只改说明', '--as', 'aheng'])
  assert.equal(up2.code, 0, up2.out)
  assert.equal(up2.json.capability.lastVerifiedAt, verifiedBefore)
  assert.equal(up2.json.capability.details, '只改说明')
  const up3 = runJson(['update', 'cap-0001', '--capability', '看图', '--as', 'aheng'])
  assert.equal(up3.code, 0, up3.out)
  assert.equal(up3.json.capability.capability, '看图')
  // 同成员重名拒绝
  assert.match(run(['update', 'cap-0001', '--capability', '运行测试', '--as', 'aheng']).out, /不能重复/)
  assert.equal(run(['update', 'cap-0001', '--as', 'aheng']).code, 1, '至少要改一项')
  assert.equal(run(['update', 'cap-0001', '--source', '冒充', '--as', 'qwen']).code, 1, '不能改别人的')
  assert.equal(run(['update', 'cap-0001', '--source', '主人改', '--as', 'owner']).code, 1, '主人只读')
  assert.equal(run(['update', 'cap-9999', '--source', 'x', '--as', 'aheng']).code, 1)

  // 撤销：只能本人；撤销后默认列表不显示；主人/本人能看历史，其他成员看不到
  assert.equal(run(['revoke', 'cap-0001', '--as', 'qwen']).code, 1)
  assert.equal(run(['revoke', 'cap-0001', '--as', 'owner']).code, 1)
  const rev = runJson(['revoke', 'cap-0001', '--reason', '不再维护', '--as', 'aheng'])
  assert.equal(rev.code, 0, rev.out)
  assert.equal(rev.json.capability.status, 'revoked')
  assert.equal(rev.json.capability.revokedBy, 'aheng')
  assert.equal(rev.json.capability.revokeReason, '不再维护')
  assert.equal(runJson(['list', '--as', 'yu']).json.total, 3)
  assert.equal(runJson(['list', '--all', '--as', 'yu']).json.total, 3, '其他成员 --all 也看不到别人的撤销记录')
  assert.equal(runJson(['list', '--all', '--as', 'owner']).json.total, 4)
  assert.equal(runJson(['list', '--all', '--as', 'aheng']).json.total, 4)
  assert.equal(run(['show', 'cap-0001', '--as', 'yu']).code, 1)
  assert.equal(runJson(['show', 'cap-0001', '--as', 'owner']).code, 0)
  assert.equal(runJson(['show', 'cap-0001', '--as', 'aheng']).json.capability.status, 'revoked')
  assert.equal(run(['update', 'cap-0001', '--source', '撤销后改', '--as', 'aheng']).code, 1)
  assert.equal(run(['revoke', 'cap-0001', '--as', 'aheng']).code, 1, '重复撤销拒绝')
  // 撤销后可以重新登记同名能力（新 ID）
  const again = runJson(['add', '看图', '--source', '重新验证', '--as', 'aheng'])
  assert.equal(again.code, 0, again.out)
  assert.notEqual(again.json.capability.id, c1.id)
  assert.equal(again.json.capability.status, 'active')

  // 机器人全部拒绝；主人只能查询，不能 add
  for (const args of [
    ['add', 'x', '--source', 's', '--as', 'wechat'],
    ['list', '--as', 'wechat'],
    ['show', 'cap-0002', '--as', 'wechat'],
    ['update', 'cap-0002', '--source', 'x', '--as', 'wechat'],
    ['revoke', 'cap-0002', '--as', 'wechat'],
  ]) assert.equal(run(args).code, 1, args.join(' '))
  assert.equal(run(['add', '主人能力', '--source', 's', '--as', 'owner']).code, 1)
  assert.equal(run(['unknown', '--as', 'aheng']).code, 1)

  // 坏数据明确报错，不能当空库覆盖
  const file = path.join(DATA, 'capabilities', 'capabilities.json')
  fs.writeFileSync(file, '{bad json')
  const bad = run(['list', '--as', 'owner'])
  assert.equal(bad.code, 1)
  assert.match(bad.out, /数据坏|JSON/)
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad json')
})

test('capabilities：多成员并发登记不撞 ID；空库首条从 cap-0001 开始', async () => {
  resetWorld()
  // 同一成员最多只能有一个有效同名；并发写不同成员，各自成功
  const [r1, r2] = await Promise.all([
    runAsync(['add', '并发能力A', '--source', '实测 A', '--as', 'aheng', '--json']),
    runAsync(['add', '并发能力B', '--source', '实测 B', '--as', 'qwen', '--json']),
  ])
  assert.equal(r1.code, 0, r1.out)
  assert.equal(r2.code, 0, r2.out)
  assert.notEqual(r1.json.capability.id, r2.json.capability.id)
  assert.equal(store().items.length, 2)
  assert.equal(new Set(store().items.map((e) => e.id)).size, 2)
  assert.deepEqual(store().items.map((e) => e.id).sort(), ['cap-0001', 'cap-0002'])
  assert.equal(runJson(['list', '--as', 'owner']).json.total, 2)
})

test('capabilities：值选项缺值、严格 verified-at、失败不落盘与合法闰日', () => {
  resetWorld()
  const file = path.join(DATA, 'capabilities', 'capabilities.json')
  assert.equal(fs.existsSync(file), false)

  // 值选项缺值且下一个是标志：不能把 --json/--as 当值；字面量用 --选项=值
  for (const args of [
    ['add', '缺值', '--as', 'aheng', '--source', '--json'],
    ['add', '缺值', '--as', 'aheng', '--source'],
    ['add', '缺值', '--as', 'aheng', '--source', 's', '--verified-at', '--json'],
  ]) {
    const r = run(args)
    assert.equal(r.code, 1, args.join(' '))
    assert.match(r.out, /缺值/, args.join(' '))
    assert.equal(fs.existsSync(file), false, '缺值失败不能创建数据文件')
  }

  // 非日期、滚动日期、非法时间/时区偏移全部拒绝；add 失败不落盘
  for (const bad of [
    '2026-02-30T12:00:00Z',
    '1',
    '2026-02-28',
    '2026-02-29T12:00:00Z',
    '2026-02-28T25:00:00Z',
    '2026-02-28T12:00:00+25:00',
    '2026-02-30 12:00',
    '2026-02-28 24:00',
    '2026-02-28T12:00:00',
  ]) {
    const r = run(['add', '坏日期', '--source', 's', '--verified-at', bad, '--as', 'aheng'])
    assert.equal(r.code, 1, bad)
    assert.match(r.out, /最近验证时间/, bad)
    assert.equal(fs.existsSync(file), false, '日期校验失败不能创建数据文件：' + bad)
  }

  // 合法 ISO：Z、正/负时区偏移、小数秒；合法闰日（ISO 和本地）；显式值可写 --json
  const v1 = runJson(['add', 'ISO偏移', '--source', 's', '--verified-at', '2026-02-28T20:00:00+08:00', '--as', 'aheng'])
  assert.equal(v1.code, 0, v1.out)
  assert.equal(v1.json.capability.lastVerifiedAt, '2026-02-28T12:00:00.000Z')
  const v2 = runJson(['add', '闰日ISO', '--source', 's', '--verified-at', '2024-02-29T23:59:59Z', '--as', 'aheng'])
  assert.equal(v2.code, 0, v2.out)
  assert.equal(v2.json.capability.lastVerifiedAt, '2024-02-29T23:59:59.000Z')
  const v3 = runJson(['add', '闰日本地', '--source', 's', '--verified-at', '2024-02-29 12:34:56', '--as', 'aheng'])
  assert.equal(v3.code, 0, v3.out)
  assert.equal(v3.json.capability.lastVerifiedAt, new Date(2024, 1, 29, 12, 34, 56).toISOString())
  const v4 = runJson(['add', '负时区', '--source', 's', '--verified-at', '2024-02-29T12:00:00.250-05:00', '--as', 'aheng'])
  assert.equal(v4.code, 0, v4.out)
  assert.equal(v4.json.capability.lastVerifiedAt, '2024-02-29T17:00:00.250Z')
  const v5 = runJson(['add', '字面量来源', '--source=--json', '--verified-at', '2024-02-29 12:00', '--as', 'aheng'])
  assert.equal(v5.code, 0, v5.out)
  assert.equal(v5.json.capability.source, '--json')

  // update 成功时也严格解析；失败时整份数据不变（不落盘）
  const up = runJson(['update', v1.json.capability.id, '--verified-at', '2024-02-29T12:00:00-05:00', '--as', 'aheng'])
  assert.equal(up.code, 0, up.out)
  assert.equal(up.json.capability.lastVerifiedAt, '2024-02-29T17:00:00.000Z')
  const before = fs.readFileSync(file, 'utf8')
  for (const args of [
    ['update', v1.json.capability.id, '--verified-at', '2026-02-30T12:00:00Z', '--as', 'aheng'],
    ['update', v1.json.capability.id, '--verified-at', '1', '--as', 'aheng'],
    ['update', v1.json.capability.id, '--source', '不应写入', '--verified-at', '2026-02-30T12:00:00Z', '--as', 'aheng'],
    ['update', v1.json.capability.id, '--source', '--json', '--as', 'aheng'],
    ['update', v1.json.capability.id, '--source', 's', '--verified-at', '--json', '--as', 'aheng'],
    ['add', '坏日期2', '--source', 's', '--verified-at', '2026-02-30T12:00:00Z', '--as', 'aheng'],
  ]) {
    const r = run(args)
    assert.equal(r.code, 1, args.join(' '))
    assert.equal(fs.readFileSync(file, 'utf8'), before, '失败必须不落盘：' + args.join(' '))
  }
  // 失败后现有记录和验证时间仍可用
  const afterShow = runJson(['show', v1.json.capability.id, '--as', 'aheng'])
  assert.equal(afterShow.code, 0, afterShow.out)
  assert.equal(afterShow.json.capability.lastVerifiedAt, '2024-02-29T17:00:00.000Z')
  assert.equal(afterShow.json.capability.source, 's')
})

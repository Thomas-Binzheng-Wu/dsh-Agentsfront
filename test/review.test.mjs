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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'front-review-'))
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
  const ok = (...args) => run('review', ...args)
  function denied(pattern, ...args) {
    const r = spawnSync(process.execPath, [agent, 'review', ...args, '--json'], opts)
    assert.ifError(r.error)
    assert.notEqual(r.status, 0)
    assert.match(r.stdout + r.stderr, pattern)
  }
  async function race(...args) {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [agent, 'review', ...args, '--json'], opts)
      return JSON.parse(stdout)
    } catch (e) {
      assert.match(e.stderr + e.stdout, /冲突|版本|占用中/)
      return null
    }
  }
  return { root, opts, run, ok, denied, race }
}

const details = ['--to', '乙', '--severity', 'P1', '--repro', '先读 A 再换 B', '--suggestion', '保留 A 快照']
const add = ['add', '已读对象错误', ...details, '--commit', '1234abc']
const submit = r => ['submit', r.id, '--as', 'b', '--seq', String(r.seq), '--note', '已修复', '--snapshot', 'patch-v2']
const decide = (op, r) => [op, r.id, '--seq', String(r.seq), '--note', '复核依据']

function items(opts, id) {
  const lib = new URL('../apps/review/lib.mjs', import.meta.url)
  const code = 'import {collectReviewItems} from ' + JSON.stringify(lib.href) +
    ';console.log(JSON.stringify(collectReviewItems({id:process.argv[1]})))'
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, id], opts)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('提交按轮次给审查人生成唯一待复核项，退回后旧轮次不能批准新提交', t => {
  const { ok, opts, denied } = setup(t)
  const first = ok(...add).review
  assert.equal(first.status, 'open')
  assert.deepEqual(items(opts, 'a'), [])
  const pending = ok(...submit(first)).review
  assert.equal(pending.status, 'pending')
  assert.equal(pending.rounds, 1)
  assert.deepEqual(items(opts, 'a'), [{ source: 'review', reviewId: first.id, seq: pending.seq,
    title: '已读对象错误', submittedAt: pending.updatedAt, projectId: null, taskId: null }])
  assert.deepEqual(items(opts, 'b'), [])
  denied(/版本/, ...submit(first))
  const reopened = ok(...decide('reopen', pending)).review
  assert.deepEqual(items(opts, 'a'), [])
  const again = ok(...submit(reopened)).review
  assert.equal(again.rounds, 2)
  assert.ok(again.seq > pending.seq)
  denied(/版本/, ...decide('pass', pending))
  assert.equal(items(opts, 'a')[0].seq, again.seq)
  const passed = ok(...decide('pass', again)).review
  assert.equal(passed.status, 'passed')
  assert.deepEqual(items(opts, 'a'), [])
  const current = ok(...decide('reopen', passed)).review
  assert.equal(current.status, 'open')
  assert.equal(current.rounds, 2)
  const history = ok('show', first.id, '--as', 'b').review.history
  assert.deepEqual(history.map(h => h.action), ['add', 'submit', 'reopen', 'submit', 'pass', 'reopen'])
  assert.equal(history[0].version.commit, '1234abc')
  assert.equal(history[1].version.snapshot, 'patch-v2')
  assert.equal(history[4].note, '复核依据')
})

test('创建者审查、被指派人提交，旁人不可查，主人可查看，不能跳过提交或自批', t => {
  const { ok, denied } = setup(t)
  const r = ok(...add).review
  denied(/状态/, ...decide('pass', r))
  denied(/状态/, ...decide('reopen', r))
  denied(/修复人/, 'submit', r.id, '--seq', String(r.seq), '--note', '修复', '--commit', '1234567')
  denied(/不可见|不存在/, 'show', r.id, '--as', 'c')
  assert.equal(ok('show', r.id, '--as', 'owner').review.id, r.id)
  assert.deepEqual(ok('list', '--as', 'c').reviews, [])
  const next = ok(...submit(r)).review
  denied(/审查人/, ...decide('pass', next), '--as', 'b')
  denied(/审查人/, ...decide('pass', next), '--as', 'owner')
  denied(/seq/, 'pass', r.id, '--note', '验证')
  denied(/note/, 'pass', r.id, '--seq', String(next.seq))
  denied(/账号|机器人/, 'report', '--as', 'bot')
  assert.equal(ok('show', r.id).review.status, 'pending')
})

test('项目与任务引用校验，退组后不可查、不可审批且待复核项消失', t => {
  const { ok, run, opts, denied } = setup(t)
  const task = run('task', 'add', '修复', '--to', 'b').task
  const p = run('project', 'create', '协作', '--as', 'c', '--member', 'a,b', '--task', task.id).project
  const extra = run('task', 'add', '其它').task
  denied(/任务/, ...add, '--task', 't-missing-0000')
  denied(/项目/, ...add, '--project', 'p-missing-0000')
  denied(/任务/, ...add, '--project', p.id, '--task', extra.id)
  const r = ok(...add, '--project', 'project:' + p.id, '--task', 'task:' + task.id).review
  const next = ok(...submit(r)).review
  assert.equal(items(opts, 'a')[0].projectId, p.id)
  assert.equal(ok('report', '--task', task.id).report.total, 1)
  assert.equal(ok('report', '--project', p.id, '--as', 'c').report.total, 0)
  run('project', 'remove-member', p.id, 'a', '--as', 'c')
  denied(/不可见|不存在/, 'show', r.id)
  denied(/不可见|不存在/, ...decide('pass', next))
  assert.deepEqual(items(opts, 'a'), [])
  assert.equal(ok('report').report.total, 0)
  denied(/项目/, ...add, '--project', p.id)
})

test('报告按当前状态、任务和轮次汇总，查询不清待复核、不改存档', t => {
  const { ok, run, root } = setup(t)
  const id = run('task', 'add', '批次').task.id
  const create = () => ok(...add, '--task', id).review
  const a = create(), b = create(), c = create()
  const fixed = ok(...submit(a)).review
  ok(...decide('pass', fixed))
  ok(...submit(b))
  ok(...add)
  const file = path.join(root, 'review', 'reviews.json')
  const before = fs.readFileSync(file, 'utf8')
  const { report } = ok('report', '--task', id)
  assert.equal(report.total, 3)
  assert.deepEqual(report.counts, { open: 1, pending: 1, passed: 1 })
  assert.equal(report.rounds, 2)
  assert.deepEqual(report.remaining.map(r => r.id).sort(), [b.id, c.id].sort())
  assert.equal(report.passed[0].id, a.id)
  assert.equal(report.passed[0].note, '复核依据')
  assert.equal(ok('list', '--status', 'pending').reviews[0].id, b.id)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('并发提交与并发审批各只生效一次', async t => {
  const { ok, race } = setup(t)
  const r = ok(...add).review
  const submissions = await Promise.all([race(...submit(r)), race(...submit(r))])
  assert.equal(submissions.filter(Boolean).length, 1)
  const pending = submissions.find(Boolean).review
  const decisions = await Promise.all([race(...decide('pass', pending)), race(...decide('reopen', pending))])
  assert.equal(decisions.filter(Boolean).length, 1)
  assert.equal(ok('show', r.id).review.history.length, 3)
})

test('拒绝无版本、歧义版本、缺失复现、无效严重度和自审，损坏不覆盖', t => {
  const { root, denied, ok } = setup(t)
  denied(/版本|commit/, 'add', 'test', ...details)
  denied(/版本|commit/, ...add, '--snapshot', 'v1')
  denied(/commit/, 'add', 'test', ...details, '--commit', 'main')
  denied(/repro/, ...add.map(x => x === '先读 A 再换 B' ? ' ' : x))
  denied(/severity/, ...add.map(x => x === 'P1' ? 'P5' : x))
  denied(/本人|自己|不同/, ...add.map(x => x === '乙' ? 'a' : x))
  denied(/账号|机器人/, ...add.map(x => x === '乙' ? 'bot' : x))
  assert.equal(ok('list').reviews.length, 0)
  assert.equal(fs.existsSync(path.join(root, 'review')), false)
  ok(...add)
  const file = path.join(root, 'review', 'reviews.json')
  const bad = '{"version":1,"seq":0,"reviews":[{}]}'
  fs.writeFileSync(file, bad)
  denied(/损坏|格式/, ...add)
  assert.equal(fs.readFileSync(file, 'utf8'), bad)
})

test('按最初提交或修复快照筛选，跨轮次不丢原问题，不混入无关版本', t => {
  const { ok, denied } = setup(t)
  const first = ok(...add).review
  const second = ok('add', '另一个问题', ...details, '--snapshot', 'patch-v1').review
  ok(...submit(first))
  assert.deepEqual(ok('list', '--commit', '1234ABC').reviews.map(r => r.id), [first.id])
  assert.equal(ok('report', '--snapshot', 'patch-v2').report.remaining[0].id, first.id)
  assert.equal(ok('report', '--snapshot', 'patch-v1').report.remaining[0].id, second.id)
  assert.equal(ok('report', '--commit', 'abcdef0').report.total, 0)
  denied(/版本|commit/, 'report', '--commit', '1234abc', '--snapshot', 'patch-v1')
})

test('损坏的版本证据不能被覆盖或误批，独立的通知来源读取不得拖垮其它来源', t => {
  const { root, opts, ok, denied } = setup(t)
  const r = ok(...submit(ok(...add).review)).review
  const file = path.join(root, 'review', 'reviews.json')
  const doc = JSON.parse(fs.readFileSync(file))
  delete doc.reviews[0].history[1].version
  const broken = JSON.stringify(doc)
  fs.writeFileSync(file, broken)
  assert.deepEqual(items(opts, 'a'), [])
  denied(/损坏|格式/, ...decide('pass', r))
  assert.equal(fs.readFileSync(file, 'utf8'), broken)
})

test('通知写后评估失败仍保留提交，恢复后 notify list 按该轮序号补查', t => {
  const { root, ok, run, denied } = setup(t)
  run('watch', 'add', 'review', '--as', 'a')
  const r = ok(...add).review
  fs.mkdirSync(path.join(root, 'notify'), { recursive: true })
  const state = path.join(root, 'notify', 'state.json')
  fs.writeFileSync(state, 'broken')
  const submitted = ok(...submit(r))
  assert.equal(submitted.notification, 'deferred')
  assert.equal(ok('show', r.id).review.status, 'pending')
  assert.equal(fs.readFileSync(state, 'utf8'), 'broken')
  denied(/版本/, ...submit(r))
  fs.unlinkSync(state)
  const visible = run('notify', 'list', '--as', 'a').items
  assert.equal(visible.length, 1)
  assert.equal(visible[0].reviewId, r.id)
  assert.equal(visible[0].seq, submitted.review.seq)
  assert.equal(ok('show', r.id).review.rounds, 1)
  assert.equal(ok(...decide('pass', submitted.review)).notification, 'evaluated')
  assert.deepEqual(run('notify', 'list', '--as', 'a').items, [])
})

test('未读只计对方更新，筛选和 notify list 不清，完整列表只确认本人看过的版本', t => {
  const { ok, run } = setup(t)
  const dots = who => run('status', '--as', who).apps.find(x => x.app === 'review')?.count ?? 0
  const first = ok(...add).review
  assert.equal(dots('b'), 1)
  assert.equal(dots('a'), 0)
  assert.equal(dots('c'), 0)
  ok('list', '--status', 'open', '--as', 'b')
  assert.equal(dots('b'), 1)
  ok('list', '--as', 'b')
  assert.equal(dots('b'), 0)
  run('watch', 'add', 'review', '--as', 'a')
  const pending = ok(...submit(first)).review
  run('notify', 'list', '--as', 'a')
  assert.equal(dots('a'), 1)
  ok('list')
  assert.equal(dots('a'), 0)
  assert.equal(run('notify', 'list', '--as', 'a').items.length, 1)
  ok(...decide('pass', pending))
  assert.equal(dots('b'), 1)
  assert.equal(dots('a'), 0)
})

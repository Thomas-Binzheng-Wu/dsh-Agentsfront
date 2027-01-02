import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture } from './local-cli-fixture.mjs'

const choices = ['create', '何时开会', '--option', '周一', '--option', '周二']
const create = [...choices, '--with', '甲,b', '--in', '30m']

test('截止前所有视角只见自己的参与状态，列表和详情不提前泄露票数或去向', t => {
  const { ok, raw, deny } = fixture(t, 'vote')
  const { poll } = ok(...create)
  assert.deepEqual(poll.voters, ['a', 'b'])
  assert.equal(Date.parse(poll.endsAt) - Date.parse(poll.createdAt), 1800000)
  assert.match(raw(['status', '--as', 'b']), /投票/)
  const before = ['owner', 'b'].map(w => ok('show', poll.id, '--as', w))
  const sent = ok('cast', poll.id, '1')
  assert.equal(sent.poll.hasVoted, true)
  assert.equal(sent.poll.results, undefined)
  assert.deepEqual(['owner', 'b'].map(w => ok('show', poll.id, '--as', w)), before)
  assert.deepEqual(ok('list', '--as', 'owner').polls, [before[0].poll])
  assert.doesNotMatch(raw(['vote', 'show', poll.id, '--as', 'b']), /\d+ 票/)
  assert.doesNotMatch(raw(['status']), /投票/)
  assert.equal(ok('list', '--mine', '--as', 'c').polls.length, 0)
  deny(/重复|已投/, 'cast', poll.id, '2')
  deny(/投票人|资格/, 'cast', poll.id, '2', '--as', 'owner')
  deny(/选项/, 'cast', poll.id, '3', '--as', 'b')
  ok('cast', poll.id, '2', '--as', 'b')
  assert.equal(ok('show', poll.id).poll.results, undefined)
})

test('截止后自动公布含并列的汇总，拒绝迟投，不公布逐人选择', t => {
  const { ok, root, raw, deny } = fixture(t, 'vote')
  const { id } = ok(...choices, '--in', '1h').poll
  ok('cast', id, '1')
  ok('cast', id, '2', '--as', 'b')
  const p = path.join(root, 'vote', 'polls.json')
  const state = JSON.parse(fs.readFileSync(p, 'utf8'))
  state.polls[0].createdAt = '2025-01-01T00:00:00.000Z'
  state.polls[0].endsAt = '2025-01-01T01:00:00.000Z'
  fs.writeFileSync(p, JSON.stringify(state))
  const poll = ok('show', id, '--as', 'owner').poll
  assert.deepEqual(poll.results, [1, 1])
  assert.equal(poll.status, 'closed')
  assert.equal(poll.ballots, undefined)
  assert.equal(ok('list', '--status', 'open').polls.length, 0)
  assert.match(raw(['vote', 'show', id]), /周二.*1 票/)
  deny(/截止/, 'cast', id, '2', '--as', 'c')
  assert.doesNotMatch(raw(['status', '--as', 'c']), /投票/)
})

test('只接受有效成员、不同选项和单一未来截止时间，损坏的档案不可覆盖', t => {
  const { ok, deny, root } = fixture(t, 'vote')
  deny(/账号|成员/, 'list', '--as', 'bot')
  deny(/选项/, ...create, '--option', ' 周一 ')
  deny(/重复/, ...choices, '--with', '甲,a', '--in', '2h')
  deny(/成员|账号/, ...choices, '--with', 'bot', '--in', '2h')
  deny(/截止|时间/, ...create, '--at', '2099-01-01 10:00')
  for (const date of ['2020-01-01 10:00', '2099-02-29 10:00']) deny(/时间|截止/, ...choices, '--at', date)
  deny(/时间|截止/, ...choices)
  deny(/重复/, ...create, '--in', '2h')
  assert.equal(ok('list').polls.length, 0)
  assert.equal(ok(...choices, '--at', '2099-01-01 10:00', '--as', 'owner').poll.status, 'open')
  const file = path.join(root, 'vote', 'polls.json')
  fs.writeFileSync(file, '{}')
  deny(/损坏|格式/, ...create)
  assert.equal(fs.readFileSync(file, 'utf8'), '{}')
})

test('多人并行投票不丢票，同一账号的并发投票只有一张成功', async t => {
  const { ok, race } = fixture(t, 'vote')
  const id = ok(...create).poll.id
  const replies = await Promise.allSettled([race('cast', id, '1'), race('cast', id, '2'), race('cast', id, '1', '--as', 'b')])
  assert.equal(replies.filter(x => x.status === 'fulfilled').length, 2)
  assert.match(replies.find(x => x.status === 'rejected').reason.stdout, /重复|已投/)
  for (const who of ['a', 'b']) assert.equal(ok('show', id, '--as', who).poll.hasVoted, true)
})

import { createRequire } from 'node:module'
import { localCli } from '../../core/local-app.mjs'
import { createPoll, listPolls, showPoll, cast } from './lib.mjs'

const help = ['投票 vote · 支持 --as 账号、--json', ...createRequire(import.meta.url)('./app.json').help,
  '2–20 个不同选项，编号从 1 开始。--with 严格按名单，不传取创建时全体成员及发起人。',
  '--in 支持 s/m/h/d，--at 用本地时间，结果时间戳为 UTC。待投提示在投票或截止时消失。',
  '本机信任模式，明文存储。--as 仅选身份，无法防止直接读取文件或冒用身份。'].join('\n')
const str = { type: 'string' }

function render(p) {
  const mine = !p.eligible ? '无投票资格' : p.hasVoted ? '已投' : '未投'
  return [p.id + ' · ' + p.title + ' · ' + (p.results ? '已截止' : '进行中') + ' · ' + mine,
    '发起 ' + p.creator + ' · 截至 ' + p.endsAt + ' · 投票人 ' + p.voters.join('、'),
    ...p.options.map((s, i) => '  ' + (i + 1) + '. ' + s + (p.results ? ' · ' + p.results[i] + ' 票' : ''))].join('\n')
}

localCli(help, {
  create: [1, { option: { ...str, multiple: true }, with: str, at: str, in: str }],
  list: [0, { mine: { type: 'boolean' }, status: str }], show: [1], cast: [2],
}, ({ actor, accounts, values, op, positionals: [arg, choice] }) => {
  if (op === 'list') {
    const polls = listPolls(actor.id, values)
    return { data: { polls }, text: polls.map(render).join('\n') || '暂无投票' }
  }
  const poll = op === 'create' ? createPoll(actor.id, accounts, arg, values)
    : op === 'cast' ? cast(actor.id, arg, choice) : showPoll(actor.id, arg)
  return { data: { poll }, text: render(poll) }
})

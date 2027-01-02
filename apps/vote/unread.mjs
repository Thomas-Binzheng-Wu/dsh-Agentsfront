import { listPolls } from './lib.mjs'

export default function unread({ accountId }) {
  const count = listPolls(accountId, { status: 'open' }).filter(p => p.eligible && !p.hasVoted).length
  return { count, lines: count ? ['投票 · ' + count + ' 项待投（vote list --mine --status open）'] : [] }
}

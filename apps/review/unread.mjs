import { unreadCount } from './lib.mjs'

export default function unread({ accounts, accountId }) {
  const actor = accounts.find(a => a.id === accountId)
  if (!actor || actor.kind === 'bridge') return { count: 0, lines: [] }
  try {
    const count = unreadCount(actor)
    return { count, lines: count ? ['审查 · ' + count + ' 个问题有更新（review list 查看）'] : [] }
  } catch {
    return { count: 1, lines: ['审查 · 数据读取异常，请用 review list 核查'] }
  }
}

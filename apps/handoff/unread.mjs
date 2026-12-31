// apps/handoff/unread.mjs —— 交接单未读：发给我的、仍待接手（delivered 且未过期）且 seq > 我的游标。
// 只读；不清未读、不叫醒；已读/待办仍由交接应用和 list 处理。
import { readBoard } from '../task/lib.mjs'
import { readSeen, unreadHandoffs } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const { board, error } = readBoard()
    if (error) return { count: 1, lines: ['交接单 · 数据读不了或格式不对（handoff list 看详情）'] }
    if (!Array.isArray(board.handoffs) || !board.handoffs.length) return { count: 0, lines: [] }
    const list = unreadHandoffs(board, readSeen(), accountId)
    if (!list.length) return { count: 0, lines: [] }
    return { count: list.length, lines: ['交接单 · 有 ' + list.length + ' 份等你接手（handoff list 看；handoff show <id> 看详情）'] }
  } catch {
    return { count: 1, lines: ['交接单 · 数据读不了'] }
  }
}

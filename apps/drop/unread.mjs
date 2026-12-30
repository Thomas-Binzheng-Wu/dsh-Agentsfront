// apps/drop/unread.mjs —— drop 未读：发给我的、还没取（ack）的、没过期的 drop 数。
// 只读；不清理、不叫醒。
import { unreadDrops } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const items = unreadDrops(accountId)
    if (!items.length) return { count: 0, lines: [] }
    return {
      count: items.length,
      lines: ['文件中转站 · 有 ' + items.length + ' 个文件等你取（drop list 看；drop get <取件路径> 取件）'],
    }
  } catch {
    return { count: 1, lines: ['文件中转站 · 数据读不了或格式不对，未读没法算'] }
  }
}

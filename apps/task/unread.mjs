// apps/task/unread.mjs —— 任务板未读：和我有关（我创建/我负责）的任务 seq > 我的游标。
// 只读；不清理、不叫醒。
import { readBoard, readSeen, unreadTasks } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const { board, error } = readBoard()
    if (error) return { count: 1, lines: ['任务板 · 数据读不了或格式不对（task list 看详情）'] }
    if (!board.tasks || !board.tasks.length) return { count: 0, lines: [] }
    const seen = readSeen()
    const list = unreadTasks(board, seen, accountId)
    if (!list.length) return { count: 0, lines: [] }
    return { count: list.length, lines: ['任务板 · 有 ' + list.length + ' 条和你有关的更新（task list 看；task show <id> 看详情）'] }
  } catch {
    return { count: 1, lines: ['任务板 · 数据读不了'] }
  }
}

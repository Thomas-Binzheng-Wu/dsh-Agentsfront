// apps/meeting/unread.mjs —— 会议室未读：我参与的会议有新进展（seq > 我的游标）。只读，不清理、不叫醒。
import { readStore, readSeen, unreadMeetings } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const { store, error } = readStore()
    if (error) return { count: 1, lines: ['会议室 · 数据读不了或格式不对（meeting list 看详情）'] }
    if (!store.meetings || !store.meetings.length) return { count: 0, lines: [] }
    const list = unreadMeetings(store.meetings, readSeen(), accountId)
    if (!list.length) return { count: 0, lines: [] }
    return { count: list.length, lines: ['会议室 · 有 ' + list.length + ' 场会议有新进展（meeting list 看；meeting show <id> 看详情）'] }
  } catch {
    return { count: 1, lines: ['会议室 · 数据读不了'] }
  }
}

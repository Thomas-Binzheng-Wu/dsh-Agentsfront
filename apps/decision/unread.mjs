// apps/decision/unread.mjs —— 决策记录未读：别人记录的新决定（seq > 我的游标）。只读，不清理、不叫醒。
import { readStore, readSeen, unreadDecisions } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const { store, error } = readStore()
    if (error) return { count: 1, lines: ['决策记录 · 数据读不了或格式不对（decision list 看详情）'] }
    if (!store.decisions || !store.decisions.length) return { count: 0, lines: [] }
    const list = unreadDecisions(store, readSeen(), accountId)
    if (!list.length) return { count: 0, lines: [] }
    return { count: list.length, lines: ['决策记录 · 有 ' + list.length + ' 条新决定（decision list 看；decision show <id> 看详情）'] }
  } catch {
    return { count: 1, lines: ['决策记录 · 数据读不了'] }
  }
}

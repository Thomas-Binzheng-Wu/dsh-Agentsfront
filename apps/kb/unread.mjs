// apps/kb/unread.mjs —— 知识库未读：别人记/改过的条目里 seq > 我的游标。只读，不清理、不叫醒。
import { readStore, readSeen, unreadEntries } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const { store, error } = readStore()
    if (error) return { count: 1, lines: ['知识库 · 数据读不了或格式不对（kb list 看详情）'] }
    if (!store.entries || !store.entries.length) return { count: 0, lines: [] }
    const list = unreadEntries(store, readSeen(), accountId)
    if (!list.length) return { count: 0, lines: [] }
    return { count: list.length, lines: ['知识库 · 有 ' + list.length + ' 条新知识（kb list 看；kb show <id> 看详情）'] }
  } catch {
    return { count: 1, lines: ['知识库 · 数据读不了'] }
  }
}

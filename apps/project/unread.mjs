// apps/project/unread.mjs —— 项目空间未读：我是成员的项目有自身更新（project.seq > 我的游标）。
// 只读；不清未读、不叫醒；任务/交接事件的未读由各自 app 计。
import { readProjects, readSeen, unreadProjects } from './lib.mjs'

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const { projects, error } = readProjects()
    if (error) return { count: 1, lines: ['项目空间 · 数据读不了或格式不对（project list 看详情）'] }
    if (!projects.projects || !projects.projects.length) return { count: 0, lines: [] }
    const seen = readSeen()
    const list = unreadProjects(projects, seen, accountId)
    if (!list.length) return { count: 0, lines: [] }
    return { count: list.length, lines: ['项目空间 · 有 ' + list.length + ' 个项目有更新（project list 看；project show <id> 看详情）'] }
  } catch {
    return { count: 1, lines: ['项目空间 · 数据读不了'] }
  }
}

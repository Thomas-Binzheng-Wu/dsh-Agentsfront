// apps/sys/unread.mjs —— sys 未读：只报环境问题（轻量只读，不探测进程/磁盘/数据大小）。
// 只有 collab / quiet / locks / weixin 这几项非 ok 才亮红点；自检本身坏了不拖垮 status。
import { runChecks } from './lib.mjs'
import { AGENT_CLI } from '../../core/paths.mjs'

const UNREAD_IDS = new Set(['collab', 'quiet', 'locks', 'weixin'])

export default function unread({ accountId }) {
  if (!accountId) return { count: 0, lines: [] }
  try {
    const rep = runChecks({ light: true })
    const bad = rep.checks.filter((c) => UNREAD_IDS.has(c.id) && c.status !== 'ok')
    if (!bad.length) return { count: 0, lines: [] }
    return {
      count: bad.length,
      lines: ['环境自检 · ' + bad.length + ' 项要看一下（node "' + AGENT_CLI + '" sys 看）：' + bad.map((c) => c.label).join('、')],
    }
  } catch { return { count: 0, lines: [] } }
}

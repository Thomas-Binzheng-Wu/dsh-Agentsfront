import { unreadCount } from './lib.mjs'

export default function unread({ accountId }) {
  const count = unreadCount(accountId)
  return { count, lines: count ? ['共享剪贴板 · ' + count + ' 条未取（clipboard list 查看）'] : [] }
}

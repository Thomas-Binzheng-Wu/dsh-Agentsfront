import { createRequire } from 'node:module'
import { localCli } from '../../core/local-app.mjs'
import { put, list, get, revoke, clean } from './lib.mjs'

const help = ['共享剪贴板 clipboard · 支持 --as 账号、--json', ...createRequire(import.meta.url)('./app.json').help,
  '文本最多 4096 字，--text - 从标准输入读取。PNG/JPEG/GIF/WebP 最大 4 MiB，--out 只创建新图片。',
  '仅收件人可取，有效期内可重复取。取件清红点，撤回不删除已导出的副本。',
  '本地数据明文保存，--as 仅切换视角，勿存机密。容量共 256 条、16 MiB。'].join('\n')
const str = { type: 'string' }
function render(c) {
  return [c.id, c.from + ' → ' + c.to, c.mime, c.bytes + ' B', '截至 ' + c.expiresAt].join(' · ')
}

localCli(help, {
  put: [0, { to: str, text: str, image: str, ttl: str }],
  list: [0, { sent: { type: 'boolean' } }], get: [1, { out: str }], revoke: [1], clean: [0],
}, ({ op, actor, accounts, values, positionals: [id] }) => {
  if (op === 'put') {
    const clip = put(actor.id, accounts, values)
    return { data: { clip }, text: render(clip) }
  }
  if (op === 'list') {
    const clips = list(actor.id, values.sent)
    return { data: { clips }, text: clips.map(render).join('\n') || '暂无有效条目' }
  }
  if (op === 'get') {
    const data = get(actor.id, id, values.out)
    return { data, text: data.text ?? '已保存 ' + data.path }
  }
  if (op === 'revoke') return { data: { id: revoke(actor.id, id) }, text: '已撤回 ' + id }
  const removed = clean()
  return { data: { removed }, text: '已清理过期条目 ' + removed + ' 条' }
})

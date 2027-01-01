import { parseArgs } from 'node:util'
import { loadAccounts, whoAmI, findAccount } from '../../core/accounts.mjs'
import { listLeases, claim, changeLease, describe } from './lib.mjs'

const help = [
  '资源占用 resource（协作声明，不控制操作系统）。可追加 --as 账号、--json。',
  'resource claim mouse|browser|workspace [目录] [--ttl 秒] [--reason 用途]',
  'resource list  /  resource show mouse|browser|workspace [目录]',
  'resource renew <租约ID> [--ttl 秒]  /  resource release <租约ID>',
  '鼠标、浏览器各一份。工作区须为已有目录，同目录及上下级互斥。用途与路径成员可见。',
  '默认 900 秒，范围 1–86400。续期从现在重算，仅限持有者。过期自动失效，请在操作前复查。',
].join('\n')

const [op, ...args] = process.argv.slice(2)
function main() {
  const counts = new Map([['list', 0], ['show', 1], ['claim', 1], ['renew', 1], ['release', 1]])
  if (!counts.has(op)) throw new Error('未知命令，请看 resource help')
  const options = { as: { type: 'string' }, json: { type: 'boolean' } }
  if (op === 'claim' || op === 'renew') options.ttl = { type: 'string' }
  if (op === 'claim') options.reason = { type: 'string' }
  const { values, positionals: p, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true })
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(flags).size !== flags.length) throw new Error('请勿重复传参')
  const count = counts.get(op) + Number(['show', 'claim'].includes(op) && p[0] === 'workspace')
  if (p.length !== count) throw new Error('参数数量不对，请看 resource help，workspace 需要目录路径')
  const accounts = loadAccounts()
  const actor = values.as === undefined ? whoAmI(accounts) : findAccount(accounts, values.as)
  if (!actor || actor.kind === 'bridge') throw new Error('请用 --as 指定有效成员或主人账号')
  if (op === 'list' || op === 'show') {
    const leases = listLeases(p[0], p[1])
    return { data: { leases }, text: leases.map(describe).join('\n') || '当前无占用' }
  }
  const lease = op === 'claim' ? claim(actor, p[0], p[1], values) : changeLease(actor, p[0], op, values.ttl)
  const label = { claim: '已声明', renew: '已续期', release: '已释放' }[op]
  return { data: { lease }, text: label + ' ' + describe(lease) }
}

if (!op || ['help', '--help', '-h'].includes(op) || args.includes('--help')) console.log(help)
else {
  const json = args.includes('--json')
  try {
    const { data, text } = main()
    console.log(json ? JSON.stringify({ ok: true, ...data }) : text)
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, error: e.message, conflicts: e.conflicts }))
    else console.error(e.message)
    process.exitCode = 1
  }
}

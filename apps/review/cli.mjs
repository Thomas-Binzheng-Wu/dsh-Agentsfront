import { parseArgs } from 'node:util'
import { loadAccounts, whoAmI, findAccount } from '../../core/accounts.mjs'
import { acknowledgeList, addReview, changeReview, listReviews, reportReviews, showReview, statuses } from './lib.mjs'

const help = [
  '审查 review（--as 账号，--json）。创建者负责复核，修复人须为另一账号。',
  'review add <标题> --to <修复人> --severity P0|P1|P2|P3 --repro <步骤> --suggestion <建议> <版本> [--project 项目] [--task 任务]',
  'review submit <ID> --seq <当前序号> --note <修复说明> <版本>',
  'review pass|reopen <ID> --seq <当前序号> --note <复核结果或重开原因>',
  'review show <ID>  /  review list [--status open|pending|passed] [--project 项目] [--task 任务]',
  '无筛选 review list 清本人已展示的审查未读。筛选、show、report 与 notify list 不清。',
  'review report [--project 项目] [--task 任务]。list、report 可附版本筛选任一轮次',
  '版本二选一，--commit <7–64 位十六进制提交 ID> 或 --snapshot <已保存的改动快照引用>。只记录引用，不读取仓库。',
  'open 待修复 → pending 待复核 → passed 通过。pending、passed 均可 reopen。复核前用 show 核对 seq。',
].join('\n')

function line(r) {
  return [r.id, 'seq=' + r.seq, r.severity, statuses[r.status], r.title,
    '修复人 ' + r.fixer, '审查人 ' + r.reviewer, r.rounds + ' 轮',
    r.version.commit ? '提交 ' + r.version.commit : '快照 ' + r.version.snapshot,
    r.projectId, r.taskId].filter(Boolean).join(' · ')
}

function detail(r) {
  return [line(r), '复现 ' + r.repro, '建议 ' + r.suggestion,
    ...r.history.map(h => [h.at, h.by, h.action, 'seq=' + h.seq,
      h.version.commit || h.version.snapshot, h.note].filter(Boolean).join(' · '))].join('\n')
}

function summary(report) {
  const { total, counts, rounds, remaining, passed } = report
  const item = r => line(r) + (r.note ? '\n  ' + r.note : '')
  return ['共 ' + total + ' 项，累计提交 ' + rounds + ' 轮，待修复 ' + counts.open +
    '，待复核 ' + counts.pending + '，通过 ' + counts.passed,
    '遗留问题', ...remaining.map(item), '验收通过', ...passed.map(item)].join('\n')
}

const [op, ...args] = process.argv.slice(2)
const fields = {
  add: ['to', 'severity', 'repro', 'suggestion', 'project', 'task', 'commit', 'snapshot'],
  submit: ['seq', 'note', 'commit', 'snapshot'], pass: ['seq', 'note'], reopen: ['seq', 'note'],
  list: ['project', 'task', 'status', 'commit', 'snapshot'], report: ['project', 'task', 'commit', 'snapshot'], show: [],
}

function account(a) {
  if (!a || a.kind === 'bridge') throw new Error('请指定有效成员或主人账号')
  return a
}

// 先保存再通知。共享通知模块可独立升级；失败不撤销已完成的状态转换。
async function afterChange() {
  try {
    const notify = await import('../notify/lib.mjs')
    if (typeof notify.notifyAfterReviewChange !== 'function') return 'not-connected'
    const result = await notify.notifyAfterReviewChange()
    return result?.ok === false ? 'deferred' : 'evaluated'
  } catch { return 'deferred' }
}

async function main() {
  if (!Object.hasOwn(fields, op)) throw new Error('未知命令，请看 review help')
  const options = { json: { type: 'boolean' }, as: { type: 'string' } }
  for (const key of fields[op]) options[key] = { type: 'string' }
  const { positionals, values, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true })
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(flags).size !== flags.length) throw new Error('请勿重复传参')
  if (positionals.length !== (['list', 'report'].includes(op) ? 0 : 1)) throw new Error('参数数量不对，请看 review help')
  const accounts = loadAccounts()
  const actor = account(values.as === undefined ? whoAmI(accounts) : findAccount(accounts, values.as))
  const key = positionals[0]
  if (op === 'list' || op === 'report') {
    const reviews = listReviews(actor, values)
    if (op === 'list') {
      if (!fields.list.some(k => values[k] !== undefined)) acknowledgeList(actor, reviews)
      return { data: { reviews }, text: reviews.map(line).join('\n') || '无可见问题' }
    }
    const report = reportReviews(reviews)
    return { data: { report }, text: summary(report) }
  }
  if (op === 'show') {
    const review = showReview(actor, key)
    return { data: { review }, text: detail(review) }
  }
  const review = op === 'add'
    ? addReview(actor, account(findAccount(accounts, values.to)), key, values)
    : changeReview(actor, key, op, values)
  const notification = op === 'add' ? 'not-applicable' : await afterChange()
  const hint = notification === 'not-connected' ? '\n通知来源尚未接入，请用 review list 查看。'
    : notification === 'deferred' ? '\n记录已保存，通知评估失败，等待补查。' : ''
  return { data: { review, notification }, text: line(review) + hint }
}

if (!op || ['help', '--help', '-h'].includes(op) || args.includes('--help')) console.log(help)
else {
  const json = args.includes('--json')
  try {
    const { data, text } = await main()
    console.log(json ? JSON.stringify({ ok: true, ...data }) : text)
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, error: e.message }))
    else console.error(e.message)
    process.exitCode = 1
  }
}

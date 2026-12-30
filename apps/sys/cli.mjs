#!/usr/bin/env node
// Agents 前端 · 环境自检（sys）—— 只读体检；不写文件、不叫醒、不发消息。
import { runChecks } from './lib.mjs'
import { AGENT_CLI } from '../../core/paths.mjs'

function fail(msg) { console.error(String(msg)); process.exit(1) }
function localTime(iso) {
  const d = new Date(iso)
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}
const HELP = [
  'Agents 前端 · 环境自检（sys）—— 只读体检：不写文件、不叫醒、不发消息',
  '',
  '用法：node "' + AGENT_CLI + '" sys [--json] [--strict]',
  '  --json    机器可读：{ generatedAt, ok, summary:{ok,warn,fail,total}, checks:[{id,label,status,detail}] }',
  '  --strict  有 warn 或 fail 时退出码 1（默认只在有 fail 时退出码 1；全 ok 退出 0）',
  '',
  '检查（只读）：DSH 宿主进程（tasklist）/ Agents 前端数据根+账号表 / 常驻闹钟 clock /',
  '  dsh-collab（inbox·outbox·回执·错误日志）/ qwen 桥 / 白龙 codex 桥 / 微信固定目标+state /',
  '  静默队列+额度等待 / 锁占用 / 磁盘余量 / 数据占用+工作区附件。',
  '说明：只看能静态确认的东西（inbox 积压、锁 owner、clock 心跳、桥配置/最近日志、pin、磁盘）；',
  '  不做主动探测、不互相叫醒、不写测试消息。sys 本身有问题也不会拖垮 agent status。',
].join('\n')

const argv = process.argv.slice(2)
let json = false; let strict = false; let help = false
for (const a of argv) {
  if (a === '--json') json = true
  else if (a === '--strict') strict = true
  else if (a === 'help' || a === '--help' || a === '-h') help = true
  else fail('不认识的参数：' + a + '（node "' + AGENT_CLI + '" sys help）')
}
if (help) { console.log(HELP); process.exit(0) }
let rep
try { rep = runChecks() } catch (e) { fail('自检失败：' + ((e && e.message) || e)) }
if (json) {
  console.log(JSON.stringify(rep, null, 2))
} else {
  const tag = (s) => s === 'ok' ? '[OK]  ' : s === 'warn' ? '[WARN]' : '[FAIL]'
  console.log('Agents 前端 · 环境自检（只读） · ' + localTime(rep.generatedAt))
  for (const c of rep.checks) console.log(tag(c.status) + ' ' + c.label + '：' + c.detail)
  console.log('')
  console.log('共 ' + rep.summary.total + ' 项：ok ' + rep.summary.ok + ' · warn ' + rep.summary.warn + ' · fail ' + rep.summary.fail + (rep.summary.fail ? '（有 fail 项，退出码 1）' : ''))
}
if (rep.summary.fail > 0) process.exitCode = 1
else if (strict && rep.summary.warn > 0) process.exitCode = 1

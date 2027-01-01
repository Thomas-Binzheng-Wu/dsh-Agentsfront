#!/usr/bin/env node
// Agents 前端 · 通知中心（notify）—— task blocked / handoff 邀请；目标 DSH / Codex / Qwen / Antigravity
import { AGENT_CLI } from '../../core/paths.mjs'
import { loadAccounts, findAccount, whoAmI } from '../../core/accounts.mjs'
import * as L from './lib.mjs'

const cli = (s) => 'node "' + AGENT_CLI + '" ' + s
function fail(msg) { console.error(String(msg)); process.exit(1) }
function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '?'
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}
const STATE_ZH = { claimed: '已领取待投递', enqueued: '已入队', failed: '投递失败', unknown: '结果未知（不自动重发）', read: '已读', closed: '已关闭' }
const FAILURE_KIND_ZH = { rate_limit: '限流重试', transient: '临时故障退避', manual: '人工处理（不自动重试）' }
const FAILURE_CAT_ZH = { arrearage: '欠费/账号状态', auth: '鉴权/权限', parameter: '参数', quota: '硬额度', unknown: '未知原因', rate_limit: '限流', transient: '临时故障', 'unknown-delivery': '结果未知' }
const TARGET_STATE_ZH = { idle: '空闲', busy: '忙', unknown: '未知（不投递）', cooldown: '冷却中', unsupported: '不支持投递目标' }
const DECISION_ZH = {
  'would-enqueue': '若此刻 sweep，会尝试新建并投递一次唤醒（只是预测，未执行）',
  'would-retry': '若此刻 sweep，会尝试重试投递失败唤醒（只是预测，未执行）',
  deferred: '不投递：目标忙/未知/冷却，等补查',
  'retry-wait': '不投递：退避未到期',
  'retry-blocked': '不投递：重试前复核未通过',
  'manual-wait': '不自动投递：失败已转人工',
  'aborted-recheck': '不投递：入队前复核未通过',
  'would-close': '若此刻 sweep，会关闭打开唤醒（无有效项），不投递',
  'not-waking': '不投递：订阅未开启唤醒或已暂停',
  'no-subscriptions': '不投递：没有订阅',
  'no-valid-items': '不投递：当前没有有效待办',
  'no-fresh-items': '不投递：没有新的待提醒事项',
  'waiting-open-wake': '不投递：已有打开唤醒（不重复叫醒）',
  none: '不投递',
}
const HELP = [
  '通知中心 notify —— AgentsFront（来源：task blocked / handoff 邀请；目标：DSH 主会话 / Codex 线程 / Qwen / Antigravity 桥）',
  '',
  '用法：' + cli('notify <命令> [参数]'),
  '',
  '  list [--json]             拉取我当前有效的待办（按已订阅来源：task blocked / handoff 邀请）',
  '                             读取即确认：把当前打开的唤醒标为已读，并确认已展示事项（已读≠处理完；不代替 handoff accept）',
  '  show <wakeId> [--json]    看一次唤醒的详情（接收账号本人或主人；只读）',
  '  sweep [--json]            手动补查一次（clock 每 15 秒也会跑）：清过期/更新打开唤醒/恢复明确未投递/空闲后补唤醒',
  '  retry <wakeId> [--json]   手动重试一个明确失败的唤醒（仅接收账号本人或主人；锁内重查订阅/有效项/忙闲/冷却；不恢复暂停订阅）',
  '  explain [--json]          只读诊断（仅本人）：task/handoff 各自订阅与有效/待提醒数量、打开/最近唤醒与失败分类、忙闲/冷却、',
  '                             以及「若此刻 sweep 会不会尝试投递」的预测；不 sweep、不改 known/seen/wake、不入队、不调 CLI、不露原始报错',
  '',
  '规则：默认 wake=false（watch 按来源明确开启才允许唤醒；task --wake 不继承到 handoff）；原应用（任务板/交接单）管红点，notify 不新增未读；',
  '写后立即评估；入队前重查订阅/有效项/忙闲；同一账号跨来源最多一个打开唤醒（合并，不重复叫醒）；',
  '自交接只留 handoff 红点、不唤醒不并入；快照冲突/过期不算有效项（红点仍按 handoff 规则）；handoff 过期红点自然消失；',
  '失败分类：明确欠费/硬额度/权限/参数/未知错误 → failed(manual)（优先于限流；通用 Access denied 不判欠费），等 notify retry；',
  '仅可恢复的速率限制按 Retry-After/剩余冷却（等待字段先与 400/401/403 分类分离；仅完整数值+秒/ms 单位，非法/不支持回退 60s，超大值上限 1h），缺有效等待值至少退避 60s；',
  '重试先锁内落盘 claimed+本次唯一 entryId/尝试时间/目标再入队（wakeId 稳定、retryCount 保留）；中断后只认本次 inbox 精确证据，无法确认→unknown 不重发；旧回执不串用；',
  '明确未投递的临时故障退避 60s/5m/15m/30m + 抖动，四次后转 manual；held/结果未知/回复送达失败不算未投递；',
  'notify list 不改 handoff 未读游标、不接手；已入队或结果未知不自动重发；忙闲缺失/过期=未知（不唤醒，等补查）；serve/status 只读；微信机器人不用。',
  'explain 是只读快照：不含尚未应用的桥回执及 claimed 恢复；--as 是现有本地账号选择（非身份鉴权）；不发消息、不写任何文件；预测只表示「按当前快照若 sweep 会尝试投递」，不等于实际已投递。',
  '数据 data/notify/state.json；锁 data/notify/notify.lock；唤醒经 dsh-collab inbox 投到账号的 DSH 主会话、Codex 线程或 Qwen/Antigravity 桥（不写私聊记录）。',
].join('\n')

const BOOL = new Set(['json', 'help'])
const SINGLE = new Set(['as'])
function parseOpts(argv) {
  const out = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a)
    if (m) {
      const name = m[1]; let val = m[2]
      if (BOOL.has(name)) { if (val !== undefined) fail('--' + name + ' 不带值。'); out[name] = true; continue }
      if (SINGLE.has(name)) {
        if (val === undefined) { if (i + 1 >= argv.length) fail('--' + name + ' 后面缺值。'); val = argv[++i] }
        out[name] = val; continue
      }
      fail('不认识的参数：' + a + '（notify help 看用法）')
    }
    if (a.startsWith('-') && a !== '-') fail('不认识的参数：' + a + '（notify help 看用法）')
    out.pos.push(a)
  }
  return out
}
function resolveCaller(accounts, opts, { allowOwner = false } = {}) {
  let a
  if (opts.as !== undefined) {
    a = findAccount(accounts, opts.as)
    if (!a) fail('找不到账号 "' + opts.as + '"（--as 只认 accounts 里的 id / 昵称 / 别名）。')
  } else {
    a = whoAmI(accounts)
    if (!a) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。用 --as <账号> 指定。')
  }
  if (a.kind === 'bridge') fail('微信机器人不用 notify。')
  if (!allowOwner && a.kind) fail('notify 只给成员 Agent 账号用（explain/list 范围限本人；owner/bridge 不用）。')
  return a
}
function itemLine(it) {
  if (it && it.source === 'handoff') {
    return '  · [handoff] ' + it.handoffId + ' · 邀请 ' + (it.fromName || it.from) + ' → 我 · 任务 ' + it.taskId + (it.title ? '「' + it.title + '」' : '') + ' · 有效至 ' + localTime(it.expiresAt) + '（' + cli('handoff show ' + it.handoffId) + ' / ' + cli('handoff accept ' + it.handoffId) + '）'
  }
  const who = it.assignee ? (it.assigneeName || it.assignee) : '（未认领）'
  const why = String(it.reason || '').slice(0, 120)
  return '  · [task] ' + it.taskId + ' · 阻塞：' + why + ' — ' + it.title + '（负责 ' + who + '；负责人可处理' + (it.blockedBy ? '；由 ' + it.blockedBy + ' 标记' : '') + '；' + localTime(it.blockedAt) + '）'
}

function cmdList(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts)
  const out = L.notifyList({ actor: caller })
  if (opts.json) { console.log(JSON.stringify(out, null, 2)); return }
  const subs = out.subscriptions || []
  const subDesc = subs.length ? subs.map((s) => s.source + ' ' + (s.wake ? 'wake=true' : 'wake=false') + (s.paused ? '（已暂停）' : '')).join(' · ') : '未订阅'
  console.log('通知 · ' + (caller.nickname || caller.id) + '（' + caller.id + '） · 当前待办 ' + out.count + ' 项（' + subDesc + '）')
  if (!subs.length) {
    console.log('  还没订阅：先 ' + cli('watch add task --as ' + caller.id) + ' 或 ' + cli('watch add handoff --as ' + caller.id) + '（默认 wake=false，只看待办、不唤醒；要唤醒用 watch on <来源>）')
  }
  if (!out.items.length) console.log('  目前没有仍有效的待办。')
  else for (const it of out.items) console.log(itemLine(it))
  if (out.wake) console.log('  （本次查看已把唤醒 ' + out.wake.id + ' 标为已读：' + (STATE_ZH[out.wake.state] || out.wake.state) + '；已读不等于已处理：task 回任务板、handoff 回 handoff accept/return）')
}

function cmdShow(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts, { allowOwner: true })
  const id = String(opts.pos[0] || '').trim()
  if (!id) fail('用法：' + cli('notify show <wakeId>'))
  const w = L.notifyShow({ actor: caller, id })
  if (opts.json) { console.log(JSON.stringify({ ok: true, wake: w }, null, 2)); return }
  const sourceLabel = Array.isArray(w.sources) && w.sources.length ? w.sources.join(' / ') : (w.source || '—')
  console.log('唤醒 ' + w.id + ' [' + (STATE_ZH[w.state] || w.state) + '/' + w.state + '] · 账号 ' + w.account + ' · 来源 ' + sourceLabel)
  console.log('  目标：' + JSON.stringify(w.target) + ' · entryId ' + (w.entryId || '—'))
  console.log('  创建 ' + localTime(w.createdAt) + (w.enqueuedAt ? ' · 入队 ' + localTime(w.enqueuedAt) : '') + (w.readAt ? ' · 已读 ' + localTime(w.readAt) : '') + (w.closedAt ? ' · 关闭 ' + localTime(w.closedAt) : ''))
  if (w.error) console.log('  错误/诊断：' + w.error)
  if (w.closeReason) console.log('  关闭原因：' + w.closeReason)
  console.log('  事项（' + (w.items || []).length + '）：')
  for (const it of (w.items || [])) console.log(itemLine(it))
  console.log('  历史：' + (w.history || []).map((h) => h.action + (h.note ? '(' + h.note + ')' : '')).join(' → '))
}

function cmdSweep(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  resolveCaller(accounts, opts, { allowOwner: true })
  const out = L.sweepNotify()
  if (opts.json) { console.log(JSON.stringify(out, null, 2)); return }
  const counts = {}
  for (const r of out.results || []) counts[r.action] = (counts[r.action] || 0) + 1
  console.log('通知补查完成（' + out.at + '）：' + (out.results.length ? Object.entries(counts).map(([k, v]) => k + '=' + v).join(' ') : '没有变化'))
  for (const r of out.results || []) {
    if (r.action === 'enqueued' || r.action === 'enqueued-retry') console.log('  ✔ ' + r.account + ' 唤醒 ' + r.wakeId + ' 已入队（' + (r.entryId || '') + '）')
    else if (r.action === 'failed' || r.action === 'failed-retry') console.log('  ✖ ' + r.account + ' 唤醒 ' + r.wakeId + ' 投递失败：' + r.error)
    else console.log('  · ' + r.account + ' ' + r.action + (r.wakeId ? ' ' + r.wakeId : '') + (r.reason ? '（' + r.reason + '）' : ''))
  }
}

function cmdRetry(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const caller = resolveCaller(accounts, opts, { allowOwner: true })
  const id = String(opts.pos[0] || '').trim()
  if (!id) fail('用法：' + cli('notify retry <wakeId>'))
  const w = L.notifyRetry({ actor: caller, id })
  if (opts.json) { console.log(JSON.stringify({ ok: true, wake: w }, null, 2)); return }
  console.log('✔ 已手动重试唤醒 ' + w.id + '：已入队 ' + (w.entryId || '') + '（状态 ' + w.state + '）')
}

function explainItemLabel(it) {
  if (!it) return '?'
  return it.source === 'handoff' ? 'handoff:' + it.handoffId + '@' + it.seq : 'task:' + it.taskId + '#' + it.episode
}

function explainWakeLine(w, { open = false } = {}) {
  if (!w) return ''
  let line = '  ' + (open ? '打开 ' : '') + w.id + ' [' + (STATE_ZH[w.state] || w.state) + '/' + w.state + '] · 来源 ' + (w.source || '—') + ' · ' + (w.items || []).length + ' 项'
  if (w.failureKind) {
    line += ' · 失败分类 ' + w.failureKind + (w.failureCategory ? '/' + w.failureCategory : '') +
      '（' + (FAILURE_KIND_ZH[w.failureKind] || w.failureKind) +
      (w.failureCategory ? '；' + (FAILURE_CAT_ZH[w.failureCategory] || w.failureCategory) : '') + '）'
  }
  if (w.retryCount) line += ' · retryCount=' + w.retryCount
  if (w.nextAttemptAt) line += ' · nextAttemptAt=' + localTime(w.nextAttemptAt)
  if (w.readAt) line += ' · 已读 ' + localTime(w.readAt)
  if (w.closedAt) line += ' · 关闭 ' + localTime(w.closedAt) + (w.closeReason ? '（' + w.closeReason + '）' : '')
  if (w.items && w.items.length) line += ' · ' + w.items.map(explainItemLabel).join(' ')
  return line
}

function explainReasonText(r) {
  const s = String(r || '')
  if (!s) return '—'
  const map = {
    'no-subscriptions': '没有订阅',
    'subscription-not-waking': '订阅未开唤醒或已暂停',
    'no-valid-items': '没有有效待办',
    'already-known': '有效项都已确认过',
    manual: '明确失败按 manual 停住（不自动重试）',
    backoff: '退避未到期',
    idle: '目标空闲',
    'read-watch': '读不了订阅数据',
    'read-board': '读不了任务板',
  }
  if (map[s]) return map[s] + '（' + s + '）'
  if (s.startsWith('not-idle:')) {
    const st = s.slice('not-idle:'.length)
    return '目标当前不空闲/冷却（' + (TARGET_STATE_ZH[st] || st) + '；' + s + '）'
  }
  if (s.startsWith('open-wake-')) return '已有打开唤醒（' + s.slice('open-wake-'.length) + '）'
  return s
}

function cmdExplain(accounts, argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  if (opts.pos.length) fail('用法：' + cli('notify explain [--json]'))
  const caller = resolveCaller(accounts, opts) // 仅成员账号本人；不给主人/机器人看别人
  const out = L.notifyExplain({ actor: caller })
  if (opts.json) {
    console.log(JSON.stringify(out, null, 2))
    if (!out.ok) process.exitCode = 1
    return
  }
  console.log('通知只读诊断 · ' + (caller.nickname || caller.id) + '（' + caller.id + '） · ' + localTime(out.at))
  console.log('  （当前快照预测：不 sweep、不改 known/seen/wake、不入队、不投递；与真实投递不同）')
  console.log('  （不含尚未应用的桥回执及 claimed 恢复；--as 是现有本地账号选择，不是身份鉴权）')
  if (!out.ok) {
    console.log('  ✖ ' + ((out.error && out.error.message) || '读不了数据'))
    process.exitCode = 1
    return
  }
  for (const source of ['task', 'handoff']) {
    const s = out.sources[source]
    console.log('  ' + source.padEnd(7) + ' ' + (s.subscribed ? '已订阅' : '未订阅') +
      ' · wake=' + (s.wake ? 'true' : 'false') + (s.subscribed ? ' · ' + (s.paused ? '已暂停' : '未暂停') : '') +
      ' · 有效 ' + s.valid + ' / 可见 ' + s.visible + ' / 可唤醒 ' + s.remindable + ' / 待提醒 ' + s.fresh + '（已确认 ' + s.known + '）')
  }
  console.log('  总计：有效 ' + out.totals.valid + ' / 可见 ' + out.totals.visible + ' / 可唤醒 ' + out.totals.remindable + ' / 待提醒 ' + out.totals.fresh + '（已确认 ' + out.totals.known + '）')
  if (out.wakes.open) console.log(explainWakeLine(out.wakes.open, { open: true }))
  else console.log('  打开唤醒：无')
  if (out.wakes.recent.length) for (const w of out.wakes.recent) console.log(explainWakeLine(w))
  else console.log('  最近已结束唤醒：无')
  const tg = out.target
  let tline = '  目标：' + (tg.kind || '—') + ' · ' + (TARGET_STATE_ZH[tg.state] || tg.state) + ' [' + tg.state + ']'
  if (tg.cooldownRemainingMs !== null && tg.cooldownRemainingMs !== undefined) {
    tline += ' · 冷却剩余 ' + Math.ceil(tg.cooldownRemainingMs / 1000) + ' 秒'
  }
  console.log(tline)
  const d = out.decision
  console.log('  判断：' + (DECISION_ZH[d.action] || d.action) + '（' + d.action + '） · wouldAttemptDelivery=' + d.wouldAttemptDelivery)
  console.log('  原因：' + explainReasonText(d.reason))
  if (d.reasons && d.reasons.length) console.log('  依据：' + d.reasons.join(' / '))
  if (d.retryAt) console.log('  下次自动重试：' + localTime(d.retryAt))
  if (d.wouldUpdateItems) console.log('  注意：打开唤醒的事项列表与当前快照不同；若 sweep 会先更新 items（不会因此重复投递）')
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0) }
const accounts = loadAccounts()
const rest = argv.slice(1)
try {
  if (sub === 'list' || sub === 'ls') cmdList(accounts, rest)
  else if (sub === 'show') cmdShow(accounts, rest)
  else if (sub === 'sweep' || sub === 'tick') cmdSweep(accounts, rest)
  else if (sub === 'retry') cmdRetry(accounts, rest)
  else if (sub === 'explain') cmdExplain(accounts, rest)
  else fail('不认识的 notify 子命令：' + sub + '\n用 ' + cli('notify help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

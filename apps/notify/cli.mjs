#!/usr/bin/env node
// Agents 前端 · 通知中心（notify）—— task blocked / handoff 邀请 / review 待复核；目标 DSH / Codex / Qwen / Antigravity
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
  '通知中心 notify —— AgentsFront（来源：task blocked / handoff 邀请 / review 待复核；目标：DSH 主会话 / Codex 线程 / Qwen / Antigravity / OpenCode 桥）',
  '',
  '用法：' + cli('notify <命令> [参数]'),
  '',
  '常规用法：',
  '  list [--json]             拉取当前有效待办（读取即确认已读；已读≠处理完，不代替 handoff accept）',
  '  show <wakeId> [--json]    看一次唤醒的详情（账号本人或主人；只读）',
  '  sweep [--json]            手动补查一次（clock 每 15 秒也会跑）',
  '  retry <wakeId> [--json]   手动重试明确失败的唤醒（本人或主人；锁内重查；不恢复暂停订阅）',
  '  explain [--json]          只读诊断：订阅/有效项/忙闲/冷却，以及若此刻 sweep 会否尝试投递',
  '  stats [--days N] [--json] 只读统计：按账号/本地日的尝试、成功入队、失败分类、未知、已读、关闭、暂缓',
  '',
  '先记住：',
  '  - 默认不唤醒（wake=false）；watch 按来源单独开启；原应用管红点，notify 不新增未读；微信机器人不用。',
  '  - 同一账号跨来源最多一个打开唤醒；已入队或结果未知不自动重发；--as 是本地账号选择，不是身份鉴权。',
  '  - 边界与细节（唤醒/去重、失败分类与重试、claimed/pendingPull、explain/stats 口径、数据）：',
  '      ' + cli('notify help detail'),
  '',
  '数据：data/notify/state.json · 锁 data/notify/notify.lock',
].join('\n')

const HELP_DETAIL = [
  '通知中心 notify · 边界与细节',
  '',
  '唤醒与去重：',
  '  - 默认 wake=false（watch 按来源明确开启才允许唤醒；task --wake 不继承到 handoff/review）；原应用（任务板/交接单/审查）管红点，notify 不新增未读。',
  '  - 写后立即评估；入队前重查订阅/有效项/忙闲；同一账号跨来源最多一个打开唤醒（合并，不重复叫醒）；自交接只留 handoff 红点、不唤醒不并入。',
  '  - 快照冲突/过期不算有效项（红点仍按 handoff 规则）；handoff 过期红点自然消失；review 只提醒待复核（pending）且仍可见的问题，reviewId+seq 去重（重新提交产生新 seq）。',
  '  - 已入队或结果未知不自动重发；忙闲缺失/过期=未知（不唤醒，等补查）；serve/status 只读。',
  '',
  '失败分类与重试：',
  '  - 明确欠费/硬额度/权限/参数/未知错误 → failed(manual)（优先于限流；通用 Access denied 不判欠费），等 notify retry。',
  '  - 仅可恢复的速率限制按 Retry-After/剩余冷却（等待字段先与 400/401/403 分类分离；仅完整数值+秒/ms 单位，非法/不支持回退 60s，超大值上限 1h），缺有效等待值至少退避 60s。',
  '  - 明确未投递的临时故障退避 60s/5m/15m/30m + 抖动，重试 4 次后第 5 次失败转 manual；held/结果未知/回复送达失败不算未投递。',
  '  - 重试先锁内落盘 claimed+本次唯一 entryId/尝试时间/目标再入队（wakeId 稳定、retryCount 保留）；中断后只认本次 inbox 精确证据，无法确认→unknown 不重发；旧回执不串用。',
  '',
  'list / sweep / claimed / pendingPull：',
  '  - notify list 不改 handoff 未读游标、不接手；list 读取即确认：把当前打开的唤醒标为已读，并确认已展示事项（已读≠处理完；不代替 handoff accept）。',
  '  - notify list 遇到 claimed：当前 entryId 有 inbox 证据先恢复 enqueued 再标已读；无证据不标已读/不猜入队，保留 claimed+deliveryUncertain+pendingPull（最近展示快照）；sweep 先结算已展示标记（证据到→read；到期无证据→按已展示终结旧 wake，不自动重投 A），再合并新项；未决不覆盖旧 items。',
  '  - list 与 sweep 共用桥回执判定：已有有效“未投递”失败先记 failed（pending 且失败→displayed-delivery-failed、不标 read），不靠 read 绕过。',
  '',
  'explain / stats（只读）：',
  '  - explain 是只读快照（readOnly=true、deliveryAttempted=false；仅本人）：包含 task/handoff/review 各自订阅与有效/待提醒数量、打开/最近唤醒与失败分类、忙闲/冷却，以及「若此刻 sweep 会不会尝试投递」的预测；不含尚未应用的桥回执及 claimed 恢复；pendingPull 未决时预测等待已有打开唤醒（实际 sweep 冻结旧 items，不预测更新/关闭）；--as 是现有本地账号选择（非身份鉴权）；不 sweep、不改 known/seen/wake、不发消息、不写任何文件、不调 CLI、不露原始报错；预测不等于实际已投递。',
  '  - stats 是只读统计：成员=本人，主人 --as owner=当前账号表无 kind 成员；默认最近 7 天（1–90）；优先 state.metrics（原分类；忙/冷却暂缓只在自动评估计，手动 retry 被拒不计），未标记 counted 的旧 history/旧写者事件补计；无 metrics 回退 history（每唤醒最多 50 条、最多 300 条唤醒；v0.4.0 前重试可能缺 claimed；旧 failed 按当前规则重建）；非法日期键只报 invalid-date、合计溢出夹值、写侧溢出夹值、分类合计与总数不一致只标 *-sum-mismatch（不覆盖原分类）；按本地日桶、不承诺精确 as-of；读 accounts 账号表决定范围；不写状态、不读私聊、不露原始报错；--as 是本地账号选择，不是身份鉴权。',
  '',
  '数据与投递：',
  '  - 数据 data/notify/state.json；锁 data/notify/notify.lock；唤醒经 dsh-collab inbox 投到账号的 DSH 主会话、Codex 线程或 Qwen/Antigravity/OpenCode 桥（不写私聊记录）。',
  '  - OpenCode 通知仅单向送达，不能自动执行 notify list；收件人需自己运行 notify list 查看事项并确认已读（已读≠处理完）。',
].join('\n')

const BOOL = new Set(['json', 'help'])
const SINGLE = new Set(['as'])
const STATS_SINGLES = new Set(['as', 'days'])
function parseOpts(argv, { singles = SINGLE } = {}) {
  const out = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a)
    if (m) {
      const name = m[1]; let val = m[2]
      if (BOOL.has(name)) { if (val !== undefined) fail('--' + name + ' 不带值。'); out[name] = true; continue }
      if (singles.has(name)) {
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
  if (it && it.source === 'review') {
    return '  · [review] ' + it.reviewId + '@' + it.seq + ' · 待复核：' + (it.title || '') +
      (it.taskId ? ' · 任务 ' + it.taskId : '') + (it.projectId ? ' · 项目 ' + it.projectId : '') +
      '（' + cli('review show ' + it.reviewId) + ' / ' + cli('review pass ' + it.reviewId + ' --seq ' + it.seq + ' --note "<复核结果>"') + '）'
  }
  const who = it.assignee ? (it.assigneeName || it.assignee) : '（未认领）'
  const why = String(it.reason || '').slice(0, 120)
  return '  · [task] ' + it.taskId + ' · 阻塞：' + why + ' — ' + it.title + '（负责 ' + who + '；负责人可处理' + (it.blockedBy ? '；由 ' + it.blockedBy + ' 标记' : '') + '；' + localTime(it.blockedAt) + '）'
}

function cmdList(argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const accounts = loadAccounts()
  const caller = resolveCaller(accounts, opts)
  const out = L.notifyList({ actor: caller })
  if (opts.json) { console.log(JSON.stringify(out, null, 2)); return }
  const subs = out.subscriptions || []
  const subDesc = subs.length ? subs.map((s) => s.source + ' ' + (s.wake ? 'wake=true' : 'wake=false') + (s.paused ? '（已暂停）' : '')).join(' · ') : '未订阅'
  console.log('通知 · ' + (caller.nickname || caller.id) + '（' + caller.id + '） · 当前待办 ' + out.count + ' 项（' + subDesc + '）')
  if (!subs.length) {
    console.log('  还没订阅：先 ' + cli('watch add task --as ' + caller.id) + '、' + cli('watch add handoff --as ' + caller.id) + ' 或 ' + cli('watch add review --as ' + caller.id) + '（默认 wake=false，只看待办、不唤醒；要唤醒用 watch on <来源>）')
  }
  if (!out.items.length) console.log('  目前没有仍有效的待办。')
  else for (const it of out.items) console.log(itemLine(it))
  if (out.wake) {
    if (out.wake.state === 'read') {
      console.log('  （本次查看已把唤醒 ' + out.wake.id + ' 标为已读：' + (STATE_ZH[out.wake.state] || out.wake.state) + '；已读不等于已处理：task 回任务板、handoff 回 handoff accept/return、review 回 review pass/reopen）')
    } else if (out.wake.state === 'claimed') {
      console.log('  （打开唤醒 ' + out.wake.id + ' 仍为 ' + (STATE_ZH[out.wake.state] || out.wake.state) + '：暂无本次投递证据，未标已读、不猜入队；等下一次补查恢复 enqueued 或转 unknown）')
    } else {
      console.log('  （唤醒 ' + out.wake.id + ' 状态：' + (STATE_ZH[out.wake.state] || out.wake.state) + '；本次未标为已读，不会自动重发）')
    }
  }
}

function cmdShow(argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const accounts = loadAccounts()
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

function cmdSweep(argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const accounts = loadAccounts()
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

function cmdRetry(argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const accounts = loadAccounts()
  const caller = resolveCaller(accounts, opts, { allowOwner: true })
  const id = String(opts.pos[0] || '').trim()
  if (!id) fail('用法：' + cli('notify retry <wakeId>'))
  const w = L.notifyRetry({ actor: caller, id })
  if (opts.json) { console.log(JSON.stringify({ ok: true, wake: w }, null, 2)); return }
  console.log('✔ 已手动重试唤醒 ' + w.id + '：已入队 ' + (w.entryId || '') + '（状态 ' + w.state + '）')
}

function explainItemLabel(it) {
  if (!it) return '?'
  if (it.source === 'handoff') return 'handoff:' + it.handoffId + '@' + it.seq
  if (it.source === 'review') return 'review:' + it.reviewId + '@' + it.seq
  return 'task:' + it.taskId + '#' + it.episode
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

function cmdExplain(argv) {
  const opts = parseOpts(argv)
  if (opts.help) { console.log(HELP); return }
  const accounts = loadAccounts()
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
  for (const source of ['task', 'handoff', 'review']) {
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

function statsCountsText(c) {
  let s = '尝试 ' + c.attempts + (c.retries ? '（重试 ' + c.retries + '）' : '') +
    ' · 成功入队 ' + c.enqueued + ' · 失败 ' + c.failed
  const classes = Object.entries(c.failedByClass || {})
  if (classes.length) s += '（' + classes.map(([k, v]) => k + ' ' + v).join('、') + '）'
  s += ' · 未知 ' + c.unknown + ' · 已读 ' + c.read + ' · 关闭 ' + c.closed
  s += ' · 暂缓 ' + (Number(c.deferred) || 0)
  const reasons = Object.entries(c.deferredByReason || {})
  if (reasons.length) s += '（' + reasons.map(([k, v]) => k + ' ' + v).join('、') + '）'
  return s
}

function cmdStats(argv) {
  const opts = parseOpts(argv, { singles: STATS_SINGLES })
  if (opts.help) { console.log(HELP); return }
  const accounts = loadAccounts()
  if (opts.pos.length) fail('用法：' + cli('notify stats [--days 7] [--json]'))
  const caller = resolveCaller(accounts, opts, { allowOwner: true })
  let days = L.STATS_DEFAULT_DAYS
  if (opts.days !== undefined) {
    const raw = String(opts.days).trim()
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > L.STATS_MAX_DAYS) {
      fail('--days 只能是 1–' + L.STATS_MAX_DAYS + ' 的整数（默认 ' + L.STATS_DEFAULT_DAYS + '）。')
    }
    days = Number(raw)
  }
  const out = L.notifyStats({ actor: caller, days })
  if (opts.json) {
    console.log(JSON.stringify(out, null, 2))
    if (!out.ok) process.exitCode = 1
    return
  }
  console.log('通知只读统计 · ' + (caller.nickname || caller.id) + '（' + caller.id + '） · ' +
    (out.scope === 'all-members' ? '主人汇总当前成员' : '仅本人') +
    ' · 最近 ' + out.range.days + ' 天（' + out.range.from + '..' + out.range.to + ' 本地日）')
  console.log('  （不写状态、不读私聊、不输出原始报错；来源 state.json 的 metrics + 未标记 history；读 accounts 账号表决定范围）')
  if (!out.ok) {
    console.log('  ✖ ' + ((out.error && out.error.message) || '读不了数据'))
    process.exitCode = 1
    return
  }
  let empty = 0
  for (const a of out.accounts) {
    const dates = Object.keys(a.days).sort()
    if (!dates.length) { empty++; continue }
    console.log('  ' + (a.nickname || a.id) + '（' + a.id + '）')
    for (const date of dates) console.log('    ' + date + '  ' + statsCountsText(a.days[date]))
    console.log('    合计      ' + statsCountsText(a.totals))
  }
  if (empty) {
    if (out.accounts.length <= 1) console.log('  最近 ' + out.range.days + ' 天没有记录。')
    else console.log('  无记录：' + out.accounts.filter((a) => !Object.keys(a.days).length).map((a) => (a.nickname || a.id) + '（' + a.id + '）').join('、'))
  }
  if (out.scope === 'all-members') console.log('  全部合计：' + statsCountsText(out.totals))
  if (out.metricsDegraded && out.metricsDegraded.length) {
    const spots = out.metricsDegraded.map((d) => (d.account || 'metrics') + (d.date ? '/' + d.date : '')).slice(0, 5).join('、')
    console.log('  覆盖不全：' + out.metricsDegraded.length + ' 个 metrics 位置异常（' + spots + (out.metricsDegraded.length > 5 ? ' …' : '') + '）；坏值已隔离，仅计入可读数值。')
  }
  if (out.metricsStartedAt || out.metricsStartedAtUnknown) {
    const started = out.metricsStartedAt || '未知'
    console.log('  说明：优先用 state.metrics 持久化计数（失败按原分类；忙/冷却暂缓只统计自动评估，手动 retry 被拒不计；记录起始 ' + started + '）；未标记 counted 的旧 history/旧写者事件补计；对 counted history 做下界核对（持久不足取 max+未标记，缺桶补回并标 metrics-below-history）；无可用 metrics 时回退全部 history（初始预领取 statsExclude 永不计）；非法日期键只报 invalid-date；合计溢出夹到 MAX_SAFE_INTEGER 标 overflow；写侧 +1 溢出同样夹值并标降级；分类合计与总数不一致标 *-sum-mismatch（不覆盖原分类）；旧 history 最多 ' + out.limits.historyMaxPerWake + ' 条/唤醒、' + out.limits.wakesMax + ' 条唤醒，且 v0.4.0 之前的重试可能未写 claimed history，旧日期 attempts 可能偏低；旧 failed 按当前规则从 history note 重建，不输出原文；按本地日桶、不承诺精确 as-of。')
  } else {
    console.log('  说明：尚无可用持久化计数（metrics）；全部按 state.json 保留的 history 回退（最多 ' + out.limits.historyMaxPerWake + ' 条/唤醒、' + out.limits.wakesMax + ' 条唤醒；初始预领取 statsExclude 不计；忙/冷却暂缓未记录；v0.4.0 之前的重试可能未写 claimed history，attempts 可能偏低；失败分类按当前规则从 history note 重建，不输出原文）；按本地日桶、不承诺精确 as-of。')
  }
  console.log('  --as 是现有本地账号选择，不是身份鉴权。')
}

const argv = process.argv.slice(2)
const sub = argv[0]
if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { console.log(argv[1] === 'detail' ? HELP_DETAIL : HELP); process.exit(0) }
const rest = argv.slice(1)
try {
  if (sub === 'list' || sub === 'ls') cmdList(rest)
  else if (sub === 'show') cmdShow(rest)
  else if (sub === 'sweep' || sub === 'tick') cmdSweep(rest)
  else if (sub === 'retry') cmdRetry(rest)
  else if (sub === 'explain') cmdExplain(rest)
  else if (sub === 'stats') cmdStats(rest)
  else fail('不认识的 notify 子命令：' + sub + '\n用 ' + cli('notify help') + ' 看用法。')
} catch (e) { fail(e && e.message ? e.message : String(e)) }

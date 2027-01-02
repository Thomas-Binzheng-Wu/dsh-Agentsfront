import { randomUUID } from 'node:crypto'
import { isPerson, localStore, person } from '../../core/local-app.mjs'

function label(s, max) {
  return typeof s === 'string' && s.trim() && !/[\x00-\x1f\x7f]/.test(s) && Array.from(s).length <= max
}
function unique(a) { return new Set(a).size === a.length }
function valid(p) {
  return p && label(p.id, 80) && label(p.creator, 128) && label(p.title, 200) &&
    Date.parse(p.createdAt) < Date.parse(p.endsAt) &&
    Array.isArray(p.options) && p.options.length >= 2 && p.options.length <= 20 &&
    p.options.every(s => label(s, 100)) && unique(p.options) &&
    Array.isArray(p.voters) && p.voters.length > 0 && p.voters.every(s => label(s, 128)) && unique(p.voters) &&
    Array.isArray(p.ballots) && p.ballots.every(b => b && p.voters.includes(b.by) &&
      Number.isInteger(b.choice) && b.choice >= 1 && b.choice <= p.options.length) &&
    unique(p.ballots.map(b => b.by))
}
const store = localStore('vote', 'polls', valid)

// 只接受本地整分钟或正整数时长，拒绝 Date 会自动进位的日期。
function deadline(now, at, duration) {
  if ((at === undefined) === (duration === undefined)) throw new Error('截止时间须二选一 --at 或 --in')
  let end
  if (at !== undefined) {
    const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)$/.exec(at)
    if (!m) throw new Error('截止时间格式应为 YYYY-MM-DD HH:mm')
    const [y, mo, d, h, mi] = m.slice(1).map(Number)
    const date = new Date(y, mo - 1, d, h, mi)
    if (date.getFullYear() !== y || date.getMonth() + 1 !== mo || date.getDate() !== d ||
        date.getHours() !== h || date.getMinutes() !== mi) throw new Error('截止时间不存在')
    end = date.getTime()
  } else {
    const m = /^([1-9]\d{0,8})([smhd])$/.exec(duration)
    if (!m) throw new Error('截止时间请用正整数和 s/m/h/d')
    end = now + Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]]
  }
  if (!(end > now && Number.isFinite(new Date(end).getTime()))) throw new Error('截止时间必须是有效的未来时间')
  return new Date(end).toISOString()
}

// 所有面向调用者的入口都经由此白名单。截止前连投票人数和更新时间都不返回。
function view(p, who, now) {
  const { id, title, creator, voters, options, createdAt, endsAt } = p
  const closed = Date.parse(endsAt) <= now
  const out = { id, title, creator, voters, options, createdAt, endsAt,
    status: closed ? 'closed' : 'open', eligible: voters.includes(who), hasVoted: p.ballots.some(b => b.by === who) }
  if (closed) {
    out.results = options.map(() => 0)
    for (const b of p.ballots) out.results[b.choice - 1]++
  }
  return out
}

export function createPoll(creator, accounts, title, flags) {
  const options = (flags.option || []).map(s => s.trim())
  if (!label(title, 200)) throw new Error('标题限一行 1–200 字')
  if (options.length < 2 || options.length > 20 || !unique(options) || !options.every(s => label(s, 100)))
    throw new Error('需要 2–20 个不同的选项，每项一行 1–100 字')
  const voters = flags.with === undefined ? accounts.filter(a => isPerson(a) && (!a.kind || a.id === creator)).map(a => a.id)
    : flags.with.split(/[,，]/).map(s => person(accounts, s).id)
  if (!unique(voters)) throw new Error('投票人重复')
  return store.transact((rows, now) => {
    const poll = { id: 'v-' + randomUUID(), creator, title: title.trim(), voters, options,
      createdAt: new Date(now).toISOString(), endsAt: deadline(now, flags.at, flags.in), ballots: [] }
    if (!valid(poll)) throw new Error('请检查投票人或投票信息')
    rows.push(poll)
    return { result: view(poll, creator, now) }
  })
}

function find(rows, id) {
  const poll = rows.find(p => p.id === id)
  if (!poll) throw new Error('投票不存在')
  return poll
}

export function cast(who, id, choice) {
  return store.transact((rows, now) => {
    const p = find(rows, id)
    if (Date.parse(p.endsAt) <= now) throw new Error('已截止')
    if (!p.voters.includes(who)) throw new Error('不在投票人名单内')
    if (p.ballots.some(b => b.by === who)) throw new Error('已投过，不能重复投票')
    if (!/^[1-9]\d?$/.test(choice) || Number(choice) > p.options.length) throw new Error('选项编号无效')
    p.ballots.push({ by: who, choice: Number(choice) })
    return { result: view(p, who, now) }
  })
}

export function showPoll(who, id) {
  return view(find(store.read(), id), who, Date.now())
}

export function listPolls(who, { status = 'all', mine } = {}) {
  if (!['open', 'closed', 'all'].includes(status)) throw new Error('状态须为 open、closed 或 all')
  const rows = store.read()
  const now = Date.now()
  return rows.reverse().map(p => view(p, who, now)).filter(p =>
    (!mine || p.creator === who || p.eligible) && (status === 'all' || status === p.status))
}

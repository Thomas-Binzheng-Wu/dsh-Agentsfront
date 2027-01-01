// apps/meeting/lib.mjs —— 会议室（限定议题/参与者/轮次，散会汇总分歧与待办；2027-01-01）
// 数据 data/meeting/{meetings.json, seen.json, meeting.lock/}
// 所有 Agent/主人可看；只有列出的参与者能 say/todo；创建者或主人可 close；close 后不可再发言。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_ROOT } from '../../core/paths.mjs'
import { acquireLock, releaseLock } from '../../core/lock.mjs'

export const MEETING_DIR = path.join(DATA_ROOT, 'meeting')
export const MEETINGS_PATH = path.join(MEETING_DIR, 'meetings.json')
export const SEEN_PATH = path.join(MEETING_DIR, 'seen.json')
export const LOCK_DIR = path.join(MEETING_DIR, 'meeting.lock')
export const MAX_TITLE_CHARS = 200
export const MAX_TEXT_CHARS = 4000
export const MAX_AGENDA = 20
export const MAX_AGENDA_ITEM_CHARS = 200
export const MAX_PARTICIPANTS = 20
export const MAX_ROUNDS = 10
export const MAX_ENTRIES = 500
export const MAX_TODOS = 100
export const MAX_TODO_CHARS = 1000
export const MAX_MEETINGS = 1000
export const STANCES = ['agree', 'disagree', 'concern', 'info']
export const STANCE_ZH = { agree: '同意', disagree: '反对', concern: '顾虑', info: '说明' }
export const MEETING_STATUSES = ['open', 'closed']
export const MEETING_STATUS_ZH = { open: '进行中', closed: '已散会' }
const ID_RE = /^m-[a-z0-9]+-[a-z0-9]+$/
const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

export function parseMeetingRef(raw) {
  let s = String(raw ?? '').trim()
  if (/^(?:meeting|meet):/i.test(s)) s = s.replace(/^(?:meeting|meet):/i, '')
  return ID_RE.test(s) ? s : null
}
export function emptyStore() { return { version: 1, seq: 0, meetings: [] } }
export function readStore() {
  let raw
  try { raw = fs.readFileSync(MEETINGS_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return { store: emptyStore(), error: null, missing: true }
    return { store: null, error: '读不了会议室数据：' + ((e && e.message) || e) }
  }
  let j
  try { j = JSON.parse(raw) } catch { return { store: null, error: '会议室数据不是合法 JSON：' + MEETINGS_PATH } }
  if (!j || typeof j !== 'object' || !Array.isArray(j.meetings)) return { store: null, error: '会议室数据格式不对：' + MEETINGS_PATH }
  if (!Number.isFinite(Number(j.seq))) j.seq = j.meetings.reduce((n, m) => Math.max(n, Number(m && m.seq) || 0), 0)
  return { store: j, error: null }
}
export function readSeen() {
  try {
    const j = JSON.parse(fs.readFileSync(SEEN_PATH, 'utf8'))
    return j && typeof j === 'object' && j.accounts && typeof j.accounts === 'object' ? j.accounts : {}
  } catch { return {} }
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
}
export function saveStore(store, seen) {
  fs.mkdirSync(MEETING_DIR, { recursive: true })
  writeJsonAtomic(MEETINGS_PATH, store)
  if (seen) writeJsonAtomic(SEEN_PATH, { version: 1, accounts: seen })
}
export function mutateStore(fn) {
  fs.mkdirSync(MEETING_DIR, { recursive: true })
  const token = acquireLock(LOCK_DIR, 8000)
  if (!token) throw new Error('会议室被占用（meeting.lock 8 秒没拿到），稍后再试')
  try {
    const { store, error } = readStore()
    if (error) throw new Error(error)
    const seen = readSeen()
    const out = fn(store, seen)
    saveStore(store, seen)
    return out
  } finally { try { releaseLock(LOCK_DIR, token) } catch { } }
}

export function findMeeting(store, id) { return (store.meetings || []).find((m) => m && m.id === id) || null }
export function sortMeetings(list) {
  return [...list].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0) || String(a.id).localeCompare(String(b.id)))
}
export function isParticipant(m, accountId) { return !!m && Array.isArray(m.participants) && m.participants.includes(accountId) }
// 未读：我参与的会议有新进展（meeting.seq > 我的游标）；我自己的写入会把游标推进到当前 seq。
export function unreadMeetings(meetings, seen, accountId) {
  const cur = seen && seen[accountId] && typeof seen[accountId] === 'object' && !Array.isArray(seen[accountId]) ? seen[accountId] : {}
  return (meetings || []).filter((m) => m && isParticipant(m, accountId) && (Number(m.seq) || 0) > (Number(cur[m.id]) || 0))
}
// 写入只推进“这场会议、这个账号”的已读位置；不影响该账号在其它会议里的未读。
function markSeen(seen, accountId, meetingId, seq) {
  if (!seen || typeof seen !== 'object') return
  if (!seen[accountId] || typeof seen[accountId] !== 'object' || Array.isArray(seen[accountId])) seen[accountId] = {}
  const prev = Number(seen[accountId][meetingId]) || 0
  if (prev < (Number(seq) || 0)) seen[accountId][meetingId] = Number(seq) || 0
}
function bumpSeq(store) { store.seq = (Number(store.seq) || 0) + 1; return store.seq }
function newMeetingId(store) {
  for (let n = 0; n < 50; n++) {
    const id = 'm-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
    if (!store.meetings.some((m) => m && m.id === id)) return id
  }
  throw new Error('生成会议 id 失败，请重试')
}
function checkRequired(raw, label, max) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(label + '不能为空。')
  if (Array.from(s).length > max) throw new Error(label + '太长了（最多 ' + max + ' 字）。')
  return s
}
function checkOptional(raw, label, max) {
  const s = raw === undefined || raw === null ? '' : String(raw).trim()
  if (Array.from(s).length > max) throw new Error(label + '太长了（最多 ' + max + ' 字）。')
  return s
}
function normalizeAgenda(list) {
  const out = []
  for (const raw of (list || [])) {
    const s = String(raw ?? '').trim()
    if (!s) throw new Error('议题不能为空。')
    if (Array.from(s).length > MAX_AGENDA_ITEM_CHARS) throw new Error('议题太长了（每个最多 ' + MAX_AGENDA_ITEM_CHARS + ' 字）。')
    out.push(s)
  }
  if (!out.length) throw new Error('至少要有一个议题（--agenda）。')
  if (out.length > MAX_AGENDA) throw new Error('议题太多了（最多 ' + MAX_AGENDA + ' 个）。')
  return out
}
function normalizeParticipants(list) {
  const out = []
  for (const raw of (list || [])) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    if (!ACCOUNT_ID_RE.test(s)) throw new Error('参与者账号格式不对：' + s)
    if (!out.includes(s)) out.push(s)
  }
  if (!out.length) throw new Error('至少需要一个参与者。')
  if (out.length > MAX_PARTICIPANTS) throw new Error('参与者太多了（最多 ' + MAX_PARTICIPANTS + ' 个）。')
  return out
}
export function normalizeRounds(raw) {
  if (raw === undefined || raw === null || raw === '') return 1
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > MAX_ROUNDS) throw new Error('轮次只能是 1–' + MAX_ROUNDS + ' 的整数。')
  return n
}
export function normalizeStance(raw) {
  const s = raw === undefined || raw === null || raw === '' ? 'info' : String(raw).trim().toLowerCase()
  if (!STANCES.includes(s)) throw new Error('立场只能是 agree / disagree / concern / info。')
  return s
}
function parseTopic(meeting, raw) {
  const n = Number(raw)
  const agenda = Array.isArray(meeting.agenda) ? meeting.agenda : []
  if (!Number.isInteger(n) || n < 1 || n > agenda.length) throw new Error('议题序号只能是 1–' + agenda.length + ' 的整数（见会议议题）。')
  return n
}
function parseRound(meeting, raw) {
  if (raw === undefined || raw === null || raw === '') return 1
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > (Number(meeting.rounds) || 1)) throw new Error('轮次只能是 1–' + (Number(meeting.rounds) || 1) + ' 的整数。')
  return n
}

export function createMeeting(store, seen, { actor, title, note = '', agenda = [], participants = [], rounds = 1, now = Date.now() }) {
  if ((store.meetings || []).length >= MAX_MEETINGS) throw new Error('会议室满了（最多 ' + MAX_MEETINGS + ' 场）。')
  const t = checkRequired(title, '标题', MAX_TITLE_CHARS)
  const nt = checkOptional(note, '备注', MAX_TEXT_CHARS)
  const ag = normalizeAgenda(agenda)
  const r = normalizeRounds(rounds)
  if (!actor || !actor.id) throw new Error('缺少创建者。')
  const ps = normalizeParticipants([actor.id, ...(participants || [])])
  const at = new Date(now).toISOString()
  const seq = bumpSeq(store)
  const id = newMeetingId(store)
  const byName = actor.nickname || actor.id
  const meeting = {
    id, seq, title: t, note: nt, agenda: ag, participants: ps, rounds: r,
    status: 'open', createdBy: actor.id, createdByName: byName, createdAt: at, updatedAt: at,
    closedAt: null, closedBy: null, closedByName: null, summary: '',
    entries: [], todos: [],
    history: [{ at, by: actor.id, byName, action: 'create' }],
  }
  store.meetings.push(meeting)
  markSeen(seen, actor.id, id, seq)
  return meeting
}

export function addEntry(store, seen, { actor, id, topic, round = 1, stance = 'info', text, now = Date.now() }) {
  const m = findMeeting(store, id)
  if (!m) throw new Error('找不到会议：' + id + '（meeting list 看）')
  if (m.status !== 'open') throw new Error('会议 ' + id + ' 已散会，不能再发言。')
  if (!isParticipant(m, actor.id)) throw new Error('只有会议参与者能发言（' + id + ' 的参与者：' + (Array.isArray(m.participants) ? m.participants.join('、') : '') + '）')
  const tp = parseTopic(m, topic)
  const rd = parseRound(m, round)
  const st = normalizeStance(stance)
  const tx = checkRequired(text, '发言', MAX_TEXT_CHARS)
  if (!Array.isArray(m.entries)) m.entries = []
  if (m.entries.length >= MAX_ENTRIES) throw new Error('发言条数已达上限（' + MAX_ENTRIES + ' 条）。')
  const at = new Date(now).toISOString()
  const seq = bumpSeq(store)
  m.seq = seq; m.updatedAt = at
  const entry = { at, round: rd, topic: tp, by: actor.id, byName: actor.nickname || actor.id, stance: st, text: tx }
  m.entries.push(entry)
  if (!Array.isArray(m.history)) m.history = []
  m.history.push({ at, by: actor.id, byName: actor.nickname || actor.id, action: 'say', note: '第 ' + rd + ' 轮 · 议题 ' + tp + ' · ' + st })
  markSeen(seen, actor.id, m.id, seq)
  return { meeting: m, entry }
}

export function addTodo(store, seen, { actor, id, text, topic = null, to = null, toName = null, now = Date.now() }) {
  const m = findMeeting(store, id)
  if (!m) throw new Error('找不到会议：' + id + '（meeting list 看）')
  if (m.status !== 'open') throw new Error('会议 ' + id + ' 已散会，不能再加待办。')
  if (!isParticipant(m, actor.id)) throw new Error('只有会议参与者能加待办（' + id + ' 的参与者：' + (Array.isArray(m.participants) ? m.participants.join('、') : '') + '）')
  const tx = checkRequired(text, '待办', MAX_TODO_CHARS)
  let tp = null
  if (topic !== null && topic !== undefined && topic !== '') tp = parseTopic(m, topic)
  if (to !== null && to !== undefined) {
    const toId = String(to).trim()
    if (!ACCOUNT_ID_RE.test(toId)) throw new Error('待办负责人账号格式不对：' + toId)
    if (!toName) toName = toId
  }
  if (!Array.isArray(m.todos)) m.todos = []
  if (m.todos.length >= MAX_TODOS) throw new Error('待办已达上限（' + MAX_TODOS + ' 条）。')
  const at = new Date(now).toISOString()
  const seq = bumpSeq(store)
  m.seq = seq; m.updatedAt = at
  const todo = { at, by: actor.id, byName: actor.nickname || actor.id, topic: tp, to: to ? String(to).trim() : null, toName: to ? String(toName) : null, text: tx }
  m.todos.push(todo)
  if (!Array.isArray(m.history)) m.history = []
  m.history.push({ at, by: actor.id, byName: actor.nickname || actor.id, action: 'todo', note: tx.slice(0, 80) })
  markSeen(seen, actor.id, m.id, seq)
  return { meeting: m, todo }
}

export function closeMeeting(store, seen, { actor, id, summary = '', now = Date.now() }) {
  const m = findMeeting(store, id)
  if (!m) throw new Error('找不到会议：' + id + '（meeting list 看）')
  if (m.status !== 'open') throw new Error('会议 ' + id + ' 已经散会。')
  if (!(actor.kind === 'owner' || m.createdBy === actor.id)) throw new Error('只有会议创建者或主人能散会（' + id + ' 创建者：' + m.createdBy + '）')
  const sm = checkOptional(summary, '总结', MAX_TEXT_CHARS)
  const at = new Date(now).toISOString()
  const seq = bumpSeq(store)
  m.seq = seq; m.updatedAt = at
  m.status = 'closed'; m.closedAt = at; m.closedBy = actor.id; m.closedByName = actor.nickname || actor.id; m.summary = sm
  if (!Array.isArray(m.history)) m.history = []
  m.history.push({ at, by: actor.id, byName: actor.nickname || actor.id, action: 'close' })
  markSeen(seen, actor.id, m.id, seq)
  return m
}

// 散会报告：分歧 = 有 disagree/concern 发言的议题；待办 = 会上记录的全部 todo。纯函数，show/close 共用。
export function meetingReport(m) {
  const agenda = Array.isArray(m && m.agenda) ? m.agenda : []
  const entries = Array.isArray(m && m.entries) ? m.entries : []
  const todos = Array.isArray(m && m.todos) ? m.todos : []
  const disagreements = []
  for (let i = 0; i < agenda.length; i++) {
    const topic = i + 1
    const list = entries.filter((e) => e && e.topic === topic && (e.stance === 'disagree' || e.stance === 'concern'))
    if (list.length) {
      disagreements.push({
        topic, title: agenda[i],
        entries: list.map((e) => ({ at: e.at, round: e.round, by: e.by, byName: e.byName, stance: e.stance, text: e.text })),
      })
    }
  }
  const roundsUsed = entries.reduce((n, e) => Math.max(n, Number(e && e.round) || 0), 0)
  return {
    status: m && m.status,
    summary: m && m.summary ? m.summary : '',
    closedAt: m && m.closedAt ? m.closedAt : null,
    closedBy: m && m.closedBy ? m.closedBy : null,
    closedByName: m && m.closedByName ? m.closedByName : null,
    roundsUsed,
    counts: {
      agenda: agenda.length, participants: Array.isArray(m && m.participants) ? m.participants.length : 0,
      rounds: Number(m && m.rounds) || 0, entries: entries.length, todos: todos.length,
      disagreementEntries: disagreements.reduce((n, d) => n + d.entries.length, 0),
    },
    disagreements,
    todos: todos.map((t) => ({ at: t.at, by: t.by, byName: t.byName, topic: t.topic, to: t.to, toName: t.toName, text: t.text })),
  }
}

// apps/schedule/lib.mjs —— 周期提醒（schedule）：每次到期生成一条 memo 提醒，由现有 memo clock 驱动。
// 数据 data/schedule/schedules.json；生成的真实提醒在 memo/notes.json（带 scheduleSeq/scheduleOccurrenceAt 供去重）。
// 只做提醒：不引用/不拼命令，不执行任何命令。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_ROOT } from '../../core/paths.mjs';
import { acquireLock, releaseLock } from '../../core/lock.mjs';
import { readNotes, writeNotes, withNotes, newDeliveryId } from '../memo/lib.mjs';

export const SCHEDULE_DIR = path.join(DATA_ROOT, 'schedule');
export const SCHEDULES_PATH = path.join(SCHEDULE_DIR, 'schedules.json');
export const LOCK_DIR = path.join(SCHEDULE_DIR, 'schedule.lock');
export const MIN_EVERY_MS = 60 * 1000;
export const MAX_EVERY_MS = 10 * 365 * 24 * 3600 * 1000;
export const MAX_RUNS = 100;
export const MAX_SCHEDULES = 500;
export const MAX_TEXT_CHARS = 4000;

export function emptyDoc() { return { version: 1, nextSeq: 1, schedules: [] } }
export function iso(ms) { return new Date(ms).toISOString() }
function isIsoDate(v) { return typeof v === 'string' && Number.isFinite(Date.parse(v)) }
function bad(why) { throw new Error('周期提醒数据坏了：' + why + '（' + SCHEDULES_PATH + '）') }

function checkRun(run, seq) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) bad('#' + seq + ' 的执行记录不是对象')
  if (!isIsoDate(run.at) || !isIsoDate(run.occurrenceAt)) bad('#' + seq + ' 的执行记录时间不合法')
  if (typeof run.ok !== 'boolean') bad('#' + seq + ' 的执行记录缺少 ok')
  if (run.skipped !== undefined && (!Number.isInteger(run.skipped) || run.skipped < 0)) bad('#' + seq + ' 的跳过数不合法')
  if (run.ok) {
    if (!Number.isInteger(run.memoSeq) || run.memoSeq < 1) bad('#' + seq + ' 的执行记录缺少备忘编号')
  } else if (typeof run.error !== 'string' || !run.error) {
    bad('#' + seq + ' 的失败执行记录缺少原因')
  }
}

export function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) bad('顶层不是对象')
  if (doc.version !== undefined && doc.version !== 1) bad('不认识的 version：' + JSON.stringify(doc.version))
  if (!Array.isArray(doc.schedules)) bad('schedules 不是数组')
  if (doc.nextSeq !== undefined && (!Number.isInteger(doc.nextSeq) || doc.nextSeq < 1)) bad('nextSeq 不合法')
  const seqs = new Set()
  for (const s of doc.schedules) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) bad('有一条不是对象')
    if (!Number.isInteger(s.seq) || s.seq < 1) bad('编号不合法：' + JSON.stringify(s && s.seq))
    if (seqs.has(s.seq)) bad('编号重复：#' + s.seq)
    seqs.add(s.seq)
    if (typeof s.owner !== 'string' || !s.owner) bad('#' + s.seq + ' 缺 owner')
    if (s.ownerName !== undefined && typeof s.ownerName !== 'string') bad('#' + s.seq + ' 的 ownerName 不合法')
    if (typeof s.text !== 'string' || !s.text.trim()) bad('#' + s.seq + ' 缺正文')
    if (Array.from(s.text).length > MAX_TEXT_CHARS) bad('#' + s.seq + ' 的正文太长')
    if (s.to !== null && (typeof s.to !== 'string' || !s.to)) bad('#' + s.seq + ' 的接收人不合法')
    if (typeof s.every !== 'string' || !s.every) bad('#' + s.seq + ' 缺周期文本')
    if (!Number.isInteger(s.everyMs) || s.everyMs < MIN_EVERY_MS || s.everyMs > MAX_EVERY_MS) bad('#' + s.seq + ' 的周期不合法')
    if (!isIsoDate(s.nextRunAt)) bad('#' + s.seq + ' 的 nextRunAt 不合法')
    if (s.status !== 'active' && s.status !== 'paused') bad('#' + s.seq + ' 的状态不合法')
    for (const k of ['createdAt', 'updatedAt', 'pausedAt', 'resumedAt', 'lastRunAt', 'lastOccurrenceAt', 'lastErrorAt']) {
      if (s[k] !== undefined && s[k] !== null && !isIsoDate(s[k])) bad('#' + s.seq + ' 的 ' + k + ' 不合法')
    }
    if (s.lastError !== undefined && typeof s.lastError !== 'string') bad('#' + s.seq + ' 的 lastError 不合法')
    if (s.lastMemoSeq !== undefined && (!Number.isInteger(s.lastMemoSeq) || s.lastMemoSeq < 1)) bad('#' + s.seq + ' 的 lastMemoSeq 不合法')
    if (!Array.isArray(s.runs)) bad('#' + s.seq + ' 的 runs 不是数组')
    if (s.runs.length > MAX_RUNS) bad('#' + s.seq + ' 的执行记录超过上限')
    for (const r of s.runs) checkRun(r, s.seq)
  }
  return true
}

export function readDoc() {
  let raw
  try { raw = fs.readFileSync(SCHEDULES_PATH, 'utf8') }
  catch (e) {
    if (e && e.code === 'ENOENT') return emptyDoc()
    throw new Error('周期提醒数据读不了：' + SCHEDULES_PATH + '（' + (e && e.message ? e.message : e) + '）')
  }
  raw = raw.replace(/^\uFEFF/, '')
  let doc
  try { doc = JSON.parse(raw) } catch { throw new Error('周期提醒数据坏了（JSON 解析失败）：' + SCHEDULES_PATH) }
  validateDoc(doc)
  const maxSeq = doc.schedules.reduce((m, s) => Math.max(m, Number(s.seq) || 0), 0)
  return { version: 1, nextSeq: Math.max(Number(doc.nextSeq) || 1, maxSeq + 1), schedules: doc.schedules }
}

export function writeDoc(doc) {
  validateDoc(doc)
  fs.mkdirSync(SCHEDULE_DIR, { recursive: true })
  const tmp = SCHEDULES_PATH + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, SCHEDULES_PATH)
  } finally {
    try { fs.rmSync(tmp, { force: true }) } catch { }
  }
}

export function withSchedules(fn) {
  const token = acquireLock(LOCK_DIR, 5000)
  if (!token) throw new Error('周期提醒数据被占用（' + LOCK_DIR + ' 5 秒没拿到）；稍后重试。')
  try { return fn() } finally { releaseLock(LOCK_DIR, token) }
}

export function parseScheduleRef(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  const m = /^(?:#|s-?|sch-?|schedule[-: ]?)?(\d+)$/.exec(s)
  if (!m) return null
  const seq = Number(m[1])
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null
}

export function findSchedule(doc, ref) {
  const seq = parseScheduleRef(ref)
  return seq === null ? null : (doc.schedules.find((s) => Number(s.seq) === seq) || null)
}

export function canManage(schedule, actor) {
  return !!schedule && !!actor && (actor.kind === 'owner' || schedule.owner === actor.id)
}

export function canSee(schedule, actor) {
  return canManage(schedule, actor) || !!(schedule && actor && schedule.to === actor.id)
}

function checkActor(actor) {
  if (!actor || !actor.id) throw new Error('缺少调用者。')
  if (actor.kind === 'bridge') throw new Error('微信机器人不用周期提醒。')
}

// 下一次到期：生成“最近一个已到期的周期”（最多补一次），跳过更早错过的周期，然后推进到未来。
export function planDue(schedule, now = Date.now()) {
  const due = Date.parse(schedule.nextRunAt)
  if (!Number.isFinite(due) || due > now) return null
  const every = Number(schedule.everyMs)
  const skipped = Math.floor((now - due) / every)
  const occurrenceMs = due + skipped * every
  const nextMs = occurrenceMs + every
  if (!Number.isFinite(occurrenceMs) || !Number.isFinite(nextMs) || occurrenceMs > now || nextMs <= now) {
    throw new Error('周期提醒时间超出可表示范围')
  }
  return {
    occurrenceAt: iso(occurrenceMs),
    nextRunAt: iso(nextMs),
    skipped,
    lateMs: now - occurrenceMs,
  }
}

function findGenerated(notes, schedule, occurrenceAt) {
  return notes.find((n) => n && Number(n.scheduleSeq) === schedule.seq
    && n.scheduleOccurrenceAt === occurrenceAt) || null
}

// 先写 memo（带去重键），再由 memo clock 结算；崩溃后重跑时按 scheduleSeq+occurrenceAt 找回，不重复写。
function ensureMemoNote(schedule, plan, now) {
  return withNotes(() => {
    const doc = readNotes()
    const existing = findGenerated(doc.notes, schedule, plan.occurrenceAt)
    if (existing) return { note: existing, duplicate: true }
    const seq = Math.max(Number(doc.nextSeq) || 1, doc.notes.reduce((m, n) => Math.max(m, Number(n.seq) || 0), 0) + 1)
    const note = {
      seq, owner: schedule.owner, ownerName: schedule.ownerName || schedule.owner,
      text: '【周期提醒 #' + schedule.seq + '】' + schedule.text,
      at: plan.occurrenceAt, to: schedule.to, status: 'open',
      createdAt: iso(now), firedAt: null,
      scheduleSeq: schedule.seq, scheduleOccurrenceAt: plan.occurrenceAt,
    }
    if (note.to) note.deliveryId = newDeliveryId(note)
    doc.notes.push(note)
    doc.nextSeq = seq + 1
    writeNotes(doc)
    return { note, duplicate: false }
  })
}

function appendRun(schedule, run) {
  if (!Array.isArray(schedule.runs)) schedule.runs = []
  schedule.runs.push(run)
  if (schedule.runs.length > MAX_RUNS) schedule.runs = schedule.runs.slice(-MAX_RUNS)
}

export function addSchedule(actor, { text, everyMs, every, firstAtMs, to = null, now = Date.now() }) {
  checkActor(actor)
  const t = String(text ?? '').trim()
  if (!t) throw new Error('正文不能为空。')
  if (Array.from(t).length > MAX_TEXT_CHARS) throw new Error('正文太长了（最多 ' + MAX_TEXT_CHARS + ' 字）。')
  if (!Number.isInteger(everyMs) || everyMs < MIN_EVERY_MS) throw new Error('周期太短：最少 1 分钟。')
  if (everyMs > MAX_EVERY_MS) throw new Error('周期太长了（最多 10 年）。')
  if (!every || typeof every !== 'string') throw new Error('缺少周期。')
  if (to !== null && (typeof to !== 'string' || !to)) throw new Error('接收人不合法。')
  const first = Number(firstAtMs)
  if (!Number.isFinite(first)) throw new Error('首次提醒时间不合法。')
  if (first <= now) throw new Error('首次提醒时间已经到了；写未来的时间。')
  try { new Date(first + everyMs).toISOString() } catch { throw new Error('周期时间超出可表示范围。') }
  const at = iso(now)
  return withSchedules(() => {
    const doc = readDoc()
    if (doc.schedules.length >= MAX_SCHEDULES) throw new Error('周期提醒满了（最多 ' + MAX_SCHEDULES + ' 条）。')
    const seq = Math.max(Number(doc.nextSeq) || 1, doc.schedules.reduce((m, s) => Math.max(m, Number(s.seq) || 0), 0) + 1)
    if (!Number.isSafeInteger(seq + 1)) throw new Error('周期提醒序号已达上限')
    const schedule = {
      seq, owner: actor.id, ownerName: actor.nickname || actor.id,
      text: t, to, every, everyMs, nextRunAt: iso(first),
      status: 'active', createdAt: at, updatedAt: at, runs: [],
    }
    doc.schedules.push(schedule)
    doc.nextSeq = seq + 1
    writeDoc(doc)
    return schedule
  })
}

function findOrThrow(doc, ref) {
  const schedule = findSchedule(doc, ref)
  if (!schedule) throw new Error('找不到周期提醒 #' + String(ref ?? '').replace(/^#/, '') + '。先 schedule list 看看。')
  return schedule
}

export function pauseSchedule(ref, actor, { now = Date.now() } = {}) {
  checkActor(actor)
  return withSchedules(() => {
    const doc = readDoc()
    const schedule = findOrThrow(doc, ref)
    if (!canManage(schedule, actor)) throw new Error('只有创建者或主人能暂停周期提醒 #' + schedule.seq + '。')
    if (schedule.status === 'paused') return { schedule, already: true }
    schedule.status = 'paused'
    schedule.pausedAt = iso(now)
    schedule.updatedAt = iso(now)
    writeDoc(doc)
    return { schedule, already: false }
  })
}

export function resumeSchedule(ref, actor, { now = Date.now() } = {}) {
  checkActor(actor)
  return withSchedules(() => {
    const doc = readDoc()
    const schedule = findOrThrow(doc, ref)
    if (!canManage(schedule, actor)) throw new Error('只有创建者或主人能恢复周期提醒 #' + schedule.seq + '。')
    if (schedule.status === 'active') return { schedule, already: true, skippedPaused: 0 }
    let skippedPaused = 0
    const due = Date.parse(schedule.nextRunAt)
    if (due <= now) {
      const steps = Math.floor((now - due) / schedule.everyMs) + 1
      const next = due + steps * schedule.everyMs
      if (!Number.isFinite(next)) throw new Error('周期提醒时间超出可表示范围')
      schedule.nextRunAt = iso(next)
      skippedPaused = steps
    }
    schedule.status = 'active'
    schedule.resumedAt = iso(now)
    schedule.updatedAt = iso(now)
    writeDoc(doc)
    return { schedule, already: false, skippedPaused }
  })
}

export function removeSchedule(ref, actor) {
  checkActor(actor)
  return withSchedules(() => {
    const doc = readDoc()
    const schedule = findOrThrow(doc, ref)
    if (!canManage(schedule, actor)) throw new Error('只有创建者或主人能删除周期提醒 #' + schedule.seq + '。')
    const i = doc.schedules.findIndex((s) => Number(s.seq) === schedule.seq)
    doc.schedules.splice(i, 1)
    writeDoc(doc)
    return schedule
  })
}

// 生成到期周期对应的 memo 提醒。clock 每次 tick 调用；memo tick 也调用，保证手动/常驻同一路径。
export function tickSchedules({ now = Date.now(), dryRun = false } = {}) {
  if (!dryRun && !fs.existsSync(SCHEDULES_PATH)) return { results: [], error: null }
  const work = () => {
    const doc = readDoc()
    const results = []
    let changed = false
    for (const schedule of doc.schedules) {
      if (!schedule || schedule.status !== 'active') continue
      let plan
      try { plan = planDue(schedule, now) } catch (e) {
        results.push({ scheduleSeq: schedule.seq, owner: schedule.owner, to: schedule.to || null, ok: false, error: e && e.message ? e.message : String(e) })
        continue
      }
      if (!plan) continue
      if (dryRun) {
        let existing = null
        try { existing = findGenerated(readNotes().notes, schedule, plan.occurrenceAt) } catch (e) {
          results.push({ scheduleSeq: schedule.seq, owner: schedule.owner, to: schedule.to || null, ok: false, dryRun: true, error: e && e.message ? e.message : String(e) })
          continue
        }
        results.push({
          scheduleSeq: schedule.seq, owner: schedule.owner, to: schedule.to || null, ok: true, dryRun: true,
          occurrenceAt: plan.occurrenceAt, nextRunAt: plan.nextRunAt, skipped: plan.skipped,
          wouldCreate: !existing, memoSeq: existing ? existing.seq : null,
        })
        continue
      }
      let note
      let duplicate = false
      try {
        const out = ensureMemoNote(schedule, plan, now)
        note = out.note
        duplicate = out.duplicate
      } catch (e) {
        const msg = e && e.message ? e.message : String(e)
        schedule.lastError = msg
        schedule.lastErrorAt = iso(now)
        schedule.updatedAt = iso(now)
        appendRun(schedule, { at: iso(now), occurrenceAt: plan.occurrenceAt, ok: false, skipped: plan.skipped, error: msg })
        changed = true
        results.push({ scheduleSeq: schedule.seq, owner: schedule.owner, to: schedule.to || null, ok: false, error: msg, occurrenceAt: plan.occurrenceAt })
        continue
      }
      schedule.nextRunAt = plan.nextRunAt
      schedule.lastRunAt = iso(now)
      schedule.lastOccurrenceAt = plan.occurrenceAt
      schedule.lastMemoSeq = note.seq
      delete schedule.lastError
      delete schedule.lastErrorAt
      schedule.updatedAt = iso(now)
      const run = {
        at: iso(now), occurrenceAt: plan.occurrenceAt, ok: true,
        memoSeq: note.seq, skipped: plan.skipped,
      }
      if (duplicate) run.recovered = true
      appendRun(schedule, run)
      changed = true
      results.push({
        scheduleSeq: schedule.seq, owner: schedule.owner, to: schedule.to || null, ok: true,
        memoSeq: note.seq, occurrenceAt: plan.occurrenceAt, nextRunAt: plan.nextRunAt,
        skipped: plan.skipped, recovered: duplicate,
      })
    }
    if (changed) {
      try { writeDoc(doc) } catch (e) {
        return { results, error: '周期提醒状态写不进去：' + (e && e.message ? e.message : String(e)) }
      }
    }
    return { results, error: null }
  }
  if (dryRun) {
    try { return work() } catch (e) { return { results: [], error: e && e.message ? e.message : String(e) } }
  }
  const token = acquireLock(LOCK_DIR, 5000)
  if (!token) return { results: [], error: '周期提醒数据被占用（' + LOCK_DIR + ' 5 秒没拿到）；稍后重试。' }
  try { return work() } catch (e) {
    return { results: [], error: e && e.message ? e.message : String(e) }
  } finally { releaseLock(LOCK_DIR, token) }
}

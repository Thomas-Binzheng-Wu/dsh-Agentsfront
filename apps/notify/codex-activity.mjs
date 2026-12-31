// 适配自 snowfield-tabletop/prototype/codex-activity.mjs（白龙 D61 忙时门控，2026-12-31）；只读 Codex rollout；不修改原文件。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Read-only view of whether one Codex thread has a turn in progress.
 *
 * The Codex runtime appends a rollout JSONL per thread and writes task_started /
 * task_complete (or turn_aborted) event_msg records. We only need those markers, so
 * the tracker tails the thread's file incrementally instead of loading it whole.
 * A missing file/marker is reported as unknown; callers decide whether to gate.
 */

export function defaultCodexSessionsDir() {
  const home = typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim()
    ? process.env.CODEX_HOME.trim()
    : path.join(os.homedir(), '.codex')
  return path.join(home, 'sessions')
}

const THREAD_ID_RE = /^[0-9a-fA-F-]{36}$/

export function findCodexThreadFile(threadId, sessionsDir = defaultCodexSessionsDir()) {
  if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) return null
  const suffix = '-' + threadId + '.jsonl'
  let best = null
  const pending = [sessionsDir]
  while (pending.length) {
    const dir = pending.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { pending.push(full); continue }
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue
      try {
        const st = fs.statSync(full)
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: full, size: st.size, mtimeMs: st.mtimeMs }
      } catch { /* a disappearing session file is just unknown */ }
    }
  }
  return best
}

/** Return a marker state change for one rollout JSONL line, or null. */
export function codexTaskMarker(line) {
  if (typeof line !== 'string' || !line) return null
  if (!line.includes('task_started') && !line.includes('task_complete') &&
      !line.includes('turn_started') && !line.includes('turn_complete') &&
      !line.includes('turn_aborted')) return null
  let event
  try { event = JSON.parse(line) } catch { return null }
  if (event?.type !== 'event_msg') return null
  const type = event.payload?.type
  if (type === 'task_started' || type === 'turn_started') {
    return { running: true, eventType: type, at: event.timestamp ?? null }
  }
  if (type === 'task_complete' || type === 'turn_complete' || type === 'turn_aborted') {
    return { running: false, eventType: type, at: event.timestamp ?? null }
  }
  return null
}

export class CodexThreadActivity {
  constructor({
    threadId, sessionsDir = defaultCodexSessionsDir(),
    maxTailBytes = 8 * 1024 * 1024, searchRetryMs = 5000, rescanMs = 30000,
    busyStaleMs = 10 * 60 * 1000, now = Date.now,
  } = {}) {
    this.threadId = threadId
    this.sessionsDir = sessionsDir
    this.maxTailBytes = Math.max(64 * 1024, Number(maxTailBytes) || 8 * 1024 * 1024)
    this.searchRetryMs = Math.max(0, Number(searchRetryMs) || 0)
    this.rescanMs = Math.max(0, Number(rescanMs) || 0)
    this.busyStaleMs = Math.max(0, Number(busyStaleMs) || 0)
    this.now = now
    this.filePath = null
    this.offset = null
    this.partial = Buffer.alloc(0)
    this.anchor = Buffer.alloc(0)
    this.birthtimeMs = null
    this.running = false
    this.known = false
    this.stale = false
    this.lastEventType = null
    this.lastEventAt = null
    this.lastLookupAt = null
    this.lastRescanAt = null
    this.lastChangeSeenAt = null
    this.lastRefreshAt = null
    this.error = null
  }

  snapshot() {
    const stale = this.running === true && this.stale === true
    return {
      running: this.running === true && !stale,
      known: this.known === true && !stale,
      stale,
      source: 'codex-session-rollout',
      file: this.filePath,
      lastEventType: this.lastEventType,
      lastEventAt: this.lastEventAt,
      error: this.error,
    }
  }

  resetReaderState() {
    this.offset = null
    this.partial = Buffer.alloc(0)
    this.anchor = Buffer.alloc(0)
    this.birthtimeMs = null
    this.running = false
    this.known = false
    this.stale = false
    this.lastEventType = null
    this.lastEventAt = null
    this.lastChangeSeenAt = null
  }

  lookup() {
    const now = this.now()
    if (this.filePath) {
      let current = null
      try { current = fs.statSync(this.filePath) } catch { this.filePath = null }
      if (this.filePath) {
        const due = this.rescanMs > 0 && (this.lastRescanAt === null || now - this.lastRescanAt >= this.rescanMs)
        if (due) {
          this.lastRescanAt = now
          const found = findCodexThreadFile(this.threadId, this.sessionsDir)
          if (found && found.path !== this.filePath && (!current || found.mtimeMs > current.mtimeMs)) {
            this.filePath = found.path
          }
        }
        return this.filePath
      }
    }
    if (this.lastLookupAt !== null && now - this.lastLookupAt < this.searchRetryMs) return null
    this.lastLookupAt = now
    const found = findCodexThreadFile(this.threadId, this.sessionsDir)
    if (found) {
      this.filePath = found.path
      this.lastRescanAt = now
      return this.filePath
    }
    return null
  }

  applyMarker(marker) {
    if (!marker) return
    this.known = true
    this.running = marker.running === true
    this.stale = false
    this.lastEventType = marker.eventType
    this.lastEventAt = marker.at ?? null
  }

  /** Consume complete lines; keep a trailing partial line for the next append. */
  consume(buffer) {
    const data = this.partial.length ? Buffer.concat([this.partial, buffer]) : buffer
    let lineStart = 0
    for (let i = 0; i < data.length; i++) {
      if (data[i] !== 0x0a) continue
      if (i > lineStart) {
        this.applyMarker(codexTaskMarker(data.subarray(lineStart, i).toString('utf8')))
      }
      lineStart = i + 1
    }
    this.partial = lineStart < data.length ? Buffer.from(data.subarray(lineStart)) : Buffer.alloc(0)
  }

  initFromTail(filePath, size) {
    const start = Math.max(0, size - this.maxTailBytes)
    const length = size - start
    const buffer = Buffer.alloc(length)
    if (length > 0) {
      const fd = fs.openSync(filePath, 'r')
      try { fs.readSync(fd, buffer, 0, length, start) } finally { fs.closeSync(fd) }
    }
    this.offset = size
    this.partial = Buffer.alloc(0)
    this.running = false
    this.known = false
    this.stale = false
    this.lastEventType = null
    this.lastEventAt = null
    let data = buffer
    if (start > 0) {
      const newline = data.indexOf(0x0a)
      data = newline >= 0 ? data.subarray(newline + 1) : Buffer.alloc(0)
    }
    this.consume(data)
  }

  readAnchor(filePath, offset) {
    if (!offset) return Buffer.alloc(0)
    const length = Math.min(64, offset)
    const buffer = Buffer.alloc(length)
    const fd = fs.openSync(filePath, 'r')
    try { fs.readSync(fd, buffer, 0, length, offset - length) } finally { fs.closeSync(fd) }
    return buffer
  }

  anchorMatches(filePath) {
    if (!this.anchor.length) return true
    try { return this.readAnchor(filePath, this.offset).equals(this.anchor) } catch { return false }
  }

  refresh() {
    const now = this.now()
    this.lastRefreshAt = now
    try {
      const previousPath = this.filePath
      const filePath = this.lookup()
      if (!filePath) {
        if (previousPath || this.offset !== null) this.resetReaderState()
        this.error = null
        return this.snapshot()
      }
      let st
      try {
        st = fs.statSync(filePath)
      } catch {
        this.filePath = null
        this.resetReaderState()
        this.error = null
        return this.snapshot()
      }
      let restart = previousPath !== filePath || this.offset === null
      if (!restart) {
        if (st.size < this.offset) restart = true
        else if (this.birthtimeMs !== null && st.birthtimeMs > 0 && st.birthtimeMs !== this.birthtimeMs) restart = true
        else if (!this.anchorMatches(filePath)) restart = true
      }
      if (restart) {
        this.resetReaderState()
        this.birthtimeMs = st.birthtimeMs > 0 ? st.birthtimeMs : null
        this.initFromTail(filePath, st.size)
        this.offset = st.size
        this.anchor = this.readAnchor(filePath, this.offset)
        this.lastChangeSeenAt = now
      } else if (st.size > this.offset) {
        const length = st.size - this.offset
        const buffer = Buffer.alloc(length)
        const fd = fs.openSync(filePath, 'r')
        try { fs.readSync(fd, buffer, 0, length, this.offset) } finally { fs.closeSync(fd) }
        this.offset = st.size
        this.consume(buffer)
        this.anchor = this.readAnchor(filePath, this.offset)
        this.lastChangeSeenAt = now
        this.stale = false
      }
      if (this.running && this.busyStaleMs > 0 && this.lastChangeSeenAt !== null &&
          now - this.lastChangeSeenAt >= this.busyStaleMs) {
        this.stale = true
      }
      this.error = null
    } catch (e) {
      this.error = String(e?.message ?? e)
    }
    return this.snapshot()
  }
}

// 本进程内每个 Codex thread 一个增量 reader（clock 常驻时只读新增字节；CLI 一次性进程每次读尾部）。
const activityTrackers = new Map()
export function codexActivityFor(threadId) {
  if (typeof threadId !== 'string' || !threadId) {
    return { running: false, known: false, stale: false, source: 'codex-session-rollout', error: '缺少 Codex threadId' }
  }
  let tracker = activityTrackers.get(threadId)
  if (!tracker) {
    tracker = new CodexThreadActivity({ threadId })
    activityTrackers.set(threadId, tracker)
  }
  return tracker.refresh()
}

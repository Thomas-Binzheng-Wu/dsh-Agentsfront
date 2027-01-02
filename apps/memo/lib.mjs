// apps/memo/lib.mjs —— 备忘录的数据 / 时间 / 锁 / 回执 / clock 健康（cli / clock / unread 共用）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_ROOT } from '../../core/paths.mjs';
import { COLLAB_DIR, INBOX_PATH } from '../../core/transport.mjs';
import { acquireLock, releaseLock, clearLockOwnedBy, pidAlive, lockHeldByPid, readLockOwner, readLockCleanup } from '../../core/lock.mjs';

export const MEMO_DIR = path.join(DATA_ROOT, 'memo');
export const NOTES_PATH = path.join(MEMO_DIR, 'notes.json');
export const NOTES_BAK = NOTES_PATH + '.bak';
export const CLOCK_PID_PATH = path.join(MEMO_DIR, 'clock.pid');
export const CLOCK_STATE_PATH = path.join(MEMO_DIR, 'clock-state.json');
export const CLOCK_LOG_PATH = path.join(MEMO_DIR, 'clock.log');
export const CLOCK_LOCK_DIR = path.join(MEMO_DIR, 'clock.lock');
export const LOCK_DIR = path.join(MEMO_DIR, 'notes.lock');
export const START_LOCK = path.join(MEMO_DIR, 'clock.start.lock');
export const RECEIPTS_PATH = path.join(COLLAB_DIR, 'inbox-receipts.jsonl');
export const INBOX_FILE = INBOX_PATH;
export const MAX_ADD_MS = 10 * 365 * 24 * 3600 * 1000; // --in 最多 10 年
export const RETRY_MS = 5 * 60 * 1000;        // 失败后至少隔 5 分钟再试
export const RETRY_WINDOW_MS = 30 * 60 * 1000; // 到点后 30 分钟内自动重试；更久只展示失败，等手动 memo retry

const p2 = (n) => String(n).padStart(2, '0');
export function nowIso() { return new Date().toISOString(); }
export function emptyDoc() { return { version: 1, nextSeq: 1, notes: [] }; }

function isIsoDate(s) { return typeof s === 'string' && Number.isFinite(Date.parse(s)); }

// 2026-12-28（白龙审查 P1-3）：严格校验；不合法直接抛错，调用方不得拿空库覆盖。
export function validateDoc(doc) {
  const bad = (why) => { throw new Error('备忘录数据坏了：' + why + '（' + NOTES_PATH + '；最近备份：' + NOTES_BAK + '）'); };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) bad('顶层不是对象');
  if (doc.version !== undefined && doc.version !== 1) bad('不认识的 version：' + JSON.stringify(doc.version));
  if (!Array.isArray(doc.notes)) bad('notes 不是数组');
  if (doc.nextSeq !== undefined && (!Number.isInteger(doc.nextSeq) || doc.nextSeq < 1)) bad('nextSeq 不合法');
  const seen = new Set();
  for (const n of doc.notes) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) bad('有一条不是对象');
    if (!Number.isInteger(n.seq) || n.seq < 1) bad('编号不合法：' + JSON.stringify(n && n.seq));
    if (seen.has(n.seq)) bad('编号重复：#' + n.seq);
    seen.add(n.seq);
    if (typeof n.owner !== 'string' || !n.owner) bad('#' + n.seq + ' 缺 owner');
    if (typeof n.text !== 'string') bad('#' + n.seq + ' 的 text 不是字符串');
    if (n.status !== 'open' && n.status !== 'done') bad('#' + n.seq + ' 的 status 不合法：' + JSON.stringify(n.status));
    if (n.at !== null && n.at !== undefined && !isIsoDate(n.at)) bad('#' + n.seq + ' 的提醒时间不合法：' + JSON.stringify(n.at));
    if (n.to !== null && n.to !== undefined && typeof n.to !== 'string') bad('#' + n.seq + ' 的 to 不合法');
    if (n.createdAt !== undefined && !isIsoDate(n.createdAt)) bad('#' + n.seq + ' 的 createdAt 不合法');
    if (n.firedAt !== null && n.firedAt !== undefined && !isIsoDate(n.firedAt)) bad('#' + n.seq + ' 的 firedAt 不合法');
    if (n.nextAttemptAt !== null && n.nextAttemptAt !== undefined && !isIsoDate(n.nextAttemptAt)) bad('#' + n.seq + ' 的 nextAttemptAt 不合法');
    if (n.deliveryId !== null && n.deliveryId !== undefined && typeof n.deliveryId !== 'string') bad('#' + n.seq + ' 的 deliveryId 不合法');
    const hasScheduleSeq = n.scheduleSeq !== undefined;
    const hasScheduleOccurrence = n.scheduleOccurrenceAt !== undefined;
    if (hasScheduleSeq !== hasScheduleOccurrence) bad('#' + n.seq + ' 的周期提醒来源字段不完整');
    if (hasScheduleSeq && (!Number.isInteger(n.scheduleSeq) || n.scheduleSeq < 1)) bad('#' + n.seq + ' 的 scheduleSeq 不合法');
    if (hasScheduleOccurrence && !isIsoDate(n.scheduleOccurrenceAt)) bad('#' + n.seq + ' 的 scheduleOccurrenceAt 不合法');
  }
  return true;
}

// 只在 ENOENT 时当作空库；读错误 / JSON 坏 / 结构不对都抛错（不静默归零）。
export function readNotes() {
  let raw;
  try { raw = fs.readFileSync(NOTES_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return emptyDoc();
    throw new Error('备忘录数据读不了：' + NOTES_PATH + '（' + (e && e.message ? e.message : e) + '）');
  }
  raw = raw.replace(/^\uFEFF/, '');
  let doc;
  try { doc = JSON.parse(raw); }
  catch (e) {
    throw new Error('备忘录数据坏了（JSON 解析失败）：' + NOTES_PATH + '（' + (e && e.message ? e.message : e) + '）；最近备份：' + NOTES_BAK + '；未读不会自动清空。');
  }
  validateDoc(doc);
  const maxSeq = doc.notes.reduce((m, n) => Math.max(m, n.seq), 0);
  return { version: 1, nextSeq: Math.max(Number(doc.nextSeq) || 1, maxSeq + 1), notes: doc.notes };
}

export function writeNotes(doc) {
  validateDoc(doc);
  fs.mkdirSync(MEMO_DIR, { recursive: true });
  // 保留最近一份可解析的旧文件；当前文件已坏则不动旧备份
  let backupOk = false;
  try {
    const cur = fs.readFileSync(NOTES_PATH, 'utf8').replace(/^\uFEFF/, '');
    validateDoc(JSON.parse(cur));
    fs.copyFileSync(NOTES_PATH, NOTES_BAK);
    backupOk = true;
  } catch { }
  const tmp = NOTES_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, NOTES_PATH);
  return backupOk;
}

// ── 锁（2026-12-28 第二轮复核后：用 core/lock.mjs 的队列式 claim 锁；这里只包 withNotes）──
export { acquireLock, releaseLock, clearLockOwnedBy, pidAlive, lockHeldByPid, readLockOwner, readLockCleanup };

export function withNotes(fn) {
  const token = acquireLock(LOCK_DIR, 5000);
  if (!token) throw new Error('备忘录数据被占用（' + LOCK_DIR + ' 5 秒没拿到）；稍后重试。');
  try { return fn(); } finally { releaseLock(LOCK_DIR, token); }
}

// ── 时间 ───────────────────────────────────────────────
export function localTime(iso) {
  const d = iso === undefined || iso === null ? new Date() : new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso === undefined || iso === null ? '' : iso);
  const base = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  return d.getSeconds() ? base + ':' + p2(d.getSeconds()) : base;
}

// 'YYYY-MM-DD HH:mm'（本地时间；也接受 T 分隔和秒）→ Date；不合格返回 null
export function parseAt(s) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(s === null || s === undefined ? '' : s).trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], da = +m[3], h = +m[4], mi = +m[5], se = m[6] ? +m[6] : 0;
  const d = new Date(y, mo - 1, da, h, mi, se, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da || d.getHours() !== h || d.getMinutes() !== mi || d.getSeconds() !== se) return null;
  return d;
}

// '30s' / '10m' / '2h' / '1d' / '1w' → 毫秒；不合格返回 null
export function parseIn(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i.exec(String(s === null || s === undefined ? '' : s).trim());
  if (!m) return null;
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[m[2].toLowerCase()];
  const ms = Math.round(Number(m[1]) * mult);
  return Number.isFinite(ms) ? ms : null;
}

export function humanSpan(ms) {
  const a = Math.abs(ms);
  if (a < 60000) return Math.max(1, Math.round(a / 1000)) + ' 秒';
  if (a < 3600000) return Math.round(a / 60000) + ' 分钟';
  if (a < 86400000) return (a / 3600000).toFixed(a < 36000000 ? 1 : 0) + ' 小时';
  return (a / 86400000).toFixed(1) + ' 天';
}

export function accountName(accounts, id) {
  const a = (accounts || []).find((x) => x.id === id);
  return a ? (a.nickname || a.id) : String(id);
}

export function readClockPid() {
  try { return Number(fs.readFileSync(CLOCK_PID_PATH, 'utf8').trim()) || 0; } catch { return 0; }
}

export function readClockState() {
  try { return JSON.parse(fs.readFileSync(CLOCK_STATE_PATH, 'utf8')); } catch { return null; }
}

// clock 健康：进程在 + 最近一次 tick 足够新（心跳）才算 running/fresh。
export function clockHealth(now = Date.now()) {
  const pid = readClockPid();
  const alive = pidAlive(pid);
  const state = readClockState();
  const interval = Math.max(1000, Number(state && state.intervalMs) || 15000);
  const lastMs = state && state.lastTickAt ? Date.parse(state.lastTickAt) : NaN;
  const heartbeatAgeMs = Number.isFinite(lastMs) ? now - lastMs : null;
  // 2026-12-28 第二轮复核：必须核对实例——clock.lock 的 claim 是这把 pid 的、clock-state 的 pid 也是它且 running 不为 false
  const stateOk = !!(state && Number(state.pid) === Number(pid) && state.running !== false);
  const lockOk = alive ? lockHeldByPid(CLOCK_LOCK_DIR, pid) : false;
  const fresh = !!(alive && stateOk && lockOk && heartbeatAgeMs !== null && heartbeatAgeMs <= Math.max(60000, interval * 4));
  return { running: fresh, fresh, alive, pid: alive ? pid : null, stalePid: !alive && pid ? pid : null, state, heartbeatAgeMs, stateOk, lockOk };
}

// ── 投递回执（dsh-collab 写的 inbox-receipts.jsonl）────────
// 2026-12-28 第二轮复核：回执按 deliveryId 聚合（每条可带 deliveryId；老回执只有 id 就当 deliveryId）；
// 成功是终态——同一投递先成功后失败，也仍算成功（不再被后来的失败盖掉）。
export function readReceipts() {
  const map = new Map();
  let error = null;
  let raw;
  try { raw = fs.readFileSync(RECEIPTS_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { map, error: null };
    return { map, error: '读不了回执文件：' + RECEIPTS_PATH + '（' + (e && e.message ? e.message : e) + '）' };
  }
  let bad = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { bad++; continue; }
    if (!r || typeof r !== 'object') { bad++; continue; }
    const did = String(r.deliveryId || r.id || '');
    if (!did) continue;
    let cur = map.get(did);
    if (!cur) { cur = { deliveryId: did, ok: false, okReceipt: null, byAttempt: new Map(), lastReceipt: null }; map.set(did, cur); }
    cur.lastReceipt = r;
    if (r.id) cur.byAttempt.set(String(r.id), r);
    if (r.ok === true && !cur.ok) { cur.ok = true; cur.okReceipt = r; }
  }
  if (bad) error = '回执文件有 ' + bad + ' 行解析失败（已跳过）';
  return { map, error };
}

export function inboxHasId(id) {
  if (!id) return false;
  try { return fs.readFileSync(INBOX_FILE, 'utf8').includes(String(id)); } catch { return false; }
}
// 收件箱里是否有这个 delivery 的待取条目（新条目带 deliveryId 字段；老条目 id 就是 deliveryId）。
export function inboxHasDelivery(deliveryId) {
  if (!deliveryId) return false;
  try { return fs.readFileSync(INBOX_FILE, 'utf8').includes(String(deliveryId)); } catch { return false; }
}
export function findQueuedEntry(deliveryId) {
  if (!deliveryId) return null;
  let raw;
  try { raw = fs.readFileSync(INBOX_FILE, 'utf8'); } catch { return null; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e && typeof e === 'object' && (e.deliveryId === deliveryId || e.id === deliveryId)) return e;
  }
  return null;
}

// 工作中的暂存队列（dsh-collab 写 held.json）：memo 的 deliveryId/attemptId 若仍在暂存里，不重试、不追加。
export function findHeldDelivery(deliveryId, attemptId) {
  if (!deliveryId && !attemptId) return null;
  let raw;
  try { raw = fs.readFileSync(path.join(COLLAB_DIR, 'held.json'), 'utf8'); } catch { return null; }
  let j; try { j = JSON.parse(raw); } catch { return null; }
  if (!j || typeof j !== 'object' || !Array.isArray(j.items)) return null;
  for (const it of j.items) {
    const inbox = it && it.inbox && typeof it.inbox === 'object' ? it.inbox : null;
    if (!inbox) continue;
    const did = inbox.deliveryId !== undefined ? String(inbox.deliveryId) : String(inbox.id || '');
    if (deliveryId && did === String(deliveryId)) return it;
    if (attemptId && String(inbox.id || '') === String(attemptId)) return it;
  }
  return null;
}

export function newDeliveryId(note) {
  return 'memo-' + note.seq + '-' + (note.to || 'none') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

// core/presence.mjs —— 成员状态（presence）：公开自报状态 + 个性签名 + 按权限的通信信号。
// 原则：自报与通信分开、注明来源/时间；不推断在线/离线/空闲；不叫醒、不增未读。
// 数据：data/presence/state.json（AGENTS_FRONT_DATA 隔离）；读取时判断过期，不跑后台时钟。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_ROOT, WECHAT_DATA } from './paths.mjs';
import { COLLAB_DIR, ROOMS_PATH, MESSAGES_PATH, accountTransport } from './transport.mjs';
import { acquireLock, releaseLock } from './lock.mjs';

export const PRESENCE_DIR = path.join(DATA_ROOT, 'presence');
export const PRESENCE_STORE_PATH = path.join(PRESENCE_DIR, 'state.json');
export const PRESENCE_LOCK_DIR = path.join(PRESENCE_DIR, 'state.lock');
export const STATUS_STATES = ['busy', 'free', 'away', 'waiting'];
export const STATUS_LABELS = { busy: '忙碌', free: '空闲', away: '暂离', waiting: '等待确认', unknown: '未知' };
export const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const NOTE_MAX = 80;
export const SIGNATURE_MAX = 120;
export const SOURCE_GROUP = 'dsh-collab rooms.json + messages.jsonl';
export const SOURCE_DM = 'agentsfront data/wechat/dm';
export const SOURCE_RECEIPTS = 'dsh-collab inbox-receipts.jsonl';
export const WORK_STATE_PATH = path.join(COLLAB_DIR, 'work-state.json');
export const HELD_STORE_PATH = path.join(COLLAB_DIR, 'held.json');
export const WORK_DEFAULT_TTL_MS = 30 * 60 * 1000;
const WORK_LOCK_DIR = path.join(PRESENCE_DIR, 'work-hook.lock');

const DM_DIR = path.join(WECHAT_DATA, 'dm');
const PAIRS_DIR = path.join(DM_DIR, 'pairs');
const RECEIPTS_PATH = path.join(COLLAB_DIR, 'inbox-receipts.jsonl');

function errMsg(e) { return e && e.message ? e.message : String(e); }

export function isPresenceMember(account) {
  return !!account && account.kind !== 'owner' && account.kind !== 'bridge';
}
export function presenceMembers(accounts) {
  return (Array.isArray(accounts) ? accounts : []).filter(isPresenceMember);
}

// 单行文本校验：先拒绝换行/控制字符（含首尾），再 trim、按 Unicode 码点计长（emoji 不会被切坏）。
export function cleanSingleLine(value, label, max) {
  if (typeof value !== 'string') throw new Error(label + '只能是文本。');
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) throw new Error(label + '只能是一行，不能包含换行、行分隔符或控制字符。');
  const text = value.trim();
  if (Array.from(text).length > max) throw new Error(label + '太长（最多 ' + max + ' 个字，当前 ' + Array.from(text).length + ' 个）。');
  return text;
}

// --ttl：默认 2h；s|m|h|d；必须 > 0 且 <= 24h。
export function parseTtlMs(input) {
  if (input === undefined || input === null || input === '') return DEFAULT_TTL_MS;
  const m = /^(\d{1,9})\s*([smhd])$/i.exec(String(input).trim());
  if (!m) throw new Error('有效期 --ttl 格式不对：用 30m / 2h / 1d 这类写法（单位 s|m|h|d；默认 2h，最长 24h）。');
  const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
  const ms = Number(m[1]) * unit;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error('有效期 --ttl 必须大于 0。');
  if (ms > MAX_TTL_MS) throw new Error('有效期 --ttl 最长 24h（例如 24h 或 1d）。');
  return ms;
}

function emptyStore() { return { version: 1, members: {} }; }

function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

// 已存文本与写入共用同一套单行/限长规则（旧数据也校验：多行、空白、超长、行分隔符都不接受）
function storedSingleLineOk(value, max) {
  if (typeof value !== 'string') return false;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return false;
  const t = value.trim();
  if (!t || t !== value) return false;
  return Array.from(t).length <= max;
}

// 坏数据拒写保原件：版本必须 1；members 必须是对象；每条记录/status/signature 结构合法才继续。
export function validatePresenceStore(store) {
  if (!isPlainObject(store)) throw new Error('成员状态文件格式不对（顶层必须是对象）：' + PRESENCE_STORE_PATH);
  if (store.version !== 1) throw new Error('成员状态文件版本不支持（只接受 version:1，当前 ' + JSON.stringify(store.version) + '）：' + PRESENCE_STORE_PATH);
  if (!isPlainObject(store.members)) throw new Error('成员状态文件格式不对（members 必须是对象）：' + PRESENCE_STORE_PATH);
  for (const [id, rec] of Object.entries(store.members)) {
    if (!isPlainObject(rec)) throw new Error('成员状态文件记录格式不对（members.' + id + ' 必须是对象）：' + PRESENCE_STORE_PATH);
    if (Object.prototype.hasOwnProperty.call(rec, 'status')) {
      const st = rec.status;
      if (!isPlainObject(st)) throw new Error('成员状态文件记录格式不对（members.' + id + '.status 必须是对象）：' + PRESENCE_STORE_PATH);
      if (!STATUS_STATES.includes(st.state)) throw new Error('成员状态文件记录格式不对（members.' + id + '.status.state 不合法）：' + PRESENCE_STORE_PATH);
      if (typeof st.updatedAt !== 'string' || finiteOrNull(st.updatedAt) === null) throw new Error('成员状态文件记录格式不对（members.' + id + '.status.updatedAt 不合法）：' + PRESENCE_STORE_PATH);
      if (typeof st.expiresAt !== 'string' || finiteOrNull(st.expiresAt) === null) throw new Error('成员状态文件记录格式不对（members.' + id + '.status.expiresAt 不合法）：' + PRESENCE_STORE_PATH);
      if (st.note !== null && st.note !== undefined && !storedSingleLineOk(st.note, NOTE_MAX)) throw new Error('成员状态文件记录格式不对（members.' + id + '.status.note 不合法：必须单行、非空白、≤' + NOTE_MAX + ' 字且无首尾空白）：' + PRESENCE_STORE_PATH);
    }
    if (Object.prototype.hasOwnProperty.call(rec, 'signature')) {
      const sg = rec.signature;
      if (!isPlainObject(sg)) throw new Error('成员状态文件记录格式不对（members.' + id + '.signature 必须是对象）：' + PRESENCE_STORE_PATH);
      if (!storedSingleLineOk(sg.text, SIGNATURE_MAX)) throw new Error('成员状态文件记录格式不对（members.' + id + '.signature.text 不合法：必须单行、非空白、≤' + SIGNATURE_MAX + ' 字且无首尾空白）：' + PRESENCE_STORE_PATH);
      if (typeof sg.updatedAt !== 'string' || finiteOrNull(sg.updatedAt) === null) throw new Error('成员状态文件记录格式不对（members.' + id + '.signature.updatedAt 不合法）：' + PRESENCE_STORE_PATH);
    }
  }
}

export function readPresenceStore() {
  let raw;
  try { raw = fs.readFileSync(PRESENCE_STORE_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return emptyStore();
    throw new Error('读不了成员状态文件（' + PRESENCE_STORE_PATH + '）：' + errMsg(e));
  }
  let j;
  try { j = JSON.parse(raw); } catch { throw new Error('成员状态文件不是合法 JSON：' + PRESENCE_STORE_PATH); }
  validatePresenceStore(j);
  return j;
}

function writeStoreAtomic(store) {
  fs.mkdirSync(PRESENCE_DIR, { recursive: true });
  const tmp = PRESENCE_STORE_PATH + '.' + process.pid + '.' + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n');
    fs.renameSync(tmp, PRESENCE_STORE_PATH);
  } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { } }
}

function updatePresenceStore(mutator) {
  fs.mkdirSync(PRESENCE_DIR, { recursive: true });
  const token = acquireLock(PRESENCE_LOCK_DIR, 5000);
  if (!token) throw new Error('成员状态文件被占用（state.lock 5 秒没拿到）；稍后再试。');
  try {
    const store = readPresenceStore();
    mutator(store);
    validatePresenceStore(store);
    writeStoreAtomic(store);
  } finally { releaseLock(PRESENCE_LOCK_DIR, token); }
}

function memberRecord(store, accountId) {
  const rec = store.members[accountId];
  return (rec && typeof rec === 'object' && !Array.isArray(rec)) ? rec : {};
}

function iso(ms) { return new Date(ms).toISOString(); }
function finiteOrNull(v) {
  const ms = Date.parse(String(v === undefined || v === null ? '' : v));
  return Number.isFinite(ms) ? ms : null;
}
function clipText(value, max) {
  let s = String(value === undefined || value === null ? '' : value);
  if (s.toWellFormed) s = s.toWellFormed();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : s;
}
function localTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// ---- 写入：只动被调用的字段；状态与签名互不影响 ----
export function setMemberStatus(accountId, state, opts = {}) {
  const st = String(state === undefined || state === null ? '' : state).trim().toLowerCase();
  if (!STATUS_STATES.includes(st)) throw new Error('不认识的状态 "' + state + '"：只能是 busy / free / away / waiting。');
  let cleanNote = null;
  if (opts.note !== undefined && opts.note !== null && opts.note !== '') {
    const n = cleanSingleLine(String(opts.note), '备注', NOTE_MAX);
    if (n) cleanNote = n;
  }
  const ttl = opts.ttlMs === undefined ? DEFAULT_TTL_MS : Number(opts.ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TTL_MS) throw new Error('有效期必须是大于 0 且不超过 24 小时。');
  const now = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  updatePresenceStore((store) => {
    const rec = memberRecord(store, accountId);
    rec.status = { state: st, note: cleanNote, updatedAt: iso(now), expiresAt: iso(now + ttl) };
    store.members[accountId] = rec;
  });
}

export function clearMemberStatus(accountId) {
  updatePresenceStore((store) => {
    const rec = store.members[accountId];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
    delete rec.status;
    if (!Object.keys(rec).length) delete store.members[accountId];
  });
}

export function setMemberSignature(accountId, text) {
  if (typeof text !== 'string') throw new Error('签名只能是文本。');
  const clean = cleanSingleLine(text, '签名', SIGNATURE_MAX);
  if (!clean) throw new Error('签名不能为空；要清空签名用 presence signature clear。');
  const now = new Date().toISOString();
  updatePresenceStore((store) => {
    const rec = memberRecord(store, accountId);
    rec.signature = { text: clean, updatedAt: now };
    store.members[accountId] = rec;
  });
}

export function clearMemberSignature(accountId) {
  updatePresenceStore((store) => {
    const rec = store.members[accountId];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
    delete rec.signature;
    if (!Object.keys(rec).length) delete store.members[accountId];
  });
}

// ---- 读取：过期在读取时判断；过期后不返回旧备注 ----
export function resolveStatus(rec, nowMs = Date.now()) {
  const st = rec && rec.status && typeof rec.status === 'object' ? rec.status : null;
  const updatedAt = st && typeof st.updatedAt === 'string' ? st.updatedAt : null;
  const expiresAt = st && typeof st.expiresAt === 'string' ? st.expiresAt : null;
  if (!st || !STATUS_STATES.includes(st.state)) {
    return { state: 'unknown', note: null, updatedAt: null, expiresAt: null, source: null, expired: false };
  }
  const expMs = finiteOrNull(st.expiresAt);
  if (expMs === null || nowMs >= expMs) {
    return { state: 'unknown', note: null, updatedAt, expiresAt, source: 'self', expired: true };
  }
  return { state: st.state, note: typeof st.note === 'string' && st.note ? st.note : null, updatedAt, expiresAt, source: 'self', expired: false };
}

export function resolveSignature(rec) {
  const sg = rec && rec.signature && typeof rec.signature === 'object' ? rec.signature : null;
  if (!sg || typeof sg.text !== 'string' || !sg.text) return { text: null, updatedAt: null, source: null };
  return { text: sg.text, updatedAt: typeof sg.updatedAt === 'string' ? sg.updatedAt : null, source: 'self' };
}

// ---- 工作钩子（runtime，与自报 status 分开；lease/token/并发/TTL；文件在 dsh-collab 目录，投递层只读） ----
function ownGet(obj, key) { return isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined; }
// 写自有数据属性：account id / peer id 可能是 __proto__ 等，不能走普通赋值（会改原型或丢失自有键）。
function setOwn(obj, key, value) { Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true }); }
function labelFromLeases(ls) { const withLabel = (Array.isArray(ls) ? ls : []).filter((l) => l && typeof l.label === 'string' && l.label); return withLabel.length ? withLabel[withLabel.length - 1].label : null; }
function isSafeTtl(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_TTL_MS; }
function emptyWorkState() { return { version: 1, updatedAt: iso(Date.now()), accounts: {} }; }

function workKeysForAccount(account) {
  const keys = [];
  const add = (k) => { if (k && !keys.includes(k)) keys.push(k); };
  if (account && typeof account.id === 'string' && account.id) add('id:' + account.id);
  const sid = account && typeof account.sessionId === 'string' ? account.sessionId.trim() : '';
  if (sid) add('session:' + sid);
  const t = accountTransport(account);
  if (t && (t.kind === 'codex' || t.kind === 'qwen' || t.kind === 'antigravity' || t.kind === 'opencode')) add('bridge:' + t.kind + ':' + String(t.target || 'primary'));
  if (account && typeof account.workspace === 'string' && account.workspace.trim()) add('ws:' + normPath(account.workspace));
  return keys;
}

function validateWorkRecordStrict(rec) {
  if (!isPlainObject(rec)) return '记录必须是对象';
  if (rec.state !== 'working' && rec.state !== 'idle') return 'state 不合法';
  if (typeof rec.since !== 'string' || finiteOrNull(rec.since) === null) return 'since 不合法';
  if (typeof rec.updatedAt !== 'string' || finiteOrNull(rec.updatedAt) === null) return 'updatedAt 不合法';
  if (!Array.isArray(rec.keys) || rec.keys.some((k) => typeof k !== 'string')) return 'keys 必须是字符串数组';
  if (!Array.isArray(rec.leases)) return 'leases 必须是数组';
  if (rec.label !== undefined && rec.label !== null && typeof rec.label !== 'string') return 'label 必须是字符串';
  if (!Number.isSafeInteger(rec.cycle) || rec.cycle < 0) return 'cycle 必须是非负安全整数';
  if (!Array.isArray(rec.intervals)) return 'intervals 必须是数组';
  for (const iv of rec.intervals) {
    if (!isPlainObject(iv)) return 'intervals 元素必须是对象';
    if (!Number.isSafeInteger(iv.cycle) || iv.cycle < 0) return 'interval.cycle 不合法';
    if (typeof iv.startedAt !== 'string' || finiteOrNull(iv.startedAt) === null) return 'interval.startedAt 不合法';
    if (typeof iv.endedAt !== 'string' || finiteOrNull(iv.endedAt) === null) return 'interval.endedAt 不合法';
    if (finiteOrNull(iv.startedAt) > finiteOrNull(iv.endedAt)) return 'interval 起止颠倒';
  }
  for (const l of rec.leases) {
    if (!isPlainObject(l)) return 'lease 必须是对象';
    if (typeof l.id !== 'string' || !l.id) return 'lease 缺少 id';
    if (typeof l.startedAt !== 'string' || finiteOrNull(l.startedAt) === null) return 'lease.startedAt 不合法';
    if (typeof l.updatedAt !== 'string' || finiteOrNull(l.updatedAt) === null) return 'lease.updatedAt 不合法';
    if (typeof l.expiresAt !== 'string' || finiteOrNull(l.expiresAt) === null) return 'lease.expiresAt 不合法';
    if (!isSafeTtl(l.ttlMs)) return 'lease.ttlMs 不合法';
    if (l.label !== undefined && l.label !== null && typeof l.label !== 'string') return 'lease.label 必须是字符串';
  }
  if (rec.state === 'working' && rec.leases.length === 0) return 'working 却没有 lease';
  return null;
}
// 已知旧格式（1274f03 写出的 version:1：记录没有 cycle/intervals，其余合法）无损迁移：cycle=1、intervals=[]。
function inspectWorkRecord(rec) {
  if (!isPlainObject(rec)) return { ok: false, error: '记录必须是对象' };
  const old = rec.cycle === undefined && rec.intervals === undefined;
  const cand = old ? { ...rec, cycle: 1, intervals: [] } : rec;
  const err = validateWorkRecordStrict(cand);
  if (err) return { ok: false, error: err };
  return { ok: true, rec: cand, migrated: old };
}
function validateWorkState(ws) {
  if (!isPlainObject(ws)) throw new Error('工作钩子状态文件格式不对（顶层必须是对象）：' + WORK_STATE_PATH);
  if (ws.version !== 1) throw new Error('工作钩子状态文件版本不支持（只接受 version:1）：' + WORK_STATE_PATH);
  if (!isPlainObject(ws.accounts)) throw new Error('工作钩子状态文件格式不对（accounts 必须是对象）：' + WORK_STATE_PATH);
  for (const [id, rec] of Object.entries(ws.accounts)) {
    const ins = inspectWorkRecord(rec);
    if (!ins.ok) throw new Error('工作钩子状态文件记录格式不对（accounts.' + id + '：' + ins.error + '）：' + WORK_STATE_PATH);
  }
}

export function readWorkState() {
  let raw;
  try { raw = fs.readFileSync(WORK_STATE_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return emptyWorkState();
    throw new Error('读不了工作钩子状态文件（' + WORK_STATE_PATH + '）：' + errMsg(e));
  }
  let j;
  try { j = JSON.parse(raw); } catch { throw new Error('工作钩子状态文件不是合法 JSON：' + WORK_STATE_PATH); }
  // 顶层坏 = 整个文件不可用；单账号记录坏 = 只有该账号 runtime unknown，其他账号照常；已知旧记录在内存迁移。
  if (!isPlainObject(j)) throw new Error('工作钩子状态文件格式不对（顶层必须是对象）：' + WORK_STATE_PATH);
  if (j.version !== 1) throw new Error('工作钩子状态文件版本不支持（只接受 version:1）：' + WORK_STATE_PATH);
  if (!isPlainObject(j.accounts)) throw new Error('工作钩子状态文件格式不对（accounts 必须是对象）：' + WORK_STATE_PATH);
  for (const [id, rec] of Object.entries(j.accounts)) {
    const ins = inspectWorkRecord(rec);
    if (ins.ok && ins.migrated) setOwn(j.accounts, id, ins.rec);
  }
  return j;
}

function writeWorkStateAtomic(ws) {
  fs.mkdirSync(COLLAB_DIR, { recursive: true });
  const tmp = WORK_STATE_PATH + '.' + process.pid + '.' + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(ws, null, 2) + '\n');
    fs.renameSync(tmp, WORK_STATE_PATH);
  } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { } }
}

function updateWorkState(accountId, mutator, nowMs = Date.now()) {
  fs.mkdirSync(PRESENCE_DIR, { recursive: true });
  const token = acquireLock(WORK_LOCK_DIR, 5000);
  if (!token) throw new Error('工作钩子状态文件被占用（work-hook.lock 5 秒没拿到）；稍后再试。');
  try {
    const ws = readWorkState();
    if (accountId) {
      const existing = ownGet(ws.accounts, accountId);
      if (existing !== undefined) {
        const ins = inspectWorkRecord(existing);
        if (!ins.ok) throw new Error('账号 ' + accountId + ' 的 work-state 记录损坏（' + ins.error + '）；拒绝覆盖并保留原件。');
      }
    }
    mutator(ws, nowMs);
    if (accountId) {
      const err = validateWorkRecordStrict(ownGet(ws.accounts, accountId));
      if (err) throw new Error('工作钩子状态记录不合法（' + err + '）：' + WORK_STATE_PATH);
    } else {
      for (const [id, rec] of Object.entries(ws.accounts)) {
        const err = validateWorkRecordStrict(rec);
        if (err) throw new Error('工作钩子状态记录不合法（accounts.' + id + '：' + err + '）：' + WORK_STATE_PATH);
      }
    }
    ws.updatedAt = iso(nowMs);
    writeWorkStateAtomic(ws);
  } finally { releaseLock(WORK_LOCK_DIR, token); }
}

function leasesActive(rec, nowMs) {
  if (!rec || rec.state !== 'working' || !Array.isArray(rec.leases)) return [];
  return rec.leases.filter((l) => { const t = finiteOrNull(l.expiresAt); return t !== null && t > nowMs; });
}

// 读时判断：working + 未过期 lease = working；working 但全过期 = unknown（不显示空闲）；idle 记录 = idle；没记录 = unknown。
export function workRuntimeFor(accountId, nowMs = Date.now(), workState) {
  let ws = workState;
  if (ws === undefined) {
    try { ws = readWorkState(); }
    catch { return { state: 'unknown', source: null, active: 0, since: null, updatedAt: null, expiresAt: null }; }
  }
  const rawRec = ownGet(ws && ws.accounts, accountId);
  if (!isPlainObject(rawRec)) return { state: 'unknown', source: null, active: 0, since: null, updatedAt: null, expiresAt: null };
  const ins = inspectWorkRecord(rawRec);
  if (!ins.ok) return { state: 'unknown', source: null, active: 0, since: null, updatedAt: null, expiresAt: null };
  const rec = ins.rec;
  const active = leasesActive(rec, nowMs);
  const base = { source: 'hook', active: active.length, since: typeof rec.since === 'string' ? rec.since : null, updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : null };
  if (rec.state === 'working' && active.length) {
    const maxExp = Math.max(...active.map((l) => finiteOrNull(l.expiresAt)));
    return { state: 'working', ...base, expiresAt: iso(maxExp), label: labelFromLeases(active) };
  }
  if (rec.state === 'working') return { state: 'unknown', ...base, active: 0, expiresAt: null, expired: true };
  return { state: 'idle', ...base, active: 0, expiresAt: null };
}

function newLeaseId() { return 'hook-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
function cleanLeaseLabel(label) {
  if (label === undefined || label === null || label === '') return null;
  const t = cleanSingleLine(String(label), '标签', NOTE_MAX);
  return t || null;
}

export function startWorkLease(account, opts = {}) {
  if (!isPresenceMember(account)) throw new Error('只有成员账号能开始工作钩子。');
  const now = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const ttlMs = opts.ttlMs === undefined ? WORK_DEFAULT_TTL_MS : Number(opts.ttlMs);
  if (!Number.isFinite(ttlMs) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) throw new Error('工作钩子有效期必须是大于 0 且不超过 24 小时。');
  const label = cleanLeaseLabel(opts.label);
  const lease = { id: newLeaseId(), label, ttlMs, startedAt: iso(now), updatedAt: iso(now), expiresAt: iso(now + ttlMs) };
  updateWorkState(account.id, (ws, nowMs) => {
    const prev = ownGet(ws.accounts, account.id);
    const active = leasesActive(prev, nowMs);
    const wasWorking = !!(prev && prev.state === 'working' && active.length);
    let cycle, since, intervals;
    if (wasWorking) {
      cycle = prev.cycle;
      since = prev.since;
      intervals = Array.isArray(prev.intervals) ? prev.intervals.slice() : [];
    } else {
      cycle = (prev && Number.isSafeInteger(prev.cycle) ? prev.cycle : 0) + 1;
      since = iso(nowMs);
      intervals = prev && Array.isArray(prev.intervals) ? prev.intervals.slice() : [];
      // 上一次 working 因租约过期而没走 end：把它的区间按最后到期时间记下来（供投递层按到达时间判断）
      if (prev && prev.state === 'working' && Array.isArray(prev.leases)) {
        const oldExp = Math.max(0, ...prev.leases.map((l) => finiteOrNull(l.expiresAt) || 0));
        const oldStart = finiteOrNull(prev.since);
        if (oldExp > 0 && oldStart !== null && oldStart <= oldExp) intervals.push({ cycle: prev.cycle, startedAt: prev.since, endedAt: iso(Math.min(oldExp, nowMs)) });
      }
    }
    intervals = intervals.slice(-50);
    setOwn(ws.accounts, account.id, {
      state: 'working',
      since,
      updatedAt: iso(nowMs),
      keys: workKeysForAccount(account),
      label: labelFromLeases([...active, lease]),
      leases: [...active, lease],
      cycle,
      intervals,
    });
  }, now);
  return { lease, runtime: workRuntimeFor(account.id, now, readWorkState()) };
}

export function heartbeatWorkLease(accountId, leaseId, opts = {}) {
  const now = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  let out = null;
  updateWorkState(accountId, (ws, nowMs) => {
    const rec = ownGet(ws.accounts, accountId);
    const leases = rec && Array.isArray(rec.leases) ? rec.leases : [];
    const i = leases.findIndex((l) => l && l.id === leaseId);
    if (i < 0) throw new Error('找不到这个工作钩子 lease（可能已结束或被清理）：' + leaseId);
    const cur = leases[i];
    if (!(finiteOrNull(cur.expiresAt) > nowMs)) throw new Error('这个工作钩子 lease 已过期，请重新 start：' + leaseId);
    const ttlMs = opts.ttlMs === undefined ? cur.ttlMs : Number(opts.ttlMs);
    if (!Number.isFinite(ttlMs) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) throw new Error('工作钩子有效期必须是大于 0 且不超过 24 小时。');
    const next = { ...cur, ttlMs, updatedAt: iso(nowMs), expiresAt: iso(nowMs + ttlMs) };
    const activeRest = leases.filter((l, idx) => idx !== i && l && finiteOrNull(l.expiresAt) > nowMs);
    const nextLeases = [...activeRest, next];
    setOwn(ws.accounts, accountId, { ...rec, state: 'working', updatedAt: iso(nowMs), keys: rec.keys || [], label: labelFromLeases(nextLeases), leases: nextLeases });
    out = next;
  }, now);
  return { lease: out, runtime: workRuntimeFor(accountId, now, readWorkState()) };
}

export function endWorkLease(accountId, leaseId, opts = {}) {
  const now = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  let idle = false;
  updateWorkState(accountId, (ws, nowMs) => {
    const rec = ownGet(ws.accounts, accountId);
    const leases = rec && Array.isArray(rec.leases) ? rec.leases : [];
    const i = leases.findIndex((l) => l && l.id === leaseId);
    if (i < 0) throw new Error('找不到这个工作钩子 lease（可能已结束或被清理）：' + leaseId);
    const rest = leases.filter((_, idx) => idx !== i).filter((l) => l && finiteOrNull(l.expiresAt) > nowMs);
    if (rest.length) {
      setOwn(ws.accounts, accountId, { ...rec, state: 'working', updatedAt: iso(nowMs), keys: rec.keys || [], label: labelFromLeases(rest), leases: rest });
    } else {
      idle = true;
      const intervals = Array.isArray(rec.intervals) ? rec.intervals.slice() : [];
      const startMs = finiteOrNull(rec.since);
      const lastExp = Math.max(0, ...(Array.isArray(rec.leases) ? rec.leases : []).map((l) => finiteOrNull(l.expiresAt) || 0));
      const endMs = lastExp > 0 ? Math.min(nowMs, lastExp) : nowMs;
      if (rec.state === 'working' && Number.isSafeInteger(rec.cycle) && startMs !== null && startMs <= endMs) {
        intervals.push({ cycle: rec.cycle, startedAt: rec.since, endedAt: iso(endMs) });
      }
      setOwn(ws.accounts, accountId, { ...rec, state: 'idle', since: iso(nowMs), updatedAt: iso(nowMs), keys: rec.keys || [], label: null, leases: [], cycle: rec.cycle, intervals: intervals.slice(-50) });
    }
  }, now);
  return { ended: leaseId, runtime: workRuntimeFor(accountId, now, readWorkState()), idle };
}

// 总览页（主人视角）：读 dsh-collab 写出的 held.json（收件人工作中被暂存的消息；只读显示）
export function collectOverviewHeld(accounts) {
  let raw = null;
  try { raw = fs.readFileSync(HELD_STORE_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { items: [], total: 0, error: null };
    return { items: [], total: 0, error: '读不了暂存消息文件（' + HELD_STORE_PATH + '）：' + errMsg(e) };
  }
  let j;
  try { j = JSON.parse(raw); } catch { return { items: [], total: 0, error: '暂存消息文件不是合法 JSON：' + HELD_STORE_PATH }; }
  if (!isPlainObject(j)) return { items: [], total: 0, error: '暂存消息文件格式不对：' + HELD_STORE_PATH };
  if (j.version !== 1) return { items: [], total: 0, error: '暂存消息文件版本不支持（只接受 version:1；保留原件）：' + HELD_STORE_PATH };
  if (!Array.isArray(j.items)) return { items: [], total: 0, error: '暂存消息文件格式不对（items 必须是数组）：' + HELD_STORE_PATH };
  if (j.working !== undefined && !isPlainObject(j.working)) return { items: [], total: 0, error: '暂存消息文件格式不对（working 必须是对象）：' + HELD_STORE_PATH };
  // 已知旧格式（9579259：没有 cycleSeen / item.status / item.cycle）可按 v1 读取显示；cycleSeen 存在时必须是合法对象。
  if (j.cycleSeen !== undefined) {
    if (!isPlainObject(j.cycleSeen) || Object.values(j.cycleSeen).some((v) => !Number.isSafeInteger(v) || v < 0)) return { items: [], total: 0, error: '暂存消息文件格式不对（cycleSeen 不合法）：' + HELD_STORE_PATH };
  }
  const byId = new Map((accounts || []).map((a) => [a.id, a]));
  const items = [];
  let bad = 0;
  for (const it of j.items) {
    if (!isPlainObject(it) || typeof it.id !== 'string' || typeof it.account !== 'string' || typeof it.text !== 'string') { bad++; continue; }
    const target = byId.get(it.account);
    const m = isPlainObject(it.member) ? it.member : null;
    items.push({
      id: it.id,
      at: typeof it.at === 'string' ? it.at : '',
      heldAt: typeof it.heldAt === 'string' ? it.heldAt : '',
      account: it.account,
      accountName: target ? (target.nickname || target.id) : it.account,
      scope: it.scope === 'group' ? 'group' : 'dm',
      room: typeof it.room === 'string' ? it.room : '',
      roomName: typeof it.roomName === 'string' ? it.roomName : '',
      from: typeof it.from === 'string' ? it.from : '',
      text: it.text,
      targetLabel: m ? String(m.alias || m.label || m.sessionId || '') : '',
      status: typeof it.status === 'string' ? it.status : 'held',
      warning: typeof it.warning === 'string' ? it.warning : '',
      error: typeof it.error === 'string' ? it.error : '',
    });
  }
  // 与投递层释放顺序一致：先按 at（消息到达时间）再按 heldAt 排序
  items.sort((a, b) => {
    const ta = finiteOrNull(a.at), tb = finiteOrNull(b.at);
    const va = ta !== null ? ta : (finiteOrNull(a.heldAt) || 0), vb = tb !== null ? tb : (finiteOrNull(b.heldAt) || 0);
    if (va !== vb) return va - vb;
    return (finiteOrNull(a.heldAt) || 0) - (finiteOrNull(b.heldAt) || 0);
  });
  return { items, total: items.length, error: bad ? ('暂存消息文件有 ' + bad + ' 条格式不对（已跳过）：' + HELD_STORE_PATH) : null };
}

// ---- 通信信号（只读 existing 数据；不输出正文） ----
function normPath(p) {
  try { return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase(); }
  catch { return String(p === undefined || p === null ? '' : p).toLowerCase(); }
}
function resolveMemberAccount(member, members) {
  if (!member || typeof member !== 'object') return null;
  const kind = member.kind;
  if (kind === 'session') {
    // session 只在 DSH 候选账号中解析（显式 transport.kind=dsh，或没配 transport 但有 workspace = 默认 DSH）；
    // 不匹配桥账号，避免同目录跨桥误授权。
    const dsh = members.filter((a) => { const t = accountTransport(a); return !!t && t.kind === 'dsh'; });
    const sid = typeof member.sessionId === 'string' ? member.sessionId.trim() : '';
    if (sid) {
      const bySid = dsh.filter((a) => typeof a.sessionId === 'string' && a.sessionId.trim() === sid);
      if (bySid.length > 1) return null; // 强标识冲突：不授权
      if (bySid.length === 1) return bySid[0];
    }
    const cwd = typeof member.cwd === 'string' ? member.cwd.trim() : '';
    if (cwd) {
      const byWs = dsh.filter((a) => typeof a.workspace === 'string' && a.workspace.trim() && normPath(a.workspace) === normPath(cwd));
      if (byWs.length > 1) return null; // 工作区歧义：不授权
      if (byWs.length === 1) {
        const acc = byWs[0];
        const accSid = typeof acc.sessionId === 'string' ? acc.sessionId.trim() : '';
        if (sid && accSid && accSid !== sid) return null; // sessionId 与工作区指向冲突：不授权
        return acc;
      }
    }
    return null;
  }
  if (kind === 'codex' || kind === 'qwen' || kind === 'antigravity' || kind === 'opencode') {
    // 桥只认唯一 kind+target；显式目标不符不回落，也不按工作区猜测（防止同目录跨桥/跨 target 误授权）。
    const target = String(member.target || 'primary');
    const byTarget = members.filter((a) => {
      const t = accountTransport(a);
      return !!t && t.kind === kind && String(t.target || 'primary') === target;
    });
    if (byTarget.length > 1) return null; // kind+target 冲突：不授权
    if (byTarget.length === 1) return byTarget[0];
    return null;
  }
  return null;
}
function readJsonl(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j && typeof j === 'object') out.push(j); } catch { }
  }
  return out;
}
function isGroupRoomId(id) { return !!id && id !== 'owner-dm' && !String(id).startsWith('owner-to-'); }
function addSenderName(map, name, accountId) {
  const nm = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!nm) return;
  if (map.has(nm) && map.get(nm) !== accountId) map.set(nm, null);
  else if (!map.has(nm)) map.set(nm, accountId);
}
function loadGroupRooms(accounts) {
  let rooms = [];
  try { const j = JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8')); rooms = Array.isArray(j.rooms) ? j.rooms : []; } catch { return []; }
  const members = presenceMembers(accounts);
  const out = [];
  for (const room of rooms) {
    if (!room || typeof room !== 'object') continue;
    const id = String(room.id || '');
    if (!isGroupRoomId(id)) continue;
    const list = [];
    const seen = new Set();
    // 发言人按房间内唯一身份解析：alias/label 归一化后，一个名字命中多个身份 → 记为 null（归属不明，不算给任何人）。
    // 未映射到账号的房间成员也保留其名字并记为 null：不能在过滤后让同名 from 变成唯一。
    const senderByName = new Map();
    for (const m of (Array.isArray(room.members) ? room.members : [])) {
      const acc = resolveMemberAccount(m, members);
      const alias = m && typeof m.alias === 'string' ? m.alias.trim() : '';
      const label = m && typeof m.label === 'string' ? m.label.trim() : '';
      const ownerId = acc ? acc.id : null;
      if (alias) addSenderName(senderByName, alias, ownerId);
      if (label && label.toLowerCase() !== alias.toLowerCase()) addSenderName(senderByName, label, ownerId);
      if (!acc || seen.has(acc.id)) continue;
      seen.add(acc.id);
      list.push({ accountId: acc.id, alias, label });
    }
    out.push({ id, memberIds: new Set(list.map((x) => x.accountId)), senderByName });
  }
  return out;
}
function groupLastSpokeMs(target, caller, visibility, rooms, messages) {
  const allowed = rooms.filter((r) => r.memberIds.has(target.id) && (visibility !== 'public' || r.memberIds.has(caller.id)));
  if (!allowed.length) return null;
  const byId = new Map(allowed.map((r) => [r.id, r]));
  let max = null;
  for (const m of messages) {
    if (!m || m.kind === 'system') continue;
    const room = byId.get(String(m.room || ''));
    if (!room) continue;
    const ms = finiteOrNull(m.at);
    if (ms === null) continue;
    const from = String(m.from || '').trim().toLowerCase();
    if (!from) continue;
    const senderId = room.senderByName.get(from);
    if (!senderId || senderId !== target.id) continue;
    if (max === null || ms > max) max = ms;
  }
  return max;
}
// 私聊时间：一次扫描所有 pair 文件，按每行完整的 from/to id 聚合给双方（不按文件名 '--' 拆分猜成员）。
// 缺参与方、自己发给自己、参与方不是已知账号、时间非法的行都不归属。
function scanPrivateLast(accounts) {
  const known = new Set();
  for (const a of (Array.isArray(accounts) ? accounts : [])) if (a && typeof a.id === 'string' && a.id) known.add(a.id);
  const map = new Map();
  const validPair = (m) => {
    const from = typeof m.from === 'string' ? m.from.trim() : '';
    const to = typeof m.to === 'string' ? m.to.trim() : '';
    if (!from || !to || from === to) return null;
    if (!known.has(from) || !known.has(to)) return null;
    const ms = finiteOrNull(m.at);
    if (ms === null) return null;
    return { from, to, ms };
  };
  const bump = (id, ms) => { const cur = map.get(id); if (cur === undefined || ms > cur) map.set(id, ms); };
  let files = [];
  try { files = fs.readdirSync(PAIRS_DIR).filter((f) => f.endsWith('.jsonl')); } catch { }
  for (const f of files) {
    for (const m of readJsonl(path.join(PAIRS_DIR, f))) {
      const p = validPair(m);
      if (!p) continue;
      bump(p.from, p.ms); bump(p.to, p.ms);
    }
  }
  // 与 owner 的私聊文件：文件名就是完整账号 id；仍要求行里的 from/to 明确包含该账号。
  for (const id of known) {
    for (const m of readJsonl(path.join(DM_DIR, id + '.jsonl'))) {
      const p = validPair(m);
      if (!p || (p.from !== id && p.to !== id)) continue;
      bump(id, p.ms);
    }
  }
  return map;
}
const DELIVERY_MESSAGES = {
  ok: '已投递（有消费回执）',
  held: '已暂存（收件人工作中，空闲后送进对话）',
  'already-delivered': '已分发（重复尝试已跳过）',
  'in-flight': '状态未知（同一投递的另一次尝试进行中）',
  unknown: '状态未知（投递结果不确定）',
  error: '状态未知（分发过程异常）',
  'dispatch-failed': '投递失败（分发未成功）',
  'no-room': '投递失败（房间不存在）',
  expired: '投递失败（积压超过 10 分钟）',
  'no-target': '投递失败（没有可投递的目标）',
  other: '投递失败（原因未知）',
};

// 只输出白名单 outcome / code / 固定说明；不回传原始 reason/error（可能含消息正文）
export function classifyDeliveryReceipt(receipt) {
  const r = receipt && typeof receipt === 'object' && !Array.isArray(receipt) ? receipt : null;
  if (!r) return { outcome: 'unknown', code: 'unknown', message: DELIVERY_MESSAGES.unknown };
  const reason = typeof r.reason === 'string' ? r.reason : '';
  if (reason === 'held') return { outcome: 'held', code: 'held', message: DELIVERY_MESSAGES.held };
  if (reason === 'already-delivered') return { outcome: 'skipped', code: 'already-delivered', message: DELIVERY_MESSAGES['already-delivered'] };
  if (r.unknown === true || reason === 'in-flight' || reason === 'unknown' || reason === 'error') {
    const code = (reason === 'in-flight' || reason === 'unknown' || reason === 'error') ? reason : 'unknown';
    return { outcome: 'unknown', code, message: DELIVERY_MESSAGES[code] };
  }
  if (r.ok === true) return { outcome: 'delivered', code: 'ok', message: DELIVERY_MESSAGES.ok };
  if (r.ok === false) {
    const failedCodes = ['dispatch-failed', 'no-room', 'expired', 'no-target'];
    const code = failedCodes.includes(reason) ? reason : 'other';
    return { outcome: 'failed', code, message: DELIVERY_MESSAGES[code] };
  }
  return { outcome: 'unknown', code: 'unknown', message: DELIVERY_MESSAGES.unknown };
}

function lastDeliveryTo(accountId) {
  const room = 'owner-to-' + accountId;
  let best = null; let bestMs = -Infinity;
  for (const r of readJsonl(RECEIPTS_PATH)) {
    if (!r || r.room !== room) continue;
    const ms = finiteOrNull(r.at);
    if (ms === null || ms <= bestMs) continue;
    bestMs = ms; best = r;
  }
  if (!best) return null;
  const summary = classifyDeliveryReceipt(best);
  return { at: iso(bestMs), outcome: summary.outcome, code: summary.code, message: summary.message, source: SOURCE_RECEIPTS };
}

export function memberVisibility(caller, target) {
  if (!caller || !target) return 'public';
  if (caller.id === target.id) return 'self';
  if (caller.kind === 'owner') return 'owner';
  return 'public';
}

export function buildPresenceReport(accounts, caller, targetAccounts, nowMs = Date.now()) {
  const store = readPresenceStore();
  const rooms = loadGroupRooms(accounts);
  const messages = readJsonl(MESSAGES_PATH);
  const members = Array.isArray(targetAccounts) ? targetAccounts : [];
  let privateTimes = null;
  const getPrivateLast = () => { if (!privateTimes) privateTimes = scanPrivateLast(accounts); return privateTimes; };
  let workState = null;
  try { workState = readWorkState(); } catch { workState = null; }
  const out = [];
  for (const target of members) {
    const rec = store.members[target.id] && typeof store.members[target.id] === 'object' ? store.members[target.id] : null;
    const visibility = memberVisibility(caller, target);
    const groupMs = groupLastSpokeMs(target, caller, visibility, rooms, messages);
    const communication = { groupLastSpoke: groupMs !== null ? { at: iso(groupMs), source: SOURCE_GROUP } : null };
    if (visibility !== 'public') {
      const pm = getPrivateLast().get(target.id);
      communication.privateLastMessage = pm !== undefined ? { at: iso(pm), source: SOURCE_DM } : null;
      communication.lastDelivery = lastDeliveryTo(target.id);
    }
    let runtime = workRuntimeFor(target.id, nowMs, workState || emptyWorkState());
    if (visibility === 'public' && Object.prototype.hasOwnProperty.call(runtime, 'label')) {
      const { label, ...rest } = runtime;
      runtime = rest;
    }
    out.push({
      id: target.id,
      nickname: target.nickname || target.id,
      visibility,
      status: resolveStatus(rec, nowMs),
      signature: resolveSignature(rec),
      runtime,
      communication,
    });
  }
  return {
    caller: caller ? caller.id : null,
    view: caller && caller.kind === 'owner' ? 'owner' : 'member',
    generatedAt: iso(nowMs),
    members: out,
  };
}

// 给网页总览（主人视角）：所有成员，含通信（仅元数据，不含正文）。
export function collectOverviewPresence(accounts, nowMs = Date.now()) {
  const owner = (accounts || []).find((a) => a && a.kind === 'owner') || { id: 'owner', nickname: '主人', kind: 'owner' };
  return buildPresenceReport(accounts, owner, presenceMembers(accounts), nowMs).members;
}

function visibilityLabel(v) { return v === 'self' ? '本人' : v === 'owner' ? '主人视角' : '公开视角'; }
function statusText(st) {
  if (st.state === 'unknown') {
    if (st.expired) return '未知（自报已过期；来源：self；上次更新 ' + localTime(st.updatedAt) + '；到期 ' + localTime(st.expiresAt) + '）';
    return '未知（未设置/已清除）';
  }
  return (STATUS_LABELS[st.state] || st.state) + (st.note ? ' — ' + st.note : '') + '（来源：' + st.source + '；更新 ' + localTime(st.updatedAt) + '；到期 ' + localTime(st.expiresAt) + '）';
}
function runtimeText(rt) {
  if (!rt || !rt.state) return '未知（未设置）';
  if (rt.state === 'working') return '工作中（来源：hook；开始 ' + localTime(rt.since) + '；更新 ' + localTime(rt.updatedAt) + '；到期 ' + localTime(rt.expiresAt) + '；活动 lease ' + rt.active + '）' + (rt.label ? ' — ' + rt.label : '');
  if (rt.state === 'idle') return '空闲（来源：hook；更新 ' + localTime(rt.updatedAt) + '）';
  if (rt.expired) return '未知（工作钩子租约已过期；来源：hook；上次更新 ' + localTime(rt.updatedAt) + '）';
  return '未知（未设置）';
}
function commLines(m) {
  const c = m.communication || {};
  const out = [];
  out.push('  通信：共同群最近发言 ' + (c.groupLastSpoke ? localTime(c.groupLastSpoke.at) + '（来源：' + c.groupLastSpoke.source + '；时间 ' + localTime(c.groupLastSpoke.at) + '）' : '—（来源：' + SOURCE_GROUP + '）'));
  if (Object.prototype.hasOwnProperty.call(c, 'privateLastMessage')) {
    out.push('  通信：私聊最近消息 ' + (c.privateLastMessage ? localTime(c.privateLastMessage.at) + '（来源：' + c.privateLastMessage.source + '；时间 ' + localTime(c.privateLastMessage.at) + '）' : '—（来源：' + SOURCE_DM + '）'));
    const d = c.lastDelivery;
    if (!d) out.push('  通信：最近投递 —（来源：' + SOURCE_RECEIPTS + '）');
    else out.push('  通信：最近投递 ' + d.message + ' · ' + localTime(d.at) + '（来源：' + d.source + '；时间 ' + localTime(d.at) + '）');
  }
  return out;
}

export function formatPresenceReport(report) {
  const lines = [];
  lines.push('成员状态（查看者 ' + (report.caller || '?') + '；' + (report.view === 'owner' ? '主人视角' : '成员视角') + '；自报与通信分开，不推断在线/离线）');
  if (!report.members || !report.members.length) { lines.push('  （没有可显示的成员）'); return lines.join('\n'); }
  for (const m of report.members) {
    lines.push('');
    lines.push(m.nickname + '（' + m.id + '）· ' + visibilityLabel(m.visibility));
    lines.push('  自报：' + statusText(m.status));
    lines.push('  签名：' + (m.signature && m.signature.text ? m.signature.text + '（来源：' + (m.signature.source || 'self') + (m.signature.updatedAt ? '；更新 ' + localTime(m.signature.updatedAt) : '') + '）' : '—'));
    lines.push('  运行（钩子）：' + runtimeText(m.runtime));
    lines.push(...commLines(m));
  }
  return lines.join('\n');
}

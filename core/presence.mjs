// core/presence.mjs —— 成员状态（presence）：公开自报状态 + 个性签名 + 按权限的通信信号。
// 原则：自报与通信分开、注明来源/时间；不推断在线/离线/空闲；不叫醒、不增未读。
// 数据：data/presence/state.json（AGENTS_FRONT_DATA 隔离）；读取时判断过期，不跑后台时钟。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_ROOT, WECHAT_DATA } from './paths.mjs';
import { COLLAB_DIR, ROOMS_PATH, MESSAGES_PATH } from './transport.mjs';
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
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) throw new Error(label + '只能是一行，不能包含换行或控制字符。');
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

export function readPresenceStore() {
  let raw;
  try { raw = fs.readFileSync(PRESENCE_STORE_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return emptyStore();
    throw new Error('读不了成员状态文件（' + PRESENCE_STORE_PATH + '）：' + errMsg(e));
  }
  let j;
  try { j = JSON.parse(raw); } catch { throw new Error('成员状态文件不是合法 JSON：' + PRESENCE_STORE_PATH); }
  if (!j || typeof j !== 'object' || Array.isArray(j) || !j.members || typeof j.members !== 'object' || Array.isArray(j.members)) {
    throw new Error('成员状态文件格式不对（需要 {"version":1,"members":{...}}）：' + PRESENCE_STORE_PATH);
  }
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
    if (!store.members || typeof store.members !== 'object' || Array.isArray(store.members)) throw new Error('成员状态文件格式不对（members 不是对象）：' + PRESENCE_STORE_PATH);
    mutator(store);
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

// ---- 通信信号（只读 existing 数据；不输出正文） ----
function normPath(p) {
  try { return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase(); }
  catch { return String(p === undefined || p === null ? '' : p).toLowerCase(); }
}
function accountKeys(acc) {
  const s = new Set();
  for (const x of [acc.id, acc.nickname, ...(Array.isArray(acc.aliases) ? acc.aliases : [])]) {
    if (x !== undefined && x !== null && String(x).trim()) s.add(String(x).toLowerCase());
  }
  return s;
}
function memberMatchesAccount(member, acc) {
  if (!member || !acc) return false;
  if (member.kind === 'session') {
    if (acc.sessionId && member.sessionId && String(acc.sessionId) === String(member.sessionId)) return true;
    if (acc.workspace && member.cwd && normPath(acc.workspace) === normPath(member.cwd)) return true;
  }
  if (member.kind === 'codex' || member.kind === 'qwen' || member.kind === 'antigravity') {
    const t = acc.transport || {};
    if (t.kind === member.kind && String(t.target || 'primary') === String(member.target || 'primary')) return true;
  }
  const keys = accountKeys(acc);
  return [member.alias, member.label].some((x) => x && keys.has(String(x).toLowerCase()));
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
    for (const m of (Array.isArray(room.members) ? room.members : [])) {
      const acc = members.find((a) => memberMatchesAccount(m, a));
      if (!acc || seen.has(acc.id)) continue;
      seen.add(acc.id);
      const names = accountKeys(acc);
      for (const x of [m.alias, m.label]) if (x && String(x).trim()) names.add(String(x).toLowerCase());
      list.push({ accountId: acc.id, names });
    }
    out.push({ id, memberIds: new Set(list.map((x) => x.accountId)), members: list });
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
    const from = String(m.from || '').toLowerCase();
    if (!from) continue;
    const info = room.members.find((x) => x.accountId === target.id);
    if (!info || !info.names.has(from)) continue;
    if (max === null || ms > max) max = ms;
  }
  return max;
}
function maxAtInJsonl(file) {
  let max = null;
  for (const m of readJsonl(file)) {
    const ms = finiteOrNull(m.at);
    if (ms !== null && (max === null || ms > max)) max = ms;
  }
  return max;
}
function privateLastMs(accountId) {
  let max = maxAtInJsonl(path.join(DM_DIR, accountId + '.jsonl'));
  let files = [];
  try { files = fs.readdirSync(PAIRS_DIR).filter((f) => f.endsWith('.jsonl')); } catch { }
  for (const f of files) {
    const parts = f.slice(0, -6).split('--');
    if (!parts.includes(accountId)) continue;
    const t = maxAtInJsonl(path.join(PAIRS_DIR, f));
    if (t !== null && (max === null || t > max)) max = t;
  }
  return max;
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
  return {
    at: iso(bestMs),
    ok: best.ok === true ? true : best.ok === false ? false : null,
    reason: typeof best.reason === 'string' && best.reason ? clipText(best.reason, 120) : null,
    error: typeof best.error === 'string' && best.error ? clipText(best.error, 160) : null,
    source: SOURCE_RECEIPTS,
  };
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
  const out = [];
  for (const target of members) {
    const rec = store.members[target.id] && typeof store.members[target.id] === 'object' ? store.members[target.id] : null;
    const visibility = memberVisibility(caller, target);
    const groupMs = groupLastSpokeMs(target, caller, visibility, rooms, messages);
    const communication = { groupLastSpoke: groupMs !== null ? { at: iso(groupMs), source: SOURCE_GROUP } : null };
    if (visibility !== 'public') {
      const pm = privateLastMs(target.id);
      communication.privateLastMessage = pm !== null ? { at: iso(pm), source: SOURCE_DM } : null;
      communication.lastDelivery = lastDeliveryTo(target.id);
    }
    out.push({
      id: target.id,
      nickname: target.nickname || target.id,
      visibility,
      status: resolveStatus(rec, nowMs),
      signature: resolveSignature(rec),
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
function commLines(m) {
  const c = m.communication || {};
  const out = [];
  out.push('  通信：共同群最近发言 ' + (c.groupLastSpoke ? localTime(c.groupLastSpoke.at) + '（来源：' + c.groupLastSpoke.source + '；时间 ' + localTime(c.groupLastSpoke.at) + '）' : '—（来源：' + SOURCE_GROUP + '）'));
  if (Object.prototype.hasOwnProperty.call(c, 'privateLastMessage')) {
    out.push('  通信：私聊最近消息 ' + (c.privateLastMessage ? localTime(c.privateLastMessage.at) + '（来源：' + c.privateLastMessage.source + '；时间 ' + localTime(c.privateLastMessage.at) + '）' : '—（来源：' + SOURCE_DM + '）'));
    const d = c.lastDelivery;
    if (!d) out.push('  通信：最近投递 —（来源：' + SOURCE_RECEIPTS + '）');
    else {
      const outcome = d.ok === true ? '成功' : d.ok === false ? '失败' : '状态未知';
      const extra = d.reason ? '（' + d.reason + '）' : (d.error ? '（' + d.error + '）' : '');
      out.push('  通信：最近投递 ' + outcome + extra + ' · ' + localTime(d.at) + '（来源：' + d.source + '；时间 ' + localTime(d.at) + '）');
    }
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
    lines.push(...commLines(m));
  }
  return lines.join('\n');
}

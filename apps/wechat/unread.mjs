// apps/wechat/unread.mjs —— 微信 app 的未读：朋友圈（别人新发的）+ 私聊（收到没看）。
// 也可以被 CLI 直接 import（dmUnreadList / markDmRead）。
import fs from 'node:fs';
import path from 'node:path';
import { WECHAT_DATA } from '../../core/paths.mjs';
import { dmTextRecordFor } from '../../core/dm-records.mjs';

const MOMENTS_POSTS = path.join(WECHAT_DATA, 'moments', 'posts.jsonl');
const MOMENTS_READS = path.join(WECHAT_DATA, 'moments', 'reads.json');
const DM_DIR = path.join(WECHAT_DATA, 'dm');
const PAIRS_DIR = path.join(DM_DIR, 'pairs');
const DM_READS = path.join(WECHAT_DATA, 'dm-reads.json');

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
// 只读自有属性：账号/对象 id 可能是 constructor / __proto__ 等原型上的名字，不能读到继承属性。
function ownGet(obj, key) {
  if (!isPlainObject(obj)) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}
// 游标/消息序号统一要求：非负安全整数（JSON 里的数字；字符串、NaN、小数、负数、超出安全范围都不算）。
export function isSafeDmSeq(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}
function readJsonl(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const m = JSON.parse(line); if (m && typeof m === 'object') out.push(m); } catch { }
  }
  return out;
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function momentsUnread(accountId) {
  const posts = readJsonl(MOMENTS_POSTS);
  if (!posts.length) return 0;
  const seen = Number(readJson(MOMENTS_READS, {})[accountId] || 0);
  return posts.filter((p) => Number(p.seq) > seen && p.author !== accountId).length;
}

export function dmThreadFile(meId, peerId) {
  if (peerId === 'owner') return path.join(DM_DIR, meId + '.jsonl');
  const key = [String(meId), String(peerId)].sort().join('--');
  return path.join(PAIRS_DIR, key + '.jsonl');
}

// 读取某个方向（meId 看 peerId）的已读游标；没有记录为 0。
export function dmReadCursor(meId, peerId) {
  const reads = readJson(DM_READS, {});
  const v = ownGet(ownGet(reads, meId), peerId);
  return isSafeDmSeq(v) ? v : 0;
}

// 收到的（不是自己发的）且在游标之后的消息数。
export function dmUnread(meId, peerId) {
  const msgs = readJsonl(dmThreadFile(meId, peerId)).filter((m) => dmTextRecordFor(m, meId, peerId));
  if (!msgs.length) return 0;
  const seen = dmReadCursor(meId, peerId);
  let n = 0;
  for (const m of msgs) if (m && m.from !== meId && isSafeDmSeq(m.seq) && m.seq > seen) n++;
  return n;
}

// 看完某个私聊后调：游标设为本对真实最大 seq（旧版可能被同名文件里其他 pair 顶高，这里会把它降回本对最大）。
export function markDmRead(meId, peerId) {
  const msgs = readJsonl(dmThreadFile(meId, peerId)).filter((m) => dmTextRecordFor(m, meId, peerId));
  if (!msgs.length) return;
  const seqs = msgs.map((m) => m.seq).filter(isSafeDmSeq);
  if (!seqs.length) return; // 没有任何合法序号：宁可不写，也不写 NaN/null
  const max = Math.max(...seqs);
  const raw = readJson(DM_READS, {});
  const reads = isPlainObject(raw) ? raw : {};
  const rawMine = ownGet(reads, meId);
  const mine = isPlainObject(rawMine) ? rawMine : {};
  if (ownGet(mine, peerId) === max) return;
  // defineProperty：即使 id 是 '__proto__'，也写成自有数据属性，不改原型。
  const nextMine = { ...mine };
  Object.defineProperty(nextMine, peerId, { value: max, enumerable: true, configurable: true, writable: true });
  Object.defineProperty(reads, meId, { value: nextMine, enumerable: true, configurable: true, writable: true });
  writeJsonAtomic(DM_READS, reads);
}

export function dmUnreadList(accounts, meId) {
  const list = [];
  for (const a of accounts) {
    if (a.id === meId || a.kind === 'bridge') continue;
    const n = dmUnread(meId, a.id);
    if (n > 0) list.push({ id: a.id, name: a.nickname || a.id, count: n });
  }
  return list.sort((x, y) => y.count - x.count);
}

// app.json 的 unread 提供者：给 agent status 用
export default function unread({ accounts, accountId }) {
  const dm = dmUnreadList(accounts, accountId);
  const moments = momentsUnread(accountId);
  const dmTotal = dm.reduce((s, x) => s + x.count, 0);
  const lines = [];
  if (dm.length) lines.push('微信 · 私聊：' + dm.map((x) => x.name + ' ×' + x.count).join('、') + '   （dm <对象> 看）');
  if (moments) lines.push('微信 · 朋友圈：' + moments + ' 条新动态   （moments list 看）');
  return { count: dmTotal + moments, lines };
}

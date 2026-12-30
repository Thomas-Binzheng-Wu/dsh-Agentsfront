// core/search.mjs —— 跨 app 搜索（只读）：私聊 / 朋友圈（含评论） / 备忘录。
// 权限：owner 看全部；普通账号只看自己参与的私聊（dm/<自己>.jsonl + pairs 含自己）、公开的朋友圈、和自己有关的备忘录（owner/to 是自己）。
// 匹配：查询按空白分词，全部命中（不区分大小写，对 text）；结果按时间倒序，--limit 截断。
import fs from 'node:fs';
import path from 'node:path';
import { WECHAT_DATA } from './paths.mjs';
import { findAccount } from './accounts.mjs';
import { readNotes } from '../apps/memo/lib.mjs';
import { dmPairOf, dmTextRecordFor, dmThreadKey } from './dm-records.mjs';

const DM_DIR = path.join(WECHAT_DATA, 'dm');
const PAIRS_DIR = path.join(DM_DIR, 'pairs');
const POSTS_PATH = path.join(WECHAT_DATA, 'moments', 'posts.jsonl');
const INTER_PATH = path.join(WECHAT_DATA, 'moments', 'interactions.jsonl');

function readJsonlFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { items: [], error: null };
    return { items: [], error: '读不了 ' + path.basename(file) + '：' + (e && e.message ? e.message : e) };
  }
  const items = []; let bad = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const v = JSON.parse(line); if (v && typeof v === 'object') items.push(v); else bad++; } catch { bad++; }
  }
  return { items, error: bad ? path.basename(file) + ' 有 ' + bad + ' 行解析失败（已跳过）' : null };
}

export function localTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function parseBound(v, endOfDay) {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
    if (Number.isNaN(d.getTime())) throw new Error('时间格式不对：' + s);
    return d.getTime();
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error('时间格式不对：' + s + '（用 YYYY-MM-DD 或 YYYY-MM-DD HH:mm）');
  return t;
}

function snippet(text, toks, width = 96) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(one);
  if (chars.length <= width) return one;
  const lc = one.toLowerCase();
  let idx = -1;
  for (const t of toks) { const i = lc.indexOf(t); if (i >= 0 && (idx < 0 || i < idx)) idx = i; }
  // 把 lower 串的下标换算成码点近似位置（英文/中文环境够用）
  const cpBefore = Array.from(one.slice(0, idx >= 0 ? idx : 0)).length;
  const start = Math.max(0, Math.min(chars.length - width, cpBefore - Math.floor(width / 3)));
  let out = chars.slice(start, start + width).join('');
  if (start > 0) out = '…' + out;
  if (start + width < chars.length) out = out + '…';
  return out;
}
function matches(text, toks) { const lc = String(text || '').toLowerCase(); return toks.every((t) => lc.includes(t)); }

// opts: { query, types: ['dm','moments','memo'], with, since, until, limit }
export function searchAll(accounts, caller, opts = {}) {
  const query = String(opts.query || '').trim();
  if (!query) throw new Error('搜索词是空的。用法：agent search "关键词"');
  const toks = query.toLowerCase().split(/\s+/).filter(Boolean);
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 30)));
  const rawTypes = (Array.isArray(opts.types) && opts.types.length) ? opts.types : ['dm', 'moments', 'memo'];
  const types = new Set(rawTypes.map((s) => String(s).toLowerCase()));
  if (types.has('all')) { types.delete('all'); ['dm', 'moments', 'memo'].forEach((t) => types.add(t)); }
  for (const t of types) if (!['dm', 'moments', 'memo'].includes(t)) throw new Error('不认识的 --type：' + t + '（可选 dm / moments / memo，逗号分隔；all=全选）');
  const since = parseBound(opts.since, false), until = parseBound(opts.until, true);
  const owner = !!(caller && caller.kind === 'owner');
  const callerId = caller ? caller.id : '';
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const nameOf = (id, fallback) => { if (id === 'owner') return '主人'; const a = byId.get(id); return a ? (a.nickname || id) : (fallback || id || ''); };
  let withId = null;
  if (opts.with) {
    const w = findAccount(accounts, String(opts.with));
    if (!w) throw new Error('找不到 --with 的账号：' + opts.with + '（用 accounts 看账号列表）');
    withId = w.id;
  }
  const inTime = (iso) => {
    if (since === undefined && until === undefined) return true;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return false;
    if (since !== undefined && t < since) return false;
    if (until !== undefined && t > until) return false;
    return true;
  };
  const results = []; const warnings = [];

  if (types.has('dm')) {
    let dmFiles = [];
    try { dmFiles = fs.readdirSync(DM_DIR).filter((f) => f.endsWith('.jsonl')); } catch { }
    for (const f of dmFiles) {
      const id = f.slice(0, -6);
      if (!byId.has(id)) continue; // 账号表之外的孤儿/历史私聊文件不展示
      if (!owner && callerId !== id) continue;
      if (withId && withId !== id && withId !== 'owner') continue;
      const { items, error } = readJsonlFile(path.join(DM_DIR, f));
      if (error && owner) warnings.push(error); // 私聊文件解析诊断只给主人，普通成员不暴露文件名/坏行数
      const thread = nameOf(id) + ' ↔ 主人';
      for (const m of items) {
        if (!dmTextRecordFor(m, id, 'owner') || !matches(m.text, toks) || !inTime(m.at)) continue;
        if (!byId.has(m.from) || !byId.has(m.to)) continue;
        results.push({ source: 'dm', kind: 'dm', thread, threadKey: id, seq: m.seq, at: m.at || '', from: m.from || null, to: m.to || null, fromName: m.from === 'owner' ? '主人' : nameOf(m.from, m.fromName), toName: m.to === 'owner' ? '主人' : nameOf(m.to, m.toName), text: m.text, images: Array.isArray(m.images) ? m.images.length : 0 });
      }
    }
    let pairFiles = [];
    try { pairFiles = fs.readdirSync(PAIRS_DIR).filter((f) => f.endsWith('.jsonl')); } catch { }
    for (const f of pairFiles) {
      const { items, error } = readJsonlFile(path.join(PAIRS_DIR, f));
      if (error && owner) warnings.push(error); // 无法判定归属的 pair 诊断仅给主人
      for (const m of items) {
        const p = dmPairOf(m);
        if (!p || typeof m.text !== 'string') continue;
        // 参与方必须都是已知账号；普通账号只能看自己参与的行；--with 只匹配真实参与方（不再按文件名拆）
        if (!byId.has(p.from) || !byId.has(p.to)) continue;
        if (!owner && p.from !== callerId && p.to !== callerId) continue;
        if (withId && p.from !== withId && p.to !== withId) continue;
        if (!matches(m.text, toks) || !inTime(m.at)) continue;
        const parts = [p.from, p.to].sort();
        const thread = parts.map((x) => nameOf(x)).join(' ↔ ');
        results.push({ source: 'dm', kind: 'dm', thread, threadKey: dmThreadKey(p.from, p.to), seq: m.seq, at: m.at || '', from: p.from, to: p.to, fromName: m.fromName || nameOf(p.from), toName: m.toName || nameOf(p.to), text: m.text, images: Array.isArray(m.images) ? m.images.length : 0 });
      }
    }
  }

  if (types.has('moments')) {
    const posts = readJsonlFile(POSTS_PATH); if (posts.error) warnings.push(posts.error);
    const inter = readJsonlFile(INTER_PATH); if (inter.error) warnings.push(inter.error);
    const postById = new Map(posts.items.map((p) => [p.id, p]));
    for (const p of posts.items) {
      if (typeof p.text !== 'string' || !matches(p.text, toks) || !inTime(p.at)) continue;
      results.push({ source: 'moments', kind: 'post', id: p.id, seq: p.seq, at: p.at || '', author: p.author, authorName: p.authorName || nameOf(p.author), text: p.text });
    }
    for (const it of inter.items) {
      if (it.kind !== 'comment' || typeof it.text !== 'string' || !matches(it.text, toks) || !inTime(it.at)) continue;
      const p = postById.get(it.postId);
      results.push({ source: 'moments', kind: 'comment', postId: it.postId, seq: it.seq, at: it.at || '', author: it.from, authorName: it.fromName || nameOf(it.from), postAuthorName: p ? (p.authorName || nameOf(p.author)) : '', text: it.text });
    }
  }

  if (types.has('memo')) {
    let notes = [];
    try { notes = readNotes().notes; } catch (e) { warnings.push('备忘录读不了：' + (e && e.message ? e.message : e)); }
    for (const n of notes) {
      if (!n || typeof n.text !== 'string' || !matches(n.text, toks)) continue;
      if (!owner && n.owner !== callerId && n.to !== callerId) continue;
      const ts = n.at || n.createdAt || '';
      if (!inTime(ts)) continue;
      results.push({ source: 'memo', kind: 'memo', seq: n.seq, at: ts, owner: n.owner, ownerName: n.ownerName || nameOf(n.owner), to: n.to || null, toName: n.to ? nameOf(n.to) : null, status: n.status, text: n.text });
    }
  }

  results.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0) || (Number(b.seq) || 0) - (Number(a.seq) || 0));
  const total = results.length;
  const limited = results.slice(0, limit).map((r) => ({ ...r, snippet: snippet(r.text, toks) }));
  return { query, types: [...types], count: limited.length, total, truncated: total > limited.length, warnings, results: limited };
}

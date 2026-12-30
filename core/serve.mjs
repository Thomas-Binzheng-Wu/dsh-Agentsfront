// core/serve.mjs —— Agents 前端 · 只读总览页（本地 127.0.0.1）。
// 只读：不写任何数据；只接受 Host 为 loopback 的 GET/HEAD 请求。数据每次都从文件现读。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WECHAT_DATA } from './paths.mjs';
import { collectUnread } from './unread.mjs';
import { readNotes, clockHealth } from '../apps/memo/lib.mjs';
import { collectOverviewPresence, collectOverviewHeld, STATUS_LABELS, SOURCE_GROUP, SOURCE_DM, SOURCE_RECEIPTS } from './presence.mjs';
import { dmPairOf, dmTextRecordFor, dmThreadKey } from './dm-records.mjs';

const DM_DIR = path.join(WECHAT_DATA, 'dm');
const PAIRS_DIR = path.join(DM_DIR, 'pairs');
const POSTS_PATH = path.join(WECHAT_DATA, 'moments', 'posts.jsonl');
const INTER_PATH = path.join(WECHAT_DATA, 'moments', 'interactions.jsonl');
const MAX_DM = 60, MAX_MOMENTS = 30;

function readJsonl(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { items: [], error: null }; return { items: [], error: '读不了 ' + path.basename(file) + '：' + (e && e.message ? e.message : e) }; }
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

function clockBrief() {
  try { const h = clockHealth(); return { fresh: !!h.fresh, alive: !!h.alive, pid: h.pid || null, heartbeatAgeMs: (h.heartbeatAgeMs === undefined ? null : h.heartbeatAgeMs), stateOk: !!h.stateOk, lockOk: !!h.lockOk }; }
  catch (e) { return { error: String(e && e.message ? e.message : e) }; }
}

export async function collectOverview(accounts) {
  const out = { generatedAt: new Date().toISOString(), unread: [], presence: [], held: [], heldTotal: 0, heldError: null, dmRecent: [], dmTotal: 0, moments: [], notes: [], clock: null, errors: [] };
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const nameOf = (id) => { if (id === 'owner') return '主人'; const a = byId.get(id); return a ? (a.nickname || id) : (id || ''); };
  for (const a of accounts) {
    if (a.kind === 'owner') continue;
    try { const u = await collectUnread(accounts, a.id); out.unread.push({ id: a.id, nickname: a.nickname || a.id, kind: a.kind || null, total: u.total, details: u.details || [] }); }
    catch (e) { out.errors.push('未读（' + a.id + '）：' + (e && e.message ? e.message : e)); }
  }
  try {
    const items = [];
    let files = [];
    try { files = fs.readdirSync(DM_DIR).filter((f) => f.endsWith('.jsonl')); } catch { }
    for (const f of files) {
      const id = f.slice(0, -6);
      if (!byId.has(id)) continue; // 账号表之外的私聊文件（历史/孤儿）不在总览展示
      const r = readJsonl(path.join(DM_DIR, f)); if (r.error) out.errors.push(r.error);
      const thread = nameOf(id) + ' ↔ 主人';
      for (const m of r.items) {
        if (!dmTextRecordFor(m, id, 'owner')) continue;
        if (!byId.has(m.from) || !byId.has(m.to)) continue;
        items.push({ at: m.at || '', thread, threadKey: id, seq: m.seq, fromName: m.from === 'owner' ? '主人' : (m.fromName || nameOf(m.from)), toName: m.to === 'owner' ? '主人' : (m.toName || nameOf(m.to)), text: m.text, images: Array.isArray(m.images) ? m.images.length : 0 });
      }
    }
    let pfiles = [];
    try { pfiles = fs.readdirSync(PAIRS_DIR).filter((f) => f.endsWith('.jsonl')); } catch { }
    for (const f of pfiles) {
      const r = readJsonl(path.join(PAIRS_DIR, f)); if (r.error) out.errors.push(r.error);
      for (const m of r.items) {
        const p = dmPairOf(m);
        if (!p || typeof m.text !== 'string') continue;
        if (!byId.has(p.from) || !byId.has(p.to)) continue;
        const parts = [p.from, p.to].sort();
        const thread = parts.map((x) => nameOf(x)).join(' ↔ ');
        items.push({ at: m.at || '', thread, threadKey: dmThreadKey(p.from, p.to), seq: m.seq, fromName: m.fromName || nameOf(m.from), toName: m.toName || nameOf(m.to), text: m.text, images: Array.isArray(m.images) ? m.images.length : 0 });
      }
    }
    items.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
    out.dmTotal = items.length;
    out.dmRecent = items.slice(0, MAX_DM);
  } catch (e) { out.errors.push('私聊：' + (e && e.message ? e.message : e)); }
  try {
    const posts = readJsonl(POSTS_PATH); if (posts.error) out.errors.push(posts.error);
    const inter = readJsonl(INTER_PATH); if (inter.error) out.errors.push(inter.error);
    const buckets = new Map();
    for (const it of inter.items) {
      if (!buckets.has(it.postId)) buckets.set(it.postId, { likes: [], comments: [] });
      const b = buckets.get(it.postId);
      if (it.kind === 'like') b.likes.push(it.fromName || nameOf(it.from));
      else if (it.kind === 'comment') b.comments.push({ fromName: it.fromName || nameOf(it.from), text: String(it.text || ''), at: it.at || '' });
    }
    out.moments = posts.items.slice().sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0)).slice(0, MAX_MOMENTS).map((p) => {
      const b = buckets.get(p.id) || { likes: [], comments: [] };
      return { seq: p.seq, id: p.id, at: p.at || '', authorName: p.authorName || nameOf(p.author), text: String(p.text || ''), likes: b.likes, comments: b.comments };
    });
  } catch (e) { out.errors.push('朋友圈：' + (e && e.message ? e.message : e)); }
  try {
    const now = Date.now();
    const notes = readNotes().notes;
    out.notes = notes.map((n) => ({
      seq: n.seq, at: n.at || null, createdAt: n.createdAt || null, owner: n.owner, ownerName: n.ownerName || nameOf(n.owner),
      to: n.to || null, toName: n.to ? nameOf(n.to) : null, status: n.status, text: n.text,
      lastError: n.lastError || null, due: !!(n.at && n.status === 'open' && Date.parse(n.at) <= now),
    })).sort((a, b) => {
      const ao = a.status === 'open' ? 0 : 1, bo = b.status === 'open' ? 0 : 1;
      if (ao !== bo) return ao - bo;
      const at = a.at ? Date.parse(a.at) : Infinity, bt = b.at ? Date.parse(b.at) : Infinity;
      if (at !== bt) return at - bt;
      return (Number(a.seq) || 0) - (Number(b.seq) || 0);
    });
  } catch (e) { out.errors.push('备忘录：' + (e && e.message ? e.message : e)); }
  out.clock = clockBrief();
  try { out.presence = collectOverviewPresence(accounts); } catch (e) { out.errors.push('成员状态：' + (e && e.message ? e.message : e)); }
  try {
    const h = collectOverviewHeld(accounts);
    out.held = h.items;
    out.heldTotal = h.total;
    if (h.error) out.heldError = h.error;
  } catch (e) { out.heldError = '暂存消息：' + (e && e.message ? e.message : e); }
  return out;
}

const ESCMAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ESCMAP[c]); }

const CSS = [
  ':root { color-scheme: light; }',
  '* { box-sizing: border-box; }',
  'body { margin: 0; font: 14px/1.55 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; background: #f4f5f7; color: #1d2129; }',
  'header { padding: 16px 24px; background: #fff; border-bottom: 1px solid #e5e6eb; display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px; }',
  'h1 { font-size: 18px; margin: 0; }',
  '.meta { color: #86909c; font-size: 12px; }',
  'main { max-width: 1160px; margin: 0 auto; padding: 14px 24px 40px; }',
  'section { background: #fff; border: 1px solid #e5e6eb; border-radius: 8px; padding: 12px 16px; margin: 14px 0; }',
  'h2 { font-size: 15px; margin: 0 0 8px; }',
  'table { border-collapse: collapse; width: 100%; font-size: 13px; }',
  'th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #f0f1f3; vertical-align: top; }',
  'th { color: #86909c; font-weight: 500; }',
  '.tag { display: inline-block; padding: 0 6px; border-radius: 4px; background: #e8f3ff; color: #165dff; font-size: 12px; margin-right: 4px; }',
  '.tag.gray { background: #f2f3f5; color: #4e5969; }',
  '.tag.red { background: #ffece8; color: #f53f3f; }',
  '.tag.green { background: #e8ffea; color: #00b42a; }',
  '.item { padding: 8px 0; border-bottom: 1px solid #f0f1f3; }',
  '.item:last-child { border-bottom: none; }',
  '.head { font-size: 12px; color: #86909c; margin-bottom: 2px; }',
  '.head b { color: #1d2129; font-weight: 600; }',
  '.text { white-space: pre-wrap; word-break: break-word; }',
  '.small { color: #86909c; font-size: 12px; }',
  '.comment { margin-top: 3px; font-size: 13px; color: #4e5969; }',
  '.err { background: #fff3f3; border-color: #ffd2d2; }',
  'a { color: #165dff; text-decoration: none; }',
  '.foot { margin-top: 16px; text-align: center; }',
].join('\n');

function renderHtml(d) {
  const out = [];
  out.push('<!doctype html>');
  out.push('<html lang="zh-CN"><head><meta charset="utf-8">');
  out.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  out.push('<meta name="robots" content="noindex, nofollow">');
  out.push('<title>Agents 前端 · 总览</title>');
  out.push('<style>' + CSS + '</style></head><body>');
  out.push('<header><h1>Agents 前端 · 总览</h1><span class="meta">只读 · 生成于 ' + esc(localTime(d.generatedAt)) + ' · <a href="/">刷新</a> · <a href="/api.json">JSON</a></span></header>');
  out.push('<main>');
  // 未读
  out.push('<section><h2>账号未读</h2>');
  if (!d.unread || !d.unread.length) out.push('<div class="small">（没有可统计的账号）</div>');
  else {
    out.push('<table><thead><tr><th>账号</th><th>未读合计</th><th>明细</th></tr></thead><tbody>');
    for (const u of d.unread) {
      const det = (u.details || []).map((x) => x.app + ' ' + x.count).join(' · ') || '—';
      out.push('<tr><td><b>' + esc(u.nickname) + '</b> <span class="small">' + esc(u.id) + '</span></td><td>' + esc(u.total) + '</td><td class="small">' + esc(det) + '</td></tr>');
    }
    out.push('</tbody></table>');
  }
  out.push('</section>');
  // 成员状态（自报 + 通信；只显示时间/结果，不显示消息正文；所有用户文本都 esc）
  out.push('<section><h2>成员状态 <span class="small">（公开自报 + 签名 + 通信信号；未知 ≠ 离线；不推断在线/离线）</span></h2>');
  if (!d.presence || !d.presence.length) out.push('<div class="small">（没有成员账号）</div>');
  else {
    out.push('<table><thead><tr><th>成员</th><th>自报</th><th>运行（钩子）</th><th>签名</th><th>通信（来源 + 时间）</th></tr></thead><tbody>');
    for (const m of d.presence) {
      const st = m.status || { state: 'unknown' };
      let stHtml;
      if (st.state === 'unknown') {
        stHtml = '<span class="tag gray">未知</span>';
        if (st.expired) stHtml += '<div class="small">自报已过期（来源：self；上次更新 ' + esc(localTime(st.updatedAt)) + '；到期 ' + esc(localTime(st.expiresAt)) + '）</div>';
        else stHtml += '<div class="small">未设置 / 已清除</div>';
      } else {
        stHtml = '<span class="tag">' + esc(STATUS_LABELS[st.state] || st.state) + '</span>';
        if (st.note) stHtml += ' <span class="text">' + esc(st.note) + '</span>';
        stHtml += '<div class="small">来源：' + esc(st.source || 'self') + ' · 更新 ' + esc(localTime(st.updatedAt)) + ' · 到期 ' + esc(localTime(st.expiresAt)) + '</div>';
      }
      const sg = m.signature || {};
      const rt = m.runtime || { state: 'unknown' };
      let rtHtml;
      if (rt.state === 'working') {
        rtHtml = '<span class="tag green">工作中</span>';
        if (rt.label) rtHtml += ' <span class="text">' + esc(rt.label) + '</span>';
        rtHtml += '<div class="small">来源：hook · 开始 ' + esc(localTime(rt.since)) + ' · 更新 ' + esc(localTime(rt.updatedAt)) + ' · 到期 ' + esc(localTime(rt.expiresAt)) + ' · lease ' + esc(rt.active) + '</div>';
      } else if (rt.state === 'idle') {
        rtHtml = '<span class="tag gray">空闲</span><div class="small">来源：hook · 更新 ' + esc(localTime(rt.updatedAt)) + '</div>';
      } else if (rt.expired) {
        rtHtml = '<span class="tag gray">未知</span><div class="small">工作钩子租约已过期（来源：hook；上次更新 ' + esc(localTime(rt.updatedAt)) + '）</div>';
      } else {
        rtHtml = '<span class="tag gray">未知</span><div class="small">未设置</div>';
      }
      const sigHtml = sg.text
        ? esc(sg.text) + '<div class="small">来源：' + esc(sg.source || 'self') + (sg.updatedAt ? ' · 更新 ' + esc(localTime(sg.updatedAt)) : '') + '</div>'
        : '<span class="small">—</span>';
      const c = m.communication || {};
      const parts = [];
      parts.push('<div>共同群最近发言：' + (c.groupLastSpoke ? esc(localTime(c.groupLastSpoke.at)) + '<span class="small">（来源：' + esc(c.groupLastSpoke.source) + '；时间 ' + esc(localTime(c.groupLastSpoke.at)) + '）</span>' : '<span class="small">—（来源：' + esc(SOURCE_GROUP) + '）</span>') + '</div>');
      if (Object.prototype.hasOwnProperty.call(c, 'privateLastMessage')) {
        parts.push('<div>私聊最近消息：' + (c.privateLastMessage ? esc(localTime(c.privateLastMessage.at)) + '<span class="small">（来源：' + esc(c.privateLastMessage.source) + '；时间 ' + esc(localTime(c.privateLastMessage.at)) + '）</span>' : '<span class="small">—（来源：' + esc(SOURCE_DM) + '）</span>') + '</div>');
        const del = c.lastDelivery;
        if (!del) parts.push('<div>最近投递：<span class="small">—（来源：' + esc(SOURCE_RECEIPTS) + '）</span></div>');
        else {
          parts.push('<div>最近投递：' + esc(del.message) + ' · ' + esc(localTime(del.at)) + '<span class="small">（来源：' + esc(del.source) + '；时间 ' + esc(localTime(del.at)) + '）</span></div>');
        }
      }
      out.push('<tr><td><b>' + esc(m.nickname) + '</b> <span class="small">' + esc(m.id) + '</span></td><td>' + stHtml + '</td><td>' + rtHtml + '</td><td>' + sigHtml + '</td><td>' + parts.join('') + '</td></tr>');
    }
    out.push('</tbody></table>');
  }
  out.push('<div class="small">通信信号只列时间与投递结果，不展示消息正文；普通成员在 CLI 里只能看到公开自报、签名与共同可见群最近发言（本页是主人视角）。</div>');
  out.push('</section>');
  // 工作中暂存（dsh-collab 在收件人 working 时暂存，不送进对话；只读展示给主人）
  out.push('<section><h2>工作中暂存 <span class="small">（收件人处于工作中：消息直接显示，不送进对话/不叫醒；回到空闲后只把最早 1 条送进对话）</span></h2>');
  if (d.heldError) out.push('<div class="small">读不了暂存消息：' + esc(d.heldError) + '</div>');
  else if (!d.held || !d.held.length) out.push('<div class="small">（没有暂存消息）</div>');
  else {
    out.push('<div class="small">共 ' + esc(d.heldTotal || d.held.length) + ' 条（按消息到达时间从早到晚；最早一条会先被送进对话）</div>');
    for (const h of d.held) {
      const scopeTxt = h.scope === 'group' ? ('群聊' + (h.roomName ? ' · ' + h.roomName : '')) : '私聊';
      let extra = '';
      if (h.status === 'failed') extra += ' <span class="tag red">释放失败</span>';
      else if (h.status === 'unknown') extra += ' <span class="tag gray">释放结果未知</span>';
      else if (h.status === 'releasing') extra += ' <span class="tag">释放中</span>';
      if (h.warning) extra += '<div class="small">⚠ ' + esc(h.warning) + '</div>';
      if (h.error) extra += '<div class="small">错误：' + esc(h.error) + '</div>';
      out.push('<div class="item"><div class="head"><b>' + esc(h.from || '?') + ' → ' + esc(h.accountName) + '</b> <span class="small">（' + esc(h.account) + '）</span> · ' + esc(scopeTxt) + ' · ' + esc(localTime(h.at || h.heldAt)) + (h.targetLabel ? ' · 目标 ' + esc(h.targetLabel) : '') + extra + '</div><div class="text">' + esc(h.text) + '</div><div class="small">暂存于 ' + esc(localTime(h.heldAt)) + ' · 空闲后按顺序送进对话</div></div>');
    }
  }
  out.push('</section>');
  // 闹钟
  const c = d.clock || {};
  out.push('<section><h2>备忘录闹钟</h2>');
  if (c.error) out.push('<div class="small">读不了闹钟状态：' + esc(c.error) + '</div>');
  else if (c.fresh) out.push('<div><span class="tag green">运行中</span>pid <b>' + esc(c.pid) + '</b>' + (c.heartbeatAgeMs !== null && c.heartbeatAgeMs !== undefined ? '<span class="small"> · 最近心跳 ' + esc(Math.round(Number(c.heartbeatAgeMs) / 1000)) + ' 秒前</span>' : '') + '</div>');
  else out.push('<div><span class="tag red">没在跑</span><span class="small">alive=' + esc(c.alive) + ' · stateOk=' + esc(c.stateOk) + ' · lockOk=' + esc(c.lockOk) + ' · pid=' + esc(c.pid) + '</span></div>');
  out.push('</section>');
  // 私聊
  out.push('<section><h2>最近私聊 <span class="small">（最近 ' + MAX_DM + ' 条' + (d.dmTotal > MAX_DM ? ' / 共 ' + esc(d.dmTotal) + ' 条' : '') + '）</span></h2>');
  if (!d.dmRecent || !d.dmRecent.length) out.push('<div class="small">（没有私聊记录）</div>');
  for (const m of (d.dmRecent || [])) {
    out.push('<div class="item"><div class="head"><b>' + esc(m.thread) + '</b> · ' + esc(localTime(m.at)) + ' · ' + esc(m.fromName) + ' → ' + esc(m.toName) + ' #' + esc(m.seq) + (m.images ? ' · [图片×' + esc(m.images) + ']' : '') + '</div><div class="text">' + esc(m.text) + '</div></div>');
  }
  out.push('</section>');
  // 朋友圈
  out.push('<section><h2>朋友圈 <span class="small">（最近 ' + MAX_MOMENTS + ' 条）</span></h2>');
  if (!d.moments || !d.moments.length) out.push('<div class="small">（还没有动态）</div>');
  for (const p of (d.moments || [])) {
    out.push('<div class="item"><div class="head"><b>' + esc(p.authorName) + '</b> · #' + esc(p.seq) + ' · ' + esc(localTime(p.at)) + '</div>');
    out.push('<div class="text">' + esc(p.text) + '</div>');
    if (p.likes && p.likes.length) out.push('<div class="small">♥ ' + esc(p.likes.join('、')) + '</div>');
    for (const cm of (p.comments || [])) out.push('<div class="comment">💬 ' + esc(cm.fromName) + '：' + esc(cm.text) + '</div>');
    out.push('</div>');
  }
  out.push('</section>');
  // 备忘录
  out.push('<section><h2>备忘录 <span class="small">（' + esc((d.notes || []).length) + ' 条）</span></h2>');
  if (!d.notes || !d.notes.length) out.push('<div class="small">（没有备忘）</div>');
  for (const n of (d.notes || [])) {
    const cls = n.status === 'done' ? 'tag gray' : (n.due ? 'tag red' : 'tag');
    const label = n.status === 'done' ? '已完成' : (n.due ? '到点未完成' : (n.at ? '待提醒' : '便签'));
    out.push('<div class="item"><div class="head"><b>#' + esc(n.seq) + ' ' + esc(n.ownerName) + (n.toName ? ' → ' + esc(n.toName) : '') + '</b> · <span class="' + cls + '">' + label + '</span>' + (n.at ? ' · ' + esc(localTime(n.at)) : '') + '</div>');
    out.push('<div class="text">' + esc(n.text) + '</div>');
    if (n.lastError) out.push('<div class="small">上次错误：' + esc(n.lastError) + '</div>');
    out.push('</div>');
  }
  out.push('</section>');
  if (d.errors && d.errors.length) {
    out.push('<section class="err"><h2>数据问题</h2>');
    for (const x of d.errors) out.push('<div class="small">' + esc(x) + '</div>');
    out.push('</section>');
  }
  out.push('<div class="small foot">只读页 · 数据来自本地 AgentsFront data · 不写任何文件</div>');
  out.push('</main></body></html>');
  return out.join('\n');
}

const SERVE_HELP = '用法：node agent.mjs serve [--port 4399]（只读总览页，绑定 127.0.0.1）';

export async function runServe(args, accounts) {
  let port = 4399;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { console.log(SERVE_HELP); return; }
    if (a === '--port') { const v = Number(args[++i]); if (!Number.isInteger(v) || v < 0 || v > 65535) throw new Error('--port 要 0–65535 的整数'); port = v; continue; }
    if (a.startsWith('--port=')) { const v = Number(a.slice(7)); if (!Number.isInteger(v) || v < 0 || v > 65535) throw new Error('--port 要 0–65535 的整数'); port = v; continue; }
    throw new Error('不认识的参数：' + a + '（' + SERVE_HELP + '）');
  }
  const host = '127.0.0.1';
  const server = http.createServer(async (req, res) => {
    const hostHeader = String(req.headers.host || '');
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(hostHeader)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('forbidden'); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' }); res.end('method not allowed'); return; }
    let url; try { url = new URL(req.url || '/', 'http://' + hostHeader); } catch { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end('bad request'); return; }
    const baseHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
    if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (url.pathname === '/' || url.pathname === '/api.json') {
      try {
        const data = await collectOverview(accounts);
        if (url.pathname === '/api.json') { res.writeHead(200, { ...baseHeaders, 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data, null, 2)); }
        else { res.writeHead(200, { ...baseHeaders, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }); res.end(renderHtml(data)); }
      } catch (e) { res.writeHead(500, { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8' }); res.end('总览生成失败：' + (e && e.message ? e.message : e)); }
      return;
    }
    res.writeHead(404, { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8' }); res.end('not found');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.removeListener('error', reject); resolve(); }); });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  console.log('Agents 前端 · 只读总览页：http://' + host + ':' + actualPort + '/');
  console.log('（只读，不写任何数据；Ctrl+C 停止）');
  const stop = () => { try { server.close(); } catch { } process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await new Promise(() => { });
}

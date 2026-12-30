// apps/wechat/quiet.mjs —— 微信「静默时段」：to-owner 在夜间窗口内先暂存，窗口结束后合并补发；--urgent 立即发。
// 配置 data/wechat/quiet-hours.json（默认 23:00–08:00 开启）；队列 data/wechat/quiet-queue.jsonl；只本地文件。
// 2026-12-29 白龙五轮后/真机 -2（第六版）：
//  - 疑似回复额度耗尽（providerCode=-2）：文字/图片最终 sendmessage 的 -2 都不计单图次数，保留待发项/进度/快照，
//    在进度里记 quotaWait（本次发送用的来信 seq+messageTimeMs，不存 token）；同一上下文暂停发送，
//    收到新来信（seq/messageTimeMs 变化）且已出静默窗后只继续未完成项；跨重启延续；新上下文仍 -2 → quotaAnomaly 等人工 `quiet unblock`。
//  - 额度等待/异常状态严格校验；旧版 quotaWait+pending 双状态仍可读（保留 pending，等人工 ack，绝不自动重发）。
// 2026-12-29 白龙复核后（第七版）：
//  - 续发新来信时把 quotaWait 移入 quotaRetry 历史，再写 pending（不再出现活动 quotaWait+pending）；
//    只有「同一未完成项」连续跨来信 -2 才转 quotaAnomaly；该项成功/ack sent/skipped 即清 quotaRetry；
//    文字已恢复、前面的图片已成功、后面图片首次 -2 仍只是新等待，不判异常。
// 2026-12-29 白龙三轮复核后（第四版）：
//  - 入队/切批/回滚共用 short lock quiet-queue.lock（core/lock），回滚持锁合并，不再覆盖并发入队；回滚失败如实报告。
//  - 发送异常分「明确未发/明确拒绝」与「结果不确定」：不确定保留 pending 停发等 ack（超时/网络错误/无法解析/5xx 等）。
//  - ack 与 flush 共用批次/摘要/分块校验；pending 文字序号必须等于 textDone、图片 key 必须属于本批次未完成项。
// 2026-12-29 白龙二次复核后（第三版）：
//  - 单实例锁改用 core/lock.mjs（稳定目录 + owner 原子独占 + token 校验；活进程持锁永远不抢）。
//  - 进度文件严格校验、读写失败一律停发并保留批次；批次创建时冻结 digest+分块（改静默时段不会改摘要）。
//  - 发送前先写 pending 标记；成功落盘前中断/失败 → 下次标「结果未知」停发，用 `quiet ack sent|retry` 处理。
//  - 坏行写 bad.log 失败就停发（不丢条目）；图片必须带 imageMeta、文件名绑定批次、校验后直接传字节发送。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WECHAT_DATA } from '../../core/paths.mjs';
import { fileURLToPath } from 'node:url';
import { acquireLock, releaseLock, readLockOwner } from '../../core/lock.mjs';
import { sendWeixinText, sendWeixinImageBytes, splitWeixinText, currentWeixinContextInfo } from './weixin-send.mjs';

const AGENT_CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'agent.mjs');
const CONFIG_PATH = path.join(WECHAT_DATA, 'quiet-hours.json');
const QUEUE_PATH = path.join(WECHAT_DATA, 'quiet-queue.jsonl');
const FILES_DIR = path.join(WECHAT_DATA, 'quiet-files');
const PROCESSING_PATH = path.join(WECHAT_DATA, 'quiet-queue.processing.jsonl');
const PROGRESS_PATH = path.join(WECHAT_DATA, 'quiet-flush-progress.json');
const QUIET_LOCK_DIR = path.join(WECHAT_DATA, 'quiet-flush.lock');
const QUEUE_LOCK_DIR = path.join(WECHAT_DATA, 'quiet-queue.lock');
const BAD_PATH = path.join(WECHAT_DATA, 'quiet-queue.bad.log');
const DEFAULT = { version: 1, enabled: true, start: '23:00', end: '08:00' };
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const MAX_IMAGE_ATTEMPTS = 5;

function msg(e) { return e && e.message ? e.message : String(e); }
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
export function quietConfigPath() { return CONFIG_PATH; }
export function quietQueuePath() { return QUEUE_PATH; }
export function quietFlushLockPath() { return QUIET_LOCK_DIR; }
export function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}
export function fmtHM(minutes) { return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0'); }

// 配置坏了不静默关掉（安全默认：按 23:00–08:00 开启），返回 error 让调用方提示。
export function readQuietConfig() {
  let raw;
  try { raw = fs.readFileSync(CONFIG_PATH, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { config: { ...DEFAULT }, error: null }; return { config: { ...DEFAULT }, error: '静默时段配置读不了：' + msg(e) }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { config: { ...DEFAULT }, error: '静默时段配置不是合法 JSON，按默认 23:00–08:00 开启处理：' + CONFIG_PATH }; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { config: { ...DEFAULT }, error: '静默时段配置格式不对，按默认 23:00–08:00 开启处理' };
  const start = parseHM(cfg.start), end = parseHM(cfg.end);
  if (start === null || end === null) return { config: { ...DEFAULT }, error: '静默时段 start/end 不是 HH:MM，按默认 23:00–08:00 开启处理' };
  return { config: { version: 1, enabled: cfg.enabled !== false, start: fmtHM(start), end: fmtHM(end) }, error: null };
}
export function writeQuietConfig(config) {
  const c = { version: 1, enabled: config.enabled !== false, start: fmtHM(parseHM(config.start) ?? 23 * 60), end: fmtHM(parseHM(config.end) ?? 8 * 60) };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n');
  fs.renameSync(tmp, CONFIG_PATH);
  return c;
}
// 窗口可以跨午夜（如 23:00–08:00）；start===end 视为不静默。
export function inQuietWindow(config, now = new Date()) {
  if (!config || config.enabled === false) return false;
  const s = parseHM(config.start), e = parseHM(config.end);
  if (s === null || e === null || s === e) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return s < e ? (cur >= s && cur < e) : (cur >= s || cur < e);
}

function atomicWrite(file, text) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
// 入队 / 切批 / 回滚 共用的短锁（core/lock 稳定目录锁）。
function withQueueLock(fn, waitMs = 2000) {
  const token = acquireLock(QUEUE_LOCK_DIR, waitMs);
  if (!token) throw new Error('静默队列锁被占用（另一个入队/切批正在处理），稍后再试');
  try { return fn(); } finally { releaseLock(QUEUE_LOCK_DIR, token); }
}
function parseEntries(raw) {
  const items = []; const badLines = [];
  for (const line of String(raw || '').split('\n')) {
    if (!line.trim()) continue;
    try { const v = JSON.parse(line); if (v && typeof v === 'object') items.push(v); else badLines.push(line); }
    catch { badLines.push(line); }
  }
  return { items, badLines };
}
function parseSnapshot(src) {
  if (!src || typeof src !== 'string' || /[\r\n]/.test(src)) throw new Error('图片路径不合法');
  const abs = path.resolve(src);
  let st; try { st = fs.lstatSync(abs); } catch { throw new Error('图片不存在：' + abs); }
  if (!st.isFile()) throw new Error('不是普通文件：' + abs);
  const ext = path.extname(abs).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) throw new Error('不支持的图片格式：' + path.basename(abs));
  if (st.size <= 0) throw new Error('图片是空文件：' + abs);
  if (st.size > MAX_IMAGE_BYTES) throw new Error('图片太大（>20MB）：' + abs);
  const bytes = fs.readFileSync(abs);
  if (bytes.length !== st.size) throw new Error('图片在读取时发生变化：' + abs);
  return { bytes, ext, size: bytes.length, name: path.basename(abs), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
// 入队：图片复制进私有快照目录（quiet-files/<entryId>-NN.<ext>），记 size/sha256。失败不留半截队列。
export function queueQuietMessage({ from, fromName, text, images, at, seq }) {
  const id = 'quiet-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const snaps = []; const metas = [];
  try {
    if (Array.isArray(images)) {
      fs.mkdirSync(FILES_DIR, { recursive: true });
      for (const [i, src] of images.entries()) {
        const s = parseSnapshot(src);
        const dest = path.join(FILES_DIR, id + '-' + String(i + 1).padStart(2, '0') + s.ext);
        fs.writeFileSync(dest, s.bytes, { mode: 0o600, flag: 'wx' });
        snaps.push(dest);
        metas.push({ name: s.name, size: s.size, sha256: s.sha256 });
      }
    }
  } catch (e) {
    for (const p of snaps) { try { fs.unlinkSync(p); } catch { } }
    throw new Error('静默队列图片快照失败：' + msg(e));
  }
  const entry = { id, from: from || null, fromName: fromName || '', text: String(text || ''), at: at || new Date().toISOString(), seq: seq || null };
  if (snaps.length) { entry.images = snaps; entry.imageMeta = metas; }
  fs.mkdirSync(path.dirname(QUEUE_PATH), { recursive: true });
  withQueueLock(() => { fs.appendFileSync(QUEUE_PATH, JSON.stringify(entry) + '\n'); });
  return entry;
}
export function readQuietQueue() {
  let raw;
  try { raw = fs.readFileSync(QUEUE_PATH, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { items: [], error: null }; return { items: [], error: '静默队列读不了：' + msg(e) }; }
  const { items, badLines } = parseEntries(raw);
  return { items, error: badLines.length ? '静默队列有 ' + badLines.length + ' 行解析失败（补发时会移到 bad.log）' : null };
}
function snapshotBasePrefix(entry, idx) { return String(entry.id || '') + '-' + String(idx + 1).padStart(2, '0') + '.'; }
function inFilesDir(abs) {
  const rel = path.relative(FILES_DIR, abs);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
// 只有「在 quiet-files 内 + 文件名以 <entryId>-NN. 开头」的快照才归本批次；清理只删这些。
function verifySnapshot(entry, idx) {
  const p = entry.images[idx];
  const meta = Array.isArray(entry.imageMeta) ? entry.imageMeta[idx] : null;
  if (typeof p !== 'string' || !p) return { ok: false, error: '图片路径为空' };
  if (!meta || typeof meta !== 'object' || typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(meta.sha256) || !Number.isInteger(meta.size) || meta.size <= 0) return { ok: false, error: '缺少/非法 imageMeta（拒绝发送）' };
  const abs = path.resolve(p);
  if (!inFilesDir(abs)) return { ok: false, error: '路径不在静默快照目录里（拒绝发送）' };
  const base = path.basename(abs).toLowerCase();
  if (!base.startsWith(snapshotBasePrefix(entry, idx).toLowerCase())) return { ok: false, error: '快照文件名与批次/序号不匹配（拒绝发送）' };
  let st; try { st = fs.lstatSync(abs); } catch { return { ok: false, error: '快照文件不存在' }; }
  if (!st.isFile()) return { ok: false, error: '快照不是普通文件' };
  if (!IMAGE_EXTS.has(path.extname(abs).toLowerCase())) return { ok: false, error: '快照扩展名不支持' };
  if (st.size <= 0 || st.size > MAX_IMAGE_BYTES) return { ok: false, error: '快照大小不合规' };
  if (st.size !== meta.size) return { ok: false, error: '快照大小与入队时不一致（可能被改过）' };
  let bytes; try { bytes = fs.readFileSync(abs); } catch (e) { return { ok: false, error: '快照读不了：' + msg(e) }; }
  if (bytes.length !== meta.size) return { ok: false, error: '快照读取长度与入队时不一致' };
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== String(meta.sha256).toLowerCase()) return { ok: false, error: '快照摘要与入队时不一致（可能被改过）' };
  return { ok: true, path: abs, fileName: path.basename(abs), bytes };
}
export function quietDigest(items, config) {
  const win = config && config.start && config.end ? '（' + config.start + '–' + config.end + '）' : '';
  const lines = ['【静默时段 · 合并补发】' + win + ' 夜间压下的 ' + items.length + ' 条私聊：'];
  for (const it of items) {
    const d = new Date(it.at);
    let t = '';
    if (!Number.isNaN(d.getTime())) { const p = (n) => String(n).padStart(2, '0'); t = p(d.getHours()) + ':' + p(d.getMinutes()); }
    const imgCount = Array.isArray(it.images) ? it.images.length : 0;
    lines.push('— ' + (t ? t + ' ' : '') + (it.fromName || it.from || '?') + (imgCount ? '（图片×' + imgCount + '）' : '') + '：' + String(it.text || ''));
  }
  return lines.join('\n');
}
// 进度文件严格校验：缺字段/类型错/越界一律 ok:false（调用方停发并保留批次）。
function readProgressStrict() {
  let raw;
  try { raw = fs.readFileSync(PROGRESS_PATH, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { ok: false, error: '缺失' }; return { ok: false, error: '读不了：' + msg(e) }; }
  let j;
  try { j = JSON.parse(raw); } catch { return { ok: false, error: '不是合法 JSON' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, error: '格式不对' };
  if (typeof j.batchHash !== 'string' || typeof j.digestHash !== 'string' || typeof j.digest !== 'string') return { ok: false, error: '缺少摘要字段' };
  if (!Array.isArray(j.chunks) || !j.chunks.every((c) => typeof c === 'string')) return { ok: false, error: 'chunks 不合法' };
  if (!Number.isInteger(j.textDone) || j.textDone < 0 || j.textDone > j.chunks.length) return { ok: false, error: 'textDone 不合法（越界或非整数）' };
  if (!j.imageDone || typeof j.imageDone !== 'object' || Array.isArray(j.imageDone)) return { ok: false, error: 'imageDone 不合法' };
  for (const v of Object.values(j.imageDone)) if (v !== 'sent' && v !== 'skipped') return { ok: false, error: 'imageDone 值不合法' };
  const attempts = j.imageAttempts === undefined ? {} : j.imageAttempts;
  if (!attempts || typeof attempts !== 'object' || Array.isArray(attempts)) return { ok: false, error: 'imageAttempts 不合法' };
  for (const v of Object.values(attempts)) if (!Number.isInteger(v) || v < 0) return { ok: false, error: 'imageAttempts 值不合法' };
  if (j.pending !== null && j.pending !== undefined) {
    const p = j.pending;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, error: 'pending 不合法' };
    if (p.kind === 'text') { if (!Number.isInteger(p.index) || p.index < 0 || p.index >= j.chunks.length) return { ok: false, error: 'pending.text.index 不合法' }; }
    else if (p.kind === 'image') { if (typeof p.key !== 'string' || !p.key) return { ok: false, error: 'pending.image.key 不合法' }; }
    else return { ok: false, error: 'pending.kind 不认识' };
  }
  let staleQuotaDropped = false;
  for (const field of ['quotaWait', 'quotaAnomaly', 'quotaRetry']) {
    const q = j[field];
    if (q === undefined || q === null) continue;
    if (typeof q !== 'object' || Array.isArray(q)) return { ok: false, error: field + ' 不合法' };
    const seqOk = q.seq === undefined || q.seq === null || Number.isInteger(q.seq) || (typeof q.seq === 'string' && /^-?\d+$/.test(q.seq));
    if (!seqOk) return { ok: false, error: field + '.seq 不合法' };
    const mtOk = q.messageTimeMs === undefined || q.messageTimeMs === null || (typeof q.messageTimeMs === 'number' && Number.isFinite(q.messageTimeMs));
    if (!mtOk) return { ok: false, error: field + '.messageTimeMs 不合法' };
    if (typeof q.at !== 'string' || !q.at) return { ok: false, error: field + '.at 不合法' };
    if (q.kind !== 'text' && q.kind !== 'image') return { ok: false, error: field + '.kind 不合法' };
    if (q.kind === 'text') {
      // 旧版 quotaWait/quotaAnomaly 的 text 没有 index：-2 时 textDone 就是那一块，补成 textDone。
      if (q.index === undefined || q.index === null) {
        // 白龙复核的跨项旧快照：旧 quotaWait 是文字等待，但后来文字已全部发完（textDone===chunks.length），
        // 这个标记已过期；丢弃它，保留 pending/批次/进度（旧版确实会在图片阶段留下此残留）。显式坏 index 仍拒绝。
        if (field === 'quotaWait' && j.textDone === j.chunks.length) {
          delete j[field];
          staleQuotaDropped = true;
          continue;
        }
        q.index = j.textDone;
      }
      if (!Number.isInteger(q.index) || q.index < 0 || q.index >= j.chunks.length) return { ok: false, error: field + '.index 不合法' };
    } else {
      if (typeof q.key !== 'string' || !q.key) return { ok: false, error: field + '.key 不合法' };
    }
    if (q.seq === undefined) q.seq = null;
    if (q.messageTimeMs === undefined) q.messageTimeMs = null;
  }
  if (j.quotaWait && j.quotaAnomaly) return { ok: false, error: 'quotaWait 与 quotaAnomaly 不能同时存在' };
  if (j.quotaWait && j.quotaRetry) return { ok: false, error: 'quotaWait 与 quotaRetry 不能同时存在' };
  // 注意：pending 与 quotaWait/quotaRetry/quotaAnomaly 可以并存（旧版续发超时留下的双状态），
  // 读取时保留 pending、先停发，等人工 ack；不在校验层拒绝。
  j.imageAttempts = attempts;
  return { ok: true, progress: j, staleQuotaDropped };
}
function writeProgress(progress) { atomicWrite(PROGRESS_PATH, JSON.stringify(progress, null, 2) + '\n'); }
// —— 回复额度耗尽（providerCode=-2）等待：不重复消耗额度；批次/进度/快照全部保留，等主人新来信。 ——
function isQuotaCode(x) {
  if (!x || typeof x !== 'object') return false;
  const direct = x.providerCode;
  const cause = x.cause && x.cause.providerCode;
  const v = direct !== undefined && direct !== null ? direct : cause;
  return v !== undefined && v !== null && String(v) === '-2';
}
function sameWeixinContext(a, b) {
  if (!a || !b) return false;
  const norm = (v) => (v === undefined || v === null ? null : v);
  return String(norm(a.seq)) === String(norm(b.seq)) && String(norm(a.messageTimeMs)) === String(norm(b.messageTimeMs));
}
function quotaContextKnown(w) {
  if (!w) return false;
  return (w.seq !== null && w.seq !== undefined) || (w.messageTimeMs !== null && w.messageTimeMs !== undefined);
}
// 同一未完成项判定：文字按分块 index，图片按 key（旧版缺 index 的 text 已在严格校验里补成 textDone）。
function quotaItemMatches(q, kind, item) {
  if (!q || q.kind !== kind) return false;
  if (kind === 'text') return q.index === item;
  return q.key === item;
}
function clearQuotaForItem(progress, kind, item) {
  for (const field of ['quotaWait', 'quotaRetry', 'quotaAnomaly']) {
    if (quotaItemMatches(progress[field], kind, item)) delete progress[field];
  }
}
function dropDoneQuotaRetry(progress) {
  const q = progress.quotaRetry;
  if (!q) return;
  if (q.kind === 'text') { if (Number.isInteger(q.index) && q.index < progress.textDone) delete progress.quotaRetry; }
  else if (progress.imageDone && progress.imageDone[q.key]) delete progress.quotaRetry;
}
// 本次发送实际使用的来信上下文（seq/messageTimeMs，不存 token）；错误/结果没带时回退读当前上下文。
// kind=text 记 index（哪一块），kind=image 记 key（哪张）。
function buildQuotaInfo(src, kind, item) {
  let seq = src && src.contextSeq !== undefined ? src.contextSeq : null;
  let mt = src && src.contextMessageTimeMs !== undefined ? src.contextMessageTimeMs : null;
  if (seq === null && mt === null) {
    const cur = currentWeixinContextInfo();
    if (cur) { seq = cur.seq; mt = cur.messageTimeMs; }
  }
  const info = { seq: seq === undefined ? null : seq, messageTimeMs: mt === undefined ? null : mt, at: new Date().toISOString(), kind };
  if (kind === 'image') info.key = item; else info.index = item;
  return info;
}export function quietFlushState() {
  const q = readQuietQueue();
  let processing = 0; let progress = null; let progressError = null;
  try { processing = parseEntries(fs.readFileSync(PROCESSING_PATH, 'utf8')).items.length; } catch { }
  if (processing > 0) try {
    const pr = readProgressStrict();
    if (pr.ok) { const p = pr.progress; progress = { textDone: p.textDone, chunks: p.chunks.length, imagesDone: Object.keys(p.imageDone || {}).length, pending: p.pending || null, quotaWait: p.quotaWait || null, quotaAnomaly: p.quotaAnomaly || null, quotaRetry: p.quotaRetry || null }; }
    else progressError = pr.error;
  } catch (e) { progressError = msg(e); }
  let lockHeld = false;
  try { const o = readLockOwner(QUIET_LOCK_DIR); lockHeld = !!(o && o.token); } catch { }
  return { queued: q.items.length, processing, progress, progressError, lockHeld, queueError: q.error };
}

// flush 与 ack 共用的批次/摘要/分块校验。
function validateProgressAgainstItems(progress, items) {
  const batchHash = sha256(items.map((x) => String(x.id || '')).join(','));
  if (progress.batchHash !== batchHash) return { ok: false, error: '进度文件与处理中批次不匹配' };
  if (sha256(progress.digest) !== progress.digestHash) return { ok: false, error: '进度记录摘要与 digest 不一致' };
  const chunks = splitWeixinText(progress.digest);
  if (chunks.length !== progress.chunks.length || chunks.some((c, i) => c !== progress.chunks[i])) return { ok: false, error: '进度分块与摘要不一致' };
  return { ok: true };
}
// pending 必须与本批次进度严格一致：文字 index===textDone；图片 key 必须是本批未完成项。
function validatePendingState(progress, items) {
  const p = progress.pending;
  if (!p) return { ok: true };
  if (p.kind === 'text') {
    if (p.index !== progress.textDone) return { ok: false, error: 'pending 文字块序号与 textDone 不一致' };
    if (p.index < 0 || p.index >= progress.chunks.length) return { ok: false, error: 'pending 文字块越界' };
    return { ok: true };
  }
  if (p.kind === 'image') {
    const m = /^(.*)#(\d+)$/.exec(String(p.key || ''));
    if (!m) return { ok: false, error: 'pending 图片 key 格式不对' };
    const it = items.find((x) => String(x.id) === m[1]);
    const idx = Number(m[2]);
    if (!it || !Array.isArray(it.images) || !Number.isInteger(idx) || idx < 0 || idx >= it.images.length) return { ok: false, error: 'pending 图片不在本批次内' };
    if (progress.imageDone[p.key]) return { ok: false, error: 'pending 图片在本批次已完成' };
    return { ok: true };
  }
  return { ok: false, error: 'pending.kind 不认识' };
}
// 非静默窗口内调用：队列里有东西就合并补发。处理批次保留到全部确认；失败/未知一律保留并停发等处理。
export async function flushQuietQueue({ now = new Date(), sendText, sendImages, force = false } = {}) {
  const cfg = readQuietConfig();
  if (!force && inQuietWindow(cfg.config, now)) return { flushed: false, reason: 'still-quiet', count: 0 };
  fs.mkdirSync(WECHAT_DATA, { recursive: true });
  // 旧版文件锁迁移：如果有同名文件（旧实现），改名保留，不影响新目录锁。
  try { const st = fs.lstatSync(QUIET_LOCK_DIR); if (st.isFile()) fs.renameSync(QUIET_LOCK_DIR, QUIET_LOCK_DIR + '.legacy-file-' + Date.now().toString(36)); } catch { }
  const lockToken = acquireLock(QUIET_LOCK_DIR, 0);
  if (!lockToken) return { flushed: false, reason: 'busy', count: 0 };
  const warnings = []; const failures = [];
  try {
    let freshBatch = false;
    if (!fs.existsSync(PROCESSING_PATH)) {
      let take;
      try {
        take = withQueueLock(() => {
          if (fs.existsSync(PROCESSING_PATH)) return 'exists';
          try { fs.renameSync(QUEUE_PATH, PROCESSING_PATH); return 'taken'; }
          catch (e) { if (e && e.code === 'ENOENT') return 'empty'; throw e; }
        });
      } catch (e) { return { flushed: false, error: '取静默队列失败（队列锁/重命名）：' + msg(e), count: 0, warnings, failures }; }
      if (take === 'empty') return { flushed: false, reason: 'empty', count: 0, warnings, failures };
      if (take === 'taken') freshBatch = true;
    }
    // 只有「还没发送过任何东西」的新批次才允许回滚：把 processing 放回队首（新消息在其后），并清掉初始进度。
    const rollbackFresh = () => {
      try {
        return withQueueLock(() => {
          const pRaw = fs.readFileSync(PROCESSING_PATH, 'utf8');
          let qRaw = ''; let qExists = false;
          try { qRaw = fs.readFileSync(QUEUE_PATH, 'utf8'); qExists = true; } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
          const merged = qExists ? pRaw + (qRaw && !pRaw.endsWith('\n') ? '\n' : '') + qRaw : pRaw;
          atomicWrite(QUEUE_PATH, merged); // 持队列锁原子写，绝不覆盖并发入队
          try { fs.unlinkSync(PROCESSING_PATH); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
          try { fs.unlinkSync(PROGRESS_PATH); } catch { }
          return { ok: true };
        });
      } catch (e) { return { ok: false, error: msg(e) }; }
    };
    let raw;
    try { raw = fs.readFileSync(PROCESSING_PATH, 'utf8'); }
    catch (e) { return { flushed: false, error: '处理中静默批次读不了（保留未删）：' + msg(e), count: 0, warnings, failures }; }
    const parsed = parseEntries(raw);
    const items = parsed.items;
    if (!items.length) {
      if (parsed.badLines.length) {
        try { fs.appendFileSync(BAD_PATH, parsed.badLines.join('\n') + '\n'); }
        catch (e) {
          if (freshBatch) { const rb = rollbackFresh(); return { flushed: false, error: '静默队列坏行写 bad.log 失败，未丢弃任何条目；' + (rb.ok ? '已回滚放回队列' : '回滚放回队列失败（批次仍在 processing，未发送）：' + rb.error) + '｜' + msg(e), count: 0, warnings, failures }; }
          return { flushed: false, error: '静默队列坏行写 bad.log 失败，未丢弃任何条目（批次保留）：' + msg(e), count: 0, warnings, failures };
        }
        warnings.push('静默队列有 ' + parsed.badLines.length + ' 行解析失败（已移到 quiet-queue.bad.log）');
      }
      try { fs.unlinkSync(PROCESSING_PATH); } catch { }
      try { fs.unlinkSync(PROGRESS_PATH); } catch { }
      return { flushed: false, reason: 'empty', count: 0, warnings, failures };
    }
    if (!items.every((x) => typeof x.id === 'string' && x.id)) {
      if (freshBatch) { const rb = rollbackFresh(); return { flushed: false, error: '批次条目缺少 id，无法安全跟踪进度；' + (rb.ok ? '已回滚放回队列' : '回滚放回队列失败（批次仍在 processing，未发送）：' + rb.error), count: 0, warnings, failures }; }
      return { flushed: false, error: '批次条目缺少 id，无法安全跟踪进度；批次保留停发', count: 0, warnings, failures };
    }
    items.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
    const batchHash = sha256(items.map((x) => String(x.id || '')).join(','));
    let progress = null;
    if (freshBatch) {
      // 新批次：先冻结 digest+分块并写初始进度（失败则放回队列、不发送），再处理坏行 quarantine。
      const digest = quietDigest(items, cfg.config);
      const chunks = splitWeixinText(digest);
      progress = { version: 2, batchHash, digestHash: sha256(digest), digest, chunks, textDone: 0, pending: null, imageDone: {}, imageAttempts: {} };
      try { writeProgress(progress); }
      catch (e) { const rb = rollbackFresh(); return { flushed: false, error: '初始进度写不了，未发送；' + (rb.ok ? '已回滚放回队列' : '回滚放回队列失败（批次仍在 processing，未发送）：' + rb.error) + '｜' + msg(e), count: 0, warnings, failures }; }
    }
    if (parsed.badLines.length) {
      try { fs.appendFileSync(BAD_PATH, parsed.badLines.join('\n') + '\n'); }
      catch (e) { return { flushed: false, error: '静默队列坏行写 bad.log 失败，未丢弃任何条目（批次保留）：' + msg(e), count: 0, warnings, failures }; }
      warnings.push('静默队列有 ' + parsed.badLines.length + ' 行解析失败（已移到 quiet-queue.bad.log）');
      try { atomicWrite(PROCESSING_PATH, items.map((x) => JSON.stringify(x)).join('\n') + '\n'); }
      catch (e) { return { flushed: false, error: '坏行已记 bad.log，但重写批次失败（批次保留）：' + msg(e), count: 0, warnings, failures }; }
    }
    if (!freshBatch) {
      const pr = readProgressStrict();
      if (!pr.ok) return { flushed: false, uncertain: true, error: '进度文件' + pr.error + '（批次保留停发；核对后可用 wechat quiet ack 或人工清理）', count: 0, warnings, failures };
      progress = pr.progress;
      const v = validateProgressAgainstItems(progress, items);
      if (!v.ok) return { flushed: false, uncertain: true, error: v.error + '；批次保留停发', count: 0, warnings, failures };
      // 先看 pending：上次发送结果未知（含旧版 quotaWait+pending 双状态）→ 保留 pending 停发等人工 ack，绝不自动重发。
      if (progress.pending) {
        const pv = validatePendingState(progress, items);
        if (!pv.ok) return { flushed: false, uncertain: true, error: '待确认状态不合法：' + pv.error + '；批次保留停发', count: 0, warnings, failures };
        const p = progress.pending;
        const desc = p.kind === 'text' ? ('文字块 #' + (p.index + 1)) : ('图片 ' + p.key);
        return { flushed: false, uncertain: true, error: '上一次补发在确认前中断/落盘失败，' + desc + ' 的结果未知，批次保留停发；核对后用 node "' + AGENT_CLI_PATH + '" wechat quiet ack sent 或 ack retry 处理', count: 0, warnings, failures };
      }
      // 额度异常（跨重启保留）：只能人工 unblock。
      if (progress.quotaAnomaly) {
        const qa = progress.quotaAnomaly;
        return { flushed: false, quotaAnomaly: true, quotaPaused: false, quotaJustSet: false, error: '同一未完成项在新来信后仍被微信拒绝（providerCode=-2；来信 seq=' + (qa.seq === null || qa.seq === undefined ? '未知' : qa.seq) + '），疑似异常；批次/进度/快照保留待人工复核，确认后运行 node "' + AGENT_CLI_PATH + '" wechat quiet unblock 清除等待状态', count: 0, warnings, failures };
      }
      if (progress.quotaWait) {
        const qw = progress.quotaWait;
        if (!quotaContextKnown(qw)) return { flushed: false, quotaPaused: true, quotaAnomaly: false, quotaJustSet: false, error: '额度等待状态里没有记录来信序号，无法自动判断新来信；请人工确认后用 wechat quiet unblock 清除等待状态', count: 0, warnings, failures };
        const cur = currentWeixinContextInfo();
        if (!cur || !quotaContextKnown(cur)) return { flushed: false, quotaPaused: true, quotaAnomaly: false, quotaJustSet: false, error: '读不到当前微信来信序号，暂停发送等微信通道状态可读（等待中的来信 seq=' + (qw.seq === null || qw.seq === undefined ? '未知' : qw.seq) + '）', count: 0, warnings, failures };
        if (sameWeixinContext(qw, cur)) return { flushed: false, quotaPaused: true, quotaAnomaly: false, quotaJustSet: false, error: '疑似微信回复额度耗尽（providerCode=-2），等主人新来信：当前仍是同一来信 seq=' + (cur.seq === null || cur.seq === undefined ? '未知' : cur.seq) + '；批次/进度/快照已保留', count: 0, warnings, failures };
        // 新来信且已出静默窗：旧等待移入 quotaRetry 历史（活动 quotaWait 立即移除），随下一次写 pending 一起落盘；
        // 之后同一未完成项再遇 -2 → quotaAnomaly；该项成功/ack sent/skipped 就清 quotaRetry，其他项首次 -2 只算新等待。
        progress.quotaRetry = progress.quotaWait;
        delete progress.quotaWait;
      }
      dropDoneQuotaRetry(progress);
    }
    if (!Number.isInteger(progress.textDone) || progress.textDone < 0 || progress.textDone > progress.chunks.length) return { flushed: false, uncertain: true, error: '记录的文字进度越界（textDone=' + progress.textDone + '）；批次保留停发', count: 0, warnings, failures };
    const doText = sendText || sendWeixinText;
    const doImages = sendImages || sendWeixinImageBytes;
    // 额度耗尽（-2）：服务端明确拒绝、未发送；文字/图片都不计单图重试次数、不清快照/批次，只记来信 seq 等新来信。
    // 只有同一未完成项（quotaRetry 里的 index/key）在新来信后再次 -2 才转异常；不同项首次 -2 只重设 quotaWait。
    const enterQuotaPause = (info, errText) => {
      const anomaly = quotaItemMatches(progress.quotaRetry, info.kind, info.kind === 'text' ? info.index : info.key);
      progress.pending = null;
      if (anomaly) { progress.quotaAnomaly = info; delete progress.quotaWait; delete progress.quotaRetry; }
      else { progress.quotaWait = info; delete progress.quotaRetry; }
      try { writeProgress(progress); }
      catch (e2) { return { flushed: false, uncertain: true, error: '微信拒绝回复（疑似额度耗尽），但额度等待状态写不了（批次保留停发；下次会停在 pending）：' + msg(e2), count: 0, warnings, failures }; }
      const kindDesc = info.kind === 'image' ? ('图片 ' + (info.key || '')) : ('文字块 #' + (Number.isInteger(info.index) ? info.index + 1 : '?'));
      const where = '来信 seq=' + (info.seq === null || info.seq === undefined ? '未知' : info.seq) + (info.messageTimeMs === null || info.messageTimeMs === undefined ? '' : '（messageTimeMs=' + info.messageTimeMs + '）');
      const common = { flushed: false, quotaJustSet: true, count: 0, warnings, failures, textSent: progress.textDone };
      if (anomaly) return { ...common, quotaAnomaly: true, quotaPaused: false, error: '同一未完成项在新来信后仍被微信拒绝（providerCode=-2；' + kindDesc + '；' + where + '），疑似异常；批次/进度/快照保留待人工复核，确认后运行 node "' + AGENT_CLI_PATH + '" wechat quiet unblock 清除等待状态：' + errText };
      return { ...common, quotaPaused: true, quotaAnomaly: false, error: '疑似微信回复额度耗尽（providerCode=-2；' + kindDesc + '；' + where + '），已暂停并保留批次/进度/快照；等主人新来信（来信序号变化）后再续：' + errText };
    };
    // 4) 文字分块：先写 pending → 发 → 成功再写 textDone。任何进度写失败都停发并保留批次。
    for (let i = progress.textDone; i < progress.chunks.length; i++) {
      progress.pending = { kind: 'text', index: i };
      try { writeProgress(progress); } catch (e) { return { flushed: false, error: '发送前写进度失败，未发送（批次保留）：' + msg(e), count: 0, warnings, failures }; }
      try { await doText(progress.chunks[i]); }
      catch (e) {
        if (isQuotaCode(e)) return enterQuotaPause(buildQuotaInfo(e, 'text', i), msg(e));
        // 只有明确未发送/明确拒绝（uncertain===false）才允许清 pending 重试；超时/网络/未知一律保留 pending 停发等 ack。
        if (!(e && e.uncertain === false)) return { flushed: false, uncertain: true, error: '合并文字发送结果不确定（可能已送达），pending 保留停发；核对后用 wechat quiet ack sent|retry 处理：' + msg(e), count: 0, warnings, failures };
        progress.pending = null;
        try { writeProgress(progress); } catch (e2) { return { flushed: false, uncertain: true, error: '文字发送失败且清除 pending 的进度写不了（结果未知），批次保留停发：' + msg(e), count: 0, warnings, failures }; }
        return { flushed: false, error: '合并文字发送失败（明确未发/被拒）：' + msg(e), count: 0, warnings, failures, textSent: progress.textDone };
      }
      progress.textDone = i + 1; progress.pending = null; clearQuotaForItem(progress, 'text', i);
      try { writeProgress(progress); } catch (e) { return { flushed: false, uncertain: true, error: '文字块已发但进度落盘失败（结果未知；下次会停下等 ack），批次保留：' + msg(e), count: 0, warnings, failures }; }
    }
    // 5) 图片：逐张校验 → 写 pending → 直接发已验证字节 → 记进度；配置/接口级失败不计入单图重试次数。
    for (const it of items) {
      if (!Array.isArray(it.images)) continue;
      for (let idx = 0; idx < it.images.length; idx++) {
        const key = String(it.id || '?') + '#' + idx;
        if (progress.imageDone[key]) continue;
        const v = verifySnapshot(it, idx);
        if (!v.ok) {
          progress.imageDone[key] = 'skipped'; clearQuotaForItem(progress, 'image', key);
          try { writeProgress(progress); } catch (e) { return { flushed: false, error: '记录跳过图片时进度写不了：' + msg(e), count: 0, warnings, failures }; }
          failures.push('跳过一张图（' + key + '）：' + v.error); continue;
        }
        progress.pending = { kind: 'image', key };
        try { writeProgress(progress); } catch (e) { return { flushed: false, error: '发送前写进度失败，未发送（批次保留）：' + msg(e), count: 0, warnings, failures }; }
        let results;
        try { results = await doImages([{ path: v.path, fileName: v.fileName, bytes: v.bytes }]); }
        catch (e) {
          if (isQuotaCode(e)) return enterQuotaPause(buildQuotaInfo(e, 'image', key), msg(e));
          if (e && e.uncertain === false) {
            progress.pending = null;
            try { writeProgress(progress); } catch (e2) { return { flushed: false, uncertain: true, error: '图片发送接口出错，且清除 pending 的进度写不了（需人工核对），批次保留：' + msg(e), count: 0, warnings, failures }; }
            return { flushed: false, error: '图片发送接口/配置失败（明确未发；批次保留，稍后重试）：' + msg(e), count: 0, warnings, failures, textSent: true };
          }
          return { flushed: false, uncertain: true, error: '图片发送结果不确定（可能已送达），pending 保留停发；核对后用 wechat quiet ack sent|retry 处理：' + msg(e), count: 0, warnings, failures };
        }
        const hit = Array.isArray(results) ? results.find((r) => r && r.ok) : null;
        if (hit) {
          progress.imageDone[key] = 'sent'; progress.imageAttempts[key] = 0; progress.pending = null; clearQuotaForItem(progress, 'image', key);
          try { writeProgress(progress); } catch (e) { return { flushed: false, uncertain: true, error: '图片已发但进度落盘失败（结果未知；下次会停下等 ack）：' + msg(e), count: 0, warnings, failures }; }
          continue;
        }
        const first = Array.isArray(results) ? results[0] : null;
        const quotaHit = Array.isArray(results) ? results.find((r) => r && r.ok === false && isQuotaCode(r)) : null;
        if (quotaHit) return enterQuotaPause(buildQuotaInfo(quotaHit, 'image', key), String(quotaHit.error || '微信拒绝了图片发送'));
        // 只有明确返回 ok:false 且 uncertain===false 才算确定失败；结果缺失/未标记不确定也按结果未知处理。
        if (!first || first.ok !== false || first.uncertain !== false) {
          const errText = first && first.error ? first.error : '发送结果缺失/不确定';
          return { flushed: false, uncertain: true, error: '图片发送结果不确定（可能已送达），pending 保留停发；核对后用 wechat quiet ack sent|retry 处理：' + errText, count: 0, warnings, failures };
        }
        const attempts = (progress.imageAttempts[key] || 0) + 1; progress.imageAttempts[key] = attempts; progress.pending = null;
        const errText = Array.isArray(results) && results[0] ? (results[0].error || String(results[0])) : '发送结果为空';
        if (attempts >= MAX_IMAGE_ATTEMPTS) {
          progress.imageDone[key] = 'skipped'; clearQuotaForItem(progress, 'image', key);
          try { writeProgress(progress); } catch (e) { return { flushed: false, error: '完成图片跳过标记时进度写不了：' + msg(e), count: 0, warnings, failures }; }
          failures.push('图片连续 ' + attempts + ' 次发送失败，已跳过：' + key + '（' + errText + '）');
        } else {
          try { writeProgress(progress); } catch (e) { return { flushed: false, error: '失败进度写不了（批次保留）：' + msg(e), count: 0, warnings, failures }; }
          return { flushed: false, error: '图片发送失败（文字已发，已记进度，稍后重试）：' + errText, count: 0, warnings, failures, textSent: true, imagesPending: true };
        }
      }
    }
    // 6) 全部确认后：只清理归属明确的本批快照，再删处理批次/进度
    for (const it of items) {
      if (!Array.isArray(it.images)) continue;
      for (let idx = 0; idx < it.images.length; idx++) {
        const p = it.images[idx];
        try {
          if (typeof p !== 'string') continue;
          const abs = path.resolve(p);
          if (!inFilesDir(abs)) continue;
          if (!path.basename(abs).toLowerCase().startsWith(snapshotBasePrefix(it, idx).toLowerCase())) continue;
          fs.unlinkSync(abs);
        } catch { }
      }
    }
    try { fs.unlinkSync(PROCESSING_PATH); } catch (e) { if (!e || e.code !== 'ENOENT') return { flushed: false, error: '清处理批次失败：' + msg(e), count: 0, warnings, failures }; }
    try { fs.unlinkSync(PROGRESS_PATH); } catch (e) { if (!e || e.code !== 'ENOENT') return { flushed: false, error: '清进度文件失败：' + msg(e), count: 0, warnings, failures }; }
    return { flushed: true, count: items.length, digest: progress.digest, warnings, failures };
  } finally {
    releaseLock(QUIET_LOCK_DIR, lockToken);
  }
}
// 确认「结果未知」的发送：sent=当作已发送跳过；retry=不跳过（下次会重发）。
export function ackQuietPending(decision) {
  const mode = String(decision || '').toLowerCase();
  if (mode !== 'sent' && mode !== 'retry') throw new Error('用法：wechat quiet ack sent|retry');
  if (!fs.existsSync(PROCESSING_PATH)) throw new Error('没有处理中的静默批次');
  const lockToken = acquireLock(QUIET_LOCK_DIR, 2000);
  if (!lockToken) throw new Error('静默补发锁被占用，稍后再试');
  try {
    let raw; try { raw = fs.readFileSync(PROCESSING_PATH, 'utf8'); } catch (e) { throw new Error('处理中批次读不了：' + msg(e)); }
    const parsed = parseEntries(raw);
    const items = parsed.items;
    if (!items.length) throw new Error('处理中批次没有有效条目');
    if (!items.every((x) => typeof x.id === 'string' && x.id)) throw new Error('批次条目缺少 id');
    items.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
    const pr = readProgressStrict();
    if (!pr.ok) throw new Error('进度文件' + pr.error + '，无法 ack');
    const progress = pr.progress;
    const v = validateProgressAgainstItems(progress, items);
    if (!v.ok) throw new Error('ack 拒绝：' + v.error + '（批次保留）');
    const pv = validatePendingState(progress, items);
    if (!pv.ok) throw new Error('ack 拒绝：' + pv.error + '（批次保留）');
    if (!progress.pending) throw new Error('没有待确认的发送（pending 为空）');
    const p = progress.pending;
    if (p.kind === 'text') {
      if (p.index !== progress.textDone) throw new Error('ack 拒绝：pending 文字块与 textDone 不一致（批次保留）');
      if (mode === 'sent') { progress.textDone = progress.textDone + 1; clearQuotaForItem(progress, 'text', p.index); }
    } else if (p.kind === 'image') {
      if (mode === 'sent') { progress.imageDone[p.key] = 'sent'; clearQuotaForItem(progress, 'image', p.key); }
    } else throw new Error('pending 类型不认识：' + p.kind);
    progress.pending = null;
    if (mode === 'sent') dropDoneQuotaRetry(progress);
    writeProgress(progress);
    return { ok: true, decision: mode, pending: p, textDone: progress.textDone };
  } finally {
    releaseLock(QUIET_LOCK_DIR, lockToken);
  }
}

// 人工复核后清除额度等待/异常/续发历史（不改发送进度/pending；下次 flush 从当前进度继续）。
export function clearQuietQuotaState() {
  if (!fs.existsSync(PROCESSING_PATH)) throw new Error('没有处理中的静默批次');
  const lockToken = acquireLock(QUIET_LOCK_DIR, 2000);
  if (!lockToken) throw new Error('静默补发锁被占用，稍后再试');
  try {
    const pr = readProgressStrict();
    if (!pr.ok) throw new Error('进度文件' + pr.error + '，无法清除等待状态');
    const progress = pr.progress;
    if (!progress.quotaWait && !progress.quotaAnomaly && !progress.quotaRetry && !pr.staleQuotaDropped) throw new Error('当前没有额度等待/异常状态');
    const cleared = { quotaWait: progress.quotaWait || null, quotaAnomaly: progress.quotaAnomaly || null, quotaRetry: progress.quotaRetry || null, staleWaitDropped: !!pr.staleQuotaDropped };
    delete progress.quotaWait; delete progress.quotaAnomaly; delete progress.quotaRetry;
    writeProgress(progress);
    return { ok: true, cleared };
  } finally {
    releaseLock(QUIET_LOCK_DIR, lockToken);
  }
}

export async function flushQuietQueueIfDue(now = new Date()) {
  try { return await flushQuietQueue({ now }); }
  catch (e) { return { flushed: false, error: '静默补发内部错误：' + msg(e), count: 0 }; }
}

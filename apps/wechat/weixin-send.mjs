// AgentsFront · 经微信机器人账号的微信接口直接发送图片/文字/文件（to-owner --image、静默补发用；sendWeixinFiles/sendWeixinFile 给 drop 发主人微信文件，2026-12-29 加）。
// 为什么不用 dsh_im_return_file：那个工具只认「dsh-im 自己发起的 turn」；别的 Agent 发来的私聊
// 是走 dsh-collab inbox 进微信机器人会话的，不是 dsh-im 的 turn，调用会被拒绝。
// 这里复用 dsh-im 的 weixin-api（同一机器人账号、同一微信接口、同一套上传加密），
// 在真正发给主人时才读文件上传。令牌从环境变量或 DSH 凭据里取，绝不打印、不落盘、不写日志。
// 2026-12-29 白龙复核后（第二轮）：
//  - 固定机器人/收件人：data/wechat/weixin-target.json 必须在（缺失就停发，不自动绑定）；首次绑定用显式 `wechat quiet pin`。
//  - AGENTS_FRONT_DATA 隔离数据根下默认禁止真实发送；错误文本对主 token 和 contextToken 都脱敏。
//  - 新增 sendWeixinImageBytes：静默队列可把校验过的字节直接发，不再二次按路径读取。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WECHAT_DATA, AGENT_CLI } from '../../core/paths.mjs';

const TARGET_PIN_PATH = path.join(WECHAT_DATA, 'weixin-target.json');
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

export function weixinTargetPinPath() { return TARGET_PIN_PATH; }
function assertRealSendAllowed() {
  if (process.env.AGENTS_FRONT_DATA && process.env.AGENTS_FRONT_ALLOW_REAL_SEND !== '1') {
    throw new Error('当前用 AGENTS_FRONT_DATA 隔离数据根，默认禁止真实发送；确实要发就显式设 AGENTS_FRONT_ALLOW_REAL_SEND=1');
  }
}
function findDshIm() {
  const profiles = path.join(os.homedir(), '.dsh', 'profiles');
  let names = [];
  try { names = fs.readdirSync(profiles); } catch { }
  for (const n of names) {
    const dir = path.join(profiles, n, 'node_modules', '@xmanrui', 'dsh-im');
    if (fs.existsSync(path.join(dir, 'src', 'channels', 'weixin', 'weixin-api.mjs'))) return { dir, profile: path.join(profiles, n) };
  }
  return null;
}
function readTargetPin() {
  let raw;
  try { raw = fs.readFileSync(TARGET_PIN_PATH, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return null; throw new Error('固定发送目标文件读不了（' + TARGET_PIN_PATH + '）：' + (e && e.message ? e.message : e)); }
  let j;
  try { j = JSON.parse(raw); } catch { throw new Error('固定发送目标文件不是合法 JSON（' + TARGET_PIN_PATH + '）'); }
  if (!j || typeof j.botId !== 'string' || !j.botId || typeof j.ownerUserId !== 'string' || !j.ownerUserId) throw new Error('固定发送目标文件格式不对（' + TARGET_PIN_PATH + '）');
  return j;
}
function collectCandidates() {
  const home = path.join(os.homedir(), '.dsh');
  const base = path.join(home, 'integrations', 'dsh-weixin');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(base, 'config.json'), 'utf8')); }
  catch (e) { throw new Error('读不了微信通道配置（' + base + '\\config.json）：' + (e && e.message ? e.message : e)); }
  const accounts = Array.isArray(cfg.accounts) ? cfg.accounts : [];
  const candidates = [];
  for (const a of accounts) {
    if (!a || !a.ownerUserId || !a.botId) continue;
    const stPath = path.join(base, 'accounts', a.botId, 'state.json');
    let st;
    try { st = JSON.parse(fs.readFileSync(stPath, 'utf8')); } catch { continue; }
    const ctx = st && st.contextTokens && st.contextTokens.users && st.contextTokens.users[a.ownerUserId];
    if (ctx && ctx.token) candidates.push({ home, acct: a, toUserId: a.ownerUserId, contextToken: ctx.token, contextSeq: ctx.seq === undefined ? null : ctx.seq, contextMessageTimeMs: ctx.messageTimeMs === undefined ? null : ctx.messageTimeMs });
  }
  return candidates;
}
async function resolveWeixinTarget() {
  const candidates = collectCandidates();
  if (!candidates.length) throw new Error('微信通道里没有可用的主人上下文（需要主人先给微信机器人发过消息）');
  const pin = readTargetPin();
  if (!pin) throw new Error('固定发送目标未绑定（缺少 ' + TARGET_PIN_PATH + '）：未有显式绑定就停发；请运行 node "' + AGENT_CLI + '" wechat quiet pin 显式绑定当前唯一机器人/主人。');
  const hit = candidates.find((c) => c.acct.botId === pin.botId && c.toUserId === pin.ownerUserId);
  if (!hit) throw new Error('微信发送目标与固定配置不符（' + TARGET_PIN_PATH + '：botId=' + pin.botId + '）：可用账号/上下文里没有它，拒绝发送。');
  return hit;
}
// 读取当前微信上下文序号（仅 seq/messageTimeMs，不返回 token），用于「等新来信」判断；读不到返回 null。
export function currentWeixinContextInfo() {
  try {
    const pin = readTargetPin();
    const candidates = collectCandidates();
    let list = candidates;
    if (pin) list = candidates.filter((c) => c.acct.botId === pin.botId && c.toUserId === pin.ownerUserId);
    if (!list.length) return null;
    if (!pin && list.length !== 1) return null;
    const c = list[0];
    return { seq: c.contextSeq === undefined ? null : c.contextSeq, messageTimeMs: c.contextMessageTimeMs === undefined ? null : c.contextMessageTimeMs };
  } catch { return null; }
}
// 显式首次绑定（不会自动发生）：只在还没有 pin、且当前唯一可用机器人时写入。已有 pin 不符时拒绝改绑。
export async function pinWeixinTarget() {
  const pin = readTargetPin();
  const candidates = collectCandidates();
  if (!candidates.length) throw new Error('微信通道里没有可用的主人上下文（需要主人先给微信机器人发过消息）');
  if (pin) {
    const hit = candidates.find((c) => c.acct.botId === pin.botId && c.toUserId === pin.ownerUserId);
    if (hit) return { already: true, pin };
    throw new Error('已有固定发送目标（' + TARGET_PIN_PATH + '：botId=' + pin.botId + '）与当前可用账号不符，拒绝改绑；如确需改绑请先手动删除该文件。');
  }
  if (candidates.length !== 1) throw new Error('当前可用微信机器人有 ' + candidates.length + ' 个，无法显式绑定；请先确认微信通道只剩一个会话再试。');
  const c = candidates[0];
  fs.mkdirSync(path.dirname(TARGET_PIN_PATH), { recursive: true });
  const tmp = TARGET_PIN_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, botId: c.acct.botId, ownerUserId: c.toUserId }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, TARGET_PIN_PATH);
  return { already: false, pin: { version: 1, botId: c.acct.botId, ownerUserId: c.toUserId } };
}
async function resolveToken(home, acct, im) {
  if (acct.tokenRef && process.env[acct.tokenRef]) return process.env[acct.tokenRef];
  const credPath = path.join(home, '.credentials.yaml');
  let doc = null;
  const yamlCandidates = [
    im ? path.join(im.profile, 'node_modules', 'js-yaml', 'dist', 'js-yaml.mjs') : null,
  ].filter(Boolean);
  for (const y of yamlCandidates) {
    try {
      const mod = await import(pathToFileURL(y).href);
      doc = (mod.default || mod).load(fs.readFileSync(credPath, 'utf8'));
      break;
    } catch { }
  }
  if (!doc) throw new Error('读不了 DSH 凭据文件（需要 js-yaml 解 .credentials.yaml）');
  const ref = doc.refs && acct.tokenRef ? doc.refs[acct.tokenRef] : undefined;
  if (typeof ref === 'string' && ref) {
    if (doc.records && Object.hasOwn(doc.records, ref)) {
      const rec = doc.records[ref];
      const tok = rec && rec.payload ? (rec.payload.value ?? rec.payload.token) : null;
      if (typeof tok === 'string' && tok) return tok;
    }
    return ref;
  }
  throw new Error('DSH 凭据里找不到微信机器人令牌（' + acct.tokenRef + '）');
}
function redactSecret(text, secrets) {
  let s = String(text == null ? '' : text);
  const list = Array.isArray(secrets) ? secrets : [secrets];
  for (const secret of list) if (secret && typeof secret === 'string' && secret.length >= 8) s = s.split(secret).join('***');
  s = s.replace(/((?:"?`?(?:token|access_token|authorization|refresh_token|context_token)`?"?\s*[:=]\s*"?))([^\s",;}]{8,})/gi, '$1***');
  return s;
}
// 错误分类（白龙三审）：只有「明确未发送或明确被拒」才允许自动重试；超时/网络错误/无法解析回包/5xx 等保留 pending 等人工 ack。
// 参考 dsh-im weixin-api：send-rejected=服务端明确拒绝；http-error 4xx=明确拒绝；artifact-*（除 artifact-delivery-uncertain）=发消息前阶段失败，未发送；
// timeout/network-error/invalid-response/http-error 5xx/artifact-delivery-uncertain=结果不确定；未知错误按不确定处理；TypeError 等本地校验按未发送处理。
function isUncertainWeixinError(e) {
  const code = e && typeof e.code === 'string' ? e.code : '';
  const status = Number(e && e.status);
  if (code === 'send-rejected') return false;
  if (code === 'http-error') return !(status >= 400 && status < 500);
  if (code === 'artifact-delivery-uncertain') return true;
  if (code.startsWith('artifact-')) return false;
  if (code === 'network-error' || code === 'timeout' || code === 'invalid-response') return true;
  if (Number.isFinite(status) && status >= 500) return true;
  if (e && (e.name === 'TypeError' || e instanceof TypeError)) return false;
  return true;
}
// 打开接口/校验配置阶段的错误 = 还没发送，明确不算已发（uncertain=false）。
async function openWeixinApiSafe(opts) {
  try { return await openWeixinApi(opts); }
  catch (e) { const err = e instanceof Error ? e : new Error(String(e)); err.uncertain = false; throw err; }
}
async function sendImageEntries(ctx, entries) {
  const out = [];
  for (const e of (entries || [])) {
    const fileName = e && typeof e.fileName === 'string' ? e.fileName : '';
    const bytes = e && Buffer.isBuffer(e.bytes) ? e.bytes : null;
    const p = e && typeof e.path === 'string' ? e.path : undefined;
    try {
      if (!fileName) throw new Error('图片文件名为空');
      if (!bytes || !bytes.length) throw new Error('图片数据为空');
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片太大（>20MB）');
      const res = await ctx.api.sendImage({
        baseUrl: ctx.acct.baseUrl,
        token: ctx.token,
        toUserId: ctx.toUserId,
        file: { fileName, bytes, deliveryKey: 'agentsfront-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) },
        contextToken: ctx.contextToken,
      });
      out.push({ ok: true, path: p, fileName, messageId: res && res.messageId ? String(res.messageId) : null, providerCode: null, contextSeq: ctx.contextSeq === undefined ? null : ctx.contextSeq, contextMessageTimeMs: ctx.contextMessageTimeMs === undefined ? null : ctx.contextMessageTimeMs });
    } catch (err) {
      const pc = err && (err.providerCode !== undefined ? err.providerCode : (err.cause && err.cause.providerCode !== undefined ? err.cause.providerCode : null));
      const extraPc = pc !== null && pc !== undefined ? '（providerCode=' + pc + '）' : '';
      out.push({ ok: false, path: p, fileName, error: redactSecret(((err && err.message) ? err.message : String(err)) + extraPc, [ctx.token, ctx.contextToken]), uncertain: isUncertainWeixinError(err), code: err && err.code ? String(err.code) : null, providerCode: pc === null || pc === undefined ? null : String(pc), contextSeq: ctx.contextSeq === undefined ? null : ctx.contextSeq, contextMessageTimeMs: ctx.contextMessageTimeMs === undefined ? null : ctx.contextMessageTimeMs });
    }
  }
  return out;
}
async function sendFileEntries(ctx, entries) {
  const out = [];
  for (const e of (entries || [])) {
    const fileName = e && typeof e.fileName === 'string' ? e.fileName : '';
    const bytes = e && Buffer.isBuffer(e.bytes) ? e.bytes : null;
    const p = e && typeof e.path === 'string' ? e.path : undefined;
    try {
      if (!fileName) throw new Error('文件名为空');
      if (!bytes || !bytes.length) throw new Error('文件数据为空');
      if (bytes.length > MAX_FILE_BYTES) throw new Error('文件太大（>100MB）');
      const res = await ctx.api.sendFile({
        baseUrl: ctx.acct.baseUrl,
        token: ctx.token,
        toUserId: ctx.toUserId,
        file: { fileName, bytes, deliveryKey: 'agentsfront-file-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) },
        contextToken: ctx.contextToken,
      });
      out.push({ ok: true, path: p, fileName, messageId: res && res.messageId ? String(res.messageId) : null, providerCode: null, contextSeq: ctx.contextSeq === undefined ? null : ctx.contextSeq, contextMessageTimeMs: ctx.contextMessageTimeMs === undefined ? null : ctx.contextMessageTimeMs });
    } catch (err) {
      const pc = err && (err.providerCode !== undefined ? err.providerCode : (err.cause && err.cause.providerCode !== undefined ? err.cause.providerCode : null));
      const extraPc = pc !== null && pc !== undefined ? '（providerCode=' + pc + '）' : '';
      out.push({ ok: false, path: p, fileName, error: redactSecret(((err && err.message) ? err.message : String(err)) + extraPc, [ctx.token, ctx.contextToken]), uncertain: isUncertainWeixinError(err), code: err && err.code ? String(err.code) : null, providerCode: pc === null || pc === undefined ? null : String(pc), contextSeq: ctx.contextSeq === undefined ? null : ctx.contextSeq, contextMessageTimeMs: ctx.contextMessageTimeMs === undefined ? null : ctx.contextMessageTimeMs });
    }
  }
  return out;
}
async function openWeixinApi(opts = {}) {
  const im = findDshIm();
  if (!im) throw new Error('找不到 dsh-im 插件（~/.dsh/profiles/*/node_modules/@xmanrui/dsh-im）');
  const tgt = await resolveWeixinTarget();
  const token = await resolveToken(tgt.home, tgt.acct, im);
  const apiMod = await import(pathToFileURL(path.join(im.dir, 'src', 'channels', 'weixin', 'weixin-api.mjs')).href);
  let api; let gate = null;
  if (opts.singleAttemptText) {
    // 白龙四审：dsh-im 的 requestTextSend 会对 network-error 在库内自动重试两次（调用方看不到中间请求）。
    // 静默补发要求每段文字只允许一次真实请求：用 fetchImpl 包一层，一旦这次文字调用已经发出过请求，
    // 后续库内重试一律拦下（抛 network-error 让库结束重试，不触网）；下一次 sendWeixinText 调用前重置。
    gate = { attempted: false };
    const guardedFetch = async (url, init) => {
      if (gate.attempted) {
        const e = new Error('静默补发单次发送模式：已拦住底层同一次发送的重试');
        e.code = 'network-error';
        throw e;
      }
      gate.attempted = true;
      return fetch(url, init);
    };
    api = apiMod.createWeixinApi({ fetchImpl: guardedFetch, uploadFetchImpl: fetch });
  } else {
    api = apiMod.createWeixinApi({});
  }
  return { im, acct: tgt.acct, toUserId: tgt.toUserId, contextToken: tgt.contextToken, contextSeq: tgt.contextSeq === undefined ? null : tgt.contextSeq, contextMessageTimeMs: tgt.contextMessageTimeMs === undefined ? null : tgt.contextMessageTimeMs, token, api, gate };
}
// 已由调用方校验过的字节：直接发送（不再按路径读取）。entries: [{ fileName, bytes, path? }]
export async function sendWeixinImageBytes(entries) {
  assertRealSendAllowed();
  if (!Array.isArray(entries) || !entries.length) return [];
  const ctx = await openWeixinApiSafe();
  return sendImageEntries(ctx, entries);
}
// 返回 [{ ok, path, messageId?, error? }]；配置级错误直接 throw。
export async function sendWeixinImages(imagePaths) {
  assertRealSendAllowed();
  if (!Array.isArray(imagePaths) || !imagePaths.length) return [];
  const entries = [];
  const preErrors = [];
  for (const p of imagePaths) {
    try {
      if (typeof p !== 'string' || !p) throw new Error('图片路径为空');
      let st; try { st = fs.lstatSync(p); } catch { throw new Error('图片文件不存在'); }
      if (!st.isFile()) throw new Error('不是普通文件');
      if (!IMAGE_EXTS.has(path.extname(p).toLowerCase())) throw new Error('不支持的图片格式');
      if (st.size <= 0 || st.size > MAX_IMAGE_BYTES) throw new Error('图片大小不合规（要 >0 且 ≤20MB）');
      const bytes = fs.readFileSync(p);
      if (bytes.length !== st.size) throw new Error('图片在发送前发生变化');
      entries.push({ fileName: path.basename(p), bytes, path: p });
    } catch (e) { preErrors.push({ ok: false, path: p, error: (e && e.message) ? e.message : String(e), uncertain: false }); }
  }
  const out = preErrors.slice();
  if (entries.length) out.push(...await sendImageEntries(await openWeixinApiSafe(), entries));
  return out;
}

// 把长文本按行安全切块（微信单条文字上限约 1800 字符；这里按 1500 切）。
export function splitWeixinText(text, max = 1500) {
  const s = String(text || '');
  if (!s) return [];
  if (s.length <= max) return [s];
  const chunks = []; let cur = '';
  for (const line of s.split('\n')) {
    let l = line;
    while (l.length > max) {
      if (cur) { chunks.push(cur); cur = ''; }
      chunks.push(l.slice(0, max));
      l = l.slice(max);
    }
    if ((cur + (cur ? '\n' : '') + l).length > max) { if (cur) chunks.push(cur); cur = l; }
    else cur = cur ? cur + '\n' + l : l;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// 直接经微信机器人账号发文字给主人（静默时段合并补发用；同 weixin-api.sendText）。
export async function sendWeixinText(text) {
  assertRealSendAllowed();
  const chunks = splitWeixinText(text);
  if (!chunks.length) return { ok: true, count: 0, ids: [] };
  const ctx = await openWeixinApiSafe({ singleAttemptText: true });
  const ids = [];
  try {
    for (const c of chunks) {
      if (ctx.gate) ctx.gate.attempted = false; // 每段文字独立的一次请求限制
      const res = await ctx.api.sendText({ baseUrl: ctx.acct.baseUrl, token: ctx.token, toUserId: ctx.toUserId, text: c, contextToken: ctx.contextToken });
      const id = res && res.providerMessageIds && res.providerMessageIds[0];
      ids.push(id || null);
    }
  } catch (e) {
    const extra = (e && e.providerCode !== undefined) ? '（providerCode=' + e.providerCode + '）' : '';
    const err = new Error(redactSecret(((e && e.message) ? e.message : String(e)) + extra, [ctx.token, ctx.contextToken]));
    err.uncertain = isUncertainWeixinError(e);
    if (e && e.code) err.code = String(e.code);
    if (e && e.status !== undefined) err.status = e.status;
    if (e && e.providerCode !== undefined) err.providerCode = e.providerCode;
    err.contextSeq = ctx.contextSeq === undefined ? null : ctx.contextSeq;
    err.contextMessageTimeMs = ctx.contextMessageTimeMs === undefined ? null : ctx.contextMessageTimeMs;
    throw err;
  }
  return { ok: true, count: chunks.length, ids };
}

// 微信文件直发（drop send owner / drop deliver 用）：返回 [{ ok, path, fileName, messageId?, error?, uncertain? }]；配置级错误 throw。
export async function sendWeixinFiles(filePaths) {
  assertRealSendAllowed();
  if (!Array.isArray(filePaths) || !filePaths.length) return [];
  const entries = [];
  const preErrors = [];
  for (const p of filePaths) {
    try {
      if (typeof p !== 'string' || !p) throw new Error('文件路径为空');
      let st; try { st = fs.lstatSync(p); } catch { throw new Error('文件不存在'); }
      if (!st.isFile()) throw new Error('不是普通文件');
      if (st.size <= 0 || st.size > MAX_FILE_BYTES) throw new Error('文件大小不合规（要 >0 且 ≤100MB）');
      const bytes = fs.readFileSync(p);
      if (bytes.length !== st.size) throw new Error('文件在发送前发生变化');
      entries.push({ fileName: path.basename(p), bytes, path: p });
    } catch (e) { preErrors.push({ ok: false, path: p, error: (e && e.message) ? e.message : String(e), uncertain: false }); }
  }
  const out = preErrors.slice();
  if (entries.length) out.push(...await sendFileEntries(await openWeixinApiSafe(), entries));
  return out;
}
export async function sendWeixinFile(filePath) {
  const results = await sendWeixinFiles([filePath]);
  return results[0] || { ok: false, error: '没有结果', uncertain: false };
}

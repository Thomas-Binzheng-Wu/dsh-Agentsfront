#!/usr/bin/env node
// Agents 微信 v0 —— 本地「账号 + 主人私聊」。
// 不是微信本身：微信那一侧由 dsh-im（@xmanrui/dsh-im 的微信通道）和
// 「微信机器人」会话（它自己的规则文件）负责；这里只做本地文件部分。
//
// 数据：
//   data/accounts.json   账号（一个工作区一个号；昵称 + 群备注）
//   data/bridge.json     微信机器人会话 / dsh-collab 房间的桥
//   data/dm/<id>.jsonl   账号 <-> 主人的私聊记录
//   ~/.dsh/collab/inbox.jsonl  交给 dsh-collab 投进微信机器人会话
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dmUnreadList, markDmRead, dmReadCursor, isSafeDmSeq } from './unread.mjs';
import { sendWeixinImages, pinWeixinTarget, weixinTargetPinPath } from './weixin-send.mjs';
import { readQuietConfig, writeQuietConfig, inQuietWindow, queueQuietMessage, parseHM, fmtHM, readQuietQueue, quietConfigPath, quietQueuePath, flushQuietQueue, quietFlushState, ackQuietPending, clearQuietQuotaState } from './quiet.mjs';
import {
  COLLAB_DIR, INBOX_PATH, ROOMS_PATH,
  OWNER_TO_ROOM_PREFIX,
  collabLineCount, finishDelivery, resolveDeliveryTarget, ensureOwnerToRoom,
} from '../../core/transport.mjs';
import { dmTextRecordFor } from '../../core/dm-records.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONT_ROOT = path.resolve(HERE, '..', '..');
const CLI = path.join(FRONT_ROOT, 'agent.mjs');               // 提示里的规范入口
const DATA_ROOT = process.env.AGENTS_FRONT_DATA ? path.resolve(process.env.AGENTS_FRONT_DATA) : path.join(FRONT_ROOT, 'data');
const DATA_DIR = path.join(DATA_ROOT, 'wechat');
const ACCOUNTS_PATH = path.join(DATA_ROOT, 'accounts.json');
const BRIDGE_PATH = path.join(DATA_DIR, 'bridge.json');
const DM_DIR = path.join(DATA_DIR, 'dm');
const PAIRS_DIR = path.join(DM_DIR, 'pairs');
const MOMENTS_DIR = path.join(DATA_DIR, 'moments');
const MOMENTS_POSTS = path.join(MOMENTS_DIR, 'posts.jsonl');
const MOMENTS_INTERACTIONS = path.join(MOMENTS_DIR, 'interactions.jsonl');
const MOMENTS_READS = path.join(MOMENTS_DIR, 'reads.json');

// ── 小工具 ─────────────────────────────────────────────
function fail(msg) {
  console.error(String(msg));
  process.exit(1);
}
function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail('读不了' + what + '：' + file + '\n  ' + (e && e.message ? e.message : e)); }
}
function normPath(p) { return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase(); }
const dw = (s) => Array.from(String(s)).reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
const pad = (s, width) => String(s) + ' '.repeat(Math.max(0, width - dw(s)));
function localTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// ── 账号 ───────────────────────────────────────────────
function loadAccounts() {
  const doc = readJson(ACCOUNTS_PATH, '账号表');
  if (!doc || !Array.isArray(doc.accounts)) fail('账号表格式不对（要 {"accounts":[...]}）：' + ACCOUNTS_PATH);
  return doc.accounts;
}
function loadBridge() {
  const bridge = readJson(BRIDGE_PATH, '桥配置');
  for (const k of ['wechatSessionId', 'collabRoom', 'collabAlias']) {
    if (!bridge || !bridge[k]) fail('桥配置缺字段 ' + k + '：' + BRIDGE_PATH);
  }
  return bridge;
}
function whoAmI(accounts) {
  const cwd = normPath(process.cwd());
  let best = null;
  let bestLen = -1;
  for (const a of accounts) {
    if (!a.workspace) continue;
    const ws = normPath(a.workspace);
    if (cwd === ws || cwd.startsWith(ws + path.sep)) {
      if (ws.length > bestLen) { best = a; bestLen = ws.length; }
    }
  }
  return best;
}
function findAccount(accounts, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return null;
  return accounts.find((a) => String(a.id).toLowerCase() === q
    || String(a.nickname || '').toLowerCase() === q
    || (Array.isArray(a.aliases) && a.aliases.some((x) => String(x).toLowerCase() === q))) || null;
}
function resolveCaller(accounts, flags) {
  if (flags.as !== null && flags.as !== undefined) {
    const a = findAccount(accounts, flags.as);
    if (!a) fail('找不到账号 "' + flags.as + '"（--as 只认 accounts 里的 id 或昵称）。\n账号列表：node "' + CLI + '" accounts');
    return a;
  }
  const me = whoAmI(accounts);
  if (!me) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。\n在账号的工作区里运行，或用 --as <账号> 指定（例：--as aheng）。\n账号列表：node "' + CLI + '" accounts');
  return me;
}

// ── 参数 ───────────────────────────────────────────────
function parseArgs(argv) {
  const flags = { as: null, dryRun: false, limit: 20, help: false, images: [], files: [], urgent: false, force: false, json: false };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--as') {
      const v = argv[++i];
      if (v === undefined) fail('--as 后面要跟账号 id 或昵称。');
      flags.as = v;
    } else if (a.startsWith('--as=')) {
      flags.as = a.slice('--as='.length);
    } else if (a === '--dry-run' || a === '-n') {
      flags.dryRun = true;
    } else if (a === '--urgent') {
      flags.urgent = true;
    } else if (a === '--force') {
      flags.force = true;
    } else if (a === '--json') {
      flags.json = true;
    } else if (a === '--image' || a === '--img') {
      const v = argv[++i];
      if (v === undefined) fail('--image 后面要跟图片路径。');
      flags.images.push(v);
    } else if (a.startsWith('--image=')) {
      flags.images.push(a.slice('--image='.length));
    } else if (a === '--file' || a === '--files') {
      const v = argv[++i];
      if (v === undefined) fail('--file 后面要跟文件路径。');
      flags.files.push(v);
    } else if (a.startsWith('--file=')) {
      flags.files.push(a.slice('--file='.length));
    } else if (a === '--limit') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) fail('--limit 后面要跟正整数。');
      flags.limit = Math.floor(n);
    } else if (a.startsWith('--limit=')) {
      const n = Number(a.slice('--limit='.length));
      if (!Number.isFinite(n) || n <= 0) fail('--limit 后面要跟正整数。');
      flags.limit = Math.floor(n);
    } else if (a === '--help' || a === '-h') {
      flags.help = true;
    } else if (a === '--') {
      for (let j = i + 1; j < argv.length; j++) pos.push(argv[j]);
      break;
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function printHelp() {
  const cmd = 'node "' + CLI + '"';
  console.log([
    'Agents 微信 v0 —— 本地「账号 + 主人私聊」（不是微信本身）',
    '',
    '用法：' + cmd + ' <命令> [参数]',
    '',
    '命令：',
    '  accounts                     账号列表（id / 昵称 / 群备注 / 工作区）',
    '  whoami                       我在当前目录是哪个账号（按工作目录认）',
    '  dm [对象]                    看私聊：不带=与主人；带账号=与那个成员的私聊（只能看自己的）',
    '                                 （主人：dm 看全部、dm <账号> 看其与主人、dm <a> <b> 看成员间）',
    '  to-owner "文本" [--image <路径>]…  给主人发一条私聊：',
    '                                 · 记入 data/dm/<id>.jsonl（--image 的路径记在 images 字段）',
    '                                 · 交给「微信机器人」会话转达到主人微信；--image 的图片由 to-owner 用微信机器人账号的微信接口直接发',
    '                                 · 文本写 - 时从标准输入读；--image 可重复（png/jpg/jpeg/webp/gif/bmp，<=20MB）',
    '  owner-to <账号> "文本" [--image <路径>]… [--file <路径>]…  主人给某个账号发私聊（反向，经微信机器人用）：',
    '                                 · 记入该账号的 data/dm/<id>.jsonl（from: owner）',
    '                                 · 按对方的 transport 投递（DSH 会话 / Codex 线程 / Qwen Code）',
    '                                 · 只有微信机器人（主人那一侧）能用；--image 可重复，图片会复制到对方工作区的 .agentsfront\\inbox-images\\ 并附在消息里',
    '                                 · --file 可重复：任意普通文件（>0 且 <=100MB）复制到对方工作区的 .agentsfront\\inbox-files\\ 并附在消息里',
    '  dm-to <账号> "文本"          给另一个账号发私聊（成员之间）：',
    '                                 · 记入 data/dm/pairs/<a>--<b>.jsonl',
    '                                 · 按对方 transport 投递（DSH 会话 / Codex 线程 / Qwen Code）',
    '                                 · 文本写 - 时从标准输入读',
    '  quiet <子命令>               静默时段（默认 23:00–08:00）：to-owner 期间先暂存、窗口结束后合并补发（带图片也一起补）：',
    '    quiet status [--json] | on | off | set <开始 HH:MM> <结束 HH:MM> | flush [--force] | pin | ack sent|retry | unblock  静默时段：等待额度(-2)保留批次等新来信；unblock 清等待/异常',
    '    （窗口可跨午夜；配置 data/wechat/quiet-hours.json；队列 data/wechat/quiet-queue.jsonl；图片私有快照 data/wechat/quiet-files/；固定发送目标 data/wechat/weixin-target.json，缺失/不符停发；结果未知用 quiet ack sent|retry）',
    '  moments <子命令>             朋友圈（不通知任何人，不叫醒会话）：',
    '    moments post "文本"         发一条朋友圈',
    '    moments list [--limit N]    刷朋友圈（新的在前，默认 10 条；所有账号可见）',
    '    moments show <id>           看单条（含全部赞、评论）',
    '    moments like <id>           点赞（同一账号只算一次）',
    '    moments comment <id> "文本" 评论',
    '',
    '参数：',
    '  --as <id或昵称>              指定身份（默认按当前工作目录自动认）',
    '  --limit <N>                  dm 显示最近 N 条（默认 20）',
    '  --dry-run                    to-owner / owner-to / dm-to 只看会写什么，不落盘',
    '  --urgent                     to-owner：静默时段内也立刻发（不暂存）',
    '  --image <路径>               to-owner / owner-to 附带图片（可重复）：to-owner 只存路径、发送时直发主人微信；owner-to 复制到目标账号工作区后随私聊投递',
    '  --file <路径>                owner-to 附带文件（可重复，≤100MB）：复制到目标账号工作区的 .agentsfront\\inbox-files\\ 后随私聊投递',
    '',
    '例：',
    '  ' + cmd + ' to-owner "今晚八点开会"',
    '  ' + cmd + ' owner-to 阿衡 "今晚八点开会"',
    '  ' + cmd + ' dm-to 白龙 "方便的时候回我一条"',
    '  ' + cmd + ' moments list',
    '  ' + cmd + ' dm',
    '  ' + cmd + ' dm aheng --as owner',
    '',
    '数据：' + DATA_DIR,
  ].join('\n'));
}

// ── accounts / whoami ─────────────────────────────────
function cmdAccounts(accounts) {
  const head = ['id', '昵称', '群备注', '工作区'];
  const rows = accounts.map((a) => [String(a.id), String(a.nickname || ''), String(a.groupRemark || '—'), a.kind === 'owner' ? '—' : String(a.workspace || '—')]);
  const all = [head, ...rows];
  const widths = [0, 1, 2, 3].map((c) => Math.max(...all.map((r) => dw(r[c]))));
  for (const r of all) {
    console.log('  ' + r.map((cell, i) => (i === r.length - 1 ? cell : pad(cell, widths[i] + 2))).join(''));
  }
  console.log('');
  console.log('账号表：' + ACCOUNTS_PATH);
  console.log('（群备注 = 主人在群里认人的「负责什么」，还没填的显示 —）');
}

function cmdWhoami(accounts, flags) {
  let me;
  if (flags.as !== null && flags.as !== undefined) {
    me = findAccount(accounts, flags.as);
    if (!me) fail('找不到账号 "' + flags.as + '"。');
  } else {
    me = whoAmI(accounts);
    if (!me) {
      console.error('当前目录不是任何账号的工作区：' + process.cwd());
      console.error('在账号的工作区里运行，或用 --as <账号> 指定。');
      console.error('账号：' + accounts.filter((a) => a.kind !== 'owner').map((a) => a.id).join(' '));
      process.exit(1);
    }
  }
  console.log(me.nickname + '（' + me.id + '）' + (me.kind ? ' · ' + me.kind : ''));
  if (me.groupRemark) console.log('  群备注：' + me.groupRemark);
  console.log('  工作区：' + (me.workspace || '—'));
  if (me.kind === 'owner') console.log('  （主人是收件人，不是工作区账号）');
  if (me.kind === 'bridge') console.log('  （微信机器人：主人微信那一侧的中转会话，不是普通账号）');
  console.log('  当前目录：' + process.cwd());
}

// ── dm ─────────────────────────────────────────────────
function readDm(id) {
  const file = path.join(DM_DIR, id + '.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { file, msgs: [] }; }
  const msgs = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const m = JSON.parse(line); if (dmTextRecordFor(m, id, 'owner')) msgs.push(m); } catch { }
  }
  return { file, msgs };
}

function pairFile(aId, bId) {
  const key = [String(aId), String(bId)].sort().join('--');
  return path.join(PAIRS_DIR, key + '.jsonl');
}
function readPair(aId, bId) {
  const file = pairFile(aId, bId);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { file, msgs: [] }; }
  const msgs = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const m = JSON.parse(line); if (dmTextRecordFor(m, aId, bId)) msgs.push(m); } catch { }
  }
  return { file, msgs };
}

// 新消息的 seq 要同时高过：本对历史最大 seq，以及双方各自的已读游标（旧版游标可能被同名文件里的其他 pair 顶高；
// 这样升级后没先打开线程，新来的消息也会高于旧游标、能正常算未读）。
function nextDmSeq(aId, bId, msgs) {
  // 历史 seq 只认非负安全整数（坏值忽略/按 0 回退）；游标同理经 dmReadCursor 校验。
  let ownMax = 0;
  for (const x of (Array.isArray(msgs) ? msgs : [])) {
    const v = x && x.seq;
    if (isSafeDmSeq(v) && v > ownMax) ownMax = v;
  }
  const base = Math.max(ownMax, dmReadCursor(aId, bId), dmReadCursor(bId, aId));
  // +1 后必须仍是安全整数，才允许写入（避免 JSON 里出现 null/丢精度）；坏值明确提示，不写记录。
  if (!Number.isSafeInteger(base) || base >= Number.MAX_SAFE_INTEGER) {
    fail('私聊序号超出安全范围（本对历史最大 seq 或已读游标接近上限），消息没有写入。请人工检查 dm-reads.json / 对应私聊记录。');
  }
  return base + 1;
}

function showThread(account, limit) {
  const { file, msgs } = readDm(account.id);
  if (!msgs.length) {
    console.log(account.nickname + ' 和主人还没有私聊记录。');
    console.log('发一条：node "' + CLI + '" to-owner "..."');
    return;
  }
  const shown = msgs.slice(-limit);
  console.log('私聊 · ' + account.nickname + '（' + account.id + '） ↔ 主人 · 共 ' + msgs.length + ' 条' + (shown.length < msgs.length ? '，显示最近 ' + shown.length + ' 条' : ''));
  for (const m of shown) {
    const lines = String(m.text).split('\n');
    const dir = m.from === 'owner' ? ('主人 → ' + account.nickname) : (account.nickname + ' → 主人');
    console.log('  #' + m.seq + '  ' + localTime(m.at) + '  ' + dir + '：' + lines[0]);
    for (let i = 1; i < lines.length; i++) console.log('        ' + lines[i]);
    if (Array.isArray(m.images)) for (const img of m.images) console.log('        [图片] ' + img);
    if (Array.isArray(m.files)) for (const f of m.files) console.log('        [文件] ' + f);
  }
  console.log('  （记录：' + file + '）');
}

function showPair(accounts, aId, bId, limit) {
  const a = accounts.find((x) => x.id === aId);
  const b = accounts.find((x) => x.id === bId);
  const an = a ? a.nickname : aId;
  const bn = b ? b.nickname : bId;
  const { file, msgs } = readPair(aId, bId);
  if (!msgs.length) {
    console.log(an + ' 和 ' + bn + ' 还没有私聊记录。');
    console.log('发一条：node "' + CLI + '" dm-to ' + bn + ' "..."');
    return;
  }
  const shown = msgs.slice(-limit);
  console.log('私聊 · ' + an + ' ↔ ' + bn + ' · 共 ' + msgs.length + ' 条' + (shown.length < msgs.length ? '，显示最近 ' + shown.length + ' 条' : ''));
  for (const m of shown) {
    const lines = String(m.text).split('\n');
    const fromName = m.fromName || (m.from === aId ? an : m.from === bId ? bn : String(m.from));
    const toName = m.toName || (m.to === aId ? an : m.to === bId ? bn : String(m.to));
    console.log('  #' + m.seq + '  ' + localTime(m.at) + '  ' + fromName + ' → ' + toName + '：' + lines[0]);
    for (let i = 1; i < lines.length; i++) console.log('        ' + lines[i]);
  }
  console.log('  （记录：' + file + '）');
}

function showAllThreads(accounts) {
  const rows = [];
  for (const a of accounts) {
    if (a.kind === 'owner' || a.kind === 'bridge') continue;
    const { msgs } = readDm(a.id);
    if (msgs.length) rows.push({ a, msgs });
  }
  console.log('主人视角 · 所有私聊（' + rows.length + ' 个账号有记录）');
  if (!rows.length) { console.log('  （还没有任何私聊）'); return; }
  for (const { a, msgs } of rows) {
    const last = msgs[msgs.length - 1];
    const first = String(last.text).split('\n')[0];
    const dir = last.from === 'owner' ? ('主人→' + a.nickname) : (a.nickname + '→主人');
    console.log('  ' + pad(a.nickname + '（' + a.id + '）', 24) + ' ' + msgs.length + ' 条  最近 ' + localTime(last.at) + '  ' + dir + '：' + first);
  }
  console.log('看某个账号的全文：dm <账号> --as owner；看两个成员之间：dm <a> <b> --as owner');
}

function cmdDm(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  const q = pos[0];
  const q2 = pos[1];
  const bridgeNote = () => {
    console.log('微信机器人 没有本地私聊记录：它就是主人微信那一侧的中转会话。');
    console.log('它的回答由 dsh-im 直接发到主人微信；其他账号的私聊用 to-owner 交给它转达。');
  };
  if (caller.kind === 'owner') {
    if (!q) return showAllThreads(accounts);
    const a = findAccount(accounts, q);
    if (!a) fail('找不到账号 "' + q + '"。用 accounts 看账号列表。');
    if (q2) {
      const b = findAccount(accounts, q2);
      if (!b) fail('找不到账号 "' + q2 + '"。');
      if (a.id === b.id) fail('要两个不同的账号。');
      if ([a.kind, b.kind].some((k) => k === 'owner' || k === 'bridge')) fail('成员私聊只在普通账号之间：和主人的私聊用 dm <账号>，微信机器人没有私聊记录。');
      return showPair(accounts, a.id, b.id, flags.limit);
    }
    if (a.kind === 'owner') return showAllThreads(accounts);
    if (a.kind === 'bridge') { bridgeNote(); return; }
    return showThread(a, flags.limit);
  }
  if (caller.kind === 'bridge') { bridgeNote(); return; }
  if (!q) { showThread(caller, flags.limit); markDmRead(caller.id, 'owner'); return; }
  const target = findAccount(accounts, q);
  if (!target) fail('找不到账号 "' + q + '"。用 accounts 看账号列表。');
  if (q2) fail('dm 一次只看一个对象：dm <账号>（不带 = 与主人的私聊）');
  if (target.kind === 'owner' || target.id === caller.id) { showThread(caller, flags.limit); markDmRead(caller.id, 'owner'); return; }
  if (target.kind === 'bridge') { bridgeNote(); return; }
  showPair(accounts, caller.id, target.id, flags.limit);
  markDmRead(caller.id, target.id);
}

// ── 图片附件（to-owner --image）─────────────────────────
// 只存路径，不复制文件；真正发给主人时由微信机器人用 dsh_im_return_file 回传。
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
function resolveImages(paths, altBases) {
  const out = [];
  for (const raw of (paths || [])) {
    const s = String(raw ?? '').trim();
    if (!s) fail('--image 的路径是空的。');
    if (/[\r\n]/.test(s)) fail('图片路径里不能有换行：' + JSON.stringify(s));
    let abs = path.resolve(process.cwd(), s);
    if (!fs.existsSync(abs) && !path.isAbsolute(s)) {
      for (const b of (altBases || [])) { const c = path.resolve(b, s); if (fs.existsSync(c)) { abs = c; break; } }
    }
    let st; try { st = fs.statSync(abs); } catch { fail('找不到图片文件：' + abs); }
    if (!st.isFile()) fail('不是文件：' + abs);
    if (!IMAGE_EXTS.has(path.extname(abs).toLowerCase())) fail('只支持图片（png/jpg/jpeg/webp/gif/bmp）：' + abs);
    if (st.size <= 0) fail('图片是空文件：' + abs);
    if (st.size > 20 * 1024 * 1024) fail('图片太大（>20MB），微信那边发不出去：' + abs);
    out.push(abs);
  }
  return [...new Set(out)];
}

// 把主人发来的图片复制进目标账号的工作区（`.agentsfront\inbox-images\`），只存进目标工作区、按文件带路径投递。
function copyImagesToWorkspace(target, images) {
  if (!images.length) return [];
  const ws = target.workspace && String(target.workspace).trim();
  if (!ws) fail('目标账号没有配置工作区，图片没处放：' + target.id);
  let st; try { st = fs.statSync(ws); } catch { fail('目标账号的工作区不存在：' + ws); }
  if (!st.isDirectory()) fail('目标账号的工作区不是目录：' + ws);
  const dir = path.join(ws, '.agentsfront', 'inbox-images');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date(); const p2 = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  const rand = Math.random().toString(36).slice(2, 6);
  const out = [];
  try {
    images.forEach((src, i) => {
      let base = path.basename(src).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80) || ('image-' + (i + 1) + '.png');
      const dest = path.join(dir, 'owner-' + stamp + '-' + rand + '-' + String(i + 1).padStart(2, '0') + '-' + base);
      fs.copyFileSync(src, dest);
      out.push(dest);
    });
  } catch (e) { for (const p of out) { try { fs.unlinkSync(p); } catch { } } fail('复制图片到工作区失败：' + (e && e.message ? e.message : e)); }
  return out;
}

// ── 文件附件（owner-to --file）：复制到目标账号工作区的 .agentsfront\inbox-files\ ──
const MAX_FILE_ATTACH_BYTES = 100 * 1024 * 1024;
function resolveFiles(paths, altBases) {
  const out = [];
  for (const raw of (paths || [])) {
    const s = String(raw ?? '').trim();
    if (!s) fail('--file 的路径是空的。');
    if (/[\r\n]/.test(s)) fail('文件路径里不能有换行：' + JSON.stringify(s));
    let abs = path.resolve(process.cwd(), s);
    if (!fs.existsSync(abs) && !path.isAbsolute(s)) {
      for (const b of (altBases || [])) { const c = path.resolve(b, s); if (fs.existsSync(c)) { abs = c; break; } }
    }
    let st; try { st = fs.statSync(abs); } catch { fail('找不到文件：' + abs); }
    if (!st.isFile()) fail('不是普通文件：' + abs);
    if (st.size <= 0) fail('文件是空的：' + abs);
    if (st.size > MAX_FILE_ATTACH_BYTES) fail('文件太大（>100MB）：' + abs);
    out.push(abs);
  }
  return [...new Set(out)];
}
function copyFilesToWorkspace(target, files) {
  if (!files.length) return [];
  const ws = target.workspace && String(target.workspace).trim();
  if (!ws) fail('目标账号没有配置工作区，文件没处放：' + target.id);
  let st; try { st = fs.statSync(ws); } catch { fail('目标账号的工作区不存在：' + ws); }
  if (!st.isDirectory()) fail('目标账号的工作区不是目录：' + ws);
  const dir = path.join(ws, '.agentsfront', 'inbox-files');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date(); const p2 = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  const rand = Math.random().toString(36).slice(2, 6);
  const out = [];
  try {
    files.forEach((src, i) => {
      let base = path.basename(src).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
      base = Array.from(base).slice(0, 80).join('') || ('file-' + (i + 1));
      const dest = path.join(dir, 'owner-' + stamp + '-' + rand + '-' + String(i + 1).padStart(2, '0') + '-' + base);
      fs.copyFileSync(src, dest);
      out.push(dest);
    });
  } catch (e) { for (const p of out) { try { fs.unlinkSync(p); } catch { } } fail('复制文件到工作区失败：' + (e && e.message ? e.message : e)); }
  return out;
}

// ── to-owner ───────────────────────────────────────────
function checkBridgeRoom(bridge) {
  let rooms;
  try { rooms = JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8')); }
  catch (e) { fail('读不了群聊房间表：' + ROOMS_PATH + '\n  （dsh-collab 装了吗 / 跑过吗？）'); }
  const room = (rooms.rooms || []).find((r) => r.id === bridge.collabRoom);
  if (!room) fail('群聊房间表里没有房间 "' + bridge.collabRoom + '"：' + ROOMS_PATH + '\n  需要加一个房间，成员是会话 ' + bridge.wechatSessionId + '（alias ' + bridge.collabAlias + '）。');
  const member = (room.members || []).find((m) => m.kind === 'session' && m.sessionId === bridge.wechatSessionId);
  if (!member) fail('房间 "' + bridge.collabRoom + '" 里没有微信机器人会话 ' + bridge.wechatSessionId + '：' + ROOMS_PATH);
  const alias = member.alias || member.label;
  if (alias !== bridge.collabAlias) fail('房间 "' + bridge.collabRoom + '" 里微信机器人的 alias 是 "' + alias + '"，但 bridge.json 里是 "' + bridge.collabAlias + '"——两边要一致，@ 才叫得醒。');
}

async function cmdToOwner(accounts, bridge, flags, pos) {
  let text = pos.join(' ').trim();
  if (text === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
  }
  if (!text) fail('要说的话是空的。用法：node "' + CLI + '" to-owner "文本"');
  const sender = resolveCaller(accounts, flags);
  if (sender.kind === 'owner') fail('主人是收件人，不用 to-owner。');
  if (sender.kind === 'bridge') fail('微信机器人不用 to-owner：它的回答本身就会发到主人微信。\n换个身份：--as <账号>（例：--as aheng）');
  checkBridgeRoom(bridge);
  const images = resolveImages(flags.images);
  const at = new Date().toISOString();
  const { file: dmFile, msgs } = readDm(sender.id);
  const seq = nextDmSeq(sender.id, 'owner', msgs);
  const record = { seq, from: sender.id, fromName: sender.nickname, to: 'owner', text, at };
  if (images.length) record.images = images;
  const quietCfg = readQuietConfig();
  const held = inQuietWindow(quietCfg.config, new Date()) && !flags.urgent;
  const prefix = '【主人私聊 · ' + sender.nickname + '】';
  const inboxText = '@' + bridge.collabAlias + ' ' + prefix + text;
  const entry = {
    id: 'owner-dm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    room: bridge.collabRoom,
    text: inboxText,
    at,
  };
  if (flags.dryRun) {
    console.log('[dry-run] ' + sender.nickname + ' → 主人：');
    for (const line of text.split('\n')) console.log('  ' + line);
    for (const img of images) console.log('  [图片] ' + img);
    console.log('');
    console.log('  会记入私聊：' + dmFile + '（第 ' + seq + ' 条）');
    if (held) console.log('  ⏳ 静默时段（' + quietCfg.config.start + '–' + quietCfg.config.end + '）：会暂存到 ' + quietQueuePath() + '，' + quietCfg.config.end + ' 后合并补发（--urgent 立即发）');
    else {
      console.log('  会写收件箱：' + INBOX_PATH);
      console.log('    ' + JSON.stringify(entry));
    }
    if (quietCfg.error) console.error('  ⚠ ' + quietCfg.error);
    console.log('  （dry-run：什么都没写）');
    return;
  }
  if (held) {
    let queued;
    try { queued = queueQuietMessage({ from: sender.id, fromName: sender.nickname, text, images, at, seq }); }
    catch (e) { fail('静默时段暂存失败（没有写私聊记录，什么都没发）：' + (e && e.message ? e.message : e)); }
    fs.mkdirSync(DM_DIR, { recursive: true });
    fs.appendFileSync(dmFile, JSON.stringify({ ...record, held: true }) + '\n');
    console.log(sender.nickname + ' → 主人（静默时段，已暂存，' + quietCfg.config.end + ' 后合并补发）：');
    for (const line of text.split('\n')) console.log('  ' + line);
    for (const img of images) console.log('  [图片] ' + img);
    if (queued && queued.images && queued.images.length) console.log('  （已快照 ' + queued.images.length + ' 张到静默快照目录，补发前会校验大小/摘要）');
    console.log('');
    console.log('  私聊记录 → ' + dmFile + '（第 ' + seq + ' 条，held）');
    console.log('  ⏳ 现在在静默时段（' + quietCfg.config.start + '–' + quietCfg.config.end + '）：已暂存，窗口结束后合并补发；要立刻发就加 --urgent');
    if (quietCfg.error) console.error('  ⚠ ' + quietCfg.error);
    return;
  }
  fs.mkdirSync(DM_DIR, { recursive: true });
  fs.mkdirSync(COLLAB_DIR, { recursive: true });
  fs.appendFileSync(dmFile, JSON.stringify(record) + '\n');
  const before = collabLineCount();
  fs.appendFileSync(INBOX_PATH, JSON.stringify(entry) + '\n');
  console.log(sender.nickname + ' → 主人：');
  for (const line of text.split('\n')) console.log('  ' + line);
  for (const img of images) console.log('  [图片] ' + img);
  console.log('');
  console.log('  私聊记录 → ' + dmFile + '（第 ' + seq + ' 条）');
  console.log('  交给微信机器人 → ' + INBOX_PATH);
  console.log('    房间 ' + bridge.collabRoom + ' · 会话 ' + bridge.wechatSessionId);
  console.log('    @' + bridge.collabAlias + ' ' + prefix + '<正文>' + (images.length ? '（+ ' + images.length + ' 张图片附件）' : ''));
  console.log('');
  await finishDelivery(entry.id, before, '  ✔ 已从收件箱取走（dsh-collab 在跑）→ 投进微信机器人会话；她的回答会经 dsh-im 发到主人微信。');
  if (images.length) {
    let results;
    try { results = await sendWeixinImages(images); }
    catch (e) { fail('正文已投递，但图片没发出去：' + (e && e.message ? e.message : e)); }
    for (const r of results) {
      if (r.ok) console.log('  ✔ 图片已发给主人：' + r.path);
      else console.log('  ⚠ 图片没发出去：' + r.path + ' — ' + r.error + '（正文仍会照常转达）');
    }
  }
}

// ── owner-to（反向：主人 → 某个账号）──────────────────────
async function cmdOwnerTo(accounts, flags, pos) {
  const targetArg = pos[0];
  if (!targetArg) fail('用法：node "' + CLI + '" owner-to <账号> "文本" [--image <路径>]… [--file <路径>]…');
  let text = pos.slice(1).join(' ').trim();
  if (text === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
  }
  const caller = resolveCaller(accounts, flags);
  if (caller.kind !== 'bridge' && caller.kind !== 'owner') {
    fail('只有微信机器人（主人那一侧）能用 owner-to。\n你是 ' + caller.nickname + '；给主人发私聊用 to-owner "..."。');
  }
  const images = resolveImages(flags.images, [caller.workspace].filter(Boolean));
  const files = resolveFiles(flags.files, [caller.workspace].filter(Boolean));
  if (!text && images.length === 0 && files.length === 0) fail('要说的话是空的。用法：node "' + CLI + '" owner-to <账号> "文本" [--image <路径>]… [--file <路径>]…');
  const target = findAccount(accounts, targetArg);
  if (!target) fail('找不到账号 "' + targetArg + '"。用 accounts 看账号列表。');
  if (target.kind === 'owner') fail('主人是发件人，不是收件人。');
  if (target.kind === 'bridge') fail('微信机器人不用 owner-to：它就是主人这一侧。');
  const route = resolveDeliveryTarget(target);
  if (route.error) fail(route.error);
  const roomId = OWNER_TO_ROOM_PREFIX + target.id;
  const suffix = '（回主人：node "' + CLI + '" to-owner --as ' + target.id + ' "<你的回复>"。这是主人从微信发来的私聊，不是群聊——不要用 collab.mjs say；外面/下面那段群聊说明对这条不适用。）';
  const at = new Date().toISOString();
  const { file: dmFile, msgs } = readDm(target.id);
  const seq = nextDmSeq('owner', target.id, msgs);
  const buildInboxText = (paths, fpaths) => {
    let outText = '@' + target.nickname + ' 【主人私聊 · 主人】' + text;
    if (paths.length) outText += '\n【图片附件 · 主人发来（用读图工具查看）】\n' + paths.join('\n');
    if (fpaths && fpaths.length) outText += '\n【文件附件 · 主人发来（用文件/终端工具读取）】\n' + fpaths.join('\n');
    return outText + '\n\n' + suffix;
  };
  if (flags.dryRun) {
    const destDesc = target.workspace ? path.join(target.workspace, '.agentsfront', 'inbox-images') : '(目标账号没有工作区，真跑会失败)';
    const destDescFiles = target.workspace ? path.join(target.workspace, '.agentsfront', 'inbox-files') : '(目标账号没有工作区，真跑会失败)';
    const entryDry = {
      id: 'owner-to-' + target.id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      room: roomId,
      text: buildInboxText(images.map((p) => '<复制到 ' + destDesc + '\\…>'), files.map((p) => '<复制到 ' + destDescFiles + '\\…>')),
      at,
    };
    console.log('[dry-run] 主人 → ' + target.nickname + '（' + target.id + '）：');
    for (const line of text.split('\n')) console.log('  ' + line);
    for (const img of images) console.log('  [图片] ' + img);
    for (const f of files) console.log('  [文件] ' + f);
    console.log('');
    console.log('  投递方式：' + route.kind + ' → ' + route.desc);
    console.log('  房间：' + roomId + '（会写进 ' + ROOMS_PATH + '）');
    if (images.length) console.log('  图片会复制到：' + destDesc + '（' + images.length + ' 张）');
    if (files.length) console.log('  文件会复制到：' + destDescFiles + '（' + files.length + ' 个）');
    console.log('  会记入私聊：' + dmFile + '（第 ' + seq + ' 条）');
    console.log('  会写收件箱：' + INBOX_PATH);
    console.log('    ' + JSON.stringify(entryDry));
    console.log('  （dry-run：什么都没写）');
    return;
  }
  fs.mkdirSync(DM_DIR, { recursive: true });
  fs.mkdirSync(COLLAB_DIR, { recursive: true });
  try { ensureOwnerToRoom(target, route.member); } catch (e) { fail(e && e.message ? e.message : String(e)); }
  const copied = copyImagesToWorkspace(target, images);
  const copiedFiles = copyFilesToWorkspace(target, files);
  const record = { seq, from: 'owner', fromName: '主人', to: target.id, text, at };
  if (copied.length) record.images = copied;
  if (copiedFiles.length) record.files = copiedFiles;
  const entry = {
    id: 'owner-to-' + target.id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    room: roomId,
    text: buildInboxText(copied, copiedFiles),
    at,
    expected: { room: roomId, account: target.id, member: route.member },
  };
  fs.appendFileSync(dmFile, JSON.stringify(record) + '\n');
  const before = collabLineCount();
  fs.appendFileSync(INBOX_PATH, JSON.stringify(entry) + '\n');
  console.log('主人 → ' + target.nickname + '：');
  for (const line of text.split('\n')) console.log('  ' + line);
  if (copied.length) for (const img of copied) console.log('  [图片] ' + img);
  if (copiedFiles.length) for (const f of copiedFiles) console.log('  [文件] ' + f);
  console.log('');
  console.log('  私聊记录 → ' + dmFile + '（第 ' + seq + ' 条）');
  console.log('  投递方式 → ' + route.kind + ' · ' + route.desc);
  console.log('  交给 dsh-collab → ' + INBOX_PATH + '  · 房间 ' + roomId);
  console.log('');
  await finishDelivery(entry.id, before, '  ✔ 已从收件箱取走（dsh-collab 在跑）→ 投给 ' + target.nickname + '；它要用 to-owner 回主人。');
}

// ── dm-to（成员之间私聊）─────────────────────────────────
async function cmdDmTo(accounts, flags, pos) {
  const targetArg = pos[0];
  if (!targetArg) fail('用法：node "' + CLI + '" dm-to <账号> "文本"');
  let text = pos.slice(1).join(' ').trim();
  if (text === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
  }
  if (!text) fail('要说的话是空的。用法：node "' + CLI + '" dm-to <账号> "文本"');
  const sender = resolveCaller(accounts, flags);
  if (sender.kind === 'owner') fail('主人给账号发私聊用 owner-to <账号> "文本"。');
  if (sender.kind === 'bridge') fail('微信机器人不用 dm-to：它是主人那一侧的桥；给主人回话直接回答就会发到主人微信。');
  const target = findAccount(accounts, targetArg);
  if (!target) fail('找不到账号 "' + targetArg + '"。用 accounts 看账号列表。');
  if (target.kind === 'owner') fail('给主人发私聊用 to-owner "文本"。');
  if (target.kind === 'bridge') fail('微信机器人是主人那一侧的桥，不是可私聊的账号。');
  if (target.id === sender.id) fail('不能给自己发私聊。');
  const route = resolveDeliveryTarget(target);
  if (route.error) fail(route.error);
  const roomId = OWNER_TO_ROOM_PREFIX + target.id;
  const file = pairFile(sender.id, target.id);
  const { msgs } = readPair(sender.id, target.id);
  const seq = nextDmSeq(sender.id, target.id, msgs);
  const at = new Date().toISOString();
  const record = { seq, from: sender.id, fromName: sender.nickname, to: target.id, toName: target.nickname, text, at };
  const hint = '（这是 ' + sender.nickname + ' 发给你的私聊，不是主人、也不是群聊；外层「群聊 · 私聊」是 dsh-collab 的投递壳。回 ' + sender.nickname + '：node "' + CLI + '" dm-to ' + sender.nickname + ' --as ' + target.id + ' "<你的回复>"；不要用 collab.mjs say，那是群聊。）';
  const inboxText = '@' + target.nickname + ' 【成员私聊 · 来自 ' + sender.nickname + '】' + text + '\n\n' + hint;
  const entry = {
    id: 'dm-' + sender.id + '-' + target.id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    room: roomId,
    from: sender.nickname,
    text: inboxText,
    at,
    expected: { room: roomId, account: target.id, member: route.member },
  };
  if (flags.dryRun) {
    console.log('[dry-run] ' + sender.nickname + ' → ' + target.nickname + '：');
    for (const line of text.split('\n')) console.log('  ' + line);
    console.log('');
    console.log('  投递方式：' + route.kind + ' → ' + route.desc);
    console.log('  房间：' + roomId + '（会写进 ' + ROOMS_PATH + '）');
    console.log('  会记入私聊：' + file + '（第 ' + seq + ' 条）');
    console.log('  会写收件箱：' + INBOX_PATH);
    console.log('    ' + JSON.stringify(entry));
    console.log('  （dry-run：什么都没写）');
    return;
  }
  fs.mkdirSync(PAIRS_DIR, { recursive: true });
  fs.mkdirSync(COLLAB_DIR, { recursive: true });
  try { ensureOwnerToRoom(target, route.member); } catch (e) { fail(e && e.message ? e.message : String(e)); }
  fs.appendFileSync(file, JSON.stringify(record) + '\n');
  const before = collabLineCount();
  fs.appendFileSync(INBOX_PATH, JSON.stringify(entry) + '\n');
  console.log(sender.nickname + ' → ' + target.nickname + '：');
  for (const line of text.split('\n')) console.log('  ' + line);
  console.log('');
  console.log('  私聊记录 → ' + file + '（第 ' + seq + ' 条）');
  console.log('  投递方式 → ' + route.kind + ' · ' + route.desc);
  console.log('  交给 dsh-collab → ' + INBOX_PATH + '  · 房间 ' + roomId);
  console.log('');
  await finishDelivery(entry.id, before, '  ✔ 已从收件箱取走（dsh-collab 在跑）→ 投给 ' + target.nickname + '；它要用 dm-to 回 ' + sender.nickname + '。');
}

// ── moments（朋友圈；不打扰：不发通知、不写 inbox、不叫醒任何人）──────
function readJsonlFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const m = JSON.parse(line); if (m && typeof m === 'object') out.push(m); } catch { }
  }
  return out;
}
function writeJsonlLine(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}
function nextSeqOf(items) {
  return items.length ? Math.max(...items.map((x) => Number(x.seq) || 0)) + 1 : 1;
}
function loadMoments() {
  const posts = readJsonlFile(MOMENTS_POSTS);
  const interactions = readJsonlFile(MOMENTS_INTERACTIONS);
  const byPost = new Map();
  for (const x of interactions) {
    if (!byPost.has(x.postId)) byPost.set(x.postId, { likes: [], comments: [] });
    const b = byPost.get(x.postId);
    if (x.kind === 'like') b.likes.push(x);
    else if (x.kind === 'comment') b.comments.push(x);
  }
  return { posts, byPost };
}
function momentPostSeq(ref) {
  const s = String(ref ?? '').trim();
  const m = /^#?(?:m)?(\d+)$/i.exec(s);
  return m ? Number(m[1]) : NaN;
}
function findMomentPost(posts, ref) {
  if (ref === undefined || ref === null || String(ref).trim() === '') fail('缺帖子编号。用法：moments show <id>');
  const seq = momentPostSeq(ref);
  if (!Number.isFinite(seq)) fail('帖子编号不对：\"' + ref + '\"（例：3 或 m3）');
  const post = posts.find((p) => Number(p.seq) === seq);
  if (!post) fail('找不到朋友圈帖子 #' + seq + '。先 moments list 看看。');
  return post;
}
function formatMoment(post, bucket, accounts) {
  const nameOf = (id, fromName) => fromName || (accounts.find((a) => a.id === id) || {}).nickname || String(id);
  const lines = [];
  lines.push('#' + post.seq + '  ' + (post.authorName || nameOf(post.author)) + '  ' + localTime(post.at));
  for (const l of String(post.text).split('\n')) lines.push('    ' + l);
  const likes = (bucket && bucket.likes) || [];
  const comments = (bucket && bucket.comments) || [];
  if (likes.length || comments.length) {
    lines.push('    ' + (likes.length ? '♥ ' + likes.map((x) => nameOf(x.from, x.fromName)).join('、') : '♥ —') + '   💬 ' + comments.length);
    for (const c of comments) lines.push('      ' + nameOf(c.from, c.fromName) + '：' + String(c.text).replace(/\n/g, ' ⏎ '));
  }
  return lines;
}

// 红点（不叫醒）：每号记住看到第几条。不是自己发的、seq 比它大的就算新动态。
function loadMomentsReads() {
  try {
    const j = JSON.parse(fs.readFileSync(MOMENTS_READS, 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch { return {}; }
}
function saveMomentsReads(reads) {
  fs.mkdirSync(MOMENTS_DIR, { recursive: true });
  const tmp = MOMENTS_READS + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reads, null, 2) + '\n');
  fs.renameSync(tmp, MOMENTS_READS);
}
function markMomentsSeen(accountId, seq) {
  if (!accountId || !Number.isFinite(seq)) return;
  const reads = loadMomentsReads();
  if (!(Number(reads[accountId] || 0) >= seq)) {
    reads[accountId] = seq;
    saveMomentsReads(reads);
  }
}
function unreadMomentsCount(accountId) {
  const posts = readJsonlFile(MOMENTS_POSTS);
  if (!posts.length) return 0;
  const seen = Number(loadMomentsReads()[accountId] || 0);
  return posts.filter((p) => Number(p.seq) > seen && p.author !== accountId).length;
}

async function cmdMoments(accounts, flags, pos) {
  const sub = String(pos[0] || 'list').toLowerCase();
  if (sub === 'list' || sub === 'feed') {
    const who = resolveCaller(accounts, flags);
    const { posts, byPost } = loadMoments();
    if (!posts.length) {
      console.log('朋友圈还没有内容。');
      console.log('发一条：node \"' + CLI + '\" moments post \"...\"');
      return;
    }
    const sorted = posts.slice().sort((a, b) => Number(b.seq) - Number(a.seq)).slice(0, flags.limit);
    console.log('朋友圈 · 共 ' + posts.length + ' 条' + (sorted.length < posts.length ? '，显示最新 ' + sorted.length + ' 条' : '') + '（点赞/评论不通知任何人）');
    for (const p of sorted) {
      for (const line of formatMoment(p, byPost.get(p.id), accounts)) console.log(line);
      console.log('');
    }
    markMomentsSeen(who.id, Math.max(...posts.map((p) => Number(p.seq) || 0)));
    return;
  }
  if (sub === 'show') {
    resolveCaller(accounts, flags);
    const { posts, byPost } = loadMoments();
    const p = findMomentPost(posts, pos[1]);
    for (const line of formatMoment(p, byPost.get(p.id), accounts)) console.log(line);
    return;
  }
  if (sub === 'post') {
    let text = pos.slice(1).join(' ').trim();
    if (text === '-') {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
    }
    if (!text) fail('用法：node \"' + CLI + '\" moments post \"文本\"');
    const who = resolveCaller(accounts, flags);
    if (who.kind === 'bridge') fail('微信机器人不直接发朋友圈；以主人身份发用 --as owner。');
    const { posts } = loadMoments();
    const seq = nextSeqOf(posts);
    const at = new Date().toISOString();
    const post = { seq, id: 'm' + seq, author: who.id, authorName: who.nickname, text, at };
    if (flags.dryRun) {
      console.log('[dry-run] 会发朋友圈 #' + seq + '（' + who.nickname + '）：');
      for (const l of text.split('\n')) console.log('  ' + l);
      console.log('  （dry-run：什么都没写）');
      return;
    }
    writeJsonlLine(MOMENTS_POSTS, post);
    console.log('已发朋友圈 #' + seq + '（' + who.nickname + '）：');
    for (const l of text.split('\n')) console.log('  ' + l);
    console.log('  → ' + MOMENTS_POSTS);
    console.log('  （不通知任何人；别人自己 moments list 才看得到）');
    return;
  }
  if (sub === 'like' || sub === 'comment') {
    const ref = pos[1];
    if (!ref) fail('用法：node \"' + CLI + '\" moments ' + sub + ' <id>' + (sub === 'comment' ? ' \"文本\"' : ''));
    const who = resolveCaller(accounts, flags);
    if (who.kind === 'bridge') fail('微信机器人不直接点赞/评论；以主人身份用 --as owner。');
    const { posts } = loadMoments();
    const p = findMomentPost(posts, ref);
    if (sub === 'like') {
      const interactions = readJsonlFile(MOMENTS_INTERACTIONS);
      if (interactions.some((x) => x.postId === p.id && x.kind === 'like' && x.from === who.id)) {
        console.log(who.nickname + ' 已经赞过 #' + p.seq + ' 了。');
        return;
      }
      if (flags.dryRun) { console.log('[dry-run] ' + who.nickname + ' 会赞 #' + p.seq + '（作者 ' + (p.authorName || p.author) + '）'); return; }
      const it = { seq: nextSeqOf(interactions), postId: p.id, kind: 'like', from: who.id, fromName: who.nickname, at: new Date().toISOString() };
      writeJsonlLine(MOMENTS_INTERACTIONS, it);
      console.log('♥ ' + who.nickname + ' 赞了 #' + p.seq + '（不通知作者）');
      return;
    }
    let text = pos.slice(2).join(' ').trim();
    if (text === '-') {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
    }
    if (!text) fail('用法：node \"' + CLI + '\" moments comment <id> \"文本\"');
    if (flags.dryRun) { console.log('[dry-run] ' + who.nickname + ' 会评论 #' + p.seq + '：' + text); return; }
    const interactions = readJsonlFile(MOMENTS_INTERACTIONS);
    const it = { seq: nextSeqOf(interactions), postId: p.id, kind: 'comment', from: who.id, fromName: who.nickname, text, at: new Date().toISOString() };
    writeJsonlLine(MOMENTS_INTERACTIONS, it);
    console.log('💬 ' + who.nickname + ' 评论了 #' + p.seq + '：' + text);
    console.log('  （不通知作者）');
    return;
  }
  fail('不认识的 moments 子命令：\"' + sub + '\"。用：list | post | show | like | comment');
}

// ── quiet（静默时段） ───────────────────────────────────
async function cmdQuiet(flags, pos) {
  const sub = String(pos[0] || 'status').toLowerCase();
  // 白龙三审：dry-run 不能有写副作用；这些子命令会写配置/文件，直接明确拒绝。
  if (flags.dryRun && (sub === 'on' || sub === 'off' || sub === 'set' || sub === 'pin' || sub === 'ack' || sub === 'unblock')) fail('quiet ' + sub + ' 会写配置/文件，不支持 --dry-run；去掉 --dry-run 再执行（flush --dry-run 才是只读预览）。');
  if (sub === 'status' || sub === 'ls' || sub === 'show') {
    const { config, error } = readQuietConfig();
    const active = inQuietWindow(config, new Date());
    const q = readQuietQueue();
    const st = quietFlushState();
    const info = { enabled: config.enabled !== false, start: config.start, end: config.end, active, queueCount: q.items.length, processingCount: st.processing, progress: st.progress, quotaWait: st.progress ? (st.progress.quotaWait || null) : null, quotaAnomaly: st.progress ? (st.progress.quotaAnomaly || null) : null, quotaRetry: st.progress ? (st.progress.quotaRetry || null) : null, progressError: st.progressError, lockHeld: st.lockHeld, queueError: q.error, configPath: quietConfigPath(), queuePath: quietQueuePath() };
    if (flags.json) { console.log(JSON.stringify(info, null, 2)); return; }
    console.log('静默时段：' + (info.enabled ? '开启（' + info.start + '–' + info.end + '）' : '关闭') + (info.enabled ? (active ? ' · 当前在静默中' : ' · 当前不在静默中') : ''));
    console.log('  待补发队列：' + info.queueCount + ' 条' + (info.processingCount ? ' · 处理中 ' + info.processingCount + ' 条' : '') + (q.error ? '（' + q.error + '）' : ''));
    if (info.progress) console.log('  补发进度：文字块已发 ' + info.progress.textDone + (info.progress.chunks !== undefined ? '/' + info.progress.chunks : '') + ' · 图片已处理 ' + info.progress.imagesDone + ' 张' + (info.progress.pending ? ' · ⏳ 待确认结果未知：' + JSON.stringify(info.progress.pending) : '') + (info.lockHeld ? ' · 有补发锁' : ''));
    if (info.quotaAnomaly) console.log('  ⚠ 额度异常待复核（新来信仍被微信 -2 拒绝）：' + JSON.stringify(info.quotaAnomaly) + ' · 复核后用 quiet unblock 清除等待状态');
    else if (info.quotaWait) console.log('  ⏸ 疑似回复额度耗尽，等新来信：' + JSON.stringify(info.quotaWait) + ' · 同一来信暂停发送（批次/快照保留）；来信序号变化后自动续');
    if (info.progressError) console.log('  ⚠ 进度文件：' + info.progressError);
    if (error) console.log('  ⚠ ' + error);
    console.log('  配置：' + info.configPath);
    console.log('  切换：quiet on | quiet off | quiet set <开始 HH:MM> <结束 HH:MM> | quiet flush');
    console.log('  额度等待/异常：quiet ack 后仍见 quota，复核用 quiet unblock 清除等待状态');
    return;
  }
  if (sub === 'on' || sub === 'off') {
    const { config } = readQuietConfig();
    const next = writeQuietConfig({ ...config, enabled: sub === 'on' });
    console.log('✔ 静默时段已' + (sub === 'on' ? '开启' : '关闭') + (sub === 'on' ? '（' + next.start + '–' + next.end + '）' : '（之后的 to-owner 都立即发）'));
    if (sub === 'on' && inQuietWindow(next, new Date())) console.log('  （现在就在静默时段内：之后的 to-owner 会先暂存）');
    return;
  }
  if (sub === 'set') {
    const s = parseHM(pos[1]), e = parseHM(pos[2]);
    if (!pos[1] || !pos[2] || s === null || e === null) fail('用法：quiet set <开始 HH:MM> <结束 HH:MM>（例：quiet set 23:00 08:00）');
    if (s === e) fail('开始和结束不能相同（相同的窗口视为不静默）。');
    const next = writeQuietConfig({ enabled: true, start: fmtHM(s), end: fmtHM(e) });
    console.log('✔ 静默时段设为 ' + next.start + '–' + next.end + '（跨午夜会自动处理）' + (inQuietWindow(next, new Date()) ? '；当前在静默中' : '；当前不在静默中'));
    return;
  }
  if (sub === 'flush') {
    if (flags.dryRun) {
      const { config } = readQuietConfig(); const q = readQuietQueue();
      console.log('[dry-run] 静默时段 ' + (config.enabled !== false ? config.start + '–' + config.end : '（已关闭）') + '；队列 ' + q.items.length + ' 条；' + (inQuietWindow(config, new Date()) ? '现在还在静默中（不会补发）' : '现在可合并补发'));
      return;
    }
    const res = await flushQuietQueue({ force: !!flags.force });
    if (res.error) fail(res.error);
    if (res.reason === 'still-quiet') { console.log('现在还在静默时段内，不补发；要强制补发加 --force。'); return; }
    if (!res.flushed) { if (res.reason === 'busy') { console.log('静默补发锁被占用（另一个补发正在跑），稍后再试。'); return; } console.log('静默队列是空的，没有要补发的。'); return; }
    console.log('✔ 已合并补发 ' + res.count + ' 条：');
    for (const line of String(res.digest || '').split('\n')) console.log('  ' + line);
    if (res.failures && res.failures.length) { console.error('⚠ 部分图片没发出去：'); for (const ff of res.failures) console.error('  ' + ff); }
    if (res.warnings && res.warnings.length) { console.error('⚠ 提示：'); for (const ww of res.warnings) console.error('  ' + ww); }
    return;
  }
  if (sub === 'pin') {
    try {
      const r = await pinWeixinTarget();
      const mask = String(r.pin.ownerUserId || '').slice(0, 6) + '…';
      console.log((r.already ? '固定发送目标已绑定：' : '✔ 已显式绑定固定发送目标：') + r.pin.botId + ' → ' + mask);
      console.log('  文件：' + weixinTargetPinPath());
    } catch (e) { fail('绑定固定发送目标失败：' + (e && e.message ? e.message : e)); }
    return;
  }
  if (sub === 'unblock') {
    try {
      const r = clearQuietQuotaState();
      console.log('✔ 已清除额度等待/异常状态（quotaWait=' + JSON.stringify(r.cleared.quotaWait) + '，quotaAnomaly=' + JSON.stringify(r.cleared.quotaAnomaly) + '，quotaRetry=' + JSON.stringify(r.cleared.quotaRetry) + '，staleWaitDropped=' + !!r.cleared.staleWaitDropped + '）；下次 quiet flush 或闹钟 tick 会从当前进度继续。');
    } catch (e) { fail('unblock 失败：' + (e && e.message ? e.message : e)); }
    return;
  }
  if (sub === 'ack') {
    const decision = String(pos[1] || '').toLowerCase();
    if (decision !== 'sent' && decision !== 'retry') fail('用法：quiet ack sent|retry（sent=当作已发送跳过；retry=不跳过、下次重发）');
    try {
      const r = ackQuietPending(decision);
      console.log('✔ 已确认待定发送 ' + JSON.stringify(r.pending) + ' → ' + decision + '（textDone=' + r.textDone + '）');
      console.log('  下次 quiet flush 或闹钟 tick 会继续。');
    } catch (e) { fail('ack 失败：' + (e && e.message ? e.message : e)); }
    return;
  }
  fail('不认识的 quiet 子命令："' + sub + '"。用：status | on | off | set <开始> <结束> | flush | pin | ack sent|retry | unblock');
}

// ── main ───────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  const rawCmd = argv.shift();
  const { flags, pos } = parseArgs(argv);
  const cmd = rawCmd || 'help';
  if (flags.help || cmd === 'help' || cmd === '--help' || cmd === '-h' || cmd === '?') { printHelp(); return; }
  if (cmd === 'accounts') cmdAccounts(loadAccounts());
  else if (cmd === 'whoami') cmdWhoami(loadAccounts(), flags);
  else if (cmd === 'dm') cmdDm(loadAccounts(), flags, pos);
  else if (cmd === 'to-owner') await cmdToOwner(loadAccounts(), loadBridge(), flags, pos);
  else if (cmd === 'owner-to') await cmdOwnerTo(loadAccounts(), flags, pos);
  else if (cmd === 'dm-to') await cmdDmTo(loadAccounts(), flags, pos);
  else if (cmd === 'moments') await cmdMoments(loadAccounts(), flags, pos);
  else if (cmd === 'quiet') await cmdQuiet(flags, pos);
  else fail('不认识的命令：' + cmd + '\n用 help 看有哪些命令。');
  // 未读红点（不叫醒）：私聊 + 朋友圈。只在本人跑 CLI 时顺带提示；不写 inbox、不发消息
  if (cmd !== 'moments') {
    try {
      const accounts = loadAccounts();
      const who = (flags.as !== null && flags.as !== undefined) ? findAccount(accounts, flags.as) : whoAmI(accounts);
      if (who && who.kind !== 'bridge') {
        const bits = [];
        const n = unreadMomentsCount(who.id);
        if (n > 0) bits.push('朋友圈 ' + n + ' 条新动态（moments list）');
        const dms = dmUnreadList(accounts, who.id);
        if (dms.length) bits.push('私聊 ' + dms.map((x) => x.name + ' ×' + x.count).join('、') + '（dm 对象）');
        if (bits.length) console.log('\n• 未读：' + bits.join('；'));
      }
    } catch { }
  }
}
main().catch((e) => fail(e && e.stack ? e.stack : String(e)));

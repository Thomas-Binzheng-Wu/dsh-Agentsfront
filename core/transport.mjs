// core/transport.mjs —— 怎么“叫醒”一个账号：dsh 会话 / codex 线程；走 dsh-collab 的 inbox。
// 微信 app 只是第一个用它的人；以后新 app 要叫人，也走这里。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { normPath } from './accounts.mjs';
import { acquireLock, releaseLock } from './lock.mjs';
import { DATA_ROOT } from './paths.mjs';

// 2026-12-28（白龙审查 P2-8）：数据根被临时替换（AGENTS_FRONT_DATA）时，collab 队列也默认跟着数据根走，
// 避免单改数据根的测试误投真实 inbox；要真的投共享 collab 时显式设 AGENTS_FRONT_COLLAB_DIR。
export const COLLAB_DIR = process.env.AGENTS_FRONT_COLLAB_DIR
  ? path.resolve(process.env.AGENTS_FRONT_COLLAB_DIR)
  : (process.env.AGENTS_FRONT_DATA ? path.join(DATA_ROOT, 'collab') : path.join(os.homedir(), '.dsh', 'collab'));
export const INBOX_PATH = path.join(COLLAB_DIR, 'inbox.jsonl');
export const ROOMS_PATH = path.join(COLLAB_DIR, 'rooms.json');
export const MESSAGES_PATH = path.join(COLLAB_DIR, 'messages.jsonl');
export const OWNER_TO_ROOM_PREFIX = 'owner-to-';
const RECEIPTS_PATH = path.join(COLLAB_DIR, 'inbox-receipts.jsonl');

const DSH_HOME = path.join(os.homedir(), '.dsh');
const WORKSPACE_STORAGE = path.join(DSH_HOME, 'storages', 'workspace.json');
const PROJ_CACHE_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions');
const SESSIONS_DIR = path.join(DSH_HOME, 'sessions');

// 工作区 → 它的 sessionIds（读 ~/.dsh/storages/workspace.json）
export function workspaceSessionIds(workspacePath) {
  let st;
  try { st = JSON.parse(fs.readFileSync(WORKSPACE_STORAGE, 'utf8')); } catch { return null; }
  const tables = (st && st.tables) || {};
  const envs = tables.environments || {};
  const want = normPath(workspacePath);
  for (const ws of Object.values(tables.workspaces || {})) {
    const env = envs[ws.defaultEnvironmentId];
    const p = env && env.resources && env.resources[0] && env.resources[0].path;
    if (p && normPath(p) === want) return Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [];
  }
  return null;
}

// 会话最近活跃时间 = 投影缓存 / 转录文件 mtime 的较大者
export function sessionActivity(sessionId) {
  let t = 0;
  try { t = Math.max(t, fs.statSync(path.join(PROJ_CACHE_DIR, sessionId + '.json')).mtimeMs); } catch { }
  try {
    for (const d of fs.readdirSync(SESSIONS_DIR)) {
      const f = path.join(SESSIONS_DIR, d, sessionId, 'session.v4.jsonl.zstd');
      try { t = Math.max(t, fs.statSync(f).mtimeMs); } catch { }
    }
  } catch { }
  return t;
}

// 「一个工作区一个号」：优先投 accounts.json 里锁定的主会话 sessionId；
// 没锁时才回退到「这个工作区里最近活跃的会话」。
export function resolveAccountSession(account) {
  if (account.sessionId) {
    const pinned = String(account.sessionId);
    const ids = account.workspace ? workspaceSessionIds(account.workspace) : null;
    if (ids && !ids.includes(pinned)) {
      return { error: account.nickname + ' 锁定的主会话 ' + pinned + ' 不在工作区 ' + account.workspace + ' 的会话表里（改 accounts.json 的 sessionId，或换主会话）。' };
    }
    return { sessionId: pinned, at: 0, pinned: true };
  }
  if (!account.workspace) return { error: account.nickname + ' 没有配工作区（accounts.json 里 workspace 为空），送不到。' };
  const ids = workspaceSessionIds(account.workspace);
  if (ids === null) return { error: 'workspace.json 里找不到工作区 ' + account.workspace + '（' + WORKSPACE_STORAGE + '）。' };
  const list = ids.map((sid) => ({ sid, at: sessionActivity(sid) })).filter((x) => x.at > 0);
  if (!list.length) return { error: account.nickname + ' 的工作区（' + account.workspace + '）里没找到会话。' };
  list.sort((a, b) => b.at - a.at);
  return { sessionId: list[0].sid, at: list[0].at };
}

// transport：账号怎么被叫醒。dsh = DSH 会话（工作区里最近活跃的）；codex = Codex 线程；qwen = Qwen Code CLI 桥（均为 dsh-collab 里的桥）
export function accountTransport(account) {
  const t = account && account.transport;
  if (t && t.kind) return t;
  if (account && account.workspace) return { kind: 'dsh' };
  return null;
}

export function readCodexConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(COLLAB_DIR, 'codex.json'), 'utf8')); } catch { return null; }
}

export function readQwenConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(COLLAB_DIR, 'qwen.json'), 'utf8')); } catch { return null; }
}
function openCodeRouteId(t) {
  return createHash('sha256').update(JSON.stringify([t.accountId, t.workspace, t.model, t.exe, t.agentsFrontCli, t.node, t.mode ?? 'shared', t.sessionId ?? null])).digest('hex')
}

export function readAntigravityConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(COLLAB_DIR, 'antigravity.json'), 'utf8')); } catch { return null; }
}

// 解析投递目标；返回 { kind, member, desc } 或 { error }
export function resolveDeliveryTarget(account) {
  const t = accountTransport(account);
  if (!t) return { error: account.nickname + ' 还没有配置投递方式（accounts.json 里没有 transport，也没有 workspace），送不到。' };
  if (t.kind === 'dsh') {
    const r = resolveAccountSession(account);
    if (r.error) return { error: r.error };
    return {
      kind: 'dsh',
      member: { kind: 'session', sessionId: r.sessionId, label: account.nickname, cwd: account.workspace, alias: account.nickname },
      desc: r.pinned ? ('DSH 主会话 ' + r.sessionId + '（accounts.json 锁定）') : ('DSH 会话 ' + r.sessionId + '（' + account.workspace + ' 里最近活跃的会话）'),
    };
  }
  if (t.kind === 'codex') {
    const target = t.target || 'primary';
    const cfg = readCodexConfig();
    if (!cfg) return { error: '读不了 Codex 桥的配置：' + path.join(COLLAB_DIR, 'codex.json') };
    if (cfg.enabled === false) return { error: 'dsh-collab 的 Codex 桥没开（codex.json enabled=false），' + account.nickname + ' 收不到。' };
    const ct = cfg.targets && cfg.targets[target];
    if (!ct || !ct.threadId) return { error: 'codex.json 里没有 target "' + target + '" 的 threadId，' + account.nickname + ' 收不到。' };
    if (t.thread && String(t.thread).toLowerCase() !== String(ct.threadId).toLowerCase()) {
      return { error: account.nickname + ' 在 accounts.json 里写的线程是 ' + t.thread + '，但 codex.json 的 ' + target + ' 是 ' + ct.threadId + '——两边要一致。' };
    }
    return {
      kind: 'codex',
      member: { kind: 'codex', alias: account.nickname, label: account.nickname, target, threadId: String(ct.threadId) },
      desc: 'Codex 线程 ' + ct.threadId + '（codex.json target ' + target + '）',
    };
  }
  if (t.kind === 'qwen') {
    const target = t.target || 'primary';
    const cfg = readQwenConfig();
    if (!cfg) return { error: '读不了 Qwen 桥的配置：' + path.join(COLLAB_DIR, 'qwen.json') };
    if (cfg.enabled !== true) return { error: 'dsh-collab 的 Qwen 桥没开（qwen.json 的 enabled 不是 true），' + account.nickname + ' 收不到。' };
    const qt = cfg.targets && cfg.targets[target];
    if (!qt) return { error: 'qwen.json 里没有 target "' + target + '" 的配置，' + account.nickname + ' 收不到。' };
    return {
      kind: 'qwen',
      member: { kind: 'qwen', alias: account.nickname, label: account.nickname, target, sessionId: (typeof qt.sessionId === 'string' && qt.sessionId.trim()) ? qt.sessionId.trim() : null },
      desc: 'Qwen Code 会话（qwen.json target ' + target + ' · ' + (qt.model || '默认模型') + '）',
    };
  }
  if (t.kind === 'opencode') {
    const target = t.target || 'primary';
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(path.join(COLLAB_DIR, 'opencode-bridge.json'), 'utf8')); }
    catch { return { error: '无法读取 opencode-bridge.json' }; }
    if (cfg?.enabled !== true) return { error: 'OpenCode 桥未启用' };
    const ot = Object.hasOwn(cfg.targets || {}, target) && cfg.targets[target];
    const mode = ot?.mode ?? 'shared';
    const pinned = ot && Object.hasOwn(ot, 'sessionId');
    if (!['shared','standalone'].includes(mode) || (pinned && (mode !== 'shared' || typeof ot.sessionId !== 'string'
        || !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(ot.sessionId)
        || Object.values(cfg.targets).filter(v => v?.sessionId === ot.sessionId).length !== 1))) {
      return { error: 'OpenCode 模式或会话绑定无效，请检查 ID 及重复绑定' };
    }
    const paths = [ot?.workspace, ot?.agentsFrontCli];
    if (mode === 'standalone') paths.push(ot?.exe);
    if (!ot || ot.accountId !== account.id || !paths.every(v => typeof v === 'string' && path.isAbsolute(v))
        || typeof ot.model !== 'string' || !/^[\w.-]+\/[^\s\0]+$/.test(ot.model)) {
      return { error: 'OpenCode 目标缺失、账号不匹配或配置不完整' };
    }
    // sessionId 在 expected 中固定路由指纹。真正的 ses_... 由接收端按发送人和房间分开保存。
    return {
      kind: 'opencode',
      member: { kind: 'opencode', alias: account.nickname, label: account.nickname, target, sessionId: openCodeRouteId(ot) },
      desc: 'OpenCode ' + mode + '（' + target + (pinned ? ' · 主人私聊跟随桌面会话' : ' · ' + ot.model) + '）',
    };
  }
  if (t.kind === 'antigravity') {
    const target = t.target || 'primary';
    const cfg = readAntigravityConfig();
    if (!cfg) return { error: '读不了 Antigravity 桥的配置：' + path.join(COLLAB_DIR, 'antigravity.json') };
    if (cfg.enabled !== true) return { error: 'dsh-collab 的 Antigravity 桥没开（antigravity.json 的 enabled 不是 true），' + account.nickname + ' 收不到。' };
    const gt = cfg.targets && cfg.targets[target];
    if (!gt) return { error: 'antigravity.json 里没有 target "' + target + '" 的配置，' + account.nickname + ' 收不到。' };
    return {
      kind: 'antigravity',
      member: { kind: 'antigravity', alias: account.nickname, label: account.nickname, target, sessionId: (typeof gt.sessionId === 'string' && gt.sessionId.trim()) ? gt.sessionId.trim() : null },
      desc: 'Antigravity CLI 会话（antigravity.json target ' + target + ' · ' + (gt.model || '默认模型') + '）',
    };
  }
  return { error: '不认识的 transport："' + t.kind + '"（目前支持 dsh / codex / qwen / antigravity / opencode）。' };
}

// 每个账号一个只有它自己的 dsh-collab 房间（room id = owner-to-<id>，名字「私聊」；
// 名字沿用历史，别的 app 也复用同一投递房间）。每次发送时把成员更新成当前投递目标。
// 2026-12-28（白龙审查 P2-7）：改成抛错（不再 process.exit，调用方/常驻闹钟能捕捉并继续），
// 写入前比对原文件是否被别的写方改过（乐观并发）；格式不对直接拒绝，不拿空数组覆盖。
export function ensureOwnerToRoom(account, member) {
  const roomId = OWNER_TO_ROOM_PREFIX + account.id;
  // 2026-12-28 第二轮复核：所有（本项目）房间写入共用 rooms.lock 队列锁，比对-替换窗口不再裸奔。
  const token = acquireLock(path.join(COLLAB_DIR, 'rooms.lock'), 5000);
  if (!token) throw new Error('群聊房间表被占用（rooms.lock 5 秒没拿到）；稍后再试。');
  try {
    return ensureOwnerToRoomLocked(account, member, roomId);
  } finally { releaseLock(path.join(COLLAB_DIR, 'rooms.lock'), token); }
}

function ensureOwnerToRoomLocked(account, member, roomId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let raw, rooms;
    try {
      raw = fs.readFileSync(ROOMS_PATH, 'utf8');
      rooms = JSON.parse(raw);
    } catch (e) {
      throw new Error('读不了群聊房间表：' + ROOMS_PATH + '（' + (e && e.message ? e.message : e) + '）');
    }
    if (!rooms || typeof rooms !== 'object' || !Array.isArray(rooms.rooms)) {
      throw new Error('群聊房间表格式不对（rooms 不是数组）：' + ROOMS_PATH);
    }
    let room = rooms.rooms.find((r) => r && r.id === roomId);
    if (!room) {
      room = { id: roomId, name: '私聊', members: [member] };
      rooms.rooms.push(room);
    } else {
      if (typeof room !== 'object') throw new Error('群聊房间表格式不对（房间条目不是对象）：' + ROOMS_PATH);
      room.name = '私聊';
      room.members = [member];
    }
    const tmp = ROOMS_PATH + '.transport-' + process.pid + '-' + attempt + '-' + Math.random().toString(36).slice(2, 6);
    try {
      fs.writeFileSync(tmp, JSON.stringify(rooms, null, 2));
      let nowRaw = null;
      try { nowRaw = fs.readFileSync(ROOMS_PATH, 'utf8'); } catch { nowRaw = null; }
      if (nowRaw !== raw) { try { fs.unlinkSync(tmp); } catch { } continue; }
      fs.renameSync(tmp, ROOMS_PATH);
      return { roomId };
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { }
      throw new Error('写不了群聊房间表：' + ROOMS_PATH + '（' + (e && e.message ? e.message : e) + '）');
    }
  }
  throw new Error('群聊房间表并发更新冲突（重试 5 次失败）；稍后再试。');
}

export function inboxHas(id) {
  try { return fs.readFileSync(INBOX_PATH, 'utf8').includes(id); } catch { return false; }
}
export async function waitDrained(id, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!inboxHas(id)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return !inboxHas(id);
}
export function collabLineCount() {
  try { return fs.readFileSync(MESSAGES_PATH, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
}
export function newDispatchFailures(since) {
  try {
    const lines = fs.readFileSync(MESSAGES_PATH, 'utf8').split('\n').filter(Boolean).slice(since);
    const out = [];
    for (const l of lines) {
      try { const m = JSON.parse(l); if (m && m.from === '系统' && String(m.text || '').startsWith('没送到')) out.push(String(m.text)); } catch { }
    }
    return out;
  } catch { return []; }
}
function lastReceiptFor(entryId) {
  if (!entryId) return null;
  try {
    let last = null;
    for (const l of fs.readFileSync(RECEIPTS_PATH, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { const r = JSON.parse(l); if (r && String(r.id) === String(entryId)) last = r; } catch { }
    }
    return last;
  } catch { return null; }
}
// 回执只属于当前 entryId：不引用 messages.jsonl 里的全局「没送到」。
// 明确失败只认 dispatch-failed；held / unknown / 其他未知失败分开，避免把并发条目的失败算到本条。
export function classifyReceipt(receipt) {
  if (!receipt) return 'none';
  if (receipt.ok === true) return 'success';
  if (receipt.held === true || receipt.reason === 'held') return 'held';
  if (receipt.unknown === true || receipt.reason === 'unknown'
    || receipt.status === '状态未知' || String(receipt.error || '').includes('状态未知')) return 'unknown';
  if (receipt.reason === 'dispatch-failed') return 'failed';
  return 'unknown';
}
function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s*[\r\n]+\s*/g, ' ').trim();
}
async function waitForReceipt(entryId, timeoutMs, pollMs) {
  const t0 = Date.now();
  for (;;) {
    const receipt = lastReceiptFor(entryId);
    if (receipt) return receipt;
    const left = timeoutMs - (Date.now() - t0);
    if (left <= 0) return null;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, left)));
  }
}
export async function finishDelivery(entryId, takenLine, { waitMs = 1200, pollMs = 50 } = {}) {
  const drained = await waitDrained(entryId, 4500);
  if (!drained) {
    console.log('  ⚠ 4.5 秒内没被取走：dsh-collab 插件可能没在跑，或没装。消息还在 inbox.jsonl 里，插件起来后 10 分钟内会补投。');
    return { drained: false, status: 'not-taken', receipt: null, held: false };
  }
  console.log(takenLine || '  ✔ 已从收件箱取走（dsh-collab 在跑）；等待本条目回执…');
  const receipt = await waitForReceipt(entryId, waitMs, pollMs);
  const status = classifyReceipt(receipt);
  if (status === 'success') {
    const count = Number.isFinite(Number(receipt.recipients)) ? Number(receipt.recipients) : null;
    const detail = Array.isArray(receipt.detail) ? receipt.detail.map(oneLine).filter(Boolean) : [];
    let extra = '';
    if (count !== null || detail.length) {
      extra = '（' + [
        count !== null ? '收件目标 ' + count + ' 个' : '',
        detail.length ? detail.join('、') : '',
      ].filter(Boolean).join('：') + '）';
    }
    console.log('  ✔ 已送达投递端：本条目回执成功' + extra + '。');
  } else if (status === 'held') {
    console.log('  ⏸ 已暂存：收件人处于工作中，本条目已暂存（不叫醒），回到空闲后只把最早 1 条送进对话。');
  } else if (status === 'failed') {
    console.log('  ⚠ 本条目明确未投递：' + (oneLine(receipt.error) || '投递端返回 dispatch-failed（没有错误详情）'));
  } else if (status === 'unknown') {
    console.log('  … 本条目暂无结果：投递端回执状态未知。');
  } else {
    console.log('  … 本条目暂无结果：等待 ' + (Number(waitMs) / 1000).toFixed(1) + ' 秒仍未收到本条目的回执；已从收件箱取走不等于已送达。');
  }
  return { drained: true, status, receipt, held: status === 'held' };
}

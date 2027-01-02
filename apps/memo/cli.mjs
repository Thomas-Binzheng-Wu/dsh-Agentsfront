#!/usr/bin/env node
// apps/memo/cli.mjs —— 备忘录 + 闹钟（Agents 前端的第二个 app）。
// 2026-12-28（白龙审查 P1/P2/P3 后加固）：稳定投递 ID、回执对账、严格读取/备份、所有者锁、
// clock 实例锁/心跳、tick 按调用者过滤、干跑无副作用、memo retry。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AGENT_CLI, FRONT_ROOT } from '../../core/paths.mjs';
import { loadAccounts, findAccount, whoAmI, fail } from '../../core/accounts.mjs';
import { INBOX_PATH } from '../../core/transport.mjs';
import {
  MEMO_DIR, NOTES_PATH, CLOCK_PID_PATH, CLOCK_LOG_PATH, CLOCK_LOCK_DIR, START_LOCK,
  readNotes, writeNotes, withNotes, nowIso, localTime, parseAt, parseIn, humanSpan,
  accountName, pidAlive, readClockPid, clockHealth, acquireLock, releaseLock, clearLockOwnedBy,
  readReceipts, inboxHasId, inboxHasDelivery, findQueuedEntry, findHeldDelivery, newDeliveryId, MAX_ADD_MS, RETRY_WINDOW_MS,
} from './lib.mjs';
import { settleDue } from './settle.mjs';
import { tickSchedules } from '../schedule/lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 系统工具的绝对路径（不靠 PATH 解析；防被同名程序劫持）
function systemBin(...parts) {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, ...parts);
}
function powershellExe() { return systemBin('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'); }
function regExe() { return systemBin('System32', 'reg.exe'); }
function wscriptExe() { return systemBin('System32', 'wscript.exe'); }

// ── 参数 ───────────────────────────────────────────────
function needArg(argv, i, name) {
  const v = argv[i];
  if (v === undefined) fail(name + ' 后面要跟一个值。');
  return v;
}
function parseArgs(argv) {
  const flags = { as: null, dryRun: false, json: false, help: false, all: false, at: null, in: null, to: null };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--as') flags.as = needArg(argv, ++i, '--as');
    else if (a.startsWith('--as=')) flags.as = a.slice(5);
    else if (a === '--at') flags.at = needArg(argv, ++i, '--at');
    else if (a.startsWith('--at=')) flags.at = a.slice(5);
    else if (a === '--in') flags.in = needArg(argv, ++i, '--in');
    else if (a.startsWith('--in=')) flags.in = a.slice(5);
    else if (a === '--to') flags.to = needArg(argv, ++i, '--to');
    else if (a.startsWith('--to=')) flags.to = a.slice(5);
    else if (a === '--all') flags.all = true;
    else if (a === '--dry-run' || a === '-n') flags.dryRun = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--') { for (let j = i + 1; j < argv.length; j++) pos.push(argv[j]); break; }
    else pos.push(a);
  }
  return { flags, pos };
}

function printHelp() {
  const cmd = 'node "' + AGENT_CLI + '" memo';
  console.log([
    'Agents 备忘录（便签 + 闹钟）—— 记下来，到点亮红点或叫醒指定账号',
    '',
    '用法：' + cmd + ' <子命令> [参数]',
    '',
    '  add "<正文>" [--at "YYYY-MM-DD HH:mm" | --in 30m] [--to 账号] [--as 账号]',
    '        记一条。带 --at/--in = 到点提醒；--to = 到点经投递叫醒那个账号（不写 = 只亮未读红点，不叫醒任何人）',
    '        --at 本地时间 "YYYY-MM-DD HH:mm"；--in 30s / 10m / 2h / 1d / 1w（最多 10 年）；正文写 - 时从 stdin 读',
    '  list [--all] [--json] [--as 账号]',
    '        看备忘：默认 = 我记的 + 提醒发给我的；--all 只有主人（--as owner）能用（主人默认就能看全部）',
    '  show <编号>',
    '  done <编号>           完成 / 销掉（主人、记的人、提醒接收人都可以）',
    '  rm <编号>             删除（只有记的人或主人）',
    '  retry <编号>          投递失败/结果未知的 --to 提醒手动再投（同 deliveryId 新开一次 attempt，越过窗口/间隔；排队中/已成功不重发）',
    '  tick [--dry-run] [--json] [--as 账号]',
    '        --dry-run 预览（按调用者过滤：普通账号只看到自己的）；真正全局结算只给主人（--as owner）；clock 在后台自动跑',
    '        tick/clock 会先处理到期的周期提醒 schedule（生成普通备忘），再按上面的 memo 规则结算；不需要另起时钟',
    '  clock [status|start|stop|run|autostart [status|on|off]]  常驻闹钟（WMI 隐藏窗口起，独立进程；成功后自动拉起；autostart 登录自启，HKCU Run，不需要管理员）',
    '',
    '投递状态（看 list / show）：已入队 → 已分发（消费回执 ok，成功即终态）/ 投递失败（5 分钟后新 attempt 重试，仅当还在 30 分钟窗内）/ 结果未知（不自动重投）/ 结果不确定（准备后中断无证据，可 memo retry）',
    '',
    '例：',
    '  ' + cmd + ' add "问主人周报交了没" --at "2026-12-29 09:00" --to aheng',
    '  ' + cmd + ' add "买牛奶" --in 30m --to 白龙',
    '  ' + cmd + ' list',
    '',
    '数据：' + NOTES_PATH,
    '到点未完成的会一直算未读（status 里出现「备忘录 · 到点 N 条」）；done 才销掉。',
    '闹钟没在跑时（比如整机重启后）：status 会警告（计入未读）；成功的 memo 命令会自动拉起。',
  ].join('\n'));
}

function resolveCaller(accounts, flags) {
  let a;
  if (flags.as !== null && flags.as !== undefined) {
    a = findAccount(accounts, flags.as);
    if (!a) fail('找不到账号 "' + flags.as + '"（--as 只认 accounts 里的 id 或昵称）。\n账号列表：node "' + AGENT_CLI + '" accounts');
  } else {
    a = whoAmI(accounts);
    if (!a) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。\n用 --as <账号> 指定，或看 node "' + AGENT_CLI + '" accounts');
  }
  if (a.kind === 'bridge') fail('微信机器人不用备忘录（它是主人微信那一侧的中转会话）。\n用 --as 指定账号。');
  return a;
}

function canSee(note, caller) { return caller.kind === 'owner' || note.owner === caller.id || note.to === caller.id; }
function canDelete(note, caller) { return caller.kind === 'owner' || note.owner === caller.id; }

function noteSeq(ref) {
  const m = /^#?m?(\d+)$/i.exec(String(ref === null || ref === undefined ? '' : ref).trim());
  return m ? Number(m[1]) : NaN;
}
function findNote(notes, ref) {
  if (ref === undefined || ref === null || String(ref).trim() === '') fail('缺备忘编号。用法：memo show <编号>');
  const seq = noteSeq(ref);
  if (!Number.isFinite(seq)) fail('备忘编号不对："' + ref + '"（例：3 或 #3）');
  const note = notes.find((n) => Number(n.seq) === seq);
  if (!note) fail('找不到备忘 #' + seq + '。先 memo list 看看。');
  return note;
}

// 送达/提醒状态的统一文案（成功回执/本地 dispatched 是终态；失败只看当前 attemptId 的回执）。
function stateText(note, accounts, now, receipts) {
  if (!note.at || note.status === 'done') return '';
  if (!note.to) {
    if (note.firedAt) return '已到点';
    return Date.parse(note.at) <= now ? '到点' : '还有 ' + humanSpan(Date.parse(note.at) - now);
  }
  const tgt = accountName(accounts, note.to);
  const deliveryId = note.deliveryId || null;
  const agg = deliveryId ? receipts.get(deliveryId) : null;
  if ((agg && agg.ok) || (note.delivery && note.delivery.state === 'dispatched')) return note.to === 'owner' ? '已分发到微信机器人会话（未确认到微信）' : '已分发到 ' + tgt + ' 的会话/线程';
  if (deliveryId && inboxHasDelivery(deliveryId)) return '已入队（dsh-collab 还没取走）';
  const cur = agg && note.attemptId ? agg.byAttempt.get(String(note.attemptId)) : null;
  if (cur) {
    if (!cur.ok && (cur.held === true || cur.reason === 'held')) return '收件人工作中：消息已暂存（回到空闲后送进对话；不自动重试）';
    if (cur.unknown) return '结果未知（' + (cur.error || cur.reason || '投递状态未知') + '；可 memo retry）';
    const retryAt = note.nextAttemptAt ? Date.parse(note.nextAttemptAt) : NaN;
    const more = Number.isFinite(retryAt) && retryAt > now ? '（' + localTime(note.nextAttemptAt) + ' 再试）' : '（可 memo retry）';
    return '投递失败：' + (cur.error || cur.reason || '原因未知') + more;
  }
  if (note.delivery && note.delivery.state === 'held') return '收件人工作中：消息已暂存（回到空闲后送进对话；不自动重试）';
  if (note.attemptId && note.attemptQueuedAt) return '结果未知（入队后还没看到这次的回执；可 memo retry）';
  if (note.delivery && (note.delivery.state === 'uncertain' || note.delivery.state === 'preparing') && !note.lastError && !note.retryRequested && note.attemptId && !note.attemptQueuedAt) return '结果不确定（' + (note.delivery.reason || '上次准备后中断、没有入队证据') + '；可 memo retry）';
  const due = Date.parse(note.at) <= now;
  if (!due) return '还有 ' + humanSpan(Date.parse(note.at) - now);
  if (note.retryRequested) return '等待手动重试（下一轮 tick 重发）';
  if (note.lastError) {
    const retryAt = note.nextAttemptAt ? Date.parse(note.nextAttemptAt) : NaN;
    return '投递失败：' + note.lastError + (Number.isFinite(retryAt) && retryAt > now ? '（' + localTime(note.nextAttemptAt) + ' 再试）' : '（可 memo retry）');
  }
  return '到点（等着投递）';
}

// ── add ────────────────────────────────────────────────
async function cmdAdd(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  let text = pos.join(' ').trim();
  if (text === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
  }
  if (!text) fail('正文是空的。用法：node "' + AGENT_CLI + '" memo add "<正文>" [--at "..."] [--to 账号]');
  if (flags.at !== null && flags.in !== null) fail('--at 和 --in 只写一个。');
  if (flags.to !== null && flags.at === null && flags.in === null) fail('--to 要配合 --at 或 --in 用（没有时间，不知道什么时候叫醒）。');
  const now = Date.now();
  let atIso = null;
  if (flags.at !== null) {
    const d = parseAt(flags.at);
    if (!d) fail('--at 时间格式不对："' + flags.at + '"。要 "YYYY-MM-DD HH:mm"（本地时间），例："2026-12-29 09:00"。');
    if (d.getTime() <= now) fail('提醒时间已经过了：' + localTime(d.toISOString()) + '（现在 ' + localTime(new Date(now).toISOString()) + '）。写未来的时间，或用 --in 30m。');
    try { atIso = d.toISOString(); } catch (e) { fail('提醒时间超出可表示范围：' + flags.at); }
  } else if (flags.in !== null) {
    const ms = parseIn(flags.in);
    if (ms === null) fail('--in 格式不对："' + flags.in + '"。例：30s / 10m / 2h / 1d / 1w。');
    if (ms <= 0) fail('--in 要大于 0。');
    if (ms > MAX_ADD_MS) fail('--in 太长了（最多 10 年）：' + flags.in);
    if (!Number.isFinite(now + ms) || now + ms > 8.64e15) fail('提醒时间超出可表示范围：' + flags.in);
    atIso = new Date(now + ms).toISOString();
  }
  let target = null;
  if (flags.to !== null) {
    target = findAccount(accounts, flags.to);
    if (!target) fail('找不到账号 "' + flags.to + '"。用 accounts 看账号列表（主人就是 owner）。');
    if (target.kind === 'bridge') fail('微信机器人是主人那一侧的桥，不是可以叫醒的对象。要提醒主人请用 --to owner。');
    if (caller.id === 'owner' && target.id === 'owner') fail('主人不用提醒自己。');
  }
  const build = (seq) => {
    const n = {
      seq, owner: caller.id, ownerName: caller.nickname, text,
      at: atIso, to: target ? target.id : null, status: 'open',
      createdAt: new Date(now).toISOString(), firedAt: null,
    };
    // 2026-12-28（白龙审查 P1-2）：稳定投递 ID 在记下时就生成；之后重试/崩溃恢复都复用它。
    if (target) n.deliveryId = newDeliveryId(n);
    return n;
  };
  let note;
  if (flags.dryRun) {
    const doc = readNotes();
    const seq = Math.max(Number(doc.nextSeq) || 1, doc.notes.reduce((m, n) => Math.max(m, Number(n.seq) || 0), 0) + 1);
    note = build(seq);
  } else {
    note = withNotes(() => {
      const doc = readNotes();
      const seq = Math.max(Number(doc.nextSeq) || 1, doc.notes.reduce((m, n) => Math.max(m, Number(n.seq) || 0), 0) + 1);
      const n = build(seq);
      doc.notes.push(n);
      doc.nextSeq = seq + 1;
      writeNotes(doc);
      return n;
    });
  }
  if (flags.json) { console.log(JSON.stringify(flags.dryRun ? { dryRun: true, note } : note, null, 2)); return; }
  console.log((flags.dryRun ? '[dry-run] 会记下 #' : '✔ 记下了 #') + note.seq + '（' + caller.nickname + '）：' + note.text.split('\n')[0] + (note.text.includes('\n') ? ' …' : ''));
  if (note.text.includes('\n')) for (const l of note.text.split('\n').slice(1)) console.log('    ' + l);
  if (atIso) {
    const left = Date.parse(atIso) - now;
    const tgt = note.to ? (' → ' + accountName(accounts, note.to) + (note.to === 'owner' ? '（微信机器人 → 主人微信）' : '（到点投递叫醒）')) : '（只亮未读红点，不叫醒）';
    console.log('  提醒：' + localTime(atIso) + '（' + (left >= 0 ? '还有 ' : '已过 ') + humanSpan(left) + '）' + tgt);
    if (note.deliveryId) console.log('  投递 ID：' + note.deliveryId + '（重试/对账都用它）');
  } else {
    console.log('  （便签，没有提醒）');
  }
  if (flags.dryRun) console.log('  （dry-run：什么都没写；会记入 ' + NOTES_PATH + '）');
  else console.log('  已记入：' + NOTES_PATH);
}

// ── list / show ────────────────────────────────────────
function oneLine(note, accounts, now, receipts) {
  const mark = note.status === 'done' ? '[x]' : '[ ]';
  const owner = accountName(accounts, note.owner) || note.ownerName || note.owner;
  const parts = [mark + ' #' + note.seq + '  ' + owner];
  if (note.at) {
    const st = stateText(note, accounts, now, receipts);
    parts.push('⏰ ' + localTime(note.at) + (note.to ? ' → ' + accountName(accounts, note.to) : '') + (st ? '（' + st + '）' : ''));
  } else {
    parts.push('便签');
  }
  return parts.join('  ');
}

function cmdList(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  if (flags.all && caller.kind !== 'owner') fail('--all 只有主人能用（用 --as owner）。你自己看：memo list。');
  const doc = readNotes();
  const now = Date.now();
  const rr = readReceipts();
  const receipts = rr.map;
  if (rr.error && !flags.json) console.error('⚠ ' + rr.error);
  let notes = doc.notes.slice().sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  if (caller.kind !== 'owner') notes = notes.filter((n) => canSee(n, caller));
  if (flags.json) { console.log(JSON.stringify(notes, null, 2)); return; }
  if (!notes.length) {
    console.log('备忘录 · 没有' + (caller.kind === 'owner' ? '' : '你的') + '备忘。');
    console.log('记一条：node "' + AGENT_CLI + '" memo add "<正文>" [--at "YYYY-MM-DD HH:mm"] [--to 账号]');
    return;
  }
  const open = notes.filter((n) => n.status === 'open').length;
  console.log('备忘录 · ' + caller.nickname + ' · 共 ' + notes.length + ' 条（未完成 ' + open + '）');
  for (const n of notes) {
    console.log('  ' + oneLine(n, accounts, now, receipts));
    for (const line of String(n.text).split('\n')) console.log('        ' + line);
  }
  console.log('');
  console.log('（done <编号> 完成 / rm <编号> 删除；到点未完成的会一直算未读）');
}

function cmdShow(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  const doc = readNotes();
  const note = findNote(doc.notes, pos[0]);
  if (!canSee(note, caller)) fail('#' + note.seq + ' 和你没关系（只有记的人、提醒接收人和主人能看）。');
  const now = Date.now();
  const rr = readReceipts();
  const receipts = rr.map;
  if (flags.json) { console.log(JSON.stringify(note, null, 2)); return; }
  if (rr.error) console.error('⚠ ' + rr.error);
  console.log('#' + note.seq + '  ' + note.text);
  console.log('  记于：' + localTime(note.createdAt) + ' · ' + accountName(accounts, note.owner));
  if (note.at) {
    console.log('  提醒：' + localTime(note.at) + '（原定）' + (note.to ? ' → ' + accountName(accounts, note.to) : ' → 只亮未读红点，不叫醒'));
    const st = stateText(note, accounts, now, receipts);
    if (st) console.log('  送达：' + st);
    if (note.deliveryId) console.log('  投递 ID：' + note.deliveryId + (note.attemptId ? '  ·  当前 attempt：' + note.attemptId : '') + (note.delivery && note.delivery.room ? '  ·  房间：' + note.delivery.room : ''));
  } else {
    console.log('  提醒：无（纯便签）');
  }
  if (note.status === 'done') console.log('  状态：已完成' + (note.doneAt ? '（' + localTime(note.doneAt) + (note.doneBy ? ' · ' + accountName(accounts, note.doneBy) : '') + '）' : ''));
  else console.log('  状态：未完成');
  if (note.lastError && note.status === 'open') console.log('  ⚠ 最近错误：' + note.lastError);
}

// ── done / rm ──────────────────────────────────────────
function cmdDone(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  const note0 = findNote(readNotes().notes, pos[0]);
  if (!canSee(note0, caller)) fail('#' + note0.seq + ' 和你没关系，不能动。');
  if (flags.dryRun) {
    if (flags.json) { console.log(JSON.stringify({ dryRun: true, seq: note0.seq }, null, 2)); return; }
    console.log('[dry-run] 会标记完成 #' + note0.seq + '：' + note0.text.split('\n')[0] + '（什么都没写）');
    return;
  }
  const res = withNotes(() => {
    const doc = readNotes();
    const note = doc.notes.find((n) => Number(n.seq) === note0.seq);
    if (!note) return { gone: true };
    if (note.status === 'done') return { note, already: true };
    note.status = 'done';
    note.doneAt = nowIso();
    note.doneBy = caller.id;
    writeNotes(doc);
    return { note, already: false };
  });
  if (res.gone) fail('#' + note0.seq + ' 已经不在了。');
  if (flags.json) { console.log(JSON.stringify(res, null, 2)); return; }
  if (res.already) console.log('#' + res.note.seq + ' 已经是完成状态了。');
  else {
    const extra = res.note.at && !res.note.firedAt && Date.parse(res.note.at) > Date.now()
      ? '（还没到点的提醒一并取消）'
      : (res.note.to && res.note.firedAt ? '（已经入队的提醒撤不回；done 只是销掉未读）' : '');
    console.log('✔ 已完成 #' + res.note.seq + '：' + res.note.text.split('\n')[0] + extra);
  }
}

function cmdRm(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  const note0 = findNote(readNotes().notes, pos[0]);
  if (!canDelete(note0, caller)) fail('只有记这条的人（或主人）能删 #' + note0.seq + '。要销掉提醒用：memo done ' + note0.seq);
  if (flags.dryRun) {
    if (flags.json) { console.log(JSON.stringify({ dryRun: true, seq: note0.seq }, null, 2)); return; }
    console.log('[dry-run] 会删除 #' + note0.seq + '：' + note0.text.split('\n')[0] + '（什么都没写）');
    return;
  }
  const res = withNotes(() => {
    const doc = readNotes();
    const i = doc.notes.findIndex((n) => Number(n.seq) === note0.seq);
    if (i < 0) return { gone: true };
    const [note] = doc.notes.splice(i, 1);
    writeNotes(doc);
    return { note };
  });
  if (res.gone) fail('#' + note0.seq + ' 已经不在了。');
  if (res.note.at && res.note.firedAt && res.note.to) console.log('（# ' + res.note.seq + ' 的提醒已经入队/发过，删除只是不再跟踪，撤不回已经发出的）');
  if (flags.json) { console.log(JSON.stringify({ deleted: res.note }, null, 2)); return; }
  console.log('已删除 #' + res.note.seq + '：' + res.note.text.split('\n')[0]);
}

// ── retry ──────────────────────────────────────────────
function cmdRetry(accounts, flags, pos) {
  const caller = resolveCaller(accounts, flags);
  const note0 = findNote(readNotes().notes, pos[0]);
  if (!canSee(note0, caller)) fail('#' + note0.seq + ' 和你没关系，不能动。');
  if (note0.status === 'done') fail('#' + note0.seq + ' 已完成，不能重试；要重发就新记一条。');
  if (!note0.at || !note0.to) fail('只有带 --to 的定时提醒才能重试（便签 / 只亮红点的不需要）。');
  if (flags.dryRun) {
    const rr = readReceipts();
    const agg = note0.deliveryId ? rr.map.get(note0.deliveryId) : null;
    if ((agg && agg.ok) || (note0.delivery && note0.delivery.state === 'dispatched')) fail('#' + note0.seq + ' 已经有成功结果（回执/本地 dispatched），为了不重复不再重发。');
    if (note0.deliveryId && findQueuedEntry(note0.deliveryId)) fail('#' + note0.seq + ' 还有一条放在队列里（还没被取走），排队中不能重试。');
    {
      const curA = agg && note0.attemptId ? agg.byAttempt.get(String(note0.attemptId)) : null;
      if ((curA && !curA.ok && (curA.held === true || curA.reason === 'held')) || findHeldDelivery(note0.deliveryId, note0.attemptId)) fail('#' + note0.seq + ' 收件人工作中，消息已暂存（回到空闲后才会送进对话），暂存期间不能重试。');
    }
    if (flags.json) { console.log(JSON.stringify({ dryRun: true, seq: note0.seq, deliveryId: note0.deliveryId || null, retryRequested: true }, null, 2)); return; }
    console.log('[dry-run] 会请下一轮 tick/clock 重投 #' + note0.seq + '（新开一次 attempt，越过 30 分钟窗口/间隔；什么都没写）');
    return;
  }
  const res = withNotes(() => {
    const doc = readNotes();
    const n = doc.notes.find((x) => Number(x.seq) === note0.seq);
    if (!n) return { gone: true };
    const rr = readReceipts();
    const agg = n.deliveryId ? rr.map.get(n.deliveryId) : null;
    // 2026-12-28 第三轮复核：本地已 dispatched 也作终态（不因回执文件缺失而允许重投）；排队中拒绝 retry
    if ((agg && agg.ok) || (n.delivery && n.delivery.state === 'dispatched')) return { delivered: true };
    if (n.deliveryId && findQueuedEntry(n.deliveryId)) return { queued: true };
    {
      const curA = (agg && n.attemptId) ? (agg.byAttempt.get(String(n.attemptId)) || null) : null;
      if ((curA && !curA.ok && (curA.held === true || curA.reason === 'held')) || findHeldDelivery(n.deliveryId, n.attemptId)) return { held: true };
    }
    if (!n.deliveryId) n.deliveryId = newDeliveryId(n);
    n.retryRequested = true;
    writeNotes(doc);
    return { note: n, receiptsError: rr.error };
  });
  if (res.gone) fail('#' + note0.seq + ' 已经不在了。');
  if (res.delivered) fail('#' + note0.seq + ' 已经有成功结果（回执 ok 或本地已 dispatched），为了不重复不再重发。');
  if (res.queued) fail('#' + note0.seq + ' 还有一条放在队列里（dsh-collab 还没取走），排队中不能重试；等它被处理/回执回来再说。');
  if (res.held) fail('#' + note0.seq + ' 收件人工作中，消息已暂存（回到空闲后才会送进对话），暂存期间不能重试。');
  if (res.receiptsError) console.error('⚠ ' + res.receiptsError);
  if (flags.json) { console.log(JSON.stringify(res.note, null, 2)); return; }
  console.log('✔ 已请求重试 #' + res.note.seq + '（下一轮 tick/clock 新开一次 attempt；旧尝试的回执不会挡住）');
  console.log('  投递 ID：' + res.note.deliveryId + (res.note.attemptId ? '  ·  当前 attempt：' + res.note.attemptId : ''));
}

// ── tick ───────────────────────────────────────────────
function cmdTick(accounts, flags) {
  const caller = resolveCaller(accounts, flags);
  if (flags.all && caller.kind !== 'owner') fail('--all 只有主人能用（用 --as owner）。');
  if (!flags.dryRun && caller.kind !== 'owner') {
    fail('memo tick 是做全局结算，只给主人用（node "' + AGENT_CLI + '" memo tick --as owner）。\n你的提醒由常驻闹钟自动处理；只想看看会做什么：memo tick --dry-run。');
  }
  // 周期提醒先生成真正的 memo 提醒，再走原来的 memo 结算；clock 也按同一顺序执行。
  let schedOut;
  try { schedOut = tickSchedules({ dryRun: flags.dryRun }); }
  catch (e) { schedOut = { results: [], error: e && e.message ? e.message : String(e) }; }
  let schedResults = schedOut.results || [];
  if (flags.dryRun && caller.kind !== 'owner') schedResults = schedResults.filter((r) => r.owner === caller.id || r.to === caller.id);
  const schedFailed = schedResults.filter((r) => !r.ok).length;
  const out = settleDue({ dryRun: flags.dryRun });
  const receiptsError = out.receiptsError || null;
  let results = out.results || [];
  // 2026-12-28（白龙审查 P1-4）：预览按可见范围过滤（owner 看全部；普通账号只看和我有关的）
  if (flags.dryRun && caller.kind !== 'owner') results = results.filter((r) => r.owner === caller.id || r.to === caller.id);
  const failedCount = results.filter((r) => !r.ok).length;
  if (flags.json) {
    const payload = {
      dryRun: flags.dryRun, caller: caller.id, error: out.error || null, receiptsError,
      summary: { total: results.length, failed: failedCount },
      schedule: { error: schedOut.error || null, summary: { total: schedResults.length, failed: schedFailed }, results: schedResults },
      results,
    };
    console.log(JSON.stringify(payload, null, 2));
    if (out.error || failedCount || schedOut.error || schedFailed) process.exitCode = 1;
    return;
  }
  if (out.error) fail('tick 出错：' + out.error);
  if (receiptsError) console.error('⚠ ' + receiptsError);
  if (schedOut.error) console.error('⚠ 周期提醒：' + schedOut.error);
  if (schedResults.length) {
    console.log((flags.dryRun ? '[dry-run] 周期提醒：' : '周期提醒：') + (flags.dryRun ? '到期的周期' : '已生成到期的周期提醒') + ' ' + schedResults.length + ' 条' + (schedFailed ? '（失败 ' + schedFailed + '）' : '') + '：');
    for (const r of schedResults) {
      if (r.ok) {
        const tail = (r.skipped ? '（跳过 ' + r.skipped + ' 个错过周期）' : '') + (r.recovered ? '（找回已有备忘，未重复）' : '');
        if (r.dryRun) console.log('  [周期提醒 #' + r.scheduleSeq + '] ' + (r.wouldCreate ? '会生成备忘' : '已有备忘 #' + r.memoSeq + '（不重复）') + ' · 到期 ' + localTime(r.occurrenceAt) + tail);
        else console.log('  [周期提醒 #' + r.scheduleSeq + '] 生成备忘 #' + r.memoSeq + ' · 到期 ' + localTime(r.occurrenceAt) + tail);
      } else {
        console.log('  [周期提醒 #' + r.scheduleSeq + '] ⚠ ' + r.error);
      }
    }
  }
  if (!results.length) {
    console.log(flags.dryRun ? '[dry-run] 没有到点的提醒。' : '没有到点的提醒。');
    if (flags.dryRun) console.log('（dry-run：什么都没写、没发）');
    if (schedOut.error || schedFailed) process.exitCode = 1;
    return;
  }
  console.log((flags.dryRun ? '[dry-run] 会结算 ' : '结算 ') + results.length + ' 条到点提醒' + (failedCount ? '（失败 ' + failedCount + '）' : '') + '：');
  for (const r of results) {
    const owner = accountName(accounts, r.owner);
    if (r.ok) {
      if (r.dryRun) {
        if (r.plan && r.plan.kind === 'account') {
          console.log('  #' + r.seq + '  ' + owner + ' → ' + accountName(accounts, r.to) + '  ' + r.plan.desc);
          console.log('    会写收件箱：' + INBOX_PATH + '  房间 ' + r.plan.roomId);
          console.log('    ' + (r.kind === 'would-retry' ? '会重试' : '会投递') + '；消息：' + r.plan.entry.text.split('\n')[0]);
        } else if (r.plan && r.plan.kind === 'bridge') {
          console.log('  #' + r.seq + '  ' + owner + ' → 主人（' + r.plan.desc + '）  房间 ' + r.plan.roomId);
          console.log('    会写收件箱：' + INBOX_PATH);
          console.log('    ' + (r.kind === 'would-retry' ? '会重试' : '会投递') + '；消息：' + r.plan.entry.text.split('\n')[0]);
        } else if (r.plan && r.plan.kind === 'already-queued') {
          console.log('  #' + r.seq + '  ' + owner + '  已经在收件箱里（只补记状态，不重复投）');
        } else {
          console.log('  #' + r.seq + '  ' + owner + '  到点 → 只亮红点（不投递、不叫醒）');
        }
      } else if (r.kind === 'fired') {
        console.log('  #' + r.seq + '  ' + owner + '  到点 → 只亮红点（不投递、不叫醒）');
      } else if (r.kind === 'dispatched') {
        console.log('  #' + r.seq + '  ' + owner + ' → ' + accountName(accounts, r.to) + '  ✔ 已分发（收到消费回执）');
      } else {
        console.log('  #' + r.seq + '  ' + owner + ' → ' + accountName(accounts, r.to) + '  ⏳ 已入队（等 dsh-collab 取件/回执；ID ' + (r.entryId || '') + '）');
      }
    } else {
      console.log('  #' + r.seq + '  ' + owner + (r.to ? ' → ' + accountName(accounts, r.to) : '') + '  ⚠ ' + (r.error || '失败') + (r.dryRun ? '' : (r.willRetry === false ? '（不再自动重试；可 memo retry）' : '（5 分钟后再试）')));
    }
  }
  if (flags.dryRun) console.log('（dry-run：什么都没写、没发）');
  if (failedCount || schedOut.error || schedFailed) process.exitCode = 1;
}

// ── clock ──────────────────────────────────────────────
function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function sleepMs(ms) { const sab = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(sab), 0, 0, ms); }

function printClockStatus(h) {
  if (h.fresh) {
    const s = h.state || {};
    console.log('备忘录闹钟：运行中（pid ' + h.pid + '）');
    if (s.startedAt) console.log('  启动：' + localTime(s.startedAt) + ' · 每 ' + Math.round((Number(s.intervalMs) || 15000) / 1000) + ' 秒一次 · 已 tick ' + (Number(s.ticks) || 0) + ' 次');
    if (s.lastTickAt) console.log('  上次 tick：' + localTime(s.lastTickAt) + (s.lastTickError ? '（出错：' + s.lastTickError + '）' : ''));
    if (s.lastTickResults) console.log('  上次结算了 ' + s.lastTickResults + ' 条');
  } else if (h.alive) {
    console.log('备忘录闹钟：进程在（pid ' + h.pid + '）但心跳停了（上次 tick：' + (h.state && h.state.lastTickAt ? localTime(h.state.lastTickAt) : '无') + '）。');
    console.log('  status 会按「没在跑」警告；可以 memo clock stop 后再 memo clock start。');
  } else {
    console.log('备忘录闹钟：没在跑' + (h.stalePid ? '（pid 文件残留：' + h.stalePid + '）' : '') + '。');
    console.log('  启动：node "' + AGENT_CLI + '" memo clock start');
  }
  if (fs.existsSync(CLOCK_LOG_PATH)) console.log('  日志：' + CLOCK_LOG_PATH);
}

function wmiStartClock() {
  const clockPath = path.join(HERE, 'clock.mjs');
  const ps = [
    '$cmd = ' + psQuote('"' + process.execPath + '" "' + clockPath + '"'),
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = ' + psQuote(FRONT_ROOT) + '; ProcessStartupInformation = $startup }',
    'Write-Output ("ReturnValue=" + $r.ReturnValue)',
  ].join('; ');
  let r;
  try { r = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 }); }
  catch (e) { return { ok: false, error: (e && e.message ? e.message : String(e)) }; }
  if (r && r.error) return { ok: false, error: 'WMI 调用失败/超时：' + (r.error.message || r.error) };
  const out = ((r && r.stdout) || '') + ((r && r.stderr) || '');
  if (r.status !== 0 || !/ReturnValue=0\b/.test(out)) return { ok: false, error: out.trim() || ('powershell exit ' + r.status) };
  return { ok: true };
}

function waitClockUp(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const h = clockHealth();
    if (h.fresh) return h;
    sleepMs(150);
  }
  return null;
}

// 任何成功的 memo 命令收尾时调用：闹钟没在跑就（用 WMI）自动拉起；失败只警告，不让命令失败。
// --dry-run / AGENTS_FRONT_DATA 不启动（干跑无副作用；测试临时数据不碰真实守护进程）。
// 自动拉起（ensureClock）与登录自启共用开关：`memo clock autostart off` 两样都暂停。
const AUTOSTART_SETTINGS_PATH = path.join(MEMO_DIR, 'clock-autostart.json');
function readAutoStartSettings() {
  // 白龙复审：只有明确 autoStart:true 才自动拉起；缺失/不可读/损坏/内容不合规一律按暂停（并尽量给出 error）。
  let raw;
  try { raw = fs.readFileSync(AUTOSTART_SETTINGS_PATH, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { autoStart: false, error: null, missing: true };
    return { autoStart: false, error: '读不了自动拉起开关 ' + AUTOSTART_SETTINGS_PATH + '：' + (e && e.message ? e.message : e) };
  }
  let j;
  try { j = JSON.parse(raw); } catch { return { autoStart: false, error: '自动拉起开关不是合法 JSON（' + AUTOSTART_SETTINGS_PATH + '）；按暂停处理' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { autoStart: false, error: '自动拉起开关格式不对（' + AUTOSTART_SETTINGS_PATH + '）；按暂停处理' };
  if (j.autoStart === true) return { autoStart: true, error: null };
  if (j.autoStart === false) return { autoStart: false, error: null };
  return { autoStart: false, error: '自动拉起开关内容不合规（autoStart 必须是 true/false）；按暂停处理' };
}
function writeAutoStartSettings(autoStart) {
  const tmp = AUTOSTART_SETTINGS_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, autoStart: !!autoStart }, null, 2) + '\n');
  fs.renameSync(tmp, AUTOSTART_SETTINGS_PATH);
}

function ensureClock(flags) {
  if (flags.dryRun || process.env.AGENTS_FRONT_DATA) return null;
  const h0 = clockHealth();
  if (h0.fresh) return true;
  const auto = readAutoStartSettings();
  if (!auto.autoStart) {
    const sayPaused = (msg) => { if (flags.json) console.error(msg); else console.log(msg); };
    sayPaused('（备忘录闹钟没在跑；自动拉起未开启/已暂停——只有开关文件明确 autoStart:true 才会自动拉起；memo clock autostart on 开启，或手动 memo clock start）' + (auto.error ? ' ⚠ ' + auto.error : ''));
    return false;
  }
  const say = (msg) => { if (flags.json) console.error(msg); else console.log(msg); };
  if (h0.alive) {
    console.error('⚠ 备忘录闹钟进程在（pid ' + h0.pid + '）但心跳停了（上次 tick：' + (h0.state && h0.state.lastTickAt ? localTime(h0.state.lastTickAt) : '无') + '）；不会自动重启，可 memo clock stop 后再 memo clock start。');
    return false;
  }
  const token = acquireLock(START_LOCK, 8000);
  if (!token) {
    const h = waitClockUp(2500);
    if (h) { say('（备忘录闹钟刚被另一个命令拉起：pid ' + h.pid + '）'); return true; }
    console.error('⚠ 备忘录闹钟没在跑，自动拉起被占用：' + START_LOCK + '（稍后 memo clock status 看看）');
    return false;
  }
  try {
    const again = clockHealth();
    if (again.fresh) return true;
    const res = wmiStartClock();
    if (!res.ok) {
      console.error('⚠ 备忘录闹钟没在跑，自动拉起失败：' + res.error);
      console.error('  定时提醒现在不会主动响；手动跑 node "' + AGENT_CLI + '" memo clock start，或检查 ' + CLOCK_LOG_PATH);
      return false;
    }
    const h = waitClockUp(4000);
    if (h) { say('（备忘录闹钟没在跑，已自动拉起：pid ' + h.pid + '）'); return true; }
    console.error('⚠ 备忘录闹钟自动拉起失败：WMI 已执行但 4 秒内没看到首轮心跳（看 ' + CLOCK_LOG_PATH + '）');
    return false;
  } finally { releaseLock(START_LOCK, token); }
}

function clockStart(flags) {
  const h0 = clockHealth();
  if (h0.fresh) { console.log('备忘录闹钟已经在跑（pid ' + h0.pid + '）。'); return; }
  if (h0.alive) fail('备忘录闹钟进程在（pid ' + h0.pid + '）但心跳停了；先：node "' + AGENT_CLI + '" memo clock stop，再 start。');
  if (process.env.AGENTS_FRONT_DATA) fail('AGENTS_FRONT_DATA 下 clock start 不支持：WMI 起的进程不继承环境变量，会用真实数据。测试请用 memo tick（同一个结算函数）。');
  const clockPath = path.join(HERE, 'clock.mjs');
  if (flags.dryRun) { console.log('[dry-run] 会用 WMI 启动：' + process.execPath + ' ' + clockPath); return; }
  const token = acquireLock(START_LOCK, 8000);
  if (!token) fail('另一个启动正在进行（' + START_LOCK + ' 没释放）；稍后 memo clock status 看看。');
  let err = null, started = null, already = null;
  try {
    const again = clockHealth();
    if (again.fresh) already = again;
    else {
      const res = wmiStartClock();
      if (!res.ok) err = res.error;
      else {
        const h = waitClockUp(4000);
        if (h) started = h; else err = 'WMI 启动了进程，但 4 秒内没看到首轮心跳（clock-state.json 没更新）；看日志：' + CLOCK_LOG_PATH;
      }
    }
  } finally { releaseLock(START_LOCK, token); }
  if (err) fail('启动常驻闹钟失败：\n' + err);
  if (already) console.log('备忘录闹钟已经在跑（pid ' + already.pid + '）。');
  else {
    console.log('✔ 备忘录闹钟已在后台启动（pid ' + started.pid + '，WMI 起，不挂在 DSH 进程树上）。');
    console.log('  看状态：node "' + AGENT_CLI + '" memo clock status');
  }
}

function clockStop(flags) {
  const h = clockHealth();
  if (!h.alive) {
    if (h.stalePid) {
      if (flags.dryRun) { console.log('[dry-run] 会清掉残留的 pid 文件（' + h.stalePid + '）；什么都没动'); return; }
      try { fs.rmSync(CLOCK_PID_PATH, { force: true }); } catch { }
      clearLockOwnedBy(CLOCK_LOCK_DIR, h.stalePid);
      console.log('备忘录闹钟没在跑（清掉了残留的 pid 文件）。');
    } else console.log('备忘录闹钟没在跑。');
    return;
  }
  const pid = h.pid;
  if (flags.dryRun) { console.log('[dry-run] 会停止备忘录闹钟 pid ' + pid + '；什么都没动'); return; }
  const ps = [
    '$p = Get-CimInstance Win32_Process -Filter "ProcessId = ' + Number(pid) + '"',
    'if (-not $p) { Write-Output "GONE"; exit 0 }',
    'Write-Output ("CMD=" + $p.CommandLine)',
  ].join('; ');
  const r = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const out = ((r && r.stdout) || '');
  if (/GONE/.test(out)) { try { fs.rmSync(CLOCK_PID_PATH, { force: true }); } catch { } clearLockOwnedBy(CLOCK_LOCK_DIR, pid); console.log('进程已经不在了（清掉 pid 文件）。'); return; }
  const clockPath = path.join(HERE, 'clock.mjs').toLowerCase().replace(/\//g, '\\');
  const cmdLine = out.replace(/\//g, '\\').toLowerCase();
  if (!cmdLine.includes(clockPath)) fail('pid ' + pid + ' 的命令行里没有 ' + clockPath + '，不是本项目的备忘录闹钟，不杀。\n' + out.trim().slice(0, 300));
  const kill = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', 'Stop-Process -Id ' + Number(pid) + ' -Force'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 4000 && pidAlive(pid)) sleepMs(100);
  if (pidAlive(pid)) fail('停止失败：pid ' + pid + ' 还活着。' + ((kill && kill.stderr) || ''));
  try { if (readClockPid() === pid) fs.rmSync(CLOCK_PID_PATH, { force: true }); } catch { }
  clearLockOwnedBy(CLOCK_LOCK_DIR, pid);
  console.log('✔ 已停止备忘录闹钟（pid ' + pid + '）。');
}

function clockRun(flags) {
  if (flags.dryRun) { console.log('[dry-run] 会在前台运行常驻闹钟（每 15 秒 tick；这里没启动）'); return; }
  const r = spawnSync(process.execPath, [path.join(HERE, 'clock.mjs')], { stdio: 'inherit', env: process.env });
  process.exit(r.status === null ? 1 : r.status);
}

// ── 开机自启（当前用户 HKCU Run；经 wscript 隐藏启动；不需要管理员）──
const AUTOSTART_REG_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_PS_PATH = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_NAME = 'AgentsFrontMemoClock';
function autostartVbsPath() { return path.join(HERE, 'clock-autostart.vbs'); }
function autostartCmdLine() {
  return '"' + wscriptExe() + '" "' + autostartVbsPath() + '"';
}
function autostartVbsContent() {
  const arg = '"' + process.execPath + '" "' + path.join(HERE, 'clock.mjs') + '"';
  return [
    "' AgentsFront memo clock autostart (hidden window). Generated by: memo clock autostart on",
    'Set sh = CreateObject("WScript.Shell")',
    'sh.Run "' + arg.replace(/"/g, '""') + '", 0, False',
    '',
  ].join('\r\n');
}
function writeAutostartVbs() {
  fs.writeFileSync(autostartVbsPath(), autostartVbsContent(), 'utf8');
}
// 返回 { ok, present, value } 或 { ok:false, error }；不存在 ≠ 查询失败（区分开，避免误覆盖/误删）。
function readAutostartReg() {
  // 用 Get-ItemProperty（不带 -Name）读整个 Run 键，再查属性：值不存在 ≠ 查询失败。
  const ps = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    '  $p = Get-ItemProperty -LiteralPath ' + psQuote(AUTOSTART_PS_PATH) + ' -ErrorAction Stop',
    '  $prop = $p.PSObject.Properties[' + psQuote(AUTOSTART_NAME) + ']',
    '  if ($null -eq $prop) {',
    '    @{ ok = $true; present = $false } | ConvertTo-Json -Compress',
    '  } else {',
    '    @{ ok = $true; present = $true; value = [string]$prop.Value } | ConvertTo-Json -Compress',
    '  }',
    '} catch {',
    '  @{ ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress',
    '}',
  ].join('\n');
  const r = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 });
  if (r.error) return { ok: false, error: '注册表查询失败：' + (r.error.message || r.error) };
  const outBuf = r.stdout || Buffer.alloc(0);
  let outText = outBuf.toString('utf8');
  if (outText.includes('\uFFFD')) { try { outText = new TextDecoder('gbk').decode(outBuf); } catch { } }
  outText = outText.trim();
  if (r.status !== 0) { let msg = outText; try { const e = JSON.parse(outText); if (e && e.error) msg = e.error; } catch { } return { ok: false, error: '注册表查询失败：' + (msg || ('powershell exit ' + r.status)) }; }
  let j; try { j = JSON.parse(outText); } catch { return { ok: false, error: '注册表查询输出无法解析' }; }
  if (!j || j.ok !== true) return { ok: false, error: '注册表查询失败：' + ((j && j.error) || '未知错误') };
  return { ok: true, present: j.present === true, value: j.present ? (j.value === undefined ? null : j.value) : null };
}

function clockAutostart(flags, pos) {
  const sub = String(pos[0] || 'status').toLowerCase();
  if ((sub === 'on' || sub === 'off') && process.env.AGENTS_FRONT_DATA) fail('AGENTS_FRONT_DATA 隔离数据根下不操作真实开机自启（会改 HKCU Run 和项目 VBS）；测试请只读 status 或直接核对代码。');
  if (sub === 'status' || sub === 'ls' || sub === 'show') {
    const reg = readAutostartReg();
    const vbsPath = autostartVbsPath();
    const expected = autostartCmdLine();
    const vbsExists = fs.existsSync(vbsPath);
    let vbsMatch = false, vbsError = null;
    if (vbsExists) { try { vbsMatch = fs.readFileSync(vbsPath, 'utf8') === autostartVbsContent(); } catch (e) { vbsError = e && e.message ? e.message : String(e); } }
    const auto = readAutoStartSettings();
    const regState = !reg.ok ? 'error' : (!reg.present ? 'missing' : (reg.value === expected ? 'match' : 'different'));
    const on = regState === 'match' && vbsMatch;
    const info = { registered: reg.ok ? reg.present : null, regState, value: reg.value === undefined ? null : reg.value, expected, vbsPath, vbsExists, vbsMatch, vbsError, vbsExpected: autostartVbsContent(), autoStart: auto.autoStart, settingsError: auto.error, on, error: reg.error || null };
    if (flags.json) { console.log(JSON.stringify(info, null, 2)); return; }
    console.log('备忘录闹钟开机自启：' + (!reg.ok ? '注册表查询失败' : on ? '已开启' : regState === 'different' ? '有同名注册表值但内容和预期不一致' : regState === 'missing' ? '未开启' : '已注册但启动脚本不匹配'));
    console.log('  注册表：' + AUTOSTART_REG_PATH + ' · ' + AUTOSTART_NAME);
    if (!reg.ok) console.log('  ⚠ ' + reg.error);
    if (reg.ok) console.log('  当前值：' + (reg.present ? (reg.value || '(空)') : '（没有这个值）'));
    console.log('  预期：' + expected);
    console.log('  启动脚本：' + vbsPath + '（' + (vbsExists ? (vbsMatch ? '存在，内容匹配' : '存在，但内容与预期不一致') : '缺失') + (vbsError ? '，读不了：' + vbsError : '') + '）');
    console.log('  自动拉起（memo list 等）：' + (auto.autoStart ? '开启（autoStart:true）' : '关闭/暂停（仅显式 autoStart:true 才自动拉起）') + (auto.error ? ' ⚠ ' + auto.error : ''));
    console.log('  开启：memo clock autostart on  ·  关闭（含暂停自动拉起）：memo clock autostart off');
    return;
  }
  if (sub === 'on') {
    const expected = autostartCmdLine();
    if (flags.dryRun) { console.log('[dry-run] 会写启动脚本 ' + autostartVbsPath() + '，并在 ' + AUTOSTART_REG_PATH + ' 写入 ' + AUTOSTART_NAME + ' = ' + expected + '，并恢复自动拉起'); return; }
    const cur = readAutostartReg();
    if (!cur.ok) fail('读不到开机自启注册表值，什么也没改：' + cur.error);
    if (cur.present && cur.value !== expected) fail('注册表里已有同名值（' + AUTOSTART_NAME + '）但内容和预期不一样，拒绝覆盖。\n  现有：' + (cur.value || '(空)') + '\n  预期：' + expected + '\n那是别的程序写的；请先确认来源、手动处理。');
    writeAutostartVbs();
    const r = spawnSync(regExe(), ['add', AUTOSTART_REG_PATH, '/v', AUTOSTART_NAME, '/t', 'REG_SZ', '/d', expected, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (r.status !== 0) fail('写开机自启注册表失败（自动拉起开关未改）：' + ((((r.stderr || '') + (r.stdout || '')).trim()) || ('reg exit ' + r.status)));
    const back = readAutostartReg();
    if (!back.ok || !back.present || back.value !== expected) {
      // 注册表可能已写入但回读失败：不写 autoStart:true，并报告残留状态。
      fail('写入后回读校验失败：注册表可能已写入 ' + expected + '（自动拉起开关保持未开启，请用 memo clock autostart status 核实）。' + (back.ok ? JSON.stringify(back) : back.error));
    }
    try { writeAutoStartSettings(true); }
    catch (e) { fail('注册表已写入并回读成功，但自动拉起开关写不了（仍为未开启）：' + (e && e.message ? e.message : e)); }
    console.log('✔ 已开启备忘录闹钟开机自启（登录时经 wscript 隐藏启动）：' + (cur.present ? '（已有值一致，已重写启动脚本）' : ''));
    console.log('  ' + expected);
    console.log('  只写 HKCU（当前用户）的 Run 项，不需要管理员；关闭：memo clock autostart off');
    return;
  }
  if (sub === 'off') {
    const expected = autostartCmdLine();
    if (flags.dryRun) { console.log('[dry-run] 会删掉注册表值 ' + AUTOSTART_REG_PATH + '\\' + AUTOSTART_NAME + '（不删启动脚本），并暂停 memo 命令的自动拉起'); return; }
    const cur = readAutostartReg();
    if (!cur.ok) fail('读不到开机自启注册表值，什么也没改：' + cur.error);
    if (cur.present && cur.value !== expected) fail('注册表里的同名值（' + AUTOSTART_NAME + '）内容和预期不一样，拒绝删除（不是本工具写的）：\n  现有：' + (cur.value || '(空)') + '\n  预期：' + expected);
    if (cur.present) {
      const r = spawnSync(regExe(), ['delete', AUTOSTART_REG_PATH, '/v', AUTOSTART_NAME, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      const out2 = (((r.stderr || '') + (r.stdout || '')).trim());
      if (r.status !== 0 && !/unable to find|not find|找不到/i.test(out2)) fail('删开机自启注册表失败：' + out2);
    }
    try { writeAutoStartSettings(false); }
    catch (e) { fail('注册表已处理，但暂停开关写不了（自动拉起可能仍按旧开关）：' + (e && e.message ? e.message : e)); }
    console.log('✔ 已关闭备忘录闹钟开机自启（注册表' + (cur.present ? '值已删' : '里本来就没有这个值') + '；启动脚本保留在 ' + autostartVbsPath() + '）');
    console.log('  memo 命令的自动拉起也一并暂停（memo clock autostart on 恢复；手动 memo clock start 仍可用）');
    return;
  }
  fail('不认识的 clock autostart 子命令："' + sub + '"。用：status | on | off');
}

function cmdClock(flags, pos) {
  const sub = String(pos[0] || 'status').toLowerCase();
  if (sub === 'status' || sub === 'ls' || sub === 'show') {
    const h = clockHealth();
    if (flags.json) { console.log(JSON.stringify(h, null, 2)); return; }
    printClockStatus(h); return;
  }
  if (sub === 'start') return clockStart(flags);
  if (sub === 'stop') return clockStop(flags);
  if (sub === 'run') return clockRun(flags);
  if (sub === 'autostart' || sub === 'boot') return clockAutostart(flags, pos.slice(1));
  fail('不认识的 clock 子命令："' + sub + '"。用：status | start | stop | run | autostart [status|on|off]');
}

// ── main ───────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  const rawCmd = argv.shift();
  const { flags, pos } = parseArgs(argv);
  const cmd = rawCmd || 'help';
  if (flags.help || cmd === 'help' || cmd === '--help' || cmd === '-h' || cmd === '?') { printHelp(); return; }
  const accounts = loadAccounts();
  let guard = false;
  if (cmd === 'tick') { cmdTick(accounts, flags); guard = true; }
  else if (cmd === 'clock') return cmdClock(flags, pos);
  else if (cmd === 'add') { await cmdAdd(accounts, flags, pos); guard = true; }
  else if (cmd === 'list' || cmd === 'ls') { cmdList(accounts, flags, pos); guard = true; }
  else if (cmd === 'show') { cmdShow(accounts, flags, pos); guard = true; }
  else if (cmd === 'done' || cmd === 'check') { cmdDone(accounts, flags, pos); guard = true; }
  else if (cmd === 'rm' || cmd === 'del' || cmd === 'delete') { cmdRm(accounts, flags, pos); guard = true; }
  else if (cmd === 'retry') { cmdRetry(accounts, flags, pos); guard = true; }
  else fail('不认识的备忘录子命令："' + cmd + '"。用：add | list | show | done | rm | retry | tick | clock（help 看用法）');
  if (guard) ensureClock(flags);
}
main().catch((e) => fail(e && e.stack ? e.stack : String(e)));

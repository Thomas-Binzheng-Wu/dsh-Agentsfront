// apps/memo/settle.mjs —— 结算到期提醒；带 --to 的经 core/transport 投递（叫醒）。
// 2026-12-28 第二轮复核后的模型：
//   - deliveryId：一条备忘的稳定投递 id（add 时生成）。
//   - attemptId：每次"发起投递尝试"的 id = <deliveryId>-a<N>（队列入队用 id=attemptId，另带 deliveryId）。
//   - 回执按 deliveryId 聚合，成功（任何一次 attempt ok）是终态；失败只对"当前 attempt 的回执"生效。
//   - 手动 memo retry 置 retryRequested 一次性标志：越过 30 分钟窗口/间隔；旧尝试的失败不挡新尝试。
//   - 任何分支追加前都查队列（同 deliveryId 有待取条目就只补记，不追加）；预检失败也统一受窗口约束。
//   - 每条备忘的处理包在 try/catch 里：一条出异常不拖垮整批（如桥房间 members 坏掉，后面的本地红点照样结算）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_ROOT, AGENT_CLI } from '../../core/paths.mjs';
import {
  accountName, nowIso, readNotes, writeNotes, withNotes, readReceipts, findQueuedEntry, findHeldDelivery,
  newDeliveryId, RETRY_MS, RETRY_WINDOW_MS,
} from './lib.mjs';
import {
  COLLAB_DIR, INBOX_PATH, ROOMS_PATH, OWNER_TO_ROOM_PREFIX,
  resolveDeliveryTarget, ensureOwnerToRoom,
} from '../../core/transport.mjs';

function readAccounts() {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'accounts.json'), 'utf8'));
    return Array.isArray(doc.accounts) ? doc.accounts : null;
  } catch { return null; }
}

function readBridge() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'wechat', 'bridge.json'), 'utf8')); } catch { return null; }
}

function checkBridgeRoom(bridge) {
  let rooms;
  try { rooms = JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8')); } catch (e) { return '读不了群聊房间表：' + ROOMS_PATH + '（' + (e && e.message ? e.message : e) + '）'; }
  if (!rooms || !Array.isArray(rooms.rooms)) return '群聊房间表格式不对：' + ROOMS_PATH;
  const room = rooms.rooms.find((r) => r && r.id === bridge.collabRoom);
  if (!room) return '群聊房间表里没有房间 "' + bridge.collabRoom + '"，读不了微信机器人那一侧。';
  // 2026-12-28 第二轮复核（P1④）：members 不是数组（比如被写成对象）不要直接 .find 抛错
  if (!Array.isArray(room.members)) return '房间 "' + bridge.collabRoom + '" 的 members 不是数组，读不了微信机器人那一侧。';
  const member = room.members.find((m) => m && m.kind === 'session' && m.sessionId === bridge.wechatSessionId);
  if (!member) return '房间 "' + bridge.collabRoom + '" 里没有微信机器人会话 ' + bridge.wechatSessionId + '。';
  const alias = member.alias || member.label;
  if (alias !== bridge.collabAlias) return '房间 "' + bridge.collabRoom + '" 里微信机器人的 alias 是 "' + alias + '"，但 bridge.json 里是 "' + bridge.collabAlias + '"。';
  return null;
}

// 为一个投递尝试生成计划（不改任何文件）。attemptId 作 inbox 条目 id；deliveryId/attempt 也写进条目。
export function planReminder(note, accounts, attempt = {}, nowMs = Date.now()) {
  const target = accounts.find((a) => a.id === note.to);
  if (!target) return { error: '找不到提醒目标账号 ' + note.to };
  const ownerName = accountName(accounts, note.owner) || String(note.owner);
  const ownerAcc = accounts.find((a) => a.id === note.owner);
  const ownerIsHuman = !!(ownerAcc && ownerAcc.kind === 'owner');
  const text = String(note.text === null || note.text === undefined ? '' : note.text);
  const at = new Date(nowMs).toISOString();
  const attemptId = attempt.id || ('memo-' + note.seq + '-' + note.to + '-p' + Date.now().toString(36));
  const deliveryId = attempt.deliveryId || null;
  const attemptNo = Number(attempt.attempt) || 1;
  const extra = { deliveryId, attempt: attemptNo };
  const body = '⏰ 备忘录提醒：' + text;
  if (target.kind === 'owner') {
    const bridge = readBridge();
    if (!bridge || !bridge.collabRoom || !bridge.collabAlias || !bridge.wechatSessionId) return { error: '读不了 bridge.json：' + path.join(DATA_ROOT, 'wechat', 'bridge.json') };
    const roomErr = checkBridgeRoom(bridge);
    if (roomErr) return { error: roomErr };
    const inboxText = '@' + bridge.collabAlias + ' 【主人私聊 · ' + ownerName + '】' + body;
    return {
      kind: 'bridge', target, roomId: bridge.collabRoom,
      desc: '微信机器人会话 ' + bridge.wechatSessionId + '（→ 主人微信）',
      entry: { id: attemptId, room: bridge.collabRoom, text: inboxText, at, ...extra },
    };
  }
  const route = resolveDeliveryTarget(target);
  if (route.error) return { error: route.error };
  try {
    const r = JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8'));
    if (!r || !Array.isArray(r.rooms)) return { error: '群聊房间表格式不对：' + ROOMS_PATH };
  } catch (e) { return { error: '读不了群聊房间表：' + ROOMS_PATH }; }
  const self = note.owner === target.id;
  // 2026-12-28（白龙审查 P3）：命令里不带 '#'（PowerShell 会当注释）；主人记的提醒回程提示用 to-owner。
  const doneHint = 'node "' + AGENT_CLI + '" memo done ' + note.seq + ' --as ' + target.id;
  const hint = self
    ? '（这是你自己设的备忘录闹钟，到点了。办完：' + doneHint + '；看全部：node "' + AGENT_CLI + '" memo list --as ' + target.id + '）'
    : '（这是 Agents 前端「备忘录」的定时提醒，不是主人、也不是群聊；外层「群聊 · 私聊」是投递壳。记这条的是 ' + ownerName + '。' +
      (ownerIsHuman
        ? '回主人：node "' + AGENT_CLI + '" to-owner --as ' + target.id + ' "<回复>"'
        : '回 ' + ownerName + '：node "' + AGENT_CLI + '" dm-to ' + ownerName + ' --as ' + target.id + ' "<回复>"') +
      '；办完可 ' + doneHint + '。不要用 collab.mjs say。）';
  const inboxText = '@' + target.nickname + ' 【备忘录提醒 · 来自 ' + ownerName + '】' + body + '\n\n' + hint;
  const roomId = OWNER_TO_ROOM_PREFIX + target.id;
  return {
    kind: 'account', target, roomId, desc: route.kind + ' → ' + route.desc, member: route.member,
    entry: { id: attemptId, room: roomId, from: ownerName, text: inboxText, at, ...extra, expected: { room: roomId, account: target.id, member: route.member } },
  };
}

function parseAttemptNo(id, deliveryId) {
  if (!id || !deliveryId) return 0;
  const head = String(deliveryId) + '-a';
  if (!String(id).startsWith(head)) return 0;
  const n = Number(String(id).slice(head.length));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function settleDue({ dryRun = false, now = Date.now() } = {}) {
  const accounts = readAccounts();
  if (!accounts) return { results: [], error: '读不了账号表：' + path.join(DATA_ROOT, 'accounts.json') };
  const work = () => {
    const doc = readNotes();
    const rcRes = readReceipts();
    const receipts = rcRes.map; // deliveryId -> { ok, okReceipt, byAttempt, lastReceipt }
    const receiptsError = rcRes.error || null;
    const results = [];
    let changed = false;
    const markFailure = (note, msg, canRetry) => {
      note.lastAttemptAt = new Date(now).toISOString();
      note.lastError = msg;
      if (canRetry) note.nextAttemptAt = new Date(now + RETRY_MS).toISOString();
      else delete note.nextAttemptAt;
      changed = true;
      return !!canRetry;
    };
    for (const note of doc.notes) {
      if (!note || note.status !== 'open' || !note.at) continue;
      const due = Date.parse(note.at);
      if (!Number.isFinite(due) || due > now) continue;
      try {
        // ── 无接收人：到点只亮红点 ──
        if (!note.to) {
          if (note.firedAt) continue;
          if (dryRun) { results.push({ seq: note.seq, owner: note.owner, ok: true, dryRun: true, kind: 'red-dot-only' }); continue; }
          note.firedAt = new Date(now).toISOString();
          note.delivery = { kind: 'local', at: note.firedAt };
          delete note.lastError; delete note.nextAttemptAt; delete note.lastAttemptAt;
          changed = true;
          results.push({ seq: note.seq, owner: note.owner, ok: true, kind: 'fired' });
          continue;
        }
        // ── 带 --to 的提醒 ──
        if (!note.deliveryId && !dryRun) { note.deliveryId = newDeliveryId(note); changed = true; }
        const deliveryId = note.deliveryId || ('memo-' + note.seq + '-' + note.to + '-preview');
        const agg = receipts.get(deliveryId) || null;
        const okRec = agg && agg.ok ? (agg.okReceipt || null) : null;
        const localDispatched = !!(note.delivery && note.delivery.state === 'dispatched' && (!note.delivery.deliveryId || note.delivery.deliveryId === deliveryId));
        // 成功是终态：成功回执、或本地已持久化 dispatched（即使回执文件丢失/缺失也不回退成可重试）
        if (okRec || localDispatched) {
          const wantAttempt = okRec ? (okRec.id || note.attemptId || (note.delivery && note.delivery.attemptId) || null) : ((note.delivery && note.delivery.attemptId) || note.attemptId || null);
          const same = note.delivery && note.delivery.state === 'dispatched' && note.delivery.deliveryId === deliveryId && note.delivery.attemptId === wantAttempt;
          if (!dryRun) {
            let touched = false;
            if (!same) {
              note.delivery = { state: 'dispatched', deliveryId, attemptId: wantAttempt, room: (okRec && okRec.room) || (note.delivery && note.delivery.room) || null, receiptAt: (okRec && okRec.at) || (note.delivery && note.delivery.receiptAt) || null, recipients: okRec && okRec.recipients !== undefined ? okRec.recipients : null };
              touched = true;
            }
            if (!note.firedAt) { note.firedAt = (okRec && okRec.at) || new Date(now).toISOString(); touched = true; }
            if (note.retryRequested || note.lastError || note.nextAttemptAt || note.lastAttemptAt) { delete note.retryRequested; delete note.lastError; delete note.nextAttemptAt; delete note.lastAttemptAt; touched = true; }
            if (touched) { changed = true; if (!same) results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, kind: 'dispatched', id: deliveryId }); }
          }
          continue;
        }
        // 旧数据兼容：上个版本已入队（firedAt）但没有 attemptId → 视作一次已发过的旧尝试（未知，不自动重投）
        if (!note.attemptId && note.firedAt && !dryRun) {
          note.attempts = Math.max(1, Number(note.attempts) || 0);
          note.attemptId = deliveryId;
          note.attemptQueuedAt = note.firedAt;
          changed = true;
        }
        // 2026-12-28 第三轮复核：本地没有 attemptId 但有回执（比如入队后 notes 保存失败）→ 先对账，把回执的 attemptId 认回来，
        // 不能把已有的 unknown/failed 回执当“首次发送”再追加一次。
        let attemptIdNow = note.attemptId || null;
        let attemptQueuedNow = note.attemptQueuedAt || null;
        if (!attemptIdNow && agg && agg.lastReceipt && agg.lastReceipt.id) {
          attemptIdNow = String(agg.lastReceipt.id);
          attemptQueuedNow = agg.lastReceipt.at || nowIso();
          if (!dryRun) {
            note.attemptId = attemptIdNow;
            note.attempts = Math.max(Number(note.attempts) || 0, parseAttemptNo(attemptIdNow, deliveryId) || 1);
            note.attemptQueuedAt = attemptQueuedNow;
            if (!note.firedAt) note.firedAt = attemptQueuedNow;
            changed = true;
          }
        }
        // 1) 任何分支追加前先查队列：同 deliveryId 还有待取条目 → 只补记/等它，不追加（并清掉遗留的 retryRequested）
        const queued = findQueuedEntry(deliveryId);
        if (queued) {
          const qid = queued.id || deliveryId;
          if (!dryRun) {
            let c = false;
            if (note.attemptId !== qid) { note.attemptId = qid; note.attempts = Math.max(Number(note.attempts) || 0, parseAttemptNo(qid, deliveryId) || 0); c = true; }
            if (!note.attemptQueuedAt) { note.attemptQueuedAt = nowIso(); c = true; }
            if (!note.firedAt) { note.firedAt = note.attemptQueuedAt; c = true; }
            if (note.retryRequested) { delete note.retryRequested; c = true; } // 遗留标记：队列里已有待取尝试，标记作废
            if (!note.delivery || note.delivery.state !== 'queued' || note.delivery.attemptId !== qid) {
              note.delivery = { state: 'queued', deliveryId, attemptId: qid, room: queued.room || null, queuedAt: note.attemptQueuedAt };
              c = true;
            }
            if (c) { changed = true; results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, kind: 'queued', id: qid, recovered: true }); }
          }
          continue;
        }
        // 2) 判定现状 → 决定是否开（或复用）一次 attempt
        const windowOk = (now - due) <= RETRY_WINDOW_MS;
        const canScheduleRetry = (now + RETRY_MS) <= (due + RETRY_WINDOW_MS); // 下一次 5 分钟后的重试是否仍在 30 分钟窗口内
        const retryFlag = !!note.retryRequested;
        const cur = (attemptIdNow && agg && agg.byAttempt) ? (agg.byAttempt.get(String(attemptIdNow)) || null) : null;
        const attemptPending = !!(attemptIdNow && !attemptQueuedNow); // 分配过但还没入过队（预检/入队失败）
        const queuedNoResult = !!(attemptIdNow && attemptQueuedNow);  // 入过队、队列里已没有、也没这次回执
        const spaced = !(note.nextAttemptAt && Date.parse(note.nextAttemptAt) > now);
        let action = null;
        const heldQueueItem = findHeldDelivery(deliveryId, attemptIdNow || note.attemptId || null);
        const heldRec = (cur && !cur.ok && (cur.held === true || cur.reason === 'held')) ? cur : null;
        if (heldQueueItem || heldRec) {
          // 收件人工作中/仍在暂存队列（含释放失败保留的项）：不记失败、不排重试、不开新 attempt（手动 retry 标记也先放过）
          const heldText = heldQueueItem
            ? (heldQueueItem.status === 'failed' ? '消息仍在暂存队列（上次释放失败，等下一周期/人工处理；不自动重试）' : '收件人工作中，消息暂存在队列（回到空闲后送进对话；不自动重试）')
            : '收件人工作中，消息已暂存（回到空闲后送进对话；不自动重试）';
          const heldAt = (heldRec && heldRec.at) || (heldQueueItem && (heldQueueItem.heldAt || heldQueueItem.at)) || null;
          const heldRoom = (heldRec && heldRec.room) || (heldQueueItem && heldQueueItem.room) || null;
          if (!dryRun) {
            const fresh = !(note.delivery && note.delivery.state === 'held' && note.delivery.attemptId === attemptIdNow && note.lastReceiptAt === heldAt);
            if (fresh) {
              note.delivery = { state: 'held', deliveryId, attemptId: attemptIdNow, room: heldRoom, receiptAt: heldAt, reason: heldText };
              note.lastError = heldText;
              note.lastReceiptAt = heldAt;
              delete note.nextAttemptAt;
              changed = true;
              results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, kind: 'held', id: deliveryId, willRetry: false, error: heldText });
            }
          } else {
            results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, dryRun: true, kind: 'held', id: deliveryId });
          }
          continue;
        }
        if (cur && cur.unknown) {
          // 状态未知：记录（不自动重投）；手动 retry 才新开 attempt
          const fresh = !(note.delivery && note.delivery.state === 'unknown' && note.delivery.attemptId === attemptIdNow && note.lastReceiptAt === (cur.at || null));
          if (!dryRun && fresh) {
            const reason = cur.error || cur.reason || '投递状态未知';
            note.delivery = { state: 'unknown', deliveryId, attemptId: attemptIdNow, room: cur.room || null, receiptAt: cur.at || null, reason };
            note.lastError = reason;
            note.lastReceiptAt = cur.at || null;
            delete note.nextAttemptAt;
            changed = true;
            results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: false, kind: 'unknown', error: reason, willRetry: false });
            if (!retryFlag) continue;
          }
          if (retryFlag) action = 'new-attempt';
        } else if (cur) {
          // 当前 attempt 的确定失败：新到的失败回执先记录并排 5 分钟后的重试；到点才重试（手动 retry 标志直接越过）
          const fresh = !(note.delivery && note.delivery.state === 'failed' && note.delivery.attemptId === attemptIdNow && note.lastReceiptAt === (cur.at || null));
          if (fresh) {
            if (!dryRun) {
              const reason = cur.error || cur.reason || '投递失败';
              note.delivery = { state: 'failed', deliveryId, attemptId: attemptIdNow, room: cur.room || null, receiptAt: cur.at || null, reason };
              note.lastError = reason;
              note.lastReceiptAt = cur.at || null;
              if (canScheduleRetry) note.nextAttemptAt = new Date(now + RETRY_MS).toISOString();
              else delete note.nextAttemptAt;
              changed = true;
              results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: false, kind: 'failed', error: reason, willRetry: canScheduleRetry });
            }
            if (!retryFlag) continue;
            action = 'new-attempt';
          } else if (retryFlag || (windowOk && note.nextAttemptAt && Date.parse(note.nextAttemptAt) <= now)) action = 'new-attempt';
        } else if (attemptPending) {
          if (retryFlag) action = 'reuse-attempt';
          else if (note.lastError) {
            if (windowOk && note.nextAttemptAt && Date.parse(note.nextAttemptAt) <= now) action = 'reuse-attempt';
          } else {
            // 2026-12-28 第四轮复核：attempt 已落盘但没入队、也没 lastError/nextAttemptAt（准备后中断、没有证据）
            // → 不确定，不盲目补发；提示人工 memo retry
            if (!dryRun && !(note.delivery && note.delivery.state === 'uncertain' && note.delivery.attemptId === attemptIdNow)) {
              note.delivery = { state: 'uncertain', deliveryId, attemptId: attemptIdNow, reason: 'attempt 已分配但未入队（可能中断）；没有入队证据，不自动补发' };
              changed = true;
              results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: false, kind: 'uncertain', error: '结果不确定：上次尝试在入队前中断（没有入队证据）；不自动补发，可 memo retry', willRetry: false });
            }
          }
        } else if (queuedNoResult) {
          if (retryFlag) action = 'new-attempt';
        } else {
          // 第一次投递：即使因关机晚到超过窗口，也应当投（窗口只约束自动重试）
          action = 'new-attempt';
        }
        if (!action) continue;
        // 3) 计划
        const curMaxNo = Math.max(Number(note.attempts) || 0, parseAttemptNo(attemptIdNow, deliveryId) || 0);
        const attemptNo = action === 'reuse-attempt' ? (parseAttemptNo(attemptIdNow, deliveryId) || Math.max(1, Number(note.attempts) || 1)) : (curMaxNo + 1);
        const attemptId = action === 'reuse-attempt' ? attemptIdNow : (deliveryId + '-a' + attemptNo);
        // 2026-12-28 第五轮复核：每次进入准备阶段（含复用）先消费手动标志、清旧失败/计划/旧尝试状态，
        // 持久化「preparing + attemptId」。准备后中断、恢复时无队列无回执且无 lastError/nextAttemptAt → 转 uncertain，不自动追加。
        if (!dryRun) {
          note.attempts = Math.max(Number(note.attempts) || 0, attemptNo);
          note.attemptId = attemptId;
          note.attemptQueuedAt = null;
          note.retryRequested = false;
          delete note.lastError; delete note.nextAttemptAt; delete note.lastAttemptAt; delete note.lastReceiptAt;
          note.delivery = { state: 'preparing', deliveryId, attemptId, attempt: attemptNo };
          writeNotes(doc);
          changed = false;
        }
        let plan;
        try { plan = planReminder(note, accounts, { id: attemptId, deliveryId, attempt: attemptNo }, now); }
        catch (e) { plan = { error: '构造投递计划出错：' + (e && e.message ? e.message : String(e)) }; }
        if (plan.error) {
          if (!dryRun) {
            note.attempts = Math.max(Number(note.attempts) || 0, attemptNo);
            note.attemptId = attemptId;          // 复用同一个 attempt 直到成功入队
            note.attemptQueuedAt = null;
            note.retryRequested = false;
            const willRetry = markFailure(note, plan.error, canScheduleRetry);
            results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: false, error: plan.error, willRetry });
          } else {
            results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: false, error: plan.error, dryRun: true });
          }
          continue;
        }
        if (dryRun) {
          results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, dryRun: true, kind: (attemptNo > 1 || action === 'reuse-attempt') ? 'would-retry' : 'would-queue', plan });
          continue;
        }
        // 追加前再查一次队列（任何分支都不重复追加）
        const queued2 = findQueuedEntry(deliveryId);
        if (queued2) {
          const qid2 = queued2.id || deliveryId;
          note.attemptId = qid2; note.attempts = Math.max(Number(note.attempts) || 0, parseAttemptNo(qid2, deliveryId) || 0);
          note.attemptQueuedAt = note.attemptQueuedAt || nowIso();
          note.firedAt = note.firedAt || note.attemptQueuedAt;
          note.delivery = { state: 'queued', deliveryId, attemptId: qid2, room: queued2.room || null, queuedAt: note.attemptQueuedAt };
          delete note.lastError; delete note.nextAttemptAt; delete note.lastAttemptAt;
          changed = true;
          results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, kind: 'queued', id: qid2, recovered: true });
          continue;
        }
        try {
          if (plan.kind === 'account') ensureOwnerToRoom(plan.target, plan.member);
          fs.mkdirSync(COLLAB_DIR, { recursive: true });
          fs.appendFileSync(INBOX_PATH, JSON.stringify(plan.entry) + '\n');
          note.attempts = Math.max(Number(note.attempts) || 0, attemptNo);
          note.attemptId = attemptId;
          note.attemptQueuedAt = new Date(now).toISOString();
          note.firedAt = note.firedAt || note.attemptQueuedAt;
          note.retryRequested = false;
          note.delivery = { state: 'queued', deliveryId, attemptId, room: plan.roomId, queuedAt: note.attemptQueuedAt, attempt: attemptNo };
          delete note.lastError; delete note.lastAttemptAt; delete note.nextAttemptAt;
          changed = true;
          results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: true, kind: attemptNo > 1 ? 'retry-queued' : 'queued', room: plan.roomId, entryId: attemptId });
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          note.attempts = Math.max(Number(note.attempts) || 0, attemptNo);
          note.attemptId = attemptId;
          note.attemptQueuedAt = null;
          note.retryRequested = false;
          const willRetry = markFailure(note, msg, canScheduleRetry);
          results.push({ seq: note.seq, owner: note.owner, to: note.to, ok: false, error: msg, willRetry });
        }
      } catch (e) {
        // 2026-12-28 第二轮复核（P1④）：单条出异常不拖垮整批
        results.push({ seq: note.seq, owner: note.owner, to: note.to || null, ok: false, error: '内部错误：' + (e && e.message ? e.message : String(e)) });
      }
    }
    if (changed) writeNotes(doc);
    return { results, receiptsError };
  };
  if (dryRun) {
    try { return work(); } catch (e) { return { results: [], error: e && e.message ? e.message : String(e) }; }
  }
  try { return withNotes(work); } catch (e) { return { results: [], error: e && e.message ? e.message : String(e) }; }
}

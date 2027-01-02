#!/usr/bin/env node
// apps/memo/clock.mjs —— 备忘录的常驻闹钟：每 15 秒先生成到期的周期提醒 schedule，再结算到期提醒；单实例（clock.lock 实例锁）；每次 tick 写心跳。
import fs from 'node:fs';
import path from 'node:path';
import {
  MEMO_DIR, CLOCK_PID_PATH, CLOCK_STATE_PATH, CLOCK_LOG_PATH, CLOCK_LOCK_DIR,
  nowIso, readClockPid, acquireLock, releaseLock, readLockOwner, readLockCleanup, pidAlive,
} from './lib.mjs';
import { settleDue } from './settle.mjs';
import { tickSchedules } from '../schedule/lib.mjs';
import { flushQuietQueueIfDue } from '../wechat/quiet.mjs';
import { sweepNotify } from '../notify/lib.mjs';

const INTERVAL = Math.max(1000, Number(process.env.MEMO_TICK_MS) || 15000);
fs.mkdirSync(MEMO_DIR, { recursive: true });

function log(msg) {
  try {
    if (fs.existsSync(CLOCK_LOG_PATH) && fs.statSync(CLOCK_LOG_PATH).size > 512 * 1024) {
      try { fs.renameSync(CLOCK_LOG_PATH, CLOCK_LOG_PATH + '.1'); } catch { }
    }
    fs.appendFileSync(CLOCK_LOG_PATH, '[' + nowIso() + '] ' + msg + '\n');
  } catch { }
}

function writeState(patch) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(CLOCK_STATE_PATH, 'utf8')); } catch { }
  const next = { ...st, ...patch };
  try {
    const tmp = CLOCK_STATE_PATH + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(tmp, CLOCK_STATE_PATH);
  } catch { }
}

// 2026-12-28（白龙审查 P2-6）：实例锁由守护进程自己原子获取（clock.lock 目录，owner.json 带 pid/token）。
const token = acquireLock(CLOCK_LOCK_DIR, 0);
if (!token) {
  // 第五轮复核：只有确实有活进程持有锁才是「已经在跑」；拿不到锁的其他原因必须报错退出（非 0）
  const owner = readLockOwner(CLOCK_LOCK_DIR);
  if (owner && Number(owner.pid) && Number(owner.pid) !== process.pid && pidAlive(Number(owner.pid))) {
    console.error('备忘录闹钟已经在跑了（pid ' + owner.pid + '）。');
    process.exit(0);
  }
  const alertFile = path.join(CLOCK_LOCK_DIR, 'alert.txt');
  const hasAlert = fs.existsSync(alertFile);
  const cleanup = readLockCleanup(CLOCK_LOCK_DIR);
  // 第六轮复核建议：区分「另一个进程正在回收/启动，暂未取得锁」与「陈旧 cleanup/异常」，不放宽互斥
  if (cleanup && Number(cleanup.pid) && pidAlive(Number(cleanup.pid))) {
    console.error('备忘录闹钟暂未取得锁：另一个进程正在回收/启动（cleanup pid ' + cleanup.pid + '）；稍后再看 memo clock status。');
    process.exit(1);
  }
  if (cleanup && Number(cleanup.pid) && !pidAlive(Number(cleanup.pid))) {
    console.error('备忘录闹钟启动失败：clock.lock 里有陈旧 cleanup 标记（pid ' + cleanup.pid + ' 已死）；保守策略不自动清理，' + (hasAlert ? '看 ' + alertFile + '，' : '') + '确认没有写方运行后手动删掉 ' + path.join(CLOCK_LOCK_DIR, 'cleanup') + '。');
    process.exit(1);
  }
  if (owner && Number(owner.pid) && !pidAlive(Number(owner.pid))) {
    console.error('备忘录闹钟暂未取得锁：旧 owner（pid ' + owner.pid + ' 已死）还没被回收（另一个进程可能正在启动）；稍后再看 memo clock status。');
    process.exit(1);
  }
  console.error('备忘录闹钟启动失败：拿不到 clock.lock（' + (owner ? 'owner pid=' + owner.pid + ' 状态异常' : 'owner 不可读或锁状态异常') + '）。' + (hasAlert ? '看 ' + alertFile : ''));
  process.exit(1);
}
fs.writeFileSync(CLOCK_PID_PATH, String(process.pid));
const startedAt = nowIso();
let ticks = 0;
writeState({ pid: process.pid, running: true, startedAt, intervalMs: INTERVAL, ticks: 0, lastTickAt: null, lastTickResults: 0, lastTickError: null });
log('clock start pid=' + process.pid + ' interval=' + INTERVAL + 'ms');

let cleaned = false;
function cleanup() {
  if (cleaned) return; cleaned = true;
  try { if (readClockPid() === process.pid) fs.rmSync(CLOCK_PID_PATH, { force: true }); } catch { }
  writeState({ running: false, stoppedAt: nowIso() });
  releaseLock(CLOCK_LOCK_DIR, token);
  log('clock stop pid=' + process.pid);
}
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('exit', () => {
  try { if (readClockPid() === process.pid) fs.rmSync(CLOCK_PID_PATH, { force: true }); } catch { }
  releaseLock(CLOCK_LOCK_DIR, token);
});

let flushingQuiet = false;
let nextQuietFlushAt = 0;
function tick() {
  ticks += 1;
  // 先让周期提醒 schedule 生成到期的普通备忘录，再由原来的 settleDue 统一结算（保持旧备忘路径不变）。
  let schedOut;
  try { schedOut = tickSchedules(); } catch (e) { schedOut = { results: [], error: e && e.message ? e.message : String(e) }; }
  const schedResults = schedOut.results || [];
  if (schedOut.error) log('schedule tick error: ' + schedOut.error);
  for (const r of schedResults) {
    if (r.ok) log('schedule #' + r.scheduleSeq + ' -> memo #' + r.memoSeq + (r.skipped ? ' skipped=' + r.skipped : '') + (r.recovered ? ' recovered' : ''));
    else log('schedule failed #' + r.scheduleSeq + ': ' + r.error);
  }
  let out;
  try { out = settleDue(); } catch (e) { out = { results: [], error: e && e.message ? e.message : String(e) }; }
  const results = out.results || [];
  if (out.error) log('tick error: ' + out.error);
  for (const r of results) {
    if (r.ok) log((r.kind || 'ok') + ' #' + r.seq + ' owner=' + r.owner + (r.to ? ' -> ' + r.to : '') + (r.room ? ' (room ' + r.room + ')' : '') + (r.entryId ? ' id=' + r.entryId : ''));
    else log('failed #' + r.seq + ' owner=' + r.owner + (r.to ? ' -> ' + r.to : '') + ': ' + r.error);
  }
  // 微信静默队列补发：非静默窗口内有排队消息就合并发（失败 60 秒后再试，不每 15 秒狂试）
  // v0.3.0 第二步：通知补查（清过期/更新打开唤醒/恢复明确未投递/空闲后补唤醒）；独立检查，出错不影响备忘录
  try {
    const nout = sweepNotify();
    const interesting = (nout.results || []).filter((r) => r.action !== 'deferred');
    if (interesting.length) log('notify sweep: ' + interesting.map((r) => r.account + ':' + r.action + (r.wakeId ? ' ' + r.wakeId : '') + (r.error ? ' (' + r.error + ')' : '')).join(' | '));
  } catch (e) { log('notify sweep error: ' + (e && e.message ? e.message : String(e))); }
  if (!flushingQuiet && Date.now() >= nextQuietFlushAt) {
    flushingQuiet = true;
    flushQuietQueueIfDue().then((r) => {
      if (r && r.flushed) log('quiet flush: ' + r.count + ' msgs' + (r.warnings && r.warnings.length ? ' | warnings: ' + r.warnings.join('; ') : '') + (r.failures && r.failures.length ? ' | failures: ' + r.failures.join('; ') : ''));
      else if (r && r.quotaAnomaly) { nextQuietFlushAt = Date.now() + 60000; if (r.quotaJustSet) log('quiet quota anomaly（人工复核）: ' + r.error); }
      else if (r && r.quotaPaused) { nextQuietFlushAt = Date.now() + 60000; if (r.quotaJustSet) log('quiet quota wait（等新来信）: ' + r.error); }
      else if (r && r.error) { nextQuietFlushAt = Date.now() + 60000; log('quiet flush error: ' + r.error); }
      if (r && r.flushed && r.failures && r.failures.length) nextQuietFlushAt = Date.now() + 60000;
    }).catch((e) => { nextQuietFlushAt = Date.now() + 60000; log('quiet flush error: ' + (e && e.message ? e.message : String(e))); }).finally(() => { flushingQuiet = false; });
  }
  writeState({ pid: process.pid, running: true, startedAt, ticks, lastTickAt: nowIso(), lastTickResults: results.length, lastTickError: out.error || null, lastScheduleResults: schedResults.length, lastScheduleError: schedOut.error || null });
}

tick();
setInterval(tick, INTERVAL);

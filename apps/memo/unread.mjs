// apps/memo/unread.mjs —— 备忘录未读：到点未完成（和我有关）的条数 + 闹钟没在跑时的警告。
// 只读文件；不叫醒任何人、不启动任何进程。
import { readNotes, clockHealth } from './lib.mjs';

export function dueNotes(accountId, now = Date.now()) {
  let notes = [];
  try { notes = readNotes().notes; } catch { return []; }
  return notes.filter((n) => n && n.status === 'open' && n.at && Date.parse(n.at) <= now && (n.owner === accountId || n.to === accountId));
}

export default function unread({ accountId }) {
  let notes;
  try { notes = readNotes().notes; }
  catch (e) {
    return { count: 1, lines: ['备忘录 · 数据读不了或格式不对，未读没法算（先别写；memo list 看详情）'] };
  }
  const now = Date.now();
  const mine = notes.filter((n) => n && n.status === 'open' && n.at && (n.owner === accountId || n.to === accountId));
  const due = mine.filter((n) => Date.parse(n.at) <= now);
  const future = mine.filter((n) => Date.parse(n.at) > now);
  const lines = [];
  let count = due.length;
  if (due.length) lines.push('备忘录 · 到点 ' + due.length + ' 条（memo list 看；done <编号> 销掉）');
  const h = clockHealth(now);
  if (!h.fresh) {
    // 只提醒“还需要 clock 去发”的（没 firedAt，或投递失败等着重试）；已 fired 的只是到点待完成，不算“不会主动响”
    const need = mine.filter((n) => !n.firedAt || n.retryRequested || (n.lastError && n.nextAttemptAt));
    if (need.length) {
      lines.push('备忘录 · 闹钟没在跑：' + need.length + ' 条定时提醒不会主动响（memo clock start）');
      count = due.length + future.filter((n) => !n.firedAt || n.retryRequested || (n.lastError && n.nextAttemptAt)).length;
    }
  }
  return { count, lines };
}

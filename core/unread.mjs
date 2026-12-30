// core/unread.mjs —— 未读汇总：按 app 收集。
// 每个 app 可以在 app.json 里配 "unread": "unread.mjs"，模块默认导出 unread({ accounts, accountId }) → { count, lines }。
// 只读文件；不写 inbox、不叫醒任何人。某个 app 出错不影响别的 app。
import { pathToFileURL } from 'node:url';
import { listApps } from './apps.mjs';

export async function collectUnread(accounts, accountId) {
  const apps = listApps();
  const lines = [];
  const details = [];
  let total = 0;
  for (const app of apps) {
    if (!app.unread) continue;
    try {
      const mod = await import(pathToFileURL(app.unread).href);
      const fn = mod.default || mod.unread;
      if (typeof fn !== 'function') continue;
      const res = await fn({ accounts, accountId });
      if (res && Number(res.count) > 0) {
        const count = Number(res.count) || 0;
        total += count;
        for (const l of res.lines || []) lines.push(String(l));
        details.push({ app: app.id, count });
      }
    } catch { /* app 的未读坏了不能拖垮 status */ }
  }
  return { total, lines, details };
}

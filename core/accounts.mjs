// 身份：accounts.json + 按目录/--as 认人。
import fs from 'node:fs';
import path from 'node:path';
import { ACCOUNTS_PATH } from './paths.mjs';

export function fail(msg) { console.error(String(msg)); process.exit(1); }

export function readJsonFile(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail('读不了' + (what || '文件') + '：' + file + '\n  ' + (e && e.message ? e.message : e)); }
}

export function loadAccounts() {
  const doc = readJsonFile(ACCOUNTS_PATH, '账号表');
  if (!doc || !Array.isArray(doc.accounts)) fail('账号表格式不对（要 {"accounts":[...]}）：' + ACCOUNTS_PATH);
  return doc.accounts;
}

export function normPath(p) { return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase(); }

export function whoAmI(accountsList) {
  const cwd = normPath(process.cwd());
  let best = null;
  let bestLen = -1;
  for (const a of accountsList) {
    if (!a.workspace) continue;
    const ws = normPath(a.workspace);
    if (cwd === ws || cwd.startsWith(ws + path.sep)) {
      if (ws.length > bestLen) { best = a; bestLen = ws.length; }
    }
  }
  return best;
}

export function findAccount(accountsList, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return null;
  return accountsList.find((a) => String(a.id).toLowerCase() === q
    || String(a.nickname || '').toLowerCase() === q
    || (Array.isArray(a.aliases) && a.aliases.some((x) => String(x).toLowerCase() === q))) || null;
}

// core/apps.mjs —— app 自动发现：apps/<目录>/app.json 就是一个 app。
import fs from 'node:fs';
import path from 'node:path';
import { APPS_DIR } from './paths.mjs';

export function listApps() {
  let entries = [];
  try { entries = fs.readdirSync(APPS_DIR, { withFileTypes: true }); } catch { return []; }
  const apps = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(APPS_DIR, e.name);
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, 'app.json'), 'utf8')); } catch { continue; }
    if (!m || typeof m !== 'object' || !m.id) continue;
    apps.push({
      id: String(m.id),
      title: String(m.title || m.id),
      summary: String(m.summary || ''),
      help: Array.isArray(m.help) ? m.help.map(String) : [],
      aliases: Array.isArray(m.aliases) ? m.aliases.map(String) : [],
      default: m.default === true,
      dir,
      entry: m.entry ? path.join(dir, String(m.entry)) : null,
      unread: m.unread ? path.join(dir, String(m.unread)) : null,
    });
  }
  apps.sort((a, b) => a.id.localeCompare(b.id));
  return apps;
}

export function findApp(idOrAlias) {
  const q = String(idOrAlias ?? '').trim().toLowerCase();
  if (!q) return null;
  return listApps().find((a) => a.id.toLowerCase() === q || a.aliases.some((x) => x.toLowerCase() === q)) || null;
}

export function defaultApp() {
  return listApps().find((a) => a.default) || null;
}

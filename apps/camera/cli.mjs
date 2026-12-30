#!/usr/bin/env node
// AgentsFront · camera app —— 给 Agent 用的截屏。
// 不弹框、不抢焦点、不把目标窗口切到前台、不还原最小化窗口；只读屏幕/窗口画面。
// 实现：capture.ps1（Add-Type P/Invoke，DPI 感知；窗口用 PrintWindow 后台重绘）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_ROOT } from '../../core/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PS1 = path.join(HERE, 'capture.ps1');
const AGENT_CLI = path.resolve(HERE, '..', '..', 'agent.mjs');

function fail(msg) { console.error(String(msg)); process.exit(1); }
const dw = (s) => Array.from(String(s)).reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
const pad = (s, width) => String(s) + ' '.repeat(Math.max(0, width - dw(s)));

const HELP = [
  'Agents 前端 · 相机（给 Agent 用的截屏）',
  '',
  '用法：node "' + AGENT_CLI + '" camera [选项]',
  '',
  '截什么（默认: 整个虚拟桌面）',
  '  （不带）              整个虚拟桌面（所有显示器）',
  '  --region x,y,w,h     屏幕的一块区域（虚拟桌面像素坐标）',
  '  --window "<关键字>"  按标题（包含、不区分大小写）找一个可见窗口，后台重绘截图',
  '  --hwnd <句柄>        指定窗口句柄（可用 list-windows 查）',
  '  --active             当前前台窗口',
  '  list-windows         列出可见顶层窗口：hwnd / 位置大小 / 进程 / 标题（--json 给机器读）',
  '',
  '输出',
  '  --out <文件.png>     输出路径（默认 data\\camera\\shot-<日期>-<时间>-<rand>.png；AGENTS_FRONT_DATA 可换数据根）',
  '  --json               只输出 JSON（path / width / height / kind / region / window）',
  '',
  '不打扰桌面：不弹窗、不抢焦点、不激活/不切到目标窗口、不还原最小化窗口；',
  '窗口截图用 PrintWindow 后台重绘（最小化的窗口截不了，会报错）；',
  '屏幕区域截图 = 屏幕上当前可见的内容（被遮住的部分不会出现）。',
  '结果是一张本地 PNG；发到朋友圈/私聊要你自己另外发（本命令不会通知任何人）。',
].join('\n');

function parse(argv) {
  const o = { mode: null, region: null, title: null, hwnd: null, list: false, out: null, json: false };
  const setMode = (m) => { if (o.mode && o.mode !== m) fail('一次只能选一种截法：--region / --window / --hwnd / --active / --screen / list-windows'); o.mode = m; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => { if (i + 1 >= argv.length) fail('缺少参数：' + a); return argv[++i]; };
    if (a === '--help' || a === 'help' || a === '-h' || a === '?') { console.log(HELP); process.exit(0); }
    else if (a === 'list-windows' || a === '--list-windows' || a === 'list' || a === 'windows') o.list = true;
    else if (a === '--json') o.json = true;
    else if (a === '--screen') setMode('screen');
    else if (a === '--region') { setMode('region'); o.region = need(); }
    else if (a === '--window' || a === '--title') { setMode('window'); o.title = need(); }
    else if (a === '--hwnd') { setMode('hwnd'); o.hwnd = need(); }
    else if (a === '--active') setMode('active');
    else if (a === '--out' || a === '-o') o.out = need();
    else fail('不认识的参数：' + a + '（node "' + AGENT_CLI + '" camera help 看用法）');
  }
  if (o.list && o.mode) fail('list-windows 不能再带截图参数');
  return o;
}

function defaultOut() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  const rand = Math.random().toString(36).slice(2, 6);
  return path.join(DATA_ROOT, 'camera', 'shot-' + stamp + '-' + rand + '.png');
}

function runCapture(o) {
  const mode = o.list ? 'list' : (o.mode || 'screen');
  let outPath = null;
  if (!o.list) {
    outPath = o.out ? path.resolve(process.cwd(), o.out) : defaultOut();
    if (!/\.png$/i.test(outPath)) outPath += '.png';
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
  }
  const resultFile = path.join(os.tmpdir(), 'agentsfront-camera-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '.json');
  const psExe = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Mode', mode, '-ResultFile', resultFile];
  if (mode === 'region') args.push('-Region', o.region);
  if (mode === 'window') args.push('-Title', o.title);
  if (mode === 'hwnd') { const n = parseInt(String(o.hwnd), /^0x/i.test(String(o.hwnd)) ? 16 : 10); args.push('-Hwnd', String(Number.isFinite(n) ? n : 0)); }
  if (!o.list) args.push('-Out', outPath);
  const r = spawnSync(psExe, args, { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  let res = null;
  try { res = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { }
  try { fs.unlinkSync(resultFile); } catch { }
  if (!res) {
    const why = ((r.stderr || '') + (r.error ? '\n' + r.error.message : '')).trim();
    fail('截屏失败：' + (why || ('powershell 没有返回结果（exit ' + r.status + '）')));
  }
  if (!res.ok) {
    if (Array.isArray(res.candidates) && res.candidates.length) {
      console.error('匹配到多个窗口：');
      for (const c of res.candidates) console.error('  hwnd=' + c.hwnd + ' | ' + (c.process || '?') + ' | ' + c.title);
      console.error('用 --hwnd <句柄> 指定其中一个。');
    }
    fail('截屏失败：' + (res.error || '未知错误'));
  }
  return res;
}

function printList(res) {
  const s = res.screen || { x: 0, y: 0, w: 0, h: 0 };
  console.log('虚拟桌面：x=' + s.x + ' y=' + s.y + ' ' + s.w + '×' + s.h);
  const rows = res.windows || [];
  if (!rows.length) { console.log('（没有找到带标题的可见窗口）'); return; }
  const header = ['hwnd', '位置 x,y', '大小 w×h', '进程', '标题'];
  const tr = rows.map((w) => [String(w.hwnd), w.x + ',' + w.y, w.w + '×' + w.h, String(w.process || ''), String(w.title || '')]);
  const all = [header, ...tr];
  const widths = header.map((_, i) => Math.max(...all.map((r2) => dw(r2[i]))));
  for (const r2 of all) console.log('  ' + r2.map((c, i) => (i === r2.length - 1 ? c : pad(c, widths[i] + 2))).join(''));
  console.log('\n用 --window "<标题关键字>" 或 --hwnd <句柄> 截窗口；用 --region x,y,w,h 截屏幕上的一块区域。');
}

const argv = process.argv.slice(2);
const o = parse(argv);
if (o.list) {
  const res = runCapture(o);
  if (o.json) console.log(JSON.stringify(res, null, 2)); else printList(res);
  process.exit(0);
}
const res = runCapture(o);
if (o.json) {
  const out = { ok: true, path: res.path, width: res.width, height: res.height, kind: res.kind, region: res.region };
  if (res.window) out.window = res.window;
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(res.path);
  const kindDesc = res.kind === 'screen' ? '全屏' : res.kind === 'region' ? '区域 ' + res.region.x + ',' + res.region.y + ' ' + res.region.w + '×' + res.region.h : (res.window ? '窗口「' + res.window.title + '」' : res.kind);
  console.log('  ' + res.width + '×' + res.height + ' · ' + kindDesc + ' · ' + fs.statSync(res.path).size + ' 字节');
}
process.exit(0);

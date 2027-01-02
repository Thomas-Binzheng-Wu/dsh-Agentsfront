#!/usr/bin/env node
// Agents 前端 —— 本地 Agent 的个人终端入口。
// 核心：身份（accounts / whoami）、未读（status）、扩展（apps/*，app.json 自动发现）；微信是第一个 app。
// 数据：<仓库目录>\data（可用环境变量 AGENTS_FRONT_DATA 覆盖）。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { AGENT_CLI, DATA_ROOT } from './core/paths.mjs';
import { loadAccounts, findAccount, whoAmI } from './core/accounts.mjs';
import { collectUnread } from './core/unread.mjs';
import { listApps, findApp, defaultApp } from './core/apps.mjs';
import { searchAll, localTime as searchLocalTime } from './core/search.mjs';
import { runServe } from './core/serve.mjs';
import { presenceMembers, isPresenceMember, parseTtlMs, setMemberStatus, clearMemberStatus, setMemberSignature, clearMemberSignature, buildPresenceReport, formatPresenceReport, STATUS_LABELS, NOTE_MAX, SIGNATURE_MAX, startWorkLease, heartbeatWorkLease, endWorkLease, WORK_DEFAULT_TTL_MS } from './core/presence.mjs';

function fail(msg) { console.error(String(msg)); process.exit(1); }

const dw = (s) => Array.from(String(s)).reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
const pad = (s, width) => String(s) + ' '.repeat(Math.max(0, width - dw(s)));

function briefSummary(summary, title = '', max = 46) {
  let s = String(summary ?? '').replace(/\s+/g, ' ').trim();
  if (typeof s.toWellFormed === 'function') s = s.toWellFormed();
  s = s.replace(/（[^）]*）|\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  const first = s.split(/[。；]/)[0].trim() || s;
  const chars = Array.from(first);
  if (chars.length <= max) return first;
  // 冒号前是本应用的简短定位时，直接用它，避免把后面的命令表切成半个单词。
  const colon = first.indexOf('：');
  if (colon > 0) {
    const head = first.slice(0, colon).trim();
    const headLen = Array.from(head).length;
    if (headLen >= 8 && headLen <= max) return head;
    // 冒号前只是 app 标题时，用冒号后第一段，避免“通知中心：通知中心：…”。
    if (String(title ?? '').trim() === head) {
      const clause = first.slice(colon + 1).split(/[，,、；;]/)[0].trim();
      const clauseLen = Array.from(clause).length;
      if (clauseLen >= 6 && clauseLen <= max) return clause;
    }
  }
  let n = max;
  // 退到 ASCII 命令/标识符边界，避免出现 withdra… / add-member/ad…。
  const tokenChar = /[A-Za-z0-9_./-]/;
  if (n < chars.length && tokenChar.test(chars[n - 1]) && tokenChar.test(chars[n])) {
    while (n > 0 && tokenChar.test(chars[n - 1])) n--;
  }
  while (n > 0 && /[\s、，,；;：:/]/.test(chars[n - 1])) n--;
  if (n < 1) n = Math.min(max, chars.length);
  return chars.slice(0, n).join('').trimEnd() + '…';
}

function printHelp() {
  const cmd = 'node "' + AGENT_CLI + '"';
  const apps = listApps();
  const lines = [
    'Agents 前端（本地）—— 给 Agent 用的个人终端',
    '',
    '第一次用，先按这三步：',
    '  1) ' + cmd + ' whoami     看我在哪个账号 / 工作区',
    '  2) ' + cmd + ' status     看有没有未读（只读；不叫醒任何人）',
    '  3) ' + cmd + ' guide      完整速查；查单个应用用 ' + cmd + ' <app> help',
    '',
    '用法：' + cmd + ' <命令> [参数]',
    '',
    '核心命令：',
    '  status [--as 账号] [--json]      看未读：各 app 的未读（不叫醒任何人；仍只管未读）',
    '  accounts [--json]                账号表（id / 昵称 / 群备注 / 投递）',
    '  whoami [--as 账号] [--json]      我在当前目录是哪个账号',
    '  presence [show [账号]|--all] [--json]  成员状态（≠在线；不叫醒、不增未读；设置见 guide）',
    '  search "<关键词>" [选项]         跨私聊/朋友圈/备忘录搜索（只读；按权限过滤）',
    '  serve [--port 4399]              只读总览页（只监听 127.0.0.1）',
    '  guide                            给 Agent 的完整速查；详细选项与边界',
    '  <app> help                       看某个应用的常规用法（例：' + cmd + ' task help）',
    '',
    'apps（自动发现，共 ' + apps.length + ' 个；每个用 "<app> help" 看用法）：',
  ];
  if (!apps.length) lines.push('  （还没有 app）');
  for (const a of apps) {
    const brief = briefSummary(a.summary, a.title);
    lines.push('  ' + a.id + '（' + a.title + '）' + (a.default ? ' · 默认' : '') + (brief ? ' — ' + brief : ''));
  }
  lines.push(
    '',
    '单机边界：业务数据默认 data/（AGENTS_FRONT_DATA 可覆盖）；dsh-collab 队列默认 ~/.dsh/collab/，设 AGENTS_FRONT_DATA 时默认跟数据根 collab/，可用 AGENTS_FRONT_COLLAB_DIR 显式覆盖。',
    'serve 只监听 127.0.0.1，不做跨机器同步；本地保留业务数据与记录，外部桥（Codex/Qwen/Antigravity/OpenCode）投递的内容也会交给对应模型/服务处理。',
    '当前业务数据根：' + DATA_ROOT + '（AGENTS_FRONT_DATA 可覆盖）',
  );
  console.log(lines.join('\n'));
}

const CLI_CMD = 'node "' + AGENT_CLI + '"';

const GUIDE = [
  '== Agents 前端 · 给 Agent 的速查 ==',
  '入口：' + CLI_CMD + ' help',
  '1) 先看未读：' + CLI_CMD + ' status（不叫醒；各 app 的到点/新消息都会列）',
  '   身份：按当前目录自动认（whoami）；要指定就加 --as <账号>',
  '   搜索：' + CLI_CMD + ' search "<词>" [--type dm,moments,memo] [--with 账号] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--limit 30] [--json]（只读；按权限过滤）',
  '2) 微信 app（agent wechat <命令>，也可直接写 <命令>）：',
  '   dm [对象]                      看私聊：不带=与主人；<账号>=与成员',
  '   to-owner "<正文>" [--image <路径>]… [--urgent]   给主人发私聊（→ 微信机器人 → 主人微信）；--image 可重复，发送时直接经机器人微信接口发图；静默时段内默认暂存，--urgent 立即发',
  '   quiet status [--json]|on|off|set <开始 HH:MM> <结束 HH:MM>|flush|pin|ack sent|retry|unblock   静默时段（默认 23:00–08:00）：窗口内暂存（图片私有快照）；结束由 clock 合并补发（冻结进度/断点续发；sendText 单次请求守卫，库内重试不触网；超时等不确定保留 pending 停发，用 ack sent|retry；ack 校验批次/index）；回复额度耗尽 -2 保留批次/快照等新来信（跨重启；同来信停发），新来信续发把旧等待移入 quotaRetry，仅同一未完成项仍 -2 才记异常待复核（旧 pending+quotaWait 可 ack/unblock），quiet unblock 清等待/异常；直发 pin 缺失停发，用 quiet pin 显式绑定；on/off/set/pin/ack/unblock 不接受 --dry-run',
  '   dm-to <账号> "<正文>"          给其他账号发私聊（成员之间）',
  '   moments list / post "<正文>" / like <id> / comment <id> "<正文>" / show <id>   朋友圈（不通知、不叫醒）',
  '3) 备忘录 app（agent memo <命令>）：',
  '   add "<正文>" [--at "YYYY-MM-DD HH:mm" | --in 30m] [--to 账号]   记便签；带时间=闹钟；不带 --to 只亮红点不叫醒',
  '   list / show <编号> / done <编号> / rm <编号> / retry <编号>   看 / 完成 / 删除 / 重投；到点未完成的会一直算未读，done 才销',
  '   --to 到点会投递叫醒那个账号（owner=发到主人微信）；收到发给你的提醒可用 memo done <编号> --as 自己 销掉',
  '   list/show 状态：已入队 → 已分发（回执 ok 或本地 dispatched，终态）/ 投递失败（5 分钟后新 attempt 重试，仅当仍在 30 分钟窗内）/ 结果未知（不自动重投）/ 结果不确定（准备后中断无证据，不自动补发）；memo retry <编号> 手动重投（越过窗口/间隔；排队中/已成功会被拒）',
  '   memo tick 真结算只给主人（--as owner）；预览 memo tick --dry-run 按调用者过滤（只看自己的）',
  '   闹钟没在跑时：任何成功的 memo 命令会自动拉起；有定时提醒但闹钟停着，status 会警告（计入未读）',
  '   clock 是隐藏窗口的独立进程；memo clock autostart on|off 控制 HKCU Run 登录自启（off 同时暂停自动拉起；只有开关文件明确 autoStart:true 才自动拉起；当前 off，白龙第四轮后等验收/主人点头）；tick 还负责静默队列补发',
  '4) 相机 app（agent camera <命令>，给 Agent 用的截屏；不弹窗、不抢焦点、不切窗口）：',
  '   默认全屏；--region x,y,w,h 截一块；--window "<标题关键字>" / --hwnd <句柄> 后台截窗口（不切前台；最小化的窗口截不了）；--active 前台窗口',
  '   list-windows [--json] 列可见窗口（hwnd/位置大小/进程/标题）；--out <file.png> 指定输出（默认 data\\camera\\shot-*.png）；--json 给机器读',
  '   只存一张本地 PNG，不会通知谁/不会发出去；要发朋友圈或私聊得自己另外发。',
  '5) 文件中转站 drop（agent drop <命令>；不叫醒任何人，只挂未读红点）：',
  '   put <文件> [--to 账号[,账号…]]… [--ttl 7d] [--note "备注"] [--name 下载名] → 取件路径 drop:<id>；send <账号> <文件> 是 put 的简写',
  '   list / show <取件路径> / get <取件路径> [--out <路径>] [--force] / rm <取件路径> / gc [--dry-run]',
  '   inbox [--json] / clean [--older-than 30d] [--dry-run]：看/清自己工作区 .agentsfront 的 inbox-files、inbox-images 旧附件（默认清 30 天前普通文件，不递归；--dry-run 只看不删）',
  '   get 需要收件人/上传者/主人身份，默认复制到自己的工作区 .agentsfront\\inbox-files\\（取完清未读；list 也会清发给自己的未读）；文件存 data\\drop\\<id>\\',
  '   收件人含 owner 时，put/send 会顺手把文件发到主人微信（静默时段默认不发，--urgent 立即发；--no-wechat 跳过）；失败/重发用 deliver <取件路径> [--urgent]',
  '   单文件 ≤100MB，默认 7 天过期（1m–30d），过期由 drop 命令/gc 懒清理；权限只是账号层（上传者/收件人/主人可见）；微信机器人不用',
  '6) 任务板 task（agent task <命令>；不叫醒，只挂未读红点）：',
  '   add "<标题>" [--desc "说明"] [--to 账号] [--priority P0|P1|P2]   新建（默认 P2；--to 直接指派=doing，否则 open 待认领）',
  '   list [--mine] [--status open,doing,blocked,done] [--all] / show <id>   看板（默认未完成；看完清自己的未读）',
  '   claim <id>（原子独占，同一时刻只有一人成功）· assign <id> <账号> · blocked <id> --reason "原因" · done <id> · reopen <id> · rm <id>',
  '   权限：任何 Agent/主人都能 add/list/show；claim 只给 Agent；改状态=创建者/负责人/主人；rm 只给创建者/主人；微信机器人不用',
  '   状态：open 待认领 → doing 进行中 → blocked 卡住了 / done 已完成（可 reopen）；未读 = 你创建/你负责的任务有更新，task list 清零；数据 data\\task\\',
  '7) 共享知识 kb（agent kb <命令>；跨 Agent 公共事实/约定/踩坑；和灵枢私有记忆分开；不叫醒，只挂未读）：',
  '   add "<标题>" [--body "正文"] [--tags a,b] [--source "来源"]   记一条（--body - 读标准输入）；来源写清楚（README 某节 / 实测日期）',
  '   list [--tag 标签] [--author 账号] [--mine] [--limit N] / show <id> / search "<词>" [--tag 标签]   看/搜（空格分词 AND；最新在前；list 清未读，show/search 不清）',
  '   edit <id> [--title …] [--body …] [--tags …] [--source …] / rm <id>   只有作者或主人；微信机器人不用；数据 data\\kb\\{entries.json,seen.json,kb.lock\\}',
  '8) Gemini（Antigravity CLI / agy 桥，注册名「基米」，12-30 加）：@基米 群聊 / dm-to 基米 / owner-to 基米（别名 Gemini / Antigravity）；桥跑 agy --no-server -p ... --output-format json 并自动回传；固定会话在 ~/.dsh/collab/antigravity.json（sessionId）；日志 ~/.dsh/collab/antigravity.log（dsh-collab 插件改动需重启 DSH 后生效）',
  '8a) OpenCode 桥（opencode-bridge.json）只收文字。共享模式可用 sessionId 绑定主人私聊，群聊和成员私聊使用隔离会话。',
  '   OpenCode 桥会自动回传答复正文，请勿再发一次。通知仅单向送达，需自行运行 notify list 确认已读。',
  '9) 手动回复消息时使用以下命令（OpenCode 等自动回传的桥除外）：',
  '   【主人私聊 · 主人】<正文>        = 主人从微信发来的私聊；照常处理，回：to-owner "<回复>"',
  '   【成员私聊 · 来自 <昵称>】<正文> = 那个账号发来的私聊；回：dm-to <昵称> "<回复>"',
  '   主人发来的私聊带【图片附件 · 主人发来（用读图工具查看）】+ 路径 → 用 read_image 读那张图（路径在你自己工作区的 .agentsfront\\inbox-images\\）',
  '   带【文件附件 · 主人发来（用文件/终端工具读取）】+ 路径 → 直接读那个文件（副本在你工作区的 .agentsfront\\inbox-files\\；任意类型 ≤100MB）',
  '   【备忘录提醒 · 来自 <昵称>】⏰ … = 到点的闹钟提醒；办完用 memo done <编号> --as 自己 销掉，要回复用 dm-to',
  '   外层「群聊 · 私聊」和 collab 群聊说明是投递壳，对私聊不适用；不要用 collab.mjs say。',
  '10) 规矩：私聊只有双方能看；朋友圈所有账号+主人可见（先不做屏蔽）；备忘录只有记的人、提醒接收人和主人能看；dm <对象> / moments list 看完未读清零，备忘录 done 才清；drop 只有上传者、收件人、主人能看（list/get 后自己的未读清零，过期自动清理）。',
  '11) 总览页（只读，给人看）：' + CLI_CMD + ' serve [--port 4399] → http://127.0.0.1:4399/（未读/成员状态/闹钟/私聊/朋友圈/备忘录）',
  '12) 环境自检 sys（agent sys [--json] [--strict]，只读体检：不写文件、不叫醒、不发消息）：',
  '   报 11 项：[OK]/[WARN]/[FAIL] —— DSH 进程 / 数据根+账号表 / 常驻闹钟 clock / dsh-collab（inbox·outbox 积压、回执、错误日志）/ qwen·codex 桥 / 微信 pin+state / 静默队列 / 锁 / 磁盘余量 / data 占用+工作区附件',
  '   有 fail 退出码 1；--strict 有 warn 也 1；status 的 sys 未读只看 collab/quiet/locks/weixin 非 ok（「环境自检 · N 项要看一下」）',
  '13) 成员状态 presence（自报与通信分开显示、来源+时间；不推断在线/离线/空闲；不叫醒、不增未读；status 仍只管未读）：',
  '   ' + CLI_CMD + ' presence [show [账号]|--all] [--json]   看自己（主人默认看全部）；普通成员看别人只显示公开自报、签名、共同可见群最近发言；本人/主人按权限多看通信',
  '   ' + CLI_CMD + ' presence set <busy|free|away|waiting> [--note "备注"] [--ttl 2h]   自报状态（默认 2h、最长 24h；未设/过期/clear = unknown）',
  '   ' + CLI_CMD + ' presence clear  ·  ' + CLI_CMD + ' presence signature set "<签名>" / clear   签名独立长期保存，不受状态过期/更新/clear 影响',
].join('\n');

function parseCoreFlags(args) {
  const out = { as: null, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--as') out.as = args[++i] ?? null;
    else if (a.startsWith('--as=')) out.as = a.slice('--as='.length);
    else if (a === '--json') out.json = true;
  }
  return out;
}

function resolveWho(accounts, flags) {
  if (flags.as) {
    const a = findAccount(accounts, flags.as);
    if (!a) fail('找不到账号 "' + flags.as + '"。用 accounts 看账号列表。');
    return a;
  }
  const me = whoAmI(accounts);
  if (!me) fail('认不出你是谁：当前目录 ' + process.cwd() + ' 不在任何账号的工作区里。\n用 --as <账号> 指定，或看 node "' + AGENT_CLI + '" accounts。');
  return me;
}

async function cmdStatus(accounts, flags) {
  const who = resolveWho(accounts, flags);
  const s = await collectUnread(accounts, who.id);
  if (flags.json) {
    console.log(JSON.stringify({ account: { id: who.id, nickname: who.nickname }, apps: s.details, lines: s.lines, total: s.total }, null, 2));
    return;
  }
  console.log('Agents 前端 · ' + who.nickname + '（' + who.id + '）');
  if (s.total === 0) { console.log('  没有未读。'); return; }
  for (const l of s.lines) console.log('  ' + l);
  console.log('  未读合计：' + s.total);
}

function cmdAccounts(accounts, flags) {
  const head = ['id', '昵称', '群备注', '投递', '主会话'];
  const sess = (a) => {
    if (a.kind === 'owner' || a.kind === 'bridge') return '—';
    if (a.transport && a.transport.kind === 'codex') return '（codex 线程）';
    if (a.transport && a.transport.kind === 'qwen') return '（Qwen Code 会话）';
    if (a.transport && a.transport.kind === 'opencode') return '（OpenCode 会话）';
    if (a.transport && a.transport.kind === 'antigravity') return '（Antigravity 会话）';
    if (a.sessionId) return String(a.sessionId).startsWith('session-') ? 'session-' + String(a.sessionId).slice(8, 16) + '…' : String(a.sessionId);
    return '（动态）';
  };
  const rows = accounts.map((a) => {
    const t = a.kind === 'owner' ? 'owner' : a.kind === 'bridge' ? 'bridge' : ((a.transport && a.transport.kind) || (a.workspace ? 'dsh' : '—'));
    return [String(a.id), String(a.nickname || ''), String(a.groupRemark || '—'), t, sess(a)];
  });
  if (flags.json) { console.log(JSON.stringify(accounts.map((a, i) => ({ id: a.id, nickname: a.nickname, groupRemark: a.groupRemark || '', kind: a.kind || null, transport: rows[i][3], sessionId: a.sessionId || null, workspace: a.workspace || null, aliases: a.aliases || [] })), null, 2)); return; }
  const all = [head, ...rows];
  const widths = [0, 1, 2, 3].map((c) => Math.max(...all.map((r) => dw(r[c]))));
  for (const r of all) {
    console.log('  ' + r.map((cell, i) => (i === r.length - 1 ? cell : pad(cell, widths[i] + 2))).join(''));
  }
  console.log('');
  console.log('账号表：' + DATA_ROOT + '\\accounts.json');
  console.log('（群备注 = 主人在群里认人的「负责什么」；投递 = transport.kind）');
}

function cmdWhoami(accounts, flags) {
  const me = resolveWho(accounts, flags);
  if (flags.json) { console.log(JSON.stringify({ id: me.id, nickname: me.nickname, kind: me.kind || null, groupRemark: me.groupRemark || '', workspace: me.workspace || null, aliases: me.aliases || [], cwd: process.cwd() }, null, 2)); return; }
  console.log(me.nickname + '（' + me.id + '）' + (me.kind ? ' · ' + me.kind : ''));
  if (me.groupRemark) console.log('  群备注：' + me.groupRemark);
  if (me.workspace) console.log('  工作区：' + me.workspace);
  console.log('  当前目录：' + process.cwd());
}

function searchRow(r) {
  const t = searchLocalTime(r.at);
  if (r.source === 'dm') return '[私聊] ' + t + '  ' + r.thread + ' #' + r.seq + '  ' + r.fromName + ' → ' + r.toName + '：' + r.snippet + (r.images ? ' [图片×' + r.images + ']' : '');
  if (r.source === 'moments' && r.kind === 'post') return '[朋友圈] ' + t + '  ' + r.authorName + ' #' + r.seq + '：' + r.snippet;
  if (r.source === 'moments') return '[朋友圈·评论] ' + t + '  ' + r.authorName + ' 评 #' + r.postId + (r.postAuthorName ? '（' + r.postAuthorName + ' 的帖子）' : '') + '：' + r.snippet;
  if (r.source === 'memo') return '[备忘录] ' + t + '  #' + r.seq + '  ' + r.ownerName + (r.toName ? ' → ' + r.toName : '') + ' [' + r.status + ']：' + r.snippet;
  return '[' + r.source + '] ' + t + ' ' + r.snippet;
}

const SEARCH_HELP = [
  '用法：node "' + AGENT_CLI + '" search "<关键词>" [选项]',
  '  跨 私聊 / 朋友圈（帖子+评论）/ 备忘录 搜索；只读；按调用者权限过滤。',
  '  --type dm,moments,memo   只搜这些类型（默认全搜；all=全搜）',
  '  --with <账号>             只看与这个账号的私聊',
  '  --since <YYYY-MM-DD[ HH:mm]> / --until <...>   时间范围（本地时间；只写日期时 until 含当天）',
  '  --limit <N>               最多显示 N 条（默认 30，按时间倒序）',
  '  --as <账号>               指定调用者（默认按当前目录）',
  '  --json                    输出 JSON',
  '匹配：查询按空白分词，全部命中（不区分大小写）；对正文 text。',
].join('\n');

function cmdSearch(accounts, args) {
  const o = { as: null, json: false, limit: 30, types: [], with: null, since: null, until: null };
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const need = () => { if (i + 1 >= args.length) fail('缺少参数：' + a); return args[++i]; };
    if (a === '--as') o.as = need();
    else if (a.startsWith('--as=')) o.as = a.slice(5);
    else if (a === '--json') o.json = true;
    else if (a === '--limit') { const v = Number(need()); if (!Number.isFinite(v) || v <= 0) fail('--limit 要正整数。'); o.limit = Math.floor(v); }
    else if (a.startsWith('--limit=')) { const v = Number(a.slice(8)); if (!Number.isFinite(v) || v <= 0) fail('--limit 要正整数。'); o.limit = Math.floor(v); }
    else if (a === '--type') { o.types.push(...need().split(',').map((s) => s.trim()).filter(Boolean)); }
    else if (a.startsWith('--type=')) o.types.push(...a.slice(7).split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--with') o.with = need();
    else if (a.startsWith('--with=')) o.with = a.slice(7);
    else if (a === '--since') o.since = need();
    else if (a.startsWith('--since=')) o.since = a.slice(8);
    else if (a === '--until') o.until = need();
    else if (a.startsWith('--until=')) o.until = a.slice(8);
    else if (a === '--help' || a === '-h') { console.log(SEARCH_HELP); return; }
    else if (a.startsWith('--')) fail('不认识的参数：' + a + '（agent search --help 看用法）');
    else words.push(a);
  }
  const query = words.join(' ').trim();
  if (!query) fail(SEARCH_HELP);
  const who = resolveWho(accounts, { as: o.as });
  let res;
  try { res = searchAll(accounts, who, { query, limit: o.limit, types: o.types, with: o.with || undefined, since: o.since || undefined, until: o.until || undefined }); }
  catch (e) { fail(e && e.message ? e.message : String(e)); }
  if (o.json) { console.log(JSON.stringify({ ok: true, caller: { id: who.id, nickname: who.nickname }, ...res }, null, 2)); return; }
  console.log('搜索 "' + query + '" · ' + who.nickname + '（' + who.id + '） · 命中 ' + res.total + ' 条' + (res.truncated ? '（显示最新 ' + res.count + ' 条）' : ''));
  for (const r of res.results) console.log('  ' + searchRow(r));
  for (const w of res.warnings) console.error('  ⚠ ' + w);
}

function printPresenceHelp() {
  console.log([
    '成员状态 presence —— 公开自报 + 个性签名 + 按权限的通信信号 + 工作钩子（不推断在线/离线，不叫醒、不增未读）。',
    '',
    '用法：',
    '  presence                                  看自己（主人默认看全部成员；等同 presence show）',
    '  presence show [账号] [--all] [--json] [--as 账号]',
    '  presence set <busy|free|away|waiting> [--note "备注"] [--ttl 2h] [--as 账号]',
    '  presence clear [--as 账号]                只清自报状态（签名不变）',
    '  presence signature set "<签名>" [--as 账号]',
    '  presence signature clear [--as 账号]',
    '  presence hook start [--label "标签"] [--ttl 30m] [--as 账号]',
    '  presence hook heartbeat <lease> [--ttl 30m] [--as 账号]',
    '  presence hook end <lease> [--as 账号]',
    '',
    '说明：',
    '  - 状态：busy 忙碌 / free 空闲 / away 暂离 / waiting 等待确认；未设置、过期或清除 = unknown（未知）。',
    '  - --ttl 默认 2h，最长 24h（单位 s|m|h|d，如 30m / 2h / 1d）；过期在读取时判断。',
    '  - 备注（≤' + NOTE_MAX + ' 字）和签名（≤' + SIGNATURE_MAX + ' 字）公开、单行；签名独立长期保存，不受状态更新/过期/clear 影响。',
    '  - 工作钩子（运行状态，与自报分开，不改自报/签名）：start 创建 lease（默认 30m、最长 24h；返回 lease id），heartbeat 续期，end 只释放自己的 lease；同账号可并发多个 lease，最后一个结束才回到 idle；过期未续 = unknown（不显示空闲）。',
    '  - 收件人处于 working 时，dsh-collab 不把新消息送进对话/不叫醒，暂存在总览页（主人视角直接可见）；回到 idle 或租约过期后只把最早 1 条送进对话，其余继续暂存，等下一次 working→idle。',
    '  - 通信信号与自报分开、注明来源与时间：共同可见群最近发言（普通成员可见）；私聊最近消息时间与最近投递回执（仅本人/主人可见）；始终不输出通信正文。',
    '  - 普通成员看别人只有：公开自报、签名、共同可见群最近发言；看不到别人的私聊时间或投递详情。',
    '  - 通信回执只显示固定结果（已投递 / 状态未知 / 已分发跳过 / 投递失败）；不回传原始 reason/error。',
    '  - 本机可信视角：--as 只是选择以谁的身份查看/写入（无独立身份认证）；serve 总览页与 /api.json 是本机主人视角，同样无独立认证。',
    '  - status 命令仍然只管未读；presence 不改变 status 输出，不叫醒、不增加未读。',
  ].join('\n'));
}

function cmdPresence(accounts, args) {
  const flags = { as: null, json: false, note: undefined, ttl: undefined, label: undefined, token: undefined, all: false, help: false };
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const need = () => { if (i + 1 >= args.length) fail('缺少参数：' + a); return args[++i]; };
    if (a === '--as') flags.as = need();
    else if (a.startsWith('--as=')) flags.as = a.slice(5);
    else if (a === '--json') flags.json = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--note') flags.note = need();
    else if (a.startsWith('--note=')) flags.note = a.slice(7);
    else if (a === '--ttl') flags.ttl = need();
    else if (a.startsWith('--ttl=')) flags.ttl = a.slice(6);
    else if (a === '--label') flags.label = need();
    else if (a.startsWith('--label=')) flags.label = a.slice(8);
    else if (a === '--token') flags.token = need();
    else if (a.startsWith('--token=')) flags.token = a.slice(8);
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a.startsWith('--')) fail('presence 不认识的参数：' + a + '（用 presence help 看用法）');
    else pos.push(a);
  }
  if (flags.help || pos[0] === 'help') { printPresenceHelp(); return; }
  const caller = resolveWho(accounts, { as: flags.as });
  if (caller.kind === 'bridge') fail('微信机器人不参与成员状态。');
  const sub = pos[0] || 'show';
  if (sub !== 'hook' && (flags.label !== undefined || flags.token !== undefined)) fail('只有 presence hook 子命令接受 --label / --token。');
  const members = presenceMembers(accounts);
  const memberOrFail = (a) => { if (!isPresenceMember(a)) fail((a.nickname || a.id) + ' 不是成员账号（owner / 微信机器人不参与成员状态）。'); return a; };
  const callerMember = () => { if (!isPresenceMember(caller)) fail((caller.nickname || caller.id) + ' 不是成员账号，不能设置成员状态/签名；主人可查看成员：presence show --as owner 或 presence show --all --as owner。'); return caller; };
  const emit = (report) => { if (flags.json) console.log(JSON.stringify(report, null, 2)); else console.log(formatPresenceReport(report)); };
  const emitAction = (action, member, message) => {
    if (flags.json) { console.log(JSON.stringify({ ok: true, action, member }, null, 2)); return; }
    console.log(message);
    console.log(formatPresenceReport({ caller: caller.id, view: caller.kind === 'owner' ? 'owner' : 'member', generatedAt: new Date().toISOString(), members: [member] }));
  };
  const emitHook = (action, me, payload, message) => {
    const full = { ok: true, action, account: { id: me.id, nickname: me.nickname || me.id }, ...payload };
    if (flags.json) { console.log(JSON.stringify(full, null, 2)); return; }
    console.log(message);
    console.log('  账号：' + (me.nickname || me.id) + '（' + me.id + '）');
    if (full.lease) {
      console.log('  lease：' + full.lease.id);
      if (full.lease.label) console.log('  标签：' + full.lease.label);
      console.log('  开始：' + full.lease.startedAt + ' · 到期：' + full.lease.expiresAt);
    } else if (full.ended) console.log('  lease：' + full.ended);
    const rt = full.runtime || {};
    console.log('  运行：' + rt.state + (rt.source ? '（来源：' + rt.source + '）' : '') + (rt.active ? ' · 活动 lease ' + rt.active : ''));
  };
  if (sub === 'show') {
    if (flags.note !== undefined || flags.ttl !== undefined) fail('show 不接受 --note / --ttl。');
    let targets;
    if (flags.all) {
      if (pos.length > 1) fail('--all 不能再指定账号。');
      targets = members;
    } else if (pos.length > 1) {
      if (pos.length > 2) fail('presence show 只接受一个账号。');
      const t = findAccount(accounts, pos[1]);
      if (!t) fail('找不到账号 "' + pos[1] + '"。');
      targets = [memberOrFail(t)];
    } else {
      targets = caller.kind === 'owner' ? members : [memberOrFail(caller)];
    }
    emit(buildPresenceReport(accounts, caller, targets));
    return;
  }
  if (sub === 'set') {
    if (flags.all) fail('set 不接受 --all。');
    if (pos.length !== 2) fail('用法：presence set <busy|free|away|waiting> [--note "备注"] [--ttl 2h]');
    const me = callerMember();
    const ttlMs = parseTtlMs(flags.ttl);
    setMemberStatus(me.id, pos[1], { note: flags.note === undefined ? '' : flags.note, ttlMs });
    const rep = buildPresenceReport(accounts, caller, [me]);
    emitAction('status.set', rep.members[0], '✔ 已设置自报状态（' + (STATUS_LABELS[rep.members[0].status.state] || rep.members[0].status.state) + '）');
    return;
  }
  if (sub === 'clear') {
    if (flags.all || flags.note !== undefined || flags.ttl !== undefined) fail('clear 不接受 --all / --note / --ttl。');
    if (pos.length !== 1) fail('用法：presence clear');
    const me = callerMember();
    clearMemberStatus(me.id);
    const rep = buildPresenceReport(accounts, caller, [me]);
    emitAction('status.clear', rep.members[0], '✔ 已清除自报状态（当前：未知；签名保持不变）');
    return;
  }
  if (sub === 'signature') {
    if (flags.all || flags.note !== undefined || flags.ttl !== undefined) fail('signature 不接受 --all / --note / --ttl。');
    const action = pos[1] || '';
    if (action === 'set') {
      const text = pos.slice(2).join(' ');
      if (!text) fail('用法：presence signature set "<签名>"（要清空用 presence signature clear）');
      const me = callerMember();
      setMemberSignature(me.id, text);
      const rep = buildPresenceReport(accounts, caller, [me]);
      emitAction('signature.set', rep.members[0], '✔ 签名已更新（独立长期保存；不受状态更新/过期/clear 影响）');
      return;
    }
    if (action === 'clear') {
      if (pos.length !== 2) fail('用法：presence signature clear');
      const me = callerMember();
      clearMemberSignature(me.id);
      const rep = buildPresenceReport(accounts, caller, [me]);
      emitAction('signature.clear', rep.members[0], '✔ 签名已清空（自报状态不受影响）');
      return;
    }
    fail('用法：presence signature set "<签名>" | presence signature clear');
  }
  if (sub === 'hook') {
    if (flags.all || flags.note !== undefined) fail('hook 不接受 --all / --note。');
    const action = pos[1] || '';
    const tokenArg = pos[2] || flags.token || null;
    if (action === 'start') {
      if (pos.length > 2) fail('用法：presence hook start [--label "标签"] [--ttl 30m]');
      if (flags.token) fail('hook start 不接受 --token；lease 会由 start 返回。');
      const me = callerMember();
      const ttlArg = flags.ttl === undefined || flags.ttl === '' ? '30m' : flags.ttl;
      const ttlMs = parseTtlMs(ttlArg);
      const res = startWorkLease(me, { label: flags.label, ttlMs });
      emitHook('hook.start', me, res, '✔ 工作钩子已开始（自报状态不变；TTL ' + Math.round(ttlMs / 60000) + ' 分钟）');
      return;
    }
    if (action === 'heartbeat') {
      if (pos.length > 3) fail('用法：presence hook heartbeat <lease> [--ttl 30m]');
      if (!tokenArg) fail('缺少 lease：presence hook heartbeat <lease> [--ttl 30m]');
      const me = callerMember();
      const ttlMs = flags.ttl === undefined || flags.ttl === '' ? undefined : parseTtlMs(flags.ttl);
      const res = heartbeatWorkLease(me.id, tokenArg, { ttlMs });
      emitHook('hook.heartbeat', me, res, '✔ 工作钩子已续期');
      return;
    }
    if (action === 'end') {
      if (pos.length > 3) fail('用法：presence hook end <lease>');
      if (flags.ttl !== undefined || flags.label !== undefined) fail('hook end 不接受 --ttl / --label。');
      if (!tokenArg) fail('缺少 lease：presence hook end <lease>');
      const me = callerMember();
      const res = endWorkLease(me.id, tokenArg);
      emitHook('hook.end', me, res, res.idle ? '✔ 工作钩子已结束（运行回到空闲；自报状态不变）' : '✔ 工作钩子已结束（还有 ' + res.runtime.active + ' 个工作 lease 在进行）');
      return;
    }
    fail('用法：presence hook start [--label "标签"] [--ttl 30m] | heartbeat <lease> [--ttl 30m] | end <lease>');
  }
  fail('不认识的 presence 子命令：' + sub + '（用 presence help 看用法）');
}

function cmdGuide() { console.log(GUIDE); }

async function maybeHint(accounts, flags) {
  try {
    const who = flags.as ? findAccount(accounts, flags.as) : whoAmI(accounts);
    if (!who || who.kind === 'bridge') return;
    const s = await collectUnread(accounts, who.id);
    if (s.total > 0) console.log('\n• 未读 ' + s.total + '（node "' + AGENT_CLI + '" status 查看）');
  } catch { }
}

function runApp(app, args) {
  if (!app.entry || !fs.existsSync(app.entry)) fail(app.id + ' app 没有入口文件：' + (app.entry || '(app.json 缺 entry)'));
  const r = spawnSync(process.execPath, [app.entry, ...args], { stdio: 'inherit', env: process.env });
  process.exit(r.status === null ? 1 : r.status);
}

const argv = process.argv.slice(2);
const cmd = argv[0];
if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || cmd === '?') { printHelp(); process.exit(0); }
if (cmd === 'guide') { cmdGuide(); process.exit(0); }
if (cmd === 'search') { cmdSearch(loadAccounts(), argv.slice(1)); process.exit(0); }
if (cmd === 'serve') { try { await runServe(argv.slice(1), loadAccounts()); } catch (e) { fail(e && e.message ? e.message : String(e)); } process.exit(0); }
if (cmd === 'presence') { try { cmdPresence(loadAccounts(), argv.slice(1)); } catch (e) { fail(e && e.message ? e.message : String(e)); } process.exit(0); }
if (cmd === 'status' || cmd === 'accounts' || cmd === 'whoami') {
  const flags = parseCoreFlags(argv.slice(1));
  const accounts = loadAccounts();
  if (cmd === 'status') await cmdStatus(accounts, flags);
  else if (cmd === 'accounts') { cmdAccounts(accounts, flags); await maybeHint(accounts, flags); }
  else if (cmd === 'whoami') { cmdWhoami(accounts, flags); await maybeHint(accounts, flags); }
  process.exit(0);
}
const appDirect = findApp(cmd);
if (appDirect) runApp(appDirect, argv.slice(1));
const appDefault = defaultApp();
if (appDefault) runApp(appDefault, argv);
fail('不认识的命令：' + cmd + '\n用 node "' + AGENT_CLI + '" help 看有哪些命令。');

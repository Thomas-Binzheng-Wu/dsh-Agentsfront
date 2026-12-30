// apps/sys/lib.mjs —— Agents 前端 · 环境自检（只读，不写文件、不叫醒、不发消息）。
// 检查：DSH 宿主进程 / Agents 前端数据根 / 常驻闹钟 / dsh-collab(inbox·outbox·回执·错误日志) /
//       qwen·codex 桥 / 微信 pin+state / 静默队列 / 锁 / 磁盘余量 / 数据占用。
// 隔离测试：AGENTS_FRONT_DATA（数据根）+ AGENTS_FRONT_DSH_HOME（~/.dsh 替代）+ AGENTS_FRONT_COLLAB_DIR。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { DATA_ROOT, ACCOUNTS_PATH } from '../../core/paths.mjs'
import { COLLAB_DIR } from '../../core/transport.mjs'
import { readLockOwner, pidAlive } from '../../core/lock.mjs'
import { clockHealth } from '../memo/lib.mjs'
import { readQuietConfig, inQuietWindow, quietFlushState } from '../wechat/quiet.mjs'

export function dshHome() {
  return process.env.AGENTS_FRONT_DSH_HOME ? path.resolve(process.env.AGENTS_FRONT_DSH_HOME) : path.join(os.homedir(), '.dsh')
}
function msg(e) { return String((e && e.message) ? e.message : e) }
function humanBytes(n) {
  const b = Number(n) || 0
  if (b < 1024) return b + ' B'
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB'
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB'
  return (b / 1024 / 1024 / 1024).toFixed(1) + ' GB'
}
function localTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '?'
  const p = (x) => String(x).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}
export function ageText(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '未知'
  const s = Math.max(0, Math.round(Number(ms) / 1000))
  if (s < 60) return s + ' 秒前'
  if (s < 3600) return Math.round(s / 60) + ' 分钟前'
  if (s < 86400) return Math.round(s / 3600) + ' 小时前'
  return Math.round(s / 86400) + ' 天前'
}
function readJson(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : null } catch { return null }
}
function readJsonl(file) {
  const out = { items: [], bad: 0, exists: false }
  let raw
  try { raw = fs.readFileSync(file, 'utf8'); out.exists = true } catch { return out }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { const j = JSON.parse(line); if (j && typeof j === 'object') out.items.push(j); else out.bad++ } catch { out.bad++ }
  }
  return out
}
function statSafe(file) { try { return fs.statSync(file) } catch { return null } }
function tailFile(file, maxBytes = 65536) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return ''
    const fd = fs.openSync(file, 'r')
    try {
      const start = Math.max(0, st.size - maxBytes)
      const buf = Buffer.alloc(st.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      return buf.toString('utf8')
    } finally { try { fs.closeSync(fd) } catch { } }
  } catch { return '' }
}
function dirSize(dir) {
  let total = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      try {
        if (e.isDirectory()) total += dirSize(p)
        else if (e.isFile()) total += fs.statSync(p).size
      } catch { }
    }
  } catch { }
  return total
}
function driveOf(p) { try { return path.parse(path.resolve(String(p))).root || null } catch { return null } }

export function runChecks(opts = {}) {
  const now = opts.now ?? Date.now()
  const light = !!opts.light
  const home = dshHome()
  const checks = []
  const add = (id, label, status, detail) => checks.push({ id, label, status, detail })

  // 1) DSH 宿主进程（只读 tasklist；light 模式跳过）
  if (!light) {
    try {
      const tl = spawnSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
      const rows = String(tl.stdout || '').split('\n').map((s) => s.trim()).filter((s) => s.startsWith('"DeepSeek Harness.exe"'))
      let memKB = 0
      for (const r of rows) { const m = r.match(/,"([\d,]+) K"$/); if (m) memKB += Number(m[1].replace(/,/g, '')) }
      if (tl.status === 0 && rows.length) add('dsh', 'DSH 宿主', 'ok', rows.length + ' 个进程（约 ' + humanBytes(memKB * 1024) + '）')
      else if (tl.status !== 0) add('dsh', 'DSH 宿主', 'warn', '进程探测失败（tasklist 退出 ' + tl.status + '）')
      else add('dsh', 'DSH 宿主', 'fail', '没找到 DeepSeek Harness.exe 进程')
    } catch (e) { add('dsh', 'DSH 宿主', 'warn', '进程探测失败：' + msg(e)) }
  }

  // 2) Agents 前端：数据根 + 账号表
  let accounts = []
  try {
    const doc = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8'))
    if (doc && Array.isArray(doc.accounts)) accounts = doc.accounts
  } catch { }
  {
    let st = 'ok'; const parts = [DATA_ROOT]
    try { fs.accessSync(DATA_ROOT, fs.constants.R_OK | fs.constants.W_OK); parts.push('可读写') }
    catch { st = 'warn'; parts.push('不可读写或不存在') }
    if (accounts.length) parts.push('账号 ' + accounts.length + ' 个')
    else { if (st === 'ok') st = 'warn'; parts.push('accounts.json 读不了') }
    if (fs.existsSync(path.join(home, 'profiles', 'desktop', 'node_modules', 'dsh-collab'))) parts.push('profile 里 dsh-collab 链接在')
    add('front', 'Agents 前端', st, parts.join(' · '))
  }

  // 3) 常驻闹钟
  try {
    const h = clockHealth(now)
    if (h.running) add('clock', '常驻闹钟', 'ok', '运行中（pid ' + h.pid + '，上次心跳 ' + ageText(h.heartbeatAgeMs) + '）')
    else {
      let why = '没在跑'
      if (h.alive) why = '进程在但状态/锁不对（状态 ' + (h.stateOk ? 'ok' : '不对') + '，锁 ' + (h.lockOk ? 'ok' : '不对') + '）'
      else if (h.stalePid) why = 'pid ' + h.stalePid + ' 已不在'
      add('clock', '常驻闹钟', 'warn', why + '（memo clock start 可拉起）')
    }
  } catch (e) { add('clock', '常驻闹钟', 'warn', '读不了：' + msg(e)) }

  // 4) dsh-collab：inbox / outbox / 回执 / 错误日志
  if (!fs.existsSync(COLLAB_DIR)) {
    add('collab', 'dsh-collab', 'warn', '没有 collab 数据目录：' + COLLAB_DIR)
  } else {
    const inbox = readJsonl(path.join(COLLAB_DIR, 'inbox.jsonl'))
    const outbox = readJsonl(path.join(COLLAB_DIR, 'outbox.jsonl'))
    let oldestInbox = null
    for (const m of inbox.items) { const t = Date.parse(m.at || ''); if (Number.isFinite(t) && (oldestInbox === null || t < oldestInbox)) oldestInbox = t }
    const inboxAge = oldestInbox === null ? null : now - oldestInbox
    const rec = readJsonl(path.join(COLLAB_DIR, 'inbox-receipts.jsonl'))
    let lastAny = null; let lastOk = null; let recentFail = 0; let recentHeld = 0
    for (const r of rec.items) {
      const t = Date.parse(r.at || '')
      if (!Number.isFinite(t)) continue
      const isHeld = r.ok === false && (r.reason === 'held' || r.held === true)
      if (!lastAny || t >= lastAny.at) lastAny = { at: t, ok: r.ok === true, reason: r.reason || null, held: isHeld }
      if (r.ok === true) { if (lastOk === null || t > lastOk) lastOk = t }
      if (isHeld) { if (now - t <= 30 * 60000) recentHeld++ }
      else if (r.ok === false && now - t <= 30 * 60000) recentFail++
    }
    let pluginErr = false; let receiptErr = false
    for (const f of ['plugin-error.log', 'inbox-receipts-errors.log']) {
      const stt = statSafe(path.join(COLLAB_DIR, f))
      if (stt && stt.isFile() && stt.size > 0 && now - stt.mtimeMs <= 24 * 3600000) { if (f === 'plugin-error.log') pluginErr = true; else receiptErr = true }
    }
    const notes = []
    let st = 'ok'
    if (inbox.items.length) {
      if (inboxAge !== null && inboxAge > 10 * 60000) { st = 'fail'; notes.push('inbox 积压 ' + inbox.items.length + ' 条，最老 ' + ageText(inboxAge) + '（dsh-collab 可能没在跑）') }
      else { if (st === 'ok') st = 'warn'; notes.push('inbox 待取 ' + inbox.items.length + ' 条' + (inboxAge !== null ? '（最老 ' + ageText(inboxAge) + '）' : '')) }
    }
    if (outbox.items.length) { if (st !== 'fail') st = 'warn'; notes.push('outbox 待处理 ' + outbox.items.length + ' 条') }
    if (recentFail) { if (st !== 'fail') st = 'warn'; notes.push('近 30 分钟失败回执 ' + recentFail + ' 条') }
    if (pluginErr) { if (st !== 'fail') st = 'warn'; notes.push('plugin-error.log 近 24 小时有记录') }
    if (receiptErr) { if (st !== 'fail') st = 'warn'; notes.push('inbox-receipts-errors.log 近 24 小时有记录') }
    if (inbox.bad || outbox.bad || rec.bad) { if (st === 'ok') st = 'warn'; notes.push('有坏行（inbox ' + inbox.bad + '/outbox ' + outbox.bad + '/回执 ' + rec.bad + '）') }
    const base = 'inbox ' + inbox.items.length + ' 条 / outbox ' + outbox.items.length + ' 条 / 最近回执 ' + (lastAny ? localTime(new Date(lastAny.at).toISOString()) + (lastAny.ok ? '（ok）' : (lastAny.held ? '（暂存 held）' : '（fail' + (lastAny.reason ? '：' + lastAny.reason : '') + '）')) : '无') + ' / 近 30 分钟失败 ' + recentFail + (recentHeld ? '（另有暂存 ' + recentHeld + ' 条，不计失败）' : '')
    add('collab', 'dsh-collab', st, base + (notes.length ? ' · ' + notes.join('；') : ''))
  }

  // 5) Qwen 桥配置 + 最近日志
  {
    const cfg = readJson(path.join(COLLAB_DIR, 'qwen.json'))
    if (!cfg) add('qwen', '千问桥（Qwen）', 'warn', '没有配置（' + path.join(COLLAB_DIR, 'qwen.json') + '）')
    else if (cfg.enabled !== true) add('qwen', '千问桥（Qwen）', 'warn', '桥关着（enabled 不是 true）')
    else {
      const t = (cfg.targets && cfg.targets.primary) || {}
      const lines = tailFile(path.join(COLLAB_DIR, 'qwen.log')).trim().split('\n').filter(Boolean)
      const lastLine = lines.length ? lines[lines.length - 1] : ''
      const m = /^(\S+) (ok|fail)\b/.exec(lastLine)
      const lastAt = m ? Date.parse(m[1]) : NaN
      const st = m && m[2] === 'fail' ? 'warn' : 'ok'
      const parts = ['已启用']
      if (t.model) parts.push(t.model)
      if (t.sessionId) parts.push('固定会话 ' + String(t.sessionId).slice(0, 8) + '…')
      if (Number.isFinite(lastAt)) parts.push('最近日志 ' + ageText(now - lastAt) + ' ' + m[2])
      add('qwen', '千问桥（Qwen）', st, parts.join(' · '))
    }
  }

  // 6) Codex（白龙）桥配置
  {
    const cfg = readJson(path.join(COLLAB_DIR, 'codex.json'))
    if (!cfg) add('codex', '白龙桥（Codex）', 'warn', '没有配置（' + path.join(COLLAB_DIR, 'codex.json') + '）')
    else if (cfg.enabled === false) add('codex', '白龙桥（Codex）', 'warn', '桥关着（enabled=false）')
    else {
      const t = (cfg.targets && cfg.targets.primary) || {}
      add('codex', '白龙桥（Codex）', 'ok', '已启用（primary' + (t.threadId ? ' ' + String(t.threadId).slice(0, 8) + '…' : '') + '）')
    }
  }

  // 7) 微信固定目标 + state
  {
    const pin = readJson(path.join(DATA_ROOT, 'wechat', 'weixin-target.json'))
    if (!pin) add('weixin', '微信', 'warn', '没有固定发送目标（data/wechat/weixin-target.json 缺失；wechat quiet pin 绑定）')
    else {
      const statePath = path.join(home, 'integrations', 'dsh-weixin', 'accounts', String(pin.botId || ''), 'state.json')
      const state = readJson(statePath)
      if (!state) add('weixin', '微信', 'warn', '微信 state 读不了：' + statePath)
      else {
        const arr = Array.isArray(state.recentOutboundMessages) ? state.recentOutboundMessages : []
        const lm = arr[arr.length - 1]
        let lastStr = ''
        if (lm) {
          const n = Number(lm.at || lm.sentAt)
          const d = Number.isFinite(n) && n > 0 ? new Date(n) : new Date(String(lm.at || lm.sentAt || ''))
          if (Number.isFinite(d.getTime())) lastStr = ' · 最近出站 ' + localTime(d.toISOString())
        }
        add('weixin', '微信', 'ok', '固定目标已 pin' + lastStr)
      }
    }
  }

  // 8) 静默队列 + 额度等待
  try {
    const qc = readQuietConfig()
    const cfg = qc.config || { enabled: true, start: '23:00', end: '08:00' }
    const inQ = inQuietWindow(cfg, new Date(now))
    const qf = quietFlushState()
    const st = qf.processing > 0 ? qf.progress : null
    const notes = []
    let status = 'ok'
    if (qc.error) { status = 'warn'; notes.push(qc.error) }
    if (qf.queueError) { status = 'warn'; notes.push(qf.queueError) }
    if (qf.progressError) { status = 'warn'; notes.push('进度读不了：' + qf.progressError) }
    if (qf.lockHeld) notes.push('flush 锁被占用')
    if (qf.queued > 0 && !inQ) { if (status === 'ok') status = 'warn'; notes.push('队列 ' + qf.queued + ' 条未补发（当前不在静默时段）') }
    if (st && st.pending) { if (status === 'ok') status = 'warn'; notes.push('有 pending 未完成项等 quiet ack') }
    if (st && st.quotaAnomaly) { if (status === 'ok') status = 'warn'; notes.push('quotaAnomaly 等 quiet unblock') }
    if (st && st.quotaWait) notes.push('等待新来信续发（quotaWait）')
    if (st && st.quotaRetry) notes.push('有 quotaRetry 历史')
    let detail = '队列 ' + qf.queued + ' 条' + (qf.processing ? ' · processing ' + qf.processing + ' 条' : '') + (st ? ' · 文字 ' + st.textDone + '/' + st.chunks + ' 块 · 图片 ' + st.imagesDone + ' 张' : '')
    detail += ' · 静默 ' + (cfg.enabled === false ? '关' : cfg.start + '–' + cfg.end + (inQ ? '（当前静默）' : '（当前不在静默）'))
    if (notes.length) detail += ' · ' + notes.join('；')
    add('quiet', '静默队列', status, detail)
  } catch (e) { add('quiet', '静默队列', 'warn', '读不了：' + msg(e)) }

  // 9) 锁：扫描数据根 + collab 下的 *.lock 目录（owner 存在才算持有）
  try {
    const lockDirs = []
    const scan = (base, depth) => {
      if (depth > 4) return
      let ents = []
      try { ents = fs.readdirSync(base, { withFileTypes: true }) } catch { return }
      for (const e of ents) {
        if (!e.isDirectory()) continue
        const p = path.join(base, e.name)
        if (e.name.endsWith('.lock')) lockDirs.push(p)
        else if (e.name !== 'node_modules' && e.name !== 'quiet-files' && e.name !== 'dm' && e.name !== 'profiles') scan(p, depth + 1)
      }
    }
    scan(DATA_ROOT, 0)
    if (!COLLAB_DIR.startsWith(DATA_ROOT)) scan(COLLAB_DIR, 0)
    else { try { for (const e of fs.readdirSync(COLLAB_DIR, { withFileTypes: true })) if (e.isDirectory() && e.name.endsWith('.lock')) lockDirs.push(path.join(COLLAB_DIR, e.name)) } catch { } }
    const held = []; const stale = []
    for (const d of lockDirs) {
      let o = null
      try { o = readLockOwner(d) } catch { }
      if (!o) continue
      const alive = pidAlive(Number(o.pid))
      held.push(path.basename(d) + '（pid ' + o.pid + (alive ? '' : '，已死') + '）')
      if (!alive) stale.push(path.basename(d))
    }
    if (stale.length) add('locks', '锁', 'warn', '陈旧锁占用：' + stale.join('、') + (held.length > stale.length ? '；其余持有：' + held.join('、') : ''))
    else add('locks', '锁', 'ok', held.length ? '持有中：' + held.join('、') : '没有锁被占用')
  } catch (e) { add('locks', '锁', 'warn', '读不了：' + msg(e)) }

  // 10) 磁盘余量（数据根 + DSH home + 各账号工作区的盘）
  if (!light) {
    try {
      const drives = new Map()
      const addDrive = (p) => { const r = driveOf(p); if (r) drives.set(r, true) }
      addDrive(DATA_ROOT); addDrive(home)
      for (const a of accounts) if (a.workspace) addDrive(a.workspace)
      let st = 'ok'; const parts = []
      for (const r of drives.keys()) {
        try {
          const s = fs.statfsSync(r)
          const total = s.blocks * s.bsize
          const free = s.bavail * s.bsize
          const freeGB = free / (1024 ** 3)
          const pct = total > 0 ? (free / total * 100) : 0
          parts.push(r.replace(/[\\/]+$/, '') + ' ' + freeGB.toFixed(1) + ' GB 可用（' + pct.toFixed(0) + '%）')
          if (freeGB < 0.5) st = 'fail'
          else if (freeGB < 2 && st === 'ok') st = 'warn'
        } catch { parts.push(r + ' 读不了'); if (st === 'ok') st = 'warn' }
      }
      add('disk', '磁盘余量', st, parts.join('；') || '没有可查的盘')
    } catch (e) { add('disk', '磁盘余量', 'warn', '读不了：' + msg(e)) }
  }

  // 11) 数据占用 + 工作区附件（inbox-images / inbox-files）
  if (!light) {
    try {
      let total = 0; const parts = []
      let ents = []
      try { ents = fs.readdirSync(DATA_ROOT, { withFileTypes: true }) } catch { }
      for (const e of ents) {
        const p = path.join(DATA_ROOT, e.name)
        const sz = e.isDirectory() ? dirSize(p) : (statSafe(p)?.size || 0)
        total += sz
        if (sz >= 1024 * 1024) parts.push(e.name + ' ' + humanBytes(sz))
      }
      let inboxTotal = 0; let inboxCount = 0
      const seen = new Set()
      for (const a of accounts) {
        if (!a.workspace || seen.has(a.workspace)) continue
        seen.add(a.workspace)
        for (const sub of ['inbox-images', 'inbox-files']) {
          const d = path.join(a.workspace, '.agentsfront', sub)
          if (!fs.existsSync(d)) continue
          inboxTotal += dirSize(d)
          try { inboxCount += fs.readdirSync(d).length } catch { }
        }
      }
      const st = inboxTotal > 500 * 1024 * 1024 ? 'warn' : 'ok'
      add('data', '数据占用', st, 'data ' + humanBytes(total) + (parts.length ? '（' + parts.join('、') + '）' : '') + ' · 工作区附件 ' + inboxCount + ' 个 / ' + humanBytes(inboxTotal) + (inboxTotal > 500 * 1024 * 1024 ? '（偏大，无自动清理）' : '（无自动清理）'))
    } catch (e) { add('data', '数据占用', 'warn', '读不了：' + msg(e)) }
  }

  const summary = { ok: 0, warn: 0, fail: 0, total: checks.length }
  for (const c of checks) summary[c.status] = (summary[c.status] || 0) + 1
  return { generatedAt: new Date(now).toISOString(), summary, ok: summary.fail === 0, checks }
}

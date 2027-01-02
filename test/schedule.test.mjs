import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2027-01-01：schedule 周期提醒（仅在隔离 AGENTS_FRONT_DATA 里跑；不启动实际 clock/不碰线上数据）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')
const CLOCK = path.resolve(path.dirname(AGENT), 'apps', 'memo', 'clock.mjs')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsfront-schedule-'))
const DATA = path.join(TMP_ROOT, 'data')
const WS = {
  aheng: path.join(TMP_ROOT, 'ws-aheng'),
  qwen: path.join(TMP_ROOT, 'ws-qwen'),
  yu: path.join(TMP_ROOT, 'ws-yu'),
  wechat: path.join(TMP_ROOT, 'ws-wechat'),
}
for (const p of [DATA, ...Object.values(WS)]) fs.mkdirSync(p, { recursive: true })
fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
  { id: 'owner', nickname: '主人', kind: 'owner' },
  { id: 'aheng', nickname: '阿衡', workspace: WS.aheng, transport: { kind: 'dsh' } },
  { id: 'qwen', nickname: '千问', workspace: WS.qwen, transport: { kind: 'qwen', target: 'primary' } },
  { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: WS.yu, transport: { kind: 'dsh' } },
  { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: WS.wechat },
] }, null, 2))
fs.mkdirSync(path.join(DATA, 'wechat'), { recursive: true })
fs.writeFileSync(path.join(DATA, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: false, start: '23:00', end: '08:00' }))

process.env.AGENTS_FRONT_DATA = DATA
delete process.env.AGENTS_FRONT_COLLAB_DIR
const CHILD_ENV = { ...process.env, AGENTS_FRONT_DATA: DATA, NO_COLOR: '1' }
delete CHILD_ENV.AGENTS_FRONT_COLLAB_DIR

const S = await import('../apps/schedule/lib.mjs')
const M = await import('../apps/memo/lib.mjs')
const ACCOUNTS = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8')).accounts
const actor = (id) => ACCOUNTS.find((x) => x.id === id)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function resetWorld() {
  for (const d of ['schedule', 'memo', 'collab']) fs.rmSync(path.join(DATA, d), { recursive: true, force: true })
  fs.mkdirSync(path.join(DATA, 'collab'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'collab', 'rooms.json'), JSON.stringify({ rooms: [] }))
  fs.writeFileSync(path.join(DATA, 'collab', 'qwen.json'), JSON.stringify({ enabled: true, targets: { primary: { model: 'test' } } }))
}
function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [AGENT, 'schedule', ...args], { cwd: opts.cwd || WS.aheng, env: CHILD_ENV, encoding: 'utf8', timeout: 60000, input: opts.input })
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
}
function runJson(args, opts = {}) {
  const r = run([...args, '--json'], opts)
  let json = null
  try { json = JSON.parse(r.stdout) } catch { }
  return { ...r, json }
}
function runMemo(args, opts = {}) {
  const r = spawnSync(process.execPath, [AGENT, 'memo', ...args], { cwd: opts.cwd || WS.aheng, env: CHILD_ENV, encoding: 'utf8', timeout: 60000, input: opts.input })
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
}
function runMemoJson(args, opts = {}) {
  const r = runMemo([...args, '--json'], opts)
  let json = null
  try { json = JSON.parse(r.stdout) } catch { }
  return { ...r, json }
}
function scheduleDoc() { return JSON.parse(fs.readFileSync(S.SCHEDULES_PATH, 'utf8')) }
function noteDoc() { return JSON.parse(fs.readFileSync(M.NOTES_PATH, 'utf8')) }
function writeOldNotes(now) {
  fs.mkdirSync(path.dirname(M.NOTES_PATH), { recursive: true })
  const iso = (ms) => new Date(ms).toISOString()
  const doc = {
    version: 1, nextSeq: 4, notes: [
      { seq: 1, owner: 'aheng', ownerName: '阿衡', text: '旧格式到期备忘', at: iso(now - 60000), to: null, status: 'open', createdAt: iso(now - 120000), firedAt: null },
      { seq: 2, owner: 'aheng', ownerName: '阿衡', text: '旧格式未来备忘', at: iso(now + 3600000), to: null, status: 'open', createdAt: iso(now), firedAt: null },
      { seq: 3, owner: 'aheng', ownerName: '阿衡', text: '旧格式已完成备忘', at: iso(now - 120000), to: null, status: 'done', createdAt: iso(now - 200000), firedAt: iso(now - 110000), doneAt: iso(now - 100000), doneBy: 'aheng' },
    ],
  }
  fs.writeFileSync(M.NOTES_PATH, JSON.stringify(doc, null, 2) + '\n')
}
async function waitFor(fn, ms = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await sleep(50)
  }
  return false
}
async function stopChild(child) {
  if (!child || child.exitCode !== null) return
  try { child.kill() } catch { }
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    sleep(3000).then(() => { try { child.kill('SIGKILL') } catch { } }),
  ])
}

after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }))

test('schedule：CLI add/list/show/pause/resume/rm、权限和参数边界', () => {
  resetWorld()
  const helps = spawnSync(process.execPath, [AGENT, 'help'], { env: CHILD_ENV, encoding: 'utf8' })
  assert.match(helps.stdout, /schedule（定时任务）/)
  const h = run(['help'])
  assert.equal(h.code, 0, h.out)
  assert.match(h.out, /add "<正文>" --every 1h/)

  const addr = runJson(['add', '提醒喝水', '--every', '1m', '--to', 'qwen', '--as', 'aheng'])
  assert.equal(addr.code, 0, addr.out)
  const sc = addr.json.schedule
  assert.equal(sc.seq, 1)
  assert.equal(sc.owner, 'aheng')
  assert.equal(sc.text, '提醒喝水')
  assert.equal(sc.every, '1m')
  assert.equal(sc.everyMs, 60000)
  assert.equal(sc.to, 'qwen')
  assert.equal(sc.status, 'active')
  assert.ok(Date.parse(sc.nextRunAt) > Date.now())
  assert.deepEqual(sc.runs, [])

  // 接收人和主人能看；其他成员不能看；不能管理
  for (const who of ['qwen', 'owner']) {
    const list = runJson(['list', '--as', who])
    assert.equal(list.code, 0, list.out)
    assert.equal(list.json.schedules.length, 1)
  }
  assert.equal(runJson(['list', '--as', 'yu']).json.schedules.length, 0)
  assert.equal(run(['show', '1', '--as', 'yu']).code, 1)
  assert.equal(run(['pause', '1', '--as', 'qwen']).code, 1, '接收人不能暂停')
  assert.equal(run(['resume', '1', '--as', 'qwen']).code, 1, '接收人不能恢复')
  assert.equal(run(['rm', '1', '--as', 'qwen']).code, 1, '接收人不能删除')

  // 创建者可暂停/恢复，主人也可管理
  const p1 = runJson(['pause', '1', '--as', 'aheng'])
  assert.equal(p1.code, 0, p1.out)
  assert.equal(p1.json.schedule.status, 'paused')
  assert.ok(p1.json.schedule.pausedAt)
  assert.match(run(['show', '1', '--as', 'aheng']).out, /状态：已暂停（暂停于 /)
  const p2 = runJson(['pause', '1', '--as', 'owner'])
  assert.equal(p2.code, 0, p2.out)
  assert.equal(p2.json.already, true)
  const r1 = runJson(['resume', '1', '--as', 'owner'])
  assert.equal(r1.code, 0, r1.out)
  assert.equal(r1.json.schedule.status, 'active')
  assert.equal(r1.json.already, false)
  const resumedShow = run(['show', '1', '--as', 'aheng']).out
  assert.match(resumedShow, /状态：运行中（上次暂停于 .*；恢复于 /)
  assert.doesNotMatch(resumedShow, /状态：运行中（暂停于 /)

  // 不带 --to = 只亮备忘红点；--at 接受未来本地时间；--in 接受时长
  const noTarget = runJson(['add', '只亮红点', '--every', '2h', '--as', 'aheng'])
  assert.equal(noTarget.code, 0, noTarget.out)
  assert.equal(noTarget.json.schedule.to, null)
  const future = new Date(Date.now() + 3600000)
  const pad = (n) => String(n).padStart(2, '0')
  const atText = future.getFullYear() + '-' + pad(future.getMonth() + 1) + '-' + pad(future.getDate()) + ' ' + pad(future.getHours()) + ':' + pad(future.getMinutes())
  const at = runJson(['add', '指定首次时间', '--every', '1d', '--at', atText, '--as', 'aheng'])
  assert.equal(at.code, 0, at.out)
  const inR = runJson(['add', '稍后开始', '--every', '3h', '--in', '10m', '--as', 'aheng'])
  assert.equal(inR.code, 0, inR.out)

  // 参数边界和拒绝机器人 / 主人自提醒
  for (const args of [
    ['add', 'x', '--every', '30s', '--as', 'aheng'],
    ['add', 'x', '--every', '1m', '--at', '2000-01-01 00:00', '--as', 'aheng'],
    ['add', 'x', '--every', '1m', '--at', atText, '--in', '10m', '--as', 'aheng'],
    ['add', 'x', '--as', 'aheng'],
    ['add', '   ', '--every', '1m', '--as', 'aheng'],
    ['add', 'x', '--every', '1m', '--to', 'wechat', '--as', 'aheng'],
    ['add', 'x', '--every', '1m', '--to', 'owner', '--as', 'owner'],
    ['add', 'x', '--every', '1m', '--to', 'nobody', '--as', 'aheng'],
    ['list', '--as', 'wechat'],
    ['add', 'x', '--every', '1m', '--as', 'wechat'],
    ['show', 'nope', '--as', 'aheng'],
    ['show', '99', '--as', 'aheng'],
    ['unknown', '--as', 'aheng'],
  ]) assert.equal(run(args).code, 1, args.join(' '))

  const removed = runJson(['rm', '1', '--as', 'aheng'])
  assert.equal(removed.code, 0, removed.out)
  assert.equal(removed.json.removed.seq, 1)
  assert.equal(runJson(['list', '--as', 'aheng']).json.schedules.length, 3)
})

test('schedule：到期生成 memo、重复 tick/崩溃恢复不重复、跳过边界与不执行命令', () => {
  resetWorld()
  const base = Date.now() + 3600000
  const marker = path.join(TMP_ROOT, 'must-not-exist')
  const sc = S.addSchedule(actor('aheng'), {
    text: '命令不应执行 $(touch "' + marker + '")',
    everyMs: 60000, every: '1m', firstAtMs: base + 60000, to: null, now: base,
  })
  assert.equal(sc.seq, 1)
  assert.equal(sc.status, 'active')

  const before = S.tickSchedules({ now: base + 59999 })
  assert.deepEqual(before.results, [])
  assert.equal(fs.existsSync(M.NOTES_PATH), false)

  const t1 = base + 60000
  const first = S.tickSchedules({ now: t1 })
  assert.equal(first.error, null)
  assert.equal(first.results.length, 1)
  assert.equal(first.results[0].ok, true)
  let notes = M.readNotes().notes
  assert.equal(notes.length, 1)
  assert.equal(notes[0].scheduleSeq, 1)
  assert.equal(notes[0].scheduleOccurrenceAt, new Date(t1).toISOString())
  assert.equal(notes[0].at, new Date(t1).toISOString())
  assert.equal(notes[0].owner, 'aheng')
  assert.equal(notes[0].text, '【周期提醒 #1】命令不应执行 $(touch "' + marker + '")')
  assert.equal(fs.existsSync(marker), false, '正文只是文字，不应执行命令')
  let doc = scheduleDoc()
  assert.equal(doc.schedules[0].nextRunAt, new Date(t1 + 60000).toISOString())
  assert.equal(doc.schedules[0].runs.length, 1)
  assert.equal(doc.schedules[0].runs[0].memoSeq, notes[0].seq)
  assert.equal(doc.schedules[0].runs[0].skipped, 0)

  // 同一时刻重复 tick 不再生成；执行记录不增加
  const again = S.tickSchedules({ now: t1 })
  assert.deepEqual(again.results, [])
  assert.equal(M.readNotes().notes.length, 1)
  assert.equal(scheduleDoc().schedules[0].runs.length, 1)

  // 崩溃恢复：memo 已写但 schedule 还停在旧 nextRunAt → 下一 tick 找回同一条备忘，不重复
  doc = scheduleDoc()
  doc.schedules[0].nextRunAt = new Date(t1).toISOString()
  S.writeDoc(doc)
  const recovered = S.tickSchedules({ now: t1 })
  assert.equal(recovered.error, null)
  assert.equal(recovered.results.length, 1)
  assert.equal(recovered.results[0].ok, true)
  assert.equal(recovered.results[0].recovered, true)
  assert.equal(M.readNotes().notes.length, 1, '同一周期不能重复生成')
  doc = scheduleDoc()
  assert.equal(doc.schedules[0].runs.length, 2)
  assert.equal(doc.schedules[0].runs[1].recovered, true)
  assert.equal(doc.schedules[0].nextRunAt, new Date(t1 + 60000).toISOString())

  // 周期下限 1 分钟；上限 10 年；首次时间必须是将来的合法时间
  assert.throws(() => S.addSchedule(actor('aheng'), { text: 'x', everyMs: 59999, every: '59s', firstAtMs: base + 59999, now: base }), /最少 1 分钟/)
  assert.throws(() => S.addSchedule(actor('aheng'), { text: 'x', everyMs: S.MAX_EVERY_MS + 1, every: 'x', firstAtMs: base + 60000, now: base }), /最多 10 年/)
  assert.throws(() => S.addSchedule(actor('aheng'), { text: 'x', everyMs: 60000, every: '1m', firstAtMs: base, now: base }), /已经到了/)

  // 错过多个周期：只补最近一次，记录 skipped
  resetWorld()
  const s2 = S.addSchedule(actor('aheng'), { text: '补一次', everyMs: 60000, every: '1m', firstAtMs: base + 60000, now: base })
  const t2 = base + 180000 + 1
  const catchUp = S.tickSchedules({ now: t2 })
  assert.equal(catchUp.results.length, 1)
  assert.equal(catchUp.results[0].skipped, 2)
  assert.equal(catchUp.results[0].occurrenceAt, new Date(base + 180000).toISOString())
  notes = M.readNotes().notes
  assert.equal(notes.length, 1)
  assert.equal(notes[0].at, new Date(base + 180000).toISOString())
  doc = scheduleDoc()
  assert.equal(doc.schedules.find((x) => x.seq === s2.seq).nextRunAt, new Date(base + 240000).toISOString())
  assert.equal(doc.schedules.find((x) => x.seq === s2.seq).runs[0].skipped, 2)
})

test('schedule：暂停不生成、恢复跳到下一个未来周期且不补发暂停期间', () => {
  resetWorld()
  const base = Date.now() + 3600000
  const s = S.addSchedule(actor('aheng'), { text: '暂停恢复测试', everyMs: 60000, every: '1m', firstAtMs: base + 60000, to: null, now: base })
  const pause = S.pauseSchedule(s.seq, actor('aheng'), { now: base })
  assert.equal(pause.already, false)
  const pausedAtDue = S.tickSchedules({ now: base + 60000 + 5000 })
  assert.deepEqual(pausedAtDue.results, [])
  assert.equal(fs.existsSync(M.NOTES_PATH), false)
  const resumedAt = base + 185000
  const resume = S.resumeSchedule(s.seq, actor('aheng'), { now: resumedAt })
  assert.equal(resume.already, false)
  assert.equal(resume.skippedPaused, 3)
  assert.equal(resume.schedule.nextRunAt, new Date(base + 240000).toISOString())
  assert.deepEqual(S.tickSchedules({ now: resumedAt }).results, [], '恢复后不立即补暂停期间的周期')
  assert.equal(fs.existsSync(M.NOTES_PATH), false)
  const due = S.tickSchedules({ now: base + 240000 })
  assert.equal(due.results.length, 1)
  assert.equal(M.readNotes().notes.length, 1)
  assert.equal(S.resumeSchedule(s.seq, actor('aheng'), { now: base + 240001 }).already, true)
})

test('memo tick：先生成到期周期再结算；旧备忘兼容；dry-run 不写', () => {
  resetWorld()
  const now = Date.now()
  writeOldNotes(now)
  // 先放一条未来首次的周期，再把 nextRunAt 调到已到期（只用于测试时钟边界）
  const s = S.addSchedule(actor('aheng'), { text: '走 memo 结算', everyMs: 60000, every: '1m', firstAtMs: now + 3600000, to: null, now })
  const dueAt = now - 1000
  const doc = scheduleDoc()
  doc.schedules.find((x) => x.seq === s.seq).nextRunAt = new Date(dueAt).toISOString()
  S.writeDoc(doc)

  const dry = runMemoJson(['tick', '--dry-run', '--as', 'owner'])
  assert.equal(dry.code, 0, dry.out)
  assert.ok(dry.json, dry.out)
  assert.equal(dry.json.schedule.results.length, 1)
  assert.equal(dry.json.schedule.results[0].wouldCreate, true)
  assert.equal(fs.readFileSync(M.NOTES_PATH, 'utf8').includes('【周期提醒'), false, 'dry-run 不能写备忘')
  assert.equal(scheduleDoc().schedules.find((x) => x.seq === s.seq).runs.length, 0)

  const real = runMemoJson(['tick', '--as', 'owner'])
  assert.equal(real.code, 0, real.out)
  assert.ok(real.json, real.out)
  assert.equal(real.json.schedule.results.length, 1)
  assert.equal(real.json.schedule.results[0].ok, true)
  const notes = noteDoc().notes
  const oldDue = notes.find((n) => n.seq === 1)
  const gen = notes.find((n) => n.scheduleSeq === s.seq)
  assert.ok(gen, '周期提醒应生成普通备忘')
  assert.match(gen.text, /【周期提醒 #1】走 memo 结算/)
  assert.equal(gen.firedAt !== null, true, '同一轮 memo 结算应把新提醒结掉')
  assert.equal(oldDue.firedAt !== null, true, '旧格式备忘仍然正常到期')
  assert.equal(notes.find((n) => n.seq === 2).firedAt, null)
  assert.equal(notes.find((n) => n.seq === 3).status, 'done')
  assert.equal(scheduleDoc().schedules.find((x) => x.seq === s.seq).runs.length, 1)
})

test('memo clock：复用既有常驻 clock，生成并结算周期备忘；重复 tick 不重复（隔离进程）', async () => {
  resetWorld()
  const now = Date.now()
  writeOldNotes(now)
  const s = S.addSchedule(actor('aheng'), { text: 'clock 驱动', everyMs: 60000, every: '1m', firstAtMs: now + 3600000, to: null, now })
  const doc = scheduleDoc()
  doc.schedules.find((x) => x.seq === s.seq).nextRunAt = new Date(now - 1000).toISOString()
  S.writeDoc(doc)

  const child = spawn(process.execPath, [CLOCK], {
    cwd: TMP_ROOT, env: { ...CHILD_ENV, MEMO_TICK_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let childErr = ''
  child.stderr.on('data', (d) => { childErr += d })
  try {
    const logText = () => { try { return fs.readFileSync(M.CLOCK_LOG_PATH, 'utf8') } catch { return '' } }
    // 只轮询 append 的 clock 日志，避免在 clock 原子替换 notes.json 时同时读取数据文件。
    assert.equal(await waitFor(() => /schedule #1 -> memo #\d+/.test(logText()), 10000), true,
      'clock 应生成周期备忘；stderr=' + childErr + '；log=' + logText().split('\n').slice(-8).join(' | '))
    const memoSeq = Number(/schedule #1 -> memo #(\d+)/.exec(logText())[1])
    assert.equal(await waitFor(() => {
      const text = logText()
      return text.includes('fired #1 owner=aheng') && text.includes('fired #' + memoSeq + ' owner=aheng')
    }, 5000), true, 'clock 应结算旧备忘和新周期备忘；log=' + logText().split('\n').slice(-8).join(' | '))
    await waitFor(() => {
      try { return scheduleDoc().schedules.find((x) => x.seq === s.seq).runs.length >= 1 } catch { return false }
    }, 5000)
    let schedNow = scheduleDoc().schedules.find((x) => x.seq === s.seq)
    const runsBefore = schedNow.runs.length
    assert.equal(runsBefore, 1, JSON.stringify({ runs: schedNow.runs, log: fs.readFileSync(M.CLOCK_LOG_PATH, 'utf8').split('\n').slice(-8) }))
    await sleep(2300)
    const notes = noteDoc().notes
    assert.equal(notes.filter((n) => n.scheduleSeq === s.seq).length, 1, '跨多个 clock tick 不重复生成')
    assert.equal(scheduleDoc().schedules.find((x) => x.seq === s.seq).runs.length, 1)
    assert.equal(notes.find((n) => n.seq === 1).firedAt !== null, true)
    assert.match(fs.readFileSync(M.CLOCK_LOG_PATH, 'utf8'), /schedule #/)
  } finally {
    await stopChild(child)
  }
})

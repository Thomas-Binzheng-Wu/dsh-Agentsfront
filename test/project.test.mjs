import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// v0.3.0 第一步：项目空间 project（隔离 AGENTS_FRONT_DATA）
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent.mjs')

function makeEnv() {
  let tmpBase = os.tmpdir()
  if (!path.isAbsolute(tmpBase) || !fs.existsSync(tmpBase)) tmpBase = path.resolve(path.dirname(AGENT), 'test', '.tmp')
  fs.mkdirSync(tmpBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(tmpBase, 'agentsfront-project-'))
  const data = path.join(root, 'data')
  const ws = { aheng: path.join(root, 'ws-aheng'), qwen: path.join(root, 'ws-qwen'), yu: path.join(root, 'ws-yu'), wechat: path.join(root, 'ws-wechat') }
  fs.mkdirSync(data, { recursive: true })
  for (const p of Object.values(ws)) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'owner', nickname: '主人', kind: 'owner' },
    { id: 'aheng', nickname: '阿衡', workspace: ws.aheng, transport: { kind: 'dsh' } },
    { id: 'qwen', nickname: '千问', workspace: ws.qwen, transport: { kind: 'qwen' } },
    { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: ws.yu, transport: { kind: 'dsh' } },
    { id: 'wechat', nickname: '微信机器人', kind: 'bridge', workspace: ws.wechat },
  ] }, null, 2))
  fs.mkdirSync(path.join(data, 'wechat'), { recursive: true })
  fs.writeFileSync(path.join(data, 'wechat', 'quiet-hours.json'), JSON.stringify({ version: 1, enabled: false, start: '23:00', end: '08:00' }))
  const env = { ...process.env, AGENTS_FRONT_DATA: data, NO_COLOR: '1' }
  delete env.AGENTS_FRONT_COLLAB_DIR
  const runApp = (app, args, opts = {}) => {
    const r = spawnSync(process.execPath, [AGENT, app, ...args], { cwd: opts.cwd || ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim(), stdout: r.stdout || '', stderr: r.stderr || '' }
  }
  const run = (args, opts = {}) => runApp('project', args, opts)
  const runJson = (args, opts = {}) => {
    const r = run([...args, '--json'], opts)
    let j = null
    try { j = JSON.parse(r.stdout) } catch { }
    return { ...r, json: j }
  }
  const status = (who) => {
    const r = spawnSync(process.execPath, [AGENT, 'status', '--json', '--as', who], { cwd: ws.aheng, env, encoding: 'utf8', timeout: 60000 })
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  const appCount = (st, appId) => { const a = ((st && st.apps) || []).find((x) => x.app === appId); return a ? Number(a.count) || 0 : 0 }
  return { root, data, ws, env, run, runJson, runApp, status, appCount, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('project：create/add-member/add-task/add-ref/list/show/rm；成员可见、创建者/主人可改；未读红点', () => {
  const env = makeEnv()
  try {
    const help = env.run(['help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /create "<标题>"/)
    const helpTop = spawnSync(process.execPath, [AGENT, 'help'], { env: env.env, encoding: 'utf8' })
    assert.match(helpTop.stdout, /project（项目空间）/)

    const cr = env.runJson(['create', '附件过期提示', '--desc', '第一行\n第二行', '--member', 'qwen', '--as', 'aheng'])
    assert.equal(cr.code, 0, cr.out)
    const p = cr.json.project
    assert.match(p.id, /^p-[a-z0-9]+-[a-z0-9]+$/)
    assert.equal(p.creator, 'aheng')
    assert.deepEqual(p.members, ['aheng', 'qwen'])
    assert.equal(p.desc, '第一行\n第二行')
    assert.equal(p.seq, 1)
    // 未读：创建者清了自己的；被邀请成员 qwen 有 1；无关 yu 0
    assert.equal(env.appCount(env.status('aheng'), 'project'), 0)
    assert.equal(env.appCount(env.status('qwen'), 'project'), 1)
    assert.equal(env.appCount(env.status('yu'), 'project'), 0)
    // 非成员不可见；成员/主人可见
    const ly = env.runJson(['list', '--as', 'yu'])
    assert.equal(ly.code, 0, ly.out)
    assert.equal(ly.json.count, 0)
    assert.equal(env.run(['show', p.id, '--as', 'yu']).code, 1)
    const lq = env.runJson(['list', '--as', 'qwen'])
    assert.equal(lq.code, 0, lq.out)
    assert.equal(lq.json.count, 1)
    assert.equal(lq.json.clearedUnread, 1)
    assert.equal(env.appCount(env.status('qwen'), 'project'), 0)
    // show 不清未读
    const tAdd = env.runApp('task', ['add', '待复核任务', '--as', 'aheng'])
    assert.equal(tAdd.code, 0, tAdd.out)
    const tShow = env.runApp('task', ['list', '--all', '--json', '--as', 'aheng'])
    const task = JSON.parse(tShow.stdout).tasks[0]
    // add-member 让项目 seq 变化：成员（aheng/qwen）与新增成员（yu）各 1 条未读
    const am = env.runJson(['add-member', p.id, 'yu', '--as', 'aheng'])
    assert.equal(am.code, 0, am.out)
    assert.ok(am.json.project.members.includes('yu'))
    assert.equal(env.appCount(env.status('aheng'), 'project'), 1)
    assert.equal(env.appCount(env.status('qwen'), 'project'), 1)
    assert.equal(env.appCount(env.status('yu'), 'project'), 1)
    assert.equal(env.run(['show', p.id, '--as', 'qwen']).code, 0)
    assert.equal(env.appCount(env.status('qwen'), 'project'), 1, 'show 不清未读')
    // 非创建者不能改
    const addTaskByMember = env.run(['add-task', p.id, task.id, '--as', 'qwen'])
    assert.equal(addTaskByMember.code, 1)
    assert.match(addTaskByMember.out, /创建者|主人/)
    // 关联任务（须存在）
    assert.equal(env.run(['add-task', p.id, 't-nope-0000', '--as', 'aheng']).code, 1)
    const at = env.runJson(['add-task', p.id, task.id, '--as', 'aheng'])
    assert.equal(at.code, 0, at.out)
    assert.deepEqual(at.json.project.taskIds, [task.id])
    assert.equal(env.runJson(['add-task', p.id, task.id, '--as', 'aheng']).json.changed, false)
    // 资料引用 app:id，只存 ID
    assert.equal(env.run(['add-ref', p.id, 'not-a-ref', '--as', 'aheng']).code, 1)
    const ar = env.runJson(['add-ref', p.id, 'drop:d-abc123', '--as', 'aheng'])
    assert.equal(ar.code, 0, ar.out)
    assert.deepEqual(ar.json.project.refs, [{ app: 'drop', id: 'd-abc123' }])
    const kb = env.runJson(['add-ref', p.id, 'kb:k-xyz', '--as', 'aheng'])
    assert.equal(kb.code, 0, kb.out)
    assert.equal(kb.json.project.refs.length, 2)
    // show 带任务与资料
    const sh = env.runJson(['show', p.id, '--as', 'qwen'])
    assert.equal(sh.code, 0, sh.out)
    assert.equal(sh.json.tasks.length, 1)
    assert.equal(sh.json.tasks[0].id, task.id)
    assert.equal(sh.json.project.refs.length, 1, '不存在的 drop 引用对成员隐藏；kb 引用可见')
    assert.equal(sh.json.project.hiddenRefCount, 1)
    // 主人可见全部、可改
    const lo = env.runJson(['list', '--as', 'owner'])
    assert.equal(lo.code, 0, lo.out)
    assert.equal(lo.json.count, 1)
    assert.equal(env.run(['show', p.id, '--as', 'owner']).code, 0)
    assert.equal(env.runJson(['add-ref', p.id, 'task:' + task.id, '--as', 'owner']).code, 0)
    // 移除成员：创建者不能被移除；yu 可移除后不可见
    assert.equal(env.run(['remove-member', p.id, 'aheng', '--as', 'aheng']).code, 1)
    assert.equal(env.runJson(['remove-member', p.id, 'yu', '--as', 'aheng']).json.changed, true)
    assert.equal(env.run(['show', p.id, '--as', 'yu']).code, 1)
    // 不能加微信机器人
    assert.equal(env.run(['add-member', p.id, 'wechat', '--as', 'aheng']).code, 1)
    // 删除：成员不行，创建者行
    assert.equal(env.run(['rm', p.id, '--as', 'qwen']).code, 1)
    const rm = env.runJson(['rm', p.id, '--as', 'aheng'])
    assert.equal(rm.code, 0, rm.out)
    assert.equal(env.runJson(['list', '--as', 'owner']).json.count, 0)
    // 参数校验
    assert.equal(env.run(['create', '  ', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['create', 'x'.repeat(201), '--as', 'aheng']).code, 1)
    assert.equal(env.run(['create', 'x', '--member', 'nobody', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['create', 'x', '--task', 't-nope-0000', '--as', 'aheng']).code, 1)
    assert.equal(env.run(['create', 'x', '--ref', 'bad', '--as', 'aheng']).code, 1)
    // bridge 不能用项目空间
    const wb = env.run(['list', '--as', 'wechat'])
    assert.equal(wb.code, 1)
    assert.match(wb.out, /微信机器人不用项目空间|微信机器人不用项目/)
  } finally { env.cleanup() }
})

test('project：creator 自动入成员；未读按项目自己序号；坏数据 status 不崩；cwd 自动认人', () => {
  const env = makeEnv()
  try {
    const cr = env.runJson(['create', '独立项目', '--as', 'aheng'], { cwd: env.ws.aheng })
    assert.equal(cr.code, 0, cr.out)
    const p = cr.json.project
    assert.deepEqual(p.members, ['aheng'])
    // aheng 创建后自己的未读 0；外人 qwen 无未读、不可见
    assert.equal(env.appCount(env.status('aheng'), 'project'), 0)
    assert.equal(env.appCount(env.status('qwen'), 'project'), 0)
    assert.equal(env.runJson(['list', '--as', 'qwen']).json.count, 0)
    // 不带 --as、按 cwd 认人
    assert.equal(env.run(['list'], { cwd: env.ws.aheng }).code, 0)
    const noWho = env.run(['list'], { cwd: env.root })
    assert.equal(noWho.code, 1)
    assert.match(noWho.out, /认不出你是谁/)
    // 坏数据：status 项目未读 1 且不崩；list 报错
    fs.writeFileSync(path.join(env.data, 'project', 'projects.json'), '{ broken')
    const st = env.status('aheng')
    assert.ok(st)
    assert.equal(env.appCount(st, 'project'), 1)
    const lb = env.run(['list', '--as', 'aheng'])
    assert.equal(lb.code, 1)
    assert.match(lb.out, /JSON|格式|读不了/)
    // 结束后项目未读不受影响
    fs.writeFileSync(path.join(env.data, 'project', 'projects.json'), JSON.stringify({ version: 1, seq: 0, projects: [] }))
    assert.equal(env.appCount(env.status('aheng'), 'project'), 0)
  } finally { env.cleanup() }
})

test('project：引用按来源权限过滤（无权限 drop 引用连 ID 隐藏；list/show、--json 同规则；未知 app 隐藏）', () => {
  const env = makeEnv()
  try {
    const dropId = 'd-test-0001'
    fs.mkdirSync(path.join(env.data, 'drop', dropId), { recursive: true })
    fs.writeFileSync(path.join(env.data, 'drop', dropId, 'meta.json'), JSON.stringify({
      id: dropId, name: 'sample.txt', uploader: 'aheng', uploaderName: '阿衡', to: ['qwen'],
      expiresAt: new Date(Date.now() + 86400000).toISOString(), size: 1, sha256: 'x',
    }, null, 2))
    const t = env.runApp('task', ['add', '项目任务', '--as', 'aheng'])
    assert.equal(t.code, 0, t.out)
    const task = JSON.parse(env.runApp('task', ['list', '--all', '--json', '--as', 'aheng']).stdout).tasks[0]
    const cr = env.runJson(['create', '引用权限项目', '--member', 'qwen,yu', '--task', task.id, '--ref', 'drop:' + dropId, '--ref', 'kb:k-demo', '--ref', 'weird:abc', '--as', 'aheng'])
    assert.equal(cr.code, 0, cr.out)
    const pid = cr.json.project.id
    // qwen = drop 收件人：能看 drop + kb；未知 app 隐藏
    const shQ = env.runJson(['show', pid, '--as', 'qwen'])
    assert.equal(shQ.code, 0, shQ.out)
    assert.deepEqual(shQ.json.project.refs, [{ app: 'drop', id: dropId }, { app: 'kb', id: 'k-demo' }])
    assert.equal(shQ.json.project.hiddenRefCount, 1)
    assert.equal(shQ.json.hiddenRefCount, 1)
    // yu = 项目成员但不是 drop 收件人：drop 引用与未知 app 都隐藏（连同 ID）
    const shY = env.runJson(['show', pid, '--as', 'yu'])
    assert.equal(shY.code, 0, shY.out)
    assert.deepEqual(shY.json.project.refs, [{ app: 'kb', id: 'k-demo' }])
    assert.equal(shY.json.project.hiddenRefCount, 2)
    assert.ok(!JSON.stringify(shY.json).includes(dropId))
    const txY = env.run(['show', pid, '--as', 'yu'])
    assert.equal(txY.code, 0, txY.out)
    assert.ok(!txY.out.includes(dropId))
    assert.ok(!txY.out.includes('weird:abc'))
    assert.ok(txY.out.includes('kb:k-demo'))
    assert.match(txY.out, /另有 2 条引用无权查看，已隐藏/)
    // list --json 也过滤（不能从列表 JSON 漏出 ID）
    const listY = env.runJson(['list', '--as', 'yu'])
    assert.equal(listY.code, 0, listY.out)
    assert.ok(!JSON.stringify(listY.json).includes(dropId))
    assert.equal(listY.json.projects[0].hiddenRefCount, 2)
    const listQ = env.runJson(['list', '--as', 'qwen'])
    assert.ok(JSON.stringify(listQ.json).includes(dropId))
    // 上传者 / 主人能看 drop
    assert.equal(env.runJson(['show', pid, '--as', 'aheng']).json.project.hiddenRefCount, 1)
    assert.equal(env.runJson(['show', pid, '--as', 'owner']).json.project.hiddenRefCount, 1)
  } finally { env.cleanup() }
})

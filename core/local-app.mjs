// vote 和 clipboard 共用的本地 CLI 与单文件事务。所有修改在同一把应用锁下读、校验、替换。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { DATA_ROOT } from './paths.mjs'
import { acquireLock, releaseLock } from './lock.mjs'
import { loadAccounts, whoAmI, findAccount } from './accounts.mjs'

export function localStore(app, key, valid) {
  const dir = path.join(DATA_ROOT, app)
  const file = path.join(dir, key + '.json')
  const lock = path.join(dir, app + '.lock')
  function read() {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') }
    catch (err) { if (err.code === 'ENOENT') return []; throw err }
    let doc
    try { doc = JSON.parse(raw) } catch { throw new Error(app + ' 数据损坏') }
    const rows = doc?.[key]
    if (doc?.version !== 1 || !Array.isArray(rows) || !rows.every(valid) ||
        new Set(rows.map(x => x.id)).size !== rows.length) throw new Error(app + ' 数据格式异常，停止操作')
    return rows
  }
  function transact(fn) {
    const token = acquireLock(lock)
    if (!token) throw new Error(app + ' 正忙，请重试')
    try {
      const rows = read()
      const { result, save = true } = fn(rows, Date.now())
      if (save) {
        const tmp = file + '.tmp-' + randomUUID()
        try {
          fs.writeFileSync(tmp, JSON.stringify({ version: 1, [key]: rows }) + '\n', { flag: 'wx', mode: 0o600 })
          fs.renameSync(tmp, file)
        } finally { fs.rmSync(tmp, { force: true }) }
      }
      return result
    } finally { releaseLock(lock, token) }
  }
  return { read, transact }
}

export function isPerson(account) {
  return !!account?.id && (!account.kind || account.kind === 'owner')
}

export function person(accounts, query) {
  const a = query === undefined ? whoAmI(accounts) : findAccount(accounts, query)
  if (!isPerson(a)) throw new Error('请指定有效的成员或主人账号')
  return a
}

export function localCli(help, commands, handler) {
  const [op, ...args] = process.argv.slice(2)
  if (!op || ['help', '--help', '-h'].includes(op) || args.includes('--help')) return console.log(help)
  const json = args.includes('--json')
  try {
    if (!Object.hasOwn(commands, op)) throw new Error('未知命令，请看 help')
    const [count, flags = {}] = commands[op]
    const options = { as: { type: 'string' }, json: { type: 'boolean' }, ...flags }
    const { values, positionals, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true })
    if (positionals.length !== count) throw new Error('参数数量不对，请看 help')
    const seen = new Set()
    for (const t of tokens) {
      if (t.kind !== 'option' || options[t.name].multiple) continue
      if (seen.has(t.name)) throw new Error('请勿重复传参 --' + t.name)
      seen.add(t.name)
    }
    const accounts = loadAccounts()
    const actor = person(accounts, values.as)
    const { data, text } = handler({ op, actor, accounts, values, positionals })
    console.log(json ? JSON.stringify({ ok: true, ...data }) : text)
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }))
    else console.error(err.message)
    process.exitCode = 1
  }
}

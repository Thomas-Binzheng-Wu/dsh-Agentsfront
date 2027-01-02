import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const agent = fileURLToPath(new URL('../agent.mjs', import.meta.url))

export function fixture(t, app) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-' + app + '-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const accounts = [
    { id: 'a', nickname: '甲', workspace: root }, { id: 'b', nickname: '乙' },
    { id: 'c', nickname: '丙' }, { id: 'owner', kind: 'owner' }, { id: 'bot', kind: 'bridge' },
  ]
  fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify({ accounts }))
  const env = { ...process.env, AGENTS_FRONT_DATA: root, AGENTS_FRONT_COLLAB_DIR: path.join(root, 'collab') }
  const opts = { env, cwd: root, encoding: 'utf8', timeout: 30000 }
  function raw(args, input = '', status = 0) {
    const r = spawnSync(process.execPath, [agent, ...args], { ...opts, input })
    assert.ifError(r.error)
    assert.equal(r.status, status, r.stdout + r.stderr)
    return r.stdout
  }
  const ok = (...args) => JSON.parse(raw([app, ...args, '--json']))
  function deny(pattern, ...args) {
    const data = JSON.parse(raw([app, ...args, '--json'], '', 1))
    assert.equal(data.ok, false)
    assert.match(data.error, pattern)
  }
  const race = (...args) => promisify(execFile)(process.execPath, [agent, app, ...args, '--json'], opts)
  return { root, ok, deny, raw, race }
}

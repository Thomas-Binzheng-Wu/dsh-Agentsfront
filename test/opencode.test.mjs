import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const root = fs.mkdtempSync(path.join(os.tmpdir(),'af-opencode-'))
after(()=>fs.rmSync(root,{recursive:true,force:true}))
process.env.AGENTS_FRONT_DATA = root
delete process.env.AGENTS_FRONT_COLLAB_DIR
const { COLLAB_DIR, resolveDeliveryTarget, ensureOwnerToRoom } = await import('../core/transport.mjs')
fs.mkdirSync(COLLAB_DIR,{recursive:true})
const account = { id:'oc',nickname:'OC',transport:{kind:'opencode',target:'local'} }
const config = (enabled,model='stub/test',accountId='oc') => fs.writeFileSync(path.join(COLLAB_DIR,'opencode-bridge.json'),JSON.stringify({enabled,targets:{local:{model,accountId,workspace:root,exe:process.execPath,agentsFrontCli:import.meta.filename}}}))

test('OpenCode 配置关闭、账号错绑、模型变更和私聊唯一成员',()=>{
  assert.ok(resolveDeliveryTarget(account).error)
  config(false);assert.ok(resolveDeliveryTarget(account).error)
  config(true,'stub/test','another');assert.ok(resolveDeliveryTarget(account).error)
  config(true)
  const route=resolveDeliveryTarget(account)
  assert.equal(route.kind,'opencode')
  assert.equal(route.member.target,'local')
  assert.match(route.member.sessionId,/^[0-9a-f]{64}$/)
  fs.writeFileSync(path.join(COLLAB_DIR,'rooms.json'),'{"rooms":[]}')
  ensureOwnerToRoom(account,route.member)
  const [room]=JSON.parse(fs.readFileSync(path.join(COLLAB_DIR,'rooms.json'))).rooms
  assert.equal(room.id,'owner-to-oc')
  assert.deepEqual(room.members,[route.member])
  config(true,'stub/v2');assert.notEqual(resolveDeliveryTarget(account).member.sessionId,route.member.sessionId)
})

test('两类私聊都不附带回传脚本，拒绝向文本桥投送附件',async()=>{
  const {spawnSync}=await import('node:child_process')
  fs.writeFileSync(path.join(root,'accounts.json'),JSON.stringify({version:1,accounts:[
    {id:'owner',nickname:'主人',kind:'owner'},{id:'tester',nickname:'Tester'},account,
  ]}))
  config(true)
  const run=(...args)=>spawnSync(process.execPath,['agent.mjs',...args,'--dry-run'],{encoding:'utf8',cwd:path.resolve(import.meta.dirname,'..'),timeout:10000})
  for(const [cmd,who] of [['owner-to','owner'],['dm-to','tester']]){
    const r=run(cmd,'oc','BRIDGE-27','--as',who)
    assert.equal(r.status,0,r.stderr)
    assert.match(r.stdout,/BRIDGE-27/)
    assert.doesNotMatch(r.stdout,/agent\.mjs|collab\.mjs/)
  }
  const sample=path.join(root,'test.txt')
  fs.writeFileSync(sample,'test')
  const bad=run('owner-to','oc','--file',sample,'--as','owner')
  assert.equal(bad.status,1)
  assert.match(bad.stderr+bad.stdout,/仅支持文字/)
})

test('OpenCode 绑定指纹随目标会话变化，拒绝坏 ID、重复绑定或独立模式下绑定',()=>{
  const t={accountId:'oc',workspace:root,agentsFrontCli:import.meta.filename,model:'stub/dummy',sessionId:'ses_A'}
  const set=(targets)=>{fs.writeFileSync(path.join(COLLAB_DIR,'opencode-bridge.json'),JSON.stringify({enabled:true,targets}));return resolveDeliveryTarget(account)}
  const a=set({local:t})
  assert.equal(a.kind,'opencode')
  assert.notEqual(a.member.sessionId,set({local:{...t,sessionId:'ses_B'}}).member.sessionId)
  for(const sessionId of ['','xxx','ses_../oops',null])assert.ok(set({local:{...t,sessionId}}).error)
  assert.ok(set({local:t,other:{...t,accountId:'other'}}).error)
  assert.ok(set({local:{...t,mode:'standalone',exe:process.execPath}}).error)
})

import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import { discoveredSessionOptions } from '../../../src/host/composition/first-turn-options.ts'
import { AcpStubAdapter } from '../../../src/host/composition/llm-stub.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function fixture(mode = 'native') {
  const cwd = mkdtempSync(join(tmpdir(), 'native-acp-'))
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }))
  const wire = join(cwd, 'wire')
  const script = `
 const mode=${JSON.stringify(mode)}
 const model={type:'select',id:'model',name:'Model',category:'model',currentValue:'one',options:[{name:'First',value:'one'},{name:'Second',value:'two'}]}
 const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n')
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 require('fs').appendFileSync(${JSON.stringify(wire)},line+'\\n')
 const reply=result=>send({id,result})
 if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:mode==='legacy'?{}:{options:{},systemPrompt:{},resume:{},fork:{}}}})
 if(method==='session/options')return mode==='expired'?send({id,error:{code:-32603,message:'oauth session expired'}}):mode==='broken'?send({id,error:{code:-32603,message:'failed query'}}):mode==='missing'?send({id,error:{code:-32601,message:'not available'}}):reply({configOptions:[model,{type:'select',id:'reasoning_effort',name:'Reasoning',currentValue:'one-only',options:[{value:'one-only',name:'One only'}]}]})
 if(method==='session/new'){
 if(mode==='reject')return send({id,error:{code:-32602,message:'setup refused'}})
 send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'native',description:'Native'}]}}})
 return reply({sessionId:'s',configOptions:[model]})
 }
 if(method==='session/fork')return reply({sessionId:'child'})
 reply({})
 })
 `
  const argv = [process.execPath, '-e', script]
  const config = { command: process.execPath, args: argv.slice(1), env: {}, name: 'native-test' }
  const { seam } = await sharedTestSubprocess()
  const spec = { argv, env: {}, cwd, subprocess: seam }
  const runtime = new AcpSessionRuntime({
    profileId: 'test',
    prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
    config,
    subprocess: seam,
    cwd,
    systemInstruction: 'stable client boundary',
  })
  cleanup.push(() => runtime.close())
  const read = () =>
    readFileSync(wire, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
  return { spec, runtime, read, config, seam }
}

it('resolves current-model metadata without a disposable session but still loads commands on full discovery', async () => {
  const { config, seam, read } = await fixture()
  const adapter = new AcpStubAdapter({
    agents: () => new Map([['acp-test', config]]),
    subprocess: { ok: true, seam },
    probeOptions: { commandDiscoverySettleMs: 10 },
  })
  const single = adapter.resolveCatalog('acp-test', 'one')
  const full = adapter.listModels('acp-test')
  expect((await single).map((m) => m.id)).toEqual(['one', 'two'])
  await full
  expect(read().map((m) => m.method)).toEqual(['initialize', 'session/options', 'initialize', 'session/new'])
  expect(adapter.availableCommands('acp-test')?.[0]?.name).toBe('native')
})
it('uses the full probe when the requested model differs from the reported default', async () => {
  const { spec, read } = await fixture()
  const result = await AcpClientConnection.probe(spec, { resolveModel: 'two' })
  expect(result.sessionId).toBe('s')
  expect(read().map((m) => m.method)).toEqual(['initialize', 'session/options', 'session/new'])
})
it.each(['native', 'legacy', 'missing', 'broken'])(
  'negotiates %s setup and trusts only the actual returned model',
  async (mode) => {
    const { runtime, read } = await fixture(mode)
    await runtime.start(undefined, 'two')
    const sent = read()
    expect(sent.filter((m) => m.method === 'session/options')).toHaveLength(mode === 'legacy' ? 0 : 1)
    const params = sent.find((m) => m.method === 'session/new').params
    expect(params.configOptions).toEqual(mode === 'native' ? [{ configId: 'model', value: 'two' }] : undefined)
    expect(params.systemPrompt).toEqual(
      mode === 'legacy' ? undefined : { mode: 'append', content: [{ type: 'text', text: 'stable client boundary' }] },
    )
    expect(runtime.configOptions?.[0]?.currentValue).toBe('one')
  },
)
it('does not retry a refused session creation with altered defaults', async () => {
  const { runtime, read } = await fixture('reject')
  await expect(runtime.start(undefined, 'two')).rejects.toThrow()
  expect(read().filter((m) => m.method === 'session/new')).toHaveLength(1)
})
it('applies the same append-only instructions on load, resume and fork without altering a saved model', async () => {
  const { spec, read } = await fixture()
  const conn = new AcpClientConnection(spec)
  cleanup.push(() => conn.close())
  await conn.initialize()
  const params = { systemInstruction: 'stable' }
  await conn.loadSession('first', params)
  await conn.resumeSession('second', params)
  await conn.forkSession('second', params)
  const calls = read().slice(1)
  expect(calls.map((m) => m.method)).toEqual(['session/load', 'session/resume', 'session/fork'])
  for (const { params } of calls) {
    expect(params.systemPrompt).toEqual({ mode: 'append', content: [{ type: 'text', text: 'stable' }] })
    expect(params.configOptions).toBeUndefined()
  }
})

it('never treats single-model controls as the fallback catalog for another model', async () => {
  const { config, seam } = await fixture('reject')
  const adapter = new AcpStubAdapter({ agents: () => new Map([['acp-test', config]]), subprocess: { ok: true, seam } })
  await adapter.resolveCatalog('acp-test', 'one')
  const metadata = adapter.probeSnapshot('acp-test')?.result
  if (metadata?.kind !== 'ok') throw Error('preview missing')
  expect(discoveredSessionOptions(metadata, 'two').configOptions).toBeUndefined()
  expect(adapter.configOptionsForModel('acp-test', 'one')?.map((x) => x.id)).toEqual(['reasoning_effort'])
  expect(adapter.configOptionsForModel('acp-test', 'two')).toBeUndefined()
  await expect(adapter.resolveCatalog('acp-test', 'two')).rejects.toThrow()
  expect(adapter.configOptionsForModel('acp-test', 'two')).toBeUndefined()
})

it('does not downgrade an authentication rejection to an unsupported options method', async () => {
  const { runtime, read } = await fixture('expired')
  await expect(runtime.start(undefined, 'two')).rejects.toMatchObject({ kind: 'auth_required' })
  expect(read().map((m) => m.method)).toEqual(['initialize', 'session/options'])
})

it('shares a rejected session creation with a concurrent full-menu reader instead of retrying it', async () => {
  const { config, seam, read } = await fixture('reject')
  const adapter = new AcpStubAdapter({ agents: () => new Map([['acp-test', config]]), subprocess: { ok: true, seam } })
  const results = await Promise.allSettled([adapter.resolveCatalog('acp-test', 'two'), adapter.listModels('acp-test')])
  expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
  expect(read().filter((m) => m.method === 'session/new')).toHaveLength(1)
})

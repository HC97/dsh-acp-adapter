import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { waitForFileGate } from './file-gate.ts'

// Keep the Agent's private history and model across process restarts. Only the
// test controls whether a configuration write is acknowledged, refused or lost.
const directory = process.env.MOCK_SWITCH_DIRECTORY!
const statePath = (id: string) => join(directory, id + '.json')
type State = { model: string; history: string[] }
const modelIds = ['a', 'b']
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const save = (id: string, state: State) => writeFileSync(statePath(id), JSON.stringify(state))
const options = (model: string, id = 'model') => [
  {
    type: 'select',
    id,
    category: 'model',
    name: 'Model',
    currentValue: model,
    options: modelIds.map((value) => ({ name: value.toUpperCase(), value })),
  },
]
// Exercise only the loopback bridge supplied by the isolated Host matrix.
let bridge: string | undefined
async function checkSupplements() {
  if (!bridge) throw new Error('Missing matrix bridge')
  const url = new URL(bridge)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Expected a local MCP endpoint')
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
  const client = new Client({ name: 'matrix-fixture', version: '1' })
  try {
    await client.connect(new StreamableHTTPClientTransport(url))
    const names = (await client.listTools()).tools.map((t) => t.name)
    if (names.includes('bash') || names.includes('pwsh') || !names.includes('skill') || !names.includes('todo_write'))
      throw new Error('Unexpected external tool catalog')
    const office = await client.callTool({ name: 'skill', arguments: { name: 'office' } })
    if (
      !office.isError ||
      !JSON.stringify(office.content).includes('The DSH office skill is unavailable on ACP routes.')
    )
      throw new Error('Expected the explicit Office policy denial')
    const todo = await client.callTool({
      name: 'todo_write',
      arguments: { todos: [{ content: 'Check adapter', status: 'pending' }] },
    })
    if (todo.isError) throw new Error('Host todo failed')
  } finally {
    await client.close()
  }
}
const lifetime = new AbortController()
const input = createInterface({ input: process.stdin })
input.on('close', () => lifetime.abort())
input.on('line', async (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id == null || !method) return
  const result = (value: object) => send({ id, result: value })
  const fail = (message: string) => send({ id, error: { code: -32603, message } })
  const fault = readFileSync(join(directory, 'fault'), 'utf8')
  if (method === 'initialize')
    return result({
      protocolVersion: 1,
      ...(process.env.MOCK_SWITCH_STEERING === 'yes'
        ? { _meta: { steering: { supported: true, idleBehavior: 'promptRequired' } } }
        : {}),
      agentInfo: {
        name: fault === 'other-agent' ? 'replacement' : (process.env.MOCK_SWITCH_AGENT_NAME ?? 'switch-fixture'),
        version: '1',
      },
      agentCapabilities: {
        loadSession: fault !== 'no-cold-restore' && process.env.MOCK_SWITCH_LOAD !== 'no',
        ...(fault === 'host-matrix' ? { mcpCapabilities: { http: true } } : {}),
        promptCapabilities: { image: process.env.MOCK_SWITCH_IMAGE === 'yes' },
      },
    })
  const session: string = method === 'session/new' ? randomUUID() : params?.sessionId
  if (typeof session !== 'string' || !/^[a-f0-9-]+$/.test(session)) return fail('Unknown session')
  const log = (data: object) =>
    appendFileSync(join(directory, 'trace'), JSON.stringify({ method, session, pid: process.pid, ...data }) + '\n')
  if (fault === 'no-cold-restore' && ['session/load', 'session/resume'].includes(method)) {
    log({})
    return fail('No cold restore')
  }
  if (fault === 'host-matrix' && (method === 'session/new' || method === 'session/load'))
    bridge = params.mcpServers?.find((s: { name: string }) => s.name === 'dsh_host')?.url
  if (method === 'session/new') {
    const model = modelIds[0]!
    save(session, { model, history: [] })
    log({})
    return result({ sessionId: session, configOptions: options(model) })
  }
  if (!existsSync(statePath(session))) return fail('The original session is unavailable')
  const state: State = JSON.parse(readFileSync(statePath(session), 'utf8'))
  switch (method) {
    case 'session/load':
      if (fault === 'refuse-second-lease' || fault === 'reset-on-load') {
        state.model = 'a'
        save(session, state)
      }
      const selectorId = fault === 'renamed-selector' ? 'llm_model' : 'model'
      log({ model: state.model, selectorId })
      if (fault === 'unavailable') return fail('The original session could not be loaded')
      if (fault === 'no-snapshot') return result({})
      return result({ configOptions: options(state.model, selectorId) })
    case 'session/set_config_option': {
      const target = params.value
      log({ target, model: state.model, fault })
      if (fault === 'refuse-second-lease') {
        const correction = join(directory, 'previous-correction')
        if (existsSync(correction)) return fail('Cannot restore the target on the final tool connection')
        writeFileSync(correction, 'confirmed')
      }
      if (fault === 'refuse') return fail('Requested model refused')
      if (fault === 'unconfirmed') return result({ configOptions: options(state.model) })
      if (fault === 'disconnect-before') process.exit(0)
      state.model = target
      save(session, state)
      if (fault === 'ambiguous-receipt')
        return result({ configOptions: [...options(target), ...options(target, 'alternative')] })
      if (fault === 'renamed-receipt') return result({ configOptions: options(target, 'changed') })
      if (fault === 'disconnect-after') process.exit(0)
      if (fault === 'hold-ack') {
        log({ applied: target })
        if (
          !(await waitForFileGate(join(directory, 'ack'), lifetime.signal, 'Configuration acknowledgement timed out'))
        )
          return
      }
      return result({ configOptions: options(target) })
    }
    case '_session/steering': {
      const markers =
        (params.prompt as { text?: string }[])
          .map((block) => block.text ?? '')
          .join(' ')
          .match(/SWITCH_TEST_[A-Z]+/g) ?? []
      log({ model: state.model, markers })
      return result({ outcome: 'injected' })
    }
    case 'session/prompt': {
      const text = (params.prompt as { text?: string }[]).map((block) => block.text ?? '').join('\n')
      const markers: string[] = text.match(/SWITCH_TEST_[A-Z]+/g) ?? []
      if (fault === 'host-matrix') {
        try {
          await checkSupplements()
        } catch (error) {
          return fail(error instanceof Error ? error.message : 'Tool probe failed')
        }
      }
      const images = (params.prompt as { type: string; data?: string }[]).filter((block) => block.type === 'image')
      log({
        model: state.model,
        markers,
        history: state.history,
        ...(fault === 'host-matrix' ? { supplementsChecked: true } : {}),
        ...(images.length ? { images: images.map((block) => block.data) } : {}),
      })
      state.history.push(...markers)
      save(session, state)
      if (fault === 'disconnect-after-prompt') process.exit(49)
      if (fault === 'prompt-error') return fail('The selected model rejected the submitted prompt')
      send({
        method: 'session/update',
        params: {
          sessionId: session,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Accepted ' + markers.join(',') },
          },
        },
      })
      if (fault.startsWith('hold-steering') && markers.includes('SWITCH_TEST_ACTIVE')) {
        if (fault === 'hold-steering-drift') {
          state.model = 'a'
          save(session, state)
          send({
            method: 'session/update',
            params: {
              sessionId: session,
              update: { sessionUpdate: 'config_option_update', configOptions: options('a') },
            },
          })
        }
        if (!(await waitForFileGate(join(directory, 'finish-steering'), lifetime.signal, 'Steering timed out'))) return
      }
      return result({ stopReason: 'end_turn' })
    }
    default:
      return send({ id, error: { code: -32601, message: 'Method not found' } })
  }
})

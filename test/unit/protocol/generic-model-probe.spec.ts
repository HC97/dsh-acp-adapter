import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { AcpStubAdapter } from '../../../src/host/composition/llm-stub.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const fixture = fileURLToPath(new URL('../../fixtures/model-config-probe-agent.mjs', import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Event {
  method: string
  sessionId?: string
  phase?: string
  value?: string
  overlap?: boolean
  activeWrites?: number
}

async function probe(
  runtime: 'codebuddy' | undefined,
  env: Record<string, string> = {},
  launch = { command: process.execPath, args: [fixture] },
) {
  const root = mkdtempSync(join(tmpdir(), 'acp-model-probe-'))
  roots.push(root)
  const log = join(root, 'wire.jsonl')
  const provider = 'acp-custom-profile'
  const config = {
    name: 'Custom Agent',
    ...launch,
    env: {
      PROBE_LOG: log,
      PROBE_AGENT_NAME: 'codebuddy-code',
      PROBE_MODEL_COUNT: '3',
      PROBE_INITIAL_CONTROLS: '1',
      ...env,
    },
    ...(runtime === undefined ? {} : { runtime }),
  }
  const stub = new AcpStubAdapter({
    agents: () => new Map([[provider, config]]),
    subprocess: { ok: true, seam: (await sharedTestSubprocess()).seam },
    // Exercise identification from the configured launch while the disposable
    // process speaks the fixture protocol on every platform.
    prepareProbe: async () => ({
      plan: { argv: [process.execPath, fixture], env: config.env },
      cleanup: () => {},
    }),
    probeOptions: { timeoutMs: 5_000, eofGraceMs: 100, termGraceMs: 300 },
  })
  const models = await stub.listModels(provider)
  return {
    models,
    options: (model: string) => stub.configOptionsForModel(provider, model),
    events: readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Event),
  }
}

function expectSerialCleanup(events: readonly Event[]): void {
  const sessions = events.filter((event) => event.method === 'session/new').map((event) => event.sessionId)
  expect(sessions).toEqual(['probe-session-1'])
  for (const sessionId of sessions) {
    expect(events.filter((event) => event.method === 'session/close' && event.sessionId === sessionId)).toHaveLength(1)
    expect(events.filter((event) => event.method === 'session/delete' && event.sessionId === sessionId)).toHaveLength(1)
  }
  expect(events.some((event) => event.overlap || (event.activeWrites ?? 0) > 1)).toBe(false)
  expect(events.some((event) => event.method === 'session/prompt')).toBe(false)
  expect(events.at(-1)?.method).toBe('process/exit')
}

it.each(['generic-acp', 'codebuddy-code', 'OpenCode', ''])(
  'does not write model controls while listing models for %s',
  async (name) => {
    const result = await probe(undefined, { PROBE_AGENT_NAME: name })
    expect(result.models).toHaveLength(3)
    expect(result.events.some((event) => event.method === 'session/set_config_option')).toBe(false)
    expectSerialCleanup(result.events)
  },
)

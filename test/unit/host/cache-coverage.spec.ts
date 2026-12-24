import { describe, expect, it } from 'vitest'
import { cacheCoverageProjection as projection } from '../../../src/host/composition/cache-coverage.ts'

const marker = {
  kind: 'dsh-acp',
  version: 1,
  ownerDshSessionId: 's',
  profileId: 'codex',
  profileGeneration: 1,
  agentSessionId: 'a',
  bindingEpoch: 1,
  launchFingerprint: 'x',
  committedPromptOrdinal: 1,
  committedActivitySeq: 1,
}
const sample = (cacheReadTokens?: number) => ({
  inputTokens: 75,
  outputTokens: 25,
  ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
})
function settle(turn: number, cache?: number, acp = true) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: 1,
      usage: sample(cache),
      message: { source: acp ? { replayState: { response: marker } } : {} },
      stream: [],
    },
  }
}
function view(...events: unknown[]) {
  let state = projection.init()
  for (const event of events) state = projection.apply(state, event as never)
  return projection.wire.view(projection.stateSchema.parse(state))
}
describe('session cache reporting', () => {
  it('distinguishes absent and true zero, including mixed histories and repeated snapshots', () => {
    expect(view(settle(1, undefined, false))).toBeNull()
    expect(view(settle(1))).toBe('unknown')
    expect(view(settle(1, 0))).toBeNull()
    expect(view(settle(1, 60), settle(2))).toBe('partial')
    expect(view(settle(1, undefined, false), settle(2, 0))).toBe('partial')
    expect(view(settle(1), settle(1), settle(1, 0))).toBeNull()
    expect(view({ ...settle(1), data: { ...settle(1).data, usage: { inputTokens: 0, outputTokens: 25 } } })).toBeNull()
  })
  it('follows the last stream usage, the final message and retry boundaries', () => {
    const attempt = {
      type: 'assistant/attempt',
      data: {
        turn: 1,
        step: 1,
        stream: [
          { type: 'chunk', chunk: { type: 'usage', usage: sample(5) } },
          { type: 'chunk', chunk: { type: 'usage', usage: sample() } },
        ],
      },
    }
    const failed = {
      ...attempt,
      data: {
        ...attempt.data,
        stream: [
          ...attempt.data.stream,
          { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error' }, replayState: { response: marker } } },
        ],
      },
    }
    expect(view(failed)).toBe('unknown')
    expect(view(attempt)).toBeNull()
    const retry = { type: 'llm/retry-started', data: { turn: 1, step: 1 } }
    expect(view(attempt, settle(1, 0))).toBeNull()
    expect(view(attempt, retry, settle(1, 0))).toBe('partial')
    expect(view({ ...settle(1), data: { ...settle(1, 0).data, stream: attempt.data.stream } })).toBeNull()
  })
})

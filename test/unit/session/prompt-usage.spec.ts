import { describe, expect, it } from 'vitest'
import { hasConfirmedPerTurnPromptUsage } from '../../../src/agents/compatibility.ts'
import { translateAcpPromptUsage } from '../../../src/domain/session/prompt-usage.ts'

describe('hasConfirmedPerTurnPromptUsage', () => {
  it('enables native per-turn usage only for empirically verified Antigravity and Codex peers', () => {
    expect(hasConfirmedPerTurnPromptUsage(undefined, 'antigravity')).toBe(true)
    expect(hasConfirmedPerTurnPromptUsage(undefined, 'codex')).toBe(true)
    expect(hasConfirmedPerTurnPromptUsage('Antigravity ACP Server', undefined)).toBe(true)
    expect(hasConfirmedPerTurnPromptUsage('@agentclientprotocol/codex-acp', undefined)).toBe(true)

    expect(hasConfirmedPerTurnPromptUsage(undefined, undefined)).toBe(false)
    expect(hasConfirmedPerTurnPromptUsage(undefined, 'unbound')).toBe(false)
    expect(hasConfirmedPerTurnPromptUsage('claude-code-acp', 'claude')).toBe(false)
    expect(hasConfirmedPerTurnPromptUsage('opencode', 'opencode')).toBe(false)
  })
})

describe('translateAcpPromptUsage', () => {
  it('translates live codex-acp 2.16.1 per-turn disjoint prompt usage payloads', () => {
    expect(
      translateAcpPromptUsage({
        totalTokens: 19520,
        inputTokens: 8251,
        cachedReadTokens: 11264,
        cachedWriteTokens: 0,
        outputTokens: 5,
        thoughtTokens: 0,
      }),
    ).toEqual({
      inputTokens: 8251,
      outputTokens: 5,
      totalTokens: 19520,
      cacheReadTokens: 11264,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    })

    expect(
      translateAcpPromptUsage({
        totalTokens: 19544,
        inputTokens: 27,
        cachedReadTokens: 19512,
        cachedWriteTokens: 0,
        outputTokens: 5,
        thoughtTokens: 0,
      }),
    ).toEqual({
      inputTokens: 27,
      outputTokens: 5,
      totalTokens: 19544,
      cacheReadTokens: 19512,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    })
  })

  it('translates live agy 1.6.1 per-turn disjoint prompt usage payloads including thoughtTokens', () => {
    expect(
      translateAcpPromptUsage({
        inputTokens: 11576,
        outputTokens: 19,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 17,
        totalTokens: 11595,
      }),
    ).toEqual({
      inputTokens: 11576,
      outputTokens: 19,
      totalTokens: 11595,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 17,
    })

    expect(
      translateAcpPromptUsage({
        inputTokens: 2293,
        outputTokens: 19,
        cachedReadTokens: 9380,
        cachedWriteTokens: 0,
        thoughtTokens: 17,
        totalTokens: 11692,
      }),
    ).toEqual({
      inputTokens: 2293,
      outputTokens: 19,
      totalTokens: 11692,
      cacheReadTokens: 9380,
      cacheWriteTokens: 0,
      reasoningTokens: 17,
    })
  })

  it('normalizes aggregate prompt_tokens payloads and separately counted thoughtTokens', () => {
    expect(
      translateAcpPromptUsage({
        totalTokens: 11260,
        inputTokens: 11227,
        outputTokens: 33,
        cachedReadTokens: 384,
      }),
    ).toEqual({
      inputTokens: 10843,
      outputTokens: 33,
      totalTokens: 11260,
      cacheReadTokens: 384,
    })

    expect(
      translateAcpPromptUsage({
        totalTokens: 140,
        inputTokens: 100,
        cachedReadTokens: 10,
        outputTokens: 20,
        thoughtTokens: 10,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 30,
      totalTokens: 140,
      cacheReadTokens: 10,
      reasoningTokens: 10,
    })
  })

  it('rejects absent, zero, malformed, or contradictory usage payloads', () => {
    expect(translateAcpPromptUsage(undefined)).toBeUndefined()
    expect(translateAcpPromptUsage(null)).toBeUndefined()
    expect(translateAcpPromptUsage({ totalTokens: 0, inputTokens: 0, outputTokens: 0 })).toBeUndefined()
    expect(translateAcpPromptUsage({ totalTokens: 10, inputTokens: -1, outputTokens: 11 })).toBeUndefined()
    expect(translateAcpPromptUsage({ totalTokens: 10.5, inputTokens: 5.5, outputTokens: 5 })).toBeUndefined()
    expect(translateAcpPromptUsage({ totalTokens: 100, inputTokens: 50, outputTokens: 20 })).toBeUndefined()
    expect(
      translateAcpPromptUsage({ totalTokens: 120, inputTokens: 100, outputTokens: 20, thoughtTokens: 25 }),
    ).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'
import { effectiveRuntimeOf, ACP_AGENT_IDS } from '../../../src/contract/agent-config.ts'
import { modelProbeOptions, executableOverrideEnvFor } from '../../../src/agents/compatibility.ts'

describe('Agent compatibility boundaries', () => {
  it('keeps manual generic ACP profiles usable without adding a runtime', () => {
    expect(effectiveRuntimeOf('custom', { catalogId: 'codebuddy-code' } as {})).toBeUndefined()
    expect(modelProbeOptions(undefined)).toEqual({ probeModelConfigOptions: false, probeModelConfigConcurrency: 1 })
    expect(executableOverrideEnvFor(undefined)).toBeUndefined()
  })

  it('uses serial model discovery only on supported adapter routes', () => {
    for (const runtime of ['codex', 'antigravity'] as const)
      expect(modelProbeOptions(runtime)).toEqual({ probeModelConfigOptions: true, probeModelConfigConcurrency: 1 })
  })
  it('keeps opaque IDs generic and recognizes the actual launch command', () => {
    expect(ACP_AGENT_IDS).toEqual(['codex', 'antigravity'])
    for (const id of ['kimi', 'codex', 'antigravity', 'demo']) {
      expect(effectiveRuntimeOf(id, { command: 'other', runtime: 'kimi' })).toBeUndefined()
      expect(effectiveRuntimeOf(id, { command: 'agy', args: ['acp'], runtime: 'opaque' })).toBe('antigravity')
      expect(effectiveRuntimeOf(id, { command: 'codex-acp', runtime: 'opaque' })).toBe('codex')
      expect(effectiveRuntimeOf(id, { command: './agy', args: ['acp'] })).toBeUndefined()
    }
    expect(effectiveRuntimeOf('kimi', { runtime: 'codex' })).toBe('codex')
  })
})

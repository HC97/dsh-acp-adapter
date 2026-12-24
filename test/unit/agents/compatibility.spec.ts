import { describe, expect, it } from 'vitest'
import { effectiveRuntimeOf, retiredAgentReason, ACP_AGENT_IDS } from '../../../src/contract/agent-config.ts'
import { modelProbeOptions, executableOverrideEnvFor } from '../../../src/agents/compatibility.ts'

describe('Agent compatibility boundaries', () => {
  it('keeps manual generic ACP profiles usable without adding a runtime', () => {
    expect(effectiveRuntimeOf('custom', { catalogId: 'codebuddy-code' } as {})).toBeUndefined()
    expect(retiredAgentReason('custom')).toBeUndefined()
    expect(modelProbeOptions(undefined)).toEqual({ probeModelConfigOptions: false, probeModelConfigConcurrency: 1 })
    expect(executableOverrideEnvFor(undefined)).toBeUndefined()
  })

  it('uses serial model discovery only on supported adapter routes', () => {
    for (const runtime of ['codex', 'antigravity'] as const)
      expect(modelProbeOptions(runtime)).toEqual({ probeModelConfigOptions: true, probeModelConfigConcurrency: 1 })
  })
  it('retires explicit and legacy bindings without assigning a generic runtime', () => {
    expect(ACP_AGENT_IDS).not.toContain('kimi')
    expect(retiredAgentReason('custom', { runtime: 'kimi' })).toBeDefined()
    expect(retiredAgentReason('kimi')).toBeDefined()
    expect(retiredAgentReason('kimi', { runtime: 'codex' })).toBeUndefined()
    expect(effectiveRuntimeOf('kimi', { runtime: 'codex' })).toBe('codex')
  })
})

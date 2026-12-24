import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { installAcpSkillInvocationGuard } from '../../../src/host/tools/skill-invocation-guard.ts'

describe('installAcpSkillInvocationGuard', () => {
  it('strips masked built-in and .agents/skills duplicate skill-invocations on ACP routes while preserving enabled skills and native routes', async () => {
    const ctx = new Context()
    let hasCua = false

    ctx.provide('tools')
    ;(ctx as unknown as { tools: unknown }).tools = {
      get: (name: string, scope: unknown) =>
        name === 'cua_run_code' && hasCua && scope === fakeAgent ? {} : undefined,
    }
    ctx.provide('skills')
    ;(ctx as unknown as { skills: unknown }).skills = {
      list: async () => [
        { name: 'workspace-dup', source: 'project-agents', path: '/repo/.agents/skills/workspace-dup/SKILL.md' },
        { name: 'custom-dsh-skill', source: 'dsh-plugin', path: '/plugins/custom/SKILL.md' },
        { name: 'computer-use', source: 'builtin' },
      ],
    }

    // Inner listener simulating @deepseek-ai/dsh-tool-skill appending skill-invocation messages
    ;(ctx as unknown as { on(event: string, listener: (...args: unknown[]) => unknown): void }).on(
      'agent/pre-step',
      async () => ({
        kind: 'enter',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
          {
            role: 'user',
            content: [{ type: 'text', text: 'upgrade' }],
            source: { kind: 'skill-invocation', name: 'dsh-upgrade-plugin' },
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'office' }],
            source: { kind: 'skill-invocation', name: 'office' },
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'cua' }],
            source: { kind: 'skill-invocation', name: 'computer-use' },
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'dup' }],
            source: { kind: 'skill-invocation', name: 'workspace-dup' },
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'custom' }],
            source: { kind: 'skill-invocation', name: 'custom-dsh-skill' },
          },
        ],
      }),
    )

    const nativeNames = new Set<string>()
    installAcpSkillInvocationGuard(ctx, {
      nativeSkillNames: async () => nativeNames,
      ownsProvider: (provider) => provider === 'acp-antigravity',
      readSupplements: () => ({}),
      getProfile: (id) =>
        id === 'antigravity'
          ? { name: 'Google Antigravity', command: 'agy', args: ['acp'], env: {}, runtime: 'antigravity' }
          : undefined,
    })

    const fakeAgent = {
      session: {
        header: { cwd: '/repo' },
        requestHeader: () => ({ config: { provider: 'acp-antigravity' } }),
      },
    }
    const dispatchPreStep = (provider: string) =>
      (
        ctx as unknown as {
          waterfall(
            name: string,
            payload: unknown,
            next: () => Promise<unknown>,
          ): Promise<{ kind: string; messages: { source: { kind: string; name?: string } }[] }>
        }
      ).waterfall(
        'agent/pre-step',
        {
          agent: fakeAgent,
          modelSelection: { provider, model: 'm1' },
          messages: [],
          signal: new AbortController().signal,
        },
        async () => ({ kind: 'enter', messages: [] }),
      )

    // ACP route with office=false, hasCua=false: only user message + custom-dsh-skill survive
    const acpFiltered = await dispatchPreStep('acp-antigravity')
    expect(acpFiltered.messages.map((m) => m.source.name ?? m.source.kind)).toEqual(['user', 'custom-dsh-skill'])

    // Enabling CUA admits computer-use while keeping dsh-upgrade-plugin & workspace-dup blocked
    hasCua = true

    const acpWithSupplements = await dispatchPreStep('acp-antigravity')
    expect(acpWithSupplements.messages.map((m) => m.source.name ?? m.source.kind)).toEqual([
      'user',
      'computer-use',
      'custom-dsh-skill',
    ])

    // Native non-ACP route keeps every message untouched
    nativeNames.add('custom-dsh-skill')
    const collision = await dispatchPreStep('acp-antigravity')
    expect(collision.messages.map((m) => m.source.name ?? m.source.kind)).toEqual(['user', 'computer-use'])

    const nativeUntouched = await dispatchPreStep('deepseek-account')
    expect(nativeUntouched.messages).toHaveLength(6)
  })
})

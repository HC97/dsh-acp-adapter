import { createHash } from 'node:crypto'
import { profileLaunchIdentityHash, acpLaunchFingerprint } from '../../../src/domain/session/launch-fingerprint.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { effectiveRuntimeOf } from '../../../src/contract/agent-config.ts'
import { hasNativeAgentsSkills } from '../../../src/contract/supplements.ts'
import { prepareAcpPrompt } from '../../../src/domain/session/prompt-content.ts'
import {
  resolveAcpHostPromptFilters,
  profilePromptOptions,
} from '../../../src/host/composition/profile-prompt-filters.ts'
import { isToolAllowedByAcpSupplementPolicy } from '../../../src/host/tools/supplement-policy.ts'

const base = { name: 'Example', command: 'custom-acp', args: [], env: {} }
const policy = {
  supportsSessionFork: false,
  createAgentSessionEnabled: false,
  supplements: { schedule: false, cordisInspect: false },
}
it.each(['opencode', 'devin', 'claude', 'codex', 'antigravity'])(
  'keeps host instructions when only profile metadata says %s',
  async (id) => {
    const profile = { ...base, catalogId: id }
    const messages = ['agent-instructions', 'time-context', 'user'].map((kind) => ({
      ...createUserMessage({ content: [{ type: 'text', text: 'MARK_' + kind }], source: { kind: 'user' } }),
      source: { kind },
    })) as ReturnType<typeof createUserMessage>[]
    const promptFilters = resolveAcpHostPromptFilters({
      profileId: id,
      profile,
      policy: { ...policy, runtime: effectiveRuntimeOf(id, profile) },
      cachedSkills: undefined,
      tools: [],
      messages,
      modelContextSnapshots: undefined,
    })
    const { content } = await prepareAcpPrompt(
      messages,
      profilePromptOptions({
        promptFilters,
        deliveredSystem: undefined,
        promptSystem: undefined,
        modelContextSnapshots: undefined,
        priorDeliveredContextKinds: undefined,
        imageEnabled: false,
        attachments: undefined,
        signal: new AbortController().signal,
      }),
    )
    for (const kind of ['agent-instructions', 'time-context', 'user'])
      expect(JSON.stringify(content)).toContain('MARK_' + kind)
    expect(promptFilters.stripWorkingDirectoryContext).toBe(false)
  },
)
it('applies the same native skill and web policy to manual and preset launches', () => {
  for (const command of ['agy', '/opt/bin/agy', 'codex-acp']) {
    const profile = { ...base, command, args: command.endsWith('agy') ? ['acp'] : [] }
    const runtime = effectiveRuntimeOf('test', profile)
    expect(runtime).toBe(command.endsWith('agy') ? 'antigravity' : 'codex')
    expect(hasNativeAgentsSkills('test', profile)).toBe(true)
    expect(isToolAllowedByAcpSupplementPolicy('web_fetch', { ...policy, runtime })).toBe(runtime === 'codex')
  }
  expect(effectiveRuntimeOf('agy', { command: './agy', args: ['acp'] })).toBeUndefined()
  expect(effectiveRuntimeOf('codex', { command: 'wrapper' })).toBeUndefined()
})

it('preserves explicit profile receipts and separates a manual wrapper from an explicit Codex preset', () => {
  const config = { ...base, runtime: 'codex' as const }
  const fingerprint = acpLaunchFingerprint({ profileId: 'codex', config, env: {} })
  expect(acpLaunchFingerprint({ profileId: 'codex', config: base, env: {} })).not.toEqual(fingerprint)
  const receipt = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 16)
  expect(profileLaunchIdentityHash('codex', config, {})).toBe(receipt)
  expect(profileLaunchIdentityHash('codex', base, {})).not.toBe(receipt)
})

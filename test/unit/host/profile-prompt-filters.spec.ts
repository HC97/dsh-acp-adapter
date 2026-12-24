import type { Context } from '@deepseek-ai/cordis'
import type { ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import type { AcpStubAgentConfig } from '../../../src/domain/session/agent-config.ts'
import type { AcpSupplementPolicyState } from '../../../src/host/tools/supplement-policy.ts'
import {
  probeAcpSessionSkills,
  resolveAcpHostPromptFilters,
  profilePromptOptions,
  type SessionSkillsCacheEntry,
} from '../../../src/host/composition/profile-prompt-filters.ts'

function tool(name: string): ToolSchema {
  return { name, description: name, parameters: { type: 'object', properties: {} } }
}

function profile(overrides: Partial<AcpStubAgentConfig> = {}): AcpStubAgentConfig {
  return {
    name: 'Test Agent',
    command: 'agent-cli',
    args: [],
    env: {},
    ...overrides,
  }
}

function basePolicy(overrides: Partial<AcpSupplementPolicyState> = {}): AcpSupplementPolicyState {
  return {
    runtime: 'antigravity',
    supportsSessionFork: false,
    createAgentSessionEnabled: false,
    supplements: {
      schedule: false,
      cordisInspect: false,
    },
    ...overrides,
  }
}

function skillCatalogMessage(names: readonly string[]): UserMessage {
  return {
    id: 'msg-skill-catalog' as never,
    role: 'user',
    source: {
      kind: 'skill-catalog',
      entries: names.map((name) => ({ name })),
    } as never,
    content: [{ type: 'text', text: '' }],
  }
}

describe('probeAcpSessionSkills', () => {
  it('returns undefined when hostRoot or skills service is unavailable', async () => {
    const signal = new AbortController().signal
    expect(
      await probeAcpSessionSkills({
        hostRoot: undefined,
        profileId: 'agy',
        profile: profile({ runtime: 'antigravity' }),
        sessionId: 's1',
        cwd: '/repo',
        signal,
      }),
    ).toBeUndefined()

    const hostWithoutSkills = { get: () => undefined } as unknown as Context
    expect(
      await probeAcpSessionSkills({
        hostRoot: hostWithoutSkills,
        profileId: 'agy',
        profile: profile({ runtime: 'antigravity' }),
        sessionId: 's1',
        cwd: '/repo',
        signal,
      }),
    ).toBeUndefined()
  })

  it('probes skills with cwd/scope/signal and deduplicates .agents/skills only for native agents', async () => {
    const signal = new AbortController().signal
    const agentScope = { id: 's1' }
    const list = vi.fn(async () => [
      { name: 'dsh-host-only', source: 'user-dsh', path: '/home/u/.dsh/skills/dsh-host-only/SKILL.md' },
      { name: 'proj-native', source: 'project-agents', path: '/repo/.agents/skills/proj-native/SKILL.md' },
      { name: 'path-native', source: 'custom', path: '/home/u/.agents/skills/path-native/SKILL.md' },
    ])
    const hostRoot = {
      get: (service: string) => {
        if (service === 'skills') return { list }
        if (service === 'agents') return { get: (id: string) => (id === 's1' ? agentScope : undefined) }
        return undefined
      },
    } as unknown as Context

    const agyEntry = await probeAcpSessionSkills({
      hostRoot,
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      sessionId: 's1',
      cwd: '/repo',
      signal,
    })
    expect(list).toHaveBeenCalledWith({ cwd: '/repo', scope: agentScope, signal })
    expect(agyEntry?.discoveredSkillNames).toEqual(['dsh-host-only', 'proj-native', 'path-native'])
    expect([...(agyEntry?.nativeAgentsSkills ?? [])]).toEqual(['proj-native', 'path-native'])

    const codexEntry = await probeAcpSessionSkills({
      hostRoot,
      profileId: 'codex',
      profile: profile({ runtime: 'codex' }),
      sessionId: 's1',
      cwd: '/repo',
      signal,
    })
    expect([...(codexEntry?.nativeAgentsSkills ?? [])]).toEqual(['proj-native', 'path-native'])

    const genericEntry = await probeAcpSessionSkills({
      hostRoot,
      profileId: 'custom',
      profile: profile({ command: 'custom-acp' }),
      sessionId: 's1',
      cwd: '/repo',
      signal,
    })
    expect(genericEntry?.discoveredSkillNames).toEqual(['dsh-host-only', 'proj-native', 'path-native'])
    expect(genericEntry?.nativeAgentsSkills.size).toBe(0)
  })

  it('swallows skills.list errors and returns undefined', async () => {
    const hostRoot = {
      get: (service: string) =>
        service === 'skills' ? { list: async () => Promise.reject(new Error('disk offline')) } : undefined,
    } as unknown as Context

    expect(
      await probeAcpSessionSkills({
        hostRoot,
        profileId: 'agy',
        profile: profile({ runtime: 'antigravity' }),
        sessionId: 's1',
        cwd: undefined,
        signal: new AbortController().signal,
      }),
    ).toBeUndefined()
  })
})

describe('resolveAcpHostPromptFilters', () => {
  const standardTools = [
    tool('present'),
    tool('ask_user_question'),
    tool('todo_write'),
    tool('skill'),
    tool('web_fetch'),
    tool('read_image'),
    tool('document_convert'),
    tool('cordis_inspect'),
    tool('schedule_create'),
    tool('enter_worktree'),
    tool('send_message'),
    tool('list_agents'),
    tool('bash'),
    tool('mcp__linear__list_issues'),
  ]

  it('distinguishes AGY, Codex, and Generic routes under default supplements', () => {
    const messages = [skillCatalogMessage(['dsh-host-skill'])]

    const agy = resolveAcpHostPromptFilters({
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      policy: basePolicy({ runtime: 'antigravity', supportsSessionFork: false }),
      cachedSkills: undefined,
      tools: standardTools,
      messages,
      modelContextSnapshots: undefined,
    })
    expect(agy.omitAgentInstructions).toBe(true)
    expect(agy.stripHarnessDevContext).toBe(true)
    expect(agy.stripWorkingDirectoryContext).toBe(true)
    expect(agy.stripSubagentContext).toBe(true)
    expect(agy.omitTimeContext).toBe(true)
    expect(agy.suppressEmptySkillCatalog).toBe(true)
    expect(agy.suppressRedundantSnapshotWrapper).toBe(true)
    expect(agy.annotateHostSkillLoader).toBe(true)
    expect(agy.hostSystemPromptFilter?.minimalNativeCli).toBe(true)
    expect(agy.effectiveTools?.map((t) => t.name)).toEqual([
      'present',
      'ask_user_question',
      'todo_write',
      'skill',
      'mcp__linear__list_issues',
    ])
    expect([...(agy.excludedSkills ?? [])].sort()).toEqual(['computer-use', 'dsh-doc', 'dsh-upgrade-plugin', 'office'])

    const codex = resolveAcpHostPromptFilters({
      profileId: 'codex',
      profile: profile({ runtime: 'codex' }),
      policy: basePolicy({ runtime: 'codex', supportsSessionFork: true }),
      cachedSkills: undefined,
      tools: standardTools,
      messages,
      modelContextSnapshots: undefined,
    })
    expect(codex.omitAgentInstructions).toBe(true)
    expect(codex.stripWorkingDirectoryContext).toBe(true)
    expect(codex.omitTimeContext).toBe(true)
    expect(codex.hostSystemPromptFilter?.minimalNativeCli).toBe(true)
    expect(codex.effectiveTools?.map((t) => t.name)).toEqual([
      'present',
      'ask_user_question',
      'todo_write',
      'skill',
      'web_fetch',
      'enter_worktree',
      'mcp__linear__list_issues',
    ])

    const generic = resolveAcpHostPromptFilters({
      profileId: 'custom',
      profile: profile({ command: 'custom-acp' }),
      policy: basePolicy({ runtime: undefined, supportsSessionFork: false }),
      cachedSkills: {
        nativeAgentsSkills: new Set(['proj-native']),
        discoveredSkillNames: ['dsh-host-skill', 'proj-native'],
      },
      tools: standardTools,
      messages,
      modelContextSnapshots: undefined,
    })
    expect(generic.omitAgentInstructions).toBe(false)
    expect(generic.stripHarnessDevContext).toBe(true)
    expect(generic.stripWorkingDirectoryContext).toBe(false)
    expect(generic.omitTimeContext).toBe(false)
    expect(generic.hostSystemPromptFilter?.minimalNativeCli).toBeUndefined()
    expect(generic.effectiveTools?.map((t) => t.name)).toEqual([
      'present',
      'ask_user_question',
      'todo_write',
      'skill',
      'web_fetch',
      'mcp__linear__list_issues',
    ])
    expect(generic.excludedSkills?.has('proj-native')).toBe(false)
  })

  it('dynamically hides skill when only masked built-ins and native .agents/skills remain', () => {
    const cachedSkills: SessionSkillsCacheEntry = {
      nativeAgentsSkills: new Set(['repo-skill']),
      discoveredSkillNames: ['dsh-upgrade-plugin', 'office', 'dsh-doc', 'computer-use', 'repo-skill'],
    }
    const snapshots = [
      {
        source: 'skill-catalog',
        text: '<available_skills>\n- `dsh-upgrade-plugin`: upgrade\n- `office`: docs\n- `repo-skill`: native\n</available_skills>',
      },
    ]

    const hidden = resolveAcpHostPromptFilters({
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      policy: basePolicy({ runtime: 'antigravity' }),
      cachedSkills,
      tools: [tool('present'), tool('skill'), tool('bash')],
      messages: [],
      modelContextSnapshots: snapshots,
    })
    expect(hidden.allowedTools?.has('skill')).toBe(false)
    expect(hidden.effectiveTools?.map((t) => t.name)).toEqual(['present'])
    expect(hidden.excludedSkills?.has('repo-skill')).toBe(true)

    const explicitFalse = resolveAcpHostPromptFilters({
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      policy: basePolicy({ runtime: 'antigravity', hasHostSkills: false }),
      cachedSkills: {
        nativeAgentsSkills: new Set(),
        discoveredSkillNames: ['custom-dsh-skill'],
      },
      tools: [tool('present'), tool('skill')],
      messages: [skillCatalogMessage(['custom-dsh-skill'])],
      modelContextSnapshots: undefined,
    })
    expect(explicitFalse.allowedTools?.has('skill')).toBe(false)

    const keptFromProbed = resolveAcpHostPromptFilters({
      profileId: 'codex',
      profile: profile({ runtime: 'codex' }),
      policy: basePolicy({ runtime: 'codex' }),
      cachedSkills: {
        nativeAgentsSkills: new Set(['repo-skill']),
        discoveredSkillNames: ['repo-skill', 'user-dsh-skill'],
      },
      tools: [tool('present'), tool('skill')],
      messages: [],
      modelContextSnapshots: undefined,
    })
    expect(keptFromProbed.allowedTools?.has('skill')).toBe(true)
    expect(keptFromProbed.excludedSkills?.has('repo-skill')).toBe(true)
    expect(keptFromProbed.excludedSkills?.has('user-dsh-skill')).toBe(false)
  })

  it('links cordisInspect, schedule and CUA toggles to tools, skills, and time context', () => {
    const toolsWithCua = [...standardTools, tool('cua_run_code')]
    const resolved = resolveAcpHostPromptFilters({
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      policy: basePolicy({
        runtime: 'antigravity',
        supplements: {
          schedule: true,
          cordisInspect: true,
        },
      }),
      cachedSkills: {
        nativeAgentsSkills: new Set(),
        discoveredSkillNames: [],
      },
      tools: toolsWithCua,
      messages: [skillCatalogMessage([])],
      modelContextSnapshots: undefined,
    })

    expect(resolved.omitTimeContext).toBe(false)
    expect(resolved.effectiveTools?.map((t) => t.name)).toEqual([
      'present',
      'ask_user_question',
      'todo_write',
      'cordis_inspect',
      'schedule_create',
      'mcp__linear__list_issues',
      'cua_run_code',
    ])
    expect([...(resolved.excludedSkills ?? [])]).toEqual(['dsh-upgrade-plugin', 'office'])
  })

  it('strips subagent context when policy is active and tools are absent or withheld, and stays inert without policy', () => {
    const noTools = resolveAcpHostPromptFilters({
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      policy: basePolicy({ runtime: 'antigravity' }),
      cachedSkills: undefined,
      tools: undefined,
      messages: [],
      modelContextSnapshots: undefined,
    })
    expect(noTools.allowedTools).toEqual(new Set())
    expect(noTools.effectiveTools).toBeUndefined()
    expect(noTools.stripSubagentContext).toBe(true)
    expect(noTools.hostSystemPromptFilter).toEqual({ minimalNativeCli: true, allowedTools: new Set() })
    expect(noTools.excludedSkills?.has('computer-use')).toBe(true)

    const noPolicy = resolveAcpHostPromptFilters({
      profileId: 'agy',
      profile: profile({ runtime: 'antigravity' }),
      policy: undefined,
      cachedSkills: {
        nativeAgentsSkills: new Set(['proj-native']),
        discoveredSkillNames: ['proj-native'],
      },
      tools: [tool('send_message'), tool('bash')],
      messages: [],
      modelContextSnapshots: undefined,
    })
    expect(noPolicy.allowedTools).toBeUndefined()
    expect(noPolicy.effectiveTools?.map((t) => t.name)).toEqual(['send_message', 'bash'])
    expect(noPolicy.hostSystemPromptFilter).toBeUndefined()
    expect(noPolicy.omitAgentInstructions).toBe(true)
    expect(noPolicy.stripHarnessDevContext).toBe(false)
    expect(noPolicy.stripWorkingDirectoryContext).toBe(false)
    expect(noPolicy.stripSubagentContext).toBe(false)
    expect(noPolicy.omitTimeContext).toBe(false)
    expect(noPolicy.suppressEmptySkillCatalog).toBe(false)
    expect(noPolicy.suppressRedundantSnapshotWrapper).toBe(false)
    expect(noPolicy.annotateHostSkillLoader).toBe(false)
    expect([...(noPolicy.excludedSkills ?? [])]).toEqual(['proj-native'])
  })
})

it('shares context filters across steering and rebinds without resending history on steering', () => {
  const messages = [skillCatalogMessage(['review'])]
  const promptFilters = resolveAcpHostPromptFilters({
    profileId: 'test',
    profile: profile(),
    policy: basePolicy(),
    cachedSkills: undefined,
    tools: [],
    messages,
    modelContextSnapshots: undefined,
  })
  const input = {
    promptFilters: { ...promptFilters, omitAgentInstructions: false, stripSubagentContext: true },
    deliveredSystem: 'original',
    promptSystem: 'original',
    priorDeliveredContextKinds: new Set(['skill-catalog'] as const),
    modelContextSnapshots: [],
    attachments: undefined,
    imageEnabled: false,
    signal: new AbortController().signal,
  }
  const normal = profilePromptOptions(input)
  expect(normal).toMatchObject({
    stripSubagentContext: true,
    priorDeliveredContextKinds: input.priorDeliveredContextKinds,
  })
  expect(normal).not.toHaveProperty('system')
  expect(normal).not.toHaveProperty('reboundAgentInstructions')
  expect(normal).not.toHaveProperty('undeliveredHistory')
  expect(profilePromptOptions({ ...input, promptSystem: '' })).toEqual({ ...normal, system: '' })
  expect(profilePromptOptions({ ...input, replay: { kind: 'instructions', messages } })).toEqual({
    ...normal,
    reboundAgentInstructions: messages,
  })
  expect(profilePromptOptions({ ...input, replay: { kind: 'history', messages } })).toEqual({
    ...normal,
    reboundAgentInstructions: messages,
    undeliveredHistory: messages,
  })
  expect(
    profilePromptOptions({
      ...input,
      promptFilters: { ...input.promptFilters, omitAgentInstructions: true },
      replay: { kind: 'history', messages },
    }),
  ).toEqual({ ...normal, omitAgentInstructions: true, undeliveredHistory: messages })
})

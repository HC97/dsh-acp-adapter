import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, {
  createSystemMessage,
  createUserMessage,
  markAgentLoopRequest,
  type SystemMessage,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveAcpSupplements } from '../../../src/contract/supplements.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import type { AcpSidecar } from '../../../src/persistence/sidecar.ts'
import type { DispatchLedgerStore, DispatchRecord } from '../../../src/runtime/session/dispatch-ledger.ts'
import { bridgeDefinitions, createDshToolBridgeKey } from '../../../src/host/tools/bridge-catalog.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import {
  acpSupplementPolicyKey,
  blockedAcpSkillReason,
  hasNativeAgentsSkills,
  hasNativeWorkspaceInstructions,
  isHostMcpTool,
  isNativeAgentsSkillEntry,
  isToolAllowedByAcpSupplementPolicy,
  resolveAcpSupplementTools,
  type AcpSupplementPolicyState,
} from '../../../src/host/tools/supplement-policy.ts'

const FULL_HOST_CANDIDATES = [
  // Layer 1: always-on host base + external MCP connectors
  'present',
  'ask_user_question',
  'todo_write',
  'skill',
  'mcp__playwright__browser_navigate',
  'mcp__linear__list_issues',
  'mcp__notion__load_tools',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  // Layer 2: backend-gap auto supplements
  'web_fetch',
  'read_image',
  // Layer 3A: explicit plugin-settings enhancements
  'document_convert',
  'document_recalculate',
  'document_render',
  'load_workspace_dependencies',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'cordis_inspect',
  // Layer 3B: host-linked & protocol-gated
  'create_agent_session',
  'cua_run_code',
  'forge_list_prs',
  'forge_create_comment',
  'enter_worktree',
  'exit_worktree',
  // Explicitly blocked DSH native tools (zero-conflict boundary)
  'bash',
  'pwsh',
  'read',
  'read_file',
  'write',
  'write_file',
  'edit',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'glob',
  'grep',
  'ls',
  'job_output',
  'job_list',
  'job_kill',
  'lsp',
  'web_search',
  'exit_plan_mode',
  'create_goal',
  'get_goal',
  'update_goal',
  'read_handoff_history',
  'subagent',
  'subagent_fork',
  'subagent_oar',
  'list_subagent_models',
  'list_agents',
  'send_message',
  'wait_agent',
  'interrupt_agent',
  'workflow',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const

const makePolicy = (overrides: Partial<AcpSupplementPolicyState> = {}): AcpSupplementPolicyState => ({
  runtime: 'antigravity',
  supportsSessionFork: false,
  supplements: resolveAcpSupplements(undefined),
  createAgentSessionEnabled: false,
  ...overrides,
})

describe('ACP three-layer supplement policy', () => {
  it('defaults all optional supplements to false and gates agyReadImageFallback on office', () => {
    expect(resolveAcpSupplements(undefined)).toEqual({
      office: false,
      schedule: false,
      cordisInspect: false,
      agyReadImageFallback: false,
    })
    expect(resolveAcpSupplements({ agyReadImageFallback: true })).toEqual({
      office: false,
      schedule: false,
      cordisInspect: false,
      agyReadImageFallback: false,
    })
    expect(resolveAcpSupplements({ office: true, agyReadImageFallback: true })).toEqual({
      office: true,
      schedule: false,
      cordisInspect: false,
      agyReadImageFallback: true,
    })
  })

  it('recognizes external MCP connector tools and MCP resource tools in Layer 1', () => {
    expect(isHostMcpTool('mcp__playwright__browser_click')).toBe(true)
    expect(isHostMcpTool('mcp__tencent-docs__load_tools')).toBe(true)
    expect(isHostMcpTool('list_mcp_resources')).toBe(true)
    expect(isHostMcpTool('list_mcp_resource_templates')).toBe(true)
    expect(isHostMcpTool('read_mcp_resource')).toBe(true)
    expect(isHostMcpTool('read_file')).toBe(false)
    expect(isHostMcpTool('bash')).toBe(false)
  })

  it('exposes minimal host base + host-linked CUA/Forge on Antigravity default, blocking web_fetch, worktree, and all DSH native conflict tools', () => {
    const allowed = resolveAcpSupplementTools(FULL_HOST_CANDIDATES, makePolicy({ runtime: 'antigravity' }))
    expect([...allowed].sort()).toEqual(
      [
        'ask_user_question',
        'cua_run_code',
        'forge_create_comment',
        'forge_list_prs',
        'list_mcp_resource_templates',
        'list_mcp_resources',
        'mcp__linear__list_issues',
        'mcp__notion__load_tools',
        'mcp__playwright__browser_navigate',
        'present',
        'read_mcp_resource',
        'skill',
        'todo_write',
      ].sort(),
    )
    for (const blocked of [
      'web_fetch',
      'read_image',
      'document_convert',
      'schedule_create',
      'cordis_inspect',
      'create_agent_session',
      'enter_worktree',
      'exit_worktree',
      'bash',
      'read',
      'read_file',
      'write',
      'write_file',
      'edit',
      'edit_file',
      'multi_edit',
      'apply_patch',
      'glob',
      'grep',
      'ls',
      'job_output',
      'job_kill',
      'web_search',
      'exit_plan_mode',
      'create_goal',
      'get_goal',
      'update_goal',
      'read_handoff_history',
      'subagent',
      'subagent_fork',
      'subagent_oar',
      'list_subagent_models',
      'list_agents',
      'send_message',
      'wait_agent',
      'interrupt_agent',
      'workflow',
      'team_task_create',
      'team_task_list',
      'team_task_get',
      'team_task_update',
    ]) {
      expect(allowed.has(blocked)).toBe(false)
    }
  })

  it('automatically supplements web_fetch on Codex and gates enter_worktree / exit_worktree on supportsSessionFork', () => {
    const codexNoFork = resolveAcpSupplementTools(
      FULL_HOST_CANDIDATES,
      makePolicy({ runtime: 'codex', supportsSessionFork: false }),
    )
    expect(codexNoFork.has('web_fetch')).toBe(true)
    expect(codexNoFork.has('enter_worktree')).toBe(false)
    expect(codexNoFork.has('exit_worktree')).toBe(false)
    expect(codexNoFork.has('read_image')).toBe(false)

    const codexWithFork = resolveAcpSupplementTools(
      FULL_HOST_CANDIDATES,
      makePolicy({ runtime: 'codex', supportsSessionFork: true }),
    )
    expect(codexWithFork.has('web_fetch')).toBe(true)
    expect(codexWithFork.has('enter_worktree')).toBe(true)
    expect(codexWithFork.has('exit_worktree')).toBe(true)
  })

  it('unlocks Layer 3A supplements, AGY read_image fallback, and create_agent_session only when enabled', () => {
    const agyOffice = makePolicy({
      runtime: 'antigravity',
      supplements: resolveAcpSupplements({ office: true, agyReadImageFallback: true }),
    })
    for (const name of [
      'document_convert',
      'document_recalculate',
      'document_render',
      'load_workspace_dependencies',
      'read_image',
    ]) {
      expect(isToolAllowedByAcpSupplementPolicy(name, agyOffice)).toBe(true)
    }

    // Even with office + agyReadImageFallback enabled, Codex never receives read_image
    const codexOffice = makePolicy({
      runtime: 'codex',
      supplements: resolveAcpSupplements({ office: true, agyReadImageFallback: true }),
    })
    expect(isToolAllowedByAcpSupplementPolicy('document_convert', codexOffice)).toBe(true)
    expect(isToolAllowedByAcpSupplementPolicy('read_image', codexOffice)).toBe(false)

    // Schedule, cordisInspect, createAgentSessionEnabled
    const extras = makePolicy({
      runtime: 'antigravity',
      supplements: resolveAcpSupplements({ schedule: true, cordisInspect: true }),
      createAgentSessionEnabled: true,
    })
    for (const name of [
      'schedule_create',
      'schedule_list',
      'schedule_view',
      'schedule_edit',
      'cordis_inspect',
      'create_agent_session',
    ]) {
      expect(isToolAllowedByAcpSupplementPolicy(name, extras)).toBe(true)
    }
  })

  it('keeps PTC root run_code self-consistent while denying run_code mixed into native registries', () => {
    const policy = makePolicy({ runtime: 'antigravity' })
    expect([...resolveAcpSupplementTools(['run_code'], policy)]).toEqual(['run_code'])
    expect(resolveAcpSupplementTools(['run_code', 'present'], policy).has('run_code')).toBe(false)
    expect(resolveAcpSupplementTools(['run_code', 'present'], policy).has('present')).toBe(true)
  })

  it('blocks skill("office") when office supplement is off and skill("computer-use") when cua_run_code is absent', () => {
    const offPolicy = makePolicy()
    const onPolicy = makePolicy({ supplements: resolveAcpSupplements({ office: true }) })
    const noCua = new Set(['present', 'skill'])
    const withCua = new Set(['present', 'skill', 'cua_run_code'])

    expect(blockedAcpSkillReason('office', offPolicy, noCua)).toMatch(/office/i)
    expect(blockedAcpSkillReason('office', onPolicy, noCua)).toBeUndefined()
    expect(blockedAcpSkillReason('computer-use', offPolicy, noCua)).toMatch(/cua_run_code/i)
    expect(blockedAcpSkillReason('computer-use', offPolicy, withCua)).toBeUndefined()
    expect(blockedAcpSkillReason('custom-dsh-skill', offPolicy, noCua)).toBeUndefined()
  })

  it('identifies native workspace instruction loaders and .agents/skills entries accurately', () => {
    expect(hasNativeWorkspaceInstructions('antigravity', { runtime: 'antigravity', command: 'agy' })).toBe(true)
    expect(hasNativeWorkspaceInstructions('codex', { runtime: 'codex', command: 'codex-acp' })).toBe(true)
    expect(hasNativeWorkspaceInstructions('claude', { runtime: 'claude', command: 'claude-agent-acp' })).toBe(true)
    expect(hasNativeWorkspaceInstructions('my-oc', { command: '/usr/local/bin/opencode' })).toBe(true)
    expect(hasNativeWorkspaceInstructions('test', { command: 'custom-acp' })).toBe(false)

    expect(hasNativeAgentsSkills('antigravity', { runtime: 'antigravity', command: 'agy' })).toBe(true)
    expect(hasNativeAgentsSkills('codex', { runtime: 'codex', command: 'codex-acp' })).toBe(true)
    expect(hasNativeAgentsSkills('test', { command: 'custom-acp' })).toBe(false)

    expect(isNativeAgentsSkillEntry({ source: 'project-agents', path: '/repo/.agents/skills/a/SKILL.md' })).toBe(true)
    expect(isNativeAgentsSkillEntry({ source: 'user-agents', path: '/Users/me/.agents/skills/b/SKILL.md' })).toBe(true)
    expect(isNativeAgentsSkillEntry({ source: 'custom', path: '/repo/.agents/skills/c/SKILL.md' })).toBe(true)
    expect(isNativeAgentsSkillEntry({ source: 'project-dsh', path: '/repo/.dsh/skills/d/SKILL.md' })).toBe(false)
    expect(isNativeAgentsSkillEntry({ source: 'bundled', path: '/app/skills/office/SKILL.md' })).toBe(false)
  })
})

describe('bridgeDefinitions and hot-refresh key integration with supplement policy', () => {
  const cleanups: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('filters catalog definitions and invalidates the bridge cache key whenever supplement policy changes', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.tools.setRoot(new NativeToolRegistry())
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)

    const registerDummy = (name: string) =>
      ctx.tools.register(
        defineTool({
          name,
          description: `Tool ${name}`,
          parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute: async () => 'ok',
        }),
      )
    for (const name of [
      'present',
      'skill',
      'bash',
      'read',
      'subagent',
      'web_fetch',
      'document_convert',
      'schedule_create',
      'enter_worktree',
      'mcp__playwright__click',
    ]) {
      registerDummy(name)
    }

    const { agent } = await ctx.agents.create({
      sessionId: SessionId('policy-bridge-session'),
      agentOptions: { provider: 'acp-antigravity', model: 'default' },
      meta: { cwd: process.cwd() },
    })
    const step = ToolStep.capture(ctx.tools, agent)
    const schemas: readonly ToolSchema[] = step.declarations
    const keyOf = createDshToolBridgeKey(() => ({
      agent,
      toolStep: step,
      signal: new AbortController().signal,
      turn: 1,
      step: 1,
      isActive: () => true,
    }))

    let policy = makePolicy({ runtime: 'antigravity', supportsSessionFork: false })
    const readPolicy = () => policy

    const agyBase = bridgeDefinitions(ctx, agent.id, schemas, undefined, readPolicy)
    expect([...agyBase!.definitions.keys()].sort()).toEqual(['mcp__playwright__click', 'present', 'skill'])
    const keyBase = keyOf(ctx, agent.id, schemas, readPolicy)

    // Native host registry still keeps bash/read/subagent untouched
    expect(ctx.tools.get('bash', agent)).toBeDefined()
    expect(ctx.tools.get('subagent', agent)).toBeDefined()

    // Turning on office supplement changes both definitions and cache key immediately
    policy = makePolicy({
      runtime: 'antigravity',
      supplements: resolveAcpSupplements({ office: true }),
    })
    const agyOffice = bridgeDefinitions(ctx, agent.id, schemas, undefined, readPolicy)
    expect([...agyOffice!.definitions.keys()].sort()).toEqual([
      'document_convert',
      'mcp__playwright__click',
      'present',
      'skill',
    ])
    const keyOffice = keyOf(ctx, agent.id, schemas, readPolicy)
    expect(keyOffice).not.toEqual(keyBase)
    expect(acpSupplementPolicyKey(policy)).not.toEqual(acpSupplementPolicyKey(makePolicy()))

    // Switching to Codex with fork support exposes web_fetch and enter_worktree
    policy = makePolicy({ runtime: 'codex', supportsSessionFork: true })
    const codexFork = bridgeDefinitions(ctx, agent.id, schemas, undefined, readPolicy)
    expect([...codexFork!.definitions.keys()].sort()).toEqual([
      'enter_worktree',
      'mcp__playwright__click',
      'present',
      'skill',
      'web_fetch',
    ])
    expect(keyOf(ctx, agent.id, schemas, readPolicy)).not.toEqual(keyOffice)
  })

  it('prunes host system prompt sections, masks disabled/native skills, and skips duplicate AGENTS.md in AcpProfileAdapter', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('skills', {
      list: async () => [
        { name: 'office', source: 'bundled', path: '/app/skills/office/SKILL.md' },
        {
          name: 'workspace-native',
          source: 'project-agents',
          path: '/workspace/.agents/skills/workspace-native/SKILL.md',
        },
        { name: 'dsh-only-skill', source: 'project-dsh', path: '/workspace/.dsh/skills/dsh-only-skill/SKILL.md' },
      ],
    } as never)

    const ledgerRecords: DispatchRecord[] = []
    const ledger: DispatchLedgerStore = {
      async begin(record) {
        ledgerRecords.push(record)
      },
      async settle(_sessionId, key) {
        const index = ledgerRecords.findIndex((item) => item.key === key)
        if (index >= 0) ledgerRecords[index] = { ...ledgerRecords[index]!, state: 'settled' }
      },
      async read(_sessionId, key) {
        return ledgerRecords.find((item) => item.key === key)
      },
    }
    const sidecar = {
      append: async () => undefined,
      readLatestBinding: async () => undefined,
      readModeIntent: async () => undefined,
      readRecoveryState: async () => undefined,
      writeRecoveryState: async () => undefined,
      writeOptionSnapshot: async () => undefined,
    } as unknown as AcpSidecar

    const catalogText = [
      '<system-reminder>',
      'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
      '',
      '<available_skills>',
      '- `office`: Word, PowerPoint, and Excel workflows.',
      '- `computer-use`: Desktop automation.',
      '- `workspace-native`: Native project skill from .agents/skills.',
      '- `dsh-only-skill`: Host-only DSH skill.',
      '</available_skills>',
      '</system-reminder>',
    ].join('\n')

    const sysMsg: SystemMessage = {
      ...createSystemMessage(''),
      content: [
        { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
        { type: 'text', text: 'Use present for deliverables.' },
        { type: 'text', text: 'Run commands via bash.' },
        { type: 'text', text: 'Fetch pages via web_fetch.' },
        { type: 'text', text: 'Use subagent for delegation.' },
      ],
      source: {
        kind: 'system-prompt',
        sections: [
          { name: 'harness:identity', state: 'active', order: 1, contentIndex: 0 },
          { name: 'tool:present', state: 'active', order: 2, contentIndex: 1 },
          { name: 'tool:bash', state: 'active', order: 3, contentIndex: 2 },
          { name: 'tool:web_fetch', state: 'active', order: 4, contentIndex: 3 },
          { name: 'tool:subagent', state: 'active', order: 5, contentIndex: 4 },
        ],
      },
    }
    const agentInstructionsMsg = createUserMessage({
      content: [{ type: 'text', text: 'DUPLICATE_WORKSPACE_AGENTS_MD' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] } as never,
    })
    const skillCatalogMsg = createUserMessage({
      content: [{ type: 'text', text: catalogText }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        entries: [
          { name: 'office', description: 'Office' },
          { name: 'computer-use', description: 'CUA' },
          { name: 'workspace-native', description: 'Native' },
          { name: 'dsh-only-skill', description: 'Host' },
        ],
      } as never,
    })
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: 'Summarize the repo' }],
      source: { kind: 'user' },
    })

    const sessionView = withSessionFacts({
      header: { cwd: '/workspace' },
      inheritedEventCount: 0,
      workingDirectory: '/workspace',
      currentModelContextSnapshots: () => [
        { source: 'skill-catalog' as const, id: String(skillCatalogMsg.id), text: catalogText },
      ],
      snapshotEvents: () => [
        { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
        { type: 'user/message', seq: 2, data: agentInstructionsMsg },
        { type: 'user/message', seq: 3, data: skillCatalogMsg },
        { type: 'user/message', seq: 4, data: userMsg },
      ],
    })

    const sentPrompts: unknown[] = []
    const adapter = new AcpProfileAdapter(
      'antigravity',
      () => ({ name: 'Antigravity', command: 'agy', args: ['acp'], env: {}, runtime: 'antigravity' }),
      { ok: true, seam: undefined as never },
      () => sessionView,
      ledger,
      undefined,
      () => ({
        acpSessionId: 'agy-remote-1',
        start: async () => undefined,
        prompt: async (prompt) => {
          sentPrompts.push(prompt)
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      sidecar,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ctx,
      undefined,
      undefined,
      undefined,
      () => makePolicy({ runtime: 'antigravity', supportsSessionFork: false }),
    )

    const tools: ToolSchema[] = ['present', 'skill', 'bash', 'web_fetch', 'subagent'].map((name) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
    }))
    const req = markAgentLoopRequest({
      provider: 'acp-antigravity',
      model: 'default',
      sessionId: 'agy-filter-session' as never,
      messages: [sysMsg, agentInstructionsMsg, skillCatalogMsg, userMsg],
      tools,
    })
    for await (const _chunk of adapter.stream(req)) void _chunk

    expect(sentPrompts).toHaveLength(1)
    const wire = JSON.stringify(sentPrompts[0])
    expect(wire).toContain('The client for this conversation is DeepSeek Harness.')
    expect(wire).toContain('Use present for deliverables.')
    expect(wire).toContain('dsh-only-skill')
    expect(wire).toContain('Summarize the repo')
    // Pruned host system sections, masked skills, and deduplicated AGENTS.md
    expect(wire).not.toContain('Run commands via bash.')
    expect(wire).not.toContain('Fetch pages via web_fetch.')
    expect(wire).not.toContain('Use subagent for delegation.')
    expect(wire).not.toContain('`office`')
    expect(wire).not.toContain('`computer-use`')
    expect(wire).not.toContain('`workspace-native`')
    expect(wire).not.toContain('DUPLICATE_WORKSPACE_AGENTS_MD')
  })
})

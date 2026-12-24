import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAcpSupplements } from '../../../src/contract/supplements.ts'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import type { AcpSupplementPolicyState } from '../../../src/host/tools/supplement-policy.ts'

describe('ACP supplement MCP bridge enforcement', () => {
  const cleanups: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('enforces the three-layer whitelist over MCP tools/list, guards skill("office"), and revokes tools on toggle', async () => {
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

    let nativeSource = false
    let probe: (() => Promise<void>) | undefined
    ctx.provide(
      'skills' as never,
      {
        list: async () => {
          await probe?.()
          return [
            { name: 'dsh-doc', source: 'builtin' },
            { name: 'custom-host-skill', source: nativeSource ? 'project-agents' : 'builtin' },
          ]
        },
      } as never,
    )
    const skillExecute = vi.fn(async (args: { name: string }) => `loaded:${args.name}`)
    ctx.tools.register(
      defineTool({
        name: 'skill',
        description: 'Load a DSH skill.',
        parameters: { name: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: (args) => skillExecute(args as { name: string }),
      }),
    )
    const connectors = Array.from({ length: 100 }, (_, i) => 'mcp__example__item' + i)
    for (const name of [
      ...connectors,
      'send_message',
      'wait_agent',
      'write',
      'edit',
      'apply_patch',
      'read_image',
      'present',
      'bash',
      'cordis_inspect',
      'document_convert',
      'enter_worktree',
      'mcp__playwright__open',
    ]) {
      ctx.tools.register(
        defineTool({
          name,
          description: `Tool ${name}`,
          parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute: async () => `ran:${name}`,
        }),
      )
    }

    const revokeCua = ctx.tools.register(
      defineTool({
        name: 'cua_run_code',
        description: 'Scoped test tool',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'unused',
      }),
    )
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('supplement-mcp-bridge'),
      agentOptions: { provider: 'acp-antigravity', model: 'default' },
      meta: { cwd: process.cwd() },
    })
    const signal = new AbortController().signal
    const step = ToolStep.capture(ctx.tools, agent)
    const admission = {
      agent,
      toolStep: step,
      signal,
      turn: 1,
      step: 1,
      isActive: () => true,
    }
    const readAdmission = () => admission

    let policy: AcpSupplementPolicyState = {
      runtime: 'antigravity',
      supportsSessionFork: false,
      supplements: resolveAcpSupplements(),
      createAgentSessionEnabled: false,
    }
    const readPolicy = vi.fn(() => policy)

    const openClient = async () => {
      const lease = (await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        'antigravity',
        step.declarations,
        readAdmission,
        readPolicy,
      ))!
      cleanups.push(() => lease.close())
      const server = lease.servers[0]!
      if (!('url' in server)) throw new Error('Expected HTTP MCP transport')
      const client = new Client({ name: 'supplement-test', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
      cleanups.push(() => client.close())
      lease.beginPrompt(signal)
      return { lease, client }
    }

    // 1. Default AGY lease: bash/document_convert/enter_worktree hidden; skill("office") blocked
    const missing = undefined as never
    for (const [admission, policy] of [
      [missing, readPolicy],
      [readAdmission, missing],
    ] as const) {
      await expect(
        createDshToolBridge(ctx, agent.id, {}, 'antigravity', step.declarations, admission, policy),
      ).rejects.toThrow('ACP_BRIDGE_POLICY_REQUIRED')
    }
    const wrongOwner = { ...admission, agent: { ...agent } as typeof agent }
    expect(
      await createDshToolBridge(ctx, agent.id, {}, 'antigravity', step.declarations, () => wrongOwner, readPolicy),
    ).toBeUndefined()
    const first = await openClient()
    readPolicy.mockClear()
    const listed1 = (await first.client.listTools()).tools.map((tool) => tool.name).sort()
    expect(listed1).toEqual([...connectors, 'cua_run_code', 'mcp__playwright__open', 'present', 'skill'].sort())

    expect(listed1).toHaveLength(104)
    expect(readPolicy).toHaveBeenCalledTimes(1)
    readPolicy.mockClear()
    expect(first.lease.needsRefresh?.()).toBe(false)
    expect(readPolicy).toHaveBeenCalledTimes(1)

    const blockedOffice = await first.client.callTool({ name: 'skill', arguments: { name: 'office' } })
    expect(blockedOffice.isError).toBe(true)
    expect(JSON.stringify(blockedOffice.content)).toMatch(/office/i)
    expect(skillExecute).not.toHaveBeenCalled()

    expect((await first.client.listTools()).tools.map((t) => t.name)).toContain('cua_run_code')
    await revokeCua()
    expect((await first.client.listTools()).tools.map((t) => t.name)).not.toContain('cua_run_code')
    const blockedCua = await first.client.callTool({ name: 'skill', arguments: { name: 'computer-use' } })
    expect(blockedCua.isError).toBe(true)
    expect(JSON.stringify(blockedCua.content)).toMatch(/cua_run_code/i)
    expect(skillExecute).not.toHaveBeenCalled()

    const allowedSkill = await first.client.callTool({ name: 'skill', arguments: { name: 'custom-host-skill' } })
    expect(allowedSkill.isError).not.toBe(true)
    expect(skillExecute).toHaveBeenCalledWith({ name: 'custom-host-skill' })

    expect((await first.client.callTool({ name: 'document_convert', arguments: {} })).isError).toBe(true)
    nativeSource = true
    expect((await first.client.callTool({ name: 'skill', arguments: { name: 'custom-host-skill' } })).isError).toBe(
      true,
    )
    nativeSource = false
    policy = { ...policy, nativeAgentsSkills: new Set(['native-only']) }
    expect((await first.client.callTool({ name: 'skill', arguments: { name: 'native-only' } })).isError).toBe(true)
    expect(skillExecute).toHaveBeenCalledTimes(1)
    // 2. Enabling Cordis supplement marks existing lease for refresh
    policy = { ...policy, supplements: resolveAcpSupplements({ cordisInspect: true }) }
    expect(first.lease.needsRefresh?.()).toBe(true)
    first.lease.endPrompt()
    await first.lease.drainPrompt?.()

    // 3. Refreshed lease exposes cordis_inspect and permits skill("dsh-doc")
    const second = await openClient()
    const listed2 = (await second.client.listTools()).tools.map((tool) => tool.name).sort()
    expect(listed2).toEqual([...connectors, 'cordis_inspect', 'mcp__playwright__open', 'present', 'skill'].sort())

    const okDoc = await second.client.callTool({ name: 'skill', arguments: { name: 'dsh-doc' } })
    expect(okDoc.isError).not.toBe(true)
    expect(skillExecute).toHaveBeenCalledWith({ name: 'dsh-doc' })

    // An async skill lookup may settle after the setting changes.
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    probe = () => {
      started.resolve()
      return gate.promise
    }
    skillExecute.mockClear()
    const delayed = second.client.callTool({ name: 'skill', arguments: { name: 'dsh-doc' } })
    await started.promise
    // 4. Turning dsh-doc back OFF revokes cordis_inspect live on the running lease
    policy = { ...policy, supplements: resolveAcpSupplements() }
    gate.resolve()
    expect((await delayed).isError).toBe(true)
    expect(skillExecute).not.toHaveBeenCalled()
    expect(second.lease.needsRefresh?.()).toBe(true)
    const listedAfterDisable = (await second.client.listTools()).tools.map((tool) => tool.name).sort()
    expect(listedAfterDisable).toEqual([...connectors, 'mcp__playwright__open', 'present', 'skill'].sort())
    const rejectedDoc = await second.client.callTool({ name: 'cordis_inspect', arguments: {} })
    expect(rejectedDoc.isError).toBe(true)
  })

  it('hides skill tool when hasHostSkills is false, aligns MCP handshake vs prompt instructions, and blocks dsh-doc / dsh-upgrade-plugin', async () => {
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

    const skillExecute = vi.fn(async (args: { name: string }) => `loaded:${args.name}`)
    ctx.tools.register(
      defineTool({
        name: 'skill',
        description: 'Load a DSH skill.',
        parameters: { name: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: (args) => skillExecute(args as { name: string }),
      }),
    )
    for (const name of [
      'present',
      'ask_user_question',
      'todo_write',
      'cordis_inspect',
      'web_fetch',
      'bash',
      'mcp__github__list_issues',
    ]) {
      ctx.tools.register(
        defineTool({
          name,
          description: `Tool ${name}`,
          parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute: async () => `ran:${name}`,
        }),
      )
    }

    const { agent } = await ctx.agents.create({
      sessionId: SessionId('supplement-protocol-alignment'),
      agentOptions: { provider: 'acp-antigravity', model: 'default' },
      meta: { cwd: process.cwd() },
    })
    const signal = new AbortController().signal
    const step = ToolStep.capture(ctx.tools, agent)
    const admission = {
      agent,
      toolStep: step,
      signal,
      turn: 1,
      step: 1,
      isActive: () => true,
    }
    const readAdmission = () => admission

    let policy: AcpSupplementPolicyState = {
      runtime: 'antigravity',
      supportsSessionFork: false,
      supplements: resolveAcpSupplements(undefined),
      createAgentSessionEnabled: false,
      hasHostSkills: false,
    }

    const openFor = async (wireProfile: string) => {
      const lease = (await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        wireProfile,
        step.declarations,
        readAdmission,
        () => policy,
      ))!
      cleanups.push(() => lease.close())
      const server = lease.servers[0]!
      if (!('url' in server)) throw new Error('Expected HTTP MCP transport')
      const client = new Client({ name: `align-${wireProfile}`, version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
      cleanups.push(() => client.close())
      lease.beginPrompt(signal)
      return { lease, client }
    }

    // 1. Default AGY with 0 active host skills: exposes Layer-1 base + external MCP, marking only core Layer-1 tools eager
    const agyZero = await openFor('antigravity')
    const agyZeroTools = (await agyZero.client.listTools()).tools
    expect(agyZeroTools.map((t) => t.name).sort()).toEqual([
      'ask_user_question',
      'mcp__github__list_issues',
      'present',
      'todo_write',
    ])
    for (const tool of agyZeroTools) {
      if (tool.name === 'mcp__github__list_issues') {
        expect(tool._meta).toBeUndefined()
      } else {
        expect(tool._meta).toEqual({ 'antigravity/alwaysLoad': true })
      }
    }
    // Handshake instructions are clean and omit negative "no skill loader" text
    expect(agyZero.client.getInstructions()).toBe(
      'DSH host tools on this server follow DSH sandbox and approval rules; Agent-native tools keep their own rules.',
    )
    // Native CLI lease omits duplicate session/prompt connection block
    expect(agyZero.lease.instructions).toBeUndefined()
    expect(agyZero.lease.omitPromptInstructions).toBe(true)
    agyZero.lease.endPrompt()
    await agyZero.lease.drainPrompt?.()

    // 1b. AGY with cordisInspect + host skills enabled: `skill` is eager, while `cordis_inspect` and `mcp__*` stay lazy
    policy = {
      ...policy,
      supplements: resolveAcpSupplements({ cordisInspect: true }),
      hasHostSkills: true,
    }
    const agyWithSkill = await openFor('antigravity')
    const agySkillTools = (await agyWithSkill.client.listTools()).tools
    expect(agySkillTools.find((t) => t.name === 'skill')?._meta).toEqual({ 'antigravity/alwaysLoad': true })
    expect(agySkillTools.find((t) => t.name === 'cordis_inspect')?._meta).toBeUndefined()
    expect(agySkillTools.find((t) => t.name === 'mcp__github__list_issues')?._meta).toBeUndefined()
    agyWithSkill.lease.endPrompt()
    await agyWithSkill.lease.drainPrompt?.()

    // 2. Codex with 0 active host skills: exposes Layer-1 + web_fetch + external MCP without AGY-specific _meta
    policy = {
      ...policy,
      runtime: 'codex',
      supplements: resolveAcpSupplements(undefined),
      hasHostSkills: false,
    }
    const codexZero = await openFor('codex')
    const codexZeroTools = (await codexZero.client.listTools()).tools
    expect(codexZeroTools.map((t) => t.name).sort()).toEqual([
      'ask_user_question',
      'mcp__github__list_issues',
      'present',
      'todo_write',
      'web_fetch',
    ])
    expect(codexZeroTools.every((t) => t._meta === undefined)).toBe(true)
    expect(codexZero.lease.instructions).toBeUndefined()
    expect(codexZero.lease.omitPromptInstructions).toBe(true)
    codexZero.lease.endPrompt()
    await codexZero.lease.drainPrompt?.()

    // 3. Devin retains lease.instructions for mcp_list_tools discovery, WITHOUT residual subagent-tree copy
    policy = {
      ...policy,
      runtime: 'devin',
      supplements: resolveAcpSupplements(undefined),
      hasHostSkills: true,
    }
    const devin = await openFor('devin')
    expect(devin.lease.instructions).toContain('Current DSH tools connection: MCP server dsh_host.')
    expect(devin.lease.instructions).not.toContain('Agent names resolve within the caller’s subagent tree')
    expect(devin.client.getInstructions()).toContain('Load listed DSH host skills with the "skill" tool')

    // Guard blocks dsh-upgrade-plugin and dsh-doc (while cordisInspect is off)
    const blockedUpgrade = await devin.client.callTool({ name: 'skill', arguments: { name: 'dsh-upgrade-plugin' } })
    expect(blockedUpgrade.isError).toBe(true)
    const blockedDoc = await devin.client.callTool({ name: 'skill', arguments: { name: 'dsh-doc' } })
    expect(blockedDoc.isError).toBe(true)
    expect(skillExecute).not.toHaveBeenCalled()

    // Enabling cordisInspect unlocks dsh-doc while still blocking dsh-upgrade-plugin
    policy = { ...policy, supplements: resolveAcpSupplements({ cordisInspect: true }), hasHostSkills: true }
    const okDoc = await devin.client.callTool({ name: 'skill', arguments: { name: 'dsh-doc' } })
    expect(okDoc.isError).not.toBe(true)
    expect(skillExecute).toHaveBeenCalledWith({ name: 'dsh-doc' })
    const stillBlockedUpgrade = await devin.client.callTool({
      name: 'skill',
      arguments: { name: 'dsh-upgrade-plugin' },
    })
    expect(stillBlockedUpgrade.isError).toBe(true)
  })
})

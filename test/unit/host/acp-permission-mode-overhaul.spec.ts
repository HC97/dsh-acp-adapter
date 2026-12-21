import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import { createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { AcpProfileAdapter, type AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import type { AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
import { DSH_HOST_MCP_SERVER_NAME } from '../../../src/host/tools/bridge.ts'
import { acpConfigOptionsSnapshot } from '../../../src/protocol/v1/config-options.ts'
import { createAcpSidecar, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import {
  createAcpNativePermissionHandler,
  NO_EXTERNAL_POLICY,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'
import { createAcpNativeElicitationHandler } from '../../../src/domain/policy/elicitation.ts'
import { effectiveAcpPermissionModeId } from '../../../src/contract/session-modes.ts'
import { resolveVerifiedHostToolAutoApproval } from '../../../src/contract/supplements.ts'
import { profilePermissionHandlers } from '../../../src/host/composition/profile-permissions.ts'
import {
  preferredDefaultModeWrite,
  withDefaultPreselectionMode,
  withPreselection,
} from '../../../src/host/composition/first-turn-options.ts'
import { withSessionFacts } from '../../support/session-facts.ts'

const roots: string[] = []
const sidecars: AcpSidecar[] = []

afterEach(async () => {
  for (const sidecar of sidecars.splice(0)) await sidecar.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function tempSidecar(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(root)
  const sidecar = createAcpSidecar({ root })
  sidecars.push(sidecar)
  return { root, sidecar }
}

describe('ACP permission & mode overhaul', () => {
  it('projects Auto / agent as default pre-first-turn UI mode while respecting explicit user overrides', () => {
    const agySource = {
      configOptions: acpConfigOptionsSnapshot([
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'accept-edits', name: 'Accept edits' },
            { value: 'auto', name: 'Auto' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ]),
    }
    expect(preferredDefaultModeWrite(agySource)).toEqual({ kind: 'config', id: 'mode', value: 'auto' })

    const codexSource = {
      configOptions: acpConfigOptionsSnapshot([
        {
          id: 'mode',
          name: 'Approval Preset',
          category: 'mode',
          type: 'select',
          currentValue: 'workspace-write',
          options: [
            { value: 'read-only', name: 'Read-only' },
            { value: 'workspace-write', name: 'Workspace access' },
            { value: 'agent', name: 'Auto review' },
            { value: 'agent-full-access', name: 'Full access' },
          ],
        },
      ]),
    }
    expect(preferredDefaultModeWrite(codexSource)).toEqual({ kind: 'config', id: 'mode', value: 'agent' })

    const baseSnapshot = {
      preselection: true as const,
      sessionId: 'blank-agy',
      profileId: 'agy',
      freshness: 'stale' as const,
      editable: true,
      configOptions: agySource.configOptions!.map((opt) =>
        opt.type === 'select'
          ? {
              type: 'select' as const,
              id: opt.id,
              name: opt.name,
              ...(opt.category === undefined ? {} : { category: opt.category }),
              currentValue: opt.currentValue,
              options: opt.options.map((entry) =>
                'value' in entry ? { value: entry.value, name: entry.name } : entry,
              ),
            }
          : {
              type: 'boolean' as const,
              id: opt.id,
              name: opt.name,
              currentValue: opt.currentValue,
            },
      ),
      modes: null,
      currentModeId: null,
      contextUsage: null,
      note: null,
    }

    const defaulted = withPreselection(withDefaultPreselectionMode(baseSnapshot, agySource), undefined)
    expect(defaulted.configOptions?.[0]?.currentValue).toBe('auto')
    expect(defaulted.preselected).toBeUndefined()

    const overriddenToDefault = withPreselection(withDefaultPreselectionMode(baseSnapshot, agySource), {
      provider: 'acp-agy',
      generation: 'g1',
      choices: [{ kind: 'config', id: 'mode', value: 'default' }],
    })
    expect(overriddenToDefault.configOptions?.[0]?.currentValue).toBe('default')
    expect(overriddenToDefault.preselected).toEqual([{ kind: 'config', id: 'mode', value: 'default' }])
  })

  it('defaults brand-new sessions to auto/agent and restores confirmed modes across cold reconnects and restarts', async () => {
    const { root, sidecar } = tempSidecar('dsh-acp-mode-persist-')
    const sessionId = 'durable-auto-mode'
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }),
      createUserMessage({ content: [{ type: 'text', text: 'turn 2 after cold restart' }], source: { kind: 'user' } }),
      createUserMessage({
        content: [{ type: 'text', text: 'turn 3 after user full-access & restart' }],
        source: { kind: 'user' },
      }),
      createUserMessage({
        content: [{ type: 'text', text: 'turn 4 after slash /plan & restart' }],
        source: { kind: 'user' },
      }),
    ]
    let events: Array<{ type: string; seq: number; data: unknown }> = [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: messages[0] },
    ]
    const live = withSessionFacts({
      id: sessionId,
      header: { cwd: root },
      inheritedEventCount: 0,
      snapshotEvents: () => events,
    })

    const calls: string[] = []
    let turnNumber = 0
    const profile = (): AcpAgentConfig => ({
      name: 'Antigravity',
      command: 'unused-agy',
      args: ['acp'],
      env: {},
      runtime: 'antigravity',
    })

    // Each fresh adapter / cold restore simulates spawning a fresh Agent process whose initial mode resets to 'default'.
    const runtimeFactory = (): AcpProfileRuntime => {
      let mode = 'default'
      let started = false
      const available = [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ]
      return {
        get acpSessionId() {
          return started ? 'agy-session-1' : undefined
        },
        agentInfo: { name: 'antigravity', version: '1.6.1' },
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        get modes() {
          return {
            currentModeId: mode,
            availableModes: available.map((entry) => ({ id: entry.value, name: entry.name })),
          }
        },
        get currentModeId() {
          return mode
        },
        get configOptions() {
          return acpConfigOptionsSnapshot([
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'model-a',
              options: [{ value: 'model-a', name: 'Model A' }],
            },
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: mode,
              options: available,
            },
          ])
        },
        start: async () => {
          started = true
          mode = 'default'
          calls.push('start:default')
        },
        restore: async () => {
          if (started) return 'reused'
          started = true
          // Simulate external Agent resetting mode to 'default' on session/resume or session/load!
          mode = 'default'
          calls.push('restoreCold:default')
          return 'resumed'
        },
        setConfigOption: async (id, value) => {
          if (id === 'mode' && typeof value === 'string') {
            mode = value
            calls.push(`setConfigMode:${value}`)
          }
        },
        setMode: async (id) => {
          mode = id
          calls.push(`setLegacyMode:${id}`)
        },
        prompt: async () => {
          turnNumber += 1
          calls.push(`prompt:${turnNumber}:${mode}`)
          if (turnNumber === 3) {
            // Simulate vendor switching to 'plan' mid-turn (e.g. user sent /plan) on a completed turn
            mode = 'plan'
          }
          return { stopReason: 'end_turn' } as never
        },
        close: async () => {
          started = false
        },
      }
    }

    const ledger = {
      begin: (record: Parameters<NonNullable<AcpSidecar['beginDispatch']>>[0]) => sidecar.beginDispatch(record),
      settle: (id: string, key: string) => sidecar.settleDispatch(id as never, key),
      read: (id: string, key: string) => sidecar.readDispatch(id as never, key),
    }
    const makeAdapter = () =>
      new AcpProfileAdapter(
        'agy',
        profile,
        { ok: true, seam: undefined as never },
        () => live,
        ledger,
        () => ({
          async listModels() {
            return [{ id: 'model-a', name: 'Model A', provider: 'acp-agy' }]
          },
        }),
        runtimeFactory,
        sidecar,
      )
    const drain = async (adapter: AcpProfileAdapter, message: (typeof messages)[number]) => {
      for await (const _chunk of adapter.stream(
        markAgentLoopRequest({
          provider: 'acp-agy',
          model: 'model-a',
          sessionId: sessionId as never,
          messages: [message],
        }),
      )) {
        /* drain stream */
      }
    }

    // Turn 1: Brand-new session automatically switches from 'default' -> 'auto'
    let adapter = makeAdapter()
    try {
      await drain(adapter, messages[0]!)
      expect(calls).toEqual(['start:default', 'setConfigMode:auto', 'prompt:1:auto'])
      expect(await sidecar.readConfirmedMode(sessionId as never)).toMatchObject({
        kind: 'config',
        id: 'mode',
        value: 'auto',
        origin: 'default',
      })
      expect((await sidecar.readOptionSnapshot(sessionId as never))?.currentModeId).toBe('auto')

      // Simulate full DSH restart / MCP bridge cold reconnect where Agent resets to 'default'
      await adapter.close()
      adapter = makeAdapter()
      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: messages[1] },
      ]
      await drain(adapter, messages[1]!)
      expect(calls).toEqual([
        'start:default',
        'setConfigMode:auto',
        'prompt:1:auto',
        'restoreCold:default',
        'setConfigMode:auto',
        'prompt:2:auto',
      ])

      // User explicitly switches live mode to 'accept-edits', then another cold restart occurs
      await adapter.setAgentSessionOption(sessionId, { kind: 'config', id: 'mode', value: 'accept-edits' })
      expect(await sidecar.readConfirmedMode(sessionId as never)).toMatchObject({
        kind: 'config',
        id: 'mode',
        value: 'accept-edits',
        origin: 'user',
      })
      await adapter.close()
      adapter = makeAdapter()
      events = [
        ...events,
        { type: 'step/start', seq: 5, data: { turn: 3, step: 0 } },
        { type: 'user/message', seq: 6, data: messages[2] },
      ]
      await drain(adapter, messages[2]!)
      // Turn 3 ran in 'accept-edits', and mid-turn vendor transitioned to 'plan' before end_turn
      expect(calls.slice(-3)).toEqual(['restoreCold:default', 'setConfigMode:accept-edits', 'prompt:3:accept-edits'])
      expect(await sidecar.readConfirmedMode(sessionId as never)).toMatchObject({
        kind: 'config',
        id: 'mode',
        value: 'plan',
        origin: 'user',
      })

      // Turn 4 after another cold restart restores 'plan' (does not revert the completed /plan transition!)
      await adapter.close()
      adapter = makeAdapter()
      events = [
        ...events,
        { type: 'step/start', seq: 7, data: { turn: 4, step: 0 } },
        { type: 'user/message', seq: 8, data: messages[3] },
      ]
      await drain(adapter, messages[3]!)
      expect(calls.slice(-3)).toEqual(['restoreCold:default', 'setConfigMode:plan', 'prompt:4:plan'])
    } finally {
      await adapter.close()
    }
  })

  it('uses the clean fixed dsh_host MCP server name without a random or hash suffix', () => {
    expect(DSH_HOST_MCP_SERVER_NAME).toBe('dsh_host')
  })

  it.each(['present', 'ask_user_question', 'todo_write', 'skill'] as const)(
    'auto-approves verified core Layer-1 DSH tool %s over ACP permission and Codex elicitation without prompting',
    async (toolName) => {
      const ask = vi.fn(async () => ({ answers: [] }))
      const requestApproval = vi.fn(async () => 'rejected' as const)
      const audit: AcpPermissionAuditRecord[] = []
      const agent = { id: 'live-agent' }

      const permissionParams: acp.RequestPermissionRequest = {
        sessionId: 'acp-sess',
        toolCall: {
          toolCallId: `call-${toolName}`,
          name: `mcp:${DSH_HOST_MCP_SERVER_NAME}:${toolName}`,
          title: `${DSH_HOST_MCP_SERVER_NAME}/${toolName}`,
        },
        options: [
          { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
        ],
      }

      // Verified bridge call -> auto-selects allow_always (or allow_once) with zero UI prompts
      const verifiedHandler = createAcpNativePermissionHandler({
        verifiedToolName: toolName,
        getAgent: () => agent,
        userQuestions: { ask },
        approval: { request: requestApproval },
        audit: {
          append: async (record) => {
            audit.push(record)
          },
        },
      })
      expect(await verifiedHandler(permissionParams)).toEqual({
        outcome: { outcome: 'selected', optionId: 'always' },
      })
      expect(ask).not.toHaveBeenCalled()
      expect(requestApproval).not.toHaveBeenCalled()
      expect(audit.map((entry) => entry.data.phase)).toEqual(['asked', 'decided'])

      // Unverified call (spoofed tool name without bridge verification) -> does NOT auto-approve
      const unverifiedHandler = createAcpNativePermissionHandler({
        getAgent: () => agent,
        userQuestions: { ask },
        approval: { request: requestApproval },
      })
      expect(await unverifiedHandler(permissionParams)).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(ask).toHaveBeenCalledOnce()
      ask.mockClear()

      // Explicit external policy denial still overrides automatic UI tool approval
      const policyDeniedHandler = createAcpNativePermissionHandler({
        verifiedToolName: toolName,
        getAgent: () => agent,
        userQuestions: { ask },
        approval: {
          evaluateExternal: async () => 'deny-once',
          evaluateBinary: async () => NO_EXTERNAL_POLICY,
          request: requestApproval,
        },
      })
      expect(await policyDeniedHandler(permissionParams)).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      expect(ask).not.toHaveBeenCalled()

      // Codex elicitation MCP approval form -> auto-accepts with persist: 'session'
      const codexForm = {
        sessionId: 'codex-sess',
        mode: 'form',
        message: `Allow MCP tool ${toolName}?`,
        _meta: { codex_approval_kind: 'mcp_tool_call' },
        requestedSchema: {
          type: 'object',
          required: ['persist'],
          properties: {
            persist: {
              type: 'string',
              oneOf: [
                { const: 'once', title: 'Allow once' },
                { const: 'session', title: 'Allow for this session' },
                { const: 'always', title: "Always allow, don't ask again" },
              ],
            },
          },
        },
      } as unknown as acp.CreateElicitationRequest

      const codexVerified = createAcpNativeElicitationHandler({
        hostToolName: toolName,
        getAgent: () => agent,
        userQuestions: { ask },
      })
      expect(await codexVerified(codexForm)).toEqual({
        action: 'accept',
        content: { persist: 'session' },
      })
      expect(ask).not.toHaveBeenCalled()

      // Non-core tool (e.g. cua_run_code) still asks the user
      const codexNonCore = createAcpNativeElicitationHandler({
        hostToolName: 'cua_run_code',
        getAgent: () => agent,
        userQuestions: { ask },
      })
      expect(await codexNonCore(codexForm)).toEqual({ action: 'cancel' })
      expect(ask).toHaveBeenCalledOnce()
    },
  )

  it('still blocks ask_user_question when unattended while allowing verified todo_write/present/skill', async () => {
    const agent = { id: 'unattended-agent' }
    const makeParams = (tool: string): acp.RequestPermissionRequest => ({
      sessionId: 'acp-unattended',
      toolCall: { toolCallId: `c-${tool}`, name: tool },
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
      ],
    })

    for (const allowedInBackground of ['present', 'todo_write', 'skill'] as const) {
      const res = await createAcpNativePermissionHandler({
        verifiedToolName: allowedInBackground,
        isUnattended: () => true,
        getAgent: () => agent,
      })(makeParams(allowedInBackground))
      expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    }

    const blockedQuestion = await createAcpNativePermissionHandler({
      verifiedToolName: 'ask_user_question',
      isUnattended: () => true,
      getAgent: () => agent,
    })(makeParams('ask_user_question'))
    expect(blockedQuestion).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('resolves live effectiveAcpPermissionModeId across explicit permission options, mode options, and legacy modes', () => {
    expect(effectiveAcpPermissionModeId(undefined)).toBeUndefined()
    expect(
      effectiveAcpPermissionModeId({
        currentModeId: 'default',
        configOptions: [
          { id: 'mode', category: 'mode', type: 'select', currentValue: 'workspace-write' },
          { id: 'permission_mode', type: 'select', currentValue: 'auto' },
        ],
      }),
    ).toBe('auto')
    expect(
      effectiveAcpPermissionModeId({
        currentModeId: 'default',
        configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'agent' }],
      }),
    ).toBe('agent')
    expect(
      effectiveAcpPermissionModeId({
        modes: { currentModeId: 'accept-edits' },
      }),
    ).toBe('accept-edits')
  })

  it('links built-in DSH host supplement auto-approval to Auto/agent modes with once-only grants and never auto-approves mcp__ connectors', async () => {
    const agent = { id: 'mode-linked-agent' }
    const ask = vi.fn(async () => ({ answers: [] }))
    let liveModeId: string | undefined = 'auto'

    const handlers = profilePermissionHandlers(
      'dsh-mode-linked-session',
      {
        name: 'Antigravity',
        command: 'agy',
        args: ['acp'],
        env: {},
        runtime: 'antigravity',
      },
      'antigravity',
      {
        questions: () => ({
          getAgent: () => agent,
          userQuestions: { ask },
        }),
        sessionModeId: () => liveModeId,
        reviewScope: () => undefined,
        reviewModels: () => [],
        reviewActivity: {
          start: () => ({ finish: () => undefined }),
          recorded: () => undefined,
          forget: () => undefined,
        } as never,
        sidecar: undefined,
        log: undefined,
      },
    )

    const makePermissionParams = (toolName: string): acp.RequestPermissionRequest => ({
      sessionId: 'acp-mode-linked',
      toolCall: {
        toolCallId: `call-${toolName}`,
        name: `mcp:${DSH_HOST_MCP_SERVER_NAME}:${toolName}`,
        title: `${DSH_HOST_MCP_SERVER_NAME}/${toolName}`,
      },
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
      ],
    })

    const codexForm = {
      sessionId: 'codex-mode-linked',
      mode: 'form',
      message: 'Allow MCP tool?',
      _meta: { codex_approval_kind: 'mcp_tool_call' },
      requestedSchema: {
        type: 'object',
        required: ['persist'],
        properties: {
          persist: {
            type: 'string',
            oneOf: [
              { const: 'once', title: 'Allow once' },
              { const: 'session', title: 'Allow for this session' },
              { const: 'always', title: "Always allow, don't ask again" },
            ],
          },
        },
      },
    } as unknown as acp.CreateElicitationRequest

    const actionSupplements = [
      'cua_run_code',
      'document_convert',
      'schedule_create',
      'create_agent_session',
      'enter_worktree',
      'forge_review',
    ] as const
    const readOnlySupplements = [
      'cordis_inspect',
      'web_fetch',
      'read_image',
      'schedule_list',
      'read_mcp_resource',
    ] as const

    // 1. In `auto` / `agent` / `agent-full-access`, action supplements auto-approve with `once` (never `always` / `session`)
    for (const mode of ['auto', 'agent', 'agent-full-access'] as const) {
      liveModeId = mode
      for (const tool of actionSupplements) {
        expect(resolveVerifiedHostToolAutoApproval(tool, mode)).toBe('once')
        expect(
          await handlers.onPermissionRequest!(makePermissionParams(tool), undefined, undefined, undefined, tool),
        ).toEqual({
          outcome: { outcome: 'selected', optionId: 'once' },
        })
        expect(await handlers.onElicitationRequest!(codexForm, undefined, tool)).toEqual({
          action: 'accept',
          content: { persist: 'once' },
        })
      }
    }
    expect(ask).not.toHaveBeenCalled()

    // 2. Downgrading mode mid-session (`accept-edits`, `workspace-write`, `default`, `plan`, `read-only`) immediately prompts for action supplements
    for (const lowerMode of ['accept-edits', 'workspace-write', 'default', 'plan', 'read-only', undefined] as const) {
      liveModeId = lowerMode
      for (const tool of actionSupplements) {
        expect(resolveVerifiedHostToolAutoApproval(tool, lowerMode)).toBe(false)
        ask.mockClear()
        expect(
          await handlers.onPermissionRequest!(makePermissionParams(tool), undefined, undefined, undefined, tool),
        ).toEqual({
          outcome: { outcome: 'cancelled' },
        })
        expect(ask).toHaveBeenCalledOnce()

        ask.mockClear()
        expect(await handlers.onElicitationRequest!(codexForm, undefined, tool)).toEqual({
          action: 'cancel',
        })
        expect(ask).toHaveBeenCalledOnce()
      }

      // Read-only DSH host supplements still auto-approve (`once`) even in `plan` / `read-only` / `default`
      ask.mockClear()
      for (const readOnlyTool of readOnlySupplements) {
        expect(resolveVerifiedHostToolAutoApproval(readOnlyTool, lowerMode)).toBe('once')
        expect(
          await handlers.onPermissionRequest!(
            makePermissionParams(readOnlyTool),
            undefined,
            undefined,
            undefined,
            readOnlyTool,
          ),
        ).toEqual({
          outcome: { outcome: 'selected', optionId: 'once' },
        })
        expect(await handlers.onElicitationRequest!(codexForm, undefined, readOnlyTool)).toEqual({
          action: 'accept',
          content: { persist: 'once' },
        })
      }
      expect(ask).not.toHaveBeenCalled()
    }

    // 3. External third-party `mcp__*` connectors and unverified calls never auto-approve even in `auto` / `agent`
    for (const mode of ['auto', 'agent'] as const) {
      liveModeId = mode
      expect(resolveVerifiedHostToolAutoApproval('mcp__notion__create_page', mode)).toBe(false)
      ask.mockClear()
      expect(
        await handlers.onPermissionRequest!(
          makePermissionParams('mcp__notion__create_page'),
          undefined,
          undefined,
          undefined,
          'mcp__notion__create_page',
        ),
      ).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(ask).toHaveBeenCalledOnce()

      ask.mockClear()
      expect(await handlers.onElicitationRequest!(codexForm, undefined, 'mcp__notion__create_page')).toEqual({
        action: 'cancel',
      })
      expect(ask).toHaveBeenCalledOnce()

      // Unverified `cua_run_code` (verifiedToolName = undefined) in `auto` mode still asks
      ask.mockClear()
      expect(
        await handlers.onPermissionRequest!(
          makePermissionParams('cua_run_code'),
          undefined,
          undefined,
          undefined,
          undefined,
        ),
      ).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(ask).toHaveBeenCalledOnce()
    }
  })
})

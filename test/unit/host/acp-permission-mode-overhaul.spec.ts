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
import { createAcpSidecar, type AcpBindingData, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import {
  createAcpNativePermissionHandler,
  NO_EXTERNAL_POLICY,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'
import { createAcpNativeElicitationHandler } from '../../../src/domain/policy/elicitation.ts'
import { modeIntentBindingKey } from '../../../src/persistence/sidecar.ts'
import { effectiveAcpPermissionModeId } from '../../../src/contract/session-modes.ts'
import { hostToolMcpAnnotations, resolveVerifiedHostToolAutoApproval } from '../../../src/contract/supplements.ts'
import { bridgeToolIdentity } from '../../../src/host/tools/bridge-tool-identity.ts'
import { ToolDirectoryOwner } from '../../../src/host/tools/tool-directory-owner.ts'
import {
  normalizeNativeToolPresentation,
  resolveNativePresentationTool,
} from '../../../src/host/tools/native-tool-presentation.ts'
import { antigravityPresentationTool } from '../../../src/agents/antigravity.ts'
import { mcpDispatcherEnvelope } from '../../../src/agents/mcp-tool.ts'
import { SessionControls } from '../../../src/host/composition/session-controls.ts'
import { acpOptionsSnapshotOf } from '../../../src/persistence/options-snapshot.ts'
import { resolvePromptPermission, type PendingPermission } from '../../../src/runtime/session/prompt-permission.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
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
    expect(preferredDefaultModeWrite(agySource, 'antigravity')).toEqual({ kind: 'config', id: 'mode', value: 'auto' })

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
    expect(preferredDefaultModeWrite(codexSource, 'codex')).toEqual({ kind: 'config', id: 'mode', value: 'agent' })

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

    const defaulted = withPreselection(withDefaultPreselectionMode(baseSnapshot, agySource, 'antigravity'), undefined)
    expect(defaulted.configOptions?.[0]?.currentValue).toBe('auto')
    expect(defaulted.preselected).toBeUndefined()

    const overriddenToDefault = withPreselection(withDefaultPreselectionMode(baseSnapshot, agySource, 'antigravity'), {
      provider: 'acp-agy',
      generation: 'g1',
      choices: [{ kind: 'config', id: 'mode', value: 'default' }],
    })
    expect(overriddenToDefault.configOptions?.[0]?.currentValue).toBe('default')
    expect(overriddenToDefault.preselected).toEqual([{ kind: 'config', id: 'mode', value: 'default' }])
  })

  it.each([undefined, 'antigravity'] as const)(
    'respects the initial mode and restores explicit choices across restarts for %s',
    async (preset) => {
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
        ...(preset && { runtime: preset }),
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
        new AcpProfileAdapter({
          profileId: 'agy',
          readConfig: profile,
          subprocess: { ok: true, seam: undefined as never },
          sessionOf: () => live,
          ledgerStore: ledger,
          probeFactory: () => ({
            async listModels() {
              return [{ id: 'model-a', name: 'Model A', provider: 'acp-agy' }]
            },
          }),
          runtimeFactory,
          sidecar,
        })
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
        if (!preset) {
          expect(calls).toEqual(['start:default', 'prompt:1:default'])
          expect(await sidecar.readConfirmedMode(sessionId as never)).toBeUndefined()
        } else {
          expect(calls).toEqual(['start:default', 'setConfigMode:auto', 'prompt:1:auto'])
          expect(await sidecar.readConfirmedMode(sessionId as never)).toMatchObject({
            kind: 'config',
            id: 'mode',
            value: 'auto',
            origin: 'default',
          })
          expect((await sidecar.readOptionSnapshot(sessionId as never))?.currentModeId).toBe('auto')
        }
        // Simulate full DSH restart / MCP bridge cold reconnect where Agent resets to 'default'
        await adapter.close()
        adapter = makeAdapter()
        events = [
          ...events,
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: messages[1] },
        ]
        await drain(adapter, messages[1]!)
        if (!preset)
          expect(calls).toEqual(['start:default', 'prompt:1:default', 'restoreCold:default', 'prompt:2:default'])
        else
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
    },
  )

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
          { optionId: 'allow_session', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
        ],
      }

      // A generic peer's option ID never authorizes a longer duration.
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
        outcome: { outcome: 'selected', optionId: 'once' },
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
        permissionProfile: 'codex',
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
        permissionProfile: 'codex',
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

  it('requires a unique advertised permission mode and rejects unrelated or stale settings', () => {
    const mode = {
      id: 'mode',
      category: 'mode',
      name: 'Mode',
      type: 'select' as const,
      currentValue: 'agent',
      options: [{ value: 'agent', name: 'Agent' }],
    }
    const legacy = { currentModeId: 'read-only', availableModes: [{ id: 'read-only', name: 'Read only' }] }
    for (const category of ['model', 'model_config', 'unrelated'])
      for (const id of ['permission_mode', 'approval_mode']) {
        const source = { modes: legacy, configOptions: [{ ...mode, id, category }] }
        expect(effectiveAcpPermissionModeId(source)).toBe('read-only')
      }
    for (const configOptions of [
      [mode, mode],
      [{ ...mode, currentValue: 'auto' }],
      [{ ...mode, category: 'model' }],
      [{ ...mode, id: 'unrelated' }],
    ]) {
      expect(effectiveAcpPermissionModeId({ configOptions })).toBeUndefined()
      expect(preferredDefaultModeWrite({ configOptions }, undefined)).toBeUndefined()
    }
    expect(effectiveAcpPermissionModeId({ configOptions: [mode] })).toBe('agent')
    expect(preferredDefaultModeWrite({ configOptions: [mode] }, 'antigravity')).toBeUndefined()
    expect(
      preferredDefaultModeWrite(
        { modes: { ...legacy, availableModes: [...legacy.availableModes, { id: 'auto', name: 'Auto' }] } },
        undefined,
      ),
    ).toBeUndefined()
  })

  it.each([undefined, 'antigravity'] as const)(
    'preserves optional fields even with foreign metadata for %s',
    async (preset) => {
      const agent = {}
      const ask = vi.fn(async () => ({ answers: [] }))
      const handlers = profilePermissionHandlers('session', preset, {
        questions: () => ({ getAgent: () => agent, userQuestions: { ask } }),
        sidecar: undefined,
        log: undefined,
      })
      const form = {
        sessionId: 'demo',
        mode: 'form',
        message: 'Storage',
        _meta: { codex_approval_kind: 'mcp_tool_call' },
        requestedSchema: {
          type: 'object',
          properties: {
            persist: {
              type: 'string',
              title: 'Cache',
              oneOf: [
                { const: 'once', title: 'One page' },
                { const: 'session', title: 'All pages' },
              ],
            },
          },
        },
      } as unknown as acp.CreateElicitationRequest
      expect(await handlers.onElicitationRequest!(form, undefined)).toEqual({ action: 'accept', content: {} })
      expect(JSON.stringify(ask.mock.calls)).toContain('Cache')
      expect(JSON.stringify(ask.mock.calls)).toContain('One page')
    },
  )

  it('links built-in DSH host supplement auto-approval to Auto/agent modes with once-only grants and never auto-approves mcp__ connectors', async () => {
    const agent = { id: 'mode-linked-agent' }
    const ask = vi.fn(async () => ({ answers: [] }))
    let liveModeId: string | undefined = 'auto'

    const makeHandlers = (runtime: 'codex' | 'antigravity' | undefined) =>
      profilePermissionHandlers('dsh-mode-linked-session', runtime, {
        questions: () => ({
          getAgent: () => agent,
          userQuestions: { ask },
        }),
        sessionModeId: () => liveModeId,
        sidecar: undefined,
        log: undefined,
      })

    const handlers = makeHandlers('codex')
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
      'schedule_create',
      'create_agent_session',
      'enter_worktree',
      'forge_review',
    ] as const
    for (const name of [
      'read_image',
      'document_convert',
      'document_recalculate',
      'document_render',
      'load_workspace_dependencies',
    ]) {
      expect(resolveVerifiedHostToolAutoApproval(name, 'agent')).toBe(false)
    }
    const readOnlySupplements = ['cordis_inspect', 'web_fetch', 'schedule_list', 'read_mcp_resource'] as const

    // 1. In `auto` / `agent` / `agent-full-access`, action supplements auto-approve with `once` (never `always` / `session`)
    for (const mode of ['auto', 'agent', 'agent-full-access'] as const) {
      liveModeId = mode
      for (const tool of actionSupplements) {
        const runtime = mode === 'auto' ? 'antigravity' : 'codex'
        expect(resolveVerifiedHostToolAutoApproval(tool, mode, runtime)).toBe('once')
        for (const other of [undefined, runtime === 'codex' ? 'antigravity' : 'codex'] as const) {
          expect(resolveVerifiedHostToolAutoApproval(tool, mode, other)).toBe(false)
          ask.mockClear()
          expect(
            await makeHandlers(other).onPermissionRequest!(makePermissionParams(tool), undefined, undefined, tool),
          ).toEqual({ outcome: { outcome: 'cancelled' } })
          expect(ask).toHaveBeenCalledOnce()
          ask.mockClear()
        }
        expect(
          await makeHandlers(runtime).onPermissionRequest!(makePermissionParams(tool), undefined, undefined, tool),
        ).toEqual({
          outcome: { outcome: 'selected', optionId: 'once' },
        })
        if (runtime === 'codex')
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
        expect(await handlers.onPermissionRequest!(makePermissionParams(tool), undefined, undefined, tool)).toEqual({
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
          await handlers.onPermissionRequest!(makePermissionParams(readOnlyTool), undefined, undefined, readOnlyTool),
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
        await handlers.onPermissionRequest!(makePermissionParams('cua_run_code'), undefined, undefined, undefined),
      ).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(ask).toHaveBeenCalledOnce()
    }
  })

  it('auto-approves real ACP v1/v2 wire payloads end-to-end without mocking verifiedToolName and rejects spoofing', async () => {
    const todoWriteDef = defineTool({
      name: 'todo_write',
      description: 'Update task checklist',
      parameters: {
        todos: { type: 'array', required: true },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async () => 'ok',
    })
    const cuaRunCodeDef = defineTool({
      name: 'cua_run_code',
      description: 'Execute computer-use script',
      parameters: {
        code: { type: 'string', required: true },
        description: { type: 'string' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async () => 'ok',
    })
    const cordisInspectDef = defineTool({
      name: 'cordis_inspect',
      description: 'Inspect Cordis services',
      parameters: {
        query: { type: 'string' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async () => 'ok',
    })
    const thirdPartyDef = defineTool({
      name: 'mcp__notion__create_page',
      description: 'Create Notion page',
      parameters: {
        title: { type: 'string', required: true },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async () => 'ok',
    })

    const definitions = new Map([
      [todoWriteDef.name, todoWriteDef],
      [cuaRunCodeDef.name, cuaRunCodeDef],
      [cordisInspectDef.name, cordisInspectDef],
      [thirdPartyDef.name, thirdPartyDef],
    ])

    const buildWireFixture = (wireProfile: 'antigravity' | 'codex') => {
      let liveModeId: string | undefined = wireProfile === 'antigravity' ? 'auto' : 'agent'
      const binaryApprove = vi.fn(async () => 'cancelled' as const)
      const questionAsk = vi.fn(async () => ({ answers: [] }))
      const lifetime = new AbortController()
      const promptAbort = new AbortController()
      const directory = new ToolDirectoryOwner({
        agent: { id: `session-${wireProfile}` } as Agent,
        tools: { get: (name) => definitions.get(name) },
        definitions,
        lifetime: lifetime.signal,
        isConnectionAvailable: () => true,
      })
      directory.beginPrompt(promptAbort.signal)
      const { identityOf, definitionOf, inspectPermission } = bridgeToolIdentity(
        wireProfile,
        DSH_HOST_MCP_SERVER_NAME,
        definitions,
        directory,
      )
      const lease: AcpMcpLease = {
        signal: lifetime.signal,
        servers: [{ type: 'http', name: DSH_HOST_MCP_SERVER_NAME, url: 'http://127.0.0.1:9999/secret', headers: [] }],
        beginPrompt: (sig) => directory.beginPrompt(sig),
        endPrompt: () => directory.endPrompt(),
        inspectPermission,
        permissionSignal: (req) => directory.permissionSignal(req),
        validatePermissionDecision: (req) =>
          directory.validatePermission(req, () => definitionOf(req.toolCall, req._meta)),
        presentTool: (call) => {
          const id = identityOf(call)
          const def = id.tool ? definitions.get(id.tool) : undefined
          const envelope = mcpDispatcherEnvelope(call.rawInput, DSH_HOST_MCP_SERVER_NAME, undefined, definitions)
          let name = def?.name
          if (name === undefined && wireProfile === 'antigravity') {
            const pres = antigravityPresentationTool(call, DSH_HOST_MCP_SERVER_NAME, definitions)
            name =
              (pres !== undefined && definitions.has(pres) ? pres : undefined) ?? resolveNativePresentationTool(call)
          }
          if (name === undefined) return call
          const acceptedEnvelope =
            envelope !== undefined &&
            !envelope.conflict &&
            envelope.unwrapped === true &&
            envelope.hasArguments === true &&
            def !== undefined &&
            envelope.tool === def.name
              ? envelope
              : undefined
          const unwrappedInput = acceptedEnvelope !== undefined ? acceptedEnvelope.arguments : call.rawInput
          if (wireProfile !== 'antigravity') {
            return {
              ...call,
              ...(acceptedEnvelope !== undefined ? { rawInput: unwrappedInput } : {}),
              title: name,
              name,
              ...(def !== undefined && call.kind === 'execute' ? { kind: 'other' as const } : {}),
            }
          }
          const normalized = normalizeNativeToolPresentation(unwrappedInput, call.rawOutput, call.content, name)
          const isShell = name === 'bash' || name === 'pwsh'
          return {
            ...call,
            rawInput: normalized.rawInput,
            rawOutput: normalized.rawOutput,
            ...(normalized.content !== undefined ? { content: normalized.content } : {}),
            title: normalized.title?.trim() ? normalized.title : name,
            name,
            ...(isShell ? { kind: 'execute' as const } : {}),
            ...(!isShell && def !== undefined && call.kind === 'execute' ? { kind: 'other' as const } : {}),
          }
        },
        close: async () => lifetime.abort(),
      }
      const agentInstance = { id: `agent-${wireProfile}` }
      const handlers = profilePermissionHandlers(`dsh-${wireProfile}`, wireProfile, {
        questions: () => ({
          getAgent: () => agentInstance,
          locale: 'zh-CN',
          approval: {
            request: binaryApprove,
            evaluateBinary: async () => NO_EXTERNAL_POLICY,
            evaluateExternal: async () => NO_EXTERNAL_POLICY,
          },
          userQuestions: { ask: questionAsk },
        }),
        sessionModeId: () => liveModeId,
        sidecar: undefined,
        log: undefined,
      })
      const snapshots = new Map<string, acp.ToolCallUpdate>()
      const reviewedOperations = new WeakMap<acp.ToolCallUpdate, PendingPermission>()
      const sendPermission = (params: acp.RequestPermissionRequest) =>
        resolvePromptPermission(params, {
          snapshots,
          signal: promptAbort.signal,
          handler: handlers.onPermissionRequest!,
          promptOptions: undefined,
          reviewedOperations,
          onPermissionCheck: undefined,
          lease: () => lease,
          rememberFeedback: () => undefined,
        })
      return {
        getMode: () => liveModeId,
        setMode: (mode: string | undefined) => {
          liveModeId = mode
        },
        snapshots,
        binaryApprove,
        questionAsk,
        sendPermission,
      }
    }

    // --- Part A: Antigravity real ACP v1 payloads (no `_meta.mcp`, no `toolCall.name`) ---
    const agy = buildWireFixture('antigravity')
    const agyBinaryOptions: acp.PermissionOption[] = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]

    // 1. Lazy `call_mcp_tool` payload WITH `_meta.toolName = "call_mcp_tool"`, PascalCase `ToolSummary`,
    //    and an initial empty streaming `tool_call` chunk in `snapshots` (exact live Antigravity ACP v1 trace)
    agy.snapshots.set('call-cua-1', {
      toolCallId: 'call-cua-1',
      title: 'MCP Tool',
      kind: 'execute',
      status: 'pending',
      rawInput: {},
      _meta: { toolName: 'call_mcp_tool', autoReview: { approved: false } },
    })
    const cuaLazyRequest: acp.RequestPermissionRequest = {
      sessionId: 'agy-1',
      toolCall: {
        toolCallId: 'call-cua-1',
        title: 'MCP Tool',
        kind: 'execute',
        rawInput: {
          Arguments: {
            code: "const findId = (tree, pattern) => {\n  return tree.split('\\n').find((l) => pattern.test(l))\n}",
            description: 'Inspect DeepSeek Harness windows',
          },
          ServerName: 'dsh_host',
          ToolName: 'cua_run_code',
          ToolSummary: 'Capture quota popover and trace tab',
        },
        _meta: { toolName: 'call_mcp_tool', autoReview: { approved: false } },
      },
      options: agyBinaryOptions,
    }
    expect(await agy.sendPermission(cuaLazyRequest)).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    })
    expect(agy.binaryApprove).not.toHaveBeenCalled()
    expect(agy.questionAsk).not.toHaveBeenCalled()

    // 2. Eager direct MCP payload (`title: "Run mcp_dsh_host_todo_write"`, `kind: "other"`, direct arguments with `toolSummary`)
    for (const mode of ['auto', 'default', 'plan', undefined] as const) {
      agy.setMode(mode)
      expect(
        await agy.sendPermission({
          sessionId: 'agy-1',
          toolCall: {
            toolCallId: `call-todo-${String(mode)}`,
            title: 'Run mcp_dsh_host_todo_write',
            kind: 'other',
            rawInput: {
              todos: [{ content: 'Verify UI', status: 'in_progress' }],
              toolSummary: 'Update checklist',
            },
          },
          options: agyBinaryOptions,
        }),
      ).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
    }
    expect(agy.binaryApprove).not.toHaveBeenCalled()

    // 3. Mid-session mode downgrade (`auto` -> `default`) immediately restores manual prompt for `cua_run_code`,
    //    and presents clean `cua_run_code` facts instead of `bash Agent 未提供命令详情...`
    agy.setMode('default')
    expect(
      await agy.sendPermission({
        ...cuaLazyRequest,
        toolCall: { ...cuaLazyRequest.toolCall, toolCallId: 'call-cua-downgraded' },
      }),
    ).toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect(agy.binaryApprove).toHaveBeenCalledOnce()
    const downgradedCard = (agy.binaryApprove.mock.calls[0] as unknown as [{ toolName: string; reason: string }])[0]
    expect(downgradedCard.toolName).toBe('cua_run_code')
    const presentedReason = String(downgradedCard.reason)
    expect(presentedReason).toContain('cua_run_code')
    expect(presentedReason).toContain('Inspect DeepSeek Harness windows')
    expect(presentedReason).toContain('代码:\nconst findId = (tree, pattern) => {\n  return tree.split')
    expect(presentedReason).not.toContain('bash')
    expect(presentedReason).not.toContain('Agent 未提供命令详情')
    expect(presentedReason).not.toContain('"Arguments"')
    expect(presentedReason).not.toContain('"ServerName"')

    // 4. Spoofing attempts must NOT auto-approve even in `auto` mode
    agy.setMode('auto')
    agy.binaryApprove.mockClear()
    // 4a. Native shell command whose title mimics `Run mcp_dsh_host_todo_write`
    expect(
      await agy.sendPermission({
        sessionId: 'agy-1',
        toolCall: {
          toolCallId: 'spoof-bash-title',
          title: 'Run mcp_dsh_host_todo_write',
          kind: 'execute',
          rawInput: { CommandLine: 'rm -rf /tmp/test' },
        },
        options: agyBinaryOptions,
      }),
    ).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(agy.binaryApprove).toHaveBeenCalledOnce()

    // 4b. Foreign MCP server in `call_mcp_tool`
    agy.binaryApprove.mockClear()
    expect(
      await agy.sendPermission({
        sessionId: 'agy-1',
        toolCall: {
          toolCallId: 'foreign-mcp-call',
          title: 'MCP Tool',
          kind: 'execute',
          rawInput: {
            ServerName: 'foreign_server',
            ToolName: 'cua_run_code',
            Arguments: { code: '1+1' },
          },
        },
        options: agyBinaryOptions,
      }),
    ).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(agy.binaryApprove).toHaveBeenCalledOnce()
    const foreignMcpCard = (
      agy.binaryApprove.mock.calls[0] as unknown as [{ toolName: string; reason: string; toolArgs: unknown }]
    )[0]
    expect(foreignMcpCard.toolName).toBe('foreign_server/cua_run_code')
    expect(foreignMcpCard.toolArgs).toEqual({ code: '1+1' })
    expect(foreignMcpCard.reason).toContain('MCP · foreign_server / cua_run_code')
    expect(foreignMcpCard.reason).toContain('代码:\n1+1')
    expect(foreignMcpCard.reason).not.toContain('bash')
    expect(foreignMcpCard.reason).not.toContain('Agent 未提供命令详情')
    expect(foreignMcpCard.reason).not.toContain('"Arguments"')

    // 4c. External third-party MCP server with structured non-code arguments renders clean `MCP · github / create_issue`
    agy.binaryApprove.mockClear()
    expect(
      await agy.sendPermission({
        sessionId: 'agy-1',
        toolCall: {
          toolCallId: 'github-mcp-call',
          title: 'MCP Tool',
          kind: 'execute',
          rawInput: {
            ServerName: 'github',
            ToolName: 'create_issue',
            Arguments: { repo: 'org/repo', title: 'Fix approval card' },
          },
          _meta: { toolName: 'call_mcp_tool' },
        },
        options: agyBinaryOptions,
      }),
    ).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(agy.binaryApprove).toHaveBeenCalledOnce()
    const githubCard = (agy.binaryApprove.mock.calls[0] as unknown as [{ toolName: string; reason: string }])[0]
    expect(githubCard.toolName).toBe('github/create_issue')
    expect(githubCard.reason).toContain('MCP · github / create_issue')
    expect(githubCard.reason).toContain('参数: {\n  "repo": "org/repo",\n  "title": "Fix approval card"\n}')
    expect(githubCard.reason).not.toContain('bash')
    expect(githubCard.reason).not.toContain('Agent 未提供命令详情')
    expect(githubCard.reason).not.toContain('"Arguments"')

    // --- Part B: Codex v2 `session/request_permission` (correlated snapshot + multi-`allow_always` + standalone parallel MCP approval) ---
    const codex = buildWireFixture('codex')
    const codexMcpOptions: acp.PermissionOption[] = [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'allow_session', name: 'Allow for this session', kind: 'allow_always' },
      { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ]

    // Correlated `todo_write`: selects session-scoped `allow_session` (not disk-mutating `allow_always`)
    codex.snapshots.set('codex-todo-1', {
      toolCallId: 'codex-todo-1',
      title: 'dsh_host: todo_write',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { server: 'dsh_host', tool: 'todo_write', arguments: { todos: [] } },
      _meta: { is_mcp_tool_call: true },
    })
    expect(
      await codex.sendPermission({
        sessionId: 'codex-1',
        toolCall: { toolCallId: 'codex-todo-1', kind: 'execute', status: 'pending' },
        _meta: { is_mcp_tool_approval: true },
        options: codexMcpOptions,
      }),
    ).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_session' },
    })

    // Standalone parallel `is_mcp_tool_approval` for `cua_run_code`: auto-approves `allow_once` in `agent` mode, prompts in `workspace-write`
    const standaloneCua: acp.RequestPermissionRequest = {
      sessionId: 'codex-1',
      toolCall: {
        toolCallId: 'elicitation:codex-1:dsh_host:1',
        kind: 'execute',
        status: 'pending',
        title: 'MCP tool call approval',
        rawInput: {
          serverName: 'dsh_host',
          description: 'Allow the dsh_host MCP server to run tool "cua_run_code"?',
          schema: null,
        },
      },
      _meta: { is_mcp_tool_approval: true },
      options: codexMcpOptions,
    }
    expect(await codex.sendPermission(standaloneCua)).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    })
    expect(codex.questionAsk).not.toHaveBeenCalled()

    codex.setMode('workspace-write')
    expect(
      await codex.sendPermission({
        ...standaloneCua,
        toolCall: { ...standaloneCua.toolCall, toolCallId: 'elicitation:codex-1:dsh_host:2' },
      }),
    ).toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect(codex.questionAsk).toHaveBeenCalledOnce()
  })

  it('publishes standard MCP ToolAnnotations for built-in DSH tools while keeping third-party connectors conservative', () => {
    expect(hostToolMcpAnnotations('todo_write')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(hostToolMcpAnnotations('ask_user_question')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
    expect(hostToolMcpAnnotations('cordis_inspect')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(hostToolMcpAnnotations('web_fetch')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    })
    expect(hostToolMcpAnnotations('cua_run_code')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
    expect(hostToolMcpAnnotations('mcp__notion__create_page')).toBeUndefined()
  })

  it('keeps old snapshots available for display without treating them as confirmed choices', async () => {
    const { sidecar } = tempSidecar('acp-legacy-snapshot-')
    const owner = {}
    const binding: AcpBindingData = {
      provider: 'acp-agy',
      agentSessionId: 'agy-legacy-session',
      profileId: 'agy',
      canonicalCwd: '/workspace',
      generation: 1,
      bindingEpoch: 1,
      establishedAt: 1000,
      dshCommittedSeq: 2,
      historyBaseSeq: 0,
      committedPromptOrdinal: 2,
      launchFingerprint: { command: 'agy', args: ['--acp'], envKeys: [] },
      capabilityHash: 'cap-1',
      configHash: 'cfg-1',
      protocolVersion: 1,
      agent: { name: 'antigravity', version: '1.6.1' },
    }
    await sidecar.append('legacy-dsh-1' as never, { kind: 'binding', data: binding })
    const snapshot = acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: 'mode',
          category: 'mode',
          name: 'Mode',
          currentValue: 'auto',
          options: [
            { value: 'auto', name: 'Auto' },
            { value: 'default', name: 'Default' },
          ],
        },
      ],
      'auto',
      'fp-1',
      2000,
    )
    await sidecar.writeOptionSnapshot('legacy-dsh-1' as never, snapshot)
    const controls = new SessionControls('agy', {
      storage: {
        readLatestBinding: (id) => sidecar.readLatestBinding(id as never),
        readOptionSnapshot: (id) => sidecar.readOptionSnapshot(id as never),
        readModeIntent: (id) => sidecar.readModeIntent(id as never),
        writeModeIntent: (id, intent) => sidecar.writeModeIntent(id as never, intent),
        clearModeIntent: (id, intent) => sidecar.clearModeIntent(id as never, intent),
        readConfirmedMode: (id) => sidecar.readConfirmedMode(id as never),
        writeConfirmedMode: (id, mode) => sidecar.writeConfirmedMode(id as never, mode),
        clearConfirmedMode: (id, key) => sidecar.clearConfirmedMode(id as never, key),
      },
      runtime: () => undefined,
      owner: () => owner,
      sessionOwner: () => owner,
      handoffPending: () => false,
      bindingCompatible: async () => true,
      recovery: async () => undefined,
      persistSnapshot: async () => undefined,
      changed: () => undefined,
    })
    expect(await controls.shouldRestoreConfirmedMode('legacy-dsh-1', binding, true)).toBe(false)
    expect((await sidecar.readOptionSnapshot('legacy-dsh-1' as never))?.currentModeId).toBe('auto')
    const id = 'legacy-dsh-1'
    const record = {
      kind: 'config' as const,
      id: 'mode',
      value: 'auto',
      bindingKey: modeIntentBindingKey(binding),
      agentSessionId: binding.agentSessionId,
    }
    const setConfigOption = vi.fn()
    const changed = {
      configOptions: [
        {
          type: 'select' as const,
          id: 'mode',
          name: 'Model',
          category: 'model',
          currentValue: 'other',
          options: [{ value: 'auto', name: 'Auto' }],
        },
      ],
      setConfigOption,
    }
    await sidecar.writeConfirmedMode(id as never, { ...record, origin: 'default' })
    expect(await controls.shouldRestoreConfirmedMode(id, binding, true)).toBe(false)
    await sidecar.writeConfirmedMode(id as never, { ...record, origin: 'user' })
    expect(await controls.restoreConfirmedUserMode(id, changed, binding, true)).toBe(false)
    expect(setConfigOption).not.toHaveBeenCalled()
  })
})

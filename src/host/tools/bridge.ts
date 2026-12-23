import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type * as acp from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-tools'
import {
  TOOL_ABORTED_BEFORE_DISPATCH,
  ToolBatchExecutionError,
  ToolRegistryUnavailableError,
  type ToolBatchResult,
  type ToolDefinition,
  type ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { Server } from '@modelcontextprotocol/server'
import { antigravityToolIdentity } from '../../agents/antigravity.ts'
import { codeBuddyConflictsWithTool, exactCodeBuddyDeferredArguments } from '../../agents/codebuddy.ts'
import { codexConflictsWithTool, exactCodexMcpArguments } from '../../agents/codex.ts'
import { toolDiscoveryInstructions } from '../../agents/compatibility.ts'
import { acpWorktreeUnsupported } from '../../contract/fork-messages.ts'
import type {
  LiveDiagnosticTargetRole,
  LiveDiagnosticTool,
  LiveDiagnosticTrace,
} from '../../contract/live-diagnostic-trace.ts'
import { hostToolMcpAnnotations } from '../../contract/supplements.ts'
import { toolFilesRecord } from '../../contract/tool-files.ts'
import { createAcpLogger } from '../../domain/observability/logging.ts'
import { uniqueOpenCodeProjectTools } from '../../runtime/process/opencode-project-permissions.ts'
import { waitWithin } from '../../runtime/process/timeout.ts'
import { AcpHostSettlementError, type AcpMcpLease } from '../../runtime/session/mcp-lease.ts'
import { generatedContextBlock } from '../../runtime/text-block-boundary.ts'
import type {} from '../composition/live-diagnostics.ts'
import { bridgeDefinitions, bridgeInstructions } from './bridge-catalog.ts'
import {
  diagnosticErrorKind,
  diagnosticInboxCounts,
  diagnosticTool,
  hasSourceKind,
  isPendingPeerMessage,
  TEAM_TOOLS,
} from './bridge-diagnostics.ts'
import { createBridgeFeedbackCoordinator, toolErrorInfoCode, toolFailureText } from './bridge-feedback.ts'
import { createBridgeToolPresenter } from './bridge-presentation.ts'
import { bridgeToolIdentity } from './bridge-tool-identity.ts'
import { isCurrentHostSkill } from './skill-invocation-guard.ts'
import { currentTool } from './current-tool.ts'
import { DEFERRED_WAIT_TEXT, DeferredWaitReceipts } from './deferred-wait-receipts.ts'
import { FileDiffReceipts } from './file-diff-receipts.ts'
import { revisitForgePanel } from './forge-panel.ts'
import { dshPatchSyntaxError, hasDynamicToolHost, registersFileTool } from './native-file-routing.ts'
import { nativeToolProvider } from './native-tool-provider.ts'
import { isProgramTool, ProgramCallReceipts } from './program-call-receipts.ts'
import type { ReadStepToolAdmission } from './step-tool-admissions.ts'
import {
  ANTIGRAVITY_EAGER_HOST_TOOLS,
  acpSupplementPolicyKey,
  blockedAcpSkillReason,
  isToolAllowedByAcpSupplementPolicy,
  type ReadAcpSupplementPolicy,
} from './supplement-policy.ts'
import { toolContent } from './tool-content.ts'
import { ToolDirectoryOwner } from './tool-directory-owner.ts'
import { ToolExecutionScheduler } from './tool-execution-scheduler.ts'
import { confirmedToolFiles } from './tool-files.ts'

export { createDshToolBridgeKey } from './bridge-catalog.ts'

/**
 * Stable host MCP server identity (`dsh_host`) so external ACP peers (Antigravity, Codex,
 * OpenCode, Claude, CodeBuddy) retain "Always allow" MCP tool grants across bridge refreshes,
 * reconnects, and new sessions while keeping the 256-bit random loopback URL path secret per lease.
 */
export const DSH_HOST_MCP_SERVER_NAME = 'dsh_host'

const NATIVE_MCP_HANDSHAKE_PROFILES: ReadonlySet<string> = new Set(['antigravity', 'codex', 'claude', 'opencode'])

/** Publish current root entries from the model request. A production lease borrows the Host step. */
export async function createDshToolBridge(
  ctx: Context,
  sessionId: string,
  capabilities: acp.AgentCapabilities | undefined,
  wireProfile?: string,
  schemas?: readonly ToolSchema[],
  readAdmission?: ReadStepToolAdmission,
  readSupplementPolicy?: ReadAcpSupplementPolicy,
  readOpenCodeProjectTools?: () => readonly string[],
): Promise<AcpMcpLease | undefined> {
  const trace = ctx.get('acpLiveDiagnostics', false)
  const liveDiagnosticTraceEnabled = () => trace?.enabled() === true
  const liveDiagnosticId = (kind: string, value: unknown) => trace?.id(kind, value)
  const liveDiagnosticFingerprint = (kind: string, value: unknown) => trace?.fingerprint(kind, value)
  const collectLiveDiagnostic = <T>(factory: () => T): T | undefined => trace?.collect(factory)
  const emitLiveDiagnostic = (event: Parameters<LiveDiagnosticTrace['emit']>[0]) => trace?.emit(event)
  const agents = ctx.get('agents', false)
  const bridge = bridgeDefinitions(
    ctx,
    sessionId,
    schemas,
    readAdmission,
    readSupplementPolicy,
    readOpenCodeProjectTools,
  )
  if (bridge === undefined || agents === undefined) return undefined
  const { tools, agent, teamContext, definitions, visible } = bridge
  const hasTeams = teamContext !== undefined && TEAM_TOOLS.some((name) => definitions.has(name))
  const initialPolicy = readSupplementPolicy?.()
  const omitPromptInstructions =
    readSupplementPolicy !== undefined &&
    (NATIVE_MCP_HANDSHAKE_PROFILES.has(wireProfile ?? '') ||
      (wireProfile === undefined && initialPolicy?.nativeMcpHandshake === true))
  const lifetime = new AbortController()
  // OpenCode grants the MCP action by name before DSH resolves the target for each call.
  const localProjectTools = bridge.readProjectTools().filter((name) => {
    const tool = definitions.get(name)
    return tool && !hasDynamicToolHost(tool)
  })
  const projectGrants = uniqueOpenCodeProjectTools(localProjectTools, definitions)
  const directory = new ToolDirectoryOwner({
    agent,
    tools,
    definitions,
    lifetime: lifetime.signal,
    ...(projectGrants.size > 0 && {
      isProjectGrantWithdrawn: (name: string) => projectGrants.has(name) && !bridge.readProjectTools().includes(name),
    }),
    ...(readSupplementPolicy && {
      isToolAllowed: (definition: ToolDefinition) =>
        isToolAllowedByAcpSupplementPolicy(definition.name, readSupplementPolicy()),
    }),
    ...(readAdmission === undefined ? {} : { readAdmission }),
    // Cordis service lookup proxies do not establish actual owner identity.
    isConnectionAvailable: () =>
      ctx.get('tools', false) !== undefined &&
      ctx.get('agents', false)?.get(sessionId as never) === agent &&
      (teamContext?.isLive() ?? true),
  })
  const programCallReceipts = new ProgramCallReceipts()
  const deferredWaitReceipts = new DeferredWaitReceipts(sessionId)
  const identifiedWaitCalls = new Set<string>()
  const waitCallsWithOtherContent = new Set<string>()
  const diagnosticLeaseId = liveDiagnosticTraceEnabled()
    ? (liveDiagnosticId('mcp-lease', randomUUID()) ?? 'unavailable')
    : undefined
  let leasePromptOrdinal = 0
  let adapterPromptOrdinal: number | undefined
  let onTeamReport: (() => void) | undefined
  let onTurnConcluded: (() => void) | undefined
  let onSuccessfulToolResult: (() => void) | undefined
  type ToolCallRecord = {
    promise?: Promise<unknown>
    abortedBeforeDispatch?: boolean
  }
  type PromptExecution = {
    readonly generation: number
    readonly calls: Set<ToolCallRecord>
    readonly terminalCalls: Set<ToolCallRecord>
    readonly queueAbort: AbortController
    readonly bodySignal?: AbortSignal
    batchFailed: boolean
    accepting: boolean
    remoteOutcomeKnown: boolean
    externallyAborted: boolean
    handoff: 'none' | 'yield' | 'concluded'
  }
  let promptExecution: PromptExecution | undefined
  const drainingPrompts = new Set<PromptExecution>()
  let seenRequestIds: Set<string | number> | undefined = liveDiagnosticTraceEnabled() ? new Set() : undefined
  let requestHistoryTruncated = false
  let previousArgsByTool: Map<string, string | undefined> | undefined = liveDiagnosticTraceEnabled()
    ? new Map()
    : undefined

  const feedback = createBridgeFeedbackCoordinator<PromptExecution>({
    ctx,
    sessionId,
    agent,
    agents,
    getCurrentPrompt: () => promptExecution,
    drainingPrompts,
  })

  const serverName = wireProfile === 'devin' ? 'dsh' : DSH_HOST_MCP_SERVER_NAME
  const fileDiffReceipts = new FileDiffReceipts(serverName)
  const path = `/${randomBytes(32).toString('hex')}`
  // The connection owns caller identity. Keep native tool names intact so
  // upstream prompts, descriptions and plugin instructions share one contract.
  const scopedInstructions = bridgeInstructions(definitions)
  const { identityOf, definitionOf, elicitationTarget, inspectPermission } = bridgeToolIdentity(
    wireProfile,
    serverName,
    definitions,
    directory,
    visible,
  )
  const presenter = createBridgeToolPresenter({
    ctx,
    agent,
    wireProfile,
    serverName,
    definitions,
    directory,
    teamContext,
    identityOf,
    programCallReceipts,
    fileDiffReceipts,
    deferredWaitReceipts,
    identifiedWaitCalls,
    waitCallsWithOtherContent,
  })

  const sessions = new Set<Server>()
  const calls = new Set<Promise<unknown>>()
  const waitForAcceptedCalls = async (): Promise<void> => {
    while (calls.size > 0) await Promise.allSettled([...calls])
  }
  // MCP GET streams can stay open indefinitely. Only admitted POST response
  // tails carry a request result that must drain before transport disposal.
  const responseTails = new Set<Promise<void>>()
  const executionScheduler = new ToolExecutionScheduler()
  // Legacy cancellation is a separate stateless HTTP request handled by another Server instance.
  // Keep only active lease-local calls here so that notification can reach the executing request.
  const activeCalls = new Map<string | number, AbortController>()
  // Accepted calls by tool, so withdrawing one tool cancels its own work and nothing else.
  const callsByTool = new Map<string, Set<AbortController>>()
  // A replacement withdraws and republishes a name in one synchronous burst;
  // judge after it settles. A name still absent then was revoked (restricted,
  // or its provider removed) and its accepted calls must not keep running.
  const cancelWithdrawnToolCalls = (): void => {
    queueMicrotask(() => {
      if (lifetime.signal.aborted) return
      const livePolicy = readSupplementPolicy?.()
      for (const [name, running] of callsByTool) {
        try {
          const policyAllowed = livePolicy === undefined || isToolAllowedByAcpSupplementPolicy(name, livePolicy)
          if (policyAllowed && tools.get(name, agent) !== undefined) continue
        } catch (error) {
          // Root removal retires the directory, but the Host keeps an accepted batch's root.
          if (error instanceof ToolRegistryUnavailableError) return
          throw error
        }
        for (const cancellation of running) cancellation.abort(new Error('DSH tool withdrawn'))
      }
    })
  }
  let retirePipelineConsumer: (() => Promise<void>) | undefined
  let pipelineOwnerClosing = false
  let pipeline: ToolExecutionPipeline | undefined
  const pipelineOwner = await ctx.inject(['tools'], (child) => {
    pipeline = new ToolExecutionPipeline(child, {
      get: (name, scope, step) => {
        const tool = currentTool(tools, name, scope)
        return tool && (step === undefined || step.declares(tool)) ? tool : undefined
      },
    })
    child.effect(() => async () => {
      pipelineOwnerClosing = true
      lifetime.abort(new Error('DSH tools provider unloaded'))
      try {
        await retirePipelineConsumer?.()
      } finally {
        // Transport grace is not a bound on accepted native execution. Keep
        // this actual tools consumer alive through result/feedback settlement.
        await waitForAcceptedCalls()
      }
    })
  })
  const executionPipeline = pipeline
  if (executionPipeline === undefined || pipelineOwnerClosing) {
    await pipelineOwner.dispose()
    return undefined
  }
  const http = createServer((request, response) => {
    if (
      !directory.isLive(false) ||
      request.url !== path ||
      request.headers.origin !== undefined ||
      request.headers.host !== `127.0.0.1:${port}`
    ) {
      response.writeHead(403).end()
      return
    }
    if (request.method === 'POST') {
      let resolve!: () => void
      const tail = new Promise<void>((done) => {
        resolve = done
      })
      responseTails.add(tail)
      const settled = (): void => {
        response.off('finish', settled)
        response.off('close', settled)
        responseTails.delete(tail)
        resolve()
      }
      response.once('finish', settled)
      response.once('close', settled)
    }
    const server = new Server(
      { name: 'DSH tools', version: '1.0.0' },
      {
        capabilities: { tools: {} },
        instructions: scopedInstructions,
      },
    )
    sessions.add(server)
    server.setNotificationHandler('notifications/cancelled', async (notification) => {
      const requestId = notification.params.requestId
      if (requestId !== undefined) activeCalls.get(requestId)?.abort()
    })
    server.setRequestHandler('tools/list', async () => {
      const antigravityPeer =
        wireProfile === 'antigravity' ||
        (wireProfile === undefined && readSupplementPolicy?.().runtime === 'antigravity')
      const tools = [...definitions]
        .filter(([, definition]) => directory.isDefinitionLive(definition, false))
        .map(([name]) => {
          const annotations = hostToolMcpAnnotations(name)
          return {
            name,
            description: visible.get(name)!.description,
            inputSchema: {
              ...visible.get(name)!.parameters,
              type: 'object' as const,
            },
            ...(annotations === undefined ? {} : { annotations }),
            ...(antigravityPeer && ANTIGRAVITY_EAGER_HOST_TOOLS.has(name)
              ? { _meta: { 'antigravity/alwaysLoad': true } }
              : {}),
          }
        })
      if (liveDiagnosticTraceEnabled()) {
        collectLiveDiagnostic(() =>
          emitLiveDiagnostic({
            type: 'mcp/tools/list',
            sessionId: liveDiagnosticId('dsh-session', sessionId) ?? 'unavailable',
            leaseId: diagnosticLeaseId ?? 'unavailable',
            toolCount: tools.length,
            catalogBytes: Buffer.byteLength(JSON.stringify(tools)),
          }),
        )
      }
      return { tools }
    })
    server.setRequestHandler('tools/call', async (request, context) => {
      const requestId = context.mcpReq.id
      let diagnosticHandlerBase:
        | {
            sessionId: string
            leaseId: string
            leasePromptOrdinal: number
            adapterPromptOrdinal?: number
            mcpRequestId: string
            hostCallId?: string
            tool: LiveDiagnosticTool
          }
        | undefined
      if (requestId === undefined)
        return { isError: true, content: [{ type: 'text' as const, text: 'ACP_TEAM_REQUEST_ID_MISSING' }] }
      if (activeCalls.has(requestId)) {
        if (liveDiagnosticTraceEnabled()) {
          emitLiveDiagnostic({
            type: 'mcp/tool/rejected',
            sessionId: liveDiagnosticId('dsh-session', sessionId) ?? 'unavailable',
            leaseId: diagnosticLeaseId ?? 'unavailable',
            leasePromptOrdinal,
            mcpRequestId: liveDiagnosticId('mcp-request', requestId) ?? 'unavailable',
            tool: diagnosticTool(request.params.name),
            argsHmac: 'unavailable',
            argsBytes: null,
            argsFingerprintComplete: false,
            inboxCountStatus: 'unavailable',
            mcpRequestIdScope: 'lease-local',
            mcpRequestHistoryTruncated: requestHistoryTruncated,
            sameArgsAsPreviousToolCall: 'unavailable',
            idReusedWithinLease: true,
            transportRetryRelation: 'unavailable',
            rejectionReason: 'request-id-collision',
          })
        }
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'ACP_TEAM_REQUEST_ID_COLLISION' }],
        }
      }
      const cancellation = new AbortController()
      activeCalls.set(requestId, cancellation)
      const callPrompt = promptExecution
      if (callPrompt === undefined || !callPrompt.accepting) {
        activeCalls.delete(requestId)
        return { isError: true, content: [{ type: 'text' as const, text: 'ACP_TEAM_PROMPT_INACTIVE' }] }
      }
      const callAdmission = readAdmission?.(agent)
      const sameAdmission = () =>
        readAdmission === undefined || (readAdmission(agent) === callAdmission && callAdmission?.isActive() === true)
      const callRecord: ToolCallRecord = {}
      callPrompt.calls.add(callRecord)
      const call = (async () => {
        const definition = definitions.get(request.params.name)
        if (!directory.isLive() || !sameAdmission() || directory.prompt === undefined || directory.prompt.aborted)
          throw new Error('ACP_TEAM_PROMPT_INACTIVE')
        if (definition === undefined || !directory.isDefinitionLive(definition))
          throw new Error('ACP_TEAM_TOOL_UNAVAILABLE')
        const args = request.params.arguments ?? {}
        const skillBlock = () =>
          definition.name === 'skill' && readSupplementPolicy
            ? blockedAcpSkillReason(args.name, readSupplementPolicy(), {
                has(name) {
                  const paired = definitions.get(name)
                  return paired !== undefined && directory.isDefinitionLive(paired)
                },
              })
            : undefined
        const blocked = skillBlock()
        if (blocked) return { isError: true, content: [{ type: 'text' as const, text: blocked }] }
        const running = callsByTool.get(definition.name) ?? new Set()
        callsByTool.set(definition.name, running.add(cancellation))
        const membership = definition.name === 'send_message' ? teamContext?.membership() : undefined
        const membershipRole = membership?.role
        const membershipId = membership?.id
        const membershipRoot = membership?.root
        const executedPrompt = directory.prompt
        const executedGeneration = directory.generation
        const hostCallId = `acp-team-${randomUUID()}`
        const dispatchSignal = AbortSignal.any([
          lifetime.signal,
          executedPrompt,
          callPrompt.queueAbort.signal,
          context.mcpReq.signal,
          cancellation.signal,
        ])
        const bodySignal = AbortSignal.any([
          lifetime.signal,
          ...(callPrompt.bodySignal === undefined ? [] : [callPrompt.bodySignal]),
          context.mcpReq.signal,
          cancellation.signal,
        ])
        let releaseExecution: (() => void) | undefined
        try {
          const diagnosticEnabled = liveDiagnosticTraceEnabled()
          const diagnosticSessionId = diagnosticEnabled
            ? (liveDiagnosticId('dsh-session', sessionId) ?? 'unavailable')
            : 'unavailable'
          const diagnosticMcpRequestId = diagnosticEnabled
            ? (liveDiagnosticId('mcp-request', requestId) ?? 'unavailable')
            : 'unavailable'
          const diagnosticHostCallId = diagnosticEnabled
            ? (liveDiagnosticId('host-call', hostCallId) ?? 'unavailable')
            : 'unavailable'
          const diagnosticArgs = diagnosticEnabled ? liveDiagnosticFingerprint('mcp-tool-arguments', args) : undefined
          const rawMessage =
            diagnosticEnabled && definition.name === 'send_message'
              ? collectLiveDiagnostic(() => args.message)
              : undefined
          const diagnosticBody =
            diagnosticEnabled && typeof rawMessage === 'string'
              ? liveDiagnosticFingerprint('team-message-body', rawMessage)
              : undefined
          const idReusedWithinLease =
            diagnosticEnabled && !requestHistoryTruncated ? (seenRequestIds?.has(requestId) ?? false) : undefined
          if (diagnosticEnabled) {
            seenRequestIds ??= new Set()
            seenRequestIds.add(requestId)
            if (seenRequestIds.size > 4096) {
              const first = seenRequestIds.values().next().value
              if (first !== undefined) seenRequestIds.delete(first)
              requestHistoryTruncated = true
            }
          }
          if (diagnosticEnabled) previousArgsByTool ??= new Map()
          const argsFingerprint =
            diagnosticArgs?.complete === true && /^h:[a-f0-9]{24}$/.test(diagnosticArgs.hmac)
              ? diagnosticArgs.hmac
              : undefined
          const previousFingerprint = previousArgsByTool?.get(definition.name)
          const sameArgsAsPreviousToolCall: 'same' | 'different' | 'unavailable' =
            argsFingerprint === undefined
              ? 'unavailable'
              : previousFingerprint === undefined
                ? 'unavailable'
                : previousFingerprint === argsFingerprint
                  ? 'same'
                  : 'different'
          if (diagnosticEnabled) previousArgsByTool?.set(definition.name, argsFingerprint)
          let diagnosticTargetRole: LiveDiagnosticTargetRole | undefined
          if (diagnosticEnabled && definition.name === 'send_message') {
            try {
              diagnosticTargetRole = teamContext?.isLeadReference(args.agent) === true ? 'lead' : 'unknown'
            } catch {
              diagnosticTargetRole = 'unknown'
            }
          }
          releaseExecution = await executionScheduler.acquire(
            () =>
              executionPipeline.executionMode({
                callId: hostCallId as never,
                name: definition.name,
                arguments: args,
                agent,
                ...(callAdmission === undefined ? {} : { toolStep: callAdmission.toolStep }),
                signal: dispatchSignal,
              }).kind,
            dispatchSignal,
          )
          if (
            releaseExecution === undefined ||
            dispatchSignal.aborted ||
            !callPrompt.accepting ||
            directory.prompt !== executedPrompt ||
            directory.generation !== executedGeneration ||
            !sameAdmission() ||
            !directory.isLive()
          ) {
            // The request was admitted to this prompt but never crossed the
            // Host ToolRuntime boundary. A natural terminal must report this
            // known non-execution rather than treating it as settled success.
            callRecord.abortedBeforeDispatch = true
            throw new Error('ACP_TEAM_PROMPT_INACTIVE')
          }
          const runtime = readSupplementPolicy?.().runtime
          const hostOwnsSource =
            definition.name !== 'skill' ||
            (runtime !== 'codex' && runtime !== 'antigravity') ||
            (typeof args.name === 'string' && (await isCurrentHostSkill(ctx, agent, args.name, dispatchSignal)))
          if (
            !hostOwnsSource ||
            skillBlock() ||
            !directory.isDefinitionLive(definition) ||
            dispatchSignal.aborted ||
            !sameAdmission()
          ) {
            // Replaced or revoked while queued: a known non-execution of this tool only.
            callRecord.abortedBeforeDispatch = true
            throw new Error('ACP_TEAM_TOOL_UNAVAILABLE')
          }
          const inboxCounts = diagnosticEnabled ? diagnosticInboxCounts(agent) : undefined
          const diagnosticBase =
            diagnosticEnabled && diagnosticLeaseId !== undefined && diagnosticArgs !== undefined
              ? {
                  sessionId: diagnosticSessionId,
                  leaseId: diagnosticLeaseId,
                  leasePromptOrdinal,
                  ...(adapterPromptOrdinal === undefined ? {} : { adapterPromptOrdinal }),
                  mcpRequestId: diagnosticMcpRequestId,
                  hostCallId: diagnosticHostCallId,
                  tool: diagnosticTool(definition.name),
                  ...(diagnosticTargetRole === undefined ? {} : { targetRole: diagnosticTargetRole }),
                  argsHmac: diagnosticArgs.hmac,
                  argsBytes: diagnosticArgs.bytes,
                  argsFingerprintComplete: diagnosticArgs.complete,
                  ...(diagnosticBody === undefined
                    ? {}
                    : {
                        bodyHmac: diagnosticBody.hmac,
                        bodyBytes: diagnosticBody.bytes,
                        bodyFingerprintComplete: diagnosticBody.complete,
                      }),
                  ...(inboxCounts ?? {}),
                  inboxCountStatus: inboxCounts === undefined ? ('unavailable' as const) : ('available' as const),
                  inboxSnapshotStage:
                    inboxCounts === undefined ? ('unavailable' as const) : ('before-host-call' as const),
                  mcpRequestIdScope: 'lease-local' as const,
                  mcpRequestIdStatus: 'available' as const,
                  modelToolCallIdStatus: 'unavailable' as const,
                  clientReceiptStatus: 'unavailable' as const,
                  transportRetryRelation: 'unavailable' as const,
                  ...(idReusedWithinLease === undefined ? {} : { idReusedWithinLease }),
                  mcpRequestHistoryTruncated: requestHistoryTruncated,
                  sameArgsAsPreviousToolCall,
                }
              : undefined
          if (diagnosticBase !== undefined) diagnosticHandlerBase = diagnosticBase
          const queuedTeamMessage = definition.name === 'wait_agent' && agent.inbox.nextStep.some(isPendingPeerMessage)
          if (queuedTeamMessage) {
            if (callPrompt.handoff !== 'concluded') callPrompt.handoff = 'yield'
            const text = DEFERRED_WAIT_TEXT
            if (diagnosticEnabled && diagnosticBase !== undefined) {
              // This is an MCP-level deferred error, not a Host call; omit hostCallId and host-execute events.
              const { hostCallId: notExecutedHostCall, ...withoutHostCall } = diagnosticBase
              void notExecutedHostCall
              const queuedCounts = collectLiveDiagnostic(() => diagnosticInboxCounts(agent))
              emitLiveDiagnostic({
                type: 'mcp-handler/returned',
                ...withoutHostCall,
                ...(queuedCounts ?? {}),
                inboxCountStatus: queuedCounts === undefined ? 'unavailable' : 'available',
                inboxSnapshotStage: queuedCounts === undefined ? 'unavailable' : 'before-host-call',
                resultStatus: 'error',
                handlerIsError: true,
              })
            }
            const receipt = wireProfile === 'codex' ? deferredWaitReceipts.issue() : undefined
            return {
              isError: true,
              content: [{ type: 'text' as const, text }],
              ...(receipt === undefined ? {} : { _meta: receipt }),
            }
          }
          const dispatchStartedAt = performance.now()
          let cancellationObserved = false
          const onDispatchAbort = (): void => {
            if (!diagnosticEnabled || diagnosticBase === undefined || cancellationObserved) return
            cancellationObserved = true
            emitLiveDiagnostic({
              type: 'mcp/tool/cancelled',
              ...diagnosticBase,
              durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
              resultStatus: 'cancelled',
            })
          }
          if (diagnosticEnabled && diagnosticBase !== undefined) {
            emitLiveDiagnostic({ type: 'host-execute/start', ...diagnosticBase })
            bodySignal.addEventListener('abort', onDispatchAbort, { once: true })
            if (bodySignal.aborted) onDispatchAbort()
          }
          // Only the Host program scope can produce DSH PTC child events.
          const programTool = isProgramTool(definition.name) ? definition.name : undefined
          const programStart = programTool && callAdmission ? agent.session.seq : undefined
          let result: ToolExecutionResult
          let batch: ToolBatchResult
          try {
            batch = await agents.withInitiator(agent, () =>
              tools.execute({
                calls: [
                  {
                    type: 'tool-call',
                    id: hostCallId as never,
                    name: definition.name,
                    arguments: JSON.stringify(args),
                  },
                ],
                agent,
                ...(callAdmission === undefined ? {} : { toolStep: callAdmission.toolStep }),
                signal: bodySignal,
              }),
            )
            if (batch.results.length !== 1 || batch.results[0]?.callId !== hostCallId) {
              throw new ToolBatchExecutionError(new Error('ACP_HOST_TOOL_RESULT_MISMATCH'), batch)
            }
            result = batch.results[0].result
            if (!result.isError && !bodySignal.aborted && sameAdmission() && directory.isDefinitionLive(definition)) {
              if (callAdmission && directory.prompt === executedPrompt)
                revisitForgePanel(ctx, agent, definition, args.command, result, bodySignal)
            }
            if (toolErrorInfoCode(result.error) === TOOL_ABORTED_BEFORE_DISPATCH)
              callRecord.abortedBeforeDispatch = true
            if (diagnosticEnabled && diagnosticBase !== undefined) {
              const diagnosticOutcome = collectLiveDiagnostic(() => ({
                hostResultIsError: result.isError === true,
                errorKind: diagnosticErrorKind(result.error, trace),
              }))
              emitLiveDiagnostic({
                type: 'host-execute/settled',
                ...diagnosticBase,
                durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
                ...(diagnosticOutcome === undefined
                  ? { resultStatus: 'unknown' as const }
                  : {
                      resultStatus: diagnosticOutcome.hostResultIsError ? ('error' as const) : ('success' as const),
                      hostResultIsError: diagnosticOutcome.hostResultIsError,
                      ...(diagnosticOutcome.errorKind === undefined ? {} : { errorKind: diagnosticOutcome.errorKind }),
                    }),
              })
            }
          } catch (error) {
            if (error instanceof ToolBatchExecutionError) {
              // The wrapper's message is fixed; only its cause names the failure.
              try {
                if (ctx.logger !== undefined)
                  createAcpLogger(ctx.logger).warn(`dsh-acp: ${toolFailureText(error)}`, {
                    dshSessionId: sessionId,
                    operation: 'tool-execute',
                    result: 'batch-failed',
                  })
              } catch {
                // Logging cannot change the settlement of an accepted call.
              }
              callPrompt.batchFailed = true
              callPrompt.accepting = false
              callPrompt.queueAbort.abort(error)
              await feedback.injectFeedback(error.partial.additionalContexts, callPrompt)
            }
            if (diagnosticEnabled && diagnosticBase !== undefined) {
              const errorKind = collectLiveDiagnostic(() => diagnosticErrorKind(error, trace))
              emitLiveDiagnostic({
                type: 'host-execute/settled',
                ...diagnosticBase,
                durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
                resultStatus: 'error',
                ...(errorKind === undefined ? {} : { errorKind }),
              })
            }
            throw error
          } finally {
            bodySignal.removeEventListener('abort', onDispatchAbort)
          }
          const additionalContexts = batch.additionalContexts
          if (additionalContexts.length > 0 && !(await feedback.injectFeedback(additionalContexts, callPrompt)))
            throw new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
              remoteOutcomeKnown: callPrompt.remoteOutcomeKnown,
            })
          const content = await toolContent(
            result.content,
            bodySignal,
            capabilities?.promptCapabilities?.image === true,
            ctx.get('attachments', false),
          )
          if (
            result.isError !== true &&
            executedPrompt !== undefined &&
            !executedPrompt.aborted &&
            !bodySignal.aborted &&
            !context.mcpReq.signal.aborted &&
            !cancellation.signal.aborted &&
            directory.prompt === executedPrompt &&
            directory.generation === executedGeneration &&
            sameAdmission() &&
            directory.isLive()
          )
            onSuccessfulToolResult?.()
          const currentMembership = teamContext?.membership()
          if (
            definition.name === 'send_message' &&
            teamContext?.isLeadReference(args.agent) === true &&
            typeof args.message === 'string' &&
            args.message.trim().length > 0 &&
            result.isError !== true &&
            membershipRole === 'teammate' &&
            currentMembership?.role === 'teammate' &&
            currentMembership.id === membershipId &&
            currentMembership.root === membershipRoot &&
            executedPrompt !== undefined &&
            !executedPrompt.aborted &&
            !context.mcpReq.signal.aborted &&
            !cancellation.signal.aborted &&
            directory.prompt === executedPrompt &&
            directory.generation === executedGeneration &&
            sameAdmission() &&
            directory.isLive()
          ) {
            onTeamReport?.()
          }
          if (
            result.isError !== true &&
            batch.concluded &&
            executedPrompt !== undefined &&
            !executedPrompt.aborted &&
            !context.mcpReq.signal.aborted &&
            !cancellation.signal.aborted &&
            directory.prompt === executedPrompt &&
            directory.generation === executedGeneration &&
            sameAdmission() &&
            directory.isLive()
          )
            onTurnConcluded?.()
          // A tool can fold queued input into its result. Read the native inbox at return time,
          // after async content conversion, and only retract guidance issued by this prompt.
          const nextStep = agent.inbox.nextStep
          const shouldYield = !batch.concluded && callPrompt.handoff !== 'concluded' && nextStep.length > 0
          const repeatToolReminderPending =
            shouldYield &&
            additionalContexts.some(
              (context) =>
                hasSourceKind(context, 'repeat-tool-reminder') && nextStep.some((message) => message.id === context.id),
            )
          if (batch.concluded) {
            callPrompt.handoff = 'concluded'
            content.push({
              type: 'text',
              text: generatedContextBlock(
                'This DSH tool requests the end of the current turn. Finish this ACP response now without further tool calls.',
              ),
            })
          } else if (shouldYield) {
            callPrompt.handoff = 'yield'
            content.push({
              type: 'text',
              text: generatedContextBlock(
                repeatToolReminderPending
                  ? 'DSH has queued feedback because this tool was repeated. Stop repeating the tool call and end this ACP response now so DSH can deliver the pending feedback. Then continue based on that feedback.'
                  : 'DSH has queued input for your next step. End this ACP response now with a brief progress update, without a final answer; DSH will deliver the pending input and continue the turn.',
              ),
            })
          } else if (callPrompt.handoff === 'yield') {
            callPrompt.handoff = 'none'
            content.push({
              type: 'text',
              text: generatedContextBlock(
                'DSH no longer has queued input for this step. Continue any unfinished work in this ACP response.',
              ),
            })
          }
          if (diagnosticEnabled && diagnosticBase !== undefined)
            collectLiveDiagnostic(() => {
              const returnInbox = diagnosticInboxCounts(agent)
              let repeatReminderContextCount = 0
              for (const additionalContext of additionalContexts) {
                if (hasSourceKind(additionalContext, 'repeat-tool-reminder')) repeatReminderContextCount += 1
              }
              const handlerIsError = result.isError === true
              emitLiveDiagnostic({
                type: 'mcp-handler/returned',
                ...diagnosticBase,
                ...(returnInbox ?? {}),
                inboxCountStatus: returnInbox === undefined ? ('unavailable' as const) : ('available' as const),
                inboxSnapshotStage: returnInbox === undefined ? ('unavailable' as const) : ('handler-return' as const),
                additionalContextsCount: additionalContexts.length,
                repeatReminderContextCount,
                pendingYieldAppended: shouldYield && !repeatToolReminderPending,
                concludesTurnReminderAppended: batch.concluded,
                durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
                handlerIsError,
                resultStatus: handlerIsError ? 'error' : 'success',
              })
            })
          // PTC already committed its children to the DSH session. Writing a root
          // tool/result here would also insert an unmatched tool response into
          // model history. Send only an opaque receipt, and let the existing
          // ACP display row own these children if the peer echoes the receipt.
          const programEvents =
            programStart === undefined ? undefined : await agent.session.readEvents(programStart).catch(() => undefined)
          let fileMeta: Record<string, string> | undefined
          if (
            callAdmission &&
            directory.prompt === executedPrompt &&
            sameAdmission() &&
            (programEvents || ['write', 'edit', 'apply_patch'].includes(definition.name)) &&
            !bodySignal.aborted &&
            directory.isDefinitionLive(definition) &&
            !hasDynamicToolHost(definition) &&
            agent.session.header.origin !== 'subagent' &&
            !agent.session.header.delegationDepth
          ) {
            try {
              const workspace = ctx.get('workingDirectory', false)?.get(agent.session)
              const files =
                workspace &&
                confirmedToolFiles(callAdmission.turn, workspace, definition.name, result, hostCallId, programEvents)
              if (files) appendPluginRecord(agent.session, toolFilesRecord, files)
              const name = definition.name
              if (
                workspace &&
                files &&
                !executedPrompt.aborted &&
                result.isError === false &&
                (name === 'edit' || name === 'write') &&
                nativeToolProvider(ctx, agent, definition, '@deepseek-ai/dsh-tool-fs', (owner) =>
                  registersFileTool(owner, name),
                )
              )
                fileMeta = fileDiffReceipts.issue(workspace, name, args, result.meta, content, result.value)
            } catch {
              // A display failure must never invite a retry of a committed write.
            }
          }
          const programMeta =
            programTool && programEvents && directory.prompt === executedPrompt && sameAdmission()
              ? programCallReceipts.issue(programTool, hostCallId, programEvents)
              : undefined
          const responseMeta = programMeta ?? fileMeta
          return { content, isError: result.isError, ...(responseMeta && { _meta: responseMeta }) }
        } finally {
          releaseExecution?.()
        }
      })()
      callRecord.promise = call
      calls.add(call)
      try {
        return await call
      } catch (error) {
        if (liveDiagnosticTraceEnabled() && diagnosticHandlerBase !== undefined) {
          const errorKind = diagnosticErrorKind(error, trace)
          emitLiveDiagnostic({
            type: 'mcp-handler/returned',
            ...diagnosticHandlerBase,
            resultStatus: 'error',
            handlerIsError: true,
            ...(errorKind === undefined ? {} : { errorKind }),
          })
        }
        return {
          isError: true,
          content: [{ type: 'text' as const, text: toolFailureText(error) }],
        }
      } finally {
        calls.delete(call)
        callPrompt.calls.delete(callRecord)
        if (activeCalls.get(requestId) === cancellation) activeCalls.delete(requestId)
        callsByTool.get(request.params.name)?.delete(cancellation)
      }
    })
    const transport = new NodeStreamableHTTPServerTransport({ enableJsonResponse: true })
    response.on('close', () => {
      sessions.delete(server)
      void server.close().catch(() => undefined)
    })
    void server
      .connect(transport)
      .then(() => transport.handleRequest(request, response))
      .catch(() => {
        if (!response.headersSent) response.writeHead(500).end()
        else response.end()
      })
  })
  let port = 0
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject)
      const address = http.address()
      if (address === null || typeof address === 'string') return reject(new Error('ACP_TEAM_LISTEN_FAILED'))
      port = address.port
      resolve()
    })
  }).catch(async (error) => {
    await pipelineOwner.dispose()
    throw error
  })
  const url = `http://127.0.0.1:${port}${path}`
  const servers: acp.McpServer[] =
    capabilities?.mcpCapabilities?.http === true
      ? [{ type: 'http', name: serverName, url, headers: [] }]
      : [
          {
            name: serverName,
            command: process.execPath,
            args: [fileURLToPath(new URL('../../runtime/session/team-mcp-stdio.js', import.meta.url))],
            env: [
              { name: 'DSH_ACP_TEAM_MCP_URL', value: url },
              { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
            ],
          },
        ]
  let closing: Promise<void> | undefined
  const listeners: Array<() => unknown> = []
  const lease: AcpMcpLease = {
    signal: lifetime.signal,
    ...(projectGrants.size > 0 && {
      openCodeProjectToolNames: () =>
        [...projectGrants].filter((name) => directory.isDefinitionLive(definitions.get(name)!, false)),
    }),
    needsRefresh: () => {
      if (directory.needsRefresh()) return true
      if (readSupplementPolicy === undefined) return false
      return acpSupplementPolicyKey(readSupplementPolicy()) !== bridge.policyKey
    },
    ...(omitPromptInstructions
      ? { omitPromptInstructions: true }
      : {
          instructions: `Current DSH tools connection: MCP server ${serverName}. ${toolDiscoveryInstructions(wireProfile)} ${scopedInstructions} Keep this address and caller identity within this session.${hasTeams ? ' Agent names resolve within the caller’s subagent tree.' : ''} To yield, give a brief progress update and end your response to receive pending DSH messages.`,
        }),
    servers,
    ...(diagnosticLeaseId === undefined ? {} : { diagnosticLeaseId }),
    beginPrompt(signal, reportCallback, promptOrdinal, concludedCallback, bodySignal, successfulToolResultCallback) {
      if ([...drainingPrompts].some((scope) => scope.batchFailed))
        throw new AcpHostSettlementError('ACP_HOST_TOOL_RECONCILIATION_REQUIRED')
      if (promptExecution?.accepting === true || calls.size > 0 || feedback.hasPendingFeedback())
        throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
      directory.beginPrompt(signal)
      onTeamReport = reportCallback
      onTurnConcluded = concludedCallback
      onSuccessfulToolResult = successfulToolResultCallback
      if (liveDiagnosticTraceEnabled()) leasePromptOrdinal++
      adapterPromptOrdinal = promptOrdinal
      presenter.clear()
      programCallReceipts.clear()
      fileDiffReceipts.clear()
      deferredWaitReceipts.clear()
      identifiedWaitCalls.clear()
      waitCallsWithOtherContent.clear()
      promptExecution = {
        generation: directory.generation,
        calls: new Set(),
        terminalCalls: new Set(),
        queueAbort: new AbortController(),
        bodySignal: bodySignal ?? signal,
        batchFailed: false,
        accepting: true,
        remoteOutcomeKnown: false,
        externallyAborted: false,
        handoff: 'none',
      }
    },
    endPrompt(options) {
      directory.endPrompt()
      const ended = promptExecution
      if (ended !== undefined) {
        ended.accepting = false
        ended.externallyAborted = options?.externallyAborted === true
        ended.remoteOutcomeKnown = options?.remoteOutcomeKnown === true || options?.stopReason !== undefined
        if (ended.remoteOutcomeKnown) for (const call of ended.calls) ended.terminalCalls.add(call)
        ended.queueAbort.abort(new Error('ACP prompt ended'))
        drainingPrompts.add(ended)
      }
      promptExecution = undefined
      onTeamReport = undefined
      onTurnConcluded = undefined
      onSuccessfulToolResult = undefined
      adapterPromptOrdinal = undefined
      presenter.clear()
      programCallReceipts.clear()
      fileDiffReceipts.clear()
    },
    async drainPrompt() {
      const pending = [...drainingPrompts]
      await Promise.all(
        pending.map(async (scope) => {
          while (scope.calls.size > 0)
            await Promise.allSettled(
              [...scope.calls].flatMap((call) => (call.promise === undefined ? [] : [call.promise])),
            )
          if (scope.batchFailed)
            throw new AcpHostSettlementError('ACP_HOST_TOOL_RECONCILIATION_REQUIRED', {
              remoteOutcomeKnown: scope.remoteOutcomeKnown,
            })
          if (feedback.hasScopePendingFeedback(scope))
            throw new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
              remoteOutcomeKnown: scope.remoteOutcomeKnown,
            })
          if (
            scope.remoteOutcomeKnown &&
            !scope.externallyAborted &&
            scope.bodySignal?.aborted !== true &&
            [...scope.terminalCalls].some((call) => call.abortedBeforeDispatch === true)
          ) {
            drainingPrompts.delete(scope)
            throw new AcpHostSettlementError('ACP_HOST_TOOL_NOT_DISPATCHED')
          }
          drainingPrompts.delete(scope)
        }),
      )
    },
    flushHostFeedback: feedback.flushHostFeedback,
    hasPendingCalls() {
      return calls.size > 0
    },
    hasUncommittedFeedback: feedback.hasPendingFeedback,
    hasRetainedFeedback: feedback.hasPendingFeedback,
    waitForCallsSettled: waitForAcceptedCalls,
    presentTool: presenter.presentTool,
    toolControlOutcome(toolCallId) {
      return directory.isLive() && directory.prompt !== undefined && !directory.prompt.aborted
        ? deferredWaitReceipts.outcome(toolCallId)
        : undefined
    },
    inspectPermission,
    worktreeRefusal(name, call) {
      const definition = definitions.get(name)
      if (
        !definition ||
        codeBuddyConflictsWithTool(call, serverName, name, definitions) ||
        codexConflictsWithTool(call, serverName, name) ||
        (call._meta && Object.hasOwn(call._meta, 'mcp') && antigravityToolIdentity(call, serverName).tool !== name) ||
        !nativeToolProvider(ctx, agent, definition, '@deepseek-ai/dsh-experimental-tool-worktree')
      )
        return
      return {
        text: `DSH blocked ${name} before approval. ${acpWorktreeUnsupported.en}`,
        isCurrentOwner: () => ctx.get('agents', false)?.get(agent.id) === agent,
        notify() {
          ctx.emit('api-session/error', agent.id, `${acpWorktreeUnsupported.en} (ACP_WORKTREE_FORK_REQUIRED)`)
        },
      }
    },
    invalidPatchFeedback(call) {
      // A matching qualified name must not override contradictory MCP metadata.
      if (codeBuddyConflictsWithTool(call, serverName, 'apply_patch', definitions)) return
      if (
        call._meta &&
        Object.hasOwn(call._meta, 'mcp') &&
        antigravityToolIdentity(call, serverName).tool !== 'apply_patch'
      )
        return
      // A permission envelope may carry additional approval context. Only unwrap
      // the exact wire shape that established this tool's identity, never a
      // presentation reconstructed from earlier streaming updates.
      const wrapped =
        wireProfile === 'codebuddy'
          ? exactCodeBuddyDeferredArguments(call, serverName, 'apply_patch', definitions)
          : wireProfile === 'codex'
            ? exactCodexMcpArguments(call, serverName, 'apply_patch')
            : undefined
      const error = dshPatchSyntaxError(ctx, agent, definitions.get('apply_patch'), wrapped ?? call.rawInput)
      if (!error) return
      return {
        text: 'DSH rejected the previous apply_patch request. ' + error,
        isCurrentOwner: () => ctx.get('agents', false)?.get(agent.id) === agent,
      }
    },
    permissionSignal(request) {
      return directory.permissionSignal(request)
    },
    validatePermissionDecision(request, peerIdentity) {
      return directory.validatePermission(request, () => definitionOf(request.toolCall, peerIdentity, request._meta))
    },
    elicitationSignal(request, toolCall) {
      const existing = directory.permissionSignal(request)
      if (existing !== undefined) return existing
      const target = elicitationTarget(request, toolCall)
      const captured = directory.capturePrompt()
      return target === undefined || captured.signal === undefined
        ? undefined
        : directory.capturePermission(request, captured, target)
    },
    validateElicitationDecision(request, toolCall) {
      if (directory.permissionSignal(request) === undefined) return undefined
      return directory.validatePermission(request, () => elicitationTarget(request, toolCall))
    },
    elicitationToolName(request, toolCall) {
      if (!directory.isLive() || directory.prompt === undefined || directory.prompt.aborted) return undefined
      const definition = elicitationTarget(request, toolCall)
      if (definition === undefined || !directory.isDefinitionLive(definition)) return undefined
      // Only the plain, exact Agent question can be relabelled without losing extra context.
      return request.message === `Allow the ${serverName} MCP server to run tool "${definition.name}"?`
        ? definition.name
        : undefined
    },
    close(graceMs = 5_000) {
      closing ??= (async () => {
        lifetime.abort(new Error('ACP DSH tools connection closed'))
        deferredWaitReceipts.clear()
        identifiedWaitCalls.clear()
        waitCallsWithOtherContent.clear()
        for (const dispose of listeners.splice(0)) dispose()
        if (promptExecution !== undefined) {
          promptExecution.accepting = false
          drainingPrompts.add(promptExecution)
          promptExecution = undefined
        }
        directory.endPrompt()
        presenter.clear()
        programCallReceipts.clear()
        fileDiffReceipts.clear()
        // Revoke execution and stop admission immediately, but keep admitted
        // HTTP responses alive until their handlers have delivered settlement.
        // Destroying sockets first loses the cancellation/result tail even
        // when the native tool has already observed the revoked lifetime.
        const closed = new Promise<void>((resolve) => {
          http.close(() => resolve())
        })
        await waitWithin(Promise.allSettled([...responseTails]), graceMs)
        http.closeAllConnections()
        await waitWithin(closed, graceMs)
        await waitWithin(Promise.allSettled([...sessions].map((server) => server.close())), graceMs)
        await waitWithin(waitForAcceptedCalls(), graceMs)
      })()
      return closing.then(async () => {
        // Owner-triggered close must not await its own disposer. Ordinary
        // transport close stays bounded. Cordis retains this consumer's
        // committed tools dependency until its accepted-call drain completes,
        // even when provider withdrawal starts after consumer disposal.
        if (pipelineOwnerClosing) return
        const retirement = pipelineOwner.dispose()
        if (calls.size === 0) return await retirement
        void retirement.catch((error) => ctx.logger.error(error))
      })
    },
  }
  retirePipelineConsumer = () => lease.close()
  if (pipelineOwnerClosing) {
    await lease.close()
    return undefined
  }
  const refreshDirectory = (): void => {
    if (!directory.isLive(false)) {
      void lease.close()
      return
    }
    // Revocation is sticky for this advertised owner. Even an empty directory
    // keeps the transport alive for accepted responses and native Agent work.
    // A later prompt must resolve a fresh directory; never bind names in place.
    directory.revokeStaleTools()
    cancelWithdrawnToolCalls()
  }
  listeners.push(ctx.on('tools/change', refreshDirectory))
  if (projectGrants.size > 0)
    listeners.push(
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && event.type === 'workspace-root/change') refreshDirectory()
      }),
    )
  if (readSupplementPolicy !== undefined || projectGrants.size > 0)
    listeners.push(ctx.on('loader/volatile-update', refreshDirectory))
  listeners.push(
    ctx.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed === agent) void lease.close()
    }),
  )
  listeners.push(
    ctx.on('internal/service', (name) => {
      if (!['subagents', 'agents', 'tools'].includes(name)) return
      refreshDirectory()
    }),
  )
  return lease
}

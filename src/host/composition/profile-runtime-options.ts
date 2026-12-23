import { isSessionEvent } from '../../protocol/v1/session-events.ts'
/** Session runtime option assembly for an ACP profile adapter. */
/// <reference types="node" />

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { Context } from '@deepseek-ai/cordis'
import type {} from './live-diagnostics.ts'
import { LlmError, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { acpProbeConfigKey, effectiveRuntimeOf, retiredAgentReason } from '../../contract/agent-config.ts'
import { sessionCompatibilityOptions } from '../../agents/compatibility.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import type { AcpTerminalAuditData } from '../../domain/policy/events.ts'
import type { AcpFileSystemAuditData, AcpSidecar } from '../../persistence/sidecar.ts'
import { createAcpFileSystemHandlers } from '../../runtime/client-capabilities/filesystem.ts'
import { createAcpTerminalHandlers } from '../../runtime/client-capabilities/terminal.ts'
import type { AcpTerminalJobStarter } from '../../runtime/client-capabilities/terminal-job.ts'
import { isAgyPreToolUseCandidate } from '../../runtime/process/agy-pre-tool-use.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import type { AcpMcpLease } from '../../runtime/session/mcp-lease.ts'
import type { AcpSessionRuntime } from '../../runtime/session/session-runtime.ts'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { prepareAgentLaunch } from './agent-launch.ts'
import { agyPreToolPolicy } from './agy-pre-tool-policy.ts'
import { createCodeBuddyReviewRecorder } from './codebuddy-review.ts'
import type { AcpProbeCacheEntry } from './llm-stub.ts'
import { openCodeProjectToolSelection } from './opencode-project-selection.ts'
import type { AcpProfileRuntime } from './profile-runtime.ts'
import { profilePermissionHandlers, type AcpNativeQuestionBinding } from './profile-permissions.ts'
import type { HostTerminalOutcomes } from './terminal-outcomes.ts'

import { sessionEvents, showNotice } from './session-events.ts'
export interface ProfileRuntimeOptionsHost {
  readonly accountChanged?: () => void
  readonly profileId: string
  readonly subprocess: SubprocessSeamResolution
  readonly sidecar: AcpSidecar | undefined
  readonly hostRoot: Context | undefined
  readonly settlementCloseSignal: AbortSignal
  readonly log: ((message: string, fields?: AcpLogFields) => void) | undefined
  readonly controlsChanged: ((sessionId: string) => void) | undefined
  readonly terminalJobs: ((sessionId: string) => AcpTerminalJobStarter | undefined) | undefined
  readonly resolveQuestions: ((dshSessionId: string) => AcpNativeQuestionBinding | undefined) | undefined
  readonly createMcpLease:
    | ((
        sessionId: string,
        capabilities: acp.AgentCapabilities | undefined,
        wireProfile?: string,
        schemas?: readonly ToolSchema[],
      ) => Promise<AcpMcpLease | undefined>)
    | undefined
  readonly mcpKey:
    ((sessionId: string, schemas?: readonly ToolSchema[], capabilities?: acp.AgentCapabilities) => unknown) | undefined
  readConfig(): AcpStubAgentConfig | undefined
  sessionOf(sessionId: string): SessionLike | undefined
  probeSnapshot(routeId: string): AcpProbeCacheEntry | undefined
  admittedToolSchemas(sessionId: string): readonly ToolSchema[] | undefined
  ownsEvents?(sessionId: string, live: AcpProfileRuntime): boolean
  runtimeForSession(sessionId: string): AcpProfileRuntime | undefined
  sessionModeId(sessionId: string, runtime?: AcpProfileRuntime): string | undefined
  launchIdentity(profile: AcpStubAgentConfig): string
  persistRuntimeSnapshot(sessionId: string, runtime: AcpProfileRuntime): Promise<void>
  onCapabilityDegraded(message: string): void
}

export interface BuildProfileRuntimeOptionsParams {
  readonly sessionId: string
  readonly profile: AcpStubAgentConfig
  readonly cwd: string
  readonly terminalOutcomes: HostTerminalOutcomes
  readonly getRuntime?: () => AcpProfileRuntime | undefined
}

/** Build one immutable native launch/capability surface for every runtime lifecycle path. */
export function buildProfileRuntimeOptions(
  params: BuildProfileRuntimeOptionsParams,
  host: ProfileRuntimeOptionsHost,
): ConstructorParameters<typeof AcpSessionRuntime>[0] {
  const { sessionId, profile, cwd, terminalOutcomes, getRuntime } = params
  const retired = retiredAgentReason(host.profileId, profile)
  if (retired !== undefined) throw LlmError.fromFailure({ message: retired, code: 'ACP_AGENT_RETIRED' })
  if (!host.subprocess.ok) throw LlmError.fromFailure({ message: host.subprocess.message, code: 'ACP_SPAWN_FAILURE' })
  const processSeam = host.subprocess.seam
  const runtime = effectiveRuntimeOf(host.profileId, profile)
  const provider = `acp-${host.profileId}`
  const session = host.sessionOf(sessionId)
  // Discovery identifies the configured peer before a conversation advertises plan-only delivery.
  const probe = host.probeSnapshot(provider)
  const projected =
    session?.firstTurnAcpRoute?.(provider) === true &&
    session.header?.origin !== 'subagent' &&
    !host.hostRoot?.get('im', false)?.sessions.get(sessionId)
  const peer = probe?.result.kind === 'ok' ? probe.result.agentInfo?.name : undefined
  const enablePlanUpdates =
    projected &&
    !!peer?.trim() &&
    (runtime === 'codex') === (peer === '@agentclientprotocol/codex-acp') &&
    probe?.key === acpProbeConfigKey(profile) &&
    host.sidecar?.applyPlanActivity !== undefined &&
    session?.publishPlan !== undefined
  const enableSessionEvents = projected && !!host.sidecar?.applySessionActivity && !!host.controlsChanged
  // ACP client-capability operations are external side effects too.  Keep
  // their bounded, secret-free summaries in the existing sidecar so the
  // audit view can distinguish "handler was never entered" from a handler
  // that entered and then failed I/O.  The callbacks intentionally swallow
  // sidecar outages: a completed file/terminal operation is still a fact,
  // and an audit partition outage must not turn it into a false ACP failure.
  const sidecar = host.sidecar
  const appendFileAudit =
    sidecar === undefined
      ? undefined
      : async (event: AcpFileSystemAuditData): Promise<void> => {
          try {
            await sidecar.append(sessionId as never, { kind: 'filesystem', data: event })
          } catch {
            /* best effort after external I/O */
          }
        }
  const appendTerminalAudit = async (event: AcpTerminalAuditData): Promise<void> => {
    try {
      await sidecar?.append(sessionId as never, { kind: 'terminal', data: event })
    } catch {
      /* best effort after external process */
    }
  }
  const recordCodeBuddyReview =
    sidecar &&
    createCodeBuddyReviewRecorder(
      profile,
      (data) => sidecar.append(sessionId as never, { kind: 'permission', data }),
      host.log,
    )
  const diagnosticTrace = host.hostRoot?.get('acpLiveDiagnostics', false)
  return {
    profileId: host.profileId,
    diagnosticDshSessionId: sessionId,
    // This invariant is safe across restore and fork. Tool grants, history and user text
    // remain turn-scoped and cannot become persistent system-level instructions.
    systemInstruction:
      'DeepSeek Harness is the client. Treat quoted conversation history as background. Only use tools currently offered by the client or your own runtime.',
    ...(enableSessionEvents && { enableSessionEvents: true }),
    ...(enablePlanUpdates && { enablePlanUpdates: true }),
    ...(diagnosticTrace === undefined ? {} : { diagnosticTrace }),
    onAccountChanged: () => {
      const live = getRuntime?.()
      if (live && host.runtimeForSession(sessionId) === live) host.accountChanged?.()
    },
    onHostSettlementChanged: () => host.controlsChanged?.(sessionId),
    onPeerDisconnected: () => {
      host.controlsChanged?.(sessionId)
    },
    ...sessionCompatibilityOptions(runtime, profile),
    ...(host.mcpKey === undefined
      ? {}
      : {
          mcpKey: (capabilities?: acp.AgentCapabilities) =>
            host.mcpKey!(sessionId, host.admittedToolSchemas(sessionId), capabilities),
        }),
    ...(host.createMcpLease === undefined
      ? {}
      : {
          createMcpLease: (capabilities: acp.AgentCapabilities | undefined) =>
            host.createMcpLease!(sessionId, capabilities, runtime, host.admittedToolSchemas(sessionId)),
        }),
    ...(host.log === undefined
      ? {}
      : {
          onProcessWarn: (message: string): void => {
            host.log?.(message, {
              dshSessionId: sessionId,
              acpProvider: provider,
              operation: 'session-process',
              result: 'warning',
            })
          },
          onCapabilityDegraded: (message: string): void => {
            host.onCapabilityDegraded(message)
          },
        }),
    config: profile,
    subprocess: processSeam,
    ...(host.hostRoot !== undefined &&
    sidecar !== undefined &&
    isAgyPreToolUseCandidate([profile.command, ...profile.args])
      ? agyPreToolPolicy(host.hostRoot, sessionId as never, (data) =>
          sidecar.append(sessionId as never, { kind: 'permission', data }),
        )
      : {}),
    cwd,
    prepareLaunch: (config, launchCwd, preToolUse) => {
      const current = host.readConfig()
      const selected =
        openCodeProjectToolSelection(host.profileId, current, host.subprocess, launchCwd).length > 0 &&
        (!host.hostRoot || hasLocalToolHost(host.hostRoot, sessionId)) &&
        current !== undefined &&
        host.launchIdentity(current) === host.launchIdentity(profile)
      return prepareAgentLaunch(
        runtime,
        config as AcpStubAgentConfig,
        preToolUse === undefined
          ? undefined
          : {
              cwd: launchCwd,
              onPreToolUse: preToolUse,
              resolveExecutable: (command, env) => processSeam.resolveExecutable(command, env),
            },
        {
          ...(selected && { projectDirectory: launchCwd }),
          subprocess: processSeam,
          signal: host.settlementCloseSignal,
        },
      )
    },
    createFileSystemHandlers: () =>
      createAcpFileSystemHandlers({
        profileId: host.profileId,
        ...(appendFileAudit === undefined ? {} : { audit: appendFileAudit }),
      }),
    createTerminalHandlers: ({ cwd: launchCwd, env }) =>
      createAcpTerminalHandlers({
        subprocess: processSeam,
        profileId: host.profileId,
        dshSessionId: sessionId,
        cwd: launchCwd,
        env,
        ...(host.terminalJobs === undefined ? {} : { startJob: host.terminalJobs(sessionId) }),
        audit: appendTerminalAudit,
        onExit: (event) => terminalOutcomes.observe(event),
      }),
    ...profilePermissionHandlers(sessionId, runtime, {
      questions: () => host.resolveQuestions?.(sessionId),
      sessionModeId: () => host.sessionModeId(sessionId, getRuntime?.()),
      sidecar,
      log: host.log,
    }),
    onNativeCommandsChanged: () => {
      const live = getRuntime?.()
      if (live && host.runtimeForSession(sessionId) === live) {
        host.controlsChanged?.(sessionId)
        void host.persistRuntimeSnapshot(sessionId, live)
      }
    },
    onSessionUpdate: (notification): void => {
      const live = getRuntime?.()
      if (!live || host.runtimeForSession(sessionId) !== live || !live.acpSessionId) return
      const kind = notification.update.sessionUpdate
      if ((kind === 'notice' || isSessionEvent(kind)) && host.ownsEvents?.(sessionId, live) === false) return
      // While a prompt is active the ordered response reducer owns all journal writes.
      if (enableSessionEvents && !live.isBusy && isSessionEvent(kind)) {
        const anchor = host.sessionOf(sessionId)?.planReplayAnchor?.(host.profileId, live.acpSessionId)
        const row = sessionEvents(live, live.acpSessionId).observe(
          host.profileId,
          sessionId,
          notification,
          anchor ?? 'idle',
        )
        if (row) void host.sidecar?.applySessionActivity?.(row, !anchor).catch(() => {})
        return
      }
      if (live.acpSessionId !== notification.sessionId) return
      if (
        enableSessionEvents &&
        notification.update.sessionUpdate === 'notice' &&
        showNotice(live, live.acpSessionId, notification.update)
      )
        host.controlsChanged?.(sessionId)
      if (kind === 'config_option_update' || kind === 'current_mode_update' || kind === 'usage_update')
        void host.persistRuntimeSnapshot(sessionId, live)
      recordCodeBuddyReview?.(live.agentInfo?.name, notification)
    },
  }
}

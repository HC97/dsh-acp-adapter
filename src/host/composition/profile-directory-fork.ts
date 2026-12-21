/** Directory handoff, fork-cut verification, and stop-reason translation helpers for ACP profiles. */

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type FinishReason } from '@deepseek-ai/dsh-llm'
import { acpDirectoryForkMessage } from '../../contract/fork-messages.ts'
import { acpModelConfigOption } from '../../contract/model-selection.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import { acpLaunchFingerprintsCompatible } from '../../domain/session/launch-fingerprint.ts'
import {
  acpCanonicalHash16,
  type AcpBindingData,
  type AcpRecoveryState,
  type AcpSidecar,
} from '../../persistence/sidecar.ts'
import { supportsFork } from '../../protocol/v1/connection.ts'
import { AcpForkPreDispatchError } from '../../runtime/session/session-runtime.ts'
import { hostLocale } from './host-locale.ts'
import { forkReplayMatchesBinding } from './native-fork.ts'
import type { AcpProfileRuntime } from './profile-adapter.ts'
import { directoryForkSettlementKey, type AcpLocalSettlementSink } from './profile-binding-settlement.ts'
import type { ProfileRecovery } from './profile-recovery.ts'

/** Prove the seed ends at a committed binding boundary, with an explicit position for older history. */
export function isExactForkCut(
  session: SessionLike | undefined,
  parentSessionId: string,
  parentBinding: AcpBindingData,
): boolean {
  if (session === undefined || session.facts.inheritedRemaining !== 0) return false
  return forkReplayMatchesBinding(session.facts.forkReplay, parentSessionId, parentBinding)
}

export function finishReason(stopReason: string, locale?: string): FinishReason {
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  const isChinese = locale !== undefined && /^zh(?:[-_]|$)/i.test(locale)
  if (stopReason === 'refusal')
    return {
      kind: 'error',
      failure: {
        code: 'ACP_REFUSAL',
        message: isChinese
          ? 'ACP 智能体拒绝了此请求。继续对话时，它会跳过本轮内容。'
          : 'The ACP agent declined this request. When you continue, it will skip this turn.',
      },
    }
  if (stopReason === 'max_turn_requests')
    return {
      kind: 'error',
      failure: {
        code: 'ACP_MAX_TURN_REQUESTS',
        message: isChinese ? 'ACP 智能体已达到本轮请求次数上限。' : 'The ACP agent reached its turn request limit.',
      },
    }
  if (stopReason === 'cancelled')
    return { kind: 'aborted', failure: { code: 'ACP_ABORTED', message: 'ACP prompt was cancelled' } }
  return { kind: 'stop' }
}

export function directoryForkUnavailableMessage(
  hostRoot: Context | undefined,
  action: 'keepDirectory' | 'restoreDirectory',
  capabilities?: acp.AgentCapabilities,
): string {
  return acpDirectoryForkMessage(
    hostLocale(hostRoot),
    action,
    capabilities !== undefined && !supportsFork(capabilities),
  )
}

export interface DirectoryForkReadHost {
  readonly profileId: string
  readonly sidecar: AcpSidecar | undefined
  recoveryStateFallback(sessionId: string): AcpRecoveryState | undefined
  sessionOf(sessionId: string): SessionLike | undefined
  readConfig(): AcpStubAgentConfig | undefined
  canonicalCwd(cwd: string | undefined): string
  launchFingerprint(profile: AcpStubAgentConfig): AcpBindingData['launchFingerprint']
}

/** Returning to the saved directory needs no fork. Reconnect still verifies the remote session. */
export async function canReturnToBoundDirectory(
  host: DirectoryForkReadHost,
  sessionId: string,
  owner: object,
  target: string,
): Promise<boolean> {
  if (!host.sidecar || host.recoveryStateFallback(sessionId)) return false
  const recovery = await host.sidecar.readRecoveryState(sessionId as never)
  if (recovery?.kind !== 'reconciliation-required' || recovery.cause !== 'cwd-changed') return false
  const lookup = await host.sidecar.readLatestBinding(sessionId as never)
  const session = host.sessionOf(sessionId)
  const profile = host.readConfig()
  if (lookup?.status !== 'ok' || !session || (session.identity ?? session) !== owner || !profile) return false
  const binding = lookup.binding
  return (
    !host.recoveryStateFallback(sessionId) &&
    binding.profileId === host.profileId &&
    binding.provider === `acp-${host.profileId}` &&
    recovery.dshSessionId === sessionId &&
    recovery.provider === binding.provider &&
    recovery.acpSessionId === binding.agentSessionId &&
    recovery.generation === binding.generation &&
    binding.canonicalCwd === host.canonicalCwd(target) &&
    acpLaunchFingerprintsCompatible(binding.launchFingerprint, host.launchFingerprint(profile))
  )
}

/** Display-only: a settled Stop handoff needs Continue, not recovery clicks. */
export async function isAutomaticDirectoryHandoff(
  host: DirectoryForkReadHost,
  sessionId: string,
  state: AcpRecoveryState,
): Promise<boolean> {
  if (
    state.dshSessionId !== sessionId ||
    state.kind !== 'reconnect-required' ||
    state.cause !== 'cwd-handoff-pending' ||
    state.targetCwd === undefined ||
    host.sidecar === undefined ||
    host.recoveryStateFallback(sessionId) !== undefined
  )
    return false
  try {
    const lookup = await host.sidecar.readLatestBinding(sessionId as never)
    const profile = host.readConfig()
    const session = host.sessionOf(sessionId)
    if (lookup?.status !== 'ok' || profile === undefined || session?.workingDirectory === undefined) return false
    const binding = lookup.binding
    return (
      binding.profileId === host.profileId &&
      binding.provider === `acp-${host.profileId}` &&
      state.provider === binding.provider &&
      state.acpSessionId === binding.agentSessionId &&
      state.generation === binding.generation &&
      state.targetCwd === host.canonicalCwd(session.workingDirectory) &&
      acpLaunchFingerprintsCompatible(binding.launchFingerprint, host.launchFingerprint(profile)) &&
      host.recoveryStateFallback(sessionId) === undefined
    )
  } catch {
    // Failed proof retains the real recovery view; it never authorizes a fork.
    return false
  }
}

export interface DirectoryForkHost {
  readonly hostRoot: Context | undefined
  readonly sidecar: AcpSidecar | undefined
  readonly recovery: Pick<ProfileRecovery, 'block'>
  canonicalCwd(cwd: string | undefined): string
  releaseRuntime(runtimeKey: string, runtime: AcpProfileRuntime): Promise<void>
  installRuntime(
    runtimeKey: string,
    sessionKey: string,
    profile: AcpStubAgentConfig,
    cwd: string,
    owner: object,
  ): AcpProfileRuntime
  bindRuntime(runtime: AcpProfileRuntime, binding: AcpBindingData): void
  settleDirectoryFork(
    sessionKey: string,
    settlementKey: string,
    commit: (sink: AcpLocalSettlementSink) => Promise<void>,
  ): Promise<void>
}

export interface ForkWorkingDirectoryParams {
  readonly sessionKey: string
  readonly session: SessionLike
  readonly binding: AcpBindingData
  readonly runtimeKey: string
  readonly runtime: AcpProfileRuntime
  readonly profile: AcpStubAgentConfig
  readonly cwd: string
  readonly signal: AbortSignal
}

/** A confirmed terminal precedes this operation; never fork an active prompt or start blank. */
export async function forkWorkingDirectory(
  host: DirectoryForkHost,
  params: ForkWorkingDirectoryParams,
): Promise<AcpBindingData> {
  const { sessionKey, session, binding, runtimeKey, runtime, profile, cwd, signal } = params
  if (runtime.fork === undefined || !supportsFork(runtime.agentCapabilities))
    await host.recovery.block(
      sessionKey,
      {
        kind: 'reconciliation-required',
        cause: 'cwd-changed',
        detail: directoryForkUnavailableMessage(host.hostRoot, 'restoreDirectory', runtime.liveAgentCapabilities),
      },
      binding,
    )
  if (runtime.hasPendingHostCalls?.() || runtime.hasUncommittedHostFeedback?.())
    throw LlmError.fromFailure({
      message: 'Host tool results must settle before changing the ACP directory',
      code: 'ACP_RECOVERY_REQUIRED',
    })
  // A Stop before RPC dispatch leaves a known, retryable handoff rather than
  // turning a completed native cwd change into an unknown remote outcome.
  await host.sidecar!.writeRecoveryState({
    dshSessionId: sessionKey,
    kind: 'reconnect-required',
    cause: 'cwd-handoff-pending',
    targetCwd: cwd,
    provider: binding.provider,
    acpSessionId: binding.agentSessionId,
    generation: binding.generation,
    updatedAt: Date.now(),
    detail: 'The directory change is saved. Its ACP context handoff will finish when you continue.',
  })
  signal.throwIfAborted()
  await host.releaseRuntime(runtimeKey, runtime)
  const next = host.installRuntime(runtimeKey, sessionKey, profile, cwd, session.identity ?? session)
  let forkDispatched = false
  let childId: string
  try {
    if (next.fork === undefined) throw new AcpForkPreDispatchError('ACP_FORK_UNSUPPORTED')
    await next.fork(
      binding.agentSessionId,
      signal,
      {
        agent: binding.agent,
        protocolVersion: binding.protocolVersion,
      },
      async () => {
        signal.throwIfAborted()
        if (host.canonicalCwd(session.workingDirectory) !== cwd)
          throw new Error('ACP directory changed again before fork')
        await host.sidecar!.writeRecoveryState({
          dshSessionId: sessionKey,
          kind: 'outcome-unknown',
          cause: 'fork-intent',
          detail: 'ACP directory handoff was dispatched; the new binding is not durable yet.',
          provider: binding.provider,
          acpSessionId: binding.agentSessionId,
          generation: binding.generation,
          updatedAt: Date.now(),
        })
        forkDispatched = true
      },
      () => {
        if (signal.aborted || host.canonicalCwd(session.workingDirectory) !== cwd)
          throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
      },
    )
    if (next.acpSessionId === undefined || next.acpSessionId === binding.agentSessionId)
      throw new Error('ACP fork did not return a new session identity')
    childId = next.acpSessionId
  } catch (error) {
    await host.releaseRuntime(runtimeKey, next)
    const outcomeUnknown = forkDispatched && !(error instanceof AcpForkPreDispatchError)
    return await host.recovery.block(
      sessionKey,
      {
        kind: outcomeUnknown ? 'outcome-unknown' : signal.aborted ? 'reconnect-required' : 'reconciliation-required',
        cause: outcomeUnknown ? 'fork-intent' : signal.aborted ? 'cwd-handoff-pending' : 'cwd-changed',
        ...(!outcomeUnknown && signal.aborted ? { targetCwd: cwd } : {}),
        detail:
          !signal.aborted && error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_UNSUPPORTED'
            ? acpDirectoryForkMessage(hostLocale(host.hostRoot), 'restoreDirectory', next.fork !== undefined)
            : `ACP directory handoff did not complete; no blank session was started. ${error instanceof Error ? error.message : String(error)}`,
      },
      binding,
    )
  }
  // A returned child identity is a confirmed remote outcome, even if Stop or
  // another directory change arrived while the response was in flight.
  const replacement: AcpBindingData = {
    ...binding,
    agentSessionId: childId,
    canonicalCwd: cwd,
    generation: binding.generation + 1,
    bindingEpoch: binding.bindingEpoch + 1,
    establishedAt: Date.now(),
    capabilityHash: acpCanonicalHash16(next.agentCapabilities ?? {}),
  }
  const childModel = acpModelConfigOption(next.configOptions)
  try {
    await host.settleDirectoryFork(
      sessionKey,
      directoryForkSettlementKey(binding.agentSessionId, binding.generation),
      (sink) =>
        sink.commitDirectoryFork(
          sessionKey,
          binding,
          replacement,
          childModel && { id: childModel.id, value: childModel.currentValue },
        ),
    )
  } catch (error) {
    throw LlmError.fromFailure(
      {
        code: 'ACP_LOCAL_SETTLEMENT_FAILED',
        message: 'The Agent fork completed. Saving its new session binding failed.',
      },
      { cause: error },
    )
  }
  host.bindRuntime(next, replacement)
  signal.throwIfAborted()
  if (host.canonicalCwd(session.workingDirectory) !== cwd)
    return await host.recovery.block(
      sessionKey,
      {
        kind: 'reconciliation-required',
        cause: 'cwd-changed',
        detail: 'The working directory changed again during the ACP fork.',
      },
      replacement,
    )
  return replacement
}

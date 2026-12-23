import type * as acp from '@agentclientprotocol/sdk'
import { devinPermissionIdentity } from '../../agents/devin.ts'
import {
  discardPermissionResponse,
  rejectPermissionOnce,
  permissionResponseCurrent,
  type AcpPermissionFeedback,
} from '../../domain/policy/permissions.ts'
import type { AcpMcpLease, WorktreeRefusal } from './mcp-lease.ts'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'

export interface PermissionHandlers {
  /** Host-owned approval bridge. The optional signal is the active prompt lifetime. */
  readonly onPermissionRequest?: (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal,
    onPolicyDenial?: (feedback: AcpPermissionFeedback) => void,
    verifiedToolName?: string,
  ) => Promise<acp.RequestPermissionResponse>
  readonly onPermissionCheck?: (
    check: AcpPermissionCheck,
    request: Pick<acp.RequestPermissionRequest, 'sessionId' | 'toolCall'>,
  ) => Promise<void>
}
export interface DelegationObserver {
  readonly onDelegationBlocked?: (reason: string) => void
}

/** ACP tool updates are top-level patches. Keep the detached fields that can
 * make a later id-only permission request understandable to the user. */
export function mergeToolCallSnapshot(
  previous: acp.ToolCallUpdate | undefined,
  patch: acp.ToolCallUpdate,
): acp.ToolCallUpdate {
  const next: acp.ToolCallUpdate = { ...(previous ?? {}), toolCallId: patch.toolCallId }
  if (patch.kind !== undefined) next.kind = patch.kind
  if (patch.status !== undefined) next.status = patch.status
  // ACP explicitly treats `name: null` as unchanged. A created tool call has
  // a required title, so retain that useful title across nullable updates too.
  if (patch.title !== undefined && patch.title !== null) next.title = patch.title
  if (patch.name !== undefined && patch.name !== null) next.name = patch.name
  if (patch.content !== undefined) next.content = patch.content
  if (patch.locations !== undefined) next.locations = patch.locations
  if (patch.rawInput !== undefined) next.rawInput = patch.rawInput
  if (patch.rawOutput !== undefined) next.rawOutput = patch.rawOutput
  if (patch._meta !== undefined) next._meta = patch._meta
  return structuredClone(next)
}

export interface PendingPermission {
  readonly call: acp.ToolCallUpdate
  readonly controller: AbortController
}

function finished(call: acp.ToolCallUpdate): boolean {
  return call.status === 'completed' || call.status === 'failed'
}

export async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal | undefined, onAbort: () => T): Promise<T> {
  if (signal === undefined) return await pending
  let listener: (() => void) | undefined
  const aborted = new Promise<T>((resolve) => {
    listener = () => resolve(onAbort())
    if (signal.aborted) listener()
    else signal.addEventListener('abort', listener, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    if (listener !== undefined) signal.removeEventListener('abort', listener)
  }
}

interface PromptPermissionScope {
  promptOptions: DelegationObserver | undefined
  signal: AbortSignal | undefined
  snapshots: Map<string, acp.ToolCallUpdate> | undefined
  reviewedOperations: WeakMap<acp.ToolCallUpdate, PendingPermission>
  handler: NonNullable<PermissionHandlers['onPermissionRequest']>
  onPermissionCheck: PermissionHandlers['onPermissionCheck']
  lease(): AcpMcpLease | undefined
  worktreeRefusal?(tool: string, call: acp.ToolCallUpdate): WorktreeRefusal | undefined
  agent(): acp.Implementation | null | undefined
  rememberFeedback(feedback: AcpPermissionFeedback): void
}

/** Resolve one request against its live prompt, including revocation after an asynchronous human or AI answer. */
export async function resolvePromptPermission(
  params: acp.RequestPermissionRequest,
  scope: PromptPermissionScope,
): Promise<acp.RequestPermissionResponse> {
  const { snapshots, reviewedOperations } = scope
  const id = params.toolCall.toolCallId
  if (!snapshots) return { outcome: { outcome: 'cancelled' } }
  const previous = snapshots.get(id) ?? { toolCallId: id }
  // The lifetime of the requested operation applies equally to human, policy
  // and AI answers. A subsequent request for the same call replaces this one.
  reviewedOperations.get(previous)?.controller.abort()
  if (finished(previous) || finished(params.toolCall)) return { outcome: { outcome: 'cancelled' } }
  const call = mergeToolCallSnapshot(previous, params.toolCall)
  const controller = new AbortController()
  snapshots.set(id, previous)
  reviewedOperations.set(previous, { call, controller })
  const signal = scope.signal ? AbortSignal.any([scope.signal, controller.signal]) : controller.signal
  try {
    return await decidePermission(params, scope, call, signal)
  } finally {
    const latest = snapshots.get(id)
    if (latest && reviewedOperations.get(latest)?.call === call) reviewedOperations.delete(latest)
  }
}

async function decidePermission(
  params: acp.RequestPermissionRequest,
  scope: PromptPermissionScope,
  toolCall: acp.ToolCallUpdate,
  signal: AbortSignal,
): Promise<acp.RequestPermissionResponse> {
  const { snapshots, promptOptions, handler } = scope
  const cancelled = (): acp.RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } })
  const hasDirectInput = params.toolCall.rawInput !== undefined
  const request = { ...params, toolCall }
  const lease = scope.lease()
  const currentPeerIdentity = () => {
    const previous = snapshots?.get(params.toolCall.toolCallId)
    return devinPermissionIdentity(scope.agent(), previous, params.toolCall)
  }
  const inspectPromise = Promise.resolve(lease?.inspectPermission?.(request, currentPeerIdentity()))
  const targetSignal = lease?.permissionSignal?.(request)
  const inspectionSignal = targetSignal ? AbortSignal.any([signal, targetSignal]) : signal
  const inspected = await raceAbort(inspectPromise, inspectionSignal, () => undefined)
  if (inspectionSignal.aborted) return cancelled()
  const verifiedToolName =
    inspected?.reason === 'approval-required' && targetSignal !== undefined ? inspected.verifiedToolName : undefined
  // A prior streaming snapshot or a normalized presentation can be incomplete.
  // Only the current permission request can establish a syntax failure.
  const patchDenial =
    verifiedToolName === 'apply_patch' && hasDirectInput ? lease?.invalidPatchFeedback?.(request.toolCall) : undefined
  const worktreeDenial =
    verifiedToolName !== undefined && lease === scope.lease()
      ? scope.worktreeRefusal?.(verifiedToolName, request.toolCall)
      : undefined
  const reason = patchDenial ? 'invalid-patch' : worktreeDenial ? 'worktree-unsupported' : undefined
  if (scope.onPermissionCheck !== undefined) {
    // Audit stores only the bounded decision facts, never capability names or addresses.
    try {
      await scope.onPermissionCheck(
        reason ? { ...inspected, reason } : (inspected ?? { reason: 'bridge-unavailable' }),
        request,
      )
    } catch {
      return cancelled()
    }
  }
  // A matching DSH title alone does not establish identity, but it
  // is ambiguous ownership and must retain the bridge's revocation fence.
  const ownedByBridge = inspected?.reason !== 'identity-unmatched' || inspected.titleMatchesCurrentTool === true
  const decisionRevoked = () =>
    (targetSignal !== undefined || inspected?.reason === 'approval-required') &&
    lease?.validatePermissionDecision?.(request, currentPeerIdentity()) === false
  if (
    inspectionSignal.aborted ||
    inspected?.reason === 'inactive-connection' ||
    inspected?.reason === 'inactive-prompt' ||
    (ownedByBridge && (lease !== scope.lease() || lease?.signal.aborted)) ||
    decisionRevoked()
  )
    return cancelled()
  // Reuse the checked identity and revocation decision recorded in the audit.
  if (inspected?.reason === 'invalid-tool-name') return inspected.response ?? cancelled()
  const refusal = patchDenial ?? worktreeDenial
  if (refusal) {
    if (!refusal.isCurrentOwner()) return cancelled()
    scope.rememberFeedback(refusal)
    worktreeDenial?.notify()
    return rejectPermissionOnce(request)
  }
  // Resolve bridge decisions against the original wire identity first; normalize
  // only the request shown by the native approval surface.
  // Native Agent permissions outlive an unrelated MCP bridge. A permission
  // for this bridge instead remains revocable while the user is answering;
  // a late answer cannot authorize a retired capability.
  const approvalSignal =
    ownedByBridge && lease !== undefined ? AbortSignal.any([inspectionSignal, lease.signal]) : inspectionSignal
  let denial: AcpPermissionFeedback | undefined
  const pending = handler(
    { ...request, toolCall: lease?.presentTool?.(request.toolCall) ?? request.toolCall },
    approvalSignal,
    (feedback) => {
      denial = feedback
    },
    verifiedToolName,
  )
  // Recheck after the race, even when the answer resolved in the same microtask as cancellation.
  const response = await raceAbort(pending, approvalSignal, cancelled)
  if (
    approvalSignal.aborted ||
    (ownedByBridge && lease !== scope.lease()) ||
    decisionRevoked() ||
    !permissionResponseCurrent(response)
  ) {
    // A selected answer that arrives after this point must also carry its withdrawal.
    if (response.outcome.outcome === 'cancelled') void pending.then(discardPermissionResponse).catch(() => {})
    return discardPermissionResponse(response)
  }
  if (
    denial !== undefined &&
    denial.isCurrentOwner() &&
    (denial.selectedOptionId === undefined ||
      (response.outcome.outcome === 'selected' && response.outcome.optionId === denial.selectedOptionId))
  ) {
    scope.rememberFeedback(denial)
    if (denial.unattended) promptOptions?.onDelegationBlocked?.(denial.text)
  }
  return response
}

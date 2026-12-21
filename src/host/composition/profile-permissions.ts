import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpSessionRuntime } from '../../runtime/session/session-runtime.ts'
import type { effectiveRuntimeOf } from '../../contract/agent-config.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import type * as acp from '@agentclientprotocol/sdk'
import {
  createAcpNativePermissionHandler,
  NO_EXTERNAL_POLICY,
  type AcpNativeApprovalService,
  type AcpNativePermissionBridgeDeps,
  type AcpPermissionAuditChannel,
} from '../../domain/policy/permissions.ts'
import { createPermissionCheckAudit } from '../../domain/policy/events.ts'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import { randomUUID } from 'node:crypto'
import { codexElicitationPolicyAvailable } from '../../agents/codex.ts'
import { readExternalPolicyDecision } from '../../contract/permission-policy.ts'
import {
  createAcpNativeElicitationHandler,
  type AcpNativeQuestionUnavailable,
  type AcpNativeUserQuestionService,
} from '../../domain/policy/elicitation.ts'
import { isClaudeQuestion, isOpenCodeQuestion } from '../../agents/compatibility.ts'

/** Host-owned DSH user-question seam resolved for the current DSH session. */
export interface AcpNativeQuestionBinding {
  readonly isUnattended?: () => boolean
  readonly observeNativeBlocks?: (receive: (reason: string) => void) => () => void
  readonly reportBlockedToLead?: (text: string, signal: AbortSignal) => Promise<void>
  readonly userQuestions?: AcpNativeUserQuestionService
  readonly permissionQuestions?: import('../../domain/policy/elicitation.ts').AcpPermissionQuestionService
  readonly approval?: AcpNativeApprovalService
  readonly getAgent: () => unknown
  readonly locale?: string
  readonly onUnavailable?: (issue: AcpNativeQuestionUnavailable) => void | Promise<void>
}

interface PermissionHost {
  questions(): AcpNativeQuestionBinding | undefined
  sessionModeId?(): string | undefined
  sidecar: AcpSidecar | undefined
  log: ((message: string, fields?: AcpLogFields) => void) | undefined
}

type RuntimeOptions = ConstructorParameters<typeof AcpSessionRuntime>[0]

/** Bind permissions and native questions to the current owner at request time. */
export function profilePermissionHandlers(
  sessionId: string,
  runtime: ReturnType<typeof effectiveRuntimeOf>,
  host: PermissionHost,
): Pick<
  RuntimeOptions,
  'onPermissionRequest' | 'onPermissionCheck' | 'unattendedQuestionReason' | 'onElicitationRequest'
> {
  const handlePermission = async (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal,
    policy?: Pick<AcpNativePermissionBridgeDeps, 'onPolicyDenial' | 'syntheticApproval' | 'verifiedToolName'>,
  ): Promise<acp.RequestPermissionResponse> => {
    const binding = host.questions()
    if (binding === undefined) return { outcome: { outcome: 'cancelled' } }
    const audit: AcpPermissionAuditChannel | undefined =
      host.sidecar === undefined
        ? undefined
        : {
            append: async (record) => {
              await host.sidecar!.append(SessionId(sessionId), record)
            },
          }
    const activeModeId = host.sessionModeId?.()
    return createAcpNativePermissionHandler({
      ...policy,
      ...(activeModeId === undefined ? {} : { sessionModeId: activeModeId }),
      ...(binding.isUnattended && { isUnattended: binding.isUnattended }),
      ...(binding.userQuestions === undefined ? {} : { userQuestions: binding.userQuestions }),
      ...(binding.permissionQuestions === undefined ? {} : { permissionQuestions: binding.permissionQuestions }),
      ...(binding.approval === undefined ? {} : { approval: binding.approval }),
      ...(runtime === undefined ? {} : { permissionProfile: runtime }),
      ...(runtime === 'antigravity' ? { nativeQuestionProfile: 'antigravity' as const } : {}),
      getAgent: binding.getAgent,
      ...(binding.locale === undefined ? {} : { locale: binding.locale }),
      ...(audit === undefined ? {} : { audit }),
      log: (message) => host.log?.(message, { operation: 'permission' }),
      ...(binding.onUnavailable === undefined ? {} : { onUnavailable: binding.onUnavailable }),
    })(params, signal)
  }
  return {
    onPermissionRequest: (params, signal, onPolicyDenial, verifiedToolName) =>
      handlePermission(params, signal, {
        ...(onPolicyDenial && { onPolicyDenial }),
        ...(verifiedToolName !== undefined && { verifiedToolName }),
      }),
    onPermissionCheck: async (check, request) => {
      await host.sidecar?.append(SessionId(sessionId), {
        kind: 'permission',
        time: Date.now(),
        data: createPermissionCheckAudit(check, request.sessionId, request.toolCall.toolCallId),
      })
    },
    unattendedQuestionReason: (hostToolName) => {
      const binding = host.questions()
      if (!binding?.isUnattended?.()) return undefined
      const copy = permissionCopy(binding.locale)
      return hostToolName === undefined ? copy.unattendedQuestion : copy.unattendedPermission(hostToolName)
    },
    onElicitationRequest: async (params, signal, hostToolName, hostToolCall, agentTool, humanQuestionAllowed) => {
      const nativeSessionId = (params as { sessionId?: unknown }).sessionId
      const binding = host.questions()
      if (binding?.userQuestions === undefined) return { action: 'cancel' }
      const activeModeId = host.sessionModeId?.()
      return await createAcpNativeElicitationHandler({
        ...(activeModeId === undefined ? {} : { sessionModeId: activeModeId }),
        ...(humanQuestionAllowed && { humanQuestionAllowed }),
        ...(isOpenCodeQuestion(agentTool?.agentName, params, agentTool?.toolCall) && { pairedQuestion: 'opencode' }),
        ...(isClaudeQuestion(agentTool?.agentName, params, agentTool?.toolCall) && { pairedQuestion: 'claude' }),
        userQuestions: binding.userQuestions,
        ...(binding.permissionQuestions === undefined ? {} : { permissionQuestions: binding.permissionQuestions }),
        getAgent: binding.getAgent,
        ...(binding.onUnavailable === undefined ? {} : { onUnavailable: binding.onUnavailable }),
        ...(binding.locale === undefined ? {} : { locale: binding.locale }),
        ...(hostToolName === undefined ? {} : { hostToolName }),
        ...(hostToolName === undefined || hostToolCall === undefined || binding.approval === undefined
          ? {}
          : {
              ...(runtime === 'codex' &&
                typeof nativeSessionId === 'string' &&
                binding.approval.evaluateElicitation &&
                codexElicitationPolicyAvailable(agentTool?.agentName, params, hostToolCall) && {
                  evaluateOnce: async (agent: unknown) => {
                    const requestId = `dsh-acp-elicitation-${randomUUID()}`
                    const result = await binding.approval!.evaluateElicitation!({
                      requestId,
                      profile: 'codex',
                      agent,
                      params,
                      toolCall: hostToolCall,
                      dshTool: { name: hostToolName },
                      ...(signal && { signal }),
                    })
                    if (result === NO_EXTERNAL_POLICY) return 'not-applicable' as const
                    const { decision } = readExternalPolicyDecision(result)
                    await host.sidecar?.append(SessionId(sessionId), {
                      kind: 'permission',
                      data: {
                        phase: 'elicitation-policy',
                        requestId,
                        agentSessionId: nativeSessionId,
                        toolCallId: hostToolCall.toolCallId,
                        toolName: hostToolName,
                        decision,
                      },
                    })
                    return decision
                  },
                }),
              approveDelegatedOnce: async (approvalSignal?: AbortSignal): Promise<boolean> => {
                const scope = params as { sessionId?: unknown }
                if (typeof scope.sessionId !== 'string') return false
                const raw = hostToolCall.rawInput as { arguments?: unknown } | undefined
                const response = await handlePermission(
                  {
                    sessionId: scope.sessionId,
                    toolCall: {
                      ...hostToolCall,
                      name: hostToolName,
                      title: hostToolName,
                      ...(hostToolName === 'bash' ? { kind: 'execute' as const } : {}),
                      rawInput: raw?.arguments ?? hostToolCall.rawInput,
                    },
                    options: [
                      { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
                      { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
                    ],
                  },
                  approvalSignal,
                  { syntheticApproval: true },
                )
                return response.outcome.outcome === 'selected' && response.outcome.optionId === 'once'
              },
            }),
      })(params, signal)
    },
  }
}

/** Native ACP permission decision engine and audit state machine. */
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import type * as acp from '@agentclientprotocol/sdk'
import {
  readExternalPolicyDecision,
  type AcpElicitationPolicyRequest,
  type AcpExternalPolicyDecision,
  type AcpExternalPolicyExplanation,
  type AcpExternalPolicyRequest,
} from '../../contract/permission-policy.ts'
import { devinChangesPermissionMode } from '../../contract/devin-review.ts'
import { resolveVerifiedHostToolAutoApproval } from '../../contract/supplements.ts'
import { isAntigravityInteractionCall } from '../../agents/antigravity.ts'
import { automaticOnceOption, reviewPermissionRisk, type PermissionRiskReviewer } from './permission-review.ts'
import type {
  AcpNativeQuestionUnavailable,
  AcpNativeUserQuestionService,
  AcpPermissionQuestionService,
} from './elicitation.ts'
import { permissionCopy, type PermissionCopy } from './permission-copy.ts'
import {
  ACP_PERMISSION_AUDIT_KIND,
  createPermissionAskedAudit,
  createPermissionDecidedAudit,
  type AcpPermissionAuditData,
  type AcpPermissionDecidedAuditData,
  type AcpPermissionPresentation,
} from './events.ts'
import {
  binaryApprovalOptions,
  buildBinaryApprovalPresentation,
  buildPermissionQuestionPayload,
  commandArgumentsOf,
  commandOf,
  getDshTeamPermissionPresentation,
  recordValue,
  safeText,
  withDshTeamPermissionPresentation,
  type AcpNativeQuestionProfile,
} from './permission-presentation.ts'

export type { AcpApprovalOutcome } from './events.ts'
export { commandArgumentsOf, commandOf, withDshTeamPermissionPresentation }
export type { AcpNativeQuestionProfile }

const ACP_PERMISSION_OPTIONS_MAX = 128
const ACP_PERMISSION_ID_MAX_BYTES = 512

export interface AcpPermissionAuditRecord {
  readonly kind: typeof ACP_PERMISSION_AUDIT_KIND
  readonly time: number
  readonly data: Exclude<AcpPermissionAuditData, { phase: 'bridge' | 'pre-tool' | 'codebuddy-review' }>
}
export interface AcpPermissionAuditChannel {
  append(record: AcpPermissionAuditRecord): Promise<void>
}
/** The Host boundary validates the live Agent before entering the public policy service. */
export interface AcpExternalPermissionPolicyRequest extends Omit<AcpExternalPolicyRequest, 'agent'> {
  readonly agent: unknown
}
/** Private absence of an answerer; a public policy returning null is malformed. */
export const NO_EXTERNAL_POLICY = Symbol('no-external-approval-policy')
export interface AcpNativeApprovalService {
  evaluateElicitation?(
    request: Omit<AcpElicitationPolicyRequest, 'agent'> & { readonly agent: unknown },
  ): Promise<AcpExternalPolicyDecision | typeof NO_EXTERNAL_POLICY>
  evaluateExternal?(
    request: AcpExternalPermissionPolicyRequest,
  ): Promise<AcpExternalPolicyDecision | typeof NO_EXTERNAL_POLICY>
  evaluateBinary?(
    request: AcpExternalPermissionPolicyRequest,
  ): Promise<AcpExternalPolicyDecision | typeof NO_EXTERNAL_POLICY>
  request(req: {
    /** Local identity of this ACP request, distinct from the Agent's reusable tool call id. */
    readonly requestId?: string
    readonly agent: unknown
    readonly toolName: string
    readonly callId?: unknown
    readonly reason?: string
    readonly displayReason?: { readonly en: string; readonly zh: string; readonly [locale: string]: string }
    readonly signal?: AbortSignal
    /** Tool input at the approval boundary, after runtime normalization; absent when not supplied here. */
    readonly toolArgs?: unknown
    /** Recognized string command from execute input at this boundary; absent for other or unrecognized inputs. */
    readonly commandLine?: string
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}
/** Ephemeral context for an independently admitted prompt on the same ACP connection. */
export interface AcpPermissionFeedback {
  readonly text: string
  readonly unattended?: true
  readonly isCurrentOwner: () => boolean
  /** An AI refusal must survive all delivery guards before its explanation becomes prompt context. */
  readonly selectedOptionId?: string
}
export interface AcpNativePermissionBridgeDeps {
  readonly isUnattended?: () => boolean
  readonly verifiedToolName?: string
  /** Current external Agent permission/mode wire identifier (e.g. `auto`, `agent`, `default`, `plan`). */
  readonly sessionModeId?: string
  readonly onPolicyDenial?: (feedback: AcpPermissionFeedback) => void
  /** Local elicitation can also use the approval card, but its synthetic choices are not an ACP request. */
  readonly syntheticApproval?: boolean
  readonly userQuestions?: AcpNativeUserQuestionService
  /** External permission-only presentation; ordinary interaction calls keep their native owner. */
  readonly permissionQuestions?: AcpPermissionQuestionService
  readonly approval?: AcpNativeApprovalService
  readonly nativeQuestionProfile?: AcpNativeQuestionProfile
  /** Resolved by the adapter runtime, never from Agent-supplied metadata. */
  readonly permissionProfile?: string | undefined
  readonly riskReviewer?: PermissionRiskReviewer
  /** The Host user explicitly chose to answer this class of DSH tool requests. */
  readonly humanReviewOnly?: true | 'review-unavailable' | 'review-model-unavailable'
  readonly getAgent: () => unknown
  /** Applies until the answer returns. Historical refusal feedback follows the Session owner. */
  readonly requestCurrent?: () => boolean
  readonly locale?: string
  readonly log?: (message: string) => void
  readonly onUnavailable?: (issue: AcpNativeQuestionUnavailable) => void | Promise<void>
  readonly audit?: AcpPermissionAuditChannel
  readonly now?: () => number
}

// Kept on the local response only. The ACP SDK serializes just the protocol fields.
const withdrawSelection = Symbol('withdraw-selected-permission')
const validateMachineSelection = Symbol('validate-machine-selection')
type PendingPermissionResponse = acp.RequestPermissionResponse & {
  [withdrawSelection]?: () => Promise<unknown>
  [validateMachineSelection]?: () => boolean
}

/** A machine selection depends on the review evidence remaining valid until the wire reply. */
export function permissionResponseCurrent(response: PendingPermissionResponse): boolean {
  return response[validateMachineSelection]?.() !== false
}

export function validatePermissionResponse(response: PendingPermissionResponse) {
  return permissionResponseCurrent(response) ? response : discardPermissionResponse(response)
}

export async function discardPermissionResponse(
  response: PendingPermissionResponse,
): Promise<acp.RequestPermissionResponse> {
  await response[withdrawSelection]?.()
  return cancelled()
}

function cancelled(): acp.RequestPermissionResponse {
  return { outcome: { outcome: 'cancelled' } }
}

function assertBounds(toolCallId: string, options: readonly acp.PermissionOption[]): void {
  if (Buffer.byteLength(toolCallId, 'utf8') > ACP_PERMISSION_ID_MAX_BYTES)
    throw new Error('toolCallId exceeds ACP permission identity limit')
  if (options.length > ACP_PERMISSION_OPTIONS_MAX) throw new Error('ACP permission option count exceeds limit')
  const ids = new Set<string>()
  for (const option of options) {
    if (option.optionId.length === 0 || ids.has(option.optionId))
      throw new Error('ACP permission optionId is empty or duplicated')
    if (Buffer.byteLength(option.optionId, 'utf8') > ACP_PERMISSION_ID_MAX_BYTES)
      throw new Error('optionId exceeds ACP permission identity limit')
    ids.add(option.optionId)
  }
}

/** Reject this request only when its wire options unambiguously identify a one-time denial. */
export function rejectPermissionOnce(request: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
  try {
    assertBounds(request.toolCall.toolCallId, request.options)
  } catch {
    return cancelled()
  }
  const rejects = request.options.filter((option) => option.kind === 'reject_once')
  return rejects.length === 1 ? { outcome: { outcome: 'selected', optionId: rejects[0]!.optionId } } : cancelled()
}

function requestId(): string {
  return `dsh-acp-permission-${randomUUID()}`
}

export function createAcpNativePermissionHandler(
  deps: AcpNativePermissionBridgeDeps,
): (params: acp.RequestPermissionRequest, signal?: AbortSignal) => Promise<acp.RequestPermissionResponse> {
  const copy = permissionCopy(deps.locale)
  return async (params, signal) => {
    const id = requestId()
    const nativeInteractionCall =
      deps.nativeQuestionProfile === 'antigravity' && isAntigravityInteractionCall(params.toolCall)
    let evaluate: AcpNativeApprovalService['evaluateExternal']
    const realDevin = deps.permissionProfile === 'devin' && !deps.syntheticApproval
    const reviewable = realDevin || (!deps.syntheticApproval && deps.permissionProfile === undefined)
    const reviewer =
      reviewable && !deps.humanReviewOnly && deps.riskReviewer?.actor === (realDevin ? 'devin' : 'opencode')
        ? deps.riskReviewer
        : undefined
    let humanCard = reviewable && (reviewer !== undefined || deps.humanReviewOnly !== undefined)
    let reviewCall = params.toolCall
    let agent: unknown
    try {
      assertBounds(params.toolCall.toolCallId, params.options)
      // The native binary approval waterfall can be answered automatically. A change
      // of Devin's future permission mode needs the original labeled question.
      if (
        realDevin &&
        params.options.some((option) => option.kind === 'allow_once' && devinChangesPermissionMode(option.optionId))
      )
        humanCard = true
      if (!nativeInteractionCall && !deps.syntheticApproval && (!realDevin || deps.verifiedToolName !== undefined)) {
        evaluate =
          binaryApprovalOptions(params.options) === undefined
            ? deps.approval?.evaluateExternal
            : deps.approval?.evaluateBinary
      }
      agent = deps.getAgent()
      if (evaluate !== undefined || humanCard) {
        // Keep the policy facts, audit and eventual option mapping on the same
        // snapshot, including while the first durable append is pending.
        const team = getDshTeamPermissionPresentation(params.toolCall)
        params = structuredClone(params)
        reviewCall = reviewer?.toolCall === undefined ? params.toolCall : structuredClone(reviewer.toolCall)
        if (team !== undefined) params.toolCall = withDshTeamPermissionPresentation(params.toolCall, team)
      }
    } catch {
      deps.log?.('dsh-acp native permission rejected by bounds')
      return cancelled()
    }
    const append = async (data: AcpPermissionAuditRecord['data']): Promise<boolean> => {
      if (deps.audit === undefined) return true
      try {
        await deps.audit.append({ kind: ACP_PERMISSION_AUDIT_KIND, time: deps.now?.() ?? Date.now(), data })
        return true
      } catch {
        try {
          deps.log?.(
            data.phase === 'decision-withdrawn'
              ? 'dsh-acp: failed to persist a confirmed permission withdrawal'
              : 'dsh-acp native permission audit write failed',
          )
        } catch {
          // The Host logger can retire with the original Agent. Cancellation must still reach ACP.
        }
        return false
      }
    }
    const current = () => !signal?.aborted && deps.getAgent() === agent && deps.requestCurrent?.() !== false
    const cancelForAuditFailure = async () => {
      if (current()) {
        try {
          await deps.onUnavailable?.({
            code: 'ACP_PERMISSION_AUDIT_UNAVAILABLE',
            message: copy.permissionAuditFailed,
          })
        } catch {
          deps.log?.('dsh-acp permission audit failure reporting unavailable')
        }
      }
      return cancelled()
    }
    if (
      !(await append(
        createPermissionAskedAudit({
          requestId: id,
          agentSessionId: params.sessionId,
          toolCall: params.toolCall,
          options: params.options,
        }),
      ))
    )
      return cancelForAuditFailure()
    let humanPolicyReason: ((text: PermissionCopy) => string) | undefined
    if (humanCard && deps.humanReviewOnly === 'review-unavailable') humanPolicyReason = (text) => text.reviewUnavailable
    if (humanCard && deps.humanReviewOnly === 'review-model-unavailable')
      humanPolicyReason = (text) => text.reviewFailures['model-unavailable']
    let denialReason: string | undefined
    let presentation: AcpPermissionPresentation | undefined
    const decide = async (
      init: {
        readonly outcome: 'selected' | 'cancelled'
        readonly optionId?: string
        readonly selectedOptionKind?: acp.PermissionOption['kind']
        readonly note?: string
      },
      decisionVia: NonNullable<AcpPermissionDecidedAuditData['decisionVia']> = 'native-question',
      writeFailure: 'cancel' | 'ask' = 'cancel',
    ): Promise<acp.RequestPermissionResponse> => {
      const ok = await append(
        createPermissionDecidedAudit({
          requestId: id,
          agentSessionId: params.sessionId,
          toolCallId: params.toolCall.toolCallId,
          ...init,
          decisionVia,
          ...(presentation === undefined ? {} : { presentation }),
        }),
      )
      if (!ok) return writeFailure === 'ask' ? cancelled() : cancelForAuditFailure()
      const response: PendingPermissionResponse =
        init.outcome === 'cancelled' ? cancelled() : { outcome: { outcome: 'selected', optionId: init.optionId! } }
      if (init.outcome === 'selected' && deps.audit) {
        let withdrawal: Promise<boolean> | undefined
        Object.defineProperty(response, withdrawSelection, {
          value: () =>
            (withdrawal ??= append({
              phase: 'decision-withdrawn',
              requestId: id,
              agentSessionId: params.sessionId,
              toolCallId: params.toolCall.toolCallId,
              outcome: 'cancelled',
            }).then((stored) => {
              // Other delivery guards share this attempt, and can retry a failed durable write.
              if (!stored) withdrawal = undefined
              return stored
            })),
        })
      }
      if (!current()) return discardPermissionResponse(response)
      if (denialReason !== undefined && decisionVia === 'external-policy') {
        const tool = safeText(params.toolCall.name ?? params.toolCall.title ?? params.toolCall.kind ?? copy.acpTool)
        deps.onPolicyDenial?.({
          text: copy.policyDenial(tool, safeText(params.toolCall.toolCallId), denialReason),
          isCurrentOwner: () => deps.getAgent() === agent,
        })
      }
      return response
    }
    if (signal !== undefined && signal.aborted) return decide({ outcome: 'cancelled', note: 'cancelled' })
    if (agent === undefined || !current()) return decide({ outcome: 'cancelled', note: 'agent-unavailable' })
    const binary = binaryApprovalOptions(params.options)
    const nativeInteractionQuestion =
      nativeInteractionCall &&
      params.options.length > 0 &&
      params.options.every((option) => option.kind === 'allow_once')

    let policyDeferredToHuman = false
    if (evaluate !== undefined) {
      let parsed: AcpExternalPolicyExplanation
      try {
        const policy = await evaluate.call(deps.approval, {
          agent,
          requestId: id,
          profile: deps.permissionProfile ?? 'generic',
          ...(deps.verifiedToolName !== undefined && { dshTool: { name: deps.verifiedToolName } }),
          params,
          ...(signal === undefined ? {} : { signal }),
        })
        // A registered rule can explicitly return not-applicable to end its chain in a human card.
        parsed = policy === NO_EXTERNAL_POLICY ? { decision: 'not-applicable' } : readExternalPolicyDecision(policy)
        policyDeferredToHuman = policy !== NO_EXTERNAL_POLICY && parsed.decision === 'not-applicable'
      } catch {
        parsed = { decision: 'failed' }
      }
      if (!current()) parsed = { decision: 'cancelled' }
      const outcome = parsed.decision
      const reason = parsed.reason && safeText(parsed.reason, 512)
      if (reason) {
        if (outcome === 'deny-once' || outcome === 'cancelled') denialReason = reason
        else if (outcome === 'not-applicable' || outcome === 'allow-once')
          humanPolicyReason = (text) => text.policyReason(reason)
      }
      if (outcome === 'failed') {
        try {
          await deps.onUnavailable?.({
            code: 'ACP_PERMISSION_POLICY_UNAVAILABLE',
            message: copy.permissionPolicyUnavailable,
          })
        } catch {
          deps.log?.('dsh-acp permission policy failure reporting unavailable')
        }
      }
      if (outcome === 'cancelled' || outcome === 'failed')
        return decide({ outcome: 'cancelled', note: `policy-${outcome}` }, 'external-policy')
      if (outcome === 'allow-once' || outcome === 'deny-once') {
        const kind = outcome === 'allow-once' ? 'allow_once' : 'reject_once'
        const option = automaticOnceOption(params.options, kind, realDevin)
        if (option && (outcome === 'deny-once' || !deps.humanReviewOnly))
          return decide({ outcome: 'selected', optionId: option.optionId, selectedOptionKind: kind }, 'external-policy')
        // An ambiguous allow needs the full human choice; an unrepresentable
        // denial must never offer a later human grant as a fallback.
        if (outcome === 'deny-once')
          return decide({ outcome: 'cancelled', note: 'policy-deny-unrepresentable' }, 'external-policy')
      }
    }

    if (reviewer !== undefined && !policyDeferredToHuman && humanPolicyReason === undefined) {
      const via = reviewer.agent === 'devin' ? 'devin-ai' : 'opencode-ai'
      const outcome = await reviewPermissionRisk(
        reviewer,
        params,
        reviewCall,
        id,
        current,
        deps.audit === undefined ? undefined : append,
        deps.now ?? Date.now,
        signal,
      )
      if (outcome.kind === 'cancel' || !current()) return decide({ outcome: 'cancelled', note: 'cancelled' }, via)
      if (outcome.kind === 'allow' || outcome.kind === 'deny') {
        const response = await decide(
          {
            outcome: 'selected',
            optionId: outcome.optionId,
            selectedOptionKind: outcome.kind === 'deny' ? 'reject_once' : 'allow_once',
          },
          via,
          'ask',
        )
        if (response.outcome.outcome === 'selected') {
          Object.defineProperty(response, validateMachineSelection, {
            value: () => current() && reviewer.modelAvailable?.() !== false && reviewer.intentCurrent?.() !== false,
          })
          if (!permissionResponseCurrent(response)) return discardPermissionResponse(response)
          if (outcome.kind === 'deny') {
            const tool = safeText(params.toolCall.name ?? params.toolCall.title ?? params.toolCall.kind ?? copy.acpTool)
            const explanation = outcome.alternative
              ? copy.reviewAlternative(outcome.reason, outcome.alternative)
              : outcome.reason
            deps.onPolicyDenial?.({
              text: copy.reviewDenial(tool, safeText(params.toolCall.toolCallId), explanation),
              selectedOptionId: outcome.optionId,
              isCurrentOwner: () => deps.getAgent() === agent,
            })
          }
          return response
        }
        if (!current()) return response
        humanPolicyReason = (text) => text.reviewAuditUnavailable
      } else humanPolicyReason = outcome.reason
    }

    const autoApprovalScope =
      deps.verifiedToolName !== undefined &&
      !deps.syntheticApproval &&
      !policyDeferredToHuman &&
      !deps.humanReviewOnly &&
      humanPolicyReason === undefined &&
      !(deps.isUnattended?.() && deps.verifiedToolName === 'ask_user_question')
        ? resolveVerifiedHostToolAutoApproval(deps.verifiedToolName, deps.sessionModeId)
        : false
    if (autoApprovalScope !== false) {
      const always =
        autoApprovalScope === 'always' && !realDevin
          ? params.options.filter((option) => option.kind === 'allow_always')
          : []
      const sessionAlways = always.filter(
        (option) => option.optionId === 'allow_session' || option.optionId === 'allow_for_session',
      )
      const chosenAlways = sessionAlways.length === 1 ? sessionAlways[0] : always.length === 1 ? always[0] : undefined
      const chosen = chosenAlways ?? automaticOnceOption(params.options, 'allow_once', realDevin)
      if (chosen !== undefined) {
        return decide(
          {
            outcome: 'selected',
            optionId: chosen.optionId,
            selectedOptionKind: chosen.kind,
            note: autoApprovalScope === 'always' ? 'verified-dsh-ui-tool' : 'verified-dsh-host-tool',
          },
          'external-policy',
        )
      }
    }

    if (deps.isUnattended?.()) {
      const reject = nativeInteractionCall ? undefined : automaticOnceOption(params.options, 'reject_once', realDevin)
      const response = await decide(
        reject
          ? { outcome: 'selected', optionId: reject.optionId, selectedOptionKind: 'reject_once' }
          : { outcome: 'cancelled' },
        'unattended-delegation',
      )
      if (current()) {
        const name = params.toolCall.name
        const tool =
          deps.verifiedToolName ?? (name && /^[\w.-]{1,80}$/.test(name) ? name : (params.toolCall.kind ?? copy.acpTool))
        deps.onPolicyDenial?.({
          text: nativeInteractionCall ? copy.unattendedQuestion : copy.unattendedPermission(tool),
          unattended: true,
          ...(reject && { selectedOptionId: reject.optionId }),
          isCurrentOwner: () => deps.getAgent() === agent,
        })
      }
      return response
    }

    if (!humanCard && !nativeInteractionQuestion && deps.approval !== undefined && binary !== undefined) {
      try {
        const approvalView = buildBinaryApprovalPresentation({
          tool: params.toolCall,
          binary,
          copy,
          realDevin,
          ...(deps.nativeQuestionProfile === undefined ? {} : { profile: deps.nativeQuestionProfile }),
          ...(deps.verifiedToolName === undefined ? {} : { verifiedToolName: deps.verifiedToolName }),
          ...(humanPolicyReason === undefined ? {} : { humanPolicyReason }),
        })
        const outcome = await deps.approval.request({
          ...(!deps.syntheticApproval && { requestId: id }),
          agent,
          toolName: approvalView.toolName,
          callId: params.toolCall.toolCallId,
          ...(approvalView.toolArgs === undefined ? {} : { toolArgs: approvalView.toolArgs }),
          ...(approvalView.commandLine === undefined ? {} : { commandLine: approvalView.commandLine }),
          reason: approvalView.reason,
          displayReason: approvalView.displayReason,
          ...(signal === undefined ? {} : { signal }),
        })
        if (outcome === 'allowed-once')
          return decide(
            { outcome: 'selected', optionId: binary.allow.optionId, selectedOptionKind: binary.allow.kind },
            'native-approval',
          )
        if (outcome === 'rejected' && binary.reject !== undefined)
          return decide(
            { outcome: 'selected', optionId: binary.reject.optionId, selectedOptionKind: binary.reject.kind },
            'native-approval',
          )
        return decide({ outcome: 'cancelled', note: outcome }, 'native-approval')
      } catch {
        deps.log?.('dsh-acp native approval unavailable')
        // Continue to the generic native question only when it is available;
        // this preserves uncommon ACP option vocabularies without reviving a
        // plugin-owned permission surface.
      }
    }

    if (nativeInteractionCall && !nativeInteractionQuestion && binary !== undefined)
      return decide({ outcome: 'cancelled', note: 'native-approval-unavailable' }, 'native-approval')
    const questions = humanCard
      ? deps.permissionQuestions
      : nativeInteractionCall
        ? deps.userQuestions
        : (deps.permissionQuestions ?? deps.userQuestions)
    if (questions === undefined) return decide({ outcome: 'cancelled', note: 'question-service-unavailable' })
    const questionId = `acp-permission:${id}`
    try {
      const { question, wireQuestion } = buildPermissionQuestionPayload({
        questionId,
        tool: params.toolCall,
        permissionOptions: params.options,
        copy,
        realDevin,
        nativeInteractionQuestion,
        ...(deps.nativeQuestionProfile === undefined ? {} : { profile: deps.nativeQuestionProfile }),
        ...(deps.verifiedToolName === undefined ? {} : { verifiedToolName: deps.verifiedToolName }),
        ...(humanPolicyReason === undefined ? {} : { humanPolicyReason }),
      })
      const labels = new Map(question.options!.map(({ label }, index) => [label, params.options[index]!]))
      const questionRequest = {
        agent,
        questions: [wireQuestion],
        ...(signal === undefined ? {} : { signal }),
      }
      const answer =
        questions === deps.permissionQuestions
          ? await deps.permissionQuestions.ask(questionRequest, (value) => {
              presentation = value
            })
          : await questions.ask(questionRequest)
      if (signal !== undefined && signal.aborted) return decide({ outcome: 'cancelled', note: 'cancelled' })
      const selected = answer.answers.find((item) => item.id === questionId)
      if (selected === undefined || selected.custom !== undefined || selected.selected.length !== 1)
        return decide({
          outcome: 'cancelled',
          note: selected?.custom === undefined ? 'cancelled' : 'custom-option-unsupported',
        })
      const option = labels.get(selected.selected[0]!)
      if (option === undefined) return decide({ outcome: 'cancelled', note: 'invalid-option-id' })
      return decide({ outcome: 'selected', optionId: option.optionId, selectedOptionKind: option.kind })
    } catch (error: unknown) {
      if (signal?.aborted) return decide({ outcome: 'cancelled', note: 'cancelled' })
      if (recordValue(error)?.code === 'DELEGATED_CALLER') {
        try {
          await deps.onUnavailable?.({
            code: 'ACP_DELEGATED_QUESTION_UNAVAILABLE',
            message: nativeInteractionQuestion
              ? copy.delegatedQuestionUnavailable
              : copy.delegatedPermissionUnavailable,
          })
        } catch {
          deps.log?.('dsh-acp unavailable permission reporting failed')
        }
        return decide({ outcome: 'cancelled', note: 'delegated-question-unavailable' })
      }
      deps.log?.('dsh-acp native permission question cancelled')
      return decide({ outcome: 'cancelled', note: 'question-error' })
    }
  }
}

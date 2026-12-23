import type { FinishReason } from '@deepseek-ai/dsh-llm'
import { activityHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { turnActivities } from './turn-activities.ts'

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

/** Decide visibility from committed observations after any delegated notice has been delivered. */
export function profileTurnOutcome({
  stopReason,
  signal,
  responseFinish,
  responseLocale,
  visibleContentEmitted,
  interruptedForInput,
  teammateReportConfirmed,
  turnConclusionConfirmed,
  successfulToolResultConfirmed,
  hasIm,
  session,
  currentAnchor,
  profileKind,
  sessionKey,
  activities,
  lastVisibleResponseByAnchor,
  deliveredHostConclusionByAnchor,
  delegationBlock,
  promptSignal,
}: {
  readonly stopReason: string
  readonly responseFinish: FinishReason
  readonly responseLocale: string | undefined
  readonly visibleContentEmitted: boolean
  readonly interruptedForInput: boolean
  readonly teammateReportConfirmed: boolean
  readonly turnConclusionConfirmed: boolean
  readonly successfulToolResultConfirmed: boolean
  readonly hasIm: boolean
  readonly session: SessionLike | undefined
  readonly currentAnchor: string
  readonly profileKind: string
  readonly sessionKey: string
  readonly activities: Pick<ReturnType<typeof turnActivities>, 'current' | 'ownerOf' | 'toolStart' | 'hasVisiblePlan'>
  readonly lastVisibleResponseByAnchor: ReadonlyMap<string, number>
  readonly deliveredHostConclusionByAnchor: ReadonlyMap<string, number>
  readonly delegationBlock: string | undefined
  readonly promptSignal: AbortSignal
  readonly signal: AbortSignal | undefined
}): FinishReason {
  // ACP deliberately separates private reasoning from the visible
  // assistant answer.  A successful turn that only emitted
  // agent_thought_chunk is therefore not a usable DSH answer.  Do not
  // promote reasoning to text (or guess a trailing sentence); surface
  // a stable provider error so DSH does not present an apparently
  // successful, answer-less turn.
  const hasCompletedToolOutput =
    stopReason === 'end_turn' &&
    !promptSignal.aborted &&
    signal?.aborted !== true &&
    (teammateReportConfirmed || turnConclusionConfirmed || successfulToolResultConfirmed)
  // A failed tool explains an empty reply, but cannot turn it into a
  // successful answer or prove that a permission rule caused it.
  // Use current typed activity state, never words in vendor output.
  const failedTools = [...activities.current()].filter((activity) => {
    if (activity.kind !== 'tool' || activity.status !== 'failed') return false
    const anchor = activities.ownerOf(activity.activityId)
    if (anchor === undefined || activity.rawDetail === undefined) return true
    try {
      // A Host-proven deferred wait is a control reply, not a tool
      // failure. It still cannot satisfy the visible-answer guard.
      return (
        activityHostToolControlOutcome(JSON.parse(activity.rawDetail), {
          ownerDshSessionId: sessionKey,
          promptAnchorMessageId: anchor,
          activityId: `${anchor}:${activity.activityId}`,
          status: activity.status,
        }) === undefined
      )
    } catch {
      return true
    }
  })
  const hasFailedTool = failedTools.length > 0
  const hasDeliveredPlan =
    stopReason === 'end_turn' &&
    !hasIm &&
    session?.publishPlan !== undefined &&
    session.header?.origin !== 'subagent' &&
    !hasFailedTool &&
    !delegationBlock &&
    !promptSignal.aborted &&
    signal?.aborted !== true &&
    activities.hasVisiblePlan(currentAnchor)
  const hasMissingDevinFollowUp =
    visibleContentEmitted &&
    stopReason === 'end_turn' &&
    profileKind === 'devin' &&
    failedTools.some((activity) => {
      const owner = activities.ownerOf(activity.activityId)
      if (owner !== currentAnchor || !activity.activityId.startsWith('tool:')) return false
      const start = activities.toolStart(activity.activityId.slice('tool:'.length))
      if (start === undefined || start.anchor !== owner) return false
      return (
        start.seq > (lastVisibleResponseByAnchor.get(owner) ?? 0) &&
        start.seq > (deliveredHostConclusionByAnchor.get(owner) ?? 0)
      )
    })
  const isChinese = responseLocale !== undefined && /^zh(?:[-_]|$)/i.test(responseLocale)
  // This records a delivered Host tool result, not completion of the user's broader task.
  return responseFinish.kind === 'stop' &&
    !visibleContentEmitted &&
    !interruptedForInput &&
    !hasCompletedToolOutput &&
    !hasDeliveredPlan
    ? {
        kind: 'error' as const,
        failure: {
          code: delegationBlock ? 'ACP_DELEGATED_INPUT_REQUIRED' : 'ACP_NO_VISIBLE_RESPONSE',
          message:
            delegationBlock ??
            (hasFailedTool
              ? isChinese
                ? '工具调用失败，ACP 智能体结束本轮时未返回可见回复。请查看失败步骤的详情。'
                : 'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.'
              : isChinese
                ? 'ACP 智能体结束本轮时未返回可见回复。'
                : 'ACP agent completed without a visible response'),
        },
      }
    : responseFinish.kind === 'stop' && !interruptedForInput && hasMissingDevinFollowUp
      ? {
          kind: 'error' as const,
          failure: {
            code: 'ACP_INCOMPLETE_TOOL_RESPONSE',
            message: isChinese
              ? '工具调用失败后，Devin 未返回后续回复。请查看失败步骤的详情。'
              : 'A tool call failed, and Devin ended this turn without a follow-up response. See the failed step for details.',
          },
        }
      : responseFinish
}

import { isSessionEvent } from '../../protocol/v1/session-events.ts'
import { sessionEvents } from './session-events.ts'
import { identifiedPlanActivity } from './identified-plans.ts'
import { ExternalDelegationNormalizer } from '../../domain/subagent/external-delegation.ts'
import { ACP_ACTIVITY_RAW_MAX, type AcpSidecar } from '../../persistence/sidecar.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import { hostProgramCalls } from '../tools/program-call-receipts.ts'
import { hostFileDiff, type HostFileDiff } from '../tools/file-diff-receipts.ts'
import type { AcpProgramCalls } from '../../contract/program-calls.ts'
import { acpModelConfigOption } from '../../contract/model-selection.ts'
import type { ManagedModelTurnObservation } from './managed-model-feedback.ts'
import type { HostTerminalOutcomes } from './terminal-outcomes.ts'
import { AcpToolCallReducer, type AcpToolCallPatch, type AcpToolCallSnapshot } from './tool-call-reducer.ts'
import {
  activitiesForNotification,
  activityStatus,
  isTerminalActivityStatus,
  type NormalizedActivity,
} from './notification-activities.ts'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { AcpProfileRuntime } from './profile-runtime.ts'
import type { ReplySegments } from './reply-segments.ts'
import type * as acp from '@agentclientprotocol/sdk'

interface TurnActivityHost {
  sessionId: string
  profileId: string
  runtime: Pick<AcpProfileRuntime, 'acpSessionId' | 'agentInfo' | 'configOptions' | 'toolControlOutcome'>
  storage: Pick<AcpSidecar, 'upsertActivity' | 'applyPlanActivity' | 'applySessionActivity'>
  terminalOutcomes: HostTerminalOutcomes | undefined
  managedTurn: ManagedModelTurnObservation | undefined
  signal: AbortSignal | undefined
  session: Pick<SessionLike, 'publishPlan'> | undefined
  reply: ReplySegments
  scheduleContent(task: () => void | Promise<void>): void
  emitAgentContent(content: acp.ContentBlock, messageId?: string | null): Promise<void>
  owner(): { anchor: string; offset: number }
}

/** Reduce sparse ACP notifications into DSH rows in the same order as the streamed answer. */
export function turnActivities(host: TurnActivityHost) {
  const {
    sessionId,
    runtime,
    storage,
    terminalOutcomes,
    managedTurn,
    session,
    reply,
    scheduleContent,
    emitAgentContent,
  } = host
  let activityFallbackSeq = 0
  let activityWriteTail = Promise.resolve()
  const currentActivities = new Map<string, NormalizedActivity>()
  const visiblePlanAnchors = new Map<string, string>()
  const initialAnchor = host.owner().anchor
  const delegationNormalizer = new ExternalDelegationNormalizer()
  const toolChildren = new Map<string, Map<string, NormalizedActivity>>()
  // Tool ids are session-scoped, while sparse patch state belongs to this
  // one prompt projection.  Never carry a partially observed call into a
  // later DSH turn, even if an Agent reuses its id.
  const toolCallReducer = new AcpToolCallReducer()
  const activityPositions = new Map<string, number>()
  const activityOwners = new Map<string, { anchor: string; offset: number }>()
  const withTerminalOutcome = (activity: NormalizedActivity): NormalizedActivity => {
    if (activity.kind !== 'tool' || activity.rawDetail === undefined || terminalOutcomes === undefined) return activity
    try {
      const detail = JSON.parse(activity.rawDetail) as Record<string, unknown>
      const outcome = terminalOutcomes.resolve(runtime.acpSessionId, detail.content)
      if (outcome === undefined) return activity
      const rawDetail = JSON.stringify({ ...detail, hostTerminalOutcome: outcome })
      return rawDetail === activity.rawDetail || rawDetail.length > ACP_ACTIVITY_RAW_MAX
        ? activity
        : { ...activity, rawDetail }
    } catch {
      return activity
    }
  }
  const scheduleActivity = (activity: NormalizedActivity): void => {
    if (typeof storage.upsertActivity !== 'function') return
    activity = withTerminalOutcome(activity)
    currentActivities.set(activity.activityId, activity)
    let activityOwner = activityOwners.get(activity.activityId)
    if (activityOwner === undefined) {
      activityOwner = host.owner()
      activityOwners.set(activity.activityId, activityOwner)
    }
    const fallbackAnchor = activityOwner.anchor
    const stableActivityId = `${fallbackAnchor}:${activity.activityId}`
    const rawPosition = activityPositions.get(activity.activityId)
    const position = rawPosition === undefined ? undefined : Math.max(0, rawPosition - activityOwner.offset)
    activityWriteTail = activityWriteTail.then(async () => {
      try {
        await storage.upsertActivity({
          ...(position === undefined ? {} : { contentIndex: position }),
          dshSessionId: sessionId,
          ownerDshSessionId: sessionId,
          promptAnchorMessageId: fallbackAnchor,
          // Tool ids are only unique within an ACP turn. Prefixing with
          // the DSH turn anchor prevents a later turn from replacing an
          // earlier row while preserving the vendor id in the suffix.
          activityId: stableActivityId,
          time: Date.now(),
          kind: activity.kind,
          ...(activity.display === undefined ? {} : { display: activity.display }),
          status: activity.status,
          presentation: activity.presentation,
          ...(activity.rawDetail === undefined ? {} : { rawDetail: activity.rawDetail }),
        })
      } catch {
        // Activity detail is a presentation aid. A malformed/overlarge
        // detail must not block the ACP turn; binding and dispatch WAL
        // failures remain fail-closed above.
      }
    })
    activityFallbackSeq += 1
  }
  // Terminal exits may precede the tool's terminal reference or arrive
  // after it. Subscribe only while this exact prompt owns its projection.
  const stopWatchingTerminalOutcomes = terminalOutcomes?.subscribe(() => {
    for (const activity of currentActivities.values()) {
      const enriched = withTerminalOutcome(activity)
      if (enriched !== activity) scheduleActivity(enriched)
    }
  })
  const settleRunningActivities = (): void => {
    // A prompt terminal (including cancellation) does not establish that
    // an Agent-owned tool stopped. Preserve reported tool terminals and
    // leave missing results explicit instead of inferring execution exit.
    for (const activity of currentActivities.values()) {
      if (activity.kind !== 'plan' && !isTerminalActivityStatus(activity.status))
        scheduleActivity({ ...activity, status: 'unfinished' })
    }
  }
  const toolContentBoundaries = new Map<string, boolean>()
  const onUpdate = (notification: AcpSessionNotification): void => {
    const update = notification.update
    if (update.sessionUpdate === 'notice') return
    if (isSessionEvent(update.sessionUpdate)) {
      const root = runtime.acpSessionId
      if (!root) return
      const row = sessionEvents(runtime, root).observe(
        host.profileId,
        sessionId,
        notification,
        'pending',
        delegationNormalizer,
      )
      if (!storage.applySessionActivity) return
      if (row)
        scheduleContent(() => {
          const { anchor, offset } = host.owner()
          const contentIndex = Math.max(0, reply.position - offset)
          activityWriteTail = activityWriteTail
            .then(async () => {
              const saved = await storage.applySessionActivity?.({
                ...row,
                promptAnchorMessageId: anchor,
                contentIndex,
              })
              if (saved?.inserted) reply.breakContent()
            })
            .catch(() => {})
          return activityWriteTail
        })
      return
    }
    if (
      notification.sessionId === runtime.acpSessionId &&
      (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'config_option_update')
    )
      managedTurn?.observe(notification, acpModelConfigOption(runtime.configOptions)?.currentValue)
    if (runtime.acpSessionId !== undefined && notification.sessionId !== runtime.acpSessionId) return
    if (update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan_removed') {
      scheduleContent(() => {
        const { anchor, offset } = host.owner()
        const row = identifiedPlanActivity(host.profileId, sessionId, notification, anchor)
        if (!row) return
        const contentIndex = Math.max(0, reply.position - offset)
        activityWriteTail = activityWriteTail
          .then(async () => {
            // Each frame replaces the whole plan. A failed, empty or removed replacement cannot
            // certify the previous contents as this prompt's answer.
            visiblePlanAnchors.delete(row.activityId)
            const saved = await storage.applyPlanActivity({ ...row, contentIndex })
            if (!saved) return
            if (saved.inserted) reply.breakContent()
            const { display, promptAnchorMessageId } = saved.activity
            if (
              notification.sessionId === runtime.acpSessionId &&
              promptAnchorMessageId === anchor &&
              (display?.planMarkdown?.trim() || display?.plan?.some((item) => item.content.trim()))
            )
              visiblePlanAnchors.set(row.activityId, anchor)
            session?.publishPlan?.(
              saved.activity.display?.plan?.map(({ content, status }) => ({ content, status })) ?? [],
              {
                activityId: saved.activity.activityId,
                label: saved.activity.presentation,
              },
            )
          })
          .catch(() => {
            /* Presentation writes must not interrupt the Agent's turn. */
          })
        return activityWriteTail
      })
      return
    }
    const isToolUpdate = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
    const toolId =
      isToolUpdate && typeof update.toolCallId === 'string'
        ? update.toolCallId
        : `fallback:${String(activityFallbackSeq + 1)}`
    let toolCall: AcpToolCallSnapshot | undefined
    if (isToolUpdate) {
      const program = (update as typeof update & { [hostProgramCalls]?: AcpProgramCalls | null })[hostProgramCalls]
      const file = (update as typeof update & { [hostFileDiff]?: HostFileDiff | null })[hostFileDiff]
      const patch: AcpToolCallPatch = {
        callId: toolId,
        ...(update.title === undefined ? {} : { title: update.title }),
        ...(update.name === undefined ? {} : { name: update.name }),
        ...(update.kind === undefined ? {} : { kind: update.kind }),
        ...(update.status === undefined
          ? {}
          : {
              status: update.status,
            }),
        ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
        ...(update.rawOutput === undefined ? {} : { rawOutput: update.rawOutput }),
        ...(program !== undefined || update.rawOutput !== undefined ? { hostProgramCalls: program ?? null } : {}),
        ...(file !== undefined || update.rawOutput !== undefined ? { hostFileDiff: file ?? null } : {}),
        ...(update.locations === undefined ? {} : { locations: update.locations }),
        ...(update.content === undefined ? {} : { content: update.content }),
      }
      toolCall = toolCallReducer.apply(patch, { externalSignalAborted: host.signal?.aborted === true })
      const terminal = isTerminalActivityStatus(activityStatus(toolCall.status))
      const previousTerminal = toolContentBoundaries.get(toolId)
      if (previousTerminal === undefined || (previousTerminal && !terminal)) {
        // A tool's first observation (or a new active lifecycle after a
        // terminal one) marks its insertion point in the answer stream.
        // A late terminal notification only updates activity state; it
        // must not split answer text that arrived after the tool began.
        scheduleContent(() => reply.breakContent())
      }
      toolContentBoundaries.set(toolId, terminal)
    }
    const normalized = activitiesForNotification(
      notification,
      `${String(notification.sessionId)}:${String(activityFallbackSeq + 1)}`,
      toolCall,
      isToolUpdate ? runtime.toolControlOutcome?.(toolId) : undefined,
    )
    if (toolCall !== undefined) {
      // Child ids include the content slot and kind. Replacing its kind or
      // removing a slot settles the old row before the new rows are written.
      const nextChildren = new Map(normalized.filter((row) => row.kind !== 'tool').map((row) => [row.activityId, row]))
      const status = activityStatus(toolCall.status)
      for (const previous of toolChildren.get(toolId)?.values() ?? []) {
        if (!nextChildren.has(previous.activityId) && !isTerminalActivityStatus(previous.status)) {
          scheduleContent(() =>
            scheduleActivity({ ...previous, status: isTerminalActivityStatus(status) ? status : 'completed' }),
          )
        }
      }
      toolChildren.set(toolId, nextChildren)
    }
    scheduleContent(() => {
      const plan = normalized.find((activity) => activity.kind === 'plan')?.display?.plan
      if (plan !== undefined) session?.publishPlan?.(plan)
      for (const activity of normalized) {
        const parentOwner = isToolUpdate ? activityOwners.get(`tool:${toolId}`) : undefined
        if (!activityOwners.has(activity.activityId) && parentOwner !== undefined)
          activityOwners.set(activity.activityId, parentOwner)
        if (!activityPositions.has(activity.activityId)) {
          // A tool's detail rows are nested under its original call;
          // late output must not split an unrelated streaming sentence.
          const parentPosition = isToolUpdate ? activityPositions.get(`tool:${toolId}`) : undefined
          if (parentPosition === undefined) reply.breakContent()
          activityPositions.set(activity.activityId, parentPosition ?? reply.position)
        }
        scheduleActivity(activity)
      }
    })
    if (update.sessionUpdate === 'agent_message_chunk') {
      scheduleContent(async () => {
        await emitAgentContent(update.content, update.messageId)
      })
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      const thought = update.content
      scheduleContent(() => reply.thought(thought, update.messageId))
    }
  }
  return {
    onUpdate,
    scheduleActivity,
    stopWatchingTerminalOutcomes,
    settleRunningActivities,
    get externalDelegations() {
      // Steering can change the parent while the ACP child keeps running.
      // In that case only the individually anchored activity rows are unambiguous.
      return initialAnchor === host.owner().anchor ? delegationNormalizer.completed(sessionId, initialAnchor) : []
    },
    current: () => currentActivities.values(),
    hasVisiblePlan: (anchor: string) => [...visiblePlanAnchors.values()].includes(anchor),
    ownerOf: (id: string) => activityOwners.get(id)?.anchor,
    written: () => activityWriteTail,
  }
}

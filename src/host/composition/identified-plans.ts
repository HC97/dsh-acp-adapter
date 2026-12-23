import { isSessionEvent } from '../../protocol/v1/session-events.ts'
import { SessionEvents } from './session-events.ts'
import { createHash } from 'node:crypto'
import { IDENTIFIED_PLAN_PREFIX } from '../../contract/identified-plan.ts'
import { redactSecretText } from '../../domain/observability/redaction.ts'
import { identifiedPlanEntries, boundedActivityPresentation } from '../../domain/policy/activity-presentation.ts'
import type { AcpActivityStore, AcpBindingData } from '../../persistence/sidecar.ts'
import type { SessionLike } from '../../domain/session/session-facts.ts'
import type { AcpActivityInput } from '../../persistence/activity-journal.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'

/** Live updates and confirmed session/load replay both replace the same complete journal value. */
export function identifiedPlanActivity(
  profileId: string,
  sessionId: string,
  notification: AcpSessionNotification,
  anchor: string,
): AcpActivityInput | undefined {
  const { update } = notification
  if (update.sessionUpdate !== 'plan_update' && update.sessionUpdate !== 'plan_removed') return undefined
  const plan = update.sessionUpdate === 'plan_update' ? update.plan : undefined
  const planId = update.sessionUpdate === 'plan_removed' ? update.planId : plan?.planId
  // The wire decoder validates standard frames. Extension or injected runtimes can still deliver malformed data.
  if (typeof planId !== 'string') return undefined
  // The journal bounds its key to 256 characters. Native ids are opaque, may contain separators and lack a size limit.
  const id = createHash('sha256')
    .update(JSON.stringify([profileId, notification.sessionId, planId]))
    .digest('hex')
  const base = {
    activityId: IDENTIFIED_PLAN_PREFIX + id,
    dshSessionId: sessionId,
    ownerDshSessionId: sessionId,
    promptAnchorMessageId: anchor,
    time: Date.now(),
    kind: 'plan' as const,
    presentation: redactSecretText(planId).slice(0, 256) || id.slice(0, 8),
  }
  if (!plan) return { ...base, status: 'cancelled' }
  if (plan.type === 'markdown')
    return typeof plan.content === 'string'
      ? {
          ...base,
          status: 'running',
          display: boundedActivityPresentation({
            planMarkdown: plan.content,
            ...(typeof plan.path === 'string' && { planPath: plan.path }),
          }),
        }
      : undefined
  if (plan.type !== 'items') return undefined
  const entries = identifiedPlanEntries.safeParse(plan.entries)
  if (!entries.success) return undefined
  return {
    ...base,
    status: entries.data.every((entry) => entry.status === 'completed') ? 'completed' : 'running',
    display: boundedActivityPresentation({ plan: entries.data }),
  }
}

/** Stage only the last reduced value of each session activity. A failed or superseded load never changes the journal. */
export function stagePlanReplay(
  sessionId: string,
  binding: Pick<AcpBindingData, 'agentSessionId' | 'profileId'>,
  storage: Pick<AcpActivityStore, 'applyPlanActivity' | 'applySessionActivity'> | undefined,
  session: Pick<SessionLike, 'planReplayAnchor'> | undefined,
) {
  let events = new SessionEvents(binding.agentSessionId)
  const latest = new Map<string, AcpActivityInput>()
  let updates = 0
  let chars = 0
  const observe = Object.assign(
    (notification: AcpSessionNotification) => {
      const { update } = notification
      if (notification.sessionId === binding.agentSessionId) {
        updates++
        if (
          (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') &&
          update.content.type === 'text'
        )
          chars += update.content.text.length
      }
      if (isSessionEvent(notification.update.sessionUpdate)) {
        const row = events.observe(binding.profileId, sessionId, notification, 'replay')
        if (row) latest.set(row.activityId, row)
        return
      }
      if (notification.sessionId !== binding.agentSessionId) return
      const row = identifiedPlanActivity(binding.profileId, sessionId, notification, 'replay')
      if (row) latest.set(row.activityId, row)
    },
    {
      reset() {
        updates = 0
        chars = 0
        latest.clear()
        events = new SessionEvents(binding.agentSessionId)
      },
    },
  )
  return {
    observe,
    get updates() {
      return updates
    },
    get chars() {
      return chars
    },
    async commit(warn?: (message: string) => void, runtime?: object) {
      if (runtime) events.attach(runtime)
      if (!latest.size || !storage) return
      try {
        const anchor = session?.planReplayAnchor?.(binding.profileId, binding.agentSessionId)
        for (const row of latest.values()) {
          // Without a matching DSH reply, only an existing anchor is known. History never claims the live todo dock.
          const saved = anchor ? { ...row, promptAnchorMessageId: anchor } : row
          if (row.kind === 'plan') await storage.applyPlanActivity(saved, !anchor)
          else await storage.applySessionActivity?.(saved, !anchor)
        }
      } catch {
        // A journal error cannot invalidate a confirmed native restore or trigger another Agent dispatch.
        warn?.('The restored ACP session could not project its activity history.')
      }
    },
  }
}

import { activityRawDetail } from './notification-activities.ts'
import type { ExternalDelegationObservation } from '../../domain/subagent/external-delegation.ts'
import type { AcpBindingData } from '../../persistence/sidecar.ts'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { turnActivities } from './turn-activities.ts'

export type ExternalProjector = (
  operation: (
    project: (
      observation: ExternalDelegationObservation,
      context: {
        readonly profileId: string
        readonly bindingGeneration: number
        readonly rootAcpSessionId: string
        readonly parentDshSessionId: string
        readonly parentCwd: string
        readonly parentDelegationDepth?: number
      },
    ) => Promise<string | undefined>,
  ) => Promise<void>,
) => Promise<void>

/** Build the post-finish operation without starting a child before settlement. */
export function externalProjection(
  activities: Pick<ReturnType<typeof turnActivities>, 'externalDelegations' | 'scheduleActivity' | 'written'>,
  committedBinding: AcpBindingData | undefined,
  projector: ExternalProjector | undefined,
  profileId: string,
  sessionKey: string,
  session: SessionLike | undefined,
  parentCwd: () => string,
) {
  return async (): Promise<void> => {
    if (activities.externalDelegations.length === 0 || committedBinding === undefined || projector === undefined) return
    const binding = committedBinding
    const projectBatch: Parameters<ExternalProjector>[0] = async (project) => {
      for (const delegation of activities.externalDelegations) {
        const record = (status: 'completed' | 'failed', detail: Record<string, unknown>) =>
          activities.scheduleActivity({
            activityId: `delegated-record:${delegation.vendorDelegationKey}`,
            kind: 'delegated',
            status,
            presentation: delegation.label,
            rawDetail: activityRawDetail({
              ...detail,
              ...(delegation.sourceToolCallId === undefined ? {} : { sourceToolCallId: delegation.sourceToolCallId }),
            }),
          })
        try {
          const childSessionId = await project(delegation, {
            profileId: profileId,
            bindingGeneration: binding.generation,
            rootAcpSessionId: binding.agentSessionId,
            parentDshSessionId: sessionKey,
            // Child transcript metadata retains the immutable parent project.
            parentCwd: parentCwd(),
            ...(session?.header?.delegationDepth === undefined
              ? {}
              : { parentDelegationDepth: session.header.delegationDepth }),
          })
          if (childSessionId !== undefined)
            record('completed', {
              projectedChildSessionId: childSessionId,
              resultCompleteness: delegation.result.completeness,
            })
        } catch (error) {
          record('failed', {
            projection: 'unavailable',
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      }
      await activities.written()
    }
    try {
      await projector(projectBatch)
    } catch (error) {
      // An unavailable owner records the same per-child failure without using persistence.
      await projectBatch(async () => {
        throw error
      })
    }
  }
}

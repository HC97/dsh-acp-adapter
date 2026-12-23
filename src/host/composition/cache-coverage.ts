import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { acpReplayPayloadSchema, acpReplayPayloadOf } from '../../domain/session/acp-replay-payload.ts'
import type { CacheCoverage } from '../../contract/cache-coverage.ts'

// tokenUsage folds absent cache buckets into numeric zero. Preserve only the
// reporting evidence lost in that fold, following its settlement/retry rules.
const stateSchema = z.object({
  acp: z.boolean(),
  known: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  last: z.object({ turn: z.number(), step: z.number(), known: z.number(), missing: z.number() }).nullable(),
})
type State = z.infer<typeof stateSchema>
export const cacheCoverageProjection = {
  key: 'acpCacheCoverage',
  stateVersion: 1,
  stateSchema,
  init: (): State => ({ acp: false, known: 0, missing: 0, last: null }),
  apply(state, event): State {
    if (event.type !== 'assistant/attempt' && event.type !== 'assistant/message' && event.type !== 'llm/retry-started')
      return state
    const { turn, step } = event.data
    const previous = state.last?.turn === turn && state.last.step === step ? state.last : null
    if (event.type === 'llm/retry-started') return previous ? { ...state, last: null } : state
    const acp =
      event.type === 'assistant/message'
        ? acpReplayPayloadOf(event) !== undefined
        : acpReplayPayloadSchema.safeParse(lastAssistantStreamChunk(event.data.stream, 'finish')?.replayState?.response)
            .success
    const usage =
      (event.type === 'assistant/message' ? event.data.usage : undefined) ??
      lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
    if (!usage && (!acp || previous)) return acp && !state.acp ? { ...state, acp: true } : state
    const hasInput = !usage || usage.inputTokens + (usage.cacheWriteTokens ?? 0) + (usage.cacheReadTokens ?? 0) > 0
    const known = Number(hasInput && usage?.cacheReadTokens !== undefined)
    const missing = Number(hasInput && !known)
    return {
      acp: state.acp || acp,
      known: state.known - (previous?.known ?? 0) + known,
      missing: state.missing - (previous?.missing ?? 0) + missing,
      last: { turn, step, known, missing },
    }
  },
  wire: {
    summary: false,
    viewSchema: z.enum(['unknown', 'partial']).nullable(),
    view: (state: State): CacheCoverage | null =>
      !state.acp || !state.missing ? null : state.known ? 'partial' : 'unknown',
  },
} satisfies ProjectionDefinition<'acpCacheCoverage', State>

import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'

// The caller owns the observation lease and must recheck ownership after awaits.
// Keep projection reads separate: retries can require a projected cold snapshot.
export function observeSessionEvents(
  query: Pick<Context['sessionQuery'], 'observeSession'>,
  id: string,
  signal?: AbortSignal,
) {
  return query.observeSession(SessionId(id), { projectionMode: 'none', ...(signal && { signal }) })
}

export function observedLength(cut: Pick<SessionObservation, 'cursor'>): number {
  return Number(cut.cursor) + 1
}

/** A retained observation pins the cursor, but its live data view can keep growing.
 * Read [from, to) while the caller still holds the lease, including cold repairs. */
export async function readObservedEvents(
  cut: Pick<SessionObservation, 'cursor' | 'data'>,
  from = 0,
  to = observedLength(cut),
): Promise<readonly SessionEvent[]> {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to || to > observedLength(cut))
    throw new RangeError('Invalid DSH observation range')
  if (from === to) return []
  const events = await cut.data.readEvents(SessionLogOffset(from), SessionLogOffset(to))
  if (events.length !== to - from) throw new Error('Incomplete DSH observation range')
  return events
}

import type * as acp from '@agentclientprotocol/sdk/unstable'

/** Never retain account display fields, pool names, IDs, vendor metadata or arbitrary units. */
export interface PeerAccountStatus {
  readonly authentication: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
  readonly windows: readonly {
    readonly minutes: number | null
    readonly resetsAt: number | null
    readonly remainingPercent: number
  }[]
}

function duration(value: string | null | undefined): number | null {
  const match = value && /^(?:P(\d{1,4})D|PT(\d{1,5})H|PT(\d{1,6})M)$/.exec(value)
  if (!match) return null
  const result = Number(match[1] ?? 0) * 1440 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
  return result > 0 && result <= 525600 ? result : null
}

export function peerAccountStatus(
  state: string | undefined,
  quota: acp.QuotaStatusResponse | undefined,
  now: number,
): PeerAccountStatus {
  const authentication =
    state === 'authenticated' || state === 'unauthenticated' || state === 'not_required' ? state : 'unknown'
  const windows: PeerAccountStatus['windows'][number][] = []
  if (authentication !== 'unauthenticated')
    for (const pool of quota?.pools.slice(0, 16) ?? []) {
      if (pool.state != null && pool.state !== 'available' && pool.state !== 'exhausted') continue
      for (const meter of pool.meters.slice(0, 16)) {
        const used = meter.usedPercent
        if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) continue
        const resetsAt = meter.resetsAt == null ? null : Date.parse(meter.resetsAt)
        if (resetsAt !== null && (!Number.isFinite(resetsAt) || resetsAt <= now)) continue
        windows.push({ minutes: duration(meter.window), resetsAt, remainingPercent: Math.max(0, 100 - used) })
        if (windows.length >= 16) return { authentication, windows }
      }
    }
  return { authentication, windows }
}

const restoreEvidence = new WeakMap<Error, string>()
export function noteRestoreListing(error: Error, found: boolean): void {
  restoreEvidence.set(
    error,
    found
      ? ' The bound ID is still listed by the Agent.'
      : ' The bounded directory listing did not confirm the ID. This does not establish deletion.',
  )
}
export function restoreListingDetail(error: unknown): string {
  return error instanceof Error ? (restoreEvidence.get(error) ?? '') : ''
}

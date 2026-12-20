/** Optional DSH host supplement switches for ACP routes; all default to false. */
export interface AcpSupplementsConfig {
  readonly office?: boolean
  readonly schedule?: boolean
  readonly cordisInspect?: boolean
  readonly agyReadImageFallback?: boolean
}

export const ACP_SUPPLEMENT_KEYS = ['office', 'schedule', 'cordisInspect', 'agyReadImageFallback'] as const

export type AcpSupplementKey = (typeof ACP_SUPPLEMENT_KEYS)[number]

export interface ResolvedAcpSupplements {
  readonly office: boolean
  readonly schedule: boolean
  readonly cordisInspect: boolean
  readonly agyReadImageFallback: boolean
}

/** Resolve optional supplement switches with all defaults false and dependent guards applied. */
export function resolveAcpSupplements(config?: AcpSupplementsConfig): ResolvedAcpSupplements {
  const office = config?.office === true
  return {
    office,
    schedule: config?.schedule === true,
    cordisInspect: config?.cordisInspect === true,
    // AGY image read fallback only activates alongside Office document rendering.
    agyReadImageFallback: office && config?.agyReadImageFallback === true,
  }
}

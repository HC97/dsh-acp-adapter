/**
 * Pure DSH Layer-1 UI interaction and read-only host skill loader tools (`present`,
 * `ask_user_question`, `todo_write`, `skill`). Cryptographically verified calls from
 * this session's own DSH MCP bridge are automatically approved without extra popups.
 */
export const AUTO_APPROVED_VERIFIED_HOST_TOOLS: ReadonlySet<string> = new Set([
  'present',
  'ask_user_question',
  'todo_write',
  'skill',
])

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

import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

export type CacheCoverage = 'unknown' | 'partial'
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    acpCacheCoverage: SessionProjectionSummaryExcluded<CacheCoverage> | null
  }
}

/** Immutable Agent differences. Shared connection, lifecycle and permission
 * owners consume these narrow facts; these modules never own a second client. */
import type { AcpAgentId } from '../contract/agent-config.ts'
import { antigravityCompatibility } from './antigravity.ts'
import { codexModelProbeOptions } from './codex.ts'

export function executableOverrideEnvFor(runtime: AcpAgentId | undefined): string | undefined {
  if (runtime === 'antigravity') return antigravityCompatibility.executableOverrideEnv
  return undefined
}

export function toolDiscoveryInstructions() {
  return 'Use supported discovery operations to fetch the needed definitions, including entries missing from a truncated catalog.'
}

export function modelProbeOptions(runtime: AcpAgentId | undefined): {
  probeModelConfigOptions: boolean
  probeModelConfigConcurrency: number
} {
  if (runtime === 'codex') return codexModelProbeOptions
  return {
    probeModelConfigOptions: runtime === 'antigravity' && antigravityCompatibility.probeModelConfigOptions,
    probeModelConfigConcurrency: 1,
  }
}

// Peer names are opaque identities, not a list of supported suppliers.
export function hasPeerIdentity(name: string | undefined): name is string {
  return !!name?.trim()
}

export function sameSwitchableAgent(saved: string | undefined, live: string | undefined) {
  return hasPeerIdentity(saved) && saved === live
}

/** Peers empirically verified to report per-turn (non-cumulative) ACP PromptResponse.usage buckets. */
export function hasConfirmedPerTurnPromptUsage(agentName: string | undefined, runtime: string | undefined): boolean {
  return (
    runtime === 'antigravity' ||
    runtime === 'codex' ||
    agentName === 'Antigravity ACP Server' ||
    agentName === '@agentclientprotocol/codex-acp'
  )
}

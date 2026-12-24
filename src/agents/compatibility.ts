/** Immutable Agent differences. Shared connection, lifecycle and permission
 * owners consume these narrow facts; these modules never own a second client. */
import type { AcpAgentId, AcpStubAgentConfig } from '../contract/agent-config.ts'
import { antigravityCompatibility } from './antigravity.ts'
import { isCodeBuddyPeer } from './codebuddy.ts'
import { isAnonymousCodeBuddyLaunch } from '../contract/codebuddy-profile.ts'
import { codexModelProbeOptions } from './codex.ts'
import { isOpenCodePeer } from './opencode.ts'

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

/** Named peers report their model on creation and restoration. Only verified launches qualify anonymously. */
function switchablePeer(
  agentName: string | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): 'opencode' | 'codebuddy' | undefined {
  if (isOpenCodePeer(agentName)) return 'opencode'
  if (agentName === undefined ? isAnonymousCodeBuddyLaunch(profile) : isCodeBuddyPeer(agentName)) return 'codebuddy'
  return undefined
}

export function supportsAgentManagedModels(
  agentName: string | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): boolean {
  return switchablePeer(agentName, profile) !== undefined
}

/** An anonymous CodeBuddy handshake can become named across versions; it cannot become OpenCode. */
export function sameSwitchableAgent(
  saved: string | undefined,
  live: string | undefined,
  profile: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): boolean {
  const previous = switchablePeer(saved, profile)
  return previous !== undefined && previous === switchablePeer(live, profile)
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

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { resolveAcpSupplements, type AcpSupplementsConfig } from '../../contract/supplements.ts'
import { acpAgentIdFromRoute, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import { excludedAcpBuiltInSkills, hasNativeAgentsSkills, isNativeAgentsSkillEntry } from './supplement-policy.ts'

interface HostSkillsService {
  get?(
    name: string,
    options?: { cwd?: string; scope?: unknown; signal?: AbortSignal },
  ): Promise<{ readonly source?: string; readonly path?: string } | undefined>
}

interface HostToolsService {
  names?(): Iterable<string>
}

function skillInvocationNameOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null || !('source' in message)) return undefined
  const source = (message as { readonly source?: unknown }).source
  if (
    typeof source === 'object' &&
    source !== null &&
    'kind' in source &&
    source.kind === 'skill-invocation' &&
    'name' in source &&
    typeof source.name === 'string'
  ) {
    return source.name
  }
  return undefined
}

function hasHostCuaTool(ctx: Context): boolean {
  const holder = ctx as Context & { get(name: string, strict?: boolean): unknown }
  try {
    const tools = holder.get('tools', false) as HostToolsService | undefined
    if (typeof tools?.names === 'function') {
      for (const name of tools.names()) {
        if (name === 'cua_run_code') return true
      }
      return false
    }
  } catch {
    /* optional seam */
  }
  return false
}

/**
 * Strip user `/<skill>` auto-expansions (`source.kind === 'skill-invocation'`) produced by
 * `@deepseek-ai/dsh-tool-skill` when the targeted skill is masked on an ACP route or already
 * natively discovered from `.agents/skills` by the external Agent.
 */
export function installAcpSkillInvocationGuard(
  ctx: Context,
  options: {
    readonly ownsProvider: (provider: string) => boolean
    readonly readSupplements: () => AcpSupplementsConfig | undefined
    readonly getProfile: (profileId: string) => AcpStubAgentConfig | undefined
  },
): void {
  const holder = ctx as Context & { get(name: string, strict?: boolean): unknown }
  ctx.on(
    'agent/pre-step',
    async ({ agent, modelSelection, signal }, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind !== 'enter' || decision.messages.length === 0) return decision
      const provider = modelSelection?.provider ?? agent.session.requestHeader()?.config.provider
      if (!provider || !options.ownsProvider(provider)) return decision
      if (!decision.messages.some((message) => skillInvocationNameOf(message) !== undefined)) return decision

      const profileId = acpAgentIdFromRoute(provider)
      const profile = profileId === undefined ? undefined : options.getProfile(profileId)
      const supplements = resolveAcpSupplements(options.readSupplements())
      const excluded = excludedAcpBuiltInSkills({ supplements }, hasHostCuaTool(ctx))
      const filterNativeAgents = profileId !== undefined && hasNativeAgentsSkills(profileId, profile)

      let skillsService: HostSkillsService | undefined
      if (filterNativeAgents) {
        try {
          skillsService = holder.get('skills', false) as HostSkillsService | undefined
        } catch {
          skillsService = undefined
        }
      }

      const cwd = (agent as Agent & { session: { header?: { cwd?: string } } }).session.header?.cwd
      const kept = []
      let changed = false
      for (const message of decision.messages) {
        const skillName = skillInvocationNameOf(message)
        if (skillName === undefined) {
          kept.push(message)
          continue
        }
        if (excluded.has(skillName)) {
          changed = true
          continue
        }
        if (filterNativeAgents && typeof skillsService?.get === 'function') {
          try {
            const loaded = await skillsService.get(skillName, {
              ...(cwd === undefined ? {} : { cwd }),
              scope: agent,
              signal,
            })
            if (loaded !== undefined && isNativeAgentsSkillEntry(loaded)) {
              changed = true
              continue
            }
          } catch {
            /* keep non-failing behavior if skill lookup throws */
          }
        }
        kept.push(message)
      }
      return changed ? { ...decision, messages: kept } : decision
    },
    { prepend: true },
  )
}

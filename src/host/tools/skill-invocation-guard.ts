import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { resolveAcpSupplements, type AcpSupplementsConfig } from '../../contract/supplements.ts'
import { acpAgentIdFromRoute, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import { excludedAcpBuiltInSkills, hasNativeAgentsSkills, isNativeAgentsSkillEntry } from './supplement-policy.ts'

interface HostSkillsService {
  list?(options?: {
    cwd?: string
    host?: string
    scope?: unknown
    signal?: AbortSignal
  }): Promise<readonly { readonly name: string; readonly source?: string; readonly path?: string }[]>
}

// Use the same layered registry, checkout and execution host as tool-skill.
// A stale probe is not an authorization to expand an Agent-owned skill.
export async function isCurrentHostSkill(
  ctx: Context,
  agent: Agent,
  name: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const holder = ctx as Context & { get(name: string, strict?: boolean): unknown }
    const skills = holder.get('skills', false) as HostSkillsService | undefined
    if (!skills?.list) return false
    const wd = ctx.get('workingDirectory', false)
    const host = wd?.host?.(agent.session)
    const cwd = host?.cwd ?? wd?.get(agent.session) ?? agent.session.header?.cwd
    const entries = await skills.list({
      ...(cwd ? { cwd } : {}),
      ...(host ? { host: host.id } : {}),
      scope: agent,
      signal,
    })
    const entry = entries.find((item) => item.name === name)
    return !signal.aborted && !!entry && !isNativeAgentsSkillEntry(entry)
  } catch {
    return false
  }
}

interface HostToolsService {
  get(name: string, scope: Agent): unknown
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

function hasHostCuaTool(ctx: Context, agent: Agent): boolean {
  const holder = ctx as Context & { get(name: string, strict?: boolean): unknown }
  try {
    const tools = holder.get('tools', false) as HostToolsService | undefined
    return tools?.get('cua_run_code', agent) != null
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
    readonly nativeSkillNames?: (profileId: string, sessionId: string) => Promise<ReadonlySet<string>> | undefined
    readonly ownsProvider: (provider: string) => boolean
    readonly readSupplements: () => AcpSupplementsConfig | undefined
    readonly getProfile: (profileId: string) => AcpStubAgentConfig | undefined
  },
): void {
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
      const excluded = excludedAcpBuiltInSkills({ supplements }, hasHostCuaTool(ctx, agent))
      const filterNativeAgents = profileId !== undefined && hasNativeAgentsSkills(profileId, profile)

      const ptc = ctx.get('agentPresets', false)?.presetForSession(agent.session) === 'ptc'
      if (profileId)
        for (const name of (await options.nativeSkillNames?.(profileId, agent.session.id)) ?? []) excluded.add(name)
      const kept = []
      let changed = false
      for (const message of decision.messages) {
        const skillName = skillInvocationNameOf(message)
        if (skillName === undefined) {
          kept.push(message)
          continue
        }
        if (
          ptc ||
          excluded.has(skillName) ||
          (filterNativeAgents && !(await isCurrentHostSkill(ctx, agent, skillName, signal)))
        ) {
          changed = true
          continue
        }
        kept.push(message)
      }
      return changed ? { ...decision, messages: kept } : decision
    },
    { prepend: true },
  )
}

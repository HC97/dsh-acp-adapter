import { skillRouteForTools, type PromptContentOptions } from '../../domain/session/prompt-content.ts'
/** Host supplement prompt filtering and best-effort session skill probing for ACP profiles. */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type { HostSystemPromptFilter } from '../../domain/session/host-system-prompt.ts'
import {
  excludedAcpBuiltInSkills,
  extractSkillCatalogNamesFromMessages,
  extractSkillCatalogNamesFromSnapshots,
  hasNativeAgentsSkills,
  hasNativeWorkspaceInstructions,
  isNativeAgentsSkillEntry,
  resolveAcpSupplementTools,
  resolveHasHostSkills,
  type AcpSupplementPolicyState,
} from '../tools/supplement-policy.ts'

export interface SessionSkillsCacheEntry {
  readonly nativeAgentsSkills: ReadonlySet<string>
  readonly discoveredSkillNames: readonly string[]
}

export interface AcpHostPromptFilterResolution {
  readonly allowedTools?: ReadonlySet<string>
  readonly effectiveTools: readonly ToolSchema[] | undefined
  readonly hostSystemPromptFilter?: HostSystemPromptFilter
  readonly omitAgentInstructions: boolean
  readonly stripHarnessDevContext: boolean
  readonly stripWorkingDirectoryContext: boolean
  readonly stripSubagentContext: boolean
  readonly omitTimeContext: boolean
  readonly suppressEmptySkillCatalog: boolean
  readonly suppressRedundantSnapshotWrapper: boolean
  readonly annotateHostSkillLoader: boolean
  readonly excludedSkills?: ReadonlySet<string>
}

export interface ProbeAcpSessionSkillsInput {
  readonly hostRoot: Context | undefined
  readonly profileId: string
  readonly profile: AcpStubAgentConfig
  readonly sessionId: string
  readonly cwd: string | undefined
  readonly signal: AbortSignal
}

export interface ResolveAcpHostPromptFiltersInput {
  readonly profileId: string
  readonly profile: AcpStubAgentConfig
  readonly policy: AcpSupplementPolicyState | undefined
  readonly cachedSkills: SessionSkillsCacheEntry | undefined
  readonly tools: readonly ToolSchema[] | undefined
  readonly messages: readonly UserMessage[]
  readonly modelContextSnapshots: readonly { readonly source: string; readonly text: string }[] | undefined
}

/** Probe host skills for native `.agents/skills` deduplication and dynamic `skill` tool gating. */
export async function probeAcpSessionSkills(
  input: ProbeAcpSessionSkillsInput,
): Promise<SessionSkillsCacheEntry | undefined> {
  if (input.hostRoot === undefined) return undefined
  const skillsService = input.hostRoot.get('skills', false) as
    | {
        list?: (options: {
          readonly cwd?: string
          readonly scope?: unknown
          readonly signal?: AbortSignal
        }) => Promise<readonly { readonly name: string; readonly source?: string; readonly path?: string }[]>
      }
    | undefined
  if (typeof skillsService?.list !== 'function') return undefined
  const agent = input.hostRoot.get('agents', false)?.get(input.sessionId as never)
  const deduplicateNative = hasNativeAgentsSkills(input.profileId, input.profile)
  try {
    const host = agent ? input.hostRoot.get('workingDirectory', false)?.host?.(agent.session) : undefined
    const summaries = await skillsService.list({
      ...(host ? { cwd: host.cwd, host: host.id } : input.cwd ? { cwd: input.cwd } : {}),
      ...(agent ? { scope: agent } : {}),
      signal: input.signal,
    })
    const nativeAgentsSkills = new Set<string>()
    const discoveredSkillNames: string[] = []
    for (const summary of summaries) {
      discoveredSkillNames.push(summary.name)
      if (deduplicateNative && isNativeAgentsSkillEntry(summary)) nativeAgentsSkills.add(summary.name)
    }
    return { nativeAgentsSkills, discoveredSkillNames }
  } catch {
    // Best-effort skill discovery and native .agents/skills deduplication; never block the turn.
    return undefined
  }
}

/** Resolve route-level host tool whitelist, skill exclusions, and system/context prompt filters. */
export function resolveAcpHostPromptFilters(input: ResolveAcpHostPromptFiltersInput): AcpHostPromptFilterResolution {
  const { profileId, profile, policy, cachedSkills, tools, messages, modelContextSnapshots } = input
  const isNativeCli = hasNativeWorkspaceInstructions(profileId, profile)
  const nativeAgentsSkills = hasNativeAgentsSkills(profileId, profile) ? cachedSkills?.nativeAgentsSkills : undefined
  const catalogSkillNames =
    extractSkillCatalogNamesFromMessages(messages) ?? extractSkillCatalogNamesFromSnapshots(modelContextSnapshots)
  const effectiveHasHostSkills =
    policy === undefined
      ? undefined
      : policy.hasHostSkills === false
        ? false
        : resolveHasHostSkills({
            supplements: policy.supplements,
            ...(tools === undefined ? {} : { candidateTools: tools.map((tool) => tool.name) }),
            ...(catalogSkillNames === undefined ? {} : { catalogSkillNames }),
            ...(cachedSkills === undefined ? {} : { probedSkillNames: cachedSkills.discoveredSkillNames }),
            ...(nativeAgentsSkills === undefined ? {} : { nativeAgentsSkills }),
          })
  const effectivePolicy: AcpSupplementPolicyState | undefined =
    policy === undefined
      ? undefined
      : {
          ...policy,
          ...(effectiveHasHostSkills === undefined ? {} : { hasHostSkills: effectiveHasHostSkills }),
        }
  const allowedTools =
    effectivePolicy !== undefined
      ? resolveAcpSupplementTools(
          (tools ?? []).map((tool) => tool.name),
          effectivePolicy,
        )
      : undefined
  const effectiveTools =
    allowedTools !== undefined && tools !== undefined ? tools.filter((tool) => allowedTools.has(tool.name)) : tools
  const hasCuaTool =
    allowedTools !== undefined
      ? allowedTools.has('cua_run_code')
      : tools?.some((tool) => tool.name === 'cua_run_code') === true
  const excluded = new Set<string>()
  if (effectivePolicy !== undefined) {
    for (const name of excludedAcpBuiltInSkills(effectivePolicy, hasCuaTool)) excluded.add(name)
  }
  if (nativeAgentsSkills !== undefined) {
    for (const name of nativeAgentsSkills) excluded.add(name)
  }
  const hostSystemPromptFilter: HostSystemPromptFilter | undefined =
    effectivePolicy !== undefined
      ? {
          ...(allowedTools === undefined ? {} : { allowedTools }),
          ...(isNativeCli ? { minimalNativeCli: true } : {}),
        }
      : undefined
  const stripSubagentContext =
    effectivePolicy !== undefined &&
    (allowedTools === undefined || (!allowedTools.has('send_message') && !allowedTools.has('list_agents')))
  return {
    ...(allowedTools === undefined ? {} : { allowedTools }),
    effectiveTools,
    ...(hostSystemPromptFilter === undefined ? {} : { hostSystemPromptFilter }),
    omitAgentInstructions: isNativeCli,
    stripHarnessDevContext: effectivePolicy !== undefined,
    stripWorkingDirectoryContext: effectivePolicy !== undefined && isNativeCli,
    stripSubagentContext,
    omitTimeContext: isNativeCli && effectivePolicy !== undefined && !effectivePolicy.supplements.schedule,
    suppressEmptySkillCatalog: effectivePolicy !== undefined,
    suppressRedundantSnapshotWrapper: effectivePolicy !== undefined,
    annotateHostSkillLoader: effectivePolicy !== undefined,
    ...(excluded.size > 0 ? { excludedSkills: excluded } : {}),
  }
}

/** A steering injection may replace system/context blocks but never replays history. */
export function profilePromptOptions({
  promptFilters,
  deliveredSystem,
  promptSystem,
  modelContextSnapshots,
  priorDeliveredContextKinds,
  imageEnabled,
  attachments,
  signal,
  replay,
}: {
  readonly promptFilters: AcpHostPromptFilterResolution
  readonly deliveredSystem: string | undefined
  readonly promptSystem: string | undefined
  readonly modelContextSnapshots: PromptContentOptions['modelContextSnapshots']
  readonly priorDeliveredContextKinds: PromptContentOptions['priorDeliveredContextKinds']
  readonly imageEnabled: boolean
  readonly attachments: PromptContentOptions['attachments']
  readonly signal: AbortSignal
  readonly replay?: {
    readonly kind: 'instructions' | 'history'
    readonly messages: NonNullable<PromptContentOptions['undeliveredHistory']>
  }
}): PromptContentOptions {
  return {
    ...(deliveredSystem === promptSystem || promptSystem === undefined ? {} : { system: promptSystem }),
    ...(modelContextSnapshots === undefined ? {} : { modelContextSnapshots }),
    ...(promptFilters.omitAgentInstructions ? { omitAgentInstructions: true } : {}),
    ...(promptFilters.stripHarnessDevContext ? { stripHarnessDevContext: true } : {}),
    ...(promptFilters.stripWorkingDirectoryContext ? { stripWorkingDirectoryContext: true } : {}),
    ...(promptFilters.stripSubagentContext ? { stripSubagentContext: true } : {}),
    ...(promptFilters.omitTimeContext ? { omitTimeContext: true } : {}),
    ...(promptFilters.suppressEmptySkillCatalog ? { suppressEmptySkillCatalog: true } : {}),
    ...(promptFilters.suppressRedundantSnapshotWrapper ? { suppressRedundantSnapshotWrapper: true } : {}),
    ...(promptFilters.annotateHostSkillLoader ? { annotateHostSkillLoader: true } : {}),
    ...(priorDeliveredContextKinds === undefined ? {} : { priorDeliveredContextKinds }),
    ...(promptFilters.excludedSkills === undefined ? {} : { excludedSkills: promptFilters.excludedSkills }),
    ...(!promptFilters.omitAgentInstructions && replay !== undefined
      ? { reboundAgentInstructions: replay.messages }
      : {}),
    ...(replay?.kind === 'history' ? { undeliveredHistory: replay.messages } : {}),
    skillRoute: skillRouteForTools(promptFilters.effectiveTools),
    imageEnabled,
    ...(attachments === undefined ? {} : { attachments }),
    signal,
  }
}

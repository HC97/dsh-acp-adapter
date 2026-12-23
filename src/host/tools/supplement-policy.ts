import { effectiveRuntimeOf, type AcpAgentId, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import {
  supplementGate,
  ACP_AUTO_APPROVE_HOST_SUPPLEMENT_MODES,
  ALWAYS_EXCLUDED_ACP_SKILLS,
  excludedAcpBuiltInSkills,
  hasNativeAgentsSkills,
  isActionVerifiedHostSupplementTool,
  isAutoApproveHostSupplementMode,
  isNativeAgentsSkillEntry,
  resolveVerifiedHostToolAutoApproval,
  type ResolvedAcpSupplements,
  type VerifiedHostToolAutoApprovalScope,
} from '../../contract/supplements.ts'

export {
  ACP_AUTO_APPROVE_HOST_SUPPLEMENT_MODES,
  ALWAYS_EXCLUDED_ACP_SKILLS,
  excludedAcpBuiltInSkills,
  hasNativeAgentsSkills,
  isActionVerifiedHostSupplementTool,
  isAutoApproveHostSupplementMode,
  isNativeAgentsSkillEntry,
  resolveVerifiedHostToolAutoApproval,
  type VerifiedHostToolAutoApprovalScope,
}

export { HOST_MCP_RESOURCE_TOOLS } from '../../contract/supplements.ts'

/** Runtime and user-configured inputs governing the ACP route-level three-layer tool whitelist. */
export interface AcpSupplementPolicyState {
  readonly runtime: AcpAgentId | undefined
  readonly supportsSessionFork: boolean
  readonly supplements: ResolvedAcpSupplements
  readonly createAgentSessionEnabled: boolean
  /** Whether at least one non-masked DSH host skill is available (defaults to true when omitted). */
  readonly nativeAgentsSkills?: ReadonlySet<string>
  readonly hasHostSkills?: boolean
  /** Whether the peer natively consumes MCP initialize.instructions (e.g. antigravity/codex/claude/opencode). */
  readonly nativeMcpHandshake?: boolean
}

export type ReadAcpSupplementPolicy = () => AcpSupplementPolicyState

/**
 * External MCP connectors (dsh-mcp-client / linear / notion / tencent-docs) register
 * public tools with the `mcp__` prefix, and dsh-mcp-resources registers the three
 * MCP resource tools. All of them pass through Layer 1 unmodified.
 */
export function isHostMcpTool(name: string): boolean {
  const gate = supplementGate(name)
  return gate === 'connector' || gate === 'resource'
}

/**
 * Strict route-level three-layer whitelist for DSH tools bridged into an ACP session.
 * Default-deny: any tool not explicitly admitted by Layer 1, 2, 3A, or 3B is withheld
 * so ACP backends keep native priority for file/shell/search/web-search/plan/goal/subagent work.
 */
export function isToolAllowedByAcpSupplementPolicy(name: string, policy: AcpSupplementPolicyState): boolean {
  switch (supplementGate(name)) {
    case 'base':
    case 'connector':
    case 'resource':
    case 'forge':
    case 'cua':
      return true
    case 'skill':
      return policy.hasHostSkills !== false
    case 'web':
      return policy.runtime !== 'antigravity'
    case 'schedule':
      return policy.supplements.schedule
    case 'inspect':
      return policy.supplements.cordisInspect
    case 'session':
      return policy.createAgentSessionEnabled
    case 'worktree':
      return policy.supportsSessionFork
    default:
      return false
  }
}

// PTC exposes a single unrestricted program root. Its private bindings cannot be
// narrowed by the adapter without changing what the Host admitted for this step.
export function resolveAcpSupplementTools(
  candidateTools: Iterable<string>,
  policy: AcpSupplementPolicyState,
): Set<string> {
  const allowed = new Set<string>()
  for (const name of candidateTools) {
    if (isToolAllowedByAcpSupplementPolicy(name, policy)) allowed.add(name)
  }
  return allowed
}

/** Stable cache signature for MCP bridge identity and hot-refresh comparison. */
export function acpSupplementPolicyKey(policy: AcpSupplementPolicyState): string {
  return JSON.stringify([
    policy.runtime ?? null,
    policy.supportsSessionFork,
    policy.createAgentSessionEnabled,
    policy.supplements.schedule,
    policy.supplements.cordisInspect,
    policy.hasHostSkills !== false,
    [...(policy.nativeAgentsSkills ?? [])].sort(),
  ])
}

const SKILL_CATALOG_LINE_RE = /^\s*-\s+`([^`]+)`\s*:/

/** Extract listed skill names from an `<available_skills>` snapshot text; undefined if no block is present. */
export function extractSkillCatalogNamesFromText(text: string): readonly string[] | undefined {
  const blockMatch = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(text)
  if (blockMatch === null) return undefined
  const names: string[] = []
  for (const line of (blockMatch[1] ?? '').split('\n')) {
    const match = SKILL_CATALOG_LINE_RE.exec(line)
    if (match !== null) names.push(match[1]!)
  }
  return names
}

/** Extract listed skill names from the newest valid `skill-catalog` message in a message sequence. */
export function extractSkillCatalogNamesFromMessages(
  messages: readonly { readonly source?: unknown; readonly content?: unknown }[],
): readonly string[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const source = message?.source
    if (typeof source !== 'object' || source === null || !('kind' in source) || source.kind !== 'skill-catalog') {
      continue
    }
    const entries = (source as { readonly entries?: unknown }).entries
    if (Array.isArray(entries)) {
      const names: string[] = []
      let valid = true
      for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null || typeof (entry as { name?: unknown }).name !== 'string') {
          valid = false
          break
        }
        names.push((entry as { name: string }).name)
      }
      if (valid) return names
    }
    if (Array.isArray(message?.content)) {
      const text = (message.content as readonly { readonly type?: unknown; readonly text?: unknown }[])
        .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
        .join('\n')
      const fromText = extractSkillCatalogNamesFromText(text)
      if (fromText !== undefined) return fromText
    }
  }
  return undefined
}

/** Extract listed skill names from a `skill-catalog` model-context snapshot list. */
export function extractSkillCatalogNamesFromSnapshots(
  snapshots: readonly { readonly source: string; readonly text: string }[] | undefined,
): readonly string[] | undefined {
  if (snapshots === undefined) return undefined
  const catalog = snapshots.find((snapshot) => snapshot.source === 'skill-catalog')
  return catalog === undefined ? undefined : extractSkillCatalogNamesFromText(catalog.text)
}

/**
 * Determine whether the ACP session has at least one usable DSH host skill after masking
 * built-in excluded skills and native `.agents/skills` overlaps.
 */
export function resolveHasHostSkills(input: {
  readonly supplements: ResolvedAcpSupplements
  readonly candidateTools?: Iterable<string>
  readonly catalogSkillNames?: readonly string[]
  readonly probedSkillNames?: readonly string[]
  readonly nativeAgentsSkills?: ReadonlySet<string>
}): boolean {
  const hasCua = new Set(input.candidateTools).has('cua_run_code')
  const skillNames = input.catalogSkillNames ?? input.probedSkillNames
  if (skillNames === undefined) return true
  const excluded = excludedAcpBuiltInSkills({ supplements: input.supplements }, hasCua)
  if (input.nativeAgentsSkills !== undefined) {
    for (const name of input.nativeAgentsSkills) excluded.add(name)
  }
  return skillNames.some((name) => !excluded.has(name))
}

/**
 * Guard invoked when the model calls the DSH `skill` tool over the ACP MCP bridge.
 * Prevents loading host skills whose paired tools are disabled or absent.
 */
export function blockedAcpSkillReason(
  skillName: unknown,
  policy: AcpSupplementPolicyState,
  availableTools: { has(name: string): boolean },
): string | undefined {
  const name = typeof skillName === 'string' ? skillName.trim() : ''
  if (name === 'dsh-upgrade-plugin') {
    return 'DSH skill "dsh-upgrade-plugin" is unavailable in ACP sessions because plugin_manager is withheld and host upgrades are managed outside ACP.'
  }
  if (name === 'dsh-doc' && !policy.supplements.cordisInspect) {
    return 'DSH skill "dsh-doc" is disabled because DSH host runtime inspection (cordis_inspect) is turned off in ACP settings. Enable "DSH host runtime inspection" in ACP host supplements to load this skill.'
  }
  if (name === 'office') return 'The DSH office skill is unavailable on ACP routes.'
  if (policy.nativeAgentsSkills?.has(name))
    return 'This skill belongs to the external Agent. Use its native skill loader.'
  if (name === 'computer-use' && !availableTools.has('cua_run_code')) {
    return 'DSH skill "computer-use" is unavailable because the host CUA plugin (cua_run_code) is not active in this ACP session.'
  }
  return undefined
}

/** External CLI agents that natively discover workspace instruction files (AGENTS.md / CLAUDE.md / .gemini). */
export function hasNativeWorkspaceInstructions(
  profileId: string,
  config?: Pick<AcpStubAgentConfig, 'runtime' | 'catalogId' | 'command'>,
): boolean {
  const runtime = effectiveRuntimeOf(profileId, config)
  if (runtime === 'antigravity' || runtime === 'codex' || runtime === 'claude') return true
  return (
    profileId === 'opencode' ||
    config?.catalogId === 'opencode' ||
    /(?:^|[\\/])opencode(?:\.exe|\.cmd)?$/i.test(config?.command ?? '')
  )
}

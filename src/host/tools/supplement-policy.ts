import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { effectiveRuntimeOf, type AcpAgentId, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import {
  ACP_AUTO_APPROVE_HOST_SUPPLEMENT_MODES,
  ACTION_VERIFIED_HOST_SUPPLEMENT_TOOLS,
  AUTO_APPROVED_VERIFIED_HOST_TOOLS,
  READ_ONLY_VERIFIED_HOST_SUPPLEMENT_TOOLS,
  isActionVerifiedHostSupplementTool,
  isAutoApproveHostSupplementMode,
  resolveVerifiedHostToolAutoApproval,
  type ResolvedAcpSupplements,
  type VerifiedHostToolAutoApprovalScope,
} from '../../contract/supplements.ts'

export {
  ACP_AUTO_APPROVE_HOST_SUPPLEMENT_MODES,
  ACTION_VERIFIED_HOST_SUPPLEMENT_TOOLS,
  AUTO_APPROVED_VERIFIED_HOST_TOOLS,
  READ_ONLY_VERIFIED_HOST_SUPPLEMENT_TOOLS,
  isActionVerifiedHostSupplementTool,
  isAutoApproveHostSupplementMode,
  resolveVerifiedHostToolAutoApproval,
  type VerifiedHostToolAutoApprovalScope,
}

/** Layer 1: Always-on DSH host base tools exposed to every ACP route (skill is dynamically gated on hasHostSkills). */
export const ALWAYS_ON_HOST_TOOLS: ReadonlySet<string> = new Set(['present', 'ask_user_question', 'todo_write'])

/**
 * Lightweight Layer-1 DSH UI and skill tools marked `_meta["antigravity/alwaysLoad"] = true`
 * on Antigravity MCP `tools/list` so `agy 1.6.1+` exposes their schemas eagerly alongside
 * native tools without forcing bulk external `mcp__*` connectors or optional groups eager.
 */
export const ANTIGRAVITY_EAGER_HOST_TOOLS: ReadonlySet<string> = AUTO_APPROVED_VERIFIED_HOST_TOOLS

/** Bundled DSH skills always masked in ACP sessions regardless of toggle state. */
export const ALWAYS_EXCLUDED_ACP_SKILLS: ReadonlySet<string> = new Set(['dsh-upgrade-plugin'])

/** Layer 1: DSH MCP resource tools registered by @deepseek-ai/dsh-mcp-resources. */
export const HOST_MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

/** Layer 3A: Office document supplement tools (gated by acpSupplements.office). */
export const OFFICE_SUPPLEMENT_TOOLS: ReadonlySet<string> = new Set([
  'document_convert',
  'document_recalculate',
  'document_render',
  'load_workspace_dependencies',
])

/** Layer 3A: Persistent schedule supplement tools (gated by acpSupplements.schedule). */
export const SCHEDULE_SUPPLEMENT_TOOLS: ReadonlySet<string> = new Set([
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
])

/** Layer 3B: Worktree tools (host plugin + session/fork capability gated). */
export const WORKTREE_SUPPLEMENT_TOOLS: ReadonlySet<string> = new Set(['enter_worktree', 'exit_worktree'])

/** Runtime and user-configured inputs governing the ACP route-level three-layer tool whitelist. */
export interface AcpSupplementPolicyState {
  readonly runtime: AcpAgentId | undefined
  readonly supportsSessionFork: boolean
  readonly supplements: ResolvedAcpSupplements
  readonly createAgentSessionEnabled: boolean
  /** Whether at least one non-masked DSH host skill is available (defaults to true when omitted). */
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
  return name.startsWith('mcp__') || HOST_MCP_RESOURCE_TOOLS.has(name)
}

/**
 * Strict route-level three-layer whitelist for DSH tools bridged into an ACP session.
 * Default-deny: any tool not explicitly admitted by Layer 1, 2, 3A, or 3B is withheld
 * so ACP backends keep native priority for file/shell/search/web-search/plan/goal/subagent work.
 */
export function isToolAllowedByAcpSupplementPolicy(name: string, policy: AcpSupplementPolicyState): boolean {
  // Layer 1: Always-on host base + dynamically gated skill loader + external MCP connector tools
  if (ALWAYS_ON_HOST_TOOLS.has(name) || isHostMcpTool(name)) return true
  if (name === 'skill') return policy.hasHostSkills !== false

  // Layer 2: Automatic backend-gap supplements
  if (name === 'web_fetch') return policy.runtime !== 'antigravity'
  if (name === 'read_image') {
    return policy.runtime === 'antigravity' && policy.supplements.office && policy.supplements.agyReadImageFallback
  }

  // Layer 3A: Plugin-settings optional enhancements (all off by default)
  if (OFFICE_SUPPLEMENT_TOOLS.has(name)) return policy.supplements.office
  if (SCHEDULE_SUPPLEMENT_TOOLS.has(name)) return policy.supplements.schedule
  if (name === 'cordis_inspect') return policy.supplements.cordisInspect

  // Layer 3B: Host-linked features & protocol capability gates
  if (name === 'create_agent_session') return policy.createAgentSessionEnabled
  if (name === 'cua_run_code') return true
  if (name.startsWith('forge_')) return true
  if (WORKTREE_SUPPLEMENT_TOOLS.has(name)) return policy.supportsSessionFork

  return false
}

/**
 * Filter candidate DSH tools through the ACP three-layer whitelist.
 * Keeps PTC root (`run_code` as sole root entry) self-consistent when active,
 * while strictly applying the whitelist for standard native tool registries.
 */
export function resolveAcpSupplementTools(
  candidateTools: Iterable<string>,
  policy: AcpSupplementPolicyState,
): Set<string> {
  const candidates = [...new Set(candidateTools)]
  if (candidates.length === 1 && candidates[0] === RUN_CODE_NAME) {
    return new Set([RUN_CODE_NAME])
  }
  const allowed = new Set<string>()
  for (const name of candidates) {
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
    policy.supplements.office,
    policy.supplements.schedule,
    policy.supplements.cordisInspect,
    policy.supplements.agyReadImageFallback,
    policy.hasHostSkills !== false,
  ])
}

/**
 * Built-in DSH skills masked from ACP sessions under the current supplement policy.
 * Always hides `dsh-upgrade-plugin` (requires blocked `plugin_manager` / internal app.asar),
 * hides `office` unless office supplement is on, hides `dsh-doc` unless cordisInspect is on,
 * and hides `computer-use` unless `cua_run_code` is active in the session.
 */
export function excludedAcpBuiltInSkills(
  policy: Pick<AcpSupplementPolicyState, 'supplements'>,
  hasCuaTool: boolean,
): Set<string> {
  const excluded = new Set<string>(ALWAYS_EXCLUDED_ACP_SKILLS)
  if (!policy.supplements.office) excluded.add('office')
  if (!policy.supplements.cordisInspect) excluded.add('dsh-doc')
  if (!hasCuaTool) excluded.add('computer-use')
  return excluded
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
  if (input.supplements.office || input.supplements.cordisInspect) return true
  if (input.candidateTools !== undefined) {
    for (const name of input.candidateTools) {
      if (name === 'cua_run_code') return true
    }
  }
  const skillNames = input.catalogSkillNames ?? input.probedSkillNames
  if (skillNames === undefined) return true
  const excluded = excludedAcpBuiltInSkills({ supplements: input.supplements }, false)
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
  if (name === 'office' && !policy.supplements.office) {
    return 'DSH skill "office" is disabled because the Office host supplement is turned off in ACP settings. Enable "Office document processing" in ACP host supplements to load this skill and its document_* tools.'
  }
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

/** External CLI agents that natively scan workspace/user `.agents/skills` directories. */
export function hasNativeAgentsSkills(
  profileId: string,
  config?: Pick<AcpStubAgentConfig, 'runtime' | 'catalogId' | 'command'>,
): boolean {
  const runtime = effectiveRuntimeOf(profileId, config)
  return runtime === 'antigravity' || runtime === 'codex'
}

/** Identify DSH skill entries originating from `.agents/skills` that overlap with native backend discovery. */
export function isNativeAgentsSkillEntry(entry: { readonly source?: string; readonly path?: string }): boolean {
  if (entry.source === 'project-agents' || entry.source === 'user-agents') return true
  if (typeof entry.path === 'string') {
    const normalized = entry.path.replaceAll('\\', '/')
    if (normalized.includes('/.agents/skills/')) return true
  }
  return false
}

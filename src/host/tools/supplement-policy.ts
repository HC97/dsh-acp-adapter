import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { effectiveRuntimeOf, type AcpAgentId, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import type { ResolvedAcpSupplements } from '../../contract/supplements.ts'

/** Layer 1: Always-on DSH host base tools exposed to every ACP route. */
export const ALWAYS_ON_HOST_TOOLS: ReadonlySet<string> = new Set([
  'present',
  'ask_user_question',
  'todo_write',
  'skill',
])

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
  // Layer 1: Always-on host base + external MCP connector tools
  if (ALWAYS_ON_HOST_TOOLS.has(name) || isHostMcpTool(name)) return true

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
  ])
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

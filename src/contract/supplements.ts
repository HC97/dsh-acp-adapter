import { effectiveRuntimeOf, type AcpStubAgentConfig } from './agent-config.ts'

// Only these built-ins can participate in both discovery and verified
// approval. Third-party connectors never inherit approval from a prefix.
type Gate = 'base' | 'skill' | 'resource' | 'web' | 'inspect' | 'schedule' | 'worktree' | 'session' | 'cua'
type Approval = 'interactive' | 'read' | 'action'
const builtins = new Map<string, readonly [Gate, Approval]>([
  ['present', ['base', 'interactive']],
  ['ask_user_question', ['base', 'interactive']],
  ['todo_write', ['base', 'interactive']],
  ['skill', ['skill', 'interactive']],
  ['list_mcp_resources', ['resource', 'read']],
  ['list_mcp_resource_templates', ['resource', 'read']],
  ['read_mcp_resource', ['resource', 'read']],
  ['web_fetch', ['web', 'read']],
  ['cordis_inspect', ['inspect', 'read']],
  ['schedule_list', ['schedule', 'read']],
  ['schedule_view', ['schedule', 'read']],
  ['schedule_create', ['schedule', 'action']],
  ['schedule_edit', ['schedule', 'action']],
  ['enter_worktree', ['worktree', 'action']],
  ['exit_worktree', ['worktree', 'action']],
  ['create_agent_session', ['session', 'action']],
  ['cua_run_code', ['cua', 'action']],
])
export const HOST_MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set(
  [...builtins].filter(([, [gate]]) => gate === 'resource').map(([name]) => name),
)
export function supplementGate(name: string) {
  if (name.startsWith('mcp__')) return 'connector'
  if (name.startsWith('forge_')) return 'forge'
  return builtins.get(name)?.[0]
}
export function isInteractiveSupplement(name: string) {
  return builtins.get(name)?.[1] === 'interactive'
}

/**
 * External Agent permission mode wire IDs at or above the `Auto` / `agent` autonomous tier
 * (`auto` on Antigravity/CodeBuddy/Claude/Devin, `agent` & `agent-full-access` on Codex,
 * `dontAsk` & `bypassPermissions` on Claude, and Devin autonomous tiers).
 */
export const ACP_AUTO_APPROVE_HOST_SUPPLEMENT_MODES: ReadonlySet<string> = new Set([
  'auto',
  'agent',
  'agent-full-access',
  'dontAsk',
  'bypassPermissions',
  'smart',
  'autonomous',
  'bypass',
  'yolo',
  'dangerous',
])

export type VerifiedHostToolAutoApprovalScope = 'always' | 'once' | false

export function isActionVerifiedHostSupplementTool(toolName: string): boolean {
  return builtins.get(toolName)?.[1] === 'action' || supplementGate(toolName) === 'forge'
}

export function isAutoApproveHostSupplementMode(modeId: string | undefined): boolean {
  return typeof modeId === 'string' && ACP_AUTO_APPROVE_HOST_SUPPLEMENT_MODES.has(modeId)
}

/**
 * Decide whether a cryptographically verified DSH host MCP bridge tool call should be
 * auto-approved at the ACP gate under the session's current external Agent permission mode:
 * - `'always'`: unconditional Layer-1 UI & skill tools (`present`, `ask_user_question`, `todo_write`, `skill`);
 * - `'once'`: read-only built-in DSH supplements in any mode, or action built-in DSH supplements
 *   when the external Agent is in an `Auto` / `agent` (or higher) mode (`once` avoids remote caching
 *   so downgrading the session mode mid-conversation takes effect immediately on the next call);
 * - `false`: action supplements in lower modes (`default`, `accept-edits`, `workspace-write`, `plan`,
 *   `read-only`, or unknown) and all external third-party `mcp__*` connectors in every mode.
 */
export function resolveVerifiedHostToolAutoApproval(
  toolName: string,
  sessionModeId?: string,
): VerifiedHostToolAutoApprovalScope {
  if (isInteractiveSupplement(toolName)) return 'always'
  if (toolName.startsWith('mcp__')) return false
  if (builtins.get(toolName)?.[1] === 'read') return 'once'
  if (isActionVerifiedHostSupplementTool(toolName) && isAutoApproveHostSupplementMode(sessionModeId)) {
    return 'once'
  }
  return false
}

export interface HostToolMcpAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

/**
 * Standard MCP `ToolAnnotations` published on `tools/list` so MCP-compliant Agents can
 * classify built-in DSH host tools via the official protocol without per-Agent heuristics.
 * Imported third-party `mcp__*` connectors keep MCP's conservative defaults (`undefined`).
 */
export function hostToolMcpAnnotations(toolName: string): HostToolMcpAnnotations | undefined {
  if (toolName.startsWith('mcp__')) return undefined
  if (isInteractiveSupplement(toolName)) {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: toolName !== 'ask_user_question',
      openWorldHint: false,
    }
  }
  if (builtins.get(toolName)?.[1] === 'read') {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: toolName === 'web_fetch',
    }
  }
  if (toolName === 'cua_run_code') {
    return {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    }
  }
  if (isActionVerifiedHostSupplementTool(toolName)) {
    return {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    }
  }
  return undefined
}

/** Optional DSH host supplement switches for ACP routes; all default to false. */
export interface AcpSupplementsConfig {
  readonly schedule?: boolean
  readonly cordisInspect?: boolean
}

export const ACP_SUPPLEMENT_KEYS = ['schedule', 'cordisInspect'] as const

export type AcpSupplementKey = (typeof ACP_SUPPLEMENT_KEYS)[number]

export interface ResolvedAcpSupplements {
  readonly schedule: boolean
  readonly cordisInspect: boolean
}

/** Resolve optional supplement switches with all defaults false and dependent guards applied. */
export function resolveAcpSupplements(config?: AcpSupplementsConfig): ResolvedAcpSupplements {
  return {
    schedule: config?.schedule === true,
    cordisInspect: config?.cordisInspect === true,
  }
}

/** Bundled DSH skills always masked in ACP sessions regardless of toggle state. */
export const ALWAYS_EXCLUDED_ACP_SKILLS: ReadonlySet<string> = new Set(['dsh-upgrade-plugin', 'office'])

/**
 * Built-in DSH skills masked from ACP sessions under the current supplement policy.
 * Always hides `dsh-upgrade-plugin` (requires blocked `plugin_manager` / internal app.asar),
 * always hides `office`, hides `dsh-doc` unless cordisInspect is on,
 * and hides `computer-use` unless `cua_run_code` is active in the session.
 */
export function excludedAcpBuiltInSkills(
  policy: { readonly supplements: ResolvedAcpSupplements },
  hasCuaTool: boolean,
): Set<string> {
  const excluded = new Set<string>(ALWAYS_EXCLUDED_ACP_SKILLS)
  if (!policy.supplements.cordisInspect) excluded.add('dsh-doc')
  if (!hasCuaTool) excluded.add('computer-use')
  return excluded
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

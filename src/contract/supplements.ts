/**
 * Pure DSH Layer-1 UI interaction and read-only host skill loader tools (`present`,
 * `ask_user_question`, `todo_write`, `skill`). Cryptographically verified calls from
 * this session's own DSH MCP bridge are automatically approved across all modes without
 * extra popups (eliminating double prompts before `ask_user_question` cards).
 */
export const AUTO_APPROVED_VERIFIED_HOST_TOOLS: ReadonlySet<string> = new Set([
  'present',
  'ask_user_question',
  'todo_write',
  'skill',
])

/**
 * Read-only built-in DSH host supplement tools across Layers 1, 2, and 3A.
 * Safe to auto-approve (`once` per call) across all modes including `plan` / `read-only`,
 * matching native read-only tool behavior while keeping zero DSH-side approval overlap.
 */
export const READ_ONLY_VERIFIED_HOST_SUPPLEMENT_TOOLS: ReadonlySet<string> = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'web_fetch',
  'read_image',
  'cordis_inspect',
  'schedule_list',
  'schedule_view',
])

/**
 * Action / stateful built-in DSH host supplement tools across Layers 3A and 3B.
 * Auto-approved (`once` per call) only when the external Agent is in an autonomous execution
 * mode (`auto` / `agent` / `agent-full-access`, etc.) so DSH's own security gates (such as
 * CUA per-application consent and host capability switches) govern without redundant ACP popups,
 * while lowering the Agent mode (`default`, `accept-edits`, `workspace-write`, `plan`, `read-only`)
 * immediately restores ACP approval prompts. External third-party `mcp__*` connectors are excluded.
 */
export const ACTION_VERIFIED_HOST_SUPPLEMENT_TOOLS: ReadonlySet<string> = new Set([
  'cua_run_code',
  'document_convert',
  'document_recalculate',
  'document_render',
  'load_workspace_dependencies',
  'schedule_create',
  'schedule_edit',
  'create_agent_session',
  'enter_worktree',
  'exit_worktree',
])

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
  return ACTION_VERIFIED_HOST_SUPPLEMENT_TOOLS.has(toolName) || toolName.startsWith('forge_')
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
  if (AUTO_APPROVED_VERIFIED_HOST_TOOLS.has(toolName)) return 'always'
  if (toolName.startsWith('mcp__')) return false
  if (READ_ONLY_VERIFIED_HOST_SUPPLEMENT_TOOLS.has(toolName)) return 'once'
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
  if (AUTO_APPROVED_VERIFIED_HOST_TOOLS.has(toolName)) {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: toolName !== 'ask_user_question',
      openWorldHint: false,
    }
  }
  if (READ_ONLY_VERIFIED_HOST_SUPPLEMENT_TOOLS.has(toolName)) {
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
  readonly office?: boolean
  readonly schedule?: boolean
  readonly cordisInspect?: boolean
  readonly agyReadImageFallback?: boolean
}

export const ACP_SUPPLEMENT_KEYS = ['office', 'schedule', 'cordisInspect', 'agyReadImageFallback'] as const

export type AcpSupplementKey = (typeof ACP_SUPPLEMENT_KEYS)[number]

export interface ResolvedAcpSupplements {
  readonly office: boolean
  readonly schedule: boolean
  readonly cordisInspect: boolean
  readonly agyReadImageFallback: boolean
}

/** Resolve optional supplement switches with all defaults false and dependent guards applied. */
export function resolveAcpSupplements(config?: AcpSupplementsConfig): ResolvedAcpSupplements {
  const office = config?.office === true
  return {
    office,
    schedule: config?.schedule === true,
    cordisInspect: config?.cordisInspect === true,
    // AGY image read fallback only activates alongside Office document rendering.
    agyReadImageFallback: office && config?.agyReadImageFallback === true,
  }
}

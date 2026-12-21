/**
 * Pure, zero-dependency protocol-structural MCP call helpers shared across
 * `contract`, `domain/policy`, `agents`, and `host`.
 *
 * These helpers classify and unwrap MCP tool envelopes for presentation and
 * human approval cards across any MCP server (`dsh_host` or third-party MCP
 * servers); they never grant automatic permission authority on their own.
 */

export interface KnownMcpToolLookup {
  has(name: string): boolean
}

export function plainMcpRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? (value as Record<string, unknown>) : undefined
}

export function deepMcpValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      if (!deepMcpValueEqual(left[i], right[i])) return false
    }
    return true
  }
  const leftRec = plainMcpRecord(left)
  const rightRec = plainMcpRecord(right)
  if (leftRec !== undefined && rightRec !== undefined) {
    const leftKeys = Object.keys(leftRec)
    const rightKeys = Object.keys(rightRec)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.hasOwn(rightRec, key) || !deepMcpValueEqual(leftRec[key], rightRec[key])) return false
    }
    return true
  }
  return false
}

/**
 * Extract the MCP tool name from a server-qualified function identifier across standard
 * MCP client conventions (`mcp__<server>__<tool>`, `mcp:<server>:<tool>`, `mcp/<server>/<tool>`,
 * and `mcp_<server>_<tool>`). Single-underscore `mcp_<server>_<tool>` checks `knownTools` when
 * supplied so a sibling server whose name starts with `<server>_` is never misattributed.
 */
export function qualifiedMcpToolName(
  serverName: string,
  value: unknown,
  knownTools?: KnownMcpToolLookup,
): string | undefined {
  if (typeof value !== 'string' || serverName.length === 0) return undefined
  for (const prefix of [`mcp__${serverName}__`, `mcp:${serverName}:`, `mcp/${serverName}/`]) {
    if (value.startsWith(prefix)) {
      const tool = value.slice(prefix.length)
      return tool.length > 0 ? tool : undefined
    }
  }
  const singlePrefix = `mcp_${serverName}_`
  if (value.startsWith(singlePrefix)) {
    const tool = value.slice(singlePrefix.length)
    if (tool.length > 0 && (knownTools === undefined || knownTools.has(tool))) return tool
  }
  return undefined
}

export const MCP_DISPATCHER_SERVER_KEYS = ['server', 'serverName', 'ServerName', 'mcpServer', 'mcp_server'] as const
export const MCP_DISPATCHER_TOOL_KEYS = ['tool', 'toolName', 'ToolName', 'mcpTool', 'tool_name'] as const
export const MCP_DISPATCHER_ARG_KEYS = [
  'arguments',
  'Arguments',
  'params',
  'Params',
  'input',
  'Input',
  'args',
  'Args',
] as const
export const MCP_DISPATCHER_SUMMARY_KEYS = ['toolSummary', 'ToolSummary', 'description', 'Description'] as const
export const MCP_DISPATCHER_META_KEYS = [
  ...MCP_DISPATCHER_SUMMARY_KEYS,
  'WaitMsBeforeAsync',
  'waitMsBeforeAsync',
  'timeout',
  'Timeout',
] as const

export const NATIVE_NON_MCP_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'CommandLine',
  'command',
  'command_line',
  'cmd',
  'argv',
  'TargetFile',
  'AbsolutePath',
  'file_path',
  'TargetContent',
  'ReplacementContent',
  'patch',
  'questions',
])

const DISPATCHER_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  ...MCP_DISPATCHER_SERVER_KEYS,
  ...MCP_DISPATCHER_TOOL_KEYS,
  ...MCP_DISPATCHER_ARG_KEYS,
  ...MCP_DISPATCHER_SUMMARY_KEYS,
])

export function normalizeMcpDispatcherArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return value
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return plainMcpRecord(parsed) ?? value
  } catch {
    return value
  }
}

export interface GenericMcpToolCall {
  readonly server: string
  readonly tool: string
  readonly arguments?: unknown
  readonly hasArguments: boolean
  readonly outerSummary?: string
  readonly extraFields: Record<string, unknown>
}

function splitQualifiedMcpString(value: unknown): { server: string; tool: string } | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || /[\r\n;|&><`$]/.test(trimmed)) return undefined
  const match =
    /^mcp__([A-Za-z0-9_.-]{1,64}?)__([A-Za-z0-9_.-]+)$/.exec(trimmed) ??
    /^mcp:([A-Za-z0-9_.-]{1,64}?):([A-Za-z0-9_.-]+)$/.exec(trimmed) ??
    /^mcp\/([A-Za-z0-9_.-]{1,64}?)\/([A-Za-z0-9_.-]+)$/.exec(trimmed) ??
    /^(?:(?:Run|Call|Calling|Running|Invoke|Invoking|Execute|Executing)\s+)?mcp_(dsh_host|dsh|dshteam_[0-9a-f]{16}|[A-Za-z0-9.-]{1,64})_([A-Za-z0-9_.-]+)$/i.exec(
      trimmed,
    )
  if (match?.[1] && match[2]) return { server: match[1], tool: match[2] }
  return undefined
}

export function parseGenericMcpToolCall(call: {
  readonly name?: string | null | undefined
  readonly title?: string | null | undefined
  readonly rawInput?: unknown
  readonly _meta?: unknown
}): GenericMcpToolCall | undefined {
  const input = plainMcpRecord(call.rawInput)
  if (input !== undefined && !Object.keys(input).some((key) => NATIVE_NON_MCP_ENVELOPE_KEYS.has(key))) {
    const presentServerKeys = MCP_DISPATCHER_SERVER_KEYS.filter((key) => Object.hasOwn(input, key))
    const presentToolKeys = MCP_DISPATCHER_TOOL_KEYS.filter((key) => Object.hasOwn(input, key))
    if (presentServerKeys.length > 0 && presentToolKeys.length > 0) {
      let server: string | undefined
      for (const key of presentServerKeys) {
        const val = input[key]
        if (typeof val !== 'string' || val.trim() === '') return undefined
        if (server === undefined) server = val
        else if (server !== val) return undefined
      }
      let tool: string | undefined
      for (const key of presentToolKeys) {
        const val = input[key]
        if (typeof val !== 'string' || val.trim() === '') return undefined
        const normalized = server ? (qualifiedMcpToolName(server, val) ?? val) : val
        if (tool === undefined) tool = normalized
        else if (tool !== normalized) return undefined
      }
      const presentArgKeys = MCP_DISPATCHER_ARG_KEYS.filter((key) => Object.hasOwn(input, key))
      let resolvedArgs: unknown
      for (const [index, key] of presentArgKeys.entries()) {
        if (index === 0) resolvedArgs = input[key]
        else if (!deepMcpValueEqual(resolvedArgs, input[key])) return undefined
      }
      if (server !== undefined && tool !== undefined) {
        let outerSummary: string | undefined
        for (const key of MCP_DISPATCHER_SUMMARY_KEYS) {
          const val = input[key]
          if (typeof val === 'string' && val.trim() !== '') {
            outerSummary = val.trim()
            break
          }
        }
        const extraFields = Object.fromEntries(
          Object.entries(input).filter(([key]) => !DISPATCHER_ENVELOPE_KEYS.has(key)),
        )
        return {
          server,
          tool,
          ...(presentArgKeys.length > 0 ? { arguments: normalizeMcpDispatcherArguments(resolvedArgs) } : {}),
          hasArguments: presentArgKeys.length > 0,
          ...(outerSummary !== undefined ? { outerSummary } : {}),
          extraFields,
        }
      }
    }
  }

  if (input !== undefined && Object.keys(input).some((key) => NATIVE_NON_MCP_ENVELOPE_KEYS.has(key))) {
    return undefined
  }

  const meta = plainMcpRecord(call._meta)
  const mcpMeta = plainMcpRecord(meta?.mcp)
  if (
    typeof mcpMeta?.server === 'string' &&
    mcpMeta.server.length > 0 &&
    typeof mcpMeta.tool === 'string' &&
    mcpMeta.tool.length > 0
  ) {
    return {
      server: mcpMeta.server,
      tool: mcpMeta.tool,
      ...(call.rawInput !== undefined ? { arguments: call.rawInput } : {}),
      hasArguments: call.rawInput !== undefined,
      extraFields: {},
    }
  }

  const qualified =
    splitQualifiedMcpString(call.name) ??
    splitQualifiedMcpString(meta?.toolName ?? meta?.tool) ??
    splitQualifiedMcpString(plainMcpRecord(meta?.claudeCode)?.toolName) ??
    splitQualifiedMcpString(meta?.['cognition.ai/toolName']) ??
    splitQualifiedMcpString(call.title)
  if (qualified !== undefined) {
    return {
      server: qualified.server,
      tool: qualified.tool,
      ...(call.rawInput !== undefined ? { arguments: call.rawInput } : {}),
      hasArguments: call.rawInput !== undefined,
      extraFields: {},
    }
  }
  return undefined
}

/** Detect MCP tool calls (including incomplete streaming chunks before `rawInput` arrives). */
export function isLikelyMcpToolCall(call: {
  readonly name?: string | null | undefined
  readonly title?: string | null | undefined
  readonly rawInput?: unknown
  readonly _meta?: unknown
}): boolean {
  if (parseGenericMcpToolCall(call) !== undefined) return true
  const meta = plainMcpRecord(call._meta)
  if (meta?.is_mcp_tool_call === true) return true
  if (
    typeof (meta?.toolName ?? meta?.tool) === 'string' &&
    /^(?:call_mcp_tool|use_mcp_tool|mcp_tool|mcp[_:/])/i.test(String(meta?.toolName ?? meta?.tool).trim())
  ) {
    return true
  }
  if (
    typeof call.title === 'string' &&
    /^(?:MCP\s+Tool|Call\s+MCP\s+Tool|Use\s+MCP\s+Tool|(?:Run|Call|Calling|Invoke|Execute)\s+mcp[_:/]|mcp[_:/])/i.test(
      call.title.trim(),
    )
  ) {
    return true
  }
  return false
}

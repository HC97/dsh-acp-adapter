import { isDeepStrictEqual } from 'node:util'

/** Peer-specific evidence bound to a tool call in the current prompt. A missing name
 * means the peer supplied conflicting or incomplete identity for that operation. */
export interface CorrelatedMcpIdentity {
  readonly source: 'devin-meta'
  readonly qualifiedName?: string
}

export interface KnownToolLookup {
  has(name: string): boolean
}

/** Wire evidence is accepted only from ordinary ACP JSON objects. */
export function plainToolRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? (value as Record<string, unknown>) : undefined
}

/**
 * Extract the MCP tool name from a server-qualified function identifier across standard
 * MCP client conventions (`mcp__<server>__<tool>`, `mcp:<server>:<tool>`, `mcp/<server>/<tool>`,
 * and `mcp_<server>_<tool>`). Single-underscore `mcp_<server>_<tool>` checks `knownTools` when
 * supplied so a sibling server whose name starts with `<server>_` is never misattributed.
 */
export function qualifiedMcpTool(serverName: string, value: unknown, knownTools?: KnownToolLookup): string | undefined {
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

const DISPATCHER_SERVER_KEYS = ['server', 'serverName', 'ServerName', 'mcpServer', 'mcp_server'] as const
const DISPATCHER_TOOL_KEYS = ['tool', 'toolName', 'ToolName', 'mcpTool', 'tool_name'] as const
const DISPATCHER_ARG_KEYS = ['arguments', 'Arguments', 'params', 'Params', 'input', 'Input', 'args', 'Args'] as const
const DISPATCHER_META_KEYS = ['toolSummary', 'description'] as const
const DISPATCHER_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  ...DISPATCHER_SERVER_KEYS,
  ...DISPATCHER_TOOL_KEYS,
  ...DISPATCHER_ARG_KEYS,
  ...DISPATCHER_META_KEYS,
])

export interface McpDispatcherEnvelopeMatch {
  readonly tool?: string
  readonly arguments?: unknown
  readonly hasArguments?: boolean
  readonly unwrapped?: boolean
  readonly conflict?: boolean
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Protocol-structural parser for generic MCP dispatcher `rawInput` envelopes across ACP Agents
 * (`{ server, tool, arguments }`, `{ serverName, toolName, input }`, `{ ServerName, ToolName, Arguments }`,
 * or standalone ACP `is_mcp_tool_approval` permission envelopes).
 */
export function mcpDispatcherEnvelope(
  rawInput: unknown,
  serverName: string,
  requestMeta?: unknown,
  knownTools?: KnownToolLookup,
): McpDispatcherEnvelopeMatch | undefined {
  const input = plainToolRecord(rawInput)
  if (input === undefined || serverName.length === 0) return undefined

  const reqMeta = plainToolRecord(requestMeta)
  if (
    reqMeta?.is_mcp_tool_approval === true &&
    Object.hasOwn(input, 'serverName') &&
    Object.keys(input).every((key) => key === 'serverName' || key === 'description' || key === 'schema')
  ) {
    if (typeof input.serverName !== 'string' || input.serverName !== serverName) return { conflict: true }
    if (typeof input.description !== 'string') return { conflict: true }
    const pattern = new RegExp(
      `^Allow\\s+the\\s+${escapeRegExp(serverName)}\\s+MCP\\s+server\\s+to\\s+run\\s+tool\\s+"([A-Za-z0-9_.-]+)"\\?$`,
    )
    const match = pattern.exec(input.description.trim())
    return match?.[1] ? { tool: match[1], unwrapped: false } : { conflict: true }
  }

  const presentServerKeys = DISPATCHER_SERVER_KEYS.filter((key) => Object.hasOwn(input, key))
  if (presentServerKeys.length === 0) return undefined

  for (const key of presentServerKeys) {
    if (typeof input[key] !== 'string' || input[key] !== serverName) return { conflict: true }
  }

  if (Object.keys(input).some((key) => !DISPATCHER_ALLOWED_KEYS.has(key))) return undefined

  const presentToolKeys = DISPATCHER_TOOL_KEYS.filter((key) => Object.hasOwn(input, key))
  if (presentToolKeys.length === 0) return { conflict: true }

  let resolvedTool: string | undefined
  for (const key of presentToolKeys) {
    const raw = input[key]
    if (typeof raw !== 'string' || raw.length === 0) return { conflict: true }
    const normalized = qualifiedMcpTool(serverName, raw, knownTools) ?? raw
    if (resolvedTool === undefined) resolvedTool = normalized
    else if (resolvedTool !== normalized) return { conflict: true }
  }
  if (resolvedTool === undefined) return { conflict: true }

  const presentArgKeys = DISPATCHER_ARG_KEYS.filter((key) => Object.hasOwn(input, key))
  let resolvedArgs: unknown
  for (const [index, key] of presentArgKeys.entries()) {
    if (index === 0) resolvedArgs = input[key]
    else if (!isDeepStrictEqual(resolvedArgs, input[key])) return { conflict: true }
  }

  const isLegacyLowercase = Object.hasOwn(input, 'server') && Object.hasOwn(input, 'tool')
  return {
    tool: resolvedTool,
    ...(presentArgKeys.length > 0 ? { arguments: resolvedArgs, hasArguments: true } : {}),
    unwrapped: !isLegacyLowercase,
  }
}

const TITLE_ACTION_PREFIX =
  /^(?:(?:Run|Call|Calling|Running|Invoke|Invoking|Execute|Executing|Use|Using|MCP|Tool)\b[\s:-]*)+/i

/**
 * Extract an advertised MCP tool name from an ACP v1 `ToolCall.title` when the title explicitly
 * names both `serverName` and `<tool>` without shell metacharacters or multi-line command prose.
 */
export function serverQualifiedTitleTool(
  title: unknown,
  serverName: string,
  knownTools?: KnownToolLookup,
): string | undefined {
  if (typeof title !== 'string' || serverName.length === 0) return undefined
  const trimmed = title.trim()
  if (trimmed.length === 0 || /[\r\n;|&><`$]/.test(trimmed)) return undefined

  const direct = qualifiedMcpTool(serverName, trimmed, knownTools)
  if (direct !== undefined && /^[A-Za-z0-9_.-]+$/.test(direct)) return direct

  const stripped = trimmed.replace(TITLE_ACTION_PREFIX, '').trim()
  if (stripped !== trimmed) {
    const afterVerb = qualifiedMcpTool(serverName, stripped, knownTools)
    if (afterVerb !== undefined && /^[A-Za-z0-9_.-]+$/.test(afterVerb)) return afterVerb
  }

  const escapedServer = escapeRegExp(serverName)
  for (const pattern of [
    new RegExp(`^${escapedServer}\\s*(?::|/|·)\\s*([A-Za-z0-9_.-]+)$`),
    new RegExp(
      `^(?:Run|Call|Calling|Invoke|Execute)\\s+["']?([A-Za-z0-9_.-]+)["']?\\s+(?:from|on|in)\\s+(?:MCP\\s+server\\s+)?["']?${escapedServer}["']?$`,
      'i',
    ),
    new RegExp(
      `^Allow\\s+(?:the\\s+)?["']?${escapedServer}["']?\\s+MCP\\s+server\\s+to\\s+run\\s+tool\\s+["']?([A-Za-z0-9_.-]+)["']?\\??$`,
      'i',
    ),
  ]) {
    const match = pattern.exec(trimmed)
    const candidate = match?.[1]
    if (candidate && (knownTools === undefined || knownTools.has(candidate))) return candidate
  }
  return undefined
}

const NATIVE_NON_MCP_INPUT_KEYS = ['CommandLine', 'TargetFile', 'AbsolutePath'] as const
const BENIGN_AGENT_WRAPPER_KEYS: ReadonlySet<string> = new Set(['toolSummary'])

function extractParameterSpec(
  definitionParameters: unknown,
  visibleParameters: unknown,
): { readonly properties: ReadonlySet<string>; readonly required: readonly string[]; readonly hasSchema: boolean } {
  const properties = new Set<string>()
  const required = new Set<string>()
  let hasSchema = false

  const vis = plainToolRecord(visibleParameters)
  if (vis !== undefined) {
    const visProps = plainToolRecord(vis.properties)
    if (visProps !== undefined) {
      hasSchema = true
      for (const key of Object.keys(visProps)) properties.add(key)
    }
    if (Array.isArray(vis.required)) {
      hasSchema = true
      for (const item of vis.required) {
        if (typeof item === 'string' && item.length > 0) required.add(item)
      }
    }
  }

  const def = plainToolRecord(definitionParameters)
  if (def !== undefined) {
    if (def.type === 'object' || Object.hasOwn(def, 'properties') || Object.hasOwn(def, 'required')) {
      const defProps = plainToolRecord(def.properties)
      if (defProps !== undefined) {
        hasSchema = true
        for (const key of Object.keys(defProps)) properties.add(key)
      }
      if (Array.isArray(def.required)) {
        hasSchema = true
        for (const item of def.required) {
          if (typeof item === 'string' && item.length > 0) required.add(item)
        }
      }
    } else {
      const keys = Object.keys(def)
      if (keys.length > 0) {
        hasSchema = true
        for (const key of keys) {
          properties.add(key)
          const entry = plainToolRecord(def[key])
          if (entry?.required === true) required.add(key)
        }
      }
    }
  }

  return { properties, required: [...required], hasSchema }
}

/**
 * Verify that an ACP v1 direct MCP tool call carries a concrete plain-object `rawInput`
 * satisfying the advertised DSH tool's required parameters and containing no unadvertised
 * native Agent execution/file parameters. Title-only requests with `rawInput === undefined`
 * intentionally return `false` so manual revocation-only titles never gain approval authority.
 */
export function directMcpArgumentsCompatible(
  rawInput: unknown,
  definitionParameters: unknown,
  visibleParameters?: unknown,
): boolean {
  const args = plainToolRecord(rawInput)
  if (args === undefined) return false
  const spec = extractParameterSpec(definitionParameters, visibleParameters)

  for (const nativeKey of NATIVE_NON_MCP_INPUT_KEYS) {
    if (Object.hasOwn(args, nativeKey) && !spec.properties.has(nativeKey)) return false
  }
  for (const req of spec.required) {
    if (!Object.hasOwn(args, req)) return false
  }
  if (spec.required.length === 0 && spec.hasSchema && spec.properties.size > 0) {
    const businessKeys = Object.keys(args).filter((key) => !BENIGN_AGENT_WRAPPER_KEYS.has(key))
    if (businessKeys.length > 0 && !businessKeys.some((key) => spec.properties.has(key))) return false
  }
  return true
}

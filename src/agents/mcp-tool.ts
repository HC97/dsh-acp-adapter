import { isDeepStrictEqual } from 'node:util'
import {
  isLikelyMcpToolCall,
  MCP_DISPATCHER_ARG_KEYS,
  MCP_DISPATCHER_META_KEYS,
  MCP_DISPATCHER_SERVER_KEYS,
  MCP_DISPATCHER_TOOL_KEYS,
  NATIVE_NON_MCP_ENVELOPE_KEYS,
  normalizeMcpDispatcherArguments,
  parseGenericMcpToolCall,
  plainMcpRecord,
  qualifiedMcpToolName,
  type GenericMcpToolCall,
  type KnownMcpToolLookup,
} from '../contract/mcp-call.ts'

export { isLikelyMcpToolCall, parseGenericMcpToolCall, type GenericMcpToolCall }

/** Peer-specific evidence bound to a tool call in the current prompt. A missing name
 * means the peer supplied conflicting or incomplete identity for that operation. */
export interface CorrelatedMcpIdentity {
  readonly source: 'devin-meta'
  readonly qualifiedName?: string
}

export type KnownToolLookup = KnownMcpToolLookup

/** Wire evidence is accepted only from ordinary ACP JSON objects. */
export const plainToolRecord = plainMcpRecord

export const qualifiedMcpTool = qualifiedMcpToolName

const DISPATCHER_CORE_AND_META_KEYS: ReadonlySet<string> = new Set([
  ...MCP_DISPATCHER_SERVER_KEYS,
  ...MCP_DISPATCHER_TOOL_KEYS,
  ...MCP_DISPATCHER_ARG_KEYS,
  ...MCP_DISPATCHER_META_KEYS,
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

  const presentServerKeys = MCP_DISPATCHER_SERVER_KEYS.filter((key) => Object.hasOwn(input, key))
  if (presentServerKeys.length === 0) return undefined

  for (const key of presentServerKeys) {
    if (typeof input[key] !== 'string' || input[key] !== serverName) return { conflict: true }
  }

  if (Object.keys(input).some((key) => NATIVE_NON_MCP_ENVELOPE_KEYS.has(key))) return { conflict: true }

  const presentToolKeys = MCP_DISPATCHER_TOOL_KEYS.filter((key) => Object.hasOwn(input, key))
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

  const presentArgKeys = MCP_DISPATCHER_ARG_KEYS.filter((key) => Object.hasOwn(input, key))
  let resolvedArgs: unknown
  for (const [index, key] of presentArgKeys.entries()) {
    if (index === 0) resolvedArgs = input[key]
    else if (!isDeepStrictEqual(resolvedArgs, input[key])) return { conflict: true }
  }
  const normalizedArgs = presentArgKeys.length > 0 ? normalizeMcpDispatcherArguments(resolvedArgs) : undefined

  const isLegacyLowercase = Object.hasOwn(input, 'server') && Object.hasOwn(input, 'tool')
  const hasUnknownOuterKeys = Object.keys(input).some((key) => !DISPATCHER_CORE_AND_META_KEYS.has(key))
  return {
    tool: resolvedTool,
    ...(presentArgKeys.length > 0 ? { arguments: normalizedArgs, hasArguments: true } : {}),
    unwrapped: !isLegacyLowercase && !hasUnknownOuterKeys,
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

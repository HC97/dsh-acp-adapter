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

/** Explicit native shell/filesystem function names that must never be accepted as an outer MCP router wrapper. */
export const NATIVE_OUTER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'run_command',
  'exec_command',
  'read_file',
  'view_file',
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'apply_patch',
])

export function explicitForeignQualifiedMcpTool(value: unknown, serverName: string): boolean {
  if (typeof value !== 'string') return false
  if (!value.startsWith('mcp__') && !value.startsWith('mcp:') && !value.startsWith('mcp/')) return false
  return qualifiedMcpTool(serverName, value) === undefined
}

/**
 * When `rawInput` is verified as a protocol-level MCP router envelope targeting `serverName` and `targetTool`,
 * allow any generic outer router function name (e.g. `call_mcp_tool`, `DeferExecuteTool`, `use_mcp_tool`,
 * `invoke_mcp`) and reject only explicit identity conflicts.
 */
export function isOuterRouterNameConflicting(
  outerName: string | null | undefined,
  targetTool: string,
  serverName: string,
  knownTools?: KnownToolLookup,
): boolean {
  if (outerName == null || outerName === targetTool) return false
  if (explicitForeignQualifiedMcpTool(outerName, serverName)) return true
  const qualified = qualifiedMcpTool(serverName, outerName, knownTools)
  if (qualified !== undefined) return qualified !== targetTool
  if (knownTools?.has(outerName)) return true
  if (NATIVE_OUTER_TOOL_NAMES.has(outerName)) return true
  return false
}

export interface McpDispatcherEnvelopeOptions {
  /** Allow an envelope with no argument field (e.g. non-CodeBuddy `_meta.is_mcp_tool_call === true` pre-notification). */
  readonly allowMissingArguments?: boolean
}

export interface McpDispatcherEnvelopeMatch {
  readonly tool?: string
  readonly arguments?: unknown
  readonly hasArguments?: boolean
  readonly unwrapped?: boolean
  readonly conflict?: boolean
  /** True when matched via `{ <toolKey>: "mcp__<server>__<tool>", <argKey>: {...} }` without explicit server key. */
  readonly qualifiedToolEnvelope?: boolean
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Protocol-structural parser for generic MCP dispatcher `rawInput` envelopes across ACP Agents:
 * - explicit dual-field router envelopes (`{ server, tool, arguments }`, `{ serverName, toolName, input }`,
 *   `{ ServerName, ToolName, Arguments }`, etc.)
 * - qualified tool-name router envelopes (`{ toolName: "mcp__<server>__<tool>", params: {...} }`,
 *   `mcp:<server>:<tool>`, `mcp/<server>/<tool>`)
 * - standalone ACP `is_mcp_tool_approval` permission envelopes
 */
export function mcpDispatcherEnvelope(
  rawInput: unknown,
  serverName: string,
  requestMeta?: unknown,
  knownTools?: KnownToolLookup,
  options?: McpDispatcherEnvelopeOptions,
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
  const presentToolKeys = MCP_DISPATCHER_TOOL_KEYS.filter((key) => Object.hasOwn(input, key))
  const presentArgKeys = MCP_DISPATCHER_ARG_KEYS.filter((key) => Object.hasOwn(input, key))

  if (presentServerKeys.length > 0) {
    for (const key of presentServerKeys) {
      if (typeof input[key] !== 'string' || input[key] !== serverName) return { conflict: true }
    }

    if (Object.keys(input).some((key) => NATIVE_NON_MCP_ENVELOPE_KEYS.has(key))) return { conflict: true }
    if (presentToolKeys.length === 0) return { conflict: true }

    let resolvedTool: string | undefined
    for (const key of presentToolKeys) {
      const raw = input[key]
      if (typeof raw !== 'string' || raw.length === 0) return { conflict: true }
      const isAdvertisedBridgedConnector = raw.startsWith('mcp__') && knownTools?.has(raw) === true
      if (!isAdvertisedBridgedConnector && explicitForeignQualifiedMcpTool(raw, serverName)) return { conflict: true }
      const normalized = isAdvertisedBridgedConnector ? raw : (qualifiedMcpTool(serverName, raw, knownTools) ?? raw)
      if (resolvedTool === undefined) resolvedTool = normalized
      else if (resolvedTool !== normalized) return { conflict: true }
    }
    if (resolvedTool === undefined) return { conflict: true }

    let resolvedArgs: unknown
    for (const [index, key] of presentArgKeys.entries()) {
      if (index === 0) resolvedArgs = input[key]
      else if (!isDeepStrictEqual(resolvedArgs, input[key])) return { conflict: true }
    }

    let normalizedArgs: Record<string, unknown> | undefined
    if (presentArgKeys.length > 0) {
      const normalized = normalizeMcpDispatcherArguments(resolvedArgs)
      normalizedArgs = plainToolRecord(normalized)
      if (normalizedArgs === undefined) return { conflict: true }
    } else if (options?.allowMissingArguments !== true) {
      return { conflict: true }
    }

    const isLegacyLowercase = Object.hasOwn(input, 'server') && Object.hasOwn(input, 'tool')
    const hasUnknownOuterKeys = Object.keys(input).some((key) => !DISPATCHER_CORE_AND_META_KEYS.has(key))
    return {
      tool: resolvedTool,
      ...(presentArgKeys.length > 0 ? { arguments: normalizedArgs, hasArguments: true } : {}),
      unwrapped: !isLegacyLowercase && !hasUnknownOuterKeys,
    }
  }

  if (presentToolKeys.length === 0) return undefined

  const hasQualifiedToolField = presentToolKeys.some((key) => {
    const raw = input[key]
    return (
      qualifiedMcpTool(serverName, raw, knownTools) !== undefined || explicitForeignQualifiedMcpTool(raw, serverName)
    )
  })
  if (!hasQualifiedToolField) return undefined

  if (Object.keys(input).some((key) => NATIVE_NON_MCP_ENVELOPE_KEYS.has(key))) return { conflict: true }

  let resolvedTool: string | undefined
  for (const key of presentToolKeys) {
    const raw = input[key]
    if (typeof raw !== 'string' || raw.length === 0) return { conflict: true }
    if (explicitForeignQualifiedMcpTool(raw, serverName)) return { conflict: true }
    const normalized = qualifiedMcpTool(serverName, raw, knownTools) ?? raw
    if (resolvedTool === undefined) resolvedTool = normalized
    else if (resolvedTool !== normalized) return { conflict: true }
  }
  if (resolvedTool === undefined) return { conflict: true }

  let resolvedArgs: unknown
  for (const [index, key] of presentArgKeys.entries()) {
    if (index === 0) resolvedArgs = input[key]
    else if (!isDeepStrictEqual(resolvedArgs, input[key])) return { conflict: true }
  }

  let normalizedArgs: Record<string, unknown> | undefined
  if (presentArgKeys.length > 0) {
    const normalized = normalizeMcpDispatcherArguments(resolvedArgs)
    normalizedArgs = plainToolRecord(normalized)
    if (normalizedArgs === undefined) return { conflict: true }
  } else if (options?.allowMissingArguments !== true) {
    return { conflict: true }
  }

  const hasUnknownOuterKeys = Object.keys(input).some((key) => !DISPATCHER_CORE_AND_META_KEYS.has(key))
  return {
    tool: resolvedTool,
    ...(presentArgKeys.length > 0 ? { arguments: normalizedArgs, hasArguments: true } : {}),
    unwrapped: !hasUnknownOuterKeys,
    qualifiedToolEnvelope: true,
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

import { isIdentifiedPlanActivity } from '../../contract/identified-plan.ts'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { windowsPathForComparison } from '../../contract/windows-path.ts'
import { isAbsoluteWorkspacePath, pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { maxProgramCalls } from '../../contract/program-calls.ts'
import { isToolFileLabel } from '../../contract/tool-files.ts'
import { activityDiffsOf, completeDiffText } from '../../contract/activity-diffs.ts'
import { activityHostTerminalOutcome } from '../../contract/terminal-outcome.ts'
import {
  deepMcpValueEqual,
  isLikelyMcpToolCall,
  MCP_DISPATCHER_ARG_KEYS,
  MCP_DISPATCHER_SERVER_KEYS,
  MCP_DISPATCHER_TOOL_KEYS,
  NATIVE_NON_MCP_ENVELOPE_KEYS,
  normalizeMcpDispatcherArguments,
  parseGenericMcpToolCall,
  plainMcpRecord,
} from '../../contract/mcp-call.ts'
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { DiffHunk, TerminalBlockProps } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpActivityView } from '../data/acp-remote.ts'
import type { AcpLocaleKey } from './locales.ts'
import { activityToolOutput } from './activity-tool-output.ts'

export type ActivityTranslate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string

export type TerminalDetail = Pick<TerminalBlockProps, 'command' | 'cwd' | 'output' | 'exitCode' | 'signal' | 'running'>

export type ActivityPresentationRow = AcpActivityView & {
  readonly projectedChild?: { readonly parentSessionId: string; readonly childSessionId: string }
}

const GENERIC_MCP_ROUTER_NAME_RE =
  /^(?:call_mcp_tool|use_mcp_tool|mcp_tool|invoke_mcp_tool|run_mcp_tool|defer_?execute_?tool|mcp_router)$/i
const STREAMING_MCP_TITLE_TOOL_RE = /^(?:(?:Call|Use)\s+)?MCP\s+Tool(?:\s*[:：]\s*|\s+)([A-Za-z0-9_.:/-]+)$/i
const STREAMING_MCP_TITLE_FROM_RE =
  /^(?:Calling|Running|Invoking|Executing|Call|Run)\s+([A-Za-z0-9_.:/-]+)\s+from\s+([A-Za-z0-9_.-]{1,64})$/i
const GENERIC_SHELL_SUMMARY_RE =
  /^(?:(?:run|running|exec|execute|executing)\s+)?(?:(?:a|the)\s+)?(?:bash|sh|zsh|fish|shell|pwsh|powershell|cmd|terminal|command|script)(?:\s+(?:command|tool|activity|execution))?$/i
const GENERIC_SHELL_SUMMARY_ZH_RE = /^(?:(?:执行|运行)?命令|终端)$/
const RAW_TOOL_IDENTIFIER_RE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/

function normalizeShellWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function stripShellSummaryDecoration(value: string): string {
  let result = value.trim()
  if ((result.startsWith('`') && result.endsWith('`')) || (result.startsWith('"') && result.endsWith('"'))) {
    result = result.slice(1, -1).trim()
  }
  if (/^\$\s+/.test(result)) result = result.replace(/^\$\s+/, '').trim()
  result = result.replace(/(?:\.\.\.|…)+$/u, '').trim()
  return result
}

function meaningfulShellSummary(candidate: unknown, command: string): string | undefined {
  if (typeof candidate !== 'string') return undefined
  const trimmed = candidate.trim()
  if (trimmed === '') return undefined
  const normalized = normalizeShellWhitespace(trimmed)
  if (GENERIC_SHELL_SUMMARY_RE.test(normalized) || GENERIC_SHELL_SUMMARY_ZH_RE.test(normalized)) return undefined
  if (RAW_TOOL_IDENTIFIER_RE.test(normalized)) return undefined
  const normalizedCommand = normalizeShellWhitespace(command)
  if (normalizedCommand === '') return trimmed
  if (normalized.toLowerCase() === normalizedCommand.toLowerCase()) return undefined
  const unwrapped = normalizeShellWhitespace(stripShellSummaryDecoration(trimmed))
  if (unwrapped === '') return undefined
  if (unwrapped.toLowerCase() === normalizedCommand.toLowerCase()) return undefined
  if (normalizedCommand.startsWith(unwrapped)) return undefined
  const withoutRunPrefix = unwrapped.replace(/^(?:run|execute|running|executing)\s+/i, '').trim()
  if (withoutRunPrefix !== unwrapped) {
    const cleanCommandCandidate = normalizeShellWhitespace(stripShellSummaryDecoration(withoutRunPrefix))
    if (
      cleanCommandCandidate !== '' &&
      (cleanCommandCandidate.toLowerCase() === normalizedCommand.toLowerCase() ||
        normalizedCommand.startsWith(cleanCommandCandidate))
    ) {
      return undefined
    }
  }
  return trimmed
}

interface McpActivityCallProbe {
  readonly name?: string | null | undefined
  readonly title?: string | null | undefined
  readonly rawInput?: unknown
  readonly _meta?: unknown
}

interface ResolvedMcpActivityCall {
  readonly server?: string
  readonly tool: string
  readonly arguments?: unknown
  readonly hasArguments: boolean
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function detailValue(row: AcpActivityView): unknown {
  if (row.rawDetail === undefined) return row.rawDetailRef
  try {
    return JSON.parse(row.rawDetail) as unknown
  } catch {
    return row.rawDetail
  }
}

export function hasMeaningfulDetail(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.some(hasMeaningfulDetail)
  if (record(value)) return Object.values(value).some(hasMeaningfulDetail)
  return true
}

export function textContent(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(textContent)
  if (!record(value)) return []
  if (value.type === 'text' && typeof value.text === 'string') return [value.text]
  if (value.type === 'content') return textContent(value.content)
  return []
}

function joinTextContent(parts: readonly string[]): string | undefined {
  let result = ''
  for (const part of parts) {
    if (result !== '' && !result.endsWith('\n') && !part.startsWith('\n')) result += '\n'
    result += part
  }
  return result === '' ? undefined : result
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function json(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return '{}'
  }
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  const text = joinTextContent(textContent(value))
  return text ?? (hasMeaningfulDetail(value) ? json(value) : '')
}

function resolveMcpActivityCall(call: McpActivityCallProbe): ResolvedMcpActivityCall | undefined {
  const parsed = parseGenericMcpToolCall(call)
  if (parsed !== undefined) {
    return {
      server: parsed.server,
      tool: parsed.tool,
      ...(parsed.hasArguments ? { arguments: parsed.arguments } : {}),
      hasArguments: parsed.hasArguments,
    }
  }

  const input = plainMcpRecord(call.rawInput)
  const hasNativeNonMcpKey =
    input !== undefined && Object.keys(input).some((key) => NATIVE_NON_MCP_ENVELOPE_KEYS.has(key))

  if (input !== undefined && !hasNativeNonMcpKey) {
    const presentServerKeys = MCP_DISPATCHER_SERVER_KEYS.filter((key) => Object.hasOwn(input, key))
    const presentToolKeys = MCP_DISPATCHER_TOOL_KEYS.filter((key) => Object.hasOwn(input, key))
    if (presentServerKeys.length === 0 && presentToolKeys.length > 0) {
      let rawTool: string | undefined
      let validTool = true
      for (const key of presentToolKeys) {
        const val = input[key]
        if (typeof val !== 'string' || val.trim() === '') {
          validTool = false
          break
        }
        if (rawTool === undefined) rawTool = val
        else if (rawTool !== val) {
          validTool = false
          break
        }
      }
      if (validTool && rawTool !== undefined) {
        const presentArgKeys = MCP_DISPATCHER_ARG_KEYS.filter((key) => Object.hasOwn(input, key))
        let resolvedArgs: unknown
        let validArgs = true
        for (const [index, key] of presentArgKeys.entries()) {
          if (index === 0) resolvedArgs = input[key]
          else if (!deepMcpValueEqual(resolvedArgs, input[key])) {
            validArgs = false
            break
          }
        }
        if (validArgs) {
          const normalizedArgs = presentArgKeys.length > 0 ? normalizeMcpDispatcherArguments(resolvedArgs) : undefined
          const qualifiedTool = parseGenericMcpToolCall({ name: rawTool })
          if (qualifiedTool !== undefined) {
            return {
              server: qualifiedTool.server,
              tool: qualifiedTool.tool,
              ...(presentArgKeys.length > 0 ? { arguments: normalizedArgs } : {}),
              hasArguments: presentArgKeys.length > 0,
            }
          }
          // Legacy persisted records may omit the server field on `{ tool, arguments }` envelopes.
          if (typeof input.tool === 'string' && Object.hasOwn(input, 'arguments')) {
            const legacyArgs = normalizeMcpDispatcherArguments(input.arguments)
            if (record(legacyArgs)) {
              return {
                tool: input.tool,
                arguments: legacyArgs,
                hasArguments: true,
              }
            }
          }
        }
      }
    }
  }

  // Preserve direct/meta qualified MCP identities even when tool arguments use shell/file keys like `command`.
  const direct = parseGenericMcpToolCall({ name: call.name, _meta: call._meta })
  if (direct !== undefined) {
    return {
      server: direct.server,
      tool: direct.tool,
      ...(call.rawInput !== undefined ? { arguments: call.rawInput } : {}),
      hasArguments: call.rawInput !== undefined,
    }
  }

  // Streaming chunks from generic MCP routers (`call_mcp_tool`, `use_mcp_tool`, `DeferExecuteTool`)
  // may arrive with only a title such as `"MCP Tool cua_run_code"` or `"Calling X from dsh"`.
  if (
    !hasNativeNonMcpKey &&
    (call.name === undefined || call.name === null || GENERIC_MCP_ROUTER_NAME_RE.test(call.name.trim())) &&
    typeof call.title === 'string'
  ) {
    const title = call.title.trim()
    const toolMatch = STREAMING_MCP_TITLE_TOOL_RE.exec(title)
    if (toolMatch?.[1] !== undefined) {
      const token = toolMatch[1]
      const qualified = parseGenericMcpToolCall({ name: token })
      return {
        ...(qualified !== undefined ? { server: qualified.server, tool: qualified.tool } : { tool: token }),
        ...(call.rawInput !== undefined ? { arguments: call.rawInput } : {}),
        hasArguments: call.rawInput !== undefined,
      }
    }
    const fromMatch = STREAMING_MCP_TITLE_FROM_RE.exec(title)
    if (fromMatch?.[1] !== undefined && fromMatch[2] !== undefined) {
      return {
        server: fromMatch[2],
        tool: fromMatch[1],
        ...(call.rawInput !== undefined ? { arguments: call.rawInput } : {}),
        hasArguments: call.rawInput !== undefined,
      }
    }
  }

  return undefined
}

export function isMcpActivityCall(call: McpActivityCallProbe): boolean {
  if (resolveMcpActivityCall(call) !== undefined) return true
  if (isLikelyMcpToolCall(call)) return true
  if (
    typeof call.name === 'string' &&
    (GENERIC_MCP_ROUTER_NAME_RE.test(call.name.trim()) || /^mcp[_:/]/i.test(call.name.trim()))
  ) {
    return true
  }
  return false
}

/** The official Claude producer emits a display fence alongside raw output.
 * Only unwrap that proven pair, never a fence inferred from terminal text. */
export function toolDisplayContent(value: Record<string, unknown>, failed: boolean): unknown {
  if (
    !['claude:Bash', 'claude:Edit', 'claude:Write'].includes(String(value.toolSource)) ||
    typeof value.rawOutput !== 'string' ||
    !Array.isArray(value.content) ||
    value.content.length !== 1
  )
    return value.content
  const atom = value.content[0]
  if (!record(atom) || atom.type !== 'content' || !record(atom.content) || atom.content.type !== 'text')
    return value.content
  const stdout = value.rawOutput
  const wrapped = atom.content.text
  const consoleWrapper = value.toolSource === 'claude:Bash' && wrapped === `\`\`\`console\n${stdout.trimEnd()}\n\`\`\``
  const errorWrapper = failed && wrapped === `\`\`\`\n${stdout}\n\`\`\``
  if (!consoleWrapper && !errorWrapper) return value.content
  return [{ ...atom, content: { ...atom.content, text: stdout } }]
}

/**
 * Project the common ACP execute shapes onto DSH's native terminal surface.
 * Codex reports formatted_output; Devin reports standard ACP text blocks and
 * a standalone exit-status line nested under content[].content.
 */
export function terminalDetail(row: AcpActivityView, value: unknown): TerminalDetail | undefined {
  if (!record(value)) return undefined
  const hostOutcome = activityHostTerminalOutcome(value, row.ownerDshSessionId)
  const rawInput = record(value.rawInput) ? value.rawInput : undefined
  const rawOutput = record(value.rawOutput) ? value.rawOutput : undefined
  const command = typeof rawInput?.command === 'string' ? rawInput.command : undefined
  if (
    command === undefined &&
    isMcpActivityCall({
      name: typeof value.toolName === 'string' ? value.toolName : undefined,
      title: row.presentation,
      rawInput: value.rawInput,
      _meta: value._meta,
    })
  ) {
    return undefined
  }
  const formatted =
    typeof value.formatted_output === 'string'
      ? value.formatted_output
      : typeof rawOutput?.formatted_output === 'string'
        ? rawOutput.formatted_output
        : undefined

  let nestedExitCode: number | undefined
  const nestedOutput: string[] = []
  for (const part of textContent(toolDisplayContent(value, row.status === 'failed' || row.status === 'cancelled'))) {
    const exit = /^Exited with code (-?\d+)$/.exec(part.trim())
    if (exit?.[1] !== undefined) {
      const parsed = Number(exit[1])
      if (Number.isSafeInteger(parsed)) nestedExitCode = parsed
    } else {
      nestedOutput.push(part)
    }
  }
  if (value.toolKind !== 'execute' && command === undefined && formatted === undefined && nestedExitCode === undefined)
    return undefined
  if (nestedOutput.length === 0) nestedOutput.push(...textContent(value.rawOutput))
  const output =
    formatted ??
    joinTextContent(nestedOutput) ??
    (nestedOutput.length > 0 ? '' : typeof value.rawOutput === 'string' ? value.rawOutput : undefined)
  const exitCode =
    hostOutcome === undefined
      ? (integer(value.exitCode) ??
        integer(value.exit_code) ??
        integer(rawOutput?.exitCode) ??
        integer(rawOutput?.exit_code) ??
        nestedExitCode)
      : (hostOutcome.exitCode ?? undefined)
  const signal =
    hostOutcome === undefined
      ? typeof value.signal === 'string'
        ? value.signal
        : typeof rawOutput?.signal === 'string'
          ? rawOutput.signal
          : undefined
      : (hostOutcome.signal ?? undefined)

  return {
    command: command ?? row.presentation,
    ...(typeof rawInput?.cwd === 'string' ? { cwd: rawInput.cwd } : {}),
    ...(output === undefined ? {} : { output }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(signal === undefined ? {} : { signal }),
    running: row.status === 'running',
  }
}

/** Legacy audit rows may be incomplete; never compare their truncated file sides. */
export function activityDiffs(row: AcpActivityView, detail: unknown): DiffHunk[] {
  if (row.display !== undefined) {
    const { diffs, hostFileTool } = row.display
    if (!diffs?.length) return []
    // Older journals sometimes derived a creation solely from input.content.
    const first = diffs[0]!
    if (
      !hostFileTool &&
      diffs.length === 1 &&
      first.oldText === null &&
      record(detail) &&
      detail.toolKind === 'edit' &&
      record(detail.rawInput) &&
      (detail.rawInput.path ?? detail.rawInput.file_path) === first.path &&
      detail.rawInput.content === first.newText &&
      !(Array.isArray(detail.content) && detail.content.some((item) => record(item) && item.type === 'diff'))
    )
      return []
    if (
      diffs.some(
        (d) =>
          !completeDiffText(d.path) ||
          !completeDiffText(d.newText) ||
          (d.oldText !== null && !completeDiffText(d.oldText)),
      )
    )
      return []
    return [...diffs]
  }
  if (/\[truncated\]|\[nested value omitted\]|\[redacted\]/.test(row.rawDetail ?? '')) return []
  return activityDiffsOf(detail)
}

/** Use one recorded absolute location only when it identifies the tool's file target. */
export function operationFilePath(detail: Record<string, unknown>, target: unknown): string | undefined {
  if (typeof target !== 'string' || target === '' || !Array.isArray(detail.locations) || detail.locations.length !== 1)
    return undefined
  const location = detail.locations[0]
  if (!record(location) || typeof location.path !== 'string' || !isAbsoluteWorkspacePath(location.path))
    return undefined
  const windows =
    /^[A-Za-z]:[/\\]/.test(location.path) ||
    location.path.startsWith('\\\\') ||
    (location.path.startsWith('//') && target.startsWith('\\\\'))
  const absolute = windows ? windowsPathForComparison(location.path) : location.path
  const file = windows ? windowsPathForComparison(target) : target
  if (isAbsoluteWorkspacePath(target)) return absolute === file ? location.path : undefined
  const parts = file.split('/').filter((part) => part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '' || part === '..' || /[*?\[\]]/.test(part)))
    return undefined
  return absolute.endsWith(`/${parts.join('/')}`) ? location.path : undefined
}

// A settled root's relative file_path would open under the session's *current*
// directory. Keep the recorded location when proven, otherwise display only a label.
export function deferredFilePreview(row: AcpActivityView, t: ActivityTranslate) {
  const file = row.detailPaths?.[0]
  if (!file) return {}
  const absolute = isAbsoluteWorkspacePath(file)
  const detail = !absolute && row.detailPaths?.length === 1 ? detailValue(row) : undefined
  const path = record(detail) ? operationFilePath(detail, file) : undefined
  return {
    toolName: row.detailOperation ?? t('activity.title.fileNamed', { file: file.split(/[\\/]/).at(-1) ?? file }),
    rawInput: absolute || path !== undefined ? { file_path: file } : { description: file },
    ...(path !== undefined && { locations: [{ path }] }),
  }
}

export function projectionLinkOnly(value: unknown): boolean {
  if (!record(value) || typeof value.projectedChildSessionId !== 'string') return false
  return Object.keys(value).every(
    (key) => key === 'projectedChildSessionId' || key === 'resultCompleteness' || key === 'sourceToolCallId',
  )
}

function projectionMetadata(value: unknown): value is Record<string, unknown> {
  if (!record(value)) return false
  if (typeof value.projectedChildSessionId === 'string') return true
  return typeof value.sourceToolCallId === 'string' && value.projection === 'unavailable'
}

export function completedProjectedChild(row: AcpActivityView):
  | {
      readonly parentSessionId: string
      readonly childSessionId: string
    }
  | undefined {
  // Projection rows are staged before the durable child exists. Refreshing on
  // that running revision races the write, then exact-id deduplication would
  // suppress the completed revision that can actually be listed.
  if (row.status !== 'completed') return undefined
  const detail = detailValue(row)
  if (!record(detail)) return undefined
  if (typeof detail.projectedChildSessionId === 'string') {
    return { parentSessionId: row.ownerDshSessionId, childSessionId: detail.projectedChildSessionId }
  }
  if (typeof detail.childSessionId === 'string' && typeof detail.parentDshSessionId === 'string') {
    return { parentSessionId: detail.parentDshSessionId, childSessionId: detail.childSessionId }
  }
  return undefined
}

/** Unknown tool outcomes stay in the ACP activity surface; never fabricate a native result block. */
export function usesNativeActivityToolProjection(row: Pick<AcpActivityView, 'kind' | 'status'>): boolean {
  return row.kind === 'tool' && row.status !== 'unfinished'
}

function rootKey(row: AcpActivityView, toolCallId: string): string {
  return JSON.stringify([row.dshSessionId, row.ownerDshSessionId, row.promptAnchorMessageId, toolCallId])
}

function toolCallIdOfRoot(row: AcpActivityView): string | undefined {
  const anchoredPrefix = `${row.promptAnchorMessageId}:tool:`
  if (row.activityId.startsWith(anchoredPrefix)) return row.activityId.slice(anchoredPrefix.length)
  if (row.activityId.startsWith('tool:')) return row.activityId.slice('tool:'.length)
  return undefined
}

function toolContentIdentity(row: AcpActivityView): { readonly toolCallId: string } | undefined {
  const anchoredPrefix = `${row.promptAnchorMessageId}:`
  const relativeId = row.activityId.startsWith(anchoredPrefix)
    ? row.activityId.slice(anchoredPrefix.length)
    : row.activityId
  const contentPrefix = relativeId.startsWith('part:') ? 'part:' : relativeId.startsWith('tool:') ? 'tool:' : undefined
  if (contentPrefix === undefined) return undefined
  const match = /^([\s\S]*):(0|[1-9]\d*):(diff|terminal|resource|content)$/.exec(relativeId.slice(contentPrefix.length))
  if (match === null) return undefined
  const expectedKind =
    match[3] === 'diff' ? 'diff' : match[3] === 'terminal' ? 'terminal' : match[3] === 'resource' ? 'resource' : 'other'
  return row.kind === expectedKind ? { toolCallId: match[1]! } : undefined
}

/** Only adapter-owned metadata identifies a fallback; Agent titles remain wire data. */
function emptyToolPlaceholder(row: AcpActivityView, detail: unknown): boolean {
  if (row.kind !== 'tool' || !record(detail) || detail.titleSource !== 'adapter-fallback') return false
  const { titleSource: _titleSource, ...content } = detail
  return !hasMeaningfulDetail(content)
}

export function activityTitle(row: AcpActivityView, t: ActivityTranslate, detail: unknown = detailValue(row)): string {
  if (row.kind === 'tool' && record(detail) && detail.titleSource === 'adapter-fallback')
    return t('activity.title.tool')
  if (toolContentIdentity(row) === undefined) return row.presentation
  if (row.kind === 'terminal') return t('activity.title.terminal')
  if (row.kind === 'resource') return t('activity.title.resource')
  if (row.kind === 'other') return t('activity.title.output')
  if (row.kind === 'diff') {
    const path =
      record(detail) && typeof detail.path === 'string'
        ? detail.path
        : (row.display?.diffs?.[0]?.path ?? row.detailPaths?.[0])
    const file = path?.split(/[\\/]/).at(-1)
    return file ? t('activity.title.fileNamed', { file }) : t('activity.title.file')
  }
  return row.presentation
}

/**
 * A projected child is navigation metadata for its source Tool call, not a
 * second operation in the parent transcript. Keep the source call, suppress
 * the link-only sidecar row, and suppress the content children already folded
 * into the source call. This leaves exactly one visible row per ACP Tool call.
 */
export function visibleActivityRows(
  rows: readonly AcpActivityView[],
  currentSessionId?: string,
): readonly ActivityPresentationRow[] {
  // Index the first root for each owner once. Content and projection rows
  // may arrive before the root, and different turns may reuse a tool id.
  const roots = new Map<string, AcpActivityView>()
  const projections = new Map<string, AcpActivityView>()
  const hidden = new Set<AcpActivityView>()
  for (const row of rows) {
    if (row.kind === 'tool') {
      const id = toolCallIdOfRoot(row)
      if (id !== undefined) {
        const key = rootKey(row, id)
        if (!roots.has(key)) roots.set(key, row)
      }
    }
    const detail = detailValue(row)
    if (emptyToolPlaceholder(row, detail)) hidden.add(row)
    if (!projectionMetadata(detail)) continue
    hidden.add(row)
    if (typeof detail.sourceToolCallId === 'string') {
      const key = rootKey(row, detail.sourceToolCallId)
      if (!projections.has(key)) projections.set(key, row)
    }
  }
  const children = new Map<AcpActivityView, AcpActivityView>()
  for (const [key, projection] of projections) {
    const root = roots.get(key)
    if (root) children.set(root, projection)
  }
  return rows
    .filter((row) => {
      // Devin can publish an id-only child lifecycle row before the actual
      // delegation evidence arrives. It has no user-visible operation or data;
      // showing the adapter's fallback title would create a transient duplicate.
      if (
        (row.kind === 'review-decision' || row.kind === 'review-decline') &&
        currentSessionId !== undefined &&
        (row.dshSessionId !== currentSessionId || row.ownerDshSessionId !== currentSessionId)
      )
        return false
      if (row.kind === 'plan' && isIdentifiedPlanActivity(row.activityId) && row.status === 'cancelled') return false
      if (hidden.has(row)) return false
      const contentIdentity = row.kind === 'tool' ? undefined : toolContentIdentity(row)
      return contentIdentity === undefined || !roots.has(rootKey(row, contentIdentity.toolCallId))
    })
    .map((row) => {
      const projection = children.get(row)
      const projectedChild = projection === undefined ? undefined : completedProjectedChild(projection)
      return projectedChild === undefined ? row : { ...row, projectedChild }
    })
}

/** Reconstruct only the bounded, connected tree recorded by the Host. Old journals may lack it. */
export function programSubCalls(value: unknown): ToolCallBlock[] {
  if (
    !record(value) ||
    typeof value.rootCallId !== 'string' ||
    !Array.isArray(value.calls) ||
    value.calls.length > maxProgramCalls
  )
    return []
  const children = new Map<string, ToolCallBlock[]>()
  const ids = new Set([value.rootCallId])
  for (const row of value.calls) {
    if (
      !record(row) ||
      typeof row.callId !== 'string' ||
      ids.has(row.callId) ||
      typeof row.parentCallId !== 'string' ||
      typeof row.name !== 'string' ||
      typeof row.isError !== 'boolean' ||
      typeof row.seq !== 'number' ||
      !Number.isSafeInteger(row.seq) ||
      typeof row.time !== 'number' ||
      !Number.isFinite(row.time)
    )
      return []
    ids.add(row.callId)
    const siblings = children.get(row.parentCallId) ?? []
    const nested = children.get(row.callId) ?? []
    children.set(row.parentCallId, siblings)
    children.set(row.callId, nested)
    const argsRaw =
      isToolFileLabel(row.file) && !row.file.includes('/') && ['read', 'write', 'edit'].includes(row.name)
        ? JSON.stringify({ file_path: row.file })
        : '{}'
    siblings.push({
      kind: 'tool-result',
      callId: row.callId,
      parentCallId: row.parentCallId,
      name: row.name,
      seq: row.seq,
      time: row.time,
      callTime: null,
      call: { name: row.name, argsRaw },
      args: PartialArguments.fromText(argsRaw),
      content: [],
      isError: row.isError,
      subCalls: nested,
    })
  }
  const roots = children.get(value.rootCallId) ?? []
  // Each id has exactly one parent. Detached components (including cycles) are never reachable from the root.
  const reachable = (nodes: readonly ToolCallBlock[]): number =>
    nodes.reduce((n, child) => n + 1 + reachable(child.subCalls ?? []), 0)
  return reachable(roots) === value.calls.length ? roots : []
}

/** A wire label can disambiguate tools in history, never authorize one.
 * Preserve foreign server names even if a tool looks like a local shell/file operation.
 * Legacy transports prepended the same nonce to both the server and the tool. */
export function activityToolName(name: string, server: unknown) {
  if (server === undefined) {
    const qualified = parseGenericMcpToolCall({ name })
    if (qualified !== undefined) {
      server = qualified.server
      name = qualified.tool
    }
  }
  const bridge = typeof server === 'string' ? /^dshteam_([a-f0-9]{16})$/.exec(server) : null
  if (bridge && name.startsWith(`${bridge[1]}_`)) name = name.slice(17)
  if (server === 'dsh' || server === 'dsh_host' || bridge !== null) {
    // A DSH connector keeps its qualified name inside the bridge envelope.
    const nested = name.startsWith('mcp__') ? parseGenericMcpToolCall({ name }) : undefined
    if (nested === undefined) return { name }
    server = nested.server
    name = nested.tool
  }
  if (server === undefined) return { name }
  const source = typeof server === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(server) ? `MCP · ${server}` : 'MCP'
  return { name, source }
}

/** These display blocks never enter the agent loop, model context or permission system. */
export function nativeActivityToolBlock(
  row: AcpActivityView,
  externalAgentLabel?: string,
  externalAgentStatusLabel?: (status: string) => string,
  translateOutput?: ActivityTranslate,
  value: unknown = detailValue(row),
): ToolCallBlock {
  if (row.status === 'unfinished')
    throw new Error('An ACP activity without a reported result cannot be projected as a native tool result')
  const detail = record(value) ? value : {}
  const externalDelegations = Array.isArray(detail.externalDelegations)
    ? detail.externalDelegations.flatMap((item) =>
        record(item) && typeof item.label === 'string' && item.label.length > 0
          ? [
              {
                label: item.label,
                status: typeof item.status === 'string' ? item.status : 'unfinished',
              },
            ]
          : [],
      )
    : []
  const raw = detail.rawInput
  const presentation = translateOutput === undefined ? row.presentation : activityTitle(row, translateOutput, value)
  const detailToolName = typeof detail.toolName === 'string' ? detail.toolName : undefined
  const resolvedMcp = resolveMcpActivityCall({
    name: detailToolName,
    title: presentation,
    rawInput: raw,
    _meta: detail._meta,
  })
  const mcp = resolvedMcp !== undefined
  let input: unknown = resolvedMcp !== undefined ? (resolvedMcp.hasArguments ? resolvedMcp.arguments : undefined) : raw
  let name = detailToolName ?? presentation
  if (detail.toolSource === 'claude:Edit') name = 'edit'
  else if (detail.toolSource === 'claude:Write') name = 'write'
  if (resolvedMcp !== undefined) name = resolvedMcp.tool
  const reported = activityToolName(name, resolvedMcp?.server)
  name = reported.name
  const command = record(input) ? (input.command ?? input.cmd) : undefined
  const terminal = terminalDetail(row, value)
  const diffs = activityDiffs(row, value)
  const file = record(input) ? (input.file_path ?? input.path) : undefined
  let meta: unknown
  if (reported.source) {
    name = `${reported.source} · ${name}`
  } else if (typeof command === 'string' && (!mcp || /^(bash|pwsh|exec_command|shell)$/i.test(name))) {
    name = /^(pwsh|powershell)$/i.test(name) ? 'pwsh' : 'bash'
    const rawInputRecord = record(input) ? input : undefined
    const summary =
      meaningfulShellSummary(rawInputRecord?.description, command) ??
      meaningfulShellSummary(rawInputRecord?.toolSummary, command) ??
      meaningfulShellSummary(rawInputRecord?.tool_summary, command) ??
      meaningfulShellSummary(rawInputRecord?.summary, command) ??
      meaningfulShellSummary(detail.title, command) ??
      (detail.titleSource === 'adapter-fallback' ? undefined : meaningfulShellSummary(presentation, command))
    const description =
      summary ??
      (detail.titleSource === 'adapter-fallback' && (terminal?.exitCode !== undefined || terminal?.signal !== undefined)
        ? presentation
        : undefined)
    const restInput = rawInputRecord ? { ...rawInputRecord } : {}
    if (description === undefined && 'description' in restInput) delete restInput.description
    input = {
      ...restInput,
      command,
      ...(terminal?.cwd === undefined ? {} : { workdir: terminal.cwd }),
      ...(description === undefined ? {} : { description }),
    }
  } else if (diffs.length > 0) {
    name = row.display?.hostFileTool ?? (diffs.every((diff) => diff.oldText === null) ? 'write' : 'edit')
    const first = diffs[0]!
    input = {
      ...(record(input) ? input : {}),
      file_path: first.path,
      ...(name === 'write'
        ? { content: first.newText }
        : { old_string: first.oldText ?? '', new_string: first.newText }),
    }
    meta = { diffs }
  } else if (
    row.status === 'completed' &&
    name === 'write' &&
    record(input) &&
    typeof input.file_path === 'string' &&
    typeof input.content === 'string'
  ) {
    // DSH renders a settled write without hunks as a whole-file creation.
    // Keep its arguments and result in the generic view when the prior file is unknown.
    name = 'ACP · write'
  } else if (
    detail.toolKind === 'read' &&
    typeof file === 'string' &&
    record(input) &&
    input.pattern === undefined &&
    input.query === undefined
  ) {
    name = 'read'
    input = { ...(record(input) ? input : {}), file_path: file }
    // Numbered output does not report the file total, even when it starts at 1.
    // Keep that output in the native IO body instead of fabricating Read metadata.
  } else if (
    detail.toolKind === 'read' &&
    detail.toolName === 'exec_command' &&
    raw === undefined &&
    detail.toolSource === undefined &&
    detail.hostProgramCalls === undefined &&
    Array.isArray(detail.locations) &&
    detail.locations.length === 1
  ) {
    // Codex can report a read with a title and one location but no arguments.
    // A location is a display hint, never an openable file argument.
    const location = detail.locations[0]
    const path = record(location) ? location.path : undefined
    if (typeof path === 'string' && isAbsoluteWorkspacePath(path) && !/[/\\]$|\[(redacted|truncated)\]/u.test(path)) {
      const { name: fileName } = pathPartsOf(path)
      if (isToolFileLabel(fileName) && row.presentation.includes(fileName)) {
        name = 'read'
        input = { description: fileName }
      }
    }
  }
  const target = record(input) ? (input.file_path ?? input.path) : undefined
  const path =
    diffs.length <= 1 && (name === 'read' || name === 'write' || name === 'edit')
      ? operationFilePath(detail, target)
      : undefined
  if (path !== undefined) meta = { ...(record(meta) ? meta : {}), path }
  if (externalAgentLabel !== undefined && externalDelegations.length > 0) {
    const labels = externalDelegations.map((item) =>
      externalAgentStatusLabel === undefined
        ? `${item.label} · ${item.status}`
        : `${item.label} · ${externalAgentStatusLabel(item.status)}`,
    )
    name = `${externalAgentLabel} · ${labels.join(', ')} · ${name}`
  }
  const callId = `acp:${row.ownerDshSessionId}:${row.promptAnchorMessageId}:${row.activityId}`
  const argsRaw = input === undefined ? '{}' : typeof input === 'string' ? input : JSON.stringify(input)
  const args = PartialArguments.fromText(argsRaw)
  if (row.status === 'running')
    return { callId, name, phase: 'start', args, argsRaw, turn: 0, step: 0, time: row.time, subCalls: [] }
  const shell = name === 'bash' || name === 'pwsh'
  const hostOutcome = shell ? activityHostTerminalOutcome(value, row.ownerDshSessionId) : undefined
  const hostProcessFailed =
    hostOutcome !== undefined &&
    (hostOutcome.signal !== null || (hostOutcome.exitCode !== null && hostOutcome.exitCode !== 0))
  let output =
    translateOutput === undefined
      ? contentText(detail.rawOutput ?? detail.content)
      : activityToolOutput(
          shell ? (terminal?.output ?? detail.rawOutput) : detail.rawOutput,
          toolDisplayContent(detail, row.status === 'failed' || row.status === 'cancelled'),
          translateOutput,
          shell ? terminal : undefined,
        ).text
  if ((name === 'bash' || name === 'pwsh') && terminal !== undefined) {
    if (translateOutput === undefined) output = terminal.output ?? output
    if (terminal.signal !== undefined) output += `\n[killed by signal: ${terminal.signal}]`
    else if (terminal.exitCode !== undefined) output += `\n[exit code: ${terminal.exitCode}]`
  }
  return {
    kind: 'tool-result',
    callId,
    name,
    args,
    seq: row.activitySeq,
    time: row.time,
    callTime: null,
    call: { name, argsRaw },
    content: output === '' ? [] : [{ type: 'text', text: output }],
    isError: row.status === 'failed' || row.status === 'cancelled' || hostProcessFailed,
    subCalls: programSubCalls(detail.hostProgramCalls),
    ...(row.status === 'cancelled' ? { error: { name: 'Interrupted', code: 'interrupted' } } : {}),
    ...(meta === undefined ? {} : { meta }),
  }
}

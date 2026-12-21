/** Pure presentation and bilingual structured view assembly for ACP permission requests. */
import type * as acp from '@agentclientprotocol/sdk'
import {
  encodeAcpBinaryApprovalDisplayReason,
  type AcpBinaryApprovalCodeBlock,
  type AcpBinaryApprovalDisplayReason,
  type AcpBinaryApprovalLocaleView,
  type AcpBinaryApprovalMetadataItem,
  type AcpBinaryApprovalPayload,
} from '../../contract/binary-approval.ts'
import { parseGenericMcpToolCall, type GenericMcpToolCall } from '../../contract/mcp-call.ts'
import {
  permissionQuestionTranslation,
  type AcpQuestionItem,
  type AcpQuestionText,
} from '../../contract/permission-question.ts'
import { redactSecretText } from './events.ts'
import { permissionCopy, type PermissionCopy } from './permission-copy.ts'

export type AcpNativeQuestionProfile = 'antigravity'

/** A plan-exit choice can change the session's future permission mode despite its wire kind. */
export function devinChangesPermissionMode(optionId: string): boolean {
  return optionId === 'plan_bypass' || optionId === 'bypass' || optionId === 'plan_accept_edits'
}

const dshTeamPresentation = Symbol('dsh-team-permission-presentation')
export interface DshTeamPermissionPresentation {
  readonly tool: 'subagent' | 'subagent_fork' | 'subagent_oar' | 'send_message'
  readonly workspace?: string
}

/**
 * Only the live DSH bridge may attach this presentation hint after resolving
 * its own tool definition. Wire metadata and cached display names cannot forge
 * the symbol. It grants no authority and is deliberately absent from JSON.
 */
export function withDshTeamPermissionPresentation<T extends acp.ToolCallUpdate>(
  call: T,
  presentation: DshTeamPermissionPresentation,
): T {
  return Object.defineProperty({ ...call }, dshTeamPresentation, { value: Object.freeze({ ...presentation }) })
}

export function getDshTeamPermissionPresentation(call: acp.ToolCallUpdate): DshTeamPermissionPresentation | undefined {
  return (call as { readonly [dshTeamPresentation]?: DshTeamPermissionPresentation })[dshTeamPresentation]
}

export function safeText(value: string, max = 180): string {
  const clean = redactSecretText(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

/**
 * Keep the operation the user is approving complete while preventing control
 * characters (notably terminal escape sequences) from acting on the native
 * question surface. Unlike audit summaries, approval text must not redact or
 * truncate command arguments: doing either would make the displayed operation
 * differ from the one the Agent asked to execute.
 */
export function visibleCommand(value: string): string {
  return value.replace(/[\r\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, (character) => {
    const code = character.charCodeAt(0)
    return `\\x${code.toString(16).padStart(2, '0')}`
  })
}

export const commandKeys = ['command', 'cmd', 'CommandLine', 'argv'] as const

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    if (/(?:token|secret|password|passwd|api[-_]?key|authorization|credential|private[-_]?key)/i.test(key)) continue
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

export function commandOf(tool: acp.RequestPermissionRequest['toolCall']): string | undefined {
  if (typeof tool.rawInput === 'string') return tool.rawInput
  return firstString(recordValue(tool.rawInput), commandKeys)
}

/** Preserve argument boundaries without creating a shell command for the native approval policy. */
export function commandArgumentsOf(raw: unknown): string[] | undefined {
  const argv = Array.isArray(raw) ? raw : recordValue(raw)?.argv
  return Array.isArray(argv) &&
    typeof argv[0] === 'string' &&
    argv[0].trim().length > 0 &&
    argv.every((v) => typeof v === 'string')
    ? argv
    : undefined
}

export function displayedCommand(tool: acp.RequestPermissionRequest['toolCall'], copy: PermissionCopy) {
  if (tool.kind !== 'execute') return
  const command = commandOf(tool)
  const input = recordValue(tool.rawInput)
  if (command !== undefined)
    return { label: copy.command, value: command, key: commandKeys.find((key) => input?.[key] === command) }
  const argv = commandArgumentsOf(tool.rawInput)
  if (argv) return { label: copy.commandArguments, value: JSON.stringify(argv), key: 'argv' as const }
}

export function markdownCodeBlock(value: string): string {
  let longestFence = 0
  for (const match of value.matchAll(/`+/g)) longestFence = Math.max(longestFence, match[0].length)
  const fence = '`'.repeat(Math.max(3, longestFence + 1))
  return `${fence}\n${value}\n${fence}`
}

/** Keep both input and target facts; neither is a replacement for the other. */
export function permissionInputDetail(
  tool: acp.RequestPermissionRequest['toolCall'],
  command: ReturnType<typeof displayedCommand>,
): string | undefined {
  let input = tool.rawInput
  if (command !== undefined) {
    const record = recordValue(input)
    if (record === undefined)
      input = undefined // The complete string or argument array is displayed separately.
    else {
      const remaining = Object.fromEntries(Object.entries(record).filter(([key]) => key !== command.key))
      input = Object.keys(remaining).length === 0 ? undefined : remaining
    }
  }
  const details =
    tool.locations === undefined
      ? input
      : input === undefined
        ? tool.locations
        : { rawInput: input, locations: tool.locations }
  if (details === undefined) return undefined
  return visibleCommand(typeof details === 'string' ? details : JSON.stringify(details, null, 2))
}

export function permissionQuestionDetail(
  tool: acp.RequestPermissionRequest['toolCall'],
  copy: PermissionCopy,
): string | undefined {
  const parts: string[] = []
  const command = displayedCommand(tool, copy)
  const mcpCall = command === undefined ? parseGenericMcpToolCall(tool) : undefined
  if (tool.kind === 'execute' && mcpCall === undefined) {
    parts.push(
      command === undefined
        ? copy.unknownCommand
        : `${command.label}:\n\n${markdownCodeBlock(visibleCommand(command.value))}`,
    )
  }
  const detail = permissionInputDetail(
    mcpCall !== undefined && mcpCall.hasArguments && Object.keys(mcpCall.extraFields).length === 0
      ? { ...tool, rawInput: mcpCall.arguments }
      : tool,
    command,
  )
  if (detail !== undefined) parts.push(`${copy.details}:\n\n${markdownCodeBlock(detail)}`)
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

/** Shorten only a literal prefix of the displayed working directory. Never resolve a link or "..". */
export function approvalPath(path: string, directory: unknown): string {
  if (typeof directory !== 'string' || directory.length < 2) return path
  const separator = /^[A-Za-z]:\\/.test(directory) ? '\\' : directory.startsWith('/') ? '/' : undefined
  if (
    !separator ||
    path.startsWith('//') ||
    (separator === '/' ? path.includes('\\') : path.includes('/')) ||
    /(?:^|[/\\])\.{1,2}(?:[/\\]|$)/.test(path)
  )
    return path
  const prefix = directory.endsWith(separator) ? directory : directory + separator
  const relative = path.slice(prefix.length)
  return path.startsWith(prefix) && relative && !relative.startsWith(separator) ? '.' + separator + relative : path
}

/** Recognize file and mode directives before shortening a patch. An unknown format stays visible verbatim. */
export function patchScope(patch: string): readonly string[] | undefined {
  const scope = new Set<string>()
  const lines = patch.split(/\r?\n/)
  const applyPatch = lines[0] === '*** Begin Patch'
  let inGitHunk = false
  for (const line of lines) {
    if (line.startsWith('diff --git ')) inGitHunk = false
    if (line.startsWith('@@')) inGitHunk = true
    const directive = applyPatch
      ? /^\*\*\* (?:Add File|Update File|Delete File|Move to): \S/.test(line)
      : /^(?:diff --git |(?:rename|copy) (?:from|to) |(?:old|new|new file|deleted file) mode )\S/.test(line) ||
        ((!inGitHunk || !patch.startsWith('diff --git ')) && /^(?:---|\+\+\+) \S/.test(line))
    if (directive) {
      scope.add(line)
    } else if (!(
      line === '' ||
      /^[+ -]|^@@/.test(line) ||
      /^\*\*\* (?:Begin Patch|End Patch|End of File)$/.test(line) ||
      line === '\\ No newline at end of file' ||
      /^index [a-f\d]+\.\.[a-f\d]+(?: [0-7]{6})?$/i.test(line) ||
      /^(?:dis)?similarity index \d+%$/.test(line)
    ))
      return undefined
  }
  return [...scope]
}

export function fileOperation(name: string | null | undefined, copy: PermissionCopy): string | undefined {
  switch (name?.startsWith('mcp__') ? /^mcp__[^\s]+?__(\w+)$/.exec(name)?.[1] : name) {
    case 'edit':
    case 'client_edit_file':
    case 'replace_file_content':
      return copy.editFile
    case 'client_create_file':
      return copy.createFile
    case 'write':
    case 'write_to_file':
      return copy.writeFile
    case 'patch':
    case 'apply_patch':
      return copy.applyPatch
    default:
      return undefined
  }
}

export interface FilePermissionBodyBlock {
  readonly key: string
  readonly label: string
  readonly language?: string
  readonly content: string
}

export interface FilePermissionPresentation {
  readonly title: string | undefined
  readonly shown: Set<string>
  readonly paths: readonly string[]
  readonly overwrite?: boolean
  readonly summary: readonly string[]
  readonly bodyBlocks: readonly FilePermissionBodyBlock[]
  readonly detail: string | undefined
}

/** Summarize file text only on cards with a full disclosure. Unknown authorization fields stay in the question. */
export function filePermissionText(
  tool: acp.ToolCallUpdate,
  copy: PermissionCopy,
  realDevin: boolean,
  surface: 'approval' | 'question',
): FilePermissionPresentation | undefined {
  const input = recordValue(tool.rawInput)
  if (!input) return
  const operation = fileOperation(tool.name ?? tool.title, copy)
  const read = tool.kind === 'read'
  if (!read && tool.kind !== 'edit' && !((tool.kind == null || tool.kind === 'other') && operation !== undefined))
    return
  const candidates = read
    ? ['file_path', 'path', 'AbsolutePath']
    : ['file_path', 'path', 'target_file', 'TargetFile', 'AbsolutePath']
  const pathKeys = candidates.filter((key) => typeof input[key] === 'string' && (input[key] as string).trim() !== '')
  const distinctPaths = new Set(pathKeys.map((key) => input[key] as string))
  // When aliases disagree, the original input must identify which field named each target.
  const paths = distinctPaths.size === 1 ? [...distinctPaths] : []
  const shown = new Set(paths.length ? pathKeys : [])
  if (read) {
    if (paths.length !== 1) return
    return { title: undefined, shown, paths, summary: [], bodyBlocks: [], detail: undefined }
  }
  const patch = typeof input.patch === 'string' ? patchScope(input.patch) : undefined
  if (pathKeys.length === 0 && !tool.locations?.length && !patch?.length) return
  const bodies = [
    ['content', copy.content],
    ['code_content', copy.content],
    ['CodeContent', copy.content],
    ['old_string', copy.beforeEdit],
    ['TargetContent', copy.beforeEdit],
    ['new_string', copy.afterEdit],
    ['ReplacementContent', copy.afterEdit],
    ['patch', copy.patch],
  ] as const
  const otherInput = { ...input }
  const summary: string[] = []
  const bodyBlocks: FilePermissionBodyBlock[] = []
  const overwrite = typeof input.overwrite === 'boolean' ? input.overwrite : undefined
  if (overwrite !== undefined) {
    shown.add('overwrite')
    summary.push(overwrite ? copy.overwriteFile : copy.preserveFile)
  }
  const details: string[] = []
  for (const [key, label] of bodies) {
    const body = input[key]
    if (typeof body !== 'string' || (key === 'patch' && patch === undefined)) continue
    shown.add(key)
    delete otherInput[key]
    const ambiguous = bodies.some(
      ([other, otherLabel]) => other !== key && otherLabel === label && typeof input[other] === 'string',
    )
    const bodyLabel = ambiguous ? `${label} (\`${key}\`)` : label
    bodyBlocks.push({
      key,
      label: ambiguous ? `${label} (${key})` : label,
      ...(key === 'patch' ? { language: 'diff' } : {}),
      content: body === '' ? copy.previewLines(0) : visibleCommand(body),
    })
    if (surface === 'approval') {
      // The native two-button surface has no separate source disclosure.
      summary.push(`${bodyLabel}: ${body === '' ? copy.previewLines(0) : visibleCommand(body)}`)
      continue
    }
    const lines = body.replace(/\r\n/g, '\n').split('\n')
    if (lines.at(-1) === '') lines.pop()
    const preview = visibleCommand(lines.slice(0, 2).join('\n'))
    if (body === '') {
      summary.push(`${label}: ${copy.previewLines(0)}`)
    } else if (lines.length <= 2 && preview.length <= 120) {
      summary.push(`${label}: ${visibleCommand(body)}`)
    } else {
      summary.push(`${label} (${copy.previewLines(lines.length)}): ${preview.slice(0, 120)}…`)
      if (key === 'patch' && patch) for (const directive of patch) summary.push(visibleCommand(directive))
    }
    details.push(`${bodyLabel}\n\n${markdownCodeBlock(visibleCommand(body))}`)
  }
  if (surface === 'question') {
    details.push(permissionRequestDetail({ ...tool, rawInput: otherInput })!)
  }
  // Devin describes a pending native write in the past tense. Only replace its
  // exact known title when the request has a single, matching write target.
  const pendingDevinWrite =
    realDevin &&
    tool.kind === 'edit' &&
    (tool.name == null || tool.name === 'write') &&
    pathKeys[0] === 'file_path' &&
    typeof input.content === 'string' &&
    Object.keys(input).every((key) => key === 'file_path' || key === 'content') &&
    tool.title === `Wrote ${input.file_path}` &&
    !tool.locations?.some((location) => location.path !== input.file_path) &&
    !tool.content?.some((item) => item.type === 'diff' && item.path !== input.file_path)
  return {
    title: pendingDevinWrite ? copy.writeFile : tool.title ? fileOperation(tool.title, copy) : operation,
    shown,
    paths,
    ...(overwrite === undefined ? {} : { overwrite }),
    summary,
    bodyBlocks,
    detail: details.join('\n\n'),
  }
}

export function formatMcpPermissionHeader(
  mcpCall: GenericMcpToolCall | undefined,
  verifiedToolName: string | undefined,
  isVerifiedNonShellTool: boolean,
  copy: PermissionCopy,
): string | undefined {
  if (isVerifiedNonShellTool && verifiedToolName !== undefined) {
    const imported = /^mcp__([A-Za-z0-9_.-]{1,64}?)__(.+)$/.exec(verifiedToolName)
    return imported?.[1] && imported[2] ? copy.mcpServerTool(imported[1], imported[2]) : verifiedToolName
  }
  if (mcpCall === undefined) return undefined
  if (mcpCall.server === 'dsh_host' || mcpCall.server === 'dsh' || /^dshteam_[0-9a-f]{16}$/.test(mcpCall.server)) {
    const imported = /^mcp__([A-Za-z0-9_.-]{1,64}?)__(.+)$/.exec(mcpCall.tool)
    return imported?.[1] && imported[2] ? copy.mcpServerTool(imported[1], imported[2]) : mcpCall.tool
  }
  return copy.mcpServerTool(mcpCall.server, mcpCall.tool)
}

function isBuiltInMcpServer(server: string): boolean {
  return server === 'dsh_host' || server === 'dsh' || /^dshteam_[0-9a-f]{16}$/.test(server)
}

function isVerifiedNonShell(verifiedToolName: string | undefined): boolean {
  return (
    verifiedToolName !== undefined &&
    verifiedToolName !== 'bash' &&
    verifiedToolName !== 'pwsh' &&
    !verifiedToolName.startsWith('terminal_')
  )
}

function unwrapMcpInput(mcpCall: GenericMcpToolCall | undefined, rawInput: unknown): unknown {
  if (mcpCall === undefined || !mcpCall.hasArguments) return rawInput
  if (Object.keys(mcpCall.extraFields).length === 0) return mcpCall.arguments
  return {
    ...(recordValue(mcpCall.arguments) ?? { arguments: mcpCall.arguments }),
    ...mcpCall.extraFields,
  }
}

function formatLocationEntries(
  locations: readonly acp.ToolCallLocation[] | null | undefined,
  filePaths: readonly string[] | undefined,
  directory: string | undefined,
): string[] {
  const filtered = locations?.filter(
    (entry) => !filePaths?.includes(entry.path) || Object.keys(entry).some((key) => key !== 'path'),
  )
  if (!filtered?.length) return []
  return filtered.map((location) => {
    // A vendor can attach extra scope to a location. Keep that whole entry available.
    if (Object.keys(location).some((key) => key !== 'path' && key !== 'line'))
      return visibleCommand(JSON.stringify(location))
    const path = approvalPath(location.path, directory)
    return visibleCommand(`${path}${location.line == null ? '' : `:${location.line}`}`)
  })
}

/** Keep targets and unknown scope visible; verified Team task prose stays in raw-request details. */
export function permissionFacts(
  tool: acp.RequestPermissionRequest['toolCall'],
  copy: PermissionCopy,
  surface: 'approval' | 'question',
  profile?: AcpNativeQuestionProfile,
  file?: FilePermissionPresentation,
  verifiedToolName?: string,
): string {
  const command = displayedCommand(tool, copy)
  const isVerifiedNonShellTool = isVerifiedNonShell(verifiedToolName)
  const mcpCall = command === undefined && file === undefined ? parseGenericMcpToolCall(tool) : undefined
  const mcpHeader = formatMcpPermissionHeader(mcpCall, verifiedToolName, isVerifiedNonShellTool, copy)
  const title = mcpHeader ?? file?.title ?? tool.title ?? tool.name
  const lines: string[] = []
  if (typeof title === 'string' && title.trim() !== '' && title !== command?.value)
    lines.push(visibleCommand(surface === 'approval' ? redactSecretText(title) : title))
  else if (command === undefined) lines.push(copy.actions[tool.kind ?? ''] ?? copy.restrictedOperation)
  // Only a live, verified DSH tool gets sidebar guidance. A same-named Agent tool may have different access.
  const terminalScope =
    verifiedToolName && Object.hasOwn(copy.terminalScope, verifiedToolName)
      ? copy.terminalScope[verifiedToolName as keyof typeof copy.terminalScope]
      : undefined
  if (terminalScope) lines.push(terminalScope)
  // Terminal input can be a keystroke rather than a command. Show it verbatim with its target below.
  const missingInput = verifiedToolName === 'terminal_send' && typeof recordValue(tool.rawInput)?.text !== 'string'
  const shellExecution = !isVerifiedNonShellTool && mcpCall === undefined
  if (tool.kind === 'execute' && shellExecution && (!terminalScope || command !== undefined || missingInput)) {
    lines.push(command === undefined ? copy.unknownCommand : `${command.label}: ${visibleCommand(command.value)}`)
  }

  const structuredMcpTool = isVerifiedNonShellTool || mcpCall !== undefined
  let input: unknown = unwrapMcpInput(mcpCall, tool.rawInput)
  const record = recordValue(input)
  let directory: string | undefined
  if (record !== undefined) {
    const team = surface === 'question' ? getDshTeamPermissionPresentation(tool) : undefined
    const presented = new Set<string>()
    if (
      team === undefined &&
      (tool.kind === 'execute' || structuredMcpTool) &&
      typeof record.description === 'string'
    ) {
      if (record.description.trim() !== '') lines.push(visibleCommand(record.description.trim()))
      presented.add('description')
    } else if (team === undefined && mcpCall?.outerSummary !== undefined) {
      lines.push(visibleCommand(mcpCall.outerSummary))
    }
    if (team === undefined && structuredMcpTool && typeof record.code === 'string') {
      if (record.code.trim() !== '') {
        const renderedCode = visibleCommand(record.code)
        lines.push(
          surface === 'question'
            ? `${copy.code}:\n\n${markdownCodeBlock(renderedCode)}`
            : `${copy.code}:\n${renderedCode}`,
        )
      }
      presented.add('code')
    }
    const field = (key: string, label: string): boolean => {
      const value = record[key]
      if (typeof value !== 'string' || value.trim() === '') return false
      lines.push(`${label}: ${visibleCommand(value)}`)
      presented.add(key)
      return true
    }
    if (team !== undefined && team.tool !== 'send_message') {
      field('name', copy.member)
      field('description', copy.responsibility)
      field('provider', copy.provider)
      field('model', copy.model)
      field('agent', copy.agent)
      if (team.workspace !== undefined) lines.push(`${copy.workspace}: ${visibleCommand(team.workspace)}`)
      if (typeof record.prompt === 'string') presented.add('prompt')
    } else if (team?.tool === 'send_message' && field('agent', copy.recipient)) {
      if (typeof record.message === 'string') presented.add('message')
    }
    directory = !team && typeof record.cwd === 'string' ? record.cwd : undefined
    if (directory !== undefined) lines.push(`${copy.directory}: ${visibleCommand(directory)}`)
    if (profile === 'antigravity' && tool.kind === 'execute') {
      // Presentation normalization retains the wire fields beside command/cwd.
      // Only remove exact duplicates; conflicting values remain approval facts.
      if (command !== undefined && record.command === command.value && record.CommandLine === command.value)
        presented.add('CommandLine')
      if (directory !== undefined && directory.trim() !== '' && record.Cwd === directory) presented.add('Cwd')
      const wait = record.WaitMsBeforeAsync
      // Antigravity's run_command schema defines a synchronous wait before
      // backgrounding, up to 10000 ms; this is not a command execution deadline.
      if (typeof wait === 'number' && Number.isInteger(wait) && wait >= 0 && wait <= 10_000) {
        lines.push(copy.backgroundWait(wait))
        presented.add('WaitMsBeforeAsync')
      }
    }
    if (file) {
      for (const path of file.paths) lines.push(`${copy.filePath}: ${visibleCommand(approvalPath(path, directory))}`)
      lines.push(...file.summary)
    }
    const remaining = Object.fromEntries(
      Object.entries(record).filter(
        ([key]) =>
          key !== command?.key &&
          !presented.has(key) &&
          !(key === 'cwd' && directory !== undefined) &&
          !file?.shown.has(key),
      ),
    )
    input = Object.keys(remaining).length === 0 ? undefined : remaining
  } else if (command !== undefined) {
    input = undefined
  } else if (mcpCall?.outerSummary !== undefined) {
    lines.push(visibleCommand(mcpCall.outerSummary))
  }
  const locations = formatLocationEntries(tool.locations, file?.paths, directory)
  if (locations.length > 0) {
    lines.push(`${copy.locations}: ${locations.join(surface === 'approval' ? ' · ' : '\n')}`)
  }
  // Unknown input can itself be the requested scope (for example Codex's
  // additional sandbox permissions). Never move it exclusively into a disclosure.
  if (input !== undefined) {
    const inputLabel = mcpCall !== undefined ? copy.parameters : copy.input
    lines.push(`${inputLabel}: ${visibleCommand(typeof input === 'string' ? input : JSON.stringify(input, null, 2))}`)
  }
  return lines.join('\n')
}

export function permissionRequestDetail(tool: acp.RequestPermissionRequest['toolCall']): string | undefined {
  if (tool.rawInput === undefined && tool.locations === undefined) return undefined
  return markdownCodeBlock(
    visibleCommand(JSON.stringify({ rawInput: tool.rawInput, locations: tool.locations }, null, 2)),
  )
}

/** Render names as user-facing text while keeping the response map exact. */
export function optionLabels(
  options: readonly acp.PermissionOption[],
  copy: PermissionCopy,
  surface: 'permission' | 'devin' | 'interaction',
): readonly string[] {
  // Option names can specify different authority at their end. Keep the complete
  // choice; audit redaction and display truncation must not erase that scope.
  const names = options.map((option) => visibleCommand(option.name).trim())
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  // Antigravity also transports ordinary questions as allow_once options.
  // Only permission choices need a scope when the Agent's labels are ambiguous.
  const scopes = new Map<acp.PermissionOption['kind'], string>([
    ['allow_once', copy.allowOnce],
    ['allow_always', copy.allowAlways],
    ['reject_once', copy.rejectOnce],
    ['reject_always', copy.rejectAlways],
  ])
  const withScope = (name: string, index: number) => {
    if (surface === 'interaction') return name || copy.agentOption
    const { kind, optionId } = options[index]!
    const scope =
      surface === 'devin' && kind === 'allow_once' && devinChangesPermissionMode(optionId)
        ? copy.changePermissionMode
        : scopes.get(kind)
    if (!scope) return name || copy.agentOption
    // A bare verb is already part of the localized scope. Keep any more specific wording.
    if (
      scope !== copy.changePermissionMode &&
      ((kind.startsWith('allow_') && ['Allow', '允许'].includes(name)) ||
        (kind.startsWith('reject_') && ['Reject', 'Deny', '拒绝'].includes(name)))
    )
      return scope
    return name && name !== scope ? `${name} · ${scope}` : scope
  }
  const choices = names.map((name, index) => (name && counts.get(name) === 1 ? name : withScope(name, index)))
  const scopeCollision = choices.some((choice, index) => choice !== names[index] && counts.has(choice))
  counts.clear()
  for (const choice of choices) counts.set(choice, (counts.get(choice) ?? 0) + 1)
  const seen = new Map<string, number>()
  const labels = choices.map((name) => {
    if (counts.get(name) === 1) return name
    const ordinal = (seen.get(name) ?? 0) + 1
    seen.set(name, ordinal)
    return `${name} · ${copy.option(ordinal)}`
  })
  // Agent wording may itself match another generated scope or ordinal. Restore
  // each option's actual scope before numbering the full set in that rare case.
  if (!scopeCollision && new Set(labels).size === labels.length) return labels
  return names.map((name, index) => `${index + 1}. ${withScope(name, index)}`)
}

/** Preserve custom Agent wording. Standard button labels only need their one-time scope. */
export function binaryChoiceLine(scope: string, option: acp.PermissionOption): string | undefined {
  const name = visibleCommand(option.name)
  const standard =
    option.kind === 'allow_once'
      ? ['Allow', 'Allow once', '允许', '允许一次', '本次允许']
      : ['Reject', 'Reject once', 'Deny', 'Deny once', '拒绝', '拒绝一次', '本次拒绝']
  return standard.includes(name) ? undefined : `${scope}: ${name}`
}

export interface BinaryApprovalChoicePair {
  readonly allow: acp.PermissionOption
  readonly reject?: acp.PermissionOption
}

/** The native binary card must not discard an offered decision or authorization scope. */
export function binaryApprovalOptions(options: readonly acp.PermissionOption[]): BinaryApprovalChoicePair | undefined {
  const allows = options.filter((option) => option.kind === 'allow_once')
  const rejects = options.filter((option) => option.kind === 'reject_once')
  if (allows.length !== 1 || rejects.length > 1 || options.length !== allows.length + rejects.length) return undefined
  const names = options.map((option) => visibleCommand(option.name).trim())
  if (names.some((name) => name === '') || new Set(names).size !== names.length) return undefined
  return { allow: allows[0]!, ...(rejects[0] === undefined ? {} : { reject: rejects[0] }) }
}

export interface BinaryApprovalLocaleViewOptions {
  readonly tool: acp.RequestPermissionRequest['toolCall']
  readonly copy: PermissionCopy
  readonly binary: BinaryApprovalChoicePair
  readonly realDevin: boolean
  readonly profile?: AcpNativeQuestionProfile
  readonly verifiedToolName?: string
  readonly policyNotice?: string
}

function isShortSingleLineTitle(value: string, commandValue: string | undefined): boolean {
  if (value.length === 0 || value.includes('\n') || value.length > 80) return false
  if (commandValue !== undefined && (value === commandValue || value === visibleCommand(commandValue).trim())) {
    return false
  }
  return true
}

/**
 * Assemble a structured, locale-specific card view for binary ACP approvals so the
 * browser renders clear headlines, metadata rows, and multiline `<pre>` code/command/diff blocks.
 */
export function buildBinaryApprovalLocaleView(options: BinaryApprovalLocaleViewOptions): AcpBinaryApprovalLocaleView {
  const { tool, copy, binary, realDevin, profile, verifiedToolName, policyNotice } = options
  const command = displayedCommand(tool, copy)
  const isVerifiedNonShellTool = isVerifiedNonShell(verifiedToolName)
  const file = filePermissionText(tool, copy, realDevin, 'approval')
  const mcpCall = command === undefined && file === undefined ? parseGenericMcpToolCall(tool) : undefined
  const mcpHeader = formatMcpPermissionHeader(mcpCall, verifiedToolName, isVerifiedNonShellTool, copy)
  const structuredMcpTool = isVerifiedNonShellTool || mcpCall !== undefined
  const shellExecution = tool.kind === 'execute' && !isVerifiedNonShellTool && mcpCall === undefined

  const terminalScope =
    verifiedToolName && Object.hasOwn(copy.terminalScope, verifiedToolName)
      ? copy.terminalScope[verifiedToolName as keyof typeof copy.terminalScope]
      : undefined
  const missingInput = verifiedToolName === 'terminal_send' && typeof recordValue(tool.rawInput)?.text !== 'string'

  const summaryParts: string[] = []
  const metadata: AcpBinaryApprovalMetadataItem[] = []
  const codeBlocks: AcpBinaryApprovalCodeBlock[] = []

  const sanitizedTitle =
    typeof tool.title === 'string' && tool.title.trim() !== ''
      ? visibleCommand(redactSecretText(tool.title)).trim()
      : undefined
  const fallbackAction = copy.actions[tool.kind ?? ''] ?? copy.restrictedOperation

  let headline: string
  if (mcpHeader !== undefined) {
    headline = visibleCommand(redactSecretText(mcpHeader)).trim()
  } else if (file?.title !== undefined) {
    headline = visibleCommand(redactSecretText(file.title)).trim()
  } else if (shellExecution) {
    headline =
      sanitizedTitle !== undefined && isShortSingleLineTitle(sanitizedTitle, command?.value)
        ? sanitizedTitle
        : copy.actions.execute!
  } else if (sanitizedTitle !== undefined) {
    if (sanitizedTitle.includes('\n')) {
      headline = fallbackAction
      summaryParts.push(sanitizedTitle)
    } else {
      headline = sanitizedTitle
    }
  } else if (typeof tool.name === 'string' && tool.name.trim() !== '') {
    headline = visibleCommand(redactSecretText(tool.name)).trim()
  } else {
    headline = fallbackAction
  }

  if (terminalScope) summaryParts.push(terminalScope)

  if (shellExecution && (!terminalScope || command !== undefined || missingInput)) {
    if (command === undefined) {
      summaryParts.push(copy.unknownCommand)
    } else {
      codeBlocks.push({
        label: command.label,
        language: command.key === 'argv' ? 'json' : 'sh',
        content: visibleCommand(command.value),
      })
    }
  }

  let input: unknown = unwrapMcpInput(mcpCall, tool.rawInput)
  const record = recordValue(input)
  let directory: string | undefined

  if (record !== undefined) {
    const presented = new Set<string>()

    if (tool.kind === 'execute' || structuredMcpTool) {
      if (typeof record.description === 'string') {
        if (record.description.trim() !== '') summaryParts.push(visibleCommand(record.description.trim()))
        presented.add('description')
      } else if (typeof record.toolSummary === 'string' && record.toolSummary.trim() !== '') {
        summaryParts.push(visibleCommand(record.toolSummary.trim()))
        presented.add('toolSummary')
      } else if (typeof record.ToolSummary === 'string' && record.ToolSummary.trim() !== '') {
        summaryParts.push(visibleCommand(record.ToolSummary.trim()))
        presented.add('ToolSummary')
      } else if (mcpCall?.outerSummary !== undefined) {
        summaryParts.push(visibleCommand(mcpCall.outerSummary))
      }
    }

    if (structuredMcpTool && typeof record.code === 'string') {
      if (record.code.trim() !== '') {
        codeBlocks.push({
          label: copy.code,
          language: 'javascript',
          content: visibleCommand(record.code),
        })
      }
      presented.add('code')
    }

    if (typeof record.cwd === 'string') {
      directory = record.cwd
      metadata.push({ label: copy.directory, value: visibleCommand(directory) })
      presented.add('cwd')
      if (profile === 'antigravity' && tool.kind === 'execute' && directory.trim() !== '' && record.Cwd === directory) {
        presented.add('Cwd')
      }
    } else if (shellExecution && typeof record.Cwd === 'string' && record.Cwd.trim() !== '') {
      directory = record.Cwd
      metadata.push({ label: copy.directory, value: visibleCommand(directory) })
      presented.add('Cwd')
    }

    if (profile === 'antigravity' && tool.kind === 'execute') {
      if (command !== undefined && record.command === command.value && record.CommandLine === command.value) {
        presented.add('CommandLine')
      }
      const wait = record.WaitMsBeforeAsync
      if (typeof wait === 'number' && Number.isInteger(wait) && wait >= 0 && wait <= 10_000) {
        metadata.push({ label: copy.backgroundWaitLabel, value: copy.milliseconds(wait) })
        presented.add('WaitMsBeforeAsync')
      }
    }

    if (file !== undefined) {
      for (const path of file.paths) {
        metadata.push({ label: copy.filePath, value: visibleCommand(approvalPath(path, directory)) })
      }
      if (file.overwrite !== undefined) {
        metadata.push({
          label: copy.existingFile,
          value: file.overwrite ? copy.overwriteFile : copy.preserveFile,
        })
      }
      for (const block of file.bodyBlocks) {
        codeBlocks.push({
          label: block.label,
          ...(block.language === undefined ? {} : { language: block.language }),
          content: block.content,
        })
      }
    }

    const remaining = Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== command?.key && !presented.has(key) && !file?.shown.has(key)),
    )
    input = Object.keys(remaining).length === 0 ? undefined : remaining
  } else if (command !== undefined) {
    input = undefined
  } else if (mcpCall?.outerSummary !== undefined) {
    summaryParts.push(visibleCommand(mcpCall.outerSummary))
  }

  const locations = formatLocationEntries(tool.locations, file?.paths, directory)
  if (locations.length > 0) {
    metadata.push({ label: copy.locations, value: locations.join(' · ') })
  }

  if (input !== undefined) {
    const label = mcpCall !== undefined ? copy.parameters : copy.input
    codeBlocks.push({
      label,
      ...(typeof input === 'string' ? {} : { language: 'json' }),
      content: visibleCommand(typeof input === 'string' ? input : JSON.stringify(input, null, 2)),
    })
  }

  const choiceNotes: string[] = []
  const allowNote = binaryChoiceLine(copy.allowOnce, binary.allow)
  if (allowNote !== undefined) choiceNotes.push(allowNote)
  const rejectNote = binary.reject === undefined ? copy.rejectCancels : binaryChoiceLine(copy.rejectOnce, binary.reject)
  if (rejectNote !== undefined) choiceNotes.push(rejectNote)

  const summary = summaryParts.length > 0 ? summaryParts.join('\n') : undefined
  return {
    headline,
    ...(summary === undefined ? {} : { summary }),
    ...(policyNotice === undefined ? {} : { policyNotice }),
    ...(metadata.length === 0 ? {} : { metadata }),
    ...(codeBlocks.length === 0 ? {} : { codeBlocks }),
    ...(choiceNotes.length === 0 ? {} : { choiceNotes }),
  }
}

export interface BinaryApprovalPresentation {
  readonly toolName: string
  readonly toolArgs?: unknown
  readonly commandLine?: string
  readonly reason: string
  readonly displayReason: AcpBinaryApprovalDisplayReason
}

export function buildBinaryApprovalPresentation(options: {
  readonly tool: acp.RequestPermissionRequest['toolCall']
  readonly binary: BinaryApprovalChoicePair
  readonly copy: PermissionCopy
  readonly realDevin: boolean
  readonly profile?: AcpNativeQuestionProfile
  readonly verifiedToolName?: string
  readonly humanPolicyReason?: (text: PermissionCopy) => string
}): BinaryApprovalPresentation {
  const { tool, binary, copy, realDevin, profile, verifiedToolName, humanPolicyReason } = options
  const commandLine = tool.kind === 'execute' ? commandOf(tool) : undefined
  const plainReason = (text: PermissionCopy) =>
    [
      ...(humanPolicyReason === undefined ? [] : [humanPolicyReason(text)]),
      permissionFacts(
        tool,
        text,
        'approval',
        profile,
        filePermissionText(tool, text, realDevin, 'approval'),
        verifiedToolName,
      ),
      binaryChoiceLine(text.allowOnce, binary.allow),
      binary.reject === undefined ? text.rejectCancels : binaryChoiceLine(text.rejectOnce, binary.reject),
    ]
      .filter((line) => line !== undefined)
      .join('\n')

  const enCopy = permissionCopy('en')
  const zhCopy = permissionCopy('zh')
  const payload: AcpBinaryApprovalPayload = {
    version: 1,
    en: buildBinaryApprovalLocaleView({
      tool,
      copy: enCopy,
      binary,
      realDevin,
      ...(profile === undefined ? {} : { profile }),
      ...(verifiedToolName === undefined ? {} : { verifiedToolName }),
      ...(humanPolicyReason === undefined ? {} : { policyNotice: humanPolicyReason(enCopy) }),
    }),
    zh: buildBinaryApprovalLocaleView({
      tool,
      copy: zhCopy,
      binary,
      realDevin,
      ...(profile === undefined ? {} : { profile }),
      ...(verifiedToolName === undefined ? {} : { verifiedToolName }),
      ...(humanPolicyReason === undefined ? {} : { policyNotice: humanPolicyReason(zhCopy) }),
    }),
  }

  const displayReason = encodeAcpBinaryApprovalDisplayReason(
    { en: plainReason(enCopy), zh: plainReason(zhCopy) },
    payload,
  )

  const mcpCall = parseGenericMcpToolCall(tool)
  const toolName =
    verifiedToolName ??
    (mcpCall !== undefined
      ? isBuiltInMcpServer(mcpCall.server)
        ? mcpCall.tool
        : `${mcpCall.server}/${mcpCall.tool}`
      : undefined) ??
    tool.name ??
    tool.kind ??
    copy.acpTool
  const toolArgs =
    mcpCall !== undefined && mcpCall.hasArguments && Object.keys(mcpCall.extraFields).length === 0
      ? mcpCall.arguments
      : tool.rawInput

  return {
    toolName,
    ...(toolArgs === undefined ? {} : { toolArgs }),
    ...(commandLine === undefined ? {} : { commandLine }),
    reason: copy === zhCopy ? displayReason.zh : displayReason.en,
    displayReason,
  }
}

export function buildPermissionQuestionPayload(options: {
  readonly questionId: string
  readonly tool: acp.RequestPermissionRequest['toolCall']
  readonly permissionOptions: readonly acp.PermissionOption[]
  readonly copy: PermissionCopy
  readonly realDevin: boolean
  readonly nativeInteractionQuestion: boolean
  readonly profile?: AcpNativeQuestionProfile
  readonly verifiedToolName?: string
  readonly humanPolicyReason?: (text: PermissionCopy) => string
}): { readonly question: AcpQuestionText; readonly wireQuestion: AcpQuestionItem } {
  const {
    questionId,
    tool,
    permissionOptions,
    copy,
    realDevin,
    nativeInteractionQuestion,
    profile,
    verifiedToolName,
    humanPolicyReason,
  } = options
  const render = (text: PermissionCopy): AcpQuestionText => {
    const file = nativeInteractionQuestion ? undefined : filePermissionText(tool, text, realDevin, 'question')
    const detail = nativeInteractionQuestion
      ? permissionQuestionDetail(tool, text)
      : (file?.detail ?? permissionRequestDetail(tool))
    return {
      question: nativeInteractionQuestion
        ? tool.title!
        : [humanPolicyReason?.(text), permissionFacts(tool, text, 'question', profile, file, verifiedToolName)]
            .filter((part) => part !== undefined)
            .join('\n\n'),
      ...(nativeInteractionQuestion ? {} : { header: text.permission }),
      ...(detail === undefined ? {} : { detail }),
      options: optionLabels(
        permissionOptions,
        text,
        nativeInteractionQuestion ? 'interaction' : realDevin ? 'devin' : 'permission',
      ).map((label) => ({ label })),
    }
  }
  const question = render(copy)
  const alternate = copy === permissionCopy('en') ? 'zh' : 'en'
  return {
    question,
    wireQuestion: {
      ...question,
      id: questionId,
      acpTranslation: permissionQuestionTranslation(alternate, question, render(permissionCopy(alternate))),
    },
  }
}

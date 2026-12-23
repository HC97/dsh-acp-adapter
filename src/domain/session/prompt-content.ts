import { Buffer } from 'node:buffer'
import type { AttachmentStore, ImageAttachmentLimits, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type * as acp from '@agentclientprotocol/sdk'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { isAutoResumeMessage, isShareViewerMessage } from '../../contract/message-source.ts'
import { currentModelContextSnapshots, type ModelContextSnapshot } from './model-context-snapshots.ts'
import {
  generatedContextBlock,
  hostInstructionsLead,
  generatedContextSeparator,
  type AcpPromptProjection,
} from '../../runtime/text-block-boundary.ts'

/** A prompt block that cannot be represented by the negotiated ACP bridge. */
export class AcpPromptContentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpPromptContentError'
  }
}

/** The skill route available in this exact model request. */
export type SkillRoute = 'direct' | 'ptc' | 'disabled'

/** Resolve the route from the final tool presentation for the current request. */
export function skillRouteForTools(tools: readonly { readonly name: string }[] | undefined): SkillRoute {
  if (tools?.some((tool) => tool.name === 'skill') === true) return 'direct'
  if (tools?.some((tool) => tool.name === 'run_code') === true) return 'ptc'
  return 'disabled'
}

/**
 * Restore DSH-owned instructions only when explicitly creating a blank remote
 * session. The frozen request projection is authoritative: retain its ordered
 * baseline, replacement and removal messages without reading shadowed history
 * or replaying ordinary users. Already admitted messages are excluded.
 */
export function reboundAgentInstructions(
  admitted: readonly UserMessage[],
  projected: readonly RequestMessage[],
): readonly UserMessage[] {
  const seen = new Set(admitted.map((message) => String(message.id)))
  const instructions: UserMessage[] = []
  const eligible = projected.filter((message): message is UserMessage => {
    if (message.role !== 'user' || typeof message.id !== 'string' || message.id.length === 0) return false
    const source: unknown = message.source
    return (
      typeof source === 'object' &&
      source !== null &&
      'kind' in source &&
      source.kind === 'agent-instructions' &&
      'form' in source &&
      source.form === 'instructions' &&
      message.content.length > 0 &&
      message.content.every((block) => block.type === 'text' && typeof block.text === 'string')
    )
  })
  for (const message of eligible) {
    if (seen.has(String(message.id))) continue
    seen.add(String(message.id))
    instructions.push(message)
  }
  return instructions
}

const UNDELIVERED_HISTORY_MAX_CHARS = 60_000
const UNDELIVERED_ENTRY_MAX_CHARS = 12_000

/**
 * Conversation the Agent never received: turns answered by another plugin on
 * this route, or input from a first turn that failed before an Agent session
 * existed. Only for the first prompt of a session with no ACP history. Text is
 * carried as context; the newest entries win when the bound is reached.
 */
export function undeliveredHistoryText(
  admitted: readonly UserMessage[],
  projected: readonly RequestMessage[],
): string | undefined {
  const current = new Set(admitted.map((message) => String(message.id)))
  const entries: string[] = []
  for (const message of projected) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    if (message.role === 'user') {
      // A stale wakeup or a visitor input must not reappear as owner history
      // when the first ACP binding is created after an earlier failed turn.
      if (current.has(String(message.id)) || isAutoResumeMessage(message) || isShareViewerMessage(message)) continue
      const kind = (message.source as { readonly kind?: unknown } | undefined)?.kind
      // A previous recall has no current caller or fresh access decision.
      if (kind === 'session-reference') continue
      // Host instructions and context snapshots are re-supplied through their own channels.
      if (
        kind === 'agent-instructions' ||
        kind === 'runtime-context' ||
        kind === 'skill-catalog' ||
        kind === 'skill-invocation'
      )
        continue
    }
    const parts: string[] = []
    for (const block of message.content as readonly { readonly type: string; readonly text?: unknown }[]) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text)
      else if (block.type === 'image' || block.type === 'file') parts.push(`[${block.type} attachment not included]`)
    }
    if (parts.length === 0) continue
    const text = parts.join('\n')
    entries.push(
      `[${message.role === 'user' ? 'User' : 'Assistant'}]\n${
        text.length > UNDELIVERED_ENTRY_MAX_CHARS ? `${text.slice(0, UNDELIVERED_ENTRY_MAX_CHARS)}… [truncated]` : text
      }`,
    )
  }
  if (entries.length === 0) return undefined
  const kept: string[] = []
  let size = 0
  for (const entry of entries.toReversed()) {
    if (size + entry.length > UNDELIVERED_HISTORY_MAX_CHARS && kept.length > 0) break
    kept.unshift(entry)
    size += entry.length
  }
  const omitted = entries.length - kept.length
  return [
    'Earlier messages of this DSH conversation that were not delivered to you. They are context only; answer the current request that follows.',
    ...(omitted === 0 ? [] : [`[${String(omitted)} earlier message(s) omitted]`]),
    ...kept,
  ].join('\n\n')
}

const PTC_SKILL_ROUTE_NOTICE =
  'For any instruction above to call `skill`, use only `tools.skill(...)` inside `run_code` through its generated SDK; do not call `skill` as a standalone tool. This note adds no tools or permissions.'
const DISABLED_SKILL_ROUTE_NOTICE =
  'DSH Skill route for this request: no direct `skill` or PTC `run_code` entry point is available. Do not call either tool or rely on older DSH skill names.'
const UNAVAILABLE_SKILL_CATALOG_NOTICE =
  'DSH Skill catalog is omitted because the `skill` tool is not available in this Agent scope; do not apply older DSH skill names.'
const REVOKED_SKILL_CATALOG_NOTICE =
  'DSH host skills previously listed in this session are no longer enabled. Do not call the DSH `skill` tool or rely on older DSH skill names.'
export const HOST_SKILL_LOADER_NOTICE =
  'Load listed DSH host skills via the DSH MCP `skill` tool (on the `dsh_host` / `dsh` MCP server); do not invoke them through native skill loaders or copy them into native skill directories.'

const SKILL_CATALOG_ENTRY_LINE = /^\s*-\s+`([^`]+)`\s*:/
const HARNESS_CHECKOUT_LINE = /^\s*Current DeepSeek Harness implementation checkout:\s*.+$/
const HARNESS_WEB_GUI_URL_LINE = /^\s*Current DeepSeek Harness Web GUI URL:\s*.+$/
const WORKING_DIRECTORY_LINE = /^\s*Current working directory:\s*.+$/
const SUBAGENT_CONTEXT_LINES: readonly RegExp[] = [
  /^\s*You are the root agent\. Your name is ".+"\.\s*$/,
  /^\s*You are a subagent delegated by agent ".+"\.\s*$/,
  /^\s*Your name is ".+"\.\s*$/,
  /^\s*The root agent of your collaboration tree is ".+"\.\s*$/,
  /^\s*To message other agents, use send_message\(\{ agent: "<agent-name>", message: "\.\.\." \}\)\.\s*$/,
  /^\s*When you finish, use send_message to send a self-contained result to the agent that delegated you\..*sending a message does not end your turn\.\s*$/,
  /^\s*Use list_agents\(\{\}\) to find your collaborator agents and their names\.\s*$/,
  /^\s*Your agent id is ".+"\. Your subagent tree root is unavailable\. Continue independent work; subagent discovery and messaging require an active root\.\s*$/,
  /^\s*Delegation depth for `(?:subagent|subagent_fork|subagent_oar)`: current \d+, maximum \d+, remaining levels 0\. Do not call `(?:subagent|subagent_fork|subagent_oar)` at this depth; carry out the work directly\.\s*$/,
]
const RUNTIME_CONTEXT_INTRO_LINES: ReadonlySet<string> = new Set([
  'The following information describes your current session:',
  'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.',
  'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
])

export interface RuntimeContextFilterOptions {
  readonly stripHarnessDevContext?: boolean
  readonly stripWorkingDirectory?: boolean
  readonly stripSubagentContext?: boolean
}

export interface SkillCatalogFilterOptions {
  readonly annotateHostSkillLoader?: boolean
}

/**
 * Strip DSH self-development checkout/Web-GUI bootstrap lines, withheld DSH subagent
 * identity/messaging instructions, and (for native CLIs that receive `cwd` through
 * `session/new`) the redundant working directory line from a `runtime-context` block.
 * Returns `''` when no meaningful context remains.
 */
export function filterRuntimeContextText(text: string, options: RuntimeContextFilterOptions): string {
  if (!options.stripHarnessDevContext && !options.stripWorkingDirectory && !options.stripSubagentContext) return text
  const reminderMatch = /^\s*<system-reminder>\r?\n?([\s\S]*?)\r?\n?<\/system-reminder>\s*$/.exec(text)
  const wrapped = reminderMatch !== null
  const body = wrapped ? reminderMatch[1]! : text
  const lines = body.split(/\r?\n/)
  const kept: string[] = []
  let removed = false
  for (const line of lines) {
    if (options.stripHarnessDevContext && (HARNESS_CHECKOUT_LINE.test(line) || HARNESS_WEB_GUI_URL_LINE.test(line))) {
      removed = true
      continue
    }
    if (options.stripWorkingDirectory && WORKING_DIRECTORY_LINE.test(line)) {
      removed = true
      continue
    }
    if (options.stripSubagentContext && SUBAGENT_CONTEXT_LINES.some((pattern) => pattern.test(line))) {
      removed = true
      continue
    }
    kept.push(line)
  }
  if (!removed) return text
  const meaningful = kept.filter((line) => {
    const trimmed = line.trim()
    return trimmed !== '' && !RUNTIME_CONTEXT_INTRO_LINES.has(trimmed)
  })
  if (meaningful.length === 0) return ''
  const rebuilt = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return wrapped ? `<system-reminder>\n${rebuilt}\n</system-reminder>` : rebuilt
}

/**
 * Count how many listed skills remain inside an `<available_skills>` block after
 * removing `excludedSkills`. Returns `undefined` when the text does not contain an
 * `<available_skills>` block.
 */
export function countRemainingSkillCatalogEntries(
  text: string,
  excludedSkills?: ReadonlySet<string>,
): number | undefined {
  const blockMatch = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(text)
  if (blockMatch === null) return undefined
  const inner = blockMatch[1] ?? ''
  let count = 0
  for (const line of inner.split('\n')) {
    const entryMatch = SKILL_CATALOG_ENTRY_LINE.exec(line)
    if (entryMatch === null) continue
    const name = entryMatch[1]!
    if (!excludedSkills?.has(name)) count += 1
  }
  return count
}

function withHostSkillLoaderNotice(text: string): string {
  if (text.includes(HOST_SKILL_LOADER_NOTICE)) return text
  const closingMatch = /\r?\n<\/system-reminder>\s*$/.exec(text)
  if (closingMatch !== null) {
    return `${text.slice(0, closingMatch.index)}\n${HOST_SKILL_LOADER_NOTICE}${text.slice(closingMatch.index)}`
  }
  const afterBlock = '</available_skills>'
  const blockEnd = text.indexOf(afterBlock)
  if (blockEnd !== -1) {
    const cut = blockEnd + afterBlock.length
    return `${text.slice(0, cut)}\n\n${HOST_SKILL_LOADER_NOTICE}${text.slice(cut)}`
  }
  return `${text}\n\n${HOST_SKILL_LOADER_NOTICE}`
}

/**
 * Mask disabled or native-overlapping skills from a DSH `skill-catalog` snapshot string,
 * and optionally append explicit DSH MCP `skill` loader guidance when active skills remain.
 * When every listed skill is filtered out, replaces the prompt text with an empty-catalog
 * reminder so the model is never shown an empty `<available_skills>` claiming skills exist.
 */
export function filterSkillCatalogText(
  text: string,
  excludedSkills: ReadonlySet<string>,
  options?: SkillCatalogFilterOptions,
): string {
  const annotate = options?.annotateHostSkillLoader === true
  if (excludedSkills.size === 0 && !annotate) return text
  const blockMatch = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(text)
  if (blockMatch === null) return text
  const inner = blockMatch[1] ?? ''
  const rawLines = inner.split('\n')
  const keptLines: string[] = []
  let keptEntryCount = 0
  let totalEntryCount = 0
  let skippingContinuation = false
  for (const line of rawLines) {
    const entryMatch = SKILL_CATALOG_ENTRY_LINE.exec(line)
    if (entryMatch !== null) {
      totalEntryCount += 1
      const name = entryMatch[1]!
      if (excludedSkills.has(name)) {
        skippingContinuation = true
        continue
      }
      skippingContinuation = false
      keptEntryCount += 1
      keptLines.push(line)
      continue
    }
    if (skippingContinuation && line.trim() !== '') continue
    skippingContinuation = false
    if (line.trim() !== '') keptLines.push(line)
  }
  if (totalEntryCount === keptEntryCount) {
    return annotate && keptEntryCount > 0 ? withHostSkillLoaderNotice(text) : text
  }
  if (keptEntryCount === 0) {
    return [
      '<system-reminder>',
      'No DSH host skills are currently enabled for this ACP session.',
      '',
      '<available_skills>',
      '</available_skills>',
      '',
      'Do not call the DSH `skill` tool for disabled or native workspace skills.',
      '</system-reminder>',
    ].join('\n')
  }
  const replacement = `<available_skills>\n${keptLines.join('\n')}\n</available_skills>`
  const rebuilt = `${text.slice(0, blockMatch.index)}${replacement}${text.slice(blockMatch.index + blockMatch[0].length)}`
  return annotate ? withHostSkillLoaderNotice(rebuilt) : rebuilt
}

function isAgentInstructionsMessage(message: UserMessage): boolean {
  const source: unknown = message.source
  return typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'agent-instructions'
}

function isSkillCatalogMessage(message: UserMessage): boolean {
  const source: unknown = message.source
  return typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'skill-catalog'
}

function isRuntimeContextMessage(message: UserMessage): boolean {
  const source: unknown = message.source
  return typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'runtime-context'
}

function isTimeContextMessage(message: UserMessage): boolean {
  const source: unknown = message.source
  return typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'time-context'
}

function isEmptySkillCatalogMessage(message: UserMessage, excludedSkills?: ReadonlySet<string>): boolean {
  if (!isSkillCatalogMessage(message)) return false
  let sawCatalog = false
  for (const block of message.content) {
    if (block.type !== 'text') return false
    const remaining = countRemainingSkillCatalogEntries(block.text, excludedSkills)
    if (remaining === undefined) return false
    sawCatalog = true
    if (remaining > 0) return false
  }
  return sawCatalog
}

function isGeneratedModelContextMessage(message: UserMessage): boolean {
  const source: unknown = message.source
  return (
    typeof source === 'object' &&
    source !== null &&
    'kind' in source &&
    (source.kind === 'runtime-context' || source.kind === 'skill-catalog')
  )
}

/** Validate the image limits before accepting any attachment bytes. */
export function validImageLimits(limits: ImageAttachmentLimits): boolean {
  const integers = [limits.maxImageBytes, limits.maxImagesPerMessage, limits.maxMessageImageBytes]
  return (
    integers.every((value) => Number.isSafeInteger(value) && value > 0) &&
    Array.isArray(limits.mediaTypes) &&
    limits.mediaTypes.every((value) => typeof value === 'string' && value.startsWith('image/'))
  )
}

export interface PromptContentOptions {
  /** ACP has no system role. Supply the host's current instructions as
   * explicitly labelled request context, including an empty replacement. */
  readonly system?: string
  /** Current DSH-owned model context snapshots, already source-allow-listed. */
  readonly modelContextSnapshots?: readonly ModelContextSnapshot[]
  /** Effective frozen request history, supplied only for an explicit blank rebind. */
  readonly reboundAgentInstructions?: readonly RequestMessage[]
  /** Skip host-injected AGENTS.md / CLAUDE.md messages when the ACP CLI natively loads workspace instructions. */
  readonly omitAgentInstructions?: boolean
  /** Strip DSH self-development checkout/Web-GUI lines from runtime-context snapshots and messages. */
  readonly stripHarnessDevContext?: boolean
  /** Strip redundant Current working directory line from runtime-context for native CLIs. */
  readonly stripWorkingDirectoryContext?: boolean
  /** Strip withheld DSH subagent identity/send_message/list_agents instructions from runtime-context. */
  readonly stripSubagentContext?: boolean
  /** Omit host 10-minute sampled time-context messages when schedule supplement is off. */
  readonly omitTimeContext?: boolean
  /** Omit empty skill-catalog messages/notices unless revoking a previously delivered catalog on this connection. */
  readonly suppressEmptySkillCatalog?: boolean
  /** Omit the `Replace prior DSH runtime-context...` header when no out-of-band snapshot or prior clearance is needed. */
  readonly suppressRedundantSnapshotWrapper?: boolean
  /** Inline explicit DSH MCP `skill` loader boundary guidance into non-empty direct `<available_skills>` reminders. */
  readonly annotateHostSkillLoader?: boolean
  /** Model-context kinds previously delivered on this ACP connection that require explicit clearing if later absent. */
  readonly priorDeliveredContextKinds?: ReadonlySet<'runtime-context' | 'skill-catalog'>
  /** DSH skill names to mask from skill-catalog messages and modelContextSnapshots. */
  readonly excludedSkills?: ReadonlySet<string>
  /** Effective frozen request history, supplied only when starting an Agent session over undelivered conversation. */
  readonly undeliveredHistory?: readonly RequestMessage[]
  /** Route exposed by the final tool presentation for this model request. */
  readonly skillRoute?: SkillRoute
  /** Whether the current Agent scope has the Skill tool used by either route. */
  readonly skillCatalogAvailable?: boolean
  readonly imageEnabled: boolean
  readonly attachments?: Pick<AttachmentStore, 'readImage' | 'imageLimits'>
  readonly signal: AbortSignal
}

export async function toAcpPrompt(
  messages: readonly UserMessage[],
  options: PromptContentOptions,
): Promise<acp.ContentBlock[]> {
  return (await prepareAcpPrompt(messages, options)).content
}

/**
 * Validate all admitted messages before session setup. The runtime decides
 * whether this generated projection needs sending on the final connection.
 */
export async function prepareAcpPrompt(
  messages: readonly UserMessage[],
  options: PromptContentOptions,
): Promise<{
  content: acp.ContentBlock[]
  projection?: AcpPromptProjection
  deliveredContextKinds: ReadonlySet<'runtime-context' | 'skill-catalog'>
}> {
  const skillRoute = options.skillRoute ?? 'direct'
  const excludedSkills = options.excludedSkills ?? new Set<string>()
  const annotateHostSkillLoader = options.annotateHostSkillLoader === true && skillRoute === 'direct'
  const transformSkillCatalog = excludedSkills.size > 0 || annotateHostSkillLoader
  const skillCatalogFilterOptions: SkillCatalogFilterOptions | undefined = annotateHostSkillLoader
    ? { annotateHostSkillLoader: true }
    : undefined
  const cleanRuntimeContext =
    options.stripHarnessDevContext === true ||
    options.stripWorkingDirectoryContext === true ||
    options.stripSubagentContext === true
  const runtimeFilterOptions: RuntimeContextFilterOptions = {
    ...(options.stripHarnessDevContext ? { stripHarnessDevContext: true } : {}),
    ...(options.stripWorkingDirectoryContext ? { stripWorkingDirectory: true } : {}),
    ...(options.stripSubagentContext ? { stripSubagentContext: true } : {}),
  }
  const suppressEmptySkillCatalog = options.suppressEmptySkillCatalog === true
  const suppressRedundantSnapshotWrapper = options.suppressRedundantSnapshotWrapper === true
  const priorSkillCatalogDelivered = options.priorDeliveredContextKinds?.has('skill-catalog') === true
  const priorRuntimeContextDelivered = options.priorDeliveredContextKinds?.has('runtime-context') === true

  const snapshots: ModelContextSnapshot[] = []
  for (const snapshot of options.modelContextSnapshots ?? []) {
    if (snapshot.source === 'runtime-context' && cleanRuntimeContext) {
      const cleaned = filterRuntimeContextText(snapshot.text, runtimeFilterOptions)
      if (cleaned === '') continue
      snapshots.push(cleaned === snapshot.text ? snapshot : { ...snapshot, text: cleaned })
      continue
    }
    if (snapshot.source === 'skill-catalog') {
      if (suppressEmptySkillCatalog && countRemainingSkillCatalogEntries(snapshot.text, excludedSkills) === 0) {
        continue
      }
      if (transformSkillCatalog) {
        const updated = filterSkillCatalogText(snapshot.text, excludedSkills, skillCatalogFilterOptions)
        snapshots.push(updated === snapshot.text ? snapshot : { ...snapshot, text: updated })
      } else {
        snapshots.push(snapshot)
      }
      continue
    }
    snapshots.push(snapshot)
  }

  const skillCatalogAvailable =
    options.skillCatalogAvailable ?? snapshots.some((snapshot) => snapshot.source === 'skill-catalog')
  const skillCatalogReferenced =
    messages.some(isSkillCatalogMessage) || snapshots.some((snapshot) => snapshot.source === 'skill-catalog')
  const canDeliverSkillCatalog = skillCatalogAvailable && skillRoute !== 'disabled'
  const dropAgentInstructions =
    options.omitAgentInstructions === true && messages.some((message) => !isAgentInstructionsMessage(message))
  const dropTimeContext = options.omitTimeContext === true && messages.some((message) => !isTimeContextMessage(message))
  const admittedMessages: UserMessage[] = []
  for (const message of messages) {
    const source = message.source as { kind?: string; name?: string }
    if (source?.kind === 'skill-invocation' && source.name && excludedSkills.has(source.name)) continue
    if (dropAgentInstructions && isAgentInstructionsMessage(message)) continue
    if (dropTimeContext && isTimeContextMessage(message)) continue
    if (isSkillCatalogMessage(message)) {
      if (!canDeliverSkillCatalog) continue
      if (suppressEmptySkillCatalog && isEmptySkillCatalogMessage(message, excludedSkills)) continue
      admittedMessages.push(
        transformSkillCatalog
          ? {
              ...message,
              content: message.content.map((block) =>
                block.type === 'text'
                  ? { ...block, text: filterSkillCatalogText(block.text, excludedSkills, skillCatalogFilterOptions) }
                  : block,
              ),
            }
          : message,
      )
      continue
    }
    if (cleanRuntimeContext && isRuntimeContextMessage(message)) {
      const cleanedContent: Array<UserMessage['content'][number]> = []
      let modified = false
      for (const block of message.content) {
        if (block.type !== 'text') {
          cleanedContent.push(block)
          continue
        }
        const cleaned = filterRuntimeContextText(block.text, runtimeFilterOptions)
        if (cleaned !== block.text) modified = true
        if (cleaned !== '') cleanedContent.push(cleaned === block.text ? block : { ...block, text: cleaned })
      }
      if (cleanedContent.length === 0) continue
      admittedMessages.push(modified ? { ...message, content: cleanedContent } : message)
      continue
    }
    admittedMessages.push(message)
  }
  const images: { readonly ref: ImageAttachmentRef }[] = []
  for (const message of admittedMessages) {
    for (const block of message.content) {
      if (block.type === 'image') images.push({ ref: block.attachment })
    }
  }
  if (images.length > 0) {
    if (!options.imageEnabled) {
      throw new AcpPromptContentError(
        'dsh-acp: the ACP agent did not advertise image prompt support; the image was not sent',
      )
    }
    const attachments = options.attachments
    if (attachments === undefined) {
      throw new AcpPromptContentError('dsh-acp: DSH attachment storage is unavailable; the image was not sent')
    }
    if (!validImageLimits(attachments.imageLimits)) {
      throw new AcpPromptContentError('dsh-acp: DSH image limits are unavailable or invalid; the image was not sent')
    }
    const { imageLimits } = attachments
    let declaredTotal = 0
    for (const image of images) {
      const ref = image.ref as { readonly mediaType?: unknown; readonly bytes?: unknown }
      if (
        typeof ref.mediaType !== 'string' ||
        !ref.mediaType.startsWith('image/') ||
        !imageLimits.mediaTypes.includes(ref.mediaType as never) ||
        !Number.isSafeInteger(ref.bytes) ||
        (ref.bytes as number) < 0 ||
        (ref.bytes as number) > imageLimits.maxImageBytes
      ) {
        throw new AcpPromptContentError(
          'dsh-acp: an image declaration exceeds the configured DSH image limits; nothing was sent',
        )
      }
      declaredTotal += ref.bytes as number
      if (images.length > imageLimits.maxImagesPerMessage || declaredTotal > imageLimits.maxMessageImageBytes) {
        throw new AcpPromptContentError(
          'dsh-acp: the prompt images exceed the configured DSH count or byte limits; nothing was sent',
        )
      }
    }
  }
  const blocks: acp.ContentBlock[] = []
  let imageIndex = 0
  let actualTotal = 0
  for (const message of admittedMessages) {
    const generatedModelContext = isGeneratedModelContextMessage(message)
    const messageBlockStart = blocks.length
    for (const block of message.content) {
      // Native settlement notices embed the child's whole assistant output. ACP has no
      // reasoning input block; keep the closing answer without promoting private thoughts to text.
      if (message.source.kind === 'subagent-settled' && block.type === 'reasoning') continue
      if (block.type === 'text') {
        blocks.push({
          type: 'text',
          text: block.text,
        })
        continue
      }
      if (block.type === 'image') {
        const attachments = options.attachments
        const image = images[imageIndex++]
        if (attachments === undefined || image === undefined)
          throw new AcpPromptContentError('dsh-acp: DSH attachment storage is unavailable; the image was not sent')
        options.signal.throwIfAborted()
        const stored = await attachments.readImage(block.attachment, options.signal)
        options.signal.throwIfAborted()
        const storedRecord = stored as unknown as {
          readonly ref?: { readonly mediaType?: unknown; readonly bytes?: unknown }
          readonly data?: unknown
        }
        const storedMediaType = storedRecord.ref?.mediaType
        const storedBytes = storedRecord.ref?.bytes
        const actual = storedRecord.data instanceof Uint8Array ? storedRecord.data.byteLength : -1
        if (
          typeof storedMediaType !== 'string' ||
          !Number.isSafeInteger(storedBytes) ||
          actual < 0 ||
          actual !== storedBytes ||
          storedBytes !== block.attachment.bytes ||
          storedMediaType !== block.attachment.mediaType ||
          !storedMediaType.startsWith('image/') ||
          !attachments.imageLimits.mediaTypes.includes(storedMediaType as never) ||
          actual > attachments.imageLimits.maxImageBytes
        ) {
          throw new AcpPromptContentError(
            'dsh-acp: stored image bytes or media type do not match the DSH declaration/limits; nothing was sent',
          )
        }
        actualTotal += actual
        if (actualTotal > attachments.imageLimits.maxMessageImageBytes) {
          throw new AcpPromptContentError(
            'dsh-acp: stored prompt images exceed the configured DSH byte limit; nothing was sent',
          )
        }
        blocks.push({
          type: 'image',
          data: Buffer.from(storedRecord.data as Uint8Array).toString('base64'),
          mimeType: storedMediaType,
        })
        continue
      }
      throw new AcpPromptContentError(
        `dsh-acp: cannot represent a "${block.type}" prompt block on the negotiated ACP connection; nothing was sent`,
      )
    }
    if (isSkillCatalogMessage(message) && skillRoute === 'ptc')
      blocks.push({ type: 'text', text: generatedContextBlock(PTC_SKILL_ROUTE_NOTICE) })
    if (generatedModelContext && blocks.length > messageBlockStart) {
      blocks.splice(messageBlockStart, 0, { type: 'text', text: generatedContextSeparator })
      blocks.push({ type: 'text', text: generatedContextSeparator })
    }
  }
  if (blocks.length === 0) {
    throw new AcpPromptContentError(
      'dsh-acp: the claimed message(s) carry no supported content; nothing to send to the ACP agent',
    )
  }
  if (options.undeliveredHistory !== undefined) {
    const history = undeliveredHistoryText(admittedMessages, options.undeliveredHistory)
    if (history !== undefined) blocks.unshift({ type: 'text', text: generatedContextBlock(history) })
  }
  if (options.reboundAgentInstructions !== undefined && options.omitAgentInstructions !== true) {
    const instructions = reboundAgentInstructions(admittedMessages, options.reboundAgentInstructions)
    const instructionBlocks: acp.ContentBlock[] = []
    for (const message of instructions) {
      instructionBlocks.push({ type: 'text', text: generatedContextSeparator })
      for (const block of message.content) {
        if (block.type === 'text') instructionBlocks.push({ type: 'text', text: block.text })
      }
      instructionBlocks.push({ type: 'text', text: generatedContextSeparator })
    }
    blocks.unshift(...instructionBlocks)
  }
  if (options.system !== undefined) {
    blocks.unshift({
      type: 'text',
      text: generatedContextBlock(
        hostInstructionsLead + '\n\n' + (options.system || 'No additional host instructions.'),
      ),
    })
  }
  const admittedBlockCount = blocks.length
  const hasActiveSkillCatalog =
    canDeliverSkillCatalog &&
    (snapshots.some((snapshot) => snapshot.source === 'skill-catalog') || admittedMessages.some(isSkillCatalogMessage))
  const emitSuppressedSkillRevocation =
    suppressEmptySkillCatalog && !hasActiveSkillCatalog && priorSkillCatalogDelivered

  if (options.modelContextSnapshots !== undefined) {
    // A restored or replacement snapshot can acquire a different message ID. Only the
    // latest valid Host snapshot of the same kind and exact text can supply it in-band.
    const admittedSnapshots = currentModelContextSnapshots(admittedMessages, canDeliverSkillCatalog)
    // ACP peers can join adjacent text blocks differently. Across IDs only one block
    // proves that the wire text itself matches the projected snapshot.
    const singleBlockIds = new Set(
      admittedMessages.filter((message) => message.content.length === 1).map((message) => String(message.id)),
    )
    const snapshotsByKind = new Map(
      snapshots
        .filter((snapshot) => snapshot.source !== 'skill-catalog' || canDeliverSkillCatalog)
        .map((snapshot) => [snapshot.source, snapshot]),
    )
    let hasOutOfBandSnapshot = false
    let hasNeededClearance = false
    const contextLines = (['runtime-context', 'skill-catalog'] as const)
      .map((kind) => {
        if (kind === 'skill-catalog') {
          if (suppressEmptySkillCatalog && !hasActiveSkillCatalog) return ''
          if (!suppressEmptySkillCatalog && !canDeliverSkillCatalog && skillCatalogReferenced) return ''
        }
        const snapshot = snapshotsByKind.get(kind)
        if (snapshot === undefined) {
          if (suppressRedundantSnapshotWrapper) {
            const hadPrior = kind === 'skill-catalog' ? priorSkillCatalogDelivered : priorRuntimeContextDelivered
            if (!hadPrior) return ''
            hasNeededClearance = true
          }
          return `${kind}: no current snapshot; do not apply older DSH ${kind === 'skill-catalog' ? 'skill names' : 'context'}.`
        }
        if (
          admittedSnapshots.some(
            (entry) =>
              entry.source === kind &&
              entry.text === snapshot.text &&
              entry.id !== undefined &&
              (entry.id === snapshot.id || singleBlockIds.has(entry.id)),
          )
        )
          return `${kind}: supplied below.`
        hasOutOfBandSnapshot = true
        const route = kind === 'skill-catalog' && skillRoute === 'ptc' ? `\n\n${PTC_SKILL_ROUTE_NOTICE}` : ''
        return `[${kind}]\n${snapshot.text}${route}`
      })
      .filter((line) => line !== '')
    const shouldEmitSnapshotWrapper =
      !suppressRedundantSnapshotWrapper || ((hasOutOfBandSnapshot || hasNeededClearance) && contextLines.length > 0)
    if (shouldEmitSnapshotWrapper) {
      blocks.unshift({
        type: 'text',
        text: generatedContextBlock(
          [
            'Replace prior DSH runtime-context and skill-catalog with these snapshots. Tool access is unchanged:',
            ...contextLines,
          ].join('\n\n'),
        ),
      })
    }
  }
  if (suppressEmptySkillCatalog) {
    if (emitSuppressedSkillRevocation) {
      blocks.unshift({ type: 'text', text: generatedContextBlock(REVOKED_SKILL_CATALOG_NOTICE) })
    }
  } else if (skillCatalogReferenced && !canDeliverSkillCatalog) {
    const notice = skillRoute === 'disabled' ? DISABLED_SKILL_ROUTE_NOTICE : UNAVAILABLE_SKILL_CATALOG_NOTICE
    blocks.unshift({ type: 'text', text: generatedContextBlock(notice) })
  }

  const deliveredContextKinds = new Set<'runtime-context' | 'skill-catalog'>()
  if (
    snapshots.some((snapshot) => snapshot.source === 'runtime-context') ||
    admittedMessages.some(isRuntimeContextMessage)
  ) {
    deliveredContextKinds.add('runtime-context')
  }
  if (hasActiveSkillCatalog) {
    deliveredContextKinds.add('skill-catalog')
  }

  if (options.modelContextSnapshots === undefined) return { content: blocks, deliveredContextKinds }
  // Stable across replacement message IDs. Include route availability because
  // revoking Skill or switching to PTC changes what the Agent may do.
  const key = JSON.stringify([
    skillRoute,
    suppressEmptySkillCatalog ? emitSuppressedSkillRevocation : skillCatalogReferenced,
    canDeliverSkillCatalog,
    snapshots
      .filter(({ source }) => source !== 'skill-catalog' || canDeliverSkillCatalog)
      .map(({ source, text }) => [source, text]),
  ])
  return {
    content: blocks,
    projection: { key, prefixLength: blocks.length - admittedBlockCount },
    deliveredContextKinds,
  }
}

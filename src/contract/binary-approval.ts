/**
 * Dependency-free shared wire contract for structured ACP binary approval cards.
 *
 * Host policy code encodes bilingual structured views into `displayReason[ACP_BINARY_APPROVAL_CARD_KEY]`
 * while keeping `displayReason.en` and `displayReason.zh` as clean human-readable plain text for
 * native fallbacks, team approval summaries, and durable session logs.
 */

export const ACP_BINARY_APPROVAL_CARD_KEY = 'x-dsh-acp-card'

export type AcpBinaryApprovalLanguage = 'en' | 'zh'

export interface AcpBinaryApprovalMetadataItem {
  readonly label: string
  readonly value: string
}

export interface AcpBinaryApprovalCodeBlock {
  readonly label: string
  readonly language?: string
  readonly content: string
}

export interface AcpBinaryApprovalLocaleView {
  /** Single-line clear primary title, e.g. `cua_run_code`, `MCP · linear / create_issue`, `执行命令`, `编辑文件`. */
  readonly headline: string
  /** Concise human-readable summary (e.g. description / toolSummary / terminal scope guidance). */
  readonly summary?: string
  /** Policy or AI review fallback notice when applicable. */
  readonly policyNotice?: string
  /** Structured single-line metadata rows (working directory, file path, background wait, locations). */
  readonly metadata?: readonly AcpBinaryApprovalMetadataItem[]
  /** Code / shell command / file diff / JSON parameter blocks preserving full newlines and indentation. */
  readonly codeBlocks?: readonly AcpBinaryApprovalCodeBlock[]
  /** Non-standard choice wording or "Choosing Reject cancels this request." notes. */
  readonly choiceNotes?: readonly string[]
}

export interface AcpBinaryApprovalPayload {
  readonly version: 1
  readonly en: AcpBinaryApprovalLocaleView
  readonly zh: AcpBinaryApprovalLocaleView
}

export type AcpBinaryApprovalDisplayReason = {
  readonly en: string
  readonly zh: string
  readonly [ACP_BINARY_APPROVAL_CARD_KEY]: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function decodeMetadata(value: unknown): readonly AcpBinaryApprovalMetadataItem[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const items: AcpBinaryApprovalMetadataItem[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry) || typeof entry.label !== 'string' || typeof entry.value !== 'string') return undefined
    items.push({ label: entry.label, value: entry.value })
  }
  return items
}

function decodeCodeBlocks(value: unknown): readonly AcpBinaryApprovalCodeBlock[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const blocks: AcpBinaryApprovalCodeBlock[] = []
  for (const entry of value) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.label !== 'string' ||
      typeof entry.content !== 'string' ||
      (entry.language !== undefined && typeof entry.language !== 'string')
    ) {
      return undefined
    }
    blocks.push({
      label: entry.label,
      ...(entry.language === undefined ? {} : { language: entry.language }),
      content: entry.content,
    })
  }
  return blocks
}

function decodeChoiceNotes(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const notes: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined
    notes.push(entry)
  }
  return notes
}

function decodeLocaleView(value: unknown): AcpBinaryApprovalLocaleView | undefined {
  if (!isPlainRecord(value)) return undefined
  if (typeof value.headline !== 'string' || value.headline.trim().length === 0) return undefined
  if (value.summary !== undefined && typeof value.summary !== 'string') return undefined
  if (value.policyNotice !== undefined && typeof value.policyNotice !== 'string') return undefined
  let metadata: readonly AcpBinaryApprovalMetadataItem[] | undefined
  if (value.metadata !== undefined) {
    metadata = decodeMetadata(value.metadata)
    if (metadata === undefined) return undefined
  }
  let codeBlocks: readonly AcpBinaryApprovalCodeBlock[] | undefined
  if (value.codeBlocks !== undefined) {
    codeBlocks = decodeCodeBlocks(value.codeBlocks)
    if (codeBlocks === undefined) return undefined
  }
  let choiceNotes: readonly string[] | undefined
  if (value.choiceNotes !== undefined) {
    choiceNotes = decodeChoiceNotes(value.choiceNotes)
    if (choiceNotes === undefined) return undefined
  }
  return {
    headline: value.headline,
    ...(value.summary === undefined ? {} : { summary: value.summary }),
    ...(value.policyNotice === undefined ? {} : { policyNotice: value.policyNotice }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(codeBlocks === undefined ? {} : { codeBlocks }),
    ...(choiceNotes === undefined ? {} : { choiceNotes }),
  }
}

export function encodeAcpBinaryApprovalDisplayReason(
  text: { readonly en: string; readonly zh: string },
  payload: AcpBinaryApprovalPayload,
): AcpBinaryApprovalDisplayReason {
  return {
    en: text.en,
    zh: text.zh,
    [ACP_BINARY_APPROVAL_CARD_KEY]: JSON.stringify(payload),
  }
}

export function decodeAcpBinaryApprovalDisplayReason(displayReason: unknown): AcpBinaryApprovalPayload | undefined {
  if (!isPlainRecord(displayReason)) return undefined
  const encoded = displayReason[ACP_BINARY_APPROVAL_CARD_KEY]
  if (typeof encoded !== 'string' || encoded.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(encoded)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1) return undefined
  const en = decodeLocaleView(parsed.en)
  const zh = decodeLocaleView(parsed.zh)
  if (en === undefined || zh === undefined) return undefined
  return { version: 1, en, zh }
}

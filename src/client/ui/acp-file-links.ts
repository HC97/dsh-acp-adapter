/**
 * Lossless presentation-layer normalization of `file://` Markdown link/image
 * destinations into DSH `parseFileLink`-compatible angle-bracket local paths.
 * Strictly skips fenced code blocks and inline code spans, and leaves remote
 * UNC hosts, query-bearing URLs, and malformed escapes untouched.
 */

const ASCII_PUNCTUATION = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const PERCENT_SEQUENCE_RE = /(?:%[0-9a-fA-F]{2})+/g
const WINDOWS_DRIVE_PREFIX_RE = /^\/([a-z])(?::|%3a)([\\/])/i
const REF_DEF_PREFIX_RE = /^[ ]{0,3}\[(?:[^\]\\]|\\.)+\]:[ \t]*(?:\r?\n[ \t]*)?/

interface FenceState {
  readonly char: '`' | '~'
  readonly length: number
  readonly quoteDepth: number
}

function leadingQuoteDepth(line: string): { readonly quoteDepth: number; readonly contentStart: number } {
  let index = 0
  let quoteDepth = 0
  while (index < line.length) {
    let spaces = 0
    while (index + spaces < line.length && (line[index + spaces] === ' ' || line[index + spaces] === '\t')) {
      spaces++
    }
    if (line[index + spaces] === '>') {
      quoteDepth++
      index += spaces + 1
      if (line[index] === ' ' || line[index] === '\t') index++
      continue
    }
    index += spaces
    break
  }
  return { quoteDepth, contentStart: index }
}

function parseOpeningFence(line: string): FenceState | undefined {
  const { quoteDepth, contentStart } = leadingQuoteDepth(line)
  const first = line[contentStart]
  if (first !== '`' && first !== '~') return undefined
  let length = 0
  while (line[contentStart + length] === first) length++
  if (length < 3) return undefined
  const info = line.slice(contentStart + length)
  // CommonMark: backtick fenced code info strings cannot contain backticks.
  if (first === '`' && info.includes('`')) return undefined
  return { char: first, length, quoteDepth }
}

function isClosingFence(line: string, fence: FenceState): boolean {
  const { quoteDepth, contentStart } = leadingQuoteDepth(line)
  if (quoteDepth < fence.quoteDepth) return false
  if (line[contentStart] !== fence.char) return false
  let length = 0
  while (line[contentStart + length] === fence.char) length++
  if (length < fence.length) return false
  for (let i = contentStart + length; i < line.length; i++) {
    const ch = line[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') return false
  }
  return true
}

function encodeUnsafeDecodedChar(ch: string): string {
  switch (ch) {
    case '%':
      return '%25'
    case '#':
      return '%23'
    case '?':
      return '%3F'
    case '<':
      return '%3C'
    case '>':
      return '%3E'
    case '\\':
      return '%5C'
    case ':':
      return '%3A'
    default:
      return ch
  }
}

function normalizeFileUriDestination(rawDest: string, unescapePunctuation: boolean): string | undefined {
  if (!/^file:\/\//i.test(rawDest)) return undefined
  let rest = rawDest.slice('file://'.length)
  if (unescapePunctuation) {
    rest = rest.replace(/\\([()<>])/g, '$1')
  }
  let pathWithFragment: string
  if (rest.startsWith('/')) {
    pathWithFragment = rest
  } else if (/^localhost\//i.test(rest)) {
    pathWithFragment = rest.slice('localhost'.length)
  } else {
    // Keep non-empty non-localhost hosts (e.g. remote UNC `file://server/share`) untouched.
    return undefined
  }

  const hashIndex = pathWithFragment.indexOf('#')
  let pathPart = hashIndex < 0 ? pathWithFragment : pathWithFragment.slice(0, hashIndex)
  const rawFragment = hashIndex < 0 ? '' : pathWithFragment.slice(hashIndex)

  // DSH parseFileLink rejects query strings in destinations.
  if (pathPart.includes('?')) return undefined

  // Normalize Windows drive URIs (`file:///C:/repo/a.ts`, `file:///C%3A/repo/a.ts`) to `C:/repo/a.ts`.
  const winMatch = WINDOWS_DRIVE_PREFIX_RE.exec(pathPart)
  if (winMatch !== null) {
    pathPart = `${winMatch[1]}:${winMatch[2]}${pathPart.slice(winMatch[0].length)}`
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathPart)
  } catch {
    return undefined
  }
  if (decodedPath.length === 0 || CONTROL_CHAR_RE.test(decodedPath)) return undefined
  if (CONTROL_CHAR_RE.test(rawFragment)) return undefined

  // Decode safe percent sequences (such as `%20` and UTF-8 bytes) while preserving
  // percent-encoding for characters that are significant to CommonMark `<...>` or parseFileLink.
  let normalizedPath = pathPart.replace(PERCENT_SEQUENCE_RE, (seq) => {
    const decoded = decodeURIComponent(seq)
    let out = ''
    for (const ch of decoded) out += encodeUnsafeDecodedChar(ch)
    return out
  })
  // Ensure no literal `<`, `>`, or `\` can break CommonMark angle-bracket destinations.
  normalizedPath = normalizedPath.replace(/[<\\>]/g, (ch) => encodeUnsafeDecodedChar(ch))

  // Must remain an explicit POSIX-rooted or Windows-drive local path for parseFileLink.
  if (!/^(?:\/|[a-z]:\/)/i.test(normalizedPath)) return undefined

  const normalizedFragment = rawFragment.replace(/[<>]/g, (ch) => (ch === '<' ? '%3C' : '%3E'))
  return `<${normalizedPath}${normalizedFragment}>`
}

function skipOptionalTitleAndCloseParen(text: string, start: number): number {
  let index = start
  let sawWhitespace = false
  while (index < text.length) {
    const ch = text[index]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      sawWhitespace = true
      index++
      continue
    }
    break
  }
  if (text[index] === ')') return index

  // Optional Markdown link title requires separating whitespace after destination.
  const quote = text[index]
  if (!sawWhitespace || (quote !== '"' && quote !== "'" && quote !== '(')) return -1
  const closeQuote = quote === '(' ? ')' : quote
  index++
  while (index < text.length) {
    const ch = text[index]!
    if (ch === '\\' && index + 1 < text.length && ASCII_PUNCTUATION.test(text[index + 1]!)) {
      index += 2
      continue
    }
    if (quote === '(' && ch === '(') return -1
    if (ch === closeQuote) {
      index++
      break
    }
    index++
  }
  if (text[index - 1] !== closeQuote) return -1
  while (index < text.length) {
    const ch = text[index]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index++
      continue
    }
    break
  }
  return text[index] === ')' ? index : -1
}

function tryNormalizeInlineLinkTarget(
  text: string,
  openParenIndex: number,
): { readonly replacement: string; readonly endIndex: number } | undefined {
  let index = openParenIndex + 1
  const wsStart = index
  while (index < text.length) {
    const ch = text[index]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index++
      continue
    }
    break
  }
  const leadingWs = text.slice(wsStart, index)

  if (text[index] === '<') {
    const destStart = index + 1
    let cursor = destStart
    while (cursor < text.length) {
      const ch = text[cursor]!
      if (ch === '\n' || ch === '\r' || ch === '<') return undefined
      if (ch === '\\' && cursor + 1 < text.length && ASCII_PUNCTUATION.test(text[cursor + 1]!)) {
        cursor += 2
        continue
      }
      if (ch === '>') break
      cursor++
    }
    if (text[cursor] !== '>') return undefined
    const closeParen = skipOptionalTitleAndCloseParen(text, cursor + 1)
    if (closeParen < 0) return undefined
    const rawDest = text.slice(destStart, cursor)
    const normalized = normalizeFileUriDestination(rawDest, true)
    if (normalized === undefined) return undefined
    const trailing = text.slice(cursor + 1, closeParen + 1)
    return {
      replacement: `(${leadingWs}${normalized}${trailing}`,
      endIndex: closeParen + 1,
    }
  }

  const destStart = index
  let cursor = destStart
  let parenDepth = 0
  while (cursor < text.length) {
    const ch = text[cursor]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || CONTROL_CHAR_RE.test(ch)) break
    if (ch === '\\' && cursor + 1 < text.length && ASCII_PUNCTUATION.test(text[cursor + 1]!)) {
      cursor += 2
      continue
    }
    if (ch === '(') {
      parenDepth++
      cursor++
      continue
    }
    if (ch === ')') {
      if (parenDepth === 0) break
      parenDepth--
      cursor++
      continue
    }
    cursor++
  }
  if (parenDepth !== 0 || cursor === destStart) return undefined
  const closeParen = skipOptionalTitleAndCloseParen(text, cursor)
  if (closeParen < 0) return undefined
  const rawDest = text.slice(destStart, cursor)
  const normalized = normalizeFileUriDestination(rawDest, true)
  if (normalized === undefined) return undefined
  const trailing = text.slice(cursor, closeParen + 1)
  return {
    replacement: `(${leadingWs}${normalized}${trailing}`,
    endIndex: closeParen + 1,
  }
}

function findInlineCodeSpanEnd(text: string, start: number, tickCount: number): number {
  let cursor = start
  while (cursor < text.length) {
    const ch = text[cursor]!
    if (ch === '\n') {
      // Inline code spans do not cross blank lines (paragraph boundaries).
      let probe = cursor + 1
      while (probe < text.length && (text[probe] === ' ' || text[probe] === '\t' || text[probe] === '\r')) probe++
      if (text[probe] === '\n') return -1
      cursor++
      continue
    }
    if (ch === '`') {
      let run = 0
      while (text[cursor + run] === '`') run++
      if (run === tickCount) return cursor + run
      cursor += run
      continue
    }
    cursor++
  }
  return -1
}

function tryNormalizeReferenceDefinition(
  text: string,
  lineStart: number,
): { readonly replacement: string; readonly endIndex: number } | undefined {
  const rest = text.slice(lineStart)
  const prefixMatch = REF_DEF_PREFIX_RE.exec(rest)
  if (prefixMatch === null) return undefined
  const destStart = lineStart + prefixMatch[0].length
  if (text[destStart] === '<') {
    let cursor = destStart + 1
    while (cursor < text.length && text[cursor] !== '>' && text[cursor] !== '\n' && text[cursor] !== '\r') {
      if (text[cursor] === '\\' && cursor + 1 < text.length && ASCII_PUNCTUATION.test(text[cursor + 1]!)) {
        cursor += 2
        continue
      }
      cursor++
    }
    if (text[cursor] !== '>') return undefined
    const rawDest = text.slice(destStart + 1, cursor)
    const normalized = normalizeFileUriDestination(rawDest, true)
    if (normalized === undefined) return undefined
    return {
      replacement: `${prefixMatch[0]}${normalized}`,
      endIndex: cursor + 1,
    }
  }
  let cursor = destStart
  while (cursor < text.length) {
    const ch = text[cursor]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || CONTROL_CHAR_RE.test(ch)) break
    cursor++
  }
  if (cursor === destStart) return undefined
  const rawDest = text.slice(destStart, cursor)
  const normalized = normalizeFileUriDestination(rawDest, true)
  if (normalized === undefined) return undefined
  return {
    replacement: `${prefixMatch[0]}${normalized}`,
    endIndex: cursor,
  }
}

function normalizeNonFencedSegment(text: string): string {
  if (!/file:\/\//i.test(text)) return text
  let out = ''
  let lastCopied = 0
  let index = 0
  let bracketDepth = 0
  let atLineStart = true

  while (index < text.length) {
    if (atLineStart) {
      atLineStart = false
      const refDef = tryNormalizeReferenceDefinition(text, index)
      if (refDef !== undefined) {
        out += text.slice(lastCopied, index) + refDef.replacement
        index = refDef.endIndex
        lastCopied = index
        bracketDepth = 0
        continue
      }
    }

    const ch = text[index]!
    if (ch === '\n') {
      let probe = index + 1
      while (probe < text.length && (text[probe] === ' ' || text[probe] === '\t' || text[probe] === '\r')) probe++
      if (text[probe] === '\n') bracketDepth = 0
      index++
      atLineStart = true
      continue
    }

    // CommonMark backslash escape prevents punctuation from starting code spans or brackets.
    if (ch === '\\' && index + 1 < text.length && ASCII_PUNCTUATION.test(text[index + 1]!)) {
      index += 2
      continue
    }

    // Inline code spans (`...` or ``...``) are skipped verbatim.
    if (ch === '`') {
      let tickCount = 0
      while (text[index + tickCount] === '`') tickCount++
      const spanEnd = findInlineCodeSpanEnd(text, index + tickCount, tickCount)
      if (spanEnd >= 0) {
        index = spanEnd
      } else {
        index += tickCount
      }
      continue
    }

    if (ch === '[') {
      bracketDepth++
      index++
      continue
    }

    if (ch === ']' && bracketDepth > 0) {
      bracketDepth--
      if (text[index + 1] === '(') {
        const normalized = tryNormalizeInlineLinkTarget(text, index + 1)
        if (normalized !== undefined) {
          out += text.slice(lastCopied, index + 1) + normalized.replacement
          index = normalized.endIndex
          lastCopied = index
          continue
        }
      }
      index++
      continue
    }

    index++
  }

  if (lastCopied === 0) return text
  return out + text.slice(lastCopied)
}

/**
 * Rewrite Markdown link/image `file://` targets outside fenced code blocks and
 * inline code spans into DSH `parseFileLink`-compatible `<...>` local paths.
 */
export function normalizeAcpFileLinks(text: string): string {
  if (!/file:\/\//i.test(text)) return text

  const lines = text.split('\n')
  let fence: FenceState | undefined
  let changed = false
  const outChunks: string[] = []
  let plainBuffer: string[] = []

  const flushPlain = (): void => {
    if (plainBuffer.length === 0) return
    const raw = plainBuffer.join('\n')
    const normalized = normalizeNonFencedSegment(raw)
    if (normalized !== raw) changed = true
    outChunks.push(normalized)
    plainBuffer = []
  }

  for (const line of lines) {
    if (fence !== undefined) {
      const { quoteDepth } = leadingQuoteDepth(line)
      if (quoteDepth < fence.quoteDepth) {
        fence = undefined
      } else {
        outChunks.push(line)
        if (isClosingFence(line, fence)) fence = undefined
        continue
      }
    }

    const opening = parseOpeningFence(line)
    if (opening !== undefined) {
      flushPlain()
      fence = opening
      outChunks.push(line)
      continue
    }

    plainBuffer.push(line)
  }

  flushPlain()
  return changed ? outChunks.join('\n') : text
}

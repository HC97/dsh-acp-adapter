import type { TokenUsage } from '@deepseek-ai/dsh-llm'

export interface AcpPromptUsageInput {
  readonly totalTokens?: unknown
  readonly inputTokens?: unknown
  readonly outputTokens?: unknown
  readonly thoughtTokens?: unknown
  readonly cachedReadTokens?: unknown
  readonly cachedWriteTokens?: unknown
}

function nonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
    ? value
    : undefined
}

function optionalSafeInt(
  value: unknown,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false } {
  if (value === undefined || value === null) return { ok: true, value: undefined }
  const parsed = nonNegativeSafeInt(value)
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed }
}

/**
 * Validate and normalize an ACP v1 `PromptResponse.usage` payload into DSH's
 * disjoint per-call `TokenUsage` contract (`inputTokens` = uncached input only,
 * `outputTokens` = total completion tokens including reasoning/thought tokens).
 *
 * Returns `undefined` whenever fields are missing, non-integer, all zero, or
 * contradict any provable disjoint/aggregate accounting identity.
 */
export function translateAcpPromptUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const candidate = raw as AcpPromptUsageInput
  const input = nonNegativeSafeInt(candidate.inputTokens)
  const output = nonNegativeSafeInt(candidate.outputTokens)
  const total = nonNegativeSafeInt(candidate.totalTokens)
  if (input === undefined || output === undefined || total === undefined) return undefined

  const cachedRead = optionalSafeInt(candidate.cachedReadTokens)
  const cachedWrite = optionalSafeInt(candidate.cachedWriteTokens)
  const thought = optionalSafeInt(candidate.thoughtTokens)
  if (!cachedRead.ok || !cachedWrite.ok || !thought.ok) return undefined

  const read = cachedRead.value ?? 0
  const write = cachedWrite.value ?? 0
  const reasoning = thought.value ?? 0
  const cacheSum = read + write

  if (total === 0 && input === 0 && output === 0 && cacheSum === 0 && reasoning === 0) return undefined

  let uncachedInput: number
  let totalOutput: number

  if (input + cacheSum + output === total && (thought.value === undefined || reasoning <= output)) {
    // Standard ACP v1 disjoint prompt buckets where outputTokens already includes thoughtTokens (AGY & Codex).
    uncachedInput = input
    totalOutput = output
  } else if (reasoning > 0 && input + cacheSum + output + reasoning === total) {
    // Disjoint prompt buckets where thoughtTokens is reported separately from outputTokens.
    uncachedInput = input
    totalOutput = output + reasoning
  } else if (
    cacheSum > 0 &&
    input >= cacheSum &&
    input + output === total &&
    (thought.value === undefined || reasoning <= output)
  ) {
    // Aggregate prompt_tokens style where inputTokens includes cacheRead + cacheWrite.
    uncachedInput = input - cacheSum
    totalOutput = output
  } else if (cacheSum > 0 && reasoning > 0 && input >= cacheSum && input + output + reasoning === total) {
    uncachedInput = input - cacheSum
    totalOutput = output + reasoning
  } else {
    return undefined
  }

  return {
    inputTokens: uncachedInput,
    outputTokens: totalOutput,
    totalTokens: total,
    ...(cachedRead.value !== undefined ? { cacheReadTokens: read } : {}),
    ...(cachedWrite.value !== undefined ? { cacheWriteTokens: write } : {}),
    ...(thought.value !== undefined ? { reasoningTokens: reasoning } : {}),
  }
}

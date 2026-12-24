import { createHash } from 'node:crypto'
import { redactSecretText } from '../observability/redaction.ts'
export interface ExternalDelegationObservation {
  readonly profileKind: string
  readonly vendorDelegationKey: string
  readonly sourceToolCallId?: string
  readonly vendorChildId?: string
  readonly label: string
  readonly task: { readonly text: string; readonly source: 'structured-tool-input' | 'vendor-meta' | 'session-message' }
  readonly result: {
    readonly text: string
    readonly source: 'verbatim-child-final' | 'agent-summary' | 'tool-result'
    readonly completeness: 'final-output' | 'summary'
  }
  readonly status: 'completed' | 'failed' | 'cancelled'
  readonly model?: { readonly id: string; readonly source: 'agent-structured-live' }
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
    readonly totalTokens?: number
    readonly source: 'agent-structured-live'
  }
  readonly timing: {
    readonly observedStartedAt: number
    readonly observedCompletedAt: number
    readonly agentReportedDurationMs?: number
    readonly source: 'client-observed' | 'agent-structured-live' | 'mixed'
  }
  /** Only observations whose identity contract has passed its product gate may be projected. */
  readonly projectionEligible: boolean
}

export const EXTERNAL_CHILD_RESULT_PREVIEW_LIMIT = 4000

interface Child {
  started: number
  title?: string
  completed?: number
  reused?: boolean
}
interface Message {
  child: string
  direction: 'request' | 'reply'
  text: string
}

/** A prompt-local view of the ACP event reducer. Never interpret a role description
 * as a task or a transcript fragment as a completed delegation. */
export class ExternalDelegationNormalizer {
  private readonly children = new Map<string, Child>()
  private readonly messages = new Map<string, Message | undefined>()
  child(id: string, title: string | undefined, status: string | undefined, at: number) {
    const child: Child = this.children.get(id) ?? { started: at }
    if (title) child.title = title
    else delete child.title
    if (status === 'completed') child.completed = at
    else if (status !== undefined && (child.completed !== undefined || status === 'failed' || status === 'cancelled'))
      child.reused = true
    this.children.set(id, child)
  }
  message(key: string, first: boolean, message?: Message) {
    // Do not adopt a message that began on a previous prompt. Clearing an endpoint
    // or replacing the content also revokes the earlier candidate.
    if (!first && !this.messages.has(key)) return
    this.messages.set(key, message && this.children.has(message.child) ? message : undefined)
  }
  completed(parent: string, anchor: string): ExternalDelegationObservation[] {
    const out: ExternalDelegationObservation[] = []
    for (const [id, child] of this.children) {
      if (child.reused || child.completed === undefined) continue
      const pair = Array.from(this.messages).filter(([, item]) => item?.child === id)
      if (pair.length !== 2) continue
      const [request, reply] = pair
      if (request?.[1]?.direction !== 'request' || reply?.[1]?.direction !== 'reply') continue
      const task = request[1].text
      const result = reply[1].text
      if (!task.trim() || !result.trim()) continue
      const key = createHash('sha256')
        .update(JSON.stringify([parent, anchor, id, request[0], reply[0]]))
        .digest('hex')
      out.push({
        profileKind: 'acp',
        vendorDelegationKey: key,
        vendorChildId: id,
        label: redactSecretText((child.title || 'ACP subagent').replace(/[\p{Cc}\p{Cf}]/gu, ' ')).slice(0, 256),
        task: { text: task, source: 'session-message' },
        result: { text: result, source: 'agent-summary', completeness: 'summary' },
        status: 'completed',
        timing: { observedStartedAt: child.started, observedCompletedAt: child.completed, source: 'client-observed' },
        projectionEligible: true,
      })
    }
    return out
  }
}

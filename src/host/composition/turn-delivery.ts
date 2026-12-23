import type { AcpProfileRuntime } from './profile-runtime.ts'

/** Only callbacks for the initial admitted request can establish Host completion.
 * Steering replaces this object atomically. A proven non-dispatch restores it. */
export function turnEvidence(
  currentAnchor: string,
  offset: number,
  cancel: (() => boolean) | undefined,
  original: boolean,
) {
  return {
    currentAnchor,
    offset,
    cancel,
    original,
    teammateReportConfirmed: false,
    turnConclusionConfirmed: false,
    successfulToolResultConfirmed: false,
  }
}
type ContextKinds = ReadonlySet<'runtime-context' | 'skill-catalog'>

/** A prompt can settle before steering is acknowledged. Only both successes permit reuse.
 * Failed/ambiguous delivery retains the union of context kinds for subsequent invalidation. */
export class PromptInstructions {
  private pending = false
  private outcome: 'pending' | 'succeeded' | 'failed' = 'pending'
  constructor(
    private readonly runtime: AcpProfileRuntime,
    private readonly signal: AbortSignal,
    private readonly delivered: WeakMap<AcpProfileRuntime, string>,
    private readonly contexts: WeakMap<AcpProfileRuntime, ContextKinds>,
    public system: string | undefined,
    private kinds: ContextKinds | undefined,
  ) {}
  dispatch() {
    this.pending = true
    this.delivered.delete(this.runtime)
  }
  rollback() {
    this.pending = false
    this.publish()
  }
  acknowledge(system: string | undefined, kinds: ContextKinds | undefined) {
    this.system = system
    this.kinds = kinds
    this.pending = false
    this.publish()
  }
  settle(success: boolean) {
    if (this.outcome !== 'failed') this.outcome = success ? 'succeeded' : 'failed'
    this.publish()
  }
  private publish() {
    const { runtime, kinds, system } = this
    if (this.outcome === 'succeeded' && !this.pending && !this.signal.aborted && system !== undefined) {
      this.delivered.set(runtime, system)
      if (kinds !== undefined) this.contexts.set(runtime, kinds)
    } else {
      this.delivered.delete(runtime)
      if (kinds?.size) this.contexts.set(runtime, new Set([...(this.contexts.get(runtime) ?? []), ...kinds]))
    }
  }
}

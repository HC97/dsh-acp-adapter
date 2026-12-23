import { isDeepStrictEqual } from 'node:util'
import { LlmError, type GenerateOptions, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { ConfirmedNamedModelSwitch } from './named-model-compaction.ts'
import type { ProfileGeneration } from './profile-models.ts'
import type { AcpLocalSettlementSink } from './profile-binding-settlement.ts'
import { AcpLocalSettlementError, type LocalSettlementOwner } from './local-settlement.ts'
import type { ProfileRecovery } from './profile-recovery.ts'
import { StreamHandoff } from './stream-handoff.ts'

// DSH also routes background requests (titles, reports and reviews) to model providers.
// Reject them before reading a session and again before a queued call starts execution.
export function assertConversationRequest(options: GenerateOptions): void {
  const purpose: string | undefined = options.purpose
  if (purpose === undefined) return
  const message =
    purpose === 'auto-review'
      ? 'DSH Auto Review cannot use this ACP model. Select manual approval and review the action before retrying.'
      : purpose === 'session-title'
        ? 'DSH title generation requires a separate non-ACP provider and model. The configured provider receives user prompts and may charge for them.'
        : purpose === 'timeline-report'
          ? 'DSH cannot generate a timeline report with this ACP model. Open Timeline to inspect the task tree.'
          : 'This ACP Agent cannot run auxiliary DSH model requests.'
  throw LlmError.fromFailure({ message, code: 'ACP_AUXILIARY_CALL' })
}

export interface HandoffOwner {
  readonly sessionIdentity?: object | undefined
  stream: StreamHandoff
  generation: ProfileGeneration | undefined
  options: GenerateOptions
  toolDirectoryKey: unknown
  waitingForLaunchControls?: boolean
  off?: () => void
}

export class SteeringFailure extends Error {
  constructor(
    override readonly cause: unknown,
    readonly remoteRequestSent: boolean,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'SteeringFailure'
  }
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

export async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

export async function waitForBindingSettlement(
  settlements: LocalSettlementOwner,
  sink: AcpLocalSettlementSink,
  profileId: string,
  sessionId: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const existing = settlements.settlePending(sessionId, sink, profileId)
  try {
    await awaitWithSignal(existing, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof AcpLocalSettlementError)) throw error
    await settlements.wait(sessionId, signal)
  }
  signal.throwIfAborted()
}

/** A known remote result may retry local writes only. A provider error never owns a local wait cancellation. */
export function knownTerminalSettlement<T>({
  terminalSettlement,
  wait,
  signal,
  handoff,
}: {
  readonly terminalSettlement: { settle(): Promise<T>; committed(): T }
  readonly wait: (signal: AbortSignal) => Promise<void>
  readonly signal: AbortSignal
  readonly handoff: Pick<StreamHandoff, 'localSettlementAbortReason'>
}) {
  const waitForKnownTerminalSettlement = async (): Promise<void> => {
    try {
      await wait(signal)
      if (signal.aborted) throw abortReason(signal)
    } catch (error) {
      // Record only an error proven to come from this local waiter. A
      // remote prompt can independently reject with the same signal's
      // reason, and must still propagate as a provider failure.
      if (signal.aborted && error === abortReason(signal)) handoff.localSettlementAbortReason = error
      throw error
    }
  }
  const settleKnownRemoteTerminalAndWait = async (): Promise<T> => {
    const settling = terminalSettlement.settle()
    try {
      // Let the first short, foreground local batch finish even when the
      // remote prompt was cancelled. Only a retained background retry is
      // a cancellable wait; a successful known-terminal settle must land
      // before the aborted consumer returns.
      return await settling
    } catch (error) {
      if (!(error instanceof AcpLocalSettlementError)) throw error
      await waitForKnownTerminalSettlement()
      return terminalSettlement.committed()
    }
  }

  return { waitForKnownTerminalSettlement, settleKnownRemoteTerminalAndWait }
}

interface StreamHost {
  session(id: string): SessionLike | undefined
  settle(id: string, owner: object | undefined, signal: AbortSignal | undefined): Promise<void>
  execute(
    options: GenerateOptions,
    generation: ProfileGeneration | undefined,
    handoff: StreamHandoff,
    offset: number,
    confirmedSwitch?: ConfirmedNamedModelSwitch,
  ): AsyncIterable<StreamChunk>
  mcpKey: ((sessionId: string, schemas?: readonly ToolSchema[]) => unknown) | undefined
  log: ((message: string) => void) | undefined
}

/** One active stream per session. Drain or resume its exact owner before admitting another segment. */
export class ProfileStreamDispatch {
  constructor(
    private readonly handoffs: Map<string, HandoffOwner>,
    private readonly recovery: ProfileRecovery,
    private readonly host: StreamHost,
  ) {}

  async *stream(
    options: GenerateOptions,
    generation: ProfileGeneration | undefined,
    confirmedSwitch?: ConfirmedNamedModelSwitch,
  ): AsyncGenerator<StreamChunk> {
    assertConversationRequest(options)
    const key = String(options.sessionId ?? '')
    const session = key.length > 0 ? this.host.session(key) : undefined
    const sessionIdentity = session?.identity
    const replaced = () =>
      LlmError.fromFailure({ code: 'ACP_SESSION_UNAVAILABLE', message: 'The DSH session changed during this request.' })
    const assertOwner = () => {
      if (sessionIdentity !== undefined && this.host.session(key)?.identity !== sessionIdentity) throw replaced()
    }
    if (key.length > 0) {
      const sessionOwner = session === undefined ? undefined : (session.identity ?? session)
      await this.host.settle(key, sessionOwner, options.signal)
    }
    assertOwner()
    this.recovery.assertDispatchable(key)
    const carry: StreamChunk[] = []
    let owner = this.handoffs.get(key)
    const retire = async (candidate: HandoffOwner, collectRemainder = false): Promise<void> => {
      try {
        await candidate.stream.drain()
        if (collectRemainder) carry.push(...candidate.stream.takeRemainder())
      } finally {
        this.detach(key, candidate)
      }
    }
    if (owner && owner.sessionIdentity !== sessionIdentity) {
      // A new DSH object with the same id never owns the previous stream or its buffered remainder.
      if (owner.stream.suspended || owner.stream.closing) {
        try {
          await owner.stream.drainAfterAbandon()
        } finally {
          this.detach(key, owner)
        }
      }
      throw replaced()
    }
    if (owner?.stream.closing) {
      await retire(owner)
      owner = undefined
    }
    if (owner !== undefined) {
      if (!owner.stream.suspended)
        throw LlmError.fromFailure({ message: 'ACP stream is already active', code: 'ACP_PROMPT_ALREADY_ACTIVE' })
      const sameToolDirectory =
        isDeepStrictEqual(owner.options.tools, options.tools) &&
        owner.toolDirectoryKey === this.host.mcpKey?.(key, options.tools)
      const compatible =
        owner.generation === generation &&
        owner.options.provider === options.provider &&
        owner.options.model === options.model &&
        owner.options.reasoningEffort === options.reasoningEffort &&
        sameToolDirectory &&
        owner.options.signal?.aborted !== true &&
        options.signal?.aborted !== true &&
        options.purpose === undefined
      let resumed = false
      try {
        resumed = compatible && (await owner.stream.resume?.(options)) === true
      } catch (error) {
        const localFailure = error instanceof SteeringFailure && !error.remoteRequestSent
        if (localFailure && error.cause instanceof LlmError && error.cause.code === 'ACP_SESSION_CWD_UNAVAILABLE') {
          throw error.cause
        }
        if (!localFailure) {
          await this.recovery.unconfirmedSteering(key, options.provider)
          await retire(owner).catch(() => undefined)
        }
        throw LlmError.fromFailure(
          { message: error instanceof Error ? error.message : String(error), code: 'ACP_STEERING_FAILED' },
          {
            cause: error,
          },
        )
      }
      if (!resumed) {
        await retire(owner, true)
        owner = undefined
      }
    }
    assertOwner()
    if (owner === undefined) {
      const stream = new StreamHandoff()
      // Capture admission identity now: resolving both keys after a reload
      // would compare the new registrations to themselves and permit stale steering.
      owner = {
        sessionIdentity,
        stream,
        generation,
        options,
        waitingForLaunchControls: true,
        toolDirectoryKey: this.host.mcpKey?.(key, options.tools),
      }
      const indices = new Map<number, number>()
      for (const chunk of carry) {
        assertOwner()
        if (chunk.type === 'finish') {
          // Cancellation is expected when replacing an idle/changed route.
          // Provider failures and limits must never become a successful retry.
          if (chunk.reason.kind === 'stop' || chunk.reason.kind === 'aborted') continue
          yield chunk
          return
        }
        if ('index' in chunk) {
          if (!indices.has(chunk.index)) indices.set(chunk.index, indices.size)
          yield { ...chunk, index: indices.get(chunk.index)! }
        } else yield chunk
      }
      assertOwner()
      stream.attach(this.host.execute(options, generation, stream, indices.size, confirmedSwitch))
      this.handoffs.set(key, owner)
      const captured = owner
      const cleanup = async (abandonSettlementWait = false): Promise<void> => {
        if (this.handoffs.get(key) !== captured || !stream.suspended) return
        try {
          if (abandonSettlementWait) await stream.drainAfterAbandon()
          else await stream.drain()
        } finally {
          this.detach(key, captured)
        }
      }
      const view = this.host.session(key)
      const offEnd = view?.watchTurnEnd?.(() => {
        void cleanup(true).catch(() => {
          try {
            this.host.log?.('ACP suspended stream cleanup failed')
          } catch {
            /* cleanup diagnostics are best effort */
          }
        })
      })
      const offRoute = view?.watchRouteChange?.(options.provider, () => cleanup(true))
      owner.off = () => {
        try {
          offEnd?.()
        } finally {
          offRoute?.()
        }
      }
    }
    const segment = owner.stream.segment()[Symbol.asyncIterator]()
    try {
      for (;;) {
        const next = await segment.next()
        if (next.done) break
        assertOwner()
        yield next.value
        if (next.value.type === 'finish') await owner.stream.acknowledgeTerminalFinish()
      }
    } finally {
      try {
        await segment.return?.(undefined)
      } finally {
        if (!owner.stream.suspended) this.detach(key, owner)
      }
    }
  }

  detach(key: string, owner: HandoffOwner): void {
    try {
      owner.off?.()
    } catch {
      try {
        this.host.log?.('ACP stream listener cleanup failed')
      } catch {
        /* listener cleanup diagnostics must not block owner retirement */
      }
    } finally {
      if (this.handoffs.get(key) === owner) this.handoffs.delete(key)
    }
  }
}

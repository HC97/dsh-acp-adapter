import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import { redactSecretText } from '../../contract/redaction.ts'
import { AcpHostSettlementError } from '../../runtime/session/mcp-lease.ts'
import type { bridgeDefinitions } from './bridge-catalog.ts'

type FeedbackMessage = { readonly id?: unknown; readonly source?: unknown; readonly content?: unknown }
type FeedbackAgent = NonNullable<ReturnType<typeof bridgeDefinitions>>['agent']
type FeedbackBoundary = {
  readonly eventCount?: SessionLogOffset
  readonly existingAccepted: boolean
}
export type FeedbackContinuity = {
  readonly sessionId: string
  readonly eventCount: SessionLogOffset
  readonly headerDigest: string
  readonly prefixDigest: string
  readonly lastUserMessage: { readonly id: string; readonly seq: number }
}
type FeedbackAcceptance = 'accepted' | 'missing' | 'unknown'

export interface FeedbackScope {
  readonly calls: ReadonlySet<unknown>
  readonly batchFailed: boolean
  readonly remoteOutcomeKnown: boolean
  readonly externallyAborted: boolean
  accepting: boolean
}

export function toolErrorInfoCode(error: unknown): unknown {
  try {
    if (typeof error !== 'object' || error === null || !('info' in error)) return undefined
    const info = (error as { readonly info?: unknown }).info
    return typeof info === 'object' && info !== null && 'code' in info
      ? (info as { readonly code?: unknown }).code
      : undefined
  } catch {
    return undefined
  }
}

function feedbackMessageKey(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('id' in value)) return undefined
  const message = value as FeedbackMessage
  if (typeof message.id !== 'string' || message.id.length === 0) return undefined
  try {
    const stable = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map(stable)
      if (item === null || typeof item !== 'object') return item
      return Object.fromEntries(
        Object.entries(item)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, stable(entry)]),
      )
    }
    return JSON.stringify(stable({ id: message.id, source: message.source, content: message.content }))
  } catch {
    return undefined
  }
}

function canonicalJson(value: unknown): string | undefined {
  const ancestors = new WeakSet<object>()
  const normalize = (item: unknown): unknown => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item
    if (typeof item === 'number' && Number.isFinite(item)) return item
    if (typeof item !== 'object') throw new TypeError('non-JSON value')
    if (ancestors.has(item)) throw new TypeError('cyclic value')
    ancestors.add(item)
    try {
      if (Array.isArray(item)) {
        const output: unknown[] = []
        for (let index = 0; index < item.length; index++) {
          if (!Object.hasOwn(item, index)) throw new TypeError('sparse array')
          output.push(normalize(item[index]))
        }
        return output
      }
      const prototype = Reflect.getPrototypeOf(item)
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError('non-plain object')
      const output = Object.create(null) as Record<string, unknown>
      for (const key of Object.keys(item).sort()) output[key] = normalize((item as Record<string, unknown>)[key])
      return output
    } finally {
      ancestors.delete(item)
    }
  }
  try {
    const json = JSON.stringify(normalize(value))
    return typeof json === 'string' ? json : undefined
  } catch {
    return undefined
  }
}

function digest(value: unknown): string | undefined {
  const json = canonicalJson(value)
  return json === undefined ? undefined : createHash('sha256').update(json, 'utf8').digest('hex')
}

/** readEvents fixes its end when the read starts. A gap can never prove non-delivery. */
async function feedbackRange(
  session: Session,
  from: SessionLogOffset | undefined,
  end: SessionLogOffset,
): Promise<readonly SessionEvent[] | undefined> {
  if (from === undefined || !Number.isSafeInteger(end) || end < from) return undefined
  try {
    const events = await session.readEvents(from, end)
    if (!Array.isArray(events) || events.length !== end - from) return undefined
    for (let i = 0; i < events.length; i++) {
      if (events[i]?.seq !== from + i) return undefined
    }
    return events
  } catch {
    return undefined
  }
}

/** Capture immutable continuity evidence only when an inject failure needs retention. */
async function feedbackContinuityOf(
  session: Session,
  eventCount: SessionLogOffset | undefined,
): Promise<FeedbackContinuity | undefined> {
  if (eventCount === undefined) return undefined
  try {
    if (
      typeof session.id !== 'string' ||
      session.id.length === 0 ||
      session.header?.id !== session.id ||
      !Number.isSafeInteger(session.seq) ||
      session.seq < eventCount
    )
      return undefined
    const headerDigest = digest(session.header)
    if (headerDigest === undefined) return undefined
    const prefix = await feedbackRange(session, SessionLogOffset(0), eventCount)
    if (!prefix) return undefined
    let lastUserMessage: FeedbackContinuity['lastUserMessage'] | undefined
    for (const event of prefix) {
      if (event.type !== 'user/message') continue
      const id = event.data.id
      if (typeof id !== 'string' || id.length === 0) return undefined
      lastUserMessage = { id, seq: event.seq }
    }
    if (lastUserMessage === undefined) return undefined
    const prefixDigest = digest(prefix)
    if (prefixDigest === undefined) return undefined
    return {
      sessionId: session.id,
      eventCount,
      headerDigest,
      prefixDigest,
      lastUserMessage,
    }
  } catch {
    return undefined
  }
}

async function matchesFeedbackContinuity(session: Session, expected: FeedbackContinuity | undefined): Promise<boolean> {
  if (expected === undefined) return false
  const actual = await feedbackContinuityOf(session, expected.eventCount)
  return (
    actual !== undefined &&
    actual.sessionId === expected.sessionId &&
    actual.eventCount === expected.eventCount &&
    actual.headerDigest === expected.headerDigest &&
    actual.prefixDigest === expected.prefixDigest &&
    actual.lastUserMessage.id === expected.lastUserMessage.id &&
    actual.lastUserMessage.seq === expected.lastUserMessage.seq
  )
}

function eventContainsFeedback(event: unknown, key: string): boolean {
  if (typeof event !== 'object' || event === null || !('type' in event) || !('data' in event)) return false
  const entry = event as { readonly type?: unknown; readonly data?: unknown }
  if (entry.type === 'user/message') return feedbackMessageKey(entry.data) === key
  if (entry.type !== 'agent/inbox/spliced' || typeof entry.data !== 'object' || entry.data === null) return false
  const inserted = (entry.data as { readonly inserted?: unknown }).inserted
  return Array.isArray(inserted) && inserted.some((message) => feedbackMessageKey(message) === key)
}

function inboxContainsFeedback(agent: FeedbackAgent, key: string): boolean | undefined {
  try {
    return [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some((message) => feedbackMessageKey(message) === key)
  } catch {
    return undefined
  }
}

function feedbackBoundary(agent: FeedbackAgent, context: unknown): FeedbackBoundary {
  const key = feedbackMessageKey(context)
  if (key !== undefined && inboxContainsFeedback(agent, key) === true) return { existingAccepted: true }
  try {
    const eventCount = agent.session.seq
    if (typeof eventCount === 'number' && Number.isSafeInteger(eventCount) && eventCount >= 0)
      return { eventCount, existingAccepted: false }
  } catch {
    /* An unavailable sequence boundary makes missing acceptance unprovable. */
  }
  return { existingAccepted: false }
}

/** Decide synchronously at the point of delivery, after checking ownership again. */
function observeFeedbackAcceptance(
  agent: FeedbackAgent,
  key: string,
  end: SessionLogOffset,
  delta: readonly SessionEvent[] | undefined,
): FeedbackAcceptance {
  const queued = inboxContainsFeedback(agent, key)
  if (queued || delta?.some((event) => eventContainsFeedback(event, key))) return 'accepted'
  if (queued === undefined || !delta || agent.session.seq !== end) return 'unknown'
  return 'missing'
}

const TOOL_FAILURE_DETAIL_MAX = 1_000

/** Report a batch failure by its cause; the wrapper message alone cannot be diagnosed. */
export function toolFailureText(error: unknown): string {
  if (!(error instanceof Error)) return 'ACP_TEAM_TOOL_FAILED'
  const safe = (value: string) =>
    redactSecretText(value)
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .slice(0, TOOL_FAILURE_DETAIL_MAX)
  if (!(error instanceof ToolBatchExecutionError)) return safe(error.message)
  const cause = error.cause
  const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  return safe(detail.length === 0 ? error.message : `${error.message}: ${detail}`)
}

/** Coordinate host feedback injection, continuity-verified retries, and flush settlement for one bridge lease. */
export function createBridgeFeedbackCoordinator<TScope extends FeedbackScope>(options: {
  readonly ctx: Context
  readonly sessionId: string
  readonly agent: FeedbackAgent
  readonly agents: NonNullable<ReturnType<Context['get']>> & { get(id: never): FeedbackAgent | undefined }
  readonly getCurrentPrompt: () => TScope | undefined
  readonly drainingPrompts: Set<TScope>
}) {
  const { ctx, sessionId, agent, agents, getCurrentPrompt, drainingPrompts } = options
  type PendingFeedback = {
    readonly context: unknown
    readonly scope: TScope
    readonly key: string
    /** Original complete-log boundary, reused for retries without rescanning history. */
    readonly boundary: FeedbackBoundary
    /** The first Session object remains the only permissible source of a continuity baseline. */
    readonly baselineSession: Session
    recovery: Promise<void> | undefined
    continuity: FeedbackContinuity | undefined
  }
  const pendingFeedback = new Map<string, PendingFeedback>()
  let feedbackIdentity = 0
  const serviceContext = ctx[Context.root] ?? ctx
  // A Host without a Session store may rely on the Agent registry alone.
  // Withdrawing an existing store must not silently weaken that check.
  const requireSessionOwner = serviceContext.get('sessions', false) !== undefined
  const currentFeedbackAgent = () => {
    const registry = serviceContext.get('agents', false) ?? (ctx[Context.root] === undefined ? agents : undefined)
    const target = registry?.get(sessionId as never)
    const sessions = serviceContext.get('sessions', false)
    if (target?.id !== sessionId) return
    if (sessions ? sessions.get(sessionId as never) !== target.session : requireSessionOwner) return
    return target
  }
  const updateFeedbackScope = (scope: TScope) => {
    const unsettled = [...pendingFeedback.values()].some((entry) => entry.scope === scope)
    if (
      !unsettled &&
      !scope.batchFailed &&
      getCurrentPrompt() === scope &&
      !scope.remoteOutcomeKnown &&
      !scope.externallyAborted
    )
      scope.accepting = true
    if (scope.calls.size === 0 && !unsettled && !scope.batchFailed) drainingPrompts.delete(scope)
  }

  // Initial recovery and later flushes share the same proof and a single retry.
  // A different owner may receive retained feedback only on an explicit flush.
  const recoverFeedback = async (pending: PendingFeedback, initial: boolean) => {
    const { key, context, boundary, baselineSession } = pending
    try {
      const target = currentFeedbackAgent()
      if (!target || feedbackMessageKey(context) !== key) return
      const session = target.session
      if (initial && (target !== agent || session !== baselineSession)) return
      const current = () =>
        pendingFeedback.get(key) === pending && currentFeedbackAgent() === target && target.session === session
      if (session !== baselineSession) {
        pending.continuity ??= await feedbackContinuityOf(baselineSession, boundary.eventCount)
        if (!(await matchesFeedbackContinuity(session, pending.continuity)) || !current()) return
      }
      for (let attempt = 0; attempt <= 1; attempt++) {
        if (inboxContainsFeedback(target, key)) {
          pendingFeedback.delete(key)
          return
        }
        const end = session.seq
        const delta = await feedbackRange(session, boundary.eventCount, end)
        if (!current()) return
        const acceptance = observeFeedbackAcceptance(target, key, end, delta)
        if (acceptance === 'accepted') {
          pendingFeedback.delete(key)
          return
        }
        if (acceptance !== 'missing' || attempt !== 0) return
        try {
          target.inject(context as never)
          if (current()) pendingFeedback.delete(key)
          return
        } catch {
          // An observer may have thrown after commit. Look again without reinjecting.
          if (!current()) return
        }
      }
    } catch {
      // Registry withdrawal or unreadable Session state leaves delivery unconfirmed.
    } finally {
      if (initial && pendingFeedback.get(key) === pending)
        pending.continuity = await feedbackContinuityOf(baselineSession, boundary.eventCount)
    }
  }

  const retryFeedback = (pending: PendingFeedback, initial = false) => {
    // Publish the promise before a provider can synchronously re-enter flush.
    pending.recovery ??= Promise.resolve()
      .then(() => recoverFeedback(pending, initial))
      .finally(() => {
        pending.recovery = undefined
        updateFeedbackScope(pending.scope)
      })
    return pending.recovery
  }

  const injectFeedback = async (contexts: readonly unknown[], scope: TScope) => {
    const baselineSession = agent.session
    let retained: PendingFeedback | undefined
    for (const context of contexts) {
      const boundary = feedbackBoundary(agent, context)
      if (boundary.existingAccepted) continue
      const key = feedbackMessageKey(context) ?? `local-feedback-${++feedbackIdentity}`
      // A missing acknowledgement blocks the rest of this batch. Reuse its
      // original log cut and let flush process the retained messages in order.
      if (retained) {
        if (!pendingFeedback.has(key)) pendingFeedback.set(key, { ...retained, key, context, recovery: undefined })
        continue
      }
      const previous = pendingFeedback.get(key)
      if (previous) {
        await previous.recovery
        retained = pendingFeedback.get(key)
        continue
      }
      try {
        // Recovery for a previous context may have yielded to a replacement Agent.
        if (currentFeedbackAgent() === agent && agent.session === baselineSession) {
          agent.inject(context as never)
          continue
        }
      } catch {
        // The observer may have failed before or after the native append.
      }
      const pending: PendingFeedback = {
        key,
        context,
        scope,
        boundary,
        baselineSession,
        continuity: undefined,
        recovery: undefined,
      }
      pendingFeedback.set(key, pending)
      scope.accepting = false
      await retryFeedback(pending, true)
      retained = pendingFeedback.get(key)
    }
    // Pending feedback gates the whole prompt, but only this call's own
    // receipt can turn its already-executed tool result into an error.
    return retained === undefined
  }

  const flushHostFeedback = async () => {
    for (const [key, pending] of [...pendingFeedback]) {
      if (pendingFeedback.get(key) !== pending) continue
      await retryFeedback(pending)
      if (pendingFeedback.has(key))
        throw new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
          remoteOutcomeKnown: pending.scope.remoteOutcomeKnown,
        })
    }
  }

  const hasPendingFeedback = () => pendingFeedback.size > 0
  const hasScopePendingFeedback = (scope: TScope) =>
    [...pendingFeedback.values()].some((entry) => entry.scope === scope)

  return {
    injectFeedback,
    flushHostFeedback,
    hasPendingFeedback,
    hasScopePendingFeedback,
  }
}

import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'

export interface SessionCommandRecord {
  readonly settled: boolean
  readonly directory: AcpNativeCommandDirectory | undefined
}

function keyOf(sessionId: string, provider: string): string {
  return `${sessionId}\0${provider}`
}

function sameDirectory(
  left: AcpNativeCommandDirectory | undefined,
  right: AcpNativeCommandDirectory | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  if (left.connectionId !== right.connectionId || left.commands.length !== right.commands.length) return false
  return left.commands.every((cmd, idx) => {
    const other = right.commands[idx]
    return (
      other !== undefined &&
      cmd.name === other.name &&
      cmd.kind === other.kind &&
      cmd.origin === other.origin &&
      cmd.description === other.description &&
      cmd.inputHint === other.inputHint
    )
  })
}

/**
 * Shared client cache of per-(sessionId, provider) ACP native slash commands.
 * Populated live by `AcpAgentControl`'s `agentSessionStream` and on-demand by
 * the `+` / `/` input-trigger source so menu opens incur zero extra streams.
 */
export class AcpSessionCommandStore {
  private readonly entries = new Map<string, AcpNativeCommandDirectory | undefined>()
  private readonly pending = new Map<
    string,
    { abort: AbortController; result: Promise<AcpNativeCommandDirectory | undefined> }
  >()
  private readonly listeners = new Set<(sessionId: string) => void>()

  private readonly owners = new Map<string, object>()
  constructor(private readonly scopeOf?: (id: string) => { effect(setup: () => () => void): unknown } | undefined) {}

  private own(sessionId: string) {
    const scope = this.scopeOf?.(sessionId)
    if (!scope) return this.scopeOf === undefined ? this : undefined
    if (this.owners.get(sessionId) !== scope) {
      this.owners.set(sessionId, scope)
      this.clearSession(sessionId)
      scope.effect(() => () => {
        if (this.owners.get(sessionId) !== scope) return
        this.owners.delete(sessionId)
        this.clearSession(sessionId)
      })
    }
    return scope
  }

  publisher(sessionId: string, provider: string) {
    const owner = this.own(sessionId)
    return (directory: AcpNativeCommandDirectory | undefined) => {
      if (owner && owner === this.own(sessionId)) this.publish(sessionId, provider, directory)
    }
  }

  get(sessionId: string, provider: string): SessionCommandRecord {
    const key = keyOf(sessionId, provider)
    if (!this.own(sessionId) || !this.entries.has(key)) return { settled: false, directory: undefined }
    return { settled: true, directory: this.entries.get(key) }
  }

  /** A live publication (including an empty directory) or invalidation supersedes any older read. */
  async load(
    sessionId: string,
    provider: string,
    read: (signal: AbortSignal) => Promise<AcpNativeCommandDirectory | undefined>,
    caller?: AbortSignal,
  ) {
    const owner = this.own(sessionId)
    if (!owner) return undefined
    const key = keyOf(sessionId, provider)
    const current = () => this.entries.get(key)
    if (current() || caller?.aborted) return current()
    let job = this.pending.get(key)
    if (!job) {
      const abort = new AbortController()
      const result = Promise.resolve().then(async () => {
        if (abort.signal.aborted) return current()
        try {
          const directory = await read(abort.signal)
          if (!abort.signal.aborted && owner === this.own(sessionId)) this.publish(sessionId, provider, directory)
        } catch {
          // A failed read never replaces a live directory.
        } finally {
          if (this.pending.get(key)?.abort === abort) this.pending.delete(key)
        }
        return current()
      })
      job = { abort, result }
      this.pending.set(key, job)
    }
    if (!caller) return job.result
    const cancelled = Promise.withResolvers<AcpNativeCommandDirectory | undefined>()
    const onAbort = () => cancelled.resolve(current())
    caller.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([job.result, cancelled.promise])
    } finally {
      caller.removeEventListener('abort', onAbort)
    }
  }

  private invalidate(key: string) {
    const job = this.pending.get(key)
    this.pending.delete(key)
    job?.abort.abort()
  }

  publish(sessionId: string, provider: string, directory: AcpNativeCommandDirectory | undefined): void {
    const key = keyOf(sessionId, provider)
    this.invalidate(key)
    const had = this.entries.has(key)
    const previous = this.entries.get(key)
    if (had && sameDirectory(previous, directory)) return
    this.entries.set(key, directory)
    this.notify(sessionId)
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.invalidate(key)
    let removed = false
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
        removed = true
      }
    }
    if (removed) this.notify(sessionId)
  }

  clearAll(): void {
    for (const key of this.pending.keys()) this.invalidate(key)
    if (this.entries.size === 0) return
    const sessionIds = new Set<string>()
    for (const key of this.entries.keys()) {
      const sep = key.indexOf('\0')
      if (sep > 0) sessionIds.add(key.slice(0, sep))
    }
    this.entries.clear()
    for (const sessionId of sessionIds) this.notify(sessionId)
  }

  subscribe(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(sessionId: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(sessionId)
      } catch {
        /* isolate subscriber failures */
      }
    }
  }
}

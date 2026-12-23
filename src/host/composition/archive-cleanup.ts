/**
 * Archive-linked external session and sidecar cleanup
 * (including retroactive sweep of previously archived sessions when `cleanOnArchive` is enabled).
 */
/// <reference types="node" />

import { realpathSync } from 'node:fs'
import type { Readable } from 'node:stream'

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { isDirectAntigravityLaunch } from '../../contract/agent-config.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import { buildAcpSpawnPlan } from '../../domain/policy/sandbox.ts'
import { acpRouteId, type AcpAgentConfig } from '../../domain/session/agent-config.ts'
import {
  acpLaunchEnvironment,
  acpLaunchFingerprint,
  acpLaunchFingerprintsCompatible,
} from '../../domain/session/launch-fingerprint.ts'
import type { AcpPurgeSessionResult, AcpSidecar, AcpBindingRecord } from '../../persistence/sidecar.ts'
import { AcpClientConnection } from '../../protocol/v1/connection.ts'
import { stopSubprocess } from '../../runtime/process/cleanup.ts'
import type { SubprocessSeam, SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import { windowsAgentCommand } from '../../runtime/process/windows-npm-launch.ts'
import { handoffWorkspaces } from '../handoff/destination.ts'

interface ArchiveEventPayload {
  readonly sessionId: SessionId
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'workspace/session-archived'(request: ArchiveEventPayload): Promise<void> | void
    'workspace/session-unarchiving'(request: ArchiveEventPayload): Promise<void> | void
  }
}

const ARCHIVE_CLEANUP_TIMEOUT_MS = 10_000
const SAFE_EXTERNAL_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// A missing configuration file, directory or different conversation is not a deletion receipt.
function alreadyAbsent(message: string, id: string): boolean {
  const match = /^(?:error: )?(?:session|conversation) "([A-Za-z0-9._-]+)" (?:not found|does not exist)$/i.exec(
    message.trim(),
  )
  return match?.[1] === id
}

/** Reject empty strings, path separators, whitespace, and leading `-` flags before passing a session id to a CLI. */
export function isSafeExternalSessionId(value: string): boolean {
  return SAFE_EXTERNAL_SESSION_ID_RE.test(value)
}

function collectBoundedText(stream: Readable | undefined, maxBytes = 8192): Promise<string> {
  if (!stream) return Promise.resolve('')
  return new Promise<string>((resolve) => {
    let bytes = 0
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer | string) => {
      if (bytes >= maxBytes) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      const slice = buf.subarray(0, Math.max(0, maxBytes - bytes))
      chunks.push(slice)
      bytes += slice.byteLength
    })
    stream.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')))
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    stream.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

async function runAntigravityConversationClean(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  acpSessionId: string,
  signal: AbortSignal,
  cwd: string,
  claim: () => boolean,
): Promise<boolean> {
  if (!isSafeExternalSessionId(acpSessionId) || seam.localExecution !== true) return false
  const env = await acpLaunchEnvironment({ config: profile })
  const prefix = await windowsAgentCommand(profile.command, env, seam, signal)
  if (!claim()) return false
  const handle = seam.spawn({
    argv: [...prefix, 'conversations', 'clean', '--yes', acpSessionId],
    env,
    cwd,
    graceMs: 300,
    signal,
  })
  const done = handle.done.catch(() => null)
  const aborted = Promise.withResolvers<null>()
  const onAbort = (): void => {
    aborted.resolve(null)
    handle.stdout?.destroy()
    handle.stderr?.destroy()
  }
  try {
    handle.stdin?.on('error', () => {})
    handle.stdout?.on('error', () => {}).resume()
    const stderrPromise = collectBoundedText(handle.stderr)
    signal.addEventListener('abort', onAbort, { once: true })
    signal.throwIfAborted()
    handle.stdin?.end()
    const outcome = await Promise.race([done, aborted.promise])
    if (outcome === null || outcome.signal) return false
    if (outcome.exitCode === 0) return true
    const stderrText = await stderrPromise
    return alreadyAbsent(stderrText, acpSessionId)
  } finally {
    signal.removeEventListener('abort', onAbort)
    await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1200 })
  }
}

async function openColdAcpConnection(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  cwd: string,
  signal: AbortSignal,
): Promise<AcpClientConnection> {
  const env = await acpLaunchEnvironment({ config: profile })
  const prefix = await windowsAgentCommand(profile.command, env, seam, signal)
  const argv = [...prefix, ...profile.args]
  const spawnPlan = buildAcpSpawnPlan({
    mode: 'danger-full-access',
    argv,
    env,
  })
  signal.throwIfAborted()
  const connection = new AcpClientConnection({
    argv,
    cwd,
    env: {},
    spawnPlan,
    subprocess: seam,
  })
  try {
    await connection.initialize({ signal, timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS })
    return connection
  } catch (error) {
    await connection.close().catch(() => undefined)
    throw error
  }
}

// A sweep awaits each deletion before starting the next. Retain only its most
// recent idle connection, and close it before entering a different directory.
class ColdAcpDeletePool {
  private idle?: { key: string; connection: AcpClientConnection }
  async connect(seam: SubprocessSeam, profile: AcpAgentConfig, target: AcpBindingRecord, signal: AbortSignal) {
    const key = JSON.stringify([target.profileId, target.launchFingerprint, target.canonicalCwd])
    const previous = this.idle
    if (previous?.key === key && !previous.connection.isClosed && previous.connection.isTransportAvailable)
      return previous.connection
    if (previous) await this.close()
    signal.throwIfAborted()
    const connection = await openColdAcpConnection(seam, profile, target.canonicalCwd, signal)
    this.idle = { key, connection }
    return connection
  }
  async close() {
    const previous = this.idle
    delete this.idle
    if (previous) await previous.connection.close().catch(() => undefined)
  }
}

type DeleteResult = 'deleted' | 'not-advertised' | 'unavailable' | 'blocked'
export interface ArchiveCleanupAdapterLike {
  allowsColdArchive(
    session: { readonly id: string; readonly identity?: object },
    binding: AcpBindingRecord,
    signal: AbortSignal,
  ): boolean
  archiveAndDeleteSession(
    session: { readonly id: string; readonly identity?: object },
    binding: AcpBindingRecord,
    signal: AbortSignal,
    claim: () => boolean,
  ): Promise<DeleteResult>
}
export interface ArchiveSessionCleanupDeps {
  readonly sidecar: Pick<
    AcpSidecar,
    | 'readLatestBinding'
    | 'archiveDeletionStatus'
    | 'claimArchiveDeletion'
    | 'confirmArchiveDeletion'
    | 'purgeSession'
    | 'listStoredSessionIds'
    | 'vacuum'
  >
  readonly isEnabled: () => boolean
  readonly getProfile: (id: string) => AcpAgentConfig | undefined
  readonly getAdapter: (id: string) => ArchiveCleanupAdapterLike | undefined
  readonly getSession?: (id: string) => Session | undefined
  readonly readArchivedSessionIds: () => readonly SessionId[] | undefined
  readonly ownsProvider: (provider: string) => boolean
  readonly subprocess: SubprocessSeamResolution
  readonly log?: { warn(message: string, fields?: AcpLogFields): void }
  readonly report?: (sessionId: SessionId, result: 'pending' | 'failed' | 'deleted') => void
}

export interface ArchiveSessionCleanupHandle {
  stop(): Promise<void>
  requestSweep(): void
  cancel(): void
}

/** Only a verified binding can authorize a deletion. The DSH archive list is stale during unarchive writes. */
export function installArchiveSessionCleanup(
  ctx: Context,
  deps: ArchiveSessionCleanupDeps,
): ArchiveSessionCleanupHandle {
  const attempts = new Map<SessionId, { controller: AbortController; done: Promise<void> }>()
  const withdrawing = new Set<SessionId>()
  let closed = false
  let sweep: Promise<void> | undefined
  let requested = false
  const eligible = (id: SessionId) =>
    !closed && deps.isEnabled() && !withdrawing.has(id) && deps.readArchivedSessionIds()?.includes(id) === true
  const warn = (id: SessionId, reason: string) => {
    deps.report?.(id, 'failed')
    deps.log?.warn('dsh-acp: archive cleanup retained records (' + reason + ')', {
      dshSessionId: id,
      operation: 'archive-session-cleanup',
      result: 'warning',
    })
  }
  const run = async (
    id: SessionId,
    signal: AbortSignal,
    pool: ColdAcpDeletePool,
    batch: boolean,
  ): Promise<AcpPurgeSessionResult | undefined> => {
    const lookup = await deps.sidecar.readLatestBinding(id)
    if (!lookup || signal.aborted) return
    if (lookup.status !== 'ok') {
      warn(id, 'invalid binding')
      return
    }
    const target = lookup.binding
    const { profileId, provider, agentSessionId: external, canonicalCwd: cwd } = target
    const profile = deps.getProfile(profileId)
    const seam = deps.subprocess.ok ? deps.subprocess.seam : undefined
    // transferLocation deliberately excludes archived sessions. The registry
    // keeps their project membership until the host forgets the session.
    const sameWorkspace = () => {
      if (target.workspaceId === undefined) return true
      const rows = handoffWorkspaces(ctx)
        ?.list()
        .filter((row) => row.sessionIds.includes(id))
      return !!rows && rows.length <= 1 && (rows[0]?.id ?? null) === target.workspaceId
    }
    const current = () => {
      const active = deps.getProfile(profileId)
      return (
        !signal.aborted &&
        eligible(id) &&
        sameWorkspace() &&
        !!active &&
        deps.ownsProvider(provider) &&
        acpLaunchFingerprintsCompatible(
          target.launchFingerprint,
          acpLaunchFingerprint({ profileId, config: active, localExecution: true }),
        ) &&
        realpathSync.native(cwd) === cwd
      )
    }
    const adapter = deps.getAdapter(profileId)
    const session = deps.getSession?.(id)
    const owner = { id, ...(session ? { identity: session } : {}) }
    const coldAllowed = () =>
      deps.getSession?.(id) === session &&
      deps.getAdapter(profileId) === adapter &&
      (adapter ? adapter.allowsColdArchive(owner, target, signal) : !session)
    const receipt = deps.sidecar.archiveDeletionStatus(id, target)
    if (receipt === 'pending') {
      warn(id, 'unresolved deletion')
      return
    }
    if (receipt === 'confirmed') {
      if (!eligible(id) || signal.aborted || !sameWorkspace() || !coldAllowed()) {
        warn(id, 'archive changed')
        return
      }
      const result = await deps.sidecar.purgeSession(id, target, batch ? { vacuum: false } : undefined)
      if (!result.deletedRows) warn(id, 'binding changed')
      else deps.report?.(id, 'deleted')
      return result
    }
    if (
      !profile ||
      seam?.localExecution !== true ||
      target.executionHost !== 'local' ||
      provider !== acpRouteId(profileId) ||
      !target.agent.name ||
      !isSafeExternalSessionId(external) ||
      !current()
    ) {
      warn(id, 'unverified target')
      return
    }
    deps.report?.(id, 'pending')
    let dispatched = false
    let confirmed = false
    const claim = () => {
      if (
        dispatched ||
        confirmed ||
        !current() ||
        deps.getAdapter(profileId) !== adapter ||
        deps.getSession?.(id) !== session
      )
        return false
      const status = deps.sidecar.claimArchiveDeletion(id, target)
      confirmed = status === 'confirmed'
      dispatched = status === 'dispatch'
      return dispatched
    }
    const claimCold = () => coldAllowed() && claim()
    let outcome = adapter ? await adapter.archiveAndDeleteSession(owner, target, signal, claim) : 'unavailable'
    if (outcome === 'unavailable' && !dispatched && !confirmed && current() && coldAllowed()) {
      const connection = await pool.connect(seam, profile, target, signal)
      if (
        connection.protocolVersion !== target.protocolVersion ||
        connection.agentInfo?.name !== target.agent.name ||
        !current()
      ) {
        warn(id, 'peer mismatch')
        return
      }
      if (connection.agentCapabilities?.sessionCapabilities?.delete != null) {
        try {
          await connection.deleteSession(external, {
            signal,
            timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS,
            beforeDispatch: claimCold,
          })
        } catch (error) {
          if (!(error instanceof Error && alreadyAbsent(error.message, external))) throw error
        }
        outcome = 'deleted'
      } else outcome = 'not-advertised'
    }
    if (
      outcome === 'not-advertised' &&
      !dispatched &&
      !confirmed &&
      current() &&
      isDirectAntigravityLaunch(profileId, profile)
    ) {
      if (await runAntigravityConversationClean(seam, profile, external, signal, cwd, claimCold)) outcome = 'deleted'
    }
    if (outcome === 'deleted' && dispatched) {
      deps.sidecar.confirmArchiveDeletion(id, target)
      confirmed = true
    }
    if (!confirmed || !current()) {
      warn(id, dispatched ? 'external result or archive changed' : 'not confirmed')
      return
    }
    const result = await deps.sidecar.purgeSession(id, target, batch ? { vacuum: false } : undefined)
    if (!result.deletedRows) warn(id, 'binding changed')
    else deps.report?.(id, 'deleted')
    return result
  }
  const start = (id: SessionId, shared?: ColdAcpDeletePool) => {
    if (!eligible(id) || attempts.has(id)) return
    const controller = new AbortController()
    const pool = shared ?? new ColdAcpDeletePool()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ARCHIVE_CLEANUP_TIMEOUT_MS)])
    const result = Promise.resolve()
      .then(() => run(id, signal, pool, !!shared))
      .catch(() => {
        warn(id, 'failed or unknown')
        return undefined
      })
      .finally(async () => {
        if (!shared) await pool.close()
        attempts.delete(id)
      })
    attempts.set(id, { controller, done: result.then(() => {}) })
    return result
  }
  const requestSweep = () => {
    if (closed || !deps.isEnabled()) return
    requested = true
    if (sweep) return
    sweep = Promise.resolve()
      .then(async () => {
        while (requested && !closed && deps.isEnabled()) {
          requested = false
          const archived = new Set(deps.readArchivedSessionIds())
          if (!archived.size) continue
          const pool = new ColdAcpDeletePool()
          let rows = 0
          try {
            for (const id of await deps.sidecar.listStoredSessionIds()) {
              if (closed || !deps.isEnabled()) break
              if (archived.has(id)) rows += (await start(id, pool))?.deletedRows ?? 0
            }
          } finally {
            await pool.close()
          }
          if (rows && !closed && deps.isEnabled()) await deps.sidecar.vacuum()
        }
      })
      .catch(() => deps.log?.warn('dsh-acp: archived-session sweep incomplete'))
      .finally(() => {
        sweep = undefined
        if (requested) requestSweep()
      })
  }
  const offArchived = ctx.on('workspace/session-archived', ({ sessionId }) => {
    withdrawing.delete(sessionId)
    void start(sessionId)
  })
  const offUnarchiving = ctx.on('workspace/session-unarchiving', async ({ sessionId }) => {
    withdrawing.add(sessionId)
    const task = attempts.get(sessionId)
    task?.controller.abort()
    await task?.done
  })
  const cancel = () => {
    requested = false
    for (const task of attempts.values()) task.controller.abort()
  }
  return {
    requestSweep,
    cancel,
    async stop() {
      closed = true
      offArchived()
      offUnarchiving()
      cancel()
      await Promise.allSettled([sweep, ...[...attempts.values()].map((t) => t.done)])
    },
  }
}

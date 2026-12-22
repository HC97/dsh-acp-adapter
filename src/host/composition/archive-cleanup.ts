/**
 * Host-linked capability inspection and archive-linked external session + sidecar cleanup
 * (including retroactive sweep of previously archived sessions when `cleanOnArchive` is enabled).
 */
/// <reference types="node" />

import os from 'node:os'
import type { Readable } from 'node:stream'
import type * as acp from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { accountUsageProvider } from '../../contract/account-usage.ts'
import type { AcpHostLinkedCapabilitiesView } from '../../contract/remote.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import { buildAcpSpawnPlan } from '../../domain/policy/sandbox.ts'
import {
  acpAgentIdFromRoute,
  acpProbeConfigKey,
  acpRouteId,
  effectiveRuntimeOf,
  type AcpAgentConfig,
  type AcpAgentId,
} from '../../domain/session/agent-config.ts'
import { acpLaunchEnvironment } from '../../domain/session/launch-fingerprint.ts'
import type { AcpPurgeSessionResult, AcpSidecar } from '../../persistence/sidecar.ts'
import { AcpClientConnection } from '../../protocol/v1/connection.ts'
import { stopSubprocess } from '../../runtime/process/cleanup.ts'
import type { SubprocessSeam, SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import { windowsAgentCommand } from '../../runtime/process/windows-npm-launch.ts'
import { HOST_MCP_RESOURCE_TOOLS } from '../tools/supplement-policy.ts'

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
const ALREADY_ABSENT_SESSION_RE = /not found|does not exist|no such (?:session|conversation)|unknown session/i

/** Reject empty strings, path separators, whitespace, and leading `-` flags before passing a session id to a CLI. */
export function isSafeExternalSessionId(value: string): boolean {
  return SAFE_EXTERNAL_SESSION_ID_RE.test(value)
}

/**
 * Inspect the current DSH host service & tool state for capabilities that automatically
 * ride on the DSH host's own toggles when running ACP conversations.
 */
export function readHostLinkedCapabilities(ctx: Context): AcpHostLinkedCapabilitiesView {
  const holder = ctx as Context & { get?(name: string, strict?: boolean): unknown }
  const getOptional = (name: string): unknown => {
    try {
      return typeof holder.get === 'function' ? holder.get(name, false) : undefined
    } catch {
      return undefined
    }
  }
  const names = new Set<string>()
  try {
    const tools = getOptional('tools') as { getAll?: () => readonly { readonly name: string }[] } | undefined
    for (const tool of tools?.getAll?.() ?? []) {
      if (typeof tool?.name === 'string') names.add(tool.name)
    }
  } catch {
    /* tool root may be unavailable or reloading */
  }
  let externalMcpToolCount = 0
  let hasForgeTool = false
  for (const name of names) {
    if (name.startsWith('mcp__')) externalMcpToolCount += 1
    if (name.startsWith('forge_')) hasForgeTool = true
  }
  const hasMcpResourceTool = [...HOST_MCP_RESOURCE_TOOLS].some((name) => names.has(name))
  return {
    computerUse: names.has('cua_run_code') || Boolean(getOptional('cuaEnabled')),
    forge: hasForgeTool || Boolean(getOptional('forge') ?? getOptional('forgePanel')),
    worktree: names.has('enter_worktree') || names.has('exit_worktree') || Boolean(getOptional('worktrees')),
    externalMcpToolCount,
    mcpResources: hasMcpResourceTool || Boolean(getOptional('mcpResources')),
  }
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
): Promise<boolean> {
  if (!isSafeExternalSessionId(acpSessionId) || seam.localExecution !== true) return false
  const env = await acpLaunchEnvironment({ config: profile })
  const prefix = await windowsAgentCommand(profile.command, env, seam, signal)
  const handle = seam.spawn({
    argv: [...prefix, 'conversations', 'clean', '--yes', acpSessionId],
    env,
    cwd: os.tmpdir(),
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
    return ALREADY_ABSENT_SESSION_RE.test(stderrText)
  } finally {
    signal.removeEventListener('abort', onAbort)
    await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1200 })
  }
}

async function openColdAcpConnection(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  cwd: string | undefined,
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
  const connection = new AcpClientConnection({
    argv,
    cwd: cwd ?? os.tmpdir(),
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

async function deleteOverColdConnection(
  connection: AcpClientConnection,
  acpSessionId: string,
  signal: AbortSignal,
): Promise<'deleted' | 'not-advertised'> {
  const sessionCaps = connection.agentCapabilities?.sessionCapabilities
  if (sessionCaps?.close != null) {
    await connection
      .closeSession(acpSessionId, { signal, timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS })
      .catch(() => undefined)
  }
  if (sessionCaps?.delete == null) return 'not-advertised'
  try {
    await connection.deleteSession(acpSessionId, { signal, timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    if (!ALREADY_ABSENT_SESSION_RE.test(message)) throw error
  }
  return 'deleted'
}

/**
 * Per-sweep reusable cold ACP connection cache so sweeping N archived sessions on one profile
 * spawns at most 1 ACP server process instead of N processes.
 */
export class ColdAcpDeletePool {
  private readonly entries = new Map<
    string,
    { readonly kind: 'not-advertised' } | { readonly kind: 'connected'; readonly connection: AcpClientConnection }
  >()

  async deleteSession(input: {
    readonly profileId: string
    readonly seam: SubprocessSeam
    readonly profile: AcpAgentConfig
    readonly acpSessionId: string
    readonly cwd: string | undefined
    readonly signal: AbortSignal
  }): Promise<'deleted' | 'not-advertised'> {
    const cached = this.entries.get(input.profileId)
    if (cached?.kind === 'not-advertised') return 'not-advertised'
    if (cached?.kind === 'connected') {
      if (!cached.connection.isClosed && cached.connection.isTransportAvailable) {
        return await deleteOverColdConnection(cached.connection, input.acpSessionId, input.signal)
      }
      this.entries.delete(input.profileId)
      await cached.connection.close().catch(() => undefined)
    }
    const connection = await openColdAcpConnection(input.seam, input.profile, input.cwd, input.signal)
    if (connection.agentCapabilities?.sessionCapabilities?.delete == null) {
      if (connection.agentCapabilities?.sessionCapabilities?.close != null) {
        await connection
          .closeSession(input.acpSessionId, { signal: input.signal, timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS })
          .catch(() => undefined)
      }
      await connection.close().catch(() => undefined)
      this.entries.set(input.profileId, { kind: 'not-advertised' })
      return 'not-advertised'
    }
    this.entries.set(input.profileId, { kind: 'connected', connection })
    return await deleteOverColdConnection(connection, input.acpSessionId, input.signal)
  }

  async closeAll(): Promise<void> {
    const connections = [...this.entries.values()].flatMap((entry) =>
      entry.kind === 'connected' ? [entry.connection] : [],
    )
    this.entries.clear()
    await Promise.allSettled(connections.map((connection) => connection.close()))
  }
}

export type ExternalArchiveDeleteOutcome = 'deleted-acp' | 'deleted-cli' | 'unsupported' | 'skipped' | 'failed'

export async function deleteExternalAgentSession(input: {
  readonly profileId: string
  readonly profile: AcpAgentConfig | undefined
  readonly acpSessionId: string | undefined
  readonly cwd?: string
  readonly liveOutcome: 'deleted' | 'not-advertised' | 'unavailable'
  readonly probeCapabilities?: acp.AgentCapabilities | undefined
  readonly coldPool?: ColdAcpDeletePool | undefined
  readonly subprocess: SubprocessSeamResolution
  readonly signal: AbortSignal
  readonly platform?: string
  readonly hostEnv?: Readonly<Record<string, string | undefined>>
  readonly log?: { warn(message: string, fields?: AcpLogFields): void }
}): Promise<ExternalArchiveDeleteOutcome> {
  const { profileId, profile, acpSessionId, subprocess } = input
  if (input.liveOutcome === 'deleted') return 'deleted-acp'
  if (!profile || !acpSessionId || !isSafeExternalSessionId(acpSessionId)) return 'skipped'
  if (!subprocess.ok || subprocess.seam === undefined) return 'skipped'
  const seam = subprocess.seam
  const opSignal = AbortSignal.any([input.signal, AbortSignal.timeout(ARCHIVE_CLEANUP_TIMEOUT_MS)])
  const isAntigravityCli =
    accountUsageProvider(profileId, profile, input.platform ?? process.platform, input.hostEnv ?? process.env) ===
    'antigravity'

  const knownNoAcpDelete =
    input.liveOutcome === 'not-advertised' ||
    (input.probeCapabilities !== undefined && input.probeCapabilities.sessionCapabilities?.delete == null)

  try {
    if (!knownNoAcpDelete) {
      let coldResult: 'deleted' | 'not-advertised'
      if (input.coldPool !== undefined) {
        coldResult = await input.coldPool.deleteSession({
          profileId,
          seam,
          profile,
          acpSessionId,
          cwd: input.cwd,
          signal: opSignal,
        })
      } else {
        const connection = await openColdAcpConnection(seam, profile, input.cwd, opSignal)
        try {
          coldResult = await deleteOverColdConnection(connection, acpSessionId, opSignal)
        } finally {
          await connection.close().catch(() => undefined)
        }
      }
      if (coldResult === 'deleted') return 'deleted-acp'
    }
    if (isAntigravityCli) {
      const cleaned = await runAntigravityConversationClean(seam, profile, acpSessionId, opSignal)
      return cleaned ? 'deleted-cli' : 'failed'
    }
    return 'unsupported'
  } catch (error: unknown) {
    if (!input.signal.aborted) {
      input.log?.warn(
        `dsh-acp: external session cleanup for profile "${profileId}" did not succeed (${error instanceof Error ? error.message : String(error)})`,
        { acpProvider: acpRouteId(profileId), operation: 'archive-session-cleanup', result: 'warning' },
      )
    }
    return 'failed'
  }
}

export interface ArchiveCleanupAdapterLike {
  archiveAndDeleteSession(
    session: { readonly id: string; readonly identity?: object },
    acpSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<'deleted' | 'not-advertised' | 'unavailable'>
  probeSnapshot?(provider: string):
    | {
        readonly key: string
        readonly result:
          | { readonly kind: 'ok'; readonly agentCapabilities?: acp.AgentCapabilities | undefined }
          | { readonly kind: 'error' }
      }
    | undefined
}

export interface ArchiveSessionCleanupDeps {
  readonly sidecar: Pick<AcpSidecar, 'readArchiveTarget' | 'purgeSession'> &
    Partial<Pick<AcpSidecar, 'listStoredSessionIds' | 'vacuum'>>
  readonly isEnabled: () => boolean
  readonly getProfile: (profileId: string) => AcpAgentConfig | undefined
  readonly listProfiles?: () => Readonly<Record<string, AcpAgentConfig>>
  readonly getAdapter: (profileId: string) => ArchiveCleanupAdapterLike | undefined
  readonly getSession?: (sessionId: string) => Session | undefined
  readonly readArchivedSessionIds?: () => readonly SessionId[] | undefined
  readonly ownsProvider: (provider: string) => boolean
  readonly subprocess: SubprocessSeamResolution
  readonly platform?: string
  readonly hostEnv?: Readonly<Record<string, string | undefined>>
  readonly log?: {
    info?(message: string, fields?: AcpLogFields): void
    warn(message: string, fields?: AcpLogFields): void
  }
}

export interface ArchiveSessionCleanupHandle {
  /** Stop listeners, abort in-flight cleanups, and await drain. */
  stop(): Promise<void>
  /** Schedule an asynchronous sweep of already-archived DSH sessions still occupying sidecar.sqlite. */
  requestSweep(): void
}

interface ArchiveCleanupAttempt {
  readonly controller: AbortController
  readonly done: Promise<void>
}

function resolveCleanupProfile(
  targetProfileId: string | undefined,
  getProfile: (id: string) => AcpAgentConfig | undefined,
  listProfiles?: () => Readonly<Record<string, AcpAgentConfig>>,
): { readonly profileId: string; readonly profile: AcpAgentConfig } | undefined {
  if (targetProfileId === undefined) return undefined
  const direct = getProfile(targetProfileId)
  if (direct !== undefined) return { profileId: targetProfileId, profile: direct }
  if (listProfiles === undefined) return undefined
  const inferredRuntime: AcpAgentId | undefined =
    targetProfileId === 'codex' || targetProfileId === 'codex-acp'
      ? 'codex'
      : targetProfileId === 'antigravity' || targetProfileId === 'antigravity-acp'
        ? 'antigravity'
        : undefined
  if (inferredRuntime === undefined) return undefined
  for (const [id, candidate] of Object.entries(listProfiles())) {
    if (effectiveRuntimeOf(id, candidate) === inferredRuntime) {
      return { profileId: id, profile: candidate }
    }
  }
  return undefined
}

/**
 * Listen to DSH `workspace/session-archived` and `workspace/session-unarchiving`,
 * and support retroactive background sweeps of previously archived sessions when
 * `cleanOnArchive` is enabled at startup or toggled on in Settings.
 */
export function installArchiveSessionCleanup(
  ctx: Context,
  deps: ArchiveSessionCleanupDeps,
): ArchiveSessionCleanupHandle {
  const attempts = new Map<string, ArchiveCleanupAttempt>()
  const lifetime = new AbortController()
  let closed = false
  let sweepInFlight: Promise<void> | undefined
  let resweepRequested = false

  const runAttempt = async (
    sessionId: SessionId,
    signal: AbortSignal,
    options?: { readonly vacuum?: boolean; readonly coldPool?: ColdAcpDeletePool },
  ): Promise<AcpPurgeSessionResult | undefined> => {
    const session = deps.getSession?.(sessionId)
    const headerProvider = (() => {
      try {
        return session?.requestHeader()?.config.provider
      } catch {
        return undefined
      }
    })()
    const target = await deps.sidecar.readArchiveTarget(sessionId).catch(() => undefined)
    if (signal.aborted) return undefined

    const provider =
      target?.provider ?? (headerProvider && deps.ownsProvider(headerProvider) ? headerProvider : undefined)
    const rawProfileId = target?.profileId ?? (provider ? acpAgentIdFromRoute(provider) : undefined)
    const resolved = resolveCleanupProfile(rawProfileId, deps.getProfile, deps.listProfiles)
    const profileId = resolved?.profileId ?? rawProfileId
    const profile = resolved?.profile
    const adapter = profileId === undefined ? undefined : deps.getAdapter(profileId)
    const acpSessionId = target?.acpSessionId

    let liveOutcome: 'deleted' | 'not-advertised' | 'unavailable' = 'unavailable'
    if (adapter !== undefined) {
      liveOutcome = await adapter
        .archiveAndDeleteSession(
          { id: sessionId, ...(session === undefined ? {} : { identity: session }) },
          acpSessionId,
          signal,
        )
        .catch(() => 'unavailable' as const)
    }
    if (signal.aborted) return undefined

    if (profileId !== undefined && profile !== undefined && acpSessionId !== undefined) {
      const probe = adapter?.probeSnapshot?.(acpRouteId(profileId))
      const expectedKey = acpProbeConfigKey(profile)
      const probeCapabilities =
        probe?.key === expectedKey && probe.result.kind === 'ok' ? probe.result.agentCapabilities : undefined
      await deleteExternalAgentSession({
        profileId,
        profile,
        acpSessionId,
        ...(target?.canonicalCwd !== undefined
          ? { cwd: target.canonicalCwd }
          : session?.header.cwd !== undefined
            ? { cwd: session.header.cwd }
            : {}),
        liveOutcome,
        probeCapabilities,
        ...(options?.coldPool === undefined ? {} : { coldPool: options.coldPool }),
        subprocess: deps.subprocess,
        signal,
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
        ...(deps.hostEnv === undefined ? {} : { hostEnv: deps.hostEnv }),
        ...(deps.log === undefined ? {} : { log: deps.log }),
      })
    }
    if (signal.aborted) return undefined

    return await deps.sidecar
      .purgeSession(sessionId, options?.vacuum === undefined ? undefined : { vacuum: options.vacuum })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          deps.log?.warn(
            `dsh-acp: failed to purge sidecar records for archived session "${sessionId}" (${error instanceof Error ? error.message : String(error)})`,
            { dshSessionId: sessionId, operation: 'archive-sidecar-purge', result: 'error' },
          )
        }
        return undefined
      })
  }

  const runSweepLoop = async (): Promise<void> => {
    while (resweepRequested) {
      resweepRequested = false
      if (closed || lifetime.signal.aborted || !deps.isEnabled()) return
      if (deps.sidecar.listStoredSessionIds === undefined) return
      const archivedSnapshot = deps.readArchivedSessionIds?.()
      if (archivedSnapshot === undefined || archivedSnapshot.length === 0) return
      const archivedSet = new Set<string>(archivedSnapshot)
      const storedIds = await deps.sidecar.listStoredSessionIds().catch(() => [] as readonly SessionId[])
      if (closed || lifetime.signal.aborted || !deps.isEnabled()) return
      const candidates = storedIds.filter((id) => archivedSet.has(id) && !attempts.has(id))
      if (candidates.length === 0) continue

      const coldPool = new ColdAcpDeletePool()
      let totalDeletedRows = 0
      try {
        for (const sessionId of candidates) {
          if (closed || lifetime.signal.aborted || !deps.isEnabled()) break
          const latestArchived = deps.readArchivedSessionIds?.()
          if (latestArchived !== undefined && !latestArchived.includes(sessionId)) continue
          if (attempts.has(sessionId)) continue

          const controller = new AbortController()
          const signal = AbortSignal.any([lifetime.signal, controller.signal])
          let deletedForSession = 0
          const attempt: ArchiveCleanupAttempt = {
            controller,
            done: Promise.resolve()
              .then(async () => {
                if (signal.aborted) return
                const result = await runAttempt(sessionId, signal, { vacuum: false, coldPool })
                deletedForSession = result?.deletedRows ?? 0
              })
              .finally(() => {
                if (attempts.get(sessionId) === attempt) attempts.delete(sessionId)
              }),
          }
          attempts.set(sessionId, attempt)
          await attempt.done
          totalDeletedRows += deletedForSession
        }
      } finally {
        await coldPool.closeAll()
      }

      if (totalDeletedRows > 0 && !closed && !lifetime.signal.aborted && deps.sidecar.vacuum !== undefined) {
        await deps.sidecar.vacuum().catch((error: unknown) => {
          if (!lifetime.signal.aborted) {
            deps.log?.warn(
              `dsh-acp: failed to compact sidecar database after archived session sweep (${error instanceof Error ? error.message : String(error)})`,
              { operation: 'archive-sidecar-vacuum', result: 'warning' },
            )
          }
        })
      }
    }
  }

  const requestSweep = (): void => {
    if (closed || lifetime.signal.aborted || !deps.isEnabled()) return
    resweepRequested = true
    if (sweepInFlight !== undefined) return
    sweepInFlight = Promise.resolve()
      .then(() => runSweepLoop())
      .finally(() => {
        sweepInFlight = undefined
      })
  }

  const offArchived = ctx.on('workspace/session-archived', ({ sessionId }) => {
    if (closed || lifetime.signal.aborted || !deps.isEnabled()) return
    const previous = attempts.get(sessionId)
    previous?.controller.abort()
    const controller = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, controller.signal])
    const attempt: ArchiveCleanupAttempt = {
      controller,
      done: Promise.resolve()
        .then(async () => {
          if (previous !== undefined) await previous.done.catch(() => undefined)
          if (signal.aborted) return
          await runAttempt(sessionId, signal)
        })
        .finally(() => {
          if (attempts.get(sessionId) === attempt) attempts.delete(sessionId)
        }),
    }
    attempts.set(sessionId, attempt)
  })

  const offUnarchiving = ctx.on('workspace/session-unarchiving', async ({ sessionId }) => {
    const active = attempts.get(sessionId)
    if (active === undefined) return
    active.controller.abort()
    await active.done.catch(() => undefined)
    if (attempts.get(sessionId) === active) attempts.delete(sessionId)
  })

  const stop = async (): Promise<void> => {
    if (closed) return
    closed = true
    resweepRequested = false
    offArchived()
    offUnarchiving()
    lifetime.abort()
    for (const attempt of attempts.values()) attempt.controller.abort()
    await Promise.allSettled([
      ...(sweepInFlight === undefined ? [] : [sweepInFlight]),
      ...[...attempts.values()].map((attempt) => attempt.done),
    ])
    attempts.clear()
  }

  return { stop, requestSweep }
}

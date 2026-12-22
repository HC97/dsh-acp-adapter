/**
 * Host-linked capability inspection and archive-linked external session + sidecar cleanup.
 */
/// <reference types="node" />

import os from 'node:os'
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
  type AcpAgentConfig,
} from '../../domain/session/agent-config.ts'
import { acpLaunchEnvironment } from '../../domain/session/launch-fingerprint.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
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
    handle.stderr?.on('error', () => {}).resume()
    signal.addEventListener('abort', onAbort, { once: true })
    signal.throwIfAborted()
    handle.stdin?.end()
    const outcome = await Promise.race([done, aborted.promise])
    return outcome !== null && !outcome.signal && outcome.exitCode === 0
  } finally {
    signal.removeEventListener('abort', onAbort)
    await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1200 })
  }
}

async function deleteColdAcpSession(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  acpSessionId: string,
  cwd: string | undefined,
  signal: AbortSignal,
): Promise<'deleted' | 'not-advertised'> {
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
    const sessionCaps = connection.agentCapabilities?.sessionCapabilities
    if (sessionCaps?.close != null) {
      await connection
        .closeSession(acpSessionId, { signal, timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS })
        .catch(() => undefined)
    }
    if (sessionCaps?.delete == null) return 'not-advertised'
    await connection.deleteSession(acpSessionId, { signal, timeoutMs: ARCHIVE_CLEANUP_TIMEOUT_MS })
    return 'deleted'
  } finally {
    await connection.close().catch(() => undefined)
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
      const coldResult = await deleteColdAcpSession(seam, profile, acpSessionId, input.cwd, opSignal)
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
  readonly sidecar: Pick<AcpSidecar, 'readArchiveTarget' | 'purgeSession'>
  readonly isEnabled: () => boolean
  readonly getProfile: (profileId: string) => AcpAgentConfig | undefined
  readonly getAdapter: (profileId: string) => ArchiveCleanupAdapterLike | undefined
  readonly getSession?: (sessionId: string) => Session | undefined
  readonly ownsProvider: (provider: string) => boolean
  readonly subprocess: SubprocessSeamResolution
  readonly platform?: string
  readonly hostEnv?: Readonly<Record<string, string | undefined>>
  readonly log?: {
    info?(message: string, fields?: AcpLogFields): void
    warn(message: string, fields?: AcpLogFields): void
  }
}

interface ArchiveCleanupAttempt {
  readonly controller: AbortController
  readonly done: Promise<void>
}

/**
 * Listen to DSH `workspace/session-archived` and `workspace/session-unarchiving`:
 * when `cleanOnArchive` is enabled, delete the external Agent conversation (`session/delete`
 * or `agy conversations clean --yes <id>`) and purge + VACUUM the session's `sidecar.sqlite` rows.
 */
export function installArchiveSessionCleanup(ctx: Context, deps: ArchiveSessionCleanupDeps): () => Promise<void> {
  const attempts = new Map<string, ArchiveCleanupAttempt>()
  const lifetime = new AbortController()
  let closed = false

  const runAttempt = async (sessionId: SessionId, signal: AbortSignal): Promise<void> => {
    const session = deps.getSession?.(sessionId)
    const headerProvider = (() => {
      try {
        return session?.requestHeader()?.config.provider
      } catch {
        return undefined
      }
    })()
    const target = await deps.sidecar.readArchiveTarget(sessionId).catch(() => undefined)
    if (signal.aborted) return

    const provider =
      target?.provider ?? (headerProvider && deps.ownsProvider(headerProvider) ? headerProvider : undefined)
    const profileId = target?.profileId ?? (provider ? acpAgentIdFromRoute(provider) : undefined)
    const adapter = profileId === undefined ? undefined : deps.getAdapter(profileId)
    const profile = profileId === undefined ? undefined : deps.getProfile(profileId)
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
    if (signal.aborted) return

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
        subprocess: deps.subprocess,
        signal,
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
        ...(deps.hostEnv === undefined ? {} : { hostEnv: deps.hostEnv }),
        ...(deps.log === undefined ? {} : { log: deps.log }),
      })
    }
    if (signal.aborted) return

    await deps.sidecar.purgeSession(sessionId).catch((error: unknown) => {
      if (!signal.aborted) {
        deps.log?.warn(
          `dsh-acp: failed to purge sidecar records for archived session "${sessionId}" (${error instanceof Error ? error.message : String(error)})`,
          { dshSessionId: sessionId, operation: 'archive-sidecar-purge', result: 'error' },
        )
      }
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

  return async () => {
    if (closed) return
    closed = true
    offArchived()
    offUnarchiving()
    lifetime.abort()
    for (const attempt of attempts.values()) attempt.controller.abort()
    await Promise.allSettled([...attempts.values()].map((attempt) => attempt.done))
    attempts.clear()
  }
}

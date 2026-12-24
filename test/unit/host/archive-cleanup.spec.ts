import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { realpathSync } from 'node:fs'
import { acpLaunchFingerprint, ACP_PROFILE_INSTANCE } from '../../../src/domain/session/launch-fingerprint.ts'
import type { AcpBindingRecord } from '../../../src/persistence/sidecar.ts'
import type { ArchiveCleanupAdapterLike } from '../../../src/host/composition/archive-cleanup.ts'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { installArchiveSessionCleanup, isSafeExternalSessionId } from '../../../src/host/composition/archive-cleanup.ts'
import { readHostLinkedCapabilities } from '../../../src/host/composition/host-capabilities.ts'
import { type AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
import type { SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

function fakeCtxWithServices(services: Record<string, unknown>, toolNames: readonly string[]): Context {
  const map = new Map<string, unknown>(Object.entries(services))
  map.set('tools', {
    getAll: () => toolNames.map((name) => ({ name })),
  })
  return {
    get(name: string) {
      return map.get(name)
    },
  } as unknown as Context
}

function fakeCliSubprocessSeam(recordedArgvs: string[][], exitCode = 0, stderrText = ''): SubprocessSeam {
  return {
    localExecution: true,
    resolveExecutable: async (command) => command,
    spawn: (spec) => {
      recordedArgvs.push([...spec.argv])
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      queueMicrotask(() => {
        if (exitCode === 0) stdout.end('Deleted 1 conversation(s)\n')
        else stdout.end()
        stderr.end(stderrText)
      })
      return {
        stdin,
        stdout,
        stderr,
        done: Promise.resolve({ exitCode, signal: null }),
        terminate: () => undefined,
        waitForExit: async () => true,
      }
    },
  }
}

const codex: AcpAgentConfig = { name: 'Codex', runtime: 'codex', command: 'codex-acp', args: [], env: {} }
const agy: AcpAgentConfig = { name: 'AGY', runtime: 'antigravity', command: 'agy', args: ['acp'], env: {} }
function binding(profileId: string, profile: AcpAgentConfig, agentSessionId: string): AcpBindingRecord {
  return {
    profileId,
    provider: 'acp-' + profileId,
    agentSessionId,
    canonicalCwd: realpathSync.native(process.cwd()),
    executionHost: 'local',
    launchFingerprint: acpLaunchFingerprint({ profileId, config: profile, localExecution: true }),
    agent: { name: profile.runtime === 'codex' ? 'codex-acp' : 'Antigravity ACP Server' },
    protocolVersion: 1,
    time: 1,
    generation: 1,
    bindingEpoch: 1,
    committedPromptOrdinal: 1,
    establishedAt: 1,
    historyBaseSeq: 0,
    dshCommittedSeq: 3,
    configHash: '1234567890123456',
    capabilityHash: '1234567890123456',
  }
}
const success: ArchiveCleanupAdapterLike['archiveAndDeleteSession'] = async (_s, _b, _sig, claim) =>
  claim() ? 'deleted' : 'blocked'
function rig(
  options: {
    profile?: AcpAgentConfig
    target?: AcpBindingRecord
    seam?: SubprocessSeam
    workspace?: string | null
    receipt?: 'confirmed' | 'pending'
    live?: ArchiveCleanupAdapterLike['archiveAndDeleteSession']
  } = {},
) {
  const ctx = new Context(),
    purged = vi.fn(async () => ({ deletedRows: 1, reclaimedBytes: 0 })),
    confirmed = vi.fn(),
    claimed = vi.fn(() => 'dispatch' as const)
  const target = options.target ?? binding('codex', codex, 'external')
  const archived = ['first', 'second'] as SessionId[]
  if (options.workspace !== undefined)
    ctx.provide(
      'workspaceRegistry' as never,
      {
        archivedSessionIds: archived,
        list: () => (options.workspace ? [{ id: options.workspace, sessionIds: archived }] : []),
      } as never,
    )
  const live = vi.fn(options.live ?? success)
  const adapter = { archiveAndDeleteSession: live, allowsColdArchive: () => true }
  let enabled = true
  const handle = installArchiveSessionCleanup(ctx, {
    sidecar: {
      readLatestBinding: async (id) => ({ status: 'ok', binding: { ...target, agentSessionId: id } }),
      archiveDeletionStatus: () => options.receipt,
      claimArchiveDeletion: claimed,
      confirmArchiveDeletion: confirmed,
      purgeSession: purged,
      listStoredSessionIds: async () => archived,
      vacuum: async () => 0,
    },
    isEnabled: () => enabled,
    getProfile: () => options.profile ?? codex,
    getAdapter: () => adapter,
    readArchivedSessionIds: () => archived,
    ownsProvider: () => true,
    subprocess: { ok: true, seam: options.seam ?? fakeCliSubprocessSeam([]) },
  })
  const emit = (id: string, undo = false) =>
    ctx.parallel(undo ? 'workspace/session-unarchiving' : 'workspace/session-archived', { sessionId: id as SessionId })
  return {
    live,
    handle,
    emit,
    purged,
    claimed,
    confirmed,
    disable: () => {
      enabled = false
      handle.cancel()
    },
    settle: async () => {
      await new Promise((r) => setTimeout(r, 15))
      await handle.stop()
      await ctx.fiber.dispose()
    },
  }
}

describe('host-linked capability reader and archive-linked session cleanup', () => {
  it('reads live Computer Use, External MCP, Forge, and Worktree activation state from DSH Context', () => {
    const defaultDesktop = readHostLinkedCapabilities(
      fakeCtxWithServices({ cuaEnabled: true }, ['present', 'ask_user_question', 'todo_write', 'cua_run_code']),
    )
    expect(defaultDesktop).toEqual({
      computerUse: true,
      forge: false,
      worktree: false,
      externalMcpToolCount: 0,
      mcpResources: false,
    })

    const fullHost = readHostLinkedCapabilities(
      fakeCtxWithServices({ cuaEnabled: false }, [
        'present',
        'mcp__github__get_issue',
        'mcp__linear__list_teams',
        'list_mcp_resources',
        'forge_pr_status',
        'enter_worktree',
      ]),
    )
    expect(fullHost).toEqual({
      computerUse: false,
      forge: true,
      worktree: true,
      externalMcpToolCount: 2,
      mcpResources: true,
    })
  })

  it.each(['confirmed', 'pending'] as const)(
    'restarts with a %s deletion without calling the peer again',
    async (receipt) => {
      const r = rig({ receipt })
      await r.emit('first')
      await r.settle()
      expect(r.live).not.toHaveBeenCalled()
      expect(r.claimed).not.toHaveBeenCalled()
      expect(r.purged).toHaveBeenCalledTimes(receipt === 'confirmed' ? 1 : 0)
    },
  )

  it('requires the loaded DSH owner, directory and workspace even without a runtime', async () => {
    const id = 'cold'
    const owner = {}
    const target = binding('codex', codex, 'old')
    const view = withSessionFacts({ identity: owner, workingDirectory: target.canonicalCwd, snapshotEvents: () => [] })
    const adapter = new AcpProfileAdapter({
      profileId: 'codex',
      readConfig: () => codex,
      subprocess: { ok: true, seam: fakeCliSubprocessSeam([]) },
      sessionOf: () => view,
      ledgerStore: {} as never,
    })
    const signal = new AbortController().signal
    const session = { id, identity: owner }
    const claim = vi.fn(() => true)
    expect(adapter.allowsColdArchive(session, target, signal)).toBe(true)
    expect(adapter.allowsColdArchive({ id, identity: {} }, target, signal)).toBe(false)
    expect(await adapter.archiveAndDeleteSession(session, { ...target, canonicalCwd: '/' }, signal, claim)).toBe(
      'blocked',
    )
    expect(claim).not.toHaveBeenCalled()
  })
  it.each([
    ['project', 'project', 1],
    [null, null, 1],
    ['project', 'moved', 0],
    ['project', null, 0],
  ] as const)('checks archive membership %s against current %s', async (workspaceId, workspace, count) => {
    const r = rig({ workspace, target: { ...binding('codex', codex, 'first'), workspaceId } })
    await r.emit('first')
    await r.settle()
    expect(r.claimed).toHaveBeenCalledTimes(count)
    expect(r.purged).toHaveBeenCalledTimes(count)
  })
  it('checks the active scoped CUA provider, ignoring a dormant host setting', () => {
    expect(
      readHostLinkedCapabilities(fakeCtxWithServices({ computerUse: { providerName: 'dsh-cua' } }, [])).computerUse,
    ).toBe(true)
    expect(readHostLinkedCapabilities(fakeCtxWithServices({ computerUse: {}, cuaEnabled: true }, [])).computerUse).toBe(
      false,
    )
  })
  it('rejects unsafe external CLI session IDs before constructing CLI arguments', () => {
    expect(isSafeExternalSessionId('780994f4-99f3-40f6-9e77-a9a2379a3ab4')).toBe(true)
    expect(isSafeExternalSessionId('ses_abc123.v1')).toBe(true)
    for (const bad of ['', '--yes', '-rf', '../escape', 'a/b', 'a\\b', 'id with spaces', 'id\n2']) {
      expect(isSafeExternalSessionId(bad), bad).toBe(false)
    }
  })

  it('requires an exact, locally verified binding including installation identity', async () => {
    const good = binding('codex', codex, 'ext')
    const replaced = { ...codex, [ACP_PROFILE_INSTANCE]: 'new' }
    for (const target of [
      { ...good, executionHost: 'unidentified' as const },
      { ...good, provider: 'acp-other' },
      { ...good, launchFingerprint: acpLaunchFingerprint({ profileId: 'codex', config: replaced }) },
      { ...good, canonicalCwd: 'nonexistent-path' },
      {
        ...good,
        launchFingerprint: {
          ...good.launchFingerprint,
          nativeStateEnv: [
            'HOME',
            'CODEX_HOME',
            'KIMI_CODE_HOME',
            'CLAUDE_CONFIG_DIR',
            'XDG_CONFIG_HOME',
            'XDG_DATA_HOME',
            'XDG_CACHE_HOME',
            'XDG_STATE_HOME',
          ].map(
            (key) =>
              good.launchFingerprint.nativeStateEnv?.find((item) => item.key === key) ??
              (key === 'CLAUDE_CONFIG_DIR'
                ? { key, present: true, hash16: '0000000000000000' }
                : { key, present: false }),
          ),
        },
      },
    ]) {
      const f = rig({ target })
      await f.emit('first')
      await f.settle()
      expect(f.live).not.toHaveBeenCalled()
      expect(f.purged).not.toHaveBeenCalled()
    }
    const f = rig()
    await f.emit('first')
    await f.settle()
    expect(f.confirmed).toHaveBeenCalledOnce()
    expect(f.purged).toHaveBeenCalledOnce()
  })
  it('does not purge on a busy peer, lost receipt, disabled setting or withdrawal', async () => {
    for (const live of [
      async () => 'blocked' as const,
      async () => {
        throw Error('unknown')
      },
    ]) {
      const f = rig({ live })
      await f.emit('first')
      await f.settle()
      expect(f.purged).not.toHaveBeenCalled()
    }
    const f = rig()
    f.disable()
    await f.emit('first')
    await f.settle()
    expect(f.live).not.toHaveBeenCalled()
    const pending = Promise.withResolvers<'deleted'>()
    const g = rig({
      live: async (_s, _b, _sig, claim) => {
        claim()
        return pending.promise
      },
    })
    await g.emit('first')
    await vi.waitFor(() => expect(g.claimed).toHaveBeenCalledOnce())
    const undo = g.emit('first', true)
    pending.resolve('deleted')
    await undo
    await g.settle()
    expect(g.purged).not.toHaveBeenCalled()
  })
  it('blocks sweep admission during the stale archive list window until a fresh archived event', async () => {
    const first = Promise.withResolvers<'deleted'>()
    const f = rig({
      live: async (s, _b, _signal, claim) => {
        claim()
        return s.id === 'first' ? first.promise : 'deleted'
      },
    })
    f.handle.requestSweep()
    await vi.waitFor(() => expect(f.live).toHaveBeenCalledOnce())
    await f.emit('second', true)
    first.resolve('deleted')
    await vi.waitFor(() => expect(f.purged).toHaveBeenCalledOnce())
    expect(f.live).toHaveBeenCalledOnce()
    await f.emit('second')
    await f.settle()
    expect(f.purged).toHaveBeenCalledTimes(2)
  })
  it.each([
    ['Error: config file not found', false],
    ['Error: conversation "other" not found', false],
    ['Error: conversation "first" not found', true],
  ])('only accepts absence for the requested CLI target %s', async (error, deleted) => {
    const f = rig({
      live: async () => 'not-advertised',
      target: binding('antigravity', agy, 'first'),
      profile: agy,
      seam: fakeCliSubprocessSeam([], 1, error),
    })
    await f.emit('first')
    await f.settle()
    expect(f.purged).toHaveBeenCalledTimes(deleted ? 1 : 0)
  })

  it.each([
    ['agy-wrapper', ['acp']],
    ['./agy', ['acp']],
    ['agy', ['acp', '--profile', 'other']],
    ['agy', ['--login']],
  ] as const)('does not send conversation cleanup to %s %j', async (command, args) => {
    const profile = { ...agy, command, args: [...args] }
    const spawned: string[][] = []
    const f = rig({
      live: async () => 'not-advertised',
      target: binding('antigravity', profile, 'first'),
      profile,
      seam: fakeCliSubprocessSeam(spawned),
    })
    await f.emit('first')
    await f.settle()
    expect(f.live).toHaveBeenCalledOnce()
    expect(spawned).toEqual([])
    expect(f.claimed).not.toHaveBeenCalled()
    expect(f.purged).not.toHaveBeenCalled()
  })

  it.each([false, true])('sweeps serially and vacuums once, changing directory %s', async (changeDirectory) => {
    let liveProcesses = 0,
      peak = 0
    const ctx = new Context()
    const spawnedAcpServers: string[][] = []
    const spawnedCliCleanups: string[][] = []
    const deletedOverAcp: string[] = []

    const seam: SubprocessSeam = {
      localExecution: true,
      resolveExecutable: async (command) => command,
      spawn: (spec) => {
        if (spec.argv[0] === 'agy' && spec.argv[1] === 'conversations') {
          spawnedCliCleanups.push([...spec.argv])
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          queueMicrotask(() => {
            stdout.end('Deleted 1 conversation(s)\n')
            stderr.end()
          })
          return {
            stdin,
            stdout,
            stderr,
            done: Promise.resolve({ exitCode: 0, signal: null }),
            terminate: () => undefined,
            waitForExit: async () => true,
          }
        }
        // Fake NDJSON ACP server advertising sessionCapabilities.delete + close
        spawnedAcpServers.push([...spec.argv])
        peak = Math.max(peak, ++liveProcesses)
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        let buffer = ''
        let resolveDone!: (value: { exitCode: number; signal: null }) => void
        const done = new Promise<{ exitCode: number; signal: null }>((resolve) => {
          resolveDone = resolve
        })
        stdin.setEncoding('utf8')
        stdin.on('data', (chunk: string) => {
          buffer += chunk
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.trim()) continue
            const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: { sessionId?: string } }
            if (msg.method === 'initialize') {
              stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: 'codex-acp', version: '2.16.1' },
                    agentCapabilities: { sessionCapabilities: { close: {}, delete: {} } },
                  },
                }) + '\n',
              )
            } else if (msg.method === 'session/close') {
              stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
            } else if (msg.method === 'session/delete') {
              if (msg.params?.sessionId) deletedOverAcp.push(msg.params.sessionId)
              stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
            }
          }
        })
        let closed = false
        const finish = () => {
          if (closed) return
          closed = true
          liveProcesses--
          stdout.end()
          stderr.end()
          resolveDone({ exitCode: 0, signal: null })
        }
        stdin.on('end', finish)
        return {
          stdin,
          stdout,
          stderr,
          done,
          terminate: finish,
          waitForExit: async () => true,
        }
      },
    }

    const codexProfile: AcpAgentConfig = {
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {},
      runtime: 'codex',
    }
    const agyProfile: AcpAgentConfig = {
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      env: {},
      runtime: 'antigravity',
    }
    const profiles: Record<string, AcpAgentConfig> = {
      'codex-acp': codexProfile,
      'antigravity-acp': agyProfile,
    }
    const agyAdapter: ArchiveCleanupAdapterLike = {
      allowsColdArchive: () => true,
      archiveAndDeleteSession: async () => 'not-advertised',
    }
    const stored = new Set<SessionId>([
      'session-old-codex-1' as SessionId,
      'session-old-codex-2' as SessionId,
      'session-old-agy-1' as SessionId,
      'session-active-keep' as SessionId,
    ])
    const targets = new Map([
      // A removed profile must not be substituted by the current Codex installation.
      [
        'session-old-codex-1',
        { provider: 'acp-codex', profileId: 'codex', acpSessionId: 'codex-old-1', canonicalCwd: '/tmp' },
      ],
      [
        'session-old-codex-2',
        { provider: 'acp-codex-acp', profileId: 'codex-acp', acpSessionId: 'codex-old-2', canonicalCwd: '/tmp' },
      ],
      [
        'session-old-agy-1',
        {
          provider: 'acp-antigravity-acp',
          profileId: 'antigravity-acp',
          acpSessionId: 'agy-old-1',
          canonicalCwd: '/tmp',
        },
      ],
      [
        'session-active-keep',
        {
          provider: 'acp-codex-acp',
          profileId: 'codex-acp',
          acpSessionId: 'codex-keep-active',
          canonicalCwd: '/tmp',
        },
      ],
    ])
    stored.add('session-old-codex-3' as SessionId)
    targets.set('session-old-codex-3', {
      provider: 'acp-codex-acp',
      profileId: 'codex-acp',
      acpSessionId: 'codex-old-3',
      canonicalCwd: '/tmp',
    })
    const purgeCalls: Array<{ id: string; vacuum?: boolean }> = []
    const vacuum = vi.fn(async () => 16_384)
    const handle = installArchiveSessionCleanup(ctx, {
      sidecar: {
        listStoredSessionIds: async () => [...stored],
        readLatestBinding: async (id) => {
          const t = targets.get(id)
          return t
            ? {
                status: 'ok',
                binding: {
                  ...binding(t.profileId, profiles[t.profileId] ?? codexProfile, t.acpSessionId),
                  ...(changeDirectory && id === 'session-old-codex-3'
                    ? { canonicalCwd: realpathSync.native('src') }
                    : {}),
                },
              }
            : undefined
        },
        archiveDeletionStatus: () => undefined,
        claimArchiveDeletion: () => 'dispatch',
        confirmArchiveDeletion: () => {},
        purgeSession: async (id, _expected, options) => {
          purgeCalls.push({ id, ...(options?.vacuum === undefined ? {} : { vacuum: options.vacuum }) })
          stored.delete(id)
          return { deletedRows: 25, reclaimedBytes: 0 }
        },
        vacuum,
      },
      isEnabled: () => true,
      getProfile: (id) => profiles[id],

      getAdapter: (id) => (id === 'antigravity-acp' ? agyAdapter : undefined),
      readArchivedSessionIds: () => [
        'session-old-codex-1' as SessionId,
        'session-old-codex-2' as SessionId,
        'session-old-agy-1' as SessionId,
        'session-old-codex-3' as SessionId,
      ],
      ownsProvider: (provider) => provider.startsWith('acp-'),
      subprocess: { ok: true, seam },
    })

    try {
      handle.requestSweep()
      await vi.waitFor(() => expect(vacuum).toHaveBeenCalledTimes(1))

      expect(spawnedAcpServers).toEqual(changeDirectory ? [['codex-acp'], ['codex-acp']] : [['codex-acp']])
      expect(peak).toBe(1)
      expect(liveProcesses).toBe(0)
      expect(deletedOverAcp).toEqual(['codex-old-2', 'codex-old-3'])
      // Historical Antigravity session was deleted via official CLI
      expect(spawnedCliCleanups).toEqual([['agy', 'conversations', 'clean', '--yes', 'agy-old-1']])
      // All 3 verified archived sessions were purged with deferred vacuum, and active session was left untouched
      expect(purgeCalls).toEqual([
        { id: 'session-old-codex-2', vacuum: false },
        { id: 'session-old-agy-1', vacuum: false },
        { id: 'session-old-codex-3', vacuum: false },
      ])
      expect([...stored]).toEqual(['session-old-codex-1', 'session-active-keep'])
    } finally {
      await handle.stop()
    }
  })
})

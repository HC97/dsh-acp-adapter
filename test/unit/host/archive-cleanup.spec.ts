import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  deleteExternalAgentSession,
  installArchiveSessionCleanup,
  isSafeExternalSessionId,
  readHostLinkedCapabilities,
} from '../../../src/host/composition/archive-cleanup.ts'
import { acpProbeConfigKey, type AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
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

  it('rejects unsafe external CLI session IDs before constructing CLI arguments', () => {
    expect(isSafeExternalSessionId('780994f4-99f3-40f6-9e77-a9a2379a3ab4')).toBe(true)
    expect(isSafeExternalSessionId('ses_abc123.v1')).toBe(true)
    for (const bad of ['', '--yes', '-rf', '../escape', 'a/b', 'a\\b', 'id with spaces', 'id\n2']) {
      expect(isSafeExternalSessionId(bad), bad).toBe(false)
    }
  })

  it('invokes official agy conversations clean --yes <id> when Antigravity does not advertise ACP session/delete', async () => {
    const spawned: string[][] = []
    const seam = fakeCliSubprocessSeam(spawned)
    const agyProfile: AcpAgentConfig = {
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      env: {},
      runtime: 'antigravity',
    }
    const outcome = await deleteExternalAgentSession({
      profileId: 'antigravity',
      profile: agyProfile,
      acpSessionId: '780994f4-99f3-40f6-9e77-a9a2379a3ab4',
      liveOutcome: 'not-advertised',
      subprocess: { ok: true, seam },
      signal: new AbortController().signal,
      platform: 'darwin',
      hostEnv: {},
    })
    expect(outcome).toBe('deleted-cli')
    expect(spawned).toEqual([['agy', 'conversations', 'clean', '--yes', '780994f4-99f3-40f6-9e77-a9a2379a3ab4']])

    // Already-deleted conversation ("not found", exit 1) is treated idempotently as deleted-cli
    const alreadyGone = await deleteExternalAgentSession({
      profileId: 'antigravity',
      profile: agyProfile,
      acpSessionId: '00000000-0000-4000-8000-000000000000',
      liveOutcome: 'not-advertised',
      subprocess: {
        ok: true,
        seam: fakeCliSubprocessSeam([], 1, 'Error: conversation "00000000-0000-4000-8000-000000000000" not found\n'),
      },
      signal: new AbortController().signal,
      platform: 'darwin',
      hostEnv: {},
    })
    expect(alreadyGone).toBe('deleted-cli')
  })

  it('respects cleanOnArchive toggle, deletes Codex/Antigravity external sessions, purges sidecar, and cancels on unarchive', async () => {
    const ctx = new Context()
    let enabled = false
    const spawned: string[][] = []
    const seam = fakeCliSubprocessSeam(spawned)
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
      codex: codexProfile,
      antigravity: agyProfile,
    }
    const purgeSession = vi.fn(async () => ({ deletedRows: 10, reclaimedBytes: 4096 }))
    let holdDelete: PromiseWithResolvers<'deleted'> | undefined
    const codexAdapter = {
      archiveAndDeleteSession: vi.fn(async () => (holdDelete ? await holdDelete.promise : ('deleted' as const))),
    }
    const agyAdapter = {
      archiveAndDeleteSession: vi.fn(async () => 'unavailable' as const),
      probeSnapshot: () => ({
        key: acpProbeConfigKey(agyProfile),
        result: { kind: 'ok' as const, agentCapabilities: { sessionCapabilities: {} } },
      }),
    }
    const targets = new Map([
      [
        'session-codex',
        { provider: 'acp-codex', profileId: 'codex', acpSessionId: 'codex-uuid-1', canonicalCwd: '/tmp' },
      ],
      [
        'session-agy',
        { provider: 'acp-antigravity', profileId: 'antigravity', acpSessionId: 'agy-uuid-2', canonicalCwd: '/tmp' },
      ],
    ])
    const handle = installArchiveSessionCleanup(ctx, {
      sidecar: {
        readArchiveTarget: async (id) => targets.get(id),
        purgeSession,
      },
      isEnabled: () => enabled,
      getProfile: (id) => profiles[id],
      listProfiles: () => profiles,
      getAdapter: (id) => (id === 'codex' ? codexAdapter : id === 'antigravity' ? agyAdapter : undefined),
      ownsProvider: (provider) => provider === 'acp-codex' || provider === 'acp-antigravity',
      subprocess: { ok: true, seam },
      platform: 'darwin',
      hostEnv: {},
    })

    try {
      // 1. Disabled by default: archiving does nothing
      await ctx.parallel('workspace/session-archived', { sessionId: 'session-codex' as SessionId })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(codexAdapter.archiveAndDeleteSession).not.toHaveBeenCalled()
      expect(purgeSession).not.toHaveBeenCalled()

      // 2. Enabled: archiving Codex session deletes over live ACP runtime and purges sidecar
      enabled = true
      await ctx.parallel('workspace/session-archived', { sessionId: 'session-codex' as SessionId })
      await vi.waitFor(() => expect(purgeSession).toHaveBeenCalledWith('session-codex', undefined))
      expect(codexAdapter.archiveAndDeleteSession).toHaveBeenCalledTimes(1)
      expect(spawned).toEqual([])

      // 3. Enabled: archiving cold Antigravity session with cached non-delete probe skips ACP spawn and uses agy conversations clean
      await ctx.parallel('workspace/session-archived', { sessionId: 'session-agy' as SessionId })
      await vi.waitFor(() => expect(purgeSession).toHaveBeenCalledWith('session-agy', undefined))
      expect(spawned).toEqual([['agy', 'conversations', 'clean', '--yes', 'agy-uuid-2']])

      // 4. Unarchiving while external delete is still in flight cancels sidecar purge
      purgeSession.mockClear()
      holdDelete = Promise.withResolvers<'deleted'>()
      await ctx.parallel('workspace/session-archived', { sessionId: 'session-codex' as SessionId })
      await vi.waitFor(() => expect(codexAdapter.archiveAndDeleteSession).toHaveBeenCalledTimes(2))
      const unarchiving = ctx.parallel('workspace/session-unarchiving', { sessionId: 'session-codex' as SessionId })
      holdDelete.resolve('deleted')
      await unarchiving
      expect(purgeSession).not.toHaveBeenCalled()
    } finally {
      await handle.stop()
    }
  })

  it('retroactively sweeps previously archived sessions in one shared ACP connection + one final VACUUM while leaving active sessions untouched', async () => {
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
        const finish = () => {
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
    const agyAdapter = {
      archiveAndDeleteSession: vi.fn(async () => 'unavailable' as const),
      probeSnapshot: () => ({
        key: acpProbeConfigKey(agyProfile),
        result: { kind: 'ok' as const, agentCapabilities: { sessionCapabilities: {} } },
      }),
    }
    const stored = new Set<SessionId>([
      'session-old-codex-1' as SessionId,
      'session-old-codex-2' as SessionId,
      'session-old-agy-1' as SessionId,
      'session-active-keep' as SessionId,
    ])
    const targets = new Map([
      // Note legacy profileId 'codex' resolved to active 'codex-acp' via singleton runtime fallback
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
    const purgeCalls: Array<{ id: string; vacuum?: boolean }> = []
    const vacuum = vi.fn(async () => 16_384)
    const handle = installArchiveSessionCleanup(ctx, {
      sidecar: {
        listStoredSessionIds: async () => [...stored],
        readArchiveTarget: async (id) => targets.get(id),
        purgeSession: async (id, options) => {
          purgeCalls.push({ id, ...(options?.vacuum === undefined ? {} : { vacuum: options.vacuum }) })
          stored.delete(id)
          return { deletedRows: 25, reclaimedBytes: 0 }
        },
        vacuum,
      },
      isEnabled: () => true,
      getProfile: (id) => profiles[id],
      listProfiles: () => profiles,
      getAdapter: (id) => (id === 'antigravity-acp' ? agyAdapter : undefined),
      readArchivedSessionIds: () => [
        'session-old-codex-1' as SessionId,
        'session-old-codex-2' as SessionId,
        'session-old-agy-1' as SessionId,
      ],
      ownsProvider: (provider) => provider.startsWith('acp-'),
      subprocess: { ok: true, seam },
      platform: 'darwin',
      hostEnv: {},
    })

    try {
      handle.requestSweep()
      await vi.waitFor(() => expect(vacuum).toHaveBeenCalledTimes(1))

      // Both historical Codex sessions were deleted over a SINGLE spawned codex-acp server process!
      expect(spawnedAcpServers).toEqual([['codex-acp']])
      expect(deletedOverAcp).toEqual(['codex-old-1', 'codex-old-2'])
      // Historical Antigravity session was deleted via official CLI
      expect(spawnedCliCleanups).toEqual([['agy', 'conversations', 'clean', '--yes', 'agy-old-1']])
      // All 3 archived sessions were purged with deferred vacuum, and active session was left untouched
      expect(purgeCalls).toEqual([
        { id: 'session-old-codex-1', vacuum: false },
        { id: 'session-old-codex-2', vacuum: false },
        { id: 'session-old-agy-1', vacuum: false },
      ])
      expect([...stored]).toEqual(['session-active-keep'])
    } finally {
      await handle.stop()
    }
  })
})

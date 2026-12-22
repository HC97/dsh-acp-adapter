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

function fakeCliSubprocessSeam(recordedArgvs: string[][], exitCode = 0): SubprocessSeam {
  return {
    localExecution: true,
    resolveExecutable: async (command) => command,
    spawn: (spec) => {
      recordedArgvs.push([...spec.argv])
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
    const stop = installArchiveSessionCleanup(ctx, {
      sidecar: {
        readArchiveTarget: async (id) => targets.get(id),
        purgeSession,
      },
      isEnabled: () => enabled,
      getProfile: (id) => profiles[id],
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
      await vi.waitFor(() => expect(purgeSession).toHaveBeenCalledWith('session-codex'))
      expect(codexAdapter.archiveAndDeleteSession).toHaveBeenCalledTimes(1)
      expect(spawned).toEqual([])

      // 3. Enabled: archiving cold Antigravity session with cached non-delete probe skips ACP spawn and uses agy conversations clean
      await ctx.parallel('workspace/session-archived', { sessionId: 'session-agy' as SessionId })
      await vi.waitFor(() => expect(purgeSession).toHaveBeenCalledWith('session-agy'))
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
      await stop()
    }
  })
})

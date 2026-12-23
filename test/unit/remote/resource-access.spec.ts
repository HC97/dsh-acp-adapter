import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteAccessAction, RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { AccountUsageService } from '../../../src/remote/account/service.ts'
import { AcpRemoteService, type AcpRemoteServiceDeps } from '../../../src/remote/service.ts'
import { AcpNativeForkError } from '../../../src/domain/session/native-fork-error.ts'

// Exercise the exact published Host dispatch and principal implementation,
// without depending on generated plugin artifacts or starting an HTTP server.
const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const Registry = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-typert-registry')).href)
const Access = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-api-remote-access')).href)
const Gateway = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-api-gateway')).href)
const Connection = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-client-connection')).href)

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'acp-resource-test': { readonly kind: 'acp-resource-test' }
  }
}

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()))
})

const actions: readonly RemoteAccessAction[] = [
  'dshAcp/createdAgentSessions',
  'dshAcp/health',
  'dshAcp/accountUsage',
  'dshAcp/storageUsage',
  'dshAcp/scheduleStorageCompaction',
  'dshAcp/handoff',
  'dshAcp/projectedSubagentIds',
  'dshAcp/backendOf',
  'dshAcp/registerNativeFork',
  'dshAcp/nativeForkScope',
  'dshAcp/nativeForkUnsupported',
  'dshAcp/retryModelSwitchInput',
  'dshAcp/confirmUnsentModel',
]

async function fixture(
  options: {
    reviewer?: Pick<AcpRemoteServiceDeps, 'registry' | 'subprocess'>
    storage?: AcpRemoteServiceDeps['storage']
    ownedSessionReadGate?: AcpRemoteServiceDeps['ownedSessionReadGate']
    agentSessionControl?: AcpRemoteServiceDeps['agentSessionControl']
  } = {},
) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Registry.default)
  await ctx.plugin(Access.default)
  await ctx.plugin(Gateway.default)
  ctx.typert.resources.register('session', { field: 'sessionId' })
  let held: readonly RemoteAccessBinding[] = []
  const bindings = vi.fn(() => held)
  ctx.remoteAccess.registerPolicy('acp-resource-test', { bindings })
  const backend = vi.fn(async () => 'acp-test')
  const nativeFork = vi.fn(async () => {})
  const retryModelSwitchInput = vi.fn<NonNullable<AcpRemoteServiceDeps['retryModelSwitchInput']>>(async () => {})
  const handoff = vi.fn<NonNullable<AcpRemoteServiceDeps['handoff']>>(async (_id, _command, authorize) => {
    authorize('destination')
    return null
  })
  const nativeForkUnsupported = vi.fn(async () => true)
  const nativeForkScope = vi.fn(() => '11111111-1111-4111-8111-111111111111')
  new AcpRemoteService(ctx, {
    ...(options.storage && { storage: options.storage }),
    createdSessions: () => [{ sessionId: 'member', agent: 'codex', model: 'target' }],
    registry: { agents: () => new Map(), probeCacheFor: () => undefined },
    ...options.reviewer,
    nativeFork,
    retryModelSwitchInput,
    handoff,
    nativeForkScope,
    nativeForkUnsupported,
    ...(options.agentSessionControl && { agentSessionControl: options.agentSessionControl }),
    checkExecutable: async () => true,
    queryVersion: async () => null,
    ownedSessionReadGate: options.ownedSessionReadGate ?? (async () => true),
    projectedSubagentIds: async () => ['lead', 'member', 'other'],
    listLiveSessions: () =>
      ['lead', 'member', 'other'].map((sessionId) => ({
        sessionId,
        continuity: { status: 'ok', cause: null, detail: null },
      })),
    backendFacts: { readBindingProvider: backend, peekHeaderProvider: backend, hasLiveAgent: () => true },
  })
  const owner: PeerScope = new Connection.Peer(ctx, { principal: { kind: 'owner' } })
  const restricted: PeerScope = new Connection.Peer(ctx, { principal: { kind: 'acp-resource-test' } })
  const hold = (sessions: readonly string[], global = false, sessionActions = actions, globalActions = actions) => {
    held = [
      ...sessions.map((id): RemoteAccessBinding => ({
        role: { name: 'acp-test-session', resource: 'session', actions: sessionActions },
        resource: { kind: 'session', id: SessionId(id) },
      })),
      ...(global
        ? [
            {
              role: { name: 'acp-test-global', resource: 'global' as const, actions: globalActions },
              resource: { kind: 'global' as const },
            },
          ]
        : []),
    ]
  }
  const call = (peer: PeerScope, method: string, args: Record<string, unknown> = {}) =>
    ctx.typertGateway.invoke({ peer, namespace: 'dshAcp', method, args })
  return {
    ctx,
    owner,
    restricted,
    hold,
    call,
    backend,
    bindings,
    retryModelSwitchInput,
    handoff,
    nativeFork,
    nativeForkScope,
    nativeForkUnsupported,
  }
}

describe('ACP resources through the published Gateway and Peer', () => {
  it('keeps local account information behind global Host settings management', async () => {
    const h = await fixture()
    const args = { agentId: 'devin' }
    h.hold(['reader'])
    await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'remote-access/denied' })
    h.hold([], true)
    await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    await expect(h.call(h.owner, 'accountUsage', args)).resolves.toMatchObject({ status: 'unsupported' })
  })

  it('authorizes automatic quota reads before dispatch and keeps peeks passive', async () => {
    const h = await fixture()
    const args = { agentId: 'codex', refresh: false, peek: false, automatic: true }
    const read = vi.spyOn(AccountUsageService.prototype, 'read').mockResolvedValue({
      status: 'available',
      provider: 'codex',
      checkedAt: null,
      plan: null,
      credits: null,
      windows: [],
    })
    try {
      h.hold([], true, [], ['settings/mutate'])
      await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'remote-access/denied' })
      h.hold([], true, [], ['dshAcp/accountUsage'])
      await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(read).not.toHaveBeenCalled()
      h.hold([], true, [], ['settings/mutate', 'dshAcp/accountUsage'])
      await h.call(h.restricted, 'accountUsage', args)
      expect(read).toHaveBeenCalledExactlyOnceWith('codex', false, false, true, expect.any(Function), false)
      await h.call(h.restricted, 'accountUsage', { ...args, peek: true })
      expect(read).toHaveBeenLastCalledWith('codex', false, true)
      await h.call(h.restricted, 'accountUsage', { agentId: 'codex', refresh: true })
      expect(read).toHaveBeenLastCalledWith('codex', true, false, false, expect.any(Function), false)
      await h.call(h.restricted, 'accountUsage', { agentId: 'codex', refresh: true, allowPeer: true })
      expect(read).toHaveBeenLastCalledWith('codex', true, false, false, expect.any(Function), true)
    } finally {
      read.mockRestore()
    }
  })

  it.each(['dshAcp/accountUsage', 'settings/mutate'] as const)(
    'withdraws account data if the caller loses %s while awaiting a response',
    async (revoked) => {
      const h = await fixture()
      const access = ['dshAcp/accountUsage', 'settings/mutate'] as const
      h.hold([], true, [], access)
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const read = vi.spyOn(AccountUsageService.prototype, 'read').mockImplementation(async () => {
        started.resolve()
        await finish.promise
        return { provider: 'codex', status: 'ready', checkedAt: 1, plan: 'Team', credits: '0', windows: [] }
      })
      const call = h.call(h.restricted, 'accountUsage', { agentId: 'codex', refresh: false, peek: true })
      await started.promise
      h.hold(
        [],
        true,
        [],
        access.filter((action) => action !== revoked),
      )
      finish.resolve()
      await expect(call).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(read).toHaveBeenCalledExactlyOnceWith('codex', false, true)
      read.mockRestore()
    },
  )
  it('requires global settings management before observing or scheduling storage maintenance', async () => {
    const view = { bytes: 4096, reclaimedBytes: 0, state: 'idle' as const }
    const storage = { status: vi.fn(() => view), schedule: vi.fn(() => ({ ...view, state: 'scheduled' as const })) }
    const h = await fixture({ storage })
    h.hold([], true)
    for (const [method, args] of [
      ['storageUsage', {}],
      ['scheduleStorageCompaction', { enabled: true }],
    ] as const)
      await expect(h.call(h.restricted, method, args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(storage.status).not.toHaveBeenCalled()
    expect(storage.schedule).not.toHaveBeenCalled()
    await expect(h.call(h.owner, 'storageUsage')).resolves.toEqual(view)
    await expect(h.call(h.owner, 'scheduleStorageCompaction', { enabled: true })).resolves.toMatchObject({
      state: 'scheduled',
    })
  })

  it('shares cached status while keeping launch settings and active checks with settings managers', async () => {
    const profile = {
      name: 'Worker',
      command: 'local-worker',
      args: ['private-argument'],
      loginHint: 'local help',
      env: {},
    }
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const listModels = vi.fn(async () => {
      started.resolve()
      await finish.promise
      return []
    })
    const invalidateProbe = vi.fn()
    const h = await fixture({
      reviewer: {
        subprocess: { ok: true, seam: { localExecution: true, spawn: vi.fn(), resolveExecutable: vi.fn() } },
        registry: {
          agents: () => new Map([['work', profile]]),
          probeCacheFor: () => ({ invalidateProbe, listModels, probeSnapshot: () => undefined }),
        },
      },
    })
    const privateCheck = { request: { agentId: 'work', recheck: true } }
    h.hold([], true)
    await expect(h.call(h.restricted, 'health')).resolves.toMatchObject({
      providers: [{ id: 'work', name: 'Worker', command: '', args: [], loginHint: null }],
    })
    await expect(h.call(h.owner, 'health')).resolves.toMatchObject({
      providers: [{ command: 'local-worker', args: ['private-argument'], loginHint: 'local help' }],
    })
    await expect(h.call(h.restricted, 'health', privateCheck)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(listModels).not.toHaveBeenCalled()
    expect(invalidateProbe).not.toHaveBeenCalled()
    h.hold([], true, [], ['dshAcp/health', 'settings/mutate'])
    const pending = h.call(h.restricted, 'health', privateCheck)
    await started.promise
    h.hold([], true)
    finish.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(listModels).toHaveBeenCalledOnce()
  })

  it('clears first-turn settings only with the current grants and live request signal', async () => {
    const request = new AbortController()
    let beforeCommit = () => {}
    const applied: number[] = []
    const h = await fixture({
      agentSessionControl: () => ({
        agentSessionSnapshot: vi.fn(),
        setAgentSessionOption: vi.fn(),
        setFirstTurnOption: (_sessionId, choice, authorized, revision) => {
          expect(choice).toBeNull()
          expect(authorized()).toBe(true)
          beforeCommit()
          if (!authorized()) throw new Error('Authorization expired')
          applied.push(revision!)
          return {} as never
        },
      }),
    })
    const session = { id: SessionId('first') }
    h.ctx.provide('sessions', { get: () => session, flush: async () => true })
    const args = { target: { sessionId: 'first', provider: 'acp-test', preselectionRevision: 3 } }
    const clear = () =>
      h.ctx.typertGateway.invoke({
        peer: h.restricted,
        namespace: 'dshAcp',
        method: 'clearAgentPreselection',
        args,
        signal: request.signal,
      })
    const clearOnly = [...actions, 'dshAcp/clearAgentPreselection'] as const
    const both = [...clearOnly, 'dshAcp/setAgentSessionOption'] as const
    h.hold(['first'], false, clearOnly)
    await expect(clear()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['first'], false, both)
    await clear()
    beforeCommit = () =>
      h.hold(
        ['first'],
        false,
        both.filter((action) => action !== 'dshAcp/clearAgentPreselection'),
      )
    await expect(clear()).rejects.toThrow()
    h.hold(['first'], false, both)
    beforeCommit = () => request.abort()
    await expect(clear()).rejects.toThrow()
    expect(applied).toEqual([3])
  })

  it('requires independent creation authority and permission to use both ends of a handoff', async () => {
    const h = await fixture()
    const args = { sessionId: 'original', command: { kind: 'status' } }
    const grant = [...actions, 'session/prompt', 'session/events', 'session/selectModel'] as const
    h.hold(['original', 'destination'], false, grant)
    await expect(h.call(h.restricted, 'handoff', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.handoff).not.toHaveBeenCalled()
    h.hold(['original'], true, grant, ['session/create'])
    await expect(h.call(h.restricted, 'handoff', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['original', 'destination'], true, grant, ['session/create'])
    await expect(h.call(h.restricted, 'handoff', args)).resolves.toBeNull()
    await expect(h.call(h.owner, 'handoff', args)).resolves.toBeNull()
  })

  it('requires both retry and native prompt grants on the same session and passes the actual caller', async () => {
    const h = await fixture()
    const args = { sessionId: 'original', failureSeq: 17 }
    h.hold(['different'], false, [...actions, 'session/prompt'])
    await expect(h.call(h.restricted, 'retryModelSwitchInput', args)).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    h.hold(['original'])
    await expect(h.call(h.restricted, 'retryModelSwitchInput', args)).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    expect(h.retryModelSwitchInput).not.toHaveBeenCalled()
    h.hold(['original'], false, [...actions, 'session/prompt'])
    await h.call(h.restricted, 'retryModelSwitchInput', args)
    expect(h.retryModelSwitchInput).toHaveBeenCalledWith(
      'original',
      17,
      { kind: 'acp-resource-test' },
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
      { only: false, allowed: expect.any(Function) },
    )
    const destination = { provider: 'acp-test', model: 'chosen' }
    await h.call(h.restricted, 'retryModelSwitchInput', {
      sessionId: args.sessionId,
      failureSeq: { failureSeq: args.failureSeq, ...destination },
    })
    expect(h.retryModelSwitchInput.mock.lastCall![6].expected).toEqual(destination)
    const canConfirm = h.retryModelSwitchInput.mock.lastCall![5]!
    expect(canConfirm()).toBe(false)
    h.hold(['original'], false, [...actions, 'session/prompt', 'session/selectModel'])
    expect(canConfirm()).toBe(false)
    h.hold(['original'], false, [...actions, 'session/prompt', 'dshAcp/setAgentSessionOption'])
    expect(canConfirm()).toBe(false)
    h.hold(['original'], false, [...actions, 'session/prompt', 'session/selectModel', 'dshAcp/setAgentSessionOption'])
    expect(canConfirm()).toBe(true)
    h.hold(['different'], false, [...actions, 'session/prompt', 'session/selectModel', 'dshAcp/setAgentSessionOption'])
    expect(canConfirm()).toBe(false)
    await h.call(h.owner, 'retryModelSwitchInput', args)
    expect(h.retryModelSwitchInput).toHaveBeenLastCalledWith(
      'original',
      17,
      undefined,
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
      { only: false, allowed: expect.any(Function) },
    )
  })

  it('requires model, reconnect and delivery rights on the original session for a no-send confirmation', async () => {
    const h = await fixture()
    const args = { sessionId: 'original', failureSeq: 17 }
    const grants = [
      ...actions,
      'session/prompt',
      'session/selectModel',
      'dshAcp/setAgentSessionOption',
      'dshAcp/retryOriginal',
    ] as const
    for (const missing of [
      'session/prompt',
      'session/selectModel',
      'dshAcp/retryModelSwitchInput',
      'dshAcp/setAgentSessionOption',
      'dshAcp/retryOriginal',
    ]) {
      h.hold(
        ['original'],
        false,
        grants.filter((action) => action !== missing),
      )
      await expect(h.call(h.restricted, 'confirmUnsentModel', args)).rejects.toMatchObject({
        code: 'dsh-acp/user-rejected',
      })
    }
    expect(h.retryModelSwitchInput).not.toHaveBeenCalled()
    h.hold(['original'], false, grants)
    await h.call(h.restricted, 'confirmUnsentModel', args)
    const call = h.retryModelSwitchInput.mock.lastCall!
    expect(call[6].only).toBe(true)
    expect(call[3]()).toBe(true)
    h.hold(['different'], false, grants)
    expect(call[3]()).toBe(false)
    expect(call[6].allowed()).toBe(false)
  })

  it('gates the stable fork journal scope by source access and reports initialization failure', async () => {
    const h = await fixture()
    await expect(h.call(h.restricted, 'nativeForkScope', { sessionId: 'source' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    expect(h.nativeForkScope).not.toHaveBeenCalled()
    h.hold(['source'])
    await expect(h.call(h.restricted, 'nativeForkScope', { sessionId: 'source' })).resolves.toBe(
      '11111111-1111-4111-8111-111111111111',
    )
    h.nativeForkScope.mockImplementation(() => {
      throw new Error('storage unavailable')
    })
    await expect(h.call(h.restricted, 'nativeForkScope', { sessionId: 'source' })).rejects.toMatchObject({
      code: 'dsh-acp/native-fork-scope-unavailable',
      details: { sessionId: 'source' },
    })
  })

  it('consults live fork evidence only for an authorized native fork and rechecks a withdrawn grant', async () => {
    const h = await fixture()
    const args = { sessionId: 'source', atSeq: 8, scope: '11111111-1111-4111-8111-111111111111' }
    const check = () => h.call(h.restricted, 'nativeForkUnsupported', args)
    h.hold(['another-session'], false, [...actions, 'session/fork'])
    await expect(check()).rejects.toMatchObject({ code: 'remote-access/denied' })
    h.hold(['source'])
    await expect(check()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.nativeForkUnsupported).not.toHaveBeenCalled()
    h.hold(['source'], false, [...actions, 'session/fork'])
    await expect(check()).resolves.toBe(true)
    h.nativeForkUnsupported.mockImplementationOnce(async () => {
      h.hold(['source'])
      return true
    })
    await expect(check()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['source'], false, [...actions, 'session/fork'])
    h.nativeForkScope.mockReturnValue('22222222-2222-4222-8222-222222222222')
    await expect(check()).rejects.toMatchObject({ code: 'dsh-acp/native-fork-scope-unavailable' })
  })

  it('preserves typed fork refusal details through the real Gateway', async () => {
    const h = await fixture()
    h.hold(['source', 'child'])
    h.nativeFork.mockRejectedValueOnce(new AcpNativeForkError('child-changed', 'child has new activity'))
    await expect(
      h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 7 }),
    ).rejects.toMatchObject({
      code: 'dsh-acp/native-fork-rejected',
      details: { sessionId: 'child', sourceSessionId: 'source', atSeq: 7, reason: 'child-changed' },
    })
  })
  it('requires access to both the source and child before accepting fork provenance', async () => {
    const h = await fixture()
    for (const allowed of [['source'], ['child'], []]) {
      h.hold(allowed)
      await expect(
        h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 7 }),
      ).rejects.toMatchObject({ code: 'remote-access/denied' })
      expect(h.nativeFork).not.toHaveBeenCalled()
    }
    h.hold(['source', 'child'])
    await h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 7 })
    expect(h.nativeFork).toHaveBeenCalledExactlyOnceWith('child', 'source', 7)
  })
  it('only links independent chats visible to this source session reader', async () => {
    const h = await fixture()
    h.hold(['lead'])
    await expect(h.call(h.restricted, 'createdAgentSessions', { source: 'lead' })).resolves.toEqual([])
    h.hold(['member'])
    await expect(h.call(h.restricted, 'createdAgentSessions', { source: 'lead' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    h.hold(['lead', 'member'])
    await expect(h.call(h.restricted, 'createdAgentSessions', { source: 'lead' })).resolves.toEqual([
      { sessionId: 'member', agent: 'codex', model: 'target' },
    ])
  })

  it('keeps owner defaults and complete discovery without consulting non-owner policies', async () => {
    const h = await fixture()
    await expect(h.call(h.owner, 'projectedSubagentIds')).resolves.toEqual({ sessionIds: ['lead', 'member', 'other'] })
    await expect(h.call(h.owner, 'health')).resolves.toMatchObject({
      liveSessions: [{ sessionId: 'lead' }, { sessionId: 'member' }, { sessionId: 'other' }],
    })
    expect(h.bindings).not.toHaveBeenCalled()
  })

  it('filters session identities inside global discoveries by the actual caller and current bindings', async () => {
    const h = await fixture()
    h.hold(['member'], true)
    await expect(h.call(h.restricted, 'projectedSubagentIds')).resolves.toEqual({ sessionIds: ['member'] })
    await expect(h.call(h.restricted, 'health')).resolves.toMatchObject({ liveSessions: [{ sessionId: 'member' }] })
    h.hold([], true)
    await expect(h.call(h.restricted, 'projectedSubagentIds')).resolves.toEqual({ sessionIds: [] })
    await expect(h.call(h.restricted, 'health')).resolves.toMatchObject({ liveSessions: [] })
  })

  it('uses the native default sessionId resource for ordinary ACP reads before opening backend facts', async () => {
    const h = await fixture()
    h.hold(['member'])
    await expect(h.call(h.restricted, 'backendOf', { sessionId: 'member' })).resolves.toEqual({
      state: 'established',
      provider: 'acp-test',
      acpBinding: true,
    })
    await expect(h.call(h.restricted, 'backendOf', { sessionId: 'other' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    expect(h.backend).toHaveBeenCalledOnce()
  })
})

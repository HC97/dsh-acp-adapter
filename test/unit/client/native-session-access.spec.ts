import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { observeHandoffAccess, sessionAccess } from '../../../src/client/coordinator/native-session-access.ts'
import {
  readDefaultAgentPreset,
  sourcePresetUnavailable,
} from '../../../src/client/coordinator/native-session-navigation.ts'

it('remounts only after the new source and destination both grant access', () => {
  let source = 'first'
  let sync = () => {}
  const unsubscribe = vi.fn()
  const drafts = {
    subscribe: (next: () => void) => {
      sync = next
      return unsubscribe
    },
    draftDestinations: () => ['target'],
    get: () => ({ sourceSessionId: source }),
  }
  const release = vi.fn()
  const mount = vi.fn(() => release)
  const grants: string[] = []
  const access = {
    whenResourceAccess: (kind: string, id: string, action: string, activate: () => () => void) => {
      grants.push([kind, id, action].join('/'))
      return id === 'second' ? () => {} : activate()
    },
  }
  const stop = observeHandoffAccess({ get: () => access } as never, drafts, mount)
  sync()
  expect(grants).toEqual([
    'session/target/dshAcp/handoff',
    'session/first/session/events',
    'session/target/session/events',
  ])
  expect(mount).toHaveBeenCalledExactlyOnceWith('target')
  source = 'second'
  sync()
  expect(release).toHaveBeenCalledOnce()
  expect(grants.at(-1)).toBe('session/second/session/events')
  expect(mount).toHaveBeenCalledOnce()
  stop()
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
})

it('keeps access closed on missing client services and reads a remounted preset registry afresh', async () => {
  let service: unknown
  const ctx = { get: () => service } as never
  expect(sessionAccess(ctx, 'child', 'session/list')).toBeUndefined()
  expect(await sourcePresetUnavailable(ctx, 'old')).toBe(false)
  service = { list: async () => ({ ok: true, value: { presets: [{ id: 'standard', isDefault: true }] } }) }
  expect(await readDefaultAgentPreset(ctx)).toBe('standard')
  expect(await sourcePresetUnavailable(ctx, 'old')).toBe(true)
  service = {
    list: async () => {
      throw new Error('offline')
    },
  }
  expect(await readDefaultAgentPreset(ctx)).toBeUndefined()
})

it('ignores grants and preset lists until the real Cordis provider becomes active', async () => {
  const ctx = new Context()
  const ready = Promise.withResolvers<void>()
  const loading = Promise.withResolvers<void>()
  const mounted = ctx.plugin(async (child) => {
    child.provide('remoteAccess', { source: () => ({ getSnapshot: () => true }) } as never)
    child.provide('remote.agentPresets', {
      list: async () => ({ ok: true, value: { presets: [{ id: 'standard', isDefault: true }] } }),
    } as never)
    loading.resolve()
    await ready.promise
  })
  try {
    await loading.promise
    expect(ctx.get('remoteAccess', false)).toBeDefined()
    expect(sessionAccess(ctx, 'target', 'session/follow')).toBeUndefined()
    expect(await readDefaultAgentPreset(ctx)).toBeUndefined()
    ready.resolve()
    await mounted
    expect(sessionAccess(ctx, 'target', 'session/follow')?.getSnapshot()).toBe(true)
    expect(await readDefaultAgentPreset(ctx)).toBe('standard')
  } finally {
    ready.resolve()
    await ctx.fiber.dispose()
  }
})

it('does not read a grant retained by a provider that has begun to unload', async () => {
  const root = new Context()
  const cleanup = Promise.withResolvers<void>()
  const consumer = Promise.withResolvers<Context>()
  const provider = await root.plugin((child) => {
    child.provide('remoteAccess', { source: () => ({ getSnapshot: () => true }) } as never)
  })
  await root.inject(['remoteAccess'], (ctx) => {
    consumer.resolve(ctx)
    return () => cleanup.promise
  })
  const ctx = await consumer.promise
  const stopping = provider.dispose()
  try {
    await Promise.resolve()
    expect(ctx.get('remoteAccess', false)).toBeDefined()
    expect(sessionAccess(ctx, 'target', 'session/follow')).toBeUndefined()
  } finally {
    cleanup.resolve()
    await stopping
    await root.fiber.dispose()
  }
})

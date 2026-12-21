import { createElement as h } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useMemo: <T>(factory: () => T) => factory(),
    useEffect: () => undefined,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === 'function' ? (initial as () => T)() : initial,
      vi.fn(),
    ],
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})

import { NativeTeamOptionGuard } from '../../../src/client/ui/native-team-option-guard.ts'

function renderGuard(options: {
  providers: string[]
  modelSelection?: {
    next?: { provider: string; model: string } | null
    lastUsed?: { provider: string; model: string } | null
  } | null
  acpExecution?: { ownModelRequest?: 'acp' | 'native' } | null
  agentTeam?: { enabled?: boolean } | null
}) {
  const Native = () => h('div', null, 'native-team-option')
  const routes = {
    store: {
      subscribe: () => () => {},
      getSnapshot: () => ({ providers: options.providers, historicalProviders: [] }),
    },
  }
  const defaults = {
    getDefaultProvider: async () => undefined,
    watchDefaultProvider: () => () => {},
  }
  const nativeProps = {
    useProjection: (key: string) => {
      if (key === 'modelSelection') return options.modelSelection ?? null
      if (key === 'acpExecution') return options.acpExecution ?? null
      if (key === 'agentTeam') return options.agentTeam ?? null
      return null
    },
  }
  return NativeTeamOptionGuard({
    Native: Native as never,
    nativeProps: nativeProps as never,
    routes: routes as never,
    defaults,
  })
}

describe('NativeTeamOptionGuard', () => {
  it('hides the native agent-team option on an ACP route when agentTeam is not enabled', () => {
    const out = renderGuard({
      providers: ['acp-codex'],
      modelSelection: { next: { provider: 'acp-codex', model: 'm' }, lastUsed: null },
      agentTeam: { enabled: false },
    })
    expect(out).toBeNull()
  })

  it('keeps the native agent-team option on a native DSH model route', () => {
    const out = renderGuard({
      providers: ['acp-codex'],
      modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat' }, lastUsed: null },
      agentTeam: { enabled: false },
    })
    expect(out).not.toBeNull()
  })

  it('keeps the native agent-team option if agentTeam is already enabled on the session', () => {
    const out = renderGuard({
      providers: ['acp-codex'],
      modelSelection: { next: { provider: 'acp-codex', model: 'm' }, lastUsed: null },
      agentTeam: { enabled: true },
    })
    expect(out).not.toBeNull()
  })
})

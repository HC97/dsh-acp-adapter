import { createElement as h, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  installAcpTrajectoryNotice,
  type AcpTrajectoryNoticeDependencies,
  type RouteOwnershipSnapshot,
} from '../../../src/client/ui/AcpTrajectoryNotice.ts'
import { zh, type AcpLocaleKey } from '../../../src/client/ui/locales.ts'

type ElementLike = ReactElement<Record<string, unknown>>

function formatZh(key: AcpLocaleKey, params?: Record<string, string | number>): string {
  let text = zh[key]
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

function mountTrajectory(deps: AcpTrajectoryNoticeDependencies) {
  const slots = new SlotCore()
  const releases: Array<() => void> = [
    slots.register(
      { name: 'root', children: { 'conversation.view': { kind: 'list', scope: 'session' } } } as never,
      (() => null) as never,
    ),
  ]
  const NativeTrajectory = (props: Record<string, unknown>) => h('native-trajectory', props)
  releases.push(
    slots.register(
      {
        name: 'conversation.view',
        id: 'trajectory',
        module: '@deepseek-ai/dsh-client-ui-trajectory',
      } as never,
      NativeTrajectory as never,
    ),
  )
  // Unrelated conversation view must stay untouched.
  const NativeChat = (props: Record<string, unknown>) => h('native-chat', props)
  releases.push(
    slots.register(
      {
        name: 'conversation.view',
        id: 'chat',
        module: '@deepseek-ai/dsh-client-ui-chat',
      } as never,
      NativeChat as never,
    ),
  )

  const pluginReleases: Array<() => void> = []

  installAcpTrajectoryNotice(
    {
      locale: { bind: () => formatZh },
      slots: {
        entries: slots.entries.bind(slots),
        entriesOfSlot: slots.entriesOfSlot.bind(slots),
        subscribe: slots.subscribe.bind(slots),
        register: slots.register.bind(slots),
        registerFactory: slots.registerFactory,
        inject: (_name: string, setup: () => () => void) => {
          pluginReleases.push(setup())
        },
      },
    } as never,
    deps,
  )

  const renderTrajectory = (options: {
    sessionId: string
    modelSelection?: unknown
    acpExecution?: unknown
  }): ElementLike => {
    const entry = slots.entriesOfSlot('conversation.view').find((row) => row.options.id === 'trajectory')!
    const useProjection = (key: string, selector?: (value: unknown) => unknown) => {
      const value =
        key === 'modelSelection' ? options.modelSelection : key === 'acpExecution' ? options.acpExecution : undefined
      return selector === undefined ? value : selector(value)
    }
    const wrapper = (entry.component as (props: unknown) => ElementLike)({
      sessionId: options.sessionId,
      useProjection,
      extraProp: 'preserved',
    })
    return (wrapper.type as (props: unknown) => ElementLike)(wrapper.props)
  }

  return {
    slots,
    NativeTrajectory,
    NativeChat,
    renderTrajectory,
    disposeNotice: () =>
      pluginReleases
        .splice(0)
        .reverse()
        .forEach((release) => release()),
    dispose: () => {
      pluginReleases
        .splice(0)
        .reverse()
        .forEach((release) => release())
      releases
        .splice(0)
        .reverse()
        .forEach((release) => release())
    },
  }
}

describe('AcpTrajectoryNotice', () => {
  it('returns the native Trajectory view directly without extra DOM wrappers for non-ACP sessions', () => {
    const routes = createSnapshotStore<RouteOwnershipSnapshot>({
      providers: ['acp-antigravity'],
      historicalProviders: [],
    })
    const openAudit = vi.fn()
    const app = mountTrajectory({
      routeOwnership: routes,
      getDefaultSelection: async () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      watchDefaultProvider: () => () => {},
      openAudit,
    })
    try {
      const chatEntry = app.slots.entriesOfSlot('conversation.view').find((row) => row.options.id === 'chat')!
      expect(chatEntry.component).toBe(app.NativeChat)

      const rendered = app.renderTrajectory({
        sessionId: 'native-session',
        modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat' }, lastUsed: null },
        acpExecution: { ownModelRequest: 'native' },
      })
      expect(rendered.type).toBe(app.NativeTrajectory)
      expect(rendered.props.sessionId).toBe('native-session')
      expect(rendered.props.extraProp).toBe('preserved')
      expect(openAudit).not.toHaveBeenCalled()

      app.disposeNotice()
      const restored = app.slots.entriesOfSlot('conversation.view').find((row) => row.options.id === 'trajectory')!
      expect(restored.component).toBe(app.NativeTrajectory)
    } finally {
      app.dispose()
    }
  })

  it('renders the ACP guidance bar above the native Trajectory view and wires the troubleshooting action', () => {
    const routes = createSnapshotStore<RouteOwnershipSnapshot>({
      providers: ['acp-antigravity'],
      historicalProviders: ['acp-retired'],
    })
    const openAudit = vi.fn()
    const app = mountTrajectory({
      routeOwnership: routes,
      getDefaultSelection: async () => ({ provider: 'acp-antigravity', model: 'gemini' }),
      watchDefaultProvider: () => () => {},
      openAudit,
      canOpenAudit: (sessionId) => sessionId === 'acp-session-1',
    })
    try {
      const rendered = app.renderTrajectory({
        sessionId: 'acp-session-1',
        modelSelection: { next: { provider: 'acp-antigravity', model: 'gemini' }, lastUsed: null },
      })
      expect(rendered.type).toBe('div')
      expect(rendered.props['data-acp-trajectory-wrapper']).toBe('')
      const [notice, content] = rendered.props.children as [ElementLike, ElementLike]
      expect(notice.props.role).toBe('status')
      expect(notice.props['data-acp-trajectory-notice']).toBe('')
      const [textEl, buttonEl] = notice.props.children as [ElementLike, ElementLike]
      expect(textEl.props.children).toBe(zh.trajectoryAcpNotice)
      expect(buttonEl.type).toBe(Button)
      expect(buttonEl.props.children).toBe(zh.trajectoryOpenAudit)
      ;(buttonEl.props.onClick as () => void)()
      expect(openAudit).toHaveBeenCalledExactlyOnceWith('acp-session-1')

      const nativeEl = content.props.children as ElementLike
      expect(nativeEl.type).toBe(app.NativeTrajectory)
      expect(nativeEl.props.extraProp).toBe('preserved')

      // Historical ACP route with canOpenAudit=false still shows notice, omits audit button.
      const hiddenAction = app.renderTrajectory({
        sessionId: 'acp-session-2',
        modelSelection: { lastUsed: { provider: 'acp-retired', model: 'm' }, next: null },
      })
      expect(hiddenAction.props['data-acp-trajectory-wrapper']).toBe('')
      const [retiredNotice] = hiddenAction.props.children as [ElementLike, ElementLike]
      const [retiredText, retiredButton] = retiredNotice.props.children as [ElementLike, ElementLike | null]
      expect(retiredText.props.children).toBe(zh.trajectoryAcpNotice)
      expect(retiredButton).toBeNull()
    } finally {
      app.dispose()
    }
  })

  it('supports UseRouteOwnership hook and acpExecution projection fallback without openAudit', () => {
    const useRouteOwnership = <R>(selector: (routes: RouteOwnershipSnapshot) => R): R =>
      selector({ providers: [], historicalProviders: [] })
    const app = mountTrajectory({
      routeOwnership: useRouteOwnership,
      getDefaultSelection: async () => undefined,
      watchDefaultProvider: () => () => {},
    })
    try {
      const rendered = app.renderTrajectory({
        sessionId: 'acp-exec-session',
        modelSelection: { lastUsed: null, next: null },
        acpExecution: { ownModelRequest: 'acp' },
      })
      expect(rendered.props['data-acp-trajectory-wrapper']).toBe('')
      const [notice] = rendered.props.children as [ElementLike, ElementLike]
      const [textEl, buttonEl] = notice.props.children as [ElementLike, ElementLike | null]
      expect(textEl.props.children).toBe(zh.trajectoryAcpNotice)
      expect(buttonEl).toBeNull()
    } finally {
      app.dispose()
    }
  })
})

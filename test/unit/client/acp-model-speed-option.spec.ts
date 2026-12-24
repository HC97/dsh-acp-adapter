import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { AcpAgentSessionSnapshotView, AcpOwnedRoutesView } from '../../../src/contract/remote.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

const runtime = vi.hoisted(() => ({
  cursor: 0,
  emitSnapshot: true,
  cells: [] as unknown[],
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
  snapshot: null as AcpAgentSessionSnapshotView | null,
}))

vi.mock('react', () => ({
  Fragment: Symbol.for('react.fragment'),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...props, ...(children.length === 0 ? {} : { children }) },
  }),
  useState: (initial: unknown) => {
    const index = runtime.cursor++
    if (!(index in runtime.cells))
      runtime.cells[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [
      runtime.cells[index],
      (value: unknown) => {
        runtime.cells[index] =
          typeof value === 'function' ? (value as (prev: unknown) => unknown)(runtime.cells[index]) : value
      },
    ]
  },
  useRef: (initial: unknown) => {
    const index = runtime.cursor++
    if (!(index in runtime.cells)) runtime.cells[index] = { current: initial }
    return runtime.cells[index]
  },
  useEffect: (effect: () => (() => void) | undefined, deps: readonly unknown[]) => {
    const index = runtime.cursor++
    const prev = runtime.cells[index] as readonly unknown[] | undefined
    if (prev !== undefined && deps.every((value, i) => Object.is(value, prev[i]))) return
    runtime.cells[index] = deps
    runtime.effects.push(() => {
      runtime.cleanups.get(index)?.()
      const cleanup = effect()
      if (cleanup === undefined) runtime.cleanups.delete(index)
      else runtime.cleanups.set(index, cleanup)
    })
  },
}))

vi.mock('../../../src/client/data/agent-session-stream.ts', () => ({
  agentSessionStream: (
    _remote: unknown,
    _factory: unknown,
    _target: unknown,
    changed: (value: AcpAgentSessionSnapshotView | null) => void,
  ) => ({
    start: () => {
      if (runtime.emitSnapshot) changed(runtime.snapshot)
    },
    dispose: async () => {},
  }),
}))

import {
  AcpModelSpeedOption,
  AcpModelSpeedPane,
  installAcpModelSpeedOption,
  type AcpModelSpeedOptionProps,
  type AcpModelSpeedPaneProps,
} from '../../../src/client/ui/AcpModelSpeedOption.ts'

type Tree = { type: unknown; props: Record<string, unknown> & { children?: unknown } }

function makeT(dict: typeof en): AcpModelSpeedOptionProps['t'] {
  return ((key: keyof typeof en, params?: Record<string, unknown>): string => {
    let text: string = dict[key]
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, String(v))
    return text
  }) as AcpModelSpeedOptionProps['t']
}

function renderPass<P>(component: (props: P) => unknown, props: P): Tree | null {
  let out: Tree | null = null
  for (let pass = 0; pass < 2; pass++) {
    runtime.cursor = 0
    out = component(props) as Tree | null
    for (const effect of runtime.effects.splice(0)) effect()
  }
  return out
}

function codexSpeedSnapshot(
  currentValue: 'standard' | 'fast' = 'standard',
  preselection = false,
): AcpAgentSessionSnapshotView {
  return {
    sessionId: 's1',
    profileId: 'codex',
    agentRuntime: 'codex',
    freshness: preselection ? 'stale' : 'live',
    editable: true,
    ...(preselection ? { preselection: true as const, preselectionRevision: 3 } : {}),
    modes: null,
    currentModeId: null,
    contextUsage: null,
    note: null,
    configOptions: [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'gpt-5',
        options: [{ value: 'gpt-5', name: 'GPT-5' }],
      },
      {
        type: 'select',
        id: 'speed',
        name: 'Speed',
        category: 'model_config',
        currentValue,
        options: [
          { value: 'standard', name: 'Standard' },
          { value: 'fast', name: 'Fast' },
        ],
      },
    ],
  }
}

function baseProps(overrides: Partial<AcpModelSpeedOptionProps & AcpModelSpeedPaneProps> = {}) {
  const remote = {
    setAgentSessionOption: vi.fn(async () => ({ ok: true as const, value: codexSpeedSnapshot('fast') })),
  }
  const openPane = vi.fn()
  const dismiss = vi.fn()
  const reportFailure = vi.fn()
  const feedback = { report: vi.fn() }
  return {
    remote,
    openPane,
    dismiss,
    reportFailure,
    feedback,
    props: {
      sessionId: 's1' as AcpModelSpeedOptionProps['sessionId'],
      locked: false,
      openPane,
      dismiss,
      reportFailure,
      useProjection: (key: string) =>
        key === 'agentPreset'
          ? 'standard'
          : key === 'title'
            ? 'Test chat'
            : { lastUsed: { provider: 'acp-codex', model: 'gpt-5' }, next: { provider: 'acp-codex', model: 'gpt-5' } },
      useSession: (select: (state: { running: boolean }) => unknown) => select({ running: false }),
      useSessionAccess: () => true,
      useRouteOwnership: (select: (routes: AcpOwnedRoutesView) => unknown) =>
        select({ providers: ['acp-codex', 'acp-antigravity'], historicalProviders: [] }),
      getDefaultSelection: async () => ({ provider: 'acp-codex', model: 'gpt-5' }),
      watchDefaultProvider: () => () => {},
      remote: remote as never,
      streamFactory: {} as never,
      feedback,
      t: makeT(zh),
      ...overrides,
    } as AcpModelSpeedOptionProps & AcpModelSpeedPaneProps,
  }
}

beforeEach(() => {
  runtime.cursor = 0
  runtime.cells = []
  runtime.effects = []
  runtime.cleanups.clear()
  runtime.emitSnapshot = true
  runtime.snapshot = null
})

describe('AcpModelSpeedOption & AcpModelSpeedPane', () => {
  it('registers conversation.input.model.options (order 20) and conversation.input.model.pane', () => {
    const slots = new SlotCore()
    const root = slots.register(
      {
        name: 'root',
        children: {
          'conversation.input.model.options': { kind: 'list', scope: 'session' },
          'conversation.input.model.pane': { kind: 'keyed', scope: 'session' },
        },
      } as never,
      () => null,
    )
    const cleanups: (() => void)[] = []
    const ctx = {
      slots: Object.assign(slots, { inject: (_name: string, setup: () => () => void) => cleanups.push(setup()) }),
    }
    installAcpModelSpeedOption(ctx as never, {
      remote: {} as never,
      streamFactory: {} as never,
      routeOwnership: createSnapshotStore<AcpOwnedRoutesView>({ providers: [], historicalProviders: [] }),
      getDefaultSelection: async () => undefined,
      watchDefaultProvider: () => () => {},
    })
    const optEntries = slots.entriesOfSlot('conversation.input.model.options')
    const paneEntries = slots.entriesOfSlot('conversation.input.model.pane')
    expect(optEntries[0]).toMatchObject({
      locale: 'acpActivity',
      options: { id: 'acp-model-speed', order: 20 },
    })
    expect(paneEntries[0]).toMatchObject({
      locale: 'acpActivity',
      options: { key: 'acp-model-speed' },
    })
    for (const stop of cleanups.reverse()) stop()
    root()
  })

  it('returns null for non-ACP sessions and for ACP Agents without speed options (e.g. Antigravity)', () => {
    runtime.snapshot = codexSpeedSnapshot('fast')
    const native = baseProps({
      useProjection: (key: string) =>
        key === 'agentPreset' ? 'standard' : { lastUsed: { provider: 'deepseek', model: 'chat' } },
    })
    expect(renderPass(AcpModelSpeedOption, native.props)).toBeNull()

    runtime.cursor = 0
    runtime.cells = []
    runtime.snapshot = {
      sessionId: 's1',
      profileId: 'antigravity',
      freshness: 'live',
      editable: true,
      modes: [{ id: 'auto', name: 'Auto' }],
      currentModeId: 'auto',
      configOptions: [],
      contextUsage: null,
      note: null,
    }
    const agy = baseProps({
      useProjection: (key: string) =>
        key === 'agentPreset' ? 'standard' : { lastUsed: { provider: 'acp-antigravity', model: 'gemini' } },
    })
    expect(renderPass(AcpModelSpeedOption, agy.props)).toBeNull()
  })

  it('renders localized root menuitem row for Codex and opens detail pane on click', () => {
    runtime.snapshot = codexSpeedSnapshot('fast')
    const fixture = baseProps()
    const row = renderPass(AcpModelSpeedOption, fixture.props)!
    expect(row.type).toBe('button')
    expect(row.props).toMatchObject({
      type: 'button',
      role: 'menuitem',
      'data-model-menu-pane': 'acp-model-speed',
      disabled: false,
    })
    const children = row.props.children as Tree[]
    expect(children[0]!.props.children).toEqual([zh.speedOptionTitle])
    expect(children[1]!.props.children).toEqual([zh.speedChoiceFast])
    ;(row.props.onClick as () => void)()
    expect(fixture.openPane).toHaveBeenCalledExactlyOnceWith({
      key: 'acp-model-speed',
      title: zh.speedOptionTitle,
    })
  })

  it.each(['success', 'failure'])(
    'keeps a new model editable when the old speed write returns a late %s',
    async (outcome) => {
      runtime.snapshot = codexSpeedSnapshot('standard')
      const fixture = baseProps()
      const deferred = Promise.withResolvers<Awaited<ReturnType<typeof fixture.remote.setAgentSessionOption>>>()
      fixture.remote.setAgentSessionOption.mockReturnValueOnce(deferred.promise)
      const options = (props: typeof fixture.props) => renderPass(AcpModelSpeedPane, props)!.props.children as Tree[]
      ;(options(fixture.props)[1]!.props.onClick as () => void)()
      expect(options(fixture.props)[1]!.props.disabled).toBe(true)
      const next: typeof fixture.props = {
        ...fixture.props,
        useProjection: ((key: string) =>
          key === 'modelSelection'
            ? { next: { provider: 'acp-codex', model: 'gpt-5-next' } }
            : fixture.props.useProjection(key as never)) as typeof fixture.props.useProjection,
      }
      const updated = codexSpeedSnapshot('standard')
      runtime.snapshot = {
        ...updated,
        configOptions: updated.configOptions!.map((option) =>
          option.id === 'model' && option.type === 'select'
            ? { ...option, currentValue: 'gpt-5-next', options: [{ value: 'gpt-5-next', name: 'Next' }] }
            : option,
        ),
      }
      expect(options(next)[1]!.props.disabled).toBe(false)
      if (outcome === 'failure') {
        deferred.reject(new Error('OLD_SPEED_WRITE_FAILED'))
        await vi.waitFor(() => expect(fixture.feedback.report).toHaveBeenCalledOnce())
      } else {
        deferred.resolve({ ok: true, value: codexSpeedSnapshot('fast') })
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(fixture.feedback.report).not.toHaveBeenCalled()
      }
      // A remount reads the cached selection while its new stream is still connecting.
      for (const close of runtime.cleanups.values()) close()
      runtime.cleanups.clear()
      runtime.cells = []
      runtime.emitSnapshot = false
      expect(options(next)[0]!.props['aria-checked']).toBe(true)
      expect(fixture.reportFailure).not.toHaveBeenCalled()
      expect(fixture.dismiss).not.toHaveBeenCalled()
    },
  )

  it('renders menuitemradio options in detail pane, writes back exact protocol payload, and reports failure', async () => {
    runtime.snapshot = codexSpeedSnapshot('standard')
    const fixture = baseProps()
    const pane = renderPass(AcpModelSpeedPane, fixture.props)!
    const options = pane.props.children as Tree[]
    expect(options).toHaveLength(2)
    expect(options[0]!.props).toMatchObject({ role: 'menuitemradio', 'aria-checked': true })
    expect(options[1]!.props).toMatchObject({ role: 'menuitemradio', 'aria-checked': false })

    ;(options[1]!.props.onClick as () => void)()
    await vi.waitFor(() => expect(fixture.dismiss).toHaveBeenCalledOnce())
    expect(fixture.remote.setAgentSessionOption).toHaveBeenCalledWith(
      's1',
      { kind: 'config', id: 'speed', value: 'fast' },
      undefined,
    )

    // Preselection write failure reports via reportFailure and keeps pane open.
    runtime.cursor = 0
    runtime.cells = []
    runtime.snapshot = codexSpeedSnapshot('standard', true)
    const failing = baseProps({ t: makeT(en) })
    failing.remote.setAgentSessionOption.mockResolvedValueOnce({
      ok: false as never,
      error: { message: 'ACP_SPEED_FAILED' },
    } as never)
    const failPane = renderPass(AcpModelSpeedPane, failing.props)!
    const failOptions = failPane.props.children as Tree[]
    ;(failOptions[1]!.props.onClick as () => void)()
    await vi.waitFor(() => expect(failing.reportFailure).toHaveBeenCalledOnce())
    expect(failing.remote.setAgentSessionOption).toHaveBeenCalledWith(
      { sessionId: 's1', provider: 'acp-codex', preselectionRevision: 3 },
      { kind: 'config', id: 'speed', value: 'fast' },
      expect.any(AbortSignal),
    )
    expect(failing.feedback.report).not.toHaveBeenCalled()
    expect(failing.reportFailure.mock.calls[0]?.[0]).toContain('ACP_SPEED_FAILED')
    expect(failing.dismiss).not.toHaveBeenCalled()
  })
})

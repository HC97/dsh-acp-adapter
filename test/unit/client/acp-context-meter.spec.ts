import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { AcpAgentSessionSnapshotView, AcpOwnedRoutesView } from '../../../src/contract/remote.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

const runtime = vi.hoisted(() => ({
  cursor: 0,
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
  useId: () => 'ctx-id-1',
  useCallback: (fn: unknown) => fn,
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

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Tooltip: (props: Record<string, unknown>) => ({ type: 'Tooltip', props }),
  useDismissOnOutsidePointer: () => {},
}))

vi.mock('../../../src/client/data/agent-session-stream.ts', () => ({
  agentSessionStream: (
    _remote: unknown,
    _factory: unknown,
    _target: unknown,
    changed: (value: AcpAgentSessionSnapshotView | null) => void,
  ) => ({
    start: () => changed(runtime.snapshot),
    dispose: async () => {},
  }),
}))

import {
  AcpContextMeter,
  formatCompactContextTokens,
  installAcpContextMeter,
  type AcpContextMeterProps,
} from '../../../src/client/ui/AcpContextMeter.ts'

type Tree = { type: unknown; props: Record<string, unknown> & { children?: unknown } }

function flatten(node: unknown): Tree[] {
  if (Array.isArray(node)) return node.flatMap(flatten)
  if (typeof node !== 'object' || node === null || !('props' in node)) return []
  const item = node as Tree
  return [item, ...flatten(item.props.children)]
}

function makeT(dict: typeof en): AcpContextMeterProps['t'] {
  return ((key: keyof typeof en, params?: Record<string, unknown>): string => {
    let text: string = dict[key]
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, String(v))
    return text
  }) as AcpContextMeterProps['t']
}

const Portal = (props: Record<string, unknown>) => ({ type: 'Portal', props })

function renderPass(props: AcpContextMeterProps): Tree | null {
  let out: Tree | null = null
  for (let pass = 0; pass < 2; pass++) {
    runtime.cursor = 0
    out = AcpContextMeter(props) as Tree | null
    for (const effect of runtime.effects.splice(0)) effect()
  }
  return out
}

function makeProps(overrides: Partial<AcpContextMeterProps> = {}): AcpContextMeterProps {
  return {
    sessionId: 's1' as AcpContextMeterProps['sessionId'],
    useProjection: (key: string) =>
      key === 'agentPreset'
        ? 'standard'
        : { lastUsed: { provider: 'acp-codex', model: 'gpt-5' }, next: { provider: 'acp-codex', model: 'gpt-5' } },
    useDocumentPortal: () => Portal as never,
    useRouteOwnership: (select: (routes: AcpOwnedRoutesView) => unknown) =>
      select({ providers: ['acp-codex'], historicalProviders: [] }),
    getDefaultSelection: async () => ({ provider: 'acp-codex', model: 'gpt-5' }),
    watchDefaultProvider: () => () => {},
    remote: {} as never,
    streamFactory: {} as never,
    t: makeT(zh),
    ...overrides,
  } as AcpContextMeterProps
}

beforeEach(() => {
  runtime.cursor = 0
  runtime.cells = []
  runtime.effects = []
  runtime.cleanups.clear()
  runtime.snapshot = null
})

describe('AcpContextMeter', () => {
  it('registers conversation.composer.dock with id acp-context-usage and order 2', () => {
    const slots = new SlotCore()
    const root = slots.register(
      {
        name: 'root',
        children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } },
      } as never,
      () => null,
    )
    const cleanups: (() => void)[] = []
    const ctx = {
      slots: Object.assign(slots, { inject: (_name: string, setup: () => () => void) => cleanups.push(setup()) }),
    }
    installAcpContextMeter(ctx as never, {
      remote: {} as never,
      streamFactory: {} as never,
      routeOwnership: createSnapshotStore<AcpOwnedRoutesView>({ providers: [], historicalProviders: [] }),
      getDefaultSelection: async () => undefined,
      watchDefaultProvider: () => () => {},
    })
    expect(slots.entriesOfSlot('conversation.composer.dock')[0]).toMatchObject({
      locale: 'acpActivity',
      options: { id: 'acp-context-usage', order: 2 },
    })
    for (const stop of cleanups.reverse()) stop()
    root()
  })

  it('formats compact context tokens using localized K and M templates', () => {
    const t = makeT(en)
    expect(formatCompactContextTokens(512, t)).toBe('512')
    expect(formatCompactContextTokens(45_200, t)).toBe('45.2K')
    expect(formatCompactContextTokens(200_000, t)).toBe('200K')
    expect(formatCompactContextTokens(1_250_000, t)).toBe('1.3M')
  })

  it('renders null for non-ACP sessions, missing contextUsage, or zero window size', () => {
    runtime.snapshot = {
      sessionId: 's1',
      profileId: 'codex',
      freshness: 'live',
      editable: true,
      modes: null,
      currentModeId: null,
      configOptions: null,
      contextUsage: { used: 1000, size: 0, percent: 0, cost: null },
      note: null,
    }
    expect(renderPass(makeProps())).toBeNull()

    runtime.cursor = 0
    runtime.cells = []
    runtime.snapshot = { ...runtime.snapshot, contextUsage: null }
    expect(renderPass(makeProps())).toBeNull()

    runtime.cursor = 0
    runtime.cells = []
    runtime.snapshot = { ...runtime.snapshot, contextUsage: { used: 1000, size: 10000, percent: 10, cost: null } }
    expect(
      renderPass(
        makeProps({
          useProjection: (key: string) =>
            key === 'agentPreset' ? 'standard' : { lastUsed: { provider: 'deepseek', model: 'chat' } },
        }),
      ),
    ).toBeNull()
  })

  it('renders 14x14 SVG ring, percentage trigger, and click-open detail dialog with Escape dismiss and optional cost', () => {
    runtime.snapshot = {
      sessionId: 's1',
      profileId: 'codex',
      freshness: 'live',
      editable: true,
      modes: null,
      currentModeId: null,
      configOptions: null,
      contextUsage: {
        used: 90_000,
        size: 200_000,
        percent: 45,
        cost: { amount: 0.42, currency: 'USD' },
      },
      note: null,
    }
    const props = makeProps()
    const closed = renderPass(props)!
    const closedNodes = flatten(closed)
    const button = closedNodes.find((n) => n.type === 'button')!
    expect(button.props['aria-label']).toBe('上下文已用 45%')
    expect(button.props['aria-expanded']).toBe(false)
    const circles = closedNodes.filter((n) => n.type === 'circle')
    expect(circles).toHaveLength(2)
    expect(circles[0]!.props).toMatchObject({ cx: '7', cy: '7', r: 5.5 })
    const circumference = 2 * Math.PI * 5.5
    expect(circles[1]!.props.strokeDasharray).toBe(`${(circumference * 45) / 100} ${circumference}`)
    expect(closedNodes.some((n) => n.type === Portal)).toBe(false)

    // Open popover
    ;(button.props.onClick as () => void)()
    const opened = renderPass(props)!
    const openedNodes = flatten(opened)
    const portal = openedNodes.find((n) => n.type === Portal)!
    expect(portal).toBeDefined()
    const dialog = openedNodes.find((n) => n.props.role === 'dialog')!
    expect(dialog.props['aria-label']).toBe(zh.contextMeterTitle)
    const dialogTexts = flatten(dialog)
      .flatMap((n) => (Array.isArray(n.props.children) ? n.props.children : [n.props.children]))
      .filter((v): v is string => typeof v === 'string')
    expect(dialogTexts).toContain('上下文已用')
    expect(dialogTexts).toContain('45%')
    expect(dialogTexts).toContain('90K / 200K')
    expect(dialogTexts).toContain(zh.contextMeterSessionCost)
    expect(dialogTexts).toContain('0.42 USD')

    // Escape closes popover
    ;(portal.props.onKeyDown as (event: { key: string }) => void)({ key: 'Escape' })
    const dismissed = renderPass(props)!
    expect(flatten(dismissed).some((n) => n.type === Portal)).toBe(false)
  })
})

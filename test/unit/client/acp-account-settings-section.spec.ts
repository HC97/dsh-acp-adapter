import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import type { AcpAccountUsageView } from '../../../src/contract/account-usage.ts'
import type { AcpScopeSnapshot } from '../../../src/client/data/logic.ts'
import type { AcpTranslate } from '../../../src/client/ui/agent-settings-types.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

const runtime = vi.hoisted(() => ({
  cursor: 0,
  cells: [] as unknown[],
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
}))

function resetHooks() {
  for (const cleanup of runtime.cleanups.values()) cleanup()
  runtime.cleanups.clear()
  runtime.effects.length = 0
  runtime.cells.length = 0
  runtime.cursor = 0
}

function flushEffects() {
  for (const effect of runtime.effects.splice(0)) effect()
}

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: 'Button',
  IconGaugeOutlineMedium: 'IconGauge',
  IconRefreshOutlineMedium: 'IconRefresh',
  IconRightUpOutlineMedium: 'IconExternal',
  IconChevronDownOutlineMedium: 'IconChevronDown',
  IconChevronUpOutlineMedium: 'IconChevronUp',
  IconTerminalOutlineMedium: 'IconTerminal',
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Fragment: Symbol.for('react.fragment'),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...props, children: children.length === 1 ? children[0] : children },
  }),
  useCallback: <T>(fn: T) => fn,
  useMemo: (factory: () => unknown, dependencies?: readonly unknown[]) => {
    const index = runtime.cursor++
    const previous = runtime.cells[index] as { value: unknown; deps?: readonly unknown[] } | undefined
    if (
      previous &&
      dependencies !== undefined &&
      previous.deps !== undefined &&
      dependencies.length === previous.deps.length &&
      dependencies.every((item, position) => Object.is(item, previous.deps![position]))
    )
      return previous.value
    const value = factory()
    runtime.cells[index] = { value, deps: dependencies }
    return value
  },
  useRef: (initial: unknown) => {
    const index = runtime.cursor++
    if (!(index in runtime.cells)) runtime.cells[index] = { current: initial }
    return runtime.cells[index]
  },
  useState: (initial: unknown) => {
    const index = runtime.cursor++
    if (!(index in runtime.cells)) runtime.cells[index] = typeof initial === 'function' ? initial() : initial
    return [
      runtime.cells[index],
      (value: unknown) => {
        runtime.cells[index] = typeof value === 'function' ? value(runtime.cells[index]) : value
      },
    ]
  },
  useEffect: (effect: () => (() => void) | undefined, dependencies: readonly unknown[]) => {
    const index = runtime.cursor++
    const previous = runtime.cells[index] as readonly unknown[] | undefined
    if (previous !== undefined && dependencies.every((value, position) => Object.is(value, previous[position]))) return
    runtime.cells[index] = dependencies
    runtime.effects.push(() => {
      runtime.cleanups.get(index)?.()
      const cleanup = effect()
      if (cleanup === undefined) runtime.cleanups.delete(index)
      else runtime.cleanups.set(index, cleanup)
    })
  },
  useLayoutEffect: () => {},
  useId: () => ':test-id:',
  useSyncExternalStore: (subscribe: (cb: () => void) => () => void, getSnapshot: () => unknown) => {
    const unsubscribe = subscribe(() => {})
    unsubscribe()
    return getSnapshot()
  },
}))

import {
  createAccountQuotaController,
  ExternalAgentsQuotaSection,
  installAcpAccountSettingsSection,
  type AcpAccountSettingsDeps,
} from '../../../src/client/ui/AcpAccountSettingsSection.ts'

type ElementNode = {
  type: string | symbol | ((props: Record<string, unknown>) => unknown)
  props: Record<string, unknown>
}

function isElement(value: unknown): value is ElementNode {
  return value !== null && typeof value === 'object' && 'type' in value && 'props' in value
}

function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand)
  if (!isElement(value)) return value
  if (typeof value.type === 'function') return expand(value.type(value.props))
  return { ...value, props: { ...value.props, children: expand(value.props.children) } }
}

function allNodes(value: unknown): ElementNode[] {
  if (Array.isArray(value)) return value.flatMap(allNodes)
  if (!isElement(value)) return []
  return [value, ...allNodes(value.props.children)]
}

function allText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(allText).join(' ')
  return isElement(value) ? allText(value.props.children) : ''
}

function makeTranslator(dict: typeof zh | typeof en): AcpTranslate {
  return (key, params) => dict[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}

/** Mirrors DSH's class-based ConfigFormController whose prototype methods access `this`. */
class MethodBasedSettingsScope {
  #current: AcpScopeSnapshot
  readonly #listeners = new Set<() => void>()

  constructor(snapshot: AcpScopeSnapshot) {
    this.#current = snapshot
  }

  getSnapshot(): AcpScopeSnapshot {
    return this.#current
  }

  subscribe(cb: () => void): () => void {
    this.#listeners.add(cb)
    return () => {
      this.#listeners.delete(cb)
    }
  }

  update(next: AcpScopeSnapshot): void {
    this.#current = next
    for (const listener of this.#listeners) listener()
  }
}

function makeScope(snapshot: AcpScopeSnapshot) {
  return new MethodBasedSettingsScope(snapshot)
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-21T16:00:00Z') })
  resetHooks()
})

afterEach(() => {
  resetHooks()
  vi.useRealTimers()
})

describe('AcpAccountSettingsSection', () => {
  it('queries readAccountUsage only on mount and manual refresh clicks, with zero polling after mount or unmount', async () => {
    const scope = makeScope({
      status: 'ready',
      revision: 1,
      writable: true,
      value: {
        agents: {
          agy: { name: 'Antigravity', command: 'agy', args: ['acp'], env: {}, runtime: 'antigravity' },
          codex: { name: 'Codex', command: 'codex-acp', args: [], env: {}, runtime: 'codex' },
          codebuddy: { name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'], env: {}, runtime: 'codebuddy' },
          kimi: { name: 'Kimi', command: 'kimi', args: ['acp'], env: {}, runtime: 'kimi' },
        },
      },
    })

    const cache = new Map<string, AcpAccountUsageView>()
    const calls: Array<{ id: string; refresh: boolean; peek: boolean | undefined }> = []
    const readAccountUsage = vi.fn(async (id: string, refresh: boolean, peek?: boolean) => {
      calls.push({ id, refresh, peek })
      const provider = id === 'agy' ? ('antigravity' as const) : ('codex' as const)
      if (peek) {
        return (
          cache.get(id) ?? {
            provider,
            status: 'available' as const,
            checkedAt: null,
            plan: null,
            credits: null,
            windows: [],
          }
        )
      }
      const view: AcpAccountUsageView = {
        provider,
        status: 'ready',
        checkedAt: Date.now(),
        plan: id === 'codex' ? 'Pro' : null,
        credits: null,
        windows: [
          {
            key: id === 'agy' ? 'gemini-5h' : 'primary',
            minutes: 300,
            remainingPercent: 85,
            resetsAt: Date.now() + 3_600_000,
          },
        ],
      }
      cache.set(id, view)
      return view
    })

    const deps: AcpAccountSettingsDeps = {
      settingsScope: scope,
      readAccountUsage,
      formatLocale: () => 'zh-CN',
    }
    const t = makeTranslator(zh)
    const render = () => {
      runtime.cursor = 0
      return expand(ExternalAgentsQuotaSection({ deps, t }))
    }

    // Mount triggers one initial query per queryable agent (agy, codex), skipping generic connections and inactive profiles.
    render()
    flushEffects()
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.filter((call) => call.refresh)).toEqual([
      { id: 'agy', refresh: true, peek: undefined },
      { id: 'codex', refresh: true, peek: undefined },
    ])
    expect(calls.some((call) => call.id === 'codebuddy' || call.id === 'kimi')).toBe(false)

    const callsAfterMount = calls.length
    // Rendered UI displays loaded quota details without "CLI 未提供套餐名称" for Antigravity, with zero undefined component types.
    const mountedTree = render()
    expect(allNodes(mountedTree).every((node) => node.type !== undefined)).toBe(true)
    const mountedText = allText(mountedTree)
    expect(mountedText).toContain('Antigravity')
    expect(mountedText).toContain('Codex')
    expect(mountedText).toContain('CodeBuddy')
    expect(mountedText).toContain('Kimi')
    expect(mountedText).toContain('Gemini · 5 小时')
    expect(mountedText).not.toContain(zh.accountPlanNotReported)

    // Expiry invalidates the UI without starting background requests.
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(calls).toHaveLength(callsAfterMount)
    expect(vi.getTimerCount()).toBe(0)
    const expired = allText(render())
    expect(expired).toContain(zh.accountExpired)
    expect(expired).not.toContain('Gemini · 5 小时')

    // Clicking Refresh All triggers refresh=true for all queryable agents.
    const refreshAllButton = allNodes(render()).find(
      (node) => node.type === 'Button' && allText(node).includes(zh.externalAgentsQuotaRefreshAll),
    )
    expect(refreshAllButton).toBeDefined()
    ;(refreshAllButton!.props.onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.slice(callsAfterMount)).toEqual([
      { id: 'agy', refresh: true, peek: undefined },
      { id: 'codebuddy', refresh: true, peek: undefined },
      { id: 'codex', refresh: true, peek: undefined },
      { id: 'kimi', refresh: true, peek: undefined },
    ])

    // Clicking single-card refresh triggers refresh=true only for that agent.
    const callsBeforeSingle = calls.length
    const refreshedTree = render()
    const agyCard = allNodes(refreshedTree).find((node) => node.props['data-dsh-acp-account-card'] === 'agy')
    const singleRefresh = allNodes(agyCard).find((node) => node.type === 'Button')
    expect(singleRefresh).toBeDefined()
    ;(singleRefresh!.props.onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.slice(callsBeforeSingle)).toEqual([{ id: 'agy', refresh: true, peek: undefined }])

    // Unmount and remount within TTL (2 minutes): hits warm peek snapshot immediately without issuing refresh=true.
    const callsBeforeUnmount = calls.length
    resetHooks()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(calls).toHaveLength(callsBeforeUnmount)
    expect(vi.getTimerCount()).toBe(0)

    const warmCallsStart = calls.length
    render()
    flushEffects()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.slice(warmCallsStart)).toEqual([
      { id: 'agy', refresh: false, peek: true },
      { id: 'codex', refresh: false, peek: true },
    ])

    // Unmount and wait 30 minutes: still zero background polling while unmounted.
    const callsBeforeLongWait = calls.length
    resetHooks()
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(calls).toHaveLength(callsBeforeLongWait)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drops the old quota on reset, including during a manual refresh', async () => {
    const view: AcpAccountUsageView = {
      provider: 'codex',
      status: 'ready',
      checkedAt: Date.now(),
      credits: null,
      plan: 'Pro',
      windows: [{ key: 'primary', minutes: 300, resetsAt: Date.now() + 5000, remainingPercent: 10 }],
    }
    const next = Promise.withResolvers<AcpAccountUsageView>()
    const read = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(next.promise)
    const c = createAccountQuotaController(read)
    const target = { id: 'one', provider: 'codex', configKey: 'first' } as const
    c.syncTargets([target])
    await vi.advanceTimersByTimeAsync(0)
    expect(c.getSnapshot().one?.view).toEqual(view)
    c.refresh(target)
    await vi.advanceTimersByTimeAsync(5000)
    expect(c.getSnapshot().one).toEqual({ configKey: 'first', phase: 'reading' })
    next.resolve({ ...view, checkedAt: Date.now(), windows: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(c.getSnapshot().one?.view?.plan).toBe('Pro')
    c.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
  it.each([
    ['zh', zh],
    ['en', en],
  ] as const)('renders localized empty state without querying when no ACP agents are configured (%s)', (lang, dict) => {
    const readAccountUsage = vi.fn()
    const deps: AcpAccountSettingsDeps = {
      settingsScope: makeScope({ status: 'ready', revision: 1, writable: true, value: { agents: {} } }),
      readAccountUsage,
      formatLocale: () => (lang === 'zh' ? 'zh-CN' : 'en'),
    }
    const t = makeTranslator(dict)
    runtime.cursor = 0
    const tree = expand(ExternalAgentsQuotaSection({ deps, t }))
    flushEffects()

    const renderedText = allText(tree)
    expect(renderedText).toContain(dict.externalAgentsQuotaTitle)
    expect(renderedText).toContain(dict.externalAgentsQuotaHint)
    expect(renderedText).toContain(dict.externalAgentsQuotaEmpty)
    expect(allNodes(tree).filter((node) => node.type === 'Button')).toHaveLength(0)
    expect(readAccountUsage).not.toHaveBeenCalled()
  })

  it('normalizes raw settings.json agent configs omitting args and env without crashing', async () => {
    const scope = makeScope({
      status: 'ready',
      revision: 1,
      writable: true,
      value: {
        agents: {
          agy: {
            name: 'Google Antigravity',
            command: '/Users/colin/.local/bin/agy',
            args: ['acp'],
            runtime: 'antigravity',
          } as never,
          codex: {
            name: 'Codex',
            command: 'codex-acp',
            runtime: 'codex',
          } as never,
        },
      },
    })
    const readAccountUsage = vi.fn(async (id: string) => ({
      provider: id === 'agy' ? ('antigravity' as const) : ('codex' as const),
      status: 'ready' as const,
      checkedAt: Date.now(),
      plan: id === 'codex' ? 'Plus' : null,
      credits: null,
      windows: [{ key: 'primary', minutes: 300, remainingPercent: 90, resetsAt: Date.now() + 3_600_000 }],
    }))
    const deps: AcpAccountSettingsDeps = {
      settingsScope: scope,
      readAccountUsage,
      formatLocale: () => 'zh-CN',
    }
    const t = makeTranslator(zh)
    const render = () => {
      runtime.cursor = 0
      return expand(ExternalAgentsQuotaSection({ deps, t }))
    }

    expect(() => render()).not.toThrow()
    flushEffects()
    await vi.advanceTimersByTimeAsync(0)

    expect(readAccountUsage).toHaveBeenCalledTimes(2)
    const text = allText(render())
    expect(text).toContain('Google Antigravity')
    expect(text).toContain('Codex')
    expect(text).toContain('Plus')
  })

  it('registers a dedicated acp-accounts settings.section and matching icon that coexist cleanly alongside native AccountSection', async () => {
    const slots = new SlotCore()
    const NativeAccountSection = () => ({ type: 'native-account-section', props: { children: 'DeepSeek Account' } })
    const root = slots.register(
      {
        name: 'root',
        children: {
          'sidebar.settings': { kind: 'single', scope: 'root' },
          'settings.section': { kind: 'list', scope: 'root' },
          'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
        },
      } as never,
      () => null,
    )
    const cleanups: (() => void)[] = []
    const ctx = {
      locale: { bind: () => makeTranslator(zh) },
      slots: Object.assign(slots, {
        inject: (_name: string, setup: () => () => void) => cleanups.push(setup()),
      }),
    }
    const scope = makeScope({
      status: 'ready',
      revision: 1,
      writable: true,
      value: {
        agents: {
          codex: { name: 'Codex', command: 'codex-acp', runtime: 'codex' } as never,
        },
      },
    })
    const deps: AcpAccountSettingsDeps = {
      settingsScope: scope,
      readAccountUsage: vi.fn(),
      formatLocale: () => 'zh-CN',
    }

    installAcpAccountSettingsSection(ctx as never, deps)

    // Registers dedicated section and icon without touching sidebar.settings.
    expect(slots.entries('sidebar.settings')).toHaveLength(0)
    const sectionEntries = slots.entries('settings.section')
    expect(sectionEntries).toHaveLength(1)
    expect(sectionEntries[0]?.options.id).toBe('acp-accounts')
    expect(sectionEntries[0]?.options.order).toBe(-9)
    expect(sectionEntries[0]?.registrant).toBe('acp-account-settings')
    expect(sectionEntries[0]?.locale).toBe('settings.acp')
    const label = sectionEntries[0]?.options.label
    expect(typeof label === 'function' ? label() : label).toBe('外部 Agent 额度')

    const iconEntries = slots.entries('settings.section.icon')
    expect(iconEntries).toHaveLength(1)
    expect(iconEntries[0]?.options.id).toBe('acp-accounts')
    const iconNode = expand(
      (iconEntries[0]!.component as (p: Record<string, unknown>) => unknown)({ size: 16, active: true }),
    )
    expect(iconNode).toMatchObject({ type: 'IconGauge', props: { size: 16 } })

    runtime.cursor = 0
    const sectionTree = expand((sectionEntries[0]!.component as (p: Record<string, unknown>) => unknown)({}))
    const sectionText = allText(sectionTree)
    expect(sectionText).toContain(zh.externalAgentsQuotaTitle)
    expect(sectionText).toContain('Codex')

    // Signed in: native AccountSection (id: 'account', order: -10) coexists ahead of 'acp-accounts' (order: -9) with distinct IDs and labels.
    const unregisterNative = slots.register(
      {
        name: 'settings.section',
        id: 'account',
        order: -10,
        label: () => '账号与余额',
        module: '@deepseek-ai/dsh-client-ui-settings-account',
        locale: 'settings.account',
      } as never,
      NativeAccountSection as never,
    )
    expect(slots.entries('settings.section').map((entry) => entry.options.id)).toEqual(['account', 'acp-accounts'])

    // Dispose plugin: ACP section and icon unmount while native AccountSection stays intact.
    for (const stop of cleanups.reverse()) stop()
    expect(slots.entries('settings.section').map((entry) => entry.options.id)).toEqual(['account'])
    expect(slots.entries('settings.section.icon')).toHaveLength(0)
    unregisterNative()
    root()
  })
})

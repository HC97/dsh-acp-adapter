import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: 'Button',
  Input: 'Input',
  Menu: 'Menu',
  StateDot: 'StateDot',
  IconTerminalOutlineMedium: 'Terminal',
  Switch: 'Switch',
  Tooltip: 'Tooltip',
  IconPlusOutlineMedium: 'Plus',
  IconChevronDownOutlineMedium: 'Chevron',
  IconRefreshOutlineMedium: 'Refresh',
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: 'Button',
  Input: 'Input',
  Menu: 'Menu',
  StateDot: 'StateDot',
  IconTerminalOutlineMedium: 'Terminal',
  Switch: 'Switch',
  Tooltip: 'Tooltip',
  IconPlusOutlineMedium: 'Plus',
  IconChevronDownOutlineMedium: 'Chevron',
  IconRefreshOutlineMedium: 'Refresh',
}))
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === 'function' ? (initial as () => T)() : initial,
      vi.fn(),
    ],
    useEffect: vi.fn(),
    useRef: <T>(initial: T) => ({ current: initial }),
  }
})

import { AcpPanelController, type AcpSettingsOp } from '../../../src/client/data/controller.ts'
import { draftFromAgent, panelSettingsOf, type AcpScopeSnapshot } from '../../../src/client/data/logic.ts'
import type { AcpPanelSnapshot } from '../../../src/client/data/stores/panel-store.ts'
import { AgentForm } from '../../../src/client/ui/AgentForm.ts'
import { AgentPreferences } from '../../../src/client/ui/AgentPreferences.ts'
import type { AcpSectionWire } from '../../../src/client/ui/agent-settings-types.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

type ElementNode = {
  type: string | ((props: Record<string, unknown>) => unknown)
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

function makeWire(): AcpSectionWire {
  return {
    storageUsage: vi.fn(),
    scheduleStorageCompaction: vi.fn(),
    accountUsage: vi.fn(),
    refreshHealth: vi.fn(),
    refreshAgentHealth: vi.fn(),
    saveAgent: vi.fn(),
    deleteAgent: vi.fn(),
    setSessionTool: vi.fn(async () => undefined),
    setSupplement: vi.fn(async () => undefined),
    setDelegationInteraction: vi.fn(async () => undefined),
    setFollowParentMode: vi.fn(async () => undefined),
    setExpandAgentSettings: vi.fn(async () => undefined),
    setAiApproval: vi.fn(async () => undefined),
    setHighRiskAction: vi.fn(async () => undefined),
    selectReviewModel: vi.fn(async () => undefined),
    countBoundSessions: vi.fn(async () => 0),
  }
}

describe('ACP host supplements controller and UI', () => {
  it('writes acpSupplements atomically at top level and clears agyReadImageFallback when office turns off', async () => {
    const writes: AcpSettingsOp[][] = []
    let snapshot: AcpScopeSnapshot = {
      status: 'ready',
      value: { agents: {} },
      revision: 1,
      writable: true,
    }
    const listeners = new Set<() => void>()
    const controller = new AcpPanelController({
      scope: {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      mutate: async (ops) => {
        writes.push(ops)
        for (const op of ops) {
          if (op.op === 'set' && op.path.length === 1 && op.path[0] === 'acpSupplements') {
            snapshot = {
              ...snapshot,
              revision: (snapshot.revision ?? 0) + 1,
              value: { ...snapshot.value!, acpSupplements: op.value as Record<string, boolean> },
            }
            for (const listener of listeners) listener()
          }
        }
        return true
      },
      refusedMessage: () => 'refused',
      remote: { health: vi.fn(), boundSessions: vi.fn() } as never,
    })

    // Initial write when acpSupplements is undefined uses top-level path ['acpSupplements']
    await controller.setSupplement('office', true)
    expect(writes[0]).toEqual([{ op: 'set', path: ['acpSupplements'], value: { office: true } }])
    expect(panelSettingsOf(snapshot).acpSupplements).toEqual({ office: true })

    await controller.setSupplement('agyReadImageFallback', true)
    expect(writes[1]).toEqual([
      { op: 'set', path: ['acpSupplements'], value: { office: true, agyReadImageFallback: true } },
    ])

    // Disabling office automatically disables agyReadImageFallback in the same atomic write
    await controller.setSupplement('office', false)
    expect(writes[2]).toEqual([
      { op: 'set', path: ['acpSupplements'], value: { office: false, agyReadImageFallback: false } },
    ])
    controller.dispose()
  })

  it.each([
    ['zh', zh],
    ['en', en],
  ] as const)(
    'renders ACP host supplements group, default-off switches, office->agyReadImageFallback gating, and removes handoffHistoryTool (%s)',
    (_lang, locale) => {
      const t = (key: keyof typeof en, params?: Record<string, string | number>) =>
        locale[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))

      const baseSnapshot: AcpPanelSnapshot = {
        settings: {
          status: 'ready',
          writable: true,
          agents: {},
          aiApproval: false,
          devinReviewModel: 'swe-2-high',
          revision: 1,
        },
        health: {
          status: 'ready',
          rows: [],
          fetchedAt: 1,
          message: undefined,
          checkingAgentIds: [],
          agentErrors: {},
        },
      }
      const panel = makeWire()
      const tree = expand(
        AgentPreferences({
          t,
          panel,
          snapshot: baseSnapshot,
          readOnly: false,
          mayReadStorage: false,
          maySchedule: false,
        }),
      )
      const renderedText = allText(tree)
      expect(renderedText).toContain(locale.supplementsSettings)
      expect(renderedText).toContain(locale.supplementsSummaryDefault)
      expect(renderedText).toContain(locale.supplementsBaseTitle)
      expect(renderedText).toContain(locale.supplementsAutoTitle)
      expect(renderedText).toContain(locale.supplementsLinkedTitle)
      expect(renderedText).toContain(locale.delegationSettings)

      const switches = allNodes(tree).filter((node) => node.type === 'Switch')
      const switchByLabel = new Map(switches.map((node) => [String(node.props.label), node]))

      // All optional supplements default OFF; agyReadImageFallback is disabled while office is OFF
      expect(switchByLabel.get(locale.supplementOffice)?.props.checked).toBe(false)
      expect(switchByLabel.get(locale.supplementOffice)?.props.disabled).toBe(false)
      expect(switchByLabel.get(locale.supplementAgyReadImageFallback)?.props.checked).toBe(false)
      expect(switchByLabel.get(locale.supplementAgyReadImageFallback)?.props.disabled).toBe(true)
      expect(switchByLabel.get(locale.supplementSchedule)?.props.checked).toBe(false)
      expect(switchByLabel.get(locale.supplementCordisInspect)?.props.checked).toBe(false)

      // createAgentSessionTool defaults OFF; handoffHistoryTool is completely absent
      expect(switchByLabel.get(locale.createAgentSessionTool)?.props.checked).toBe(false)
      expect(renderedText).not.toContain('read_handoff_history')
      expect([...switchByLabel.keys()].some((label) => /原对话|original chat/i.test(label))).toBe(false)

      // Toggling office calls panel.setSupplement('office', true)
      ;(switchByLabel.get(locale.supplementOffice)?.props.onChange as (v: boolean) => void)(true)
      expect(panel.setSupplement).toHaveBeenCalledWith('office', true)

      // When office is enabled, agyReadImageFallback switch becomes interactive and summary reflects count
      const enabledTree = expand(
        AgentPreferences({
          t,
          panel,
          snapshot: {
            ...baseSnapshot,
            settings: {
              ...baseSnapshot.settings,
              acpSupplements: { office: true, schedule: true },
              createAgentSessionTool: true,
            },
          },
          readOnly: false,
          mayReadStorage: false,
          maySchedule: false,
        }),
      )
      expect(allText(enabledTree)).toContain(t('supplementsSummaryEnabled', { count: 2 }))
      const enabledSwitches = new Map(
        allNodes(enabledTree)
          .filter((node) => node.type === 'Switch')
          .map((node) => [String(node.props.label), node]),
      )
      expect(enabledSwitches.get(locale.supplementOffice)?.props.checked).toBe(true)
      expect(enabledSwitches.get(locale.supplementAgyReadImageFallback)?.props.disabled).toBe(false)
      expect(enabledSwitches.get(locale.createAgentSessionTool)?.props.checked).toBe(true)
    },
  )

  it('omits retired nativeFileTools checkboxes and nativeFileWorkspaces textarea from AgentForm', () => {
    const t = (key: keyof typeof en, params?: Record<string, string | number>) =>
      en[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
    const draft = draftFromAgent('codex', {
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {},
      runtime: 'codex',
    })
    const tree = expand(
      AgentForm({
        t,
        initial: draft,
        editingId: 'codex',
        agents: {},
        readOnly: false,
        panel: makeWire(),
        editorKey: 1,
        onClose: vi.fn(),
        onOpenAgent: vi.fn(),
      }),
    )
    const nodes = allNodes(tree)
    expect(nodes.some((node) => node.type === 'fieldset')).toBe(false)
    expect(nodes.some((node) => String(node.props.id ?? '').includes('native-file-workspaces'))).toBe(false)
    expect(allText(tree)).toContain(en.delegatedNativeMode)
  })
})

import { expect, it, vi } from 'vitest'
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
import { AcpSection, type AcpSectionWire } from '../../../src/client/ui/AcpSection.ts'
import { zh, en } from '../../../src/client/ui/locales.ts'
import type { AcpPanelSnapshot } from '../../../src/client/data/stores/panel-store.ts'

type Node = { type: string | ((props: Record<string, unknown>) => unknown); props: Record<string, unknown> }
function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && 'type' in value && 'props' in value
}
function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand)
  if (!isNode(value)) return value
  if (typeof value.type === 'function') return expand(value.type(value.props))
  return { ...value, props: { ...value.props, children: expand(value.props.children) } }
}
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!isNode(value)) return []
  return [value, ...nodes(value.props.children)]
}
function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(text).join(' ')
  return isNode(value) ? text(value.props.children) : ''
}
function renderPanel(snapshot: AcpPanelSnapshot, locale = en, mayManage = true) {
  const panel: AcpSectionWire = {
    accountUsage: vi.fn(),
    storageUsage: vi.fn(),
    scheduleStorageCompaction: vi.fn(),
    refreshHealth: vi.fn(),
    refreshAgentHealth: vi.fn(),
    saveAgent: vi.fn(),
    deleteAgent: vi.fn(),
    setSessionTool: vi.fn(),
    setSupplement: vi.fn(),
    countBoundSessions: vi.fn(),
  }
  const tree = expand(
    AcpSection({
      t: (key, params) => locale[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? '')),
      useRemoteAccess: (action) => action !== 'settings/mutate' || mayManage,
      useStore: (selector) => selector(snapshot),
      panel,
    }),
  )
  return { panel, tree }
}

it.each([zh, en])('omits account usage rows, AI approval, and delegation settings in ACP plugin panel', (locale) => {
  const config = {
    name: 'Team Devin',
    command: '/opt/tools/devin',
    args: ['acp'],
    env: {},
    runtime: 'devin' as const,
  }
  const row = {
    id: 'company',
    ...config,
    loginHint: null,
    executable: true,
    version: null,
    state: 'saved-unverified' as const,
    probe: { status: 'never' as const, at: null },
  }
  const snapshot: AcpPanelSnapshot = {
    settings: {
      status: 'ready',
      writable: true,
      agents: { company: config },
      revision: 3,
    },
    health: {
      status: 'ready',
      rows: [row],
      fetchedAt: 1,
      message: undefined,
      checkingAgentIds: [],
      agentErrors: {},
    },
  }
  const restricted = renderPanel(snapshot, locale, false)
  expect(text(restricted.tree)).toContain(locale.readOnly)
  expect(text(restricted.tree)).not.toContain(locale.maintenanceSettings)
  expect(nodes(restricted.tree).filter((node) => node.props['data-dsh-acp-account'] !== undefined)).toHaveLength(0)
  expect(
    nodes(restricted.tree)
      .filter((node) => node.type === 'Button' && text(node) === locale.refresh)
      .map((node) => node.props.disabled),
  ).toEqual([true])
  const writable = renderPanel(snapshot, locale)
  expect(text(writable.tree)).toContain(locale.storageTitle)
  expect(writable.panel.storageUsage).not.toHaveBeenCalled()
  expect(nodes(writable.tree).filter((node) => node.props['data-dsh-acp-account'] !== undefined)).toHaveLength(0)
  expect(text(writable.tree)).not.toContain(locale.approvalSettings)
  expect(text(writable.tree)).not.toContain(locale.sessionSettings)
  expect(text(writable.tree)).not.toContain(locale.delegationSettings)
  const firstVisit = renderPanel({ ...snapshot, settings: { ...snapshot.settings, agents: {} } }, locale)
  for (const step of [locale.setupInstall, locale.setupAdd, locale.setupSelect]) {
    expect(text(firstVisit.tree)).toContain(step)
    expect(text(writable.tree)).not.toContain(step)
  }
})

it.each([zh, en])('shows a localized retired configuration and keeps explicit deletion available', (locale) => {
  const config = { name: 'Old saved profile', command: 'old-cli', args: [], env: {}, runtime: 'kimi' as const }
  const snapshot: AcpPanelSnapshot = {
    settings: {
      status: 'ready',
      writable: true,
      agents: { old: config },
      revision: 1,
    },
    health: {
      status: 'ready',
      rows: [
        {
          id: 'old',
          name: config.name,
          command: config.command,
          args: [],
          loginHint: null,
          executable: false,
          version: null,
          state: 'unavailable',
          unavailableReason: 'agent-retired',
          probe: { status: 'never', at: null },
        },
      ],
      fetchedAt: 1,
      message: undefined,
      checkingAgentIds: [],
      agentErrors: {},
    },
  }
  const { tree } = renderPanel(snapshot, locale)
  expect(text(tree)).toContain(locale.agentConfiguration)
  expect(text(tree)).not.toContain(locale === en ? zh.agentConfiguration : en.agentConfiguration)
  expect(text(tree)).toContain(locale.agentRetired)
  expect(text(tree)).toContain(locale.stateAgentRetired)
  const row = nodes(tree).find((node) => node.props['data-dsh-acp-agent'] === 'old')
  const buttons = nodes(row).filter((node) => node.type === 'Button')
  expect(buttons.find((node) => text(node) === locale.refresh)?.props.disabled).toBe(true)
  const actions = nodes(row).find((node) => node.type === 'Menu')!
  const remove = (actions.props.items as { id: string }[]).find((item: { id: string }) => item.id === 'delete')
  expect(remove).toMatchObject({ label: locale.remove, disabled: false, danger: true })
})

it('recovers a failed Host health read even when the user has no configured Agent', () => {
  const { tree, panel } = renderPanel({
    settings: {
      status: 'ready',
      writable: true,
      agents: {},
      revision: 1,
    },
    health: {
      status: 'unreachable',
      rows: [],
      fetchedAt: undefined,
      message: 'offline',
      checkingAgentIds: [],
      agentErrors: {},
    },
  })
  const retry = nodes(tree).find((node) => node.type === 'button' && text(node).trim() === en['activity.detailRetry'])
  expect(retry?.props.disabled).toBe(false)
  ;(retry!.props.onClick as () => void)()
  expect(panel.refreshHealth).toHaveBeenCalledExactlyOnceWith(false)
})

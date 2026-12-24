import { describe, expect, it, vi } from 'vitest'
import {
  isCollaborationModeOption,
  isPlanChoiceValue,
  isSpeedControlOption,
  localizeCollaborationChoice,
  localizeCollaborationGroupTitle,
  localizeModeChoice,
  localizeSpeedChoice,
  localizeSpeedGroupTitle,
} from '../../../src/client/ui/agent-control-localization.ts'
import {
  agentControlMenuGroups,
  bypassChoice,
  primaryAgentControlGroup,
} from '../../../src/client/ui/agent-session-controls.ts'
import { AgentSessionMenu } from '../../../src/client/ui/AgentSessionMenu.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'
import type { AcpAgentSessionSnapshotView } from '../../../src/contract/remote.ts'
import { IconPlanOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()],
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
}))

const zhT = (key: keyof typeof zh) => zh[key]
const enT = (key: keyof typeof en) => en[key]

describe('agent-control-localization', () => {
  it.each([
    ['default', 'modeLabelDefault', 'modeDescDefault'],
    ['read-only', 'modeLabelReadOnly', 'modeDescReadOnly'],
    ['readonly', 'modeLabelReadOnly', 'modeDescReadOnly'],
    ['workspace-write', 'modeLabelWorkspaceWrite', 'modeDescWorkspaceWrite'],
    ['workspacewrite', 'modeLabelWorkspaceWrite', 'modeDescWorkspaceWrite'],
    ['workspace-access', 'modeLabelWorkspaceWrite', 'modeDescWorkspaceWrite'],
    ['workspaceaccess', 'modeLabelWorkspaceWrite', 'modeDescWorkspaceWrite'],
    ['accept-edits', 'modeLabelAcceptEdits', 'modeDescAcceptEdits'],
    ['accept_edits', 'modeLabelAcceptEdits', 'modeDescAcceptEdits'],
    ['acceptEdits', 'modeLabelAcceptEdits', 'modeDescAcceptEdits'],
    ['auto', 'modeLabelAuto', 'modeDescAuto'],
    ['agent', 'modeLabelAutoReview', 'modeDescAutoReview'],
    ['auto-review', 'modeLabelAutoReview', 'modeDescAutoReview'],
    ['auto_review', 'modeLabelAutoReview', 'modeDescAutoReview'],
    ['on-failure', 'modeLabelAutoReview', 'modeDescAutoReview'],
    ['ask', 'modeLabelAsk', 'modeDescAsk'],
    ['suggest', 'modeLabelAsk', 'modeDescAsk'],
    ['untrusted', 'modeLabelAsk', 'modeDescAsk'],
    ['on-request', 'modeLabelAsk', 'modeDescAsk'],
    ['plan', 'modeLabelPlan', 'modeDescPlan'],
    ['full-auto', 'modeLabelFullAuto', 'modeDescFullAuto'],
    ['full_auto', 'modeLabelFullAuto', 'modeDescFullAuto'],
    ['never', 'modeLabelBypass', 'modeDescBypass'],
    ['bypass', 'modeLabelBypass', 'modeDescBypass'],
    ['bypassPermissions', 'modeLabelBypass', 'modeDescBypass'],
    ['danger-full-access', 'modeLabelBypass', 'modeDescBypass'],
    ['agent-full-access', 'modeLabelBypass', 'modeDescBypass'],
    ['agentfullaccess', 'modeLabelBypass', 'modeDescBypass'],
  ] as const)('localizes mode value %s in zh and en', (value, labelKey, descKey) => {
    expect(localizeModeChoice(value, 'Raw Name', 'Raw Desc', zhT)).toEqual({
      label: zh[labelKey],
      description: zh[descKey],
    })
    expect(localizeModeChoice(value, 'Raw Name', 'Raw Desc', enT)).toEqual({
      label: en[labelKey],
      description: en[descKey],
    })
  })

  it('preserves unknown custom modes and options verbatim', () => {
    expect(localizeModeChoice('vendor-custom', 'Custom Mode', 'Agent custom description', zhT)).toEqual({
      label: 'Custom Mode',
      description: 'Agent custom description',
    })
    expect(localizeCollaborationChoice('pair', 'Pair Mode', 'Pair programming', zhT)).toEqual({
      label: 'Pair Mode',
      description: 'Pair programming',
    })
    expect(localizeSpeedChoice('ultra', 'Ultra', 'Experimental speed', zhT)).toEqual({
      label: 'Ultra',
      description: 'Experimental speed',
    })
  })

  it('recognizes and localizes collaboration mode group and options', () => {
    expect(isCollaborationModeOption({ id: 'collaboration_mode' })).toBe(true)
    expect(isCollaborationModeOption({ id: 'config:collaboration-mode' })).toBe(true)
    expect(isCollaborationModeOption({ id: 'config:collaboration_mode' })).toBe(true)
    expect(isCollaborationModeOption({ id: 'mode' })).toBe(false)
    expect(localizeCollaborationGroupTitle(zhT)).toBe(zh.collabGroupTitle)
    for (const value of ['default', 'code', 'normal']) {
      expect(localizeCollaborationChoice(value, value, null, zhT)).toEqual({
        label: zh.collabChoiceDefault,
        description: zh.collabDescDefault,
      })
    }
    expect(localizeCollaborationChoice('plan', 'Plan', null, zhT)).toEqual({
      label: zh.collabChoicePlan,
      description: zh.collabDescPlan,
    })
  })

  it('recognizes and localizes speed options without mutating write payloads', () => {
    for (const option of [
      { id: 'speed' },
      { id: 'fast' },
      { id: 'fast_mode' },
      { id: 'fast-mode' },
      { id: 'reasoning_speed' },
      { id: 'custom-id', category: 'speed' },
    ]) {
      expect(isSpeedControlOption(option)).toBe(true)
    }
    expect(isSpeedControlOption({ id: 'collaboration_mode' })).toBe(false)
    expect(localizeSpeedGroupTitle(zhT)).toBe(zh.speedOptionTitle)
    for (const value of ['standard', 'normal', 'default', false, 'off']) {
      expect(localizeSpeedChoice(value, 'Raw', null, zhT)).toEqual({
        label: zh.speedChoiceStandard,
        description: zh.speedDescStandard,
      })
    }
    for (const value of ['fast', 'turbo', true, 'on']) {
      expect(localizeSpeedChoice(value, 'Raw', null, zhT)).toEqual({
        label: zh.speedChoiceFast,
        description: zh.speedDescFast,
      })
    }
  })

  it('recognizes plan choice values', () => {
    expect(isPlanChoiceValue('plan')).toBe(true)
    expect(isPlanChoiceValue('Plan')).toBe(true)
    expect(isPlanChoiceValue('default')).toBe(false)
    expect(isPlanChoiceValue(true)).toBe(false)
  })
})

describe('AgentSessionMenu unified single-trigger and first-level flattening', () => {
  type Tree = { type: unknown; props: Record<string, unknown> & { children?: unknown } }
  function flattenNodes(node: unknown): Tree[] {
    if (Array.isArray(node)) return node.flatMap(flattenNodes)
    if (typeof node !== 'object' || node === null || !('props' in node)) return []
    const item = node as Tree
    return [item, ...flattenNodes(item.props.children), ...flattenNodes(item.props.anchor)]
  }

  const codexSnapshot = (collabValue: 'default' | 'plan'): AcpAgentSessionSnapshotView => ({
    sessionId: 's1',
    profileId: 'codex',
    agentRuntime: 'codex',
    freshness: 'live',
    editable: true,
    modes: null,
    currentModeId: null,
    contextUsage: null,
    note: null,
    configOptions: [
      {
        type: 'select',
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue: 'auto-review',
        options: [
          { value: 'auto-review', name: 'Auto review' },
          { value: 'full-auto', name: 'Full auto' },
          { value: 'danger-full-access', name: 'Full access' },
        ],
      },
      {
        type: 'select',
        id: 'collaboration_mode',
        name: 'Collaboration Mode',
        currentValue: collabValue,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
      {
        type: 'select',
        id: 'speed',
        name: 'Speed',
        currentValue: 'fast',
        options: [
          { value: 'standard', name: 'Standard' },
          { value: 'fast', name: 'Fast' },
        ],
      },
    ],
  })

  it('renders a single trigger, flattens <=5 secondary non-speed groups, and keeps protocol writes intact', () => {
    const groups = agentControlMenuGroups(codexSnapshot('plan'), zhT)
    const primary = primaryAgentControlGroup(groups)!
    const onSelect = vi.fn()
    const tree = AgentSessionMenu({
      groups,
      primaryGroup: primary,
      label: primary.current,
      t: zhT,
      open: true,
      onOpenChange: vi.fn(),
      onSelect,
    }) as Tree

    const allNodes = flattenNodes(tree)
    const triggers = allNodes.filter((n) => n.type === 'button' && n.props['data-acp-agent-menu-trigger'] === '')
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.props['data-acp-plan-active']).toBe('')
    expect(flattenNodes(triggers[0]).some((n) => n.type === IconPlanOutlineMedium)).toBe(true)
    const labelText = flattenNodes(triggers[0])
      .flatMap((n) => (Array.isArray(n.props.children) ? n.props.children : [n.props.children]))
      .filter((v): v is string => typeof v === 'string')
      .join('')
    expect(labelText).toBe(`${zh.modeLabelAutoReview} · ${zh.collabTriggerPlanSuffix}`)

    const menuNode = (Array.isArray(tree.props.children) ? tree.props.children[0] : tree.props.children) as Tree
    const items = menuNode.props.items as { id: string; text?: string; submenu?: unknown }[]
    const selectedIds = menuNode.props.selectedIds as string[]
    expect(items.some((item) => item.text === zh.collabGroupTitle)).toBe(true)
    expect(items.some((item) => item.submenu !== undefined)).toBe(false)
    expect(selectedIds).toEqual([
      JSON.stringify(['config:mode', 'config:mode:auto-review']),
      JSON.stringify(['config:collaboration_mode', 'config:collaboration_mode:plan']),
    ])
    ;(menuNode.props.onSelect as (id: string) => void)(
      JSON.stringify(['config:collaboration_mode', 'config:collaboration_mode:default']),
    )
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        label: zh.collabChoiceDefault,
        write: { kind: 'config', id: 'collaboration_mode', value: 'default' },
      }),
    )
  })

  it('uses submenu drill-down only for unknown custom groups with > 5 choices', () => {
    const largeSnapshot: AcpAgentSessionSnapshotView = {
      sessionId: 's1',
      profileId: 'custom',
      freshness: 'live',
      editable: true,
      modes: [{ id: 'auto', name: 'Auto' }],
      currentModeId: 'auto',
      contextUsage: null,
      note: null,
      configOptions: [
        {
          type: 'select',
          id: 'profile_theme',
          name: 'Profile Theme',
          currentValue: 't1',
          options: ['t1', 't2', 't3', 't4', 't5', 't6'].map((v) => ({ value: v, name: v })),
        },
      ],
    }
    const groups = agentControlMenuGroups(largeSnapshot, zhT)
    const primary = primaryAgentControlGroup(groups)!
    const tree = AgentSessionMenu({
      groups,
      primaryGroup: primary,
      label: primary.current,
      t: zhT,
      open: true,
      onOpenChange: vi.fn(),
      onSelect: vi.fn(),
    }) as Tree
    const menuNode = (Array.isArray(tree.props.children) ? tree.props.children[0] : tree.props.children) as Tree
    const items = menuNode.props.items as { id: string; submenu?: unknown[] }[]
    const submenuRow = items.find((item) => item.id === 'setting:config:profile_theme')
    expect(submenuRow).toBeDefined()
    expect(submenuRow?.submenu?.length).toBeGreaterThan(5)
  })

  it('localizes all four live Codex 2.16.1 mode IDs while keeping wire writes and bypass detection intact', () => {
    const liveCodexSnapshot: AcpAgentSessionSnapshotView = {
      sessionId: 's-codex',
      profileId: 'codex',
      agentRuntime: 'codex',
      freshness: 'live',
      editable: true,
      modes: null,
      currentModeId: null,
      contextUsage: null,
      note: null,
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Approval Preset',
          category: 'mode',
          currentValue: 'agent',
          options: [
            { value: 'read-only', name: 'Read-only', description: 'Codex can read files.' },
            { value: 'workspace-write', name: 'Workspace access', description: 'Codex can edit workspace files.' },
            { value: 'agent', name: 'Auto review', description: 'Codex can edit and run commands.' },
            { value: 'agent-full-access', name: 'Full access', description: 'No restrictions.' },
          ],
        },
      ],
    }
    const groups = agentControlMenuGroups(liveCodexSnapshot, zhT)
    const primary = primaryAgentControlGroup(groups)!
    expect(primary.choices.map((choice) => ({ label: choice.label, write: choice.write }))).toEqual([
      { label: '仅可查看', write: { kind: 'config', id: 'mode', value: 'read-only' } },
      { label: '工作区内修改', write: { kind: 'config', id: 'mode', value: 'workspace-write' } },
      { label: '自动审查', write: { kind: 'config', id: 'mode', value: 'agent' } },
      { label: '完全权限', write: { kind: 'config', id: 'mode', value: 'agent-full-access' } },
    ])
    expect(bypassChoice(primary, primary.choices[2])).toBe(false)
    expect(bypassChoice(primary, primary.choices[3])).toBe(true)
  })
})

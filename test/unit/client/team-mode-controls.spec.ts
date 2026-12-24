import { expect, it } from 'vitest'
import { teamModeLabel, teamModeChoices } from '../../../src/contract/session-modes.ts'
import type { AcpAgentSessionSnapshotView } from '../../../src/client/data/acp-remote.ts'
const snapshot = (patch: Partial<AcpAgentSessionSnapshotView> = {}): AcpAgentSessionSnapshotView => ({
  sessionId: 'a',
  profileId: 'devin',
  freshness: 'live',
  editable: true,
  configOptions: null,
  modes: [
    { id: 'code', name: 'Code' },
    { id: 'plan', name: 'Plan' },
  ],
  currentModeId: 'code',
  contextUsage: null,
  note: null,
  ...patch,
})
it('limits the menu to canonical modes, without model, reasoning or unrelated settings', () => {
  const choices = teamModeChoices(
    snapshot({
      configOptions: [
        { id: 'model', type: 'select', name: 'Model', currentValue: 'm', options: [{ value: 'm', name: 'Model' }] },
        {
          id: 'custom-mode',
          category: 'mode',
          type: 'select',
          name: 'Session Mode',
          currentValue: 'code',
          options: [{ value: 'plan', name: 'Plan' }],
        },
      ],
    }),
  )
  expect(choices).toEqual([
    {
      id: 'plan',
      name: 'Plan',
      label: 'Session Mode: Plan',
      current: false,
      write: { kind: 'config', id: 'custom-mode', value: 'plan' },
    },
  ])
})
it('uses the legacy member mode RPC when a separate setting named mode is categorized as a model', () => {
  const view = snapshot({
    configOptions: [
      {
        type: 'select',
        category: 'model',
        id: 'mode',
        name: 'Model',
        currentValue: 'small',
        options: [{ value: 'small', name: 'Small' }],
      },
    ],
  })
  expect(teamModeLabel(view, 'Unknown')).toBe('Code')
  expect(teamModeChoices(view).map(({ write }) => write)).toEqual([
    { kind: 'mode', id: 'code' },
    { kind: 'mode', id: 'plan' },
  ])
})
it('labels pending modes first while preserving confirmed values outside the advertised roster', () => {
  expect(teamModeLabel(snapshot({ pendingModeId: 'plan' }), 'Unknown')).toBe('Plan')
  expect(teamModeLabel(snapshot({ pendingModeId: 'removed' }), 'Unknown')).toBe('Code')
  expect(teamModeLabel(snapshot({ currentModeId: 'confirmed', modes: [] }), 'Unknown')).toBe('confirmed')
  expect(
    teamModeLabel(
      snapshot({
        configOptions: [{ id: 'mode', type: 'select', name: 'Mode', currentValue: 'confirmed', options: [] }],
        modes: null,
        currentModeId: null,
      }),
      'Unknown',
    ),
  ).toBe('confirmed')
})

import { describe, expect, it } from 'vitest'
import {
  ACP_SNAPSHOT_TOTAL_CODE_UNITS,
  acpOptionsSnapshotOf,
  toOptionsSnapshotRecord,
} from '../../../src/persistence/options-snapshot.ts'

describe('options-snapshot slash command persistence', () => {
  it('round-trips normalized slash commands alongside session controls', () => {
    const snapshot = acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: 'model',
          category: 'model',
          name: 'Model',
          currentValue: 'neon-high',
          options: [{ value: 'neon-high', name: 'Gemini Neon High' }],
        },
      ],
      'auto',
      'fp-1',
      1_700_000_000_000,
      {
        commands: [
          { name: 'swarm', description: 'Run a swarm of agents.', kind: 'command' },
          {
            name: 'review-branch',
            description: 'Review changes against base branch.',
            inputHint: 'branch name',
            kind: 'command',
          },
          { name: 'adapter-review', description: 'Review ACP adapter boundaries.', kind: 'skill', origin: 'workspace' },
        ],
      },
    )

    expect(snapshot.commands).toEqual([
      { name: 'swarm', description: 'Run a swarm of agents.', kind: 'command' },
      {
        name: 'review-branch',
        description: 'Review changes against base branch.',
        inputHint: 'branch name',
        kind: 'command',
      },
      { name: 'adapter-review', description: 'Review ACP adapter boundaries.', kind: 'skill', origin: 'workspace' },
    ])
    expect(toOptionsSnapshotRecord(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot)
  })

  it('trims large command catalogs under the 16KB budget without dropping model, mode, or usage controls', () => {
    const hugeCommands = Array.from({ length: 90 }, (_, idx) => ({
      name: `command_${String(idx)}`,
      description: 'X'.repeat(250),
      inputHint: 'Y'.repeat(100),
    }))
    const snapshot = acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: 'model',
          category: 'model',
          name: 'Model',
          currentValue: 'gpt-5.4',
          options: [
            { value: 'gpt-5.4', name: 'GPT-5.4' },
            { value: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
          ],
        },
        {
          type: 'select',
          id: 'mode',
          category: 'mode',
          name: 'Mode',
          currentValue: 'auto',
          options: [
            { value: 'auto', name: 'Auto' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
      'auto',
      'fp-budget',
      1_700_000_000_000,
      {
        contextUsage: { used: 12_000, size: 512_000, cost: null },
        commands: hugeCommands,
      },
    )

    expect(JSON.stringify(snapshot).length).toBeLessThanOrEqual(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
    expect(snapshot.options.map((o) => o.id)).toEqual(['model', 'mode'])
    expect(snapshot.options[0]?.values).toEqual(['gpt-5.4', 'gpt-5.4-mini'])
    expect(snapshot.contextUsage).toEqual({ used: 12_000, size: 512_000, cost: null })
    expect(snapshot.commands?.length).toBeGreaterThan(0)
  })
})

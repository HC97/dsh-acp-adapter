import { describe, expect, it, vi } from 'vitest'
import {
  HOST_BUILTIN_SLASH_COMMANDS,
  isHostConflictCommand,
  NativeCommandDirectory,
} from '../../../src/client/ui/NativeCommandDirectory.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

const hookState = vi.hoisted(() => ({ query: '' }))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useState: () => [
    hookState.query,
    (next: string) => {
      hookState.query = next
    },
  ],
}))

type Tree = { type: unknown; props: Record<string, unknown> & { children?: unknown } }

function flatten(node: unknown): Tree[] {
  if (Array.isArray(node)) return node.flatMap(flatten)
  if (typeof node !== 'object' || node === null || !('props' in node)) return []
  const item = node as Tree
  return [item, ...flatten(item.props.children)]
}

function makeT(dictionary: typeof en) {
  return (key: keyof typeof en, params?: Record<string, unknown>): string => {
    let text: string = dictionary[key]
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, String(v))
    return text
  }
}

describe('NativeCommandDirectory', () => {
  it('recognizes all DSH built-in conflict slash commands', () => {
    for (const name of ['plan', 'compact', 'permission', 'model', 'goal', 'export', 'feedback', 'clear', 'help']) {
      expect(HOST_BUILTIN_SLASH_COMMANDS.has(name)).toBe(true)
      expect(isHostConflictCommand(name)).toBe(true)
      expect(isHostConflictCommand(name.toUpperCase())).toBe(true)
    }
    expect(isHostConflictCommand('review')).toBe(false)
    expect(isHostConflictCommand('init')).toBe(false)
  })

  it('renders clickable command buttons, insert hint, and conflict badges', () => {
    hookState.query = ''
    const close = vi.fn()
    const onSelectCommand = vi.fn()
    const directory = {
      connectionId: 'conn-1',
      commands: [
        { name: 'review', description: 'Review diff', inputHint: 'branch' },
        { name: 'plan', description: 'Agent plan command' },
      ],
    }
    const t = makeT(zh)
    const modal = NativeCommandDirectory({ directory, owner: 'codex', t, close, onSelectCommand }) as Tree
    expect(modal.props.description).toBe(zh.agentCommandsInsertHint)

    const all = flatten(modal)
    const buttons = all.filter((node) => node.type === 'button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.props['aria-label']).toBe(t('agentCommandInsertAria', { name: 'review' }))
    expect(buttons[1]!.props['aria-label']).toBe(t('agentCommandInsertAria', { name: 'plan' }))

    // Only the conflicting command (/plan) gets the DSH built-in conflict badge.
    const reviewTexts = flatten(buttons[0]).flatMap((n) =>
      Array.isArray(n.props.children) ? n.props.children : [n.props.children],
    )
    expect(reviewTexts).not.toContain(zh.agentCommandHostConflictBadge)

    const planSpans = flatten(buttons[1]).filter((n) => n.type === 'span' && typeof n.props.title === 'string')
    expect(planSpans).toHaveLength(1)
    expect(planSpans[0]!.props.title).toBe(t('agentCommandHostConflictHint', { name: 'plan' }))
    expect(planSpans[0]!.props.children).toBe(zh.agentCommandHostConflictBadge)

    ;(buttons[0]!.props.onClick as () => void)()
    expect(onSelectCommand).toHaveBeenCalledExactlyOnceWith(directory.commands[0])
    expect(close).toHaveBeenCalledOnce()
  })

  it('filters commands by search query in English as well', () => {
    hookState.query = 'compact'
    const modal = NativeCommandDirectory({
      directory: {
        connectionId: 'conn-2',
        commands: [
          { name: 'review', description: 'Review changes' },
          { name: 'compact', description: 'Compact context' },
        ],
      },
      owner: 'codex',
      t: makeT(en),
      close: vi.fn(),
      onSelectCommand: vi.fn(),
    }) as Tree
    expect(modal.props.description).toBe(en.agentCommandsInsertHint)
    const buttons = flatten(modal).filter((node) => node.type === 'button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.props['aria-label']).toBe('Insert command /compact')
  })
})

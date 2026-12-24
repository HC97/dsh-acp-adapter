import { describe, expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import type { AcpScopeSnapshot } from '../../../src/client/data/logic.ts'

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Fragment: Symbol.for('react.fragment'),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...props, children: children.length === 1 ? children[0] : children },
  }),
  useLayoutEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
  useContext: () => undefined,
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}))

import { installAcpModelLabelIcon } from '../../../src/client/ui/acp-model-label-icon.ts'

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

describe('installAcpModelLabelIcon', () => {
  it('decorates owned ACP model label fallbacks with AGY and Codex brand icons while leaving native models untouched', () => {
    const slots = new SlotCore()
    const root = slots.register(
      {
        name: 'root',
        children: {
          'conversation.input.model': { kind: 'single', scope: 'session' },
        },
      } as never,
      () => null,
    )
    const NativeModelPicker = (props: Record<string, unknown>) => {
      const renderSlot = props.renderSlot as (key: string, owner: unknown, options?: { fallback?: unknown }) => unknown
      return {
        type: 'native-model-picker',
        props: {
          children: [
            renderSlot(
              'conversation.input.model.label',
              { provider: { id: 'acp-antigravity' } },
              { fallback: 'Gemini 3.1 Pro' },
            ),
            renderSlot('conversation.input.model.label', { provider: { id: 'acp-codex' } }, { fallback: 'GPT-5.4' }),
            renderSlot('conversation.input.model.label', { provider: { id: 'deepseek' } }, { fallback: 'DeepSeek V3' }),
          ],
        },
      }
    }
    slots.register(
      {
        name: 'conversation.input.model',
        module: '@deepseek-ai/dsh-client-ui-model-selection',
        children: {
          'conversation.input.model.label': { kind: 'single', scope: 'session', inline: true },
        },
      } as never,
      NativeModelPicker as never,
    )

    const cleanups: (() => void)[] = []
    const ctx = {
      slots: Object.assign(slots, {
        inject: (_name: string, setup: () => () => void) => cleanups.push(setup()),
      }),
    }
    const snapshot: AcpScopeSnapshot = {
      status: 'ready',
      revision: 1,
      writable: true,
      value: {
        agents: {
          antigravity: { name: 'Antigravity', command: 'agy', runtime: 'antigravity' } as never,
          codex: { name: 'Codex', command: 'codex-acp', runtime: 'codex' } as never,
        },
      },
    }

    installAcpModelLabelIcon(ctx as never, {
      routes: {
        getSnapshot: () => ({ providers: ['acp-antigravity', 'acp-codex'], historicalProviders: [] }),
        subscribe: () => () => {},
      },
      settings: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
      },
    })

    const winner = slots.entriesOfSlot('conversation.input.model')[0]
    expect(winner?.registrant).toBe('acp-model-label-icon')

    const rendered = expand(
      (winner!.component as (p: Record<string, unknown>) => unknown)({
        renderSlot: (_key: string, _owner: unknown, options?: { fallback?: unknown }) => options?.fallback ?? null,
      }),
    )
    const icons = allNodes(rendered)
      .map((node) => node.props['data-acp-agent-icon'])
      .filter((value): value is string => typeof value === 'string')

    expect(icons).toEqual(['antigravity-acp', 'codex-acp'])

    for (const stop of cleanups.reverse()) stop()
    root()
  })
})

import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { maskIncompleteTurns, UsageView } from '../../../src/client/ui/statistics.ts'
import { zh } from '../../../src/client/ui/locales.ts'

vi.mock('react', async () => {
  const { createRequire } = await import('node:module')
  return createRequire(import.meta.url)('react')
})
vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({ IconDatabaseOutlineRegular: () => null }))
describe('ACP cache visibility', () => {
  it('keeps measured steps and fully reported turns in the optional statistics table', () => {
    const step = { context: 100, cacheRead: 25 }
    const complete = { cacheHit: 0.25, steps: [step, { context: 0, cacheRead: null }] }
    const turns = [
      complete,
      ...[75, null].map((context) => ({ cacheHit: 0.25, steps: [step, { context, cacheRead: null }] })),
    ]
    const view = maskIncompleteTurns({ turns })
    expect(view.turns.map((t) => t.cacheHit)).toEqual([0.25, null, null])
    expect(view.turns[0]).toBe(complete)
    expect(view.turns[1]?.steps[0]).toBe(step)
    expect(turns[1]?.cacheHit).toBe(0.25)
  })
  it.each(['compact', 'detailed'])('never displays an unreported rate in %s mode', (mode) => {
    const render = (coverage: 'partial' | 'unknown' | null) =>
      renderToStaticMarkup(
        h(UsageView, {
          copy: (key) => zh[key],
          Native: () => h('span', null, 'native'),
          props: {
            usePerformanceUsage: () => mode,
            useProjection: (key: string) =>
              key === 'acpCacheCoverage'
                ? coverage
                : {
                    uncachedInputTokens: 75,
                    cacheReadTokens: coverage === 'partial' ? 60 : 0,
                    cacheWriteTokens: 0,
                    outputTokens: 25,
                  },
            t: (key: string, params?: { count?: string }) => params?.count ?? key,
          },
        }),
      )
    for (const coverage of ['partial', 'unknown'] as const) {
      const text = render(coverage)
      expect(text).toContain('data-composer-stat="usage"')
      expect(text).toContain(coverage === 'partial' ? '缓存数据不全' : '缓存未知')
      expect(text).not.toContain('%')
      if (mode === 'detailed') expect(text).toContain(coverage === 'partial' ? '160' : '100')
    }
    expect(render(null)).toContain('native')
  })
})

import { IconDatabaseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CacheCoverage } from '../../contract/cache-coverage.ts'
import { formatCompactContextTokens } from './AcpContextMeter.ts'
import css from './AcpContextMeter.module.css'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h, useId, useRef, useLayoutEffect, useMemo, type ComponentType } from 'react'
import { composeStockSlot, type EntryProps } from './native-tool-renderer.ts'
import type { AcpTranslate } from './agent-settings-types.ts'

type StatsSnapshot = {
  turns: readonly {
    cacheHit: number | null
    steps: readonly { context: number | null; cacheRead: number | null }[]
  }[]
}

// A mixed turn in the experimental Stats view uses only measured steps as
// its denominator. Leave those individual rows intact, omit the turn rate.
export function maskIncompleteTurns(snapshot: StatsSnapshot): StatsSnapshot {
  let changed = false
  const turns = snapshot.turns.map((turn) => {
    if (turn.cacheHit == null || !turn.steps.some((step) => step.context !== 0 && step.cacheRead == null)) return turn
    changed = true
    return { ...turn, cacheHit: null, cacheRead: null, cacheWrite: null, cacheContext: null }
  })
  return changed ? { ...snapshot, turns } : snapshot
}

// rc.4 computes its last row directly from non-optional token buckets. No
// slot exists for an individual cell. Confine the fallback to the stock
// view's own footer, including when the user enables totals after mounting.
function StatsTable({
  Native,
  props,
  explanation,
}: {
  Native: ComponentType<EntryProps>
  props: EntryProps
  explanation?: string
}) {
  const root = useRef<HTMLDivElement>(null)
  const useStats = props.useStats as <T>(selector: (value: StatsSnapshot) => T) => T
  const filtered = useMemo(() => {
    const views = new WeakMap<StatsSnapshot, StatsSnapshot>()
    return <T>(select: (value: StatsSnapshot) => T) =>
      useStats((value) => {
        let view = views.get(value)
        if (!view) {
          view = maskIncompleteTurns(value)
          views.set(value, view)
        }
        return select(view)
      })
  }, [useStats])
  useLayoutEffect(() => {
    const el = root.current
    if (!el || !explanation) return
    let original: { cell: HTMLElement; text: string; title: string | null; missing: string | undefined } | undefined
    const unknown = typeof props.t === 'function' ? props.t('unknown') : undefined
    const sync = () => {
      const cell = el.querySelector<HTMLElement>('tfoot td[data-column="cache"]')
      if (!cell) return
      if (cell.textContent === '—' && cell.title === unknown) {
        original = undefined
        return
      }
      if (cell !== original?.cell || cell.textContent !== '—' || cell.title !== explanation) {
        original = {
          cell,
          text: cell.textContent === '—' && cell === original?.cell ? original.text : (cell.textContent ?? ''),
          title: cell.title === explanation && cell === original?.cell ? original.title : cell.getAttribute('title'),
          missing: cell === original?.cell ? original.missing : cell.dataset.missing,
        }
      }
      if (cell.textContent !== '—') cell.textContent = '—'
      if (cell.title !== explanation) cell.title = explanation
      cell.dataset.missing = 'true'
    }
    const observer = new MutationObserver(sync)
    observer.observe(el, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['title'],
    })
    sync()
    return () => {
      observer.disconnect()
      if (!original) return
      const { cell, text, title, missing } = original
      if (cell.textContent === '—' && cell.title === unknown) return
      if (cell.textContent === '—') cell.textContent = text
      if (cell.title === explanation) {
        if (title === null) cell.removeAttribute('title')
        else cell.title = title
      }
      if (missing === undefined) delete cell.dataset.missing
      else cell.dataset.missing = missing
    }
  }, [explanation, props.t])
  return h(
    'div',
    { ref: root, style: { display: 'contents' } },
    h(Native, { ...props, useStats: explanation ? filtered : useStats }),
  )
}

// RC.2's full-session totals sum the token meter even when no assistant
// message supplied per-attempt counts. Keep the native data and all controls.
// The scope comes from committed ACP replies, never a pending model selection.
function StatsView({
  Native,
  props,
  copy,
}: {
  Native: ComponentType<EntryProps>
  props: EntryProps
  copy: AcpTranslate
}) {
  const { useProjection } = props as unknown as PropsRuntime<'conversation.view'>
  const acp = useProjection('acpExecution', (value) => value?.ownModelRequest === 'acp')
  const readUntypedProjection = useProjection as unknown as <T>(key: string, select: (value: unknown) => T) => T
  const hasRecordedUsage = readUntypedProjection('tokenUsage', (value) => {
    const buckets = value as
      | {
          readonly uncachedInputTokens?: number
          readonly cacheReadTokens?: number
          readonly cacheWriteTokens?: number
          readonly outputTokens?: number
        }
      | undefined
    return (
      buckets !== undefined &&
      (buckets.uncachedInputTokens ?? 0) +
        (buckets.cacheReadTokens ?? 0) +
        (buckets.cacheWriteTokens ?? 0) +
        (buckets.outputTokens ?? 0) >
        0
    )
  })
  const coverage = useProjection('acpCacheCoverage')
  const t = props.t
  // StatsView permanently cancels its paging lease on unmount. Preserve
  // the exact element path across all changes to the reporting coverage.
  if (!acp || hasRecordedUsage || typeof t !== 'function')
    return h(StatsTable, {
      Native,
      props,
      ...(coverage && typeof props.useStats === 'function' ? { explanation: copy('cacheExplanation') } : {}),
    })
  return h(StatsTable, {
    Native,
    props: {
      ...props,
      t: (key: string, ...args: unknown[]) => {
        const original = t(key, ...args)
        if (key === 'totals.full' || key === 'totals.window') return `${original} · ${copy('statsUsageUnknown')}`
        if (key === 'totals.full.title' || key === 'totals.window.title' || key === 'column.context.title')
          return `${original}\n${copy('statsUsageExplanation')}`
        return original
      },
    },
  })
}

interface UsageTotals {
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
}

// Only the native Usage pill's percentage and cache-read row assume full
// coverage. Leave its sibling (speed), complete samples and other providers alone.
export function UsageView({
  Native,
  props,
  copy,
}: {
  Native: ComponentType<EntryProps>
  props: EntryProps
  copy: AcpTranslate
}) {
  const { useProjection, usePerformanceUsage, t } = props as unknown as {
    useProjection: (key: 'acpCacheCoverage') => CacheCoverage | null | undefined
    usePerformanceUsage: (selector: (value: string) => string) => string
    t: (key: string, params?: Record<string, string>) => string
  }
  const coverage = useProjection('acpCacheCoverage')
  const usage = (useProjection as unknown as (key: 'tokenUsage') => UsageTotals | undefined)('tokenUsage')
  const mode = usePerformanceUsage((value) => value)
  const panel = useId()
  if (!coverage || !usage) return h(Native, props)
  const total = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens
  if (!total) return null
  const label = copy(coverage === 'partial' ? 'cachePartial' : 'cacheUnknown')
  const icon = h(IconDatabaseOutlineRegular, { size: 14 })
  const totalText = t('message.turnUsage.count', { count: formatCompactContextTokens(total, copy) })
  const title = t('stats.dialog.usageTitle')
  if (mode === 'compact')
    return h(
      'span',
      {
        className: css.trigger,
        style: { cursor: 'default' },
        'data-composer-stat': 'usage',
        title: copy('cacheExplanation'),
        'data-acp-cache': coverage,
      },
      icon,
      label,
    )
  const row = (key: string, value: string | number) =>
    h(
      'div',
      { className: css.row },
      h('dt', null, t('message.turnUsage.' + key)),
      h('dd', null, value.toLocaleString()),
    )
  return h(
    'span',
    { className: css.root, 'data-acp-cache': coverage },
    h(
      'button',
      {
        type: 'button',
        'data-composer-stat': 'usage',
        className: css.trigger,
        popoverTarget: panel,
        'aria-haspopup': 'dialog',
      },
      icon,
      totalText,
      ' · ',
      label,
    ),
    h(
      'div',
      { id: panel, popover: 'auto', role: 'dialog', 'aria-label': title, className: css.panel },
      h('div', { className: css.header }, title, h('span', { className: css.figures }, total.toLocaleString())),
      h(
        'dl',
        { className: css.rows, 'data-session-stats-usage': '' },
        row('cacheHit', label),
        row('input', usage.uncachedInputTokens),
        row('cacheRead', coverage === 'partial' ? usage.cacheReadTokens.toLocaleString() + ' · ' + label : label),
        usage.cacheWriteTokens > 0 ? row('cacheWrite', usage.cacheWriteTokens) : null,
        row('output', usage.outputTokens),
      ),
      h('div', { className: css.headline }, copy('cacheExplanation')),
    ),
  )
}

export function installStatsSupport(ctx: Context): void {
  const copy = ctx.locale.bind('acpActivity')
  composeStockSlot(
    ctx,
    'conversation.composer.dock',
    '@deepseek-ai/dsh-client-ui-chat',
    { id: 'usage' },
    'acp-cache-coverage',
    (Native, props) => h(UsageView, { Native, props, copy }),
  )
  composeStockSlot(
    ctx,
    'conversation.view',
    '@deepseek-ai/dsh-experimental-client-ui-stats',
    { id: 'stats' },
    'acp-stats-usage',
    (Native, props) => h(StatsView, { Native, props, copy }),
  )
}

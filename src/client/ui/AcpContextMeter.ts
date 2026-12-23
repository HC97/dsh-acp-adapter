import type { Context } from '@deepseek-ai/cordis'
import type { RemoteStreamFactory } from '@deepseek-ai/dsh-api-gateway/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { Tooltip, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h, useCallback, useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { supportsAcpSessionControls } from '../../contract/model-transition.ts'
import type { AcpOwnedRoutesView } from '../../contract/remote.ts'
import type { AcpAgentSessionSnapshotView, AcpRemoteLike } from '../data/acp-remote.ts'
import { agentSessionStream } from '../data/agent-session-stream.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import css from './AcpContextMeter.module.css'

/** Ring geometry matching DSH's native ContextMeter: 14px viewBox, 2px stroke. */
const RADIUS = 5.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/** Split marker so the localized headline preserves locale word order around the highlighted reading. */
const READING_SLOT = '\u0000'

/** Format a token count compactly using localized K/M templates. */
export function formatCompactContextTokens(
  value: number,
  t: (key: 'contextMeterNumberThousand' | 'contextMeterNumberMillion', params: { value: string }) => string,
): string {
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return t('contextMeterNumberThousand', { value: scaled(value / 1_000) })
  return t('contextMeterNumberMillion', { value: scaled(value / 1_000_000) })
}

export interface AcpContextMeterDeps {
  readonly remote: AcpRemoteLike
  readonly streamFactory: RemoteStreamFactory
  readonly routeOwnership: ObservableSnapshot<AcpOwnedRoutesView>
  readonly getDefaultSelection: () => Promise<{ provider: string; model: string } | undefined>
  readonly watchDefaultProvider: ComposerDefaultProvider['watchDefaultProvider']
}

export type AcpContextMeterProps = PropsRuntime<'conversation.composer.dock'> &
  PropsLocale<'acpActivity'> &
  Pick<ComposerDefaultProvider, 'watchDefaultProvider'> & {
    getDefaultSelection(): Promise<{ provider: string; model: string } | undefined>
    readonly remote: AcpRemoteLike
    readonly streamFactory: RemoteStreamFactory
    readonly useRouteOwnership: UseRouteOwnership
  }

/** Native-style `◯ X%` context ring and click-open detail popover below the composer for ACP sessions. */
export function AcpContextMeter({
  sessionId,
  useProjection,
  useDocumentPortal,
  t,
  remote,
  streamFactory,
  useRouteOwnership,
  getDefaultSelection,
  watchDefaultProvider,
}: AcpContextMeterProps): ReactNode {
  const projection = useProjection('modelSelection')
  const supportsPreselection = supportsAcpSessionControls(useProjection('agentPreset'))
  const selection = composerSelection(projection, useComposerDefault(getDefaultSelection, watchDefaultProvider))
  const provider = selection?.provider
  const model = selection?.model
  const isAcp = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const selectedProvider = isAcp ? provider : undefined
  const Portal = useDocumentPortal()
  const [snapshot, setSnapshot] = useState<AcpAgentSessionSnapshotView | null>(null)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const epoch = useRef(0)
  const anchorName = `--dsh-acp-context-${useId().replace(/[^\w-]/g, '')}`

  useEffect(() => {
    const current = ++epoch.current
    setOpen(false)
    setSnapshot(null)
    if (selectedProvider === undefined || sessionId === undefined) return
    const stream = agentSessionStream(
      remote,
      streamFactory,
      supportsPreselection ? { sessionId, provider: selectedProvider } : sessionId,
      (value) => {
        if (current !== epoch.current) return
        setSnapshot(value)
      },
      () => {
        if (current !== epoch.current) return
      },
    )
    stream.start()
    return () => {
      ++epoch.current
      void stream.dispose()
    }
  }, [selectedProvider, model, supportsPreselection, remote, streamFactory, sessionId])

  const usage =
    selectedProvider !== undefined &&
    sessionId !== undefined &&
    snapshot !== null &&
    snapshot.sessionId === sessionId &&
    `acp-${snapshot.profileId}` === selectedProvider &&
    snapshot.contextUsage !== null &&
    snapshot.contextUsage.size > 0
      ? snapshot.contextUsage
      : null

  const available = usage !== null
  useDismissOnOutsidePointer(rootRef, open && available, setOpen, panelRef)

  useEffect(() => {
    if (!available && open) setOpen(false)
  }, [available, open])

  const closeOnEscape = useCallback((event: KeyboardEvent): void => {
    if (event.key === 'Escape') setOpen(false)
  }, [])

  if (usage === null) return null

  const rawPercent = Number.isFinite(usage.percent) ? usage.percent : (usage.used / usage.size) * 100
  const percent = Math.max(0, Math.min(100, Math.round(rawPercent)))
  const reading = `${percent}%`
  const [headBefore = '', headAfter = ''] = t('contextMeterAria', { percent: READING_SLOT })
    .split(READING_SLOT)
    .map((part) => part.trim())
  const tokensText = t('contextMeterTokens', {
    used: formatCompactContextTokens(usage.used, t),
    size: formatCompactContextTokens(usage.size, t),
  })
  const ariaLabel = t('contextMeterAria', { percent: reading })

  return h(
    'span',
    {
      ref: rootRef,
      style: { anchorName } as CSSProperties,
      className: css.root,
      'data-acp-context-meter': '',
    },
    h(Tooltip, {
      label: ariaLabel,
      side: 'top',
      delayMs: 200,
      disabled: open,
      portal: true,
      children: h(
        'button',
        {
          type: 'button',
          className: css.trigger,
          'aria-label': ariaLabel,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          onClick: () => setOpen((current) => !current),
        },
        h(
          'svg',
          { viewBox: '0 0 14 14', width: '14', height: '14', 'aria-hidden': true },
          h('circle', { className: css.track, cx: '7', cy: '7', r: RADIUS }),
          h('circle', {
            className: css.fill,
            cx: '7',
            cy: '7',
            r: RADIUS,
            strokeDasharray: `${(CIRCUMFERENCE * percent) / 100} ${CIRCUMFERENCE}`,
            transform: 'rotate(-90 7 7)',
          }),
        ),
        h('span', null, reading),
      ),
    }),
    open &&
      h(
        Portal,
        { onKeyDown: closeOnEscape },
        h(
          'div',
          {
            ref: panelRef,
            className: css.panel,
            style: { positionAnchor: anchorName } as CSSProperties,
            role: 'dialog',
            'aria-label': t('contextMeterTitle'),
          },
          h(
            'div',
            { className: css.header },
            h('span', { className: css.headline }, headBefore),
            h('span', { className: css.percent }, reading),
            h('span', { className: css.headline }, headAfter),
            h('span', { className: css.figures }, tokensText),
          ),
          h(
            'div',
            { className: css.bar },
            percent > 0 ? h('div', { className: css.segment, style: { width: `${percent}%` } }) : null,
          ),
          usage.cost !== null &&
            h(
              'dl',
              { className: css.rows },
              h(
                'div',
                { className: css.row },
                h('dt', null, t('contextMeterSessionCost')),
                h('dd', null, t('contextMeterCostValue', { amount: usage.cost.amount, currency: usage.cost.currency })),
              ),
            ),
        ),
      ),
  )
}

/** Register the ACP bottom context meter in DSH's composer dock slot. */
export function installAcpContextMeter(ctx: Context, deps: AcpContextMeterDeps): void {
  ctx.slots.inject('conversation.composer.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer.dock',
        id: 'acp-context-usage',
        order: 2,
        locale: 'acpActivity',
        inject: () => ({
          remote: deps.remote,
          streamFactory: deps.streamFactory,
          hooks: { routeOwnership: deps.routeOwnership },
          getDefaultSelection: deps.getDefaultSelection,
          watchDefaultProvider: deps.watchDefaultProvider,
        }),
      },
      AcpContextMeter,
    ),
  )
}

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteStreamFactory } from '@deepseek-ai/dsh-api-gateway/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ViewerPageTarget } from '@deepseek-ai/dsh-experimental-liveshare-protocol'
import { createElement as h, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { supportsAcpSessionControls } from '../../contract/model-transition.ts'
import type { AcpOwnedRoutesView } from '../../contract/remote.ts'
import type { AcpAgentSessionSnapshotView, AcpRemoteLike } from '../data/acp-remote.ts'
import { agentSessionStream } from '../data/agent-session-stream.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import type { AcpUiFeedback } from '../data/feedback.ts'
import {
  beginFirstTurnIntent,
  confirmsFirstTurnIntent,
  finishFirstTurnIntent,
  firstTurnWriteTimeoutMs,
  readFirstTurnIntent,
} from '../data/first-turn-intent.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import { agentSpeedControlGroup, firstTurnIntentKey, type AgentControlChoice } from './agent-session-controls.ts'
import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import type { SessionAccessSource } from './session-action-access.ts'
import css from './AcpModelSpeedOption.module.css'

const SPEED_PANE_KEY = 'acp-model-speed'

/** Cache latest snapshot per remote + (sessionId, provider) so root ↔ pane switches keep focus & options synchronous. */
const snapshotCaches = new WeakMap<object, Map<string, AcpAgentSessionSnapshotView | null>>()

function readCachedSnapshot(remote: object, key: string | undefined): AcpAgentSessionSnapshotView | null {
  if (!key) return null
  return snapshotCaches.get(remote)?.get(key) ?? null
}

function writeCachedSnapshot(remote: object, key: string | undefined, value: AcpAgentSessionSnapshotView | null): void {
  if (!key) return
  let map = snapshotCaches.get(remote)
  if (!map) {
    map = new Map()
    snapshotCaches.set(remote, map)
  }
  map.set(key, value)
}

export interface AcpModelSpeedDeps {
  readonly remote: AcpRemoteLike
  readonly streamFactory: RemoteStreamFactory
  readonly routeOwnership: ObservableSnapshot<AcpOwnedRoutesView>
  readonly getDefaultSelection: () => Promise<{ provider: string; model: string } | undefined>
  readonly watchDefaultProvider: ComposerDefaultProvider['watchDefaultProvider']
  readonly feedback?: Pick<AcpUiFeedback, 'report'>
  readonly sessionAccessSource?: SessionAccessSource
}

type SharedSpeedInjected = Pick<ComposerDefaultProvider, 'watchDefaultProvider'> & {
  getDefaultSelection(): Promise<{ provider: string; model: string } | undefined>
  readonly remote: AcpRemoteLike
  readonly streamFactory: RemoteStreamFactory
  readonly useRouteOwnership: UseRouteOwnership
  readonly feedback?: Pick<AcpUiFeedback, 'report'>
  readonly sessionAccessSource?: SessionAccessSource
}

function useSpeedSessionState({
  sessionId,
  useProjection,
  useSession,
  useSessionAccess,
  remote,
  streamFactory,
  useRouteOwnership,
  getDefaultSelection,
  watchDefaultProvider,
  t,
}: {
  readonly sessionId: PropsRuntime<'conversation.input.model.options'>['sessionId']
  readonly useProjection: PropsRuntime<'conversation.input.model.options'>['useProjection']
  readonly useSession: PropsRuntime<'conversation.input.model.options'>['useSession']
  readonly useSessionAccess: PropsRuntime<'conversation.input.model.options'>['useSessionAccess']
  readonly remote: AcpRemoteLike
  readonly streamFactory: RemoteStreamFactory
  readonly useRouteOwnership: UseRouteOwnership
  readonly getDefaultSelection: () => Promise<{ provider: string; model: string } | undefined>
  readonly watchDefaultProvider: ComposerDefaultProvider['watchDefaultProvider']
  readonly t: PropsLocale<'acpActivity'>['t']
}) {
  const projection = useProjection('modelSelection')
  const supportsPreselection = supportsAcpSessionControls(useProjection('agentPreset'))
  const sessionTitle = useProjection('title')
  const running = useSession((state) => state.running)
  const optionWriteAllowed = useSessionAccess(sessionId, 'dshAcp/setAgentSessionOption')
  const selection = composerSelection(projection, useComposerDefault(getDefaultSelection, watchDefaultProvider))
  const provider = selection?.provider
  const model = selection?.model
  const isAcp = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const selectedProvider = isAcp ? provider : undefined
  const cacheKey = selectedProvider && sessionId ? `${sessionId}\0${selectedProvider}` : undefined
  const doc = typeof document !== 'undefined' ? document : undefined
  const view: (Window & { __DSH_LIVESHARE_VIEWER__?: ViewerPageTarget }) | null | undefined = doc?.defaultView
  const intentKey =
    supportsPreselection && sessionId && selectedProvider
      ? firstTurnIntentKey(sessionId, selectedProvider, doc?.baseURI, view?.__DSH_LIVESHARE_VIEWER__)
      : undefined
  const [snapshot, setSnapshot] = useState<AcpAgentSessionSnapshotView | null>(() =>
    readCachedSnapshot(remote, cacheKey),
  )
  const epoch = useRef(0)
  const viewSignal = useRef<AbortController | null>(null)

  useEffect(() => {
    const current = ++epoch.current
    setSnapshot(readCachedSnapshot(remote, cacheKey))
    if (selectedProvider === undefined || sessionId === undefined) return
    const abort = new AbortController()
    viewSignal.current = abort
    const stream = agentSessionStream(
      remote,
      streamFactory,
      supportsPreselection ? { sessionId, provider: selectedProvider } : sessionId,
      (value) => {
        if (current !== epoch.current) return
        const pending = readFirstTurnIntent(intentKey)
        if (
          intentKey &&
          pending &&
          value?.sessionId === sessionId &&
          `acp-${value.profileId}` === selectedProvider &&
          confirmsFirstTurnIntent(value, pending)
        )
          finishFirstTurnIntent(intentKey, pending)
        writeCachedSnapshot(remote, cacheKey, value)
        setSnapshot(value)
      },
      () => {
        if (current !== epoch.current) return
        setSnapshot((value) => {
          const stale =
            value === null ? null : { ...value, editable: false, modeWritable: false, freshness: 'stale' as const }
          writeCachedSnapshot(remote, cacheKey, stale)
          return stale
        })
      },
    )
    stream.start()
    return () => {
      ++epoch.current
      abort.abort()
      void stream.dispose()
    }
  }, [selectedProvider, model, supportsPreselection, remote, streamFactory, sessionId, intentKey, cacheKey])

  const validSnapshot =
    selectedProvider !== undefined &&
    sessionId !== undefined &&
    snapshot !== null &&
    snapshot.sessionId === sessionId &&
    `acp-${snapshot.profileId}` === selectedProvider &&
    !(snapshot.preselection === true && !supportsPreselection)
      ? snapshot
      : null

  const visibleSnapshot = validSnapshot
    ? {
        ...validSnapshot,
        modeWritable: validSnapshot.modeWritable === true && !running && optionWriteAllowed,
        editable:
          validSnapshot.editable &&
          !running &&
          optionWriteAllowed &&
          (!validSnapshot.preselection || validSnapshot.preselectionRevision !== undefined),
      }
    : null

  const speedGroup = visibleSnapshot ? agentSpeedControlGroup(visibleSnapshot, t, model) : undefined

  return {
    selectedProvider,
    sessionTitle,
    intentKey,
    cacheKey,
    snapshot: validSnapshot,
    visibleSnapshot,
    speedGroup,
    epoch,
    viewSignal,
    setSnapshot,
  }
}

export type AcpModelSpeedOptionProps = PropsRuntime<'conversation.input.model.options'> &
  PropsLocale<'acpActivity'> &
  SharedSpeedInjected

/** Root model-menu row placed directly beneath Model and Reasoning Effort for speed-capable ACP Agents. */
export function AcpModelSpeedOption(props: AcpModelSpeedOptionProps): ReactNode {
  const { locked, openPane } = props
  const { speedGroup } = useSpeedSessionState(props)
  if (!speedGroup || speedGroup.choices.length === 0) return null
  return h(
    'button',
    {
      type: 'button',
      role: 'menuitem',
      className: css.cell,
      'data-model-menu-pane': SPEED_PANE_KEY,
      disabled: locked,
      onClick: () => openPane({ key: SPEED_PANE_KEY, title: speedGroup.name }),
    },
    h('span', { className: css.cellLabel }, speedGroup.name),
    h('span', { className: css.cellValue }, speedGroup.current),
    h(IconChevronRightOutlineRegular, { className: css.cellChevron, size: 12 }),
  )
}

export type AcpModelSpeedPaneProps = PropsRuntime<'conversation.input.model.pane'> &
  PropsLocale<'acpActivity'> &
  SharedSpeedInjected

/** Drilled detail pane listing localized reasoning speed options (e.g. Standard / Fast). */
export function AcpModelSpeedPane(props: AcpModelSpeedPaneProps): ReactNode {
  const { sessionId, locked, dismiss, reportFailure, t, remote, feedback, sessionAccessSource } = props
  const {
    selectedProvider,
    sessionTitle,
    intentKey,
    cacheKey,
    snapshot,
    visibleSnapshot,
    speedGroup,
    epoch,
    viewSignal,
    setSnapshot,
  } = useSpeedSessionState(props)
  const [pending, setPending] = useState<{ id: string; epoch: number } | null>(null)
  const pendingId = pending?.epoch === epoch.current ? pending.id : undefined
  const busy = pendingId !== undefined

  if (!snapshot || !visibleSnapshot || !selectedProvider || !speedGroup || speedGroup.choices.length === 0) return null

  const choose = (choice: AgentControlChoice): void => {
    if (locked || busy || choice.disabled) return
    if (choice.current) {
      dismiss()
      return
    }
    if (!visibleSnapshot.editable || (snapshot.freshness !== 'live' && !snapshot.preselection)) return
    if (sessionAccessSource && sessionAccessSource(sessionId, 'dshAcp/setAgentSessionOption')?.getSnapshot() !== true)
      return
    const current = epoch.current
    const sourceSession = { id: sessionId, title: sessionTitle ?? null }
    const preselection = snapshot.preselection ? choice.write : undefined
    const target = {
      sessionId,
      provider: selectedProvider,
      ...(snapshot.preselectionRevision !== undefined ? { preselectionRevision: snapshot.preselectionRevision } : {}),
    }
    setPending({ id: choice.id, epoch: current })
    const token =
      preselection !== undefined && intentKey && snapshot.preselectionRevision !== undefined
        ? beginFirstTurnIntent(intentKey, snapshot.preselectionRevision, preselection)
        : undefined
    const abort = new AbortController()
    const timer = token ? setTimeout(() => abort.abort(), firstTurnWriteTimeoutMs) : undefined
    const stop = () => abort.abort()
    const view = viewSignal.current?.signal
    if (token) view?.addEventListener('abort', stop, { once: true })
    const notifyFailure = (detail: string): void => {
      if (current === epoch.current || !feedback) reportFailure(localizedDiagnostic(t, 'actionSaveFailed', detail))
      else feedback.report('session-option-failed', sourceSession)
    }
    const action = (signal?: AbortSignal) =>
      remote.setAgentSessionOption(snapshot.preselection ? target : sessionId, choice.write, signal)
    const request = token
      ? Promise.race([
          action(abort.signal),
          new Promise<never>((_, reject) =>
            abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }),
          ),
        ])
      : action()
    void request
      .then(
        (result) => {
          if (!result.ok) {
            if (!token || !view?.aborted) notifyFailure(result.error.message)
            return
          }
          if (intentKey && token) finishFirstTurnIntent(intentKey, token)
          const next =
            'value' in result &&
            result.value &&
            typeof result.value === 'object' &&
            'sessionId' in (result.value as object)
              ? (result.value as AcpAgentSessionSnapshotView)
              : undefined
          // A previous model shares this session/provider cache key with its replacement.
          if (current !== epoch.current) return
          if (next) {
            writeCachedSnapshot(remote, cacheKey, next)
            setSnapshot(next)
          }
          dismiss()
        },
        (reason) => {
          if (!token || !view?.aborted) notifyFailure(reason instanceof Error ? reason.message : String(reason))
        },
      )
      .finally(() => {
        clearTimeout(timer)
        if (token) view?.removeEventListener('abort', stop)
        if (current === epoch.current) setPending(null)
      })
  }

  const hasCurrent = speedGroup.choices.some((choice) => choice.current)

  return h(
    'div',
    { className: css.pane, role: 'menu', 'aria-label': speedGroup.name },
    ...speedGroup.choices.map((choice, index) => {
      const isPending = pendingId === choice.id
      return h(
        'button',
        {
          key: choice.id,
          type: 'button',
          role: 'menuitemradio',
          'aria-checked': choice.current,
          autoFocus: choice.current || (!hasCurrent && index === 0),
          className: `${css.option}${choice.current ? ` ${css.selected}` : ''}`,
          disabled: locked || busy || choice.disabled,
          onClick: () => choose(choice),
        },
        h(
          'span',
          { className: css.optionCopy },
          h('span', { className: css.optionLabel }, choice.label),
          choice.description && h('span', { className: css.optionDescription }, choice.description),
        ),
        h(
          'span',
          { className: css.check, 'aria-hidden': true },
          isPending
            ? h(StateDot, { state: 'ongoing' })
            : choice.current
              ? h(IconCheckOutlineRegular, { size: 14 })
              : null,
        ),
      )
    }),
  )
}

/** Register the ACP reasoning speed entry and detail pane in DSH's native model menu. */
export function installAcpModelSpeedOption(ctx: Context, deps: AcpModelSpeedDeps): void {
  const injected = () => ({
    remote: deps.remote,
    streamFactory: deps.streamFactory,
    hooks: { routeOwnership: deps.routeOwnership },
    getDefaultSelection: deps.getDefaultSelection,
    watchDefaultProvider: deps.watchDefaultProvider,
    ...(deps.feedback ? { feedback: deps.feedback } : {}),
    ...(deps.sessionAccessSource ? { sessionAccessSource: deps.sessionAccessSource } : {}),
  })
  ctx.slots.inject('conversation.input.model.options', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.model.options',
        id: SPEED_PANE_KEY,
        order: 20,
        locale: 'acpActivity',
        inject: injected,
      },
      AcpModelSpeedOption,
    ),
  )
  ctx.slots.inject('conversation.input.model.pane', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.model.pane',
        key: SPEED_PANE_KEY,
        locale: 'acpActivity',
        inject: injected,
      },
      AcpModelSpeedPane,
    ),
  )
}

import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import { createElement as h, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { ViewerPageTarget } from '@deepseek-ai/dsh-experimental-liveshare-protocol'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AcpRemoteLike, AcpAgentSessionSnapshotView } from '../data/acp-remote.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import { iconProfiles, profileIcon } from './AgentIcon.ts'
import css from './AcpAgentControl.module.css'
import { AgentSessionMenu } from './AgentSessionMenu.ts'
import type { AcpScopeSnapshot } from '../data/logic.ts'
import { supportsAcpSessionControls } from '../../contract/model-transition.ts'
import {
  agentControlMenuGroups,
  agentControlLabel,
  agentControlFooter,
  agentSpeedControlGroup,
  primaryAgentControlGroup,
  type AgentControlChoice,
  firstTurnIntentKey,
} from './agent-session-controls.ts'
import type { RemoteStreamFactory } from '@deepseek-ai/dsh-api-gateway/client'
import { agentSessionStream } from '../data/agent-session-stream.ts'
import type { AcpUiFeedback } from '../data/feedback.ts'
import type { SessionAccessSource } from './session-action-access.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import {
  beginFirstTurnIntent,
  confirmsFirstTurnIntent,
  finishFirstTurnIntent,
  firstTurnWriteTimeoutMs,
  guardFirstTurnSend,
  readFirstTurnIntent,
  subscribeFirstTurnIntent,
} from '../data/first-turn-intent.ts'

const emptySettingsSnapshot = { status: 'loading' as const } as unknown as AcpScopeSnapshot
const fallbackAgentSettings: SnapshotSelectorHook<AcpScopeSnapshot> = (select) => select(emptySettingsSnapshot)

function focusSessionComposer(doc: Document | undefined, sessionId: string): void {
  if (!doc) return
  const sessionRoot =
    Array.from(doc.querySelectorAll<HTMLElement>('[data-conversation-session]')).find(
      (element) => element.dataset.conversationSession === sessionId,
    ) ?? doc
  const editor =
    sessionRoot.querySelector<HTMLElement>('[data-composer-input] [contenteditable="true"]') ??
    sessionRoot.querySelector<HTMLElement>('[contenteditable="true"][role="textbox"]') ??
    sessionRoot.querySelector<HTMLElement>('[contenteditable="true"]') ??
    sessionRoot.querySelector<HTMLElement>('[role="textbox"]')
  editor?.focus()
}

type AgentControlProps = PropsRuntime<'conversation.input.left'> &
  PropsLocale<'acpActivity'> &
  Pick<ComposerDefaultProvider, 'watchDefaultProvider'> & {
    getDefaultSelection(): Promise<{ provider: string; model: string } | undefined>
    readonly remote: AcpRemoteLike
    readonly streamFactory: RemoteStreamFactory
    readonly publishReview?: unknown
    readonly useAgentSettings?: SnapshotSelectorHook<AcpScopeSnapshot>
    readonly useRouteOwnership: UseRouteOwnership
    readonly nativeStopLabel: () => string
    readonly feedback: Pick<AcpUiFeedback, 'report'>
    readonly sessionAccessSource: SessionAccessSource
  }

/** The renderer owns the composer document even when this package runs in a separate iframe. */
export function MountedAcpAgentControl(props: AgentControlProps): ReactNode {
  const [page, setPage] = useState<Document | null>(null)
  if (page) return h(AcpAgentControl, { ...props, page })
  return h('span', {
    hidden: true,
    ref: (node: HTMLSpanElement | null) => {
      if (node) setPage(node.ownerDocument)
    },
  })
}

/** Small ACP-only control in DSH's native input-left extension point. */
export function AcpAgentControl({
  sessionId,
  page,
  useProjection,
  useSession,
  useAccess,
  inputActions,
  t,
  remote,
  streamFactory,
  useRouteOwnership,
  useAgentSettings,
  nativeStopLabel,
  getDefaultSelection,
  watchDefaultProvider,
  feedback,
  sessionAccessSource,
}: AgentControlProps & { page: Document | undefined }): ReactNode {
  const projection = useProjection('modelSelection')
  const supportsPreselection = supportsAcpSessionControls(useProjection('agentPreset'))
  const sessionTitle = useProjection('title')
  const running = useSession((state) => state.running)
  const optionWriteAllowed = useAccess('dshAcp/setAgentSessionOption')
  const clearAllowed = useAccess('dshAcp/clearAgentPreselection')
  const selection = composerSelection(projection, useComposerDefault(getDefaultSelection, watchDefaultProvider))
  const provider = selection?.provider
  const model = selection?.model
  const isAcp = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const selectedProvider = isAcp ? provider : undefined
  const view: (Window & { __DSH_LIVESHARE_VIEWER__?: ViewerPageTarget }) | null | undefined = page?.defaultView
  const intentKey =
    supportsPreselection && sessionId && selectedProvider
      ? firstTurnIntentKey(sessionId, selectedProvider, page?.baseURI, view?.__DSH_LIVESHARE_VIEWER__)
      : undefined
  const intent = useSyncExternalStore(subscribeFirstTurnIntent, () => readFirstTurnIntent(intentKey))
  useLayoutEffect(() => {
    if (page && intentKey && sessionId) return guardFirstTurnSend(page, sessionId, intentKey, nativeStopLabel)
  }, [page, sessionId, intentKey, nativeStopLabel])
  const [snapshot, setSnapshot] = useState<AcpAgentSessionSnapshotView | null>(null)
  const readAgentSettings = useAgentSettings ?? fallbackAgentSettings
  const profile = readAgentSettings((state) => {
    const id = snapshot?.profileId
    const agents = id ? iconProfiles(state) : undefined
    return id && agents && Object.hasOwn(agents, id) ? agents[id] : undefined
  })
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ key: 'agentControlUnavailable' | 'actionSaveFailed'; detail?: string } | null>(
    null,
  )
  const [readFailed, setReadFailed] = useState(false)
  const epoch = useRef(0)
  const viewSignal = useRef<AbortController | null>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const current = ++epoch.current
    setOpen(false)
    setBusy(false)
    setError(null)
    setReadFailed(false)
    setSnapshot(null)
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
        setSnapshot(value)
        setError(null)
        setReadFailed(false)
      },
      () => {
        if (current !== epoch.current) return
        setSnapshot((value) =>
          value === null ? null : { ...value, editable: false, modeWritable: false, freshness: 'stale' },
        )
        setError({ key: 'agentControlUnavailable' })
        setReadFailed(true)
      },
    )
    stream.start()
    return () => {
      ++epoch.current
      abort.abort()
      void stream.dispose()
    }
  }, [selectedProvider, model, supportsPreselection, remote, streamFactory, sessionId, retry, intentKey])

  if (
    selectedProvider === undefined ||
    sessionId === undefined ||
    (snapshot !== null &&
      (snapshot.sessionId !== sessionId ||
        `acp-${snapshot.profileId}` !== selectedProvider ||
        (snapshot.preselection === true && !supportsPreselection)))
  )
    return null
  if (snapshot === null) {
    if (error === null && !intent) return null
    return h(
      'button',
      {
        type: 'button',
        className: `${css.trigger} ${css.retryTrigger}`,
        onClick: () => setRetry((value) => value + 1),
      },
      error ? localizedDiagnostic(t, error.key, error.detail) : t('agentControlChooseSetting'),
      ' · ',
      t('agentControlRetry'),
    )
  }
  // The native running projection also locks the small interval before ACP prompt begins.
  const visibleSnapshot = {
    ...snapshot,
    modeWritable: snapshot.modeWritable === true && !running && optionWriteAllowed,
    editable:
      snapshot.editable &&
      !running &&
      optionWriteAllowed &&
      (!snapshot.preselection || snapshot.preselectionRevision !== undefined),
  }
  const groups = agentControlMenuGroups(visibleSnapshot, t, model)
  const speedGroup = agentSpeedControlGroup(visibleSnapshot, t, model)
  const allGroups = speedGroup ? [...groups, speedGroup] : groups
  const primary = supportsPreselection ? primaryAgentControlGroup(groups) : undefined
  const label = primary
    ? (primary.choices.find((choice) => choice.current)?.label ?? primary.name)
    : agentControlLabel(snapshot, t)
  const footer = [...agentControlFooter(snapshot, t)]
  const unavailableChoice =
    snapshot.preselection &&
    snapshot.preselected?.some(
      (write) =>
        !allGroups.some((group) =>
          group.choices.some(
            (choice) =>
              choice.current &&
              choice.write.kind === write.kind &&
              choice.write.id === write.id &&
              (write.kind === 'mode' || (choice.write.kind === 'config' && choice.write.value === write.value)),
          ),
        ),
    )
  const unconfirmed = Boolean((intent && !busy) || unavailableChoice)
  const status =
    snapshot.preselection && snapshot.preselected?.length
      ? t('agentControlPreselected')
      : snapshot.freshness === 'stale' && !snapshot.preselection
        ? t('agentStateStale')
        : undefined
  if (snapshot.preselection && status && !unconfirmed) footer.push({ type: 'label', id: 'preselection', text: status })
  const nativeCommands = readFailed ? undefined : snapshot.nativeCommands
  if (snapshot.freshness === 'stale' && !snapshot.preselection && !running)
    footer.push({
      type: 'label',
      id: 'connection-state',
      text: t(
        groups.some((group) => group.choices.some((choice) => !choice.disabled))
          ? 'agentControlColdModes'
          : 'agentControlColdReadOnly',
      ),
    })
  if (snapshot.pendingModeId != null)
    footer.push({ type: 'label', id: 'pending-mode', text: t('agentControlModePending') })
  if (
    groups.length === 0 &&
    footer.length === 0 &&
    error === null &&
    !snapshot.preselected?.length &&
    !intent &&
    !nativeCommands
  )
    return null
  if (snapshot.preselection && !readFailed && !nativeCommands)
    footer.push({ type: 'label', id: 'commands-pending', text: t('agentCommandsPending') })
  if (running || (!visibleSnapshot.editable && snapshot.freshness === 'live'))
    footer.push({ type: 'label', id: 'read-only', text: t(running ? 'agentControlRunning' : 'agentControlReadOnly') })
  if (error !== null) footer.push({ type: 'label', id: 'error', text: localizedDiagnostic(t, error.key, error.detail) })
  if (unconfirmed) footer.push({ type: 'label', id: 'unconfirmed', text: t('agentControlUnconfirmed') })
  const submit = async (
    action: (signal?: AbortSignal) => Promise<{ ok: true } | { ok: false; error: { message: string } }>,
    preselection?: AgentControlChoice['write'] | null,
  ): Promise<void> => {
    const current = epoch.current
    // Submitted operations outlive this view; only their local error state is generation-scoped.
    const sourceSession = { id: sessionId, title: sessionTitle ?? null }
    setOpen(false)
    setBusy(true)
    const token =
      preselection !== undefined && intentKey && snapshot.preselectionRevision !== undefined
        ? beginFirstTurnIntent(intentKey, snapshot.preselectionRevision, preselection)
        : undefined
    const abort = new AbortController()
    const timer = token ? setTimeout(() => abort.abort(), firstTurnWriteTimeoutMs) : undefined
    const stop = () => abort.abort()
    const view = viewSignal.current?.signal
    if (token) view?.addEventListener('abort', stop, { once: true })
    setError(null)
    const reportFailure = (detail: string): void => {
      feedback.report('session-option-failed', current === epoch.current ? undefined : sourceSession)
      if (current === epoch.current) setError({ key: 'actionSaveFailed', detail })
    }
    try {
      // The actual gateway honors AbortSignal. Also bound the view if an
      // interrupted transport never settles the underlying Promise.
      const result = token
        ? await Promise.race([
            action(abort.signal),
            new Promise<never>((_, reject) =>
              abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }),
            ),
          ])
        : await action()
      if (!result.ok) {
        if (!token || !view?.aborted) reportFailure(result.error.message)
      } else {
        if (intentKey && token) finishFirstTurnIntent(intentKey, token)
      }
    } catch (reason) {
      if (!token || !view?.aborted) reportFailure(reason instanceof Error ? reason.message : String(reason))
    } finally {
      clearTimeout(timer)
      if (token) view?.removeEventListener('abort', stop)
      if (current === epoch.current) setBusy(false)
    }
  }
  const target = {
    sessionId,
    provider: selectedProvider,
    ...(snapshot.preselectionRevision !== undefined ? { preselectionRevision: snapshot.preselectionRevision } : {}),
  }
  const select = (item: AgentControlChoice): void => {
    if (
      item.disabled ||
      (!visibleSnapshot.editable && !visibleSnapshot.modeWritable) ||
      (snapshot.freshness !== 'live' && !snapshot.preselection && !visibleSnapshot.modeWritable) ||
      sessionAccessSource(sessionId, 'dshAcp/setAgentSessionOption')?.getSnapshot() !== true
    )
      return
    void submit(
      (signal) => remote.setAgentSessionOption(snapshot.preselection ? target : sessionId, item.write, signal),
      snapshot.preselection ? item.write : undefined,
    )
  }
  const selectCommand = (command: { readonly name: string }): void => {
    inputActions?.setDraft(`/${command.name} `)
    setOpen(false)
    const doc = page ?? (typeof document !== 'undefined' ? document : undefined)
    queueMicrotask(() => {
      focusSessionComposer(doc, sessionId)
      doc?.defaultView?.requestAnimationFrame?.(() => focusSessionComposer(doc, sessionId))
    })
  }
  const actions = []
  if (
    supportsPreselection &&
    (snapshot.preselected?.length || intent) &&
    !running &&
    optionWriteAllowed &&
    clearAllowed
  ) {
    actions.push({
      id: 'agent-defaults',
      label: t('agentControlClearPreselection'),
      run: () => {
        if (
          sessionAccessSource(sessionId, 'dshAcp/clearAgentPreselection')?.getSnapshot() === true &&
          sessionAccessSource(sessionId, 'dshAcp/setAgentSessionOption')?.getSnapshot() === true
        )
          void submit((signal) => remote.clearAgentPreselection(target, signal), null)
      },
    })
  }
  return h(AgentSessionMenu, {
    agentIcon: profileIcon(snapshot.profileId, profile),
    groups,
    ...(nativeCommands && { nativeCommands: { ...nativeCommands, owner: snapshot.profileId } }),
    primaryGroup: primary,
    pendingIntent: intent !== null,
    actions,
    footer,
    status,
    unconfirmed,
    label: unconfirmed ? t('agentControlChooseSetting') : label,
    t,
    open,
    disabled: busy,
    side: 'top',
    onOpenChange: (value) => {
      if (value && readFailed) setRetry((current) => current + 1)
      setOpen(value)
    },
    onSelect: select,
    onSelectCommand: selectCommand,
  })
}

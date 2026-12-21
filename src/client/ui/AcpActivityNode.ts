import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import { activityHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import {
  createElement as h,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useMemo,
} from 'react'
import type { ReactNode } from 'react'
import type { ChatNodeViewProps, ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  Button,
  DiffBlock,
  FileTypeIcon,
  DisclosureRow,
  JsonTree,
  StateDot,
  TerminalBlock,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StateDotState, TerminalBlockLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpJsonStringWrapping } from './json-tree.ts'
import { acpJsonTreeLabels } from './json-tree.ts'
import type { AcpActivityView } from '../data/acp-remote.ts'
import type { AcpActivityNodeData } from './activity-definitions.ts'
export {
  acpPromptAnchorDefinition,
  createAcpActivityDefinition,
  createAcpEffectiveRouteDefinition,
  createAcpLiveActivityDefinition,
} from './activity-definitions.ts'
export type { AcpActivityNodeData } from './activity-definitions.ts'
import { AcpActivityJournalHub, type ActivityJournalFeedback } from '../data/activity-journal.ts'
import { planActivityBody, planTitle } from './PlanActivity.ts'
import { reviewActivityElement } from './ReviewReplyActivityNode.ts'
export { reviewActivityElement } from './ReviewReplyActivityNode.ts'
import css from './AcpActivityNode.module.css'
import { nativeOwner, NativeTerminalOutputNotice, type NativeToolOwner } from './native-tool-renderer.ts'
import type { AcpLocaleKey } from './locales.ts'
import { activityToolOutput, type ActivityToolOutputItem } from './activity-tool-output.ts'
import {
  activityDiffs,
  activityTitle,
  deferredFilePreview,
  detailValue,
  hasMeaningfulDetail,
  nativeActivityToolBlock,
  projectionLinkOnly,
  record,
  terminalDetail,
  textContent,
  usesNativeActivityToolProjection,
  visibleActivityRows,
  type ActivityPresentationRow,
} from './activity-tool-projection.ts'
export {
  completedProjectedChild,
  nativeActivityToolBlock,
  usesNativeActivityToolProjection,
  visibleActivityRows,
} from './activity-tool-projection.ts'
export type { ActivityPresentationRow } from './activity-tool-projection.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    acpActivity: import('./locales.ts').AcpLocaleKey
  }
}

type ActivityNode = ChatConversationViewNode & {
  readonly kind: 'acp-activity'
  readonly data: AcpActivityNodeData
}

export type ActivityNodeProps = {
  readonly node: ActivityNode
  readonly sessionId: string
  readonly t: (key: AcpLocaleKey, params?: Record<string, string | number>) => string
  readonly journalHub: AcpActivityJournalHub
  readonly onOpenProjectedChild?: (parentSessionId: string, childSessionId: string) => void
  readonly jsonStringWrapping?: AcpJsonStringWrapping
  readonly renderTool?: (row: AcpActivityView) => ReactNode
} & Pick<ChatNodeViewProps, 'openFile' | 'useDisclosure'>

/**
 * Activity is owned by the DSH session that committed the ACP replay payload.
 * A DSH fork may display that payload from a child session, so the current
 * conversation session is not necessarily the journal source. The Host Remote
 * still applies its managed-session access check to this owner id.
 */
export function activityJournalSessionId(
  data: Pick<AcpActivityNodeData, 'ownerDshSessionId'>,
  currentSessionId?: string,
): string {
  return data.ownerDshSessionId === '' ? (currentSessionId ?? '') : data.ownerDshSessionId
}

function statusLabel(status: AcpActivityView['status'], t: ActivityNodeProps['t']): string {
  const key = {
    running: 'activity.status.running',
    completed: 'activity.status.completed',
    failed: 'activity.status.failed',
    cancelled: 'activity.status.cancelled',
    unfinished: 'activity.status.unfinished',
  } as const
  return t(key[status])
}

function dotState(status: AcpActivityView['status']): StateDotState {
  if (status === 'running') return 'ongoing'
  if (status === 'completed') return 'done'
  if (status === 'cancelled' || status === 'unfinished') return 'warning'
  return 'error'
}

function diffLabels(t: ActivityNodeProps['t']) {
  return {
    codeLabel: t('activity.code'),
    wrapLabel: t('activity.wrap'),
    unwrapLabel: t('activity.unwrap'),
    copy: t('activity.copy'),
    copied: t('activity.copied'),
    collapseAria: t('activity.collapse'),
    expandAria: (hidden: number) => t('activity.expandCount', { count: hidden }),
    collapse: t('activity.collapse'),
    expand: (hidden: number) => t('activity.expandCount', { count: hidden }),
  }
}

function terminalLabels(t: ActivityNodeProps['t'], outputNotProvided = false): TerminalBlockLabels {
  return {
    commandLine: (line) => t('activity.terminal.commandLine', { line }),
    signal: (signal) => t('activity.terminal.signal', { signal }),
    exitCode: (code) => t('activity.terminal.exitCode', { code }),
    noExitCode: t('activity.terminal.noExitCode'),
    running: t('activity.status.running'),
    failed: t('activity.status.failed'),
    done: t('activity.status.completed'),
    copy: t('activity.copy'),
    copied: t('activity.copied'),
    noOutput: t(outputNotProvided ? 'activity.terminal.outputNotProvided' : 'activity.terminal.noOutput'),
    collapseAria: t('activity.terminal.collapseAria'),
    collapse: t('activity.collapse'),
    expandAria: (hidden) => t('activity.terminal.expandAria', { count: hidden }),
    expand: (hidden) => t('activity.expandCount', { count: hidden }),
  }
}

/** Compact summary with explicitly read-only, sidecar-redacted details. */
export function activityRowElement({
  row,
  t,
  onOpenProjectedChild,
  jsonStringWrapping,
  open = false,
  onToggle = () => undefined,
}: {
  readonly row: AcpActivityView
  readonly t: ActivityNodeProps['t']
  readonly onOpenProjectedChild?: (parentSessionId: string, childSessionId: string) => void
  readonly jsonStringWrapping?: AcpJsonStringWrapping
  readonly open?: boolean
  readonly onToggle?: () => void
}): ReactNode {
  const detail = detailValue(row)
  const external = record(detail) && detail.kind === 'dsh-acp-external-subagent' ? detail : undefined
  const projectedChildSessionId =
    record(detail) && typeof detail.projectedChildSessionId === 'string' ? detail.projectedChildSessionId : undefined
  const diffs = activityDiffs(row, detail)
  const terminal = terminalDetail(row, detail)
  const showRawDetail =
    hasMeaningfulDetail(detail) &&
    external === undefined &&
    !projectionLinkOnly(detail) &&
    diffs.length === 0 &&
    terminal === undefined
  const expandable =
    external !== undefined ||
    projectedChildSessionId !== undefined ||
    showRawDetail ||
    diffs.length > 0 ||
    terminal !== undefined ||
    row.display?.unavailable !== undefined
  const body = h(
    'div',
    { className: css.body },
    row.display?.unavailable === undefined
      ? null
      : h('p', null, t(row.display?.unavailable === 'invalid' ? 'activity.detailInvalid' : 'activity.detailTooLarge')),
    external === undefined
      ? null
      : h(
          'div',
          { className: css.externalRecord },
          h(
            'div',
            { className: css.externalSection },
            h('span', { className: css.externalLabel }, t('subagent.task')),
            h(
              'p',
              { className: css.externalText },
              record(external.task) && typeof external.task.text === 'string'
                ? external.task.text
                : t('subagent.unavailable'),
            ),
          ),
          h(
            'div',
            { className: css.externalSection },
            h(
              'span',
              { className: css.externalLabel },
              record(external.result) && external.result.completeness === 'summary'
                ? t('subagent.summary')
                : t('subagent.result'),
            ),
            h(
              'p',
              { className: css.externalText },
              record(external.result) && typeof external.result.text === 'string'
                ? external.result.text
                : t('subagent.unavailable'),
            ),
          ),
        ),
    projectedChildSessionId === undefined || onOpenProjectedChild === undefined
      ? null
      : h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            className: css.openRecord,
            onClick: () => {
              onOpenProjectedChild(row.ownerDshSessionId, projectedChildSessionId)
            },
          },
          t('subagent.openRecord'),
        ),
    diffs.length === 0 ? null : h(DiffBlock, { diffs, labels: diffLabels(t), className: css.nativeBlock }),
    terminal === undefined
      ? null
      : h(TerminalBlock, {
          ...terminal,
          labels: terminalLabels(t, terminal.output === undefined && !terminal.running),
          className: css.nativeBlock,
        }),
    !showRawDetail
      ? null
      : typeof detail === 'object' && detail !== null
        ? h(JsonTree, {
            data: detail,
            label: t(`activity.kind.${row.kind}` as AcpLocaleKey),
            labels: acpJsonTreeLabels(t),
            ...(jsonStringWrapping === undefined
              ? {}
              : { stringWrapping: { ...jsonStringWrapping, label: t('auditWrapLines') } }),
            expandTopLevel: true,
            className: css.json,
          })
        : h('pre', { className: css.raw }, String(detail)),
  )
  return h(
    DisclosureRow,
    {
      className: css.row,
      rowClassName: css.rowSummary,
      titleClassName: css.presentation,
      icon: h(StateDot, { state: dotState(row.status) }),
      title: activityTitle(row, t),
      open,
      expandable,
      expandOnRowClick: true,
      keepContentWhenOpen: true,
      onToggle,
      collapsedContent: h(
        'span',
        { className: css.status },
        h('span', { className: css.separator, 'aria-hidden': true }),
        statusLabel(row.status, t),
      ),
    },
    body,
  )
}

export function ActivityRow(props: {
  readonly row: ActivityPresentationRow
  readonly journalHub?: AcpActivityJournalHub
  readonly t: ActivityNodeProps['t']
  readonly openFile: ActivityNodeProps['openFile']
  readonly onOpenProjectedChild?: (parentSessionId: string, childSessionId: string) => void
  readonly jsonStringWrapping?: AcpJsonStringWrapping
  readonly renderTool?: (row: AcpActivityView) => ReactNode
  readonly useDisclosure: ChatNodeViewProps['useDisclosure']
}): ReactNode {
  const { expanded: open, setExpanded: setOpen, toggle } = props.useDisclosure()
  const [loaded, setLoaded] = useState<AcpActivityView | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const row = props.row
  const child = row.projectedChild
  const onOpenChild = props.onOpenProjectedChild
  const openChild =
    child !== undefined && onOpenChild !== undefined
      ? () => onOpenChild(child.parentSessionId, child.childSessionId)
      : undefined
  const current =
    loaded?.revisionSeq === row.revisionSeq &&
    loaded.activityId === row.activityId &&
    loaded.dshSessionId === row.dshSessionId &&
    loaded.ownerDshSessionId === row.ownerDshSessionId
      ? loaded
      : undefined
  useEffect(() => {
    if (!open || row.detailDeferred !== true || current !== undefined) return
    let active = true
    setFailed(false)
    if (props.journalHub === undefined) {
      setFailed(true)
      return
    }
    void props.journalHub.detail(row).then(
      (detail) => {
        if (active) setLoaded(detail)
      },
      () => {
        if (active) setFailed(true)
      },
    )
    return () => {
      active = false
    }
  }, [
    open,
    row.dshSessionId,
    row.ownerDshSessionId,
    row.activityId,
    row.revisionSeq,
    row.detailDeferred,
    props.journalHub,
    current,
    attempt,
  ])
  if (row.detailDeferred === true && current === undefined) {
    const pendingDetail = open
      ? h(
          'div',
          { className: css.body, role: 'status' },
          props.t(failed ? 'activity.detailLoadFailed' : 'activity.detailLoading'),
          failed
            ? h(
                Button,
                {
                  variant: 'outline',
                  size: 'sm',
                  onClick: () => {
                    setAttempt((value) => value + 1)
                  },
                },
                props.t('activity.detailRetry'),
              )
            : null,
        )
      : null
    if (row.kind === 'review-decline' || row.kind === 'review-decision')
      return reviewActivityElement(row, props.t, open, toggle, pendingDetail)
    if (usesNativeActivityToolProjection(row))
      return h(
        'div',
        { onClickCapture: () => setOpen(true) },
        props.renderTool?.({
          ...row,
          rawDetail: JSON.stringify({
            ...deferredFilePreview(row, props.t),
            rawOutput: props.t(failed ? 'activity.detailLoadFailed' : 'activity.detailLoading'),
          }),
        }),
        failed
          ? h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                onClick: () => {
                  setAttempt((value) => value + 1)
                },
              },
              props.t('activity.detailRetry'),
            )
          : null,
      )
    return h(
      DisclosureRow,
      {
        className: css.row,
        title: row.kind === 'plan' ? planTitle(row, props.t) : activityTitle(row, props.t),
        icon: h(StateDot, { state: dotState(row.status) }),
        open,
        expandable: true,
        expandOnRowClick: true,
        onToggle: toggle,
      },
      pendingDetail,
    )
  }
  const full = current ?? row
  if (full.kind === 'review-decline' || full.kind === 'review-decision')
    return reviewActivityElement(full, props.t, open, toggle)
  if (full.kind === 'plan') {
    const body = planActivityBody(full.display, full.display === undefined ? detailValue(full) : undefined, props.t)
    return h(
      DisclosureRow,
      {
        title: planTitle(full, props.t),
        icon: h(StateDot, { state: dotState(full.status) }),
        expandable: body !== null,
        expandOnRowClick: true,
        open,
        onToggle: toggle,
      },
      body,
    )
  }
  if (usesNativeActivityToolProjection(full))
    return h(
      'div',
      null,
      props.renderTool?.(full),
      openChild === undefined
        ? null
        : h(
            Button,
            { variant: 'outline', size: 'sm', className: css.openRecord, onClick: openChild },
            props.t('subagent.openRecord'),
          ),
      full.display?.unavailable === undefined
        ? null
        : h(
            'p',
            { role: 'status' },
            props.t(full.display.unavailable === 'invalid' ? 'activity.detailInvalid' : 'activity.detailTooLarge'),
          ),
    )
  return activityRowElement({ ...props, row: full, open, onToggle: toggle })
}

const UNSETTLED_SOURCE = { getSnapshot: () => undefined, subscribe: () => () => {} }

/** Subscribe to native Step facts: a final marker retires the live journal view. */
export function AcpActivityNode(
  props: ActivityNodeProps & Omit<ChatNodeViewProps<'acp-activity'>, 't'> & PropsRenderFactories,
): ReactNode {
  const location = props.node.location
  const source = location.kind === 'step' ? location.step.data.source('acp-activity') : UNSETTLED_SOURCE
  const settled = useSyncExternalStore(source.subscribe, source.getSnapshot)
  if (props.node.data.settled !== true && settled !== undefined) return null
  return h(AcpActivityContent, { ...props, renderTool: (row) => renderNativeActivityTool(props, row, props.t) })
}

/** Additive ACP activity renderer. Agent-provided presentation is never translated. */
function AcpActivityContent({
  node,
  sessionId,
  journalHub,
  t,
  openFile,
  onOpenProjectedChild,
  jsonStringWrapping,
  renderTool,
  useDisclosure,
}: ActivityNodeProps): ReactNode {
  const [rows, setRows] = useState<readonly ActivityPresentationRow[]>([])
  const [feedback, setFeedback] = useState<ActivityJournalFeedback>('quiet')
  const [canRetry, setCanRetry] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const retryRef = useRef<(() => void) | undefined>(undefined)
  const data = node.data
  useEffect(() => {
    let handle!: ReturnType<AcpActivityJournalHub['acquire']>
    const publish = (): void => {
      const all = handle.snapshot()
      const next = visibleActivityRows(all, sessionId)
      setRows(next)
      setRetrying(handle.retrying())
      setCanRetry(handle.canRetry())
      setFeedback(handle.feedback())
    }
    const ownerSessionId = activityJournalSessionId(data, sessionId)
    handle = journalHub.acquire(ownerSessionId, ownerSessionId, data.promptAnchorMessageId, publish)
    retryRef.current = handle.retry
    publish()
    return () => {
      retryRef.current = undefined
      handle.release()
    }
  }, [data.ownerDshSessionId, data.promptAnchorMessageId, sessionId, journalHub])

  if (rows.length === 0 && feedback === 'quiet') return null
  return h(
    'section',
    { className: css.flow, 'data-acp-activity': true },
    ...rows.map((row) =>
      h(ActivityRow, {
        key: `${row.activityId}:${row.activitySeq}`,
        row,
        t,
        openFile,
        journalHub,
        useDisclosure,
        ...(renderTool === undefined ? {} : { renderTool }),
        ...(jsonStringWrapping === undefined ? {} : { jsonStringWrapping }),
        ...(onOpenProjectedChild === undefined ? {} : { onOpenProjectedChild }),
      }),
    ),
    feedback === 'reconnecting' || feedback === 'initial-read-retrying'
      ? h(
          'div',
          { className: css.status },
          h(StateDot, { state: 'ongoing' }),
          h('span', null, t(feedback === 'reconnecting' ? 'activity.reconnecting' : 'activity.initialReadRetrying')),
        )
      : feedback === 'unavailable'
        ? h(
            'div',
            { className: css.unavailable },
            h(StateDot, { state: 'error' }),
            h('span', null, t('activity.unavailable')),
            canRetry || retrying
              ? h(
                  Button,
                  {
                    variant: 'outline',
                    size: 'sm',
                    disabled: retrying,
                    onClick: () => {
                      retryRef.current?.()
                    },
                  },
                  t('activity.retry'),
                )
              : null,
          )
        : null,
  )
}

export function renderNativeActivityTool(
  props: Omit<ChatNodeViewProps, 't'> & PropsRenderFactories,
  row: AcpActivityView,
  t: ActivityNodeProps['t'],
): ReactNode {
  return h(NativeActivityTool, { owner: props, row, t })
}

function NativeActivityTool({
  owner,
  row,
  t,
}: {
  owner: Omit<ChatNodeViewProps, 't'> & PropsRenderFactories
  row: AcpActivityView
  t: ActivityNodeProps['t']
}): ReactNode {
  // locale.bind() keeps its identity when the language changes. Resolve this
  // presentation on every render; the disclosure owner below remains stable.
  const detail = useMemo(() => detailValue(row), [row.rawDetail, row.rawDetailRef])
  const block = nativeActivityToolBlock(
    row,
    t('activity.externalAgent'),
    (status) => {
      const statusKey =
        status === 'running' || status === 'completed' || status === 'failed' || status === 'cancelled'
          ? status
          : 'unfinished'
      return t(`activity.externalAgentStatus.${statusKey}` as AcpLocaleKey)
    },
    t,
    detail,
  )
  const props: NativeToolOwner = {
    ...nativeOwner(owner),
    // Sidecar call IDs have no native trajectory event to inspect.
    inspectCall: undefined,
    node: { ...owner.node, kind: 'tool-call', data: { root: block } },
  }
  const supplement = useMemo(() => {
    // Only a successful adapter-projected root diff suppresses generic output.
    // Read has no invented lines metadata; Bash renders the mapped output text.
    // RC.4 still renders applied hunks when the intended arguments are invalid.
    if (
      !('kind' in block) ||
      block.isError ||
      (block.name !== 'write' && block.name !== 'edit') ||
      !record(block.meta) ||
      !Array.isArray(block.meta.diffs) ||
      block.meta.diffs.length === 0
    )
      return []
    if (!record(detail)) return []
    const output = activityToolOutput(detail.rawOutput, detail.content, t)
    const hasDisplayCaption = textContent(detail.content).some((text) => text.trim() !== '')
    return output.hasUnrepresentedSupplement || hasDisplayCaption
      ? output.items.filter((item) => item.kind !== 'diff' && item.text !== '')
      : []
  }, [block, detail, t])
  const deferredWait = useMemo(() => {
    return (
      activityHostToolControlOutcome(detail, row) !== undefined &&
      record(detail) &&
      !(Array.isArray(detail.content) && detail.content.length > 0)
    )
  }, [row, detail])
  // locale.bind() retains identity across native locale changes. Cache only
  // protocol facts; resolve human copy on every render. The authenticated
  // control message and receipt remain in the journal/diagnostics, not the card.
  const control = deferredWait
    ? {
        title: t('activity.control.waitTitle'),
        status: t('activity.control.notExecuted'),
        explanation: t('activity.control.teamReplyQueued'),
      }
    : undefined
  // Keep this owner stable as streamed or deferred content arrives. Changing
  // between the direct tree and this wrapper would discard a user's open state.
  // A program and its source use independent native disclosure hooks, even
  // before the program starts any subcalls.
  if (block.subCalls.length === 0 && block.name !== 'run_code' && block.name !== 'cua_run_code') {
    const card = h(NativeToolWithSupplement, { owner, props, supplement, control })
    const terminal = terminalDetail(row, detail)
    return h(
      NativeTerminalOutputNotice.Provider,
      {
        value:
          terminal !== undefined && !terminal.running && terminal.output === undefined
            ? t('activity.terminal.outputNotProvided')
            : undefined,
      },
      card,
    )
  }
  const tree = owner.renderFactorySlot('acp.native-tool', props)
  const omitted = record(detail) && record(detail.hostProgramCalls) ? detail.hostProgramCalls.omitted : undefined
  return block.subCalls.length > 0 && typeof omitted === 'number' && Number.isSafeInteger(omitted) && omitted > 0
    ? h(Fragment, null, tree, h('span', { className: css.status }, t('activity.subCallsOmitted', { count: omitted })))
    : tree
}

/** One disclosure invocation owns both the native row and its extra content.
 * Calling the bound hook twice creates independent states. This is confined to
 * an ACP root with no subcalls; ordinary native trees retain their own hooks. */
// DSH owns the diff. Keep captions and references in the same disclosure,
// without turning an Agent-supplied path into a delivered file or an action.
function toolSupplement(items: readonly ActivityToolOutputItem[]) {
  return h(
    'div',
    { className: css.toolSupplement, 'data-acp-tool-supplement': true },
    ...items.map(({ kind, text, reference }, index) => {
      if (!reference) return h('div', { key: index, className: css.caption }, text)
      const { name, mime, uri, hint } = reference
      const icon =
        kind === 'image'
          ? h(FileTypeIcon, { kind: 'image', size: 16 })
          : h(FileTypeIcon, { path: name ?? '', size: 16 })
      return h(
        'div',
        { key: index, className: css.reference, 'data-acp-reference': kind },
        h('span', { className: css.referenceIcon, 'aria-hidden': true }, icon),
        h(
          'div',
          null,
          name && h('bdi', { className: css.referenceTitle }, name),
          h('div', null, hint, mime && ' · ', mime && h('bdi', null, mime)),
          uri && h('bdi', { className: css.referenceUri }, uri),
        ),
      )
    }),
  )
}

function NativeToolWithSupplement({
  owner,
  props,
  supplement,
  control,
}: {
  owner: Omit<ChatNodeViewProps, 't'> & PropsRenderFactories
  props: NativeToolOwner
  supplement: readonly ActivityToolOutputItem[]
  control?: { title: string; status: string; explanation: string } | undefined
}): ReactNode {
  const disclosure = owner.useDisclosure()
  const useSharedDisclosure = useCallback(() => disclosure, [disclosure])
  return h(
    'div',
    {
      className: `${css.nativeToolOwner}${supplement.length === 0 ? '' : ` ${css.hasSupplement}`}`,
      'data-acp-tool-supplement-owner': true,
    },
    control === undefined
      ? owner.renderFactorySlot('acp.native-tool', { ...props, useDisclosure: useSharedDisclosure })
      : h(
          DisclosureRow,
          {
            className: css.row,
            rowClassName: css.rowSummary,
            titleClassName: css.presentation,
            title: control.title,
            icon: h(StateDot, { state: 'idle' }),
            open: disclosure.expanded,
            onToggle: disclosure.toggle,
            expandable: true,
            expandOnRowClick: true,
            keepContentWhenOpen: true,
            collapsedContent: h(
              'span',
              { className: css.status },
              h('span', { className: css.separator, 'aria-hidden': true }),
              control.status,
            ),
          },
          h(
            'div',
            { className: css.body, 'data-acp-host-control': 'deferred-team-message' },
            h('p', { className: css.externalText }, control.explanation),
          ),
        ),
    disclosure.expanded && supplement.length > 0 ? toolSupplement(supplement) : null,
  )
}

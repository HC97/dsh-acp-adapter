/** Structured binary approval card for ACP two-choice approvals carried by DSH. */
import { createElement as h, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import {
  decodeAcpBinaryApprovalDisplayReason,
  type AcpBinaryApprovalLanguage,
  type AcpBinaryApprovalPayload,
} from '../../contract/binary-approval.ts'
import css from './AcpBinaryApproval.module.css'

/** Structural subset of DSH's pending approval carrier; no value import from ui-approval. */
export interface AcpBinaryPendingApproval extends SessionPendingInteractionBase {
  readonly kind: 'approval'
  readonly toolName: string
  readonly callId?: unknown
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly answerable?: boolean
  answer(outcome: 'allowed-once' | 'rejected'): Promise<void>
}

/** Match only ACP-originated binary approvals carrying a valid structured card payload. */
export function isAcpBinaryApproval(value: unknown): value is AcpBinaryPendingApproval {
  if (typeof value !== 'object' || value === null) return false
  const pending = value as Partial<AcpBinaryPendingApproval>
  return (
    pending.kind === 'approval' &&
    typeof pending.key === 'string' &&
    pending.key.length > 0 &&
    typeof pending.answer === 'function' &&
    decodeAcpBinaryApprovalDisplayReason(pending.displayReason) !== undefined
  )
}

type Props = PropsRuntime<'conversation.composer'> &
  PropsLocale<'acpActivity'> & {
    readonly matched: AcpBinaryPendingApproval
    readonly language: AcpBinaryApprovalLanguage
  }

/** Render a structured two-choice approval card for ACP requests, returning null for non-ACP approvals. */
export function AcpBinaryApproval(props: Props) {
  if (!isAcpBinaryApproval(props.matched)) return null
  const payload = decodeAcpBinaryApprovalDisplayReason(props.matched.displayReason)
  if (payload === undefined) return null
  return h(BinaryApprovalSurface, { ...props, key: props.matched.key, payload })
}

function BinaryApprovalSurface(props: Props & { readonly payload: AcpBinaryApprovalPayload }) {
  const { matched: pending, payload, language, t } = props
  const view = language === 'zh' ? payload.zh : payload.en
  const canAnswer = pending.answerable !== false
  const [answered, setAnswered] = useState(false)
  const [failed, setFailed] = useState(false)
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null)
  const waiting = useRef(false)
  const active = useRef(true)
  const composing = useRef(false)
  const compositionEnded = useRef(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
    }
  }, [])

  const submit = useCallback(
    (outcome: 'allowed-once' | 'rejected'): void => {
      if (waiting.current || pending.answerable === false) return
      waiting.current = true
      setAnswered(true)
      setFailed(false)
      void pending.answer(outcome).catch(() => {
        if (!active.current || pending.answerable === false) return
        waiting.current = false
        setAnswered(false)
        setFailed(true)
      })
    },
    [pending],
  )

  const copyBlock = (index: number, content: string): void => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (typeof clipboard?.writeText !== 'function') return
    void Promise.resolve(clipboard.writeText(content))
      .then(() => {
        if (!active.current) return
        setCopiedIndex(index)
        if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => {
          if (active.current) setCopiedIndex(null)
        }, 1800)
      })
      .catch(() => {})
  }

  const keydown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const element = event.target as Element | null
    const activeElement =
      event.currentTarget.ownerDocument?.activeElement ??
      (typeof document === 'undefined' ? null : document.activeElement)
    if (
      event.defaultPrevented ||
      !event.currentTarget.contains(activeElement) ||
      element?.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]') != null
    )
      return
    if (event.key !== 'Enter' && event.key !== 'Escape') return
    if (event.key === 'Enter' && element?.closest?.('button, a[href], [role="button"]') != null) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    if (
      event.repeat ||
      composing.current ||
      compositionEnded.current ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229
    )
      return
    submit(event.key === 'Enter' ? 'allowed-once' : 'rejected')
  }

  const statusMessage = failed ? t('acpApprovalFailed') : canAnswer ? '' : t('acpApprovalUnavailable')

  return h(
    'div',
    {
      className: css.root,
      'data-approval-key': pending.key,
      'aria-busy': answered,
      onKeyDown: keydown,
      onKeyUpCapture: () => {
        compositionEnded.current = false
      },
      onCompositionStartCapture: () => {
        composing.current = true
      },
      onCompositionEndCapture: () => {
        composing.current = false
        compositionEnded.current = true
      },
    },
    h(
      'div',
      { className: css.card },
      h(
        'div',
        { className: css.strip },
        h(StateDot, { state: answered ? 'ongoing' : 'warning' }),
        t('acpApprovalWaiting'),
      ),
      h(
        'div',
        {
          className: css.body,
          'data-approval-scroll': '',
          tabIndex: 0,
          role: 'group',
          'aria-label': t('acpApprovalDetailAria'),
        },
        h('div', { className: css.headline, 'data-approval-headline': '' }, view.headline),
        view.policyNotice === undefined
          ? null
          : h('p', { className: css.policyNotice, 'data-approval-policy-notice': '' }, view.policyNotice),
        view.summary === undefined
          ? null
          : h('p', { className: css.summary, 'data-approval-summary': '' }, view.summary),
        view.metadata && view.metadata.length > 0
          ? h(
              'dl',
              { className: css.metaList, 'data-approval-metadata': '' },
              ...view.metadata.map((item, index) =>
                h(
                  'div',
                  { className: css.metaRow, key: `${item.label}:${index}` },
                  h('dt', { className: css.metaLabel }, item.label),
                  h('dd', { className: css.metaValue }, item.value),
                ),
              ),
            )
          : null,
        ...(view.codeBlocks ?? []).map((block, index) =>
          h(
            'section',
            { className: css.codeSection, key: `${block.label}:${index}` },
            h(
              'div',
              { className: css.codeHeader },
              h('span', { className: css.codeLabel }, block.label),
              h(
                'button',
                {
                  type: 'button',
                  className: css.copyButton,
                  onClick: () => copyBlock(index, block.content),
                },
                copiedIndex === index ? t('acpApprovalCopied') : t('acpApprovalCopy'),
              ),
            ),
            h('pre', { className: css.codePre, 'data-approval-code': block.language ?? '' }, block.content),
          ),
        ),
        view.choiceNotes && view.choiceNotes.length > 0
          ? h(
              'ul',
              { className: css.notes, 'data-approval-choice-notes': '' },
              ...view.choiceNotes.map((note, index) => h('li', { className: css.note, key: String(index) }, note)),
            )
          : null,
      ),
      h(
        'div',
        { className: css.actionRow },
        statusMessage ? h('p', { className: css.status, role: 'status' }, statusMessage) : null,
        h(
          'div',
          { className: css.actions },
          h(
            Button,
            {
              variant: 'outline',
              className: css.reject,
              disabled: answered || !canAnswer,
              onClick: () => submit('rejected'),
            },
            t('acpApprovalReject'),
          ),
          h(
            Button,
            {
              variant: 'primary',
              disabled: answered || !canAnswer,
              onClick: () => submit('allowed-once'),
            },
            t('acpApprovalAllowOnce'),
          ),
        ),
      ),
    ),
  )
}

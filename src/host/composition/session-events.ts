import { createHash, randomUUID } from 'node:crypto'
import { redactSecretText } from '../../domain/observability/redaction.ts'
import type { AcpActivityInput, AcpActivityStatus } from '../../persistence/activity-journal.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import type { AcpAgentSessionSnapshotView } from '../../contract/remote.ts'
import { activityRawDetail } from './notification-activities.ts'

import {
  EXTERNAL_CHILD_RESULT_PREVIEW_LIMIT,
  type ExternalDelegationNormalizer,
} from '../../domain/subagent/external-delegation.ts'
type Update = AcpSessionNotification['update']
type Notice = NonNullable<AcpAgentSessionSnapshotView['notice']>
const notices = new WeakMap<object, { root: string; expires: number; notice: Notice }>()
const limit = 8192
const text = (value: string) => redactSecretText(value.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).slice(0, limit)
export function showNotice(runtime: object, root: string, update: Extract<Update, { sessionUpdate: 'notice' }>) {
  const message = text([update.title, update.description].filter(Boolean).join(' — ')).trim().slice(0, 512)
  if (!message) return false
  const severity = update.severity === 'error' || update.severity === 'warning' ? update.severity : 'info'
  notices.set(runtime, { root, expires: Date.now() + 8000, notice: { id: randomUUID(), severity, text: message } })
  return true
}
export function liveNotice(runtime: { readonly acpSessionId?: string | undefined } | undefined) {
  const entry = runtime && notices.get(runtime)
  return entry && entry.root === runtime?.acpSessionId && entry.expires > Date.now() ? { notice: entry.notice } : {}
}

function blocks(parts: readonly { type: string; text?: string }[] | null) {
  let value = ''
  for (const part of parts ?? []) {
    value += (part.type === 'text' ? (part.text ?? '') : '[' + part.type + ']').slice(0, limit - value.length)
    if (value.length >= limit) break
  }
  return value
}
interface Child {
  parent: string
  title?: string | null
  description?: string | null
  state?: string
  reason?: string
}
interface Message {
  mixed?: boolean
  displayed?: boolean
  sender?: string | null
  recipient?: string | null
  content: string
}
interface Compaction {
  status: string
  summary: string
  error?: string | null
}
const live = new WeakMap<object, SessionEvents>()
export function sessionEvents(runtime: object, root: string) {
  const known = live.get(runtime)
  if (known?.root === root) return known
  const events = new SessionEvents(root)
  events.attach(runtime)
  return events
}

/** Only transcript associations, never ACP request authority. Ids and patches are scoped to one runtime and root. */
export class SessionEvents {
  private readonly children = new Map<string, Child>()
  private readonly messages = new Map<string, Message>()
  private readonly compactions = new Map<string, Compaction>()
  constructor(readonly root: string) {}
  attach(runtime: object) {
    live.set(runtime, this)
  }
  private known(id: string) {
    return id === this.root || this.children.has(id)
  }
  observe(
    profile: string,
    session: string,
    { sessionId: source, update: u }: AcpSessionNotification,
    anchor: string,
    projection?: ExternalDelegationNormalizer,
  ): AcpActivityInput | undefined {
    if (!this.known(source)) return
    const row = (
      category: string,
      key: string,
      status: AcpActivityStatus,
      presentation: string,
      detail: unknown,
    ): AcpActivityInput => ({
      activityId:
        'acp-' +
        category +
        ':' +
        createHash('sha256')
          .update(JSON.stringify([profile, this.root, source, key]))
          .digest('hex'),
      dshSessionId: session,
      ownerDshSessionId: session,
      promptAnchorMessageId: anchor,
      time: Date.now(),
      kind: category === 'compaction' ? 'other' : 'delegated',
      status,
      presentation: text(presentation),
      rawDetail: activityRawDetail(detail),
    })
    if (u.sessionUpdate === 'compaction_update' || u.sessionUpdate === 'compaction_summary_chunk') {
      const id = u.compactionId
      if (source !== this.root || !id || id.length > 4096) return
      // Preserve patch bases for admitted ids. Evicting a base would turn omission into deletion.
      const initial = !this.compactions.has(id)
      if (initial && this.compactions.size >= 256) return
      const item: Compaction = this.compactions.get(id) ?? { status: 'in_progress', summary: '' }
      if (u.sessionUpdate === 'compaction_update') {
        item.status = u.status
        if (u.summary !== undefined) item.summary = blocks(u.summary)
        if (u.error !== undefined) item.error = u.error?.slice(0, limit) ?? null
      } else item.summary = (item.summary + blocks([u.content])).slice(0, limit)
      this.compactions.set(id, item)
      const status =
        item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled'
          ? item.status
          : item.status === 'in_progress'
            ? 'running'
            : 'unfinished'
      // Redact assembled text, never persist a partial credential from streamed chunks.
      if (!initial && u.sessionUpdate === 'compaction_summary_chunk' && status === 'running') return
      const summary = status === 'running' && u.sessionUpdate === 'compaction_summary_chunk' ? '' : text(item.summary)
      return row(
        'compaction',
        id,
        status,
        'ACP · Context compaction' + (summary ? ' · ' + summary.slice(0, 180) : ''),
        { summary, error: item.error },
      )
    }
    if (u.sessionUpdate === 'subagent_update') {
      const id = u.sessionId
      if (!id || id.length > 4096 || id === this.root || id === source) return
      const child: Child = this.children.get(id) ?? { parent: source }
      if (child.parent !== source || (!this.children.has(id) && this.children.size >= 128)) return
      if (u.title !== undefined) child.title = u.title?.slice(0, 512) ?? null
      if (u.description !== undefined) child.description = u.description?.slice(0, limit) ?? null
      if (u.state !== undefined) {
        if (u.state === null) delete child.state
        else child.state = u.state.state
        delete child.reason
        if (u.state?.state === 'idle' && typeof u.state.stopReason === 'string') child.reason = u.state.stopReason
      }
      this.children.set(id, child)
      const status =
        child.state === 'running' || child.state === 'requires_action'
          ? 'running'
          : child.reason === 'end_turn'
            ? 'completed'
            : child.reason === 'error'
              ? 'failed'
              : child.reason === 'cancelled'
                ? 'cancelled'
                : 'unfinished'
      if (source === this.root)
        projection?.child(id, child.title ?? undefined, u.state === undefined ? undefined : status, Date.now())
      return row(
        'child',
        id,
        status,
        'ACP · ' + (child.title || 'Subagent') + (child.state ? ' · ' + child.state : ''),
        {
          description: child.description,
          state: child.state,
          stopReason: child.reason,
        },
      )
    }
    if (u.sessionUpdate !== 'session_message' && u.sessionUpdate !== 'session_message_chunk') return
    if (!u.messageId || u.messageId.length > 4096) return
    const key = JSON.stringify([source, u.messageId])
    if (!this.messages.has(key) && this.messages.size >= 512) return
    const first = !this.messages.has(key)
    const item: Message = this.messages.get(key) ?? { content: '' }
    if (u.sessionUpdate === 'session_message') {
      if (u.senderSessionId !== undefined) item.sender = u.senderSessionId
      if (u.recipientSessionId !== undefined) item.recipient = u.recipientSessionId
      if (u.content !== undefined) {
        item.content = blocks(u.content)
        item.mixed = u.content?.some((part) => part.type !== 'text') ?? false
      }
    } else {
      if (u.content.type !== 'text') item.mixed = true
      item.content = (item.content + blocks([u.content])).slice(0, limit)
    }
    this.messages.set(key, item)
    const { sender, recipient } = item
    if (
      !sender ||
      !recipient ||
      sender === recipient ||
      !this.known(sender) ||
      !this.known(recipient) ||
      (source !== sender && source !== recipient)
    ) {
      projection?.message(key, first)
      if (item.displayed || sender === null || recipient === null) {
        item.displayed = false
        return row('message', u.messageId, 'unfinished', 'ACP · Session message', {})
      }
      return
    }
    const childId = sender === this.root ? recipient : sender
    projection?.message(
      key,
      first,
      (sender === this.root || recipient === this.root) && this.children.get(childId)?.parent === this.root
        ? {
            child: childId,
            direction: sender === this.root ? 'request' : 'reply',
            text: !item.mixed && item.content.length <= EXTERNAL_CHILD_RESULT_PREVIEW_LIMIT ? item.content : '',
          }
        : undefined,
    )
    item.displayed = true
    const name = (id: string) => (id === this.root ? 'Agent' : this.children.get(id)?.title || 'Subagent')
    return row('message', u.messageId, 'completed', 'ACP · ' + name(sender) + ' → ' + name(recipient), {
      content: text(item.content),
    })
  }
}

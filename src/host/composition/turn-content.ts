import { admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type * as acp from '@agentclientprotocol/sdk'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import { ReplySegments } from './reply-segments.ts'
export type AcpAttachmentStore = Pick<AttachmentStore, 'readImage' | 'imageLimits'> &
  Partial<Pick<AttachmentStore, 'saveImages'>>

/** Keep assistant chunks, attachment admission and activity insertion on the same ordered tail. */
export function turnContent(
  contentOffset: number,
  pushChunk: (chunk: StreamChunk) => void,
  sessionKey: string,
  attachments: AcpAttachmentStore | undefined,
  sidecar: Pick<AcpSidecar, 'append'> | undefined,
) {
  const lastVisibleResponseByAnchor = new Map<string, number>()
  const noteVisibleResponse = (observation: { anchor: string; seq: number }): void => {
    lastVisibleResponseByAnchor.set(observation.anchor, observation.seq)
  }
  const reply = new ReplySegments(contentOffset, pushChunk)
  const emitAgentContent = async (
    content: acp.ContentBlock,
    observation: { anchor: string; seq: number },
    messageId?: string | null,
  ): Promise<void> => {
    if (content.type === 'text') {
      // DSH treats whitespace-only assistant content as non-visible. Keep
      // the same terminal-response rule here so formatting whitespace
      // cannot mask ACP_NO_VISIBLE_RESPONSE.
      if (content.text.trim().length > 0) noteVisibleResponse(observation)
      reply.text(content.text, messageId)
      return
    }
    if (content.type === 'image' && attachments?.saveImages !== undefined) {
      try {
        const [attachment] = await admitEncodedImages(attachments as AttachmentStore, [
          {
            mediaType: content.mimeType as ImageMediaType,
            data: content.data,
          },
        ])
        if (attachment === undefined) throw new Error('attachment store returned no image reference')
        reply.image(attachment)
        noteVisibleResponse(observation)
        return
      } catch {
        // Invalid/unsupported image bytes and storage failures remain
        // visible without exposing the raw base64 payload.
      }
    }
    reply.fallback(content)
    noteVisibleResponse(observation)
  }
  const writeUnsupportedChunkAudit = async (): Promise<void> => {
    const data = reply.degradation
    if (data === undefined || sidecar === undefined) return
    try {
      await sidecar.append(sessionKey as never, { kind: 'degradation', data })
    } catch {
      /* best effort: audit failure never changes the prompt outcome */
    }
  }
  // Attachment admission is asynchronous while ACP notifications are not.
  // Serialize all assistant chunks through one tail so text/image/text
  // cannot be reordered by image validation or storage latency.
  let contentDeliveryTail = Promise.resolve()
  const scheduleContent = (task: () => void | Promise<void>): void => {
    contentDeliveryTail = contentDeliveryTail.then(async () => {
      await task()
    })
  }

  async function activityHead(durableSidecar: Pick<AcpSidecar, 'activityHead' | 'append'>) {
    let committedActivitySeq = 0
    if (typeof durableSidecar.activityHead === 'function') {
      try {
        committedActivitySeq = await durableSidecar.activityHead(sessionKey as never)
      } catch {
        // Activity is a presentation partition. A broken activity head
        // must not turn a successfully settled ACP prompt into an
        // outcome-unknown recovery gate.
        try {
          await durableSidecar.append(sessionKey as never, {
            kind: 'degradation',
            data: {
              code: 'activity-head-unavailable',
              items: [{ type: 'activity-head', reason: 'activity cursor could not be read at turn finish' }],
              keptPreviewChars: 0,
              truncated: false,
            },
          })
        } catch {
          /* best effort diagnostic */
        }
      }
    }

    return committedActivitySeq
  }
  return {
    reply,
    scheduleContent,
    emitAgentContent,
    writeUnsupportedChunkAudit,
    lastVisibleResponseByAnchor,
    activityHead,
    get visible() {
      return lastVisibleResponseByAnchor.size > 0
    },
    drain: () => contentDeliveryTail,
  }
}

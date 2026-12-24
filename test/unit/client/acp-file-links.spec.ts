import { describe, expect, it } from 'vitest'
import type { AssistantBlock, ChatConversationViewNode, ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  activityWindowKey,
  hasNormalizableAcpFileLinks,
  normalizeAcpChatNodes,
  normalizeAcpFileLinks,
  type ActivityWindow,
} from '../../../src/client/ui/acp-chat-normalization.ts'
import type { AcpActivityNodeData } from '../../../src/client/ui/activity-definitions.ts'

describe('normalizeAcpFileLinks', () => {
  it('returns the exact input reference when no file:// scheme appears', () => {
    const plain = 'See [docs](https://example.com/guide) and [local](/Users/a/b.ts#L10).'
    expect(normalizeAcpFileLinks(plain)).toBe(plain)
  })

  it('normalizes POSIX, localhost, angle-bracket, Windows, and image file:// targets losslessly', () => {
    expect(normalizeAcpFileLinks('Check [b.ts](file:///Users/a/b.ts#L10-L20).')).toBe(
      'Check [b.ts](</Users/a/b.ts#L10-L20>).',
    )
    expect(normalizeAcpFileLinks('Check [my file](file:///Users/a/my%20file.ts:24).')).toBe(
      'Check [my file](</Users/a/my file.ts:24>).',
    )
    expect(normalizeAcpFileLinks('Check [range](file:///Users/a/my%20file.ts:24-30).')).toBe(
      'Check [range](</Users/a/my file.ts:24-30>).',
    )
    expect(normalizeAcpFileLinks('Check [angle](<file:///Users/a/my file.ts#L1-L5>).')).toBe(
      'Check [angle](</Users/a/my file.ts#L1-L5>).',
    )
    expect(normalizeAcpFileLinks('Check [local](file://localhost/Users/a/b.ts#L12).')).toBe(
      'Check [local](</Users/a/b.ts#L12>).',
    )
    expect(normalizeAcpFileLinks('Win [a.ts](file:///C:/repo/a.ts#L5).')).toBe('Win [a.ts](<C:/repo/a.ts#L5>).')
    expect(normalizeAcpFileLinks('Win enc [a.ts](file:///C%3A/repo/my%20file.ts#L5).')).toBe(
      'Win enc [a.ts](<C:/repo/my file.ts#L5>).',
    )
    expect(normalizeAcpFileLinks('Preview ![img](file:///Users/a/my%20chart.png).')).toBe(
      'Preview ![img](</Users/a/my chart.png>).',
    )
    expect(normalizeAcpFileLinks('Code label [`index.ts`](file:///Users/a/index.ts#L42).')).toBe(
      'Code label [`index.ts`](</Users/a/index.ts#L42>).',
    )
    expect(
      normalizeAcpFileLinks('Parens [fn](file:///Users/a/foo(1).ts#L3) and [t](file:///Users/a/b.ts "Title").'),
    ).toBe('Parens [fn](</Users/a/foo(1).ts#L3>) and [t](</Users/a/b.ts> "Title").')
    expect(normalizeAcpFileLinks('UTF-8 [文档](file:///Users/a/%E6%96%87%E6%A1%A3.md#L2).')).toBe(
      'UTF-8 [文档](</Users/a/文档.md#L2>).',
    )
    expect(normalizeAcpFileLinks('[ref]: file:///Users/a/my%20file.ts#L9')).toBe('[ref]: </Users/a/my file.ts#L9>')
  })

  it('keeps percent-encoding for parseFileLink/CommonMark-significant characters and rejects control chars or malformed escapes', () => {
    expect(normalizeAcpFileLinks('[special](file:///Users/a/100%25%23a%3Fb%3Ec%3Cd.ts#L8)')).toBe(
      '[special](</Users/a/100%25%23a%3Fb%3Ec%3Cd.ts#L8>)',
    )
    const withNewline = '[ctrl](file:///Users/a/bad%0Aname.ts)'
    expect(normalizeAcpFileLinks(withNewline)).toBe(withNewline)
    const malformed = '[bad](file:///Users/a/bad%ZZname.ts)'
    expect(normalizeAcpFileLinks(malformed)).toBe(malformed)
    const withQuery = '[q](file:///Users/a/file.ts?raw=1)'
    expect(normalizeAcpFileLinks(withQuery)).toBe(withQuery)
  })

  it('preserves remote UNC file:// hosts, ordinary HTTP(S) URLs, and raw non-link file:// mentions', () => {
    const input = [
      'Remote UNC: [share](file://remote-host/share/a.ts#L1)',
      'HTTP link: [web](https://example.com/file:///Users/a/b.ts)',
      'Plain text: file:///Users/a/b.ts',
    ].join('\n')
    expect(normalizeAcpFileLinks(input)).toBe(input)
  })

  it('never rewrites file:// links inside fenced code blocks (```, ````, ~~~) or inline code spans', () => {
    const input = [
      'Inline single: `[a](file:///Users/a/inline1.ts#L1)` and real [ok1](file:///Users/a/ok1.ts#L2)',
      'Inline double: `` `[b](file:///Users/a/inline2.ts)` `` and real [ok2](file:///Users/a/ok2.ts)',
      '```markdown',
      '[fenced3](file:///Users/a/fenced3.ts#L3)',
      '```',
      '````markdown',
      '```',
      '[fenced4](file:///Users/a/fenced4.ts#L4)',
      '```',
      '````',
      '~~~md',
      '[tilde](file:///Users/a/tilde.ts#L5)',
      '~~~',
      '> ```ts',
      '> // [quoted](file:///Users/a/quoted.ts#L6)',
      '> ```',
      'After fences: [ok3](file:///Users/a/ok3.ts#L7)',
    ].join('\n')

    const expected = [
      'Inline single: `[a](file:///Users/a/inline1.ts#L1)` and real [ok1](</Users/a/ok1.ts#L2>)',
      'Inline double: `` `[b](file:///Users/a/inline2.ts)` `` and real [ok2](</Users/a/ok2.ts>)',
      '```markdown',
      '[fenced3](file:///Users/a/fenced3.ts#L3)',
      '```',
      '````markdown',
      '```',
      '[fenced4](file:///Users/a/fenced4.ts#L4)',
      '```',
      '````',
      '~~~md',
      '[tilde](file:///Users/a/tilde.ts#L5)',
      '~~~',
      '> ```ts',
      '> // [quoted](file:///Users/a/quoted.ts#L6)',
      '> ```',
      'After fences: [ok3](</Users/a/ok3.ts#L7>)',
    ].join('\n')

    const result = normalizeAcpFileLinks(input)
    expect(result).toBe(expected)
    // Idempotent on second pass
    expect(normalizeAcpFileLinks(result)).toBe(result)
  })
})

describe('normalizeAcpChatNodes file:// projection', () => {
  function assistantNode(
    blocks: readonly AssistantBlock[],
    options: { readonly historicalLookup?: true; readonly settled?: boolean } = {},
  ) {
    const data: AcpActivityNodeData = {
      ownerDshSessionId: 'session-1',
      promptAnchorMessageId: 'prompt-1',
      profileId: 'antigravity',
      agentSessionId: 'agy-1',
      committedActivitySeq: 1,
      ...(options.settled === false ? {} : { settled: true }),
      ...(options.historicalLookup ? { historicalLookup: true } : {}),
    }
    const node = {
      key: 'reply-1',
      id: 'reply-1',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location: {
        kind: 'step',
        turn: { turn: 1 },
        step: {
          step: 1,
          data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) },
        },
      },
      data: {
        turn: 1,
        step: 1,
        status: options.settled === false ? 'running' : 'settled',
        blocks,
        ...(options.settled === false
          ? {}
          : { finalNode: { kind: 'assistant', seq: 10, time: 10, turn: 1, step: 1, blocks, messageId: 'reply-1' } }),
      },
    } as unknown as ChatConversationViewNode
    return { node, data }
  }

  it('projects file:// links in normal ACP assistant-step text blocks without mutating persisted blocks', () => {
    const rawBlock: AssistantBlock = {
      kind: 'text',
      text: 'Updated [app.ts](file:///Users/colin/repo/app.ts#L10-L20) (see `[raw](file:///Users/colin/raw.ts)`).',
    }
    const { node, data } = assistantNode([rawBlock])
    const windows = new Map<string, ActivityWindow>([[activityWindowKey(data), { rows: [], unavailable: false }]])

    const projected = normalizeAcpChatNodes([node], windows)
    const reply = projected.find((item): item is ChatNode<'assistant-step'> => item.kind === 'assistant-step')!
    expect(reply.data.blocks).toEqual([
      {
        kind: 'text',
        text: 'Updated [app.ts](</Users/colin/repo/app.ts#L10-L20>) (see `[raw](file:///Users/colin/raw.ts)`).',
      },
    ])
    // Original persisted block text remains untouched.
    expect(rawBlock.text).toContain('file:///Users/colin/repo/app.ts#L10-L20')
  })

  it('normalizes historical text-only ACP replies with zero tool rows and maintains node reference stability', () => {
    const { node, data } = assistantNode(
      [{ kind: 'text', text: 'Look at [main.ts](file:///Users/colin/my%20repo/main.ts:24).' }],
      { historicalLookup: true },
    )
    expect(hasNormalizableAcpFileLinks(node)).toBe(true)

    const emptyWindows = new Map<string, ActivityWindow>([[activityWindowKey(data), { rows: [], unavailable: false }]])
    const first = normalizeAcpChatNodes([node], emptyWindows)
    const firstReply = first[0] as ChatNode<'assistant-step'>
    expect(firstReply.data.blocks).toEqual([
      { kind: 'text', text: 'Look at [main.ts](</Users/colin/my repo/main.ts:24>).' },
    ])

    // Re-running with `previous` reuses the exact projected node reference when unchanged.
    const second = normalizeAcpChatNodes(
      [node],
      emptyWindows,
      undefined,
      new Map(first.map((item) => [item.key, item])),
    )
    expect(second[0]).toBe(first[0])

    // Historical lookup without file:// links stays completely untouched (native reference preserved).
    const plain = assistantNode([{ kind: 'text', text: 'Plain reply without file URIs.' }], { historicalLookup: true })
    expect(hasNormalizableAcpFileLinks(plain.node)).toBe(false)
    expect(normalizeAcpChatNodes([plain.node], emptyWindows)[0]).toBe(plain.node)
  })
})

import type * as acp from '@agentclientprotocol/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACP_BINARY_APPROVAL_CARD_KEY,
  decodeAcpBinaryApprovalDisplayReason,
  encodeAcpBinaryApprovalDisplayReason,
  type AcpBinaryApprovalPayload,
} from '../../../src/contract/binary-approval.ts'
import {
  createAcpNativePermissionHandler,
  type AcpNativeApprovalService,
} from '../../../src/domain/policy/permissions.ts'

const hookState = vi.hoisted(() => ({
  index: 0,
  updates: [] as { slot: number; value: unknown }[],
  effects: [] as (() => void | (() => void))[],
  refs: [] as { current: unknown }[],
}))

vi.mock('react', () => ({
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: {
      ...(props ?? {}),
      ...(children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }),
    },
  }),
  useCallback: <T>(fn: T) => fn,
  useEffect: (effect: () => void | (() => void)) => hookState.effects.push(effect),
  useRef: (initial: unknown) => {
    const ref = { current: initial }
    hookState.refs.push(ref)
    return ref
  },
  useState: (initial: unknown) => {
    const slot = hookState.index++
    return [initial, (value: unknown) => hookState.updates.push({ slot, value })]
  },
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: function Button(props: Record<string, unknown>) {
    return { type: 'button', props }
  },
  StateDot: function StateDot(props: Record<string, unknown>) {
    return { type: 'state-dot', props }
  },
}))

import {
  AcpBinaryApproval,
  isAcpBinaryApproval,
  type AcpBinaryPendingApproval,
} from '../../../src/client/ui/acp-binary-approval.ts'

interface RenderedElement {
  type?: unknown
  props?: Record<string, unknown>
}

function renderTree(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node !== 'object' || node === null) return node
  const element = node as RenderedElement
  if (typeof element.type === 'function') {
    hookState.index = 0
    return renderTree(element.type(element.props ?? {}))
  }
  const children = renderTree(element.props?.children)
  return { ...element, props: { ...(element.props ?? {}), children } }
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object' || node === null) return ''
  return textOf((node as RenderedElement).props?.children)
}

function findAll(node: unknown, predicate: (el: RenderedElement) => boolean): RenderedElement[] {
  const out: RenderedElement[] = []
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const item of current) visit(item)
      return
    }
    if (typeof current !== 'object' || current === null) return
    const el = current as RenderedElement
    if (predicate(el)) out.push(el)
    visit(el.props?.children)
  }
  visit(node)
  return out
}

const liveAgent = { id: 'live-agent' }

async function captureBinaryApproval(
  toolCall: acp.RequestPermissionRequest['toolCall'],
  deps: {
    verifiedToolName?: string
    nativeQuestionProfile?: 'antigravity'
    locale?: string
    options?: acp.PermissionOption[]
  } = {},
) {
  const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'allowed-once')
  const handler = createAcpNativePermissionHandler({
    approval: { request },
    getAgent: () => liveAgent,
    ...(deps.verifiedToolName === undefined ? {} : { verifiedToolName: deps.verifiedToolName }),
    ...(deps.nativeQuestionProfile === undefined ? {} : { nativeQuestionProfile: deps.nativeQuestionProfile }),
    ...(deps.locale === undefined ? {} : { locale: deps.locale }),
  })
  await handler({
    sessionId: 'acp-session',
    toolCall,
    options: deps.options ?? [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  })
  expect(request).toHaveBeenCalledOnce()
  return request.mock.calls[0]![0]
}

function makePending(
  overrides: {
    readonly key?: string
    readonly toolName?: string
    readonly reason?: string | undefined
    readonly displayReason?: { readonly en: string; readonly [locale: string]: string } | undefined
    readonly answerable?: boolean
    readonly answer?: AcpBinaryPendingApproval['answer']
  } = {},
): AcpBinaryPendingApproval {
  return {
    kind: 'approval',
    key: overrides.key ?? 'approval:session-1:call-1',
    sessionId: 'session-1' as never,
    toolName: overrides.toolName ?? 'cua_run_code',
    ...(overrides.reason === undefined ? {} : { reason: overrides.reason }),
    ...(overrides.displayReason === undefined ? {} : { displayReason: overrides.displayReason }),
    answerable: overrides.answerable ?? true,
    answer: overrides.answer ?? vi.fn(async () => undefined),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  hookState.index = 0
  hookState.updates.length = 0
  hookState.effects.length = 0
  hookState.refs.length = 0
})

describe('binary-approval contract encode/decode', () => {
  it('round-trips bilingual structured payloads while keeping en/zh clean plain text', () => {
    const payload: AcpBinaryApprovalPayload = {
      version: 1,
      en: {
        headline: 'cua_run_code',
        summary: 'Inspect browser state',
        metadata: [{ label: 'Working directory', value: '/workspace' }],
        codeBlocks: [{ label: 'Code', language: 'javascript', content: 'const x = 1\nconsole.log(x)' }],
        choiceNotes: ['Choosing Reject cancels this request.'],
      },
      zh: {
        headline: 'cua_run_code',
        summary: '检查浏览器状态',
        metadata: [{ label: '工作目录', value: '/workspace' }],
        codeBlocks: [{ label: '代码', language: 'javascript', content: 'const x = 1\nconsole.log(x)' }],
        choiceNotes: ['选择「拒绝」会取消本次请求。'],
      },
    }
    const encoded = encodeAcpBinaryApprovalDisplayReason(
      { en: 'cua_run_code\nInspect browser state', zh: 'cua_run_code\n检查浏览器状态' },
      payload,
    )
    expect(encoded.en).toBe('cua_run_code\nInspect browser state')
    expect(encoded.zh).toBe('cua_run_code\n检查浏览器状态')
    expect(decodeAcpBinaryApprovalDisplayReason(encoded)).toEqual(payload)
  })

  it.each([
    undefined,
    null,
    'plain string',
    { en: 'Run command', zh: '执行命令' },
    { en: 'x', zh: 'x', [ACP_BINARY_APPROVAL_CARD_KEY]: '{invalid-json' },
    {
      en: 'x',
      zh: 'x',
      [ACP_BINARY_APPROVAL_CARD_KEY]: JSON.stringify({ version: 2, en: { headline: 'a' }, zh: { headline: 'b' } }),
    },
    {
      en: 'x',
      zh: 'x',
      [ACP_BINARY_APPROVAL_CARD_KEY]: JSON.stringify({ version: 1, en: { headline: '   ' }, zh: { headline: 'b' } }),
    },
    {
      en: 'x',
      zh: 'x',
      [ACP_BINARY_APPROVAL_CARD_KEY]: JSON.stringify({
        version: 1,
        en: { headline: 'ok', codeBlocks: [{ label: 'Code', content: 123 }] },
        zh: { headline: 'ok' },
      }),
    },
    {
      en: 'x',
      zh: 'x',
      [ACP_BINARY_APPROVAL_CARD_KEY]: JSON.stringify({
        version: 1,
        en: { headline: 'ok', metadata: 'not-an-array' },
        zh: { headline: 'ok' },
      }),
    },
  ])('safely rejects malformed or non-ACP displayReason: %j', (candidate) => {
    expect(decodeAcpBinaryApprovalDisplayReason(candidate)).toBeUndefined()
  })
})

describe('AcpBinaryApproval structured rendering', () => {
  it('renders 20+ line indented cua_run_code JS script with clean headline, summary, and verbatim <pre> newlines', async () => {
    const cuaScript = [
      'async function inspectCapabilities() {',
      '  const features = {',
      '    screenshot: typeof cua.screenshot === "function",',
      '    click: typeof cua.click === "function",',
      '    type: typeof cua.type === "function",',
      '    scroll: typeof cua.scroll === "function",',
      '  };',
      '  const results = [];',
      '  for (const [name, available] of Object.entries(features)) {',
      '    if (available) {',
      '      results.push(`ok:${name}`);',
      '    } else {',
      '      results.push(`missing:${name}`);',
      '    }',
      '  }',
      '  try {',
      '    const screen = await cua.screenshot({ fullPage: false });',
      '    console.log("dimensions", screen.width, screen.height);',
      '  } catch (err) {',
      '    console.error("capture failed", err?.message ?? String(err));',
      '  }',
      '  return results.join("\\n");',
      '}',
      'return await inspectCapabilities();',
    ].join('\n')
    expect(cuaScript.split('\n').length).toBeGreaterThanOrEqual(24)

    const approvalCall = await captureBinaryApproval(
      {
        toolCallId: 'call-cua-1',
        name: 'mcp_dsh_host_cua_run_code',
        title: 'Call MCP Tool',
        kind: 'other',
        rawInput: {
          server: 'dsh_host',
          tool: 'cua_run_code',
          arguments: {
            description: 'Check CUA capabilities and verify screenshot dimensions',
            code: cuaScript,
            timeoutMs: 15000,
          },
        },
      },
      { verifiedToolName: 'cua_run_code' },
    )

    // Plain text displayReason remains readable for team lists / logs (never raw JSON).
    expect(approvalCall.displayReason?.en).toContain('cua_run_code')
    expect(approvalCall.displayReason?.en).not.toContain('"version":1')
    expect(approvalCall.displayReason?.zh).toContain('代码:')

    const pending = makePending({
      toolName: approvalCall.toolName,
      reason: approvalCall.reason,
      displayReason: approvalCall.displayReason,
    })
    expect(isAcpBinaryApproval(pending)).toBe(true)

    const renderedZh = renderTree(
      AcpBinaryApproval({ matched: pending, language: 'zh', t: (key: string) => key } as never),
    ) as RenderedElement

    expect(renderedZh.props?.['data-approval-key']).toBe(pending.key)
    expect(findAll(renderedZh, (el) => el.props?.['data-approval-scroll'] === '')).toHaveLength(1)

    const headline = findAll(renderedZh, (el) => el.props?.['data-approval-headline'] === '')
    expect(headline).toHaveLength(1)
    expect(textOf(headline[0])).toBe('cua_run_code')

    const summary = findAll(renderedZh, (el) => el.props?.['data-approval-summary'] === '')
    expect(summary).toHaveLength(1)
    expect(textOf(summary[0])).toBe('Check CUA capabilities and verify screenshot dimensions')

    const pres = findAll(renderedZh, (el) => el.type === 'pre')
    expect(pres).toHaveLength(2)
    expect(pres[0]!.props?.['data-approval-code']).toBe('javascript')
    expect(textOf(pres[0])).toBe(cuaScript)
    expect(textOf(pres[0]).split('\n')).toHaveLength(cuaScript.split('\n').length)
    expect(pres[1]!.props?.['data-approval-code']).toBe('json')
    expect(textOf(pres[1])).toBe(JSON.stringify({ timeoutMs: 15000 }, null, 2))
  })

  it('renders multiline bash command with cwd and Antigravity wait metadata without stuffing command into headline', async () => {
    const script = ['set -euo pipefail', 'cd /workspace/project', 'echo "line 1"', 'echo "line 2"'].join('\n')

    const approvalCall = await captureBinaryApproval(
      {
        toolCallId: 'call-bash-1',
        title: script,
        kind: 'execute',
        rawInput: {
          command: script,
          CommandLine: script,
          cwd: '/workspace/project',
          Cwd: '/workspace/project',
          WaitMsBeforeAsync: 5000,
          description: 'Run verification build steps',
        },
        locations: [{ path: '/workspace/project/package.json', line: 12 }],
      },
      { nativeQuestionProfile: 'antigravity' },
    )

    const pending = makePending({
      toolName: approvalCall.toolName,
      displayReason: approvalCall.displayReason,
    })

    const renderedZh = renderTree(
      AcpBinaryApproval({ matched: pending, language: 'zh', t: (key: string) => key } as never),
    )
    const renderedEn = renderTree(
      AcpBinaryApproval({ matched: pending, language: 'en', t: (key: string) => key } as never),
    )

    expect(textOf(findAll(renderedZh, (el) => el.props?.['data-approval-headline'] === '')[0])).toBe('执行命令')
    expect(textOf(findAll(renderedEn, (el) => el.props?.['data-approval-headline'] === '')[0])).toBe('Run a command')
    expect(textOf(findAll(renderedZh, (el) => el.props?.['data-approval-summary'] === '')[0])).toBe(
      'Run verification build steps',
    )

    const metaRowsZh = findAll(renderedZh, (el) => el.type === 'dt' || el.type === 'dd').map(textOf)
    expect(metaRowsZh).toEqual([
      '工作目录',
      '/workspace/project',
      '转入后台前等待',
      '5000 毫秒',
      '位置',
      './package.json:12',
    ])

    const pres = findAll(renderedZh, (el) => el.type === 'pre')
    expect(pres).toHaveLength(1)
    expect(pres[0]!.props?.['data-approval-code']).toBe('sh')
    expect(textOf(pres[0])).toBe(script)
  })

  it('renders third-party mcp__linear__create_issue cleanly with MCP header and JSON parameter block', async () => {
    const approvalCall = await captureBinaryApproval({
      toolCallId: 'call-linear-1',
      name: 'mcp__linear__create_issue',
      kind: 'other',
      rawInput: {
        description: 'File follow-up ticket for approval card layout',
        teamId: 'ENG',
        title: 'Structured ACP approval cards',
        priority: 2,
      },
    })

    const pending = makePending({
      toolName: approvalCall.toolName,
      displayReason: approvalCall.displayReason,
    })
    const rendered = renderTree(
      AcpBinaryApproval({ matched: pending, language: 'en', t: (key: string) => key } as never),
    )

    expect(textOf(findAll(rendered, (el) => el.props?.['data-approval-headline'] === '')[0])).toBe(
      'MCP · linear / create_issue',
    )
    expect(textOf(findAll(rendered, (el) => el.props?.['data-approval-summary'] === '')[0])).toBe(
      'File follow-up ticket for approval card layout',
    )
    const pres = findAll(rendered, (el) => el.type === 'pre')
    expect(pres).toHaveLength(1)
    expect(pres[0]!.props?.['data-approval-code']).toBe('json')
    expect(textOf(pres[0])).toBe(
      JSON.stringify({ teamId: 'ENG', title: 'Structured ACP approval cards', priority: 2 }, null, 2),
    )
  })

  it('renders file edits and patches with path metadata and multiline diff/code blocks', async () => {
    const before = 'const oldA = 1\nconst oldB = 2'
    const after = 'const newA = 10\nconst newB = 20\nconst newC = 30'
    const approvalCall = await captureBinaryApproval({
      toolCallId: 'call-edit-1',
      name: 'replace_file_content',
      kind: 'edit',
      rawInput: {
        TargetFile: '/workspace/src/app.ts',
        cwd: '/workspace',
        TargetContent: before,
        ReplacementContent: after,
        overwrite: false,
      },
    })

    const pending = makePending({
      toolName: approvalCall.toolName,
      displayReason: approvalCall.displayReason,
    })
    const rendered = renderTree(
      AcpBinaryApproval({ matched: pending, language: 'zh', t: (key: string) => key } as never),
    )

    expect(textOf(findAll(rendered, (el) => el.props?.['data-approval-headline'] === '')[0])).toBe('编辑文件')
    const meta = findAll(rendered, (el) => el.type === 'dt' || el.type === 'dd').map(textOf)
    expect(meta).toEqual(['工作目录', '/workspace', '文件路径', './src/app.ts', '已有文件', '保留已有文件。'])

    const pres = findAll(rendered, (el) => el.type === 'pre')
    expect(pres).toHaveLength(2)
    expect(textOf(pres[0])).toBe(before)
    expect(textOf(pres[1])).toBe(after)
  })

  it('returns null and refuses to intercept native non-ACP PendingApproval objects', () => {
    const nativeApproval = makePending({
      toolName: 'bash',
      reason: 'Run rm -rf /tmp/demo',
      displayReason: { en: 'Run rm -rf /tmp/demo', zh: '执行 rm -rf /tmp/demo' },
    })
    expect(isAcpBinaryApproval(nativeApproval)).toBe(false)
    expect(AcpBinaryApproval({ matched: nativeApproval, language: 'en', t: (key: string) => key } as never)).toBeNull()

    const corrupted = makePending({
      displayReason: { en: 'x', zh: 'x', [ACP_BINARY_APPROVAL_CARD_KEY]: 'not-json' },
    })
    expect(isAcpBinaryApproval(corrupted)).toBe(false)
    expect(AcpBinaryApproval({ matched: corrupted, language: 'en', t: (key: string) => key } as never)).toBeNull()
  })

  it('handles allow/reject buttons, keyboard shortcuts with IME guard, clipboard copy, and failure recovery', async () => {
    const approvalCall = await captureBinaryApproval({
      toolCallId: 'call-kbd-1',
      kind: 'execute',
      rawInput: { command: 'echo hi\necho bye' },
    })

    // 1. Button clicks
    const pendingClick = makePending({ displayReason: approvalCall.displayReason })
    const treeClick = renderTree(
      AcpBinaryApproval({ matched: pendingClick, language: 'en', t: (key: string) => key } as never),
    )
    const buttons = findAll(treeClick, (el) => el.type === 'button')
    const allowBtn = buttons.find((btn) => textOf(btn) === 'acpApprovalAllowOnce')!
    const rejectBtn = buttons.find((btn) => textOf(btn) === 'acpApprovalReject')!
    const copyBtn = buttons.find((btn) => textOf(btn) === 'acpApprovalCopy')!

    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      ;(copyBtn.props?.onClick as () => void)()
      await Promise.resolve()
      expect(writeText).toHaveBeenCalledExactlyOnceWith('echo hi\necho bye')
    } finally {
      vi.unstubAllGlobals()
    }

    ;(allowBtn.props?.onClick as () => void)()
    await Promise.resolve()
    expect(pendingClick.answer).toHaveBeenCalledExactlyOnceWith('allowed-once')
    // Second click while busy is ignored
    ;(rejectBtn.props?.onClick as () => void)()
    expect(pendingClick.answer).toHaveBeenCalledTimes(1)

    // 2. Keyboard Enter / Escape + IME guard
    const pendingKey = makePending({ displayReason: approvalCall.displayReason })
    const root = renderTree(
      AcpBinaryApproval({ matched: pendingKey, language: 'en', t: (key: string) => key } as never),
    ) as RenderedElement

    const focusTarget = { closest: () => null }
    const makeKeyEvent = (key: string, extra: Record<string, unknown> = {}) => ({
      key,
      defaultPrevented: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      keyCode: 0,
      nativeEvent: { isComposing: false },
      target: focusTarget,
      currentTarget: {
        ownerDocument: { activeElement: focusTarget },
        contains: (node: unknown) => node === focusTarget,
      },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...extra,
    })

    // IME composing (isComposing or keyCode 229) must not submit
    ;(root.props?.onKeyDown as (e: unknown) => void)(makeKeyEvent('Enter', { nativeEvent: { isComposing: true } }))
    ;(root.props?.onKeyDown as (e: unknown) => void)(makeKeyEvent('Enter', { keyCode: 229 }))
    ;(root.props?.onCompositionStartCapture as () => void)()
    ;(root.props?.onCompositionEndCapture as () => void)()
    ;(root.props?.onKeyDown as (e: unknown) => void)(makeKeyEvent('Enter'))
    expect(pendingKey.answer).not.toHaveBeenCalled()

    // After keyUpCapture clears compositionEnded, Escape rejects
    ;(root.props?.onKeyUpCapture as () => void)()
    ;(root.props?.onKeyDown as (e: unknown) => void)(makeKeyEvent('Escape'))
    expect(pendingKey.answer).toHaveBeenCalledExactlyOnceWith('rejected')

    // 3. Failure recovery without leaking provider error text
    const pendingFail = makePending({
      displayReason: approvalCall.displayReason,
      answer: vi.fn(async () => {
        throw new Error('secret-provider-stack-trace')
      }),
    })
    const treeFail = renderTree(
      AcpBinaryApproval({ matched: pendingFail, language: 'en', t: (key: string) => key } as never),
    )
    const failAllow = findAll(treeFail, (el) => el.type === 'button').find(
      (btn) => textOf(btn) === 'acpApprovalAllowOnce',
    )!
    ;(failAllow.props?.onClick as () => void)()
    await Promise.resolve()
    await Promise.resolve()
    expect(hookState.updates.map((u) => u.value)).not.toContain('secret-provider-stack-trace')
    expect(hookState.updates).toContainEqual({ slot: 1, value: true })
  })
})

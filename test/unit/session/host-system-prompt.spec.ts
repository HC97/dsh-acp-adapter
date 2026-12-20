import { describe, expect, it } from 'vitest'
import { createSystemMessage, createUserMessage, type SystemMessage } from '@deepseek-ai/dsh-llm'
import {
  ACP_ASK_AND_TODO_PROMPT,
  ACP_ASK_ONLY_PROMPT,
  ACP_TODO_ONLY_PROMPT,
  hasPtcSkillDeclaration,
  hostSystemPrompt,
  shouldKeepHostSystemSection,
} from '../../../src/domain/session/host-system-prompt.ts'

function section(name: string, text: string): SystemMessage {
  return {
    ...createSystemMessage(text),
    source: { kind: 'system-prompt', sections: [{ name, state: 'active', contentIndex: 0, order: 1 }] },
  }
}

describe('native system prompt boundary', () => {
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'user input' }] })
  it('reads each finalized leading system value, including removal', () => {
    expect(hostSystemPrompt({ messages: [createSystemMessage('A'), user] })).toBe('A')
    expect(hostSystemPrompt({ messages: [createSystemMessage('B'), user] })).toBe('B')
    expect(hostSystemPrompt({ messages: [createSystemMessage(''), user] })).toBe('')
    expect(hostSystemPrompt({ messages: [user] })).toBe('')
  })
  it('preserves explicit one-shot prompt precedence and whitespace', () => {
    const messages = [createSystemMessage('history')]
    expect(hostSystemPrompt({ messages, system: '' })).toBe('')
    expect(hostSystemPrompt({ messages, system: '  override\n' })).toBe('  override\n')
    expect(hostSystemPrompt({ messages: [createSystemMessage(' \n ')] })).toBe(' \n ')
  })
  it('attributes only the stock, sectioned Host identity to the ACP client', () => {
    const identity = 'You are an AI agent powered by DeepSeek Harness.'
    const stock = section('harness:identity', identity)
    expect(hostSystemPrompt({ messages: [stock] })).toBe('The client for this conversation is DeepSeek Harness.')
    expect(hostSystemPrompt({ messages: [stock], system: identity })).toBe(identity)
    expect(hostSystemPrompt({ messages: [createSystemMessage(identity)] })).toBe(identity)
    expect(hostSystemPrompt({ messages: [section('deployment:persona', identity)] })).toBe(identity)
    const custom = identity + ' Follow the deployment policy.'
    expect(hostSystemPrompt({ messages: [stock, section('harness:identity', custom)] })).toBe(custom)
  })
  it('applies ordered replacements and retirements without leaking notices or superseded text', () => {
    const node = (texts: string[], source: Omit<SystemMessage['source'], 'kind'>): SystemMessage => ({
      ...createSystemMessage(''),
      source: { kind: 'system-prompt', ...source },
      content: texts.map((text) => ({ type: 'text', text })),
    })
    const messages = [
      createSystemMessage('old unsectioned prompt'),
      user,
      node(['one', 'two'], {
        reset: true,
        sections: [
          { name: 'a', state: 'active', order: 1, contentIndex: 0 },
          { name: 'b', state: 'active', order: 2, contentIndex: 1 },
        ],
      }),
      user,
      node(['retired a', 'replaced b', 'new b', 'new c'], {
        sections: [
          { name: 'a', state: 'retired', noticeIndex: [0] },
          { name: 'c', state: 'active', order: 1, contentIndex: 3 },
          { name: 'b', state: 'active', order: 1, contentIndex: 2, noticeIndex: [1] },
        ],
      }),
    ]
    expect(hostSystemPrompt({ messages })).toBe('new b\n\nnew c')
    expect(hostSystemPrompt({ messages: [...messages, node([], { complete: true, sections: [] })] })).toBe('')
  })
  it('takes PTC skill guidance only from the current SDK declaration of the exact binding', () => {
    const declaration = 'interface ToolArgsMap {\n  skill: { name: string };\n}'
    const initial = section('tools:sdk', declaration)
    expect(hasPtcSkillDeclaration([initial])).toBe(true)
    expect(
      hasPtcSkillDeclaration([
        initial,
        section('tools:sdk', 'interface ToolArgsMap {\n  skill_search: {\n    skill: string;\n  };\n}'),
      ]),
    ).toBe(false)
    expect(
      hasPtcSkillDeclaration([
        section('other', declaration),
        createSystemMessage(declaration),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: declaration }] }),
      ]),
    ).toBe(false)
  })

  it('does not promote user input or a later system message on an incapable route', () => {
    expect(hostSystemPrompt({ messages: [user, createSystemMessage('late')] })).toBe('')
  })

  it('prunes host system prompt sections for tools withheld by the ACP supplement whitelist', () => {
    const messages = [
      section('harness:identity', 'You are an AI agent powered by DeepSeek Harness.'),
      section('tool:present', 'Use present to display artifacts.'),
      section('tool:skill', 'Use skill to load DSH skills.'),
      section('tool:todo_write', 'Use todo_write for task tracking.'),
      section('tool:bash', 'Run commands with bash.'),
      section('tool:read', 'Read files with read.'),
      section('tool:jobs', 'Inspect background jobs.'),
      section('tool:web_search', 'Search the web.'),
      section('tool:web_fetch', 'Fetch URLs with web_fetch.'),
      section('plan:policy', 'Call exit_plan_mode when ready.'),
      section('tool:goal', 'Track goals with create_goal.'),
      section('tool:subagent', 'Delegate via subagent.'),
      section('tool:subagent:depth', 'Max subagent depth.'),
      section('team:policy', 'Coordinate via team_task_create.'),
      section('tool:schedule', 'Schedule recurring tasks.'),
      section('tool:document', 'Use document_convert and document_render.'),
      section('computer-use:dsh-cua', 'Operate the desktop via cua_run_code.'),
      section('tool:worktree', 'Isolate work in git worktrees.'),
      section('mcp:playwright', 'Playwright MCP server guidance.'),
    ]

    // Antigravity default: base tools + external MCP only (no bash, fs, web_fetch, subagent, schedule, office, cua, worktree)
    const agyDefault = new Set(['present', 'ask_user_question', 'todo_write', 'skill', 'mcp__playwright__open'])
    const agyPrompt = hostSystemPrompt({ messages }, { allowedTools: agyDefault })
    expect(agyPrompt).toContain('The client for this conversation is DeepSeek Harness.')
    expect(agyPrompt).toContain('Use present to display artifacts.')
    expect(agyPrompt).toContain('Use skill to load DSH skills.')
    expect(agyPrompt).toContain('Use todo_write for task tracking.')
    expect(agyPrompt).toContain(ACP_ASK_ONLY_PROMPT)
    expect(agyPrompt).toContain('Playwright MCP server guidance.')
    for (const removed of [
      'Run commands with bash.',
      'Read files with read.',
      'Inspect background jobs.',
      'Search the web.',
      'Fetch URLs with web_fetch.',
      'Call exit_plan_mode when ready.',
      'Track goals with create_goal.',
      'Delegate via subagent.',
      'Max subagent depth.',
      'Coordinate via team_task_create.',
      'Schedule recurring tasks.',
      'Use document_convert and document_render.',
      'Operate the desktop via cua_run_code.',
      'Isolate work in git worktrees.',
    ]) {
      expect(agyPrompt).not.toContain(removed)
    }

    // Codex with schedule, office, CUA, and fork/worktree enabled keeps their matching sections
    const codexRich = new Set([
      ...agyDefault,
      'web_fetch',
      'schedule_create',
      'document_convert',
      'cua_run_code',
      'enter_worktree',
    ])
    const codexPrompt = hostSystemPrompt({ messages }, { allowedTools: codexRich })
    expect(codexPrompt).toContain('Fetch URLs with web_fetch.')
    expect(codexPrompt).toContain('Schedule recurring tasks.')
    expect(codexPrompt).toContain('Use document_convert and document_render.')
    expect(codexPrompt).toContain('Operate the desktop via cua_run_code.')
    expect(codexPrompt).toContain('Isolate work in git worktrees.')
    expect(codexPrompt).not.toContain('Run commands with bash.')
    expect(codexPrompt).not.toContain('Delegate via subagent.')

    expect(shouldKeepHostSystemSection('tool:cordis', new Set(['cordis_inspect']))).toBe(true)
    expect(shouldKeepHostSystemSection('tool:cordis', agyDefault)).toBe(false)
    expect(shouldKeepHostSystemSection('tool:forge', new Set(['forge_list_prs']))).toBe(true)
    expect(shouldKeepHostSystemSection('tool:forge', agyDefault)).toBe(false)
  })

  it('strips harness-dev-context leaks, prunes native CLI wrappers, and simplifies @path and present sections under ACP filter', () => {
    const messages = [
      section('harness:identity', 'You are an AI agent powered by DeepSeek Harness.'),
      section('harness:source', 'The DeepSeek Harness implementation checkout is at /Applications/app.asar.'),
      section('app:web-surface', 'When the user refers to "this page", "this GUI", or "this app" they mean this GUI.'),
      section('deployment:persona-prefix', 'You are a coding agent running inside DSH.'),
      section('deployment:persona-suffix', 'Always follow deployment suffix rules.'),
      section('behavior:progress-updates', 'Send brief progress updates every step.'),
      section(
        'context:file-reference',
        'Tokens prefixed with @ are paths. Anything else is a file: use the read tool when its contents are needed.',
      ),
      section(
        'ui:deliverable-file-references',
        'Use ![Description](</absolute/path/to/image.png>). Link every mention of an existing file with #L24.',
      ),
    ]

    // Unfiltered behavior stays 100% intact for non-ACP / direct callers.
    const unfiltered = hostSystemPrompt({ messages })
    expect(unfiltered).toContain('app.asar')
    expect(unfiltered).toContain('this page')
    expect(unfiltered).toContain('You are a coding agent')
    expect(unfiltered).toContain('use the read tool')
    expect(unfiltered).toContain('Link every mention of an existing file')

    // Native CLI filter (AGY/Codex/Claude/OpenCode) with `present`, `ask_user_question`, and `todo_write` allowed:
    const nativeMinimal = hostSystemPrompt(
      { messages },
      { allowedTools: new Set(['present', 'ask_user_question', 'todo_write']), minimalNativeCli: true },
    )
    expect(nativeMinimal).toBe(
      [
        'Tokens prefixed with @ (or @"..." when containing spaces) are workspace-relative or absolute paths explicitly referenced by the user in the DSH composer.',
        'The client for this conversation is DeepSeek Harness.',
        'Call present only to publish standalone deliverable files (such as images, documents, spreadsheets, or archives) as previewable cards in DSH, not to list edited source files.',
        ACP_ASK_AND_TODO_PROMPT,
      ].join('\n\n'),
    )
    for (const removed of [
      'app.asar',
      'this page',
      'You are a coding agent',
      'deployment suffix',
      'progress updates',
      'use the read tool',
      '#L24',
    ]) {
      expect(nativeMinimal).not.toContain(removed)
    }

    // Without `present`, `ui:deliverable-file-references` is removed completely; ask & todo tie-breaker stays.
    const withoutPresent = hostSystemPrompt(
      { messages },
      { allowedTools: new Set(['ask_user_question', 'todo_write']), minimalNativeCli: true },
    )
    expect(withoutPresent).not.toContain('Call present only')
    expect(withoutPresent).toContain(ACP_ASK_AND_TODO_PROMPT)
    expect(shouldKeepHostSystemSection('ui:deliverable-file-references', new Set(['todo_write']), true)).toBe(false)

    // Individual ask-only or todo-only subsets inject only the matching half:
    const todoOnly = hostSystemPrompt({ messages }, { allowedTools: new Set(['todo_write']), minimalNativeCli: true })
    expect(todoOnly).toContain(ACP_TODO_ONLY_PROMPT)
    expect(todoOnly).not.toContain('ask_user_question')

    // Non-minimal ACP backend (e.g. Devin) still drops harness:source / app:web-surface, but keeps persona/progress.
    const devinFiltered = hostSystemPrompt(
      { messages },
      { allowedTools: new Set(['present']), minimalNativeCli: false },
    )
    expect(devinFiltered).not.toContain('app.asar')
    expect(devinFiltered).not.toContain('this page')
    expect(devinFiltered).toContain('You are a coding agent')
    expect(devinFiltered).toContain('Send brief progress updates every step.')
    expect(devinFiltered).toContain('Call present only to publish standalone deliverable files')
    expect(devinFiltered).not.toContain('use the read tool')
    expect(devinFiltered).not.toContain('ask_user_question')
    expect(devinFiltered).not.toContain('todo_write')
  })
})

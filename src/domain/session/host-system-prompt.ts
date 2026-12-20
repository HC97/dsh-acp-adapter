import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

export interface HostSystemPromptFilter {
  /** Exact DSH tool names exposed to the ACP session for this step. */
  readonly allowedTools?: ReadonlySet<string>
  /** Omit persona and progress wrappers that duplicate native CLI system prompts. */
  readonly minimalNativeCli?: boolean
}

const ACP_FILE_REFERENCE_PROMPT =
  'Tokens prefixed with @ (or @"..." when containing spaces) are workspace-relative or absolute paths explicitly referenced by the user in the DSH composer.'

const ACP_DELIVERABLE_PRESENT_PROMPT =
  'Call present only to publish standalone deliverable files (such as images, documents, spreadsheets, or archives) as previewable cards in DSH, not to list edited source files.'

export const ACP_ASK_AND_TODO_PROMPT =
  'Use DSH ask_user_question (instead of native ask_question, request_user_input, or request_user_input_async) for structured user questions so multi-select and custom "Other" answers work in DSH, and use DSH todo_write (instead of native update_steps or update_plan) to display and update multi-step task checklists in DSH.'

export const ACP_ASK_ONLY_PROMPT =
  'Use DSH ask_user_question (instead of native ask_question, request_user_input, or request_user_input_async) for structured user questions so multi-select and custom "Other" answers work in DSH.'

export const ACP_TODO_ONLY_PROMPT =
  'Use DSH todo_write (instead of native update_steps or update_plan) to display and update multi-step task checklists in DSH.'

const NATIVE_CLI_OMITTED_SECTIONS: ReadonlySet<string> = new Set([
  'deployment:persona-prefix',
  'deployment:persona-suffix',
  'behavior:progress-updates',
])

const ALWAYS_OMITTED_ACP_SECTIONS: ReadonlySet<string> = new Set(['harness:source', 'app:web-surface'])

const hasAnyTool = (allowed: ReadonlySet<string>, names: readonly string[]): boolean =>
  names.some((name) => allowed.has(name))

const hasToolPrefix = (allowed: ReadonlySet<string>, prefix: string): boolean => {
  for (const name of allowed) if (name.startsWith(prefix)) return true
  return false
}

/**
 * Decide whether a DSH `source.sections` entry should remain in the ACP host system prompt
 * given the exact set of DSH tools bridged into this session.
 * Prevents hallucinated tool calls when DSH standard-preset tools are withheld from ACP routes.
 */
export function shouldKeepHostSystemSection(
  name: string,
  allowedTools: ReadonlySet<string>,
  minimalNativeCli = false,
): boolean {
  if (ALWAYS_OMITTED_ACP_SECTIONS.has(name)) return false
  if (minimalNativeCli && NATIVE_CLI_OMITTED_SECTIONS.has(name)) return false
  if (name === 'ui:deliverable-file-references') return allowedTools.has('present')

  if (
    name === 'harness:identity' ||
    name === 'deployment:persona-prefix' ||
    name === 'deployment:persona-suffix' ||
    name === 'behavior:progress-updates' ||
    name === 'context:file-reference' ||
    name === 'sidechat:policy' ||
    name.startsWith('mcp:')
  ) {
    return true
  }

  if (name === 'tools:ptc-only' || name === 'tools:sdk') return allowedTools.has('run_code')
  if (name === 'plan:policy' || name === 'plan:status') return allowedTools.has('exit_plan_mode')
  if (name === 'team:policy') return hasToolPrefix(allowedTools, 'team_task_') || allowedTools.has('send_message')
  if (name === 'computer-use:dsh-cua' || name === 'computer-use:cua-driver-native') {
    return allowedTools.has('cua_run_code')
  }
  if (name === 'browser-use:stagehand-native') return hasToolPrefix(allowedTools, 'stagehand_')
  if (name === 'timeline:planning') return hasToolPrefix(allowedTools, 'timeline_')
  if (name === 'mcp-resource-servers') {
    return hasAnyTool(allowedTools, ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
  }

  if (name.startsWith('tool:')) {
    const suffix = name.slice('tool:'.length)
    switch (suffix) {
      case 'jobs':
        return hasAnyTool(allowedTools, ['job_output', 'job_list', 'job_kill'])
      case 'goal':
        return hasAnyTool(allowedTools, ['create_goal', 'get_goal', 'update_goal'])
      case 'subagent':
        return hasAnyTool(allowedTools, ['subagent', 'subagent_fork', 'subagent_oar'])
      case 'schedule':
        return hasToolPrefix(allowedTools, 'schedule_')
      case 'document':
      case 'office':
        return hasToolPrefix(allowedTools, 'document_') || allowedTools.has('load_workspace_dependencies')
      case 'worktree':
        return hasAnyTool(allowedTools, ['enter_worktree', 'exit_worktree'])
      case 'forge':
        return hasToolPrefix(allowedTools, 'forge_')
      case 'cordis':
        return allowedTools.has('cordis_inspect')
      case 'todo':
        return allowedTools.has('todo_write')
      case 'pty':
        return hasToolPrefix(allowedTools, 'terminal_')
      case 'pty-panel':
        return hasToolPrefix(allowedTools, 'user_terminal_')
      case 'session-query':
        return hasAnyTool(allowedTools, [
          'session_search',
          'session_event_search',
          'session_trace',
          'session_event_trace',
          'session_event_read',
        ])
      case 'im':
        return hasToolPrefix(allowedTools, 'im_')
      case 'web':
        return hasAnyTool(allowedTools, ['web_fetch', 'web_search'])
      case 'fs':
        return hasAnyTool(allowedTools, ['read', 'write', 'edit', 'apply_patch', 'read_image'])
      default: {
        // Covers both `tool:<toolName>` and sub-sections like `tool:subagent:depth`.
        const colon = suffix.indexOf(':')
        const toolName = colon === -1 ? suffix : suffix.slice(0, colon)
        return allowedTools.has(toolName)
      }
    }
  }

  // Keep unrecognized host/connector/custom sections (e.g. linear, notion, tencent-docs, user plugins).
  return true
}

function systemSources(messages: readonly RequestMessage[]) {
  let legacy = ''
  const sections = new Map<string, { order: number; text: string }>()
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'system') continue
    const source = message.source
    if (!source.sections) {
      // Old sessions carried a whole prompt on their leading node. Compaction can
      // leave empty replacement nodes later on the surface.
      if (index === 0)
        legacy = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
      continue
    }
    if (source.reset || source.complete) {
      legacy = ''
      sections.clear()
    }
    for (const section of source.sections) {
      if (section.state === 'retired') sections.delete(section.name)
      else {
        const block = message.content[section.contentIndex]
        if (block?.type === 'text') sections.set(section.name, { order: section.order, text: block.text })
      }
    }
  }
  return { legacy, sections }
}

/** The public PTC root exposes only run_code. Its scoped SDK declares the exact bindings
 * the Host showed this step. Read its top-level argument names only for skill guidance. */
export function hasPtcSkillDeclaration(messages: readonly RequestMessage[]): boolean {
  const sdk = systemSources(messages).sections.get('tools:sdk')?.text
  const args = sdk?.match(/^interface ToolArgsMap \{\n([\s\S]*?)^\}/m)?.[1]
  return args !== undefined && /^  skill: /m.test(args)
}

/** Render the Host's projected system sources once for the external Agent's current context. */
export function hostSystemPrompt(
  options: Pick<GenerateOptions, 'system' | 'messages'>,
  filter?: HostSystemPromptFilter,
): string {
  if (options.system !== undefined) return options.system
  const { legacy, sections } = systemSources(options.messages)
  const allowedTools = filter?.allowedTools
  const minimalNativeCli = filter?.minimalNativeCli === true
  const ordered = [...sections]
    .filter(([name]) => {
      if (filter === undefined) return true
      if (allowedTools !== undefined) return shouldKeepHostSystemSection(name, allowedTools, minimalNativeCli)
      if (ALWAYS_OMITTED_ACP_SECTIONS.has(name)) return false
      if (minimalNativeCli && NATIVE_CLI_OMITTED_SECTIONS.has(name)) return false
      return true
    })
    .sort(([a, left], [b, right]) => left.order - right.order || (a < b ? -1 : a > b ? 1 : 0))
  const activeSectionNames = new Set(ordered.map(([name]) => name))
  const instructions = ordered.map(([name, section]) => {
    // ACP already has its own Agent identity. Attribute only the stock Host opener to its client.
    if (name === 'harness:identity' && section.text === 'You are an AI agent powered by DeepSeek Harness.')
      return 'The client for this conversation is DeepSeek Harness.'
    if (filter !== undefined) {
      if (name === 'context:file-reference') return ACP_FILE_REFERENCE_PROMPT
      if (name === 'ui:deliverable-file-references') return ACP_DELIVERABLE_PRESENT_PROMPT
    }
    return section.text
  })
  if (filter !== undefined && allowedTools !== undefined && (legacy !== '' || sections.size > 0)) {
    // @deepseek-ai/dsh-tool-ask-user and @deepseek-ai/dsh-tool-todo register no systemPrompt.section;
    // inject one concise tie-breaker so AGY and Codex route questions and checklists to DSH UI controls.
    const ask = allowedTools.has('ask_user_question') && !activeSectionNames.has('tool:ask_user_question')
    const todo =
      allowedTools.has('todo_write') &&
      !activeSectionNames.has('tool:todo_write') &&
      !activeSectionNames.has('tool:todo')
    if (ask && todo) instructions.push(ACP_ASK_AND_TODO_PROMPT)
    else if (ask) instructions.push(ACP_ASK_ONLY_PROMPT)
    else if (todo) instructions.push(ACP_TODO_ONLY_PROMPT)
  }
  return [legacy, ...instructions].filter((text) => text !== '').join('\n\n')
}

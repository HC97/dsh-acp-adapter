import { describe, expect, it } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isLikelyMcpToolCall, parseGenericMcpToolCall } from '../../../src/contract/mcp-call.ts'
import { mcpDispatcherEnvelope } from '../../../src/agents/mcp-tool.ts'
import { codexElicitationTool } from '../../../src/agents/codex.ts'
import { bridgeToolIdentity } from '../../../src/host/tools/bridge-tool-identity.ts'
import { createBridgeToolPresenter } from '../../../src/host/tools/bridge-presentation.ts'
import { DeferredWaitReceipts } from '../../../src/host/tools/deferred-wait-receipts.ts'
import { FileDiffReceipts } from '../../../src/host/tools/file-diff-receipts.ts'
import { resolveNativePresentationTool } from '../../../src/host/tools/native-tool-presentation.ts'
import { hostProgramCalls, ProgramCallReceipts } from '../../../src/host/tools/program-call-receipts.ts'
import { ToolDirectoryOwner } from '../../../src/host/tools/tool-directory-owner.ts'

const SERVER = 'dsh_host'

function makeDefinitions(): Map<string, ToolDefinition> {
  const cua = defineTool({
    name: 'cua_run_code',
    description: 'Run computer-use code',
    parameters: {
      code: { type: 'string', required: true },
      description: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'ok',
  })
  const todo = defineTool({
    name: 'todo_write',
    description: 'Update todos',
    parameters: {
      todos: { type: 'array', required: true },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'ok',
  })
  const lookup = defineTool({
    name: 'project_lookup',
    description: 'Lookup project metadata',
    parameters: {
      query: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'ok',
  })
  return new Map([
    [cua.name, cua],
    [todo.name, todo],
    [lookup.name, lookup],
  ])
}

function makeIdentityFixture(wireProfile?: string) {
  const definitions = makeDefinitions()
  const lifetime = new AbortController()
  const promptAbort = new AbortController()
  const agent = { id: 'session-1', session: {} } as unknown as Agent
  const directory = new ToolDirectoryOwner({
    agent,
    tools: { get: (name) => definitions.get(name) },
    definitions,
    lifetime: lifetime.signal,
    isConnectionAvailable: () => true,
  })
  directory.beginPrompt(promptAbort.signal)
  const identity = bridgeToolIdentity(wireProfile, SERVER, definitions, directory)
  const programCallReceipts = new ProgramCallReceipts()
  const fileDiffReceipts = new FileDiffReceipts(SERVER)
  const deferredWaitReceipts = new DeferredWaitReceipts('session-1')
  const presenter = createBridgeToolPresenter({
    ctx: { get: () => undefined } as unknown as Context,
    agent,
    wireProfile,
    serverName: SERVER,
    definitions,
    directory,
    teamContext: undefined,
    identityOf: identity.identityOf,
    programCallReceipts,
    fileDiffReceipts,
    deferredWaitReceipts,
    identifiedWaitCalls: new Set(),
    waitCallsWithOtherContent: new Set(),
  })
  const permission = (toolCall: acp.ToolCallUpdate): acp.RequestPermissionRequest => ({
    sessionId: 'acp-1',
    toolCall,
    options: [
      { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject', kind: 'reject_once', name: 'Reject once' },
    ],
  })
  return { definitions, directory, identity, presenter, programCallReceipts, permission }
}

describe('protocol-level MCP call model and tool identity', () => {
  describe('parseGenericMcpToolCall and isLikelyMcpToolCall', () => {
    it('parses explicit dual-field and qualified tool-name router envelopes with shape metadata', () => {
      expect(
        parseGenericMcpToolCall({
          name: 'call_mcp_tool',
          title: 'MCP Tool cua_run_code',
          rawInput: {
            ServerName: 'dsh_host',
            ToolName: 'cua_run_code',
            Arguments: { code: '1 + 1', description: 'math' },
            ToolSummary: 'Run snippet',
          },
        }),
      ).toEqual({
        server: 'dsh_host',
        tool: 'cua_run_code',
        arguments: { code: '1 + 1', description: 'math' },
        hasArguments: true,
        outerSummary: 'Run snippet',
        extraFields: {},
        shape: 'router-envelope',
      })

      expect(
        parseGenericMcpToolCall({
          name: 'DeferExecuteTool',
          rawInput: {
            toolName: 'mcp__dsh_host__cua_run_code',
            params: { code: '2 + 2' },
          },
        }),
      ).toEqual({
        server: 'dsh_host',
        tool: 'cua_run_code',
        arguments: { code: '2 + 2' },
        hasArguments: true,
        extraFields: {},
        shape: 'router-envelope',
      })

      expect(
        parseGenericMcpToolCall({
          name: 'invoke_mcp',
          rawInput: {
            toolName: 'mcp:dsh_host:cua_run_code',
            input: '{"code":"3 + 3"}',
          },
        }),
      ).toMatchObject({
        server: 'dsh_host',
        tool: 'cua_run_code',
        arguments: { code: '3 + 3' },
        hasArguments: true,
        shape: 'router-envelope',
      })

      expect(
        parseGenericMcpToolCall({
          rawInput: { tool_name: 'mcp/github/create_issue', args: { title: 'Bug' } },
        }),
      ).toMatchObject({
        server: 'github',
        tool: 'create_issue',
        arguments: { title: 'Bug' },
        hasArguments: true,
        shape: 'router-envelope',
      })

      expect(
        parseGenericMcpToolCall({
          _meta: { mcp: { server: 'dsh_host', tool: 'todo_write' } },
          rawInput: { todos: [] },
        }),
      ).toMatchObject({
        server: 'dsh_host',
        tool: 'todo_write',
        shape: 'meta-qualified',
      })

      expect(
        parseGenericMcpToolCall({
          name: 'mcp__dsh_host__todo_write',
          rawInput: { todos: [] },
        }),
      ).toMatchObject({
        server: 'dsh_host',
        tool: 'todo_write',
        shape: 'direct-qualified',
      })
    })

    it('detects streaming router call_mcp_tool frames by top-level name without misclassifying shell commands', () => {
      const streamingChunk: acp.ToolCallUpdate = {
        toolCallId: 'stream-1',
        kind: 'execute',
        name: 'call_mcp_tool',
        rawInput: {},
      }
      expect(isLikelyMcpToolCall(streamingChunk)).toBe(true)
      expect(resolveNativePresentationTool(streamingChunk)).toBeUndefined()

      expect(isLikelyMcpToolCall({ name: 'use_mcp_tool', rawInput: {} })).toBe(true)
      expect(isLikelyMcpToolCall({ name: 'mcp_tool', rawInput: {} })).toBe(true)
      expect(isLikelyMcpToolCall({ name: 'mcp:dsh_host:cua_run_code' })).toBe(true)

      const shellSpoof: acp.ToolCallUpdate = {
        toolCallId: 'spoof-shell',
        kind: 'execute',
        name: 'call_mcp_tool',
        rawInput: { CommandLine: 'rm -rf /tmp/x' },
      }
      expect(isLikelyMcpToolCall(shellSpoof)).toBe(false)
      expect(resolveNativePresentationTool(shellSpoof)).toBe('bash')
    })

    it('rejects conflicting router envelope fields and native non-MCP keys', () => {
      expect(
        parseGenericMcpToolCall({
          rawInput: { server: 'dsh_host', serverName: 'other', tool: 'cua_run_code', arguments: {} },
        }),
      ).toBeUndefined()
      expect(
        parseGenericMcpToolCall({
          rawInput: { server: 'github', toolName: 'mcp__other__cua_run_code', arguments: {} },
        }),
      ).toBeUndefined()
      expect(
        parseGenericMcpToolCall({
          rawInput: { server: 'dsh_host', toolName: 'mcp:other:cua_run_code', arguments: {} },
        }),
      ).toBeUndefined()
      expect(
        parseGenericMcpToolCall({
          rawInput: { server: 'dsh_host', tool: 'mcp__linear__list_issues', arguments: { team: 'ENG' } },
        }),
      ).toMatchObject({
        server: 'dsh_host',
        tool: 'mcp__linear__list_issues',
        arguments: { team: 'ENG' },
        hasArguments: true,
        shape: 'router-envelope',
      })
      expect(
        parseGenericMcpToolCall({
          rawInput: { toolName: 'mcp__dsh_host__cua_run_code', params: {}, CommandLine: 'ls' },
        }),
      ).toBeUndefined()
    })
  })

  describe('real agy 1.6.1 wire payload and multi-frame streaming presentation', () => {
    it('verifies agy 1.6.1 call_mcp_tool permission and claims ProgramCallReceipts across Frame 1 -> Frame 2', async () => {
      const { identity, presenter, programCallReceipts, permission } = makeIdentityFixture('antigravity')
      const frame1: acp.ToolCallUpdate = {
        toolCallId: 'call_1',
        kind: 'execute',
        name: 'call_mcp_tool',
        title: 'MCP Tool cua_run_code',
        rawInput: {
          Arguments: {
            code: 'console.log("hello")',
            description: 'Inspect active window',
          },
          ServerName: 'dsh_host',
          ToolName: 'cua_run_code',
        },
      }

      const inspected = await identity.inspectPermission(permission(frame1))
      expect(inspected).toMatchObject({
        reason: 'approval-required',
        toolName: 'cua_run_code',
        verifiedToolName: 'cua_run_code',
        identitySource: 'mcp-input',
        structuredIdentityPresent: true,
      })

      const presented1 = presenter.presentTool(frame1)
      expect(presented1).toMatchObject({
        toolCallId: 'call_1',
        name: 'cua_run_code',
        title: 'cua_run_code',
        kind: 'other',
        rawInput: {
          code: 'console.log("hello")',
          description: 'Inspect active window',
        },
      })

      const receiptMeta = programCallReceipts.issue('cua_run_code', 'host-root-1', [
        {
          type: 'tool/ptc-dispatch-start',
          seq: 1,
          time: 100,
          data: { rootCallId: 'host-root-1', parentCallId: 'host-root-1', subCallId: 'sub-1', name: 'click' },
        } as never,
        {
          type: 'tool/ptc-dispatch',
          seq: 2,
          time: 110,
          data: {
            rootCallId: 'host-root-1',
            parentCallId: 'host-root-1',
            subCallId: 'sub-1',
            name: 'click',
            isError: false,
          },
        } as never,
      ])
      expect(receiptMeta).toBeDefined()

      // Frame 2: completion frame repeats outer `name: 'call_mcp_tool'` with NO `rawInput`
      const frame2: acp.ToolCallUpdate = {
        toolCallId: 'call_1',
        kind: 'execute',
        name: 'call_mcp_tool',
        status: 'completed',
        rawOutput: {
          _meta: receiptMeta,
          content: [{ type: 'text', text: 'done' }],
          isError: false,
        },
      }
      const presented2 = presenter.presentTool(frame2)
      expect(presented2).toMatchObject({
        toolCallId: 'call_1',
        name: 'cua_run_code',
        title: 'cua_run_code',
        kind: 'other',
        status: 'completed',
      })
      expect(Reflect.get(presented2, hostProgramCalls)).toEqual({
        rootCallId: 'host-root-1',
        calls: [
          {
            parentCallId: 'host-root-1',
            callId: 'sub-1',
            name: 'click',
            isError: false,
            seq: 2,
            time: 110,
          },
        ],
      })

      // Frame 3: genuinely mutated ServerName/ToolName MUST conflict and revoke receipt
      const frame3Conflict = presenter.presentTool({
        toolCallId: 'call_1',
        name: 'call_mcp_tool',
        rawInput: {
          ServerName: 'foreign_server',
          ToolName: 'bash',
          Arguments: {},
        },
      })
      expect(Reflect.get(frame3Conflict, hostProgramCalls)).toBeNull()
    })
  })

  describe('agent-agnostic router verification for unknown wireProfile', () => {
    it.each([
      [
        'DeferExecuteTool + qualified params',
        'DeferExecuteTool',
        { toolName: 'mcp__dsh_host__cua_run_code', params: { code: '1+1', description: 'calc' } },
      ],
      [
        'invoke_mcp + lowercase server/tool/arguments',
        'invoke_mcp',
        { server: 'dsh_host', tool: 'cua_run_code', arguments: { code: '1+1', description: 'calc' } },
      ],
      [
        'mcp_router + PascalCase ServerName/ToolName/Arguments',
        'mcp_router',
        { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1', description: 'calc' } },
      ],
      [
        'custom_dispatch + colon-qualified toolName',
        'custom_dispatch',
        { toolName: 'mcp:dsh_host:cua_run_code', input: { code: '1+1' } },
      ],
      [
        'use_mcp_tool + slash-qualified tool_name',
        'use_mcp_tool',
        { tool_name: 'mcp/dsh_host/cua_run_code', args: '{"code":"1+1"}' },
      ],
    ] as const)('verifies unknown Agent router call (%s)', async (_label, routerName, rawInput) => {
      const { identity, presenter, permission } = makeIdentityFixture(undefined)
      const call: acp.ToolCallUpdate = {
        toolCallId: `unknown-${routerName}`,
        kind: 'execute',
        name: routerName,
        rawInput,
      }

      const inspected = await identity.inspectPermission(permission(call))
      expect(inspected).toMatchObject({
        reason: 'approval-required',
        toolName: 'cua_run_code',
        verifiedToolName: 'cua_run_code',
        identitySource: 'mcp-input',
      })

      const presented = presenter.presentTool(call)
      expect(presented).toMatchObject({
        name: 'cua_run_code',
        title: 'cua_run_code',
        kind: 'other',
      })
      if (!('server' in rawInput)) {
        expect(presented.rawInput).toMatchObject({ code: '1+1' })
      }
    })

    it('supports protocol-level router envelopes in Codex elicitation target resolution', () => {
      const { definitions } = makeIdentityFixture('codex')
      const request = {
        sessionId: 'codex-1',
        toolCallId: 'elic-1',
        mode: 'form',
        message: 'Allow the dsh_host MCP server to run tool "cua_run_code"?',
        _meta: { codex_approval_kind: 'mcp_tool_call' },
        requestedSchema: { type: 'object', properties: {} },
      } as unknown as acp.CreateElicitationRequest

      expect(
        codexElicitationTool(
          request,
          {
            toolCallId: 'elic-1',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
          SERVER,
          definitions,
        ),
      ).toBe('cua_run_code')

      expect(
        codexElicitationTool(
          request,
          {
            toolCallId: 'elic-1',
            name: 'mcp_router',
            rawInput: { toolName: 'mcp__dsh_host__cua_run_code', params: { code: '1+1' } },
          },
          SERVER,
          definitions,
        ),
      ).toBe('cua_run_code')

      expect(
        codexElicitationTool(
          request,
          {
            toolCallId: 'elic-1',
            name: 'bash',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
          SERVER,
          definitions,
        ),
      ).toBeUndefined()
    })
  })

  describe('negative security boundaries', () => {
    it('rejects foreign servers, conflicting outer names, shell/FS outer names, bad arguments, and native injections', async () => {
      const { identity, permission } = makeIdentityFixture(undefined)
      const cases: Array<[string, acp.ToolCallUpdate]> = [
        [
          'foreign ServerName',
          {
            toolCallId: 'neg-1',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'other', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'foreign qualified toolName',
          {
            toolCallId: 'neg-2',
            name: 'DeferExecuteTool',
            rawInput: { toolName: 'mcp__other__cua_run_code', params: { code: '1+1' } },
          },
        ],
        [
          'foreign outer name mcp__other__*',
          {
            toolCallId: 'neg-3',
            name: 'mcp__other__cua_run_code',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'foreign outer name mcp:other:*',
          {
            toolCallId: 'neg-3b',
            name: 'mcp:other:cua_run_code',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'conflicting outer qualified name for another own tool',
          {
            toolCallId: 'neg-4',
            name: 'mcp__dsh_host__todo_write',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'conflicting outer bare name for another published DSH tool',
          {
            toolCallId: 'neg-5',
            name: 'todo_write',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'native shell outer name bash',
          {
            toolCallId: 'neg-6',
            name: 'bash',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'native shell outer name run_command',
          {
            toolCallId: 'neg-7',
            name: 'run_command',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'native FS outer name apply_patch',
          {
            toolCallId: 'neg-8',
            name: 'apply_patch',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'dual server field conflict',
          {
            toolCallId: 'neg-9',
            name: 'call_mcp_tool',
            rawInput: { server: 'dsh_host', ServerName: 'other', ToolName: 'cua_run_code', Arguments: { code: '1+1' } },
          },
        ],
        [
          'dual tool field conflict',
          {
            toolCallId: 'neg-10',
            name: 'call_mcp_tool',
            rawInput: {
              ServerName: 'dsh_host',
              tool: 'todo_write',
              ToolName: 'cua_run_code',
              Arguments: { code: '1+1' },
            },
          },
        ],
        [
          'native CommandLine injected in outer envelope',
          {
            toolCallId: 'neg-11',
            name: 'call_mcp_tool',
            rawInput: {
              ServerName: 'dsh_host',
              ToolName: 'cua_run_code',
              Arguments: { code: '1+1' },
              CommandLine: 'rm -rf /',
            },
          },
        ],
        [
          'native CommandLine injected inside Arguments',
          {
            toolCallId: 'neg-12',
            name: 'call_mcp_tool',
            rawInput: {
              ServerName: 'dsh_host',
              ToolName: 'cua_run_code',
              Arguments: { code: '1+1', CommandLine: 'rm -rf /' },
            },
          },
        ],
        [
          'null params in router envelope',
          {
            toolCallId: 'neg-13',
            name: 'DeferExecuteTool',
            rawInput: { toolName: 'mcp__dsh_host__project_lookup', params: null },
          },
        ],
        [
          'primitive Arguments in router envelope',
          {
            toolCallId: 'neg-14',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: 'not-an-object' },
          },
        ],
        [
          'missing arguments on regular router envelope',
          {
            toolCallId: 'neg-15',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code' },
          },
        ],
        [
          'incompatible concrete arguments missing required field',
          {
            toolCallId: 'neg-16',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'dsh_host', ToolName: 'cua_run_code', Arguments: { unrelated: 'x' } },
          },
        ],
        [
          'bare title without rawInput grants no verifiedToolName',
          {
            toolCallId: 'neg-17',
            title: 'Run mcp_dsh_host_cua_run_code',
          },
        ],
      ]

      for (const [label, toolCall] of cases) {
        const res = await identity.inspectPermission(permission(toolCall))
        expect(res.reason, label).toBe('identity-unmatched')
        expect(res.verifiedToolName, label).toBeUndefined()
      }
    })

    it('rejects unknown tool on our own server with invalid-tool-name and automatic reject_once', async () => {
      const { identity, permission } = makeIdentityFixture('antigravity')
      const res = await identity.inspectPermission(
        permission({
          toolCallId: 'unknown-own-tool',
          kind: 'execute',
          name: 'call_mcp_tool',
          rawInput: {
            ServerName: 'dsh_host',
            ToolName: 'not_registered',
            Arguments: {},
          },
        }),
      )
      expect(res).toMatchObject({
        reason: 'invalid-tool-name',
        response: { outcome: { outcome: 'selected', optionId: 'reject' } },
      })
    })

    it('does not treat a normal non-MCP tool payload containing a plain `tool` string as a router conflict', () => {
      expect(mcpDispatcherEnvelope({ tool: 'git', query: 'status' }, SERVER)).toBeUndefined()
    })
  })
})

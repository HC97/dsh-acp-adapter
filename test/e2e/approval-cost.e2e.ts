/** Cost comparison on the installed adapter, real Loader, Chromium and MCP. Only the ACP peer is scripted. */
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import type {} from '../../src/host/composition/external-permission-policy.ts'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { LiveDiagnosticEvent } from '../../src/contract/live-diagnostic-trace.ts'
import type {} from '../../src/host/composition/live-diagnostics.ts'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { OPTIONAL_TOOL_PLAN, type OptionalToolRecord } from '../mock-agent/optional-tools-turn.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { required } from './required.ts'
import { launchAdapterWorld, installedAdapterDirectory, root } from './scaffold.ts'

it.each([false, true])(
  'measures full tool directories and original approvals across reconnect, Teams=%s',
  async (teams) => {
    const host = await launchAdapterWorld({ teams })
    let browser: TestBrowser | undefined
    let childActivation: SubagentActivation | undefined
    let stopTrace: (() => Promise<void>) | undefined
    try {
      const recordsPath = join(host.workspaceCwd, 'peer.jsonl')
      const wirePath = join(host.workspaceCwd, 'peer.log')
      const markerPath = join(host.workspaceCwd, 'receipt.txt')
      const marker = randomBytes(12).toString('hex')
      writeFileSync(markerPath, marker)
      await host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          baseline: {
            name: 'Controlled ACP',
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            env: {
              HOME: host.workspaceCwd,
              MOCK_PROFILE: 'generic',
              MOCK_SCENARIO: 'regression',
              MOCK_MCP_HTTP: '1',
              MOCK_UNIQUE_SESSION_IDS: '1',
              MOCK_OPTIONAL_TOOL_RESULTS: recordsPath,
              MOCK_LOG: wirePath,
            },
          },
        },
      })
      const selection = { provider: 'acp-baseline', model: 'mock-model-a' }
      await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === selection.provider)).toBe(true))
      await host.ctx.agentDefaultModel.saveSelection(selection)
      const events: LiveDiagnosticEvent[] = []
      const key = randomBytes(32)
      const id = (kind: string, value: unknown) =>
        'h:' +
        createHmac('sha256', key)
          .update(kind + '\0' + JSON.stringify(value))
          .digest('hex')
          .slice(0, 24)
      const trace = required(host.ctx.get('acpLiveDiagnostics'))
      stopTrace = trace.install(
        Object.assign(
          (event: LiveDiagnosticEvent) => {
            events.push(event)
          },
          {
            id,
            fingerprint: (kind: string, value: unknown) => ({
              hmac: id(kind, value),
              bytes: Buffer.byteLength(JSON.stringify(value)),
              complete: true,
            }),
          },
        ),
      )
      const records = (label: string) =>
        (existsSync(recordsPath) ? readFileSync(recordsPath, 'utf8').trim().split('\n').filter(Boolean) : [])
          .map((line) => JSON.parse(line) as OptionalToolRecord)
          .filter((row) => row.label === label)
      const requireAdapter = createRequire(join(installedAdapterDirectory, 'package.json'))
      const entry = requireAdapter.resolve('@zaimokuza/dsh-acp-adapter/permission-policy')
      const { default: Policy } = await host.ctx.loader.import(pathToFileURL(entry).href)
      await host.ctx.plugin(Policy)
      const receipt = 'mcp__isolated__approval_receipt'
      host.ctx.tools.register({
        name: receipt,
        description: 'Read the isolated receipt.',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
        execute: async () => readFileSync(markerPath, 'utf8'),
      })
      host.ctx.on('dsh-acp/permission-policy', async (request, next) => {
        if (request.dshTool?.name === receipt) return 'allow-once'
        return next()
      })
      const executed: string[] = []
      host.ctx.on('tools/post-execute', async (exec, result, next) => {
        if (exec.name === receipt && exec.agent && !result.isError) executed.push(exec.agent.id)
        return next()
      })
      browser = await launchBrowser({ headless: true })
      const page = await newEnglishPage(browser)
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const output: object[] = []
      const previous = new Map<string, { pid: number; session: string; lease: string }>()
      let parent: Agent | undefined
      for (const phase of ['new', 'reconnect'] as const) {
        for (const child of [false, true]) {
          const role = child ? (teams ? 'team-member' : 'subagent') : teams ? 'team-lead' : 'standalone'
          const label = role + '-' + phase
          const prompt =
            OPTIONAL_TOOL_PLAN +
            JSON.stringify({
              label,
              scopeOptions: true,
              calls: [{ name: receipt, arguments: {} }],
            })
          const start = events.length
          const executionsBefore = executed.length
          if (child) {
            const owner = required(parent)
            if (phase === 'new') {
              childActivation = await host.ctx.subagents.startActivation({
                provider: 'spawn',
                name: 'reader',
                label: 'Reader',
                delivery: 'caller',
                parent: owner,
                prompt: [{ type: 'text', text: prompt }],
                agentOptions: selection,
                signal: new AbortController().signal,
              })
            } else {
              await host.ctx.subagents.sendMessage(
                owner,
                required(childActivation).childId,
                [{ type: 'text', text: prompt }],
                { signal: new AbortController().signal },
              )
            }
          } else {
            if (phase === 'reconnect')
              await (host.ctx.get('dshAcp') as AcpRemoteService).retryOriginal(required(parent).id)
            await writeComposerDraft(page, page.locator('[data-composer-input]').first(), prompt)
            await page.getByRole('button', { name: 'Send message', exact: true }).click()
          }
          const callId = 'optional-' + label + '-0'
          await vi.waitFor(
            () =>
              expect(acpPermissionAudit(host, 'asked').some((row) => row.data.toolCall.toolCallId === callId)).toBe(
                true,
              ),
            { timeout: 12000 },
          )
          expect(await page.locator('section[data-question-key]:visible').count()).toBe(0)
          const asks = acpPermissionAudit(host, 'asked').filter((row) => row.data.toolCall.toolCallId === callId)
          expect(asks).toHaveLength(1)
          const ask = required(asks[0])
          const actor = required(host.ctx.agents.list().find((agent) => agent.id === ask.sessionId))
          if (!parent) parent = actor
          expect(host.ctx.subagents.rootOf(actor)).toBe(parent)
          expect(host.ctx.agentTeams.isEnabled(actor)).toBe(teams)
          expect(child ? actor.id === childActivation?.childId : actor === parent).toBe(true)
          await vi.waitFor(() => expect(records(label).filter((r) => r.kind === 'complete')).toHaveLength(1), {
            timeout: 25_000,
          })
          if (child && phase === 'new') expect((await required(childActivation).result).stopReason).toBe('completed')
          await actor.whenIdle()
          const rows = records(label)
          const directory = required(rows.find((r) => r.kind === 'directory'))
          const calls = rows.filter((r) => r.kind === 'call')
          expect(calls).toHaveLength(1)
          expect(JSON.stringify(calls[0]?.result)).toContain(marker)
          expect(executed.slice(executionsBefore)).toEqual([actor.id])
          const related = events.slice(start).filter((event) => event.sessionId === id('dsh-session', actor.id))
          const lists = related.filter((event) => event.type === 'mcp/tools/list')
          expect(lists).toHaveLength(1)
          const list = required(lists[0])
          expect(list.toolCount).toBe(required(directory.names).length)
          expect(list.catalogBytes).toBe(directory.catalogBytes)
          const hostCalls = related.filter((event) => event.type === 'host-execute/start')
          expect(hostCalls).toHaveLength(1)
          expect(hostCalls[0]).toMatchObject({ leaseId: list.leaseId })
          const decided = acpPermissionAudit(host, 'decided').filter(
            (r) => r.sessionId === actor.id && r.data.requestId === ask.data.requestId,
          )
          expect(decided).toHaveLength(1)
          expect(decided[0]?.data).toMatchObject({
            outcome: 'selected',
            optionId: 'allow',
            agentSessionId: directory.acpSessionId,
            toolCallId: callId,
            decisionVia: 'external-policy',
          })
          const identity = { pid: required(directory.processId), session: directory.acpSessionId, lease: list.leaseId }
          if (phase === 'new') previous.set(role, identity)
          else {
            const first = required(previous.get(role))
            expect(identity.pid).not.toBe(first.pid)
            expect(identity.session).toBe(first.session)
            expect(identity.lease).not.toBe(first.lease)
            expect(readFileSync(wirePath, 'utf8')).toContain('session/load ' + identity.session)
          }
          output.push({
            role,
            phase,
            tools: list.toolCount,
            catalogBytes: list.catalogBytes,
            listings: lists.length,
            mcpCalls: calls.length,
            hostExecutions: hostCalls.length,
            nativeRequests: asks.length,
            decisionVia: 'external-policy',
            uiAnswers: 0,
            peer: 'controlled ACP',
            model: selection.model,
          })
        }
      }
      expect(trace.failureCount()).toBe(0)
      const folder = process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local', 'approval-cost')
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, teams ? 'teams.json' : 'standalone.json'), JSON.stringify(output, null, 2) + '\n')
      // Withdraw a verified registration or cancel the child while its policy decision is pending.
      const label = teams ? 'cancelled' : 'registration-replaced'
      const tool = 'mcp__isolated__approval_cost_probe'
      let bodies = 0
      const register = () =>
        host.ctx.tools.register({
          name: tool,
          description: 'Return an isolated fixture receipt.',
          parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
          execute: async () => {
            bodies++
            return 'received'
          },
        })
      let dispose = register()
      const release = Promise.withResolvers<void>()
      const received = Promise.withResolvers<AbortSignal | undefined>()
      const stopPolicy = host.ctx.on('dsh-acp/permission-policy', async (request, next) => {
        if (request.dshTool?.name !== tool) return next()
        received.resolve(request.signal)
        await release.promise
        return 'allow-once'
      })
      let negative: SubagentActivation | undefined
      try {
        const start = events.length
        const prompt = OPTIONAL_TOOL_PLAN + JSON.stringify({ label, scopeOptions: true, calls: [{ name: tool }] })
        negative = await host.ctx.subagents.startActivation({
          provider: 'spawn',
          name: 'withdrawal',
          label: 'Withdrawal check',
          delivery: 'caller',
          parent: required(parent),
          prompt: [{ type: 'text', text: prompt }],
          agentOptions: selection,
          signal: new AbortController().signal,
        })
        const child = required(host.ctx.agents.get(negative.childId))
        const signal = required(await received.promise)
        if (teams) child.cancel({ kind: 'user' })
        else {
          await dispose()
          dispose = register()
        }
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
        release.resolve()
        await negative.result
        const original = acpPermissionAudit(host, 'asked').filter(
          (row) => row.sessionId === child.id && row.data.toolCall.toolCallId === 'optional-' + label + '-0',
        )
        expect(original).toHaveLength(1)
        const decided = acpPermissionAudit(host, 'decided').filter(
          (row) => row.sessionId === child.id && row.data.requestId === original[0]?.data.requestId,
        )
        expect(decided).toHaveLength(1)
        expect(decided[0]?.data.outcome).toBe('cancelled')
        const related = events.slice(start).filter((ev) => ev.sessionId === id('dsh-session', child.id))
        const executions = related.filter((ev) => ev.type === 'host-execute/start')
        const attempts = records(label).filter((row) => row.kind === 'call')
        expect(executions).toHaveLength(0)
        expect(attempts).toHaveLength(0)
        expect(bodies).toBe(0)
        expect(trace.failureCount()).toBe(0)
        writeFileSync(
          join(folder, label + '.json'),
          JSON.stringify(
            {
              scenario: label,
              nativeRequests: original.length,
              uiAnswers: 0,
              decisionVia: 'external-policy',
              owner: teams ? 'team-member' : 'subagent',
              decision: decided[0]?.data.outcome,
              mcpCalls: attempts.length,
              hostExecutions: executions.length,
              toolBodies: bodies,
            },
            null,
            2,
          ) + '\n',
        )
      } finally {
        release.resolve()
        await stopPolicy()
        await negative?.dispose()
        await dispose()
      }
    } finally {
      try {
        await childActivation?.dispose()
      } finally {
        await stopTrace?.()
        await browser?.close()
        await host.close()
      }
    }
  },
  150_000,
)

import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { required } from './required.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { launchAdapterWorld, root } from './scaffold.ts'

it('keeps working ACP routes after a refused profile update and supports repair and removal', async () => {
  const host = await launchAdapterWorld()
  try {
    const config = {
      name: 'Original fixture',
      command: process.execPath,
      args: [join(root, 'test/mock-agent/mock-agent.ts')],
      env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'generic' },
    }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { generic: config } })
    const provider = () => host.ctx.llm.listProviders().find((item) => item.id === 'acp-generic')
    await vi.waitFor(() => expect(provider()?.name).toBe(`${config.name} · ACP`))
    // ConfigEditor and Loader use Standard Schema validation, not the callable
    // schema entry point. Invalid updates must leave the accepted profile live.
    await expect(
      host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          first: { ...config, runtime: 'codex' },
          duplicate: { ...config, runtime: 'codex' },
        },
      }),
    ).rejects.toThrow()
    await expect(
      host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          generic: { ...config, command: 'generic acp' },
        },
      }),
    ).rejects.toThrow()
    expect(provider()?.name).toBe(`${config.name} · ACP`)
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-generic', model: 'mock-model-a' })
    const { sessionId } = await host.ctx.sessionController.create({ cwd: host.workspaceCwd })
    const session = required(host.ctx.sessions.get(sessionId))
    const prompt = async () => {
      const turns = session.snapshotEvents().filter((event) => event.type === 'turn/end').length
      await host.ctx.sessionController.prompt(
        {
          requestId: randomUUID() as SessionRequestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'E2E_MESSAGE' }],
        },
        new AbortController().signal,
      )
      await vi.waitFor(
        () =>
          expect(session.snapshotEvents().filter((event) => event.type === 'turn/end').length).toBeGreaterThan(turns),
        { timeout: 20_000 },
      )
      expect(required(session.snapshotEvents().findLast((event) => event.type === 'turn/end')).data.reason.kind).toBe(
        'completed',
      )
    }
    await prompt()
    class OccupiedRoute extends LlmAdapter {
      providerInfo(id: string) {
        return { id, name: 'Other plugin' }
      }
      async listModels() {
        return []
      }
      async *stream(): ReturnType<LlmAdapter['stream']> {
        throw new Error('The occupied route must never execute')
      }
    }
    const occupied = new OccupiedRoute()
    const release = host.ctx.llm.registerAdapter(['acp-collision'], occupied)
    try {
      await host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          generic: { ...config, name: 'Uncommitted name' },
          collision: { ...config, name: 'Conflicting profile' },
        },
      })
      expect(provider()?.name).toBe(`${config.name} · ACP`)
      expect(host.ctx.llm.listProviders().find((item) => item.id === 'acp-collision')?.name).toBe('Other plugin')
      await prompt()
    } finally {
      release()
    }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { generic: { ...config, name: 'Repaired fixture' } } })
    await vi.waitFor(() => expect(provider()?.name).toBe('Repaired fixture · ACP'))
    await prompt()
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: {} })
    await vi.waitFor(() => expect(provider()).toBeUndefined())
    expect((await host.ctx.modelController.catalog()).routableProviders).not.toContain('acp-generic')
  } finally {
    await host.close()
  }
})

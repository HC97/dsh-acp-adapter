// Exercise the same persistent ACP peer across process restarts and published Host upgrades.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { acpReplayPayloadOf } from '../src/domain/session/acp-replay-payload.ts'
import { json, repo, trace, turn } from './upgrade-host.mjs'

const model = { provider: 'acp-fixture', model: 'a' }

export async function seed(ctx, directory, extraSettings = {}) {
  const { workspace } = await ctx.workspaceController.create({ path: join(directory, 'workspace') })
  await ctx.settings.replace('dsh-acp-adapter', {
    ...extraSettings,
    agents: {
      fixture: {
        name: 'CLI upgrade fixture',
        command: process.execPath,
        args: [join(repo, 'test/mock-agent/model-switch-agent.ts')],
        env: { MOCK_SWITCH_DIRECTORY: directory },
      },
    },
  })
  await ctx.get('dshAcp').health({ agentId: 'fixture', recheck: true })
  await ctx.agentDefaultModel.saveSelection(model)
  const { sessionId } = await ctx.sessionController.create({
    workspaceId: workspace.workspaceId,
    agentPreset: 'standard',
  })
  await turn(ctx, sessionId, 'SWITCH_TEST_FIRST', 'standard')
  const prompts = trace(directory).filter((row) => row.method === 'session/prompt')
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0].markers, ['SWITCH_TEST_FIRST'])
  writeFileSync(join(directory, 'source.json'), JSON.stringify({ sessionId, agentSession: prompts[0].session }))
}

export async function checkColdSession(ctx, directory, resume, inspectEvents) {
  const { sessionId, agentSession } = json(join(directory, 'source.json'))
  assert.deepEqual(ctx.agentDefaultModel.currentSelection(), model)
  const { items } = await ctx.sessionController.list({}, AbortSignal.timeout(10_000))
  const rows = items.filter((item) => item.sessionId === sessionId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].blank, false)
  assert.equal(ctx.agents.get(sessionId), undefined)
  {
    using observation = await ctx.sessionQuery.observeSession(sessionId)
    assert.equal(observation.projections.values.agentPreset, 'standard')
    const events = await observation.data.readEvents()
    inspectEvents?.(events)
    const receipts = events.filter((event) => event.type === 'assistant/message').map(acpReplayPayloadOf)
    assert.equal(receipts.length, resume ? 1 : 2)
    for (const receipt of receipts) {
      assert.equal(receipt?.ownerDshSessionId, sessionId)
      assert.equal(receipt.agentSessionId, agentSession)
    }
  }
  const before = trace(directory).length
  if (resume) await turn(ctx, sessionId, 'SWITCH_TEST_SECOND', 'standard')
  const calls = trace(directory)
  const prompts = calls.filter((row) => row.method === 'session/prompt')
  assert.equal(prompts.length, 2, 'neither startup nor history replay may send a duplicate prompt')
  assert.equal(prompts[1].session, agentSession)
  assert.deepEqual(prompts[1].markers, ['SWITCH_TEST_SECOND'])
  assert.deepEqual(prompts[1].history, ['SWITCH_TEST_FIRST'])
  if (resume) {
    assert.notEqual(prompts[0].pid, prompts[1].pid)
    assert(
      calls
        .slice(before)
        .some((row) => row.method === 'session/load' && row.session === agentSession && row.pid === prompts[1].pid),
    )
  }
}

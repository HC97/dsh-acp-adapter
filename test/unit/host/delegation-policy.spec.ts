import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { subagentIdentityProjectionDefinition } from '@deepseek-ai/dsh-subagent/src/projection.ts'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import Approval from '@deepseek-ai/dsh-user-approval'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
import { installDelegationPolicy } from '../../../src/host/composition/delegation-policy.ts'
import { memberModeError } from '../../../src/host/composition/session-controls.ts'
import type { AcpNativeUserQuestionService } from '../../../src/domain/policy/elicitation.ts'

const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const NativeQuestions = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-user-questions')).href)

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AcpSessionFacts)
  await ctx.plugin(SandboxPolicy)
  await ctx.plugin(Approval, { policy: 'ask' })
  await ctx.sessionProjections.register(subagentIdentityProjectionDefinition)
  const live = new Map<string, Agent>()
  const roots = new Map<Agent, Agent>()
  ctx.provide('agents', { get: (id: string) => live.get(id) } as never)
  const sendMessage = vi.fn(async () => 'accepted')
  ctx.provide('subagents', { rootOf: (agent: Agent) => roots.get(agent) ?? agent, sendMessage } as never)
  await ctx.plugin(NativeQuestions.default)
  const nativeQuestions = ctx.get('userQuestions') as unknown as AcpNativeUserQuestionService
  const approvalCard = vi.fn(async () => 'allowed-once' as const)
  const questionCard = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['answer'] }] }))
  ctx.on('approval/request', approvalCard)
  ctx.on('user-questions/request', questionCard)
  let policy!: ReturnType<typeof installDelegationPolicy>
  await ctx.plugin({
    name: 'managed-delegation-fixture',
    inject: ['sessions', 'sessionProjections'],
    apply(scope: Context) {
      policy = installDelegationPolicy(scope, (provider) => provider === 'acp-demo')
    },
  })
  function agentFor(session: Session, provider: string, root?: Agent) {
    session.append('turn/start', { turn: 1 })
    const agent = {
      id: session.id,
      session,
      ctx,
      status: 'running',
      model: { current: () => ({ provider, model: 'demo' }) },
    } as unknown as Agent
    live.set(agent.id, agent)
    if (root) roots.set(agent, root)
    return agent
  }
  const root = agentFor(await createLiveSession(ctx, { id: SessionId('lead') }), 'acp-demo')
  const child = async (id: string, provider: string) => {
    const session = await createLiveSession(ctx, {
      id: SessionId(id),
      meta: { origin: 'subagent', parentSession: root.id },
    })
    session.append('subagent/descriptor', { version: 3, provider: 'spawn', mode: 'continuable', label: id })
    return agentFor(session, provider, root)
  }
  const approval = (agent: Agent) => ctx.approval.request({ agent, toolName: 'fixture-tool' })
  const question = (agent: Agent) =>
    nativeQuestions.ask({ agent, questions: [{ id: 'q', question: 'Answer?', options: [{ label: 'answer' }] }] })
  return {
    ctx,
    policy,
    root,
    child,
    approval,
    question,
    approvalCard,
    questionCard,
    sendMessage,
  }
}

it('declines prompts for unattended ACP child sessions while keeping top-level and unrelated sessions interactive', async () => {
  const f = await fixture()
  const member = await f.child('member', 'acp-demo')
  const native = await f.child('native', 'other')
  const previousPrompt = vi.fn()
  const oldRelease = f.policy.observeNativeBlocks(member, previousPrompt)
  const receive = vi.fn()
  const release = f.policy.observeNativeBlocks(member, receive)
  oldRelease()
  expect(await f.approval(member)).toBe('rejected')
  expect(receive).toHaveBeenCalledWith(expect.stringContaining('fixture-tool'))
  expect(previousPrompt).not.toHaveBeenCalled()
  release()
  expect(await f.approval(member)).toBe('rejected')
  expect(receive).toHaveBeenCalledTimes(1)
  await expect(f.question(member)).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
  expect(f.approvalCard).not.toHaveBeenCalled()
  expect(f.questionCard).not.toHaveBeenCalled()
  for (const ordinary of [native, f.root]) {
    expect(await f.approval(ordinary)).toBe('allowed-once')
  }
  expect(await f.question(f.root)).toEqual({ answers: [{ id: 'q', selected: ['answer'] }] })
})

it('delivers an additional Host notice only from a still-owned local child to its live root', async () => {
  const f = await fixture()
  const child = await f.child('child', 'acp-demo')
  const signal = new AbortController().signal
  await f.policy.reportBlockedToLead(child, 'Approval withheld.', signal)
  expect(f.sendMessage).toHaveBeenCalledWith(child, f.root.id, [{ type: 'text', text: 'Approval withheld.' }], {
    signal,
  })
  await f.policy.reportBlockedToLead(child, 'cancelled', AbortSignal.abort())
  await f.policy.reportBlockedToLead(f.root, 'lead', signal)
  const detached = { ...child } as Agent
  await f.policy.reportBlockedToLead(detached, 'stale', signal)
  expect(f.sendMessage).toHaveBeenCalledTimes(1)
})

it.each([
  ['zh-CN', 'Agent 尚未确认保存的模式'],
  ['en', 'Agent did not confirm the saved mode'],
  [undefined, 'Agent did not confirm the saved mode'],
] as const)('localizes the mode turn failure with a stable code for %s', (locale, text) => {
  const error = memberModeError(locale, 'settingUnconfirmed')
  expect(error.failure.code).toBe('ACP_CONFIG_SYNC_FAILED')
  expect(error.failure.message).toContain(text)
})

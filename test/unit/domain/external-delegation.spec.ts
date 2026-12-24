import { it, expect } from 'vitest'
import { ExternalDelegationNormalizer } from '../../../src/domain/subagent/external-delegation.ts'
import type { AcpSessionNotification } from '../../../src/protocol/v1/types.ts'

import { SessionEvents } from '../../../src/host/composition/session-events.ts'
function fixture(events = new SessionEvents('parent')) {
  const normalizer = new ExternalDelegationNormalizer()
  const observe = (update: AcpSessionNotification['update'], sessionId = 'parent') =>
    events.observe('test', 'host', { sessionId, update }, 'anchor', normalizer)
  const announce = (owner = 'parent') =>
    observe(
      {
        sessionUpdate: 'subagent_update',
        sessionId: 'child',
        title: 'Research',
        description: 'Role only',
        state: { state: 'running' },
      },
      owner,
    )
  const report = (sender = 'child', recipient = 'parent', content = 'result') =>
    observe({
      sessionUpdate: 'session_message',
      messageId: sender === 'parent' ? 'task' : 'one',
      senderSessionId: sender,
      recipientSessionId: recipient,
      content: [{ type: 'text', text: content }],
    })
  const finish = (ok = true) =>
    observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'child',
      state: { state: 'idle', stopReason: ok ? 'end_turn' : 'cancelled' },
    })
  return { announce, report, finish, observe, results: (anchor = 'anchor') => normalizer.completed('host', anchor) }
}
it('projects a successful direct ACP child with an explicit reply, once', () => {
  const f = fixture()
  f.announce()
  f.report('parent', 'child', 'Inspect source')
  f.report()
  expect(f.results()).toEqual([])
  f.finish()
  f.finish()
  expect(f.results()).toMatchObject([
    { vendorChildId: 'child', task: { text: 'Inspect source' }, result: { text: 'result', completeness: 'summary' } },
  ])
})
it.each([
  'unannounced',
  'cancelled',
  'other-sender',
  'other-recipient',
  'other-parent',
  'too-long',
  'partial',
  'thought',
  'reused',
])('does not infer child results from %s', (scenario) => {
  const f = fixture()
  if (scenario !== 'unannounced') f.announce(scenario === 'other-parent' ? 'alien' : 'parent')
  f.report('parent', 'child', 'Inspect source')
  if (scenario === 'partial')
    f.observe({ sessionUpdate: 'session_message_chunk', messageId: 'one', content: { type: 'text', text: 'partial' } })
  else if (scenario === 'thought')
    f.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private' } }, 'child')
  else
    f.report(
      scenario === 'other-sender' ? 'other' : 'child',
      scenario === 'other-recipient' ? 'other' : 'parent',
      scenario === 'too-long' ? 'x'.repeat(4001) : 'ok',
    )
  f.finish(scenario !== 'cancelled')
  if (scenario === 'reused') {
    f.announce()
    f.finish()
  }
  expect(f.results()).toEqual([])
})

it('uses the latest message body, handles chunks and revokes a cleared reply', () => {
  const f = fixture()
  f.announce()
  f.report('parent', 'child', 'task')
  f.report()
  f.observe({ sessionUpdate: 'session_message_chunk', messageId: 'one', content: { type: 'text', text: ' appended' } })
  f.finish()
  expect(f.results()[0]?.result.text).toBe('result appended')
  expect(f.results()[0]?.vendorDelegationKey).not.toEqual(f.results('second')[0]?.vendorDelegationKey)
  f.observe({ sessionUpdate: 'session_message', messageId: 'one', recipientSessionId: null })
  expect(f.results()).toEqual([])
})
it('does not promote the child description to a user task', () => {
  const f = fixture()
  f.announce()
  f.report()
  f.finish()
  expect(f.results()).toEqual([])
})

it('does not borrow completion from a previous prompt through a title patch', () => {
  const events = new SessionEvents('parent')
  const before = fixture(events)
  before.announce()
  before.finish()
  const after = fixture(events)
  after.observe({ sessionUpdate: 'subagent_update', sessionId: 'child', title: 'renamed' })
  after.report('parent', 'child', 'inspect')
  after.report()
  expect(after.results()).toEqual([])
})

import { expect, it } from 'vitest'
import { PromptInstructions } from '../../../src/host/composition/turn-delivery.ts'
import type { AcpProfileRuntime } from '../../../src/host/composition/profile-runtime.ts'

function fixture() {
  const runtime = {} as AcpProfileRuntime
  const controller = new AbortController()
  const delivered = new WeakMap([[runtime, 'previous']])
  const contexts = new WeakMap<AcpProfileRuntime, ReadonlySet<'runtime-context' | 'skill-catalog'>>()
  const instructions = new PromptInstructions(
    runtime,
    controller.signal,
    delivered,
    contexts,
    'original',
    new Set(['skill-catalog']),
  )
  return { instructions, controller, current: () => delivered.get(runtime), kinds: () => contexts.get(runtime) }
}
it.each([true, false])('requires both settlement and steering acknowledgement, settlement first = %s', (first) => {
  const { instructions, current, kinds } = fixture()
  instructions.dispatch()
  const settle = () => instructions.settle(true)
  const acknowledge = () => instructions.acknowledge('replacement', new Set(['runtime-context']))
  ;(first ? settle : acknowledge)()
  expect(current()).toBeUndefined()
  ;(first ? acknowledge : settle)()
  expect(current()).toBe('replacement')
  expect(kinds()).toEqual(new Set(['runtime-context']))
})
it('restores a proven non-dispatch but never reuses an ambiguous replacement', () => {
  const { instructions, current, kinds } = fixture()
  instructions.dispatch()
  instructions.settle(true)
  instructions.rollback()
  expect(current()).toBe('original')
  instructions.dispatch()
  instructions.settle(false)
  instructions.acknowledge('uncertain', new Set(['runtime-context']))
  instructions.settle(true)
  expect(current()).toBeUndefined()
  expect(kinds()).toEqual(new Set(['skill-catalog', 'runtime-context']))
})
it('rejects a late confirmation on an aborted prompt', () => {
  const { instructions, current, controller } = fixture()
  instructions.dispatch()
  instructions.settle(true)
  controller.abort()
  instructions.acknowledge('ignored', undefined)
  expect(current()).toBeUndefined()
})

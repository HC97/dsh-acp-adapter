import { expect, it, vi } from 'vitest'
import { AcpLocalSettlementError } from '../../../src/host/composition/local-settlement.ts'
import { knownTerminalSettlement } from '../../../src/host/composition/profile-stream-dispatch.ts'

function fixture(settle: () => Promise<string>, wait = vi.fn(async (_signal: AbortSignal) => {})) {
  const abort = new AbortController()
  const handoff = { localSettlementAbortReason: undefined as unknown }
  const terminalSettlement = { settle: vi.fn(settle), committed: vi.fn(() => 'durable') }
  const { settleKnownRemoteTerminalAndWait: run } = knownTerminalSettlement({
    terminalSettlement,
    wait,
    signal: abort.signal,
    handoff,
  })
  return { abort, handoff, terminalSettlement, wait, run }
}

it('finishes a known foreground result after cancellation without launching another attempt', async () => {
  const pending = Promise.withResolvers<string>()
  const f = fixture(() => pending.promise)
  const result = f.run()
  f.abort.abort()
  pending.resolve('saved')
  await expect(result).resolves.toBe('saved')
  expect(f.terminalSettlement.settle).toHaveBeenCalledTimes(1)
  expect(f.wait).not.toHaveBeenCalled()
  expect(f.handoff.localSettlementAbortReason).toBeUndefined()
})

it('reads the committed result only after a retained write completes', async () => {
  const retry = Promise.withResolvers<void>()
  const f = fixture(
    async () => {
      throw new AcpLocalSettlementError()
    },
    vi.fn(() => retry.promise),
  )
  const result = f.run()
  await Promise.resolve()
  expect(f.terminalSettlement.committed).not.toHaveBeenCalled()
  retry.resolve()
  await expect(result).resolves.toBe('durable')
  expect(f.wait).toHaveBeenCalledExactlyOnceWith(f.abort.signal)
  expect(f.terminalSettlement.settle).toHaveBeenCalledTimes(1)
})

it('marks only a local waiter cancellation even when the provider rejects with the same reason', async () => {
  const reason = new Error('stop')
  const local = fixture(async () => {
    throw new AcpLocalSettlementError()
  })
  const remote = fixture(async () => {
    throw reason
  })
  for (const f of [local, remote]) {
    f.abort.abort(reason)
    await expect(f.run()).rejects.toBe(reason)
    expect(f.terminalSettlement.committed).not.toHaveBeenCalled()
  }
  expect(local.handoff.localSettlementAbortReason).toBe(reason)
  expect(remote.handoff.localSettlementAbortReason).toBeUndefined()
  expect(remote.wait).not.toHaveBeenCalled()
})

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAccountQuotaController } from '../../../src/client/ui/AcpAccountSettingsSection.ts'
import type { AcpAccountUsageView } from '../../../src/contract/account-usage.ts'

const target = { id: 'p', provider: 'codex', configKey: 'one' } as const
const view = (plan: string): AcpAccountUsageView => ({
  provider: 'codex',
  status: 'ready',
  plan,
  credits: null,
  checkedAt: Date.now(),
  windows: [{ key: 'primary', minutes: 300, remainingPercent: 0, resetsAt: Date.now() + 120_000 }],
})

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it.each(['remove', 'replace', 'dispose'] as const)('rejects an old quota after %s', async (action) => {
  const pending = Promise.withResolvers<AcpAccountUsageView>()
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(view('current'))
  const controller = createAccountQuotaController(read)
  controller.syncTargets([target])
  if (action === 'dispose') {
    controller.dispose()
    controller.activate()
  }
  if (action === 'remove') controller.syncTargets([])
  controller.syncTargets([{ ...target, configKey: 'two' }])
  await vi.advanceTimersByTimeAsync(0)
  pending.resolve(view('retired'))
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.getSnapshot().p?.view?.plan).toBe('current')
  expect(read).toHaveBeenCalledTimes(2)
  controller.dispose()
})
it('expires a verified zero on resume without making another lookup', async () => {
  const read = vi.fn().mockResolvedValue(view('plan'))
  const controller = createAccountQuotaController(read)
  controller.syncTargets([target])
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.getSnapshot().p?.view?.windows[0]?.remainingPercent).toBe(0)
  vi.setSystemTime(Date.now() + 120_000)
  controller.expire()
  expect(controller.getSnapshot().p).toEqual({ phase: 'expired', configKey: 'one' })
  expect(read).toHaveBeenCalledTimes(1)
  controller.dispose()
})
it('does not turn a denied preview into a live query or a background retry', async () => {
  const read = vi.fn().mockRejectedValue(new Error('no access'))
  const controller = createAccountQuotaController(read)
  controller.syncTargets([target])
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(controller.getSnapshot().p).toEqual({ phase: 'failed', configKey: 'one' })
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith('p', false, true)
  controller.dispose()
})

it('opts in to a live Agent only on the explicit refresh button', async () => {
  const read = vi.fn().mockResolvedValueOnce({ status: 'available', provider: 'codex' }).mockResolvedValue(view('cli'))
  const controller = createAccountQuotaController(read)
  controller.syncTargets([target])
  await vi.advanceTimersByTimeAsync(0)
  expect(read.mock.calls).toEqual([
    ['p', false, true],
    ['p', true],
  ])
  controller.refresh(target)
  await vi.advanceTimersByTimeAsync(0)
  expect(read.mock.calls[2]).toEqual(['p', true, undefined, undefined, true])
  controller.dispose()
})

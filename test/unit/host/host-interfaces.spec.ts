import { expect, it, vi } from 'vitest'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'
import { currentTool, lookupTool, unavailableRegistry } from '../../../src/host/tools/current-tool.ts'
import { observeSessionEvents, readObservedEvents } from '../../../src/host/composition/observation-events.ts'

it('keeps root loss distinct from withdrawal of one entry, without hiding other failures', () => {
  const tools = { get: vi.fn().mockReturnValue(undefined) }
  expect(lookupTool(tools, 'skill')).toBeUndefined()
  tools.get.mockImplementation(() => {
    throw new ToolRegistryUnavailableError()
  })
  expect(lookupTool(tools, 'skill')).toBe(unavailableRegistry)
  expect(currentTool(tools, 'skill')).toBeUndefined()
  tools.get.mockImplementation(() => {
    throw new Error('unrelated')
  })
  expect(() => currentTool(tools, 'skill')).toThrow('unrelated')
})

it('reads only the pinned log interval and preserves cancellation and lease ownership', async () => {
  const readEvents = vi.fn().mockResolvedValue([{ seq: 1 }])
  const dispose = vi.fn()
  const query = {
    observeSession: vi
      .fn()
      .mockResolvedValue({ cursor: SessionSeq(1), data: { readEvents }, [Symbol.dispose]: dispose }),
  }
  const { signal } = new AbortController()
  {
    using observation = await observeSessionEvents(query, 'test', signal)
    expect(query.observeSession).toHaveBeenCalledExactlyOnceWith('test', { projectionMode: 'none', signal })
    expect(await readObservedEvents(observation, 1)).toEqual([{ seq: 1 }])
    expect(readEvents).toHaveBeenCalledExactlyOnceWith(SessionLogOffset(1), SessionLogOffset(2))
    await expect(readObservedEvents(observation, 0, 3)).rejects.toThrow(RangeError)
    await expect(readObservedEvents(observation)).rejects.toThrow('Incomplete')
    expect(dispose).not.toHaveBeenCalled()
  }
  expect(dispose).toHaveBeenCalledOnce()
})

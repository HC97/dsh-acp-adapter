import { describe, expect, it } from 'vitest'
import { deliveryPrompt } from '../../../src/contract/handoff.ts'

describe('handoff history tool removal', () => {
  it.each(['en', 'zh'] as const)('never advertises read_handoff_history in %s handoff delivery prompts', (locale) => {
    const promptWithFlag = deliveryPrompt({
      document: 'Current task summary',
      instruction: 'Continue the implementation',
      allowHistory: true,
      locale,
    })
    const promptWithoutFlag = deliveryPrompt({
      document: 'Current task summary',
      instruction: 'Continue the implementation',
      allowHistory: false,
      locale,
    })
    expect(promptWithFlag).toContain('Current task summary')
    expect(promptWithFlag).toContain('Continue the implementation')
    expect(promptWithFlag).not.toContain('read_handoff_history')
    expect(promptWithoutFlag).not.toContain('read_handoff_history')
    expect(promptWithFlag).toBe(promptWithoutFlag)
  })
})

import { expect, it, vi } from 'vitest'
import {
  createAcpNativePermissionHandler,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'
import type { AcpPermissionQuestionService } from '../../../src/domain/policy/elicitation.ts'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'

it('retains CodeBuddy’s original once, always and reject choices', async () => {
  const request: RequestPermissionRequest = {
    sessionId: 's',
    toolCall: {
      toolCallId: 'write',
      _meta: { 'codebuddy.ai/toolName': 'Write' },
      rawInput: { file_path: 'note.txt', content: 'test' },
    },
    options: [
      { name: 'Always allow', kind: 'allow_always', optionId: 'allow_always' },
      { name: 'Allow this time', kind: 'allow_once', optionId: 'allow' },
      { name: 'Reject', kind: 'reject_once', optionId: 'reject' },
    ],
  }
  const owner = {}
  const ask = vi.fn<AcpPermissionQuestionService['ask']>(async ({ questions }) => ({
    answers: [{ id: questions[0]!.id, selected: ['Reject'] }],
  }))
  const records: AcpPermissionAuditRecord[] = []
  const response = await createAcpNativePermissionHandler({
    permissionProfile: 'codebuddy',
    getAgent: () => owner,
    permissionQuestions: { ask },
    audit: {
      append: async (record) => {
        records.push(record)
      },
    },
  })(request, new AbortController().signal)
  expect(ask).toHaveBeenCalledOnce()
  expect(response.outcome).toEqual({ outcome: 'selected', optionId: 'reject' })
  expect(records.map((r) => r.data.phase)).toEqual(['asked', 'decided'])
})

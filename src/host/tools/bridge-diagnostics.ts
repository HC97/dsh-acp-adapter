import type {
  LiveDiagnosticErrorKind,
  LiveDiagnosticTool,
  LiveDiagnosticTrace,
} from '../../contract/live-diagnostic-trace.ts'
import type { bridgeDefinitions } from './bridge-catalog.ts'

export const TEAM_TOOLS = [
  'subagent',
  'subagent_fork',
  'subagent_oar',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const

const diagnosticTools = new Set<string>(TEAM_TOOLS)
const diagnosticErrorKinds = new Set<LiveDiagnosticErrorKind>([
  'ACP_PROTOCOL_ERROR',
  'ACP_RESOURCE_EXHAUSTED',
  'ACP_TIMEOUT',
  'ACP_ABORTED',
  'ACP_STEERING_OUTCOME_UNKNOWN',
  'ACP_TEAM_TOOL_FAILED',
  'TEAM_INVALID_ARGUMENT',
  'TEAM_INVALID_TARGET',
  'TEAM_SELF_MESSAGE',
  'TEAM_MAILBOX_FULL',
  'UNKNOWN_TOOL',
  'INVALID_ARGS',
  'TOOL_TIMEOUT',
])

export function diagnosticTool(name: string): LiveDiagnosticTool {
  return diagnosticTools.has(name) ? (name as LiveDiagnosticTool) : 'other'
}

export function diagnosticErrorKind(
  error: unknown,
  trace: LiveDiagnosticTrace | undefined,
): LiveDiagnosticErrorKind | undefined {
  try {
    if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' && diagnosticErrorKinds.has(code as LiveDiagnosticErrorKind)
      ? (code as LiveDiagnosticErrorKind)
      : undefined
  } catch {
    trace?.noteFailure()
    return undefined
  }
}

export function hasSourceKind(value: unknown, kind: string): boolean {
  if (typeof value !== 'object' || value === null || !('source' in value)) return false
  const source = (value as { readonly source?: unknown }).source
  return typeof source === 'object' && source !== null && 'kind' in source && source.kind === kind
}

/** Current Agent inbox relay attribution, plus already persisted Team mailbox messages. */
export function isPendingPeerMessage(value: unknown): boolean {
  if (hasSourceKind(value, 'team-message')) return true
  if (!hasSourceKind(value, 'agent-message')) return false
  const source = (value as { readonly source: { readonly form?: unknown; readonly senderSessionId?: unknown } }).source
  return source.form === 'relay' && typeof source.senderSessionId === 'string' && source.senderSessionId.length > 0
}

export function diagnosticInboxCounts(agent: NonNullable<ReturnType<typeof bridgeDefinitions>>['agent']) {
  try {
    const sourceCounts = (messages: readonly { readonly source?: { readonly kind?: unknown } }[]) => {
      const counts = { user: 0, 'team-message': 0, system: 0, other: 0 }
      for (const message of messages) {
        const kind = message.source?.kind
        // Keep the diagnostic wire bucket stable across the Host's mailbox → inbox migration.
        if (isPendingPeerMessage(message)) counts['team-message'] += 1
        else if (kind === 'user' || kind === 'system') counts[kind] += 1
        else counts.other += 1
      }
      return counts
    }
    const nextStep = agent.inbox.nextStep
    const nextTurn = agent.inbox.nextTurn
    const nextStepSources = sourceCounts(nextStep)
    const nextTurnSources = sourceCounts(nextTurn)
    return {
      nextStepCount: nextStep.length,
      nextTurnCount: nextTurn.length,
      nextStepTeamMessageCount: nextStepSources['team-message'],
      nextTurnTeamMessageCount: nextTurnSources['team-message'],
      nextStepSourceCounts: nextStepSources,
      nextTurnSourceCounts: nextTurnSources,
    }
  } catch {
    return undefined
  }
}

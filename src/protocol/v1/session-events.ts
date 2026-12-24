export function isChildEvent(kind: string) {
  return kind === 'subagent_update' || kind === 'session_message' || kind === 'session_message_chunk'
}
export function isSessionEvent(kind: string) {
  return kind === 'compaction_update' || kind === 'compaction_summary_chunk' || isChildEvent(kind)
}

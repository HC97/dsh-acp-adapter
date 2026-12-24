import type { DatabaseSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { purgeActivitySql } from './sidecar-schema.ts'

/** Remove only confirmed local rows. The caller owns the transaction and revalidates the current binding. */
export function purgeArchiveRecords(
  db: DatabaseSync,
  sessionId: SessionId,
  binding: string,
  canArchive: () => boolean,
): number {
  if (!db.isTransaction) throw new Error('Archive purge requires a transaction')
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined
  const hasColumn = (table: string, column: string): boolean =>
    (db.prepare(`PRAGMA table_xinfo(${table})`).all() as Array<{ name?: unknown }>).some((row) => row.name === column)
  const hasLegacyActivity = hasTable('activity_journal_legacy')
  const hasLegacyMemberSelections =
    hasTable('member_model_selections') && hasColumn('member_model_selections', 'dsh_session_id')
  const receipt = db
    .prepare('SELECT 1 FROM archive_deletions WHERE dsh_session_id=? AND binding=? AND confirmed=1')
    .get(sessionId, binding)
  if (!receipt || !canArchive()) return 0
  const id = sessionId
  let count = 0
  const addChanges = (changes: number | bigint): void => {
    count += Number(changes)
  }
  addChanges(db.prepare(purgeActivitySql).run(id, id).changes)
  if (hasLegacyActivity) {
    addChanges(
      db.prepare('DELETE FROM activity_journal_legacy WHERE dsh_session_id = ? OR owner_dsh_session_id = ?').run(id, id)
        .changes,
    )
  }
  if (hasLegacyMemberSelections) {
    addChanges(db.prepare('DELETE FROM member_model_selections WHERE dsh_session_id = ?').run(id).changes)
  }
  addChanges(db.prepare('DELETE FROM audit WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM pending_permission_withdrawals WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM managed_model_turns WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM managed_model_failure_acknowledgements WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM managed_model_intents WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM mode_intents WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM confirmed_modes WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM option_snapshots WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM recovery_states WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM native_fork_sources WHERE dsh_session_id = ?').run(id).changes)
  addChanges(db.prepare('DELETE FROM dispatch_ledger WHERE dsh_session_id = ?').run(id).changes)
  // Incoming drafts and independent session receipts are shared with their still-live source.
  addChanges(
    db
      .prepare(
        "DELETE FROM session_handoffs WHERE source=? AND destination IS NULL AND json_extract(payload,'$.phase') IN ('completed','cancelled')",
      )
      .run(id).changes,
  )
  addChanges(db.prepare('DELETE FROM archive_deletions WHERE dsh_session_id=? AND binding=?').run(id, binding).changes)
  addChanges(db.prepare('DELETE FROM bindings WHERE dsh_session_id = ?').run(id).changes)
  return count
}

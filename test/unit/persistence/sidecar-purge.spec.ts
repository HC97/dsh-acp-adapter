import { UncommittedWithdrawals } from '../../../src/persistence/uncommitted-withdrawals.ts'
import { DatabaseSync } from 'node:sqlite'
import { migrateSidecarSchema, purgeActivitySql } from '../../../src/persistence/sidecar-schema.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ACP_SIDECAR_DB_FILENAME, createAcpSidecar, type AcpBindingData } from '../../../src/persistence/sidecar.ts'

function diskSize(root: string): number {
  const dbPath = join(root, ACP_SIDECAR_DB_FILENAME)
  return (
    (statSync(dbPath, { throwIfNoEntry: false })?.size ?? 0) +
    (statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0)
  )
}

function sampleBinding(profileId: string, agentSessionId: string): AcpBindingData {
  return {
    provider: `acp-${profileId}`,
    profileId,
    agentSessionId,
    generation: 1,
    bindingEpoch: 1,
    canonicalCwd: '/tmp/workspace',
    executionHost: 'local',
    protocolVersion: 1,
    capabilityHash: 'a1b2c3d4e5f60708',
    configHash: '0817f6e5d4c3b2a1',
    committedPromptOrdinal: 0,
    historyBaseSeq: 0,
    establishedAt: 1_700_000_000_000,
    dshCommittedSeq: 8,
    agent: { name: 'codex-acp', version: '2.16.1' },
    launchFingerprint: {
      command: 'codex-acp',
      args: [],
      envKeys: [],
    },
  }
}

describe('sidecar session purge and online SQLite space reclamation', () => {
  it('rolls the entire local purge back on a late failure and reuses the confirmed receipt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-archive-rollback-'))
    const db = createAcpSidecar({ root })
    const id = 'session-target' as SessionId
    try {
      await db.append(id, { kind: 'binding', time: 1000, data: sampleBinding('codex', 'old') })
      const row = await db.readLatestBinding(id)
      if (row?.status !== 'ok') throw Error('missing binding')
      expect(db.claimArchiveDeletion(id, row.binding)).toBe('dispatch')
      db.confirmArchiveDeletion(id, row.binding)
      const raw = new DatabaseSync(join(root, ACP_SIDECAR_DB_FILENAME))
      try {
        raw.exec(
          "CREATE TRIGGER stop_purge BEFORE DELETE ON bindings BEGIN SELECT RAISE(ABORT, 'late purge failure'); END",
        )
        await expect(db.purgeSession(id, row.binding)).rejects.toThrow('late purge failure')
        expect(await db.readLatestBinding(id)).toEqual(row)
        expect(db.claimArchiveDeletion(id, row.binding)).toBe('confirmed')
        raw.exec('DROP TRIGGER stop_purge')
        expect((await db.purgeSession(id, row.binding)).deletedRows).toBeGreaterThan(0)
        expect(await db.readLatestBinding(id)).toBeUndefined()
      } finally {
        raw.close()
      }
    } finally {
      await db.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('indexes both direct and projected activities on upgrade without dropping unrelated rows', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const migrate = () =>
        migrateSidecarSchema(db, (message) => {
          throw new Error(message)
        })
      migrate()
      db.exec('DROP INDEX activity_by_owner')
      const insert = db.prepare(
        'INSERT INTO activity_journal(dsh_session_id,owner_dsh_session_id,revision_seq,activity_id,prompt_anchor_message_id,activity_seq,time,kind,status,presentation) VALUES(?,?,1,?,?,?,?,?,?,?)',
      )
      for (const [id, owner] of [
        ['parent', 'parent'],
        ['projected', 'parent'],
        ['other', 'other'],
      ] as const)
        insert.run(id, owner, 'a', 'p', 1, 1, 'tool', 'done', '{}')
      migrate()
      migrate()
      const sql = purgeActivitySql
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all('parent', 'parent')
      expect(plan.some((r) => String(r.detail).includes('activity_by_owner'))).toBe(true)
      expect(db.prepare(sql).run('parent', 'parent').changes).toBe(2)
      expect(db.prepare('SELECT dsh_session_id FROM activity_journal').all()).toEqual([{ dsh_session_id: 'other' }])
    } finally {
      db.close()
    }
  })
  it.each(['claim', 'purge'])('requires outstanding permission withdrawals to settle before %s', async (phase) => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-archive-audit-'))
    const memory = new UncommittedWithdrawals()
    const db = createAcpSidecar({ root, uncommittedWithdrawals: memory })
    const id = 'archive-audit' as SessionId
    try {
      await db.append(id, { kind: 'binding', time: 1000, data: sampleBinding('codex', 'old') })
      const row = await db.readLatestBinding(id)
      if (row?.status !== 'ok') throw Error('binding')
      if (phase === 'purge') {
        expect(db.claimArchiveDeletion(id, row.binding)).toBe('dispatch')
        db.confirmArchiveDeletion(id, row.binding)
      }
      memory.retain(
        join(root, ACP_SIDECAR_DB_FILENAME),
        id,
        1001,
        {
          phase: 'decision-withdrawn',
          requestId: 'req',
          agentSessionId: 'old',
          toolCallId: 'call',
          outcome: 'cancelled',
        },
        () => db.dispose(),
      )
      if (phase === 'claim') expect(db.claimArchiveDeletion(id, row.binding)).toBe('changed')
      else expect((await db.purgeSession(id, row.binding)).deletedRows).toBe(0)
      expect(await db.readLatestBinding(id)).toEqual(row)
    } finally {
      await db.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('keeps shared handoff drafts and independent requests across cleanup and refuses stale or ambiguous bindings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-archive-cas-'))
    const db = createAcpSidecar({ root })
    const source = 'session-source' as SessionId
    const receipt = db.independentSessions!.reserve(source, 'key', 'codex', 'model', 'identity')
    const dest = receipt.sessionId as SessionId
    try {
      db.writeHandoff({
        id: randomUUID(),
        sourceSessionId: source,
        destinationSessionId: dest,
        requestedDestinationId: dest,
        sourceProvider: 'acp-codex',
        sourceModel: 'm',
        target: { provider: 'deepseek-account', model: 'n' },
        sourceIdentity: null,
        targetIdentity: null,
        workspaceId: null,
        sourceCwd: root,
        throughSeq: 1,
        phase: 'draft',
        document: 'unsent',
        instruction: 'keep',
        allowHistory: false,
        locale: 'zh',
        revision: 0,
      })
      expect(await db.listStoredSessionIds()).toEqual(expect.arrayContaining([source, dest]))
      expect(await db.readLatestBinding(dest)).toBeUndefined()
      const data = sampleBinding('codex', 'old')
      await db.append(dest, { kind: 'binding', time: 1000, data })
      const current = await db.readLatestBinding(dest)
      if (current?.status !== 'ok') throw Error('binding')
      expect(db.claimArchiveDeletion(dest, current.binding)).toBe('dispatch')
      await db.dispose()
      expect(db.claimArchiveDeletion(dest, current.binding)).toBe('pending')
      db.confirmArchiveDeletion(dest, current.binding)
      await db.append(source, { kind: 'binding', time: 1001, data })
      expect(db.claimArchiveDeletion(dest, current.binding)).toBe('changed')
      expect((await db.purgeSession(dest, current.binding)).deletedRows).toBe(0)
      await db.append(dest, {
        kind: 'binding',
        time: 1002,
        data: { ...data, agentSessionId: 'new', historyBaseSeq: data.dshCommittedSeq, generation: 2, bindingEpoch: 2 },
      })
      expect((await db.purgeSession(dest, current.binding)).deletedRows).toBe(0)
      const next = await db.readLatestBinding(dest)
      if (next?.status !== 'ok') throw Error('new binding')
      expect(db.claimArchiveDeletion(dest, next.binding)).toBe('dispatch')
      expect(db.archiveDeletionStatus(dest, current.binding)).toBe('confirmed')
      expect(db.readHandoff(source)?.document).toBe('unsent')
    } finally {
      await db.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('purges all session tables (including owned projected child activities) and shrinks sidecar.sqlite via VACUUM', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-sidecar-purge-'))
    const sidecar = createAcpSidecar({ root })
    const targetSession = 'session-target' as SessionId
    const childSession = 'session-projected-child' as SessionId
    const keepSession = 'session-keep' as SessionId
    try {
      await sidecar.append(targetSession, {
        kind: 'binding',
        time: 1_000,
        data: sampleBinding('codex', 'ext-codex-session-1'),
      })
      await sidecar.append(keepSession, {
        kind: 'binding',
        time: 1_001,
        data: sampleBinding('antigravity', 'ext-agy-session-keep'),
      })

      // Write substantial activity & audit payloads for targetSession + projected childSession so SQLite allocates pages
      const largeDetail = 'x'.repeat(12_000)
      for (let i = 0; i < 24; i += 1) {
        await sidecar.upsertActivity({
          dshSessionId: targetSession,
          ownerDshSessionId: targetSession,
          promptAnchorMessageId: 'msg-1',
          activityId: `act-${i}`,
          time: 2_000 + i,
          kind: 'tool',
          status: 'completed',
          presentation: `Tool execution ${i}`,
          rawDetail: largeDetail,
        })
        await sidecar.append(targetSession, {
          kind: 'filesystem',
          time: 3_000 + i,
          data: {
            operation: 'read',
            path: `/tmp/workspace/file-${i}.ts`,
            bytes: 4096,
            beforeHash: null,
            afterHash: '0123456789abcdef',
            outcome: 'ok',
            acpSessionId: 'ext-codex-session-1',
            profileId: 'codex',
          },
        })
      }
      await sidecar.upsertActivity({
        dshSessionId: childSession,
        ownerDshSessionId: targetSession,
        promptAnchorMessageId: 'acp:external-subagent',
        activityId: 'subagent-1',
        time: 4_000,
        kind: 'delegated',
        status: 'completed',
        presentation: 'Projected external subagent',
        rawDetail: largeDetail,
      })
      await sidecar.writeConfirmedMode(targetSession, {
        bindingKey: 'binding-1',
        agentSessionId: 'ext-codex-session-1',
        kind: 'legacy',
        id: 'auto',
        origin: 'user',
      })
      await sidecar.writeModeIntent(targetSession, { bindingKey: 'binding-1', modeId: 'auto' })
      await sidecar.recordManagedModelTurn(targetSession, 'binding-1', {
        model: 'gpt-5',
        ordinal: 1,
        used: 1200,
        size: 128000,
      })
      await sidecar.changeManagedModelIntent(targetSession, {
        bindingKey: 'binding-1',
        optionId: 'model',
        target: 'gpt-5',
        confirmed: true,
      })
      await sidecar.writeRecoveryState({
        dshSessionId: targetSession,
        kind: 'healthy',
        provider: 'acp-codex',
        acpSessionId: 'ext-codex-session-1',
        generation: 1,
        updatedAt: 5_000,
      })
      sidecar.independentSessions?.reserve(targetSession, 'req-1', 'codex', 'gpt-5', 'id-hash-1')
      await sidecar.flush()

      const record = await sidecar.readLatestBinding(targetSession)
      if (record?.status !== 'ok') throw Error('missing test binding')
      const binding = record.binding
      expect((await sidecar.purgeSession(targetSession, binding)).deletedRows).toBe(0)
      expect(sidecar.claimArchiveDeletion(targetSession, { ...binding, generation: 3 })).toBe('changed')
      expect(sidecar.claimArchiveDeletion(targetSession, binding)).toBe('dispatch')
      expect(sidecar.claimArchiveDeletion(targetSession, binding)).toBe('pending')
      expect((await sidecar.purgeSession(targetSession, binding)).deletedRows).toBe(0)
      sidecar.confirmArchiveDeletion(targetSession, binding)
      expect(sidecar.claimArchiveDeletion(targetSession, binding)).toBe('confirmed')
      sidecar.writeHandoff({
        id: randomUUID(),
        sourceSessionId: keepSession,
        destinationSessionId: targetSession,
        requestedDestinationId: targetSession,
        sourceProvider: 'acp-antigravity',
        sourceModel: 'm',
        target: { provider: 'acp-codex', model: 'n' },
        sourceIdentity: null,
        targetIdentity: null,
        workspaceId: null,
        sourceCwd: root,
        throughSeq: 1,
        phase: 'draft',
        document: 'private edit',
        instruction: 'verify',
        allowHistory: false,
        locale: 'zh',
        revision: 0,
      })
      const storedBefore = await sidecar.listStoredSessionIds()
      expect(storedBefore).toContain(targetSession)
      expect(storedBefore).toContain(keepSession)

      const sizeBefore = diskSize(root)
      expect(sizeBefore).toBeGreaterThan(80_000)

      // Purging an unrelated non-ACP session is a fast no-op
      expect(await sidecar.purgeSession('session-native-deepseek' as SessionId, binding)).toEqual({
        deletedRows: 0,
        reclaimedBytes: 0,
      })

      // Deferred-vacuum batch purge deletes all rows first, then vacuum() reclaims physical pages once
      const purged = await sidecar.purgeSession(targetSession, binding, { vacuum: false })
      expect(purged.deletedRows).toBeGreaterThan(40)
      const reclaimed = await sidecar.vacuum()
      expect(reclaimed).toBeGreaterThan(0)
      expect(diskSize(root)).toBeLessThan(sizeBefore)

      // Target session & projected child session records are completely removed

      expect(await sidecar.readLatestBinding(targetSession)).toBeUndefined()
      expect(await sidecar.hasDurableActivityOwner(targetSession)).toBe(false)
      expect(await sidecar.list(targetSession)).toEqual([])
      expect(await sidecar.activitySnapshot(targetSession)).toEqual([])
      expect(await sidecar.activitySnapshot(childSession)).toEqual([])
      expect(await sidecar.readConfirmedMode(targetSession)).toBeUndefined()
      expect(await sidecar.readModeIntent(targetSession)).toBeUndefined()
      expect(await sidecar.readManagedModelIntent(targetSession)).toBeUndefined()
      expect(await sidecar.readManagedModelTurns(targetSession, 'binding-1')).toEqual([])
      expect(await sidecar.readRecoveryState(targetSession)).toBeUndefined()
      expect(sidecar.independentSessions?.list(targetSession)).toEqual([])

      expect(sidecar.readHandoff(keepSession)?.document).toBe('private edit')
      expect(sidecar.independentSessions?.reserve(targetSession, 'req-1', 'codex', 'gpt-5', 'id-hash-1').fresh).toBe(
        false,
      )
      // Unrelated session remains intact
      expect((await sidecar.readLatestBinding(keepSession))?.status).toBe('ok')
    } finally {
      await sidecar.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

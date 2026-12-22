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

      expect(await sidecar.readArchiveTarget(targetSession)).toEqual({
        provider: 'acp-codex',
        profileId: 'codex',
        acpSessionId: 'ext-codex-session-1',
        canonicalCwd: '/tmp/workspace',
      })
      const storedBefore = await sidecar.listStoredSessionIds()
      expect(storedBefore).toContain(targetSession)
      expect(storedBefore).toContain(keepSession)

      const sizeBefore = diskSize(root)
      expect(sizeBefore).toBeGreaterThan(80_000)

      // Purging an unrelated non-ACP session is a fast no-op
      expect(await sidecar.purgeSession('session-native-deepseek' as SessionId)).toEqual({
        deletedRows: 0,
        reclaimedBytes: 0,
      })

      // Deferred-vacuum batch purge deletes all rows first, then vacuum() reclaims physical pages once
      const purged = await sidecar.purgeSession(targetSession, { vacuum: false })
      expect(purged.deletedRows).toBeGreaterThan(40)
      const reclaimed = await sidecar.vacuum()
      expect(reclaimed).toBeGreaterThan(0)
      expect(diskSize(root)).toBeLessThan(sizeBefore)

      // Target session & projected child session records are completely removed
      expect(await sidecar.readArchiveTarget(targetSession)).toBeUndefined()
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

      // Unrelated session remains intact
      expect((await sidecar.readLatestBinding(keepSession))?.status).toBe('ok')
    } finally {
      await sidecar.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

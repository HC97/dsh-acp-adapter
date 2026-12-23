import { it, expect } from 'vitest'
import { stageSessionCreationUpdate, type SessionCreation } from '../../../src/runtime/session/session-creation.ts'

it('accepts commands only for the creating connection and generation, including when a session ID is reused', () => {
  const connection = {} as SessionCreation['connection']
  const connectionAbort = new AbortController()
  const creation: SessionCreation = { stageControls: false, connection, connectionAbort, updates: new Map() }
  const send = (name: string, source = connection, lifetime = connectionAbort) =>
    stageSessionCreationUpdate(creation, source, lifetime, {
      sessionId: 'same',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name, description: 'test' }] },
    })
  send('fresh')
  send('wrong-connection', {} as typeof connection)
  send('old-lifetime', connection, new AbortController())
  stageSessionCreationUpdate(creation, connection, connectionAbort, {
    sessionId: 'same',
    update: { sessionUpdate: 'current_mode_update', currentModeId: 'unexpected' },
  })
  connectionAbort.abort()
  send('late')
  expect(creation.updates.get('same')).toEqual({ commands: [{ name: 'fresh', description: 'test' }] })
})

it('bounds early session snapshots while permitting newer updates for an existing session', () => {
  const connection = {} as SessionCreation['connection']
  const connectionAbort = new AbortController()
  const creation: SessionCreation = { stageControls: true, connection, connectionAbort, updates: new Map() }
  const send = (sessionId: string, currentModeId: string) =>
    stageSessionCreationUpdate(creation, connection, connectionAbort, {
      sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId },
    })
  for (let i = 0; i < 33; i++) send(String(i), 'original')
  send('0', 'revised')
  expect(creation.updates.size).toBe(32)
  expect(creation.updates.has('32')).toBe(false)
  expect(creation.updates.get('0')?.currentModeId).toBe('revised')
})

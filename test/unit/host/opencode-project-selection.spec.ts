import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openCodeProjectToolSelection } from '../../../src/host/composition/opencode-project-selection.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

it('selects tools separately for each exact OpenCode project, including a canonical alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-opencode-project-'))
  try {
    const first = join(root, 'one')
    const second = join(root, 'two')
    await mkdir(first)
    await mkdir(second)
    const alias = join(root, 'alias')
    await symlink(first, alias, 'junction')
    const { seam } = await sharedTestSubprocess()
    const local = { ok: true, seam: { ...seam, localExecution: true } } as const
    const profile = {
      name: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      env: {},
      openCodeProjectTools: [
        { directory: first, tool: 'todo_write' },
        { directory: second, tool: 'present' },
      ],
    }
    expect(openCodeProjectToolSelection('oc', profile, local, alias)).toEqual(['todo_write'])
    expect(openCodeProjectToolSelection('oc', profile, local, second)).toEqual(['present'])
    expect(openCodeProjectToolSelection('oc', profile, local, root)).toEqual([])
    expect(openCodeProjectToolSelection('oc', { ...profile, command: 'ssh' }, local, first)).toEqual([])
    expect(openCodeProjectToolSelection('oc', profile, { ok: true, seam }, first)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

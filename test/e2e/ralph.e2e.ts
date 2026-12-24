import { expect, it } from 'vitest'
import { launchOptionalToolWorld } from './optional-tool-world.ts'

it('keeps native Ralph and its workers outside the ACP tool directory even when the bundle is enabled', async () => {
  const host = await launchOptionalToolWorld(['ralph-bundle'])
  try {
    const agent = await host.create()
    const rows = await host.run(agent, { label: 'ralph-directory', calls: [] })
    const names = rows.find((row) => row.kind === 'directory')?.names
    expect(names).toContain('present')
    expect(names).not.toContain('ralph')
    expect(names).not.toContain('spawn_agent')
    expect(await host.ctx.subagents.listDescendants(agent.id)).toEqual([])
  } finally {
    await host.close()
  }
})

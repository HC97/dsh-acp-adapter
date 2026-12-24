import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { OPTIONAL_TOOL_PLAN, type OptionalToolPlan } from '../mock-agent/optional-tools-turn.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchOptionalToolWorld } from './optional-tool-world.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { required } from './required.ts'

it('isolates host tools and preserves ACP checklists when Execution Host and Timeline are both enabled', async () => {
  const world = await launchOptionalToolWorld(['client-ui-exec-host', 'timeline'])
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd, '.')
    const plan: OptionalToolPlan = {
      label: 'planning',
      checklist: 'Check the upgrade',
      calls: [],
    }
    const done = world.whenTurnSettled()
    void done.catch(() => undefined)
    await writeComposerDraft(
      page,
      page.locator('[data-composer-input]').first(),
      OPTIONAL_TOOL_PLAN + JSON.stringify(plan),
    )
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const agent = required(world.ctx.agents.get(await done))
    const names = required(world.records('planning').find((row) => row.kind === 'directory')).names
    expect(names).not.toContain('timeline_tree')
    expect(names).not.toContain('apply_patch')
    expect(acpPermissionAudit(world, 'asked')).toEqual([])
    expect(world.nativeCalls).toEqual([])
    await page.reload()
    await page.getByText('E2E_OPTIONAL_DONE planning', { exact: false }).last().waitFor()
    const writes = () => agent.session.snapshotEvents().filter((event) => event.type === 'todo/write')
    const before = writes()
    expect(before.at(-1)?.data.todos).toEqual([{ content: plan.checklist, status: 'completed' }])
    expect(errors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await world.close()
    }
  }
}, 90_000)

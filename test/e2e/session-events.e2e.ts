import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it('shows live ACP notices and persists compaction and child activity separately from the reply', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const provider = 'acp-events'
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        events: {
          name: 'Event fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'generic' },
        },
      },
    })
    await expect.poll(() => host.ctx.llm.listProviders().some((entry) => entry.id === provider)).toBe(true)
    await host.ctx.llm.listModels(provider)
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    page.setDefaultTimeout(12000)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const settled = host.whenTurnSettled(30000)
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_NATIVE_EVENTS')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await page
      .getByText(/ACP · warning · CHECK_NOTICE/)
      .first()
      .waitFor()
    const id = await settled
    const card = page.locator(`[data-conversation-session="${id}"]`)
    await card.getByText('MAIN_REPLY', { exact: true }).waitFor()
    const transcript = JSON.stringify(host.ctx.agents.get(id)?.session.deriveMessages())
    expect(transcript).toContain('MAIN_REPLY')
    expect(transcript).not.toMatch(/CHECK_NOTICE|CHILD_ONLY|CHECK_SUMMARY/)
    await page
      .getByText(/CHECK_NOTICE/)
      .first()
      .waitFor({ state: 'hidden' })
    await page.reload()
    await card.getByText('MAIN_REPLY', { exact: true }).waitFor()
    expect(await page.getByText(/CHECK_NOTICE|CHILD_ONLY/).count()).toBe(0)
    const turn = page.locator('[data-turn-process-tool-calls]').last()
    await turn.waitFor()
    if ((await turn.getAttribute('aria-expanded')) === 'false') await turn.click()
    for (const step of await card.locator('[data-step-process] [data-process-activity]').all()) {
      if ((await step.getAttribute('aria-expanded')) === 'false') await step.click()
    }
    await card
      .getByText(/CHECK_SUMMARY/)
      .first()
      .waitFor()
    await card
      .getByText(/Research fixture/)
      .first()
      .waitFor()
  } finally {
    await browser?.close()
    await host.close()
  }
})

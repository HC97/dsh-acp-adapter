import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { SessionId } from '@deepseek-ai/dsh-session'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'
import { required } from './required.ts'

it.each([false, true])(
  'opens a fresh Creator session and scopes its documentation to cordisInspect=%s',
  async (cordisInspect) => {
    const host = await launchOptionalToolWorld([], { cordisInspect })
    const errors: string[] = []
    let browser: TestBrowser | undefined
    try {
      browser = await launchBrowser({ headless: true })
      const page = await newEnglishPage(browser)
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const standardId = await page
        .locator('[data-conversation-session]')
        .last()
        .getAttribute('data-conversation-session')
      if (standardId === null) throw new Error('Standard blank session is missing')
      const draft = 'Keep this unsent plugin idea.'
      await writeComposerDraft(
        page,
        page.locator(`[data-conversation-session="${standardId}"] [data-composer-input]`),
        draft,
      )
      await page
        .getByRole('navigation', { name: 'Global panels' })
        .getByRole('button', { name: 'Plugins', exact: true })
        .click()
      await page.getByRole('button', { name: 'Choose how to add a plugin', exact: true }).click()
      const [creation] = await Promise.all([
        page.waitForResponse('**/api/session/create'),
        page.getByRole('menuitem', { name: /^Let the agent create a plugin/ }).click(),
      ])
      expect(creation.request().postDataJSON()).toHaveProperty('payload.args.request.agentPreset', 'cordis')
      expect(creation.request().postDataJSON()).not.toHaveProperty('payload.args.request.sessionId')
      const created = (await creation.json()) as {
        result: { ok: boolean; value: { sessionId: string; agentPreset: string } }
      }
      expect(created).toMatchObject({ result: { ok: true, value: { agentPreset: 'cordis' } } })
      const owner = created.result.value.sessionId
      expect(owner).not.toBe(standardId)
      const conversation = page.locator(`[data-conversation-session="${owner}"]`)
      const composer = conversation.locator('[data-composer-input][contenteditable="true"]')
      await composer.waitFor()
      expect((await composer.innerText()).trim()).toBe('')
      await page.getByRole('button', { name: 'Creator mode', exact: true }).waitFor()
      expect(host.ctx.agentPresets.defaultId).toBe('standard')

      const resolved = await host.ctx.sessionController.resolveAgent(SessionId(owner))
      if ('error' in resolved) throw new Error(resolved.error.message)
      const records = await host.run(resolved.agent, {
        label: 'creator',
        calls: cordisInspect
          ? [
              { name: 'skill', arguments: { name: 'dsh-doc' }, directMcp: true },
              { name: 'cordis_inspect', directMcp: true },
            ]
          : [],
      })
      const names = required(records.find((row) => row.kind === 'directory')).names
      expect(names).toContain('present')
      expect(names).not.toContain('plugin_manager')
      expect(names).not.toContain('read')
      expect(names?.includes('cordis_inspect')).toBe(cordisInspect)
      if (cordisInspect) {
        expect(callResult(records, 'skill').text).toContain('<skill_content name="dsh-doc">')
        expect(callResult(records, 'cordis_inspect').isError).toBe(false)
      }
      expect(errors).toEqual([])
    } finally {
      try {
        await browser?.close()
      } finally {
        await host.close()
      }
    }
  },
)

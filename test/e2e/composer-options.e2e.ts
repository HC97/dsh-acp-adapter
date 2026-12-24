import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

/** Real Loader, slots and native model selector. ACP uses a controlled fixture. */
it('tracks model-specific speed through selection, acknowledgement, reload, reset and withdrawal', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const evidence = join(root, '.local/composer-1213')
  mkdirSync(evidence, { recursive: true })
  try {
    const peer = join(root, 'test/mock-agent/mock-agent.ts')
    const reply = join(host.workspaceCwd, 'speed-response')
    const provider = 'acp-codex'
    const luna = 'gpt-5-6-luna-medium'
    const flash = 'deepseek-v4-flash-high'
    writeFileSync(reply, 'confirm')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codex: {
          command: process.execPath,
          args: [peer],
          runtime: 'codex',
          name: 'Fixture',
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'codex',
            MOCK_NATIVE_COMMANDS: '1',
            MOCK_SPEED_RESPONSE: reply,
            MOCK_MODEL_OPTIONS: JSON.stringify([
              { value: 'swe-2-high', name: 'SWE-2' },
              { value: luna, name: 'GPT-5.6 Luna' },
              { value: flash, name: 'DeepSeek V4 Flash' },
            ]),
            MOCK_MODEL_THOUGHT_LEVELS: JSON.stringify({
              'swe-2-high': ['high'],
              [luna]: ['medium', 'high'],
              [flash]: ['high'],
            }),
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === provider)).toBe(true))
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    await service.health({ agentId: 'codex', recheck: true })
    expect((await host.ctx.llm.listModels(provider)).map((item) => item.id)).toContain(luna)
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: luna })
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const capture = async (name: string) => {
      await page.mouse.move(0, 0)
      const box = required(await card.boundingBox())
      const screen = required(page.viewportSize())
      const x = Math.max(0, Math.floor(box.x) - 12)
      const y = Math.max(0, Math.floor(box.y) - (/menu|speed|withdrawn/.test(name) ? 415 : 12))
      const clip =
        screen.width > 720
          ? { x, y, width: Math.min(screen.width - x, Math.ceil(box.width) + 24), height: screen.height - y }
          : undefined
      await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled', ...(clip ? { clip } : {}) })
    }
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const main = page.locator('[data-conversation-session]:visible').first()
    const sessionId = SessionId(required(await main.getAttribute('data-conversation-session')))
    const card = main.locator('[data-composer-card]').first()
    const trigger = card.locator('[data-acp-agent-menu-trigger]')
    const model = card.locator('[data-slot="conversation.input.model"] button').first()
    const speed = page.locator('[data-model-menu-pane="acp-model-speed"]')
    const choice = (name: string) =>
      page.getByRole('menuitemradio', { name: name === 'Fast' ? /^(Fast|快速)/ : /^(Standard|标准)/ })
    const openSpeed = async () => {
      await model.click()
      await speed.click()
    }
    const expectLabel = async (text: string) => {
      const [mode, other] = text.split(' · ')
      await expect.poll(() => trigger.textContent()).toBe(mode)
      await expect.poll(() => trigger.isEnabled()).toBe(true)
      if (other) {
        await model.click()
        await expect
          .poll(() => speed.textContent({ timeout: 2000 }))
          .toMatch(other === 'Fast' ? /Fast|快速/ : /Standard|标准/)
        await page.keyboard.press('Escape')
      }
    }
    const setSpeed = async (value: string) => {
      await openSpeed()
      await choice(value).click()
    }
    const send = async (marker: string) => {
      await writeComposerDraft(page, card.locator('[data-composer-input]'), marker)
      const done = host.whenTurnSettled()
      await main.getByRole('button', { name: 'Send message', exact: true }).click()
      expect(await done).toBe(sessionId)
    }
    const readSpeed = async () =>
      (await service.agentSessionSnapshot(sessionId)).configOptions?.find((o) => o.id === 'speed')?.currentValue
    await expectLabel('Accept edits · Standard')
    const expectSameRow = async () => {
      await expect
        .poll(async () => {
          const controls = required(await trigger.boundingBox())
          const picker = required(await model.boundingBox())
          return Math.abs(controls.y + controls.height / 2 - picker.y - picker.height / 2)
        })
        .toBeLessThan(2)
    }
    const mark = '[data-acp-agent-icon="codex-acp"]'
    await model.locator(mark).waitFor()
    expect(await trigger.locator(mark).isVisible()).toBe(false)
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Smart/ }).click()
    await expectLabel('Smart · Standard')
    await model.focus()
    await page.keyboard.press('Enter')
    await speed.press('Enter')
    await choice('Fast').waitFor()
    expect(await page.getByRole('menuitemradio', { name: /^Ultrafast/ }).count()).toBe(0)
    await choice('Fast').press('Enter')
    await expectLabel('Smart · Fast')
    // Smart mode survives a model switch. Wait for the Host to render the new
    // selection before inspecting the model-specific speed control.
    const selectModel = async (id: string, label: string) => {
      await host.ctx.sessionController.selectModel({ sessionId, provider, model: id })
      await expect.poll(() => model.getAttribute('aria-label')).toContain('Select model, current ' + label)
    }
    await selectModel(flash, 'DeepSeek V4 Flash')
    await expectLabel('Smart')
    // A model without a secondary control must not bring back a hidden label and wrap the send button.
    const desktop = required(page.viewportSize())
    await page.setViewportSize({ width: 320, height: 844 })
    await trigger.locator(mark).waitFor()
    await expectSameRow()
    await page.setViewportSize(desktop)
    await model.locator(mark).waitFor()
    await model.click()
    await page.getByRole('menuitem').first().waitFor()
    expect(await speed.count()).toBe(0)
    await page.keyboard.press('Escape')
    await selectModel(luna, 'GPT-5.6 Luna')
    await expectLabel('Smart · Standard')
    await send('E2E_SPEED_INITIAL')
    await page.getByText('Selected speed standard', { exact: true }).first().waitFor()
    await expectLabel('Smart · Standard')
    expect(await card.locator('[data-slot="conversation.input.permission"] button').count()).toBe(0)
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await model.click()
    await speed.waitFor()
    await capture('composer-menu-zh')
    await speed.click()
    await choice('Fast').waitFor()
    await capture('composer-speed-zh')
    await choice('Fast').click()
    await expectLabel('Smart · Fast')
    expect(await readSpeed()).toBe('fast')
    await capture('composer-fast-zh')
    await page.reload()
    await expectLabel('Smart · Fast')
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    await trigger.focus()
    await page.setViewportSize({ width: 390, height: 844 })
    await expectLabel('Smart · Fast')
    await trigger.locator(mark).waitFor()
    expect(await model.locator(mark).isVisible()).toBe(false)
    expect(await readSpeed()).toBe('fast')
    await expectSameRow()
    await capture('composer-390-zh-dark')
    await openSpeed()
    await capture('composer-menu-390-zh-dark')
    await choice('Standard').waitFor()
    const bounds = required(await choice('Standard').boundingBox())
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await page.setViewportSize({ width: 1440, height: 960 })
    await main.getByRole('button', { name: 'Send message', exact: true }).waitFor()
    for (const fault of ['reject', 'unconfirmed']) {
      writeFileSync(reply, fault)
      await setSpeed('Standard')
      const failed = page.getByRole('alert').getByText('Saving failed. Try again.', { exact: true })
      await failed.waitFor()
      expect(await choice('Fast').getAttribute('aria-checked')).toBe('true')
      await card.locator('[data-composer-input]').click()
      await choice('Fast').waitFor({ state: 'hidden' })
      expect(await readSpeed()).toBe('fast')
      await failed.waitFor({ state: 'hidden' })
    }
    writeFileSync(reply, 'confirm')
    await send('E2E_SPEED_RESET')
    await expectLabel('Smart · Standard')
    expect(await readSpeed()).toBe('standard')
    await setSpeed('Fast')
    await expectLabel('Smart · Fast')
    await send('E2E_SPEED_WITHDRAW')
    await expectLabel('Smart')
    expect(await readSpeed()).toBeUndefined()
    await model.click()
    await page.getByRole('menuitem').first().waitFor()
    expect(await speed.count()).toBe(0)
    await capture('composer-withdrawn-en-dark')
    expect(errors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await host.close()
    }
  }
})

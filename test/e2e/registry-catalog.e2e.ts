import type { AcpAgentConfig } from '../../src/contract/agent-config.ts'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { required } from './required.ts'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { it, expect, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { expectCatalogMenuFits } from './catalog-menu.helpers.ts'
import { backToPluginList, manageAgent, openAcpPluginDetail, openNativeSettings } from './plugin-panel.helpers.ts'

it('focuses the invalid executable and explains where to put arguments in both narrow-screen locales', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const detail = await openAcpPluginDetail(page)
    await page.setViewportSize({ width: 390, height: 844 })
    for (const [locale, add, settings, save, cancel, error] of [
      ['en', 'Add Agent', 'Connection settings', 'Save', 'Cancel', 'Enter each argument on its own line in Arguments.'],
      ['zh', '添加 Agent', '连接设置', '保存', '取消', '在“启动参数”中每行填写一个参数。'],
    ] as const) {
      await host.ctx.settings.replace('locale', { preference: locale })
      await detail.getByRole('button', { name: add, exact: true }).click()
      await page
        .getByRole('menuitem', { name: /^Codex/ })
        .first()
        .click()
      const advanced = detail.getByRole('button', { name: settings, exact: true })
      const executable = detail.locator('#dsh-acp-new-command')
      await advanced.click()
      await executable.fill('my-agent --acp')
      await advanced.click()
      await detail.getByRole('button', { name: save, exact: true }).click()
      await expect.poll(() => executable.evaluate((node) => node === document.activeElement)).toBe(true)
      expect(await advanced.getAttribute('aria-expanded')).toBe('true')
      expect(await executable.getAttribute('aria-invalid')).toBe('true')
      const description = required(await executable.getAttribute('aria-describedby'))
      expect(await detail.locator(`[id="${description}"]`).innerText()).toContain(error)
      const box = required(await executable.boundingBox())
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.y + box.height).toBeLessThanOrEqual(844)
      if (process.env.DSH_E2E_SCREENSHOTS) {
        mkdirSync(process.env.DSH_E2E_SCREENSHOTS, { recursive: true })
        await page.screenshot({
          path: join(process.env.DSH_E2E_SCREENSHOTS, `command-error-390-${locale}.png`),
          animations: 'disabled',
        })
      }
      await executable.fill('/opt/My Agent/bin/agent')
      await expect.poll(() => executable.getAttribute('aria-invalid')).toBe(null)
      await detail.getByRole('button', { name: cancel, exact: true }).click()
    }
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('adds catalog presets, preserves edited defaults, and runs a generic Agent through native UI', async () => {
  const host = await launchAdapterWorld()
  let browser!: TestBrowser
  try {
    for (const [language, path, help] of [
      ['en-US', 'docs/plugin-detail.en.md', 'Connect an Agent'],
      ['zh-CN', 'docs/plugin-detail.md', '连接 Agent'],
    ] as const) {
      const document = await host.ctx.pluginManager.readBundleDetail('@zaimokuza/dsh-acp-adapter', language)
      expect(document).toMatchObject({ status: 'found', origin: 'locale', path })
      if (document.status === 'found') expect(document.markdown).toContain(`[${help}](`)
    }
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    let detail = await openAcpPluginDetail(page)
    const health = vi.spyOn(host.ctx.get('dshAcp') as AcpRemoteService, 'health')
    // The Host also discovers models in the background. Count only checks requested by the panel.
    const checkedAgents = () => health.mock.calls.flatMap(([request]) => (request?.recheck ? [request.agentId] : []))
    await detail.getByRole('link', { name: 'Connect an Agent', exact: true }).waitFor()
    await detail
      .getByText('Install the Agent CLI on the computer running DSH and sign in if required.', { exact: true })
      .waitFor()
    const addButton = detail.getByRole('button', { name: 'Add Agent', exact: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    // A fresh user can reach the primary task without scrolling past repository docs.
    const addBounds = required(await addButton.boundingBox(), 'Add Agent bounds')
    expect(addBounds.y).toBeGreaterThanOrEqual(0)
    expect(addBounds.y + addBounds.height).toBeLessThanOrEqual(844)
    mkdirSync(join(root, '.local/registry-ui'), { recursive: true })
    await page.screenshot({ path: join(root, '.local/registry-ui/get-started-390-en.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 1680, height: 1000 })
    await addButton.click()
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await expectCatalogMenuFits(menu)
    expect(await menu.locator('[data-acp-catalog-name]').allTextContents()).toEqual(['Codex', 'Google Antigravity'])
    expect(await menu.getByRole('searchbox').count()).toBe(0)
    await menu.getByRole('menuitem', { name: 'Google Antigravity', exact: true }).click()
    const guide = detail.getByRole('link', { name: 'View installation guide', exact: true })
    const select = async (name: RegExp) => {
      await addButton.click()
      await page.getByRole('menuitem', { name }).click()
    }
    const agyGuideUrl = 'https://antigravity.google/docs/cli/acp'
    expect(await guide.getAttribute('href')).toBe(agyGuideUrl)
    expect(await guide.getAttribute('target')).toBe('_blank')
    expect(await guide.getAttribute('rel')).toBe('noopener noreferrer')
    // Exercise native link activation without contacting the vendor during UI regression.
    await page.context().route(agyGuideUrl, (route) => route.fulfill({ contentType: 'text/plain', body: 'guide' }))
    const popupReady = page.context().waitForEvent('page')
    await guide.click()
    const popup = await popupReady
    await popup.waitForURL(agyGuideUrl)
    await popup.close()
    await page.context().unroute(agyGuideUrl)
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    const agyCommand = detail.getByLabel('Executable', { exact: true })
    expect(await agyCommand.inputValue()).toBe('agy')
    expect(await detail.getByLabel('Arguments', { exact: true }).inputValue()).toBe('acp')
    await detail.getByText(/If sign-in is required.*agy acp --login/).waitFor()
    await agyCommand.fill('/opt/Agent Tools/agy')
    await detail
      .getByText(
        "If sign-in is required, run this in a terminal on the machine running the Agent: '/opt/Agent Tools/agy' acp --login",
        { exact: true },
      )
      .waitFor()
    await agyCommand.fill('agy_acp_server.par')
    expect(await detail.getByText(/acp --login/).count()).toBe(0)
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await select(/^Codex/)
    expect(await detail.getByLabel('Environment', { exact: true }).count()).toBe(0)
    expect(await detail.getByLabel('Login hint', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    await detail.getByText(/If sign-in is required.*codex login/).waitFor()
    await page.screenshot({ path: join(root, '.local/registry-ui/login-guidance-en.png'), fullPage: true })
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await select(/^Add manually$/)
    await detail.getByLabel('Display name', { exact: true }).fill('Manual test')
    await detail.getByRole('button', { name: 'Environment variables' }).click()
    await detail.getByLabel('ID', { exact: true }).fill('my-fast')
    await detail.getByLabel('Executable', { exact: true }).fill(process.execPath)
    await detail.getByLabel('Arguments', { exact: true }).fill(join(root, 'test/mock-agent/mock-agent.ts'))
    await detail
      .getByLabel('Environment', { exact: true })
      .fill(`HOME=${host.workspaceCwd}\nFAST_AGENT_MODEL=my-choice\nMOCK_SCENARIO=regression`)
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'Saved' }).waitFor()
    await detail
      .locator('[data-dsh-acp-agent="my-fast"]')
      .getByText('Connection check passed', { exact: true })
      .waitFor()
    expect(checkedAgents()).toEqual(['my-fast'])
    const saved = (
      host.ctx.settings.describe().find((row) => row.ns === 'dsh-acp-adapter')?.value as {
        agents: Record<string, AcpAgentConfig>
      }
    ).agents['my-fast']
    expect(saved.runtime).toBeUndefined()
    expect(saved.catalogId).toBeUndefined()
    expect(saved.env.FAST_AGENT_MODEL).toBe('my-choice')
    await manageAgent(detail, 'Edit')
    expect(await detail.getByLabel('Environment', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: /^Environment variables(?: \(\d+\))?$/ }).click()
    expect(await detail.getByLabel('Environment', { exact: true }).inputValue()).toContain('FAST_AGENT_MODEL=my-choice')
    expect(await detail.getByLabel('Arguments', { exact: true }).inputValue()).toBe(
      join(root, 'test/mock-agent/mock-agent.ts'),
    )
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await backToPluginList(detail)
    const settings = await openNativeSettings(page)
    await settings.getByRole('button', { name: 'General', exact: true }).click()
    await settings.getByRole('button', { name: 'English', exact: true }).click()
    await page.getByRole('menuitem', { name: '中文', exact: true }).click()
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    detail = await openAcpPluginDetail(page, 'zh')
    await detail.getByRole('link', { name: '连接 Agent', exact: true }).waitFor()
    expect(await detail.getByText('在运行 DSH 的电脑上安装 Agent CLI，按需登录。', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: '添加 Agent', exact: true }).click()
    await expect
      .poll(() => menu.locator('[data-acp-catalog-name]').allTextContents())
      .toEqual(['Codex', 'Google Antigravity'])
    await page.getByRole('menuitem', { name: 'Google Antigravity', exact: true }).click()
    expect(await detail.getByRole('link', { name: '查看安装指南', exact: true }).getAttribute('href')).toBe(agyGuideUrl)
    await page.setViewportSize({ width: 390, height: 844 })
    await detail.getByRole('button', { name: '连接设置', exact: true }).click()
    const login = detail.getByText(/如需登录.*agy acp --login/)
    await login.scrollIntoViewIfNeeded()
    const bounds = required(await login.boundingBox(), 'Chinese CLI sign-in hint')
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
    await page.screenshot({ path: join(root, '.local/registry-ui/antigravity-390-zh.png'), animations: 'disabled' })
    const cacheKey = 'baf3119c'.repeat(8)
    const longCommand = join(host.workspaceCwd, cacheKey, 'agy')
    await detail.getByLabel('可执行命令', { exact: true }).fill(longCommand)
    const longLogin = detail.getByText(/如需登录/).filter({ hasText: cacheKey })
    expect(await longLogin.textContent()).toContain('acp --login')
    expect(await longLogin.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    const launchError = detail.getByRole('alert').filter({ hasText: cacheKey })
    await launchError.waitFor()
    await detail.getByRole('button', { name: '修改命令', exact: true }).click()
    expect(await detail.getByLabel('可执行命令', { exact: true }).inputValue()).toBe(longCommand)
    await detail.getByRole('button', { name: '取消', exact: true }).click()
    expect(await launchError.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await page.setViewportSize({ width: 1680, height: 1000 })
    const authFile = join(host.workspaceCwd, 'manual-login-state')
    writeFileSync(authFile, 'signed-out')
    await detail.getByRole('button', { name: '添加 Agent', exact: true }).click()
    await page.getByRole('menuitem', { name: '手动添加', exact: true }).click()
    await detail.getByLabel('ID', { exact: true }).fill('manual-agent')
    await detail.getByLabel('显示名称', { exact: true }).fill('Manual Agent')
    await detail.getByLabel('可执行命令', { exact: true }).fill(process.execPath)
    await detail.getByLabel('启动参数', { exact: true }).fill(join(root, 'test/mock-agent/probe-refresh-agent.ts'))
    await detail.getByRole('button', { name: '环境变量', exact: true }).click()
    await detail
      .getByLabel('环境变量', { exact: true })
      .fill(
        `HOME=${host.workspaceCwd}\nMOCK_PROBE_AUTH_FILE=${authFile}\nMOCK_PROBE_LOG_FILE=${join(host.workspaceCwd, 'manual-probe.jsonl')}`,
      )
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    const manual = detail.locator('[data-dsh-acp-agent="manual-agent"]')
    await manual.getByText('上次检查未通过', { exact: true }).waitFor()
    await manual.getByRole('alert').filter({ hasText: 'Agent 尚未登录' }).waitFor()
    expect(checkedAgents()).toEqual(['my-fast', 'antigravity-acp', 'manual-agent'])
    writeFileSync(authFile, 'authenticated')
    await manual.getByRole('button', { name: '重新检查', exact: true }).click()
    await manual.getByText('连接检查通过', { exact: true }).waitFor()
    expect(checkedAgents()).toEqual(['my-fast', 'antigravity-acp', 'manual-agent', 'manual-agent'])
    const signedOut = join(host.workspaceCwd, 'replacement-login-state')
    writeFileSync(signedOut, 'signed-out')
    await manageAgent(manual, '编辑')
    await detail.getByRole('button', { name: /^环境变量(?:（\d+）)?$/ }).click()
    const env = detail.getByLabel('环境变量', { exact: true })
    await env.fill((await env.inputValue()).replace(authFile, signedOut))
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    await manual.getByText('上次检查未通过', { exact: true }).waitFor()
    expect(await manual.getByText('连接检查通过', { exact: true }).count()).toBe(0)
    expect(checkedAgents()).toEqual(['my-fast', 'antigravity-acp', 'manual-agent', 'manual-agent', 'manual-agent'])
    await backToPluginList(detail, 'zh')
    const currentSettings = await openNativeSettings(page, 'zh')
    await currentSettings.getByRole('button', { name: '通用设置', exact: true }).click()
    await currentSettings.getByRole('button', { name: '中文', exact: true }).click()
    await page.getByRole('menuitem', { name: 'English', exact: true }).click()
    await page
      .getByRole('dialog', { name: 'Settings', exact: true })
      .getByRole('button', { name: 'Close', exact: true })
      .click()
    // Reload in English with the generic profile as the native default model.
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-my-fast', model: 'mock-model-a' })
    const chat = page
    await chat.reload()
    const settled = host.whenTurnSettled(30_000)
    await writeComposerDraft(chat, chat.locator('[data-composer-input]').first(), 'E2E_MESSAGE')
    await chat.getByRole('button', { name: 'Send message', exact: true }).click()
    const id = await settled
    expect(
      required(
        required(host.ctx.sessions.get(id))
          .snapshotEvents()
          .findLast((event) => event.type === 'turn/end'),
      ).data.reason.kind,
    ).toBe('completed')
    detail = await openAcpPluginDetail(page)
    await detail.getByRole('link', { name: 'Connect an Agent', exact: true }).waitFor()
    expect(
      await detail
        .getByText('Install the Agent CLI on the computer running DSH and sign in if required.', { exact: true })
        .count(),
    ).toBe(0)
    const profile = page.locator('[data-dsh-acp-agent="my-fast"]')
    await manageAgent(profile, 'Delete')
    await profile
      .getByText(/^Delete Agent ".+"\? It will be removed from the model menu\. Chat history is kept\.$/)
      .waitFor()
    expect(
      await profile
        .getByRole('button', { name: 'Cancel', exact: true })
        .evaluate((button) => button === button.ownerDocument.activeElement),
    ).toBe(true)
    await page.keyboard.press('Escape')
    expect(
      await profile
        .getByRole('button', { name: /^Manage / })
        .evaluate((button) => button === button.ownerDocument.activeElement),
    ).toBe(true)
    await page.keyboard.press('Enter')
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).press('Enter')
    await profile.getByRole('button', { name: 'Confirm deletion', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'Deleted' }).waitFor()
    await backToPluginList(detail)
    await page.getByRole('alert').filter({ hasText: 'Deleted' }).waitFor()
    expect(errors).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
})

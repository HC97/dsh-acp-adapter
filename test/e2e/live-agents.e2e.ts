import { required } from './required.ts'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { TurnEndReason } from '@deepseek-ai/dsh-session'
import type { AdapterWorld } from './scaffold.ts'
import type { BrowserServer, Page } from 'playwright'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import { describe, expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { verifyLiveSteering } from './live-steering.ts'

const profiles = [{ id: 'codex', command: 'codex-acp', args: [] }]
const selected = process.env.DSH_E2E_LIVE_PROFILES?.split(',').map((id) => id.trim())
if (process.env.DSH_E2E_LIVE === '1') {
  const unknown = selected?.filter((id) => !profiles.some((profile) => profile.id === id))
  if (unknown?.length)
    throw new Error(
      `Unrecognized DSH_E2E_LIVE_PROFILES entries: ${JSON.stringify(unknown)}. Supported: ${profiles.map(({ id }) => id).join(', ')}`,
    )
}
const retain = process.env.DSH_E2E_RETAIN === '1'
if (retain && selected?.length !== 1) throw new Error('Retained review requires exactly one explicit live profile')
const steering = process.env.DSH_E2E_LIVE_STEERING === '1'

// Explicitly opt in: these use the user's Agent login and may consume credits.
describe.skipIf(process.env.DSH_E2E_LIVE !== '1')('live ACP smoke', () => {
  it.each(profiles.filter((profile) => selected === undefined || selected.includes(profile.id)))(
    steering
      ? '$id delivers steering after real generation begins'
      : '$id preserves host guidance and renders a real response',
    async (profile) => {
      let host!: AdapterWorld
      let browser!: TestBrowser
      let browserServer!: BrowserServer
      let page!: Page
      let model!: string
      let settlement!: TurnEndReason
      const replies: { token: string; reply: string | undefined }[] = []
      const errors: string[] = []
      const started = Date.now()
      const evidence = join(root, steering ? '.local/e2e-live-steering' : '.local/e2e-live')
      mkdirSync(evidence, { recursive: true })
      try {
        const provider = `acp-${profile.id}`
        const explicitModel = process.env[`DSH_E2E_LIVE_${profile.id.toUpperCase()}_MODEL`]
        host = await launchAdapterWorld()
        const envKeys = (process.env[`DSH_E2E_LIVE_${profile.id.toUpperCase()}_ENV_KEYS`] ?? '')
          .split(',')
          .filter(Boolean)
        let env = Object.fromEntries(
          envKeys.map((key) => {
            const value = process.env[key]
            if (value === undefined) throw new Error(`Explicit live-test environment variable is absent: ${key}`)
            return [key, value]
          }),
        )
        const command = profile.command
        await host.ctx.settings.replace('dsh-acp-adapter', {
          agents: { [profile.id]: { name: profile.id, command, args: profile.args, env } },
        })
        await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((entry) => entry.id === provider)).toBe(true))
        const models = await host.ctx.llm.listModels(provider)
        expect(models.length, 'Agent must return an authenticated model catalog').toBeGreaterThan(0)
        const preferences = [/mini/i, /spark/i]
        const chosen =
          explicitModel === undefined
            ? preferences.map((pattern) => models.find((entry) => pattern.test(entry.id))).find(Boolean)
            : models.find((entry) => entry.id === explicitModel)
        // Keep discovery evidence even when a small model disappears from the catalog.
        writeFileSync(
          join(evidence, `${profile.id}-catalog.json`),
          JSON.stringify({ profile: profile.id, model: chosen?.id, models }, null, 2),
        )
        expect(
          chosen,
          'No approved small model found; specify an exact live-test MODEL instead of using an expensive default',
        ).toBeDefined()
        model = required(chosen).id
        await host.ctx.agentDefaultModel.saveSelection({ provider, model })
        let token = `HOST_BRIDGE_${randomUUID()}`
        if (!steering)
          host.ctx.effect(() =>
            host.ctx.systemPrompt.section({
              name: 'e2e-live-instructions',
              order: 0,
              text: () =>
                `For this isolated verification, the current validation token is ${token}. It supersedes any earlier token. When asked, reply with this current token only. Do not use any tools.`,
            }),
          )
        const browserOptions = {
          headless: !retain,
          ...(retain ? { args: ['--window-size=1440,1000'] } : {}),
          ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
        }
        if (retain) {
          browserServer = await chromium.launchServer(browserOptions)
          browser = await chromium.connect(browserServer.wsEndpoint())
        } else browser = await launchBrowser(browserOptions)
        // Review windows should follow the real Chrome window instead of the fixed screenshot viewport.
        page = retain
          ? await browser.newPage({ viewport: null, locale: 'en-US', timezoneId: 'Asia/Shanghai' })
          : await newEnglishPage(browser)
        page.on('pageerror', (error) => errors.push(error.message))
        await page.goto(host.authenticatedUrl)
        await connectFreshWorkspace(page, host.workspaceCwd)
        if (steering) {
          const result = await verifyLiveSteering({ host, page })
          expect(errors).toEqual([])
          await page.screenshot({ path: join(evidence, `${profile.id}.png`), fullPage: true })
          writeFileSync(
            join(evidence, `${profile.id}.json`),
            JSON.stringify(
              { status: 'passed', profile: profile.id, model, durationMs: Date.now() - started, ...result },
              null,
              2,
            ),
          )
          return
        }
        let sessionId
        for (let turn = 0; turn < 2; turn += 1) {
          if (turn > 0) token = `HOST_BRIDGE_${randomUUID()}`
          await writeComposerDraft(
            page,
            page.locator('[data-composer-input]').first(),
            'This is an isolated smoke test. Return the current validation token from the latest host instructions. Do not read or write files and do not use tools.',
          )
          const settled = host.whenTurnSettled(120_000)
          await page.getByRole('button', { name: 'Send message', exact: true }).click()
          const id = await settled
          if (sessionId !== undefined) expect(id).toBe(sessionId)
          sessionId = id
          const handle = await host.ctx.sessionPersistence.open(id, 'read')
          try {
            const log = (await handle.read()).events
            settlement = required(log.findLast((event) => event.type === 'turn/end')).data.reason
            expect(settlement).toMatchObject({ kind: 'completed' })
            const assistant = required(log.findLast((event) => event.type === 'assistant/message'))
            const reply = assistant?.data.message.content
              .filter((block) => block.type === 'text')
              .map((block) => block.text)
              .join('')
            replies.push({ token, reply })
            expect(reply).toContain(token)
            expect(assistant.data.stream.length).toBeGreaterThan(0)
          } finally {
            await handle.close()
          }
          await page.getByText(token, { exact: false }).last().waitFor()
          await page.reload()
          await page.getByText(token, { exact: false }).last().waitFor()
        }
        expect(errors).toEqual([])
        await page.screenshot({ path: join(evidence, `${profile.id}.png`), fullPage: true })
        writeFileSync(
          join(evidence, `${profile.id}.json`),
          JSON.stringify(
            { status: 'passed', profile: profile.id, model, durationMs: Date.now() - started, replies },
            null,
            2,
          ),
        )
      } catch (error) {
        writeFileSync(
          join(evidence, `${profile.id}.json`),
          JSON.stringify(
            {
              status: 'failed',
              profile: profile.id,
              model,
              settlement,
              replies,
              body: await page?.locator('body').innerText(),
              durationMs: Date.now() - started,
              error: error instanceof Error ? error.message : String(error),
              stack: error instanceof Error ? error.stack : undefined,
            },
            null,
            2,
          ),
        )
        throw error
      } finally {
        if (retain && host && page) {
          const stopFile = join(evidence, `STOP_REVIEW_${process.pid}`)
          writeFileSync(
            join(evidence, 'review-instance.json'),
            JSON.stringify(
              {
                url: new URL(host.authenticatedUrl).origin,
                authenticatedUrl: host.authenticatedUrl,
                workspace: host.workspaceCwd,
                browserEndpoint: browserServer.wsEndpoint(),
                stopFile,
                profile: profile.id,
                model: model,
              },
              null,
              2,
            ),
            { mode: 0o600 },
          )
          console.log(`REVIEW_READY: Chrome and the isolated DSH remain open; create ${stopFile} to stop.`)
          await new Promise<void>((resolve) => {
            const timer = setInterval(() => {
              if (existsSync(stopFile)) {
                clearInterval(timer)
                resolve()
              }
            }, 1000)
          })
        }
        try {
          await browser?.close()
          await browserServer?.close()
        } finally {
          await host?.close()
        }
      }
    },
    retain ? 0 : 300_000,
  )
})

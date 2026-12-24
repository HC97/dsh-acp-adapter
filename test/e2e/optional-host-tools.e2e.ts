import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Page } from 'playwright'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { OPTIONAL_TOOL_PLAN } from '../mock-agent/optional-tools-turn.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchOptionalToolWorld } from './optional-tool-world.ts'
import { required } from './required.ts'

const SEARCH_TOOLS = [
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
]
const TERMINAL_TOOLS = [
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_signal',
  'terminal_close',
  'terminal_list',
]

type OptionalWorld = Awaited<ReturnType<typeof launchOptionalToolWorld>>

async function bootstrap(world: OptionalWorld, page: Page, label: string): Promise<Agent> {
  await writeComposerDraft(
    page,
    page.locator('[data-composer-input]').first(),
    `${OPTIONAL_TOOL_PLAN}${JSON.stringify({ label, calls: [] })}`,
  )
  const settled = world.whenTurnSettled()
  void settled.catch(() => undefined)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  const resolved = await world.ctx.sessionController.resolveAgent(await settled)
  if ('error' in resolved) throw new Error(resolved.error.message)
  await expect
    .poll(() => page.locator('[data-conversation-session]').last().getAttribute('data-conversation-session'))
    .toBe(resolved.agent.id)
  return resolved.agent
}

/** Each target operation is approved through its real native UI.
 * This is an explicit user decision for an exact request, never a setup answerer. */
it.each([
  ['session-search', SEARCH_TOOLS],
  ['terminal-bundle', TERMINAL_TOOLS],
] as const)('keeps %s tools outside the ACP directory when enabled', async (bundle, tools) => {
  const world = await launchOptionalToolWorld([bundle])
  try {
    const owner = await world.create()
    const result = await world.run(owner, { label: bundle, calls: [] })
    const names = required(result.find((row) => row.kind === 'directory')).names
    expect(names).toContain('present')
    for (const tool of tools) expect(names).not.toContain(tool)
    expect(world.nativeCalls).toEqual([])
  } finally {
    await world.close()
  }
})

it('refreshes the followed Forge checkout after a native branch change only', async () => {
  // The Host strips indexed Git keys from shell children. Keep this empty, local fixture independent of the invoking Git process.
  vi.stubEnv('GIT_CONFIG_COUNT', '0')
  const world = await launchOptionalToolWorld(['forge-bundle']).catch((error: unknown) => {
    vi.unstubAllEnvs()
    throw error
  })
  let browser: TestBrowser | undefined
  const stop = new AbortController()
  try {
    // Linux remounts only the session workspace under /tmp. Keep .git
    // inside that directory and the scaffold's DSH home outside it.
    const workspace = 'workspace'
    execFileSync('git', ['init', '-q', '-b', 'baseline', workspace], { cwd: world.workspaceCwd })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd, workspace)
    const owner = await bootstrap(world, page, 'forge-bootstrap')
    const cwd = required(owner.session.header.cwd)
    expect(existsSync(join(cwd, '.git', 'HEAD'))).toBe(true)
    const panel: {
      follow(
        session: Agent['session'],
        signal: AbortSignal,
      ): AsyncIterable<{ checkout: { state: string; checkout?: { branch: string | null } } }>
      revisit(id: Agent['id'], signal: AbortSignal): Promise<void>
    } = world.ctx.get('forgePanel', false)
    let checkout: { state: string; branch: string | null | undefined } | undefined
    const following = (async () => {
      for await (const state of panel.follow(owner.session, stop.signal))
        checkout = { state: state.checkout.state, branch: state.checkout.checkout?.branch }
    })()
    try {
      await expect.poll(() => checkout, { timeout: 10_000 }).toEqual({ state: 'ready', branch: 'baseline' })
      const names = required(world.records('forge-bootstrap').find((row) => row.kind === 'directory')).names
      expect(names).not.toContain('bash')
      expect(names).not.toContain('pwsh')
      execFileSync('git', ['switch', '--orphan', 'acp-feature'], { cwd })
      expect(readFileSync(join(cwd, '.git', 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/acp-feature')
      await panel.revisit(owner.id, stop.signal)
      await expect.poll(() => checkout).toEqual({ state: 'ready', branch: 'acp-feature' })
    } finally {
      stop.abort()
      await following
    }
  } finally {
    vi.unstubAllEnvs()
    await browser?.close()
    await world.close()
  }
})

it('leaves PR and MR identity, duplicate discovery and dismissal to DSH', async () => {
  const world = await launchOptionalToolWorld(['forge-bundle'])
  try {
    // An unfollowed Session never opens a status poll. Replace only the
    // network lookup, retaining the real GitHub/GitLab URL codecs and store.
    type Repository = { forge: string }
    const forge: {
      findByHead(
        repository: Repository,
        branch: string,
        signal: AbortSignal,
      ): Promise<{ repository: Repository; number: number }[]>
    } = world.ctx.get('forge')
    const service: {
      discoverBranch(session: Agent['session'], remote: string, branch: string): Promise<void>
      changeRequests(session: Agent['session']): { url: string }[]
      dismiss(session: Agent['session'], url: string): void
    } = world.ctx.get('forgeSession')
    const lookup = vi
      .spyOn(forge, 'findByHead')
      .mockImplementation(async (repository, branch) => (branch === 'topic' ? [{ repository, number: 12 }] : []))
    for (const [remote, url] of [
      ['https://github.com/example/sample.git', 'https://github.com/example/sample/pull/12'],
      ['https://gitlab.com/example/sample.git', 'https://gitlab.com/example/sample/-/merge_requests/12'],
    ] as const) {
      const { session } = await world.create()
      const visible = () => service.changeRequests(session).map((entry) => entry.url)
      await service.discoverBranch(session, 'https://example.invalid/repo.git', 'topic')
      await service.discoverBranch(session, remote, 'unrelated')
      expect(visible()).toEqual([])
      await service.discoverBranch(session, remote, 'topic')
      await service.discoverBranch(session, remote, 'topic')
      expect(visible()).toEqual([url])
      service.dismiss(session, url)
      await service.discoverBranch(session, remote, 'topic')
      expect(visible()).toEqual([])
    }
    expect(lookup).toHaveBeenCalledTimes(8)
  } finally {
    await world.close()
  }
})

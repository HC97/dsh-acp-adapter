// One immutable tarball, a fresh published CLI and profile per supported release.
// No manual compatibility exemptions or links to checkout modules.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { DSH_HOSTS } from './dsh-target.ts'
import { checkInstall, parseArgs, redactGateOutput } from './install-gate.ts'
import { checkColdSession, seed } from './host-session.mjs'
import { adapter, digest, hostRoot, json, runHostPhase, startHost, trace } from './upgrade-host.mjs'

const script = fileURLToPath(import.meta.url)

async function checkBrowser(ctx) {
  const advertised = new URL(ctx.webApp.getAdvertisedUrl())
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', advertised.href, entries)
  const entry = entries.find(({ url }) => new URL(url).searchParams.has('token'))
  assert(entry, 'Missing Web launch entry')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(11000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.name))
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === advertised.origin ? route.continue() : route.abort(),
    )
    await page.goto(entry.url)
    await page.locator('[data-composer-input]').first().waitFor()
    const title = page.getByText('SWITCH_TEST_FIRST', { exact: true }).first()
    await title.click()
    await page.getByText('Accepted SWITCH_TEST_FIRST', { exact: true }).first().waitFor()
    await page.locator('[data-acp-agent-menu-trigger]:visible, [data-acp-agent-icon]:visible').first().waitFor()
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

async function worker(phase, directory, project) {
  const { ctx, shutdown } = await startHost(directory, project)
  try {
    assert(ctx.profileContext.startedBundles.includes(adapter))
    if (phase === 'seed') {
      await ctx.settings.mutate('ui-settings-general', [
        { op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' },
      ])
      await seed(ctx, directory)
      await checkBrowser(ctx)
    } else {
      await checkColdSession(ctx, directory, phase === 'resume', (events) => {
        const writes = events.filter((event) => event.type === 'todo/write')
        assert.equal(writes.length, phase === 'resume' ? 1 : 2)
        for (const { data } of writes) {
          assert.equal(data.todos.length, 1)
          assert.equal(data.todos[0].content, 'Check adapter')
          assert.equal(data.todos[0].status, 'pending')
        }
      })
    }
    console.log(JSON.stringify({ phase, host: json(join(hostRoot(project), 'package.json')).version }))
  } catch (error) {
    console.error(redactGateOutput(String(error.stack ?? error)))
    await shutdown.shutdown(1)
    throw error
  } finally {
    await shutdown.shutdown(0)
  }
}

function exercise(directory, project) {
  const patch = join(directory, 'home/profiles/web/cordis.patch.yml')
  const original = readFileSync(patch)
  mkdirSync(join(directory, 'workspace'))
  writeFileSync(join(directory, 'fault'), 'host-matrix')
  writeFileSync(
    join(directory, 'phase.patch.yml'),
    '- id: ui-plugin-manager\n  config:\n    registryProbeEnabled: false\n',
  )
  for (const phase of ['seed', 'resume', 'restart']) runHostPhase(script, phase, directory, project)
  assert.deepEqual(
    trace(directory)
      .filter((event) => event.method === 'session/prompt')
      .map((event) => event.supplementsChecked),
    [true, true],
  )
  // Remove the fixture settings before comparing stock composition on uninstall.
  writeFileSync(patch, original)
}

async function row(version, file, sha256) {
  const project = mkdtempSync(join(tmpdir(), 'dsh-acp-matrix-'))
  try {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ private: true, dependencies: { '@deepseek-ai/dsh': version } }),
    )
    execFileSync('pnpm', ['install', '--ignore-scripts', '--reporter=append-only'], {
      cwd: project,
      timeout: 300_000,
      shell: process.platform === 'win32',
    })
    const cli = hostRoot(project)
    const manifest = json(join(cli, 'package.json'))
    assert.equal(manifest.name, '@deepseek-ai/dsh')
    assert.equal(manifest.version, version)
    assert.equal(digest(file), sha256)
    await checkInstall(parseArgs(['--host-root', cli, '--tgz', file]), (directory) => {
      assert.equal(digest(join(directory, 'adapter.tgz')), sha256)
      exercise(directory, project)
    })
    assert.equal(digest(file), sha256)
    console.log('[matrix] passed', version, sha256)
  } finally {
    rmSync(project, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (process.argv[2] === '--worker') await worker(...process.argv.slice(3))
else {
  assert.equal(process.argv.length, 3, 'Usage: node scripts/test-dsh-matrix.mjs CANDIDATE.tgz')
  const file = resolve(process.argv[2])
  const sha256 = digest(file)
  // Synchronous package installs must not stall another row's bootstrap deadlines.
  const failures = []
  for (const version of DSH_HOSTS) {
    try {
      await row(version, file, sha256)
    } catch (cause) {
      failures.push(new Error('DSH ' + version, { cause }))
    }
  }
  if (failures.length) throw new AggregateError(failures, 'DSH compatibility failed')
}

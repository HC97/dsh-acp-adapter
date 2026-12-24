import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadWorkflow } from '../support/workflows.ts'
import {
  createE2eShards,
  e2eInventory,
  E2E_SHARD_COUNT,
  nativeParityProfiles,
  NATIVE_PARITY_FILE,
  NATIVE_PARITY_PROFILES,
  selectE2eShard,
} from '../../scripts/e2e-shards.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const workflow = loadWorkflow('ci')
const manual = loadWorkflow('manual-checks')

describe('CI coverage and isolation', () => {
  it('uses a fixed offline Registry checkpoint across manual attempts with read-only permissions', () => {
    expect(manual.on.workflow_dispatch.inputs.registry_checkpoint).toMatchObject({ type: 'boolean', default: false })
    const job = manual.jobs['registry-checkpoint']
    expect(job.if).toBe("github.event_name == 'workflow_dispatch' && inputs.registry_checkpoint")
    expect(job.permissions).toEqual({ contents: 'read', actions: 'read' })
    expect(job.needs).toBeUndefined()
    const action = (name: string) => job.steps.find((step: { uses?: string }) => step.uses?.startsWith(`${name}@`))
    const upload = action('actions/upload-artifact')
    expect(upload).toMatchObject({
      if: "steps.checkpoint.outputs.result != 'true'",
      with: { name: 'release-registry-snapshot', path: '.local/registry-release/', 'include-hidden-files': true },
    })
    expect(action('actions/download-artifact')).toMatchObject({
      if: "steps.checkpoint.outputs.result == 'true'",
      with: { name: upload.with.name, path: '.local/registry-release' },
    })
    expect(action('actions/github-script').with.script).toContain(
      "!checkpoint && process.env.GITHUB_RUN_ATTEMPT !== '1'",
    )
    const freeze = job.steps.find((step: { env?: { RESTORED?: string } }) => step.env?.RESTORED)
    expect(freeze.run).toContain('globalThis.fetch = () => { throw new Error')
    expect(freeze.run).toContain('node --import "$RUNNER_TEMP/offline.mjs" scripts/sync-release-registry.ts')
    expect(freeze.run).toContain('--require-frozen')
    expect(freeze.run).toContain('sha256sum -c "$RUNNER_TEMP/restored.sha256"')
  })

  it('runs full CI on PRs, main pushes and manual requests without duplicate feature pushes', () => {
    expect(workflow.on.push).toEqual({ branches: ['main'] })
    expect(workflow.on).toHaveProperty('pull_request', null)
    expect(workflow.on).toHaveProperty('workflow_dispatch', null)
    expect(workflow.concurrency).toEqual({
      group: 'ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': true,
    })
    expect(workflow.permissions).toEqual({ contents: 'read' })
    for (const [id, os] of Object.entries({ linux: 'ubuntu-24.04', macos: 'macos-26', windows: 'windows-2022' })) {
      const job = workflow.jobs[id]
      expect(job.name).toBe('DSH npm compatibility (' + os + ')')
      expect(job['runs-on']).toBe(os)
      expect(job.needs).toBeUndefined()
      expect(job.if).toBeUndefined()
      expect(job['continue-on-error']).toBeUndefined()
      expect(job.steps.some((s: { uses?: string }) => s.uses?.startsWith('actions/setup-node@'))).toBe(true)
      for (const step of job.steps) expect(step['continue-on-error']).toBeUndefined()
    }
    expect(loadWorkflow('publish').jobs.pack['runs-on']).toBe(workflow.jobs.macos['runs-on'])
    for (const job of [workflow.jobs.linux, workflow.jobs.macos]) {
      const commands = job.steps.map((step: { run?: string }) => step.run)
      expect(commands).toContain('pnpm ci:published')
      expect(commands).toContain('node scripts/check-ci-user.mjs')
      expect(job.steps.find((s: { id?: string }) => s.id === 'artifact').run).toContain('npm pack --ignore-scripts')
    }
    expect(workflow.jobs.linux.steps.some((s: { run?: string }) => s.run === 'pnpm format:check')).toBe(true)
    expect(JSON.stringify(workflow)).not.toContain('secrets.')
    expect(loadWorkflow('publish').concurrency['cancel-in-progress']).toBe(false)
  })

  it('limits manual checks to the offline Registry checkpoint', () => {
    const manual = loadWorkflow('manual-checks')
    expect(Object.keys(manual.on.workflow_dispatch.inputs)).toEqual(['registry_checkpoint'])
    expect(Object.keys(manual.jobs)).toEqual(['registry-checkpoint'])
    expect(JSON.stringify(loadWorkflow('ci'))).not.toMatch(/devin|WINDSURF_API_KEY/i)
  })
  it('keeps the existing required check and fails it when any independent runner does not succeed', () => {
    const shards = workflow.jobs['native-ui-shards']
    expect(shards.needs).toBeUndefined()
    expect(shards.if).toBeUndefined()
    expect(shards.strategy.matrix.shard).toEqual(Array.from({ length: E2E_SHARD_COUNT }, (_, i) => i + 1))
    expect(shards.strategy['fail-fast']).toBe(false)
    const evidence = shards.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'))
    expect(evidence.if).toBe('failure()')
    expect(evidence.with.name).toBe(
      'native-ui-failures-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}',
    )
    expect(shards.steps.filter((step: { run?: string }) => step.run === 'pnpm typecheck:e2e')).toMatchObject([
      { if: 'matrix.shard == 1' },
    ])
    const executions = shards.steps.filter((step: { run?: string }) => step.run?.includes('scripts/test-e2e.mjs'))
    expect(executions).toHaveLength(1)
    expect(executions[0].if).toBeUndefined()
    expect(executions[0].run).toBe(
      'node scripts/test-e2e.mjs --ci-shard "${{ matrix.shard }}/${{ strategy.job-total }}"',
    )
    const required = workflow.jobs['native-ui']
    for (const job of [shards, required]) {
      expect(job['continue-on-error']).toBeUndefined()
      for (const step of job.steps) expect(step['continue-on-error']).toBeUndefined()
    }
    expect(required.name).toBe('Native UI parity (exact source scaffold)')
    expect(required.needs).toBe('native-ui-shards')
    expect(required.if).toBe('always()')
    expect(required.steps[0].env.SHARD_RESULT).toBe('${{ needs.native-ui-shards.result }}')
    expect(required.steps[0].run).toBe('test "$SHARD_RESULT" = success')
    const config = readFileSync(new URL('../../test/e2e/vitest.config.mjs', import.meta.url), 'utf8')
    expect(config).toContain('fileParallelism: false')
    expect(config).toContain('retry: 0')
  })

  it('runs the non-optional published Host matrix against one CI artifact', () => {
    const steps = workflow.jobs.macos.steps
    const row = steps.find((s: { run?: string }) => s.run?.includes('node scripts/test-dsh-matrix.mjs'))
    expect(row.if).toBeUndefined()
    expect(row.run).toContain('pnpm exec playwright-core install --only-shell chromium')
    expect(row.run).toContain('node scripts/test-dsh-matrix.mjs "${{ steps.artifact.outputs.tarball }}"')
    expect(row).not.toHaveProperty('continue-on-error')
  })

  it('caches only dependency content and browser binaries, keyed by lock and toolchain', () => {
    for (const job of [
      workflow.jobs.linux,
      workflow.jobs.macos,
      workflow.jobs['native-ui-shards'],
      workflow.jobs['install-transferred-tarball'],
    ]) {
      const caches = job.steps.filter((step: { uses?: string }) => step.uses?.startsWith('actions/cache@'))
      expect(caches.length).toBeGreaterThan(0)
      for (const cache of caches) {
        expect(cache.with.path).toMatch(
          /^(?:\$\{\{ runner.temp \}\}\/pnpm-store-(?:host|plugin)|~\/\.cache\/ms-playwright)$/,
        )
        expect(cache.with.key).toContain(
          '${{ runner.os }}-${{ runner.arch }}-node${{ steps.node.outputs.node-version }}',
        )
        expect(cache.with.key).toContain('hashFiles(')
        expect(cache.with).not.toHaveProperty('restore-keys')
      }
    }
    const installGate = readFileSync(new URL('../../scripts/install-gate.ts', import.meta.url), 'utf8')
    expect(installGate).toContain("npm_config_store_dir: join(tempRoot, 'pnpm-store')")
  })

  it('installs the frozen Windows upgrade baseline before both old readers run as the ordinary user', () => {
    const steps = workflow.jobs.windows.steps
    const baseline = steps.find((step: { with?: { path?: string } }) => step.with?.path === '.local/upgrade-baseline')
    expect(baseline.if).toBeUndefined()
    expect(baseline).toMatchObject({
      with: {
        ref: '94784c3e7193ee0ed3c3d42361a27d64d9f98ff1',
        'persist-credentials': false,
        'sparse-checkout-cone-mode': false,
        'sparse-checkout': '/package.json\n/pnpm-lock.yaml\n/pnpm-workspace.yaml\n',
      },
    })
    const ordinary = steps.findIndex((step: { run?: string }) => step.run === './scripts/run-windows-user-ci.ps1')
    expect(ordinary).toBeGreaterThan(steps.indexOf(baseline))
    const capture = steps.findIndex((step: { run?: string }) => step.run === 'node scripts/check-windows-capture.mjs')
    expect(capture).toBeGreaterThan(-1)
    expect(capture).toBeLessThan(ordinary)
    expect(steps[capture].if).toBeUndefined()
    expect(steps[ordinary].if).toBeUndefined()
    const script = readFileSync(new URL('../../scripts/windows-user-ci.ps1', import.meta.url), 'utf8')
    expect(script).toContain("Join-Path '.local/upgrade-baseline' $file")
    expect(script).toContain('pnpm@10.7.0')
    expect(script).toContain('Push-Location $releasedProject')
    const install = 'node $legacyPnpm install --frozen-lockfile --package-import-method=copy'
    expect(script).toContain(install)
    for (const command of [
      'verify-session-upgrade.mjs --windows-state (Join-Path $AuditRoot $previous[0].filename)',
      'verify-sidecar-upgrade.mjs (Join-Path $AuditRoot $baseline[0].filename)',
    ]) {
      const check = 'node scripts/' + command + ' $packed[0].filename $releasedProject'
      expect(script.indexOf(check)).toBeGreaterThan(script.indexOf(install))
    }
  })

  it('upgrades from the pinned release using the Linux tarball verified after transfer', () => {
    const installation = workflow.jobs['install-transferred-tarball']
    expect(installation.needs).toBe('linux')
    expect(installation.name).toBe('Install the verified CI tarball (Linux)')
    expect(installation.if).toBeUndefined()
    expect(installation['continue-on-error']).toBeUndefined()
    expect(workflow.jobs.linux.outputs).toEqual({
      'linux-attempt': '${{ steps.linux-package.outputs.attempt }}',
      'linux-sha256': '${{ steps.linux-package.outputs.sha256 }}',
    })
    const steps = installation.steps
    const download = steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/download-artifact@'))
    expect(download.with.name).toBe('npm-release-tarball-${{ github.run_id }}-${{ needs.linux.outputs.linux-attempt }}')
    const baseline = steps.find((step: { with?: { path?: string } }) => step.with?.path === '.local/upgrade-baseline')
    expect(baseline).toMatchObject({
      with: {
        ref: 'b760457d3e45d66bef82976c5b900c515b2fedea',
        'persist-credentials': false,
        'sparse-checkout-cone-mode': false,
        'sparse-checkout': '/package.json\n/pnpm-lock.yaml\n/pnpm-workspace.yaml\n',
      },
    })
    const verify = steps.find((step: { id?: string }) => step.id === 'verified')
    expect(verify.env.EXPECTED_SHA256).toBe('${{ needs.linux.outputs.linux-sha256 }}')
    expect(verify.run).toContain('sha256sum -c "$manifest"')
    const upgrade = steps.find((step: { run?: string }) => step.run?.includes('node scripts/verify-cli-upgrade.mjs'))
    expect(steps.indexOf(upgrade)).toBeGreaterThan(steps.indexOf(baseline))
    expect(upgrade.env.TARBALL).toBe('${{ steps.verified.outputs.tarball }}')
    expect(upgrade.run).toContain('cd "$baseline" && pnpm install --frozen-lockfile')
    expect(upgrade.run).toContain('@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5')
    expect(upgrade.run).toContain('node scripts/verify-cli-upgrade.mjs "$RUNNER_TEMP/$release" "$TARBALL" "$baseline"')
  })

  it.each([
    ['verify-session-upgrade.mjs', ['--windows-state'], '0.2.3-alpha.4'],
    ['verify-session-upgrade.mjs', [], '0.2.3-alpha.3'],
    ['verify-sidecar-upgrade.mjs', [], '0.2.3-alpha.4'],
    ['verify-cli-upgrade.mjs', [], '0.2.3-alpha.4'],
  ] as const)(
    'rejects an omitted or mismatched released project before unpacking in %s %j',
    (script, options, version) => {
      const run = (...args: string[]) => {
        const result = spawnSync(process.execPath, ['scripts/' + script, ...options, 'old.tgz', 'new.tgz', ...args], {
          cwd: root,
          encoding: 'utf8',
        })
        expect(result.status).toBe(1)
        return result.stderr
      }
      expect(run()).toContain('Expected RELEASED.tgz CANDIDATE.tgz RELEASED_PROJECT')
      expect(run(root)).toContain('Expected DSH ' + version + ' in ')
    },
  )

  it('covers every fixture once and every native parity profile once across all shards', () => {
    const files = e2eInventory(root)
    const shards = createE2eShards(files)
    expect(shards).toHaveLength(E2E_SHARD_COUNT)
    const ordinary = shards.flatMap((shard) => shard.files.filter((file) => file !== NATIVE_PARITY_FILE))
    expect(ordinary.sort()).toEqual(files.filter((file) => file !== NATIVE_PARITY_FILE).sort())
    expect(shards.flatMap((shard) => shard.nativeParityProfiles).sort()).toEqual([...NATIVE_PARITY_PROFILES].sort())
    for (const shard of shards) {
      expect(shard.files.length).toBeGreaterThan(0)
      expect(shard.files.includes(NATIVE_PARITY_FILE)).toBe(shard.nativeParityProfiles.length > 0)
    }
    expect(shards.filter((shard) => !shard.nativeParityProfiles.length)).toHaveLength(1)
    expect(createE2eShards([...files].reverse())).toEqual(shards)
    const added = 'test/e2e/future-regression.e2e.ts'
    expect(
      createE2eShards([...files, added])
        .flatMap((shard) => shard.files)
        .filter((file) => file === added),
    ).toHaveLength(1)
  })

  it('rejects an invalid inventory or shard instead of silently narrowing required coverage', () => {
    const files = e2eInventory(root)
    expect(() => createE2eShards([...files, files[0]!])).toThrow('unique files')
    expect(() => createE2eShards(files.filter((file) => file !== NATIVE_PARITY_FILE))).toThrow('native parity')
    expect(() => createE2eShards([NATIVE_PARITY_FILE])).toThrow('empty shard')
    for (const value of ['0/4', '5/4', '1/3', '1/4extra', '', '1'])
      expect(() => selectE2eShard(value, files)).toThrow('E2E shard')
    expect(selectE2eShard('4/4', files)).toEqual(createE2eShards(files)[3])
    expect(nativeParityProfiles(undefined)).toEqual([...NATIVE_PARITY_PROFILES])
    expect(nativeParityProfiles('generic,codex')).toEqual(['generic', 'codex'])
    for (const value of ['', 'generic,generic', 'unknown', 'generic,'])
      expect(() => nativeParityProfiles(value)).toThrow('nonempty, unique subset')
  })
})

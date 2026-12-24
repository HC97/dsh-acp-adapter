import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadWorkflow } from '../support/workflows.ts'

const root = new URL('../..', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
type Step = { id?: string; uses?: string; run?: string; if?: string; with?: Record<string, string> }
type Job = { uses?: string; steps?: Step[]; permissions?: Record<string, string> }

function verifyRelease(version: string, refType = 'tag', devDependencies = pkg.devDependencies) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-release-'))
  const output = join(directory, 'output')
  try {
    mkdirSync(join(directory, 'scripts'))
    for (const file of ['verify-release.ts', 'dsh-target.ts'])
      cpSync(new URL(`scripts/${file}`, root), join(directory, 'scripts', file))
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ ...pkg, version, devDependencies }))
    execFileSync(process.execPath, [join(directory, 'scripts/verify-release.ts')], {
      stdio: 'pipe',
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: `v${version}` },
    })
    return readFileSync(output, 'utf8')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('GitHub release contract', () => {
  it.each(['1.2.3-alpha.1', '1.2.3-rc.1', '1.2.3'])('packs version %s without a registry channel', (version) => {
    expect(verifyRelease(version)).toBe(`tarball=zaimokuza-dsh-acp-adapter-${version}.tgz\n`)
  })

  it('blocks local source dependencies from publishing', () => {
    expect(() =>
      verifyRelease(pkg.version, 'tag', { ...pkg.devDependencies, '@deepseek-ai/dsh-llm': 'link:../source' }),
    ).toThrow('has not passed the published-package lane')
  })

  it('rejects a branch ref even when its name resembles the expected tag', () => {
    expect(() => verifyRelease(pkg.version, 'branch')).toThrow('ref type: branch')
  })

  const workflow = loadWorkflow('publish')
  const { pack, 'github-release': release, 'registry-notification': notification } = workflow.jobs

  it('grants only the asset job write access and never publishes to npm', () => {
    expect(workflow.on.push).toEqual({ tags: ['v*'] })
    expect(workflow.on).toHaveProperty('workflow_dispatch')
    expect(workflow.permissions).toEqual({ contents: 'read', actions: 'read' })
    expect(workflow.jobs).not.toHaveProperty('publish')
    expect(pkg.private).toBe(true)
    expect(pkg.publishConfig).toBeUndefined()
    expect(JSON.stringify(workflow)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|npm publish|id-token|npm-publish/)
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/)
    const manager = pack.steps.find((s: Step) => s.uses?.startsWith('pnpm/action-setup@'))
    expect(manager).toBeDefined()
    expect(manager.with?.version).toBeUndefined()
    for (const job of Object.values<Job>(workflow.jobs)) {
      expect(job.permissions?.['id-token']).toBeUndefined()
      if (job !== release) expect(job.permissions?.contents).not.toBe('write')
      if (job !== notification) expect(job.permissions?.issues).not.toBe('write')
    }
  })

  it('pins external actions consistently across workflows', () => {
    const pins = new Map<string, string>()
    for (const file of readdirSync(new URL('.github/workflows/', root)).filter((name) => /\.ya?ml$/.test(name))) {
      const jobs = loadWorkflow(file).jobs
      for (const job of Object.values<Job>(jobs)) {
        for (const { uses } of [job, ...(job.steps ?? [])]) {
          if (!uses || uses.startsWith('./')) continue
          expect(uses, file).toMatch(/^[\w./-]+@[a-f0-9]{40}$/)
          const action = uses.split('@')[0]!
          expect(uses, file).toBe(pins.get(action) ?? uses)
          pins.set(action, uses)
        }
      }
    }
    expect(pins.has('actions/checkout')).toBe(true)
  })

  it('validates the tag, freezes the Registry and tests the exact packed artifact before upload', () => {
    const steps: Step[] = pack.steps
    const commands = steps.map((step) =>
      (step.run ?? '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n'),
    )
    const order = [
      'node scripts/verify-release.ts',
      "node scripts/sync-release-registry.ts --reuse ${{ steps.registry-checkpoint.outputs.result == 'true' && '--require-frozen' || '' }}",
      'pnpm install --frozen-lockfile',
      'npm pack --pack-destination dist/release',
      'node scripts/test-dsh-matrix.mjs "dist/release/${{ steps.release.outputs.tarball }}"',
    ]
    let previous = -1
    for (const command of order) {
      const index = commands.findIndex((run) => run.includes(command))
      expect(index, command).toBeGreaterThan(previous)
      expect(steps[index]?.if).toBeUndefined()
      expect(steps[index]).not.toHaveProperty('continue-on-error')
      previous = index
    }
    expect(pack.if).toBeUndefined()
    expect(pack['continue-on-error']).toBeUndefined()
    expect(pkg.scripts.prepack).toBe('pnpm run ci:published')
    expect(commands.filter((run) => run.includes('npm pack '))).toHaveLength(1)
    expect(commands.join('\n')).not.toMatch(/--ignore-scripts|pnpm (?:typecheck|test|build)/)
    const digest = steps.findIndex((step) => step.id === 'digest')
    expect(digest).toBeGreaterThan(0)
    expect(digest).toBeLessThan(previous)
    expect(steps[digest]?.run).toContain('shasum -a 256')
    const upload = steps.findIndex((step) => step.id === 'upload' && step.uses?.startsWith('actions/upload-artifact@'))
    expect(upload).toBeGreaterThan(previous)
    expect(steps[upload]?.with?.path).toBe('dist/release/${{ steps.release.outputs.tarball }}')
    expect(pack.outputs.sha256).toBe('${{ steps.digest.outputs.sha256 }}')
    expect(pack.outputs['artifact-id']).toBe('${{ steps.upload.outputs.artifact-id }}')
    expect(release.steps).toContainEqual(
      expect.objectContaining({
        uses: expect.stringMatching(/^actions\/download-artifact@/),
        with: { 'artifact-ids': '${{ needs.pack.outputs.artifact-id }}', 'merge-multiple': true, path: 'dist/release' },
      }),
    )
  })

  it('restores the frozen snapshot and keeps fallback reporting independent of publication', () => {
    expect(pack.steps.find((s: Step) => s.id === 'registry-checkpoint').with.script).toContain(
      "item.name === 'release-registry-snapshot'",
    )
    expect(pack.steps.find((s: Step) => s.uses?.startsWith('actions/download-artifact@'))).toMatchObject({
      if: "steps.registry-checkpoint.outputs.result == 'true'",
      with: { name: 'release-registry-snapshot', path: '.local/registry-release' },
    })
    expect(notification).toMatchObject({
      needs: 'pack',
      if: "always() && needs.pack.outputs.registry-status == 'fallback'",
      'continue-on-error': true,
      permissions: { issues: 'write' },
    })
  })

  it('publishes only the transferred artifact using the producer digest', () => {
    expect(release.needs).toBe('pack')
    expect(release.permissions).toEqual({ contents: 'write', actions: 'read' })
    const write = release.steps.find((s: Step) => s.run?.includes(' --write'))
    expect(write.run).toBe('node scripts/github-release.ts --tarball "$TARBALL" --sha256 "$EXPECTED_SHA256" --write')
    expect(write.env).toMatchObject({
      GH_TOKEN: '${{ github.token }}',
      EXPECTED_SHA256: '${{ needs.pack.outputs.sha256 }}',
      TARBALL: 'dist/release/${{ needs.pack.outputs.tarball }}',
    })
  })

  it('derives the exact UI host checkout from the manifest', () => {
    const steps: Step[] = loadWorkflow('ci').jobs['native-ui-shards'].steps
    expect(steps.find((s) => s.id === 'dsh-target')?.run).toContain(
      'import { DSH_SOURCE_TAG } from "./scripts/dsh-target.ts"',
    )
    expect(steps.find((s) => s.with?.repository === 'deepseek-ai/deepseek-harness')?.with?.ref).toBe(
      '${{ steps.dsh-target.outputs.tag }}',
    )
  })
})

import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'
import { dshTargets, DSH_HOSTS, DSH_SOURCE_TAG } from '../../scripts/dsh-target.ts'
import { hostVersionMismatch } from '../../src/host/composition/host-version.ts'

const baseline = '0.3.0-rc.4'
const pair = '0.3.0-rc.3 || 0.3.0-rc.4'
function manifest(range: string, source = baseline) {
  return {
    name: 'adapter',
    version: '1.2.0',
    engines: { dsh: range },
    devDependencies: { '@deepseek-ai/dsh': source },
  }
}

describe('DSH build and runtime compatibility', () => {
  it('derives one source tag independently of runtime ordering and adapter version', () => {
    expect(dshTargets(manifest(pair))).toEqual({ source: baseline, range: pair, hosts: ['0.3.0-rc.3', baseline] })
    expect(DSH_HOSTS).toContain(DSH_SOURCE_TAG.slice(5))
  })

  it.each(['', '*', '^0.3.0', '0.3.0-rc.3', pair + ' || ', pair + ' || ' + baseline, pair + ' || 0.3.0-rc.05'])(
    'rejects untestable or incomplete declarations %j',
    (range) => {
      expect(() => dshTargets(manifest(range))).toThrow(/engines.dsh/)
    },
  )
  it('rejects floating build inputs', () => {
    expect(() => dshTargets(manifest(pair, 'next'))).toThrow(/exact/)
  })
  it.each(['0.3.0-rc.2', '0.3.0-rc.3', baseline, baseline + '+local', '0.3.0-rc.5', '0.3.0'])(
    'agrees with the actual Host on %s',
    (version) => {
      for (const range of [pair, baseline, '>=0.2.0 <0.4.0']) {
        const pkg = manifest(range)
        expect(Boolean(hostVersionMismatch(pkg, version))).toBe(Boolean(evaluatePluginCompatibility(pkg, {}, version)))
      }
    },
  )
})

it('publishes a matrix that admits both supported RCs and rejects their neighbours without exemptions', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  expect(DSH_HOSTS).toEqual(['0.3.0-rc.3', '0.3.0-rc.4'])
  for (const version of DSH_HOSTS) expect(evaluatePluginCompatibility(pkg, {}, version)).toBeUndefined()
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.5', '0.3.0']) {
    expect(evaluatePluginCompatibility(pkg, {}, version)).toMatchObject({
      exempted: false,
      requirements: { 'engines.dsh': pair },
    })
  }
})

it('synchronizes only existing DSH peers, preserving exact build pins and other packages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-sync-'))
  try {
    const file = join(dir, 'package.json')
    const entry = join(dir, 'scripts/dsh-target.ts')
    mkdirSync(join(dir, 'scripts'))
    copyFileSync(new URL('../../scripts/dsh-target.ts', import.meta.url), entry)
    const fixture = {
      ...manifest(pair),
      type: 'module',
      peerDependencies: { '@deepseek-ai/dsh-session': baseline, react: '19.3.1', '@deepseek-ai/dshx': '1.0.0' },
    }
    writeFileSync(file, JSON.stringify(fixture))
    const sync = () => execFileSync(process.execPath, [entry, '--sync-peers'], { encoding: 'utf8' })
    expect(sync()).toContain('Updated 1')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      ...fixture,
      peerDependencies: { ...fixture.peerDependencies, '@deepseek-ai/dsh-session': pair },
    })
    expect(sync()).toContain('Updated 0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('retains dynamic Host lookups while keeping test fixtures out of optional peers', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  for (const name of ['tool-fs-search', 'tool-jobs']) {
    const id = '@deepseek-ai/dsh-' + name
    expect(pkg.devDependencies[id]).toBe(pkg.devDependencies['@deepseek-ai/dsh'])
    expect(pkg.peerDependencies[id]).toBeUndefined()
    expect(pkg.peerDependenciesMeta[id]).toBeUndefined()
  }
  for (const name of ['subprocess-local', 'tool-fs']) {
    const id = '@deepseek-ai/dsh-' + name
    expect(pkg.peerDependencies[id]).toBe(pkg.engines.dsh)
    expect(pkg.peerDependenciesMeta[id]?.optional).toBe(true)
  }
})

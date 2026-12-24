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

it('publishes a matrix that admits both supported RCs and rejects their neighbours without exemptions', async () => {
  const { readFileSync } = await import('node:fs')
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

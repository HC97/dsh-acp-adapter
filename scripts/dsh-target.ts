import { readFileSync, writeFileSync } from 'node:fs'

// CI reads this file before installing packages. Every declared Host must have
// an installable matrix row, so accept an explicit union of release pins only.
const number = '(?:0|[1-9]\\d*)'
const identifier = `(?:${number}|[0-9a-zA-Z-]*[a-zA-Z-][0-9a-zA-Z-]*)`
const release = new RegExp(`^${number}\\.${number}\\.${number}(?:-${identifier}(?:\\.${identifier})*)?$`)

export function dshTargets(manifest: { devDependencies?: Record<string, unknown>; engines?: { dsh?: unknown } }) {
  const source = manifest.devDependencies?.['@deepseek-ai/dsh']
  const range = manifest.engines?.dsh
  if (typeof source !== 'string' || !release.test(source))
    throw new Error('Pin one exact @deepseek-ai/dsh development version')
  if (typeof range !== 'string') throw new Error('Missing engines.dsh')
  const hosts = range.split('||').map((v) => v.trim())
  if (hosts.some((v) => !release.test(v)) || new Set(hosts).size !== hosts.length)
    throw new Error('engines.dsh must list distinct tested DSH releases separated by ||')
  if (!hosts.includes(source)) throw new Error('engines.dsh must include the development Host')
  return { source, range, hosts: Object.freeze(hosts) }
}

export const isDsh = (name: string) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')

const path = new URL('../package.json', import.meta.url)
const manifest = JSON.parse(readFileSync(path, 'utf8'))
const target = dshTargets(manifest)
export const DSH_SOURCE_VERSION = target.source
export const DSH_SOURCE_TAG = `dsh-v${DSH_SOURCE_VERSION}`
export const DSH_COMPAT_RANGE = target.range
export const DSH_HOSTS = target.hosts

/** npm requires a literal range on each peer. Never infer peer membership from the development graph. */
export function dshPeerChanges(peers: Record<string, string>, range: string) {
  return Object.keys(peers).filter((name) => isDsh(name) && peers[name] !== range)
}

if (import.meta.main && process.argv[2] === '--sync-peers') {
  const changes = dshPeerChanges(manifest.peerDependencies, target.range)
  for (const name of changes) manifest.peerDependencies[name] = target.range
  if (changes.length) writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
  console.log(`Updated ${changes.length} DSH peer ranges`)
}

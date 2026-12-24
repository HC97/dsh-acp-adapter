#!/usr/bin/env node
/** Accept only a version tag for this adapter. No registry publication. */
import { appendFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DSH_COMPAT_RANGE, DSH_SOURCE_VERSION, isDsh } from './dsh-target.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as typeof import('../package.json')
const version = String(pkg.version ?? '')
const refType = process.env.GITHUB_REF_TYPE

function exactHeadTag() {
  try {
    return execFileSync('git', ['describe', '--tags', '--exact-match', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return undefined
  }
}

const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? exactHeadTag()

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`package.json version 不是可发布的 SemVer: ${version || '<empty>'}`)
}
if (refType !== undefined && refType !== 'tag') {
  throw new Error(`发布工作流必须从 Git tag 运行，当前 ref type: ${refType}`)
}

const expectedTag = `v${version}`
if (tag !== expectedTag) {
  throw new Error(`发布 tag 必须等于 ${expectedTag}，当前值: ${tag ?? '<missing>'}`)
}

const hostDevDependencies = Object.entries(pkg.devDependencies ?? {}).filter(([name]) => isDsh(name))
if (
  hostDevDependencies.length === 0 ||
  hostDevDependencies.some(([, version]) => version !== DSH_SOURCE_VERSION) ||
  Object.values(pkg.devDependencies ?? {}).some((version) => /^(?:link:|file:|workspace:)/.test(version))
) {
  throw new Error(
    `Release target ${DSH_SOURCE_VERSION} has not passed the published-package lane; finish the published development dependency migration before publishing`,
  )
}

const tarball = `${String(pkg.name).replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`
const output = process.env.GITHUB_OUTPUT
if (output) {
  appendFileSync(output, `tarball=${tarball}\n`)
}

console.log(`[release] DSH build ${DSH_SOURCE_VERSION}, supported ${DSH_COMPAT_RANGE}`)
console.log(`[release] ${expectedTag} GitHub Release tarball=${tarball}`)

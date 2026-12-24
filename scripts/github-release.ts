#!/usr/bin/env node
/** Publish the exact package tested by the build job, without a registry or tag writes. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const repository = 'HC97/dsh-acp-adapter'
const packageName = '@zaimokuza/dsh-acp-adapter'
export type Github = <T>(endpoint: string, body?: Record<string, unknown>, jq?: string) => T
export interface ReleaseAsset {
  id: number
  name: string
}
export interface ReleaseAssetIO {
  list(releaseId: number): Promise<ReleaseAsset[]>
  download(tag: string, asset: ReleaseAsset): Promise<Uint8Array>
  upload(tag: string, path: string): Promise<void>
}
type Manifest = { name: string; version: string; engines: { dsh: string } }
type Release = { id: number; tag_name: string; body: string; draft: boolean; prerelease: boolean; html_url: string }
type Read = <T>(endpoint: string) => T
type Git = (...args: string[]) => string
const root = dirname(dirname(fileURLToPath(import.meta.url)))

export function npmTarballFilename(name: string, version: string) {
  return `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`
}

export function assertMainCi(sha: string, read: Read) {
  type Run = { head_branch: string; head_sha: string; event: string; status: string; conclusion: string }
  const run = read<{ workflow_runs: Run[] }>(
    `actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`,
  ).workflow_runs[0]
  assert(
    run?.head_sha === sha &&
      run.head_branch === 'main' &&
      run.event === 'push' &&
      run.status === 'completed' &&
      run.conclusion === 'success',
    'Missing successful main push CI for the release commit',
  )
}

export function assertRemoteTagMatchesLocal(ref: string, sha: string, github: Github) {
  const remote = github<{ sha: string }>(`commits/${ref}`, undefined, '{sha: .sha}')
  assert(remote?.sha === sha, 'Local and remote tag commits differ')
}

export function verifyTarget(env: NodeJS.ProcessEnv, tag: string, git: Git, github: Github) {
  const ref = `refs/tags/${tag}`
  assert(
    env.GITHUB_REPOSITORY === repository && env.GITHUB_REF_TYPE === 'tag' && env.GITHUB_REF === ref,
    'Wrong repository or tag ref',
  )
  assert(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? ''), 'Missing event SHA')
  const sha = git('rev-parse', 'HEAD')
  assert(
    sha === git('rev-parse', ref + '^{commit}') && sha === git('rev-parse', env.GITHUB_SHA + '^{commit}'),
    'Tag, event and checkout differ',
  )
  git('merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main')
  assertRemoteTagMatchesLocal(ref, sha, github)
  assertMainCi(sha, github)
  return sha
}

export function verifyPackage(tag: string, source: Manifest, path: string, expected: string) {
  assert(
    /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag) && tag === 'v' + source.version && source.name === packageName,
    'Tag/package version mismatch',
  )
  const name = npmTarballFilename(source.name, source.version)
  assert(basename(path) === name, `CI tarball filename must be ${name}`)
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
  assert(hash === expected, 'SHA-256 does not match the tested package')
  const packed = JSON.parse(execFileSync('tar', ['-xOzf', resolve(path), 'package/package.json'], { encoding: 'utf8' }))
  assert(
    packed.name === source.name && packed.version === source.version && packed.engines?.dsh === source.engines.dsh,
    'Packed manifest does not match the source',
  )
  return { name, hash, checksum: `${hash}  ${name}\n` }
}

export function changelogSection(changelog: string, version: string) {
  const section = changelog
    .replaceAll('\r\n', '\n')
    .split(/^## /m)
    .slice(1)
    .find((part) => part.split('\n')[0]?.trim() === version)
  assert(
    section && section.includes('\n') && section.slice(section.indexOf('\n') + 1).trim(),
    'Missing release notes for this version',
  )
  return section.slice(section.indexOf('\n') + 1).trim()
}

export function renderNotes(source: Manifest, sha: string, hash: string, changes: string) {
  const name = npmTarballFilename(source.name, source.version)
  return [
    changes,
    '### 安装与校验 / Installation and verification',
    'DSH ' + source.engines.dsh,
    '请下载下方的安装包和校验文件，在下载目录校验后安装。',
    'Download both assets and verify the package in the download directory before installing.',
    '```sh\nshasum -a 256 -c ' +
      name +
      '.sha256 &&\n  dsh plugin --profile web add ./' +
      name +
      ' --save-exact --ignore-scripts\n```',
    'SHA-256 `' + hash + '`',
    `[源提交 / Source commit](https://github.com/${repository}/commit/${sha})`,
  ].join('\n\n')
}

export async function ensureReleaseTarball(
  tag: string,
  id: number,
  path: string,
  name: string,
  io: ReleaseAssetIO,
  allowUpload = true,
) {
  const bytes = readFileSync(path)
  const find = async () => {
    const matches = (await io.list(id)).filter((x) => x.name === name)
    assert(matches.length <= 1, 'Duplicate release asset ' + name)
    return matches[0]
  }
  let asset = await find()
  const existing = !!asset
  if (!asset) {
    assert(allowUpload, 'Missing published asset ' + name)
    await io.upload(tag, path)
    asset = await find()
    assert(asset, 'GitHub Release upload did not create ' + name)
  }
  assert(
    Buffer.from(await io.download(tag, asset)).equals(bytes),
    existing ? 'Existing asset differs from local bytes: ' + name : 'Uploaded asset failed byte verification: ' + name,
  )
  return asset.id
}

function pages<T>(github: Github, endpoint: string) {
  const rows: T[] = []
  for (let page = 1; page <= 100; page++) {
    const batch = github<T[]>(`${endpoint}?per_page=100&page=${page}`)
    rows.push(...batch)
    if (batch.length < 100) return rows
  }
  throw Error('Pagination limit reached')
}

export async function publishRelease(
  tag: string,
  body: string,
  path: string,
  sha: string,
  github: Github,
  io: ReleaseAssetIO,
) {
  const ref = 'refs/tags/' + tag
  assertRemoteTagMatchesLocal(ref, sha, github)
  const matches = pages<Release>(github, 'releases').filter((r) => r.tag_name === tag)
  assert(matches.length <= 1, 'Ambiguous release tag')
  const release =
    matches[0] ??
    github<Release>('releases', {
      tag_name: tag,
      target_commitish: sha,
      name: tag,
      body,
      draft: true,
      prerelease: tag.includes('-'),
    })
  assert(
    release.id && release.tag_name === tag && release.prerelease === tag.includes('-'),
    'Release identity mismatch',
  )
  const files = [path, path + '.sha256']
  if (release.draft) {
    assert(release.body?.replaceAll('\r\n', '\n').trim() === body.trim(), 'Existing draft differs from this release')
    const existing = await io.list(release.id)
    assert(
      existing.every((a) => files.some((f) => basename(f) === a.name)),
      'Unexpected asset in draft',
    )
    for (const f of files)
      if (existing.some((a) => a.name === basename(f)))
        await ensureReleaseTarball(tag, release.id, f, basename(f), io, false)
  }
  const checked = new Map<string, number>()
  for (const f of files)
    checked.set(basename(f), await ensureReleaseTarball(tag, release.id, f, basename(f), io, release.draft))
  if (!release.draft) return release.html_url
  assertRemoteTagMatchesLocal(ref, sha, github)
  // A human can edit a draft while the workflow is uploading assets.
  const fresh = github<Release & { assets: ReleaseAsset[] }>('releases/' + release.id)
  assert(
    fresh.id === release.id &&
      fresh.draft &&
      fresh.tag_name === tag &&
      fresh.prerelease === release.prerelease &&
      fresh.body?.replaceAll('\r\n', '\n').trim() === body.trim(),
    'Draft changed before publication',
  )
  assert(
    fresh.assets.length === checked.size &&
      fresh.assets.every((asset) => checked.get(asset.name) === asset.id && checked.delete(asset.name)),
    'Draft assets changed before publication',
  )
  const published = github<Release>('releases/' + release.id, { draft: false })
  assert(published.id === release.id && !published.draft && published.tag_name === tag, 'Publishing failed')
  return published.html_url
}

function gh(args: string[]) {
  return execFileSync('gh', args, {
    cwd: root,
    timeout: 90000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}
const github: Github = (endpoint, body, jq) => {
  const args = ['api', 'repos/' + repository + '/' + endpoint]
  if (body) args.push('--method', endpoint === 'releases' ? 'POST' : 'PATCH', '--input', '-')
  if (jq) args.push('--jq', jq)
  return JSON.parse(
    execFileSync('gh', args, {
      cwd: root,
      input: body ? JSON.stringify(body) : '',
      encoding: 'utf8',
      timeout: 90000,
      maxBuffer: 32 * 1024 * 1024,
    }),
  )
}
const assets: ReleaseAssetIO = {
  list: async (id) => pages<ReleaseAsset>(github, `releases/${id}/assets`),
  download: async (_, asset) =>
    gh(['api', `repos/${repository}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream']),
  upload: async (tag, file) => {
    gh(['release', 'upload', tag, file, '--repo', repository])
  },
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      tag: { type: 'string' },
      tarball: { type: 'string' },
      sha256: { type: 'string' },
      write: { type: 'boolean' },
    },
  })
  const tag = values.tag ?? process.env.GITHUB_REF_NAME ?? ''
  const git: Git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const source: Manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert(values.tarball && values.sha256, 'Supply --tarball and --sha256')
  const file = resolve(values.tarball)
  const { hash, checksum } = verifyPackage(tag, source, file, values.sha256)
  const sha = values.write ? verifyTarget(process.env, tag, git, github) : git('rev-parse', 'HEAD')
  const body = renderNotes(
    source,
    sha,
    hash,
    changelogSection(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), source.version),
  )
  const directory = join(root, '.local', 'releases')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, tag + '.md'), body)
  writeFileSync(file + '.sha256', checksum)
  if (values.write) console.log(await publishRelease(tag, body, file, sha, github, assets))
}

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  assertRemoteTagMatchesLocal,
  verifyTarget,
  verifyPackage,
  changelogSection,
  ensureReleaseTarball,
  npmTarballFilename,
  renderNotes,
  publishRelease,
  repository,
} from '../../scripts/github-release.ts'
import type { Github, ReleaseAssetIO } from '../../scripts/github-release.ts'

const name = '@zaimokuza/dsh-acp-adapter'
const version = '1.2.3-alpha.2'
const tag = `v${version}`
const sha = '1234567890abcdef'
const tarball = Buffer.from('exact CI artifact')
const manifest = { name, version, engines: { dsh: '0.3.0-rc.3 || 0.3.0-rc.4' } }
function assetFixture(initial: { id: number; name: string; bytes: Uint8Array }[] = []) {
  const files = [...initial]
  const io: ReleaseAssetIO = {
    list: vi.fn(async () => files.map(({ id, name }) => ({ id, name }))),
    download: vi.fn(async (_tag, asset) => {
      const found = files.find((file) => file.id === asset.id)
      if (!found) throw new Error('asset missing')
      return found.bytes
    }),
    upload: vi.fn(async (_tag, path) => {
      files.push({ id: files.length + 1, name: basename(path), bytes: readFileSync(path) })
    }),
  }
  return { files, io }
}

describe('GitHub release publication', () => {
  it('checks remote tag identity from a SHA-only CLI projection', () => {
    const github = vi.fn(() => ({ sha })) as unknown as Github
    expect(() => assertRemoteTagMatchesLocal(tag, sha, github)).not.toThrow()
    expect(github).toHaveBeenCalledWith(`commits/${tag}`, undefined, '{sha: .sha}')
    expect(() => assertRemoteTagMatchesLocal(tag, 'different-sha', (() => ({ sha })) as Github)).toThrow(
      'Local and remote tag commits differ',
    )
    expect(() => assertRemoteTagMatchesLocal(tag, sha, (() => ({})) as Github)).toThrow(
      'Local and remote tag commits differ',
    )
  })

  it('uploads a missing tarball without clobbering and verifies the uploaded bytes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-asset-test-'))
    try {
      const path = join(directory, npmTarballFilename(name, version))
      writeFileSync(path, tarball)
      const { files, io } = assetFixture()
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), io)).resolves.toBe(1)
      expect(files).toHaveLength(1)
      expect(files[0]?.bytes).toEqual(tarball)
      expect(io.upload).toHaveBeenCalledOnce()
      expect(io.list).toHaveBeenCalledTimes(2)
      expect(io.download).toHaveBeenCalledOnce()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('treats an identical existing asset as idempotent and never uploads it again', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-asset-test-'))
    try {
      const path = join(directory, npmTarballFilename(name, version))
      writeFileSync(path, tarball)
      const { io } = assetFixture([{ id: 1, name: basename(path), bytes: tarball }])
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), io)).resolves.toBe(1)
      expect(io.upload).not.toHaveBeenCalled()
      expect(io.download).toHaveBeenCalledOnce()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('refuses a conflicting existing asset and stops when its download fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-asset-test-'))
    try {
      const path = join(directory, npmTarballFilename(name, version))
      writeFileSync(path, tarball)
      const conflict = assetFixture([{ id: 1, name: basename(path), bytes: Buffer.from('different') }])
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), conflict.io)).rejects.toThrow('differs')
      expect(conflict.io.upload).not.toHaveBeenCalled()
      const unavailable = assetFixture([{ id: 1, name: basename(path), bytes: tarball }])
      vi.mocked(unavailable.io.download).mockRejectedValueOnce(new Error('download failed'))
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), unavailable.io)).rejects.toThrow(
        'download failed',
      )
      expect(unavailable.io.upload).not.toHaveBeenCalled()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('fails if upload is absent or altered after upload, and never retries an upload error', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-asset-test-'))
    try {
      const path = join(directory, npmTarballFilename(name, version))
      writeFileSync(path, tarball)
      const missing = assetFixture()
      vi.mocked(missing.io.upload).mockImplementationOnce(async () => {})
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), missing.io)).rejects.toThrow('did not create')
      expect(missing.io.upload).toHaveBeenCalledOnce()

      const altered = assetFixture()
      vi.mocked(altered.io.upload).mockImplementationOnce(async () => {
        altered.files.push({ id: 2, name: basename(path), bytes: Buffer.from('wrong bytes') })
      })
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), altered.io)).rejects.toThrow(
        'failed byte verification',
      )
      expect(altered.io.upload).toHaveBeenCalledOnce()

      const uploadError = assetFixture()
      vi.mocked(uploadError.io.upload).mockRejectedValueOnce(new Error('upload failed'))
      await expect(ensureReleaseTarball(tag, 9, path, basename(path), uploadError.io)).rejects.toThrow('upload failed')
      expect(uploadError.io.upload).toHaveBeenCalledOnce()
      expect(uploadError.io.list).toHaveBeenCalledOnce()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('requires the exact repository, checked-out tag, main ancestry and passing push CI', () => {
    const head = 'a'.repeat(40)
    const ref = 'refs/tags/' + tag
    const env = { GITHUB_REF_TYPE: 'tag', GITHUB_REF: ref, GITHUB_REPOSITORY: 'HC97/dsh-acp-adapter', GITHUB_SHA: head }
    const git = vi.fn(() => head)
    const run = { event: 'push', head_branch: 'main', head_sha: head, status: 'completed', conclusion: 'success' }
    const api = vi.fn((url: string) =>
      url.startsWith('commits/') ? { sha: head } : { workflow_runs: [run] },
    ) as unknown as Github
    expect(verifyTarget(env, tag, git, api)).toBe(head)
    expect(git).toHaveBeenCalledWith('merge-base', '--is-ancestor', head, 'refs/remotes/origin/main')
    expect(api).toHaveBeenCalledWith('commits/' + ref, undefined, '{sha: .sha}')
    for (const wrong of [
      { GITHUB_REF_TYPE: 'branch' },
      { GITHUB_REF: tag },
      { GITHUB_REPOSITORY: 'other/adapter' },
      { GITHUB_SHA: '' },
    ])
      expect(() => verifyTarget({ ...env, ...wrong }, tag, git, api)).toThrow()
    expect(() => verifyTarget(env, tag, () => sha, api)).toThrow('differ')
    run.conclusion = 'failure'
    expect(() => verifyTarget(env, tag, git, api)).toThrow('push CI')
  })

  it('verifies the exact version, DSH compatibility, artifact name and SHA-256 before use', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-release-'))
    try {
      const path = join(dir, npmTarballFilename(name, version))
      mkdirSync(join(dir, 'package'))
      writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify(manifest))
      execFileSync('tar', ['-czf', path, 'package/package.json'], { cwd: dir })
      const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
      expect(verifyPackage(tag, manifest, path, hash).checksum).toBe(hash + '  ' + basename(path) + '\n')
      expect(() => verifyPackage(tag, manifest, path, '')).toThrow('SHA-256')
      expect(() => verifyPackage(tag, manifest, path, '0'.repeat(64))).toThrow('SHA-256')
      expect(() => verifyPackage(tag, manifest, 'other.tgz', hash)).toThrow('filename')
      expect(() => verifyPackage('v0.0.0', manifest, path, hash)).toThrow('version mismatch')
      expect(() => verifyPackage(tag, { ...manifest, engines: { dsh: '1.0.0' } }, path, hash)).toThrow('manifest')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('selects the bilingual section and links to this fork with a local file installation', () => {
    const section = changelogSection('# log\r\n## ' + version + '\r\n中文\nEnglish\n## 0.0.1\nOther', version)
    expect(section).toBe('中文\nEnglish')
    expect(() => changelogSection('', version)).toThrow()
    const text = renderNotes(manifest, sha, 'c'.repeat(64), section)
    expect(repository).toBe('HC97/dsh-acp-adapter')
    expect(text).toContain('github.com/HC97/dsh-acp-adapter/commit/' + sha)
    expect(text).toContain('dsh plugin --profile web add ./' + npmTarballFilename(name, version))
    expect(text).toContain('.tgz.sha256')
    expect(text).not.toContain('npmjs.org')
  })
  it('resumes only its own draft, verifies both files and never replaces published data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-assets-'))
    try {
      const path = join(dir, npmTarballFilename(name, version))
      writeFileSync(path, tarball)
      writeFileSync(path + '.sha256', 'checksum')
      const { files, io } = assetFixture()
      let release: Record<string, unknown> | undefined
      let published = 0
      let changed = 'assets'
      const github = ((endpoint: string, body?: Record<string, unknown>) => {
        if (endpoint === 'commits/refs/tags/' + tag) return { sha }
        if (endpoint.startsWith('releases?')) return release ? [release] : []
        if (endpoint === 'releases' && body?.draft === true) return (release = { ...body, id: 3, html_url: 'ok' })
        if (endpoint === 'releases/3' && !body)
          return {
            ...release,
            tag_name: changed === 'tag' ? 'v0.0.0' : tag,
            assets: changed === 'assets' ? files.slice(1) : files,
          }
        if (endpoint === 'releases/3' && body?.draft === false) {
          expect(files).toHaveLength(2)
          expect(io.download).toHaveBeenCalled()
          published++
          return (release = { ...release, ...body })
        }
        throw Error('Unexpected API operation ' + endpoint)
      }) as Github
      const run = (body = 'notes') => publishRelease(tag, body, path, sha, github, io)
      vi.mocked(io.upload).mockRejectedValueOnce(Error('interrupted'))
      await expect(run()).rejects.toThrow('interrupted')
      expect(published).toBe(0)
      await expect(run('other')).rejects.toThrow('draft differs')
      await expect(run()).rejects.toThrow('Draft assets changed')
      changed = 'tag'
      await expect(run()).rejects.toThrow('Draft changed')
      expect(published).toBe(0)
      changed = ''
      await expect(run()).resolves.toBe('ok')
      expect(published).toBe(1)
      vi.mocked(io.upload).mockClear()
      await expect(run()).resolves.toBe('ok')
      files[1]!.bytes = Buffer.from('bad checksum')
      await expect(run()).rejects.toThrow('differs')
      files.pop()
      await expect(run()).rejects.toThrow('Missing published asset')
      expect(io.upload).not.toHaveBeenCalled()
      expect(published).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

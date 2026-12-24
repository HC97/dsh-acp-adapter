import { describe, expect, it } from 'vitest'
import { catalogEntryOf, catalogInstallUrl } from '../../../src/client/data/catalog.ts'

describe('snapshot-owned launch defaults', () => {
  it('uses only the verified executable defaults', () => {
    expect(catalogEntryOf('codex-acp')).toMatchObject({
      command: 'codex-acp',
      runtime: 'codex',
      installHint: expect.stringMatching(/^npm install -g @agentclientprotocol\/codex-acp@/),
    })
    expect(catalogEntryOf('antigravity-acp')).toMatchObject({
      command: 'agy',
      args: ['acp'],
      runtime: 'antigravity',
      installHint: 'https://antigravity.google/docs/cli/acp',
    })
    expect(catalogEntryOf('antigravity-acp')?.version).toBeUndefined()
    expect(catalogEntryOf('other')).toBeUndefined()
  })
  it('opens only standalone HTTP(S) installation URLs and leaves other guidance as text', () => {
    expect(catalogInstallUrl('https://example.com/install?tab=cli#auth')).toBe(
      'https://example.com/install?tab=cli#auth',
    )
    expect(catalogInstallUrl('http://example.com/guide')).toBe('http://example.com/guide')
    for (const hint of [
      'npm install -g agent',
      '/relative',
      '//example.com',
      'https://',
      'https://example.com/a https://example.net/b',
      'https://example.com/a\nhttps://example.com/b',
      'file:///tmp/tool',
      'javascript:alert(1)',
      'https://user:password@example.com/',
    ])
      expect(catalogInstallUrl(hint), hint).toBeUndefined()
  })
})

import { afterEach, expect, it, vi } from 'vitest'
import { auditRegistryIcons, validateIconSources } from '../../../scripts/agent-icons.ts'
import icons from '../../../assets/agent-icons/icons.json' with { type: 'json' }
import sources from '../../../assets/agent-icons/sources.json' with { type: 'json' }

afterEach(() => vi.unstubAllGlobals())

it('verifies every shipped preset and rejects untracked or altered artwork', () => {
  validateIconSources()
  expect(() => validateIconSources({ ...icons, 'codex-acp': icons['antigravity-acp'] })).toThrow(/Unreviewed.*codex/)
  expect(() => validateIconSources({ ...icons, extra: icons['codex-acp'] })).toThrow(/provenance.*extra/)
})
it('audits only shipped icons, bounds responses and reuses frozen hashes', async () => {
  const base = 'https://cdn.agentclientprotocol.com/registry/v1/latest/'
  const request = vi.fn(
    async (url: string, _options: RequestInit) =>
      new Response(url.endsWith('codex-acp.svg') ? 'x'.repeat(65537) : '<svg/>'),
  )
  vi.stubGlobal('fetch', request)
  const agents = ['other', 'constructor', ...Object.keys(sources)].map((id) => ({ id, icon: base + id + '.svg' }))
  expect((await auditRegistryIcons(agents, false)).hashes).toEqual({})
  const report = await auditRegistryIcons(agents, true)
  expect(await auditRegistryIcons(agents, true, report.hashes)).toEqual(report)
  expect(request).toHaveBeenCalledTimes(2)
  for (const [url, options] of request.mock.calls) {
    expect(url.startsWith(base)).toBe(true)
    expect(options.redirect).toBe('error')
  }
  expect(report.review).toEqual({ 'antigravity-acp': 'changed artwork', 'codex-acp': 'unavailable' })
  const foreign = await auditRegistryIcons([{ id: 'codex-acp', icon: 'https://example.invalid/icon.svg' }], true)
  expect(foreign.review).toMatchObject({ 'codex-acp': 'unexpected icon URL', 'antigravity-acp': 'absent from catalog' })
  expect(request).toHaveBeenCalledTimes(2)
})

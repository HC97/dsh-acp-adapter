import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearNativeCommandCatalogCache,
  normalizeAcpNativeCommandDirectory,
} from '../../../src/host/tools/native-command-catalog.ts'

function writeSkill(rootDir: string, folderName: string, content: string): void {
  const dir = path.join(rootDir, folderName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8')
}

describe('normalizeAcpNativeCommandDirectory', () => {
  const tempDirs: string[] = []
  it('does not infer a skill from the syntax of an ordinary ACP command', () => {
    const menu = normalizeAcpNativeCommandDirectory({
      profileId: 'codex',
      profile: { name: 'Other', command: 'other', args: [], env: {} },
      directory: {
        connectionId: 'fixture',
        commands: ['unit', '$unit'].map((name) => ({ name, description: 'Command' })),
      },
    })
    expect(menu?.commands.map(({ name, kind }) => [name, kind])).toEqual([
      ['unit', 'command'],
      ['$unit', 'command'],
    ])
  })

  const makeTempDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    clearNativeCommandCatalogCache()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('matches explicit invocation flags without turning malformed headers into menu entries', () => {
    const cwd = makeTempDir('synthetic-repo-')
    const homedir = makeTempDir('synthetic-home-')
    fs.mkdirSync(path.join(cwd, '.git'))
    const base = path.join(cwd, '.agents', 'skills')
    for (const [name, flag] of Object.entries({
      visible: 'yes',
      quoted: '"TrUe"',
      numeric: '1',
      visibleOn: 'ON',
      hidden: 'off',
      denied: '"no"',
      zero: '0',
      bad: '[',
      invalid: 'maybe',
    })) {
      writeSkill(base, name, '\uFEFF---\nname: ' + name + '\nuser-invocable: ' + flag + '\n---\nbody')
    }
    writeSkill(base, 'empty-header', '---\n# no metadata\n---\nbody')
    writeSkill(base, 'null-header', '---\nnull\n---\nbody')
    const menu = normalizeAcpNativeCommandDirectory({
      profileId: 'codex',
      profile: { name: 'Codex', command: 'codex-acp', runtime: 'codex', args: [], env: {} },
      cwd,
      homedir,
      env: {},
      directory: undefined,
      enrichFromFilesystem: true,
    })
    expect(menu?.commands.map((c) => c.name).sort()).toEqual(['$numeric', '$quoted', '$visible', '$visibleOn'])
  })
  it.each(['codex', 'antigravity'] as const)('does not synthesize a hidden %s skill with long metadata', (runtime) => {
    const cwd = makeTempDir('synthetic-repo-')
    const homedir = makeTempDir('synthetic-home-')
    fs.mkdirSync(path.join(cwd, '.git'))
    const base = path.join(cwd, '.agents', 'skills')
    for (const [name, n] of [
      ['short-hidden', 1],
      ['long-hidden', 8500],
    ] as const) {
      writeSkill(
        base,
        name,
        [
          '---',
          'name: ' + name,
          'user-invocable: false',
          'description: hidden',
          '#' + 'x'.repeat(n),
          '---',
          'private body',
        ].join('\n'),
      )
    }
    const result = normalizeAcpNativeCommandDirectory({
      profileId: runtime,
      profile: { runtime, command: runtime, name: runtime, args: [], env: {} },
      cwd,
      homedir,
      env: {},
      directory: undefined,
      enrichFromFilesystem: true,
    })
    expect(result?.commands ?? []).toEqual([])
  })
  it.each([
    ['codex', '$local-sample'],
    ['antigravity', 'local-sample'],
  ])('keeps native syntax for %s without an advertised directory and after connection', (profileId, name) => {
    const cwd = makeTempDir('dsh-workspace-')
    const homedir = makeTempDir('dsh-test-home-')
    fs.mkdirSync(path.join(cwd, '.git'))
    writeSkill(
      path.join(cwd, '.agents', 'skills'),
      'local-sample',
      ['---', 'name: local-sample', 'description: Workspace sample', '---', 'private body'].join('\n'),
    )
    for (const directory of [undefined, { connectionId: 'live', commands: [] }]) {
      const normalized = normalizeAcpNativeCommandDirectory({
        profileId,
        profile: {
          runtime: profileId === 'codex' ? 'codex' : 'antigravity',
          name: profileId,
          command: profileId,
          args: [],
          env: {},
        },
        cwd,
        homedir,
        directory,
        enrichFromFilesystem: true,
      })
      expect(normalized?.commands).toEqual([
        { name, kind: 'skill', origin: 'workspace', description: 'Workspace sample' },
      ])
      expect(normalized?.connectionId).toBe(directory?.connectionId ?? 'local:' + profileId)
    }
  })
  it('splits Antigravity built-in slash commands from unprefixed skills and enriches blank /tmp probes with workspace .agents/skills', () => {
    const home = makeTempDir('dsh-acp-home-')
    const workspace = makeTempDir('dsh-acp-ws-')
    fs.mkdirSync(path.join(workspace, '.git'))

    writeSkill(
      path.join(workspace, '.agents', 'skills'),
      'adapter-review',
      [
        '---',
        'name: adapter-review',
        'description: >-',
        '  Review a change crossing the DSH and ACP boundary.',
        '---',
        '# Adapter Review',
      ].join('\n'),
    )
    writeSkill(
      path.join(workspace, '.agents', 'skills'),
      'hidden-internal',
      ['---', 'name: hidden-internal', 'user-invocable: false', 'description: Hidden', '---'].join('\n'),
    )
    writeSkill(
      path.join(home, '.gemini', 'config', 'plugins', 'agy-powertools', 'skills'),
      'branch-session',
      ['---', 'name: branch-session', 'description: Create a branched conversation.', '---'].join('\n'),
    )

    const agyProfile = {
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      env: {},
      runtime: 'antigravity' as const,
    }

    const result = normalizeAcpNativeCommandDirectory({
      profileId: 'antigravity',
      profile: agyProfile,
      cwd: workspace,
      homedir: home,
      enrichFromFilesystem: true,
      bypassFilesystemCache: true,
      directory: {
        connectionId: 'probe:acp-antigravity',
        commands: [
          { name: 'goal', description: 'Run until finished.' },
          { name: 'compact', description: 'Compact conversation.' },
          { name: 'boost', description: 'Invoke Boost orchestrator.' },
          { name: 'agy-customizations', description: 'Guide for Antigravity customizations.' },
          { name: 'antigravity-guide', description: 'Guide for Antigravity.' },
          { name: 'branch-session', description: 'Create a branched conversation.' },
          { name: 'run-workflow', description: 'Write and run a workflow script.' },
          { name: 'swarm', description: 'Run a swarm.' },
          { name: 'usage', description: 'Show session token usage.' },
        ],
      },
    })

    expect(result?.commands.filter((c) => c.kind === 'command').map((c) => c.name)).toEqual([
      'goal',
      'compact',
      'boost',
      'swarm',
      'usage',
    ])

    // Workspace .agents/skills come first, then user plugin skills, then built-in AGY skills; user-invocable:false is skipped
    expect(result?.commands.filter((c) => c.kind === 'skill').map((c) => ({ name: c.name, origin: c.origin }))).toEqual(
      [
        { name: 'adapter-review', origin: 'workspace' },
        { name: 'branch-session', origin: 'user' },
        { name: 'agy-customizations', origin: 'agent' },
        { name: 'antigravity-guide', origin: 'agent' },
        { name: 'run-workflow', origin: 'agent' },
      ],
    )
  })

  it('filters Codex ChatGPT cloud curated-remote plugin clutter while keeping workspace, user, and core runtime skills', () => {
    const home = makeTempDir('dsh-acp-codex-home-')
    const codexHome = path.join(home, '.codex')
    const workspace = makeTempDir('dsh-acp-codex-ws-')
    fs.mkdirSync(path.join(workspace, '.git'))

    writeSkill(
      path.join(workspace, '.agents', 'skills'),
      'adapter-validation',
      ['---', 'name: adapter-validation', 'description: Validate ACP adapter checks.', '---'].join('\n'),
    )
    writeSkill(
      path.join(codexHome, 'skills'),
      'hatch-pet',
      ['---', 'name: hatch-pet', 'description: Local custom pet skill.', '---'].join('\n'),
    )
    fs.mkdirSync(path.join(codexHome, 'plugins', 'cache', 'openai-curated-remote', 'custom-remote-cloud'), {
      recursive: true,
    })

    const codexProfile = {
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {},
      runtime: 'codex' as const,
    }

    const result = normalizeAcpNativeCommandDirectory({
      profileId: 'codex',
      profile: codexProfile,
      cwd: workspace,
      homedir: home,
      env: { CODEX_HOME: codexHome },
      enrichFromFilesystem: true,
      bypassFilesystemCache: true,
      directory: {
        connectionId: 'probe:acp-codex',
        commands: [
          { name: 'review', description: 'Review uncommitted changes.', inputHint: 'instructions' },
          { name: 'compact', description: 'Summarize conversation.' },
          { name: '$documents:documents', description: 'Word docx documents.' },
          { name: '$hatch-pet', description: 'Local custom pet skill.' },
          {
            name: '$openai-templates:artifact-template-analytics-dashboard',
            description: 'Spreadsheet template.',
          },
          { name: '$pages:write-page', description: 'ChatGPT Space page.' },
          { name: '$work-pets:pets', description: 'ChatGPT Work pets.' },
          { name: '$sites:sites', description: 'ChatGPT Sites.' },
          { name: '$spreadsheets:Spreadsheets', description: 'Local spreadsheet files.' },
          { name: '$spreadsheets:excel-live-control', description: 'ChatGPT Excel add-in.' },
          { name: '$custom-remote-cloud:cloud-only', description: 'Dynamic remote cloud plugin.' },
          { name: '$review-agent', description: 'Defect-first code review.' },
        ],
      },
    })

    expect(result?.commands.filter((c) => c.kind === 'command').map((c) => c.name)).toEqual(['review', 'compact'])
    expect(result?.commands.filter((c) => c.kind === 'skill').map((c) => ({ name: c.name, origin: c.origin }))).toEqual(
      [
        { name: '$adapter-validation', origin: 'workspace' },
        { name: '$hatch-pet', origin: 'user' },
        { name: '$documents:documents', origin: 'agent' },
        { name: '$spreadsheets:Spreadsheets', origin: 'agent' },
        { name: '$review-agent', origin: 'agent' },
      ],
    )
  })
})

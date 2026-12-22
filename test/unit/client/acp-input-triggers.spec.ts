import { Context, Service } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { AcpSessionCommandStore } from '../../../src/client/data/session-commands-store.ts'
import { ManagedAcpRouteCatalog } from '../../../src/client/data/managed-routes.ts'
import {
  ACP_EXTERNAL_COMMAND_VALUE_PREFIX,
  installAcpInputTriggers,
  type InputTriggerSourceLike,
  type TriggerCandidateLike,
} from '../../../src/client/ui/acp-input-triggers.ts'
import { zh } from '../../../src/client/ui/locales.ts'
import type { AcpSettings } from '../../../src/client/data/logic.ts'

class FakeInputTriggerService extends Service {
  readonly live = {
    sources: [] as InputTriggerSourceLike[],
    controllers: {
      values: [] as {
        sourceRemoved: ReturnType<typeof vi.fn>
        sourceAdded: ReturnType<typeof vi.fn>
        refreshOpenMenu: ReturnType<typeof vi.fn>
      }[],
    },
  }

  constructor(ctx: Context) {
    super(ctx, 'inputTriggers')
  }

  registerSource(src: InputTriggerSourceLike): () => void {
    this.live.sources.push(src)
    return () => {
      const idx = this.live.sources.indexOf(src)
      if (idx >= 0) this.live.sources.splice(idx, 1)
    }
  }
}

function translateZh(key: keyof typeof zh, params?: Record<string, string | number>): string {
  let text: string = zh[key]
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replaceAll(`{${name}}`, String(value))
  }
  return text
}

const STOCK_DSH_COMMAND_ROWS: readonly TriggerCandidateLike[] = [
  { name: 'file', label: '文件', section: '添加' },
  { name: 'goal', label: '目标', description: '设置或查看长期任务目标', section: '添加' },
  { name: 'plan', label: '计划', description: '进入或退出计划模式', section: '添加' },
  { name: 'feedback', label: '反馈', description: '发送关于当前会话的反馈', section: '添加' },
  { name: 'compact', label: '压缩', description: '压缩以上对话内容', section: '指令' },
  { name: 'permission', label: '权限', description: '切换权限预设', section: '指令' },
  { name: 'model', label: '模型', description: '选择本会话使用的模型', section: '指令' },
  { name: 'export', label: '下载日志', description: '将当前会话内容导出为 ZIP', section: '指令' },
]

const STOCK_DSH_SKILL_ROWS: readonly TriggerCandidateLike[] = [
  { name: 'computer-use', description: 'CUA skill' },
  { name: 'dsh-doc', description: 'DSH doc skill' },
  { name: 'dsh-upgrade-plugin', description: 'Upgrade plugin skill' },
  { name: 'office', description: 'Office document skill' },
  { name: 'branch-session', description: 'Workspace .agents/skills duplicate' },
  { name: 'skill-creator', description: 'Codex $skill-creator duplicate' },
]

async function createTriggerHarness(options?: {
  provider?: string
  defaultProvider?: string
  computerUse?: boolean
  settings?: Partial<AcpSettings>
}) {
  const ctx = new Context()
  const remoteListeners = new Map<string, Set<() => void>>()
  ;(ctx as unknown as { remote: unknown }).remote = {
    $on: (event: string, cb: () => void) => {
      const set = remoteListeners.get(event) ?? new Set()
      set.add(cb)
      remoteListeners.set(event, set)
      return () => set.delete(cb)
    },
  }
  await ctx.plugin(FakeInputTriggerService)
  const service = (ctx as unknown as { inputTriggers: FakeInputTriggerService }).inputTriggers

  const origCommandPick = vi.fn(() => 'handled' as const)
  const origCommandSpace = vi.fn((_s: unknown, token: string) => ({ claim: { name: token.slice(1) } }))
  const origCommandEnter = vi.fn(async (_s: unknown, line: string) => ({ claim: { line } }))
  const origCommandClaim = vi.fn(async (_s: unknown, token: string) => ({ name: token.slice(1) }))

  const origCommandSource: InputTriggerSourceLike = {
    trigger: '/',
    name: 'command',
    candidates: vi.fn(async () => STOCK_DSH_COMMAND_ROWS),
    onPick: origCommandPick,
    matchSpace: origCommandSpace,
    matchEnter: origCommandEnter,
    matchClaim: origCommandClaim,
    lexicon: () => STOCK_DSH_COMMAND_ROWS.map((r) => r.name),
  }

  const origSkillSource: InputTriggerSourceLike = {
    trigger: '/',
    name: 'skill',
    order: 2,
    candidates: vi.fn(async () => STOCK_DSH_SKILL_ROWS),
    onPick: ({ candidate }) => ({ text: `/${candidate.name} ` }),
    lexicon: () => STOCK_DSH_SKILL_ROWS.map((r) => r.name),
  }

  const fakeController = {
    sourceRemoved: vi.fn(),
    sourceAdded: vi.fn(),
    refreshOpenMenu: vi.fn(),
  }
  service.live.controllers.values.push(fakeController)
  service.registerSource(origCommandSource)
  service.registerSource(origSkillSource)

  let currentProvider = options?.provider
  const modelListeners = new Set<() => void>()
  const sessions = {
    binding: (_id: SessionId) => ({
      session: {
        projections: {
          faceOf: (key: string) => ({
            getSnapshot: () =>
              key === 'modelSelection'
                ? currentProvider === undefined
                  ? {}
                  : { next: { provider: currentProvider, model: 'm1' } }
                : undefined,
            subscribe: (cb: () => void) => {
              if (key === 'modelSelection') modelListeners.add(cb)
              return () => modelListeners.delete(cb)
            },
          }),
        },
      },
    }),
  } as unknown as ISessions

  const routes = new ManagedAcpRouteCatalog(async () => ({
    providers: ['acp-antigravity', 'acp-codex'],
    historicalProviders: [],
  }))
  await routes.refresh()

  let currentSettings: AcpSettings = {
    agents: {
      antigravity: {
        name: 'Google Antigravity',
        command: 'agy',
        args: ['acp'],
        env: {},
        runtime: 'antigravity',
      },
      codex: {
        name: 'Codex',
        command: 'codex-acp',
        args: [],
        env: {},
        runtime: 'codex',
      },
    },
    acpSupplements: {
      office: false,
      schedule: false,
      cordisInspect: false,
      agyReadImageFallback: true,
    },
    ...options?.settings,
  } as AcpSettings
  const settingsListeners = new Set<() => void>()
  const settingsScope = {
    getSnapshot: () => ({ value: currentSettings }),
    subscribe: (cb: () => void) => {
      settingsListeners.add(cb)
      return () => settingsListeners.delete(cb)
    },
  }

  const commandStore = new AcpSessionCommandStore()
  const followFrames = new Map<
    string,
    { connectionId: string; commands: { name: string; description: string; inputHint?: string }[] }
  >()
  const remote = {
    health: vi.fn(async () => ({
      ok: true as const,
      value: {
        providers: [],
        liveSessions: [],
        hostCapabilities: {
          computerUse: options?.computerUse ?? true,
          forge: false,
          worktree: false,
          externalMcpToolCount: 0,
          mcpResources: false,
        },
      },
    })),
    agentSessionFollow: vi.fn(async function* (target: { sessionId: string; provider: string }) {
      yield {
        type: 'opened' as const,
        snapshot: {
          sessionId: target.sessionId,
          profileId: target.provider.replace(/^acp-/, ''),
          freshness: 'stale' as const,
          editable: true,
          modes: null,
          currentModeId: null,
          configOptions: null,
          contextUsage: null,
          note: null,
          ...(followFrames.has(target.provider) ? { nativeCommands: followFrames.get(target.provider) } : {}),
        },
      }
    }),
  }

  installAcpInputTriggers(ctx, {
    sessions,
    routes,
    defaults: {
      getDefaultProvider: async () => options?.defaultProvider ?? 'deepseek-account',
      watchDefaultProvider: () => () => {},
    },
    loadModelCatalog: vi.fn(async () => null),
    settingsScope,
    remote: remote as never,
    commandStore,
    translate: translateZh,
  })

  await Promise.resolve()
  await Promise.resolve()

  const getCommandSource = () => service.live.sources.find((s) => s.trigger === '/' && s.name === 'command')!
  const getSkillSource = () => service.live.sources.find((s) => s.trigger === '/' && s.name === 'skill')!

  return {
    ctx,
    service,
    fakeController,
    commandStore,
    followFrames,
    origCommandPick,
    origCommandSpace,
    origCommandEnter,
    origCommandClaim,
    getCommandSource,
    getSkillSource,
    setProvider(next: string | undefined) {
      currentProvider = next
      for (const cb of modelListeners) cb()
    },
    setSupplements(next: Partial<NonNullable<AcpSettings['acpSupplements']>>) {
      currentSettings = {
        ...currentSettings,
        acpSupplements: {
          ...currentSettings.acpSupplements,
          ...next,
        },
      }
      for (const cb of settingsListeners) cb()
    },
  }
}

describe('installAcpInputTriggers', () => {
  const session = { sessionId: 's-1' as SessionId }
  const baseReq = () => ({
    query: '',
    position: 'leading' as const,
    drilled: false,
    signal: new AbortController().signal,
  })

  it('shows external Agent commands, hides conflicting DSH commands, and yields /goal /plan /compact on ACP routes', async () => {
    const h = await createTriggerHarness({ provider: 'acp-antigravity' })
    h.commandStore.publish('s-1', 'acp-antigravity', {
      connectionId: 'probe:acp-antigravity',
      commands: [
        { name: 'goal', description: 'Run until goal is finished.' },
        { name: 'compact', description: 'Compact conversation history.' },
        { name: 'plan', description: 'Plan carefully before executing.' },
        { name: 'swarm', description: 'Run a swarm of agents.' },
        { name: 'branch-session', description: 'Branch current session.' },
      ],
    })

    const cmdSource = h.getCommandSource()
    const rows = await cmdSource.candidates(session, baseReq())

    // External commands appear first under "Google Antigravity 指令"
    expect(rows.slice(0, 5).map((r) => ({ name: r.name, section: r.section }))).toEqual([
      { name: 'goal', section: 'Google Antigravity 指令' },
      { name: 'compact', section: 'Google Antigravity 指令' },
      { name: 'plan', section: 'Google Antigravity 指令' },
      { name: 'swarm', section: 'Google Antigravity 指令' },
      { name: 'branch-session', section: 'Google Antigravity 指令' },
    ])

    // Valid DSH session tools remain under "会话工具"; conflicting DSH commands are hidden
    expect(rows.slice(5).map((r) => ({ name: r.name, section: r.section }))).toEqual([
      { name: 'file', section: '会话工具' },
      { name: 'feedback', section: '会话工具' },
      { name: 'model', section: '会话工具' },
      { name: 'export', section: '会话工具' },
    ])

    // Picking an external command (including same-name `plan` or `swarm`) inserts `/<name> `
    const pickedPlan = cmdSource.onPick({
      candidate: rows[2]!,
      session,
      position: 'leading',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })
    expect(pickedPlan).toEqual({ text: '/plan ' })
    expect(rows[2]!.value).toBe(`${ACP_EXTERNAL_COMMAND_VALUE_PREFIX}plan`)
    expect(h.origCommandPick).not.toHaveBeenCalled()

    // Picking a kept DSH utility (`model`) delegates to the original DSH command handler
    const modelRow = rows.find((r) => r.name === 'model')!
    expect(
      cmdSource.onPick({
        candidate: modelRow,
        session,
        position: 'leading',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 1, draftRev: 1 },
      }),
    ).toBe('handled')
    expect(h.origCommandPick).toHaveBeenCalledOnce()

    // Space / Claim / Enter yield conflicting & external commands to session/prompt
    const ac = new AbortController()
    for (const token of ['/goal', '/plan', '/compact', '/permission', '/计划', '/压缩', '/swarm']) {
      expect(cmdSource.matchSpace?.(session, token)).toBeUndefined()
      expect(await cmdSource.matchClaim?.(session, token, ac.signal)).toBeUndefined()
      expect(await cmdSource.matchEnter?.(session, `${token} do work`, ac.signal, { attachments: 0 })).toBeUndefined()
    }
    expect(h.origCommandSpace).not.toHaveBeenCalled()
    expect(h.origCommandEnter).not.toHaveBeenCalled()

    // Kept DSH commands (/model, /export) still resolve through DSH on Enter
    expect(await cmdSource.matchEnter?.(session, '/model', ac.signal, { attachments: 0 })).toEqual({
      claim: { line: '/model' },
    })
  })

  it('splits Codex commands vs $-prefixed Codex skills and supports searching with or without $', async () => {
    const h = await createTriggerHarness({ provider: 'acp-codex' })
    h.followFrames.set('acp-codex', {
      connectionId: 'probe:acp-codex',
      commands: [
        { name: 'review', description: 'Review uncommitted changes', inputHint: 'optional instructions' },
        { name: '$imagegen', description: 'Generate or edit images' },
        { name: '$skill-creator', description: 'Create or update a skill' },
      ],
    })

    const cmdSource = h.getCommandSource()
    // Cold commandStore falls back to agentSessionFollow automatically
    const rows = await cmdSource.candidates(session, baseReq())
    expect(rows[0]).toMatchObject({
      name: 'review',
      description: 'Review uncommitted changes (optional instructions)',
      section: 'Codex 指令',
    })
    expect(rows[1]).toMatchObject({
      name: '$imagegen',
      section: 'Codex 技能',
    })

    // Querying "imagegen" (without leading $) matches "$imagegen"
    const searched = await cmdSource.candidates(session, { ...baseReq(), query: 'imagegen' })
    expect(searched.map((r) => r.name)).toEqual(['$imagegen'])
    expect(searched[0]?.section).toBeUndefined()
  })

  it('filters masked DSH skills and native .agents/skills duplicates in / skill menu while reacting to supplement toggles', async () => {
    const h = await createTriggerHarness({
      provider: 'acp-codex',
      computerUse: true,
      settings: {
        acpSupplements: {
          office: false,
          schedule: false,
          cordisInspect: false,
          agyReadImageFallback: true,
        },
      },
    })
    h.commandStore.publish('s-1', 'acp-codex', {
      connectionId: 'probe:acp-codex',
      commands: [
        { name: 'branch-session', description: 'Native duplicate' },
        { name: '$skill-creator', description: 'Native $ duplicate' },
      ],
    })

    const skillSource = h.getSkillSource()
    const initialSkills = await skillSource.candidates(session, baseReq())
    // Only computer-use remains (office & dsh-doc are off; dsh-upgrade-plugin is always masked; branch-session & skill-creator are native duplicates)
    expect(initialSkills.map((r) => r.name)).toEqual(['computer-use'])

    // Enabling office + cordisInspect immediately exposes office and dsh-doc
    h.setSupplements({ office: true, cordisInspect: true })
    const updatedSkills = await skillSource.candidates(session, baseReq())
    expect(updatedSkills.map((r) => r.name)).toEqual(['computer-use', 'dsh-doc', 'office'])

    // Switching back to native DSH route restores the full unfiltered DSH command and skill lists
    h.setProvider('deepseek-account')
    const nativeCommands = await h.getCommandSource().candidates(session, baseReq())
    expect(nativeCommands).toEqual(STOCK_DSH_COMMAND_ROWS)
    const nativeSkills = await skillSource.candidates(session, baseReq())
    expect(nativeSkills).toEqual(STOCK_DSH_SKILL_ROWS)
  })
})

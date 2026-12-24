import { Context, Service } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { AcpSessionCommandStore } from '../../../src/client/data/session-commands-store.ts'
import { ManagedAcpRouteCatalog } from '../../../src/client/data/managed-routes.ts'
import {
  ACP_EXTERNAL_COMMAND_VALUE_PREFIX,
  ACP_EXTERNAL_SKILL_VALUE_PREFIX,
  formatExternalSkillLabel,
  installAcpInputTriggers,
  type InputTriggerSourceLike,
  type TriggerCandidateLike,
} from '../../../src/client/ui/acp-input-triggers.ts'
import { zh } from '../../../src/client/ui/locales.ts'
import type { AcpSettings } from '../../../src/client/data/logic.ts'
import type { AcpNativeCommandEntry } from '../../../src/contract/remote.ts'

interface FakeController {
  sourceRemoved: ReturnType<typeof vi.fn>
  sourceAdded: ReturnType<typeof vi.fn>
  refreshOpenMenu: ReturnType<typeof vi.fn>
  launcherSource: string | null
  menuOpen: boolean
  menuGroups: { readonly source: string }[]
  readonly launcher: { getSnapshot(): string | null }
  readonly menu: { getSnapshot(): { readonly open: boolean; readonly groups: readonly { readonly source: string }[] } }
}

class FakeInputTriggerService extends Service {
  private readonly controllerByBinding = new Map<unknown, FakeController>()

  readonly live = {
    sources: [] as InputTriggerSourceLike[],
    controllers: {
      get: (binding: unknown) => this.controllerByBinding.get(binding),
      values: [] as FakeController[],
    },
  }

  constructor(ctx: Context) {
    super(ctx, 'inputTriggers')
  }

  bindController(binding: unknown, controller: FakeController): void {
    this.controllerByBinding.set(binding, controller)
    this.live.controllers.values.push(controller)
  }

  registerSource(src: InputTriggerSourceLike): () => void {
    if (this.live.sources.some((s) => s.name === src.name && s.trigger === src.trigger))
      throw new Error('already registered')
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

const BUILTIN_DSH_SKILL_ROWS: readonly TriggerCandidateLike[] = [
  { name: 'computer-use', description: 'CUA skill' },
  { name: 'dsh-doc', description: 'DSH doc skill' },
  { name: 'dsh-upgrade-plugin', description: 'Upgrade plugin skill' },
  { name: 'office', description: 'Office document skill' },
]

async function createTriggerHarness(options?: {
  provider?: string
  defaultProvider?: string
  preset?: string
  computerUse?: boolean
  settings?: Partial<AcpSettings>
  dshSkills?: readonly TriggerCandidateLike[]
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

  const dshSkillRows = options?.dshSkills ?? BUILTIN_DSH_SKILL_ROWS
  const origSkillSource: InputTriggerSourceLike = {
    trigger: '/',
    name: 'skill',
    order: 2,
    candidates: vi.fn(async () => dshSkillRows),
    onPick: ({ candidate }) => ({ text: `/${candidate.name} ` }),
    lexicon: () => dshSkillRows.map((r) => r.name),
  }

  const offLexicon = vi.fn()
  const fakeController: FakeController & { lexiconOffs: Map<InputTriggerSourceLike, () => void> } = {
    lexiconOffs: new Map([[origCommandSource, offLexicon]]),
    sourceRemoved: vi.fn(),
    sourceAdded: vi.fn(),
    refreshOpenMenu: vi.fn(),
    launcherSource: null,
    menuOpen: false,
    menuGroups: [],
    launcher: {
      getSnapshot: () => fakeController.launcherSource,
    },
    menu: {
      getSnapshot: () => ({
        open: fakeController.menuOpen,
        groups: fakeController.menuGroups,
      }),
    },
  }
  const offCommand = service.registerSource(origCommandSource)
  service.registerSource(origSkillSource)

  let currentProvider = options?.provider
  const modelListeners = new Set<() => void>()
  const sessionBinding = {
    session: {
      projections: {
        faceOf: (key: string) => ({
          getSnapshot: () =>
            key === 'agentPreset'
              ? options?.preset
              : key === 'modelSelection'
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
  }
  service.bindController(sessionBinding, fakeController)

  const sessions = {
    binding: (_id: SessionId) => sessionBinding,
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
      schedule: false,
      cordisInspect: false,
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
  const followFrames = new Map<string, { connectionId: string; commands: readonly AcpNativeCommandEntry[] }>()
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
    offLexicon,
    offCommand,
    origCommandSource,
    origSkillSource,
    remote,
    commandStore,
    followFrames,
    origCommandPick,
    origCommandSpace,
    origCommandEnter,
    origCommandClaim,
    getCommandSource,
    getSkillSource,
    setLauncherMode(enabled: boolean) {
      fakeController.launcherSource = enabled ? 'command' : null
      fakeController.menuOpen = true
      fakeController.menuGroups = enabled ? [{ source: 'command' }] : [{ source: 'command' }, { source: 'skill' }]
    },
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

  it('renews lexicon subscriptions without dropping the sole group of an open native launcher', async () => {
    const h = await createTriggerHarness({ provider: 'deepseek-account' })
    expect(h.offLexicon).toHaveBeenCalledOnce()
    expect(h.fakeController.sourceAdded).toHaveBeenCalledWith(h.origCommandSource)
    expect(h.fakeController.sourceRemoved).not.toHaveBeenCalled()
    await h.ctx.fiber.dispose()
    expect(h.fakeController.sourceRemoved).not.toHaveBeenCalled()
  })

  it('preserves native registration identity across early and late unloads', async () => {
    const h = await createTriggerHarness({ provider: 'acp-codex' })
    h.offCommand()
    expect(h.getCommandSource()).toBeUndefined()
    const off = h.service.registerSource(h.origCommandSource)
    expect(h.getCommandSource()).toBe(h.origCommandSource)
    expect((await h.getCommandSource().candidates(session, baseReq())).map((r) => r.name)).not.toContain('plan')
    off()
    expect(h.getCommandSource()).toBeUndefined()
    expect(h.getSkillSource()).toBe(h.origSkillSource)
    h.service.registerSource(h.origCommandSource)
    await h.ctx.fiber.dispose()
    expect(h.origCommandSource.onPick).toBe(h.origCommandPick)
  })

  it.each(['live', 'reset', 'release'] as const)('discards a late menu read after %s', async (action) => {
    const h = await createTriggerHarness({ provider: 'acp-codex' })
    const gate = Promise.withResolvers<void>()
    const start = Promise.withResolvers<void>()
    h.remote.agentSessionFollow.mockImplementationOnce(async function* () {
      start.resolve()
      await gate.promise
      yield {
        type: 'opened',
        snapshot: {
          sessionId: 's-1',
          profileId: 'codex',
          nativeCommands: { connectionId: 'old', commands: [{ name: 'old', description: '' }] },
        },
      } as never
    })
    const pending = h.getCommandSource().candidates(session, baseReq())
    await start.promise
    if (action === 'live')
      h.commandStore.publish('s-1', 'acp-codex', { connectionId: 'new', commands: [{ name: 'new', description: '' }] })
    else if (action === 'reset') h.commandStore.clearAll()
    else h.commandStore.clearSession('s-1')
    gate.resolve()
    const menu = await pending
    expect(h.commandStore.get('s-1', 'acp-codex').directory?.connectionId).toBe(action === 'live' ? 'new' : undefined)
    expect(menu.map((r) => r.name)).not.toContain('old')
    if (action === 'live') expect(menu.map((r) => r.name)).toContain('new')
  })

  it('keeps a replacement session independent of a retired publisher and its disposer', () => {
    const off: Array<() => void> = []
    const scope = () => ({ effect: (setup: () => () => void) => off.push(setup()) })
    let current = scope()
    const store = new AcpSessionCommandStore(() => current)
    const old = store.publisher('s', 'p')
    old({ connectionId: 'first', commands: [] })
    current = scope()
    const fresh = store.publisher('s', 'p')
    expect(store.get('s', 'p').settled).toBe(false)
    fresh({ connectionId: 'second', commands: [] })
    old(undefined)
    off[0]!()
    expect(store.get('s', 'p').directory?.connectionId).toBe('second')
    off[1]!()
    expect(store.get('s', 'p').settled).toBe(false)
  })

  it('notifies a live menu when only kind or skill origin changes on the same connection', () => {
    const store = new AcpSessionCommandStore()
    const changed = vi.fn()
    store.subscribe(changed)
    const entry = { name: 'shadow', description: 'unchanged' }
    const publish = (cmd: AcpNativeCommandEntry) =>
      store.publish('s', 'acp-antigravity', { connectionId: 'one', commands: [cmd] })
    publish({ ...entry, kind: 'command' })
    publish({ ...entry, kind: 'skill', origin: 'user' })
    publish({ ...entry, kind: 'skill', origin: 'workspace' })
    publish({ ...entry, kind: 'skill', origin: 'workspace' })
    expect(changed).toHaveBeenCalledTimes(3)
    expect(store.get('s', 'acp-antigravity').directory?.commands[0]).toMatchObject({
      kind: 'skill',
      origin: 'workspace',
    })
  })
  it('recovers a scoped CUA row when the native menu still holds its pre-activation catalog', async () => {
    const h = await createTriggerHarness({ provider: 'acp-codex', computerUse: true, dshSkills: [] })
    const list = vi.fn(async () => ({
      ok: true,
      value: { skills: [{ name: 'computer-use', description: 'Enabled now' }] },
    }))
    h.ctx.provide('remote.skills' as never, { list } as never)
    const rows = await h.getSkillSource().candidates(session, baseReq())
    expect(rows.map((r) => r.name)).toEqual(['computer-use'])
    expect(list).toHaveBeenCalledWith(session, expect.any(AbortSignal))
  })
  it('drops host skills for PTC and refreshes live Computer Use on menu reopen', async () => {
    const h = await createTriggerHarness({ provider: 'acp-codex', computerUse: true })
    const names = async () => (await h.getSkillSource().candidates(session, baseReq())).map((r) => r.name)
    expect(await names()).toContain('computer-use')
    expect(h.remote.health).toHaveBeenCalledWith(undefined)
    const previous = await h.remote.health()
    h.remote.health.mockResolvedValue({
      ...previous,
      value: { ...previous.value, hostCapabilities: { ...previous.value.hostCapabilities, computerUse: false } },
    })
    expect(await names()).not.toContain('computer-use')
    const p = await createTriggerHarness({ provider: 'acp-codex', preset: 'ptc', computerUse: true })
    p.commandStore.publish('s-1', 'acp-codex', {
      connectionId: 'local:codex',
      commands: [{ name: '$native', description: 'native', kind: 'skill', origin: 'workspace' }],
    })
    expect((await p.getSkillSource().candidates(session, baseReq())).map((r) => r.name)).toEqual(['$native'])
  })
  it('keeps a dollar-prefixed command in the generic command list including slash insertion', async () => {
    const h = await createTriggerHarness({
      provider: 'acp-codex',
      settings: { agents: { codex: { name: 'Other', command: 'generic', args: [], env: {} } } },
    })
    h.commandStore.publish('s-1', 'acp-codex', {
      connectionId: 'local:demo',
      commands: ['unit', '$unit'].map((name) => ({ name, description: 'Example' })),
    })
    const source = h.getCommandSource()
    for (const query of ['unit', '$unit'])
      expect((await source.candidates(session, { ...baseReq(), query }))[0]?.name).toBe(query)
    const candidate = (await source.candidates(session, baseReq())).find((c) => c.name === '$unit')!
    expect(candidate).toBeDefined()
    expect(
      source.onPick({
        session,
        candidate,
        position: 'leading',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 1, draftRev: 1 },
      }),
    ).toEqual({ text: '/$unit ' })
    expect((await h.getSkillSource().candidates(session, baseReq())).map((c) => c.name)).not.toContain('$unit')
  })
  it('separates + launcher vs / menu on Antigravity and surfaces unprefixed AGY skills under Google Antigravity 技能', async () => {
    const h = await createTriggerHarness({ provider: 'acp-antigravity' })
    h.commandStore.publish('s-1', 'acp-antigravity', {
      connectionId: 'probe:acp-antigravity',
      commands: [
        { name: 'goal', description: 'Run until goal is finished.', kind: 'command' },
        { name: 'compact', description: 'Compact conversation history.', kind: 'command' },
        { name: 'plan', description: 'Plan carefully before executing.', kind: 'command' },
        { name: 'swarm', description: 'Run a swarm of agents.', kind: 'command' },
        { name: 'adapter-review', description: 'Workspace skill.', kind: 'skill', origin: 'workspace' },
        { name: 'branch-session', description: 'Branch current session.', kind: 'skill', origin: 'user' },
        { name: 'agy-customizations', description: 'AGY customizations guide.', kind: 'skill', origin: 'agent' },
      ],
    })

    const cmdSource = h.getCommandSource()
    const skillSource = h.getSkillSource()

    // 1. `+` launcher mode: Session Tools (`文件`, `反馈`, `模型`, `下载日志`) come FIRST, followed by AGY commands, with ZERO skills
    h.setLauncherMode(true)
    const plusRows = await cmdSource.candidates(session, baseReq())
    expect(plusRows.map((r) => ({ name: r.name, section: r.section }))).toEqual([
      { name: 'file', section: '会话工具' },
      { name: 'feedback', section: '会话工具' },
      { name: 'model', section: '会话工具' },
      { name: 'export', section: '会话工具' },
      { name: 'goal', section: 'Google Antigravity 指令' },
      { name: 'compact', section: 'Google Antigravity 指令' },
      { name: 'plan', section: 'Google Antigravity 指令' },
      { name: 'swarm', section: 'Google Antigravity 指令' },
    ])

    // 2. `/` typed mode: AGY commands -> Session Tools in `command`, followed by AGY skills -> DSH Host Skills in `skill`
    h.setLauncherMode(false)
    const slashCmdRows = await cmdSource.candidates(session, baseReq())
    expect(slashCmdRows.map((r) => ({ name: r.name, section: r.section }))).toEqual([
      { name: 'goal', section: 'Google Antigravity 指令' },
      { name: 'compact', section: 'Google Antigravity 指令' },
      { name: 'plan', section: 'Google Antigravity 指令' },
      { name: 'swarm', section: 'Google Antigravity 指令' },
      { name: 'file', section: '会话工具' },
      { name: 'feedback', section: '会话工具' },
      { name: 'model', section: '会话工具' },
      { name: 'export', section: '会话工具' },
    ])

    const slashSkillRows = await skillSource.candidates(session, baseReq())
    expect(slashSkillRows.map((r) => ({ name: r.name, section: r.section }))).toEqual([
      { name: 'adapter-review', section: 'Google Antigravity 技能' },
      { name: 'branch-session', section: 'Google Antigravity 技能' },
      { name: 'agy-customizations', section: 'Google Antigravity 技能' },
      { name: 'computer-use', section: 'DSH 宿主技能' },
    ])
    expect(slashSkillRows[0]?.value).toBe(`${ACP_EXTERNAL_SKILL_VALUE_PREFIX}adapter-review`)

    // Picking an AGY skill inserts `/adapter-review `
    expect(
      skillSource.onPick({
        candidate: slashSkillRows[0]!,
        session,
        position: 'leading',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 1, draftRev: 1 },
      }),
    ).toEqual({ text: '/adapter-review ' })

    // Picking an external command inserts `/plan `
    expect(
      cmdSource.onPick({
        candidate: slashCmdRows[2]!,
        session,
        position: 'leading',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 1, draftRev: 1 },
      }),
    ).toEqual({ text: '/plan ' })
    expect(slashCmdRows[2]!.value).toBe(`${ACP_EXTERNAL_COMMAND_VALUE_PREFIX}plan`)
    expect(h.origCommandPick).not.toHaveBeenCalled()

    // Space / Claim / Enter yield conflicting & external commands/skills to session/prompt
    const ac = new AbortController()
    for (const token of ['/goal', '/plan', '/compact', '/permission', '/计划', '/压缩', '/swarm', '/adapter-review']) {
      expect(cmdSource.matchSpace?.(session, token)).toBeUndefined()
      expect(await cmdSource.matchClaim?.(session, token, ac.signal)).toBeUndefined()
      expect(await cmdSource.matchEnter?.(session, `${token} do work`, ac.signal, { attachments: 0 })).toBeUndefined()
    }
  })

  it('formats Codex $plugin:skill labels cleanly, omits skills from +, and inserts $skill without a leading /', async () => {
    expect(formatExternalSkillLabel('$documents:documents')).toBe('documents')
    expect(formatExternalSkillLabel('$presentations:Presentations')).toBe('presentations')
    expect(formatExternalSkillLabel('$hatch-pet')).toBe('hatch-pet')
    expect(formatExternalSkillLabel('$team-tools:deploy')).toBe('deploy')
    expect(formatExternalSkillLabel('agy-customizations')).toBeUndefined()

    const h = await createTriggerHarness({ provider: 'acp-codex', computerUse: false })
    h.followFrames.set('acp-codex', {
      connectionId: 'probe:acp-codex',
      commands: [
        {
          name: 'review',
          description: 'Review uncommitted changes',
          inputHint: 'optional instructions',
          kind: 'command',
        },
        { name: '$documents:documents', description: 'Word docx workflows', kind: 'skill', origin: 'agent' },
        { name: '$hatch-pet', description: 'Custom pet workflow', kind: 'skill', origin: 'user' },
        { name: '$skill-creator', description: 'Create or update a skill', kind: 'skill', origin: 'agent' },
      ],
    })

    const cmdSource = h.getCommandSource()
    const skillSource = h.getSkillSource()

    // `+` menu has only Session Tools + Codex commands (no `$` skills flooding `+`)
    h.setLauncherMode(true)
    const plusRows = await cmdSource.candidates(session, baseReq())
    expect(plusRows.map((r) => r.name)).toEqual(['file', 'feedback', 'model', 'export', 'review'])

    // `/` skill source renders Codex skills even when zero DSH host skills are enabled (`computerUse: false`)
    h.setLauncherMode(false)
    const skillRows = await skillSource.candidates(session, baseReq())
    expect(skillRows.map((r) => ({ name: r.name, label: r.label, section: r.section }))).toEqual([
      { name: '$documents:documents', label: 'documents', section: 'Codex 技能' },
      { name: '$hatch-pet', label: 'hatch-pet', section: 'Codex 技能' },
      { name: '$skill-creator', label: 'skill-creator', section: 'Codex 技能' },
    ])

    // Searching `/doc` or `/$doc` matches `$documents:documents`
    const searchPlain = await skillSource.candidates(session, { ...baseReq(), query: 'doc' })
    expect(searchPlain.map((r) => r.name)).toEqual(['$documents:documents'])
    const searchDollar = await skillSource.candidates(session, { ...baseReq(), query: '$doc' })
    expect(searchDollar.map((r) => r.name)).toEqual(['$documents:documents'])

    // Picking a Codex `$` skill inserts `$documents:documents ` WITHOUT a leading slash `/$`
    expect(
      skillSource.onPick({
        candidate: skillRows[0]!,
        session,
        position: 'leading',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 4, draftRev: 2 },
      }),
    ).toEqual({ text: '$documents:documents ' })
  })

  it('filters masked DSH skills and native .agents/skills duplicates in / skill menu while reacting to supplement toggles', async () => {
    const dshSkillsWithDuplicates: readonly TriggerCandidateLike[] = [
      ...BUILTIN_DSH_SKILL_ROWS,
      { name: 'branch-session', description: 'Workspace .agents/skills duplicate' },
      { name: 'skill-creator', description: 'Codex $skill-creator duplicate' },
    ]
    const h = await createTriggerHarness({
      provider: 'acp-codex',
      computerUse: true,
      dshSkills: dshSkillsWithDuplicates,
      settings: {
        acpSupplements: {
          schedule: false,
          cordisInspect: false,
        },
      },
    })
    h.commandStore.publish('s-1', 'acp-codex', {
      connectionId: 'probe:acp-codex',
      commands: [
        { name: '$branch-session', description: 'Native workspace skill', kind: 'skill', origin: 'workspace' },
        { name: '$skill-creator', description: 'Native $ skill', kind: 'skill', origin: 'agent' },
      ],
    })

    const skillSource = h.getSkillSource()
    const initialSkills = await skillSource.candidates(session, baseReq())
    // External Codex skills appear under "Codex 技能", followed by only computer-use under "DSH 宿主技能"
    expect(initialSkills.map((r) => ({ name: r.name, section: r.section }))).toEqual([
      { name: '$branch-session', section: 'Codex 技能' },
      { name: '$skill-creator', section: 'Codex 技能' },
      { name: 'computer-use', section: 'DSH 宿主技能' },
    ])

    // Enabling cordisInspect exposes only dsh-doc under "DSH 宿主技能"
    h.setSupplements({ cordisInspect: true })
    const updatedSkills = await skillSource.candidates(session, baseReq())
    expect(updatedSkills.filter((r) => r.section === 'DSH 宿主技能').map((r) => r.name)).toEqual([
      'computer-use',
      'dsh-doc',
    ])

    // Switching back to native DSH route restores the full unfiltered DSH command and skill lists
    h.setProvider('deepseek-account')
    const nativeCommands = await h.getCommandSource().candidates(session, baseReq())
    expect(nativeCommands).toEqual(STOCK_DSH_COMMAND_ROWS)
    const nativeSkills = await skillSource.candidates(session, baseReq())
    expect(nativeSkills).toEqual(dshSkillsWithDuplicates)
  })
})

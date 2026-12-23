import type { ComponentType } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  IconSkillOutlineRegular,
  IconTerminalOutlineMedium,
  type IconProps,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { acpAgentIdFromRoute, effectiveRuntimeOf, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import type { AcpNativeCommandDirectory, AcpNativeCommandEntry } from '../../contract/remote.ts'
import { excludedAcpBuiltInSkills, hasNativeAgentsSkills, resolveAcpSupplements } from '../../contract/supplements.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import type { AcpSettings } from '../data/logic.ts'
import { includesRoute, type ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import type { AcpSessionCommandStore } from '../data/session-commands-store.ts'
import { selectedAgentProvider, type ComposerDefaultProvider } from './composer-provider.ts'
import type { AcpLocaleKey } from './locales.ts'

/** Prefix tagging external Agent slash-command rows in `InputTriggerCandidate.value`. */
export const ACP_EXTERNAL_COMMAND_VALUE_PREFIX = 'acp-cmd:'

/** Prefix tagging external Agent skill rows in `InputTriggerCandidate.value`. */
export const ACP_EXTERNAL_SKILL_VALUE_PREFIX = 'acp-skill:'

/** DSH built-in commands inapplicable or conflicting with native external Agent commands on ACP routes. */
export const ACP_HIDDEN_DSH_COMMANDS: ReadonlySet<string> = new Set(['goal', 'plan', 'compact', 'permission'])

/** Typed tokens (English names + localized Chinese claim aliases) that DSH must yield on ACP routes. */
export const ACP_HIDDEN_DSH_TOKENS: ReadonlySet<string> = new Set([
  'goal',
  'plan',
  'compact',
  'permission',
  '目标',
  '计划',
  '压缩',
  '权限',
])

/** Client-side fallback set of Antigravity built-in CLI slash commands when `entry.kind` is absent. */
const CLIENT_FALLBACK_AGY_COMMANDS: ReadonlySet<string> = new Set([
  'agents',
  'boost',
  'browser',
  'bug',
  'clear',
  'compact',
  'credits',
  'doctor',
  'exit',
  'feedback',
  'goal',
  'grill-me',
  'help',
  'hooks',
  'ide',
  'init',
  'learn',
  'login',
  'logout',
  'mcp',
  'memory',
  'model',
  'permissions',
  'plan',
  'quit',
  'resume',
  'rewind',
  'schedule',
  'settings',
  'skills',
  'stats',
  'status',
  'swarm',
  'teamwork',
  'usage',
  'vim',
])

/** Fallback curated-remote Codex cloud plugins hidden if an un-normalized directory reaches the client. */
const CLIENT_FALLBACK_CODEX_HIDDEN_PLUGINS: ReadonlySet<string> = new Set([
  'gmail',
  'openai-templates',
  'pages',
  'plugin-management',
  'sites',
  'video-tool',
  'visualize',
  'work-pets',
])

const CLIENT_FALLBACK_CODEX_HIDDEN_SKILLS: ReadonlySet<string> = new Set([
  'spreadsheets:excel-live-control',
  'visualize:visualize',
])

const COMMAND_FETCH_TIMEOUT_MS = 1_500

interface ClientSessionContextLike {
  readonly sessionId: SessionId
}

interface CandidateRequestLike {
  readonly query: string
  readonly quoted?: boolean
  readonly position: 'leading' | 'inline'
  readonly drilled: boolean
  readonly signal: AbortSignal
}

export interface TriggerCandidateLike {
  readonly name: string
  readonly label?: string
  readonly description?: string
  readonly icon?: 'file' | 'folder' | 'session' | ComponentType<IconProps>
  readonly hint?: string
  readonly section?: string
  readonly value?: string
  readonly drill?: boolean
}

interface TriggerPickLike {
  readonly candidate: TriggerCandidateLike
  readonly session: ClientSessionContextLike
  readonly position: 'leading' | 'inline'
  readonly via: 'menu' | 'space' | 'enter'
  readonly action: 'pick' | 'drill'
  readonly span: unknown
}

type PickOutcomeLike =
  | undefined
  | 'handled'
  | { readonly claim: unknown }
  | { readonly text: string; readonly continue?: boolean }
  | { readonly insert: unknown }

export interface InputTriggerSourceLike {
  readonly trigger: '/' | '@'
  readonly name: string
  readonly order?: number
  readonly showGroupTitle?: boolean
  candidates(session: ClientSessionContextLike, req: CandidateRequestLike): Promise<readonly TriggerCandidateLike[]>
  header?(session: ClientSessionContextLike, req: unknown): readonly unknown[] | undefined
  onPick(pick: TriggerPickLike): PickOutcomeLike
  matchSpace?(session: ClientSessionContextLike, token: string): PickOutcomeLike
  matchEnter?(
    session: ClientSessionContextLike,
    line: string,
    signal: AbortSignal,
    envelope: { readonly attachments: number },
  ): Promise<PickOutcomeLike>
  matchClaim?(session: ClientSessionContextLike, token: string, signal: AbortSignal): Promise<unknown>
  warm?(session: ClientSessionContextLike): void
  lexicon?(session: ClientSessionContextLike): readonly string[] | undefined
  subscribeLexicon?(session: ClientSessionContextLike, listener: () => void): () => void
  openReference?(
    session: ClientSessionContextLike,
    reference: { readonly ref: string; readonly appearance?: unknown },
  ): boolean
  readonly codec?: unknown
}

interface InputTriggerControllerLike {
  readonly lexiconOffs?: Map<InputTriggerSourceLike, () => void>
  sourceRemoved?(source: InputTriggerSourceLike): void
  sourceAdded?(source: InputTriggerSourceLike): void
  refreshOpenMenu?(): void
  readonly launcher?: { getSnapshot(): string | null }
  readonly menu?: {
    getSnapshot(): {
      readonly open: boolean
      readonly groups: readonly { readonly source: string }[]
    }
  }
}

interface InputTriggerServiceInternal {
  registerSource(src: InputTriggerSourceLike): () => void
  sessionOf?(actx: ClientContext): InputTriggerControllerLike
  readonly live?: {
    readonly sources?: InputTriggerSourceLike[]
    readonly controllers?: {
      get?(binding: unknown): InputTriggerControllerLike | undefined
      readonly values?: Iterable<InputTriggerControllerLike>
    }
  }
}

export interface AcpInputTriggersDeps {
  readonly sessions: ISessions
  readonly routes: ManagedAcpRouteCatalog
  readonly defaults: ComposerDefaultProvider
  readonly loadModelCatalog: () => Promise<unknown>
  readonly settingsScope: {
    getSnapshot(): { readonly value?: AcpSettings | undefined }
    subscribe(listener: () => void): () => void
  }
  readonly remote: AcpRemoteLike
  readonly commandStore: AcpSessionCommandStore
  readonly translate: (key: AcpLocaleKey, params?: Record<string, string | number>) => string
}

interface ResolvedSessionAcpRoute {
  readonly provider: string
  readonly profileId: string
  readonly profile: AcpStubAgentConfig | undefined
}

function defaultAgentDisplayName(profileId: string): string {
  switch (profileId) {
    case 'antigravity':
      return 'Google Antigravity'
    case 'codex':
      return 'Codex'
    default:
      return profileId
  }
}

function formatExternalCommandDescription(cmd: AcpNativeCommandEntry): string | undefined {
  const desc = cmd.description.trim()
  const hint = cmd.inputHint?.trim()
  if (desc && hint) return `${desc} (${hint})`
  if (desc) return desc
  if (hint) return hint
  return undefined
}

/** Determine whether an advertised ACP command entry represents a skill rather than a slash command. */
export function isExternalSkillCommand(
  cmd: AcpNativeCommandEntry,
  profileId: string,
  profile?: AcpStubAgentConfig,
): boolean {
  if (cmd.kind === 'skill') return true
  if (cmd.kind === 'command') return false
  if (cmd.name.startsWith('$')) return true
  const runtime = effectiveRuntimeOf(profileId, profile)
  if (runtime === 'antigravity') {
    return !CLIENT_FALLBACK_AGY_COMMANDS.has(cmd.name.trim().toLowerCase())
  }
  return false
}

function isHiddenClientFallbackSkill(
  cmd: AcpNativeCommandEntry,
  profileId: string,
  profile?: AcpStubAgentConfig,
): boolean {
  if (effectiveRuntimeOf(profileId, profile) !== 'codex') return false
  const bare = cmd.name.startsWith('$') ? cmd.name.slice(1) : cmd.name
  if (CLIENT_FALLBACK_CODEX_HIDDEN_SKILLS.has(bare)) return true
  const colonIdx = bare.indexOf(':')
  if (colonIdx <= 0) return false
  return CLIENT_FALLBACK_CODEX_HIDDEN_PLUGINS.has(bare.slice(0, colonIdx))
}

/**
 * Derive a clean human-readable display label for external skills whose wire identifier carries
 * a `$` prefix or `$plugin:skill` namespace (while retaining the exact wire `name` as alias/insert token).
 */
export function formatExternalSkillLabel(wireName: string): string | undefined {
  const trimmed = wireName.trim()
  const hasDollar = trimmed.startsWith('$')
  const bare = hasDollar ? trimmed.slice(1) : trimmed
  if (bare.length === 0) return undefined

  const colonIdx = bare.indexOf(':')
  if (colonIdx > 0 && colonIdx < bare.length - 1) {
    const ns = bare.slice(0, colonIdx)
    const sub = bare.slice(colonIdx + 1)
    if (ns.toLowerCase() === sub.toLowerCase()) {
      return ns.toLowerCase()
    }
    return sub
  }

  return hasDollar ? bare : undefined
}

/** Score a candidate against a non-empty slash search query; undefined when it does not match. */
export function scoreTriggerCandidate(row: TriggerCandidateLike, rawQuery: string): number | undefined {
  const needle = rawQuery.trim().toLowerCase()
  if (needle.length === 0) return 0
  const strippedNeedle = needle.startsWith('$') ? needle.slice(1) : needle
  const bareName = row.name.startsWith('$') ? row.name.slice(1).toLowerCase() : row.name.toLowerCase()
  const colonIdx = bareName.indexOf(':')
  const nsPart = colonIdx > 0 ? bareName.slice(0, colonIdx) : undefined
  const subPart = colonIdx > 0 && colonIdx < bareName.length - 1 ? bareName.slice(colonIdx + 1) : undefined

  const keys = [
    row.name.toLowerCase(),
    row.name.startsWith('$') ? bareName : undefined,
    row.label?.toLowerCase(),
    subPart,
    nsPart,
  ].filter((value): value is string => value !== undefined && value.length > 0)

  let best: number | undefined
  const consider = (score: number) => {
    if (best === undefined || score < best) best = score
  }

  for (const key of keys) {
    for (const q of strippedNeedle !== needle ? [needle, strippedNeedle] : [needle]) {
      if (q.length === 0) continue
      if (key === q) {
        consider(0)
        continue
      }
      if (key.startsWith(q)) {
        consider(10 + (key.length - q.length))
        continue
      }
      const subIdx = key.indexOf(q)
      if (subIdx >= 0) {
        consider(100 + subIdx * 2 + (key.length - q.length))
        continue
      }
      // Ordered subsequence fuzzy match over command/skill names & labels (never descriptions).
      let qi = 0
      let gaps = 0
      let firstMatch = -1
      for (let ki = 0; ki < key.length && qi < q.length; ki++) {
        if (key[ki] === q[qi]) {
          if (firstMatch === -1) firstMatch = ki
          qi++
        } else if (firstMatch !== -1) {
          gaps++
        }
      }
      if (qi === q.length) {
        consider(300 + firstMatch * 3 + gaps)
      }
    }
  }
  return best
}

export function searchTriggerCandidates(
  rows: readonly TriggerCandidateLike[],
  query: string,
): readonly TriggerCandidateLike[] {
  const scored: { readonly row: TriggerCandidateLike; readonly score: number; readonly order: number }[] = []
  rows.forEach((row, order) => {
    const score = scoreTriggerCandidate(row, query)
    if (score !== undefined) {
      const { section: _section, ...unsectioned } = row
      scored.push({ row: unsectioned, score, order })
    }
  })
  scored.sort((left, right) => left.score - right.score || left.order - right.order)
  return scored.map((entry) => entry.row)
}

function leadingSlashToken(line: string): string | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('/')) return undefined
  const ws = trimmed.search(/\s/u)
  const token = (ws === -1 ? trimmed : trimmed.slice(0, ws)).slice(1)
  return token.length === 0 ? undefined : token
}

/**
 * Build external Agent slash-command candidates + filtered DSH session tool candidates (excludes skills).
 * - In `+` launcher mode (`launcherOnly === true`), `会话工具` (`文件`, `反馈`, `模型`, `下载日志`) is placed first
 *   for one-click file attachment, followed by `<Agent> 指令`.
 * - In `/` typed mode (`launcherOnly === false`), `<Agent> 指令` is placed first, followed by `会话工具`.
 */
export function buildAcpCommandCandidates(input: {
  readonly directory: AcpNativeCommandDirectory | undefined
  readonly dshRows: readonly TriggerCandidateLike[]
  readonly profileId: string
  readonly profile: AcpStubAgentConfig | undefined
  readonly query: string
  readonly translate: AcpInputTriggersDeps['translate']
  readonly launcherOnly?: boolean
}): readonly TriggerCandidateLike[] {
  const agentName = input.profile?.name?.trim() || defaultAgentDisplayName(input.profileId)
  const commandsSection = input.translate('slashSectionAgentCommands', { agent: agentName })
  const hostSection = input.translate('slashSectionHostTools')

  const primaryExternal: TriggerCandidateLike[] = []
  for (const cmd of input.directory?.commands ?? []) {
    if (isExternalSkillCommand(cmd, input.profileId, input.profile)) continue
    const description = formatExternalCommandDescription(cmd)
    primaryExternal.push({
      name: cmd.name,
      ...(description === undefined ? {} : { description }),
      icon: IconTerminalOutlineMedium,
      section: commandsSection,
      value: `${ACP_EXTERNAL_COMMAND_VALUE_PREFIX}${cmd.name}`,
    })
  }

  const keptDsh: TriggerCandidateLike[] = input.dshRows
    .filter((row) => !ACP_HIDDEN_DSH_COMMANDS.has(row.name))
    .map((row) => ({ ...row, section: hostSection }))

  const all = input.launcherOnly === true ? [...keptDsh, ...primaryExternal] : [...primaryExternal, ...keptDsh]
  return input.query.trim() === '' ? all : searchTriggerCandidates(all, input.query)
}

/** Compute the exact set of DSH skill names to hide in `/` on an ACP route. */
export function excludedAcpMenuSkills(input: {
  readonly profileId: string
  readonly profile: AcpStubAgentConfig | undefined
  readonly settings: AcpSettings | undefined
  readonly hasComputerUse: boolean
  readonly directory: AcpNativeCommandDirectory | undefined
}): Set<string> {
  const supplements = resolveAcpSupplements(input.settings?.acpSupplements)
  const excluded = excludedAcpBuiltInSkills({ supplements }, input.hasComputerUse)
  if (hasNativeAgentsSkills(input.profileId, input.profile)) {
    for (const cmd of input.directory?.commands ?? []) {
      if (!isExternalSkillCommand(cmd, input.profileId, input.profile)) continue
      excluded.add(cmd.name)
      if (cmd.name.startsWith('$') && cmd.name.length > 1) {
        excluded.add(cmd.name.slice(1))
      }
    }
  }
  return excluded
}

/**
 * Build external Agent skill candidates + active DSH host supplement skill candidates for the `/` menu.
 */
export function buildAcpSkillCandidates(input: {
  readonly directory: AcpNativeCommandDirectory | undefined
  readonly dshSkillRows: readonly TriggerCandidateLike[]
  readonly profileId: string
  readonly profile: AcpStubAgentConfig | undefined
  readonly settings: AcpSettings | undefined
  readonly hasComputerUse: boolean
  readonly query: string
  readonly translate: AcpInputTriggersDeps['translate']
}): readonly TriggerCandidateLike[] {
  const agentName = input.profile?.name?.trim() || defaultAgentDisplayName(input.profileId)
  const agentSkillsSection = input.translate('slashSectionAgentSkills', { agent: agentName })
  const hostSkillsSection = input.translate('slashSectionHostSkills')

  const externalSkills: TriggerCandidateLike[] = []
  for (const cmd of input.directory?.commands ?? []) {
    if (!isExternalSkillCommand(cmd, input.profileId, input.profile)) continue
    if (isHiddenClientFallbackSkill(cmd, input.profileId, input.profile)) continue
    const description = formatExternalCommandDescription(cmd)
    const label = formatExternalSkillLabel(cmd.name)
    externalSkills.push({
      name: cmd.name,
      ...(label === undefined ? {} : { label }),
      ...(description === undefined ? {} : { description }),
      icon: IconSkillOutlineRegular,
      section: agentSkillsSection,
      value: `${ACP_EXTERNAL_SKILL_VALUE_PREFIX}${cmd.name}`,
    })
  }

  const excluded = excludedAcpMenuSkills({
    profileId: input.profileId,
    profile: input.profile,
    settings: input.settings,
    hasComputerUse: input.hasComputerUse,
    directory: input.directory,
  })

  const keptDshSkills: TriggerCandidateLike[] = input.dshSkillRows
    .filter((row) => !excluded.has(row.name))
    .map((row) => ({
      ...row,
      icon: row.icon ?? IconSkillOutlineRegular,
      section: hostSkillsSection,
    }))

  const all = [...externalSkills, ...keptDshSkills]
  return input.query.trim() === '' ? all : searchTriggerCandidates(all, input.query)
}

/** Resolve pick insertion text for an external Agent skill (`$name ` for Codex `$` skills, `/name ` otherwise). */
export function externalSkillPickText(skillName: string): string {
  return skillName.startsWith('$') ? `${skillName} ` : `/${skillName} `
}

/**
 * Adapt DSH's `+` and `/` (`ctx.inputTriggers`) command and skill sources for ACP routes:
 * - `+` menu (`toggleSource('command', ...)`): compact `会话工具` (top) + `<Agent> 指令` (no skills clutter);
 * - `/` menu: `<Agent> 指令` → `会话工具` → `<Agent> 技能` → `DSH 宿主技能`, with unified fuzzy search;
 * - Picks insert `$skill ` for Codex `$` skills and `/name ` for Antigravity commands & skills;
 * - Hides & yields conflicting DSH host commands (`goal`, `plan`, `compact`, `permission`) and masked/duplicate skills.
 */
export function installAcpInputTriggers(ctx: ClientContext, deps: AcpInputTriggersDeps): void {
  let cachedDefaultProvider: string | undefined
  let defaultProviderLoaded = false
  let pendingDefaultProvider: Promise<string | undefined> | undefined

  const refreshDefaultProvider = (): Promise<string | undefined> => {
    const task = deps.defaults
      .getDefaultProvider()
      .then((provider) => {
        if (pendingDefaultProvider === task) {
          cachedDefaultProvider = provider
          defaultProviderLoaded = true
        }
        return provider
      })
      .catch(() => {
        if (pendingDefaultProvider === task) {
          cachedDefaultProvider = undefined
          defaultProviderLoaded = true
        }
        return undefined
      })
    pendingDefaultProvider = task
    return task
  }
  void refreshDefaultProvider()

  // The host preference can change without reinstalling a plugin. Share only
  // an in-flight read, keeping the last result for the synchronous lexicon.
  const isPtc = (id: SessionId) =>
    deps.sessions.binding(id)?.session.projections.faceOf('agentPreset').getSnapshot() === 'ptc'
  let cachedComputerUse = false
  let computerUseInFlight: Promise<boolean> | undefined
  const ensureHostComputerUse = (): Promise<boolean> => {
    if (typeof deps.remote.health !== 'function') return Promise.resolve(cachedComputerUse)
    if (computerUseInFlight !== undefined) return computerUseInFlight
    const task = deps.remote
      .health(undefined)
      .then((result) => {
        const active = result.ok && result.value.hostCapabilities?.computerUse === true
        if (computerUseInFlight === task) cachedComputerUse = active
        return active
      })
      .catch(() => false)
      .finally(() => {
        if (computerUseInFlight === task) computerUseInFlight = undefined
      })
    computerUseInFlight = task
    return task
  }
  void ensureHostComputerUse()

  const resolveRouteWithDefault = (
    sessionId: SessionId,
    fallbackProvider: string | undefined,
  ): ResolvedSessionAcpRoute | undefined => {
    const session = deps.sessions.binding(sessionId)?.session
    const model = session?.projections.faceOf('modelSelection').getSnapshot() as
      { readonly lastUsed?: { readonly provider?: string } | null; readonly next?: unknown } | undefined
    const execution = session?.projections.faceOf('acpExecution').getSnapshot() as
      { readonly ownModelRequest?: string } | undefined
    const provider = selectedAgentProvider(model, fallbackProvider)
    if (!provider) return undefined
    const catalog = deps.routes.store.getSnapshot()
    const isOwned =
      includesRoute(catalog.providers, provider) ||
      (execution?.ownModelRequest === 'acp' && model?.lastUsed?.provider === provider)
    if (!isOwned) return undefined
    const profileId = acpAgentIdFromRoute(provider)
    if (profileId === undefined) return undefined
    const agents = deps.settingsScope.getSnapshot().value?.agents as
      Record<string, AcpStubAgentConfig | undefined> | undefined
    const profile = agents !== undefined && Object.hasOwn(agents, profileId) ? agents[profileId] : undefined
    return { provider, profileId, profile }
  }

  const resolveRouteSync = (sessionId: SessionId): ResolvedSessionAcpRoute | undefined =>
    resolveRouteWithDefault(sessionId, cachedDefaultProvider)

  const resolveRouteAsync = async (sessionId: SessionId): Promise<ResolvedSessionAcpRoute | undefined> => {
    if (!defaultProviderLoaded) {
      await (pendingDefaultProvider ?? refreshDefaultProvider())
    }
    return resolveRouteWithDefault(sessionId, cachedDefaultProvider)
  }

  const ensureSessionCommands = (sessionId: SessionId, provider: string, callerSignal?: AbortSignal) => {
    void deps.loadModelCatalog().catch(() => undefined)
    return deps.commandStore.load(
      sessionId,
      provider,
      async (signal) => {
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(), COMMAND_FETCH_TIMEOUT_MS)
        const lifetime = AbortSignal.any([signal, abort.signal])
        try {
          const stream = deps.remote.agentSessionFollow({ sessionId, provider }, lifetime)
          const iterator = stream[Symbol.asyncIterator]()
          try {
            const first = await iterator.next()
            lifetime.throwIfAborted()
            return first.done ? undefined : first.value.snapshot?.nativeCommands
          } finally {
            abort.abort()
            void iterator.return?.().catch(() => undefined)
          }
        } finally {
          clearTimeout(timer)
        }
      },
      callerSignal,
    )
  }

  const hasExternalCommandSync = (sessionId: SessionId, provider: string, typedLower: string): boolean => {
    const commands = deps.commandStore.get(sessionId, provider).directory?.commands
    return commands?.some((cmd) => cmd.name.toLowerCase() === typedLower) === true
  }

  const hasExternalCommandAsync = async (
    sessionId: SessionId,
    provider: string,
    typedLower: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (hasExternalCommandSync(sessionId, provider, typedLower)) return true
    const directory = await ensureSessionCommands(sessionId, provider, signal)
    return directory?.commands.some((cmd) => cmd.name.toLowerCase() === typedLower) === true
  }

  const subscribeSessionInputs = (sessionId: SessionId, listener: () => void): (() => void) => {
    const presetSub = deps.sessions.binding(sessionId)?.session.projections.faceOf('agentPreset').subscribe(listener)
    const modelSub = deps.sessions.binding(sessionId)?.session.projections.faceOf('modelSelection').subscribe(listener)
    const commandSub = deps.commandStore.subscribe((changedSessionId) => {
      if (changedSessionId === sessionId) listener()
    })
    const settingsSub = deps.settingsScope.subscribe(listener)
    const routesSub = deps.routes.store.subscribe(listener)
    const defaultSub = deps.defaults.watchDefaultProvider(() => {
      defaultProviderLoaded = false
      void refreshDefaultProvider().then(() => listener())
    })
    return () => {
      presetSub?.()
      modelSub?.()
      commandSub()
      settingsSub()
      routesSub()
      defaultSub()
    }
  }

  let triggerServiceRef: InputTriggerServiceInternal | undefined

  const isCommandLauncherMenu = (sessionId: SessionId): boolean => {
    if (triggerServiceRef === undefined) return false
    const binding = deps.sessions.binding(sessionId)
    if (binding === undefined) return false
    const controller =
      triggerServiceRef.live?.controllers?.get?.(binding) ??
      (binding.ctx === undefined ? undefined : triggerServiceRef.sessionOf?.(binding.ctx))
    if (controller === undefined) return false
    if (controller.launcher?.getSnapshot() === 'command') return true
    const menuState = controller.menu?.getSnapshot()
    return (
      menuState?.open === true &&
      menuState.groups.length > 0 &&
      menuState.groups.every((group) => group.source === 'command')
    )
  }

  const wrapCommandSource = (orig: InputTriggerSourceLike): InputTriggerSourceLike => ({
    ...orig,
    trigger: '/',
    name: 'command',
    async candidates(session, req) {
      const launcherOnly = isCommandLauncherMenu(session.sessionId)
      const route = await resolveRouteAsync(session.sessionId)
      if (route === undefined) return orig.candidates(session, req)
      const [dshRows] = await Promise.all([
        orig.candidates(session, { ...req, query: '' }).catch(() => [] as readonly TriggerCandidateLike[]),
        ensureSessionCommands(session.sessionId, route.provider, req.signal),
      ])
      if (req.signal.aborted) return []
      if (resolveRouteSync(session.sessionId)?.provider !== route.provider) return []
      return buildAcpCommandCandidates({
        directory: deps.commandStore.get(session.sessionId, route.provider).directory,
        dshRows,
        profileId: route.profileId,
        profile: route.profile,
        query: req.query,
        translate: deps.translate,
        launcherOnly,
      })
    },
    onPick(pick) {
      const value = pick.candidate.value
      if (typeof value === 'string' && value.startsWith(ACP_EXTERNAL_COMMAND_VALUE_PREFIX)) {
        const commandName = value.slice(ACP_EXTERNAL_COMMAND_VALUE_PREFIX.length)
        return { text: externalSkillPickText(commandName) }
      }
      if (resolveRouteSync(pick.session.sessionId) !== undefined && ACP_HIDDEN_DSH_COMMANDS.has(pick.candidate.name)) {
        return { text: `/${pick.candidate.name} ` }
      }
      return orig.onPick(pick)
    },
    matchSpace(session, token) {
      const route = resolveRouteSync(session.sessionId)
      if (route !== undefined) {
        const typed = token.startsWith('/') ? token.slice(1).trim().toLowerCase() : ''
        if (ACP_HIDDEN_DSH_TOKENS.has(typed) || hasExternalCommandSync(session.sessionId, route.provider, typed)) {
          return undefined
        }
      }
      return orig.matchSpace?.(session, token)
    },
    async matchClaim(session, token, signal) {
      const route = await resolveRouteAsync(session.sessionId)
      if (route !== undefined) {
        const typed = token.startsWith('/') ? token.slice(1).trim().toLowerCase() : ''
        if (
          ACP_HIDDEN_DSH_TOKENS.has(typed) ||
          (await hasExternalCommandAsync(session.sessionId, route.provider, typed, signal))
        ) {
          return undefined
        }
      }
      return orig.matchClaim === undefined ? undefined : orig.matchClaim(session, token, signal)
    },
    async matchEnter(session, line, signal, envelope) {
      const route = await resolveRouteAsync(session.sessionId)
      if (route !== undefined) {
        const token = leadingSlashToken(line)
        const typed = token?.toLowerCase() ?? ''
        if (
          typed.length > 0 &&
          (ACP_HIDDEN_DSH_TOKENS.has(typed) ||
            (await hasExternalCommandAsync(session.sessionId, route.provider, typed, signal)))
        ) {
          return undefined
        }
      }
      return orig.matchEnter === undefined ? undefined : orig.matchEnter(session, line, signal, envelope)
    },
    warm(session) {
      orig.warm?.(session)
      const route = resolveRouteSync(session.sessionId)
      if (route !== undefined) {
        void ensureSessionCommands(session.sessionId, route.provider)
      }
    },
    lexicon(session) {
      const base = orig.lexicon?.(session)
      const route = resolveRouteSync(session.sessionId)
      if (route === undefined) return base
      const external = deps.commandStore
        .get(session.sessionId, route.provider)
        .directory?.commands.filter(
          (c) => !c.name.startsWith('$') && !isExternalSkillCommand(c, route.profileId, route.profile),
        )
        .map((c) => c.name)
      const filteredBase = base?.filter((name) => !ACP_HIDDEN_DSH_COMMANDS.has(name))
      if (!external?.length) return filteredBase
      return filteredBase?.length ? [...external, ...filteredBase] : external
    },
    subscribeLexicon(session, listener) {
      const origOff = orig.subscribeLexicon?.(session, listener)
      const acpOff = subscribeSessionInputs(session.sessionId, listener)
      return () => {
        origOff?.()
        acpOff()
      }
    },
  })

  const wrapSkillSource = (orig: InputTriggerSourceLike): InputTriggerSourceLike => ({
    ...orig,
    trigger: '/',
    name: 'skill',
    async candidates(session, req) {
      const route = await resolveRouteAsync(session.sessionId)
      if (route === undefined) return orig.candidates(session, req)
      const [dshSkillRows, , hasComputerUse] = await Promise.all([
        isPtc(session.sessionId)
          ? []
          : orig.candidates(session, { ...req, query: '' }).catch(() => [] as readonly TriggerCandidateLike[]),
        ensureSessionCommands(session.sessionId, route.provider, req.signal),
        ensureHostComputerUse(),
      ])
      if (req.signal.aborted) return []
      // ui-skill keeps its original catalog until a preset or plugin change.
      // A preference-only activation can therefore leave a stale negative row.
      let rows = dshSkillRows
      if (
        hasComputerUse &&
        !isPtc(session.sessionId) &&
        !rows.some((row) => row.name === 'computer-use') &&
        !deps.sessions.subagentAddress?.(session.sessionId)
      ) {
        const skills = ctx.get('remote.skills' as never, false) as
          | undefined
          | {
              list(
                input: { sessionId: SessionId },
                signal: AbortSignal,
              ): Promise<{ ok: boolean; value?: { skills: readonly { name: string; description: string }[] } }>
            }
        const fresh = await skills?.list({ sessionId: session.sessionId }, req.signal).catch(() => undefined)
        if (req.signal.aborted) return []
        const cua = fresh?.ok && fresh.value?.skills.find((item) => item.name === 'computer-use')
        if (cua) rows = [...rows, { name: cua.name, description: cua.description }]
      }
      if (resolveRouteSync(session.sessionId)?.provider !== route.provider) return []
      return buildAcpSkillCandidates({
        directory: deps.commandStore.get(session.sessionId, route.provider).directory,
        dshSkillRows: rows,
        profileId: route.profileId,
        profile: route.profile,
        settings: deps.settingsScope.getSnapshot().value,
        hasComputerUse,
        query: req.query,
        translate: deps.translate,
      })
    },
    onPick(pick) {
      const value = pick.candidate.value
      if (typeof value === 'string' && value.startsWith(ACP_EXTERNAL_SKILL_VALUE_PREFIX)) {
        const skillName = value.slice(ACP_EXTERNAL_SKILL_VALUE_PREFIX.length)
        return { text: externalSkillPickText(skillName) }
      }
      return orig.onPick(pick)
    },
    warm(session) {
      orig.warm?.(session)
      const route = resolveRouteSync(session.sessionId)
      if (route !== undefined) {
        void ensureSessionCommands(session.sessionId, route.provider)
      }
    },
    lexicon(session) {
      const names = orig.lexicon?.(session)
      const route = resolveRouteSync(session.sessionId)
      if (route === undefined) return names
      const directory = deps.commandStore.get(session.sessionId, route.provider).directory
      const excluded = excludedAcpMenuSkills({
        profileId: route.profileId,
        profile: route.profile,
        settings: deps.settingsScope.getSnapshot().value,
        hasComputerUse: cachedComputerUse,
        directory,
      })
      const keptHost = isPtc(session.sessionId) ? [] : (names?.filter((name) => !excluded.has(name)) ?? [])
      const externalSlashSkills =
        directory?.commands
          .filter((c) => !c.name.startsWith('$') && isExternalSkillCommand(c, route.profileId, route.profile))
          .map((c) => c.name) ?? []
      if (externalSlashSkills.length === 0) return names === undefined ? undefined : keptHost
      return [...new Set([...externalSlashSkills, ...keptHost])]
    },
    subscribeLexicon(session, listener) {
      const origOff = orig.subscribeLexicon?.(session, listener)
      const acpOff = subscribeSessionInputs(session.sessionId, listener)
      return () => {
        origOff?.()
        acpOff()
      }
    },
  })

  ctx.inject(['inputTriggers'], (scope: ClientContext) => {
    const service = scope.get('inputTriggers') as unknown as InputTriggerServiceInternal | undefined
    if (service === undefined) return
    triggerServiceRef = service
    const live = service.live
    const sources = live?.sources
    if (!Array.isArray(sources)) return

    const wrapIfTarget = (src: InputTriggerSourceLike): InputTriggerSourceLike | undefined => {
      if (src.trigger !== '/') return undefined
      if (src.name === 'command') return wrapCommandSource(src)
      if (src.name === 'skill') return wrapSkillSource(src)
      return undefined
    }

    const restorers = new Map<InputTriggerSourceLike, () => void>()
    const controllers = (): readonly InputTriggerControllerLike[] =>
      live?.controllers?.values === undefined ? [] : [...live.controllers.values]

    const rebindLexicon = (source: InputTriggerSourceLike): void => {
      for (const controller of controllers()) {
        try {
          // rc.4 sourceRemoved also dismisses the only group of an open +
          // menu. The source stays registered, so just renew its subscription.
          const offs = controller.lexiconOffs
          if (offs instanceof Map && controller.sourceAdded) {
            const off = offs.get(source)
            offs.delete(source)
            off?.()
          } else controller.sourceRemoved?.(source)
          controller.sourceAdded?.(source)
          controller.refreshOpenMenu?.()
        } catch {
          /* isolate controller refresh errors */
        }
      }
    }

    const refreshAllOpenMenus = (): void => {
      for (const controller of controllers()) {
        try {
          controller.refreshOpenMenu?.()
        } catch {
          /* isolate controller refresh errors */
        }
      }
    }

    // rc.4 unregisters by source identity. Decorate only methods, never replace a
    // registered object. Restore only our own descriptors when another plugin intervened.
    const decorate = (src: InputTriggerSourceLike) => {
      if (restorers.has(src)) return
      const original = { ...src }
      const wrapped = wrapIfTarget(original)
      if (!wrapped) return
      const undo: Array<() => void> = []
      const restore = () => {
        for (const fn of undo) fn()
        restorers.delete(src)
      }
      try {
        for (const key of Object.keys(wrapped) as (keyof InputTriggerSourceLike)[]) {
          const method = wrapped[key]
          if (typeof method !== 'function' || method === original[key]) continue
          const prior = Object.getOwnPropertyDescriptor(src, key)
          Object.defineProperty(src, key, { value: method, writable: true, configurable: true, enumerable: true })
          undo.push(() => {
            if (src[key] !== method) return
            if (prior) Object.defineProperty(src, key, prior)
            else Reflect.deleteProperty(src, key)
          })
        }
      } catch {
        restore()
        return
      }
      restorers.set(src, restore)
      return restore
    }
    for (const src of sources) if (decorate(src)) rebindLexicon(src)

    const origRegisterSource = service.registerSource
    const previous = Object.getOwnPropertyDescriptor(service, 'registerSource')
    const patchedRegisterSource = (src: InputTriggerSourceLike): (() => void) => {
      const restore = decorate(src)
      try {
        const unregister = origRegisterSource.call(service, src)
        return () => {
          try {
            unregister()
          } finally {
            restore?.()
          }
        }
      } catch (error) {
        restore?.()
        throw error
      }
    }
    try {
      service.registerSource = patchedRegisterSource
    } catch {
      // A read-only proxy still permits decorating existing mutable sources.
    }

    const invalidateCua = (): void => {
      computerUseInFlight = undefined
      void ensureHostComputerUse().then(() => refreshAllOpenMenus())
    }
    const offPluginChanged = ctx.remote.$on('plugin-manager/changed' as never, invalidateCua)
    const offReset = ctx.on('connection/reset', () => {
      deps.commandStore.clearAll()
      defaultProviderLoaded = false
      void refreshDefaultProvider()
      invalidateCua()
    })
    const offCommands = deps.commandStore.subscribe(() => refreshAllOpenMenus())

    scope.effect(
      () => () => {
        if (triggerServiceRef === service) triggerServiceRef = undefined
        offPluginChanged()
        offReset()
        offCommands()
        try {
          if (Object.getOwnPropertyDescriptor(service, 'registerSource')?.value === patchedRegisterSource) {
            if (previous) Object.defineProperty(service, 'registerSource', previous)
            else Reflect.deleteProperty(service, 'registerSource')
          }
        } catch {
          /* read-only proxy */
        }
        for (const [src, restore] of restorers) {
          restore()
          if (sources.includes(src)) rebindLexicon(src)
        }
        deps.commandStore.clearAll()
      },
      'dsh-acp: input trigger integration',
    )
  })
}

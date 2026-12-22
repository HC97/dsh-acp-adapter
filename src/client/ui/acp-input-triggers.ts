import type { ComponentType } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  IconEnhanceOutlineMedium,
  IconTerminalOutlineMedium,
  type IconProps,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { acpAgentIdFromRoute, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'
import { excludedAcpBuiltInSkills, hasNativeAgentsSkills, resolveAcpSupplements } from '../../contract/supplements.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import type { AcpSettings } from '../data/logic.ts'
import { includesRoute, type ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import type { AcpSessionCommandStore } from '../data/session-commands-store.ts'
import { selectedAgentProvider, type ComposerDefaultProvider } from './composer-provider.ts'
import type { AcpLocaleKey } from './locales.ts'

/** Prefix tagging external Agent slash-command rows in `InputTriggerCandidate.value`. */
export const ACP_EXTERNAL_COMMAND_VALUE_PREFIX = 'acp-cmd:'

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
  sourceRemoved?(source: InputTriggerSourceLike): void
  sourceAdded?(source: InputTriggerSourceLike): void
  refreshOpenMenu?(): void
}

interface InputTriggerServiceInternal {
  registerSource(src: InputTriggerSourceLike): () => void
  readonly live?: {
    readonly sources?: InputTriggerSourceLike[]
    readonly controllers?: { readonly values?: Iterable<InputTriggerControllerLike> }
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

function formatExternalCommandDescription(cmd: AcpNativeCommandDirectory['commands'][number]): string | undefined {
  const desc = cmd.description.trim()
  const hint = cmd.inputHint?.trim()
  if (desc && hint) return `${desc} (${hint})`
  if (desc) return desc
  if (hint) return hint
  return undefined
}

/** Score a candidate against a non-empty slash search query; undefined when it does not match. */
export function scoreTriggerCandidate(row: TriggerCandidateLike, rawQuery: string): number | undefined {
  const needle = rawQuery.trim().toLowerCase()
  if (needle.length === 0) return 0
  const strippedNeedle = needle.startsWith('$') ? needle.slice(1) : needle
  const keys = [
    row.name.toLowerCase(),
    row.name.startsWith('$') ? row.name.slice(1).toLowerCase() : undefined,
    row.label?.toLowerCase(),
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
      // Ordered subsequence fuzzy match over command names/labels (never descriptions).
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

/** Build external Agent command candidates + filtered DSH session tool candidates. */
export function buildAcpCommandCandidates(input: {
  readonly directory: AcpNativeCommandDirectory | undefined
  readonly dshRows: readonly TriggerCandidateLike[]
  readonly profileId: string
  readonly profile: AcpStubAgentConfig | undefined
  readonly query: string
  readonly translate: AcpInputTriggersDeps['translate']
}): readonly TriggerCandidateLike[] {
  const agentName = input.profile?.name?.trim() || defaultAgentDisplayName(input.profileId)
  const commandsSection = input.translate('slashSectionAgentCommands', { agent: agentName })
  const skillsSection = input.translate('slashSectionAgentSkills', { agent: agentName })
  const hostSection = input.translate('slashSectionHostTools')

  const primaryExternal: TriggerCandidateLike[] = []
  const skillExternal: TriggerCandidateLike[] = []

  for (const cmd of input.directory?.commands ?? []) {
    const isDollarSkill = cmd.name.startsWith('$')
    const description = formatExternalCommandDescription(cmd)
    const candidate: TriggerCandidateLike = {
      name: cmd.name,
      ...(description === undefined ? {} : { description }),
      icon: isDollarSkill ? IconEnhanceOutlineMedium : IconTerminalOutlineMedium,
      section: isDollarSkill ? skillsSection : commandsSection,
      value: `${ACP_EXTERNAL_COMMAND_VALUE_PREFIX}${cmd.name}`,
    }
    if (isDollarSkill) skillExternal.push(candidate)
    else primaryExternal.push(candidate)
  }

  const keptDsh: TriggerCandidateLike[] = input.dshRows
    .filter((row) => !ACP_HIDDEN_DSH_COMMANDS.has(row.name))
    .map((row) => ({ ...row, section: hostSection }))

  const all = [...primaryExternal, ...skillExternal, ...keptDsh]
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
      excluded.add(cmd.name)
      if (cmd.name.startsWith('$') && cmd.name.length > 1) {
        excluded.add(cmd.name.slice(1))
      }
    }
  }
  return excluded
}

/**
 * Adapt DSH's `+` and `/` (`ctx.inputTriggers`) command and skill sources for ACP routes:
 * - Surfaces external Agent slash commands (and `$`-prefixed skills) in both `+` and `/`;
 * - Hides & yields conflicting/inapplicable DSH host commands (`goal`, `plan`, `compact`, `permission`)
 *   while keeping session utilities (`file`, `model`, `export`, `feedback`);
 * - Masks disabled or native-duplicate DSH skills from the `/` `技能` list.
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

  // Lazy cached host CUA capability state (`computer-use` visibility in `/` skills).
  let cachedComputerUse = true
  let computerUseLoaded = false
  let computerUseInFlight: Promise<boolean> | undefined
  const ensureHostComputerUse = (): Promise<boolean> => {
    if (computerUseLoaded || typeof deps.remote.health !== 'function') return Promise.resolve(cachedComputerUse)
    if (computerUseInFlight !== undefined) return computerUseInFlight
    const task = deps.remote
      .health()
      .then((result) => {
        if (result.ok && result.value.hostCapabilities !== undefined) {
          cachedComputerUse = result.value.hostCapabilities.computerUse
          computerUseLoaded = true
        }
        return cachedComputerUse
      })
      .catch(() => cachedComputerUse)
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

  const inflightCommandFetches = new Map<string, Promise<AcpNativeCommandDirectory | undefined>>()

  const ensureSessionCommands = async (
    sessionId: SessionId,
    provider: string,
    callerSignal?: AbortSignal,
  ): Promise<AcpNativeCommandDirectory | undefined> => {
    // Ensure model/command probe discovery is kicked off for blank conversations.
    void deps.loadModelCatalog().catch(() => undefined)
    const cached = deps.commandStore.get(sessionId, provider)
    if (cached.settled && cached.directory !== undefined) return cached.directory

    const key = `${sessionId}\0${provider}`
    let shared = inflightCommandFetches.get(key)
    if (shared === undefined) {
      shared = (async () => {
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(), COMMAND_FETCH_TIMEOUT_MS)
        try {
          const stream = deps.remote.agentSessionFollow({ sessionId, provider }, abort.signal)
          const iterator = stream[Symbol.asyncIterator]()
          try {
            const first = await iterator.next()
            if (!first.done) {
              const directory = first.value.snapshot?.nativeCommands
              deps.commandStore.publish(sessionId, provider, directory)
              return directory
            }
          } finally {
            abort.abort()
            void iterator.return?.().catch(() => undefined)
          }
        } catch {
          /* fall back to whatever is already in commandStore */
        } finally {
          clearTimeout(timer)
        }
        return deps.commandStore.get(sessionId, provider).directory
      })().finally(() => {
        if (inflightCommandFetches.get(key) === shared) inflightCommandFetches.delete(key)
      })
      inflightCommandFetches.set(key, shared)
    }

    if (callerSignal === undefined) return await shared
    if (callerSignal.aborted) return cached.directory
    return await Promise.race([
      shared,
      new Promise<AcpNativeCommandDirectory | undefined>((resolve) => {
        callerSignal.addEventListener('abort', () => resolve(deps.commandStore.get(sessionId, provider).directory), {
          once: true,
        })
      }),
    ])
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
      modelSub?.()
      commandSub()
      settingsSub()
      routesSub()
      defaultSub()
    }
  }

  const wrapCommandSource = (orig: InputTriggerSourceLike): InputTriggerSourceLike => ({
    ...orig,
    trigger: '/',
    name: 'command',
    async candidates(session, req) {
      const route = await resolveRouteAsync(session.sessionId)
      if (route === undefined) return orig.candidates(session, req)
      const [dshRows, directory] = await Promise.all([
        orig.candidates(session, { ...req, query: '' }).catch(() => [] as readonly TriggerCandidateLike[]),
        ensureSessionCommands(session.sessionId, route.provider, req.signal),
      ])
      if (req.signal.aborted) return []
      return buildAcpCommandCandidates({
        directory,
        dshRows,
        profileId: route.profileId,
        profile: route.profile,
        query: req.query,
        translate: deps.translate,
      })
    },
    onPick(pick) {
      const value = pick.candidate.value
      if (typeof value === 'string' && value.startsWith(ACP_EXTERNAL_COMMAND_VALUE_PREFIX)) {
        const commandName = value.slice(ACP_EXTERNAL_COMMAND_VALUE_PREFIX.length)
        return { text: `/${commandName} ` }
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
      const external = deps.commandStore.get(session.sessionId, route.provider).directory?.commands.map((c) => c.name)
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
      const [route, rows, hasComputerUse] = await Promise.all([
        resolveRouteAsync(session.sessionId),
        orig.candidates(session, req),
        ensureHostComputerUse(),
      ])
      if (route === undefined || rows.length === 0) return rows
      const directory =
        deps.commandStore.get(session.sessionId, route.provider).directory ??
        (await ensureSessionCommands(session.sessionId, route.provider, req.signal))
      const excluded = excludedAcpMenuSkills({
        profileId: route.profileId,
        profile: route.profile,
        settings: deps.settingsScope.getSnapshot().value,
        hasComputerUse,
        directory,
      })
      return rows.filter((row) => !excluded.has(row.name))
    },
    lexicon(session) {
      const names = orig.lexicon?.(session)
      if (names === undefined) return undefined
      const route = resolveRouteSync(session.sessionId)
      if (route === undefined) return names
      const excluded = excludedAcpMenuSkills({
        profileId: route.profileId,
        profile: route.profile,
        settings: deps.settingsScope.getSnapshot().value,
        hasComputerUse: cachedComputerUse,
        directory: deps.commandStore.get(session.sessionId, route.provider).directory,
      })
      return names.filter((name) => !excluded.has(name))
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
    const live = service.live
    const sources = live?.sources
    if (!Array.isArray(sources)) return

    const wrapIfTarget = (src: InputTriggerSourceLike): InputTriggerSourceLike | undefined => {
      if (src.trigger !== '/') return undefined
      if (src.name === 'command') return wrapCommandSource(src)
      if (src.name === 'skill') return wrapSkillSource(src)
      return undefined
    }

    const activeWrappers = new Map<InputTriggerSourceLike, InputTriggerSourceLike>()
    const controllers = (): readonly InputTriggerControllerLike[] =>
      live?.controllers?.values === undefined ? [] : [...live.controllers.values]

    const replaceInControllers = (from: InputTriggerSourceLike, to: InputTriggerSourceLike): void => {
      for (const controller of controllers()) {
        try {
          controller.sourceRemoved?.(from)
          controller.sourceAdded?.(to)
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

    for (let index = 0; index < sources.length; index++) {
      const orig = sources[index]!
      const wrapped = wrapIfTarget(orig)
      if (wrapped === undefined) continue
      sources[index] = wrapped
      activeWrappers.set(wrapped, orig)
      replaceInControllers(orig, wrapped)
    }

    const origRegisterSource = service.registerSource.bind(service)
    const patchedRegisterSource = (src: InputTriggerSourceLike): (() => void) => {
      const wrapped = wrapIfTarget(src)
      if (wrapped === undefined) return origRegisterSource(src)
      activeWrappers.set(wrapped, src)
      const unregister = origRegisterSource(wrapped)
      return () => {
        activeWrappers.delete(wrapped)
        unregister()
      }
    }
    try {
      ;(service as { registerSource: typeof patchedRegisterSource }).registerSource = patchedRegisterSource
    } catch {
      /* read-only proxy fallback: already-registered sources remain wrapped in live.sources */
    }

    const invalidateCua = (): void => {
      computerUseLoaded = false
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
        offPluginChanged()
        offReset()
        offCommands()
        try {
          if ((service as { registerSource: unknown }).registerSource === patchedRegisterSource) {
            ;(service as { registerSource: typeof origRegisterSource }).registerSource = origRegisterSource
          }
        } catch {
          /* ignore */
        }
        for (const [wrapped, orig] of activeWrappers.entries()) {
          const at = sources.indexOf(wrapped)
          if (at >= 0) {
            sources[at] = orig
            replaceInControllers(wrapped, orig)
          }
        }
        activeWrappers.clear()
      },
      'dsh-acp: input trigger integration',
    )
  })
}

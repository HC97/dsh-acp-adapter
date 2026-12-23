import { createElement as h, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconGaugeOutlineMedium, IconRefreshOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  accountPreviewExpiresAt,
  accountUsageLinks,
  accountUsageProvider,
  type AcpAccountProvider,
  type AcpAccountUsageView,
} from '../../contract/account-usage.ts'
import { acpProbeConfigKey, retiredAgentReason, type AcpAgentConfig } from '../../contract/agent-config.ts'
import { sortedAgentIds, type AcpScopeSnapshot } from '../data/logic.ts'
import type { AccountResult } from './account-query.ts'
import { AccountUsageContent } from './AccountUsageRow.ts'
import { profileIcon } from './AgentIcon.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import styles from './AcpAccountSettingsSection.module.css'

export const ACP_ACCOUNTS_SECTION_ID = 'acp-accounts'
const SECTION_REGISTRANT = 'acp-account-settings'

export interface AcpAccountSettingsDeps {
  settingsScope: {
    getSnapshot(): AcpScopeSnapshot
    subscribe(cb: () => void): () => void
  }
  readAccountUsage: AcpSectionWire['accountUsage']
  formatLocale: () => string
}

export interface AccountQuotaTarget {
  readonly id: string
  readonly provider: AcpAccountProvider
  readonly configKey: string
}

export interface AccountQuotaEntry extends AccountResult {
  readonly configKey: string
}

export interface AccountQuotaController {
  getSnapshot(): Readonly<Record<string, AccountQuotaEntry>>
  subscribe(listener: () => void): () => void
  activate(): void
  syncTargets(targets: readonly AccountQuotaTarget[]): void
  expire(): void
  refresh(target: AccountQuotaTarget): void
  refreshAll(targets: readonly AccountQuotaTarget[]): void
  dispose(): void
}

function canPeekProvider(provider: AcpAccountProvider): boolean {
  return provider === 'codex' || provider === 'devin' || provider === 'antigravity'
}

function isReusableSnapshot(view: AcpAccountUsageView | null | undefined, provider: AcpAccountProvider): boolean {
  return Boolean(
    view &&
    view.provider === provider &&
    view.status === 'ready' &&
    !view.stale &&
    accountPreviewExpiresAt(view) > Date.now(),
  )
}

/**
 * Mount- and click-driven quota loader for Settings -> Account & Balance.
 * Local expiration can hide stale data, but never schedules a new query.
 */
export function createAccountQuotaController(readAccountUsage: AcpSectionWire['accountUsage']): AccountQuotaController {
  const entries = new Map<string, AccountQuotaEntry>()
  const generations = new Map<string, number>()
  const listeners = new Set<() => void>()
  let active = true
  let snapshot: Readonly<Record<string, AccountQuotaEntry>> = {}

  let timer: ReturnType<typeof setTimeout> | undefined
  const publish = () => {
    clearTimeout(timer)
    const now = Date.now()
    let nextExpiry = Infinity
    for (const [id, entry] of entries) {
      const view = entry.view
      if (!view || view.checkedAt === null || !(view.windows.length || view.plan !== null || view.credits !== null))
        continue
      const expiry = accountPreviewExpiresAt(view)
      if (expiry <= now || view.checkedAt > now)
        entries.set(id, { configKey: entry.configKey, phase: entry.phase === 'reading' ? 'reading' : 'expired' })
      else nextExpiry = Math.min(nextExpiry, expiry)
    }
    if (Number.isFinite(nextExpiry)) timer = setTimeout(publish, nextExpiry - now)
    const next: Record<string, AccountQuotaEntry> = {}
    for (const [id, entry] of entries) next[id] = entry
    snapshot = next
    for (const listener of listeners) listener()
  }

  const bumpGeneration = (id: string): number => {
    const next = (generations.get(id) ?? 0) + 1
    generations.set(id, next)
    return next
  }

  const load = async (target: AccountQuotaTarget, force: boolean): Promise<void> => {
    if (!active) return
    const generation = bumpGeneration(target.id)
    const existing = entries.get(target.id)
    const priorView = existing && existing.configKey === target.configKey ? existing.view : undefined
    entries.set(target.id, {
      configKey: target.configKey,
      phase: 'reading',
      ...(priorView ? { view: priorView } : {}),
    })
    publish()

    if (!force && canPeekProvider(target.provider)) {
      let peeked: AcpAccountUsageView | null
      try {
        peeked = await readAccountUsage(target.id, false, true)
      } catch {
        if (!active || generations.get(target.id) !== generation) return
        entries.set(target.id, { configKey: target.configKey, phase: 'failed' })
        publish()
        return
      }
      if (!active || generations.get(target.id) !== generation) return
      if (peeked?.status === 'unsupported') {
        entries.set(target.id, { configKey: target.configKey, phase: 'done', view: peeked })
        publish()
        return
      }
      if (isReusableSnapshot(peeked, target.provider)) {
        entries.set(target.id, { configKey: target.configKey, phase: 'done', view: peeked! })
        publish()
        return
      }
      if (
        peeked &&
        peeked.provider === target.provider &&
        peeked.stale &&
        accountPreviewExpiresAt(peeked) > Date.now()
      ) {
        entries.set(target.id, { configKey: target.configKey, phase: 'reading', view: peeked })
        publish()
      }
    }

    let current: AcpAccountUsageView | null
    try {
      current = await readAccountUsage(target.id, true)
    } catch {
      if (!active || generations.get(target.id) !== generation) return
      entries.set(target.id, { configKey: target.configKey, phase: 'failed' })
      publish()
      return
    }
    if (!active || generations.get(target.id) !== generation) return
    if (current && (current.provider === target.provider || !current.provider)) {
      entries.set(target.id, { configKey: target.configKey, phase: 'done', view: current })
    } else {
      entries.set(target.id, { configKey: target.configKey, phase: 'failed' })
    }
    publish()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    expire() {
      if (active) publish()
    },
    activate() {
      active = true
    },
    syncTargets(targets) {
      if (!active) return
      const keep = new Set(targets.map((target) => target.id))
      let removed = false
      for (const id of [...entries.keys()]) {
        if (!keep.has(id)) {
          bumpGeneration(id)
          entries.delete(id)
          removed = true
        }
      }
      if (removed) publish()
      for (const target of targets) {
        const current = entries.get(target.id)
        if (!current || current.configKey !== target.configKey) void load(target, false)
      }
    },
    refresh(target) {
      void load(target, true)
    },
    refreshAll(targets) {
      for (const target of targets) {
        if (entries.get(target.id)?.phase !== 'reading') void load(target, true)
      }
    },
    dispose() {
      active = false
      clearTimeout(timer)
      for (const id of [...generations.keys()]) bumpGeneration(id)
      entries.clear()
      snapshot = {}
    },
  }
}

interface AgentItem {
  readonly id: string
  readonly config: AcpAgentConfig
  readonly configKey: string
  readonly rawProvider: AcpAccountProvider | undefined
  readonly provider: AcpAccountProvider | undefined
  readonly links: ReturnType<typeof accountUsageLinks>
}

export interface ExternalAgentsQuotaSectionProps {
  deps: AcpAccountSettingsDeps
  t: AcpTranslate
  mayReadAccount?: boolean
}

function normalizeRawAgentConfig(raw: Partial<AcpAgentConfig> | undefined): AcpAgentConfig | undefined {
  if (!raw || typeof raw !== 'object' || typeof raw.command !== 'string') return undefined
  const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === 'string') : []
  const env: Record<string, string> = {}
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : raw.command,
    command: raw.command,
    args,
    env,
    ...(typeof raw.loginHint === 'string' ? { loginHint: raw.loginHint } : {}),
    ...(raw.runtime !== undefined ? { runtime: raw.runtime } : {}),
    ...(typeof raw.catalogId === 'string' ? { catalogId: raw.catalogId } : {}),
    ...(Array.isArray(raw.openCodeProjectTools) ? { openCodeProjectTools: raw.openCodeProjectTools } : {}),
  }
}

export function ExternalAgentsQuotaSection({
  deps,
  t,
  mayReadAccount = true,
}: ExternalAgentsQuotaSectionProps): ReactNode {
  const { settingsScope, readAccountUsage, formatLocale } = deps
  const subscribeScope = useCallback((listener: () => void) => settingsScope.subscribe(listener), [settingsScope])
  const readScope = useCallback(() => settingsScope.getSnapshot(), [settingsScope])
  const scope = useSyncExternalStore(subscribeScope, readScope)
  const agents = scope.status === 'ready' ? (scope.value?.agents ?? {}) : {}

  const items: AgentItem[] = useMemo(() => {
    if (scope.status !== 'ready') return []
    return sortedAgentIds(agents).flatMap((id) => {
      const config = normalizeRawAgentConfig(agents[id])
      if (!config || retiredAgentReason(id, config)) return []
      const rawProvider = accountUsageProvider(id, config)
      return [
        {
          id,
          config,
          configKey: acpProbeConfigKey(config),
          rawProvider,
          provider: mayReadAccount ? rawProvider : undefined,
          links: accountUsageLinks(id, config),
        },
      ]
    })
  }, [scope.status, agents, mayReadAccount])

  const targets: AccountQuotaTarget[] = useMemo(
    () =>
      items.flatMap((item) =>
        item.provider ? [{ id: item.id, provider: item.provider, configKey: item.configKey }] : [],
      ),
    [items],
  )
  const targetsKey = useMemo(
    () => targets.map((target) => `${target.id}:${target.provider}:${target.configKey}`).join('\n'),
    [targets],
  )
  const targetsRef = useRef(targets)
  targetsRef.current = targets

  const controller = useMemo(() => createAccountQuotaController(readAccountUsage), [readAccountUsage])
  const results = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  useEffect(() => {
    controller.activate()
    controller.syncTargets(targetsRef.current)
    const page = typeof document === 'undefined' ? undefined : document
    const resume = () => {
      if (!page?.hidden) controller.expire()
    }
    page?.addEventListener('visibilitychange', resume)
    return () => {
      page?.removeEventListener('visibilitychange', resume)
      controller.dispose()
    }
  }, [controller])

  useEffect(() => {
    controller.syncTargets(targetsRef.current)
  }, [controller, targetsKey])

  const refreshingAny = targets.some((target) => results[target.id]?.phase === 'reading')
  const locale = formatLocale()

  const handleRefreshAll = useCallback(() => {
    controller.refreshAll(targetsRef.current)
  }, [controller])

  return h(
    'section',
    {
      className: styles.block,
      'aria-label': t('externalAgentsQuotaTitle'),
      'data-dsh-acp-external-accounts': '',
    },
    h(
      'header',
      { className: styles.header },
      h(
        'div',
        { className: styles.heading },
        h('h3', { className: styles.title }, t('externalAgentsQuotaTitle')),
        h('p', { className: styles.hint }, t('externalAgentsQuotaHint')),
      ),
      targets.length > 0 &&
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            className: styles.refreshButton,
            disabled: refreshingAny,
            onClick: handleRefreshAll,
          },
          h(IconRefreshOutlineMedium, { size: 14 }),
          refreshingAny ? t('externalAgentsQuotaRefreshing') : t('externalAgentsQuotaRefreshAll'),
        ),
    ),
    scope.status === 'loading'
      ? h('div', { className: styles.card }, h('p', { className: styles.empty, role: 'status' }, t('settingsLoading')))
      : scope.status === 'unavailable'
        ? h(
            'div',
            { className: styles.card },
            h('p', { className: styles.empty, role: 'status' }, t('settingsUnavailable')),
          )
        : items.length === 0
          ? h('div', { className: styles.card }, h('p', { className: styles.empty }, t('externalAgentsQuotaEmpty')))
          : h(
              'ul',
              { className: styles.list },
              items.map((item) => {
                const entry = results[item.id]
                const activeEntry = entry && entry.configKey === item.configKey ? entry : undefined
                const queryPhase = item.provider ? (activeEntry?.phase ?? 'reading') : 'idle'
                const isReading = queryPhase === 'reading'
                const refreshText = isReading
                  ? t('externalAgentsQuotaRefreshing')
                  : activeEntry?.view?.status === 'ready'
                    ? t('accountRefresh')
                    : t('accountRetry')
                const target: AccountQuotaTarget | undefined = item.provider
                  ? { id: item.id, provider: item.provider, configKey: item.configKey }
                  : undefined
                const query = {
                  phase: queryPhase,
                  ...(activeEntry?.view ? { view: activeEntry.view } : {}),
                  refresh: () => {
                    if (target) controller.refresh(target)
                  },
                }

                return h(
                  'li',
                  { key: item.id, className: styles.agentCard, 'data-dsh-acp-account-card': item.id },
                  h(
                    'div',
                    { className: styles.agentHeader },
                    h(
                      'div',
                      { className: styles.agentIdentity },
                      profileIcon(item.id, item.config, 20),
                      h('span', { className: styles.agentName }, item.config.name),
                    ),
                    target &&
                      h(
                        Button,
                        {
                          variant: 'ghost',
                          size: 'sm',
                          className: styles.refreshButton,
                          disabled: isReading,
                          onClick: () => controller.refresh(target),
                        },
                        h(IconRefreshOutlineMedium, { size: 14 }),
                        refreshText,
                      ),
                  ),
                  h(
                    'div',
                    { className: styles.agentBody },
                    item.provider || item.links.length > 0
                      ? h(AccountUsageContent, {
                          id: item.id,
                          provider: item.provider,
                          read: item.provider ? readAccountUsage : undefined,
                          links: item.links,
                          locale,
                          query,
                          hideRefresh: Boolean(item.provider),
                          t,
                        })
                      : h(
                          'p',
                          { className: styles.unsupported, role: 'status' },
                          t(item.rawProvider && !mayReadAccount ? 'accountUnavailable' : 'accountNotProvided'),
                        ),
                  ),
                )
              }),
            ),
  )
}

function AcpAccountsSectionIcon({ size }: PropsRuntime<'settings.section.icon'>): ReactNode {
  return h(IconGaugeOutlineMedium, { size })
}

/**
 * Register a dedicated `settings.section` (`id: 'acp-accounts'`) and matching navigation icon
 * below native Account & Balance (`order: -10`). `SettingsRoot` mounts only the currently
 * selected section via `settings.section.view`, so quotas are queried strictly when entering
 * this page and never collide with native `account` or wrap cross-package shell portals.
 */
export function installAcpAccountSettingsSection(ctx: Context, deps: AcpAccountSettingsDeps): void {
  const t = ctx.locale.bind('settings.acp')

  const AcpAccountSection = (props: Partial<PropsRuntime<'settings.section'>> & { t?: AcpTranslate }): ReactNode => {
    const mayReadAccount = props.useRemoteAccess ? props.useRemoteAccess('dshAcp/accountUsage') === true : true
    return h(
      'div',
      { className: styles.standalone },
      h(ExternalAgentsQuotaSection, { deps, t: props.t ?? t, mayReadAccount }),
    )
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: ACP_ACCOUNTS_SECTION_ID,
        order: -9,
        registrant: SECTION_REGISTRANT,
        label: () => t('externalAgentsAccountSectionNav'),
        locale: 'settings.acp',
      },
      AcpAccountSection,
    ),
  )

  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: ACP_ACCOUNTS_SECTION_ID,
        registrant: SECTION_REGISTRANT,
      },
      AcpAccountsSectionIcon,
    ),
  )
}

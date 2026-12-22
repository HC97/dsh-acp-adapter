import { createElement as h, useEffect, useState, type ReactNode } from 'react'
import { StateDot, Switch, IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { resolveAcpSupplements, type AcpSupplementKey } from '../../contract/supplements.ts'
import type { AcpPanelSnapshot } from '../data/stores/panel-store.ts'
import { StoragePreferenceSection } from './StoragePreferenceSection.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import type { AcpLocaleKey } from './locales.ts'
import css from './AcpSection.module.css'

export function AgentPreferences({
  t,
  panel,
  snapshot,
  readOnly,
  mayReadStorage,
  maySchedule,
}: {
  t: AcpTranslate
  panel: AcpSectionWire
  snapshot: AcpPanelSnapshot
  readOnly: boolean
  mayReadStorage: boolean
  maySchedule: boolean
}) {
  const { settings } = snapshot
  const [saving, setSaving] = useState(false)
  const [maintenanceOpen, setMaintenanceOpen] = useState(false)
  const showMaintenance = mayReadStorage && !readOnly
  // Losing access unmounts the disclosure. A new one starts closed.
  useEffect(() => {
    if (!showMaintenance) setMaintenanceOpen(false)
  }, [showMaintenance])
  if (settings.status !== 'ready') return null
  const save = async (write: () => Promise<string | undefined>) => {
    setSaving(true)
    try {
      if ((await write()) !== undefined) panel.notifyOutcome?.('save-failed')
    } catch {
      panel.notifyOutcome?.('save-failed')
    } finally {
      setSaving(false)
    }
  }
  const toggle = (
    key: AcpLocaleKey,
    checked: boolean,
    write: (enabled: boolean) => Promise<string | undefined>,
    extraDisabled = false,
  ) =>
    h(
      'div',
      { className: css.preferenceRow, key },
      h('span', null, t(key)),
      h(Switch, {
        label: t(key),
        checked,
        disabled: readOnly || saving || extraDisabled,
        onChange: (enabled: boolean) => save(() => write(enabled)),
      }),
    )
  const supplementItem = (
    supplementKey: AcpSupplementKey,
    labelKey: AcpLocaleKey,
    hintKey: AcpLocaleKey,
    checked: boolean,
    nested = false,
    extraDisabled = false,
  ) =>
    h(
      'div',
      {
        key: supplementKey,
        className: nested
          ? `${css.supplementItem} ${css.supplementNested}${extraDisabled ? ` ${css.supplementDisabled}` : ''}`
          : css.supplementItem,
      },
      toggle(labelKey, checked, (enabled) => panel.setSupplement(supplementKey, enabled), extraDisabled),
      h('p', { className: css.hint }, t(hintKey)),
    )
  const group = (title: AcpLocaleKey, summary: string, content: ReactNode, onOpen?: (open: boolean) => void) =>
    h(
      'details',
      {
        className: css.settingGroup,
        onToggle: onOpen
          ? (event: { currentTarget: HTMLDetailsElement }) => onOpen(event.currentTarget.open)
          : undefined,
      },
      h(
        'summary',
        null,
        h('span', null, t(title)),
        h('span', { className: css.settingValue }, summary),
        h(IconChevronDownOutlineMedium, { size: 14 }),
      ),
      content,
    )
  const supplements = resolveAcpSupplements(settings.acpSupplements)
  const createAgentSessionTool = settings.createAgentSessionTool === true
  const cleanOnArchive = settings.cleanOnArchive === true
  const hostCaps = snapshot.health.hostCapabilities
  const linkedRow = (
    key: string,
    titleKey: AcpLocaleKey,
    descKey: AcpLocaleKey,
    active: boolean | undefined,
    statusText: string,
  ) =>
    h(
      'div',
      { key, className: css.supplementsOverviewRow, 'data-dsh-acp-host-linked-item': key },
      h(
        'div',
        { className: css.supplementsLinkedRowHead },
        h('span', { className: css.supplementsOverviewLabel }, t(titleKey)),
        h(
          'span',
          { className: css.supplementsLinkedStatus, role: 'status' },
          h(StateDot, { state: active === true ? 'done' : 'idle', size: 7 }),
          statusText,
        ),
      ),
      h('p', { className: css.hint }, t(descKey)),
    )
  const booleanStatus = (value: boolean | undefined, activeKey: AcpLocaleKey = 'hostLinkedActive'): string =>
    value === undefined ? t('hostLinkedFollow') : value ? t(activeKey) : t('hostLinkedInactive')
  const mcpActive =
    hostCaps === undefined ? undefined : hostCaps.externalMcpToolCount > 0 || hostCaps.mcpResources === true
  const mcpStatus =
    hostCaps === undefined
      ? t('hostLinkedFollow')
      : hostCaps.externalMcpToolCount > 0
        ? t('hostLinkedMcpCount', { count: hostCaps.externalMcpToolCount })
        : hostCaps.mcpResources
          ? t('hostLinkedMcpResources')
          : t('hostLinkedMcpEmpty')
  const enabledSupplementsCount = [
    supplements.office,
    supplements.schedule,
    supplements.cordisInspect,
    supplements.agyReadImageFallback,
    createAgentSessionTool,
  ].filter(Boolean).length
  const supplementsSummary =
    enabledSupplementsCount === 0
      ? t('supplementsSummaryDefault')
      : t('supplementsSummaryEnabled', { count: enabledSupplementsCount })
  return h(
    'div',
    { className: css.settings },
    group(
      'supplementsSettings',
      supplementsSummary,
      h(
        'div',
        { className: css.preferences, 'data-dsh-acp-supplements': '' },
        h('p', { className: css.hint }, t('supplementsIntro')),
        h(
          'div',
          { className: css.supplementsOverview },
          h(
            'div',
            { className: css.supplementsOverviewRow },
            h('span', { className: css.supplementsOverviewLabel }, t('supplementsBaseTitle')),
            h('p', { className: css.hint }, t('supplementsBaseDesc')),
          ),
          h(
            'div',
            { className: css.supplementsOverviewRow },
            h('span', { className: css.supplementsOverviewLabel }, t('supplementsAutoTitle')),
            h('p', { className: css.hint }, t('supplementsAutoDesc')),
          ),
        ),
        h('h3', { className: css.preferencesTitle }, t('supplementsLinkedTitle')),
        h('p', { className: css.hint }, t('supplementsLinkedDesc')),
        h(
          'div',
          { className: css.supplementsOverview, 'data-dsh-acp-host-linked': '' },
          linkedRow(
            'computer-use',
            'linkedComputerUseTitle',
            'linkedComputerUseDesc',
            hostCaps?.computerUse,
            booleanStatus(hostCaps?.computerUse),
          ),
          linkedRow('external-mcp', 'linkedExternalMcpTitle', 'linkedExternalMcpDesc', mcpActive, mcpStatus),
          linkedRow('forge', 'linkedForgeTitle', 'linkedForgeDesc', hostCaps?.forge, booleanStatus(hostCaps?.forge)),
          linkedRow(
            'worktree',
            'linkedWorktreeTitle',
            'linkedWorktreeDesc',
            hostCaps?.worktree,
            booleanStatus(hostCaps?.worktree, 'hostLinkedActiveForkGated'),
          ),
        ),
        h('h3', { className: css.preferencesTitle }, t('supplementsOptionalTitle')),
        supplementItem('office', 'supplementOffice', 'supplementOfficeHint', supplements.office),
        supplementItem(
          'agyReadImageFallback',
          'supplementAgyReadImageFallback',
          'supplementAgyReadImageFallbackHint',
          supplements.agyReadImageFallback,
          true,
          !supplements.office,
        ),
        supplementItem('schedule', 'supplementSchedule', 'supplementScheduleHint', supplements.schedule),
        supplementItem(
          'cordisInspect',
          'supplementCordisInspect',
          'supplementCordisInspectHint',
          supplements.cordisInspect,
        ),
        h(
          'div',
          { key: 'createAgentSessionTool', className: css.supplementItem },
          toggle('createAgentSessionTool', createAgentSessionTool, (enabled) =>
            panel.setSessionTool('createAgentSessionTool', enabled),
          ),
          h('p', { className: css.hint }, t('createAgentSessionToolHint')),
        ),
      ),
    ),
    showMaintenance &&
      group(
        'maintenanceSettings',
        t('storageTitle'),
        h(
          'div',
          { className: css.preferences, 'data-dsh-acp-maintenance': '' },
          h(
            'div',
            { key: 'cleanOnArchive', className: css.supplementItem },
            toggle('cleanOnArchive', cleanOnArchive, (enabled) =>
              panel.setCleanOnArchive ? panel.setCleanOnArchive(enabled) : Promise.resolve(undefined),
            ),
            h('p', { className: css.hint }, t('cleanOnArchiveHint')),
          ),
          maintenanceOpen ? h(StoragePreferenceSection, { t, panel, maySchedule }) : null,
        ),
        setMaintenanceOpen,
      ),
  )
}

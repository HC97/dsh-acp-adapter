import { createElement as h, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  IconChevronDownOutlineMedium,
  IconCheckOutlineMedium,
  IconCodeOutlineMedium,
  IconEnhanceOutlineMedium,
  IconPlanOutlineMedium,
  IconQuestionOutlineMedium,
  IconRefreshOutlineMedium,
  IconSlidersTwoOutlineMedium,
  IconTerminalOutlineMedium,
  IconWarningTriangleOutlineMedium,
  Menu,
  Tooltip,
  focusWithoutRing,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { bypassChoice } from './agent-session-controls.ts'
import type { AgentControlChoice, AgentControlGroup, AgentControlTranslate } from './agent-session-controls.ts'
import { isCollaborationModeOption, isPlanChoiceValue } from './agent-control-localization.ts'
import { adapterPackage } from './portal-scope.ts'
import css from './AcpAgentControl.module.css'
import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'
import { NativeCommandDirectory } from './NativeCommandDirectory.ts'

const MAX_FLATTENED_GROUP_CHOICES = 5

type Props = {
  readonly groups: readonly AgentControlGroup[]
  readonly nativeCommands?: AcpNativeCommandDirectory & { readonly owner: string }
  readonly footer?: readonly MenuEntry[]
  readonly label: string
  readonly agentIcon?: ReactNode
  readonly primaryGroup?: AgentControlGroup | undefined
  readonly pendingIntent?: boolean
  readonly status?: string | undefined
  readonly unconfirmed?: boolean
  readonly actions?: readonly { id: string; label: string; run(): void }[]
  readonly t: AgentControlTranslate
  readonly open: boolean
  readonly disabled?: boolean
  readonly side?: 'top' | 'bottom'
  readonly align?: 'start' | 'end'
  readonly onOpenChange: (open: boolean) => void
  readonly onSelect: (choice: AgentControlChoice) => void
  readonly onSelectCommand?: (command: AcpNativeCommandDirectory['commands'][number]) => void
}

function normalizedChoiceKey(choice: AgentControlChoice | undefined): string | undefined {
  const write = choice?.write
  const raw = write?.kind === 'mode' ? write.id : write?.value
  return typeof raw === 'string'
    ? raw
        .trim()
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
    : undefined
}

/** Known ACP ids only select artwork. They never grant a permission or add a setting. */
function controlIcon(group: AgentControlGroup | undefined, choice: AgentControlChoice | undefined, size: number) {
  if (bypassChoice(group, choice)) return h(IconWarningTriangleOutlineMedium, { size })
  const key = normalizedChoiceKey(choice)
  switch (key) {
    case 'accept-edits':
    case 'acceptedits':
    case 'code':
    case 'build':
    case 'normal':
      return h(IconCodeOutlineMedium, { size })
    case 'auto':
    case 'auto-review':
    case 'autoreview':
    case 'on-failure':
    case 'full-auto':
    case 'fullauto':
    case 'agent':
    case 'smart':
      return h(IconEnhanceOutlineMedium, { size })
    case 'ask':
    case 'always-ask':
    case 'suggest':
    case 'untrusted':
    case 'on-request':
      return h(IconQuestionOutlineMedium, { size })
    case 'plan':
    case 'plan-mode':
      return h(IconPlanOutlineMedium, { size })
    default:
      if (group && isCollaborationModeOption(group) && key === 'default') return h(IconCodeOutlineMedium, { size })
      return h(IconSlidersTwoOutlineMedium, { size })
  }
}

function isPlanChoice(choice: AgentControlChoice | undefined): boolean {
  const write = choice?.write
  const value = write?.kind === 'mode' ? write.id : write?.value
  return isPlanChoiceValue(value)
}

/** Unified single-trigger session control; secondary groups with <= 5 choices flatten into first-level sections. */
export function AgentSessionMenu({
  groups,
  nativeCommands,
  footer,
  label,
  agentIcon,
  primaryGroup,
  pendingIntent,
  status,
  unconfirmed,
  actions,
  t,
  open,
  disabled,
  side = 'top',
  align = 'start',
  onOpenChange,
  onSelect,
  onSelectCommand,
}: Props): ReactNode {
  const [directoryConnection, setDirectoryConnection] = useState<string | null>(null)
  useEffect(() => setDirectoryConnection(null), [nativeCommands?.connectionId])
  const anchor = useRef<HTMLButtonElement>(null)
  const main = primaryGroup?.choices.find((choice) => choice.current)
  const warn = bypassChoice(primaryGroup, main)
  const secondaryGroups = groups.filter((item) => item.id !== primaryGroup?.id)
  const collabGroup = secondaryGroups.find(isCollaborationModeOption)
  const collabChoice = collabGroup?.choices.find((choice) => choice.current)
  const primaryIsPlan = isPlanChoice(main)
  const collabIsPlan = isPlanChoice(collabChoice)
  const planActive = !unconfirmed && (primaryIsPlan || collabIsPlan)
  const triggerText =
    !unconfirmed && !primaryIsPlan && collabIsPlan ? `${label} · ${t('collabTriggerPlanSuffix')}` : label
  const secondaryDetails = secondaryGroups
    .filter((group) => group.current)
    .map((group) => `${group.name} · ${group.current}`)
  const title = [
    ...(primaryGroup ? [primaryGroup.name, triggerText] : [t('agentControlTooltip')]),
    ...secondaryDetails,
    ...(status ? [status] : []),
  ].join(' · ')

  const choices = new Map<string, AgentControlChoice>()
  let selectedId: string | undefined
  const selectedIds: string[] = []
  const rows = (group: AgentControlGroup, child = false): MenuEntry[] => {
    const result: MenuEntry[] = [{ type: 'label', id: `setting-title:${group.id}`, text: group.name }]
    if (group.description)
      result.push({ type: 'label', id: `setting-description:${group.id}`, text: group.description })
    group.choices.forEach((choice, index) => {
      if (choice.group !== undefined && choice.group !== group.choices[index - 1]?.group)
        result.push({ type: 'label', id: `group:${group.id}:${index}`, text: choice.group })
      const id = JSON.stringify([group.id, choice.id])
      choices.set(id, choice)
      if (!child && choice.current) {
        if (selectedId === undefined || group.id === primaryGroup?.id) selectedId = id
        selectedIds.push(id)
      }
      result.push({
        id,
        disabled: choice.disabled,
        icon: child
          ? choice.current
            ? h(IconCheckOutlineMedium, { size: 14 })
            : null
          : group.kind === 'mode' || bypassChoice(group, choice) || isCollaborationModeOption(group)
            ? controlIcon(group, choice, 14)
            : undefined,
        label: h(
          'span',
          {
            'data-plugin': adapterPackage,
            className: css.choice,
            'aria-current': choice.current || undefined,
            'data-acp-choice-current': choice.current || undefined,
          },
          choice.label,
          choice.description && h('small', { className: css.choiceDescription }, ' ', choice.description),
        ),
      })
    })
    return result
  }

  const items: MenuEntry[] = primaryGroup ? rows(primaryGroup) : []
  const flatSecondary = secondaryGroups.filter(
    (item) => item.choices.length > 0 && item.choices.length <= MAX_FLATTENED_GROUP_CHOICES,
  )
  const drillSecondary = secondaryGroups.filter(
    (item) => item.choices.length === 0 || item.choices.length > MAX_FLATTENED_GROUP_CHOICES,
  )
  for (const group of flatSecondary) {
    if (items.length > 0) items.push({ type: 'separator', id: `sep:${group.id}` })
    items.push(...rows(group))
  }
  if (items.length > 0 && (drillSecondary.length > 0 || nativeCommands || actions?.length))
    items.push({ type: 'separator', id: 'settings-divider' })
  for (const item of drillSecondary) {
    items.push({
      id: `setting:${item.id}`,
      icon: controlIcon(item, undefined, 14),
      label: h(
        'span',
        { 'data-plugin': adapterPackage, className: css.settingRow, title: item.description ?? undefined },
        h('span', { className: css.settingName }, item.name),
        ' ',
        h('span', { className: css.currentValue, title: item.current }, item.current),
      ),
      disabled: item.choices.length === 0,
      ...(item.choices.length && { submenu: rows(item, true) }),
    })
  }
  if (nativeCommands)
    items.push({ id: 'native-commands', label: t('agentCommands'), icon: h(IconTerminalOutlineMedium, { size: 14 }) })
  for (const action of actions ?? [])
    items.push({ id: `action:${action.id}`, label: action.label, icon: h(IconRefreshOutlineMedium, { size: 14 }) })
  if (items.length === 0)
    items.push({
      id: 'unavailable',
      label: h('span', null, t('agentControlUnavailable')),
      disabled: true,
    })

  const showCompactAgentIcon = !warn && !planActive && Boolean(agentIcon)

  return h(
    'span',
    {
      className: css.menuAnchor,
      'data-acp-settings-container': '',
      'data-acp-intent-pending': pendingIntent || undefined,
    },
    h(Menu, {
      open,
      portal: true,
      autoFocus: true,
      side,
      align,
      items,
      returnFocus: () => anchor.current,
      selectedId,
      ...(selectedIds.length > 0 ? { selectedIds } : {}),
      submenuBackLabel: t('agentControlBack'),
      onClose: () => onOpenChange(false),
      onSelect: (id: string) => {
        if (id === 'native-commands' && nativeCommands) {
          // The menu row unmounts before Modal captures its return-focus target.
          if (anchor.current) focusWithoutRing(anchor.current)
          onOpenChange(false)
          setDirectoryConnection(nativeCommands.connectionId)
          return
        }
        const action = actions?.find((candidate) => `action:${candidate.id}` === id)
        if (action !== undefined) {
          onOpenChange(false)
          action.run()
          return
        }
        const choice = choices.get(id)
        if (choice === undefined || choice.disabled || disabled) return
        onOpenChange(false)
        onSelect(choice)
      },
      anchor: h(Tooltip, {
        label: title,
        delayMs: 500,
        portal: true,
        side: 'top',
        disabled: open,
        children: h(
          'button',
          {
            ref: anchor,
            type: 'button',
            'data-acp-agent-menu-trigger': '',
            'data-acp-plan-active': planActive ? '' : undefined,
            'aria-description': status,
            'aria-busy': disabled || undefined,
            className: css.trigger,
            'aria-disabled': disabled || undefined,
            'aria-haspopup': 'menu',
            'aria-expanded': open,
            onClick: () => {
              if (disabled) return
              onOpenChange(!open)
            },
          },
          h(
            'span',
            { className: css.triggerIcon, 'aria-hidden': true },
            warn
              ? h(IconWarningTriangleOutlineMedium, { size: 16 })
              : planActive
                ? h(IconPlanOutlineMedium, { size: 16 })
                : h(IconSlidersTwoOutlineMedium, { size: 16 }),
          ),
          showCompactAgentIcon && h('span', { className: css.compactAgentIcon, 'aria-hidden': true }, agentIcon),
          h('span', { className: css.triggerLabel }, triggerText),
          h(IconChevronDownOutlineMedium, {
            size: 12,
            className: `${css.chevron}${open ? ` ${css.chevronOpen}` : ''}`,
          }),
        ),
      }),
      ...(footer === undefined || footer.length === 0 ? {} : { footer }),
    }),
    nativeCommands && directoryConnection === nativeCommands.connectionId
      ? h(NativeCommandDirectory, {
          key: directoryConnection,
          directory: nativeCommands,
          owner: nativeCommands.owner,
          t,
          close: () => setDirectoryConnection(null),
          ...(onSelectCommand
            ? {
                onSelectCommand: (command: AcpNativeCommandDirectory['commands'][number]) => {
                  setDirectoryConnection(null)
                  onOpenChange(false)
                  onSelectCommand(command)
                },
              }
            : {}),
        })
      : null,
  )
}

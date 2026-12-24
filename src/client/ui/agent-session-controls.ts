import type { ViewerPageTarget } from '@deepseek-ai/dsh-experimental-liveshare-protocol'
import type { AcpAgentSessionSnapshotView, AcpAgentSessionOptionWrite } from '../data/acp-remote.ts'
import type { AcpLocaleKey } from './locales.ts'
import { acpConfigOptionKind, acpSelectOption, normalizeAcpConfigOptionKey } from '../../contract/config-options.ts'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { teamModeChoices, teamModeLabel } from '../../contract/session-modes.ts'
import { disambiguateModelLabels } from '../../contract/model-labels.ts'
import {
  isCollaborationModeOption,
  isSpeedControlOption,
  localizeCollaborationChoice,
  localizeCollaborationGroupTitle,
  localizeModeChoice,
  localizeModeGroupTitle,
  localizeSpeedChoice,
  localizeSpeedGroupTitle,
} from './agent-control-localization.ts'

export function firstTurnIntentKey(
  sessionId: string,
  provider: string,
  base?: string,
  viewer?: ViewerPageTarget,
): string {
  // Each DSH mount on one origin has a separate gateway and cookie path but shares tab storage.
  // Its shell resolves API paths relative to the document directory, including from index.html.
  const path = base ? new URL(base).pathname : ''
  const mount = path.slice(0, path.lastIndexOf('/') + 1)
  // A LiveShare relay serves multiple shares from one mount. Use its injected
  // page identity, so arbitrary URL parameters never become persisted identifiers.
  return 'dsh-acp:first-turn:' + JSON.stringify([mount, viewer?.shareId ?? null, sessionId, provider])
}

export type AgentControlTranslate = (key: AcpLocaleKey, params?: Record<string, unknown>) => string
type Translate = AgentControlTranslate

export interface AgentControlChoice {
  readonly id: string
  readonly label: string
  readonly description?: string | null
  readonly group?: string
  readonly current: boolean
  readonly write: AcpAgentSessionOptionWrite
  readonly disabled: boolean
}
export interface AgentControlGroup {
  readonly preset?: boolean
  readonly permission?: boolean
  readonly collaboration?: boolean
  readonly kind: 'mode' | 'config'
  readonly id: string
  readonly name: string
  readonly current: string
  readonly description?: string | null
  readonly choices: readonly AgentControlChoice[]
}

const PERMISSION_OPTION_IDS: ReadonlySet<string> = new Set([
  'permission_mode',
  'permissionmode',
  'approval_mode',
  'approvalmode',
])

function isPermissionOptionId(id: string): boolean {
  const raw = id.startsWith('config:') ? id.slice('config:'.length) : id
  return PERMISSION_OPTION_IDS.has(normalizeAcpConfigOptionKey(raw))
}

function permissionGroup(group: AgentControlGroup) {
  return group.permission === true && isPermissionOptionId(group.id)
}

/** Permission selectors can omit the mode category. Never infer a warning from an unrelated option. */
export function bypassChoice(group: AgentControlGroup | undefined, choice: AgentControlChoice | undefined) {
  if (!group?.preset || (group.kind !== 'mode' && !permissionGroup(group))) return false
  const write = choice?.write
  const value = write?.kind === 'mode' ? write.id : write?.value
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return (
    normalized === 'bypass' ||
    normalized === 'bypasspermissions' ||
    normalized === 'danger-full-access' ||
    normalized === 'agent-full-access' ||
    normalized === 'agentfullaccess' ||
    normalized === 'never'
  )
}

/** Promote only a reported permission control or Agent mode. Other custom options stay reachable. */
export function primaryAgentControlGroup(groups: readonly AgentControlGroup[]): AgentControlGroup | undefined {
  const selectable = groups.filter((group) => group.choices.length > 0)
  return selectable.find(permissionGroup) ?? selectable.find((group) => group.kind === 'mode')
}

/** Recovery can restore only a previously delivered model which this Agent still offers. */
export function lastSuccessfulModelChoice(snapshot: AcpAgentSessionSnapshotView) {
  const model = snapshot.managedModel
  if (!model?.lastSuccessfulModel) return undefined
  const option = snapshot.configOptions?.find(({ id }) => id === model.optionId)
  if (option?.type !== 'select') return undefined
  const choices = option.options.flatMap((entry) => ('value' in entry ? [entry] : entry.options))
  const last = disambiguateModelLabels(choices.map((choice) => ({ ...choice, id: choice.value }))).find(
    ({ id }) => id === model.lastSuccessfulModel,
  )
  if (!last) return undefined
  return {
    id: last.id,
    label: last.name,
    write: { kind: 'config' as const, id: option.id, value: last.id },
    current: model.confirmed === last.id,
    disabled: !snapshot.editable && snapshot.freshness !== 'stale',
    capacityRisk: model.capacityRisks?.find(({ model }) => model === last.id),
  }
}

function isSwitchingModel(snapshot: AcpAgentSessionSnapshotView, model?: string): boolean {
  const target = model ? acpModelSelection(model) : undefined
  const reported = acpSelectOption(snapshot.configOptions, 'model')
  return Boolean(target?.kind === 'declared-model' && reported && target.value !== reported.currentValue)
}

function optionDisabledChecker(snapshot: AcpAgentSessionSnapshotView) {
  const disabled = !snapshot.editable || (snapshot.freshness !== 'live' && snapshot.preselection !== true)
  const deferredModes = snapshot.modeWritable === true ? teamModeChoices(snapshot) : []
  return {
    disabled,
    disabledFor: (write: AcpAgentSessionOptionWrite) =>
      disabled &&
      !deferredModes.some(
        ({ write: offered }) =>
          offered.kind === write.kind &&
          offered.id === write.id &&
          (offered.kind !== 'config' || (write.kind === 'config' && offered.value === write.value)),
      ),
  }
}

// The model picker has room for one speed control. If there are multiple
// candidates keep every one in the settings menu with its own name and ID.
function modelMenuSpeed(snapshot: AcpAgentSessionSnapshotView, model?: string) {
  const switching = isSwitchingModel(snapshot, model)
  const options = snapshot.configOptions?.filter((option) => {
    const category = normalizeAcpConfigOptionKey(option.category ?? '')
    if (option.id === snapshot.managedModel?.optionId || (switching && category === 'model_config')) return false
    return category === 'speed' || (!!snapshot.agentRuntime && isSpeedControlOption(option))
  })
  return options?.length === 1 ? options[0] : undefined
}

/** Extract and localize the Agent's reasoning speed control for the right-side model menu. */
export function agentSpeedControlGroup(
  snapshot: AcpAgentSessionSnapshotView,
  t: Translate,
  model?: string,
): AgentControlGroup | undefined {
  const { disabled, disabledFor } = optionDisabledChecker(snapshot)
  const option = modelMenuSpeed(snapshot, model)
  if (option) {
    const choices: AgentControlChoice[] =
      option.type === 'boolean'
        ? [false, true].map((value) => {
            const label = t(value ? 'agentControlOn' : 'agentControlOff')
            const localized = snapshot.agentRuntime
              ? localizeSpeedChoice(value, label, undefined, t)
              : { label, description: undefined }
            return {
              id: `config:${option.id}:${value}`,
              label: localized.label,
              ...(localized.description == null ? {} : { description: localized.description }),
              current: value === option.currentValue,
              write: { kind: 'config', id: option.id, value },
              disabled,
            }
          })
        : option.options.flatMap((entry) =>
            ('value' in entry ? [entry] : entry.options).map((value) => {
              const localized = snapshot.agentRuntime
                ? localizeSpeedChoice(value.value, value.name, value.description, t)
                : { label: value.name, description: value.description }
              return {
                id: `config:${option.id}:${value.value}`,
                label: localized.label,
                ...(localized.description == null ? {} : { description: localized.description }),
                ...('group' in entry ? { group: entry.name } : {}),
                current: value.value === option.currentValue,
                write: { kind: 'config' as const, id: option.id, value: value.value },
                disabled: disabledFor({ kind: 'config', id: option.id, value: value.value }),
              }
            }),
          )
    return {
      kind: 'config',
      id: `config:${option.id}`,
      name: snapshot.agentRuntime ? localizeSpeedGroupTitle(t) : option.name,
      current: choices.find((choice) => choice.current)?.label ?? String(option.currentValue),
      ...(option.description == null ? {} : { description: option.description }),
      choices,
    }
  }
  return undefined
}

/** Normalize left-side ACP settings (excluding model, reasoning, and speed); native Menu owns navigation. */
export function agentControlMenuGroups(
  snapshot: AcpAgentSessionSnapshotView,
  t: Translate,
  model?: string,
): AgentControlGroup[] {
  const groups: AgentControlGroup[] = []
  // DSH may already show the next model while the bound Agent still reports the previous one.
  const switching = isSwitchingModel(snapshot, model)
  const { disabled, disabledFor } = optionDisabledChecker(snapshot)
  const preset = !!snapshot.agentRuntime
  const speed = modelMenuSpeed(snapshot, model)
  // configOptions is canonical; legacy modes are only a fallback.
  if (!acpSelectOption(snapshot.configOptions, 'mode') && (snapshot.modes?.length ?? 0) > 0) {
    const modeChoices: AgentControlChoice[] = (snapshot.modes ?? []).map((mode) => {
      const localized = preset
        ? localizeModeChoice(mode.id, mode.name, mode.description, t)
        : { label: mode.name, description: mode.description }
      return {
        id: `mode:${mode.id}`,
        label: localized.label,
        ...(localized.description == null ? {} : { description: localized.description }),
        current: mode.id === (snapshot.pendingModeId ?? snapshot.currentModeId),
        write: { kind: 'mode', id: mode.id },
        disabled: disabledFor({ kind: 'mode', id: mode.id }),
      }
    })
    groups.push({
      preset,
      kind: 'mode',
      id: 'mode',
      name: t('agentControlMode'),
      current: modeChoices.find((choice) => choice.current)?.label ?? teamModeLabel(snapshot, t('agentControlDefault')),
      choices: modeChoices,
    })
  }
  for (const option of snapshot.configOptions ?? []) {
    if (switching && normalizeAcpConfigOptionKey(option.category ?? '') === 'model_config') continue
    const kind = acpConfigOptionKind(option)
    if (option.id === snapshot.managedModel?.optionId || kind === 'model' || kind === 'reasoning' || option === speed)
      continue
    const permission = preset && !option.category && isPermissionOptionId(option.id)
    const isModeOrPermission = preset && (kind === 'mode' || permission)
    const isCollab = preset && !isModeOrPermission && isCollaborationModeOption(option)
    const choices: AgentControlChoice[] =
      option.type === 'boolean'
        ? [false, true].map((value) => {
            const rawLabel = t(value ? 'agentControlOn' : 'agentControlOff')
            const localized = isCollab
              ? localizeCollaborationChoice(value, rawLabel, undefined, t)
              : { label: rawLabel }
            return {
              id: `config:${option.id}:${value}`,
              label: localized.label,
              ...(localized.description == null ? {} : { description: localized.description }),
              current: value === option.currentValue,
              write: { kind: 'config', id: option.id, value },
              disabled,
            }
          })
        : option.options.flatMap((entry) =>
            ('value' in entry ? [entry] : entry.options).map((value) => {
              const localized = isModeOrPermission
                ? localizeModeChoice(value.value, value.name, value.description, t)
                : isCollab
                  ? localizeCollaborationChoice(value.value, value.name, value.description, t)
                  : {
                      label: value.name,
                      ...(value.description === undefined ? {} : { description: value.description }),
                    }
              return {
                id: `config:${option.id}:${value.value}`,
                label: localized.label,
                ...(localized.description == null ? {} : { description: localized.description }),
                ...('group' in entry ? { group: entry.name } : {}),
                current:
                  value.value ===
                  (kind === 'mode' ? (snapshot.pendingModeId ?? option.currentValue) : option.currentValue),
                write: { kind: 'config' as const, id: option.id, value: value.value },
                disabled: disabledFor({ kind: 'config', id: option.id, value: value.value }),
              }
            }),
          )
    const groupName = isCollab
      ? localizeCollaborationGroupTitle(t)
      : isModeOrPermission
        ? localizeModeGroupTitle(option.name, t)
        : option.name
    groups.push({
      preset,
      permission,
      collaboration: isCollab,
      kind: kind === 'mode' ? 'mode' : 'config',
      id: `config:${option.id}`,
      name: groupName,
      current: choices.find((choice) => choice.current)?.label ?? String(option.currentValue),
      ...(option.description == null ? {} : { description: option.description }),
      choices,
    })
  }
  return groups
}

export function agentControlLabel(snapshot: AcpAgentSessionSnapshotView, t: Translate): string {
  const choices = teamModeChoices(snapshot)
  const selected =
    (snapshot.pendingModeId === undefined || snapshot.pendingModeId === null
      ? undefined
      : choices.find((choice) => choice.id === snapshot.pendingModeId)) ?? choices.find((choice) => choice.current)
  const modeText =
    snapshot.agentRuntime && selected !== undefined
      ? localizeModeChoice(selected.id, selected.name, undefined, t).label
      : teamModeLabel(snapshot, t('agentControlDefault'))
  return `${t('agentControlTitle')} · ${modeText}`
}

export function agentControlFooter(
  snapshot: AcpAgentSessionSnapshotView,
  t: Translate,
): readonly { readonly type: 'label'; readonly id: string; readonly text: string }[] {
  const footer: { readonly type: 'label'; readonly id: string; readonly text: string }[] = []
  if (snapshot.freshness === 'stale' && snapshot.preselection !== true)
    footer.push({ type: 'label', id: 'stale', text: t('agentStateStale') })
  return footer
}

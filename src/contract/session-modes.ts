import type { AcpAgentSessionSnapshotView, AcpAgentSessionOptionWrite } from './remote.ts'
import { acpConfigOptionKind, acpSelectOption, normalizeAcpConfigOptionKey } from './config-options.ts'

/** Preferred default permission modes for brand-new ACP sessions when offered by the Agent (`auto` on Antigravity/CodeBuddy, `agent` on Codex). */
export const PREFERRED_DEFAULT_ACP_MODE_IDS = ['auto', 'agent'] as const

const EXPLICIT_PERMISSION_OPTION_KEYS: ReadonlySet<string> = new Set([
  'permission_mode',
  'permissionmode',
  'approval_mode',
  'approvalmode',
])

export interface AcpPermissionModeSource {
  readonly configOptions?:
    | readonly {
        readonly id: string
        readonly category?: string | null
        readonly type?: string
        readonly currentValue?: unknown
      }[]
    | null
    | undefined
  readonly currentModeId?: string | null | undefined
  readonly modes?: { readonly currentModeId?: string | null | undefined } | null | undefined
}

/** Resolve the live permission/mode identifier governing the current ACP session turn. */
export function effectiveAcpPermissionModeId(source: AcpPermissionModeSource | undefined): string | undefined {
  if (source === undefined) return undefined
  const explicitPermission = source.configOptions?.find(
    (option) =>
      option.type === 'select' &&
      EXPLICIT_PERMISSION_OPTION_KEYS.has(normalizeAcpConfigOptionKey(option.id)) &&
      typeof option.currentValue === 'string' &&
      option.currentValue.length > 0,
  )
  if (explicitPermission !== undefined && typeof explicitPermission.currentValue === 'string') {
    return explicitPermission.currentValue
  }
  const modeOption = source.configOptions?.find(
    (option) =>
      option.type === 'select' &&
      acpConfigOptionKind(option) === 'mode' &&
      typeof option.currentValue === 'string' &&
      option.currentValue.length > 0,
  )
  if (modeOption !== undefined && typeof modeOption.currentValue === 'string') {
    return modeOption.currentValue
  }
  const legacyModeId = source.currentModeId ?? source.modes?.currentModeId
  return typeof legacyModeId === 'string' && legacyModeId.length > 0 ? legacyModeId : undefined
}

export function teamModeChoices(snapshot: AcpAgentSessionSnapshotView) {
  const option = acpSelectOption(snapshot.configOptions, 'mode')
  if (option !== undefined) {
    return option.options
      .flatMap((entry) => ('options' in entry ? entry.options : [entry]))
      .map((value) => ({
        id: value.value,
        name: value.name,
        label: `${option.name}: ${value.name}`,
        current: value.value === option.currentValue,
        write: { kind: 'config', id: option.id, value: value.value } as AcpAgentSessionOptionWrite,
      }))
  }
  return (snapshot.modes ?? []).map((mode) => ({
    id: mode.id,
    name: mode.name,
    label: mode.name,
    current: mode.id === snapshot.currentModeId,
    write: { kind: 'mode', id: mode.id } as AcpAgentSessionOptionWrite,
  }))
}

/** Display the effective ACP mode, including an uncommitted next-run choice. */
export function teamModeLabel(snapshot: AcpAgentSessionSnapshotView, fallback: string): string {
  const choices = teamModeChoices(snapshot)
  const selected =
    (snapshot.pendingModeId === undefined || snapshot.pendingModeId === null
      ? undefined
      : choices.find((choice) => choice.id === snapshot.pendingModeId)) ?? choices.find((choice) => choice.current)
  if (selected !== undefined) return selected.name
  const modeOption = acpSelectOption(snapshot.configOptions, 'mode')
  if (modeOption !== undefined && modeOption.currentValue !== '') return modeOption.currentValue
  return snapshot.currentModeId ?? fallback
}

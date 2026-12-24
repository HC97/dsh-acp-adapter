import type { AcpAgentSessionSnapshotView, AcpAgentSessionOptionWrite } from './remote.ts'
import { acpSelectOption, acpConfigOptionKind } from './config-options.ts'
import type { AcpAgentId } from './agent-config.ts'
import type { SessionConfigOption, SessionModeState } from '@agentclientprotocol/sdk'

export function preferredAcpMode(runtime: AcpAgentId | undefined) {
  return runtime === 'antigravity' ? 'auto' : runtime === 'codex' ? 'agent' : undefined
}

interface AcpPermissionModeSource {
  readonly configOptions?: readonly SessionConfigOption[] | undefined
  readonly currentModeId?: string | undefined
  readonly modes?: SessionModeState | undefined
}

// Categories are presentation hints. Only the canonical wire control of a
// supported runtime can authorize actions. Ambiguous or stale values cannot.
export function permissionModeOption(source: AcpPermissionModeSource) {
  const candidates = source.configOptions?.filter((o) => o.id === 'mode' || acpConfigOptionKind(o) === 'mode') ?? []
  if (!candidates.length) return undefined
  const option = candidates[0]!
  if (
    candidates.length !== 1 ||
    option.id !== 'mode' ||
    option.type !== 'select' ||
    acpConfigOptionKind(option) !== 'mode'
  )
    return null
  return option
}

export function effectiveAcpPermissionModeId(source: AcpPermissionModeSource | undefined): string | undefined {
  if (!source) return
  const option = permissionModeOption(source)
  if (option === null) return
  if (option)
    return option.options
      .flatMap((e) => ('options' in e ? e.options : [e]))
      .filter((e) => e.value === option.currentValue).length === 1
      ? option.currentValue
      : undefined
  const id = source.currentModeId ?? source.modes?.currentModeId
  return source.modes?.availableModes.filter((mode) => mode.id === id).length === 1 ? id : undefined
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

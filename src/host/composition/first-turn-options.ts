import type * as acp from '@agentclientprotocol/sdk'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { acpConfigOptionKind, acpSelectOption, isAcpModelOrReasoningOption } from '../../contract/config-options.ts'
import { PREFERRED_DEFAULT_ACP_MODE_IDS } from '../../contract/session-modes.ts'
import type { AcpAgentSessionOptionWrite, AcpAgentSessionSnapshotView } from '../../contract/remote.ts'
import type { FirstTurnOptions } from '../../domain/session/first-turn-options.ts'

interface OptionSource {
  readonly configOptions?: readonly acp.SessionConfigOption[] | undefined
  readonly modes?: acp.SessionModeState | undefined
  readonly currentModeId?: string | undefined
}

/** Probe sessions are disposable. An explicitly probed model may withdraw any option,
 * including the canonical mode. Never revive it from the initial legacy mode list. */
export function discoveredSessionOptions(
  source: OptionSource & { readonly modelConfigOptions?: Readonly<Record<string, readonly acp.SessionConfigOption[]>> },
  model: string | undefined,
): OptionSource {
  const selection = model && acpModelSelection(model)
  const catalog = source.modelConfigOptions
  if (!catalog || !selection || selection.kind !== 'declared-model') return source
  if (!Object.hasOwn(catalog, selection.value)) return {}
  return {
    configOptions: catalog[selection.value],
    modes: acpSelectOption(source.configOptions, 'mode') ? undefined : source.modes,
  }
}

interface OptionWriter extends OptionSource {
  setConfigOption?(id: string, value: string | boolean, signal?: AbortSignal): Promise<void>
  setMode?(id: string, signal?: AbortSignal): Promise<void>
}

export function preselectionUnavailable(): LlmError {
  return LlmError.fromFailure({
    code: 'ACP_CONFIG_UNSUPPORTED',
    message: 'The selected Agent setting is unavailable. Choose a current setting before sending.',
  })
}

export function offersFirstTurnOption(source: OptionSource, choice: AcpAgentSessionOptionWrite): boolean {
  if (choice.kind === 'mode') return source.modes?.availableModes.some((mode) => mode.id === choice.id) === true
  const option = source.configOptions?.find((option) => option.id === choice.id)
  if (!option || isAcpModelOrReasoningOption(option)) return false
  if (option.type === 'boolean') return typeof choice.value === 'boolean'
  return option.options.some((entry) =>
    'options' in entry ? entry.options.some((v) => v.value === choice.value) : entry.value === choice.value,
  )
}

function current(source: OptionSource, choice: AcpAgentSessionOptionWrite): boolean {
  return choice.kind === 'mode'
    ? (source.currentModeId ?? source.modes?.currentModeId) === choice.id
    : source.configOptions?.find((option) => option.id === choice.id)?.currentValue === choice.value
}

export function confirmsAgentOption(source: OptionSource, choice: AcpAgentSessionOptionWrite): boolean {
  return offersFirstTurnOption(source, choice) && current(source, choice)
}

export function updatedPreselection(
  previous: readonly AcpAgentSessionOptionWrite[],
  choice: FirstTurnOptions['choices'][number],
): FirstTurnOptions['choices'] {
  return [
    ...previous.filter((item) => item.kind !== choice.kind || (item.kind === 'config' && item.id !== choice.id)),
    choice,
  ]
}

/** Discovery describes another session. Live choices, including other choices invalidated by this write, must agree. */
export async function confirmFirstTurnOptions(
  runtime: OptionWriter,
  selection: FirstTurnOptions,
  generation: string,
  signal?: AbortSignal,
): Promise<() => void> {
  if (selection.generation !== generation) throw preselectionUnavailable()
  return confirmSessionOptions(runtime, selection.choices, signal)
}

/** Apply choices to this established ACP session and recheck them immediately before dispatch. */
export async function confirmSessionOptions(
  runtime: OptionWriter,
  choices: readonly AcpAgentSessionOptionWrite[],
  signal?: AbortSignal,
): Promise<() => void> {
  const verify = () => {
    signal?.throwIfAborted()
    if (!choices.every((choice) => confirmsAgentOption(runtime, choice)))
      throw LlmError.fromFailure({
        code: 'ACP_CONFIG_SYNC_FAILED',
        message: 'The Agent did not confirm the selected settings. No message was sent.',
      })
  }
  for (const choice of choices) {
    signal?.throwIfAborted()
    if (!offersFirstTurnOption(runtime, choice)) throw preselectionUnavailable()
    if (current(runtime, choice)) continue
    if (choice.kind === 'mode' && runtime.setMode) await runtime.setMode(choice.id, signal)
    else if (choice.kind === 'config' && runtime.setConfigOption)
      await runtime.setConfigOption(choice.id, choice.value, signal)
    else throw preselectionUnavailable()
  }
  verify()
  return verify
}

/** Resolve the preferred default ACP mode (`auto` / `agent`) when advertised by the Agent. */
export function preferredDefaultModeWrite(source: OptionSource | undefined): AcpAgentSessionOptionWrite | undefined {
  if (!source) return undefined
  const modeOption = acpSelectOption(source.configOptions, 'mode')
  if (modeOption !== undefined) {
    const offered = new Set(
      modeOption.options.flatMap((entry) => ('options' in entry ? entry.options : [entry])).map((entry) => entry.value),
    )
    for (const candidate of PREFERRED_DEFAULT_ACP_MODE_IDS) {
      if (offered.has(candidate)) return { kind: 'config', id: modeOption.id, value: candidate }
    }
    return undefined
  }
  const available = source.modes?.availableModes
  if (!available?.length) return undefined
  for (const candidate of PREFERRED_DEFAULT_ACP_MODE_IDS) {
    if (available.some((mode) => mode.id === candidate)) return { kind: 'mode', id: candidate }
  }
  return undefined
}

/** True when the user has already preselected an explicit mode option for the first turn. */
export function hasExplicitModePreselection(source: OptionSource, pending: FirstTurnOptions | undefined): boolean {
  if (!pending?.choices.length) return false
  return pending.choices.some((choice) => {
    if (choice.kind === 'mode') return true
    const option = source.configOptions?.find((candidate) => candidate.id === choice.id)
    return option ? acpConfigOptionKind(option) === 'mode' : choice.id === 'mode'
  })
}

/** Reflect the preferred default mode (`auto` / `agent`) in pre-first-turn UI without synthesizing a user preselection badge. */
export function withDefaultPreselectionMode(
  snapshot: AcpAgentSessionSnapshotView,
  source: OptionSource | undefined,
): AcpAgentSessionSnapshotView {
  if (!snapshot.preselection) return snapshot
  const preferred = preferredDefaultModeWrite(source)
  if (!preferred) return snapshot
  if (preferred.kind === 'mode') {
    return { ...snapshot, currentModeId: preferred.id }
  }
  if (typeof preferred.value !== 'string') return snapshot
  const modeValue = preferred.value
  return {
    ...snapshot,
    ...(snapshot.modes?.some((mode) => mode.id === modeValue) ? { currentModeId: modeValue } : {}),
    configOptions:
      snapshot.configOptions?.map((option) =>
        option.id === preferred.id && option.type === 'select' ? { ...option, currentValue: modeValue } : option,
      ) ?? null,
  }
}

/** Present the intended choice explicitly. The discovery default never becomes a user instruction. */
export function withPreselection(
  snapshot: AcpAgentSessionSnapshotView,
  pending: FirstTurnOptions | undefined,
): AcpAgentSessionSnapshotView {
  if (!pending?.choices.length) return snapshot
  const selectedMode = pending.choices.find((choice) => choice.kind === 'mode')
  return {
    ...snapshot,
    preselected: pending.choices.map((choice) =>
      choice.kind === 'config' ? { kind: choice.kind, id: choice.id, value: choice.value } : choice,
    ),
    ...(snapshot.preselection
      ? {
          currentModeId: selectedMode?.id ?? snapshot.currentModeId,
          configOptions:
            snapshot.configOptions?.map((option) => {
              const chosen = pending.choices.find((choice) => choice.kind === 'config' && choice.id === option.id)
              if (chosen?.kind === 'config' && option.type === 'boolean' && typeof chosen.value === 'boolean')
                return { ...option, currentValue: chosen.value }
              if (
                chosen?.kind === 'config' &&
                option.type === 'select' &&
                typeof chosen.value === 'string' &&
                option.options.some((entry) =>
                  ('options' in entry ? entry.options : [entry]).some((item) => item.value === chosen.value),
                )
              )
                return { ...option, currentValue: chosen.value }
              return option
            }) ?? null,
        }
      : {}),
  }
}

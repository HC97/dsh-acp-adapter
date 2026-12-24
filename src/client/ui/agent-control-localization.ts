import { normalizeAcpConfigOptionKey } from '../../contract/config-options.ts'
import type { AcpLocaleKey } from './locales.ts'

export type AgentControlLocalizationTranslate = (key: AcpLocaleKey, params?: Record<string, unknown>) => string

export interface LocalizedChoiceCopy {
  readonly label: string
  readonly description?: string | null
}

type CopyPair = {
  readonly label: AcpLocaleKey
  readonly description: AcpLocaleKey
}

const MODE_COPY: Readonly<Record<string, CopyPair>> = {
  default: { label: 'modeLabelDefault', description: 'modeDescDefault' },
  'read-only': { label: 'modeLabelReadOnly', description: 'modeDescReadOnly' },
  readonly: { label: 'modeLabelReadOnly', description: 'modeDescReadOnly' },
  'workspace-write': { label: 'modeLabelWorkspaceWrite', description: 'modeDescWorkspaceWrite' },
  workspacewrite: { label: 'modeLabelWorkspaceWrite', description: 'modeDescWorkspaceWrite' },
  'workspace-access': { label: 'modeLabelWorkspaceWrite', description: 'modeDescWorkspaceWrite' },
  workspaceaccess: { label: 'modeLabelWorkspaceWrite', description: 'modeDescWorkspaceWrite' },
  'accept-edits': { label: 'modeLabelAcceptEdits', description: 'modeDescAcceptEdits' },
  acceptedits: { label: 'modeLabelAcceptEdits', description: 'modeDescAcceptEdits' },
  auto: { label: 'modeLabelAuto', description: 'modeDescAuto' },
  agent: { label: 'modeLabelAutoReview', description: 'modeDescAutoReview' },
  'auto-review': { label: 'modeLabelAutoReview', description: 'modeDescAutoReview' },
  autoreview: { label: 'modeLabelAutoReview', description: 'modeDescAutoReview' },
  'on-failure': { label: 'modeLabelAutoReview', description: 'modeDescAutoReview' },
  ask: { label: 'modeLabelAsk', description: 'modeDescAsk' },
  'always-ask': { label: 'modeLabelAsk', description: 'modeDescAsk' },
  suggest: { label: 'modeLabelAsk', description: 'modeDescAsk' },
  untrusted: { label: 'modeLabelAsk', description: 'modeDescAsk' },
  'on-request': { label: 'modeLabelAsk', description: 'modeDescAsk' },
  plan: { label: 'modeLabelPlan', description: 'modeDescPlan' },
  'plan-mode': { label: 'modeLabelPlan', description: 'modeDescPlan' },
  'full-auto': { label: 'modeLabelFullAuto', description: 'modeDescFullAuto' },
  fullauto: { label: 'modeLabelFullAuto', description: 'modeDescFullAuto' },
  never: { label: 'modeLabelBypass', description: 'modeDescBypass' },
  bypass: { label: 'modeLabelBypass', description: 'modeDescBypass' },
  bypasspermissions: { label: 'modeLabelBypass', description: 'modeDescBypass' },
  'bypass-permissions': { label: 'modeLabelBypass', description: 'modeDescBypass' },
  'agent-full-access': { label: 'modeLabelBypass', description: 'modeDescBypass' },
  agentfullaccess: { label: 'modeLabelBypass', description: 'modeDescBypass' },
  'danger-full-access': { label: 'modeLabelBypass', description: 'modeDescBypass' },
  'full-access': { label: 'modeLabelBypass', description: 'modeDescBypass' },
}

const COLLAB_COPY: Readonly<Record<string, CopyPair>> = {
  default: { label: 'collabChoiceDefault', description: 'collabDescDefault' },
  code: { label: 'collabChoiceDefault', description: 'collabDescDefault' },
  normal: { label: 'collabChoiceDefault', description: 'collabDescDefault' },
  plan: { label: 'collabChoicePlan', description: 'collabDescPlan' },
  'plan-mode': { label: 'collabChoicePlan', description: 'collabDescPlan' },
}

const SPEED_COPY: Readonly<Record<string, CopyPair>> = {
  standard: { label: 'speedChoiceStandard', description: 'speedDescStandard' },
  normal: { label: 'speedChoiceStandard', description: 'speedDescStandard' },
  default: { label: 'speedChoiceStandard', description: 'speedDescStandard' },
  false: { label: 'speedChoiceStandard', description: 'speedDescStandard' },
  off: { label: 'speedChoiceStandard', description: 'speedDescStandard' },
  fast: { label: 'speedChoiceFast', description: 'speedDescFast' },
  turbo: { label: 'speedChoiceFast', description: 'speedDescFast' },
  true: { label: 'speedChoiceFast', description: 'speedDescFast' },
  on: { label: 'speedChoiceFast', description: 'speedDescFast' },
}

const SPEED_OPTION_IDS: ReadonlySet<string> = new Set([
  'speed',
  'fast',
  'fast_mode',
  'fastmode',
  'reasoning_speed',
  'reasoningspeed',
])

const COLLAB_OPTION_IDS: ReadonlySet<string> = new Set(['collaboration_mode', 'collaborationmode'])

const GENERIC_MODE_TITLES: ReadonlySet<string> = new Set([
  'mode',
  'session_mode',
  'permission_mode',
  'permissionmode',
  'approval_mode',
  'approvalmode',
  'permissions',
])

function stripConfigPrefix(id: string): string {
  return id.startsWith('config:') ? id.slice('config:'.length) : id
}

function normalizeLookupKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
}

function lookupCopy(
  table: Readonly<Record<string, CopyPair>>,
  value: string | boolean,
  fallbackName: string,
): CopyPair | undefined {
  const byValue = table[normalizeLookupKey(String(value))]
  if (byValue !== undefined) return byValue
  return table[normalizeLookupKey(fallbackName)]
}

function applyCopy(
  pair: CopyPair | undefined,
  fallbackName: string,
  fallbackDescription: string | null | undefined,
  t: AgentControlLocalizationTranslate,
): LocalizedChoiceCopy {
  if (pair !== undefined) {
    return {
      label: t(pair.label),
      description: t(pair.description),
    }
  }
  return {
    label: fallbackName,
    ...(fallbackDescription === undefined ? {} : { description: fallbackDescription }),
  }
}

/** Recognize speed/fast-mode config options routed to the right-side model menu. */
export function isSpeedControlOption(option: { readonly id: string; readonly category?: string | null }): boolean {
  const id = normalizeAcpConfigOptionKey(stripConfigPrefix(option.id))
  const category = normalizeAcpConfigOptionKey(option.category ?? '')
  return category === 'speed' || ((!category || category === 'model_config') && SPEED_OPTION_IDS.has(id))
}

/** Recognize collaboration/execution mode config options flattened into the left mode menu. */
export function isCollaborationModeOption(option: { readonly id: string; readonly category?: string | null }): boolean {
  const id = normalizeAcpConfigOptionKey(stripConfigPrefix(option.id))
  const category = normalizeAcpConfigOptionKey(option.category ?? '')
  return (!category || category === 'model_config' || category === 'collaboration_mode') && COLLAB_OPTION_IDS.has(id)
}

/** Recognize a plan mode / plan execution value without touching protocol ids. */
export function isPlanChoiceValue(value: string | boolean | null | undefined): boolean {
  if (typeof value !== 'string') return false
  const key = normalizeLookupKey(value)
  return key === 'plan' || key === 'plan-mode'
}

/** Localize a primary permission/mode group heading when the Agent provides a generic title. */
export function localizeModeGroupTitle(fallbackName: string, t: AgentControlLocalizationTranslate): string {
  return GENERIC_MODE_TITLES.has(normalizeAcpConfigOptionKey(fallbackName)) ? t('agentControlMode') : fallbackName
}

/** Pure presentation localization for primary permission/mode options; never alters write payloads. */
export function localizeModeChoice(
  value: string,
  fallbackName: string,
  fallbackDescription: string | null | undefined,
  t: AgentControlLocalizationTranslate,
): LocalizedChoiceCopy {
  return applyCopy(lookupCopy(MODE_COPY, value, fallbackName), fallbackName, fallbackDescription, t)
}

/** Pure presentation localization for collaboration/execution mode group title. */
export function localizeCollaborationGroupTitle(t: AgentControlLocalizationTranslate): string {
  return t('collabGroupTitle')
}

/** Pure presentation localization for collaboration/execution mode options; never alters write payloads. */
export function localizeCollaborationChoice(
  value: string | boolean,
  fallbackName: string,
  fallbackDescription: string | null | undefined,
  t: AgentControlLocalizationTranslate,
): LocalizedChoiceCopy {
  return applyCopy(lookupCopy(COLLAB_COPY, value, fallbackName), fallbackName, fallbackDescription, t)
}

/** Pure presentation localization for reasoning speed group title. */
export function localizeSpeedGroupTitle(t: AgentControlLocalizationTranslate): string {
  return t('speedOptionTitle')
}

/** Pure presentation localization for reasoning speed options; never alters write payloads. */
export function localizeSpeedChoice(
  value: string | boolean,
  fallbackName: string,
  fallbackDescription: string | null | undefined,
  t: AgentControlLocalizationTranslate,
): LocalizedChoiceCopy {
  return applyCopy(lookupCopy(SPEED_COPY, value, fallbackName), fallbackName, fallbackDescription, t)
}

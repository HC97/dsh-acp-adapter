/** Browser-safe profile contract and identity rules. */
import { ACP_CONFIG_IDENTIFIER_MAX } from './config-options.ts'
/** One user-selected DSH tool in one local project's directory. */
export interface OpenCodeProjectTool {
  readonly directory: string
  readonly tool: string
}
/**
 * Settings namespace storing the ACP agent list.
 * 当前设置区段与包名一致。旧 `dsh-acp` settings 由
 * `src/host/composition/legacy-settings.ts` 导入；sidecar 根目录仍使用
 * `src/persistence/sidecar.ts` 中的 `dshHomePath('dsh-acp')`。
 */
export const ACP_SETTINGS_NS = 'dsh-acp-adapter'

/** LLM route id prefix; agent `<id>` routes as `acp-<id>`. */
const ACP_ROUTE_PREFIX = 'acp-'

/**
 * Agent ids double as settings path segments, health-endpoint URL segments,
 * and route id suffixes — kept to the settings-namespace alphabet on purpose.
 */
export const ACP_AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** An executable is passed as a single argv[0]. POSIX and Windows paths can contain spaces and punctuation. */
export function validExecutableCommand(command: string): boolean {
  if (!command || /[\u0000-\u001f\u007f]/.test(command)) return false
  // Rooted POSIX, Windows (drive or UNC), and explicit ./ or ../ paths may be entered from either client OS.
  if (/^(?:[\\/]|[a-zA-Z]:[\\/]|\.{1,2}[\\/])/.test(command)) return true
  return !/[\s|&;<>()$`"']/.test(command)
}

/** Derive the LLM route id for one agent id. */
export function acpRouteId(agentId: string): string {
  return `${ACP_ROUTE_PREFIX}${agentId}`
}

/** Inverse of {@link acpRouteId}; undefined for non-ACP routes and the bare prefix. */
export function acpAgentIdFromRoute(provider: string): string | undefined {
  if (!provider.startsWith(ACP_ROUTE_PREFIX)) return undefined
  const id = provider.slice(ACP_ROUTE_PREFIX.length)
  return ACP_AGENT_ID_PATTERN.test(id) ? id : undefined
}

/**
 * Per-agent configuration the stub consumes. The registry
 * (src/host/composition/installed-profile-registry.ts) stores exactly this shape per agent id in
 * the `dsh-acp-adapter` settings namespace; declared in this leaf module so neither the
 * adapter nor its consumers import the registry for the datum.
 */
export interface AcpStubAgentConfig {
  /** Display name; the selector group label is `<name> · ACP`. */
  name: string
  /** Executable probed per catalog refresh. */
  command: string
  args: readonly string[]
  /** Agent environment from settings; native sessions preserve these values. */
  env: Record<string, string>
  /** Login guidance shown when a probe fails with auth_required. */
  loginHint?: string
  /** Explicit specialized runtime; the original supported built-in profile IDs remain a fallback.
   * Catalog metadata never grants runtime behavior. Unknown profiles use generic ACP.
   */
  runtime?: AcpConfiguredRuntime
  /** Registry identity for display metadata only; never grants runtime behavior. */
  catalogId?: string
  /** DSH tools explicitly allowed for the listed local OpenCode projects. */
  openCodeProjectTools?: readonly OpenCodeProjectTool[]
}

/** One ACP agent's stored configuration (the `dsh-acp-adapter` settings per-id value). */
export type AcpAgentConfig = AcpStubAgentConfig

/** Identity of a probe result. Labels, login guidance and environment ordering do not change the launch. */
export function acpProbeConfigKey<
  C extends {
    readonly command: string
    readonly args?: readonly string[] | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
    readonly runtime?: AcpConfiguredRuntime | undefined
  },
>(config: C): string {
  const args = Array.isArray(config.args) ? config.args : []
  const env = config.env && typeof config.env === 'object' ? config.env : {}
  const envKeys = Object.keys(env).sort()
  const envHashes = Object.entries(env)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, shortSecretHash(String(value))])
  return JSON.stringify({
    command: config.command,
    args,
    envKeys,
    envHashes,
    runtime: config.runtime ?? null,
  })
}

/** Deterministic short hash for cache identity; never returns the secret itself. */
function shortSecretHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

// Runtime identities are shared; their trusted execution behavior stays host-side.

/** Explicitly supported ACP backend identity bindings. */
export type AcpAgentId = 'devin' | 'codex' | 'claude' | 'codebuddy' | 'antigravity'

/** Read compatibility only: a retired binding remains unavailable until explicitly removed. */
export type AcpConfiguredRuntime = AcpAgentId | 'kimi'

/** 所有可显式绑定的合法 runtime（settings schema 使用）。 */
export const ACP_AGENT_IDS: readonly AcpAgentId[] = ['devin', 'codex', 'claude', 'codebuddy', 'antigravity']

/** 当前版本完成端到端适配与实测的内置 runtime（添加目录与批量检查范围）。 */
export const SUPPORTED_ACP_AGENT_IDS: readonly AcpAgentId[] = ['codex', 'antigravity']

export function isSupportedAcpAgent(
  id: string,
  config?: { readonly runtime?: AcpConfiguredRuntime | undefined },
): boolean {
  const runtime = effectiveRuntimeOf(id, config)
  return runtime !== undefined && SUPPORTED_ACP_AGENT_IDS.includes(runtime)
}

/** Profile-ID fallback predates explicit runtime bindings and is limited to the original supported IDs. */
const LEGACY_RUNTIME_IDS: readonly AcpAgentId[] = ['devin', 'codex', 'claude']

const RUNTIME_REGISTRY_IDS: Readonly<Record<AcpAgentId, string>> = {
  devin: 'devin',
  codex: 'codex-acp',
  claude: 'claude-acp',
  codebuddy: 'codebuddy-code',
  antigravity: 'antigravity-acp',
}

/** Explicit binding wins; only the original built-in profile IDs retain legacy fallback. */
export function effectiveRuntimeOf(
  id: string,
  config?: { readonly runtime?: AcpConfiguredRuntime | undefined },
): AcpAgentId | undefined {
  if (retiredAgentReason(id, config) !== undefined) return undefined
  return (
    (config?.runtime as AcpAgentId | undefined) ??
    (LEGACY_RUNTIME_IDS.includes(id as AcpAgentId) ? (id as AcpAgentId) : undefined)
  )
}

/** Retained settings are never silently rebound to generic ACP or launched. */
export function retiredAgentReason(
  id: string,
  config?: { readonly runtime?: AcpConfiguredRuntime | undefined },
): string | undefined {
  return config?.runtime === 'kimi' || (config?.runtime === undefined && id === 'kimi')
    ? 'Kimi support has been removed. This saved configuration and its history are retained; remove the configuration explicitly when no longer needed.'
    : undefined
}

/** Catalog metadata does not participate in execution identity. */
export function catalogIdOf(
  id: string,
  config: { readonly runtime?: AcpConfiguredRuntime | undefined; readonly catalogId?: string | undefined },
): string {
  const runtime = effectiveRuntimeOf(id, config)
  return config.catalogId ?? (runtime === undefined ? id : RUNTIME_REGISTRY_IDS[runtime])
}

/** Used only when creating a catalog preset; never infer runtime from saved catalogId. */
export function runtimeForCatalogId(id: string): AcpAgentId | undefined {
  return ACP_AGENT_IDS.find((runtime) => RUNTIME_REGISTRY_IDS[runtime] === id)
}

export function absoluteLaunchPath(value: string, platform?: string): boolean {
  const windows = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(value)
  return platform === 'win32' ? windows : value.startsWith('/') || (platform === undefined && windows)
}

/** Match the direct CLI form shared by billing and conversation cleanup.
 * Never infer this from catalog metadata, wrappers or relative paths. */
export function isDirectAntigravityLaunch(
  id: string,
  config: {
    readonly command: string
    readonly args?: readonly string[] | undefined
    readonly runtime?: AcpConfiguredRuntime | undefined
  },
  platform?: string,
): boolean {
  if (
    retiredAgentReason(id, config) !== undefined ||
    (/[\\/]/.test(config.command) && !absoluteLaunchPath(config.command, platform))
  )
    return false
  const runtime = effectiveRuntimeOf(id, config)
  const file = config.command.split(/[\\/]/).at(-1)?.toLowerCase()
  const args = Array.isArray(config.args) ? config.args : []
  return (
    (runtime === undefined || runtime === 'antigravity') &&
    (file === 'agy' || (file === 'agy.exe' && (platform === undefined || platform === 'win32'))) &&
    args[0] === 'acp' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--stdio'))
  )
}

export function isLocalOpenCodeProfile(
  profile: { readonly command: string; readonly args?: readonly string[] | undefined },
  includeNpmShim = false,
): boolean {
  const args = Array.isArray(profile.args) ? profile.args : []
  const executable = profile.command.split(/[\\/]/).at(-1)?.toLowerCase()
  return (
    (executable === 'opencode' || executable === 'opencode.exe' || (includeNpmShim && executable === 'opencode.cmd')) &&
    args.length === 1 &&
    args[0] === 'acp'
  )
}

const devinStartupModes = new Set([
  'normal',
  'auto',
  'accept-edits',
  'smart',
  'dangerous',
  'yolo',
  'bypass',
  'autonomous',
])

function isDevinModelFlagValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ACP_CONFIG_IDENTIFIER_MAX &&
    value.trim() === value &&
    !value.startsWith('-') &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

/** Recognize a direct local Devin ACP invocation. */
export function isLocalDevinProfile(config: {
  readonly command: string
  readonly args?: readonly string[] | undefined
}): boolean {
  if (!/^devin(?:\.exe)?$/i.test(config.command.split(/[\\/]/).at(-1) ?? '')) return false
  const args = Array.isArray(config.args) ? config.args : []
  let acp = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === 'acp' && !acp) {
      acp = true
      continue
    }
    if (arg === '--sandbox' && !acp) continue
    const separator = arg.indexOf('=')
    const flag = separator < 0 ? arg : arg.slice(0, separator)
    const value = separator < 0 ? args[++i] : arg.slice(separator + 1)
    if (flag === '--model' && isDevinModelFlagValue(value)) continue
    if (flag === '--process-model' && (value === 'daemon' || value === 'in-process')) continue
    if (flag === '--permission-mode' && !acp && value && devinStartupModes.has(value)) continue
    return false
  }
  return acp
}

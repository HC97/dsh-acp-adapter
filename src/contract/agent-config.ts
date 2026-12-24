/** Browser-safe profile contract and identity rules. */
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
  /** Optional preset binding. Catalog metadata never grants runtime behavior. */
  runtime?: AcpConfiguredRuntime
  /** Registry identity for display metadata only; never grants runtime behavior. */
  catalogId?: string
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

export const ACP_AGENT_IDS = ['codex', 'antigravity'] as const
export type AcpAgentId = (typeof ACP_AGENT_IDS)[number]
// Recognize previously stored settings without routing them to a dedicated implementation.
export const ACP_CONFIGURED_RUNTIMES = [...ACP_AGENT_IDS, 'devin', 'claude', 'codebuddy', 'kimi'] as const
export type AcpConfiguredRuntime = (typeof ACP_CONFIGURED_RUNTIMES)[number]

type LaunchIdentity = {
  readonly runtime?: AcpConfiguredRuntime | undefined
  readonly command?: string | undefined
  readonly args?: readonly string[] | undefined
}

/** Only explicitly selected presets own a singleton slot. Manual commands can have several profiles. */
export function presetRuntime(config?: LaunchIdentity) {
  return config?.runtime === 'codex' || config?.runtime === 'antigravity' ? config.runtime : undefined
}

export function isSupportedAcpAgent(id: string, config?: LaunchIdentity): boolean {
  return effectiveRuntimeOf(id, config) !== undefined
}

const RUNTIME_REGISTRY_IDS: Readonly<Record<AcpAgentId, string>> = {
  codex: 'codex-acp',
  antigravity: 'antigravity-acp',
}

/** A user-chosen ID and display metadata do not identify a protocol implementation. */
export function effectiveRuntimeOf(id: string, config?: LaunchIdentity): AcpAgentId | undefined {
  if (config?.runtime !== undefined) return presetRuntime(config)
  if (!config?.command || retiredAgentReason(id, config)) return undefined
  if (isDirectAntigravityLaunch(id, { command: config.command, args: config.args })) return 'antigravity'
  if (/[\\/]/.test(config.command) && !absoluteLaunchPath(config.command)) return undefined
  return /(?:^|[\\/])codex-acp(?:\.(?:exe|cmd))?$/i.test(config.command) && !config.args?.length ? 'codex' : undefined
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
  const runtime = config.runtime
  const file = config.command.split(/[\\/]/).at(-1)?.toLowerCase()
  const args = Array.isArray(config.args) ? config.args : []
  return (
    (runtime === undefined || runtime === 'antigravity') &&
    (file === 'agy' || (file === 'agy.exe' && (platform === undefined || platform === 'win32'))) &&
    args[0] === 'acp' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--stdio'))
  )
}

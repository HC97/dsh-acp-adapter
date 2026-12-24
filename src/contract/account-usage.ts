import {
  effectiveRuntimeOf,
  isDirectAntigravityLaunch,
  absoluteLaunchPath,
  retiredAgentReason,
  type AcpAgentConfig,
} from './agent-config.ts'

import type { AcpAccountProvider, AcpAccountUsageView } from './remote.ts'

export type { AcpAccountUsageView, AcpAccountWindow, AcpAccountProvider } from './remote.ts'

export const ACCOUNT_AUTO_REFRESH_MS = 5 * 60_000
export const ACCOUNT_PREVIEW_TTL_MS = 10 * 60_000

/** An earlier snapshot stops being meaningful as soon as any of its windows rolls over. */
export function accountPreviewExpiresAt(view: AcpAccountUsageView): number {
  if (view.checkedAt === null) return 0
  return view.windows.reduce(
    (expiry, window) => Math.min(expiry, window.resetsAt ?? expiry),
    view.checkedAt + ACCOUNT_PREVIEW_TTL_MS,
  )
}

/** Identify a direct CLI profile. The Host also checks its local execution and terminal capabilities. */
export function accountUsageProvider(
  id: string,
  config: {
    readonly command: string
    readonly args?: readonly string[] | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
    readonly runtime?: AcpAgentConfig['runtime']
  },
  platform?: string,
  inherited?: Readonly<Record<string, string | undefined>>,
): AcpAccountProvider | undefined {
  // A relative path belongs to the Agent's workspace. A settings-page query has no such cwd.
  if (/[\\/]/.test(config.command) && !absoluteLaunchPath(config.command, platform)) return undefined
  if (retiredAgentReason(id, config)) return undefined
  const args = Array.isArray(config.args) ? config.args : []
  const env = config.env && typeof config.env === 'object' ? config.env : {}
  const runtime = effectiveRuntimeOf(id, config)
  const file = config.command.split(/[\\/]/).at(-1)?.toLowerCase()
  if (
    (runtime === undefined || runtime === 'codex') &&
    /^codex-acp(?:\.(?:cmd|exe))?$/.test(file ?? '') &&
    args.length === 0
  ) {
    // The wrapper's ACP path applies these overrides; its 'cli app-server' path skips them.
    // The local subprocess provider inherits these non-secret-shaped keys; profile overrides win.
    const envValue = (name: string) => {
      const key = platform === 'win32' ? Object.keys(env).findLast((key) => key.toUpperCase() === name) : name
      return (key ? env[key] : undefined) ?? inherited?.[name]
    }
    if (['DEFAULT_AUTH_REQUEST', 'MODEL_PROVIDER', 'CODEX_CONFIG'].some(envValue)) return undefined
    const home = envValue('CODEX_HOME')
    const binary = envValue('CODEX_PATH')
    if (home && !absoluteLaunchPath(home, platform)) return undefined
    if (binary && /[\\/]/.test(binary) && !absoluteLaunchPath(binary, platform)) return undefined
    return 'codex'
  }
  if (isDirectAntigravityLaunch(id, config, platform)) return 'antigravity'
  return undefined
}

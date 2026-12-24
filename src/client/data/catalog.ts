import type { AcpAgentId } from '../../contract/agent-config.ts'
import codex from '../../../lib/codex-preset.json' with { type: 'json' }

/** These launch and sign-in defaults describe Google's CLI, separately from the registry's standalone server. */
const ANTIGRAVITY_CLI = {
  command: 'agy',
  subcommand: 'acp',
  loginFlag: '--login',
  installHint: 'https://antigravity.google/docs/cli/acp',
} as const

export function antigravityCliLoginHint(command?: string, args?: readonly string[]): string | undefined {
  if (!command || args?.[0] !== ANTIGRAVITY_CLI.subcommand) return undefined
  // The browser may be on a different OS from the Host. Use the configured path's syntax.
  const windowsPath =
    /^[a-z]:[\\/]/iu.test(command) ||
    (!command.startsWith('/') && command.includes('\\')) ||
    (command.startsWith('//') && /\.exe$/iu.test(command))
  const name = command.split(windowsPath ? /[\\/]/u : '/').at(-1)
  if (!/^agy(?:\.exe)?$/iu.test(name ?? '')) return undefined
  let executable = command
  if (command !== name) {
    // PowerShell recognizes typographic single quotes as well as ASCII apostrophes.
    executable = windowsPath
      ? `& '${command.replace(/['\u2018-\u201b]/gu, '$&$&')}'`
      : `'${command.replaceAll("'", "'\\''")}'`
  }
  return [executable, ANTIGRAVITY_CLI.subcommand, ANTIGRAVITY_CLI.loginFlag].join(' ')
}

export interface AcpCatalogEntry {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly installHint: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly runtime: AcpAgentId
  readonly loginHint?: string
}

const presets: readonly AcpCatalogEntry[] = [
  { ...codex, id: 'codex-acp', runtime: 'codex', loginHint: 'codex login' },
  {
    id: 'antigravity-acp',
    name: 'Google Antigravity',
    runtime: 'antigravity',
    command: ANTIGRAVITY_CLI.command,
    args: [ANTIGRAVITY_CLI.subcommand],
    env: {},
    installHint: ANTIGRAVITY_CLI.installHint,
  },
]

export function catalogEntries() {
  return presets
}
export function catalogEntryOf(id: string) {
  return presets.find((entry) => entry.id === id)
}

/** Only a single absolute HTTP(S) address can open outside the settings panel. */
export function catalogInstallUrl(hint: string): string | undefined {
  if (!/^https?:\/\/[^\s\\]+$/iu.test(hint)) return undefined
  const url = URL.parse(hint)
  return url && !url.username && !url.password ? url.href : undefined
}

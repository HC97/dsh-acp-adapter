import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import { supportsOpenCodeProjectTools } from '../../contract/opencode-project-tools.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'

function localDirectory(path: string | undefined): string | undefined {
  if (!path || !isAbsolute(path)) return undefined
  try {
    const canonical = realpathSync.native(path)
    return statSync(canonical).isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

/** Only the actual local session directory selects a project's exact MCP tool grants. */
export function openCodeProjectToolSelection(
  id: string,
  profile: AcpAgentConfig | undefined,
  processHost: SubprocessSeamResolution,
  cwd: string | undefined,
): string[] {
  if (
    !profile?.openCodeProjectTools?.length ||
    !processHost.ok ||
    !processHost.seam.localExecution ||
    !supportsOpenCodeProjectTools(id, profile, process.platform === 'win32')
  )
    return []
  const target = localDirectory(cwd)
  if (target === undefined) return []
  return [
    ...new Set(
      profile.openCodeProjectTools.filter((rule) => localDirectory(rule.directory) === target).map((rule) => rule.tool),
    ),
  ].sort()
}

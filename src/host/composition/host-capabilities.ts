import type { Context } from '@deepseek-ai/cordis'
import type { AcpHostLinkedCapabilitiesView } from '../../contract/remote.ts'
import { HOST_MCP_RESOURCE_TOOLS } from '../../contract/supplements.ts'
/**
 * Inspect the current DSH host service & tool state for capabilities that automatically
 * ride on the DSH host's own toggles when running ACP conversations.
 */
export function readHostLinkedCapabilities(ctx: Context): AcpHostLinkedCapabilitiesView {
  const holder = ctx as Context & { get?(name: string, strict?: boolean): unknown }
  const getOptional = (name: string): unknown => {
    try {
      return typeof holder.get === 'function' ? holder.get(name, false) : undefined
    } catch {
      return undefined
    }
  }
  const names = new Set<string>()
  try {
    const tools = getOptional('tools') as { getAll?: () => readonly { readonly name: string }[] } | undefined
    for (const tool of tools?.getAll?.() ?? []) {
      if (typeof tool?.name === 'string') names.add(tool.name)
    }
  } catch {
    /* tool root may be unavailable or reloading */
  }
  let externalMcpToolCount = 0
  let hasForgeTool = false
  for (const name of names) {
    if (name.startsWith('mcp__')) externalMcpToolCount += 1
    if (name.startsWith('forge_')) hasForgeTool = true
  }
  const hasMcpResourceTool = [...HOST_MCP_RESOURCE_TOOLS].some((name) => names.has(name))
  return {
    // cua_run_code is scoped to an Agent. The provider itself is mounted
    // only while the host preference is enabled.
    computerUse:
      names.has('cua_run_code') ||
      (getOptional('computerUse') as { providerName?: string } | undefined)?.providerName === 'dsh-cua',
    forge: hasForgeTool || Boolean(getOptional('forge') ?? getOptional('forgePanel')),
    worktree: names.has('enter_worktree') || names.has('exit_worktree') || Boolean(getOptional('worktrees')),
    externalMcpToolCount,
    mcpResources: hasMcpResourceTool,
  }
}

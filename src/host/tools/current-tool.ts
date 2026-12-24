import type { Context } from '@deepseek-ai/cordis'
import { ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'

// A missing root withdraws the catalog, but DSH still owns accepted batches.
// A missing tool in a live registry instead revokes its running calls.
export const unavailableRegistry = Symbol('unavailable tool registry')

export function lookupTool(tools: Pick<Context['tools'], 'get'>, ...args: Parameters<Context['tools']['get']>) {
  try {
    return tools.get(...args)
  } catch (error) {
    if (error instanceof ToolRegistryUnavailableError) return unavailableRegistry
    throw error
  }
}

export function currentTool(tools: Pick<Context['tools'], 'get'>, ...args: Parameters<Context['tools']['get']>) {
  const tool = lookupTool(tools, ...args)
  return tool === unavailableRegistry ? undefined : tool
}

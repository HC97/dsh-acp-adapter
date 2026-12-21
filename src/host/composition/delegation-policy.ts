import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import { captureSubagentTree, localSubagentIdentity } from '../subagent/tree.ts'
import { hostLocale } from './host-locale.ts'

/** Minimal unattended child-session protection: top-level sessions stay interactive; background children decline prompts cleanly. */
export function installDelegationPolicy(ctx: Context, ownsProvider: (provider: string) => boolean) {
  const activePrompts = new WeakMap<Agent, (reason: string) => void>()
  const unattended = (agent: Agent): boolean => {
    const tree = captureSubagentTree(ctx, agent)
    return tree !== undefined && tree.root !== agent && localSubagentIdentity(ctx, agent) !== undefined
  }
  const ownsUnattended = (agent: Agent | undefined) => {
    const provider = agent?.model.current()?.provider ?? agent?.session.requestHeader()?.config.provider
    return agent !== undefined && provider !== undefined && ownsProvider(provider) && unattended(agent)
  }
  ctx.on(
    'approval/request',
    async (req, next) => {
      if (!ownsUnattended(req.agent)) return next()
      const copy = permissionCopy(hostLocale(ctx))
      const tool = /^[\w.-]{1,80}$/.test(req.toolName) ? req.toolName : copy.acpTool
      activePrompts.get(req.agent)?.(copy.unattendedPermission(tool))
      return 'rejected'
    },
    { prepend: true },
  )
  ctx.on(
    'user-questions/request',
    async (req, next) => {
      if (req.agent && ownsUnattended(req.agent)) {
        const reason = permissionCopy(hostLocale(ctx)).unattendedQuestion
        activePrompts.get(req.agent)?.(reason)
        throw new HarnessError(reason, 'ACP_DELEGATED_INPUT_REQUIRED')
      }
      return next()
    },
    { prepend: true },
  )
  return {
    unattended,
    observeNativeBlocks(agent: Agent, receive: (reason: string) => void) {
      activePrompts.set(agent, receive)
      return () => {
        if (activePrompts.get(agent) === receive) activePrompts.delete(agent)
      }
    },
    async reportBlockedToLead(agent: Agent, text: string, signal: AbortSignal) {
      const tree = captureSubagentTree(ctx, agent)
      if (signal.aborted || !tree || tree.root === agent || !localSubagentIdentity(ctx, agent)) return
      await ctx.get('subagents', false)?.sendMessage(agent, tree.root.id, [{ type: 'text', text }], { signal })
    },
  }
}

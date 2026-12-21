import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-team'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h, useMemo, useSyncExternalStore } from 'react'
import type { ComponentType, ReactNode } from 'react'
import type {} from '../../contract/external-subagent.ts'
import type { ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import { selectedAgentProvider, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import { composeStockSlot, type EntryProps } from './native-tool-renderer.ts'

type Props = {
  Native: ComponentType<EntryProps>
  nativeProps: EntryProps
  routes: ManagedAcpRouteCatalog
  defaults: ComposerDefaultProvider
}

export function NativeTeamOptionGuard({ Native, nativeProps, routes, defaults }: Props): ReactNode {
  const { useProjection } = nativeProps as unknown as PropsRuntime<'conversation.input.model.options'>
  const model = useProjection('modelSelection')
  const execution = useProjection('acpExecution')
  const team = useProjection('agentTeam')
  const readDefault = useMemo(() => async () => (await defaults.getDefaultProvider()) ?? null, [defaults])
  const fallback = useComposerDefault(readDefault, defaults.watchDefaultProvider)
  const catalog = useSyncExternalStore(routes.store.subscribe, routes.store.getSnapshot)
  const provider = selectedAgentProvider(model, fallback ?? undefined)
  const isAcp =
    provider !== undefined &&
    (catalog.providers.includes(provider) ||
      (execution?.ownModelRequest === 'acp' && model?.lastUsed?.provider === provider))
  if (isAcp && team?.enabled !== true) return null
  return h(Native, nativeProps)
}

/** Hide DSH's inactive native Agent Team toggle when an ACP route is active. */
export function installNativeTeamOptionGuard(
  ctx: Context,
  routes: ManagedAcpRouteCatalog,
  defaults: ComposerDefaultProvider,
): void {
  composeStockSlot(
    ctx,
    'conversation.input.model.options',
    '@deepseek-ai/dsh-client-ui-agent-team',
    { id: 'agent-team' },
    'acp-hide-native-team-option',
    (Native, nativeProps) => h(NativeTeamOptionGuard, { Native, nativeProps, routes, defaults }),
  )
}

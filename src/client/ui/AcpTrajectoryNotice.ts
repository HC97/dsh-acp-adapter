import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { AcpOwnedRoutesView } from '../../contract/remote.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import type { AcpTranslate } from './agent-settings-types.ts'
import { selectedAgentProvider, useComposerDefault } from './composer-provider.ts'
import { composeStockSlot, type EntryProps } from './native-tool-renderer.ts'
import css from './AcpTrajectoryNotice.module.css'

export type RouteOwnershipSnapshot = AcpOwnedRoutesView

export interface AcpTrajectoryNoticeDependencies {
  readonly routeOwnership: ObservableSnapshot<RouteOwnershipSnapshot> | UseRouteOwnership
  readonly auditTarget?: ObservableSnapshot<unknown>
  readonly getDefaultSelection?: () => Promise<{ readonly provider: string; readonly model?: string } | undefined>
  readonly watchDefaultProvider?: (cb: () => void) => () => void
  readonly openAudit?: (sessionId: string) => void
  readonly canOpenAudit?: (sessionId: string) => boolean
}

const emptyRoutes: RouteOwnershipSnapshot = { providers: [], historicalProviders: [] }
const noopSubscribe = () => () => {}
const emptyRoutesSnapshot = (): RouteOwnershipSnapshot => emptyRoutes
const identityRoutes = (routes: RouteOwnershipSnapshot): RouteOwnershipSnapshot => routes

function useRouteOwnershipSnapshot(
  routeOwnership: ObservableSnapshot<RouteOwnershipSnapshot> | UseRouteOwnership,
): RouteOwnershipSnapshot {
  const isHook = typeof routeOwnership === 'function'
  const storeValue = useSyncExternalStore(
    isHook ? noopSubscribe : routeOwnership.subscribe,
    isHook ? emptyRoutesSnapshot : routeOwnership.getSnapshot,
  )
  return isHook ? routeOwnership(identityRoutes) : storeValue
}

function TrajectoryNoticeView({
  Native,
  props,
  deps,
  t,
}: {
  Native: ComponentType<EntryProps>
  props: EntryProps
  deps: AcpTrajectoryNoticeDependencies
  t: AcpTranslate
}): ReactNode {
  const { sessionId, useProjection } = props as unknown as PropsRuntime<'conversation.view'>
  const modelSelection = useProjection('modelSelection')
  const execution = useProjection('acpExecution')
  const routes = useRouteOwnershipSnapshot(deps.routeOwnership)
  useSyncExternalStore(
    deps.auditTarget ? deps.auditTarget.subscribe : noopSubscribe,
    deps.auditTarget ? deps.auditTarget.getSnapshot : emptyRoutesSnapshot,
  )
  const readDefaultProvider = useMemo(
    () => async () => (await deps.getDefaultSelection?.())?.provider,
    [deps.getDefaultSelection],
  )
  const watchDefault = deps.watchDefaultProvider ?? noopSubscribe
  const defaultProvider = useComposerDefault(readDefaultProvider, watchDefault)
  const activeProvider = selectedAgentProvider(modelSelection, defaultProvider)
  const lastUsedProvider = modelSelection?.lastUsed?.provider
  const isAcpSession =
    includesRoute(routes.providers, activeProvider) ||
    includesRoute(routes.providers, lastUsedProvider) ||
    includesRoute(routes.historicalProviders, lastUsedProvider) ||
    execution?.ownModelRequest === 'acp'

  if (!isAcpSession) return h(Native, props)

  const showAuditAction =
    deps.openAudit !== undefined && (deps.canOpenAudit === undefined || deps.canOpenAudit(sessionId))

  return h(
    'div',
    { className: css.container, 'data-acp-trajectory-wrapper': '' },
    h(
      'div',
      { className: css.notice, role: 'status', 'data-acp-trajectory-notice': '' },
      h('span', { className: css.text }, t('trajectoryAcpNotice')),
      showAuditAction
        ? h(
            Button,
            {
              variant: 'outline',
              size: 'sm',
              className: css.action,
              onClick: () => {
                deps.openAudit?.(sessionId)
              },
            },
            t('trajectoryOpenAudit'),
          )
        : null,
    ),
    h('div', { className: css.content }, h(Native, props)),
  )
}

export function installAcpTrajectoryNotice(ctx: Context, deps: AcpTrajectoryNoticeDependencies): void {
  const t = ctx.locale.bind('acpActivity')
  composeStockSlot(
    ctx,
    'conversation.view',
    '@deepseek-ai/dsh-client-ui-trajectory',
    { id: 'trajectory' },
    'acp-trajectory-notice',
    (Native, props) => h(TrajectoryNoticeView, { Native, props, deps, t }),
  )
}

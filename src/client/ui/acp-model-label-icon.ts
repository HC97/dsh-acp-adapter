import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { RenderOpts } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ModelLabelOwner } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import type { SettingsScopeLike } from '../data/controller.ts'
import type { ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import { iconProfiles, profileIcon } from './AgentIcon.ts'
import { composeNativeSlot, type EntryProps } from './native-tool-renderer.ts'

export interface AcpModelLabelIconSources {
  readonly routes: Pick<ManagedAcpRouteCatalog['store'], 'getSnapshot' | 'subscribe'>
  readonly settings: SettingsScopeLike
}

type NativePickerProps = { Native: ComponentType<EntryProps>; nativeProps: EntryProps }

const REGISTRANT = 'acp-model-label-icon'

/** Subscribe once per picker, decorating DSH's model label fallback with the ACP Agent brand icon. */
function createDecoratedModelPicker({ routes, settings }: AcpModelLabelIconSources) {
  const subscribe = (listener: () => void) => settings.subscribe(listener)
  const readAgents = () => iconProfiles(settings.getSnapshot())

  return function DecoratedModelPicker({ Native, nativeProps }: NativePickerProps) {
    const { providers } = useSyncExternalStore(routes.subscribe, routes.getSnapshot)
    const agents = useSyncExternalStore(subscribe, readAgents)
    const render = nativeProps.renderSlot
    if (!render || !providers.length) return createElement(Native, nativeProps)

    // DSH owns names, localized badges and interaction. Decorate only its fallback
    // so a model-label extension installed before or after us still wins.
    const renderSlot: typeof render = (key, owner, options) => {
      if (key !== 'conversation.input.model.label') return render(key, owner, options)
      const { provider } = owner as ModelLabelOwner
      const id = acpAgentIdFromRoute(provider.id)
      const opts = options as RenderOpts | undefined
      if (!id || !providers.includes(provider.id) || opts?.fallback == null) return render(key, owner, options)

      const agent = agents && Object.hasOwn(agents, id) ? agents[id] : undefined
      return render(key, owner, {
        ...opts,
        fallback: createElement(
          'span',
          {
            style: { display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', verticalAlign: 'bottom' },
          },
          profileIcon(id, agent),
          createElement(
            'span',
            { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            opts.fallback,
          ),
        ),
      })
    }
    return createElement(Native, { ...nativeProps, renderSlot })
  }
}

/** Decorate ACP provider models in the native composer model picker trigger and menu with brand icons. */
export function installAcpModelLabelIcon(ctx: Context, sources: AcpModelLabelIconSources): void {
  const ModelPicker = createDecoratedModelPicker(sources)
  composeNativeSlot(
    ctx,
    'conversation.input.model',
    (entry) => {
      const winner = ctx.slots.entriesOfSlot('conversation.input.model')[0]
      return (
        entry.module === '@deepseek-ai/dsh-client-ui-model-selection' &&
        (entry.options.priority ?? 0) === 0 &&
        (winner === entry || winner?.registrant === REGISTRANT) &&
        ctx.slots
          .entries('conversation.input.model')
          .every((row) => row === entry || row.registrant === REGISTRANT || (row.options.priority ?? 0) > 0)
      )
    },
    (Native, props) => createElement(ModelPicker, { Native, nativeProps: props }),
    () => ({ priority: -Number.MIN_VALUE }),
    REGISTRANT,
  )
}

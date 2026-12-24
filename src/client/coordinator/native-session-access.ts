import type { Context } from '@deepseek-ai/cordis'
import type { ClientRemoteAccess } from '@deepseek-ai/dsh-api-remote-access/client'

// Cordis merges Host and Client faces. Resolve only the Client methods at use time.
function clientAccess(ctx: Context) {
  return ctx.get('remoteAccess') as unknown as ClientRemoteAccess | undefined
}

export function sessionAccess(ctx: Context, id: string, action: string) {
  const access = clientAccess(ctx)
  return typeof access?.source === 'function' ? access.source('session', id, action) : undefined
}

/** DSH revokes each nested effect with its grant. A changed source needs a new subscription. */
export function observeHandoffAccess(
  ctx: Context,
  drafts: {
    draftDestinations(): readonly string[]
    get(id: string): { readonly sourceSessionId: string } | undefined
    subscribe(sync: () => void): () => void
  },
  mount: (destination: string) => () => void,
) {
  const mounted = new Map<string, { source: string; dispose: () => void }>()
  const sync = () => {
    const ids = new Set(drafts.draftDestinations())
    for (const [id, entry] of mounted) {
      if (!ids.has(id) || entry.source !== drafts.get(id)?.sourceSessionId) {
        mounted.delete(id)
        entry.dispose()
      }
    }
    for (const id of ids) {
      if (mounted.has(id)) continue
      const access = clientAccess(ctx)
      const source = drafts.get(id)?.sourceSessionId
      if (!source || typeof access?.whenResourceAccess !== 'function') continue
      const dispose = access.whenResourceAccess('session', id, 'dshAcp/handoff', () =>
        access.whenResourceAccess('session', source, 'session/events', () =>
          access.whenResourceAccess('session', id, 'session/events', () => mount(id)),
        ),
      )
      mounted.set(id, { source, dispose })
    }
  }
  const unsubscribe = drafts.subscribe(sync)
  sync()
  return () => {
    unsubscribe()
    for (const entry of mounted.values()) entry.dispose()
    mounted.clear()
  }
}

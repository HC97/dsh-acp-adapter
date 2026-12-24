import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Each mounted pane withdraws only the snapshot it published for this native binding. */
export function createComposerSnapshot<T>() {
  const store = createSnapshotStore<T | null>(null)
  const mounted = new Map<object, T>()
  return {
    store,
    publish(value: T) {
      const owner = {}
      mounted.set(owner, value)
      store.set(value)
      return () => {
        if (!mounted.delete(owner)) return
        store.set(Array.from(mounted.values()).at(-1) ?? null)
      }
    },
  }
}

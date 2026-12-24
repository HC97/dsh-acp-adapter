// Version comparisons are display-only. No launch data from other registry entries ships to the Host.
import versions from '../../../lib/registry-versions.json' with { type: 'json' }
export function registryVersionOf(id: string): string | undefined {
  return Object.hasOwn(versions, id) ? versions[id as keyof typeof versions] : undefined
}

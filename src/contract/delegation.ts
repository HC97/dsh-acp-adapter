export const nativeFileToolNames = ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch'] as const
export type NativeFileToolName = (typeof nativeFileToolNames)[number]

export function isNativeFileWorkspace(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(?:[/]|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/iu.test(value) &&
    !/[\u0000-\u001f]/u.test(value)
  )
}

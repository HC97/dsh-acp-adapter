export const nativeFileToolNames = ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch'] as const
export type NativeFileToolName = (typeof nativeFileToolNames)[number]

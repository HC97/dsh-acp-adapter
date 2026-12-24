import type { Context, Events, Fiber } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { nativeFileToolNames, type NativeFileToolName } from '../../contract/delegation.ts'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { nativeToolProvider } from './native-tool-provider.ts'

// Grants and local file substitution are decided before a concrete execution host is resolved.
export function hasDynamicToolHost(tool: ToolDefinition): boolean {
  return tool.host === 'explicit' || tool.resolveHost !== undefined
}

/** Register a tool guard that leaves native file tools unaffected. */
export function registerNonFileGuard(ctx: Context, guard: Parameters<Context['tools']['guard']>[0]) {
  return ctx.tools.guard((exec) => {
    if (!nativeFileToolNames.some((name) => name === exec.name)) return guard(exec)
  })
}

/** Register a `tools/execute` listener that leaves native file tools unaffected. */
export function registerNonFileExecution(ctx: Context, handler: Events['tools/execute']) {
  return ctx.on('tools/execute', function (exec, next) {
    if (nativeFileToolNames.some((name) => name === exec.name)) return next()
    return handler.call(this, exec, next)
  })
}

function registersFileTool(fiber: Fiber, name: NativeFileToolName): boolean {
  const config = fiber.effectiveConfig
  if (typeof config !== 'object' || config === null) return false
  return name === 'apply_patch'
    ? (Reflect.get(config, 'applyPatch') ?? Reflect.get(config, 'edit')) === true
    : Reflect.get(config, name) === true
}

export function nativeFileProvider(ctx: Context, agent: Agent, definition: ToolDefinition, name: NativeFileToolName) {
  if (definition.name !== name) return
  return nativeToolProvider(ctx, agent, definition, '@deepseek-ai/dsh-tool-fs', (owner) =>
    registersFileTool(owner, name),
  )
}

/** Parse only an unambiguous wire argument with the executing suite's own parser.
 * An Agent tool, scoped override or unknown provider may speak another patch dialect. */
export function dshPatchSyntaxError(
  ctx: Context,
  agent: Agent,
  definition: ToolDefinition | undefined,
  rawInput: unknown,
): string | undefined {
  const args = plainToolRecord(rawInput)
  const input = args?.input
  // Bound synchronous parsing of untrusted input. Larger patches keep normal approval.
  if (
    !args ||
    !Object.hasOwn(args, 'input') ||
    Object.keys(args).length !== 1 ||
    typeof input !== 'string' ||
    input.length > 262_144 ||
    !input.trim()
  )
    return
  if (definition?.name !== 'apply_patch') return
  const fileTools = nativeFileProvider(ctx, agent, definition, 'apply_patch')
  if (!fileTools) return
  try {
    const { parsePatch, PatchParseError } = createRequire(fileTools)('@deepseek-ai/dsh-fs-patch') as {
      parsePatch(input: string): unknown
      PatchParseError: new (...args: never[]) => Error & { lineNumber: number; reason: string }
    }
    try {
      parsePatch(input)
    } catch (error) {
      if (!(error instanceof PatchParseError)) return
      // Some parser explanations interpolate a path. Only copy fixed header diagnostics.
      const detail =
        error.reason === "Expected '*** Begin Patch'" || error.reason === "Expected '*** End Patch'"
          ? ': ' + error.reason
          : ''
      return 'Invalid patch at line ' + error.lineNumber + detail
    }
  } catch {
    // An optional peer or its precise registration could not be verified.
    return
  }
}

import type * as acp from '@agentclientprotocol/sdk'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { antigravityPresentationTool, isAntigravityInteractionCall } from '../../agents/antigravity.ts'
import { codexConflictsWithTool } from '../../agents/codex.ts'
import { isLikelyMcpToolCall, mcpDispatcherEnvelope, plainToolRecord, qualifiedMcpTool } from '../../agents/mcp-tool.ts'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'
import { hasExplicitMetaConflict } from './bridge-tool-identity.ts'
import { hostFileDiff, type FileDiffReceipts } from './file-diff-receipts.ts'
import { normalizeNativeToolPresentation, resolveNativePresentationTool } from './native-tool-presentation.ts'
import { hostProgramCalls, type ProgramCallReceipts } from './program-call-receipts.ts'
import type { ToolDirectoryOwner } from './tool-directory-owner.ts'

interface PresentedToolRecord {
  readonly resolvedTool: string
  readonly outerRouterName?: string
  readonly isRouterEnvelope: boolean
}

export interface BridgeToolPresenterOptions {
  readonly wireProfile: string | undefined
  readonly serverName: string
  readonly definitions: ReadonlyMap<string, ToolDefinition>
  readonly directory: ToolDirectoryOwner
  readonly identityOf: (call: acp.ToolCallUpdate) => { tool?: string; source?: AcpPermissionCheck['identitySource'] }
  readonly programCallReceipts: ProgramCallReceipts
  readonly fileDiffReceipts: FileDiffReceipts
}

function normalizedNonShellKind(
  name: string,
  callKind: acp.ToolCallUpdate['kind'],
  isHostDefinition: boolean,
): acp.ToolKind | undefined {
  const isShellTool = name === 'bash' || name === 'pwsh' || name.startsWith('terminal_')
  if (isShellTool) return 'execute'
  if (name === 'read' || name === 'read_image') return 'read'
  if (name === 'edit' || name === 'write' || name === 'str_replace_editor') return 'edit'
  if (name === 'glob' || name === 'grep') return 'search'
  if (name === 'web_fetch' || name === 'web_search') return 'fetch'
  if (isHostDefinition && callKind === 'execute') return 'other'
  return undefined
}

/**
 * Normalize streaming ACP tool call frames for presentation and receipt claiming.
 *
 * Tracks each `toolCallId`'s confirmed tool name and optional outer router wrapper
 * name (e.g. `call_mcp_tool` or `DeferExecuteTool`) so completion frames that repeat
 * the outer router name without re-sending `rawInput` stay bound to the resolved DSH
 * tool and claim `ProgramCallReceipts` / `FileDiffReceipts` without false conflicts.
 */
export function createBridgeToolPresenter(options: BridgeToolPresenterOptions) {
  const { wireProfile, serverName, definitions, directory, identityOf, programCallReceipts, fileDiffReceipts } = options
  const presented = new Map<string, PresentedToolRecord>()
  const pendingOuterRouterNames = new Map<string, string>()

  const clear = (): void => {
    presented.clear()
    pendingOuterRouterNames.clear()
  }

  const presentTool = (call: acp.ToolCallUpdate): acp.ToolCallUpdate => {
    if (wireProfile === 'antigravity' && isAntigravityInteractionCall(call)) return call

    const identity = identityOf(call)
    const prior = presented.get(call.toolCallId)
    const previousName = prior?.resolvedTool
    const input = plainToolRecord(call.rawInput)
    const rawMeta = plainToolRecord(call._meta)
    const allowMissingArguments = wireProfile === 'codex' && rawMeta?.is_mcp_tool_call === true
    const envelope = mcpDispatcherEnvelope(call.rawInput, serverName, undefined, definitions, { allowMissingArguments })
    const hasEmptyOrAbsentInput = call.rawInput == null || (input !== undefined && Object.keys(input).length === 0)

    const isRouterContinuation =
      prior !== undefined &&
      prior.isRouterEnvelope &&
      prior.outerRouterName !== undefined &&
      call.name === prior.outerRouterName &&
      identity.tool === undefined &&
      envelope === undefined &&
      hasEmptyOrAbsentInput &&
      !hasExplicitMetaConflict(call, serverName) &&
      !(rawMeta !== undefined && Object.hasOwn(rawMeta, 'mcp')) &&
      !(wireProfile === 'codex' && codexConflictsWithTool(call, serverName, prior.resolvedTool))

    const reportedTool = isRouterContinuation
      ? undefined
      : (identity.tool ?? (identity.source === 'name' ? call.name : undefined))
    // A status-only update (or router lifecycle continuation frame repeating the same outer router name)
    // may echo a receipt. An explicit or previously resolved identity must agree with the Host program
    // that issued it. The activity renderer also reads unmarked MCP envelopes; they may contradict a
    // receipt, but must never establish permission identity.
    const displayed =
      typeof input?.tool === 'string' && plainToolRecord(input.arguments)
        ? input.tool
        : envelope && !envelope.conflict && envelope.hasArguments
          ? envelope.tool
          : undefined
    const conflict =
      !isRouterContinuation &&
      ((displayed !== undefined &&
        ((input?.server !== undefined && input.server !== serverName) ||
          envelope?.conflict === true ||
          (reportedTool !== undefined && displayed !== reportedTool))) ||
        (identity.source !== undefined && !reportedTool) ||
        (previousName !== undefined &&
          definitions.has(previousName) &&
          reportedTool !== undefined &&
          reportedTool !== previousName))

    if ('sessionUpdate' in call) {
      const file = fileDiffReceipts.claim(
        call.toolCallId,
        call.rawOutput,
        conflict ? null : (reportedTool ?? displayed ?? previousName),
        (name) => {
          const definition = definitions.get(name)
          return (
            !!definition &&
            !!directory.prompt &&
            !directory.prompt.aborted &&
            directory.isLive() &&
            directory.isDefinitionLive(definition)
          )
        },
      )
      if (file !== undefined) call = Object.assign({ ...call }, { [hostFileDiff]: file })
    }

    const receipt = programCallReceipts.claim(
      call.toolCallId,
      call.rawOutput,
      conflict ? null : (reportedTool ?? displayed ?? previousName),
    )
    if (receipt === null) {
      presented.delete(call.toolCallId)
      pendingOuterRouterNames.delete(call.toolCallId)
      call = Object.assign({ ...call }, { [hostProgramCalls]: null })
    } else if (receipt !== undefined) {
      const { toolName, program } = receipt
      const isRouterCall =
        prior?.isRouterEnvelope === true || (envelope !== undefined && !envelope.conflict && envelope.tool === toolName)
      const outerRouterName =
        prior?.outerRouterName ??
        (isRouterCall &&
        typeof call.name === 'string' &&
        call.name !== toolName &&
        qualifiedMcpTool(serverName, call.name, definitions) !== toolName
          ? call.name
          : isRouterCall
            ? pendingOuterRouterNames.get(call.toolCallId)
            : undefined)
      presented.set(call.toolCallId, {
        resolvedTool: toolName,
        ...(outerRouterName !== undefined ? { outerRouterName } : {}),
        isRouterEnvelope: isRouterCall,
      })
      pendingOuterRouterNames.delete(call.toolCallId)
      const acceptedReceiptEnvelope =
        envelope !== undefined &&
        !envelope.conflict &&
        envelope.unwrapped === true &&
        envelope.hasArguments === true &&
        envelope.tool === toolName
          ? envelope
          : undefined
      return Object.assign(
        {
          ...call,
          ...(acceptedReceiptEnvelope !== undefined ? { rawInput: acceptedReceiptEnvelope.arguments } : {}),
          name: toolName,
          title: toolName,
          ...(call.kind === 'execute' ? { kind: 'other' as const } : {}),
        },
        { [hostProgramCalls]: program },
      )
    }

    const definition = identity.tool === undefined ? undefined : definitions.get(identity.tool)

    let name = definition?.name ?? (envelope && !isRouterContinuation ? undefined : previousName)
    if (name === undefined && wireProfile === 'antigravity') {
      const tool = antigravityPresentationTool(call, serverName, definitions)
      name = (tool !== undefined && definitions.has(tool) ? tool : undefined) ?? resolveNativePresentationTool(call)
    }
    if (name === undefined) {
      if (
        prior === undefined &&
        typeof call.name === 'string' &&
        !definitions.has(call.name) &&
        hasEmptyOrAbsentInput &&
        isLikelyMcpToolCall(call)
      ) {
        pendingOuterRouterNames.set(call.toolCallId, call.name)
      }
      return call
    }

    const isRouterCall =
      prior?.isRouterEnvelope === true || (envelope !== undefined && !envelope.conflict && envelope.tool === name)
    const outerRouterName =
      prior?.outerRouterName ??
      (isRouterCall &&
      typeof call.name === 'string' &&
      call.name !== name &&
      qualifiedMcpTool(serverName, call.name, definitions) !== name
        ? call.name
        : isRouterCall
          ? pendingOuterRouterNames.get(call.toolCallId)
          : undefined)
    presented.set(call.toolCallId, {
      resolvedTool: name,
      ...(outerRouterName !== undefined ? { outerRouterName } : {}),
      isRouterEnvelope: isRouterCall,
    })
    pendingOuterRouterNames.delete(call.toolCallId)

    const acceptedEnvelope =
      envelope !== undefined &&
      !envelope.conflict &&
      envelope.unwrapped === true &&
      envelope.hasArguments === true &&
      definition !== undefined &&
      envelope.tool === definition.name
        ? envelope
        : undefined
    const unwrappedInput = acceptedEnvelope !== undefined ? acceptedEnvelope.arguments : call.rawInput

    const isHostDefinition = definition !== undefined || (isRouterCall && definitions.has(name))

    if (wireProfile !== 'antigravity') {
      return {
        ...call,
        ...(acceptedEnvelope !== undefined ? { rawInput: unwrappedInput } : {}),
        title: name,
        name,
        ...(name === 'bash'
          ? { kind: 'execute' as const }
          : isHostDefinition && !name.startsWith('terminal_') && call.kind === 'execute'
            ? { kind: 'other' as const }
            : {}),
      }
    }

    const { rawInput, rawOutput, content, title } = normalizeNativeToolPresentation(
      unwrappedInput,
      call.rawOutput,
      call.content,
      name,
    )
    const nextKind = normalizedNonShellKind(name, call.kind, isHostDefinition)

    // Same tool title as the native host. Transport capability names stay out of the conversation row.
    return {
      ...call,
      rawInput,
      rawOutput,
      ...(content !== undefined ? { content } : {}),
      title: typeof title === 'string' && title.trim() ? title : name,
      name,
      ...(nextKind !== undefined ? { kind: nextKind } : {}),
    }
  }

  return { presentTool, clear }
}

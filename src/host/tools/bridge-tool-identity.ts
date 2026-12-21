import type * as acp from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'
import type { AcpMcpLease } from '../../runtime/session/mcp-lease.ts'
import type { ToolDirectoryOwner } from './tool-directory-owner.ts'
import { rejectPermissionOnce } from '../../domain/policy/permissions.ts'
import {
  antigravityTitledTool,
  antigravityToolIdentity,
  isAntigravityInteractionCall,
} from '../../agents/antigravity.ts'
import { codeBuddyConflictsWithTool, codeBuddyDeferredInput } from '../../agents/codebuddy.ts'
import { codexMcpInput, codexElicitationTool, codexConflictsWithTool } from '../../agents/codex.ts'
import { devinTitledTool, devinToolTitleHint } from '../../agents/devin.ts'
import {
  directMcpArgumentsCompatible,
  explicitForeignQualifiedMcpTool,
  isOuterRouterNameConflicting,
  mcpDispatcherEnvelope,
  plainToolRecord,
  qualifiedMcpTool,
  serverQualifiedTitleTool,
  type CorrelatedMcpIdentity,
} from '../../agents/mcp-tool.ts'

export function hasExplicitMetaConflict(call: acp.ToolCallUpdate, serverName: string): boolean {
  const metadata = plainToolRecord(call._meta)
  if (metadata === undefined) return false
  if (Object.hasOwn(metadata, 'is_mcp_tool_call') && metadata.is_mcp_tool_call !== true) return true
  if (Object.hasOwn(metadata, 'server') && metadata.server !== serverName) return true
  if (Object.hasOwn(metadata, 'serverName') && metadata.serverName !== serverName) return true
  if (explicitForeignQualifiedMcpTool(metadata.tool, serverName)) return true
  if (explicitForeignQualifiedMcpTool(metadata.toolName, serverName)) return true
  if (Object.hasOwn(metadata, 'mcp')) {
    const mcp = plainToolRecord(metadata.mcp)
    if (mcp === undefined) return true
    const server = mcp.server ?? mcp.serverName
    const tool = mcp.tool ?? mcp.toolName
    if (typeof server !== 'string' || server !== serverName) return true
    if (typeof tool !== 'string' || tool.length === 0) return true
    if (Object.hasOwn(mcp, 'server') && Object.hasOwn(mcp, 'serverName') && mcp.server !== mcp.serverName) return true
    if (Object.hasOwn(mcp, 'tool') && Object.hasOwn(mcp, 'toolName') && mcp.tool !== mcp.toolName) return true
  }
  return false
}

interface IdentityCandidate {
  readonly tool: string | undefined
  readonly source: AcpPermissionCheck['identitySource']
  readonly routerEnvelope?: boolean
}

/** Resolve wire evidence against the advertised directory of this specific connection. */
export function bridgeToolIdentity(
  wireProfile: string | undefined,
  serverName: string,
  definitions: ReadonlyMap<string, ToolDefinition>,
  directory: ToolDirectoryOwner,
  visible?: ReadonlyMap<string, ToolSchema>,
) {
  const identityOf = (
    call: acp.ToolCallUpdate,
    peerIdentity?: CorrelatedMcpIdentity,
    requestMeta?: unknown,
  ): { tool?: string; source?: AcpPermissionCheck['identitySource'] } => {
    if (wireProfile === 'antigravity' && isAntigravityInteractionCall(call)) return {}

    // Explicit `_meta.mcp` remains scoped to Antigravity so foreign Devin metadata tests stay untouched.
    // Do NOT short-circuit on generic dispatcher `_meta.toolName` (such as `"call_mcp_tool"`), which
    // accompanies ordinary MCP dispatcher envelopes (`{ ServerName, ToolName, Arguments }`).
    if (wireProfile === 'antigravity') {
      const agyMeta = antigravityToolIdentity(call, serverName)
      if (agyMeta.tool !== undefined) return agyMeta
      const rawMeta = plainToolRecord(call._meta)
      if (hasExplicitMetaConflict(call, serverName) || (rawMeta !== undefined && Object.hasOwn(rawMeta, 'mcp'))) {
        return { source: 'antigravity-meta' }
      }
    } else if (wireProfile !== 'devin' && hasExplicitMetaConflict(call, serverName)) {
      return call.name == null ? {} : { source: 'name' }
    }

    const meta = call._meta?.claudeCode as { toolName?: unknown } | undefined
    const candidates: IdentityCandidate[] = []
    if (peerIdentity) {
      candidates.push({
        tool: qualifiedMcpTool(serverName, peerIdentity.qualifiedName, definitions),
        source: peerIdentity.source,
      })
    }

    // Shape B: Protocol-level Router/Dispatcher envelopes (explicit `{ server, tool, args }`
    // or qualified `{ toolName: "mcp__<server>__<tool>", params }` or standalone approval).
    const deferred = wireProfile === 'codebuddy' ? codeBuddyDeferredInput(call, serverName, definitions) : undefined
    if (deferred !== undefined) {
      if (deferred.tool !== undefined && deferred.params !== undefined) {
        const targetDef = definitions.get(deferred.tool)
        if (
          targetDef !== undefined &&
          Object.keys(deferred.params).length > 0 &&
          !directMcpArgumentsCompatible(deferred.params, targetDef.parameters, visible?.get(deferred.tool)?.parameters)
        ) {
          return { source: 'codebuddy-deferred-input' }
        }
      }
      candidates.push({ tool: deferred.tool, source: 'codebuddy-deferred-input', routerEnvelope: true })
    }

    if (wireProfile === 'codex' || wireProfile === 'codebuddy') {
      const input = codexMcpInput(call, serverName)
      if (input) candidates.push({ tool: input.tool, source: 'codex-input', routerEnvelope: true })
    }

    if (wireProfile !== 'devin') {
      const allowMissingArguments =
        wireProfile !== 'codebuddy' && plainToolRecord(call._meta)?.is_mcp_tool_call === true
      const envelope = mcpDispatcherEnvelope(call.rawInput, serverName, requestMeta, definitions, {
        allowMissingArguments,
      })
      if (envelope !== undefined) {
        const source: AcpPermissionCheck['identitySource'] =
          wireProfile === 'codebuddy' && envelope.qualifiedToolEnvelope
            ? 'codebuddy-deferred-input'
            : wireProfile === 'codex'
              ? 'codex-input'
              : 'mcp-input'
        if (envelope.conflict) return { source }
        if (envelope.tool !== undefined) {
          const targetDef = definitions.get(envelope.tool)
          const argsRecord = envelope.hasArguments ? plainToolRecord(envelope.arguments) : undefined
          if (
            targetDef !== undefined &&
            argsRecord !== undefined &&
            Object.keys(argsRecord).length > 0 &&
            !directMcpArgumentsCompatible(argsRecord, targetDef.parameters, visible?.get(envelope.tool)?.parameters)
          ) {
            return { source }
          }
          if (!candidates.some((c) => c.source === source)) {
            candidates.push({ tool: envelope.tool, source, routerEnvelope: true })
          }
        }
      }
    }

    // Shape A: Direct & `_meta` qualified MCP tool calls.
    if (meta?.toolName != null) {
      candidates.push({ tool: qualifiedMcpTool(serverName, meta.toolName, definitions), source: 'claude-meta' })
    }
    if (call._meta?.['cognition.ai/toolName'] != null) {
      candidates.push({
        tool: qualifiedMcpTool(serverName, call._meta['cognition.ai/toolName'], definitions),
        source: 'devin-meta',
      })
    }
    if (wireProfile === 'antigravity' && call.name == null) {
      const rawMeta = plainToolRecord(call._meta)
      const metaToolName = rawMeta?.toolName ?? rawMeta?.tool
      if (typeof metaToolName === 'string') {
        const metaQualified = qualifiedMcpTool(serverName, metaToolName, definitions)
        const targetDef = metaQualified === undefined ? undefined : definitions.get(metaQualified)
        if (
          metaQualified !== undefined &&
          targetDef !== undefined &&
          directMcpArgumentsCompatible(call.rawInput, targetDef.parameters, visible?.get(metaQualified)?.parameters)
        ) {
          candidates.push({
            tool: metaQualified,
            source: 'antigravity-meta',
          })
        }
      }
    }
    if (typeof call.name === 'string') {
      const qualified = qualifiedMcpTool(serverName, call.name, definitions)
      if (qualified !== undefined || explicitForeignQualifiedMcpTool(call.name, serverName)) {
        candidates.push({ tool: qualified, source: 'name' })
      }
    }

    // Protocol-structural ACP v1 fallback: when the Agent registers MCP tools directly
    // (omitting `call.name` and wrapper `rawInput`), accept a server-qualified `title`
    // only when corroborated by a concrete plain-object `rawInput` matching the tool schema.
    if (candidates.length === 0 && wireProfile !== 'devin' && wireProfile !== 'codebuddy' && call.name == null) {
      const titledTool = serverQualifiedTitleTool(call.title, serverName, definitions)
      if (titledTool !== undefined) {
        const targetDef = definitions.get(titledTool)
        if (
          targetDef !== undefined &&
          directMcpArgumentsCompatible(call.rawInput, targetDef.parameters, visible?.get(titledTool)?.parameters)
        ) {
          candidates.push({ tool: titledTool, source: 'qualified-title' })
        }
      }
    }

    // Only runtime-specific, complete labels identify a server. A bare native
    // name alone never grants approval; Devin may also repeat the exact native
    // name alongside its complete server label, which must agree byte-for-byte.
    if (candidates.length === 0 && wireProfile === 'devin') {
      const title = devinTitledTool(call.title)
      if (title !== undefined && (call.name == null || call.name === title))
        candidates.push({ tool: title, source: 'devin-title' })
    }

    const first = candidates[0]
    if (first === undefined) {
      if (wireProfile === 'antigravity') {
        const agyFallback = antigravityToolIdentity(call, serverName)
        if (agyFallback.source !== undefined) return { source: agyFallback.source }
      }
      return call.name == null ? {} : { source: 'name' }
    }
    // A CodeBuddy connection may also send ordinary ACP-qualified calls; keep
    // that pre-existing exact-name path. Missing-argument Codex metadata alone
    // is not a substitute for a concrete Router envelope on CodeBuddy.
    if (
      wireProfile === 'codebuddy' &&
      deferred === undefined &&
      first.source === 'codex-input' &&
      !candidates.some((candidate) => candidate.source === 'name')
    )
      return { source: first.source }
    const hasRouterCandidate = candidates.some((candidate) => candidate.routerEnvelope === true)
    if (
      first.tool === undefined ||
      candidates.some((candidate) => candidate.tool !== first.tool) ||
      (hasRouterCandidate
        ? isOuterRouterNameConflicting(call.name, first.tool, serverName, definitions)
        : call.name != null &&
          call.name !== first.tool &&
          qualifiedMcpTool(serverName, call.name, definitions) !== first.tool)
    )
      return { source: first.source }
    return { tool: first.tool, source: first.source }
  }
  const definitionOf = (
    call: acp.ToolCallUpdate,
    peerIdentity?: CorrelatedMcpIdentity,
    requestMeta?: unknown,
  ): ToolDefinition | undefined => {
    const tool = identityOf(call, peerIdentity, requestMeta).tool
    return tool === undefined ? undefined : definitions.get(tool)
  }
  const elicitationTarget = (request: acp.CreateElicitationRequest, call: acp.ToolCallUpdate | undefined) => {
    const tool = wireProfile === 'codex' ? codexElicitationTool(request, call, serverName, definitions) : undefined
    return tool === undefined ? undefined : definitions.get(tool)
  }
  const inspectPermission: NonNullable<AcpMcpLease['inspectPermission']> = async (request, peerIdentity) => {
    directory.clearPermission(request)
    const captured = directory.capturePrompt()
    const capturedPrompt = captured.signal
    const call = request.toolCall
    const identity = identityOf(call, peerIdentity, request._meta)
    const meta = call._meta?.claudeCode as { toolName?: unknown } | undefined
    const source = identity.source
    const titleName =
      wireProfile === 'devin'
        ? devinToolTitleHint(call.title)
        : wireProfile === 'antigravity'
          ? antigravityTitledTool(call.title, serverName, definitions)
          : serverQualifiedTitleTool(call.title, serverName, definitions)
    const facts: Omit<AcpPermissionCheck, 'reason'> = {
      ...(source === undefined ? {} : { identitySource: source }),
      structuredIdentityPresent:
        call.name != null ||
        meta?.toolName != null ||
        call._meta?.['cognition.ai/toolName'] != null ||
        source === 'codex-input' ||
        source === 'mcp-input' ||
        source === 'qualified-title' ||
        source === 'codebuddy-deferred-input' ||
        source === 'antigravity-meta',
      titleMatchesCurrentTool: titleName !== undefined && definitions.has(titleName),
    }
    // This lease owns only its advertised DSH tools. A native Agent tool has
    // the ACP prompt/connection lifetime even when an unrelated Host tool
    // registration has retired this bridge. A matching DSH title remains
    // ambiguous evidence and must not bypass the bridge's liveness fence.
    if (identity.tool === undefined && !facts.titleMatchesCurrentTool) return { ...facts, reason: 'identity-unmatched' }
    if (!directory.isLive()) return { ...facts, reason: 'inactive-connection' }
    if (capturedPrompt === undefined || capturedPrompt.aborted) return { ...facts, reason: 'inactive-prompt' }
    const captureFence = (definition: ToolDefinition, revocationOnly = false): AbortSignal =>
      directory.capturePermission(request, captured, definition, revocationOnly)
    const definition = identity.tool === undefined ? undefined : definitions.get(identity.tool)
    if (definition === undefined) {
      // An identified call to our own server with an unknown name cannot
      // execute, even after approval. Do not ask a user to repair a protocol
      // error, and never strip markup or guess arguments to make it runnable.
      if (identity.tool !== undefined)
        return { ...facts, reason: 'invalid-tool-name', response: rejectPermissionOnce(request) }
      // A matching title alone cannot authorize execution. It only
      // keeps this ambiguous manual question revocable with its advertised target.
      const titleTarget = titleName === undefined ? undefined : definitions.get(titleName)
      if (titleTarget !== undefined) captureFence(titleTarget, true)
      return { ...facts, reason: 'identity-unmatched' }
    }
    // The tool was replaced or revoked after this connection advertised it.
    // Approval could not make it executable, so refuse this one request and
    // leave the connection's remaining tools usable.
    if (!directory.isDefinitionLive(definition))
      return {
        ...facts,
        toolName: definition.name,
        reason: 'invalid-tool-name',
        response: rejectPermissionOnce(request),
      }
    captureFence(definition)
    const verified =
      source !== undefined &&
      source !== 'devin-title' &&
      source !== 'antigravity-title' &&
      !(wireProfile === 'codebuddy' && codeBuddyConflictsWithTool(call, serverName, definition.name, definitions)) &&
      !(
        wireProfile === 'codex' && codexConflictsWithTool(call, serverName, definition.name, request._meta, definitions)
      )
    return {
      ...facts,
      toolName: definition.name,
      reason: 'approval-required',
      ...(verified && { verifiedToolName: definition.name }),
    }
  }
  return { identityOf, definitionOf, elicitationTarget, inspectPermission }
}

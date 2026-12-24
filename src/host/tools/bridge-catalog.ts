import type { Context } from '@deepseek-ai/cordis'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { RUN_CODE_NAME, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { currentTool } from './current-tool.ts'
import type { ReadStepToolAdmission } from './step-tool-admissions.ts'
import {
  acpSupplementPolicyKey,
  isToolAllowedByAcpSupplementPolicy,
  type AcpSupplementPolicyState,
  type ReadAcpSupplementPolicy,
} from './supplement-policy.ts'
import { createTeamToolContext } from '../subagent/tree.ts'

export function bridgeInstructions(names: ReadonlyMap<string, ToolSchema>): string {
  const base =
    'DSH host tools on this server follow DSH sandbox and approval rules; Agent-native tools keep their own rules.'
  if (names.has('skill')) {
    return `${base} Load listed DSH host skills with the "skill" tool; do not invoke them through native skill loaders or copy them into native skill directories.`
  }
  if (names.has(RUN_CODE_NAME)) {
    return `${base} Use a DSH skill only if declared in the host SDK, through "${RUN_CODE_NAME}" as documented; do not invoke DSH skills through native skill loaders or copy them into native skill directories.`
  }
  return base
}

function schemaValueKey(schemas: readonly ToolSchema[]): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stable(item)]),
    )
  }
  // The directory has already ordered and deduplicated tool names.
  return JSON.stringify(schemas.map(stable))
}

export interface DirectoryRules {
  readonly key: string
  readonly supplements?: AcpSupplementPolicyState
  allows(name: string): boolean
}

export interface BridgeAccess {
  readonly readAdmission: ReadStepToolAdmission | undefined
  readRules(): DirectoryRules
}

/** The ACP entry always requires both the Host step and the route policy. */
export function acpBridgeAccess(
  readAdmission: ReadStepToolAdmission,
  readPolicy: ReadAcpSupplementPolicy,
): BridgeAccess {
  if (typeof readAdmission !== 'function' || typeof readPolicy !== 'function')
    throw new Error('ACP_BRIDGE_POLICY_REQUIRED')
  return {
    readAdmission,
    readRules() {
      const supplements = readPolicy()
      return {
        supplements,
        get key() {
          return acpSupplementPolicyKey(supplements)
        },
        allows: (name) => isToolAllowedByAcpSupplementPolicy(name, supplements),
      }
    },
  }
}

export function bridgeDefinitions(
  ctx: Context,
  sessionId: string,
  schemas: readonly ToolSchema[] | undefined,
  readAdmission: ReadStepToolAdmission,
  readPolicy: ReadAcpSupplementPolicy,
) {
  return resolveToolDirectory(ctx, sessionId, schemas, acpBridgeAccess(readAdmission, readPolicy))
}

export function resolveToolDirectory(
  ctx: Context,
  sessionId: string,
  schemas: readonly ToolSchema[] | undefined,
  access: BridgeAccess,
) {
  if (schemas === undefined) return undefined
  const agent = ctx.get('agents', false)?.get(sessionId as never)
  const tools = ctx.get('tools', false)
  if (agent === undefined || tools === undefined) return undefined
  const { readAdmission } = access
  const admission = readAdmission?.(agent)
  if (readAdmission !== undefined && (!admission || admission.agent !== agent)) return undefined
  const teamContext = createTeamToolContext(ctx, agent)
  const visible = new Map<string, ToolSchema>()
  const duplicates = new Set<string>()
  for (const schema of schemas) {
    if (visible.has(schema.name)) duplicates.add(schema.name)
    else visible.set(schema.name, schema)
  }
  const definitions = new Map<string, ToolDefinition>()
  const rules = access.readRules()
  for (const name of [...visible.keys()].sort()) {
    if (duplicates.has(name) || !rules.allows(name)) continue
    const definition = currentTool(tools, name, agent)
    if (definition !== undefined && (admission === undefined || admission.toolStep.declares(definition))) {
      definitions.set(name, definition)
    }
  }
  if (definitions.size === 0) return undefined
  return {
    agent,
    tools,
    teamContext,
    definitions,
    visible,
    policyKey: rules.key,
    supplements: rules.supplements,
  }
}

/** Registry-owned identity keys track scoped tool and visible schema changes. */
export function createDshToolBridgeKey(readAdmission: ReadStepToolAdmission) {
  const key = createToolDirectoryKey()
  return (
    ctx: Context,
    sessionId: string,
    schemas: readonly ToolSchema[] | undefined,
    readPolicy: ReadAcpSupplementPolicy,
  ) => key(ctx, sessionId, schemas, acpBridgeAccess(readAdmission, readPolicy))
}

export function createToolDirectoryKey() {
  const identities = new WeakMap<object, number>()
  let nextIdentity = 0
  const identity = (value: object): number => {
    let id = identities.get(value)
    if (id === undefined) {
      id = ++nextIdentity
      identities.set(value, id)
    }
    return id
  }
  return (
    ctx: Context,
    sessionId: string,
    schemas: readonly ToolSchema[] | undefined,
    access: BridgeAccess,
  ): unknown => {
    const bridge = resolveToolDirectory(ctx, sessionId, schemas, access)
    return bridge === undefined
      ? undefined
      : JSON.stringify([
          identity(bridge.agent),
          bridge.policyKey,
          schemaValueKey([...bridge.definitions.keys()].map((name) => bridge.visible.get(name)!)),
          ...[...bridge.definitions].map(([name, definition]) => [name, identity(definition)]),
        ])
  }
}

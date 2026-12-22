/** Validated Agent configuration shared by Loader and the ACP settings editor. */
import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import {
  ACP_AGENT_IDS,
  ACP_AGENT_ID_PATTERN,
  acpRouteId,
  effectiveRuntimeOf,
} from '../../domain/session/agent-config.ts'
import type { AcpAgentConfig, AcpAgentId, AcpConfiguredRuntime } from '../../domain/session/agent-config.ts'
import { validExecutableCommand } from '../../contract/agent-config.ts'
import { ACP_SUPPLEMENT_KEYS, type AcpSupplementsConfig } from '../../contract/supplements.ts'
import { isOpenCodeProjectTool, supportsOpenCodeProjectTools } from '../../contract/opencode-project-tools.ts'

export interface AcpSettings {
  agents: Record<string, AcpAgentConfig>
  createAgentSessionTool?: boolean
  cleanOnArchive?: boolean
  acpSupplements?: AcpSupplementsConfig
}
export interface Config {
  agents: Volatile<Record<string, AcpAgentConfig>>
  createAgentSessionTool?: Volatile<boolean | undefined>
  cleanOnArchive?: Volatile<boolean | undefined>
  acpSupplements?: Volatile<AcpSupplementsConfig | undefined>
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Validate one agent entry; unknown and retired keys are dropped (schemastery strip semantics). */
function agentConfigOf(id: string, raw: unknown): AcpAgentConfig {
  if (!ACP_AGENT_ID_PATTERN.test(id)) {
    throw new TypeError(
      `dsh-acp settings: agent id "${id}" must match ${String(ACP_AGENT_ID_PATTERN)} (it becomes LLM route "${acpRouteId(id)}")`,
    )
  }
  if (!isPlainObject(raw)) throw new TypeError(`dsh-acp settings: agents.${id} must be an object`)
  const name = raw['name']
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError(`dsh-acp settings: agents.${id}.name must be a non-empty string`)
  }
  const command = raw['command']
  if (typeof command !== 'string' || command.length === 0) {
    throw new TypeError(`dsh-acp settings: agents.${id}.command must be a non-empty string`)
  }
  if (!validExecutableCommand(command)) {
    throw new TypeError(
      `dsh-acp settings: agents.${id}.command must be an executable name or path without control characters; enter paths directly without surrounding quotes and put arguments in "args"`,
    )
  }
  const args = raw['args'] ?? []
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw new TypeError(`dsh-acp settings: agents.${id}.args must be an array of strings`)
  }
  const env = raw['env'] ?? {}
  if (!isPlainObject(env) || !Object.values(env).every((value) => typeof value === 'string')) {
    throw new TypeError(`dsh-acp settings: agents.${id}.env must be a map of string values`)
  }
  // Legacy per-profile nativeFileTools, nativeFileWorkspaces, openCodeReviewModel and delegatedMode are silently ignored.
  const loginHint = raw['loginHint']
  if (loginHint !== undefined && typeof loginHint !== 'string') {
    throw new TypeError(`dsh-acp settings: agents.${id}.loginHint must be a string`)
  }
  // 边界：runtime 是专有行为绑定，只收已声明的合法值——非法值拒绝写入
  // （普通 profile 不允许拼出宿主 path/env ref，也不允许指定未知的 runtime）
  const catalogId = raw['catalogId']
  if (catalogId !== undefined && (typeof catalogId !== 'string' || !ACP_AGENT_ID_PATTERN.test(catalogId))) {
    throw new TypeError(`dsh-acp settings: agents.${id}.catalogId must be a registry identifier`)
  }
  const runtime = raw['runtime']
  if (runtime !== undefined && runtime !== 'kimi' && !ACP_AGENT_IDS.includes(runtime as AcpAgentId)) {
    throw new TypeError(
      `dsh-acp settings: agents.${id}.runtime must be one of ${ACP_AGENT_IDS.map((value) => JSON.stringify(value)).join(', ')} (it binds the profile to a specialized runtime)`,
    )
  }
  const openCodeProjectTools = raw['openCodeProjectTools']
  if (openCodeProjectTools !== undefined) {
    if (!Array.isArray(openCodeProjectTools) || !openCodeProjectTools.every(isOpenCodeProjectTool))
      throw new TypeError(
        'dsh-acp settings: OpenCode project tools require an absolute directory and an exact tool name',
      )
    if (
      openCodeProjectTools.length > 0 &&
      !supportsOpenCodeProjectTools(id, {
        command,
        args,
        ...(runtime !== undefined && { runtime: runtime as AcpConfiguredRuntime }),
      })
    )
      throw new TypeError('dsh-acp settings: project tool permissions require a direct opencode acp launcher')
  }
  return {
    name,
    command,
    ...(openCodeProjectTools?.length && {
      openCodeProjectTools: openCodeProjectTools.map(({ directory, tool }) => ({ directory, tool })),
    }),
    args: [...args] as string[],
    env: { ...env } as Record<string, string>,
    ...(loginHint === undefined ? {} : { loginHint }),
    ...(runtime === undefined ? {} : { runtime: runtime as AcpConfiguredRuntime }),
    ...(catalogId === undefined ? {} : { catalogId }),
  }
}

/**
 * （ 内置 runtime 唯一性）内置 runtime singleton 的跨条目校验：每个内置 runtime
 * （devin/codex/claude/codebuddy/antigravity）至多一个 profile。生效绑定 = 显式 `runtime`
 * 字段优先，缺席时按 agent id 回退（与 effectiveRuntimeOf 同口径）。重复的
 * 内置 runtime 会让安装检查、模型目录与会话恢复无法稳定指向唯一配置，
 * 因此必须拒绝。
 * 无 runtime 身份的 generic profile 不受限（多实例靠稳定 profile id 区分）。
 * 错误点名已有 profile（id + 显示名），不自动覆盖/删除——绕过 UI 直写
 * settings 同样被本闸拒绝。
 */
function assertSingletonRuntimes(agents: Record<string, AcpAgentConfig>): void {
  const bound = new Map<AcpAgentId, string>()
  for (const [id, config] of Object.entries(agents)) {
    const runtime = effectiveRuntimeOf(id, config)
    if (runtime === undefined) continue
    const existing = bound.get(runtime)
    if (existing !== undefined) {
      throw new TypeError(
        `dsh-acp settings: agents.${id} duplicates the built-in runtime "${runtime}" already bound by agents.${existing} ("${agents[existing]?.name ?? existing}"); a built-in runtime is a singleton — edit the existing profile instead`,
      )
    }
    bound.set(runtime, id)
  }
}

/**
 * Validating resolver for the `dsh-acp` namespace: an absent section resolves
 * to zero agents; an invalid one throws, which is how the settings service
 * refuses the write (or keeps the last good value on an external edit).
 */
export const acpSettingsSchema: ((value: unknown) => AcpSettings) & { toJSON(): unknown } = Object.assign(
  (value: unknown): AcpSettings => {
    if (value === undefined) value = {}
    if (!isPlainObject(value))
      throw new TypeError('dsh-acp settings: the section must be an object with an "agents" map')
    // Legacy keys (handoffHistoryTool, aiApproval, devinReviewModel, reviewSelection, highRiskAction,
    // delegationInteraction, followParentMode, expandAgentSettings) are silently ignored for backward compatibility.
    const createAgentSessionTool = value['createAgentSessionTool']
    if (createAgentSessionTool !== undefined && typeof createAgentSessionTool !== 'boolean')
      throw new TypeError('dsh-acp settings: "createAgentSessionTool" must be a boolean')
    const cleanOnArchive = value['cleanOnArchive']
    if (cleanOnArchive !== undefined && typeof cleanOnArchive !== 'boolean')
      throw new TypeError('dsh-acp settings: "cleanOnArchive" must be a boolean')
    const rawSupplements = value['acpSupplements']
    let acpSupplements: AcpSupplementsConfig | undefined
    if (rawSupplements !== undefined) {
      if (!isPlainObject(rawSupplements)) throw new TypeError('dsh-acp settings: "acpSupplements" must be an object')
      const parsedSupplements: Record<string, boolean> = {}
      for (const key of ACP_SUPPLEMENT_KEYS) {
        const entry = rawSupplements[key]
        if (entry === undefined) continue
        if (typeof entry !== 'boolean')
          throw new TypeError(`dsh-acp settings: "acpSupplements.${key}" must be a boolean`)
        parsedSupplements[key] = entry
      }
      acpSupplements = parsedSupplements as AcpSupplementsConfig
    }
    const rawAgents = value['agents'] ?? {}
    if (!isPlainObject(rawAgents)) throw new TypeError('dsh-acp settings: "agents" must be a map of agent id → config')
    const agents: Record<string, AcpAgentConfig> = {}
    for (const [id, raw] of Object.entries(rawAgents)) agents[id] = agentConfigOf(id, raw)
    assertSingletonRuntimes(agents)
    return {
      agents,
      ...(createAgentSessionTool !== undefined && { createAgentSessionTool }),
      ...(cleanOnArchive !== undefined && { cleanOnArchive }),
      ...(acpSupplements !== undefined && { acpSupplements }),
    }
  },
  { toJSON: () => SettingsSchema.toJSON() },
)

const AgentSchema = z.object({
  name: z.string().required(),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  env: z.dict(z.string()).default({}),
  loginHint: z.string(),
  catalogId: z.string(),
  openCodeProjectTools: z.union([z.array(z.object({ directory: z.string().required(), tool: z.string().required() }))]),
  // The business validator accepts active identities and one retained retirement marker.
  // Do not expose the retired marker as a selectable runtime in a native enum.
  runtime: z.string(),
})
const AgentsSchema = z.dict(AgentSchema)
// An absent object must stay absent for existing configurations. A bare object schema
// would materialize an empty object and require its fields even before the user opts in.
const SupplementsSchema = z.union([
  z.object({
    office: z.boolean(),
    schedule: z.boolean(),
    cordisInspect: z.boolean(),
    agyReadImageFallback: z.boolean(),
  }),
])
const SettingsSchema = z.object({
  agents: AgentsSchema.default({}),
  createAgentSessionTool: z.boolean().default(false),
  cleanOnArchive: z.boolean().default(false),
  acpSupplements: SupplementsSchema,
})
/** Native volatile fields; Loader validates before publishing an atomic live update. */
const NativeConfig = z.object({
  agents: AgentsSchema.default({}).volatile(),
  createAgentSessionTool: z.boolean().default(false).volatile(),
  cleanOnArchive: z.boolean().default(false).volatile(),
  acpSupplements: SupplementsSchema.volatile(),
})
// Business validation belongs to Loader, not to a serialized browser callback.
// Keep the native schema/prototype intact so forms can rehydrate its plain JSON.
export const Config = new Proxy(NativeConfig, {
  get(target, key, receiver) {
    if (key !== '~standard') return Reflect.get(target, key, receiver)
    return {
      ...target['~standard'],
      validate(value: unknown) {
        return target['~standard'].validate(acpSettingsSchema(value))
      },
    }
  },
  apply(target, thisArg, args: Parameters<typeof NativeConfig>) {
    const validated = acpSettingsSchema(args[0])
    return Reflect.apply(target, thisArg, [validated, args[1]])
  },
}) as unknown as z<unknown, Config>
export type AcpSettingsSchema = typeof acpSettingsSchema

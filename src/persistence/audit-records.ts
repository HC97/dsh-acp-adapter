import {
  type AcpDegradationAuditData,
  type AcpPermissionAuditData,
  type AcpTerminalAuditData,
  type AcpSessionForkAuditData,
} from '../domain/policy/events.ts'
import type { AcpBindingData, AcpReconciliationData, AcpReplayAssessmentData } from './binding-records.ts'
/** sidecar 记录格式版本（envelope 的 `schemaVersion`）。 */
export const ACP_SIDECAR_SCHEMA_VERSION = 2 as const

/** 统一读取模型的公共 envelope 字段。 */
interface AcpSidecarEntryBase {
  /** 记录格式版本（恒为 v2）。 */
  readonly schemaVersion: typeof ACP_SIDECAR_SCHEMA_VERSION
  /** 落盘时间（epoch 毫秒）。 */
  readonly time: number
  /** per session 单调序号。 */
  readonly seq: number
  /** 稳定记录 id（派生规则见模块注释）。 */
  readonly recordId: string
  /** 宿主 dsh 会话 id（行键）。 */
  readonly dshSessionId: string
  /** ACP provider 路由 id（`acp-<id>`）；仅 binding 行有（推导自 payload.provider）。 */
  readonly acpProviderId?: string
  /** ACP 侧会话 id；binding 恒有，permission asked/decided（此后）/ reconciliation（在场时）推导自 payload。 */
  readonly acpSessionId?: string
}

/**
 * sidecar 记录的 `kind` 全集（判别联合的判别值）：`binding`/`permission`、
 * `reconciliation`（恢复对账失败 → reconciliation-required 的事实记录，载荷见
 * {@link AcpReconciliationData}）； 新增 `degradation`（tool result 内容
 * 降级事实，载荷见 {@link AcpDegradationAuditData}）； 新增 `session-fork`
 *（DSH fork 是否调用 ACP session/fork 及受控降级原因，载荷见
 * {@link AcpSessionForkAuditData}）。
 */
export interface AcpFileSystemAuditData {
  readonly operation: 'read' | 'write'
  readonly path: string
  readonly bytes: number
  readonly beforeHash: string | null
  readonly afterHash: string | null
  readonly outcome: 'ok' | 'error' | 'aborted' | 'timeout' | 'concurrent-change'
  readonly acpSessionId: string
  readonly profileId: string
  /** Content-free failure classification for diagnosing agent read requests. */
  readonly reason?: string
  /** Original ACP read window when it was a safe integer. */
  readonly line?: number
  readonly limit?: number
}

export type AcpSidecarKind =
  | 'binding'
  | 'permission'
  | 'reconciliation'
  | 'replay-assessment'
  | 'degradation'
  | 'filesystem'
  | 'terminal'
  | 'session-fork'

/** Single source of truth for sidecar kind → payload decoding/storage shape. */
export interface AcpSidecarPayloadByKind {
  binding: AcpBindingData
  permission: AcpPermissionAuditData
  reconciliation: AcpReconciliationData
  'replay-assessment': AcpReplayAssessmentData
  degradation: AcpDegradationAuditData
  filesystem: AcpFileSystemAuditData
  terminal: AcpTerminalAuditData
  'session-fork': AcpSessionForkAuditData
}

/**
 * 统一读取模型（判别联合，`kind` 判别）：`data` 访问器即落库 payload 的原内容
 * （内容消费契约不变，envelope 只是包装层）。
 */
export type AcpSidecarEntry = {
  [K in AcpSidecarKind]: AcpSidecarEntryBase & { readonly kind: K; readonly data: AcpSidecarPayloadByKind[K] }
}[AcpSidecarKind]

/** {@link AcpSidecar.append} 的入参：`time` 可缺省（由 store 的 `now()` 补齐）。 */
export type AcpSidecarEntryInput = {
  [K in AcpSidecarKind]: { readonly kind: K; readonly time?: number; readonly data: AcpSidecarPayloadByKind[K] }
}[AcpSidecarKind]

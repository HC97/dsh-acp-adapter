import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { AcpHistoryForkPoint } from '../../contract/fork-point.ts'
import type { AcpHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import type { AcpBindingData } from '../../persistence/sidecar.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import type {
  AcpPromptOptions,
  AcpRuntimeBindingRef,
  AcpRuntimeContextUsage,
  AcpSessionRuntime,
} from '../../runtime/session/session-runtime.ts'
import type { AcpPromptProjection } from '../../runtime/text-block-boundary.ts'

/** Session contract shared by recovery, model control and dispatch. */
export interface AcpProfileRuntime {
  /** Negotiate capabilities without creating session/new. */
  initialize?(signal?: AbortSignal): Promise<void>
  /** Delete an ACP session over an open idle connection when the peer advertises sessionCapabilities.delete. */
  deleteBoundSessionIfAdvertised?(
    acpSessionId: string,
    signal: AbortSignal,
    claim: () => boolean,
  ): Promise<'deleted' | 'not-advertised' | 'blocked'>
  start(signal?: AbortSignal, initialModel?: string): Promise<void>
  /**
   * Fork a parent ACP session; absent means the Agent cannot fork.
   * AcpForkPreDispatchError establishes that no remote fork was dispatched.
   * validateBeforeDispatch runs synchronously after durable intent persistence.
   */
  fork?(
    parentSessionId: string,
    signal?: AbortSignal,
    expected?: { readonly agent?: AcpBindingData['agent']; readonly protocolVersion?: number },
    beforeDispatch?: () => Promise<void>,
    validateBeforeDispatch?: () => void,
    historyForkPoint?: AcpHistoryForkPoint,
    readSourcePrefix?: (messageId: string) => Promise<string | undefined>,
  ): Promise<acp.ForkSessionResponse>
  /** Restore an existing binding; absent implementations fail closed. */
  restore?(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    onReplay?: (notification: AcpSessionNotification) => void,
  ): Promise<'reused' | 'resumed' | 'loaded'>
  restoreForLaunchEdit?(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    beforeRestore?: () => void,
    onReplay?: (notification: AcpSessionNotification) => void,
  ): Promise<'resumed' | 'loaded'>
  commitLaunchRestore?(): void
  closeForReplacement?(): Promise<void>
  /** Retire a cancelled vendor process after its response and local settlement complete. */
  retireCancelledSession?(): Promise<void>
  readonly acpSessionId?: string | undefined
  readonly nativeCommands?: AcpSessionRuntime['nativeCommands']
  readonly agentInfo?: acp.Implementation | null | undefined
  readonly agentCapabilities?: acp.AgentCapabilities | undefined
  readonly liveAgentCapabilities?: acp.AgentCapabilities | undefined
  /** Negotiated image input; absent when the owning connection is unavailable. */
  readonly inputImageSupported?: boolean | undefined
  readonly protocolVersion?: number | undefined
  /** Latest ACP session-scoped configuration used for configuration convergence. */
  readonly configOptions?: readonly acp.SessionConfigOption[] | undefined
  readonly currentModeId?: string | undefined
  readonly modes?: acp.SessionModeState | undefined
  readonly contextUsage?: AcpRuntimeContextUsage | undefined
  readonly historyForkPoint?: AcpHistoryForkPoint | undefined
  readCodexForkPrefix?: AcpSessionRuntime['readCodexForkPrefix']
  isHistoryForkPointAvailable?(point: AcpHistoryForkPoint): boolean
  readonly lastRestoreRefreshedCancelledSession?: boolean | undefined
  readonly cancelledSessionRefreshPending?: boolean | undefined
  readonly idleNativeProcessExited?: boolean
  readonly cancelledSessionRefreshBindingId?: string | undefined
  readPeerAccount?: AcpSessionRuntime['readPeerAccount']
  readonly isBusy?: boolean
  readonly diagnosticWaitStage?: AcpSessionRuntime['diagnosticWaitStage']
  hasPendingHostCalls?(): boolean
  toolControlOutcome?(toolCallId: string): AcpHostToolControlOutcome | undefined
  hasUncommittedHostFeedback?(): boolean
  hasRetainedHostFeedback?(): boolean
  waitForHostCallsSettled?(): Promise<void>
  readonly hostSettlementPending?: boolean
  flushHostFeedback?(): Promise<void>
  readonly canSteer?: boolean
  /**
   * Implementations that send steering must call `onDispatch` immediately
   * before the RPC request is handed to the transport. Returning `injected`
   * without calling it is treated as acceptance-unknown; a response-time call
   * is too late to project intervening notifications safely.
   */
  steer?(
    content: acp.ContentBlock[],
    onDispatch?: () => void,
    projection?: AcpPromptProjection,
  ): Promise<'injected' | 'promptRequired'>
  /** ACP session-scoped writes. Implementations must confirm the resulting snapshot. */
  setConfigOption?: AcpSessionRuntime['setConfigOption']
  setMode?: AcpSessionRuntime['setMode']
  prompt(
    content: acp.ContentBlock[],
    onUpdate: (notification: AcpSessionNotification) => void,
    signal?: AbortSignal,
    onTeamReport?: () => void,
    onTurnConcluded?: () => void,
    onSuccessfulToolResult?: () => void,
    options?: AcpPromptOptions,
  ): Promise<acp.PromptResponse>
  close(): Promise<void>
}

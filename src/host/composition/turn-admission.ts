import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type GenerateOptions, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  admitCurrentStep,
  AcpAdmissionError,
  type CurrentStepProof,
  type SessionLike,
} from '../../domain/session/current-step-admission.ts'
import { AcpPromptNotDispatchedError } from '../../runtime/session/session-runtime.ts'
import { sameTransferLocation } from '../../contract/handoff.ts'
import { isAutoResumeMessage } from '../../contract/message-source.ts'
import { firstTurnOptionsForModel } from '../../domain/session/first-turn-options.ts'
import { acpCanonicalHash16, modeIntentBindingKey, type AcpSidecar } from '../../persistence/sidecar.ts'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { managedModelResendSource } from './managed-model-resend.ts'
import { managedModelUnavailable } from './managed-model.ts'
import { admitAcpInput } from './session-reference-guard.ts'
import { hostLocale } from './host-locale.ts'

/** Admit the original sender, transfer and one-use retry before allocating a runtime.
 * The caller must still recheck location and audience at the dispatch boundary. */
export async function admitTurnInput({
  options,
  session,
  hostRoot,
  sessionKey,
  durableSidecar,
  matchesGeneration,
  managedRoute,
  verifiedNamed,
}: {
  options: GenerateOptions
  session: SessionLike | undefined
  hostRoot: Context | undefined
  sessionKey: string
  durableSidecar: Pick<AcpSidecar, 'blockUnconfirmedAutoResume' | 'readLatestBinding' | 'readDispatch'>
  matchesGeneration: (saved: string) => boolean
  managedRoute: boolean
  verifiedNamed: boolean
}) {
  let admissionProof: CurrentStepProof | undefined
  let messages: readonly UserMessage[]
  try {
    messages = admitCurrentStep(options, session, (proof) => {
      admissionProof = proof
    })
  } catch (error: unknown) {
    if (error instanceof AcpAdmissionError) throw LlmError.fromFailure({ message: error.message, code: error.code })
    throw error
  }
  let references = admitAcpInput(hostRoot, sessionKey, messages)
  // After a crash the dispatch guard can be the only durable evidence.
  // A Host restart instruction cannot authorize reconnect or a new session.
  // The ledger still checks for races atomically at the send boundary.
  if (messages.some(isAutoResumeMessage) && (await durableSidecar.blockUnconfirmedAutoResume(sessionKey as never)))
    throw LlmError.fromFailure({
      code: 'ACP_RECOVERY_REQUIRED',
      message: hostLocale(hostRoot)?.startsWith('zh')
        ? '上次请求的结果尚未确认。自动继续已暂停，请先核对上次操作。'
        : 'Automatic continuation paused. Check the outcome of the previous ACP request.',
    })
  // The route ID can survive replacement of the CLI between pre-step and prepareCall.
  // Verify the immutable generation before acquiring a transport or sending any context.
  if (
    messages.some(
      ({ source }) =>
        (source.kind === 'acp-handoff' && (!source.launchIdentity || !matchesGeneration(source.launchIdentity))) ||
        (source.kind === 'dsh-acp-adapter/agent-task' && !matchesGeneration(source.profileIdentity)),
    )
  )
    throw LlmError.fromFailure({
      message: 'The Agent selected for this request changed.',
      code: 'ACP_PROMPT_NOT_DISPATCHED',
    })
  const launchScopes = messages.flatMap(({ source }) =>
    (source.kind === 'acp-handoff' || source.kind === 'dsh-acp-adapter/agent-task') && source.launchScope
      ? [source.launchScope]
      : [],
  )
  const transferring = messages.some(
    ({ source }) =>
      source.kind === 'dsh-acp-adapter/agent-task' || (source.kind === 'acp-handoff' && source.part === 'delivery'),
  )
  const verifyTransferLocation = (beforeWire = false) => {
    if (
      (transferring && hostRoot && !hasLocalToolHost(hostRoot, sessionKey)) ||
      launchScopes.some((expected) => !sameTransferLocation(session?.transferLocation, expected))
    ) {
      const error = new AcpPromptNotDispatchedError(false, 'working-location')
      if (beforeWire) throw error
      throw LlmError.fromFailure({ message: error.message, code: error.code }, { cause: error })
    }
  }
  verifyTransferLocation()
  const sessionFacts = session?.facts
  const firstTurnDraft =
    sessionFacts?.firstTurnOptions?.provider === options.provider
      ? firstTurnOptionsForModel(sessionFacts.firstTurnOptions, options.model)
      : undefined
  const pendingFirstOptions = firstTurnDraft?.choices.length ? firstTurnDraft : undefined
  const selectionRevision = sessionFacts?.preselectionRevision
  const retries = messages.filter((message) => message.source.kind === managedModelResendSource)
  let originalInputSeq = session?.facts.openSteps.at(-1)?.directInput?.seq
  let confirmedRetry: ((key: string, ordinal: number) => boolean) | undefined
  if (retries.length) {
    const retry = retries[0]!
    if (
      !(managedRoute || verifiedNamed || session?.firstTurnAcpRoute?.(options.provider)) ||
      retries.length !== 1 ||
      retry.source.kind !== managedModelResendSource ||
      messages.some((message) => message.source.kind === 'user')
    )
      throw managedModelUnavailable()
    const recovered = await session?.readCommittedModelRetry?.(retry.source.failureSeq, options.signal, retry.id)
    const binding = await durableSidecar.readLatestBinding(sessionKey as never)
    if (
      !recovered?.ticket.committed ||
      binding?.status !== 'ok' ||
      recovered.ticket.bindingKey !== acpCanonicalHash16(modeIntentBindingKey(binding.binding)) ||
      (await durableSidecar.readDispatch(sessionKey as never, recovered.ticket.committed.dispatchKey))
    )
      throw managedModelUnavailable()
    const target = recovered.ticket.modelConfirmation
    if (target?.provider === options.provider && target.model === options.model) {
      // A persisted inbox notice cannot restore the user's one-use authority after a restart.
      confirmedRetry = recovered.confirmedModel ?? (() => false)
    } else if (recovered.confirmedModel) throw managedModelUnavailable()
    originalInputSeq = recovered.ticket.committed.inputSeq
    messages = messages.map((input) => (input.id === retry.id ? recovered.input : input))
    // The retry notice itself does not carry the sender of the original input.
    references = admitAcpInput(hostRoot, sessionKey, messages)
  }

  return {
    admissionProof,
    messages,
    references,
    verifyTransferLocation,
    firstTurnDraft,
    pendingFirstOptions,
    selectionRevision,
    retrying: retries.length > 0,
    originalInputSeq,
    confirmedRetry,
  }
}

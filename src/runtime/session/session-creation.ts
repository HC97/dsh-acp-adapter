import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { AcpClientConnection } from '../../protocol/v1/connection.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import { acpConfigOptionsSnapshot } from '../../protocol/v1/config-options.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../../contract/config-options.ts'

export interface RuntimeCommandDirectory {
  readonly connectionId: string
  readonly commands: ReturnType<typeof commandList>
}

export interface SessionCreation {
  readonly stageControls: boolean
  readonly connection: AcpClientConnection
  readonly connectionAbort: AbortController
  readonly updates: Map<
    string,
    {
      configOptions?: acp.SessionConfigOption[]
      currentModeId?: string
      commands?: ReturnType<typeof commandList>
    }
  >
}

export function commandList(commands: readonly acp.AvailableCommand[]) {
  return commands.map(({ name, description, input }) => ({
    name,
    description,
    ...(input?.hint === undefined ? {} : { inputHint: input.hint }),
  }))
}

export function stageSessionCreationUpdate(
  creation: SessionCreation | undefined,
  connection: AcpClientConnection,
  connectionAbort: AbortController,
  notification: AcpSessionNotification,
): void {
  if (
    creation === undefined ||
    creation.connection !== connection ||
    creation.connectionAbort !== connectionAbort ||
    connectionAbort.signal.aborted
  )
    return
  const update = notification.update
  if (!creation.stageControls && update.sessionUpdate !== 'available_commands_update') return
  if (
    update.sessionUpdate !== 'config_option_update' &&
    update.sessionUpdate !== 'current_mode_update' &&
    update.sessionUpdate !== 'available_commands_update'
  )
    return
  let staged = creation.updates.get(notification.sessionId)
  if (staged === undefined) {
    if (creation.updates.size >= 32) return
    staged = {}
  }
  if (update.sessionUpdate === 'config_option_update') {
    const configOptions = acpConfigOptionsSnapshot(update.configOptions)
    if (configOptions !== undefined) staged.configOptions = configOptions
  } else if (update.sessionUpdate === 'available_commands_update') {
    staged.commands = commandList(update.availableCommands)
  } else {
    if (update.currentModeId.length > ACP_CONFIG_IDENTIFIER_MAX) return
    staged.currentModeId = update.currentModeId
  }
  creation.updates.set(notification.sessionId, staged)
}

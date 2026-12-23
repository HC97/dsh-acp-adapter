/** Exercise the generic transport on arbitrary test tools. ACP routes always
 * use the mandatory production policy in createDshToolBridge. */
import { openToolLease } from '../../src/host/tools/bridge.ts'
import { createToolDirectoryKey, type BridgeAccess } from '../../src/host/tools/bridge-catalog.ts'
import type { ReadStepToolAdmission } from '../../src/host/tools/step-tool-admissions.ts'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'

function fixtureAccess(readAdmission?: ReadStepToolAdmission): BridgeAccess {
  return { readAdmission, readRules: () => ({ key: 'transport-fixture', allows: () => true }) }
}

export function createFixtureToolBridge(
  ctx: Context,
  id: string,
  capabilities: Parameters<typeof openToolLease>[2],
  profile?: string,
  schemas?: readonly ToolSchema[],
  admission?: ReadStepToolAdmission,
  _policy?: undefined,
  project?: () => readonly string[],
) {
  return openToolLease(ctx, id, capabilities, profile, schemas, fixtureAccess(admission), project)
}

export function createFixtureToolBridgeKey(admission?: ReadStepToolAdmission) {
  const key = createToolDirectoryKey()
  return (
    ctx: Context,
    id: string,
    schemas?: readonly ToolSchema[],
    _policy?: undefined,
    project?: () => readonly string[],
  ) => key(ctx, id, schemas, fixtureAccess(admission), project)
}

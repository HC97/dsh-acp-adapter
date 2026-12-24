import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { prepareAgentLaunch } from '../../../src/host/composition/agent-launch.ts'
import { createNativeProfileProbe } from '../../../src/host/composition/profile-models.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

// The ordinary Windows job installs the official npm package. A local direct release binary can
// exercise the same ACP initialization without a Windows npm shim.
const command = process.env.DSH_TEST_OPENCODE_PACKAGE_COMMAND
it.runIf(command)(
  'uses the installed OpenCode for model discovery and ACP initialization',
  async () => {
    if (process.platform === 'win32') expect(basename(command!).toLowerCase()).toBe('opencode.cmd')
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh opencode cli ')))
    const project = join(root, 'project')
    const env = {
      HOME: join(root, 'home'),
      USERPROFILE: join(root, 'home'),
      APPDATA: join(root, 'roaming'),
      LOCALAPPDATA: join(root, 'local'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_STATE_HOME: join(root, 'state'),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    }
    const profile = {
      name: 'OpenCode',
      command: command!,
      args: ['acp'],
      env,
    }
    let runtime: AcpSessionRuntime | undefined
    try {
      await Promise.all(
        [...new Set([project, ...Object.values(env).filter((value) => value !== '1')])].map((p) =>
          mkdir(p, { recursive: true }),
        ),
      )
      const subprocess = { ...(await sharedTestSubprocess()).seam, localExecution: true as const }
      const host = { ok: true as const, seam: subprocess }
      const catalog = createNativeProfileProbe('package', host, profile)
      await catalog.listModels('acp-package')
      expect(catalog.probeSnapshot('acp-package')?.result).toMatchObject({
        kind: 'ok',
        agentInfo: { name: 'OpenCode', version: '2.4.5' },
      })
      const signal = AbortSignal.timeout(60_000)
      const expectedBinary =
        process.platform === 'win32'
          ? await realpath(join(dirname(command!), '..', '@opencode', 'cli', 'bin', 'opencode.exe'))
          : command!
      runtime = new AcpSessionRuntime({
        profileId: 'package',
        config: profile,
        cwd: project,
        subprocess,
        prepareLaunch: async () => {
          const launch = await prepareAgentLaunch(undefined, profile, undefined, {
            subprocess,
            signal,
          })
          expect(launch.spawnPlan.argv).toEqual([expectedBinary, 'acp'])
          expect(launch.spawnPlan.env).toEqual(launch.env)
          return launch
        },
      })
      await runtime.initialize(signal)
      expect(runtime.agentInfo).toMatchObject({ name: 'OpenCode', version: '2.4.5' })
    } finally {
      await runtime?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  100_000,
)

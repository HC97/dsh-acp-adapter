import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import type { SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

const nodeSubprocess: SubprocessSeam = {
  localExecution: true,
  async resolveExecutable(command) {
    return command
  },
  spawn(spec) {
    const child = spawn(spec.argv[0]!, spec.argv.slice(1), {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env } as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
    })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      done,
      terminate() {
        child.kill('SIGTERM')
      },
      async waitForExit() {
        await done.catch(() => undefined)
        return true
      },
    }
  },
}

const FAKE_AGENT_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        agentInfo: { name: 'fake-agent', version: '1.0.0' },
        agentCapabilities: {},
      },
    }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'sess-probe-1', modes: null, configOptions: [] },
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-probe-1',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'swarm', description: 'Run a swarm' },
              { name: 'review', description: 'Review diff', input: { hint: 'branch' } },
            ],
          },
        },
      }) + '\\n');
    }, 60);
  }
});
`

describe('AcpClientConnection.probe available_commands_update discovery', () => {
  it('captures asynchronous available_commands_update pushed shortly after session/new and settles immediately', async () => {
    const started = Date.now()
    const result = await AcpClientConnection.probe(
      {
        argv: [process.execPath, '-e', FAKE_AGENT_SCRIPT],
        cwd: process.cwd(),
        env: {},
        subprocess: nodeSubprocess,
      },
      {
        commandDiscoverySettleMs: 1_500,
        eofGraceMs: 20,
      },
    )
    const elapsed = Date.now() - started
    expect(result.availableCommands).toEqual([
      { name: 'swarm', description: 'Run a swarm' },
      { name: 'review', description: 'Review diff', input: { hint: 'branch' } },
    ])
    expect(elapsed).toBeLessThan(1_200)
  })
})

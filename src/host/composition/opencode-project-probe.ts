/** Check the executable's native project-permission semantics without opening the user's project or calling a model. */
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { stopSubprocess } from '../../runtime/process/cleanup.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import { openCodeIdentityModule } from '../../runtime/process/opencode-project-identity.ts'

/** The only permitted destination comes from the just-spawned CLI over its private stdout. */
function readServerEndpoint(stdout: Readable | undefined, signal: AbortSignal): Promise<string> {
  if (!stdout) return Promise.reject(new Error('Missing OpenCode server output'))
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let text = ''
    const cleanup = () => {
      stdout.off('data', onData)
      stdout.off('end', fail)
      stdout.off('error', fail)
      signal.removeEventListener('abort', fail)
    }
    const fail = () => {
      cleanup()
      reject(new Error('Invalid OpenCode server announcement'))
    }
    const onData = (chunk: Buffer) => {
      if (text.length + chunk.length > 1024) return fail()
      text += chunk.toString('utf8')
      if (!text.includes('\n')) return
      try {
        const { url } = JSON.parse(text.trim()) as { url: unknown }
        if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || !new URL(url).port)
          return fail()
        cleanup()
        stdout.resume()
        resolve(url)
      } catch {
        fail()
      }
    }
    stdout.on('data', onData)
    stdout.once('end', fail)
    stdout.once('error', fail)
    signal.addEventListener('abort', fail, { once: true })
  })
}

/** Direct loopback only. Do not follow redirects, use inherited proxies, log bodies or transport the prompt in argv. */
function localOpenCodeApi(origin: string, password: string, signal: AbortSignal) {
  const authorization = `Basic ${Buffer.from('opencode:' + password).toString('base64')}`
  return (path: string, body?: unknown, byteLimit = 16384): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const req = request(
        origin + path,
        {
          method: body === undefined ? 'GET' : 'POST',
          agent: false,
          signal,
          headers: { authorization, 'content-type': 'application/json', accept: 'application/json' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.destroy()
            reject(new Error('OpenCode local API rejected the request'))
            return
          }
          const parts: Buffer[] = []
          let size = 0
          res.on('error', reject)
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > byteLimit) res.destroy(new Error('OpenCode result limit exceeded'))
            else parts.push(chunk)
          })
          res.on('end', () => {
            try {
              const result: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
              if (!result || typeof result !== 'object' || Array.isArray(result))
                throw Error('Invalid OpenCode API result')
              resolve(result as Record<string, unknown>)
            } catch (error) {
              reject(error)
            }
          })
        },
      )
      req.once('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
}

// Only loaded in the disposable server. Synthetic actions do not correspond to executable tools.
const probePlugin = `
import { writeFile } from 'node:fs/promises'
import { openCodeProjectIdentity } from ${JSON.stringify(openCodeIdentityModule)}
export default {
  id: 'dsh.project-permission-probe',
  async setup(ctx) {
    const identity = openCodeProjectIdentity()
    if (!identity) return
    if (typeof ctx.tool.list !== 'function' || typeof ctx.mcp.list !== 'function' ||
        typeof ctx.mcp.transform !== 'function' || typeof ctx.agent.reload !== 'function') return
    await writeFile(ctx.options.receipt, identity, { mode: 0o600, flag: 'wx' }).catch(() => {})
    await ctx.permission.hook('evaluate', async event => {
      if (event.action === 'dsh_probe_guard' && event.effect === 'allow' &&
          event.source?.type === 'tool' && event.agent === 'build') event.effect = 'ask'
    })
    await ctx.agent.transform(editor => {
      if (editor.get('build')?.mode !== 'primary') return
      editor.update('build', agent => {
        // Remove the disposable agent's built-in fallback so a grant actually changes the result.
        agent.permissions = agent.permissions.filter(rule => rule.action !== '*')
        const actions = ['grant', 'ask', 'deny', 'session_ask', 'session_deny', 'policy_deny', 'guard']
        agent.permissions.unshift(...actions.map(name => ({ action: 'dsh_probe_' + name, resource: '*', effect: 'allow' })))
      })
    })
  },
}
`

// A provider may report the command's exit before its managed subprocess range is empty.
const pendingExit = new Set<string>()

async function canIsolate(project: string, temporary: string): Promise<boolean> {
  const child = relative(await realpath(project), temporary)
  if (child === '' || (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child))) return false
  // These system/MDM locations survive a HOME and XDG override. Leave enterprise
  // deployments to their native policy when a private profile cannot exclude them.
  const managed =
    process.platform === 'darwin'
      ? [
          '/Library/Application Support/opencode',
          ...['/Library/Managed Preferences', join('/Library/Managed Preferences', userInfo().username)].map((root) =>
            join(root, 'ai.opencode.managed.plist'),
          ),
        ]
      : process.platform === 'win32'
        ? [join(process.env.ProgramData || 'C:\\ProgramData', 'opencode'), 'C:\\ProgramData\\opencode']
        : ['/etc/opencode']
  for (const path of managed) {
    try {
      await lstat(path)
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return true
}

function probeRule(name: string, effect: 'ask' | 'deny') {
  return { action: 'dsh_probe_' + name, resource: '*', effect }
}

async function probeEnvironment(root: string, password: string): Promise<Record<string, string | undefined>> {
  // The subprocess seam normally merges the Host environment. Tombstone inherited Agent
  // credentials, wrapper/loader overrides and config paths. Retain only OS launch basics.
  const env: Record<string, string | undefined> = {}
  for (const name of Object.keys(process.env))
    if (!/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LANG|LC_\w+)$/i.test(name)) env[name] = undefined
  const locations = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: join(root, 'roaming'),
    LOCALAPPDATA: join(root, 'local'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_RUNTIME_DIR: join(root, 'run'),
    TMPDIR: join(root, 'tmp'),
    TMP: join(root, 'tmp'),
    TEMP: join(root, 'tmp'),
  }
  await Promise.all([...new Set(Object.values(locations))].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })))
  const plugin = join(root, 'probe-plugin')
  await mkdir(plugin, { mode: 0o700 })
  await writeFile(join(plugin, 'index.js'), probePlugin, { flag: 'wx', mode: 0o600 })
  return {
    ...env,
    ...locations,
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_FILEWATCHER: '1',
    OPENCODE_DISABLE_FFF: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      update: 'disable',
      plugins: [{ package: plugin, options: { receipt: join(root, 'receipt') } }],
      permissions: [probeRule('ask', 'ask'), probeRule('deny', 'deny')],
      policies: [{ action: 'tool.use', resource: 'dsh_probe_policy_deny:*', effect: 'deny' }],
    }),
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

async function measure(api: ReturnType<typeof localOpenCodeApi>, root: string, signal: AbortSignal): Promise<boolean> {
  // Startup can publish the built-in agent before the configured transforms have run.
  const scope = '?location%5Bdirectory%5D=' + encodeURIComponent(root)
  for (;;) {
    const registry = await api('/api/agent' + scope, undefined, 1024 * 1024)
    const agent = Array.isArray(registry.data) && registry.data.map(record).find((row) => row?.id === 'build')
    const rules = agent && agent.permissions
    if (
      record(registry.location)?.directory === root &&
      Array.isArray(rules) &&
      [
        ['grant', 'allow'],
        ['ask', 'ask'],
        ['deny', 'deny'],
      ].every(([key, effect]) =>
        rules.some((item) => record(item)?.action === 'dsh_probe_' + key && record(item)?.effect === effect),
      )
    )
      break
    await delay(40, undefined, { signal })
  }
  const session = await api('/api/session', {
    location: { directory: root },
    agent: 'build',
    permissions: [probeRule('session_ask', 'ask'), probeRule('session_deny', 'deny')],
  })
  const id = record(session.data)?.id
  if (typeof id !== 'string' || !/^ses_[\w-]+$/.test(id)) return false
  const decisions = {
    grant: 'allow',
    unmatched: 'ask',
    ask: 'ask',
    deny: 'deny',
    session_ask: 'ask',
    session_deny: 'deny',
    policy_deny: 'deny',
    guard: 'ask',
  }
  for (const [name, expected] of Object.entries(decisions)) {
    const response = await api('/api/session/' + id + '/permission', {
      action: 'dsh_probe_' + name,
      resources: ['test'],
      agent: 'build',
      source: { type: 'tool', messageID: 'dsh-probe', id: 'dsh-probe-' + name },
    })
    if (record(response.data)?.effect !== expected) return false
  }
  return true
}

/** Bind successful checks to the executable running the native module in both processes. */
export async function probeOpenCodeProjectPermissions(
  subprocess: SubprocessSeam,
  executable: string,
  lifetime: AbortSignal,
  project: string,
): Promise<{ binary: string; identity: string } | undefined> {
  if (lifetime.aborted || !subprocess.localExecution) return undefined
  // A cold standalone binary can take several seconds to initialize its private database and plugins.
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(12_000)])
  const temporary = await realpath(tmpdir())
  const binary = await realpath(executable)
  if (pendingExit.has(binary) || !(await canIsolate(project, temporary))) return undefined
  const root = await mkdtemp(join(temporary, 'dsh-opencode-check-'))
  let deferredCleanup = false
  try {
    const before = await stat(binary, { bigint: true })
    const password = randomBytes(32).toString('base64url')
    const env = await probeEnvironment(root, password)
    signal.throwIfAborted()
    const handle = subprocess.spawn({
      argv: [binary, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
      cwd: root,
      env,
      signal,
      graceMs: 300,
    })
    void handle.done.catch(() => {})
    handle.stderr?.on('error', () => {}).resume()
    try {
      const origin = await readServerEndpoint(handle.stdout, signal)
      const api = localOpenCodeApi(origin, password, signal)
      const info = await api('/api/info')
      if (!Array.isArray(info.urls) || !info.urls.includes(origin) || !(await measure(api, root, signal)))
        return undefined
      const after = await stat(binary, { bigint: true })
      if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) return undefined
      const identity = await readFile(join(root, 'receipt'), 'utf8')
      return /^[a-f0-9]{64}$/u.test(identity) ? { binary, identity } : undefined
    } finally {
      if (!(await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1500 }))) {
        deferredCleanup = true
        pendingExit.add(binary)
        void handle
          .waitForExit()
          .then(async (exited) => {
            if (!exited) return
            await rm(root, { recursive: true, force: true })
            pendingExit.delete(binary)
          })
          .catch(() => {})
        // The live business session can still start with native permissions.
        throw Error('Probe exit unconfirmed')
      }
    }
  } finally {
    if (!deferredCleanup) await rm(root, { recursive: true, force: true })
  }
}

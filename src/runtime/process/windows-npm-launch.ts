import { open, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SubprocessSeam } from './subprocess.ts'

const npmHeader = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n'
const nodeBins = new Map<string, readonly [string, string]>([
  ['codex-acp', ['@agentclientprotocol/codex-acp', 'dist/index.js']],
])

function npmPaths(shim: string, name: string, bin: string) {
  const directory = dirname(shim)
  const localBin =
    basename(directory).toLowerCase() === '.bin' && basename(dirname(directory)).toLowerCase() === 'node_modules'
  const modules = localBin ? '..' : 'node_modules'
  return {
    root: resolve(directory, modules, name),
    target: [modules, name, bin].join('/').replaceAll('/', '\\'),
  }
}

async function readStart(path: string, length: number): Promise<string> {
  const handle = await open(path, 'r')
  try {
    if (!(await handle.stat()).isFile()) return ''
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function matchesShim(shim: string, body: string): Promise<boolean> {
  // All allowed npm wrappers fit well below this bound, including their CRLFs.
  const text = (await readStart(shim, 1025)).replaceAll('\r\n', '\n')
  return text === npmHeader + body
}

function nodeShimBody(target: string): string {
  return [
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\' + target + '" %*',
    '',
  ].join('\n')
}

/** Expand a verified npm shim to its equivalent argv prefix, without parsing batch commands. */
export async function windowsAgentCommand(
  command: string,
  env: Record<string, string>,
  seam?: SubprocessSeam,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<[string, ...string[]]> {
  const original: [string] = [command]
  if (platform !== 'win32' || !seam?.localExecution) return original
  const file = basename(command).toLowerCase()
  const name = file.replace(/\.cmd$/, '')
  const bin = nodeBins.get(name)
  if (!bin || (command !== basename(command) && !isAbsolute(command))) return original

  const lookup = async (name: string) => {
    try {
      return await seam.resolveExecutable(name, env, signal)
    } catch {
      signal?.throwIfAborted()
      return undefined
    }
  }
  const shim = await lookup(command)
  if (!shim || !isAbsolute(shim) || basename(shim).toLowerCase() !== name + '.cmd') return original
  // CreateProcess can already run a native PATH executable, even if a .cmd is
  // earlier on PATH. Preserve a working native launch unless the user chose .cmd.
  if (file === name && (await lookup(name + '.exe'))) return original

  const [packageName, entry] = bin
  const { root, target } = npmPaths(shim, packageName, entry)
  if (!(await matchesShim(shim, nodeShimBody(target)))) return original
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), { encoding: 'utf8', signal }))
  if (pkg?.name !== packageName || (pkg.bin?.[name] !== entry && pkg.bin?.[name] !== './' + entry)) return original
  const script = await realpath(join(root, entry))
  if (
    relative(await realpath(root), script)
      .split(sep)
      .join('/') !== entry
  )
    return original
  if (!/^#!\/usr\/bin\/env node\r?\n/.test(await readStart(script, 32))) return original

  const besideShim = join(dirname(shim), 'node.exe')
  const localNode = await stat(besideShim).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  const node = localNode ? besideShim : await seam.resolveExecutable('node', env, signal)
  if (localNode?.isFile() === false || !isAbsolute(node) || basename(node).toLowerCase() !== 'node.exe')
    throw new Error('The installed Agent npm launcher requires node.exe')
  signal?.throwIfAborted()
  return [node, script]
}

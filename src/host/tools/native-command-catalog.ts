import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { effectiveRuntimeOf, type AcpStubAgentConfig } from '../../contract/agent-config.ts'
import type {
  AcpNativeCommandDirectory,
  AcpNativeCommandEntry,
  AcpNativeCommandKind,
  AcpNativeCommandOrigin,
} from '../../contract/remote.ts'

/** Documented built-in Antigravity CLI slash commands (never skills even if unprefixed). */
export const AGY_BUILTIN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'agents',
  'boost',
  'browser',
  'bug',
  'clear',
  'compact',
  'credits',
  'doctor',
  'exit',
  'feedback',
  'goal',
  'grill-me',
  'help',
  'hooks',
  'ide',
  'init',
  'learn',
  'login',
  'logout',
  'mcp',
  'memory',
  'model',
  'permissions',
  'plan',
  'quit',
  'resume',
  'rewind',
  'schedule',
  'settings',
  'skills',
  'stats',
  'status',
  'swarm',
  'teamwork',
  'usage',
  'vim',
])

/** Known CLI-mounted Antigravity built-in skills as a deterministic fallback when builtin skill files are absent. */
const KNOWN_AGY_CLI_SKILLS: ReadonlySet<string> = new Set(['agy-customizations', 'antigravity-guide', 'run-workflow'])

/**
 * ChatGPT Cloud / Work remote plugin namespaces synced into `~/.codex/plugins/cache/openai-curated-remote`
 * that either require ChatGPT web/Work UI surfaces (Spaces/Pages, Work Pets, Sites) or flood the coding
 * slash menu with 20+ generic business document templates.
 */
export const DEFAULT_CODEX_CURATED_REMOTE_PLUGINS: ReadonlySet<string> = new Set([
  'gmail',
  'openai-templates',
  'pages',
  'plugin-management',
  'sites',
  'video-tool',
  'visualize',
  'work-pets',
])

/** Specific sub-skills inside primary runtime plugins that depend on ChatGPT desktop/Excel add-in UI. */
export const CODEX_CLOUD_UI_ONLY_SKILLS: ReadonlySet<string> = new Set([
  'spreadsheets:excel-live-control',
  'visualize:visualize',
])

const FRONTMATTER_READ_BYTES = 8_192
const MAX_SKILL_DESCRIPTION_CHARS = 256
const FILESYSTEM_CACHE_TTL_MS = 3_000
const FILESYSTEM_CACHE_MAX_ENTRIES = 64

interface DiscoveredFilesystemSkill {
  readonly name: string
  readonly description: string
  readonly origin: AcpNativeCommandOrigin
}

interface FilesystemSkillSnapshot {
  readonly expiresAt: number
  readonly workspaceSkills: ReadonlyMap<string, DiscoveredFilesystemSkill>
  readonly userAgentsSkills: ReadonlyMap<string, DiscoveredFilesystemSkill>
  readonly userAgentSpecificSkills: ReadonlyMap<string, DiscoveredFilesystemSkill>
  readonly agentBuiltinSkills: ReadonlySet<string>
  readonly codexCuratedRemotePlugins: ReadonlySet<string>
}

const filesystemSkillCache = new Map<string, FilesystemSkillSnapshot>()

export function clearNativeCommandCatalogCache(): void {
  filesystemSkillCache.clear()
}

function safeCanonicalPath(target: string | undefined): string | undefined {
  if (typeof target !== 'string' || target.trim().length === 0) return undefined
  try {
    return fs.realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

function readSubdirectoryNames(dirPath: string): string[] {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    const out: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        out.push(entry.name)
        continue
      }
      if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(path.join(dirPath, entry.name)).isDirectory()) out.push(entry.name)
        } catch {
          /* ignore broken symlink */
        }
      }
    }
    out.sort((a, b) => a.localeCompare(b))
    return out
  } catch {
    return []
  }
}

function readBoundedPrefix(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function normalizeDescription(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const compact = raw.replace(/\s+/gu, ' ').trim()
  if (compact.length === 0) return fallback
  return compact.length > MAX_SKILL_DESCRIPTION_CHARS ? compact.slice(0, MAX_SKILL_DESCRIPTION_CHARS) : compact
}

// Match rc.4 skill-filesystem boolean spellings without coercing objects.
function enabledInvocation(value: unknown) {
  return value === true || value === 1 || (typeof value === 'string' && /^(1|true|yes|on)$/i.test(value))
}

function parseSkillDirectoryEntry(
  skillDirPath: string,
  fallbackName: string,
  origin: AcpNativeCommandOrigin,
): { readonly skill: DiscoveredFilesystemSkill; readonly aliases: readonly string[] } | undefined {
  const skillFile = path.join(skillDirPath, 'SKILL.md')
  const head = readBoundedPrefix(skillFile, FRONTMATTER_READ_BYTES)?.replace(/^\uFEFF/, '')
  if (head === undefined) return undefined

  let resolvedName = fallbackName
  let description = fallbackName
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(head)
  // A truncated header may hide an invocation restriction. Only a file
  // without frontmatter can safely use the folder-name fallback.
  if (!match && /^---(?:\r?\n|$)/u.test(head)) return undefined
  if (match?.[1] !== undefined) {
    try {
      const parsed = parseYaml(match[1]) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        if (
          ['user-invocable', 'userInvocable'].some(
            (key) => Object.hasOwn(record, key) && !enabledInvocation(record[key]),
          )
        ) {
          return undefined
        }
        if (typeof record.name === 'string' && record.name.trim().length > 0) {
          resolvedName = record.name.trim()
        }
        description = normalizeDescription(record.description, resolvedName)
      } else return undefined
    } catch {
      return undefined
    }
  }

  const aliases = resolvedName === fallbackName ? [resolvedName] : [resolvedName, fallbackName]
  return {
    skill: {
      name: resolvedName,
      description,
      origin,
    },
    aliases,
  }
}

function scanSkillsFolder(
  skillsRoot: string,
  origin: AcpNativeCommandOrigin,
  into: Map<string, DiscoveredFilesystemSkill>,
  aliasesOut?: Set<string>,
): void {
  for (const folderName of readSubdirectoryNames(skillsRoot)) {
    const parsed = parseSkillDirectoryEntry(path.join(skillsRoot, folderName), folderName, origin)
    if (parsed === undefined) continue
    if (!into.has(parsed.skill.name)) {
      into.set(parsed.skill.name, parsed.skill)
    }
    if (aliasesOut !== undefined) {
      for (const alias of parsed.aliases) aliasesOut.add(alias)
    }
  }
}

function resolveWorkspaceAncestors(cwd: string): readonly string[] {
  const start = safeCanonicalPath(cwd)
  if (start === undefined) return []

  const visited: string[] = []
  let current = start
  let foundGitAt = -1
  while (true) {
    visited.push(current)
    try {
      if (fs.existsSync(path.join(current, '.git'))) {
        foundGitAt = visited.length - 1
        break
      }
    } catch {
      /* continue */
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  // Without a `.git` boundary, restrict discovery to `start` so we never climb into `/Users` or `/`.
  return foundGitAt >= 0 ? visited.slice(0, foundGitAt + 1) : [start]
}

function readCodexCuratedRemotePlugins(codexHome: string): ReadonlySet<string> {
  const out = new Set<string>(DEFAULT_CODEX_CURATED_REMOTE_PLUGINS)
  const cacheRoot = path.join(codexHome, 'plugins', 'cache')
  const curatedNames = readSubdirectoryNames(path.join(cacheRoot, 'openai-curated-remote'))
  if (curatedNames.length === 0) return out

  const localRuntimePlugins = new Set<string>([
    ...readSubdirectoryNames(path.join(cacheRoot, 'openai-bundled')),
    ...readSubdirectoryNames(path.join(cacheRoot, 'openai-primary-runtime')),
  ])
  localRuntimePlugins.delete('visualize')

  for (const pluginName of curatedNames) {
    if (!localRuntimePlugins.has(pluginName)) out.add(pluginName)
  }
  return out
}

function loadFilesystemSkillSnapshot(options: {
  readonly runtime: ReturnType<typeof effectiveRuntimeOf>
  readonly cwd: string | undefined
  readonly homedir: string
  readonly env: NodeJS.ProcessEnv | undefined
  readonly bypassCache: boolean
}): FilesystemSkillSnapshot {
  const canonicalCwd = safeCanonicalPath(options.cwd)
  const codexHome = options.env?.CODEX_HOME?.trim() || path.join(options.homedir, '.codex')
  const cacheKey = `${options.runtime}\0${canonicalCwd ?? ''}\0${options.homedir}\0${codexHome}`
  const now = Date.now()

  if (!options.bypassCache) {
    const hit = filesystemSkillCache.get(cacheKey)
    if (hit !== undefined && hit.expiresAt > now) return hit
  }

  const workspaceSkills = new Map<string, DiscoveredFilesystemSkill>()
  if (canonicalCwd !== undefined && (options.runtime === 'antigravity' || options.runtime === 'codex')) {
    const workspaceRootDirs =
      options.runtime === 'antigravity' ? ['.agents', '.agent', '_agents', '_agent'] : ['.agents']
    for (const ancestor of resolveWorkspaceAncestors(canonicalCwd)) {
      for (const marker of workspaceRootDirs) {
        scanSkillsFolder(path.join(ancestor, marker, 'skills'), 'workspace', workspaceSkills)
      }
    }
  }

  const userAgentsSkills = new Map<string, DiscoveredFilesystemSkill>()
  if (options.runtime === 'antigravity' || options.runtime === 'codex') {
    scanSkillsFolder(path.join(options.homedir, '.agents', 'skills'), 'user', userAgentsSkills)
  }

  const userAgentSpecificSkills = new Map<string, DiscoveredFilesystemSkill>()
  const agentBuiltinSkills = new Set<string>()
  let codexCuratedRemotePlugins: ReadonlySet<string> = DEFAULT_CODEX_CURATED_REMOTE_PLUGINS

  if (options.runtime === 'codex') {
    scanSkillsFolder(path.join(codexHome, 'skills'), 'user', userAgentSpecificSkills)
    codexCuratedRemotePlugins = readCodexCuratedRemotePlugins(codexHome)
  } else if (options.runtime === 'antigravity') {
    for (const known of KNOWN_AGY_CLI_SKILLS) agentBuiltinSkills.add(known)
    const geminiRoot = path.join(options.homedir, '.gemini')
    const geminiConfig = path.join(geminiRoot, 'config')
    scanSkillsFolder(path.join(geminiConfig, 'skills'), 'user', userAgentSpecificSkills)
    for (const pluginName of readSubdirectoryNames(path.join(geminiConfig, 'plugins'))) {
      scanSkillsFolder(path.join(geminiConfig, 'plugins', pluginName, 'skills'), 'user', userAgentSpecificSkills)
    }
    scanSkillsFolder(path.join(geminiRoot, 'antigravity', 'skills'), 'user', userAgentSpecificSkills)

    const builtinDummy = new Map<string, DiscoveredFilesystemSkill>()
    scanSkillsFolder(
      path.join(geminiRoot, 'antigravity', 'builtin', 'skills'),
      'agent',
      builtinDummy,
      agentBuiltinSkills,
    )
  }

  const snapshot: FilesystemSkillSnapshot = {
    expiresAt: now + FILESYSTEM_CACHE_TTL_MS,
    workspaceSkills,
    userAgentsSkills,
    userAgentSpecificSkills,
    agentBuiltinSkills,
    codexCuratedRemotePlugins,
  }

  if (!options.bypassCache) {
    if (filesystemSkillCache.size >= FILESYSTEM_CACHE_MAX_ENTRIES) {
      const oldestKey = filesystemSkillCache.keys().next().value
      if (oldestKey !== undefined) filesystemSkillCache.delete(oldestKey)
    }
    filesystemSkillCache.set(cacheKey, snapshot)
  }
  return snapshot
}

function shouldHideCodexSkill(bareSkillName: string, curatedRemotePlugins: ReadonlySet<string>): boolean {
  if (CODEX_CLOUD_UI_ONLY_SKILLS.has(bareSkillName)) return true
  const colonIdx = bareSkillName.indexOf(':')
  if (colonIdx <= 0) return false
  const pluginNamespace = bareSkillName.slice(0, colonIdx)
  return curatedRemotePlugins.has(pluginNamespace)
}

function originRank(origin: AcpNativeCommandOrigin | undefined): number {
  switch (origin) {
    case 'workspace':
      return 0
    case 'user':
      return 1
    default:
      return 2
  }
}

export interface NormalizeAcpNativeCommandsOptions {
  readonly profileId: string
  readonly profile: AcpStubAgentConfig | undefined
  readonly directory: AcpNativeCommandDirectory | undefined
  readonly cwd?: string | undefined
  /**
   * When true (for the selected workspace, both before and after the first turn),
   * merges workspace `.agents/skills` and user `~/.agents/skills` discovered on the local host.
   */
  readonly enrichFromFilesystem?: boolean | undefined
  readonly homedir?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly bypassFilesystemCache?: boolean | undefined
}

/**
 * Normalize an external Agent's advertised `availableCommands` directory:
 * - Explicitly tags each entry with `kind: 'command' | 'skill'` and `origin: 'workspace' | 'user' | 'agent'`
 *   (handling unprefixed Antigravity skills as well as `$`-prefixed Codex skills);
 * - Filters out ChatGPT Cloud / Work curated-remote plugin clutter (`openai-templates:*`, `pages:*`, `work-pets:*`,
 *   `sites:*`, `spreadsheets:excel-live-control`, etc.) on Codex routes;
 * - Enriches `/tmp`-probed blank conversations with workspace `.agents/skills` for `cwd` without spawning an extra process;
 * - Orders commands first, then skills grouped by `workspace` → `user` → `agent`.
 */
export function normalizeAcpNativeCommandDirectory(
  options: NormalizeAcpNativeCommandsOptions,
): AcpNativeCommandDirectory | undefined {
  const { directory } = options

  const runtime = effectiveRuntimeOf(options.profileId, options.profile)
  if (!directory && (!options.enrichFromFilesystem || (runtime !== 'codex' && runtime !== 'antigravity')))
    return undefined
  const fsSnapshot = loadFilesystemSkillSnapshot({
    runtime,
    cwd: options.cwd,
    homedir: options.homedir ?? (options.profile?.env?.HOME?.trim() || os.homedir()),
    env: options.env ?? { ...process.env, ...options.profile?.env },
    bypassCache: options.bypassFilesystemCache === true,
  })

  const commandEntries: AcpNativeCommandEntry[] = []
  const skillEntries: AcpNativeCommandEntry[] = []
  const seenLower = new Set<string>()

  const resolveOrigin = (bareName: string, fallback: AcpNativeCommandOrigin | undefined): AcpNativeCommandOrigin => {
    if (fsSnapshot.workspaceSkills.has(bareName)) return 'workspace'
    if (fsSnapshot.userAgentsSkills.has(bareName) || fsSnapshot.userAgentSpecificSkills.has(bareName)) return 'user'
    return fallback ?? 'agent'
  }

  for (const raw of directory?.commands ?? []) {
    const name = raw.name.trim()
    if (name.length === 0) continue

    let kind: AcpNativeCommandKind
    let origin: AcpNativeCommandOrigin | undefined

    if (runtime === 'codex') {
      const isSkill = name.startsWith('$') || raw.kind === 'skill'
      if (isSkill) {
        const bare = name.startsWith('$') ? name.slice(1) : name
        if (bare.length === 0 || shouldHideCodexSkill(bare, fsSnapshot.codexCuratedRemotePlugins)) {
          continue
        }
        kind = 'skill'
        origin = resolveOrigin(bare, raw.origin)
      } else {
        kind = 'command'
      }
    } else if (runtime === 'antigravity') {
      const lower = name.toLowerCase()
      const bare = name.startsWith('$') ? name.slice(1) : name
      if (!name.startsWith('$') && (AGY_BUILTIN_SLASH_COMMANDS.has(lower) || raw.kind === 'command')) {
        kind = 'command'
      } else {
        // Antigravity does not define a separate user slash-command customization type (legacy workflows
        // migrated to skills), so every non-built-in entry advertised by `agy acp` is a skill.
        kind = 'skill'
        origin = resolveOrigin(bare, raw.origin)
      }
    } else {
      if (raw.kind === 'skill' || name.startsWith('$')) {
        const bare = name.startsWith('$') ? name.slice(1) : name
        kind = 'skill'
        origin = resolveOrigin(bare, raw.origin)
      } else {
        kind = 'command'
      }
    }

    const lowerKey = name.toLowerCase()
    if (seenLower.has(lowerKey)) continue
    seenLower.add(lowerKey)

    const entry: AcpNativeCommandEntry = {
      name,
      description: raw.description,
      ...(raw.inputHint === undefined ? {} : { inputHint: raw.inputHint }),
      kind,
      ...(kind === 'skill' && origin !== undefined ? { origin } : {}),
    }

    if (kind === 'skill') skillEntries.push(entry)
    else commandEntries.push(entry)
  }

  if (options.enrichFromFilesystem === true && (runtime === 'antigravity' || runtime === 'codex')) {
    const injectPool = [...fsSnapshot.workspaceSkills.values(), ...fsSnapshot.userAgentsSkills.values()]
    for (const discovered of injectPool) {
      const wireName = runtime === 'codex' ? `$${discovered.name}` : discovered.name
      const lowerKey = wireName.toLowerCase()
      if (seenLower.has(lowerKey)) continue
      seenLower.add(lowerKey)
      skillEntries.push({
        name: wireName,
        description: discovered.description,
        kind: 'skill',
        origin: discovered.origin,
      })
    }
  }

  const orderedSkills = skillEntries
    .map((entry, index) => ({ entry, index, rank: originRank(entry.origin) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((item) => item.entry)

  if (!directory && !orderedSkills.length) return undefined
  return {
    connectionId: directory?.connectionId ?? 'local:' + options.profileId,
    commands: [...commandEntries, ...orderedSkills],
  }
}

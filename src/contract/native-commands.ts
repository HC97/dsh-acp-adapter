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

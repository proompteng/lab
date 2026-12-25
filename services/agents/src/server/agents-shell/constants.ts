import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'

export const AGENTS_SHELL_VERSION = '0.5.0'
export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource'
export const DEFAULT_REPO_BASE_BRANCH = 'main'
export const DEFAULT_TIMEOUT_SECONDS = 60
export const MAX_TIMEOUT_SECONDS = 1800
export const DEFAULT_OUTPUT_BYTES = 20_000
export const MAX_OUTPUT_BYTES = 1_048_576
export const OUTPUT_RETENTION_BYTES = 4 * 1024 * 1024
export const OUTPUT_RETENTION_TOTAL_BYTES = 64 * 1024 * 1024
export const MAX_CONCURRENT_JOBS = OUTPUT_RETENTION_TOTAL_BYTES / (2 * OUTPUT_RETENTION_BYTES)
export const MAX_RETAINED_OUTPUT_JOBS = 64
export const MAX_RETAINED_RECEIPTS = 10_000
export const RECEIPT_TTL_MS = 60 * 60 * 1000
export const STATUS_REPLY_BYTES = 8 * 1024
export const REPLY_META_RESERVE_BYTES = 1536

export const DEFAULT_WORKSPACE_SEARCH_EXCLUDES = [
  '.git',
  'node_modules',
  '.next',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'coverage',
  'target',
  'vendor',
  '.venv',
  'venv',
  'schemas/custom',
]

export const SCOPES = {
  read: 'agents-shell.read',
  write: 'agents-shell.write',
  admin: 'agents-shell.admin',
  offlineAccess: 'offline_access',
} as const

export const READ_SCOPES = [SCOPES.read, SCOPES.write, SCOPES.admin]
export const CONNECTOR_LINK_SCOPES = [SCOPES.offlineAccess]
// ChatGPT connector sessions are private and identity-allowlisted. Keep tool authorization on the stable
// linked scope so long-running workflows do not re-enter OAuth when they move from read tools to write tools.
export const WRITE_SCOPES = READ_SCOPES

export const readOnlyAnnotations: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
}

export const openReadOnlyAnnotations: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
}

export const writeAnnotations: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
}

export const shellAnnotations: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
}

export const destructiveAnnotations: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
}

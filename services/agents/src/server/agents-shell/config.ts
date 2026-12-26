import { deploymentBindings, type DeploymentBindings } from '../mcp-deployment-identity'
import {
  AGENTS_SHELL_VERSION,
  DEFAULT_REPO_BASE_BRANCH,
  DEFAULT_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_OUTPUT_BYTES,
  MAX_CONCURRENT_JOBS,
  MAX_TIMEOUT_SECONDS,
  SCOPES,
} from './constants'

import { validatePaperlessConfig } from './paperless'
import { parseWorkspace, type Workspace } from './workspace'

export const integrationNames = [
  'memory',
  'kubernetes',
  'infrastructure',
  'bmc',
  'paperless',
  'agent-runs',
  'diagnostics',
  'ontology',
] as const
export type Integration = (typeof integrationNames)[number]

const parseIntegrations = (value?: string) => {
  const enabled = new Set<Integration>()
  for (const name of parseList(value)) {
    const group = integrationNames.find((key) => key === name)
    if (!group) throw new Error('Unknown AGENTS_SHELL_INTEGRATIONS entry: ' + name)
    enabled.add(group)
  }
  return enabled
}

const requiredUrl = (env: NodeJS.ProcessEnv, key: string) => {
  const value = env[key]?.trim()
  const url = value && URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error(key + ' must be an HTTP(S) URL')
  return value
}

const deploymentScopes = (bindings: DeploymentBindings, raw?: string) => {
  const roles: unknown = JSON.parse(raw ?? '{}')
  if (!roles || typeof roles !== 'object' || Array.isArray(roles))
    throw new Error('AGENTS_SHELL_DEPLOYMENT_ROLES must be a subject to role object')
  const grants = new Map<string, readonly string[]>()
  for (const [subject, role] of Object.entries<unknown>(roles as Record<string, unknown>)) {
    if (!bindings.has(subject)) throw new Error('Role supplied for an unbound workload: ' + subject)
    if (role !== 'read' && role !== 'write' && role !== 'admin') throw new Error('Invalid role for ' + subject)
    grants.set(subject, [SCOPES[role]])
  }
  for (const subject of bindings.keys()) {
    if (!grants.has(subject)) throw new Error('Missing AGENTS_SHELL_DEPLOYMENT_ROLES entry for ' + subject)
  }
  return grants
}

export type AgentsShellConfig = {
  workspace: Workspace
  gitUserName?: string
  integrations: ReadonlySet<Integration>
  paperless?: ReturnType<typeof validatePaperlessConfig>
  name: string
  version: string
  resource: string
  issuer: string
  jwksUrl: string
  supportedScopes: string[]
  allowedEmails: Set<string>
  allowedUsernames: Set<string>
  allowedSubjects: Set<string>
  deployments: DeploymentBindings
  deploymentScopes: ReadonlyMap<string, readonly string[]>
  workspaceRoot: string
  defaultTimeoutSeconds: number
  maxTimeoutSeconds: number
  defaultOutputBytes: number
  maxOutputBytes: number
  maxConcurrentJobs: number
  auditLogPath: string | null
  allowedK8sNamespaces: Set<string>
  k8sApplyEnabled: boolean
  repoBaseBranch: string
  port: number
  host: string
}

const parseList = (value: string | undefined) =>
  new Set(
    (value ?? '')
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  )

const parseListenPort = (env: NodeJS.ProcessEnv) => {
  const raw = env.PORT ?? env.AGENTS_SHELL_LISTEN_PORT ?? '8080'
  if (!/^\d+$/.test(raw)) {
    throw new Error(`listen port must be a numeric TCP port, got ${raw}`)
  }
  const port = Number(raw)
  if (port < 1 || port > 65535) {
    throw new Error(`listen port must be between 1 and 65535, got ${raw}`)
  }
  return port
}

const parseBoundedInteger = (env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) => {
  const value = Number(env[key] ?? fallback)
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${key} must be an integer between ${min} and ${max}`)
  return value
}

export const defaultAgentsShellConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): AgentsShellConfig => {
  const issuer = requiredUrl(env, 'AGENTS_SHELL_OAUTH_ISSUER')
  const resource = requiredUrl(env, 'AGENTS_SHELL_RESOURCE')
  const workspaceRoot = env.AGENTS_SHELL_WORKSPACE_ROOT ?? '/workspace'
  const integrations = parseIntegrations(env.AGENTS_SHELL_INTEGRATIONS)
  const deployments = deploymentBindings(env.MCP_DEPLOYMENT_BINDINGS)
  const maxOutputBytes = parseBoundedInteger(
    env,
    'AGENTS_SHELL_MAX_OUTPUT_BYTES',
    MAX_OUTPUT_BYTES,
    4096,
    MAX_OUTPUT_BYTES,
  )
  const maxTimeoutSeconds = parseBoundedInteger(
    env,
    'AGENTS_SHELL_MAX_TIMEOUT_SECONDS',
    MAX_TIMEOUT_SECONDS,
    1,
    MAX_TIMEOUT_SECONDS,
  )

  return {
    name: 'agents-shell',
    version: AGENTS_SHELL_VERSION,
    resource,
    issuer,
    jwksUrl: env.AGENTS_SHELL_JWKS_URL ?? `${issuer.replace(/\/$/, '')}/protocol/openid-connect/certs`,
    supportedScopes: ['openid', 'email', 'profile', SCOPES.offlineAccess, SCOPES.read, SCOPES.write, SCOPES.admin],
    allowedEmails: parseList(env.AGENTS_SHELL_ALLOWED_EMAILS),
    allowedUsernames: parseList(env.AGENTS_SHELL_ALLOWED_USERNAMES),
    allowedSubjects: parseList(env.AGENTS_SHELL_ALLOWED_SUBJECTS),
    deployments,
    deploymentScopes: deploymentScopes(deployments, env.AGENTS_SHELL_DEPLOYMENT_ROLES),
    workspaceRoot,
    workspace: parseWorkspace(env, workspaceRoot),
    gitUserName: env.AGENTS_SHELL_GIT_USER_NAME?.trim(),
    integrations,
    paperless: integrations.has('paperless') ? validatePaperlessConfig(env) : undefined,
    defaultTimeoutSeconds: parseBoundedInteger(
      env,
      'AGENTS_SHELL_DEFAULT_TIMEOUT_SECONDS',
      Math.min(DEFAULT_TIMEOUT_SECONDS, maxTimeoutSeconds),
      1,
      maxTimeoutSeconds,
    ),
    maxTimeoutSeconds,
    defaultOutputBytes: parseBoundedInteger(
      env,
      'AGENTS_SHELL_DEFAULT_OUTPUT_BYTES',
      Math.min(DEFAULT_OUTPUT_BYTES, maxOutputBytes),
      4096,
      maxOutputBytes,
    ),
    maxOutputBytes,
    maxConcurrentJobs: parseBoundedInteger(env, 'AGENTS_SHELL_MAX_CONCURRENT_JOBS', 4, 1, MAX_CONCURRENT_JOBS),
    auditLogPath: env.AGENTS_SHELL_AUDIT_LOG_PATH || null,
    allowedK8sNamespaces: parseList(env.AGENTS_SHELL_ALLOWED_K8S_NAMESPACES ?? 'agents'),
    k8sApplyEnabled: env.AGENTS_SHELL_ENABLE_K8S_APPLY === 'true',
    repoBaseBranch: env.AGENTS_SHELL_REPO_BASE_BRANCH ?? DEFAULT_REPO_BASE_BRANCH,
    port: parseListenPort(env),
    host: env.HOST ?? env.AGENTS_SHELL_HOST ?? '0.0.0.0',
  }
}

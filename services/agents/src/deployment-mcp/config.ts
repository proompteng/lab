import { z } from 'zod'

export const DEPLOYMENT_MCP_AUDIENCE = 'agents.proompteng.ai/deployment-mcp'
export const DEPLOYMENT_MCP_MOUNT_PATH = '/var/run/secrets/agents-deployment-mcp'
export const DEPLOYMENT_MCP_TOKEN_PATH = `${DEPLOYMENT_MCP_MOUNT_PATH}/token`
export const DEPLOYMENT_MCP_GATEWAY = 'agents-deployment-mcp-gateway'
export const DEPLOYMENT_MCP_SERVER = 'deployment'
export const DEPLOYMENT_MCP_BRIDGE = '/usr/local/bin/deployment-mcp-bridge'
export const DEPLOYMENT_SCOPE_ANNOTATION = 'agents.proompteng.ai/deployment-scope'
export const DEPLOYMENT_RECEIPT_LABEL = 'agents.proompteng.ai/deployment-receipt'

export const DEPLOYMENT_MAX_REQUEST_BYTES = 64 * 1024
export const DEPLOYMENT_TOOL_TIMEOUT_MS = 120_000
export const DEPLOYMENT_DEFAULT_MAX_EVIDENCE_AGE_SECONDS = 120
export const DEPLOYMENT_IN_FLIGHT_GRACE_MS = 60_000

const kubernetesName = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)

const kubernetesResourceName = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/)

const repositorySchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)

const positiveInteger = (fallback: number, min: number, max: number) =>
  z.string().trim().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max)).prefault(String(fallback))

const booleanString = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .prefault(fallback ? 'true' : 'false')

const safeUrlAt = (allowedPaths: readonly string[], allowExternalHttps = false) =>
  z
    .url()
    .transform((value) => new URL(value))
    .refine((url) => {
      if (url.username || url.password || url.search || url.hash) return false
      if (!allowedPaths.includes(url.pathname)) return false
      if (url.protocol === 'https:') {
        if (allowExternalHttps) return true
        return (
          url.hostname === 'localhost' ||
          url.hostname === '127.0.0.1' ||
          url.hostname.endsWith('.svc') ||
          url.hostname.endsWith('.svc.cluster.local')
        )
      }
      return (
        url.protocol === 'http:' &&
        (url.hostname === 'localhost' ||
          url.hostname === '127.0.0.1' ||
          url.hostname.endsWith('.svc') ||
          url.hostname.endsWith('.svc.cluster.local'))
      )
    }, 'Expected a credential-free HTTPS, Kubernetes Service, or localhost URL')

export const deploymentMcpUrl = (raw: string): URL => safeUrlAt(['/mcp']).parse(raw)

export const DeploymentKargoStagePolicySchema = z.strictObject({
  namespace: kubernetesName,
  name: kubernetesResourceName,
  expectedBranch: z
    .string()
    .trim()
    .regex(/^kargo\/[a-z0-9][a-z0-9._-]{0,127}$/),
})

export const DeploymentApplicationPolicySchema = z.strictObject({
  name: kubernetesResourceName,
  argoNamespace: kubernetesName.default('argocd'),
  targetNamespace: kubernetesName,
  repository: repositorySchema.default('proompteng/lab'),
  sourcePath: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((value) => !value.startsWith('/') && !value.split('/').includes('..'), 'Relative repository path required'),
  expectedTargetRevision: z.string().trim().min(1).max(128),
  kargoStage: DeploymentKargoStagePolicySchema.optional(),
  allowManualSync: z.boolean().default(false),
  allowKargoRetry: z.boolean().default(false),
  approvedChecks: z.array(z.string().trim().min(1).max(100)).max(32).default([]),
  requiredChecks: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
})

export type DeploymentApplicationPolicy = z.output<typeof DeploymentApplicationPolicySchema>

export const DeploymentGatewayPolicySchema = z.strictObject({
  environment: z.string().trim().min(1).max(64).default('production'),
  repository: repositorySchema.default('proompteng/lab'),
  enableMutations: z.boolean().default(false),
  requireOfzForProtectedProviders: z.boolean().default(true),
  maxEvidenceAgeSeconds: z.int().min(10).max(600).default(DEPLOYMENT_DEFAULT_MAX_EVIDENCE_AGE_SECONDS),
  maxKargoRetriesPerFreight: z.int().min(1).max(3).default(2),
  applications: z.array(DeploymentApplicationPolicySchema).max(64).default([]),
})

export type DeploymentGatewayPolicy = z.output<typeof DeploymentGatewayPolicySchema>

export const parseDeploymentGatewayPolicy = (raw: string | undefined): DeploymentGatewayPolicy => {
  if (!raw?.trim()) return DeploymentGatewayPolicySchema.parse({})
  const parsed = JSON.parse(raw) as unknown
  return DeploymentGatewayPolicySchema.parse(parsed)
}

const absolutePathSchema = z
  .string()
  .trim()
  .refine(
    (path) => path.startsWith('/') && path !== '/' && !path.split('/').includes('..'),
    'Expected an absolute file path',
  )

const gatewayEnvSchema = z.object({
  DEPLOYMENT_MCP_PORT: positiveInteger(8080, 1, 65_535),
  DEPLOYMENT_MCP_NAMESPACE: kubernetesName.default('agents'),
  DEPLOYMENT_MCP_NAMESPACES: z.string().trim().default('agents'),
  DEPLOYMENT_MCP_TOKEN_AUDIENCE: z.string().trim().min(1).max(253).default(DEPLOYMENT_MCP_AUDIENCE),
  DEPLOYMENT_MCP_CODEX_SERVICE_ACCOUNT: kubernetesName.default('codex-auto-ontology-runner'),
  DEPLOYMENT_MCP_MAX_REQUEST_BYTES: positiveInteger(DEPLOYMENT_MAX_REQUEST_BYTES, 1024, 256 * 1024),
  DEPLOYMENT_MCP_ENABLE_MUTATIONS: booleanString(false),
  DEPLOYMENT_MCP_POLICY_JSON: z.string().optional(),
  DEPLOYMENT_MCP_GITHUB_API_URL: safeUrlAt(['/', ''], true).prefault('https://api.github.com'),
  DEPLOYMENT_MCP_GITHUB_TOKEN_PATH: absolutePathSchema.optional(),
  DEPLOYMENT_MCP_ARGOCD_API_URL: safeUrlAt(['/', ''], false).optional(),
  DEPLOYMENT_MCP_ARGOCD_TOKEN_PATH: absolutePathSchema.optional(),
  AGENTS_MCP_ADDITIONAL_RUNNER_BINDINGS: z.string().optional(),
})

export const resolveDeploymentGatewayConfig = (env: NodeJS.ProcessEnv = process.env) => {
  const parsed = gatewayEnvSchema.parse(env)
  const namespaces = parsed.DEPLOYMENT_MCP_NAMESPACES.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (namespaces.length === 0 || namespaces.some((ns) => !kubernetesName.safeParse(ns).success)) {
    throw new Error('DEPLOYMENT_MCP_NAMESPACES must list valid Kubernetes namespaces')
  }
  const basePolicy = parseDeploymentGatewayPolicy(parsed.DEPLOYMENT_MCP_POLICY_JSON)
  const policy: DeploymentGatewayPolicy = {
    ...basePolicy,
    // Fail-closed: mutations require BOTH policy.enableMutations AND DEPLOYMENT_MCP_ENABLE_MUTATIONS=true.
    enableMutations: basePolicy.enableMutations && parsed.DEPLOYMENT_MCP_ENABLE_MUTATIONS,
  }
  return {
    port: parsed.DEPLOYMENT_MCP_PORT,
    namespace: parsed.DEPLOYMENT_MCP_NAMESPACE,
    namespaces,
    audience: parsed.DEPLOYMENT_MCP_TOKEN_AUDIENCE,
    serviceAccountsByProvider: { codex: parsed.DEPLOYMENT_MCP_CODEX_SERVICE_ACCOUNT },
    additionalRunnerBindings: parsed.AGENTS_MCP_ADDITIONAL_RUNNER_BINDINGS,
    maxRequestBytes: parsed.DEPLOYMENT_MCP_MAX_REQUEST_BYTES,
    policy,
    github: {
      apiUrl: parsed.DEPLOYMENT_MCP_GITHUB_API_URL,
      tokenPath: parsed.DEPLOYMENT_MCP_GITHUB_TOKEN_PATH,
    },
    argocd: parsed.DEPLOYMENT_MCP_ARGOCD_API_URL
      ? {
          apiUrl: parsed.DEPLOYMENT_MCP_ARGOCD_API_URL,
          tokenPath: parsed.DEPLOYMENT_MCP_ARGOCD_TOKEN_PATH,
        }
      : undefined,
  }
}

const bridgeEnvSchema = z.object({
  AGENTS_DEPLOYMENT_MCP_URL: safeUrlAt(['/mcp']).prefault(
    `http://${DEPLOYMENT_MCP_GATEWAY}.agents.svc.cluster.local:8080/mcp`,
  ),
  AGENTS_DEPLOYMENT_MCP_TOKEN_PATH: absolutePathSchema.default(DEPLOYMENT_MCP_TOKEN_PATH),
  AGENTS_DEPLOYMENT_MCP_BRIDGE_TIMEOUT_MS: positiveInteger(DEPLOYMENT_TOOL_TIMEOUT_MS + 15_000, 1000, 180_000),
})

export const resolveDeploymentBridgeConfig = (env: NodeJS.ProcessEnv = process.env) => {
  const parsed = bridgeEnvSchema.parse(env)
  return {
    gatewayUrl: parsed.AGENTS_DEPLOYMENT_MCP_URL,
    tokenPath: parsed.AGENTS_DEPLOYMENT_MCP_TOKEN_PATH,
    timeoutMs: parsed.AGENTS_DEPLOYMENT_MCP_BRIDGE_TIMEOUT_MS,
  }
}

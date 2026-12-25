import { z } from 'zod'

import { asRecord, asString, readNested } from '../server/primitives'
import { DEPLOYMENT_SCOPE_ANNOTATION } from './config'

export const DEPLOYMENT_SCOPE_OPERATIONS = ['inspect', 'sync_argo', 'retry_kargo_promotion', 'app_check'] as const
export type DeploymentScopeOperation = (typeof DEPLOYMENT_SCOPE_OPERATIONS)[number]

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

const sha40 = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{40}$/)

const repositorySchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)

const approvedBySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (principal) =>
      !principal.startsWith('system:serviceaccount:') &&
      principal !== 'system:anonymous' &&
      principal !== 'system:unauthenticated',
    'approvedBy must identify an explicit human owner principal, not a service account',
  )

export const AgentRunDeploymentScopeApplicationSchema = z.strictObject({
  name: kubernetesResourceName,
  targetNamespace: kubernetesName.optional(),
  targetRevision: z.string().trim().min(1).max(128).optional(),
  kargoStage: z
    .strictObject({
      namespace: kubernetesName,
      name: kubernetesResourceName,
    })
    .optional(),
  checks: z.array(z.string().trim().min(1).max(100)).max(32).optional(),
})

export const AgentRunDeploymentScopeSchema = z.strictObject({
  version: z.literal(1),
  approvedBy: approvedBySchema,
  environment: z.string().trim().min(1).max(64),
  repository: repositorySchema,
  operations: z
    .array(z.enum(DEPLOYMENT_SCOPE_OPERATIONS))
    .min(1)
    .max(DEPLOYMENT_SCOPE_OPERATIONS.length)
    .transform((ops) => [...new Set(ops)]),
  applications: z.array(AgentRunDeploymentScopeApplicationSchema).min(1).max(16),
  sourceCommit: sha40.optional(),
  prNumber: z.int().positive().optional(),
  expiresAt: z.iso.datetime({ offset: false }),
})

export type AgentRunDeploymentScope = z.output<typeof AgentRunDeploymentScopeSchema>

export class DeploymentScopeError extends Error {
  constructor(
    readonly code:
      | 'scope_missing'
      | 'scope_invalid'
      | 'scope_expired'
      | 'parameter_authority_escalation'
      | 'operation_denied'
      | 'application_denied',
    message: string,
  ) {
    super(message)
    this.name = 'DeploymentScopeError'
  }
}

const FORBIDDEN_AUTHORITY_PARAMETER_KEYS = new Set([
  'deploymentscope',
  'deployment_scope',
  'deploymentoperations',
  'deployment_operations',
  'deploymentapplications',
  'deployment_applications',
  'allowargosync',
  'allow_argo_sync',
  'allowkargoretry',
  'allow_kargo_retry',
  'allowsync',
  'allow_sync',
  'approvedby',
  'approved_by',
])

export const findForbiddenDeploymentAuthorityParameters = (agentRun: Record<string, unknown>): string[] => {
  const params = asRecord(readNested(agentRun, ['spec', 'parameters']))
  if (!params) return []
  const violations: string[] = []
  for (const key of Object.keys(params)) {
    const normalized = key.trim().toLowerCase().replaceAll('-', '_')
    if (FORBIDDEN_AUTHORITY_PARAMETER_KEYS.has(normalized) || normalized.startsWith('deployment_auth')) {
      violations.push(key)
    }
  }
  return violations.sort()
}

export const rawAgentRunDeploymentScopeAnnotation = (agentRun: Record<string, unknown>): string | null => {
  const value = asString(readNested(agentRun, ['metadata', 'annotations', DEPLOYMENT_SCOPE_ANNOTATION]))
  return value ? value.trim() : null
}

export const hasAgentRunDeploymentScope = (agentRun: Record<string, unknown>): boolean =>
  rawAgentRunDeploymentScopeAnnotation(agentRun) !== null

export const parseAgentRunDeploymentScope = (
  agentRun: Record<string, unknown>,
  options: { now?: () => number; requirePresent?: boolean; checkExpiry?: boolean } = {},
): AgentRunDeploymentScope | null => {
  const forbiddenParams = findForbiddenDeploymentAuthorityParameters(agentRun)
  if (forbiddenParams.length > 0) {
    throw new DeploymentScopeError(
      'parameter_authority_escalation',
      `AgentRun spec.parameters may not grant or expand deployment authority (${forbiddenParams.join(', ')})`,
    )
  }

  const raw = rawAgentRunDeploymentScopeAnnotation(agentRun)
  if (!raw) {
    if (options.requirePresent) {
      throw new DeploymentScopeError(
        'scope_missing',
        'AgentRun does not carry an owner-approved deployment scope annotation',
      )
    }
    return null
  }
  if (raw.length > 16 * 1024) {
    throw new DeploymentScopeError('scope_invalid', 'Deployment scope annotation exceeds maximum length')
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch {
    throw new DeploymentScopeError('scope_invalid', 'Deployment scope annotation must be valid JSON')
  }

  const parsed = AgentRunDeploymentScopeSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new DeploymentScopeError('scope_invalid', 'Deployment scope annotation failed schema validation')
  }

  if (options.checkExpiry !== false) {
    const expiresAtMs = Date.parse(parsed.data.expiresAt)
    const nowMs = (options.now ?? Date.now)()
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      throw new DeploymentScopeError('scope_expired', 'Owner-approved deployment scope has expired')
    }
  }

  return parsed.data
}

export const assertScopeAllowsOperation = (
  scope: AgentRunDeploymentScope,
  operation: DeploymentScopeOperation,
  application: string,
) => {
  if (!scope.operations.includes(operation)) {
    throw new DeploymentScopeError('operation_denied', `Deployment scope does not authorize operation "${operation}"`)
  }
  const appScope = scope.applications.find((entry) => entry.name === application)
  if (!appScope) {
    throw new DeploymentScopeError(
      'application_denied',
      `Deployment scope does not authorize application "${application}"`,
    )
  }
  return appScope
}

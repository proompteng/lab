import { canonicalizeAgyModelIdentifier, DEFAULT_AGY_ADC_MODEL, DEFAULT_AGY_CLI_MODEL } from '../../agy-model'
import { asRecord, asString, readNested } from '../primitives'

export const PROVIDER_AUTH_LEASE_ANNOTATION = 'agents.proompteng.ai/provider-auth-lease'
export const PROVIDER_AUTH_RECEIPT_ANNOTATION = 'agents.proompteng.ai/provider-auth-receipt'
export const PROVIDER_AUTH_MODEL_ANNOTATION = 'agents.proompteng.ai/provider-model'

export const AGENTS_CONTROLLER_SA = 'system:serviceaccount:agents:agents-sa'
export const AGENTS_SWARM_SA = 'system:serviceaccount:agents:agents-swarm'
export const AGENTS_ADMISSION_SA = 'system:serviceaccount:agents:agents-provider-admission'
export const ARGOCD_CONTROLLER_SA = 'system:serviceaccount:argocd:argocd-application-controller'
export const KUBE_GC_SA = 'system:serviceaccount:kube-system:generic-garbage-collector'
export const KUBE_JOB_CONTROLLERS = new Set([
  'system:serviceaccount:kube-system:job-controller',
  'system:kube-controller-manager',
])

export const RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS = new Set([
  'agents-sa',
  'agents-swarm',
  'agents-provider-admission',
])

export type AgentProviderAuthorizationMode = 'none' | 'ofz'

export type AgentProviderAuthorizationConfig = {
  readonly mode: 'ofz'
  readonly providerName: string
  readonly namespace: string
  readonly resourceId: string
  readonly account: string
  readonly allowSwarmDelegation: boolean
  readonly requireJobRuntime: boolean
  readonly protectedVolumes: readonly string[]
  readonly protectedServiceAccount: string | null
}

export type AgentProviderWorkloadIsolationConfig = {
  readonly providerName: string
  readonly namespace: string
  readonly protectedVolumes: readonly string[]
  readonly protectedServiceAccount: string | null
}

const VALID_PROVIDER_RESOURCE_ID = /^[A-Za-z0-9/_|=+-]{1,256}$/
const VALID_ACCOUNT = /^[\x21-\x7e]{1,256}$/
const VALID_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const VALID_POD_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

export class ProviderAuthorizationError extends Error {
  readonly status: number
  readonly reason: string
  readonly auditReceiptId?: string

  constructor(status: number, message: string, reason = 'ProviderAuthorizationDenied', auditReceiptId?: string) {
    super(message)
    this.name = 'ProviderAuthorizationError'
    this.status = status
    this.reason = reason
    this.auditReceiptId = auditReceiptId
  }
}

export const extractProtectedVolumes = (provider: Record<string, unknown>): string[] => {
  const claims = new Set<string>()
  const workloadVolumes = readNested(provider, ['spec', 'workload', 'volumes'])
  if (Array.isArray(workloadVolumes)) {
    for (const entry of workloadVolumes) {
      const record = asRecord(entry)
      if (!record) continue
      const claimName = asString(record.claimName)?.trim()
      if (asString(record.type) === 'pvc' && claimName) {
        claims.add(claimName)
      }
    }
  }
  const explicit = readNested(provider, ['spec', 'authorization', 'protectedVolumes'])
  if (Array.isArray(explicit)) {
    for (const item of explicit) {
      const claimName = asString(item)?.trim()
      if (claimName) claims.add(claimName)
    }
  }
  return [...claims].sort()
}

/**
 * Provider-neutral parsing of `AgentProvider.spec.authorization`.
 *
 * - Omitted or `mode: "none"` returns `null` (open/namespace-RBAC provider such as codex or anypi).
 * - `mode: "ofz"` requires an explicit account scope and valid resourceId (defaulting to `<namespace>/<provider>`).
 * - Any malformed or unknown authorization block fails closed by throwing `ProviderAuthorizationError`.
 */
export const parseProviderAuthorization = (
  provider: Record<string, unknown>,
  fallbackNamespace?: string,
): AgentProviderAuthorizationConfig | null => {
  const spec = asRecord(provider.spec) ?? {}
  const rawAuth = spec.authorization
  if (rawAuth === undefined || rawAuth === null) return null
  const auth = asRecord(rawAuth)
  if (!auth) {
    throw new ProviderAuthorizationError(400, 'AgentProvider.spec.authorization must be an object', 'InvalidAuthPolicy')
  }
  const rawMode = asString(auth.mode)?.trim()
  if (!rawMode || rawMode === 'none') {
    if (rawMode === 'none') return null
    throw new ProviderAuthorizationError(
      400,
      'AgentProvider.spec.authorization.mode must be "none" or "ofz"',
      'InvalidAuthPolicy',
    )
  }
  if (rawMode !== 'ofz') {
    throw new ProviderAuthorizationError(
      400,
      `Unsupported AgentProvider.spec.authorization.mode "${rawMode}"`,
      'InvalidAuthPolicy',
    )
  }

  const providerName = asString(readNested(provider, ['metadata', 'name']))?.trim() ?? ''
  const namespace = asString(readNested(provider, ['metadata', 'namespace']))?.trim() || fallbackNamespace?.trim() || ''
  if (!providerName || !namespace) {
    throw new ProviderAuthorizationError(
      400,
      'Ofz-authorized AgentProvider requires metadata.name and namespace',
      'InvalidAuthPolicy',
    )
  }

  const resourceId = asString(auth.resourceId)?.trim() || `${namespace}/${providerName}`
  if (!VALID_PROVIDER_RESOURCE_ID.test(resourceId)) {
    throw new ProviderAuthorizationError(
      400,
      `Invalid AgentProvider.spec.authorization.resourceId "${resourceId}"`,
      'InvalidAuthPolicy',
    )
  }
  const account = asString(auth.account)?.trim() ?? ''
  if (!VALID_ACCOUNT.test(account)) {
    throw new ProviderAuthorizationError(
      400,
      'Ofz-authorized AgentProvider requires a non-empty spec.authorization.account',
      'InvalidAuthPolicy',
    )
  }
  const allowSwarmDelegation = auth.allowSwarmDelegation === undefined ? true : Boolean(auth.allowSwarmDelegation)
  const requireJobRuntime = auth.requireJobRuntime === undefined ? true : Boolean(auth.requireJobRuntime)
  const protectedServiceAccount =
    asString(readNested(provider, ['spec', 'workload', 'serviceAccountName']))?.trim() || null
  return {
    mode: 'ofz',
    providerName,
    namespace,
    resourceId,
    account,
    allowSwarmDelegation,
    requireJobRuntime,
    protectedVolumes: extractProtectedVolumes(provider),
    protectedServiceAccount,
  }
}

/**
 * Extracts workload isolation boundaries (protected PVCs and dedicated runner ServiceAccount)
 * independently of `spec.authorization.mode`.
 *
 * Returns `null` when a provider declares no protected PVC volumes (via `spec.workload.volumes`
 * or `spec.authorization.protectedVolumes`). Providers that mount personal or shared credential
 * volumes (such as `agy-ultra` with `mode: "none"`) still isolate interactive Pod access and
 * PVC/VolumeSnapshot copy operations from `system:*` service accounts regardless of Pod name.
 */
export const parseProviderWorkloadIsolation = (
  provider: Record<string, unknown>,
  fallbackNamespace?: string,
): AgentProviderWorkloadIsolationConfig | null => {
  const protectedVolumes = extractProtectedVolumes(provider)
  if (protectedVolumes.length === 0) return null
  const providerName = asString(readNested(provider, ['metadata', 'name']))?.trim() ?? ''
  const namespace = asString(readNested(provider, ['metadata', 'namespace']))?.trim() || fallbackNamespace?.trim() || ''
  if (!providerName || !namespace) {
    throw new ProviderAuthorizationError(
      400,
      'Workload-isolated AgentProvider requires metadata.name and namespace',
      'InvalidAuthPolicy',
    )
  }
  const protectedServiceAccount =
    asString(readNested(provider, ['spec', 'workload', 'serviceAccountName']))?.trim() || null
  return {
    providerName,
    namespace,
    protectedVolumes,
    protectedServiceAccount,
  }
}

export const resolveEffectiveProviderModel = (
  provider: Record<string, unknown>,
  explicitModel?: string | null,
): string => {
  const adapterType = asString(readNested(provider, ['spec', 'adapter', 'type']))
  const agyAdcAuth = readNested(provider, ['spec', 'adapter', 'agy', 'adcAuth']) === true
  const agyDefault =
    adapterType === 'agy-cli' ? (agyAdcAuth ? DEFAULT_AGY_ADC_MODEL : DEFAULT_AGY_CLI_MODEL) : undefined
  const candidates = [
    explicitModel,
    asString(readNested(provider, ['spec', 'adapter', 'agy', 'model'])),
    agyDefault,
    asString(readNested(provider, ['spec', 'adapter', 'codex', 'model'])),
    asString(readNested(provider, ['spec', 'envTemplate', 'AGENTS_SWARM_MODEL'])),
    asString(readNested(provider, ['spec', 'envTemplate', 'ANYPI_MODEL'])),
  ]
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (!trimmed) continue
    const normalized = adapterType === 'agy-cli' ? (canonicalizeAgyModelIdentifier(trimmed) ?? trimmed) : trimmed
    if (VALID_MODEL.test(normalized)) return normalized
  }
  return ''
}

export const extractPodNameFromSubresource = (subresource: string, requestName: string): string | null => {
  let candidate = requestName.trim()
  if (!candidate) return null
  if (subresource === 'proxy') {
    candidate = candidate.replace(/^https?:/, '').replace(/:[0-9]{1,5}$/, '')
  }
  if (candidate.length > 253 || !VALID_POD_NAME.test(candidate)) return null
  return candidate
}

export const isReservedControlPlaneServiceAccount = (serviceAccountName: string | null | undefined): boolean =>
  Boolean(serviceAccountName && RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS.has(serviceAccountName))

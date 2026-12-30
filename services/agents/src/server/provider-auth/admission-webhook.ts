import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { BodyTooLargeError, readBoundedText } from '../../auto-ontology-mcp/body'
import { canonicalizeAgyModelIdentifier } from '../../agy-model'
import { DEPLOYMENT_SCOPE_ANNOTATION } from '../../deployment-mcp/config'
import {
  DeploymentScopeError,
  findForbiddenDeploymentAuthorityParameters,
  hasAgentRunDeploymentScope,
  parseAgentRunDeploymentScope,
  rawAgentRunDeploymentScopeAnnotation,
} from '../../deployment-mcp/scope'
import { SWARM_API_VERSION, SWARM_LABEL, SWARM_MEMBER, SWARM_RUN_CONFIG } from '../../swarm/schema'
import { createKubernetesClient, RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import {
  AGENTS_CONTROLLER_SA,
  ARGOCD_CONTROLLER_SA,
  extractPodNameFromSubresource,
  isReservedControlPlaneServiceAccount,
  KUBE_GC_SA,
  KUBE_JOB_CONTROLLERS,
  parseProviderAuthorization,
  parseProviderWorkloadIsolation,
  PROVIDER_AUTH_LEASE_ANNOTATION,
  PROVIDER_AUTH_MODEL_ANNOTATION,
  PROVIDER_AUTH_RECEIPT_ANNOTATION,
  ProviderAuthorizationError,
  resolveEffectiveProviderModel,
  type AgentProviderAuthorizationConfig,
  type AgentProviderWorkloadIsolationConfig,
} from './contract'
import {
  AgentProviderStage,
  getProviderAuthorizer,
  type AgentProviderAuthorizer,
  type AgentProviderScopeInput,
} from './ofz-client'

const MAX_ADMISSION_BODY_BYTES = 1024 * 1024
const TERMINAL_PHASES = new Set(['Succeeded', 'Failed', 'Cancelled', 'Canceled'])
const INTERACTIVE_SUBRESOURCES = new Set(['attach', 'exec', 'portforward', 'proxy', 'ephemeralcontainers'])

const parseSwarmMemberLabel = (value: string): string => {
  const match = /^m-([a-z0-9][a-z0-9_-]{0,23})-m$/.exec(value.trim())
  return match ? match[1] : ''
}

const isForbiddenPersonalPrincipal = (username: string): boolean =>
  username.startsWith('system:') || username.toLowerCase() === 'admin'

export type AdmissionReviewRequest = {
  uid: string
  kind?: { group?: string; version?: string; kind?: string }
  resource?: { group?: string; version?: string; resource?: string }
  subResource?: string
  name?: string
  namespace?: string
  operation: 'CREATE' | 'UPDATE' | 'DELETE' | 'CONNECT'
  userInfo?: {
    username?: string
    uid?: string
    groups?: string[]
    extra?: Record<string, string[]>
  }
  object?: Record<string, unknown> | null
  oldObject?: Record<string, unknown> | null
  dryRun?: boolean
}

export type AdmissionReview = {
  apiVersion: 'admission.k8s.io/v1'
  kind: 'AdmissionReview'
  request?: AdmissionReviewRequest
  response?: {
    uid: string
    allowed: boolean
    status?: {
      code: number
      reason?: string
      message: string
    }
  }
}

export type AdmissionWebhookDeps = {
  kube: Pick<KubernetesClient, 'get' | 'list'>
  authorizer: AgentProviderAuthorizer
  gitopsPrincipals?: ReadonlySet<string>
  managedNamespaces?: ReadonlySet<string>
  checkReady?: () => Promise<void>
  isShuttingDown?: () => boolean
}

const DEFAULT_SHUTDOWN_DRAIN_MS = 2_000
const MAX_SHUTDOWN_DRAIN_MS = 15_000

export const parseShutdownDrainMs = (raw: string | undefined): number => {
  const trimmed = raw?.trim()
  if (!trimmed) return DEFAULT_SHUTDOWN_DRAIN_MS
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SHUTDOWN_DRAIN_MS
  return Math.min(Math.trunc(parsed), MAX_SHUTDOWN_DRAIN_MS)
}

export const createProviderAdmissionShutdownController = (options: {
  stopServer: (closeActiveConnections?: boolean) => void | Promise<void>
  drainGraceMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  onStopped?: () => void
  onError?: (error: unknown) => void
}) => {
  const drainGraceMs = options.drainGraceMs ?? DEFAULT_SHUTDOWN_DRAIN_MS
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))
  const log = options.log ?? ((message: string) => console.info(message))
  let shuttingDown = false
  let shutdownPromise: Promise<void> | null = null

  return {
    isShuttingDown: () => shuttingDown,
    shutdown: (): Promise<void> => {
      if (shutdownPromise) return shutdownPromise
      shuttingDown = true
      log(`[agents] provider admission webhook draining for ${drainGraceMs}ms before stopping`)
      shutdownPromise = (async () => {
        try {
          if (drainGraceMs > 0) {
            await sleep(drainGraceMs)
          }
          await options.stopServer(false)
          options.onStopped?.()
        } catch (error) {
          options.onError?.(error)
        }
      })()
      return shutdownPromise
    },
  }
}

const reviewResponse = (
  uid: string,
  allowed: boolean,
  message?: string,
  code = allowed ? 200 : 403,
  reason = allowed ? undefined : 'Forbidden',
): AdmissionReview => ({
  apiVersion: 'admission.k8s.io/v1',
  kind: 'AdmissionReview',
  response: {
    uid,
    allowed,
    ...(allowed ? {} : { status: { code, reason, message: message ?? 'Admission denied' } }),
  },
})

const JOB_TRACKING_FINALIZER = 'batch.kubernetes.io/job-tracking'

const isFinalizerOnlyRemoval = (req: AdmissionReviewRequest, finalizer: string, requireDeleting: boolean): boolean => {
  const object = asRecord(req.object)
  const oldObject = asRecord(req.oldObject)
  if (!object || !oldObject) return false
  const oldMeta = asRecord(oldObject.metadata) ?? {}
  const newMeta = asRecord(object.metadata) ?? {}
  if (requireDeleting && !asString(oldMeta.deletionTimestamp)) return false
  const oldFinalizers = Array.isArray(oldMeta.finalizers) ? oldMeta.finalizers.map(String) : []
  if (!oldFinalizers.includes(finalizer)) return false
  const newFinalizers = Array.isArray(newMeta.finalizers) ? newMeta.finalizers.map(String) : []
  const expectedFinalizers = oldFinalizers.filter((entry) => entry !== finalizer)
  if (!isDeepStrictEqual(newFinalizers, expectedFinalizers)) return false
  if (!isDeepStrictEqual(object.spec ?? null, oldObject.spec ?? null)) return false
  if (!isDeepStrictEqual(asRecord(newMeta.labels) ?? {}, asRecord(oldMeta.labels) ?? {})) return false
  if (!isDeepStrictEqual(asRecord(newMeta.annotations) ?? {}, asRecord(oldMeta.annotations) ?? {})) return false
  const newOwners = Array.isArray(newMeta.ownerReferences) ? newMeta.ownerReferences : []
  const oldOwners = Array.isArray(oldMeta.ownerReferences) ? oldMeta.ownerReferences : []
  return isDeepStrictEqual(newOwners, oldOwners)
}

const isGcForegroundDeletionRemoval = (req: AdmissionReviewRequest): boolean =>
  req.operation === 'UPDATE' &&
  req.userInfo?.username === KUBE_GC_SA &&
  isFinalizerOnlyRemoval(req, 'foregroundDeletion', true)

const isJobTrackingFinalizerRemoval = (req: AdmissionReviewRequest): boolean =>
  req.operation === 'UPDATE' &&
  (req.resource?.group ?? '') === '' &&
  req.resource?.resource === 'pods' &&
  !req.subResource &&
  KUBE_JOB_CONTROLLERS.has(req.userInfo?.username ?? '') &&
  isFinalizerOnlyRemoval(req, JOB_TRACKING_FINALIZER, false)

const ownerRefs = (resource: Record<string, unknown> | null | undefined): Record<string, unknown>[] => {
  const raw = readNested(resource, ['metadata', 'ownerReferences'])
  return Array.isArray(raw) ? raw.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null) : []
}

const listProviderSecurityPolicies = async (
  kube: Pick<KubernetesClient, 'list'>,
  namespace: string,
): Promise<{
  protectedProviders: Map<string, { raw: Record<string, unknown>; auth: AgentProviderAuthorizationConfig }>
  isolatedProviders: Map<string, { raw: Record<string, unknown>; isolation: AgentProviderWorkloadIsolationConfig }>
}> => {
  const list = await kube.list(RESOURCE_MAP.AgentProvider, namespace)
  const items = Array.isArray(list.items) ? list.items : []
  const protectedProviders = new Map<string, { raw: Record<string, unknown>; auth: AgentProviderAuthorizationConfig }>()
  const isolatedProviders = new Map<
    string,
    { raw: Record<string, unknown>; isolation: AgentProviderWorkloadIsolationConfig }
  >()
  for (const item of items) {
    const raw = asRecord(item)
    if (!raw) continue
    const auth = parseProviderAuthorization(raw, namespace)
    if (auth) {
      protectedProviders.set(auth.providerName, { raw, auth })
    }
    const isolation = parseProviderWorkloadIsolation(raw, namespace)
    if (isolation) {
      isolatedProviders.set(isolation.providerName, { raw, isolation })
    }
  }
  return { protectedProviders, isolatedProviders }
}

const resolveAgentProviderChain = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  agentName: string,
): Promise<{
  agent: Record<string, unknown>
  provider: Record<string, unknown>
  providerName: string
  auth: AgentProviderAuthorizationConfig | null
  isolation: AgentProviderWorkloadIsolationConfig | null
}> => {
  const agent = await kube.get(RESOURCE_MAP.Agent, agentName, namespace)
  if (!agent) {
    throw new ProviderAuthorizationError(403, `Referenced Agent "${agentName}" not found`, 'MissingAgent')
  }
  const providerName = asString(readNested(agent, ['spec', 'providerRef', 'name']))?.trim()
  if (!providerName) {
    throw new ProviderAuthorizationError(403, `Agent "${agentName}" has no spec.providerRef.name`, 'MissingProvider')
  }
  const provider = await kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace)
  if (!provider) {
    throw new ProviderAuthorizationError(403, `Referenced AgentProvider "${providerName}" not found`, 'MissingProvider')
  }
  const auth = parseProviderAuthorization(provider, namespace)
  const isolation = parseProviderWorkloadIsolation(provider, namespace)
  return { agent, provider, providerName, auth, isolation }
}

const collectPodClaimNames = (podSpec: Record<string, unknown>): { claimName: string; readOnly: boolean }[] => {
  const volumes = Array.isArray(podSpec.volumes) ? podSpec.volumes : []
  const result: { claimName: string; readOnly: boolean }[] = []
  for (const volume of volumes) {
    const record = asRecord(volume)
    const pvc = asRecord(record?.persistentVolumeClaim)
    const claimName = asString(pvc?.claimName)?.trim()
    if (!claimName) continue
    const volName = asString(record?.name)
    const pvcReadOnly = pvc?.readOnly === true
    let allMountsReadOnly = pvcReadOnly
    if (allMountsReadOnly && volName) {
      const containers = [
        ...(Array.isArray(podSpec.containers) ? podSpec.containers : []),
        ...(Array.isArray(podSpec.initContainers) ? podSpec.initContainers : []),
      ]
      for (const container of containers) {
        const mounts = readNested(container, ['volumeMounts'])
        if (!Array.isArray(mounts)) continue
        for (const mount of mounts) {
          const mountRec = asRecord(mount)
          if (mountRec && asString(mountRec.name) === volName && mountRec.readOnly !== true) {
            allMountsReadOnly = false
          }
        }
      }
    }
    result.push({ claimName, readOnly: allMountsReadOnly })
  }
  return result
}

const findMatchingProtectedProvidersForPodSpec = (
  podSpec: Record<string, unknown>,
  protectedProviders: Map<string, { raw: Record<string, unknown>; auth: AgentProviderAuthorizationConfig }>,
) => {
  const serviceAccountName = asString(podSpec.serviceAccountName)?.trim() || ''
  const claims = collectPodClaimNames(podSpec)
  const matched: { auth: AgentProviderAuthorizationConfig; writableProtectedClaims: string[] }[] = []
  for (const { auth } of protectedProviders.values()) {
    const usesSa = Boolean(auth.protectedServiceAccount && serviceAccountName === auth.protectedServiceAccount)
    const mountedProtected = claims.filter((claim) => auth.protectedVolumes.includes(claim.claimName))
    if (usesSa || mountedProtected.length > 0) {
      matched.push({
        auth,
        writableProtectedClaims: mountedProtected.filter((claim) => !claim.readOnly).map((claim) => claim.claimName),
      })
    }
  }
  return matched
}

const findMatchingWorkloadIsolatedProvidersForPodSpec = (
  podSpec: Record<string, unknown>,
  isolatedProviders: Map<string, { raw: Record<string, unknown>; isolation: AgentProviderWorkloadIsolationConfig }>,
) => {
  const serviceAccountName = asString(podSpec.serviceAccountName)?.trim() || ''
  const claims = collectPodClaimNames(podSpec)
  const matched: { isolation: AgentProviderWorkloadIsolationConfig; writableProtectedClaims: string[] }[] = []
  for (const { isolation } of isolatedProviders.values()) {
    const usesSa = Boolean(
      isolation.protectedServiceAccount && serviceAccountName === isolation.protectedServiceAccount,
    )
    const mountedProtected = claims.filter((claim) => isolation.protectedVolumes.includes(claim.claimName))
    if (usesSa || mountedProtected.length > 0) {
      matched.push({
        isolation,
        writableProtectedClaims: mountedProtected.filter((claim) => !claim.readOnly).map((claim) => claim.claimName),
      })
    }
  }
  return matched
}

const authorizePrincipalPermission = async (
  deps: AdmissionWebhookDeps,
  stage: typeof AgentProviderStage.INTERACTIVE_ACCESS | typeof AgentProviderStage.PROVIDER_ADMIN,
  action: 'interactive' | 'administer',
  namespace: string,
  resourceName: string,
  auth: AgentProviderAuthorizationConfig,
  username: string,
  dryRun = false,
) => {
  if (!username || isForbiddenPersonalPrincipal(username)) {
    throw new ProviderAuthorizationError(
      403,
      'Verified personal identity required; shared service accounts and generic admin principals are denied',
    )
  }
  const decision = await deps.authorizer.authorize({
    stage,
    action,
    namespace,
    resourceName,
    providerResourceId: auth.resourceId,
    providerAccount: auth.account,
    principal: { issuerNamespace: 'kubernetes', principal: username },
    dryRun,
  })
  if (!decision.allowed) {
    throw new ProviderAuthorizationError(
      403,
      decision.reason || `Ofz denied ${action} on provider ${auth.providerName}`,
      'ProviderAuthorizationDenied',
      decision.auditReceiptId || undefined,
    )
  }
}

const handleAgentProviderReview = async (
  req: AdmissionReviewRequest,
  namespace: string,
  deps: AdmissionWebhookDeps,
) => {
  const username = req.userInfo?.username ?? ''
  const gitops = deps.gitopsPrincipals ?? new Set([ARGOCD_CONTROLLER_SA])
  const newAuth = req.object ? parseProviderAuthorization(req.object, namespace) : null
  const oldAuth = req.oldObject ? parseProviderAuthorization(req.oldObject, namespace) : null
  const affected = [newAuth, oldAuth].filter((item): item is AgentProviderAuthorizationConfig => item !== null)
  const newIsolation = req.object ? parseProviderWorkloadIsolation(req.object, namespace) : null
  const oldIsolation = req.oldObject ? parseProviderWorkloadIsolation(req.oldObject, namespace) : null
  const affectedIsolated = [newIsolation, oldIsolation].filter(
    (item): item is AgentProviderWorkloadIsolationConfig => item !== null,
  )
  if (affected.length === 0 && affectedIsolated.length === 0) return
  if (gitops.has(username)) return
  if (affected.length === 0) {
    if (!username || username.startsWith('system:')) {
      throw new ProviderAuthorizationError(403, 'Service accounts cannot mutate workload-isolated AgentProviders')
    }
    return
  }
  if (username === AGENTS_CONTROLLER_SA) {
    throw new ProviderAuthorizationError(403, 'Agents controller cannot mutate Ofz-authorized AgentProviders')
  }
  const seen = new Set<string>()
  for (const auth of affected) {
    const key = `${auth.resourceId}#${auth.account}`
    if (seen.has(key)) continue
    seen.add(key)
    await authorizePrincipalPermission(
      deps,
      AgentProviderStage.PROVIDER_ADMIN,
      'administer',
      namespace,
      req.name || auth.providerName,
      auth,
      username,
      req.dryRun === true,
    )
  }
}

const handleAgentReview = async (req: AdmissionReviewRequest, namespace: string, deps: AdmissionWebhookDeps) => {
  const username = req.userInfo?.username ?? ''
  const gitops = deps.gitopsPrincipals ?? new Set([ARGOCD_CONTROLLER_SA])
  const providerNames = new Set<string>()
  for (const candidate of [req.object, req.oldObject]) {
    const name = asString(readNested(candidate, ['spec', 'providerRef', 'name']))?.trim()
    if (name) providerNames.add(name)
  }
  const protectedAuths: AgentProviderAuthorizationConfig[] = []
  const isolatedConfigs: AgentProviderWorkloadIsolationConfig[] = []
  for (const providerName of providerNames) {
    const provider = await deps.kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace)
    if (!provider) continue
    const auth = parseProviderAuthorization(provider, namespace)
    if (auth) protectedAuths.push(auth)
    const isolation = parseProviderWorkloadIsolation(provider, namespace)
    if (isolation) isolatedConfigs.push(isolation)
  }
  if (protectedAuths.length === 0 && isolatedConfigs.length === 0) return
  if (gitops.has(username)) return
  if (protectedAuths.length === 0) {
    if (!username || username.startsWith('system:')) {
      throw new ProviderAuthorizationError(
        403,
        'Service accounts cannot mutate Agents bound to workload-isolated providers',
      )
    }
    return
  }
  if (username === AGENTS_CONTROLLER_SA) {
    throw new ProviderAuthorizationError(403, 'Agents controller cannot mutate Agents bound to protected providers')
  }
  const targetName =
    req.name ||
    asString(readNested(req.object, ['metadata', 'name'])) ||
    asString(readNested(req.oldObject, ['metadata', 'name'])) ||
    'agent'
  for (const auth of protectedAuths) {
    await authorizePrincipalPermission(
      deps,
      AgentProviderStage.PROVIDER_ADMIN,
      'administer',
      namespace,
      targetName,
      auth,
      username,
      req.dryRun === true,
    )
  }
}

const collectSwarmProtectedScopes = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  swarmObject: Record<string, unknown>,
): Promise<{
  scopes: AgentProviderScopeInput[]
  auths: AgentProviderAuthorizationConfig[]
}> => {
  const providers = readNested(swarmObject, ['spec', 'coordination', 'providers'])
  if (!Array.isArray(providers) || providers.length === 0) {
    return { scopes: [], auths: [] }
  }
  const byScopeKey = new Map<
    string,
    { auth: AgentProviderAuthorizationConfig; agents: Set<string>; models: Set<string> }
  >()
  for (const entry of providers) {
    const record = asRecord(entry)
    if (!record) continue
    const providerName = asString(record.name)?.trim()
    const agentRef = asString(record.agentRef)?.trim()
    if (!providerName || !agentRef) {
      throw new ProviderAuthorizationError(400, 'Swarm provider entry requires name and agentRef')
    }
    const chain = await resolveAgentProviderChain(kube, namespace, agentRef)
    if (chain.providerName !== providerName) {
      throw new ProviderAuthorizationError(
        403,
        `Swarm provider "${providerName}" does not match Agent "${agentRef}" providerRef "${chain.providerName}"`,
      )
    }
    if (!chain.auth) continue
    if (!chain.auth.allowSwarmDelegation) {
      throw new ProviderAuthorizationError(403, `Provider "${providerName}" does not permit Swarm delegation`)
    }
    const key = `${chain.auth.resourceId}#${chain.auth.account}`
    const bucket = byScopeKey.get(key) ?? {
      auth: chain.auth,
      agents: new Set<string>(),
      models: new Set<string>(),
    }
    bucket.agents.add(agentRef)
    const rawModels = Array.isArray(record.models)
      ? record.models.map(asString).filter((m): m is string => Boolean(m))
      : []
    if (rawModels.length > 0) {
      for (const model of rawModels) bucket.models.add(model)
    } else {
      const effectiveDefault = resolveEffectiveProviderModel(chain.provider)
      if (effectiveDefault) bucket.models.add(effectiveDefault)
    }
    byScopeKey.set(key, bucket)
  }
  const scopes: AgentProviderScopeInput[] = []
  const auths: AgentProviderAuthorizationConfig[] = []
  for (const { auth, agents, models } of byScopeKey.values()) {
    auths.push(auth)
    scopes.push({
      providerResourceId: auth.resourceId,
      providerAccount: auth.account,
      allowedAgents: [...agents].sort(),
      allowedModels: [...models].sort(),
    })
  }
  return { scopes, auths }
}

const handleSwarmReview = async (req: AdmissionReviewRequest, namespace: string, deps: AdmissionWebhookDeps) => {
  const username = req.userInfo?.username ?? ''
  const gitops = deps.gitopsPrincipals ?? new Set([ARGOCD_CONTROLLER_SA])
  const dryRun = req.dryRun === true
  if (req.operation === 'DELETE') {
    const oldObj = asRecord(req.oldObject)
    if (!oldObj) return
    const { scopes, auths } = await collectSwarmProtectedScopes(deps.kube, namespace, oldObj)
    if (auths.length === 0) return
    const swarmName = asString(readNested(oldObj, ['metadata', 'name'])) || req.name || 'swarm'
    const swarmUid = asString(readNested(oldObj, ['metadata', 'uid'])) ?? ''
    if (username !== AGENTS_CONTROLLER_SA && !gitops.has(username)) {
      if (!username || isForbiddenPersonalPrincipal(username)) {
        throw new ProviderAuthorizationError(403, 'Verified personal identity required to delete a protected Swarm')
      }
      if (!swarmUid) {
        throw new ProviderAuthorizationError(400, 'Swarm deletion requires immutable metadata.uid')
      }
      const deleteDecision = await deps.authorizer.authorize({
        stage: AgentProviderStage.SWARM_ADMISSION,
        action: 'delete',
        namespace,
        resourceName: swarmName,
        resourceUid: swarmUid,
        swarmScopes: scopes,
        principal: { issuerNamespace: 'kubernetes', principal: username },
        dryRun,
      })
      if (!deleteDecision.allowed) {
        throw new ProviderAuthorizationError(
          403,
          deleteDecision.reason ||
            'Only the originating Swarm owner or a provider administrator may delete a protected Swarm',
          'ProviderAuthorizationDenied',
          deleteDecision.auditReceiptId || undefined,
        )
      }
    }
    if (!dryRun && swarmUid) {
      await deps.authorizer.revoke({
        subjectKind: 'swarm',
        namespace,
        resourceUid: swarmUid,
        reason: `Swarm ${namespace}/${swarmName} deleted by ${username}`,
      })
    }
    return
  }

  const obj = asRecord(req.object)
  if (!obj) throw new ProviderAuthorizationError(400, 'Swarm admission object required')
  const { scopes, auths } = await collectSwarmProtectedScopes(deps.kube, namespace, obj)
  if (req.operation === 'UPDATE') {
    const oldObj = asRecord(req.oldObject)
    const oldScopes = oldObj
      ? await collectSwarmProtectedScopes(deps.kube, namespace, oldObj)
      : { scopes: [], auths: [] }
    if (auths.length === 0 && oldScopes.auths.length === 0) return
    if (
      !isDeepStrictEqual(
        readNested(obj, ['spec', 'coordination']) ?? null,
        readNested(oldObj, ['spec', 'coordination']) ?? null,
      )
    ) {
      throw new ProviderAuthorizationError(403, 'Swarm coordination provider scope is immutable after admission')
    }
    if (username === AGENTS_CONTROLLER_SA) return
    for (const auth of [...auths, ...oldScopes.auths]) {
      await authorizePrincipalPermission(
        deps,
        AgentProviderStage.PROVIDER_ADMIN,
        'administer',
        namespace,
        asString(readNested(obj, ['metadata', 'name'])) || req.name || 'swarm',
        auth,
        username,
        dryRun,
      )
    }
    return
  }

  if (scopes.length === 0) return
  if (username === AGENTS_CONTROLLER_SA) {
    throw new ProviderAuthorizationError(
      403,
      'Shared Agents controller cannot authorize a Swarm for Ofz-protected providers',
    )
  }
  if (!username || isForbiddenPersonalPrincipal(username)) {
    throw new ProviderAuthorizationError(
      403,
      'Swarm creation for Ofz-protected providers requires a verified personal identity',
    )
  }
  const swarmName = asString(readNested(obj, ['metadata', 'name'])) || req.name || ''
  const swarmUid = asString(readNested(obj, ['metadata', 'uid'])) || (dryRun ? `dryrun-${req.uid}` : '')
  if (!swarmName || !swarmUid) {
    throw new ProviderAuthorizationError(400, 'Swarm creation requires immutable metadata.name and metadata.uid')
  }
  const decision = await deps.authorizer.authorize({
    stage: AgentProviderStage.SWARM_ADMISSION,
    action: 'create',
    namespace,
    resourceName: swarmName,
    resourceUid: swarmUid,
    principal: { issuerNamespace: 'kubernetes', principal: username },
    swarmScopes: scopes,
    dryRun,
  })
  if (!decision.allowed) {
    throw new ProviderAuthorizationError(
      403,
      decision.reason || 'Ofz denied Swarm provider authorization',
      'ProviderAuthorizationDenied',
      decision.auditReceiptId || undefined,
    )
  }
}

const enforceAgentRunDeploymentScopeAdmission = (
  req: AdmissionReviewRequest,
  targetObj: Record<string, unknown>,
  username: string,
) => {
  if (req.operation === 'DELETE') return
  const forbiddenParams = findForbiddenDeploymentAuthorityParameters(targetObj)
  if (forbiddenParams.length > 0) {
    throw new ProviderAuthorizationError(
      403,
      `AgentRun spec.parameters may not grant or expand deployment authority (${forbiddenParams.join(', ')})`,
      'DeploymentAuthorityEscalation',
    )
  }
  if (req.operation === 'UPDATE') {
    const oldObj = asRecord(req.oldObject)
    if (oldObj && rawAgentRunDeploymentScopeAnnotation(targetObj) !== rawAgentRunDeploymentScopeAnnotation(oldObj)) {
      throw new ProviderAuthorizationError(
        403,
        'AgentRun deployment scope annotation is immutable after admission',
        'DeploymentScopeImmutable',
      )
    }
    return
  }
  // CREATE
  if (!hasAgentRunDeploymentScope(targetObj)) return
  if (
    !username ||
    username === AGENTS_CONTROLLER_SA ||
    username.startsWith('system:serviceaccount:') ||
    isForbiddenPersonalPrincipal(username)
  ) {
    throw new ProviderAuthorizationError(
      403,
      'Deployment scope annotation requires direct authenticated human owner submission, never a service account, generic admin, or system principal',
      'DeploymentScopeOwnerRequired',
    )
  }
  let scope
  try {
    scope = parseAgentRunDeploymentScope(targetObj, { requirePresent: true })
  } catch (error) {
    const message = error instanceof DeploymentScopeError ? error.message : 'Invalid deployment scope annotation'
    throw new ProviderAuthorizationError(403, message, 'InvalidDeploymentScope')
  }
  if (!scope || scope.approvedBy !== username) {
    throw new ProviderAuthorizationError(
      403,
      `Deployment scope approvedBy (${scope?.approvedBy ?? 'missing'}) must match the authenticated submitting principal (${username})`,
      'DeploymentScopePrincipalMismatch',
    )
  }
}

const handleAgentRunReview = async (req: AdmissionReviewRequest, namespace: string, deps: AdmissionWebhookDeps) => {
  const username = req.userInfo?.username ?? ''
  const targetObj = req.operation === 'DELETE' ? asRecord(req.oldObject) : asRecord(req.object)
  if (!targetObj) throw new ProviderAuthorizationError(400, 'AgentRun admission object required')

  enforceAgentRunDeploymentScopeAdmission(req, targetObj, username)

  const agentName = asString(readNested(targetObj, ['spec', 'agentRef', 'name']))?.trim()
  if (!agentName) return
  const chain = await resolveAgentProviderChain(deps.kube, namespace, agentName)

  let oldChain: Awaited<ReturnType<typeof resolveAgentProviderChain>> | null = null
  if (req.operation === 'UPDATE') {
    const oldAgentName = asString(readNested(req.oldObject, ['spec', 'agentRef', 'name']))?.trim()
    if (oldAgentName && oldAgentName !== agentName) {
      oldChain = await resolveAgentProviderChain(deps.kube, namespace, oldAgentName)
    }
  }
  if (!chain.auth && !oldChain?.auth) {
    const isolation = chain.isolation ?? oldChain?.isolation ?? null
    if (!isolation) return
    if (req.operation === 'UPDATE') {
      const oldObj = asRecord(req.oldObject)
      if (!oldObj || !isDeepStrictEqual(targetObj.spec ?? null, oldObj.spec ?? null)) {
        throw new ProviderAuthorizationError(403, 'Workload-isolated AgentRun spec is immutable after admission')
      }
    }
    if (req.operation !== 'DELETE') {
      const runtimeType = asString(readNested(targetObj, ['spec', 'runtime', 'type']))?.trim()
      if (runtimeType !== 'job') {
        throw new ProviderAuthorizationError(
          403,
          `Workload-isolated provider "${isolation.providerName}" requires spec.runtime.type=job`,
        )
      }
      const workloadImageOverride = asString(readNested(targetObj, ['spec', 'workload', 'image']))?.trim()
      if (workloadImageOverride) {
        throw new ProviderAuthorizationError(
          403,
          `Workload-isolated provider "${isolation.providerName}" requires the pinned runner image and rejects spec.workload.image overrides`,
        )
      }
    }
    if (username === AGENTS_CONTROLLER_SA) return
    if (!username || username.startsWith('system:')) {
      throw new ProviderAuthorizationError(
        403,
        `Service accounts may not manage AgentRuns for workload-isolated provider "${isolation.providerName}"`,
      )
    }
    return
  }

  const auth = (chain.auth ?? oldChain!.auth)!
  const runName = asString(readNested(targetObj, ['metadata', 'name'])) || req.name || ''
  const runUid = asString(readNested(targetObj, ['metadata', 'uid'])) || (req.dryRun ? `dryrun-${req.uid}` : '')
  const swarmOwner = ownerRefs(targetObj).find(
    (ref) => ref.apiVersion === SWARM_API_VERSION && ref.kind === 'Swarm' && ref.controller === true,
  )

  if (req.operation === 'UPDATE') {
    const oldObj = asRecord(req.oldObject)
    if (!oldObj || !isDeepStrictEqual(targetObj.spec ?? null, oldObj.spec ?? null)) {
      throw new ProviderAuthorizationError(403, 'Protected AgentRun spec is immutable after admission')
    }
    const immutableKeys = [SWARM_LABEL, SWARM_MEMBER]
    for (const key of immutableKeys) {
      if (readNested(targetObj, ['metadata', 'labels', key]) !== readNested(oldObj, ['metadata', 'labels', key])) {
        throw new ProviderAuthorizationError(403, 'Protected AgentRun swarm labels are immutable')
      }
    }
    const immutableAnnotations = [
      SWARM_RUN_CONFIG,
      PROVIDER_AUTH_LEASE_ANNOTATION,
      PROVIDER_AUTH_MODEL_ANNOTATION,
      DEPLOYMENT_SCOPE_ANNOTATION,
    ]
    for (const key of immutableAnnotations) {
      if (
        readNested(targetObj, ['metadata', 'annotations', key]) !== readNested(oldObj, ['metadata', 'annotations', key])
      ) {
        throw new ProviderAuthorizationError(403, 'Protected AgentRun authorization annotations are immutable')
      }
    }
    if (!isDeepStrictEqual(ownerRefs(targetObj), ownerRefs(oldObj))) {
      throw new ProviderAuthorizationError(403, 'Protected AgentRun ownerReferences are immutable')
    }
    if (username === AGENTS_CONTROLLER_SA) return
    await authorizePrincipalPermission(
      deps,
      AgentProviderStage.PROVIDER_ADMIN,
      'administer',
      namespace,
      runName,
      auth,
      username,
      req.dryRun === true,
    )
    return
  }

  if (req.operation === 'DELETE') {
    const dryRun = req.dryRun === true
    const phase = asString(readNested(targetObj, ['status', 'phase'])) ?? ''
    if (username === AGENTS_CONTROLLER_SA) {
      if (TERMINAL_PHASES.has(phase) || Boolean(swarmOwner)) return
      throw new ProviderAuthorizationError(
        403,
        'Agents controller may only delete terminal or Swarm-managed protected AgentRuns',
      )
    }
    // Non-controller deletion requires originating AgentRun/Swarm owner or provider administrator authority.
    if (!username || isForbiddenPersonalPrincipal(username)) {
      throw new ProviderAuthorizationError(403, 'Verified personal identity required to delete a protected AgentRun')
    }
    if (!runUid) {
      throw new ProviderAuthorizationError(400, 'Protected AgentRun deletion requires immutable metadata.uid')
    }
    const deleteDecision = await deps.authorizer.authorize({
      stage: AgentProviderStage.RUN_ADMISSION,
      action: 'delete',
      namespace,
      resourceName: runName,
      resourceUid: runUid,
      swarmUid: asString(swarmOwner?.uid)?.trim() || undefined,
      agentRef: agentName,
      providerResourceId: auth.resourceId,
      providerAccount: auth.account,
      principal: { issuerNamespace: 'kubernetes', principal: username },
      dryRun,
    })
    if (!deleteDecision.allowed) {
      throw new ProviderAuthorizationError(
        403,
        deleteDecision.reason ||
          'Only the originating AgentRun owner or a provider administrator may delete a protected AgentRun',
        'ProviderAuthorizationDenied',
        deleteDecision.auditReceiptId || undefined,
      )
    }
    if (!dryRun && runUid && !swarmOwner) {
      await deps.authorizer.revoke({
        subjectKind: 'agent_run',
        namespace,
        resourceUid: runUid,
        reason: `AgentRun ${namespace}/${runName} deleted by ${username}`,
      })
    }
    return
  }

  // CREATE
  if (!runName || !runUid) {
    throw new ProviderAuthorizationError(400, 'Protected AgentRun creation requires metadata.name and metadata.uid')
  }
  const runtimeType = asString(readNested(targetObj, ['spec', 'runtime', 'type']))
  if (auth.requireJobRuntime && runtimeType !== 'job') {
    throw new ProviderAuthorizationError(403, `Provider "${auth.providerName}" requires spec.runtime.type=job`)
  }

  const annotatedModel = asString(readNested(targetObj, ['metadata', 'annotations', PROVIDER_AUTH_MODEL_ANNOTATION]))
  const paramModel = asString(readNested(targetObj, ['spec', 'parameters', 'model']))?.trim() || undefined
  if (
    annotatedModel &&
    paramModel &&
    (canonicalizeAgyModelIdentifier(annotatedModel) ?? annotatedModel.trim()) !==
      (canonicalizeAgyModelIdentifier(paramModel) ?? paramModel)
  ) {
    throw new ProviderAuthorizationError(
      403,
      'AgentRun spec.parameters.model does not match provider-model authorization annotation',
      'ProviderAuthorizationDenied',
    )
  }
  const model = resolveEffectiveProviderModel(chain.provider, annotatedModel ?? paramModel)

  if (username === AGENTS_CONTROLLER_SA) {
    // Shared controller can NEVER create standalone protected AgentRuns; ONLY verified Swarm-owned member runs.
    if (!swarmOwner) {
      throw new ProviderAuthorizationError(
        403,
        'Shared Agents controller cannot create standalone AgentRuns for Ofz-protected providers',
      )
    }
    const swarmName = asString(swarmOwner.name)?.trim() ?? ''
    const swarmUid = asString(swarmOwner.uid)?.trim() ?? ''
    const memberLabel = asString(readNested(targetObj, ['metadata', 'labels', SWARM_MEMBER]))?.trim() ?? ''
    const runNonce = asString(readNested(targetObj, ['metadata', 'annotations', SWARM_RUN_CONFIG]))?.trim() ?? ''
    const leaseId =
      asString(readNested(targetObj, ['metadata', 'annotations', PROVIDER_AUTH_LEASE_ANNOTATION]))?.trim() ?? ''
    if (!swarmName || !swarmUid || !memberLabel || !runNonce || !leaseId) {
      throw new ProviderAuthorizationError(
        403,
        'Swarm-owned protected AgentRun requires live Swarm ownerReference, member label, run nonce, and Ofz lease',
      )
    }
    const liveSwarm = await deps.kube.get(RESOURCE_MAP.Swarm, swarmName, namespace)
    if (
      !liveSwarm ||
      asString(readNested(liveSwarm, ['metadata', 'uid'])) !== swarmUid ||
      asString(readNested(liveSwarm, ['metadata', 'deletionTimestamp']))
    ) {
      throw new ProviderAuthorizationError(403, 'Owning Swarm does not exist, UID mismatches, or is deleting')
    }
    const memberName = parseSwarmMemberLabel(memberLabel)
    if (!memberName) {
      throw new ProviderAuthorizationError(403, `Invalid Swarm member label "${memberLabel}"`)
    }
    const decision = await deps.authorizer.authorize({
      stage: AgentProviderStage.RUN_ADMISSION,
      action: 'create',
      namespace,
      resourceName: runName,
      resourceUid: runUid,
      swarmName,
      swarmUid,
      memberName,
      runNonce,
      agentRef: agentName,
      providerResourceId: auth.resourceId,
      providerAccount: auth.account,
      model,
      leaseId,
      dryRun: req.dryRun === true,
    })
    if (!decision.allowed) {
      throw new ProviderAuthorizationError(
        403,
        decision.reason || 'Ofz denied Swarm member AgentRun admission',
        'ProviderAuthorizationDenied',
        decision.auditReceiptId || undefined,
      )
    }
    return
  }

  // Direct/standalone caller: reject spoofed Swarm ownership or lease annotations and non-personal principals.
  if (
    swarmOwner ||
    readNested(targetObj, ['metadata', 'labels', SWARM_LABEL]) ||
    readNested(targetObj, ['metadata', 'annotations', PROVIDER_AUTH_LEASE_ANNOTATION])
  ) {
    throw new ProviderAuthorizationError(403, 'Direct AgentRun submission cannot assert Swarm ownership or leases')
  }
  if (!username || isForbiddenPersonalPrincipal(username)) {
    throw new ProviderAuthorizationError(
      403,
      'Standalone AgentRun creation for Ofz-protected providers requires a verified personal identity',
    )
  }

  const decision = await deps.authorizer.authorize({
    stage: AgentProviderStage.RUN_ADMISSION,
    action: 'create',
    namespace,
    resourceName: runName,
    resourceUid: runUid,
    agentRef: agentName,
    providerResourceId: auth.resourceId,
    providerAccount: auth.account,
    model,
    principal: { issuerNamespace: 'kubernetes', principal: username },
    dryRun: req.dryRun === true,
  })
  if (!decision.allowed) {
    throw new ProviderAuthorizationError(
      403,
      decision.reason || 'Ofz denied standalone AgentRun provider authorization',
      'ProviderAuthorizationDenied',
      decision.auditReceiptId || undefined,
    )
  }
}

const handleJobReview = async (req: AdmissionReviewRequest, namespace: string, deps: AdmissionWebhookDeps) => {
  const username = req.userInfo?.username ?? ''
  const obj = asRecord(req.object)
  if (!obj) throw new ProviderAuthorizationError(400, 'Job admission object required')
  const podSpec = asRecord(readNested(obj, ['spec', 'template', 'spec'])) ?? {}
  const podLabels = asRecord(readNested(obj, ['spec', 'template', 'metadata', 'labels'])) ?? {}

  const sa = asString(podSpec.serviceAccountName)?.trim()
  if (isReservedControlPlaneServiceAccount(sa)) {
    const gitops = deps.gitopsPrincipals ?? new Set([ARGOCD_CONTROLLER_SA])
    const jobName = asString(readNested(obj, ['metadata', 'name'])) ?? req.name ?? ''
    if (
      !(sa === 'agents-sa' && gitops.has(username) && ['agents-smoke-run', 'agents-smoke-cleanup'].includes(jobName))
    ) {
      throw new ProviderAuthorizationError(403, `Control-plane service account "${sa}" cannot be used by Jobs`)
    }
  }

  const { protectedProviders, isolatedProviders } = await listProviderSecurityPolicies(deps.kube, namespace)
  const matchedByPodSpec = findMatchingProtectedProvidersForPodSpec(podSpec, protectedProviders)
  const matchedIsolatedByPodSpec = findMatchingWorkloadIsolatedProvidersForPodSpec(podSpec, isolatedProviders)
  const runOwner = ownerRefs(obj).find(
    (ref) => ref.apiVersion === 'agents.proompteng.ai/v1alpha1' && ref.kind === 'AgentRun',
  )
  let runChain: {
    run: Record<string, unknown>
    runName: string
    runUid: string
    agentName: string
    provider: Record<string, unknown>
    auth: AgentProviderAuthorizationConfig
  } | null = null
  let isolatedRunChain: {
    runName: string
    agentName: string
    isolation: AgentProviderWorkloadIsolationConfig
  } | null = null

  if (runOwner) {
    const runName = asString(runOwner.name)?.trim() ?? ''
    const runUid = asString(runOwner.uid)?.trim() ?? ''
    const liveRun = runName ? await deps.kube.get(RESOURCE_MAP.AgentRun, runName, namespace) : null
    if (liveRun && asString(readNested(liveRun, ['metadata', 'uid'])) === runUid) {
      const agentName = asString(readNested(liveRun, ['spec', 'agentRef', 'name']))?.trim()
      if (agentName) {
        const chain = await resolveAgentProviderChain(deps.kube, namespace, agentName)
        if (chain.auth) {
          runChain = {
            run: liveRun,
            runName,
            runUid,
            agentName,
            provider: chain.provider,
            auth: chain.auth,
          }
        }
        if (chain.isolation) {
          isolatedRunChain = {
            runName,
            agentName,
            isolation: chain.isolation,
          }
        }
      }
    }
  }

  if (matchedByPodSpec.length === 0 && !runChain && matchedIsolatedByPodSpec.length === 0 && !isolatedRunChain) return

  // Enforce read-only mounts for EVERY protected and workload-isolated provider volume regardless of caller.
  for (const match of [...matchedByPodSpec, ...matchedIsolatedByPodSpec]) {
    if (match.writableProtectedClaims.length > 0) {
      throw new ProviderAuthorizationError(
        403,
        `Protected provider volumes must be mounted read-only: ${match.writableProtectedClaims.join(', ')}`,
      )
    }
  }

  if (req.operation === 'UPDATE') {
    const oldObj = asRecord(req.oldObject)
    if (
      !oldObj ||
      !isDeepStrictEqual(readNested(obj, ['spec', 'template']), readNested(oldObj, ['spec', 'template']))
    ) {
      throw new ProviderAuthorizationError(403, 'Protected provider Job template is immutable after creation')
    }
    return
  }

  // Workload-isolated provider with mode: none (no Ofz launch authorization required).
  if (matchedByPodSpec.length === 0 && !runChain) {
    if (username === AGENTS_CONTROLLER_SA) {
      if (!isolatedRunChain) {
        throw new ProviderAuthorizationError(
          403,
          'Controller-created workload-isolated provider Jobs require a verified AgentRun ownerReference',
        )
      }
      if (matchedIsolatedByPodSpec.some((m) => m.isolation.providerName !== isolatedRunChain!.isolation.providerName)) {
        throw new ProviderAuthorizationError(
          403,
          'Job mounts credentials or uses service account of a different workload-isolated provider',
        )
      }
      if (
        isolatedRunChain.isolation.protectedServiceAccount &&
        sa !== isolatedRunChain.isolation.protectedServiceAccount
      ) {
        throw new ProviderAuthorizationError(
          403,
          `Job must use provider serviceAccountName "${isolatedRunChain.isolation.protectedServiceAccount}"`,
        )
      }
      if (
        asString(podLabels['agents.proompteng.ai/agent-run']) !== isolatedRunChain.runName ||
        asString(podLabels['agents.proompteng.ai/agent']) !== isolatedRunChain.agentName ||
        asString(podLabels['agents.proompteng.ai/provider']) !== isolatedRunChain.isolation.providerName
      ) {
        throw new ProviderAuthorizationError(
          403,
          'Workload-isolated provider Job labels must match its owning AgentRun, Agent, and AgentProvider',
        )
      }
      return
    }
    if (!username || username.startsWith('system:')) {
      throw new ProviderAuthorizationError(
        403,
        'Service accounts may not directly create Jobs for workload-isolated providers',
      )
    }
    return
  }

  if (username === AGENTS_CONTROLLER_SA) {
    if (!runChain) {
      throw new ProviderAuthorizationError(
        403,
        'Controller-created protected provider Jobs require a verified AgentRun ownerReference',
      )
    }
    if (
      matchedByPodSpec.some((m) => m.auth.providerName !== runChain!.auth.providerName) ||
      matchedIsolatedByPodSpec.some((m) => m.isolation.providerName !== runChain!.auth.providerName)
    ) {
      throw new ProviderAuthorizationError(
        403,
        'Job mounts credentials or uses service account of a different protected provider',
      )
    }
    if (runChain.auth.protectedServiceAccount && sa !== runChain.auth.protectedServiceAccount) {
      throw new ProviderAuthorizationError(
        403,
        `Job must use provider serviceAccountName "${runChain.auth.protectedServiceAccount}"`,
      )
    }
    if (
      asString(podLabels['agents.proompteng.ai/agent-run']) !== runChain.runName ||
      asString(podLabels['agents.proompteng.ai/agent']) !== runChain.agentName ||
      asString(podLabels['agents.proompteng.ai/provider']) !== runChain.auth.providerName
    ) {
      throw new ProviderAuthorizationError(
        403,
        'Protected provider Job labels must match its owning AgentRun, Agent, and AgentProvider',
      )
    }
    const receiptId =
      asString(readNested(obj, ['metadata', 'annotations', PROVIDER_AUTH_RECEIPT_ANNOTATION]))?.trim() ?? ''
    if (!receiptId) {
      throw new ProviderAuthorizationError(403, 'Protected provider Job requires a fresh Ofz launch receipt')
    }
    const swarmOwner = ownerRefs(runChain.run).find(
      (ref) => ref.apiVersion === SWARM_API_VERSION && ref.kind === 'Swarm' && ref.controller === true,
    )
    const swarmUid = asString(swarmOwner?.uid)?.trim() ?? ''
    const memberLabel = asString(readNested(runChain.run, ['metadata', 'labels', SWARM_MEMBER]))?.trim() ?? ''
    const memberName = memberLabel ? parseSwarmMemberLabel(memberLabel) : ''
    if (swarmUid && !memberName) {
      throw new ProviderAuthorizationError(403, `Invalid Swarm member label "${memberLabel}" on owning AgentRun`)
    }
    const annotatedModel = asString(
      readNested(runChain.run, ['metadata', 'annotations', PROVIDER_AUTH_MODEL_ANNOTATION]),
    )
    const paramModel = asString(readNested(runChain.run, ['spec', 'parameters', 'model']))?.trim() || undefined
    if (
      annotatedModel &&
      paramModel &&
      (canonicalizeAgyModelIdentifier(annotatedModel) ?? annotatedModel.trim()) !==
        (canonicalizeAgyModelIdentifier(paramModel) ?? paramModel)
    ) {
      throw new ProviderAuthorizationError(
        403,
        'AgentRun spec.parameters.model does not match provider-model authorization annotation',
        'ProviderAuthorizationDenied',
      )
    }
    const model = resolveEffectiveProviderModel(runChain.provider, annotatedModel ?? paramModel)

    const decision = await deps.authorizer.authorize({
      stage: AgentProviderStage.JOB_ADMISSION,
      action: 'launch',
      namespace,
      resourceName: asString(readNested(obj, ['metadata', 'name'])) || req.name || 'job',
      runName: runChain.runName,
      runUid: runChain.runUid,
      swarmUid,
      memberName,
      agentRef: runChain.agentName,
      providerResourceId: runChain.auth.resourceId,
      providerAccount: runChain.auth.account,
      model,
      leaseId: receiptId,
      dryRun: req.dryRun === true,
    })
    if (!decision.allowed) {
      throw new ProviderAuthorizationError(
        403,
        decision.reason || 'Ofz denied Job admission for protected provider',
        'ProviderAuthorizationDenied',
        decision.auditReceiptId || undefined,
      )
    }
    return
  }

  // Non-controller direct Job creation referencing protected provider credentials requires provider admin.
  for (const match of matchedByPodSpec) {
    await authorizePrincipalPermission(
      deps,
      AgentProviderStage.PROVIDER_ADMIN,
      'administer',
      namespace,
      asString(readNested(obj, ['metadata', 'name'])) || req.name || 'job',
      match.auth,
      username,
      req.dryRun === true,
    )
  }
}

const handlePodReview = async (req: AdmissionReviewRequest, namespace: string, deps: AdmissionWebhookDeps) => {
  const username = req.userInfo?.username ?? ''
  const obj = asRecord(req.object)
  if (!obj) throw new ProviderAuthorizationError(400, 'Pod admission object required')
  const podSpec = asRecord(obj.spec) ?? {}
  const sa = asString(podSpec.serviceAccountName)?.trim()
  if (isReservedControlPlaneServiceAccount(sa)) {
    const controllerOwners = ownerRefs(obj).filter((ref) => ref.controller === true)
    const validControlPlanePod = controllerOwners.some((ref) => {
      if (ref.kind === 'ReplicaSet' && ref.apiVersion === 'apps/v1') {
        const rsName = asString(ref.name) ?? ''
        const expectedPrefix =
          sa === 'agents-sa'
            ? /^agents(-controllers)?-[a-z0-9]{8,10}$/
            : sa === 'agents-swarm'
              ? /^agents-swarm-[a-z0-9]{8,10}$/
              : /^agents-provider-admission-[a-z0-9]{8,10}$/
        return (
          expectedPrefix.test(rsName) &&
          ['system:serviceaccount:kube-system:replicaset-controller', 'system:kube-controller-manager'].includes(
            username,
          )
        )
      }
      if (sa === 'agents-sa' && ref.kind === 'Job' && ref.apiVersion === 'batch/v1') {
        return (
          ['agents-smoke-run', 'agents-smoke-cleanup'].includes(asString(ref.name) ?? '') &&
          KUBE_JOB_CONTROLLERS.has(username)
        )
      }
      return false
    })
    if (!validControlPlanePod) {
      throw new ProviderAuthorizationError(403, `Control-plane service account "${sa}" is reserved`)
    }
  }

  const { protectedProviders, isolatedProviders } = await listProviderSecurityPolicies(deps.kube, namespace)
  const matched = findMatchingProtectedProvidersForPodSpec(podSpec, protectedProviders)
  const matchedIsolated = findMatchingWorkloadIsolatedProvidersForPodSpec(podSpec, isolatedProviders)
  if (matched.length === 0 && matchedIsolated.length === 0) return

  if (KUBE_JOB_CONTROLLERS.has(username)) {
    for (const match of [...matched, ...matchedIsolated]) {
      if (match.writableProtectedClaims.length > 0) {
        throw new ProviderAuthorizationError(
          403,
          `Protected provider volumes must be mounted read-only: ${match.writableProtectedClaims.join(', ')}`,
        )
      }
    }
    const jobOwner = ownerRefs(obj).find(
      (ref) => ref.apiVersion === 'batch/v1' && ref.kind === 'Job' && ref.controller === true,
    )
    const jobName = asString(jobOwner?.name)?.trim() ?? ''
    const jobUid = asString(jobOwner?.uid)?.trim() ?? ''
    if (!jobName || !jobUid) {
      throw new ProviderAuthorizationError(403, 'Protected provider Pod must be owned by a Job')
    }
    const liveJob = await deps.kube.get('job', jobName, namespace)
    if (!liveJob || asString(readNested(liveJob, ['metadata', 'uid'])) !== jobUid) {
      throw new ProviderAuthorizationError(403, 'Owning Job for protected provider Pod could not be verified')
    }
    if (matched.length > 0) {
      const receiptId = asString(
        readNested(liveJob, ['metadata', 'annotations', PROVIDER_AUTH_RECEIPT_ANNOTATION]),
      )?.trim()
      if (!receiptId) {
        throw new ProviderAuthorizationError(403, 'Owning Job lacks a verified Ofz provider launch receipt')
      }
    }
    return
  }

  if (matched.length === 0) {
    if (!username || username.startsWith('system:')) {
      throw new ProviderAuthorizationError(
        403,
        'Service accounts may not directly create Pods for workload-isolated providers',
      )
    }
    return
  }

  for (const match of matched) {
    await authorizePrincipalPermission(
      deps,
      AgentProviderStage.PROVIDER_ADMIN,
      'administer',
      namespace,
      asString(readNested(obj, ['metadata', 'name'])) || req.name || 'pod',
      match.auth,
      username,
      req.dryRun === true,
    )
  }
}

const handlePodSubresourceReview = async (
  req: AdmissionReviewRequest,
  namespace: string,
  subresource: string,
  deps: AdmissionWebhookDeps,
) => {
  const username = req.userInfo?.username ?? ''
  const podName = extractPodNameFromSubresource(subresource, req.name ?? '')
  if (!podName) {
    throw new ProviderAuthorizationError(403, 'Unable to determine target Pod for interactive access')
  }
  const pod = await deps.kube.get('pod', podName, namespace)
  if (!pod) {
    throw new ProviderAuthorizationError(403, `Target Pod "${podName}" could not be verified for interactive access`)
  }
  const podSpec = asRecord(pod.spec) ?? {}
  const sa = asString(podSpec.serviceAccountName)?.trim()
  const { protectedProviders, isolatedProviders } = await listProviderSecurityPolicies(deps.kube, namespace)
  const matched = findMatchingProtectedProvidersForPodSpec(podSpec, protectedProviders)
  const matchedIsolated = findMatchingWorkloadIsolatedProvidersForPodSpec(podSpec, isolatedProviders)

  // Also trace Pod -> Job -> AgentRun -> Agent -> AgentProvider in case a protected or isolated provider has no dedicated SA/PVC.
  const jobOwner = ownerRefs(pod).find((ref) => ref.apiVersion === 'batch/v1' && ref.kind === 'Job')
  const jobName = asString(jobOwner?.name)?.trim()
  if (jobName) {
    const job = await deps.kube.get('job', jobName, namespace)
    const runOwner = ownerRefs(job).find(
      (ref) => ref.apiVersion === 'agents.proompteng.ai/v1alpha1' && ref.kind === 'AgentRun',
    )
    const runName = asString(runOwner?.name)?.trim()
    if (runName) {
      const run = await deps.kube.get(RESOURCE_MAP.AgentRun, runName, namespace)
      const agentName = asString(readNested(run, ['spec', 'agentRef', 'name']))?.trim()
      if (agentName) {
        const chain = await resolveAgentProviderChain(deps.kube, namespace, agentName)
        if (chain.auth && !matched.some((entry) => entry.auth.providerName === chain.auth!.providerName)) {
          matched.push({ auth: chain.auth, writableProtectedClaims: [] })
        }
        if (
          chain.isolation &&
          !matchedIsolated.some((entry) => entry.isolation.providerName === chain.isolation!.providerName)
        ) {
          matchedIsolated.push({ isolation: chain.isolation, writableProtectedClaims: [] })
        }
      }
    }
  }

  if (isReservedControlPlaneServiceAccount(sa)) {
    if (protectedProviders.size === 0) {
      if (!username || username.startsWith('system:')) {
        throw new ProviderAuthorizationError(
          403,
          'Service accounts may not interactively access Agents control-plane Pods',
        )
      }
      return
    }
    for (const entry of protectedProviders.values()) {
      await authorizePrincipalPermission(
        deps,
        AgentProviderStage.PROVIDER_ADMIN,
        'administer',
        namespace,
        podName,
        entry.auth,
        username,
        req.dryRun === true,
      )
    }
    return
  }

  if (matched.length === 0 && matchedIsolated.length === 0) return

  for (const match of matched) {
    await authorizePrincipalPermission(
      deps,
      AgentProviderStage.INTERACTIVE_ACCESS,
      'interactive',
      namespace,
      podName,
      match.auth,
      username,
      req.dryRun === true,
    )
  }

  const isolatedOnly = matchedIsolated.filter(
    (entry) => !matched.some((authMatch) => authMatch.auth.providerName === entry.isolation.providerName),
  )
  if (isolatedOnly.length > 0 && (!username || username.startsWith('system:'))) {
    throw new ProviderAuthorizationError(
      403,
      `Service accounts may not interactively access Pods for workload-isolated provider "${isolatedOnly[0]!.isolation.providerName}"`,
    )
  }
}

const handleStorageCopyReview = async (
  req: AdmissionReviewRequest,
  namespace: string,
  resource: 'persistentvolumeclaims' | 'volumesnapshots',
  deps: AdmissionWebhookDeps,
) => {
  const username = req.userInfo?.username ?? ''
  const obj = asRecord(req.object)
  if (!obj) return
  const { protectedProviders, isolatedProviders } = await listProviderSecurityPolicies(deps.kube, namespace)
  const sourceClaims = new Set<string>()
  if (resource === 'persistentvolumeclaims') {
    const ds = asString(readNested(obj, ['spec', 'dataSource', 'name']))?.trim()
    const dsr = asString(readNested(obj, ['spec', 'dataSourceRef', 'name']))?.trim()
    if (ds) sourceClaims.add(ds)
    if (dsr) sourceClaims.add(dsr)
  } else {
    const pvc = asString(readNested(obj, ['spec', 'source', 'persistentVolumeClaimName']))?.trim()
    if (pvc) sourceClaims.add(pvc)
  }
  if (sourceClaims.size === 0) return
  for (const { auth } of protectedProviders.values()) {
    if (auth.protectedVolumes.some((claim) => sourceClaims.has(claim))) {
      await authorizePrincipalPermission(
        deps,
        AgentProviderStage.PROVIDER_ADMIN,
        'administer',
        namespace,
        asString(readNested(obj, ['metadata', 'name'])) || req.name || resource,
        auth,
        username,
        req.dryRun === true,
      )
    }
  }
  for (const { isolation } of isolatedProviders.values()) {
    if (protectedProviders.has(isolation.providerName)) continue
    if (isolation.protectedVolumes.some((claim) => sourceClaims.has(claim))) {
      if (!username || username.startsWith('system:')) {
        throw new ProviderAuthorizationError(
          403,
          `Service accounts may not copy or snapshot protected volumes for provider "${isolation.providerName}"`,
        )
      }
    }
  }
}

export const evaluateProviderAdmissionReview = async (
  review: AdmissionReview,
  deps: AdmissionWebhookDeps,
): Promise<AdmissionReview> => {
  const req = review.request
  if (!req || !req.uid) {
    return reviewResponse('', false, 'Invalid AdmissionReview request', 400, 'BadRequest')
  }
  try {
    const namespace = req.namespace?.trim() || asString(readNested(req.object, ['metadata', 'namespace'])) || ''
    if (!namespace) {
      return reviewResponse(req.uid, false, 'Namespace is required for provider admission', 400, 'BadRequest')
    }
    if (deps.managedNamespaces && !deps.managedNamespaces.has('*') && !deps.managedNamespaces.has(namespace)) {
      return reviewResponse(req.uid, true)
    }
    if (isGcForegroundDeletionRemoval(req) || isJobTrackingFinalizerRemoval(req)) {
      return reviewResponse(req.uid, true)
    }

    const resource = req.resource?.resource ?? ''
    const subResource = req.subResource ?? ''
    if (resource === 'pods' && INTERACTIVE_SUBRESOURCES.has(subResource)) {
      await handlePodSubresourceReview(req, namespace, subResource, deps)
      return reviewResponse(req.uid, true)
    }
    switch (resource) {
      case 'agentproviders':
        await handleAgentProviderReview(req, namespace, deps)
        return reviewResponse(req.uid, true)
      case 'agents':
        await handleAgentReview(req, namespace, deps)
        return reviewResponse(req.uid, true)
      case 'swarms':
        await handleSwarmReview(req, namespace, deps)
        return reviewResponse(req.uid, true)
      case 'agentruns':
        await handleAgentRunReview(req, namespace, deps)
        return reviewResponse(req.uid, true)
      case 'jobs':
        await handleJobReview(req, namespace, deps)
        return reviewResponse(req.uid, true)
      case 'pods':
        await handlePodReview(req, namespace, deps)
        return reviewResponse(req.uid, true)
      case 'persistentvolumeclaims':
      case 'volumesnapshots':
        await handleStorageCopyReview(req, namespace, resource, deps)
        return reviewResponse(req.uid, true)
      default:
        return reviewResponse(req.uid, false, `Unsupported admission resource "${resource}"`, 403, 'Forbidden')
    }
  } catch (error) {
    if (error instanceof ProviderAuthorizationError) {
      return reviewResponse(
        req.uid,
        false,
        error.message,
        error.status,
        error.status === 503 ? 'ServiceUnavailable' : 'Forbidden',
      )
    }
    return reviewResponse(
      req.uid,
      false,
      error instanceof Error
        ? `Provider admission failed closed: ${error.message}`
        : 'Provider admission failed closed',
      503,
      'ServiceUnavailable',
    )
  }
}

export const createProviderAdmissionHttpHandler =
  (deps: AdmissionWebhookDeps) =>
  async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/healthz') {
      return new Response('ok', { status: 200 })
    }
    if (request.method === 'GET' && pathname === '/readyz') {
      if (deps.isShuttingDown?.()) {
        return new Response('shutting down', { status: 503 })
      }
      const checkReady = deps.checkReady ?? deps.authorizer.checkReady?.bind(deps.authorizer)
      if (checkReady) {
        try {
          await checkReady()
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Provider admission webhook is not ready'
          return new Response(message, { status: 503 })
        }
      }
      return new Response('ok', { status: 200 })
    }
    if (request.method !== 'POST' || pathname !== '/validate') {
      return Response.json({ error: 'Not found' }, { status: 404 })
    }
    try {
      const raw = await readBoundedText(
        request,
        MAX_ADMISSION_BODY_BYTES,
        AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]),
      )
      const parsed = JSON.parse(raw) as AdmissionReview
      if (parsed?.apiVersion !== 'admission.k8s.io/v1' || parsed?.kind !== 'AdmissionReview') {
        return Response.json(
          reviewResponse('', false, 'Expected admission.k8s.io/v1 AdmissionReview', 400, 'BadRequest'),
          { status: 400 },
        )
      }
      const result = await evaluateProviderAdmissionReview(parsed, deps)
      return Response.json(result, {
        status: 200,
        headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
      })
    } catch (error) {
      const status = error instanceof BodyTooLargeError ? 413 : 400
      return Response.json(
        reviewResponse('', false, 'Invalid or oversized AdmissionReview payload', status, 'BadRequest'),
        { status },
      )
    }
  }

export const startProviderAdmissionServer = () => {
  const port = Number(process.env.AGENTS_PROVIDER_ADMISSION_PORT ?? '8443')
  const certPath = process.env.AGENTS_PROVIDER_ADMISSION_TLS_CERT_FILE?.trim()
  const keyPath = process.env.AGENTS_PROVIDER_ADMISSION_TLS_KEY_FILE?.trim()
  if (!certPath || !keyPath) {
    throw new Error('AGENTS_PROVIDER_ADMISSION_TLS_CERT_FILE and AGENTS_PROVIDER_ADMISSION_TLS_KEY_FILE are required')
  }
  const namespacesRaw = process.env.AGENTS_PROVIDER_ADMISSION_NAMESPACES?.trim() || 'agents'
  const managedNamespaces = new Set(
    namespacesRaw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
  const gitopsRaw = process.env.AGENTS_PROVIDER_ADMISSION_GITOPS_PRINCIPALS?.trim() || ARGOCD_CONTROLLER_SA
  const gitopsPrincipals = new Set(
    gitopsRaw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
  const authorizer = getProviderAuthorizer()
  void authorizer.checkReady?.().catch(() => undefined)
  let server: ReturnType<typeof Bun.serve>
  const shutdownController = createProviderAdmissionShutdownController({
    drainGraceMs: parseShutdownDrainMs(process.env.AGENTS_PROVIDER_ADMISSION_SHUTDOWN_DRAIN_MS),
    stopServer: (closeActiveConnections) => server.stop(closeActiveConnections),
    onStopped: () => process.exit(0),
    onError: (error) => {
      console.error('[agents] provider admission webhook failed to stop cleanly', error)
      process.exit(1)
    },
  })
  const handler = createProviderAdmissionHttpHandler({
    kube: createKubernetesClient(),
    authorizer,
    managedNamespaces,
    gitopsPrincipals,
    checkReady: authorizer.checkReady ? () => authorizer.checkReady!() : undefined,
    isShuttingDown: shutdownController.isShuttingDown,
  })
  server = Bun.serve({
    port,
    hostname: '0.0.0.0',
    maxRequestBodySize: MAX_ADMISSION_BODY_BYTES,
    tls: {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
    },
    fetch: handler,
  })
  console.info(`[agents] provider admission webhook listening on https://0.0.0.0:${server.port}`)
  const stop = () => {
    void shutdownController.shutdown()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  return server
}

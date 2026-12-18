import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import { createFleetReader, FleetReadError, inspectWorkload, type Read } from '../auto-ontology-mcp/fleet'
import { asRecord, asString, readNested } from '../server/primitives'
import { DEPLOYMENT_RECEIPT_LABEL } from './config'
import type { EligibleImageDigestEvidence } from './receipts'
import { redactSensitiveText, redactStructuredValue, sanitizeLogLines } from './redact'

const KUBERNETES_API_BASE = 'https://kubernetes.default.svc'
const SERVICEACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount'

export const FORBIDDEN_DIFF_RESOURCE_KINDS = new Set([
  'Secret',
  'ServiceAccount',
  'Role',
  'RoleBinding',
  'ClusterRole',
  'ClusterRoleBinding',
  'ValidatingAdmissionPolicy',
  'ValidatingAdmissionPolicyBinding',
  'ValidatingWebhookConfiguration',
  'MutatingWebhookConfiguration',
])

export type ArgoResourceDiffEntry = {
  group: string
  version: string
  kind: string
  namespace: string
  name: string
  status: string
  health: string | null
  requiresPruning: boolean
  syncWave: number | null
  summary: string | null
}

export type ArgoApplicationSnapshot = {
  name: string
  namespace: string
  uid: string | null
  reconciledAt: string | null
  source: {
    repoURL: string | null
    path: string | null
    targetRevision: string | null
    chart: string | null
  }
  destination: {
    namespace: string | null
    server: string | null
  }
  syncPolicy: {
    isManual: boolean
    automatedEnabled: boolean
    prune: boolean
    selfHeal: boolean
    syncOptions: string[]
  }
  sync: {
    status: string
    revision: string | null
  }
  health: {
    status: string
    message: string | null
  }
  operationState: {
    phase: string | null
    startedAt: string | null
    finishedAt: string | null
    syncRevision: string | null
    initiatedByUsername: string | null
    initiatedByAutomated: boolean
    message: string | null
  } | null
  authorizedKargoStage: { namespace: string; name: string } | null
  conditions: Array<{ type: string; message: string }>
  resources: ArgoResourceDiffEntry[]
  diffDigest: string
  outOfSyncResources: ArgoResourceDiffEntry[]
  pruningResources: ArgoResourceDiffEntry[]
  forbiddenDiffResources: ArgoResourceDiffEntry[]
}

export type KargoFreightSnapshot = {
  name: string
  namespace: string
  alias: string | null
  createdAt: string | null
  origin: { kind: string | null; name: string | null }
  images: EligibleImageDigestEvidence[]
  commits: Array<{ id: string; branch: string | null; repoURL: string | null }>
  verifiedInStages: string[]
}

export type KargoPromotionSnapshot = {
  name: string
  namespace: string
  uid: string | null
  stage: string
  freight: string
  phase: string
  message: string | null
  createdAt: string | null
  startedAt: string | null
  finishedAt: string | null
  sourceCommit: string | null
  generatedBranch: string | null
  generatedCommit: string | null
  receiptLabel: string | null
}

export type KargoStageSnapshot = {
  name: string
  namespace: string
  uid: string | null
  phase: string | null
  health: string | null
  message: string | null
  currentFreightNames: string[]
  lastPromotion: {
    name: string | null
    freight: string | null
    phase: string | null
    finishedAt: string | null
    message: string | null
  } | null
  promotionTemplateSteps: unknown[]
  promotionVars: unknown[]
  raw: Record<string, unknown>
}

export type ScopedWorkloadEvent = {
  type: string
  reason: string
  message: string
  count: number
  lastTimestamp: string | null
}

export type ScopedPodLogSample = {
  pod: string
  podUid: string
  container: string
  lines: string[]
  truncated: boolean
  observedAt: string
}

export type TriggerArgoSyncInput = {
  application: string
  argoNamespace: string
  revision: string
  syncOptions: readonly string[]
  initiatedBy: string
  receiptId: string
  agentRunUid: string
}

export type DeliveryBackend = {
  getArgoApplication: (
    application: string,
    argoNamespace: string,
    signal: AbortSignal,
  ) => Promise<ArgoApplicationSnapshot>
  triggerArgoSync: (
    input: TriggerArgoSyncInput,
    signal: AbortSignal,
  ) => Promise<{ acceptedAt: string; resourceVersion: string | null }>
  getKargoStage: (namespace: string, name: string, signal: AbortSignal) => Promise<KargoStageSnapshot>
  getKargoFreight: (namespace: string, name: string, signal: AbortSignal) => Promise<KargoFreightSnapshot>
  listKargoFreights: (namespace: string, signal: AbortSignal) => Promise<KargoFreightSnapshot[]>
  listKargoPromotions: (namespace: string, stageName: string, signal: AbortSignal) => Promise<KargoPromotionSnapshot[]>
  getKargoPromotion: (namespace: string, name: string, signal: AbortSignal) => Promise<KargoPromotionSnapshot | null>
  createKargoPromotion: (
    namespace: string,
    manifest: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ created: boolean; promotion: KargoPromotionSnapshot }>
  inspectWorkload: (
    args: {
      resource: 'deployments' | 'statefulsets' | 'daemonsets' | 'pods' | 'rollouts'
      namespace: string
      name: string
      uid?: string
    },
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  listWorkloadEvents: (
    namespace: string,
    involvedObjectName: string,
    involvedObjectUid: string | undefined,
    signal: AbortSignal,
  ) => Promise<ScopedWorkloadEvent[]>
  samplePodLogs: (
    input: {
      namespace: string
      pod: string
      podUid: string
      container: string
      tailLines: number
      sinceSeconds?: number
    },
    signal: AbortSignal,
  ) => Promise<ScopedPodLogSample>
  ping: (signal: AbortSignal) => Promise<void>
}

export class DeliveryBackendError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'DeliveryBackendError'
  }
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const parseAuthorizedStage = (value: string | null): { namespace: string; name: string } | null => {
  if (!value) return null
  const parts = value.split(':')
  if (parts.length !== 2 || !parts[0]?.trim() || !parts[1]?.trim()) return null
  return { namespace: parts[0].trim(), name: parts[1].trim() }
}

export const computeArgoDiffDigest = (
  application: string,
  targetRevision: string | null,
  resources: readonly ArgoResourceDiffEntry[],
  managedSummaries?: ReadonlyMap<string, string>,
): string => {
  const canonical = resources
    .map((resource) => {
      const key = `${resource.group}/${resource.kind}:${resource.namespace}/${resource.name}`
      return {
        key,
        status: resource.status,
        requiresPruning: resource.requiresPruning,
        syncWave: resource.syncWave,
        managedSummary: managedSummaries?.get(key) ?? null,
      }
    })
    .sort((left, right) => left.key.localeCompare(right.key))
  return createHash('sha256')
    .update(JSON.stringify({ application, targetRevision, resources: canonical }))
    .digest('hex')
}

export const projectArgoApplication = (
  raw: Record<string, unknown>,
  managedSummaries?: ReadonlyMap<string, string>,
): ArgoApplicationSnapshot => {
  const meta = asRecord(raw.metadata) ?? {}
  const spec = asRecord(raw.spec) ?? {}
  const status = asRecord(raw.status) ?? {}
  const name = asString(meta.name) ?? ''
  const namespace = asString(meta.namespace) ?? 'argocd'
  const syncPolicy = asRecord(spec.syncPolicy)
  const automated = asRecord(syncPolicy?.automated)
  const automatedEnabled = Boolean(automated && automated.enabled !== false)
  const syncOptions = list(syncPolicy?.syncOptions).filter((entry): entry is string => typeof entry === 'string')

  const resources: ArgoResourceDiffEntry[] = list(status.resources).map((entry) => {
    const rec = asRecord(entry) ?? {}
    const group = asString(rec.group) ?? ''
    const version = asString(rec.version) ?? ''
    const kind = asString(rec.kind) ?? ''
    const resNamespace = asString(rec.namespace) ?? ''
    const resName = asString(rec.name) ?? ''
    const key = `${group}/${kind}:${resNamespace}/${resName}`
    const summary = managedSummaries?.get(key) ?? null
    const syncWaveRaw = rec.syncWave
    const syncWave =
      typeof syncWaveRaw === 'number'
        ? syncWaveRaw
        : typeof syncWaveRaw === 'string' && /^-?\d+$/.test(syncWaveRaw)
          ? Number(syncWaveRaw)
          : null
    return {
      group,
      version,
      kind,
      namespace: resNamespace,
      name: resName,
      status: asString(rec.status) ?? 'Unknown',
      health: asString(readNested(rec, ['health', 'status'])) ?? null,
      requiresPruning: rec.requiresPruning === true,
      syncWave,
      summary: kind === 'Secret' ? '[REDACTED Secret resource]' : summary ? redactSensitiveText(summary, 300) : null,
    }
  })

  const outOfSyncResources = resources.filter((entry) => entry.status !== 'Synced')
  const pruningResources = resources.filter((entry) => entry.requiresPruning)
  const forbiddenDiffResources = outOfSyncResources.filter((entry) => FORBIDDEN_DIFF_RESOURCE_KINDS.has(entry.kind))
  const targetRevision = asString(readNested(spec, ['source', 'targetRevision'])) ?? null
  const diffDigest = computeArgoDiffDigest(name, targetRevision, resources, managedSummaries)

  const opState = asRecord(status.operationState)
  const opSync = asRecord(readNested(opState, ['operation', 'sync']))
  const opInitiated = asRecord(readNested(opState, ['operation', 'initiatedBy']))

  return {
    name,
    namespace,
    uid: asString(meta.uid) ?? null,
    reconciledAt: asString(status.reconciledAt) ?? null,
    source: {
      repoURL: asString(readNested(spec, ['source', 'repoURL'])) ?? null,
      path: asString(readNested(spec, ['source', 'path'])) ?? null,
      targetRevision,
      chart: asString(readNested(spec, ['source', 'chart'])) ?? null,
    },
    destination: {
      namespace: asString(readNested(spec, ['destination', 'namespace'])) ?? null,
      server: asString(readNested(spec, ['destination', 'server'])) ?? null,
    },
    syncPolicy: {
      isManual: !automatedEnabled,
      automatedEnabled,
      prune: automated?.prune === true,
      selfHeal: automated?.selfHeal === true,
      syncOptions,
    },
    sync: {
      status: asString(readNested(status, ['sync', 'status'])) ?? 'Unknown',
      revision: asString(readNested(status, ['sync', 'revision'])) ?? null,
    },
    health: {
      status: asString(readNested(status, ['health', 'status'])) ?? 'Unknown',
      message: asString(readNested(status, ['health', 'message']))
        ? redactSensitiveText(asString(readNested(status, ['health', 'message']))!, 400)
        : null,
    },
    operationState: opState
      ? {
          phase: asString(opState.phase) ?? null,
          startedAt: asString(opState.startedAt) ?? null,
          finishedAt: asString(opState.finishedAt) ?? null,
          syncRevision: asString(readNested(opState, ['syncResult', 'revision'])) ?? asString(opSync?.revision) ?? null,
          initiatedByUsername: asString(opInitiated?.username) ?? null,
          initiatedByAutomated: opInitiated?.automated === true,
          message: asString(opState.message) ? redactSensitiveText(asString(opState.message)!, 400) : null,
        }
      : null,
    authorizedKargoStage: parseAuthorizedStage(
      asString(readNested(meta, ['annotations', 'kargo.akuity.io/authorized-stage'])) ?? null,
    ),
    conditions: list(status.conditions).map((cond) => ({
      type: asString(readNested(cond, ['type'])) ?? 'Unknown',
      message: redactSensitiveText(asString(readNested(cond, ['message'])) ?? '', 300),
    })),
    resources,
    diffDigest,
    outOfSyncResources,
    pruningResources,
    forbiddenDiffResources,
  }
}

export const projectKargoFreight = (raw: Record<string, unknown>): KargoFreightSnapshot => {
  const meta = asRecord(raw.metadata) ?? {}
  const status = asRecord(raw.status) ?? {}
  const verifiedIn = asRecord(status.verifiedIn) ?? {}
  const images: EligibleImageDigestEvidence[] = list(raw.images).flatMap((image) => {
    const rec = asRecord(image)
    const repoURL = asString(rec?.repoURL)
    const digest = asString(rec?.digest)
    if (!repoURL || !digest) return []
    const annotations = asRecord(rec?.annotations) ?? {}
    return [
      {
        repoURL,
        tag: asString(rec?.tag) ?? undefined,
        digest,
        sourceRevision: asString(annotations['org.opencontainers.image.revision']) ?? undefined,
        githubRunId: asString(annotations['ai.proompteng.github-actions-run-id']) ?? undefined,
        buildConclusion: asString(annotations['ai.proompteng.github-actions-build-conclusion']) ?? undefined,
      },
    ]
  })
  const commits = list(raw.commits).flatMap((commit) => {
    const rec = asRecord(commit)
    const id = asString(rec?.id)
    if (!id) return []
    return [{ id, branch: asString(rec?.branch) ?? null, repoURL: asString(rec?.repoURL) ?? null }]
  })
  return {
    name: asString(meta.name) ?? '',
    namespace: asString(meta.namespace) ?? '',
    alias: asString(raw.alias) ?? asString(readNested(meta, ['labels', 'kargo.akuity.io/alias'])) ?? null,
    createdAt: asString(meta.creationTimestamp) ?? null,
    origin: {
      kind: asString(readNested(raw, ['origin', 'kind'])) ?? null,
      name: asString(readNested(raw, ['origin', 'name'])) ?? null,
    },
    images,
    commits,
    verifiedInStages: Object.keys(verifiedIn).sort(),
  }
}

export const projectKargoPromotion = (raw: Record<string, unknown>): KargoPromotionSnapshot => {
  const meta = asRecord(raw.metadata) ?? {}
  const spec = asRecord(raw.spec) ?? {}
  const status = asRecord(raw.status) ?? {}
  const state = asRecord(status.state) ?? {}
  const push = asRecord(state.push)
  const commit = asRecord(state.commit)
  let sourceCommit: string | null = null
  for (const entry of Object.values(state)) {
    const rec = asRecord(entry)
    const commits = asRecord(rec?.commits)
    const src = asString(commits?.['./src'])
    if (src && /^[0-9a-f]{40}$/.test(src)) {
      sourceCommit = src
      break
    }
  }
  return {
    name: asString(meta.name) ?? '',
    namespace: asString(meta.namespace) ?? '',
    uid: asString(meta.uid) ?? null,
    stage: asString(spec.stage) ?? '',
    freight: asString(spec.freight) ?? '',
    phase: asString(status.phase) ?? 'Pending',
    message: asString(status.message) ? redactSensitiveText(asString(status.message)!, 400) : null,
    createdAt: asString(meta.creationTimestamp) ?? null,
    startedAt: asString(status.startedAt) ?? null,
    finishedAt: asString(status.finishedAt) ?? null,
    sourceCommit,
    generatedBranch: asString(push?.branch) ?? null,
    generatedCommit: asString(push?.commit) ?? asString(commit?.commit) ?? null,
    receiptLabel: asString(readNested(meta, ['labels', DEPLOYMENT_RECEIPT_LABEL])) ?? null,
  }
}

export const projectKargoStage = (raw: Record<string, unknown>): KargoStageSnapshot => {
  const meta = asRecord(raw.metadata) ?? {}
  const spec = asRecord(raw.spec) ?? {}
  const status = asRecord(raw.status) ?? {}
  const [latestCollection] = list(status.freightHistory)
  const items = Object.values(asRecord(readNested(latestCollection, ['items'])) ?? {})
  const currentFreightNames = [
    ...new Set(
      items.map((item) => asString(readNested(item, ['name']))).filter((name): name is string => Boolean(name)),
    ),
  ]
  const lastPromotionRaw = asRecord(status.lastPromotion)
  const lastPromotion = lastPromotionRaw
    ? {
        name: asString(lastPromotionRaw.name) ?? null,
        freight: asString(readNested(lastPromotionRaw, ['freight', 'name'])) ?? null,
        phase: asString(readNested(lastPromotionRaw, ['status', 'phase'])) ?? null,
        finishedAt: asString(lastPromotionRaw.finishedAt) ?? null,
        message: asString(readNested(lastPromotionRaw, ['status', 'message']))
          ? redactSensitiveText(asString(readNested(lastPromotionRaw, ['status', 'message']))!, 400)
          : null,
      }
    : null
  const steps = list(readNested(spec, ['promotionTemplate', 'spec', 'steps']))
  const vars = list(spec.vars)
  return {
    name: asString(meta.name) ?? '',
    namespace: asString(meta.namespace) ?? '',
    uid: asString(meta.uid) ?? null,
    phase: asString(status.phase) ?? null,
    health: asString(readNested(status, ['health', 'status'])) ?? null,
    message: asString(status.message) ? redactSensitiveText(asString(status.message)!, 400) : null,
    currentFreightNames,
    lastPromotion,
    promotionTemplateSteps: steps,
    promotionVars: vars,
    raw,
  }
}

export const buildDeterministicRetryPromotionName = (stage: string, receiptId: string): string => {
  const shortHash = createHash('sha256').update(`${stage}:${receiptId}`).digest('hex').slice(0, 12)
  const prefix = stage
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .slice(0, 32)
  return `${prefix}.retry.${shortHash}`
}

export const buildKargoRetryPromotionManifest = (input: {
  stage: KargoStageSnapshot
  freightName: string
  failedPromotionName: string
  receiptId: string
  agentRunUid: string
}): Record<string, unknown> => {
  const name = buildDeterministicRetryPromotionName(input.stage.name, input.receiptId)
  return {
    apiVersion: 'kargo.akuity.io/v1alpha1',
    kind: 'Promotion',
    metadata: {
      name,
      namespace: input.stage.namespace,
      labels: {
        'kargo.akuity.io/stage': input.stage.name,
        [DEPLOYMENT_RECEIPT_LABEL]: input.receiptId,
      },
      annotations: {
        'kargo.akuity.io/stage': input.stage.name,
        'agents.proompteng.ai/agent-run-uid': input.agentRunUid,
        'agents.proompteng.ai/retried-promotion': input.failedPromotionName,
      },
      ...(input.stage.uid
        ? {
            ownerReferences: [
              {
                apiVersion: 'kargo.akuity.io/v1alpha1',
                kind: 'Stage',
                name: input.stage.name,
                uid: input.stage.uid,
                controller: true,
                blockOwnerDeletion: true,
              },
            ],
          }
        : {}),
    },
    spec: {
      stage: input.stage.name,
      freight: input.freightName,
      ...(input.stage.promotionVars.length > 0 ? { vars: input.stage.promotionVars } : {}),
      steps: input.stage.promotionTemplateSteps,
    },
  }
}

const mapFleetError = (error: unknown): DeliveryBackendError => {
  if (error instanceof DeliveryBackendError) return error
  if (error instanceof FleetReadError) return new DeliveryBackendError(error.code, error.message)
  return new DeliveryBackendError(
    'delivery_backend_error',
    redactSensitiveText(error instanceof Error ? error.message : 'Delivery backend request failed', 300),
  )
}

export const createKubernetesDeliveryBackend = (
  options: {
    fleetRead?: Read
    fetchImpl?: (url: URL, init: RequestInit) => Promise<Response>
    kubeApiBaseUrl?: string
    argocdApi?: { apiUrl: URL; tokenPath?: string }
  } = {},
): DeliveryBackend => {
  const fetchImpl = options.fetchImpl ?? fetch
  const fleetRead = options.fleetRead ?? createFleetReader(fetchImpl)
  const kubeBase = options.kubeApiBaseUrl ?? KUBERNETES_API_BASE

  const kubeRequest = async (
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    signal: AbortSignal,
    body?: Record<string, unknown>,
    contentType = 'application/json',
  ): Promise<{ status: number; data: Record<string, unknown> }> => {
    const deadline = AbortSignal.timeout(10_000)
    const combined = AbortSignal.any([signal, deadline])
    const [token, ca] = await Promise.all([
      readFile(`${SERVICEACCOUNT_DIR}/token`, 'utf8'),
      readFile(`${SERVICEACCOUNT_DIR}/ca.crt`, 'utf8'),
    ])
    const response = await fetchImpl(new URL(path, kubeBase), {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token.trim()}`,
        accept: 'application/json',
        ...(body ? { 'content-type': contentType } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      tls: { ca },
      signal: combined,
    } as RequestInit)
    const text = await readBoundedText(response, 2 * 1024 * 1024, combined)
    const parsed = text.trim() ? (asRecord(JSON.parse(text)) ?? {}) : {}
    return { status: response.status, data: parsed }
  }

  const readArgoManagedSummaries = async (
    application: string,
    signal: AbortSignal,
  ): Promise<Map<string, string> | undefined> => {
    if (!options.argocdApi) return undefined
    try {
      const token = options.argocdApi.tokenPath
        ? (await readFile(options.argocdApi.tokenPath, 'utf8')).trim()
        : undefined
      const deadline = AbortSignal.timeout(8_000)
      const combined = AbortSignal.any([signal, deadline])
      const url = new URL(
        `/api/v1/applications/${encodeURIComponent(application)}/managed-resources`,
        options.argocdApi.apiUrl,
      )
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: combined,
      })
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return undefined
      }
      const parsed = asRecord(JSON.parse(await readBoundedText(response, 2 * 1024 * 1024, combined)))
      const items = list(parsed?.items)
      const summaries = new Map<string, string>()
      for (const item of items) {
        const rec = asRecord(item)
        if (!rec) continue
        const group = asString(rec.group) ?? ''
        const kind = asString(rec.kind) ?? ''
        const namespace = asString(rec.namespace) ?? ''
        const name = asString(rec.name) ?? ''
        const key = `${group}/${kind}:${namespace}/${name}`
        if (kind === 'Secret') {
          summaries.set(key, '[REDACTED Secret diff]')
          continue
        }
        const live = asString(rec.normalizedLiveState) ?? asString(rec.liveState) ?? ''
        const target = asString(rec.targetState) ?? ''
        if (live === target) continue
        const summaryHash = createHash('sha256').update(`${live}=>${target}`).digest('hex').slice(0, 16)
        summaries.set(key, `changed:${summaryHash}`)
      }
      return summaries
    } catch {
      return undefined
    }
  }

  return {
    getArgoApplication: async (application, argoNamespace, signal) => {
      try {
        const [raw, managed] = await Promise.all([
          fleetRead(`/apis/argoproj.io/v1alpha1/namespaces/${argoNamespace}/applications/${application}`, signal),
          readArgoManagedSummaries(application, signal),
        ])
        const rec = asRecord(raw)
        if (!rec) throw new DeliveryBackendError('argo_invalid_response', 'Argo Application response was invalid')
        return projectArgoApplication(rec, managed)
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    triggerArgoSync: async (input, signal) => {
      try {
        // Preserve manual syncPolicy: patch ONLY .operation and metadata correlation annotations,
        // with prune=false and exact reviewed revision.
        const nonDestructiveSyncOptions = input.syncOptions.filter(
          (option) => !option.toLowerCase().startsWith('prune=true'),
        )
        const patch = {
          metadata: {
            annotations: {
              'argocd.argoproj.io/refresh': 'hard',
              [DEPLOYMENT_RECEIPT_LABEL]: input.receiptId,
            },
          },
          operation: {
            initiatedBy: {
              username: input.initiatedBy,
              automated: false,
            },
            info: [
              { name: 'deploymentReceiptId', value: input.receiptId },
              { name: 'agentRunUid', value: input.agentRunUid },
            ],
            sync: {
              revision: input.revision,
              prune: false,
              syncOptions: nonDestructiveSyncOptions,
            },
          },
        }
        const { status, data } = await kubeRequest(
          'PATCH',
          `/apis/argoproj.io/v1alpha1/namespaces/${input.argoNamespace}/applications/${input.application}`,
          signal,
          patch,
          'application/merge-patch+json',
        )
        if (status < 200 || status >= 300) {
          throw new DeliveryBackendError(
            status === 403 ? 'argo_sync_forbidden' : 'argo_sync_failed',
            `Argo Application sync patch returned HTTP ${status}`,
            status,
          )
        }
        return {
          acceptedAt: new Date().toISOString(),
          resourceVersion: asString(readNested(data, ['metadata', 'resourceVersion'])) ?? null,
        }
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    getKargoStage: async (namespace, name, signal) => {
      try {
        const raw = asRecord(
          await fleetRead(`/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/stages/${name}`, signal),
        )
        if (!raw) throw new DeliveryBackendError('kargo_invalid_response', 'Kargo Stage response was invalid')
        return projectKargoStage(raw)
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    getKargoFreight: async (namespace, name, signal) => {
      try {
        const raw = asRecord(
          await fleetRead(`/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/freights/${name}`, signal),
        )
        if (!raw) throw new DeliveryBackendError('kargo_invalid_response', 'Kargo Freight response was invalid')
        return projectKargoFreight(raw)
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    listKargoFreights: async (namespace, signal) => {
      try {
        const page = asRecord(
          await fleetRead(`/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/freights?limit=50`, signal),
        )
        return list(page?.items)
          .map(asRecord)
          .filter((entry): entry is Record<string, unknown> => entry !== null)
          .map(projectKargoFreight)
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    listKargoPromotions: async (namespace, stageName, signal) => {
      try {
        const query = new URLSearchParams({ limit: '50', labelSelector: `kargo.akuity.io/stage=${stageName}` })
        const page = asRecord(
          await fleetRead(`/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/promotions?${query}`, signal),
        )
        return list(page?.items)
          .map(asRecord)
          .filter((entry): entry is Record<string, unknown> => entry !== null)
          .map(projectKargoPromotion)
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    getKargoPromotion: async (namespace, name, signal) => {
      try {
        const raw = asRecord(
          await fleetRead(`/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/promotions/${name}`, signal),
        )
        return raw ? projectKargoPromotion(raw) : null
      } catch (error) {
        if (error instanceof FleetReadError && error.code === 'fleet_not_found') return null
        throw mapFleetError(error)
      }
    },
    createKargoPromotion: async (namespace, manifest, signal) => {
      try {
        const { status, data } = await kubeRequest(
          'POST',
          `/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/promotions`,
          signal,
          manifest,
        )
        if (status === 409) {
          const name = asString(readNested(manifest, ['metadata', 'name']))
          if (!name) throw new DeliveryBackendError('kargo_promotion_conflict', 'Promotion already exists', 409)
          const existing = asRecord(
            await fleetRead(`/apis/kargo.akuity.io/v1alpha1/namespaces/${namespace}/promotions/${name}`, signal),
          )
          if (!existing)
            throw new DeliveryBackendError('kargo_promotion_conflict', 'Promotion conflict could not be read', 409)
          return { created: false, promotion: projectKargoPromotion(existing) }
        }
        if (status < 200 || status >= 300) {
          throw new DeliveryBackendError(
            status === 403 ? 'kargo_retry_forbidden' : 'kargo_retry_failed',
            `Kargo Promotion create returned HTTP ${status}`,
            status,
          )
        }
        return { created: true, promotion: projectKargoPromotion(data) }
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    inspectWorkload: async (args, signal) => {
      try {
        const result = await inspectWorkload(args, fleetRead, signal)
        return (redactStructuredValue(result) as Record<string, unknown>) ?? {}
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    listWorkloadEvents: async (namespace, involvedObjectName, involvedObjectUid, signal) => {
      try {
        const selectorParts = [`involvedObject.name=${involvedObjectName}`]
        if (involvedObjectUid) selectorParts.push(`involvedObject.uid=${involvedObjectUid}`)
        const query = new URLSearchParams({ fieldSelector: selectorParts.join(','), limit: '25' })
        const page = asRecord(await fleetRead(`/api/v1/namespaces/${namespace}/events?${query}`, signal))
        return list(page?.items)
          .slice(0, 25)
          .map((item) => {
            const rec = asRecord(item) ?? {}
            return {
              type: asString(rec.type) ?? 'Normal',
              reason: asString(rec.reason) ?? 'Unknown',
              message: redactSensitiveText(asString(rec.message) ?? '', 300),
              count: typeof rec.count === 'number' ? rec.count : 1,
              lastTimestamp: asString(rec.lastTimestamp) ?? asString(rec.eventTime) ?? null,
            }
          })
      } catch (error) {
        throw mapFleetError(error)
      }
    },
    samplePodLogs: async ({ namespace, pod, podUid, container, tailLines, sinceSeconds }, signal) => {
      try {
        const boundedTail = Math.max(1, Math.min(tailLines, 50))
        const readContainerId = async () => {
          const obj = asRecord(await fleetRead(`/api/v1/namespaces/${namespace}/pods/${pod}`, signal))
          if (!obj || readNested(obj, ['metadata', 'uid']) !== podUid) {
            throw new DeliveryBackendError('pod_uid_mismatch', 'Pod UID does not match observed workload Pod')
          }
          const statuses = [
            ...list(readNested(obj, ['status', 'containerStatuses'])),
            ...list(readNested(obj, ['status', 'initContainerStatuses'])),
          ]
          const matched = statuses.find((entry) => readNested(entry, ['name']) === container)
          return asString(readNested(matched, ['containerID']))
        }
        const expectedContainerId = await readContainerId()
        if (!expectedContainerId) {
          throw new DeliveryBackendError('container_unavailable', 'Requested container has no active containerID')
        }
        const query = new URLSearchParams({
          container,
          tailLines: String(boundedTail),
          limitBytes: String(16 * 1024),
          timestamps: 'true',
          ...(sinceSeconds ? { sinceSeconds: String(Math.max(1, Math.min(sinceSeconds, 3600))) } : {}),
        })
        const raw = await fleetRead(`/api/v1/namespaces/${namespace}/pods/${pod}/log?${query}`, signal, 'text')
        if (typeof raw !== 'string') {
          throw new DeliveryBackendError('log_invalid_response', 'Pod log response was not text')
        }
        if ((await readContainerId()) !== expectedContainerId) {
          throw new DeliveryBackendError('container_changed', 'Container restarted while sampling logs')
        }
        const lines = sanitizeLogLines(raw, boundedTail, 512)
        return {
          pod,
          podUid,
          container,
          lines,
          truncated: raw.length >= 16 * 1024 || lines.length >= boundedTail,
          observedAt: new Date().toISOString(),
        }
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          throw new DeliveryBackendError('log_response_too_large', 'Pod log sample exceeded size limit')
        }
        throw mapFleetError(error)
      }
    },
    ping: async (signal) => {
      try {
        await fleetRead('/api/v1/namespaces?limit=1', signal)
      } catch (error) {
        if (error instanceof FleetReadError && error.code === 'fleet_access_denied') return
        throw mapFleetError(error)
      }
    },
  }
}

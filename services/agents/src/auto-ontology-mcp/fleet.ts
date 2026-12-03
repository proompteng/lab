import { z } from 'zod'

import { asRecord, asString, readNested } from '../server/primitives'
import { BodyTooLargeError, readBoundedText } from './body'
import { defineToolFor, describeTools } from './contract'

const kubernetes = 'https://kubernetes.default.svc'
const projection = '/var/run/secrets/kubernetes.io/serviceaccount'
const namespaceName = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
const resourceName = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/)

const sources = {
  namespaces: { api: '/api/v1', cluster: true },
  nodes: { api: '/api/v1', cluster: true },
  pods: { api: '/api/v1' },
  services: { api: '/api/v1' },
  endpointslices: { api: '/apis/discovery.k8s.io/v1' },
  persistentvolumeclaims: { api: '/api/v1' },
  persistentvolumes: { api: '/api/v1', cluster: true },
  volumesnapshots: { api: '/apis/snapshot.storage.k8s.io/v1' },
  deployments: { api: '/apis/apps/v1' },
  replicasets: { api: '/apis/apps/v1' },
  statefulsets: { api: '/apis/apps/v1' },
  daemonsets: { api: '/apis/apps/v1' },
  jobs: { api: '/apis/batch/v1' },
  cronjobs: { api: '/apis/batch/v1' },
  applications: { api: '/apis/argoproj.io/v1alpha1' },
  rollouts: { api: '/apis/argoproj.io/v1alpha1' },
  workflows: { api: '/apis/argoproj.io/v1alpha1' },
  stages: { api: '/apis/kargo.akuity.io/v1alpha1' },
  freights: { api: '/apis/kargo.akuity.io/v1alpha1' },
  promotions: { api: '/apis/kargo.akuity.io/v1alpha1' },
  postgres_clusters: { api: '/apis/postgresql.cnpg.io/v1', plural: 'clusters' },
  postgres_backups: { api: '/apis/postgresql.cnpg.io/v1', plural: 'backups' },
  postgres_scheduled_backups: { api: '/apis/postgresql.cnpg.io/v1', plural: 'scheduledbackups' },
  cephclusters: { api: '/apis/ceph.rook.io/v1' },
  cephblockpools: { api: '/apis/ceph.rook.io/v1' },
  cephfilesystems: { api: '/apis/ceph.rook.io/v1' },
  cephobjectstores: { api: '/apis/ceph.rook.io/v1' },
  clickhouseinstallations: { api: '/apis/clickhouse.altinity.com/v1' },
  flinkdeployments: { api: '/apis/flink.apache.org/v1beta1' },
  restatedeployments: { api: '/apis/restate.dev/v1beta1' },
  kafkas: { api: '/apis/kafka.strimzi.io/v1' },
  kafkatopics: { api: '/apis/kafka.strimzi.io/v1' },
  kafkaconnects: { api: '/apis/kafka.strimzi.io/v1' },
  jetstream_streams: { api: '/apis/jetstream.nats.io/v1beta2', plural: 'streams' },
  jetstream_consumers: { api: '/apis/jetstream.nats.io/v1beta2', plural: 'consumers' },
  knative_services: { api: '/apis/serving.knative.dev/v1', plural: 'services' },
  brokers: { api: '/apis/eventing.knative.dev/v1' },
  triggers: { api: '/apis/eventing.knative.dev/v1' },
  ingresses: { api: '/apis/networking.k8s.io/v1' },
  externalsecrets: { api: '/apis/external-secrets.io/v1' },
  certificates: { api: '/apis/cert-manager.io/v1' },
  virtualmachines: { api: '/apis/kubevirt.io/v1' },
  virtualmachineinstances: { api: '/apis/kubevirt.io/v1' },
} satisfies Record<string, { api: string; cluster?: boolean; plural?: string }>

type Resource = keyof typeof sources

const list = (value: unknown) => (Array.isArray(value) ? value : [])
const fields = (value: unknown, keys: readonly string[]) => {
  const record = asRecord(value)
  return Object.fromEntries(
    keys.flatMap((key) => {
      const field = record?.[key]
      return typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean' ? [[key, field]] : []
    }),
  )
}

const releaseImage = (image: unknown) => ({
  ...fields(image, ['repoURL', 'tag', 'digest']),
  ...fields(readNested(image, ['annotations']), [
    'org.opencontainers.image.revision',
    'ai.proompteng.github-actions-run-id',
    'ai.proompteng.github-actions-build-conclusion',
  ]),
})

const requestedImages = (resource: Record<string, unknown>) => {
  const podSpec =
    readNested(resource, ['spec', 'template', 'spec']) ??
    readNested(resource, ['spec', 'jobTemplate', 'spec', 'template', 'spec']) ??
    resource.spec
  return list(readNested(podSpec, ['containers'])).map((container) => fields(container, ['name', 'image']))
}

const summarize = (source: Resource, value: unknown) => {
  const resource = z.record(z.string(), z.unknown()).parse(value)
  const meta = asRecord(resource.metadata)
  if (!asString(meta?.name)) throw new Error('Missing Kubernetes resource name')
  const status = asRecord(resource.status) ?? {}
  const spec = asRecord(resource.spec) ?? {}
  const tracking = fields(meta?.annotations, ['argocd.argoproj.io/tracking-id'])
  const labels = fields(meta?.labels, [
    'app.kubernetes.io/name',
    'app.kubernetes.io/instance',
    'app.kubernetes.io/component',
    'kubernetes.io/service-name',
  ])
  const summary = {
    identity: fields(meta, ['namespace', 'name', 'uid', 'generation', 'creationTimestamp', 'deletionTimestamp']),
    owners: list(meta?.ownerReferences).map((owner) => fields(owner, ['kind', 'name', 'uid', 'controller'])),
    tracking,
    labels,
    status: fields(status, [
      'phase',
      'observedGeneration',
      'replicas',
      'readyReplicas',
      'availableReplicas',
      'updatedReplicas',
      'numberReady',
      'desiredNumberScheduled',
      'readyInstances',
      'instances',
      'active',
      'succeeded',
      'failed',
      'currentRevision',
      'updateRevision',
      'lastSuccessfulTime',
      'lastScheduleTime',
      'startedAt',
      'stoppedAt',
    ]),
    conditions: list(status.conditions).map((condition) =>
      fields(condition, ['type', 'status', 'reason', 'lastTransitionTime', 'observedGeneration']),
    ),
  }
  switch (source) {
    case 'pods':
      return {
        ...summary,
        placement: fields(spec, ['nodeName']),
        containers: list(status.containerStatuses).map((container) =>
          fields(container, ['name', 'image', 'imageID', 'ready', 'restartCount']),
        ),
      }
    case 'deployments':
    case 'replicasets':
    case 'statefulsets':
    case 'daemonsets':
    case 'rollouts':
    case 'jobs':
    case 'cronjobs':
      return {
        ...summary,
        images: requestedImages(resource),
        desired: fields(spec, ['replicas', 'suspend', 'schedule']),
      }
    case 'services':
      return {
        ...summary,
        service: fields(spec, ['type']),
        selector: Object.keys(asRecord(spec.selector) ?? {}),
        ports: list(spec.ports).map((port) => fields(port, ['name', 'port', 'targetPort', 'protocol'])),
      }
    case 'endpointslices':
      return {
        ...summary,
        endpoints: list(resource.endpoints).map((endpoint) => ({
          target: fields(readNested(endpoint, ['targetRef']), ['namespace', 'kind', 'name', 'uid']),
          conditions: fields(readNested(endpoint, ['conditions']), ['ready', 'serving', 'terminating']),
        })),
      }
    case 'applications':
      return {
        ...summary,
        target: fields(spec.destination, ['namespace']),
        source: fields(spec.source, ['path', 'targetRevision', 'chart']),
        sync: fields(status.sync, ['status', 'revision']),
        applied: fields(readNested(status, ['operationState', 'syncResult']), ['revision']),
        operation: fields(status.operationState, ['phase', 'finishedAt']),
        health: fields(status.health, ['status']),
        resources: list(status.resources)
          .filter((resource) => {
            const entry = asRecord(resource)
            return ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Service', 'Rollout'].includes(
              asString(entry?.kind) ?? '',
            )
          })
          .map((resource) => fields(resource, ['kind', 'namespace', 'name', 'status'])),
      }
    case 'stages':
      return {
        ...summary,
        freight: fields(status, ['freightSummary']),
        promotion: fields(status.lastPromotion, ['name', 'finishedAt']),
      }
    case 'freights':
      return {
        ...summary,
        images: list(resource.images).map(releaseImage),
        commits: list(resource.commits).map((commit) => fields(commit, ['id', 'branch'])),
      }
    case 'promotions':
      return { ...summary, release: fields(spec, ['stage', 'freight']) }
    case 'postgres_clusters':
      return {
        ...summary,
        storage: fields(spec.storage, ['storageClass', 'size']),
        postgres: fields(status, ['currentPrimary', 'lastSuccessfulBackup', 'lastFailedBackup']),
      }
    case 'postgres_backups':
    case 'postgres_scheduled_backups':
      return { ...summary, cluster: fields(spec.cluster, ['name']), schedule: fields(spec, ['schedule', 'suspend']) }
    case 'cephclusters':
      return {
        ...summary,
        ceph: fields(status.ceph, ['health', 'lastChecked']),
        capacity: fields(readNested(status, ['ceph', 'capacity']), [
          'bytesTotal',
          'bytesUsed',
          'bytesAvailable',
          'lastUpdated',
        ]),
      }
    case 'persistentvolumeclaims':
      return { ...summary, volume: fields(spec, ['storageClassName', 'volumeName']) }
    case 'persistentvolumes':
      return {
        ...summary,
        volume: fields(spec, ['storageClassName']),
        claim: fields(spec.claimRef, ['namespace', 'name', 'uid']),
      }
    case 'volumesnapshots':
      return {
        ...summary,
        volume: fields(spec.source, ['persistentVolumeClaimName']),
        snapshot: fields(status, ['readyToUse', 'creationTime', 'restoreSize']),
      }
    case 'flinkdeployments':
      return {
        ...summary,
        job: fields(status.jobStatus, ['state', 'jobId', 'startTime', 'updateTime']),
        reconciliation: fields(status.reconciliationStatus, ['state']),
      }
    case 'clickhouseinstallations':
      return { ...summary, clickhouse: fields(status, ['status', 'hosts', 'hostsCompleted', 'hostsFailed']) }
    case 'restatedeployments':
      return { ...summary, restate: fields(status, ['deploymentId', 'desiredReplicas', 'unavailableReplicas']) }
    case 'kafkas':
    case 'kafkaconnects':
      return { ...summary, kafka: fields(status, ['kafkaVersion', 'replicas']) }
    case 'kafkatopics':
      return {
        ...summary,
        topic: fields(spec, ['topicName', 'partitions', 'replicas']),
        observed: fields(status, ['topicName', 'topicId']),
      }
    case 'jetstream_streams':
    case 'jetstream_consumers':
      return { ...summary, jetstream: fields(spec, ['name', 'streamName', 'durableName', 'storage', 'replicas']) }
    case 'knative_services':
      return { ...summary, revision: fields(status, ['latestReadyRevisionName', 'latestCreatedRevisionName']) }
    case 'triggers':
      return { ...summary, broker: fields(spec, ['broker']) }
    case 'certificates':
      return { ...summary, certificate: fields(status, ['notBefore', 'notAfter', 'renewalTime', 'revision']) }
    case 'virtualmachines':
    case 'virtualmachineinstances':
      return { ...summary, machine: fields(status, ['ready', 'created', 'printableStatus', 'nodeName']) }
    case 'nodes':
      return {
        ...summary,
        node: fields(status.nodeInfo, ['architecture', 'kernelVersion', 'osImage', 'kubeletVersion']),
        allocatable: fields(status.allocatable, ['cpu', 'memory', 'pods', 'nvidia.com/gpu', 'amd.com/gpu']),
      }
    default:
      return summary
  }
}

export class FleetReadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Read = (path: string, signal: AbortSignal) => Promise<unknown>

export const createFleetReader =
  (fetchResource: (url: URL, init: RequestInit) => Promise<Response> = fetch): Read =>
  async (path, caller) => {
    const deadline = AbortSignal.timeout(8000)
    const signal = AbortSignal.any([deadline, caller])
    try {
      const [token, ca] = await Promise.all([
        Bun.file(`${projection}/token`).text(),
        Bun.file(`${projection}/ca.crt`).text(),
      ])
      const response = await fetchResource(new URL(path, kubernetes), {
        method: 'GET',
        redirect: 'error',
        headers: { authorization: `Bearer ${token.trim()}`, accept: 'application/json' },
        tls: { ca },
        signal,
      } as RequestInit)
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        throw new FleetReadError(
          response.status === 403
            ? 'fleet_access_denied'
            : response.status === 404
              ? 'fleet_not_found'
              : response.status === 410
                ? 'fleet_cursor_expired'
                : 'fleet_http_error',
          `Kubernetes returned HTTP ${response.status} for this resource.`,
        )
      }
      return JSON.parse(await readBoundedText(response, 4 * 1024 * 1024, signal))
    } catch (error) {
      if (deadline.aborted)
        throw new FleetReadError('fleet_timeout', 'Kubernetes did not respond within eight seconds.')
      if (error instanceof FleetReadError) throw error
      if (error instanceof BodyTooLargeError) {
        throw new FleetReadError('fleet_response_too_large', 'Narrow the selection to a namespace or lower page size.')
      }
      throw new FleetReadError('fleet_unavailable', 'Kubernetes evidence is unavailable from this runner.')
    }
  }

const defineTool = defineToolFor<Read>()
const fleet = defineTool(
  'Read bounded Kubernetes, GitOps, release, storage or workload evidence using this triage run’s existing identity. List resources across namespaces or scope to one namespace. Pass name for an exact object and cursor for the next list page.',
  z
    .strictObject({
      resource: z.enum(Object.keys(sources) as [Resource, ...Resource[]]),
      namespace: namespaceName.optional(),
      name: resourceName.optional(),
      limit: z.int().min(1).max(50).optional(),
      cursor: z.string().min(1).max(4096).optional(),
    })
    .refine(({ resource, namespace, name, cursor, limit }) => {
      const scope = sources[resource]
      const cluster = 'cluster' in scope
      return (!cluster || !namespace) && (!name || (!cursor && !limit && (cluster || Boolean(namespace))))
    }),
  async ({ resource, namespace, name, limit, cursor }, read, signal) => {
    const config = sources[resource]
    const plural = 'plural' in config ? config.plural : resource
    const path = `${config.api}${namespace ? `/namespaces/${namespace}` : ''}/${plural}`
    const observedAt = new Date().toISOString()
    if (name) {
      const result = summarize(resource, await read(`${path}/${name}`, signal))
      return { source: 'kubernetes', observed_at: observedAt, result }
    }
    const query = new URLSearchParams({ limit: String(limit ?? 15) })
    if (cursor) query.set('continue', cursor)
    const page = z
      .object({
        metadata: z.object({ continue: z.string().optional(), resourceVersion: z.string().optional() }),
        items: z.array(z.unknown()).max(50),
      })
      .parse(await read(`${path}?${query}`, signal))
    return {
      source: 'kubernetes',
      observed_at: observedAt,
      resource_version: page.metadata.resourceVersion,
      next_cursor: page.metadata.continue || null,
      result: page.items.map((item) => summarize(resource, item)),
    }
  },
)

export const fleetToolName = 'get_cluster_evidence'
export const fleetToolDefinition = describeTools({ [fleetToolName]: fleet })[0]!
export const readFleetEvidence = fleet.call

const temporal = 'http://temporal-frontend.temporal.svc.cluster.local:7243'

export const createTemporalReader =
  (fetchResource: (url: URL, init: RequestInit) => Promise<Response> = fetch): Read =>
  async (path, caller) => {
    const deadline = AbortSignal.timeout(8000)
    const signal = AbortSignal.any([deadline, caller])
    try {
      const result = await fetchResource(new URL(path, temporal), {
        method: 'GET',
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal,
      })
      if (!result.ok) {
        void result.body?.cancel().catch(() => undefined)
        throw new FleetReadError('temporal_http_error', `Temporal Visibility returned HTTP ${result.status}.`)
      }
      return JSON.parse(await readBoundedText(result, 1024 * 1024, signal))
    } catch (error) {
      if (error instanceof FleetReadError) throw error
      if (deadline.aborted)
        throw new FleetReadError('fleet_timeout', 'Temporal Visibility did not respond within eight seconds.')
      if (error instanceof BodyTooLargeError)
        throw new FleetReadError('fleet_response_too_large', 'Lower the Temporal page size.')
      throw new FleetReadError('temporal_unavailable', 'Temporal Visibility is unavailable from this runner.')
    }
  }

const temporalTool = defineTool(
  'Read paginated Temporal Visibility execution metadata for an exact namespace. Supports an optional status filter. Does not return workflow inputs, histories, memo or custom search attributes.',
  z.strictObject({
    namespace: namespaceName,
    status: z
      .enum(['Running', 'Completed', 'Failed', 'Canceled', 'Terminated', 'ContinuedAsNew', 'TimedOut'])
      .optional(),
    limit: z.int().min(1).max(30).default(15),
    cursor: z.string().min(1).max(4096).optional(),
  }),
  async ({ namespace, status, cursor, limit }, read, signal) => {
    const params = new URLSearchParams({ pageSize: String(limit) })
    if (status) params.set('query', `ExecutionStatus = "${status}"`)
    if (cursor) params.set('nextPageToken', cursor)
    const page = z
      .object({
        executions: z.array(z.record(z.string(), z.unknown())).max(30).default([]),
        nextPageToken: z.string().optional(),
      })
      .parse(await read(`/api/v1/namespaces/${namespace}/workflows?${params}`, signal))
    return {
      source: 'temporal_visibility',
      namespace,
      observed_at: new Date().toISOString(),
      next_cursor: page.nextPageToken || null,
      result: page.executions.map((execution) => ({
        execution: fields(execution.execution, ['workflowId', 'runId']),
        type: fields(execution.type, ['name']),
        ...fields(execution, ['status', 'taskQueue', 'startTime', 'closeTime', 'executionTime']),
      })),
    }
  },
)

export const temporalToolName = 'list_temporal_executions'
export const temporalToolDefinition = describeTools({ [temporalToolName]: temporalTool })[0]!
export const readTemporalEvidence = temporalTool.call

import { posix } from 'node:path'
import { parseDocument } from 'yaml'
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
const workloadPodIdentity = z.object({ namespace: namespaceName, name: resourceName, uid: z.uuid() })

const sources = {
  namespaces: { api: '/api/v1', cluster: true },
  nodes: { api: '/api/v1', cluster: true },
  pods: { api: '/api/v1' },
  configmaps: { api: '/api/v1' },
  services: { api: '/api/v1' },
  endpointslices: { api: '/apis/discovery.k8s.io/v1' },
  leases: { api: '/apis/coordination.k8s.io/v1' },
  persistentvolumeclaims: { api: '/api/v1' },
  persistentvolumes: { api: '/api/v1', cluster: true },
  storageclasses: { api: '/apis/storage.k8s.io/v1', cluster: true },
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
  autoscalinglisteners: { api: '/apis/actions.github.com/v1alpha1' },
  autoscalingrunnersets: { api: '/apis/actions.github.com/v1alpha1' },
  ephemeralrunners: { api: '/apis/actions.github.com/v1alpha1' },
  ephemeralrunnersets: { api: '/apis/actions.github.com/v1alpha1' },
  warehouses: { api: '/apis/kargo.akuity.io/v1alpha1' },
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
  ceph_csi_drivers: { api: '/apis/csi.ceph.io/v1', plural: 'drivers' },
  clickhouseinstallations: { api: '/apis/clickhouse.altinity.com/v1' },
  clickhousekeeperinstallations: { api: '/apis/clickhouse-keeper.altinity.com/v1' },
  flinkdeployments: { api: '/apis/flink.apache.org/v1beta1' },
  restatedeployments: { api: '/apis/restate.dev/v1beta1' },
  kafkas: { api: '/apis/kafka.strimzi.io/v1' },
  kafkatopics: { api: '/apis/kafka.strimzi.io/v1' },
  kafkaconnects: { api: '/apis/kafka.strimzi.io/v1' },
  strimzipodsets: { api: '/apis/core.strimzi.io/v1' },
  jetstream_streams: { api: '/apis/jetstream.nats.io/v1beta2', plural: 'streams' },
  jetstream_consumers: { api: '/apis/jetstream.nats.io/v1beta2', plural: 'consumers' },
  knative_services: { api: '/apis/serving.knative.dev/v1', plural: 'services' },
  knative_configurations: { api: '/apis/serving.knative.dev/v1', plural: 'configurations' },
  knative_revisions: { api: '/apis/serving.knative.dev/v1', plural: 'revisions' },
  knativeeventings: { api: '/apis/operator.knative.dev/v1beta1' },
  knativeservings: { api: '/apis/operator.knative.dev/v1beta1' },
  brokers: { api: '/apis/eventing.knative.dev/v1' },
  triggers: { api: '/apis/eventing.knative.dev/v1' },
  ingresses: { api: '/apis/networking.k8s.io/v1' },
  traefik_ingress_routes: { api: '/apis/traefik.io/v1alpha1', plural: 'ingressroutes' },
  istio_virtual_services: { api: '/apis/networking.istio.io/v1', plural: 'virtualservices' },
  istio_gateways: { api: '/apis/networking.istio.io/v1', plural: 'gateways' },
  externalsecrets: { api: '/apis/external-secrets.io/v1' },
  certificates: { api: '/apis/cert-manager.io/v1' },
  virtualmachines: { api: '/apis/kubevirt.io/v1' },
  virtualmachineinstances: { api: '/apis/kubevirt.io/v1' },
  cdis: { api: '/apis/cdi.kubevirt.io/v1beta1', cluster: true },
  gpu_clusterpolicies: { api: '/apis/nvidia.com/v1', plural: 'clusterpolicies', cluster: true },
  redis: { api: '/apis/redis.redis.opstreelabs.in/v1beta2' },
  tigerbeetleclusters: { api: '/apis/tigerbeetle.proompteng.ai/v1alpha1' },
} satisfies Record<string, { api: string; cluster?: boolean; plural?: string }>

type Resource = keyof typeof sources

const list = (value: unknown) => (Array.isArray(value) ? value : [])
const strings = (value: unknown) => list(value).filter((item): item is string => typeof item === 'string')
const fields = (value: unknown, keys: readonly string[]) => {
  const record = asRecord(value)
  return Object.fromEntries(
    keys.flatMap((key) => {
      const field = record?.[key]
      return typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean' ? [[key, field]] : []
    }),
  )
}

const ingressBackend = (backend: unknown) => ({
  service: fields(readNested(backend, ['service']), ['name']),
  port: fields(readNested(backend, ['service', 'port']), ['name', 'number']),
  resource: fields(readNested(backend, ['resource']), ['apiGroup', 'kind', 'name']),
})

const serviceAddress = (hostname: string, searchNamespace?: string) => {
  const [name, namespace = searchNamespace, ...domain] = hostname.toLowerCase().replace(/\.$/, '').split('.')
  const suffix = domain.join('.')
  if (!namespace || !namespaceName.safeParse(name).success || !namespaceName.safeParse(namespace).success)
    return undefined
  const relative = !suffix && searchNamespace && !hostname.endsWith('.')
  if (!relative && suffix !== 'svc' && suffix !== 'svc.cluster.local') return undefined
  return { name, namespace }
}

const serviceURLPort = (url: URL) => {
  if (url.port) return Number(url.port)
  if (url.protocol === 'https:') return 443
  if (url.protocol === 'http:') return 80
}

const serviceEndpoint = (endpoint: unknown) => {
  const url = URL.parse(asString(endpoint) ?? '')
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined
  const address = serviceAddress(url.hostname)
  const port = serviceURLPort(url)
  if (address && port !== undefined) return { ...address, port }
}

const declaredServiceEndpoints = (value: string, searchNamespace?: string) => {
  const endpoint = value.trim().replace(/^jdbc:/i, '')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint)) {
    const url = URL.parse(endpoint)
    const address = url && serviceAddress(url.hostname)
    return url && address ? [{ ...address, port: serviceURLPort(url) }] : []
  }

  const tokens = endpoint.split(',').map((token) => /^([a-z0-9.-]{1,253})(?::([0-9]{1,5}))?$/i.exec(token.trim()))
  if (!tokens.every((token) => token !== null)) return []
  return tokens.flatMap(([, hostname, portText]) => {
    const port = portText ? Number(portText) : undefined
    if (!hostname || (port !== undefined && (port < 1 || port > 65535))) return []
    const address = serviceAddress(hostname, portText ? searchNamespace : undefined)
    return address ? [{ ...address, port }] : []
  })
}

const releaseImage = (image: unknown) => ({
  ...fields(image, ['repoURL', 'tag', 'digest']),
  ...fields(readNested(image, ['annotations']), [
    'org.opencontainers.image.revision',
    'ai.proompteng.github-actions-run-id',
    'ai.proompteng.github-actions-build-conclusion',
  ]),
})

const workloadPodSpec = (resource: Record<string, unknown>) =>
  readNested(resource, ['spec', 'template', 'spec']) ??
  readNested(resource, ['spec', 'jobTemplate', 'spec', 'template', 'spec']) ??
  resource.spec

const requestedImages = (resource: Record<string, unknown>) =>
  list(readNested(workloadPodSpec(resource), ['containers'])).map((container) => fields(container, ['name', 'image']))

const resourcePath = (resource: Resource, namespace?: string) => {
  const config = sources[resource]
  const plural = 'plural' in config ? config.plural : resource
  return `${config.api}${namespace ? `/namespaces/${namespace}` : ''}/${plural}`
}

const podWorkloadIdentity = (spec: Record<string, unknown>) => {
  const accountName = resourceName.safeParse(spec.serviceAccountName)
  const mounts = new Map<string, Set<string>>()
  for (const container of [...list(spec.containers), ...list(spec.initContainers), ...list(spec.ephemeralContainers)]) {
    const containerName = asString(readNested(container, ['name']))
    if (!containerName) continue
    for (const mount of list(readNested(container, ['volumeMounts']))) {
      const volumeName = asString(readNested(mount, ['name']))
      if (!volumeName) continue
      const containers = mounts.get(volumeName) ?? new Set<string>()
      containers.add(containerName)
      mounts.set(volumeName, containers)
    }
  }

  const projectedTokens: { volume: string; containers: string[]; audience: string | null }[] = []
  const spiffeWorkloadApi: { volume: string; containers: string[] }[] = []
  for (const volume of list(spec.volumes)) {
    const name = asString(readNested(volume, ['name']))
    const containers = name && mounts.get(name)
    if (!name || !containers) continue
    const mount = { volume: name, containers: [...containers] }
    for (const source of list(readNested(volume, ['projected', 'sources']))) {
      const token = asRecord(readNested(source, ['serviceAccountToken']))
      if (token) projectedTokens.push({ ...mount, audience: asString(token.audience) || null })
    }
    if (readNested(volume, ['csi', 'driver']) === 'csi.spiffe.io') spiffeWorkloadApi.push(mount)
  }

  return {
    service_account_name: accountName.success ? accountName.data : undefined,
    pod_automount: typeof spec.automountServiceAccountToken === 'boolean' ? spec.automountServiceAccountToken : null,
    projected_service_account_tokens: projectedTokens,
    spiffe_workload_api: spiffeWorkloadApi,
  }
}

const staticPodConfigHash = (metadata: Record<string, unknown> | null, spec: Record<string, unknown>) => {
  const hash = asString(readNested(metadata, ['annotations', 'kubernetes.io/config.mirror']))
  if (
    !hash ||
    !/^[a-f0-9]{32}$/.test(hash) ||
    hash !== readNested(metadata, ['annotations', 'kubernetes.io/config.hash']) ||
    !asString(spec.nodeName)
  )
    return undefined
  const ownsMirror = list(metadata?.ownerReferences)
    .map(asRecord)
    .some(
      (owner) =>
        owner?.apiVersion === 'v1' &&
        owner.kind === 'Node' &&
        owner.controller === true &&
        owner.name === spec.nodeName &&
        z.uuid().safeParse(owner.uid).success,
    )
  return ownsMirror ? hash : undefined
}

const boundedMessage = (value: unknown, maxLength = 1024) => {
  const text = asString(value)?.trim()
  if (!text) return undefined
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text
}

const diagnosticConditions = (status: Record<string, unknown>) =>
  list(status.conditions).map((condition) => {
    const message = boundedMessage(readNested(condition, ['message']))
    return {
      ...fields(condition, ['type', 'status', 'reason', 'lastTransitionTime', 'observedGeneration']),
      ...(message ? { message } : {}),
    }
  })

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
    owners: list(meta?.ownerReferences).map((owner) =>
      fields(owner, ['apiVersion', 'kind', 'name', 'uid', 'controller']),
    ),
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
        revision_labels: fields(meta?.labels, [
          'pod-template-hash',
          'controller-revision-hash',
          'rollouts-pod-template-hash',
        ]),
        images: requestedImages(resource),
        placement: fields(spec, ['nodeName']),
        workload_identity: podWorkloadIdentity(spec),
        static_pod_config_hash: staticPodConfigHash(meta, spec),
        claims: list(spec.volumes).flatMap((volume) => {
          const name = asString(readNested(volume, ['persistentVolumeClaim', 'claimName']))
          return name ? [name] : []
        }),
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
    case 'ingresses':
      return {
        ...summary,
        routing: {
          ...fields(spec, ['ingressClassName']),
          default_backend: spec.defaultBackend ? ingressBackend(spec.defaultBackend) : undefined,
          rules: list(spec.rules).map((rule) => ({
            ...fields(rule, ['host']),
            paths: list(readNested(rule, ['http', 'paths'])).map((path) => ({
              ...fields(path, ['path', 'pathType']),
              backend: ingressBackend(readNested(path, ['backend'])),
            })),
          })),
          tls: list(spec.tls).map((tls) => ({
            ...fields(tls, ['secretName']),
            hosts: strings(readNested(tls, ['hosts'])),
          })),
        },
      }
    case 'traefik_ingress_routes':
      return {
        ...summary,
        routing: {
          entry_points: strings(spec.entryPoints),
          routes: list(spec.routes).map((route) => ({
            ...fields(route, ['kind', 'priority']),
            services: list(readNested(route, ['services'])).map((service) =>
              fields(service, ['name', 'namespace', 'kind', 'port', 'scheme', 'weight']),
            ),
            middlewares: list(readNested(route, ['middlewares'])).map((middleware) =>
              fields(middleware, ['name', 'namespace']),
            ),
          })),
          tls: fields(spec.tls, ['secretName', 'certResolver']),
        },
      }
    case 'istio_virtual_services':
      return {
        ...summary,
        routing: {
          hosts: strings(spec.hosts),
          gateways: strings(spec.gateways),
          destinations: (['http', 'tls', 'tcp'] as const).flatMap((protocol) =>
            list(spec[protocol]).flatMap((rule) =>
              list(readNested(rule, ['route'])).map((target) => ({
                protocol,
                ...fields(target, ['weight']),
                ...fields(readNested(target, ['destination']), ['host', 'subset']),
                port: fields(readNested(target, ['destination', 'port']), ['number']),
              })),
            ),
          ),
        },
      }
    case 'istio_gateways':
      return {
        ...summary,
        routing: {
          selector: fields(spec.selector, ['app', 'istio', 'app.kubernetes.io/name']),
          servers: list(spec.servers).map((server) => ({
            hosts: strings(readNested(server, ['hosts'])),
            port: fields(readNested(server, ['port']), ['name', 'number', 'protocol']),
            tls: fields(readNested(server, ['tls']), ['mode', 'credentialName']),
          })),
        },
      }
    case 'applications': {
      const operationMessage = boundedMessage(readNested(status, ['operationState', 'message']))
      const healthMessage = boundedMessage(readNested(status, ['health', 'message']))
      return {
        ...summary,
        conditions: diagnosticConditions(status),
        target: fields(spec.destination, ['namespace']),
        source: fields(spec.source, ['path', 'targetRevision', 'chart']),
        sync: fields(status.sync, ['status', 'revision']),
        applied: fields(readNested(status, ['operationState', 'syncResult']), ['revision']),
        operation: {
          ...fields(status.operationState, ['phase', 'finishedAt']),
          ...(operationMessage ? { message: operationMessage } : {}),
        },
        health: {
          ...fields(status.health, ['status']),
          ...(healthMessage ? { message: healthMessage } : {}),
        },
        resources: list(status.resources)
          .filter((resource) => {
            const entry = asRecord(resource)
            return ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Service', 'Rollout'].includes(
              asString(entry?.kind) ?? '',
            )
          })
          .map((resource) => fields(resource, ['kind', 'namespace', 'name', 'status'])),
      }
    }
    case 'warehouses': {
      const message = boundedMessage(status.message)
      const discovered = asRecord(status.discoveredArtifacts)
      return {
        ...summary,
        conditions: diagnosticConditions(status),
        ...(message ? { message } : {}),
        warehouse: {
          ...fields(status, ['lastHandledRefresh']),
          ...(discovered
            ? {
                discovered_at: asString(discovered.discoveredAt),
                git_commits: list(discovered.git).length,
                images: list(discovered.images).length,
                charts: list(discovered.charts).length,
              }
            : {}),
        },
      }
    }
    case 'stages': {
      const message = boundedMessage(status.message)
      const promotionPhase = asString(readNested(status, ['lastPromotion', 'status', 'phase']))
      const promotionMessage = boundedMessage(readNested(status, ['lastPromotion', 'status', 'message']))
      return {
        ...summary,
        conditions: diagnosticConditions(status),
        ...(message ? { message } : {}),
        freight: fields(status, ['freightSummary']),
        promotion: {
          ...fields(status.lastPromotion, ['name', 'finishedAt']),
          ...(promotionPhase ? { phase: promotionPhase } : {}),
          ...(promotionMessage ? { message: promotionMessage } : {}),
        },
      }
    }
    case 'freights':
      return {
        ...summary,
        images: list(resource.images).map(releaseImage),
        commits: list(resource.commits).map((commit) => fields(commit, ['id', 'branch'])),
      }
    case 'promotions': {
      const message = boundedMessage(status.message)
      return {
        ...summary,
        conditions: diagnosticConditions(status),
        ...(message ? { message } : {}),
        release: fields(spec, ['stage', 'freight']),
      }
    }
    case 'postgres_clusters': {
      const archive = readNested(spec, ['backup', 'barmanObjectStore'])
      const recovery = asRecord(readNested(spec, ['bootstrap', 'recovery']))
      return {
        ...summary,
        storage: fields(spec.storage, ['storageClass', 'size']),
        postgres: fields(status, [
          'currentPrimary',
          'lastSuccessfulBackup',
          'lastFailedBackup',
          'firstRecoverabilityPoint',
        ]),
        archive: {
          ...fields(archive, ['serverName']),
          service: serviceEndpoint(readNested(archive, ['endpointURL'])),
        },
        recovery: recovery
          ? {
              ...fields(recovery, ['source']),
              target: fields(recovery.recoveryTarget, ['backupID', 'targetTime', 'targetLSN', 'targetImmediate']),
            }
          : undefined,
      }
    }
    case 'postgres_backups':
      return {
        ...summary,
        cluster: fields(spec.cluster, ['name']),
        backup: {
          ...fields(status, ['backupId', 'serverName', 'beginWal', 'endWal', 'majorVersion', 'method']),
          archive_service: serviceEndpoint(status.endpointURL),
        },
      }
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
    case 'cephblockpools':
      return {
        ...summary,
        pool: {
          ...fields(status, ['poolID']),
          ...fields(spec, ['name', 'failureDomain']),
          replicated: fields(spec.replicated, ['size']),
        },
      }
    case 'cephobjectstores':
      return { ...summary, archive_service: serviceEndpoint(readNested(status, ['info', 'endpoint'])) }
    case 'persistentvolumeclaims':
      return { ...summary, volume: fields(spec, ['storageClassName', 'volumeName']) }
    case 'persistentvolumes':
      return {
        ...summary,
        volume: fields(spec, ['storageClassName', 'persistentVolumeReclaimPolicy']),
        csi: {
          ...fields(spec.csi, ['driver']),
          ...fields(readNested(spec.csi, ['volumeAttributes']), ['clusterID', 'pool', 'dataPool', 'fsName']),
        },
        claim: fields(spec.claimRef, ['namespace', 'name', 'uid']),
      }
    case 'storageclasses':
      return {
        ...summary,
        provisioner: fields(resource, ['provisioner', 'reclaimPolicy', 'volumeBindingMode', 'allowVolumeExpansion']),
        backend: fields(resource.parameters, ['clusterID', 'pool', 'dataPool', 'fsName']),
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
    case 'clickhousekeeperinstallations':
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
    case 'strimzipodsets':
      return { ...summary, kafka: fields(meta?.labels, ['strimzi.io/cluster', 'strimzi.io/pool-name']) }
    case 'autoscalinglisteners':
      return { ...summary, runner_set: fields(spec, ['autoscalingRunnerSetNamespace', 'autoscalingRunnerSetName']) }
    case 'jetstream_streams':
    case 'jetstream_consumers':
      return { ...summary, jetstream: fields(spec, ['name', 'streamName', 'durableName', 'storage', 'replicas']) }
    case 'knative_services':
      return { ...summary, revision: fields(status, ['latestReadyRevisionName', 'latestCreatedRevisionName']) }
    case 'triggers':
      return { ...summary, broker: fields(spec, ['broker']) }
    case 'certificates':
      return {
        ...summary,
        certificate: {
          ...fields(status, ['notBefore', 'notAfter', 'renewalTime', 'revision']),
          ...fields(spec, ['secretName']),
          issuer: fields(spec.issuerRef, ['group', 'kind', 'name']),
          secret_reflection: fields(readNested(spec, ['secretTemplate', 'annotations']), [
            'reflector.v1.k8s.emberstack.com/reflection-allowed',
            'reflector.v1.k8s.emberstack.com/reflection-allowed-namespaces',
            'reflector.v1.k8s.emberstack.com/reflection-auto-enabled',
            'reflector.v1.k8s.emberstack.com/reflection-auto-namespaces',
          ]),
        },
      }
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

export type Read = (path: string, signal: AbortSignal, format?: 'text') => Promise<unknown>

export const createFleetReader =
  (fetchResource: (url: URL, init: RequestInit) => Promise<Response> = fetch): Read =>
  async (path, caller, format) => {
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
        headers: {
          authorization: `Bearer ${token.trim()}`,
          accept: 'application/json',
        },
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
      const body = await readBoundedText(response, format === 'text' ? 64 * 1024 : 4 * 1024 * 1024, signal)
      return format === 'text' ? body : JSON.parse(body)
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
const resourcePage = z.object({
  metadata: z.object({ continue: z.string().optional(), resourceVersion: z.string().optional() }),
  items: z.array(z.unknown()).max(50),
})
const readResourcePage = async (path: string, query: URLSearchParams, read: Read, signal: AbortSignal) =>
  resourcePage.parse(await read(`${path}?${query}`, signal))

const restatePodTraceIdentity = (object: unknown, identity: z.infer<typeof workloadPodIdentity>) => {
  if (identity.namespace !== 'restate' || !/^restate-\d+$/.test(identity.name)) return undefined
  const owner = list(readNested(object, ['metadata', 'ownerReferences']))
    .map(asRecord)
    .find((ref) => ref?.controller === true)
  const validFrom = z.iso.datetime().safeParse(readNested(object, ['metadata', 'creationTimestamp']))
  if (
    owner?.apiVersion !== 'apps/v1' ||
    owner.kind !== 'StatefulSet' ||
    owner.name !== 'restate' ||
    !z.uuid().safeParse(owner.uid).success ||
    !validFrom.success ||
    readNested(object, ['status', 'phase']) !== 'Running' ||
    readNested(object, ['metadata', 'deletionTimestamp'])
  ) {
    return undefined
  }
  const container = list(readNested(object, ['spec', 'containers'])).find(
    (candidate) => readNested(candidate, ['name']) === 'restate',
  )
  const env = list(readNested(container, ['env']))
  const entry = (name: string) => {
    const matches = env.filter((candidate) => readNested(candidate, ['name']) === name)
    return matches.length === 1 ? matches[0] : undefined
  }
  const podName = entry('POD_NAME')
  const nodeName = entry('RESTATE_NODE_NAME')
  const clusterName = namespaceName.safeParse(readNested(entry('RESTATE_CLUSTER_NAME'), ['value']))
  if (
    readNested(podName, ['valueFrom', 'fieldRef', 'fieldPath']) !== 'metadata.name' ||
    readNested(nodeName, ['value']) !== '$(POD_NAME)' ||
    env.indexOf(podName) >= env.indexOf(nodeName) ||
    !clusterName.success
  ) {
    return undefined
  }
  return { service_instance_id: `${clusterName.data}/${identity.name}`, valid_from: validFrom.data }
}

export const readRunningPodPage = async (
  scope: { namespace?: string; limit: number; cursor?: string },
  read: Read,
  signal: AbortSignal,
) => {
  const { namespace, limit, cursor } = scope
  const query = new URLSearchParams({ limit: String(limit), fieldSelector: 'status.phase=Running' })
  if (cursor) query.set('continue', cursor)
  const page = await readResourcePage(resourcePath('pods', namespace), query, read, signal)
  const pods = page.items.flatMap((item) => {
    const pod = summarize('pods', item)
    const identity = workloadPodIdentity.safeParse(pod.identity)
    if (!identity.success || (namespace && identity.data.namespace !== namespace))
      throw new FleetReadError('fleet_identity_mismatch', 'The Kubernetes response did not match the requested Pods.')
    if (pod.status.phase !== 'Running' || pod.identity.deletionTimestamp || !('containers' in pod)) return []
    const restateTraceIdentity = restatePodTraceIdentity(item, identity.data)
    return [
      {
        identity: pod.identity,
        owners: pod.owners,
        revision_labels: pod.revision_labels,
        containers: pod.containers,
        claims: pod.claims,
        workload_identity: pod.workload_identity,
        ...(pod.static_pod_config_hash && { static_pod_config_hash: pod.static_pod_config_hash }),
        inspect_workload: { resource: 'pods' as const, ...identity.data },
        ...(restateTraceIdentity && { restate_trace_identity: restateTraceIdentity }),
      },
    ]
  })
  return {
    observed_at: new Date().toISOString(),
    resource_version: page.metadata.resourceVersion,
    next_cursor: page.metadata.continue || null,
    pods,
  }
}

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
    const path = resourcePath(resource, namespace)
    const observedAt = new Date().toISOString()
    if (name) {
      const result = summarize(resource, await read(`${path}/${name}`, signal))
      return { source: 'kubernetes', observed_at: observedAt, result }
    }
    const query = new URLSearchParams({ limit: String(limit ?? 15) })
    if (cursor) query.set('continue', cursor)
    const page = await readResourcePage(path, query, read, signal)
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

const workloadKinds = {
  nodes: 'Node',
  pods: 'Pod',
  deployments: 'Deployment',
  replicasets: 'ReplicaSet',
  statefulsets: 'StatefulSet',
  daemonsets: 'DaemonSet',
  jobs: 'Job',
  cronjobs: 'CronJob',
  services: 'Service',
  ingresses: 'Ingress',
  traefik_ingress_routes: 'IngressRoute',
  istio_virtual_services: 'VirtualService',
  istio_gateways: 'Gateway',
  rollouts: 'Rollout',
  workflows: 'Workflow',
  autoscalinglisteners: 'AutoscalingListener',
  autoscalingrunnersets: 'AutoscalingRunnerSet',
  ephemeralrunners: 'EphemeralRunner',
  ephemeralrunnersets: 'EphemeralRunnerSet',
  flinkdeployments: 'FlinkDeployment',
  postgres_clusters: 'Cluster',
  cephclusters: 'CephCluster',
  cephfilesystems: 'CephFilesystem',
  cephobjectstores: 'CephObjectStore',
  ceph_csi_drivers: 'Driver',
  clickhouseinstallations: 'ClickHouseInstallation',
  clickhousekeeperinstallations: 'ClickHouseKeeperInstallation',
  strimzipodsets: 'StrimziPodSet',
  restatedeployments: 'RestateDeployment',
  knative_services: 'Service',
  knative_configurations: 'Configuration',
  knative_revisions: 'Revision',
  knativeeventings: 'KnativeEventing',
  knativeservings: 'KnativeServing',
  virtualmachines: 'VirtualMachine',
  virtualmachineinstances: 'VirtualMachineInstance',
  cdis: 'CDI',
  gpu_clusterpolicies: 'ClusterPolicy',
  redis: 'Redis',
  tigerbeetleclusters: 'TigerBeetleCluster',
} satisfies Partial<Record<Resource, string>>
type Workload = keyof typeof workloadKinds
const workloadTypes = Object.keys(workloadKinds) as [Workload, ...Workload[]]
const namespacedWorkloadTypes = workloadTypes.filter((type) => !('cluster' in sources[type]))
const apiVersion = (resource: Resource) => sources[resource].api.replace(/^\/apis?\//, '')

const readObject = async (
  resource: Resource,
  namespace: string | undefined,
  name: string,
  read: Read,
  signal: AbortSignal,
) => {
  const value = asRecord(await read(`${resourcePath(resource, namespace)}/${name}`, signal))
  if (
    !value ||
    readNested(value, ['metadata', 'namespace']) !== (namespace ?? null) ||
    readNested(value, ['metadata', 'name']) !== name
  ) {
    throw new FleetReadError('fleet_identity_mismatch', 'The Kubernetes response did not match the requested object.')
  }
  return value
}

const readPodServiceAccount = async (namespace: string, name: string, read: Read, signal: AbortSignal) => {
  try {
    const account = await read(`/api/v1/namespaces/${namespace}/serviceaccounts/${name}`, signal)
    const metadata = asRecord(readNested(account, ['metadata']))
    const uid = z.uuid().safeParse(metadata?.uid)
    if (metadata?.name !== name || metadata?.namespace !== namespace || !uid.success) {
      return { namespace, name, issue: 'fleet_identity_mismatch' }
    }
    const automount = readNested(account, ['automountServiceAccountToken'])
    return {
      namespace,
      name,
      uid: uid.data,
      creation_timestamp: asString(metadata.creationTimestamp),
      automount: typeof automount === 'boolean' ? automount : null,
    }
  } catch (error) {
    if (!(error instanceof FleetReadError)) throw error
    return { namespace, name, issue: error.code }
  }
}

const isTengriSlot = (object: unknown) =>
  readNested(object, ['metadata', 'labels', 'app.kubernetes.io/name']) === 'tengri-slot' &&
  readNested(object, ['metadata', 'labels', 'app.kubernetes.io/part-of']) === 'tengri'

const tengriAllocation = z.strictObject({ microvmId: namespaceName, microvmUid: z.uuid(), epoch: z.int().positive() })

const readTengriSlot = async (
  pod: Record<string, unknown>,
  identity: z.infer<typeof workloadPodIdentity>,
  read: Read,
  signal: AbortSignal,
) => {
  const { namespace, name, uid } = identity
  let lease
  try {
    lease = await readObject('leases', namespace, name, read, signal)
  } catch (error) {
    if (!(error instanceof FleetReadError)) throw error
    return { issue: error.code }
  }
  const leaseUid = z.uuid().safeParse(readNested(lease, ['metadata', 'uid']))
  if (
    !isTengriSlot(lease) ||
    !leaseUid.success ||
    readNested(lease, ['metadata', 'deletionTimestamp']) ||
    readNested(lease, ['metadata', 'annotations', 'runtime.proompteng.ai/pod-uid']) !== uid
  ) {
    return { issue: 'slot_lease_identity_mismatch' }
  }

  const receipt = { lease: { namespace, name, uid: leaseUid.data } }
  const owner = list(readNested(pod, ['metadata', 'ownerReferences']))
    .map(asRecord)
    .find((ref) => ref?.controller === true)
  const holder = asString(readNested(lease, ['spec', 'holderIdentity']))
  if (!holder && !owner) return { ...receipt, state: 'unassigned' }

  let allocation
  try {
    allocation = tengriAllocation.safeParse(holder && JSON.parse(holder))
  } catch {
    return { ...receipt, issue: 'slot_allocation_invalid' }
  }
  if (
    !allocation.success ||
    allocation.data.epoch !== readNested(lease, ['spec', 'leaseTransitions']) ||
    owner?.apiVersion !== 'runtime.proompteng.ai/v1alpha1' ||
    owner.kind !== 'MicroVM' ||
    owner.name !== allocation.data.microvmId ||
    owner.uid !== allocation.data.microvmUid
  ) {
    return { ...receipt, issue: 'slot_allocation_mismatch' }
  }
  return {
    ...receipt,
    state: 'assigned',
    microvm: { namespace, name: allocation.data.microvmId, uid: allocation.data.microvmUid },
    epoch: allocation.data.epoch,
  }
}

const rbdPoolReference = z.object({
  driver: z.string().endsWith('.rbd.csi.ceph.com'),
  volumeAttributes: z.object({ clusterID: namespaceName, pool: resourceName }),
})
const readRbdPool = async (volume: unknown, read: Read, signal: AbortSignal) => {
  const parsed = rbdPoolReference.safeParse(readNested(volume, ['spec', 'csi']))
  if (!parsed.success) return undefined
  const { clusterID: namespace, pool: name } = parsed.data.volumeAttributes
  const reference = { namespace, name }
  try {
    const pool = await readObject('cephblockpools', namespace, name, read, signal)
    const configuredName = asString(readNested(pool, ['spec', 'name']))
    if (configuredName && configuredName !== name) return { reference, issue: 'pool_name_mismatch' }
    return { reference, resource: summarize('cephblockpools', pool) }
  } catch (error) {
    if (!(error instanceof FleetReadError)) throw error
    return { reference, issue: error.code }
  }
}

const readClaimBindings = async (namespace: string, names: string[], read: Read, signal: AbortSignal) => {
  const claims = [...new Set(names)].filter((name) => resourceName.safeParse(name).success)
  const results = await Promise.all(
    claims.slice(0, 12).map(async (name) => {
      try {
        const claim = await readObject('persistentvolumeclaims', namespace, name, read, signal)
        const pvc = summarize('persistentvolumeclaims', claim)
        const volumeName = resourceName.safeParse(readNested(claim, ['spec', 'volumeName']))
        if (!volumeName.success || pvc.status.phase !== 'Bound') return { name, pvc }
        try {
          const volume = await readObject('persistentvolumes', undefined, volumeName.data, read, signal)
          const claimRef = asRecord(readNested(volume, ['spec', 'claimRef']))
          const uid = readNested(claim, ['metadata', 'uid'])
          if (!asString(uid) || claimRef?.uid !== uid || claimRef.namespace !== namespace || claimRef.name !== name) {
            return { name, pvc, issue: 'volume_claim_mismatch' }
          }
          return {
            name,
            pvc,
            pv: summarize('persistentvolumes', volume),
            rbd_pool: await readRbdPool(volume, read, signal),
          }
        } catch (error) {
          if (!(error instanceof FleetReadError)) throw error
          return { name, pvc, issue: error.code }
        }
      } catch (error) {
        if (!(error instanceof FleetReadError)) throw error
        return { name, issue: error.code }
      }
    }),
  )
  return { claims: results, truncated: claims.length > results.length }
}

type ConfigMapData = { data?: Record<string, unknown>; issue?: string }
type ConfigMapKey = { name: string; key: string }
type ServiceReference = { container: string; port?: number } & (
  | { environment: string; config_map?: ConfigMapKey }
  | { setting: string; config_map: ConfigMapKey }
)

const readWorkloadConfigMaps = async (
  containers: unknown[],
  fileMaps: string[],
  namespace: string,
  read: Read,
  signal: AbortSignal,
) => {
  const names = new Set<string>()
  for (const container of containers) {
    const candidates = [
      ...list(readNested(container, ['envFrom'])).map((item) => readNested(item, ['configMapRef', 'name'])),
      ...list(readNested(container, ['env'])).map((item) => readNested(item, ['valueFrom', 'configMapKeyRef', 'name'])),
    ]
    for (const candidate of candidates) {
      const name = resourceName.safeParse(candidate)
      if (name.success) names.add(name.data)
    }
  }
  for (const name of fileMaps) names.add(name)
  const entries = await Promise.all(
    [...names].slice(0, 12).map(async (name): Promise<[string, ConfigMapData]> => {
      try {
        const configMap = await readObject('configmaps', namespace, name, read, signal)
        if (readNested(configMap, ['metadata', 'deletionTimestamp'])) return [name, { issue: 'fleet_not_found' }]
        return [name, { data: asRecord(configMap.data) ?? {} }]
      } catch (error) {
        if (!(error instanceof FleetReadError)) throw error
        return [name, { issue: error.code }]
      }
    }),
  )
  return { configs: new Map(entries), truncated: names.size > entries.length }
}

const declaredEnvironment = (container: unknown, configs: Map<string, ConfigMapData>) => {
  const values = new Map<string, { value: unknown; config_map?: ConfigMapKey }>()
  let incomplete = false
  for (const source of list(readNested(container, ['envFrom']))) {
    const ref = asRecord(readNested(source, ['configMapRef']))
    const name = asString(ref?.name)
    const config = name ? configs.get(name) : undefined
    if (config?.issue === 'fleet_not_found' && ref?.optional === true) continue
    if (!name || !config?.data) {
      // An opaque import may shadow names from an earlier import.
      values.clear()
      incomplete = true
      continue
    }
    const prefix = asString(readNested(source, ['prefix'])) ?? ''
    for (const [key, value] of Object.entries(config.data)) {
      values.set(prefix + key, { value, config_map: { name, key } })
    }
  }
  for (const item of list(readNested(container, ['env']))) {
    const environment = asString(readNested(item, ['name']))
    if (!environment) continue
    const ref = asRecord(readNested(item, ['valueFrom', 'configMapKeyRef']))
    const name = asString(ref?.name)
    const key = asString(ref?.key)
    if (name && key) {
      const config = configs.get(name)
      if (config?.data && Object.hasOwn(config.data, key)) {
        values.set(environment, { value: config.data[key], config_map: { name, key } })
        continue
      }
      if (ref?.optional === true && (config?.data || config?.issue === 'fleet_not_found')) continue
      incomplete = true
    }
    values.set(environment, { value: readNested(item, ['valueFrom']) ? undefined : readNested(item, ['value']) })
  }
  return { values, incomplete }
}

const mountedConfigMapKey = (container: unknown, podSpec: unknown): ConfigMapKey | undefined => {
  const command = [...strings(readNested(container, ['command'])), ...strings(readNested(container, ['args']))]
  const argument = command.findLast((arg) => /^--?config[.-]file=\//.test(arg))
  if (!argument) return
  const path = posix.normalize(argument.slice(argument.indexOf('=') + 1))
  if (!/\.(?:ya?ml|json)$/i.test(path)) return

  let mount: { name: string; root: string; relative: string; subPath?: string; dynamicSubPath: boolean } | undefined
  for (const item of list(readNested(container, ['volumeMounts']))) {
    const name = asString(readNested(item, ['name']))
    const mountPath = asString(readNested(item, ['mountPath']))
    if (!name || !mountPath || !posix.isAbsolute(mountPath)) continue
    const root = posix.normalize(mountPath)
    const relative = posix.relative(root, path)
    if (relative === '..' || relative.startsWith('../') || (mount && root.length <= mount.root.length)) continue
    mount = {
      name,
      root,
      relative,
      subPath: asString(readNested(item, ['subPath'])) ?? undefined,
      dynamicSubPath: Boolean(readNested(item, ['subPathExpr'])),
    }
  }
  if (!mount || mount.dynamicSubPath) return

  const volume = list(readNested(podSpec, ['volumes'])).find((entry) => readNested(entry, ['name']) === mount.name)
  const config = asRecord(readNested(volume, ['configMap']))
  const name = resourceName.safeParse(config?.name)
  if (!name.success) return
  const mapPath = posix.join(mount.subPath ?? '', mount.relative)
  if (mapPath === '.') return
  const items = list(config?.items)
  const item = items.find((candidate) => readNested(candidate, ['path']) === mapPath)
  const key = items.length ? asString(readNested(item, ['key'])) : mapPath
  if (key && /^[a-zA-Z0-9_.-]{1,253}$/.test(key)) return { name: name.data, key }
}

const readConfigFileSettings = (value: unknown) => {
  if (typeof value !== 'string' || value.length > 128 * 1024) return
  let document: unknown
  try {
    const parsed = parseDocument(value, { logLevel: 'silent' })
    if (parsed.errors.length || parsed.warnings.length) return
    document = parsed.toJS({ maxAliasCount: 0 })
  } catch {
    return
  }

  const settings: { setting: string; value: string }[] = []
  const collect = (object: unknown, path: string[]) => {
    if (path.length >= 8) return
    for (const [key, value] of Object.entries(asRecord(object) ?? {})) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(key)) continue
      const next = [...path, key]
      if (typeof value === 'string' && /^(?:address|endpoint|url|bootstrap_servers|brokers)$/i.test(key)) {
        settings.push({ setting: next.join('.'), value })
      } else if (asRecord(value)) {
        collect(value, next)
      }
    }
  }
  collect(document, [])
  return settings
}

const readDeclaredServices = async (
  workload: Record<string, unknown>,
  namespace: string,
  read: Read,
  signal: AbortSignal,
) => {
  const podSpec = workloadPodSpec(workload)
  const dnsPolicy = readNested(podSpec, ['dnsPolicy']) ?? 'ClusterFirst'
  const clusterSearch =
    !readNested(podSpec, ['dnsConfig']) &&
    !list(readNested(podSpec, ['hostAliases'])).length &&
    readNested(podSpec, ['os', 'name']) !== 'windows' &&
    (dnsPolicy === 'ClusterFirstWithHostNet' || (dnsPolicy === 'ClusterFirst' && !readNested(podSpec, ['hostNetwork'])))
  const containers = [...list(readNested(podSpec, ['initContainers'])), ...list(readNested(podSpec, ['containers']))]
  const sources = containers.map((container) => ({ container, file: mountedConfigMapKey(container, podSpec) }))
  const configMaps = await readWorkloadConfigMaps(
    containers,
    sources.flatMap(({ file }) => (file ? [file.name] : [])),
    namespace,
    read,
    signal,
  )
  const targets = new Map<
    string,
    {
      namespace: string
      name: string
      references: ServiceReference[]
    }
  >()
  let truncated = configMaps.truncated
  let environmentIncomplete = false
  let fileConfigIncomplete = false
  for (const { container, file } of sources) {
    const name = namespaceName.safeParse(readNested(container, ['name']))
    if (!name.success) continue
    const { values, incomplete } = declaredEnvironment(container, configMaps.configs)
    environmentIncomplete ||= incomplete
    const declarations: {
      value: string
      reference: { environment: string; config_map?: ConfigMapKey } | { setting: string; config_map: ConfigMapKey }
    }[] = Array.from(values).flatMap(([environment, declaration]) => {
      const value = asString(declaration.value)
      if (!value || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/.test(environment)) return []
      return [
        { value, reference: { environment, ...(declaration.config_map && { config_map: declaration.config_map }) } },
      ]
    })
    if (file) {
      const settings = readConfigFileSettings(configMaps.configs.get(file.name)?.data?.[file.key])
      if (settings) {
        for (const { setting, value } of settings) {
          declarations.push({ value, reference: { setting, config_map: file } })
        }
      } else {
        fileConfigIncomplete = true
      }
    }
    for (const { value, reference } of declarations) {
      for (const { namespace: serviceNamespace, name: serviceName, port } of declaredServiceEndpoints(
        value,
        clusterSearch ? namespace : undefined,
      )) {
        const key = serviceNamespace + '/' + serviceName
        const target = targets.get(key) ?? { namespace: serviceNamespace, name: serviceName, references: [] }
        if ((!targets.has(key) && targets.size >= 12) || target.references.length >= 12) {
          truncated = true
          continue
        }
        target.references.push({
          container: name.data,
          ...reference,
          port,
        })
        targets.set(key, target)
      }
    }
  }
  if (!targets.size && !environmentIncomplete && !fileConfigIncomplete && !truncated) return undefined

  const matches = await Promise.all(
    Array.from(targets.values(), async (target) => {
      try {
        const service = await readObject('services', target.namespace, target.name, read, signal)
        const uid = asString(readNested(service, ['metadata', 'uid']))
        if (!uid || readNested(service, ['metadata', 'deletionTimestamp']))
          return { ...target, issue: 'service_identity_unavailable' }
        return {
          ...target,
          service: {
            uid,
            ...fields(readNested(service, ['spec']), ['type']),
            ports: list(readNested(service, ['spec', 'ports'])).map((port) =>
              fields(port, ['name', 'port', 'protocol']),
            ),
          },
        }
      } catch (error) {
        if (!(error instanceof FleetReadError)) throw error
        return { ...target, issue: error.code }
      }
    }),
  )
  return {
    matches,
    truncated,
    ...(environmentIncomplete && { environment_incomplete: true }),
    ...(fileConfigIncomplete && { file_config_incomplete: true }),
  }
}

const readServiceEndpoints = async (
  scope: { resource: 'pods' | 'services'; namespace: string; name: string; uid: string },
  read: Read,
  signal: AbortSignal,
) => {
  const { resource, namespace, name, uid } = scope
  const matches = []
  const query = new URLSearchParams({ limit: '30' })
  if (resource === 'services') query.set('labelSelector', `kubernetes.io/service-name=${name}`)
  const path = resourcePath('endpointslices', namespace)
  for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
    try {
      const page = resourcePage.parse(await read(`${path}?${query}`, signal))
      for (const item of page.items) {
        const slice = summarize('endpointslices', item)
        if (!('endpoints' in slice) || slice.identity.namespace !== namespace || slice.identity.deletionTimestamp)
          continue
        const service = slice.labels['kubernetes.io/service-name']
        if (typeof service !== 'string' || (resource === 'services' && service !== name)) continue
        const serviceOwner = slice.owners.find((owner) => owner.kind === 'Service')
        if (serviceOwner && (serviceOwner.name !== service || (resource === 'services' && serviceOwner.uid !== uid))) {
          continue
        }
        for (const endpoint of slice.endpoints) {
          const target = endpoint.target
          if (resource === 'pods' && (target.kind !== 'Pod' || target.name !== name || target.uid !== uid)) continue
          if (resource === 'pods' && target.namespace && target.namespace !== namespace) continue
          if (matches.length === 32) return { matches, truncated: true }
          matches.push({ service, service_uid: serviceOwner?.uid, slice: slice.identity.name, ...endpoint })
        }
      }
      if (!page.metadata.continue) return { matches, truncated: false }
      query.set('continue', page.metadata.continue)
    } catch (error) {
      if (!(error instanceof FleetReadError)) throw error
      return { matches, truncated: true, issue: error.code }
    }
  }
  return { matches, truncated: true }
}

const imageReferences = (containers: unknown[], key: 'image' | 'imageID') =>
  new Set(
    containers.flatMap((container) => {
      const reference = asString(readNested(container, [key]))
      const [repo, digest] = reference?.replace(/^docker-pullable:\/\//, '').split('@') ?? []
      return repo && digest ? [`${repo.replace(/:[^/:]+$/, '')}@${digest}`] : []
    }),
  )

const resolveDelivery = async (
  tracking: string,
  member: { group: string; kind: string; namespace: string; name: string },
  images: { requested: Set<string>; running: Set<string> },
  read: Read,
  signal: AbortSignal,
) => {
  const appSuffix = `:${member.group}/${member.kind}:${member.namespace}/${member.name}`
  const appName = resourceName.safeParse(tracking.endsWith(appSuffix) ? tracking.slice(0, -appSuffix.length) : null)
  if (!appName.success) return null
  const app = await readObject('applications', 'argocd', appName.data, read, signal)
  const inventoryMember = list(readNested(app, ['status', 'resources'])).find((entry) =>
    Object.entries(member).every(([key, value]) => (readNested(entry, [key]) ?? '') === value),
  )
  if (!inventoryMember) return { application: appName.data, issue: 'argo_inventory_member_missing' }
  const argo = summarize('applications', app)
  const memberStatus = fields(inventoryMember, ['group', 'kind', 'namespace', 'name', 'status'])
  const stageRef = asString(readNested(app, ['metadata', 'annotations', 'kargo.akuity.io/authorized-stage']))
  const stageKey = z.tuple([namespaceName, resourceName]).safeParse(stageRef?.split(':'))
  if (!stageKey.success) return { argo, member: memberStatus }
  const [namespace, name] = stageKey.data
  try {
    const stage = await readObject('stages', namespace, name, read, signal)
    const [freightCollection] = list(readNested(stage, ['status', 'freightHistory']))
    const selected = Object.values(asRecord(readNested(freightCollection, ['items'])) ?? {})
    const freightNames = [
      ...new Set(
        selected.flatMap((item) => {
          const parsed = resourceName.safeParse(readNested(item, ['name']))
          return parsed.success ? [parsed.data] : []
        }),
      ),
    ]
    const receipts = await Promise.all(
      freightNames.slice(0, 8).map(async (freightName) => {
        const freight = await readObject('freights', namespace, freightName, read, signal)
        const releases = list(freight.images).map(releaseImage)
        const matching = (references: Set<string>) =>
          releases.filter(({ repoURL, digest }) => references.has(`${repoURL}@${digest}`))
        return {
          name: freightName,
          matching_requested_images: matching(images.requested),
          matching_running_images: matching(images.running),
        }
      }),
    )
    return {
      argo,
      member: memberStatus,
      stage: summarize('stages', stage),
      receipts,
      truncated: freightNames.length > receipts.length,
    }
  } catch (error) {
    if (!(error instanceof FleetReadError)) throw error
    return { argo, member: memberStatus, issue: error.code }
  }
}

const workloadTool = defineTool(
  'Inspect a workload and its controller UIDs, Argo/Kargo delivery and dependencies. Pass uid to require the same Kubernetes object you observed earlier. Resolve Service addresses from the container environment or a selected ConfigMap file. For Pods and Services, find live EndpointSlice targets. For Pods, resolve the current named ServiceAccount, configured identity mounts, claims and persistent volumes, and verify Tengri slot allocation through its Lease when applicable.',
  z.strictObject({
    resource: z.enum(namespacedWorkloadTypes),
    namespace: namespaceName,
    name: resourceName,
    uid: z.uuid().optional(),
  }),
  async ({ resource, namespace, name, uid: expectedUid }, read, caller) => {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(20000)])
    let object = await readObject(resource, namespace, name, read, signal)
    const workloadObject = object
    const workload = summarize(resource, object)
    if (expectedUid && workload.identity.uid !== expectedUid)
      throw new FleetReadError('fleet_uid_mismatch', 'The workload UID no longer matches the observed object.')
    const chain = [{ resource, ...workload }]
    const images = {
      requested: imageReferences(requestedImages(object), 'image'),
      running: imageReferences(list(readNested(object, ['status', 'containerStatuses'])), 'imageID'),
    }
    let delivery = null
    let ownerIssue: string | undefined
    for (;;) {
      const current = chain.at(-1)!
      const tracking = asString(readNested(object, ['metadata', 'annotations', 'argocd.argoproj.io/tracking-id']))
      if (tracking && !delivery) {
        try {
          delivery = await resolveDelivery(
            tracking,
            {
              group: apiVersion(current.resource).split('/').slice(0, -1).join('/'),
              kind: workloadKinds[current.resource],
              namespace: asString(current.identity.namespace) ?? '',
              name: String(current.identity.name),
            },
            images,
            read,
            signal,
          )
        } catch (error) {
          if (!(error instanceof FleetReadError)) throw error
          delivery = { issue: error.code }
        }
      }
      const owner = list(readNested(object, ['metadata', 'ownerReferences']))
        .map(asRecord)
        .find((ref) => ref?.controller === true)
      if (!owner) break
      const type = workloadTypes.find(
        (key) => workloadKinds[key] === owner.kind && apiVersion(key) === owner.apiVersion,
      )
      const ownerName = resourceName.safeParse(owner.name)
      if (!type || !ownerName.success) {
        ownerIssue = 'owner_kind_unavailable'
        break
      }
      if (chain.length >= 6 || chain.some((entry) => entry.identity.uid === owner.uid)) {
        ownerIssue = 'owner_chain_limit'
        break
      }
      try {
        const ownerNamespace = 'cluster' in sources[type] ? undefined : asString(current.identity.namespace)
        if (ownerNamespace === null) {
          ownerIssue = 'owner_namespace_unavailable'
          break
        }
        object = await readObject(type, ownerNamespace, ownerName.data, read, signal)
      } catch (error) {
        if (!(error instanceof FleetReadError)) throw error
        ownerIssue = error.code
        break
      }
      if (!asString(owner.uid) || readNested(object, ['metadata', 'uid']) !== owner.uid) {
        ownerIssue = 'owner_uid_mismatch'
        break
      }
      chain.push({ resource: type, ...summarize(type, object) })
    }
    const uid = workload.identity.uid
    const podIdentity = resource === 'pods' && workloadPodIdentity.safeParse(workload.identity)
    const restateTraceIdentity =
      podIdentity && podIdentity.success && restatePodTraceIdentity(workloadObject, podIdentity.data)
    const accountName = 'workload_identity' in workload ? workload.workload_identity.service_account_name : undefined
    const [endpointSlices, storage, declaredServices, tengriSlot, serviceAccount] = await Promise.all([
      (resource === 'pods' || resource === 'services') && typeof uid === 'string'
        ? readServiceEndpoints({ resource, namespace, name, uid }, read, signal)
        : undefined,
      'claims' in workload ? readClaimBindings(namespace, workload.claims, read, signal) : undefined,
      readDeclaredServices(workloadObject, namespace, read, signal),
      podIdentity && podIdentity.success && isTengriSlot(workloadObject)
        ? readTengriSlot(workloadObject, podIdentity.data, read, signal)
        : undefined,
      accountName ? readPodServiceAccount(namespace, accountName, read, signal) : undefined,
    ])
    return {
      source: 'kubernetes',
      observed_at: new Date().toISOString(),
      chain,
      owner_issue: ownerIssue,
      tengri_slot: tengriSlot,
      service_account: serviceAccount,
      ...(restateTraceIdentity && { restate_trace_identity: restateTraceIdentity }),
      delivery,
      dependencies: { endpoints: endpointSlices, storage, declared_services: declaredServices },
    }
  },
)

export const workloadToolName = 'inspect_workload'
export const workloadToolDefinition = describeTools({ [workloadToolName]: workloadTool })[0]!
export const inspectWorkload = workloadTool.call

const containerStatuses = (pod: unknown) => {
  const status = asRecord(readNested(pod, ['status']))
  return [
    ...list(status?.containerStatuses),
    ...list(status?.initContainerStatuses),
    ...list(status?.ephemeralContainerStatuses),
  ]
}

export const isRecentPodLogWindow = ({ start, end }: { start: string; end: string }) => {
  const from = Date.parse(start)
  const to = Date.parse(end)
  const now = Date.now()
  return from >= now - 3600000 && from < to && to <= now
}

const podLogCoverage = defineTool(
  'Measure a bounded Kubernetes log sample for one exact Pod UID and container from the last hour. Returns observed timestamps and line counts. Use Loki separately for retained coverage.',
  z
    .strictObject({
      namespace: namespaceName,
      pod: resourceName,
      pod_uid: z.uuid(),
      container: namespaceName,
      start: z.iso.datetime(),
      end: z.iso.datetime(),
    })
    .refine(isRecentPodLogWindow),
  async ({ namespace, pod, pod_uid, container, start, end }, read, caller) => {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(20000)])
    const containerId = async () => {
      const workload = await readObject('pods', namespace, pod, read, signal)
      if (readNested(workload, ['metadata', 'uid']) !== pod_uid) {
        throw new FleetReadError('pod_uid_mismatch', 'The Pod UID no longer matches the requested Pod.')
      }
      const status = containerStatuses(workload).find((status) => readNested(status, ['name']) === container)
      return asString(readNested(status, ['containerID']))
    }
    const expected = await containerId()
    if (!expected) throw new FleetReadError('container_unavailable', 'The requested container has no observed ID.')
    const tailLines = 50
    const limitBytes = 16384
    const query = new URLSearchParams({
      container,
      sinceTime: start,
      timestamps: 'true',
      tailLines: String(tailLines),
      limitBytes: String(limitBytes),
    })
    const output = await read(`${resourcePath('pods', namespace)}/${pod}/log?${query}`, signal, 'text')
    if (typeof output !== 'string')
      throw new FleetReadError('fleet_invalid_response', 'The Pod log response was not text.')
    if ((await containerId()) !== expected) {
      throw new FleetReadError('container_changed', 'The container restarted while sampling Pod logs.')
    }
    const from = Date.parse(start)
    const to = Date.parse(end)
    const timestamps = output.split('\n').flatMap((line) => {
      const separator = line.indexOf(' ')
      if (separator < 0) return []
      const timestamp = Date.parse(line.slice(0, separator))
      return Number.isFinite(timestamp) ? [timestamp] : []
    })
    const inWindow = timestamps.filter((timestamp) => timestamp >= from && timestamp <= to)
    return {
      source: 'kubernetes_pod_log',
      namespace,
      pod,
      pod_uid,
      container,
      start,
      end,
      sample: {
        tail_lines: tailLines,
        limit_bytes: limitBytes,
        observed_lines: inWindow.length,
        after_window_lines: timestamps.filter((timestamp) => timestamp > to).length,
        first_observed_at: inWindow.length ? new Date(Math.min(...inWindow)).toISOString() : null,
        last_observed_at: inWindow.length ? new Date(Math.max(...inWindow)).toISOString() : null,
      },
    }
  },
)

export const podLogCoverageToolName = 'pod_log_coverage'
export const podLogCoverageToolDefinition = describeTools({ [podLogCoverageToolName]: podLogCoverage })[0]!
export const readPodLogCoverage = podLogCoverage.call

const createNativeReader =
  (source: string, base: string, fetchResource: (url: URL, init: RequestInit) => Promise<Response>): Read =>
  async (path, caller) => {
    const deadline = AbortSignal.timeout(8000)
    const signal = AbortSignal.any([deadline, caller])
    try {
      const result = await fetchResource(new URL(path, base), {
        method: 'GET',
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal,
      })
      if (!result.ok) {
        void result.body?.cancel().catch(() => undefined)
        throw new FleetReadError(`${source}_http_error`, `${source} returned HTTP ${result.status}.`)
      }
      return JSON.parse(await readBoundedText(result, 1024 * 1024, signal))
    } catch (error) {
      if (error instanceof FleetReadError) throw error
      if (deadline.aborted) throw new FleetReadError('fleet_timeout', `${source} did not respond within eight seconds.`)
      if (error instanceof BodyTooLargeError)
        throw new FleetReadError('fleet_response_too_large', `${source} response exceeded one MiB.`)
      throw new FleetReadError(`${source}_unavailable`, `${source} is unavailable from this runner.`)
    }
  }

export const createTemporalReader = (fetchResource: (url: URL, init: RequestInit) => Promise<Response> = fetch) =>
  createNativeReader('temporal', 'http://temporal-frontend.temporal.svc.cluster.local:7243', fetchResource)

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

const flinkDeployments = ['torghut-ta', 'market-data-archive'] as const
type FlinkDeployment = (typeof flinkDeployments)[number]
type FlinkReaders = { kube: Read; flink: Record<FlinkDeployment, Read> }
const flinkId = z.string().regex(/^[a-f0-9]{32}$/)
const kafkaPartition = z.strictObject({
  vertex_id: flinkId.describe('Source vertex ID returned for the active job'),
  topic_label: z
    .string()
    .max(249)
    .regex(/^[A-Za-z0-9_-]+$/)
    .describe('Topic label in the Flink metric scope, e.g. torghut_quotes_v1'),
  partition: z.int().min(0).max(2_147_483_647),
})
const flinkMetricIds = z.array(z.object({ id: z.string() }))
const flinkOffsetMetrics = z.array(z.object({ id: z.string(), value: z.string().regex(/^(?:-1|\d{1,19})$/) }))

const readFlinkKafkaOffsets = async (
  path: string,
  { topic_label, partition }: z.output<typeof kafkaPartition>,
  read: Read,
  signal: AbortSignal,
) => {
  const metrics = flinkMetricIds.safeParse(await read(path, signal))
  if (!metrics.success) throw new FleetReadError('flink_invalid_response', 'Flink returned an invalid metric list.')

  const scope = `.KafkaSourceReader.topic.${topic_label}.partition.${partition}.`
  const ids = new Set(
    metrics.data
      .map(({ id }) => id)
      .filter(
        (id) =>
          /^[0-9]+\.[A-Za-z0-9_.-]{1,500}$/.test(id) &&
          (id.endsWith(scope + 'currentOffset') || id.endsWith(scope + 'committedOffset')),
      ),
  )
  if (ids.size === 0) return []
  if (ids.size > 8)
    throw new FleetReadError('flink_metric_limit', 'More than eight offset metrics matched the requested partition.')

  const query = new URLSearchParams({ get: [...ids].join(',') })
  const offsets = flinkOffsetMetrics.safeParse(await read(`${path}?${query}`, signal))
  if (!offsets.success) throw new FleetReadError('flink_invalid_response', 'Flink returned invalid Kafka offsets.')
  return offsets.data.filter(({ id }) => ids.has(id))
}

export const createFlinkReaders = (
  kube: Read,
  fetchResource: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): FlinkReaders => ({
  kube,
  flink: Object.fromEntries(
    flinkDeployments.map((name) => [
      name,
      createNativeReader('flink', `http://${name}-rest.torghut.svc.cluster.local:8081`, fetchResource),
    ]),
  ) as FlinkReaders['flink'],
})

const flinkTool = defineToolFor<FlinkReaders>()(
  'Read the active Torghut Flink job, vertex I/O, checkpoint receipts and optional Kafka partition offsets from the JobManager.',
  z.strictObject({ deployment: z.enum(flinkDeployments), kafka_partition: kafkaPartition.optional() }),
  async ({ deployment, kafka_partition }, { kube, flink }, signal) => {
    const object = await readObject('flinkdeployments', 'torghut', deployment, kube, signal)
    const job = summarize('flinkdeployments', object)
    const id = flinkId.safeParse(readNested(object, ['status', 'jobStatus', 'jobId']))
    if (!id.success)
      throw new FleetReadError('flink_job_unavailable', 'The operator did not report a valid active job ID.')
    const read = flink[deployment]
    const [details, checkpoints] = await Promise.all([
      read(`/jobs/${id.data}`, signal),
      read(`/jobs/${id.data}/checkpoints`, signal),
    ])
    if (readNested(details, ['jid']) !== id.data)
      throw new FleetReadError('fleet_identity_mismatch', 'The Flink response did not match the active job ID.')
    const vertices = list(readNested(details, ['vertices']))
    const counts = asRecord(readNested(checkpoints, ['counts']))
    if (!Array.isArray(readNested(details, ['vertices'])) || !counts)
      throw new FleetReadError('flink_invalid_response', 'Flink returned incomplete job or checkpoint data.')

    let kafkaEvidence
    if (kafka_partition) {
      if (!vertices.some((vertex) => readNested(vertex, ['id']) === kafka_partition.vertex_id))
        throw new FleetReadError(
          'fleet_identity_mismatch',
          'The source vertex does not belong to the active Flink job.',
        )
      const path = `/jobs/${id.data}/vertices/${kafka_partition.vertex_id}/metrics`
      kafkaEvidence = { ...kafka_partition, offsets: await readFlinkKafkaOffsets(path, kafka_partition, read, signal) }
    }
    return {
      source: 'flink_jobmanager',
      observed_at: new Date().toISOString(),
      deployment: job,
      job: fields(details, ['jid', 'name', 'state', 'start-time', 'end-time']),
      vertices: vertices.slice(0, 64).map((vertex) => ({
        ...fields(vertex, ['id', 'name', 'status', 'parallelism']),
        io: fields(readNested(vertex, ['metrics']), [
          'read-records',
          'read-records-complete',
          'write-records',
          'write-records-complete',
        ]),
      })),
      vertices_truncated: vertices.length > 64,
      ...(kafkaEvidence && { kafka_partition: kafkaEvidence }),
      checkpoints: {
        counts: fields(counts, ['restored', 'total', 'in_progress', 'completed', 'failed']),
        latest_completed: fields(readNested(checkpoints, ['latest', 'completed']), [
          'id',
          'status',
          'trigger_timestamp',
          'latest_ack_timestamp',
          'end_to_end_duration',
        ]),
        latest_failed: fields(readNested(checkpoints, ['latest', 'failed']), [
          'id',
          'status',
          'trigger_timestamp',
          'failure_timestamp',
        ]),
        latest_restore: fields(readNested(checkpoints, ['latest', 'restored']), ['id', 'restore_timestamp']),
      },
    }
  },
)

export const flinkToolName = 'get_flink_job_evidence'
export const flinkToolDefinition = describeTools({ [flinkToolName]: flinkTool })[0]!
export const readFlinkEvidence = flinkTool.call

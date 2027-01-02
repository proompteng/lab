import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'

import { expect, test } from 'bun:test'
import YAML from 'yaml'
import { executionControllerPlanHash } from '../../../../../services/bayn/src/execution/controller-plan'

const repoRoot = new URL('../../../../../', import.meta.url)
const readRepoFile = (path: string): string => readFileSync(new URL(path, repoRoot), 'utf8')
const readManifest = (path: string): Record<string, any> => YAML.parse(readRepoFile(path))

test('Bayn workloads retain two revisions and use bounded memory scratch on read-only roots', () => {
  const valkey = readManifest('argocd/applications/bayn-valkey/valkey.yaml')
  expect(valkey.spec.storage).toMatchObject({ storageClassName: 'ssd', capacity: '10Gi', retainAfterDeleted: false })
  for (const name of [
    'deployment',
    'execution-controller',
    'broker-feed',
    'daily-scorecard-worker',
    'research-worker',
    'telemetry',
    'egress-proxy',
  ]) {
    const resources = YAML.parseAllDocuments(readRepoFile(`argocd/applications/bayn/${name}.yaml`)).map((doc) =>
      doc.toJS(),
    )
    const workload = resources.find((resource) => ['Deployment', 'RestateDeployment'].includes(resource.kind))
    expect(workload.spec.revisionHistoryLimit).toBe(2)
    const { containers, volumes } = workload.spec.template.spec
    for (const container of containers) {
      expect(container.securityContext.readOnlyRootFilesystem).toBe(true)
      expect(container.volumeMounts).toContainEqual({ name: 'tmp', mountPath: '/tmp' })
    }
    expect(volumes).toContainEqual({
      name: 'tmp',
      emptyDir: { medium: 'Memory', sizeLimit: expect.stringMatching(/^[1-9]\d*(Mi|Gi)$/) },
    })
    for (const volume of volumes) {
      expect(volume.hostPath).toBeUndefined()
      expect(volume.ephemeral).toBeUndefined()
      expect(volume.persistentVolumeClaim).toBeUndefined()
      if (volume.emptyDir) {
        expect(volume.emptyDir.medium).toBe('Memory')
        expect(volume.emptyDir.sizeLimit).toMatch(/^[1-9]\d*(Mi|Gi)$/)
      }
    }
  }
})

test('Bayn owns a protected three-instance synchronous CNPG cluster', () => {
  const cluster = readManifest('argocd/applications/bayn/postgres-cluster.yaml')

  expect(cluster.metadata.name).toBe('bayn-db')
  expect(cluster.metadata.annotations['argocd.argoproj.io/sync-wave']).toBe('-5')
  expect(cluster.metadata.annotations['argocd.argoproj.io/sync-options']).toBe('Prune=false,Delete=false')
  expect(cluster.spec).toMatchObject({
    instances: 3,
    enablePDB: true,
    enableSuperuserAccess: false,
    managed: {
      roles: [
        {
          name: 'bayn_research',
          ensure: 'present',
          login: true,
          inherit: false,
          superuser: false,
          createdb: false,
          createrole: false,
          replication: false,
          bypassrls: false,
          connectionLimit: 2,
          passwordSecret: { name: 'bayn-research-db' },
        },
        {
          name: 'bayn_audit_ro',
          ensure: 'present',
          login: true,
          inherit: false,
          superuser: false,
          createdb: false,
          createrole: false,
          replication: false,
          bypassrls: false,
          passwordSecret: { name: 'bayn-audit-ro-db' },
        },
        {
          name: 'bayn_research_writer',
          ensure: 'present',
          login: true,
          inherit: false,
          superuser: false,
          createdb: false,
          createrole: false,
          replication: false,
          bypassrls: false,
          connectionLimit: 6,
          passwordSecret: { name: 'bayn-research-writer-db' },
        },
        {
          name: 'greg',
          ensure: 'present',
          login: true,
          inherit: true,
          superuser: false,
          createdb: false,
          createrole: false,
          replication: false,
          bypassrls: false,
          disablePassword: true,
          inRoles: ['bayn_app', 'pg_read_all_data', 'pg_read_all_stats'],
        },
      ],
    },
    postgresql: { synchronous: { method: 'any', number: 1, dataDurability: 'required' } },
    walStorage: { storageClass: 'ssd', size: '32Gi', resizeInUseVolumes: false },
    primaryUpdateMethod: 'switchover',
    primaryUpdateStrategy: 'unsupervised',
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            {
              matchExpressions: [{ key: 'network.proompteng.ai/100g', operator: 'In', values: ['true'] }],
            },
          ],
        },
      },
      podAntiAffinityType: 'preferred',
      topologyKey: 'kubernetes.io/hostname',
    },
    topologySpreadConstraints: [
      {
        maxSkew: 1,
        minDomains: 2,
        topologyKey: 'kubernetes.io/hostname',
        whenUnsatisfiable: 'DoNotSchedule',
        nodeTaintsPolicy: 'Honor',
        labelSelector: {
          matchLabels: {
            'cnpg.io/cluster': 'bayn-db',
            'cnpg.io/podRole': 'instance',
          },
        },
      },
    ],
    storage: {
      storageClass: 'ssd',
      size: '500Gi',
      resizeInUseVolumes: false,
    },
    resources: {
      requests: { cpu: '250m', memory: '4Gi' },
      limits: { cpu: '4', memory: '12Gi' },
    },
    bootstrap: {
      initdb: {
        database: 'bayn',
        owner: 'bayn_app',
        encoding: 'UTF8',
        dataChecksums: true,
      },
    },
  })
  expect(cluster.spec.minSyncReplicas).toBeUndefined()
  expect(cluster.spec.maxSyncReplicas).toBeUndefined()
  expect(cluster.spec.managed.roles).toHaveLength(4)
  const writerRole = cluster.spec.managed.roles.find((role: { name: string }) => role.name === 'bayn_research_writer')
  expect(writerRole).toBeDefined()
  expect(writerRole.inRoles).toBeUndefined()
  const writerSecret = readManifest('argocd/applications/bayn/bayn-research-writer-db-sealedsecret.yaml')
  expect(writerSecret).toMatchObject({
    apiVersion: 'bitnami.com/v1alpha1',
    kind: 'SealedSecret',
    metadata: {
      name: 'bayn-research-writer-db',
      namespace: 'bayn',
      annotations: {
        'argocd.argoproj.io/sync-wave': '-6',
        'argocd.proompteng.ai/wait-for-sealed-secret': 'true',
      },
    },
    spec: {
      template: {
        metadata: {
          labels: { 'cnpg.io/reload': 'true' },
          name: 'bayn-research-writer-db',
          namespace: 'bayn',
        },
        type: 'kubernetes.io/basic-auth',
      },
    },
  })
  expect(Number(writerSecret.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(
    Number(cluster.metadata.annotations['argocd.argoproj.io/sync-wave']),
  )
  expect(Object.keys(writerSecret.spec.encryptedData).sort()).toEqual(['password', 'username'])
  expect(writerSecret.spec.encryptedData.username.length).toBeGreaterThan(100)
  expect(writerSecret.spec.encryptedData.password.length).toBeGreaterThan(100)
  expect(writerSecret.spec.template.data).toBeUndefined()
  expect(readManifest('argocd/applications/bayn/kustomization.yaml').resources).toContain(
    'bayn-research-writer-db-sealedsecret.yaml',
  )
  for (const manifest of [
    'argocd/applications/bayn/deployment.yaml',
    'argocd/applications/bayn/execution-controller.yaml',
    'argocd/applications/bayn/execution-activation.yaml',
    'argocd/applications/bayn/research-worker.yaml',
    'argocd/applications/bayn/daily-scorecard-worker.yaml',
    'argocd/applications/bayn/broker-feed.yaml',
  ]) {
    expect(readRepoFile(manifest)).not.toContain('bayn-research-writer-db')
  }
  const resources = YAML.parseAllDocuments(readRepoFile('argocd/applications/rook-ceph/storageclasses.yaml')).map(
    (document) => document.toJS(),
  )
  const storage = resources.find(
    (resource) => resource.kind === 'StorageClass' && resource.metadata.name === cluster.spec.storage.storageClass,
  )
  expect(storage).toMatchObject({
    provisioner: 'rook-ceph.rbd.csi.ceph.com',
    parameters: { clusterID: 'rook-ceph', pool: 'ssd' },
  })
  expect(resources).toContainEqual(
    expect.objectContaining({
      kind: 'CephBlockPool',
      metadata: expect.objectContaining({ name: storage.parameters.pool }),
      spec: expect.objectContaining({ deviceClass: 'ssd', failureDomain: 'host' }),
    }),
  )
  expect(cluster.spec.imageName).toBe(
    'ghcr.io/cloudnative-pg/postgresql:18.7-system-trixie@sha256:13f5dc1b42c5d96233724be976740df031136ca013f98a56a2877a62b362b453',
  )
  expect(cluster.spec.postgresql.shared_preload_libraries).toEqual(['pg_stat_statements'])
  expect(cluster.spec.postgresql.parameters).toMatchObject({
    max_connections: '250',
    shared_buffers: '3GB',
    effective_cache_size: '9GB',
    work_mem: '64MB',
    default_toast_compression: 'lz4',
    random_page_cost: '1.5',
    min_wal_size: '4GB',
    max_wal_size: '12GB',
    checkpoint_timeout: '15min',
    checkpoint_completion_target: '0.9',
    autovacuum_vacuum_scale_factor: '0.02',
    autovacuum_analyze_scale_factor: '0.01',
    autovacuum_vacuum_cost_limit: '1000',
    autovacuum_vacuum_cost_delay: '2ms',
    log_autovacuum_min_duration: '1000ms',
    'pg_stat_statements.track': 'top',
    log_lock_waits: 'on',
    deadlock_timeout: '1s',
    log_min_duration_statement: '1000ms',
    log_parameter_max_length: '0',
    log_parameter_max_length_on_error: '0',
    track_io_timing: 'on',
    track_wal_io_timing: 'on',
  })
  expect(cluster.spec.monitoring.customQueriesConfigMap).toEqual([
    { name: 'cnpg-default-monitoring', key: 'queries' },
    { name: 'bayn-postgres-monitoring', key: 'queries' },
    { name: 'bayn-postgres-monitoring', key: 'financial-queries' },
  ])
  const monitor = readManifest('argocd/applications/bayn/postgres-monitoring.yaml')
  expect(monitor.metadata.labels['cnpg.io/reload']).toBe('true')
  expect(readManifest('argocd/applications/bayn/kustomization.yaml').resources).toContain('postgres-monitoring.yaml')
  const commonQueries = YAML.parse(monitor.data.queries)
  for (const query of Object.values(commonQueries) as Record<string, unknown>[])
    expect(query.target_databases).toBeUndefined()
  const queries = { ...commonQueries, ...YAML.parse(monitor.data['financial-queries']) }
  expect(Object.keys(queries).sort()).toEqual([
    'bayn_generation_index',
    'bayn_io',
    'bayn_io_timing',
    'bayn_native_arrivals',
    'bayn_replication',
    'bayn_table_storage',
    'bayn_waits',
  ])
  expect(queries.bayn_io.runonserver).toBe('>=18.0.0 <19.0.0')
  expect(queries.bayn_replication.primary).toBe(true)
  expect(queries.bayn_native_arrivals.primary).toBe(true)
  expect(queries.bayn_native_arrivals.target_databases).toEqual(['bayn'])
  expect(queries.bayn_table_storage.primary).toBe(true)
  expect(queries.bayn_table_storage.target_databases).toEqual(['bayn'])
  expect(queries.bayn_table_storage.query).toContain("'autonomous_cycle_paper_closures'")
  expect(queries.bayn_table_storage.query).toContain("'native_protection_cancel_commands'")
  expect(queries.bayn_table_storage.metrics.map((entry: Record<string, unknown>) => Object.keys(entry)[0])).toEqual([
    'table_name',
    'total_bytes',
    'live_tuples',
    'dead_tuples',
    'mod_since_analyze',
    'seq_scans_total',
    'idx_scans_total',
  ])
  expect(queries.bayn_generation_index.primary).toBe(true)
  expect(queries.bayn_generation_index.query).toContain('autonomous_cycle_shadow_decisions_generation_idx')
  expect(queries.bayn_generation_index.metrics.map((entry: Record<string, unknown>) => Object.keys(entry)[0])).toEqual([
    'valid',
    'ready',
    'scans_total',
    'tuples_read_total',
    'tuples_fetched_total',
  ])
})

test('Bayn preserves three ledger identities across the two 100G hosts', () => {
  const ledger = readManifest('argocd/applications/bayn/tigerbeetle-cluster.yaml')
  expect(ledger.spec).toMatchObject({
    clusterID: '122731676035874920802382025803517750735',
    replicas: 3,
    storage: { className: 'ssd', size: '100Gi' },
    nodeSelector: { 'network.proompteng.ai/100g': 'true' },
    pdb: { enabled: true, minAvailable: 2 },
    deletionPolicy: 'Retain',
    topologySpreadConstraints: [
      {
        maxSkew: 1,
        minDomains: 2,
        topologyKey: 'kubernetes.io/hostname',
        whenUnsatisfiable: 'DoNotSchedule',
        nodeTaintsPolicy: 'Honor',
        labelSelector: { matchLabels: { 'app.kubernetes.io/instance': 'ledger' } },
      },
    ],
  })
  expect(ledger.spec.tolerations).toBeUndefined()
  expect(ledger.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution).toBeUndefined()
  expect(ledger.spec.affinity.podAntiAffinity.preferredDuringSchedulingIgnoredDuringExecution).toHaveLength(1)
})

test('Bayn compares admitted resources and waits for controller health even on an in-sync retry', () => {
  const { spec } = readManifest('argocd/applicationsets/product.yaml')
  const elements = spec.generators[0].matrix.generators[1].list.elements
  const bayn = elements.find((element: { name: string }) => element.name === 'bayn')
  const defaults: string[] = spec.template.spec.syncPolicy.syncOptions
  const options = bayn.syncOptions ?? defaults

  expect(bayn.annotations['argocd.argoproj.io/compare-options']).toBe('ServerSideDiff=true,IncludeMutationWebhook=true')
  expect(options).not.toContain('ApplyOutOfSyncOnly=true')
  expect(options).toEqual(defaults.filter((option) => option !== 'ApplyOutOfSyncOnly=true'))
})

test('Bayn keeps the read plane and serialized execution service tolerant of one node loss', () => {
  const deployment = readManifest('argocd/applications/bayn/deployment.yaml')
  const egressProxyResources = YAML.parseAllDocuments(readRepoFile('argocd/applications/bayn/egress-proxy.yaml')).map(
    (document) => document.toJSON(),
  )
  const egressProxy = egressProxyResources.find((manifest) => manifest.kind === 'Deployment')
  const egressProxyService = egressProxyResources.find((manifest) => manifest.kind === 'Service')
  const egressProxyDisruptionBudget = egressProxyResources.find((manifest) => manifest.kind === 'PodDisruptionBudget')
  const controller = readManifest('argocd/applications/bayn/execution-controller.yaml')
  const controllerDisruptionBudget = readManifest('argocd/applications/bayn/execution-controller-pdb.yaml')
  const activation = YAML.parseAllDocuments(readRepoFile('argocd/applications/bayn/execution-activation.yaml'))
    .map((document) => document.toJSON())
    .find((manifest) => manifest.kind === 'Job')
  const disruptionBudget = readManifest('argocd/applications/bayn/status-pdb.yaml')
  const kustomization = readManifest('argocd/applications/bayn/kustomization.yaml')

  expect(deployment.spec.replicas).toBe(2)
  expect(deployment.spec.template.spec.containers[0].startupProbe).toMatchObject({
    httpGet: { path: '/livez', port: 'http' },
    periodSeconds: 2,
    timeoutSeconds: 3,
    failureThreshold: 30,
  })
  expect(deployment.spec.template.spec.nodeSelector).toEqual({ 'network.proompteng.ai/100g': 'true' })
  expect(deployment.spec.template.spec.topologySpreadConstraints).toEqual([
    {
      maxSkew: 1,
      minDomains: 2,
      topologyKey: 'kubernetes.io/hostname',
      whenUnsatisfiable: 'DoNotSchedule',
      nodeTaintsPolicy: 'Honor',
      matchLabelKeys: ['pod-template-hash'],
      labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn' } },
    },
  ])
  expect(disruptionBudget).toMatchObject({
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name: 'bayn-status' },
    spec: {
      minAvailable: 1,
      unhealthyPodEvictionPolicy: 'AlwaysAllow',
      selector: { matchLabels: { 'app.kubernetes.io/name': 'bayn' } },
    },
  })
  expect(kustomization.resources).toContain('status-pdb.yaml')

  expect(egressProxy.spec).toMatchObject({
    replicas: 2,
    strategy: {
      type: 'RollingUpdate',
      rollingUpdate: { maxSurge: 1, maxUnavailable: 0 },
    },
  })
  const egressProxySquid = egressProxy.spec.template.spec.containers.find(
    (container: { name: string }) => container.name === 'squid',
  )
  expect(egressProxy.spec.template.spec.automountServiceAccountToken).toBe(false)
  expect(egressProxySquid.ports).toEqual([
    { name: 'proxy', containerPort: 3128, protocol: 'TCP' },
    { name: 'marketdata', containerPort: 3130, protocol: 'TCP' },
    { name: 'opencode', containerPort: 3129, protocol: 'TCP' },
    { name: 'jev-replay', containerPort: 3131, protocol: 'TCP' },
  ])
  expect(egressProxyService.spec.ports).toEqual([
    { name: 'proxy', port: 3128, targetPort: 'proxy', protocol: 'TCP' },
    { name: 'marketdata', port: 3130, targetPort: 'marketdata', protocol: 'TCP' },
    { name: 'opencode', port: 3129, targetPort: 'opencode', protocol: 'TCP' },
    { name: 'jev-replay', port: 3131, targetPort: 'jev-replay', protocol: 'TCP' },
  ])
  expect(egressProxy.spec.template.spec.nodeSelector).toEqual({ 'network.proompteng.ai/100g': 'true' })
  expect(egressProxy.spec.template.spec.topologySpreadConstraints).toEqual([
    {
      maxSkew: 1,
      minDomains: 2,
      topologyKey: 'kubernetes.io/hostname',
      whenUnsatisfiable: 'DoNotSchedule',
      nodeTaintsPolicy: 'Honor',
      matchLabelKeys: ['pod-template-hash'],
      labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-egress-proxy' } },
    },
  ])
  expect(egressProxyDisruptionBudget).toMatchObject({
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name: 'bayn-egress-proxy' },
    spec: {
      minAvailable: 1,
      unhealthyPodEvictionPolicy: 'AlwaysAllow',
      selector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-egress-proxy' } },
    },
  })

  expect(controller.spec.replicas).toBe(2)
  expect(controller.spec.template.spec.containers[0].ports).toContainEqual({
    name: 'probe',
    containerPort: 9081,
    protocol: 'TCP',
  })
  expect(controller.spec.template.spec.containers[0].readinessProbe).toEqual({
    httpGet: { path: '/startup-ready', port: 9081 },
    periodSeconds: 5,
    timeoutSeconds: 2,
    failureThreshold: 2,
  })
  expect(controller.spec.template.spec.containers[0].env).toContainEqual({
    name: 'BAYN_REPORTING_ALLOWED',
    value: 'false',
  })
  expect(controller.spec.template.spec.nodeSelector).toEqual({ 'network.proompteng.ai/100g': 'true' })
  expect(controller.spec.template.spec.topologySpreadConstraints).toEqual([
    {
      maxSkew: 1,
      minDomains: 2,
      topologyKey: 'kubernetes.io/hostname',
      whenUnsatisfiable: 'DoNotSchedule',
      nodeTaintsPolicy: 'Honor',
      matchLabelKeys: ['pod-template-hash'],
      labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-execution-controller' } },
    },
  ])
  expect(controllerDisruptionBudget).toMatchObject({
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name: 'bayn-execution-controller' },
    spec: {
      minAvailable: 1,
      unhealthyPodEvictionPolicy: 'AlwaysAllow',
      selector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-execution-controller' } },
    },
  })
  expect(kustomization.resources).toContain('execution-controller-pdb.yaml')
  expect(activation.spec.template.spec.nodeSelector).toEqual({ 'network.proompteng.ai/100g': 'true' })
})

test('the CNPG platform installs the pinned Barman Cloud plugin', () => {
  const platform = readManifest('argocd/applications/cloudnative-pg/kustomization.yaml')
  const patches = platform.patches.map((patch: { patch: string }) => patch.patch).join('\n')
  const sidecarSecretPatch = platform.patches.find(
    (patch: { target?: { kind?: string } }) => patch.target?.kind === 'Secret',
  )
  const encodedSidecarImage = sidecarSecretPatch.patch.match(/path: \/data\/SIDECAR_IMAGE\n\s+value: (\S+)/)?.[1]

  expect(platform.resources).toContain(
    'https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/v0.16.0/manifest.yaml',
  )
  expect(patches).toContain(
    'ghcr.io/cloudnative-pg/plugin-barman-cloud:v0.16.0@sha256:6404a416718bd7aad943c67a25a7bb20d0558b43edfeab0bf167f013ca435882',
  )
  expect(encodedSidecarImage).toBeDefined()
  expect(Buffer.from(encodedSidecarImage ?? '', 'base64').toString('utf8')).toBe(
    'ghcr.io/cloudnative-pg/plugin-barman-cloud-sidecar:v0.16.0@sha256:c669259e20ed1e11fad821f735c396c19d929985aa05b9544b13ecc8b5a386d0',
  )
  expect(sidecarSecretPatch.target.name).toBe('plugin-barman-cloud-5kkd8f288d')
})

test('Bayn backups use an isolated protected plugin object store and bounded schedule', () => {
  const bucket = readManifest('argocd/applications/bayn/objectbucketclaim.yaml')
  const objectStore = readManifest('argocd/applications/bayn/postgres-objectstore.yaml')
  const cluster = readManifest('argocd/applications/bayn/postgres-cluster.yaml')
  const schedule = readManifest('argocd/applications/bayn/postgres-scheduled-backup.yaml')
  const kustomization = readManifest('argocd/applications/bayn/kustomization.yaml')
  const restoreRunbook = readRepoFile('docs/bayn/cnpg-backup-restore.md')

  expect(bucket.metadata.name).toBe('cnpg-bayn-db')
  expect(bucket.metadata.annotations['argocd.argoproj.io/sync-options']).toBe('Prune=false,Delete=false')
  expect(bucket.spec).toEqual({ bucketName: 'cnpg-bayn', storageClassName: 'rook-ceph-bucket' })
  expect(objectStore.metadata.name).toBe('bayn-db')
  expect(objectStore.metadata.annotations['argocd.argoproj.io/sync-options']).toBe(
    'Prune=false,Delete=false,SkipDryRunOnMissingResource=true',
  )
  expect(objectStore.spec).toMatchObject({
    retentionPolicy: '14d',
    instanceSidecarConfiguration: {
      logLevel: 'info',
      retentionPolicyIntervalSeconds: 1800,
      resources: {
        requests: { cpu: '100m', memory: '128Mi' },
        limits: { cpu: '500m', memory: '1Gi' },
      },
    },
    configuration: {
      destinationPath: 's3://cnpg-bayn/',
      endpointURL: 'http://rook-ceph-rgw-objectstore.rook-ceph.svc.cluster.local:80',
      s3Credentials: {
        accessKeyId: { name: 'cnpg-bayn-db', key: 'AWS_ACCESS_KEY_ID' },
        secretAccessKey: { name: 'cnpg-bayn-db', key: 'AWS_SECRET_ACCESS_KEY' },
      },
      data: { compression: 'snappy', jobs: 1, additionalCommandArgs: ['--max-bandwidth', '8MB'] },
      wal: { compression: 'snappy', maxParallel: 2 },
    },
  })
  expect(cluster.spec.backup).toBeUndefined()
  expect(cluster.spec.plugins).toEqual([
    {
      name: 'barman-cloud.cloudnative-pg.io',
      isWALArchiver: true,
      parameters: { barmanObjectName: 'bayn-db', serverName: 'bayn-db-live' },
    },
  ])
  expect(schedule.spec).toEqual({
    schedule: '0 0 3 * * *',
    immediate: true,
    backupOwnerReference: 'cluster',
    target: 'prefer-standby',
    method: 'plugin',
    pluginConfiguration: { name: 'barman-cloud.cloudnative-pg.io' },
    cluster: { name: 'bayn-db' },
  })
  expect(kustomization.resources).toEqual(
    expect.arrayContaining([
      'objectbucketclaim.yaml',
      'postgres-objectstore.yaml',
      'postgres-cluster.yaml',
      'postgres-scheduled-backup.yaml',
    ]),
  )
  expect(restoreRunbook).toContain('name: bayn-db-proof-UTC_SUFFIX')
})

test('Bayn and its database have explicit network paths and existing CNPG telemetry', () => {
  const policies = YAML.parseAllDocuments(readRepoFile('argocd/applications/bayn/networkpolicy.yaml')).map((document) =>
    document.toJSON(),
  )
  const applicationPolicy = policies.find((policy) => policy.metadata.name === 'bayn')
  const databasePolicy = policies.find((policy) => policy.metadata.name === 'bayn-db')
  const egressProxyPolicy = policies.find((policy) => policy.metadata.name === 'bayn-egress-proxy')
  const brokerFeed = readManifest('argocd/applications/bayn/broker-feed.yaml')
  expect(Number(egressProxyPolicy.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(
    Number(brokerFeed.metadata.annotations['argocd.argoproj.io/sync-wave']),
  )
  const alloy = readRepoFile('argocd/applications/observability/cluster-metrics-alloy-config.river')

  expect(applicationPolicy.spec.egress).toContainEqual({
    to: [{ podSelector: { matchLabels: { 'cnpg.io/cluster': 'bayn-db' } } }],
    ports: [{ port: 5432, protocol: 'TCP' }],
  })
  expect(databasePolicy.spec.podSelector.matchLabels).toEqual({ 'cnpg.io/cluster': 'bayn-db' })
  expect(databasePolicy.spec.policyTypes).toEqual(['Ingress'])
  expect(databasePolicy.spec.ingress).toHaveLength(5)
  expect(databasePolicy.spec.ingress).toEqual(
    expect.arrayContaining([
      {
        from: [
          { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn' } } },
          { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-execution-controller' } } },
        ],
        ports: [{ port: 5432, protocol: 'TCP' }],
      },
      {
        from: [{ podSelector: { matchLabels: { 'cnpg.io/cluster': 'bayn-db' } } }],
        ports: [{ port: 5432, protocol: 'TCP' }],
      },
      {
        from: [
          { podSelector: { matchLabels: { 'cnpg.io/cluster': 'bayn-db' } } },
          { ipBlock: { cidr: '10.244.0.0/31' } },
          { ipBlock: { cidr: '10.244.3.0/31' } },
          { ipBlock: { cidr: '10.244.5.0/31' } },
        ],
        ports: [{ port: 8000, protocol: 'TCP' }],
      },
      {
        from: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cloudnative-pg' } },
            podSelector: { matchLabels: { 'app.kubernetes.io/name': 'cloudnative-pg' } },
          },
        ],
        ports: [
          { port: 5432, protocol: 'TCP' },
          { port: 8000, protocol: 'TCP' },
        ],
      },
      {
        from: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'observability' } },
            podSelector: { matchLabels: { 'app.kubernetes.io/name': 'observability-cluster-metrics-alloy' } },
          },
        ],
        ports: [{ port: 9187, protocol: 'TCP' }],
      },
    ]),
  )
  expect(egressProxyPolicy.spec.ingress).toHaveLength(4)
  expect(egressProxyPolicy.spec.ingress).toContainEqual({
    from: [
      {
        podSelector: {
          matchExpressions: [{ key: 'app', operator: 'In', values: ['torghut-ws', 'torghut-ws-sip'] }],
        },
      },
    ],
    ports: [{ port: 3130, protocol: 'TCP' }],
  })
  expect(egressProxyPolicy.spec.ingress).toContainEqual({
    from: [
      { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn' } } },
      { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-execution-controller' } } },
      { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-research' } } },
      { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-broker-feed' } } },
    ],
    ports: [{ port: 3128, protocol: 'TCP' }],
  })
  expect(egressProxyPolicy.spec.ingress).toContainEqual({
    from: [
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'opencode' } },
        podSelector: { matchLabels: { 'app.kubernetes.io/name': 'opencode-research' } },
      },
    ],
    ports: [{ port: 3129, protocol: 'TCP' }],
  })
  expect(egressProxyPolicy.spec.ingress).toContainEqual({
    from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-jev-replay' } } }],
    ports: [{ port: 3131, protocol: 'TCP' }],
  })
  const researchPolicies = YAML.parseAllDocuments(
    readRepoFile('argocd/applications/bayn/research-networkpolicy.yaml'),
  ).map((document) => document.toJSON())
  expect(researchPolicies.map((policy) => policy.metadata.name)).toEqual([
    'bayn-research',
    'bayn-db-research-ingress',
    'bayn-jev-replay',
  ])
  const researchPolicy = researchPolicies.find((policy) => policy.metadata.name === 'bayn-research')
  const jevReplayPolicy = researchPolicies.find((policy) => policy.metadata.name === 'bayn-jev-replay')
  expect(jevReplayPolicy).toEqual({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: 'bayn-jev-replay',
      labels: {
        'app.kubernetes.io/name': 'bayn-jev-replay',
        'app.kubernetes.io/part-of': 'bayn',
      },
    },
    spec: {
      podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-jev-replay' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
              podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
            },
          ],
          ports: [
            { port: 53, protocol: 'UDP' },
            { port: 53, protocol: 'TCP' },
          ],
        },
        {
          to: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-egress-proxy' } } }],
          ports: [{ port: 3131, protocol: 'TCP' }],
        },
      ],
    },
  })
  expect(researchPolicy.spec.egress).toContainEqual({
    to: [
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'rook-ceph' } },
        podSelector: { matchLabels: { app: 'rook-ceph-rgw', rook_cluster: 'rook-ceph' } },
      },
    ],
    ports: [{ port: 8080, protocol: 'TCP' }],
  })
  expect(readRepoFile('argocd/applications/rook-ceph/cluster-values.yaml')).toContain(
    'rgw_frontends: "beast port=8080 tcp_nodelay=1"',
  )
  expect(alloy).toContain('label = "cnpg.io/cluster"')
  expect(alloy).toContain('job_name        = "cnpg-postgres"')
})

test('the native Restate controller is the only rendered Bayn lifecycle owner', () => {
  const deployment = readManifest('argocd/applications/bayn/deployment.yaml')
  const controller = readManifest('argocd/applications/bayn/execution-controller.yaml')
  const activationSecret = readManifest('argocd/applications/bayn/alpaca-sealedsecret.yaml')
  const request = activationSecret.spec.encryptedData['capital-activation-request']
  const encodedIdentity = activationSecret.metadata.annotations['proompteng.ai/bayn.mandate-identity']
  const activationDocuments = YAML.parseAllDocuments(
    readRepoFile('argocd/applications/bayn/execution-activation.yaml'),
  ).map((document) => document.toJSON())
  const activation = activationDocuments.find((manifest) => manifest.kind === 'Job')
  const activationPolicy = readManifest('argocd/applications/bayn/execution-activation-networkpolicy.yaml')
  const kustomization = readManifest('argocd/applications/bayn/kustomization.yaml')
  const environment = (manifest: Record<string, any>): Map<string, Record<string, any>> =>
    new Map(manifest.spec.template.spec.containers[0].env.map((entry: Record<string, any>) => [entry.name, entry]))
  const deploymentEnvironment = environment(deployment)
  const controllerEnvironment = environment(controller)
  const activationEnvironment = environment(activation)
  const sourceRevision = 'ee60493eb5a9b5f8572e868b6ff31c17675501a3'
  const imageDigest = 'sha256:47143f3136a8ef2bd00910ff970c75db98c2e1229f2a7c028019bd82833c5ba7'
  const imageTag = `sha-${sourceRevision}`
  const immutableImage = `registry.ide-newton.ts.net/lab/bayn:${imageTag}@${imageDigest}`
  const sharedPlanEnvironment = [
    'BAYN_CODE_REVISION',
    'BAYN_IMAGE_REPOSITORY',
    'BAYN_IMAGE_DIGEST',
    'BAYN_STRATEGY_BEHAVIOR_HASH',
    'BAYN_STRATEGY_PARAMETER_HASH',
    'BAYN_CAPITAL_ACTIVATION_REQUEST',
    'BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE',
    'BAYN_BROKER_ACCESS',
    'BAYN_CAPITAL_AUTHORITY',
    'BAYN_BROKER_PROVIDER',
    'BAYN_BROKER_ENVIRONMENT',
    'BAYN_ALPACA_BASE_URL',
    'BAYN_RECONCILIATION_INTERVAL_MS',
    'BAYN_OPERATION_TIMEOUT_MS',
    'BAYN_TIGERBEETLE_CLUSTER_ID',
    'BAYN_TIGERBEETLE_ADDRESSES',
    'BAYN_TIGERBEETLE_LEDGER',
  ]

  expect(controller.kind).toBe('RestateDeployment')
  expect(deployment.spec.strategy).toEqual({
    type: 'RollingUpdate',
    rollingUpdate: { maxSurge: 1, maxUnavailable: 0 },
  })
  const activationSecretWave = Number(activationSecret.metadata.annotations['argocd.argoproj.io/sync-wave'])
  const controllerWave = Number(controller.metadata.annotations['argocd.argoproj.io/sync-wave'])
  const activationWave = Number(activation.metadata.annotations['argocd.argoproj.io/sync-wave'])
  const deploymentWave = Number(deployment.metadata.annotations['argocd.argoproj.io/sync-wave'])

  expect([activationSecretWave, controllerWave, activationWave, deploymentWave]).toEqual([-2, -1, 0, 1])
  expect(activationSecretWave).toBeLessThan(controllerWave)
  expect(controllerWave).toBeLessThan(activationWave)
  expect(activationWave).toBeLessThan(deploymentWave)
  expect(activation.metadata.annotations).toMatchObject({
    'argocd.argoproj.io/hook': 'Sync',
    'argocd.argoproj.io/sync-wave': '0',
  })
  expect(activation.metadata.name).toBe(`bayn-execution-activate-${sourceRevision.slice(0, 12)}`)
  expect(activation.metadata.labels['app.kubernetes.io/version']).toBe(sourceRevision.slice(0, 12))
  expect(activation.spec.template.metadata.labels['app.kubernetes.io/version']).toBe(sourceRevision.slice(0, 12))
  expect(controller.spec.template.spec.containers[0].image).toBe(immutableImage)
  expect(activation.spec.template.spec.containers[0].image).toBe(immutableImage)
  expect(kustomization.images).toEqual([
    {
      name: 'bayn-main',
      newName: 'registry.ide-newton.ts.net/lab/bayn',
      newTag: imageTag,
      digest: imageDigest,
    },
    {
      name: 'bayn-broker-feed',
      newName: 'registry.ide-newton.ts.net/lab/bayn-broker-feed',
    },
  ])

  for (const name of sharedPlanEnvironment) {
    expect(controllerEnvironment.get(name)).toEqual(activationEnvironment.get(name))
  }

  const historicalReportEnvironment = [
    'BAYN_SIGNAL_SNAPSHOT_ID',
    'BAYN_SIGNAL_PUBLICATION_ASOF',
    'BAYN_SIGNAL_CALENDAR_VERSION',
    'BAYN_SIGNAL_DATA_START',
    'BAYN_SIGNAL_DATA_END',
    'BAYN_SIGNAL_LOOKBACK_START',
    'BAYN_SIGNAL_EVALUATION_START',
    'BAYN_SIGNAL_EVALUATION_END',
  ]
  for (const liveEnvironment of [deploymentEnvironment, controllerEnvironment, activationEnvironment]) {
    for (const name of historicalReportEnvironment) {
      expect(liveEnvironment.has(name)).toBe(false)
    }
    for (const name of ['BAYN_CLICKHOUSE_URL', 'BAYN_CLICKHOUSE_USERNAME', 'BAYN_CLICKHOUSE_PASSWORD']) {
      expect(liveEnvironment.has(name)).toBe(true)
    }
  }
  expect(controllerEnvironment.get('BAYN_CODE_REVISION')?.value).toBe(sourceRevision)
  expect(controllerEnvironment.get('BAYN_IMAGE_DIGEST')?.value).toBe(imageDigest)
  if (request === undefined) expect(encodedIdentity).toBeUndefined()
  const mountedMandate = controllerEnvironment.has('BAYN_CAPITAL_ACTIVATION_REQUEST')
  for (const env of [controllerEnvironment, deploymentEnvironment, activationEnvironment]) {
    expect(env.has('BAYN_CAPITAL_ACTIVATION_REQUEST')).toBe(mountedMandate)
    expect(env.get('BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE')?.value).toBe(mountedMandate ? '{}' : undefined)
  }
  expect(controllerEnvironment.get('BAYN_KAFKA_BOOTSTRAP_TIMEOUT_MS')?.value).toBe('300000')
  expect(controllerEnvironment.get('BAYN_BROKER_ACCESS')?.value).toBe('read-only')
  expect(controllerEnvironment.get('BAYN_CAPITAL_AUTHORITY')?.value).toBe('none')
  expect(deploymentEnvironment.get('BAYN_BROKER_ACCESS')?.value).toBe('read-only')
  expect(deploymentEnvironment.get('BAYN_CAPITAL_AUTHORITY')?.value).toBe('none')
  expect(deploymentEnvironment.has('BAYN_LIFECYCLE_OWNER')).toBe(false)
  expect(deploymentEnvironment.has('BAYN_LIFECYCLE_PREVIOUS_SOURCE_REVISION')).toBe(false)
  expect(deployment.spec.template.spec.containers[0].ports).toEqual([
    { name: 'http', containerPort: 8080, protocol: 'TCP' },
  ])
  expect(
    deployment.spec.template.spec.containers[0].volumeMounts.map((entry: { name: string }) => entry.name),
  ).not.toContain('bayn-lifecycle-reviewer')
  expect(deployment.spec.template.spec.volumes.map((entry: { name: string }) => entry.name)).not.toContain(
    'bayn-lifecycle-reviewer',
  )
  expect(controllerEnvironment.has('BAYN_LIFECYCLE_OWNER')).toBe(false)
  expect(activationEnvironment.has('BAYN_LIFECYCLE_OWNER')).toBe(false)
  expect(deploymentEnvironment.get('BAYN_EXPECTED_EXECUTION_CONTROLLER_PLAN_HASH')?.value).toBe(
    executionControllerPlanHash,
  )
  expect(activationSecret.metadata.annotations).not.toHaveProperty('bayn.proompteng.ai/capital-activation-generation')
  if (encodedIdentity !== undefined) expect(request).toBeString()
  for (const environment of [deploymentEnvironment, controllerEnvironment, activationEnvironment]) {
    expect(environment.has('BAYN_EXECUTION_PREVIOUS_PLAN_HASH')).toBe(false)
    expect(environment.has('BAYN_EXECUTION_PREVIOUS_SOURCE_REVISION')).toBe(false)
  }
  expect(controllerEnvironment.has('BAYN_LEGACY_LIFECYCLE_CONTROLLER_KEY')).toBe(false)
  expect(controllerEnvironment.has('BAYN_LEGACY_LIFECYCLE_PLAN_HASH')).toBe(false)
  expect(controllerEnvironment.has('BAYN_LEGACY_LIFECYCLE_SOURCE_REVISION')).toBe(false)
  expect(controller.spec.restate).not.toHaveProperty('drainDelaySeconds')
  const activationGeneration = activationEnvironment.get('BAYN_EXECUTION_ACTIVATION_GENERATION')?.value
  expect(activationGeneration).toMatch(/^[0-9a-f]{64}$/)
  // Kargo binds this invocation key to each promoted image digest. The mandate remains bound through
  // the lineage checks above and packages/scripts/src/bayn/kargo.test.ts, independently of that key.
  expect(activationEnvironment.get('BAYN_EXECUTION_ACTIVATION_ATTEMPT_ID')).toEqual({
    name: 'BAYN_EXECUTION_ACTIVATION_ATTEMPT_ID',
    valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: "metadata.labels['batch.kubernetes.io/controller-uid']" } },
  })
  expect(activation.spec.template.spec.restartPolicy).toBe('OnFailure')
  expect(activation.spec.activeDeadlineSeconds).toBe(900)
  expect(activation.spec.template.spec.automountServiceAccountToken).toBe(false)
  expect(activationPolicy.spec.egress[0]).toEqual({
    to: [
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'glitchtip' } },
        podSelector: { matchLabels: { 'app.kubernetes.io/name': 'glitchtip', 'app.kubernetes.io/component': 'web' } },
      },
    ],
    ports: [{ port: 8000, protocol: 'TCP' }],
  })
  expect(activationPolicy.spec.egress.flatMap((rule: Record<string, any>) => rule.ports ?? [])).toEqual([
    { port: 8000, protocol: 'TCP' },
    { port: 53, protocol: 'UDP' },
    { port: 53, protocol: 'TCP' },
    { port: 8080, protocol: 'TCP' },
    { port: 4318, protocol: 'TCP' },
  ])

  for (const candidate of [controllerEnvironment, activationEnvironment, deploymentEnvironment]) {
    expect(candidate.get('BAYN_CAPITAL_ACTIVATION_REQUEST')?.valueFrom?.secretKeyRef).toEqual(
      mountedMandate ? { name: 'bayn-alpaca-auth', key: 'capital-activation-request', optional: true } : undefined,
    )
    expect(candidate.has('BAYN_MAXIMUM_AUTHORITY')).toBe(false)
  }
  expect(kustomization.resources).toContain('execution-activation.yaml')
  expect(kustomization.resources).not.toContain('lifecycle-current.yaml')
  expect(kustomization.resources).not.toContain('lifecycle-previous.yaml')
  expect(kustomization.patches).toBeUndefined()
})

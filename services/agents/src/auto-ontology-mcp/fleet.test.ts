import { expect, it, vi } from 'vitest'

import {
  createFleetReader,
  createFlinkReaders,
  createTemporalReader,
  FleetReadError,
  inspectWorkload,
  readFleetEvidence,
  readFlinkEvidence,
  readPodLogCoverage,
  readTemporalEvidence,
} from './fleet'

it('negotiates the Kubernetes log endpoint like a Pod read and keeps its plain-text response', async () => {
  const projection = { file: () => ({ text: async () => 'projected-fixture' }) }
  const originalFile = typeof Bun === 'undefined' ? undefined : Bun.file
  if (originalFile) Object.assign(Bun, projection)
  else vi.stubGlobal('Bun', projection)
  try {
    const fetchResource = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.pathname).toBe('/api/v1/namespaces/kargo/pods/controller/log')
      if (new Headers(init.headers).get('accept') !== 'application/json') {
        return Response.json({ reason: 'NotAcceptable' }, { status: 406 })
      }
      return new Response('2026-12-03T14:38:00Z sample\n', { headers: { 'content-type': 'text/plain' } })
    })
    await expect(
      createFleetReader(fetchResource)(
        '/api/v1/namespaces/kargo/pods/controller/log?container=controller',
        new AbortController().signal,
        'text',
      ),
    ).resolves.toBe('2026-12-03T14:38:00Z sample\n')
  } finally {
    if (originalFile) Object.assign(Bun, { file: originalFile })
    else vi.unstubAllGlobals()
  }
})

it('links the current Pod ServiceAccount and reports mounted token audiences and the SPIFFE socket', async () => {
  const uid = 'ee2e5b3e-5e0f-46a3-ab52-9783593fc8bb'
  const accountUid = '3515fdef-ca90-47dc-8b92-9122891ed4e0'
  const created = '2026-12-03T00:01:00Z'
  const accountPath = '/api/v1/namespaces/example/serviceaccounts/api.reader'
  const read = vi.fn(async (path: string) => {
    if (path.includes('/endpointslices?')) return { metadata: {}, items: [] }
    if (path === accountPath) {
      return {
        metadata: { namespace: 'example', name: 'api.reader', uid: accountUid, creationTimestamp: created },
        automountServiceAccountToken: true,
        secrets: [{ name: 'unprojected-secret' }],
      }
    }
    expect(path).toBe('/api/v1/namespaces/example/pods/api')
    return {
      metadata: { namespace: 'example', name: 'api', uid },
      spec: {
        serviceAccountName: 'api.reader',
        automountServiceAccountToken: false,
        containers: [{ name: 'app', volumeMounts: [{ name: 'api-token' }, { name: 'workload-api' }] }],
        initContainers: [{ name: 'init', volumeMounts: [{ name: 'api-token' }] }],
        volumes: [
          {
            name: 'api-token',
            projected: {
              sources: [
                { serviceAccountToken: { path: 'unprojected-path' } },
                { serviceAccountToken: { audience: 'api-audience' } },
                { secret: { name: 'unprojected-secret' } },
              ],
            },
          },
          { name: 'workload-api', csi: { driver: 'csi.spiffe.io' } },
          { name: 'unused', projected: { sources: [{ serviceAccountToken: { audience: 'unused-audience' } }] } },
        ],
      },
    }
  })
  const args = { resource: 'pods' as const, namespace: 'example', name: 'api', uid }
  const signal = new AbortController().signal
  const result = await inspectWorkload(args, read, signal)
  expect(result).toMatchObject({
    chain: [
      {
        workload_identity: {
          service_account_name: 'api.reader',
          pod_automount: false,
          projected_service_account_tokens: [
            { volume: 'api-token', containers: ['app', 'init'], audience: null },
            { volume: 'api-token', containers: ['app', 'init'], audience: 'api-audience' },
          ],
          spiffe_workload_api: [{ volume: 'workload-api', containers: ['app'] }],
        },
      },
    ],
  })
  expect(result.service_account).toEqual({
    namespace: 'example',
    name: 'api.reader',
    uid: accountUid,
    creation_timestamp: created,
    automount: true,
  })
  expect(JSON.stringify(result)).not.toContain('unprojected-')
  const withAccount = async (account: () => unknown) =>
    inspectWorkload(args, (path) => (path === accountPath ? Promise.resolve(account()) : read(path)), signal)
  await expect(
    withAccount(() => {
      throw new FleetReadError('fleet_access_denied', 'denied')
    }),
  ).resolves.toMatchObject({ service_account: { issue: 'fleet_access_denied' } })
  await expect(
    withAccount(() => ({ metadata: { namespace: 'other', name: 'api.reader', uid: accountUid } })),
  ).resolves.toMatchObject({ service_account: { issue: 'fleet_identity_mismatch' } })
})

it('paginates Kubernetes API metadata without returning workload variables, arguments or arbitrary annotations', async () => {
  const read = vi.fn(async () => ({
    metadata: { continue: 'next-page', resourceVersion: '12' },
    items: [
      {
        metadata: {
          namespace: 'torghut',
          name: 'torghut-ta-0',
          uid: 'pod-uid',
          annotations: { 'argocd.argoproj.io/tracking-id': 'torghut:/Pod:torghut/torghut-ta-0', internal: 'hidden' },
          ownerReferences: [{ kind: 'StatefulSet', name: 'torghut-ta', uid: 'parent-uid', controller: true }],
        },
        spec: {
          nodeName: 'turin',
          containers: [{ env: [{ name: 'HIDDEN', value: 'unprojected' }], args: ['private'] }],
        },
        status: {
          phase: 'Running',
          containerStatuses: [{ name: 'ta', imageID: 'docker-pullable://ta@sha256:digest', ready: true }],
        },
      },
    ],
  }))
  const result = await readFleetEvidence(
    { resource: 'pods', namespace: 'torghut', limit: 4, cursor: 'opaque/=token' },
    read,
    new AbortController().signal,
  )
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith(
    '/api/v1/namespaces/torghut/pods?limit=4&continue=opaque%2F%3Dtoken',
    expect.any(AbortSignal),
  )
  expect(result).toMatchObject({
    source: 'kubernetes',
    resource_version: '12',
    next_cursor: 'next-page',
    result: [
      {
        identity: { name: 'torghut-ta-0', uid: 'pod-uid' },
        tracking: { 'argocd.argoproj.io/tracking-id': 'torghut:/Pod:torghut/torghut-ta-0' },
        owners: [{ uid: 'parent-uid' }],
        placement: { nodeName: 'turin' },
        containers: [{ imageID: 'docker-pullable://ta@sha256:digest' }],
      },
    ],
  })
  expect(JSON.stringify(result)).not.toMatch(/unprojected|hidden|private/)
})

it('reads exact release evidence via the fixed Kargo API and rejects paths, secrets and mixed exact/list parameters', async () => {
  const read = vi.fn(async () => ({
    metadata: { namespace: 'agents-release', name: 'freight-a' },
    images: [
      {
        digest: 'sha256:digest',
        annotations: { 'ai.proompteng.github-actions-run-id': '12345', hidden: 'not-exposed' },
      },
    ],
  }))
  const signal = new AbortController().signal
  await expect(
    readFleetEvidence({ resource: 'freights', namespace: 'agents-release', name: 'freight-a' }, read, signal),
  ).resolves.toMatchObject({
    result: { images: [{ digest: 'sha256:digest', 'ai.proompteng.github-actions-run-id': '12345' }] },
  })
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith(
    '/apis/kargo.akuity.io/v1alpha1/namespaces/agents-release/freights/freight-a',
    signal,
  )
  for (const args of [
    { resource: 'secrets', namespace: 'agents' },
    { resource: 'freights', namespace: 'agents-release', name: '%2f..' },
    { resource: 'freights', name: 'freight-a' },
    { resource: 'namespaces', namespace: 'agents' },
    { resource: 'pods', namespace: 'agents', name: 'pod-a', cursor: 'cursor' },
  ]) {
    expect(() => readFleetEvidence(args, read, signal)).toThrow()
  }
  expect(read).toHaveBeenCalledTimes(1)
})

it('projects route-to-backend and certificate references without returning arbitrary routing rules', async () => {
  const metadata = { namespace: 'example', name: 'entry' }
  const specs = {
    '/apis/networking.k8s.io/v1/namespaces/example/ingresses/entry': {
      ingressClassName: 'tailscale',
      rules: [
        {
          host: 'example.test',
          http: {
            paths: [
              { path: '/', pathType: 'Prefix', backend: { service: { name: 'frontend', port: { name: 'http' } } } },
            ],
          },
        },
      ],
      tls: [{ hosts: ['example.test'], secretName: 'example-tls' }],
    },
    '/apis/traefik.io/v1alpha1/namespaces/example/ingressroutes/entry': {
      entryPoints: ['websecure'],
      routes: [
        {
          match: 'private-match-value',
          services: [{ name: 'frontend', namespace: 'application', port: 3000 }],
          middlewares: [{ name: 'require-sign-in' }],
        },
      ],
    },
    '/apis/networking.istio.io/v1/namespaces/example/virtualservices/entry': {
      hosts: ['example.test'],
      gateways: ['istio-system/edge'],
      http: [
        {
          match: [{ headers: { 'x-ignored': { exact: 'private-match-value' } } }],
          route: [{ destination: { host: 'frontend.example.svc.cluster.local', port: { number: 3000 } }, weight: 100 }],
        },
      ],
    },
    '/apis/networking.istio.io/v1/namespaces/example/gateways/entry': {
      selector: { istio: 'ingressgateway' },
      servers: [
        {
          hosts: ['example.test'],
          port: { number: 443, protocol: 'HTTPS' },
          tls: { mode: 'SIMPLE', credentialName: 'example-tls', privateKey: 'private-key-path' },
        },
      ],
    },
    '/apis/cert-manager.io/v1/namespaces/example/certificates/entry': {
      secretName: 'example-tls',
      issuerRef: { name: 'cluster-issuer', kind: 'ClusterIssuer' },
      secretTemplate: { annotations: { 'reflector.v1.k8s.emberstack.com/reflection-auto-namespaces': 'application' } },
    },
  }
  const read = async (path: string) => {
    const spec = specs[path as keyof typeof specs]
    if (!spec) throw new Error(`Unexpected request ${path}`)
    return { metadata, spec }
  }
  const signal = new AbortController().signal
  const get = (resource: string) => readFleetEvidence({ resource, namespace: 'example', name: 'entry' }, read, signal)
  await expect(get('ingresses')).resolves.toMatchObject({
    result: {
      routing: {
        ingressClassName: 'tailscale',
        rules: [
          { host: 'example.test', paths: [{ backend: { service: { name: 'frontend' }, port: { name: 'http' } } }] },
        ],
        tls: [{ secretName: 'example-tls' }],
      },
    },
  })
  const traefik = await get('traefik_ingress_routes')
  expect(traefik).toMatchObject({
    result: {
      routing: {
        entry_points: ['websecure'],
        routes: [{ services: [{ name: 'frontend', namespace: 'application', port: 3000 }] }],
      },
    },
  })
  const istio = await get('istio_virtual_services')
  expect(istio).toMatchObject({
    result: {
      routing: {
        gateways: ['istio-system/edge'],
        destinations: [{ protocol: 'http', host: 'frontend.example.svc.cluster.local', port: { number: 3000 } }],
      },
    },
  })
  const gateway = await get('istio_gateways')
  expect(gateway).toMatchObject({
    result: {
      routing: {
        selector: { istio: 'ingressgateway' },
        servers: [{ port: { number: 443 }, tls: { credentialName: 'example-tls' } }],
      },
    },
  })
  expect(JSON.stringify([traefik, istio, gateway])).not.toContain('private-')
  await expect(get('certificates')).resolves.toMatchObject({
    result: {
      certificate: {
        secretName: 'example-tls',
        issuer: { name: 'cluster-issuer' },
        secret_reflection: { 'reflector.v1.k8s.emberstack.com/reflection-auto-namespaces': 'application' },
      },
    },
  })
})

it('links PostgreSQL backup metadata to an in-cluster archive Service without projecting credentials', async () => {
  const endpointURL = 'http://private-user:private-key@archive.storage.svc.cluster.local:8080?secret=private-query'
  const signal = new AbortController().signal
  const cluster = await readFleetEvidence(
    { resource: 'postgres_clusters', namespace: 'db', name: 'source' },
    async () => ({
      metadata: { namespace: 'db', name: 'source' },
      spec: {
        backup: { barmanObjectStore: { serverName: 'pg18', endpointURL, s3Credentials: { private: 'private-s3' } } },
        bootstrap: {
          recovery: { source: 'original', recoveryTarget: { backupID: 'backup-1', targetImmediate: true } },
        },
      },
    }),
    signal,
  )
  const backup = await readFleetEvidence(
    { resource: 'postgres_backups', namespace: 'db', name: 'completed-copy' },
    async () => ({
      metadata: { namespace: 'db', name: 'completed-copy' },
      spec: { cluster: { name: 'source' } },
      status: { phase: 'completed', backupId: 'backup-1', beginWal: 'start-wal', endWal: 'end-wal', endpointURL },
    }),
    signal,
  )
  expect(cluster).toMatchObject({
    result: {
      archive: { serverName: 'pg18', service: { name: 'archive', namespace: 'storage', port: 8080 } },
      recovery: { source: 'original', target: { backupID: 'backup-1', targetImmediate: true } },
    },
  })
  expect(backup).toMatchObject({
    result: {
      status: { phase: 'completed' },
      backup: {
        backupId: 'backup-1',
        beginWal: 'start-wal',
        endWal: 'end-wal',
        archive_service: { name: 'archive', namespace: 'storage', port: 8080 },
      },
    },
  })
  expect(JSON.stringify([cluster, backup])).not.toContain('private-')
})

it('uses the fixed Temporal Visibility read and returns execution metadata without private attributes', async () => {
  const fetchResource = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({
      nextPageToken: 'cursor+/',
      executions: [
        {
          execution: { workflowId: 'atlas-index', runId: 'run-identifier' },
          type: { name: 'reconcileAtlasRepository' },
          status: 'WORKFLOW_EXECUTION_STATUS_FAILED',
          taskQueue: 'bumba',
          memo: { secret: 'hidden' },
          searchAttributes: { private: 'unprojected' },
        },
      ],
    }),
  )
  const result = await readTemporalEvidence(
    { namespace: 'default', status: 'Failed', limit: 2 },
    createTemporalReader(fetchResource),
    new AbortController().signal,
  )
  const [url, init] = fetchResource.mock.calls[0]!
  expect(url.origin).toBe('http://temporal-frontend.temporal.svc.cluster.local:7243')
  expect(url.pathname).toBe('/api/v1/namespaces/default/workflows')
  expect(url.searchParams.get('query')).toBe('ExecutionStatus = "Failed"')
  expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { accept: 'application/json' } })
  expect(result).toMatchObject({
    source: 'temporal_visibility',
    next_cursor: 'cursor+/',
    result: [{ execution: { workflowId: 'atlas-index' }, taskQueue: 'bumba' }],
  })
  expect(JSON.stringify(result)).not.toMatch(/hidden|unprojected/)
})

it('rejects a replaced Pod before following any owners or dependencies', async () => {
  const read = vi.fn(async () => ({
    metadata: { name: 'frontend', namespace: 'example', uid: '9759984f-d006-4bda-962a-91ad83d3ba89' },
  }))
  await expect(
    inspectWorkload(
      { resource: 'pods', namespace: 'example', name: 'frontend', uid: 'ee2e5b3e-5e0f-46a3-ab52-9783593fc8bb' },
      read,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'fleet_uid_mismatch' })
  expect(read).toHaveBeenCalledTimes(1)
})

const slotPodUid = '9759984f-d006-4bda-962a-91ad83d3ba89'
const slotLeaseUid = 'ee2e5b3e-5e0f-46a3-ab52-9783593fc8bb'
const slotOwner = {
  apiVersion: 'runtime.proompteng.ai/v1alpha1',
  kind: 'MicroVM',
  name: 'agent-1',
  uid: 'c450ad5b-c5b5-43a6-9f3e-842a16b2dcbb',
  controller: true,
}
const slotAllocation = { microvmId: slotOwner.name, microvmUid: slotOwner.uid, epoch: 8 }

it.each([
  { owner: null, holder: '', podUid: slotPodUid, evidence: { state: 'unassigned' } },
  {
    owner: slotOwner,
    holder: JSON.stringify(slotAllocation),
    podUid: slotPodUid,
    evidence: {
      state: 'assigned',
      microvm: { namespace: 'tengri', name: slotOwner.name, uid: slotOwner.uid },
      epoch: 8,
    },
  },
  {
    owner: slotOwner,
    holder: JSON.stringify(slotAllocation),
    podUid: slotLeaseUid,
    evidence: { issue: 'slot_lease_identity_mismatch' },
  },
  {
    owner: slotOwner,
    holder: JSON.stringify({ ...slotAllocation, epoch: 7 }),
    podUid: slotPodUid,
    evidence: { issue: 'slot_allocation_mismatch' },
  },
  {
    owner: null,
    holder: JSON.stringify(slotAllocation),
    podUid: slotPodUid,
    evidence: { issue: 'slot_allocation_mismatch' },
  },
  {
    owner: slotOwner,
    holder: 'private-invalid-holder',
    podUid: slotPodUid,
    evidence: { issue: 'slot_allocation_invalid' },
  },
])('corroborates a Tengri slot using the matching Pod UID and allocation epoch ($evidence)', async (fixture) => {
  const name = 'tengri-slot-1'
  const namespace = 'tengri'
  const metadata = {
    namespace,
    name,
    labels: { 'app.kubernetes.io/name': 'tengri-slot', 'app.kubernetes.io/part-of': 'tengri' },
  }
  const leasePath = '/apis/coordination.k8s.io/v1/namespaces/tengri/leases/tengri-slot-1'
  const read = vi.fn(async (path: string) => {
    if (path === '/api/v1/namespaces/tengri/pods/tengri-slot-1') {
      return { metadata: { ...metadata, uid: slotPodUid, ownerReferences: fixture.owner ? [fixture.owner] : [] } }
    }
    if (path === leasePath) {
      return {
        metadata: {
          ...metadata,
          uid: slotLeaseUid,
          annotations: { 'runtime.proompteng.ai/pod-uid': fixture.podUid },
        },
        spec: { holderIdentity: fixture.holder, leaseTransitions: 8 },
      }
    }
    if (path.startsWith('/apis/discovery.k8s.io/v1/namespaces/tengri/endpointslices?')) {
      return { metadata: {}, items: [] }
    }
    throw new Error('Unexpected Kubernetes read ' + path)
  })
  const result = await inspectWorkload(
    { resource: 'pods', namespace, name, uid: slotPodUid },
    read,
    new AbortController().signal,
  )
  expect(result.tengri_slot).toMatchObject(fixture.evidence)
  expect(read).toHaveBeenCalledWith(leasePath, expect.any(AbortSignal))
  expect(JSON.stringify(result.tengri_slot)).not.toMatch(/holderIdentity|private-invalid-holder/)
})

it('resolves declared Service URLs without returning credentials or reading referenced secrets', async () => {
  const path = '/apis/apps/v1/namespaces/example/deployments/controller'
  const servicePath = '/api/v1/namespaces/telemetry/services/collector'
  const deletedPath = '/api/v1/namespaces/messaging/services/broker'
  const read = vi.fn(async (url: string) => {
    if (url === path) {
      return {
        metadata: { name: 'controller', namespace: 'example' },
        spec: {
          template: {
            spec: {
              initContainers: [
                { name: 'init', env: [{ name: 'BOOTSTRAP', value: 'grpc://collector.telemetry.svc.:4317' }] },
              ],
              containers: [
                {
                  name: 'app',
                  env: [
                    {
                      name: 'OTLP',
                      value:
                        'https://user:private-password@collector.telemetry.svc.cluster.local/private-path?token=private-token',
                    },
                    { name: 'NATS_URL', value: 'nats://broker.messaging.svc.cluster.local:4222' },
                    { name: 'REMOTE', value: 'https://outside.example/collector.telemetry.svc' },
                    { name: 'AMBIGUOUS', value: 'collector.telemetry' },
                    { name: 'SECRET', valueFrom: { secretKeyRef: { name: 'private-secret', key: 'url' } } },
                  ],
                },
              ],
            },
          },
        },
      }
    }
    if (url === servicePath)
      return {
        metadata: { name: 'collector', namespace: 'telemetry', uid: 'service-uid' },
        spec: { type: 'ClusterIP', ports: [{ name: 'otlp', port: 4317, protocol: 'TCP' }] },
      }
    if (url === deletedPath) throw new FleetReadError('fleet_not_found', 'The Service does not exist.')
    throw new Error(`Unexpected request ${url}`)
  })
  const result = await inspectWorkload(
    { resource: 'deployments', namespace: 'example', name: 'controller' },
    read,
    new AbortController().signal,
  )
  expect(result).toMatchObject({
    dependencies: {
      declared_services: {
        truncated: false,
        matches: [
          {
            namespace: 'telemetry',
            name: 'collector',
            references: [
              { container: 'init', environment: 'BOOTSTRAP', port: 4317 },
              { container: 'app', environment: 'OTLP', port: 443 },
            ],
            service: { uid: 'service-uid', type: 'ClusterIP', ports: [{ name: 'otlp', port: 4317, protocol: 'TCP' }] },
          },
          {
            namespace: 'messaging',
            name: 'broker',
            references: [{ container: 'app', environment: 'NATS_URL', port: 4222 }],
            issue: 'fleet_not_found',
          },
        ],
      },
    },
  })
  expect(read.mock.calls.map(([url]) => url)).toEqual([path, servicePath, deletedPath])
  expect(JSON.stringify(result)).not.toContain('private-')
})

it('resolves ConfigMap-backed endpoints with Kubernetes environment precedence', async () => {
  const path = '/apis/apps/v1/namespaces/example/deployments/archive'
  const read = vi.fn(async (url: string) => {
    if (url === path)
      return {
        metadata: { name: 'archive', namespace: 'example' },
        spec: {
          template: {
            spec: {
              containers: [
                {
                  name: 'app',
                  envFrom: [
                    { configMapRef: { name: 'defaults' } },
                    { secretRef: { name: 'unread-secret' } },
                    { configMapRef: { name: 'archive' }, prefix: 'APP_' },
                    { configMapRef: { name: 'optional', optional: true } },
                  ],
                  env: [
                    { name: 'APP_DEBUG_URL', value: 'off' },
                    {
                      name: 'APP_CLICKHOUSE',
                      valueFrom: { configMapKeyRef: { name: 'archive', key: 'missing', optional: true } },
                    },
                    { name: 'NATS_URL', valueFrom: { configMapKeyRef: { name: 'archive', key: 'NATS' } } },
                    {
                      name: 'KAFKA_BOOTSTRAP',
                      valueFrom: { configMapKeyRef: { name: 'archive', key: 'KAFKA' } },
                    },
                  ],
                },
              ],
            },
          },
        },
      }
    const name = url.split('/').at(-1)
    if (url === '/api/v1/namespaces/example/configmaps/defaults') {
      return { metadata: { name, namespace: 'example' }, data: { OLD: 'https://old.example.svc' } }
    }
    if (url === '/api/v1/namespaces/example/configmaps/archive')
      return {
        metadata: { name, namespace: 'example' },
        data: {
          CLICKHOUSE: 'jdbc:clickhouse://clickhouse.data.svc.cluster.local:8123/private-query',
          DEBUG_URL: 'https://debug.example.svc',
          NATS: 'nats://nats.messaging.svc:4222',
          KAFKA: 'kafka-bootstrap.messaging:9092, kafka-bootstrap.messaging.svc.cluster.local:9093',
        },
      }
    if (url === '/api/v1/namespaces/example/configmaps/optional')
      throw new FleetReadError('fleet_not_found', 'Optional map absent.')
    if (url === '/api/v1/namespaces/data/services/clickhouse')
      return { metadata: { name, namespace: 'data', uid: 'clickhouse-uid' } }
    if (url === '/api/v1/namespaces/messaging/services/nats')
      return { metadata: { name, namespace: 'messaging', uid: 'nats-uid' } }
    if (url === '/api/v1/namespaces/messaging/services/kafka-bootstrap')
      return { metadata: { name, namespace: 'messaging', uid: 'kafka-uid' } }
    throw new Error(`Unexpected request ${url}`)
  })
  const result = await inspectWorkload(
    { resource: 'deployments', namespace: 'example', name: 'archive' },
    read,
    new AbortController().signal,
  )
  expect(result).toMatchObject({
    dependencies: {
      declared_services: {
        truncated: false,
        environment_incomplete: true,
        matches: [
          {
            name: 'clickhouse',
            namespace: 'data',
            references: [
              { environment: 'APP_CLICKHOUSE', port: 8123, config_map: { name: 'archive', key: 'CLICKHOUSE' } },
            ],
          },
          {
            name: 'nats',
            namespace: 'messaging',
            references: [
              { environment: 'APP_NATS', port: 4222, config_map: { name: 'archive', key: 'NATS' } },
              { environment: 'NATS_URL', port: 4222, config_map: { name: 'archive', key: 'NATS' } },
            ],
          },
          {
            name: 'kafka-bootstrap',
            namespace: 'messaging',
            references: [
              { environment: 'APP_KAFKA', port: 9092, config_map: { name: 'archive', key: 'KAFKA' } },
              { environment: 'APP_KAFKA', port: 9093, config_map: { name: 'archive', key: 'KAFKA' } },
              { environment: 'KAFKA_BOOTSTRAP', port: 9092, config_map: { name: 'archive', key: 'KAFKA' } },
              { environment: 'KAFKA_BOOTSTRAP', port: 9093, config_map: { name: 'archive', key: 'KAFKA' } },
            ],
            service: { uid: 'kafka-uid' },
          },
        ],
      },
    },
  })
  expect(read).toHaveBeenCalledTimes(7)
  expect(JSON.stringify(result)).not.toContain('private-query')
})

it.each([
  { dns: {}, names: ['temporal', 'clickhouse'] },
  { dns: { hostNetwork: true }, names: ['clickhouse'] },
  { dns: { hostNetwork: true, dnsPolicy: 'ClusterFirstWithHostNet' }, names: ['temporal', 'clickhouse'] },
  { dns: { dnsPolicy: 'Default' }, names: ['clickhouse'] },
  { dns: { dnsConfig: { searches: ['custom.example'] } }, names: ['clickhouse'] },
  { dns: { hostAliases: [{ ip: '192.0.2.1', hostnames: ['temporal'] }] }, names: ['clickhouse'] },
])('applies Kubernetes DNS scope to bare Service addresses ($dns)', async ({ dns, names }) => {
  const deployment = '/apis/apps/v1/namespaces/example/deployments/client'
  const read = vi.fn(async (path: string) => {
    if (path === deployment) {
      return {
        metadata: { namespace: 'example', name: 'client' },
        spec: {
          template: {
            spec: {
              ...dns,
              containers: [
                {
                  name: 'client',
                  env: [
                    { name: 'TEMPORAL_ADDRESS', value: 'temporal:7233' },
                    { name: 'CH_HOST', value: 'clickhouse.example.svc.cluster.local' },
                    { name: 'INVALID_PORT', value: 'temporal:65536' },
                    { name: 'ABSOLUTE_SHORT', value: 'outside.:8123' },
                    { name: 'UNSTRUCTURED', value: 'literal host temporal:7233' },
                  ],
                },
              ],
            },
          },
        },
      }
    }
    const name = path.split('/').at(-1)
    if (path.startsWith('/api/v1/namespaces/example/services/') && name && names.includes(name)) {
      return { metadata: { namespace: 'example', name, uid: name + '-uid' } }
    }
    throw new Error('Unexpected Kubernetes read ' + path)
  })
  const result = await inspectWorkload(
    { resource: 'deployments', namespace: 'example', name: 'client' },
    read,
    new AbortController().signal,
  )
  expect(result.dependencies).toMatchObject({
    declared_services: {
      matches: names.map((name) => ({
        name,
        service: { uid: name + '-uid' },
        references: [
          name === 'temporal' ? { environment: 'TEMPORAL_ADDRESS', port: 7233 } : { environment: 'CH_HOST' },
        ],
      })),
    },
  })
})

it.each([
  { mode: 'directory', mount: { mountPath: '/etc/metrics' } },
  { mode: 'subPath', mount: { mountPath: '/etc/metrics/metrics.yaml', subPath: 'metrics.yaml' } },
  { mode: 'shadowed', mount: { mountPath: '/etc/metrics' } },
  { mode: 'malformed', mount: { mountPath: '/etc/metrics' } },
])('checks the ConfigMap file actually selected by a container ($mode)', async ({ mode, mount }) => {
  const deployment = '/apis/apps/v1/namespaces/observability/deployments/metrics'
  const config = '/api/v1/namespaces/observability/configmaps/metrics'
  const kafka = '/api/v1/namespaces/kafka/services/bootstrap'
  const rgw = '/api/v1/namespaces/storage/services/rgw'
  const read = vi.fn(async (path: string) => {
    if (path === deployment)
      return {
        metadata: { namespace: 'observability', name: 'metrics' },
        spec: {
          template: {
            spec: {
              containers: [
                {
                  name: 'metrics',
                  args: ['-config.file=/etc/metrics/metrics.yaml'],
                  volumeMounts: [
                    { name: 'config', ...mount },
                    ...(mode === 'shadowed'
                      ? [{ name: 'override', mountPath: '/etc/metrics/metrics.yaml', subPath: 'metrics.yaml' }]
                      : []),
                  ],
                },
              ],
              volumes: [
                {
                  name: 'config',
                  configMap: { name: 'metrics', items: [{ key: 'app-config', path: 'metrics.yaml' }] },
                },
                { name: 'override', secret: { secretName: 'private-override' } },
              ],
            },
          },
        },
      }
    if (path === config && mode !== 'shadowed')
      return {
        metadata: { namespace: 'observability', name: 'metrics' },
        data: {
          'app-config':
            mode === 'malformed'
              ? 'ingest_storage: ['
              : `ingest_storage:
  kafka:
    address: bootstrap.kafka.svc.cluster.local:9093
blocks_storage:
  s3:
    endpoint: https://rgw.storage.svc:443/private-path?token=private-token
    access_key_id: private-credential`,
          'ignored.yaml': 'address: ignored.observability.svc',
        },
      }
    if (path === kafka) return { metadata: { namespace: 'kafka', name: 'bootstrap', uid: 'kafka-uid' } }
    if (path === rgw) return { metadata: { namespace: 'storage', name: 'rgw', uid: 'rgw-uid' } }
    throw new Error('Unexpected Kubernetes read ' + path)
  })
  const result = await inspectWorkload(
    { resource: 'deployments', namespace: 'observability', name: 'metrics' },
    read,
    new AbortController().signal,
  )
  if (mode === 'shadowed') {
    expect(result.dependencies).toMatchObject({ declared_services: undefined })
    expect(read).toHaveBeenCalledTimes(1)
  } else if (mode === 'malformed') {
    expect(result.dependencies).toMatchObject({ declared_services: { matches: [], file_config_incomplete: true } })
    expect(read).toHaveBeenCalledTimes(2)
  } else {
    expect(result.dependencies).toMatchObject({
      declared_services: {
        matches: [
          {
            service: { uid: 'kafka-uid' },
            references: [
              {
                container: 'metrics',
                port: 9093,
                setting: 'ingest_storage.kafka.address',
                config_map: { name: 'metrics', key: 'app-config' },
              },
            ],
          },
          {
            service: { uid: 'rgw-uid' },
            references: [{ port: 443, setting: 'blocks_storage.s3.endpoint' }],
          },
        ],
      },
    })
    expect(read).toHaveBeenCalledTimes(4)
  }
  expect(JSON.stringify(result)).not.toContain('private-')
})

it('joins the Pod owner UID and Argo member to current Kargo Freight by requested image digest', async () => {
  const image = 'registry.example:5000/agents:published@sha256:new'
  const owner = { apiVersion: 'apps/v1', kind: 'Deployment', name: 'agents', uid: 'owner', controller: true }
  const meta = (name: string, namespace: string) => ({ name, namespace })
  const resources = {
    '/api/v1/namespaces/agents/pods/pod': {
      metadata: { ...meta('pod', 'agents'), uid: 'pod', ownerReferences: [owner] },
      spec: { containers: [{ name: 'app', image }], volumes: [{ persistentVolumeClaim: { claimName: 'data' } }] },
      status: {
        containerStatuses: [
          { name: 'app', imageID: 'registry.example:5000/agents@sha256:new', ready: true },
          { name: 'other', imageID: 'containerd://sha256:platform', ready: true },
        ],
      },
    },
    '/apis/apps/v1/namespaces/agents/deployments/agents': {
      metadata: {
        ...meta('agents', 'agents'),
        uid: 'owner',
        annotations: {
          'argocd.argoproj.io/tracking-id': 'agents:apps/Deployment:agents/agents',
        },
      },
    },
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/agents': {
      metadata: {
        ...meta('agents', 'argocd'),
        annotations: { 'kargo.akuity.io/authorized-stage': 'agents-release:agents' },
      },
      status: {
        resources: [{ namespace: 'agents', name: 'agents', group: 'apps', kind: 'Deployment', status: 'Synced' }],
        operationState: { phase: 'Succeeded', syncResult: { revision: 'applied-commit' } },
      },
    },
    '/apis/kargo.akuity.io/v1alpha1/namespaces/agents-release/stages/agents': {
      metadata: meta('agents', 'agents-release'),
      status: {
        freightHistory: [{ items: { 'Warehouse/agents': { name: 'current' } } }],
        lastPromotion: { freight: { name: 'failed-attempt' } },
      },
    },
    '/apis/kargo.akuity.io/v1alpha1/namespaces/agents-release/freights/current': {
      metadata: meta('current', 'agents-release'),
      images: [
        {
          repoURL: 'registry.example:5000/agents',
          digest: 'sha256:new',
          annotations: { 'ai.proompteng.github-actions-run-id': '123' },
        },
        { repoURL: 'registry.example/unrelated', digest: 'sha256:new' },
        { repoURL: 'registry.example:5000/agents', digest: 'sha256:old' },
      ],
    },
    '/api/v1/namespaces/agents/persistentvolumeclaims/data': {
      metadata: { ...meta('data', 'agents'), uid: 'claim' },
      spec: { volumeName: 'volume', storageClassName: 'ceph-block' },
      status: { phase: 'Bound' },
    },
    '/api/v1/persistentvolumes/volume': {
      metadata: { name: 'volume', uid: 'volume-uid' },
      spec: {
        claimRef: { namespace: 'agents', name: 'data', uid: 'claim' },
        csi: {
          driver: 'rook-ceph.rbd.csi.ceph.com',
          volumeHandle: 'private-storage-identifier',
          volumeAttributes: { clusterID: 'rook-ceph', pool: 'replicapool', imageName: 'private-image-name' },
        },
      },
    },
    '/apis/ceph.rook.io/v1/namespaces/rook-ceph/cephblockpools/replicapool': {
      metadata: { name: 'replicapool', namespace: 'rook-ceph', uid: 'pool-uid' },
      spec: { replicated: { size: 2 } },
      status: { phase: 'Ready', poolID: 1 },
    },
    '/apis/discovery.k8s.io/v1/namespaces/agents/endpointslices?limit=30': {
      metadata: {},
      items: [
        {
          metadata: {
            ...meta('agents-http-a', 'agents'),
            labels: { 'kubernetes.io/service-name': 'agents-http' },
            ownerReferences: [{ kind: 'Service', name: 'agents-http', uid: 'service' }],
          },
          endpoints: [
            { targetRef: { kind: 'Pod', name: 'pod', namespace: 'agents', uid: 'stale' }, conditions: { ready: true } },
            { targetRef: { kind: 'Pod', name: 'pod', namespace: 'other', uid: 'pod' }, conditions: { ready: true } },
            {
              targetRef: { kind: 'Pod', name: 'pod', namespace: 'agents', uid: 'pod' },
              addresses: ['private-endpoint-address'],
              conditions: { ready: false, serving: true, terminating: true },
            },
          ],
        },
      ],
    },
  }
  const read = vi.fn(async (path: string) => {
    const resource = resources[path as keyof typeof resources]
    if (!resource) throw new Error(`Unexpected request ${path}`)
    return resource
  })
  const args = { resource: 'pods', namespace: 'agents', name: 'pod' }
  const signal = new AbortController().signal
  const result = await inspectWorkload(args, read, signal)
  expect(result).toMatchObject({
    chain: [
      {
        resource: 'pods',
        containers: [
          { imageID: 'registry.example:5000/agents@sha256:new' },
          { imageID: 'containerd://sha256:platform' },
        ],
        claims: ['data'],
      },
      { resource: 'deployments', identity: { uid: 'owner' } },
    ],
    delivery: {
      argo: { applied: { revision: 'applied-commit' } },
      receipts: [
        {
          name: 'current',
          matching_requested_images: [
            { repoURL: 'registry.example:5000/agents', 'ai.proompteng.github-actions-run-id': '123' },
          ],
          matching_running_images: [
            { repoURL: 'registry.example:5000/agents', 'ai.proompteng.github-actions-run-id': '123' },
          ],
        },
      ],
    },
    dependencies: {
      endpoints: {
        matches: [
          {
            service: 'agents-http',
            service_uid: 'service',
            target: { kind: 'Pod', name: 'pod', uid: 'pod' },
            conditions: { ready: false, serving: true, terminating: true },
          },
        ],
        truncated: false,
      },
      storage: {
        claims: [
          {
            name: 'data',
            pvc: { volume: { storageClassName: 'ceph-block' }, status: { phase: 'Bound' } },
            pv: { csi: { driver: 'rook-ceph.rbd.csi.ceph.com', pool: 'replicapool' }, claim: { uid: 'claim' } },
            rbd_pool: {
              reference: { namespace: 'rook-ceph', name: 'replicapool' },
              resource: { identity: { uid: 'pool-uid' }, pool: { poolID: 1, replicated: { size: 2 } } },
            },
          },
        ],
        truncated: false,
      },
    },
  })
  expect(JSON.stringify(result)).not.toContain('private-')
  expect(read).toHaveBeenCalledTimes(9)

  resources['/apis/apps/v1/namespaces/agents/deployments/agents'].metadata.uid = 'recreated'
  resources['/api/v1/persistentvolumes/volume'].spec.claimRef.uid = 'different-claim'
  read.mockClear()
  await expect(inspectWorkload(args, read, signal)).resolves.toMatchObject({
    chain: [{ resource: 'pods' }],
    owner_issue: 'owner_uid_mismatch',
    delivery: null,
    dependencies: { storage: { claims: [{ name: 'data', issue: 'volume_claim_mismatch' }] } },
  })
  expect(read).toHaveBeenCalledTimes(5)
})

it('follows runner, Knative and node owners without opening unlisted APIs', async () => {
  const pod = '/api/v1/namespaces/arc/pods/runner'
  const runnerApi = '/apis/actions.github.com/v1alpha1/namespaces/arc'
  const owner = (apiVersion: string, kind: string, name: string, uid: string) => ({
    apiVersion,
    kind,
    name,
    uid,
    controller: true,
  })
  const actions = 'actions.github.com/v1alpha1'
  const resource = (name: string, uid: string, parent?: ReturnType<typeof owner>) => ({
    metadata: { namespace: 'arc', name, uid, ownerReferences: parent ? [parent] : [] },
  })
  const resources = new Map<string, unknown>([
    [pod, resource('runner', 'pod-uid', owner(actions, 'EphemeralRunner', 'runner', 'runner-uid'))],
    [
      `${runnerApi}/ephemeralrunners/runner`,
      resource('runner', 'runner-uid', owner(actions, 'EphemeralRunnerSet', 'runners', 'ephemeral-uid')),
    ],
    [
      `${runnerApi}/ephemeralrunnersets/runners`,
      resource('runners', 'ephemeral-uid', owner(actions, 'AutoscalingRunnerSet', 'scale-set', 'scale-uid')),
    ],
    [`${runnerApi}/autoscalingrunnersets/scale-set`, resource('scale-set', 'scale-uid')],
    ['/api/v1/nodes/turin', { metadata: { name: 'turin', uid: 'node-uid' } }],
    ['/apis/discovery.k8s.io/v1/namespaces/arc/endpointslices?limit=30', { metadata: {}, items: [] }],
  ])
  const read = vi.fn(async (path: string) => {
    const value = resources.get(path)
    if (!value) throw new Error(`Unexpected request ${path}`)
    return value
  })
  const args = { resource: 'pods', namespace: 'arc', name: 'runner' }
  const signal = new AbortController().signal
  await expect(inspectWorkload(args, read, signal)).resolves.toMatchObject({
    chain: [
      { resource: 'pods', owners: [{ apiVersion: actions, uid: 'runner-uid' }] },
      { resource: 'ephemeralrunners', identity: { uid: 'runner-uid' } },
      { resource: 'ephemeralrunnersets', identity: { uid: 'ephemeral-uid' } },
      { resource: 'autoscalingrunnersets', identity: { uid: 'scale-uid' } },
    ],
  })

  resources.set(pod, resource('runner', 'pod-uid', owner('v1', 'Node', 'turin', 'node-uid')))
  await expect(inspectWorkload(args, read, signal)).resolves.toMatchObject({
    chain: [{ resource: 'pods' }, { resource: 'nodes', identity: { uid: 'node-uid' } }],
  })

  const knative = 'serving.knative.dev/v1'
  resources.set(pod, resource('runner', 'pod-uid', owner('apps/v1', 'ReplicaSet', 'replica', 'replica-uid')))
  resources.set(
    '/apis/apps/v1/namespaces/arc/replicasets/replica',
    resource('replica', 'replica-uid', owner('apps/v1', 'Deployment', 'deployment', 'deployment-uid')),
  )
  resources.set(
    '/apis/apps/v1/namespaces/arc/deployments/deployment',
    resource('deployment', 'deployment-uid', owner(knative, 'Revision', 'revision', 'revision-uid')),
  )
  resources.set(
    '/apis/serving.knative.dev/v1/namespaces/arc/revisions/revision',
    resource('revision', 'revision-uid', owner(knative, 'Configuration', 'config', 'config-uid')),
  )
  resources.set(
    '/apis/serving.knative.dev/v1/namespaces/arc/configurations/config',
    resource('config', 'config-uid', owner(knative, 'Service', 'service', 'service-uid')),
  )
  resources.set('/apis/serving.knative.dev/v1/namespaces/arc/services/service', resource('service', 'service-uid'))
  await expect(inspectWorkload(args, read, signal)).resolves.toMatchObject({
    chain: [
      { resource: 'pods' },
      { resource: 'replicasets' },
      { resource: 'deployments' },
      { resource: 'knative_revisions' },
      { resource: 'knative_configurations' },
      { resource: 'knative_services' },
    ],
    owner_issue: undefined,
  })

  resources.set(pod, resource('runner', 'pod-uid', owner('v1', 'Secret', 'opaque', 'unlisted-uid')))
  await expect(inspectWorkload(args, read, signal)).resolves.toMatchObject({
    chain: [{ resource: 'pods', owners: [{ apiVersion: 'v1', kind: 'Secret', uid: 'unlisted-uid' }] }],
    owner_issue: 'owner_kind_unavailable',
  })
})

it('reads Service backends across endpoint pages and ignores a stale Service owner', async () => {
  const namespace = 'jangar'
  const name = 'jangar-db-r'
  const endpoint = { targetRef: { kind: 'Pod', name: 'jangar-db-1', uid: 'pod' }, conditions: { ready: true } }
  const read = vi.fn(async (path: string) => {
    if (path === `/api/v1/namespaces/${namespace}/services/${name}`) {
      return { metadata: { namespace, name, uid: 'current-service' } }
    }
    const url = new URL(path, 'https://kubernetes.default.svc')
    expect(url.pathname).toBe(`/apis/discovery.k8s.io/v1/namespaces/${namespace}/endpointslices`)
    expect(url.searchParams.get('labelSelector')).toBe(`kubernetes.io/service-name=${name}`)
    const secondPage = url.searchParams.get('continue') === 'opaque+=token'
    return {
      metadata: secondPage ? {} : { continue: 'opaque+=token' },
      items: [
        {
          metadata: {
            namespace,
            name: secondPage ? 'current' : 'stale',
            labels: { 'kubernetes.io/service-name': name },
            ownerReferences: [{ kind: 'Service', name, uid: secondPage ? 'current-service' : 'old-service' }],
          },
          endpoints: [endpoint],
        },
      ],
    }
  })
  await expect(
    inspectWorkload({ resource: 'services', namespace, name }, read, new AbortController().signal),
  ).resolves.toMatchObject({
    dependencies: {
      endpoints: {
        matches: [{ service: name, service_uid: 'current-service', slice: 'current', target: { uid: 'pod' } }],
        truncated: false,
      },
    },
  })
  expect(read).toHaveBeenCalledTimes(3)
})

it('counts only timestamped lines in the current Pod log sample and discards a restarted container', async () => {
  const now = Date.now()
  const time = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString()
  const args = {
    namespace: 'temporal',
    pod: 'frontend',
    pod_uid: '2b93243e-9582-4b8c-968e-97312846d123',
    container: 'frontend',
    start: time(40),
    end: time(10),
  }
  let containerId = 'containerd://first'
  let restart = false
  const read = vi.fn(async (path: string, _signal: AbortSignal, format?: 'text') => {
    if (format === 'text') {
      const url = new URL(path, 'https://kubernetes.default.svc')
      expect(url.pathname).toBe('/api/v1/namespaces/temporal/pods/frontend/log')
      expect(Object.fromEntries(url.searchParams)).toEqual({
        container: 'frontend',
        sinceTime: args.start,
        timestamps: 'true',
        tailLines: '50',
        limitBytes: '16384',
      })
      if (restart) containerId = 'containerd://second'
      return [
        time(45) + ' too-old-payload',
        time(37) + ' private-payload',
        time(20) + ' more-private-payload',
        time(4) + ' too-new-payload',
        'untimestamped-payload',
        '',
      ].join('\n')
    }
    return {
      metadata: { namespace: args.namespace, name: args.pod, uid: args.pod_uid },
      status: { containerStatuses: [{ name: 'frontend', containerID: containerId }] },
    }
  })
  const signal = new AbortController().signal
  const result = await readPodLogCoverage(args, read, signal)
  expect(result.sample).toMatchObject({
    observed_lines: 2,
    after_window_lines: 1,
    first_observed_at: time(37),
    last_observed_at: time(20),
  })
  expect(JSON.stringify(result)).not.toContain('payload')
  restart = true
  await expect(readPodLogCoverage(args, read, signal)).rejects.toMatchObject({ code: 'container_changed' })
  read.mockClear()
  await expect(
    readPodLogCoverage({ ...args, pod_uid: '0bd56f13-0470-464b-9a79-e630d763be3c' }, read, signal),
  ).rejects.toMatchObject({ code: 'pod_uid_mismatch' })
  expect(read).toHaveBeenCalledTimes(1)
})

it('follows the operator job ID to the fixed Flink JobManager and projects checkpoint evidence', async () => {
  const id = '1060cd3b6220f49dbc43b0c47360f5f3'
  const kube = vi.fn(async () => ({
    metadata: { namespace: 'torghut', name: 'market-data-archive' },
    status: { jobStatus: { jobId: id } },
  }))
  const fetchResource = vi.fn(async (url: URL, _init: RequestInit) =>
    Response.json(
      url.pathname.endsWith('/checkpoints')
        ? {
            counts: { completed: 31, failed: 2 },
            latest: { completed: { id: 45, external_path: 'private-state-path' } },
          }
        : {
            jid: id,
            name: 'archive',
            state: 'RUNNING',
            vertices: [
              {
                id: 'v1',
                name: 'Kafka source',
                status: 'RUNNING',
                description: 'private-operator-details',
                metrics: { 'read-records': 713, 'read-records-complete': true, ignored: 'private-metric' },
              },
            ],
          },
    ),
  )
  const readers = createFlinkReaders(kube, fetchResource)
  const signal = new AbortController().signal
  const result = await readFlinkEvidence({ deployment: 'market-data-archive' }, readers, signal)
  expect(kube).toHaveBeenCalledTimes(1)
  expect(kube).toHaveBeenCalledWith(
    '/apis/flink.apache.org/v1beta1/namespaces/torghut/flinkdeployments/market-data-archive',
    signal,
  )
  expect(fetchResource.mock.calls.map(([url]) => url.href)).toEqual([
    `http://market-data-archive-rest.torghut.svc.cluster.local:8081/jobs/${id}`,
    `http://market-data-archive-rest.torghut.svc.cluster.local:8081/jobs/${id}/checkpoints`,
  ])
  expect(fetchResource.mock.calls[0]?.[1]).toMatchObject({
    method: 'GET',
    redirect: 'error',
    headers: { accept: 'application/json' },
  })
  expect(result).toMatchObject({
    job: { jid: id, state: 'RUNNING' },
    vertices: [{ name: 'Kafka source', io: { 'read-records': 713, 'read-records-complete': true } }],
    checkpoints: { counts: { completed: 31, failed: 2 }, latest_completed: { id: 45 } },
  })
  expect(JSON.stringify(result)).not.toContain('private-')
  expect(() => readFlinkEvidence({ deployment: 'other-host' }, readers, signal)).toThrow()
})

it('reads exact Kafka partition offsets from a registered vertex and preserves their integer strings', async () => {
  const jobId = '1060cd3b6220f49dbc43b0c47360f5f3'
  const vertexId = 'd618a97df21bbd4bb61c79cdeca965b4'
  const path = `/jobs/${jobId}/vertices/${vertexId}/metrics`
  const scope = '0.Source__archive.KafkaSourceReader.topic.torghut_quotes_v1.partition'
  const current = `${scope}.11.currentOffset`
  const committed = `${scope}.11.committedOffset`
  const unrelated = `${scope}.1.committedOffset`
  const kube = async () => ({
    metadata: { namespace: 'torghut', name: 'market-data-archive' },
    status: { jobStatus: { jobId } },
  })
  const fetchResource = vi.fn(async (url: URL) => {
    if (url.pathname === path) {
      if (!url.search) return Response.json([current, committed, unrelated].map((id) => ({ id })))
      expect(url.searchParams.get('get')).toBe(`${current},${committed}`)
      return Response.json([
        { id: current, value: '-1' },
        { id: committed, value: '9007199254740993' },
        { id: unrelated, value: '100' },
      ])
    }
    return Response.json(
      url.pathname.endsWith('/checkpoints')
        ? { counts: { completed: 31 } }
        : { jid: jobId, vertices: [{ id: vertexId }] },
    )
  })
  const readers = createFlinkReaders(kube, fetchResource)
  const signal = new AbortController().signal
  const partition = { vertex_id: vertexId, topic_label: 'torghut_quotes_v1', partition: 11 }
  const args = { deployment: 'market-data-archive', kafka_partition: partition }

  await expect(readFlinkEvidence(args, readers, signal)).resolves.toMatchObject({
    kafka_partition: {
      ...partition,
      offsets: [
        { id: current, value: '-1' },
        { id: committed, value: '9007199254740993' },
      ],
    },
  })
  fetchResource.mockClear()
  await expect(
    readFlinkEvidence({ ...args, kafka_partition: { ...partition, partition: 12 } }, readers, signal),
  ).resolves.toMatchObject({ kafka_partition: { offsets: [] } })
  expect(fetchResource.mock.calls.filter(([url]) => url.pathname === path).map(([url]) => url.search)).toEqual([''])

  fetchResource.mockClear()
  await expect(
    readFlinkEvidence({ ...args, kafka_partition: { ...partition, vertex_id: 'a'.repeat(32) } }, readers, signal),
  ).rejects.toMatchObject({ code: 'fleet_identity_mismatch' })
  expect(fetchResource.mock.calls.map(([url]) => url.pathname)).toEqual([
    `/jobs/${jobId}`,
    `/jobs/${jobId}/checkpoints`,
  ])
})

it('projects bounded Argo comparison/operation errors and Kargo warehouse, stage, and promotion diagnostics', async () => {
  const signal = new AbortController().signal
  const longMessage = 'x'.repeat(1200)
  const fixtures: Record<string, Record<string, unknown>> = {
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/ofz': {
      metadata: { namespace: 'argocd', name: 'ofz', uid: 'app-uid' },
      spec: {
        destination: { namespace: 'ofz' },
        source: { path: 'argocd/applications/ofz', targetRevision: 'kargo/ofz' },
      },
      status: {
        sync: { status: 'Unknown', revision: 'abc123' },
        health: { status: 'Degraded', message: 'Deployment ofz-api has 0 ready replicas' },
        operationState: { phase: 'Failed', finishedAt: '2026-12-14T00:10:00Z', message: longMessage },
        conditions: [
          {
            type: 'ComparisonError',
            message: 'Failed to load target state: failed to generate manifest for source 1 of 1',
            lastTransitionTime: '2026-12-14T00:09:00Z',
          },
        ],
      },
    },
    '/apis/kargo.akuity.io/v1alpha1/namespaces/ofz-release/warehouses/ofz': {
      metadata: { namespace: 'ofz-release', name: 'ofz', uid: 'wh-uid' },
      status: {
        lastHandledRefresh: '2026-12-14T00:11:00Z',
        message: 'failed to discover artifacts',
        discoveredArtifacts: {
          discoveredAt: '2026-12-14T00:10:50Z',
          git: [{ commit: 'abc123' }],
          images: [{ digest: 'sha256:1' }, { digest: 'sha256:2' }],
          charts: [],
        },
        conditions: [{ type: 'Ready', status: 'False', reason: 'DiscoveryError', message: 'registry timeout' }],
      },
    },
    '/apis/kargo.akuity.io/v1alpha1/namespaces/ofz-release/stages/ofz': {
      metadata: { namespace: 'ofz-release', name: 'ofz', uid: 'stage-uid' },
      status: {
        freightSummary: '1 selected',
        message: 'verification failed',
        lastPromotion: {
          name: 'ofz.01abc',
          finishedAt: '2026-12-14T00:12:00Z',
          status: { phase: 'Errored', message: 'argocd-update timed out waiting for Synced' },
        },
        conditions: [{ type: 'Healthy', status: 'False', reason: 'Unhealthy', message: 'Argo app is Degraded' }],
      },
    },
    '/apis/kargo.akuity.io/v1alpha1/namespaces/ofz-release/promotions/ofz.01abc': {
      metadata: { namespace: 'ofz-release', name: 'ofz.01abc', uid: 'promo-uid' },
      spec: { stage: 'ofz', freight: 'freight-1' },
      status: {
        phase: 'Errored',
        message: 'step 4 failed: ComparisonError',
        conditions: [{ type: 'Ready', status: 'False', reason: 'Errored', message: 'sync rejected' }],
      },
    },
  }
  const read = vi.fn(async (path: string) => {
    const entry = fixtures[path]
    if (!entry) throw new Error(`Unexpected path ${path}`)
    return entry
  })

  const app = await readFleetEvidence({ resource: 'applications', namespace: 'argocd', name: 'ofz' }, read, signal)
  expect(app.result).toMatchObject({
    conditions: [
      {
        type: 'ComparisonError',
        message: 'Failed to load target state: failed to generate manifest for source 1 of 1',
      },
    ],
    health: { status: 'Degraded', message: 'Deployment ofz-api has 0 ready replicas' },
    operation: { phase: 'Failed', message: `${'x'.repeat(1021)}...` },
  })

  const warehouse = await readFleetEvidence(
    { resource: 'warehouses', namespace: 'ofz-release', name: 'ofz' },
    read,
    signal,
  )
  expect(warehouse.result).toMatchObject({
    message: 'failed to discover artifacts',
    warehouse: {
      lastHandledRefresh: '2026-12-14T00:11:00Z',
      discovered_at: '2026-12-14T00:10:50Z',
      git_commits: 1,
      images: 2,
      charts: 0,
    },
    conditions: [{ type: 'Ready', status: 'False', reason: 'DiscoveryError', message: 'registry timeout' }],
  })

  const stage = await readFleetEvidence({ resource: 'stages', namespace: 'ofz-release', name: 'ofz' }, read, signal)
  expect(stage.result).toMatchObject({
    message: 'verification failed',
    promotion: {
      name: 'ofz.01abc',
      phase: 'Errored',
      message: 'argocd-update timed out waiting for Synced',
    },
    conditions: [{ type: 'Healthy', status: 'False', reason: 'Unhealthy', message: 'Argo app is Degraded' }],
  })

  const promo = await readFleetEvidence(
    { resource: 'promotions', namespace: 'ofz-release', name: 'ofz.01abc' },
    read,
    signal,
  )
  expect(promo.result).toMatchObject({
    message: 'step 4 failed: ComparisonError',
    release: { stage: 'ofz', freight: 'freight-1' },
    conditions: [{ type: 'Ready', status: 'False', reason: 'Errored', message: 'sync rejected' }],
  })
})

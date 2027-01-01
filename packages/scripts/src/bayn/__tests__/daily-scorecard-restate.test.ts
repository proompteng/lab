import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'

type SecretRef = { name: string; key: string }
type ConfigMapRef = { name: string; key: string }
type EnvVar = {
  name: string
  value?: string
  valueFrom?: { secretKeyRef?: SecretRef; configMapKeyRef?: ConfigMapRef; fieldRef?: { fieldPath: string } }
}
type Container = {
  name: string
  image: string
  command: string[]
  envFrom?: unknown[]
  env: EnvVar[]
  volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[]
}
type RestateDeployment = {
  apiVersion: string
  kind: string
  metadata: { name: string; annotations?: Record<string, string> }
  spec: {
    replicas: number
    restate: { register: { service: { name: string; namespace: string; port: number } } }
    template: {
      spec: {
        serviceAccountName: string
        automountServiceAccountToken: boolean
        enableServiceLinks: boolean
        containers: Container[]
        volumes: {
          name: string
          secret?: { secretName: string; defaultMode?: number; items: { key: string; path: string }[] }
          ephemeral?: { volumeClaimTemplate: { spec: { storageClassName: string } } }
        }[]
      }
    }
  }
}

const baynDir = resolve(import.meta.dir, '../../../../../argocd/applications/bayn')
const clickhouseDir = resolve(baynDir, '../torghut/clickhouse')
const readManifest = (filename: string) => readFileSync(resolve(baynDir, filename), 'utf8')
const read = (filename: string) => parse(readManifest(filename))
const worker = read('daily-scorecard-worker.yaml') as RestateDeployment
const research = read('research-worker.yaml') as RestateDeployment
const kustomization = read('kustomization.yaml') as { resources: string[] }
const secretRefs = (container: Container) =>
  Object.fromEntries(
    container.env.flatMap(({ name, valueFrom }) =>
      valueFrom?.secretKeyRef === undefined ? [] : [[name, valueFrom.secretKeyRef]],
    ),
  )

test('retired legacy PVC manifests are removed after verified cold archival', () => {
  const manifest = readFileSync(
    resolve(baynDir, '../../../services/bayn/tools/operations/legacy-db-and-pvc-archive-2026-12-22.sha256'),
    'utf8',
  )
  expect(manifest).toContain('1296f3363664ecaaaac3299624d0bc744f4a79b63fc6a7a5bc5890c8e7db296f')
  for (const retired of ['retained-daily-sleeve-receipts.yaml', 'opencode-retained-state.yaml']) {
    expect(kustomization.resources).not.toContain(retired)
    expect(existsSync(resolve(baynDir, retired))).toBe(false)
  }
  for (const resource of kustomization.resources) {
    if (resource.endsWith('.yaml')) {
      const content = readManifest(resource)
      expect(content).not.toContain('bayn-macro-daily-sleeves-receipts')
      expect(content).not.toContain('bayn-opencode-state')
    }
  }
})

test('the research worker alone owns the weekday Jev rehearsal', () => {
  const flag = 'BAYN_JEV_REHEARSAL_ENABLED'
  expect(research.spec.template.spec.containers[0].env.filter(({ name }) => name === flag)).toEqual([
    { name: flag, value: 'true' },
  ])
  expect(kustomization.resources.filter((file) => readManifest(file).includes(flag))).toEqual(['research-worker.yaml'])
  expect(kustomization.resources).not.toContain('jev-rehearsal.yaml')
})

test('daily scorecard runs as a least-privilege read-only RestateDeployment without broker or proxy access', () => {
  expect(kustomization.resources).toContain('daily-scorecard-worker.yaml')
  expect(kustomization.resources).toContain('daily-scorecard-networkpolicy.yaml')
  for (const removed of [
    'intraday-shadow-worker.yaml',
    'intraday-shadow-networkpolicy.yaml',
    'daily-sleeves-worker.yaml',
    'daily-sleeves-networkpolicy.yaml',
    'macro-daily-sleeves-cronjob.yaml',
    'daily-scorecard-cronjob.yaml',
    'daily-jobs-networkpolicy.yaml',
    'macro-daily-sleeves-receipts.yaml',
    'alpaca-macro-core-sealedsecret.yaml',
    'alpaca-macro-canary-sealedsecret.yaml',
  ]) {
    expect(kustomization.resources).not.toContain(removed)
    expect(existsSync(resolve(baynDir, removed))).toBe(false)
  }

  for (const resource of kustomization.resources) {
    if (resource.endsWith('.yaml')) {
      expect(readManifest(resource)).not.toContain('bayn-intraday-shadow')
    }
  }

  expect(worker).toMatchObject({
    apiVersion: 'restate.dev/v1beta1',
    kind: 'RestateDeployment',
    metadata: { name: 'bayn-daily-scorecard' },
    spec: {
      replicas: 1,
      restate: { register: { service: { name: 'restate', namespace: 'restate', port: 9070 } } },
    },
  })

  const podSpec = worker.spec.template.spec
  expect(podSpec).toMatchObject({
    serviceAccountName: 'bayn',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
  })
  const container = podSpec.containers[0]
  expect(container.name).toBe('daily-scorecard')
  expect(container.image).toBe('bayn-research')
  expect(container.command).toEqual(['node', 'dist/restate-daily-sleeves-server.js'])
  expect(container.envFrom).toBeUndefined()

  const rawWorker = JSON.stringify(worker)
  for (const forbidden of [
    'BAYN_MACRO_',
    'bayn-alpaca-macro',
    'bayn-alpaca-auth',
    'BAYN_ALPACA_',
    'bayn-db-app',
    'bayn-research-writer-db',
    'BAYN_FEATURE_FLAGS_',
    'HTTPS_PROXY',
    'NODE_USE_ENV_PROXY',
    'NO_PROXY',
    'bayn-egress-proxy',
  ]) {
    expect(rawWorker).not.toContain(forbidden)
  }
  expect(rawWorker).not.toMatch(/\blive\b/)

  expect(secretRefs(container)).toEqual({
    BAYN_GAIN_CLICKHOUSE_USERNAME: { name: 'bayn-clickhouse-auth', key: 'username' },
    BAYN_GAIN_CLICKHOUSE_PASSWORD: { name: 'bayn-clickhouse-auth', key: 'password' },
    BAYN_SCORECARD_POSTGRES_USERNAME: { name: 'bayn-audit-ro-db', key: 'username' },
    BAYN_SCORECARD_POSTGRES_PASSWORD: { name: 'bayn-audit-ro-db', key: 'password' },
  })
  expect(container.env).toContainEqual({
    name: 'BAYN_GAIN_CLICKHOUSE_URL',
    value: 'http://torghut-clickhouse.torghut.svc.cluster.local:8123',
  })
  expect(container.env.some(({ name }) => name.startsWith('BAYN_CLICKHOUSE_'))).toBe(false)
  expect(container.env).toContainEqual({
    name: 'RESTATE_REQUEST_IDENTITY_KEYS',
    value: 'publickeyv1_6PArFXa3x8V1xx69kZVRyB7uP1fUoZ44wes6vAHYF6NL',
  })
  expect(container.env).toContainEqual({
    name: 'RESTATE_INGRESS_ORIGIN',
    value: 'http://restate.restate.svc.cluster.local:8080',
  })
  expect(container.env).toContainEqual({
    name: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    value: 'http://bayn-telemetry.bayn.svc.cluster.local:4318/v1/traces',
  })
  expect(container.env).toContainEqual({
    name: 'BAYN_GLITCHTIP_DSN',
    valueFrom: { configMapKeyRef: { name: 'bayn-glitchtip-dsns', key: 'bayn-research' } },
  })
  expect(container.env).toContainEqual({
    name: 'BAYN_AUDIT_ACCOUNT_ID',
    value: 'c0111180-21b2-4d7e-aef0-48e7abb9ad6d',
  })
  expect(podSpec.volumes).toEqual([
    {
      name: 'postgres-ca',
      secret: { secretName: 'bayn-db-ca', defaultMode: 444, items: [{ key: 'ca.crt', path: 'ca.crt' }] },
    },
    {
      name: 'tmp',
      ephemeral: {
        volumeClaimTemplate: {
          spec: {
            accessModes: ['ReadWriteOnce'],
            storageClassName: 'ssd',
            resources: { requests: { storage: '512Mi' } },
          },
        },
      },
    },
  ])
})

test('bayn-daily-scorecard network policies enforce Restate ingress, replica-only DB, and no proxy egress', () => {
  const docs = parseAllDocuments(readManifest('daily-scorecard-networkpolicy.yaml')).map((doc) => doc.toJSON())
  expect(docs).toHaveLength(2)
  const [policy, dbIngress] = docs

  expect(policy.metadata.name).toBe('bayn-daily-scorecard')
  expect(policy.spec.podSelector.matchLabels).toEqual({ 'app.kubernetes.io/name': 'bayn-daily-scorecard' })
  expect(policy.spec.policyTypes).toEqual(['Ingress', 'Egress'])
  expect(policy.spec.ingress).toEqual([
    {
      from: [
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'restate' } },
          podSelector: { matchLabels: { app: 'restate' } },
        },
      ],
      ports: [{ port: 9080, protocol: 'TCP' }],
    },
  ])
  expect(JSON.stringify(policy.spec.egress)).not.toContain('bayn-egress-proxy')
  expect(
    policy.spec.egress.some((rule: { ports: { port: number }[] }) => rule.ports.some((p) => p.port === 3128)),
  ).toBe(false)
  expect(policy.spec.egress).toContainEqual({
    to: [{ podSelector: { matchLabels: { 'cnpg.io/cluster': 'bayn-db', 'cnpg.io/instanceRole': 'replica' } } }],
    ports: [{ port: 5432, protocol: 'TCP' }],
  })
  expect(
    policy.spec.egress.filter((rule: { ports: { port: number }[] }) => rule.ports.some((p) => p.port === 8123)),
  ).toEqual([
    {
      to: [
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'torghut' } },
          podSelector: {
            matchLabels: {
              'clickhouse.altinity.com/chi': 'torghut-clickhouse',
              'clickhouse.altinity.com/cluster': 'default',
            },
          },
        },
      ],
      ports: [{ port: 8123, protocol: 'TCP' }],
    },
  ])
  expect(policy.spec.egress).toContainEqual({
    to: [
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'restate' } },
        podSelector: { matchLabels: { app: 'restate' } },
      },
    ],
    ports: [{ port: 8080, protocol: 'TCP' }],
  })
  expect(policy.spec.egress).toContainEqual({
    to: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-telemetry' } } }],
    ports: [{ port: 4318, protocol: 'TCP' }],
  })
  expect(policy.spec.egress).toContainEqual({
    to: [
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'glitchtip' } },
        podSelector: {
          matchLabels: { 'app.kubernetes.io/name': 'glitchtip', 'app.kubernetes.io/component': 'web' },
        },
      },
    ],
    ports: [{ port: 8000, protocol: 'TCP' }],
  })

  expect(dbIngress.metadata.name).toBe('bayn-db-daily-scorecard-ingress')
  expect(dbIngress.spec).toEqual({
    podSelector: { matchLabels: { 'cnpg.io/cluster': 'bayn-db', 'cnpg.io/instanceRole': 'replica' } },
    policyTypes: ['Ingress'],
    ingress: [
      {
        from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-daily-scorecard' } } }],
        ports: [{ port: 5432, protocol: 'TCP' }],
      },
    ],
  })
})

test('ClickHouse ingress admits only bayn-daily-scorecard on TCP 8123 and retired policy stays removed', () => {
  const file = 'bayn-daily-scorecard-networkpolicy.yaml'
  const clickhouseKustomization = parse(readFileSync(resolve(clickhouseDir, 'kustomization.yaml'), 'utf8')) as {
    resources: string[]
  }
  expect(clickhouseKustomization.resources).toContain(file)
  expect(clickhouseKustomization.resources).not.toContain('bayn-intraday-shadow-networkpolicy.yaml')
  expect(existsSync(resolve(clickhouseDir, 'bayn-intraday-shadow-networkpolicy.yaml'))).toBe(false)
  for (const resource of clickhouseKustomization.resources) {
    if (resource.endsWith('.yaml')) {
      expect(readFileSync(resolve(clickhouseDir, resource), 'utf8')).not.toContain('bayn-intraday-shadow')
    }
  }
  const service = parse(readFileSync(resolve(clickhouseDir, 'clickhouse-service.yaml'), 'utf8'))
  const ingress = parse(readFileSync(resolve(clickhouseDir, file), 'utf8'))
  expect(ingress.spec).toEqual({
    podSelector: { matchLabels: service.spec.selector },
    policyTypes: ['Ingress'],
    ingress: [
      {
        from: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'bayn' } },
            podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-daily-scorecard' } },
          },
        ],
        ports: [{ port: 8123, protocol: 'TCP' }],
      },
    ],
  })
})

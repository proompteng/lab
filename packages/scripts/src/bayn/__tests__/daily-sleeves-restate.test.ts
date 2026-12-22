import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'

type SecretRef = { name: string; key: string }
type Container = {
  name: string
  image: string
  command: string[]
  envFrom?: unknown[]
  env: { name: string; value?: string; valueFrom?: { secretKeyRef?: SecretRef } }[]
  volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[]
}
type RestateDeployment = {
  apiVersion: string
  kind: string
  metadata: { name: string }
  spec: {
    replicas: number
    restate: { register: { service: { name: string; namespace: string; port: number } } }
    template: {
      spec: {
        serviceAccountName: string
        automountServiceAccountToken: boolean
        containers: Container[]
        volumes: {
          name: string
          secret?: { secretName: string; items: { key: string; path: string }[] }
          emptyDir?: { sizeLimit: string }
        }[]
      }
    }
  }
}

const baynDir = resolve(import.meta.dir, '../../../../../argocd/applications/bayn')
const readManifest = (filename: string) => readFileSync(resolve(baynDir, filename), 'utf8')
const read = (filename: string) => parse(readManifest(filename))
const worker = read('daily-sleeves-worker.yaml') as RestateDeployment
const research = read('research-worker.yaml') as RestateDeployment
const kustomization = read('kustomization.yaml') as { resources: string[] }
const secretRefs = (container: Container) =>
  Object.fromEntries(
    container.env.flatMap(({ name, valueFrom }) =>
      valueFrom?.secretKeyRef === undefined ? [] : [[name, valueFrom.secretKeyRef]],
    ),
  )

test('historical receipt claims stay protected and unmounted', () => {
  const file = 'retained-daily-sleeve-receipts.yaml'
  expect(kustomization.resources).toContain(file)
  const claims = parseAllDocuments(readManifest(file)).map((doc) => doc.toJSON())
  const claim = (name: string, storageClassName: string, accessMode: string) => ({
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name,
      annotations: { 'argocd.argoproj.io/sync-options': 'Prune=false,Delete=false' },
      labels: { 'app.kubernetes.io/part-of': 'bayn' },
    },
    spec: { accessModes: [accessMode], storageClassName, resources: { requests: { storage: '1Gi' } } },
  })
  expect(claims).toEqual([
    claim('bayn-macro-daily-sleeves-receipts', 'rook-cephfs', 'ReadWriteMany'),
    claim('bayn-macro-daily-sleeves-receipts-rbd', 'rook-ceph-block', 'ReadWriteOncePod'),
  ])
  for (const resource of kustomization.resources) {
    if (resource !== file && resource.endsWith('.yaml')) {
      expect(readManifest(resource)).not.toContain('bayn-macro-daily-sleeves-receipts')
    }
  }
})

test('daily sleeves and scorecard run on Restate without legacy CronJobs or storage mounts', () => {
  expect(kustomization.resources).toContain('daily-sleeves-worker.yaml')
  expect(kustomization.resources).toContain('daily-sleeves-networkpolicy.yaml')
  for (const removed of [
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

  expect(worker).toMatchObject({
    apiVersion: 'restate.dev/v1beta1',
    kind: 'RestateDeployment',
    metadata: { name: 'bayn-daily-sleeves' },
    spec: {
      replicas: 1,
      restate: { register: { service: { name: 'restate', namespace: 'restate', port: 9070 } } },
    },
  })

  const podSpec = worker.spec.template.spec
  expect(podSpec).toMatchObject({ serviceAccountName: 'bayn', automountServiceAccountToken: false })
  expect(podSpec.containers).toHaveLength(1)
  const container = podSpec.containers[0]
  expect(container.image).toBe(research.spec.template.spec.containers[0].image)
  expect(container.image).toBe('bayn-research')
  expect(container.command).toEqual(['node', 'dist/restate-daily-sleeves-server.js'])
  expect(container.envFrom ?? []).toEqual([])

  expect(JSON.stringify(worker)).not.toContain('BAYN_MACRO_')
  expect(JSON.stringify(worker)).not.toContain('bayn-alpaca-macro')
  expect(JSON.stringify(worker)).not.toContain('BAYN_ALPACA_ACCOUNT_ID')
  expect(JSON.stringify(worker)).not.toContain('bayn-db-app')
  expect(JSON.stringify(worker)).not.toMatch(/\blive\b/)

  expect(secretRefs(container)).toEqual({
    BAYN_ALPACA_KEY_ID: { name: 'bayn-alpaca-auth', key: 'key-id' },
    BAYN_ALPACA_SECRET_KEY: { name: 'bayn-alpaca-auth', key: 'secret-key' },
    BAYN_SCORECARD_POSTGRES_USERNAME: { name: 'bayn-audit-ro-db', key: 'username' },
    BAYN_SCORECARD_POSTGRES_PASSWORD: { name: 'bayn-audit-ro-db', key: 'password' },
  })
  expect(container.env).toContainEqual({
    name: 'RESTATE_REQUEST_IDENTITY_KEYS',
    value: 'publickeyv1_6PArFXa3x8V1xx69kZVRyB7uP1fUoZ44wes6vAHYF6NL',
  })
  expect(container.env).toContainEqual({
    name: 'RESTATE_INGRESS_ORIGIN',
    value: 'http://restate.restate.svc.cluster.local:8080',
  })
  expect(container.env).toContainEqual({
    name: 'HTTPS_PROXY',
    value: 'http://bayn-egress-proxy.bayn.svc.cluster.local:3128',
  })
  expect(podSpec.volumes).toEqual([
    {
      name: 'postgres-ca',
      secret: { secretName: 'bayn-db-ca', defaultMode: 444, items: [{ key: 'ca.crt', path: 'ca.crt' }] },
    },
    { name: 'tmp', emptyDir: { sizeLimit: '256Mi' } },
  ])
})

test('bayn-daily-sleeves network policy allows only Restate ingress and least-privilege egress', () => {
  const docs = parseAllDocuments(readManifest('daily-sleeves-networkpolicy.yaml')).map((doc) => doc.toJSON())
  expect(docs).toHaveLength(1)
  const policy = docs[0]
  expect(policy.metadata.name).toBe('bayn-daily-sleeves')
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
  expect(policy.spec.egress).toContainEqual({
    to: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-egress-proxy' } } }],
    ports: [{ port: 3128, protocol: 'TCP' }],
  })
  expect(policy.spec.egress).toContainEqual({
    to: [{ podSelector: { matchLabels: { 'cnpg.io/cluster': 'bayn-db', 'cnpg.io/instanceRole': 'replica' } } }],
    ports: [{ port: 5432, protocol: 'TCP' }],
  })
  expect(policy.spec.egress).toContainEqual({
    to: [
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'restate' } },
        podSelector: { matchLabels: { app: 'restate' } },
      },
    ],
    ports: [{ port: 8080, protocol: 'TCP' }],
  })
})

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'

type SecretRef = { name: string; key: string }
type Container = {
  name: string
  image: string
  command: string[]
  args: string[]
  envFrom?: unknown[]
  env: { name: string; value?: string; valueFrom?: { secretKeyRef?: SecretRef } }[]
  volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[]
}
type PodSpec = {
  serviceAccountName: string
  automountServiceAccountToken: boolean
  containers: Container[]
  initContainers?: Container[]
  volumes: {
    name: string
    secret?: { secretName: string; items: { key: string; path: string }[] }
    persistentVolumeClaim?: { claimName: string; readOnly?: boolean }
  }[]
}
type CronJob = {
  apiVersion: string
  kind: string
  metadata: { name: string; namespace: string }
  spec: {
    timeZone: string
    schedule: string
    concurrencyPolicy: string
    startingDeadlineSeconds: number
    successfulJobsHistoryLimit: number
    failedJobsHistoryLimit: number
    jobTemplate: { spec: { backoffLimit: number; activeDeadlineSeconds: number; template: { spec: PodSpec } } }
  }
}

const readManifest = (filename: string) =>
  readFileSync(resolve(import.meta.dir, '../../../../../argocd/applications/bayn', filename), 'utf8')
const read = (filename: string) => parse(readManifest(filename))
const macroFile = 'macro-daily-sleeves-cronjob.yaml'
const scorecardFile = 'daily-scorecard-cronjob.yaml'
const macro = read(macroFile) as CronJob
const scorecard = read(scorecardFile) as CronJob
const research = read('research-worker.yaml') as { spec: { template: { spec: { containers: Container[] } } } }
const kustomization = read('kustomization.yaml') as { resources: string[] }
const pod = (job: CronJob) => job.spec.jobTemplate.spec.template.spec
const secretRefs = (container: Container) =>
  Object.fromEntries(
    container.env.flatMap(({ name, valueFrom }) =>
      valueFrom?.secretKeyRef === undefined ? [] : [[name, valueFrom.secretKeyRef]],
    ),
  )

test('Bayn jobs are registered, weekday after the SIP embargo, and use the research image alias', () => {
  for (const [filename, job, name, schedule] of [
    [macroFile, macro, 'bayn-macro-daily-sleeves', '20 20 * * 1-5'],
    [scorecardFile, scorecard, 'bayn-daily-scorecard', '35 20 * * 1-5'],
  ] as const) {
    expect(kustomization.resources).toContain(filename)
    expect(job).toMatchObject({ kind: 'CronJob', apiVersion: 'batch/v1', metadata: { name, namespace: 'bayn' } })
    expect(job.spec).toMatchObject({ schedule, timeZone: 'America/New_York', concurrencyPolicy: 'Forbid' })
    expect(pod(job)).toMatchObject({ serviceAccountName: 'bayn', automountServiceAccountToken: false })
    if (name === 'bayn-daily-scorecard') {
      expect(pod(job).initContainers ?? []).toEqual([])
    } else {
      expect((pod(job).initContainers ?? []).map(({ name: containerName }) => containerName)).toEqual(['macro-core'])
    }
    for (const container of [...(pod(job).initContainers ?? []), ...pod(job).containers]) {
      expect(container.image).toBe(research.spec.template.spec.containers[0].image)
      expect(container.image).toBe('bayn-research')
      expect(container.envFrom ?? []).toEqual([])
    }
    expect(JSON.stringify(job)).not.toContain('bayn-alpaca-auth')
    expect(JSON.stringify(job)).not.toContain('bayn-db-app')
  }
})

test('macro-core init captures shadow baseline before promoted macro-v3 and macro-canary submit paper orders with durable journals', () => {
  expect(macro.spec).toMatchObject({
    startingDeadlineSeconds: 1800,
    successfulJobsHistoryLimit: 5,
    failedJobsHistoryLimit: 5,
    jobTemplate: { spec: { backoffLimit: 1, activeDeadlineSeconds: 600 } },
  })
  const { initContainers = [], containers, volumes } = pod(macro)
  expect(initContainers.map(({ name }) => name)).toEqual(['macro-core'])
  expect(containers.map(({ name }) => name)).toEqual(['macro-canary', 'macro-v3'])
  expect(volumes.filter(({ secret }) => secret !== undefined)).toEqual([])
  for (const [container, sleeve, secretSleeve, entrypoint, expectedMode] of [
    [initContainers[0], 'core', 'core', 'run-macro-etf-core-rebalance', 'shadow'],
    [containers[0], 'canary', 'canary', 'run-macro-canary-etf-rebalance', 'paper-submit'],
    [containers[1], 'macro-v3', 'core', 'run-macro-v3-rebalance', 'paper-submit'],
  ] as const) {
    const name = `bayn-alpaca-macro-${secretSleeve}-auth`
    const prefix = `BAYN_MACRO_${secretSleeve.toUpperCase()}_ALPACA`
    expect(secretRefs(container)).toEqual({
      [`${prefix}_ACCOUNT_ID`]: { name, key: 'account-id' },
      [`${prefix}_KEY_ID`]: { name, key: 'key-id' },
      [`${prefix}_SECRET_KEY`]: { name, key: 'secret-key' },
    })
    expect(container.env.some((entry) => entry.name.startsWith('BAYN_ALPACA_'))).toBe(false)
    const invocation = [...container.command, ...container.args].join(' ')
    expect(invocation).toContain(`node dist/${entrypoint}.js --mode ${expectedMode}`)
    expect([...invocation.matchAll(/--mode(?:\s+|=)(\S+)/g)].map((match) => match[1])).toEqual([expectedMode])
    expect(invocation).not.toMatch(/\blive\b/)
    if (expectedMode === 'paper-submit') {
      expect(invocation).toContain(`--confirm-paper-account "$${prefix}_ACCOUNT_ID"`)
      expect(invocation).toContain('mkdir -p "$dir" "$dir/journals"')
      expect(invocation).toContain('*submissions.jsonl')
      expect(invocation).toContain('archive="${archive:-$dir/journals/$run_tag}"')
      expect(invocation).toContain('if [ -e "$run/receipt.json" ]; then')
      expect(invocation).toContain('trap cleanup EXIT')
    } else {
      expect(invocation).not.toMatch(/\bpaper-submit\b/)
    }
    if (sleeve === 'core') {
      expect(invocation).toContain('--profile F4')
      expect(invocation).toContain('cur.executionSession === next.executionSession && curClean && nextBlocked')
    }
    if (sleeve === 'core' || sleeve === 'macro-v3') expect(invocation).toContain('--exclude-symbols ""')
    expect(invocation).toContain(`dir=/tmp/bayn-macro-sleeves/${sleeve}`)
    expect(invocation).toContain('--capital-budget-usd 10000')
  }
})

test('scorecard is enabled with bounded job retention', () => {
  expect(scorecard.spec).toMatchObject({
    suspend: false,
    successfulJobsHistoryLimit: 3,
    failedJobsHistoryLimit: 3,
    jobTemplate: { spec: { ttlSecondsAfterFinished: 3600 } },
  })
})

test('one RBD claim hands receipts from the macro Pod to the read-only scorecard without replacing the old claim', () => {
  const claimFile = 'macro-daily-sleeves-receipts.yaml'
  const legacyClaim = 'bayn-macro-daily-sleeves-receipts'
  const rbdClaim = 'bayn-macro-daily-sleeves-receipts-rbd'
  const retain = { 'argocd.argoproj.io/sync-options': 'Prune=false,Delete=false' }
  expect(kustomization.resources).toContain(claimFile)
  expect(parseAllDocuments(readManifest(claimFile)).map((document) => document.toJSON())).toMatchObject([
    {
      kind: 'PersistentVolumeClaim',
      metadata: { name: legacyClaim, annotations: retain },
      spec: {
        storageClassName: 'rook-cephfs',
        accessModes: ['ReadWriteMany'],
        resources: { requests: { storage: '1Gi' } },
      },
    },
    {
      kind: 'PersistentVolumeClaim',
      metadata: { name: rbdClaim, annotations: retain },
      spec: { storageClassName: 'rook-ceph-block', accessModes: ['ReadWriteOncePod'] },
    },
  ])
  expect(pod(macro).volumes).toEqual([{ name: 'receipts', persistentVolumeClaim: { claimName: rbdClaim } }])
  for (const container of [...(pod(macro).initContainers ?? []), ...pod(macro).containers])
    expect(container.volumeMounts).toEqual([{ name: 'receipts', mountPath: '/tmp/bayn-macro-sleeves' }])
  expect(pod(scorecard).volumes.find(({ name }) => name === 'receipts')?.persistentVolumeClaim).toEqual({
    claimName: rbdClaim,
    readOnly: true,
  })
  for (const job of [macro, scorecard]) {
    expect(pod(job)).toMatchObject({
      nodeSelector: { 'network.proompteng.ai/100g': 'true' },
      securityContext: { runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532 },
    })
  }
})

test('scorecard has only the audit login, Paper account ID, TLS trust, and a read-only receipt mount', () => {
  expect(pod(scorecard).containers).toHaveLength(1)
  const [container] = pod(scorecard).containers
  expect(container.command).toEqual(['node', 'dist/bayn-daily-scorecard.js'])
  expect(container.args).toContain('--postgres')
  expect(container.args).toContain('--macro-v3-dir')
  expect(container.args).toContain('/tmp/bayn-macro-sleeves/macro-v3')
  expect(container.env).toEqual([
    {
      name: 'BAYN_SCORECARD_POSTGRES_USERNAME',
      valueFrom: { secretKeyRef: { name: 'bayn-audit-ro-db', key: 'username' } },
    },
    {
      name: 'BAYN_SCORECARD_POSTGRES_PASSWORD',
      valueFrom: { secretKeyRef: { name: 'bayn-audit-ro-db', key: 'password' } },
    },
    { name: 'BAYN_AUDIT_ACCOUNT_ID', value: 'c0111180-21b2-4d7e-aef0-48e7abb9ad6d' },
  ])
  expect(container.volumeMounts).toContainEqual({
    name: 'postgres-ca',
    mountPath: '/var/run/secrets/bayn/postgres',
    readOnly: true,
  })
  expect(container.volumeMounts).toContainEqual({
    name: 'receipts',
    mountPath: '/tmp/bayn-macro-sleeves',
    readOnly: true,
  })
  expect(pod(scorecard).volumes.find(({ name }) => name === 'postgres-ca')?.secret).toMatchObject({
    secretName: 'bayn-db-ca',
    items: [{ key: 'ca.crt', path: 'ca.crt' }],
  })
})

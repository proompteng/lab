import { describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import {
  assertDurableWorkspaceFenceMatch,
  buildDurableWorkspaceFence,
  DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  ensureRunWorkspace,
  isStaleDurableWorkspaceFence,
  isWorkspaceClaimBindingPendingError,
  parseAttemptGeneration,
  runWorkspaceClaimName,
  validateRunWorkspaceClaim,
  WorkspaceClaimBindingPendingError,
  type RunWorkspaceKubeClient,
} from './workspace'

const RUN_API = 'agents.proompteng.ai/v1alpha1'
const DEFAULT_CLASS = 'rook-ceph-block'
const DEFAULT_PROVISIONER = 'rook-ceph.rbd.csi.ceph.com'
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

const makeAgentRun = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const metadataOverrides = (overrides.metadata as Record<string, unknown> | undefined) ?? {}
  return {
    apiVersion: RUN_API,
    kind: 'AgentRun',
    ...overrides,
    metadata: {
      name: 'codex-durable-run',
      namespace: 'agents',
      uid: '11111111-2222-4333-8444-555555555555',
      ...metadataOverrides,
    },
  }
}

const makeConflictError = (name: string) =>
  Object.assign(new Error(`persistentvolumeclaims "${name}" already exists`), {
    code: 409,
    statusCode: 409,
  })

type FakePvcClusterOptions = {
  assignDefaultStorageClass?: boolean
  defaultStorageClass?: string
  autoBind?: boolean
}

const createFakePvcCluster = (options: FakePvcClusterOptions = {}) => {
  const assignDefaultStorageClass = options.assignDefaultStorageClass ?? true
  const defaultStorageClass = options.defaultStorageClass ?? DEFAULT_CLASS
  const autoBind = options.autoBind ?? false

  const store = new Map<string, Record<string, unknown>>()
  const createdManifests: Array<{ manifest: Record<string, unknown>; namespace?: string | null }> = []
  let seq = 0

  const keyFor = (namespace: string, name: string) => `${namespace}/${name}`

  const bindClaim = (namespace: string, name: string) => {
    const claim = store.get(keyFor(namespace, name))
    if (!claim) throw new Error(`Missing claim ${namespace}/${name}`)
    const metadata = claim.metadata as Record<string, unknown>
    const spec = claim.spec as Record<string, unknown>
    const uid = metadata.uid as string
    metadata.annotations = {
      ...(metadata.annotations as Record<string, unknown> | undefined),
      'pv.kubernetes.io/bind-completed': 'yes',
      'pv.kubernetes.io/bound-by-controller': 'yes',
      'volume.kubernetes.io/storage-provisioner': DEFAULT_PROVISIONER,
      'volume.beta.kubernetes.io/storage-provisioner': DEFAULT_PROVISIONER,
    }
    spec.volumeName = `pvc-${uid}`
    claim.status = {
      phase: 'Bound',
      accessModes: ['ReadWriteOncePod'],
      capacity: { storage: '16Gi' },
    }
    return structuredClone(claim)
  }

  const get = vi.fn<KubernetesClient['get']>(async (resource, name, namespace) => {
    expect(resource).toBe(RESOURCE_MAP.PersistentVolumeClaim)
    const found = store.get(keyFor(namespace, name))
    return found ? structuredClone(found) : null
  })

  const createManifest = vi.fn<KubernetesClient['createManifest']>(async (manifestText, namespace) => {
    const parsed = JSON.parse(manifestText) as Record<string, unknown>
    createdManifests.push({ manifest: structuredClone(parsed), namespace })

    const metadata = parsed.metadata as Record<string, unknown>
    const claimNamespace = (metadata.namespace as string | undefined) ?? namespace ?? ''
    const claimName = metadata.name as string
    const key = keyFor(claimNamespace, claimName)

    if (store.has(key)) throw makeConflictError(claimName)

    seq += 1
    const uid = `pvc-uid-${String(seq).padStart(4, '0')}`
    const persisted: Record<string, unknown> = structuredClone(parsed)
    const persistedMetadata = persisted.metadata as Record<string, unknown>
    const persistedSpec = persisted.spec as Record<string, unknown>
    persistedMetadata.namespace = claimNamespace
    persistedMetadata.uid = uid
    persistedMetadata.resourceVersion = String(seq)
    persistedMetadata.finalizers = ['kubernetes.io/pvc-protection']
    if (assignDefaultStorageClass && persistedSpec.storageClassName === undefined) {
      persistedSpec.storageClassName = defaultStorageClass
    }
    persisted.status = { phase: 'Pending' }
    store.set(key, persisted)

    return autoBind ? bindClaim(claimNamespace, claimName) : structuredClone(persisted)
  })

  const kube: RunWorkspaceKubeClient = { get, createManifest }

  return {
    kube,
    get,
    createManifest,
    store,
    createdManifests,
    bindClaim,
    getRaw: (namespace: string, name: string) => store.get(keyFor(namespace, name)),
  }
}

describe('durable AgentRun workspace claim helper', () => {
  it('creates a 16Gi owner-referenced ReadWriteOncePod claim on default dynamic CSI storage', async () => {
    expect(DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH).toBe('checkout')
    const cluster = createFakePvcCluster({ assignDefaultStorageClass: true })
    const run = makeAgentRun()

    const result = await ensureRunWorkspace(cluster.kube, run)

    expect(result.claimName).toBe(runWorkspaceClaimName('11111111-2222-4333-8444-555555555555'))
    expect(result.claimName.length).toBeLessThanOrEqual(63)
    expect(result.claimName).toMatch(DNS_LABEL_RE)
    expect(result.uid).toBe('pvc-uid-0001')

    expect(cluster.get).toHaveBeenCalledTimes(1)
    expect(cluster.get).toHaveBeenCalledWith(RESOURCE_MAP.PersistentVolumeClaim, result.claimName, 'agents')
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)

    const { manifest, namespace } = cluster.createdManifests[0]!
    expect(namespace).toBe('agents')
    expect(manifest).toEqual({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: result.claimName,
        namespace: 'agents',
        labels: {
          'agents.proompteng.ai/agent-run': 'codex-durable-run',
          'agents.proompteng.ai/run-uid': '11111111-2222-4333-8444-555555555555',
          'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
        },
        ownerReferences: [
          {
            apiVersion: RUN_API,
            kind: 'AgentRun',
            name: 'codex-durable-run',
            uid: '11111111-2222-4333-8444-555555555555',
            controller: true,
          },
        ],
      },
      spec: {
        accessModes: ['ReadWriteOncePod'],
        volumeMode: 'Filesystem',
        resources: { requests: { storage: '16Gi' } },
      },
    })
    expect('storageClassName' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('dataSource' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('dataSourceRef' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('selector' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('volumeName' in (manifest.spec as Record<string, unknown>)).toBe(false)
    const ownerRef = (manifest.metadata as Record<string, unknown[]>).ownerReferences![0] as Record<string, unknown>
    expect('blockOwnerDeletion' in ownerRef).toBe(false)
  })

  it('supports cluster-assigned default storage classes and long dotted AgentRun names', async () => {
    const cluster = createFakePvcCluster({ assignDefaultStorageClass: true, defaultStorageClass: 'standard' })
    const longName = `${'long-segment-'.repeat(10)}leaf.01`
    const run = makeAgentRun({
      metadata: {
        name: longName,
        namespace: 'synthesis',
        uid: '22222222-3333-4444-8555-666666666666',
      },
    })

    const result = await ensureRunWorkspace(cluster.kube, run)
    expect(result.claimName.length).toBeLessThanOrEqual(63)
    expect(result.claimName).toMatch(DNS_LABEL_RE)

    const { manifest, namespace } = cluster.createdManifests[0]!
    expect(namespace).toBe('synthesis')
    const metadata = manifest.metadata as Record<string, unknown>
    const labels = metadata.labels as Record<string, string>
    const ownerRef = (metadata.ownerReferences as Array<Record<string, unknown>>)[0]!
    expect(labels['agents.proompteng.ai/agent-run']!.length).toBeLessThanOrEqual(63)
    expect(ownerRef.name).toBe(longName)
  })

  it('reuses an existing claim idempotently before and after status.runtimeRef.workspaceUid is pinned and bound', async () => {
    const cluster = createFakePvcCluster({ assignDefaultStorageClass: true })
    const run = makeAgentRun()

    const first = await ensureRunWorkspace(cluster.kube, run)
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)

    const second = await ensureRunWorkspace(cluster.kube, run)
    expect(second).toEqual(first)
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)

    cluster.bindClaim('agents', first.claimName)
    const pinnedRun = makeAgentRun({
      status: {
        phase: 'Running',
        runtimeRef: {
          type: 'job',
          name: 'codex-durable-run-job',
          namespace: 'agents',
          workspaceUid: first.uid,
        },
      },
    })

    const third = await ensureRunWorkspace(cluster.kube, pinnedRun)
    expect(third).toEqual(first)
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)
    expect(validateRunWorkspaceClaim(cluster.getRaw('agents', first.claimName), pinnedRun, first.uid)).toEqual(first)
  })

  it('isolates claims across recreated AgentRuns with identical names and different UIDs', async () => {
    const cluster = createFakePvcCluster({ autoBind: true })
    const runA = makeAgentRun({ metadata: { name: 'same-name', namespace: 'agents', uid: 'uid-run-a' } })
    const runB = makeAgentRun({ metadata: { name: 'same-name', namespace: 'agents', uid: 'uid-run-b' } })

    const claimA = await ensureRunWorkspace(cluster.kube, runA)
    const claimB = await ensureRunWorkspace(cluster.kube, runB)

    expect(claimA.claimName).not.toBe(claimB.claimName)
    expect(claimA.uid).not.toBe(claimB.uid)
    expect(cluster.store.size).toBe(2)
  })

  it('ignores external configuration attempts in run.spec, labels, and annotations', async () => {
    const cluster = createFakePvcCluster()
    const run = makeAgentRun({
      metadata: {
        name: 'untrusted-config-run',
        namespace: 'agents',
        uid: '33333333-4444-4555-8666-777777777777',
        labels: { 'agents.proompteng.ai/workspace-claim': 'agy-ultra-shared-session' },
        annotations: {
          'volume.beta.kubernetes.io/storage-class': 'local-path',
          'agents.proompteng.ai/workspace-size': '1Ti',
        },
      },
      spec: {
        parameters: {
          workspaceClaim: 'agy-ultra-shared-session',
          storageClassName: 'local-path',
          storageSize: '2Ti',
          accessMode: 'ReadWriteMany',
        },
        workload: {
          volumes: [{ type: 'pvc', name: 'workspace', claimName: 'agy-ultra-shared-session', mountPath: '/workspace' }],
        },
      },
    })

    const result = await ensureRunWorkspace(cluster.kube, run)
    expect(result.claimName).not.toContain('agy-ultra-shared-session')
    const { manifest } = cluster.createdManifests[0]!
    expect((manifest.metadata as Record<string, unknown>).annotations).toBeUndefined()
    expect(manifest.spec).toEqual({
      accessModes: ['ReadWriteOncePod'],
      volumeMode: 'Filesystem',
      resources: { requests: { storage: '16Gi' } },
    })
  })

  describe('concurrent create conflict handling', () => {
    it('adopts a valid concurrent claim on 409 Conflict via single re-read without watch or sleep', async () => {
      const cluster = createFakePvcCluster({ autoBind: true })
      const run = makeAgentRun()

      let releaseInitialGets!: () => void
      const initialGetsGate = new Promise<void>((resolve) => {
        releaseInitialGets = resolve
      })
      let getCount = 0
      const racingKube: RunWorkspaceKubeClient = {
        get: vi.fn(async (resource, name, namespace) => {
          getCount += 1
          if (getCount <= 2) {
            if (getCount === 2) releaseInitialGets()
            await initialGetsGate
            return null
          }
          return cluster.kube.get(resource, name, namespace)
        }),
        createManifest: cluster.kube.createManifest,
      }

      const [first, second] = await Promise.all([
        ensureRunWorkspace(racingKube, run),
        ensureRunWorkspace(racingKube, run),
      ])

      expect(first).toEqual(second)
      expect(first.uid).toBe('pvc-uid-0001')
      expect(cluster.createManifest).toHaveBeenCalledTimes(2)
      expect(racingKube.get).toHaveBeenCalledTimes(3)
    })

    it('rejects adopting a foreign-owned, terminating, or read-only claim discovered after a 409 Conflict', async () => {
      const baseCluster = createFakePvcCluster()
      const run = makeAgentRun()
      const valid = await ensureRunWorkspace(baseCluster.kube, run)
      const validLive = baseCluster.getRaw('agents', valid.claimName)!

      const runConflictCase = async (mutate: (claim: Record<string, unknown>) => void) => {
        const raced = structuredClone(validLive)
        mutate(raced)
        let reads = 0
        const kube: RunWorkspaceKubeClient = {
          get: vi.fn(async () => {
            reads += 1
            return reads === 1 ? null : structuredClone(raced)
          }),
          createManifest: vi.fn(async () => {
            throw makeConflictError(valid.claimName)
          }),
        }
        await expect(ensureRunWorkspace(kube, run)).rejects.toThrow('failed validation')
        expect(kube.get).toHaveBeenCalledTimes(2)
      }

      await runConflictCase((claim) => {
        const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
        owners[0]!.uid = 'other-uid'
      })
      await runConflictCase((claim) => {
        ;(claim.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T05:15:00Z'
      })
      await runConflictCase((claim) => {
        ;(claim.spec as Record<string, unknown>).accessModes = ['ReadOnlyMany']
      })
    })

    it('rejects when 409 Conflict is followed by a missing claim on re-read', async () => {
      const run = makeAgentRun()
      const conflict = makeConflictError('claim')
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => null),
        createManifest: vi.fn(async () => {
          throw conflict
        }),
      }

      await expect(ensureRunWorkspace(kube, run)).rejects.toMatchObject({ cause: conflict })
      expect(kube.get).toHaveBeenCalledTimes(2)
    })

    it('propagates non-conflict create errors directly without re-reading', async () => {
      const run = makeAgentRun()
      const forbidden = Object.assign(new Error('forbidden'), { code: 403 })
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => null),
        createManifest: vi.fn(async () => {
          throw forbidden
        }),
      }

      await expect(ensureRunWorkspace(kube, run)).rejects.toBe(forbidden)
      expect(kube.get).toHaveBeenCalledTimes(1)
    })
  })

  describe('pinned UID, identity, collision, and foreign ownership rejections', () => {
    it('rejects missing pinned claim without recreating it', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun({
        status: { runtimeRef: { type: 'job', workspaceUid: 'pvc-uid-pinned' } },
      })

      await expect(ensureRunWorkspace(cluster.kube, run)).rejects.toThrow('is missing')
      expect(cluster.createManifest).not.toHaveBeenCalled()
    })

    it('rejects live claim UID mismatch against pinned status.runtimeRef.workspaceUid', async () => {
      const cluster = createFakePvcCluster()
      await ensureRunWorkspace(cluster.kube, makeAgentRun())

      const mismatchedRun = makeAgentRun({
        status: { runtimeRef: { type: 'job', workspaceUid: 'pvc-uid-different' } },
      })

      await expect(ensureRunWorkspace(cluster.kube, mismatchedRun)).rejects.toThrow('failed validation')
      expect(cluster.createManifest).toHaveBeenCalledTimes(1)
    })

    it.each([
      {
        label: 'missing ownerReferences',
        mutate: (claim: Record<string, unknown>) => {
          delete (claim.metadata as Record<string, unknown>).ownerReferences
        },
      },
      {
        label: 'wrong owner UID',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.uid = 'other-run-uid'
        },
      },
      {
        label: 'wrong owner name',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.name = 'other-run'
        },
      },
      {
        label: 'wrong owner kind',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.kind = 'Swarm'
        },
      },
      {
        label: 'non-controller ownerReference',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.controller = false
        },
      },
      {
        label: 'shared second foreign ownerReference',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners.push({ apiVersion: RUN_API, kind: 'AgentRun', name: 'co-owner', uid: 'co-owner-uid' })
        },
      },
      {
        label: 'mismatched run-uid label',
        mutate: (claim: Record<string, unknown>) => {
          const labels = (claim.metadata as Record<string, unknown>).labels as Record<string, string>
          labels['agents.proompteng.ai/run-uid'] = 'foreign-uid'
        },
      },
      {
        label: 'mismatched purpose label',
        mutate: (claim: Record<string, unknown>) => {
          const labels = (claim.metadata as Record<string, unknown>).labels as Record<string, string>
          labels['agents.proompteng.ai/workspace-purpose'] = 'other-purpose'
        },
      },
      {
        label: 'mismatched PVC namespace',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).namespace = 'other-ns'
        },
      },
      {
        label: 'mismatched PVC name',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).name = 'other-claim'
        },
      },
    ])('rejects existing PVC with $label', async ({ mutate }) => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      mutate(cluster.getRaw('agents', created.claimName)!)

      await expect(ensureRunWorkspace(cluster.kube, run)).rejects.toThrow('failed validation')
    })

    it.each([
      { label: 'missing namespace', run: { metadata: { name: 'run-1', uid: 'uid-1' } } },
      { label: 'invalid namespace', run: { metadata: { name: 'run-1', namespace: 'Agents_Bad', uid: 'uid-1' } } },
      { label: 'missing uid', run: { metadata: { name: 'run-1', namespace: 'agents' } } },
      { label: 'whitespace-padded uid', run: { metadata: { name: 'run-1', namespace: 'agents', uid: ' uid-1 ' } } },
      { label: 'invalid run name', run: { metadata: { name: 'Bad_Run', namespace: 'agents', uid: 'uid-1' } } },
      {
        label: 'wrong apiVersion',
        run: { apiVersion: 'v1', kind: 'AgentRun', metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' } },
      },
      {
        label: 'wrong kind',
        run: { apiVersion: RUN_API, kind: 'Pod', metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' } },
      },
      {
        label: 'empty pinned workspaceUid',
        run: makeAgentRun({ status: { runtimeRef: { workspaceUid: '' } } }),
      },
      {
        label: 'non-object status.runtimeRef',
        run: makeAgentRun({ status: { runtimeRef: 'invalid' } }),
      },
    ])('rejects invalid AgentRun input ($label) without calling Kubernetes', async ({ run }) => {
      const cluster = createFakePvcCluster()
      await expect(ensureRunWorkspace(cluster.kube, run)).rejects.toThrow('Invalid AgentRun')
      expect(cluster.get).not.toHaveBeenCalled()
      expect(cluster.createManifest).not.toHaveBeenCalled()
    })
  })

  describe('storage class, access mode, read-only, capacity, and external source rejections', () => {
    it.each([
      {
        label: 'empty string storageClassName (static binding)',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).storageClassName = ''
        },
      },
      {
        label: 'missing default storageClassName',
        mutate: (claim: Record<string, unknown>) => {
          delete (claim.spec as Record<string, unknown>).storageClassName
        },
      },
      {
        label: 'legacy storage-class annotation disagreeing with spec.storageClassName',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).annotations = {
            'volume.beta.kubernetes.io/storage-class': 'other-class',
          }
        },
      },
      {
        label: 'static no-provisioner annotation',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).annotations = {
            'volume.kubernetes.io/storage-provisioner': 'kubernetes.io/no-provisioner',
          }
        },
      },
      {
        label: 'mutable volumeAttributesClassName',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeAttributesClassName = 'custom-vac'
        },
      },
      {
        label: 'status modifyVolumeStatus',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.status as Record<string, unknown>).modifyVolumeStatus = { status: 'InProgress' }
        },
      },
      {
        label: 'ReadWriteOnce accessMode instead of ReadWriteOncePod',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadWriteOnce']
        },
      },
      {
        label: 'ReadWriteMany accessMode',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadWriteMany']
        },
      },
      {
        label: 'ReadOnlyMany accessMode on spec',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadOnlyMany']
        },
      },
      {
        label: 'extra ReadOnlyMany mode alongside ReadWriteOncePod',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadWriteOncePod', 'ReadOnlyMany']
        },
      },
      {
        label: 'ReadOnlyMany resolved in status.accessModes',
        mutate: (claim: Record<string, unknown>) => {
          claim.status = { phase: 'Bound', accessModes: ['ReadOnlyMany'] }
        },
      },
      {
        label: 'spec.readOnly flag',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).readOnly = true
        },
      },
      {
        label: 'Block volumeMode instead of Filesystem',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeMode = 'Block'
        },
      },
      {
        label: 'mutated storage request smaller than 16Gi',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).resources = { requests: { storage: '8Gi' } }
        },
      },
      {
        label: 'mutated storage request larger than 16Gi',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).resources = { requests: { storage: '64Gi' } }
        },
      },
      {
        label: 'bound capacity smaller than 16Gi',
        mutate: (claim: Record<string, unknown>) => {
          claim.status = { phase: 'Bound', accessModes: ['ReadWriteOncePod'], capacity: { storage: '8Gi' } }
        },
      },
      {
        label: 'PVC cloning via spec.dataSource',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).dataSource = {
            kind: 'PersistentVolumeClaim',
            name: 'agy-ultra-shared-session',
          }
        },
      },
      {
        label: 'VolumeSnapshot/external source via spec.dataSourceRef',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).dataSourceRef = {
            apiGroup: 'snapshot.storage.k8s.io',
            kind: 'VolumeSnapshot',
            name: 'some-snapshot',
          }
        },
      },
      {
        label: 'static PV binding via spec.selector',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).selector = { matchLabels: { pool: 'shared' } }
        },
      },
      {
        label: 'pre-bound spec.volumeName while Pending',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeName = 'pvc-pvc-uid-0001'
          claim.status = { phase: 'Pending' }
        },
      },
      {
        label: 'statically bound annotation without bound-by-controller=yes',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).annotations = { 'pv.kubernetes.io/bind-completed': 'yes' }
          ;(claim.spec as Record<string, unknown>).volumeName = 'pvc-pvc-uid-0001'
          claim.status = { phase: 'Bound', accessModes: ['ReadWriteOncePod'] }
        },
      },
    ])('rejects live PVC with $label', async ({ mutate }) => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      mutate(cluster.getRaw('agents', created.claimName)!)

      await expect(ensureRunWorkspace(cluster.kube, run)).rejects.toThrow('failed validation')
    })

    it('signals retryable WorkspaceClaimBindingPendingError during normal controller binding transition while rejecting mismatched claims', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const raw = cluster.getRaw('agents', created.claimName)!
      ;(raw.metadata as Record<string, unknown>).annotations = {
        'pv.kubernetes.io/bind-completed': 'yes',
        'pv.kubernetes.io/bound-by-controller': 'yes',
      }
      ;(raw.spec as Record<string, unknown>).volumeName = `pvc-${created.uid}`
      raw.status = { phase: 'Pending' }

      let caught: unknown
      try {
        validateRunWorkspaceClaim(raw, run, created.uid)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(WorkspaceClaimBindingPendingError)
      expect(isWorkspaceClaimBindingPendingError(caught)).toBe(true)

      // Wrong UID or missing bound-by-controller must NOT be classified as retryable binding transition.
      expect(() => validateRunWorkspaceClaim(raw, run, 'different-pvc-uid')).toThrow('failed validation')
      ;(raw.metadata as Record<string, unknown>).annotations = { 'pv.kubernetes.io/bind-completed': 'yes' }
      expect(() => validateRunWorkspaceClaim(raw, run, created.uid)).toThrow('failed validation')
    })

    it('accepts canonical equivalent 16Gi request (16384Mi) and CSI-rounded capacity (>= 16Gi)', async () => {
      const cluster = createFakePvcCluster({ autoBind: true })
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!
      ;(live.spec as Record<string, unknown>).resources = { requests: { storage: '16384Mi' } }
      ;(live.status as Record<string, unknown>).capacity = { storage: '17Gi' }

      expect(await ensureRunWorkspace(cluster.kube, run)).toEqual(created)
    })

    it('rejects create when cluster has no default StorageClass', async () => {
      const cluster = createFakePvcCluster({ assignDefaultStorageClass: false })
      await expect(ensureRunWorkspace(cluster.kube, makeAgentRun())).rejects.toThrow('failed validation')
    })
  })

  describe('termination and deletion rejections', () => {
    it('rejects deleting AgentRun before touching Kubernetes', async () => {
      const cluster = createFakePvcCluster()
      const deletingRun = makeAgentRun({ metadata: { deletionTimestamp: '2026-12-13T05:00:00Z' } })

      await expect(ensureRunWorkspace(cluster.kube, deletingRun)).rejects.toThrow('being deleted')
      expect(cluster.get).not.toHaveBeenCalled()
      expect(cluster.createManifest).not.toHaveBeenCalled()
    })

    it('rejects terminating PVC with metadata.deletionTimestamp even when runtimeRef.workspaceUid matches', async () => {
      const cluster = createFakePvcCluster({ autoBind: true })
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!
      ;(live.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T05:10:00Z'

      const pinnedRun = makeAgentRun({ status: { runtimeRef: { workspaceUid: created.uid } } })
      await expect(ensureRunWorkspace(cluster.kube, pinnedRun)).rejects.toThrow('failed validation')
    })

    it('rejects PVC in Terminating or Lost phase', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!

      live.status = { phase: 'Terminating' }
      await expect(ensureRunWorkspace(cluster.kube, run)).rejects.toThrow('failed validation')

      live.status = { phase: 'Lost' }
      await expect(ensureRunWorkspace(cluster.kube, run)).rejects.toThrow('failed validation')
    })
  })

  describe('ambiguous Kubernetes API responses', () => {
    it.each([
      { label: 'undefined from get', response: undefined },
      { label: 'Kubernetes Status object', response: { apiVersion: 'v1', kind: 'Status', status: 'Failure' } },
      {
        label: 'PersistentVolumeClaimList',
        response: { apiVersion: 'v1', kind: 'PersistentVolumeClaimList', items: [] },
      },
      { label: 'wrong resource kind (ConfigMap)', response: { apiVersion: 'v1', kind: 'ConfigMap', metadata: {} } },
      {
        label: 'PVC missing metadata.uid',
        response: {
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name: 'claim', namespace: 'agents' },
          spec: {
            accessModes: ['ReadWriteOncePod'],
            storageClassName: 'rook-ceph-block',
            resources: { requests: { storage: '16Gi' } },
          },
        },
      },
      {
        label: 'PVC missing spec',
        response: {
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name: 'claim', namespace: 'agents', uid: 'pvc-uid-1' },
        },
      },
    ])('rejects ambiguous get response ($label)', async ({ response }) => {
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => response as Record<string, unknown> | null),
        createManifest: vi.fn(async () => {
          throw new Error('should not create')
        }),
      }

      await expect(ensureRunWorkspace(kube, makeAgentRun())).rejects.toThrow('failed validation')
      expect(kube.createManifest).not.toHaveBeenCalled()
    })

    it('rejects ambiguous createManifest response missing UID', async () => {
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => null),
        createManifest: vi.fn(async () => ({
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name: 'claim', namespace: 'agents' },
          spec: {
            accessModes: ['ReadWriteOncePod'],
            storageClassName: 'rook-ceph-block',
            resources: { requests: { storage: '16Gi' } },
          },
        })),
      }

      await expect(ensureRunWorkspace(kube, makeAgentRun())).rejects.toThrow('failed validation')
    })
  })

  describe('live-writer workspace and attempt generation fencing', () => {
    it('parses canonical positive integer attempt generations strictly', () => {
      expect(parseAttemptGeneration(1)).toBe(1)
      expect(parseAttemptGeneration(3)).toBe(3)
      expect(parseAttemptGeneration('2')).toBe(2)

      for (const invalid of [0, -1, 1.5, Number.NaN, '0', '01', '-2', '1 ', ' 1', '1abc', '', null, undefined, true]) {
        expect(parseAttemptGeneration(invalid)).toBeNull()
      }
    })

    it('builds and enforces exact workspace UID + attempt generation fences', () => {
      const pinnedRun = makeAgentRun({
        status: { runtimeRef: { type: 'job', workspaceUid: 'pvc-uid-0001' } },
      })
      const gen2 = buildDurableWorkspaceFence(pinnedRun, 'pvc-uid-0001', 2)
      expect(gen2).toEqual({
        agentRunUid: '11111111-2222-4333-8444-555555555555',
        workspaceUid: 'pvc-uid-0001',
        attemptGeneration: 2,
      })

      expect(() => buildDurableWorkspaceFence(pinnedRun, 'pvc-uid-other', 2)).toThrow('does not match pinned')
      expect(() => buildDurableWorkspaceFence(pinnedRun, 'pvc-uid-0001', 0)).toThrow('positive integer')

      expect(() => assertDurableWorkspaceFenceMatch(gen2, { ...gen2 })).not.toThrow()
      expect(() => assertDurableWorkspaceFenceMatch(gen2, { ...gen2, attemptGeneration: 1 })).toThrow('fence mismatch')
      expect(() => assertDurableWorkspaceFenceMatch(gen2, { ...gen2, workspaceUid: 'pvc-uid-other' })).toThrow(
        'fence mismatch',
      )

      expect(isStaleDurableWorkspaceFence(gen2, { ...gen2, attemptGeneration: 1 })).toBe(true)
      expect(isStaleDurableWorkspaceFence(gen2, { ...gen2, workspaceUid: 'pvc-uid-other' })).toBe(true)
      expect(isStaleDurableWorkspaceFence(gen2, { ...gen2, agentRunUid: 'other-run-uid' })).toBe(true)
      expect(isStaleDurableWorkspaceFence(gen2, { ...gen2 })).toBe(false)
      expect(isStaleDurableWorkspaceFence(gen2, { ...gen2, attemptGeneration: 3 })).toBe(false)
    })
  })
})

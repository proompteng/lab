import { describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import {
  AGENT_RUN_API_VERSION,
  AGENT_RUN_KIND,
  buildRunWorkspaceClaimName,
  DEFAULT_DYNAMIC_CSI_PROVISIONER,
  DEFAULT_DYNAMIC_CSI_STORAGE_CLASS,
  DURABLE_RUN_WORKSPACE_ACCESS_MODE,
  DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  DURABLE_RUN_WORKSPACE_LABELS,
  DURABLE_RUN_WORKSPACE_PURPOSE,
  DURABLE_RUN_WORKSPACE_STORAGE_REQUEST,
  DURABLE_RUN_WORKSPACE_VOLUME_MODE,
  ensureRunWorkspace,
  RunWorkspaceError,
  type RunWorkspaceKubeClient,
} from './workspace'

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

const makeAgentRun = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const metadataOverrides = (overrides.metadata as Record<string, unknown> | undefined) ?? {}
  return {
    apiVersion: AGENT_RUN_API_VERSION,
    kind: AGENT_RUN_KIND,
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
  const defaultStorageClass = options.defaultStorageClass ?? DEFAULT_DYNAMIC_CSI_STORAGE_CLASS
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
      'volume.kubernetes.io/storage-provisioner': DEFAULT_DYNAMIC_CSI_PROVISIONER,
      'volume.beta.kubernetes.io/storage-provisioner': DEFAULT_DYNAMIC_CSI_PROVISIONER,
    }
    spec.volumeName = `pvc-${uid}`
    claim.status = {
      phase: 'Bound',
      accessModes: [DURABLE_RUN_WORKSPACE_ACCESS_MODE],
      capacity: { storage: DURABLE_RUN_WORKSPACE_STORAGE_REQUEST },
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

    if (store.has(key)) {
      throw makeConflictError(claimName)
    }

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

    if (autoBind) {
      return bindClaim(claimNamespace, claimName)
    }
    return structuredClone(persisted)
  })

  const kube: RunWorkspaceKubeClient = { get, createManifest }

  return {
    kube,
    get,
    createManifest,
    store,
    createdManifests,
    keyFor,
    bindClaim,
    putRaw: (namespace: string, name: string, claim: Record<string, unknown>) => {
      store.set(keyFor(namespace, name), structuredClone(claim))
    },
    getRaw: (namespace: string, name: string) => store.get(keyFor(namespace, name)),
    deleteRaw: (namespace: string, name: string) => store.delete(keyFor(namespace, name)),
  }
}

const expectWorkspaceError = async (promise: Promise<unknown>, code: RunWorkspaceError['code']) => {
  try {
    await promise
    expect.unreachable(`Expected RunWorkspaceError(${code})`)
  } catch (error) {
    expect(error).toBeInstanceOf(RunWorkspaceError)
    expect((error as RunWorkspaceError).code).toBe(code)
    return error as RunWorkspaceError
  }
}

describe('durable AgentRun workspace claim helper', () => {
  it('exports checkout-only subPath constant and deterministic DNS-safe claim names per UID', () => {
    expect(DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH).toBe('checkout')

    const uidA = '11111111-2222-4333-8444-555555555555'
    const uidB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const first = buildRunWorkspaceClaimName('team.run.01', uidA)
    const repeated = buildRunWorkspaceClaimName('team.run.01', uidA)
    const recreated = buildRunWorkspaceClaimName('team.run.01', uidB)
    const veryLong = buildRunWorkspaceClaimName(`${'a'.repeat(120)}.${'b'.repeat(132)}`, uidA)

    expect(first).toBe(repeated)
    expect(first).not.toBe(recreated)
    for (const candidate of [first, recreated, veryLong]) {
      expect(candidate.length).toBeLessThanOrEqual(63)
      expect(candidate).toMatch(DNS_LABEL_RE)
    }
  })

  it('creates a 16Gi owner-referenced ReadWriteOncePod claim on default dynamic CSI storage', async () => {
    const cluster = createFakePvcCluster({ assignDefaultStorageClass: true })
    const run = makeAgentRun()

    const result = await ensureRunWorkspace(cluster.kube, run)

    expect(result.claimName).toBe(
      buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555'),
    )
    expect(result.claimName).toMatch(DNS_LABEL_RE)
    expect(result.uid).toBe('pvc-uid-0001')

    expect(cluster.get).toHaveBeenCalledTimes(1)
    expect(cluster.get).toHaveBeenCalledWith(RESOURCE_MAP.PersistentVolumeClaim, result.claimName, 'agents')
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)
    expect(cluster.createdManifests).toHaveLength(1)

    const { manifest, namespace } = cluster.createdManifests[0]!
    expect(namespace).toBe('agents')
    expect(manifest).toEqual({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: result.claimName,
        namespace: 'agents',
        labels: {
          [DURABLE_RUN_WORKSPACE_LABELS.agentRun]: 'codex-durable-run',
          [DURABLE_RUN_WORKSPACE_LABELS.runUid]: '11111111-2222-4333-8444-555555555555',
          [DURABLE_RUN_WORKSPACE_LABELS.purpose]: DURABLE_RUN_WORKSPACE_PURPOSE,
        },
        ownerReferences: [
          {
            apiVersion: AGENT_RUN_API_VERSION,
            kind: AGENT_RUN_KIND,
            name: 'codex-durable-run',
            uid: '11111111-2222-4333-8444-555555555555',
            controller: true,
          },
        ],
      },
      spec: {
        accessModes: [DURABLE_RUN_WORKSPACE_ACCESS_MODE],
        volumeMode: DURABLE_RUN_WORKSPACE_VOLUME_MODE,
        resources: {
          requests: {
            storage: DURABLE_RUN_WORKSPACE_STORAGE_REQUEST,
          },
        },
      },
    })
    // No explicit storageClassName on create; relies on cluster default dynamic CSI storage.
    expect('storageClassName' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('dataSource' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('dataSourceRef' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('selector' in (manifest.spec as Record<string, unknown>)).toBe(false)
    expect('volumeName' in (manifest.spec as Record<string, unknown>)).toBe(false)
    // No blockOwnerDeletion so existing controller RBAC (no agentruns/finalizers grant) works cleanly.
    const ownerRef = (manifest.metadata as Record<string, unknown[]>).ownerReferences![0] as Record<string, unknown>
    expect('blockOwnerDeletion' in ownerRef).toBe(false)
  })

  it('supports creates when default storageClassName is not materialized on the response and handles long dotted run names', async () => {
    const cluster = createFakePvcCluster({ assignDefaultStorageClass: false })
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
    expect(labels[DURABLE_RUN_WORKSPACE_LABELS.agentRun]!.length).toBeLessThanOrEqual(63)
    expect(ownerRef.name).toBe(longName)
  })

  it('reuses an existing claim idempotently before and after status.durable.workspaceUid is pinned and bound', async () => {
    const cluster = createFakePvcCluster({ assignDefaultStorageClass: true })
    const run = makeAgentRun()

    const first = await ensureRunWorkspace(cluster.kube, run)
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)

    // Repeat before status.durable.workspaceUid is persisted.
    const second = await ensureRunWorkspace(cluster.kube, run)
    expect(second).toEqual(first)
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)

    // Bind dynamically via CSI provisioner and persist pinned workspaceUid + claimName.
    cluster.bindClaim('agents', first.claimName)
    const pinnedRun = makeAgentRun({
      status: {
        phase: 'Running',
        durable: {
          claimName: first.claimName,
          workspaceUid: first.uid,
        },
      },
    })

    const third = await ensureRunWorkspace(cluster.kube, pinnedRun)
    expect(third).toEqual(first)
    expect(cluster.createManifest).toHaveBeenCalledTimes(1)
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
        labels: {
          'agents.proompteng.ai/workspace-claim': 'agy-ultra-shared-session',
        },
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
      // 2 initial misses + 1 conflict re-read = 3 gets total.
      expect(racingKube.get).toHaveBeenCalledTimes(3)
    })

    it('rejects adopting a foreign-owned or mutated claim discovered after a 409 Conflict', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const claimName = buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555')

      const foreignClaim = {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: claimName,
          namespace: 'agents',
          uid: 'pvc-foreign-0001',
          labels: {
            [DURABLE_RUN_WORKSPACE_LABELS.agentRun]: 'other-run',
            [DURABLE_RUN_WORKSPACE_LABELS.runUid]: 'other-uid',
            [DURABLE_RUN_WORKSPACE_LABELS.purpose]: DURABLE_RUN_WORKSPACE_PURPOSE,
          },
          ownerReferences: [
            {
              apiVersion: AGENT_RUN_API_VERSION,
              kind: AGENT_RUN_KIND,
              name: 'other-run',
              uid: 'other-uid',
              controller: true,
            },
          ],
        },
        spec: {
          accessModes: [DURABLE_RUN_WORKSPACE_ACCESS_MODE],
          volumeMode: DURABLE_RUN_WORKSPACE_VOLUME_MODE,
          storageClassName: DEFAULT_DYNAMIC_CSI_STORAGE_CLASS,
          resources: { requests: { storage: DURABLE_RUN_WORKSPACE_STORAGE_REQUEST } },
        },
      }

      let reads = 0
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => {
          reads += 1
          return reads === 1 ? null : structuredClone(foreignClaim)
        }),
        createManifest: vi.fn(async () => {
          throw makeConflictError(claimName)
        }),
      }

      await expectWorkspaceError(ensureRunWorkspace(kube, run), 'claim_foreign_owner')
      expect(kube.get).toHaveBeenCalledTimes(2)
      expect(cluster.store.size).toBe(0)
    })

    it('rejects adopting a terminating or read-only claim discovered after a 409 Conflict', async () => {
      const run = makeAgentRun()
      const claimName = buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555')
      const baseValid = {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: claimName,
          namespace: 'agents',
          uid: 'pvc-raced-0001',
          labels: {
            [DURABLE_RUN_WORKSPACE_LABELS.agentRun]: 'codex-durable-run',
            [DURABLE_RUN_WORKSPACE_LABELS.runUid]: '11111111-2222-4333-8444-555555555555',
            [DURABLE_RUN_WORKSPACE_LABELS.purpose]: DURABLE_RUN_WORKSPACE_PURPOSE,
          },
          ownerReferences: [
            {
              apiVersion: AGENT_RUN_API_VERSION,
              kind: AGENT_RUN_KIND,
              name: 'codex-durable-run',
              uid: '11111111-2222-4333-8444-555555555555',
              controller: true,
            },
          ],
        },
        spec: {
          accessModes: [DURABLE_RUN_WORKSPACE_ACCESS_MODE],
          volumeMode: DURABLE_RUN_WORKSPACE_VOLUME_MODE,
          storageClassName: DEFAULT_DYNAMIC_CSI_STORAGE_CLASS,
          resources: { requests: { storage: DURABLE_RUN_WORKSPACE_STORAGE_REQUEST } },
        },
      }

      const makeRaceKube = (rereadClaim: Record<string, unknown>): RunWorkspaceKubeClient => {
        let reads = 0
        return {
          get: vi.fn(async () => {
            reads += 1
            return reads === 1 ? null : structuredClone(rereadClaim)
          }),
          createManifest: vi.fn(async () => {
            throw makeConflictError(claimName)
          }),
        }
      }

      const terminatingClaim = structuredClone(baseValid)
      ;(terminatingClaim.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T05:15:00Z'
      await expectWorkspaceError(ensureRunWorkspace(makeRaceKube(terminatingClaim), run), 'claim_deleting')

      const readOnlyClaim = structuredClone(baseValid)
      readOnlyClaim.spec.accessModes = ['ReadOnlyMany']
      await expectWorkspaceError(ensureRunWorkspace(makeRaceKube(readOnlyClaim), run), 'claim_invalid_spec')
    })

    it('rejects when 409 Conflict is followed by a missing claim on re-read', async () => {
      const run = makeAgentRun()
      const claimName = buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555')
      const conflict = makeConflictError(claimName)

      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => null),
        createManifest: vi.fn(async () => {
          throw conflict
        }),
      }

      const error = await expectWorkspaceError(ensureRunWorkspace(kube, run), 'ambiguous_response')
      expect(error.cause).toBe(conflict)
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
        status: {
          durable: {
            workspaceUid: 'pvc-uid-pinned',
          },
        },
      })

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), 'missing_pinned_claim')
      expect(cluster.createManifest).not.toHaveBeenCalled()
    })

    it('rejects live claim UID mismatch against pinned status.durable.workspaceUid', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      await ensureRunWorkspace(cluster.kube, run)

      const mismatchedRun = makeAgentRun({
        status: {
          durable: {
            workspaceUid: 'pvc-uid-different',
          },
        },
      })

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, mismatchedRun), 'claim_uid_mismatch')
      expect(cluster.createManifest).toHaveBeenCalledTimes(1)
    })

    it('rejects pinned status.durable.claimName that disagrees with the deterministic claim name', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun({
        status: {
          durable: {
            claimName: 'foreign-claim',
            workspaceUid: 'pvc-uid-0001',
          },
        },
      })

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), 'claim_identity_mismatch')
      expect(cluster.get).not.toHaveBeenCalled()
      expect(cluster.createManifest).not.toHaveBeenCalled()
    })

    it.each([
      {
        label: 'missing ownerReferences',
        mutate: (claim: Record<string, unknown>) => {
          delete (claim.metadata as Record<string, unknown>).ownerReferences
        },
        code: 'claim_foreign_owner' as const,
      },
      {
        label: 'wrong owner UID',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.uid = 'other-run-uid'
        },
        code: 'claim_foreign_owner' as const,
      },
      {
        label: 'wrong owner name',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.name = 'other-run'
        },
        code: 'claim_foreign_owner' as const,
      },
      {
        label: 'wrong owner kind',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.kind = 'Swarm'
        },
        code: 'claim_foreign_owner' as const,
      },
      {
        label: 'non-controller ownerReference',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners[0]!.controller = false
        },
        code: 'claim_foreign_owner' as const,
      },
      {
        label: 'shared second foreign ownerReference',
        mutate: (claim: Record<string, unknown>) => {
          const owners = (claim.metadata as Record<string, unknown>).ownerReferences as Array<Record<string, unknown>>
          owners.push({
            apiVersion: AGENT_RUN_API_VERSION,
            kind: AGENT_RUN_KIND,
            name: 'co-owner',
            uid: 'co-owner-uid',
          })
        },
        code: 'claim_foreign_owner' as const,
      },
      {
        label: 'mismatched run-uid label',
        mutate: (claim: Record<string, unknown>) => {
          const labels = (claim.metadata as Record<string, unknown>).labels as Record<string, string>
          labels[DURABLE_RUN_WORKSPACE_LABELS.runUid] = 'foreign-uid'
        },
        code: 'claim_identity_mismatch' as const,
      },
      {
        label: 'mismatched purpose label',
        mutate: (claim: Record<string, unknown>) => {
          const labels = (claim.metadata as Record<string, unknown>).labels as Record<string, string>
          labels[DURABLE_RUN_WORKSPACE_LABELS.purpose] = 'other-purpose'
        },
        code: 'claim_identity_mismatch' as const,
      },
      {
        label: 'mismatched PVC namespace',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).namespace = 'other-ns'
        },
        code: 'claim_identity_mismatch' as const,
      },
      {
        label: 'mismatched PVC name',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).name = 'other-claim'
        },
        code: 'claim_identity_mismatch' as const,
      },
    ])('rejects existing PVC with $label', async ({ mutate, code }) => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!
      mutate(live)

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), code)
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
        run: {
          apiVersion: AGENT_RUN_API_VERSION,
          kind: 'Pod',
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
        },
      },
      {
        label: 'empty pinned workspaceUid',
        run: makeAgentRun({ status: { durable: { workspaceUid: '' } } }),
      },
      {
        label: 'non-object status.durable',
        run: makeAgentRun({ status: { durable: 'invalid' } }),
      },
    ])('rejects invalid AgentRun input ($label) without calling Kubernetes', async ({ run }) => {
      const cluster = createFakePvcCluster()
      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), 'invalid_run')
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
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'non-default storageClassName (local-path)',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).storageClassName = 'local-path'
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'non-default storageClassName (rook-cephfs)',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).storageClassName = 'rook-cephfs'
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'legacy storage-class annotation override',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).annotations = {
            'volume.beta.kubernetes.io/storage-class': 'local-path',
          }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'disallowed storage provisioner annotation',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).annotations = {
            'volume.kubernetes.io/storage-provisioner': 'rancher.io/local-path',
          }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'mutable volumeAttributesClassName',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeAttributesClassName = 'custom-vac'
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'status modifyVolumeStatus',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.status as Record<string, unknown>).modifyVolumeStatus = {
            status: 'InProgress',
            targetVolumeAttributesClassName: 'custom-vac',
          }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'ReadWriteOnce accessMode instead of ReadWriteOncePod',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadWriteOnce']
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'ReadWriteMany accessMode',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadWriteMany']
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'ReadOnlyMany accessMode on spec',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadOnlyMany']
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'extra ReadOnlyMany mode alongside ReadWriteOncePod',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).accessModes = ['ReadWriteOncePod', 'ReadOnlyMany']
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'ReadOnlyMany resolved in status.accessModes',
        mutate: (claim: Record<string, unknown>) => {
          claim.status = { phase: 'Bound', accessModes: ['ReadOnlyMany'] }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'spec.readOnly flag',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).readOnly = true
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'Block volumeMode instead of Filesystem',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeMode = 'Block'
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'mutated storage request smaller than 16Gi',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).resources = { requests: { storage: '8Gi' } }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'mutated storage request larger than 16Gi',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).resources = { requests: { storage: '64Gi' } }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'bound capacity smaller than 16Gi',
        mutate: (claim: Record<string, unknown>) => {
          claim.status = { phase: 'Bound', accessModes: ['ReadWriteOncePod'], capacity: { storage: '8Gi' } }
        },
        code: 'claim_invalid_spec' as const,
      },
      {
        label: 'PVC cloning via spec.dataSource',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).dataSource = {
            kind: 'PersistentVolumeClaim',
            name: 'agy-ultra-shared-session',
          }
        },
        code: 'claim_external_source' as const,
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
        code: 'claim_external_source' as const,
      },
      {
        label: 'static PV binding via spec.selector',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).selector = { matchLabels: { pool: 'shared' } }
        },
        code: 'claim_external_source' as const,
      },
      {
        label: 'pre-bound spec.volumeName while Pending',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeName = 'pvc-uid-0001'
          claim.status = { phase: 'Pending' }
        },
        code: 'claim_external_source' as const,
      },
      {
        label: 'Bound to foreign PV name',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.spec as Record<string, unknown>).volumeName = 'pvc-someone-else'
          claim.status = { phase: 'Bound', accessModes: ['ReadWriteOncePod'] }
        },
        code: 'claim_external_source' as const,
      },
      {
        label: 'statically bound annotation without bound-by-controller=yes',
        mutate: (claim: Record<string, unknown>) => {
          ;(claim.metadata as Record<string, unknown>).annotations = {
            'pv.kubernetes.io/bind-completed': 'yes',
          }
          ;(claim.spec as Record<string, unknown>).volumeName = 'pvc-pvc-uid-0001'
          claim.status = { phase: 'Bound', accessModes: ['ReadWriteOncePod'] }
        },
        code: 'claim_external_source' as const,
      },
    ])('rejects live PVC with $label', async ({ mutate, code }) => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!
      mutate(live)

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), code)
    })

    it('accepts canonical equivalent 16Gi request (16384Mi) and CSI-rounded capacity (>= 16Gi)', async () => {
      const cluster = createFakePvcCluster({ autoBind: true })
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!
      ;(live.spec as Record<string, unknown>).resources = { requests: { storage: '16384Mi' } }
      ;(live.status as Record<string, unknown>).capacity = { storage: '17Gi' }

      const repeated = await ensureRunWorkspace(cluster.kube, run)
      expect(repeated).toEqual(created)
    })

    it('rejects when mutating admission returns a disallowed storage class on createManifest', async () => {
      const cluster = createFakePvcCluster({
        assignDefaultStorageClass: true,
        defaultStorageClass: 'local-path',
      })
      const run = makeAgentRun()

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), 'claim_invalid_spec')
    })
  })

  describe('termination and deletion rejections', () => {
    it('rejects deleting AgentRun before touching Kubernetes', async () => {
      const cluster = createFakePvcCluster()
      const deletingRun = makeAgentRun({
        metadata: {
          deletionTimestamp: '2026-12-13T05:00:00Z',
        },
      })

      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, deletingRun), 'run_deleting')
      expect(cluster.get).not.toHaveBeenCalled()
      expect(cluster.createManifest).not.toHaveBeenCalled()
    })

    it('rejects terminating PVC with metadata.deletionTimestamp even when workspaceUid matches', async () => {
      const cluster = createFakePvcCluster({ autoBind: true })
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!
      ;(live.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T05:10:00Z'

      const pinnedRun = makeAgentRun({
        status: { durable: { workspaceUid: created.uid } },
      })
      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, pinnedRun), 'claim_deleting')
    })

    it('rejects PVC in Terminating or Lost phase', async () => {
      const cluster = createFakePvcCluster()
      const run = makeAgentRun()
      const created = await ensureRunWorkspace(cluster.kube, run)
      const live = cluster.getRaw('agents', created.claimName)!

      live.status = { phase: 'Terminating' }
      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), 'claim_deleting')

      live.status = { phase: 'Lost' }
      await expectWorkspaceError(ensureRunWorkspace(cluster.kube, run), 'claim_invalid_spec')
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
          metadata: {
            name: buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555'),
            namespace: 'agents',
          },
          spec: { accessModes: ['ReadWriteOncePod'], resources: { requests: { storage: '16Gi' } } },
        },
      },
      {
        label: 'PVC missing spec',
        response: {
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: {
            name: buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555'),
            namespace: 'agents',
            uid: 'pvc-uid-1',
          },
        },
      },
    ])('rejects ambiguous get response ($label)', async ({ response }) => {
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => response as Record<string, unknown> | null),
        createManifest: vi.fn(async () => {
          throw new Error('should not create')
        }),
      }

      await expectWorkspaceError(ensureRunWorkspace(kube, makeAgentRun()), 'ambiguous_response')
      expect(kube.createManifest).not.toHaveBeenCalled()
    })

    it('rejects ambiguous createManifest response missing UID', async () => {
      const run = makeAgentRun()
      const claimName = buildRunWorkspaceClaimName('codex-durable-run', '11111111-2222-4333-8444-555555555555')
      const kube: RunWorkspaceKubeClient = {
        get: vi.fn(async () => null),
        createManifest: vi.fn(async () => ({
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name: claimName, namespace: 'agents' },
          spec: { accessModes: ['ReadWriteOncePod'], resources: { requests: { storage: '16Gi' } } },
        })),
      }

      await expectWorkspaceError(ensureRunWorkspace(kube, run), 'ambiguous_response')
    })
  })
})

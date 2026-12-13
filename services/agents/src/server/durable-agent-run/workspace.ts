import { createHash } from 'node:crypto'

import { normalizeKubernetesLabelValue } from '../../kubernetes-labels'
import { isKubeConflict, RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { asRecord } from '../primitives'

export const AGENT_RUN_API_VERSION = 'agents.proompteng.ai/v1alpha1'
export const AGENT_RUN_KIND = 'AgentRun'
export const DURABLE_RUN_WORKSPACE_STORAGE_REQUEST = '16Gi'
export const DURABLE_RUN_WORKSPACE_ACCESS_MODE = 'ReadWriteOncePod'
export const DURABLE_RUN_WORKSPACE_VOLUME_MODE = 'Filesystem'
export const DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH = 'checkout'

// Verified cluster default dynamic CSI StorageClass in argocd/applications/rook-ceph/storageclasses.yaml.
// New claims omit spec.storageClassName so Kubernetes DefaultStorageClass admission assigns it dynamically.
export const DEFAULT_DYNAMIC_CSI_STORAGE_CLASS = 'rook-ceph-block'
export const DEFAULT_DYNAMIC_CSI_PROVISIONER = 'rook-ceph.rbd.csi.ceph.com'

export const DURABLE_RUN_WORKSPACE_LABELS = {
  agentRun: 'agents.proompteng.ai/agent-run',
  runUid: 'agents.proompteng.ai/run-uid',
  purpose: 'agents.proompteng.ai/workspace-purpose',
} as const

export const DURABLE_RUN_WORKSPACE_PURPOSE = 'durable-checkout'

const CLAIM_NAME_PREFIX = 'agentrun-ws'
const CLAIM_NAME_MAX_LENGTH = 63
const CLAIM_UID_DIGEST_LENGTH = 20
const CLAIM_UID_HASH_DOMAIN = 'durable-agent-run-workspace:v1:'
const EXPECTED_STORAGE_BYTES = 16n * 1024n ** 3n

const DNS_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const KUBE_UID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/
const STORAGE_QUANTITY_RE = /^(\d+)(?:\.(\d+))?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/

const STORAGE_UNIT_MULTIPLIERS: Record<string, bigint> = {
  '': 1n,
  k: 1_000n,
  M: 1_000_000n,
  G: 1_000_000_000n,
  T: 1_000_000_000_000n,
  P: 1_000_000_000_000_000n,
  E: 1_000_000_000_000_000_000n,
  Ki: 1024n,
  Mi: 1024n ** 2n,
  Gi: 1024n ** 3n,
  Ti: 1024n ** 4n,
  Pi: 1024n ** 5n,
  Ei: 1024n ** 6n,
}

const VALID_PVC_PHASES = new Set(['Pending', 'Bound'])

export type RunWorkspaceKubeClient = Pick<KubernetesClient, 'get' | 'createManifest'>

export type RunWorkspaceClaim = {
  claimName: string
  uid: string
}

export type RunWorkspaceErrorCode =
  | 'invalid_run'
  | 'run_deleting'
  | 'missing_pinned_claim'
  | 'claim_uid_mismatch'
  | 'claim_identity_mismatch'
  | 'claim_foreign_owner'
  | 'claim_deleting'
  | 'claim_invalid_spec'
  | 'claim_external_source'
  | 'ambiguous_response'

export class RunWorkspaceError extends Error {
  readonly code: RunWorkspaceErrorCode

  constructor(code: RunWorkspaceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RunWorkspaceError'
    this.code = code
  }
}

type ValidatedRunIdentity = {
  name: string
  namespace: string
  uid: string
  claimName: string
  pinnedWorkspaceUid: string | null
  runLabelValue: string
}

const isValidDnsSubdomain = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 253 && DNS_SUBDOMAIN_RE.test(value)

const isValidDnsLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 63 && DNS_LABEL_RE.test(value)

const isValidKubeUid = (value: unknown): value is string => typeof value === 'string' && KUBE_UID_RE.test(value)

const compareStorageQuantity = (value: unknown, targetBytes: bigint): 'lt' | 'eq' | 'gt' | null => {
  if (typeof value !== 'string') return null
  const match = STORAGE_QUANTITY_RE.exec(value)
  if (!match) return null
  const whole = match[1]!
  const fraction = match[2] ?? ''
  const unit = match[3] ?? ''
  const multiplier = STORAGE_UNIT_MULTIPLIERS[unit]
  if (multiplier === undefined) return null

  const scale = 10n ** BigInt(fraction.length)
  const actual = BigInt(`${whole}${fraction}`) * multiplier
  const expected = targetBytes * scale
  if (actual < expected) return 'lt'
  if (actual > expected) return 'gt'
  return 'eq'
}

export const buildRunWorkspaceClaimName = (runName: string, runUid: string): string => {
  if (!isValidDnsSubdomain(runName)) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun metadata.name must be a valid Kubernetes DNS subdomain')
  }
  if (!isValidKubeUid(runUid)) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun metadata.uid must be a valid Kubernetes UID')
  }

  const digest = createHash('sha256')
    .update(`${CLAIM_UID_HASH_DOMAIN}${runUid}`)
    .digest('hex')
    .slice(0, CLAIM_UID_DIGEST_LENGTH)

  const maxStemLength = CLAIM_NAME_MAX_LENGTH - CLAIM_NAME_PREFIX.length - 1 - 1 - CLAIM_UID_DIGEST_LENGTH
  const stem = runName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxStemLength)
    .replace(/-+$/g, '')

  return stem ? `${CLAIM_NAME_PREFIX}-${stem}-${digest}` : `${CLAIM_NAME_PREFIX}-${digest}`
}

const parseRunIdentity = (run: Record<string, unknown>): ValidatedRunIdentity => {
  const record = asRecord(run)
  if (!record) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun input must be an object')
  }

  if (record.apiVersion !== undefined && record.apiVersion !== AGENT_RUN_API_VERSION) {
    throw new RunWorkspaceError('invalid_run', `AgentRun apiVersion must be ${AGENT_RUN_API_VERSION}`)
  }
  if (record.kind !== undefined && record.kind !== AGENT_RUN_KIND) {
    throw new RunWorkspaceError('invalid_run', `AgentRun kind must be ${AGENT_RUN_KIND}`)
  }

  const metadata = asRecord(record.metadata)
  if (!metadata) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun metadata is required')
  }

  if (!isValidDnsSubdomain(metadata.name)) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun metadata.name is required and must be DNS-safe')
  }
  if (!isValidDnsLabel(metadata.namespace)) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun metadata.namespace is required and must be a valid namespace')
  }
  if (!isValidKubeUid(metadata.uid)) {
    throw new RunWorkspaceError('invalid_run', 'AgentRun metadata.uid is required')
  }
  if (metadata.deletionTimestamp !== undefined && metadata.deletionTimestamp !== null) {
    throw new RunWorkspaceError('run_deleting', `AgentRun ${metadata.namespace}/${metadata.name} is being deleted`)
  }

  const claimName = buildRunWorkspaceClaimName(metadata.name, metadata.uid)

  let pinnedWorkspaceUid: string | null = null
  if (record.status !== undefined && record.status !== null) {
    const status = asRecord(record.status)
    if (!status) {
      throw new RunWorkspaceError('invalid_run', 'AgentRun status must be an object when present')
    }
    if (status.durable !== undefined && status.durable !== null) {
      const durable = asRecord(status.durable)
      if (!durable) {
        throw new RunWorkspaceError('invalid_run', 'AgentRun status.durable must be an object when present')
      }
      if (durable.workspaceUid !== undefined && durable.workspaceUid !== null) {
        if (!isValidKubeUid(durable.workspaceUid)) {
          throw new RunWorkspaceError('invalid_run', 'AgentRun status.durable.workspaceUid must be a valid UID')
        }
        pinnedWorkspaceUid = durable.workspaceUid
      }
      if (durable.claimName !== undefined && durable.claimName !== null) {
        if (durable.claimName !== claimName) {
          throw new RunWorkspaceError(
            'claim_identity_mismatch',
            `AgentRun status.durable.claimName does not match deterministic claim ${claimName}`,
          )
        }
      }
    }
  }

  return {
    name: metadata.name,
    namespace: metadata.namespace,
    uid: metadata.uid,
    claimName,
    pinnedWorkspaceUid,
    runLabelValue: normalizeKubernetesLabelValue(metadata.name),
  }
}

const buildWorkspaceClaimManifest = (run: ValidatedRunIdentity): Record<string, unknown> => ({
  apiVersion: 'v1',
  kind: 'PersistentVolumeClaim',
  metadata: {
    name: run.claimName,
    namespace: run.namespace,
    labels: {
      [DURABLE_RUN_WORKSPACE_LABELS.agentRun]: run.runLabelValue,
      [DURABLE_RUN_WORKSPACE_LABELS.runUid]: run.uid,
      [DURABLE_RUN_WORKSPACE_LABELS.purpose]: DURABLE_RUN_WORKSPACE_PURPOSE,
    },
    // Omit blockOwnerDeletion so creation works under existing controller RBAC (no agentruns/finalizers grant).
    ownerReferences: [
      {
        apiVersion: AGENT_RUN_API_VERSION,
        kind: AGENT_RUN_KIND,
        name: run.name,
        uid: run.uid,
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

const validateClaimOwner = (metadata: Record<string, unknown>, run: ValidatedRunIdentity) => {
  const owners = metadata.ownerReferences
  if (!Array.isArray(owners) || owners.length !== 1) {
    throw new RunWorkspaceError(
      'claim_foreign_owner',
      `Workspace PVC ${run.namespace}/${run.claimName} must be exclusively owned by AgentRun ${run.name}`,
    )
  }

  const owner = asRecord(owners[0])
  if (
    !owner ||
    owner.apiVersion !== AGENT_RUN_API_VERSION ||
    owner.kind !== AGENT_RUN_KIND ||
    owner.name !== run.name ||
    owner.uid !== run.uid ||
    owner.controller !== true
  ) {
    throw new RunWorkspaceError(
      'claim_foreign_owner',
      `Workspace PVC ${run.namespace}/${run.claimName} does not match AgentRun ${run.name} (${run.uid}) ownership`,
    )
  }

  const labels = asRecord(metadata.labels)
  if (
    !labels ||
    labels[DURABLE_RUN_WORKSPACE_LABELS.agentRun] !== run.runLabelValue ||
    labels[DURABLE_RUN_WORKSPACE_LABELS.runUid] !== run.uid ||
    labels[DURABLE_RUN_WORKSPACE_LABELS.purpose] !== DURABLE_RUN_WORKSPACE_PURPOSE
  ) {
    throw new RunWorkspaceError(
      'claim_identity_mismatch',
      `Workspace PVC ${run.namespace}/${run.claimName} labels do not match AgentRun ${run.name} (${run.uid})`,
    )
  }
}

const validateClaimAnnotations = (metadata: Record<string, unknown>, run: ValidatedRunIdentity) => {
  if (metadata.annotations === undefined || metadata.annotations === null) return
  const annotations = asRecord(metadata.annotations)
  if (!annotations) {
    throw new RunWorkspaceError(
      'ambiguous_response',
      `Workspace PVC ${run.namespace}/${run.claimName} returned invalid metadata.annotations`,
    )
  }

  const legacyClass = annotations['volume.beta.kubernetes.io/storage-class']
  if (legacyClass !== undefined && legacyClass !== null && legacyClass !== DEFAULT_DYNAMIC_CSI_STORAGE_CLASS) {
    throw new RunWorkspaceError(
      'claim_invalid_spec',
      `Workspace PVC ${run.namespace}/${run.claimName} has disallowed storage-class annotation`,
    )
  }

  for (const key of ['volume.kubernetes.io/storage-provisioner', 'volume.beta.kubernetes.io/storage-provisioner']) {
    const provisioner = annotations[key]
    if (provisioner !== undefined && provisioner !== null && provisioner !== DEFAULT_DYNAMIC_CSI_PROVISIONER) {
      throw new RunWorkspaceError(
        'claim_invalid_spec',
        `Workspace PVC ${run.namespace}/${run.claimName} uses disallowed storage provisioner`,
      )
    }
  }

  const boundByController = annotations['pv.kubernetes.io/bound-by-controller']
  if (boundByController !== undefined && boundByController !== null && boundByController !== 'yes') {
    throw new RunWorkspaceError(
      'claim_external_source',
      `Workspace PVC ${run.namespace}/${run.claimName} was not dynamically bound by the volume controller`,
    )
  }

  if (annotations['pv.kubernetes.io/bind-completed'] === 'yes' && boundByController !== 'yes') {
    throw new RunWorkspaceError(
      'claim_external_source',
      `Workspace PVC ${run.namespace}/${run.claimName} was statically pre-bound instead of dynamically provisioned`,
    )
  }
}

const validateClaimSpecAndStatus = (
  spec: Record<string, unknown>,
  status: Record<string, unknown> | null,
  claimUid: string,
  run: ValidatedRunIdentity,
) => {
  if (spec.dataSource !== undefined && spec.dataSource !== null) {
    throw new RunWorkspaceError(
      'claim_external_source',
      `Workspace PVC ${run.namespace}/${run.claimName} must not set spec.dataSource`,
    )
  }
  if (spec.dataSourceRef !== undefined && spec.dataSourceRef !== null) {
    throw new RunWorkspaceError(
      'claim_external_source',
      `Workspace PVC ${run.namespace}/${run.claimName} must not set spec.dataSourceRef`,
    )
  }
  if (spec.selector !== undefined && spec.selector !== null) {
    throw new RunWorkspaceError(
      'claim_external_source',
      `Workspace PVC ${run.namespace}/${run.claimName} must not set spec.selector`,
    )
  }

  if (spec.storageClassName !== undefined && spec.storageClassName !== null) {
    if (typeof spec.storageClassName !== 'string') {
      throw new RunWorkspaceError(
        'ambiguous_response',
        `Workspace PVC ${run.namespace}/${run.claimName} returned non-string spec.storageClassName`,
      )
    }
    if (spec.storageClassName !== DEFAULT_DYNAMIC_CSI_STORAGE_CLASS) {
      throw new RunWorkspaceError(
        'claim_invalid_spec',
        `Workspace PVC ${run.namespace}/${run.claimName} must use default dynamic CSI storage class`,
      )
    }
  }

  if (spec.volumeAttributesClassName !== undefined && spec.volumeAttributesClassName !== null) {
    throw new RunWorkspaceError(
      'claim_invalid_spec',
      `Workspace PVC ${run.namespace}/${run.claimName} must not set spec.volumeAttributesClassName`,
    )
  }

  if (spec.readOnly === true) {
    throw new RunWorkspaceError(
      'claim_invalid_spec',
      `Workspace PVC ${run.namespace}/${run.claimName} must not be read-only`,
    )
  }

  const accessModes = spec.accessModes
  if (!Array.isArray(accessModes) || accessModes.length !== 1 || accessModes[0] !== DURABLE_RUN_WORKSPACE_ACCESS_MODE) {
    throw new RunWorkspaceError(
      'claim_invalid_spec',
      `Workspace PVC ${run.namespace}/${run.claimName} must use accessModes [${DURABLE_RUN_WORKSPACE_ACCESS_MODE}] only`,
    )
  }

  if (
    spec.volumeMode !== undefined &&
    spec.volumeMode !== null &&
    spec.volumeMode !== DURABLE_RUN_WORKSPACE_VOLUME_MODE
  ) {
    throw new RunWorkspaceError(
      'claim_invalid_spec',
      `Workspace PVC ${run.namespace}/${run.claimName} must use volumeMode ${DURABLE_RUN_WORKSPACE_VOLUME_MODE}`,
    )
  }

  const resources = asRecord(spec.resources)
  const requests = asRecord(resources?.requests)
  if (!resources || !requests || compareStorageQuantity(requests.storage, EXPECTED_STORAGE_BYTES) !== 'eq') {
    throw new RunWorkspaceError(
      'claim_invalid_spec',
      `Workspace PVC ${run.namespace}/${run.claimName} must request ${DURABLE_RUN_WORKSPACE_STORAGE_REQUEST} storage`,
    )
  }

  let phase: string | null = null
  if (status) {
    if (status.phase !== undefined && status.phase !== null) {
      if (typeof status.phase !== 'string') {
        throw new RunWorkspaceError(
          'ambiguous_response',
          `Workspace PVC ${run.namespace}/${run.claimName} returned non-string status.phase`,
        )
      }
      if (!VALID_PVC_PHASES.has(status.phase)) {
        const code: RunWorkspaceErrorCode = status.phase === 'Terminating' ? 'claim_deleting' : 'claim_invalid_spec'
        throw new RunWorkspaceError(
          code,
          `Workspace PVC ${run.namespace}/${run.claimName} has invalid phase ${status.phase}`,
        )
      }
      phase = status.phase
    }

    if (status.accessModes !== undefined && status.accessModes !== null) {
      if (!Array.isArray(status.accessModes)) {
        throw new RunWorkspaceError(
          'ambiguous_response',
          `Workspace PVC ${run.namespace}/${run.claimName} returned invalid status.accessModes`,
        )
      }
      if (
        status.accessModes.length > 0 &&
        (status.accessModes.length !== 1 || status.accessModes[0] !== DURABLE_RUN_WORKSPACE_ACCESS_MODE)
      ) {
        throw new RunWorkspaceError(
          'claim_invalid_spec',
          `Workspace PVC ${run.namespace}/${run.claimName} resolved disallowed accessModes`,
        )
      }
    }

    if (status.capacity !== undefined && status.capacity !== null) {
      const capacity = asRecord(status.capacity)
      if (!capacity) {
        throw new RunWorkspaceError(
          'ambiguous_response',
          `Workspace PVC ${run.namespace}/${run.claimName} returned invalid status.capacity`,
        )
      }
      if (capacity.storage !== undefined && capacity.storage !== null) {
        const cmp = compareStorageQuantity(capacity.storage, EXPECTED_STORAGE_BYTES)
        if (cmp === null || cmp === 'lt') {
          throw new RunWorkspaceError(
            'claim_invalid_spec',
            `Workspace PVC ${run.namespace}/${run.claimName} capacity is below ${DURABLE_RUN_WORKSPACE_STORAGE_REQUEST}`,
          )
        }
      }
    }

    if (
      (status.currentVolumeAttributesClassName !== undefined && status.currentVolumeAttributesClassName !== null) ||
      (status.modifyVolumeStatus !== undefined && status.modifyVolumeStatus !== null)
    ) {
      throw new RunWorkspaceError(
        'claim_invalid_spec',
        `Workspace PVC ${run.namespace}/${run.claimName} has unauthorized volume attribute class modification`,
      )
    }
  }

  if (spec.volumeName !== undefined && spec.volumeName !== null) {
    if (typeof spec.volumeName !== 'string' || spec.volumeName.length === 0) {
      throw new RunWorkspaceError(
        'ambiguous_response',
        `Workspace PVC ${run.namespace}/${run.claimName} returned invalid spec.volumeName`,
      )
    }
    if (phase !== 'Bound' || spec.volumeName !== `pvc-${claimUid}`) {
      throw new RunWorkspaceError(
        'claim_external_source',
        `Workspace PVC ${run.namespace}/${run.claimName} references an external or non-dynamically-bound PersistentVolume`,
      )
    }
  }
}

const validateWorkspaceClaim = (candidate: unknown, run: ValidatedRunIdentity): RunWorkspaceClaim => {
  const claim = asRecord(candidate)
  if (!claim || claim.apiVersion !== 'v1' || claim.kind !== 'PersistentVolumeClaim') {
    throw new RunWorkspaceError(
      'ambiguous_response',
      `Workspace PVC ${run.namespace}/${run.claimName} returned an unexpected Kubernetes object`,
    )
  }

  const metadata = asRecord(claim.metadata)
  const spec = asRecord(claim.spec)
  if (!metadata || !spec) {
    throw new RunWorkspaceError(
      'ambiguous_response',
      `Workspace PVC ${run.namespace}/${run.claimName} is missing metadata or spec`,
    )
  }

  if (metadata.name !== run.claimName || metadata.namespace !== run.namespace) {
    throw new RunWorkspaceError(
      'claim_identity_mismatch',
      `Workspace PVC identity mismatch for ${run.namespace}/${run.claimName}`,
    )
  }

  const claimUid = metadata.uid
  if (!isValidKubeUid(claimUid)) {
    throw new RunWorkspaceError(
      'ambiguous_response',
      `Workspace PVC ${run.namespace}/${run.claimName} is missing a valid metadata.uid`,
    )
  }

  if (run.pinnedWorkspaceUid && claimUid !== run.pinnedWorkspaceUid) {
    throw new RunWorkspaceError(
      'claim_uid_mismatch',
      `Workspace PVC ${run.namespace}/${run.claimName} UID does not match pinned status.durable.workspaceUid`,
    )
  }

  if (metadata.deletionTimestamp !== undefined && metadata.deletionTimestamp !== null) {
    throw new RunWorkspaceError(
      'claim_deleting',
      `Workspace PVC ${run.namespace}/${run.claimName} is terminating and cannot be used`,
    )
  }

  let status: Record<string, unknown> | null = null
  if (claim.status !== undefined && claim.status !== null) {
    status = asRecord(claim.status)
    if (!status) {
      throw new RunWorkspaceError(
        'ambiguous_response',
        `Workspace PVC ${run.namespace}/${run.claimName} returned invalid status`,
      )
    }
  }

  validateClaimOwner(metadata, run)
  validateClaimAnnotations(metadata, run)
  validateClaimSpecAndStatus(spec, status, claimUid, run)

  return {
    claimName: run.claimName,
    uid: claimUid,
  }
}

/**
 * Ensures an isolated, garbage-collected ReadWriteOncePod checkout PVC exists for a durable AgentRun.
 * Worker pods mount only subPath "checkout" from the returned claimName (never credentials).
 */
export const ensureRunWorkspace = async (
  kube: RunWorkspaceKubeClient,
  run: Record<string, unknown>,
): Promise<RunWorkspaceClaim> => {
  const identity = parseRunIdentity(run)

  const existing = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, identity.claimName, identity.namespace)
  if (existing !== null) {
    return validateWorkspaceClaim(existing, identity)
  }

  if (identity.pinnedWorkspaceUid) {
    throw new RunWorkspaceError(
      'missing_pinned_claim',
      `Pinned workspace PVC ${identity.namespace}/${identity.claimName} (${identity.pinnedWorkspaceUid}) is missing`,
    )
  }

  const manifest = buildWorkspaceClaimManifest(identity)
  let liveClaim: unknown
  try {
    liveClaim = await kube.createManifest(JSON.stringify(manifest), identity.namespace)
  } catch (error) {
    if (!isKubeConflict(error)) throw error
    const reread = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, identity.claimName, identity.namespace)
    if (reread === null) {
      throw new RunWorkspaceError(
        'ambiguous_response',
        `Workspace PVC ${identity.namespace}/${identity.claimName} conflicted on create but was absent on re-read`,
        { cause: error },
      )
    }
    liveClaim = reread
  }

  return validateWorkspaceClaim(liveClaim, identity)
}

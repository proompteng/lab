import { createHash } from 'node:crypto'
import { quantityToScalar } from '@kubernetes/client-node/dist/util.js'

import { normalizeKubernetesLabelValue } from '../../kubernetes-labels'
import { steeringNamespaceSchema, steeringRunNameSchema } from '../../steering/schema'
import { isKubeConflict, RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { asRecord, readNested } from '../primitives'

const RUN_API = 'agents.proompteng.ai/v1alpha1'
const ACCESS_MODE = 'ReadWriteOncePod'
const STORAGE_BYTES = BigInt(quantityToScalar('16Gi'))
const UID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/

export const DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH = 'checkout'
export type RunWorkspaceKubeClient = Pick<KubernetesClient, 'get' | 'createManifest'>
export type RunWorkspaceClaim = { claimName: string; uid: string }
export type DurableWorkspaceFence = {
  agentRunUid: string
  workspaceUid: string
  attemptGeneration: number
}

const POSITIVE_INT_RE = /^[1-9]\d*$/

export const parseAttemptGeneration = (value: unknown): number | null => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? value : null
  }
  if (typeof value === 'string' && POSITIVE_INT_RE.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
  }
  return null
}

export class WorkspaceClaimBindingPendingError extends Error {
  constructor(namespace: string, claimName: string) {
    super(`Workspace PVC ${namespace}/${claimName} is mid-controller-binding transition`)
    this.name = 'WorkspaceClaimBindingPendingError'
  }
}

export const isWorkspaceClaimBindingPendingError = (error: unknown): error is WorkspaceClaimBindingPendingError =>
  error instanceof WorkspaceClaimBindingPendingError

const isUid = (v: unknown): v is string => typeof v === 'string' && UID_RE.test(v)
const isRwop = (v: unknown) => Array.isArray(v) && v.length === 1 && v[0] === ACCESS_MODE
const isObjOrNull = (v: unknown) => v == null || Boolean(asRecord(v))
const hasAll = (v: unknown, exp: Record<string, unknown>) =>
  Boolean(asRecord(v)) && Object.entries(exp).every(([k, val]) => asRecord(v)?.[k] === val)
const bytes = (v: unknown) => {
  if (typeof v !== 'string' || !v || v !== v.trim()) return null
  try {
    const n = quantityToScalar(v)
    return typeof n === 'bigint' ? n : Number.isSafeInteger(n) ? BigInt(n) : null
  } catch {
    return null
  }
}

export const runWorkspaceClaimName = (uid: string) =>
  `agentrun-ws-${createHash('sha256').update(`durable-agent-run-workspace:v1:${uid}`).digest('hex').slice(0, 24)}`

const parseRun = (run: Record<string, unknown>) => {
  const rec = asRecord(run)
  const name = steeringRunNameSchema.safeParse(readNested(rec, ['metadata', 'name']))
  const namespace = steeringNamespaceSchema.safeParse(readNested(rec, ['metadata', 'namespace']))
  const uid = readNested(rec, ['metadata', 'uid'])
  const pinnedUid = readNested(rec, ['status', 'runtimeRef', 'workspaceUid'])
  const valid =
    Boolean(rec) &&
    (rec?.apiVersion === undefined || rec.apiVersion === RUN_API) &&
    (rec?.kind === undefined || rec.kind === 'AgentRun') &&
    name.success &&
    namespace.success &&
    isUid(uid) &&
    isObjOrNull(rec?.status) &&
    isObjOrNull(readNested(rec, ['status', 'runtimeRef'])) &&
    (pinnedUid == null || isUid(pinnedUid))
  if (!valid) throw new Error('Invalid AgentRun metadata or status.runtimeRef.workspaceUid')
  if (readNested(rec, ['metadata', 'deletionTimestamp']) != null) throw new Error('AgentRun is being deleted')
  return {
    namespace: namespace.data,
    uid: uid as string,
    claimName: runWorkspaceClaimName(uid),
    pinnedUid: (pinnedUid as string | null) ?? null,
    labels: {
      'agents.proompteng.ai/agent-run': normalizeKubernetesLabelValue(name.data),
      'agents.proompteng.ai/run-uid': uid,
      'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
    },
    // Omit blockOwnerDeletion: controller RBAC grants persistentvolumeclaims/agentruns without agentruns/finalizers.
    owner: { apiVersion: RUN_API, kind: 'AgentRun', name: name.data, uid, controller: true },
  }
}

const checkClaim = (candidate: unknown, run: ReturnType<typeof parseRun>, expectedUid?: string | null) => {
  const claim = asRecord(candidate)
  const meta = asRecord(claim?.metadata)
  const spec = asRecord(claim?.spec)
  const status = asRecord(claim?.status)
  const ann = asRecord(meta?.annotations)
  const uid = meta?.uid
  const phase = status?.phase
  const sc = spec?.storageClassName
  const ctrl = ann?.['pv.kubernetes.io/bound-by-controller']
  const cap = readNested(status, ['capacity', 'storage'])
  const checks = [
    claim?.apiVersion === 'v1' && claim.kind === 'PersistentVolumeClaim' && Boolean(meta && spec) && isUid(uid),
    isObjOrNull(claim?.status) && isObjOrNull(meta?.annotations) && isObjOrNull(status?.capacity),
    meta?.name === run.claimName && meta?.namespace === run.namespace && meta?.deletionTimestamp == null,
    (!run.pinnedUid || uid === run.pinnedUid) && (!expectedUid || uid === expectedUid),
    phase == null || phase === 'Pending' || phase === 'Bound',
    Array.isArray(meta?.ownerReferences) &&
      meta.ownerReferences.length === 1 &&
      hasAll(meta.ownerReferences[0], run.owner),
    hasAll(meta?.labels, run.labels) &&
      spec?.dataSource == null &&
      spec?.dataSourceRef == null &&
      spec?.selector == null,
    spec?.volumeName == null || (typeof spec.volumeName === 'string' && Boolean(spec.volumeName) && ctrl === 'yes'),
    (ctrl == null || ctrl === 'yes') && (ann?.['pv.kubernetes.io/bind-completed'] !== 'yes' || ctrl === 'yes'),
    typeof sc === 'string' && sc.length > 0 && sc === sc.trim(),
    ann?.['volume.beta.kubernetes.io/storage-class'] == null || ann['volume.beta.kubernetes.io/storage-class'] === sc,
    ann?.['volume.kubernetes.io/storage-provisioner'] !== 'kubernetes.io/no-provisioner',
    ann?.['volume.beta.kubernetes.io/storage-provisioner'] !== 'kubernetes.io/no-provisioner',
    spec?.volumeAttributesClassName == null &&
      status?.currentVolumeAttributesClassName == null &&
      status?.modifyVolumeStatus == null,
    spec?.readOnly !== true &&
      isRwop(spec?.accessModes) &&
      (spec?.volumeMode == null || spec.volumeMode === 'Filesystem'),
    status?.accessModes == null ||
      (Array.isArray(status.accessModes) && (status.accessModes.length === 0 || isRwop(status.accessModes))),
    bytes(readNested(spec, ['resources', 'requests', 'storage'])) === STORAGE_BYTES &&
      (cap == null || (bytes(cap) ?? -1n) >= STORAGE_BYTES),
  ]
  if (!checks.every(Boolean)) throw new Error(`Workspace PVC ${run.namespace}/${run.claimName} failed validation`)
  // K8s pv-controller updates spec.volumeName + bound-by-controller before status.phase becomes Bound.
  if (spec?.volumeName != null && phase !== 'Bound') {
    throw new WorkspaceClaimBindingPendingError(run.namespace, run.claimName)
  }
  return { claimName: run.claimName, uid: uid as string }
}

export const validateRunWorkspaceClaim = (claim: unknown, run: Record<string, unknown>, uid?: string | null) =>
  checkClaim(claim, parseRun(run), uid)

export const buildDurableWorkspaceFence = (
  run: Record<string, unknown>,
  workspaceUid: string,
  attemptGeneration: number,
): DurableWorkspaceFence => {
  const target = parseRun(run)
  if (!isUid(workspaceUid)) {
    throw new Error('Invalid durable workspace UID for attempt fencing')
  }
  if (target.pinnedUid && workspaceUid !== target.pinnedUid) {
    throw new Error(`Workspace UID ${workspaceUid} does not match pinned status.runtimeRef.workspaceUid`)
  }
  const parsedGeneration = parseAttemptGeneration(attemptGeneration)
  if (parsedGeneration === null || parsedGeneration !== attemptGeneration) {
    throw new Error('Attempt generation must be a positive integer')
  }
  return {
    agentRunUid: target.uid,
    workspaceUid,
    attemptGeneration: parsedGeneration,
  }
}

export const assertDurableWorkspaceFenceMatch = (
  expected: DurableWorkspaceFence,
  actual: DurableWorkspaceFence,
): void => {
  const expectedGen = parseAttemptGeneration(expected.attemptGeneration)
  const actualGen = parseAttemptGeneration(actual.attemptGeneration)
  if (
    !isUid(expected.agentRunUid) ||
    !isUid(expected.workspaceUid) ||
    expectedGen === null ||
    !isUid(actual.agentRunUid) ||
    !isUid(actual.workspaceUid) ||
    actualGen === null
  ) {
    throw new Error('Invalid durable workspace writer fence')
  }
  if (
    expected.agentRunUid !== actual.agentRunUid ||
    expected.workspaceUid !== actual.workspaceUid ||
    expectedGen !== actualGen
  ) {
    throw new Error(
      `Durable writer fence mismatch (expected run=${expected.agentRunUid} ws=${expected.workspaceUid} gen=${expectedGen}, got run=${actual.agentRunUid} ws=${actual.workspaceUid} gen=${actualGen})`,
    )
  }
}

export const isStaleDurableWorkspaceFence = (
  current: DurableWorkspaceFence,
  candidate: DurableWorkspaceFence,
): boolean => {
  const currentGen = parseAttemptGeneration(current.attemptGeneration)
  const candidateGen = parseAttemptGeneration(candidate.attemptGeneration)
  if (
    !isUid(current.agentRunUid) ||
    !isUid(current.workspaceUid) ||
    currentGen === null ||
    !isUid(candidate.agentRunUid) ||
    !isUid(candidate.workspaceUid) ||
    candidateGen === null
  ) {
    return true
  }
  return (
    candidate.agentRunUid !== current.agentRunUid ||
    candidate.workspaceUid !== current.workspaceUid ||
    candidateGen < currentGen
  )
}

export const ensureRunWorkspace = async (kube: RunWorkspaceKubeClient, run: Record<string, unknown>) => {
  const target = parseRun(run)
  const { claimName: name, namespace, labels, owner, pinnedUid } = target
  const existing = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, name, namespace)
  if (existing !== null) return checkClaim(existing, target)
  if (pinnedUid) throw new Error(`Pinned workspace PVC ${namespace}/${name} is missing`)
  const manifest = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name, namespace, labels, ownerReferences: [owner] },
    spec: { accessModes: [ACCESS_MODE], volumeMode: 'Filesystem', resources: { requests: { storage: '16Gi' } } },
  }
  try {
    return checkClaim(await kube.createManifest(JSON.stringify(manifest), namespace), target)
  } catch (error) {
    if (!isKubeConflict(error)) throw error
    const reread = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, name, namespace)
    if (reread === null) throw new Error(`Workspace PVC ${namespace}/${name} conflicted`, { cause: error })
    return checkClaim(reread, target)
  }
}

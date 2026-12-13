import { posix as posixPath } from 'node:path'

import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { getJobAcceptanceSpecHash, isJobOwnedByAgentRun, makeName } from '../agents-controller/job-runtime'
import { type KubernetesClient, RESOURCE_MAP } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import {
  DISPATCHED_BY,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  durableJobReference,
  type executionIdentity,
} from './launch'
import {
  DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  isWorkspaceClaimBindingPendingError,
  runWorkspaceClaimName,
  validateRunWorkspaceClaim,
} from './workspace'

const RUN_API_VERSION = 'agents.proompteng.ai/v1alpha1'

type Identity = ReturnType<typeof executionIdentity>
type Outcome = 'Succeeded' | 'Failed' | 'Cancelled' | 'Superseded' | number

const hasExactJobOwnership = (
  job: Record<string, unknown>,
  run: Record<string, unknown>,
  { name, uid }: Identity,
): boolean => {
  if (!isJobOwnedByAgentRun(job, run)) return false
  const labels = asRecord(readNested(job, ['metadata', 'labels']))
  if (labels?.['agents.proompteng.ai/run-uid'] !== uid) return false
  const owners = readNested(job, ['metadata', 'ownerReferences'])
  if (!Array.isArray(owners) || owners.length !== 1) return false
  const owner = asRecord(owners[0])
  return owner?.apiVersion === RUN_API_VERSION && owner.kind === 'AgentRun' && owner.name === name && owner.uid === uid
}

const hasCheckoutOnlyMount = (job: Record<string, unknown>): boolean => {
  const podSpec = asRecord(readNested(job, ['spec', 'template', 'spec']))
  const containers = [
    ...(Array.isArray(podSpec?.containers) ? podSpec.containers : []),
    ...(Array.isArray(podSpec?.initContainers) ? podSpec.initContainers : []),
  ]
  if (containers.length === 0) return false
  let mountedCheckout = false
  for (const entry of containers) {
    const mounts = readNested(entry, ['volumeMounts'])
    if (!Array.isArray(mounts)) continue
    for (const rawMount of mounts) {
      const mount = asRecord(rawMount)
      if (mount?.name !== DURABLE_CHECKOUT_VOLUME) continue
      const mountPath = asString(mount.mountPath)
      const normalized = mountPath ? posixPath.normalize(mountPath).replace(/\/+$/, '') || '/' : null
      if (
        mount.subPath !== DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH ||
        mount.readOnly === true ||
        normalized !== DURABLE_CHECKOUT_MOUNT_PATH
      ) {
        return false
      }
      mountedCheckout = true
    }
  }
  return mountedCheckout
}

// No prompts, provider output or Pod credentials cross the workflow journal boundary.
export const reconcileExecution = async (
  kube: Pick<KubernetesClient, 'get' | 'patch'>,
  namespaces: readonly string[],
  identity: Identity,
  invocationId: string,
): Promise<Outcome> => {
  const { namespace, name, uid } = identity
  if (!invocationId || !namespaces.includes(namespace)) return 'Superseded'
  const run = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  const metadata = asRecord(run?.metadata)
  if (!run || metadata?.uid !== uid || metadata.namespace !== namespace || metadata.name !== name) return 'Superseded'
  if (metadata.deletionTimestamp) return 'Cancelled'
  if (
    readNested(run, ['spec', 'runtime', 'type']) !== 'job' ||
    readNested(run, ['spec', 'runtime', 'config', 'execution']) !== 'restate'
  ) {
    return 'Superseded'
  }

  const status = asRecord(run.status)
  const phase = status?.phase
  if (phase === 'Failed' || phase === 'Succeeded' || phase === 'Cancelled') return phase
  // Dispatch may win the race with the controller's Job create and status commit.
  const ref = asRecord(status?.runtimeRef)
  if (!status || phase !== 'Running' || !ref) return 1000
  const jobName = makeName(name, 'job')
  if (
    ref.type !== 'job' ||
    ref.namespace !== namespace ||
    ref.name !== jobName ||
    !asString(ref.uid) ||
    status.specHash !== hashAgentRunImmutableSpec(run)
  ) {
    return 'Superseded'
  }

  const job = await kube.get('job', jobName, namespace)
  const meta = asRecord(job?.metadata)
  if (
    !job ||
    !meta ||
    meta.name !== jobName ||
    meta.namespace !== namespace ||
    meta.deletionTimestamp ||
    meta.uid !== ref.uid ||
    !hasExactJobOwnership(job, run, identity) ||
    getJobAcceptanceSpecHash(job) !== status.specHash
  ) {
    return 'Superseded'
  }

  const { restateInvocationId, workspaceUid } = durableJobReference(job)
  if (
    !restateInvocationId ||
    restateInvocationId !== invocationId ||
    restateInvocationId !== ref.restateInvocationId ||
    !workspaceUid ||
    workspaceUid !== ref.workspaceUid
  ) {
    return 'Superseded'
  }
  const dispatched = readNested(meta, ['annotations', DISPATCHED_BY])
  if (dispatched === invocationId) return 30000
  if (dispatched || readNested(job, ['spec', 'suspend']) !== true || !asString(meta.resourceVersion)) {
    return 'Superseded'
  }

  const volumes = readNested(job, ['spec', 'template', 'spec', 'volumes'])
  const checkout = Array.isArray(volumes)
    ? volumes.map(asRecord).find((volume) => volume?.name === DURABLE_CHECKOUT_VOLUME)
    : null
  const claimName = asString(readNested(checkout, ['persistentVolumeClaim', 'claimName']))
  const claimReadOnly = readNested(checkout, ['persistentVolumeClaim', 'readOnly']) === true
  if (!claimName || claimReadOnly || claimName !== runWorkspaceClaimName(uid) || !hasCheckoutOnlyMount(job)) {
    return 'Superseded'
  }
  const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, claimName, namespace)
  try {
    validateRunWorkspaceClaim(claim, run, workspaceUid)
  } catch (error) {
    if (isWorkspaceClaimBindingPendingError(error)) return 1000
    return 'Superseded'
  }

  // Deletion/replacement during the checks invalidates the dispatch. Re-read the run
  // immediately before the compare-and-swap. A retry observes our marker, even after a lost ACK.
  const current = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  if (!current || readNested(current, ['metadata', 'uid']) !== uid) return 'Superseded'
  if (readNested(current, ['metadata', 'deletionTimestamp'])) return 'Cancelled'
  if (readNested(current, ['metadata', 'resourceVersion']) !== metadata.resourceVersion) return 1000
  await kube.patch('job', jobName, namespace, {
    metadata: { uid: ref.uid, resourceVersion: meta.resourceVersion, annotations: { [DISPATCHED_BY]: invocationId } },
    spec: { suspend: false },
  })
  return 5000
}

import { ArtifactStorageError, ArtifactVerificationError, readS3ObjectBytes } from '../artifact-storage'
import { isRunScopedArtifactKey, MAX_RUNNER_ARTIFACT_BYTES } from '../runner-artifacts'
import type { OpaqueResultReadOutcome } from '../server/agents-controller/workflow-checkpoint'
import {
  durableJobReference,
  isRetryableRestateDispatchError,
  RestateDispatchError,
  sendExecution,
} from '../server/durable-agent-run/launch'
import type { SwarmDurableAssignmentLoader } from '../server/durable-agent-run/reconcile'
import { parseAttemptGeneration } from '../server/durable-agent-run/workspace'
import { RESOURCE_MAP, type KubernetesClient } from '../server/kube-types'
import { asRecord, asString, readNested } from '../server/primitives'
import { readNamespaceArtifactStorage } from '../server/run-artifact-storage'
import { extractSwarmResultRefFromRun, type SwarmDurableExecutionHooks, type SwarmOpaqueResultRef } from './durable'
import { readSwarm } from './resources'
import {
  SWARM_API_VERSION,
  SWARM_ATTEMPT_GENERATION,
  SWARM_INPUT_DIGEST,
  SWARM_LABEL,
  SWARM_LOGICAL_OP_ID,
  SWARM_MEMBER,
  SWARM_RUN_CONFIG,
  SWARM_WORKSPACE_UID,
  swarmMemberLabel,
} from './schema'
import type { SwarmStore } from './store'

export type SwarmDurableHooksOptions = {
  kube: Pick<KubernetesClient, 'get' | 'delete'>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  send?: typeof sendExecution
}

/**
 * Production Restate + Kubernetes + SigV4 S3 implementation of SwarmDurableExecutionHooks.
 *
 * Security & durability invariants:
 * - Reuses the existing retained Swarm workspace PVC; never allocates a second durable checkout.
 * - Never sends auth material, board text, or prompts to Restate (only immutable AgentRun identity).
 * - Authoritatively reads back live Kubernetes AgentRuns before dispatching or retrying writes.
 * - Verifies opaque S3 result bodies within run scope so a receipt alone cannot restore missing bytes.
 */
export const createSwarmDurableExecutionHooks = (options: SwarmDurableHooksOptions): SwarmDurableExecutionHooks => {
  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const dispatchToRestate = options.send ?? sendExecution

  return {
    reconcileMemberExecution: async ({ identity, inputDigest, fence }) => {
      try {
        const run = await options.kube.get(RESOURCE_MAP.AgentRun, identity.agentRunName, identity.namespace)
        if (!run) return { status: 'not_found' }

        const metadata = asRecord(run.metadata)
        const runUid = asString(metadata?.uid)
        if (!runUid) {
          return { status: 'unknown', reason: 'Observed Swarm AgentRun is missing metadata.uid' }
        }
        if (identity.agentRunUid && runUid !== identity.agentRunUid) {
          return {
            status: 'unknown',
            reason: `Observed AgentRun UID ${runUid} does not match expected ${identity.agentRunUid}`,
          }
        }
        if (
          readNested(metadata, ['labels', SWARM_LABEL]) !== identity.swarmUid ||
          readNested(metadata, ['labels', SWARM_MEMBER]) !== swarmMemberLabel(identity.member) ||
          readNested(metadata, ['annotations', SWARM_RUN_CONFIG]) !== identity.runNonce
        ) {
          return {
            status: 'unknown',
            reason: `Existing AgentRun ${identity.agentRunName} belongs to a different Swarm assignment`,
          }
        }

        const observedOpId = asString(readNested(metadata, ['annotations', SWARM_LOGICAL_OP_ID]))
        if (observedOpId && observedOpId !== identity.logicalOperationId) {
          return {
            status: 'unknown',
            reason: `Existing AgentRun ${identity.agentRunName} operation ${observedOpId} conflicts with ${identity.logicalOperationId}`,
          }
        }

        const phase = asString(readNested(run, ['status', 'phase']))
        if (phase === 'Succeeded' || phase === 'Failed' || phase === 'Cancelled' || phase === 'NeedsReconciliation') {
          const resultRef = extractSwarmResultRefFromRun(run, {
            namespace: identity.namespace,
            agentRunName: identity.agentRunName,
            agentRunUid: runUid,
            logicalOperationId: identity.logicalOperationId,
            swarmUid: identity.swarmUid,
            member: identity.member,
          })
          return {
            status: 'terminal',
            agentRunUid: runUid,
            phase,
            ...(resultRef ? { resultRef } : {}),
          }
        }

        const observedDigest = asString(readNested(metadata, ['annotations', SWARM_INPUT_DIGEST])) ?? inputDigest
        const observedWorkspaceUid =
          asString(readNested(metadata, ['annotations', SWARM_WORKSPACE_UID])) ??
          asString(readNested(run, ['status', 'runtimeRef', 'workspaceUid'])) ??
          fence.workspaceUid
        const observedAttempt =
          parseAttemptGeneration(readNested(metadata, ['annotations', SWARM_ATTEMPT_GENERATION])) ??
          parseAttemptGeneration(readNested(run, ['status', 'runtimeRef', 'attemptGeneration'])) ??
          fence.attemptGeneration

        let restateInvocationId =
          asString(readNested(run, ['status', 'runtimeRef', 'restateInvocationId'])) ?? undefined
        if (!restateInvocationId) {
          const jobName = asString(readNested(run, ['status', 'runtimeRef', 'name']))
          if (jobName) {
            const job = await options.kube.get('job', jobName, identity.namespace).catch(() => null)
            if (job) {
              restateInvocationId = durableJobReference(job).restateInvocationId
            }
          }
        }

        return {
          status: 'active',
          agentRunUid: runUid,
          inputDigest: observedDigest,
          fence: {
            workspaceUid: observedWorkspaceUid,
            attemptGeneration: observedAttempt,
          },
          ...(restateInvocationId ? { restateInvocationId } : {}),
        }
      } catch (error) {
        return {
          status: 'unknown',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },

    dispatchMemberExecution: async ({ identity }) => {
      try {
        const restateInvocationId = await dispatchToRestate({
          metadata: {
            name: identity.agentRunName,
            namespace: identity.namespace,
            uid: identity.agentRunUid,
          },
        })
        return { status: 'accepted', restateInvocationId }
      } catch (error) {
        if (isRetryableRestateDispatchError(error)) {
          return {
            status: 'unknown_outcome',
            reason: error instanceof Error ? error.message : String(error),
          }
        }
        if (error instanceof RestateDispatchError) {
          return {
            status: 'rejected',
            message: error.message,
            retryable: false,
          }
        }
        return {
          status: 'unknown_outcome',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },

    cancelMemberExecution: async ({ identity }) => {
      try {
        const run = await options.kube.get(RESOURCE_MAP.AgentRun, identity.agentRunName, identity.namespace)
        if (!run) return
        const runUid = asString(readNested(run, ['metadata', 'uid']))
        if (identity.agentRunUid && runUid && runUid !== identity.agentRunUid) return
        if (!readNested(run, ['metadata', 'deletionTimestamp'])) {
          await options.kube
            .delete(
              RESOURCE_MAP.AgentRun,
              identity.agentRunName,
              identity.namespace,
              runUid ? { uid: runUid } : undefined,
            )
            .catch(() => undefined)
        }
        const jobName = asString(readNested(run, ['status', 'runtimeRef', 'name']))
        const jobUid = asString(readNested(run, ['status', 'runtimeRef', 'uid']))
        if (jobName) {
          await options.kube
            .delete('job', jobName, identity.namespace, jobUid ? { uid: jobUid } : undefined)
            .catch(() => undefined)
        }
      } catch {
        // Cancellation is reconciled again by Swarm and Restate activation checks.
      }
    },

    readResultBody: async (ref: SwarmOpaqueResultRef): Promise<OpaqueResultReadOutcome> => {
      if (
        !isRunScopedArtifactKey(ref.artifactKey, {
          namespace: ref.scope.namespace,
          name: ref.scope.agentRunName,
          uid: ref.scope.agentRunUid,
        })
      ) {
        return { status: 'access_denied', message: 'Swarm result artifact key is outside AgentRun scope' }
      }
      try {
        const config = await readNamespaceArtifactStorage(options.kube, ref.scope.namespace, env)
        const readback = await readS3ObjectBytes({
          config,
          key: ref.artifactKey,
          maxBytes: MAX_RUNNER_ARTIFACT_BYTES,
          fetch: fetchImpl,
          now: now(),
        })
        return { status: 'found', body: readback.body }
      } catch (error) {
        if (error instanceof ArtifactStorageError) {
          if (error.status === 404) return { status: 'missing' }
          if (error.status === 401 || error.status === 403) {
            return { status: 'access_denied', message: error.message }
          }
        }
        if (error instanceof ArtifactVerificationError) {
          return { status: 'access_denied', message: error.message }
        }
        return {
          status: 'access_denied',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

/**
 * Loads the active Swarm member assignment for a Swarm-owned durable AgentRun so
 * `reconcileExecution` (`reconcileSwarmDurableActivation`) can verify Swarm ownership,
 * retained Swarm PVC reuse, logical operation ID, canonical input digest, and CAS dispatch.
 */
export const createSwarmDurableAssignmentLoader = ({
  kube,
  getStore,
}: {
  kube: Pick<KubernetesClient, 'get'>
  getStore: () => Promise<SwarmStore>
}): SwarmDurableAssignmentLoader => {
  return async (run) => {
    const namespace = asString(readNested(run, ['metadata', 'namespace']))
    const swarmUid = asString(readNested(run, ['metadata', 'labels', SWARM_LABEL]))
    const memberLabel = asString(readNested(run, ['metadata', 'labels', SWARM_MEMBER]))
    if (!namespace || !swarmUid || !memberLabel) return null

    const owners = readNested(run, ['metadata', 'ownerReferences'])
    const swarmOwner = Array.isArray(owners)
      ? owners.map(asRecord).find((entry) => entry?.apiVersion === SWARM_API_VERSION && entry.kind === 'Swarm')
      : undefined
    const swarmName = asString(swarmOwner?.name)
    if (!swarmName || swarmOwner?.uid !== swarmUid) return null

    const swarm = await readSwarm(kube, namespace, swarmName).catch(() => null)
    if (!swarm || swarm.metadata.uid !== swarmUid) return null

    const store = await getStore()
    const snapshot = await store.snapshot(swarm.metadata)
    const member = snapshot.roster.members.find(({ name }) => swarmMemberLabel(name) === memberLabel)
    if (!member) return null
    return {
      key: swarm.metadata,
      member,
    }
  }
}

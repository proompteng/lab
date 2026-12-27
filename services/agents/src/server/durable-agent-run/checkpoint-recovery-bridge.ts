import { ArtifactStorageError, ArtifactVerificationError, readS3ObjectSha256 } from '../../artifact-storage'
import {
  CheckpointNotFoundError,
  CheckpointVersionConflictError,
  IdentityMismatchError,
  isTerminalRunStatus,
  makeLogicalOperationId,
  StaleAttemptError,
  TerminalStateConflictError,
  type DurableOperationRecord,
  type DurableRunCheckpoint,
  type OpaqueResultRef,
} from '../../durable-execution/contract'
import { isRunScopedArtifactKey, MAX_RUNNER_ARTIFACT_BYTES } from '../../runner-artifacts'
import type { KubernetesClient } from '../kube-types'
import { readNamespaceArtifactStorage } from '../run-artifact-storage'
import type { DurableCheckpointStore as PostgresDurableCheckpointStore } from './checkpoints'
import { defaultDurableOperationId, isValidOpaqueResultRef, isValidSha256Hex } from './launch'
import type {
  DurableAttemptFenceRequest,
  DurableAttemptFenceResult,
  DurableCheckpointStore as RecoveryCheckpointStore,
  DurableRecoveryInspection,
} from './reconcile-recovery'

export type ResultBodyVerifier = (input: {
  namespace: string
  name: string
  agentRunUid: string
  workspaceUid: string
  ref: string
  digest: string
}) => Promise<boolean>

const parseArtifactKeyFromRef = (rawRef: string, expectedBucket: string | undefined): string | null => {
  if (!isValidOpaqueResultRef(rawRef)) return null
  if (rawRef.startsWith('s3://')) {
    let parsed: URL
    try {
      parsed = new URL(rawRef)
    } catch {
      return null
    }
    if (
      parsed.protocol !== 's3:' ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return null
    }
    if (expectedBucket && parsed.hostname !== expectedBucket) return null
    try {
      const key = decodeURIComponent(parsed.pathname.slice(1))
      if (!key || key.split('/').some((part) => part === '.' || part === '..')) return null
      return key
    } catch {
      return null
    }
  }
  if (rawRef.includes('://') || rawRef.startsWith('/')) return null
  if (rawRef.split('/').some((part) => part === '.' || part === '..')) return null
  return rawRef
}

export const createS3ResultBodyVerifier = (options: {
  kube: Pick<KubernetesClient, 'get'>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  maxBytes?: number
}): ResultBodyVerifier => {
  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const maxBytes = options.maxBytes ?? MAX_RUNNER_ARTIFACT_BYTES

  return async ({ namespace, name, agentRunUid, ref, digest }) => {
    if (!isValidSha256Hex(digest)) return false
    const expectedBucket = env.AGENTS_ARTIFACTS_BUCKET?.trim()
    const key = parseArtifactKeyFromRef(ref, expectedBucket)
    if (!key) return false
    if (!isRunScopedArtifactKey(key, { namespace, name, uid: agentRunUid })) return false

    try {
      const config = await readNamespaceArtifactStorage(options.kube, namespace, env)
      const readback = await readS3ObjectSha256({
        config,
        key,
        maxBytes,
        fetch: fetchImpl,
        now: now(),
      })
      return readback.sha256 === digest
    } catch (error) {
      if (error instanceof ArtifactStorageError || error instanceof ArtifactVerificationError) {
        return false
      }
      return false
    }
  }
}

const selectResumableResultRef = (
  checkpoint: DurableRunCheckpoint,
  operations: readonly DurableOperationRecord[],
): { operationId: string; resultRef: OpaqueResultRef } | null => {
  if (checkpoint.turn.stateRef) {
    const completedOp = [...operations]
      .reverse()
      .find((op) => op.status === 'succeeded' && op.resumable && op.resultRef !== null)
    const operationId =
      completedOp?.operationId ??
      checkpoint.turn.activeOperationId ??
      makeLogicalOperationId('run', checkpoint.identity.agentRunUid, 'turn', String(checkpoint.turn.completedTurns))
    return { operationId, resultRef: checkpoint.turn.stateRef }
  }

  for (let index = operations.length - 1; index >= 0; index -= 1) {
    const op = operations[index]!
    if (op.status === 'succeeded' && op.resumable && op.resultRef) {
      return { operationId: op.operationId, resultRef: op.resultRef }
    }
  }

  return null
}

const checkpointIdFor = (checkpoint: DurableRunCheckpoint) =>
  `cp:${checkpoint.identity.agentRunUid}:v${checkpoint.version}`

const nextOperationIdFor = (checkpoint: DurableRunCheckpoint, operations: readonly DurableOperationRecord[]) => {
  const pendingRetryable = operations.find(
    (op) =>
      op.status === 'pending' ||
      (op.status === 'failed' && op.retryable && op.outcomeCertainty === 'confirmed_not_applied'),
  )
  if (pendingRetryable) return pendingRetryable.operationId
  return defaultDurableOperationId(checkpoint.identity.agentRunUid)
}

export type CheckpointRecoveryBridgeOptions = {
  store: PostgresDurableCheckpointStore
  verifyResultBody?: ResultBodyVerifier
  kube?: Pick<KubernetesClient, 'get'>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
}

/**
 * Adapts the PostgreSQL durable checkpoint store (`checkpoints.ts`) and verified
 * S3 artifact readback to the recovery orchestrator's `DurableCheckpointStore` interface.
 *
 * Security & durability invariants:
 * - Never exposes credentials, prompts, or model text across the Restate boundary.
 * - Any in-flight or unknown-outcome write operation blocks automatic blind retry.
 * - A receipt alone cannot restore a missing or digest-mismatched result body.
 */
export const createCheckpointRecoveryBridge = (options: CheckpointRecoveryBridgeOptions): RecoveryCheckpointStore => {
  const bodyVerifier: ResultBodyVerifier | null =
    options.verifyResultBody ??
    (options.kube
      ? createS3ResultBodyVerifier({
          kube: options.kube,
          env: options.env,
          fetch: options.fetch,
          now: options.now,
        })
      : null)

  const cachedScopes = new Map<string, { namespace: string; name: string }>()

  return {
    inspectRecovery: async ({
      namespace,
      name,
      agentRunUid,
      workspaceUid,
      attemptGeneration,
      inputDigest,
    }): Promise<DurableRecoveryInspection> => {
      cachedScopes.set(agentRunUid, { namespace, name })
      const checkpoint = await options.store.getCheckpoint(agentRunUid)
      if (!checkpoint) return { kind: 'none' }

      if (
        checkpoint.identity.namespace !== namespace ||
        checkpoint.identity.name !== name ||
        checkpoint.identity.workspaceUid !== workspaceUid ||
        checkpoint.identity.specHash !== inputDigest
      ) {
        return {
          kind: 'conflict',
          reason: 'CheckpointIdentityConflict',
          message: 'Stored durable checkpoint identity or canonical specHash conflicts with live AgentRun',
        }
      }

      if (checkpoint.currentAttempt > attemptGeneration) {
        return {
          kind: 'conflict',
          reason: 'CheckpointAttemptConflict',
          message: `Stored durable checkpoint attempt ${checkpoint.currentAttempt} exceeds inspected attempt ${attemptGeneration}`,
        }
      }

      const operations = await options.store.listOperations(checkpoint.identity)

      const unknownWrite = operations.find(
        (op) =>
          op.status === 'unknown_outcome' ||
          (op.status === 'in_flight' && op.effectClass !== 'read_only') ||
          (op.status === 'failed' && op.outcomeCertainty === 'unknown'),
      )
      if (unknownWrite) {
        return {
          kind: 'unknown_write_outcome',
          operationId: unknownWrite.operationId,
          checkpointId: checkpointIdFor(checkpoint),
          reason: unknownWrite.errorCode ?? 'UnknownWriteOutcome',
        }
      }

      if (checkpoint.status === 'failed') {
        return {
          kind: 'provider_terminal_failure',
          reason: checkpoint.terminal?.errorCode ?? 'CheckpointTerminalFailed',
          message: checkpoint.terminal?.reason ?? 'Durable checkpoint already recorded terminal failure',
          operationId: checkpoint.terminal?.operationId ?? undefined,
        }
      }

      if (isTerminalRunStatus(checkpoint.status) || checkpoint.status === 'cancelling') {
        return { kind: 'none' }
      }

      const resumable = selectResumableResultRef(checkpoint, operations)

      if (checkpoint.turn.status === 'running' || (checkpoint.turn.status === 'interrupted' && !resumable)) {
        return {
          kind: 'interrupted_turn',
          operationId: checkpoint.turn.activeOperationId ?? defaultDurableOperationId(agentRunUid),
          checkpointId: checkpointIdFor(checkpoint),
          reason: 'InterruptedTurnUnreconciled',
        }
      }

      if (!resumable) return { kind: 'none' }

      const bodyAvailable = bodyVerifier
        ? await bodyVerifier({
            namespace,
            name,
            agentRunUid,
            workspaceUid,
            ref: resumable.resultRef.ref,
            digest: resumable.resultRef.sha256,
          })
        : resumable.resultRef.verifiedReadback

      return {
        kind: 'resumable',
        checkpoint: {
          checkpointId: checkpointIdFor(checkpoint),
          replayIdentity: {
            agentRunUid,
            operationId: resumable.operationId,
          },
          inputDigest: checkpoint.identity.specHash,
          fence: {
            agentRunUid,
            workspaceUid: checkpoint.identity.workspaceUid,
            attemptGeneration: checkpoint.currentAttempt,
          },
          result: {
            ref: resumable.resultRef.ref,
            digest: resumable.resultRef.sha256,
            bodyAvailable,
          },
          committedAt: checkpoint.updatedAt,
        },
        nextOperationId: nextOperationIdFor(checkpoint, operations),
        nextInputDigest: checkpoint.identity.specHash,
      }
    },

    fenceAttempt: async (request: DurableAttemptFenceRequest): Promise<DurableAttemptFenceResult> => {
      cachedScopes.set(request.agentRunUid, { namespace: request.namespace, name: request.name })
      const existing = await options.store.getCheckpoint(request.agentRunUid)
      if (!existing) {
        return {
          ok: false,
          reason: 'conflict',
          message: `Durable checkpoint missing for AgentRun ${request.agentRunUid}`,
        }
      }
      if (existing.identity.workspaceUid !== request.workspaceUid) {
        return {
          ok: false,
          reason: 'workspace_mismatch',
          message: `Workspace UID ${request.workspaceUid} does not match checkpoint workspace ${existing.identity.workspaceUid}`,
        }
      }
      if (existing.identity.specHash !== request.inputDigest) {
        return {
          ok: false,
          reason: 'conflict',
          message: 'Canonical input digest conflicts with stored durable checkpoint specHash',
        }
      }
      const nextOwnerId = `attempt-${request.nextAttemptGeneration}`
      try {
        const result = await options.store.openOrResumeAttempt({
          identity: existing.identity,
          attempt: request.nextAttemptGeneration,
          expectedAttempt:
            existing.currentAttempt === request.nextAttemptGeneration
              ? request.nextAttemptGeneration
              : request.previousAttemptGeneration,
          attemptOwnerId:
            existing.currentAttempt === request.nextAttemptGeneration
              ? (existing.attemptOwnerId ?? nextOwnerId)
              : nextOwnerId,
          invocationId: existing.invocationId,
          capabilities: existing.capabilities,
        })
        return {
          ok: true,
          fence: {
            agentRunUid: result.checkpoint.identity.agentRunUid,
            workspaceUid: result.checkpoint.identity.workspaceUid,
            attemptGeneration: result.checkpoint.currentAttempt,
          },
        }
      } catch (error) {
        if (error instanceof StaleAttemptError) {
          return { ok: false, reason: 'stale_generation', message: error.message }
        }
        if (error instanceof IdentityMismatchError) {
          const isWorkspace = error.message.toLowerCase().includes('workspace')
          return { ok: false, reason: isWorkspace ? 'workspace_mismatch' : 'conflict', message: error.message }
        }
        if (
          error instanceof TerminalStateConflictError ||
          error instanceof CheckpointVersionConflictError ||
          error instanceof CheckpointNotFoundError
        ) {
          return { ok: false, reason: 'conflict', message: error.message }
        }
        throw error
      }
    },

    verifyResultBody: bodyVerifier
      ? async ({ agentRunUid, workspaceUid, ref, digest }) => {
          const cached = cachedScopes.get(agentRunUid)
          const checkpoint = cached ? null : await options.store.getCheckpoint(agentRunUid)
          const namespace = cached?.namespace ?? checkpoint?.identity.namespace
          const name = cached?.name ?? checkpoint?.identity.name
          if (!namespace || !name) return false
          return bodyVerifier({ namespace, name, agentRunUid, workspaceUid, ref, digest })
        }
      : undefined,
  }
}

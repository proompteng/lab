import { ArtifactStorageError, ArtifactVerificationError, readS3ObjectBytes } from '../../artifact-storage'
import { isRunScopedArtifactKey, MAX_RUNNER_ARTIFACT_BYTES } from '../../runner-artifacts'
import { isJobTerminallyFailed } from '../agents-controller/job-status'
import { observeJobRunner } from '../agents-controller/runner-status'
import {
  assertMatchingInputDigest,
  extractOpaqueResultRefFromRunner,
  opaqueResultRefSchema,
  WORKFLOW_ATTEMPT_GENERATION_ANNOTATION,
  WORKFLOW_INPUT_DIGEST_ANNOTATION,
  WORKFLOW_LOGICAL_OP_ID_ANNOTATION,
  WORKFLOW_LOGICAL_OP_ID_LABEL,
  WORKFLOW_WORKSPACE_UID_ANNOTATION,
  workflowStepCheckpointSchema,
  WriterFenceError,
  type OpaqueResultReadOutcome,
  type OpaqueResultRef,
  type WorkflowDurableExecutionHooks,
  type WorkflowStepCheckpoint,
  type WorkflowStepIdentity,
  type WorkflowStepReconcileOutcome,
  type WriterFence,
} from '../agents-controller/workflow-checkpoint'
import type { Db, DurableWorkflowStepCheckpoints } from '../db'
import { ensureMigrations } from '../kysely-migrations'
import type { KubernetesClient } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import { readNamespaceArtifactStorage } from '../run-artifact-storage'
import { durableJobReference } from './launch'
import { ensureRunWorkspace, parseAttemptGeneration } from './workspace'

const TERMINAL_POD_PHASES = new Set(['Succeeded', 'Failed'])

const toIsoString = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' && value.trim()) return value
  return new Date().toISOString()
}

const rowToCheckpoint = (row: DurableWorkflowStepCheckpoints): WorkflowStepCheckpoint => {
  const resultRef = row.result_ref_json ? opaqueResultRefSchema.parse(row.result_ref_json) : undefined
  return workflowStepCheckpointSchema.parse({
    identity: {
      kind: 'workflow-step',
      namespace: row.namespace,
      agentRunName: row.agent_run_name,
      agentRunUid: row.agent_run_uid,
      stepIndex: row.step_index,
      stepName: row.step_name,
      iteration: row.iteration,
      logicalOperationId: row.logical_operation_id,
    },
    inputDigest: row.input_digest,
    fence: {
      workspaceUid: row.workspace_uid,
      attemptGeneration: row.attempt_generation,
    },
    phase: row.phase,
    writeOutcome: row.write_outcome,
    ...(row.job_name && row.job_namespace
      ? {
          jobRef: {
            name: row.job_name,
            namespace: row.job_namespace,
            ...(row.job_uid ? { uid: row.job_uid } : {}),
          },
        }
      : {}),
    ...(row.restate_invocation_id ? { restateInvocationId: row.restate_invocation_id } : {}),
    ...(resultRef ? { resultRef } : {}),
    updatedAt: toIsoString(row.updated_at),
  })
}

const observeJobPhase = (job: Record<string, unknown>): 'Running' | 'Succeeded' | 'Failed' | 'Cancelled' => {
  if (readNested(job, ['metadata', 'deletionTimestamp'])) return 'Cancelled'
  const status = asRecord(job.status) ?? {}
  const conditions = Array.isArray(status.conditions) ? status.conditions.map(asRecord) : []
  if (
    Number(status.succeeded ?? 0) > 0 ||
    conditions.some((condition) => condition?.type === 'Complete' && condition.status === 'True')
  ) {
    return 'Succeeded'
  }
  if (
    Number(status.failed ?? 0) > 0 &&
    conditions.some((condition) => condition?.type === 'Failed' && condition.status === 'True')
  ) {
    return 'Failed'
  }
  return 'Running'
}

const hasExactWorkflowJobOwner = (job: Record<string, unknown>, identity: WorkflowStepIdentity): boolean => {
  const labels = asRecord(readNested(job, ['metadata', 'labels']))
  if (
    labels?.['agents.proompteng.ai/agent-run'] !== identity.agentRunName ||
    labels['agents.proompteng.ai/run-uid'] !== identity.agentRunUid
  ) {
    return false
  }
  const owners = readNested(job, ['metadata', 'ownerReferences'])
  if (!Array.isArray(owners)) return false
  return owners.some((entry) => {
    const owner = asRecord(entry)
    return (
      owner?.apiVersion === 'agents.proompteng.ai/v1alpha1' &&
      owner.kind === 'AgentRun' &&
      owner.name === identity.agentRunName &&
      owner.uid === identity.agentRunUid
    )
  })
}

export type WorkflowDurableHooksOptions = {
  kube: Pick<KubernetesClient, 'get' | 'createManifest' | 'list' | 'logs' | 'delete'>
  db: Db
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  runMigrations?: boolean
  supportsLoops?: boolean
}

/**
 * Production PostgreSQL + SigV4 S3 + Kubernetes implementation of WorkflowDurableExecutionHooks.
 *
 * Security & durability invariants:
 * - Persists only Restate-journal-safe step metadata (digests, workspace UID, attempt generation, opaque refs).
 * - Rejects canonical input-digest drift and stale/mismatched writer fences inside PostgreSQL transactions.
 * - Reconciles live Kubernetes Jobs/Pods authoritatively before any step write or retry.
 * - Reads back opaque S3 result bodies within run scope so a receipt alone never restores a missing body.
 */
export const createWorkflowDurableExecutionHooks = (
  options: WorkflowDurableHooksOptions,
): WorkflowDurableExecutionHooks => {
  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const shouldRunMigrations = options.runMigrations ?? true

  const ready = async () => {
    if (shouldRunMigrations) {
      await ensureMigrations(options.db)
    }
  }

  return {
    supportsLoops: options.supportsLoops ?? false,

    ensureWorkspace: async ({ agentRun }) => {
      const bound = await ensureRunWorkspace(options.kube, agentRun)
      return { claimName: bound.claimName, workspaceUid: bound.uid }
    },

    loadCheckpoint: async (identity: WorkflowStepIdentity): Promise<WorkflowStepCheckpoint | null> => {
      await ready()
      const row = await options.db
        .selectFrom('durable_workflow_step_checkpoints')
        .selectAll()
        .where('agent_run_uid', '=', identity.agentRunUid)
        .where('logical_operation_id', '=', identity.logicalOperationId)
        .executeTakeFirst()
      return row ? rowToCheckpoint(row) : null
    },

    saveCheckpoint: async (rawCheckpoint: WorkflowStepCheckpoint): Promise<void> => {
      await ready()
      const checkpoint = workflowStepCheckpointSchema.parse(rawCheckpoint)
      await options.db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('durable_workflow_step_checkpoints')
          .selectAll()
          .where('agent_run_uid', '=', checkpoint.identity.agentRunUid)
          .where('logical_operation_id', '=', checkpoint.identity.logicalOperationId)
          .forUpdate()
          .executeTakeFirst()

        if (existing) {
          assertMatchingInputDigest(
            checkpoint.identity.logicalOperationId,
            existing.input_digest,
            checkpoint.inputDigest,
          )
          if (existing.workspace_uid !== checkpoint.fence.workspaceUid) {
            throw new WriterFenceError(
              'workspace_uid_mismatch',
              `Workflow step ${checkpoint.identity.logicalOperationId} workspace UID ${checkpoint.fence.workspaceUid} conflicts with checkpoint workspace ${existing.workspace_uid}`,
            )
          }
          if (checkpoint.fence.attemptGeneration < existing.attempt_generation) {
            throw new WriterFenceError(
              'stale_attempt_generation',
              `Workflow step ${checkpoint.identity.logicalOperationId} attempt ${checkpoint.fence.attemptGeneration} is stale (< ${existing.attempt_generation})`,
            )
          }
          await trx
            .updateTable('durable_workflow_step_checkpoints')
            .set({
              attempt_generation: checkpoint.fence.attemptGeneration,
              phase: checkpoint.phase,
              write_outcome: checkpoint.writeOutcome,
              job_name: checkpoint.jobRef?.name ?? existing.job_name,
              job_namespace: checkpoint.jobRef?.namespace ?? existing.job_namespace,
              job_uid: checkpoint.jobRef?.uid ?? existing.job_uid,
              restate_invocation_id: checkpoint.restateInvocationId ?? existing.restate_invocation_id,
              result_ref_json: checkpoint.resultRef ?? existing.result_ref_json,
              updated_at: checkpoint.updatedAt,
            })
            .where('agent_run_uid', '=', checkpoint.identity.agentRunUid)
            .where('logical_operation_id', '=', checkpoint.identity.logicalOperationId)
            .execute()
          return
        }

        await trx
          .insertInto('durable_workflow_step_checkpoints')
          .values({
            agent_run_uid: checkpoint.identity.agentRunUid,
            logical_operation_id: checkpoint.identity.logicalOperationId,
            namespace: checkpoint.identity.namespace,
            agent_run_name: checkpoint.identity.agentRunName,
            step_index: checkpoint.identity.stepIndex,
            step_name: checkpoint.identity.stepName,
            iteration: checkpoint.identity.iteration,
            input_digest: checkpoint.inputDigest,
            workspace_uid: checkpoint.fence.workspaceUid,
            attempt_generation: checkpoint.fence.attemptGeneration,
            phase: checkpoint.phase,
            write_outcome: checkpoint.writeOutcome,
            job_name: checkpoint.jobRef?.name ?? null,
            job_namespace: checkpoint.jobRef?.namespace ?? null,
            job_uid: checkpoint.jobRef?.uid ?? null,
            restate_invocation_id: checkpoint.restateInvocationId ?? null,
            result_ref_json: checkpoint.resultRef ?? null,
            updated_at: checkpoint.updatedAt,
          })
          .execute()
      })
    },

    reconcileStepWrite: async ({
      identity,
      expectedJobName,
      expectedInputDigest,
      expectedFence,
    }: {
      identity: WorkflowStepIdentity
      expectedJobName: string
      expectedInputDigest: string
      expectedFence: WriterFence
    }): Promise<WorkflowStepReconcileOutcome> => {
      try {
        const job = await options.kube.get('job', expectedJobName, identity.namespace)
        if (job && hasExactWorkflowJobOwner(job, identity)) {
          const jobMeta = asRecord(job.metadata) ?? {}
          const annotations = asRecord(jobMeta.annotations) ?? {}
          const labels = asRecord(jobMeta.labels) ?? {}
          const ref = durableJobReference(job)
          const observedOpId =
            asString(annotations[WORKFLOW_LOGICAL_OP_ID_ANNOTATION]) ??
            asString(labels[WORKFLOW_LOGICAL_OP_ID_LABEL]) ??
            ref.operationId
          if (observedOpId && observedOpId !== identity.logicalOperationId) {
            return {
              status: 'unknown',
              reason: `Existing Job ${expectedJobName} belongs to logical operation ${observedOpId}, expected ${identity.logicalOperationId}`,
            }
          }
          const observedInputDigest = asString(annotations[WORKFLOW_INPUT_DIGEST_ANNOTATION]) ?? expectedInputDigest
          const observedWorkspaceUid =
            ref.workspaceUid ?? asString(annotations[WORKFLOW_WORKSPACE_UID_ANNOTATION]) ?? expectedFence.workspaceUid
          const observedAttempt =
            ref.attemptGeneration ??
            parseAttemptGeneration(annotations[WORKFLOW_ATTEMPT_GENERATION_ANNOTATION]) ??
            expectedFence.attemptGeneration
          let phase = observeJobPhase(job)
          if (phase === 'Running' && (await isJobTerminallyFailed(options.kube, identity.namespace, job))) {
            phase = 'Failed'
          }

          let resultRef: OpaqueResultRef | undefined
          if (phase === 'Succeeded' || phase === 'Failed') {
            const observedRunner = await observeJobRunner(
              options.kube as unknown as KubernetesClient,
              identity.namespace,
              expectedJobName,
              phase === 'Succeeded' ? 'Complete' : 'Failed',
            ).catch(() => null)
            resultRef = extractOpaqueResultRefFromRunner(observedRunner?.status, {
              namespace: identity.namespace,
              agentRunName: identity.agentRunName,
              agentRunUid: identity.agentRunUid,
              logicalOperationId: identity.logicalOperationId,
            })
          }

          return {
            status: 'found',
            inputDigest: observedInputDigest,
            fence: {
              workspaceUid: observedWorkspaceUid,
              attemptGeneration: observedAttempt,
            },
            jobRef: {
              name: expectedJobName,
              namespace: identity.namespace,
              ...(asString(jobMeta.uid) ? { uid: asString(jobMeta.uid)! } : {}),
            },
            ...(ref.restateInvocationId ? { restateInvocationId: ref.restateInvocationId } : {}),
            phase,
            ...(resultRef ? { resultRef } : {}),
          }
        }

        const selector = `agents.proompteng.ai/run-uid=${identity.agentRunUid}`
        const listedPods = await options.kube.list('pods', identity.namespace, selector)
        const items = Array.isArray(listedPods.items) ? listedPods.items : []
        const activeWriterPresent = items.some((raw) => {
          const pod = asRecord(raw)
          const phase = asString(readNested(pod, ['status', 'phase'])) ?? 'Pending'
          return !TERMINAL_POD_PHASES.has(phase)
        })
        return { status: 'not_found', activeWriterPresent }
      } catch (error) {
        return {
          status: 'unknown',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },

    readResultBody: async (ref: OpaqueResultRef): Promise<OpaqueResultReadOutcome> => {
      if (
        !isRunScopedArtifactKey(ref.artifactKey, {
          namespace: ref.scope.namespace,
          name: ref.scope.agentRunName,
          uid: ref.scope.agentRunUid,
        })
      ) {
        return { status: 'access_denied', message: 'Result artifact key is outside AgentRun scope' }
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

    cancelExecution: async ({ namespace, agentRunUid, logicalOperationId }) => {
      await ready()
      let query = options.db
        .selectFrom('durable_workflow_step_checkpoints')
        .selectAll()
        .where('agent_run_uid', '=', agentRunUid)
      if (logicalOperationId) {
        query = query.where('logical_operation_id', '=', logicalOperationId)
      }
      const rows = await query.execute()
      for (const row of rows) {
        if (row.job_name && row.phase !== 'Succeeded' && row.phase !== 'Failed' && row.phase !== 'Cancelled') {
          await options.kube
            .delete('job', row.job_name, row.job_namespace ?? namespace, row.job_uid ? { uid: row.job_uid } : undefined)
            .catch(() => undefined)
        }
        if (row.phase !== 'Succeeded' && row.phase !== 'Failed' && row.phase !== 'Cancelled') {
          await options.db
            .updateTable('durable_workflow_step_checkpoints')
            .set({
              phase: 'Cancelled',
              updated_at: now().toISOString(),
            })
            .where('agent_run_uid', '=', row.agent_run_uid)
            .where('logical_operation_id', '=', row.logical_operation_id)
            .execute()
        }
      }
    },
  }
}

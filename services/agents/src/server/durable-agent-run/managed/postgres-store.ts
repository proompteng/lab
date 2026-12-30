import type { Selectable } from 'kysely'

import type { Db, DurableManagedApprovals, DurableManagedOperations } from '../../db'
import { ensureMigrations } from '../../kysely-migrations'
import type { ManagedOperationLedger, ManagedOperationRecord, ManagedOperationState } from './checkpoint-store'
import {
  checkpointRefSchema,
  effectClassSchema,
  managedTokenUsageSchema,
  managedToolCallDescriptorSchema,
  OperationInputConflictError,
  type CheckpointRef,
  type EffectClass,
  type ManagedToolCallDescriptor,
} from './contracts'
import type { ManagedApprovalPublisher, ManagedGenerationStore } from './executor'

export type ManagedApprovalRecord = {
  approvalId: string
  agentRunUid: string
  namespace: string
  agentRunName: string
  provider: string
  operationId: string
  logicalStepId: string
  toolName: string
  effectClass: EffectClass
  inputDigest: string
  inputRef: CheckpointRef
  workspaceUid: string
  attemptGeneration: number
  status: 'pending' | 'approved' | 'denied' | 'expired'
  expiresAt: string
  decisionActorRef?: string
  decisionReceiptId?: string
  decidedAt?: string
  createdAt: string
}

export interface ManagedApprovalStore extends ManagedApprovalPublisher {
  get(approvalId: string): Promise<ManagedApprovalRecord | null>
  listForRun(agentRunUid: string, status?: ManagedApprovalRecord['status']): Promise<ManagedApprovalRecord[]>
  recordDecision(input: {
    approvalId: string
    agentRunUid: string
    operationId: string
    inputDigest: string
    attemptGeneration: number
    decision: 'approved' | 'denied'
    actorRef: string
    authorizationReceiptId: string
    decidedAt: string
  }): Promise<ManagedApprovalRecord>
}

const toIso = (value: string | Date): string => (value instanceof Date ? value.toISOString() : value)

const rowToOperationRecord = (row: Selectable<DurableManagedOperations>): ManagedOperationRecord => {
  const responseRef = row.response_ref_json ? checkpointRefSchema.parse(row.response_ref_json) : undefined
  const resultRef = row.result_ref_json ? checkpointRefSchema.parse(row.result_ref_json) : undefined
  const toolCalls = Array.isArray(row.tool_calls_json)
    ? row.tool_calls_json.map((entry) => managedToolCallDescriptorSchema.parse(entry))
    : undefined
  const usage = row.usage_json ? managedTokenUsageSchema.parse(row.usage_json) : undefined
  return {
    agentRunUid: row.agent_run_uid,
    operationId: row.operation_id,
    logicalStepId: row.logical_step_id,
    kind: row.kind === 'tool' ? 'tool' : 'model',
    ...(row.tool_name ? { toolName: row.tool_name } : {}),
    ...(row.effect_class ? { effectClass: effectClassSchema.parse(row.effect_class) } : {}),
    inputDigest: row.input_digest,
    workspaceUid: row.workspace_uid,
    attemptGeneration: row.attempt_generation,
    state: row.state as ManagedOperationState,
    ...(responseRef ? { responseRef } : {}),
    ...(row.decision === 'final' || row.decision === 'tool_calls' ? { decision: row.decision } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    ...(usage ? { usage } : {}),
    ...(resultRef ? { resultRef } : {}),
    ...(row.denied_reason_code === 'approval_denied' ||
    row.denied_reason_code === 'approval_expired' ||
    row.denied_reason_code === 'policy_denied'
      ? { deniedReasonCode: row.denied_reason_code }
      : {}),
    ...(row.unknown_reason_code === 'dispatch_outcome_unknown' ||
    row.unknown_reason_code === 'reconciliation_inconclusive'
      ? { unknownReasonCode: row.unknown_reason_code }
      : {}),
    ...(typeof row.adopted_from_reconciliation === 'boolean'
      ? { adoptedFromReconciliation: row.adopted_from_reconciliation }
      : {}),
  }
}

const rowToApprovalRecord = (row: Selectable<DurableManagedApprovals>): ManagedApprovalRecord => ({
  approvalId: row.approval_id,
  agentRunUid: row.agent_run_uid,
  namespace: row.namespace,
  agentRunName: row.agent_run_name,
  provider: row.provider,
  operationId: row.operation_id,
  logicalStepId: row.logical_step_id,
  toolName: row.tool_name,
  effectClass: effectClassSchema.parse(row.effect_class),
  inputDigest: row.input_digest,
  inputRef: checkpointRefSchema.parse(row.input_ref_json),
  workspaceUid: row.workspace_uid,
  attemptGeneration: row.attempt_generation,
  status: row.status as ManagedApprovalRecord['status'],
  expiresAt: toIso(row.expires_at),
  ...(row.decision_actor_ref ? { decisionActorRef: row.decision_actor_ref } : {}),
  ...(row.decision_receipt_id ? { decisionReceiptId: row.decision_receipt_id } : {}),
  ...(row.decided_at ? { decidedAt: toIso(row.decided_at) } : {}),
  createdAt: toIso(row.created_at),
})

export type PostgresManagedStoreOptions = {
  runMigrations?: boolean
  now?: () => Date
}

/**
 * Durable PostgreSQL-backed ManagedGenerationStore implementing monotonic, CAS-protected
 * attempt generation fencing with idempotent transition replay across lost ACKs.
 */
export const createPostgresManagedGenerationStore = (
  db: Db,
  options: PostgresManagedStoreOptions = {},
): ManagedGenerationStore & {
  initializeGeneration(input: { agentRunUid: string; invocationId: string; generation?: number }): Promise<void>
} => {
  const shouldMigrate = options.runMigrations ?? true
  const now = options.now ?? (() => new Date())
  const ready = async () => {
    if (shouldMigrate) await ensureMigrations(db)
  }

  return {
    initializeGeneration: async ({ agentRunUid, invocationId, generation = 1 }) => {
      await ready()
      await db
        .insertInto('durable_managed_generations')
        .values({
          agent_run_uid: agentRunUid,
          invocation_id: invocationId,
          generation,
          last_transition_id: null,
          updated_at: now().toISOString(),
        })
        .onConflict((oc) => oc.column('agent_run_uid').doNothing())
        .execute()
    },

    getGeneration: async (agentRunUid) => {
      await ready()
      const row = await db
        .selectFrom('durable_managed_generations')
        .selectAll()
        .where('agent_run_uid', '=', agentRunUid)
        .executeTakeFirst()
      if (!row) return null
      return {
        generation: row.generation,
        invocationId: row.invocation_id,
        ...(row.last_transition_id ? { lastTransitionId: row.last_transition_id } : {}),
      }
    },

    advanceGeneration: async ({ agentRunUid, expectedGeneration, nextGeneration, invocationId, transitionId }) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const current = await trx
          .selectFrom('durable_managed_generations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .forUpdate()
          .executeTakeFirst()
        if (!current) {
          if (nextGeneration <= expectedGeneration) return false
          await trx
            .insertInto('durable_managed_generations')
            .values({
              agent_run_uid: agentRunUid,
              invocation_id: invocationId,
              generation: nextGeneration,
              last_transition_id: transitionId,
              updated_at: now().toISOString(),
            })
            .execute()
          return true
        }
        if (
          current.generation === nextGeneration &&
          current.invocation_id === invocationId &&
          current.last_transition_id === transitionId
        ) {
          return true
        }
        if (
          current.generation !== expectedGeneration ||
          current.invocation_id !== invocationId ||
          nextGeneration <= expectedGeneration
        ) {
          return false
        }
        await trx
          .updateTable('durable_managed_generations')
          .set({
            generation: nextGeneration,
            last_transition_id: transitionId,
            updated_at: now().toISOString(),
          })
          .where('agent_run_uid', '=', agentRunUid)
          .execute()
        return true
      })
    },
  }
}

/**
 * Durable PostgreSQL-backed ManagedOperationLedger persisting strictly journal-safe operation
 * metadata, canonical input digests, and opaque checkpoint references.
 */
export const createPostgresManagedOperationLedger = (
  db: Db,
  options: PostgresManagedStoreOptions = {},
): ManagedOperationLedger => {
  const shouldMigrate = options.runMigrations ?? true
  const now = options.now ?? (() => new Date())
  const ready = async () => {
    if (shouldMigrate) await ensureMigrations(db)
  }

  return {
    get: async (agentRunUid, operationId) => {
      await ready()
      const row = await db
        .selectFrom('durable_managed_operations')
        .selectAll()
        .where('agent_run_uid', '=', agentRunUid)
        .where('operation_id', '=', operationId)
        .executeTakeFirst()
      return row ? rowToOperationRecord(row) : null
    },

    reserve: async (input) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const existingRow = await trx
          .selectFrom('durable_managed_operations')
          .selectAll()
          .where('agent_run_uid', '=', input.agentRunUid)
          .where('operation_id', '=', input.operationId)
          .forUpdate()
          .executeTakeFirst()
        if (existingRow) {
          const existing = rowToOperationRecord(existingRow)
          if (
            existing.logicalStepId !== input.logicalStepId ||
            existing.kind !== input.kind ||
            existing.toolName !== input.toolName ||
            existing.effectClass !== input.effectClass ||
            existing.inputDigest !== input.inputDigest
          ) {
            throw new OperationInputConflictError(input.agentRunUid, input.operationId)
          }
          if (existing.state === 'retry_authorized' && existing.attemptGeneration === input.attemptGeneration) {
            const updatedRow = await trx
              .updateTable('durable_managed_operations')
              .set({
                state: 'dispatched',
                updated_at: now().toISOString(),
              })
              .where('agent_run_uid', '=', input.agentRunUid)
              .where('operation_id', '=', input.operationId)
              .returningAll()
              .executeTakeFirstOrThrow()
            return { created: true, record: rowToOperationRecord(updatedRow) }
          }
          return { created: false, record: existing }
        }

        const inserted = await trx
          .insertInto('durable_managed_operations')
          .values({
            agent_run_uid: input.agentRunUid,
            operation_id: input.operationId,
            logical_step_id: input.logicalStepId,
            kind: input.kind,
            tool_name: input.toolName ?? null,
            effect_class: input.effectClass ?? null,
            input_digest: input.inputDigest,
            workspace_uid: input.workspaceUid,
            attempt_generation: input.attemptGeneration,
            state: 'dispatched',
            response_ref_json: null,
            decision: null,
            tool_calls_json: null,
            usage_json: null,
            result_ref_json: null,
            denied_reason_code: null,
            unknown_reason_code: null,
            adopted_from_reconciliation: null,
            updated_at: now().toISOString(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        return { created: true, record: rowToOperationRecord(inserted) }
      })
    },

    markCompleted: async (agentRunUid, operationId, update) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('durable_managed_operations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) {
          throw new Error(`Managed operation ${operationId} for AgentRun ${agentRunUid} was not reserved`)
        }
        const toolCalls: ManagedToolCallDescriptor[] | undefined = update.toolCalls
        const updated = await trx
          .updateTable('durable_managed_operations')
          .set({
            state: 'completed',
            attempt_generation: Math.max(existing.attempt_generation, update.attemptGeneration),
            response_ref_json:
              update.responseRef !== undefined
                ? (update.responseRef as unknown as Record<string, unknown>)
                : existing.response_ref_json,
            decision: update.decision !== undefined ? update.decision : existing.decision,
            tool_calls_json:
              toolCalls !== undefined
                ? (JSON.stringify(toolCalls) as unknown as Record<string, unknown>[])
                : existing.tool_calls_json,
            usage_json:
              update.usage !== undefined ? (update.usage as unknown as Record<string, unknown>) : existing.usage_json,
            result_ref_json:
              update.resultRef !== undefined
                ? (update.resultRef as unknown as Record<string, unknown>)
                : existing.result_ref_json,
            adopted_from_reconciliation:
              update.adoptedFromReconciliation !== undefined
                ? update.adoptedFromReconciliation
                : existing.adopted_from_reconciliation,
            unknown_reason_code: null,
            updated_at: now().toISOString(),
          })
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .returningAll()
          .executeTakeFirstOrThrow()
        return rowToOperationRecord(updated)
      })
    },

    markDenied: async (agentRunUid, operationId, update) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('durable_managed_operations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) {
          throw new Error(`Managed operation ${operationId} for AgentRun ${agentRunUid} was not reserved`)
        }
        const updated = await trx
          .updateTable('durable_managed_operations')
          .set({
            state: 'denied',
            attempt_generation: Math.max(existing.attempt_generation, update.attemptGeneration),
            result_ref_json: update.resultRef as unknown as Record<string, unknown>,
            denied_reason_code: update.deniedReasonCode,
            unknown_reason_code: null,
            updated_at: now().toISOString(),
          })
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .returningAll()
          .executeTakeFirstOrThrow()
        return rowToOperationRecord(updated)
      })
    },

    markUnknownOutcome: async (agentRunUid, operationId, update) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('durable_managed_operations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) {
          throw new Error(`Managed operation ${operationId} for AgentRun ${agentRunUid} was not reserved`)
        }
        const updated = await trx
          .updateTable('durable_managed_operations')
          .set({
            state: 'unknown_outcome',
            attempt_generation: Math.max(existing.attempt_generation, update.attemptGeneration),
            unknown_reason_code: update.unknownReasonCode,
            updated_at: now().toISOString(),
          })
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .returningAll()
          .executeTakeFirstOrThrow()
        return rowToOperationRecord(updated)
      })
    },

    resetForVerifiedNotStartedRetry: async (agentRunUid, operationId, nextAttemptGeneration) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('durable_managed_operations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) {
          throw new Error(`Managed operation ${operationId} for AgentRun ${agentRunUid} was not reserved`)
        }
        if (existing.state === 'retry_authorized' && existing.attempt_generation === nextAttemptGeneration) {
          return rowToOperationRecord(existing)
        }
        if (existing.state !== 'unknown_outcome') {
          throw new Error(`Cannot reset operation ${operationId} in state ${existing.state} for retry`)
        }
        if (nextAttemptGeneration <= existing.attempt_generation) {
          throw new Error('Retry after unknown outcome requires an incremented attemptGeneration')
        }
        const updated = await trx
          .updateTable('durable_managed_operations')
          .set({
            state: 'retry_authorized',
            attempt_generation: nextAttemptGeneration,
            unknown_reason_code: null,
            updated_at: now().toISOString(),
          })
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .returningAll()
          .executeTakeFirstOrThrow()
        return rowToOperationRecord(updated)
      })
    },
  }
}

/**
 * Durable PostgreSQL-backed ManagedApprovalStore implementing ManagedApprovalPublisher
 * plus query/decision recording for operator approval APIs.
 */
export const createPostgresManagedApprovalStore = (
  db: Db,
  options: PostgresManagedStoreOptions = {},
): ManagedApprovalStore => {
  const shouldMigrate = options.runMigrations ?? true
  const now = options.now ?? (() => new Date())
  const ready = async () => {
    if (shouldMigrate) await ensureMigrations(db)
  }

  return {
    publish: async ({ fence, provider, approvalId, call, timeoutMs }) => {
      await ready()
      const createdAt = now()
      const expiresAt = new Date(createdAt.getTime() + timeoutMs)
      await db
        .insertInto('durable_managed_approvals')
        .values({
          approval_id: approvalId,
          agent_run_uid: fence.uid,
          namespace: fence.namespace,
          agent_run_name: fence.name,
          provider,
          operation_id: call.operationId,
          logical_step_id: call.logicalStepId,
          tool_name: call.toolName,
          effect_class: call.effectClass,
          input_digest: call.inputDigest,
          input_ref_json: call.inputRef as unknown as Record<string, unknown>,
          workspace_uid: fence.workspaceUid,
          attempt_generation: fence.attemptGeneration,
          status: 'pending',
          expires_at: expiresAt.toISOString(),
          decision_actor_ref: null,
          decision_receipt_id: null,
          decided_at: null,
          created_at: createdAt.toISOString(),
        })
        .onConflict((oc) => oc.column('approval_id').doNothing())
        .execute()
    },

    get: async (approvalId) => {
      await ready()
      const row = await db
        .selectFrom('durable_managed_approvals')
        .selectAll()
        .where('approval_id', '=', approvalId)
        .executeTakeFirst()
      return row ? rowToApprovalRecord(row) : null
    },

    listForRun: async (agentRunUid, status) => {
      await ready()
      let query = db.selectFrom('durable_managed_approvals').selectAll().where('agent_run_uid', '=', agentRunUid)
      if (status) {
        query = query.where('status', '=', status)
      }
      const rows = await query.orderBy('created_at', 'asc').execute()
      return rows.map(rowToApprovalRecord)
    },

    recordDecision: async (input) => {
      await ready()
      return db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('durable_managed_approvals')
          .selectAll()
          .where('approval_id', '=', input.approvalId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) {
          throw new Error(`Managed approval ${input.approvalId} not found`)
        }
        if (
          existing.agent_run_uid !== input.agentRunUid ||
          existing.operation_id !== input.operationId ||
          existing.input_digest !== input.inputDigest ||
          existing.attempt_generation !== input.attemptGeneration
        ) {
          throw new Error(`Managed approval ${input.approvalId} does not match operation, digest, or generation`)
        }
        if (existing.status !== 'pending') {
          if (existing.status === input.decision && existing.decision_receipt_id === input.authorizationReceiptId) {
            return rowToApprovalRecord(existing)
          }
          throw new Error(`Managed approval ${input.approvalId} already decided as ${existing.status}`)
        }
        const updated = await trx
          .updateTable('durable_managed_approvals')
          .set({
            status: input.decision,
            decision_actor_ref: input.actorRef,
            decision_receipt_id: input.authorizationReceiptId,
            decided_at: input.decidedAt,
          })
          .where('approval_id', '=', input.approvalId)
          .returningAll()
          .executeTakeFirstOrThrow()
        return rowToApprovalRecord(updated)
      })
    },
  }
}

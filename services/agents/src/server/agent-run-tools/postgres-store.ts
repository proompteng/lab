import { randomUUID } from 'node:crypto'

import { type Selectable, sql } from 'kysely'

import type { AgentRunToolOperations, Db } from '../db'
import { ensureMigrations } from '../kysely-migrations'
import {
  AgentRunOperationError,
  effectPoliciesEqual,
  operationEffectPolicySchema,
  opaqueResultRefSchema,
  receiptFenceSchema,
  registeredOperationNameSchema,
  relayReceiptRefSchema,
  shellExecutionReceiptRefSchema,
  toJournalSafeReceipt,
  type OperationReceipt,
  type OperationState,
  type ReceiptFence,
} from './contracts'
import type { OperationReceiptStore } from './store'

export type PostgresOperationReceiptStoreOptions = {
  runMigrations?: boolean
  now?: () => Date
}

type OperationRow = Selectable<AgentRunToolOperations>

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString()

const jsonbParam = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

const rowToReceipt = (row: OperationRow): OperationReceipt =>
  toJournalSafeReceipt({
    receiptId: row.receipt_id,
    agentRunUid: row.agent_run_uid,
    agentRun: row.agent_run,
    namespace: row.namespace,
    logicalStepId: row.logical_step_id,
    operationId: row.operation_id,
    operation: registeredOperationNameSchema.parse(row.operation),
    inputDigest: row.input_digest,
    effectPolicy: operationEffectPolicySchema.parse(row.effect_policy),
    authorityDigest: row.authority_digest,
    fence: receiptFenceSchema.parse(row.fence),
    state: row.state as OperationState,
    attempts: row.attempts,
    resultRef: row.result_ref ? opaqueResultRefSchema.parse(row.result_ref) : null,
    relayReceipt: row.relay_receipt ? relayReceiptRefSchema.parse(row.relay_receipt) : null,
    shellReceipt: row.shell_receipt ? shellExecutionReceiptRefSchema.parse(row.shell_receipt) : null,
    errorCode: row.error_code,
    indeterminateReason: row.indeterminate_reason,
    createdAt: toIso(row.created_at),
    startedAt: row.started_at ? toIso(row.started_at) : null,
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    updatedAt: toIso(row.updated_at),
  })

const assertOrAdvanceFenceTx = async (
  trx: Db,
  agentRunUid: string,
  fence: ReceiptFence,
  advance: boolean,
  timestamp: Date,
): Promise<void> => {
  if (advance) {
    await trx
      .insertInto('agent_run_tool_fences')
      .values({
        agent_run_uid: agentRunUid,
        workspace_uid: fence.workspaceUid,
        attempt_generation: fence.attemptGeneration,
        updated_at: timestamp,
      })
      .onConflict((oc) => oc.column('agent_run_uid').doNothing())
      .execute()
  }

  const query = trx.selectFrom('agent_run_tool_fences').selectAll().where('agent_run_uid', '=', agentRunUid)
  const current = await (advance ? query.forUpdate() : query).executeTakeFirst()
  if (!current) return

  if (current.workspace_uid !== fence.workspaceUid) {
    throw new AgentRunOperationError(
      409,
      'workspace_fenced',
      'Operation workspace UID does not match the AgentRun pinned workspace',
    )
  }
  if (fence.attemptGeneration < current.attempt_generation) {
    throw new AgentRunOperationError(
      409,
      'stale_attempt',
      `Attempt generation ${fence.attemptGeneration} is superseded by ${current.attempt_generation}`,
    )
  }
  if (advance && fence.attemptGeneration > current.attempt_generation) {
    await trx
      .updateTable('agent_run_tool_fences')
      .set({
        attempt_generation: fence.attemptGeneration,
        updated_at: timestamp,
      })
      .where('agent_run_uid', '=', agentRunUid)
      .execute()
  }
}

const mapDatabaseError = (error: unknown): never => {
  if (error instanceof AgentRunOperationError) throw error
  throw new AgentRunOperationError(503, 'storage_unavailable', 'Operation receipt database unavailable', undefined, {
    cause: error,
  })
}

export const createPostgresOperationReceiptStore = (
  db: Db,
  options: PostgresOperationReceiptStoreOptions = {},
): OperationReceiptStore => {
  const shouldMigrate = options.runMigrations ?? true
  const now = options.now ?? (() => new Date())

  const prepare = async () => {
    if (shouldMigrate) {
      await ensureMigrations(db)
    }
  }

  const withPrepared = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      await prepare()
      return await fn()
    } catch (error) {
      return mapDatabaseError(error)
    }
  }

  const lockExistingOrThrow = async (trx: Db, agentRunUid: string, operationId: string): Promise<OperationReceipt> => {
    const row = await trx
      .selectFrom('agent_run_tool_operations')
      .selectAll()
      .where('agent_run_uid', '=', agentRunUid)
      .where('operation_id', '=', operationId)
      .forUpdate()
      .executeTakeFirst()
    if (!row) {
      throw new AgentRunOperationError(404, 'receipt_not_found', 'Operation receipt not found')
    }
    return rowToReceipt(row)
  }

  return {
    assertFence: async (agentRunUid, fence) =>
      withPrepared(async () => {
        await assertOrAdvanceFenceTx(db, agentRunUid, fence, false, now())
      }),

    reserve: async (input) =>
      withPrepared(() =>
        db.transaction().execute(async (trx) => {
          const timestamp = now()
          await assertOrAdvanceFenceTx(trx, input.agentRunUid, input.fence, true, timestamp)

          const receiptId = randomUUID()
          const inserted = await trx
            .insertInto('agent_run_tool_operations')
            .values({
              agent_run_uid: input.agentRunUid,
              operation_id: input.operationId,
              receipt_id: receiptId,
              agent_run: input.agentRun,
              namespace: input.namespace,
              logical_step_id: input.logicalStepId,
              operation: input.operation,
              input_digest: input.inputDigest,
              effect_policy: jsonbParam(input.effectPolicy) as unknown as Record<string, unknown>,
              authority_digest: input.authorityDigest,
              fence: jsonbParam(input.fence) as unknown as Record<string, unknown>,
              state: 'reserved',
              attempts: 0,
              result_ref_id: null,
              result_ref: null,
              relay_receipt: null,
              shell_receipt: null,
              error_code: null,
              indeterminate_reason: null,
              created_at: timestamp,
              started_at: null,
              completed_at: null,
              updated_at: timestamp,
            })
            .onConflict((oc) => oc.columns(['agent_run_uid', 'operation_id']).doNothing())
            .returningAll()
            .executeTakeFirst()

          if (inserted) {
            return { created: true, receipt: rowToReceipt(inserted) }
          }

          const existing = await lockExistingOrThrow(trx, input.agentRunUid, input.operationId)
          if (
            existing.operation !== input.operation ||
            existing.logicalStepId !== input.logicalStepId ||
            existing.inputDigest !== input.inputDigest ||
            !effectPoliciesEqual(existing.effectPolicy, input.effectPolicy)
          ) {
            throw new AgentRunOperationError(
              409,
              'idempotency_conflict',
              'Logical operationId is already bound to a different step, operation, input digest, or effect policy',
              { receipt: toJournalSafeReceipt(existing) },
            )
          }
          return { created: false, receipt: existing }
        }),
      ),

    get: async (agentRunUid, operationId) =>
      withPrepared(async () => {
        const row = await db
          .selectFrom('agent_run_tool_operations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .where('operation_id', '=', operationId)
          .executeTakeFirst()
        return row ? rowToReceipt(row) : null
      }),

    getByResultRef: async (agentRunUid, refId) =>
      withPrepared(async () => {
        const row = await db
          .selectFrom('agent_run_tool_operations')
          .selectAll()
          .where('agent_run_uid', '=', agentRunUid)
          .where('result_ref_id', '=', refId)
          .executeTakeFirst()
        return row ? rowToReceipt(row) : null
      }),

    claim: async (agentRunUid, operationId, fence, options = {}) =>
      withPrepared(() =>
        db.transaction().execute(async (trx) => {
          const timestamp = now()
          await assertOrAdvanceFenceTx(trx, agentRunUid, fence, true, timestamp)
          const existing = await lockExistingOrThrow(trx, agentRunUid, operationId)
          const allowed = new Set<OperationState>(['reserved', ...(options.allowRetryFromStates ?? [])])
          if (!allowed.has(existing.state)) {
            if (existing.state === 'in_flight') {
              throw new AgentRunOperationError(409, 'operation_in_progress', 'Operation is already in flight', {
                receipt: toJournalSafeReceipt(existing),
              })
            }
            throw new AgentRunOperationError(
              409,
              existing.state === 'indeterminate' ? 'indeterminate_outcome' : 'idempotency_conflict',
              `Cannot claim operation in state ${existing.state}`,
              { receipt: toJournalSafeReceipt(existing) },
            )
          }

          const updated = await trx
            .updateTable('agent_run_tool_operations')
            .set({
              fence: jsonbParam(fence) as unknown as Record<string, unknown>,
              state: 'in_flight',
              attempts: existing.attempts + 1,
              started_at: timestamp,
              completed_at: null,
              error_code: null,
              indeterminate_reason: null,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', agentRunUid)
            .where('operation_id', '=', operationId)
            .returningAll()
            .executeTakeFirstOrThrow()

          return rowToReceipt(updated)
        }),
      ),

    updateMetadata: async (agentRunUid, operationId, fence, patch) =>
      withPrepared(() =>
        db.transaction().execute(async (trx) => {
          const timestamp = now()
          await assertOrAdvanceFenceTx(trx, agentRunUid, fence, false, timestamp)
          const existing = await lockExistingOrThrow(trx, agentRunUid, operationId)
          if (existing.fence.attemptGeneration > fence.attemptGeneration) {
            throw new AgentRunOperationError(409, 'stale_attempt', 'Operation is owned by a newer attempt generation')
          }
          if (existing.fence.workspaceUid !== fence.workspaceUid) {
            throw new AgentRunOperationError(409, 'workspace_fenced', 'Operation workspace UID mismatch')
          }
          if (existing.fence.attemptGeneration === fence.attemptGeneration && existing.fence.podUid !== fence.podUid) {
            throw new AgentRunOperationError(409, 'stale_attempt', 'Operation is owned by a different Pod instance')
          }

          const nextRelay = patch.relayReceipt !== undefined ? patch.relayReceipt : existing.relayReceipt
          const nextShell = patch.shellReceipt !== undefined ? patch.shellReceipt : existing.shellReceipt
          const updated = await trx
            .updateTable('agent_run_tool_operations')
            .set({
              fence: jsonbParam(fence) as unknown as Record<string, unknown>,
              relay_receipt: nextRelay ? (jsonbParam(nextRelay) as unknown as Record<string, unknown>) : null,
              shell_receipt: nextShell ? (jsonbParam(nextShell) as unknown as Record<string, unknown>) : null,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', agentRunUid)
            .where('operation_id', '=', operationId)
            .returningAll()
            .executeTakeFirstOrThrow()

          return rowToReceipt(updated)
        }),
      ),

    complete: async (agentRunUid, operationId, fence, update) =>
      withPrepared(() =>
        db.transaction().execute(async (trx) => {
          const timestamp = now()
          await assertOrAdvanceFenceTx(trx, agentRunUid, fence, false, timestamp)
          const existing = await lockExistingOrThrow(trx, agentRunUid, operationId)
          if (existing.fence.workspaceUid !== fence.workspaceUid) {
            throw new AgentRunOperationError(409, 'workspace_fenced', 'Operation workspace UID mismatch')
          }
          if (existing.fence.attemptGeneration > fence.attemptGeneration) {
            throw new AgentRunOperationError(409, 'stale_attempt', 'Operation completion rejected for stale attempt')
          }
          if (existing.fence.attemptGeneration === fence.attemptGeneration && existing.fence.podUid !== fence.podUid) {
            throw new AgentRunOperationError(409, 'stale_attempt', 'Operation completion rejected for replaced Pod')
          }
          if (existing.state === 'cancelled') {
            throw new AgentRunOperationError(409, 'operation_cancelled', 'Cancelled operation cannot complete', {
              receipt: toJournalSafeReceipt(existing),
            })
          }

          const nextResultRef = update.resultRef !== undefined ? update.resultRef : existing.resultRef
          const nextRelay = update.relayReceipt !== undefined ? update.relayReceipt : existing.relayReceipt
          const nextShell = update.shellReceipt !== undefined ? update.shellReceipt : existing.shellReceipt
          const updated = await trx
            .updateTable('agent_run_tool_operations')
            .set({
              fence: jsonbParam(fence) as unknown as Record<string, unknown>,
              state: update.state,
              result_ref_id: nextResultRef?.refId ?? null,
              result_ref: nextResultRef ? (jsonbParam(nextResultRef) as unknown as Record<string, unknown>) : null,
              relay_receipt: nextRelay ? (jsonbParam(nextRelay) as unknown as Record<string, unknown>) : null,
              shell_receipt: nextShell ? (jsonbParam(nextShell) as unknown as Record<string, unknown>) : null,
              error_code: update.errorCode ?? null,
              indeterminate_reason: update.indeterminateReason ?? null,
              completed_at: timestamp,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', agentRunUid)
            .where('operation_id', '=', operationId)
            .returningAll()
            .executeTakeFirstOrThrow()

          return rowToReceipt(updated)
        }),
      ),

    markCancelled: async (agentRunUid, operationId, fence, update) =>
      withPrepared(() =>
        db.transaction().execute(async (trx) => {
          const timestamp = now()
          await assertOrAdvanceFenceTx(trx, agentRunUid, fence, true, timestamp)
          const existing = await lockExistingOrThrow(trx, agentRunUid, operationId)
          if (existing.fence.workspaceUid !== fence.workspaceUid) {
            throw new AgentRunOperationError(409, 'workspace_fenced', 'Operation workspace UID mismatch')
          }
          if (existing.state === 'succeeded' || existing.state === 'failed' || existing.state === 'cancelled') {
            return existing
          }

          const nextShell = update.shellReceipt !== undefined ? update.shellReceipt : existing.shellReceipt
          const updated = await trx
            .updateTable('agent_run_tool_operations')
            .set({
              fence: jsonbParam(fence) as unknown as Record<string, unknown>,
              state: update.state,
              shell_receipt: nextShell ? (jsonbParam(nextShell) as unknown as Record<string, unknown>) : null,
              error_code:
                update.errorCode ?? (update.state === 'cancelled' ? 'operation_cancelled' : 'indeterminate_outcome'),
              indeterminate_reason: update.indeterminateReason ?? null,
              completed_at: timestamp,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', agentRunUid)
            .where('operation_id', '=', operationId)
            .returningAll()
            .executeTakeFirstOrThrow()

          return rowToReceipt(updated)
        }),
      ),
  }
}

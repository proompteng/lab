import { alpacaOrderStatusToContract } from '../../broker/alpaca/wire-adapters'
import { orderObservation } from '../../broker/observations'
import { checkBe30Command } from './be30-postgres'
import { PgClient, PgTypes } from '@effect/sql-pg'
import { Effect, Layer, Option, Result, Schema } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'
import type { Fragment } from 'effect/sql/Statement'
import { JevPurpose } from '../../jev/portfolio'
import { JevExitReason, type JevExitTarget } from '../../jev/exit'
import { recordedExitAuthorization } from '../../db/jev-exit-advice-postgres'
import { onlyOpeningEntryFills } from '../../db/xenon-opening'
import { DecisionDocumentPaths, jsonbValue } from '../../db/jsonb-paths'
import { reconciledXenonEquityPolicyHashes } from '../../jev/protocol-schema'
import { MutationOperation, type CancelReceipt } from '../../broker/alpaca-mutations/model'
import { canonicalHashV1Result } from '../../hash'

import { Authority, KillState, OrderStatus, type Intent, type RiskDecision } from '../contracts'
import { Sha256Schema as Sha256, strictParseOptions } from '../../schemas'
import { parseUtcMillis } from '../../time'
import { protectionWrite, retryWriterAcquisition, WriterFence, WriterFenceError } from '../writer-fence'
import { expiredRiskClockRejection } from '../risk-clock'
import {
  IntentStore,
  IntentStoreError,
  NativeProtectionCancelCommandSchema,
  NativeProtectionCancelReceiptSchema,
  classifyExistingCommit,
  decideIntentInsert,
  decideIntentTransition,
  decideRiskCommit,
  decideRiskTransition,
  decodeAuthorityBindingRows,
  decodeStoredIntentRows,
  deduplicateBatchCommits,
  matchingStoredCommits,
  validateCommitIdentity,
  validateCurrentAuthority,
  validateCurrentClosingAuthority,
  type AuthorityBindingFailure,
  type CommitMaterialFailure,
  type ExistingCommitDisposition,
  type ExistingCommitFailure,
  type IntentCommitEntry,
  type IntentReceipt,
  type IntentStoreService,
  type NativeProtectionCancelCommand,
  type NativeProtectionCancelReceipt,
  type ProtectionCancelAcceptance,
  type ProtectionCancelAdmission,
  type PreparedCommit,
  type StoredIntent,
  type StoredRowsFailure,
  type WriteDispositionFailure,
} from './domain'

const decodeIntentIdResult = Schema.decodeUnknownResult(Sha256, strictParseOptions)
const decodeSha256ArrayResult = Schema.decodeUnknownResult(Schema.Array(Sha256), strictParseOptions)

const exitAdviceAuthorization = (sql: PgClient.PgClient, target: JevExitTarget | undefined) => {
  if (target?.reason !== JevExitReason.JevExitAdvice) return sql`true`
  const trigger = target.evidence.trigger
  if (trigger.reason !== JevExitReason.JevExitAdvice || trigger.advice.decision.subreason === null) return sql`false`
  const facts = canonicalHashV1Result(trigger.advice.facts)
  if (Result.isFailure(facts)) return sql`false`
  return recordedExitAuthorization(sql, {
    ...trigger.advice,
    cycleId: target.cycleId,
    entryDecisionHash: target.entryDecisionHash,
    factsHash: facts.success,
    subreason: trigger.advice.decision.subreason,
  })
}

// Serialize scheduled protection releases per symbol so duplicate concurrent releases
// on the same symbol are rejected while distinct symbols release in parallel.
// The command survives a lost acknowledgement. Its owner can retry, and protective
// stops, hard holding deadlines and mandatory liquidation do not wait behind it.
const scheduledReleaseGuard = (sql: PgClient.PgClient, target: JevExitTarget | undefined) => {
  if (
    target === undefined ||
    !(
      target.reason === JevExitReason.XenonPhaseClose ||
      target.reason === JevExitReason.XenonRebalance ||
      target.reason === JevExitReason.JevExitAdvice ||
      (target.reason === JevExitReason.MaximumHold && target.evidence.maximumHoldExitAt !== undefined)
    )
  )
    return sql`true`
  const targetSymbol = target.symbols[0]
  if (targetSymbol === undefined) return sql`true`
  const symbolHeld = target.evidence.portfolio.brokerState.positions.some(
    (position) => position.symbol === targetSymbol && BigInt(position.quantityAtoms) !== 0n,
  )
  if (!symbolHeld) return sql`true`
  return sql`prior.requested_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM autonomous_cycles active
    JOIN intents sibling USING (account_id, cycle_id)
    JOIN native_protection_cancel_commands command USING (account_id, intent_id)
    WHERE active.account_id = i.account_id AND active.state = 'ACTIVE'
      AND sibling.symbol = ${targetSymbol} AND sibling.intent_id <> i.intent_id
      AND NOT command.reanchor
  )`
}

const nativeProtectionCancelRowSchema = Schema.Struct({
  intent_id: Sha256,
  account_id: Schema.String,
  broker_order_id: Schema.String,
  requested_at: Schema.String,
  exit_target: Schema.NullOr(Schema.Unknown),
  reanchor: Schema.Boolean,
  request_hash: Schema.NullOr(Sha256),
  request_id: Schema.NullOr(Schema.String),
  response_status: Schema.NullOr(Schema.Int),
  response_content_hash: Schema.NullOr(Sha256),
  observed_at: Schema.NullOr(Schema.String),
  routing: Schema.NullOr(Schema.Unknown),
})
const decodeNativeProtectionCancelRow = Schema.decodeUnknownResult(nativeProtectionCancelRowSchema, strictParseOptions)

type NativeProtectionCancelRow = typeof nativeProtectionCancelRowSchema.Type

type NativeProtectionCancelState = {
  readonly command: NativeProtectionCancelCommand
  readonly exitTarget: unknown
  readonly reanchor: boolean
  readonly receipt?: NativeProtectionCancelReceipt
}

const extractExitTargetScope = (
  value: unknown,
): {
  readonly cycleId: string
  readonly entryDecisionHash: string
  readonly sessionDate: string
  readonly symbol: string
} | null => {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  const { cycleId, entryDecisionHash, sessionDate, symbols } = candidate
  if (
    typeof cycleId !== 'string' ||
    typeof entryDecisionHash !== 'string' ||
    typeof sessionDate !== 'string' ||
    !Array.isArray(symbols) ||
    typeof symbols[0] !== 'string'
  ) {
    return null
  }
  return { cycleId, entryDecisionHash, sessionDate, symbol: symbols[0] }
}

export const protectionCancelCommandScopeMatches = (
  stored: { readonly exitTarget: unknown; readonly reanchor: boolean },
  requested: { readonly exitTarget: JevExitTarget | undefined; readonly reanchor: boolean },
): boolean => {
  if (stored.reanchor !== requested.reanchor) return false
  if (requested.reanchor) return stored.exitTarget === null && requested.exitTarget === undefined
  if (requested.exitTarget === undefined) return true
  const storedScope = extractExitTargetScope(stored.exitTarget)
  if (storedScope === null) return false
  return (
    storedScope.cycleId === requested.exitTarget.cycleId &&
    storedScope.entryDecisionHash === requested.exitTarget.entryDecisionHash &&
    storedScope.sessionDate === requested.exitTarget.sessionDate &&
    storedScope.symbol === requested.exitTarget.symbols[0]
  )
}

const storedIntentColumns = (sql: PgClient.PgClient) => sql`
    intent.schema_version,
    intent.intent_id,
    intent.risk_decision_id,
    intent.authority_generation_hash,
    intent.strategy_name,
    intent.cycle_id,
    intent.decision_hash,
    intent.policy_hash,
    intent.account_id,
    intent.client_order_id,
    intent.symbol,
    intent.side,
    intent.order_type,
    intent.time_in_force,
    intent.quantity_atoms::text,
    intent.notional_limit_micros::text,
    intent.limit_price_micros::text,
    intent.protection,
    intent.replan_generation_hash,
    intent.state,
    intent.terminal_outcome,
    intent.state_version::integer,
    to_char(intent.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
    to_char(intent.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
    decision.decision_id,
    decision.input_hash,
    decision.policy_hash AS decision_policy_hash,
    decision.outcome,
    decision.reason_codes,
    to_char(decision.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decided_at,
    to_char(decision.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
`

const selectRows = (sql: PgClient.PgClient, predicate: Fragment) => sql`
  SELECT ${storedIntentColumns(sql)}
  FROM intents AS intent
  LEFT JOIN risk_decisions AS decision ON decision.intent_id = intent.intent_id
  WHERE ${predicate}
`

const storeError = (
  failure: IntentStoreError['failure'],
  operation: IntentStoreError['operation'],
  message: string,
  cause?: unknown,
) => new IntentStoreError({ failure, operation, message, cause })

const renderCommitMaterialFailure = (failure: CommitMaterialFailure): string => {
  switch (failure._tag) {
    case 'IntentDecodeFailed':
      return 'planned intent failed schema decoding'
    case 'RiskDecisionDecodeFailed':
      return 'risk decision failed schema decoding'
    case 'ConstructedIntentDecodeFailed':
      return `constructed ${failure.intentKind} intent failed schema decoding`
    case 'CanonicalizationFailed':
      return `canonical ${failure.material._tag} hashing failed`
    case 'IntentIdentityMismatch':
      return `planned intent ${failure.intentId} does not match its deterministic identity`
    case 'RiskDecisionIdentityMismatch':
      return `risk decision ${failure.decisionId} does not match deterministic identity ${failure.expectedDecisionId}`
    case 'RiskDecisionBindingMismatch':
      return `risk decision is not bound to intent ${failure.intentId} and policy ${failure.policyHash}`
  }
}

const commitMaterialError = (failure: CommitMaterialFailure): IntentStoreError => {
  const kind =
    failure._tag === 'IntentDecodeFailed' ||
    failure._tag === 'RiskDecisionDecodeFailed' ||
    failure._tag === 'ConstructedIntentDecodeFailed'
      ? 'decode'
      : 'invariant'
  return storeError(kind, 'commit', renderCommitMaterialFailure(failure), failure)
}

const existingCommitError = (failure: ExistingCommitFailure): IntentStoreError => {
  switch (failure._tag) {
    case 'CanonicalizationFailed':
      return storeError('invariant', 'commit', `canonical ${failure.material._tag} hashing failed`, failure)
    case 'MultipleIntentConflicts':
      return storeError(
        'conflict',
        'commit',
        `intent uniqueness boundary resolved to ${failure.count} records`,
        failure,
      )
    case 'ImmutableIntentMismatch':
      return storeError(
        'conflict',
        'commit',
        `deterministic intent identity ${failure.intentId} was reused with different content`,
        failure,
      )
    case 'StoredDecisionMismatch':
      return storeError(
        'conflict',
        'commit',
        `stored intent ${failure.intentId} diverges from decision ${failure.decisionId}`,
        failure,
      )
    case 'IncompleteIntentState':
      return storeError('invariant', 'commit', `intent ${failure.intentId} without a decision is not PLANNED`, failure)
  }
}

const authorityError = (failure: AuthorityBindingFailure): IntentStoreError => {
  switch (failure._tag) {
    case 'AuthorityMissing':
      return storeError('invariant', 'commit', 'execution authority is not initialized', failure)
    case 'MultipleAuthorityRows':
      return storeError('invariant', 'commit', 'execution authority singleton returned multiple rows', failure)
    case 'MaximumAuthorityNotGranted':
      return storeError('invariant', 'commit', 'GitOps maximum authority does not permit execution', failure)
    case 'EffectiveAuthorityNotGranted':
      return storeError('invariant', 'commit', 'effective authority does not permit execution', failure)
    case 'AuthorityKillNotClear':
      return storeError('invariant', 'commit', 'execution authority kill is not CLEAR', failure)
    case 'AuthorityGenerationMismatch':
      return storeError('invariant', 'commit', 'intent does not bind the active execution generation', failure)
    case 'AuthorityGenerationHistoryMismatch':
      return storeError(
        'invariant',
        'commit',
        `active execution generation ${failure.generationHash} has mismatched ${failure.field}`,
        failure,
      )
  }
}

const writeDispositionError = (failure: WriteDispositionFailure): IntentStoreError =>
  failure._tag === 'ReturningRowsDecodeFailed'
    ? storeError('decode', 'commit', `${failure.write} RETURNING rows failed schema decoding`, failure)
    : storeError(
        'conflict',
        'commit',
        `${failure.write} did not return the exact expected identity ${failure.expectedId}`,
        failure,
      )

const storedRowsError = (operation: IntentStoreError['operation'], failure: StoredRowsFailure): IntentStoreError => {
  switch (failure._tag) {
    case 'StoredRowsDecodeFailed':
      return storeError('decode', operation, 'stored intent rows failed schema decoding', failure)
    case 'StoredIntentDecodeFailed':
      return storeError('decode', operation, `stored intent ${failure.intentId} failed schema decoding`, failure)
    case 'StoredRiskDecisionDecodeFailed':
      return storeError('decode', operation, `stored decision for ${failure.intentId} failed schema decoding`, failure)
  }
}

const classifyIntentCause = (operation: IntentStoreError['operation'], cause: unknown): IntentStoreError => {
  if (cause instanceof IntentStoreError) return cause
  if (isSqlError(cause)) {
    if (cause.reason._tag === 'UniqueViolation') {
      return storeError('conflict', operation, `intent ${operation} violated a uniqueness boundary`, cause)
    }
    if (cause.reason._tag === 'ConstraintError') {
      return storeError('invariant', operation, `intent ${operation} violated a durable semantic constraint`, cause)
    }
  }
  return storeError('query', operation, `intent ${operation} failed`, cause)
}

const classifyCommitCause = (cause: unknown): IntentStoreError | WriterFenceError =>
  cause instanceof WriterFenceError ? cause : classifyIntentCause('commit', cause)

const runRead = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, IntentStoreError, R> =>
  effect.pipe(Effect.mapError((cause) => classifyIntentCause('read', cause)))

const runCommit = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, IntentStoreError | WriterFenceError, R> =>
  effect.pipe(Effect.mapError(classifyCommitCause))

const runProtectionCancel = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, IntentStoreError | WriterFenceError, R> =>
  effect.pipe(
    Effect.mapError((cause) =>
      cause instanceof WriterFenceError ? cause : classifyIntentCause('protection-cancel', cause),
    ),
  )

const protectionCancelStateQuery = (
  sql: PgClient.PgClient,
  intentId: string,
  brokerOrderId: string,
  requestedAt?: string,
) => sql`
  SELECT
    command.intent_id,
    command.account_id,
    command.broker_order_id,
    to_char(command.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS requested_at,
    command.exit_target,
    command.reanchor,
    receipt.request_hash,
    receipt.request_id,
    receipt.response_status::integer AS response_status,
    receipt.response_content_hash,
    to_char(receipt.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at,
    receipt.routing
  FROM native_protection_cancel_commands AS command
  LEFT JOIN native_protection_cancel_receipts AS receipt
    ON receipt.intent_id = command.intent_id
    AND receipt.broker_order_id = command.broker_order_id
    AND receipt.requested_at = command.requested_at
  WHERE command.intent_id = ${intentId} AND command.broker_order_id = ${brokerOrderId}
    AND (${requestedAt === undefined} OR command.requested_at = ${requestedAt ?? null}::timestamptz)
  ORDER BY command.requested_at DESC
  LIMIT 1
`

const decodeProtectionCancelState = (
  row: NativeProtectionCancelRow,
): Result.Result<NativeProtectionCancelState, IntentStoreError> => {
  const commandResult = Schema.decodeUnknownResult(
    NativeProtectionCancelCommandSchema,
    strictParseOptions,
  )({
    intentId: row.intent_id,
    accountId: row.account_id,
    brokerOrderId: row.broker_order_id,
    requestedAt: row.requested_at,
  })
  if (Result.isFailure(commandResult))
    return Result.fail(
      storeError('decode', 'protection-cancel', 'native protection cancel command is invalid', commandResult.failure),
    )
  const command = commandResult.success
  const receiptValues = [
    row.request_hash,
    row.request_id,
    row.response_status,
    row.response_content_hash,
    row.observed_at,
  ]
  if (receiptValues.every((value) => value === null))
    return Result.succeed({ command, exitTarget: row.exit_target, reanchor: row.reanchor })
  if (receiptValues.some((value) => value === null))
    return Result.fail(storeError('decode', 'protection-cancel', 'native protection cancel receipt is incomplete'))
  const receiptResult = Schema.decodeUnknownResult(
    NativeProtectionCancelReceiptSchema,
    strictParseOptions,
  )({
    command,
    requestHash: row.request_hash,
    evidence: {
      requestId: row.request_id,
      status: row.response_status,
      contentHash: row.response_content_hash,
      observedAt: row.observed_at,
      ...(row.routing === null ? {} : { routing: row.routing }),
    },
  })
  if (Result.isFailure(receiptResult))
    return Result.fail(
      storeError('decode', 'protection-cancel', 'native protection cancel receipt is invalid', receiptResult.failure),
    )
  const expectedRequestHash = protectionCancelRequestHash(command.brokerOrderId)
  if (Result.isFailure(expectedRequestHash)) return Result.fail(expectedRequestHash.failure)
  if (receiptResult.success.requestHash !== expectedRequestHash.success)
    return Result.fail(storeError('conflict', 'protection-cancel', 'native protection cancel request hash mismatch'))
  const expectedContentHash = canonicalHashV1Result(null)
  if (Result.isFailure(expectedContentHash))
    return Result.fail(
      storeError(
        'invariant',
        'protection-cancel',
        'native protection cancel response cannot be hashed',
        expectedContentHash.failure,
      ),
    )
  if (receiptResult.success.evidence.contentHash !== expectedContentHash.success)
    return Result.fail(storeError('conflict', 'protection-cancel', 'native protection cancel response hash mismatch'))
  const observedMs = parseUtcMillis(receiptResult.success.evidence.observedAt)
  const requestedMs = parseUtcMillis(command.requestedAt)
  if (observedMs === undefined || requestedMs === undefined || observedMs < requestedMs)
    return Result.fail(
      storeError('conflict', 'protection-cancel', 'native protection cancel receipt predates its command'),
    )
  return Result.succeed({
    command,
    exitTarget: row.exit_target,
    reanchor: row.reanchor,
    receipt: receiptResult.success,
  })
}

const readLatestProtectionCancel = (
  sql: PgClient.PgClient,
  intentId: string,
  brokerOrderId: string,
  requestedAt?: string,
): Effect.Effect<Option.Option<NativeProtectionCancelState>, IntentStoreError> =>
  protectionCancelStateQuery(sql, intentId, brokerOrderId, requestedAt).pipe(
    Effect.mapError((cause) => classifyIntentCause('protection-cancel', cause)),
    Effect.flatMap((rows) => {
      const row = rows[0]
      if (row === undefined) return Effect.succeed(Option.none())
      return Effect.fromResult(decodeNativeProtectionCancelRow(row)).pipe(
        Effect.mapError((cause) =>
          storeError('decode', 'protection-cancel', 'native protection cancel row is invalid', cause),
        ),
        Effect.flatMap((decoded) =>
          Effect.fromResult(decodeProtectionCancelState(decoded)).pipe(Effect.map(Option.some)),
        ),
      )
    }),
  )

const protectionCancelRequestHash = (brokerOrderId: string): Result.Result<string, IntentStoreError> =>
  Result.mapError(canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId }), (cause) =>
    storeError('invariant', 'protection-cancel', 'native protection cancel request cannot be hashed', cause),
  )

const validateProtectionCancelReceipt = (
  command: NativeProtectionCancelCommand,
  receipt: CancelReceipt,
): Effect.Effect<NativeProtectionCancelReceipt, IntentStoreError> => {
  if (receipt.brokerOrderId !== command.brokerOrderId)
    return Effect.fail(storeError('conflict', 'protection-cancel', 'native protection cancel receipt order mismatch'))
  if (receipt.evidence.status !== 204)
    return Effect.fail(
      storeError('conflict', 'protection-cancel', 'native protection cancel receipt is not an HTTP 204'),
    )
  const expectedHash = protectionCancelRequestHash(command.brokerOrderId)
  if (Result.isFailure(expectedHash)) return Effect.fail(expectedHash.failure)
  if (receipt.requestHash !== expectedHash.success)
    return Effect.fail(storeError('conflict', 'protection-cancel', 'native protection cancel request hash mismatch'))
  const expectedContentHash = canonicalHashV1Result(null)
  if (Result.isFailure(expectedContentHash))
    return Effect.fail(
      storeError(
        'invariant',
        'protection-cancel',
        'native protection cancel response cannot be hashed',
        expectedContentHash.failure,
      ),
    )
  if (receipt.evidence.contentHash !== expectedContentHash.success)
    return Effect.fail(storeError('conflict', 'protection-cancel', 'native protection cancel response hash mismatch'))
  const observedMs = parseUtcMillis(receipt.evidence.observedAt)
  const requestedMs = parseUtcMillis(command.requestedAt)
  if (observedMs === undefined || requestedMs === undefined || observedMs < requestedMs)
    return Effect.fail(
      storeError('conflict', 'protection-cancel', 'native protection cancel receipt predates its command'),
    )
  return Effect.fromResult(
    Schema.decodeUnknownResult(
      NativeProtectionCancelReceiptSchema,
      strictParseOptions,
    )({
      command,
      requestHash: receipt.requestHash,
      evidence: receipt.evidence,
    }),
  ).pipe(
    Effect.mapError((cause) =>
      storeError('decode', 'protection-cancel', 'native protection cancel receipt is invalid', cause),
    ),
  )
}

const protectionCancelReceiptEquivalent = Schema.toEquivalence(NativeProtectionCancelReceiptSchema)

const decodeStoredEffect = (
  operation: IntentStoreError['operation'],
  rows: unknown,
): Effect.Effect<readonly StoredIntent[], IntentStoreError> =>
  Effect.fromResult(decodeStoredIntentRows(rows)).pipe(
    Effect.mapError((failure) => storedRowsError(operation, failure)),
  )

const readById = (
  sql: PgClient.PgClient,
  operation: IntentStoreError['operation'],
  intentId: string,
): Effect.Effect<Option.Option<StoredIntent>, IntentStoreError, never> => {
  const decodedId = Result.mapError(decodeIntentIdResult(intentId), (cause) =>
    storeError('decode', operation, 'invalid intent ID', cause),
  )
  return Effect.fromResult(decodedId).pipe(
    Effect.flatMap((id) =>
      selectRows(sql, sql`intent.intent_id = ${id}`).pipe(
        Effect.mapError((cause) => classifyIntentCause(operation, cause)),
      ),
    ),
    Effect.flatMap((rows) => decodeStoredEffect(operation, rows)),
    Effect.flatMap((records) =>
      records.length <= 1
        ? Effect.succeed(Option.fromNullishOr(records[0]))
        : Effect.fail(storeError('invariant', operation, 'intent ID returned multiple records')),
    ),
  )
}

const readConflicts = (
  sql: PgClient.PgClient,
  intent: Intent,
): Effect.Effect<readonly StoredIntent[], IntentStoreError> =>
  selectRows(
    sql,
    sql`
      intent.intent_id = ${intent.intentId}
      OR (intent.account_id = ${intent.accountId} AND intent.client_order_id = ${intent.clientOrderId})
      OR (
        intent.account_id = ${intent.accountId}
        AND intent.strategy_name = ${intent.strategyName}
        AND intent.cycle_id = ${intent.cycleId}
        AND intent.decision_hash = ${intent.decisionHash}
        AND intent.symbol = ${intent.symbol}
        AND intent.replan_generation_hash IS NOT DISTINCT FROM ${intent.replanGenerationHash ?? null}
      )
    `,
  ).pipe(
    Effect.mapError((cause) => classifyIntentCause('commit', cause)),
    Effect.flatMap((rows) => decodeStoredEffect('commit', rows)),
  )

const readBatchConflicts = (
  sql: PgClient.PgClient,
  entries: readonly PreparedCommit[],
): Effect.Effect<readonly StoredIntent[], IntentStoreError> => {
  const intentIds = entries.map((entry) => entry.intent.intentId)
  const decisionIds = entries.map((entry) => entry.decision.decisionId)
  const conflictKeys = entries.map((entry) => ({
    account_id: entry.intent.accountId,
    client_order_id: entry.intent.clientOrderId,
    strategy_name: entry.intent.strategyName,
    cycle_id: entry.intent.cycleId,
    decision_hash: entry.intent.decisionHash,
    symbol: entry.intent.symbol,
    replan_generation_hash: entry.intent.replanGenerationHash ?? null,
  }))
  const conflictKeysJson = JSON.stringify(conflictKeys)
  return selectRows(
    sql,
    sql`
      intent.intent_id IN (
        SELECT i.intent_id
        FROM intents AS i
        WHERE i.intent_id = ANY(${intentIds}::text[])
        UNION
        SELECT i.intent_id
        FROM jsonb_to_recordset(${conflictKeysJson}::jsonb) AS k(
          account_id text,
          client_order_id text,
          strategy_name text,
          cycle_id text,
          decision_hash text,
          symbol text,
          replan_generation_hash text
        )
        JOIN intents AS i
          ON i.account_id = k.account_id
         AND i.client_order_id = k.client_order_id
        UNION
        SELECT i.intent_id
        FROM jsonb_to_recordset(${conflictKeysJson}::jsonb) AS k(
          account_id text,
          client_order_id text,
          strategy_name text,
          cycle_id text,
          decision_hash text,
          symbol text,
          replan_generation_hash text
        )
        JOIN intents AS i
          ON i.account_id = k.account_id
         AND i.strategy_name = k.strategy_name
         AND i.cycle_id = k.cycle_id
         AND i.decision_hash = k.decision_hash
         AND i.symbol = k.symbol
         AND COALESCE(i.replan_generation_hash, '') = COALESCE(k.replan_generation_hash, '')
        UNION
        SELECT d.intent_id
        FROM risk_decisions AS d
        WHERE d.decision_id = ANY(${decisionIds}::text[])
      )
    `,
  ).pipe(
    Effect.mapError((cause) => classifyIntentCause('commit', cause)),
    Effect.flatMap((rows) => decodeStoredEffect('commit', rows)),
  )
}

const commitAuthorityAndInsert = (
  sql: PgClient.PgClient,
  prepared: PreparedCommit,
  closing: boolean,
  insertIntentRow: boolean,
): Effect.Effect<readonly Record<string, unknown>[], IntentStoreError> => {
  const { intent, decision } = prepared
  return Effect.fromResult(PgTypes.array(decision.reasonCodes, PgTypes.OID.text)).pipe(
    Effect.flatMap(
      (reasonCodes) => sql<Record<string, unknown>>`
        WITH authority_check AS MATERIALIZED (
          SELECT
            authority.maximum,
            authority.effective,
            authority.kill_state,
            authority.generation_hash,
            generation.maximum AS generation_maximum,
            generation.account_id AS generation_account_id,
            generation.risk_policy_hash AS generation_risk_policy_hash,
            generation.strategy_name AS generation_strategy_name
          FROM authority_state AS authority
          LEFT JOIN authority_generations AS generation
            ON generation.generation_hash = authority.generation_hash
          WHERE authority.singleton
          FOR UPDATE OF authority
        ),
        authority_valid AS MATERIALIZED (
          SELECT
            (SELECT count(*) FROM authority_check) = 1
            AND EXISTS (
              SELECT 1
              FROM authority_check AS a
              WHERE a.maximum = ${Authority.Execution}
                AND (
                  CASE WHEN ${closing}::boolean
                    THEN a.kill_state IN (${KillState.Clear}, ${KillState.Active})
                    ELSE a.kill_state = ${KillState.Clear} AND a.effective = ${Authority.Execution}
                  END
                )
                AND a.generation_hash = ${intent.authorityGenerationHash}
                AND a.generation_maximum = ${Authority.Execution}
                AND a.generation_account_id = ${intent.accountId}
                AND a.generation_risk_policy_hash = ${intent.policyHash}
                AND a.generation_strategy_name = ${intent.strategyName}
            ) AS ok
        ),
        inserted_intent AS (
          INSERT INTO intents (
            intent_id,
            schema_version,
            authority_generation_hash,
            strategy_name,
            cycle_id,
            decision_hash,
            policy_hash,
            account_id,
            client_order_id,
            symbol,
            side,
            order_type,
            time_in_force,
            quantity_atoms,
            notional_limit_micros,
            limit_price_micros,
            protection,
            replan_generation_hash,
            state,
            created_at,
            updated_at
          )
          SELECT
            ${intent.intentId},
            ${intent.schemaVersion},
            ${intent.authorityGenerationHash},
            ${intent.strategyName},
            ${intent.cycleId},
            ${intent.decisionHash},
            ${intent.policyHash},
            ${intent.accountId},
            ${intent.clientOrderId},
            ${intent.symbol},
            ${intent.side},
            ${intent.orderType},
            ${intent.timeInForce},
            ${intent.quantityAtoms}::numeric,
            ${intent.notionalLimitMicros}::numeric,
            ${intent.limitPriceMicros}::numeric,
            ${intent.protection === undefined ? null : JSON.stringify(intent.protection)}::jsonb,
            ${intent.replanGenerationHash ?? null}::text,
            ${intent.state},
            ${intent.createdAt}::timestamptz,
            ${intent.createdAt}::timestamptz
          FROM authority_valid
          WHERE authority_valid.ok AND ${insertIntentRow}::boolean
          ON CONFLICT DO NOTHING
          RETURNING intent_id
        ),
        inserted_decision AS (
          INSERT INTO risk_decisions (
            decision_id,
            schema_version,
            input_hash,
            intent_id,
            policy_hash,
            outcome,
            reason_codes,
            decided_at,
            expires_at
          )
          SELECT
            ${decision.decisionId},
            ${decision.schemaVersion},
            ${decision.inputHash},
            ${decision.intentId},
            ${decision.policyHash},
            ${decision.outcome},
            ${reasonCodes},
            ${decision.decidedAt}::timestamptz,
            ${decision.expiresAt}::timestamptz
          FROM authority_valid
          WHERE authority_valid.ok
            AND (NOT ${insertIntentRow}::boolean OR EXISTS (SELECT 1 FROM inserted_intent))
          ON CONFLICT DO NOTHING
          RETURNING decision_id
        )
        SELECT
          a.maximum,
          a.effective,
          a.kill_state,
          a.generation_hash,
          a.generation_maximum,
          a.generation_account_id,
          a.generation_risk_policy_hash,
          a.generation_strategy_name,
          (SELECT intent_id FROM inserted_intent LIMIT 1) AS inserted_intent_id,
          (SELECT decision_id FROM inserted_decision LIMIT 1) AS inserted_decision_id
        FROM authority_check AS a
      `,
    ),
    Effect.mapError((cause) => classifyIntentCause('commit', cause)),
  )
}

interface PendingBatchEntry {
  readonly prepared: PreparedCommit
  readonly needsIntentInsert: boolean
}

const commitBatchAuthorityAndInsert = (
  sql: PgClient.PgClient,
  pendingEntries: readonly PendingBatchEntry[],
): Effect.Effect<readonly Record<string, unknown>[], IntentStoreError> => {
  const batchPayload = pendingEntries.map(({ prepared: { intent, decision }, needsIntentInsert }) => ({
    intent_id: intent.intentId,
    schema_version: intent.schemaVersion,
    authority_generation_hash: intent.authorityGenerationHash,
    strategy_name: intent.strategyName,
    cycle_id: intent.cycleId,
    decision_hash: intent.decisionHash,
    policy_hash: intent.policyHash,
    account_id: intent.accountId,
    client_order_id: intent.clientOrderId,
    symbol: intent.symbol,
    side: intent.side,
    order_type: intent.orderType,
    time_in_force: intent.timeInForce,
    quantity_atoms: intent.quantityAtoms,
    notional_limit_micros: intent.notionalLimitMicros,
    limit_price_micros: intent.limitPriceMicros,
    protection: intent.protection ?? null,
    replan_generation_hash: intent.replanGenerationHash ?? null,
    state: intent.state,
    created_at: intent.createdAt,
    needs_intent_insert: needsIntentInsert,
    decision_id: decision.decisionId,
    decision_schema_version: decision.schemaVersion,
    input_hash: decision.inputHash,
    decision_policy_hash: decision.policyHash,
    outcome: decision.outcome,
    reason_codes: [...decision.reasonCodes],
    decided_at: decision.decidedAt,
    expires_at: decision.expiresAt,
  }))

  return sql<Record<string, unknown>>`
    WITH batch_entries AS MATERIALIZED (
      SELECT *
      FROM jsonb_to_recordset(${JSON.stringify(batchPayload)}::jsonb) AS e(
        intent_id text,
        schema_version text,
        authority_generation_hash text,
        strategy_name text,
        cycle_id text,
        decision_hash text,
        policy_hash text,
        account_id text,
        client_order_id text,
        symbol text,
        side text,
        order_type text,
        time_in_force text,
        quantity_atoms text,
        notional_limit_micros text,
        limit_price_micros text,
        protection jsonb,
        replan_generation_hash text,
        state text,
        created_at text,
        needs_intent_insert boolean,
        decision_id text,
        decision_schema_version text,
        input_hash text,
        decision_policy_hash text,
        outcome text,
        reason_codes text[],
        decided_at text,
        expires_at text
      )
    ),
    authority_check AS MATERIALIZED (
      SELECT
        authority.maximum,
        authority.effective,
        authority.kill_state,
        authority.generation_hash,
        generation.maximum AS generation_maximum,
        generation.account_id AS generation_account_id,
        generation.risk_policy_hash AS generation_risk_policy_hash,
        generation.strategy_name AS generation_strategy_name
      FROM authority_state AS authority
      LEFT JOIN authority_generations AS generation
        ON generation.generation_hash = authority.generation_hash
      WHERE authority.singleton
      FOR UPDATE OF authority
    ),
    authority_valid AS MATERIALIZED (
      SELECT
        (SELECT count(*) FROM authority_check) = 1
        AND NOT EXISTS (
          SELECT 1
          FROM batch_entries AS e
          WHERE NOT EXISTS (
            SELECT 1
            FROM authority_check AS a
            WHERE a.maximum = ${Authority.Execution}
              AND a.kill_state = ${KillState.Clear}
              AND a.effective = ${Authority.Execution}
              AND a.generation_hash = e.authority_generation_hash
              AND a.generation_maximum = ${Authority.Execution}
              AND a.generation_account_id = e.account_id
              AND a.generation_risk_policy_hash = e.policy_hash
              AND a.generation_strategy_name = e.strategy_name
          )
        ) AS ok
    ),
    inserted_intents AS (
      INSERT INTO intents (
        intent_id,
        schema_version,
        authority_generation_hash,
        strategy_name,
        cycle_id,
        decision_hash,
        policy_hash,
        account_id,
        client_order_id,
        symbol,
        side,
        order_type,
        time_in_force,
        quantity_atoms,
        notional_limit_micros,
        limit_price_micros,
        protection,
        replan_generation_hash,
        state,
        created_at,
        updated_at
      )
      SELECT
        e.intent_id,
        e.schema_version,
        e.authority_generation_hash,
        e.strategy_name,
        e.cycle_id,
        e.decision_hash,
        e.policy_hash,
        e.account_id,
        e.client_order_id,
        e.symbol,
        e.side,
        e.order_type,
        e.time_in_force,
        e.quantity_atoms::numeric,
        e.notional_limit_micros::numeric,
        e.limit_price_micros::numeric,
        e.protection,
        e.replan_generation_hash,
        e.state,
        e.created_at::timestamptz,
        e.created_at::timestamptz
      FROM batch_entries AS e
      CROSS JOIN authority_valid AS v
      WHERE v.ok AND e.needs_intent_insert
      ON CONFLICT DO NOTHING
      RETURNING intent_id
    ),
    inserted_decisions AS (
      INSERT INTO risk_decisions (
        decision_id,
        schema_version,
        input_hash,
        intent_id,
        policy_hash,
        outcome,
        reason_codes,
        decided_at,
        expires_at
      )
      SELECT
        e.decision_id,
        e.decision_schema_version,
        e.input_hash,
        e.intent_id,
        e.decision_policy_hash,
        e.outcome,
        e.reason_codes,
        e.decided_at::timestamptz,
        e.expires_at::timestamptz
      FROM batch_entries AS e
      CROSS JOIN authority_valid AS v
      WHERE v.ok
        AND (
          NOT e.needs_intent_insert
          OR EXISTS (SELECT 1 FROM inserted_intents AS ii WHERE ii.intent_id = e.intent_id)
        )
      ON CONFLICT DO NOTHING
      RETURNING decision_id
    )
    SELECT
      a.maximum,
      a.effective,
      a.kill_state,
      a.generation_hash,
      a.generation_maximum,
      a.generation_account_id,
      a.generation_risk_policy_hash,
      a.generation_strategy_name,
      COALESCE((SELECT array_agg(intent_id) FROM inserted_intents), ARRAY[]::text[]) AS inserted_intent_ids,
      COALESCE((SELECT array_agg(decision_id) FROM inserted_decisions), ARRAY[]::text[]) AS inserted_decision_ids
    FROM authority_check AS a
  `.pipe(Effect.mapError((cause) => classifyIntentCause('commit', cause)))
}

const transitionAndReadIntent = (sql: PgClient.PgClient, intent: Intent, decision: RiskDecision) => {
  const next = decideRiskTransition(intent, decision)
  if (next === undefined)
    return Effect.fail(storeError('invariant', 'commit', 'only a planned intent can accept a risk decision'))
  return sql<Record<string, unknown>>`
    UPDATE intents AS intent
    SET
      risk_decision_id = ${decision.decisionId},
      state = ${next.state},
      terminal_outcome = ${next.terminalOutcome},
      state_version = intent.state_version + 1,
      updated_at = CASE
        WHEN ${decision.decidedAt}::timestamptz = intent.created_at
          THEN intent.created_at + interval '1 millisecond'
        ELSE ${decision.decidedAt}::timestamptz
      END
    FROM risk_decisions AS decision
    WHERE intent.intent_id = ${intent.intentId}
      AND intent.state = ${intent.state}
      AND decision.decision_id = ${decision.decisionId}
      AND decision.intent_id = intent.intent_id
    RETURNING ${storedIntentColumns(sql)}
  `.pipe(
    Effect.mapError((cause) => {
      const expired = expiredRiskClockRejection(cause, {
        intentId: intent.intentId,
        decisionId: decision.decisionId,
        decidedAt: decision.decidedAt,
        expiresAt: decision.expiresAt,
      })
      return expired === undefined
        ? classifyIntentCause('commit', cause)
        : storeError('invariant', 'commit', 'risk decision expired before its intent transition', expired)
    }),
  )
}

const transitionAndReadBatch = (
  sql: PgClient.PgClient,
  entries: readonly PreparedCommit[],
): Effect.Effect<readonly Record<string, unknown>[], IntentStoreError> => {
  const transitionPayload: Array<{
    readonly intent_id: string
    readonly expected_state: string
    readonly decision_id: string
    readonly next_state: string
    readonly terminal_outcome: string | null
    readonly decided_at: string
  }> = []

  for (const { intent, decision } of entries) {
    const next = decideRiskTransition(intent, decision)
    if (next === undefined)
      return Effect.fail(storeError('invariant', 'commit', 'only a planned intent can accept a risk decision'))
    transitionPayload.push({
      intent_id: intent.intentId,
      expected_state: intent.state,
      decision_id: decision.decisionId,
      next_state: next.state,
      terminal_outcome: next.terminalOutcome,
      decided_at: decision.decidedAt,
    })
  }

  return sql<Record<string, unknown>>`
    UPDATE intents AS intent
    SET
      risk_decision_id = t.decision_id,
      state = t.next_state,
      terminal_outcome = t.terminal_outcome,
      state_version = intent.state_version + 1,
      updated_at = CASE
        WHEN t.decided_at::timestamptz = intent.created_at
          THEN intent.created_at + interval '1 millisecond'
        ELSE t.decided_at::timestamptz
      END
    FROM jsonb_to_recordset(${JSON.stringify(transitionPayload)}::jsonb) AS t(
      intent_id text,
      expected_state text,
      decision_id text,
      next_state text,
      terminal_outcome text,
      decided_at text
    )
    JOIN risk_decisions AS decision
      ON decision.decision_id = t.decision_id
     AND decision.intent_id = t.intent_id
    WHERE intent.intent_id = t.intent_id
      AND intent.state = t.expected_state
    RETURNING ${storedIntentColumns(sql)}
  `.pipe(
    Effect.mapError((cause) => {
      for (const { intent, decision } of entries) {
        const expired = expiredRiskClockRejection(cause, {
          intentId: intent.intentId,
          decisionId: decision.decisionId,
          decidedAt: decision.decidedAt,
          expiresAt: decision.expiresAt,
        })
        if (expired !== undefined) {
          return storeError('invariant', 'commit', 'risk decision expired before its intent transition', expired)
        }
      }
      return classifyIntentCause('commit', cause)
    }),
  )
}

type ResolvedIntent = { readonly _tag: 'Replay'; readonly receipt: IntentReceipt } | { readonly _tag: 'Pending' }

const resolveDisposition = (
  disposition: ExistingCommitDisposition,
): Effect.Effect<ResolvedIntent, IntentStoreError> => {
  if (disposition._tag === 'ExactReplay') {
    return Effect.succeed({ _tag: 'Replay', receipt: disposition.receipt })
  }
  if (disposition._tag === 'CompleteIntent') {
    return Effect.succeed({ _tag: 'Pending' })
  }
  return Effect.fail(storeError('conflict', 'commit', 'inserted intent cannot be read back'))
}

const reclassifyAfterInsert = (
  sql: PgClient.PgClient,
  prepared: PreparedCommit,
): Effect.Effect<ResolvedIntent, IntentStoreError> =>
  readConflicts(sql, prepared.intent).pipe(
    Effect.flatMap((records) =>
      Effect.fromResult(classifyExistingCommit(records, prepared)).pipe(Effect.mapError(existingCommitError)),
    ),
    Effect.flatMap(resolveDisposition),
  )

const completeAfterAuthorityAndInsert = (
  sql: PgClient.PgClient,
  prepared: PreparedCommit,
  closing: boolean,
  insertIntentRow: boolean,
): Effect.Effect<IntentReceipt, IntentStoreError> =>
  Effect.gen(function* () {
    const cteRows = yield* commitAuthorityAndInsert(sql, prepared, closing, insertIntentRow)
    const authorityRawRows = cteRows.map(
      ({ inserted_intent_id: _i, inserted_decision_id: _d, ...authority }) => authority,
    )
    const authorityRows = yield* Effect.fromResult(decodeAuthorityBindingRows(authorityRawRows)).pipe(
      Effect.mapError((failure) =>
        storeError('decode', 'commit', 'authority binding rows failed schema decoding', failure),
      ),
    )
    yield* Effect.fromResult(
      closing
        ? validateCurrentClosingAuthority(authorityRows, prepared.intent)
        : validateCurrentAuthority(authorityRows, prepared.intent),
    ).pipe(Effect.mapError(authorityError))

    const first = cteRows[0]
    if (first === undefined) {
      return yield* storeError('invariant', 'commit', 'execution authority is not initialized')
    }

    if (insertIntentRow) {
      const insertedIntentRows =
        first['inserted_intent_id'] === null ? [] : [{ intent_id: first['inserted_intent_id'] }]
      const inserted = yield* Effect.fromResult(decideIntentInsert(insertedIntentRows, prepared.intent.intentId)).pipe(
        Effect.mapError(writeDispositionError),
      )
      if (inserted._tag === 'IntentInsertConflict') {
        const resolved = yield* reclassifyAfterInsert(sql, prepared)
        if (resolved._tag === 'Replay') return resolved.receipt
        return yield* completeAfterAuthorityAndInsert(sql, prepared, closing, false)
      }
    }

    const insertedDecisionRows =
      first['inserted_decision_id'] === null ? [] : [{ decision_id: first['inserted_decision_id'] }]
    yield* Effect.fromResult(decideRiskCommit(insertedDecisionRows, prepared.decision.decisionId)).pipe(
      Effect.mapError(writeDispositionError),
    )

    const transitionRows = yield* transitionAndReadIntent(sql, prepared.intent, prepared.decision)
    yield* Effect.fromResult(
      decideIntentTransition(
        transitionRows.map((row) => ({ intent_id: row['intent_id'] })),
        prepared.intent.intentId,
      ),
    ).pipe(Effect.mapError(writeDispositionError))
    const records = yield* decodeStoredEffect('commit', transitionRows)
    const verified = yield* Effect.fromResult(classifyExistingCommit(records, prepared)).pipe(
      Effect.mapError(existingCommitError),
    )
    if (verified._tag !== 'ExactReplay') {
      return yield* storeError('invariant', 'commit', 'committed intent readback is incomplete')
    }
    return { record: verified.receipt.record, deduplicated: false }
  })

const commitTransaction = (
  sql: PgClient.PgClient,
  prepared: PreparedCommit,
  closing = false,
): Effect.Effect<IntentReceipt, IntentStoreError> =>
  Effect.gen(function* () {
    const records = yield* readConflicts(sql, prepared.intent)
    const disposition = yield* Effect.fromResult(classifyExistingCommit(records, prepared)).pipe(
      Effect.mapError(existingCommitError),
    )
    if (disposition._tag === 'ExactReplay') {
      return disposition.receipt
    }
    return yield* completeAfterAuthorityAndInsert(sql, prepared, closing, disposition._tag === 'InsertIntent')
  })

const validateBatchCommitIdentities = (
  entries: readonly IntentCommitEntry[],
): Result.Result<readonly PreparedCommit[], CommitMaterialFailure> => {
  const prepared: PreparedCommit[] = []
  for (const entry of entries) {
    const validated = validateCommitIdentity(entry.intent, entry.decision)
    if (Result.isFailure(validated)) return Result.fail(validated.failure)
    prepared.push(validated.success)
  }
  return Result.succeed(prepared)
}

const commitBatchTransaction = (
  sql: PgClient.PgClient,
  prepared: readonly PreparedCommit[],
): Effect.Effect<readonly IntentReceipt[], IntentStoreError> =>
  Effect.gen(function* () {
    const deduplicated = yield* Effect.fromResult(deduplicateBatchCommits(prepared)).pipe(
      Effect.mapError(existingCommitError),
    )
    const { unique, slots } = deduplicated
    if (unique.length === 1 && unique[0] !== undefined) {
      const receipt = yield* commitTransaction(sql, unique[0], false)
      return slots.map((slot) => (slot.duplicateInBatch ? { record: receipt.record, deduplicated: true } : receipt))
    }

    const existingRecords = yield* readBatchConflicts(sql, unique)
    const receiptsByIntentId = new Map<string, IntentReceipt>()
    const pendingEntries: PendingBatchEntry[] = []

    for (const item of unique) {
      const matched = matchingStoredCommits(existingRecords, item)
      const disposition = yield* Effect.fromResult(classifyExistingCommit(matched, item)).pipe(
        Effect.mapError(existingCommitError),
      )
      if (disposition._tag === 'ExactReplay') {
        receiptsByIntentId.set(item.intent.intentId, disposition.receipt)
      } else {
        pendingEntries.push({ prepared: item, needsIntentInsert: disposition._tag === 'InsertIntent' })
      }
    }

    if (pendingEntries.length > 0) {
      const cteRows = yield* commitBatchAuthorityAndInsert(sql, pendingEntries)
      const authorityRawRows = cteRows.map(
        ({ inserted_intent_ids: _i, inserted_decision_ids: _d, ...authority }) => authority,
      )
      const authorityRows = yield* Effect.fromResult(decodeAuthorityBindingRows(authorityRawRows)).pipe(
        Effect.mapError((failure) =>
          storeError('decode', 'commit', 'authority binding rows failed schema decoding', failure),
        ),
      )
      for (const entry of pendingEntries) {
        yield* Effect.fromResult(validateCurrentAuthority(authorityRows, entry.prepared.intent)).pipe(
          Effect.mapError(authorityError),
        )
      }

      const first = cteRows[0]
      if (first === undefined) {
        return yield* storeError('invariant', 'commit', 'execution authority is not initialized')
      }
      const insertedIntentIds = yield* Effect.fromResult(decodeSha256ArrayResult(first['inserted_intent_ids'])).pipe(
        Effect.mapError((cause) =>
          storeError('decode', 'commit', 'intent RETURNING rows failed schema decoding', cause),
        ),
      )
      const insertedDecisionIds = yield* Effect.fromResult(
        decodeSha256ArrayResult(first['inserted_decision_ids']),
      ).pipe(
        Effect.mapError((cause) =>
          storeError('decode', 'commit', 'decision RETURNING rows failed schema decoding', cause),
        ),
      )

      const insertedIntentSet = new Set(insertedIntentIds)
      const insertedDecisionSet = new Set(insertedDecisionIds)
      const expectedIntentInsertIds = new Set(
        pendingEntries.filter((entry) => entry.needsIntentInsert).map((entry) => entry.prepared.intent.intentId),
      )
      if (
        insertedIntentSet.size !== insertedIntentIds.length ||
        insertedIntentIds.some((id) => !expectedIntentInsertIds.has(id))
      ) {
        return yield* storeError('conflict', 'commit', 'intent batch insert returned unexpected identities')
      }
      const expectedDecisionInsertIds = new Set(pendingEntries.map((entry) => entry.prepared.decision.decisionId))
      if (
        insertedDecisionSet.size !== insertedDecisionIds.length ||
        insertedDecisionIds.some((id) => !expectedDecisionInsertIds.has(id))
      ) {
        return yield* storeError('conflict', 'commit', 'decision batch insert returned unexpected identities')
      }

      const entriesToTransition: PreparedCommit[] = []
      const decisionMissingAfterConflict: PreparedCommit[] = []

      for (const entry of pendingEntries) {
        if (entry.needsIntentInsert) {
          const inserted = yield* Effect.fromResult(
            decideIntentInsert(
              insertedIntentSet.has(entry.prepared.intent.intentId)
                ? [{ intent_id: entry.prepared.intent.intentId }]
                : [],
              entry.prepared.intent.intentId,
            ),
          ).pipe(Effect.mapError(writeDispositionError))
          if (inserted._tag === 'IntentInsertConflict') {
            const resolved = yield* reclassifyAfterInsert(sql, entry.prepared)
            if (resolved._tag === 'Replay') {
              receiptsByIntentId.set(entry.prepared.intent.intentId, resolved.receipt)
              continue
            }
            decisionMissingAfterConflict.push(entry.prepared)
            entriesToTransition.push(entry.prepared)
            continue
          }
        }
        yield* Effect.fromResult(
          decideRiskCommit(
            insertedDecisionSet.has(entry.prepared.decision.decisionId)
              ? [{ decision_id: entry.prepared.decision.decisionId }]
              : [],
            entry.prepared.decision.decisionId,
          ),
        ).pipe(Effect.mapError(writeDispositionError))
        entriesToTransition.push(entry.prepared)
      }

      if (decisionMissingAfterConflict.length > 0) {
        const retryRows = yield* commitBatchAuthorityAndInsert(
          sql,
          decisionMissingAfterConflict.map((item) => ({ prepared: item, needsIntentInsert: false })),
        )
        const retryFirst = retryRows[0]
        if (retryFirst === undefined) {
          return yield* storeError('invariant', 'commit', 'execution authority is not initialized')
        }
        const retryDecisionIds = yield* Effect.fromResult(
          decodeSha256ArrayResult(retryFirst['inserted_decision_ids']),
        ).pipe(
          Effect.mapError((cause) =>
            storeError('decode', 'commit', 'decision RETURNING rows failed schema decoding', cause),
          ),
        )
        const retryDecisionSet = new Set(retryDecisionIds)
        for (const item of decisionMissingAfterConflict) {
          yield* Effect.fromResult(
            decideRiskCommit(
              retryDecisionSet.has(item.decision.decisionId) ? [{ decision_id: item.decision.decisionId }] : [],
              item.decision.decisionId,
            ),
          ).pipe(Effect.mapError(writeDispositionError))
        }
      }

      if (entriesToTransition.length > 0) {
        const transitionRows = yield* transitionAndReadBatch(sql, entriesToTransition)
        for (const item of entriesToTransition) {
          const matchedTransitionRows = transitionRows
            .filter((row) => row['intent_id'] === item.intent.intentId)
            .map((row) => ({ intent_id: row['intent_id'] }))
          yield* Effect.fromResult(decideIntentTransition(matchedTransitionRows, item.intent.intentId)).pipe(
            Effect.mapError(writeDispositionError),
          )
        }
        if (transitionRows.length !== entriesToTransition.length) {
          return yield* storeError(
            'conflict',
            'commit',
            `transition batch returned ${transitionRows.length} rows for ${entriesToTransition.length} intents`,
          )
        }
        const records = yield* decodeStoredEffect('commit', transitionRows)
        const recordByIntentId = new Map<string, StoredIntent>()
        for (const record of records) {
          if (recordByIntentId.has(record.intent.intentId)) {
            return yield* storeError('conflict', 'commit', 'transition batch returned duplicate intent identities')
          }
          recordByIntentId.set(record.intent.intentId, record)
        }
        for (const item of entriesToTransition) {
          const record = recordByIntentId.get(item.intent.intentId)
          if (record === undefined) {
            return yield* storeError('invariant', 'commit', 'committed intent readback is incomplete')
          }
          const verified = yield* Effect.fromResult(classifyExistingCommit([record], item)).pipe(
            Effect.mapError(existingCommitError),
          )
          if (verified._tag !== 'ExactReplay') {
            return yield* storeError('invariant', 'commit', 'committed intent readback is incomplete')
          }
          receiptsByIntentId.set(item.intent.intentId, { record: verified.receipt.record, deduplicated: false })
        }
      }
    }

    const result: IntentReceipt[] = []
    for (const slot of slots) {
      const item = unique[slot.uniqueIndex]
      const receipt = item === undefined ? undefined : receiptsByIntentId.get(item.intent.intentId)
      if (receipt === undefined) {
        return yield* storeError('invariant', 'commit', 'committed batch intent receipt is missing')
      }
      result.push(slot.duplicateInBatch ? { record: receipt.record, deduplicated: true } : receipt)
    }
    return result
  })

const makeStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const fence = yield* WriterFence
  return {
    commit: (intent, decision) =>
      runCommit(
        Effect.fromResult(validateCommitIdentity(intent, decision)).pipe(
          Effect.mapError(commitMaterialError),
          Effect.flatMap((prepared) => fence.transaction(commitTransaction(sql, prepared))),
        ),
      ),
    commitBatch: (entries) => {
      if (entries.length === 0) return Effect.succeed([])
      return runCommit(
        Effect.fromResult(validateBatchCommitIdentities(entries)).pipe(
          Effect.mapError(commitMaterialError),
          Effect.flatMap((prepared) =>
            prepared.length === 1 && prepared[0] !== undefined
              ? fence.transaction(commitTransaction(sql, prepared[0])).pipe(Effect.map((receipt) => [receipt]))
              : fence.transaction(commitBatchTransaction(sql, prepared)),
          ),
        ),
      )
    },
    commitClosing: (intent, decision) =>
      runCommit(
        Effect.fromResult(validateCommitIdentity(intent, decision)).pipe(
          Effect.mapError(commitMaterialError),
          Effect.flatMap((prepared) =>
            retryWriterAcquisition(fence, commitTransaction(sql, prepared, true), {
              stage: 'bayn.execution.close-contention-backoff',
              mapFenceError: (error) => error,
            }),
          ),
        ),
      ),
    read: (intentId) => runRead(readById(sql, 'read', intentId)),
    protectionForCycle: (cycleId) =>
      runRead(
        selectRows(sql, sql`intent.cycle_id = ${cycleId} AND intent.protection IS NOT NULL`).pipe(
          Effect.flatMap((rows) => decodeStoredEffect('read', rows)),
        ),
      ),
    transmitBe30: (command, transmit) =>
      Effect.gen(function* () {
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
          return yield* storeError('invariant', 'commit', 'BE30 must commit independently before broker routing')
        if (!(yield* runCommit(fence.transaction(checkBe30Command(sql, command, 'Reserve'))))) return
        // Reserve durably before I/O; recheck the same authority and cut under the final writer lock.
        return yield* fence.transaction(
          Effect.gen(function* () {
            if (!(yield* runCommit(checkBe30Command(sql, command, 'Transmit')))) return
            return yield* transmit
          }),
        )
      }),
    beginProtectionCancel: (intentId, brokerOrderId, observedAt, exitTarget, reanchor = false, retry) =>
      runProtectionCancel(
        protectionWrite(
          fence,
          Effect.gen(function* () {
            const portfolio = exitTarget?.evidence.portfolio
            const unmatched = exitTarget?.reason === JevExitReason.XenonUnmatchedOpening
            const openingGuard =
              unmatched && portfolio?.purpose === JevPurpose.Manage && portfolio.xenonOpeningEntryOnly === true
                ? onlyOpeningEntryFills(sql, portfolio)
                : undefined
            // Only raw partially_filled is affirmative. pending_cancel normalizes to the same inventory state.
            const read = retry?.read
            const decoded =
              read !== undefined &&
              alpacaOrderStatusToContract(read.value.status) === OrderStatus.PartiallyFilled &&
              read.evidence.status === 200
                ? orderObservation(read.value, read.evidence, intentId)
                : undefined
            const working =
              decoded !== undefined && Result.isSuccess(decoded) && decoded.success._tag === 'Order'
                ? decoded.success
                : undefined
            const rows = yield* sql<{ readonly parent_broker_order_id: string | null; readonly inserted: boolean }>`
        WITH locked_intent AS MATERIALIZED (
          SELECT intent_id, account_id FROM intents WHERE intent_id = ${intentId} FOR UPDATE
        ), admission_clock AS MATERIALIZED (
          -- The account clock includes measured replay work. Lock acquisition precedes this sample.
          SELECT intent_id, execution_account_commit_now(account_id) AS admitted_at FROM locked_intent
        ), eligible AS MATERIALIZED (
        SELECT i.intent_id, i.account_id, latest.broker_order_id, latest.parent_broker_order_id, latest.content_hash,
          latest.observed_at, clock.admitted_at,
          CASE WHEN latest.filled_quantity_atoms > 0 THEN prior.requested_at END AS verify_after
        FROM intents i JOIN admission_clock clock USING (intent_id) JOIN LATERAL (
          SELECT o.broker_order_id, o.side, o.status, o.parent_broker_order_id,
            o.filled_quantity_atoms, e.occurred_at, e.observed_at, e.content_hash
          FROM orders o JOIN broker_events e USING (event_id)
          WHERE o.intent_id = i.intent_id AND o.broker_order_id = ${brokerOrderId}
          ORDER BY e.source_sequence DESC LIMIT 1
        ) latest ON true
        JOIN LATERAL (
          SELECT count(*) AS attempts, max(c.requested_at) AS requested_at, count(r.requested_at) AS receipts
          FROM native_protection_cancel_commands c
          LEFT JOIN native_protection_cancel_receipts r USING (intent_id, account_id, broker_order_id, requested_at)
          WHERE c.broker_order_id = latest.broker_order_id
        ) prior ON true
        WHERE i.intent_id = ${intentId} AND i.protection IS NOT NULL
          AND ${openingGuard ?? sql`${!unmatched}`}
          AND (${scheduledReleaseGuard(sql, exitTarget)})
          AND (${exitAdviceAuthorization(sql, exitTarget)})
          AND ${observedAt}::timestamptz <= clock.admitted_at
          AND latest.observed_at <= clock.admitted_at
          AND latest.side = CASE
            WHEN i.protection ->> '_tag' IN ('EquityShortBracket','EquityShortOco','EquityShortStopLimit') THEN 'BUY'
            WHEN i.protection ->> '_tag' IN ('Bracket','Oco','StopLimit') THEN 'SELL'
          END
          AND (${exitTarget === undefined} OR (i.cycle_id = ${exitTarget?.cycleId ?? null}
            AND (
              EXISTS (
                SELECT 1 FROM execution_shadow_decision_metadata m
                WHERE m.cycle_id = i.cycle_id
                  AND m.decision_hash = ${exitTarget?.entryDecisionHash ?? null}
                  AND m.metadata_version >= 2
                  AND (${!unmatched} OR m.strategy_observation_equity_policy_hash = ANY(${reconciledXenonEquityPolicyHashes}::text[]))
                  AND m.strategy_exit_policy = ${portfolio?.purpose === JevPurpose.Manage ? JSON.stringify(portfolio.exitPolicy) : null}::jsonb
                  AND m.strategy_feature_flags
                      IS NOT DISTINCT FROM ${portfolio?.purpose === JevPurpose.Manage && portfolio.entryFeatureFlags !== undefined ? JSON.stringify(portfolio.entryFeatureFlags) : null}::jsonb
              )
              OR (
                NOT EXISTS (
                  SELECT 1 FROM execution_shadow_decision_metadata m
                  WHERE m.cycle_id = i.cycle_id
                    AND m.decision_hash = ${exitTarget?.entryDecisionHash ?? null}
                    AND m.metadata_version >= 2
                )
                AND EXISTS (
                  SELECT 1 FROM autonomous_cycle_shadow_decisions d
                  WHERE d.cycle_id = i.cycle_id
                    AND d.decision_hash = ${exitTarget?.entryDecisionHash ?? null}
                    AND (${!unmatched} OR cycle_decision_document(d.document) #>> '{strategyDecision,evidence,observation,protocol,equityPolicyHash}' = ANY(${reconciledXenonEquityPolicyHashes}::text[]))
                    AND d.document #> '{strategyDecision,exitPolicy}' = ${portfolio?.purpose === JevPurpose.Manage ? JSON.stringify(portfolio.exitPolicy) : null}::jsonb
                    AND ${jsonbValue('d.document', DecisionDocumentPaths.strategyFeatureFlags)}
                        IS NOT DISTINCT FROM ${portfolio?.purpose === JevPurpose.Manage && portfolio.entryFeatureFlags !== undefined ? JSON.stringify(portfolio.entryFeatureFlags) : null}::jsonb
                )
              )
            )
            AND i.account_id = ${exitTarget?.evidence.portfolio.brokerState.account.accountId ?? null}
            AND i.symbol = ${exitTarget?.symbols[0] ?? null}
            AND ${exitTarget?.observedAt ?? observedAt}::timestamptz <= ${observedAt}::timestamptz
            AND clock.admitted_at < ${exitTarget?.commitDeadlineAt ?? observedAt}::timestamptz))
          AND (NOT ${reanchor} OR (${exitTarget === undefined}
            AND i.state = 'TERMINAL' AND i.protection ->> '_tag' IN ('Bracket','EquityShortBracket')
            AND latest.parent_broker_order_id IS NOT NULL AND (
              EXISTS (
                SELECT 1 FROM execution_shadow_decision_metadata m
                WHERE m.cycle_id = i.cycle_id
                  AND m.metadata_version >= 2
                  AND m.ordered_intent_ids ? i.intent_id
                  AND (m.strategy_decision_schema_version = 'bayn.intraday-alpha-target.v3'
                    OR (m.strategy_decision_schema_version = 'bayn.intraday-alpha-target.v4'
                      AND m.strategy_decision_phase = 'NOISE_AREA_TREND'))
              )
              OR (
                NOT EXISTS (
                  SELECT 1 FROM execution_shadow_decision_metadata m
                  WHERE m.cycle_id = i.cycle_id
                    AND m.metadata_version >= 2
                )
                AND EXISTS (
                  SELECT 1 FROM autonomous_cycle_shadow_decisions d
                  WHERE d.cycle_id = i.cycle_id
                    AND d.document -> 'orderedIntentIds' ? i.intent_id
                    AND (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v3'
                      OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v4'
                        AND d.document #>> '{strategyDecision,phase}' = 'NOISE_AREA_TREND'))
                )
              )
            )))
          AND latest.status IN ('NEW','PENDING','PARTIALLY_FILLED')
          AND (prior.requested_at IS NULL OR prior.requested_at <= clock.admitted_at - interval '5 seconds')
          AND CASE WHEN latest.filled_quantity_atoms > 0 THEN
            -- Both event clocks are truncated to milliseconds. The source digest retains the full provider timestamp.
            latest.status = 'PARTIALLY_FILLED' AND latest.occurred_at <= latest.observed_at
              AND prior.attempts < 2 AND prior.receipts = 0
            ELSE prior.requested_at IS NULL OR prior.requested_at <= latest.observed_at END
        ), recorded AS (
          INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
          SELECT intent_id, account_id, broker_order_id, date_trunc('milliseconds', admitted_at),
            ${exitTarget === undefined ? null : JSON.stringify(exitTarget)}::jsonb, ${reanchor}
          FROM eligible
          WHERE (verify_after IS NULL AND ${retry === undefined})
             OR (verify_after = ${retry?.requestedAt ?? null}::timestamptz
               AND EXISTS (
                 SELECT 1 FROM native_protection_cancel_commands prior_cmd
                 WHERE prior_cmd.intent_id = eligible.intent_id
                   AND prior_cmd.broker_order_id = eligible.broker_order_id
                   AND prior_cmd.requested_at = verify_after
                   AND prior_cmd.reanchor = ${reanchor}
                   AND (
                     CASE
                       WHEN ${reanchor} THEN prior_cmd.exit_target IS NULL AND ${exitTarget === undefined}
                       WHEN ${exitTarget === undefined} THEN true
                       ELSE prior_cmd.exit_target IS NOT NULL
                         AND prior_cmd.exit_target ->> 'cycleId' = ${exitTarget?.cycleId ?? null}
                         AND prior_cmd.exit_target ->> 'entryDecisionHash' = ${exitTarget?.entryDecisionHash ?? null}
                         AND prior_cmd.exit_target ->> 'sessionDate' = ${exitTarget?.sessionDate ?? null}
                         AND prior_cmd.exit_target -> 'symbols' ->> 0 = ${exitTarget?.symbols[0] ?? null}
                     END
                   )
               )
               AND content_hash = ${working?.contentHash ?? null}
               AND ${working?.observedAt ?? null}::timestamptz >= greatest(verify_after + interval '5 seconds', observed_at, ${retry?.startedAt ?? observedAt}::timestamptz)
               AND admitted_at >= ${working?.observedAt ?? null}::timestamptz
               AND admitted_at < ${working?.observedAt ?? null}::timestamptz + interval '5 seconds')
          RETURNING broker_order_id
        )
        SELECT eligible.parent_broker_order_id, recorded.broker_order_id IS NOT NULL AS inserted
        FROM eligible LEFT JOIN recorded USING (broker_order_id)
      `
            if (rows.length > 1)
              return yield* storeError(
                'invariant',
                'protection-cancel',
                'multiple native protection cancel commands inserted',
              )
            const state = yield* readLatestProtectionCancel(sql, intentId, brokerOrderId)
            return Option.match(state, {
              onNone: () => ({ _tag: 'NotEligible' }) as const,
              onSome: (current) => {
                if (current.receipt !== undefined) {
                  return { _tag: 'Accepted', receipt: current.receipt } as const
                }
                if (rows[0]?.inserted === true) {
                  return { _tag: 'New', command: current.command } as const
                }
                if (!protectionCancelCommandScopeMatches(current, { exitTarget, reanchor })) {
                  return { _tag: 'NotEligible' } as const
                }
                return {
                  _tag: 'PendingUnknown',
                  command: current.command,
                  ...(retry === undefined && rows[0] !== undefined
                    ? { verifyWorkingOrder: { parentBrokerOrderId: rows[0].parent_broker_order_id } }
                    : {}),
                } as const
              },
            }) satisfies ProtectionCancelAdmission
          }),
        ),
      ),
    recordProtectionCancelAccepted: (
      command,
      receipt,
    ): Effect.Effect<ProtectionCancelAcceptance, IntentStoreError | WriterFenceError> => {
      return validateProtectionCancelReceipt(command, receipt).pipe(
        Effect.flatMap((accepted) => {
          const write: Effect.Effect<ProtectionCancelAcceptance, IntentStoreError | WriterFenceError> =
            runProtectionCancel(
              protectionWrite(
                fence,
                Effect.gen(function* () {
                  yield* sql`
                  INSERT INTO native_protection_cancel_receipts (
                    intent_id, account_id, broker_order_id, requested_at,
                    request_hash, request_id, response_status, response_content_hash, routing, observed_at
                  )
                  SELECT
                    command.intent_id,
                    command.account_id,
                    command.broker_order_id,
                    command.requested_at,
                    ${accepted.requestHash},
                    ${accepted.evidence.requestId},
                    ${accepted.evidence.status},
                    ${accepted.evidence.contentHash},
                    ${accepted.evidence.routing === undefined ? null : JSON.stringify(accepted.evidence.routing)}::jsonb,
                    ${accepted.evidence.observedAt}::timestamptz
                  FROM native_protection_cancel_commands AS command
                  WHERE command.intent_id = ${accepted.command.intentId}
                    AND command.account_id = ${accepted.command.accountId}
                    AND command.broker_order_id = ${accepted.command.brokerOrderId}
                    AND command.requested_at = ${accepted.command.requestedAt}::timestamptz
                  ON CONFLICT (intent_id, broker_order_id, requested_at) DO NOTHING
                `
                  const state = yield* readLatestProtectionCancel(
                    sql,
                    accepted.command.intentId,
                    accepted.command.brokerOrderId,
                    accepted.command.requestedAt,
                  )
                  if (Option.isNone(state))
                    return yield* storeError(
                      'conflict',
                      'protection-cancel',
                      'native protection cancel command is missing',
                    )
                  if (state.value.receipt === undefined)
                    return yield* storeError(
                      'conflict',
                      'protection-cancel',
                      'native protection cancel receipt was not persisted',
                    )
                  if (!protectionCancelReceiptEquivalent(state.value.receipt, accepted))
                    return yield* storeError(
                      'conflict',
                      'protection-cancel',
                      'native protection cancel receipt conflicts with durable evidence',
                    )
                  return state.value.receipt
                }),
                'PersistReceipt',
              ),
            ).pipe(Effect.map((persisted) => ({ _tag: 'Accepted', receipt: persisted }) as const))
          return write.pipe(
            Effect.catch(
              (
                failure: IntentStoreError | WriterFenceError,
              ): Effect.Effect<ProtectionCancelAcceptance, IntentStoreError | WriterFenceError> => {
                if (failure instanceof IntentStoreError && failure.failure !== 'query') return Effect.fail(failure)
                return readLatestProtectionCancel(
                  sql,
                  command.intentId,
                  command.brokerOrderId,
                  command.requestedAt,
                ).pipe(
                  Effect.mapError((reconciliationFailure) =>
                    reconciliationFailure.failure === 'query' ? failure : reconciliationFailure,
                  ),
                  Effect.flatMap(
                    (state): Effect.Effect<ProtectionCancelAcceptance, IntentStoreError | WriterFenceError> => {
                      if (Option.isNone(state)) return Effect.succeed({ _tag: 'PendingUnknown', command } as const)
                      const durableReceipt = state.value.receipt
                      if (durableReceipt === undefined)
                        return Effect.succeed({ _tag: 'PendingUnknown', command } as const)
                      return validateProtectionCancelReceipt(command, {
                        requestHash: durableReceipt.requestHash,
                        brokerOrderId: durableReceipt.command.brokerOrderId,
                        evidence: durableReceipt.evidence,
                      }).pipe(
                        Effect.flatMap((validatedState) =>
                          protectionCancelReceiptEquivalent(accepted, {
                            command,
                            requestHash: validatedState.requestHash,
                            evidence: validatedState.evidence,
                          })
                            ? Effect.succeed({ _tag: 'Accepted', receipt: durableReceipt } as const)
                            : Effect.fail(
                                storeError(
                                  'conflict',
                                  'protection-cancel',
                                  'native protection cancel receipt conflicts with the broker evidence',
                                ),
                              ),
                        ),
                      )
                    },
                  ),
                )
              },
            ),
          )
        }),
      )
    },
  } satisfies IntentStoreService
})

export const IntentStoreLive = Layer.effect(IntentStore, makeStore)

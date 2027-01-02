import { PgClient } from '@effect/sql-pg'
import { Duration, Effect, Layer, Option, Result, Schema } from 'effect'

import { operationalError } from '../errors'
import { KillState } from '../execution/contracts'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import {
  computeJevExitAdviceSnapshotId,
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JevExitAdviceEvaluationReceiptSchema,
  JevExitAdviceEvaluationRequestSchema,
  JevExitAdviceFactsSchema,
  jevExitAdvicePolicyHash,
  JevExitAdviceStore,
  SetupExitAdviceFactsSchema,
  type JevExitAdviceExecutionClaim,
  type JevExitAdviceExecutionFence,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceRecordedExit,
  type JevExitAdviceRecordedExitActionStatus,
  type JevExitAdviceRecordedFacts,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import {
  deriveJevExitConsultationOutcome,
  deriveJevHttpStatusRow,
  summarizeJevConsultations,
  summarizeJevHttpStatusByPurpose,
  type JevConsultationOutcomeRecord,
  type JevConsultationSummary,
  type JevHttpStatusByPurposeSummary,
  type JevHttpStatusRow,
} from '../jev/exit-advice-reporting'
import { JevResolutionSchema } from '../jev/resolution'
import {
  NonNegativeIntegerSchema,
  Sha256Schema,
  UtcDatabaseInstantSchema,
  isUtcInstant,
  strictParseOptions,
} from '../schemas'
import { parseUtcMillis } from '../time'

const EXIT_ADVICE_STATEMENT_TIMEOUT_MS = 5_000
const EXIT_ADVICE_LOCK_TIMEOUT_MS = 2_000
const EXIT_ADVICE_STATEMENT_TIMEOUT = `${EXIT_ADVICE_STATEMENT_TIMEOUT_MS}ms`
const EXIT_ADVICE_LOCK_TIMEOUT = `${EXIT_ADVICE_LOCK_TIMEOUT_MS}ms`
const MAX_TRACKED_POSITION_HISTORIES = 256

const PendingExitDetailRowSchema = Schema.Struct({
  evaluationCount: NonNegativeIntegerSchema,
  latestCheckpointMinuteEndAt: Schema.NullOr(UtcDatabaseInstantSchema),
  unrecordedClaimExpiresAt: Schema.NullOr(UtcDatabaseInstantSchema),
  pendingCheckpointMinuteEndAt: Schema.NullOr(UtcDatabaseInstantSchema),
  pendingRequest: Schema.NullOr(Schema.Unknown),
  pendingReceipt: Schema.NullOr(Schema.Unknown),
  pendingContextSnapshotId: Schema.NullOr(Schema.String),
  pendingFacts: Schema.NullOr(Schema.Unknown),
  pendingFactsHash: Schema.NullOr(Schema.String),
  pendingPolicyHash: Schema.NullOr(Schema.String),
  pendingSubreason: Schema.NullOr(Schema.Literals(['FAILED_THESIS', 'PROTECT_WINNER'])),
  pendingHasClosingIntent: Schema.NullOr(Schema.Boolean),
  pendingHasAcceptedCancel: Schema.NullOr(Schema.Boolean),
})
const decodePendingExitDetailRows = Schema.decodeUnknownEffect(
  Schema.Tuple([PendingExitDetailRowSchema]),
  strictParseOptions,
)
const decodeRequestResult = Schema.decodeUnknownResult(JevExitAdviceEvaluationRequestSchema, strictParseOptions)
const decodeReceiptResult = Schema.decodeUnknownResult(JevExitAdviceEvaluationReceiptSchema, strictParseOptions)
const decodeFactsResult = Schema.decodeUnknownResult(JevExitAdviceFactsSchema, strictParseOptions)
const decodeSetupFactsResult = Schema.decodeUnknownResult(SetupExitAdviceFactsSchema, strictParseOptions)
const decodeResolutionResult = Schema.decodeUnknownResult(JevResolutionSchema, strictParseOptions)

const decodeExitAdviceFactsForPolicy = (
  facts: unknown,
  policyHash: string,
  expectedSymbol: string,
): Result.Result<JevExitAdviceRecordedFacts, unknown> => {
  if (policyHash === jevExitAdvicePolicyHash) {
    return decodeFactsResult(facts)
  }
  return decodeSetupFactsResult(facts).pipe(
    Result.flatMap((decoded) =>
      decoded['symbol'] === expectedSymbol
        ? Result.succeed(decoded)
        : Result.fail(validationError('Setup exit advice facts symbol does not match request symbol')),
    ),
  )
}

interface ExitAdviceValidationError {
  readonly _tag: 'ExitAdviceValidationError'
  readonly message: string
  readonly cause?: unknown
}

const validationError = (message: string, cause?: unknown): ExitAdviceValidationError => ({
  _tag: 'ExitAdviceValidationError',
  message,
  ...(cause === undefined ? {} : { cause }),
})

const isValidationError = (cause: unknown): cause is ExitAdviceValidationError =>
  typeof cause === 'object' && cause !== null && '_tag' in cause && cause._tag === 'ExitAdviceValidationError'

const persistError = (cause: unknown) =>
  operationalError({
    component: 'database',
    operation: 'jev-exit-advice',
    message: isValidationError(cause) ? cause.message : 'Jev exit advice evidence could not be durably persisted',
    cause,
  })

const positionKey = (cycleId: string, entryDecisionHash: string, symbol: string): string =>
  `${cycleId}:${entryDecisionHash}:${symbol}`

const maxInstant = (left: string | null, right: string | null): string | null => {
  if (left === null) return right
  if (right === null) return left
  return left >= right ? left : right
}

const boundedTimeouts = (timeoutMs?: number) => {
  if (timeoutMs === undefined) {
    return {
      totalTimeoutMs: undefined,
      statementTimeoutMs: EXIT_ADVICE_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: EXIT_ADVICE_LOCK_TIMEOUT_MS,
    }
  }
  const bounded = Math.max(1, Math.floor(timeoutMs))
  return {
    totalTimeoutMs: bounded,
    statementTimeoutMs: Math.min(EXIT_ADVICE_STATEMENT_TIMEOUT_MS, bounded),
    lockTimeoutMs: Math.min(EXIT_ADVICE_LOCK_TIMEOUT_MS, bounded),
  }
}

const parseValidUtcInstantOrNull = (value: unknown): string | null | undefined => {
  if (value === null) return null
  if (typeof value === 'string' && isUtcInstant(value)) return value
  return undefined
}

const isSafeNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const parseSummaryRow = (rows: ReadonlyArray<Record<string, unknown>>) => {
  if (rows.length !== 1) return Effect.fail(validationError('Invalid exit advice position summary row'))
  const row = rows[0]!
  const evaluationCount = row['evaluationCount']
  const latestCheckpointMinuteEndAt = parseValidUtcInstantOrNull(row['latestCheckpointMinuteEndAt'])
  if (!isSafeNonNegativeInt(evaluationCount) || latestCheckpointMinuteEndAt === undefined) {
    return Effect.fail(validationError('Invalid exit advice position summary row'))
  }
  return Effect.succeed({
    evaluationCount,
    latestCheckpointMinuteEndAt,
  })
}

const parseProbeRow = (rows: ReadonlyArray<Record<string, unknown>>) => {
  if (rows.length !== 1) return Effect.fail(validationError('Invalid exit advice position history probe row'))
  const row = rows[0]!
  const evaluationCount = row['evaluationCount']
  const latestCheckpointMinuteEndAt = parseValidUtcInstantOrNull(row['latestCheckpointMinuteEndAt'])
  const hasUnrecorded = row['hasUnrecorded']
  const hasExit = row['hasExit']
  if (
    !isSafeNonNegativeInt(evaluationCount) ||
    latestCheckpointMinuteEndAt === undefined ||
    (hasUnrecorded !== null && typeof hasUnrecorded !== 'boolean') ||
    (hasExit !== null && typeof hasExit !== 'boolean')
  ) {
    return Effect.fail(validationError('Invalid exit advice position history probe row'))
  }
  return Effect.succeed({
    evaluationCount,
    latestCheckpointMinuteEndAt,
    hasUnrecorded: hasUnrecorded === true,
    hasExit: hasExit === true,
  })
}

const parseUnrecordedExpiryRow = (rows: ReadonlyArray<Record<string, unknown>>) => {
  if (rows.length !== 1) return Effect.fail(validationError('Invalid exit advice unrecorded claim expiry row'))
  const row = rows[0]!
  const evaluationCount = row['evaluationCount']
  const latestCheckpointMinuteEndAt = parseValidUtcInstantOrNull(row['latestCheckpointMinuteEndAt'])
  const hasExit = row['hasExit']
  const unrecordedClaimExpiresAt = parseValidUtcInstantOrNull(row['unrecordedClaimExpiresAt'])
  if (
    !isSafeNonNegativeInt(evaluationCount) ||
    latestCheckpointMinuteEndAt === undefined ||
    typeof hasExit !== 'boolean' ||
    unrecordedClaimExpiresAt === undefined
  ) {
    return Effect.fail(validationError('Invalid exit advice unrecorded claim expiry row'))
  }
  return Effect.succeed({
    evaluationCount,
    latestCheckpointMinuteEndAt,
    hasExit,
    unrecordedClaimExpiresAt,
  })
}

const setTxTimeouts = (
  sql: PgClient.PgClient,
  timeouts: { readonly statementTimeoutMs: number; readonly lockTimeoutMs: number },
) =>
  sql`SELECT set_config('statement_timeout', ${`${timeouts.statementTimeoutMs}ms`}, true), set_config('lock_timeout', ${`${timeouts.lockTimeoutMs}ms`}, true)`

const setReadTxTimeout = (sql: PgClient.PgClient, statementTimeoutMs: number) =>
  statementTimeoutMs >= EXIT_ADVICE_STATEMENT_TIMEOUT_MS
    ? sql`SET LOCAL statement_timeout = '5000ms'`
    : sql`SELECT set_config('statement_timeout', ${`${statementTimeoutMs}ms`}, true)`

const withOptionalTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  totalTimeoutMs: number | undefined,
  message: string,
) =>
  totalTimeoutMs === undefined
    ? effect
    : effect.pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(totalTimeoutMs),
          orElse: () => Effect.fail(persistError(message)),
        }),
      )

const resolveActionStatus = (
  hasClosingIntent: boolean | null,
  hasAcceptedCancel: boolean | null,
): JevExitAdviceRecordedExitActionStatus => {
  if (hasClosingIntent === true) return 'CLOSING_INTENT_COMMITTED'
  if (hasAcceptedCancel === true) return 'PROTECTION_CANCEL_ACCEPTED'
  return 'PENDING'
}

const decodePendingExit = (
  row: typeof PendingExitDetailRowSchema.Type,
  entryDecisionHash: string,
): JevExitAdviceRecordedExit | undefined => {
  if (
    row.pendingCheckpointMinuteEndAt === null ||
    row.pendingRequest === null ||
    row.pendingReceipt === null ||
    row.pendingFacts === null ||
    row.pendingFactsHash === null ||
    row.pendingPolicyHash === null ||
    row.pendingSubreason === null
  ) {
    return undefined
  }
  const request = decodeRequestResult(row.pendingRequest)
  const receipt = decodeReceiptResult(row.pendingReceipt)
  if (Result.isFailure(request) || Result.isFailure(receipt)) {
    return undefined
  }
  const facts = decodeExitAdviceFactsForPolicy(row.pendingFacts, row.pendingPolicyHash, request.success.symbol)
  if (Result.isFailure(facts)) {
    return undefined
  }
  if (receipt.success.outcome.status !== 'RECEIVED') return undefined
  const computedFactsHash = canonicalHashV1Result(facts.success)
  if (Result.isFailure(computedFactsHash) || computedFactsHash.success !== row.pendingFactsHash) {
    return undefined
  }
  return {
    request: request.success,
    receipt: receipt.success,
    entryDecisionHash,
    checkpointMinuteEndAt: row.pendingCheckpointMinuteEndAt,
    contextSnapshotId: row.pendingContextSnapshotId,
    facts: facts.success,
    factsHash: row.pendingFactsHash,
    policyHash: row.pendingPolicyHash,
    subreason: row.pendingSubreason,
    actionStatus: resolveActionStatus(row.pendingHasClosingIntent, row.pendingHasAcceptedCancel),
  }
}

interface CachedPositionHistory {
  readonly evaluationCount: number
  readonly latestCheckpointMinuteEndAt: string | null
  readonly pendingExitExpiresAt: string | null
  readonly unrecordedClaimExpiresAt: string | null
}

const hasActivePendingOrUnrecorded = (cached: CachedPositionHistory, observedAt: string | undefined): boolean => {
  if (cached.unrecordedClaimExpiresAt !== null) {
    if (observedAt === undefined || cached.unrecordedClaimExpiresAt > observedAt) return true
  }
  if (cached.pendingExitExpiresAt !== null) {
    if (observedAt === undefined || cached.pendingExitExpiresAt > observedAt) return true
  }
  return false
}

export const recordedExitAuthorization = (
  sql: PgClient.PgClient,
  binding: {
    readonly cycleId: string
    readonly authorityGenerationHash: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly checkpointMinuteEndAt: string
    readonly requestId: string
    readonly receiptHash: string
    readonly factsHash: string
    readonly policyHash: string
    readonly subreason: string
  },
) => sql`EXISTS (
  SELECT 1 FROM jev_exit_advice_claims claim
  JOIN jev_exit_advice_evaluations decision USING (request_id)
  JOIN jev_evaluation_requests request USING (request_id)
  JOIN jev_evaluation_receipts receipt USING (request_id)
  JOIN jev_evaluation_resolutions resolution USING (request_id,receipt_hash)
  WHERE claim.request_id=${binding.requestId}
    AND claim.cycle_id=${binding.cycleId} AND request.cycle_id=claim.cycle_id
    AND claim.symbol=${binding.symbol} AND request.symbol=claim.symbol
    AND claim.entry_decision_hash=${binding.entryDecisionHash}
    AND claim.checkpoint_minute_end_at=${binding.checkpointMinuteEndAt}::timestamptz
    AND request.authority_generation_hash=${binding.authorityGenerationHash}
    AND decision.action='EXIT' AND decision.subreason=${binding.subreason}
    AND decision.facts_hash=${binding.factsHash} AND decision.policy_hash=${binding.policyHash}
    AND receipt.receipt_hash=${binding.receiptHash} AND receipt.payload #>> '{outcome,status}'='RECEIVED'
    AND resolution.payload->>'status'='RECORDED'
)`

const ClaimedExitAdviceRowSchema = Schema.Struct({
  entryDecisionHash: Sha256Schema,
  checkpointMinuteEndAt: UtcDatabaseInstantSchema,
  request: JevExitAdviceEvaluationRequestSchema,
  action: Schema.NullOr(Schema.Literals(['HOLD', 'EXIT'])),
  subreason: Schema.NullOr(Schema.Literals(['FAILED_THESIS', 'PROTECT_WINNER'])),
  receiptHash: Schema.NullOr(Sha256Schema),
  completedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  outcomeStatus: Schema.NullOr(Schema.Literals(['RECEIVED', 'FAILED'])),
})
const decodeClaimedExitAdviceRows = Schema.decodeUnknownEffect(
  Schema.Array(ClaimedExitAdviceRowSchema).check(Schema.isMaxLength(1)),
  strictParseOptions,
)

const FenceStatusRowSchema = Schema.Struct({
  controllerMatches: Schema.Boolean,
  authorityMatches: Schema.Boolean,
})
const decodeFenceStatusRows = Schema.decodeUnknownEffect(Schema.Tuple([FenceStatusRowSchema]), strictParseOptions)

/** Verify the controller epoch and authority generation remain active before spending a paid exit-advice call. */
export const verifyExitAdviceExecutionFence = (
  sql: PgClient.PgClient,
  scope: {
    readonly controllerKey: string
    readonly planHash: string
    readonly epoch: number
    readonly authorityGenerationHash: string
  },
) =>
  sql`
    SELECT
      EXISTS (
        SELECT 1
        FROM execution_controller_status AS controller
        WHERE controller.controller_key = ${scope.controllerKey}
          AND controller.plan_hash = ${scope.planHash}
          AND controller.active = TRUE
          AND controller.epoch = ${scope.epoch}
      ) AS "controllerMatches",
      EXISTS (
        SELECT 1
        FROM authority_state AS authority
        WHERE authority.singleton
          AND authority.generation_hash = ${scope.authorityGenerationHash}
          AND authority.kill_state = ${KillState.Clear}
          AND authority.effective = authority.maximum
      ) AS "authorityMatches"
  `.pipe(
    Effect.flatMap(decodeFenceStatusRows),
    Effect.map(([row]) => {
      if (!row.controllerMatches) return 'STALE_EPOCH' as const
      if (!row.authorityMatches) return 'STALE_AUTHORITY' as const
      return 'ACTIVE' as const
    }),
    Effect.mapError(persistError),
  )

export const makeJevExitAdviceStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const historyCache = new Map<string, CachedPositionHistory>()

  const rememberHistory = (
    key: string,
    next: {
      readonly evaluationCount: number
      readonly latestCheckpointMinuteEndAt: string | null
      readonly pendingExitExpiresAt?: string | null
      readonly unrecordedClaimExpiresAt?: string | null
    },
  ): void => {
    const existing = historyCache.get(key)
    const merged: CachedPositionHistory =
      existing === undefined
        ? {
            evaluationCount: next.evaluationCount,
            latestCheckpointMinuteEndAt: next.latestCheckpointMinuteEndAt,
            pendingExitExpiresAt: next.pendingExitExpiresAt ?? null,
            unrecordedClaimExpiresAt: next.unrecordedClaimExpiresAt ?? null,
          }
        : {
            evaluationCount: Math.max(existing.evaluationCount, next.evaluationCount),
            latestCheckpointMinuteEndAt: maxInstant(
              existing.latestCheckpointMinuteEndAt,
              next.latestCheckpointMinuteEndAt,
            ),
            pendingExitExpiresAt:
              next.pendingExitExpiresAt === undefined ? existing.pendingExitExpiresAt : next.pendingExitExpiresAt,
            unrecordedClaimExpiresAt:
              next.unrecordedClaimExpiresAt === undefined
                ? existing.unrecordedClaimExpiresAt
                : next.unrecordedClaimExpiresAt,
          }
    if (existing !== undefined) {
      historyCache.delete(key)
    } else if (historyCache.size >= MAX_TRACKED_POSITION_HISTORIES) {
      const oldest = historyCache.keys().next()
      if (oldest.done !== true) historyCache.delete(oldest.value)
    }
    historyCache.set(key, merged)
  }

  const requireAutocommit = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* Effect.fail(
        validationError('Jev exit advice must commit independently before inference or exit dispatch'),
      )
    }
  })

  const readPositionSummaryTx = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
  }): Effect.Effect<JevExitAdvicePositionHistory, ReturnType<typeof persistError>> =>
    sql`
      SELECT count(*)::integer AS "evaluationCount",
        to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "latestCheckpointMinuteEndAt"
      FROM jev_exit_advice_claims
      WHERE cycle_id = ${input.cycleId}
        AND entry_decision_hash = ${input.entryDecisionHash}
        AND symbol = ${input.symbol}
    `.pipe(Effect.flatMap(parseSummaryRow), Effect.mapError(persistError))

  const readUnrecordedClaimExpiryTx = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly observedAt: string
  }): Effect.Effect<
    {
      readonly evaluationCount: number
      readonly latestCheckpointMinuteEndAt: string | null
      readonly hasExit: boolean
      readonly unrecordedClaimExpiresAt: string | null
    },
    ReturnType<typeof persistError>
  > =>
    sql`
      WITH position_claims AS MATERIALIZED (
        SELECT
          c.checkpoint_minute_end_at,
          c.request_id,
          d.request_id IS NULL AS is_unrecorded,
          COALESCE(d.action = 'EXIT' AND d.facts IS NOT NULL, false) AS is_exit
        FROM jev_exit_advice_claims c
        LEFT JOIN jev_exit_advice_evaluations d ON d.request_id = c.request_id
        WHERE c.cycle_id = ${input.cycleId}
          AND c.entry_decision_hash = ${input.entryDecisionHash}
          AND c.symbol = ${input.symbol}
      )
      SELECT
        count(*)::integer AS "evaluationCount",
        to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "latestCheckpointMinuteEndAt",
        COALESCE(bool_or(is_exit), false) AS "hasExit",
        (
          SELECT to_char(
            max(COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz)) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
          )
          FROM position_claims u
          JOIN LATERAL (
            SELECT r.expires_at, r.payload
            FROM jev_evaluation_requests r
            WHERE r.request_id = u.request_id
              AND COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz) > ${input.observedAt}::timestamptz
            LIMIT 1
          ) r ON true
          WHERE u.is_unrecorded
        ) AS "unrecordedClaimExpiresAt"
      FROM position_claims
    `.pipe(Effect.flatMap(parseUnrecordedExpiryRow), Effect.mapError(persistError))

  const readPendingExitDetailWithCancelTargetTx = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly observedAt: string
    readonly protectionCancelTarget: { readonly intentId: string; readonly brokerOrderId: string }
  }) =>
    sql`
      WITH position_claims AS MATERIALIZED (
        SELECT
          claim.checkpoint_minute_end_at,
          claim.request_id,
          decision.request_id IS NULL AS is_unrecorded,
          decision.action,
          decision.context_snapshot_id,
          decision.facts,
          decision.facts_hash,
          decision.policy_hash,
          decision.subreason
        FROM jev_exit_advice_claims claim
        LEFT JOIN jev_exit_advice_evaluations decision ON decision.request_id = claim.request_id
        WHERE claim.cycle_id = ${input.cycleId}
          AND claim.entry_decision_hash = ${input.entryDecisionHash}
          AND claim.symbol = ${input.symbol}
      ),
      position_exits AS MATERIALIZED (
        SELECT
          checkpoint_minute_end_at,
          request_id,
          context_snapshot_id,
          facts,
          facts_hash,
          policy_hash,
          subreason
        FROM position_claims
        WHERE action = 'EXIT'
          AND facts IS NOT NULL
      )
      SELECT
        (SELECT count(*)::integer FROM position_claims) AS "evaluationCount",
        (
          SELECT to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          FROM position_claims
        ) AS "latestCheckpointMinuteEndAt",
        (
          SELECT to_char(
            max(COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz)) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
          )
          FROM position_claims pc
          JOIN LATERAL (
            SELECT r.expires_at, r.payload
            FROM jev_evaluation_requests r
            WHERE r.request_id = pc.request_id
              AND COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz) > ${input.observedAt}::timestamptz
            LIMIT 1
          ) r ON true
          WHERE pc.is_unrecorded
        ) AS "unrecordedClaimExpiresAt",
        le."pendingCheckpointMinuteEndAt",
        le."pendingRequest",
        le."pendingReceipt",
        le."pendingContextSnapshotId",
        le."pendingFacts",
        le."pendingFactsHash",
        le."pendingPolicyHash",
        le."pendingSubreason",
        le."pendingHasClosingIntent",
        le."pendingHasAcceptedCancel"
      FROM (SELECT 1) AS _
      LEFT JOIN LATERAL (
        SELECT
          to_char(decision.checkpoint_minute_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "pendingCheckpointMinuteEndAt",
          request.payload AS "pendingRequest",
          receipt.payload AS "pendingReceipt",
          decision.context_snapshot_id AS "pendingContextSnapshotId",
          decision.facts AS "pendingFacts",
          decision.facts_hash AS "pendingFactsHash",
          decision.policy_hash AS "pendingPolicyHash",
          decision.subreason AS "pendingSubreason",
          EXISTS (
            SELECT 1 FROM intents i
            WHERE i.cycle_id = ${input.cycleId}
              AND i.symbol = ${input.symbol}
              AND i.protection IS NULL
              AND i.order_type = 'LIMIT'
              AND (
                (COALESCE(decision.facts->>'positionSide', decision.facts->>'direction') = 'LONG' AND i.side = 'SELL')
                OR (COALESCE(decision.facts->>'positionSide', decision.facts->>'direction') = 'SHORT' AND i.side = 'BUY')
              )
              AND i.created_at >= COALESCE(request.observed_at, (request.payload->>'observedAt')::timestamptz)
          ) AS "pendingHasClosingIntent",
          EXISTS (
            SELECT 1 FROM native_protection_cancel_commands c
            JOIN intents i USING (account_id, intent_id)
            JOIN native_protection_cancel_receipts r
              USING (intent_id, account_id, broker_order_id, requested_at)
            WHERE i.cycle_id = ${input.cycleId}
              AND i.symbol = ${input.symbol}
              AND NOT c.reanchor
              AND c.requested_at >= COALESCE(request.observed_at, (request.payload->>'observedAt')::timestamptz)
              AND c.intent_id = ${input.protectionCancelTarget.intentId}
              AND c.broker_order_id = ${input.protectionCancelTarget.brokerOrderId}
              AND (
                c.exit_target IS NULL
                OR (
                  c.exit_target->>'cycleId' = ${input.cycleId}
                  AND c.exit_target->>'entryDecisionHash' = ${input.entryDecisionHash}
                  AND c.exit_target->'symbols'->>0 = ${input.symbol}
                  AND (
                    c.exit_target->>'reason' <> 'JEV_EXIT_ADVICE'
                    OR c.exit_target #>> '{evidence,trigger,advice,requestId}' = decision.request_id
                  )
                )
              )
          ) AS "pendingHasAcceptedCancel"
        FROM position_exits decision
        JOIN LATERAL (
          SELECT request.payload, request.observed_at
          FROM jev_evaluation_requests request
          WHERE request.request_id = decision.request_id
            AND COALESCE(request.expires_at, (request.payload->>'expiresAt')::timestamptz) > ${input.observedAt}::timestamptz
          LIMIT 1
        ) request ON true
        JOIN LATERAL (
          SELECT receipt.payload, receipt.receipt_hash
          FROM jev_evaluation_receipts receipt
          WHERE receipt.request_id = decision.request_id
            AND COALESCE(receipt.outcome_status, receipt.payload #>> '{outcome,status}') = 'RECEIVED'
          LIMIT 1
        ) receipt ON true
        JOIN jev_evaluation_resolutions resolution
          ON resolution.request_id = decision.request_id
         AND resolution.receipt_hash = receipt.receipt_hash
         AND resolution.payload->>'status' = 'RECORDED'
        ORDER BY decision.checkpoint_minute_end_at DESC
        LIMIT 1
      ) le ON true
    `.pipe(Effect.flatMap(decodePendingExitDetailRows), Effect.mapError(persistError))

  const readPendingExitDetailByRequestIdTx = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly observedAt: string
  }) =>
    sql`
      WITH position_claims AS MATERIALIZED (
        SELECT
          claim.checkpoint_minute_end_at,
          claim.request_id,
          decision.request_id IS NULL AS is_unrecorded,
          decision.action,
          decision.context_snapshot_id,
          decision.facts,
          decision.facts_hash,
          decision.policy_hash,
          decision.subreason
        FROM jev_exit_advice_claims claim
        LEFT JOIN jev_exit_advice_evaluations decision ON decision.request_id = claim.request_id
        WHERE claim.cycle_id = ${input.cycleId}
          AND claim.entry_decision_hash = ${input.entryDecisionHash}
          AND claim.symbol = ${input.symbol}
      ),
      position_exits AS MATERIALIZED (
        SELECT
          checkpoint_minute_end_at,
          request_id,
          context_snapshot_id,
          facts,
          facts_hash,
          policy_hash,
          subreason
        FROM position_claims
        WHERE action = 'EXIT'
          AND facts IS NOT NULL
      )
      SELECT
        (SELECT count(*)::integer FROM position_claims) AS "evaluationCount",
        (
          SELECT to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          FROM position_claims
        ) AS "latestCheckpointMinuteEndAt",
        (
          SELECT to_char(
            max(COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz)) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
          )
          FROM position_claims pc
          JOIN LATERAL (
            SELECT r.expires_at, r.payload
            FROM jev_evaluation_requests r
            WHERE r.request_id = pc.request_id
              AND COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz) > ${input.observedAt}::timestamptz
            LIMIT 1
          ) r ON true
          WHERE pc.is_unrecorded
        ) AS "unrecordedClaimExpiresAt",
        le."pendingCheckpointMinuteEndAt",
        le."pendingRequest",
        le."pendingReceipt",
        le."pendingContextSnapshotId",
        le."pendingFacts",
        le."pendingFactsHash",
        le."pendingPolicyHash",
        le."pendingSubreason",
        le."pendingHasClosingIntent",
        le."pendingHasAcceptedCancel"
      FROM (SELECT 1) AS _
      LEFT JOIN LATERAL (
        SELECT
          to_char(decision.checkpoint_minute_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "pendingCheckpointMinuteEndAt",
          request.payload AS "pendingRequest",
          receipt.payload AS "pendingReceipt",
          decision.context_snapshot_id AS "pendingContextSnapshotId",
          decision.facts AS "pendingFacts",
          decision.facts_hash AS "pendingFactsHash",
          decision.policy_hash AS "pendingPolicyHash",
          decision.subreason AS "pendingSubreason",
          EXISTS (
            SELECT 1 FROM intents i
            WHERE i.cycle_id = ${input.cycleId}
              AND i.symbol = ${input.symbol}
              AND i.protection IS NULL
              AND i.order_type = 'LIMIT'
              AND (
                (COALESCE(decision.facts->>'positionSide', decision.facts->>'direction') = 'LONG' AND i.side = 'SELL')
                OR (COALESCE(decision.facts->>'positionSide', decision.facts->>'direction') = 'SHORT' AND i.side = 'BUY')
              )
              AND i.created_at >= COALESCE(request.observed_at, (request.payload->>'observedAt')::timestamptz)
          ) AS "pendingHasClosingIntent",
          EXISTS (
            SELECT 1 FROM native_protection_cancel_commands c
            JOIN intents i USING (account_id, intent_id)
            JOIN native_protection_cancel_receipts r
              USING (intent_id, account_id, broker_order_id, requested_at)
            WHERE i.cycle_id = ${input.cycleId}
              AND i.symbol = ${input.symbol}
              AND NOT c.reanchor
              AND c.requested_at >= COALESCE(request.observed_at, (request.payload->>'observedAt')::timestamptz)
              AND c.exit_target IS NOT NULL
              AND c.exit_target->>'cycleId' = ${input.cycleId}
              AND c.exit_target->>'entryDecisionHash' = ${input.entryDecisionHash}
              AND c.exit_target->'symbols'->>0 = ${input.symbol}
              AND c.exit_target->>'reason' = 'JEV_EXIT_ADVICE'
              AND c.exit_target #>> '{evidence,trigger,advice,requestId}' = decision.request_id
          ) AS "pendingHasAcceptedCancel"
        FROM position_exits decision
        JOIN LATERAL (
          SELECT request.payload, request.observed_at
          FROM jev_evaluation_requests request
          WHERE request.request_id = decision.request_id
            AND COALESCE(request.expires_at, (request.payload->>'expiresAt')::timestamptz) > ${input.observedAt}::timestamptz
          LIMIT 1
        ) request ON true
        JOIN LATERAL (
          SELECT receipt.payload, receipt.receipt_hash
          FROM jev_evaluation_receipts receipt
          WHERE receipt.request_id = decision.request_id
            AND COALESCE(receipt.outcome_status, receipt.payload #>> '{outcome,status}') = 'RECEIVED'
          LIMIT 1
        ) receipt ON true
        JOIN jev_evaluation_resolutions resolution
          ON resolution.request_id = decision.request_id
         AND resolution.receipt_hash = receipt.receipt_hash
         AND resolution.payload->>'status' = 'RECORDED'
        ORDER BY decision.checkpoint_minute_end_at DESC
        LIMIT 1
      ) le ON true
    `.pipe(Effect.flatMap(decodePendingExitDetailRows), Effect.mapError(persistError))

  const readPositionHistoryTx = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly observedAt: string
    readonly protectionCancelTarget?: { readonly intentId: string; readonly brokerOrderId: string }
  }): Effect.Effect<
    { readonly history: JevExitAdvicePositionHistory; readonly unrecordedClaimExpiresAt: string | null },
    ReturnType<typeof persistError>
  > =>
    sql`
      SELECT
        count(*)::integer AS "evaluationCount",
        to_char(max(c.checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "latestCheckpointMinuteEndAt",
        bool_or(d.request_id IS NULL) AS "hasUnrecorded",
        bool_or(d.action = 'EXIT' AND d.facts IS NOT NULL) AS "hasExit"
      FROM jev_exit_advice_claims c
      LEFT JOIN jev_exit_advice_evaluations d ON d.request_id = c.request_id
      WHERE c.cycle_id = ${input.cycleId}
        AND c.entry_decision_hash = ${input.entryDecisionHash}
        AND c.symbol = ${input.symbol}
    `.pipe(
      Effect.flatMap(parseProbeRow),
      Effect.mapError(persistError),
      Effect.flatMap((probe) => {
        if (!probe.hasUnrecorded && !probe.hasExit) {
          return Effect.succeed({
            history: {
              evaluationCount: probe.evaluationCount,
              latestCheckpointMinuteEndAt: probe.latestCheckpointMinuteEndAt,
            },
            unrecordedClaimExpiresAt: null,
          })
        }
        const readPendingExitDetail = () => {
          const detail =
            input.protectionCancelTarget === undefined
              ? readPendingExitDetailByRequestIdTx({
                  cycleId: input.cycleId,
                  entryDecisionHash: input.entryDecisionHash,
                  symbol: input.symbol,
                  observedAt: input.observedAt,
                })
              : readPendingExitDetailWithCancelTargetTx({
                  cycleId: input.cycleId,
                  entryDecisionHash: input.entryDecisionHash,
                  symbol: input.symbol,
                  observedAt: input.observedAt,
                  protectionCancelTarget: input.protectionCancelTarget,
                })
          return detail.pipe(
            Effect.map(([row]) => {
              const pendingExit = decodePendingExit(row, input.entryDecisionHash)
              return {
                history: {
                  evaluationCount: row.evaluationCount,
                  latestCheckpointMinuteEndAt: row.latestCheckpointMinuteEndAt,
                  ...(pendingExit === undefined ? {} : { pendingExit }),
                },
                unrecordedClaimExpiresAt: row.unrecordedClaimExpiresAt,
              }
            }),
          )
        }
        if (!probe.hasExit) {
          return readUnrecordedClaimExpiryTx({
            cycleId: input.cycleId,
            entryDecisionHash: input.entryDecisionHash,
            symbol: input.symbol,
            observedAt: input.observedAt,
          }).pipe(
            Effect.flatMap((expiry) => {
              if (expiry.hasExit) return readPendingExitDetail()
              return Effect.succeed({
                history: {
                  evaluationCount: expiry.evaluationCount,
                  latestCheckpointMinuteEndAt: expiry.latestCheckpointMinuteEndAt,
                },
                unrecordedClaimExpiresAt: expiry.unrecordedClaimExpiresAt,
              })
            }),
          )
        }
        return readPendingExitDetail()
      }),
    )

  const readPositionHistory = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly checkpointMinuteEndAt?: string
    readonly observedAt?: string
    readonly protectionCancelTarget?: { readonly intentId: string; readonly brokerOrderId: string }
    readonly timeoutMs?: number
  }): Effect.Effect<JevExitAdvicePositionHistory, ReturnType<typeof persistError>> => {
    const key = positionKey(input.cycleId, input.entryDecisionHash, input.symbol)
    const cached = historyCache.get(key)
    if (
      cached !== undefined &&
      !hasActivePendingOrUnrecorded(cached, input.observedAt) &&
      (cached.evaluationCount >= JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION ||
        (input.checkpointMinuteEndAt !== undefined &&
          !isJevExitAdviceCooldownElapsed(cached, input.checkpointMinuteEndAt)))
    ) {
      historyCache.delete(key)
      historyCache.set(key, cached)
      return Effect.succeed({
        evaluationCount: cached.evaluationCount,
        latestCheckpointMinuteEndAt: cached.latestCheckpointMinuteEndAt,
      })
    }
    const timeouts = boundedTimeouts(input.timeoutMs)
    const { observedAt } = input
    return withOptionalTimeout(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* setReadTxTimeout(sql, timeouts.statementTimeoutMs)
          if (observedAt === undefined) {
            const history = yield* readPositionSummaryTx(input)
            return { history, unrecordedClaimExpiresAt: undefined }
          }
          return yield* readPositionHistoryTx({
            cycleId: input.cycleId,
            entryDecisionHash: input.entryDecisionHash,
            symbol: input.symbol,
            observedAt,
            ...(input.protectionCancelTarget === undefined
              ? {}
              : { protectionCancelTarget: input.protectionCancelTarget }),
          })
        }),
      ),
      timeouts.totalTimeoutMs,
      'Jev exit advice history read exceeded its optional deadline',
    ).pipe(
      Effect.map(({ history: fresh, unrecordedClaimExpiresAt }) => {
        rememberHistory(key, {
          evaluationCount: fresh.evaluationCount,
          latestCheckpointMinuteEndAt: fresh.latestCheckpointMinuteEndAt,
          pendingExitExpiresAt: fresh.pendingExit?.request.expiresAt ?? null,
          ...(unrecordedClaimExpiresAt === undefined ? {} : { unrecordedClaimExpiresAt }),
        })
        return fresh
      }),
      Effect.mapError(persistError),
    )
  }

  const claimRequest = (input: {
    readonly request: typeof JevExitAdviceEvaluationRequestSchema.Type
    readonly entryDecisionHash: string
    readonly checkpointMinuteEndAt: string
    readonly timeoutMs?: number
  }) =>
    Effect.gen(function* () {
      yield* requireAutocommit
      const request = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationRequestSchema,
        strictParseOptions,
      )(input.request).pipe(Effect.mapError((cause) => validationError('Exit advice request failed validation', cause)))
      const checkpointMs = parseUtcMillis(input.checkpointMinuteEndAt)
      const observedMs = parseUtcMillis(request.observedAt)
      if (checkpointMs === undefined || observedMs === undefined || checkpointMs > observedMs) {
        return yield* Effect.fail(
          validationError('Exit advice checkpoint minute must be a valid UTC instant at or before observedAt'),
        )
      }
      const timeouts = boundedTimeouts(input.timeoutMs)
      const key = positionKey(request.cycleId, input.entryDecisionHash, request.symbol)
      const attempt = yield* withOptionalTimeout(
        sql.withTransaction(
          Effect.gen(function* () {
            const [lock] = yield* sql<{ acquired: boolean }>`
              SELECT
                set_config('statement_timeout', ${`${timeouts.statementTimeoutMs}ms`}, true),
                set_config('lock_timeout', ${`${timeouts.lockTimeoutMs}ms`}, true),
                pg_try_advisory_xact_lock(
                  hashtextextended(${`bayn.jev-exit-advice.v1:${request.cycleId}:${input.entryDecisionHash}:${request.symbol}`}, 0)
                ) AS acquired
            `
            if (lock?.acquired !== true) return { status: 'CONTENDED' as const }
            const previous = yield* readPositionSummaryTx({
              entryDecisionHash: input.entryDecisionHash,
              cycleId: request.cycleId,
              symbol: request.symbol,
            })
            if (!isJevExitAdviceCooldownElapsed(previous, input.checkpointMinuteEndAt)) {
              return { status: 'DUPLICATE' as const, history: previous }
            }
            yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
              VALUES (${request.requestId}, ${request.cycleId}, ${request.authorityGenerationHash}, ${sql.json(request)})`
            yield* sql`INSERT INTO jev_exit_advice_claims (cycle_id,entry_decision_hash,symbol,checkpoint_minute_end_at,request_id)
              VALUES (${request.cycleId},${input.entryDecisionHash},${request.symbol},${input.checkpointMinuteEndAt}::timestamptz,${request.requestId})`
            return {
              status: 'CLAIMED' as const,
              history: {
                evaluationCount: previous.evaluationCount + 1,
                latestCheckpointMinuteEndAt: input.checkpointMinuteEndAt,
              },
            }
          }),
        ),
        timeouts.totalTimeoutMs,
        'Jev exit advice claim exceeded its optional deadline',
      ).pipe(Effect.result)
      if (Result.isSuccess(attempt)) {
        const outcome = attempt.success
        if (outcome.status === 'CLAIMED') {
          rememberHistory(key, { ...outcome.history, unrecordedClaimExpiresAt: request.expiresAt })
          return 'CLAIMED' as const
        }
        historyCache.delete(key)
        return 'DUPLICATE' as const
      }
      // Fail closed on ambiguous DB commit: never turn an unknown commit into a spendable CLAIMED token.
      historyCache.delete(key)
      return yield* attempt.failure
    }).pipe(Effect.mapError(persistError))

  const readPersistedOutcomeTx = (requestId: string) =>
    sql<{
      readonly receiptHash: string
      readonly resolutionHash: string
      readonly factsHash: string
      readonly policyHash: string
      readonly action: string
      readonly subreason: string | null
      readonly contextSnapshotId: string | null
      readonly facts: unknown
    }>`
      SELECT
        receipt.receipt_hash AS "receiptHash",
        resolution.resolution_hash AS "resolutionHash",
        decision.facts_hash AS "factsHash",
        decision.policy_hash AS "policyHash",
        decision.action AS action,
        decision.subreason AS subreason,
        decision.context_snapshot_id AS "contextSnapshotId",
        decision.facts AS facts
      FROM jev_evaluation_receipts receipt
      JOIN jev_evaluation_resolutions resolution USING (request_id)
      JOIN jev_exit_advice_evaluations decision USING (request_id)
      WHERE receipt.request_id = ${requestId}
    `.pipe(Effect.map((rows) => rows[0]))

  const readPersistedOutcome = (requestId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* setTxTimeouts(sql, {
          statementTimeoutMs: EXIT_ADVICE_STATEMENT_TIMEOUT_MS,
          lockTimeoutMs: EXIT_ADVICE_LOCK_TIMEOUT_MS,
        })
        return yield* readPersistedOutcomeTx(requestId)
      }),
    )

  const outcomeMatches = (
    row: NonNullable<Effect.Success<ReturnType<typeof readPersistedOutcomeTx>>>,
    expected: {
      readonly receiptHash: string
      readonly resolutionHash: string
      readonly factsHash: string
      readonly policyHash: string
      readonly action: 'HOLD' | 'EXIT'
      readonly subreason: 'FAILED_THESIS' | 'PROTECT_WINNER' | null
      readonly contextSnapshotId: string | null
      readonly facts: unknown
    },
  ): boolean => {
    if (
      row.receiptHash !== expected.receiptHash ||
      row.resolutionHash !== expected.resolutionHash ||
      row.factsHash !== expected.factsHash ||
      row.policyHash !== expected.policyHash ||
      row.action !== expected.action ||
      row.subreason !== expected.subreason ||
      row.contextSnapshotId !== expected.contextSnapshotId
    ) {
      return false
    }
    if (expected.action === 'HOLD') return row.facts === null
    if (row.facts === null || expected.facts === null) return false
    return canonicalJsonEqualV1(row.facts, expected.facts)
  }

  const recordOutcome = (input: JevExitAdviceStoreRecordOutcomeInput) =>
    Effect.gen(function* () {
      yield* requireAutocommit
      const request = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationRequestSchema,
        strictParseOptions,
      )(input.request).pipe(Effect.mapError((cause) => validationError('Exit advice request failed validation', cause)))
      const receipt = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationReceiptSchema,
        strictParseOptions,
      )(input.receipt).pipe(Effect.mapError((cause) => validationError('Exit advice receipt failed validation', cause)))
      const resolution = yield* Effect.fromResult(decodeResolutionResult(input.resolution)).pipe(
        Effect.mapError((cause) => validationError('Exit advice resolution failed validation', cause)),
      )
      let validatedContextSnapshotId: string | null = null
      let validatedFacts: JevExitAdviceRecordedFacts | null = null
      if (input.action === 'EXIT') {
        if (receipt.outcome.status !== 'RECEIVED' || input.subreason === null || input.facts === undefined) {
          return yield* Effect.fail(
            validationError('Accepted EXIT advice must persist RECEIVED receipt, subreason, and facts'),
          )
        }
        const factsDecoded = decodeExitAdviceFactsForPolicy(input.facts, input.policyHash, request.symbol)
        if (Result.isFailure(factsDecoded)) {
          return yield* Effect.fail(validationError('Exit advice facts failed schema validation', factsDecoded.failure))
        }
        const factsHash = canonicalHashV1Result(factsDecoded.success)
        if (Result.isFailure(factsHash) || factsHash.success !== input.factsHash) {
          return yield* Effect.fail(validationError('Exit advice factsHash does not match facts payload'))
        }
        validatedContextSnapshotId = input.contextSnapshotId ?? null
        const expectedSnapshotId = computeJevExitAdviceSnapshotId({
          cycleId: request.cycleId,
          entryDecisionHash: input.entryDecisionHash,
          symbol: request.symbol,
          checkpointMinuteEndAt: input.checkpointMinuteEndAt,
          contextSnapshotId: validatedContextSnapshotId,
          factsHash: input.factsHash,
        })
        if (Result.isFailure(expectedSnapshotId) || expectedSnapshotId.success !== request.snapshotId) {
          return yield* Effect.fail(
            validationError('Exit advice contextSnapshotId and facts do not match request snapshotId'),
          )
        }
        validatedFacts = factsDecoded.success
      } else if (
        input.facts !== undefined ||
        (input.contextSnapshotId !== undefined && input.contextSnapshotId !== null)
      ) {
        return yield* Effect.fail(validationError('HOLD exit advice must not persist EXIT recovery evidence'))
      }

      const expected = {
        receiptHash: receipt.receiptHash,
        resolutionHash: resolution.resolutionHash,
        factsHash: input.factsHash,
        policyHash: input.policyHash,
        action: input.action,
        subreason: input.subreason,
        contextSnapshotId: validatedContextSnapshotId,
        facts: validatedFacts,
      }

      const writeTx = sql.withTransaction(
        Effect.gen(function* () {
          yield* setTxTimeouts(sql, {
            statementTimeoutMs: EXIT_ADVICE_STATEMENT_TIMEOUT_MS,
            lockTimeoutMs: EXIT_ADVICE_LOCK_TIMEOUT_MS,
          })
          const [claimed] = yield* sql`
            SELECT 1 FROM jev_exit_advice_claims claim
            JOIN jev_evaluation_requests request USING (request_id)
            WHERE claim.request_id=${request.requestId} AND claim.cycle_id=${request.cycleId}
              AND claim.entry_decision_hash=${input.entryDecisionHash} AND claim.symbol=${request.symbol}
              AND claim.checkpoint_minute_end_at=${input.checkpointMinuteEndAt}::timestamptz
              AND request.payload=${sql.json(request)}
          `
          if (claimed === undefined) {
            return yield* Effect.fail(validationError('Advice receipt must match its position and committed request'))
          }
          const receiptInserted = yield* sql`
            INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
            VALUES (${request.requestId}, ${receipt.receiptHash}, ${sql.json(receipt)})
            ON CONFLICT (request_id) DO NOTHING
            RETURNING 1
          `
          const resolutionInserted = yield* sql`
            INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
            VALUES (${request.requestId}, ${resolution.resolutionHash}, ${sql.json(resolution)})
            ON CONFLICT (request_id) DO NOTHING
            RETURNING 1
          `
          const evaluationInserted = yield* sql`
            INSERT INTO jev_exit_advice_evaluations (
              request_id, facts_hash, policy_hash, action, subreason, evaluated_at, context_snapshot_id, facts
            )
            VALUES (
              ${request.requestId},
              ${input.factsHash},
              ${input.policyHash},
              ${input.action},
              ${input.subreason},
              ${receipt.completedAt}::timestamptz,
              ${validatedContextSnapshotId},
              ${validatedFacts === null ? null : sql.json(validatedFacts)}
            )
            ON CONFLICT (request_id) DO NOTHING
            RETURNING 1
          `
          if (receiptInserted.length === 0 || resolutionInserted.length === 0 || evaluationInserted.length === 0) {
            const persisted = yield* readPersistedOutcomeTx(request.requestId)
            if (persisted === undefined || !outcomeMatches(persisted, expected)) {
              return yield* Effect.fail(
                validationError('Existing exit advice outcome conflicts with committed request evidence'),
              )
            }
          }
        }),
      )

      const reconcileByRequestId = () =>
        readPersistedOutcome(request.requestId).pipe(
          Effect.flatMap((row) => {
            if (row === undefined) return Effect.succeed('MISSING' as const)
            if (!outcomeMatches(row, expected)) {
              return Effect.fail(
                validationError('Existing exit advice outcome conflicts with committed request evidence'),
              )
            }
            return Effect.succeed('MATCHED' as const)
          }),
        )

      const key = positionKey(request.cycleId, input.entryDecisionHash, request.symbol)
      const updateCache = Effect.sync(() =>
        rememberHistory(key, {
          evaluationCount: 1,
          latestCheckpointMinuteEndAt: input.checkpointMinuteEndAt,
          pendingExitExpiresAt: input.action === 'EXIT' ? request.expiresAt : null,
          unrecordedClaimExpiresAt: null,
        }),
      )

      const first = yield* writeTx.pipe(Effect.result)
      if (Result.isSuccess(first)) {
        yield* updateCache
        return
      }
      if (isValidationError(first.failure)) {
        return yield* Effect.fail(first.failure)
      }
      // Ambiguous commit: check if all three rows committed by request_id before retrying once.
      const check1 = yield* reconcileByRequestId().pipe(Effect.result)
      if (Result.isSuccess(check1) && check1.success === 'MATCHED') {
        yield* updateCache
        return
      }
      if (Result.isFailure(check1) && isValidationError(check1.failure)) {
        return yield* Effect.fail(check1.failure)
      }
      const second = yield* writeTx.pipe(Effect.result)
      if (Result.isSuccess(second)) {
        yield* updateCache
        return
      }
      if (isValidationError(second.failure)) {
        return yield* Effect.fail(second.failure)
      }
      const check2 = yield* reconcileByRequestId().pipe(Effect.result)
      if (Result.isSuccess(check2) && check2.success === 'MATCHED') {
        yield* updateCache
        return
      }
      return yield* Effect.fail(
        Result.isFailure(check2) && isValidationError(check2.failure) ? check2.failure : second.failure,
      )
    }).pipe(Effect.mapError(persistError), Effect.asVoid)

  /**
   * Atomically claim durable one-spend execution ownership inside a single PostgreSQL transaction.
   * Only a freshly inserted (claim, request) pair returns `CLAIMED`; any existing unrecorded claim,
   * slot collision, fence mismatch, contention, or ambiguous commit fails closed without spending.
   */
  const claimExecution = (input: {
    readonly request: typeof JevExitAdviceEvaluationRequestSchema.Type
    readonly entryDecisionHash: string
    readonly checkpointMinuteEndAt: string
    readonly fence?: JevExitAdviceExecutionFence
    readonly timeoutMs?: number
  }): Effect.Effect<JevExitAdviceExecutionClaim, ReturnType<typeof persistError>> =>
    Effect.gen(function* () {
      yield* requireAutocommit
      const request = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationRequestSchema,
        strictParseOptions,
      )(input.request).pipe(Effect.mapError((cause) => validationError('Exit advice request failed validation', cause)))
      const checkpointMs = parseUtcMillis(input.checkpointMinuteEndAt)
      const observedMs = parseUtcMillis(request.observedAt)
      if (checkpointMs === undefined || observedMs === undefined || checkpointMs > observedMs) {
        return yield* Effect.fail(
          validationError('Exit advice checkpoint minute must be a valid UTC instant at or before observedAt'),
        )
      }
      const timeouts = boundedTimeouts(input.timeoutMs)
      const key = positionKey(request.cycleId, input.entryDecisionHash, request.symbol)
      const attempt = yield* withOptionalTimeout(
        sql.withTransaction(
          Effect.gen(function* () {
            const [lock] = yield* sql<{ acquired: boolean }>`
              SELECT
                set_config('statement_timeout', ${`${timeouts.statementTimeoutMs}ms`}, true),
                set_config('lock_timeout', ${`${timeouts.lockTimeoutMs}ms`}, true),
                pg_try_advisory_xact_lock(
                  hashtextextended(${`bayn.jev-exit-advice.v1:${request.cycleId}:${input.entryDecisionHash}:${request.symbol}`}, 0)
                ) AS acquired
            `
            if (lock?.acquired !== true) return { status: 'CONTENDED' as const }
            if (input.fence !== undefined) {
              const [fenceRow] = yield* sql`
                SELECT
                  EXISTS (
                    SELECT 1
                    FROM execution_controller_status AS controller
                    WHERE controller.controller_key = ${input.fence.controllerKey}
                      AND controller.plan_hash = ${input.fence.planHash}
                      AND controller.active = TRUE
                      AND controller.epoch = ${input.fence.epoch}
                    FOR SHARE
                  ) AS "controllerMatches",
                  EXISTS (
                    SELECT 1
                    FROM authority_state AS authority
                    WHERE authority.singleton
                      AND authority.generation_hash = ${request.authorityGenerationHash}
                      AND authority.kill_state = ${KillState.Clear}
                      AND authority.effective = authority.maximum
                    FOR SHARE
                  ) AS "authorityMatches"
              `.pipe(Effect.flatMap(decodeFenceStatusRows))
              if (!fenceRow.controllerMatches) return { status: 'STALE_EPOCH' as const }
              if (!fenceRow.authorityMatches) return { status: 'STALE_AUTHORITY' as const }
            }
            const existingRows = yield* sql`
              SELECT
                claim.entry_decision_hash AS "entryDecisionHash",
                to_char(claim.checkpoint_minute_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "checkpointMinuteEndAt",
                req.payload AS request,
                ev.action AS action,
                ev.subreason AS subreason,
                rec.receipt_hash AS "receiptHash",
                to_char(ev.evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt",
                COALESCE(rec.outcome_status, rec.payload #>> '{outcome,status}') AS "outcomeStatus"
              FROM jev_exit_advice_claims claim
              JOIN jev_evaluation_requests req USING (request_id)
              LEFT JOIN jev_exit_advice_evaluations ev USING (request_id)
              LEFT JOIN jev_evaluation_receipts rec USING (request_id)
              WHERE claim.request_id = ${request.requestId}
              LIMIT 1
            `.pipe(Effect.flatMap(decodeClaimedExitAdviceRows))
            const existing = existingRows[0]
            if (existing !== undefined) {
              if (
                existing.entryDecisionHash !== input.entryDecisionHash ||
                existing.checkpointMinuteEndAt !== input.checkpointMinuteEndAt ||
                !canonicalJsonEqualV1(existing.request, request)
              ) {
                return { status: 'MISMATCH' as const }
              }
              if (
                existing.action !== null &&
                existing.receiptHash !== null &&
                existing.completedAt !== null &&
                existing.outcomeStatus !== null
              ) {
                return {
                  status: 'ALREADY_RECORDED' as const,
                  recordedOutcome: {
                    action: existing.action,
                    subreason: existing.subreason,
                    receiptHash: existing.receiptHash,
                    completedAt: existing.completedAt,
                    outcomeStatus: existing.outcomeStatus,
                  },
                }
              }
              return { status: 'ALREADY_CLAIMED_UNRECORDED' as const }
            }
            const previous = yield* readPositionSummaryTx({
              entryDecisionHash: input.entryDecisionHash,
              cycleId: request.cycleId,
              symbol: request.symbol,
            })
            if (!isJevExitAdviceCooldownElapsed(previous, input.checkpointMinuteEndAt)) {
              return { status: 'SLOT_ALREADY_CLAIMED' as const }
            }
            yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
              VALUES (${request.requestId}, ${request.cycleId}, ${request.authorityGenerationHash}, ${sql.json(request)})`
            yield* sql`INSERT INTO jev_exit_advice_claims (cycle_id,entry_decision_hash,symbol,checkpoint_minute_end_at,request_id)
              VALUES (${request.cycleId},${input.entryDecisionHash},${request.symbol},${input.checkpointMinuteEndAt}::timestamptz,${request.requestId})`
            return {
              status: 'CLAIMED' as const,
              history: {
                evaluationCount: previous.evaluationCount + 1,
                latestCheckpointMinuteEndAt: input.checkpointMinuteEndAt,
              },
            }
          }),
        ),
        timeouts.totalTimeoutMs,
        'Jev exit advice execution claim exceeded its optional deadline',
      ).pipe(Effect.result)
      if (Result.isSuccess(attempt)) {
        const outcome = attempt.success
        if (outcome.status === 'CLAIMED') {
          rememberHistory(key, { ...outcome.history, unrecordedClaimExpiresAt: request.expiresAt })
          return { status: 'CLAIMED' as const }
        }
        historyCache.delete(key)
        return outcome
      }
      historyCache.delete(key)
      return yield* attempt.failure
    }).pipe(Effect.mapError(persistError))

  return {
    readPositionHistory,
    claimRequest,
    recordOutcome,
    claimExecution,
  } satisfies JevExitAdviceStore['Service']
})

export const JevExitAdviceStoreLive = Layer.effect(JevExitAdviceStore, makeJevExitAdviceStore)

export const exitAdviceStoreTimeouts = Object.freeze({
  statementTimeout: EXIT_ADVICE_STATEMENT_TIMEOUT,
  lockTimeout: EXIT_ADVICE_LOCK_TIMEOUT,
  maxTrackedPositionHistories: MAX_TRACKED_POSITION_HISTORIES,
})

const ConsultationJoinRowSchema = Schema.Struct({
  requestId: Schema.String,
  symbol: Schema.String,
  checkpointMinuteEndAt: UtcDatabaseInstantSchema,
  request: JevExitAdviceEvaluationRequestSchema,
  receipt: Schema.NullOr(JevExitAdviceEvaluationReceiptSchema),
  action: Schema.NullOr(Schema.Literals(['HOLD', 'EXIT'])),
  subreason: Schema.NullOr(Schema.Literals(['FAILED_THESIS', 'PROTECT_WINNER'])),
  actionTaken: Schema.Boolean,
})
const decodeConsultationJoinRows = Schema.decodeUnknownEffect(
  Schema.Array(ConsultationJoinRowSchema),
  strictParseOptions,
)

const HttpStatusJoinRowSchema = Schema.Struct({
  request: Schema.Unknown,
  receipt: Schema.NullOr(Schema.Unknown),
})
const decodeHttpStatusJoinRows = Schema.decodeUnknownEffect(Schema.Array(HttpStatusJoinRowSchema), strictParseOptions)

const REQUIRED_CONSULTATION_METRIC_TABLES = [
  'public.jev_evaluation_requests',
  'public.jev_evaluation_receipts',
  'public.jev_exit_advice_claims',
  'public.jev_exit_advice_evaluations',
  'public.autonomous_cycle_paper_closures',
  'public.autonomous_cycle_paper_close_replans',
] as const

export type JevSessionConsultationMetrics =
  | {
      readonly status: 'AVAILABLE'
      readonly jevConsultations: JevConsultationSummary
      readonly jevHttpStatusByPurpose: JevHttpStatusByPurposeSummary
    }
  | {
      readonly status: 'UNAVAILABLE'
      readonly reason: 'INSUFFICIENT_PRIVILEGES'
      readonly missingTables: readonly string[]
    }

/**
 * Read truthful MANAGE consultation outcomes (joined on `request_id` across request, receipt,
 * evaluation, and recorded closures) and HTTP status counts by purpose.
 * Returns explicit `UNAVAILABLE` without failing when the caller role (e.g. `bayn_audit_ro`)
 * lacks SELECT grants on any required table.
 */
export const readJevConsultationMetrics = (
  sql: PgClient.PgClient,
  accountId: string,
  sessionDate: string,
  endAt: Date | string,
): Effect.Effect<JevSessionConsultationMetrics, ReturnType<typeof persistError>> =>
  Effect.gen(function* () {
    const [privilege] = yield* sql<{
      readonly jev_evaluation_requests: boolean
      readonly jev_evaluation_receipts: boolean
      readonly jev_exit_advice_claims: boolean
      readonly jev_exit_advice_evaluations: boolean
      readonly autonomous_cycle_paper_closures: boolean
      readonly autonomous_cycle_paper_close_replans: boolean
    }>`
      SELECT
        has_table_privilege('public.jev_evaluation_requests', 'SELECT') AS jev_evaluation_requests,
        has_table_privilege('public.jev_evaluation_receipts', 'SELECT') AS jev_evaluation_receipts,
        has_table_privilege('public.jev_exit_advice_claims', 'SELECT') AS jev_exit_advice_claims,
        has_table_privilege('public.jev_exit_advice_evaluations', 'SELECT') AS jev_exit_advice_evaluations,
        has_table_privilege('public.autonomous_cycle_paper_closures', 'SELECT') AS autonomous_cycle_paper_closures,
        has_table_privilege('public.autonomous_cycle_paper_close_replans', 'SELECT') AS autonomous_cycle_paper_close_replans
    `
    const missingTables: string[] =
      privilege === undefined
        ? [...REQUIRED_CONSULTATION_METRIC_TABLES]
        : [
            ...(privilege.jev_evaluation_requests === true ? [] : ['public.jev_evaluation_requests']),
            ...(privilege.jev_evaluation_receipts === true ? [] : ['public.jev_evaluation_receipts']),
            ...(privilege.jev_exit_advice_claims === true ? [] : ['public.jev_exit_advice_claims']),
            ...(privilege.jev_exit_advice_evaluations === true ? [] : ['public.jev_exit_advice_evaluations']),
            ...(privilege.autonomous_cycle_paper_closures === true ? [] : ['public.autonomous_cycle_paper_closures']),
            ...(privilege.autonomous_cycle_paper_close_replans === true
              ? []
              : ['public.autonomous_cycle_paper_close_replans']),
          ]
    if (missingTables.length > 0) {
      return {
        status: 'UNAVAILABLE' as const,
        reason: 'INSUFFICIENT_PRIVILEGES' as const,
        missingTables,
      }
    }

    const joinedRows = yield* sql`
      SELECT
        claim.request_id AS "requestId",
        claim.symbol AS symbol,
        to_char(claim.checkpoint_minute_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "checkpointMinuteEndAt",
        req.payload AS request,
        rec.payload AS receipt,
        ev.action AS action,
        ev.subreason AS subreason,
        (
          EXISTS (
            SELECT 1 FROM autonomous_cycle_paper_closures cl
            WHERE cl.cycle_id = claim.cycle_id
              AND cl.created_at < ${endAt}
              AND cl.document #>> '{document,strategyDecision,reason}' = 'JEV_EXIT_ADVICE'
              AND cl.document #>> '{document,strategyDecision,evidence,trigger,advice,requestId}' = claim.request_id
          )
          OR EXISTS (
            SELECT 1 FROM autonomous_cycle_paper_close_replans rp
            WHERE rp.cycle_id = claim.cycle_id
              AND rp.created_at < ${endAt}
              AND rp.document #>> '{document,strategyDecision,reason}' = 'JEV_EXIT_ADVICE'
              AND rp.document #>> '{document,strategyDecision,evidence,trigger,advice,requestId}' = claim.request_id
          )
        ) AS "actionTaken"
      FROM jev_exit_advice_claims claim
      JOIN autonomous_cycles c ON c.cycle_id = claim.cycle_id
      JOIN jev_evaluation_requests req ON req.request_id = claim.request_id
      LEFT JOIN jev_evaluation_receipts rec
        ON rec.request_id = claim.request_id
        AND (rec.payload->>'completedAt')::timestamptz < ${endAt}
      LEFT JOIN jev_exit_advice_evaluations ev
        ON ev.request_id = claim.request_id
        AND ev.evaluated_at < ${endAt}
      WHERE c.account_id = ${accountId}
        AND c.execution_session_date = ${sessionDate}::date
        AND (req.payload->>'observedAt')::timestamptz < ${endAt}
      ORDER BY claim.checkpoint_minute_end_at ASC, claim.symbol ASC, claim.request_id ASC
    `.pipe(Effect.flatMap(decodeConsultationJoinRows))

    const records: JevConsultationOutcomeRecord[] = []
    for (const row of joinedRows) {
      const derived = deriveJevExitConsultationOutcome({
        request: row.request,
        checkpointMinuteEndAt: row.checkpointMinuteEndAt,
        receipt: row.receipt,
        evaluation:
          row.action === null ? null : { requestId: row.requestId, action: row.action, subreason: row.subreason },
        actionTaken: row.actionTaken,
        asOf: endAt,
      })
      if (Result.isFailure(derived)) return yield* persistError(derived.failure)
      records.push(derived.success)
    }

    const httpRowsRaw = yield* sql`
      SELECT
        req.payload AS request,
        rec.payload AS receipt
      FROM jev_evaluation_requests req
      JOIN autonomous_cycles c ON c.cycle_id = req.cycle_id
      LEFT JOIN jev_evaluation_receipts rec
        ON rec.request_id = req.request_id
        AND (rec.payload->>'completedAt')::timestamptz < ${endAt}
      WHERE c.account_id = ${accountId}
        AND c.execution_session_date = ${sessionDate}::date
        AND (req.payload->>'observedAt')::timestamptz < ${endAt}
      ORDER BY req.request_id ASC
    `.pipe(Effect.flatMap(decodeHttpStatusJoinRows))

    const httpRows: JevHttpStatusRow[] = []
    for (const row of httpRowsRaw) {
      const derived = deriveJevHttpStatusRow(row)
      if (derived !== null) httpRows.push(derived)
    }

    return {
      status: 'AVAILABLE' as const,
      jevConsultations: summarizeJevConsultations(records),
      jevHttpStatusByPurpose: summarizeJevHttpStatusByPurpose(httpRows),
    }
  }).pipe(Effect.mapError(persistError))

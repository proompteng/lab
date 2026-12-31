import { Effect, Result, Schema } from 'effect'

/**
 * Bounded hold keeping competing captures from bumping `quota_generation` between
 * recording a protection-release proof and staging its close plan.
 */
export const protectionReleaseDispatchGraceMs = 2_000

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { mutationConsistencyDelayMs } from '../../broker/alpaca/model'
import {
  decodeObservedBrokerSnapshotEffect,
  observationUnavailable,
  observedBrokerState,
  requireSettledCashFees,
  validateObservedBrokerSnapshot,
  validateObservedBrokerState,
  type BrokerObservationCut,
  type BrokerObservationTicket,
  type ObservedBrokerSnapshot,
} from '../../broker/alpaca/observed-snapshot'
import type { ProtectionReadAllowance } from '../../broker/alpaca/poll-budget'
import type { BrokerStateVersion } from '../../execution/broker-state-cache'
import { IntentState } from '../../execution/contracts'
import { acquireExecutionWriterFence } from '../../execution/writer-fence'
import { yieldToEventLoop } from '../../event-loop-yield'
import { canonicalJsonWithHashV1Effect } from '../../hash'
import { UtcInstantSchema, strictParseOptions } from '../../schemas'
import { withObservedStage } from '../../telemetry'
import { currentUtcInstant } from '../../time'
import type { ValkeyCache } from '../../valkey-cache'
import { unreconciledCashFeeCount } from '../fee-posting'
import { ClosureDocumentPaths, jsonbInteger, jsonbText, jsonbTimestamptz, jsonbValue } from '../jsonb-paths'
import { brokerReconciliationVersionMatches } from '../reconciliation/risk-context'
import type { BrokerPayloadCache } from './payload-cache'
import {
  HISTORY_KEY_TTL_MS,
  HISTORY_REFRESH_INTERVAL_MS,
  buildBrokerSnapshotEnvelopeV2,
  encodeHistoryCoreWire,
  extractBrokerHistoryCore,
  historyMatchesCore,
  shouldSplitBrokerSnapshot,
  type BrokerHistoryCore,
} from './snapshot-materialization'
import {
  BrokerObservationClaimStatus,
  availableProjection,
  freshAvailableProjection,
  quotaDeadline,
  readOnlyTerminalSubmitRecovery,
  runBrokerObservationStore,
  type BrokerObservationClaim,
  type BrokerObservationStoreContext,
} from './shared'

const claimRows = Schema.Array(
  Schema.Union([
    Schema.Struct({
      status: Schema.Literal(BrokerObservationClaimStatus.Reserved),
      generation: Schema.Int.check(Schema.isGreaterThan(0)),
      startedAt: UtcInstantSchema,
      nextPollNotBeforeMs: quotaDeadline,
    }),
    Schema.Struct({
      status: Schema.Union([
        Schema.Literal(BrokerObservationClaimStatus.QuotaWait),
        Schema.Literal(BrokerObservationClaimStatus.AlreadyClaimed),
      ]),
      generation: Schema.Null,
      startedAt: Schema.Null,
      nextPollNotBeforeMs: quotaDeadline,
    }),
  ]),
).check(Schema.isMaxLength(1))

const decodeProjectionRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      generation: Schema.Int,
      snapshot_hash: Schema.String,
      state_hash: Schema.String,
      observedAt: UtcInstantSchema,
      postedCashFeeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  strictParseOptions,
)

const decodeLatestProjection = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      status: Schema.Literals([
        'foreign-revision',
        'unpublished',
        'incomplete',
        'invalid-clock',
        'expired',
        'invalidated',
        'available',
      ]),
      generation: Schema.Int,
      snapshot_hash: Schema.NullOr(Schema.String),
      state_hash: Schema.NullOr(Schema.String),
      observedAt: Schema.NullOr(UtcInstantSchema),
      newerMutation: Schema.Boolean,
      newerBrokerEvent: Schema.Boolean,
      newerNotification: Schema.Boolean,
    }),
  ),
  strictParseOptions,
)

const protectionReleaseProofStillLive = (sql: BrokerObservationStoreContext['sql']) => sql`
  (
    (
      SELECT r.reconciliation_id
      FROM reconciliations r
      WHERE r.account_id = owner.account_id
      ORDER BY r.reconciled_at DESC, r.reconciliation_id COLLATE "C" DESC
      LIMIT 1
    ) = (pending.evidence ->> 'baselineReconciliationId')
    AND NOT EXISTS (
      SELECT 1 FROM broker_events be
      WHERE be.account_id = owner.account_id
        AND be.observed_at >= (pending.evidence ->> 'baselineReconciledAt')::timestamptz
        AND (
          (
            be.event_kind <> 'ORDER'
            AND (
              be.observed_at > (pending.evidence ->> 'baselineReconciledAt')::timestamptz
              OR be.occurred_at > (pending.evidence ->> 'baselineReconciledAt')::timestamptz
            )
          )
          OR EXISTS (
            SELECT 1 FROM fills f
            LEFT JOIN accounting_receipts ar ON ar.broker_event_id = f.event_id AND ar.intent_id = f.intent_id
            WHERE f.event_id = be.event_id
              AND f.account_id = be.account_id
              AND (
                be.observed_at > (pending.evidence ->> 'baselineReconciledAt')::timestamptz
                OR be.occurred_at > (pending.evidence ->> 'baselineReconciledAt')::timestamptz
                OR ar.recorded_at IS NULL
                OR ar.recorded_at > (pending.evidence #>> '{readback,command,requestedAt}')::timestamptz
                OR be.occurred_at > (pending.evidence #>> '{readback,checkedAt}')::timestamptz
                OR be.observed_at > (pending.evidence #>> '{readback,checkedAt}')::timestamptz
                OR be.occurred_at > (pending.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
              )
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM broker_activity_events bae
      WHERE bae.account_id = owner.account_id
        AND bae.recorded_at > (pending.evidence ->> 'baselineReconciledAt')::timestamptz
    )
    AND NOT EXISTS (
      SELECT 1 FROM broker_source_events bse
      LEFT JOIN broker_source_event_projections bsep USING (account_id, event_id)
      WHERE bse.account_id = owner.account_id
        AND bse.recorded_at >= (pending.evidence ->> 'baselineReconciledAt')::timestamptz
        AND (
          bse.event_kind <> 'TradeUpdate'
          OR bsep.fill_event_id IS NOT NULL
          OR (bsep.outcome IS NOT NULL AND bsep.outcome <> 'PROJECTED')
          OR (
            bsep.outcome IS NULL
            AND COALESCE(bse.notification ->> 'frameJson', '') !~ '"event"[[:space:]]*:[[:space:]]*"(canceled|pending_cancel)"'
          )
        )
    )
  )
`

const requireSettled = (pending: boolean) =>
  pending
    ? Effect.fail(
        new BrokerReadError({
          operation: 'preflight',
          kind: BrokerReadErrorKind.ObservationPending,
          retryable: true,
          message: 'Broker observation is awaiting a fresh post-mutation cut',
        }),
      )
    : Effect.void

export const makeCaptureLeaseStore = (
  ctx: BrokerObservationStoreContext,
  payloads: BrokerPayloadCache,
  cache: ValkeyCache['Service'],
) => {
  const { sql, accountId, sourceRevision, maximumAgeMs } = ctx
  let lastPublishedHistory:
    | {
        readonly core: BrokerHistoryCore
        readonly hash: string
        readonly key: string
        readonly wire: string
        readonly wireBytes: number
        readonly publishedAtMs: number
      }
    | undefined

  const clearPublishedHistory = () => {
    lastPublishedHistory = undefined
  }

  const activate = (nextPollNotBeforeMs: number) =>
    runBrokerObservationStore(
      sql.withTransaction(
        Effect.gen(function* () {
          clearPublishedHistory()
          yield* acquireExecutionWriterFence(sql)
          yield* sql`
            INSERT INTO broker_observations (account_id, source_revision, next_poll_not_before)
            VALUES (${accountId}, ${sourceRevision}, to_timestamp(${nextPollNotBeforeMs}::double precision / 1000.0))
            ON CONFLICT (account_id) DO UPDATE SET source_revision = EXCLUDED.source_revision,
              generation = broker_observations.generation + 1, available = false,
              poll_started_at = NULL, notification_fence_at = NULL, financial_reconciliation_fence_at = NULL,
              observed_at = NULL, completed_at = NULL, snapshot_hash = NULL, state_hash = NULL,
              protection_read_expires_at = NULL, protection_read_cost_ms = NULL, protection_read_claim_id = NULL,
              next_poll_not_before = GREATEST(broker_observations.next_poll_not_before,
                to_timestamp(${nextPollNotBeforeMs}::double precision / 1000.0))`
        }),
      ),
    )

  const invalidate = runBrokerObservationStore(
    sql`
    UPDATE broker_observations SET generation = generation + 1, available = false
    WHERE account_id = ${accountId}
  `.pipe(
      Effect.asVoid,
      Effect.ensuring(
        Effect.sync(() => {
          clearPublishedHistory()
          payloads.advanceAndClear()
        }),
      ),
    ),
  )

  const recoverUnfinished = (captureId: string) =>
    runBrokerObservationStore(
      sql`
    WITH owner AS (
      SELECT account_id, generation FROM broker_observations
      WHERE account_id = ${accountId} AND source_revision = ${sourceRevision}
      FOR UPDATE
    ), unfinished AS (
      SELECT capture.generation FROM broker_observation_captures AS capture
      JOIN owner ON owner.account_id = capture.account_id AND owner.generation = capture.generation
      WHERE capture.capture_id = ${captureId} AND NOT capture.settled
      FOR UPDATE OF capture
    )
    UPDATE broker_observations SET generation = generation + 1, available = false
    WHERE account_id = ${accountId} AND source_revision = ${sourceRevision}
      AND generation IN (SELECT generation FROM unfinished)
  `.pipe(Effect.asVoid),
    )

  const begin = (
    captureId: string,
    interruptedNotBeforeMs: number,
  ): Effect.Effect<BrokerObservationClaim, BrokerReadError> =>
    runBrokerObservationStore(
      sql.withTransaction(
        Effect.gen(function* () {
          // A fresh statement after taking this lock must see any just-committed scoped submit.
          const [locked] = yield* sql`SELECT account_id FROM broker_observations
          WHERE account_id = ${accountId} AND source_revision = ${sourceRevision} FOR UPDATE`
          if (locked === undefined)
            return yield* observationUnavailable('Broker observation owner is not active for this revision')
          return yield* sql`
    WITH owner AS (
      SELECT account_id, generation, source_revision, quota_generation,
        GREATEST(
          next_poll_not_before,
          (
            SELECT max(mutation.occurred_at) + ${mutationConsistencyDelayMs} * interval '1 millisecond'
            FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
            WHERE intent.account_id = broker_observations.account_id
              AND NOT ${readOnlyTerminalSubmitRecovery(sql)}
          ),
          (
            SELECT max(admitted_at) + ${mutationConsistencyDelayMs} * interval '1 millisecond'
            FROM jev_be30_commands
            WHERE account_id = broker_observations.account_id
          ),
          (
            SELECT max(requested_at) + ${mutationConsistencyDelayMs} * interval '1 millisecond'
            FROM native_protection_cancel_commands
            WHERE account_id = broker_observations.account_id
          ),
          (
            SELECT max(observed_at) + ${mutationConsistencyDelayMs} * interval '1 millisecond'
            FROM native_protection_cancel_receipts
            WHERE account_id = broker_observations.account_id
          )
        ) AS next_poll_not_before,
        clock_timestamp() AS checked_at FROM broker_observations
      WHERE account_id = ${accountId} AND source_revision = ${sourceRevision}
    ), pending_protection AS (
      SELECT max(pending.deadline) AS deadline FROM (
        SELECT LEAST(closure.expires_at, risk.expires_at,
          ${jsonbTimestamptz('closure.document', ClosureDocumentPaths.submissionCutoffAt)},
          COALESCE(
            GREATEST(
              ${jsonbTimestamptz('closure.document', ClosureDocumentPaths.commitDeadlineAt)},
              ${jsonbTimestamptz('closure.document', ClosureDocumentPaths.protectionCloseCheckedAt)}
                + ${jsonbInteger('closure.document', ClosureDocumentPaths.strategyProtocolMaximumQuoteAgeMs)} * interval '1 millisecond'
            ),
            ${jsonbTimestamptz('closure.document', ClosureDocumentPaths.commitDeadlineAt)}
          )
        ) AS deadline,
        proof.evidence AS evidence
        FROM owner
        JOIN autonomous_cycles AS cycle ON cycle.account_id = owner.account_id AND cycle.state = 'ACTIVE'
        JOIN intents AS intent ON intent.account_id = owner.account_id AND intent.cycle_id = cycle.cycle_id
        JOIN autonomous_cycle_paper_closures AS closure ON closure.cycle_id = cycle.cycle_id
        JOIN protection_release_proofs AS proof
          ON proof.proof_id = ${jsonbText('closure.document', ClosureDocumentPaths.protectionCloseProofId)}
        JOIN risk_decisions AS risk ON risk.decision_id = intent.risk_decision_id AND risk.intent_id = intent.intent_id
        WHERE intent.state = ${IntentState.IoStarted}
          AND ${jsonbValue('closure.document', ClosureDocumentPaths.orderedIntentIds)} = jsonb_build_array(intent.intent_id)
          AND owner.source_revision IS NOT DISTINCT FROM (proof.evidence #>> '{frontier,observationSourceRevision}')
          AND owner.quota_generation IS NOT DISTINCT FROM (proof.evidence #>> '{frontier,observationQuotaGeneration}')::bigint
        UNION ALL
        SELECT active.deadline, proof.evidence AS evidence
        FROM owner
        JOIN autonomous_cycles AS cycle ON cycle.account_id = owner.account_id AND cycle.state = 'ACTIVE'
        JOIN protection_release_close_plans AS plan ON plan.cycle_id = cycle.cycle_id
        JOIN protection_release_proofs AS proof ON proof.proof_id = plan.proof_id
        CROSS JOIN LATERAL (
          SELECT LEAST(
            ${jsonbTimestamptz('plan.document', ClosureDocumentPaths.expiresAt)},
            ${jsonbTimestamptz('plan.document', ClosureDocumentPaths.firstDeltaRiskDecisionExpiresAt)},
            ${jsonbTimestamptz('plan.document', ClosureDocumentPaths.submissionCutoffAt)},
            COALESCE(
              GREATEST(
                ${jsonbTimestamptz('plan.document', ClosureDocumentPaths.commitDeadlineAt)},
                ${jsonbTimestamptz('plan.document', ClosureDocumentPaths.protectionCloseCheckedAt)}
                  + ${jsonbInteger('plan.document', ClosureDocumentPaths.strategyProtocolMaximumQuoteAgeMs)} * interval '1 millisecond'
              ),
              ${jsonbTimestamptz('plan.document', ClosureDocumentPaths.commitDeadlineAt)}
            )
          ) AS deadline
        ) AS active
        WHERE NOT EXISTS (SELECT 1 FROM autonomous_cycle_paper_closures c WHERE c.cycle_id = cycle.cycle_id)
          AND owner.source_revision IS NOT DISTINCT FROM (proof.evidence #>> '{frontier,observationSourceRevision}')
          AND owner.quota_generation IS NOT DISTINCT FROM (proof.evidence #>> '{frontier,observationQuotaGeneration}')::bigint
        UNION ALL
        SELECT active.deadline, proof.evidence AS evidence
        FROM owner
        JOIN autonomous_cycles AS cycle ON cycle.account_id = owner.account_id AND cycle.state = 'ACTIVE'
        JOIN intents AS intent ON intent.account_id = owner.account_id AND intent.cycle_id = cycle.cycle_id
        JOIN native_protection_cancel_commands AS cmd
          ON cmd.intent_id = intent.intent_id AND cmd.account_id = intent.account_id AND cmd.exit_target IS NOT NULL
        JOIN protection_release_proofs AS proof
          ON proof.intent_id = cmd.intent_id AND proof.broker_order_id = cmd.broker_order_id AND proof.requested_at = cmd.requested_at
        CROSS JOIN LATERAL (
          SELECT LEAST(
            cycle.execution_close_at,
            COALESCE(
              GREATEST(
                (cmd.exit_target #>> '{commitDeadlineAt}')::timestamptz,
                (proof.evidence #>> '{readback,checkedAt}')::timestamptz
                  + (cmd.exit_target #>> '{evidence,protocol,maximumQuoteAgeMs}')::integer * interval '1 millisecond'
              ),
              (cmd.exit_target #>> '{commitDeadlineAt}')::timestamptz
            ),
            (proof.evidence #>> '{readback,checkedAt}')::timestamptz + ${protectionReleaseDispatchGraceMs} * interval '1 millisecond'
          ) AS deadline
        ) AS active
        WHERE NOT EXISTS (SELECT 1 FROM autonomous_cycle_paper_closures c WHERE c.cycle_id = cycle.cycle_id)
          AND NOT EXISTS (SELECT 1 FROM protection_release_close_plans p WHERE p.proof_id = proof.proof_id)
          AND owner.source_revision IS NOT DISTINCT FROM (proof.evidence #>> '{frontier,observationSourceRevision}')
          AND owner.quota_generation IS NOT DISTINCT FROM (proof.evidence #>> '{frontier,observationQuotaGeneration}')::bigint
      ) AS pending
      CROSS JOIN owner
      WHERE pending.deadline > execution_account_commit_now(owner.account_id)
        AND ${protectionReleaseProofStillLive(sql)}
    ), claimed AS (
      INSERT INTO broker_observation_captures (account_id, capture_id, generation)
      SELECT account_id, ${captureId}, generation + 1 FROM owner CROSS JOIN pending_protection
      WHERE next_poll_not_before <= checked_at AND pending_protection.deadline IS NULL
      ON CONFLICT DO NOTHING
      RETURNING account_id, generation
    ), reserved AS (
    UPDATE broker_observations SET generation = claimed.generation, quota_generation = claimed.generation,
      protection_read_expires_at = NULL, protection_read_cost_ms = NULL, protection_read_claim_id = NULL,
      next_poll_not_before = GREATEST(broker_observations.next_poll_not_before,
        to_timestamp(${interruptedNotBeforeMs}::double precision / 1000.0))
    FROM claimed WHERE broker_observations.account_id = claimed.account_id
    RETURNING broker_observations.generation,
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startedAt",
      (EXTRACT(EPOCH FROM broker_observations.next_poll_not_before) * 1000)::double precision AS "nextPollNotBeforeMs"
    )
    SELECT 'RESERVED' AS status, generation, "startedAt", "nextPollNotBeforeMs" FROM reserved
    UNION ALL
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM broker_observation_captures WHERE account_id = owner.account_id AND capture_id = ${captureId}
    ) THEN 'ALREADY_CLAIMED' ELSE 'QUOTA_WAIT' END AS status,
      NULL::integer AS generation, NULL::text AS "startedAt",
      ceil(EXTRACT(EPOCH FROM GREATEST(next_poll_not_before, pending_protection.deadline)) * 1000)::double precision
        AS "nextPollNotBeforeMs"
    FROM owner CROSS JOIN pending_protection WHERE NOT EXISTS (SELECT 1 FROM reserved)
  `.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(claimRows, strictParseOptions)),
            Effect.flatMap((rows) =>
              Effect.gen(function* () {
                const row = rows[0]
                if (row === undefined)
                  return yield* observationUnavailable('Broker observation owner is not active for this revision')
                if (row.status === BrokerObservationClaimStatus.Reserved)
                  return {
                    status: row.status,
                    ticket: { generation: row.generation, startedAt: row.startedAt },
                    nextPollNotBeforeMs: row.nextPollNotBeforeMs,
                  }
                if (row.status === BrokerObservationClaimStatus.AlreadyClaimed) yield* recoverUnfinished(captureId)
                return { status: row.status, nextPollNotBeforeMs: row.nextPollNotBeforeMs }
              }),
            ),
          )
        }),
      ),
    )

  const captureClaimCte = (ticket: BrokerObservationTicket) => sql`
    capture_claim AS MATERIALIZED (
      SELECT
        claimed_at,
        claimed_at - ${mutationConsistencyDelayMs} * interval '1 millisecond' AS mutation_cutoff_at
      FROM broker_observation_captures
      WHERE account_id = ${accountId} AND generation = ${ticket.generation}
    )`

  // PostgreSQL can answer the per-account max() probes from the latest index entry.
  // NOT EXISTS with a claim-derived cutoff can instead scan the account's entire history.
  const ticketUnfencedConditions = (ticket: BrokerObservationTicket) => sql`
      account_id = ${accountId} AND source_revision = ${sourceRevision} AND generation = ${ticket.generation}
        AND (poll_started_at IS NULL OR poll_started_at <= ${ticket.startedAt}::timestamptz)
        AND NOT COALESCE((
          SELECT true FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
          WHERE intent.account_id = ${accountId}
            AND mutation.occurred_at >= (SELECT mutation_cutoff_at FROM capture_claim)
            AND NOT ${readOnlyTerminalSubmitRecovery(sql)}
          ORDER BY mutation.occurred_at DESC LIMIT 1
        ), false)
        AND NOT EXISTS (
          SELECT 1 FROM jev_be30_commands
          WHERE account_id = ${accountId}
            AND admitted_at >= (SELECT mutation_cutoff_at FROM capture_claim)
        )
        AND NOT COALESCE((
          SELECT max(requested_at) FROM native_protection_cancel_commands
          WHERE account_id = ${accountId}
        ) >= (SELECT mutation_cutoff_at FROM capture_claim), false)
        AND NOT COALESCE((
          SELECT max(observed_at) FROM native_protection_cancel_receipts
          WHERE account_id = ${accountId}
        ) >= (SELECT mutation_cutoff_at FROM capture_claim), false)
        AND NOT COALESCE((
          SELECT max(observed_at) FROM broker_events
          WHERE account_id = ${accountId}
        ) > ${ticket.startedAt}::timestamptz, false)
        AND NOT COALESCE((
          SELECT max(recorded_at) FROM broker_source_events
          WHERE account_id = ${accountId}
        ) > (SELECT claimed_at FROM capture_claim), false)
        AND NOT COALESCE((
          SELECT max(recorded_at) FROM broker_activity_events
          WHERE account_id = ${accountId}
        ) > (SELECT claimed_at FROM capture_claim), false)`

  const isTicketUnfenced = (ticket: BrokerObservationTicket): Effect.Effect<boolean, BrokerReadError> =>
    runBrokerObservationStore(
      sql`
        WITH ${captureClaimCte(ticket)}
        SELECT EXISTS (
          SELECT 1 FROM broker_observations
          WHERE ${ticketUnfencedConditions(ticket)}
        ) AS unfenced
      `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ unfenced: Schema.Boolean })]), strictParseOptions),
        ),
        Effect.map(([row]) => row.unfenced),
      ),
    )

  const publish = (
    ticket: BrokerObservationTicket,
    value: ObservedBrokerSnapshot,
    nextPollNotBeforeMs: number,
    protectionAllowance?: ProtectionReadAllowance,
  ) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const decoded = yield* decodeObservedBrokerSnapshotEffect(value)
        if (Result.isFailure(decoded))
          return yield* observationUnavailable(
            'Broker observation cannot be published because decoding failed',
            decoded.failure,
          )
        yield* validateObservedBrokerSnapshot(value, accountId, yield* currentUtcInstant, maximumAgeMs)
        if (value.startedAt !== ticket.startedAt)
          return yield* observationUnavailable('Broker poll start does not match its durable ticket')
        const nowIso = yield* currentUtcInstant
        const nowMs = Date.parse(nowIso)
        const ttlMs = Math.floor(maximumAgeMs - (nowMs - Date.parse(value.observedAt)))
        let snapshotJson: string
        let snapshotHash: string
        let snapshotBytes: number
        let historyWrite: { readonly key: string; readonly value: string; readonly ttlMs: number } | undefined
        let nextPublishedHistory = lastPublishedHistory
        let historyWireBytes = 0
        if (shouldSplitBrokerSnapshot(value)) {
          let historyCore: BrokerHistoryCore
          let historyHash: string
          let historyKey: string
          let historyWire: string
          if (
            lastPublishedHistory !== undefined &&
            historyMatchesCore(value.snapshot.history, lastPublishedHistory.core)
          ) {
            historyCore = lastPublishedHistory.core
            historyHash = lastPublishedHistory.hash
            historyKey = lastPublishedHistory.key
            historyWire = lastPublishedHistory.wire
            historyWireBytes = lastPublishedHistory.wireBytes
          } else {
            historyCore = extractBrokerHistoryCore(value.snapshot.history)
            const encodedHistory = yield* encodeHistoryCoreWire(historyCore)
            historyHash = encodedHistory.hash
            historyKey = yield* Effect.fromResult(payloads.payloadKey('history', historyHash))
            historyWire = encodedHistory.wire
            historyWireBytes = encodedHistory.wireBytes
          }
          const needsHistoryWrite =
            lastPublishedHistory === undefined ||
            lastPublishedHistory.hash !== historyHash ||
            nowMs - lastPublishedHistory.publishedAtMs >= HISTORY_REFRESH_INTERVAL_MS
          if (needsHistoryWrite) {
            historyWrite = { key: historyKey, value: historyWire, ttlMs: HISTORY_KEY_TTL_MS }
          }
          nextPublishedHistory = {
            core: historyCore,
            hash: historyHash,
            key: historyKey,
            wire: historyWire,
            wireBytes: historyWireBytes,
            publishedAtMs: needsHistoryWrite ? nowMs : lastPublishedHistory!.publishedAtMs,
          }
          const envelope = buildBrokerSnapshotEnvelopeV2(value, historyHash)
          const encodedEnvelope = yield* canonicalJsonWithHashV1Effect(envelope)
          snapshotJson = encodedEnvelope.body
          snapshotHash = encodedEnvelope.hash
          snapshotBytes = encodedEnvelope.byteLength
        } else {
          const encodedInline = yield* canonicalJsonWithHashV1Effect(value)
          snapshotJson = encodedInline.body
          snapshotHash = encodedInline.hash
          snapshotBytes = encodedInline.byteLength
        }
        if (snapshotBytes >= 65_536) yield* yieldToEventLoop
        const state = { snapshotHash, state: observedBrokerState(value) }
        const { body: stateJson, hash: stateHash, byteLength: stateBytes } = yield* canonicalJsonWithHashV1Effect(state)
        yield* Effect.annotateCurrentSpan({
          'bayn.broker.snapshot_bytes': snapshotBytes,
          'bayn.broker.state_bytes': stateBytes,
          ...(historyWireBytes > 0
            ? {
                'bayn.broker.history_wire_bytes': historyWireBytes,
                'bayn.broker.history_written': historyWrite !== undefined,
              }
            : {}),
        })
        // Publish acknowledged immutable payloads before exposing their durable fenced references.
        const snapshotKey = yield* Effect.fromResult(payloads.payloadKey('snapshot', snapshotHash))
        const stateKey = yield* Effect.fromResult(payloads.payloadKey('state', stateHash))
        const writes =
          historyWrite === undefined
            ? [
                { key: snapshotKey, value: snapshotJson, ttlMs },
                { key: stateKey, value: stateJson, ttlMs },
              ]
            : [
                historyWrite,
                { key: snapshotKey, value: snapshotJson, ttlMs },
                { key: stateKey, value: stateJson, ttlMs },
              ]
        yield* cache.putAll(writes).pipe(Effect.tapError(() => Effect.sync(clearPublishedHistory)))
        lastPublishedHistory = nextPublishedHistory
        const rows = yield* sql`
      WITH ${captureClaimCte(ticket)}, published AS (
      UPDATE broker_observations SET available = true, poll_started_at = ${value.startedAt}::timestamptz,
        observed_at = ${value.observedAt}::timestamptz, completed_at = ${value.completedAt}::timestamptz,
        snapshot_hash = ${snapshotHash}, state_hash = ${stateHash},
        notification_fence_at = (SELECT claimed_at FROM capture_claim),
        protection_read_expires_at = to_timestamp(${protectionAllowance?.expiresAtMs ?? null}::double precision / 1000.0),
        protection_read_cost_ms = ${protectionAllowance?.requestCostMs ?? null}::integer,
        next_poll_not_before = to_timestamp(${nextPollNotBeforeMs}::double precision / 1000.0)
      WHERE ${ticketUnfencedConditions(ticket)}
      RETURNING account_id
      )
      UPDATE broker_observation_captures SET settled = true
      WHERE account_id = ${accountId} AND generation = ${ticket.generation}
        AND EXISTS (SELECT 1 FROM published)
      RETURNING account_id
    `
        return rows.length === 1 ? snapshotHash : undefined
      }),
    )

  const failed = (
    ticket: BrokerObservationTicket,
    nextPollNotBeforeMs: number,
    protectionAllowance?: ProtectionReadAllowance,
  ) =>
    runBrokerObservationStore(
      sql`
    WITH failed AS (
    UPDATE broker_observations SET
      available = CASE WHEN generation = ${ticket.generation} THEN false ELSE available END,
      poll_started_at = CASE WHEN generation = ${ticket.generation} THEN ${ticket.startedAt}::timestamptz ELSE poll_started_at END,
      completed_at = CASE WHEN generation = ${ticket.generation} THEN NULL ELSE completed_at END,
      protection_read_expires_at = CASE WHEN protection_read_claim_id IS NULL
        THEN to_timestamp(${protectionAllowance?.expiresAtMs ?? null}::double precision / 1000.0)
        ELSE protection_read_expires_at END,
      protection_read_cost_ms = CASE WHEN protection_read_claim_id IS NULL
        THEN ${protectionAllowance?.requestCostMs ?? null}::integer
        ELSE protection_read_cost_ms END,
      next_poll_not_before = to_timestamp(${nextPollNotBeforeMs}::double precision / 1000.0)
    WHERE account_id = ${accountId} AND source_revision = ${sourceRevision} AND quota_generation = ${ticket.generation}
    RETURNING account_id
    )
    UPDATE broker_observation_captures SET settled = true
    WHERE account_id = ${accountId} AND generation = ${ticket.generation}
  `.pipe(Effect.asVoid),
    )

  const readProjection = (intentId: string | null, mode: 'history' | 'state') =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const rows = yield* sql`
      SELECT generation, snapshot_hash, state_hash,
        ${mode === 'state' ? unreconciledCashFeeCount(sql, accountId) : sql`0`} AS "postedCashFeeCount",
        to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "observedAt"
      FROM broker_observations
      WHERE ${availableProjection(ctx, intentId)}
    `.pipe(Effect.flatMap(decodeProjectionRows))
        const row = rows[0]
        if (row === undefined) {
          const now = yield* currentUtcInstant
          // This second snapshot can explain a rejection or prove a pending cut. It can never admit one.
          // The ordered probe lets the time index rule out older mutations without scanning their entire history.
          const [pending] = yield* sql`
            WITH latest AS (
              SELECT generation, snapshot_hash, state_hash, observed_at, poll_started_at, completed_at,
                notification_fence_at, financial_reconciliation_fence_at, available,
                CASE
                  WHEN source_revision <> ${sourceRevision} THEN 'foreign-revision'
                  WHEN poll_started_at IS NULL THEN 'unpublished'
                  WHEN completed_at IS NULL OR observed_at IS NULL THEN 'incomplete'
                  WHEN completed_at > ${now}::timestamptz OR completed_at < poll_started_at THEN 'invalid-clock'
                  WHEN observed_at <= ${now}::timestamptz - ${maximumAgeMs} * interval '1 millisecond' THEN 'expired'
                END AS rejected
              FROM broker_observations WHERE account_id = ${accountId}
            )
            SELECT coalesce(rejected, CASE WHEN available THEN 'available' ELSE 'invalidated' END) AS status, generation,
              CASE WHEN rejected IS NULL THEN snapshot_hash END AS snapshot_hash,
              CASE WHEN rejected IS NULL THEN state_hash END AS state_hash,
              CASE WHEN rejected IS NULL THEN to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS "observedAt",
              rejected IS NULL AND (
                COALESCE((
                  SELECT true FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
                  WHERE intent.account_id = ${accountId} AND mutation.occurred_at >= poll_started_at
                    AND NOT ${readOnlyTerminalSubmitRecovery(sql)}
                  ORDER BY mutation.occurred_at DESC LIMIT 1
                ), false)
                OR EXISTS (
                  SELECT 1 FROM jev_be30_commands
                  WHERE account_id = ${accountId} AND admitted_at >= poll_started_at
                )
                OR COALESCE((
                  SELECT max(requested_at) FROM native_protection_cancel_commands
                  WHERE account_id = ${accountId}
                ) >= poll_started_at, false)
                OR COALESCE((
                  SELECT max(observed_at) FROM native_protection_cancel_receipts
                  WHERE account_id = ${accountId}
                ) >= poll_started_at, false)
              ) AS "newerMutation",
              rejected IS NULL AND COALESCE((SELECT max(observed_at) FROM broker_events
                WHERE account_id = ${accountId}) > completed_at, false) AS "newerBrokerEvent",
              rejected IS NULL AND (
                COALESCE((SELECT max(recorded_at) FROM broker_source_events
                  WHERE account_id = ${accountId}) > notification_fence_at, false)
                OR COALESCE((SELECT max(recorded_at) FROM broker_activity_events
                  WHERE account_id = ${accountId}) > notification_fence_at, false)
              ) AS "newerNotification"
            FROM latest
          `.pipe(Effect.flatMap(decodeLatestProjection))
          if (
            pending === undefined ||
            !(pending.newerMutation || pending.newerBrokerEvent || pending.newerNotification)
          ) {
            return yield* new BrokerReadError({
              operation: 'preflight',
              kind: BrokerReadErrorKind.Timeout,
              retryable: true,
              observationFailure: 'NO_ADMISSIBLE_CUT',
              message:
                pending?.status === 'foreign-revision'
                  ? 'Broker observation source revision differs from this runtime'
                  : `Broker observation rejected (latest projection: ${pending?.status ?? 'absent'})`,
            })
          }
          if (pending.snapshot_hash === null || pending.state_hash === null || pending.observedAt === null)
            return yield* observationUnavailable('Broker observation metadata is absent')
          yield* Effect.annotateCurrentSpan({
            'bayn.broker.observation.pending.newer_mutation': pending.newerMutation,
            'bayn.broker.observation.pending.newer_broker_event': pending.newerBrokerEvent,
            'bayn.broker.observation.pending.newer_notification': pending.newerNotification,
          }).pipe(Effect.catchDefect(() => Effect.void))
          return {
            generation: pending.generation,
            snapshot_hash: pending.snapshot_hash,
            state_hash: pending.state_hash,
            observedAt: pending.observedAt,
            postedCashFeeCount: 0,
            pending: true,
          }
        }
        // Keep an expired available cut distinct from NO_ADMISSIBLE_CUT: recovery
        // uses that marker to retain its post-mutation cadence. Its cache TTL has
        // already elapsed, so reject before attempting either materialization.
        const now = yield* currentUtcInstant
        if (Date.parse(now) - Date.parse(row.observedAt) >= maximumAgeMs)
          return yield* observationUnavailable('Broker observation rejected: stale-observation')
        return { ...row, pending: false }
      }).pipe(withObservedStage('bayn.broker.observation.fence', { dependency: 'postgresql' })),
    )

  const isSnapshotAvailable = (snapshotHash: string) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const now = yield* currentUtcInstant
        const [row] = yield* sql`
          SELECT EXISTS (
            SELECT 1 FROM broker_observations
            WHERE ${freshAvailableProjection(ctx, snapshotHash, now)}
          ) AS available
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Tuple([Schema.Struct({ available: Schema.Boolean })]),
              strictParseOptions,
            ),
          ),
        )
        return row.available
      }),
    )

  const isMutationRefreshCovered = (snapshotHash: string) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const now = yield* currentUtcInstant
        const [row] = yield* sql`
          SELECT EXISTS (
            SELECT 1 FROM broker_observations
            WHERE ${freshAvailableProjection(ctx, snapshotHash, now)}
              AND notification_fence_at IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
                WHERE intent.account_id = ${accountId}
                  AND mutation.occurred_at + ${mutationConsistencyDelayMs} * interval '1 millisecond' >= broker_observations.notification_fence_at
                  AND NOT ${readOnlyTerminalSubmitRecovery(sql)}
              )
              AND NOT EXISTS (
                SELECT 1 FROM jev_be30_commands
                WHERE account_id = ${accountId}
                  AND admitted_at + ${mutationConsistencyDelayMs} * interval '1 millisecond' >= broker_observations.notification_fence_at
              )
              AND NOT EXISTS (
                SELECT 1 FROM native_protection_cancel_commands
                WHERE account_id = ${accountId}
                  AND requested_at + ${mutationConsistencyDelayMs} * interval '1 millisecond' >= broker_observations.notification_fence_at
              )
              AND NOT EXISTS (
                SELECT 1 FROM native_protection_cancel_receipts
                WHERE account_id = ${accountId}
                  AND observed_at + ${mutationConsistencyDelayMs} * interval '1 millisecond' >= broker_observations.notification_fence_at
              )
          ) AS covered
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ covered: Schema.Boolean })]), strictParseOptions),
          ),
        )
        return row.covered
      }),
    )

  const isReconciliationCurrent = (cut: BrokerObservationCut, version: BrokerStateVersion) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const now = yield* currentUtcInstant
        const [row] = yield* sql`
          SELECT EXISTS (SELECT 1 FROM broker_observations
            WHERE ${freshAvailableProjection(ctx, cut.snapshotHash, now)}
              AND generation = ${cut.generation}
              AND notification_fence_at IS NOT NULL
              AND financial_reconciliation_fence_at = notification_fence_at
              AND ${brokerReconciliationVersionMatches(sql, accountId, version, null)}
          ) AS reusable
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ reusable: Schema.Boolean })]), strictParseOptions),
          ),
        )
        return row.reusable
      }),
    )

  const readObservation = runBrokerObservationStore(
    Effect.gen(function* () {
      const epoch = payloads.currentEpoch()
      const row = yield* readProjection(null, 'history')
      const value = yield* payloads.snapshotPayload.read(row.snapshot_hash, epoch)
      const validated = yield* validateObservedBrokerSnapshot(value, accountId, yield* currentUtcInstant, maximumAgeMs)
      yield* requireSettled(row.pending)
      yield* requireSettledCashFees(validated)
      return { row, observation: validated }
    }),
  )

  const read = readObservation.pipe(Effect.map(({ observation }) => observation))

  const readForReconciliation = readObservation.pipe(
    Effect.map(({ row, observation }) => ({
      observation,
      cut: { generation: row.generation, snapshotHash: row.snapshot_hash },
      // The generation and materialization identity bind completion to the exact cut that reconciliation read.
      // A concurrent source event rotates the generation in its insertion transaction, so this update then becomes
      // a conservative no-op and the replacement capture must reconcile before its session can use the fast lane.
      complete: runBrokerObservationStore(
        sql`UPDATE broker_observations
          SET financial_reconciliation_fence_at = notification_fence_at
          WHERE account_id = ${accountId} AND source_revision = ${sourceRevision}
            AND generation = ${row.generation} AND snapshot_hash = ${row.snapshot_hash}
            AND available AND notification_fence_at IS NOT NULL`.pipe(Effect.asVoid),
      ),
    })),
  )

  const readState = (intentId: string | null) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const epoch = payloads.currentEpoch()
        const row = yield* readProjection(intentId, 'state')
        const value = yield* payloads.statePayload.read(row.state_hash, epoch)
        if (value.snapshotHash !== row.snapshot_hash)
          return yield* observationUnavailable('Broker state does not belong to the fenced snapshot')
        const validated = yield* validateObservedBrokerState(
          value.state,
          accountId,
          yield* currentUtcInstant,
          maximumAgeMs,
        )
        yield* requireSettled(row.pending)
        // Keep the hashed capture unchanged. Only readiness and submission wait for posted debits:
        // full reconciliation must still read each new cash observation to detect drift or settlement.
        const state =
          row.postedCashFeeCount === 0
            ? validated
            : {
                ...validated,
                pendingCashFeeCount: validated.pendingCashFeeCount + row.postedCashFeeCount,
              }
        if (intentId !== null) yield* requireSettledCashFees(state)
        return state
      }),
    )

  return {
    activate,
    begin,
    isTicketUnfenced,
    publish,
    failed,
    interrupt: recoverUnfinished,
    invalidate,
    isSnapshotAvailable,
    isMutationRefreshCovered,
    isReconciliationCurrent,
    read,
    readForReconciliation,
    readState: readState(null),
    readForSubmit: readState,
  }
}

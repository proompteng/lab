import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect, Layer, Redacted, Result, Schema } from 'effect'

import auditReaderGrants from '../../migrations/0226_audit_reader_grants'
import auditReaderViewGrant from '../../migrations/0227_audit_reader_view_grant'
import executionQualityBenchmarkNotional from '../../migrations/0231_execution_quality_benchmark_notional'
import executionDecisionReferenceTargets from '../../migrations/0232_execution_decision_reference_targets'
import researchExperiments from '../../migrations/0233_research_experiments'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { makeCycleExecutionPolicyFromModel, makeExecutionCalendarObservation } from '@/src/cycle/construction'
import { CycleState } from '@/src/cycle/model'
import { makeInitialCycle } from '@/src/cycle/store/decisions'
import { auditReaderGrantedRelnames } from '@/src/db/audit-reader-allowlist.test-support'
import { decodeExecutionCycleClosureResult, makeExecutionCycleClosure } from '@/src/db/execution-cycle-closure'
import { migrationLoader } from '@/src/db/migrations'
import { postgresMigrations } from '@/src/db/postgres-migrations'
import { provideTestLayer } from '@/src/effect-test-support'
import {
  Authority,
  Broker,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  intentPlanSchemaVersion,
} from '@/src/execution/contracts'
import { deriveExecutionIntentPricing } from '@/src/execution/intent-pricing'
import { makeExecutionIntentFromDecodedPlan } from '@/src/execution/intents/domain'
import { legacyCycleClosureSchemaVersion } from '@/src/execution/legacy-wire'
import { bindCycleExecutionSession } from '@/src/execution-session'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { quantizeInstrumentPriceMicros } from '@/src/broker/alpaca-price'
import { retainedJevProtocolV44Document, jevBehaviorHash, retainedJevProtocolV43Document } from '@/src/jev/protocol'
import { IntradaySnapshotPurpose } from '@/src/market-data/intraday/model'
import { BrokerMode, StateSchema } from '@/src/risk'
import { constructExecutionDecision as buildExecutionDecision } from '@/src/shadow-decision'
import {
  ExecutionMarketDataBindingSchema,
  reconciledPositionLiquidationBindingSchemaVersion,
  type ExecutionDecisionDocument,
} from '@/src/shadow-decision-contract'
import { reconciledStateHash } from '@/src/simulation-reconciliation/broker-model'
import { makePersistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import {
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  reconciledPositionReferencePricesSchemaVersion,
  type QuoteBoundTargetPlannerInput,
} from '@/src/target-planner/index'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { prepareClonedPostgres } from '@/src/testing/postgres-template.test-support'
import { utcInstantFromEpochMillis } from '@/src/time'
import {
  CalibrationCashFeeStatus,
  CalibrationInventoryStatus,
  CalibrationNativeOutcome,
  CalibrationNativeOutcomeDetail,
  CalibrationSetup,
  CalibrationV44FailureReason,
  CalibrationVerificationLevel,
  calibrationInventorySqlPath,
  decodeJevCalibrationInventory,
  readCalibrationInventorySql,
  readJevCalibrationInventory,
} from './calibration-inventory'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe

const testLayer = (url: string = localPostgresTestUrl(baynTestPostgresUrl).toString()) =>
  PgClient.layer({
    url: Redacted.make(url),
    maxConnections: 1,
  }).pipe(Layer.provideMerge(NodeServices.layer))

const v44ParameterHash = Result.getOrThrow(canonicalHashV1Result(retainedJevProtocolV44Document))
const v44ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: v44ParameterHash,
    parameterSchemaVersion: retainedJevProtocolV44Document.schemaVersion,
  }),
)
const v43ParameterHash = Result.getOrThrow(canonicalHashV1Result(retainedJevProtocolV43Document))
const v43ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: v43ParameterHash,
    parameterSchemaVersion: retainedJevProtocolV43Document.schemaVersion,
  }),
)

const createAuditRole = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  yield* sql`CREATE ROLE bayn_audit_ro LOGIN NOINHERIT`
  yield* sql`REVOKE USAGE ON SCHEMA public FROM PUBLIC`
  yield* auditReaderGrants
  yield* auditReaderViewGrant
  yield* executionQualityBenchmarkNotional
  yield* executionDecisionReferenceTargets
  yield* researchExperiments
})

const makeSeq = () => {
  let next = 0
  return () => ++next
}

// Deterministic incompressible padding (~160 KB) to exercise real PostgreSQL TOAST decompression.
const makeToastedPadding = (): string => {
  const chunks: string[] = []
  for (let index = 0; index < 2560; index++) {
    chunks.push(sha256(`toast-chunk:${index}`))
  }
  return chunks.join('')
}

const seedGeneration = (
  accountId: string,
  generationHash: string,
  authorityVersion: number,
  activatedAt: string,
  options: {
    readonly protocol?: {
      readonly schemaVersion: string
      readonly parameterHash: string
      readonly protocolHash: string
    }
    readonly riskPolicyHash?: string
    readonly researchPlanHash?: string
    readonly previousObserveHash?: string
    readonly skipObserve?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const protocol = options.protocol ?? {
      schemaVersion: retainedJevProtocolV44Document.schemaVersion,
      parameterHash: v44ParameterHash,
      protocolHash: v44ProtocolHash,
    }
    const observeHash = options.previousObserveHash ?? sha256(`obs:${generationHash}`)
    const reconciliationId = sha256(`rec:${generationHash}`)
    const digest = sha256(`dig:${generationHash}`)
    const riskPolicyHash = options.riskPolicyHash ?? digest
    const researchPlanHash = options.researchPlanHash ?? digest
    yield* sql`
      INSERT INTO public.reconciliations (
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at
      ) VALUES (
        ${reconciliationId}, 'bayn.paper-reconciliation.v1', ${accountId},
        ${digest}, ${digest}, ${digest}, 'EXACT', '[]', ${activatedAt}
      )
    `
    if (options.skipObserve !== true) {
      yield* sql`
        INSERT INTO public.authority_generations (
          generation_hash, schema_version, maximum, authority_version, activated_at
        ) VALUES (${observeHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', ${authorityVersion}, ${activatedAt})
      `
    }
    yield* sql`
      INSERT INTO public.authority_generations (
        generation_hash, schema_version, activation_schema_version, previous_generation_hash,
        maximum, authority_version, activation_source_revision, activation_image_repository,
        activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
        strategy_parameter_schema_version, strategy_protocol_hash, account_id,
        broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
        risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
        research_plan_hash, activated_at
      ) VALUES (
        ${generationHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
        ${observeHash}, 'PAPER', ${authorityVersion + 1}, ${digest.slice(0, 40)},
        'registry.example/bayn', ${`sha256:${digest}`}, 'jev', ${jevBehaviorHash},
        ${protocol.parameterHash}, ${protocol.schemaVersion}, ${protocol.protocolHash},
        ${accountId}, 'bayn.broker-identity.v2', ${digest}, 'alpaca', 'sandbox',
        ${riskPolicyHash}, ${digest}, ${reconciliationId}, ${digest}, ${researchPlanHash}, ${activatedAt}
      )
    `
  })

const seedObserveRetirement = (input: {
  readonly previousGenerationHash: string
  readonly observeGenerationHash: string
  readonly authorityVersion: number
  readonly retiredAt: string
  readonly accountId?: string | null
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* sql`
      INSERT INTO public.authority_generations (
        generation_hash, schema_version, previous_generation_hash, maximum,
        authority_version, account_id, activated_at
      ) VALUES (
        ${input.observeGenerationHash}, 'bayn.authority-generation-history.v1',
        ${input.previousGenerationHash}, 'OBSERVE', ${input.authorityVersion},
        ${input.accountId ?? null}, ${input.retiredAt}
      )
    `
  })

const seedReconciliation = (input: {
  readonly accountId: string
  readonly tag: string
  readonly reconciledAt: string
  readonly status?: ReconciliationStatus
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const status = input.status ?? ReconciliationStatus.Exact
    const reconciliationId = sha256(`rec:${input.accountId}:${input.tag}:${input.reconciledAt}`)
    const expectedHash = sha256(`rec-exp:${reconciliationId}`)
    const observedHash = status === ReconciliationStatus.Exact ? expectedHash : sha256(`rec-obs:${reconciliationId}`)
    const contentHash = sha256(`rec-content:${reconciliationId}`)
    const discrepancies = status === ReconciliationStatus.Exact ? [] : [{ field: 'cash', diff: '1' }]
    yield* sql`
      INSERT INTO public.reconciliations (
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at
      ) VALUES (
        ${reconciliationId}, 'bayn.paper-reconciliation.v1', ${input.accountId},
        ${expectedHash}, ${observedHash}, ${contentHash}, ${status},
        ${sql.json(discrepancies)}, ${input.reconciledAt}
      )
    `
  })

const seedEvent = (
  seq: () => number,
  kind: 'ORDER' | 'FILL',
  accountId: string,
  key: string,
  occurredAt: string,
  observedAt: string = occurredAt,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const eventId = sha256(`${accountId}:${kind}:${key}`)
    yield* sql`
      INSERT INTO public.broker_events (
        event_id, schema_version, content_hash, event_kind, broker,
        account_id, source_event_id, source_sequence, occurred_at, observed_at
      ) VALUES (
        ${eventId}, 'bayn.paper-broker-event.v1', ${sha256(`c:${eventId}`)}, ${kind}, ${Broker.Alpaca},
        ${accountId}, ${`${kind.toLowerCase()}:${key}`}, ${seq()}, ${occurredAt}, ${observedAt}
      )
    `
    return eventId
  })

const seedOrder = (
  seq: () => number,
  input: {
    readonly accountId: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly intentId: string | null
    readonly symbol: string
    readonly side: OrderSide
    readonly orderType?: 'MARKET' | 'LIMIT' | 'STOP_LIMIT'
    readonly timeInForce?: 'DAY' | 'IOC'
    readonly quantityAtoms?: string
    readonly filledQuantityAtoms?: string
    readonly limitPriceMicros: string | null
    readonly stopPriceMicros?: string | null
    readonly parentBrokerOrderId?: string | null
    readonly status?: OrderStatus
    readonly at: string
  },
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const qty = input.quantityAtoms ?? '1000000000'
    const eventId = yield* seedEvent(seq, 'ORDER', input.accountId, `${input.brokerOrderId}:${input.at}`, input.at)
    yield* sql`
      INSERT INTO public.orders (
        event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
        symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
        limit_price_micros, stop_price_micros, parent_broker_order_id, status, broker_updated_at
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.order.v3', ${input.brokerOrderId}, ${input.clientOrderId},
        ${input.intentId}, ${input.symbol}, ${input.side}, ${input.orderType ?? 'LIMIT'}, ${input.timeInForce ?? 'DAY'},
        ${qty}, ${input.filledQuantityAtoms ?? qty}, ${input.limitPriceMicros},
        ${input.stopPriceMicros ?? null}, ${input.parentBrokerOrderId ?? null},
        ${input.status ?? OrderStatus.Filled}, ${input.at}
      )
    `
  })

const seedFill = (
  seq: () => number,
  input: {
    readonly accountId: string
    readonly fillId: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly intentId: string | null
    readonly symbol: string
    readonly side: OrderSide
    readonly quantityAtoms?: string
    readonly priceAtoms: string
    readonly feeMicros?: string
    readonly at: string
    readonly occurredAt?: string
    readonly sourceTimestamp?: string
    readonly omitReceipt?: boolean
    readonly receiptRecordedAt?: string
    readonly shortPosition?: boolean
    readonly realizedPnlMicros?: string
  },
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const qty = input.quantityAtoms ?? '1000000000'
    const feeStr = input.feeMicros ?? '0'
    const occurredAt = input.occurredAt ?? input.at
    const sourceTs = input.sourceTimestamp ?? input.at
    const eventId = yield* seedEvent(seq, 'FILL', input.accountId, input.fillId, occurredAt)
    yield* sql`
      INSERT INTO public.fills (
        event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
        intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.fill.v2', ${input.fillId}, ${input.brokerOrderId},
        ${input.clientOrderId}, ${input.intentId}, ${input.symbol}, ${input.side},
        ${qty}, ${input.priceAtoms}, ${feeStr}, ${sourceTs}
      )
    `
    const notional = (BigInt(qty) * BigInt(input.priceAtoms) + 500_000_000_000n) / 1_000_000_000_000n
    const fee = BigInt(feeStr)
    const pnl = BigInt(input.realizedPnlMicros ?? '0')
    const isShort = input.shortPosition === true
    const schemaVersion = isShort ? 'bayn.equity-short-accounting-transaction.v1' : 'bayn.accounting-transaction.v2'
    const qtyDelta = input.side === OrderSide.Buy ? qty : `-${qty}`
    const basis = isShort
      ? input.side === OrderSide.Sell
        ? notional
        : notional + pnl
      : input.side === OrderSide.Buy
        ? notional
        : notional - pnl
    const basisDelta = input.side === OrderSide.Buy ? basis : -basis
    const cashDelta = input.side === OrderSide.Buy ? -(notional + fee) : notional - fee
    yield* sql`
      INSERT INTO public.accounting_transactions (
        transaction_id, schema_version, broker_event_id, intent_id, account_id,
        symbol, side, quantity_atoms, price_atoms, notional_micros, fee_micros,
        cost_basis_micros, realized_pnl_micros, quantity_delta_atoms, cost_basis_delta_micros,
        cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
      ) VALUES (
        ${eventId}, ${schemaVersion}, ${eventId}, ${input.intentId}, ${input.accountId},
        ${input.symbol}, ${input.side}, ${qty}, ${input.priceAtoms},
        ${notional.toString()}, ${feeStr}, ${basis.toString()}, ${pnl.toString()},
        ${qtyDelta}, ${basisDelta.toString()}, ${cashDelta.toString()}, ${eventId}, ${eventId}, ${occurredAt}
      )
    `
    if (input.omitReceipt !== true) {
      yield* sql`
        INSERT INTO public.accounting_receipts (
          receipt_id, schema_version, intent_id, broker_event_id,
          tigerbeetle_cluster_id, tigerbeetle_ledger, account_ids, transfer_ids,
          debit_micros, credit_micros, content_hash, recorded_at
        ) VALUES (
          ${eventId}, 'bayn.paper-accounting-receipt.v1', ${input.intentId}, ${eventId},
          1, 1, ARRAY[1, 2]::numeric[], ARRAY[${seq()}]::numeric[],
          ${notional.toString()}, ${notional.toString()}, ${eventId}, ${input.receiptRecordedAt ?? occurredAt}
        )
      `
    }
  })

const seedOrderAndFill = (
  seq: () => number,
  input: {
    readonly accountId: string
    readonly tag: string
    readonly intentId: string | null
    readonly symbol: string
    readonly side: OrderSide
    readonly orderType?: 'MARKET' | 'LIMIT' | 'STOP_LIMIT'
    readonly timeInForce?: 'DAY' | 'IOC'
    readonly quantityAtoms?: string
    readonly filledQuantityAtoms?: string
    readonly fillQuantityAtoms?: string
    readonly limitPriceMicros: string
    readonly stopPriceMicros?: string | null
    readonly priceAtoms?: string
    readonly feeMicros?: string
    readonly parentBrokerOrderId?: string | null
    readonly status?: OrderStatus
    readonly at: string
    readonly fillOccurredAt?: string
    readonly fillSourceTimestamp?: string
    readonly clientOrderId?: string
    readonly brokerOrderId?: string
    readonly omitReceipt?: boolean
    readonly receiptRecordedAt?: string
    readonly shortPosition?: boolean
    readonly realizedPnlMicros?: string
  },
) =>
  Effect.gen(function* () {
    const brokerOrderId = input.brokerOrderId ?? `ord-${input.tag}`
    const clientOrderId = input.clientOrderId ?? `cli-${input.tag}`
    const filledAtoms = input.filledQuantityAtoms ?? input.quantityAtoms ?? '1000000000'
    const fillAtoms = input.fillQuantityAtoms ?? filledAtoms
    yield* seedOrder(seq, {
      accountId: input.accountId,
      brokerOrderId,
      clientOrderId,
      intentId: input.intentId,
      symbol: input.symbol,
      side: input.side,
      limitPriceMicros: input.limitPriceMicros,
      at: input.at,
      ...(input.orderType === undefined ? {} : { orderType: input.orderType }),
      ...(input.timeInForce === undefined ? {} : { timeInForce: input.timeInForce }),
      ...(input.quantityAtoms === undefined ? {} : { quantityAtoms: input.quantityAtoms }),
      ...(input.filledQuantityAtoms === undefined ? {} : { filledQuantityAtoms: input.filledQuantityAtoms }),
      ...(input.stopPriceMicros === undefined ? {} : { stopPriceMicros: input.stopPriceMicros }),
      ...(input.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: input.parentBrokerOrderId }),
      ...(input.status === undefined ? {} : { status: input.status }),
    })
    yield* seedFill(seq, {
      accountId: input.accountId,
      fillId: `fill-${input.tag}`,
      brokerOrderId,
      clientOrderId,
      intentId: input.intentId,
      symbol: input.symbol,
      side: input.side,
      quantityAtoms: fillAtoms,
      priceAtoms: input.priceAtoms ?? (BigInt(input.limitPriceMicros) * 1000n).toString(),
      at: input.at,
      ...(input.fillOccurredAt === undefined ? {} : { occurredAt: input.fillOccurredAt }),
      ...(input.fillSourceTimestamp === undefined ? {} : { sourceTimestamp: input.fillSourceTimestamp }),
      ...(input.feeMicros === undefined ? {} : { feeMicros: input.feeMicros }),
      ...(input.omitReceipt === undefined ? {} : { omitReceipt: input.omitReceipt }),
      ...(input.receiptRecordedAt === undefined ? {} : { receiptRecordedAt: input.receiptRecordedAt }),
      ...(input.shortPosition === undefined ? {} : { shortPosition: input.shortPosition }),
      ...(input.realizedPnlMicros === undefined ? {} : { realizedPnlMicros: input.realizedPnlMicros }),
    })
    return brokerOrderId
  })

const seedFee = (
  accountId: string,
  activityId: string,
  feeDate: string,
  netAmountMicros: string,
  firstObservedAt: string,
  postedAt: string | null,
  cryptoCashFee = false,
  readEvidenceObservedAt: string = firstObservedAt,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const hash = sha256(`fee:${accountId}:${activityId}`)
    const data = {
      accountId,
      activityId,
      date: feeDate,
      netAmountMicros,
      ...(cryptoCashFee ? { cryptoCashFee: true } : {}),
    }
    yield* sql`
      INSERT INTO public.broker_fee_accounting (
        account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
        content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger,
        first_observed_at, posted_at
      ) VALUES (
        ${accountId}, ${activityId}, ${feeDate}::date, ${netAmountMicros}, ${sql.json(data)},
        ${sql.json({ requestId: `fee-${activityId}`, status: 200, contentHash: hash, observedAt: readEvidenceObservedAt })},
        ${hash}, ${hash}, 1, 1, ${firstObservedAt}, ${postedAt}
      )
    `
  })

const seedCycleAndDecision = (input: {
  readonly cycleId: string
  readonly accountId: string
  readonly qualificationRunId: string
  readonly sessionDate: string
  readonly strategyProtocolHash: string
  readonly executionOpenAt: string
  readonly executionCloseAt: string
  readonly submissionOpenAt: string
  readonly submissionCutoffAt: string
  readonly cycleCreatedAt: string
  readonly cycleUpdatedAt?: string
  readonly decisionDocument: Record<string, unknown> | null
  readonly decisionCreatedAt?: string
  readonly continuousCrypto?: boolean
  readonly cycleState?: 'PENDING' | 'ACTIVE'
  readonly entryAttemptOrdinal?: number
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const hash = sha256(`meta:${input.cycleId}`)
    const snapshotId = input.cycleState === 'PENDING' ? null : sha256(`snap:${input.cycleId}`)
    const decisionHash =
      input.decisionDocument === null
        ? null
        : typeof input.decisionDocument['contentHash'] === 'string'
          ? input.decisionDocument['contentHash']
          : yield* Effect.die('Decision document requires string contentHash')
    const warmupMs = Date.parse(input.submissionOpenAt) - Date.parse(input.executionOpenAt)
    const cutoffBeforeCloseMs = Date.parse(input.executionCloseAt) - Date.parse(input.submissionCutoffAt)
    const windowMs = Date.parse(input.submissionCutoffAt) - Date.parse(input.submissionOpenAt)
    const calendarSchema =
      input.continuousCrypto === true ? 'bayn.continuous-market-hours.v1' : 'bayn.alpaca-market-calendar-observation.v2'
    const calendarSource = input.continuousCrypto === true ? 'alpaca-crypto-us' : 'alpaca-v2-calendar'
    const updatedAt = input.cycleUpdatedAt ?? input.decisionCreatedAt ?? input.cycleCreatedAt
    if (snapshotId !== null) {
      yield* sql`
        INSERT INTO public.snapshot_references (
          snapshot_id, schema_version, database_name, table_name, dataset_version,
          source, source_feed, adjustment, content_hash, row_count, first_session,
          last_session, manifest, created_at
        ) VALUES (
          ${snapshotId}, 'bayn.finalized-snapshot.v3', 'signal', 'adjusted_daily_bars_v2',
          'signal.adjusted-daily-snapshot.v2', 'alpaca', 'sip', 'all', ${hash}, 1,
          ${input.sessionDate}::date, ${input.sessionDate}::date, '{}'::jsonb, ${input.cycleCreatedAt}
        ) ON CONFLICT (snapshot_id) DO NOTHING
      `
    }
    yield* sql`
      INSERT INTO public.autonomous_cycles (
        cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
        strategy_protocol_hash, account_id, entry_attempt_ordinal, execution_policy_schema_version,
        execution_policy_hash, strategy_execution_model_hash, submission_window_ms, warmup_after_open_ms,
        submission_cutoff_before_close_ms, window_schema_version, execution_calendar_schema_version,
        execution_calendar_source, execution_calendar_hash, execution_session_date,
        submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
        snapshot_id, decision_hash, state, state_version, created_at, updated_at
      ) VALUES (
        ${input.cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4',
        'jev', ${input.qualificationRunId}, ${input.strategyProtocolHash}, ${input.accountId},
        ${input.entryAttemptOrdinal ?? 1}, 'bayn.autonomous-cycle-execution-policy.v3', ${hash}, ${hash},
        ${windowMs}, ${warmupMs}, ${cutoffBeforeCloseMs},
        'bayn.autonomous-cycle-window.v3', ${calendarSchema},
        ${calendarSource}, ${hash}, ${input.sessionDate}::date,
        ${input.submissionOpenAt}, ${input.executionOpenAt}, ${input.executionCloseAt},
        ${input.submissionCutoffAt}, ${snapshotId}, ${decisionHash}, ${input.cycleState ?? 'ACTIVE'}, 2,
        ${input.cycleCreatedAt}, ${updatedAt}
      )
    `
    if (input.decisionDocument !== null) {
      yield* sql`
        INSERT INTO public.autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
        VALUES (
          ${input.cycleId},
          'bayn.paper-cycle-decision.v2',
          ${sql.json(input.decisionDocument)},
          ${input.decisionCreatedAt ?? input.cycleCreatedAt}
        )
      `
    }
  })

type SeedSubmitOutcome =
  | { readonly kind: 'accepted'; readonly brokerOrderId: string; readonly occurredAt?: string }
  | {
      readonly kind: 'recovery_found'
      readonly brokerOrderId: string
      readonly unknownAt?: string
      readonly recoveredAt?: string
    }
  | { readonly kind: 'rejected'; readonly responseStatus?: number; readonly occurredAt?: string }
  | { readonly kind: 'denied'; readonly occurredAt?: string }
  | { readonly kind: 'started_only' }

const seedIntent = (input: {
  readonly intentId: string
  readonly accountId: string
  readonly clientOrderId: string
  readonly cycleId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly orderType?: 'LIMIT' | 'STOP_LIMIT'
  readonly timeInForce?: 'DAY' | 'IOC'
  readonly quantityAtoms?: string
  readonly limitPriceMicros: string
  readonly notionalLimitMicros?: string
  readonly protection: Record<string, unknown> | null
  readonly replanGenerationHash?: string | null
  readonly decisionHash: string
  readonly policyHash: string
  readonly authorityGenerationHash: string
  readonly createdAt: string
  readonly updatedAt?: string
  readonly submitStartedAt?: string
  readonly submitOutcome?: SeedSubmitOutcome
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const qty = input.quantityAtoms ?? '1000000000'
    const notional =
      input.notionalLimitMicros ?? ((BigInt(qty) * BigInt(input.limitPriceMicros)) / 1_000_000_000n).toString()
    yield* sql`
      INSERT INTO public.intents (
        intent_id, schema_version, account_id, client_order_id, symbol, side,
        order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros,
        protection, replan_generation_hash, state, created_at, updated_at, cycle_id, strategy_name,
        decision_hash, policy_hash, authority_generation_hash
      ) VALUES (
        ${input.intentId}, 'bayn.execution-intent.v5', ${input.accountId}, ${input.clientOrderId},
        ${input.symbol}, ${input.side}, ${input.orderType ?? 'LIMIT'}, ${input.timeInForce ?? 'DAY'}, ${qty}, ${notional}, ${input.limitPriceMicros},
        ${input.protection === null ? null : sql.json(input.protection)}, ${input.replanGenerationHash ?? null}, 'PLANNED',
        ${input.createdAt}, ${input.createdAt}, ${input.cycleId}, 'jev',
        ${input.decisionHash}, ${input.policyHash}, ${input.authorityGenerationHash}
      )
    `
    if (input.updatedAt !== undefined && input.updatedAt !== input.createdAt) {
      yield* sql`
        UPDATE public.intents
        SET updated_at = ${input.updatedAt}
        WHERE intent_id = ${input.intentId}
      `
    }
    if (input.submitStartedAt !== undefined) {
      const mutationId = sha256(`submit:${input.intentId}`)
      yield* sql`
        INSERT INTO public.mutation_events (
          event_id, schema_version, mutation_id, intent_id, sequence,
          operation, event_type, request_hash, consistency_delay_ms, occurred_at
        ) VALUES (
          ${mutationId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${input.intentId}, 1,
          'SUBMIT', 'SUBMIT_STARTED', ${mutationId}, 1000, ${input.submitStartedAt}
        )
      `
      const outcome = input.submitOutcome
      if (outcome?.kind === 'accepted') {
        const acceptedAt = outcome.occurredAt ?? input.submitStartedAt
        const acceptedEventId = sha256(`submit-accepted:${input.intentId}:${outcome.brokerOrderId}`)
        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms,
            broker_order_id, request_id, response_status, response_content_hash, occurred_at
          ) VALUES (
            ${acceptedEventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${input.intentId}, 2,
            'SUBMIT', 'SUBMIT_ACCEPTED', ${mutationId}, 1000,
            ${outcome.brokerOrderId}, ${`req-${input.intentId.slice(0, 12)}`}, 200,
            ${sha256(`resp:${acceptedEventId}`)}, ${acceptedAt}
          )
        `
      } else if (outcome?.kind === 'recovery_found') {
        const unknownAt = outcome.unknownAt ?? input.submitStartedAt
        const recoveredAt = outcome.recoveredAt ?? unknownAt
        const unknownEventId = sha256(`submit-unknown:${input.intentId}`)
        const foundEventId = sha256(`recovery-found:${input.intentId}:${outcome.brokerOrderId}`)
        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms, occurred_at
          ) VALUES (
            ${unknownEventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${input.intentId}, 2,
            'SUBMIT', 'SUBMIT_UNKNOWN', ${mutationId}, 1000, ${unknownAt}
          )
        `
        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms,
            broker_order_id, request_id, response_status, response_content_hash, occurred_at
          ) VALUES (
            ${foundEventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${input.intentId}, 3,
            'SUBMIT', 'RECOVERY_FOUND', ${mutationId}, 1000,
            ${outcome.brokerOrderId}, ${`req-rec-${input.intentId.slice(0, 12)}`}, 200,
            ${sha256(`resp:${foundEventId}`)}, ${recoveredAt}
          )
        `
      } else if (outcome?.kind === 'rejected') {
        const rejectedAt = outcome.occurredAt ?? input.submitStartedAt
        const rejectedEventId = sha256(`submit-rejected:${input.intentId}`)
        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms,
            request_id, response_status, response_content_hash, occurred_at
          ) VALUES (
            ${rejectedEventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${input.intentId}, 2,
            'SUBMIT', 'SUBMIT_REJECTED', ${mutationId}, 1000,
            ${`req-rej-${input.intentId.slice(0, 12)}`}, ${outcome.responseStatus ?? 422},
            ${sha256(`resp:${rejectedEventId}`)}, ${rejectedAt}
          )
        `
      } else if (outcome?.kind === 'denied') {
        const deniedAt = outcome.occurredAt ?? input.submitStartedAt
        const deniedEventId = sha256(`submit-denied:${input.intentId}`)
        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms, occurred_at
          ) VALUES (
            ${deniedEventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${input.intentId}, 2,
            'SUBMIT', 'SUBMIT_DENIED', ${mutationId}, 1000, ${deniedAt}
          )
        `
      }
    }
  })

const makeSyntheticDecision = (input: {
  readonly cycleId: string
  readonly accountId: string
  readonly sessionDate: string
  readonly authorityGenerationHash: string
  readonly qualificationRunId: string
  readonly policyHash: string
  readonly intentId: string
  readonly symbol: string
  readonly quantityAtoms: string
  readonly protocolSchemaVersion?: string
  readonly protocolHash?: string
  readonly parameterHash?: string
  readonly omitIntentFromOrderedIds?: boolean
  readonly omitAuthorityGenerationBinding?: boolean
  readonly decisionCreatedAt?: string
  readonly observedAt?: string
  readonly decidedAt?: string
  readonly toastedPadding?: string
}) => {
  const proposalId = sha256(`prop:${input.cycleId}`)
  const batchId = sha256(`batch:${input.cycleId}`)
  const requestId = sha256(`req:${input.cycleId}`)
  const decisionHash = sha256(`sd:${input.cycleId}`)
  const protocolSchemaVersion = input.protocolSchemaVersion ?? retainedJevProtocolV44Document.schemaVersion
  const protocolHash = input.protocolHash ?? v44ProtocolHash
  const parameterHash = input.parameterHash ?? v44ParameterHash
  const createdAt = input.decisionCreatedAt ?? `${input.sessionDate}T14:47:00.000Z`
  const bindings: Record<string, unknown> = {
    accountId: input.accountId,
    cycleId: input.cycleId,
    strategyName: 'jev',
    strategyProtocolHash: protocolHash,
    strategyDecisionHash: decisionHash,
    policyHash: input.policyHash,
    qualificationRunId: input.qualificationRunId,
    ...(input.omitAuthorityGenerationBinding === true
      ? {}
      : { authorityGenerationHash: input.authorityGenerationHash }),
  }
  const material: Record<string, unknown> = {
    schemaVersion: 'bayn.paper-cycle-decision.v2',
    mode: 'PAPER',
    dispatchable: true,
    createdAt,
    bindings,
    orderedIntentIds: input.omitIntentFromOrderedIds === true ? [] : [input.intentId],
    targetPlan: {
      targets: [{ symbol: input.symbol, referencePriceMicros: '100000000' }],
      intentTargets: [
        {
          accountId: input.accountId,
          cycleId: input.cycleId,
          symbol: input.symbol,
          side: OrderSide.Buy,
          quantityAtoms: input.quantityAtoms,
          decisionHash,
          policyHash: input.policyHash,
        },
      ],
    },
    strategyDecision: {
      schemaVersion: 'bayn.jev-entry-target.v7',
      strategy: 'jev',
      sessionDate: input.sessionDate,
      observedAt: input.observedAt ?? `${input.sessionDate}T14:45:00.000Z`,
      decidedAt: input.decidedAt ?? `${input.sessionDate}T14:46:00.000Z`,
      selectedSymbols: [input.symbol],
      exitPolicy: {
        plans: {
          [input.symbol]: {
            schemaVersion: 'bayn.jev-funded-exit-plan.v4',
            acquisitionCostMicros: '100000000',
            estimatedTargetNetMicros: '112000000',
            estimatedStopNetMicros: '94000000',
            levels: {
              symbol: input.symbol,
              proposalId,
              stopPriceMicros: '95000000',
              stopLimitPriceMicros: '94000000',
              profitLimitPriceMicros: '112000000',
              source: { setup: CalibrationSetup.SupportRecovery },
            },
          },
        },
      },
      evidence: {
        observation: {
          schemaVersion: 'bayn.jev-observation.v1',
          cycleId: input.cycleId,
          authorityGenerationHash: input.authorityGenerationHash,
          portfolio: { purpose: 'ENTRY', brokerState: { account: { accountId: input.accountId } } },
          protocol: { schemaVersion: protocolSchemaVersion },
        },
        batchPlan: {
          schemaVersion: 'bayn.jev-batch-plan.v8',
          cycleId: input.cycleId,
          authorityGenerationHash: input.authorityGenerationHash,
          protocolHash: parameterHash,
          batchId,
          candidates: [{ symbol: input.symbol, status: 'REQUESTED', request: { requestId } }],
        },
        batchResult: {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId,
          candidates: [],
        },
      },
    },
    ...(input.toastedPadding === undefined ? {} : { opaqueReplayPayload: input.toastedPadding }),
  }
  const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
  return { document: { ...material, contentHash }, contentHash, policyHash: input.policyHash, decisionHash }
}

const makeCompiledApplicationClosure = (entryDoc: ExecutionDecisionDocument, closeAt: string, closeExpiresAt: string) =>
  Effect.gen(function* () {
    const target = entryDoc.targetPlan.intentTargets[0]
    const planned = entryDoc.targetPlan.targets[0]
    const policy = entryDoc.riskPolicy
    const executionSession = entryDoc.executionSession
    const riskContext = entryDoc.bindings.riskContext
    const strategyDecision = entryDoc.strategyDecision
    if (
      target === undefined ||
      planned === undefined ||
      policy === undefined ||
      executionSession === undefined ||
      riskContext === undefined ||
      strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
    ) {
      return yield* Effect.die('Entry document is missing required compiled closure inputs')
    }
    const baseBroker = strategyDecision.evidence.observation.portfolio.brokerState
    const symbol = target.symbol
    const qty = target.quantityAtoms
    const refPrice = planned.referencePriceMicros
    const marketValue = ((BigInt(qty) * BigInt(refPrice)) / 1_000_000_000n).toString()
    const heldPosition = {
      schemaVersion: 'bayn.position.v2' as const,
      accountId: entryDoc.bindings.accountId,
      symbol,
      quantityAtoms: qty,
      averageEntryPriceMicros: refPrice,
      marketPriceMicros: refPrice,
      marketValueMicros: marketValue,
      unrealizedPnlMicros: '0',
      costBasisMicros: marketValue,
      observedAt: closeAt,
    }
    const heldStateMaterial = {
      ...baseBroker,
      account: { ...baseBroker.account, observedAt: closeAt },
      positions: [heldPosition],
      positionsObservedAt: closeAt,
      orders: [] as const,
      ordersObservedAt: closeAt,
    }
    const stateHash = yield* Effect.fromResult(reconciledStateHash(heldStateMaterial))
    const recMaterial = {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      reconciliationId: sha256(`close-rec:${entryDoc.bindings.cycleId}:${closeAt}`),
      accountId: entryDoc.bindings.accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      status: ReconciliationStatus.Exact,
      discrepancies: [] as const,
      reconciledAt: closeAt,
    }
    const reconciliation = {
      ...recMaterial,
      contentHash: Result.getOrThrow(canonicalHashV1Result(recMaterial)),
    }
    const brokerState = {
      ...heldStateMaterial,
      positionsObservedAt: closeAt,
      ordersObservedAt: closeAt,
      reconciliation,
    }
    const liquidationMaterial = {
      schemaVersion: reconciledPositionLiquidationBindingSchemaVersion,
      purpose: IntradaySnapshotPurpose.Liquidation,
      source: 'alpaca-v2-positions' as const,
      sessionDate: strategyDecision.sessionDate,
      calendar: executionSession.calendar,
      observedAt: closeAt,
      symbols: [symbol],
      positionsObservedAt: closeAt,
      reconciliationId: reconciliation.reconciliationId,
      reconciliationHash: reconciliation.contentHash,
      positions: [
        {
          symbol,
          quantityAtoms: qty,
          marketPriceMicros: refPrice,
          observedAt: closeAt,
        },
      ],
    }
    const liquidationContentHash = Result.getOrThrow(canonicalHashV1Result(liquidationMaterial))
    const liquidationSnapshotId = Result.getOrThrow(
      canonicalHashV1Result({ ...liquidationMaterial, contentHash: liquidationContentHash }),
    )
    const executionMarketData = yield* Schema.decodeUnknownEffect(ExecutionMarketDataBindingSchema)({
      ...liquidationMaterial,
      contentHash: liquidationContentHash,
      snapshotId: liquidationSnapshotId,
    })
    const quantizedPrice = quantizeInstrumentPriceMicros(symbol, BigInt(refPrice), 'DOWN').toString()
    const referencePricesMaterial = {
      schemaVersion: reconciledPositionReferencePricesSchemaVersion,
      signalDate: strategyDecision.sessionDate,
      observedAt: closeAt,
      snapshotId: executionMarketData.snapshotId,
      snapshotContentHash: executionMarketData.contentHash,
      priceReference: 'reconciled-broker-position-mark' as const,
      priceMicros: { [symbol]: quantizedPrice },
      bidPriceMicros: { [symbol]: quantizedPrice },
      askPriceMicros: { [symbol]: quantizedPrice },
    }
    const referencePrices = {
      ...referencePricesMaterial,
      contentHash: Result.getOrThrow(canonicalHashV1Result(referencePricesMaterial)),
    }
    const closeDecision = {
      schemaVersion: 'bayn.execution-flat-target.v1' as const,
      strategyName: 'jev',
      sessionDate: strategyDecision.sessionDate,
      targetWeights: { [symbol]: 0 } as Record<string, 0>,
      symbols: [symbol],
      reason: 'mandate-close' as const,
    }
    const closeDecisionHash = Result.getOrThrow(canonicalHashV1Result(closeDecision))
    const closePlannerInput: QuoteBoundTargetPlannerInput = {
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      strategyName: 'jev',
      cycleId: entryDoc.bindings.cycleId,
      decisionHash: closeDecisionHash,
      policyHash: entryDoc.bindings.policyHash,
      accountId: entryDoc.bindings.accountId,
      signalDate: strategyDecision.sessionDate,
      targetWeights: closeDecision.targetWeights,
      referencePrices,
      brokerState,
      precision: { ...retainedJevProtocolV44Document.executionModel.precision, quantityIncrementAtoms: '1' },
      allocationCapitalMicros: brokerState.account.equityMicros,
      executionTerms: {
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        executionPurpose: 'forced-close' as const,
        priceReference: 'reconciled-broker-position-mark' as const,
        snapshotId: executionMarketData.snapshotId,
        snapshotContentHash: executionMarketData.contentHash,
        maximumBuyQuantityAtoms: { [symbol]: '0' },
        maximumSellQuantityAtoms: { [symbol]: qty },
      },
      maximumInputAgeMs: Math.min(policy.maxBrokerStateAgeMs, policy.maxMarketDataAgeMs),
      submissionCutoffAt: closeExpiresAt,
      observedAt: closeAt,
    }
    const targetPlan = yield* Effect.fromResult(planTargets(closePlannerInput))
    const closeTarget = targetPlan.intentTargets[0]
    if (closeTarget === undefined) return yield* Effect.die('Close planner did not emit a close target')
    const closeLimitSlippageBps = policy.maxAdverseSlippageBps
    const pricing = yield* Effect.fromResult(
      deriveExecutionIntentPricing({
        ...closeTarget,
        quantityAtoms: BigInt(closeTarget.quantityAtoms),
        referencePriceMicros: BigInt(quantizedPrice),
        limitSlippageBps: BigInt(closeLimitSlippageBps),
      }),
    )
    const closeRiskContext = {
      ...riskContext,
      authority: {
        ...riskContext.authority,
        schemaVersion: 'bayn.paper-authority.v1' as const,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        updatedAt: closeAt,
      },
      authorityObservedAt: closeAt,
    }
    const executionPolicy = yield* Effect.fromResult(
      makeCycleExecutionPolicyFromModel(retainedJevProtocolV44Document.executionModel),
    )
    const executionCalendar = yield* Effect.fromResult(
      makeExecutionCalendarObservation({
        schemaVersion: executionSession.calendar.schemaVersion,
        source: executionSession.calendar.source,
        ...executionSession.executionSession,
      }),
    )
    const cycleDraft = {
      schemaVersion: 'bayn.autonomous-cycle.v4' as const,
      identity: {
        schemaVersion: 'bayn.autonomous-cycle-identity.v4' as const,
        cycleId: entryDoc.bindings.cycleId,
        strategyName: 'jev' as const,
        qualificationRunId: entryDoc.bindings.qualificationRunId,
        strategyProtocolHash: entryDoc.bindings.strategyProtocolHash,
        accountId: entryDoc.bindings.accountId,
        entryAttemptOrdinal: 1,
        executionPolicy,
        executionSessionDate: strategyDecision.sessionDate,
        executionCalendarSchemaVersion: executionSession.calendar.schemaVersion,
        executionCalendarSource: executionSession.calendar.source,
        executionCalendarHash: executionCalendar.executionCalendarHash,
      },
      window: {
        schemaVersion: 'bayn.autonomous-cycle-window.v3' as const,
        ...executionCalendar,
        submissionOpenAt: utcInstantFromEpochMillis(
          Date.parse(executionSession.executionSession.openAt) + executionPolicy.warmupAfterOpenMs,
        ),
        submissionCutoffAt: executionSession.submissionCutoffAt,
      },
    }
    const cycle = { ...makeInitialCycle(cycleDraft, entryDoc.createdAt), state: CycleState.Active }
    const closeExecutionSession = yield* Effect.fromResult(
      bindCycleExecutionSession({
        cycle,
        executionSessionDate: strategyDecision.sessionDate,
        planningBrokerState: {
          observedAt: brokerState.account.observedAt,
          contentHash: brokerState.reconciliation.observedHash,
        },
        calendar: executionSession.calendar,
        executionModel: retainedJevProtocolV44Document.executionModel,
      }),
    )
    const riskState = yield* Schema.decodeUnknownEffect(StateSchema)({
      schemaVersion: 'bayn.paper-risk-state.v2',
      brokerMode: BrokerMode.Execution,
      ...brokerState,
      ...closeRiskContext,
      marketDataSymbol: closeTarget.symbol,
      marketDataHash: executionMarketData.contentHash,
      executionMarketDataHash: executionMarketData.contentHash,
      referencePriceMicros: quantizedPrice,
      expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
      marketDataObservedAt: executionMarketData.observedAt,
      executionSession: closeExecutionSession,
      closeOnly: true,
      closeOnlyExpiresAt: closeExpiresAt,
      reservedBuyingPowerMicros: '0',
      evaluatedAt: closeAt,
    })
    const closeDocument = yield* buildExecutionDecision({
      cycle,
      snapshot: {
        snapshotId: entryDoc.bindings.snapshotId,
        contentHash: entryDoc.bindings.snapshotContentHash,
        finalizedAt: entryDoc.bindings.snapshotFinalizedAt,
      },
      compiledDecision: closeDecision,
      executionMarketData,
      plannerInput: closePlannerInput,
      targetPlan,
      policy,
      closeLimitSlippageBps,
      riskInputs: [
        {
          symbol: closeTarget.symbol,
          notionalLimitMicros: pricing.notionalLimitMicros.toString(),
          limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
          state: riskState,
        },
      ],
      authorityGenerationHash: entryDoc.bindings.authorityGenerationHash,
      executionSession: closeExecutionSession,
      riskContext: closeRiskContext,
      submissionCutoffAt: closeExpiresAt,
    })
    const closure = yield* Effect.fromResult(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: entryDoc.bindings.cycleId,
        entryDecisionHash: entryDoc.contentHash,
        document: closeDocument,
        createdAt: closeDocument.createdAt,
        expiresAt: closeDocument.expiresAt,
      }),
    )
    const verifiedClosure = yield* Effect.fromResult(decodeExecutionCycleClosureResult(closure))
    const closeIntentId = verifiedClosure.document.orderedIntentIds[0]
    const closeRisk = verifiedClosure.document.deltaRisk[0]
    if (closeIntentId === undefined || closeRisk === undefined) {
      return yield* Effect.die('Verified application closure did not produce a close intent')
    }
    const closeIntent = yield* Effect.fromResult(
      makeExecutionIntentFromDecodedPlan(
        {
          schemaVersion: intentPlanSchemaVersion,
          ...closeTarget,
          notionalLimitMicros: closeRisk.notionalLimitMicros,
          limitPriceMicros: closeRisk.limitPriceMicros,
        },
        entryDoc.bindings.authorityGenerationHash,
      ),
    )
    return {
      closure: verifiedClosure,
      closeIntentId,
      closeIntent,
      closeTarget,
      closeRisk,
    }
  })

const expectedStructuralSupportFromDocument = (doc: ExecutionDecisionDocument, symbol: string): number => {
  const sd = doc.strategyDecision
  if (sd?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a v7 Jev entry target decision')
  const plan = sd.exitPolicy.plans[symbol]
  if (plan === undefined) throw new Error(`Missing exit plan for ${symbol}`)
  const slug = plan.levels.source.setup.toLowerCase()
  const prefix = symbol.includes('/') ? 'crypto' : 'equity'
  const candidate = sd.evidence.batchResult.candidates.find((item) => item.symbol === symbol)
  if (
    candidate?.status !== 'RESOLVED' ||
    candidate.receipt?.outcome.status !== 'COMPLETED' ||
    candidate.receipt.outcome.completion.jev.status !== 'RECEIVED'
  ) {
    throw new Error(`Missing completed batch result for ${symbol}`)
  }
  const answers = candidate.receipt.outcome.completion.jev.inference.response.answers
  const noul = (q: string): number => {
    const answer = answers[q]
    if (answer?.type !== 'noul') throw new Error(`Missing noul answer for ${q}`)
    return answer.noul
  }
  return Math.min(
    noul(`${prefix}_${slug}_confirmed`),
    noul(`${prefix}_${slug}_stop_invalidates`),
    1 - noul(`${prefix}_${slug}_target_obstructed`),
  )
}

const collectPlanNodes = (node: unknown, acc: Array<Record<string, unknown>>): void => {
  if (typeof node !== 'object' || node === null) return
  const record = node as Record<string, unknown>
  acc.push(record)
  const plans = record['Plans']
  if (Array.isArray(plans)) {
    for (const child of plans) collectPlanNodes(child, acc)
  }
}

integration('Bayn bounded historical Jev calibration inventory', () => {
  test('resolves only bayn_audit_ro allowlisted relations, reads empty sessions cleanly, and fails closed on Dec 7-8 dates', async () => {
    const rollback = Symbol('discard audit role and view check')
    await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* postgresMigrations
          const query = yield* readCalibrationInventorySql
          const result = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* createAuditRole
                yield* sql`SET LOCAL ROLE bayn_audit_ro`
                yield* sql`SET LOCAL search_path = pg_catalog`
                const viewSql = query.replaceAll('$1', `'fixture-account'::text`).replaceAll('$2', `'2026-11-24'::date`)
                yield* sql.unsafe(`CREATE TEMP VIEW bayn_calibration_inventory_check AS ${viewSql}`)
                const referenced = yield* sql<{ readonly relation: string }>`
                  SELECT DISTINCT n.nspname || '.' || c.relname AS relation
                  FROM pg_rewrite r
                  JOIN pg_depend d ON d.objid = r.oid AND d.classid = 'pg_rewrite'::regclass
                    AND d.refclassid = 'pg_class'::regclass
                  JOIN pg_class c ON c.oid = d.refobjid
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE r.ev_class = 'pg_temp.bayn_calibration_inventory_check'::regclass
                    AND c.oid <> r.ev_class
                  ORDER BY 1
                `
                yield* sql`DROP VIEW pg_temp.bayn_calibration_inventory_check`
                const allowlist = new Set(auditReaderGrantedRelnames.map((relname) => `public.${relname}`))
                expect(referenced.map((row) => row.relation).filter((rel) => !allowlist.has(rel))).toEqual([])
                expect(referenced.map((row) => row.relation)).toContain('public.autonomous_cycles')
                expect(referenced.map((row) => row.relation)).toContain('public.autonomous_cycle_shadow_decisions')
                expect(referenced.map((row) => row.relation)).toContain('public.broker_fee_accounting')
                expect(referenced.map((row) => row.relation)).toContain('public.broker_inventory_debits')

                const emptyRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                  'fixture-empty-account',
                  '2026-11-24',
                ])
                const empty = Result.getOrThrow(decodeJevCalibrationInventory(emptyRows[0]?.inventory))
                expect(empty.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
                expect(empty.verificationLevel).toBe(CalibrationVerificationLevel.SqlWitnessOnly)
                expect(empty.runtime.currentUser).toBe('bayn_audit_ro')
                expect(empty.feeCoverage.sessionCashFeeStatus).toBe(CalibrationCashFeeStatus.UnknownNoFeeRows)
                expect(empty.feeCoverage.postedCashFeeSignedMicros).toBeNull()
                expect(empty.feeCoverage.perEntryFeeCoverage).toBe('UNKNOWN')
                expect(empty.feeCoverage.completeSessionFeeCoverage).toBe('UNKNOWN')
                expect(empty.feeCoverage.cryptoFeeCoverage).toBe('UNKNOWN')
                expect(empty.entries).toEqual([])

                for (const excludedDate of ['2026-12-07', '2026-12-08']) {
                  const blockedRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                    'fixture-empty-account',
                    excludedDate,
                  ])
                  const blocked = Result.getOrThrow(decodeJevCalibrationInventory(blockedRows[0]?.inventory))
                  expect(blocked.status).toBe(CalibrationInventoryStatus.InvalidScope)
                  expect(blocked.accountBindingHash).toBeNull()
                  expect(blocked.entries).toEqual([])
                }
                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(result).toBe(rollback)

          const rejected = yield* readJevCalibrationInventory(sql, {
            accountId: 'fixture-empty-account',
            sessionDate: '2026-12-07',
          }).pipe(Effect.result)
          expect(rejected).toMatchObject({ _tag: 'Failure', failure: { operation: 'scope' } })
          const validEmpty = yield* readJevCalibrationInventory(sql, {
            accountId: 'fixture-empty-account',
            sessionDate: '2026-11-24',
          })
          expect(validEmpty.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
          expect(validEmpty.verificationLevel).toBe(CalibrationVerificationLevel.CanonicalVerified)
          expect(validEmpty.runtime.transactionReadOnly).toBe('on')
        }),
        testLayer(),
      ),
    )
  }, 30_000)

  test('proves compiled v44 long/short decisions canonically via readJevCalibrationInventory, rejects SQL-only fake proof and tampered documents, and keeps synthetic 0 fees unknown', async () => {
    const runCompiledCase = (input: {
      readonly accountId: string
      readonly authorityVersion: number
      readonly short: boolean
      readonly withFees: boolean
      readonly tamperDocument?: boolean
      readonly wrongRiskPolicyHash?: boolean
      readonly wrongQualificationRunId?: boolean
    }) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const query = yield* readCalibrationInventorySql
        const doc = yield* makePersistenceDocumentFixture(
          input.accountId,
          input.authorityVersion,
          input.short,
          retainedJevProtocolV44Document,
        )
        const target = doc.targetPlan.intentTargets[0]
        const intentId = doc.orderedIntentIds[0]
        const session = doc.executionSession
        const risk = doc.deltaRisk[0]
        if (
          target === undefined ||
          intentId === undefined ||
          session === undefined ||
          risk === undefined ||
          doc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
        ) {
          return yield* Effect.die('Compiled fixture did not produce a v7 entry decision')
        }
        const plan = doc.strategyDecision.exitPolicy.plans[target.symbol]
        if (plan === undefined) return yield* Effect.die('Missing exit plan')
        const expectedSupport = expectedStructuralSupportFromDocument(doc, target.symbol)
        const sessionDate = doc.strategyDecision.sessionDate
        const entrySide = input.short ? OrderSide.Sell : OrderSide.Buy
        const exitSide = input.short ? OrderSide.Buy : OrderSide.Sell
        const realizedPnlMicros = input.short ? '-2100000' : '4200000'
        const reproducedIntent = yield* Effect.fromResult(
          makeExecutionIntentFromDecodedPlan(
            {
              schemaVersion: intentPlanSchemaVersion,
              ...target,
              notionalLimitMicros: risk.notionalLimitMicros,
              limitPriceMicros: risk.limitPriceMicros,
              ...(risk.protection === undefined ? {} : { protection: risk.protection }),
            },
            doc.bindings.authorityGenerationHash,
          ),
        )
        const storedDocument =
          input.tamperDocument === true
            ? ({
                ...doc,
                entryLimitSlippageBps: (doc.entryLimitSlippageBps ?? 0) + 1,
              } as unknown as Record<string, unknown>)
            : (doc as unknown as Record<string, unknown>)

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const seq = makeSeq()
            yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
            yield* seedGeneration(
              input.accountId,
              doc.bindings.authorityGenerationHash,
              input.authorityVersion,
              session.executionSession.openAt,
              {
                riskPolicyHash:
                  input.wrongRiskPolicyHash === true
                    ? sha256(`wrong-risk:${input.accountId}`)
                    : doc.bindings.policyHash,
                researchPlanHash:
                  input.wrongQualificationRunId === true
                    ? sha256(`wrong-qual:${input.accountId}`)
                    : doc.bindings.qualificationRunId,
              },
            )
            yield* seedCycleAndDecision({
              cycleId: doc.bindings.cycleId,
              accountId: input.accountId,
              qualificationRunId: doc.bindings.qualificationRunId,
              sessionDate,
              strategyProtocolHash: doc.bindings.strategyProtocolHash,
              executionOpenAt: session.executionSession.openAt,
              executionCloseAt: session.executionSession.closeAt,
              submissionOpenAt: session.submissionOpenAt,
              submissionCutoffAt: session.submissionCutoffAt,
              cycleCreatedAt: doc.createdAt,
              decisionDocument: storedDocument,
              decisionCreatedAt: doc.createdAt,
            })
            const expectedParentOrderId = `ord-${input.accountId}-parent`
            yield* seedIntent({
              intentId,
              accountId: input.accountId,
              clientOrderId: reproducedIntent.clientOrderId,
              cycleId: doc.bindings.cycleId,
              symbol: target.symbol,
              side: entrySide,
              quantityAtoms: target.quantityAtoms,
              limitPriceMicros: risk.limitPriceMicros,
              notionalLimitMicros: risk.notionalLimitMicros,
              protection: {
                _tag: input.short ? 'EquityShortBracket' : 'Bracket',
                stopPriceMicros: plan.levels.stopPriceMicros,
                stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
                profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
              },
              decisionHash: doc.bindings.strategyDecisionHash,
              policyHash: doc.bindings.policyHash,
              authorityGenerationHash: doc.bindings.authorityGenerationHash,
              createdAt: doc.createdAt,
              submitStartedAt: '2026-09-04T15:05:00.000Z',
              submitOutcome: {
                kind: 'accepted',
                brokerOrderId: expectedParentOrderId,
                occurredAt: '2026-09-04T15:05:01.000Z',
              },
            })
            const parentOrderId = yield* seedOrderAndFill(seq, {
              accountId: input.accountId,
              tag: `${input.accountId}-parent`,
              brokerOrderId: expectedParentOrderId,
              clientOrderId: reproducedIntent.clientOrderId,
              intentId,
              symbol: target.symbol,
              side: entrySide,
              quantityAtoms: target.quantityAtoms,
              limitPriceMicros: risk.limitPriceMicros,
              feeMicros: input.short ? '10000' : '0',
              shortPosition: input.short,
              at: '2026-09-04T15:06:00.000000000Z',
            })
            yield* seedOrderAndFill(seq, {
              accountId: input.accountId,
              tag: `${input.accountId}-exit`,
              intentId: input.short ? intentId : null,
              symbol: target.symbol,
              side: exitSide,
              orderType: input.short ? 'STOP_LIMIT' : 'LIMIT',
              quantityAtoms: target.quantityAtoms,
              limitPriceMicros: input.short ? plan.levels.stopLimitPriceMicros : plan.levels.profitLimitPriceMicros,
              stopPriceMicros: input.short ? plan.levels.stopPriceMicros : null,
              priceAtoms: (
                BigInt(input.short ? plan.levels.stopPriceMicros : plan.levels.profitLimitPriceMicros) * 1000n
              ).toString(),
              feeMicros: input.short ? '0' : '15000',
              parentBrokerOrderId: parentOrderId,
              shortPosition: input.short,
              realizedPnlMicros,
              at: '2026-09-04T16:00:00.000000000Z',
            })
            if (input.withFees) {
              yield* seedFee(
                input.accountId,
                'fee-non-crypto-1',
                sessionDate,
                '-250000',
                '2026-09-04T21:10:00.000Z',
                '2026-09-04T21:11:00.000Z',
              )
              yield* seedFee(
                input.accountId,
                'fee-crypto-observed',
                sessionDate,
                '-999000',
                '2026-09-04T21:10:00.000Z',
                '2026-09-04T21:11:00.000Z',
                true,
              )
            }
            yield* seedReconciliation({
              accountId: input.accountId,
              tag: 'post-close-exact',
              reconciledAt: '2026-09-04T21:05:00.000Z',
            })
            yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
            yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
          }),
        )

        // 1. Raw SQL execution as bayn_audit_ro must NEVER claim canonical exactV44Proof = true.
        const rollbackRole = Symbol('discard audit role')
        const roleResult = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* createAuditRole
              yield* sql`SET LOCAL ROLE bayn_audit_ro`
              const rows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [input.accountId, sessionDate])
              const sqlInv = Result.getOrThrow(decodeJevCalibrationInventory(rows[0]?.inventory))
              expect(sqlInv.verificationLevel).toBe(CalibrationVerificationLevel.SqlWitnessOnly)
              expect(sqlInv.stageCounts.exactV44ProofEntries).toBe(0)
              expect(sqlInv.entries[0]?.canonicalDecisionVerified).toBe(false)
              expect(sqlInv.entries[0]?.exactV44Proof).toBe(false)
              expect(sqlInv.entries[0]?.v44ProofFailureReasons).toContain(
                CalibrationV44FailureReason.CanonicalDecisionUnverified,
              )
              return yield* Effect.fail(rollbackRole)
            }),
          )
          .pipe(Effect.flip)
        expect(roleResult).toBe(rollbackRole)

        // 2. Full canonical verification through readJevCalibrationInventory.
        const inv = yield* readJevCalibrationInventory(sql, { accountId: input.accountId, sessionDate })
        expect(inv.status).toBe(CalibrationInventoryStatus.Measured)
        expect(inv.verificationLevel).toBe(CalibrationVerificationLevel.CanonicalVerified)
        expect(inv.entries).toHaveLength(1)

        const shouldPass =
          input.tamperDocument !== true && input.wrongRiskPolicyHash !== true && input.wrongQualificationRunId !== true

        if (shouldPass) {
          expect(inv.entries[0]?.v44ProofFailureReasons).toEqual([])
          expect(inv.stageCounts).toMatchObject({
            sessionCycles: 1,
            observedParentFillEntries: 1,
            sqlWitnessV44CandidateEntries: 1,
            canonicalVerifiedV44Entries: 1,
            exactV44ProofEntries: 1,
            v44WithSelectedStructuralSupport: 1,
            v44NativeTargetEntries: input.short ? 0 : 1,
            v44NativeStopEntries: input.short ? 1 : 0,
            calibrationReadyNativeTargetEntries: input.short ? 0 : 1,
            calibrationReadyNativeStopEntries: input.short ? 1 : 0,
            v44VerifiedDirectFillFeeEntries: 0,
            v44UnverifiedDirectFillFeeEntries: 1,
            v44WithUnknownCompleteFeeCoverage: 1,
          })
          expect(inv.feeCoverage).toMatchObject({
            sessionCashFeeStatus: input.withFees
              ? CalibrationCashFeeStatus.PostedAccountLevel
              : CalibrationCashFeeStatus.UnknownNoFeeRows,
            observedCashFeeRows: input.withFees ? 1 : 0,
            postedCashFeeSignedMicros: input.withFees ? '-250000' : null,
            observedCryptoFeeActivityRows: input.withFees ? 1 : 0,
            // Synthetic 0 fill fees remain NULL (UNKNOWN), never verified '0'.
            v44VerifiedDirectParentFeeMicros: input.short ? '10000' : null,
            v44VerifiedDirectClosingFeeMicros: input.short ? null : '15000',
            perEntryFeeCoverage: 'UNKNOWN',
            completeSessionFeeCoverage: 'UNKNOWN',
            cryptoFeeCoverage: 'UNKNOWN',
          })
          expect(inv.entries[0]).toMatchObject({
            entryIntentId: intentId,
            sqlWitnessPassed: true,
            canonicalDecisionVerified: true,
            exactV44Proof: true,
            v44ProofFailureReasons: [],
            nativeOutcome: input.short ? CalibrationNativeOutcome.NativeStop : CalibrationNativeOutcome.NativeTarget,
            openingPrecedesFills: true,
            parentPrecedesClosingFills: true,
            directFillFeesVerified: false,
            directParentFeeMicros: input.short ? '10000' : null,
            directClosingFeeMicros: input.short ? null : '15000',
            realizedPnlMicros,
          })
          expect(inv.entries[0]?.selectedStructuralSupport).toBeCloseTo(expectedSupport, 10)
        } else {
          expect(inv.stageCounts.exactV44ProofEntries).toBe(0)
          expect(inv.stageCounts.v44NativeTargetEntries).toBe(0)
          expect(inv.stageCounts.v44NativeStopEntries).toBe(0)
          expect(inv.entries[0]).toMatchObject({
            exactV44Proof: false,
            nativeOutcome: CalibrationNativeOutcome.Unknown,
            nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
            closingFillCount: 0,
            rejectedClosingFillCount: 1,
            closingFilledAtoms: '0',
            directFillFeesVerified: false,
            directParentFeeMicros: null,
            directClosingFeeMicros: null,
            realizedPnlMicros: null,
            firstClosingFillAt: null,
          })
          if (input.tamperDocument === true) {
            expect(inv.entries[0]?.canonicalDecisionVerified).toBe(false)
            expect(inv.entries[0]?.openingPrecedesFills).toBe(false)
            expect(inv.stageCounts.openingBeforeFillEntries).toBe(0)
            expect(inv.stageCounts.openingAfterFillViolationEntries).toBe(1)
            expect(inv.entries[0]?.v44ProofFailureReasons).toContain(
              CalibrationV44FailureReason.CanonicalDecisionVerificationFailed,
            )
          }
          if (input.wrongRiskPolicyHash === true) {
            expect(inv.entries[0]?.v44ProofFailureReasons).toContain(
              CalibrationV44FailureReason.RiskPolicyLineageMismatch,
            )
          }
          if (input.wrongQualificationRunId === true) {
            expect(inv.entries[0]?.v44ProofFailureReasons).toContain(
              CalibrationV44FailureReason.QualificationLineageMismatch,
            )
          }
        }
      })

    const template = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
      Effect.runPromise(provideTestLayer(postgresMigrations, testLayer(url))),
    )
    try {
      for (const spec of [
        {
          accountId: 'fixture-jev-v44-compiled-long',
          authorityVersion: 1,
          short: false,
          withFees: true,
        },
        {
          accountId: 'fixture-jev-v44-compiled-short',
          authorityVersion: 3,
          short: true,
          withFees: false,
        },
        {
          accountId: 'fixture-jev-v44-tampered-hash',
          authorityVersion: 5,
          short: false,
          withFees: false,
          tamperDocument: true,
        },
        {
          accountId: 'fixture-jev-v44-wrong-risk-policy',
          authorityVersion: 7,
          short: false,
          withFees: false,
          wrongRiskPolicyHash: true,
        },
        {
          accountId: 'fixture-jev-v44-wrong-qualification',
          authorityVersion: 9,
          short: false,
          withFees: false,
          wrongQualificationRunId: true,
        },
      ]) {
        const db = await template.clone()
        try {
          await Effect.runPromise(provideTestLayer(runCompiledCase(spec), testLayer(db.url)))
        } finally {
          await db.dispose()
        }
      }
    } finally {
      await template.dispose()
    }
  }, 90_000)

  test('fails closed on missing bindings.authorityGenerationHash, rejected exits, ambiguous roots, Dec 7 cutoffs across all source clocks, and verifies indexed single-detoast execution', async () => {
    const rollback = Symbol('discard regression suite fixture')
    const acct = 'acct-primary'
    const sessionDate = '2026-11-24'
    const openAt = '2026-11-24T14:30:00.000Z'
    const closeAt = '2026-11-24T21:00:00.000Z'
    const toastedPadding = makeToastedPadding()

    await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* postgresMigrations
          const query = yield* readCalibrationInventorySql
          const result = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const seq = makeSeq()
                const cycleOrdinal = makeSeq()
                const genA = sha256('gen-v44-a')
                const genB = sha256('gen-v44-b')
                const genV43 = sha256('gen-v43')
                const genOther = sha256('gen-other-acct')
                const qualA = sha256('qual-a')
                const qualB = sha256('qual-b')
                const policyA = sha256('policy-a')
                const policyB = sha256('policy-b')
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`

                yield* seedGeneration(acct, genA, 101, openAt, {
                  riskPolicyHash: policyA,
                  researchPlanHash: qualA,
                })
                yield* seedGeneration(acct, genB, 103, openAt, {
                  riskPolicyHash: policyB,
                  researchPlanHash: qualB,
                })
                yield* seedGeneration(acct, genV43, 105, openAt, {
                  protocol: {
                    schemaVersion: retainedJevProtocolV43Document.schemaVersion,
                    parameterHash: v43ParameterHash,
                    protocolHash: v43ProtocolHash,
                  },
                  riskPolicyHash: policyA,
                  researchPlanHash: qualA,
                })
                yield* seedGeneration('acct-other', genOther, 107, openAt, {
                  riskPolicyHash: policyA,
                  researchPlanHash: qualA,
                })

                const seedEntry = (input: {
                  readonly tag: string
                  readonly accountId?: string
                  readonly date?: string
                  readonly gen: string
                  readonly qual?: string
                  readonly policy?: string
                  readonly symbol: string
                  readonly qty?: string
                  readonly bracket?: boolean
                  readonly at: string
                  readonly feeMicros?: string
                  readonly protocol?: {
                    readonly schemaVersion: string
                    readonly parameterHash: string
                    readonly protocolHash: string
                  }
                  readonly omitReceipt?: boolean
                  readonly receiptRecordedAt?: string
                  readonly omitIntent?: boolean
                  readonly omitAuthorityGenerationBinding?: boolean
                  readonly cycleUpdatedAt?: string
                  readonly intentCreatedAt?: string
                  readonly decisionCreatedAt?: string
                  readonly toastedPadding?: string
                }) =>
                  Effect.gen(function* () {
                    const accountId = input.accountId ?? acct
                    const date = input.date ?? sessionDate
                    const cycleId = sha256(`c:${input.tag}`)
                    const intentId = sha256(`i:${input.tag}`)
                    const qty = input.qty ?? '1000000000'
                    const qual = input.qual ?? (input.gen === genB ? qualB : qualA)
                    const policy = input.policy ?? (input.gen === genB ? policyB : policyA)
                    const dec = makeSyntheticDecision({
                      cycleId,
                      accountId,
                      sessionDate: date,
                      authorityGenerationHash: input.gen,
                      qualificationRunId: qual,
                      policyHash: policy,
                      intentId,
                      symbol: input.symbol,
                      quantityAtoms: qty,
                      ...(input.protocol === undefined
                        ? {}
                        : {
                            protocolSchemaVersion: input.protocol.schemaVersion,
                            parameterHash: input.protocol.parameterHash,
                            protocolHash: input.protocol.protocolHash,
                          }),
                      ...(input.omitIntent === undefined ? {} : { omitIntentFromOrderedIds: input.omitIntent }),
                      ...(input.omitAuthorityGenerationBinding === undefined
                        ? {}
                        : { omitAuthorityGenerationBinding: input.omitAuthorityGenerationBinding }),
                      ...(input.decisionCreatedAt === undefined ? {} : { decisionCreatedAt: input.decisionCreatedAt }),
                      ...(input.toastedPadding === undefined ? {} : { toastedPadding: input.toastedPadding }),
                    })
                    yield* seedCycleAndDecision({
                      cycleId,
                      accountId,
                      qualificationRunId: qual,
                      entryAttemptOrdinal: cycleOrdinal(),
                      sessionDate: date,
                      strategyProtocolHash: input.protocol?.protocolHash ?? v44ProtocolHash,
                      executionOpenAt: `${date}T14:30:00.000Z`,
                      executionCloseAt: `${date}T21:00:00.000Z`,
                      submissionOpenAt: `${date}T14:40:00.000Z`,
                      submissionCutoffAt: `${date}T20:40:00.000Z`,
                      cycleCreatedAt: `${date}T14:44:00.000Z`,
                      ...(input.cycleUpdatedAt === undefined ? {} : { cycleUpdatedAt: input.cycleUpdatedAt }),
                      decisionDocument: dec.document,
                      decisionCreatedAt: input.decisionCreatedAt ?? `${date}T14:47:00.000Z`,
                    })
                    const expectedParentOrderId = `ord-${input.tag}`
                    yield* seedIntent({
                      intentId,
                      accountId,
                      clientOrderId: `cli-${input.tag}`,
                      cycleId,
                      symbol: input.symbol,
                      side: OrderSide.Buy,
                      quantityAtoms: qty,
                      limitPriceMicros: '100000000',
                      protection:
                        input.bracket === false
                          ? null
                          : {
                              _tag: 'Bracket',
                              stopPriceMicros: '95000000',
                              stopLimitPriceMicros: '94000000',
                              profitLimitPriceMicros: '112000000',
                            },
                      decisionHash: dec.decisionHash,
                      policyHash: dec.policyHash,
                      authorityGenerationHash: input.gen,
                      createdAt: input.intentCreatedAt ?? `${date}T14:47:00.000Z`,
                      submitStartedAt: `${date}T14:48:00.000Z`,
                      submitOutcome: {
                        kind: 'accepted',
                        brokerOrderId: expectedParentOrderId,
                        occurredAt: `${date}T14:48:01.000Z`,
                      },
                    })
                    const parentOrderId = yield* seedOrderAndFill(seq, {
                      accountId,
                      tag: input.tag,
                      brokerOrderId: expectedParentOrderId,
                      intentId,
                      symbol: input.symbol,
                      side: OrderSide.Buy,
                      quantityAtoms: qty,
                      limitPriceMicros: '100000000',
                      feeMicros: input.feeMicros ?? '1000',
                      at: input.at,
                      ...(input.omitReceipt === undefined ? {} : { omitReceipt: input.omitReceipt }),
                      ...(input.receiptRecordedAt === undefined ? {} : { receiptRecordedAt: input.receiptRecordedAt }),
                    })
                    return { cycleId, intentId, parentOrderId, dec }
                  })

                // E1: Valid v44 Bracket NATIVE_TARGET with TOASTed (~160 KB) shadow decision document
                const e1 = yield* seedEntry({
                  tag: 'e1',
                  gen: genA,
                  symbol: 'NVDA',
                  at: '2026-11-24T15:00:00.000000000Z',
                  toastedPadding,
                })
                const [{ docBytes }] = yield* sql<{ readonly docBytes: number }>`
                  SELECT pg_column_size(document) AS "docBytes"
                  FROM public.autonomous_cycle_shadow_decisions
                  WHERE cycle_id = ${e1.cycleId}
                `
                expect(docBytes).toBeGreaterThan(16_384)
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e1-tp',
                  intentId: null,
                  symbol: 'NVDA',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  priceAtoms: '112500000000',
                  feeMicros: '2000',
                  parentBrokerOrderId: e1.parentOrderId,
                  realizedPnlMicros: '12500000',
                  at: '2026-11-24T16:00:00.000000000Z',
                })

                // E2: Zero closing fills (genB, NVDA) -> UNKNOWN_NO_OBSERVED_EXIT, null closing booleans/fees/PnL
                const e2 = yield* seedEntry({
                  tag: 'e2',
                  gen: genB,
                  symbol: 'NVDA',
                  at: '2026-11-24T15:05:00.000000000Z',
                })

                // E3: Standalone OCO NATIVE_TARGET (MSFT, genA)
                const e3 = yield* seedEntry({
                  tag: 'e3',
                  gen: genA,
                  symbol: 'MSFT',
                  bracket: false,
                  at: '2026-11-24T15:10:00.000000000Z',
                })
                const e3OcoId = sha256('i:e3-oco')
                yield* seedIntent({
                  intentId: e3OcoId,
                  accountId: acct,
                  clientOrderId: 'cli-e3-oco',
                  cycleId: e3.cycleId,
                  symbol: 'MSFT',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  protection: {
                    _tag: 'Oco',
                    stopPriceMicros: '95000000',
                    stopLimitPriceMicros: '94000000',
                    profitLimitPriceMicros: '112000000',
                    entryDecisionHash: e3.dec.contentHash,
                  },
                  decisionHash: sha256('ed:e3'),
                  policyHash: policyA,
                  authorityGenerationHash: genA,
                  createdAt: '2026-11-24T15:11:00.000Z',
                  submitStartedAt: '2026-11-24T15:11:05.000Z',
                  submitOutcome: {
                    kind: 'accepted',
                    brokerOrderId: 'ord-e3-oco',
                    occurredAt: '2026-11-24T15:11:06.000Z',
                  },
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e3-oco',
                  brokerOrderId: 'ord-e3-oco',
                  intentId: e3OcoId,
                  symbol: 'MSFT',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  feeMicros: '500',
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T16:10:00.000000000Z',
                })

                // E4: Application closure via autonomous_cycle_paper_closures (AAPL, genA) -> UNKNOWN_APPLICATION_EXIT
                const e4 = yield* seedEntry({
                  tag: 'e4',
                  gen: genA,
                  symbol: 'AAPL',
                  at: '2026-11-24T15:15:00.000000000Z',
                })
                const e4CloseId = sha256('i:e4-close')
                yield* seedIntent({
                  intentId: e4CloseId,
                  accountId: acct,
                  clientOrderId: 'cli-e4-close',
                  cycleId: e4.cycleId,
                  symbol: 'AAPL',
                  side: OrderSide.Sell,
                  limitPriceMicros: '101000000',
                  protection: null,
                  decisionHash: sha256('cd:e4'),
                  policyHash: policyA,
                  authorityGenerationHash: genA,
                  createdAt: '2026-11-24T19:00:00.000Z',
                  submitStartedAt: '2026-11-24T19:00:05.000Z',
                  submitOutcome: {
                    kind: 'accepted',
                    brokerOrderId: 'ord-e4-close',
                    occurredAt: '2026-11-24T19:00:06.000Z',
                  },
                })
                yield* sql`
                  INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                  VALUES (${e4.cycleId}, ${sql.json({
                    schemaVersion: 'bayn.paper-cycle-closure.v1',
                    contentHash: sha256('cl:e4'),
                    cycleId: e4.cycleId,
                    entryDecisionHash: e4.dec.contentHash,
                    createdAt: '2026-11-24T19:00:00.000Z',
                    expiresAt: closeAt,
                    document: {
                      schemaVersion: 'bayn.paper-cycle-decision.v2',
                      contentHash: sha256('cld:e4'),
                      mode: 'PAPER',
                      dispatchable: true,
                      createdAt: '2026-11-24T19:00:00.000Z',
                      submissionCutoffAt: closeAt,
                      expiresAt: closeAt,
                      bindings: {
                        accountId: acct,
                        cycleId: e4.cycleId,
                        authorityGenerationHash: genA,
                        qualificationRunId: qualA,
                        policyHash: policyA,
                      },
                      orderedIntentIds: [e4CloseId],
                    },
                  })}, '2026-11-24T19:00:00.000Z', ${closeAt})
                `
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e4-close',
                  intentId: e4CloseId,
                  symbol: 'AAPL',
                  side: OrderSide.Sell,
                  limitPriceMicros: '101000000',
                  feeMicros: '700',
                  realizedPnlMicros: '1000000',
                  at: '2026-11-24T19:05:00.000000000Z',
                })

                // E5: Partial exit (1 of 2 shares, META) -> UNKNOWN_MIXED_OR_PARTIAL_EXIT, null realizedPnlMicros
                const e5 = yield* seedEntry({
                  tag: 'e5',
                  gen: genA,
                  symbol: 'META',
                  qty: '2000000000',
                  at: '2026-11-24T15:20:00.000000000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e5-part',
                  intentId: null,
                  symbol: 'META',
                  side: OrderSide.Sell,
                  quantityAtoms: '2000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  parentBrokerOrderId: e5.parentOrderId,
                  status: OrderStatus.PartiallyFilled,
                  feeMicros: '500',
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T16:20:00.000000000Z',
                })

                // E6: Non-v44 (v43) protocol on GOOG -> shadow decision must NOT be probed
                const e6 = yield* seedEntry({
                  tag: 'e6',
                  gen: genV43,
                  qual: qualA,
                  policy: policyA,
                  symbol: 'GOOG',
                  protocol: {
                    schemaVersion: retainedJevProtocolV43Document.schemaVersion,
                    parameterHash: v43ParameterHash,
                    protocolHash: v43ProtocolHash,
                  },
                  at: '2026-11-24T15:30:00.000000000Z',
                })

                // E7: Missing bindings.authorityGenerationHash (AMZN) — passes all PG storage CHECK constraints
                // without loosening constraints, and MUST fail closed with SHADOW_DECISION_BINDINGS_MISMATCH.
                const e7 = yield* seedEntry({
                  tag: 'e7-missing-binding',
                  gen: genA,
                  symbol: 'AMZN',
                  omitAuthorityGenerationBinding: true,
                  at: '2026-11-24T15:32:00.000000000Z',
                })

                // E8: V44 generation with intent omitted from orderedIntentIds (AMD)
                const e8 = yield* seedEntry({
                  tag: 'e8',
                  gen: genA,
                  symbol: 'AMD',
                  omitIntent: true,
                  at: '2026-11-24T15:35:00.000000000Z',
                })

                // E9: Opening-after-fill clock violation (NFLX)
                const e9 = yield* seedEntry({
                  tag: 'e9',
                  gen: genA,
                  symbol: 'NFLX',
                  at: '2026-11-24T14:25:00.000000000Z',
                })

                // E10: Pre-parent closing fill (AVGO) -> rejected; MUST NOT emit closing atoms/PnL/fees/timestamp
                const e10 = yield* seedEntry({
                  tag: 'e10',
                  gen: genA,
                  symbol: 'AVGO',
                  at: '2026-11-24T15:40:00.000000000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e10-tp',
                  intentId: null,
                  symbol: 'AVGO',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  feeMicros: '900',
                  parentBrokerOrderId: e10.parentOrderId,
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T15:39:00.000000000Z',
                })

                // E11: Post-Dec-7 accounting receipt (TSLA) -> parentAccountedWithReceipt = false
                const e11 = yield* seedEntry({
                  tag: 'e11',
                  gen: genA,
                  symbol: 'TSLA',
                  receiptRecordedAt: '2026-12-07T00:00:01.000Z',
                  at: '2026-11-24T15:45:00.000000000Z',
                })

                // E12: Cross-generation exit (CRM genA closed by genB OCO) -> rejected; ZERO validated closing values
                const e12 = yield* seedEntry({
                  tag: 'e12',
                  gen: genA,
                  symbol: 'CRM',
                  bracket: false,
                  at: '2026-11-24T15:50:00.000000000Z',
                })
                const e12CrossId = sha256('i:e12-cross')
                yield* seedIntent({
                  intentId: e12CrossId,
                  accountId: acct,
                  clientOrderId: 'cli-e12-cross',
                  cycleId: e12.cycleId,
                  symbol: 'CRM',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  protection: {
                    _tag: 'Oco',
                    stopPriceMicros: '95000000',
                    stopLimitPriceMicros: '94000000',
                    profitLimitPriceMicros: '112000000',
                    entryDecisionHash: e12.dec.contentHash,
                  },
                  decisionHash: sha256('ed:e12'),
                  policyHash: policyB,
                  authorityGenerationHash: genB,
                  createdAt: '2026-11-24T15:51:00.000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e12-cross',
                  intentId: e12CrossId,
                  symbol: 'CRM',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  feeMicros: '800',
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T16:50:00.000000000Z',
                })

                // E13: Ambiguous broker order role (ORCL child changes STOP_LIMIT -> LIMIT) -> rejected; ZERO validated closing values
                const e13 = yield* seedEntry({
                  tag: 'e13',
                  gen: genA,
                  symbol: 'ORCL',
                  at: '2026-11-24T15:55:00.000000000Z',
                })
                yield* seedOrder(seq, {
                  accountId: acct,
                  brokerOrderId: 'ord-e13-child',
                  clientOrderId: 'cli-e13-child',
                  intentId: null,
                  symbol: 'ORCL',
                  side: OrderSide.Sell,
                  orderType: 'STOP_LIMIT',
                  filledQuantityAtoms: '0',
                  limitPriceMicros: '94000000',
                  stopPriceMicros: '95000000',
                  parentBrokerOrderId: e13.parentOrderId,
                  status: OrderStatus.New,
                  at: '2026-11-24T15:56:00.000000000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e13-child',
                  brokerOrderId: 'ord-e13-child',
                  clientOrderId: 'cli-e13-child',
                  intentId: null,
                  symbol: 'ORCL',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  feeMicros: '600',
                  parentBrokerOrderId: e13.parentOrderId,
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T16:55:00.000000000Z',
                })

                // E14: Ambiguous parent root (IBM has TWO distinct parent_broker_order_ids on the same entry intent)
                // -> CANNOT emit realized values, direct fees, or validated closing values.
                const e14 = yield* seedEntry({
                  tag: 'e14-ambig-root',
                  gen: genA,
                  symbol: 'IBM',
                  at: '2026-11-24T16:00:00.000000000Z',
                })
                const e14SecondParent = yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e14-ambig-root-2',
                  brokerOrderId: 'ord-e14-parent-2',
                  clientOrderId: 'cli-e14-ambig-root',
                  intentId: e14.intentId,
                  symbol: 'IBM',
                  side: OrderSide.Buy,
                  limitPriceMicros: '100000000',
                  feeMicros: '1000',
                  at: '2026-11-24T16:00:05.000000000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e14-tp',
                  intentId: null,
                  symbol: 'IBM',
                  side: OrderSide.Sell,
                  limitPriceMicros: '112000000',
                  feeMicros: '1500',
                  parentBrokerOrderId: e14.parentOrderId,
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T17:00:00.000000000Z',
                })

                // E15: Post-Dec-7 shadow decision timestamp on Nov 24 cycle -> MISSING_SHADOW_DECISION
                const e15 = yield* seedEntry({
                  tag: 'e15-dec7-decision',
                  gen: genA,
                  symbol: 'COST',
                  decisionCreatedAt: '2026-12-07T00:00:00.000Z',
                  cycleUpdatedAt: '2026-11-24T15:00:00.000Z',
                  at: '2026-11-24T16:05:00.000000000Z',
                })

                // E16: Post-Dec-7 paper closure on Nov 24 cycle -> NOT accepted as APPLICATION_EXIT (rejected)
                const e16 = yield* seedEntry({
                  tag: 'e16-dec7-closure',
                  gen: genA,
                  symbol: 'WMT',
                  at: '2026-11-24T16:10:00.000000000Z',
                })
                const e16CloseId = sha256('i:e16-close')
                yield* seedIntent({
                  intentId: e16CloseId,
                  accountId: acct,
                  clientOrderId: 'cli-e16-close',
                  cycleId: e16.cycleId,
                  symbol: 'WMT',
                  side: OrderSide.Sell,
                  limitPriceMicros: '101000000',
                  protection: null,
                  decisionHash: sha256('cd:e16'),
                  policyHash: policyA,
                  authorityGenerationHash: genA,
                  createdAt: '2026-11-24T19:10:00.000Z',
                })
                yield* sql`
                  INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                  VALUES (${e16.cycleId}, ${sql.json({
                    schemaVersion: 'bayn.paper-cycle-closure.v1',
                    contentHash: sha256('cl:e16'),
                    cycleId: e16.cycleId,
                    entryDecisionHash: e16.dec.contentHash,
                    createdAt: '2026-12-07T00:00:00.000Z',
                    expiresAt: '2026-12-07T01:00:00.000Z',
                    document: {
                      schemaVersion: 'bayn.paper-cycle-decision.v2',
                      contentHash: sha256('cld:e16'),
                      mode: 'PAPER',
                      dispatchable: true,
                      createdAt: '2026-12-07T00:00:00.000Z',
                      submissionCutoffAt: '2026-12-07T01:00:00.000Z',
                      expiresAt: '2026-12-07T01:00:00.000Z',
                      bindings: {
                        accountId: acct,
                        cycleId: e16.cycleId,
                        authorityGenerationHash: genA,
                        qualificationRunId: qualA,
                        policyHash: policyA,
                      },
                      orderedIntentIds: [e16CloseId],
                    },
                  })}, '2026-12-07T00:00:00.000Z', '2026-12-07T01:00:00.000Z')
                `
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e16-close',
                  intentId: e16CloseId,
                  symbol: 'WMT',
                  side: OrderSide.Sell,
                  limitPriceMicros: '101000000',
                  feeMicros: '500',
                  realizedPnlMicros: '1000000',
                  at: '2026-11-24T19:15:00.000000000Z',
                })

                // Dec 7 cutoff witnesses on cycle.updated_at and intent.updated_at -> excluded entirely!
                yield* seedEntry({
                  tag: 'iso-dec7-cycle-updated',
                  gen: genA,
                  symbol: 'PEP',
                  cycleUpdatedAt: '2026-12-07T00:00:00.000Z',
                  at: '2026-11-24T16:15:00.000000000Z',
                })
                yield* seedEntry({
                  tag: 'iso-dec7-intent-created',
                  gen: genA,
                  symbol: 'KO',
                  intentCreatedAt: '2026-12-07T00:00:00.000Z',
                  at: '2026-11-24T16:20:00.000000000Z',
                })

                // Isolation witnesses: other account, other date, Dec 7, Dec 8, and pre/post-cutoff fees
                yield* seedEntry({
                  tag: 'iso-acct',
                  accountId: 'acct-other',
                  gen: genOther,
                  symbol: 'SPY',
                  at: '2026-11-24T15:00:00.000000000Z',
                })
                yield* seedEntry({
                  tag: 'iso-date',
                  date: '2026-11-25',
                  gen: genA,
                  symbol: 'QQQ',
                  at: '2026-11-25T15:00:00.000000000Z',
                })
                yield* seedEntry({
                  tag: 'iso-dec7',
                  date: '2026-12-07',
                  gen: genA,
                  symbol: 'IWM',
                  at: '2026-12-07T15:00:00.000000000Z',
                })
                yield* seedEntry({
                  tag: 'iso-dec8',
                  date: '2026-12-08',
                  gen: genA,
                  symbol: 'DIA',
                  at: '2026-12-08T15:00:00.000000000Z',
                })
                yield* seedFee(acct, 'fee-unposted', sessionDate, '-120000', '2026-11-24T21:30:00.000Z', null)
                yield* seedFee(
                  acct,
                  'fee-posted-dec7',
                  sessionDate,
                  '-150000',
                  '2026-11-24T21:35:00.000Z',
                  '2026-12-07T00:00:00.000Z',
                )
                yield* seedFee(
                  acct,
                  'fee-dec7-excluded',
                  sessionDate,
                  '-500000',
                  '2026-12-07T01:00:00.000Z',
                  '2026-12-07T01:05:00.000Z',
                )
                yield* seedReconciliation({
                  accountId: acct,
                  tag: 'post-session-exact',
                  reconciledAt: '2026-11-24T21:05:00.000Z',
                })

                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                yield* createAuditRole
                yield* sql`SET LOCAL ROLE bayn_audit_ro`

                const rows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [acct, sessionDate])
                const inv = Result.getOrThrow(decodeJevCalibrationInventory(rows[0]?.inventory))
                expect(inv.status).toBe(CalibrationInventoryStatus.Measured)
                expect(inv.verificationLevel).toBe(CalibrationVerificationLevel.SqlWitnessOnly)
                // 16 cycles in-scope (PEP excluded by cycle.updated_at >= Dec 7; KO cycle present but intent excluded by intent.updated_at >= Dec 7)
                // 17 entry roots (E1..E13, 2 roots for E14 ambiguous parent, E15, E16 = 17 roots; WMT close intent isn't excluded as closure so check by intent+order)
                const byKey = new Map(
                  inv.entries.map((entry) => [`${entry.entryIntentId}:${entry.parentBrokerOrderId}`, entry]),
                )

                // Dec 7 cycle and intent witnesses never enter entries
                expect(inv.entries.some((entry) => entry.symbol === 'PEP')).toBe(false)
                expect(inv.entries.some((entry) => entry.symbol === 'KO')).toBe(false)

                // Raw SQL NEVER claims exactV44Proof = true
                expect(inv.stageCounts.exactV44ProofEntries).toBe(0)
                expect(inv.entries.every((entry) => !entry.exactV44Proof && !entry.canonicalDecisionVerified)).toBe(
                  true,
                )

                // E1: valid SQL witness with positive direct fees on both legs
                expect(byKey.get(`${e1.intentId}:${e1.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: true,
                  exactV44Proof: false,
                  v44ProofFailureReasons: [CalibrationV44FailureReason.CanonicalDecisionUnverified],
                  nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                  closingFillCount: 1,
                  rejectedClosingFillCount: 0,
                  directFillFeesVerified: true,
                  directParentFeeMicros: '1000',
                  directClosingFeeMicros: '2000',
                  realizedPnlMicros: '12500000',
                  firstClosingFillAt: '2026-11-24T16:00:00.000000000Z',
                })

                // E2: zero closing fills -> explicit UNKNOWN (null booleans, null fees/PnL/timestamp, directFillFeesVerified = false)
                expect(byKey.get(`${e2.intentId}:${e2.parentOrderId}`)).toMatchObject({
                  authorityGenerationHash: genB,
                  sqlWitnessPassed: true,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownNoObservedExit,
                  parentPrecedesClosingFills: null,
                  closingFillCount: 0,
                  rejectedClosingFillCount: 0,
                  closingFilledAtoms: '0',
                  closingAccountedWithReceipt: null,
                  directFillFeesVerified: false,
                  directParentFeeMicros: '1000',
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  firstClosingFillAt: null,
                })

                // E3: standalone OCO NATIVE_TARGET
                expect(byKey.get(`${e3.intentId}:${e3.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: true,
                  nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                  directFillFeesVerified: true,
                  directClosingFeeMicros: '500',
                  realizedPnlMicros: '12000000',
                })

                // E4: application closure (pre-Dec-7, matching lineage)
                expect(byKey.get(`${e4.intentId}:${e4.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: true,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownApplicationExit,
                  closingFillCount: 1,
                  rejectedClosingFillCount: 0,
                })

                // E5: partial exit -> null realizedPnlMicros AND unknown closing direct fees (incomplete exit!)
                expect(byKey.get(`${e5.intentId}:${e5.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: true,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
                  directFillFeesVerified: false,
                  directParentFeeMicros: '1000',
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                })

                // E6: non-v44 (v43) -> NON_V44_AUTHORITY_GENERATION and withheld economics
                expect(byKey.get(`${e6.intentId}:${e6.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  directFillFeesVerified: false,
                  directParentFeeMicros: null,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.NonV44AuthorityGeneration,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E7: Missing bindings.authorityGenerationHash -> MUST fail closed with SHADOW_DECISION_BINDINGS_MISMATCH!
                expect(byKey.get(`${e7.intentId}:${e7.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  exactV44Proof: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  directFillFeesVerified: false,
                  directParentFeeMicros: null,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.ShadowDecisionBindingsMismatch,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E8: omitted from orderedIntentIds
                expect(byKey.get(`${e8.intentId}:${e8.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  directFillFeesVerified: false,
                  directParentFeeMicros: null,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.IntentNotBoundInDecision,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E9: opening after fill
                expect(byKey.get(`${e9.intentId}:${e9.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  openingPrecedesFills: false,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  realizedPnlMicros: null,
                })

                // E10: pre-parent closing fill -> REJECTED; zero validated closing atoms, null PnL/fees/timestamp!
                expect(byKey.get(`${e10.intentId}:${e10.parentOrderId}`)).toMatchObject({
                  parentPrecedesClosingFills: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  closingFillCount: 0,
                  rejectedClosingFillCount: 1,
                  closingFilledAtoms: '0',
                  closingAccountedWithReceipt: false,
                  directFillFeesVerified: false,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  firstClosingFillAt: null,
                })

                // E11: post-Dec-7 accounting receipt -> parentAccountedWithReceipt = false
                expect(byKey.get(`${e11.intentId}:${e11.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  parentAccountedWithReceipt: false,
                  directParentFeeMicros: null,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })

                // E12: cross-generation exit -> REJECTED; zero validated closing atoms, null PnL/fees/timestamp!
                expect(byKey.get(`${e12.intentId}:${e12.parentOrderId}`)).toMatchObject({
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  closingFillCount: 0,
                  rejectedClosingFillCount: 1,
                  closingFilledAtoms: '0',
                  closingAccountedWithReceipt: false,
                  directFillFeesVerified: false,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  firstClosingFillAt: null,
                })

                // E13: ambiguous child order role -> REJECTED; zero validated closing atoms, null PnL/fees/timestamp!
                expect(byKey.get(`${e13.intentId}:${e13.parentOrderId}`)).toMatchObject({
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  closingFillCount: 0,
                  rejectedClosingFillCount: 1,
                  closingFilledAtoms: '0',
                  closingAccountedWithReceipt: false,
                  directFillFeesVerified: false,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  firstClosingFillAt: null,
                })

                // E14: ambiguous parent root (two parent broker orders for same entry intent) -> NO realized values!
                for (const parentOrderId of [e14.parentOrderId, e14SecondParent]) {
                  expect(byKey.get(`${e14.intentId}:${parentOrderId}`)).toMatchObject({
                    sqlWitnessPassed: false,
                    nativeOutcome: CalibrationNativeOutcome.Unknown,
                    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                    closingFillCount: 0,
                    closingFilledAtoms: '0',
                    directFillFeesVerified: false,
                    directParentFeeMicros: null,
                    directClosingFeeMicros: null,
                    realizedPnlMicros: null,
                    firstClosingFillAt: null,
                  })
                  expect(byKey.get(`${e14.intentId}:${parentOrderId}`)?.v44ProofFailureReasons).toContain(
                    CalibrationV44FailureReason.AmbiguousOrMissingParentOrder,
                  )
                }

                // E15: post-Dec-7 shadow decision -> MISSING_SHADOW_DECISION and withheld economics
                expect(byKey.get(`${e15.intentId}:${e15.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  directFillFeesVerified: false,
                  directParentFeeMicros: null,
                  directClosingFeeMicros: null,
                  realizedPnlMicros: null,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.MissingShadowDecision,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E16: post-Dec-7 paper closure -> NOT accepted as APPLICATION_EXIT (rejected exit)
                // AND the WMT close intent must NOT leak as a phantom entry root.
                expect(inv.entries.some((entry) => entry.entryIntentId === e16CloseId)).toBe(false)
                expect(byKey.get(`${e16.intentId}:${e16.parentOrderId}`)).toMatchObject({
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                  closingFillCount: 0,
                  rejectedClosingFillCount: 1,
                  closingFilledAtoms: '0',
                  realizedPnlMicros: null,
                  firstClosingFillAt: null,
                })

                // Pre-Dec-7 fees: 2 observed (fee-unposted + fee-posted-dec7 treated as unposted as of < Dec 7), 0 posted
                expect(inv.feeCoverage).toMatchObject({
                  sessionCashFeeStatus: CalibrationCashFeeStatus.PartialUnposted,
                  observedCashFeeRows: 2,
                  postedCashFeeRows: 0,
                  unpostedCashFeeRows: 2,
                  postedCashFeeSignedMicros: null,
                  perEntryFeeCoverage: 'UNKNOWN',
                  completeSessionFeeCoverage: 'UNKNOWN',
                  cryptoFeeCoverage: 'UNKNOWN',
                })

                // Execution-based behavioral proof: required indexes used, v43 shadow decision NOT probed,
                // and bounded TOAST buffer reads confirm single-detoast execution on the ~160 KB shadow document.
                yield* sql`SET LOCAL enable_seqscan = off`
                const explainRows = yield* sql.unsafe<Readonly<{ 'QUERY PLAN': unknown }>>(
                  `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
                  [acct, sessionDate],
                )
                const nodes: Array<Record<string, unknown>> = []
                const planPayload = explainRows[0]?.['QUERY PLAN']
                if (Array.isArray(planPayload)) {
                  for (const item of planPayload) {
                    if (typeof item === 'object' && item !== null && 'Plan' in item) {
                      collectPlanNodes((item as Record<string, unknown>)['Plan'], nodes)
                    }
                  }
                }
                const cycleScan = nodes.find((node) => node['Relation Name'] === 'autonomous_cycles')
                const shadowScan = nodes.find((node) => node['Relation Name'] === 'autonomous_cycle_shadow_decisions')
                const mutationScan = nodes.find((node) => node['Relation Name'] === 'mutation_events')
                const shadowCte = nodes.find((node) => node['Subplan Name'] === 'CTE v44_shadow_extract')
                const shadowIndex = shadowScan?.['Index Name']
                const shadowCond = shadowScan?.['Index Cond']
                expect(cycleScan?.['Index Name']).toBe('autonomous_cycles_inference_expense_scope')
                expect(mutationScan?.['Index Name']).toBe('mutation_events_intent_id_operation_sequence_key')
                expect(typeof shadowIndex).toBe('string')
                expect([
                  'autonomous_cycle_shadow_decisions_pkey',
                  'autonomous_cycle_shadow_decisions_cycle_id_decision_hash_key',
                ]).toContain(typeof shadowIndex === 'string' ? shadowIndex : '')
                expect(typeof shadowCond === 'string' && shadowCond.includes('cycle_id')).toBe(true)
                // Every v44 root probed except E6 (v43) -> 16 v44 roots out of 17 total roots.
                const shadowLoops = shadowScan?.['Actual Loops']
                expect(typeof shadowLoops === 'number' && shadowLoops < inv.entries.length).toBe(true)
                // Single-detoast behavioral bound: a ~160 KB TOASTed document is ~22 8 KB TOAST chunks;
                // repeated per-expression detoasting (~25-45x) would hit 500+ shared buffers inside v44_shadow_extract.
                const shadowCteHits =
                  typeof shadowCte?.['Shared Hit Blocks'] === 'number'
                    ? shadowCte['Shared Hit Blocks']
                    : Number.POSITIVE_INFINITY
                expect(shadowCteHits).toBeLessThan(250)
                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(result).toBe(rollback)
        }),
        testLayer(),
      ),
    )
  }, 30_000)

  test('honors equity vs continuous crypto market session semantics with explicit UNMEASURED_UNSUPPORTED_MARKET_SESSION evidence', async () => {
    const rollback = Symbol('discard crypto market semantics fixture')
    const sessionDate = '2026-11-24'
    await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* postgresMigrations
          const query = yield* readCalibrationInventorySql
          const result = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const seq = makeSeq()
                const cryptoAcct = 'acct-crypto-only'
                const mixedAcct = 'acct-equity-with-notrade-crypto'
                const genCrypto = sha256('gen-crypto')
                const genMixed = sha256('gen-mixed')
                const qual = sha256('qual-market')
                const policy = sha256('policy-market')
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`
                yield* seedGeneration(cryptoAcct, genCrypto, 201, '2026-11-24T00:00:00.000Z', {
                  riskPolicyHash: policy,
                  researchPlanHash: qual,
                })
                yield* seedGeneration(mixedAcct, genMixed, 203, '2026-11-24T00:00:00.000Z', {
                  riskPolicyHash: policy,
                  researchPlanHash: qual,
                })

                // Case 1: Continuous crypto cycle with a filled BTC/USD entry at 01:00Z (outside NY equity day!)
                const cryptoCycleId = sha256('c:crypto-1')
                const cryptoIntentId = sha256('i:crypto-1')
                yield* seedCycleAndDecision({
                  cycleId: cryptoCycleId,
                  accountId: cryptoAcct,
                  qualificationRunId: qual,
                  sessionDate,
                  strategyProtocolHash: v44ProtocolHash,
                  executionOpenAt: '2026-11-24T01:00:00.000Z',
                  executionCloseAt: '2026-11-24T01:19:00.000Z',
                  submissionOpenAt: '2026-11-24T01:00:00.000Z',
                  submissionCutoffAt: '2026-11-24T01:01:00.000Z',
                  cycleCreatedAt: '2026-11-24T01:00:00.000Z',
                  decisionDocument: null,
                  continuousCrypto: true,
                })
                yield* seedIntent({
                  intentId: cryptoIntentId,
                  accountId: cryptoAcct,
                  clientOrderId: 'cli-crypto-1',
                  cycleId: cryptoCycleId,
                  symbol: 'BTC/USD',
                  side: OrderSide.Buy,
                  timeInForce: 'IOC',
                  limitPriceMicros: '90000000000',
                  protection: null,
                  decisionHash: sha256('d:crypto-1'),
                  policyHash: policy,
                  authorityGenerationHash: genCrypto,
                  createdAt: '2026-11-24T01:00:10.000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: cryptoAcct,
                  tag: 'crypto-1',
                  intentId: cryptoIntentId,
                  symbol: 'BTC/USD',
                  side: OrderSide.Buy,
                  timeInForce: 'IOC',
                  limitPriceMicros: '90000000000',
                  at: '2026-11-24T01:00:15.000000000Z',
                })

                // Case 2: Equity cycle + zero-fill NO_TRADE continuous crypto recovery cycle on same session date
                const eqCycleId = sha256('c:mixed-eq')
                const eqIntentId = sha256('i:mixed-eq')
                const eqDec = makeSyntheticDecision({
                  cycleId: eqCycleId,
                  accountId: mixedAcct,
                  sessionDate,
                  authorityGenerationHash: genMixed,
                  qualificationRunId: qual,
                  policyHash: policy,
                  intentId: eqIntentId,
                  symbol: 'NVDA',
                  quantityAtoms: '1000000000',
                })
                yield* seedCycleAndDecision({
                  cycleId: eqCycleId,
                  accountId: mixedAcct,
                  qualificationRunId: qual,
                  sessionDate,
                  strategyProtocolHash: v44ProtocolHash,
                  executionOpenAt: '2026-11-24T14:30:00.000Z',
                  executionCloseAt: '2026-11-24T21:00:00.000Z',
                  submissionOpenAt: '2026-11-24T14:40:00.000Z',
                  submissionCutoffAt: '2026-11-24T20:40:00.000Z',
                  cycleCreatedAt: '2026-11-24T14:44:00.000Z',
                  decisionDocument: eqDec.document,
                  decisionCreatedAt: '2026-11-24T14:47:00.000Z',
                })
                yield* seedIntent({
                  intentId: eqIntentId,
                  accountId: mixedAcct,
                  clientOrderId: 'cli-mixed-eq',
                  cycleId: eqCycleId,
                  symbol: 'NVDA',
                  side: OrderSide.Buy,
                  limitPriceMicros: '100000000',
                  protection: {
                    _tag: 'Bracket',
                    stopPriceMicros: '95000000',
                    stopLimitPriceMicros: '94000000',
                    profitLimitPriceMicros: '112000000',
                  },
                  decisionHash: eqDec.decisionHash,
                  policyHash: policy,
                  authorityGenerationHash: genMixed,
                  createdAt: '2026-11-24T14:47:00.000Z',
                  submitStartedAt: '2026-11-24T14:48:00.000Z',
                  submitOutcome: {
                    kind: 'accepted',
                    brokerOrderId: 'ord-mixed-eq',
                    occurredAt: '2026-11-24T14:48:01.000Z',
                  },
                })
                yield* seedOrderAndFill(seq, {
                  accountId: mixedAcct,
                  tag: 'mixed-eq',
                  intentId: eqIntentId,
                  symbol: 'NVDA',
                  side: OrderSide.Buy,
                  limitPriceMicros: '100000000',
                  feeMicros: '1000',
                  at: '2026-11-24T15:00:00.000000000Z',
                })
                yield* seedCycleAndDecision({
                  cycleId: sha256('c:mixed-crypto-notrade'),
                  accountId: mixedAcct,
                  qualificationRunId: qual,
                  sessionDate,
                  strategyProtocolHash: v44ProtocolHash,
                  executionOpenAt: '2026-11-24T02:00:00.000Z',
                  executionCloseAt: '2026-11-24T02:19:00.000Z',
                  submissionOpenAt: '2026-11-24T02:00:00.000Z',
                  submissionCutoffAt: '2026-11-24T02:01:00.000Z',
                  cycleCreatedAt: '2026-11-24T02:00:00.000Z',
                  decisionDocument: null,
                  continuousCrypto: true,
                  cycleState: 'PENDING',
                  entryAttemptOrdinal: 2,
                })

                yield* seedReconciliation({
                  accountId: mixedAcct,
                  tag: 'mixed-post-session-exact',
                  reconciledAt: '2026-11-24T21:05:00.000Z',
                })

                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                yield* createAuditRole
                yield* sql`SET LOCAL ROLE bayn_audit_ro`

                const cryptoRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [cryptoAcct, sessionDate])
                const cryptoInv = Result.getOrThrow(decodeJevCalibrationInventory(cryptoRows[0]?.inventory))
                expect(cryptoInv.status).toBe(CalibrationInventoryStatus.UnmeasuredUnsupportedMarketSession)
                expect(cryptoInv.entries).toEqual([])
                expect(cryptoInv.marketSessionEvidence).toEqual({
                  supportedMarketScope: 'EQUITY_NY_SESSION_ONLY',
                  equitySessionCycles: 0,
                  continuousCryptoCycles: 1,
                  unknownCalendarCycles: 0,
                  continuousCryptoFilledEntries: 1,
                  cryptoSymbolInEquityCycleEntries: 0,
                })

                const mixedRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [mixedAcct, sessionDate])
                const mixedInv = Result.getOrThrow(decodeJevCalibrationInventory(mixedRows[0]?.inventory))
                expect(mixedInv.status).toBe(CalibrationInventoryStatus.Measured)
                expect(mixedInv.entries).toHaveLength(1)
                expect(mixedInv.marketSessionEvidence).toEqual({
                  supportedMarketScope: 'EQUITY_NY_SESSION_ONLY',
                  equitySessionCycles: 1,
                  continuousCryptoCycles: 1,
                  unknownCalendarCycles: 0,
                  continuousCryptoFilledEntries: 0,
                  cryptoSymbolInEquityCycleEntries: 0,
                })

                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(result).toBe(rollback)
        }),
        testLayer(),
      ),
    )
  }, 30_000)

  test('executes calibration-inventory.sql directly via psql, accepts a Nov 24 fixture, and rejects impossible or holdout dates at the scope guard', async () => {
    const psqlPath = Bun.which('psql')
    if (psqlPath === null) {
      throw new Error('psql binary is required for calibration-inventory.sql CLI regression coverage')
    }
    const baseDbUrl = localPostgresTestUrl(baynTestPostgresUrl).toString()
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
    const auditRole = `bayn_psql_audit_${suffix}`
    const auditPassword = crypto.randomUUID().replaceAll('-', '')
    const accountId = 'psql-nov24-account'
    const emptyAccountId = 'psql-empty-account'
    const sessionDate = '2026-11-24'
    const holdoutDate = '2026-12-07'
    const genHash = sha256(`psql-gen:${suffix}`)
    const qualHash = sha256(`psql-qual:${suffix}`)
    const policyHash = sha256(`psql-policy:${suffix}`)
    const nov24CycleId = sha256(`psql-cycle:nov24:${suffix}`)
    const nov24IntentId = sha256(`psql-intent:nov24:${suffix}`)
    const holdoutCycleId = sha256(`psql-cycle:dec7:${suffix}`)
    const holdoutIntentId = sha256(`psql-intent:dec7:${suffix}`)
    const seq = makeSeq()

    const template = await prepareClonedPostgres(baseDbUrl, (url) =>
      Effect.runPromise(provideTestLayer(postgresMigrations, testLayer(url))),
    )
    let roleCreated = false
    try {
      const db = await template.clone()
      try {
        await Effect.runPromise(
          provideTestLayer(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              yield* sql.unsafe(`CREATE ROLE "${auditRole}" LOGIN NOINHERIT PASSWORD '${auditPassword}'`)
              roleCreated = true
              yield* sql.unsafe(`ALTER ROLE "${auditRole}" SET default_transaction_read_only = on`)
              yield* sql`REVOKE USAGE ON SCHEMA public FROM PUBLIC`
              yield* sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${auditRole}"`)
              yield* sql.unsafe(
                `GRANT SELECT ON TABLE ${auditReaderGrantedRelnames.map((rel) => `public."${rel}"`).join(', ')} TO "${auditRole}"`,
              )

              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                  yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`

                  yield* seedGeneration(accountId, genHash, 401, '2026-11-24T14:00:00.000Z', {
                    riskPolicyHash: policyHash,
                    researchPlanHash: qualHash,
                  })

                  // Nov 24-shaped valid equity Jev v44 fixture with native bracket target exit.
                  const nov24Dec = makeSyntheticDecision({
                    cycleId: nov24CycleId,
                    accountId,
                    sessionDate,
                    authorityGenerationHash: genHash,
                    qualificationRunId: qualHash,
                    policyHash,
                    intentId: nov24IntentId,
                    symbol: 'NVDA',
                    quantityAtoms: '1000000000',
                  })
                  yield* seedCycleAndDecision({
                    cycleId: nov24CycleId,
                    accountId,
                    qualificationRunId: qualHash,
                    entryAttemptOrdinal: 1,
                    sessionDate,
                    strategyProtocolHash: v44ProtocolHash,
                    executionOpenAt: '2026-11-24T14:30:00.000Z',
                    executionCloseAt: '2026-11-24T21:00:00.000Z',
                    submissionOpenAt: '2026-11-24T14:40:00.000Z',
                    submissionCutoffAt: '2026-11-24T20:40:00.000Z',
                    cycleCreatedAt: '2026-11-24T14:44:00.000Z',
                    decisionDocument: nov24Dec.document,
                    decisionCreatedAt: '2026-11-24T14:47:00.000Z',
                  })
                  const nov24ParentOrderId = 'ord-psql-nov24-parent'
                  yield* seedIntent({
                    intentId: nov24IntentId,
                    accountId,
                    clientOrderId: 'cli-psql-nov24-parent',
                    cycleId: nov24CycleId,
                    symbol: 'NVDA',
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    limitPriceMicros: '100000000',
                    protection: {
                      _tag: 'Bracket',
                      stopPriceMicros: '95000000',
                      stopLimitPriceMicros: '94000000',
                      profitLimitPriceMicros: '112000000',
                    },
                    decisionHash: nov24Dec.decisionHash,
                    policyHash: nov24Dec.policyHash,
                    authorityGenerationHash: genHash,
                    createdAt: '2026-11-24T14:47:00.000Z',
                    submitStartedAt: '2026-11-24T14:48:00.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: nov24ParentOrderId,
                      occurredAt: '2026-11-24T14:48:01.000Z',
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'psql-nov24-parent',
                    brokerOrderId: nov24ParentOrderId,
                    clientOrderId: 'cli-psql-nov24-parent',
                    intentId: nov24IntentId,
                    symbol: 'NVDA',
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    limitPriceMicros: '100000000',
                    feeMicros: '1000',
                    at: '2026-11-24T15:00:00.000000000Z',
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'psql-nov24-tp',
                    intentId: null,
                    symbol: 'NVDA',
                    side: OrderSide.Sell,
                    limitPriceMicros: '112000000',
                    priceAtoms: '112500000000',
                    feeMicros: '2000',
                    parentBrokerOrderId: nov24ParentOrderId,
                    realizedPnlMicros: '12500000',
                    at: '2026-11-24T16:00:00.000000000Z',
                  })
                  yield* seedReconciliation({
                    accountId,
                    tag: 'psql-nov24-post',
                    reconciledAt: '2026-11-24T21:05:00.000Z',
                  })
                  yield* seedFee(
                    accountId,
                    'psql-nov24-fee',
                    sessionDate,
                    '-250000',
                    '2026-11-24T21:10:00.000Z',
                    '2026-11-24T21:15:00.000Z',
                  )

                  // Seed holdout Dec 7 rows on the same account to prove holdout rejection halts before inventory.
                  const holdoutDec = makeSyntheticDecision({
                    cycleId: holdoutCycleId,
                    accountId,
                    sessionDate: holdoutDate,
                    authorityGenerationHash: genHash,
                    qualificationRunId: qualHash,
                    policyHash,
                    intentId: holdoutIntentId,
                    symbol: 'AAPL',
                    quantityAtoms: '1000000000',
                  })
                  yield* seedCycleAndDecision({
                    cycleId: holdoutCycleId,
                    accountId,
                    qualificationRunId: qualHash,
                    entryAttemptOrdinal: 1,
                    sessionDate: holdoutDate,
                    strategyProtocolHash: v44ProtocolHash,
                    executionOpenAt: '2026-12-07T14:30:00.000Z',
                    executionCloseAt: '2026-12-07T21:00:00.000Z',
                    submissionOpenAt: '2026-12-07T14:40:00.000Z',
                    submissionCutoffAt: '2026-12-07T20:40:00.000Z',
                    cycleCreatedAt: '2026-12-07T14:44:00.000Z',
                    decisionDocument: holdoutDec.document,
                    decisionCreatedAt: '2026-12-07T14:47:00.000Z',
                  })
                  yield* seedIntent({
                    intentId: holdoutIntentId,
                    accountId,
                    clientOrderId: 'cli-psql-dec7-parent',
                    cycleId: holdoutCycleId,
                    symbol: 'AAPL',
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    limitPriceMicros: '100000000',
                    protection: null,
                    decisionHash: holdoutDec.decisionHash,
                    policyHash: holdoutDec.policyHash,
                    authorityGenerationHash: genHash,
                    createdAt: '2026-12-07T14:47:00.000Z',
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'psql-dec7-parent',
                    clientOrderId: 'cli-psql-dec7-parent',
                    intentId: holdoutIntentId,
                    symbol: 'AAPL',
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    limitPriceMicros: '100000000',
                    at: '2026-12-07T15:00:00.000000000Z',
                  })
                  yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                  yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                  yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                }),
              )
            }),
            testLayer(db.url),
          ),
        )

        const auditUrl = new URL(db.url)
        auditUrl.username = auditRole
        auditUrl.password = ''
        const runPsql = (vars: readonly string[]) =>
          Bun.spawnSync(
            [
              psqlPath,
              auditUrl.toString(),
              '-X',
              '-q',
              '-v',
              'ON_ERROR_STOP=1',
              '-At',
              '-v',
              'VERBOSITY=verbose',
              ...vars,
              '-f',
              calibrationInventorySqlPath,
            ],
            {
              env: { ...process.env, PGPASSWORD: auditPassword },
              stdout: 'pipe',
              stderr: 'pipe',
            },
          )

        // 1. Accept Nov 24-shaped valid fixture through real psql read-only execution.
        const nov24Run = runPsql(['-v', `account_id=${accountId}`, '-v', `session_date=${sessionDate}`])
        expect(nov24Run.exitCode).toBe(0)
        expect(nov24Run.stderr.toString('utf8')).toBe('')
        const nov24Inv = Result.getOrThrow(
          decodeJevCalibrationInventory(JSON.parse(nov24Run.stdout.toString('utf8').trim())),
        )
        expect(nov24Inv.status).toBe(CalibrationInventoryStatus.Measured)
        expect(nov24Inv.verificationLevel).toBe(CalibrationVerificationLevel.SqlWitnessOnly)
        expect(nov24Inv.sessionDate).toBe(sessionDate)
        expect(nov24Inv.runtime.currentUser).toBe(auditRole)
        expect(nov24Inv.runtime.transactionReadOnly).toBe('on')
        expect(nov24Inv.stageCounts.sessionExactV44ProtocolCycles).toBe(1)
        expect(nov24Inv.stageCounts.sqlWitnessV44CandidateEntries).toBe(1)
        expect(nov24Inv.stageCounts.sqlWitnessNativeTargetEntries).toBe(1)
        expect(nov24Inv.entries).toHaveLength(1)
        expect(nov24Inv.entries[0]).toMatchObject({
          cycleId: nov24CycleId,
          entryIntentId: nov24IntentId,
          symbol: 'NVDA',
          sqlWitnessPassed: true,
          nativeOutcome: CalibrationNativeOutcome.NativeTarget,
          realizedPnlMicros: '12500000',
          v44ProofFailureReasons: [CalibrationV44FailureReason.CanonicalDecisionUnverified],
        })

        // Valid empty pre-cutoff sessions (including 2026-12-06 boundary) succeed cleanly.
        for (const validEmptyDate of ['2026-11-24', '2026-12-06'] as const) {
          const ok = runPsql(['-v', `account_id=${emptyAccountId}`, '-v', `session_date=${validEmptyDate}`])
          expect(ok.exitCode).toBe(0)
          expect(ok.stderr.toString('utf8')).toBe('')
          const decoded = Result.getOrThrow(
            decodeJevCalibrationInventory(JSON.parse(ok.stdout.toString('utf8').trim())),
          )
          expect(decoded.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
          expect(decoded.verificationLevel).toBe(CalibrationVerificationLevel.SqlWitnessOnly)
          expect(decoded.runtime.currentUser).toBe(auditRole)
          expect(decoded.runtime.transactionReadOnly).toBe('on')
        }

        // 2. Reject impossible calendar dates and malformed dates at the stable scope guard
        // (never SQLSTATE 22008 date/time out of range or 22007 invalid input syntax).
        for (const badDate of [
          '2026-11-31',
          '2026-02-29',
          '0000-01-01',
          'not-a-date',
          '2026-11-24 ',
          ' 2026-11-24',
          '',
        ]) {
          const blocked = runPsql(['-v', `account_id=${accountId}`, '-v', `session_date=${badDate}`])
          const stdout = blocked.stdout.toString('utf8').trim()
          const stderr = blocked.stderr.toString('utf8')
          expect(blocked.exitCode).not.toBe(0)
          expect(stdout).toBe('')
          expect(stderr).toContain('P0001')
          expect(stderr).toContain('Invalid calibration inventory scope')
          expect(stderr).not.toContain('date/time field value out of range')
          expect(stderr).not.toContain('invalid input syntax for type date')
          expect(stderr).not.toContain('22008')
          expect(stderr).not.toContain('22007')
        }

        // 3. Reject holdout dates (>= 2026-12-07) before inventory runs, emitting zero output.
        for (const excludedDate of ['2026-12-07', '2026-12-08', '2026-12-09'] as const) {
          const blocked = runPsql(['-v', `account_id=${accountId}`, '-v', `session_date=${excludedDate}`])
          const stdout = blocked.stdout.toString('utf8').trim()
          const stderr = blocked.stderr.toString('utf8')
          expect(blocked.exitCode).not.toBe(0)
          expect(stdout).toBe('')
          expect(stderr).toContain('P0001')
          expect(stderr).toContain('Invalid calibration inventory scope')
          expect(stderr).not.toContain('date/time field value out of range')
          expect(stderr).not.toContain('invalid input syntax for type date')
        }

        // Reject blank or untrimmed account_id at the same scope guard.
        for (const badAccount of ['', ` ${accountId}`, `${accountId} `]) {
          const blocked = runPsql(['-v', `account_id=${badAccount}`, '-v', `session_date=${sessionDate}`])
          expect(blocked.exitCode).not.toBe(0)
          expect(blocked.stdout.toString('utf8').trim()).toBe('')
          expect(blocked.stderr.toString('utf8')).toContain('Invalid calibration inventory scope')
        }

        const missingSessionDate = runPsql(['-v', `account_id=${accountId}`])
        expect(missingSessionDate.exitCode).not.toBe(0)
        expect(missingSessionDate.stdout.toString('utf8').trim()).toBe('')
        expect(missingSessionDate.stderr.toString('utf8')).toContain('Missing required psql variable')
        expect(missingSessionDate.stderr.toString('utf8')).toContain('session_date')

        const missingAccountId = runPsql(['-v', `session_date=${sessionDate}`])
        expect(missingAccountId.exitCode).not.toBe(0)
        expect(missingAccountId.stdout.toString('utf8').trim()).toBe('')
        expect(missingAccountId.stderr.toString('utf8')).toContain('Missing required psql variable')
        expect(missingAccountId.stderr.toString('utf8')).toContain('account_id')
      } finally {
        await db.dispose()
      }
    } finally {
      await template.dispose()
      if (roleCreated) {
        await Effect.runPromise(
          provideTestLayer(
            Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(`DROP ROLE IF EXISTS "${auditRole}"`)),
            testLayer(baseDbUrl),
          ),
        )
      }
    }
  }, 60_000)

  test('remediates all six calibration inventory correctness defect families with positive controls, negative controls, and explicit unknown outcomes', async () => {
    type RemediationScenario =
      | '1a-partial-native-closing'
      | '1b-valid-application-exit'
      | '1c-forged-application-exit'
      | '2a-retired-paper-observe-paper'
      | '2b-closing-fill-after-retirement'
      | '2c-active-before-retirement'
      | '2d-subms-entry-before-retirement'
      | '2e-subms-closure-before-retirement'
      | '2f-subms-entry-at-retirement'
      | '2g-subms-intent-before-activation'
      | '2h-subms-closure-after-retirement'
      | '3a-parent-order-fill-mismatch'
      | '3b-parent-order-nonterminal-partial'
      | '3c-parent-order-split-fills'
      | '4a-parent-submit-rejected'
      | '4b-parent-submit-wrong-broker-order-id'
      | '4c-parent-submit-recovery-found'
      | '5a-decision-clock-after-fill-nanos'
      | '6a-conflicting-bracket-child-same-day'
      | '6a-conflicting-bracket-child-foreign-date'
      | '6b-unrelated-same-symbol-order'
      | '6c-coalesce-intent-conflict'
      | '7a-reconciliation-unproven'
      | '7b-reconciliation-discrepancy'
      | '7c-closing-fill-unreconciled'
      | '7d-wrong-opening-accounting-direction'
      | '7e-wrong-closing-accounting-direction'

    const runScenario = (scenario: RemediationScenario, authorityVersion: number) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const accountId = `fixture-remed-${scenario}`
        const doc = yield* makePersistenceDocumentFixture(
          accountId,
          authorityVersion,
          false,
          retainedJevProtocolV44Document,
        )
        const target = doc.targetPlan.intentTargets[0]
        const intentId = doc.orderedIntentIds[0]
        const session = doc.executionSession
        const risk = doc.deltaRisk[0]
        if (
          target === undefined ||
          intentId === undefined ||
          session === undefined ||
          risk === undefined ||
          doc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
        ) {
          return yield* Effect.die('Compiled fixture did not produce a v7 entry decision')
        }
        const plan = doc.strategyDecision.exitPolicy.plans[target.symbol]
        if (plan === undefined) return yield* Effect.die('Missing exit plan')
        const sessionDate = doc.strategyDecision.sessionDate
        const totalQty = BigInt(target.quantityAtoms)
        if (totalQty < 2_000_000_000n) {
          return yield* Effect.die(`Expected at least 2 shares for split/partial controls, got ${target.quantityAtoms}`)
        }
        const oneShare = '1000000000'
        const remainderQty = (totalQty - 1_000_000_000n).toString()
        const parentBrokerOrderId = `ord-${scenario}-parent`
        const reproducedIntent = yield* Effect.fromResult(
          makeExecutionIntentFromDecodedPlan(
            {
              schemaVersion: intentPlanSchemaVersion,
              ...target,
              notionalLimitMicros: risk.notionalLimitMicros,
              limitPriceMicros: risk.limitPriceMicros,
              ...(risk.protection === undefined ? {} : { protection: risk.protection }),
            },
            doc.bindings.authorityGenerationHash,
          ),
        )

        const appClosureFixture =
          scenario === '1b-valid-application-exit' || scenario === '1c-forged-application-exit'
            ? yield* makeCompiledApplicationClosure(doc, '2026-09-04T19:00:00.000Z', '2026-09-04T19:30:00.000Z')
            : scenario === '2e-subms-closure-before-retirement'
              ? yield* makeCompiledApplicationClosure(doc, '2026-09-04T19:00:00.123Z', '2026-09-04T19:30:00.000Z')
              : scenario === '2h-subms-closure-after-retirement'
                ? yield* makeCompiledApplicationClosure(doc, '2026-09-04T19:00:00.124Z', '2026-09-04T19:30:00.000Z')
                : undefined

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const seq = makeSeq()
            yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`

            const genActivatedAt =
              scenario === '2a-retired-paper-observe-paper'
                ? '2026-09-04T13:30:00.000Z'
                : scenario === '2g-subms-intent-before-activation'
                  ? `${doc.createdAt.slice(0, 23)}456Z`
                  : session.executionSession.openAt
            yield* seedGeneration(accountId, doc.bindings.authorityGenerationHash, authorityVersion, genActivatedAt, {
              riskPolicyHash: doc.bindings.policyHash,
              researchPlanHash: doc.bindings.qualificationRunId,
            })

            if (scenario === '2a-retired-paper-observe-paper') {
              const observeHash = sha256(`obs-retire:${scenario}`)
              yield* seedObserveRetirement({
                previousGenerationHash: doc.bindings.authorityGenerationHash,
                observeGenerationHash: observeHash,
                authorityVersion: authorityVersion + 2,
                retiredAt: '2026-09-04T14:00:00.000Z',
                accountId: null,
              })
              yield* seedGeneration(
                accountId,
                sha256(`next-paper:${scenario}`),
                authorityVersion + 2,
                '2026-09-04T14:15:00.000Z',
                {
                  riskPolicyHash: doc.bindings.policyHash,
                  researchPlanHash: doc.bindings.qualificationRunId,
                  previousObserveHash: observeHash,
                  skipObserve: true,
                },
              )
            } else if (scenario === '2b-closing-fill-after-retirement') {
              yield* seedObserveRetirement({
                previousGenerationHash: doc.bindings.authorityGenerationHash,
                observeGenerationHash: sha256(`obs-retire:${scenario}`),
                authorityVersion: authorityVersion + 2,
                retiredAt: '2026-09-04T15:30:00.000Z',
                accountId: null,
              })
            } else if (scenario === '2c-active-before-retirement') {
              const observeHash = sha256(`obs-retire:${scenario}`)
              yield* seedObserveRetirement({
                previousGenerationHash: doc.bindings.authorityGenerationHash,
                observeGenerationHash: observeHash,
                authorityVersion: authorityVersion + 2,
                retiredAt: '2026-09-04T17:00:00.000Z',
                accountId: null,
              })
              yield* seedGeneration(
                accountId,
                sha256(`next-paper:${scenario}`),
                authorityVersion + 2,
                '2026-09-04T17:15:00.000Z',
                {
                  riskPolicyHash: doc.bindings.policyHash,
                  researchPlanHash: doc.bindings.qualificationRunId,
                  previousObserveHash: observeHash,
                  skipObserve: true,
                },
              )
            } else if (scenario === '2d-subms-entry-before-retirement' || scenario === '2f-subms-entry-at-retirement') {
              yield* seedObserveRetirement({
                previousGenerationHash: doc.bindings.authorityGenerationHash,
                observeGenerationHash: sha256(`obs-retire:${scenario}`),
                authorityVersion: authorityVersion + 2,
                retiredAt: '2026-09-04T15:06:00.123456Z',
                accountId: null,
              })
            } else if (
              scenario === '2e-subms-closure-before-retirement' ||
              scenario === '2h-subms-closure-after-retirement'
            ) {
              yield* seedObserveRetirement({
                previousGenerationHash: doc.bindings.authorityGenerationHash,
                observeGenerationHash: sha256(`obs-retire:${scenario}`),
                authorityVersion: authorityVersion + 2,
                retiredAt: '2026-09-04T19:00:00.123456Z',
                accountId: null,
              })
            }

            yield* seedCycleAndDecision({
              cycleId: doc.bindings.cycleId,
              accountId,
              qualificationRunId: doc.bindings.qualificationRunId,
              sessionDate,
              strategyProtocolHash: doc.bindings.strategyProtocolHash,
              executionOpenAt: session.executionSession.openAt,
              executionCloseAt: session.executionSession.closeAt,
              submissionOpenAt: session.submissionOpenAt,
              submissionCutoffAt: session.submissionCutoffAt,
              cycleCreatedAt: doc.createdAt,
              decisionDocument: doc as unknown as Record<string, unknown>,
              decisionCreatedAt: doc.createdAt,
            })

            const submitOutcome: SeedSubmitOutcome =
              scenario === '4a-parent-submit-rejected'
                ? { kind: 'rejected', responseStatus: 422, occurredAt: '2026-09-04T15:05:01.000Z' }
                : scenario === '4b-parent-submit-wrong-broker-order-id'
                  ? {
                      kind: 'accepted',
                      brokerOrderId: 'ord-completely-different-order',
                      occurredAt: '2026-09-04T15:05:01.000Z',
                    }
                  : scenario === '4c-parent-submit-recovery-found'
                    ? {
                        kind: 'recovery_found',
                        brokerOrderId: parentBrokerOrderId,
                        unknownAt: '2026-09-04T15:05:01.000Z',
                        recoveredAt: '2026-09-04T15:05:02.000Z',
                      }
                    : {
                        kind: 'accepted',
                        brokerOrderId: parentBrokerOrderId,
                        occurredAt: '2026-09-04T15:05:01.000Z',
                      }

            const parentSubmitStartedAt =
              scenario === '5a-decision-clock-after-fill-nanos' ? doc.createdAt : '2026-09-04T15:05:00.000Z'

            yield* seedIntent({
              intentId,
              accountId,
              clientOrderId: reproducedIntent.clientOrderId,
              cycleId: doc.bindings.cycleId,
              symbol: target.symbol,
              side: OrderSide.Buy,
              quantityAtoms: target.quantityAtoms,
              limitPriceMicros: risk.limitPriceMicros,
              notionalLimitMicros: risk.notionalLimitMicros,
              protection: {
                _tag: 'Bracket',
                stopPriceMicros: plan.levels.stopPriceMicros,
                stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
                profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
              },
              decisionHash: doc.bindings.strategyDecisionHash,
              policyHash: doc.bindings.policyHash,
              authorityGenerationHash: doc.bindings.authorityGenerationHash,
              createdAt: doc.createdAt,
              submitStartedAt: parentSubmitStartedAt,
              submitOutcome,
            })

            if (scenario === '3c-parent-order-split-fills') {
              yield* seedOrder(seq, {
                accountId,
                brokerOrderId: parentBrokerOrderId,
                clientOrderId: reproducedIntent.clientOrderId,
                intentId,
                symbol: target.symbol,
                side: OrderSide.Buy,
                quantityAtoms: target.quantityAtoms,
                filledQuantityAtoms: oneShare,
                limitPriceMicros: risk.limitPriceMicros,
                status: OrderStatus.PartiallyFilled,
                at: '2026-09-04T15:06:00.000000000Z',
              })
              yield* seedFill(seq, {
                accountId,
                fillId: `fill-${scenario}-p1`,
                brokerOrderId: parentBrokerOrderId,
                clientOrderId: reproducedIntent.clientOrderId,
                intentId,
                symbol: target.symbol,
                side: OrderSide.Buy,
                quantityAtoms: oneShare,
                priceAtoms: (BigInt(risk.limitPriceMicros) * 1000n).toString(),
                feeMicros: '500',
                at: '2026-09-04T15:06:00.000000000Z',
              })
              yield* seedOrder(seq, {
                accountId,
                brokerOrderId: parentBrokerOrderId,
                clientOrderId: reproducedIntent.clientOrderId,
                intentId,
                symbol: target.symbol,
                side: OrderSide.Buy,
                quantityAtoms: target.quantityAtoms,
                filledQuantityAtoms: target.quantityAtoms,
                limitPriceMicros: risk.limitPriceMicros,
                status: OrderStatus.Filled,
                at: '2026-09-04T15:06:05.000000000Z',
              })
              yield* seedFill(seq, {
                accountId,
                fillId: `fill-${scenario}-p2`,
                brokerOrderId: parentBrokerOrderId,
                clientOrderId: reproducedIntent.clientOrderId,
                intentId,
                symbol: target.symbol,
                side: OrderSide.Buy,
                quantityAtoms: remainderQty,
                priceAtoms: (BigInt(risk.limitPriceMicros) * 1000n).toString(),
                feeMicros: '500',
                at: '2026-09-04T15:06:05.000000000Z',
              })
            } else {
              const docCreatedMs = Date.parse(doc.createdAt)
              const nanosBeforeDoc = `${utcInstantFromEpochMillis(docCreatedMs - 100).slice(0, 23)}000000Z`
              const afterDocNanos = `${utcInstantFromEpochMillis(docCreatedMs + 500).slice(0, 23)}000000Z`
              yield* seedOrderAndFill(seq, {
                accountId,
                tag: `${scenario}-parent`,
                brokerOrderId: parentBrokerOrderId,
                clientOrderId: reproducedIntent.clientOrderId,
                intentId,
                symbol: target.symbol,
                side: OrderSide.Buy,
                quantityAtoms: target.quantityAtoms,
                filledQuantityAtoms:
                  scenario === '3b-parent-order-nonterminal-partial' ? oneShare : target.quantityAtoms,
                fillQuantityAtoms:
                  scenario === '3a-parent-order-fill-mismatch' || scenario === '3b-parent-order-nonterminal-partial'
                    ? oneShare
                    : target.quantityAtoms,
                status:
                  scenario === '3b-parent-order-nonterminal-partial' ? OrderStatus.PartiallyFilled : OrderStatus.Filled,
                limitPriceMicros: risk.limitPriceMicros,
                feeMicros: '1000',
                shortPosition: scenario === '7d-wrong-opening-accounting-direction',
                realizedPnlMicros: scenario === '7d-wrong-opening-accounting-direction' ? '500' : '0',
                at:
                  scenario === '5a-decision-clock-after-fill-nanos'
                    ? afterDocNanos
                    : scenario === '2d-subms-entry-before-retirement'
                      ? '2026-09-04T15:06:00.123100000Z'
                      : scenario === '2f-subms-entry-at-retirement'
                        ? '2026-09-04T15:06:00.123456000Z'
                        : '2026-09-04T15:06:00.000000000Z',
                ...(scenario === '5a-decision-clock-after-fill-nanos'
                  ? { fillOccurredAt: afterDocNanos, fillSourceTimestamp: nanosBeforeDoc }
                  : {}),
              })
            }

            if (appClosureFixture !== undefined) {
              const closeOrderId = `ord-${scenario}-app-close`
              const storedClosure =
                scenario === '1c-forged-application-exit'
                  ? { ...appClosureFixture.closure, contentHash: sha256(`forged:${scenario}`) }
                  : appClosureFixture.closure
              const closeSubmitStartedAt =
                scenario === '2e-subms-closure-before-retirement'
                  ? '2026-09-04T19:00:00.123100Z'
                  : scenario === '2h-subms-closure-after-retirement'
                    ? '2026-09-04T19:00:00.124100Z'
                    : '2026-09-04T19:00:05.000Z'
              const closeSubmitAcceptedAt =
                scenario === '2e-subms-closure-before-retirement'
                  ? '2026-09-04T19:00:00.123200Z'
                  : scenario === '2h-subms-closure-after-retirement'
                    ? '2026-09-04T19:00:00.124200Z'
                    : '2026-09-04T19:00:06.000Z'
              const closeFillAt =
                scenario === '2e-subms-closure-before-retirement'
                  ? '2026-09-04T19:00:00.123300000Z'
                  : scenario === '2h-subms-closure-after-retirement'
                    ? '2026-09-04T19:00:00.124300000Z'
                    : '2026-09-04T19:05:00.000000000Z'
              yield* seedIntent({
                intentId: appClosureFixture.closeIntentId,
                accountId,
                clientOrderId: appClosureFixture.closeIntent.clientOrderId,
                cycleId: doc.bindings.cycleId,
                symbol: target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: appClosureFixture.closeTarget.quantityAtoms,
                limitPriceMicros: appClosureFixture.closeRisk.limitPriceMicros,
                notionalLimitMicros: appClosureFixture.closeRisk.notionalLimitMicros,
                protection: null,
                decisionHash: appClosureFixture.closure.document.bindings.strategyDecisionHash,
                policyHash: doc.bindings.policyHash,
                authorityGenerationHash: doc.bindings.authorityGenerationHash,
                createdAt: appClosureFixture.closure.createdAt,
                submitStartedAt: closeSubmitStartedAt,
                submitOutcome: {
                  kind: 'accepted',
                  brokerOrderId: closeOrderId,
                  occurredAt: closeSubmitAcceptedAt,
                },
              })
              yield* sql`
                INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                VALUES (
                  ${doc.bindings.cycleId},
                  ${sql.json(storedClosure)},
                  ${appClosureFixture.closure.createdAt},
                  ${appClosureFixture.closure.expiresAt}
                )
              `
              yield* seedOrderAndFill(seq, {
                accountId,
                tag: `${scenario}-app-close`,
                brokerOrderId: closeOrderId,
                clientOrderId: appClosureFixture.closeIntent.clientOrderId,
                intentId: appClosureFixture.closeIntentId,
                symbol: target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: target.quantityAtoms,
                limitPriceMicros: appClosureFixture.closeRisk.limitPriceMicros,
                feeMicros: '2500',
                realizedPnlMicros: '1500000',
                at: closeFillAt,
              })
            } else if (scenario === '1a-partial-native-closing') {
              yield* seedOrderAndFill(seq, {
                accountId,
                tag: `${scenario}-tp-partial`,
                intentId: null,
                symbol: target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: target.quantityAtoms,
                filledQuantityAtoms: oneShare,
                limitPriceMicros: plan.levels.profitLimitPriceMicros,
                priceAtoms: (BigInt(plan.levels.profitLimitPriceMicros) * 1000n).toString(),
                feeMicros: '2000',
                parentBrokerOrderId,
                status: OrderStatus.PartiallyFilled,
                realizedPnlMicros: '100000',
                at: '2026-09-04T16:00:00.000000000Z',
              })
            } else if (
              scenario === '6a-conflicting-bracket-child-same-day' ||
              scenario === '6a-conflicting-bracket-child-foreign-date' ||
              scenario === '6b-unrelated-same-symbol-order' ||
              scenario === '6c-coalesce-intent-conflict'
            ) {
              // Seed a foreign cycle + intent (either same day or a different session date)
              const foreignDate = scenario === '6a-conflicting-bracket-child-foreign-date' ? '2026-09-03' : sessionDate
              const foreignCycleId = sha256(`foreign-cycle:${scenario}`)
              const foreignIntentId = sha256(`foreign-intent:${scenario}`)
              const foreignDec = makeSyntheticDecision({
                cycleId: foreignCycleId,
                accountId,
                sessionDate: foreignDate,
                authorityGenerationHash: doc.bindings.authorityGenerationHash,
                qualificationRunId: doc.bindings.qualificationRunId,
                policyHash: doc.bindings.policyHash,
                intentId: foreignIntentId,
                symbol: target.symbol,
                quantityAtoms: oneShare,
              })
              yield* seedCycleAndDecision({
                cycleId: foreignCycleId,
                accountId,
                qualificationRunId: doc.bindings.qualificationRunId,
                sessionDate: foreignDate,
                strategyProtocolHash: doc.bindings.strategyProtocolHash,
                executionOpenAt: `${foreignDate}T14:30:00.000Z`,
                executionCloseAt: `${foreignDate}T21:00:00.000Z`,
                submissionOpenAt: `${foreignDate}T14:40:00.000Z`,
                submissionCutoffAt: `${foreignDate}T20:40:00.000Z`,
                cycleCreatedAt: `${foreignDate}T14:44:00.000Z`,
                decisionDocument: foreignDec.document,
                decisionCreatedAt: `${foreignDate}T14:47:00.000Z`,
                entryAttemptOrdinal: 2,
              })
              yield* seedIntent({
                intentId: foreignIntentId,
                accountId,
                clientOrderId: `cli-f-${foreignIntentId.slice(0, 12)}`,
                cycleId: foreignCycleId,
                symbol: target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: oneShare,
                limitPriceMicros: plan.levels.profitLimitPriceMicros,
                protection: null,
                decisionHash: foreignDec.decisionHash,
                policyHash: doc.bindings.policyHash,
                authorityGenerationHash: doc.bindings.authorityGenerationHash,
                createdAt: `${foreignDate}T15:20:00.000Z`,
              })

              if (scenario === '6c-coalesce-intent-conflict') {
                // Closing fill has cf.intent_id = entry intent while order has co.latest_intent_id = foreign intent!
                const conflictOrderId = `ord-${scenario}-conflict`
                const conflictClientId = `cli-c-${foreignIntentId.slice(0, 12)}`
                yield* seedOrder(seq, {
                  accountId,
                  brokerOrderId: conflictOrderId,
                  clientOrderId: conflictClientId,
                  intentId: foreignIntentId,
                  symbol: target.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: target.quantityAtoms,
                  filledQuantityAtoms: target.quantityAtoms,
                  limitPriceMicros: plan.levels.profitLimitPriceMicros,
                  parentBrokerOrderId,
                  at: '2026-09-04T16:00:00.000000000Z',
                })
                yield* seedFill(seq, {
                  accountId,
                  fillId: `fill-${scenario}-conflict`,
                  brokerOrderId: conflictOrderId,
                  clientOrderId: conflictClientId,
                  intentId,
                  symbol: target.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: target.quantityAtoms,
                  priceAtoms: (BigInt(plan.levels.profitLimitPriceMicros) * 1000n).toString(),
                  feeMicros: '2000',
                  realizedPnlMicros: '4200000',
                  at: '2026-09-04T16:00:00.000000000Z',
                })
              } else {
                // Seed legitimate full TP closing fill first
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${scenario}-tp`,
                  clientOrderId: `cli-tp-${foreignIntentId.slice(0, 12)}`,
                  intentId: null,
                  symbol: target.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: target.quantityAtoms,
                  limitPriceMicros: plan.levels.profitLimitPriceMicros,
                  priceAtoms: (BigInt(plan.levels.profitLimitPriceMicros) * 1000n).toString(),
                  feeMicros: '2000',
                  parentBrokerOrderId,
                  realizedPnlMicros: '4200000',
                  at: '2026-09-04T16:00:00.000000000Z',
                })
                // Seed either conflicting bracket-child (shares parentBrokerOrderId with foreign intentId)
                // OR genuinely unrelated order (parentBrokerOrderId = null, foreign intentId)
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${scenario}-extra-child`,
                  clientOrderId: `cli-x-${foreignIntentId.slice(0, 12)}`,
                  intentId: foreignIntentId,
                  symbol: target.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: oneShare,
                  limitPriceMicros: plan.levels.profitLimitPriceMicros,
                  priceAtoms: (BigInt(plan.levels.profitLimitPriceMicros) * 1000n).toString(),
                  feeMicros: '500',
                  parentBrokerOrderId: scenario === '6b-unrelated-same-symbol-order' ? null : parentBrokerOrderId,
                  realizedPnlMicros: '100000',
                  at: '2026-09-04T16:05:00.000000000Z',
                })
              }
            } else {
              // Standard full bracket TP closing fill
              const exitQty =
                scenario === '3a-parent-order-fill-mismatch' || scenario === '3b-parent-order-nonterminal-partial'
                  ? oneShare
                  : target.quantityAtoms
              yield* seedOrderAndFill(seq, {
                accountId,
                tag: `${scenario}-tp`,
                intentId: null,
                symbol: target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: exitQty,
                limitPriceMicros: plan.levels.profitLimitPriceMicros,
                priceAtoms: (BigInt(plan.levels.profitLimitPriceMicros) * 1000n).toString(),
                feeMicros: '2000',
                parentBrokerOrderId,
                shortPosition: scenario === '7e-wrong-closing-accounting-direction',
                realizedPnlMicros: scenario === '7e-wrong-closing-accounting-direction' ? '0' : '4200000',
                at:
                  scenario === '2d-subms-entry-before-retirement'
                    ? '2026-09-04T15:06:00.123200000Z'
                    : scenario === '2f-subms-entry-at-retirement'
                      ? '2026-09-04T15:06:00.123500000Z'
                      : '2026-09-04T16:00:00.000000000Z',
              })
            }

            if (scenario === '7b-reconciliation-discrepancy') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-exact-first`,
                reconciledAt: '2026-09-04T20:00:00.000Z',
                status: ReconciliationStatus.Exact,
              })
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-discrepancy-latest`,
                reconciledAt: '2026-09-04T21:05:00.000Z',
                status: ReconciliationStatus.Discrepancy,
              })
            } else if (scenario === '7c-closing-fill-unreconciled') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-parent-only-exact`,
                reconciledAt: '2026-09-04T15:10:00.000Z',
                status: ReconciliationStatus.Exact,
              })
            } else if (scenario === '2b-closing-fill-after-retirement') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-pre-retire-exact`,
                reconciledAt: '2026-09-04T15:25:00.000Z',
                status: ReconciliationStatus.Exact,
              })
            } else if (scenario === '2c-active-before-retirement') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-pre-retire-exact`,
                reconciledAt: '2026-09-04T16:55:00.000Z',
                status: ReconciliationStatus.Exact,
              })
            } else if (scenario === '2d-subms-entry-before-retirement') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-pre-retire-exact`,
                reconciledAt: '2026-09-04T15:06:00.123300Z',
                status: ReconciliationStatus.Exact,
              })
            } else if (scenario === '2f-subms-entry-at-retirement') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-at-retire-exact`,
                reconciledAt: '2026-09-04T15:06:00.123456Z',
                status: ReconciliationStatus.Exact,
              })
            } else if (
              scenario === '2e-subms-closure-before-retirement' ||
              scenario === '2h-subms-closure-after-retirement'
            ) {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-pre-retire-exact`,
                reconciledAt: '2026-09-04T19:00:00.123400Z',
                status: ReconciliationStatus.Exact,
              })
            } else if (scenario !== '7a-reconciliation-unproven') {
              yield* seedReconciliation({
                accountId,
                tag: `${scenario}-post-close-exact`,
                reconciledAt: '2026-09-04T21:05:00.000Z',
                status: ReconciliationStatus.Exact,
              })
            }

            yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
            yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
          }),
        )

        const inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate })
        expect(inv.verificationLevel).toBe(CalibrationVerificationLevel.CanonicalVerified)
        const entry = inv.entries.find((item) => item.entryIntentId === intentId)
        expect(entry).toBeDefined()
        if (entry === undefined) return

        switch (scenario) {
          case '1a-partial-native-closing':
            expect(entry).toMatchObject({
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
              closingFillCount: 1,
              rejectedClosingFillCount: 0,
              directFillFeesVerified: false,
              directParentFeeMicros: '1000',
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
            })
            break
          case '1b-valid-application-exit':
          case '2e-subms-closure-before-retirement':
            expect(entry).toMatchObject({
              sqlWitnessPassed: true,
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownApplicationExit,
              closingFillCount: 1,
              rejectedClosingFillCount: 0,
              directFillFeesVerified: true,
              directParentFeeMicros: '1000',
              directClosingFeeMicros: '2500',
              realizedPnlMicros: '1500000',
            })
            if (scenario === '2e-subms-closure-before-retirement') {
              expect(entry.firstClosingFillAt).toBe('2026-09-04T19:00:00.123300000Z')
              expect(inv.stageCounts.v44UnknownApplicationExitEntries).toBe(1)
            }
            break
          case '1c-forged-application-exit':
          case '2h-subms-closure-after-retirement':
            expect(entry).toMatchObject({
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              closingFilledAtoms: '0',
              directFillFeesVerified: false,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '2a-retired-paper-observe-paper':
          case '2f-subms-entry-at-retirement':
          case '2g-subms-intent-before-activation':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.GenerationWindowMismatch)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            expect(inv.stageCounts.calibrationReadyNativeTargetEntries).toBe(0)
            break
          case '2b-closing-fill-after-retirement':
            expect(entry).toMatchObject({
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              closingFilledAtoms: '0',
              directFillFeesVerified: false,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '2c-active-before-retirement':
          case '2d-subms-entry-before-retirement':
          case '4c-parent-submit-recovery-found':
          case '6b-unrelated-same-symbol-order':
            expect(entry).toMatchObject({
              sqlWitnessPassed: true,
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              nativeOutcome: CalibrationNativeOutcome.NativeTarget,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
              closingFillCount: 1,
              rejectedClosingFillCount: 0,
              directFillFeesVerified: true,
              directParentFeeMicros: '1000',
              directClosingFeeMicros: '2000',
              realizedPnlMicros: '4200000',
            })
            if (scenario === '2d-subms-entry-before-retirement') {
              expect(entry.firstParentFillAt).toBe('2026-09-04T15:06:00.123100000Z')
              expect(inv.stageCounts.calibrationReadyNativeTargetEntries).toBe(1)
            }
            break
          case '3a-parent-order-fill-mismatch':
          case '3b-parent-order-nonterminal-partial':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.ParentOrderFillMismatch)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '3c-parent-order-split-fills':
            expect(entry).toMatchObject({
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              parentFillCount: 2,
              parentFilledAtoms: target.quantityAtoms,
              nativeOutcome: CalibrationNativeOutcome.NativeTarget,
              closingFillCount: 1,
              rejectedClosingFillCount: 0,
              directFillFeesVerified: true,
              directParentFeeMicros: '1000',
              directClosingFeeMicros: '2000',
              realizedPnlMicros: '4200000',
            })
            break
          case '4a-parent-submit-rejected':
          case '4b-parent-submit-wrong-broker-order-id':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.ParentMutationUnaccepted)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '5a-decision-clock-after-fill-nanos':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.DecisionClockAfterFill)
            expect(inv.stageCounts.openingBeforeFillEntries).toBe(0)
            expect(inv.stageCounts.openingAfterFillViolationEntries).toBe(1)
            expect(inv.stageCounts.v44NativeTargetEntries).toBe(0)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              openingPrecedesFills: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '6a-conflicting-bracket-child-same-day':
          case '6a-conflicting-bracket-child-foreign-date':
          case '6c-coalesce-intent-conflict':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.ConflictingBracketChildIntent)
            expect(entry.rejectedClosingFillCount).toBeGreaterThanOrEqual(1)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              closingFilledAtoms: '0',
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '7a-reconciliation-unproven':
          case '7b-reconciliation-discrepancy':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.ReconciliationUnproven)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '7c-closing-fill-unreconciled':
          case '7e-wrong-closing-accounting-direction':
            expect(entry).toMatchObject({
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              closingFilledAtoms: '0',
              directFillFeesVerified: false,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
          case '7d-wrong-opening-accounting-direction':
            expect(entry.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.UnaccountedParentFill)
            expect(entry).toMatchObject({
              exactV44Proof: false,
              parentAccountedWithReceipt: false,
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              directFillFeesVerified: false,
              directParentFeeMicros: null,
              directClosingFeeMicros: null,
              realizedPnlMicros: null,
              firstClosingFillAt: null,
            })
            break
        }
      })

    const scenarios: readonly RemediationScenario[] = [
      '1a-partial-native-closing',
      '1b-valid-application-exit',
      '1c-forged-application-exit',
      '2a-retired-paper-observe-paper',
      '2b-closing-fill-after-retirement',
      '2c-active-before-retirement',
      '2d-subms-entry-before-retirement',
      '2e-subms-closure-before-retirement',
      '2f-subms-entry-at-retirement',
      '2g-subms-intent-before-activation',
      '2h-subms-closure-after-retirement',
      '3a-parent-order-fill-mismatch',
      '3b-parent-order-nonterminal-partial',
      '3c-parent-order-split-fills',
      '4a-parent-submit-rejected',
      '4b-parent-submit-wrong-broker-order-id',
      '4c-parent-submit-recovery-found',
      '5a-decision-clock-after-fill-nanos',
      '6a-conflicting-bracket-child-same-day',
      '6a-conflicting-bracket-child-foreign-date',
      '6b-unrelated-same-symbol-order',
      '6c-coalesce-intent-conflict',
      '7a-reconciliation-unproven',
      '7b-reconciliation-discrepancy',
      '7c-closing-fill-unreconciled',
      '7d-wrong-opening-accounting-direction',
      '7e-wrong-closing-accounting-direction',
    ]

    const template = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
      Effect.runPromise(provideTestLayer(postgresMigrations, testLayer(url))),
    )
    try {
      for (const [index, scenario] of scenarios.entries()) {
        const db = await template.clone()
        try {
          await Effect.runPromise(provideTestLayer(runScenario(scenario, 10 + index * 6), testLayer(db.url)))
        } finally {
          await db.dispose()
        }
      }
    } finally {
      await template.dispose()
    }
  }, 180_000)

  test('rejects NULL=NULL OCO entryDecisionHash matches and avoids fills Seq Scan under unfilled continuous crypto IOC orders', async () => {
    const template = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
      Effect.runPromise(provideTestLayer(postgresMigrations, testLayer(url))),
    )
    try {
      const db = await template.clone()
      try {
        await Effect.runPromise(
          provideTestLayer(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const query = yield* readCalibrationInventorySql
              const seq = makeSeq()
              const accountId = 'fixture-plan-and-null-oco'
              const sessionDate = '2026-11-24'
              const gen = sha256('gen-plan-test')
              const qual = sha256('qual-plan-test')
              const policy = sha256('policy-plan-test')

              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                  yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`
                  yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_transition_only`
                  yield* seedGeneration(accountId, gen, 301, '2026-11-24T00:00:00.000Z', {
                    riskPolicyHash: policy,
                    researchPlanHash: qual,
                  })

                  // 1. Negative control: cycle with NULL decision_hash + OCO intent missing entryDecisionHash (NULL)
                  // must NOT match via NULL = NULL.
                  const nullCycleId = sha256('c:null-decision-oco')
                  const nullEntryId = sha256('i:null-decision-entry')
                  const nullOcoId = sha256('i:null-decision-oco')
                  yield* seedCycleAndDecision({
                    cycleId: nullCycleId,
                    accountId,
                    qualificationRunId: qual,
                    sessionDate,
                    strategyProtocolHash: v44ProtocolHash,
                    executionOpenAt: '2026-11-24T14:30:00.000Z',
                    executionCloseAt: '2026-11-24T21:00:00.000Z',
                    submissionOpenAt: '2026-11-24T14:40:00.000Z',
                    submissionCutoffAt: '2026-11-24T20:40:00.000Z',
                    cycleCreatedAt: '2026-11-24T14:44:00.000Z',
                    decisionDocument: null,
                  })
                  yield* seedIntent({
                    intentId: nullEntryId,
                    accountId,
                    clientOrderId: 'cli-null-entry',
                    cycleId: nullCycleId,
                    symbol: 'AAPL',
                    side: OrderSide.Buy,
                    limitPriceMicros: '100000000',
                    protection: null,
                    decisionHash: sha256('d:null-entry'),
                    policyHash: policy,
                    authorityGenerationHash: gen,
                    createdAt: '2026-11-24T14:47:00.000Z',
                    submitStartedAt: '2026-11-24T14:48:00.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: 'ord-null-entry',
                      occurredAt: '2026-11-24T14:48:01.000Z',
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'null-entry',
                    brokerOrderId: 'ord-null-entry',
                    intentId: nullEntryId,
                    symbol: 'AAPL',
                    side: OrderSide.Buy,
                    limitPriceMicros: '100000000',
                    feeMicros: '1000',
                    at: '2026-11-24T15:00:00.000000000Z',
                  })
                  yield* seedIntent({
                    intentId: nullOcoId,
                    accountId,
                    clientOrderId: 'cli-null-oco',
                    cycleId: nullCycleId,
                    symbol: 'AAPL',
                    side: OrderSide.Sell,
                    limitPriceMicros: '112000000',
                    protection: {
                      _tag: 'Oco',
                      stopPriceMicros: '95000000',
                      stopLimitPriceMicros: '94000000',
                      profitLimitPriceMicros: '112000000',
                    },
                    decisionHash: sha256('d:null-oco'),
                    policyHash: policy,
                    authorityGenerationHash: gen,
                    createdAt: '2026-11-24T15:01:00.000Z',
                    submitStartedAt: '2026-11-24T15:01:05.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: 'ord-null-oco',
                      occurredAt: '2026-11-24T15:01:06.000Z',
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'null-oco',
                    brokerOrderId: 'ord-null-oco',
                    intentId: nullOcoId,
                    symbol: 'AAPL',
                    side: OrderSide.Sell,
                    limitPriceMicros: '112000000',
                    feeMicros: '500',
                    realizedPnlMicros: '12000000',
                    at: '2026-11-24T16:00:00.000000000Z',
                  })

                  // 1b. Negative control: entry intent updated at Dec 7 cutoff + Nov 24 opposite-side close intent
                  // -> close intent must NOT leak as a phantom entry root even though entry intent was excluded by updated_at.
                  const phantomCycleId = sha256('c:phantom-close-dec7-entry')
                  const phantomEntryId = sha256('i:phantom-entry-dec7-updated')
                  const phantomCloseId = sha256('i:phantom-close-nov24')
                  yield* seedCycleAndDecision({
                    cycleId: phantomCycleId,
                    accountId,
                    qualificationRunId: qual,
                    sessionDate,
                    strategyProtocolHash: v44ProtocolHash,
                    executionOpenAt: '2026-11-24T14:30:00.000Z',
                    executionCloseAt: '2026-11-24T21:00:00.000Z',
                    submissionOpenAt: '2026-11-24T14:40:00.000Z',
                    submissionCutoffAt: '2026-11-24T20:40:00.000Z',
                    cycleCreatedAt: '2026-11-24T14:44:00.000Z',
                    decisionDocument: null,
                    entryAttemptOrdinal: 2,
                  })
                  yield* seedIntent({
                    intentId: phantomEntryId,
                    accountId,
                    clientOrderId: 'cli-phantom-entry',
                    cycleId: phantomCycleId,
                    symbol: 'MSFT',
                    side: OrderSide.Buy,
                    limitPriceMicros: '100000000',
                    protection: null,
                    decisionHash: sha256('d:phantom-entry'),
                    policyHash: policy,
                    authorityGenerationHash: gen,
                    createdAt: '2026-11-24T14:47:00.000Z',
                    updatedAt: '2026-12-07T00:00:00.000Z',
                  })
                  yield* seedIntent({
                    intentId: phantomCloseId,
                    accountId,
                    clientOrderId: 'cli-phantom-close',
                    cycleId: phantomCycleId,
                    symbol: 'MSFT',
                    side: OrderSide.Sell,
                    limitPriceMicros: '101000000',
                    protection: null,
                    decisionHash: sha256('d:phantom-close'),
                    policyHash: policy,
                    authorityGenerationHash: gen,
                    createdAt: '2026-11-24T19:00:00.000Z',
                    submitStartedAt: '2026-11-24T19:00:05.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: 'ord-phantom-close',
                      occurredAt: '2026-11-24T19:00:06.000Z',
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'phantom-close',
                    brokerOrderId: 'ord-phantom-close',
                    intentId: phantomCloseId,
                    symbol: 'MSFT',
                    side: OrderSide.Sell,
                    limitPriceMicros: '101000000',
                    feeMicros: '500',
                    realizedPnlMicros: '1000000',
                    at: '2026-11-24T19:05:00.000000000Z',
                  })
                  yield* seedReconciliation({
                    accountId,
                    tag: 'plan-test-exact',
                    reconciledAt: '2026-11-24T21:05:00.000Z',
                  })

                  // 2. Seed 100 unfilled continuous crypto IOC orders + 1,500 historical fills in public.fills
                  // to verify planner chooses indexed scans (never nested-loop Seq Scan on fills).
                  for (let i = 0; i < 100; i++) {
                    const cryptoCycleId = sha256(`c:crypto-unfilled-${i}`)
                    const cryptoIntentId = sha256(`i:crypto-unfilled-${i}`)
                    const openMs = Date.parse('2026-11-24T00:00:00.000Z') + i * 60_000
                    const openIso = utcInstantFromEpochMillis(openMs)
                    const cutoffIso = utcInstantFromEpochMillis(openMs + 60_000)
                    const closeIso = utcInstantFromEpochMillis(openMs + 19 * 60_000)
                    const createdIso = utcInstantFromEpochMillis(openMs + 1_000)
                    const orderIso = `${utcInstantFromEpochMillis(openMs + 2_000).slice(0, 23)}000000Z`
                    yield* seedCycleAndDecision({
                      cycleId: cryptoCycleId,
                      accountId,
                      qualificationRunId: qual,
                      sessionDate,
                      strategyProtocolHash: v44ProtocolHash,
                      executionOpenAt: openIso,
                      executionCloseAt: closeIso,
                      submissionOpenAt: openIso,
                      submissionCutoffAt: cutoffIso,
                      cycleCreatedAt: openIso,
                      decisionDocument: null,
                      continuousCrypto: true,
                      entryAttemptOrdinal: 10 + i,
                    })
                    yield* seedIntent({
                      intentId: cryptoIntentId,
                      accountId,
                      clientOrderId: `cli-crypto-unfilled-${i}`,
                      cycleId: cryptoCycleId,
                      symbol: 'BTC/USD',
                      side: OrderSide.Buy,
                      timeInForce: 'IOC',
                      limitPriceMicros: '90000000000',
                      protection: null,
                      decisionHash: sha256(`d:crypto-unfilled-${i}`),
                      policyHash: policy,
                      authorityGenerationHash: gen,
                      createdAt: createdIso,
                    })
                    yield* seedOrder(seq, {
                      accountId,
                      brokerOrderId: `ord-crypto-unfilled-${i}`,
                      clientOrderId: `cli-crypto-unfilled-${i}`,
                      intentId: cryptoIntentId,
                      symbol: 'BTC/USD',
                      side: OrderSide.Buy,
                      timeInForce: 'IOC',
                      quantityAtoms: '1000000000',
                      filledQuantityAtoms: '0',
                      limitPriceMicros: '90000000000',
                      status: OrderStatus.Expired,
                      at: orderIso,
                    })
                  }

                  // Bulk-seed 1,500 historical fills on an earlier date so PG cost model favors indexes over Seq Scan.
                  yield* sql`
                    WITH series AS (SELECT generate_series(1, 1500) AS n),
                    events AS (
                      INSERT INTO public.broker_events (
                        event_id, schema_version, content_hash, event_kind, broker,
                        account_id, source_event_id, source_sequence, occurred_at, observed_at
                      )
                      SELECT
                        encode(sha256(('bulk-fill:' || n)::bytea), 'hex'),
                        'bayn.paper-broker-event.v1',
                        encode(sha256(('bulk-fill-c:' || n)::bytea), 'hex'),
                        'FILL',
                        ${Broker.Alpaca},
                        ${accountId},
                        'bulk-fill:' || n,
                        100000 + n,
                        TIMESTAMPTZ '2026-10-15T15:00:00Z' + (n || ' milliseconds')::interval,
                        TIMESTAMPTZ '2026-10-15T15:00:00Z' + (n || ' milliseconds')::interval
                      FROM series
                      RETURNING event_id, source_sequence
                    )
                    INSERT INTO public.fills (
                      event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
                      intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
                    )
                    SELECT
                      event_id,
                      ${accountId},
                      'bayn.fill.v2',
                      'bulk-fill-' || source_sequence,
                      'ord-bulk-' || source_sequence,
                      'cli-bulk-' || source_sequence,
                      NULL,
                      'SPY',
                      'BUY',
                      1000000000,
                      500000000000,
                      0,
                      '2026-10-15T15:00:00.' || lpad((source_sequence - 100000)::text, 9, '0') || 'Z'
                    FROM events
                  `

                  yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                  yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                  yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                  yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_transition_only`
                }),
              )

              yield* sql`ANALYZE public.autonomous_cycles, public.intents, public.orders, public.fills, public.broker_events`

              // Verify NULL=NULL OCO never falsely classifies as NATIVE_TARGET and phantom close intent never leaks as an entry root.
              const inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate })
              expect(inv.entries).toHaveLength(1)
              expect(inv.entries.some((entry) => entry.entryIntentId === sha256('i:phantom-close-nov24'))).toBe(false)
              expect(inv.entries[0]).toMatchObject({
                entryIntentId: sha256('i:null-decision-entry'),
                exactV44Proof: false,
                nativeOutcome: CalibrationNativeOutcome.Unknown,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                closingFillCount: 0,
                rejectedClosingFillCount: 1,
                realizedPnlMicros: null,
              })
              expect(inv.marketSessionEvidence.continuousCryptoFilledEntries).toBe(0)

              // Default planner (enable_seqscan = on): ZERO Seq Scan on public.fills!
              const explainRows = yield* sql.unsafe<Readonly<{ 'QUERY PLAN': unknown }>>(
                `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
                [accountId, sessionDate],
              )
              const nodes: Array<Record<string, unknown>> = []
              const planPayload = explainRows[0]?.['QUERY PLAN']
              if (Array.isArray(planPayload)) {
                for (const item of planPayload) {
                  if (typeof item === 'object' && item !== null && 'Plan' in item) {
                    collectPlanNodes((item as Record<string, unknown>)['Plan'], nodes)
                  }
                }
              }
              const fillsSeqScans = nodes.filter(
                (node) => node['Relation Name'] === 'fills' && node['Node Type'] === 'Seq Scan',
              )
              expect(fillsSeqScans).toEqual([])

              // 2b. Seed 1,500 later unattributed (intent_id IS NULL) BTC/USD fills + orders before Dec 7
              // (plus a Dec 7 observed_at leak on ord-crypto-unfilled-1) to prove O(K + N) bounded buffers
              // with zero fills Seq Scan and strict pre-Dec-7 cutoff on matched unattributed fills.
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    WITH series AS (
                      SELECT
                        n,
                        TIMESTAMPTZ '2026-11-26T00:00:00Z' + (n || ' milliseconds')::interval AS ts,
                        to_char(
                          (TIMESTAMPTZ '2026-11-26T00:00:00Z' + (n || ' milliseconds')::interval) AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"000000Z"'
                        ) AS ts_str
                      FROM generate_series(1, 1500) AS n
                    ),
                    fill_events AS (
                      INSERT INTO public.broker_events (
                        event_id, schema_version, content_hash, event_kind, broker,
                        account_id, source_event_id, source_sequence, occurred_at, observed_at
                      )
                      SELECT
                        encode(sha256(('later-btc-fill:' || n)::bytea), 'hex'),
                        'bayn.paper-broker-event.v1',
                        encode(sha256(('later-btc-fill-c:' || n)::bytea), 'hex'),
                        'FILL',
                        ${Broker.Alpaca},
                        ${accountId},
                        'later-btc-fill:' || n,
                        200000 + n,
                        ts,
                        ts
                      FROM series
                      RETURNING event_id, source_sequence
                    )
                    INSERT INTO public.fills (
                      event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
                      intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
                    )
                    SELECT
                      event_id,
                      ${accountId},
                      'bayn.fill.v2',
                      'later-btc-fill-' || source_sequence,
                      'ord-later-btc-' || source_sequence,
                      'cli-later-btc-' || source_sequence,
                      NULL,
                      'BTC/USD',
                      'BUY',
                      1000000000,
                      91000000000000,
                      0,
                      to_char(
                        (TIMESTAMPTZ '2026-11-26T00:00:00Z' + ((source_sequence - 200000) || ' milliseconds')::interval) AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.MS"000000Z"'
                      )
                    FROM fill_events
                  `
                  yield* sql`
                    WITH series AS (
                      SELECT
                        n,
                        TIMESTAMPTZ '2026-11-26T00:00:00Z' + (n || ' milliseconds')::interval AS ts,
                        to_char(
                          (TIMESTAMPTZ '2026-11-26T00:00:00Z' + (n || ' milliseconds')::interval) AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"000000Z"'
                        ) AS ts_str
                      FROM generate_series(1, 1500) AS n
                    ),
                    order_events AS (
                      INSERT INTO public.broker_events (
                        event_id, schema_version, content_hash, event_kind, broker,
                        account_id, source_event_id, source_sequence, occurred_at, observed_at
                      )
                      SELECT
                        encode(sha256(('later-btc-ord:' || n)::bytea), 'hex'),
                        'bayn.paper-broker-event.v1',
                        encode(sha256(('later-btc-ord-c:' || n)::bytea), 'hex'),
                        'ORDER',
                        ${Broker.Alpaca},
                        ${accountId},
                        'order:ord-later-btc-' || (200000 + n) || ':' || ts_str,
                        300000 + n,
                        ts,
                        ts
                      FROM series
                      RETURNING event_id, source_sequence
                    )
                    INSERT INTO public.orders (
                      event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
                      symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
                      limit_price_micros, stop_price_micros, parent_broker_order_id, status, broker_updated_at
                    )
                    SELECT
                      event_id,
                      ${accountId},
                      'bayn.order.v3',
                      'ord-later-btc-' || (source_sequence - 100000),
                      'cli-later-btc-' || (source_sequence - 100000),
                      NULL,
                      'BTC/USD',
                      'BUY',
                      'LIMIT',
                      'IOC',
                      1000000000,
                      1000000000,
                      91000000000,
                      NULL,
                      NULL,
                      'FILLED',
                      to_char(
                        (TIMESTAMPTZ '2026-11-26T00:00:00Z' + ((source_sequence - 300000) || ' milliseconds')::interval) AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.MS"000000Z"'
                      )
                    FROM order_events
                  `
                  const leakedFillEventId = yield* seedEvent(
                    seq,
                    'FILL',
                    accountId,
                    'fill-dec7-leak-crypto',
                    '2026-11-24T00:01:03.000000000Z',
                    '2026-12-07T00:00:00.000Z',
                  )
                  yield* sql`
                    INSERT INTO public.fills (
                      event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
                      intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
                    ) VALUES (
                      ${leakedFillEventId}, ${accountId}, 'bayn.fill.v2', 'fill-dec7-leak-crypto',
                      'ord-crypto-unfilled-1', 'cli-crypto-unfilled-1', NULL, 'BTC/USD', 'BUY',
                      1000000000, 90000000000000, 0, '2026-11-24T00:01:03.000000000Z'
                    )
                  `
                  yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                }),
              )
              yield* sql`ANALYZE public.orders, public.fills, public.broker_events`

              const withLaterUnattributedBtc = yield* readJevCalibrationInventory(sql, { accountId, sessionDate })
              expect(withLaterUnattributedBtc.marketSessionEvidence.continuousCryptoFilledEntries).toBe(0)

              const laterExplainRows = yield* sql.unsafe<Readonly<{ 'QUERY PLAN': unknown }>>(
                `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
                [accountId, sessionDate],
              )
              const laterNodes: Array<Record<string, unknown>> = []
              let laterTotalSharedHits = 0
              const laterPlanPayload = laterExplainRows[0]?.['QUERY PLAN']
              if (Array.isArray(laterPlanPayload)) {
                for (const item of laterPlanPayload) {
                  if (typeof item === 'object' && item !== null && 'Plan' in item) {
                    const rootPlan = (item as Record<string, unknown>)['Plan']
                    if (typeof rootPlan === 'object' && rootPlan !== null) {
                      laterTotalSharedHits = Number((rootPlan as Record<string, unknown>)['Shared Hit Blocks'] ?? 0)
                    }
                    collectPlanNodes(rootPlan, laterNodes)
                  }
                }
              }
              const laterFillsSeqScans = laterNodes.filter(
                (node) => node['Relation Name'] === 'fills' && node['Node Type'] === 'Seq Scan',
              )
              expect(laterFillsSeqScans).toEqual([])
              // O(K + N) Hash Join stays around ~1,500 shared hits; O(K x N) order probes exceed 500,000+ hits.
              expect(laterTotalSharedHits).toBeGreaterThan(0)
              expect(laterTotalSharedHits).toBeLessThan(10_000)

              // 3. Stale mutable orders.filled_quantity_atoms = 0 must NOT drop fill truth in market_session_evidence:
              // attach an unattributed (intent_id IS NULL) fill to ord-crypto-unfilled-0 whose order row has filled_quantity_atoms = 0.
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* seedFill(seq, {
                    accountId,
                    fillId: 'fill-stale-order-crypto',
                    brokerOrderId: 'ord-crypto-unfilled-0',
                    clientOrderId: 'cli-crypto-unfilled-0',
                    intentId: null,
                    symbol: 'BTC/USD',
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    priceAtoms: '90000000000000',
                    feeMicros: '0',
                    at: '2026-11-24T00:00:03.000000000Z',
                  })
                  yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                }),
              )
              const withStaleOrderFill = yield* readJevCalibrationInventory(sql, { accountId, sessionDate })
              expect(withStaleOrderFill.marketSessionEvidence.continuousCryptoFilledEntries).toBe(1)
              expect(withStaleOrderFill.status).toBe(CalibrationInventoryStatus.UnmeasuredUnsupportedMarketSession)
              expect(withStaleOrderFill.entries).toEqual([])
            }),
            testLayer(db.url),
          ),
        )
      } finally {
        await db.dispose()
      }
    } finally {
      await template.dispose()
    }
  }, 60_000)

  test('bounds authority-generation, reconciliation, and closure work to relevant session cycles while preserving tie order and malformed-lineage fail-closed semantics', async () => {
    const template = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
      Effect.runPromise(provideTestLayer(postgresMigrations, testLayer(url))),
    )
    try {
      const db = await template.clone()
      try {
        await Effect.runPromise(
          provideTestLayer(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const query = yield* readCalibrationInventorySql
              const seq = makeSeq()
              const accountId = 'fixture-bounded-generations-closures'
              const sessionDate = '2026-11-24'
              const emptyDate = '2026-11-23'
              const histGenCount = 405
              const recsPerGen = 100
              const dig = sha256('dig:bounded-gen-test')
              const toastPadding = makeToastedPadding()

              // Build a real compiled v44 decision (2026-09-04) + compiled application closure with 160KB TOAST padding.
              const compiledDoc = yield* makePersistenceDocumentFixture(
                accountId,
                9001,
                false,
                retainedJevProtocolV44Document,
              )
              const compiledTarget = compiledDoc.targetPlan.intentTargets[0]
              const compiledRisk = compiledDoc.deltaRisk[0]
              const compiledIntentId = compiledDoc.orderedIntentIds[0]
              const compiledSession = compiledDoc.executionSession
              if (
                compiledTarget === undefined ||
                compiledRisk === undefined ||
                compiledIntentId === undefined ||
                compiledSession === undefined ||
                compiledDoc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
              ) {
                return yield* Effect.die('Compiled fixture did not produce a v7 entry decision')
              }
              const compiledPlan = compiledDoc.strategyDecision.exitPolicy.plans[compiledTarget.symbol]
              if (compiledPlan === undefined) return yield* Effect.die('Missing compiled exit plan')
              const compiledDate = compiledDoc.strategyDecision.sessionDate
              const compiledReproduced = yield* Effect.fromResult(
                makeExecutionIntentFromDecodedPlan(
                  {
                    schemaVersion: intentPlanSchemaVersion,
                    ...compiledTarget,
                    notionalLimitMicros: compiledRisk.notionalLimitMicros,
                    limitPriceMicros: compiledRisk.limitPriceMicros,
                    ...(compiledRisk.protection === undefined ? {} : { protection: compiledRisk.protection }),
                  },
                  compiledDoc.bindings.authorityGenerationHash,
                ),
              )
              const compiledClosureFixture = yield* makeCompiledApplicationClosure(
                compiledDoc,
                '2026-09-04T19:00:00.000Z',
                '2026-09-04T19:30:00.000Z',
              )

              const gTieExact = sha256('paper:tie-exact')
              const gTieDisc = sha256('paper:tie-disc')
              const gDec7Cutoff = sha256('paper:dec7-cutoff')
              const gBranching = sha256('paper:branching')
              const gBackward = sha256('paper:backward-clock')
              const gForeignAcct = sha256('paper:foreign-acct')
              const gPostCutoff = sha256('paper:post-cutoff')
              const gObserve = sha256('obs:malformed-direct')

              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                  yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`
                  yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_transition_only`

                  // 1. Seed 405 historical PAPER generations + 405 OBSERVE retirements + 40,500+ reconciliations.
                  yield* sql`
                    WITH gen_seq AS (
                      SELECT
                        g AS n,
                        TIMESTAMPTZ '2026-07-01T00:00:00Z' + ((g - 1) * interval '7 hours') AS act_at,
                        encode(sha256(('h-obs:' || g)::bytea), 'hex') AS obs_hash,
                        encode(sha256(('h-paper:' || g)::bytea), 'hex') AS paper_hash,
                        encode(sha256(('h-act-rec:' || g)::bytea), 'hex') AS rec_id,
                        encode(sha256(('h-dig:' || g)::bytea), 'hex') AS gdig
                      FROM generate_series(1, ${histGenCount}::int) AS g
                    ),
                    ins_act_rec AS (
                      INSERT INTO public.reconciliations (
                        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                        content_hash, status, discrepancies, reconciled_at
                      )
                      SELECT rec_id, 'bayn.paper-reconciliation.v1', ${accountId}, gdig, gdig, gdig, 'EXACT', '[]'::jsonb, act_at
                      FROM gen_seq
                    ),
                    ins_obs AS (
                      INSERT INTO public.authority_generations (
                        generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at
                      )
                      SELECT
                        obs_hash, 'bayn.authority-generation-history.v1',
                        CASE WHEN n > 1 THEN encode(sha256(('h-paper:' || (n - 1))::bytea), 'hex') ELSE NULL END,
                        'OBSERVE', (n * 2 - 1),
                        CASE WHEN n > 1 THEN act_at - interval '10 minutes' ELSE act_at END
                      FROM gen_seq
                    )
                    INSERT INTO public.authority_generations (
                      generation_hash, schema_version, activation_schema_version, previous_generation_hash,
                      maximum, authority_version, activation_source_revision, activation_image_repository,
                      activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
                      strategy_parameter_schema_version, strategy_protocol_hash, account_id,
                      broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
                      risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
                      research_plan_hash, activated_at
                    )
                    SELECT
                      paper_hash, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
                      obs_hash, 'PAPER', (n * 2), substring(gdig from 1 for 40),
                      'registry.example/bayn', 'sha256:' || gdig, 'jev', ${jevBehaviorHash},
                      ${v44ParameterHash}, ${retainedJevProtocolV44Document.schemaVersion}, ${v44ProtocolHash},
                      ${accountId}, 'bayn.broker-identity.v2', gdig, 'alpaca', 'sandbox',
                      gdig, gdig, rec_id, gdig, gdig, act_at
                    FROM gen_seq
                  `
                  yield* sql`
                    WITH rec_seq AS (
                      SELECT
                        g, r,
                        TIMESTAMPTZ '2026-07-01T00:00:00Z'
                          + ((g - 1) * interval '7 hours')
                          + (((r::numeric / ${recsPerGen}::numeric) * 400.0) * interval '1 minute') AS rec_at,
                        encode(sha256(('h-rec:' || g || ':' || r)::bytea), 'hex') AS rec_id,
                        encode(sha256(('h-rec-d:' || g || ':' || r)::bytea), 'hex') AS gdig
                      FROM generate_series(1, ${histGenCount}::int) AS g
                      CROSS JOIN generate_series(1, ${recsPerGen}::int) AS r
                    )
                    INSERT INTO public.reconciliations (
                      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                      content_hash, status, discrepancies, reconciled_at
                    )
                    SELECT rec_id, 'bayn.paper-reconciliation.v1', ${accountId}, gdig, gdig, gdig, 'EXACT', '[]'::jsonb, rec_at
                    FROM rec_seq
                  `

                  // 2. Seed Nov 24 tie-order, boundary, and malformed-lineage generations.
                  yield* seedGeneration(accountId, gTieExact, 10001, '2026-11-24T14:00:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* seedObserveRetirement({
                    previousGenerationHash: gTieExact,
                    observeGenerationHash: sha256('ret:tie-exact'),
                    authorityVersion: 10003,
                    retiredAt: '2026-11-24T23:00:00.123456Z',
                    accountId: null,
                  })
                  // Exact-microsecond tie at retired_at: 'ffff...' EXACT wins over '0000...' DISCREPANCY;
                  // DISCREPANCY at retired_at + 1us (.123457Z) must be excluded.
                  yield* sql`
                    INSERT INTO public.reconciliations (
                      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                      content_hash, status, discrepancies, reconciled_at
                    ) VALUES
                      (${'0'.repeat(64)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${sha256('d1')}, ${dig}, 'DISCREPANCY', '[{"k":"v"}]'::jsonb, '2026-11-24T23:00:00.123456Z'),
                      (${'f'.repeat(64)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${dig}, ${dig}, 'EXACT', '[]'::jsonb, '2026-11-24T23:00:00.123456Z'),
                      (${'e'.repeat(64)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${sha256('d2')}, ${dig}, 'DISCREPANCY', '[{"k":"v"}]'::jsonb, '2026-11-24T23:00:00.123457Z')
                  `

                  yield* seedGeneration(accountId, gTieDisc, 10011, '2026-11-24T14:01:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* seedObserveRetirement({
                    previousGenerationHash: gTieDisc,
                    observeGenerationHash: sha256('ret:tie-disc'),
                    authorityVersion: 10013,
                    retiredAt: '2026-11-24T23:00:00.223456Z',
                    accountId: null,
                  })
                  // Exact-microsecond tie at retired_at: 'ffff...2' DISCREPANCY wins over '0000...2' EXACT.
                  yield* sql`
                    INSERT INTO public.reconciliations (
                      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                      content_hash, status, discrepancies, reconciled_at
                    ) VALUES
                      (${`${'0'.repeat(63)}2`}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${dig}, ${dig}, 'EXACT', '[]'::jsonb, '2026-11-24T23:00:00.223456Z'),
                      (${`${'f'.repeat(63)}2`}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${sha256('d3')}, ${dig}, 'DISCREPANCY', '[{"k":"v"}]'::jsonb, '2026-11-24T23:00:00.223456Z')
                  `

                  yield* seedGeneration(accountId, gDec7Cutoff, 10021, '2026-11-24T14:02:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* seedObserveRetirement({
                    previousGenerationHash: gDec7Cutoff,
                    observeGenerationHash: sha256('ret:dec7-cutoff'),
                    authorityVersion: 10023,
                    retiredAt: '2026-12-07T00:00:00Z',
                    accountId: null,
                  })
                  yield* sql`
                    INSERT INTO public.reconciliations (
                      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                      content_hash, status, discrepancies, reconciled_at
                    ) VALUES
                      (${'a'.repeat(64)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${dig}, ${dig}, 'EXACT', '[]'::jsonb, '2026-12-06T23:59:59.999999Z'),
                      (${'b'.repeat(64)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${dig}, ${sha256('d4')}, ${dig}, 'DISCREPANCY', '[{"k":"v"}]'::jsonb, '2026-12-07T00:00:00Z')
                  `

                  yield* seedGeneration(accountId, gBranching, 10031, '2026-11-24T14:03:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* seedObserveRetirement({
                    previousGenerationHash: gBranching,
                    observeGenerationHash: sha256('ret:branch-early'),
                    authorityVersion: 10033,
                    retiredAt: '2026-11-24T15:00:00Z',
                    accountId: null,
                  })
                  yield* seedObserveRetirement({
                    previousGenerationHash: gBranching,
                    observeGenerationHash: sha256('ret:branch-late'),
                    authorityVersion: 10034,
                    retiredAt: '2026-11-24T20:00:00Z',
                    accountId: null,
                  })

                  yield* seedGeneration(accountId, gBackward, 10041, '2026-11-24T14:04:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* seedObserveRetirement({
                    previousGenerationHash: gBackward,
                    observeGenerationHash: sha256('ret:backward-clock'),
                    authorityVersion: 10043,
                    retiredAt: '2026-11-24T13:59:00Z',
                    accountId: null,
                  })

                  yield* seedGeneration('other-foreign-account', gForeignAcct, 10051, '2026-11-24T14:05:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* seedGeneration(accountId, gPostCutoff, 10061, '2026-12-07T00:00:00Z', {
                    riskPolicyHash: dig,
                    researchPlanHash: dig,
                  })
                  yield* sql`
                    INSERT INTO public.authority_generations (
                      generation_hash, schema_version, maximum, authority_version, account_id, activated_at
                    ) VALUES (
                      ${gObserve}, 'bayn.authority-generation-history.v1', 'OBSERVE', 10071, NULL, '2026-11-24T14:06:00Z'
                    )
                  `

                  const bracket = {
                    _tag: 'Bracket',
                    stopPriceMicros: '95000000',
                    stopLimitPriceMicros: '94000000',
                    profitLimitPriceMicros: '112000000',
                  }
                  const nov24Entries = [
                    { sym: 'AAPL', gen: gTieExact, ts: '2026-11-24T14:50:00.000Z' },
                    { sym: 'MSFT', gen: gTieDisc, ts: '2026-11-24T14:52:00.000Z' },
                    { sym: 'NVDA', gen: gDec7Cutoff, ts: '2026-11-24T14:54:00.000Z' },
                    { sym: 'META', gen: gBranching, ts: '2026-11-24T15:05:00.000Z' },
                    { sym: 'GOOG', gen: gBackward, ts: '2026-11-24T14:56:00.000Z' },
                    { sym: 'AMZN', gen: gForeignAcct, ts: '2026-11-24T14:57:00.000Z' },
                    { sym: 'NFLX', gen: gPostCutoff, ts: '2026-11-24T14:58:00.000Z' },
                    { sym: 'AVGO', gen: gObserve, ts: '2026-11-24T14:59:00.000Z' },
                  ] as const

                  for (const [idx, spec] of nov24Entries.entries()) {
                    const cid = sha256(`bg-cyc:${spec.sym}`)
                    const iid = sha256(`bg-int:${spec.sym}`)
                    const oid = `ord-bg-${spec.sym}`
                    const clid = `cli-bg-${spec.sym}`
                    const tsNs = `${spec.ts.slice(0, 23)}000000Z`
                    yield* seedCycleAndDecision({
                      cycleId: cid,
                      accountId,
                      qualificationRunId: dig,
                      sessionDate,
                      strategyProtocolHash: v44ProtocolHash,
                      executionOpenAt: '2026-11-24T14:30:00.000Z',
                      executionCloseAt: '2026-11-24T21:00:00.000Z',
                      submissionOpenAt: '2026-11-24T14:40:00.000Z',
                      submissionCutoffAt: '2026-11-24T20:40:00.000Z',
                      cycleCreatedAt: '2026-11-24T14:44:00.000Z',
                      decisionDocument: null,
                      entryAttemptOrdinal: idx + 1,
                    })
                    yield* seedIntent({
                      intentId: iid,
                      accountId,
                      clientOrderId: clid,
                      cycleId: cid,
                      symbol: spec.sym,
                      side: OrderSide.Buy,
                      limitPriceMicros: '100000000',
                      protection: bracket,
                      decisionHash: sha256(`bg-dec:${spec.sym}`),
                      policyHash: dig,
                      authorityGenerationHash: spec.gen,
                      createdAt: spec.ts,
                      submitStartedAt: spec.ts,
                      submitOutcome: { kind: 'accepted', brokerOrderId: oid, occurredAt: spec.ts },
                    })
                    yield* seedOrderAndFill(seq, {
                      accountId,
                      tag: `bg-${spec.sym}`,
                      brokerOrderId: oid,
                      clientOrderId: clid,
                      intentId: iid,
                      symbol: spec.sym,
                      side: OrderSide.Buy,
                      limitPriceMicros: '100000000',
                      feeMicros: '1000',
                      at: tsNs,
                    })
                  }

                  // Seed 20 unrelated Bracket cycles on Nov 24 with 160KB TOASTed closure rows (never touched!).
                  for (let n = 1; n <= 20; n++) {
                    const cid = sha256(`bg-unused-cl-cyc:${n}`)
                    const clCreated = '2026-11-24T19:00:00.000Z'
                    const clExpires = '2026-11-24T19:30:00.000Z'
                    yield* seedCycleAndDecision({
                      cycleId: cid,
                      accountId,
                      qualificationRunId: dig,
                      sessionDate,
                      strategyProtocolHash: v44ProtocolHash,
                      executionOpenAt: '2026-11-24T14:30:00.000Z',
                      executionCloseAt: '2026-11-24T21:00:00.000Z',
                      submissionOpenAt: '2026-11-24T14:40:00.000Z',
                      submissionCutoffAt: '2026-11-24T20:40:00.000Z',
                      cycleCreatedAt: '2026-11-24T14:44:00.000Z',
                      decisionDocument: null,
                      entryAttemptOrdinal: 100 + n,
                    })
                    yield* sql`
                      INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                      VALUES (
                        ${cid},
                        ${sql.json({
                          schemaVersion: 'bayn.paper-cycle-closure.v1',
                          cycleId: cid,
                          entryDecisionHash: sha256(`unused-ed:${n}`),
                          createdAt: clCreated,
                          expiresAt: clExpires,
                          contentHash: sha256(`unused-ch:${n}`),
                          padding: toastPadding,
                          document: {
                            schemaVersion: 'bayn.paper-cycle-decision.v2',
                            mode: 'PAPER',
                            createdAt: clCreated,
                            expiresAt: clExpires,
                            submissionCutoffAt: clExpires,
                            contentHash: sha256(`unused-inner:${n}`),
                            bindings: {
                              accountId,
                              cycleId: cid,
                              authorityGenerationHash: gTieExact,
                              qualificationRunId: dig,
                              policyHash: dig,
                            },
                            orderedIntentIds: [sha256(`unused-ci:${n}`)],
                          },
                        })},
                        ${clCreated},
                        ${clExpires}
                      )
                    `
                  }

                  // Seed 10 empty cycles on emptyDate (0 fills) to prove zero touches to authority/reconciliations/closures.
                  for (let n = 1; n <= 10; n++) {
                    yield* seedCycleAndDecision({
                      cycleId: sha256(`bg-empty-cyc:${n}`),
                      accountId,
                      qualificationRunId: dig,
                      sessionDate: emptyDate,
                      strategyProtocolHash: v44ProtocolHash,
                      executionOpenAt: `${emptyDate}T14:30:00.000Z`,
                      executionCloseAt: `${emptyDate}T21:00:00.000Z`,
                      submissionOpenAt: `${emptyDate}T14:40:00.000Z`,
                      submissionCutoffAt: `${emptyDate}T20:40:00.000Z`,
                      cycleCreatedAt: `${emptyDate}T14:44:00.000Z`,
                      decisionDocument: null,
                      entryAttemptOrdinal: n,
                    })
                  }

                  // 3. Seed compiled v44 entry on compiledDate (2026-09-04) with 4 split application-exit fills
                  // + 160KB TOASTed closure + 10 unrelated 160KB closures on other cycles of the same date.
                  yield* seedGeneration(
                    accountId,
                    compiledDoc.bindings.authorityGenerationHash,
                    9001,
                    compiledSession.executionSession.openAt,
                    {
                      riskPolicyHash: compiledDoc.bindings.policyHash,
                      researchPlanHash: compiledDoc.bindings.qualificationRunId,
                    },
                  )
                  yield* seedObserveRetirement({
                    previousGenerationHash: compiledDoc.bindings.authorityGenerationHash,
                    observeGenerationHash: sha256('ret:compiled-app-exit'),
                    authorityVersion: 9003,
                    retiredAt: '2026-09-04T22:00:00.000Z',
                    accountId: null,
                  })
                  yield* seedReconciliation({
                    accountId,
                    tag: 'compiled-app-exit-exact',
                    reconciledAt: '2026-09-04T21:30:00.000Z',
                  })
                  yield* seedCycleAndDecision({
                    cycleId: compiledDoc.bindings.cycleId,
                    accountId,
                    qualificationRunId: compiledDoc.bindings.qualificationRunId,
                    sessionDate: compiledDate,
                    strategyProtocolHash: compiledDoc.bindings.strategyProtocolHash,
                    executionOpenAt: compiledSession.executionSession.openAt,
                    executionCloseAt: compiledSession.executionSession.closeAt,
                    submissionOpenAt: compiledSession.submissionOpenAt,
                    submissionCutoffAt: compiledSession.submissionCutoffAt,
                    cycleCreatedAt: compiledDoc.createdAt,
                    decisionDocument: compiledDoc as unknown as Record<string, unknown>,
                    decisionCreatedAt: compiledDoc.createdAt,
                  })
                  const compiledParentOrderId = 'ord-bg-compiled-parent'
                  yield* seedIntent({
                    intentId: compiledIntentId,
                    accountId,
                    clientOrderId: compiledReproduced.clientOrderId,
                    cycleId: compiledDoc.bindings.cycleId,
                    symbol: compiledTarget.symbol,
                    side: OrderSide.Buy,
                    quantityAtoms: compiledTarget.quantityAtoms,
                    limitPriceMicros: compiledRisk.limitPriceMicros,
                    notionalLimitMicros: compiledRisk.notionalLimitMicros,
                    protection: {
                      _tag: 'Bracket',
                      stopPriceMicros: compiledPlan.levels.stopPriceMicros,
                      stopLimitPriceMicros: compiledPlan.levels.stopLimitPriceMicros,
                      profitLimitPriceMicros: compiledPlan.levels.profitLimitPriceMicros,
                    },
                    decisionHash: compiledDoc.bindings.strategyDecisionHash,
                    policyHash: compiledDoc.bindings.policyHash,
                    authorityGenerationHash: compiledDoc.bindings.authorityGenerationHash,
                    createdAt: compiledDoc.createdAt,
                    submitStartedAt: '2026-09-04T15:05:00.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: compiledParentOrderId,
                      occurredAt: '2026-09-04T15:05:01.000Z',
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: 'bg-compiled-parent',
                    brokerOrderId: compiledParentOrderId,
                    clientOrderId: compiledReproduced.clientOrderId,
                    intentId: compiledIntentId,
                    symbol: compiledTarget.symbol,
                    side: OrderSide.Buy,
                    quantityAtoms: compiledTarget.quantityAtoms,
                    limitPriceMicros: compiledRisk.limitPriceMicros,
                    feeMicros: '1000',
                    at: '2026-09-04T15:06:00.000000000Z',
                  })
                  const compiledCloseOrderId = 'ord-bg-compiled-close'
                  yield* seedIntent({
                    intentId: compiledClosureFixture.closeIntentId,
                    accountId,
                    clientOrderId: compiledClosureFixture.closeIntent.clientOrderId,
                    cycleId: compiledDoc.bindings.cycleId,
                    symbol: compiledTarget.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: compiledClosureFixture.closeTarget.quantityAtoms,
                    limitPriceMicros: compiledClosureFixture.closeRisk.limitPriceMicros,
                    notionalLimitMicros: compiledClosureFixture.closeRisk.notionalLimitMicros,
                    protection: null,
                    decisionHash: compiledClosureFixture.closure.document.bindings.strategyDecisionHash,
                    policyHash: compiledDoc.bindings.policyHash,
                    authorityGenerationHash: compiledDoc.bindings.authorityGenerationHash,
                    createdAt: compiledClosureFixture.closure.createdAt,
                    submitStartedAt: '2026-09-04T19:00:05.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: compiledCloseOrderId,
                      occurredAt: '2026-09-04T19:00:06.000Z',
                    },
                  })
                  yield* sql`
                    INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                    VALUES (
                      ${compiledDoc.bindings.cycleId},
                      ${sql.json(compiledClosureFixture.closure)},
                      ${compiledClosureFixture.closure.createdAt},
                      ${compiledClosureFixture.closure.expiresAt}
                    )
                  `
                  // Split the closing quantity into 4 fills so correlated closure subqueries would re-probe 4x.
                  const totalCloseAtoms = BigInt(compiledTarget.quantityAtoms)
                  const chunkAtoms = totalCloseAtoms / 4n
                  const lastChunkAtoms = totalCloseAtoms - chunkAtoms * 3n
                  const splitAtoms = [chunkAtoms, chunkAtoms, chunkAtoms, lastChunkAtoms]
                  let cumFilled = 0n
                  for (const [idx, partAtoms] of splitAtoms.entries()) {
                    cumFilled += partAtoms
                    const fillIso = `2026-09-04T19:05:0${idx + 1}.000000000Z`
                    yield* seedOrder(seq, {
                      accountId,
                      brokerOrderId: compiledCloseOrderId,
                      clientOrderId: compiledClosureFixture.closeIntent.clientOrderId,
                      intentId: compiledClosureFixture.closeIntentId,
                      symbol: compiledTarget.symbol,
                      side: OrderSide.Sell,
                      quantityAtoms: compiledTarget.quantityAtoms,
                      filledQuantityAtoms: cumFilled.toString(),
                      limitPriceMicros: compiledClosureFixture.closeRisk.limitPriceMicros,
                      status: idx === splitAtoms.length - 1 ? OrderStatus.Filled : OrderStatus.PartiallyFilled,
                      at: fillIso,
                    })
                    yield* seedFill(seq, {
                      accountId,
                      fillId: `fill-bg-compiled-close-${idx + 1}`,
                      brokerOrderId: compiledCloseOrderId,
                      clientOrderId: compiledClosureFixture.closeIntent.clientOrderId,
                      intentId: compiledClosureFixture.closeIntentId,
                      symbol: compiledTarget.symbol,
                      side: OrderSide.Sell,
                      quantityAtoms: partAtoms.toString(),
                      priceAtoms: (BigInt(compiledClosureFixture.closeRisk.limitPriceMicros) * 1000n).toString(),
                      feeMicros: '500',
                      realizedPnlMicros: '250000',
                      at: fillIso,
                    })
                  }

                  // Add 10 unrelated cycles on compiledDate with 160KB TOASTed closure rows.
                  for (let n = 1; n <= 10; n++) {
                    const cid = sha256(`bg-compiled-unused:${n}`)
                    const clCreated = '2026-09-04T19:00:00.000Z'
                    const clExpires = '2026-09-04T19:30:00.000Z'
                    yield* seedCycleAndDecision({
                      cycleId: cid,
                      accountId,
                      qualificationRunId: compiledDoc.bindings.qualificationRunId,
                      sessionDate: compiledDate,
                      strategyProtocolHash: compiledDoc.bindings.strategyProtocolHash,
                      executionOpenAt: compiledSession.executionSession.openAt,
                      executionCloseAt: compiledSession.executionSession.closeAt,
                      submissionOpenAt: compiledSession.submissionOpenAt,
                      submissionCutoffAt: compiledSession.submissionCutoffAt,
                      cycleCreatedAt: compiledDoc.createdAt,
                      decisionDocument: null,
                      entryAttemptOrdinal: 20 + n,
                    })
                    yield* sql`
                      INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                      VALUES (
                        ${cid},
                        ${sql.json({
                          schemaVersion: 'bayn.paper-cycle-closure.v1',
                          cycleId: cid,
                          entryDecisionHash: sha256(`comp-unused-ed:${n}`),
                          createdAt: clCreated,
                          expiresAt: clExpires,
                          contentHash: sha256(`comp-unused-ch:${n}`),
                          padding: toastPadding,
                          document: {
                            schemaVersion: 'bayn.paper-cycle-decision.v2',
                            mode: 'PAPER',
                            createdAt: clCreated,
                            expiresAt: clExpires,
                            submissionCutoffAt: clExpires,
                            contentHash: sha256(`comp-unused-inner:${n}`),
                            bindings: {
                              accountId,
                              cycleId: cid,
                              authorityGenerationHash: compiledDoc.bindings.authorityGenerationHash,
                              qualificationRunId: compiledDoc.bindings.qualificationRunId,
                              policyHash: compiledDoc.bindings.policyHash,
                            },
                            orderedIntentIds: [sha256(`comp-unused-ci:${n}`)],
                          },
                        })},
                        ${clCreated},
                        ${clExpires}
                      )
                    `
                  }

                  yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                  yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                  yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                  yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_transition_only`
                }),
              )

              yield* sql`ANALYZE public.authority_generations, public.reconciliations, public.autonomous_cycles, public.autonomous_cycle_paper_closures, public.intents, public.orders, public.fills, public.broker_events, public.accounting_transactions, public.accounting_receipts`

              const explainSql = (date: string) =>
                sql.withTransaction(
                  Effect.gen(function* () {
                    yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
                    yield* sql`SET LOCAL statement_timeout = '8s'`
                    yield* sql`SET LOCAL lock_timeout = '2s'`
                    yield* sql`SET LOCAL timezone = 'UTC'`
                    const rows = yield* sql.unsafe<Readonly<{ 'QUERY PLAN': unknown }>>(
                      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
                      [accountId, date],
                    )
                    const nodes: Array<Record<string, unknown>> = []
                    let totalSharedHits = 0
                    const payload = rows[0]?.['QUERY PLAN']
                    if (Array.isArray(payload)) {
                      for (const item of payload) {
                        if (typeof item === 'object' && item !== null && 'Plan' in item) {
                          const rootPlan = (item as Record<string, unknown>)['Plan']
                          if (typeof rootPlan === 'object' && rootPlan !== null) {
                            totalSharedHits = Number((rootPlan as Record<string, unknown>)['Shared Hit Blocks'] ?? 0)
                          }
                          collectPlanNodes(rootPlan, nodes)
                        }
                      }
                    }
                    return { nodes, totalSharedHits }
                  }),
                )

              // A. Verify Nov 24 tie-order, boundary, and malformed-lineage semantics under 405 historical gens / 40,500+ recs.
              const nov24Inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate })
              expect(nov24Inv.entries).toHaveLength(8)
              const bySymbol = new Map(nov24Inv.entries.map((entry) => [entry.symbol, entry]))
              // AAPL: EXACT wins tie at exact retired_at; DISCREPANCY at retired_at + 1us excluded.
              expect(bySymbol.get('AAPL')?.v44ProofFailureReasons).not.toContain(
                CalibrationV44FailureReason.ReconciliationUnproven,
              )
              expect(bySymbol.get('AAPL')?.v44ProofFailureReasons).not.toContain(
                CalibrationV44FailureReason.GenerationWindowMismatch,
              )
              // MSFT: DISCREPANCY wins tie at exact retired_at.
              expect(bySymbol.get('MSFT')?.v44ProofFailureReasons).toContain(
                CalibrationV44FailureReason.ReconciliationUnproven,
              )
              // NVDA: Dec 7 successor & Dec 7 DISCREPANCY excluded; Dec 6 23:59:59.999999 EXACT selected.
              expect(bySymbol.get('NVDA')?.v44ProofFailureReasons).not.toContain(
                CalibrationV44FailureReason.ReconciliationUnproven,
              )
              expect(bySymbol.get('NVDA')?.v44ProofFailureReasons).not.toContain(
                CalibrationV44FailureReason.GenerationWindowMismatch,
              )
              // META: earliest branching successor (15:00Z) wins over 20:00Z -> 15:05Z entry fails window.
              expect(bySymbol.get('META')?.v44ProofFailureReasons).toContain(
                CalibrationV44FailureReason.GenerationWindowMismatch,
              )
              // GOOG: backward-clock successor -> window & reconciliation both fail closed.
              expect(bySymbol.get('GOOG')?.v44ProofFailureReasons).toContain(
                CalibrationV44FailureReason.GenerationWindowMismatch,
              )
              expect(bySymbol.get('GOOG')?.v44ProofFailureReasons).toContain(
                CalibrationV44FailureReason.ReconciliationUnproven,
              )
              // AMZN (foreign account), NFLX (post-cutoff Dec 7), AVGO (OBSERVE): all fail closed.
              for (const sym of ['AMZN', 'NFLX', 'AVGO'] as const) {
                expect(bySymbol.get(sym)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.NonV44AuthorityGeneration,
                )
                expect(bySymbol.get(sym)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.ReconciliationUnproven,
                )
              }

              // B. Verify Nov 24 bounded plan: <= 1 Seq Scan of authority_generations, 0 rows removed on reconciliations,
              // 0 touches to the 20 unrelated 160KB closures, and bounded total shared hits (< 5,000 vs 8M+ unoptimized).
              const nov24Plan = yield* explainSql(sessionDate)
              const agSeqScans = nov24Plan.nodes.filter(
                (node) => node['Relation Name'] === 'authority_generations' && node['Node Type'] === 'Seq Scan',
              )
              const agIdxScans = nov24Plan.nodes.filter(
                (node) => node['Relation Name'] === 'authority_generations' && node['Node Type'] === 'Index Scan',
              )
              const recWindowScans = nov24Plan.nodes.filter(
                (node) =>
                  node['Relation Name'] === 'reconciliations' &&
                  node['Index Name'] === 'reconciliations_account_reconciled_at_idx',
              )
              const nov24ClosureScans = nov24Plan.nodes.filter(
                (node) =>
                  node['Relation Name'] === 'autonomous_cycle_paper_closures' ||
                  node['Relation Name'] === 'autonomous_cycle_paper_close_replans',
              )
              expect(agSeqScans.reduce((sum, node) => sum + Number(node['Actual Loops'] ?? 0), 0)).toBeLessThanOrEqual(
                1,
              )
              expect(agIdxScans.reduce((sum, node) => sum + Number(node['Actual Loops'] ?? 0), 0)).toBeLessThanOrEqual(
                10,
              )
              expect(recWindowScans.length).toBeGreaterThan(0)
              for (const node of recWindowScans) {
                expect(Number(node['Actual Loops'] ?? 0)).toBeLessThanOrEqual(10)
                expect(Number(node['Rows Removed by Filter'] ?? 0)).toBe(0)
              }
              expect(nov24ClosureScans.reduce((sum, node) => sum + Number(node['Actual Loops'] ?? 0), 0)).toBe(0)
              expect(nov24Plan.totalSharedHits).toBeGreaterThan(0)
              expect(nov24Plan.totalSharedHits).toBeLessThan(5_000)

              // C. Verify empty session (0 fills) performs 0 loops on authority_generations, reconciliations, and closures.
              const emptyPlan = yield* explainSql(emptyDate)
              for (const rel of [
                'authority_generations',
                'reconciliations',
                'autonomous_cycle_paper_closures',
                'autonomous_cycle_paper_close_replans',
              ]) {
                const relLoops = emptyPlan.nodes
                  .filter((node) => node['Relation Name'] === rel)
                  .reduce((sum, node) => sum + Number(node['Actual Loops'] ?? 0), 0)
                expect(relLoops).toBe(0)
              }

              // D. Verify compiled v44 entry with 4 split application-exit fills + 10 unrelated 160KB closures:
              // canonical proof succeeds, only 1 closure row is read/detoasted (not 11 and not 4x split fills).
              const compiledInv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate: compiledDate })
              expect(compiledInv.entries).toHaveLength(1)
              expect(compiledInv.entries[0]).toMatchObject({
                entryIntentId: compiledIntentId,
                sqlWitnessPassed: true,
                canonicalDecisionVerified: true,
                exactV44Proof: true,
                v44ProofFailureReasons: [],
                nativeOutcome: CalibrationNativeOutcome.Unknown,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownApplicationExit,
                closingFillCount: 4,
                rejectedClosingFillCount: 0,
                directFillFeesVerified: true,
                directParentFeeMicros: '1000',
                directClosingFeeMicros: '2000',
                realizedPnlMicros: '1000000',
              })
              const compiledPlanRes = yield* explainSql(compiledDate)
              const compiledClosureLoops = compiledPlanRes.nodes
                .filter((node) => node['Relation Name'] === 'autonomous_cycle_paper_closures')
                .reduce((sum, node) => sum + Number(node['Actual Loops'] ?? 0), 0)
              const closureCteNode = compiledPlanRes.nodes.find(
                (node) => node['Subplan Name'] === 'CTE session_cycle_closures',
              )
              expect(compiledClosureLoops).toBe(1)
              expect(Number(closureCteNode?.['Actual Rows'] ?? 0)).toBe(1)
              expect(Number(closureCteNode?.['Shared Hit Blocks'] ?? 0)).toBeLessThan(250)
              for (const node of compiledPlanRes.nodes.filter(
                (item) =>
                  item['Relation Name'] === 'reconciliations' &&
                  item['Index Name'] === 'reconciliations_account_reconciled_at_idx',
              )) {
                expect(Number(node['Actual Loops'] ?? 0)).toBe(1)
                expect(Number(node['Rows Removed by Filter'] ?? 0)).toBe(0)
              }
            }),
            testLayer(db.url),
          ),
        )
      } finally {
        await db.dispose()
      }
    } finally {
      await template.dispose()
    }
  }, 120_000)

  describe('P2 review thread regressions (closing identity, calendar clocks, parent and stop-limit price bounds)', () => {
    let template: Awaited<ReturnType<typeof prepareClonedPostgres>>
    let nextAuthorityVersion = 400
    let nextCycleOrdinal = 1

    beforeAll(async () => {
      template = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
        Effect.runPromise(provideTestLayer(postgresMigrations, testLayer(url))),
      )
    }, 60_000)

    afterAll(async () => {
      await template.dispose()
    })

    const makeSeedCompiledBase =
      (seq: () => number) =>
      (input: {
        readonly accountId: string
        readonly short: boolean
        readonly makeParentFills?: (ctx: {
          readonly quantityAtoms: string
          readonly limitPriceMicros: string
        }) => readonly {
          readonly qty: string
          readonly priceAtoms: string
          readonly at: string
          readonly feeMicros?: string
        }[]
      }) =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const authorityVersion = nextAuthorityVersion
          nextAuthorityVersion += 4
          const doc = yield* makePersistenceDocumentFixture(
            input.accountId,
            authorityVersion,
            input.short,
            retainedJevProtocolV44Document,
          )
          const target = doc.targetPlan.intentTargets[0]
          const intentId = doc.orderedIntentIds[0]
          const session = doc.executionSession
          const risk = doc.deltaRisk[0]
          if (
            target === undefined ||
            intentId === undefined ||
            session === undefined ||
            risk === undefined ||
            doc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
          ) {
            return yield* Effect.die('Compiled fixture did not produce a v7 entry decision')
          }
          const plan = doc.strategyDecision.exitPolicy.plans[target.symbol]
          if (plan === undefined) return yield* Effect.die('Missing exit plan')
          const sessionDate = doc.strategyDecision.sessionDate
          const entrySide = input.short ? OrderSide.Sell : OrderSide.Buy
          const exitSide = input.short ? OrderSide.Buy : OrderSide.Sell
          const parentFills =
            input.makeParentFills !== undefined
              ? input.makeParentFills({
                  quantityAtoms: target.quantityAtoms,
                  limitPriceMicros: risk.limitPriceMicros,
                })
              : [
                  {
                    qty: target.quantityAtoms,
                    priceAtoms: (BigInt(risk.limitPriceMicros) * 1000n).toString(),
                    at: '2026-09-04T15:06:00.000000000Z',
                  },
                ]
          const reproducedIntent = yield* Effect.fromResult(
            makeExecutionIntentFromDecodedPlan(
              {
                schemaVersion: intentPlanSchemaVersion,
                ...target,
                notionalLimitMicros: risk.notionalLimitMicros,
                limitPriceMicros: risk.limitPriceMicros,
                ...(risk.protection === undefined ? {} : { protection: risk.protection }),
              },
              doc.bindings.authorityGenerationHash,
            ),
          )
          const parentBrokerOrderId = `ord-${input.accountId}-parent`

          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
              yield* seedGeneration(
                input.accountId,
                doc.bindings.authorityGenerationHash,
                authorityVersion,
                session.executionSession.openAt,
                {
                  riskPolicyHash: doc.bindings.policyHash,
                  researchPlanHash: doc.bindings.qualificationRunId,
                },
              )
              yield* seedCycleAndDecision({
                cycleId: doc.bindings.cycleId,
                accountId: input.accountId,
                qualificationRunId: doc.bindings.qualificationRunId,
                sessionDate,
                strategyProtocolHash: doc.bindings.strategyProtocolHash,
                executionOpenAt: session.executionSession.openAt,
                executionCloseAt: session.executionSession.closeAt,
                submissionOpenAt: session.submissionOpenAt,
                submissionCutoffAt: session.submissionCutoffAt,
                cycleCreatedAt: doc.createdAt,
                decisionDocument: doc as unknown as Record<string, unknown>,
                decisionCreatedAt: doc.createdAt,
              })
              yield* seedIntent({
                intentId,
                accountId: input.accountId,
                clientOrderId: reproducedIntent.clientOrderId,
                cycleId: doc.bindings.cycleId,
                symbol: target.symbol,
                side: entrySide,
                quantityAtoms: target.quantityAtoms,
                limitPriceMicros: risk.limitPriceMicros,
                notionalLimitMicros: risk.notionalLimitMicros,
                protection: {
                  _tag: input.short ? 'EquityShortBracket' : 'Bracket',
                  stopPriceMicros: plan.levels.stopPriceMicros,
                  stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
                  profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
                },
                decisionHash: doc.bindings.strategyDecisionHash,
                policyHash: doc.bindings.policyHash,
                authorityGenerationHash: doc.bindings.authorityGenerationHash,
                createdAt: doc.createdAt,
                submitStartedAt: '2026-09-04T15:05:00.000Z',
                submitOutcome: {
                  kind: 'accepted',
                  brokerOrderId: parentBrokerOrderId,
                  occurredAt: '2026-09-04T15:05:01.000Z',
                },
              })
              let cumulative = 0n
              for (const [idx, fill] of parentFills.entries()) {
                cumulative += BigInt(fill.qty)
                const isLast = idx === parentFills.length - 1
                yield* seedOrder(seq, {
                  accountId: input.accountId,
                  brokerOrderId: parentBrokerOrderId,
                  clientOrderId: reproducedIntent.clientOrderId,
                  intentId,
                  symbol: target.symbol,
                  side: entrySide,
                  quantityAtoms: target.quantityAtoms,
                  filledQuantityAtoms: cumulative.toString(),
                  limitPriceMicros: risk.limitPriceMicros,
                  status:
                    isLast && cumulative === BigInt(target.quantityAtoms)
                      ? OrderStatus.Filled
                      : OrderStatus.PartiallyFilled,
                  at: fill.at,
                })
                yield* seedFill(seq, {
                  accountId: input.accountId,
                  fillId: `fill-${input.accountId}-p-${idx + 1}`,
                  brokerOrderId: parentBrokerOrderId,
                  clientOrderId: reproducedIntent.clientOrderId,
                  intentId,
                  symbol: target.symbol,
                  side: entrySide,
                  quantityAtoms: fill.qty,
                  priceAtoms: fill.priceAtoms,
                  feeMicros: fill.feeMicros ?? '1000',
                  shortPosition: input.short,
                  at: fill.at,
                })
              }
              yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
              yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
            }),
          )
          return {
            doc,
            target,
            intentId,
            session,
            risk,
            plan,
            sessionDate,
            entrySide,
            exitSide,
            parentBrokerOrderId,
            reproducedIntent,
          }
        })

    const finalizeExactReconciliation = (accountId: string) =>
      seedReconciliation({
        accountId,
        tag: `post-close-exact:${accountId}`,
        reconciledAt: '2026-09-04T21:05:00.000Z',
      })

    const withClonedDb = async <E>(
      body: (ctx: {
        readonly seq: () => number
        readonly seedCompiledBase: ReturnType<typeof makeSeedCompiledBase>
        readonly finalizeExactReconciliation: typeof finalizeExactReconciliation
      }) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof testLayer>>>,
    ) => {
      const db = await template.clone()
      try {
        const seq = makeSeq()
        await Effect.runPromise(
          provideTestLayer(
            body({ seq, seedCompiledBase: makeSeedCompiledBase(seq), finalizeExactReconciliation }),
            testLayer(db.url),
          ),
        )
      } finally {
        await db.dispose()
      }
    }

    test('P2-1: verifies closing-order symbol, side, and clientOrderId against fills while preserving valid split partial fills', async () => {
      // -------------------------------------------------------------------------------
      // 1. Thread PRRT_kwDOLkRLus7BlcXA: Closing-order identity vs its fills
      // -------------------------------------------------------------------------------
      type IdentityCase =
        | 'side-mismatch'
        | 'symbol-mismatch'
        | 'client-order-id-mismatch'
        | 'split-fill-client-id-mismatch'
        | 'oco-parent-side-mismatch'
        | 'valid-split-partial-target'

      for (const variant of [
        'side-mismatch',
        'symbol-mismatch',
        'client-order-id-mismatch',
        'split-fill-client-id-mismatch',
        'oco-parent-side-mismatch',
        'valid-split-partial-target',
      ] as const satisfies readonly IdentityCase[]) {
        await withClonedDb(({ seq, seedCompiledBase, finalizeExactReconciliation }) =>
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const accountId = `p2-id-${variant}`
            const base = yield* seedCompiledBase({ accountId, short: false })

            const targetPriceAtoms = (BigInt(base.plan.levels.profitLimitPriceMicros) * 1000n).toString()
            const totalQty = BigInt(base.target.quantityAtoms)
            const halfQty = totalQty / 2n
            const restQty = totalQty - halfQty

            yield* sql.withTransaction(
              Effect.gen(function* () {
                if (variant === 'side-mismatch') {
                  const childOrderId = `ord-${accountId}-tp`
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    // Contradicts closing SELL fill: order recorded as BUY.
                    side: OrderSide.Buy,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp`,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: base.target.quantityAtoms,
                    priceAtoms: targetPriceAtoms,
                    feeMicros: '2000',
                    realizedPnlMicros: '4200000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                } else if (variant === 'symbol-mismatch') {
                  const childOrderId = `ord-${accountId}-tp`
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    // Contradicts closing fill symbol.
                    symbol: base.target.symbol === 'MSFT' ? 'AAPL' : 'MSFT',
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp`,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: base.target.quantityAtoms,
                    priceAtoms: targetPriceAtoms,
                    feeMicros: '2000',
                    realizedPnlMicros: '4200000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                } else if (variant === 'client-order-id-mismatch') {
                  const childOrderId = `ord-${accountId}-tp`
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-order-side`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp`,
                    brokerOrderId: childOrderId,
                    // Contradicts order clientOrderId.
                    clientOrderId: `cli-${accountId}-fill-different`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: base.target.quantityAtoms,
                    priceAtoms: targetPriceAtoms,
                    feeMicros: '2000',
                    realizedPnlMicros: '4200000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                } else if (variant === 'split-fill-client-id-mismatch') {
                  const childOrderId = `ord-${accountId}-tp`
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    filledQuantityAtoms: halfQty.toString(),
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    status: OrderStatus.PartiallyFilled,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp-1`,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: halfQty.toString(),
                    priceAtoms: targetPriceAtoms,
                    feeMicros: '1000',
                    realizedPnlMicros: '2100000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    filledQuantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    status: OrderStatus.Filled,
                    at: '2026-09-04T16:00:05.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp-2`,
                    brokerOrderId: childOrderId,
                    // Second partial fill on same brokerOrderId has a contradictory clientOrderId.
                    clientOrderId: `cli-${accountId}-tp-wrong`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: restQty.toString(),
                    priceAtoms: targetPriceAtoms,
                    feeMicros: '1000',
                    realizedPnlMicros: '2100000',
                    at: '2026-09-04T16:00:05.000000000Z',
                  })
                } else if (variant === 'oco-parent-side-mismatch') {
                  const ocoIntentId = sha256(`oco-intent:${accountId}`)
                  const ocoParentOrderId = `ord-${accountId}-oco-parent`
                  const ocoStopOrderId = `ord-${accountId}-oco-stop`
                  yield* seedIntent({
                    intentId: ocoIntentId,
                    accountId,
                    clientOrderId: `cli-${accountId}-oco`,
                    cycleId: base.doc.bindings.cycleId,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    protection: {
                      _tag: 'Oco',
                      stopPriceMicros: base.plan.levels.stopPriceMicros,
                      stopLimitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                      profitLimitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                      entryDecisionHash: base.doc.contentHash,
                    },
                    replanGenerationHash: sha256(`oco-replan:${accountId}`),
                    decisionHash: base.doc.bindings.strategyDecisionHash,
                    policyHash: base.doc.bindings.policyHash,
                    authorityGenerationHash: base.doc.bindings.authorityGenerationHash,
                    createdAt: '2026-09-04T15:10:00.000Z',
                    submitStartedAt: '2026-09-04T15:10:05.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: ocoParentOrderId,
                      occurredAt: '2026-09-04T15:10:06.000Z',
                    },
                  })
                  // OCO parent order recorded with contradictory side BUY.
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: ocoParentOrderId,
                    clientOrderId: `cli-${accountId}-oco`,
                    intentId: ocoIntentId,
                    symbol: base.target.symbol,
                    side: OrderSide.Buy,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    filledQuantityAtoms: '0',
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    status: OrderStatus.Canceled,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: `${accountId}-oco-stop`,
                    brokerOrderId: ocoStopOrderId,
                    clientOrderId: `cli-${accountId}-oco-stop`,
                    intentId: ocoIntentId,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'STOP_LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                    stopPriceMicros: base.plan.levels.stopPriceMicros,
                    priceAtoms: (BigInt(base.plan.levels.stopLimitPriceMicros) * 1000n).toString(),
                    feeMicros: '2000',
                    parentBrokerOrderId: ocoParentOrderId,
                    realizedPnlMicros: '-1200000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                } else {
                  // Positive control: 2 valid split partial fills on bracket target (exact + favorable price).
                  const childOrderId = `ord-${accountId}-tp`
                  const favorableTargetAtoms = (
                    BigInt(base.plan.levels.profitLimitPriceMicros) * 1000n +
                    250_000_000n
                  ).toString()
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    filledQuantityAtoms: halfQty.toString(),
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    status: OrderStatus.PartiallyFilled,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp-1`,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: halfQty.toString(),
                    priceAtoms: targetPriceAtoms,
                    feeMicros: '1000',
                    realizedPnlMicros: '2000000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    filledQuantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    parentBrokerOrderId: base.parentBrokerOrderId,
                    status: OrderStatus.Filled,
                    at: '2026-09-04T16:00:05.000000000Z',
                  })
                  yield* seedFill(seq, {
                    accountId,
                    fillId: `fill-${accountId}-tp-2`,
                    brokerOrderId: childOrderId,
                    clientOrderId: `cli-${accountId}-tp`,
                    intentId: null,
                    symbol: base.target.symbol,
                    side: OrderSide.Sell,
                    quantityAtoms: restQty.toString(),
                    priceAtoms: favorableTargetAtoms,
                    feeMicros: '1500',
                    realizedPnlMicros: '2200000',
                    at: '2026-09-04T16:00:05.000000000Z',
                  })
                }
                yield* finalizeExactReconciliation(accountId)
                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
              }),
            )

            const inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate: base.sessionDate })
            expect(inv.entries).toHaveLength(1)
            if (variant === 'valid-split-partial-target') {
              expect(inv.entries[0]).toMatchObject({
                exactV44Proof: true,
                v44ProofFailureReasons: [],
                nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
                closingFillCount: 2,
                rejectedClosingFillCount: 0,
                directFillFeesVerified: true,
                directParentFeeMicros: '1000',
                directClosingFeeMicros: '2500',
                realizedPnlMicros: '4200000',
              })
              expect(inv.stageCounts.calibrationReadyNativeTargetEntries).toBe(1)
            } else {
              expect(inv.entries[0]).toMatchObject({
                exactV44Proof: true,
                nativeOutcome: CalibrationNativeOutcome.Unknown,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                closingFillCount: 0,
                closingFilledAtoms: '0',
                closingAccountedWithReceipt: false,
                directFillFeesVerified: false,
                directClosingFeeMicros: null,
                realizedPnlMicros: null,
                firstClosingFillAt: null,
              })
              expect(inv.entries[0]?.rejectedClosingFillCount).toBeGreaterThanOrEqual(1)
              expect(inv.stageCounts.calibrationReadyNativeTargetEntries).toBe(0)
              expect(inv.stageCounts.calibrationReadyNativeStopEntries).toBe(0)
            }
          }),
        )
      }
    }, 60_000)

    test('P2-2: validates nested calendar/clock strings without throwing and isolates malformed decisions, closures, and fees from valid entries', async () => {
      await withClonedDb(({ seq, finalizeExactReconciliation }) =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const query = yield* readCalibrationInventorySql
          // -------------------------------------------------------------------------------
          // 2. Thread PRRT_kwDOLkRLus7BlcXK: Invalid nested calendar/clock values before casts
          // -------------------------------------------------------------------------------
          {
            const accountId = 'p2-invalid-cal-clocks'
            const authorityVersion = nextAuthorityVersion
            nextAuthorityVersion += 4
            const validDoc = yield* makePersistenceDocumentFixture(
              accountId,
              authorityVersion,
              false,
              retainedJevProtocolV44Document,
            )
            const validTarget = validDoc.targetPlan.intentTargets[0]
            const validIntentId = validDoc.orderedIntentIds[0]
            const validSession = validDoc.executionSession
            const validRisk = validDoc.deltaRisk[0]
            if (
              validTarget === undefined ||
              validIntentId === undefined ||
              validSession === undefined ||
              validRisk === undefined ||
              validDoc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
            ) {
              return yield* Effect.die('Compiled fixture did not produce a v7 entry decision')
            }
            const validPlan = validDoc.strategyDecision.exitPolicy.plans[validTarget.symbol]
            if (validPlan === undefined) return yield* Effect.die('Missing exit plan')
            const sessionDate = validDoc.strategyDecision.sessionDate
            const validReproduced = yield* Effect.fromResult(
              makeExecutionIntentFromDecodedPlan(
                {
                  schemaVersion: intentPlanSchemaVersion,
                  ...validTarget,
                  notionalLimitMicros: validRisk.notionalLimitMicros,
                  limitPriceMicros: validRisk.limitPriceMicros,
                  ...(validRisk.protection === undefined ? {} : { protection: validRisk.protection }),
                },
                validDoc.bindings.authorityGenerationHash,
              ),
            )

            const invalidClockCases = [
              {
                tag: 'nov31-obs',
                symbol: 'MSFT',
                observedAt: '2026-11-31T15:00:00.000Z',
                decidedAt: `${sessionDate}T14:46:00.000Z`,
              },
              {
                tag: 'feb29-dec',
                symbol: 'NVDA',
                observedAt: `${sessionDate}T14:45:00.000Z`,
                decidedAt: '2026-02-29T15:00:00.000Z',
              },
              {
                tag: 'hr24-obs',
                symbol: 'META',
                observedAt: `${sessionDate}T24:00:00.000Z`,
                decidedAt: `${sessionDate}T14:46:00.000Z`,
              },
              {
                tag: 'sec60-dec',
                symbol: 'GOOG',
                observedAt: `${sessionDate}T14:45:00.000Z`,
                decidedAt: `${sessionDate}T23:59:60.000Z`,
              },
              {
                tag: 'yr0000-obs',
                symbol: 'AMZN',
                observedAt: '0000-01-01T00:00:00.000Z',
                decidedAt: `${sessionDate}T14:46:00.000Z`,
              },
            ] as const

            const badClosureIntentId = sha256('p2-bad-closure-entry-intent')
            const badClosureCloseIntentId = sha256('p2-bad-closure-close-intent')

            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`
                yield* seedGeneration(
                  accountId,
                  validDoc.bindings.authorityGenerationHash,
                  authorityVersion,
                  validSession.executionSession.openAt,
                  {
                    riskPolicyHash: validDoc.bindings.policyHash,
                    researchPlanHash: validDoc.bindings.qualificationRunId,
                  },
                )
                // 2a. Valid sibling compiled v44 entry on same account/session.
                const validParentOrderId = `ord-${accountId}-valid-parent`
                yield* seedCycleAndDecision({
                  cycleId: validDoc.bindings.cycleId,
                  accountId,
                  qualificationRunId: validDoc.bindings.qualificationRunId,
                  entryAttemptOrdinal: nextCycleOrdinal++,
                  sessionDate,
                  strategyProtocolHash: validDoc.bindings.strategyProtocolHash,
                  executionOpenAt: validSession.executionSession.openAt,
                  executionCloseAt: validSession.executionSession.closeAt,
                  submissionOpenAt: validSession.submissionOpenAt,
                  submissionCutoffAt: validSession.submissionCutoffAt,
                  cycleCreatedAt: validDoc.createdAt,
                  decisionDocument: validDoc as unknown as Record<string, unknown>,
                  decisionCreatedAt: validDoc.createdAt,
                })
                yield* seedIntent({
                  intentId: validIntentId,
                  accountId,
                  clientOrderId: validReproduced.clientOrderId,
                  cycleId: validDoc.bindings.cycleId,
                  symbol: validTarget.symbol,
                  side: OrderSide.Buy,
                  quantityAtoms: validTarget.quantityAtoms,
                  limitPriceMicros: validRisk.limitPriceMicros,
                  notionalLimitMicros: validRisk.notionalLimitMicros,
                  protection: {
                    _tag: 'Bracket',
                    stopPriceMicros: validPlan.levels.stopPriceMicros,
                    stopLimitPriceMicros: validPlan.levels.stopLimitPriceMicros,
                    profitLimitPriceMicros: validPlan.levels.profitLimitPriceMicros,
                  },
                  decisionHash: validDoc.bindings.strategyDecisionHash,
                  policyHash: validDoc.bindings.policyHash,
                  authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                  createdAt: validDoc.createdAt,
                  submitStartedAt: '2026-09-04T15:05:00.000Z',
                  submitOutcome: {
                    kind: 'accepted',
                    brokerOrderId: validParentOrderId,
                    occurredAt: '2026-09-04T15:05:01.000Z',
                  },
                })
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${accountId}-valid-parent`,
                  brokerOrderId: validParentOrderId,
                  clientOrderId: validReproduced.clientOrderId,
                  intentId: validIntentId,
                  symbol: validTarget.symbol,
                  side: OrderSide.Buy,
                  quantityAtoms: validTarget.quantityAtoms,
                  limitPriceMicros: validRisk.limitPriceMicros,
                  feeMicros: '1000',
                  at: '2026-09-04T15:06:00.000000000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${accountId}-valid-tp`,
                  intentId: null,
                  symbol: validTarget.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: validTarget.quantityAtoms,
                  limitPriceMicros: validPlan.levels.profitLimitPriceMicros,
                  priceAtoms: (BigInt(validPlan.levels.profitLimitPriceMicros) * 1000n).toString(),
                  feeMicros: '2000',
                  parentBrokerOrderId: validParentOrderId,
                  realizedPnlMicros: '4200000',
                  at: '2026-09-04T16:00:00.000000000Z',
                })

                // 2b. Five sibling entries with invalid nested strategyDecision calendar/clock strings
                //     (every row obeys all PostgreSQL autonomous_cycle_shadow_decisions CHECK constraints).
                for (const [idx, item] of invalidClockCases.entries()) {
                  const cycleId = sha256(`p2-cal-cycle:${item.tag}`)
                  const intentId = sha256(`p2-cal-intent:${item.tag}`)
                  const dec = makeSyntheticDecision({
                    cycleId,
                    accountId,
                    sessionDate,
                    authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                    qualificationRunId: validDoc.bindings.qualificationRunId,
                    policyHash: validDoc.bindings.policyHash,
                    intentId,
                    symbol: item.symbol,
                    quantityAtoms: '1000000000',
                    observedAt: item.observedAt,
                    decidedAt: item.decidedAt,
                  })
                  const pOrderId = `ord-${accountId}-${item.tag}`
                  yield* seedCycleAndDecision({
                    cycleId,
                    accountId,
                    qualificationRunId: validDoc.bindings.qualificationRunId,
                    entryAttemptOrdinal: nextCycleOrdinal++,
                    sessionDate,
                    strategyProtocolHash: v44ProtocolHash,
                    executionOpenAt: `${sessionDate}T13:30:00.000Z`,
                    executionCloseAt: `${sessionDate}T20:00:00.000Z`,
                    submissionOpenAt: `${sessionDate}T13:40:00.000Z`,
                    submissionCutoffAt: `${sessionDate}T19:40:00.000Z`,
                    cycleCreatedAt: `${sessionDate}T14:44:00.000Z`,
                    decisionDocument: dec.document,
                    decisionCreatedAt: `${sessionDate}T14:47:00.000Z`,
                  })
                  yield* seedIntent({
                    intentId,
                    accountId,
                    clientOrderId: `cli-${accountId}-${item.tag}`,
                    cycleId,
                    symbol: item.symbol,
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    limitPriceMicros: '100000000',
                    protection: {
                      _tag: 'Bracket',
                      stopPriceMicros: '95000000',
                      stopLimitPriceMicros: '94000000',
                      profitLimitPriceMicros: '112000000',
                    },
                    decisionHash: dec.decisionHash,
                    policyHash: dec.policyHash,
                    authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                    createdAt: `${sessionDate}T14:47:00.000Z`,
                    submitStartedAt: `${sessionDate}T14:48:00.000Z`,
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: pOrderId,
                      occurredAt: `${sessionDate}T14:48:01.000Z`,
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: `${accountId}-${item.tag}`,
                    brokerOrderId: pOrderId,
                    clientOrderId: `cli-${accountId}-${item.tag}`,
                    intentId,
                    symbol: item.symbol,
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    limitPriceMicros: '100000000',
                    feeMicros: '1000',
                    at: `${sessionDate}T15:1${idx}:00.000000000Z`,
                  })
                }

                // 2c. Sibling entry with an application closure whose inner document.createdAt is invalid calendar '2026-11-31T19:00:00.000Z'.
                const badClCycleId = sha256('p2-bad-closure-cycle')
                const badClDec = makeSyntheticDecision({
                  cycleId: badClCycleId,
                  accountId,
                  sessionDate,
                  authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                  qualificationRunId: validDoc.bindings.qualificationRunId,
                  policyHash: validDoc.bindings.policyHash,
                  intentId: badClosureIntentId,
                  symbol: 'AMD',
                  quantityAtoms: '1000000000',
                })
                const badClParentOrderId = `ord-${accountId}-bad-cl-parent`
                const badClCloseOrderId = `ord-${accountId}-bad-cl-close`
                yield* seedCycleAndDecision({
                  cycleId: badClCycleId,
                  accountId,
                  qualificationRunId: validDoc.bindings.qualificationRunId,
                  entryAttemptOrdinal: nextCycleOrdinal++,
                  sessionDate,
                  strategyProtocolHash: v44ProtocolHash,
                  executionOpenAt: `${sessionDate}T13:30:00.000Z`,
                  executionCloseAt: `${sessionDate}T20:00:00.000Z`,
                  submissionOpenAt: `${sessionDate}T13:40:00.000Z`,
                  submissionCutoffAt: `${sessionDate}T19:40:00.000Z`,
                  cycleCreatedAt: `${sessionDate}T14:44:00.000Z`,
                  decisionDocument: badClDec.document,
                  decisionCreatedAt: `${sessionDate}T14:47:00.000Z`,
                })
                yield* seedIntent({
                  intentId: badClosureIntentId,
                  accountId,
                  clientOrderId: `cli-${accountId}-bad-cl-parent`,
                  cycleId: badClCycleId,
                  symbol: 'AMD',
                  side: OrderSide.Buy,
                  quantityAtoms: '1000000000',
                  limitPriceMicros: '100000000',
                  protection: null,
                  decisionHash: badClDec.decisionHash,
                  policyHash: badClDec.policyHash,
                  authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                  createdAt: `${sessionDate}T14:47:00.000Z`,
                  submitStartedAt: `${sessionDate}T14:48:00.000Z`,
                  submitOutcome: {
                    kind: 'accepted',
                    brokerOrderId: badClParentOrderId,
                    occurredAt: `${sessionDate}T14:48:01.000Z`,
                  },
                })
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${accountId}-bad-cl-parent`,
                  brokerOrderId: badClParentOrderId,
                  clientOrderId: `cli-${accountId}-bad-cl-parent`,
                  intentId: badClosureIntentId,
                  symbol: 'AMD',
                  side: OrderSide.Buy,
                  quantityAtoms: '1000000000',
                  limitPriceMicros: '100000000',
                  feeMicros: '1000',
                  at: `${sessionDate}T15:20:00.000000000Z`,
                })
                yield* seedIntent({
                  intentId: badClosureCloseIntentId,
                  accountId,
                  clientOrderId: `cli-${accountId}-bad-cl-close`,
                  cycleId: badClCycleId,
                  symbol: 'AMD',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  limitPriceMicros: '101000000',
                  protection: null,
                  decisionHash: sha256('p2-bad-cl-close-dec'),
                  policyHash: validDoc.bindings.policyHash,
                  authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                  createdAt: `${sessionDate}T19:00:00.000Z`,
                  submitStartedAt: `${sessionDate}T19:00:05.000Z`,
                  submitOutcome: {
                    kind: 'accepted',
                    brokerOrderId: badClCloseOrderId,
                    occurredAt: `${sessionDate}T19:00:06.000Z`,
                  },
                })
                yield* sql`
                      INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                      VALUES (
                        ${badClCycleId},
                        ${sql.json({
                          schemaVersion: 'bayn.paper-cycle-closure.v1',
                          contentHash: sha256('p2-bad-cl-env'),
                          cycleId: badClCycleId,
                          entryDecisionHash: badClDec.contentHash,
                          createdAt: `${sessionDate}T19:00:00.000Z`,
                          expiresAt: `${sessionDate}T19:30:00.000Z`,
                          document: {
                            schemaVersion: 'bayn.paper-cycle-decision.v2',
                            contentHash: sha256('p2-bad-cl-inner'),
                            mode: 'PAPER',
                            dispatchable: true,
                            // Non-canonical 24:00:00 hour passes PG ::timestamptz trigger but fails strict UTC validation.
                            createdAt: `${sessionDate}T24:00:00.000Z`,
                            submissionCutoffAt: `${sessionDate}T19:30:00.000Z`,
                            expiresAt: `${sessionDate}T19:30:00.000Z`,
                            bindings: {
                              accountId,
                              cycleId: badClCycleId,
                              authorityGenerationHash: validDoc.bindings.authorityGenerationHash,
                              qualificationRunId: validDoc.bindings.qualificationRunId,
                              policyHash: validDoc.bindings.policyHash,
                            },
                            orderedIntentIds: [badClosureCloseIntentId],
                          },
                        })},
                        ${`${sessionDate}T19:00:00.000Z`},
                        ${`${sessionDate}T19:30:00.000Z`}
                      )
                    `
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${accountId}-bad-cl-close`,
                  brokerOrderId: badClCloseOrderId,
                  clientOrderId: `cli-${accountId}-bad-cl-close`,
                  intentId: badClosureCloseIntentId,
                  symbol: 'AMD',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  limitPriceMicros: '101000000',
                  feeMicros: '1000',
                  realizedPnlMicros: '1000000',
                  at: `${sessionDate}T19:05:00.000000000Z`,
                })

                // 2d. Valid cash fee row + invalid read_evidence.observedAt calendar fee row.
                yield* seedFee(
                  accountId,
                  'fee-valid-cal',
                  sessionDate,
                  '-100000',
                  `${sessionDate}T21:10:00.000Z`,
                  `${sessionDate}T21:11:00.000Z`,
                )
                yield* seedFee(
                  accountId,
                  'fee-invalid-cal',
                  sessionDate,
                  '-200000',
                  `${sessionDate}T21:10:00.000Z`,
                  `${sessionDate}T21:11:00.000Z`,
                  false,
                  '2026-11-31T21:10:00.000Z',
                )
                yield* finalizeExactReconciliation(accountId)
                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
              }),
            )

            // Verify raw SQL executes cleanly as bayn_audit_ro without throwing on invalid nested calendars.
            const rollbackAudit = Symbol('rollback-cal-audit')
            const auditFlipped = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* createAuditRole
                  yield* sql`SET LOCAL ROLE bayn_audit_ro`
                  const rows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [accountId, sessionDate])
                  const sqlInv = Result.getOrThrow(decodeJevCalibrationInventory(rows[0]?.inventory))
                  expect(sqlInv.status).toBe(CalibrationInventoryStatus.Measured)
                  expect(sqlInv.entries).toHaveLength(7)
                  return yield* Effect.fail(rollbackAudit)
                }),
              )
              .pipe(Effect.flip)
            expect(auditFlipped).toBe(rollbackAudit)

            const calInv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate })
            expect(calInv.status).toBe(CalibrationInventoryStatus.Measured)
            expect(calInv.entries).toHaveLength(7)
            const byIntent = new Map(calInv.entries.map((entry) => [entry.entryIntentId, entry]))
            // Valid sibling entry survives unaffected.
            expect(byIntent.get(validIntentId)).toMatchObject({
              exactV44Proof: true,
              v44ProofFailureReasons: [],
              openingPrecedesFills: true,
              nativeOutcome: CalibrationNativeOutcome.NativeTarget,
              realizedPnlMicros: '4200000',
            })
            expect(calInv.stageCounts.calibrationReadyNativeTargetEntries).toBe(1)
            // All 5 invalid calendar/clock strategy decisions fail closed with DECISION_CLOCK_AFTER_FILL.
            for (const item of invalidClockCases) {
              const entry = byIntent.get(sha256(`p2-cal-intent:${item.tag}`))
              expect(entry).toMatchObject({
                sqlWitnessPassed: false,
                exactV44Proof: false,
                openingPrecedesFills: false,
                nativeOutcome: CalibrationNativeOutcome.Unknown,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                realizedPnlMicros: null,
              })
              expect(entry?.v44ProofFailureReasons).toContain(CalibrationV44FailureReason.DecisionClockAfterFill)
            }
            // Invalid nested closure createdAt fails closed without throwing.
            expect(byIntent.get(badClosureIntentId)).toMatchObject({
              nativeOutcome: CalibrationNativeOutcome.Unknown,
              nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
              closingFillCount: 0,
              rejectedClosingFillCount: 1,
              realizedPnlMicros: null,
            })
            // Malformed fee read_evidence.observedAt row excluded fail-closed; valid row preserved.
            expect(calInv.feeCoverage.observedCashFeeRows).toBe(1)
            expect(calInv.feeCoverage.postedCashFeeSignedMicros).toBe('-100000')
          }
        }),
      )
    }, 60_000)

    test('P2-3: rejects BUY and SELL parent fills worse than immutable opening limit while preserving favorable and partial parent fills', async () => {
      // -------------------------------------------------------------------------------
      // 3. Thread PRRT_kwDOLkRLus7BlcXX: Parent fill price against BUY/SELL opening limit
      // -------------------------------------------------------------------------------
      type ParentPriceCase = {
        readonly tag: string
        readonly short: boolean
        readonly fillMode:
          | 'worse-1-atom'
          | 'worse-10-usd'
          | 'partial-second-worse-1-atom'
          | 'partial-favorable-and-exact'
        readonly expectPass: boolean
      }
      for (const pc of [
        { tag: 'buy-worse-1atom', short: false, fillMode: 'worse-1-atom', expectPass: false },
        { tag: 'buy-worse-10usd', short: false, fillMode: 'worse-10-usd', expectPass: false },
        { tag: 'sell-worse-1atom', short: true, fillMode: 'worse-1-atom', expectPass: false },
        { tag: 'sell-worse-10usd', short: true, fillMode: 'worse-10-usd', expectPass: false },
        { tag: 'buy-partial-2nd-worse', short: false, fillMode: 'partial-second-worse-1-atom', expectPass: false },
        { tag: 'sell-partial-2nd-worse', short: true, fillMode: 'partial-second-worse-1-atom', expectPass: false },
        { tag: 'buy-partial-favorable', short: false, fillMode: 'partial-favorable-and-exact', expectPass: true },
        { tag: 'sell-partial-favorable', short: true, fillMode: 'partial-favorable-and-exact', expectPass: true },
      ] as const satisfies readonly ParentPriceCase[]) {
        await withClonedDb(({ seq, seedCompiledBase, finalizeExactReconciliation }) =>
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const accountId = `p2-pprice-${pc.tag}`
            const base = yield* seedCompiledBase({
              accountId,
              short: pc.short,
              makeParentFills: ({ quantityAtoms, limitPriceMicros }) => {
                const limitAtoms = BigInt(limitPriceMicros) * 1000n
                const totalQty = BigInt(quantityAtoms)
                const halfQty = totalQty / 2n
                const restQty = totalQty - halfQty
                const worse1Atom = pc.short ? limitAtoms - 1n : limitAtoms + 1n
                const worse10Usd = pc.short ? limitAtoms - 10_000_000_000n : limitAtoms + 10_000_000_000n
                const favorableAtoms = pc.short ? limitAtoms + 500_000_000n : limitAtoms - 500_000_000n
                return pc.fillMode === 'worse-1-atom'
                  ? [{ qty: quantityAtoms, priceAtoms: worse1Atom.toString(), at: '2026-09-04T15:06:00.000000000Z' }]
                  : pc.fillMode === 'worse-10-usd'
                    ? [{ qty: quantityAtoms, priceAtoms: worse10Usd.toString(), at: '2026-09-04T15:06:00.000000000Z' }]
                    : pc.fillMode === 'partial-second-worse-1-atom'
                      ? [
                          {
                            qty: halfQty.toString(),
                            priceAtoms: favorableAtoms.toString(),
                            at: '2026-09-04T15:06:00.000000000Z',
                          },
                          {
                            qty: restQty.toString(),
                            priceAtoms: worse1Atom.toString(),
                            at: '2026-09-04T15:06:05.000000000Z',
                          },
                        ]
                      : [
                          {
                            qty: halfQty.toString(),
                            priceAtoms: favorableAtoms.toString(),
                            at: '2026-09-04T15:06:00.000000000Z',
                          },
                          {
                            qty: restQty.toString(),
                            priceAtoms: limitAtoms.toString(),
                            at: '2026-09-04T15:06:05.000000000Z',
                          },
                        ]
              },
            })
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* seedOrderAndFill(seq, {
                  accountId,
                  tag: `${accountId}-tp`,
                  intentId: null,
                  symbol: base.target.symbol,
                  side: base.exitSide,
                  orderType: 'LIMIT',
                  quantityAtoms: base.target.quantityAtoms,
                  limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                  priceAtoms: (BigInt(base.plan.levels.profitLimitPriceMicros) * 1000n).toString(),
                  feeMicros: '2000',
                  parentBrokerOrderId: base.parentBrokerOrderId,
                  shortPosition: pc.short,
                  realizedPnlMicros: '4200000',
                  at: '2026-09-04T16:00:00.000000000Z',
                })
                yield* finalizeExactReconciliation(accountId)
                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
              }),
            )

            const inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate: base.sessionDate })
            expect(inv.entries).toHaveLength(1)
            if (pc.expectPass) {
              expect(inv.entries[0]).toMatchObject({
                sqlWitnessPassed: true,
                canonicalDecisionVerified: true,
                exactV44Proof: true,
                v44ProofFailureReasons: [],
                parentFillCount: 2,
                nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                realizedPnlMicros: '4200000',
              })
              expect(inv.stageCounts.calibrationReadyNativeTargetEntries).toBe(1)
            } else {
              expect(inv.entries[0]).toMatchObject({
                sqlWitnessPassed: false,
                exactV44Proof: false,
                nativeOutcome: CalibrationNativeOutcome.Unknown,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                closingFillCount: 0,
                rejectedClosingFillCount: 1,
                directFillFeesVerified: false,
                directParentFeeMicros: null,
                directClosingFeeMicros: null,
                realizedPnlMicros: null,
                firstClosingFillAt: null,
              })
              expect(inv.entries[0]?.v44ProofFailureReasons).toContain(
                CalibrationV44FailureReason.ParentOrderFillMismatch,
              )
              expect(inv.stageCounts.calibrationReadyNativeTargetEntries).toBe(0)
            }
          }),
        )
      }
    }, 60_000)

    test('P2-4: checks directional stop-limit fill price across Bracket, OCO, StopLimit, and application exit LIMIT paths', async () => {
      // -------------------------------------------------------------------------------
      // 4. Thread PRRT_kwDOLkRLus7BlrRv: Stop-limit directional fill price bound across
      //    Bracket child, standalone OCO child, standalone StopLimit, and App Exit LIMIT
      // -------------------------------------------------------------------------------
      type StopBranchCase = {
        readonly tag: string
        readonly short: boolean
        readonly branch: 'bracket' | 'oco' | 'stop-limit'
        readonly mode: 'worse-1-atom' | 'worse-8-usd' | 'favorable' | 'split-partial-exact-and-favorable'
        readonly expectPass: boolean
      }
      for (const sc of [
        { tag: 'brk-long-worse-1atom', short: false, branch: 'bracket', mode: 'worse-1-atom', expectPass: false },
        { tag: 'brk-long-worse-8usd', short: false, branch: 'bracket', mode: 'worse-8-usd', expectPass: false },
        {
          tag: 'brk-long-split-ok',
          short: false,
          branch: 'bracket',
          mode: 'split-partial-exact-and-favorable',
          expectPass: true,
        },
        { tag: 'brk-short-worse-1atom', short: true, branch: 'bracket', mode: 'worse-1-atom', expectPass: false },
        { tag: 'brk-short-favorable-ok', short: true, branch: 'bracket', mode: 'favorable', expectPass: true },
        { tag: 'oco-long-worse-1atom', short: false, branch: 'oco', mode: 'worse-1-atom', expectPass: false },
        { tag: 'oco-long-favorable-ok', short: false, branch: 'oco', mode: 'favorable', expectPass: true },
        { tag: 'oco-short-worse-1atom', short: true, branch: 'oco', mode: 'worse-1-atom', expectPass: false },
        { tag: 'oco-short-favorable-ok', short: true, branch: 'oco', mode: 'favorable', expectPass: true },
        { tag: 'sl-long-worse-1atom', short: false, branch: 'stop-limit', mode: 'worse-1-atom', expectPass: false },
        { tag: 'sl-long-favorable-ok', short: false, branch: 'stop-limit', mode: 'favorable', expectPass: true },
        { tag: 'sl-short-worse-1atom', short: true, branch: 'stop-limit', mode: 'worse-1-atom', expectPass: false },
        { tag: 'sl-short-favorable-ok', short: true, branch: 'stop-limit', mode: 'favorable', expectPass: true },
      ] as const satisfies readonly StopBranchCase[]) {
        await withClonedDb(({ seq, seedCompiledBase, finalizeExactReconciliation }) =>
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const accountId = `p2-stop-${sc.tag}`
            const base = yield* seedCompiledBase({ accountId, short: sc.short })
            const stopLimitAtoms = BigInt(base.plan.levels.stopLimitPriceMicros) * 1000n
            // Closing side for long is SELL (valid >= stopLimit), for short is BUY (valid <= stopLimit).
            const fillPriceAtoms =
              sc.mode === 'worse-1-atom'
                ? (sc.short ? stopLimitAtoms + 1n : stopLimitAtoms - 1n).toString()
                : sc.mode === 'worse-8-usd'
                  ? (sc.short ? stopLimitAtoms + 8_000_000_000n : stopLimitAtoms - 8_000_000_000n).toString()
                  : (sc.short ? stopLimitAtoms - 250_000_000n : stopLimitAtoms + 250_000_000n).toString()

            const totalQty = BigInt(base.target.quantityAtoms)
            const halfQty = totalQty / 2n
            const restQty = totalQty - halfQty

            yield* sql.withTransaction(
              Effect.gen(function* () {
                if (sc.branch === 'bracket') {
                  if (sc.mode === 'split-partial-exact-and-favorable') {
                    const childOrderId = `ord-${accountId}-sl`
                    yield* seedOrder(seq, {
                      accountId,
                      brokerOrderId: childOrderId,
                      clientOrderId: `cli-${accountId}-sl`,
                      intentId: null,
                      symbol: base.target.symbol,
                      side: base.exitSide,
                      orderType: 'STOP_LIMIT',
                      quantityAtoms: base.target.quantityAtoms,
                      filledQuantityAtoms: halfQty.toString(),
                      limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                      stopPriceMicros: base.plan.levels.stopPriceMicros,
                      parentBrokerOrderId: base.parentBrokerOrderId,
                      status: OrderStatus.PartiallyFilled,
                      at: '2026-09-04T16:00:00.000000000Z',
                    })
                    yield* seedFill(seq, {
                      accountId,
                      fillId: `fill-${accountId}-sl-1`,
                      brokerOrderId: childOrderId,
                      clientOrderId: `cli-${accountId}-sl`,
                      intentId: null,
                      symbol: base.target.symbol,
                      side: base.exitSide,
                      quantityAtoms: halfQty.toString(),
                      priceAtoms: stopLimitAtoms.toString(),
                      feeMicros: '1000',
                      shortPosition: sc.short,
                      realizedPnlMicros: '-1000000',
                      at: '2026-09-04T16:00:00.000000000Z',
                    })
                    yield* seedOrder(seq, {
                      accountId,
                      brokerOrderId: childOrderId,
                      clientOrderId: `cli-${accountId}-sl`,
                      intentId: null,
                      symbol: base.target.symbol,
                      side: base.exitSide,
                      orderType: 'STOP_LIMIT',
                      quantityAtoms: base.target.quantityAtoms,
                      filledQuantityAtoms: base.target.quantityAtoms,
                      limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                      stopPriceMicros: base.plan.levels.stopPriceMicros,
                      parentBrokerOrderId: base.parentBrokerOrderId,
                      status: OrderStatus.Filled,
                      at: '2026-09-04T16:00:05.000000000Z',
                    })
                    yield* seedFill(seq, {
                      accountId,
                      fillId: `fill-${accountId}-sl-2`,
                      brokerOrderId: childOrderId,
                      clientOrderId: `cli-${accountId}-sl`,
                      intentId: null,
                      symbol: base.target.symbol,
                      side: base.exitSide,
                      quantityAtoms: restQty.toString(),
                      priceAtoms: fillPriceAtoms,
                      feeMicros: '1500',
                      shortPosition: sc.short,
                      realizedPnlMicros: '-1100000',
                      at: '2026-09-04T16:00:05.000000000Z',
                    })
                  } else {
                    yield* seedOrderAndFill(seq, {
                      accountId,
                      tag: `${accountId}-sl`,
                      intentId: null,
                      symbol: base.target.symbol,
                      side: base.exitSide,
                      orderType: 'STOP_LIMIT',
                      quantityAtoms: base.target.quantityAtoms,
                      limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                      stopPriceMicros: base.plan.levels.stopPriceMicros,
                      priceAtoms: fillPriceAtoms,
                      feeMicros: '2000',
                      parentBrokerOrderId: base.parentBrokerOrderId,
                      shortPosition: sc.short,
                      realizedPnlMicros: '-2100000',
                      at: '2026-09-04T16:00:00.000000000Z',
                    })
                  }
                } else if (sc.branch === 'oco') {
                  const ocoIntentId = sha256(`oco-sl:${accountId}`)
                  const ocoParentOrderId = `ord-${accountId}-oco-parent`
                  const ocoStopOrderId = `ord-${accountId}-oco-stop`
                  yield* seedIntent({
                    intentId: ocoIntentId,
                    accountId,
                    clientOrderId: `cli-${accountId}-oco`,
                    cycleId: base.doc.bindings.cycleId,
                    symbol: base.target.symbol,
                    side: base.exitSide,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    protection: {
                      _tag: sc.short ? 'EquityShortOco' : 'Oco',
                      stopPriceMicros: base.plan.levels.stopPriceMicros,
                      stopLimitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                      profitLimitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                      entryDecisionHash: base.doc.contentHash,
                    },
                    replanGenerationHash: sha256(`oco-replan:${accountId}`),
                    decisionHash: base.doc.bindings.strategyDecisionHash,
                    policyHash: base.doc.bindings.policyHash,
                    authorityGenerationHash: base.doc.bindings.authorityGenerationHash,
                    createdAt: '2026-09-04T15:10:00.000Z',
                    submitStartedAt: '2026-09-04T15:10:05.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: ocoParentOrderId,
                      occurredAt: '2026-09-04T15:10:06.000Z',
                    },
                  })
                  yield* seedOrder(seq, {
                    accountId,
                    brokerOrderId: ocoParentOrderId,
                    clientOrderId: `cli-${accountId}-oco`,
                    intentId: ocoIntentId,
                    symbol: base.target.symbol,
                    side: base.exitSide,
                    orderType: 'LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    filledQuantityAtoms: '0',
                    limitPriceMicros: base.plan.levels.profitLimitPriceMicros,
                    status: OrderStatus.Canceled,
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: `${accountId}-oco-stop`,
                    brokerOrderId: ocoStopOrderId,
                    clientOrderId: `cli-${accountId}-oco-stop`,
                    intentId: ocoIntentId,
                    symbol: base.target.symbol,
                    side: base.exitSide,
                    orderType: 'STOP_LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                    stopPriceMicros: base.plan.levels.stopPriceMicros,
                    priceAtoms: fillPriceAtoms,
                    feeMicros: '2000',
                    parentBrokerOrderId: ocoParentOrderId,
                    shortPosition: sc.short,
                    realizedPnlMicros: '-2100000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                } else {
                  const slIntentId = sha256(`standalone-sl:${accountId}`)
                  const slOrderId = `ord-${accountId}-standalone-sl`
                  yield* seedIntent({
                    intentId: slIntentId,
                    accountId,
                    clientOrderId: `cli-${accountId}-sl`,
                    cycleId: base.doc.bindings.cycleId,
                    symbol: base.target.symbol,
                    side: base.exitSide,
                    orderType: 'STOP_LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                    protection: {
                      _tag: sc.short ? 'EquityShortStopLimit' : 'StopLimit',
                      stopPriceMicros: base.plan.levels.stopPriceMicros,
                      entryDecisionHash: base.doc.contentHash,
                    },
                    replanGenerationHash: sha256(`sl-replan:${accountId}`),
                    decisionHash: base.doc.bindings.strategyDecisionHash,
                    policyHash: base.doc.bindings.policyHash,
                    authorityGenerationHash: base.doc.bindings.authorityGenerationHash,
                    createdAt: '2026-09-04T15:10:00.000Z',
                    submitStartedAt: '2026-09-04T15:10:05.000Z',
                    submitOutcome: {
                      kind: 'accepted',
                      brokerOrderId: slOrderId,
                      occurredAt: '2026-09-04T15:10:06.000Z',
                    },
                  })
                  yield* seedOrderAndFill(seq, {
                    accountId,
                    tag: `${accountId}-standalone-sl`,
                    brokerOrderId: slOrderId,
                    clientOrderId: `cli-${accountId}-sl`,
                    intentId: slIntentId,
                    symbol: base.target.symbol,
                    side: base.exitSide,
                    orderType: 'STOP_LIMIT',
                    quantityAtoms: base.target.quantityAtoms,
                    limitPriceMicros: base.plan.levels.stopLimitPriceMicros,
                    stopPriceMicros: base.plan.levels.stopPriceMicros,
                    priceAtoms: fillPriceAtoms,
                    feeMicros: '2000',
                    shortPosition: sc.short,
                    realizedPnlMicros: '-2100000',
                    at: '2026-09-04T16:00:00.000000000Z',
                  })
                }
                yield* finalizeExactReconciliation(accountId)
                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
              }),
            )

            const inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate: base.sessionDate })
            expect(inv.entries).toHaveLength(1)
            if (sc.expectPass) {
              expect(inv.entries[0]).toMatchObject({
                exactV44Proof: true,
                v44ProofFailureReasons: [],
                nativeOutcome: CalibrationNativeOutcome.NativeStop,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeStop,
                closingFillCount: sc.mode === 'split-partial-exact-and-favorable' ? 2 : 1,
                rejectedClosingFillCount: 0,
                directFillFeesVerified: true,
                realizedPnlMicros: '-2100000',
              })
              expect(inv.stageCounts.calibrationReadyNativeStopEntries).toBe(1)
            } else {
              expect(inv.entries[0]).toMatchObject({
                exactV44Proof: true,
                nativeOutcome: CalibrationNativeOutcome.Unknown,
                nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                closingFillCount: 0,
                rejectedClosingFillCount: 1,
                closingFilledAtoms: '0',
                closingAccountedWithReceipt: false,
                directFillFeesVerified: false,
                directClosingFeeMicros: null,
                realizedPnlMicros: null,
                firstClosingFillAt: null,
              })
              expect(inv.stageCounts.calibrationReadyNativeStopEntries).toBe(0)
            }
          }),
        )
      }

      // 4b. Application exit LIMIT order filled below its SELL limit price fails closed.
      await withClonedDb(({ seq, seedCompiledBase, finalizeExactReconciliation }) =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const accountId = 'p2-app-exit-limit-violation'
          const base = yield* seedCompiledBase({ accountId, short: false })
          const appClosure = yield* makeCompiledApplicationClosure(
            base.doc,
            '2026-09-04T19:00:00.000Z',
            '2026-09-04T19:30:00.000Z',
          )
          const closeOrderId = `ord-${accountId}-close`
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* seedIntent({
                intentId: appClosure.closeIntentId,
                accountId,
                clientOrderId: appClosure.closeIntent.clientOrderId,
                cycleId: base.doc.bindings.cycleId,
                symbol: base.target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: appClosure.closeTarget.quantityAtoms,
                limitPriceMicros: appClosure.closeRisk.limitPriceMicros,
                notionalLimitMicros: appClosure.closeRisk.notionalLimitMicros,
                protection: null,
                decisionHash: appClosure.closure.document.bindings.strategyDecisionHash,
                policyHash: base.doc.bindings.policyHash,
                authorityGenerationHash: base.doc.bindings.authorityGenerationHash,
                createdAt: appClosure.closure.createdAt,
                submitStartedAt: '2026-09-04T19:00:05.000Z',
                submitOutcome: {
                  kind: 'accepted',
                  brokerOrderId: closeOrderId,
                  occurredAt: '2026-09-04T19:00:06.000Z',
                },
              })
              yield* sql`
                      INSERT INTO public.autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                      VALUES (
                        ${base.doc.bindings.cycleId},
                        ${sql.json(appClosure.closure)},
                        ${appClosure.closure.createdAt},
                        ${appClosure.closure.expiresAt}
                      )
                    `
              yield* seedOrderAndFill(seq, {
                accountId,
                tag: `${accountId}-close`,
                brokerOrderId: closeOrderId,
                clientOrderId: appClosure.closeIntent.clientOrderId,
                intentId: appClosure.closeIntentId,
                symbol: base.target.symbol,
                side: OrderSide.Sell,
                quantityAtoms: base.target.quantityAtoms,
                limitPriceMicros: appClosure.closeRisk.limitPriceMicros,
                // 1 atom worse than SELL limit.
                priceAtoms: (BigInt(appClosure.closeRisk.limitPriceMicros) * 1000n - 1n).toString(),
                feeMicros: '2000',
                realizedPnlMicros: '1500000',
                at: '2026-09-04T19:05:00.000000000Z',
              })
              yield* finalizeExactReconciliation(accountId)
              yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
            }),
          )

          const inv = yield* readJevCalibrationInventory(sql, { accountId, sessionDate: base.sessionDate })
          expect(inv.entries).toHaveLength(1)
          expect(inv.entries[0]).toMatchObject({
            exactV44Proof: true,
            nativeOutcome: CalibrationNativeOutcome.Unknown,
            nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
            closingFillCount: 0,
            rejectedClosingFillCount: 1,
            directFillFeesVerified: false,
            directClosingFeeMicros: null,
            realizedPnlMicros: null,
          })
        }),
      )
    }, 120_000)
  })

  test('preserves valid historical MARKET parent and closing orders across explicit-limit cutover migrations', async () => {
    const template = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
      Effect.runPromise(
        provideTestLayer(
          PgMigrator.run({
            loader: migrationLoader.pipe(Effect.map((migrations) => migrations.filter(([id]) => id < 121))),
            table: 'schema_migrations',
          }).pipe(Effect.asVoid),
          testLayer(url),
        ),
      ),
    )
    try {
      const db = await template.clone()
      try {
        await Effect.runPromise(
          provideTestLayer(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const query = yield* readCalibrationInventorySql
              const accountId = 'p2-historical-market'
              const sessionDate = '2026-10-15'
              const openAt = '2026-10-15T13:30:00.000Z'
              const subOpenAt = '2026-10-15T13:40:00.000Z'
              const subCutoffAt = '2026-10-15T19:40:00.000Z'
              const closeAt = '2026-10-15T20:00:00.000Z'
              const cycleId = sha256('hist-mkt-cycle')
              const entryIntentId = sha256('hist-mkt-entry-intent')
              const closeIntentId = sha256('hist-mkt-close-intent')
              const genHash = sha256('hist-mkt-gen')
              const obsHash = sha256('hist-mkt-obs-gen')
              const policyHash = sha256('hist-mkt-policy')
              const qualHash = sha256('hist-mkt-qual')
              const decHash = sha256('hist-mkt-dec')
              const closeDecHash = sha256('hist-mkt-close-dec')
              const snapId = sha256('hist-mkt-snap')
              const recId = sha256('hist-mkt-rec')
              const postRecId = sha256('hist-mkt-post-rec')
              const metaHash = sha256('hist-mkt-meta')
              const seq = makeSeq()

              // Seed a genuine pre-0121 historical MARKET entry + flat MARKET closing order (terminal & reconciled)
              // before migrating all the way through migration 0236.
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                  yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_transition_only`
                  yield* sql`
                    INSERT INTO public.reconciliations (
                      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                      content_hash, status, discrepancies, reconciled_at
                    ) VALUES (
                      ${recId}, 'bayn.paper-reconciliation.v1', ${accountId},
                      ${metaHash}, ${metaHash}, ${metaHash}, 'EXACT', '[]', ${openAt}
                    )
                  `
                  yield* sql`
                    INSERT INTO public.authority_generations (
                      generation_hash, schema_version, maximum, authority_version, activated_at
                    ) VALUES (${obsHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${openAt})
                  `
                  yield* sql`
                    INSERT INTO public.authority_generations (
                      generation_hash, schema_version, activation_schema_version, previous_generation_hash,
                      maximum, authority_version, activation_source_revision, activation_image_repository,
                      activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
                      strategy_parameter_schema_version, strategy_protocol_hash, account_id,
                      broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
                      risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
                      research_plan_hash, activated_at
                    ) VALUES (
                      ${genHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
                      ${obsHash}, 'PAPER', 2, ${metaHash.slice(0, 40)},
                      'registry.example/bayn', ${`sha256:${metaHash}`}, 'jev', ${jevBehaviorHash},
                      ${v43ParameterHash}, 'bayn.jev.protocol.v9', ${v43ProtocolHash},
                      ${accountId}, 'bayn.broker-identity.v2', ${metaHash}, 'alpaca', 'sandbox',
                      ${policyHash}, ${metaHash}, ${recId}, ${metaHash}, ${qualHash}, ${openAt}
                    )
                  `
                  yield* sql`
                    INSERT INTO public.snapshot_references (
                      snapshot_id, schema_version, database_name, table_name, dataset_version,
                      source, source_feed, adjustment, content_hash, row_count, first_session,
                      last_session, manifest, created_at
                    ) VALUES (
                      ${snapId}, 'bayn.finalized-snapshot.v3', 'signal', 'adjusted_daily_bars_v2',
                      'signal.adjusted-daily-snapshot.v2', 'alpaca', 'sip', 'all', ${metaHash}, 1,
                      ${sessionDate}::date, ${sessionDate}::date, '{}'::jsonb, '2026-10-15T14:44:00.000Z'
                    )
                  `
                  const histDecisionContentHash = sha256('hist-mkt-decision-content')
                  yield* sql`
                    INSERT INTO public.autonomous_cycles (
                      cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
                      strategy_protocol_hash, account_id, entry_attempt_ordinal, execution_policy_schema_version,
                      execution_policy_hash, strategy_execution_model_hash, submission_window_ms, warmup_after_open_ms,
                      submission_cutoff_before_close_ms, window_schema_version, execution_calendar_schema_version,
                      execution_calendar_source, execution_calendar_hash, execution_session_date,
                      submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
                      snapshot_id, decision_hash, state, terminal_reason, state_version, created_at, updated_at, terminal_at
                    ) VALUES (
                      ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4',
                      'jev', ${qualHash}, ${v43ProtocolHash}, ${accountId},
                      1, 'bayn.autonomous-cycle-execution-policy.v3', ${metaHash}, ${metaHash},
                      21600000, 600000, 1200000,
                      'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
                      'alpaca-v2-calendar', ${metaHash}, ${sessionDate}::date,
                      ${subOpenAt}, ${openAt}, ${closeAt}, ${subCutoffAt},
                      ${snapId}, ${histDecisionContentHash}, 'COMPLETED', NULL, 3,
                      '2026-10-15T14:44:00.000Z', '2026-10-15T19:10:00.000Z', '2026-10-15T19:10:00.000Z'
                    )
                  `
                  yield* sql`
                    INSERT INTO public.autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
                    VALUES (
                      ${cycleId},
                      'bayn.paper-cycle-decision.v1',
                      ${sql.json({
                        schemaVersion: 'bayn.paper-cycle-decision.v1',
                        contentHash: histDecisionContentHash,
                        mode: 'PAPER',
                        dispatchable: true,
                        createdAt: '2026-10-15T14:47:00.000Z',
                        bindings: { cycleId },
                      })},
                      '2026-10-15T14:47:00.000Z'
                    )
                  `
                  const entryRiskId = sha256('hist-mkt-entry-risk')
                  const closeRiskId = sha256('hist-mkt-close-risk')
                  yield* sql`
                    INSERT INTO public.intents (
                      intent_id, schema_version, risk_decision_id, account_id, client_order_id, symbol, side,
                      order_type, time_in_force, quantity_atoms, notional_limit_micros, state, terminal_outcome,
                      state_version, created_at, updated_at, cycle_id, strategy_name,
                      decision_hash, policy_hash, authority_generation_hash
                    ) VALUES (
                      ${entryIntentId}, 'bayn.paper-intent.v3', ${entryRiskId}, ${accountId}, 'cli-hist-mkt-entry',
                      'AAPL', 'BUY', 'MARKET', 'DAY', 1000000000, 105000000, 'TERMINAL', 'FILLED',
                      4, '2026-10-15T14:47:00.000Z', '2026-10-15T15:06:00.000Z', ${cycleId}, 'jev',
                      ${decHash}, ${policyHash}, ${genHash}
                    )
                  `
                  yield* sql`
                    INSERT INTO public.risk_decisions (
                      decision_id, schema_version, input_hash, intent_id, policy_hash,
                      outcome, reason_codes, decided_at, expires_at
                    ) VALUES (
                      ${entryRiskId}, 'bayn.paper-risk-decision.v1', ${metaHash}, ${entryIntentId}, ${policyHash},
                      'APPROVED', ARRAY[]::text[], '2026-10-15T14:47:00.000Z', '2026-10-15T19:40:00.000Z'
                    )
                  `
                  yield* sql`
                    INSERT INTO public.intents (
                      intent_id, schema_version, risk_decision_id, account_id, client_order_id, symbol, side,
                      order_type, time_in_force, quantity_atoms, notional_limit_micros, state, terminal_outcome,
                      state_version, created_at, updated_at, cycle_id, strategy_name,
                      decision_hash, policy_hash, authority_generation_hash
                    ) VALUES (
                      ${closeIntentId}, 'bayn.paper-intent.v3', ${closeRiskId}, ${accountId}, 'cli-hist-mkt-close',
                      'AAPL', 'SELL', 'MARKET', 'DAY', 1000000000, 100000000, 'TERMINAL', 'FILLED',
                      4, '2026-10-15T19:00:00.000Z', '2026-10-15T19:05:00.000Z', ${cycleId}, 'jev',
                      ${closeDecHash}, ${policyHash}, ${genHash}
                    )
                  `
                  yield* sql`
                    INSERT INTO public.risk_decisions (
                      decision_id, schema_version, input_hash, intent_id, policy_hash,
                      outcome, reason_codes, decided_at, expires_at
                    ) VALUES (
                      ${closeRiskId}, 'bayn.paper-risk-decision.v1', ${metaHash}, ${closeIntentId}, ${policyHash},
                      'APPROVED', ARRAY[]::text[], '2026-10-15T19:00:00.000Z', '2026-10-15T19:40:00.000Z'
                    )
                  `
                  const entryMutId = sha256('hist-mkt-entry-mut')
                  yield* sql`
                    INSERT INTO public.mutation_events (
                      event_id, schema_version, mutation_id, intent_id, sequence,
                      operation, event_type, request_hash, consistency_delay_ms, occurred_at
                    ) VALUES (
                      ${entryMutId}, 'bayn.paper-mutation-event.v1', ${entryMutId}, ${entryIntentId}, 1,
                      'SUBMIT', 'SUBMIT_STARTED', ${entryMutId}, 1000, '2026-10-15T14:48:00.000Z'
                    )
                  `
                  yield* sql`
                    INSERT INTO public.mutation_events (
                      event_id, schema_version, mutation_id, intent_id, sequence,
                      operation, event_type, request_hash, consistency_delay_ms,
                      broker_order_id, request_id, response_status, response_content_hash, occurred_at
                    ) VALUES (
                      ${sha256('hist-mkt-entry-acc')}, 'bayn.paper-mutation-event.v1', ${entryMutId}, ${entryIntentId}, 2,
                      'SUBMIT', 'SUBMIT_ACCEPTED', ${entryMutId}, 1000,
                      'ord-hist-mkt-entry', 'req-hist-mkt-entry', 200, ${metaHash}, '2026-10-15T14:48:01.000Z'
                    )
                  `
                  // Pre-0206 orders table does not have broker_updated_at or stop_price_micros yet.
                  const entryOrdEvt = yield* seedEvent(
                    seq,
                    'ORDER',
                    accountId,
                    'hist-mkt-entry-ord:2026-10-15T15:06:00.000Z',
                    '2026-10-15T15:06:00.000Z',
                  )
                  yield* sql`
                    INSERT INTO public.orders (
                      event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
                      symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
                      limit_price_micros, status
                    ) VALUES (
                      ${entryOrdEvt}, ${accountId}, 'bayn.order.v3', 'ord-hist-mkt-entry', 'cli-hist-mkt-entry',
                      ${entryIntentId}, 'AAPL', 'BUY', 'MARKET', 'DAY', 1000000000, 1000000000, NULL, 'FILLED'
                    )
                  `
                  yield* seedFill(seq, {
                    accountId,
                    fillId: 'fill-hist-mkt-entry',
                    brokerOrderId: 'ord-hist-mkt-entry',
                    clientOrderId: 'cli-hist-mkt-entry',
                    intentId: entryIntentId,
                    symbol: 'AAPL',
                    side: OrderSide.Buy,
                    quantityAtoms: '1000000000',
                    priceAtoms: '108000000000',
                    feeMicros: '1000',
                    at: '2026-10-15T15:06:00.000000000Z',
                  })
                  const closeOrdEvt = yield* seedEvent(
                    seq,
                    'ORDER',
                    accountId,
                    'hist-mkt-close-ord:2026-10-15T19:05:00.000Z',
                    '2026-10-15T19:05:00.000Z',
                  )
                  yield* sql`
                    INSERT INTO public.orders (
                      event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
                      symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
                      limit_price_micros, status
                    ) VALUES (
                      ${closeOrdEvt}, ${accountId}, 'bayn.order.v3', 'ord-hist-mkt-close', 'cli-hist-mkt-close',
                      ${closeIntentId}, 'AAPL', 'SELL', 'MARKET', 'DAY', 1000000000, 1000000000, NULL, 'FILLED'
                    )
                  `
                  yield* seedFill(seq, {
                    accountId,
                    fillId: 'fill-hist-mkt-close',
                    brokerOrderId: 'ord-hist-mkt-close',
                    clientOrderId: 'cli-hist-mkt-close',
                    intentId: closeIntentId,
                    symbol: 'AAPL',
                    side: OrderSide.Sell,
                    quantityAtoms: '1000000000',
                    priceAtoms: '109000000000',
                    feeMicros: '1000',
                    realizedPnlMicros: '1000000',
                    at: '2026-10-15T19:05:00.000000000Z',
                  })
                  yield* sql`
                    INSERT INTO public.reconciliations (
                      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                      content_hash, status, discrepancies, reconciled_at
                    ) VALUES (
                      ${postRecId}, 'bayn.paper-reconciliation.v1', ${accountId},
                      ${metaHash}, ${metaHash}, ${metaHash}, 'EXACT', '[]', '2026-10-15T20:05:00.000Z'
                    )
                  `
                  yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                  yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_transition_only`
                  yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                }),
              )

              // Finish remaining migrations (0121..latest) over the historical MARKET rows.
              yield* postgresMigrations

              const rollbackAudit = Symbol('rollback-mkt-audit')
              const auditFlipped = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* createAuditRole
                    yield* sql`SET LOCAL ROLE bayn_audit_ro`
                    const rows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [accountId, sessionDate])
                    const sqlInv = Result.getOrThrow(decodeJevCalibrationInventory(rows[0]?.inventory))
                    expect(sqlInv.status).toBe(CalibrationInventoryStatus.Measured)
                    expect(sqlInv.entries).toHaveLength(1)
                    // Historical non-v44 MARKET entry MUST NOT trigger PARENT_ORDER_FILL_MISMATCH.
                    expect(sqlInv.entries[0]?.v44ProofFailureReasons).toContain(
                      CalibrationV44FailureReason.NonV44AuthorityGeneration,
                    )
                    expect(sqlInv.entries[0]?.v44ProofFailureReasons).not.toContain(
                      CalibrationV44FailureReason.ParentOrderFillMismatch,
                    )
                    expect(sqlInv.entries[0]?.parentOrderObserved).toBe(true)
                    expect(sqlInv.entries[0]?.parentAccountedWithReceipt).toBe(true)
                    return yield* Effect.fail(rollbackAudit)
                  }),
                )
                .pipe(Effect.flip)
              expect(auditFlipped).toBe(rollbackAudit)
            }),
            testLayer(db.url),
          ),
        )
      } finally {
        await db.dispose()
      }
    } finally {
      await template.dispose()
    }
  }, 120_000)
})

import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Redacted, Result } from 'effect'

import auditReaderGrants from '../../migrations/0226_audit_reader_grants'
import auditReaderViewGrant from '../../migrations/0227_audit_reader_view_grant'
import executionQualityBenchmarkNotional from '../../migrations/0231_execution_quality_benchmark_notional'
import executionDecisionReferenceTargets from '../../migrations/0232_execution_decision_reference_targets'
import researchExperiments from '../../migrations/0233_research_experiments'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { auditReaderGrantedRelnames } from '@/src/db/audit-reader-allowlist.test-support'
import { postgresMigrations } from '@/src/db/postgres-migrations'
import { provideTestLayer } from '@/src/effect-test-support'
import { Broker, OrderSide, OrderStatus, intentPlanSchemaVersion } from '@/src/execution/contracts'
import { makeExecutionIntentFromDecodedPlan } from '@/src/execution/intents/domain'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { defaultJevProtocolDocument, jevBehaviorHash, retainedJevProtocolV43Document } from '@/src/jev/protocol'
import type { ExecutionDecisionDocument } from '@/src/shadow-decision-contract'
import { makePersistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { prepareClonedPostgres } from '@/src/testing/postgres-template.test-support'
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

const v44ParameterHash = Result.getOrThrow(canonicalHashV1Result(defaultJevProtocolDocument))
const v44ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: v44ParameterHash,
    parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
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
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const protocol = options.protocol ?? {
      schemaVersion: defaultJevProtocolDocument.schemaVersion,
      parameterHash: v44ParameterHash,
      protocolHash: v44ProtocolHash,
    }
    const observeHash = sha256(`obs:${generationHash}`)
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
    yield* sql`
      INSERT INTO public.authority_generations (
        generation_hash, schema_version, maximum, authority_version, activated_at
      ) VALUES (${observeHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', ${authorityVersion}, ${activatedAt})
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
        ${generationHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
        ${observeHash}, 'PAPER', ${authorityVersion + 1}, ${digest.slice(0, 40)},
        'registry.example/bayn', ${`sha256:${digest}`}, 'jev', ${jevBehaviorHash},
        ${protocol.parameterHash}, ${protocol.schemaVersion}, ${protocol.protocolHash},
        ${accountId}, 'bayn.broker-identity.v2', ${digest}, 'alpaca', 'sandbox',
        ${riskPolicyHash}, ${digest}, ${reconciliationId}, ${digest}, ${researchPlanHash}, ${activatedAt}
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
    readonly orderType?: 'LIMIT' | 'STOP_LIMIT'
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
    const eventId = yield* seedEvent(seq, 'FILL', input.accountId, input.fillId, input.at)
    yield* sql`
      INSERT INTO public.fills (
        event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
        intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.fill.v2', ${input.fillId}, ${input.brokerOrderId},
        ${input.clientOrderId}, ${input.intentId}, ${input.symbol}, ${input.side},
        ${qty}, ${input.priceAtoms}, ${feeStr}, ${input.at}
      )
    `
    const notional = (BigInt(qty) * BigInt(input.priceAtoms)) / 1_000_000_000_000n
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
        ${qtyDelta}, ${basisDelta.toString()}, ${cashDelta.toString()}, ${eventId}, ${eventId}, ${input.at}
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
          ${notional.toString()}, ${notional.toString()}, ${eventId}, ${input.receiptRecordedAt ?? input.at}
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
    readonly orderType?: 'LIMIT' | 'STOP_LIMIT'
    readonly timeInForce?: 'DAY' | 'IOC'
    readonly quantityAtoms?: string
    readonly filledQuantityAtoms?: string
    readonly limitPriceMicros: string
    readonly stopPriceMicros?: string | null
    readonly priceAtoms?: string
    readonly feeMicros?: string
    readonly parentBrokerOrderId?: string | null
    readonly status?: OrderStatus
    readonly at: string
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
      quantityAtoms: filledAtoms,
      priceAtoms: input.priceAtoms ?? (BigInt(input.limitPriceMicros) * 1000n).toString(),
      at: input.at,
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
        ${sql.json({ requestId: `fee-${activityId}`, status: 200, contentHash: hash, observedAt: firstObservedAt })},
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

const seedIntent = (input: {
  readonly intentId: string
  readonly accountId: string
  readonly clientOrderId: string
  readonly cycleId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly timeInForce?: 'DAY' | 'IOC'
  readonly quantityAtoms?: string
  readonly limitPriceMicros: string
  readonly notionalLimitMicros?: string
  readonly protection: Record<string, unknown> | null
  readonly decisionHash: string
  readonly policyHash: string
  readonly authorityGenerationHash: string
  readonly createdAt: string
  readonly updatedAt?: string
  readonly submitStartedAt?: string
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
        protection, state, created_at, updated_at, cycle_id, strategy_name,
        decision_hash, policy_hash, authority_generation_hash
      ) VALUES (
        ${input.intentId}, 'bayn.execution-intent.v5', ${input.accountId}, ${input.clientOrderId},
        ${input.symbol}, ${input.side}, 'LIMIT', ${input.timeInForce ?? 'DAY'}, ${qty}, ${notional}, ${input.limitPriceMicros},
        ${input.protection === null ? null : sql.json(input.protection)}, 'PLANNED',
        ${input.createdAt}, ${input.createdAt}, ${input.cycleId}, 'jev',
        ${input.decisionHash}, ${input.policyHash}, ${input.authorityGenerationHash}
      )
    `
    if (input.updatedAt !== undefined && input.updatedAt !== input.createdAt) {
      yield* sql`
        UPDATE public.intents
        SET state = 'SUBMITTING', state_version = 2, updated_at = ${input.updatedAt}
        WHERE intent_id = ${input.intentId}
      `
    }
    if (input.submitStartedAt !== undefined) {
      const eventId = sha256(`submit:${input.intentId}`)
      yield* sql`
        INSERT INTO public.mutation_events (
          event_id, schema_version, mutation_id, intent_id, sequence,
          operation, event_type, request_hash, consistency_delay_ms, occurred_at
        ) VALUES (
          ${eventId}, 'bayn.paper-mutation-event.v1', ${eventId}, ${input.intentId}, 1,
          'SUBMIT', 'SUBMIT_STARTED', ${eventId}, 1000, ${input.submitStartedAt}
        )
      `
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
  readonly toastedPadding?: string
}) => {
  const proposalId = sha256(`prop:${input.cycleId}`)
  const batchId = sha256(`batch:${input.cycleId}`)
  const requestId = sha256(`req:${input.cycleId}`)
  const decisionHash = sha256(`sd:${input.cycleId}`)
  const protocolSchemaVersion = input.protocolSchemaVersion ?? defaultJevProtocolDocument.schemaVersion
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
      observedAt: `${input.sessionDate}T14:45:00.000Z`,
      decidedAt: `${input.sessionDate}T14:46:00.000Z`,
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
        const doc = yield* makePersistenceDocumentFixture(input.accountId, input.authorityVersion, input.short)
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
            })
            const parentOrderId = yield* seedOrderAndFill(seq, {
              accountId: input.accountId,
              tag: `${input.accountId}-parent`,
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
          expect(inv.entries[0]?.exactV44Proof).toBe(false)
          if (input.tamperDocument === true) {
            expect(inv.entries[0]?.canonicalDecisionVerified).toBe(false)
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
                    })
                    const parentOrderId = yield* seedOrderAndFill(seq, {
                      accountId,
                      tag: input.tag,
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
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e3-oco',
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

                // E5: partial exit -> null realizedPnlMicros
                expect(byKey.get(`${e5.intentId}:${e5.parentOrderId}`)).toMatchObject({
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
                  realizedPnlMicros: null,
                })

                // E6: non-v44 (v43) -> NON_V44_AUTHORITY_GENERATION
                expect(byKey.get(`${e6.intentId}:${e6.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.NonV44AuthorityGeneration,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E7: Missing bindings.authorityGenerationHash -> MUST fail closed with SHADOW_DECISION_BINDINGS_MISMATCH!
                expect(byKey.get(`${e7.intentId}:${e7.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  exactV44Proof: false,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.ShadowDecisionBindingsMismatch,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E8: omitted from orderedIntentIds
                expect(byKey.get(`${e8.intentId}:${e8.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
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

                // E15: post-Dec-7 shadow decision -> MISSING_SHADOW_DECISION
                expect(byKey.get(`${e15.intentId}:${e15.parentOrderId}`)).toMatchObject({
                  sqlWitnessPassed: false,
                  v44ProofFailureReasons: [
                    CalibrationV44FailureReason.MissingShadowDecision,
                    CalibrationV44FailureReason.CanonicalDecisionUnverified,
                  ],
                })

                // E16: post-Dec-7 paper closure -> NOT accepted as APPLICATION_EXIT (rejected exit)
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
                expect(mutationScan?.['Index Name']).toBe('mutation_events_one_start')
                expect(typeof shadowIndex).toBe('string')
                expect([
                  'autonomous_cycle_shadow_decisions_pkey',
                  'autonomous_cycle_shadow_decisions_cycle_id_decision_hash_key',
                ]).toContain(typeof shadowIndex === 'string' ? shadowIndex : '')
                expect(typeof shadowCond === 'string' && shadowCond.includes('cycle_id')).toBe(true)
                // Every v44 root probed except E6 (v43) -> 17 total roots including WMT close root minus v43.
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

  test('executes calibration-inventory.sql directly via psql and rejects Dec 7-8 or missing scope variables', async () => {
    await Effect.runPromise(provideTestLayer(postgresMigrations, testLayer()))
    const psqlPath = Bun.which('psql')
    if (psqlPath === null) return
    const dbUrl = localPostgresTestUrl(baynTestPostgresUrl).toString()

    const ok = Bun.spawnSync(
      [
        psqlPath,
        dbUrl,
        '-X',
        '-q',
        '-v',
        'ON_ERROR_STOP=1',
        '-At',
        '-v',
        'account_id=psql-smoke-account',
        '-v',
        'session_date=2026-11-24',
        '-f',
        calibrationInventorySqlPath,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect(ok.exitCode).toBe(0)
    const decoded = Result.getOrThrow(decodeJevCalibrationInventory(JSON.parse(ok.stdout.toString('utf8').trim())))
    expect(decoded.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
    expect(decoded.verificationLevel).toBe(CalibrationVerificationLevel.SqlWitnessOnly)
    expect(decoded.runtime.transactionReadOnly).toBe('on')

    for (const excludedDate of ['2026-12-07', '2026-12-08']) {
      const blocked = Bun.spawnSync(
        [
          psqlPath,
          dbUrl,
          '-X',
          '-q',
          '-v',
          'ON_ERROR_STOP=1',
          '-At',
          '-v',
          'account_id=psql-smoke-account',
          '-v',
          `session_date=${excludedDate}`,
          '-f',
          calibrationInventorySqlPath,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      expect(blocked.exitCode).not.toBe(0)
      expect(blocked.stderr.toString('utf8')).toContain('2026-12-07')
    }

    const missingVar = Bun.spawnSync(
      [
        psqlPath,
        dbUrl,
        '-X',
        '-q',
        '-v',
        'ON_ERROR_STOP=1',
        '-At',
        '-v',
        'account_id=psql-smoke-account',
        '-f',
        calibrationInventorySqlPath,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect(missingVar.exitCode).not.toBe(0)
    expect(missingVar.stderr.toString('utf8')).toContain('session_date')
  }, 30_000)
})

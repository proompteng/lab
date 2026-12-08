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
import { Broker, OrderSide, OrderStatus } from '@/src/execution/contracts'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { defaultJevProtocolDocument, jevBehaviorHash, retainedJevProtocolV43Document } from '@/src/jev/protocol'
import type { ExecutionDecisionDocument } from '@/src/shadow-decision-contract'
import { makePersistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import {
  CalibrationCashFeeStatus,
  CalibrationInventoryStatus,
  CalibrationNativeOutcome,
  CalibrationNativeOutcomeDetail,
  CalibrationSetup,
  CalibrationV44FailureReason,
  calibrationInventorySqlPath,
  decodeJevCalibrationInventory,
  readCalibrationInventorySql,
  readJevCalibrationInventory,
} from './calibration-inventory'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe

const testLayer = () =>
  PgClient.layer({
    url: Redacted.make(localPostgresTestUrl(baynTestPostgresUrl).toString()),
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

const seedGeneration = (
  accountId: string,
  generationHash: string,
  authorityVersion: number,
  activatedAt: string,
  protocol: {
    readonly schemaVersion: string
    readonly parameterHash: string
    readonly protocolHash: string
  } = {
    schemaVersion: defaultJevProtocolDocument.schemaVersion,
    parameterHash: v44ParameterHash,
    protocolHash: v44ProtocolHash,
  },
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const observeHash = sha256(`obs:${generationHash}`)
    const reconciliationId = sha256(`rec:${generationHash}`)
    const digest = sha256(`dig:${generationHash}`)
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
        ${digest}, ${digest}, ${reconciliationId}, ${digest}, ${digest}, ${activatedAt}
      )
    `
  })

const seedEvent = (seq: () => number, kind: 'ORDER' | 'FILL', accountId: string, key: string, at: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const eventId = sha256(`${accountId}:${kind}:${key}`)
    yield* sql`
      INSERT INTO public.broker_events (
        event_id, schema_version, content_hash, event_kind, broker,
        account_id, source_event_id, source_sequence, occurred_at, observed_at
      ) VALUES (
        ${eventId}, 'bayn.paper-broker-event.v1', ${sha256(`c:${eventId}`)}, ${kind}, ${Broker.Alpaca},
        ${accountId}, ${`${kind.toLowerCase()}:${key}`}, ${seq()}, ${at}, ${at}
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
        ${input.intentId}, ${input.symbol}, ${input.side}, ${input.orderType ?? 'LIMIT'}, 'DAY',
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
          ${notional.toString()}, ${notional.toString()}, ${eventId}, ${input.at}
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
  readonly sessionDate: string
  readonly strategyProtocolHash: string
  readonly executionOpenAt: string
  readonly executionCloseAt: string
  readonly submissionOpenAt: string
  readonly submissionCutoffAt: string
  readonly cycleCreatedAt: string
  readonly decisionDocument: Record<string, unknown>
  readonly decisionCreatedAt: string
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const hash = sha256(`meta:${input.cycleId}`)
    const snapshotId = sha256(`snap:${input.cycleId}`)
    const decisionHash = input.decisionDocument['contentHash']
    if (typeof decisionHash !== 'string') return yield* Effect.die('Decision document requires string contentHash')
    const warmupMs = Date.parse(input.submissionOpenAt) - Date.parse(input.executionOpenAt)
    const cutoffBeforeCloseMs = Date.parse(input.executionCloseAt) - Date.parse(input.submissionCutoffAt)
    const windowMs = Date.parse(input.submissionCutoffAt) - Date.parse(input.submissionOpenAt)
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
    yield* sql`
      INSERT INTO public.autonomous_cycles (
        cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
        strategy_protocol_hash, account_id, execution_policy_schema_version, execution_policy_hash,
        strategy_execution_model_hash, submission_window_ms, warmup_after_open_ms,
        submission_cutoff_before_close_ms, window_schema_version, execution_calendar_schema_version,
        execution_calendar_source, execution_calendar_hash, execution_session_date,
        submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
        snapshot_id, decision_hash, state, state_version, created_at, updated_at
      ) VALUES (
        ${input.cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4',
        'jev', ${hash}, ${input.strategyProtocolHash}, ${input.accountId},
        'bayn.autonomous-cycle-execution-policy.v3', ${hash}, ${hash},
        ${windowMs}, ${warmupMs}, ${cutoffBeforeCloseMs},
        'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
        'alpaca-v2-calendar', ${hash}, ${input.sessionDate}::date,
        ${input.submissionOpenAt}, ${input.executionOpenAt}, ${input.executionCloseAt},
        ${input.submissionCutoffAt}, ${snapshotId}, ${decisionHash}, 'ACTIVE', 2,
        ${input.cycleCreatedAt}, ${input.decisionCreatedAt}
      )
    `
    yield* sql`
      INSERT INTO public.autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
      VALUES (${input.cycleId}, 'bayn.paper-cycle-decision.v2', ${sql.json(input.decisionDocument)}, ${input.decisionCreatedAt})
    `
  })

const seedIntent = (input: {
  readonly intentId: string
  readonly accountId: string
  readonly clientOrderId: string
  readonly cycleId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly quantityAtoms?: string
  readonly limitPriceMicros: string
  readonly notionalLimitMicros?: string
  readonly protection: Record<string, unknown> | null
  readonly decisionHash: string
  readonly policyHash: string
  readonly authorityGenerationHash: string
  readonly createdAt: string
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
        ${input.symbol}, ${input.side}, 'LIMIT', 'DAY', ${qty}, ${notional}, ${input.limitPriceMicros},
        ${input.protection === null ? null : sql.json(input.protection)}, 'PLANNED',
        ${input.createdAt}, ${input.createdAt}, ${input.cycleId}, 'jev',
        ${input.decisionHash}, ${input.policyHash}, ${input.authorityGenerationHash}
      )
    `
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
  readonly intentId: string
  readonly symbol: string
  readonly quantityAtoms: string
  readonly setupNoul: number
  readonly stopNoul: number
  readonly obstructionNoul: number | null
  readonly protocolSchemaVersion?: string
  readonly protocolHash?: string
  readonly parameterHash?: string
  readonly omitIntentFromOrderedIds?: boolean
}) => {
  const proposalId = sha256(`prop:${input.cycleId}`)
  const batchId = sha256(`batch:${input.cycleId}`)
  const requestId = sha256(`req:${input.cycleId}`)
  const receiptHash = sha256(`rcpt:${input.cycleId}`)
  const jevRequestHash = sha256(`jreq:${input.cycleId}`)
  const policyHash = sha256(`pol:${input.cycleId}`)
  const decisionHash = sha256(`sd:${input.cycleId}`)
  const protocolSchemaVersion = input.protocolSchemaVersion ?? defaultJevProtocolDocument.schemaVersion
  const protocolHash = input.protocolHash ?? v44ProtocolHash
  const parameterHash = input.parameterHash ?? v44ParameterHash
  const answers: Record<string, unknown> = {
    equity_support_recovery_confirmed: { type: 'noul', noul: input.setupNoul },
    equity_support_recovery_stop_invalidates: { type: 'noul', noul: input.stopNoul },
    ...(input.obstructionNoul === null
      ? {}
      : { equity_support_recovery_target_obstructed: { type: 'noul', noul: input.obstructionNoul } }),
  }
  const material = {
    schemaVersion: 'bayn.paper-cycle-decision.v2',
    mode: 'PAPER',
    dispatchable: true,
    createdAt: `${input.sessionDate}T14:47:00.000Z`,
    bindings: {
      accountId: input.accountId,
      cycleId: input.cycleId,
      strategyName: 'jev',
      strategyProtocolHash: protocolHash,
      strategyDecisionHash: decisionHash,
      policyHash,
      authorityGenerationHash: input.authorityGenerationHash,
    },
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
          policyHash,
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
          candidates: [
            {
              symbol: input.symbol,
              status: 'RESOLVED',
              requestId,
              resolution: { status: 'RECORDED', requestId, receiptHash },
              receipt: {
                requestId,
                receiptHash,
                outcome: {
                  status: 'COMPLETED',
                  completion: {
                    handoff: {
                      disposition: {
                        status: 'READY',
                        jevRequestHash,
                        evaluation: {
                          proposals: [
                            {
                              proposalId,
                              symbol: input.symbol,
                              source: { setup: CalibrationSetup.SupportRecovery },
                              stopPriceMicros: '95000000',
                              stopLimitPriceMicros: '94000000',
                              profitLimitPriceMicros: '112000000',
                            },
                          ],
                        },
                      },
                    },
                    jev: {
                      status: 'RECEIVED',
                      inference: { requestHash: jevRequestHash, response: { answers } },
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
  }
  const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
  return { document: { ...material, contentHash }, contentHash, policyHash, decisionHash }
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

                const emptyRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                  'fixture-empty-account',
                  '2026-11-24',
                ])
                const empty = Result.getOrThrow(decodeJevCalibrationInventory(emptyRows[0]?.inventory))
                expect(empty.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
                expect(empty.runtime.currentUser).toBe('bayn_audit_ro')
                expect(empty.feeCoverage.sessionCashFeeStatus).toBe(CalibrationCashFeeStatus.UnknownNoFeeRows)
                expect(empty.feeCoverage.postedCashFeeSignedMicros).toBeNull()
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
          expect(validEmpty.runtime.transactionReadOnly).toBe('on')
        }),
        testLayer(),
      ),
    )
  }, 30_000)

  test('proves exact v44 long and short compiled fixture decisions, structuralSupport, native target/stop, and account-level fee coverage as bayn_audit_ro', async () => {
    const rollback = Symbol('discard compiled v44 fixture')
    const runCompiledCase = (input: {
      readonly accountId: string
      readonly authorityVersion: number
      readonly short: boolean
      readonly withFees: boolean
    }) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const query = yield* readCalibrationInventorySql
        const doc = yield* makePersistenceDocumentFixture(input.accountId, input.authorityVersion, input.short)
        const target = doc.targetPlan.intentTargets[0]
        const intentId = doc.orderedIntentIds[0]
        const session = doc.executionSession
        if (
          target === undefined ||
          intentId === undefined ||
          session === undefined ||
          doc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
        ) {
          return yield* Effect.die('Compiled fixture did not produce a v7 entry decision')
        }
        const plan = doc.strategyDecision.exitPolicy.plans[target.symbol]
        const risk = doc.deltaRisk[0]
        if (plan === undefined || risk === undefined) return yield* Effect.die('Missing exit plan or risk terms')
        const expectedSupport = expectedStructuralSupportFromDocument(doc, target.symbol)
        const sessionDate = doc.strategyDecision.sessionDate
        const entrySide = input.short ? OrderSide.Sell : OrderSide.Buy
        const exitSide = input.short ? OrderSide.Buy : OrderSide.Sell
        const realizedPnlMicros = input.short ? '-2100000' : '4200000'

        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const seq = makeSeq()
              yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
              yield* seedGeneration(
                input.accountId,
                doc.bindings.authorityGenerationHash,
                input.authorityVersion,
                session.executionSession.openAt,
              )
              yield* seedCycleAndDecision({
                cycleId: doc.bindings.cycleId,
                accountId: input.accountId,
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
              const parentClientId = `v44-${input.short ? 'short' : 'long'}-parent`
              yield* seedIntent({
                intentId,
                accountId: input.accountId,
                clientOrderId: parentClientId,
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
                tag: `v44-${input.short ? 'short' : 'long'}-parent`,
                clientOrderId: parentClientId,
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
                tag: `v44-${input.short ? 'short-stop' : 'long-tp'}`,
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
                  'fee-crypto-ignored',
                  sessionDate,
                  '-999000',
                  '2026-09-04T21:10:00.000Z',
                  '2026-09-04T21:11:00.000Z',
                  true,
                )
              }
              yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
              yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
              yield* createAuditRole
              yield* sql`SET LOCAL ROLE bayn_audit_ro`

              const rows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [input.accountId, sessionDate])
              const inv = Result.getOrThrow(decodeJevCalibrationInventory(rows[0]?.inventory))
              expect(inv.status).toBe(CalibrationInventoryStatus.Measured)
              expect(inv.stageCounts).toMatchObject({
                sessionCycles: 1,
                observedParentFillEntries: 1,
                exactV44ProofEntries: 1,
                v44WithSelectedStructuralSupport: 1,
                v44NativeTargetEntries: input.short ? 0 : 1,
                v44NativeStopEntries: input.short ? 1 : 0,
                calibrationReadyNativeTargetEntries: input.short ? 0 : 1,
                calibrationReadyNativeStopEntries: input.short ? 1 : 0,
                v44WithSessionPostedCashFees: input.withFees ? 1 : 0,
                v44WithUnknownOrIncompleteFeeCoverage: input.withFees ? 0 : 1,
              })
              expect(inv.feeCoverage).toMatchObject({
                sessionCashFeeStatus: input.withFees
                  ? CalibrationCashFeeStatus.PostedAccountLevel
                  : CalibrationCashFeeStatus.UnknownNoFeeRows,
                observedCashFeeRows: input.withFees ? 1 : 0,
                postedCashFeeSignedMicros: input.withFees ? '-250000' : null,
                v44VerifiedDirectParentFeeMicros: input.short ? '10000' : '0',
                v44VerifiedDirectClosingFeeMicros: input.short ? '0' : '15000',
              })
              expect(inv.entries).toHaveLength(1)
              expect(inv.entries[0]).toMatchObject({
                entryIntentId: intentId,
                parentBrokerOrderId: parentOrderId,
                exactV44Proof: true,
                v44ProofFailureReasons: [],
                nativeOutcome: input.short
                  ? CalibrationNativeOutcome.NativeStop
                  : CalibrationNativeOutcome.NativeTarget,
                openingPrecedesFills: true,
                parentPrecedesClosingFills: true,
                realizedPnlMicros,
              })
              expect(inv.entries[0]?.selectedStructuralSupport).toBeCloseTo(expectedSupport, 10)
              return yield* Effect.fail(rollback)
            }),
          )
          .pipe(Effect.flip)
        expect(result).toBe(rollback)
      })

    await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          yield* postgresMigrations
          yield* runCompiledCase({
            accountId: 'fixture-jev-v44-compiled-long',
            authorityVersion: 1,
            short: false,
            withFees: true,
          })
          yield* runCompiledCase({
            accountId: 'fixture-jev-v44-compiled-short',
            authorityVersion: 3,
            short: true,
            withFees: false,
          })
        }),
        testLayer(),
      ),
    )
  }, 30_000)

  test('enforces protocol/account/date isolation, parent and authority-generation identity, unknown semantics, clock invariants, and indexed lookup', async () => {
    const rollback = Symbol('discard regression suite fixture')
    const acct = 'acct-primary'
    const sessionDate = '2026-11-24'
    const openAt = '2026-11-24T14:30:00.000Z'
    const closeAt = '2026-11-24T21:00:00.000Z'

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
                const genA = sha256('gen-v44-a')
                const genB = sha256('gen-v44-b')
                const genV43 = sha256('gen-v43')
                const genOther = sha256('gen-other-acct')
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`

                yield* seedGeneration(acct, genA, 1, openAt)
                yield* seedGeneration(acct, genB, 3, openAt)
                yield* seedGeneration(acct, genV43, 5, openAt, {
                  schemaVersion: retainedJevProtocolV43Document.schemaVersion,
                  parameterHash: v43ParameterHash,
                  protocolHash: v43ProtocolHash,
                })
                yield* seedGeneration('acct-other', genOther, 7, openAt)

                const seedEntry = (input: {
                  readonly tag: string
                  readonly accountId?: string
                  readonly date?: string
                  readonly gen: string
                  readonly symbol: string
                  readonly qty?: string
                  readonly bracket?: boolean
                  readonly noul?: readonly [number, number, number | null]
                  readonly at: string
                  readonly protocol?: {
                    readonly schemaVersion: string
                    readonly parameterHash: string
                    readonly protocolHash: string
                  }
                  readonly omitReceipt?: boolean
                  readonly omitIntent?: boolean
                }) =>
                  Effect.gen(function* () {
                    const accountId = input.accountId ?? acct
                    const date = input.date ?? sessionDate
                    const cycleId = sha256(`c:${input.tag}`)
                    const intentId = sha256(`i:${input.tag}`)
                    const qty = input.qty ?? '1000000000'
                    const [setupNoul, stopNoul, obstructionNoul] = input.noul ?? [0.85, 0.8, 0.15]
                    const dec = makeSyntheticDecision({
                      cycleId,
                      accountId,
                      sessionDate: date,
                      authorityGenerationHash: input.gen,
                      intentId,
                      symbol: input.symbol,
                      quantityAtoms: qty,
                      setupNoul,
                      stopNoul,
                      obstructionNoul,
                      ...(input.protocol === undefined
                        ? {}
                        : {
                            protocolSchemaVersion: input.protocol.schemaVersion,
                            parameterHash: input.protocol.parameterHash,
                            protocolHash: input.protocol.protocolHash,
                          }),
                      ...(input.omitIntent === undefined ? {} : { omitIntentFromOrderedIds: input.omitIntent }),
                    })
                    yield* seedCycleAndDecision({
                      cycleId,
                      accountId,
                      sessionDate: date,
                      strategyProtocolHash: input.protocol?.protocolHash ?? v44ProtocolHash,
                      executionOpenAt: `${date}T14:30:00.000Z`,
                      executionCloseAt: `${date}T21:00:00.000Z`,
                      submissionOpenAt: `${date}T14:40:00.000Z`,
                      submissionCutoffAt: `${date}T20:40:00.000Z`,
                      cycleCreatedAt: `${date}T14:44:00.000Z`,
                      decisionDocument: dec.document,
                      decisionCreatedAt: `${date}T14:47:00.000Z`,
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
                      createdAt: `${date}T14:47:00.000Z`,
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
                      feeMicros: '1000',
                      at: input.at,
                      ...(input.omitReceipt === undefined ? {} : { omitReceipt: input.omitReceipt }),
                    })
                    return { cycleId, intentId, parentOrderId, dec }
                  })

                // E1: Valid v44 Bracket NATIVE_TARGET (NVDA, genA)
                const e1 = yield* seedEntry({
                  tag: 'e1',
                  gen: genA,
                  symbol: 'NVDA',
                  noul: [0.88, 0.82, 0.25],
                  at: '2026-11-24T15:00:00.000000000Z',
                })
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

                // E2: Same symbol NVDA & same date, different parent & generation genB, no exit -> UNKNOWN_NO_OBSERVED_EXIT
                const e2 = yield* seedEntry({
                  tag: 'e2',
                  gen: genB,
                  symbol: 'NVDA',
                  at: '2026-11-24T15:05:00.000000000Z',
                })

                // E3: Standalone OCO NATIVE_TARGET (MSFT, genA) — OCO exit intent not counted as entry root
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
                  policyHash: e3.dec.policyHash,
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
                  policyHash: e4.dec.policyHash,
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
                  realizedPnlMicros: '1000000',
                  at: '2026-11-24T19:05:00.000000000Z',
                })

                // E5: Partial exit (1 of 2 shares, META) -> UNKNOWN_MIXED_OR_PARTIAL_EXIT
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
                  realizedPnlMicros: '12000000',
                  at: '2026-11-24T16:20:00.000000000Z',
                })

                // E6: Missing obstruction noul (AMZN) closed by native stop -> exactV44Proof=true, support=null, NATIVE_STOP
                const e6 = yield* seedEntry({
                  tag: 'e6',
                  gen: genA,
                  symbol: 'AMZN',
                  noul: [0.85, 0.8, null],
                  at: '2026-11-24T15:25:00.000000000Z',
                })
                yield* seedOrderAndFill(seq, {
                  accountId: acct,
                  tag: 'e6-stop',
                  intentId: e6.intentId,
                  symbol: 'AMZN',
                  side: OrderSide.Sell,
                  orderType: 'STOP_LIMIT',
                  limitPriceMicros: '94000000',
                  stopPriceMicros: '95000000',
                  priceAtoms: '94500000000',
                  parentBrokerOrderId: e6.parentOrderId,
                  realizedPnlMicros: '-5500000',
                  at: '2026-11-24T16:25:00.000000000Z',
                })

                // E7: Non-v44 (v43) protocol on GOOG -> shadow decision must NOT be probed
                const e7 = yield* seedEntry({
                  tag: 'e7',
                  gen: genV43,
                  symbol: 'GOOG',
                  protocol: {
                    schemaVersion: retainedJevProtocolV43Document.schemaVersion,
                    parameterHash: v43ParameterHash,
                    protocolHash: v43ProtocolHash,
                  },
                  at: '2026-11-24T15:30:00.000000000Z',
                })

                // E8: V44 generation with intent omitted from orderedIntentIds (AMD)
                const e8 = yield* seedEntry({
                  tag: 'e8',
                  gen: genA,
                  symbol: 'AMD',
                  omitIntent: true,
                  at: '2026-11-24T15:35:00.000000000Z',
                })

                // E9: Opening-after-fill clock violation (NFLX, fill at 14:25 precedes 14:30 open & 14:47 decision)
                const e9 = yield* seedEntry({
                  tag: 'e9',
                  gen: genA,
                  symbol: 'NFLX',
                  at: '2026-11-24T14:25:00.000000000Z',
                })

                // E10: Closing fill precedes parent fill (AVGO)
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
                  parentBrokerOrderId: e10.parentOrderId,
                  at: '2026-11-24T15:39:00.000000000Z',
                })

                // E11: Unaccounted parent fill missing accounting_receipts (TSLA)
                const e11 = yield* seedEntry({
                  tag: 'e11',
                  gen: genA,
                  symbol: 'TSLA',
                  omitReceipt: true,
                  at: '2026-11-24T15:45:00.000000000Z',
                })

                // E12: Cross-generation exit (CRM genA closed by genB OCO intent) -> UNKNOWN_INVALID_CLOCK_OR_PARENT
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
                  policyHash: e12.dec.policyHash,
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
                  at: '2026-11-24T16:50:00.000000000Z',
                })

                // E13: Ambiguous broker order role (ORCL child changes STOP_LIMIT -> LIMIT)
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
                  parentBrokerOrderId: e13.parentOrderId,
                  at: '2026-11-24T16:55:00.000000000Z',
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
                expect(inv.entries).toHaveLength(13)
                expect(inv.stageCounts).toEqual({
                  sessionCycles: 13,
                  sessionJevStrategyCycles: 13,
                  sessionExactV44ProtocolCycles: 12,
                  observedParentFillEntries: 13,
                  observedParentFillCount: 13,
                  accountedParentFillEntries: 12,
                  openingBeforeFillEntries: 11,
                  openingAfterFillViolationEntries: 2,
                  exactV44GenerationEntries: 12,
                  shadowDecisionsJoined: 12,
                  exactV44ProofEntries: 9,
                  nonV44OrUnprovenEntries: 4,
                  v44WithSelectedStructuralSupport: 8,
                  v44WithMissingStructuralSupport: 1,
                  v44NativeTargetEntries: 2,
                  v44NativeStopEntries: 1,
                  v44NativeOutcomeUnknownEntries: 6,
                  v44UnknownApplicationExitEntries: 1,
                  v44UnknownMixedOrPartialEntries: 1,
                  v44UnknownNoObservedExitEntries: 1,
                  v44UnknownInvalidOrUnverifiedEntries: 3,
                  calibrationReadyNativeTargetEntries: 2,
                  calibrationReadyNativeStopEntries: 0,
                  calibrationReadyNativeOutcomeUnknownEntries: 6,
                  v44VerifiedDirectFillFeeEntries: 9,
                  v44UnverifiedDirectFillFeeEntries: 0,
                  v44WithSessionPostedCashFees: 0,
                  v44WithUnknownOrIncompleteFeeCoverage: 9,
                })
                expect(inv.feeCoverage).toMatchObject({
                  sessionCashFeeStatus: CalibrationCashFeeStatus.PartialUnposted,
                  observedCashFeeRows: 1,
                  postedCashFeeRows: 0,
                  unpostedCashFeeRows: 1,
                  postedCashFeeSignedMicros: null,
                  v44VerifiedDirectParentFeeMicros: '9000',
                  v44VerifiedDirectClosingFeeMicros: '2500',
                })

                const byIntent = new Map(inv.entries.map((entry) => [entry.entryIntentId, entry]))
                expect(byIntent.get(e1.intentId)).toMatchObject({
                  exactV44Proof: true,
                  selectedStructuralSupport: 0.75,
                  nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                  realizedPnlMicros: '12500000',
                })
                expect(byIntent.get(e2.intentId)).toMatchObject({
                  authorityGenerationHash: genB,
                  exactV44Proof: true,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownNoObservedExit,
                  realizedPnlMicros: null,
                })
                expect(byIntent.get(e3.intentId)?.nativeOutcome).toBe(CalibrationNativeOutcome.NativeTarget)
                expect(byIntent.get(e4.intentId)?.nativeOutcomeDetail).toBe(
                  CalibrationNativeOutcomeDetail.UnknownApplicationExit,
                )
                expect(byIntent.get(e5.intentId)).toMatchObject({
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
                  realizedPnlMicros: null,
                })
                expect(byIntent.get(e6.intentId)).toMatchObject({
                  exactV44Proof: true,
                  selectedStructuralSupport: null,
                  nativeOutcome: CalibrationNativeOutcome.NativeStop,
                })
                expect(byIntent.get(e7.intentId)).toMatchObject({
                  exactV44Proof: false,
                  v44ProofFailureReasons: [CalibrationV44FailureReason.NonV44AuthorityGeneration],
                })
                expect(byIntent.get(e8.intentId)).toMatchObject({
                  exactV44Proof: false,
                  v44ProofFailureReasons: [CalibrationV44FailureReason.IntentNotBoundInDecision],
                })
                expect(byIntent.get(e9.intentId)).toMatchObject({
                  exactV44Proof: false,
                  openingPrecedesFills: false,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e9.intentId)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.OpeningTimeAfterFill,
                )
                expect(byIntent.get(e9.intentId)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.DecisionClockAfterFill,
                )
                expect(byIntent.get(e10.intentId)).toMatchObject({
                  parentPrecedesClosingFills: false,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e11.intentId)).toMatchObject({
                  exactV44Proof: false,
                  parentAccountedWithReceipt: false,
                  directParentFeeMicros: null,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e12.intentId)?.nativeOutcomeDetail).toBe(
                  CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                )
                expect(byIntent.get(e13.intentId)?.nativeOutcomeDetail).toBe(
                  CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                )
                expect(inv.cohortsByAuthorityGeneration).toHaveLength(3)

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
                expect(shadowScan?.['Actual Loops']).toBe(12)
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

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

const createSequence = () => {
  let next = 0
  return () => ++next
}

const seedAuthorityGeneration = (input: {
  readonly accountId: string
  readonly generationHash: string
  readonly authorityVersion: number
  readonly strategyName: string
  readonly parameterSchemaVersion: string
  readonly behaviorHash: string
  readonly parameterHash: string
  readonly protocolHash: string
  readonly activatedAt: string
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const observeHash = sha256(`observe:${input.generationHash}`)
    const reconciliationId = sha256(`reconcile:${input.generationHash}`)
    const digest = sha256(`digest:${input.generationHash}`)
    yield* sql`
      INSERT INTO public.reconciliations (
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at
      ) VALUES (
        ${reconciliationId}, 'bayn.paper-reconciliation.v1', ${input.accountId},
        ${digest}, ${digest}, ${digest}, 'EXACT', '[]', ${input.activatedAt}
      )
    `
    yield* sql`
      INSERT INTO public.authority_generations (
        generation_hash, schema_version, maximum, authority_version, activated_at
      ) VALUES (
        ${observeHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', ${input.authorityVersion}, ${input.activatedAt}
      )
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
        ${input.generationHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
        ${observeHash}, 'PAPER', ${input.authorityVersion + 1}, ${digest.slice(0, 40)},
        'registry.example/bayn', ${`sha256:${digest}`},
        ${input.strategyName}, ${input.behaviorHash}, ${input.parameterHash},
        ${input.parameterSchemaVersion}, ${input.protocolHash}, ${input.accountId},
        'bayn.broker-identity.v2', ${digest}, 'alpaca', 'sandbox',
        ${digest}, ${digest}, ${reconciliationId}, ${digest}, ${digest}, ${input.activatedAt}
      )
    `
  })

const seedBrokerEvent = (
  nextSequence: () => number,
  input: {
    readonly kind: 'ORDER' | 'FILL'
    readonly accountId: string
    readonly key: string
    readonly occurredAt: string
    readonly observedAt?: string
  },
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const eventId = sha256(`${input.accountId}:${input.kind}:${input.key}`)
    const contentHash = sha256(`content:${eventId}`)
    const observedAt = input.observedAt ?? input.occurredAt
    yield* sql`
      INSERT INTO public.broker_events (
        event_id, schema_version, content_hash, event_kind, broker,
        account_id, source_event_id, source_sequence, occurred_at, observed_at
      ) VALUES (
        ${eventId}, 'bayn.paper-broker-event.v1', ${contentHash}, ${input.kind}, ${Broker.Alpaca},
        ${input.accountId}, ${`${input.kind.toLowerCase()}:${input.key}`}, ${nextSequence()},
        ${input.occurredAt}, ${observedAt}
      )
    `
    return eventId
  })

const seedOrderRow = (
  nextSequence: () => number,
  input: {
    readonly accountId: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly intentId: string | null
    readonly symbol: string
    readonly side: OrderSide
    readonly orderType: 'LIMIT' | 'STOP_LIMIT'
    readonly quantityAtoms: string
    readonly filledQuantityAtoms: string
    readonly limitPriceMicros: string | null
    readonly stopPriceMicros: string | null
    readonly parentBrokerOrderId: string | null
    readonly status: OrderStatus
    readonly timestamp: string
    readonly observedAt?: string
    readonly keySuffix?: string
  },
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const eventId = yield* seedBrokerEvent(nextSequence, {
      kind: 'ORDER',
      accountId: input.accountId,
      key: `${input.brokerOrderId}:${input.timestamp}`,
      occurredAt: input.timestamp,
      ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
    })
    yield* sql`
      INSERT INTO public.orders (
        event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
        symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
        limit_price_micros, stop_price_micros, parent_broker_order_id, status, broker_updated_at
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.order.v3', ${input.brokerOrderId}, ${input.clientOrderId},
        ${input.intentId}, ${input.symbol}, ${input.side}, ${input.orderType}, 'DAY',
        ${input.quantityAtoms}, ${input.filledQuantityAtoms},
        ${input.limitPriceMicros}, ${input.stopPriceMicros}, ${input.parentBrokerOrderId},
        ${input.status}, ${input.timestamp}
      )
    `
    return eventId
  })

const seedFillRow = (
  nextSequence: () => number,
  input: {
    readonly accountId: string
    readonly fillId: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly intentId: string | null
    readonly symbol: string
    readonly side: OrderSide
    readonly quantityAtoms: string
    readonly priceAtoms: string
    readonly feeMicros: string
    readonly timestamp: string
    readonly observedAt?: string
    readonly accounted?: boolean
    readonly omitReceipt?: boolean
    readonly shortPosition?: boolean
    readonly realizedPnlMicros?: string
    readonly receiptRecordedAt?: string
  },
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const eventId = yield* seedBrokerEvent(nextSequence, {
      kind: 'FILL',
      accountId: input.accountId,
      key: input.fillId,
      occurredAt: input.timestamp,
      ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
    })
    yield* sql`
      INSERT INTO public.fills (
        event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
        intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.fill.v2', ${input.fillId}, ${input.brokerOrderId},
        ${input.clientOrderId}, ${input.intentId}, ${input.symbol}, ${input.side},
        ${input.quantityAtoms}, ${input.priceAtoms}, ${input.feeMicros}, ${input.timestamp}
      )
    `
    if (input.accounted !== false) {
      const notional = (BigInt(input.quantityAtoms) * BigInt(input.priceAtoms)) / 1_000_000_000_000n
      const fee = BigInt(input.feeMicros)
      const realizedPnl = BigInt(input.realizedPnlMicros ?? '0')
      const isShort = input.shortPosition === true
      const schemaVersion = isShort ? 'bayn.equity-short-accounting-transaction.v1' : 'bayn.accounting-transaction.v2'
      const quantityDelta = input.side === OrderSide.Buy ? input.quantityAtoms : `-${input.quantityAtoms}`
      const costBasis = isShort
        ? input.side === OrderSide.Sell
          ? notional
          : notional + realizedPnl
        : input.side === OrderSide.Buy
          ? notional
          : notional - realizedPnl
      const costBasisDelta = input.side === OrderSide.Buy ? costBasis : -costBasis
      const cashDelta = input.side === OrderSide.Buy ? -(notional + fee) : notional - fee
      yield* sql`
        INSERT INTO public.accounting_transactions (
          transaction_id, schema_version, broker_event_id, intent_id, account_id,
          symbol, side, quantity_atoms, price_atoms, notional_micros, fee_micros,
          cost_basis_micros, realized_pnl_micros, quantity_delta_atoms, cost_basis_delta_micros,
          cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
        ) VALUES (
          ${eventId}, ${schemaVersion}, ${eventId}, ${input.intentId}, ${input.accountId},
          ${input.symbol}, ${input.side}, ${input.quantityAtoms}, ${input.priceAtoms},
          ${notional.toString()}, ${input.feeMicros}, ${costBasis.toString()}, ${realizedPnl.toString()},
          ${quantityDelta}, ${costBasisDelta.toString()}, ${cashDelta.toString()},
          ${eventId}, ${eventId}, ${input.timestamp}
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
            1, 1, ARRAY[1, 2]::numeric[], ARRAY[${nextSequence()}]::numeric[],
            ${notional.toString()}, ${notional.toString()}, ${eventId},
            ${input.receiptRecordedAt ?? input.timestamp}
          )
        `
      }
    }
    return eventId
  })

const seedFeeRow = (input: {
  readonly accountId: string
  readonly activityId: string
  readonly feeDate: string
  readonly netAmountMicros: string
  readonly firstObservedAt: string
  readonly postedAt: string | null
  readonly cryptoCashFee?: boolean
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const hash = sha256(`fee:${input.accountId}:${input.activityId}`)
    const data = {
      accountId: input.accountId,
      activityId: input.activityId,
      date: input.feeDate,
      netAmountMicros: input.netAmountMicros,
      ...(input.cryptoCashFee === true ? { cryptoCashFee: true } : {}),
    }
    const readEvidence = {
      requestId: `fee-${input.activityId}`,
      status: 200,
      contentHash: hash,
      observedAt: input.firstObservedAt,
    }
    yield* sql`
      INSERT INTO public.broker_fee_accounting (
        account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
        content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger,
        first_observed_at, posted_at
      ) VALUES (
        ${input.accountId}, ${input.activityId}, ${input.feeDate}::date, ${input.netAmountMicros},
        ${sql.json(data)}, ${sql.json(readEvidence)}, ${hash}, ${hash}, 1, 1,
        ${input.firstObservedAt}, ${input.postedAt}
      )
    `
  })

const makeSyntheticV44DecisionDocument = (input: {
  readonly cycleId: string
  readonly accountId: string
  readonly sessionDate: string
  readonly authorityGenerationHash: string
  readonly intentId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly quantityAtoms: string
  readonly setup: CalibrationSetup
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
  readonly setupNoul: number
  readonly stopNoul: number
  readonly obstructionNoul: number | null
  readonly observedAt: string
  readonly decidedAt: string
  readonly createdAt: string
  readonly protocolSchemaVersion?: string
  readonly protocolHash?: string
  readonly parameterHash?: string
  readonly omitIntentFromOrderedIds?: boolean
}) => {
  const proposalId = sha256(`proposal:${input.cycleId}:${input.symbol}`)
  const batchId = sha256(`batch:${input.cycleId}`)
  const requestId = sha256(`req:${input.cycleId}:${input.symbol}`)
  const receiptHash = sha256(`rcpt:${input.cycleId}:${input.symbol}`)
  const jevRequestHash = sha256(`jevreq:${input.cycleId}:${input.symbol}`)
  const policyHash = sha256(`policy:${input.cycleId}`)
  const decisionHash = sha256(`strat:${input.cycleId}`)
  const protocolSchemaVersion = input.protocolSchemaVersion ?? defaultJevProtocolDocument.schemaVersion
  const protocolHash = input.protocolHash ?? v44ProtocolHash
  const parameterHash = input.parameterHash ?? v44ParameterHash
  const slug = input.setup.toLowerCase()
  const prefix = input.symbol.includes('/') ? 'crypto' : 'equity'
  const answers: Record<string, unknown> = {
    [`${prefix}_${slug}_confirmed`]: { type: 'noul', noul: input.setupNoul },
    [`${prefix}_${slug}_stop_invalidates`]: { type: 'noul', noul: input.stopNoul },
  }
  if (input.obstructionNoul !== null) {
    answers[`${prefix}_${slug}_target_obstructed`] = { type: 'noul', noul: input.obstructionNoul }
  }
  const plan =
    input.side === OrderSide.Buy
      ? {
          schemaVersion: 'bayn.jev-funded-exit-plan.v4',
          acquisitionCostMicros: '100000000',
          estimatedTargetNetMicros: '112000000',
          estimatedStopNetMicros: '94000000',
          levels: {
            symbol: input.symbol,
            proposalId,
            stopPriceMicros: input.stopPriceMicros,
            stopLimitPriceMicros: input.stopLimitPriceMicros,
            profitLimitPriceMicros: input.profitLimitPriceMicros,
            source: { setup: input.setup },
          },
        }
      : {
          schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
          estimatedTargetPnlMicros: '10000000',
          estimatedStopPnlMicros: '-5000000',
          levels: {
            symbol: input.symbol,
            proposalId,
            stopPriceMicros: input.stopPriceMicros,
            stopLimitPriceMicros: input.stopLimitPriceMicros,
            profitLimitPriceMicros: input.profitLimitPriceMicros,
            source: { setup: input.setup },
          },
        }
  const material = {
    schemaVersion: 'bayn.paper-cycle-decision.v2',
    mode: 'PAPER',
    dispatchable: true,
    createdAt: input.createdAt,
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
          side: input.side,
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
      observedAt: input.observedAt,
      decidedAt: input.decidedAt,
      selectedSymbols: [input.symbol],
      exitPolicy: {
        plans: {
          [input.symbol]: plan,
        },
      },
      evidence: {
        observation: {
          schemaVersion: 'bayn.jev-observation.v1',
          cycleId: input.cycleId,
          authorityGenerationHash: input.authorityGenerationHash,
          portfolio: {
            purpose: 'ENTRY',
            brokerState: { account: { accountId: input.accountId } },
          },
          protocol: { schemaVersion: protocolSchemaVersion },
        },
        batchPlan: {
          schemaVersion: 'bayn.jev-batch-plan.v8',
          cycleId: input.cycleId,
          authorityGenerationHash: input.authorityGenerationHash,
          protocolHash: parameterHash,
          batchId,
          candidates: [
            {
              symbol: input.symbol,
              status: 'REQUESTED',
              request: { requestId },
            },
          ],
        },
        batchResult: {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId,
          candidates: [
            {
              symbol: input.symbol,
              status: 'RESOLVED',
              requestId,
              resolution: {
                status: 'RECORDED',
                requestId,
                receiptHash,
              },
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
                              source: { setup: input.setup },
                              stopPriceMicros: input.stopPriceMicros,
                              stopLimitPriceMicros: input.stopLimitPriceMicros,
                              profitLimitPriceMicros: input.profitLimitPriceMicros,
                            },
                          ],
                        },
                      },
                    },
                    jev: {
                      status: 'RECEIVED',
                      inference: {
                        requestHash: jevRequestHash,
                        response: { answers },
                      },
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
  return {
    document: { ...material, contentHash },
    contentHash,
    policyHash,
    decisionHash,
    proposalId,
  }
}

const seedCycleAndShadowDecision = (input: {
  readonly cycleId: string
  readonly accountId: string
  readonly sessionDate: string
  readonly strategyName: string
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
    const hash = sha256(`cycle-meta:${input.cycleId}`)
    const snapshotId = sha256(`snapshot:${input.cycleId}`)
    const decisionHash = input.decisionDocument['contentHash']
    if (typeof decisionHash !== 'string') return yield* Effect.die('Decision document requires string contentHash')
    const warmupAfterOpenMs = Date.parse(input.submissionOpenAt) - Date.parse(input.executionOpenAt)
    const submissionCutoffBeforeCloseMs = Date.parse(input.executionCloseAt) - Date.parse(input.submissionCutoffAt)
    const submissionWindowMs = Date.parse(input.submissionCutoffAt) - Date.parse(input.submissionOpenAt)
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
        ${input.strategyName}, ${hash}, ${input.strategyProtocolHash}, ${input.accountId},
        'bayn.autonomous-cycle-execution-policy.v3', ${hash}, ${hash},
        ${submissionWindowMs}, ${warmupAfterOpenMs}, ${submissionCutoffBeforeCloseMs},
        'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
        'alpaca-v2-calendar', ${hash}, ${input.sessionDate}::date,
        ${input.submissionOpenAt}, ${input.executionOpenAt}, ${input.executionCloseAt},
        ${input.submissionCutoffAt}, ${snapshotId}, ${decisionHash}, 'ACTIVE', 2,
        ${input.cycleCreatedAt}, ${input.decisionCreatedAt}
      )
    `
    yield* sql`
      INSERT INTO public.autonomous_cycle_shadow_decisions (
        cycle_id, schema_version, document, created_at
      ) VALUES (
        ${input.cycleId}, 'bayn.paper-cycle-decision.v2', ${sql.json(input.decisionDocument)},
        ${input.decisionCreatedAt}
      )
    `
  })

const seedIntentRow = (input: {
  readonly intentId: string
  readonly accountId: string
  readonly clientOrderId: string
  readonly cycleId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly orderType?: 'LIMIT' | 'STOP_LIMIT'
  readonly quantityAtoms: string
  readonly notionalLimitMicros: string
  readonly limitPriceMicros: string
  readonly protection: Record<string, unknown> | null
  readonly decisionHash: string
  readonly policyHash: string
  readonly authorityGenerationHash: string
  readonly createdAt: string
  readonly submitStartedAt?: string
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* sql`
      INSERT INTO public.intents (
        intent_id, schema_version, account_id, client_order_id, symbol, side,
        order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros,
        protection, state, created_at, updated_at, cycle_id, strategy_name,
        decision_hash, policy_hash, authority_generation_hash
      ) VALUES (
        ${input.intentId}, 'bayn.execution-intent.v5', ${input.accountId}, ${input.clientOrderId},
        ${input.symbol}, ${input.side}, ${input.orderType ?? 'LIMIT'}, 'DAY',
        ${input.quantityAtoms}, ${input.notionalLimitMicros}, ${input.limitPriceMicros},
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

const expectedStructuralSupportFromDocument = (doc: ExecutionDecisionDocument, symbol: string): number => {
  const strategyDecision = doc.strategyDecision
  if (strategyDecision === undefined || strategyDecision.schemaVersion !== 'bayn.jev-entry-target.v7') {
    throw new Error('Expected a v7 Jev entry target decision')
  }
  const plan = strategyDecision.exitPolicy.plans[symbol]
  if (plan === undefined) throw new Error(`Missing exit plan for ${symbol}`)
  const slug = plan.levels.source.setup.toLowerCase()
  const prefix = symbol.includes('/') ? 'crypto' : 'equity'
  const candidate = strategyDecision.evidence.batchResult.candidates.find((item) => item.symbol === symbol)
  if (
    candidate?.status !== 'RESOLVED' ||
    candidate.receipt?.outcome.status !== 'COMPLETED' ||
    candidate.receipt.outcome.completion.jev.status !== 'RECEIVED'
  ) {
    throw new Error(`Missing completed batch result for ${symbol}`)
  }
  const answers = candidate.receipt.outcome.completion.jev.inference.response.answers
  const readNoul = (question: string): number => {
    const answer = answers[question]
    if (answer?.type !== 'noul') throw new Error(`Missing noul answer for ${question}`)
    return answer.noul
  }
  return Math.min(
    readNoul(`${prefix}_${slug}_confirmed`),
    readNoul(`${prefix}_${slug}_stop_invalidates`),
    1 - readNoul(`${prefix}_${slug}_target_obstructed`),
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

                // Verify every public.* relation referenced by calibration-inventory.sql is already in the allowlist.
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
                const ungranted = referenced.map((row) => row.relation).filter((relation) => !allowlist.has(relation))
                expect(ungranted).toEqual([])
                expect(referenced.map((row) => row.relation)).toContain('public.autonomous_cycles')
                expect(referenced.map((row) => row.relation)).toContain('public.autonomous_cycle_shadow_decisions')
                expect(referenced.map((row) => row.relation)).toContain('public.broker_fee_accounting_evidence')

                // Empty development session returns UNMEASURED_NO_FILLED_ENTRIES and UNKNOWN fee status.
                const emptyRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                  'fixture-empty-account',
                  '2026-11-24',
                ])
                expect(emptyRows).toHaveLength(1)
                const emptyInventory = Result.getOrThrow(decodeJevCalibrationInventory(emptyRows[0]?.inventory))
                expect(emptyInventory.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
                expect(emptyInventory.runtime.currentUser).toBe('bayn_audit_ro')
                expect(emptyInventory.stageCounts.observedParentFillEntries).toBe(0)
                expect(emptyInventory.feeCoverage.sessionCashFeeStatus).toBe(CalibrationCashFeeStatus.UnknownNoFeeRows)
                expect(emptyInventory.feeCoverage.postedCashFeeSignedMicros).toBeNull()
                expect(emptyInventory.entries).toEqual([])

                // SQL itself also fails closed on Dec 7 and Dec 8 dates even if invoked directly without the wrapper.
                for (const excludedDate of ['2026-12-07', '2026-12-08']) {
                  const blockedRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                    'fixture-empty-account',
                    excludedDate,
                  ])
                  const blockedInventory = Result.getOrThrow(decodeJevCalibrationInventory(blockedRows[0]?.inventory))
                  expect(blockedInventory.status).toBe(CalibrationInventoryStatus.InvalidScope)
                  expect(blockedInventory.accountBindingHash).toBeNull()
                  expect(blockedInventory.sessionStartAtUtc).toBeNull()
                  expect(blockedInventory.sessionEndAtExclusiveUtc).toBeNull()
                  expect(blockedInventory.entries).toEqual([])
                }

                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(result).toBe(rollback)

          // Wrapper API fails closed before querying Postgres on Dec 7-8 and runs READ ONLY on valid dates.
          const rejectedDec7 = yield* readJevCalibrationInventory(sql, {
            accountId: 'fixture-empty-account',
            sessionDate: '2026-12-07',
          }).pipe(Effect.result)
          expect(rejectedDec7).toMatchObject({ _tag: 'Failure', failure: { operation: 'scope' } })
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
    const longAccountId = 'fixture-jev-v44-compiled-long'
    const shortAccountId = 'fixture-jev-v44-compiled-short'
    await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* postgresMigrations
          const query = yield* readCalibrationInventorySql
          const longDoc = yield* makePersistenceDocumentFixture(longAccountId, 1, false)
          const shortDoc = yield* makePersistenceDocumentFixture(shortAccountId, 3, true)
          const longTarget = longDoc.targetPlan.intentTargets[0]
          const shortTarget = shortDoc.targetPlan.intentTargets[0]
          const longIntentId = longDoc.orderedIntentIds[0]
          const shortIntentId = shortDoc.orderedIntentIds[0]
          const longSession = longDoc.executionSession
          const shortSession = shortDoc.executionSession
          if (
            longTarget === undefined ||
            shortTarget === undefined ||
            longIntentId === undefined ||
            shortIntentId === undefined ||
            longSession === undefined ||
            shortSession === undefined ||
            longDoc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
            shortDoc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
          ) {
            return yield* Effect.die('Compiled persistence fixture did not produce v7 entry decisions')
          }
          const longPlan = longDoc.strategyDecision.exitPolicy.plans[longTarget.symbol]
          const shortPlan = shortDoc.strategyDecision.exitPolicy.plans[shortTarget.symbol]
          if (longPlan === undefined || shortPlan === undefined) {
            return yield* Effect.die('Missing exit plans in compiled v44 fixture')
          }
          const expectedLongSupport = expectedStructuralSupportFromDocument(longDoc, longTarget.symbol)
          const expectedShortSupport = expectedStructuralSupportFromDocument(shortDoc, shortTarget.symbol)
          const sessionDate = longDoc.strategyDecision.sessionDate
          expect(shortDoc.strategyDecision.sessionDate).toBe(sessionDate)

          // 1. Real compiled long v44 entry with native Bracket NATIVE_TARGET + posted account-level non-crypto fee.
          const longResult = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const nextSeq = createSequence()
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* seedAuthorityGeneration({
                  accountId: longAccountId,
                  generationHash: longDoc.bindings.authorityGenerationHash,
                  authorityVersion: 1,
                  strategyName: 'jev',
                  parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
                  behaviorHash: jevBehaviorHash,
                  parameterHash: v44ParameterHash,
                  protocolHash: v44ProtocolHash,
                  activatedAt: longSession.executionSession.openAt,
                })
                yield* seedCycleAndShadowDecision({
                  cycleId: longDoc.bindings.cycleId,
                  accountId: longAccountId,
                  sessionDate,
                  strategyName: 'jev',
                  strategyProtocolHash: longDoc.bindings.strategyProtocolHash,
                  executionOpenAt: longSession.executionSession.openAt,
                  executionCloseAt: longSession.executionSession.closeAt,
                  submissionOpenAt: longSession.submissionOpenAt,
                  submissionCutoffAt: longSession.submissionCutoffAt,
                  cycleCreatedAt: longDoc.createdAt,
                  decisionDocument: longDoc as unknown as Record<string, unknown>,
                  decisionCreatedAt: longDoc.createdAt,
                })
                const longRisk = longDoc.deltaRisk[0]
                const longLimit = longRisk?.limitPriceMicros ?? '100000000'
                const longNotional = longRisk?.notionalLimitMicros ?? '100000000'
                yield* seedIntentRow({
                  intentId: longIntentId,
                  accountId: longAccountId,
                  clientOrderId: 'v44-long-parent',
                  cycleId: longDoc.bindings.cycleId,
                  symbol: longTarget.symbol,
                  side: OrderSide.Buy,
                  quantityAtoms: longTarget.quantityAtoms,
                  notionalLimitMicros: longNotional,
                  limitPriceMicros: longLimit,
                  protection: {
                    _tag: 'Bracket',
                    stopPriceMicros: longPlan.levels.stopPriceMicros,
                    stopLimitPriceMicros: longPlan.levels.stopLimitPriceMicros,
                    profitLimitPriceMicros: longPlan.levels.profitLimitPriceMicros,
                  },
                  decisionHash: longDoc.bindings.strategyDecisionHash,
                  policyHash: longDoc.bindings.policyHash,
                  authorityGenerationHash: longDoc.bindings.authorityGenerationHash,
                  createdAt: longDoc.createdAt,
                  submitStartedAt: '2026-09-04T15:05:00.000Z',
                })
                const longParentOrderId = 'broker-v44-long-parent'
                const longTargetOrderId = 'broker-v44-long-target'
                const longFillPriceAtoms = (BigInt(longLimit) * 1000n).toString()
                const longTargetFillPriceAtoms = (BigInt(longPlan.levels.profitLimitPriceMicros) * 1000n).toString()
                yield* seedOrderRow(nextSeq, {
                  accountId: longAccountId,
                  brokerOrderId: longParentOrderId,
                  clientOrderId: 'v44-long-parent',
                  intentId: longIntentId,
                  symbol: longTarget.symbol,
                  side: OrderSide.Buy,
                  orderType: 'LIMIT',
                  quantityAtoms: longTarget.quantityAtoms,
                  filledQuantityAtoms: longTarget.quantityAtoms,
                  limitPriceMicros: longLimit,
                  stopPriceMicros: null,
                  parentBrokerOrderId: null,
                  status: OrderStatus.Filled,
                  timestamp: '2026-09-04T15:06:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: longAccountId,
                  fillId: 'fill-v44-long-parent',
                  brokerOrderId: longParentOrderId,
                  clientOrderId: 'v44-long-parent',
                  intentId: longIntentId,
                  symbol: longTarget.symbol,
                  side: OrderSide.Buy,
                  quantityAtoms: longTarget.quantityAtoms,
                  priceAtoms: longFillPriceAtoms,
                  feeMicros: '0',
                  timestamp: '2026-09-04T15:06:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: longAccountId,
                  brokerOrderId: longTargetOrderId,
                  clientOrderId: 'v44-long-tp-child',
                  intentId: null,
                  symbol: longTarget.symbol,
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: longTarget.quantityAtoms,
                  filledQuantityAtoms: longTarget.quantityAtoms,
                  limitPriceMicros: longPlan.levels.profitLimitPriceMicros,
                  stopPriceMicros: null,
                  parentBrokerOrderId: longParentOrderId,
                  status: OrderStatus.Filled,
                  timestamp: '2026-09-04T16:00:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: longAccountId,
                  fillId: 'fill-v44-long-tp',
                  brokerOrderId: longTargetOrderId,
                  clientOrderId: 'v44-long-tp-child',
                  intentId: null,
                  symbol: longTarget.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: longTarget.quantityAtoms,
                  priceAtoms: longTargetFillPriceAtoms,
                  feeMicros: '15000',
                  realizedPnlMicros: '4200000',
                  timestamp: '2026-09-04T16:00:00.000000000Z',
                })
                yield* seedFeeRow({
                  accountId: longAccountId,
                  activityId: 'fee-non-crypto-1',
                  feeDate: sessionDate,
                  netAmountMicros: '-250000',
                  firstObservedAt: '2026-09-04T21:10:00.000Z',
                  postedAt: '2026-09-04T21:11:00.000Z',
                })
                yield* seedFeeRow({
                  accountId: longAccountId,
                  activityId: 'fee-crypto-ignored',
                  feeDate: sessionDate,
                  netAmountMicros: '-999000',
                  firstObservedAt: '2026-09-04T21:10:00.000Z',
                  postedAt: '2026-09-04T21:11:00.000Z',
                  cryptoCashFee: true,
                })
                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                yield* createAuditRole
                yield* sql`SET LOCAL ROLE bayn_audit_ro`

                const longRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                  longAccountId,
                  sessionDate,
                ])
                const longInventory = Result.getOrThrow(decodeJevCalibrationInventory(longRows[0]?.inventory))
                expect(longInventory.status).toBe(CalibrationInventoryStatus.Measured)
                expect(longInventory.stageCounts).toMatchObject({
                  sessionCycles: 1,
                  sessionJevStrategyCycles: 1,
                  sessionExactV44ProtocolCycles: 1,
                  observedParentFillEntries: 1,
                  accountedParentFillEntries: 1,
                  openingBeforeFillEntries: 1,
                  openingAfterFillViolationEntries: 0,
                  exactV44GenerationEntries: 1,
                  shadowDecisionsJoined: 1,
                  exactV44ProofEntries: 1,
                  v44WithSelectedStructuralSupport: 1,
                  v44NativeTargetEntries: 1,
                  v44NativeStopEntries: 0,
                  calibrationReadyNativeTargetEntries: 1,
                  v44VerifiedDirectFillFeeEntries: 1,
                  v44WithSessionPostedCashFees: 1,
                  v44WithUnknownOrIncompleteFeeCoverage: 0,
                })
                expect(longInventory.feeCoverage).toMatchObject({
                  sessionCashFeeStatus: CalibrationCashFeeStatus.PostedAccountLevel,
                  observedCashFeeRows: 1,
                  postedCashFeeRows: 1,
                  unpostedCashFeeRows: 0,
                  postedCashFeeSignedMicros: '-250000',
                  v44VerifiedDirectParentFeeMicros: '0',
                  v44VerifiedDirectClosingFeeMicros: '15000',
                })
                expect(longInventory.entries).toHaveLength(1)
                expect(longInventory.entries[0]).toMatchObject({
                  entryIntentId: longIntentId,
                  parentBrokerOrderId: longParentOrderId,
                  exactV44Proof: true,
                  v44ProofFailureReasons: [],
                  nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
                  openingPrecedesFills: true,
                  parentPrecedesClosingFills: true,
                  realizedPnlMicros: '4200000',
                })
                expect(longInventory.entries[0]?.selectedStructuralSupport).toBeCloseTo(expectedLongSupport, 10)
                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(longResult).toBe(rollback)

          // 2. Real compiled short v44 entry with EquityShortBracket NATIVE_STOP and unknown session cash fees.
          const shortResult = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const nextSeq = createSequence()
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* seedAuthorityGeneration({
                  accountId: shortAccountId,
                  generationHash: shortDoc.bindings.authorityGenerationHash,
                  authorityVersion: 3,
                  strategyName: 'jev',
                  parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
                  behaviorHash: jevBehaviorHash,
                  parameterHash: v44ParameterHash,
                  protocolHash: v44ProtocolHash,
                  activatedAt: shortSession.executionSession.openAt,
                })
                yield* seedCycleAndShadowDecision({
                  cycleId: shortDoc.bindings.cycleId,
                  accountId: shortAccountId,
                  sessionDate,
                  strategyName: 'jev',
                  strategyProtocolHash: shortDoc.bindings.strategyProtocolHash,
                  executionOpenAt: shortSession.executionSession.openAt,
                  executionCloseAt: shortSession.executionSession.closeAt,
                  submissionOpenAt: shortSession.submissionOpenAt,
                  submissionCutoffAt: shortSession.submissionCutoffAt,
                  cycleCreatedAt: shortDoc.createdAt,
                  decisionDocument: shortDoc as unknown as Record<string, unknown>,
                  decisionCreatedAt: shortDoc.createdAt,
                })
                const shortRisk = shortDoc.deltaRisk[0]
                const shortLimit = shortRisk?.limitPriceMicros ?? '100000000'
                const shortNotional = shortRisk?.notionalLimitMicros ?? '100000000'
                yield* seedIntentRow({
                  intentId: shortIntentId,
                  accountId: shortAccountId,
                  clientOrderId: 'v44-short-parent',
                  cycleId: shortDoc.bindings.cycleId,
                  symbol: shortTarget.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: shortTarget.quantityAtoms,
                  notionalLimitMicros: shortNotional,
                  limitPriceMicros: shortLimit,
                  protection: {
                    _tag: 'EquityShortBracket',
                    stopPriceMicros: shortPlan.levels.stopPriceMicros,
                    stopLimitPriceMicros: shortPlan.levels.stopLimitPriceMicros,
                    profitLimitPriceMicros: shortPlan.levels.profitLimitPriceMicros,
                  },
                  decisionHash: shortDoc.bindings.strategyDecisionHash,
                  policyHash: shortDoc.bindings.policyHash,
                  authorityGenerationHash: shortDoc.bindings.authorityGenerationHash,
                  createdAt: shortDoc.createdAt,
                  submitStartedAt: '2026-09-04T15:07:00.000Z',
                })
                const shortParentOrderId = 'broker-v44-short-parent'
                const shortStopOrderId = 'broker-v44-short-stop'
                const shortFillPriceAtoms = (BigInt(shortLimit) * 1000n).toString()
                const shortStopFillPriceAtoms = (BigInt(shortPlan.levels.stopPriceMicros) * 1000n).toString()
                yield* seedOrderRow(nextSeq, {
                  accountId: shortAccountId,
                  brokerOrderId: shortParentOrderId,
                  clientOrderId: 'v44-short-parent',
                  intentId: shortIntentId,
                  symbol: shortTarget.symbol,
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: shortTarget.quantityAtoms,
                  filledQuantityAtoms: shortTarget.quantityAtoms,
                  limitPriceMicros: shortLimit,
                  stopPriceMicros: null,
                  parentBrokerOrderId: null,
                  status: OrderStatus.Filled,
                  timestamp: '2026-09-04T15:08:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: shortAccountId,
                  fillId: 'fill-v44-short-parent',
                  brokerOrderId: shortParentOrderId,
                  clientOrderId: 'v44-short-parent',
                  intentId: shortIntentId,
                  symbol: shortTarget.symbol,
                  side: OrderSide.Sell,
                  quantityAtoms: shortTarget.quantityAtoms,
                  priceAtoms: shortFillPriceAtoms,
                  feeMicros: '10000',
                  shortPosition: true,
                  timestamp: '2026-09-04T15:08:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: shortAccountId,
                  brokerOrderId: shortStopOrderId,
                  clientOrderId: 'v44-short-stop-child',
                  intentId: shortIntentId,
                  symbol: shortTarget.symbol,
                  side: OrderSide.Buy,
                  orderType: 'STOP_LIMIT',
                  quantityAtoms: shortTarget.quantityAtoms,
                  filledQuantityAtoms: shortTarget.quantityAtoms,
                  limitPriceMicros: shortPlan.levels.stopLimitPriceMicros,
                  stopPriceMicros: shortPlan.levels.stopPriceMicros,
                  parentBrokerOrderId: shortParentOrderId,
                  status: OrderStatus.Filled,
                  timestamp: '2026-09-04T16:15:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: shortAccountId,
                  fillId: 'fill-v44-short-stop',
                  brokerOrderId: shortStopOrderId,
                  clientOrderId: 'v44-short-stop-child',
                  intentId: shortIntentId,
                  symbol: shortTarget.symbol,
                  side: OrderSide.Buy,
                  quantityAtoms: shortTarget.quantityAtoms,
                  priceAtoms: shortStopFillPriceAtoms,
                  feeMicros: '0',
                  shortPosition: true,
                  realizedPnlMicros: '-2100000',
                  timestamp: '2026-09-04T16:15:00.000000000Z',
                })
                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                yield* createAuditRole
                yield* sql`SET LOCAL ROLE bayn_audit_ro`

                const shortRows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [
                  shortAccountId,
                  sessionDate,
                ])
                const shortInventory = Result.getOrThrow(decodeJevCalibrationInventory(shortRows[0]?.inventory))
                expect(shortInventory.status).toBe(CalibrationInventoryStatus.Measured)
                expect(shortInventory.stageCounts).toMatchObject({
                  sessionCycles: 1,
                  observedParentFillEntries: 1,
                  exactV44ProofEntries: 1,
                  v44WithSelectedStructuralSupport: 1,
                  v44NativeTargetEntries: 0,
                  v44NativeStopEntries: 1,
                  calibrationReadyNativeStopEntries: 1,
                  v44VerifiedDirectFillFeeEntries: 1,
                  v44WithSessionPostedCashFees: 0,
                  v44WithUnknownOrIncompleteFeeCoverage: 1,
                })
                expect(shortInventory.feeCoverage).toMatchObject({
                  sessionCashFeeStatus: CalibrationCashFeeStatus.UnknownNoFeeRows,
                  observedCashFeeRows: 0,
                  postedCashFeeSignedMicros: null,
                  v44VerifiedDirectParentFeeMicros: '10000',
                  v44VerifiedDirectClosingFeeMicros: '0',
                })
                expect(shortInventory.entries).toHaveLength(1)
                expect(shortInventory.entries[0]).toMatchObject({
                  entryIntentId: shortIntentId,
                  parentBrokerOrderId: shortParentOrderId,
                  exactV44Proof: true,
                  v44ProofFailureReasons: [],
                  nativeOutcome: CalibrationNativeOutcome.NativeStop,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeStop,
                  openingPrecedesFills: true,
                  parentPrecedesClosingFills: true,
                  realizedPnlMicros: '-2100000',
                })
                expect(shortInventory.entries[0]?.selectedStructuralSupport).toBeCloseTo(expectedShortSupport, 10)
                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(shortResult).toBe(rollback)
        }),
        testLayer(),
      ),
    )
  }, 30_000)

  test('enforces protocol/account/date isolation, parent and authority-generation identity, unknown semantics, clock invariants, and index-backed plan', async () => {
    const rollback = Symbol('discard regression suite fixture')
    const accountPrimary = 'acct-primary'
    const accountOther = 'acct-other'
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
                const nextSeq = createSequence()
                const genV44A = sha256('gen-v44-a')
                const genV44B = sha256('gen-v44-b')
                const genV43 = sha256('gen-v43')
                const genOtherAcct = sha256('gen-other-acct')
                yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents DISABLE TRIGGER intents_strategy_protection_plan`

                yield* seedAuthorityGeneration({
                  accountId: accountPrimary,
                  generationHash: genV44A,
                  authorityVersion: 1,
                  strategyName: 'jev',
                  parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
                  behaviorHash: jevBehaviorHash,
                  parameterHash: v44ParameterHash,
                  protocolHash: v44ProtocolHash,
                  activatedAt: openAt,
                })
                yield* seedAuthorityGeneration({
                  accountId: accountPrimary,
                  generationHash: genV44B,
                  authorityVersion: 3,
                  strategyName: 'jev',
                  parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
                  behaviorHash: jevBehaviorHash,
                  parameterHash: v44ParameterHash,
                  protocolHash: v44ProtocolHash,
                  activatedAt: openAt,
                })
                yield* seedAuthorityGeneration({
                  accountId: accountPrimary,
                  generationHash: genV43,
                  authorityVersion: 5,
                  strategyName: 'jev',
                  parameterSchemaVersion: retainedJevProtocolV43Document.schemaVersion,
                  behaviorHash: jevBehaviorHash,
                  parameterHash: v43ParameterHash,
                  protocolHash: v43ProtocolHash,
                  activatedAt: openAt,
                })
                yield* seedAuthorityGeneration({
                  accountId: accountOther,
                  generationHash: genOtherAcct,
                  authorityVersion: 7,
                  strategyName: 'jev',
                  parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
                  behaviorHash: jevBehaviorHash,
                  parameterHash: v44ParameterHash,
                  protocolHash: v44ProtocolHash,
                  activatedAt: openAt,
                })

                const seedStandardEntry = (input: {
                  readonly tag: string
                  readonly accountId?: string
                  readonly date?: string
                  readonly generationHash: string
                  readonly protocolSchemaVersion?: string
                  readonly protocolHash?: string
                  readonly symbol: string
                  readonly side?: OrderSide
                  readonly setup?: CalibrationSetup
                  readonly quantityAtoms?: string
                  readonly bracketProtection?: boolean
                  readonly setupNoul?: number
                  readonly stopNoul?: number
                  readonly obstructionNoul?: number | null
                  readonly fillTimestamp: string
                  readonly omitReceipt?: boolean
                  readonly omitIntentFromOrderedIds?: boolean
                }) =>
                  Effect.gen(function* () {
                    const acct = input.accountId ?? accountPrimary
                    const date = input.date ?? sessionDate
                    const cycleId = sha256(`cycle:${input.tag}`)
                    const intentId = sha256(`intent:${input.tag}`)
                    const qty = input.quantityAtoms ?? '1000000000'
                    const side = input.side ?? OrderSide.Buy
                    const observedAt = `${date}T14:45:00.000Z`
                    const decidedAt = `${date}T14:46:00.000Z`
                    const createdAt = `${date}T14:47:00.000Z`
                    const decision = makeSyntheticV44DecisionDocument({
                      cycleId,
                      accountId: acct,
                      sessionDate: date,
                      authorityGenerationHash: input.generationHash,
                      intentId,
                      symbol: input.symbol,
                      side,
                      quantityAtoms: qty,
                      setup: input.setup ?? CalibrationSetup.SupportRecovery,
                      stopPriceMicros: '95000000',
                      stopLimitPriceMicros: '94000000',
                      profitLimitPriceMicros: '112000000',
                      setupNoul: input.setupNoul ?? 0.85,
                      stopNoul: input.stopNoul ?? 0.8,
                      obstructionNoul: input.obstructionNoul === undefined ? 0.15 : input.obstructionNoul,
                      observedAt,
                      decidedAt,
                      createdAt,
                      ...(input.protocolSchemaVersion === undefined
                        ? {}
                        : { protocolSchemaVersion: input.protocolSchemaVersion }),
                      ...(input.protocolHash === undefined ? {} : { protocolHash: input.protocolHash }),
                      ...(input.omitIntentFromOrderedIds === undefined
                        ? {}
                        : { omitIntentFromOrderedIds: input.omitIntentFromOrderedIds }),
                    })
                    yield* seedCycleAndShadowDecision({
                      cycleId,
                      accountId: acct,
                      sessionDate: date,
                      strategyName: 'jev',
                      strategyProtocolHash: input.protocolHash ?? v44ProtocolHash,
                      executionOpenAt: `${date}T14:30:00.000Z`,
                      executionCloseAt: `${date}T21:00:00.000Z`,
                      submissionOpenAt: `${date}T14:40:00.000Z`,
                      submissionCutoffAt: `${date}T20:40:00.000Z`,
                      cycleCreatedAt: `${date}T14:44:00.000Z`,
                      decisionDocument: decision.document,
                      decisionCreatedAt: createdAt,
                    })
                    const clientOrderId = `cli-${input.tag}`
                    const parentOrderId = `ord-${input.tag}`
                    const notionalLimitMicros = ((BigInt(qty) * 100_000_000n) / 1_000_000_000n).toString()
                    yield* seedIntentRow({
                      intentId,
                      accountId: acct,
                      clientOrderId,
                      cycleId,
                      symbol: input.symbol,
                      side,
                      quantityAtoms: qty,
                      notionalLimitMicros,
                      limitPriceMicros: '100000000',
                      protection:
                        input.bracketProtection === false
                          ? null
                          : {
                              _tag: side === OrderSide.Buy ? 'Bracket' : 'EquityShortBracket',
                              stopPriceMicros: '95000000',
                              stopLimitPriceMicros: '94000000',
                              profitLimitPriceMicros: '112000000',
                            },
                      decisionHash: decision.decisionHash,
                      policyHash: decision.policyHash,
                      authorityGenerationHash: input.generationHash,
                      createdAt,
                      submitStartedAt: `${date}T14:48:00.000Z`,
                    })
                    yield* seedOrderRow(nextSeq, {
                      accountId: acct,
                      brokerOrderId: parentOrderId,
                      clientOrderId,
                      intentId,
                      symbol: input.symbol,
                      side,
                      orderType: 'LIMIT',
                      quantityAtoms: qty,
                      filledQuantityAtoms: qty,
                      limitPriceMicros: '100000000',
                      stopPriceMicros: null,
                      parentBrokerOrderId: null,
                      status: OrderStatus.Filled,
                      timestamp: input.fillTimestamp,
                    })
                    yield* seedFillRow(nextSeq, {
                      accountId: acct,
                      fillId: `fill-${input.tag}`,
                      brokerOrderId: parentOrderId,
                      clientOrderId,
                      intentId,
                      symbol: input.symbol,
                      side,
                      quantityAtoms: qty,
                      priceAtoms: '100000000000',
                      feeMicros: '1000',
                      timestamp: input.fillTimestamp,
                      ...(input.omitReceipt === undefined ? {} : { omitReceipt: input.omitReceipt }),
                    })
                    return { cycleId, intentId, parentOrderId, decision }
                  })

                // E1: Valid v44 Bracket NATIVE_TARGET on NVDA (genV44A).
                const e1 = yield* seedStandardEntry({
                  tag: 'e1-nvda-target',
                  generationHash: genV44A,
                  symbol: 'NVDA',
                  setupNoul: 0.88,
                  stopNoul: 0.82,
                  obstructionNoul: 0.25, // 1 - 0.25 = 0.75 => structuralSupport = 0.75
                  fillTimestamp: '2026-11-24T15:00:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e1-tp',
                  clientOrderId: 'cli-e1-tp',
                  intentId: null,
                  symbol: 'NVDA',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: e1.parentOrderId,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T16:00:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e1-tp',
                  brokerOrderId: 'ord-e1-tp',
                  clientOrderId: 'cli-e1-tp',
                  intentId: null,
                  symbol: 'NVDA',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '112500000000',
                  feeMicros: '2000',
                  realizedPnlMicros: '12500000',
                  timestamp: '2026-11-24T16:00:00.000000000Z',
                })

                // E2: Valid v44 on SAME symbol NVDA, SAME session date, DIFFERENT parent & authority generation genV44B, NO exit.
                // Proves outcomes bind strictly to parent + generation, never symbol/day!
                const e2 = yield* seedStandardEntry({
                  tag: 'e2-nvda-unclosed',
                  generationHash: genV44B,
                  symbol: 'NVDA',
                  fillTimestamp: '2026-11-24T15:05:00.000000000Z',
                })

                // E3: Valid v44 standalone OCO NATIVE_TARGET on MSFT (proves OCO exit intent is not counted as entry root).
                const e3 = yield* seedStandardEntry({
                  tag: 'e3-msft-oco',
                  generationHash: genV44A,
                  symbol: 'MSFT',
                  bracketProtection: false,
                  fillTimestamp: '2026-11-24T15:10:00.000000000Z',
                })
                const e3OcoIntentId = sha256('intent:e3-oco-exit')
                yield* seedIntentRow({
                  intentId: e3OcoIntentId,
                  accountId: accountPrimary,
                  clientOrderId: 'cli-e3-oco',
                  cycleId: e3.cycleId,
                  symbol: 'MSFT',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  notionalLimitMicros: '112000000',
                  limitPriceMicros: '112000000',
                  protection: {
                    _tag: 'Oco',
                    stopPriceMicros: '95000000',
                    stopLimitPriceMicros: '94000000',
                    profitLimitPriceMicros: '112000000',
                    entryDecisionHash: e3.decision.contentHash,
                  },
                  decisionHash: sha256('exit-dec:e3'),
                  policyHash: e3.decision.policyHash,
                  authorityGenerationHash: genV44A,
                  createdAt: '2026-11-24T15:11:00.000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e3-oco-tp',
                  clientOrderId: 'cli-e3-oco',
                  intentId: e3OcoIntentId,
                  symbol: 'MSFT',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: null,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T16:10:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e3-oco-tp',
                  brokerOrderId: 'ord-e3-oco-tp',
                  clientOrderId: 'cli-e3-oco',
                  intentId: e3OcoIntentId,
                  symbol: 'MSFT',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '112000000000',
                  feeMicros: '500',
                  realizedPnlMicros: '12000000',
                  timestamp: '2026-11-24T16:10:00.000000000Z',
                })

                // E4: Valid v44 closed by autonomous_cycle_paper_closures application exit on AAPL -> UNKNOWN_APPLICATION_EXIT.
                const e4 = yield* seedStandardEntry({
                  tag: 'e4-aapl-app-exit',
                  generationHash: genV44A,
                  symbol: 'AAPL',
                  fillTimestamp: '2026-11-24T15:15:00.000000000Z',
                })
                const e4CloseIntentId = sha256('intent:e4-close')
                yield* seedIntentRow({
                  intentId: e4CloseIntentId,
                  accountId: accountPrimary,
                  clientOrderId: 'cli-e4-close',
                  cycleId: e4.cycleId,
                  symbol: 'AAPL',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  notionalLimitMicros: '101000000',
                  limitPriceMicros: '101000000',
                  protection: null,
                  decisionHash: sha256('close-dec:e4'),
                  policyHash: e4.decision.policyHash,
                  authorityGenerationHash: genV44A,
                  createdAt: '2026-11-24T19:00:00.000Z',
                })
                const closureHash = sha256('closure:e4')
                yield* sql`
                INSERT INTO public.autonomous_cycle_paper_closures (
                  cycle_id, document, created_at, expires_at
                ) VALUES (
                  ${e4.cycleId}, ${sql.json({
                    schemaVersion: 'bayn.paper-cycle-closure.v1',
                    contentHash: closureHash,
                    cycleId: e4.cycleId,
                    entryDecisionHash: e4.decision.contentHash,
                    createdAt: '2026-11-24T19:00:00.000Z',
                    expiresAt: closeAt,
                    document: {
                      schemaVersion: 'bayn.paper-cycle-decision.v2',
                      contentHash: sha256('closure-doc:e4'),
                      mode: 'PAPER',
                      dispatchable: true,
                      orderedIntentIds: [e4CloseIntentId],
                    },
                  })}, '2026-11-24T19:00:00.000Z', ${closeAt}
                )
              `
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e4-close',
                  clientOrderId: 'cli-e4-close',
                  intentId: e4CloseIntentId,
                  symbol: 'AAPL',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '101000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: null,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T19:05:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e4-close',
                  brokerOrderId: 'ord-e4-close',
                  clientOrderId: 'cli-e4-close',
                  intentId: e4CloseIntentId,
                  symbol: 'AAPL',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '101000000000',
                  feeMicros: '0',
                  realizedPnlMicros: '1000000',
                  timestamp: '2026-11-24T19:05:00.000000000Z',
                })

                // E5: Valid v44 partial exit (2 shares entered, 1 share closed on native target) -> UNKNOWN_MIXED_OR_PARTIAL_EXIT.
                const e5 = yield* seedStandardEntry({
                  tag: 'e5-meta-partial',
                  generationHash: genV44A,
                  symbol: 'META',
                  quantityAtoms: '2000000000',
                  fillTimestamp: '2026-11-24T15:20:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e5-tp-part',
                  clientOrderId: 'cli-e5-tp-part',
                  intentId: null,
                  symbol: 'META',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '2000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: e5.parentOrderId,
                  status: OrderStatus.PartiallyFilled,
                  timestamp: '2026-11-24T16:20:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e5-tp-part',
                  brokerOrderId: 'ord-e5-tp-part',
                  clientOrderId: 'cli-e5-tp-part',
                  intentId: null,
                  symbol: 'META',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '112000000000',
                  feeMicros: '0',
                  realizedPnlMicros: '12000000',
                  timestamp: '2026-11-24T16:20:00.000000000Z',
                })

                // E6: Valid v44 missing obstruction noul answer on AMZN, closed by native STOP -> exactV44Proof = true,
                // selectedStructuralSupport = null, nativeOutcome = NATIVE_STOP (not calibration-ready).
                const e6 = yield* seedStandardEntry({
                  tag: 'e6-amzn-missing-support',
                  generationHash: genV44A,
                  symbol: 'AMZN',
                  obstructionNoul: null,
                  fillTimestamp: '2026-11-24T15:25:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e6-stop',
                  clientOrderId: 'cli-e6-stop',
                  intentId: e6.intentId,
                  symbol: 'AMZN',
                  side: OrderSide.Sell,
                  orderType: 'STOP_LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '94000000',
                  stopPriceMicros: '95000000',
                  parentBrokerOrderId: e6.parentOrderId,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T16:25:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e6-stop',
                  brokerOrderId: 'ord-e6-stop',
                  clientOrderId: 'cli-e6-stop',
                  intentId: e6.intentId,
                  symbol: 'AMZN',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '94500000000',
                  feeMicros: '0',
                  realizedPnlMicros: '-5500000',
                  timestamp: '2026-11-24T16:25:00.000000000Z',
                })

                // E7: Non-v44 protocol (v43) on GOOG -> shadow decision must NOT be joined.
                const e7 = yield* seedStandardEntry({
                  tag: 'e7-goog-v43',
                  generationHash: genV43,
                  protocolSchemaVersion: retainedJevProtocolV43Document.schemaVersion,
                  protocolHash: v43ProtocolHash,
                  symbol: 'GOOG',
                  fillTimestamp: '2026-11-24T15:30:00.000000000Z',
                })

                // E8: V44 generation with tampered shadow decision (intent missing from orderedIntentIds) on AMD.
                const e8 = yield* seedStandardEntry({
                  tag: 'e8-amd-unbound-intent',
                  generationHash: genV44A,
                  symbol: 'AMD',
                  omitIntentFromOrderedIds: true,
                  fillTimestamp: '2026-11-24T15:35:00.000000000Z',
                })

                // E9: Opening-after-fill clock violation on NFLX (fill at 14:25 precedes 14:30 execution_open_at & 14:47 decision).
                const e9 = yield* seedStandardEntry({
                  tag: 'e9-nflx-early-fill',
                  generationHash: genV44A,
                  symbol: 'NFLX',
                  fillTimestamp: '2026-11-24T14:25:00.000000000Z',
                })

                // E10: Closing fill precedes parent fill on AVGO -> parentPrecedesClosingFills = false -> UNKNOWN.
                const e10 = yield* seedStandardEntry({
                  tag: 'e10-avgo-close-before-parent',
                  generationHash: genV44A,
                  symbol: 'AVGO',
                  fillTimestamp: '2026-11-24T15:40:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e10-tp',
                  clientOrderId: 'cli-e10-tp',
                  intentId: null,
                  symbol: 'AVGO',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: e10.parentOrderId,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T15:39:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e10-tp',
                  brokerOrderId: 'ord-e10-tp',
                  clientOrderId: 'cli-e10-tp',
                  intentId: null,
                  symbol: 'AVGO',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '112000000000',
                  feeMicros: '0',
                  timestamp: '2026-11-24T15:39:00.000000000Z',
                })

                // E11: Unaccounted parent fill (missing accounting_receipts) on TSLA.
                const e11 = yield* seedStandardEntry({
                  tag: 'e11-tsla-unreceipted',
                  generationHash: genV44A,
                  symbol: 'TSLA',
                  omitReceipt: true,
                  fillTimestamp: '2026-11-24T15:45:00.000000000Z',
                })

                // E12: Cross-generation exit intent on CRM (genV44A entry closed by genV44B intent in same cycle).
                const e12 = yield* seedStandardEntry({
                  tag: 'e12-crm-cross-gen',
                  generationHash: genV44A,
                  symbol: 'CRM',
                  bracketProtection: false,
                  fillTimestamp: '2026-11-24T15:50:00.000000000Z',
                })
                const e12CrossIntentId = sha256('intent:e12-cross-gen-oco')
                yield* seedIntentRow({
                  intentId: e12CrossIntentId,
                  accountId: accountPrimary,
                  clientOrderId: 'cli-e12-cross',
                  cycleId: e12.cycleId,
                  symbol: 'CRM',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  notionalLimitMicros: '112000000',
                  limitPriceMicros: '112000000',
                  protection: {
                    _tag: 'Oco',
                    stopPriceMicros: '95000000',
                    stopLimitPriceMicros: '94000000',
                    profitLimitPriceMicros: '112000000',
                    entryDecisionHash: e12.decision.contentHash,
                  },
                  decisionHash: sha256('exit-dec:e12'),
                  policyHash: e12.decision.policyHash,
                  authorityGenerationHash: genV44B,
                  createdAt: '2026-11-24T15:51:00.000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e12-cross',
                  clientOrderId: 'cli-e12-cross',
                  intentId: e12CrossIntentId,
                  symbol: 'CRM',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: null,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T16:50:00.000000000Z',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e12-cross',
                  brokerOrderId: 'ord-e12-cross',
                  clientOrderId: 'cli-e12-cross',
                  intentId: e12CrossIntentId,
                  symbol: 'CRM',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '112000000000',
                  feeMicros: '0',
                  timestamp: '2026-11-24T16:50:00.000000000Z',
                })

                // E13: Ambiguous broker order role (same child broker_order_id recorded as both LIMIT and STOP_LIMIT) on ORCL.
                const e13 = yield* seedStandardEntry({
                  tag: 'e13-orcl-ambiguous-role',
                  generationHash: genV44A,
                  symbol: 'ORCL',
                  fillTimestamp: '2026-11-24T15:55:00.000000000Z',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e13-child',
                  clientOrderId: 'cli-e13-child',
                  intentId: null,
                  symbol: 'ORCL',
                  side: OrderSide.Sell,
                  orderType: 'STOP_LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '0',
                  limitPriceMicros: '94000000',
                  stopPriceMicros: '95000000',
                  parentBrokerOrderId: e13.parentOrderId,
                  status: OrderStatus.New,
                  timestamp: '2026-11-24T15:56:00.000000000Z',
                  keySuffix: 'stop',
                })
                yield* seedOrderRow(nextSeq, {
                  accountId: accountPrimary,
                  brokerOrderId: 'ord-e13-child',
                  clientOrderId: 'cli-e13-child',
                  intentId: null,
                  symbol: 'ORCL',
                  side: OrderSide.Sell,
                  orderType: 'LIMIT',
                  quantityAtoms: '1000000000',
                  filledQuantityAtoms: '1000000000',
                  limitPriceMicros: '112000000',
                  stopPriceMicros: null,
                  parentBrokerOrderId: e13.parentOrderId,
                  status: OrderStatus.Filled,
                  timestamp: '2026-11-24T16:55:00.000000000Z',
                  keySuffix: 'limit',
                })
                yield* seedFillRow(nextSeq, {
                  accountId: accountPrimary,
                  fillId: 'fill-e13-child',
                  brokerOrderId: 'ord-e13-child',
                  clientOrderId: 'cli-e13-child',
                  intentId: null,
                  symbol: 'ORCL',
                  side: OrderSide.Sell,
                  quantityAtoms: '1000000000',
                  priceAtoms: '112000000000',
                  feeMicros: '0',
                  timestamp: '2026-11-24T16:55:00.000000000Z',
                })

                // Isolation rows that MUST NOT leak into (acct-primary, 2026-11-24):
                // other account, next day, Dec 7, Dec 8, and a Dec 7 observed fee row.
                yield* seedStandardEntry({
                  tag: 'iso-other-account',
                  accountId: accountOther,
                  generationHash: genOtherAcct,
                  symbol: 'SPY',
                  fillTimestamp: '2026-11-24T15:00:00.000000000Z',
                })
                yield* seedStandardEntry({
                  tag: 'iso-other-date',
                  date: '2026-11-25',
                  generationHash: genV44A,
                  symbol: 'QQQ',
                  fillTimestamp: '2026-11-25T15:00:00.000000000Z',
                })
                yield* seedStandardEntry({
                  tag: 'iso-dec-7',
                  date: '2026-12-07',
                  generationHash: genV44A,
                  symbol: 'IWM',
                  fillTimestamp: '2026-12-07T15:00:00.000000000Z',
                })
                yield* seedStandardEntry({
                  tag: 'iso-dec-8',
                  date: '2026-12-08',
                  generationHash: genV44A,
                  symbol: 'DIA',
                  fillTimestamp: '2026-12-08T15:00:00.000000000Z',
                })

                // Pre-Dec-7 unposted fee row + Dec-7-observed posted fee row (excluded by dev_cutoff_at).
                yield* seedFeeRow({
                  accountId: accountPrimary,
                  activityId: 'fee-unposted-pre-cutoff',
                  feeDate: sessionDate,
                  netAmountMicros: '-120000',
                  firstObservedAt: '2026-11-24T21:30:00.000Z',
                  postedAt: null,
                })
                yield* seedFeeRow({
                  accountId: accountPrimary,
                  activityId: 'fee-observed-dec7-excluded',
                  feeDate: sessionDate,
                  netAmountMicros: '-500000',
                  firstObservedAt: '2026-12-07T01:00:00.000Z',
                  postedAt: '2026-12-07T01:05:00.000Z',
                })

                yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
                yield* sql`ALTER TABLE public.autonomous_cycles ENABLE TRIGGER autonomous_cycle_lifecycle`
                yield* sql`ALTER TABLE public.intents ENABLE TRIGGER intents_strategy_protection_plan`
                yield* createAuditRole
                yield* sql`SET LOCAL ROLE bayn_audit_ro`

                const rows = yield* sql.unsafe<Readonly<{ inventory: unknown }>>(query, [accountPrimary, sessionDate])
                const inventory = Result.getOrThrow(decodeJevCalibrationInventory(rows[0]?.inventory))

                expect(inventory.status).toBe(CalibrationInventoryStatus.Measured)
                expect(inventory.entries).toHaveLength(13)
                expect(inventory.stageCounts).toEqual({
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

                expect(inventory.feeCoverage).toMatchObject({
                  sessionCashFeeStatus: CalibrationCashFeeStatus.PartialUnposted,
                  observedCashFeeRows: 1,
                  postedCashFeeRows: 0,
                  unpostedCashFeeRows: 1,
                  postedCashFeeSignedMicros: null,
                  v44VerifiedDirectParentFeeMicros: '9000',
                  v44VerifiedDirectClosingFeeMicros: '2500',
                })

                const byIntent = new Map(inventory.entries.map((entry) => [entry.entryIntentId, entry]))
                expect(byIntent.get(e1.intentId)).toMatchObject({
                  exactV44Proof: true,
                  selectedStructuralSupport: 0.75,
                  nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
                  realizedPnlMicros: '12500000',
                })
                expect(byIntent.get(e2.intentId)).toMatchObject({
                  authorityGenerationHash: genV44B,
                  exactV44Proof: true,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownNoObservedExit,
                  closingFillCount: 0,
                  realizedPnlMicros: null,
                })
                expect(byIntent.get(e3.intentId)).toMatchObject({
                  exactV44Proof: true,
                  nativeOutcome: CalibrationNativeOutcome.NativeTarget,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
                })
                expect(byIntent.get(e4.intentId)).toMatchObject({
                  exactV44Proof: true,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownApplicationExit,
                })
                expect(byIntent.get(e5.intentId)).toMatchObject({
                  exactV44Proof: true,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
                  realizedPnlMicros: null,
                })
                expect(byIntent.get(e6.intentId)).toMatchObject({
                  exactV44Proof: true,
                  selectedStructuralSupport: null,
                  nativeOutcome: CalibrationNativeOutcome.NativeStop,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeStop,
                })
                expect(byIntent.get(e7.intentId)).toMatchObject({
                  exactV44Proof: false,
                  selectedStructuralSupport: null,
                  v44ProofFailureReasons: [CalibrationV44FailureReason.NonV44AuthorityGeneration],
                })
                expect(byIntent.get(e8.intentId)).toMatchObject({
                  exactV44Proof: false,
                  v44ProofFailureReasons: [CalibrationV44FailureReason.IntentNotBoundInDecision],
                })
                expect(byIntent.get(e9.intentId)).toMatchObject({
                  exactV44Proof: false,
                  openingPrecedesFills: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e9.intentId)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.OpeningTimeAfterFill,
                )
                expect(byIntent.get(e9.intentId)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.DecisionClockAfterFill,
                )
                expect(byIntent.get(e10.intentId)).toMatchObject({
                  exactV44Proof: true,
                  openingPrecedesFills: true,
                  parentPrecedesClosingFills: false,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e11.intentId)).toMatchObject({
                  exactV44Proof: false,
                  parentAccountedWithReceipt: false,
                  directFillFeesVerified: false,
                  directParentFeeMicros: null,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e11.intentId)?.v44ProofFailureReasons).toContain(
                  CalibrationV44FailureReason.UnaccountedParentFill,
                )
                expect(byIntent.get(e12.intentId)).toMatchObject({
                  exactV44Proof: true,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })
                expect(byIntent.get(e13.intentId)).toMatchObject({
                  exactV44Proof: true,
                  nativeOutcome: CalibrationNativeOutcome.Unknown,
                  nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
                })

                // Authority generation cohorts keep genV44A, genV44B, and genV43 strictly separated.
                expect(inventory.cohortsByAuthorityGeneration).toHaveLength(3)
                expect(
                  inventory.cohortsByAuthorityGeneration.find((c) => c.authorityGenerationHash === genV44B),
                ).toMatchObject({
                  generationIsExactV44: true,
                  observedParentFillEntries: 1,
                  exactV44ProofEntries: 1,
                  nativeTargetEntries: 0,
                  nativeOutcomeUnknownEntries: 1,
                })
                expect(
                  inventory.cohortsByAuthorityGeneration.find((c) => c.authorityGenerationHash === genV43),
                ).toMatchObject({
                  generationIsExactV44: false,
                  observedParentFillEntries: 1,
                  exactV44ProofEntries: 0,
                })

                // Verify index-backed query plan (partial index on autonomous_cycles + PK lookup on shadow decisions).
                yield* sql`SET LOCAL enable_seqscan = off`
                const explainRows = yield* sql.unsafe<Readonly<{ 'QUERY PLAN': unknown }>>(
                  `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
                  [accountPrimary, sessionDate],
                )
                const planPayload = explainRows[0]?.['QUERY PLAN']
                const nodes: Array<Record<string, unknown>> = []
                if (Array.isArray(planPayload)) {
                  for (const item of planPayload) {
                    if (typeof item === 'object' && item !== null && 'Plan' in item) {
                      collectPlanNodes((item as Record<string, unknown>)['Plan'], nodes)
                    }
                  }
                }
                const cycleScan = nodes.find((node) => node['Relation Name'] === 'autonomous_cycles')
                const shadowScan = nodes.find((node) => node['Relation Name'] === 'autonomous_cycle_shadow_decisions')
                expect(cycleScan?.['Index Name']).toBe('autonomous_cycles_inference_expense_scope')
                expect([
                  'autonomous_cycle_shadow_decisions_pkey',
                  'autonomous_cycle_shadow_decisions_cycle_id_decision_hash_key',
                ]).toContain(String(shadowScan?.['Index Name'] ?? ''))
                expect(String(shadowScan?.['Index Cond'] ?? '')).toContain('cycle_id')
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
    const stdoutText = ok.stdout.toString('utf8').trim()
    const parsedJson: unknown = JSON.parse(stdoutText)
    const decoded = Result.getOrThrow(decodeJevCalibrationInventory(parsedJson))
    expect(decoded.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
    expect(decoded.runtime.transactionReadOnly).toBe('on')
    expect(decoded.feeCoverage.sessionCashFeeStatus).toBe(CalibrationCashFeeStatus.UnknownNoFeeRows)

    for (const excludedDate of ['2026-12-07', '2026-12-08']) {
      const blocked = Bun.spawnSync(
        [
          psqlPath,
          dbUrl,
          '-X',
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

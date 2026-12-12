import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { inspect } from 'node:util'
import { Cause, Effect, Exit, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { sourceTimestamp } from '../broker/observations'
import { readProtectionEvidence } from '../db/jev-position-postgres'
import { postgresMigrations } from '../db/postgres-migrations'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { makeCycleStore } from '../cycle/store/postgres'
import { Authority, KillState, OrderType, TimeInForce } from '../execution/contracts'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result } from '../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus, makeJevBatchResult } from '../jev/batch'
import { decodeJevResponse, prepareJevRequest } from '../jev/contract'
import { decideJevEntry, type JevEntryTarget } from '../jev/decision'
import { entryCompletionFixture } from '../jev/entry-inference.test-support'
import { JevOutcome, makeJevEvaluationReceipt } from '../jev/evidence'
import { JevExitReason } from '../jev/exit'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import { currentProtectionEvidenceVersion, JevPurpose } from '../jev/portfolio'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { compileJevEntry } from '../jev/runtime'
import { makeJevTradingSignalBatch } from '../jev/trading-signals'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { constructSimulatedSnapshot } from '../market-data/streaming/snapshot'
import { BrokerMode, PolicySchema } from '../risk'
import { strictParseOptions, type IsoDate } from '../schemas'
import { constructExecutionDecision } from '../shadow-decision'
import { ExecutionDecisionDocumentSchema } from '../shadow-decision-contract'
import {
  extractJevEntryDefiningBar,
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  ReplayFreshAnchorControlSchema,
  replayFreshAnchorControlSchemaVersion,
  resolveFreshAnchorStopWitnessFromFacts,
  type ReplayFreshAnchorControl,
} from '../target-planner/fresh-anchor-control'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  TargetPlanReason,
  TargetPlanStatus,
  type QuoteBoundTargetPlannerInput,
} from '../target-planner/index'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import {
  evaluateReplayFreshAnchorFromPostgres,
  readReplayFreshAnchorReportEvidence,
  ReplayFreshAnchorEvidenceSchema,
  toFreshAnchorReconciliationFact,
} from './fresh-anchor-witness'

setDefaultTimeout(60_000)

const testUrl = baynTestPostgresUrl ?? ''
const describePostgres = testUrl.length > 0 ? describe : describe.skip

const h = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))
const runIdA = h('fresh-anchor-pg-run-a')
const runIdB = h('fresh-anchor-pg-run-b')
const accountA = `replay-${runIdA}`
const accountB = `replay-${runIdB}`
const generationHashA = h('fresh-anchor-pg-gen-a')
const generationHashB = h('fresh-anchor-pg-gen-b')

const freshAnchorControl: ReplayFreshAnchorControl = Schema.decodeUnknownSync(
  ReplayFreshAnchorControlSchema,
  strictParseOptions,
)({
  schemaVersion: replayFreshAnchorControlSchemaVersion,
  definitionSha256: frozenFreshAnchorDefinitionSha256,
  timeZone: frozenFreshAnchorTimeZone,
  effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
  sessions: ['2026-12-03', '2026-12-04'],
})

const calendar = Result.getOrThrow(
  normalizeMarketCalendarResult(
    [
      { date: '2026-12-03', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
      { date: '2026-12-04', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
    ],
    { start: '2026-12-03', end: '2026-12-04' },
  ),
)

const makeRuntime = (url: string) =>
  ManagedRuntime.make(Layer.merge(PgClient.layer({ url: Redacted.make(url), maxConnections: 4 }), NodeServices.layer))

const calendarForDate = (date: '2026-12-03' | '2026-12-04') =>
  Result.getOrThrow(
    normalizeMarketCalendarResult(
      date === '2026-12-03'
        ? [
            { date: '2026-12-03', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
            { date: '2026-12-04', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
          ]
        : [
            { date: '2026-12-04', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
            { date: '2026-12-07', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
          ],
      date === '2026-12-03' ? { start: '2026-12-03', end: '2026-12-04' } : { start: '2026-12-04', end: '2026-12-07' },
    ),
  )

const buildNativeReplayDecision = (options: {
  readonly accountId: string
  readonly runId: string
  readonly sessionDate?: '2026-12-03' | '2026-12-04'
  readonly observedAt: string
  readonly direction: 'long' | 'short'
}) => {
  const native = nativeJevFixture(
    JevPurpose.Entry,
    options.observedAt,
    options.accountId,
    defaultJevProtocolDocument,
    h({ seed: options.accountId, at: options.observedAt }),
    { AAPL: 0.02, AMZN: 0.01 },
    calendarForDate(options.sessionDate ?? '2026-12-03'),
    true,
    true,
    options.direction === 'short',
  )
  const simulatedSource = (query: Parameters<typeof constructSimulatedSnapshot>[2]) =>
    ({
      runId: options.runId,
      sourceManifestHash: h('manifest-pg-fresh-anchor'),
      marketSources: [
        {
          universeId: query.universeId,
          universeSymbolHash: query.universeSymbolHash,
          symbols: query.universe,
          topics: { ...query.sourceTopics, features: equityMarketProfile.streamingInput.featureTopic },
        },
      ] as const,
      deliveryModel: {
        schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
        description: 'Deterministic replay PG integration arrivals',
        tieBreak: 'availability-topic-partition-offset' as const,
      },
    }) as const
  const toSimulated = (
    cut: ReturnType<typeof streamingFixtureFromRaw>['cut'],
    query: Parameters<typeof constructSimulatedSnapshot>[2],
  ) => {
    const source = simulatedSource(query)
    return Result.getOrThrow(
      constructSimulatedSnapshot(
        {
          runId: options.runId,
          source,
          marketSources: source.marketSources,
          projection: { ...cut.projection, epoch: `historical-${options.runId}`, availabilityMode: 'simulated' },
          processedRecords: cut.projection.sequence,
          suppliedOffsets: cut.projection.offsets,
          lastArrival: null,
        },
        source,
        query,
      ),
    )
  }
  const decisionCapture = streamingFixtureFromRaw(native.snapshot, native.query)
  const decisionSnapshot = toSimulated(decisionCapture.cut, decisionCapture.query)
  const observation = Result.getOrThrow(
    makeJevObservation({
      ...native.input,
      snapshot: decisionSnapshot,
      ...(options.direction === 'short'
        ? { equityShortEligibility: { AAPL: shortEligibilityFixture(options.accountId, 'AAPL', options.observedAt) } }
        : {}),
    }),
  )
  const decidedAt = options.observedAt
  const evidence = (() => {
    if (options.direction === 'long') {
      const base = nativeJevDecisionEvidence({ protocol: native.protocol, observation }, true)
      return {
        ...base,
        decidedAt,
        batchResult: nativeJevBatchResult(base.batchPlan, decidedAt, (symbol) => symbol === 'AAPL'),
      }
    }
    const batchPlan = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: observation.payload,
        expiresAt: new Date(Date.parse(options.observedAt) + native.protocol.inferenceValidityMs).toISOString(),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    const initial = nativeJevBatchResult(batchPlan, decidedAt, (symbol) => symbol === 'AAPL')
    const candidates = initial.candidates.map((candidate) => {
      if (
        candidate.symbol !== 'AAPL' ||
        candidate.status !== 'RESOLVED' ||
        candidate.receipt?.outcome.status !== JevOutcome.Completed
      )
        return candidate
      const request = batchPlan.candidates.find((row) => row.symbol === candidate.symbol)
      if (request?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing short request')
      const completion = entryCompletionFixture(request.request, decidedAt)
      const disposition = completion.handoff.disposition
      if (disposition.status !== 'READY' || completion.jev.status !== 'RECEIVED')
        throw new Error('Missing short proposals')
      const prepared = Result.getOrThrow(prepareJevRequest(disposition.jevRequest))
      const response = Result.getOrThrow(
        decodeJevResponse(prepared.request, {
          model: prepared.request.model,
          answers: Object.fromEntries(
            Object.keys(prepared.request.questions).map((name) => [
              name,
              {
                type: 'noul',
                noul:
                  (name.includes('resistance_rejection') || name.includes('base_breakdown')) &&
                  !name.endsWith('_target_obstructed')
                    ? 0.9
                    : 0.1,
              },
            ]),
          ),
          usage: { input_tokens: 200, output_tokens: 0 },
        }),
      )
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(request.request, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: request.request.requestId,
          startedAt: decidedAt,
          completedAt: decidedAt,
          outcome: {
            status: JevOutcome.Completed,
            completion: {
              ...completion,
              jev: {
                status: 'RECEIVED',
                inference: {
                  ...completion.jev.inference,
                  response,
                  responseHash: h(response),
                },
              },
            },
          },
        }),
      )
      const resolution = { ...candidate.resolution, receiptHash: receipt.receiptHash }
      const { resolutionHash: _old, ...resMaterial } = resolution
      return {
        ...candidate,
        receipt,
        resolution: { ...resMaterial, resolutionHash: h(resMaterial) },
      }
    })
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(batchPlan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: batchPlan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    return { observation: observation.payload, batchPlan, batchResult, decidedAt }
  })()
  const decision: JevEntryTarget = Result.getOrThrow(decideJevEntry(evidence))
  const {
    candidateEvidencePolicy: _candidates,
    candidateSymbols: _symbols,
    ...pricingQueryBase
  } = decisionCapture.query
  const pricingSnapshot = toSimulated(decisionCapture.cut, {
    ...pricingQueryBase,
    observedAt: decision.decidedAt,
    symbols: decision.selectedSymbols,
    purpose: IntradaySnapshotPurpose.EntryPricing,
  })
  const compiled = Result.getOrThrow(compileJevEntry(decision, decisionSnapshot, pricingSnapshot))
  return { native, decisionSnapshot, pricingSnapshot, observation, decision, compiled }
}

const seedAccountPrereqs = (
  sql: PgClient.PgClient,
  accountId: string,
  generationHash: string,
  authorityVersion: number,
  startAt: string,
) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
      VALUES (${accountId}, ${h({ manifest: accountId })}, ${startAt})
      ON CONFLICT (account_id) DO UPDATE SET observed_at = EXCLUDED.observed_at`
    yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
      VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', ${authorityVersion}, ${startAt})
      ON CONFLICT (generation_hash) DO NOTHING`
  })

const runOrThrow = async <A, E>(rt: ReturnType<typeof makeRuntime>, effect: Effect.Effect<A, E, PgClient.PgClient>) => {
  const exit = await rt.runPromise(Effect.exit(effect))
  if (Exit.isFailure(exit)) throw new Error(`${Cause.pretty(exit.cause)}\n${inspect(exit.cause, { depth: 6 })}`)
  return exit.value
}

const seedCycleAndEntry = (
  sql: PgClient.PgClient,
  input: {
    readonly accountId: string
    readonly generationHash: string
    readonly sessionDate: IsoDate
    readonly cycleKey: string
    readonly intentId: string
    readonly symbol: string
    readonly side: 'BUY' | 'SELL'
    readonly quantityAtoms: string
    readonly limitPriceMicros: string
    readonly protection: Record<string, unknown> | null
    readonly createdAt: string
  },
) =>
  Effect.gen(function* () {
    const nativeDraft = nativeJevFixture(
      JevPurpose.Entry,
      input.createdAt,
      input.accountId,
      defaultJevProtocolDocument,
      h({ cycleSeed: input.cycleKey }),
      undefined,
      calendar,
    ).draft
    const cycleId = nativeDraft.identity.cycleId
    const decisionHash = h({ cycleDecision: cycleId })
    const snapshotId = h({ snapshot: cycleId })
    yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${input.createdAt} WHERE account_id = ${input.accountId}`
    const cycleStore = yield* makeCycleStore().pipe(Effect.provideService(PgClient.PgClient, sql))
    yield* cycleStore.acquire(nativeDraft, input.createdAt)
    yield* cycleStore.activate(cycleId, input.createdAt)
    const stopPriceMicros =
      input.protection !== null ? String(input.protection['stopPriceMicros']) : input.limitPriceMicros
    const stopLimitPriceMicros =
      input.protection !== null && typeof input.protection['stopLimitPriceMicros'] === 'string'
        ? input.protection['stopLimitPriceMicros']
        : input.limitPriceMicros
    const profitLimitPriceMicros =
      input.protection !== null && typeof input.protection['profitLimitPriceMicros'] === 'string'
        ? input.protection['profitLimitPriceMicros']
        : input.side === 'BUY'
          ? (BigInt(input.limitPriceMicros) + 3_000_000n).toString()
          : (BigInt(input.limitPriceMicros) - 3_000_000n).toString()
    const short = input.side === 'SELL'
    const shadowDoc = {
      schemaVersion: 'bayn.paper-cycle-decision.v2',
      mode: 'PAPER',
      dispatchable: true,
      contentHash: decisionHash,
      createdAt: input.createdAt,
      bindings: {
        cycleId,
        accountId: input.accountId,
        strategyDecisionHash: h({ strategyDecision: cycleId }),
        policyHash: h('policy'),
        authorityGenerationHash: input.generationHash,
      },
      orderedIntentIds: [input.intentId],
      strategyDecision: {
        schemaVersion: 'bayn.jev-entry-target.v7',
        evidence: {
          observation: {
            protocol: {
              schemaVersion: defaultJevProtocolDocument.schemaVersion,
              positionPolicy: defaultJevProtocolDocument.positionPolicy,
            },
          },
        },
        exitPolicy: {
          plans: {
            [input.symbol]: {
              schemaVersion: short ? 'bayn.jev-short-funded-exit-plan.v1' : 'bayn.jev-funded-exit-plan.v1',
              maximumQuantityAtoms: input.quantityAtoms,
              levels: short
                ? {
                    schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
                    positionSide: 'SHORT',
                    symbol: input.symbol,
                    minimumEntryPriceMicros: input.limitPriceMicros,
                    stopPriceMicros,
                    stopLimitPriceMicros,
                    profitLimitPriceMicros,
                  }
                : {
                    symbol: input.symbol,
                    maximumEntryPriceMicros: input.limitPriceMicros,
                    stopPriceMicros,
                    stopLimitPriceMicros,
                    profitLimitPriceMicros,
                  },
            },
          },
        },
      },
      deltaRisk: input.protection === null ? [] : [{ protection: input.protection }],
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
          VALUES (${cycleId}, 'bayn.paper-cycle-decision.v2', ${sql.json(shadowDoc)}, ${input.createdAt}::timestamptz)`
        yield* sql`UPDATE autonomous_cycles SET snapshot_id = ${snapshotId}, decision_hash = ${decisionHash},
          state_version = state_version + 1, updated_at = ${input.createdAt}::timestamptz WHERE cycle_id = ${cycleId}`
      }),
    )
    const clientOrderId = `bayn-${input.intentId.slice(0, 16)}`
    const notionalLimitMicros = (
      (BigInt(input.quantityAtoms) * BigInt(input.limitPriceMicros)) /
      1_000_000_000n
    ).toString()
    yield* sql`INSERT INTO intents (
      intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
      quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
      cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection
    ) VALUES (
      ${input.intentId}, 'bayn.execution-intent.v5', ${input.accountId}, ${clientOrderId}, ${input.symbol}, ${input.side},
      'LIMIT', 'DAY', ${input.quantityAtoms}, ${notionalLimitMicros}, ${input.limitPriceMicros}, 'PLANNED',
      ${input.createdAt}::timestamptz, ${input.createdAt}::timestamptz, ${cycleId}, 'jev',
      ${h({ strategyDecision: cycleId })}, ${h('policy')}, ${input.generationHash}, ${input.protection === null ? null : sql.json(input.protection)}
    )`
    return { cycleId, clientOrderId, decisionHash }
  })

let brokerEventSeq = 1
const nextBrokerSeq = () => brokerEventSeq++

const seedOrderRow = (
  sql: PgClient.PgClient,
  input: {
    readonly accountId: string
    readonly eventKey: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly parentBrokerOrderId: string | null
    readonly intentId: string
    readonly symbol: string
    readonly side: 'BUY' | 'SELL'
    readonly orderType: 'LIMIT' | 'STOP_LIMIT'
    readonly quantityAtoms: string
    readonly filledQuantityAtoms: string
    readonly limitPriceMicros: string | null
    readonly stopPriceMicros: string | null
    readonly status: 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED'
    readonly occurredAt: string
    readonly observedAt: string
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const eventId = h({ orderEvent: input.eventKey })
      yield* sql`INSERT INTO broker_events (
        event_id, schema_version, content_hash, event_kind, broker, account_id, source_event_id, source_sequence, occurred_at, observed_at
      ) VALUES (
        ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'ORDER', 'ALPACA', ${input.accountId},
        ${`order:${input.brokerOrderId}:${input.occurredAt}`}, ${nextBrokerSeq()}, ${input.occurredAt}::timestamptz, ${input.observedAt}::timestamptz
      )`
      const brokerUpdatedAt = Result.getOrThrow(sourceTimestamp(input.occurredAt))
      yield* sql`INSERT INTO orders (
        event_id, account_id, schema_version, broker_order_id, client_order_id, parent_broker_order_id, intent_id,
        symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
        limit_price_micros, stop_price_micros, status, broker_updated_at
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.order.v3', ${input.brokerOrderId}, ${input.clientOrderId}, ${input.parentBrokerOrderId},
        ${input.intentId}, ${input.symbol}, ${input.side}, ${input.orderType}, 'DAY',
        ${input.quantityAtoms}, ${input.filledQuantityAtoms}, ${input.limitPriceMicros}, ${input.stopPriceMicros},
        ${input.status}, ${brokerUpdatedAt}
      )`
      return eventId
    }),
  )

const seedFillWithAccounting = (
  sql: PgClient.PgClient,
  input: {
    readonly accountId: string
    readonly fillKey: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly intentId: string
    readonly symbol: string
    readonly side: 'BUY' | 'SELL'
    readonly shortAccounting?: boolean
    readonly quantityAtoms: string
    readonly priceAtoms: string
    readonly notionalMicros: string
    readonly costBasisMicros: string
    readonly realizedPnlMicros: string
    readonly quantityDeltaAtoms: string
    readonly costBasisDeltaMicros: string
    readonly cashDeltaMicros: string
    readonly occurredAt: string
    readonly observedAt: string
    readonly recordedAt: string | null
    readonly omitTransaction?: boolean
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const eventId = h({ fillEvent: input.fillKey })
      const txId = h({ tx: input.fillKey })
      const receiptId = h({ receipt: input.fillKey })
      const srcTs = Result.getOrThrow(sourceTimestamp(input.occurredAt))
      yield* sql`INSERT INTO broker_events (
        event_id, schema_version, content_hash, event_kind, broker, account_id, source_event_id, source_sequence, occurred_at, observed_at
      ) VALUES (
        ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'FILL', 'ALPACA', ${input.accountId},
        ${input.fillKey}, ${nextBrokerSeq()}, ${input.occurredAt}::timestamptz, ${input.observedAt}::timestamptz
      )`
      yield* sql`INSERT INTO fills (
        event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
        symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
      ) VALUES (
        ${eventId}, ${input.accountId}, 'bayn.fill.v2', ${input.fillKey}, ${input.brokerOrderId}, ${input.clientOrderId},
        ${input.intentId}, ${input.symbol}, ${input.side}, ${input.quantityAtoms}, ${input.priceAtoms}, '0', ${srcTs}
      )`
      if (!input.omitTransaction) {
        const schemaVersion = input.shortAccounting
          ? 'bayn.equity-short-accounting-transaction.v1'
          : 'bayn.accounting-transaction.v2'
        yield* sql`INSERT INTO accounting_transactions (
          transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol, side,
          quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
          quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
        ) VALUES (
          ${txId}, ${schemaVersion}, ${eventId}, ${input.intentId}, ${input.accountId}, ${input.symbol}, ${input.side},
          ${input.quantityAtoms}, ${input.priceAtoms}, ${input.notionalMicros}, '0', ${input.costBasisMicros},
          ${input.realizedPnlMicros}, ${input.quantityDeltaAtoms}, ${input.costBasisDeltaMicros}, ${input.cashDeltaMicros},
          ${h({ plan: input.fillKey })}, ${h({ content: input.fillKey })}, ${input.occurredAt}::timestamptz
        )`
      }
      if (input.recordedAt !== null && !input.omitTransaction) {
        yield* sql`INSERT INTO accounting_receipts (
          receipt_id, schema_version, intent_id, broker_event_id, tigerbeetle_cluster_id, tigerbeetle_ledger,
          account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
        ) VALUES (
          ${receiptId}, 'bayn.paper-accounting-receipt.v1', ${input.intentId}, ${eventId}, 1, 1,
          ARRAY[1,2]::numeric[], ARRAY[1]::numeric[], ${input.notionalMicros}, ${input.notionalMicros},
          ${h({ receiptContent: input.fillKey })}, ${input.recordedAt}::timestamptz
        )`
      }
      return { eventId, txId, receiptId, srcTs }
    }),
  )

const seedExactReconciliation = (
  sql: PgClient.PgClient,
  input: {
    readonly accountId: string
    readonly recKey: string
    readonly positionObservedAt: string
    readonly reconciledAt: string
    readonly positions: readonly { readonly symbol: string; readonly quantityAtoms: string }[]
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const accountEventId = h({ acctEvt: input.recKey })
      const snapshotId = h({ posSnap: input.recKey })
      const recId = h({ rec: input.recKey })
      const stateHash = h({ state: input.recKey })
      const contentHash = h({ recContent: input.recKey })
      yield* sql`INSERT INTO broker_events (
        event_id, schema_version, content_hash, event_kind, broker, account_id, source_event_id, source_sequence, occurred_at, observed_at
      ) VALUES (
        ${accountEventId}, 'bayn.paper-broker-event.v1', ${accountEventId}, 'ACCOUNT', 'ALPACA', ${input.accountId},
        ${`acct:${input.recKey}`}, ${nextBrokerSeq()}, ${input.positionObservedAt}::timestamptz, ${input.positionObservedAt}::timestamptz
      )`
      yield* sql`INSERT INTO account_snapshots (
        event_id, account_id, schema_version, status, currency, cash_micros, equity_micros, buying_power_micros
      ) VALUES (
        ${accountEventId}, ${input.accountId}, 'bayn.paper-account-snapshot.v2', 'ACTIVE', 'USD',
        '100000000000', '100000000000', '100000000000'
      )`
      yield* sql`INSERT INTO position_snapshots (
        snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash
      ) VALUES (
        ${snapshotId}, 'bayn.paper-position-snapshot.v1', ${input.accountId}, ${h({ posSrc: input.recKey })},
        ${input.positionObservedAt}::timestamptz, ${input.positions.length}, ${h({ posContent: input.recKey })}
      )`
      for (const [index, pos] of input.positions.entries()) {
        const posEventId = h({ posEvt: input.recKey, index })
        yield* sql`INSERT INTO broker_events (
          event_id, schema_version, content_hash, event_kind, broker, account_id, source_event_id, source_sequence, occurred_at, observed_at
        ) VALUES (
          ${posEventId}, 'bayn.paper-broker-event.v1', ${posEventId}, 'POSITION', 'ALPACA', ${input.accountId},
          ${`pos:${input.recKey}:${index}`}, ${nextBrokerSeq()}, ${input.positionObservedAt}::timestamptz, ${input.positionObservedAt}::timestamptz
        )`
        yield* sql`INSERT INTO positions (
          event_id, account_id, schema_version, symbol, quantity_atoms, average_entry_price_micros,
          market_price_micros, market_value_micros, unrealized_pnl_micros, snapshot_id, cost_basis_micros
        ) VALUES (
          ${posEventId}, ${input.accountId}, 'bayn.position.v2', ${pos.symbol}, ${pos.quantityAtoms},
          '100000000', '100000000', '1000000000', '0', ${snapshotId}, '1000000000'
        )`
      }
      yield* sql`INSERT INTO reconciliations (
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status,
        discrepancies, reconciled_at, account_event_id, position_snapshot_id
      ) VALUES (
        ${recId}, 'bayn.paper-reconciliation.v1', ${input.accountId}, ${stateHash}, ${stateHash}, ${contentHash},
        'EXACT', '[]'::jsonb, ${input.reconciledAt}::timestamptz, ${accountEventId}, ${snapshotId}
      )`
      return { recId, snapshotId, contentHash }
    }),
  )

describePostgres('PostgreSQL native fresh-anchor witness integration (long + short)', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const init = makeRuntime(url)
      try {
        await init.runPromise(postgresMigrations)
      } finally {
        await init.dispose()
      }
    })
  })

  afterAll(async () => {
    if (template !== undefined) await template.dispose()
  })

  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url)
  })

  afterEach(async () => {
    await runtime.dispose()
    await database.dispose()
  })

  test('proves LONG native Bracket STOP_LIMIT witness, partial/multiple fills, late/tie causality, isolation, session reset, report evidence & NO_TRADE ExecutionDecisionDocument', async () => {
    await runOrThrow(
      runtime,
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Build afternoon (12:15 EST) native LONG Jev decision on 2026-12-03.
        const selectionAt = '2026-12-03T17:15:00.000Z'
        const built = buildNativeReplayDecision({
          accountId: accountA,
          runId: runIdA,
          observedAt: selectionAt,
          direction: 'long',
        })
        const definingBar = Result.getOrThrow(extractJevEntryDefiningBar(built.decision, built.decisionSnapshot.bars))
        expect(definingBar.symbol).toBe('AAPL')
        expect(built.decision.targetWeights['AAPL']).toBeGreaterThan(0)

        yield* seedAccountPrereqs(sql, accountA, generationHashA, 1, '2026-12-03T14:30:00.000Z')
        yield* seedAccountPrereqs(sql, accountB, generationHashB, 2, '2026-12-03T14:30:00.000Z')

        // Before any stops on accountA (even if accountB has a losing stop on AAPL and accountA has one on MSFT): NO_STOP_WITNESS.
        const intentB = h('intent-other-account')
        const bSeed = yield* seedCycleAndEntry(sql, {
          accountId: accountB,
          generationHash: generationHashB,
          sessionDate: '2026-12-03',
          cycleKey: 'cycle-other-account',
          intentId: intentB,
          symbol: 'AAPL',
          side: 'BUY',
          quantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          protection: {
            _tag: 'Bracket',
            stopPriceMicros: '99000000',
            stopLimitPriceMicros: '98900000',
            profitLimitPriceMicros: '103000000',
          },
          createdAt: '2026-12-03T15:00:00.000Z',
        })
        yield* seedOrderRow(sql, {
          accountId: accountB,
          eventKey: 'b-parent',
          brokerOrderId: 'brk-b-parent',
          clientOrderId: bSeed.clientOrderId,
          parentBrokerOrderId: null,
          intentId: intentB,
          symbol: 'AAPL',
          side: 'BUY',
          orderType: 'LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          stopPriceMicros: null,
          status: 'FILLED',
          occurredAt: '2026-12-03T15:00:05.000Z',
          observedAt: '2026-12-03T15:00:05.000Z',
        })
        yield* seedOrderRow(sql, {
          accountId: accountB,
          eventKey: 'b-stop',
          brokerOrderId: 'brk-b-stop',
          clientOrderId: `${bSeed.clientOrderId}-stop`,
          parentBrokerOrderId: 'brk-b-parent',
          intentId: intentB,
          symbol: 'AAPL',
          side: 'SELL',
          orderType: 'STOP_LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '98900000',
          stopPriceMicros: '99000000',
          status: 'FILLED',
          occurredAt: definingBar.barStartAt,
          observedAt: definingBar.barStartAt,
        })
        yield* seedFillWithAccounting(sql, {
          accountId: accountB,
          fillKey: 'b-open',
          brokerOrderId: 'brk-b-parent',
          clientOrderId: bSeed.clientOrderId,
          intentId: intentB,
          symbol: 'AAPL',
          side: 'BUY',
          quantityAtoms: '10000000000',
          priceAtoms: '100000000000',
          notionalMicros: '1000000000',
          costBasisMicros: '1000000000',
          realizedPnlMicros: '0',
          quantityDeltaAtoms: '10000000000',
          costBasisDeltaMicros: '1000000000',
          cashDeltaMicros: '-1000000000',
          occurredAt: '2026-12-03T15:00:05.000Z',
          observedAt: '2026-12-03T15:00:05.000Z',
          recordedAt: '2026-12-03T15:00:05.000Z',
        })
        yield* seedFillWithAccounting(sql, {
          accountId: accountB,
          fillKey: 'b-stop-fill',
          brokerOrderId: 'brk-b-stop',
          clientOrderId: `${bSeed.clientOrderId}-stop`,
          intentId: intentB,
          symbol: 'AAPL',
          side: 'SELL',
          quantityAtoms: '10000000000',
          priceAtoms: '98950000000',
          notionalMicros: '989500000',
          costBasisMicros: '1000000000',
          realizedPnlMicros: '-10500000',
          quantityDeltaAtoms: '-10000000000',
          costBasisDeltaMicros: '-1000000000',
          cashDeltaMicros: '989500000',
          occurredAt: definingBar.barStartAt,
          observedAt: definingBar.barStartAt,
          recordedAt: definingBar.barStartAt,
        })
        yield* seedExactReconciliation(sql, {
          accountId: accountB,
          recKey: 'b-flat',
          positionObservedAt: definingBar.barStartAt,
          reconciledAt: new Date(Date.parse(definingBar.barStartAt) + 500).toISOString(),
          positions: [],
        })

        const isolatedEval = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-03',
          decision: built.decision,
          snapshotBars: built.decisionSnapshot.bars,
        })
        expect(isolatedEval.outcome).toBe('NO_STOP_WITNESS')
        expect(isolatedEval.stopWitness).toBeNull()

        // Seed accountA partial stop fill (4/10 shares) with open 6-share position -> still NO_STOP_WITNESS!
        const intentA = h('intent-long-a')
        const aSeed = yield* seedCycleAndEntry(sql, {
          accountId: accountA,
          generationHash: generationHashA,
          sessionDate: '2026-12-03',
          cycleKey: 'cycle-long-a',
          intentId: intentA,
          symbol: 'AAPL',
          side: 'BUY',
          quantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          protection: {
            _tag: 'Bracket',
            stopPriceMicros: '99000000',
            stopLimitPriceMicros: '98900000',
            profitLimitPriceMicros: '103000000',
          },
          createdAt: '2026-12-03T15:30:00.000Z',
        })
        yield* seedOrderRow(sql, {
          accountId: accountA,
          eventKey: 'a-parent',
          brokerOrderId: 'brk-a-parent',
          clientOrderId: aSeed.clientOrderId,
          parentBrokerOrderId: null,
          intentId: intentA,
          symbol: 'AAPL',
          side: 'BUY',
          orderType: 'LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          stopPriceMicros: null,
          status: 'FILLED',
          occurredAt: '2026-12-03T15:30:05.000Z',
          observedAt: '2026-12-03T15:30:05.000Z',
        })
        const partialStopAt = new Date(Date.parse(definingBar.barStartAt) - 30_000).toISOString()
        yield* seedOrderRow(sql, {
          accountId: accountA,
          eventKey: 'a-stop-partial',
          brokerOrderId: 'brk-a-stop',
          clientOrderId: `${aSeed.clientOrderId}-stop`,
          parentBrokerOrderId: 'brk-a-parent',
          intentId: intentA,
          symbol: 'AAPL',
          side: 'SELL',
          orderType: 'STOP_LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '4000000000',
          limitPriceMicros: '98900000',
          stopPriceMicros: '99000000',
          status: 'PARTIALLY_FILLED',
          occurredAt: partialStopAt,
          observedAt: partialStopAt,
        })
        yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 'a-open',
          brokerOrderId: 'brk-a-parent',
          clientOrderId: aSeed.clientOrderId,
          intentId: intentA,
          symbol: 'AAPL',
          side: 'BUY',
          quantityAtoms: '10000000000',
          priceAtoms: '100000000000',
          notionalMicros: '1000000000',
          costBasisMicros: '1000000000',
          realizedPnlMicros: '0',
          quantityDeltaAtoms: '10000000000',
          costBasisDeltaMicros: '1000000000',
          cashDeltaMicros: '-1000000000',
          occurredAt: '2026-12-03T15:30:05.000Z',
          observedAt: '2026-12-03T15:30:05.000Z',
          recordedAt: '2026-12-03T15:30:05.000Z',
        })
        const firstStop = yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 'a-stop-1',
          brokerOrderId: 'brk-a-stop',
          clientOrderId: `${aSeed.clientOrderId}-stop`,
          intentId: intentA,
          symbol: 'AAPL',
          side: 'SELL',
          quantityAtoms: '4000000000',
          priceAtoms: '98950000000',
          notionalMicros: '395800000',
          costBasisMicros: '400000000',
          realizedPnlMicros: '-4200000',
          quantityDeltaAtoms: '-4000000000',
          costBasisDeltaMicros: '-400000000',
          cashDeltaMicros: '395800000',
          occurredAt: partialStopAt,
          observedAt: partialStopAt,
          recordedAt: partialStopAt,
        })
        yield* seedExactReconciliation(sql, {
          accountId: accountA,
          recKey: 'a-open-6',
          positionObservedAt: partialStopAt,
          reconciledAt: new Date(Date.parse(partialStopAt) + 500).toISOString(),
          positions: [{ symbol: 'AAPL', quantityAtoms: '6000000000' }],
        })

        const whilePartial = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-03',
          decision: built.decision,
          snapshotBars: built.decisionSnapshot.bars,
        })
        expect(whilePartial.outcome).toBe('NO_STOP_WITNESS')

        // Complete the second stop fill AT exact definingBar.barStartAt (strict tie!) + same-pass ticking-clock flat reconciliation!
        const secondStopAt = definingBar.barStartAt
        const posObsAt = new Date(Date.parse(secondStopAt) + 100).toISOString()
        const fillObsAt = new Date(Date.parse(secondStopAt) + 200).toISOString()
        const recAt = new Date(Date.parse(secondStopAt) + 300).toISOString()
        yield* seedOrderRow(sql, {
          accountId: accountA,
          eventKey: 'a-stop-full',
          brokerOrderId: 'brk-a-stop',
          clientOrderId: `${aSeed.clientOrderId}-stop`,
          parentBrokerOrderId: 'brk-a-parent',
          intentId: intentA,
          symbol: 'AAPL',
          side: 'SELL',
          orderType: 'STOP_LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '98900000',
          stopPriceMicros: '99000000',
          status: 'FILLED',
          occurredAt: secondStopAt,
          observedAt: fillObsAt,
        })
        const secondStop = yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 'a-stop-2',
          brokerOrderId: 'brk-a-stop',
          clientOrderId: `${aSeed.clientOrderId}-stop`,
          intentId: intentA,
          symbol: 'AAPL',
          side: 'SELL',
          quantityAtoms: '6000000000',
          priceAtoms: '98950000000',
          notionalMicros: '593700000',
          costBasisMicros: '600000000',
          realizedPnlMicros: '-6300000',
          quantityDeltaAtoms: '-6000000000',
          costBasisDeltaMicros: '-600000000',
          cashDeltaMicros: '593700000',
          occurredAt: secondStopAt,
          observedAt: fillObsAt,
          recordedAt: fillObsAt,
        })
        const flatRec = yield* seedExactReconciliation(sql, {
          accountId: accountA,
          recKey: 'a-flat',
          positionObservedAt: posObsAt,
          reconciledAt: recAt,
          positions: [],
        })

        // Evaluate from real PostgreSQL: strict tie on definingBar.barStartAt === lastStopFillAt -> STALE_ANCHOR_SKIPPED!
        const staleEval = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-03',
          decision: built.decision,
          snapshotBars: built.decisionSnapshot.bars,
        })
        expect(staleEval.outcome).toBe('STALE_ANCHOR_SKIPPED')
        expect(staleEval.stopWitness).toMatchObject({
          accountId: accountA,
          symbol: 'AAPL',
          sessionDate: '2026-12-03',
          cycleId: aSeed.cycleId,
          stopSource: 'NATIVE_STOP_LIMIT',
          fillEventIds: [firstStop.eventId, secondStop.eventId].toSorted(),
          accountingTransactionIds: [firstStop.txId, secondStop.txId].toSorted(),
          accountingReceiptIds: [firstStop.receiptId, secondStop.receiptId].toSorted(),
          lastStopFillAt: secondStop.srcTs,
          flatReconciliationId: flatRec.recId,
          flatPositionSnapshotId: flatRec.snapshotId,
          netRealizedPnlMicros: '-10500000',
        })

        // Read full account report evidence and confirm offline reproduction matches live Postgres witness 100%!
        const reportEvidence = yield* readReplayFreshAnchorReportEvidence(sql, accountA)
        expect(
          Result.isSuccess(
            Schema.decodeUnknownResult(ReplayFreshAnchorEvidenceSchema, strictParseOptions)(reportEvidence),
          ),
        ).toBe(true)
        const reproducedWitness = Result.getOrThrow(
          resolveFreshAnchorStopWitnessFromFacts({
            accountId: accountA,
            symbol: 'AAPL',
            sessionDate: '2026-12-03',
            selectionAt: built.decision.decidedAt,
            fills: reportEvidence.fills,
            orders: reportEvidence.orders,
            closures: [],
            protectionCancels: reportEvidence.protectionCancels,
            reconciliations: reportEvidence.reconciliations.map((rec) => toFreshAnchorReconciliationFact(rec, 'AAPL')),
          }),
        )
        expect(reproducedWitness).toEqual(staleEval.stopWitness)

        // Feed staleEval into native target planner + ExecutionDecisionDocument -> valid sealed NO_TRADE document.
        const broker = built.observation.payload.portfolio.brokerState
        const cycle = {
          ...makeInitialCycle(built.native.draft, built.observation.payload.observedAt),
          state: CycleState.Active,
        }
        const market = built.compiled.executionMarketData
        const execPolicy = yield* Schema.decodeUnknownEffect(PolicySchema)({
          schemaVersion: 'bayn.execution-risk-policy.v4',
          accountId: accountA,
          brokerMode: BrokerMode.Execution,
          allowedSymbols: built.native.protocol.candidateSymbols,
          allowedOrderTypes: [OrderType.Limit],
          allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
          maxOrderNotionalMicros: '100000000000',
          maxSymbolExposureMicros: '100000000000',
          maxGrossExposureMicros: '100000000000',
          maxNetExposureMicros: '100000000000',
          maxDailyTradedNotionalMicros: '200000000000',
          maxDailyLossMicros: '1000000000',
          maxDrawdownMicros: '1000000000',
          maxIntentAgeMs: 120_000,
          maxBrokerStateAgeMs: 120_000,
          maxMarketDataAgeMs: 120_000,
          maxAdverseSlippageBps: 100,
          maxOpenOrders: 5,
          decisionTtlMs: 120_000,
        })
        const prices = {
          schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
          signalDate: '2026-12-03' as const,
          observedAt: market.observedAt,
          snapshotId: market.snapshotId,
          snapshotContentHash: market.contentHash,
          priceReference: 'verified-adverse-quote-boundary' as const,
          priceMicros: built.compiled.priceMicros,
          bidPriceMicros: built.compiled.bidPriceMicros,
          askPriceMicros: built.compiled.askPriceMicros,
        }
        const plannerInput: QuoteBoundTargetPlannerInput = {
          schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
          strategyName: 'jev',
          cycleId: cycle.identity.cycleId,
          decisionHash: h(built.decision),
          policyHash: h(execPolicy),
          accountId: accountA,
          signalDate: '2026-12-03',
          targetWeights: built.compiled.planningTargetWeights,
          referencePrices: { ...prices, contentHash: h(prices) },
          brokerState: broker,
          precision: { ...built.native.protocol.executionModel.precision, quantityIncrementAtoms: '1' },
          allocationCapitalMicros: broker.account.equityMicros,
          freshAnchorControl,
          freshAnchorEvaluation: staleEval,
          executionTerms: {
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            priceReference: 'verified-adverse-quote-boundary',
            snapshotId: market.snapshotId,
            snapshotContentHash: market.contentHash,
            maximumBuyQuantityAtoms: built.compiled.maximumBuyQuantityAtoms,
            maximumSellQuantityAtoms: built.compiled.maximumSellQuantityAtoms,
          },
          maximumInputAgeMs: 120_000,
          submissionCutoffAt: cycle.window.submissionCutoffAt,
          observedAt: built.decision.decidedAt,
        }
        const targetPlan = Result.getOrThrow(planTargets(plannerInput))
        expect(targetPlan).toMatchObject({
          status: TargetPlanStatus.NoTrade,
          reason: TargetPlanReason.TargetsSatisfied,
          intentTargets: [],
        })
        const executionSession = Result.getOrThrow(
          bindCycleExecutionSession({
            cycle,
            executionSessionDate: '2026-12-03',
            planningBrokerState: { observedAt: selectionAt, contentHash: broker.reconciliation.observedHash },
            calendar: built.decisionSnapshot.manifest.calendar,
            executionModel: built.native.protocol.executionModel,
          }),
        )
        const doc = yield* constructExecutionDecision({
          cycle,
          snapshot: {
            snapshotId: built.decisionSnapshot.manifest.snapshotId,
            contentHash: built.decisionSnapshot.manifest.contentHash,
            finalizedAt: built.decisionSnapshot.manifest.observedAt,
          },
          compiledDecision: built.decision,
          ...(built.compiled.decisionMarketData === undefined
            ? {}
            : { decisionMarketData: built.compiled.decisionMarketData }),
          ...(built.compiled.executionMarketDataRows === undefined
            ? {}
            : { executionMarketDataRows: built.compiled.executionMarketDataRows }),
          executionMarketData: market,
          plannerInput,
          targetPlan,
          policy: execPolicy,
          riskInputs: [],
          entryLimitSlippageBps: 5,
          authorityGenerationHash: built.observation.payload.authorityGenerationHash,
          executionSession,
          riskContext: {
            authority: {
              schemaVersion: 'bayn.paper-authority.v1',
              generationHash: built.observation.payload.authorityGenerationHash,
              maximum: Authority.Execution,
              effective: Authority.Execution,
              kill: KillState.Clear,
              version: 1,
              updatedAt: built.decision.decidedAt,
            },
            authorityObservedAt: built.decision.decidedAt,
            unknownMutationCount: 0,
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: broker.account.equityMicros,
            peakEquityMicros: broker.account.equityMicros,
          },
        })
        expect(Result.isSuccess(Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)(doc))).toBe(true)
        expect(doc.orderedIntentIds).toEqual([])

        // Next session (2026-12-04): session boundary resets stop witness -> NO_STOP_WITNESS!
        const nextDayDecision = buildNativeReplayDecision({
          accountId: accountA,
          runId: runIdA,
          sessionDate: '2026-12-04',
          observedAt: '2026-12-04T17:15:00.000Z',
          direction: 'long',
        })
        const nextDayEval = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-04',
          decision: nextDayDecision.decision,
          snapshotBars: nextDayDecision.decisionSnapshot.bars,
        })
        expect(nextDayEval.outcome).toBe('NO_STOP_WITNESS')
        expect(nextDayEval.stopWitness).toBeNull()
      }),
    )
  })

  test('proves SHORT EquityShortBracket STOP_LIMIT, PROTECTION_RELEASED after PROTECTIVE_STOP cancel, and fails closed on contradictory DB rows', async () => {
    await runOrThrow(
      runtime,
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const selectionAt = '2026-12-03T17:20:00.000Z'
        const built = buildNativeReplayDecision({
          accountId: accountA,
          runId: runIdA,
          observedAt: selectionAt,
          direction: 'short',
        })
        const definingBar = Result.getOrThrow(extractJevEntryDefiningBar(built.decision, built.decisionSnapshot.bars))
        expect(built.decision.targetWeights['AAPL']).toBeLessThan(0)
        expect(definingBar.symbol).toBe('AAPL')

        yield* seedAccountPrereqs(sql, accountA, generationHashA, 1, '2026-12-03T14:30:00.000Z')

        // 1. Seed a losing SHORT EquityShortBracket STOP_LIMIT strictly BEFORE definingBar.barStartAt -> FRESH_ANCHOR_ALLOWED!
        const earlierStopAt = new Date(Date.parse(definingBar.barStartAt) - 120_000).toISOString()
        const intentShort = h('intent-short-1')
        const shortSeed = yield* seedCycleAndEntry(sql, {
          accountId: accountA,
          generationHash: generationHashA,
          sessionDate: '2026-12-03',
          cycleKey: 'cycle-short-1',
          intentId: intentShort,
          symbol: 'AAPL',
          side: 'SELL',
          quantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          protection: {
            _tag: 'EquityShortBracket',
            stopPriceMicros: '101000000',
            stopLimitPriceMicros: '101100000',
            profitLimitPriceMicros: '97000000',
          },
          createdAt: '2026-12-03T15:00:00.000Z',
        })
        yield* seedOrderRow(sql, {
          accountId: accountA,
          eventKey: 's-parent',
          brokerOrderId: 'brk-s-parent',
          clientOrderId: shortSeed.clientOrderId,
          parentBrokerOrderId: null,
          intentId: intentShort,
          symbol: 'AAPL',
          side: 'SELL',
          orderType: 'LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          stopPriceMicros: null,
          status: 'FILLED',
          occurredAt: '2026-12-03T15:00:05.000Z',
          observedAt: '2026-12-03T15:00:05.000Z',
        })
        yield* seedOrderRow(sql, {
          accountId: accountA,
          eventKey: 's-stop',
          brokerOrderId: 'brk-s-stop',
          clientOrderId: `${shortSeed.clientOrderId}-stop`,
          parentBrokerOrderId: 'brk-s-parent',
          intentId: intentShort,
          symbol: 'AAPL',
          side: 'BUY',
          orderType: 'STOP_LIMIT',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '101100000',
          stopPriceMicros: '101000000',
          status: 'FILLED',
          occurredAt: earlierStopAt,
          observedAt: earlierStopAt,
        })
        yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 's-open',
          brokerOrderId: 'brk-s-parent',
          clientOrderId: shortSeed.clientOrderId,
          intentId: intentShort,
          symbol: 'AAPL',
          side: 'SELL',
          shortAccounting: true,
          quantityAtoms: '10000000000',
          priceAtoms: '100000000000',
          notionalMicros: '1000000000',
          costBasisMicros: '1000000000',
          realizedPnlMicros: '0',
          quantityDeltaAtoms: '-10000000000',
          costBasisDeltaMicros: '-1000000000',
          cashDeltaMicros: '1000000000',
          occurredAt: '2026-12-03T15:00:05.000Z',
          observedAt: '2026-12-03T15:00:05.000Z',
          recordedAt: '2026-12-03T15:00:05.000Z',
        })
        yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 's-stop-fill',
          brokerOrderId: 'brk-s-stop',
          clientOrderId: `${shortSeed.clientOrderId}-stop`,
          intentId: intentShort,
          symbol: 'AAPL',
          side: 'BUY',
          shortAccounting: true,
          quantityAtoms: '10000000000',
          priceAtoms: '101050000000',
          notionalMicros: '1010500000',
          costBasisMicros: '1000000000',
          realizedPnlMicros: '-10500000',
          quantityDeltaAtoms: '10000000000',
          costBasisDeltaMicros: '1000000000',
          cashDeltaMicros: '-1010500000',
          occurredAt: earlierStopAt,
          observedAt: earlierStopAt,
          recordedAt: earlierStopAt,
        })
        yield* seedExactReconciliation(sql, {
          accountId: accountA,
          recKey: 's-flat-1',
          positionObservedAt: earlierStopAt,
          reconciledAt: new Date(Date.parse(earlierStopAt) + 500).toISOString(),
          positions: [],
        })

        const freshEval = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-03',
          decision: built.decision,
          snapshotBars: built.decisionSnapshot.bars,
        })
        expect(freshEval.outcome).toBe('FRESH_ANCHOR_ALLOWED')
        expect(freshEval.stopWitness).toMatchObject({
          cycleId: shortSeed.cycleId,
          stopSource: 'NATIVE_STOP_LIMIT',
          netRealizedPnlMicros: '-10500000',
        })

        // 2. Seed a later losing SHORT PROTECTION_RELEASED closure after a PROTECTIVE_STOP cancel AFTER definingBar.barStartAt -> STALE_ANCHOR_SKIPPED!
        const releaseAt = new Date(Date.parse(definingBar.barStartAt) + 15_000).toISOString()
        const cancelAt = new Date(Date.parse(definingBar.barStartAt) + 10_000).toISOString()
        const openIntentRel = h('intent-short-release-open')
        const closeIntentRel = h('intent-short-release-close')
        const relSeed = yield* seedCycleAndEntry(sql, {
          accountId: accountA,
          generationHash: generationHashA,
          sessionDate: '2026-12-03',
          cycleKey: 'cycle-short-release',
          intentId: openIntentRel,
          symbol: 'AAPL',
          side: 'SELL',
          quantityAtoms: '5000000000',
          limitPriceMicros: '100000000',
          protection: null,
          createdAt: '2026-12-03T16:00:00.000Z',
        })
        const cycleRel = relSeed.cycleId
        const closeClientId = `bayn-${closeIntentRel.slice(0, 16)}`
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
          quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
          cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection
        ) VALUES (
          ${closeIntentRel}, 'bayn.execution-intent.v5', ${accountA}, ${closeClientId}, 'AAPL', 'BUY',
          'LIMIT', 'DAY', '5000000000', '506000000', '101200000', 'PLANNED',
          ${cancelAt}::timestamptz, ${cancelAt}::timestamptz, ${cycleRel}, 'jev',
          ${h('close-decision-rel')}, ${h('policy')}, ${generationHashA}, NULL
        )`
        yield* sql`INSERT INTO native_protection_cancel_commands (
          intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor
        ) VALUES (
          ${openIntentRel}, ${accountA}, 'brk-rel-stop-canceled', ${cancelAt}::timestamptz,
          ${sql.json({ schemaVersion: 'bayn.jev-exit-target.v5', reason: JevExitReason.ProtectiveStop })}, false
        )`
        const closeExpiresAt = '2026-12-03T20:50:00.000Z'
        const closureDoc = {
          schemaVersion: 'bayn.paper-cycle-closure.v1',
          cycleId: cycleRel,
          createdAt: cancelAt,
          expiresAt: closeExpiresAt,
          contentHash: h('closure-wrapper-rel'),
          document: {
            schemaVersion: 'bayn.paper-cycle-decision.v2',
            contentHash: h('close-decision-rel'),
            mode: 'PAPER',
            bindings: { cycleId: cycleRel, accountId: accountA },
            submissionCutoffAt: closeExpiresAt,
            expiresAt: closeExpiresAt,
            orderedIntentIds: [closeIntentRel],
            strategyDecision: {
              schemaVersion: 'bayn.jev-exit-target.v5',
              reason: JevExitReason.ProtectionReleased,
              commitDeadlineAt: closeExpiresAt,
            },
          },
        }
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${cancelAt}::timestamptz WHERE account_id = ${accountA}`
        yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
          VALUES (${cycleRel}, ${sql.json(closureDoc)}, ${cancelAt}::timestamptz, ${closeExpiresAt}::timestamptz)`
        yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 'rel-open',
          brokerOrderId: 'brk-rel-open',
          clientOrderId: relSeed.clientOrderId,
          intentId: openIntentRel,
          symbol: 'AAPL',
          side: 'SELL',
          shortAccounting: true,
          quantityAtoms: '5000000000',
          priceAtoms: '100000000000',
          notionalMicros: '500000000',
          costBasisMicros: '500000000',
          realizedPnlMicros: '0',
          quantityDeltaAtoms: '-5000000000',
          costBasisDeltaMicros: '-500000000',
          cashDeltaMicros: '500000000',
          occurredAt: '2026-12-03T16:00:05.000Z',
          observedAt: '2026-12-03T16:00:05.000Z',
          recordedAt: '2026-12-03T16:00:05.000Z',
        })
        yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 'rel-close',
          brokerOrderId: 'brk-rel-close',
          clientOrderId: closeClientId,
          intentId: closeIntentRel,
          symbol: 'AAPL',
          side: 'BUY',
          shortAccounting: true,
          quantityAtoms: '5000000000',
          priceAtoms: '101100000000',
          notionalMicros: '505500000',
          costBasisMicros: '500000000',
          realizedPnlMicros: '-5500000',
          quantityDeltaAtoms: '5000000000',
          costBasisDeltaMicros: '500000000',
          cashDeltaMicros: '-505500000',
          occurredAt: releaseAt,
          observedAt: releaseAt,
          recordedAt: releaseAt,
        })
        yield* seedExactReconciliation(sql, {
          accountId: accountA,
          recKey: 's-flat-rel',
          positionObservedAt: releaseAt,
          reconciledAt: new Date(Date.parse(releaseAt) + 500).toISOString(),
          positions: [],
        })

        const releaseEval = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-03',
          decision: built.decision,
          snapshotBars: built.decisionSnapshot.bars,
        })
        expect(releaseEval.outcome).toBe('STALE_ANCHOR_SKIPPED')
        expect(releaseEval.stopWitness).toMatchObject({
          cycleId: cycleRel,
          stopSource: 'PROTECTION_RELEASED_AFTER_STOP',
          netRealizedPnlMicros: '-5500000',
        })

        // 3. Contradictory DB evidence (missing accounting receipt on a fill preceding an EXACT flat reconciliation) fails closed!
        const badCreatedAt = new Date(Date.parse(releaseAt) + 1_000).toISOString()
        const badIntent = h('intent-bad-accounting')
        const badSeed = yield* seedCycleAndEntry(sql, {
          accountId: accountA,
          generationHash: generationHashA,
          sessionDate: '2026-12-03',
          cycleKey: 'cycle-bad-accounting',
          intentId: badIntent,
          symbol: 'AAPL',
          side: 'BUY',
          quantityAtoms: '1000000000',
          limitPriceMicros: '100000000',
          protection: null,
          createdAt: badCreatedAt,
        })
        const badFillAt = new Date(Date.parse(releaseAt) + 2_000).toISOString()
        yield* seedFillWithAccounting(sql, {
          accountId: accountA,
          fillKey: 'bad-no-receipt',
          brokerOrderId: 'brk-bad',
          clientOrderId: badSeed.clientOrderId,
          intentId: badIntent,
          symbol: 'AAPL',
          side: 'BUY',
          quantityAtoms: '1000000000',
          priceAtoms: '100000000000',
          notionalMicros: '100000000',
          costBasisMicros: '100000000',
          realizedPnlMicros: '0',
          quantityDeltaAtoms: '1000000000',
          costBasisDeltaMicros: '100000000',
          cashDeltaMicros: '-100000000',
          occurredAt: badFillAt,
          observedAt: badFillAt,
          recordedAt: null, // missing accounting receipt!
        })
        yield* seedExactReconciliation(sql, {
          accountId: accountA,
          recKey: 'bad-flat-after',
          positionObservedAt: badFillAt,
          reconciledAt: new Date(Date.parse(badFillAt) + 500).toISOString(),
          positions: [],
        })
        const contradictory = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
          accountId: accountA,
          sessionDate: '2026-12-03',
          decision: built.decision,
          snapshotBars: built.decisionSnapshot.bars,
        }).pipe(Effect.result)
        expect(Result.isFailure(contradictory)).toBe(true)

        // Synthetic integration fixture proves causal PostgreSQL witness fidelity only — NOT profitability or alpha.
        expect(built.decision.schemaVersion).toBe('bayn.jev-entry-target.v7')
      }),
    )
  })

  test('proves real PostgreSQL readProtectionEvidence latch -> PROTECTION_RELEASED cancel -> MIXED_STOP_AND_RELEASE witness (long + short)', async () => {
    await runOrThrow(
      runtime,
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedAccountPrereqs(sql, accountA, generationHashA, 1, '2026-12-03T14:30:00.000Z')
        yield* seedAccountPrereqs(sql, accountB, generationHashB, 2, '2026-12-03T14:30:00.000Z')

        for (const [index, direction] of (['long', 'short'] as const).entries()) {
          const accountId = index === 0 ? accountA : accountB
          const runId = index === 0 ? runIdA : runIdB
          const generationHash = index === 0 ? generationHashA : generationHashB
          const selectionAt = '2026-12-03T17:20:00.000Z'
          const sessionDate = '2026-12-03' as const
          const built = buildNativeReplayDecision({
            accountId,
            runId,
            sessionDate,
            observedAt: selectionAt,
            direction,
          })
          const definingBar = Result.getOrThrow(extractJevEntryDefiningBar(built.decision, built.decisionSnapshot.bars))
          const isShort = direction === 'short'
          const openSide = isShort ? ('SELL' as const) : ('BUY' as const)
          const closeSide = isShort ? ('BUY' as const) : ('SELL' as const)
          const protection = isShort
            ? {
                _tag: 'EquityShortBracket' as const,
                stopPriceMicros: '101000000',
                stopLimitPriceMicros: '101100000',
                profitLimitPriceMicros: '97000000',
              }
            : {
                _tag: 'Bracket' as const,
                stopPriceMicros: '99500000',
                stopLimitPriceMicros: '99400000',
                profitLimitPriceMicros: '103000000',
              }

          // Place partial native stop STRICTLY BEFORE definingBar.barStartAt, and residual PROTECTION_RELEASED STRICTLY AFTER definingBar.barStartAt!
          const entryAt = new Date(Date.parse(definingBar.barStartAt) - 180_000).toISOString()
          const partialStopAt = new Date(Date.parse(definingBar.barStartAt) - 30_000).toISOString()
          const cancelAt = new Date(Date.parse(definingBar.barStartAt) - 10_000).toISOString()
          const residualAt = new Date(Date.parse(definingBar.barStartAt) + 15_000).toISOString()
          const flatAt = new Date(Date.parse(residualAt) + 500).toISOString()
          const entryIntentId = h({ mixedEntry: direction })
          const closeIntentId = h({ mixedClose: direction })

          const seeded = yield* seedCycleAndEntry(sql, {
            accountId,
            generationHash,
            sessionDate,
            cycleKey: `cycle-mixed-${direction}`,
            intentId: entryIntentId,
            symbol: 'AAPL',
            side: openSide,
            quantityAtoms: '10000000000',
            limitPriceMicros: '100000000',
            protection,
            createdAt: entryAt,
          })
          yield* seedOrderRow(sql, {
            accountId,
            eventKey: `mixed-parent-${direction}`,
            brokerOrderId: `brk-mixed-parent-${direction}`,
            clientOrderId: seeded.clientOrderId,
            parentBrokerOrderId: null,
            intentId: entryIntentId,
            symbol: 'AAPL',
            side: openSide,
            orderType: 'LIMIT',
            quantityAtoms: '10000000000',
            filledQuantityAtoms: '10000000000',
            limitPriceMicros: '100000000',
            stopPriceMicros: null,
            status: 'FILLED',
            occurredAt: entryAt,
            observedAt: entryAt,
          })
          yield* seedOrderRow(sql, {
            accountId,
            eventKey: `mixed-stop-${direction}`,
            brokerOrderId: `brk-mixed-stop-${direction}`,
            clientOrderId: `${seeded.clientOrderId}-stop`,
            parentBrokerOrderId: `brk-mixed-parent-${direction}`,
            intentId: entryIntentId,
            symbol: 'AAPL',
            side: closeSide,
            orderType: 'STOP_LIMIT',
            quantityAtoms: '10000000000',
            filledQuantityAtoms: '4000000000',
            limitPriceMicros: protection.stopLimitPriceMicros,
            stopPriceMicros: protection.stopPriceMicros,
            status: 'PARTIALLY_FILLED',
            occurredAt: partialStopAt,
            observedAt: partialStopAt,
          })
          yield* seedFillWithAccounting(sql, {
            accountId,
            fillKey: `mixed-open-${direction}`,
            brokerOrderId: `brk-mixed-parent-${direction}`,
            clientOrderId: seeded.clientOrderId,
            intentId: entryIntentId,
            symbol: 'AAPL',
            side: openSide,
            shortAccounting: isShort,
            quantityAtoms: '10000000000',
            priceAtoms: '100000000000',
            notionalMicros: '1000000000',
            costBasisMicros: '1000000000',
            realizedPnlMicros: '0',
            quantityDeltaAtoms: isShort ? '-10000000000' : '10000000000',
            costBasisDeltaMicros: isShort ? '-1000000000' : '1000000000',
            cashDeltaMicros: isShort ? '1000000000' : '-1000000000',
            occurredAt: entryAt,
            observedAt: entryAt,
            recordedAt: entryAt,
          })
          const partialStopFill = yield* seedFillWithAccounting(sql, {
            accountId,
            fillKey: `mixed-partial-stop-${direction}`,
            brokerOrderId: `brk-mixed-stop-${direction}`,
            clientOrderId: `${seeded.clientOrderId}-stop`,
            intentId: entryIntentId,
            symbol: 'AAPL',
            side: closeSide,
            shortAccounting: isShort,
            quantityAtoms: '4000000000',
            priceAtoms: isShort ? '101050000000' : '99500000000',
            notionalMicros: isShort ? '404200000' : '398000000',
            costBasisMicros: '400000000',
            realizedPnlMicros: isShort ? '-4200000' : '-2000000',
            quantityDeltaAtoms: isShort ? '4000000000' : '-4000000000',
            costBasisDeltaMicros: isShort ? '400000000' : '-400000000',
            cashDeltaMicros: isShort ? '-404200000' : '398000000',
            occurredAt: partialStopAt,
            observedAt: partialStopAt,
            recordedAt: partialStopAt,
          })

          // Confirm real PostgreSQL db/jev-position-postgres latches exitRequestedAt from the accounted native partial stop.
          const protectionEvidence = yield* readProtectionEvidence(
            sql,
            seeded.cycleId,
            seeded.decisionHash,
            currentProtectionEvidenceVersion,
            cancelAt,
            'AAPL',
          )
          expect(protectionEvidence.exitRequestedAt).toBe(partialStopAt)
          expect(protectionEvidence.profitExitRequested).toBe(false)

          // Protection interpreter records residual cancellation with reason PROTECTION_RELEASED (not PROTECTIVE_STOP).
          const closeClientId = `bayn-${closeIntentId.slice(0, 16)}`
          yield* sql`INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
            cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection
          ) VALUES (
            ${closeIntentId}, 'bayn.execution-intent.v5', ${accountId}, ${closeClientId}, 'AAPL', ${closeSide},
            'LIMIT', 'DAY', '6000000000', ${isShort ? '612000000' : '588000000'}, ${isShort ? '102000000' : '98000000'}, 'PLANNED',
            ${cancelAt}::timestamptz, ${cancelAt}::timestamptz, ${seeded.cycleId}, 'jev',
            ${h({ mixedCloseDec: direction })}, ${h('policy')}, ${generationHash}, NULL
          )`
          yield* sql`INSERT INTO native_protection_cancel_commands (
            intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor
          ) VALUES (
            ${entryIntentId}, ${accountId}, ${`brk-mixed-stop-${direction}`}, ${cancelAt}::timestamptz,
            ${sql.json({ schemaVersion: 'bayn.jev-exit-target.v5', reason: JevExitReason.ProtectionReleased })}, false
          )`
          const closeExpiresAt = `${sessionDate}T20:50:00.000Z`
          const closureDoc = {
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId: seeded.cycleId,
            createdAt: cancelAt,
            expiresAt: closeExpiresAt,
            contentHash: h({ mixedClosureWrapper: direction }),
            document: {
              schemaVersion: 'bayn.paper-cycle-decision.v2',
              contentHash: h({ mixedCloseDec: direction }),
              mode: 'PAPER',
              bindings: { cycleId: seeded.cycleId, accountId },
              submissionCutoffAt: closeExpiresAt,
              expiresAt: closeExpiresAt,
              orderedIntentIds: [closeIntentId],
              strategyDecision: {
                schemaVersion: 'bayn.jev-exit-target.v5',
                reason: JevExitReason.ProtectionReleased,
                commitDeadlineAt: closeExpiresAt,
              },
            },
          }
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${cancelAt}::timestamptz WHERE account_id = ${accountId}`
          yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
            VALUES (${seeded.cycleId}, ${sql.json(closureDoc)}, ${cancelAt}::timestamptz, ${closeExpiresAt}::timestamptz)`

          const residualFill = yield* seedFillWithAccounting(sql, {
            accountId,
            fillKey: `mixed-residual-${direction}`,
            brokerOrderId: `brk-mixed-residual-${direction}`,
            clientOrderId: closeClientId,
            intentId: closeIntentId,
            symbol: 'AAPL',
            side: closeSide,
            shortAccounting: isShort,
            quantityAtoms: '6000000000',
            priceAtoms: isShort ? '102000000000' : '98000000000',
            notionalMicros: isShort ? '612000000' : '588000000',
            costBasisMicros: '600000000',
            realizedPnlMicros: '-12000000',
            quantityDeltaAtoms: isShort ? '6000000000' : '-6000000000',
            costBasisDeltaMicros: isShort ? '600000000' : '-600000000',
            cashDeltaMicros: isShort ? '-612000000' : '588000000',
            occurredAt: residualAt,
            observedAt: residualAt,
            recordedAt: residualAt,
          })
          yield* seedExactReconciliation(sql, {
            accountId,
            recKey: `mixed-flat-${direction}`,
            positionObservedAt: residualAt,
            reconciledAt: flatAt,
            positions: [],
          })

          // Because residual release filled AFTER definingBar.barStartAt, the defining bar is STALE and must be skipped!
          const evaluation = yield* evaluateReplayFreshAnchorFromPostgres(sql, freshAnchorControl, {
            accountId,
            sessionDate,
            decision: built.decision,
            snapshotBars: built.decisionSnapshot.bars,
          })
          expect(evaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')
          expect(evaluation.stopWitness).toMatchObject({
            cycleId: seeded.cycleId,
            stopSource: 'MIXED_STOP_AND_RELEASE',
            lastStopFillAt: residualFill.srcTs,
            netRealizedPnlMicros: isShort ? '-16200000' : '-14000000',
          })
          expect(evaluation.stopWitness?.fillEventIds).toEqual(
            [partialStopFill.eventId, residualFill.eventId].toSorted(),
          )

          // Report evidence extracted from PostgreSQL must resolve to the exact same MIXED_STOP_AND_RELEASE witness.
          const reportEvidence = yield* readReplayFreshAnchorReportEvidence(sql, accountId)
          expect(
            Result.isSuccess(
              Schema.decodeUnknownResult(ReplayFreshAnchorEvidenceSchema, strictParseOptions)(reportEvidence),
            ),
          ).toBe(true)
          const fromReport = Result.getOrThrow(
            resolveFreshAnchorStopWitnessFromFacts({
              accountId,
              symbol: 'AAPL',
              sessionDate,
              selectionAt,
              orders: reportEvidence.orders,
              fills: reportEvidence.fills,
              closures: [
                {
                  cycleId: seeded.cycleId,
                  decisionHash: h({ mixedCloseDec: direction }),
                  orderedIntentIds: [closeIntentId],
                  strategySchemaVersion: 'bayn.jev-exit-target.v5',
                  exitReason: JevExitReason.ProtectionReleased,
                },
              ],
              protectionCancels: reportEvidence.protectionCancels,
              reconciliations: reportEvidence.reconciliations.map((row) =>
                toFreshAnchorReconciliationFact(row, 'AAPL'),
              ),
            }),
          )
          expect(fromReport).toEqual(evaluation.stopWitness)
        }
      }),
    )
  })
})

import { zstdDecompressSync } from 'node:zlib'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Deferred, Fiber, Layer, Logger, ManagedRuntime, Option, Redacted, Result, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import jevExitAdviceV2 from '../../migrations/0297_jev_exit_advice_v2'
import {
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { sourceTimestamp } from '../broker/observations'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { makeCycleStore } from '../cycle/store/postgres'
import { executeNativeExecutionAdvance } from '../composition/native-execution-runtime'
import { Authority, KillState, OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { ExecutionControllerStatusStore, ExecutionControllerStatusStoreError } from '../execution/controller-status'
import { ExecutionControllerStatusStoreLive } from './execution-controller-status-postgres'
import { clientOrderIdForIntentId, IntentStore } from '../execution/intents/domain'
import { IntentStoreLive } from '../execution/intents/postgres'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { readProtectionRelease } from '../execution/protection-release'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence, WriterFenceLive } from '../execution/writer-fence'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result, sha256 } from '../hash'
import { InferencePurpose } from '../inference-costs'
import { makeInferenceExpenseQuote } from '../inference-expense'
import { backdatedInferenceExpenseRateCard } from '../inference-expense.test-support'
import { makeInferenceExpenseStore } from '../inference-expense-postgres'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel } from '../jev/contract'
import { JevClient, JevClientLive } from '../jev/client'
import { decideJevExit, JevExitReason, jevPlanMaximumHoldDueAt, makeJevExitTargetSchema } from '../jev/exit'
import {
  JevExitAdviceStore,
  buildJevExitAdviceRequest,
  prepareJevExitAdviceQuote,
  computeJevExitAdviceSnapshotId,
  isIncumbentExitAdviceFacts,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdviceCooldownMinutes,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  type ExitAdviceStepDispatch,
  verifyJevExitAdviceTrigger,
  evaluateJevExitAdviceResponse,
} from '../jev/exit-advice'
import { deriveJevExitConsultationOutcome } from '../jev/exit-advice-reporting'
import {
  executeJevExitAdviceInference,
  executeJevPositionExitConsultation,
  makeJevExitContextLoader,
  prepareJevPositionExitConsultation,
} from '../jev/exit-consultation'
import { decideJevPositionHold, type JevPositionHold } from '../jev/hold'
import {
  compileResearchOpeningRangePolicy,
  createOpeningRangeBreakoutSetup,
} from '../jev/setups/opening-range-breakout/registration'
import { compileServingPolicy, incumbentXenonServingPolicy } from '../jev/setups/index'
import { XENON_ORDER_TAGS } from '../strategy/xenon-intraday-core/signals'
import { xenonTestSession } from '../jev/xenon-observed.test-support'
import { adverseClosingQuotePrices, executionMarketDataBinding } from '../observe-composition/intraday-market-data'
import { intradayReferencePrices } from '../observe-composition/decision-builder/reference-prices'
import { executionRiskContext, reduceRiskInputs } from '../observe-composition/decision-builder/risk-inputs'
import { constructExecutionDecision } from '../shadow-decision'
import { verifyJevExitTargetOnce } from '../shadow-decision-contract'
import { planTargets, quoteBoundTargetPlannerInputSchemaVersion } from '../target-planner'
import { valkeyFixture } from '../testing/valkey-fixture'
import { makeBrokerObservationStore } from './broker-observations'
import { makeExecutionCycleClosure } from './execution-cycle-closure'
import { makeExecutionCycleClosureStoreWithOptions } from './execution-cycle-closure-postgres'
import { readProtectionEvidence } from './jev-position-postgres'
import {
  deferProtectionReleaseProofToAdmission,
  readCurrentProtectionClose,
  readPendingProtectionReleaseCycleId,
  readProtectionReleaseBasis,
  readProtectionSubmit,
  recordProtectionReleaseProof,
  withCurrentProtectionReleaseProof,
  withDeferredProtectionReleaseProofAdmission,
} from './protection-release'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { quantityScale } from '../quantity'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, currentProtectionEvidenceVersion } from '../jev/portfolio'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
} from '../jev/protocol'
import { IntradaySnapshotPurpose, type IntradayBar, type IntradayQuote } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  migratePostgresSchemaWhere,
  resetAndMigratePostgresSchema,
  resetAndMigratePostgresSchemaWhere,
} from '../testing/postgres-schema.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { utcInstantFromEpochMillis } from '../time'
import { jevPricingQuery } from '../jev/runtime'
import {
  makeJevExitAdviceStore,
  verifyExitAdviceExecutionFence,
  readJevConsultationMetrics,
  recordedExitAuthorization,
} from './jev-exit-advice-postgres'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const v61 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV61Document))
const accountId = 'v60-exit-advice-pg-test'
const generationHash = '1'.repeat(64)
const parentGenerationHash = '2'.repeat(64)
const fillAt = '2026-09-04T14:31:00.000Z'
const baseObservedAt = '2026-09-04T14:47:10.000Z'

const makeRawResponse = (
  request: ReturnType<typeof buildJevExitAdviceRequest> extends Result.Result<infer T, unknown>
    ? T extends { readonly request: infer R }
      ? R
      : never
    : never,
) => {
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  const regime = {
    favorable_continuation: 0.05,
    orderly_pullback: 0.05,
    stalled_drift: 0.15,
    adverse_reversal: 0.75,
  }
  const probs = { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 }
  return {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
      [q.trajectoryRegime]: { type: 'choice', choice: 'adverse_reversal', confidence: 0.85, probabilities: regime },
      [q.thesisIntact]: { type: 'noul', noul: 0.15 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: 0.85 },
      [q.continuationLikely]: { type: 'noul', noul: 0.15 },
      [q.participationQuality]: {
        type: 'score',
        score: Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0),
        confidence: 0.9,
        probabilities: probs,
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: 0.2 },
    },
    usage: { input_tokens: 420, output_tokens: 32 },
  }
}

const makeBars = (symbol: string, startIso: string, closes: readonly number[]): IntradayBar[] => {
  const startMs = Date.parse(startIso)
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt: utcInstantFromEpochMillis(startMs + idx * 60_000),
      ingestedAt: utcInstantFromEpochMillis(startMs + (idx + 1) * 60_000),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high: Math.max(open, close) + 0.01,
      low: Math.min(open, close) - 0.01,
      close,
      volume: 1000,
      vwap: close,
      tradeCount: '10',
    }
  })
}

const makeQuote = (symbol: string, bidPrice: number, askPrice: number, eventAt: string): IntradayQuote => ({
  provider: 'alpaca',
  universeId: 'test',
  universeSymbolHash: '0'.repeat(64),
  feed: 'iex',
  marketSession: 'regular',
  delayClass: 'real_time_exchange_only',
  symbol,
  eventAt,
  ingestedAt: eventAt,
  sourceTopic: 'quotes',
  sourcePartition: 0,
  sourceOffset: '1',
  schemaVersion: 1,
  bidPrice,
  askPrice,
  bidSize: 500,
  askSize: 500,
})

const seedV60CycleAndAuthority = (native: ReturnType<typeof nativeJevFixture>, targetAccountId: string = accountId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const state = native.portfolio.brokerState
    const r = state.reconciliation
    const initialAt = new Date(Date.parse(fillAt) - 2000).toISOString()
    const policy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(targetAccountId, v60.universe))
    const policyHash = yield* Effect.fromResult(canonicalHashV1Result(policy))
    const paramHash = yield* Effect.fromResult(canonicalHashV1Result(v60))
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
      VALUES (${parentGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,${initialAt})
      ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
      VALUES (${r.reconciliationId},${r.schemaVersion},${targetAccountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${fillAt})
      ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO authority_generations(
      generation_hash,schema_version,activation_schema_version,previous_generation_hash,maximum,authority_version,
      activation_source_revision,activation_image_repository,activation_image_digest,
      strategy_name,strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,strategy_protocol_hash,
      account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,
      risk_policy_hash,proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash,activated_at
    ) VALUES (
      ${generationHash},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',${parentGenerationHash},'PAPER',2,
      ${fixtureRuntime.provenance.sourceRevision},${fixtureRuntime.provenance.image.repository},${fixtureRuntime.provenance.image.digest},
      'jev',${fixtureRuntime.provenance.strategy.behaviorHash},${paramHash},${v60.schemaVersion},${native.draft.identity.strategyProtocolHash},
      ${targetAccountId},'bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca',${BrokerEnvironment.Sandbox},
      ${policyHash},${'8'.repeat(64)},${r.reconciliationId},${r.contentHash},${'7'.repeat(64)},${fillAt}
    ) ON CONFLICT DO NOTHING`
    const cycleStore = yield* makeCycleStore()
    yield* cycleStore.acquire(native.draft, fillAt)
    return native.draft.identity.cycleId
  })

const seedV61CycleAndAuthority = (
  native: ReturnType<typeof nativeJevFixture>,
  targetAccountId: string = accountId,
  acquireAt: string = fillAt,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const state = native.portfolio.brokerState
    const r = state.reconciliation
    const initialAt = new Date(Date.parse(acquireAt) - 2000).toISOString()
    const policy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(targetAccountId, v61.universe))
    const policyHash = yield* Effect.fromResult(canonicalHashV1Result(policy))
    const paramHash = yield* Effect.fromResult(canonicalHashV1Result(v61))
    expect(native.draft.identity.strategyProtocolHash).toBe(candidateJevProtocolV61Identity.protocolHash)
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
      VALUES (${parentGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,${initialAt})
      ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
      VALUES (${r.reconciliationId},${r.schemaVersion},${targetAccountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${acquireAt})
      ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO authority_generations(
      generation_hash,schema_version,activation_schema_version,previous_generation_hash,maximum,authority_version,
      activation_source_revision,activation_image_repository,activation_image_digest,
      strategy_name,strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,strategy_protocol_hash,
      account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,
      risk_policy_hash,proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash,activated_at
    ) VALUES (
      ${generationHash},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',${parentGenerationHash},'PAPER',2,
      ${fixtureRuntime.provenance.sourceRevision},${fixtureRuntime.provenance.image.repository},${fixtureRuntime.provenance.image.digest},
      'jev',${candidateJevProtocolV61Identity.behaviorHash},${paramHash},${v61.schemaVersion},${candidateJevProtocolV61Identity.protocolHash},
      ${targetAccountId},'bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca',${BrokerEnvironment.Sandbox},
      ${policyHash},${'8'.repeat(64)},${r.reconciliationId},${r.contentHash},${'7'.repeat(64)},${acquireAt}
    ) ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO authority_state (
      singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
    ) VALUES (true, 'bayn.paper-authority.v1', ${parentGenerationHash}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${initialAt})`
    yield* sql`UPDATE authority_state SET
      generation_hash = ${generationHash},
      maximum = 'PAPER',
      effective = 'PAPER',
      kill_state = 'CLEAR',
      reason = NULL,
      version = 2,
      updated_at = ${acquireAt}
    WHERE singleton`
    const cycleStore = yield* makeCycleStore()
    yield* cycleStore.acquire(native.draft, acquireAt)
    return native.draft.identity.cycleId
  })

describePostgres('Jev exit advice PostgreSQL persistence and expense attribution', () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    PgClient.PgClient | SqlClient.SqlClient | Layer.Success<typeof NodeServices.layer>,
    unknown
  >

  beforeAll(() => {
    const url = new URL(baynTestPostgresUrl!)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test')) {
      throw new Error('Exit advice PG integration test requires a local _test database')
    }
    runtime = ManagedRuntime.make(
      PgClient.layer({ url: Redacted.make(baynTestPostgresUrl!), maxConnections: 2 }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    )
  })

  afterAll(async () => {
    await runtime?.dispose()
  })

  const buildRequestForSlot = (
    native: ReturnType<typeof nativeJevFixture>,
    cycleId: string,
    checkpointMinuteEndAt: string,
    observedAt: string,
    stepRatio = 0.0003,
    protocol: typeof v60 | typeof v61 = v60,
  ) => {
    if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
    const symbol = native.portfolio.entryFills[0]!.symbol
    const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
    const entryPrice =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    const short = isShortExitPlan(exitPlan)
    const closes = Array.from({ length: 16 }, (_, i) =>
      short ? entryPrice * (1 + i * stepRatio) : entryPrice * (1 - i * stepRatio),
    )
    const lastClose = closes.at(-1)!
    const quote = makeQuote(symbol, lastClose - 0.01, lastClose + 0.01, observedAt)
    const contextSnapshot = {
      bars: makeBars(symbol, fillAt, closes),
      quotes: [quote],
      trades: [],
      latestQuotes: { [symbol]: quote },
      manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: 'b'.repeat(64) },
    } as unknown as StrategyMarketSnapshot
    const facts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol,
        symbol,
        observedAt,
        exitAt: '2026-09-04T20:00:00.000Z',
        quote,
      }),
    ).withMarketContext(contextSnapshot)
    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
    const snapshotId = Result.getOrThrow(
      computeJevExitAdviceSnapshotId({
        cycleId,
        entryDecisionHash: native.portfolio.entryDecisionHash,
        symbol,
        checkpointMinuteEndAt,
        contextSnapshotId: contextSnapshot.manifest.snapshotId,
        factsHash,
      }),
    )
    const evalRequest = Result.getOrThrow(
      makeJevExitAdviceEvaluationRequest({
        cycleId,
        authorityGenerationHash: generationHash,
        snapshotId,
        symbol,
        observedAt,
        expiresAt: new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString(),
        requestHash: built.requestHash,
        request: built.request,
      }),
    )
    return {
      symbol,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      contextSnapshotId: contextSnapshot.manifest.snapshotId,
      facts,
      factsHash,
      evalRequest,
      rawResponse: makeRawResponse(built.request),
    }
  }

  test('persists v1 MANAGE rows, enforces dedup and 12-call cap, freezes expense quote, and rejects invalid v1 rows', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const store = yield* makeJevExitAdviceStore
        const expenseStore = makeInferenceExpenseStore(sql, accountId, '2026-01-01')

        // Slot 1: RECEIVED outcome
        const slot1Minute = '2026-09-04T14:47:00.000Z'
        const slot1 = buildRequestForSlot(native, cycleId, slot1Minute, baseObservedAt)
        const claim1 = yield* store.claimRequest({
          request: slot1.evalRequest,
          entryDecisionHash: slot1.entryDecisionHash,
          checkpointMinuteEndAt: slot1Minute,
        })
        expect(claim1).toBe('CLAIMED')

        // Duplicate claim in same slot must be rejected
        const dup = yield* store.claimRequest({
          request: slot1.evalRequest,
          entryDecisionHash: slot1.entryDecisionHash,
          checkpointMinuteEndAt: slot1Minute,
        })
        expect(dup).toBe('DUPLICATE')
        const afterTimeout = buildRequestForSlot(native, cycleId, slot1Minute, '2026-09-04T14:47:34.000Z')
        expect(afterTimeout.evalRequest.requestId).not.toBe(slot1.evalRequest.requestId)
        expect(
          yield* store.claimRequest({
            request: afterTimeout.evalRequest,
            entryDecisionHash: slot1.entryDecisionHash,
            checkpointMinuteEndAt: slot1Minute,
          }),
        ).toBe('DUPLICATE')

        const decoded = Result.getOrThrow(decodeJevResponse(slot1.evalRequest.request, slot1.rawResponse))
        const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
        const startedAt = '2026-09-04T14:47:10.050Z'
        const completedAt = '2026-09-04T14:47:10.200Z'
        const inference = {
          requestHash: slot1.evalRequest.requestHash,
          responseHash,
          startedAt,
          completedAt,
          response: authenticateJevResponse(slot1.evalRequest.requestHash, responseHash, decoded),
        }
        const receipt1 = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot1.evalRequest, {
            startedAt,
            completedAt,
            outcome: { status: 'RECEIVED', inference },
          }),
        )
        const resolution1 = Result.getOrThrow(makeJevExitAdviceResolution(slot1.evalRequest, receipt1))
        const binding = {
          cycleId,
          symbol: slot1.evalRequest.symbol,
          authorityGenerationHash: generationHash,
          entryDecisionHash: slot1.entryDecisionHash,
          checkpointMinuteEndAt: slot1Minute,
          requestId: slot1.evalRequest.requestId,
          receiptHash: receipt1.receiptHash,
          factsHash: slot1.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          subreason: 'FAILED_THESIS',
        }
        const mayRelease = (key: typeof binding) =>
          sql<{ allowed: boolean }>`SELECT ${recordedExitAuthorization(sql, key)} AS allowed`.pipe(
            Effect.map((rows) => rows[0]?.allowed),
          )
        expect(yield* mayRelease(binding)).toBe(false)
        yield* store.recordOutcome({
          request: slot1.evalRequest,
          receipt: receipt1,
          resolution: resolution1,
          entryDecisionHash: slot1.entryDecisionHash,
          checkpointMinuteEndAt: slot1Minute,
          factsHash: slot1.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: slot1.contextSnapshotId,
          facts: slot1.facts,
        })

        // Replaying identical recordOutcome reconciles idempotently by request_id (1 row each).
        yield* store.recordOutcome({
          request: slot1.evalRequest,
          receipt: receipt1,
          resolution: resolution1,
          entryDecisionHash: slot1.entryDecisionHash,
          checkpointMinuteEndAt: slot1Minute,
          factsHash: slot1.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: slot1.contextSnapshotId,
          facts: slot1.facts,
        })
        const [{ evalCount }] = yield* sql<{ evalCount: number }>`
          SELECT count(*)::integer AS "evalCount" FROM jev_exit_advice_evaluations WHERE request_id = ${slot1.evalRequest.requestId}
        `
        expect(evalCount).toBe(1)

        // Conflicting replay for the same request_id must fail closed.
        const conflictErr = yield* Effect.exit(
          store.recordOutcome({
            request: slot1.evalRequest,
            receipt: receipt1,
            resolution: resolution1,
            entryDecisionHash: slot1.entryDecisionHash,
            checkpointMinuteEndAt: slot1Minute,
            factsHash: slot1.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'PROTECT_WINNER',
            contextSnapshotId: slot1.contextSnapshotId,
            facts: slot1.facts,
          }),
        )
        expect(conflictErr._tag).toBe('Failure')

        expect(yield* mayRelease(binding)).toBe(true)
        expect(yield* mayRelease({ ...binding, symbol: 'OTHER' })).toBe(false)
        expect(yield* mayRelease({ ...binding, receiptHash: '0'.repeat(64) })).toBe(false)
        expect(yield* mayRelease({ ...binding, authorityGenerationHash: parentGenerationHash })).toBe(false)
        expect(yield* mayRelease({ ...binding, entryDecisionHash: '0'.repeat(64) })).toBe(false)
        expect(yield* mayRelease({ ...binding, factsHash: '0'.repeat(64) })).toBe(false)

        // Verify enqueue_inference_expense_source() queued v1 request and expenseStore freezes v1 quote with purpose MANAGE
        const sources = yield* expenseStore.newSources
        const exitSource = sources.find((s) => s.requestId === slot1.evalRequest.requestId)
        expect(exitSource).toBeDefined()
        const quote = Result.getOrThrow(makeInferenceExpenseQuote(exitSource!, backdatedInferenceExpenseRateCard))
        yield* expenseStore.freeze([quote])
        expect(quote.schemaVersion).toBe('bayn.inference-expense-quote.v1')
        expect(quote.line.purpose).toBe(InferencePurpose.Manage)
        expect(quote.line.model).toBe(jevModel)
        expect(quote.line.inputTokens).toBe('420')

        // Fill remaining 11 distinct slots respecting progressive 5/10/15m transactional cooldowns and FAILED receipts
        let lastClaimedMs = Date.parse(slot1Minute)
        for (let i = 1; i < JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION; i++) {
          const cooldownMinutes = jevExitAdviceCooldownMinutes(i)
          const tooEarlyMs = lastClaimedMs + (cooldownMinutes - 1) * 60_000
          const tooEarlySlot = buildRequestForSlot(
            native,
            cycleId,
            utcInstantFromEpochMillis(tooEarlyMs),
            utcInstantFromEpochMillis(tooEarlyMs + 10_000),
          )
          expect(
            yield* store.claimRequest({
              request: tooEarlySlot.evalRequest,
              entryDecisionHash: tooEarlySlot.entryDecisionHash,
              checkpointMinuteEndAt: utcInstantFromEpochMillis(tooEarlyMs),
            }),
          ).toBe('DUPLICATE')

          const minuteMs = lastClaimedMs + cooldownMinutes * 60_000
          const slotMinute = utcInstantFromEpochMillis(minuteMs)
          const obsAt = utcInstantFromEpochMillis(minuteMs + 10_000)
          const slot = buildRequestForSlot(native, cycleId, slotMinute, obsAt)
          const claimed = yield* store.claimRequest({
            request: slot.evalRequest,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
          })
          expect(claimed).toBe('CLAIMED')
          lastClaimedMs = minuteMs
          const failedReceipt = Result.getOrThrow(
            makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
              startedAt: utcInstantFromEpochMillis(minuteMs + 10_050),
              completedAt: utcInstantFromEpochMillis(minuteMs + 10_200),
              outcome: {
                status: 'FAILED',
                failure: JevFailure.Timeout,
                httpStatus: null,
                responseHash: null,
                rejectedResponse: null,
              },
            }),
          )
          const failedResolution = Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, failedReceipt))
          yield* store.recordOutcome({
            request: slot.evalRequest,
            receipt: failedReceipt,
            resolution: failedResolution,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
            factsHash: slot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'HOLD',
            subreason: null,
          })
        }

        // 13th distinct slot must hit the durable 12-call cap even far after cooldown
        const capMinuteMs = lastClaimedMs + 60 * 60_000
        const capSlot = buildRequestForSlot(
          native,
          cycleId,
          utcInstantFromEpochMillis(capMinuteMs),
          utcInstantFromEpochMillis(capMinuteMs + 10_000),
        )
        expect(
          yield* store.claimRequest({
            request: capSlot.evalRequest,
            entryDecisionHash: capSlot.entryDecisionHash,
            checkpointMinuteEndAt: utcInstantFromEpochMillis(capMinuteMs),
          }),
        ).toBe('DUPLICATE')
        expect(
          yield* store.readPositionHistory({
            cycleId,
            entryDecisionHash: capSlot.entryDecisionHash,
            symbol: capSlot.symbol,
            checkpointMinuteEndAt: utcInstantFromEpochMillis(capMinuteMs),
          }),
        ).toEqual({
          evaluationCount: JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
          latestCheckpointMinuteEndAt: utcInstantFromEpochMillis(lastClaimedMs),
        })

        // Check constraint rejects invalid v1 request with wrong model or non-MANAGE purpose
        const wrongModelId = 'a'.repeat(64)
        const wrongModel = {
          ...slot1.evalRequest,
          requestId: wrongModelId,
          snapshotId: 'b'.repeat(64),
          request: { ...slot1.evalRequest.request, model: 'jev-1.14.0' },
        }
        const wrongModelErr = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${wrongModelId}, ${cycleId}, ${generationHash}, ${sql.json(wrongModel)})`,
        )
        expect(wrongModelErr._tag).toBe('Failure')

        const wrongPurposeId = 'c'.repeat(64)
        const wrongPurpose = {
          ...slot1.evalRequest,
          requestId: wrongPurposeId,
          snapshotId: 'd'.repeat(64),
          request: {
            ...slot1.evalRequest.request,
            state: {
              ...(slot1.evalRequest.request.state as Record<string, unknown>),
              task: { decisionPurpose: 'ENTRY' },
            },
          },
        }
        const wrongPurposeErr = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${wrongPurposeId}, ${cycleId}, ${generationHash}, ${sql.json(wrongPurpose)})`,
        )
        expect(wrongPurposeErr._tag).toBe('Failure')
        const missingPurpose = {
          ...wrongPurpose,
          request: { ...wrongPurpose.request, state: { ...wrongPurpose.request.state, task: {} } },
        }
        const missing = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${wrongPurposeId}, ${cycleId}, ${generationHash}, ${sql.json(missingPurpose)})`,
        )
        expect(missing._tag).toBe('Failure')

        // Future checkpointMinuteEndAt (> observedAt) must fail closed
        const futureClaimErr = yield* Effect.exit(
          store.claimRequest({
            request: slot1.evalRequest,
            entryDecisionHash: slot1.entryDecisionHash,
            checkpointMinuteEndAt: utcInstantFromEpochMillis(Date.parse(slot1.evalRequest.observedAt) + 60_000),
          }),
        )
        expect(futureClaimErr._tag).toBe('Failure')
      }),
    )
  })

  test('enforces concurrent double-claim race safety, crash recovery, monotonic cache isolation, and indexed <8s lookup', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const storeA = yield* makeJevExitAdviceStore
        const storeB = yield* makeJevExitAdviceStore

        const slotMinute = '2026-09-04T14:47:00.000Z'
        const slotA = buildRequestForSlot(native, cycleId, slotMinute, '2026-09-04T14:47:10.000Z')
        const slotB = buildRequestForSlot(native, cycleId, slotMinute, '2026-09-04T14:47:11.000Z')

        // Concurrent double-claim race across two independent store instances -> exactly 1 CLAIMED, 1 DUPLICATE
        const [resA, resB] = yield* Effect.all(
          [
            storeA.claimRequest({
              request: slotA.evalRequest,
              entryDecisionHash: slotA.entryDecisionHash,
              checkpointMinuteEndAt: slotMinute,
            }),
            storeB.claimRequest({
              request: slotB.evalRequest,
              entryDecisionHash: slotB.entryDecisionHash,
              checkpointMinuteEndAt: slotMinute,
            }),
          ],
          { concurrency: 2 },
        )
        expect([resA, resB].toSorted()).toEqual(['CLAIMED', 'DUPLICATE'])

        // Crash recovery: claim committed without recordOutcome -> fresh store sees count=1 and blocks within 5m cooldown
        const freshStore = yield* makeJevExitAdviceStore
        const recovered = yield* freshStore.readPositionHistory({
          cycleId,
          entryDecisionHash: slotA.entryDecisionHash,
          symbol: slotA.symbol,
          checkpointMinuteEndAt: '2026-09-04T14:49:00.000Z',
        })
        expect(recovered).toEqual({
          evaluationCount: 1,
          latestCheckpointMinuteEndAt: slotMinute,
        })
        const withinCooldown = buildRequestForSlot(
          native,
          cycleId,
          '2026-09-04T14:51:00.000Z',
          '2026-09-04T14:51:10.000Z',
        )
        expect(
          yield* freshStore.claimRequest({
            request: withinCooldown.evalRequest,
            entryDecisionHash: withinCooldown.entryDecisionHash,
            checkpointMinuteEndAt: '2026-09-04T14:51:00.000Z',
          }),
        ).toBe('DUPLICATE')
        const authorized = yield* sql<{ allowed: boolean }>`SELECT ${recordedExitAuthorization(sql, {
          cycleId,
          symbol: slotA.symbol,
          authorityGenerationHash: generationHash,
          entryDecisionHash: slotA.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
          requestId: slotA.evalRequest.requestId,
          receiptHash: '0'.repeat(64),
          factsHash: slotA.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          subreason: 'FAILED_THESIS',
        })} AS allowed`
        expect(authorized[0]?.allowed).toBe(false)

        // After 5m cooldown elapses, claim succeeds cleanly
        const afterCooldown = buildRequestForSlot(
          native,
          cycleId,
          '2026-09-04T14:52:00.000Z',
          '2026-09-04T14:52:10.000Z',
        )
        expect(
          yield* freshStore.claimRequest({
            request: afterCooldown.evalRequest,
            entryDecisionHash: afterCooldown.entryDecisionHash,
            checkpointMinuteEndAt: '2026-09-04T14:52:00.000Z',
          }),
        ).toBe('CLAIMED')

        const [{ count }] = yield* sql<{ count: number }>`
          SELECT count(*)::integer AS count FROM jev_exit_advice_claims
          WHERE cycle_id = ${cycleId}
            AND entry_decision_hash = ${slotA.entryDecisionHash}
            AND symbol = ${slotA.symbol}
        `
        expect(count).toBe(2)

        // Monotonic per-instance cache short-circuits cooldown reads with zero SQL round-trips
        let historyQueries = 0
        const countingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const strings = argArray[0] as TemplateStringsArray | undefined
            if (Array.isArray(strings) && strings.join('?').includes('FROM jev_exit_advice_claims')) {
              historyQueries += 1
            }
            return Reflect.apply(target as (...args: unknown[]) => unknown, thisArg, argArray)
          },
        }) as PgClient.PgClient
        const cachedStore = yield* makeJevExitAdviceStore.pipe(Effect.provideService(PgClient.PgClient, countingSql))
        // First read misses cache -> 1 query
        yield* cachedStore.readPositionHistory({
          cycleId,
          entryDecisionHash: slotA.entryDecisionHash,
          symbol: slotA.symbol,
          checkpointMinuteEndAt: '2026-09-04T14:53:00.000Z',
        })
        expect(historyQueries).toBe(1)
        // Repeat reads during cooldown (14:53..14:56 < 14:52 + 5m = 14:57) -> 0 extra queries
        for (const min of ['14:54', '14:55', '14:56']) {
          const hist = yield* cachedStore.readPositionHistory({
            cycleId,
            entryDecisionHash: slotA.entryDecisionHash,
            symbol: slotA.symbol,
            checkpointMinuteEndAt: `2026-09-04T${min}:00.000Z`,
          })
          expect(hist.evaluationCount).toBe(2)
        }
        expect(historyQueries).toBe(1)
        // Once cooldown elapses (14:57), re-queries PostgreSQL
        yield* cachedStore.readPositionHistory({
          cycleId,
          entryDecisionHash: slotA.entryDecisionHash,
          symbol: slotA.symbol,
          checkpointMinuteEndAt: '2026-09-04T14:57:00.000Z',
        })
        expect(historyQueries).toBe(2)

        // Verify SET LOCAL statement_timeout = 5000ms (<8s) takes effect inside transaction and does not leak
        const txTimeout = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL statement_timeout = '5000ms'`
            const [row] = yield* sql<{ t: string }>`SELECT current_setting('statement_timeout') AS t`
            return row?.t
          }),
        )
        expect(txTimeout).toBe('5s')

        // Seed 500+ distractor claim rows and verify indexed PK scan (no Seq Scan)
        yield* sql`
          INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          SELECT
            'e' || lpad(to_hex(g), 63, '0'),
            ${cycleId},
            ${generationHash},
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(${sql.json(slotA.evalRequest)}::jsonb, '{requestId}', to_jsonb('e' || lpad(to_hex(g), 63, '0'))),
                  '{snapshotId}',
                  to_jsonb('d' || lpad(to_hex(g), 63, '0'))
                ),
                '{symbol}',
                to_jsonb('D' || g::text)
              ),
              '{request,state,symbol}',
              to_jsonb('D' || g::text)
            )
          FROM generate_series(1, 520) AS g
        `
        yield* sql`
          INSERT INTO jev_exit_advice_claims (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at, request_id)
          SELECT
            ${cycleId},
            ${slotA.entryDecisionHash},
            'D' || g::text,
            ${slotMinute}::timestamptz,
            'e' || lpad(to_hex(g), 63, '0')
          FROM generate_series(1, 520) AS g
        `
        yield* sql`ANALYZE jev_exit_advice_claims`
        const explainRows = yield* sql<{ 'QUERY PLAN': readonly { readonly Plan: Record<string, unknown> }[] }>`
          EXPLAIN (FORMAT JSON)
          SELECT count(*)::integer AS "evaluationCount",
            to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "latestCheckpointMinuteEndAt"
          FROM jev_exit_advice_claims
          WHERE cycle_id = ${cycleId}
            AND entry_decision_hash = ${slotA.entryDecisionHash}
            AND symbol = ${slotA.symbol}
        `
        const planText = JSON.stringify(explainRows[0]?.['QUERY PLAN'] ?? [])
        expect(planText).toContain('jev_exit_advice_claims_pkey')
        expect(planText).not.toContain('"Seq Scan"')
      }),
    )
  })

  test('recovers EXIT evidence across fresh PG store, reconciles ambiguous commit by request_id, bounds optional pool wait, and verifies EXPLAIN ANALYZE', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const store = yield* makeJevExitAdviceStore

        const slotMinute = '2026-09-04T14:47:00.000Z'
        const slot = buildRequestForSlot(native, cycleId, slotMinute, baseObservedAt)

        // EXIT without facts must fail closed.
        expect(
          yield* store.claimRequest({
            request: slot.evalRequest,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
          }),
        ).toBe('CLAIMED')
        const decoded = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
        const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
        const startedAt = '2026-09-04T14:47:10.050Z'
        const completedAt = '2026-09-04T14:47:10.200Z'
        const inference = {
          requestHash: slot.evalRequest.requestHash,
          responseHash,
          startedAt,
          completedAt,
          response: authenticateJevResponse(slot.evalRequest.requestHash, responseHash, decoded),
        }
        const receipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
            startedAt,
            completedAt,
            outcome: { status: 'RECEIVED', inference },
          }),
        )
        const resolution = Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, receipt))

        const missingFactsErr = yield* Effect.exit(
          store.recordOutcome({
            request: slot.evalRequest,
            receipt,
            resolution,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
            factsHash: slot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
          }),
        )
        expect(missingFactsErr._tag).toBe('Failure')

        // Mismatched contextSnapshotId must fail closed.
        const badSnapErr = yield* Effect.exit(
          store.recordOutcome({
            request: slot.evalRequest,
            receipt,
            resolution,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
            factsHash: slot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: 'f'.repeat(64),
            facts: slot.facts,
          }),
        )
        expect(badSnapErr._tag).toBe('Failure')

        // Persist accepted EXIT atomically with contextSnapshotId and facts.
        yield* store.recordOutcome({
          request: slot.evalRequest,
          receipt,
          resolution,
          entryDecisionHash: slot.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
          factsHash: slot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: slot.contextSnapshotId,
          facts: slot.facts,
        })

        // Simulate restart: brand-new store instance reads PostgreSQL alone and recovers full verifiable trigger.
        const restartedStore = yield* makeJevExitAdviceStore
        const recovered = yield* restartedStore.readPositionHistory({
          cycleId,
          entryDecisionHash: slot.entryDecisionHash,
          symbol: slot.symbol,
          checkpointMinuteEndAt: slotMinute,
          observedAt: '2026-09-04T14:47:11.000Z',
          timeoutMs: 500,
        })
        expect(recovered.evaluationCount).toBe(1)
        expect(recovered.pendingExit).toBeDefined()
        expect(recovered.pendingExit!.actionStatus).toBe('PENDING')
        const pending = recovered.pendingExit!
        expect(pending.receipt.outcome.status).toBe('RECEIVED')
        if (pending.receipt.outcome.status !== 'RECEIVED') throw new Error('expected RECEIVED')
        if (!isIncumbentExitAdviceFacts(pending.facts)) throw new Error('expected incumbent facts')
        const decision = evaluateJevExitAdviceResponse({
          facts: pending.facts,
          request: pending.request.request,
          rawResponse: pending.receipt.outcome.inference.response,
        })
        const verified = verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: slot.entryDecisionHash,
          symbol: slot.symbol,
          positionSide: pending.facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:11.000Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice: {
            schemaVersion: 'bayn.jev-exit-advice.v1',
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            authorityGenerationHash: generationHash,
            symbol: slot.symbol,
            positionSide: pending.facts.positionSide,
            factsObservedAt: pending.request.observedAt,
            checkpointMinuteEndAt: pending.checkpointMinuteEndAt,
            contextSnapshotId: pending.contextSnapshotId,
            facts: pending.facts,
            request: pending.request.request,
            requestHash: pending.request.requestHash,
            requestId: pending.request.requestId,
            inference: pending.receipt.outcome.inference,
            receiptHash: pending.receipt.receiptHash,
            policyHash: pending.policyHash,
            decision,
          },
        })
        expect(Result.isSuccess(verified)).toBe(true)

        // After expiry window passes, pendingExit is no longer returned.
        const expiredRead = yield* restartedStore.readPositionHistory({
          cycleId,
          entryDecisionHash: slot.entryDecisionHash,
          symbol: slot.symbol,
          checkpointMinuteEndAt: slotMinute,
          observedAt: '2026-09-04T14:47:20.000Z',
        })
        expect(expiredRead.pendingExit).toBeUndefined()

        // Verify HOLD with facts violates migration 0298 CHECK constraint.
        const holdSlotMinute = '2026-09-04T14:52:00.000Z'
        const holdSlot = buildRequestForSlot(native, cycleId, holdSlotMinute, '2026-09-04T14:52:10.000Z')
        expect(
          yield* restartedStore.claimRequest({
            request: holdSlot.evalRequest,
            entryDecisionHash: holdSlot.entryDecisionHash,
            checkpointMinuteEndAt: holdSlotMinute,
          }),
        ).toBe('CLAIMED')
        const holdReceipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(holdSlot.evalRequest, {
            startedAt: '2026-09-04T14:52:10.050Z',
            completedAt: '2026-09-04T14:52:10.200Z',
            outcome: {
              status: 'FAILED',
              failure: JevFailure.Timeout,
              httpStatus: null,
              responseHash: null,
              rejectedResponse: null,
            },
          }),
        )
        const holdResolution = Result.getOrThrow(makeJevExitAdviceResolution(holdSlot.evalRequest, holdReceipt))
        const holdWithFactsErr = yield* Effect.exit(
          restartedStore.recordOutcome({
            request: holdSlot.evalRequest,
            receipt: holdReceipt,
            resolution: holdResolution,
            entryDecisionHash: holdSlot.entryDecisionHash,
            checkpointMinuteEndAt: holdSlotMinute,
            factsHash: holdSlot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'HOLD',
            subreason: null,
            facts: holdSlot.facts,
          }),
        )
        expect(holdWithFactsErr._tag).toBe('Failure')

        // Bounded optional timeout cuts off a slow query quickly instead of waiting 5s.
        const startedTimeoutCheck = Date.now()
        const fiber1 = yield* sql`SELECT pg_sleep(0.8)`.pipe(Effect.forkChild)
        const fiber2 = yield* sql`SELECT pg_sleep(0.8)`.pipe(Effect.forkChild)
        yield* Effect.sleep('30 millis')
        const blocked = yield* restartedStore
          .readPositionHistory({
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            symbol: slot.symbol,
            observedAt: '2026-09-04T14:47:11.000Z',
            timeoutMs: 120,
          })
          .pipe(Effect.exit)
        const elapsedMs = Date.now() - startedTimeoutCheck
        yield* Effect.all([Fiber.join(fiber1), Fiber.join(fiber2)])
        expect(blocked._tag).toBe('Failure')
        expect(elapsedMs).toBeLessThan(1_800)

        // EXPLAIN (ANALYZE, BUFFERS, WAL) on the joined recovery query with 520 distractor rows.
        yield* sql`
          INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          SELECT
            'e' || lpad(to_hex(g), 63, '0'),
            ${cycleId},
            ${generationHash},
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(${sql.json(slot.evalRequest)}::jsonb, '{requestId}', to_jsonb('e' || lpad(to_hex(g), 63, '0'))),
                  '{snapshotId}',
                  to_jsonb('d' || lpad(to_hex(g), 63, '0'))
                ),
                '{symbol}',
                to_jsonb('D' || g::text)
              ),
              '{request,state,symbol}',
              to_jsonb('D' || g::text)
            )
          FROM generate_series(1, 520) AS g
        `
        yield* sql`
          INSERT INTO jev_exit_advice_claims (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at, request_id)
          SELECT
            ${cycleId},
            ${slot.entryDecisionHash},
            'D' || g::text,
            ${slotMinute}::timestamptz,
            'e' || lpad(to_hex(g), 63, '0')
          FROM generate_series(1, 520) AS g
        `
        yield* sql`ANALYZE jev_exit_advice_claims, jev_exit_advice_evaluations`
        const explainProbeRows = yield* sql<{ 'QUERY PLAN': readonly Record<string, unknown>[] }>`
          EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)
          SELECT
            count(*)::integer AS "evaluationCount",
            to_char(max(c.checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "latestCheckpointMinuteEndAt",
            bool_or(d.request_id IS NULL) AS "hasUnrecorded",
            bool_or(d.action = 'EXIT' AND d.facts IS NOT NULL) AS "hasExit"
          FROM jev_exit_advice_claims c
          LEFT JOIN jev_exit_advice_evaluations d ON d.request_id = c.request_id
          WHERE c.cycle_id = ${cycleId}
            AND c.entry_decision_hash = ${slot.entryDecisionHash}
            AND c.symbol = ${slot.symbol}
        `
        const probePlanText = JSON.stringify(explainProbeRows[0]?.['QUERY PLAN'] ?? [])
        expect(probePlanText).toContain('jev_exit_advice_claims_pkey')
        expect(probePlanText).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"jev_exit_advice_claims"/)
        const probeExecTime = (explainProbeRows[0]?.['QUERY PLAN']?.[0] as { 'Execution Time'?: number } | undefined)?.[
          'Execution Time'
        ]
        expect(typeof probeExecTime === 'number' && probeExecTime < 50).toBe(true)

        const explainRows = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL plan_cache_mode = force_generic_plan`
            yield* sql.unsafe(`
              PREPARE q_exit_detail_explain (text, text, text, timestamptz) AS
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
                WHERE claim.cycle_id = $1
                  AND claim.entry_decision_hash = $2
                  AND claim.symbol = $3
              ),
              position_exits AS MATERIALIZED (
                SELECT
                  checkpoint_minute_end_at,
                  request_id,
                  context_snapshot_id,
                  facts_hash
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
                      AND COALESCE(r.expires_at, (r.payload->>'expiresAt')::timestamptz) > $4
                    LIMIT 1
                  ) r ON true
                  WHERE pc.is_unrecorded
                ) AS "unrecordedClaimExpiresAt",
                le."pendingCheckpointMinuteEndAt",
                le."pendingContextSnapshotId",
                le."pendingFactsHash"
              FROM (SELECT 1) AS _
              LEFT JOIN LATERAL (
                SELECT
                  decision.checkpoint_minute_end_at AS "pendingCheckpointMinuteEndAt",
                  decision.context_snapshot_id AS "pendingContextSnapshotId",
                  decision.facts_hash AS "pendingFactsHash"
                FROM position_exits decision
                JOIN LATERAL (
                  SELECT request.payload, request.observed_at
                  FROM jev_evaluation_requests request
                  WHERE request.request_id = decision.request_id
                    AND COALESCE(request.expires_at, (request.payload->>'expiresAt')::timestamptz) > $4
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
            `)
            const rows = yield* sql.unsafe(
              `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) EXECUTE q_exit_detail_explain('${cycleId}', '${slot.entryDecisionHash}', '${slot.symbol}', '2026-09-04T14:47:11.000Z')`,
            )
            yield* sql.unsafe('DEALLOCATE q_exit_detail_explain')
            return rows as readonly { readonly 'QUERY PLAN': readonly Record<string, unknown>[] }[]
          }),
        )
        const planText = JSON.stringify(explainRows[0]?.['QUERY PLAN'] ?? [])
        expect(planText).toContain('jev_exit_advice_claims_pkey')
        expect(planText).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"jev_exit_advice_claims"/)
        const execTime = (explainRows[0]?.['QUERY PLAN']?.[0] as { 'Execution Time'?: number } | undefined)?.[
          'Execution Time'
        ]
        expect(typeof execTime === 'number' && execTime < 50).toBe(true)
        const collectRequestScanStats = (node: unknown): Array<{ nodeType: string; rowsRemoved: number }> => {
          if (typeof node !== 'object' || node === null) return []
          const record = node as Record<string, unknown>
          const out: Array<{ nodeType: string; rowsRemoved: number }> = []
          if (record['Relation Name'] === 'jev_evaluation_requests') {
            out.push({
              nodeType: typeof record['Node Type'] === 'string' ? record['Node Type'] : '',
              rowsRemoved: Number(record['Rows Removed by Filter'] ?? 0),
            })
          }
          const plans = record['Plans']
          if (Array.isArray(plans)) {
            for (const child of plans) out.push(...collectRequestScanStats(child))
          }
          return out
        }
        const requestScans = collectRequestScanStats(
          (explainRows[0]?.['QUERY PLAN']?.[0] as { Plan?: unknown } | undefined)?.Plan,
        )
        for (const scan of requestScans) {
          expect(scan.nodeType).not.toBe('Seq Scan')
          expect(scan.rowsRemoved).toBeLessThan(50)
        }
      }),
    )

    // Real client restart: open a brand-new ManagedRuntime / PgClient pool and verify pendingExit recovery.
    const restartRuntime = ManagedRuntime.make(
      PgClient.layer({ url: Redacted.make(baynTestPostgresUrl!), maxConnections: 1 }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    )
    try {
      await restartRuntime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const native = nativeJevFixture(
            JevPurpose.Manage,
            fillAt,
            accountId,
            candidateJevProtocolV60OrderFlowDocument,
          )
          const cycleId = native.draft.identity.cycleId
          const restarted = yield* makeJevExitAdviceStore
          const slot = buildRequestForSlot(native, cycleId, '2026-09-04T14:47:00.000Z', baseObservedAt)
          const recovered = yield* restarted.readPositionHistory({
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            symbol: slot.symbol,
            checkpointMinuteEndAt: '2026-09-04T14:47:00.000Z',
            observedAt: '2026-09-04T14:47:11.000Z',
            timeoutMs: 500,
          })
          expect(recovered.pendingExit?.request.requestId).toBe(slot.evalRequest.requestId)
          expect(recovered.pendingExit?.actionStatus).toBe('PENDING')

          // Inject transient failures into recordOutcome:
          // (1) fail once BEFORE commit -> retries once and commits exactly once
          const preCommitSlotMin = '2026-09-04T15:02:00.000Z'
          const preCommitSlot = buildRequestForSlot(native, cycleId, preCommitSlotMin, '2026-09-04T15:02:10.000Z')
          let preCommitFaults = 1
          const preCommitSql = new Proxy(sql, {
            get(target, prop, receiver) {
              if (prop === 'withTransaction') {
                return (eff: Effect.Effect<unknown, unknown, unknown>) =>
                  Effect.suspend(() => {
                    if (preCommitFaults > 0) {
                      preCommitFaults -= 1
                      return Effect.fail(new Error('transient connection drop before commit'))
                    }
                    return target.withTransaction(eff)
                  })
              }
              return Reflect.get(target, prop, receiver)
            },
          }) as PgClient.PgClient
          const preCommitStore = yield* makeJevExitAdviceStore.pipe(
            Effect.provideService(PgClient.PgClient, preCommitSql),
          )
          expect(
            yield* restarted.claimRequest({
              request: preCommitSlot.evalRequest,
              entryDecisionHash: preCommitSlot.entryDecisionHash,
              checkpointMinuteEndAt: preCommitSlotMin,
            }),
          ).toBe('CLAIMED')
          const preDecoded = Result.getOrThrow(
            decodeJevResponse(preCommitSlot.evalRequest.request, preCommitSlot.rawResponse),
          )
          const preRespHash = Result.getOrThrow(canonicalHashV1Result(preDecoded))
          const preReceipt = Result.getOrThrow(
            makeJevExitAdviceEvaluationReceipt(preCommitSlot.evalRequest, {
              startedAt: '2026-09-04T15:02:10.050Z',
              completedAt: '2026-09-04T15:02:10.150Z',
              outcome: {
                status: 'RECEIVED',
                inference: {
                  requestHash: preCommitSlot.evalRequest.requestHash,
                  responseHash: preRespHash,
                  startedAt: '2026-09-04T15:02:10.050Z',
                  completedAt: '2026-09-04T15:02:10.150Z',
                  response: authenticateJevResponse(preCommitSlot.evalRequest.requestHash, preRespHash, preDecoded),
                },
              },
            }),
          )
          const preResolution = Result.getOrThrow(makeJevExitAdviceResolution(preCommitSlot.evalRequest, preReceipt))
          yield* preCommitStore.recordOutcome({
            request: preCommitSlot.evalRequest,
            receipt: preReceipt,
            resolution: preResolution,
            entryDecisionHash: preCommitSlot.entryDecisionHash,
            checkpointMinuteEndAt: preCommitSlotMin,
            factsHash: preCommitSlot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: preCommitSlot.contextSnapshotId,
            facts: preCommitSlot.facts,
          })
          expect(preCommitFaults).toBe(0)
          const [{ n: preCount }] = yield* sql<{ n: number }>`
            SELECT count(*)::integer AS n FROM jev_exit_advice_evaluations WHERE request_id = ${preCommitSlot.evalRequest.requestId}
          `
          expect(preCount).toBe(1)

          // (2) fail once AFTER commit (ambiguous commit) -> reconciles by request_id with 1 row each and zero retry writes
          const postCommitSlotMin = '2026-09-04T15:12:00.000Z'
          const postCommitSlot = buildRequestForSlot(native, cycleId, postCommitSlotMin, '2026-09-04T15:12:10.000Z')
          let postCommitFaults = 1
          let txAttempts = 0
          const postCommitSql = new Proxy(sql, {
            get(target, prop, receiver) {
              if (prop === 'withTransaction') {
                return (eff: Effect.Effect<unknown, unknown, unknown>) =>
                  Effect.suspend(() => {
                    txAttempts += 1
                    return target.withTransaction(eff).pipe(
                      Effect.flatMap((value) => {
                        if (postCommitFaults > 0) {
                          postCommitFaults -= 1
                          return Effect.fail(new Error('ambiguous commit acknowledgement lost'))
                        }
                        return Effect.succeed(value)
                      }),
                    )
                  })
              }
              return Reflect.get(target, prop, receiver)
            },
          }) as PgClient.PgClient
          const postCommitStore = yield* makeJevExitAdviceStore.pipe(
            Effect.provideService(PgClient.PgClient, postCommitSql),
          )
          expect(
            yield* restarted.claimRequest({
              request: postCommitSlot.evalRequest,
              entryDecisionHash: postCommitSlot.entryDecisionHash,
              checkpointMinuteEndAt: postCommitSlotMin,
            }),
          ).toBe('CLAIMED')
          const postDecoded = Result.getOrThrow(
            decodeJevResponse(postCommitSlot.evalRequest.request, postCommitSlot.rawResponse),
          )
          const postRespHash = Result.getOrThrow(canonicalHashV1Result(postDecoded))
          const postReceipt = Result.getOrThrow(
            makeJevExitAdviceEvaluationReceipt(postCommitSlot.evalRequest, {
              startedAt: '2026-09-04T15:12:10.050Z',
              completedAt: '2026-09-04T15:12:10.150Z',
              outcome: {
                status: 'RECEIVED',
                inference: {
                  requestHash: postCommitSlot.evalRequest.requestHash,
                  responseHash: postRespHash,
                  startedAt: '2026-09-04T15:12:10.050Z',
                  completedAt: '2026-09-04T15:12:10.150Z',
                  response: authenticateJevResponse(postCommitSlot.evalRequest.requestHash, postRespHash, postDecoded),
                },
              },
            }),
          )
          const postResolution = Result.getOrThrow(makeJevExitAdviceResolution(postCommitSlot.evalRequest, postReceipt))
          yield* postCommitStore.recordOutcome({
            request: postCommitSlot.evalRequest,
            receipt: postReceipt,
            resolution: postResolution,
            entryDecisionHash: postCommitSlot.entryDecisionHash,
            checkpointMinuteEndAt: postCommitSlotMin,
            factsHash: postCommitSlot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: postCommitSlot.contextSnapshotId,
            facts: postCommitSlot.facts,
          })
          expect(postCommitFaults).toBe(0)
          // txAttempts === 2: write tx committed + readPersistedOutcome reconciled (no second write attempt!)
          expect(txAttempts).toBe(2)
          const [{ n: postCount }] = yield* sql<{ n: number }>`
            SELECT count(*)::integer AS n FROM jev_exit_advice_evaluations WHERE request_id = ${postCommitSlot.evalRequest.requestId}
          `
          expect(postCount).toBe(1)
        }),
      )
    } finally {
      await restartRuntime.dispose()
    }
  })

  test('migration 0298 preserves pre-0298 NULL-fact EXIT rows while rejecting new NULL-fact or non-object EXIT writes and trimming normal SQL round trips', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 298)
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)

        const legacyMinute = '2026-09-04T14:47:00.000Z'
        const legacyObs = '2026-09-04T14:47:10.000Z'
        const legacySlot = buildRequestForSlot(native, cycleId, legacyMinute, legacyObs)
        const legacyDecoded = Result.getOrThrow(
          decodeJevResponse(legacySlot.evalRequest.request, legacySlot.rawResponse),
        )
        const legacyRespHash = Result.getOrThrow(canonicalHashV1Result(legacyDecoded))
        const legacyReceipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(legacySlot.evalRequest, {
            startedAt: '2026-09-04T14:47:10.050Z',
            completedAt: '2026-09-04T14:47:10.150Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: legacySlot.evalRequest.requestHash,
                responseHash: legacyRespHash,
                startedAt: '2026-09-04T14:47:10.050Z',
                completedAt: '2026-09-04T14:47:10.150Z',
                response: authenticateJevResponse(legacySlot.evalRequest.requestHash, legacyRespHash, legacyDecoded),
              },
            },
          }),
        )
        const legacyResolution = Result.getOrThrow(makeJevExitAdviceResolution(legacySlot.evalRequest, legacyReceipt))

        // Insert a pre-0298 EXIT row with no context_snapshot_id or facts columns.
        yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${legacySlot.evalRequest.requestId}, ${cycleId}, ${generationHash}, ${sql.json(legacySlot.evalRequest)})`
        yield* sql`INSERT INTO jev_exit_advice_claims (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at, request_id)
          VALUES (${cycleId}, ${legacySlot.entryDecisionHash}, ${legacySlot.symbol}, ${legacyMinute}::timestamptz, ${legacySlot.evalRequest.requestId})`
        yield* sql`INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
          VALUES (${legacySlot.evalRequest.requestId}, ${legacyReceipt.receiptHash}, ${sql.json(legacyReceipt)})`
        yield* sql`INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
          VALUES (${legacySlot.evalRequest.requestId}, ${legacyResolution.resolutionHash}, ${sql.json(legacyResolution)})`
        yield* sql`INSERT INTO jev_exit_advice_evaluations (request_id, facts_hash, policy_hash, action, subreason, evaluated_at)
          VALUES (${legacySlot.evalRequest.requestId}, ${legacySlot.factsHash}, ${jevExitAdvicePolicyHash}, 'EXIT', 'FAILED_THESIS', '2026-09-04T14:47:10.150Z'::timestamptz)`

        // Apply migration 0298 over existing pre-0298 row.
        yield* migratePostgresSchemaWhere((id) => id === 298)

        const [legacyRow] = yield* sql<{ facts: unknown; context_snapshot_id: string | null }>`
          SELECT context_snapshot_id, facts FROM jev_exit_advice_evaluations WHERE request_id = ${legacySlot.evalRequest.requestId}
        `
        expect(legacyRow).toEqual({ context_snapshot_id: null, facts: null })

        // Old EXIT authorization still succeeds, while readPositionHistory omits unrecoverable NULL-facts row.
        const [legacyAuth] = yield* sql<{ allowed: boolean }>`
          SELECT ${recordedExitAuthorization(sql, {
            cycleId,
            authorityGenerationHash: generationHash,
            entryDecisionHash: legacySlot.entryDecisionHash,
            symbol: legacySlot.symbol,
            checkpointMinuteEndAt: legacyMinute,
            requestId: legacySlot.evalRequest.requestId,
            receiptHash: legacyReceipt.receiptHash,
            factsHash: legacySlot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            subreason: 'FAILED_THESIS',
          })} AS allowed
        `
        expect(legacyAuth?.allowed).toBe(true)

        const store = yield* makeJevExitAdviceStore
        const legacyHistory = yield* store.readPositionHistory({
          cycleId,
          entryDecisionHash: legacySlot.entryDecisionHash,
          symbol: legacySlot.symbol,
          checkpointMinuteEndAt: legacyMinute,
          observedAt: '2026-09-04T14:47:11.000Z',
        })
        expect(legacyHistory.evaluationCount).toBe(1)
        expect(legacyHistory.pendingExit).toBeUndefined()

        // Direct SQL INSERT of NEW EXIT with NULL facts must fail CHECK constraint 23514.
        const badSlot = buildRequestForSlot(native, cycleId, '2026-09-04T14:52:00.000Z', '2026-09-04T14:52:10.000Z')
        const badDecoded = Result.getOrThrow(decodeJevResponse(badSlot.evalRequest.request, badSlot.rawResponse))
        const badRespHash = Result.getOrThrow(canonicalHashV1Result(badDecoded))
        const badReceipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(badSlot.evalRequest, {
            startedAt: '2026-09-04T14:52:10.050Z',
            completedAt: '2026-09-04T14:52:10.150Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: badSlot.evalRequest.requestHash,
                responseHash: badRespHash,
                startedAt: '2026-09-04T14:52:10.050Z',
                completedAt: '2026-09-04T14:52:10.150Z',
                response: authenticateJevResponse(badSlot.evalRequest.requestHash, badRespHash, badDecoded),
              },
            },
          }),
        )
        const badResolution = Result.getOrThrow(makeJevExitAdviceResolution(badSlot.evalRequest, badReceipt))
        yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${badSlot.evalRequest.requestId}, ${cycleId}, ${generationHash}, ${sql.json(badSlot.evalRequest)})`
        yield* sql`INSERT INTO jev_exit_advice_claims (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at, request_id)
          VALUES (${cycleId}, ${badSlot.entryDecisionHash}, ${badSlot.symbol}, '2026-09-04T14:52:00.000Z'::timestamptz, ${badSlot.evalRequest.requestId})`
        yield* sql`INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
          VALUES (${badSlot.evalRequest.requestId}, ${badReceipt.receiptHash}, ${sql.json(badReceipt)})`
        yield* sql`INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
          VALUES (${badSlot.evalRequest.requestId}, ${badResolution.resolutionHash}, ${sql.json(badResolution)})`

        const nullFactsErr = yield* Effect.exit(
          sql`INSERT INTO jev_exit_advice_evaluations (request_id, facts_hash, policy_hash, action, subreason, evaluated_at, context_snapshot_id, facts)
            VALUES (${badSlot.evalRequest.requestId}, ${badSlot.factsHash}, ${jevExitAdvicePolicyHash}, 'EXIT', 'FAILED_THESIS', '2026-09-04T14:52:10.150Z'::timestamptz, ${badSlot.contextSnapshotId}, NULL)`,
        )
        expect(nullFactsErr._tag).toBe('Failure')

        const arrayFactsErr = yield* Effect.exit(
          sql`INSERT INTO jev_exit_advice_evaluations (request_id, facts_hash, policy_hash, action, subreason, evaluated_at, context_snapshot_id, facts)
            VALUES (${badSlot.evalRequest.requestId}, ${badSlot.factsHash}, ${jevExitAdvicePolicyHash}, 'EXIT', 'FAILED_THESIS', '2026-09-04T14:52:10.150Z'::timestamptz, ${badSlot.contextSnapshotId}, '[]'::jsonb)`,
        )
        expect(arrayFactsErr._tag).toBe('Failure')

        const holdWithFactsErr = yield* Effect.exit(
          sql`INSERT INTO jev_exit_advice_evaluations (request_id, facts_hash, policy_hash, action, subreason, evaluated_at, context_snapshot_id, facts)
            VALUES (${badSlot.evalRequest.requestId}, ${badSlot.factsHash}, ${jevExitAdvicePolicyHash}, 'HOLD', NULL, '2026-09-04T14:52:10.150Z'::timestamptz, NULL, ${sql.json(badSlot.facts)})`,
        )
        expect(holdWithFactsErr._tag).toBe('Failure')

        // Count SQL statements on normal claimRequest (4) and recordOutcome (5; no redundant readback SELECT).
        let statements = 0
        const countingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            statements += 1
            return Reflect.apply(target as (...args: unknown[]) => unknown, thisArg, argArray)
          },
        }) as PgClient.PgClient
        const countingStore = yield* makeJevExitAdviceStore.pipe(Effect.provideService(PgClient.PgClient, countingSql))

        const goodSlot = buildRequestForSlot(native, cycleId, '2026-09-04T14:57:00.000Z', '2026-09-04T14:57:10.000Z')
        statements = 0
        expect(
          yield* countingStore.claimRequest({
            request: goodSlot.evalRequest,
            entryDecisionHash: goodSlot.entryDecisionHash,
            checkpointMinuteEndAt: '2026-09-04T14:57:00.000Z',
          }),
        ).toBe('CLAIMED')
        expect(statements).toBe(4)

        const goodDecoded = Result.getOrThrow(decodeJevResponse(goodSlot.evalRequest.request, goodSlot.rawResponse))
        const goodRespHash = Result.getOrThrow(canonicalHashV1Result(goodDecoded))
        const goodReceipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(goodSlot.evalRequest, {
            startedAt: '2026-09-04T14:57:10.050Z',
            completedAt: '2026-09-04T14:57:10.150Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: goodSlot.evalRequest.requestHash,
                responseHash: goodRespHash,
                startedAt: '2026-09-04T14:57:10.050Z',
                completedAt: '2026-09-04T14:57:10.150Z',
                response: authenticateJevResponse(goodSlot.evalRequest.requestHash, goodRespHash, goodDecoded),
              },
            },
          }),
        )
        const goodResolution = Result.getOrThrow(makeJevExitAdviceResolution(goodSlot.evalRequest, goodReceipt))

        statements = 0
        yield* countingStore.recordOutcome({
          request: goodSlot.evalRequest,
          receipt: goodReceipt,
          resolution: goodResolution,
          entryDecisionHash: goodSlot.entryDecisionHash,
          checkpointMinuteEndAt: '2026-09-04T14:57:00.000Z',
          factsHash: goodSlot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: goodSlot.contextSnapshotId,
          facts: goodSlot.facts,
        })
        expect(statements).toBe(5)

        // Idempotent replay still succeeds via conflict readback.
        yield* countingStore.recordOutcome({
          request: goodSlot.evalRequest,
          receipt: goodReceipt,
          resolution: goodResolution,
          entryDecisionHash: goodSlot.entryDecisionHash,
          checkpointMinuteEndAt: '2026-09-04T14:57:00.000Z',
          factsHash: goodSlot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: goodSlot.contextSnapshotId,
          facts: goodSlot.facts,
        })
      }),
    )
  })

  test('retains active unrecorded claim expiry across workers so cooldown cache never hides a later EXIT', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const storeA = yield* makeJevExitAdviceStore
        const storeB = yield* makeJevExitAdviceStore

        const slotMinute = '2026-09-04T14:47:00.000Z'
        const slot = buildRequestForSlot(native, cycleId, slotMinute, baseObservedAt)
        expect(
          yield* storeA.claimRequest({
            request: slot.evalRequest,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
          }),
        ).toBe('CLAIMED')

        // Worker B reads history before Worker A commits recordOutcome (sees count=1, no pendingExit, active unrecorded claim).
        const beforeRecord = yield* storeB.readPositionHistory({
          cycleId,
          entryDecisionHash: slot.entryDecisionHash,
          symbol: slot.symbol,
          checkpointMinuteEndAt: slotMinute,
          observedAt: '2026-09-04T14:47:11.000Z',
        })
        expect(beforeRecord.evaluationCount).toBe(1)
        expect(beforeRecord.pendingExit).toBeUndefined()

        // Worker A commits a recoverable EXIT.
        const decoded = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
        const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
        const receipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
            startedAt: '2026-09-04T14:47:10.050Z',
            completedAt: '2026-09-04T14:47:10.200Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: slot.evalRequest.requestHash,
                responseHash,
                startedAt: '2026-09-04T14:47:10.050Z',
                completedAt: '2026-09-04T14:47:10.200Z',
                response: authenticateJevResponse(slot.evalRequest.requestHash, responseHash, decoded),
              },
            },
          }),
        )
        const resolution = Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, receipt))
        yield* storeA.recordOutcome({
          request: slot.evalRequest,
          receipt,
          resolution,
          entryDecisionHash: slot.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
          factsHash: slot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: slot.contextSnapshotId,
          facts: slot.facts,
        })

        // Worker B reads again within cooldown and within expiry -> MUST bypass cache and recover pendingExit!
        const afterRecord = yield* storeB.readPositionHistory({
          cycleId,
          entryDecisionHash: slot.entryDecisionHash,
          symbol: slot.symbol,
          checkpointMinuteEndAt: slotMinute,
          observedAt: '2026-09-04T14:47:12.000Z',
        })
        expect(afterRecord.pendingExit?.request.requestId).toBe(slot.evalRequest.requestId)
        expect(afterRecord.pendingExit?.actionStatus).toBe('PENDING')
      }),
    )
  })

  test('invalidates duplicate-claim cache so a competing worker still recovers a later EXIT during cooldown', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const storeA = yield* makeJevExitAdviceStore
        const storeB = yield* makeJevExitAdviceStore

        const slotMinute = '2026-09-04T14:47:00.000Z'
        const slotA = buildRequestForSlot(native, cycleId, slotMinute, baseObservedAt)
        const slotB = buildRequestForSlot(native, cycleId, slotMinute, '2026-09-04T14:47:10.500Z')

        // Worker A commits the claim first.
        expect(
          yield* storeA.claimRequest({
            request: slotA.evalRequest,
            entryDecisionHash: slotA.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
          }),
        ).toBe('CLAIMED')

        // Worker B hits DUPLICATE on the same slot; must NOT cache summary-only metadata hiding recovery.
        expect(
          yield* storeB.claimRequest({
            request: slotB.evalRequest,
            entryDecisionHash: slotB.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
          }),
        ).toBe('DUPLICATE')

        // Worker A records a recoverable EXIT after B's duplicate claim.
        const decoded = Result.getOrThrow(decodeJevResponse(slotA.evalRequest.request, slotA.rawResponse))
        const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
        const receipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slotA.evalRequest, {
            startedAt: '2026-09-04T14:47:10.050Z',
            completedAt: '2026-09-04T14:47:10.200Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: slotA.evalRequest.requestHash,
                responseHash,
                startedAt: '2026-09-04T14:47:10.050Z',
                completedAt: '2026-09-04T14:47:10.200Z',
                response: authenticateJevResponse(slotA.evalRequest.requestHash, responseHash, decoded),
              },
            },
          }),
        )
        const resolution = Result.getOrThrow(makeJevExitAdviceResolution(slotA.evalRequest, receipt))
        yield* storeA.recordOutcome({
          request: slotA.evalRequest,
          receipt,
          resolution,
          entryDecisionHash: slotA.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
          factsHash: slotA.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: slotA.contextSnapshotId,
          facts: slotA.facts,
        })

        // Worker B reads within cooldown and expiry -> must bypass cache and recover A's EXIT.
        const recovered = yield* storeB.readPositionHistory({
          cycleId,
          entryDecisionHash: slotA.entryDecisionHash,
          symbol: slotA.symbol,
          checkpointMinuteEndAt: slotMinute,
          observedAt: '2026-09-04T14:47:12.000Z',
        })
        expect(recovered.evaluationCount).toBe(1)
        expect(recovered.pendingExit?.request.requestId).toBe(slotA.evalRequest.requestId)
        expect(recovered.pendingExit?.actionStatus).toBe('PENDING')
      }),
    )
  })

  test('recovers a racing EXIT committed between probe and expiry/detail reads on both detail paths without poisoning cooldown cache', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV61Document)
        if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        const cycleId = yield* seedV61CycleAndAuthority(native)
        const intentId = native.portfolio.entryIntentIds[0]!
        const cancelTargets = [
          undefined,
          { intentId, brokerOrderId: `${native.portfolio.entryFills[0]!.symbol.toLowerCase()}-tp-race` },
        ] as const

        const recordExitForSlot = (
          store: Effect.Success<typeof makeJevExitAdviceStore>,
          slot: ReturnType<typeof buildRequestForSlot>,
          slotMinute: string,
          startedAt: string,
          completedAt: string,
        ) => {
          const decoded = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          const receipt = Result.getOrThrow(
            makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
              startedAt,
              completedAt,
              outcome: {
                status: 'RECEIVED',
                inference: {
                  requestHash: slot.evalRequest.requestHash,
                  responseHash,
                  startedAt,
                  completedAt,
                  response: authenticateJevResponse(slot.evalRequest.requestHash, responseHash, decoded),
                },
              },
            }),
          )
          const resolution = Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, receipt))
          return store.recordOutcome({
            request: slot.evalRequest,
            receipt,
            resolution,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
            factsHash: slot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: slot.contextSnapshotId,
            facts: slot.facts,
          })
        }

        const makeAfterProbeHookSql = (onAfterProbe: () => Effect.Effect<void, unknown>) => {
          let triggered = false
          return {
            wasTriggered: () => triggered,
            client: new Proxy(sql, {
              apply(target, thisArg, argArray) {
                const statement = Reflect.apply(target as (...args: unknown[]) => unknown, thisArg, argArray)
                const strings = argArray[0] as TemplateStringsArray | undefined
                if (!triggered && Array.isArray(strings) && strings.join('?').includes('AS "hasUnrecorded"')) {
                  return Effect.tap(statement as Effect.Effect<unknown, unknown>, () =>
                    Effect.suspend(() => {
                      if (triggered) return Effect.void
                      triggered = true
                      return Effect.promise(() => runtime.runPromise(onAfterProbe()))
                    }),
                  )
                }
                return statement
              },
            }) as PgClient.PgClient,
          }
        }

        for (const protectionCancelTarget of cancelTargets) {
          yield* resetAndMigratePostgresSchema
          yield* seedV61CycleAndAuthority(native)
          const storeA = yield* makeJevExitAdviceStore

          // Race 1: probe sees an unrecorded claim (hasUnrecorded=true, hasExit=false);
          // Worker A commits a valid paid EXIT before readUnrecordedClaimExpiryTx runs.
          const slot1Minute = '2026-09-04T14:47:00.000Z'
          const slot1 = buildRequestForSlot(native, cycleId, slot1Minute, '2026-09-04T14:47:10.000Z', 0.0003, v61)
          expect(
            yield* storeA.claimRequest({
              request: slot1.evalRequest,
              entryDecisionHash: slot1.entryDecisionHash,
              checkpointMinuteEndAt: slot1Minute,
            }),
          ).toBe('CLAIMED')

          const hook1 = makeAfterProbeHookSql(() =>
            recordExitForSlot(storeA, slot1, slot1Minute, '2026-09-04T14:47:10.050Z', '2026-09-04T14:47:10.200Z'),
          )
          const storeB1 = yield* makeJevExitAdviceStore.pipe(Effect.provideService(PgClient.PgClient, hook1.client))
          const readInput1 = {
            cycleId,
            entryDecisionHash: slot1.entryDecisionHash,
            symbol: slot1.symbol,
            checkpointMinuteEndAt: slot1Minute,
            ...(protectionCancelTarget === undefined ? {} : { protectionCancelTarget }),
          }

          const racingRead1 = yield* storeB1.readPositionHistory({
            ...readInput1,
            observedAt: '2026-09-04T14:47:11.000Z',
          })
          expect(hook1.wasTriggered()).toBe(true)
          expect(racingRead1.evaluationCount).toBe(1)
          expect(racingRead1.latestCheckpointMinuteEndAt).toBe(slot1Minute)
          expect(racingRead1.pendingExit?.request.requestId).toBe(slot1.evalRequest.requestId)
          expect(racingRead1.pendingExit?.actionStatus).toBe('PENDING')

          const nextRead1 = yield* storeB1.readPositionHistory({
            ...readInput1,
            observedAt: '2026-09-04T14:47:12.000Z',
          })
          expect(nextRead1.evaluationCount).toBe(1)
          expect(nextRead1.pendingExit?.request.requestId).toBe(slot1.evalRequest.requestId)
          expect(nextRead1.pendingExit?.actionStatus).toBe('PENDING')

          // Race 2: probe sees an expired prior EXIT (hasExit=true, hasUnrecorded=false);
          // Worker A claims a new unrecorded slot before readPendingExitDetail*Tx runs, then records EXIT.
          const slot2Minute = '2026-09-04T14:52:00.000Z'
          const slot2 = buildRequestForSlot(native, cycleId, slot2Minute, '2026-09-04T14:52:10.000Z', 0.0003, v61)
          const hook2 = makeAfterProbeHookSql(() =>
            storeA
              .claimRequest({
                request: slot2.evalRequest,
                entryDecisionHash: slot2.entryDecisionHash,
                checkpointMinuteEndAt: slot2Minute,
              })
              .pipe(
                Effect.flatMap((outcome) =>
                  Effect.sync(() => {
                    expect(outcome).toBe('CLAIMED')
                  }),
                ),
              ),
          )
          const storeB2 = yield* makeJevExitAdviceStore.pipe(Effect.provideService(PgClient.PgClient, hook2.client))
          const readInput2 = {
            cycleId,
            entryDecisionHash: slot2.entryDecisionHash,
            symbol: slot2.symbol,
            checkpointMinuteEndAt: slot2Minute,
            ...(protectionCancelTarget === undefined ? {} : { protectionCancelTarget }),
          }

          const racingRead2 = yield* storeB2.readPositionHistory({
            ...readInput2,
            observedAt: '2026-09-04T14:52:11.000Z',
          })
          expect(hook2.wasTriggered()).toBe(true)
          expect(racingRead2.evaluationCount).toBe(2)
          expect(racingRead2.latestCheckpointMinuteEndAt).toBe(slot2Minute)
          expect(racingRead2.pendingExit).toBeUndefined()

          yield* recordExitForSlot(storeA, slot2, slot2Minute, '2026-09-04T14:52:10.050Z', '2026-09-04T14:52:10.200Z')

          const nextRead2 = yield* storeB2.readPositionHistory({
            ...readInput2,
            observedAt: '2026-09-04T14:52:12.000Z',
          })
          expect(nextRead2.evaluationCount).toBe(2)
          expect(nextRead2.pendingExit?.request.requestId).toBe(slot2.evalRequest.requestId)
          expect(nextRead2.pendingExit?.actionStatus).toBe('PENDING')
        }
      }),
    )
  })

  test('verifies real PG protection cancel command/acceptance -> lookup -> retry, unrelated cancel isolation, ambiguous ack, and delayed publication', async () => {
    const replayAccountId = `replay-${sha256('bayn-pr2-cancel-pg-test')}`
    const intentRuntime = ManagedRuntime.make(
      IntentStoreLive.pipe(
        Layer.provideMerge(WriterFenceLive),
        Layer.provideMerge(
          PgClient.layer({ url: Redacted.make(baynTestPostgresUrl!), maxConnections: 2 }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    )
    try {
      await intentRuntime.runPromise(
        Effect.gen(function* () {
          yield* resetAndMigratePostgresSchema
          const sql = yield* PgClient.PgClient
          const intentStore = yield* IntentStore
          const adviceStore = yield* makeJevExitAdviceStore

          const native = nativeJevFixture(
            JevPurpose.Manage,
            fillAt,
            replayAccountId,
            candidateJevProtocolV60OrderFlowDocument,
          )
          if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
          const cycleId = yield* seedV60CycleAndAuthority(native, replayAccountId)
          const symbol = native.portfolio.entryFills[0]!.symbol
          const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
          const intentId = native.portfolio.entryIntentIds[0]!
          const clientOrderId = native.portfolio.entryFills[0]!.clientOrderId
          const parentBrokerOrderId = native.portfolio.entryFills[0]!.brokerOrderId
          const targetBrokerOrderId = `${symbol.toLowerCase()}-tp-live`
          const otherBrokerOrderId = `${symbol.toLowerCase()}-tp-other`
          const reanchorBrokerOrderId = `${symbol.toLowerCase()}-tp-reanchor`
          const earlierBrokerOrderId = `${symbol.toLowerCase()}-tp-earlier`
          const entryAt = fillAt
          void entryAt
          const decisionAt = utcInstantFromEpochMillis(Date.parse(fillAt) + 1_000)

          yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
            VALUES (${replayAccountId}, ${'a'.repeat(64)}, ${decisionAt}::timestamptz)`

          const entryDecisionHash = native.portfolio.entryDecisionHash
          const shadowDoc = {
            schemaVersion: 'bayn.paper-cycle-decision.v2',
            mode: 'PAPER',
            dispatchable: true,
            contentHash: entryDecisionHash,
            createdAt: decisionAt,
            bindings: {
              cycleId,
              accountId: replayAccountId,
              strategyDecisionHash: '2'.repeat(64),
              policyHash: '3'.repeat(64),
              authorityGenerationHash: generationHash,
            },
            strategyDecision: {
              schemaVersion: 'bayn.jev-entry-target.v7',
              exitPolicy: native.portfolio.exitPolicy,
            },
            orderedIntentIds: [intentId],
          }
          const cycleStore = yield* makeCycleStore()
          yield* cycleStore.activate(cycleId, utcInstantFromEpochMillis(Date.parse(fillAt) + 500))
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
                VALUES (${cycleId}, ${shadowDoc.schemaVersion}, ${sql.json(shadowDoc)}, ${decisionAt}::timestamptz)`
              yield* sql`UPDATE autonomous_cycles SET snapshot_id = ${'b'.repeat(64)},
                decision_hash = ${entryDecisionHash}, state_version = state_version + 1,
                updated_at = ${decisionAt}::timestamptz WHERE cycle_id = ${cycleId}`
            }),
          )
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${baseObservedAt}::timestamptz WHERE account_id = ${replayAccountId}`

          const short = isShortExitPlan(exitPlan)
          const pos = native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!
          const protection = {
            _tag: short ? 'EquityShortBracket' : 'Bracket',
            stopPriceMicros: exitPlan.levels.stopPriceMicros,
            stopLimitPriceMicros: exitPlan.levels.stopLimitPriceMicros,
            profitLimitPriceMicros: exitPlan.levels.profitLimitPriceMicros,
          }
          const qtyAtoms = pos.quantityAtoms.replace('-', '')
          const limitMicros =
            'maximumEntryPriceMicros' in exitPlan.levels
              ? exitPlan.levels.maximumEntryPriceMicros
              : exitPlan.levels.minimumEntryPriceMicros
          const notional = String((BigInt(qtyAtoms) * BigInt(limitMicros)) / 1_000_000_000n)
          yield* sql`INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
            cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${replayAccountId}, ${clientOrderId}, ${symbol},
            ${short ? 'SELL' : 'BUY'}, 'LIMIT', 'DAY', ${qtyAtoms}, ${notional}, ${limitMicros},
            'PLANNED', ${decisionAt}::timestamptz, ${decisionAt}::timestamptz, ${cycleId}, 'jev',
            ${'2'.repeat(64)}, ${'3'.repeat(64)}, ${generationHash}, ${sql.json(protection)}
          )`

          // Record active protective order events (target order + unrelated order on same symbol/cycle).
          const providerAt = yield* Effect.fromResult(sourceTimestamp(fillAt))
          const exitSide = short ? 'BUY' : 'SELL'
          for (const [idx, orderId] of [
            [1, targetBrokerOrderId],
            [2, otherBrokerOrderId],
          ] as const) {
            const eventId = yield* Effect.fromResult(canonicalHashV1Result({ intentId, orderId, seq: idx }))
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO broker_events (
                  event_id, schema_version, content_hash, event_kind, broker, account_id,
                  source_event_id, source_sequence, occurred_at, observed_at
                ) VALUES (
                  ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'ORDER', 'ALPACA', ${replayAccountId},
                  ${`order:${orderId}:${providerAt}`}, ${idx}, ${fillAt}::timestamptz, ${fillAt}::timestamptz
                )`
                yield* sql`INSERT INTO orders (
                  event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, parent_broker_order_id,
                  symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros, status, broker_updated_at
                ) VALUES (
                  ${eventId}, ${replayAccountId}, 'bayn.order.v3', ${orderId}, ${orderId}, ${intentId}, ${parentBrokerOrderId},
                  ${symbol}, ${exitSide}, 'LIMIT', 'DAY', ${qtyAtoms}, 0, ${limitMicros}, 'NEW', ${providerAt}
                )`
              }),
            )
          }

          // Record a valid EXIT advice evaluation (15 bps adverse move stays above the 26 bps protective stop).
          const slotMinute = '2026-09-04T14:47:00.000Z'
          const slot = buildRequestForSlot(native, cycleId, slotMinute, baseObservedAt, 0.0001)
          expect(
            yield* adviceStore.claimRequest({
              request: slot.evalRequest,
              entryDecisionHash: slot.entryDecisionHash,
              checkpointMinuteEndAt: slotMinute,
            }),
          ).toBe('CLAIMED')
          const decoded = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          const startedAt = '2026-09-04T14:47:10.050Z'
          const completedAt = '2026-09-04T14:47:10.150Z'
          const inference = {
            requestHash: slot.evalRequest.requestHash,
            responseHash,
            startedAt,
            completedAt,
            response: authenticateJevResponse(slot.evalRequest.requestHash, responseHash, decoded),
          }
          const receipt = Result.getOrThrow(
            makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
              startedAt,
              completedAt,
              outcome: { status: 'RECEIVED', inference },
            }),
          )
          const resolution = Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, receipt))
          yield* adviceStore.recordOutcome({
            request: slot.evalRequest,
            receipt,
            resolution,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
            factsHash: slot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: slot.contextSnapshotId,
            facts: slot.facts,
          })

          // Build a valid JevExitTarget for the recorded EXIT advice.
          const exitObsAt = '2026-09-04T14:47:11.000Z'
          const calendar = streamingFixtureRequest().calendar
          const pricing = Result.getOrThrow(
            jevPricingQuery(
              { identity: native.draft.identity, window: native.draft.window },
              v60,
              calendar,
              exitObsAt,
              [symbol],
              IntradaySnapshotPurpose.Liquidation,
            ),
          )
          const rawPricing = makeIntradayMomentumTestSnapshot(
            v60,
            { ...pricing, archiveWatermarks: [] },
            { [symbol]: 0 },
          )
          const exitPx = Number(slot.facts.executablePriceMicros) / 1_000_000
          const refreshed = streamingFixtureFromRaw(
            {
              ...rawPricing,
              quotes: rawPricing.quotes.map((q) =>
                q.symbol === symbol
                  ? {
                      ...q,
                      bidPrice: short ? exitPx - 0.02 : exitPx,
                      askPrice: short ? exitPx : exitPx + 0.02,
                      bidSize: 500,
                      askSize: 500,
                      eventAt: exitObsAt,
                      ingestedAt: exitObsAt,
                    }
                  : q,
              ),
            },
            pricing,
          ).snapshot
          const rows = Result.getOrThrow(persistIntradayRecordRows(refreshed))
          const freshAccount = { ...native.portfolio.brokerState.account, observedAt: exitObsAt }
          const freshPositions = native.portfolio.brokerState.positions.map((p) => ({ ...p, observedAt: exitObsAt }))
          const freshOrders = native.portfolio.brokerState.orders.map((o) => ({ ...o, observedAt: exitObsAt }))
          const freshStateHash = yield* Effect.fromResult(
            reconciledStateHash({
              account: freshAccount,
              positions: freshPositions,
              positionsObservedAt: exitObsAt,
              orders: freshOrders,
              ordersObservedAt: exitObsAt,
              accountingHash: native.portfolio.brokerState.accountingHash,
            }),
          )
          const freshPortfolio = {
            ...native.portfolio,
            brokerState: {
              ...native.portfolio.brokerState,
              account: freshAccount,
              positions: freshPositions,
              positionsObservedAt: exitObsAt,
              orders: freshOrders,
              ordersObservedAt: exitObsAt,
              reconciliation: {
                ...native.portfolio.brokerState.reconciliation,
                expectedHash: freshStateHash,
                observedHash: freshStateHash,
                reconciledAt: exitObsAt,
              },
            },
          }
          const exitTarget = Result.getOrThrow(
            decideJevExit({
              cycleId,
              sessionDate: native.draft.identity.executionSessionDate,
              protocol: v60,
              portfolio: freshPortfolio,
              symbol,
              observedAt: exitObsAt,
              trigger: {
                reason: JevExitReason.JevExitAdvice,
                manifest: refreshed.manifest,
                rows,
                advice: {
                  schemaVersion: 'bayn.jev-exit-advice.v1',
                  cycleId,
                  entryDecisionHash: slot.entryDecisionHash,
                  authorityGenerationHash: generationHash,
                  symbol,
                  checkpointMinuteEndAt: slotMinute,
                  positionSide: slot.facts.positionSide,
                  factsObservedAt: baseObservedAt,
                  contextSnapshotId: slot.contextSnapshotId,
                  facts: slot.facts,
                  request: slot.evalRequest.request,
                  requestHash: slot.evalRequest.requestHash,
                  requestId: slot.evalRequest.requestId,
                  inference,
                  receiptHash: receipt.receiptHash,
                  policyHash: jevExitAdvicePolicyHash,
                  decision: evaluateJevExitAdviceResponse({
                    facts: slot.facts,
                    request: slot.evalRequest.request,
                    rawResponse: inference.response,
                  }),
                },
              },
            }),
          )

          // Unrelated accepted cancels on the same symbol must NOT suppress recovery:
          // (a) different broker_order_id on same cycle/intent
          const unrelatedCancelAt = '2026-09-04T14:47:10.500Z'
          const otherReqHash = yield* Effect.fromResult(
            canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: otherBrokerOrderId }),
          )
          const nullContentHash = yield* Effect.fromResult(canonicalHashV1Result(null))
          yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
            VALUES (${intentId}, ${replayAccountId}, ${otherBrokerOrderId}, ${unrelatedCancelAt}::timestamptz, NULL, false)`
          yield* sql`INSERT INTO native_protection_cancel_receipts (
            intent_id, account_id, broker_order_id, requested_at,
            request_hash, request_id, response_status, response_content_hash, observed_at
          ) VALUES (
            ${intentId}, ${replayAccountId}, ${otherBrokerOrderId}, ${unrelatedCancelAt}::timestamptz,
            ${otherReqHash}, 'other-order-cancel', 204, ${nullContentHash}, ${unrelatedCancelAt}::timestamptz
          )`
          // (b) reanchor=true cancel on the same cycle/symbol
          const reanchorReqHash = yield* Effect.fromResult(
            canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: reanchorBrokerOrderId }),
          )
          yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
            VALUES (${intentId}, ${replayAccountId}, ${reanchorBrokerOrderId}, ${unrelatedCancelAt}::timestamptz, NULL, true)`
          yield* sql`INSERT INTO native_protection_cancel_receipts (
            intent_id, account_id, broker_order_id, requested_at,
            request_hash, request_id, response_status, response_content_hash, observed_at
          ) VALUES (
            ${intentId}, ${replayAccountId}, ${reanchorBrokerOrderId}, ${unrelatedCancelAt}::timestamptz,
            ${reanchorReqHash}, 'reanchor-cancel', 204, ${nullContentHash}, ${unrelatedCancelAt}::timestamptz
          )`
          // (c) cancel predating request.observedAt on the same cycle/symbol
          const earlierCancelAt = '2026-09-04T14:47:05.000Z'
          const earlierReqHash = yield* Effect.fromResult(
            canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: earlierBrokerOrderId }),
          )
          yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
            VALUES (${intentId}, ${replayAccountId}, ${earlierBrokerOrderId}, ${earlierCancelAt}::timestamptz, NULL, false)`
          yield* sql`INSERT INTO native_protection_cancel_receipts (
            intent_id, account_id, broker_order_id, requested_at,
            request_hash, request_id, response_status, response_content_hash, observed_at
          ) VALUES (
            ${intentId}, ${replayAccountId}, ${earlierBrokerOrderId}, ${earlierCancelAt}::timestamptz,
            ${earlierReqHash}, 'earlier-cancel', 204, ${nullContentHash}, ${earlierCancelAt}::timestamptz
          )`
          const targetReqHash = yield* Effect.fromResult(
            canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: targetBrokerOrderId }),
          )

          const afterUnrelated = yield* adviceStore.readPositionHistory({
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: slotMinute,
            observedAt: exitObsAt,
            protectionCancelTarget: { intentId, brokerOrderId: targetBrokerOrderId },
          })
          expect(afterUnrelated.pendingExit?.actionStatus).toBe('PENDING')

          // Advance simulated clock to exitObsAt and run real beginProtectionCancel (ambiguous ack: no receipt yet).
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${exitObsAt}::timestamptz WHERE account_id = ${replayAccountId}`
          const adm1 = yield* intentStore.beginProtectionCancel(intentId, targetBrokerOrderId, exitObsAt, exitTarget)
          expect(adm1._tag).toBe('New')
          if (adm1._tag !== 'New') throw new Error('expected New cancel command admission')

          // Ambiguous ack (command row persisted, receipt missing): lookup MUST stay PENDING (not suppress).
          const afterAmbiguous = yield* adviceStore.readPositionHistory({
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: slotMinute,
            observedAt: exitObsAt,
            protectionCancelTarget: { intentId, brokerOrderId: targetBrokerOrderId },
          })
          expect(afterAmbiguous.pendingExit?.actionStatus).toBe('PENDING')

          // Second pass before 5s cooldown / without fresh working-order observation -> PendingUnknown (no duplicate DELETE).
          const adm2 = yield* intentStore.beginProtectionCancel(intentId, targetBrokerOrderId, exitObsAt, exitTarget)
          expect(adm2._tag).toBe('PendingUnknown')

          // After 5s + fresh working order observation confirming the order is still active -> admits ONE retry (New).
          const retryObsAt = '2026-09-04T14:47:16.500Z'
          const retryProviderAt = yield* Effect.fromResult(sourceTimestamp(retryObsAt))
          const retryEventId = yield* Effect.fromResult(
            canonicalHashV1Result({ intentId, orderId: targetBrokerOrderId, seq: 3 }),
          )
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO broker_events (
                event_id, schema_version, content_hash, event_kind, broker, account_id,
                source_event_id, source_sequence, occurred_at, observed_at
              ) VALUES (
                ${retryEventId}, 'bayn.paper-broker-event.v1', ${retryEventId}, 'ORDER', 'ALPACA', ${replayAccountId},
                ${`order:${targetBrokerOrderId}:${retryProviderAt}`}, 3, ${retryObsAt}::timestamptz, ${retryObsAt}::timestamptz
              )`
              yield* sql`INSERT INTO orders (
                event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, parent_broker_order_id,
                symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros, status, broker_updated_at
              ) VALUES (
                ${retryEventId}, ${replayAccountId}, 'bayn.order.v3', ${targetBrokerOrderId}, ${targetBrokerOrderId}, ${intentId}, ${parentBrokerOrderId},
                ${symbol}, ${exitSide}, 'LIMIT', 'DAY', ${qtyAtoms}, 0, ${limitMicros}, 'NEW', ${retryProviderAt}
              )`
            }),
          )
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${retryObsAt}::timestamptz WHERE account_id = ${replayAccountId}`
          const admRetry = yield* intentStore.beginProtectionCancel(
            intentId,
            targetBrokerOrderId,
            retryObsAt,
            exitTarget,
          )
          expect(admRetry._tag).toBe('New')
          if (admRetry._tag !== 'New') throw new Error('expected New retry cancel command admission')

          // Record durable acceptance receipt for the retried command -> readPositionHistory MUST now report PROTECTION_CANCEL_ACCEPTED
          // both with and without explicit protectionCancelTarget!
          const acceptedAt = '2026-09-04T14:47:16.700Z'
          const accepted = yield* intentStore.recordProtectionCancelAccepted(admRetry.command, {
            brokerOrderId: targetBrokerOrderId,
            requestHash: targetReqHash,
            evidence: {
              requestId: 'cancel-accepted-req',
              status: 204,
              contentHash: nullContentHash,
              observedAt: acceptedAt,
            },
          })
          expect(accepted._tag).toBe('Accepted')

          // Lookup with explicit target -> PROTECTION_CANCEL_ACCEPTED
          const afterAcceptedWithTarget = yield* adviceStore.readPositionHistory({
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: slotMinute,
            observedAt: '2026-09-04T14:47:17.000Z',
            protectionCancelTarget: { intentId, brokerOrderId: targetBrokerOrderId },
          })
          expect(afterAcceptedWithTarget.pendingExit?.actionStatus).toBe('PROTECTION_CANCEL_ACCEPTED')

          // Lookup without explicit target (matches exact JEV_EXIT_ADVICE requestId) -> PROTECTION_CANCEL_ACCEPTED
          const afterAcceptedByReq = yield* adviceStore.readPositionHistory({
            cycleId,
            entryDecisionHash: slot.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: slotMinute,
            observedAt: '2026-09-04T14:47:17.000Z',
          })
          expect(afterAcceptedByReq.pendingExit?.actionStatus).toBe('PROTECTION_CANCEL_ACCEPTED')

          // Delayed publication retry via real IntentStore returns durable Accepted (no second DELETE).
          const adm3 = yield* intentStore.beginProtectionCancel(
            intentId,
            targetBrokerOrderId,
            '2026-09-04T14:47:17.000Z',
            exitTarget,
          )
          expect(adm3._tag).toBe('Accepted')

          // Verify unrelated exit advice requestId AND different cycle on same symbol are NOT suppressed by this accepted cancel.
          const otherRequestId = 'f'.repeat(64)
          const otherCycleId = 'e'.repeat(64)
          expect(
            yield* sql<{ matched: boolean }>`
              SELECT EXISTS (
                SELECT 1 FROM native_protection_cancel_commands c
                JOIN intents i USING (account_id, intent_id)
                JOIN native_protection_cancel_receipts r
                  USING (intent_id, account_id, broker_order_id, requested_at)
                WHERE i.cycle_id = ${cycleId}
                  AND i.symbol = ${symbol}
                  AND NOT c.reanchor
                  AND c.requested_at >= ${baseObservedAt}::timestamptz
                  AND c.exit_target->>'reason' = 'JEV_EXIT_ADVICE'
                  AND c.exit_target #>> '{evidence,trigger,advice,requestId}' = ${otherRequestId}
              ) AS matched
            `,
          ).toEqual([{ matched: false }])
          expect(
            yield* sql<{ matched: boolean }>`
              SELECT EXISTS (
                SELECT 1 FROM native_protection_cancel_commands c
                JOIN intents i USING (account_id, intent_id)
                JOIN native_protection_cancel_receipts r
                  USING (intent_id, account_id, broker_order_id, requested_at)
                WHERE i.cycle_id = ${otherCycleId}
                  AND i.symbol = ${symbol}
                  AND NOT c.reanchor
                  AND c.requested_at >= ${baseObservedAt}::timestamptz
              ) AS matched
            `,
          ).toEqual([{ matched: false }])

          // Advance observation past command.requested_at and confirm exitRequestedAt latches (ProtectionReleased workflow intact).
          const releaseCheckAt = '2026-09-04T14:47:17.500Z'
          const [latchRow] = yield* sql<{ exitRequestedAt: string | null }>`
            SELECT to_char(min(c.requested_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "exitRequestedAt"
            FROM native_protection_cancel_commands c
            JOIN intents i USING (intent_id)
            WHERE i.cycle_id = ${cycleId}
              AND NOT c.reanchor
              AND i.symbol = ${symbol}
              AND c.broker_order_id = ${targetBrokerOrderId}
              AND c.requested_at >= ${baseObservedAt}::timestamptz
              AND c.requested_at < ${releaseCheckAt}::timestamptz
          `
          expect(latchRow?.exitRequestedAt).toBe(adm1.command.requestedAt)
        }),
      )
    } finally {
      await intentRuntime.dispose()
    }
  })

  test('enforces v2 chart check constraints and derives truthful readJevConsultationMetrics joined on request_id', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const store = yield* makeJevExitAdviceStore

        const slot1Minute = '2026-09-04T14:47:00.000Z'
        const slot1 = buildRequestForSlot(native, cycleId, slot1Minute, '2026-09-04T14:47:10.000Z')
        expect((slot1.evalRequest.request.state as Record<string, unknown>)['schemaVersion']).toBe(
          'bayn.jev-exit-advice-state.v2',
        )

        // v2 check constraint rejects unused asset, legend without assets, and chart handle without assets
        const baseState = slot1.evalRequest.request.state as Record<string, unknown>
        const { legend: _legend, ...stateWithoutLegend } = baseState
        const { assets: _assets, ...reqWithoutAssets } = slot1.evalRequest.request
        const fakeAssetKey = 'bayn_chart_image_' + '0'.repeat(64)
        const fakeAssets = {
          [fakeAssetKey]: { type: 'image', format: 'png', data_base64: 'iVBORw0KGgo=' },
        }
        const invalidCases = [
          {
            id: 'f'.repeat(63) + '1',
            snap: 'e'.repeat(63) + '1',
            request: {
              ...reqWithoutAssets,
              assets: fakeAssets,
              state: { ...stateWithoutLegend, chart: 'AVAILABLE', legend: { blue_dashed_line: 'entry' } },
            },
          },
          {
            id: 'f'.repeat(63) + '2',
            snap: 'e'.repeat(63) + '2',
            request: {
              ...reqWithoutAssets,
              state: { ...stateWithoutLegend, chart: 'UNAVAILABLE', legend: { blue_dashed_line: 'entry' } },
            },
          },
          {
            id: 'f'.repeat(63) + '3',
            snap: 'e'.repeat(63) + '3',
            request: {
              ...reqWithoutAssets,
              state: { ...stateWithoutLegend, chart: fakeAssetKey },
            },
          },
        ]
        for (const bad of invalidCases) {
          const payload = { ...slot1.evalRequest, requestId: bad.id, snapshotId: bad.snap, request: bad.request }
          const res = yield* Effect.exit(
            sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
              VALUES (${bad.id}, ${cycleId}, ${generationHash}, ${sql.json(payload)})`,
          )
          expect(res._tag).toBe('Failure')
        }

        // Slot 1: VALID_EXIT with recorded closure referencing requestId -> actionTaken = 1
        expect(
          yield* store.claimRequest({
            request: slot1.evalRequest,
            entryDecisionHash: slot1.entryDecisionHash,
            checkpointMinuteEndAt: slot1Minute,
          }),
        ).toBe('CLAIMED')
        const decodedExit = Result.getOrThrow(decodeJevResponse(slot1.evalRequest.request, slot1.rawResponse))
        const exitRespHash = Result.getOrThrow(canonicalHashV1Result(decodedExit))
        const receipt1 = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot1.evalRequest, {
            startedAt: '2026-09-04T14:47:10.050Z',
            completedAt: '2026-09-04T14:47:10.200Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: slot1.evalRequest.requestHash,
                responseHash: exitRespHash,
                startedAt: '2026-09-04T14:47:10.050Z',
                completedAt: '2026-09-04T14:47:10.200Z',
                response: authenticateJevResponse(slot1.evalRequest.requestHash, exitRespHash, decodedExit),
              },
            },
          }),
        )
        yield* store.recordOutcome({
          request: slot1.evalRequest,
          receipt: receipt1,
          resolution: Result.getOrThrow(makeJevExitAdviceResolution(slot1.evalRequest, receipt1)),
          entryDecisionHash: slot1.entryDecisionHash,
          checkpointMinuteEndAt: slot1Minute,
          factsHash: slot1.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: slot1.contextSnapshotId,
          facts: slot1.facts,
        })
        const closureAt = '2026-09-04T14:47:11.000Z'
        const closureExpiresAt = '2026-09-04T14:47:41.000Z'
        const closureDoc = {
          schemaVersion: 'bayn.paper-cycle-closure.v1',
          cycleId,
          createdAt: closureAt,
          expiresAt: closureExpiresAt,
          contentHash: '1'.repeat(64),
          document: {
            schemaVersion: 'bayn.paper-cycle-decision.v2',
            contentHash: '2'.repeat(64),
            mode: 'PAPER',
            bindings: { cycleId },
            submissionCutoffAt: closureExpiresAt,
            expiresAt: closureExpiresAt,
            strategyDecision: {
              reason: 'JEV_EXIT_ADVICE',
              evidence: {
                trigger: {
                  advice: {
                    requestId: slot1.evalRequest.requestId,
                  },
                },
              },
            },
          },
        }
        yield* sql`
          INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
          VALUES (${cycleId}, ${sql.json(closureDoc)}, ${closureAt}::timestamptz, ${closureExpiresAt}::timestamptz)
        `

        // Slot 2: VALID_HOLD (received 200)
        const slot2Minute = '2026-09-04T14:52:00.000Z'
        const slot2 = buildRequestForSlot(native, cycleId, slot2Minute, '2026-09-04T14:52:10.000Z')
        expect(
          yield* store.claimRequest({
            request: slot2.evalRequest,
            entryDecisionHash: slot2.entryDecisionHash,
            checkpointMinuteEndAt: slot2Minute,
          }),
        ).toBe('CLAIMED')
        const decodedHold = Result.getOrThrow(decodeJevResponse(slot2.evalRequest.request, slot2.rawResponse))
        const holdRespHash = Result.getOrThrow(canonicalHashV1Result(decodedHold))
        const receipt2 = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot2.evalRequest, {
            startedAt: '2026-09-04T14:52:10.050Z',
            completedAt: '2026-09-04T14:52:10.200Z',
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: slot2.evalRequest.requestHash,
                responseHash: holdRespHash,
                startedAt: '2026-09-04T14:52:10.050Z',
                completedAt: '2026-09-04T14:52:10.200Z',
                response: authenticateJevResponse(slot2.evalRequest.requestHash, holdRespHash, decodedHold),
              },
            },
          }),
        )
        yield* store.recordOutcome({
          request: slot2.evalRequest,
          receipt: receipt2,
          resolution: Result.getOrThrow(makeJevExitAdviceResolution(slot2.evalRequest, receipt2)),
          entryDecisionHash: slot2.entryDecisionHash,
          checkpointMinuteEndAt: slot2Minute,
          factsHash: slot2.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'HOLD',
          subreason: null,
        })

        // Slot 3: HTTP 400 with safe HOLD evaluation (Dec 31 failure pattern) -> FAILED_HTTP, never validHold
        const slot3Minute = '2026-09-04T14:57:00.000Z'
        const slot3 = buildRequestForSlot(native, cycleId, slot3Minute, '2026-09-04T14:57:10.000Z')
        expect(
          yield* store.claimRequest({
            request: slot3.evalRequest,
            entryDecisionHash: slot3.entryDecisionHash,
            checkpointMinuteEndAt: slot3Minute,
          }),
        ).toBe('CLAIMED')
        const receipt3 = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot3.evalRequest, {
            startedAt: '2026-09-04T14:57:10.050Z',
            completedAt: '2026-09-04T14:57:10.200Z',
            outcome: {
              status: 'FAILED',
              failure: JevFailure.Status,
              httpStatus: 400,
              responseHash: null,
              rejectedResponse: null,
            },
          }),
        )
        yield* store.recordOutcome({
          request: slot3.evalRequest,
          receipt: receipt3,
          resolution: Result.getOrThrow(makeJevExitAdviceResolution(slot3.evalRequest, receipt3)),
          entryDecisionHash: slot3.entryDecisionHash,
          checkpointMinuteEndAt: slot3Minute,
          factsHash: slot3.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'HOLD',
          subreason: null,
        })

        const metrics = yield* readJevConsultationMetrics(sql, accountId, '2026-09-04', '2026-09-04T22:00:00.000Z')
        expect(metrics.status).toBe('AVAILABLE')
        if (metrics.status !== 'AVAILABLE') throw new Error('expected AVAILABLE metrics')
        expect(metrics.jevConsultations).toEqual({
          total: 3,
          validHold: 1,
          validExit: 1,
          failedHttp: 1,
          invalidAnswer: 0,
          expired: 0,
          pending: 0,
          skipped: 0,
          actionTaken: 1,
          metered: 2,
          notDispatched: 0,
          unknownUsage: 1,
          inputTokens: '840',
          outputTokens: '64',
          httpStatuses: { '200': 2, '400': 1 },
        })
        expect(metrics.jevHttpStatusByPurpose.MANAGE).toEqual({
          total: 3,
          received: 2,
          failed: 1,
          notDispatched: 0,
          metered: 2,
          unknownUsage: 1,
          inputTokens: '840',
          outputTokens: '64',
          byStatus: { '200': 2, '400': 1 },
        })
      }),
    )
  })

  test('0297 retains pre-existing v1 MANAGE rows, blocks new v1 MANAGE inserts, admits v2, and reports UNAVAILABLE to restricted audit role', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 296)

        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const slot1Minute = '2026-09-04T14:47:00.000Z'
        const slot1 = buildRequestForSlot(native, cycleId, slot1Minute, '2026-09-04T14:47:10.000Z')
        const baseState = slot1.evalRequest.request.state as Record<string, unknown>
        const { legend: _legend, ...stateWithoutLegend } = baseState
        const { assets: _assets, ...reqWithoutAssets } = slot1.evalRequest.request
        const fakeAssetKey = 'bayn_chart_image_' + '0'.repeat(64)
        const fakeAssets = {
          [fakeAssetKey]: { type: 'image' as const, format: 'png' as const, data_base64: 'iVBORw0KGgo=' },
        }

        // Pre-0297: insert a real retained historical Dec-31-shaped v1 MANAGE row (chart: 'AVAILABLE' + assets + legend)
        const retainedV1Request = {
          ...reqWithoutAssets,
          assets: fakeAssets,
          state: {
            ...stateWithoutLegend,
            schemaVersion: 'bayn.jev-exit-advice-state.v1',
            chart: 'AVAILABLE',
            legend: { blue_dashed_line: 'entry' },
          },
        }
        const retainedV1ReqHash = Result.getOrThrow(canonicalHashV1Result(retainedV1Request))
        const retainedV1Material = {
          schemaVersion: 'bayn.jev-evaluation-request.v1' as const,
          cycleId,
          authorityGenerationHash: generationHash,
          snapshotId: 'a'.repeat(63) + '1',
          symbol: slot1.evalRequest.symbol,
          observedAt: slot1.evalRequest.observedAt,
          expiresAt: slot1.evalRequest.expiresAt,
          requestHash: retainedV1ReqHash,
          request: retainedV1Request,
        }
        const retainedV1RequestId = Result.getOrThrow(canonicalHashV1Result(retainedV1Material))
        const retainedV1EvalRequest = { ...retainedV1Material, requestId: retainedV1RequestId }
        const retainedV1ReceiptMaterial = {
          schemaVersion: 'bayn.jev-evaluation-receipt.v1' as const,
          requestId: retainedV1RequestId,
          startedAt: '2026-09-04T14:47:10.050Z',
          completedAt: '2026-09-04T14:47:10.200Z',
          outcome: {
            status: 'FAILED' as const,
            failure: JevFailure.Status,
            httpStatus: 400,
            responseHash: null,
            rejectedResponse: null,
          },
        }
        const retainedV1ReceiptHash = Result.getOrThrow(canonicalHashV1Result(retainedV1ReceiptMaterial))
        const retainedV1Receipt = { ...retainedV1ReceiptMaterial, receiptHash: retainedV1ReceiptHash }
        const retainedV1Resolution = Result.getOrThrow(
          makeJevExitAdviceResolution(retainedV1EvalRequest as unknown as typeof slot1.evalRequest, retainedV1Receipt),
        )

        yield* sql`
          INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${retainedV1RequestId}, ${cycleId}, ${generationHash}, ${sql.json(retainedV1EvalRequest)})
        `
        yield* sql`
          INSERT INTO jev_exit_advice_claims (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at, request_id)
          VALUES (${cycleId}, ${slot1.entryDecisionHash}, ${slot1.evalRequest.symbol}, ${slot1Minute}::timestamptz, ${retainedV1RequestId})
        `
        yield* sql`
          INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
          VALUES (${retainedV1RequestId}, ${retainedV1ReceiptHash}, ${sql.json(retainedV1Receipt)})
        `
        yield* sql`
          INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
          VALUES (${retainedV1RequestId}, ${retainedV1Resolution.resolutionHash}, ${sql.json(retainedV1Resolution)})
        `
        yield* sql`
          INSERT INTO jev_exit_advice_evaluations (request_id, facts_hash, policy_hash, action, subreason, evaluated_at)
          VALUES (${retainedV1RequestId}, ${slot1.factsHash}, ${'b'.repeat(64)}, 'HOLD', NULL, '2026-09-04T14:47:10.200Z'::timestamptz)
        `

        // Apply migration 0297 on top of the retained v1 row.
        yield* sql.withTransaction(jevExitAdviceV2)

        // Retained historical v1 row remains readable by authorized operator and classifies truthfully as FAILED_HTTP 400.
        const operatorMetrics = yield* readJevConsultationMetrics(
          sql,
          accountId,
          '2026-09-04',
          '2026-09-04T22:00:00.000Z',
        )
        expect(operatorMetrics).toEqual({
          status: 'AVAILABLE',
          jevConsultations: {
            total: 1,
            validHold: 0,
            validExit: 0,
            failedHttp: 1,
            invalidAnswer: 0,
            expired: 0,
            pending: 0,
            skipped: 0,
            actionTaken: 0,
            metered: 0,
            notDispatched: 0,
            unknownUsage: 1,
            inputTokens: '0',
            outputTokens: '0',
            httpStatuses: { '400': 1 },
          },
          jevHttpStatusByPurpose: {
            ENTRY: {
              total: 0,
              received: 0,
              failed: 0,
              notDispatched: 0,
              metered: 0,
              unknownUsage: 0,
              inputTokens: '0',
              outputTokens: '0',
              byStatus: {},
            },
            MANAGE: {
              total: 1,
              received: 0,
              failed: 1,
              notDispatched: 0,
              metered: 0,
              unknownUsage: 1,
              inputTokens: '0',
              outputTokens: '0',
              byStatus: { '400': 1 },
            },
            OTHER: {
              total: 0,
              received: 0,
              failed: 0,
              notDispatched: 0,
              metered: 0,
              unknownUsage: 0,
              inputTokens: '0',
              outputTokens: '0',
              byStatus: {},
            },
          },
        })

        // Post-0297: new v1 MANAGE inserts (both malformed chart='AVAILABLE' and no-chart v1) MUST be rejected.
        const rejectedV1Cases = [
          {
            id: 'c'.repeat(63) + '1',
            snap: 'd'.repeat(63) + '1',
            request: retainedV1Request,
          },
          {
            id: 'c'.repeat(63) + '2',
            snap: 'd'.repeat(63) + '2',
            request: {
              ...reqWithoutAssets,
              state: {
                ...stateWithoutLegend,
                schemaVersion: 'bayn.jev-exit-advice-state.v1',
                chart: 'UNAVAILABLE',
              },
            },
          },
        ]
        for (const bad of rejectedV1Cases) {
          const payload = { ...slot1.evalRequest, requestId: bad.id, snapshotId: bad.snap, request: bad.request }
          const res = yield* Effect.exit(
            sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
              VALUES (${bad.id}, ${cycleId}, ${generationHash}, ${sql.json(payload)})`,
          )
          expect(res._tag).toBe('Failure')
        }

        // Post-0297: valid v2 MANAGE no-chart AND chart-bound inserts MUST succeed.
        const validV2NoChartId = 'e'.repeat(63) + '1'
        const validV2NoChart = {
          ...slot1.evalRequest,
          requestId: validV2NoChartId,
          snapshotId: 'f'.repeat(63) + '1',
          request: {
            ...reqWithoutAssets,
            state: {
              ...stateWithoutLegend,
              schemaVersion: 'bayn.jev-exit-advice-state.v2',
              chart: 'UNAVAILABLE',
            },
          },
        }
        yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${validV2NoChartId}, ${cycleId}, ${generationHash}, ${sql.json(validV2NoChart)})`

        const validV2ChartId = 'e'.repeat(63) + '2'
        const validV2Chart = {
          ...slot1.evalRequest,
          requestId: validV2ChartId,
          snapshotId: 'f'.repeat(63) + '2',
          request: {
            ...reqWithoutAssets,
            assets: fakeAssets,
            state: {
              ...stateWithoutLegend,
              schemaVersion: 'bayn.jev-exit-advice-state.v2',
              chart: fakeAssetKey,
              legend: { blue_dashed_line: 'entry' },
            },
          },
        }
        yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${validV2ChartId}, ${cycleId}, ${generationHash}, ${sql.json(validV2Chart)})`

        // Restricted audit role (isolated inside a rolled-back transaction so parallel CI DBs never contend on bayn_audit_ro)
        // receives explicit UNAVAILABLE with zero SQL errors, zero fabricated zeros, and zero grant changes.
        const rollback = Symbol('discard restricted audit role')
        let restrictedMetrics: unknown
        const rolledBack = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`CREATE ROLE bayn_restricted_audit_0297_test NOLOGIN`
              yield* sql`GRANT USAGE ON SCHEMA public TO bayn_restricted_audit_0297_test`
              yield* sql`GRANT SELECT ON TABLE public.autonomous_cycles, public.autonomous_cycle_paper_closures, public.autonomous_cycle_paper_close_replans TO bayn_restricted_audit_0297_test`
              yield* sql`SET LOCAL ROLE bayn_restricted_audit_0297_test`
              restrictedMetrics = yield* readJevConsultationMetrics(
                sql,
                accountId,
                '2026-09-04',
                '2026-09-04T22:00:00.000Z',
              )
              return yield* Effect.fail(rollback)
            }),
          )
          .pipe(Effect.flip)
        expect(rolledBack).toBe(rollback)
        expect(restrictedMetrics).toEqual({
          status: 'UNAVAILABLE',
          reason: 'INSUFFICIENT_PRIVILEGES',
          missingTables: [
            'public.jev_evaluation_requests',
            'public.jev_evaluation_receipts',
            'public.jev_exit_advice_claims',
            'public.jev_exit_advice_evaluations',
          ],
        })
      }),
    )
  })

  test('readJevConsultationMetrics reports in-flight claimed MANAGE requests as PENDING before expiresAt and handles later receipt cutoffs', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* makeJevExitAdviceStore
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 298)

        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
        const cycleId = yield* seedV60CycleAndAuthority(native)
        const slotMinute = '2026-09-04T14:47:00.000Z'
        const slot = buildRequestForSlot(native, cycleId, slotMinute, '2026-09-04T14:47:10.000Z')
        const expiresMs = Date.parse(slot.evalRequest.expiresAt)
        const beforeExpires = new Date(expiresMs - 1).toISOString()
        const atExpires = slot.evalRequest.expiresAt
        const afterExpires = new Date(expiresMs + 1).toISOString()

        expect(
          yield* store.claimRequest({
            request: slot.evalRequest,
            entryDecisionHash: slot.entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
          }),
        ).toBe('CLAIMED')

        // Before receipt exists: PENDING strictly before expiresAt, EXPIRED at and after expiresAt.
        const pendingBeforeExpiry = yield* readJevConsultationMetrics(sql, accountId, '2026-09-04', beforeExpires)
        expect(pendingBeforeExpiry).toMatchObject({
          status: 'AVAILABLE',
          jevConsultations: {
            total: 1,
            validHold: 0,
            validExit: 0,
            failedHttp: 0,
            invalidAnswer: 0,
            expired: 0,
            pending: 1,
            skipped: 0,
            unknownUsage: 1,
            httpStatuses: {},
          },
          jevHttpStatusByPurpose: {
            MANAGE: { total: 1, received: 0, failed: 0, notDispatched: 0, unknownUsage: 1, byStatus: { NONE: 1 } },
          },
        })

        for (const cutoff of [atExpires, afterExpires]) {
          const expired = yield* readJevConsultationMetrics(sql, accountId, '2026-09-04', cutoff)
          expect(expired).toMatchObject({
            status: 'AVAILABLE',
            jevConsultations: {
              total: 1,
              validHold: 0,
              expired: 1,
              pending: 0,
              unknownUsage: 1,
              httpStatuses: {},
            },
          })
        }

        // Persist a valid receipt received before expiresAt.
        const completedAt = '2026-09-04T14:47:10.200Z'
        const completedMs = Date.parse(completedAt)
        const decodedHold = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
        const holdRespHash = Result.getOrThrow(canonicalHashV1Result(decodedHold))
        const receipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
            startedAt: '2026-09-04T14:47:10.050Z',
            completedAt,
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: slot.evalRequest.requestHash,
                responseHash: holdRespHash,
                startedAt: '2026-09-04T14:47:10.050Z',
                completedAt,
                response: authenticateJevResponse(slot.evalRequest.requestHash, holdRespHash, decodedHold),
              },
            },
          }),
        )
        yield* store.recordOutcome({
          request: slot.evalRequest,
          receipt,
          resolution: Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, receipt)),
          entryDecisionHash: slot.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
          factsHash: slot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'HOLD',
          subreason: null,
        })

        // Earlier audit cuts (before/at completedAt) still observe PENDING and do not leak the later receipt.
        for (const earlyCutoff of [new Date(completedMs - 1).toISOString(), completedAt]) {
          const stillPending = yield* readJevConsultationMetrics(sql, accountId, '2026-09-04', earlyCutoff)
          expect(stillPending).toMatchObject({
            status: 'AVAILABLE',
            jevConsultations: {
              total: 1,
              validHold: 0,
              expired: 0,
              pending: 1,
              metered: 0,
              unknownUsage: 1,
              httpStatuses: {},
            },
            jevHttpStatusByPurpose: {
              MANAGE: { total: 1, received: 0, failed: 0, unknownUsage: 1, byStatus: { NONE: 1 } },
            },
          })
        }

        // Once the cutoff advances past completedAt (both before expiresAt and at session end), VALID_HOLD is reported.
        for (const lateCutoff of [new Date(completedMs + 1).toISOString(), '2026-09-04T22:00:00.000Z']) {
          const settled = yield* readJevConsultationMetrics(sql, accountId, '2026-09-04', lateCutoff)
          expect(settled).toMatchObject({
            status: 'AVAILABLE',
            jevConsultations: {
              total: 1,
              validHold: 1,
              expired: 0,
              pending: 0,
              metered: 1,
              unknownUsage: 0,
              inputTokens: '420',
              outputTokens: '32',
              httpStatuses: { '200': 1 },
            },
            jevHttpStatusByPurpose: {
              MANAGE: {
                total: 1,
                received: 1,
                failed: 0,
                metered: 1,
                unknownUsage: 0,
                inputTokens: '420',
                outputTokens: '32',
                byStatus: { '200': 1 },
              },
            },
          })
        }
      }),
    )
  })

  test('no-EXIT 4-HOLD hot path executes only SET LOCAL and the 2-table probe while short timeoutMs still bounds pool wait', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV61Document)
        const cycleId = yield* seedV61CycleAndAuthority(native)
        const seedStore = yield* makeJevExitAdviceStore

        const slots = [
          '2026-09-04T14:47:00.000Z',
          '2026-09-04T14:52:00.000Z',
          '2026-09-04T14:57:00.000Z',
          '2026-09-04T15:02:00.000Z',
        ]
        let entryDecisionHash = ''
        let symbol = ''
        for (const slotMinute of slots) {
          const observedAt = utcInstantFromEpochMillis(Date.parse(slotMinute) + 10_000)
          const slot = buildRequestForSlot(native, cycleId, slotMinute, observedAt, 0.0003, v61)
          entryDecisionHash = slot.entryDecisionHash
          symbol = slot.symbol
          expect(
            yield* seedStore.claimRequest({
              request: slot.evalRequest,
              entryDecisionHash,
              checkpointMinuteEndAt: slotMinute,
            }),
          ).toBe('CLAIMED')
          const receipt = Result.getOrThrow(
            makeJevExitAdviceEvaluationReceipt(slot.evalRequest, {
              startedAt: utcInstantFromEpochMillis(Date.parse(observedAt) + 50),
              completedAt: utcInstantFromEpochMillis(Date.parse(observedAt) + 100),
              outcome: {
                status: 'FAILED',
                failure: JevFailure.Timeout,
                httpStatus: null,
                responseHash: null,
                rejectedResponse: null,
              },
            }),
          )
          const resolution = Result.getOrThrow(makeJevExitAdviceResolution(slot.evalRequest, receipt))
          yield* seedStore.recordOutcome({
            request: slot.evalRequest,
            receipt,
            resolution,
            entryDecisionHash,
            checkpointMinuteEndAt: slotMinute,
            factsHash: slot.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'HOLD',
            subreason: null,
          })
        }

        const executedStatements: string[] = []
        const tracingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const strings = argArray[0] as TemplateStringsArray | undefined
            if (Array.isArray(strings)) executedStatements.push(strings.join('?'))
            return Reflect.apply(target as (...args: unknown[]) => unknown, thisArg, argArray)
          },
        }) as PgClient.PgClient
        const tracedStore = yield* makeJevExitAdviceStore.pipe(Effect.provideService(PgClient.PgClient, tracingSql))

        const checkpointMinuteEndAt = '2026-09-04T17:10:00.000Z'
        const observedAt = '2026-09-04T17:10:01.000Z'

        for (const timeoutMs of [undefined, 5_000]) {
          executedStatements.length = 0
          const history = yield* tracedStore.readPositionHistory({
            cycleId,
            entryDecisionHash,
            symbol,
            checkpointMinuteEndAt,
            observedAt,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          })
          expect(history).toEqual({
            evaluationCount: 4,
            latestCheckpointMinuteEndAt: '2026-09-04T15:02:00.000Z',
          })
          expect(executedStatements).toHaveLength(2)
          expect(executedStatements[0]).toContain("SET LOCAL statement_timeout = '5000ms'")
          expect(executedStatements[1]).toContain('jev_exit_advice_claims')
          expect(executedStatements[1]).toContain('jev_exit_advice_evaluations')
          expect(executedStatements[1]).not.toContain('jev_evaluation_requests')
          expect(executedStatements[1]).not.toContain('intents')
          expect(executedStatements[1]).not.toContain('native_protection_cancel_commands')
        }

        // Short timeoutMs (< 5000ms) uses set_config('statement_timeout', ...) and bounds pool wait.
        executedStatements.length = 0
        const shortRead = yield* tracedStore.readPositionHistory({
          cycleId,
          entryDecisionHash,
          symbol,
          checkpointMinuteEndAt,
          observedAt,
          timeoutMs: 1_000,
        })
        expect(shortRead.evaluationCount).toBe(4)
        expect(executedStatements).toHaveLength(2)
        expect(executedStatements[0]).toContain("set_config('statement_timeout'")
        expect(executedStatements[0]).not.toContain('lock_timeout')

        const startedTimeoutCheck = Date.now()
        const fiber1 = yield* sql`SELECT pg_sleep(0.8)`.pipe(Effect.forkChild)
        const fiber2 = yield* sql`SELECT pg_sleep(0.8)`.pipe(Effect.forkChild)
        yield* Effect.sleep('30 millis')
        const blocked = yield* tracedStore
          .readPositionHistory({
            cycleId,
            entryDecisionHash,
            symbol,
            checkpointMinuteEndAt,
            observedAt,
            timeoutMs: 120,
          })
          .pipe(Effect.exit)
        const elapsedMs = Date.now() - startedTimeoutCheck
        yield* Effect.all([Fiber.join(fiber1), Fiber.join(fiber2)])
        expect(blocked._tag).toBe('Failure')
        expect(elapsedMs).toBeLessThan(1_800)

        // Recording a real v61 v2 EXIT on the full 0300 schema transitions readPositionHistory to recover pendingExit.
        // Progressive cooldown after 4 evaluations is 10 minutes (15:02 -> 15:12).
        const exitSlotMinute = '2026-09-04T15:12:00.000Z'
        const exitObservedAt = '2026-09-04T15:12:10.000Z'
        const exitSlot = buildRequestForSlot(native, cycleId, exitSlotMinute, exitObservedAt, 0.0003, v61)
        expect(
          yield* seedStore.claimRequest({
            request: exitSlot.evalRequest,
            entryDecisionHash,
            checkpointMinuteEndAt: exitSlotMinute,
          }),
        ).toBe('CLAIMED')
        const decodedExit = Result.getOrThrow(decodeJevResponse(exitSlot.evalRequest.request, exitSlot.rawResponse))
        const exitResponseHash = Result.getOrThrow(canonicalHashV1Result(decodedExit))
        const exitStartedAt = '2026-09-04T15:12:10.050Z'
        const exitCompletedAt = '2026-09-04T15:12:10.200Z'
        const exitReceipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(exitSlot.evalRequest, {
            startedAt: exitStartedAt,
            completedAt: exitCompletedAt,
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: exitSlot.evalRequest.requestHash,
                responseHash: exitResponseHash,
                startedAt: exitStartedAt,
                completedAt: exitCompletedAt,
                response: authenticateJevResponse(exitSlot.evalRequest.requestHash, exitResponseHash, decodedExit),
              },
            },
          }),
        )
        const exitResolution = Result.getOrThrow(makeJevExitAdviceResolution(exitSlot.evalRequest, exitReceipt))
        yield* seedStore.recordOutcome({
          request: exitSlot.evalRequest,
          receipt: exitReceipt,
          resolution: exitResolution,
          entryDecisionHash,
          checkpointMinuteEndAt: exitSlotMinute,
          factsHash: exitSlot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: exitSlot.contextSnapshotId,
          facts: exitSlot.facts,
        })
        const recovered = yield* tracedStore.readPositionHistory({
          cycleId,
          entryDecisionHash,
          symbol,
          checkpointMinuteEndAt: exitSlotMinute,
          observedAt: '2026-09-04T15:12:11.000Z',
        })
        expect(recovered.evaluationCount).toBe(5)
        expect(recovered.latestCheckpointMinuteEndAt).toBe(exitSlotMinute)
        expect(recovered.pendingExit).toBeDefined()
        expect(recovered.pendingExit!.request.requestId).toBe(exitSlot.evalRequest.requestId)
        expect(recovered.pendingExit!.actionStatus).toBe('PENDING')
        expect(recovered.pendingExit!.subreason).toBe('FAILED_THESIS')
        expect(recovered.pendingExit!.contextSnapshotId).toBe(exitSlot.contextSnapshotId)
        expect(recovered.pendingExit!.facts).toEqual(exitSlot.facts)
      }),
    )
  })

  test('persists, recovers, validates, and transitions ORB setup EXIT through the real PostgreSQL store contract', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
        const sql = yield* PgClient.PgClient

        const orbSetup = createOpeningRangeBreakoutSetup({
          candidateSymbols: ['AAPL', 'MSFT'],
          protectiveStopBps: 120,
          profitTargetBps: 240,
        })
        const servingPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: orbSetup })
        const symbol = 'AAPL'
        const orbFillAt = xenonTestSession.at(17, 2_000)
        const checkpoint1At = xenonTestSession.at(19, 1_000)
        const checkpoint1EndAt = xenonTestSession.at(19, 0)
        const insidePrice = 100.0
        const fillPrice = 100.9

        const rangeMaterial = {
          symbol,
          sessionDate: xenonTestSession.sessionDate,
          windowStartAt: xenonTestSession.at(0, 0),
          windowEndAt: xenonTestSession.at(15, 0),
          open: 100.0,
          high: 100.2,
          low: 99.8,
          close: 100.05,
          barCount: 15,
        }
        const rangeHash = yield* Effect.fromResult(canonicalHashV1Result(rangeMaterial))
        const frozenRange = { ...rangeMaterial, rangeHash }

        const native = nativeJevFixture(JevPurpose.Manage, orbFillAt, accountId, candidateJevProtocolV61Document)
        if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        const cycleId = yield* seedV61CycleAndAuthority(native, accountId, xenonTestSession.at(17, 0))

        const baseSymbol = native.portfolio.entryFills[0]!.symbol
        const basePos = native.portfolio.brokerState.positions.find((p) => p.symbol === baseSymbol)!
        const baseFill = native.portfolio.entryFills[0]!
        const basePlan = native.portfolio.exitPolicy.plans[baseSymbol]!
        const entryMicros = BigInt(Math.round(fillPrice * 1_000_000))
        const stopMicros = BigInt(Math.round(fillPrice * 0.988 * 1_000_000))
        const stopLimitMicros = BigInt(Math.round(fillPrice * 0.986 * 1_000_000))
        const targetMicros = BigInt(Math.round(fillPrice * 1.024 * 1_000_000))
        const qtyAtomsBig = 10n * quantityScale
        const absCostMicros = ((qtyAtomsBig * entryMicros) / quantityScale).toString()
        const exitPlan: FundedEntryExitPlan = {
          schemaVersion: 'bayn.jev-funded-exit-plan.v4',
          levels: {
            ...basePlan.levels,
            schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
            symbol,
            sourceStartAt: xenonTestSession.at(0, 0),
            sourceEndAt: xenonTestSession.at(17, 0),
            maximumHoldingMinutes: 90,
            maximumEntryPriceMicros: entryMicros.toString(),
            stopPriceMicros: stopMicros.toString(),
            stopLimitPriceMicros: stopLimitMicros.toString(),
            profitLimitPriceMicros: targetMicros.toString(),
            source: {
              setup: 'SETUP_POLICY',
              setupId: orbSetup.ref.setupId,
              setupVersionHash: orbSetup.ref.versionHash,
              tag: orbSetup.tags[0],
              targetBasis: 'PROTECTIVE_BRACKET',
              state: { frozenRange },
            },
          },
          maximumQuantityAtoms: qtyAtomsBig.toString(),
          acquisitionCostMicros: absCostMicros,
          estimatedStopNetMicros: ((qtyAtomsBig * stopLimitMicros) / quantityScale).toString(),
          estimatedTargetNetMicros: ((qtyAtomsBig * targetMicros) / quantityScale).toString(),
        } as unknown as FundedEntryExitPlan
        const exitPolicy = {
          ...native.portfolio.exitPolicy,
          plans: { [symbol]: exitPlan },
        }
        const positions = [
          {
            ...basePos,
            symbol,
            quantityAtoms: qtyAtomsBig.toString(),
            averageEntryPriceMicros: entryMicros.toString(),
            costBasisMicros: absCostMicros,
            marketPriceMicros: entryMicros.toString(),
            marketValueMicros: absCostMicros,
            unrealizedPnlMicros: '0',
            observedAt: checkpoint1At,
          },
        ]
        const absBaseStr = (
          BigInt(basePos.quantityAtoms) < 0n ? -BigInt(basePos.quantityAtoms) : BigInt(basePos.quantityAtoms)
        ).toString()
        const orders = native.portfolio.brokerState.orders
          .map((order) => {
            if (order.symbol !== baseSymbol) return { ...order, observedAt: checkpoint1At }
            const nextFilled =
              order.filledQuantityAtoms === absBaseStr ? qtyAtomsBig.toString() : order.filledQuantityAtoms
            const minQty = order.status === 'CANCELED' ? BigInt(nextFilled) + quantityScale : BigInt(nextFilled)
            const currentQty = order.quantityAtoms ?? '0'
            const nextQty = BigInt(currentQty) > minQty ? currentQty : minQty.toString()
            return {
              ...order,
              symbol,
              quantityAtoms: nextQty,
              filledQuantityAtoms: nextFilled,
              observedAt: checkpoint1At,
            }
          })
          .toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
        const account = { ...native.portfolio.brokerState.account, observedAt: checkpoint1At }
        const stateHash = yield* Effect.fromResult(
          reconciledStateHash({
            account,
            positions,
            positionsObservedAt: checkpoint1At,
            orders,
            ordersObservedAt: checkpoint1At,
            accountingHash: native.portfolio.brokerState.accountingHash,
          }),
        )
        const portfolio = {
          ...native.portfolio,
          brokerState: {
            ...native.portfolio.brokerState,
            account,
            positions,
            positionsObservedAt: checkpoint1At,
            orders,
            ordersObservedAt: checkpoint1At,
            reconciliation: {
              ...native.portfolio.brokerState.reconciliation,
              expectedHash: stateHash,
              observedHash: stateHash,
              reconciledAt: checkpoint1At,
            },
          },
          entryFills: [
            {
              ...baseFill,
              symbol,
              side: 'BUY' as const,
              quantityAtoms: qtyAtomsBig.toString(),
              priceAtoms: (entryMicros * 1_000n).toString(),
              feeMicros: '0',
              occurredAt: orbFillAt,
            },
          ],
          exitPolicy,
        }
        const pricingQuery = yield* Effect.fromResult(
          jevPricingQuery(
            { identity: native.draft.identity, window: native.draft.window },
            v61,
            xenonTestSession.calendar,
            checkpoint1At,
            [symbol],
            IntradaySnapshotPurpose.Liquidation,
          ),
        )
        const pricingRaw = makeIntradayMomentumTestSnapshot(
          v61,
          { ...pricingQuery, archiveWatermarks: [] },
          { [symbol]: 0 },
        )
        const pricingQuotes = pricingRaw.quotes.map((q) => ({
          ...q,
          bidPrice: insidePrice - 0.01,
          askPrice: insidePrice + 0.01,
          bidSize: 500,
          askSize: 500,
          eventAt: utcInstantFromEpochMillis(Date.parse(checkpoint1At) - 200),
          ingestedAt: utcInstantFromEpochMillis(Date.parse(checkpoint1At) - 100),
        }))
        const pricingSnapshot = streamingFixtureFromRaw({ ...pricingRaw, quotes: pricingQuotes }, pricingQuery).snapshot
        const pricingRows = yield* Effect.fromResult(persistIntradayRecordRows(pricingSnapshot))
        const hold = yield* Effect.fromResult(
          decideJevPositionHold({
            cycleId,
            sessionDate: xenonTestSession.sessionDate,
            protocol: v61,
            portfolio: portfolio as never,
            observedAt: checkpoint1At,
            symbol,
            authorityGenerationHash: generationHash,
            source: { manifest: pricingSnapshot.manifest, rows: pricingRows },
          }),
        )
        const activeCycle = { ...native.draft, state: 'ACTIVE' as const } as unknown as Parameters<
          typeof prepareJevPositionExitConsultation
        >[0]['cycle']

        const makeOrbExitWire = (mode: 'EXIT' | 'HOLD') => ({
          model: jevModel,
          answers: {
            orb_exit_evidence_identifiable: { type: 'noul', noul: 0.92 },
            orb_reentry_posture: {
              type: 'choice',
              choice: mode === 'EXIT' ? 'failed_breakout' : 'shallow_retest',
              confidence: 0.88,
              probabilities:
                mode === 'EXIT'
                  ? { failed_breakout: 0.78, shallow_retest: 0.12, stalled_inside_band: 0.1 }
                  : { failed_breakout: 0.12, shallow_retest: 0.76, stalled_inside_band: 0.12 },
            },
            orb_range_failure_confirmed: { type: 'noul', noul: mode === 'EXIT' ? 0.86 : 0.2 },
          },
          usage: { input_tokens: 240, output_tokens: 18 },
        })
        const marketData = {
          check: Effect.void,
          verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
          loadSnapshot: (query: typeof pricingQuery) =>
            Effect.sync(() => {
              const raw = makeIntradayMomentumTestSnapshot(v61, { ...query, archiveWatermarks: [] }, { [symbol]: 0 })
              const bars = raw.bars.map((bar) => {
                const t = Math.round((Date.parse(bar.eventAt) - xenonTestSession.openMs) / 60_000)
                if (t <= 14) {
                  const close = t % 2 === 0 ? 100.05 : 99.95
                  return { ...bar, open: 100.0, high: 100.2, low: 99.8, close, volume: 10_000 }
                }
                if (t <= 16) {
                  const close = 100.8 + (t - 15) * 0.1
                  return { ...bar, open: close - 0.15, high: close + 0.05, low: close - 0.2, close, volume: 25_000 }
                }
                return {
                  ...bar,
                  open: insidePrice,
                  high: insidePrice + 0.05,
                  low: insidePrice - 0.05,
                  close: insidePrice,
                  volume: 15_000,
                }
              })
              const quotes = raw.quotes.map((q) => ({
                ...q,
                bidPrice: insidePrice - 0.01,
                askPrice: insidePrice + 0.01,
                bidSize: 500,
                askSize: 500,
                eventAt: utcInstantFromEpochMillis(Date.parse(query.observedAt) - 200),
                ingestedAt: utcInstantFromEpochMillis(Date.parse(query.observedAt) - 100),
              }))
              return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
            }),
        }

        const pgStore = yield* makeJevExitAdviceStore
        const mockHttp = HttpClient.make((request) =>
          Effect.sync(() => {
            const body = request.body as { readonly body?: Uint8Array }
            const bytes = request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(body.body!) : body.body!
            const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
              readonly questions: Record<string, unknown>
            }
            expect('orb_range_failure_confirmed' in parsed.questions).toBe(true)
            return HttpClientResponse.fromWeb(request, Response.json(makeOrbExitWire('EXIT')))
          }),
        )
        const liveLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, mockHttp)),
          ),
          Layer.succeed(JevExitAdviceStore, pgStore),
        )

        const exitTarget = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkpoint1At))
          const prepared = yield* prepareJevPositionExitConsultation({
            hold: hold as JevPositionHold,
            cycle: activeCycle,
            calendar: xenonTestSession.calendar,
            marketData,
            loadContextSnapshot: makeJevExitContextLoader(marketData),
            beforeMs: Date.parse(xenonTestSession.at(40, 0)),
            servingPolicy,
          })
          expect(prepared?.mode).toBe('CONSULT')
          return yield* executeJevPositionExitConsultation(prepared!)
        }).pipe(Effect.provide(liveLayer), Effect.provide(TestClock.layer()))

        expect(exitTarget).toBeDefined()
        expect(exitTarget!.reason).toBe(JevExitReason.JevExitAdvice)
        const coldTarget = JSON.parse(JSON.stringify(exitTarget!))
        expect(
          Result.isSuccess(Schema.decodeUnknownResult(makeJevExitTargetSchema({ servingPolicy }))(coldTarget)),
        ).toBe(true)
        expect(Result.isSuccess(verifyJevExitTargetOnce(coldTarget, { servingPolicy }))).toBe(true)

        const advice =
          exitTarget!.evidence.trigger.reason === JevExitReason.JevExitAdvice
            ? exitTarget!.evidence.trigger.advice
            : undefined
        expect(advice?.schemaVersion).toBe('bayn.jev-setup-exit-advice.v1')
        if (advice?.schemaVersion !== 'bayn.jev-setup-exit-advice.v1') throw new Error('expected setup advice')

        const [authorized] = yield* sql<{ readonly allowed: boolean }>`
          SELECT ${recordedExitAuthorization(sql, {
            cycleId,
            authorityGenerationHash: generationHash,
            entryDecisionHash: hold.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: checkpoint1EndAt,
            requestId: advice.requestId,
            receiptHash: advice.receiptHash,
            factsHash: advice.factsHash,
            policyHash: advice.policyHash,
            subreason: 'FAILED_THESIS',
          })} AS allowed
        `
        expect(authorized?.allowed).toBe(true)

        // Restart recovery via a brand-new PostgreSQL store instance and NO JevClient service!
        const freshStore = yield* makeJevExitAdviceStore
        const recoveredHistory = yield* freshStore.readPositionHistory({
          cycleId,
          entryDecisionHash: hold.entryDecisionHash,
          symbol,
          checkpointMinuteEndAt: checkpoint1EndAt,
          observedAt: xenonTestSession.at(19, 2_000),
        })
        expect(recoveredHistory.evaluationCount).toBe(1)
        expect(recoveredHistory.pendingExit).toBeDefined()
        expect(recoveredHistory.pendingExit!.actionStatus).toBe('PENDING')
        expect(recoveredHistory.pendingExit!.policyHash).toBe(orbSetup.workflow!.managementPolicyHash)
        expect(recoveredHistory.pendingExit!.factsHash).toBe(advice.factsHash)
        expect(recoveredHistory.pendingExit!.contextSnapshotId).toBe(advice.contextSnapshotId)
        expect(recoveredHistory.pendingExit!.facts).toEqual(advice.facts as never)

        const recoveryOnlyLayer = Layer.mergeAll(Logger.layer([]), Layer.succeed(JevExitAdviceStore, freshStore))
        const recoveredTarget = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(xenonTestSession.at(19, 2_000)))
          const prepared = yield* prepareJevPositionExitConsultation({
            hold: hold as JevPositionHold,
            cycle: activeCycle,
            calendar: xenonTestSession.calendar,
            marketData,
            loadContextSnapshot: makeJevExitContextLoader(marketData),
            beforeMs: Date.parse(xenonTestSession.at(40, 0)),
            servingPolicy,
          })
          expect(prepared?.mode).toBe('RECOVER')
          return yield* executeJevPositionExitConsultation(prepared!)
        }).pipe(Effect.provide(recoveryOnlyLayer), Effect.provide(TestClock.layer()))

        expect(recoveredTarget).toBeDefined()
        expect(recoveredTarget!.reason).toBe(JevExitReason.JevExitAdvice)
        expect(
          Result.isSuccess(verifyJevExitTargetOnce(JSON.parse(JSON.stringify(recoveredTarget!)), { servingPolicy })),
        ).toBe(true)

        // Wrong servingPolicy (ORB omitted) fails closed with zero recovery.
        const omittedResult = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(xenonTestSession.at(19, 2_000)))
          return yield* prepareJevPositionExitConsultation({
            hold: hold as JevPositionHold,
            cycle: activeCycle,
            calendar: xenonTestSession.calendar,
            marketData,
            loadContextSnapshot: makeJevExitContextLoader(marketData),
            beforeMs: Date.parse(xenonTestSession.at(40, 0)),
            servingPolicy: incumbentXenonServingPolicy,
          })
        }).pipe(Effect.provide(recoveryOnlyLayer), Effect.provide(TestClock.layer()))
        expect(omittedResult).toBeUndefined()

        // Negative DB contract checks: missing facts, wrong policyHash with ORB facts, and wrong symbol must fail.
        const pending = recoveredHistory.pendingExit!
        const missingFactsExit = yield* pgStore
          .recordOutcome({
            request: pending.request,
            receipt: pending.receipt,
            resolution: Result.getOrThrow(makeJevExitAdviceResolution(pending.request, pending.receipt)),
            entryDecisionHash: hold.entryDecisionHash,
            checkpointMinuteEndAt: checkpoint1EndAt,
            factsHash: advice.factsHash,
            policyHash: advice.policyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
          })
          .pipe(Effect.result)
        expect(Result.isFailure(missingFactsExit)).toBe(true)

        const wrongPolicyExit = yield* pgStore
          .recordOutcome({
            request: pending.request,
            receipt: pending.receipt,
            resolution: Result.getOrThrow(makeJevExitAdviceResolution(pending.request, pending.receipt)),
            entryDecisionHash: hold.entryDecisionHash,
            checkpointMinuteEndAt: checkpoint1EndAt,
            factsHash: advice.factsHash,
            policyHash: jevExitAdvicePolicyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: advice.contextSnapshotId,
            facts: advice.facts as never,
          })
          .pipe(Effect.result)
        expect(Result.isFailure(wrongPolicyExit)).toBe(true)

        const wrongSymbolFacts = { ...(advice.facts as Record<string, unknown>), symbol: 'MSFT' }
        const wrongSymbolHash = yield* Effect.fromResult(canonicalHashV1Result(wrongSymbolFacts))
        const wrongSymbolExit = yield* pgStore
          .recordOutcome({
            request: pending.request,
            receipt: pending.receipt,
            resolution: Result.getOrThrow(makeJevExitAdviceResolution(pending.request, pending.receipt)),
            entryDecisionHash: hold.entryDecisionHash,
            checkpointMinuteEndAt: checkpoint1EndAt,
            factsHash: wrongSymbolHash,
            policyHash: advice.policyHash,
            action: 'EXIT',
            subreason: 'FAILED_THESIS',
            contextSnapshotId: advice.contextSnapshotId,
            facts: wrongSymbolFacts as never,
          })
          .pipe(Effect.result)
        expect(Result.isFailure(wrongSymbolExit)).toBe(true)

        // Closing LIMIT intent for LONG ORB position (facts use `direction`, not `positionSide`) transitions actionStatus.
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
          quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
          cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection
        ) VALUES (
          ${'e'.repeat(64)}, 'bayn.execution-intent.v5', ${accountId}, ${'orb-close-client-1'}, ${symbol},
          'SELL', 'LIMIT', 'DAY', ${qtyAtomsBig.toString()}, ${'1000000000'}, ${'100000000'},
          'PLANNED', ${xenonTestSession.at(19, 1_500)}::timestamptz, ${xenonTestSession.at(19, 1_500)}::timestamptz,
          ${cycleId}, 'jev', ${'2'.repeat(64)}, ${'3'.repeat(64)}, ${generationHash}, NULL
        )`
        const afterClosingIntent = yield* freshStore.readPositionHistory({
          cycleId,
          entryDecisionHash: hold.entryDecisionHash,
          symbol,
          checkpointMinuteEndAt: checkpoint1EndAt,
          observedAt: xenonTestSession.at(19, 2_000),
        })
        expect(afterClosingIntent.pendingExit?.actionStatus).toBe('CLOSING_INTENT_COMMITTED')
      }),
    )
  })

  test('threads servingPolicy end-to-end through PostgreSQL protection-release latch, proof, close, and submit', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
        const sql = yield* PgClient.PgClient
        const sourceManifestHash = 'c'.repeat(64)
        const accountId = `replay-${sourceManifestHash}`

        const orbSetup = createOpeningRangeBreakoutSetup({
          candidateSymbols: ['AAPL', 'MSFT'],
          protectiveStopBps: 120,
          profitTargetBps: 240,
        })
        const servingPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: orbSetup })
        const policyWithoutOrb = compileServingPolicy([...incumbentXenonServingPolicy.setups], {
          requiredTags: XENON_ORDER_TAGS,
        })
        const symbol = 'AAPL'
        const orbFillAt = xenonTestSession.at(17, 2_000)
        const entryAt = xenonTestSession.at(17, 1_000)
        const checkpoint1At = xenonTestSession.at(19, 1_000)
        const insidePrice = 100.0
        const fillPrice = 100.9

        const rangeMaterial = {
          symbol,
          sessionDate: xenonTestSession.sessionDate,
          windowStartAt: xenonTestSession.at(0, 0),
          windowEndAt: xenonTestSession.at(15, 0),
          open: 100.0,
          high: 100.2,
          low: 99.8,
          close: 100.05,
          barCount: 15,
        }
        const rangeHash = yield* Effect.fromResult(canonicalHashV1Result(rangeMaterial))
        const frozenRange = { ...rangeMaterial, rangeHash }

        const native = nativeJevFixture(JevPurpose.Manage, orbFillAt, accountId, candidateJevProtocolV61Document)
        if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        const cycleId = yield* seedV61CycleAndAuthority(native, accountId, xenonTestSession.at(17, 0))

        const baseSymbol = native.portfolio.entryFills[0]!.symbol
        const basePos = native.portfolio.brokerState.positions.find((p) => p.symbol === baseSymbol)!
        const baseFill = native.portfolio.entryFills[0]!
        const basePlan = native.portfolio.exitPolicy.plans[baseSymbol]!
        const entryMicros = BigInt(Math.round(fillPrice * 1_000_000))
        const stopMicros = BigInt(Math.round(fillPrice * 0.988 * 1_000_000))
        const stopLimitMicros = BigInt(Math.round(fillPrice * 0.986 * 1_000_000))
        const targetMicros = BigInt(Math.round(fillPrice * 1.024 * 1_000_000))
        const qtyAtomsBig = 10n * quantityScale
        const absCostMicros = ((qtyAtomsBig * entryMicros) / quantityScale).toString()

        const entryIntentId = native.portfolio.entryIntentIds[0]!
        const entryClientOrderId = clientOrderIdForIntentId(entryIntentId)
        const parentBrokerOrderId = '11111111-1111-4111-8111-111111111101'
        const profitBrokerOrderId = '11111111-1111-4111-8111-111111111102'
        const stopBrokerOrderId = '11111111-1111-4111-8111-111111111103'

        const exitPlan: FundedEntryExitPlan = {
          schemaVersion: 'bayn.jev-funded-exit-plan.v4',
          levels: {
            ...basePlan.levels,
            schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
            symbol,
            sourceStartAt: xenonTestSession.at(0, 0),
            sourceEndAt: xenonTestSession.at(17, 0),
            maximumHoldingMinutes: 90,
            maximumEntryPriceMicros: entryMicros.toString(),
            stopPriceMicros: stopMicros.toString(),
            stopLimitPriceMicros: stopLimitMicros.toString(),
            profitLimitPriceMicros: targetMicros.toString(),
            source: {
              setup: 'SETUP_POLICY',
              setupId: orbSetup.ref.setupId,
              setupVersionHash: orbSetup.ref.versionHash,
              tag: orbSetup.tags[0],
              targetBasis: 'PROTECTIVE_BRACKET',
              state: { frozenRange },
            },
          },
          maximumQuantityAtoms: qtyAtomsBig.toString(),
          acquisitionCostMicros: absCostMicros,
          estimatedStopNetMicros: ((qtyAtomsBig * stopLimitMicros) / quantityScale).toString(),
          estimatedTargetNetMicros: ((qtyAtomsBig * targetMicros) / quantityScale).toString(),
        } as unknown as FundedEntryExitPlan
        const exitPolicy = { ...native.portfolio.exitPolicy, plans: { [symbol]: exitPlan } }

        const parentOrder = {
          schemaVersion: 'bayn.order.v3' as const,
          brokerOrderId: parentBrokerOrderId,
          clientOrderId: entryClientOrderId,
          intentId: entryIntentId,
          accountId,
          symbol,
          side: OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: qtyAtomsBig.toString(),
          filledQuantityAtoms: qtyAtomsBig.toString(),
          limitPriceMicros: entryMicros.toString(),
          status: OrderStatus.Filled,
          observedAt: checkpoint1At,
        }
        const profitOrder = {
          schemaVersion: 'bayn.order.v3' as const,
          brokerOrderId: profitBrokerOrderId,
          parentBrokerOrderId,
          clientOrderId: 'orb-tp-client',
          intentId: entryIntentId,
          accountId,
          symbol,
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: qtyAtomsBig.toString(),
          filledQuantityAtoms: '0',
          limitPriceMicros: targetMicros.toString(),
          status: OrderStatus.New,
          observedAt: checkpoint1At,
        }
        const stopOrder = {
          schemaVersion: 'bayn.order.v3' as const,
          brokerOrderId: stopBrokerOrderId,
          parentBrokerOrderId,
          clientOrderId: 'orb-stop-client',
          intentId: entryIntentId,
          accountId,
          symbol,
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: qtyAtomsBig.toString(),
          filledQuantityAtoms: '0',
          limitPriceMicros: stopLimitMicros.toString(),
          stopPriceMicros: stopMicros.toString(),
          status: OrderStatus.Pending,
          observedAt: checkpoint1At,
        }
        const orders = [parentOrder, profitOrder, stopOrder].toSorted((a, b) =>
          a.brokerOrderId.localeCompare(b.brokerOrderId),
        )
        const positions = [
          {
            ...basePos,
            symbol,
            quantityAtoms: qtyAtomsBig.toString(),
            averageEntryPriceMicros: entryMicros.toString(),
            costBasisMicros: absCostMicros,
            marketPriceMicros: entryMicros.toString(),
            marketValueMicros: absCostMicros,
            unrealizedPnlMicros: '0',
            observedAt: checkpoint1At,
          },
        ]
        const account = { ...native.portfolio.brokerState.account, observedAt: checkpoint1At }
        const stateHash = yield* Effect.fromResult(
          reconciledStateHash({
            account,
            positions,
            positionsObservedAt: checkpoint1At,
            orders,
            ordersObservedAt: checkpoint1At,
            accountingHash: native.portfolio.brokerState.accountingHash,
          }),
        )
        const reconciliation = {
          ...native.portfolio.brokerState.reconciliation,
          reconciliationId: 'a'.repeat(64),
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: checkpoint1At,
        }
        const entryFill = {
          ...baseFill,
          intentId: entryIntentId,
          brokerOrderId: parentBrokerOrderId,
          clientOrderId: entryClientOrderId,
          symbol,
          side: 'BUY' as const,
          quantityAtoms: qtyAtomsBig.toString(),
          priceAtoms: (entryMicros * 1_000n).toString(),
          feeMicros: '0',
          occurredAt: orbFillAt,
        }
        const portfolio = {
          ...native.portfolio,
          protectionEvidenceVersion: currentProtectionEvidenceVersion,
          protectionIntentIds: [entryIntentId],
          brokerState: {
            ...native.portfolio.brokerState,
            account,
            positions,
            positionsObservedAt: checkpoint1At,
            orders,
            ordersObservedAt: checkpoint1At,
            reconciliation,
          },
          entryFills: [entryFill],
          exitPolicy,
        }

        // Seed shadow decision, cycle activation, EXACT reconciliation, filled bracket entry intent, accounting, and working orders.
        const entryDoc = {
          schemaVersion: 'bayn.paper-cycle-decision.v2',
          mode: 'PAPER',
          dispatchable: true,
          contentHash: portfolio.entryDecisionHash,
          createdAt: entryAt,
          bindings: {
            cycleId,
            accountId,
            strategyDecisionHash: '2'.repeat(64),
            policyHash: '3'.repeat(64),
            authorityGenerationHash: generationHash,
          },
          strategyDecision: {
            schemaVersion: 'bayn.jev-entry-target.v7',
            exitPolicy,
          },
          orderedIntentIds: [entryIntentId],
        }
        yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
          VALUES (${accountId}, ${sourceManifestHash}, ${entryAt}::timestamptz)`
        const cycleStore = yield* makeCycleStore()
        yield* cycleStore.activate(cycleId, entryAt)
        const activeCycle = { ...native.draft, state: 'ACTIVE' as const } as unknown as Parameters<
          typeof prepareJevPositionExitConsultation
        >[0]['cycle']

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
              VALUES (${cycleId}, ${entryDoc.schemaVersion}, ${sql.json(entryDoc)}, ${entryAt})`
            yield* sql`UPDATE autonomous_cycles SET snapshot_id = ${'4'.repeat(64)},
              decision_hash = ${portfolio.entryDecisionHash}, state_version = state_version + 1,
              updated_at = ${xenonTestSession.at(17, 1_001)} WHERE cycle_id = ${cycleId}`
          }),
        )
        yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
          content_hash, status, discrepancies, reconciled_at)
          VALUES (${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${accountId},
            ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash},
            'EXACT', '[]'::jsonb, ${checkpoint1At})`
        const entryNotional = ((qtyAtomsBig * entryMicros) / quantityScale).toString()
        const entryProtection = {
          _tag: 'Bracket',
          stopPriceMicros: stopMicros.toString(),
          stopLimitPriceMicros: stopLimitMicros.toString(),
          profitLimitPriceMicros: targetMicros.toString(),
        }
        const entryRiskPolicy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(accountId, v61.universe))
        yield* sql`INSERT INTO intents (intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
          cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection)
          VALUES (${entryIntentId}, 'bayn.execution-intent.v5', ${accountId}, ${entryClientOrderId}, ${symbol},
            'BUY', 'LIMIT', 'DAY', ${qtyAtomsBig.toString()}, ${entryNotional}, ${entryMicros.toString()},
            'PLANNED', ${entryAt}, ${entryAt}, ${cycleId}, 'jev',
            ${entryDoc.bindings.strategyDecisionHash}, ${entryDoc.bindings.policyHash}, ${generationHash},
            ${sql.json(entryProtection)})`
        const fillEventId = Result.getOrThrow(canonicalHashV1Result({ fillId: entryFill.fillId }))
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
              source_event_id, source_sequence, occurred_at, observed_at)
              VALUES (${fillEventId}, 'bayn.paper-broker-event.v1', ${fillEventId}, 'FILL', 'ALPACA', ${accountId},
                ${entryFill.fillId}, 1, ${orbFillAt}, ${orbFillAt})`
            yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
              intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
              VALUES (${fillEventId}, ${accountId}, ${entryFill.schemaVersion}, ${entryFill.fillId}, ${parentBrokerOrderId},
                ${entryClientOrderId}, ${entryIntentId}, ${symbol}, 'BUY', ${qtyAtomsBig.toString()},
                ${entryFill.priceAtoms}, '0', ${orbFillAt.replace('Z', '000000Z')})`
            yield* sql`INSERT INTO accounting_transactions (transaction_id, schema_version, broker_event_id, intent_id, account_id,
              symbol, side, quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
              quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at)
              VALUES (${fillEventId}, 'bayn.accounting-transaction.v2', ${fillEventId}, ${entryIntentId}, ${accountId},
                ${symbol}, 'BUY', ${qtyAtomsBig.toString()}, ${entryFill.priceAtoms}, ${entryNotional}, '0', ${entryNotional}, '0',
                ${qtyAtomsBig.toString()}, ${entryNotional}, ${'-' + entryNotional}, ${fillEventId}, ${fillEventId}, ${orbFillAt})`
            yield* sql`INSERT INTO accounting_receipts (receipt_id, schema_version, intent_id, broker_event_id,
              tigerbeetle_cluster_id, tigerbeetle_ledger, account_ids, transfer_ids, debit_micros, credit_micros,
              content_hash, recorded_at)
              VALUES (${fillEventId}, 'bayn.paper-accounting-receipt.v1', ${entryIntentId}, ${fillEventId},
                1, 1, ARRAY[1,2]::numeric[], ARRAY[1]::numeric[], ${entryNotional}, ${entryNotional},
                ${fillEventId}, ${orbFillAt})`
          }),
        )
        const insertOrderEv = (
          eventId: string,
          seq: number,
          atIso: string,
          brokerOrderId: string,
          clientOrderId: string,
          side: 'BUY' | 'SELL',
          orderType: 'LIMIT' | 'STOP_LIMIT',
          filledAtoms: string,
          limitMicros: string,
          stopPriceMicrosVal: string | null,
          status: 'FILLED' | 'NEW' | 'PENDING' | 'CANCELED',
          parentId: string | null,
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(atIso))
              yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
                source_event_id, source_sequence, occurred_at, observed_at)
                VALUES (${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'ORDER', 'ALPACA', ${accountId},
                  ${`order:${brokerOrderId}:${providerUpdatedAt}`}, ${seq}, ${atIso}, ${atIso})`
              yield* sql`INSERT INTO orders (event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
                symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros, stop_price_micros,
                status, broker_updated_at, parent_broker_order_id)
                VALUES (${eventId}, ${accountId}, 'bayn.order.v3', ${brokerOrderId}, ${clientOrderId}, ${entryIntentId},
                  ${symbol}, ${side}, ${orderType}, 'DAY', ${qtyAtomsBig.toString()}, ${filledAtoms}, ${limitMicros},
                  ${stopPriceMicrosVal}, ${status}, ${providerUpdatedAt}, ${parentId})`
            }),
          )
        yield* insertOrderEv(
          '5'.repeat(64),
          2,
          orbFillAt,
          parentBrokerOrderId,
          entryClientOrderId,
          'BUY',
          'LIMIT',
          qtyAtomsBig.toString(),
          entryMicros.toString(),
          null,
          'FILLED',
          null,
        )
        yield* insertOrderEv(
          '6'.repeat(64),
          3,
          checkpoint1At,
          profitBrokerOrderId,
          'orb-tp-client',
          'SELL',
          'LIMIT',
          '0',
          targetMicros.toString(),
          null,
          'NEW',
          parentBrokerOrderId,
        )
        yield* insertOrderEv(
          '7'.repeat(64),
          4,
          checkpoint1At,
          stopBrokerOrderId,
          'orb-stop-client',
          'SELL',
          'STOP_LIMIT',
          '0',
          stopLimitMicros.toString(),
          stopMicros.toString(),
          'PENDING',
          parentBrokerOrderId,
        )

        // Generate a real ORB JevExitAdvice exit target via the PostgreSQL advice store.
        const pricingQuery = yield* Effect.fromResult(
          jevPricingQuery(
            { identity: native.draft.identity, window: native.draft.window },
            v61,
            xenonTestSession.calendar,
            checkpoint1At,
            [symbol],
            IntradaySnapshotPurpose.Liquidation,
          ),
        )
        const buildOrbSnapshot = (query: typeof pricingQuery) => {
          const raw = makeIntradayMomentumTestSnapshot(v61, { ...query, archiveWatermarks: [] }, { [symbol]: 0 })
          const bars = raw.bars.map((bar) => {
            const t = Math.round((Date.parse(bar.eventAt) - xenonTestSession.openMs) / 60_000)
            if (t <= 14) {
              const close = t % 2 === 0 ? 100.05 : 99.95
              return { ...bar, open: 100.0, high: 100.2, low: 99.8, close, volume: 10_000 }
            }
            if (t <= 16) {
              const close = 100.8 + (t - 15) * 0.1
              return { ...bar, open: close - 0.15, high: close + 0.05, low: close - 0.2, close, volume: 25_000 }
            }
            return {
              ...bar,
              open: insidePrice,
              high: insidePrice + 0.05,
              low: insidePrice - 0.05,
              close: insidePrice,
              volume: 15_000,
            }
          })
          const quotes = raw.quotes.map((q) => ({
            ...q,
            bidPrice: insidePrice - 0.01,
            askPrice: insidePrice + 0.01,
            bidSize: 500,
            askSize: 500,
            eventAt: utcInstantFromEpochMillis(Date.parse(query.observedAt) - 200),
            ingestedAt: utcInstantFromEpochMillis(Date.parse(query.observedAt) - 100),
          }))
          return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
        }
        const pricingSnapshot = buildOrbSnapshot(pricingQuery)
        const pricingRows = yield* Effect.fromResult(persistIntradayRecordRows(pricingSnapshot))
        const hold = yield* Effect.fromResult(
          decideJevPositionHold({
            cycleId,
            sessionDate: xenonTestSession.sessionDate,
            protocol: v61,
            portfolio: portfolio as never,
            observedAt: checkpoint1At,
            symbol,
            authorityGenerationHash: generationHash,
            source: { manifest: pricingSnapshot.manifest, rows: pricingRows },
          }),
        )
        const marketData = {
          check: Effect.void,
          verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
          loadSnapshot: (query: typeof pricingQuery) => Effect.sync(() => buildOrbSnapshot(query)),
        }
        const pgAdviceStore = yield* makeJevExitAdviceStore
        const mockHttp = HttpClient.make((request) =>
          Effect.sync(() =>
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                model: jevModel,
                answers: {
                  orb_exit_evidence_identifiable: { type: 'noul', noul: 0.92 },
                  orb_reentry_posture: {
                    type: 'choice',
                    choice: 'failed_breakout',
                    confidence: 0.88,
                    probabilities: { failed_breakout: 0.78, shallow_retest: 0.12, stalled_inside_band: 0.1 },
                  },
                  orb_range_failure_confirmed: { type: 'noul', noul: 0.86 },
                },
                usage: { input_tokens: 240, output_tokens: 18 },
              }),
            ),
          ),
        )
        const adviceLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, mockHttp)),
          ),
          Layer.succeed(JevExitAdviceStore, pgAdviceStore),
        )
        const exitTarget = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkpoint1At))
          const prepared = yield* prepareJevPositionExitConsultation({
            hold: hold as JevPositionHold,
            cycle: activeCycle,
            calendar: xenonTestSession.calendar,
            marketData,
            loadContextSnapshot: makeJevExitContextLoader(marketData),
            beforeMs: Date.parse(xenonTestSession.at(40, 0)),
            servingPolicy,
          })
          expect(prepared?.mode).toBe('CONSULT')
          return yield* executeJevPositionExitConsultation(prepared!)
        }).pipe(Effect.provide(adviceLayer), Effect.provide(TestClock.layer()))
        expect(exitTarget?.reason).toBe(JevExitReason.JevExitAdvice)
        const orbExitTarget = exitTarget!

        // Latch cancel command and acceptance receipt through the real IntentStore.
        const cancelMs = Date.parse(checkpoint1At) + 123
        const cancelRequestedAt = utcInstantFromEpochMillis(cancelMs)
        const acceptMs = cancelMs + 50
        const acceptAt = utcInstantFromEpochMillis(acceptMs)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${cancelRequestedAt}::timestamptz WHERE account_id = ${accountId}`
        const intentLayer = IntentStoreLive.pipe(Layer.provideMerge(WriterFenceLive))
        const testEnv = yield* Effect.gen(function* () {
          const intents = yield* IntentStore
          const fence = yield* WriterFence
          return { intents, fence }
        }).pipe(Effect.provide(intentLayer))
        const { intents, fence } = testEnv

        const started = yield* intents.beginProtectionCancel(
          entryIntentId,
          profitBrokerOrderId,
          cancelRequestedAt,
          orbExitTarget,
        )
        expect(started._tag).toBe('New')
        if (started._tag !== 'New') throw new Error(`Expected New cancel admission, got ${started._tag}`)
        const accepted = yield* intents.recordProtectionCancelAccepted(started.command, {
          brokerOrderId: profitBrokerOrderId,
          requestHash: Result.getOrThrow(
            canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: profitBrokerOrderId }),
          ),
          evidence: {
            requestId: 'orb-cancel-receipt-1',
            status: 204,
            contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
            observedAt: acceptAt,
          },
        })
        expect(accepted._tag).toBe('Accepted')

        const obsStore = makeBrokerObservationStore(sql, accountId, 'a'.repeat(40), 60_000, valkeyFixture().cache)
        yield* obsStore.activate(0)
        yield* sql`UPDATE broker_observations SET protection_read_expires_at = clock_timestamp() + interval '60 seconds',
          protection_read_cost_ms = 600 WHERE account_id = ${accountId}`
        yield* obsStore.invalidate

        // Pending protection release discovery returns the ORB cycle.
        expect(yield* readPendingProtectionReleaseCycleId(accountId)).toBe(cycleId)

        // Emit terminal CANCELED broker order events for both working bracket legs.
        const cancelEventAt = utcInstantFromEpochMillis(acceptMs + 50)
        yield* insertOrderEv(
          'a'.repeat(64),
          5,
          cancelEventAt,
          profitBrokerOrderId,
          'orb-tp-client',
          'SELL',
          'LIMIT',
          '0',
          targetMicros.toString(),
          null,
          'CANCELED',
          parentBrokerOrderId,
        )
        yield* insertOrderEv(
          'b'.repeat(64),
          6,
          cancelEventAt,
          stopBrokerOrderId,
          'orb-stop-client',
          'SELL',
          'STOP_LIMIT',
          '0',
          stopLimitMicros.toString(),
          stopMicros.toString(),
          'CANCELED',
          parentBrokerOrderId,
        )

        // Readback succeeds ONLY under the authorized servingPolicy; omitted/default/wrong policies fail closed.
        const readMs = acceptMs + 200
        const readAt = utcInstantFromEpochMillis(readMs)
        const basis = yield* Effect.gen(function* () {
          yield* TestClock.setTime(readMs)
          return yield* readProtectionReleaseBasis(accountId, cycleId, undefined, { servingPolicy })
        }).pipe(Effect.provideService(IntentStore, intents), Effect.provide(TestClock.layer()))
        expect(basis).toBeDefined()
        expect(basis!.trigger).toEqual(orbExitTarget)
        for (const wrongOpts of [
          undefined,
          { servingPolicy: incumbentXenonServingPolicy },
          { servingPolicy: policyWithoutOrb },
        ]) {
          const denied = yield* Effect.gen(function* () {
            yield* TestClock.setTime(readMs)
            return yield* readProtectionReleaseBasis(accountId, cycleId, undefined, wrongOpts)
          }).pipe(Effect.provideService(IntentStore, intents), Effect.provide(TestClock.layer()), Effect.result)
          expect(Result.isFailure(denied)).toBe(true)
        }

        // Readback proof & recording.
        const claimId = 'orb-release-claim-1'
        const paidAt = yield* obsStore.reserveProtectionRead(basis!.command, claimId, 1_800, 0)
        expect(paidAt).toBeDefined()
        const readEvidence = {
          requestId: 'orb-readback-1',
          status: 200,
          contentHash: '8'.repeat(64),
          observedAt: readAt,
        }
        const orderBase = {
          accountId,
          assetId: 'asset-aapl',
          assetClass: AssetClass.UsEquity as const,
          symbol,
          orderClass: OrderClass.Bracket,
          timeInForce: BrokerTimeInForce.Day,
          extendedHours: false,
          createdAt: entryAt,
          updatedAt: readAt,
          observedAt: readAt,
        }
        const readMock: Pick<BrokerReadShape, 'orderByClientId' | 'orderById' | 'orders' | 'positions' | 'account'> = {
          orderById: () => Effect.die(new Error('unexpected orderById')),
          account: shortEntryBrokerReads(account, readAt).account,
          orders: () => Effect.succeed({ evidence: readEvidence, value: [] }),
          positions: Effect.succeed({
            evidence: readEvidence,
            value: [
              {
                accountId,
                assetId: 'asset-aapl',
                symbol,
                exchange: AssetExchange.Nasdaq,
                assetClass: AssetClass.UsEquity,
                side: PositionSide.Long,
                quantityAtoms: qtyAtomsBig.toString(),
                averageEntryPriceMicros: entryMicros.toString(),
                costBasisMicros: absCostMicros,
                marketPriceMicros: entryMicros.toString(),
                marketValueMicros: absCostMicros,
                unrealizedPnlMicros: '0',
                observedAt: readAt,
              },
            ],
          }),
          orderByClientId: () =>
            Effect.succeed({
              evidence: readEvidence,
              value: {
                ...orderBase,
                brokerOrderId: parentBrokerOrderId,
                clientOrderId: entryClientOrderId,
                quantityAtoms: qtyAtomsBig.toString(),
                filledQuantityAtoms: qtyAtomsBig.toString(),
                orderType: BrokerOrderType.Limit,
                side: BrokerOrderSide.Buy,
                limitPriceMicros: entryMicros.toString(),
                status: BrokerOrderStatus.Filled,
                filledAt: orbFillAt,
                legs: [
                  {
                    ...orderBase,
                    brokerOrderId: profitBrokerOrderId,
                    parentBrokerOrderId,
                    clientOrderId: 'orb-tp-client',
                    quantityAtoms: qtyAtomsBig.toString(),
                    filledQuantityAtoms: '0',
                    orderType: BrokerOrderType.Limit,
                    side: BrokerOrderSide.Sell,
                    limitPriceMicros: targetMicros.toString(),
                    status: BrokerOrderStatus.Canceled,
                    canceledAt: readAt,
                  },
                  {
                    ...orderBase,
                    brokerOrderId: stopBrokerOrderId,
                    parentBrokerOrderId,
                    clientOrderId: 'orb-stop-client',
                    quantityAtoms: qtyAtomsBig.toString(),
                    filledQuantityAtoms: '0',
                    orderType: BrokerOrderType.StopLimit,
                    side: BrokerOrderSide.Sell,
                    limitPriceMicros: stopLimitMicros.toString(),
                    stopPriceMicros: stopMicros.toString(),
                    status: BrokerOrderStatus.Canceled,
                    canceledAt: readAt,
                  },
                ],
              },
            }),
        }
        const releaseOutcome = yield* Effect.gen(function* () {
          yield* TestClock.setTime(readMs)
          return yield* readProtectionRelease(readMock, basis!, 60_000)
        }).pipe(Effect.provide(TestClock.layer()))
        expect(releaseOutcome._tag).toBe('VerifiedProtectionRelease')
        if (releaseOutcome._tag !== 'VerifiedProtectionRelease') throw new Error('expected verified protection release')

        const proofId = yield* Effect.gen(function* () {
          yield* TestClock.setTime(readMs)
          return yield* recordProtectionReleaseProof(basis!, releaseOutcome, 60_000, claimId)
        }).pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()))
        expect(proofId).toBeDefined()

        // withCurrentProtectionReleaseProof: cold read + warm cache hit succeed under servingPolicy;
        // omitted/default policy STILL fail closed even after the cache is warm.
        const scope = { proofId: proofId!, cycleId, accountId }
        for (const attempt of ['cold', 'warm'] as const) {
          const reopened = yield* Effect.gen(function* () {
            yield* TestClock.setTime(readMs)
            return yield* withCurrentProtectionReleaseProof(scope, 60_000, (_ev, trig) => Effect.succeed(trig), {
              servingPolicy,
            })
          }).pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()))
          expect(reopened, attempt).toEqual(orbExitTarget)
        }
        for (const wrongOpts of [
          undefined,
          { servingPolicy: incumbentXenonServingPolicy },
          { servingPolicy: policyWithoutOrb },
        ]) {
          const deniedProof = yield* Effect.gen(function* () {
            yield* TestClock.setTime(readMs)
            return yield* withCurrentProtectionReleaseProof(
              scope,
              60_000,
              (_ev, trig) => Effect.succeed(trig),
              wrongOpts,
            )
          }).pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()), Effect.result)
          expect(Result.isFailure(deniedProof)).toBe(true)
        }

        // readCurrentProtectionClose succeeds under servingPolicy and fails closed without it.
        const longMarketValueMicros = (BigInt(account.equityMicros) - BigInt(account.cashMicros)).toString()
        yield* sql`INSERT INTO valuations (valuation_id, schema_version, account_id, source_hash, cash_micros,
          long_market_value_micros, short_market_value_micros, equity_micros, as_of)
          VALUES (${'f'.repeat(64)}, 'bayn.paper-valuation.v1', ${accountId}, ${'e'.repeat(64)},
            ${account.cashMicros}, ${longMarketValueMicros}, 0, ${account.equityMicros}, ${checkpoint1At}::timestamptz)
          ON CONFLICT DO NOTHING`
        const ref = { proofId: proofId!, cycleId, checkedAt: releaseOutcome.checkedAt }
        const closeEvidence = yield* Effect.gen(function* () {
          yield* TestClock.setTime(readMs)
          return yield* readCurrentProtectionClose(ref, accountId, 60_000, undefined, { servingPolicy })
        }).pipe(Effect.provide(TestClock.layer()))
        expect(closeEvidence?._tag).toBe('ProtectionRelease')
        if (closeEvidence === undefined) throw new Error('expected ProtectionRelease close evidence')
        expect(closeEvidence.trigger).toEqual(orbExitTarget)
        const deniedClose = yield* Effect.gen(function* () {
          yield* TestClock.setTime(readMs)
          return yield* readCurrentProtectionClose(ref, accountId, 60_000)
        }).pipe(Effect.provide(TestClock.layer()), Effect.result)
        expect(Result.isFailure(deniedClose)).toBe(true)

        // Build a real closing ExecutionDecisionDocument + ExecutionCycleClosure under servingPolicy.
        const closeAtMs = readMs + 10
        const closeAt = utcInstantFromEpochMillis(closeAtMs)
        const closePricingQuery = yield* Effect.fromResult(
          jevPricingQuery(
            { identity: native.draft.identity, window: native.draft.window },
            v61,
            xenonTestSession.calendar,
            closeAt,
            [symbol],
            IntradaySnapshotPurpose.Liquidation,
          ),
        )
        const closeSnapshot = buildOrbSnapshot(closePricingQuery)
        const closeRows = yield* Effect.fromResult(persistIntradayRecordRows(closeSnapshot))
        const closeBinding = yield* Effect.fromResult(executionMarketDataBinding(closeSnapshot))
        const closeQuotePrices = yield* Effect.fromResult(
          adverseClosingQuotePrices(closeSnapshot, [symbol], { positionSides: { [symbol]: 'LONG' } }),
        )
        const closePrices = yield* Effect.fromResult(
          intradayReferencePrices(xenonTestSession.sessionDate, closeBinding, {
            priceMicros: closeQuotePrices.askPriceMicros,
            bidPriceMicros: closeQuotePrices.bidPriceMicros,
            askPriceMicros: closeQuotePrices.askPriceMicros,
          }),
        )
        const closeDecisionHash = yield* Effect.fromResult(canonicalHashV1Result(orbExitTarget))
        const closeRiskPolicyHash = yield* Effect.fromResult(canonicalHashV1Result(entryRiskPolicy))
        const persistedCycle = Option.getOrThrow(yield* cycleStore.read(cycleId))
        const closeExecutionSession = yield* Effect.fromResult(
          bindCycleExecutionSession({
            cycle: persistedCycle,
            executionSessionDate: persistedCycle.identity.executionSessionDate,
            planningBrokerState: {
              observedAt: closeEvidence.reconciliation.brokerState.account.observedAt,
              contentHash: closeEvidence.reconciliation.brokerState.reconciliation.contentHash,
            },
            calendar: xenonTestSession.calendar,
            executionModel: v61.executionModel,
          }),
        )
        const closePlannerInput = {
          schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
          protectionClose: closeEvidence.protectionClose,
          strategyName: 'jev' as const,
          cycleId,
          decisionHash: closeDecisionHash,
          policyHash: closeRiskPolicyHash,
          accountId,
          signalDate: xenonTestSession.sessionDate,
          targetWeights: { [symbol]: 0 as const },
          brokerState: closeEvidence.reconciliation.brokerState,
          referencePrices: closePrices,
          precision: {
            quantityIncrementAtoms: '1',
            priceIncrementMicros: v61.executionModel.precision.priceIncrementMicros,
            minimumBuyNotionalMicros: v61.executionModel.precision.minimumBuyNotionalMicros,
          },
          allocationCapitalMicros: '0',
          executionTerms: {
            executionPurpose: 'forced-close' as const,
            orderType: OrderType.Limit as const,
            timeInForce: TimeInForce.Day as const,
            priceReference: 'verified-adverse-quote-boundary' as const,
            snapshotId: closeBinding.snapshotId,
            snapshotContentHash: closeBinding.contentHash,
            maximumBuyQuantityAtoms: { [symbol]: '0' },
            maximumSellQuantityAtoms: { [symbol]: qtyAtomsBig.toString() },
          },
          maximumInputAgeMs: Math.min(entryRiskPolicy.maxBrokerStateAgeMs, entryRiskPolicy.maxMarketDataAgeMs),
          submissionCutoffAt: native.draft.window.executionCloseAt,
          observedAt: closeAt,
        }
        const closeTargetPlan = yield* Effect.fromResult(planTargets(closePlannerInput))
        const closeAuthorityObservation = {
          authority: {
            schemaVersion: legacyAuthorityStateSchemaVersion,
            generationHash,
            effective: Authority.Execution,
            maximum: Authority.Execution,
            kill: KillState.Clear,
            version: 2,
            updatedAt: closeAt,
          },
          observedAt: closeAt,
        }
        const closeRiskInputs = yield* Effect.fromResult(
          reduceRiskInputs({
            limitSlippageBps: entryRiskPolicy.maxAdverseSlippageBps,
            minimumSellPriceMicros: {},
            maximumBuyPriceMicros: {},
            executionModel: v61.executionModel,
            reconciliation: closeEvidence.reconciliation,
            authorityObservation: closeAuthorityObservation,
            executionSession: closeExecutionSession,
            targetPlan: closeTargetPlan,
            snapshotContentHash: closeBinding.contentHash,
            executionMarketData: closeBinding,
            evaluatedAt: closeAt,
            closeOnlyExpiresAt: native.draft.window.executionCloseAt,
            protectionClose: closeEvidence.protectionClose,
          }),
        )
        const closeDoc = yield* Effect.gen(function* () {
          yield* TestClock.setTime(closeAtMs)
          return yield* constructExecutionDecision(
            {
              cycle: persistedCycle,
              snapshot: {
                snapshotId: '4'.repeat(64),
                contentHash: '9'.repeat(64),
                finalizedAt: entryAt,
              },
              compiledDecision: orbExitTarget,
              decisionMarketDataRows: closeRows,
              executionMarketDataRows: closeRows,
              executionMarketData: closeBinding,
              plannerInput: closePlannerInput,
              targetPlan: closeTargetPlan,
              policy: entryRiskPolicy,
              closeLimitSlippageBps: entryRiskPolicy.maxAdverseSlippageBps,
              riskInputs: closeRiskInputs,
              authorityGenerationHash: generationHash,
              riskContext: executionRiskContext(closeEvidence.reconciliation, closeAuthorityObservation),
              executionSession: closeExecutionSession,
              submissionCutoffAt: native.draft.window.executionCloseAt,
            },
            { servingPolicy },
          )
        }).pipe(Effect.provide(TestClock.layer()))
        const closure = yield* Effect.fromResult(
          makeExecutionCycleClosure({
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId,
            entryDecisionHash: portfolio.entryDecisionHash,
            document: closeDoc,
            createdAt: closeDoc.createdAt,
            expiresAt: closeDoc.expiresAt,
          }),
        )

        // Stage, read staged, bind, and read committed closure via policy-aware closure store.
        const closureStore = yield* makeExecutionCycleClosureStoreWithOptions({ servingPolicy }).pipe(
          Effect.provideService(WriterFence, fence),
        )
        const defaultClosureStore = yield* makeExecutionCycleClosureStoreWithOptions().pipe(
          Effect.provideService(WriterFence, fence),
        )
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${closeAt}::timestamptz WHERE account_id = ${accountId}`
        const staged = yield* Effect.gen(function* () {
          yield* TestClock.setTime(closeAtMs)
          return yield* closureStore.stageProtectionClose!(closure)
        }).pipe(Effect.provide(TestClock.layer()))
        expect(staged).toBe(true)
        const readStaged = yield* closureStore.readStagedProtectionClose!(proofId!, cycleId)
        expect(readStaged._tag).toBe('Some')
        expect(
          Result.isFailure(yield* Effect.result(defaultClosureStore.readStagedProtectionClose!(proofId!, cycleId))),
        ).toBe(true)

        const bound = yield* Effect.gen(function* () {
          yield* TestClock.setTime(closeAtMs)
          return yield* closureStore.bind(closure)
        }).pipe(Effect.provide(TestClock.layer()))
        expect(bound.contentHash).toBe(closure.contentHash)
        const readCommitted = yield* closureStore.read(cycleId)
        expect(readCommitted._tag).toBe('Some')
        expect(Result.isFailure(yield* Effect.result(defaultClosureStore.read(cycleId)))).toBe(true)

        // Commit approved close intent and verify readProtectionSubmit at admission (deferred policy check) and transmission.
        const closeIntentId = closeDoc.orderedIntentIds[0]!
        const closeTarget = closeDoc.targetPlan.intentTargets[0]!
        const closeRisk = closeDoc.deltaRisk[0]!.evaluation.decision
        const approvedAt = utcInstantFromEpochMillis(closeAtMs + 1)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${approvedAt}::timestamptz WHERE account_id = ${accountId}`
        yield* sql`INSERT INTO intents (intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
          created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection)
          VALUES (${closeIntentId}, 'bayn.execution-intent.v5', ${accountId}, ${clientOrderIdForIntentId(closeIntentId)},
            ${symbol}, ${closeTarget.side}, 'LIMIT', 'DAY', ${closeTarget.quantityAtoms},
            ${closeDoc.deltaRisk[0]!.notionalLimitMicros}, ${closeDoc.deltaRisk[0]!.limitPriceMicros},
            'PLANNED', ${closeAt}, ${closeAt}, ${cycleId}, 'jev',
            ${closeDoc.bindings.strategyDecisionHash}, ${closeDoc.bindings.policyHash}, ${generationHash}, NULL)`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO risk_decisions (decision_id, schema_version, input_hash, intent_id, policy_hash,
              outcome, reason_codes, decided_at, expires_at)
              VALUES (${closeRisk.decisionId}, ${closeRisk.schemaVersion}, ${closeRisk.inputHash},
                ${closeIntentId}, ${closeRisk.policyHash}, ${closeRisk.outcome},
                ARRAY(SELECT jsonb_array_elements_text(${sql.json(closeRisk.reasonCodes)})),
                ${closeRisk.decidedAt}, ${closeRisk.expiresAt})`
            yield* sql`UPDATE intents SET state = 'APPROVED', risk_decision_id = ${closeRisk.decisionId},
              state_version = state_version + 1, updated_at = ${approvedAt}::timestamptz
              WHERE intent_id = ${closeIntentId}`
          }),
        )

        const submitExpiresAt = utcInstantFromEpochMillis(closeAtMs + 5_000)
        // Mismatched deferred policyVersionHash returns undefined (fails closed) at admission.
        const mismatchedAdmission = yield* fence
          .transaction(
            withDeferredProtectionReleaseProofAdmission(
              proofId!,
              Effect.gen(function* () {
                yield* TestClock.setTime(closeAtMs + 1)
                const deferredOk = yield* deferProtectionReleaseProofToAdmission({
                  proofId: proofId!,
                  cycleId,
                  accountId,
                  entryDecisionHash: portfolio.entryDecisionHash,
                  maximumInputAgeMs: closePlannerInput.maximumInputAgeMs,
                  policyVersionHash: incumbentXenonServingPolicy.policyVersionHash,
                })
                expect(deferredOk).toBe(true)
                const proof = yield* readProtectionSubmit(closeIntentId, proofId!, 'admission', submitExpiresAt, {
                  servingPolicy,
                })
                if (proof === undefined)
                  return yield* Effect.fail(new Error('deferred policyVersionHash mismatch rejected'))
                return proof
              }),
            ),
          )
          .pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()), Effect.result)
        expect(Result.isFailure(mismatchedAdmission)).toBe(true)
        if (Result.isFailure(mismatchedAdmission)) {
          expect(mismatchedAdmission.failure).toBeInstanceOf(Error)
          expect((mismatchedAdmission.failure as Error).message).toBe('deferred policyVersionHash mismatch rejected')
        }

        // Matching deferred policyVersionHash succeeds at admission; omitted policy fails closed.
        const okAdmission = yield* fence
          .transaction(
            withDeferredProtectionReleaseProofAdmission(
              proofId!,
              Effect.gen(function* () {
                yield* TestClock.setTime(closeAtMs + 1)
                const deferredOk = yield* deferProtectionReleaseProofToAdmission({
                  proofId: proofId!,
                  cycleId,
                  accountId,
                  entryDecisionHash: portfolio.entryDecisionHash,
                  maximumInputAgeMs: closePlannerInput.maximumInputAgeMs,
                  policyVersionHash: servingPolicy.policyVersionHash,
                })
                expect(deferredOk).toBe(true)
                return yield* readProtectionSubmit(closeIntentId, proofId!, 'admission', submitExpiresAt, {
                  servingPolicy,
                })
              }),
            ),
          )
          .pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()))
        expect(okAdmission?._tag).toBe('VerifiedProtectionRelease')
        const deniedAdmission = yield* Effect.gen(function* () {
          yield* TestClock.setTime(closeAtMs + 1)
          return yield* readProtectionSubmit(closeIntentId, proofId!, 'admission', submitExpiresAt)
        }).pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()), Effect.result)
        expect(Result.isFailure(deniedAdmission)).toBe(true)

        // Transition closing intent to IO_STARTED with SUBMIT_STARTED admission and verify transmission phase.
        const submitStartedAt = utcInstantFromEpochMillis(closeAtMs + 2)
        const submitEventId = 'c'.repeat(64)
        const submitMutationId = 'd'.repeat(64)
        const submitRequestHash = 'e'.repeat(64)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${submitStartedAt}::timestamptz WHERE account_id = ${accountId}`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, operation, sequence,
              event_type, request_hash, consistency_delay_ms, occurred_at
            ) VALUES (
              ${submitEventId}, 'bayn.paper-mutation-event.v1', ${submitMutationId},
              ${closeIntentId}, 'SUBMIT', 1, 'SUBMIT_STARTED', ${submitRequestHash}, 1000, ${submitStartedAt}::timestamptz
            )`
            yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = state_version + 1,
              updated_at = ${submitStartedAt}::timestamptz WHERE intent_id = ${closeIntentId}`
          }),
        )
        const okTransmission = yield* Effect.gen(function* () {
          yield* TestClock.setTime(closeAtMs + 2)
          return yield* readProtectionSubmit(closeIntentId, proofId!, 'transmission', submitExpiresAt, {
            servingPolicy,
          })
        }).pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()))
        expect(okTransmission?._tag).toBe('VerifiedProtectionRelease')
        const deniedTransmission = yield* Effect.gen(function* () {
          yield* TestClock.setTime(closeAtMs + 2)
          return yield* readProtectionSubmit(closeIntentId, proofId!, 'transmission', submitExpiresAt)
        }).pipe(Effect.provideService(WriterFence, fence), Effect.provide(TestClock.layer()), Effect.result)
        expect(Result.isFailure(deniedTransmission)).toBe(true)

        // readProtectionEvidence fallback (metadata bypassed via pg_temp.native_protection_cancel_commands) honors servingPolicy.
        const fallbackRes = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE native_protection_cancel_commands ON COMMIT DROP AS
                SELECT * FROM public.native_protection_cancel_commands WHERE intent_id = ${entryIntentId}`
            const ok = yield* readProtectionEvidence(
              sql,
              cycleId,
              portfolio.entryDecisionHash,
              currentProtectionEvidenceVersion,
              readAt,
              symbol,
              { servingPolicy },
            )
            const denied = yield* readProtectionEvidence(
              sql,
              cycleId,
              portfolio.entryDecisionHash,
              currentProtectionEvidenceVersion,
              readAt,
              symbol,
            ).pipe(Effect.result)
            return { ok, denied }
          }),
        )
        expect(fallbackRes.ok.exitRequestedAt).toBe(cancelRequestedAt)
        expect(Result.isFailure(fallbackRes.denied)).toBe(true)
      }),
    )
  })

  test('claimExecution enforces atomic one-spend ownership across retries, concurrent workers, ambiguous commits, and fences on real PostgreSQL', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV61Document)
        const cycleId = yield* seedV61CycleAndAuthority(native)
        const controllerKey = '1'.repeat(64)
        const planHash = '2'.repeat(64)
        const authorityGen = generationHash
        yield* sql`INSERT INTO execution_controller_status (
          controller_key, plan_hash, active, epoch, next_sequence, updated_at
        ) VALUES (
          ${controllerKey}, ${planHash}, true, 4, 10, '2026-09-04T14:47:10.000Z'::timestamptz
        ) ON CONFLICT (controller_key) DO UPDATE SET
          plan_hash = EXCLUDED.plan_hash, active = EXCLUDED.active, epoch = EXCLUDED.epoch`

        const makeDispatch = (
          slotMinute: string,
          observedAt: string,
        ): {
          readonly slot: ReturnType<typeof buildRequestForSlot>
          readonly dispatch: ExitAdviceStepDispatch
        } => {
          const slot = buildRequestForSlot(native, cycleId, slotMinute, observedAt, 0.0003, v61)
          const obsMs = Date.parse(observedAt)
          return {
            slot,
            dispatch: {
              schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
              cycleId,
              entryDecisionHash: slot.entryDecisionHash,
              authorityGenerationHash: authorityGen,
              symbol: slot.symbol,
              checkpointMinuteEndAt: slotMinute,
              observedAt,
              requestId: slot.evalRequest.requestId,
              requestHash: slot.evalRequest.requestHash,
              expiresAt: slot.evalRequest.expiresAt,
              optionalCutoffAt: slot.evalRequest.expiresAt,
              safetyDeadlineAt: utcInstantFromEpochMillis(obsMs + 300_000),
              holdValidUntil: utcInstantFromEpochMillis(obsMs + 120_000),
              contextSnapshotId: slot.contextSnapshotId,
              factsHash: slot.factsHash,
              policyHash: jevExitAdvicePolicyHash,
              facts: slot.facts,
            },
          }
        }

        const makeInference = (slot: ReturnType<typeof buildRequestForSlot>, at: string) => {
          const decoded = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash: slot.evalRequest.requestHash,
            responseHash,
            startedAt: at,
            completedAt: at,
            response: authenticateJevResponse(slot.evalRequest.requestHash, responseHash, decoded),
          }
        }

        // 1. Standalone verifyExitAdviceExecutionFence checks remain intact.
        expect(
          yield* verifyExitAdviceExecutionFence(sql, {
            controllerKey,
            planHash,
            epoch: 4,
            authorityGenerationHash: authorityGen,
          }),
        ).toBe('ACTIVE')
        expect(
          yield* verifyExitAdviceExecutionFence(sql, {
            controllerKey,
            planHash,
            epoch: 3,
            authorityGenerationHash: authorityGen,
          }),
        ).toBe('STALE_EPOCH')
        expect(
          yield* verifyExitAdviceExecutionFence(sql, {
            controllerKey,
            planHash,
            epoch: 4,
            authorityGenerationHash: 'f'.repeat(64),
          }),
        ).toBe('STALE_AUTHORITY')

        // 2. Atomic fence enforcement + pre-claim expiry: zero claims inserted, zero Jev calls.
        const freshStore = yield* makeJevExitAdviceStore
        let jevCalls = 0
        const zeroSpendClient: JevClient['Service'] = {
          evaluate: () =>
            Effect.sync(() => {
              jevCalls += 1
              throw new Error('must not spend')
            }),
        }
        const fenced = makeDispatch('2026-09-04T14:47:00.000Z', '2026-09-04T14:47:10.000Z')
        expect(
          yield* Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
            return yield* executeJevExitAdviceInference(fenced.dispatch, {
              fence: { controllerKey, planHash, epoch: 3 },
            })
          }).pipe(
            Effect.provideService(JevExitAdviceStore, freshStore),
            Effect.provideService(JevClient, zeroSpendClient),
            Effect.provide(TestClock.layer()),
          ),
        ).toMatchObject({ status: 'Fenced', reason: 'stale-epoch' })

        expect(
          yield* Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(fenced.dispatch.expiresAt))
            return yield* executeJevExitAdviceInference(fenced.dispatch, {
              fence: { controllerKey, planHash, epoch: 4 },
            })
          }).pipe(
            Effect.provideService(JevExitAdviceStore, freshStore),
            Effect.provideService(JevClient, zeroSpendClient),
            Effect.provide(TestClock.layer()),
          ),
        ).toMatchObject({ status: 'Expired' })
        expect(jevCalls).toBe(0)
        const [{ preClaims }] = yield* sql<{ preClaims: number }>`
          SELECT count(*)::integer AS "preClaims" FROM jev_exit_advice_claims
        `
        expect(preClaims).toBe(0)

        // 3. Retry / interruption AFTER calling Jev, BEFORE receipt commits:
        //    strictly 1 Jev call, retry returns Ambiguous, zero fabricated HOLD rows,
        //    reporting shows PENDING before expiry and EXPIRED/UNKNOWN_USAGE after expiry,
        //    and mandatory MaxHold exit still fires unaffected.
        const slot1 = makeDispatch('2026-09-04T14:47:00.000Z', '2026-09-04T14:47:10.000Z')
        let crashRecordCalls = 0
        const crashingStore: JevExitAdviceStore['Service'] = {
          ...freshStore,
          recordOutcome: () =>
            Effect.suspend(() => {
              crashRecordCalls += 1
              return Effect.fail(new Error('worker crashed after Jev response before receipt commit') as never)
            }),
        }
        jevCalls = 0
        const slot1Client: JevClient['Service'] = {
          evaluate: () =>
            Effect.sync(() => {
              jevCalls += 1
              return makeInference(slot1.slot, '2026-09-04T14:47:11.000Z')
            }),
        }
        const firstCrash = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
          return yield* executeJevExitAdviceInference(slot1.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, crashingStore),
          Effect.provideService(JevClient, slot1Client),
          Effect.provide(TestClock.layer()),
          Effect.exit,
        )
        expect(firstCrash._tag).toBe('Failure')
        expect(jevCalls).toBe(1)
        expect(crashRecordCalls).toBe(1)

        const retryStore = yield* makeJevExitAdviceStore
        const retryResult = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:47:12.000Z'))
          return yield* executeJevExitAdviceInference(slot1.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, retryStore),
          Effect.provideService(JevClient, slot1Client),
          Effect.provide(TestClock.layer()),
        )
        expect(retryResult).toMatchObject({ status: 'Ambiguous', reason: 'claim-unrecorded' })
        expect(jevCalls).toBe(1)

        const [slot1Counts] = yield* sql<{ claims: number; receipts: number; evals: number }>`
          SELECT
            (SELECT count(*)::integer FROM jev_exit_advice_claims WHERE request_id = ${slot1.dispatch.requestId}) AS claims,
            (SELECT count(*)::integer FROM jev_evaluation_receipts WHERE request_id = ${slot1.dispatch.requestId}) AS receipts,
            (SELECT count(*)::integer FROM jev_exit_advice_evaluations WHERE request_id = ${slot1.dispatch.requestId}) AS evals
        `
        expect(slot1Counts).toEqual({ claims: 1, receipts: 0, evals: 0 })

        const pendingReport = Result.getOrThrow(
          deriveJevExitConsultationOutcome({
            request: slot1.slot.evalRequest,
            checkpointMinuteEndAt: slot1.dispatch.checkpointMinuteEndAt,
            receipt: null,
            evaluation: null,
            asOf: '2026-09-04T14:47:15.000Z',
          }),
        )
        expect(pendingReport.outcome).toBe('PENDING')
        expect(pendingReport.usageStatus).toBe('UNKNOWN_USAGE')
        const expiredReport = Result.getOrThrow(
          deriveJevExitConsultationOutcome({
            request: slot1.slot.evalRequest,
            checkpointMinuteEndAt: slot1.dispatch.checkpointMinuteEndAt,
            receipt: null,
            evaluation: null,
            asOf: '2026-09-04T14:47:25.000Z',
          }),
        )
        expect(expiredReport.outcome).toBe('EXPIRED')
        expect(expiredReport.usageStatus).toBe('UNKNOWN_USAGE')

        // Mandatory close remains completely independent of the unrecorded claim.
        if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
        const firstFill = native.portfolio.entryFills.find((fill) => fill.symbol === slot1.dispatch.symbol)!
        const exitPlan = native.portfolio.exitPolicy.plans[slot1.dispatch.symbol]!
        const closeAt = jevPlanMaximumHoldDueAt(firstFill.occurredAt, exitPlan)
        const closeAccount = { ...native.portfolio.brokerState.account, observedAt: closeAt }
        const closePositions = native.portfolio.brokerState.positions.map((p) => ({ ...p, observedAt: closeAt }))
        const closeOrders = native.portfolio.brokerState.orders.map((o) => ({ ...o, observedAt: closeAt }))
        const closeStateHash = yield* Effect.fromResult(
          reconciledStateHash({
            account: closeAccount,
            positions: closePositions,
            positionsObservedAt: closeAt,
            orders: closeOrders,
            ordersObservedAt: closeAt,
            accountingHash: native.portfolio.brokerState.accountingHash,
          }),
        )
        const closePortfolio = {
          ...native.portfolio,
          brokerState: {
            ...native.portfolio.brokerState,
            account: closeAccount,
            positions: closePositions,
            positionsObservedAt: closeAt,
            orders: closeOrders,
            ordersObservedAt: closeAt,
            reconciliation: {
              ...native.portfolio.brokerState.reconciliation,
              expectedHash: closeStateHash,
              observedHash: closeStateHash,
              reconciledAt: closeAt,
            },
          },
        }
        const mandatoryExit = decideJevExit({
          cycleId,
          sessionDate: native.draft.identity.executionSessionDate,
          protocol: v61,
          portfolio: closePortfolio,
          symbol: slot1.dispatch.symbol,
          observedAt: closeAt,
          trigger: { reason: JevExitReason.MaximumHold },
        })
        expect(Result.isSuccess(mandatoryExit)).toBe(true)

        // 4. Concurrent worker execution (SAME requestId) against real PG with overlapping in-flight Jev call.
        const slot2 = makeDispatch('2026-09-04T14:52:00.000Z', '2026-09-04T14:52:10.000Z')
        const store2A = yield* makeJevExitAdviceStore
        const store2B = yield* makeJevExitAdviceStore
        const entered2 = yield* Deferred.make<void>()
        const release2 = yield* Deferred.make<void>()
        jevCalls = 0
        const gatedClient2: JevClient['Service'] = {
          evaluate: () =>
            Effect.gen(function* () {
              jevCalls += 1
              yield* Deferred.succeed(entered2, undefined)
              yield* Deferred.await(release2)
              return makeInference(slot2.slot, '2026-09-04T14:52:11.000Z')
            }),
        }
        const worker2A = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:52:11.000Z'))
          return yield* executeJevExitAdviceInference(slot2.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, store2A),
          Effect.provideService(JevClient, gatedClient2),
          Effect.provide(TestClock.layer()),
          Effect.forkChild,
        )
        yield* Deferred.await(entered2)
        const worker2BResult = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:52:11.500Z'))
          return yield* executeJevExitAdviceInference(slot2.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, store2B),
          Effect.provideService(JevClient, gatedClient2),
          Effect.provide(TestClock.layer()),
        )
        yield* Deferred.succeed(release2, undefined)
        const worker2AResult = yield* Fiber.join(worker2A)
        expect(jevCalls).toBe(1)
        expect(worker2AResult).toMatchObject({ status: 'Completed', action: 'EXIT', outcomeStatus: 'RECEIVED' })
        expect(worker2BResult).toMatchObject({ status: 'Ambiguous', reason: 'claim-unrecorded' })

        // Replay AFTER EXIT committed returns Completed via ALREADY_RECORDED with zero extra Jev calls.
        const replay2 = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:52:12.000Z'))
          return yield* executeJevExitAdviceInference(slot2.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, yield* makeJevExitAdviceStore),
          Effect.provideService(JevClient, gatedClient2),
          Effect.provide(TestClock.layer()),
        )
        expect(jevCalls).toBe(1)
        expect(replay2).toMatchObject({
          status: 'Completed',
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          outcomeStatus: 'RECEIVED',
          receiptHash: (worker2AResult as Extract<typeof worker2AResult, { status: 'Completed' }>).receiptHash,
        })

        // 5. Concurrent worker execution (DIFFERENT requestIds, same slot) against real PG.
        const slot3A = makeDispatch('2026-09-04T14:57:00.000Z', '2026-09-04T14:57:10.000Z')
        const slot3B = makeDispatch('2026-09-04T14:57:00.000Z', '2026-09-04T14:57:11.000Z')
        expect(slot3A.dispatch.requestId).not.toBe(slot3B.dispatch.requestId)
        const store3A = yield* makeJevExitAdviceStore
        const store3B = yield* makeJevExitAdviceStore
        const entered3 = yield* Deferred.make<void>()
        const release3 = yield* Deferred.make<void>()
        jevCalls = 0
        const gatedClient3: JevClient['Service'] = {
          evaluate: () =>
            Effect.gen(function* () {
              jevCalls += 1
              yield* Deferred.succeed(entered3, undefined)
              yield* Deferred.await(release3)
              return makeInference(slot3A.slot, '2026-09-04T14:57:11.000Z')
            }),
        }
        const worker3A = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:57:11.000Z'))
          return yield* executeJevExitAdviceInference(slot3A.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, store3A),
          Effect.provideService(JevClient, gatedClient3),
          Effect.provide(TestClock.layer()),
          Effect.forkChild,
        )
        yield* Deferred.await(entered3)
        const worker3BResult = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T14:57:11.500Z'))
          return yield* executeJevExitAdviceInference(slot3B.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, store3B),
          Effect.provideService(JevClient, gatedClient3),
          Effect.provide(TestClock.layer()),
        )
        yield* Deferred.succeed(release3, undefined)
        const worker3AResult = yield* Fiber.join(worker3A)
        expect(jevCalls).toBe(1)
        expect(worker3AResult).toMatchObject({ status: 'Completed', action: 'EXIT', outcomeStatus: 'RECEIVED' })
        expect(worker3BResult).toMatchObject({ status: 'Duplicate', reason: 'slot-already-claimed' })

        // 6. Ambiguous DB commit fault on claimExecution and claimRequest fails closed (never CLAIMED).
        const makePostCommitFaultSql = () => {
          let faults = 1
          return new Proxy(sql, {
            get(target, prop, receiver) {
              if (prop === 'withTransaction') {
                return (eff: Effect.Effect<unknown, unknown, unknown>) =>
                  target.withTransaction(eff).pipe(
                    Effect.flatMap((value) => {
                      if (faults > 0) {
                        faults -= 1
                        return Effect.fail(new Error('ambiguous commit acknowledgement lost'))
                      }
                      return Effect.succeed(value)
                    }),
                  )
              }
              return Reflect.get(target, prop, receiver)
            },
          }) as PgClient.PgClient
        }
        const slot4 = makeDispatch('2026-09-04T15:02:00.000Z', '2026-09-04T15:02:10.000Z')
        const faultStore4 = yield* makeJevExitAdviceStore.pipe(
          Effect.provideService(PgClient.PgClient, makePostCommitFaultSql()),
        )
        jevCalls = 0
        const faultExec = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T15:02:11.000Z'))
          return yield* executeJevExitAdviceInference(slot4.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, faultStore4),
          Effect.provideService(JevClient, zeroSpendClient),
          Effect.provide(TestClock.layer()),
          Effect.exit,
        )
        expect(faultExec._tag).toBe('Failure')
        expect(jevCalls).toBe(0)
        // Retrying after the ambiguous commit observes the committed unrecorded claim and fails closed without spending.
        const afterFault4 = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T15:02:12.000Z'))
          return yield* executeJevExitAdviceInference(slot4.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, yield* makeJevExitAdviceStore),
          Effect.provideService(JevClient, zeroSpendClient),
          Effect.provide(TestClock.layer()),
        )
        expect(afterFault4).toMatchObject({ status: 'Ambiguous', reason: 'claim-unrecorded' })
        expect(jevCalls).toBe(0)

        const slot5 = makeDispatch('2026-09-04T15:12:00.000Z', '2026-09-04T15:12:10.000Z')
        const faultStore5 = yield* makeJevExitAdviceStore.pipe(
          Effect.provideService(PgClient.PgClient, makePostCommitFaultSql()),
        )
        const faultClaimReq = yield* faultStore5
          .claimRequest({
            request: slot5.slot.evalRequest,
            entryDecisionHash: slot5.dispatch.entryDecisionHash,
            checkpointMinuteEndAt: slot5.dispatch.checkpointMinuteEndAt,
          })
          .pipe(Effect.exit)
        expect(faultClaimReq._tag).toBe('Failure')
        const afterFault5 = yield* (yield* makeJevExitAdviceStore).claimRequest({
          request: slot5.slot.evalRequest,
          entryDecisionHash: slot5.dispatch.entryDecisionHash,
          checkpointMinuteEndAt: slot5.dispatch.checkpointMinuteEndAt,
        })
        expect(afterFault5).toBe('DUPLICATE')

        // 7. One-way kill switch (effective='OBSERVE', kill_state='ACTIVE') fences claimExecution atomically.
        const slot6 = makeDispatch('2026-09-04T15:27:00.000Z', '2026-09-04T15:27:10.000Z')
        yield* sql`UPDATE authority_state SET
          effective = 'OBSERVE',
          kill_state = 'ACTIVE',
          reason = 'kill-switch test',
          version = version + 1,
          updated_at = '2026-09-04T15:27:10.500Z'::timestamptz
          WHERE singleton`
        const killedFence = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-04T15:27:11.000Z'))
          return yield* executeJevExitAdviceInference(slot6.dispatch, {
            fence: { controllerKey, planHash, epoch: 4 },
          })
        }).pipe(
          Effect.provideService(JevExitAdviceStore, yield* makeJevExitAdviceStore),
          Effect.provideService(JevClient, zeroSpendClient),
          Effect.provide(TestClock.layer()),
        )
        expect(killedFence).toMatchObject({ status: 'Fenced', reason: 'stale-authority' })
        const [{ slot6Claims }] = yield* sql<{ slot6Claims: number }>`
          SELECT count(*)::integer AS "slot6Claims" FROM jev_exit_advice_claims WHERE request_id = ${slot6.dispatch.requestId}
        `
        expect(slot6Claims).toBe(0)
        expect(jevCalls).toBe(0)
      }),
    )
  })

  test('replayed exitAdviceDispatches from a committed-but-errored projection executes strictly one paid claim', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV61Document)
        const cycleId = yield* seedV61CycleAndAuthority(native)
        const controllerKey = '1'.repeat(64)
        const planHash = '2'.repeat(64)
        const sourceRevision = '3'.repeat(40)
        const slotMinute = '2026-09-04T14:47:00.000Z'
        const observedAt = '2026-09-04T14:47:10.000Z'
        const slot = buildRequestForSlot(native, cycleId, slotMinute, observedAt, 0.0003, v61)
        const obsMs = Date.parse(observedAt)
        const dispatch: ExitAdviceStepDispatch = {
          schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
          cycleId,
          entryDecisionHash: slot.entryDecisionHash,
          authorityGenerationHash: generationHash,
          symbol: slot.symbol,
          checkpointMinuteEndAt: slotMinute,
          observedAt,
          requestId: slot.evalRequest.requestId,
          requestHash: slot.evalRequest.requestHash,
          expiresAt: slot.evalRequest.expiresAt,
          optionalCutoffAt: slot.evalRequest.expiresAt,
          safetyDeadlineAt: utcInstantFromEpochMillis(obsMs + 300_000),
          holdValidUntil: utcInstantFromEpochMillis(obsMs + 120_000),
          contextSnapshotId: slot.contextSnapshotId,
          factsHash: slot.factsHash,
          policyHash: jevExitAdvicePolicyHash,
          facts: slot.facts,
        }
        const statusStore = yield* ExecutionControllerStatusStore.pipe(
          Effect.provide(ExecutionControllerStatusStoreLive),
        )
        const faultingStore = {
          ...statusStore,
          project: (candidate: Parameters<typeof statusStore.project>[0]) =>
            statusStore.project(candidate).pipe(
              Effect.andThen(
                Effect.fail(
                  new ExecutionControllerStatusStoreError({
                    operation: 'project',
                    failure: 'query',
                    message: 'lost response after projection commit',
                  }),
                ),
              ),
            ),
        }
        const command = { controllerKey, epoch: 1, sequence: 1, issuedAt: observedAt, sourceRevision }
        const firstStep = yield* executeNativeExecutionAdvance(
          command,
          {
            advance: Effect.succeed({
              observation: { result: 'SUCCESS' as const, observedAt, outcome: 'WINDOW_CLOSED' as const },
              exitAdviceDispatches: [dispatch],
            }),
            nextDelayMs: 30_000,
          },
          faultingStore,
          planHash,
        )
        const freshStatusStore = yield* ExecutionControllerStatusStore.pipe(
          Effect.provide(ExecutionControllerStatusStoreLive),
        )
        const replayedStep = yield* executeNativeExecutionAdvance(
          { ...command, issuedAt: '2026-09-04T14:47:11.000Z' },
          { advance: Effect.die('replayed step must not re-advance'), nextDelayMs: 30_000 },
          freshStatusStore,
          planHash,
        )
        expect(replayedStep).toEqual(firstStep)
        const recoveredDispatch = replayedStep.exitAdviceDispatches?.[0]
        if (recoveredDispatch === undefined) throw new Error('expected replayed exit advice dispatch')

        let jevCalls = 0
        const decoded = Result.getOrThrow(decodeJevResponse(slot.evalRequest.request, slot.rawResponse))
        const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
        const inference = {
          requestHash: slot.evalRequest.requestHash,
          responseHash,
          startedAt: '2026-09-04T14:47:11.000Z',
          completedAt: '2026-09-04T14:47:11.000Z',
          response: authenticateJevResponse(slot.evalRequest.requestHash, responseHash, decoded),
        }
        const client: JevClient['Service'] = {
          evaluate: () =>
            Effect.sync(() => {
              jevCalls += 1
              return inference
            }),
        }
        const runRecovered = (nowIso: string) =>
          Effect.gen(function* () {
            const adviceStore = yield* makeJevExitAdviceStore
            yield* TestClock.setTime(Date.parse(nowIso))
            return yield* executeJevExitAdviceInference(recoveredDispatch, {
              fence: { controllerKey, planHash, epoch: 1 },
            }).pipe(Effect.provideService(JevExitAdviceStore, adviceStore))
          }).pipe(Effect.provideService(JevClient, client), Effect.provide(TestClock.layer()))

        const firstRun = yield* runRecovered('2026-09-04T14:47:11.000Z')
        const secondRun = yield* runRecovered('2026-09-04T14:47:12.000Z')
        expect(jevCalls).toBe(1)
        expect(firstRun).toMatchObject({ status: 'Completed', requestId: dispatch.requestId })
        expect(secondRun).toEqual(firstRun)
        const [{ claims }] = yield* sql<{ claims: number }>`
          SELECT count(*)::integer AS claims FROM jev_exit_advice_claims WHERE request_id = ${dispatch.requestId}
        `
        expect(claims).toBe(1)
      }),
    )
  })
})

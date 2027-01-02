import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import { BrokerEnvironment } from '../../src/broker/identity'
import { makeCycleStore } from '../../src/cycle/store/postgres'
import { makeJevExitAdviceStore } from '../../src/db/jev-exit-advice-postgres'
import { postgresMigrations } from '../../src/db/postgres-migrations'
import { makeV8PaperExecutionRiskPolicy } from '../../src/execution/risk-policy'
import { canonicalHashV1Result } from '../../src/hash'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel } from '../../src/jev/contract'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceSnapshotId,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  prepareJevExitAdviceQuote,
} from '../../src/jev/exit-advice'
import { nativeJevFixture } from '../../src/jev/native.test-support'
import { JevPurpose } from '../../src/jev/portfolio'
import {
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
} from '../../src/jev/protocol'
import type { IntradayBar, IntradayQuote } from '../../src/market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../../src/market-data/streaming/snapshot'
import { isShortExitPlan } from '../../src/strategy/funded-exit-plan'
import {
  comparePerformanceRuns,
  summarizeLatencySeries,
  traceFillToConfirmation,
  type FillLifecycleTimestamps,
  type PerformanceRunMetrics,
} from '../../src/system-assessment/execution-performance'
import { fixtureRuntime } from '../../src/testing/runtime-fixtures'
import { utcInstantFromEpochMillis } from '../../src/time'

export const EXECUTION_PERFORMANCE_USAGE =
  'Usage: bun services/bayn/tools/operations/execution-performance.ts --compare <runs.json> | --trace-fills <fills-or-latency.json> | --benchmark-pg [--iterations <n>] | --help'

export interface ComparePayload {
  readonly scenario: string
  readonly phase: 'cold' | 'warm'
  readonly baseRuns: readonly PerformanceRunMetrics[]
  readonly candidateRuns: readonly PerformanceRunMetrics[]
  readonly tailFloor?: number
}

interface CanonicalFillLatencyJson {
  readonly schemaVersion: 'bayn.canonical-fill-latency.v1'
  readonly status?: string
  readonly events?: readonly {
    readonly fillToReceiptMs?: number | null
    readonly sourceToReceiptMs?: number | null
  }[]
  readonly cycleConfirmations?: readonly {
    readonly cycleId?: string
    readonly cycleState?: string | null
    readonly completeInWindow?: boolean
    readonly accountFlatStatus?: string | null
    readonly finalFillSourceToObservedMs?: number | null
    readonly finalFillToReceiptMs?: number | null
    readonly finalFillToAllPostingsMs?: number | null
    readonly finalFillToAccountFlatSnapshotMs?: number | null
    readonly finalFillToAccountFlatMs?: number | null
    readonly finalFillToCycleTerminalMs?: number | null
    readonly lastReceiptToCycleCompletionMs?: number | null
    readonly accountFlatToCycleCompletionMs?: number | null
    readonly finalFillToCycleCompletionMs?: number | null
  }[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const runComparePayload = (payload: unknown) => {
  if (!isRecord(payload)) {
    throw new Error('Compare payload must be a JSON object')
  }
  const { scenario, phase, baseRuns, candidateRuns, tailFloor } = payload
  if (
    typeof scenario !== 'string' ||
    (phase !== 'cold' && phase !== 'warm') ||
    !Array.isArray(baseRuns) ||
    !Array.isArray(candidateRuns)
  ) {
    throw new Error('Compare payload requires scenario, phase (cold|warm), baseRuns[], and candidateRuns[]')
  }
  return comparePerformanceRuns({
    scenario,
    phase,
    baseRuns: baseRuns as readonly PerformanceRunMetrics[],
    candidateRuns: candidateRuns as readonly PerformanceRunMetrics[],
    ...(typeof tailFloor === 'number' ? { tailFloor } : {}),
  })
}

export const runTraceFillsPayload = (payload: unknown) => {
  if (Array.isArray(payload)) {
    const traces = payload.map((item) => traceFillToConfirmation(item as FillLifecycleTimestamps))
    return {
      schemaVersion: 'bayn.execution-performance-trace.v1' as const,
      kind: 'lifecycle-traces' as const,
      count: traces.length,
      traces,
      fillToReceiptLatency: summarizeLatencySeries(
        traces.map((trace) => trace.fillToReceiptMs).filter((value) => Number.isFinite(value) && value >= 0),
        { totalEligible: traces.length },
      ),
      finalFillToConfirmationLatency: summarizeLatencySeries(
        traces
          .map((trace) => trace.finalFillToConfirmationMs)
          .filter((value): value is number => value !== null && Number.isFinite(value) && value >= 0),
        { totalEligible: traces.length },
      ),
    }
  }
  if (isRecord(payload) && payload['schemaVersion'] === 'bayn.canonical-fill-latency.v1') {
    const doc = payload as unknown as CanonicalFillLatencyJson
    const events = doc.events ?? []
    const confirmations = doc.cycleConfirmations ?? []
    const isNegativeFinite = (value: number | null | undefined): boolean =>
      typeof value === 'number' && Number.isFinite(value) && value < 0
    const negativeIntervalCount =
      events.reduce(
        (count, event) =>
          count +
          (isNegativeFinite(event.fillToReceiptMs) ? 1 : 0) +
          (isNegativeFinite(event.sourceToReceiptMs) ? 1 : 0),
        0,
      ) +
      confirmations.reduce(
        (count, item) =>
          count +
          (isNegativeFinite(item.finalFillSourceToObservedMs) ? 1 : 0) +
          (isNegativeFinite(item.finalFillToReceiptMs) ? 1 : 0) +
          (isNegativeFinite(item.finalFillToAllPostingsMs) ? 1 : 0) +
          (isNegativeFinite(item.finalFillToAccountFlatSnapshotMs) ? 1 : 0) +
          (isNegativeFinite(item.finalFillToAccountFlatMs) ? 1 : 0) +
          (isNegativeFinite(item.finalFillToCycleTerminalMs) ? 1 : 0) +
          (isNegativeFinite(item.lastReceiptToCycleCompletionMs) ? 1 : 0) +
          (isNegativeFinite(item.accountFlatToCycleCompletionMs) ? 1 : 0) +
          (isNegativeFinite(item.finalFillToCycleCompletionMs) ? 1 : 0),
        0,
      )
    const fillToReceiptValues = events
      .map((event) => event.fillToReceiptMs)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    const completeConfirmations = confirmations.filter(
      (item) => item.completeInWindow !== false && (item.cycleState === undefined || item.cycleState === 'COMPLETED'),
    )
    const confirmationValues = completeConfirmations
      .map((item) => item.finalFillToCycleCompletionMs)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    const accountFlatValues = confirmations
      .filter((item) => item.accountFlatStatus === undefined || item.accountFlatStatus === 'CONFIRMED')
      .map((item) => item.finalFillToAccountFlatMs)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    const allPostingsValues = confirmations
      .map((item) => item.finalFillToAllPostingsMs)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return {
      schemaVersion: 'bayn.execution-performance-trace.v1' as const,
      kind: 'canonical-fill-latency' as const,
      sourceStatus: doc.status ?? 'UNKNOWN',
      fillToReceiptLatency: summarizeLatencySeries(fillToReceiptValues, { totalEligible: events.length }),
      finalFillToAllPostingsLatency: summarizeLatencySeries(allPostingsValues, {
        totalEligible: confirmations.length,
      }),
      finalFillToAccountFlatLatency: summarizeLatencySeries(accountFlatValues, {
        totalEligible: confirmations.length,
      }),
      finalFillToCycleCompletionLatency: summarizeLatencySeries(confirmationValues, {
        totalEligible: confirmations.length,
      }),
      censoredCycles: confirmations.length - confirmationValues.length,
      negativeIntervalCount,
    }
  }
  throw new Error('Trace payload must be FillLifecycleTimestamps[] or bayn.canonical-fill-latency.v1 JSON')
}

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
    const open = idx === 0 ? close : (closes[idx - 1] ?? close)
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

export const runBenchmarkPg = async (postgresUrl: string, iterations: number) => {
  const parsed = new URL(postgresUrl)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test')) {
    throw new Error('--benchmark-pg requires a local _test BAYN_TEST_POSTGRES_URL database')
  }
  const v61 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV61Document))
  const accountId = 'v61-exit-advice-bench'
  const generationHash = '1'.repeat(64)
  const parentGenerationHash = '2'.repeat(64)
  const fillAt = '2026-09-04T14:31:00.000Z'
  const slotMinute = '2026-09-04T14:47:00.000Z'
  const observedAt = '2026-09-04T14:47:10.000Z'
  const recoverAt = '2026-09-04T14:47:11.000Z'

  const runtime = ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(postgresUrl), maxConnections: 2 }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`DROP SCHEMA public CASCADE`
        yield* sql`CREATE SCHEMA public`
        yield* postgresMigrations

        const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV61Document)
        if (native.portfolio.purpose !== JevPurpose.Manage) {
          throw new Error('Expected managed portfolio fixture')
        }
        if (native.draft.identity.strategyProtocolHash !== candidateJevProtocolV61Identity.protocolHash) {
          throw new Error('Expected active v61 strategy protocol hash for benchmark fixture')
        }
        const state = native.portfolio.brokerState
        const r = state.reconciliation
        const initialAt = utcInstantFromEpochMillis(Date.parse(fillAt) - 2000)
        const policy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(accountId, v61.universe))
        const policyHash = yield* Effect.fromResult(canonicalHashV1Result(policy))
        const paramHash = yield* Effect.fromResult(canonicalHashV1Result(v61))
        yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
          VALUES (${parentGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,${initialAt})`
        yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
          VALUES (${r.reconciliationId},${r.schemaVersion},${accountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${fillAt})`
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
          ${accountId},'bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca',${BrokerEnvironment.Sandbox},
          ${policyHash},${'8'.repeat(64)},${r.reconciliationId},${r.contentHash},${'7'.repeat(64)},${fillAt}
        )`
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
          updated_at = ${fillAt}
        WHERE singleton`
        const cycleStore = yield* makeCycleStore()
        yield* cycleStore.acquire(native.draft, fillAt)
        const cycleId = native.draft.identity.cycleId
        const symbol = native.portfolio.entryFills[0]!.symbol
        const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
        const entryPrice =
          Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
          1_000_000
        const short = isShortExitPlan(exitPlan)
        const closes = Array.from({ length: 16 }, (_, i) =>
          short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
        )
        const lastClose = closes.at(-1)!
        const quote = makeQuote(symbol, lastClose - 0.01, lastClose + 0.01, observedAt)
        const contextSnapshot = {
          bars: makeBars(symbol, fillAt, closes),
          quotes: [quote],
          trades: [],
          latestQuotes: { [symbol]: quote },
          manifest: { rangeEndAt: slotMinute, snapshotId: 'b'.repeat(64) },
        } as unknown as StrategyMarketSnapshot
        const facts = Result.getOrThrow(
          prepareJevExitAdviceQuote({
            portfolio: native.portfolio,
            exitPlan,
            protocol: v61,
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
            checkpointMinuteEndAt: slotMinute,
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
            expiresAt: utcInstantFromEpochMillis(Date.parse(observedAt) + v61.inferenceValidityMs),
            requestHash: built.requestHash,
            request: built.request,
          }),
        )
        const decoded = Result.getOrThrow(decodeJevResponse(evalRequest.request, makeRawResponse(built.request)))
        const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
        const startedAt = '2026-09-04T14:47:10.050Z'
        const completedAt = '2026-09-04T14:47:10.200Z'
        const receipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(evalRequest, {
            startedAt,
            completedAt,
            outcome: {
              status: 'RECEIVED',
              inference: {
                requestHash: evalRequest.requestHash,
                responseHash,
                startedAt,
                completedAt,
                response: authenticateJevResponse(evalRequest.requestHash, responseHash, decoded),
              },
            },
          }),
        )
        const resolution = Result.getOrThrow(makeJevExitAdviceResolution(evalRequest, receipt))

        let sqlRoundTrips = 0
        const countingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            sqlRoundTrips += 1
            return Reflect.apply(target as (...args: unknown[]) => unknown, thisArg, argArray)
          },
        }) as PgClient.PgClient
        const store = yield* makeJevExitAdviceStore.pipe(Effect.provideService(PgClient.PgClient, countingSql))

        sqlRoundTrips = 0
        yield* store.claimRequest({
          request: evalRequest,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
        })
        const claimSqlStatements = sqlRoundTrips

        sqlRoundTrips = 0
        yield* store.recordOutcome({
          request: evalRequest,
          receipt,
          resolution,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          checkpointMinuteEndAt: slotMinute,
          factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'EXIT',
          subreason: 'FAILED_THESIS',
          contextSnapshotId: contextSnapshot.manifest.snapshotId,
          facts,
        })
        const recordOutcomeSqlStatements = sqlRoundTrips

        // Seed 520 distractor rows so EXPLAIN ANALYZE measures indexed access.
        yield* sql`
          INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          SELECT
            'e' || lpad(to_hex(g), 63, '0'),
            ${cycleId},
            ${generationHash},
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(${sql.json(evalRequest)}::jsonb, '{requestId}', to_jsonb('e' || lpad(to_hex(g), 63, '0'))),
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
            ${native.portfolio.entryDecisionHash},
            'D' || g::text,
            ${slotMinute}::timestamptz,
            'e' || lpad(to_hex(g), 63, '0')
          FROM generate_series(1, 520) AS g
        `
        yield* sql`ANALYZE jev_exit_advice_claims, jev_exit_advice_evaluations`

        // Warmup
        for (let i = 0; i < 5; i++) {
          yield* store.readPositionHistory({
            cycleId,
            entryDecisionHash: native.portfolio.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: slotMinute,
            observedAt: recoverAt,
          })
        }

        const samplesMs: number[] = []
        let totalReadStatements = 0
        for (let i = 0; i < iterations; i++) {
          sqlRoundTrips = 0
          const start = performance.now()
          yield* store.readPositionHistory({
            cycleId,
            entryDecisionHash: native.portfolio.entryDecisionHash,
            symbol,
            checkpointMinuteEndAt: slotMinute,
            observedAt: recoverAt,
          })
          samplesMs.push(performance.now() - start)
          totalReadStatements += sqlRoundTrips
        }

        const holdSlotMinute = '2026-09-04T14:52:00.000Z'
        const holdObsAt = '2026-09-04T14:52:10.000Z'
        const holdReq = Result.getOrThrow(
          makeJevExitAdviceEvaluationRequest({
            cycleId,
            authorityGenerationHash: generationHash,
            snapshotId: 'c'.repeat(64),
            symbol,
            observedAt: holdObsAt,
            expiresAt: utcInstantFromEpochMillis(Date.parse(holdObsAt) + v61.inferenceValidityMs),
            requestHash: built.requestHash,
            request: built.request,
          }),
        )
        const holdReceipt = Result.getOrThrow(
          makeJevExitAdviceEvaluationReceipt(holdReq, {
            startedAt: '2026-09-04T14:52:10.050Z',
            completedAt: '2026-09-04T14:52:10.100Z',
            outcome: {
              status: 'FAILED',
              failure: JevFailure.Timeout,
              httpStatus: null,
              responseHash: null,
              rejectedResponse: null,
            },
          }),
        )
        const holdResolution = Result.getOrThrow(makeJevExitAdviceResolution(holdReq, holdReceipt))
        yield* store.claimRequest({
          request: holdReq,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          checkpointMinuteEndAt: holdSlotMinute,
        })
        yield* store.recordOutcome({
          request: holdReq,
          receipt: holdReceipt,
          resolution: holdResolution,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          checkpointMinuteEndAt: holdSlotMinute,
          factsHash,
          policyHash: jevExitAdvicePolicyHash,
          action: 'HOLD',
          subreason: null,
        })

        const explainRows = yield* sql<{ 'QUERY PLAN': readonly Record<string, unknown>[] }>`
          EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)
          WITH position_claims AS MATERIALIZED (
            SELECT checkpoint_minute_end_at, request_id
            FROM jev_exit_advice_claims
            WHERE cycle_id = ${cycleId}
              AND entry_decision_hash = ${native.portfolio.entryDecisionHash}
              AND symbol = ${symbol}
          ),
          position_exits AS MATERIALIZED (
            SELECT
              claim.checkpoint_minute_end_at,
              claim.request_id,
              decision.context_snapshot_id,
              decision.facts_hash
            FROM position_claims claim
            JOIN jev_exit_advice_evaluations decision ON decision.request_id = claim.request_id
            WHERE decision.action = 'EXIT'
              AND decision.facts IS NOT NULL
          )
          SELECT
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
                AND COALESCE(request.expires_at, (request.payload->>'expiresAt')::timestamptz) > ${recoverAt}::timestamptz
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
        `
        const explainRoot = explainRows[0]?.['QUERY PLAN']?.[0]
        return {
          schemaVersion: 'bayn.execution-performance-pg-benchmark.v1' as const,
          distractorRows: 520,
          iterations,
          sqlStatements: {
            claimRequest: claimSqlStatements,
            recordOutcomeNormal: recordOutcomeSqlStatements,
            readPositionHistoryRecoveryPerIter: totalReadStatements / iterations,
          },
          readPositionHistoryLatency: summarizeLatencySeries(samplesMs, { totalEligible: iterations }),
          peakRssBytes: process.memoryUsage().rss,
          explainSummary: {
            planningTimeMs: (explainRoot as { 'Planning Time'?: number } | undefined)?.['Planning Time'] ?? null,
            executionTimeMs: (explainRoot as { 'Execution Time'?: number } | undefined)?.['Execution Time'] ?? null,
            plan: (explainRoot as { Plan?: Record<string, unknown> } | undefined)?.Plan ?? null,
          },
        }
      }),
    )
  } finally {
    await runtime.dispose()
  }
}

const main = async (argv: readonly string[]): Promise<number> => {
  if (argv.length === 0 || argv.includes('--help')) {
    console.log(EXECUTION_PERFORMANCE_USAGE)
    return 0
  }
  const flag = argv[0]
  if (flag === '--compare' && argv[1] !== undefined) {
    const raw = JSON.parse(readFileSync(argv[1], 'utf8')) as unknown
    const report = runComparePayload(raw)
    console.log(JSON.stringify(report, null, 2))
    return report.verdict === 'FAIL' ? 1 : 0
  }
  if (flag === '--trace-fills' && argv[1] !== undefined) {
    const raw = JSON.parse(readFileSync(argv[1], 'utf8')) as unknown
    const report = runTraceFillsPayload(raw)
    console.log(JSON.stringify(report, null, 2))
    return 0
  }
  if (flag === '--benchmark-pg') {
    const postgresUrl = process.env['BAYN_TEST_POSTGRES_URL']
    if (postgresUrl === undefined || postgresUrl.trim().length === 0) {
      console.error('BAYN_TEST_POSTGRES_URL is required for --benchmark-pg')
      return 1
    }
    let iterations = 25
    const iterIdx = argv.indexOf('--iterations')
    if (iterIdx >= 0 && argv[iterIdx + 1] !== undefined) {
      const parsed = Number.parseInt(argv[iterIdx + 1]!, 10)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2000) {
        console.error('--iterations must be an integer between 1 and 2000')
        return 1
      }
      iterations = parsed
    }
    const report = await runBenchmarkPg(postgresUrl, iterations)
    console.log(JSON.stringify(report, null, 2))
    return 0
  }
  console.error(EXECUTION_PERFORMANCE_USAGE)
  return 1
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}

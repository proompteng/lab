import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'
import type { SqlClient } from 'effect/sql'

import jevExitAdviceV2 from '../../migrations/0297_jev_exit_advice_v2'
import { BrokerEnvironment } from '../broker/identity'
import { makeCycleStore } from '../cycle/store/postgres'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { InferencePurpose } from '../inference-costs'
import { makeInferenceExpenseQuote } from '../inference-expense'
import { backdatedInferenceExpenseRateCard } from '../inference-expense.test-support'
import { makeInferenceExpenseStore } from '../inference-expense-postgres'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel } from '../jev/contract'
import {
  buildJevExitAdviceRequest,
  prepareJevExitAdviceQuote,
  computeJevExitAdviceSnapshotId,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdviceCooldownMinutes,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
} from '../jev/exit-advice'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from '../jev/protocol'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  resetAndMigratePostgresSchema,
  resetAndMigratePostgresSchemaWhere,
} from '../testing/postgres-schema.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { utcInstantFromEpochMillis } from '../time'
import {
  makeJevExitAdviceStore,
  readJevConsultationMetrics,
  recordedExitAuthorization,
} from './jev-exit-advice-postgres'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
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

const seedV60CycleAndAuthority = (native: ReturnType<typeof nativeJevFixture>) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const state = native.portfolio.brokerState
    const r = state.reconciliation
    const initialAt = new Date(Date.parse(fillAt) - 2000).toISOString()
    const policy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(accountId, v60.universe))
    const policyHash = yield* Effect.fromResult(canonicalHashV1Result(policy))
    const paramHash = yield* Effect.fromResult(canonicalHashV1Result(v60))
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
      VALUES (${parentGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,${initialAt})
      ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
      VALUES (${r.reconciliationId},${r.schemaVersion},${accountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${fillAt})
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
      ${accountId},'bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca',${BrokerEnvironment.Sandbox},
      ${policyHash},${'8'.repeat(64)},${r.reconciliationId},${r.contentHash},${'7'.repeat(64)},${fillAt}
    ) ON CONFLICT DO NOTHING`
    const cycleStore = yield* makeCycleStore()
    yield* cycleStore.acquire(native.draft, fillAt)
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
  ) => {
    if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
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
      manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: 'b'.repeat(64) },
    } as unknown as StrategyMarketSnapshot
    const facts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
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
        expiresAt: new Date(Date.parse(observedAt) + v60.inferenceValidityMs).toISOString(),
        requestHash: built.requestHash,
        request: built.request,
      }),
    )
    return {
      symbol,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      facts,
      factsHash,
      evalRequest,
      rawResponse: makeRawResponse(built.request),
    }
  }

  test('persists v1 MANAGE rows, enforces dedup and 12-call cap, freezes expense quote, and rejects invalid v1 rows', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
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
        })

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
        yield* resetAndMigratePostgresSchema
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

  test('enforces v2 chart check constraints and derives truthful readJevConsultationMetrics joined on request_id', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* resetAndMigratePostgresSchema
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
        yield* resetAndMigratePostgresSchema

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
})

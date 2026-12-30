import { describe, expect, test } from 'bun:test'
import { Effect, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { AutonomousCycleSchema, CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { BrokerEnvironment } from '../execution/authority'
import { Authority, type Fill, OrderSide } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  defaultBaynFeatureFlags,
  featureFlagValueFromSnapshot,
  formatRecordedEntryFeatureFlags,
  hasEnabledBaynFeatureFlag,
  type BaynFeatureFlags,
} from '../feature-flags/catalog'
import { BaynFeatureFlagsService } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { prepareSignalStudyBatch, SignalScreenRule } from '../intraday-replay/signal-study'
import { regularEquitySessions } from '../market-hours'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { prepareObserveDecisionReads, readObserveDecisionFacts } from '../observe-composition/decision-builder'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
} from '../observe-composition/decision-builder/entry-observation'
import { observeChartEntry } from '../observe-composition/entry-observation'
import {
  accountId as harnessAccountId,
  reconciliationResultAt,
} from '../observe-composition/observe-composition-harness.test-support'
import { strictParseOptions } from '../schemas'
import { makeJevStrategyRuntime } from '../strategy'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchPlan,
  makeJevBatchResult,
} from './batch'
import { JevBatchStore } from './batch-evaluation'
import { JevClient } from './client'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { reproduceJevStudyBatchEvidence } from './study-evidence'
import { prepareJevTradingSignalBatch, reproduceJevTradingSignalBatchEvidence } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const tripleRiskFlagsOn: BaynFeatureFlags = {
  ...defaultBaynFeatureFlags,
  xenonTripleRisk: true,
}

const makeFill = (overrides: {
  readonly fillId: string
  readonly accountId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly shares: string
  readonly priceMicros: string
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: overrides.accountId,
  fillId: overrides.fillId,
  brokerOrderId: `order-${overrides.fillId}`,
  clientOrderId: `client-${overrides.fillId}`,
  symbol: overrides.symbol,
  side: overrides.side,
  quantityAtoms: (BigInt(overrides.shares) * 1_000_000_000n).toString(),
  priceAtoms: (BigInt(overrides.priceMicros) * 1_000n).toString(),
  feeMicros: '0',
  occurredAt: overrides.occurredAt,
})

const makeClosedRoundTripFills = (input: {
  readonly accountId: string
  readonly prefix: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly openAt: string
  readonly closeAt: string
  readonly winner: boolean
}): readonly Fill[] => {
  const openSide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const closeSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  const openPrice = '100000000'
  const closePrice =
    input.side === 'LONG' ? (input.winner ? '102000000' : '98000000') : input.winner ? '98000000' : '102000000'
  return [
    makeFill({
      accountId: input.accountId,
      fillId: `${input.prefix}-open`,
      symbol: input.symbol,
      side: openSide,
      shares: '10',
      priceMicros: openPrice,
      occurredAt: input.openAt,
    }),
    makeFill({
      accountId: input.accountId,
      fillId: `${input.prefix}-close`,
      symbol: input.symbol,
      side: closeSide,
      shares: '10',
      priceMicros: closePrice,
      occurredAt: input.closeAt,
    }),
  ]
}

const makeXenonFixture = (options?: {
  readonly protocolDocument?:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV58Document
  readonly minute?: number
  readonly requireBenchmark?: boolean
  readonly trending?: boolean
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 2_000).toISOString()
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query: entryQuery } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const { benchmarkSymbols: _symbols, benchmarkEvidencePolicy: _policy, ...momentumQuery } = entryQuery
  const query = options?.requireBenchmark === true ? momentumQuery : entryQuery
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
      })),
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    true,
    options?.trending ?? true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    calendar,
    sessionDate,
    openMs,
    observedAt,
    portfolio,
    protocol,
    snapshot,
    draft,
    observation,
    owned,
    xenonHistory,
  }
}

const makeV59DecisionEvidence = (
  fixture: ReturnType<typeof makeXenonFixture>,
  signalOptions?: Parameters<typeof prepareJevTradingSignalBatch>[3],
) => {
  const startedMs = Date.parse(fixture.observedAt)
  const expiresAt = new Date(startedMs + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, signalOptions),
  )
  const { plan } = prepared
  const candidates = plan.candidates.map((candidate) => {
    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      return { status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol }
    }
    const req = candidate.request
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const v59Req = built.jevRequest as V59XenonJevRequest
    const response = makeV59Response(v59Req)
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: built.chartHash,
      recordedAt: new Date(startedMs + 20).toISOString(),
      disposition: {
        status: 'READY' as const,
        jevRequest: v59Req,
        jevRequestHash: built.jevRequestHash,
      },
    }
    const handoff = {
      ...handoffMaterial,
      handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
    }
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(req, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: req.requestId,
        startedAt: new Date(startedMs + 10).toISOString(),
        completedAt: new Date(startedMs + 150).toISOString(),
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            handoff,
            completedAt: new Date(startedMs + 140).toISOString(),
            jev: {
              status: 'RECEIVED' as const,
              inference: {
                requestHash: built.jevRequestHash,
                responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                startedAt: new Date(startedMs + 30).toISOString(),
                completedAt: new Date(startedMs + 130).toISOString(),
                response,
              },
            },
          },
        },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(req, receipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: req.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: receipt.receiptHash,
      }),
    )
    return {
      status: JevCandidateResultStatus.Resolved as const,
      symbol: candidate.symbol,
      requestId: req.requestId,
      receipt,
      resolution,
    }
  })
  const decidedAt = new Date(startedMs + 200).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt: decidedAt,
      candidates,
    }),
  )
  return {
    batchPlan: plan,
    batchResult,
    decidedAt,
    evidence: {
      observation: fixture.observation.payload,
      batchPlan: plan,
      batchResult,
      decidedAt,
    },
  }
}

describe('V60 session reentry gate wiring, causal boundary, and replay binding', () => {
  test('v59 is a strict no-op even with losing trips or derivation error', () => {
    const fx = makeXenonFixture({ protocolDocument: candidateJevProtocolV59Document, minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')!
    const openAt = new Date(Date.parse(fx.snapshot.manifest.rangeEndAt) - 15 * 60_000).toISOString()
    const closeAt = new Date(Date.parse(fx.snapshot.manifest.rangeEndAt) - 5 * 60_000).toISOString()
    const losingFills = makeClosedRoundTripFills({
      accountId: fx.portfolio.brokerState.account.accountId,
      prefix: 'off',
      symbol: enterOrder.symbol,
      side: enterOrder.side,
      openAt,
      closeAt,
      winner: false,
    })

    const withLossOff = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        featureFlags: defaultBaynFeatureFlags,
        sessionFills: losingFills,
        sessionClosedRoundTripsError: { _tag: 'SessionReentryError', message: 'should be ignored while flag is OFF' },
      }),
    )
    expect(withLossOff.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(true)
  })

  test('does not affect Xenon v58 protocol', () => {
    const fx = makeXenonFixture({ protocolDocument: candidateJevProtocolV58Document, minute: 1 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')
    expect(enterOrder).toBeDefined()

    const withFlagOnV58 = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        sessionClosedRoundTrips: [
          {
            symbol: enterOrder!.symbol,
            side: enterOrder!.side,
            netPnlMicros: '-5000000',
            closedAt: new Date(Date.parse(fx.snapshot.manifest.rangeEndAt) - 5_000).toISOString(),
          },
        ],
        sessionClosedRoundTripsError: { _tag: 'SessionReentryError', message: 'ignored on v58' },
      }),
    )
    expect(withFlagOnV58.orders).toEqual(baseline.orders)
  })

  test('causal boundary uses manifest.observedAt (not rangeEndAt), fixing false rejection of closes in (rangeEndAt, observedAt)', () => {
    const fx = makeXenonFixture({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')!
    const rangeEndMs = Date.parse(fx.snapshot.manifest.rangeEndAt)
    const observedMs = Date.parse(fx.snapshot.manifest.observedAt)
    expect(observedMs - rangeEndMs).toBeGreaterThan(1_000)

    const betweenOpenAt = new Date(rangeEndMs - 5 * 60_000).toISOString()
    const betweenCloseAt = new Date(rangeEndMs + 500).toISOString()

    // Winning same-side close after rangeEndAt and strictly before observedAt MUST be admitted.
    const winInWindow = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        sessionClosedRoundTrips: [
          {
            symbol: enterOrder.symbol,
            side: enterOrder.side,
            netPnlMicros: '25000000',
            closedAt: betweenCloseAt,
          },
        ],
      }),
    )
    expect(winInWindow.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(true)

    // Losing close in that same (rangeEndAt, observedAt) window MUST be blocked.
    const lossInWindow = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        sessionFills: makeClosedRoundTripFills({
          accountId: fx.portfolio.brokerState.account.accountId,
          prefix: 'between-loss',
          symbol: enterOrder.symbol,
          side: enterOrder.side,
          openAt: betweenOpenAt,
          closeAt: betweenCloseAt,
          winner: false,
        }),
      }),
    )
    expect(lossInWindow.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(false)

    // Opposite-side close in that same window MUST be blocked.
    const oppositeInWindow = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        sessionClosedRoundTrips: [
          {
            symbol: enterOrder.symbol,
            side: enterOrder.side === 'LONG' ? 'SHORT' : 'LONG',
            netPnlMicros: '25000000',
            closedAt: betweenCloseAt,
          },
        ],
      }),
    )
    expect(oppositeInWindow.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(false)

    // 2nd winning close in that same window hits max 2 and MUST be blocked.
    const twoWinsInWindow = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        sessionClosedRoundTrips: [
          {
            symbol: enterOrder.symbol,
            side: enterOrder.side,
            netPnlMicros: '10000000',
            closedAt: new Date(rangeEndMs - 30 * 60_000).toISOString(),
          },
          {
            symbol: enterOrder.symbol,
            side: enterOrder.side,
            netPnlMicros: '15000000',
            closedAt: betweenCloseAt,
          },
        ],
      }),
    )
    expect(twoWinsInWindow.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(false)

    // Close >= manifest.observedAt fails closed when supplied as round trips.
    const futureClose = evaluateXenonPlanWithFullBasket(fx.owned.verified, {
      graceMinutes: 2,
      sessionClosedRoundTrips: [
        {
          symbol: enterOrder.symbol,
          side: enterOrder.side,
          netPnlMicros: '25000000',
          closedAt: fx.snapshot.manifest.observedAt,
        },
      ],
    })
    expect(Result.isFailure(futureClose)).toBe(true)

    // Bar-only observation without manifest.observedAt falls back strictly to rangeEndAt.
    const { observedAt: _omitObservedAt, ...manifestWithoutObservedAt } = fx.owned.verified.snapshot.manifest
    const barOnlyObs = {
      ...fx.owned.verified,
      snapshot: { ...fx.owned.verified.snapshot, manifest: manifestWithoutObservedAt },
    }
    const barOnlyFuture = evaluateXenonPlanWithFullBasket(barOnlyObs, {
      graceMinutes: 2,
      sessionClosedRoundTrips: [
        {
          symbol: enterOrder.symbol,
          side: enterOrder.side,
          netPnlMicros: '25000000',
          closedAt: betweenCloseAt,
        },
      ],
    })
    expect(Result.isFailure(barOnlyFuture)).toBe(true)
  })

  test('propagates sessionClosedRoundTripsError across xenon-signals and decideJevEntry without swallowing', () => {
    const fx = makeXenonFixture({ minute: 90 })
    const error = { _tag: 'SessionReentryError' as const, message: 'Fill flips position across zero' }

    const signalRes = evaluateXenonPlanWithFullBasket(fx.owned.verified, {
      graceMinutes: 2,
      sessionClosedRoundTripsError: error,
    })
    expect(Result.isFailure(signalRes)).toBe(true)

    const ev = makeV59DecisionEvidence(fx)
    const decideRes = decideJevEntry(ev.evidence, {
      sessionClosedRoundTripsError: error,
    })
    expect(Result.isFailure(decideRes)).toBe(true)
  })

  test('decideJevEntry binds canonical sessionClosedRoundTrips from sessionFills only and cold replay reproduces exact batch and target', () => {
    const fx = makeXenonFixture({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')!
    const rangeEndMs = Date.parse(fx.snapshot.manifest.rangeEndAt)
    const losingFills = makeClosedRoundTripFills({
      accountId: fx.portfolio.brokerState.account.accountId,
      prefix: 'replay-loss',
      symbol: enterOrder.symbol,
      side: enterOrder.side,
      openAt: new Date(rangeEndMs - 10 * 60_000).toISOString(),
      closeAt: new Date(rangeEndMs + 500).toISOString(),
      winner: false,
    })

    const typedFlags = defaultBaynFeatureFlags
    const ev = makeV59DecisionEvidence(fx, { featureFlags: typedFlags, sessionFills: losingFills })
    const target = Result.getOrThrow(
      decideJevEntry(ev.evidence, { featureFlags: typedFlags, sessionFills: losingFills }),
    )
    const record = target as unknown as {
      readonly selectedSymbols: readonly string[]
      readonly sessionClosedRoundTrips?: readonly {
        readonly symbol: string
        readonly side: 'LONG' | 'SHORT'
        readonly netPnlMicros: string
        readonly closedAt?: string
      }[]
      readonly featureFlags?: BaynFeatureFlags
    }
    expect(record.selectedSymbols.includes(enterOrder.symbol)).toBe(false)
    expect(record.sessionClosedRoundTrips).toEqual([
      {
        symbol: enterOrder.symbol,
        side: enterOrder.side,
        // 10 sh @ $100 <-> $98/$102 on 2026-09-04: gross -20_000_000 minus SEC 30_000 + TAF 10_000 + CAT 10_000.
        netPnlMicros: '-20050000',
        closedAt: new Date(rangeEndMs + 500).toISOString(),
      },
    ])

    // Cold round-trip JSON deserialization reproduces exact batchId and target hash using bound trips (no sessionFills).
    const coldTarget = JSON.parse(JSON.stringify(target)) as typeof record & {
      readonly evidence: typeof ev.evidence
    }
    const replayBatch = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(coldTarget.evidence.observation, coldTarget.evidence.batchPlan, {
        featureFlags: coldTarget.featureFlags!,
        ...(coldTarget.sessionClosedRoundTrips === undefined
          ? {}
          : { sessionClosedRoundTrips: coldTarget.sessionClosedRoundTrips }),
      }),
    )
    expect(replayBatch.plan.batchId).toBe(coldTarget.evidence.batchPlan.batchId)

    const { observation, batchPlan } = coldTarget.evidence
    const study = Result.getOrThrow(reproduceJevStudyBatchEvidence(observation, batchPlan))
    expect(study.plan.batchId).toBe(batchPlan.batchId)
    expect(Result.getOrThrow(reproduceJevTradingSignalBatchEvidence(observation, batchPlan)).plan).toEqual(batchPlan)
    expect(Result.isFailure(decideJevEntry(coldTarget.evidence))).toBe(true)

    const replayedTarget = Result.getOrThrow(
      decideJevEntry(coldTarget.evidence, {
        featureFlags: coldTarget.featureFlags!,
        ...(coldTarget.sessionClosedRoundTrips === undefined
          ? {}
          : { sessionClosedRoundTrips: coldTarget.sessionClosedRoundTrips }),
      }),
    )
    const { evidence: _e1, ...origMaterial } = target
    const { evidence: _e2, ...replayMaterial } = replayedTarget
    expect(Result.getOrThrow(canonicalHashV1Result(replayMaterial))).toBe(
      Result.getOrThrow(canonicalHashV1Result(origMaterial)),
    )

    // Omitting bound sessionClosedRoundTrips must NOT match the stored gated batchId.
    const omittedTrips = reproduceJevTradingSignalBatchEvidence(
      coldTarget.evidence.observation,
      coldTarget.evidence.batchPlan,
      { featureFlags: coldTarget.featureFlags! },
    )
    expect(Result.isFailure(omittedTrips)).toBe(true)

    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldTarget))).toBe(
      true,
    )
    const tampered = {
      ...coldTarget,
      sessionClosedRoundTrips: [
        {
          symbol: enterOrder.symbol,
          side: enterOrder.side,
          netPnlMicros: '25000000',
          closedAt: new Date(rangeEndMs + 500).toISOString(),
        },
      ],
    }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(tampered))).toBe(true)
    const withoutTrips = { ...coldTarget }
    delete (withoutTrips as { sessionClosedRoundTrips?: unknown }).sessionClosedRoundTrips
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(withoutTrips))).toBe(
      true,
    )
    const nonCausal = {
      ...coldTarget,
      sessionClosedRoundTrips: [
        {
          symbol: enterOrder.symbol,
          side: enterOrder.side,
          netPnlMicros: '-20050000',
          closedAt: fx.snapshot.manifest.observedAt,
        },
      ],
    }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(nonCausal))).toBe(true)
  })

  test('a completed signal study keeps the eligible long after an earlier loss', () => {
    const fx = makeXenonFixture({ minute: 1, requireBenchmark: true, trending: false })
    const rangeEndMs = Date.parse(fx.snapshot.manifest.rangeEndAt)
    const sessionFills = makeClosedRoundTripFills({
      accountId: fx.portfolio.brokerState.account.accountId,
      prefix: 'study-loss',
      symbol: 'TSLA',
      side: 'LONG',
      openAt: new Date(rangeEndMs - 60_000).toISOString(),
      closeAt: new Date(rangeEndMs + 500).toISOString(),
      winner: false,
    })
    const { evidence } = makeV59DecisionEvidence(fx, { sessionFills })
    const decision = Result.getOrThrow(decideJevEntry(evidence, { sessionFills }))
    expect(decision.selectedSymbols).toEqual(['SMH'])
    const { decidedAt: _decidedAt, ...saved } = evidence
    const screen = Result.getOrThrow(prepareSignalStudyBatch(JSON.parse(JSON.stringify(saved))))
    expect(screen.modelStatus).toBe('AVAILABLE')
    expect(screen.selected[SignalScreenRule.Jev]).toBe('SMH')
  })

  test('observeChartEntry and compileObserveStrategyDecision propagate reentry error and post-inference gate', async () => {
    const fx = makeXenonFixture({ minute: 90 })
    const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(fx.snapshot.manifest.calendar)
    const strategy = makeJevStrategyRuntime(candidateJevProtocolV60Document, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
    const evaluatedAtMs = Date.parse(fx.observedAt)
    const evaluatedAt = fx.observedAt
    const refreshedAt = new Date(evaluatedAtMs + 1_000).toISOString()
    const baselineEv = makeV59DecisionEvidence(fx)
    const selectedTarget = Result.getOrThrow(decideJevEntry(baselineEv.evidence))
    const selectedSymbol = selectedTarget.selectedSymbols[0]
    expect(selectedSymbol).toBeDefined()
    const selectedPlan = selectedTarget.exitPolicy.plans[selectedSymbol!]!
    const selectedSide: 'LONG' | 'SHORT' = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
    const typedFlags = tripleRiskFlagsOn
    const admittedFlags: BaynFeatureFlags[] = []

    // observeChartEntry threads reentry error from EntryObservationContext and fails closed.
    const observeErrorExit = await Effect.runPromise(
      TestClock.setTime(evaluatedAtMs).pipe(
        Effect.andThen(
          observeChartEntry(
            {
              strategy,
              query: {
                sessionDate: fx.sessionDate,
                calendar,
                observedAt: fx.observedAt,
                purpose: fx.snapshot.manifest.purpose!,
                rangeStartAt: fx.snapshot.manifest.rangeStartAt,
                rangeEndAt: fx.snapshot.manifest.rangeEndAt,
                universeId: fx.snapshot.manifest.universeId,
                universeSymbolHash: fx.snapshot.manifest.universeSymbolHash,
                universe: fx.snapshot.manifest.universe!,
                symbols: fx.snapshot.manifest.symbols,
                candidateSymbols: fx.snapshot.manifest.candidateSymbols!,
                feed: fx.snapshot.manifest.feed,
                delayClass: fx.snapshot.manifest.delayClass,
                sourceTopics: fx.snapshot.manifest.sourceTopics,
                maximumQuoteAgeMs: fx.snapshot.manifest.maximumQuoteAgeMs,
                minimumWatermarkLagMs: 0,
              },
              observation: {
                cycleId: fx.draft.identity.cycleId,
                authorityGenerationHash: 'b'.repeat(64),
                protocol: fx.protocol,
                portfolio: fx.portfolio,
              },
              calendar,
              sessionDate: fx.sessionDate,
              observedAt: fx.observedAt,
              admissionExpiresAt: evaluatedAtMs + 60_000,
              featureFlags: typedFlags,
              sessionClosedRoundTripsError: { _tag: 'SessionReentryError', message: 'reconcile failed' },
              loadSnapshot: () => Effect.succeed(fx.snapshot),
            },
            JevBatchPlanVersion.V8,
          ),
        ),
        Effect.result,
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.void,
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(
          BrokerRead,
          shortEntryBrokerReads(fx.portfolio.brokerState.account, fx.observedAt) as unknown as BrokerRead['Service'],
        ),
        Effect.provideService(XenonHistorySource, { load: () => Effect.succeed(fx.xenonHistory) }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provideService(JevBatchStore, {
          read: () => Effect.succeed(null),
          pending: () => Effect.succeed([]),
          begin: () => Effect.die('unexpected'),
          finish: () => Effect.die('unexpected'),
          complete: () => Effect.die('unexpected'),
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.succeed(null),
          recordAll: () => Effect.die('unexpected'),
          abandon: () => Effect.die('unexpected'),
        }),
        Effect.provideService(JevClient, { evaluate: () => Effect.die('unexpected Jev call') }),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(Result.isFailure(observeErrorExit)).toBe(true)

    const runCompile = async (opts: {
      readonly initialError?: { readonly _tag: 'SessionReentryError'; readonly message: string }
      readonly refreshedError?: { readonly _tag: 'SessionReentryError'; readonly message: string }
      readonly refreshedTrips?: readonly {
        readonly symbol: string
        readonly side: 'LONG' | 'SHORT'
        readonly netPnlMicros: string
        readonly closedAt: string
      }[]
    }) => {
      const testCycle = Schema.decodeUnknownSync(
        AutonomousCycleSchema,
        strictParseOptions,
      )({
        ...nativeJevCycleDraft(candidateJevProtocolV59Document, calendar, harnessAccountId, 'a'.repeat(64)),
        state: CycleState.Active,
        bindings: {},
        stateVersion: 1,
        createdAt: evaluatedAt,
        updatedAt: evaluatedAt,
      })
      const initialRecBase = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
      const initialRec = {
        ...initialRecBase,
        riskContext: { ...initialRecBase.riskContext, tradingDate: fx.sessionDate },
        ...(opts.initialError === undefined ? {} : { sessionClosedRoundTripsError: opts.initialError }),
      }
      const refreshedRecBase = reconciliationResultAt(refreshedAt, 0, 0, [], [], Authority.Execution)
      const refreshedRec = {
        ...refreshedRecBase,
        riskContext: { ...refreshedRecBase.riskContext, tradingDate: fx.sessionDate },
        ...(opts.refreshedError === undefined ? {} : { sessionClosedRoundTripsError: opts.refreshedError }),
        ...(opts.refreshedTrips === undefined ? {} : { sessionClosedRoundTrips: opts.refreshedTrips }),
      }
      const input = {
        authorityGenerationHash: 'a'.repeat(64),
        cycle: testCycle,
        executionModel: candidateJevProtocolV60Document.executionModel,
        policy,
        strategy,
        reconcile: Effect.succeed(initialRec),
        reconcileForPricing: () => Effect.succeed({ reconciliation: refreshedRec, freshUntil: evaluatedAtMs + 30_000 }),
        intradayMarketData: {
          check: Effect.void,
          loadSnapshot: () => Effect.succeed(fx.snapshot),
          verifyReference: () => Effect.die('unused'),
        },
      }
      const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
      return Effect.runPromise(
        TestClock.setTime(evaluatedAtMs).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
              const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
              return yield* compileObserveStrategyDecision(
                input,
                read.facts,
                sessionBinding,
                Authority.Execution,
                read.portfolio,
                (context) => {
                  if (context.featureFlags !== undefined) admittedFlags.push(context.featureFlags)
                  return Effect.succeed({ snapshot: fx.snapshot, decision: selectedTarget })
                },
              )
            }),
          ),
          Effect.result,
          Effect.provideService(BrokerRead, {
            ...(shortEntryBrokerReads(
              fx.portfolio.brokerState.account,
              evaluatedAt,
            ) as unknown as BrokerRead['Service']),
            marketCalendar: (query) =>
              Effect.succeed({
                value: calendar,
                evidence: {
                  requestId: 'cal',
                  status: 200,
                  contentHash: 'f'.repeat(64),
                  observedAt: evaluatedAt,
                  query,
                },
              }),
          }),
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provideService(JevBatchStore, {
            read: () => Effect.succeed(null),
            pending: () => Effect.succeed([]),
            begin: () => Effect.die('unexpected'),
            finish: () => Effect.die('unexpected'),
            complete: () => Effect.die('unexpected'),
          }),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.succeed(null),
            recordAll: () => Effect.die('unexpected'),
            abandon: () => Effect.die('unexpected'),
          }),
          Effect.provideService(JevClient, { evaluate: () => Effect.die('unexpected') }),
          Effect.provideService(BaynFeatureFlagsService, {
            evaluateBoolean: (flagKey) => Effect.succeed(featureFlagValueFromSnapshot(typedFlags, flagKey)),
            snapshot: Effect.succeed(typedFlags),
          }),
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
    }

    const preError = await runCompile({
      initialError: { _tag: 'SessionReentryError', message: 'cross-zero pre-inference' },
    })
    expect(preError).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'OperationalError' },
    })

    const postError = await runCompile({
      refreshedError: { _tag: 'SessionReentryError', message: 'cross-zero post-inference' },
    })
    expect(postError).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'OperationalError' },
    })

    const postLoss = await runCompile({
      refreshedTrips: [
        {
          symbol: selectedSymbol!,
          side: selectedSide,
          netPnlMicros: '-5000000',
          closedAt: new Date(evaluatedAtMs - 500).toISOString(),
        },
      ],
    })
    expect(postLoss).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    })

    const postWin = await runCompile({
      refreshedTrips: [
        {
          symbol: selectedSymbol!,
          side: selectedSide,
          netPnlMicros: '5000000',
          closedAt: new Date(evaluatedAtMs - 500).toISOString(),
        },
      ],
    })
    // V60 admits the configured Flipt triple-risk switch cleanly while preserving post-win reentry.
    expect(admittedFlags.length).toBeGreaterThan(0)
    expect(admittedFlags.every((flags) => flags.xenonTripleRisk)).toBe(true)
    expect(Result.isFailure(postWin) && postWin.failure.message.includes('blocked by same-session reentry gate')).toBe(
      false,
    )
  })

  test('gross-win / net-loss zero-fee production fills block reentry across signal, target replay, combined strong gate, and post-inference compile', async () => {
    const fx = makeXenonFixture({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')!
    const rangeEndMs = Date.parse(fx.snapshot.manifest.rangeEndAt)
    const openAt = new Date(rangeEndMs - 10 * 60_000).toISOString()
    const closeAt = new Date(rangeEndMs + 500).toISOString()
    const openSide = enterOrder.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
    const closeSide = enterOrder.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
    // 100 sh @ $100.000 -> $100.001 on 2026-09-04: gross +$0.10 (+100_000),
    // modeled SEC $0.21 + TAF $0.02 + CAT $0.01 = $0.24 (240_000), net -$0.14 (-140_000).
    const grossWinNetLossFills: readonly Fill[] = [
      makeFill({
        accountId: fx.portfolio.brokerState.account.accountId,
        fillId: 'gwnl-open',
        symbol: enterOrder.symbol,
        side: openSide,
        shares: '100',
        priceMicros: enterOrder.side === 'LONG' ? '100000000' : '100001000',
        occurredAt: openAt,
      }),
      makeFill({
        accountId: fx.portfolio.brokerState.account.accountId,
        fillId: 'gwnl-close',
        symbol: enterOrder.symbol,
        side: closeSide,
        shares: '100',
        priceMicros: enterOrder.side === 'LONG' ? '100001000' : '100000000',
        occurredAt: closeAt,
      }),
    ]

    // v59 leaves entry untouched.
    const v59Fx = makeXenonFixture({ protocolDocument: candidateJevProtocolV59Document, minute: 90 })
    const v59Noop = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fx.owned.verified, {
        graceMinutes: 2,
        sessionFills: grossWinNetLossFills,
      }),
    )
    expect(v59Noop.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(true)

    // v60 blocks reentry unconditionally in evaluateXenonPlanWithFullBasket.
    const v60Blocked = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fx.owned.verified, {
        graceMinutes: 2,
        sessionFills: grossWinNetLossFills,
      }),
    )
    expect(v60Blocked.orders.some((order) => order.symbol === enterOrder.symbol)).toBe(false)

    // Reentry-only decideJevEntry binds negative cost-adjusted round trip and rejects tampering to gross gain.
    const reentryEv = makeV59DecisionEvidence(fx, { sessionFills: grossWinNetLossFills })
    const reentryTarget = Result.getOrThrow(decideJevEntry(reentryEv.evidence, { sessionFills: grossWinNetLossFills }))
    expect(reentryTarget.selectedSymbols.includes(enterOrder.symbol)).toBe(false)
    expect(reentryTarget.sessionClosedRoundTrips).toEqual([
      {
        symbol: enterOrder.symbol,
        side: enterOrder.side,
        netPnlMicros: '-140000',
        closedAt: closeAt,
      },
    ])
    const coldReentryTarget = JSON.parse(JSON.stringify(reentryTarget)) as Record<string, unknown>
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldReentryTarget)),
    ).toBe(true)
    const tamperedGrossWin = {
      ...coldReentryTarget,
      sessionClosedRoundTrips: [
        {
          symbol: enterOrder.symbol,
          side: enterOrder.side,
          netPnlMicros: '100000',
          closedAt: closeAt,
        },
      ],
    }
    expect(
      Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(tamperedGrossWin)),
    ).toBe(true)

    // Post-inference compileObserveStrategyDecision blocks reentry from refreshed zero-fee sessionFills.
    const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(fx.snapshot.manifest.calendar)
    const strategy = makeJevStrategyRuntime(candidateJevProtocolV60Document, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
    const evaluatedAtMs = Date.parse(fx.observedAt)
    const evaluatedAt = fx.observedAt
    const refreshedAt = new Date(evaluatedAtMs + 1_000).toISOString()
    const baselineEv = makeV59DecisionEvidence(fx)
    const selectedTarget = Result.getOrThrow(decideJevEntry(baselineEv.evidence))
    const selectedSymbol = selectedTarget.selectedSymbols[0]!
    const selectedPlan = selectedTarget.exitPolicy.plans[selectedSymbol]!
    const selectedSide: 'LONG' | 'SHORT' = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
    const refreshedFills: readonly Fill[] = [
      makeFill({
        accountId: harnessAccountId,
        fillId: 'pi-gwnl-open',
        symbol: selectedSymbol,
        side: selectedSide === 'LONG' ? OrderSide.Buy : OrderSide.Sell,
        shares: '100',
        priceMicros: selectedSide === 'LONG' ? '100000000' : '100001000',
        occurredAt: new Date(evaluatedAtMs - 10 * 60_000).toISOString(),
      }),
      makeFill({
        accountId: harnessAccountId,
        fillId: 'pi-gwnl-close',
        symbol: selectedSymbol,
        side: selectedSide === 'LONG' ? OrderSide.Sell : OrderSide.Buy,
        shares: '100',
        priceMicros: selectedSide === 'LONG' ? '100001000' : '100000000',
        occurredAt: new Date(evaluatedAtMs - 500).toISOString(),
      }),
    ]
    const testCycle = Schema.decodeUnknownSync(
      AutonomousCycleSchema,
      strictParseOptions,
    )({
      ...nativeJevCycleDraft(candidateJevProtocolV59Document, calendar, harnessAccountId, 'a'.repeat(64)),
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: evaluatedAt,
      updatedAt: evaluatedAt,
    })
    const initialRecBase = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
    const initialRec = {
      ...initialRecBase,
      riskContext: { ...initialRecBase.riskContext, tradingDate: fx.sessionDate },
    }
    const refreshedRecBase = reconciliationResultAt(refreshedAt, 0, 0, [], [], Authority.Execution)
    const refreshedRec = {
      ...refreshedRecBase,
      riskContext: { ...refreshedRecBase.riskContext, tradingDate: fx.sessionDate },
      sessionFills: refreshedFills,
    }
    const compileInput = {
      authorityGenerationHash: 'a'.repeat(64),
      cycle: testCycle,
      executionModel: candidateJevProtocolV60Document.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(initialRec),
      reconcileForPricing: () => Effect.succeed({ reconciliation: refreshedRec, freshUntil: evaluatedAtMs + 30_000 }),
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(fx.snapshot),
        verifyReference: () => Effect.die('unused'),
      },
    }
    const prep = Result.getOrThrow(prepareObserveDecisionReads(compileInput))
    const postResult = await Effect.runPromise(
      TestClock.setTime(evaluatedAtMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const read = yield* readObserveDecisionFacts(compileInput, prep, Authority.Execution)
            const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(compileInput, read.facts))
            return yield* compileObserveStrategyDecision(
              compileInput,
              read.facts,
              sessionBinding,
              Authority.Execution,
              read.portfolio,
              () => Effect.succeed({ snapshot: fx.snapshot, decision: selectedTarget }),
            )
          }),
        ),
        Effect.result,
        Effect.provideService(BrokerRead, {
          ...(shortEntryBrokerReads(fx.portfolio.brokerState.account, evaluatedAt) as unknown as BrokerRead['Service']),
          marketCalendar: (query) =>
            Effect.succeed({
              value: calendar,
              evidence: {
                requestId: 'cal',
                status: 200,
                contentHash: 'f'.repeat(64),
                observedAt: evaluatedAt,
                query,
              },
            }),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provideService(JevBatchStore, {
          read: () => Effect.succeed(null),
          pending: () => Effect.succeed([]),
          begin: () => Effect.die('unexpected'),
          finish: () => Effect.die('unexpected'),
          complete: () => Effect.die('unexpected'),
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.succeed(null),
          recordAll: () => Effect.die('unexpected'),
          abandon: () => Effect.die('unexpected'),
        }),
        Effect.provideService(JevClient, { evaluate: () => Effect.die('unexpected') }),
        Effect.provideService(BaynFeatureFlagsService, {
          evaluateBoolean: (flagKey) => Effect.succeed(featureFlagValueFromSnapshot(defaultBaynFeatureFlags, flagKey)),
          snapshot: Effect.succeed(defaultBaynFeatureFlags),
        }),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(postResult).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    })
  })

  test('records V60 entry featureFlags across all true/false combinations and preserves sessionReentry in study reproduction', () => {
    const fx = makeXenonFixture({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')!
    const rangeEndMs = Date.parse(fx.snapshot.manifest.rangeEndAt)
    const closedRoundTrips = [
      {
        symbol: enterOrder.symbol,
        side: enterOrder.side,
        netPnlMicros: '-1000000',
        closedAt: new Date(rangeEndMs - 5 * 60_000).toISOString(),
      },
    ]
    const combos: readonly BaynFeatureFlags[] = [
      { xenonTripleRisk: false, xenonObservedRanking: false },
      { xenonTripleRisk: true, xenonObservedRanking: false },
      { xenonTripleRisk: false, xenonObservedRanking: true },
      { xenonTripleRisk: true, xenonObservedRanking: true },
    ]
    for (const flags of combos) {
      const ev = makeV59DecisionEvidence(fx, { featureFlags: flags, sessionClosedRoundTrips: closedRoundTrips })
      const coldObs = JSON.parse(JSON.stringify(ev.evidence.observation))
      const coldPlan = JSON.parse(JSON.stringify(ev.evidence.batchPlan))
      if (hasEnabledBaynFeatureFlag(flags)) {
        expect(coldPlan.featureFlags).toEqual(formatRecordedEntryFeatureFlags(flags))
      } else {
        expect(coldPlan.featureFlags).toBeUndefined()
      }
      expect(coldPlan.sessionReentry?.sessionClosedRoundTrips).toEqual(closedRoundTrips)

      const study = Result.getOrThrow(reproduceJevStudyBatchEvidence(coldObs, coldPlan))
      expect(study._tag).toBe('CURRENT')
      if (study._tag !== 'CURRENT') throw new Error('Expected CURRENT study source')
      expect(study.plan.batchId).toBe(coldPlan.batchId)
      expect(study.recordedFeatureFlags).toEqual(
        hasEnabledBaynFeatureFlag(flags) ? formatRecordedEntryFeatureFlags(flags) : undefined,
      )
      expect(study.signalOptions?.sessionClosedRoundTrips).toEqual(closedRoundTrips)
      if (hasEnabledBaynFeatureFlag(flags)) {
        expect(study.signalOptions?.featureFlags).toEqual(flags)
        const flipped: BaynFeatureFlags = {
          xenonTripleRisk: !flags.xenonTripleRisk,
          xenonObservedRanking: flags.xenonObservedRanking,
        }
        expect(Result.isFailure(reproduceJevStudyBatchEvidence(coldObs, coldPlan, { featureFlags: flipped }))).toBe(
          true,
        )
      }

      // Admission verifier keeps strict explicit-flag and explicit-reentry checks.
      if (hasEnabledBaynFeatureFlag(flags)) {
        expect(
          Result.isFailure(
            reproduceJevTradingSignalBatchEvidence(coldObs, coldPlan, { sessionClosedRoundTrips: closedRoundTrips }),
          ),
        ).toBe(true)
        const target = Result.getOrThrow(
          decideJevEntry(ev.evidence, { featureFlags: flags, sessionClosedRoundTrips: closedRoundTrips }),
        )
        const coldTarget = JSON.parse(JSON.stringify(target))
        expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldTarget))).toBe(
          true,
        )
        const strippedBoth = { ...coldTarget }
        delete strippedBoth['featureFlags']
        delete strippedBoth['sessionClosedRoundTrips']
        expect(
          Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(strippedBoth)),
        ).toBe(true)
      }
    }
  })

  test('reproduces historical pre-PR V60 plan without plan.featureFlags when given recorded flags, while preserving reentry and rejecting corrupt options', () => {
    const fx = makeXenonFixture({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((order) => order.action === 'ENTER')!
    const rangeEndMs = Date.parse(fx.snapshot.manifest.rangeEndAt)
    const closedRoundTrips = [
      {
        symbol: enterOrder.symbol,
        side: enterOrder.side,
        netPnlMicros: '-2000000',
        closedAt: new Date(rangeEndMs - 10 * 60_000).toISOString(),
      },
    ]
    const recordedFlags: BaynFeatureFlags = { xenonTripleRisk: true, xenonObservedRanking: true }
    const ev = makeV59DecisionEvidence(fx, {
      featureFlags: recordedFlags,
      sessionClosedRoundTrips: closedRoundTrips,
    })
    const { batchId: _id, featureFlags: _omitFlags, ...legacyMaterial } = ev.evidence.batchPlan
    const legacyPlan = Result.getOrThrow(makeJevBatchPlan(legacyMaterial))
    expect(legacyPlan.featureFlags).toBeUndefined()
    expect(legacyPlan.sessionReentry?.sessionClosedRoundTrips).toEqual(closedRoundTrips)
    const coldObs = JSON.parse(JSON.stringify(ev.evidence.observation))
    const coldLegacyPlan = JSON.parse(JSON.stringify(legacyPlan))

    // Without recorded flags, study reproduction fails closed.
    expect(Result.isFailure(reproduceJevStudyBatchEvidence(coldObs, coldLegacyPlan))).toBe(true)
    // Direct admission verifier with flags only still refuses to borrow sessionClosedRoundTrips.
    expect(
      Result.isFailure(
        reproduceJevTradingSignalBatchEvidence(coldObs, coldLegacyPlan, { featureFlags: recordedFlags }),
      ),
    ).toBe(true)
    // Study reproduction accepts both snapshot and v3 recorded flags and preserves sessionReentry.
    const fromSnapshot = Result.getOrThrow(
      reproduceJevStudyBatchEvidence(coldObs, coldLegacyPlan, { featureFlags: recordedFlags }),
    )
    const fromRecorded = Result.getOrThrow(
      reproduceJevStudyBatchEvidence(coldObs, coldLegacyPlan, {
        featureFlags: formatRecordedEntryFeatureFlags(recordedFlags),
      }),
    )
    expect(fromSnapshot._tag === 'CURRENT' && fromSnapshot.signalOptions?.sessionClosedRoundTrips).toEqual(
      closedRoundTrips,
    )
    expect(fromRecorded._tag === 'CURRENT' && fromRecorded.recordedFeatureFlags).toEqual(
      formatRecordedEntryFeatureFlags(recordedFlags),
    )

    // prepareSignalStudyBatch accepts both new plans (no explicit featureFlags) and historical plans (with featureFlags).
    const studyFx = makeXenonFixture({ minute: 1, requireBenchmark: true, trending: false })
    const studyRangeEndMs = Date.parse(studyFx.snapshot.manifest.rangeEndAt)
    const studyTrips = [
      {
        symbol: 'TSLA',
        side: 'LONG' as const,
        netPnlMicros: '-1000000',
        closedAt: new Date(studyRangeEndMs - 30_000).toISOString(),
      },
    ]
    const studyFlags: BaynFeatureFlags = { xenonTripleRisk: true, xenonObservedRanking: false }
    const studyEv = makeV59DecisionEvidence(studyFx, {
      featureFlags: studyFlags,
      sessionClosedRoundTrips: studyTrips,
    })
    const { decidedAt: _d1, ...newSaved } = studyEv.evidence
    const newScreen = Result.getOrThrow(prepareSignalStudyBatch(JSON.parse(JSON.stringify(newSaved))))
    expect(newScreen.plan.batchId).toBe(studyEv.evidence.batchPlan.batchId)
    expect(newScreen.modelStatus).toBe('AVAILABLE')
    expect(newScreen.selected[SignalScreenRule.Jev]).toBe('SMH')
    const { batchId: _studyId, featureFlags: _studyFlagsOmit, ...studyLegacyMaterial } = studyEv.evidence.batchPlan
    const studyLegacyPlan = Result.getOrThrow(makeJevBatchPlan(studyLegacyMaterial))
    const legacySaved = {
      observation: JSON.parse(JSON.stringify(studyEv.evidence.observation)),
      batchPlan: JSON.parse(JSON.stringify(studyLegacyPlan)),
      batchResult: null,
      featureFlags: formatRecordedEntryFeatureFlags(studyFlags),
    }
    const legacyScreen = Result.getOrThrow(prepareSignalStudyBatch(legacySaved))
    expect(legacyScreen.plan.batchId).toBe(studyLegacyPlan.batchId)

    // Corrupt options, mismatched hashes, and empty/all-excluded V60 batches.
    expect(
      Result.isFailure(
        reproduceJevStudyBatchEvidence(coldObs, coldLegacyPlan, {
          featureFlags: { xenonTripleRisk: 'true', xenonObservedRanking: true } as unknown as BaynFeatureFlags,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        reproduceJevStudyBatchEvidence(
          coldObs,
          { ...coldLegacyPlan, batchId: '0'.repeat(64) },
          {
            featureFlags: recordedFlags,
          },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        prepareSignalStudyBatch({
          ...legacySaved,
          featureFlags: {
            ...formatRecordedEntryFeatureFlags(studyFlags),
            schemaVersion: 'bayn.jev-entry-feature-flags.v2',
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        prepareSignalStudyBatch({
          ...JSON.parse(JSON.stringify(newSaved)),
          featureFlags: formatRecordedEntryFeatureFlags({ xenonTripleRisk: false, xenonObservedRanking: true }),
        }),
      ),
    ).toBe(true)

    const allExcluded = makeV59DecisionEvidence(fx, {
      featureFlags: recordedFlags,
      sessionClosedRoundTrips: fx.snapshot.manifest.candidateSymbols!.flatMap((symbol) => [
        {
          symbol,
          side: 'LONG' as const,
          netPnlMicros: '-1000000',
          closedAt: new Date(rangeEndMs - 5 * 60_000).toISOString(),
        },
        {
          symbol,
          side: 'SHORT' as const,
          netPnlMicros: '-1000000',
          closedAt: new Date(rangeEndMs - 5 * 60_000).toISOString(),
        },
      ]),
    })
    expect(allExcluded.batchPlan.candidates.every((c) => c.status === JevCandidatePlanStatus.Excluded)).toBe(true)
    expect(
      Result.getOrThrow(
        reproduceJevStudyBatchEvidence(
          JSON.parse(JSON.stringify(allExcluded.evidence.observation)),
          JSON.parse(JSON.stringify(allExcluded.evidence.batchPlan)),
        ),
      ).plan.batchId,
    ).toBe(allExcluded.batchPlan.batchId)
  })
})

import { expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'

import { makeRuntimeProvenanceResult } from '../contracts'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { makeIntradayCycleDraft, selectIntradayExecutionSession } from '../cycle/runner/calendar-decisions'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { MarketKind } from '../instruments'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { nextEntryWindowReadiness, nextJevEntryWindowDueAt } from '../observe-composition/entry-window'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { makeJevStrategyRuntime, supportsConcurrentDisjointPositions } from '../strategy'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { verifyJevBatchAdmission } from './batch-admission.test-support'
import { candleProjection } from './chart-projection'
import { buildChartJevRequest } from './chart-questions'
import { makeCompositeEntryJudgmentRequest } from './composite-questions'
import { compositeEvidenceVersion, compositeQuestionNames } from './composite-scoring'
import { decodeJevResponse, type JevResponse } from './contract'
import { decideJevEntry, selectJevEntryCandidatesFromSupported } from './decision'
import { deriveEntryHandoffDisposition } from './entry-inference'
import { decodeEntryHandoff } from './entry-inference-evidence'
import {
  entryCompletionFixture,
  entryEvaluationRequestFixture,
  fixtureEntryAnswers,
} from './entry-inference.test-support'
import { makeNativeChartEvidence } from './chart-evidence'
import { jevEntryEconomics } from './entry-economics'
import { evaluateFundedSellSizing, maximumFundedBuyQuantities } from './entry-sizing'
import { ShortEntrySetup } from './short-entry'
import { hasRequiredRewardRiskRatio, makeEntryProposals, meetsMinimumProtectiveStopDistance } from './entry-proposals'
import { evaluateSupportedEntryProposals } from './entry-questions'
import { nativeJevFixture, jevObservationForSnapshot, nativeJevDecisionEvidence } from './native.test-support'
import { makeJevObservation } from './observation'
import { makeJevEntryQuery } from './observation-query'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV51Document,
  candidateJevProtocolV51Identity,
  candidateJevProtocolV52Document,
  candidateJevProtocolV52Identity,
  candidateJevProtocolV53Document,
  candidateJevProtocolV53Identity,
  candidateJevProtocolV54Document,
  candidateJevProtocolV54Identity,
  candidateJevProtocolV55Document,
  candidateJevProtocolV55Identity,
  candidateJevProtocolV56Document,
  candidateJevProtocolV56Identity,
  decodeJevProtocol,
  defaultJevProtocolDocument as protocol,
  retainedJevProtocolV46Document,
  retainedJevProtocolV49Document,
  retainedJevProtocolV47Document,
} from './protocol'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { compileJevEntry, jevObservationQuery, jevPricingQuery } from './runtime'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { makeShortEntryProposals, mayHaveFundableShortSource } from './short-entry'
import { obstructionFixture } from './target-obstruction.test-support'
import { makeJevTradingSignalBatch } from './trading-signals'
import {
  bePolicyForProtocol,
  equityAlphaFilterPolicyForProtocol,
  equityMacroContext,
  equityRiskParityMode,
  executionRiskParityMode,
  flowExhaustionGatePolicyForProtocol,
  intradayRegimePolicyForProtocol,
  probabilityCalibrationPolicyForProtocol,
  protectiveStopLimitSlippageBps,
  rewardRiskStopLimitSlippageBps,
  targetExtensionMultiplierBpsForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
  v47RiskParityPolicy,
  v51CandidateSymbols,
  v51EntryCutoffMinutesBeforeClose,
  v51EquityPolicyHash,
  v51IntradayExecutionModel,
  v51ProtectiveStopLimitSlippageBps,
  v52Be20Policy,
  v52CandidateSymbols,
  v52EntryCutoffMinutesBeforeClose,
  v52EquityPolicyHash,
  v52IntradayExecutionModel,
  v52MaximumGrossWeight,
  v52MaximumPositions,
  v52MaximumSymbolWeight,
  v52PortfolioRiskPolicy,
  v52RiskParityPolicy,
  v52TargetExtensionMultiplierBps,
  v52TradeAnchoredEntryPolicy,
  v53EntryCutoffMinutesBeforeClose,
  v53EntryMaxMinutesFromOpen,
  v53EquityPolicyHash,
  v53IntradayExecutionModel,
  v53MaximumGrossWeight,
  v53MaximumPositions,
  v53MaximumSymbolWeight,
  v53PortfolioRiskPolicy,
  v53RiskParityPolicy,
  v54EquityPolicyHash,
  v54MaximumGrossWeight,
  v54MaximumPositions,
  v54MaximumSymbolWeight,
  v54PortfolioRiskPolicy,
  v54RiskParityPolicy,
  v55EquityPolicyHash,
  v55ExecutionRiskParityPolicy,
  v55HorizonMinutes,
  v55MaximumGrossWeight,
  v55MaximumHoldingMinutes,
  v55MaximumPositions,
  v55MaximumSymbolWeight,
  v55UnchokedExitPolicy,
  v56AdaptiveStopCollarPolicy,
  v56DecisionDelaySeconds,
  v56EquityPolicyHash,
  v56ExecutionRiskParityPolicy,
  v56HftOfiGatePolicy,
  v56HorizonMinutes,
  v56MaximumGrossWeight,
  v56MaximumHoldingMinutes,
  v56MaximumPositions,
  v56MaximumSymbolWeight,
  v56PortfolioRiskPolicy,
  v56RiskParityPolicy,
  adaptiveStopCollarPolicyForProtocol,
  hftOfiGatePolicyForProtocol,
  jevEquityEntryCutoffMs,
  portfolioRiskPolicyForProtocol,
  MacroContextSchema,
} from './v47-equity-policy'

const hash = (x: unknown) => Result.getOrThrow(canonicalHashV1Result(x))
const funding = {
  bidMicros: '100000000',
  askMicros: '100020000',
  capitalMicros: '100000000000',
  cryptoFeeTier: null,
  displayedBidQuantityAtoms: '250000000000',
}
const macro = Result.getOrThrow(equityMacroContext([], '2026-11-24T15:00:00.000Z'))

const judgment = (short: boolean, condition: 'PRESENT' | 'ABSENT' | 'UNKNOWN') => {
  const { chart, assessments, proposal } = obstructionFixture(short, condition === 'PRESENT' ? [103, 103] : [103, 104])
  const prepared = Result.getOrThrow(
    makeCompositeEntryJudgmentRequest({
      model: protocol.model,
      chart,
      assessments,
      proposals: [proposal],
      funding,
      macro,
      expectedBarCount: condition === 'UNKNOWN' ? 8 : 7,
    }),
  )
  if (prepared === null) throw new Error('Missing composite judgment')
  const { request } = prepared
  const evaluate = (
    setup: number,
    stop: number,
    weak = false,
    version: typeof protocol | typeof retainedJevProtocolV47Document = protocol,
    verifiedRequest = request,
  ) => {
    const names = compositeQuestionNames(proposal.source.setup)
    const answers: Record<string, JevResponse['answers'][string]> = fixtureEntryAnswers(request, (name) =>
      name === names.setup ? setup : stop,
    )
    if (weak)
      for (const [key, answer] of Object.entries(answers)) {
        if (answer.type === 'score')
          answers[key] = { ...answer, score: 0, probabilities: { 0: 1, 1: 0, 2: 0, 3: 0, 4: 0 } }
        if (answer.type === 'choice')
          answers[key] = {
            ...answer,
            choice: 'exhaustion_reversal',
            probabilities: { exhaustion_reversal: 1, range_breakout: 0, choppy_range: 0, clean_trend_continuation: 0 },
          }
      }
    const response = Result.getOrThrow(
      decodeJevResponse(request, { model: request.model, answers, usage: { input_tokens: 200, output_tokens: 0 } }),
    )
    return Result.getOrThrow(
      evaluateSupportedEntryProposals({ proposals: [proposal], response, verifiedRequest, protocol: version }),
    )
  }
  return { chart, proposal, request, evaluate }
}

test('v50 cannot regain the continuous market, admit a mismatched policy, or amplify a tailwind', () => {
  expect(protocol.marketProfiles.map((m) => m.feed)).toEqual(['iex'])
  expect(protocol.universe.includes('SPY')).toBe(true)
  expect(protocol.candidateSymbols.some((s) => s.includes('/') || String(s) === 'SPY')).toBe(false)
  const retained = retainedJevProtocolV46Document
  for (const doc of [
    { ...protocol, marketProfiles: retained.marketProfiles, universe: retained.universe },
    { ...protocol, candidateSymbols: ['BTC/USD'] },
    { ...protocol, entryQuestionPolicyHash: retained.entryQuestionPolicyHash },
    { ...protocol, equityPolicyHash: undefined },
    { ...protocol, entryQuestionPolicyHash: retainedJevProtocolV47Document.entryQuestionPolicyHash },
    { ...retainedJevProtocolV47Document, entryQuestionPolicyHash: protocol.entryQuestionPolicyHash },
    { ...protocol, maximumGrossWeight: 0.21 },
    { ...protocol, horizonMinutes: 46, maximumHoldingMinutes: 46 },
    { ...retained, equityPolicyHash: protocol.equityPolicyHash },
  ])
    expect(Result.isFailure(decodeJevProtocol(doc))).toBe(true)
  expect(Schema.is(MacroContextSchema)(macro)).toBe(true)
  expect(Schema.is(MacroContextSchema)({ ...macro, long: { ...macro.long, multiplierBps: 5000 } })).toBe(false)
  expect(Schema.is(MacroContextSchema)({ ...macro, short: { regime: 'MILD_TAILWIND', multiplierBps: 10000 } })).toBe(
    false,
  )
})

for (const short of [false, true]) {
  const side = short ? 'SHORT' : 'LONG'
  test(
    side + ' image stages expose only a single PNG reference and semantic evidence, not raw candles or receipts',
    () => {
      const { chart, proposal, request } = judgment(short, 'ABSENT')
      const visual = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding })).request
      const alias = 'bayn_chart_image_' + chart.pngHash
      expect(visual.assets).toEqual(request.assets)
      for (const stage of [visual, request]) {
        expect(Object.keys(stage.assets ?? {})).toEqual([alias])
        const state = JSON.stringify(stage.state)
        expect(state.split(alias)).toHaveLength(2)
        expect(state.replace(alias, '')).not.toMatch(/barsHash|pngHash|[a-f0-9]{64}|Micros|Atoms|bars1m|[0-9]{8}/)
      }
      expect(request.state).toMatchObject({
        schemaVersion: compositeEvidenceVersion,
        proposals: {
          [proposal.source.setup]: {
            positionSide: side,
            macroLeadLagRegime: 'BENCHMARK_UNAVAILABLE',
            deterministicTargetObstruction: 'ABSENT',
            microstructureBuckets: { quoteSpread: 'TIGHT', bidDepthCoverage: 'FULL', structureLocation: 'INSIDE' },
          },
        },
      })
      expect(Object.keys(request.questions).some((name) => name.endsWith('_target_obstructed'))).toBe(false)
      expect(
        Object.values(request.questions)
          .map((q) => q.type)
          .toSorted(),
      ).toEqual(['choice', 'noul', 'noul', 'score', 'score', 'score'])
    },
  )
  test(side + ' keeps the v46 stop floor, reward/risk boundaries and same-side cooldown', () => {
    const direction = short ? 'short' : 'long'
    const stopAdmitted = (distance: bigint) =>
      meetsMinimumProtectiveStopDistance({
        protocol,
        side: direction,
        referenceMicros: 100_000_000n,
        stopPriceMicros: 100_000_000n + (short ? distance : -distance),
      })
    expect(stopAdmitted(149_999n)).toBe(false)
    expect(stopAdmitted(150_000n)).toBe(true)
    expect(
      [2499n, 2500n, 4999n, 5000n].map((gain) =>
        hasRequiredRewardRiskRatio(protocol, MarketKind.Equity, gain, 10_000n, direction),
      ),
    ).toEqual([true, false, false, true])
    const stopped = [{ symbol: 'AAPL', side, stoppedAt: '2026-12-11T15:20:00.000Z' }] as const
    const inside = postStopCooldownWindowForProtocol(protocol, '2026-12-11T15:34:59.999Z')
    const expired = postStopCooldownWindowForProtocol(protocol, '2026-12-11T15:35:00.000Z')
    expect(isSideInPostStopCooldown(stopped, 'AAPL', side, inside)).toBe(true)
    expect(isSideInPostStopCooldown(stopped, 'AAPL', short ? 'LONG' : 'SHORT', inside)).toBe(false)
    expect(isSideInPostStopCooldown(stopped, 'AAPL', side, expired)).toBe(false)
    expect(isSideInPostStopCooldown([{ symbol: 'AAPL', side }], 'AAPL', side, expired)).toBe(true)
  })
  test(side + ' v50 admits a jointly confirmed setup only with an intact protective stop', () => {
    const { evaluate, request, proposal } = judgment(short, 'ABSENT')
    expect(evaluate(0.8, 0.6).supported).toHaveLength(1)
    expect(evaluate(0.8, 0.599999).supported).toHaveLength(0)
    expect(evaluate(0.699999, 1).supported).toHaveLength(0)
    expect(evaluate(1, 0.5).supported).toHaveLength(0)
    expect(evaluate(0.7, 0.7, true).supported[0]?.compositeRank).toBe(5_600_000n)
    expect(evaluate(0.8, 0.6).supported[0]?.structuralSupport).toBe(0.6)
    expect(judgment(short, 'PRESENT').evaluate(0.8, 0.6).supported).toHaveLength(0)
    expect(judgment(short, 'UNKNOWN').evaluate(0.8, 0.6).supported).toHaveLength(0)
    const withFacts = (facts: Record<string, boolean>) => ({
      ...request,
      state: {
        schemaVersion: compositeEvidenceVersion,
        proposals: {
          [proposal.source.setup]: { deterministicTargetObstruction: 'ABSENT', ...facts },
        },
      },
    })
    for (const facts of [
      { stopBeyondStructure: false, stopTouchedSinceStructure: false },
      { stopBeyondStructure: true, stopTouchedSinceStructure: true },
    ])
      expect(evaluate(1, 1, false, protocol, withFacts(facts)).supported).toHaveLength(0)
    expect(() => evaluate(1, 1, false, protocol, withFacts({}))).toThrow()
  })
  test(side + ' v47 preserves both structural gates and never vetoes a supported clear setup based on quality', () => {
    const original = judgment(short, 'ABSENT')
    const evaluate = (setup: number, stop: number, weak = false) =>
      original.evaluate(setup, stop, weak, retainedJevProtocolV47Document)
    expect(evaluate(0.699999, 1).supported).toHaveLength(0)
    expect(evaluate(1, 0.699999).supported).toHaveLength(0)
    expect(evaluate(0.7, 0.7, true).supported[0]?.compositeRank).toBe(5_600_000n)
    expect(evaluate(1, 1).supported[0]?.compositeRank).toBe(24_000_000n)
    expect(judgment(short, 'PRESENT').evaluate(1, 1, false, retainedJevProtocolV47Document)).toMatchObject({
      supported: [],
      rejections: [{ reason: 'OBJECTIVE_OBSTRUCTED' }],
    })
    expect(judgment(short, 'UNKNOWN').evaluate(1, 1, false, retainedJevProtocolV47Document)).toMatchObject({
      supported: [],
      rejections: [{ reason: 'JUDGMENT_UNCERTAIN' }],
    })
  })
}

test('composite ranking wins independently of gain/loss or iteration order and selects at most one setup per symbol', () => {
  const weaker = {
    symbol: 'META',
    proposalId: '1',
    structuralSupport: 1,
    compositeRank: 12_000_000n,
    modeledGainMicros: 1_000_000n,
    modeledLossMicros: 1n,
  }
  const stronger = {
    symbol: 'MSFT',
    proposalId: '2',
    structuralSupport: 0.7,
    compositeRank: 17_000_000n,
    modeledGainMicros: 1n,
    modeledLossMicros: 100_000n,
  }
  const candidates = [weaker, stronger, { ...stronger, proposalId: '3' }]
  for (const items of [candidates, candidates.toReversed()]) {
    expect(selectJevEntryCandidatesFromSupported(items, 2)).toEqual([stronger, weaker])
  }
})

test('replay rejects a rehashed handoff that substitutes the deterministic gate', () => {
  const source = entryEvaluationRequestFixture()
  const { handoff } = entryCompletionFixture(source)
  const { disposition } = handoff
  if (disposition.status !== 'READY') throw new Error('Missing dependent request')
  const input = { ...source, input: source.request }
  expect(Result.isSuccess(decodeEntryHandoff(input, handoff))).toBe(true)
  const { handoffHash: _prior, ...material } = handoff
  for (const [before, after] of [
    ['"ABSENT"', '"PRESENT"'],
    ['"stopBeyondStructure":true', '"stopBeyondStructure":false'],
    ['"stopTouchedSinceStructure":false', '"stopTouchedSinceStructure":true'],
  ] as const) {
    const state = JSON.stringify(disposition.jevRequest.state)
    expect(state).toContain(before)
    const jevRequest = { ...disposition.jevRequest, state: JSON.parse(state.replace(before, after)) }
    const changed = { ...material, disposition: { ...disposition, jevRequest, jevRequestHash: hash(jevRequest) } }
    expect(Result.isFailure(decodeEntryHandoff(input, { ...changed, handoffHash: hash(changed) }))).toBe(true)
  }
})

test('short funding applies the headwind once, then gates displayed bid coverage at exactly 90%', () => {
  const { chart, assessments } = obstructionFixture(true, [103, 104])
  const budget = (depth: bigint, multiplierBps: number) =>
    Result.getOrThrow(
      makeShortEntryProposals({
        chart,
        assessments,
        protocol,
        bidMicros: BigInt(funding.bidMicros),
        askMicros: BigInt(funding.askMicros),
        capitalMicros: funding.capitalMicros,
        displayedBidQuantityAtoms: depth,
        sizingMode: equityRiskParityMode(protocol, {
          multiplierBps,
          regime: multiplierBps === 5000 ? 'STRONG_HEADWIND' : 'NEUTRAL',
        }),
      }),
    )[0]?.funding
  const neutral = budget(250n * quantityScale, 10000)
  if (!neutral) throw new Error('Missing short proposal')
  const half = (BigInt(neutral.maximumQuantityAtoms) / (2n * quantityScale)) * quantityScale
  const required = (half * 9n) / 10n
  expect(budget(required, 5000)?.maximumQuantityAtoms).toBe(half.toString())
  expect(budget(required - 1n, 5000)).toBeUndefined()
  expect(budget(required, 10000)).toBeUndefined()
})

for (const [bps, regime, shares] of [
  [-15, 'STRONG_HEADWIND', 28],
  [-10, 'MILD_HEADWIND', 42],
  [-5, 'NEUTRAL', 56],
  [10, 'MILD_TAILWIND', 56],
  [15, 'STRONG_TAILWIND', 56],
  [null, 'BENCHMARK_UNAVAILABLE', 56],
  ['stale', 'BENCHMARK_UNAVAILABLE', 56],
] as const)
  test(
    'v50 reproduces causal SPY ' + bps + ' through chart, judgment, target and executable quantity',
    () => {
      const source = nativeJevFixture()
      const { snapshot } = source
      const q = makeJevEntryQuery({
        protocol: source.protocol,
        calendar: source.query.calendar,
        sessionDate: source.query.sessionDate,
        observedAtMs: Date.parse(source.query.observedAt),
        candidates: ['AAPL'],
      })
      const end = Date.parse(q.rangeEndAt)
      const raw = {
        bars: snapshot.bars
          .filter(
            (b) => b.symbol !== 'SPY' || (bps !== null && (bps !== 'stale' || Date.parse(b.eventAt) < end - 180000)),
          )
          .map((b) =>
            b.symbol !== 'SPY'
              ? b
              : { ...b, close: Date.parse(b.eventAt) === end - 60000 ? 100 + Number(bps) / 100 : 100 },
          ),
        quotes: snapshot.quotes.filter((b) => b.symbol !== 'SPY'),
        trades: snapshot.trades.filter((b) => b.symbol !== 'SPY'),
      }
      const { snapshot: cut } = streamingFixtureFromRaw(raw, q)
      const observation = Result.getOrThrow(jevObservationForSnapshot(cut))
      const evidence = nativeJevDecisionEvidence({ observation, protocol: source.protocol })
      const candidate = evidence.batchResult.candidates[0]
      if (candidate?.status !== 'RESOLVED' || candidate.receipt?.outcome.status !== 'COMPLETED')
        throw new Error('Missing judgment')
      const { disposition } = candidate.receipt.outcome.completion.handoff
      if (disposition.status !== 'READY' || !('evaluation' in disposition)) throw new Error('Missing proposal')
      expect(disposition.jevRequest.state).toMatchObject({
        proposals: { SUPPORT_RECOVERY: { macroLeadLagRegime: regime } },
      })
      const quantity = (BigInt(shares) * quantityScale).toString()
      expect(disposition.evaluation.proposals[0]?.funding.maximumQuantityAtoms).toBe(quantity)
      const target = Result.getOrThrow(decideJevEntry(evidence))
      expect(target.selectedSymbols).toEqual(['AAPL'])
      expect(target.targetWeights['AAPL']).toBeLessThanOrEqual(0.2)
      expect(target.exitPolicy.plans['AAPL']?.levels.maximumHoldingMinutes).toBe(45)
      const compiled = Result.getOrThrow(compileJevEntry(target, cut, cut))
      expect(compiled.maximumBuyQuantityAtoms['AAPL']).toBe(quantity)
      expect(compiled.riskParityDecisions?.['AAPL']).toMatchObject({
        policyHash: hash(v47RiskParityPolicy),
        riskBudgetMicros: '180018000',
        effectiveStopGuard: { admitted: true },
      })
    },
    30_000,
  )

test('v50 keeps IEX trade anchoring for a 40-share print and a wide quote at the inclusive ten-second boundary', () => {
  const { snapshot, query, protocol: compiled } = nativeJevFixture()
  const q = makeJevEntryQuery({
    protocol: compiled,
    calendar: query.calendar,
    sessionDate: query.sessionDate,
    observedAtMs: Date.parse(query.observedAt),
    candidates: ['AAPL'],
  })
  const source = (ageMs: number) => {
    const eventAt = new Date(Date.parse(q.observedAt) - ageMs).toISOString()
    const bars = snapshot.bars
      .filter((bar) => bar.symbol === 'AAPL')
      .map((bar) =>
        Date.parse(bar.eventAt) === Date.parse(q.rangeEndAt) - 60_000 ? { ...bar, high: 102, close: 102 } : bar,
      )
    const quotes = snapshot.quotes
      .filter((quote) => quote.symbol === 'AAPL')
      .map((quote) => ({
        ...quote,
        bidPrice: 101.88,
        askPrice: 102.12,
        eventAt,
        ingestedAt: eventAt,
      }))
    const trades = snapshot.trades
      .filter((trade) => trade.symbol === 'AAPL')
      .map((trade) => ({
        ...trade,
        eventAt,
        ingestedAt: eventAt,
        size: 40,
      }))
    return streamingFixtureFromRaw({ bars, quotes, trades }, q).snapshot
  }
  const cut = source(10_000)
  const observation = Result.getOrThrow(jevObservationForSnapshot(cut))
  const evidence = nativeJevDecisionEvidence({ observation, protocol: compiled })
  const target = Result.getOrThrow(decideJevEntry(evidence))
  expect(target.selectedSymbols).toEqual(['AAPL'])
  const plan = Result.getOrThrow(compileJevEntry(target, cut, cut))
  expect(plan.tradeAnchoredDecisions?.['AAPL']).toMatchObject({
    admitted: true,
    anchorPriceMicros: '102000000',
    entryLimitPriceMicros: '102060000',
    recoveredFromWideIexSpread: true,
  })
  expect(() => source(10_001)).toThrow('No candidate has complete raw data')
}, 30_000)

test('v50 spends no inference slots before the fifth bar and rearms on the next complete window', async () => {
  const warmup = nativeJevFixture(undefined, '2026-09-04T13:34:02.000Z')
  const evidence = nativeJevDecisionEvidence(warmup)
  const { plan, preparedPlan } = Result.getOrThrow(verifyJevBatchAdmission(evidence.batchPlan, evidence.observation))
  expect(plan.candidates).toHaveLength(protocol.candidateSymbols.length)
  expect(preparedPlan.requests.filter(Boolean)).toHaveLength(0)
  for (const candidate of plan.candidates)
    expect(candidate).toMatchObject({ status: 'EXCLUDED', reason: 'incomplete-obstruction-window' })
  expect(Result.getOrThrow(decideJevEntry(evidence)).selectedSymbols).toEqual([])

  const due = await Effect.runPromise(
    nextJevEntryWindowDueAt(plan.cycleId, warmup.protocol).pipe(
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.die('unexpected observation write'),
        latestJevWindowEnd: () => Effect.succeed(Option.some(evidence.observation.manifest.rangeEndAt)),
      }),
    ),
  )
  expect(Option.getOrThrow(due)).toBe('2026-09-04T13:35:02.000Z')
  const ready = nativeJevDecisionEvidence(nativeJevFixture(undefined, Option.getOrThrow(due)))
  expect(ready.batchPlan.cycleId).toBe(plan.cycleId)
  expect(Result.getOrThrow(decideJevEntry(ready)).selectedSymbols).toEqual(['AAPL'])
})

test('a missing interior minute excludes only that v50 symbol and leaves the v46 batch unchanged', () => {
  for (const doc of [protocol, retainedJevProtocolV46Document]) {
    const source = nativeJevFixture(undefined, undefined, undefined, { ...doc, candidateSymbols: ['AAPL', 'AMZN'] })
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...source.snapshot,
        bars: source.snapshot.bars.filter((bar) => bar.symbol !== 'AAPL' || bar.eventAt !== '2026-09-04T14:25:00.000Z'),
      },
      source.query,
    )
    const observation = Result.getOrThrow(jevObservationForSnapshot(snapshot, doc))
    const evidence = nativeJevDecisionEvidence({ observation, protocol: source.protocol })
    const { preparedPlan } = Result.getOrThrow(verifyJevBatchAdmission(evidence.batchPlan, evidence.observation))
    expect(preparedPlan.requests.map(Boolean)).toEqual([doc !== protocol, true])
    if (doc === protocol) {
      expect(evidence.batchPlan.candidates[0]).toMatchObject({
        symbol: 'AAPL',
        status: 'EXCLUDED',
        reason: 'incomplete-obstruction-window',
      })
      expect(Result.getOrThrow(decideJevEntry(evidence)).selectedSymbols).toEqual(['AMZN'])
    }
  }
})

test('v51 enforces decoupled 5bp R:R with 0.05R micro-floor + [0.25, 0.50) dead-zone, 60m pre-close cutoff, 20bp broker stop-limit collar, and MU exclusion without altering v49/v50 hashes', () => {
  const decodedV51 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV51Document))
  expect(decodedV51.schemaVersion).toBe('bayn.jev.protocol.v51')
  expect(decodedV51.entryCutoffMinutesBeforeClose).toBe(v51EntryCutoffMinutesBeforeClose)
  expect(decodedV51.entryCutoffMinutesBeforeClose).toBe(60)
  expect(decodedV51.model).toBe('jev-1.16.0')
  expect(protocol.entryCutoffMinutesBeforeClose).toBe(5)
  expect(protocol.candidateSymbols).toContain('MU')
  expect(decodedV51.maximumEntryLimitSlippageBps).toBe(5)
  expect(protectiveStopLimitSlippageBps(decodedV51)).toBe(v51ProtectiveStopLimitSlippageBps)
  expect(protectiveStopLimitSlippageBps(protocol)).toBe(5)
  expect(rewardRiskStopLimitSlippageBps(decodedV51)).toBe(5)
  expect(rewardRiskStopLimitSlippageBps(protocol)).toBe(5)
  expect(decodedV51.equityPolicyHash).toBe(v51EquityPolicyHash)
  expect(decodedV51.executionModel).toEqual(v51IntradayExecutionModel)
  expect(decodedV51.executionModel.order.submissionCutoffBeforeCloseMs).toBe(60 * 60_000)
  expect(decodedV51.candidateSymbols).toEqual(v51CandidateSymbols)
  expect(decodedV51.candidateSymbols.includes('MU')).toBe(false)
  expect(candidateJevProtocolV51Identity.parameterHash).toBe(hash(candidateJevProtocolV51Document))

  expect(hash(protocol)).toBe('7006b277beb1dca2375ca148f63a7b146e6eb26e8591567a19952603e4d7baaa')
  expect(hash(retainedJevProtocolV49Document)).toBe('f798921adaf56442526402debbe3a72022e5f097d9c2af182b122f4b48f3ec94')
  for (const direction of ['long', 'short'] as const) {
    expect(
      [100n, 499n, 500n, 2499n, 2500n, 4999n, 5000n].map((gain) =>
        hasRequiredRewardRiskRatio(candidateJevProtocolV51Document, MarketKind.Equity, gain, 10_000n, direction),
      ),
    ).toEqual([false, false, true, true, false, false, true])
  }

  for (const invalid of [
    { ...candidateJevProtocolV51Document, entryCutoffMinutesBeforeClose: 5 as const },
    { ...candidateJevProtocolV51Document, executionModel: protocol.executionModel },
    { ...candidateJevProtocolV51Document, equityPolicyHash: protocol.equityPolicyHash },
    { ...candidateJevProtocolV51Document, candidateSymbols: protocol.candidateSymbols },
    { ...protocol, entryCutoffMinutesBeforeClose: 60 as const },
    { ...protocol, executionModel: v51IntradayExecutionModel },
    { ...protocol, equityPolicyHash: v51EquityPolicyHash },
  ]) {
    expect(Result.isFailure(decodeJevProtocol(invalid))).toBe(true)
  }

  const native = nativeJevFixture(JevPurpose.Entry)
  const calendar = native.snapshot.manifest.calendar
  const v51ExecutionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(decodedV51.executionModel))
  if (v51ExecutionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
    throw new Error('Expected v3 cycle execution policy')
  }
  const sessionDate = native.snapshot.manifest.sessionDate
  const session = calendar.sessions.find((entry) => entry.date === sessionDate)!
  const v51CutoffIso = new Date(Date.parse(session.closeAt) - 60 * 60_000).toISOString()
  const beforeCutoffIso = new Date(Date.parse(v51CutoffIso) - 1_000).toISOString()
  const postCutoffManageIso = new Date(Date.parse(v51CutoffIso) + 61_000).toISOString()
  expect(selectIntradayExecutionSession(calendar, v51ExecutionPolicy, beforeCutoffIso)?.date).toBe(sessionDate)
  expect(selectIntradayExecutionSession(calendar, v51ExecutionPolicy, v51CutoffIso)).toBeUndefined()

  const v51Draft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: native.draft.identity.qualificationRunId,
        strategyName: 'jev',
        strategyProtocolHash: candidateJevProtocolV51Identity.protocolHash,
        accountId: native.draft.identity.accountId,
        executionPolicy: v51ExecutionPolicy,
      },
      calendar,
      session,
      1,
    ),
  )
  expect(v51Draft.window.submissionCutoffAt).toBe(v51CutoffIso)
  expect(Result.isSuccess(jevObservationQuery(v51Draft, decodedV51, calendar, beforeCutoffIso, JevPurpose.Entry))).toBe(
    true,
  )
  expect(Result.isFailure(jevObservationQuery(v51Draft, decodedV51, calendar, v51CutoffIso, JevPurpose.Entry))).toBe(
    true,
  )
  expect(
    Result.isSuccess(
      jevPricingQuery(
        v51Draft,
        decodedV51,
        calendar,
        postCutoffManageIso,
        ['NVDA'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    ),
  ).toBe(true)

  const evaluateLongTarget = (targetHigh: number, targetProtocol = decodedV51) => {
    const bars = [101, 101, 101, 101, 101, targetHigh, 101].map((high, index) => {
      const minuteBeforeWindowEnd = 7 - index
      return {
        minuteBeforeWindowEnd,
        high,
        low: minuteBeforeWindowEnd === 7 ? 97 : 99,
        open: 100,
        close: 100,
        volume: 100,
      }
    })
    const chart = Result.getOrThrow(
      makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt: '2026-11-24T15:00:00.000Z', bars }),
    )
    const barId = (m: number) => chart.bars.find((b) => b.minuteBeforeWindowEnd === m)!.id
    const presence = { status: 'ASSESSED', probability: 0.9 } as const
    const absent = { status: 'NOT_IDENTIFIED' } as const
    const assessments = {
      schemaVersion: 'bayn.chart-assessments.v4' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: { presence, anchor: { ...presence, barId: barId(7) } },
      resistance: { presence, anchor: { ...presence, barId: barId(2) } },
      base: { presence: { ...presence, probability: 0.1 }, first: absent, last: absent },
    }
    const base = {
      chart,
      protocol: targetProtocol,
      bidMicros: 100_000_000n,
      askMicros: 100_020_000n,
      capitalMicros: '100000000000',
    }
    const economics = Result.getOrThrow(
      jevEntryEconomics({ ...base, feeAt: chart.windowEndAt, symbol: chart.symbol, cryptoFeeTier: null }),
    )!
    return Result.getOrThrow(makeEntryProposals({ ...base, assessments, economics })).proposals
  }

  // Micro-target (~0.02R < 0.05R): v50 admits, v51 rejects
  expect(evaluateLongTarget(100.18, protocol)).toHaveLength(1)
  expect(evaluateLongTarget(100.18, decodedV51)).toHaveLength(0)
  // Core [0.05R, 0.25R) winner (~0.055R): v51 admits and binds 20bp protective stop-limit ($96.80 vs v50 $96.95)
  expect(evaluateLongTarget(100.32, decodedV51)[0]?.stopLimitPriceMicros).toBe('96800000')
  expect(evaluateLongTarget(100.32, protocol)[0]?.stopLimitPriceMicros).toBe('96950000')
  // Decoupled 0.50R boundary ($101.75 -> ~5140 bps at 5bp ref, which would fall into [2500, 5000) if coupled to 20bp): v51 admits
  expect(evaluateLongTarget(101.75, decodedV51)[0]?.stopLimitPriceMicros).toBe('96800000')

  const evaluateShortTarget = (supportLow: number, targetProtocol = decodedV51) => {
    const bars = [100, 100, 100, 100, 100, 100, 100].map((_, index) => {
      const minuteBeforeWindowEnd = 7 - index
      return {
        minuteBeforeWindowEnd,
        high: minuteBeforeWindowEnd === 7 ? 103 : 101,
        low: minuteBeforeWindowEnd === 2 ? supportLow : 99.5,
        open: 100,
        close: 100,
        volume: 100,
      }
    })
    const chart = Result.getOrThrow(
      makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt: '2026-11-24T15:00:00.000Z', bars }),
    )
    const barId = (m: number) => chart.bars.find((b) => b.minuteBeforeWindowEnd === m)!.id
    const presence = { status: 'ASSESSED', probability: 0.9 } as const
    const absent = { status: 'NOT_IDENTIFIED' } as const
    return Result.getOrThrow(
      makeShortEntryProposals({
        chart,
        protocol: targetProtocol,
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros: '100000000000',
        displayedBidQuantityAtoms: 250_000_000_000n,
        assessments: {
          schemaVersion: 'bayn.chart-assessments.v4' as const,
          symbol: chart.symbol,
          windowEndAt: chart.windowEndAt,
          barsHash: chart.barsHash,
          pngHash: chart.pngHash,
          support: { presence, anchor: { ...presence, barId: barId(2) } },
          resistance: { presence, anchor: { ...presence, barId: barId(7) } },
          base: { presence: { ...presence, probability: 0.1 }, first: absent, last: absent },
        },
      }),
    )
  }

  expect(evaluateShortTarget(99.82, protocol)).toHaveLength(1)
  expect(evaluateShortTarget(99.82, decodedV51)).toHaveLength(0)
  expect(evaluateShortTarget(99.7, decodedV51)[0]?.stopLimitPriceMicros).toBe('103210000')
  expect(evaluateShortTarget(99.7, protocol)[0]?.stopLimitPriceMicros).toBe('103060000')
  expect(evaluateShortTarget(98.3, decodedV51)[0]?.stopLimitPriceMicros).toBe('103210000')
})

test('dormant reward-weighted composite ranking preserves strict weak ordering across all permutations with unscorable candidates', () => {
  const pair = [
    {
      symbol: 'AAPL',
      proposalId: 'aapl-low-rr',
      structuralSupport: 0.75,
      compositeRank: 18_000_000n,
      modeledGainMicros: 5_100n,
      modeledLossMicros: 10_000n,
    },
    {
      symbol: 'NVDA',
      proposalId: 'nvda-high-rr',
      structuralSupport: 0.75,
      compositeRank: 17_500_000n,
      modeledGainMicros: 16_700n,
      modeledLossMicros: 10_000n,
    },
  ] as const
  expect(selectJevEntryCandidatesFromSupported(pair, 1, false)[0]?.symbol).toBe('AAPL')
  expect(selectJevEntryCandidatesFromSupported(pair, 1, false, true)[0]?.symbol).toBe('NVDA')

  const a = {
    symbol: 'AAPL',
    proposalId: 'a-low-rr',
    structuralSupport: 0.75,
    compositeRank: 20_000_000n,
    modeledGainMicros: 5_100n,
    modeledLossMicros: 10_000n,
  }
  const b = {
    symbol: 'MSFT',
    proposalId: 'b-unscorable',
    structuralSupport: 0.75,
    compositeRank: 15_000_000n,
    modeledLossMicros: 10_000n,
  }
  const c = {
    symbol: 'NVDA',
    proposalId: 'c-high-rr',
    structuralSupport: 0.75,
    compositeRank: 12_000_000n,
    modeledGainMicros: 20_000n,
    modeledLossMicros: 10_000n,
  }
  const permutations = [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ] as const
  for (const permutation of permutations) {
    expect(selectJevEntryCandidatesFromSupported(permutation, 3, false, true).map(({ symbol }) => symbol)).toEqual([
      'NVDA',
      'AAPL',
      'MSFT',
    ])
  }
})

test('v51 keeps a valid 09:30-12:00 ET entry window on 210m early-close sessions under its 60m cutoff while v50 stays locked', () => {
  const decodedV51 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV51Document))
  const v51ExecutionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(decodedV51.executionModel))
  const v50ExecutionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(protocol.executionModel))
  if (
    v51ExecutionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3' ||
    v50ExecutionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3'
  ) {
    throw new Error('Expected v3 cycle execution policies')
  }
  const native = nativeJevFixture(JevPurpose.Entry)
  const earlyCloseSession = {
    date: '2026-11-27',
    openAt: '2026-11-27T14:30:00.000Z',
    closeAt: '2026-11-27T18:00:00.000Z',
  }
  const earlyCalendar = {
    ...native.snapshot.manifest.calendar,
    sessions: [earlyCloseSession],
    providerSessions: [
      {
        date: earlyCloseSession.date,
        regularOpenAt: earlyCloseSession.openAt,
        regularCloseAt: earlyCloseSession.closeAt,
        sessionOpenAt: earlyCloseSession.openAt,
        sessionCloseAt: earlyCloseSession.closeAt,
      },
    ],
  }
  const beforeCutoffEarlyIso = '2026-11-27T16:59:59.000Z'
  const cutoffEarlyIso = '2026-11-27T17:00:00.000Z'
  expect(selectIntradayExecutionSession(earlyCalendar, v51ExecutionPolicy, beforeCutoffEarlyIso)?.date).toBe(
    '2026-11-27',
  )
  expect(selectIntradayExecutionSession(earlyCalendar, v51ExecutionPolicy, cutoffEarlyIso)).toBeUndefined()
  const v51EarlyDraft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: native.draft.identity.qualificationRunId,
        strategyName: 'jev',
        strategyProtocolHash: candidateJevProtocolV51Identity.protocolHash,
        accountId: native.draft.identity.accountId,
        executionPolicy: v51ExecutionPolicy,
      },
      earlyCalendar,
      earlyCloseSession,
      1,
    ),
  )
  expect(v51EarlyDraft.window.submissionCutoffAt).toBe(cutoffEarlyIso)
  expect(
    Result.isSuccess(
      jevObservationQuery(v51EarlyDraft, decodedV51, earlyCalendar, beforeCutoffEarlyIso, JevPurpose.Entry),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(jevObservationQuery(v51EarlyDraft, decodedV51, earlyCalendar, cutoffEarlyIso, JevPurpose.Entry)),
  ).toBe(true)
  expect(selectIntradayExecutionSession(earlyCalendar, v50ExecutionPolicy, cutoffEarlyIso)?.date).toBe('2026-11-27')
  expect(hash(protocol)).toBe('7006b277beb1dca2375ca148f63a7b146e6eb26e8591567a19952603e4d7baaa')
  expect(
    Result.isSuccess(
      makeIntradayCycleDraft(
        {
          cycleBindingId: native.draft.identity.qualificationRunId,
          strategyName: 'jev',
          strategyProtocolHash: '3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a',
          accountId: native.draft.identity.accountId,
          executionPolicy: v50ExecutionPolicy,
        },
        earlyCalendar,
        earlyCloseSession,
        1,
      ),
    ),
  ).toBe(true)
})

test('v52 enforces 4-slot concurrent disjoint cycles, 17 streaming candidates (MU retained), BE20, 25bp drift IEX stub recovery, 12:00 ET cutoff, 45bp/50%/150% sizing, 1.5x target extension, generalized >=10bp target + >=75bp wide-stop >=0.50R filter, reward-weighted ranking, and 20bp stop collar without altering v49/v50/v51 hashes', () => {
  const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  const decodedV51 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV51Document))
  expect(decodedV52.schemaVersion).toBe('bayn.jev.protocol.v52')
  expect(decodedV52.entryCutoffMinutesBeforeClose).toBe(v52EntryCutoffMinutesBeforeClose)
  expect(decodedV52.entryCutoffMinutesBeforeClose).toBe(240)
  expect(decodedV52.maximumPositions).toBe(v52MaximumPositions)
  expect(decodedV52.maximumPositions).toBe(4)
  expect(decodedV52.maximumGrossWeight).toBe(v52MaximumGrossWeight)
  expect(decodedV52.maximumGrossWeight).toBe(1.5)
  expect(decodedV52.maximumSymbolWeight).toBe(v52MaximumSymbolWeight)
  expect(decodedV52.maximumSymbolWeight).toBe(0.5)
  expect(targetExtensionMultiplierBpsForProtocol(decodedV52)).toBe(v52TargetExtensionMultiplierBps)
  expect(targetExtensionMultiplierBpsForProtocol(decodedV52)).toBe(15_000)
  expect(targetExtensionMultiplierBpsForProtocol(decodedV51)).toBe(10_000)
  expect(targetExtensionMultiplierBpsForProtocol(protocol)).toBe(10_000)
  expect(equityRiskParityMode(decodedV52)).toEqual({ mode: 'risk-parity', policy: v52RiskParityPolicy })
  expect(equityRiskParityMode(decodedV51)).toEqual({ mode: 'risk-parity', policy: v47RiskParityPolicy })
  expect(equityRiskParityMode(protocol)).toEqual({ mode: 'risk-parity', policy: v47RiskParityPolicy })
  expect(bePolicyForProtocol(decodedV52)).toEqual(v52Be20Policy)
  expect(bePolicyForProtocol(decodedV51).ratchet).toEqual({ kind: 'FIXED_BPS', triggerBps: 30 })
  expect(bePolicyForProtocol(protocol).ratchet).toEqual({ kind: 'FIXED_BPS', triggerBps: 30 })
  expect(tradeAnchoredEntryPolicyForProtocol(decodedV52)).toEqual(v52TradeAnchoredEntryPolicy)
  expect(tradeAnchoredEntryPolicyForProtocol(decodedV52).maximumTradeToBarCloseDriftBps).toBe(25)
  expect(tradeAnchoredEntryPolicyForProtocol(decodedV51).maximumDisplayedIexSpreadBps).toBe(50)
  expect(tradeAnchoredEntryPolicyForProtocol(protocol).maximumDisplayedIexSpreadBps).toBe(50)
  expect(v52PortfolioRiskPolicy.maxConcurrentPositions).toBe(4)
  expect(v52PortfolioRiskPolicy.maxSameDirectionPerCluster).toBe(2)
  expect(v52PortfolioRiskPolicy.maxPortfolioGrossWeightBps).toBe(15_000)
  expect(v52PortfolioRiskPolicy.maxPortfolioNetDirectionalWeightBps).toBe(10_000)
  expect(decodedV52.model).toBe('jev-1.16.0')
  expect(decodedV52.maximumEntryLimitSlippageBps).toBe(5)
  expect(protectiveStopLimitSlippageBps(decodedV52)).toBe(v51ProtectiveStopLimitSlippageBps)
  expect(rewardRiskStopLimitSlippageBps(decodedV52)).toBe(5)
  expect(decodedV52.equityPolicyHash).toBe(v52EquityPolicyHash)
  expect(decodedV52.executionModel).toEqual(v52IntradayExecutionModel)
  expect(decodedV52.executionModel.order.submissionCutoffBeforeCloseMs).toBe(240 * 60_000)
  expect(decodedV52.candidateSymbols).toEqual(v52CandidateSymbols)
  expect(decodedV52.candidateSymbols).toHaveLength(17)
  expect(decodedV52.candidateSymbols).toContain('MU')
  expect(decodedV52.candidateSymbols).toContain('AMD')
  expect(decodedV52.candidateSymbols).toContain('AVGO')
  expect(decodedV52.candidateSymbols).toContain('QQQ')
  expect(decodedV52.candidateSymbols).toContain('SMH')
  expect(decodedV52.candidateSymbols).toContain('IWM')
  expect(candidateJevProtocolV52Identity.parameterHash).toBe(hash(candidateJevProtocolV52Document))

  // v49, v50, and v51 hashes remain 100% locked.
  expect(hash(protocol)).toBe('7006b277beb1dca2375ca148f63a7b146e6eb26e8591567a19952603e4d7baaa')
  expect(hash(retainedJevProtocolV49Document)).toBe('f798921adaf56442526402debbe3a72022e5f097d9c2af182b122f4b48f3ec94')
  expect(candidateJevProtocolV51Identity.parameterHash).toBe(
    'fcffb624369480e4de56ea52016a7722f805641ab1bec1c130da1c9647c31c2a',
  )

  const provenanceFor = (p: typeof decodedV52 | typeof protocol) =>
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        sourceRevision: 'a'.repeat(40),
        image: { repository: 'ghcr.io/proompteng/bayn', digest: `sha256:${'b'.repeat(64)}` },
        strategy: {
          name: 'jev',
          behaviorHash: candidateJevProtocolV52Identity.behaviorHash,
          parameterHash: hash(p),
          parameterSchemaVersion: p.schemaVersion,
        },
      }),
    )
  expect(supportsConcurrentDisjointPositions(makeJevStrategyRuntime(decodedV52, provenanceFor(decodedV52)))).toBe(true)
  expect(supportsConcurrentDisjointPositions(makeJevStrategyRuntime(decodedV51, provenanceFor(decodedV51)))).toBe(false)
  expect(supportsConcurrentDisjointPositions(makeJevStrategyRuntime(protocol, provenanceFor(protocol)))).toBe(false)

  // Reward-weighted composite ranking selects high-R:R winners (1.67R NVDA) over marginally higher-rank micro-R:R (0.51R AAPL).
  const compositeCandidates = [
    {
      symbol: 'AAPL',
      proposalId: 'aapl-low-rr',
      structuralSupport: 0.75,
      compositeRank: 18_000_000n,
      modeledGainMicros: 5_100n,
      modeledLossMicros: 10_000n,
    },
    {
      symbol: 'NVDA',
      proposalId: 'nvda-high-rr',
      structuralSupport: 0.75,
      compositeRank: 17_500_000n,
      modeledGainMicros: 16_700n,
      modeledLossMicros: 10_000n,
    },
  ] as const
  expect(selectJevEntryCandidatesFromSupported(compositeCandidates, 1, false, false)[0]?.symbol).toBe('AAPL')
  expect(selectJevEntryCandidatesFromSupported(compositeCandidates, 1, false, true)[0]?.symbol).toBe('NVDA')

  // v52 generalized structural filter:
  // 1) Normal stop (<75bp): requires target >= 10bp and excludes [0.25, 0.50) dead-zone (admits 0.16R with 10bp target).
  // 2) Wide stop (>=75bp): requires RR >= 0.50 (rejects wide-stop penny-picking across all symbols, retains >=0.50R).
  for (const direction of ['long', 'short'] as const) {
    expect(
      [
        { gain: 90_000n, loss: 500_000n, stopDist: 500_000n, targetDist: 90_000n }, // 9bp target -> rejected
        { gain: 100_000n, loss: 500_000n, stopDist: 500_000n, targetDist: 100_000n }, // 10bp target, 0.20R -> admitted
        { gain: 150_000n, loss: 500_000n, stopDist: 500_000n, targetDist: 150_000n }, // 0.30R dead-zone -> rejected
        { gain: 250_000n, loss: 500_000n, stopDist: 500_000n, targetDist: 250_000n }, // 0.50R -> admitted
        { gain: 240_000n, loss: 1_200_000n, stopDist: 1_200_000n, targetDist: 240_000n }, // 120bp wide stop, 0.20R -> rejected
        { gain: 600_000n, loss: 1_200_000n, stopDist: 1_200_000n, targetDist: 600_000n }, // 120bp wide stop, 0.50R -> admitted
      ].map(({ gain, loss, stopDist, targetDist }) =>
        hasRequiredRewardRiskRatio(candidateJevProtocolV52Document, MarketKind.Equity, gain, loss, direction, {
          referencePriceMicros: 100_000_000n,
          stopDistanceMicros: stopDist,
          targetDistanceMicros: targetDist,
        }),
      ),
    ).toEqual([false, true, false, true, false, true])
  }

  for (const invalid of [
    { ...candidateJevProtocolV52Document, entryCutoffMinutesBeforeClose: 5 as const },
    { ...candidateJevProtocolV52Document, entryCutoffMinutesBeforeClose: 60 as const },
    { ...candidateJevProtocolV52Document, maximumPositions: 1 as const },
    { ...candidateJevProtocolV52Document, maximumGrossWeight: 0.2, maximumSymbolWeight: 0.2 },
    { ...candidateJevProtocolV52Document, executionModel: protocol.executionModel },
    { ...candidateJevProtocolV52Document, equityPolicyHash: protocol.equityPolicyHash },
    { ...candidateJevProtocolV52Document, equityPolicyHash: v51EquityPolicyHash },
    { ...candidateJevProtocolV52Document, candidateSymbols: protocol.candidateSymbols },
    { ...candidateJevProtocolV52Document, marketProfiles: protocol.marketProfiles },
    { ...protocol, entryCutoffMinutesBeforeClose: 240 as const },
    { ...protocol, maximumPositions: 4 as const },
    { ...protocol, maximumGrossWeight: 1.5 },
    { ...protocol, executionModel: v52IntradayExecutionModel },
    { ...protocol, equityPolicyHash: v52EquityPolicyHash },
  ]) {
    expect(Result.isFailure(decodeJevProtocol(invalid))).toBe(true)
  }

  const native = nativeJevFixture(JevPurpose.Entry)
  const calendar = native.snapshot.manifest.calendar
  const v52ExecutionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(decodedV52.executionModel))
  if (v52ExecutionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
    throw new Error('Expected intraday v3 cycle execution policy')
  }
  const sessionDate = native.snapshot.manifest.sessionDate
  const session = calendar.sessions.find((entry) => entry.date === sessionDate)!
  const v52CutoffIso = new Date(Date.parse(session.closeAt) - 240 * 60_000).toISOString()
  const beforeCutoffIso = new Date(Date.parse(v52CutoffIso) - 1_000).toISOString()
  const postCutoffManageIso = new Date(Date.parse(v52CutoffIso) + 61_000).toISOString()
  expect(selectIntradayExecutionSession(calendar, v52ExecutionPolicy, beforeCutoffIso)?.date).toBe(sessionDate)
  expect(selectIntradayExecutionSession(calendar, v52ExecutionPolicy, v52CutoffIso)).toBeUndefined()
  const v52Draft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: native.draft.identity.qualificationRunId,
        strategyName: 'jev',
        strategyProtocolHash: candidateJevProtocolV52Identity.protocolHash,
        accountId: native.draft.identity.accountId,
        executionPolicy: v52ExecutionPolicy,
      },
      calendar,
      session,
      1,
    ),
  )
  expect(v52Draft.window.submissionCutoffAt).toBe(v52CutoffIso)
  expect(Result.isSuccess(jevObservationQuery(v52Draft, decodedV52, calendar, beforeCutoffIso, JevPurpose.Entry))).toBe(
    true,
  )
  expect(Result.isFailure(jevObservationQuery(v52Draft, decodedV52, calendar, v52CutoffIso, JevPurpose.Entry))).toBe(
    true,
  )
  expect(
    Result.isSuccess(
      jevObservationQuery(v52Draft, decodedV52, calendar, postCutoffManageIso, JevPurpose.Manage, ['AAPL']),
    ),
  ).toBe(true)
})

test('v52 skips 210m early-close sessions under its 240m cutoff while v50 and v51 remain admissible', () => {
  const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  const v52ExecutionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(decodedV52.executionModel))
  if (v52ExecutionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
    throw new Error('Expected v3 cycle execution policy')
  }
  const native = nativeJevFixture(JevPurpose.Entry)
  const earlyCloseSession = {
    date: '2026-11-27',
    openAt: '2026-11-27T14:30:00.000Z',
    closeAt: '2026-11-27T18:00:00.000Z',
  }
  const earlyCalendar = {
    ...native.snapshot.manifest.calendar,
    sessions: [earlyCloseSession],
    providerSessions: [
      {
        date: earlyCloseSession.date,
        regularOpenAt: earlyCloseSession.openAt,
        regularCloseAt: earlyCloseSession.closeAt,
        sessionOpenAt: earlyCloseSession.openAt,
        sessionCloseAt: earlyCloseSession.closeAt,
      },
    ],
  }
  const middayEarlyIso = '2026-11-27T15:00:00.000Z'
  expect(selectIntradayExecutionSession(earlyCalendar, v52ExecutionPolicy, middayEarlyIso)).toBeUndefined()
  const v52EarlyDraft = makeIntradayCycleDraft(
    {
      cycleBindingId: native.draft.identity.qualificationRunId,
      strategyName: 'jev',
      strategyProtocolHash: candidateJevProtocolV52Identity.protocolHash,
      accountId: native.draft.identity.accountId,
      executionPolicy: v52ExecutionPolicy,
    },
    earlyCalendar,
    earlyCloseSession,
    1,
  )
  expect(Result.isFailure(v52EarlyDraft)).toBe(true)
  if (Result.isFailure(v52EarlyDraft)) {
    expect(v52EarlyDraft.failure.reason).toBe('submission-window')
  }
})

test('v52 reward-weighted composite ranking preserves strict weak ordering across all permutations with unscorable candidates', () => {
  const candidates = [
    {
      symbol: 'AAPL',
      proposalId: 'aapl-unscorable',
      structuralSupport: 0.9,
      compositeRank: 90_000_000n,
      modeledLossMicros: 10_000n,
    },
    {
      symbol: 'NVDA',
      proposalId: 'nvda-high-rr',
      structuralSupport: 0.8,
      compositeRank: 18_000_000n,
      modeledGainMicros: 15_000n,
      modeledLossMicros: 10_000n,
    },
    {
      symbol: 'META',
      proposalId: 'meta-low-rr',
      structuralSupport: 0.85,
      compositeRank: 20_000_000n,
      modeledGainMicros: 6_000n,
      modeledLossMicros: 10_000n,
    },
  ] as const
  const permutations = [
    [candidates[0], candidates[1], candidates[2]],
    [candidates[0], candidates[2], candidates[1]],
    [candidates[1], candidates[0], candidates[2]],
    [candidates[1], candidates[2], candidates[0]],
    [candidates[2], candidates[0], candidates[1]],
    [candidates[2], candidates[1], candidates[0]],
  ] as const
  for (const permutation of permutations) {
    const ordered = selectJevEntryCandidatesFromSupported(permutation, 3, false, true).map((c) => c.symbol)
    expect(ordered).toEqual(['NVDA', 'META', 'AAPL'])
  }
})

test('v52 concurrent disjoint portfolio enforces held-symbol exclusion, cluster cap, net/gross headroom, and co-held management', () => {
  const morningIso = '2026-09-04T14:35:02.000Z'
  const source = nativeJevFixture(JevPurpose.Entry, morningIso, undefined, candidateJevProtocolV52Document)
  const decodedV52 = source.protocol
  if (source.portfolio.purpose !== JevPurpose.Entry) throw new Error('Expected entry portfolio')
  const baseState = source.portfolio.brokerState
  const accountId = baseState.account.accountId
  const observedAt = baseState.positionsObservedAt

  const makeHeldBrokerState = (
    heldPositions: readonly {
      readonly symbol: string
      readonly quantityAtoms: string
      readonly marketValueMicros: string
      readonly costBasisMicros: string
      readonly protectionIntentId: string
    }[],
  ) => {
    const positions = heldPositions.map((held) => ({
      schemaVersion: 'bayn.position.v2' as const,
      accountId,
      symbol: held.symbol,
      quantityAtoms: held.quantityAtoms,
      averageEntryPriceMicros: '100000000',
      costBasisMicros: held.costBasisMicros,
      marketPriceMicros: '100000000',
      marketValueMicros: held.marketValueMicros,
      unrealizedPnlMicros: '0',
      observedAt,
    }))
    const orders = heldPositions.map((held, index) => ({
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: `prot-${index}`,
      clientOrderId: `prot-client-${index}`,
      intentId: held.protectionIntentId,
      symbol: held.symbol,
      side: BigInt(held.quantityAtoms) < 0n ? OrderSide.Buy : OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: (BigInt(held.quantityAtoms) < 0n
        ? -BigInt(held.quantityAtoms)
        : BigInt(held.quantityAtoms)
      ).toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: '99000000',
      stopPriceMicros: '99200000',
      status: OrderStatus.New,
      observedAt,
    }))
    const material = {
      account: { ...baseState.account, equityMicros: '100000000000', cashMicros: '60000000000' },
      positions,
      positionsObservedAt: baseState.positionsObservedAt,
      orders,
      ordersObservedAt: baseState.ordersObservedAt,
      accountingHash: baseState.accountingHash,
    }
    const expectedHash = Result.getOrThrow(reconciledStateHash(material))
    return {
      ...material,
      unknownOrderCount: 0 as const,
      reconciliation: {
        ...baseState.reconciliation,
        expectedHash,
        observedHash: expectedHash,
        contentHash: Result.getOrThrow(canonicalHashV1Result(material)),
      },
    }
  }

  // 1. Co-held LONG NVDA (40%, SEMICONDUCTORS) with resting protection is rejected in flat mode, admitted in concurrent disjoint mode.
  const nvdaHeldState = makeHeldBrokerState([
    {
      symbol: 'NVDA',
      quantityAtoms: '400000000000',
      marketValueMicros: '40000000000',
      costBasisMicros: '40000000000',
      protectionIntentId: '1'.repeat(64),
    },
  ])
  expect(Result.isFailure(decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState: nvdaHeldState }))).toBe(true)
  const concurrentEntryPortfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: nvdaHeldState,
    }),
  )
  expect(concurrentEntryPortfolio.purpose).toBe(JevPurpose.Entry)

  // 2. Batch preparation skips already-held symbol (NVDA) before inference, and skips all when 3 slots full.
  const obsWithNvdaHeld = Result.getOrThrow(
    makeJevObservation({ ...source.input, portfolio: concurrentEntryPortfolio }),
  )
  const expiresAt = new Date(
    Date.parse(source.observation.payload.observedAt) + decodedV52.inferenceValidityMs,
  ).toISOString()
  const batchNvdaHeld = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: obsWithNvdaHeld.payload,
      expiresAt,
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  expect(batchNvdaHeld.candidates.find((c) => c.symbol === 'NVDA')).toMatchObject({
    status: JevCandidatePlanStatus.Excluded,
    reason: JevEntryExclusion.ConcurrentPositionOccupied,
  })
  expect(batchNvdaHeld.candidates.find((c) => c.symbol === 'AAPL')?.status).toBe(JevCandidatePlanStatus.Requested)

  // 3. When 4 disjoint positions are held, all candidates are excluded with ConcurrentPositionOccupied.
  const fourHeldState = makeHeldBrokerState([
    {
      symbol: 'NVDA',
      quantityAtoms: '300000000000',
      marketValueMicros: '30000000000',
      costBasisMicros: '30000000000',
      protectionIntentId: '1'.repeat(64),
    },
    {
      symbol: 'META',
      quantityAtoms: '300000000000',
      marketValueMicros: '30000000000',
      costBasisMicros: '30000000000',
      protectionIntentId: '2'.repeat(64),
    },
    {
      symbol: 'QQQ',
      quantityAtoms: '-300000000000',
      marketValueMicros: '-30000000000',
      costBasisMicros: '-30000000000',
      protectionIntentId: '3'.repeat(64),
    },
    {
      symbol: 'MU',
      quantityAtoms: '300000000000',
      marketValueMicros: '30000000000',
      costBasisMicros: '30000000000',
      protectionIntentId: '4'.repeat(64),
    },
  ])
  const fourHeldPortfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: fourHeldState,
    }),
  )
  const obsFull = Result.getOrThrow(makeJevObservation({ ...source.input, portfolio: fourHeldPortfolio }))
  const batchFull = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: obsFull.payload,
      expiresAt,
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  expect(
    batchFull.candidates.every(
      (c) => c.status === JevCandidatePlanStatus.Excluded && c.reason === JevEntryExclusion.ConcurrentPositionOccupied,
    ),
  ).toBe(true)

  // 4. Full decideJevEntry with 2 co-held LONG SEMICONDUCTORS (NVDA 40% + MU 30% = 70% LONG net, saturating c=2)
  // selects 1 non-SEMICONDUCTORS symbol capped at <= 30% net headroom.
  const twoSemisHeldState = makeHeldBrokerState([
    {
      symbol: 'NVDA',
      quantityAtoms: '400000000000',
      marketValueMicros: '40000000000',
      costBasisMicros: '40000000000',
      protectionIntentId: '1'.repeat(64),
    },
    {
      symbol: 'MU',
      quantityAtoms: '300000000000',
      marketValueMicros: '30000000000',
      costBasisMicros: '30000000000',
      protectionIntentId: '2'.repeat(64),
    },
  ])
  const twoSemisHeldPortfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: twoSemisHeldState,
    }),
  )
  const obsTwoSemisHeld = Result.getOrThrow(makeJevObservation({ ...source.input, portfolio: twoSemisHeldPortfolio }))
  const twoSemisEvidence = nativeJevDecisionEvidence({
    observation: obsTwoSemisHeld,
    protocol: decodedV52,
  })
  const twoSemisTarget = Result.getOrThrow(decideJevEntry(twoSemisEvidence))
  expect(twoSemisTarget.selectedSymbols).toHaveLength(1)
  const chosenSymbol = twoSemisTarget.selectedSymbols[0]!
  expect(chosenSymbol).not.toBe('NVDA')
  expect(chosenSymbol).not.toBe('MU')
  expect(portfolioRiskClusterForSymbol(chosenSymbol)).not.toBe('SEMICONDUCTORS')
  expect(Math.abs(twoSemisTarget.targetWeights[chosenSymbol] ?? 0)).toBeLessThanOrEqual(0.300001)

  // 5. LONG AAPL (50%, MEGACAP_TECH) + LONG NVDA (50%, SEMICONDUCTORS) hits 100% LONG net cap -> blocks further LONG entries.
  const netCappedState = makeHeldBrokerState([
    {
      symbol: 'AAPL',
      quantityAtoms: '500000000000',
      marketValueMicros: '50000000000',
      costBasisMicros: '50000000000',
      protectionIntentId: '1'.repeat(64),
    },
    {
      symbol: 'NVDA',
      quantityAtoms: '500000000000',
      marketValueMicros: '50000000000',
      costBasisMicros: '50000000000',
      protectionIntentId: '2'.repeat(64),
    },
  ])
  const netCappedPortfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: netCappedState,
    }),
  )
  const obsNetCapped = Result.getOrThrow(makeJevObservation({ ...source.input, portfolio: netCappedPortfolio }))
  const netCappedEvidence = nativeJevDecisionEvidence({
    observation: obsNetCapped,
    protocol: decodedV52,
  })
  expect(Result.getOrThrow(decideJevEntry(netCappedEvidence)).selectedSymbols).toEqual([])

  // 6. Manage isolation: co-held NVDA + resting NVDA protection fails without concurrentDisjointPositions, succeeds with it.
  const manageSource = nativeJevFixture(JevPurpose.Manage, morningIso, undefined, candidateJevProtocolV52Document)
  if (manageSource.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected manage portfolio')
  const manageBase = manageSource.portfolio.brokerState
  const coHeldMaterial = {
    account: manageBase.account,
    positions: [
      ...manageBase.positions,
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId: manageBase.account.accountId,
        symbol: 'NVDA',
        quantityAtoms: '300000000000',
        averageEntryPriceMicros: '100000000',
        costBasisMicros: '30000000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '30000000000',
        unrealizedPnlMicros: '0',
        observedAt: manageBase.positionsObservedAt,
      },
    ],
    positionsObservedAt: manageBase.positionsObservedAt,
    orders: [
      ...manageBase.orders,
      {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: manageBase.account.accountId,
        brokerOrderId: 'nvda-prot-1',
        clientOrderId: 'nvda-prot-client-1',
        intentId: '9'.repeat(64),
        symbol: 'NVDA',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '300000000000',
        filledQuantityAtoms: '0',
        limitPriceMicros: '99000000',
        stopPriceMicros: '99200000',
        status: OrderStatus.New,
        observedAt: manageBase.ordersObservedAt,
      },
    ],
    ordersObservedAt: manageBase.ordersObservedAt,
    accountingHash: manageBase.accountingHash,
  }
  const coHeldHash = Result.getOrThrow(reconciledStateHash(coHeldMaterial))
  const coHeldManageBrokerState = {
    ...coHeldMaterial,
    unknownOrderCount: 0 as const,
    reconciliation: {
      ...manageBase.reconciliation,
      expectedHash: coHeldHash,
      observedHash: coHeldHash,
      contentHash: Result.getOrThrow(canonicalHashV1Result(coHeldMaterial)),
    },
  }
  const { brokerState: _oldState, ...managePortfolioBase } = manageSource.portfolio
  expect(Result.isFailure(decodeJevPortfolio({ ...managePortfolioBase, brokerState: coHeldManageBrokerState }))).toBe(
    true,
  )
  expect(
    Result.isSuccess(
      decodeJevPortfolio({
        ...managePortfolioBase,
        concurrentDisjointPositions: true,
        brokerState: coHeldManageBrokerState,
      }),
    ),
  ).toBe(true)

  // Sibling cycle working NEW entry order on a disjoint symbol (no held position on TSLA yet) and
  // sibling closing order must not deadlock Manage on the held cycle, while an unowned foreign order still fails.
  const siblingEntryOrder = {
    schemaVersion: 'bayn.order.v3' as const,
    accountId: manageBase.account.accountId,
    brokerOrderId: 'tsla-sibling-entry-1',
    clientOrderId: 'tsla-sibling-entry-client-1',
    intentId: 'a'.repeat(64),
    symbol: 'TSLA',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '10000000000',
    filledQuantityAtoms: '0',
    limitPriceMicros: '250000000',
    status: OrderStatus.New,
    observedAt: manageBase.ordersObservedAt,
  }
  const siblingWorkingMaterial = {
    ...coHeldMaterial,
    orders: [...coHeldMaterial.orders, siblingEntryOrder],
  }
  const siblingWorkingHash = Result.getOrThrow(reconciledStateHash(siblingWorkingMaterial))
  const siblingWorkingBrokerState = {
    ...siblingWorkingMaterial,
    unknownOrderCount: 0 as const,
    reconciliation: {
      ...manageBase.reconciliation,
      expectedHash: siblingWorkingHash,
      observedHash: siblingWorkingHash,
      contentHash: Result.getOrThrow(canonicalHashV1Result(siblingWorkingMaterial)),
    },
  }
  expect(
    Result.isSuccess(
      decodeJevPortfolio({
        ...managePortfolioBase,
        concurrentDisjointPositions: true,
        brokerState: siblingWorkingBrokerState,
      }),
    ),
  ).toBe(true)

  const { intentId: _omitted, ...foreignOrder } = siblingEntryOrder
  const foreignMaterial = { ...coHeldMaterial, orders: [...coHeldMaterial.orders, foreignOrder] }
  const foreignHash = Result.getOrThrow(reconciledStateHash(foreignMaterial))
  expect(
    Result.isFailure(
      decodeJevPortfolio({
        ...managePortfolioBase,
        concurrentDisjointPositions: true,
        brokerState: {
          ...foreignMaterial,
          unknownOrderCount: 0 as const,
          reconciliation: {
            ...manageBase.reconciliation,
            expectedHash: foreignHash,
            observedHash: foreignHash,
            contentHash: Result.getOrThrow(canonicalHashV1Result(foreignMaterial)),
          },
        },
      }),
    ),
  ).toBe(true)
})

test('v52 headroom-capped evaluateFundedSellSizing gates short displayed bid depth against capped shares', () => {
  const shortPlan = {
    schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
    maximumQuantityAtoms: '275000000000',
    saleNetProceedsMicros: '37125000000',
    collateralMicros: '55687500000',
    estimatedStopPnlMicros: '-334800000',
    estimatedTargetPnlMicros: '669600000',
    levels: {
      schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
      positionSide: 'SHORT' as const,
      rule: 'source-anchored-complete-plan' as const,
      proposalId: 'a'.repeat(64),
      source: {
        setup: ShortEntrySetup.ResistanceRejection as const,
        resistanceBarId: 'bar-res-1',
        supportBarId: 'bar-sup-1',
        targetBasis: 'OBSERVED_SUPPORT' as const,
      },
      symbol: 'NVDA',
      sourceStartAt: '2026-09-04T13:30:00.000Z',
      sourceEndAt: '2026-09-04T14:35:00.000Z',
      maximumHoldingMinutes: 45,
      minimumEntryPriceMicros: '135000000',
      stopPriceMicros: '136220000',
      stopLimitPriceMicros: '136490000',
      profitLimitPriceMicros: '132560000',
    },
  }
  const sized = Result.getOrThrow(
    evaluateFundedSellSizing({
      bidPriceMicros: { NVDA: '135000000' },
      bidSize: { NVDA: 100 }, // 147% of 68-share capped order, but only 36% of uncapped 275-share order
      targetWeights: { NVDA: -0.1 },
      capitalMicros: '93000000000',
      precision: candidateJevProtocolV52Document.executionModel.precision,
      plans: { NVDA: shortPlan },
      minimumBidDepthCoverageBps: 10_000,
      sizingMode: { mode: 'risk-parity', policy: v52RiskParityPolicy },
      plannedEntryPriceMicros: { NVDA: '135000000' },
      enforceTargetWeightCap: true,
    }),
  )
  expect(sized.quantities['NVDA']).toBe('68000000000')

  // Codex P2 exact 1-share risk headroom preservation: equity=$93,000, entry=$135 -> ceil(135e6 * 1e9 / 93e9)/1e9 = 0.001451613 -> exact 1 whole share!
  const oneShareWeight =
    Number((135_000_000n * 1_000_000_000n + 93_000_000_000n - 1n) / 93_000_000_000n) / 1_000_000_000
  const oneShareSized = Result.getOrThrow(
    evaluateFundedSellSizing({
      bidPriceMicros: { NVDA: '135000000' },
      bidSize: { NVDA: 10 },
      targetWeights: { NVDA: -oneShareWeight },
      capitalMicros: '93000000000',
      precision: candidateJevProtocolV52Document.executionModel.precision,
      plans: { NVDA: shortPlan },
      minimumBidDepthCoverageBps: 10_000,
      sizingMode: { mode: 'risk-parity', policy: v52RiskParityPolicy },
      plannedEntryPriceMicros: { NVDA: '135000000' },
      enforceTargetWeightCap: true,
    }),
  )
  expect(oneShareSized.quantities['NVDA']).toBe('1000000000')

  // Codex P2 exact share-ceiling preservation when short bid falls below planned minimumEntryPrice ($135 -> $133.33):
  // 81 planned shares at $135 encodes $10,935 notional -> must stay capped at 81 shares (NOT expand to 82 shares at $133.33).
  const eightyOneSharesWeight =
    Number((81n * 135_000_000n * 1_000_000_000n + 93_000_000_000n - 1n) / 93_000_000_000n) / 1_000_000_000
  const lowerBidSized = Result.getOrThrow(
    evaluateFundedSellSizing({
      bidPriceMicros: { NVDA: '133330000' },
      bidSize: { NVDA: 200 },
      targetWeights: { NVDA: -eightyOneSharesWeight },
      capitalMicros: '93000000000',
      precision: candidateJevProtocolV52Document.executionModel.precision,
      plans: { NVDA: shortPlan },
      minimumBidDepthCoverageBps: 10_000,
      sizingMode: { mode: 'risk-parity', policy: v52RiskParityPolicy },
      plannedEntryPriceMicros: { NVDA: '135000000' },
      enforceTargetWeightCap: true,
    }),
  )
  expect(lowerBidSized.quantities['NVDA']).toBe('81000000000')
})

test('v52 outside-envelope trade-anchored recovery clamps passive quote side so compiled reference prices satisfy bid <= ask', () => {
  const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  const morningIso = '2026-09-04T14:35:02.000Z'
  const {
    snapshot,
    query,
    input: baseInput,
  } = nativeJevFixture(JevPurpose.Entry, morningIso, undefined, candidateJevProtocolV52Document)
  const q = makeJevEntryQuery({
    protocol: decodedV52,
    calendar: snapshot.manifest.calendar,
    sessionDate: query.sessionDate,
    observedAtMs: Date.parse(query.observedAt),
    candidates: ['AAPL'],
  })
  const eventAt = new Date(Date.parse(q.observedAt) - 2_000).toISOString()
  const bars = snapshot.bars
    .filter((bar) => bar.symbol === 'AAPL')
    .map((bar) =>
      Date.parse(bar.eventAt) === Date.parse(q.rangeEndAt) - 60_000 ? { ...bar, high: 102, close: 102 } : bar,
    )
  // Stale IEX quote sits ABOVE the fresh trade (bid 102.10 / ask 102.30 vs trade & bar close 102.00 -> long limit 102.06 < bid 102.10!).
  const quotes = snapshot.quotes
    .filter((quote) => quote.symbol === 'AAPL')
    .map((quote) => ({
      ...quote,
      bidPrice: 102.1,
      askPrice: 102.3,
      eventAt,
      ingestedAt: eventAt,
    }))
  const trades = snapshot.trades
    .filter((trade) => trade.symbol === 'AAPL')
    .map((trade) => ({
      ...trade,
      price: 102,
      eventAt,
      ingestedAt: eventAt,
      size: 40,
    }))
  const cut = streamingFixtureFromRaw({ bars, quotes, trades }, q).snapshot
  const observation = Result.getOrThrow(makeJevObservation({ ...baseInput, snapshot: cut }))
  const evidence = nativeJevDecisionEvidence({ observation, protocol: decodedV52 })
  const target = Result.getOrThrow(decideJevEntry(evidence))
  expect(target.selectedSymbols).toEqual(['AAPL'])
  const plan = Result.getOrThrow(compileJevEntry(target, cut, cut))
  expect(plan.tradeAnchoredDecisions?.['AAPL']).toMatchObject({
    admitted: true,
    anchorPriceMicros: '102000000',
    entryLimitPriceMicros: '102060000',
  })
  expect(plan.askPriceMicros['AAPL']).toBe('102060000')
  expect(plan.bidPriceMicros['AAPL']).toBe('102060000')
  expect(plan.priceMicros['AAPL']).toBe('102060000')
  expect(BigInt(plan.bidPriceMicros['AAPL']!)).toBeLessThanOrEqual(BigInt(plan.askPriceMicros['AAPL']!))

  // Verify v52 1.5x resting target extension vs original chart proposal (while v50 stays 1.0x)
  const winningInference = evidence.batchResult.candidates.find((c) => c.symbol === 'AAPL')
  if (
    winningInference?.status !== 'RESOLVED' ||
    winningInference.receipt?.outcome.status !== 'COMPLETED' ||
    winningInference.receipt.outcome.completion.handoff.disposition.status !== 'READY' ||
    !('evaluation' in winningInference.receipt.outcome.completion.handoff.disposition)
  ) {
    throw new Error('Expected completed READY inference for AAPL')
  }
  const origProposal = winningInference.receipt.outcome.completion.handoff.disposition.evaluation.proposals[0]!
  const exitPlan = target.exitPolicy.plans['AAPL']!
  const entryRef = BigInt(
    origProposal.schemaVersion === 'bayn.entry-proposal.v1'
      ? origProposal.maximumEntryPriceMicros
      : origProposal.minimumEntryPriceMicros,
  )
  const origTarget = BigInt(origProposal.profitLimitPriceMicros)
  const extendedTarget = BigInt(exitPlan.levels.profitLimitPriceMicros)
  expect(extendedTarget).toBeGreaterThan(origTarget)
  expect(extendedTarget - entryRef).toBeGreaterThan(((origTarget - entryRef) * 14n) / 10n)

  // Verify per-symbol trade fallback in compileJevEntry when pricingSnapshot.trades only contains another symbol's trade
  const otherSymbolTrade = {
    ...trades[0]!,
    symbol: 'NVDA',
    price: 150,
  }
  const pricingCutWithOnlyOtherSymbolTrade = {
    ...cut,
    trades: [otherSymbolTrade],
  }
  const planWithPerSymbolFallback = Result.getOrThrow(compileJevEntry(target, cut, pricingCutWithOnlyOtherSymbolTrade))
  expect(planWithPerSymbolFallback.askPriceMicros['AAPL']).toBe('102060000')

  // Verify nanosecond timestamp precision comparison selects chronologically later trade (.9Z > .100000Z),
  // not lexicographically larger string (.100000Z > .9Z in some edge comparisons / mixed precisions).
  const earlierLongPrecision = {
    ...trades[0]!,
    eventAt: eventAt.replace('.000Z', '.100000Z'),
    ingestedAt: eventAt.replace('.000Z', '.100000Z'),
    price: 101.95,
  }
  const laterShortPrecision = {
    ...trades[0]!,
    eventAt: eventAt.replace('.000Z', '.9Z'),
    ingestedAt: eventAt.replace('.000Z', '.9Z'),
    price: 102.02,
  }
  const planWithMixedPrecision = Result.getOrThrow(
    compileJevEntry(target, cut, {
      ...cut,
      trades: [laterShortPrecision, earlierLongPrecision],
    }),
  )
  expect(planWithMixedPrecision.tradeAnchoredDecisions?.['AAPL']).toMatchObject({
    admitted: true,
    anchorPriceMicros: '102020000',
  })
}, 30_000)

test('short-entry bisection discovers valid <0.25R short target even when farthest target is in [0.25, 0.50) dead-zone and nearest is below floor', () => {
  const decodedV51 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV51Document))
  const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  // Stop at 100.51 (~49bp stop above 100.02 ask -> < 75bp wide-stop threshold); minimumEntryPrice = 99.90.
  // Targets (cover prices sorted ascending):
  //   99.66 -> gain $0.24 / loss $0.66 = 0.36R (strict [0.25, 0.50) dead-zone)
  //   99.79 -> gain $0.11 / loss $0.66 = 0.17R (23bp target >= 10bp, >= 0.05R -> VALID!)
  //   99.89 -> gain $0.01 / loss $0.66 = 0.015R (< 0.05R on v51 -> below floor)
  //   99.95 -> above minimumEntryPrice -> unprofitable
  const bars = [
    { minuteBeforeWindowEnd: 5, open: 100, high: 100.5, low: 99.65, close: 100, volume: 1000 },
    { minuteBeforeWindowEnd: 4, open: 100, high: 100.5, low: 99.78, close: 100, volume: 1000 },
    { minuteBeforeWindowEnd: 3, open: 100, high: 100.5, low: 99.88, close: 100, volume: 1000 },
    { minuteBeforeWindowEnd: 2, open: 100, high: 100.5, low: 99.94, close: 100, volume: 1000 },
    { minuteBeforeWindowEnd: 1, open: 100, high: 100.5, low: 99.94, close: 100, volume: 1000 },
  ]
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt: '2026-11-24T15:00:00.000Z', bars }),
  )
  for (const proto of [decodedV51, decodedV52]) {
    expect(
      Result.getOrThrow(
        mayHaveFundableShortSource({
          chart,
          protocol: proto,
          bidMicros: 100_000_000n,
          askMicros: 100_020_000n,
          capitalMicros: '100000000000',
          displayedBidQuantityAtoms: 1_000_000_000_000n,
        }),
      ),
    ).toBe(true)
  }
})

test('v52 concurrent open-risk headroom preserves exact 1-share affordability across decideJevEntry, compileJevEntry, and durable reproduction', () => {
  const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  const morningIso = '2026-09-04T14:35:02.000Z'
  const base = nativeJevFixture(JevPurpose.Entry, morningIso, undefined, candidateJevProtocolV52Document)
  const q = makeJevEntryQuery({
    protocol: decodedV52,
    calendar: base.snapshot.manifest.calendar,
    sessionDate: base.query.sessionDate,
    observedAtMs: Date.parse(base.query.observedAt),
    candidates: ['AAPL'],
  })
  const cut = streamingFixtureFromRaw(
    {
      bars: base.snapshot.bars.filter((b) => b.symbol === 'AAPL'),
      quotes: base.snapshot.quotes.filter((qRow) => qRow.symbol === 'AAPL'),
      trades: base.snapshot.trades.filter((t) => t.symbol === 'AAPL'),
    },
    q,
  ).snapshot

  // First obtain the baseline AAPL proposal to compute its exact per-share risk.
  const flatObs = Result.getOrThrow(makeJevObservation({ ...base.input, snapshot: cut }))
  const flatEv = nativeJevDecisionEvidence({ observation: flatObs, protocol: decodedV52 })
  const flatTarget = Result.getOrThrow(decideJevEntry(flatEv))
  expect(flatTarget.selectedSymbols).toEqual(['AAPL'])
  const aaplLevels = flatTarget.exitPolicy.plans['AAPL']!.levels
  const aaplEntryMicros = BigInt(
    'maximumEntryPriceMicros' in aaplLevels ? aaplLevels.maximumEntryPriceMicros : aaplLevels.minimumEntryPriceMicros,
  )
  const aaplPerShareRiskMicros = aaplEntryMicros - BigInt(aaplLevels.stopPriceMicros)
  expect(aaplPerShareRiskMicros).toBeGreaterThan(0n)

  const equityMicros = BigInt(base.portfolio.brokerState.account.equityMicros)
  const maxOpenRiskMicros = (equityMicros * BigInt(v52PortfolioRiskPolicy.maxAggregateOpenRiskBps)) / 10_000n

  // Seed a held NVDA position (100 shares, avgEntry=$200) whose resting STOP_LIMIT consumes
  // maxOpenRiskMicros - aaplPerShareRiskMicros -> leaving EXACTLY 1 whole share of open-risk headroom!
  const makePortfolioWithRemainingRisk = (remainingRiskMicros: bigint) => {
    const heldRiskMicros = maxOpenRiskMicros - remainingRiskMicros
    const heldShares = 100n
    // Choose stopPriceMicros so (heldShares * (avgEntry - stop)) = heldRiskMicros (exact to micro when divisible, or adjust qty=1 share)
    const oneShareQty = '1000000000'
    const avgEntry = 50_000_000_000n // $50,000 synthetic single-share anchor for exact 1-micro stop precision
    const stopPrice = avgEntry - heldRiskMicros
    expect(stopPrice).toBeGreaterThan(0n)
    const nvdaPos = {
      schemaVersion: 'bayn.position.v2' as const,
      accountId: base.portfolio.brokerState.account.accountId,
      symbol: 'NVDA',
      quantityAtoms: oneShareQty,
      averageEntryPriceMicros: avgEntry.toString(),
      costBasisMicros: avgEntry.toString(),
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
      unrealizedPnlMicros: '0',
      observedAt: base.portfolio.brokerState.positionsObservedAt,
    }
    const nvdaStop = {
      schemaVersion: 'bayn.order.v3' as const,
      accountId: base.portfolio.brokerState.account.accountId,
      brokerOrderId: 'nvda-stop-1',
      clientOrderId: 'nvda-stop-client',
      intentId: 'b'.repeat(64),
      symbol: 'NVDA',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: oneShareQty,
      filledQuantityAtoms: '0',
      stopPriceMicros: stopPrice.toString(),
      limitPriceMicros: (stopPrice - 10_000n).toString(),
      status: OrderStatus.New,
      observedAt: base.portfolio.brokerState.ordersObservedAt,
    }
    const brokerStateBase = {
      ...base.portfolio.brokerState,
      positions: [nvdaPos],
      orders: [nvdaStop],
    }
    const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
    const reconMaterial = {
      schemaVersion: base.portfolio.brokerState.reconciliation.schemaVersion,
      reconciliationId: base.portfolio.brokerState.reconciliation.reconciliationId,
      accountId: base.portfolio.brokerState.reconciliation.accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      status: base.portfolio.brokerState.reconciliation.status,
      discrepancies: base.portfolio.brokerState.reconciliation.discrepancies,
      reconciledAt: base.portfolio.brokerState.reconciliation.reconciledAt,
    }
    void heldShares
    return Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true,
        brokerState: {
          ...brokerStateBase,
          reconciliation: {
            ...base.portfolio.brokerState.reconciliation,
            expectedHash: stateHash,
            observedHash: stateHash,
            contentHash: Result.getOrThrow(canonicalHashV1Result(reconMaterial)),
          },
        },
      }),
    )
  }

  // Exact 1-share remaining open risk -> MUST admit AAPL and size exact 1 share in BOTH compileJevEntry and durable validation!
  const oneShareObs = Result.getOrThrow(
    makeJevObservation({
      ...base.input,
      portfolio: makePortfolioWithRemainingRisk(aaplPerShareRiskMicros),
      snapshot: cut,
    }),
  )
  const oneShareEv = nativeJevDecisionEvidence({ observation: oneShareObs, protocol: decodedV52 })
  const oneShareTarget = Result.getOrThrow(decideJevEntry(oneShareEv))
  expect(oneShareTarget.selectedSymbols).toEqual(['AAPL'])
  const compiled = Result.getOrThrow(compileJevEntry(oneShareTarget, cut, cut))
  expect(compiled.maximumBuyQuantityAtoms['AAPL']).toBe('1000000000')
  const reproduced = Result.getOrThrow(
    maximumFundedBuyQuantities({
      plans: oneShareTarget.exitPolicy.plans,
      askPriceMicros: compiled.askPriceMicros,
      targetWeights: Object.fromEntries(
        Object.entries(oneShareTarget.targetWeights).map(([sym, w]) => [sym, Math.max(0, w)]),
      ),
      capitalMicros: base.portfolio.brokerState.account.equityMicros,
      precision: decodedV52.executionModel.precision,
      sizingMode: { mode: 'risk-parity', policy: v52RiskParityPolicy },
      enforceTargetWeightCap: true,
    }),
  )
  expect(reproduced['AAPL']).toBe('1000000000')

  // Remaining open risk 1 micro short of 1 share -> MUST reject cleanly (0 whole shares affordable).
  const zeroShareObs = Result.getOrThrow(
    makeJevObservation({
      ...base.input,
      portfolio: makePortfolioWithRemainingRisk(aaplPerShareRiskMicros - 1n),
      snapshot: cut,
    }),
  )
  const zeroShareEv = nativeJevDecisionEvidence({ observation: zeroShareObs, protocol: decodedV52 })
  const zeroShareTarget = Result.getOrThrow(decideJevEntry(zeroShareEv))
  expect(zeroShareTarget.selectedSymbols).toEqual([])
})

test('v52 concurrent open-risk avoids underwater double-count, splits partial stops, and bounds buying power', () => {
  const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  const morningIso = '2026-09-04T14:35:02.000Z'
  const base = nativeJevFixture(JevPurpose.Entry, morningIso, undefined, candidateJevProtocolV52Document)
  const q = makeJevEntryQuery({
    protocol: decodedV52,
    calendar: base.snapshot.manifest.calendar,
    sessionDate: base.query.sessionDate,
    observedAtMs: Date.parse(base.query.observedAt),
    candidates: ['AAPL'],
  })
  const cut = streamingFixtureFromRaw(
    {
      bars: base.snapshot.bars.filter((b) => b.symbol === 'AAPL'),
      quotes: base.snapshot.quotes.filter((qRow) => qRow.symbol === 'AAPL'),
      trades: base.snapshot.trades.filter((t) => t.symbol === 'AAPL'),
    },
    q,
  ).snapshot

  const flatObs = Result.getOrThrow(makeJevObservation({ ...base.input, snapshot: cut }))
  const flatEv = nativeJevDecisionEvidence({ observation: flatObs, protocol: decodedV52 })
  const flatTarget = Result.getOrThrow(decideJevEntry(flatEv))
  expect(flatTarget.selectedSymbols).toEqual(['AAPL'])
  const aaplLevels = flatTarget.exitPolicy.plans['AAPL']!.levels
  const aaplEntryMicros = BigInt(
    'maximumEntryPriceMicros' in aaplLevels ? aaplLevels.maximumEntryPriceMicros : aaplLevels.minimumEntryPriceMicros,
  )
  const aaplPerShareRiskMicros = aaplEntryMicros - BigInt(aaplLevels.stopPriceMicros)
  const equityMicros = BigInt(base.portfolio.brokerState.account.equityMicros)
  const maxOpenRiskMicros = (equityMicros * BigInt(v52PortfolioRiskPolicy.maxAggregateOpenRiskBps)) / 10_000n

  const buildPortfolio = (input: {
    readonly buyingPowerMicros?: string
    readonly positions: typeof base.portfolio.brokerState.positions
    readonly orders: typeof base.portfolio.brokerState.orders
  }) => {
    const brokerStateBase = {
      ...base.portfolio.brokerState,
      account: {
        ...base.portfolio.brokerState.account,
        ...(input.buyingPowerMicros === undefined ? {} : { buyingPowerMicros: input.buyingPowerMicros }),
      },
      positions: input.positions,
      orders: input.orders,
    }
    const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
    const reconMaterial = {
      schemaVersion: base.portfolio.brokerState.reconciliation.schemaVersion,
      reconciliationId: base.portfolio.brokerState.reconciliation.reconciliationId,
      accountId: base.portfolio.brokerState.reconciliation.accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      status: base.portfolio.brokerState.reconciliation.status,
      discrepancies: base.portfolio.brokerState.reconciliation.discrepancies,
      reconciledAt: base.portfolio.brokerState.reconciliation.reconciledAt,
    }
    return Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true,
        brokerState: {
          ...brokerStateBase,
          reconciliation: {
            ...base.portfolio.brokerState.reconciliation,
            expectedHash: stateHash,
            observedHash: stateHash,
            contentHash: Result.getOrThrow(canonicalHashV1Result(reconMaterial)),
          },
        },
      }),
    )
  }

  const nvdaPosBase = {
    schemaVersion: 'bayn.position.v2' as const,
    accountId: base.portfolio.brokerState.account.accountId,
    symbol: 'NVDA',
    quantityAtoms: '2000000000',
    averageEntryPriceMicros: '50000000000',
    costBasisMicros: '100000000000',
    marketPriceMicros: '100000000',
    marketValueMicros: '200000000',
    unrealizedPnlMicros: '0',
    observedAt: base.portfolio.brokerState.positionsObservedAt,
  }
  const makeStopOrder = (id: string, side: OrderSide, qtyAtoms: string, stopPriceMicros: bigint) => ({
    schemaVersion: 'bayn.order.v3' as const,
    accountId: base.portfolio.brokerState.account.accountId,
    brokerOrderId: id,
    clientOrderId: `${id}-client`,
    intentId: 'b'.repeat(64),
    symbol: 'NVDA',
    side,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms,
    filledQuantityAtoms: '0',
    stopPriceMicros: stopPriceMicros.toString(),
    limitPriceMicros: (stopPriceMicros - 10_000n).toString(),
    status: OrderStatus.New,
    observedAt: base.portfolio.brokerState.ordersObservedAt,
  })

  // 1. Underwater held position does NOT double-count unrealized loss already reflected in equityMicros.
  const avgEntry = 50_000_000_000n
  const fullEntryRisk = maxOpenRiskMicros
  const underwaterLoss = aaplPerShareRiskMicros
  const underwaterPortfolio = buildPortfolio({
    positions: [
      {
        ...nvdaPosBase,
        quantityAtoms: '1000000000',
        costBasisMicros: avgEntry.toString(),
        marketValueMicros: '100000000',
        unrealizedPnlMicros: (-underwaterLoss).toString(),
      },
    ],
    orders: [makeStopOrder('nvda-stop-uw', OrderSide.Sell, '1000000000', avgEntry - fullEntryRisk)],
  })
  const underwaterTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(
          makeJevObservation({ ...base.input, portfolio: underwaterPortfolio, snapshot: cut }),
        ),
        protocol: decodedV52,
      }),
    ),
  )
  expect(underwaterTarget.selectedSymbols).toEqual(['AAPL'])
  const uwCompiled = Result.getOrThrow(compileJevEntry(underwaterTarget, cut, cut))
  expect(uwCompiled.maximumBuyQuantityAtoms['AAPL']).toBe('1000000000')

  // 2. Partial exit SELL STOP_LIMIT coverage (1 of 2 shares covered, 1 share uncovered) charges proportional
  //    riskBudgetBps (45bp) fallback on the uncovered share while summing covered stop risk exactly.
  const fullStopCoveragePortfolio = buildPortfolio({
    positions: [nvdaPosBase],
    orders: [
      makeStopOrder(
        'nvda-stop-a',
        OrderSide.Sell,
        '1000000000',
        avgEntry - (maxOpenRiskMicros - aaplPerShareRiskMicros),
      ),
      makeStopOrder('nvda-stop-b', OrderSide.Sell, '1000000000', avgEntry),
    ],
  })
  const splitTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(
          makeJevObservation({ ...base.input, portfolio: fullStopCoveragePortfolio, snapshot: cut }),
        ),
        protocol: decodedV52,
      }),
    ),
  )
  expect(splitTarget.selectedSymbols).toEqual(['AAPL'])
  const splitCompiled = Result.getOrThrow(compileJevEntry(splitTarget, cut, cut))
  expect(splitCompiled.maximumBuyQuantityAtoms['AAPL']).toBe('1000000000')

  // Partial coverage where 1 of 2 shares has a stop consuming (maxOpenRiskMicros - 45bp/2) and the other share is uncovered
  // leaves strictly less than aaplPerShareRiskMicros -> rejects cleanly (0 whole shares affordable).
  const fallbackRiskMicros = (equityMicros * BigInt(v52PortfolioRiskPolicy.riskBudgetBps)) / 10_000n
  const uncoveredHalfFallback = (fallbackRiskMicros + 1n) / 2n
  const partialUncoveredPortfolio = buildPortfolio({
    positions: [nvdaPosBase],
    orders: [
      makeStopOrder(
        'nvda-stop-half',
        OrderSide.Sell,
        '1000000000',
        avgEntry - (maxOpenRiskMicros - uncoveredHalfFallback - (aaplPerShareRiskMicros - 1n)),
      ),
    ],
  })
  const partialUncoveredTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(
          makeJevObservation({ ...base.input, portfolio: partialUncoveredPortfolio, snapshot: cut }),
        ),
        protocol: decodedV52,
      }),
    ),
  )
  expect(partialUncoveredTarget.selectedSymbols).toEqual([])

  // Split stops straddling an underwater mark clamp unrealized loss per stop allocation, so an above-mark stop
  // cannot offset remaining risk on a lower stop:
  // 2 shares at avgEntry with total unrealized loss = 2 * L (L/share).
  // Stop A (1 share) at avgEntry -> entryRisk = 0 -> max(0, 0 - L) = 0.
  // Stop B (1 share) at avgEntry - (maxOpenRiskMicros + L) -> entryRisk = maxOpenRiskMicros + L -> remaining = maxOpenRiskMicros.
  // Total remaining open risk = maxOpenRiskMicros -> leaves 0 headroom (would have falsely admitted if summed before clamping!).
  const perShareUwLoss = aaplPerShareRiskMicros
  const straddlePortfolio = buildPortfolio({
    positions: [
      {
        ...nvdaPosBase,
        unrealizedPnlMicros: (-2n * perShareUwLoss).toString(),
      },
    ],
    orders: [
      makeStopOrder('nvda-straddle-a', OrderSide.Sell, '1000000000', avgEntry),
      makeStopOrder('nvda-straddle-b', OrderSide.Sell, '1000000000', avgEntry - (maxOpenRiskMicros + perShareUwLoss)),
    ],
  })
  const straddleTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(
          makeJevObservation({ ...base.input, portfolio: straddlePortfolio, snapshot: cut }),
        ),
        protocol: decodedV52,
      }),
    ),
  )
  expect(straddleTarget.selectedSymbols).toEqual([])

  // 3. Tight buyingPowerMicros bounds LONG notional to exact 1x BP (2 whole shares) and rejects when < 1 whole share.
  const twoSharesBp = (aaplEntryMicros * 2n).toString()
  const bpLimited = buildPortfolio({
    buyingPowerMicros: twoSharesBp,
    positions: [],
    orders: [],
  })
  const bpTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(makeJevObservation({ ...base.input, portfolio: bpLimited, snapshot: cut })),
        protocol: decodedV52,
      }),
    ),
  )
  expect(bpTarget.selectedSymbols).toEqual(['AAPL'])
  const bpCompiled = Result.getOrThrow(compileJevEntry(bpTarget, cut, cut))
  expect(bpCompiled.maximumBuyQuantityAtoms['AAPL']).toBe('2000000000')

  const bpTiny = buildPortfolio({
    buyingPowerMicros: (aaplEntryMicros - 1n).toString(),
    positions: [],
    orders: [],
  })
  const bpTinyTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(makeJevObservation({ ...base.input, portfolio: bpTiny, snapshot: cut })),
        protocol: decodedV52,
      }),
    ),
  )
  expect(bpTinyTarget.selectedSymbols).toEqual([])

  // 4. A fully-filled stop order cannot act as a zero-risk sentinel covering shares:
  //    only active remaining stop atoms count; uncovered shares fall back conservatively to riskBudgetBps (45bp).
  const zeroRemainingStopPortfolio = buildPortfolio({
    positions: [nvdaPosBase],
    orders: [
      {
        ...makeStopOrder('nvda-stop-filled', OrderSide.Sell, '1000000000', avgEntry),
        status: OrderStatus.Filled,
        filledQuantityAtoms: '1000000000',
      },
      makeStopOrder(
        'nvda-stop-active',
        OrderSide.Sell,
        '1000000000',
        avgEntry - (maxOpenRiskMicros - uncoveredHalfFallback - (aaplPerShareRiskMicros - 1n)),
      ),
    ],
  })
  const zeroRemainingTarget = Result.getOrThrow(
    decideJevEntry(
      nativeJevDecisionEvidence({
        observation: Result.getOrThrow(
          makeJevObservation({ ...base.input, portfolio: zeroRemainingStopPortfolio, snapshot: cut }),
        ),
        protocol: decodedV52,
      }),
    ),
  )
  expect(zeroRemainingTarget.selectedSymbols).toEqual([])
})

test('v53 W2 protocol preserves locked v52 identity, fixes Christmas Eve half-day CycleWindow and post-noon management, and halts post-noon entry inference', () => {
  // v52 remains byte-for-byte immutable after live PAPER activation.
  expect(candidateJevProtocolV52Identity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v52',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    equityPolicyHash: '25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f',
    parameterHash: 'b85d4ed5a22e21c76a984ee5de151c73b2debabd56c67c42de7200e8026cbfee',
    protocolHash: 'e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40',
  })

  // v53 W2 identity and risk-parity/portfolio sizing limits.
  const decodedV53 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV53Document))
  expect(candidateJevProtocolV53Identity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v53',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    equityPolicyHash: v53EquityPolicyHash,
    parameterHash: '85b795f8ee857e5177ec03cf40cdbb60774a99b20276dc28a9a41f196385c5cd',
    protocolHash: 'c4451738ace3d10ad9b2a0a9def5de5b5672f3f4cf37c81abaf18e9c99c4f3a1',
  })
  expect(decodedV53.maximumPositions).toBe(v53MaximumPositions)
  expect(decodedV53.maximumGrossWeight).toBe(v53MaximumGrossWeight)
  expect(decodedV53.maximumSymbolWeight).toBe(v53MaximumSymbolWeight)
  expect(decodedV53.entryCutoffMinutesBeforeClose).toBe(v53EntryCutoffMinutesBeforeClose)
  expect(decodedV53.entryMaxMinutesFromOpen).toBe(v53EntryMaxMinutesFromOpen)
  expect(decodedV53.executionModel).toEqual(v53IntradayExecutionModel)
  expect(decodedV53.candidateSymbols).toContain('MU')
  expect(decodedV53.candidateSymbols).toHaveLength(17)
  expect(equityRiskParityMode(decodedV53)).toEqual({ mode: 'risk-parity', policy: v53RiskParityPolicy })
  expect(portfolioRiskPolicyForProtocol(decodedV53)).toEqual(v53PortfolioRiskPolicy)
  expect(bePolicyForProtocol(decodedV53)).toEqual(v52Be20Policy)
  expect(protectiveStopLimitSlippageBps(decodedV53)).toBe(v51ProtectiveStopLimitSlippageBps)
  expect(targetExtensionMultiplierBpsForProtocol(decodedV53)).toBe(v52TargetExtensionMultiplierBps)
  expect(tradeAnchoredEntryPolicyForProtocol(decodedV53)).toEqual(v52TradeAnchoredEntryPolicy)

  // Schema rejects mismatched entryMaxMinutesFromOpen on v53 or extraneous field on v52.
  expect(
    Result.isFailure(decodeJevProtocol({ ...candidateJevProtocolV53Document, entryMaxMinutesFromOpen: undefined })),
  ).toBe(true)
  expect(
    Result.isFailure(decodeJevProtocol({ ...candidateJevProtocolV52Document, entryMaxMinutesFromOpen: 150 })),
  ).toBe(true)

  // Christmas Eve 2026-12-24 210-minute early-close session (09:30–13:00 ET = 14:30–18:00 UTC):
  // v53 builds a valid CycleWindow (submissionCutoffAt = 12:55 ET) whereas v52's 240m close-anchored cutoff precedes openAt.
  const baseCalendar = nativeJevFixture(
    JevPurpose.Entry,
    '2026-09-04T14:35:02.000Z',
    undefined,
    candidateJevProtocolV53Document,
  ).snapshot.manifest.calendar
  if (baseCalendar.schemaVersion !== 'bayn.alpaca-market-calendar-observation.v2') {
    throw new Error('Expected equity calendar fixture')
  }
  const christmasEveCalendar = {
    ...baseCalendar,
    sessions: [
      {
        date: '2026-12-24' as const,
        openAt: '2026-12-24T14:30:00.000Z',
        closeAt: '2026-12-24T18:00:00.000Z',
      },
    ],
    providerSessions: [
      {
        date: '2026-12-24' as const,
        regularOpenAt: '2026-12-24T14:30:00.000Z',
        regularCloseAt: '2026-12-24T18:00:00.000Z',
        sessionOpenAt: '2026-12-24T13:00:00.000Z',
        sessionCloseAt: '2026-12-24T18:00:00.000Z',
      },
    ],
  }
  const halfDaySession = christmasEveCalendar.sessions[0]!
  expect(jevEquityEntryCutoffMs(decodedV53, halfDaySession)).toBe(Date.parse('2026-12-24T17:00:00.000Z'))
  const v53Policy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(decodedV53.executionModel))
  const v53HalfDayDraft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: 'b'.repeat(64),
        strategyName: 'jev',
        strategyProtocolHash: candidateJevProtocolV53Identity.protocolHash,
        accountId: 'test-account',
        executionPolicy: v53Policy,
      },
      christmasEveCalendar,
      halfDaySession,
    ),
  )
  const v53HalfDayCycle = {
    schemaVersion: 'bayn.autonomous-cycle.v4' as const,
    identity: v53HalfDayDraft.identity,
    window: v53HalfDayDraft.window,
  }
  expect(v53HalfDayCycle.window.submissionCutoffAt).toBe('2026-12-24T17:55:00.000Z')

  // 11:59:02 ET Entry admitted on Christmas Eve; 12:00:00 ET Entry held until 12:55 ET; 12:30:02 ET Manage admitted!
  expect(
    Result.isSuccess(
      jevObservationQuery(
        v53HalfDayCycle,
        decodedV53,
        christmasEveCalendar,
        '2026-12-24T16:59:02.000Z',
        JevPurpose.Entry,
      ),
    ),
  ).toBe(true)
  const noonEntry = jevObservationQuery(
    v53HalfDayCycle,
    decodedV53,
    christmasEveCalendar,
    '2026-12-24T17:00:00.000Z',
    JevPurpose.Entry,
  )
  expect(Result.isFailure(noonEntry)).toBe(true)
  if (Result.isFailure(noonEntry)) {
    expect(noonEntry.failure._tag).toBe('JevAwaitingEvidence')
    expect('availableAt' in noonEntry.failure ? noonEntry.failure.availableAt : undefined).toBe(
      '2026-12-24T17:55:00.000Z',
    )
  }
  expect(
    Result.isSuccess(
      jevObservationQuery(
        v53HalfDayCycle,
        decodedV53,
        christmasEveCalendar,
        '2026-12-24T17:30:02.000Z',
        JevPurpose.Manage,
      ),
    ),
  ).toBe(true)

  // Extended-hours envelope (08:00 ET openAt vs 09:30 ET regularOpenAt) still anchors 150m strictly on 09:30 ET (= 12:00 ET, not 10:30 ET!).
  const extendedRegularCalendar = {
    ...baseCalendar,
    sessions: [
      {
        date: '2026-12-21' as const,
        openAt: '2026-12-21T13:00:00.000Z',
        closeAt: '2026-12-21T21:00:00.000Z',
      },
    ],
    providerSessions: [
      {
        date: '2026-12-21' as const,
        regularOpenAt: '2026-12-21T14:30:00.000Z',
        regularCloseAt: '2026-12-21T21:00:00.000Z',
        sessionOpenAt: '2026-12-21T13:00:00.000Z',
        sessionCloseAt: '2026-12-21T21:00:00.000Z',
      },
    ],
  }
  const extendedSession = extendedRegularCalendar.sessions[0]!
  const extendedDraft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: 'c'.repeat(64),
        strategyName: 'jev',
        strategyProtocolHash: candidateJevProtocolV53Identity.protocolHash,
        accountId: 'test-account',
        executionPolicy: v53Policy,
      },
      extendedRegularCalendar,
      extendedSession,
    ),
  )
  const extendedCycle = {
    schemaVersion: 'bayn.autonomous-cycle.v4' as const,
    identity: extendedDraft.identity,
    window: extendedDraft.window,
  }
  // 11:00 ET (16:00 UTC) must STILL be admitted for Entry (would be wrongly blocked if anchored on 08:00 ET + 150m = 10:30 ET!).
  expect(
    Result.isSuccess(
      jevObservationQuery(
        extendedCycle,
        decodedV53,
        extendedRegularCalendar,
        '2026-12-21T16:00:02.000Z',
        JevPurpose.Entry,
      ),
    ),
  ).toBe(true)
  // 12:00 ET (17:00 UTC) nextEntryWindowReadiness holds until close - 5m (20:55 UTC) without post-noon cycle churn.
  const pmReadiness = Effect.runSync(
    nextEntryWindowReadiness(extendedCycle.identity.cycleId, decodedV53, {
      sessionDate: '2026-12-21',
      calendar: extendedRegularCalendar,
      observedAt: '2026-12-21T17:00:00.000Z',
    }).pipe(
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.die('unused'),
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }),
    ),
  )
  expect(Option.isSome(pmReadiness)).toBe(true)
  if (Option.isSome(pmReadiness)) {
    expect(pmReadiness.value.availableAt).toBe('2026-12-21T20:55:00.000Z')
  }
})

test('v54 W4 protocol preserves locked v53 identity, applies W4 + wideStop90 + DZ20, and prunes DOA proposals before Stage-2 Jev', () => {
  // v53 identity must stay byte-for-byte immutable.
  expect(candidateJevProtocolV53Identity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v53',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    parameterHash: '85b795f8ee857e5177ec03cf40cdbb60774a99b20276dc28a9a41f196385c5cd',
    equityPolicyHash: '4f8dc13a1fa5d0aeaa57d5dcfd4a631c11fc93c955d489a506516aa8724435f6',
    protocolHash: 'c4451738ace3d10ad9b2a0a9def5de5b5672f3f4cf37c81abaf18e9c99c4f3a1',
  })

  // v54 W4 identity, risk-parity/portfolio sizing limits, and generalized alpha filter (MU retained).
  const decodedV54 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV54Document))
  expect(candidateJevProtocolV54Identity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v54',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    parameterHash: '7fa032a0658688842b6784cb7630353ed252ae7a793296cee9f0e357be054e29',
    equityPolicyHash: v54EquityPolicyHash,
    protocolHash: 'c26a9e552267c4461ba84dbe2f6839d4b808ee271b39f20b5b1ca93adc06f6dd',
  })
  expect(decodedV54.maximumPositions).toBe(v54MaximumPositions)
  expect(decodedV54.maximumGrossWeight).toBe(v54MaximumGrossWeight)
  expect(decodedV54.maximumSymbolWeight).toBe(v54MaximumSymbolWeight)
  expect(decodedV54.entryCutoffMinutesBeforeClose).toBe(v53EntryCutoffMinutesBeforeClose)
  expect(decodedV54.entryMaxMinutesFromOpen).toBe(v53EntryMaxMinutesFromOpen)
  expect(decodedV54.executionModel).toEqual(v53IntradayExecutionModel)
  expect(decodedV54.candidateSymbols).toContain('MU')
  expect(decodedV54.candidateSymbols).toHaveLength(17)
  expect(equityRiskParityMode(decodedV54)).toEqual({ mode: 'risk-parity', policy: v54RiskParityPolicy })
  expect(portfolioRiskPolicyForProtocol(decodedV54)).toEqual(v54PortfolioRiskPolicy)
  expect(equityAlphaFilterPolicyForProtocol(decodedV54).excludedModeledRewardRiskMinInclusiveBps).toBe(2_000)
  expect(equityAlphaFilterPolicyForProtocol(decodedV54).wideStopMinimumRewardRiskGate?.stopDistanceAtLeastBps).toBe(90)
  expect(bePolicyForProtocol(decodedV54)).toEqual(v52Be20Policy)
  expect(protectiveStopLimitSlippageBps(decodedV54)).toBe(v51ProtectiveStopLimitSlippageBps)
  expect(targetExtensionMultiplierBpsForProtocol(decodedV54)).toBe(v52TargetExtensionMultiplierBps)
  expect(tradeAnchoredEntryPolicyForProtocol(decodedV54)).toEqual(v52TradeAnchoredEntryPolicy)

  // Pre-Stage-2 DOA proposal pruning: a stop-touched setup skips Stage-2 Jev in v54 (NO_FUNDED_PROPOSALS)
  // while v53 preserves its existing pre-v54 Stage-2 dispatch behavior.
  const touchedBars = [
    [101, 102, 99.5, 101],
    [101, 101.8, 99.0, 100.8], // support bar (low 99.0 -> stop below 99.0; bar 2 touches low 98.5!)
    [100.5, 101.0, 98.5, 100.6],
    [100.6, 102.0, 100.4, 101.5],
    [101.5, 103.5, 101.2, 101.6], // resistance bar (high 103.5)
    [101.6, 102.0, 101.0, 101.8],
  ].map(([open, high, low, close], index) => ({
    minuteBeforeWindowEnd: 6 - index,
    open: open!,
    high: high!,
    low: low!,
    close: close!,
    volume: 10_000,
  }))
  const touchedChart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-12-21T15:00:00.000Z',
      bars: touchedBars,
    }),
  )
  const touchedProjection = candleProjection(touchedChart.bars)
  const boxForIdx = (idx: number) => {
    const bar = touchedProjection.bars[idx]!
    return {
      top: Math.max(0, (bar.high - 2) / touchedProjection.height),
      bottom: Math.min(1, (bar.low + 2) / touchedProjection.height),
      left: Math.max(0, (bar.x - 2) / touchedProjection.width),
      right: Math.min(1, (bar.x + 2) / touchedProjection.width),
    }
  }
  const makeTouchedHandoff = (
    proto: typeof candidateJevProtocolV53Document | typeof candidateJevProtocolV54Document,
  ) => {
    const input = {
      schemaVersion: 'bayn.entry-inference-input.v8' as const,
      numericalState: {
        schemaVersion: proto.inputDefinition,
        webullContext: null,
        entryEconomics: { maximumEntryQuoteDriftBps: 5, maximumEntryLimitSlippageBps: 5 },
        task: { decisionPurpose: 'ENTRY' },
        candidate: {
          symbol: 'AAPL',
          bars1m: touchedBars,
          priceWindow: { expectedBarCount: 60 },
        },
        benchmark: { symbol: 'SPY' },
        relativeSignals: {},
        session: { completedBarWindowEndsAt: '2026-12-21T15:00:00.000Z', observedAt: '2026-12-21T15:00:02.000Z' },
        macro: {
          long: { regime: 'NEUTRAL', multiplierBps: 10_000 },
          short: { regime: 'NEUTRAL', multiplierBps: 10_000 },
        },
      },
      chartSource: { symbol: 'AAPL', windowEndAt: '2026-12-21T15:00:00.000Z', bars: touchedBars },
      protocol: proto,
      funding: {
        bidMicros: '101800000',
        askMicros: '101820000',
        capitalMicros: '100000000000',
        cryptoFeeTier: null,
      },
    }
    const visualRequest = Result.getOrThrow(
      buildChartJevRequest({ chart: touchedChart, protocol: proto, funding: input.funding }),
    )
    const rawVisual: JevResponse = {
      model: proto.model,
      answers: {
        support_present: { type: 'noul', noul: 0.9 },
        support_region: { type: 'box', box: boxForIdx(1), confidence: 0.9 },
        resistance_present: { type: 'noul', noul: 0.9 },
        resistance_region: { type: 'box', box: boxForIdx(4), confidence: 0.9 },
        base_present: { type: 'noul', noul: 0.1 },
        base_region: { type: 'box', box: boxForIdx(0), confidence: 0.1 },
      },
      usage: { input_tokens: 1200, output_tokens: 0 },
    }
    const visual = {
      requestHash: visualRequest.requestHash,
      responseHash: hash(rawVisual),
      startedAt: '2026-12-21T15:00:02.000Z',
      completedAt: '2026-12-21T15:00:02.200Z',
      response: rawVisual,
    }
    return Result.getOrThrow(deriveEntryHandoffDisposition({ input, chart: touchedChart, visualRequest }, visual))
  }
  const v53Disp = makeTouchedHandoff(candidateJevProtocolV53Document)
  const v54Disp = makeTouchedHandoff(candidateJevProtocolV54Document)
  expect(v53Disp.status).toBe('READY')
  expect(v54Disp.status).toBe('NO_FUNDED_PROPOSALS')

  // v55 Wave 3 live S4 identity and wired module policy bindings.
  const decodedV55 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV55Document))
  expect(candidateJevProtocolV55Identity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v55',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    parameterHash: '7d403d104f3e1a5b5b4776b6231fe42ad37ac6da636a2798387f133a5d3ae3cb',
    equityPolicyHash: v55EquityPolicyHash,
    protocolHash: '1e10764aa9574a8b6bee8ef89031e0e74c7c80fe2588de0ecdca6f458cd16d21',
  })
  expect(decodedV55.horizonMinutes).toBe(v55HorizonMinutes)
  expect(decodedV55.maximumHoldingMinutes).toBe(v55MaximumHoldingMinutes)
  expect(decodedV55.maximumPositions).toBe(v55MaximumPositions)
  expect(decodedV55.maximumGrossWeight).toBe(v55MaximumGrossWeight)
  expect(decodedV55.maximumSymbolWeight).toBe(v55MaximumSymbolWeight)
  expect(decodedV55.candidateSymbols).toContain('MU')
  expect(decodedV55.candidateSymbols).toHaveLength(17)
  expect(bePolicyForProtocol(decodedV55)).toEqual(v55UnchokedExitPolicy)
  expect(bePolicyForProtocol(decodedV55).ratchet).toEqual({ kind: 'DISABLED' })
  expect(bePolicyForProtocol(decodedV55).maximumHoldingMinutes).toBe(385)
  expect(equityRiskParityMode(decodedV55)).toEqual({ mode: 'risk-parity', policy: v54RiskParityPolicy })
  expect(executionRiskParityMode(decodedV55)).toEqual({ mode: 'risk-parity', policy: v55ExecutionRiskParityPolicy })
  expect(portfolioRiskPolicyForProtocol(decodedV55)).toEqual(v54PortfolioRiskPolicy)
  expect(probabilityCalibrationPolicyForProtocol(decodedV55)).toBeDefined()
  expect(flowExhaustionGatePolicyForProtocol(decodedV55)).toBeDefined()
  expect(intradayRegimePolicyForProtocol(decodedV55)).toBeDefined()

  // v56 Wave 5 V7_2.5X_CAPPED identity and wired policy bindings.
  const decodedV56 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV56Document))
  expect(candidateJevProtocolV56Identity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v56',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    parameterHash: '51e253c666b26eecde0b00a22cead3005d7e71a8cfc5a8b323078173c9bfb424',
    equityPolicyHash: v56EquityPolicyHash,
    protocolHash: '4673cc8a352140e11a0ddc38494accb6ba1caafe9458d56c9741b43356c6a116',
  })
  expect(decodedV56.decisionDelaySeconds).toBe(v56DecisionDelaySeconds)
  expect(decodedV56.horizonMinutes).toBe(v56HorizonMinutes)
  expect(decodedV56.maximumHoldingMinutes).toBe(v56MaximumHoldingMinutes)
  expect(decodedV56.maximumPositions).toBe(v56MaximumPositions)
  expect(decodedV56.maximumGrossWeight).toBe(v56MaximumGrossWeight)
  expect(decodedV56.maximumSymbolWeight).toBe(v56MaximumSymbolWeight)
  expect(bePolicyForProtocol(decodedV56)).toEqual(v55UnchokedExitPolicy)
  expect(equityRiskParityMode(decodedV56)).toEqual({ mode: 'risk-parity', policy: v56RiskParityPolicy })
  expect(executionRiskParityMode(decodedV56)).toEqual({ mode: 'risk-parity', policy: v56ExecutionRiskParityPolicy })
  expect(portfolioRiskPolicyForProtocol(decodedV56)).toEqual(v56PortfolioRiskPolicy)
  expect(hftOfiGatePolicyForProtocol(decodedV56)).toEqual(v56HftOfiGatePolicy)
  expect(adaptiveStopCollarPolicyForProtocol(decodedV56)).toEqual(v56AdaptiveStopCollarPolicy)
  expect(hftOfiGatePolicyForProtocol(decodedV55)).toBeUndefined()
  expect(adaptiveStopCollarPolicyForProtocol(decodedV55)).toBeUndefined()
})

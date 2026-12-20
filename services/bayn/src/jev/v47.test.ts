import { expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'

import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { makeIntradayCycleDraft, selectIntradayExecutionSession } from '../cycle/runner/calendar-decisions'
import { canonicalHashV1Result } from '../hash'
import { MarketKind } from '../instruments'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { nextJevEntryWindowDueAt } from '../observe-composition/entry-window'
import { quantityScale } from '../quantity'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { verifyJevBatchAdmission } from './batch-admission.test-support'
import { buildChartJevRequest } from './chart-questions'
import { makeCompositeEntryJudgmentRequest } from './composite-questions'
import { compositeEvidenceVersion, compositeQuestionNames } from './composite-scoring'
import { decodeJevResponse, type JevResponse } from './contract'
import { decideJevEntry, selectJevEntryCandidatesFromSupported } from './decision'
import { decodeEntryHandoff } from './entry-inference-evidence'
import {
  entryCompletionFixture,
  entryEvaluationRequestFixture,
  fixtureEntryAnswers,
} from './entry-inference.test-support'
import { makeNativeChartEvidence } from './chart-evidence'
import { jevEntryEconomics } from './entry-economics'
import { hasRequiredRewardRiskRatio, makeEntryProposals, meetsMinimumProtectiveStopDistance } from './entry-proposals'
import { evaluateSupportedEntryProposals } from './entry-questions'
import { nativeJevFixture, jevObservationForSnapshot, nativeJevDecisionEvidence } from './native.test-support'
import { makeJevEntryQuery } from './observation-query'
import {
  candidateJevProtocolV51Document,
  candidateJevProtocolV51Identity,
  decodeJevProtocol,
  defaultJevProtocolDocument as protocol,
  retainedJevProtocolV46Document,
  retainedJevProtocolV49Document,
  retainedJevProtocolV47Document,
} from './protocol'
import { JevPurpose } from './portfolio'
import { compileJevEntry, jevObservationQuery, jevPricingQuery } from './runtime'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { makeShortEntryProposals } from './short-entry'
import { obstructionFixture } from './target-obstruction.test-support'
import {
  equityMacroContext,
  equityRiskParityMode,
  protectiveStopLimitSlippageBps,
  rewardRiskStopLimitSlippageBps,
  v47RiskParityPolicy,
  v51CandidateSymbols,
  v51EntryCutoffMinutesBeforeClose,
  v51EquityPolicyHash,
  v51IntradayExecutionModel,
  v51ProtectiveStopLimitSlippageBps,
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
      if (disposition.status !== 'READY') throw new Error('Missing proposal')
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

import { beforeAll, describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { canonicalHashV1Result } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
import { prepareEntryInferenceInput, type EntryInferenceInput } from './entry-inference-input'
import { JevCandidatePlanStatus, makeJevBatchPlan } from './batch'
import { decideJevEntry, JevEntryTargetSchema, withVerifiedJevTargetCapture } from './decision'
import { makeJevDispatch } from './evaluation'
import { decodeJevEvaluationRequest, type JevEvaluationRequest } from './evidence'
import { prepareClaimedEntry } from './entry-inference'
import { candidateJevProtocolV59Document } from './protocol'
import {
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  xenonV59RequestFromObservation,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput, prewarmV59XenonChartBatch } from './v59-xenon-candidate-request'
import { TechnicalReadiness } from '../market-data/features/technical-contract'
import {
  DEFAULT_ABLATION_TECHNICAL_VALUES,
  attachTechnicalFeatureToCut,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  withObservedWebullBar,
  xenonTestSession,
} from './xenon-observed.test-support'
import { captureXenonWire, xenonDispatches } from './xenon-wire.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

let populated: ReturnType<typeof makeObservedEntryFixture>
beforeAll(() => {
  populated = makeObservedEntryFixture({
    attachTechnicalSymbol: 'AMD',
    patchCut: withObservedWebullBar({
      symbol: 'AMD',
      open: '100',
      high: '102',
      low: '99',
      close: '101.50',
      volume: '25000',
    }),
  })
})

const expectRejected = (input: EntryInferenceInput, label: string) => {
  expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(input)), label).toBe(true)
  expect(Result.isFailure(prepareEntryInferenceInput(input)), label).toBe(true)
}

const record = (value: Schema.Json | undefined) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected an object')
  return value as Record<string, Schema.Json>
}

describe('observed V60 entry evidence', () => {
  test('checks the actual IEX minute for both Webull comparisons, including paired absence', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    const { featureInputs } = built.context
    expect(featureInputs.marketContext).toMatchObject({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
    })
    for (const patch of [
      { webullCloseVsIex: 'ALIGNED' },
      { webullBarAgreement: 'OPPOSES' },
      { webullCloseVsIex: 'UNAVAILABLE', webullBarAgreement: 'UNAVAILABLE' },
    ] as const) {
      const marketContext = { ...featureInputs.marketContext!, ...patch }
      const xenonCandidate = { ...built.context, featureInputs: { ...featureInputs, marketContext } }
      expectRejected({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }, JSON.stringify(patch))
    }
  })

  test('checks each observed field against the complete native window, including depth balance and minute coverage', () => {
    const fixture = makeObservedEntryFixture({ minute: 75, attachTechnicalSymbol: 'AMD' })
    const { entryInput, built } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    const { featureInputs } = built.context
    const market = featureInputs.observedMarket!
    for (const field of Object.keys(market)) {
      const value = field === 'minuteBars' ? 'GAPS' : field === 'technicalAvailability' ? 'MISSING' : 'UNAVAILABLE'
      const observedMarket = { ...market, [field]: value }
      const xenonCandidate = { ...built.context, featureInputs: { ...featureInputs, observedMarket } }
      expectRejected({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }, field)
    }
    const changed = structuredClone(input)
    const indicators = record(record(changed.numericalState['candidate'])['technicalIndicators'])
    record(indicators['rsi14'])['value'] = 2
    expectRejected(changed, 'mismatched RSI')
    delete indicators['rsi14']
    expectRejected(changed, 'missing RSI')
    const book = structuredClone(input)
    record(record(book.numericalState['candidate'])['quote'])['bidSize'] = 7000
    expectRejected(book, 'mismatched non-execution side of quote')
  })

  test('verifies the full current-session chart overlay and safely skips malformed prewarm rows', async () => {
    const fixture = makeObservedEntryFixture({ minute: 45 })
    const { entryInput, built } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    const visibleSessionVwap = [...built.context.visibleSessionVwap]
    visibleSessionVwap[10] = visibleSessionVwap[10]! + 1
    const xenonCandidate = { ...built.context, visibleSessionVwap }
    const altered = { ...input, numericalState: { ...input.numericalState, xenonCandidate } }
    expectRejected(altered, 'forged session overlay')
    await Effect.runPromise(
      prewarmV59XenonChartBatch([
        { ...input, funding: null },
        { ...input, chartSource: null },
        { ...input, protocol: null },
        { ...input, numericalState: null },
        altered,
        input,
      ]),
    )
    expectRejected(altered, 'prewarm must not grant admission')
  })

  test('rejects every incorrect tape literal at both direct build and native ingress', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    const { featureInputs } = built.context
    const tape = featureInputs.tapeContext!
    expect(Object.keys(tape)).toHaveLength(6)
    for (const [field, value] of Object.entries(tape)) {
      expect(value).not.toBe('UNAVAILABLE')
      const tapeContext = { ...tape, [field]: 'UNAVAILABLE' }
      const xenonCandidate = { ...built.context, featureInputs: { ...featureInputs, tapeContext } }
      expectRejected(freezeEvidence({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }), field)
    }
  })

  test('detaches mutable sources and reuses only the verified, frozen request', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const raw = structuredClone(entryInput.input)
    const cold = Result.getOrThrow(prepareEntryInferenceInput(raw))
    expect(cold.body).toBe(entryInput.body)
    expect(cold.requestHash).toBe(entryInput.requestHash)
    expect(Result.getOrThrow(prepareEntryInferenceInput(cold.input))).toBe(cold)
    const warm = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(cold.input))
    expect(warm.jevRequestHash).toBe(built.jevRequestHash)
    expect(Object.isFrozen(warm.context.featureInputs.tapeContext)).toBe(true)
    expect(Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(raw)).jevRequestHash).toBe(warm.jevRequestHash)
    const featureInputs = record(record(raw.numericalState['xenonCandidate'])['featureInputs'])
    record(featureInputs['tapeContext'])['latestPrintVsQuote'] = 'UNAVAILABLE'
    expectRejected(raw, 'same mutable object after a successful verification')
    expect(Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(cold.input))).toBe(warm)
    expect(warm.context.featureInputs.tapeContext?.latestPrintVsQuote).toBe('INSIDE_SPREAD')
  })

  test('missing fact families do not silently turn into defaults', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    for (const field of ['marketContext', 'tapeContext', 'peerContext', 'observedMarket'] as const) {
      const featureInputs = { ...built.context.featureInputs }
      delete featureInputs[field]
      const xenonCandidate = { ...built.context, featureInputs }
      expectRejected({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }, field)
    }
  })

  test('matches real chart slots, horizon coverage, timing and numerical evidence even across gaps', () => {
    const fixture = makeObservedEntryFixture({
      filterBars: (bar) =>
        bar.symbol !== 'AMD' || ![xenonTestSession.at(165), xenonTestSession.at(166)].includes(bar.eventAt),
    })
    const { entryInput, built } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    expect(built.context.featureInputs.observedMarket?.minuteBars).toBe('GAPS')
    expect(built.context.featureInputs.tapeContext?.fifteenMinuteVsPriorShareVolume).toBe('UNAVAILABLE')
    const { input } = entryInput
    expect(Result.isSuccess(prepareEntryInferenceInput(structuredClone(input)))).toBe(true)
    const state = input.numericalState
    const candidate = record(state['candidate'])
    const window = record(candidate['priceWindow'])
    expect(window['observedBarCount']).toBe(28)
    const prices = (patch: Record<string, Schema.Json>) => ({ priceWindow: { ...window, ...patch } })
    for (const patch of [
      prices({ observedBarCount: 30, missingMinuteAt: [] }),
      prices({ missingMinuteAt: [xenonTestSession.at(162), xenonTestSession.at(163)] }),
      prices({ referenceAt: xenonTestSession.at(152) }),
      prices({ rangeHigh: 110 }),
      { returnsBps: { '1': -10, '5': -10, '15': -10, '30': -10 } },
      { minuteLogReturnVolatilityBps: 500 },
      { latestTrade: null },
      { quote: null },
    ]) {
      const changed = { ...input, numericalState: { ...state, candidate: { ...candidate, ...patch } } }
      expectRejected(changed, JSON.stringify(patch))
    }
    const session = record(state['session'])
    for (const observedAt of [xenonTestSession.at(180), xenonTestSession.at(182, 1000)]) {
      expectRejected({ ...input, numericalState: { ...state, session: { ...session, observedAt } } }, observedAt)
    }
  })

  test('validates timestamp offsets before joining the opening history', () => {
    const { entryInput } = buildObservedCandidateRequest(
      makeObservedEntryFixture({ minute: 1 }).owned.verified,
      OBSERVED_ON_FLAGS,
      'AMD',
    )
    const { input } = entryInput
    const [first, last] = input.chartSource.bars
    for (const minuteBeforeWindowEnd of [0, 1.5, 2, 3]) {
      const bars = [first!, { ...last!, minuteBeforeWindowEnd }]
      expectRejected({ ...input, chartSource: { ...input.chartSource, bars } }, String(minuteBeforeWindowEnd))
    }
  })

  test('replays sealed v3 recovered recursive indicators across both recent and pre-120m quiet-minute gaps', () => {
    const gap = { status: TechnicalReadiness.Gap, value: null }
    for (const { minute, gapMinute, ema26Ready, rvReady, macdReady } of [
      { minute: 75, gapMinute: 10, ema26Ready: true, rvReady: true, macdReady: true },
      { minute: 180, gapMinute: 26, ema26Ready: true, rvReady: true, macdReady: true },
      { minute: 180, gapMinute: 145, ema26Ready: true, rvReady: false, macdReady: true },
      { minute: 180, gapMinute: 155, ema26Ready: false, rvReady: false, macdReady: false },
    ]) {
      const fixture = makeObservedEntryFixture({
        minute,
        filterBars: (bar) => bar.symbol !== 'AMD' || bar.eventAt !== xenonTestSession.at(gapMinute),
        patchCut: (cut, { query, bars }) =>
          attachTechnicalFeatureToCut({
            cut,
            query,
            symbol: 'AMD',
            symbolBars: bars.filter((bar) => bar.symbol === 'AMD'),
            definition: 'v3',
            values: {
              ...DEFAULT_ABLATION_TECHNICAL_VALUES,
              ema26PriceMicros: ema26Ready ? DEFAULT_ABLATION_TECHNICAL_VALUES.ema26PriceMicros : gap,
              macdPriceMicros: macdReady ? DEFAULT_ABLATION_TECHNICAL_VALUES.macdPriceMicros : gap,
              macdSignalPriceMicros: macdReady ? DEFAULT_ABLATION_TECHNICAL_VALUES.macdSignalPriceMicros : gap,
              macdHistogramPriceMicros: macdReady ? DEFAULT_ABLATION_TECHNICAL_VALUES.macdHistogramPriceMicros : gap,
              weightedCloseSessionPriceMicros: gap,
              vwapSessionPriceMicros: gap,
              realizedVolatility60ReturnsPpm: rvReady
                ? DEFAULT_ABLATION_TECHNICAL_VALUES.realizedVolatility60ReturnsPpm
                : gap,
            },
            producerRevision: 'b'.repeat(40),
          }),
      })
      const { entryInput, built } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
      const market = built.context.featureInputs.observedMarket!
      expect(market.minuteBars).toBe('GAPS')
      expect(market.technicalAvailability).toBe('PARTIAL_GAPS')
      expect(market.closeVsFastEma).not.toBe('GAP')
      if (ema26Ready) {
        expect(market.closeVsSlowEma).not.toBe('GAP')
      } else {
        expect(market.closeVsSlowEma).toBe('GAP')
      }
      expect(market.macdVsSignal).toBe(macdReady ? 'FAR_ABOVE' : 'GAP')
      expect(market.rsiRegime).not.toBe('GAP')
      expect(market.closeVsSessionVwap).toBe('GAP')
      expect(market.closeVsSessionWeightedClose).toBe('GAP')
      expect(market.realizedVolatility).toBe(rvReady ? 'MODERATE' : 'GAP')
      expect(Result.isSuccess(prepareEntryInferenceInput(structuredClone(entryInput.input)))).toBe(true)

      const tampered = structuredClone(entryInput.input)
      const indicators = record(record(tampered.numericalState['candidate'])['technicalIndicators'])
      record(indicators['ema12PriceUsd'])['value'] = 999
      expectRejected(tampered, `tampered recovered ema12 (m=${minute}, gap=${gapMinute})`)

      const tamperedCoverage = structuredClone(entryInput.input)
      const observedMarket = { ...market, minuteBars: 'COMPLETE' as const }
      const xenonCandidate = {
        ...built.context,
        featureInputs: { ...built.context.featureInputs, observedMarket },
      }
      expectRejected(
        { ...tamperedCoverage, numericalState: { ...tamperedCoverage.numericalState, xenonCandidate } },
        `tampered minuteBars COMPLETE (m=${minute}, gap=${gapMinute})`,
      )
    }
  })
})

const evaluationFixture = () => {
  const fixture = populated
  const { prepared, plan } = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
  const amd = plan.candidates.find((entry) => entry.symbol === 'AMD')
  if (amd?.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected an admitted AMD request')
  return { fixture, plan, prepared, request: amd.request }
}

const reseal = ({ requestId: _, ...rest }: JevEvaluationRequest) => {
  const material = { ...rest, requestHash: Result.getOrThrow(canonicalHashV1Result(rest.request)) }
  return { ...material, requestId: Result.getOrThrow(canonicalHashV1Result(material)) }
}

const extendedCalendar = (close: string) => {
  const date = xenonTestSession.sessionDate
  return Result.getOrThrow(
    normalizeMarketCalendarResult([{ date, session_open: '0400', session_close: '2000', open: '09:30', close }], {
      start: date,
      end: date,
    }),
  )
}

describe('observed V60 evaluation and replay', () => {
  test.each([
    { minute: 1, close: '16:00', duration: 390 },
    { minute: 45, close: '13:00', duration: 210 },
  ])(
    'uses the regular open and $close close inside an extended IEX capture window',
    async ({ minute, close, duration }) => {
      const calendar = extendedCalendar(close)
      expect(calendar.sessions[0]).toMatchObject({
        openAt: xenonTestSession.at(-90),
        closeAt: xenonTestSession.at(450),
      })
      const fixture = makeObservedEntryFixture({ minute, calendar })
      const { prepared, requestedSymbols } = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
      expect(requestedSymbols).toContain('AMD')
      const elapsed = Date.parse(fixture.observedAt) - xenonTestSession.openMs
      for (const candidate of prepared.plan.candidates) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        expect(candidate.request.request.numericalState['session']).toMatchObject({
          minutesSinceOpen: elapsed / 60_000,
          minutesUntilClose: (duration * 60_000 - elapsed) / 60_000,
        })
      }
      const { bodies, outcome } = await captureXenonWire(prepared)
      expect(Result.isSuccess(outcome)).toBe(true)
      expect(bodies).toHaveLength(requestedSymbols.length)
    },
  )

  test('retains the original capture hours in V59 replay', () => {
    const calendar = extendedCalendar('16:00')
    const fixture = makeObservedEntryFixture({
      minute: 45,
      calendar,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const { entryInput } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS)
    const observed = Date.parse(fixture.observedAt)
    expect(entryInput.input.numericalState['session']).toMatchObject({
      minutesSinceOpen: (observed - Date.parse(calendar.sessions[0]!.openAt)) / 60_000,
      minutesUntilClose: (Date.parse(calendar.sessions[0]!.closeAt) - observed) / 60_000,
    })
  })

  test('stops substituted or copied dispatches before the first HTTP request', async () => {
    const { prepared } = prepareObservedBatchRequests(populated, { featureFlags: OBSERVED_ON_FLAGS })
    const other = prepareObservedBatchRequests(makeObservedEntryFixture({ minute: 45 }), {
      featureFlags: OBSERVED_ON_FLAGS,
    }).prepared
    const substituted = xenonDispatches(prepared.plan)
    substituted[0] = xenonDispatches(other.plan)[0]!
    const copied = xenonDispatches(prepared.plan)
    copied[0] = { ...copied[0]! }
    const duplicate = xenonDispatches(prepared.plan)
    duplicate[1] = duplicate[0]!
    for (const dispatches of [substituted, copied, duplicate]) {
      const { bodies, outcome } = await captureXenonWire(prepared, dispatches)
      expect(bodies).toHaveLength(0)
      expect(Result.isFailure(outcome)).toBe(true)
    }
  })

  test('the control journal may rehydrate an identical plan, never a copy that only claims its ID', async () => {
    const { fixture, plan, prepared } = evaluationFixture()
    const replay = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(structuredClone(fixture.observation.payload), structuredClone(plan), {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(replay.plan).not.toBe(plan)
    expect(replay.plan.batchId).toBe(plan.batchId)
    const dispatches = xenonDispatches(replay.plan)
    const rebuilt = await captureXenonWire(prepared, dispatches, replay.plan)
    expect(Result.isSuccess(rebuilt.outcome)).toBe(true)
    expect(rebuilt.bodies).toHaveLength(dispatches.length)
    const copy = await captureXenonWire(prepared, xenonDispatches(plan), Object.freeze({ ...plan }))
    expect(copy.bodies).toHaveLength(0)
    expect(Result.isFailure(copy.outcome)).toBe(true)
  })

  test('dispatch and single-request reproduction verify the supplied payload and identity, not just the claimed hash', () => {
    const { fixture, request } = evaluationFixture()
    const claimedAt = request.observedAt
    const replay = (candidate: JevEvaluationRequest) =>
      reproduceJevRequestFromObservation(candidate, fixture.observation.payload, { featureFlags: OBSERVED_ON_FLAGS })
    expect(Result.isSuccess(replay(structuredClone(request)))).toBe(true)
    expect(Result.isSuccess(makeJevDispatch({ request: structuredClone(request), claimedAt }))).toBe(true)
    const changed = structuredClone(request)
    record(record(changed.request.numericalState['candidate'])['latestTrade'])['size'] = 20
    for (const candidate of [changed, { ...request, requestId: '0'.repeat(64) }]) {
      expect(Result.isFailure(makeJevDispatch({ request: candidate, claimedAt }))).toBe(true)
      expect(Result.isFailure(replay(candidate))).toBe(true)
    }
  })

  test('does not refresh the original observation by moving a valid envelope and claim together', () => {
    const { request } = evaluationFixture()
    const shift = (at: string) => new Date(Date.parse(at) + 1).toISOString()
    const observedAt = shift(request.observedAt)
    const expiresAt = shift(request.expiresAt)
    const changed = reseal({ ...request, observedAt, expiresAt })
    expect(Result.isFailure(decodeJevEvaluationRequest(changed))).toBe(true)
    expect(
      Result.isFailure(
        prepareClaimedEntry({
          requestId: changed.requestId,
          input: changed.request,
          claimedAt: observedAt,
          observedAt,
          expiresAt,
        }),
      ),
    ).toBe(true)
  })

  test('a funded decision replays from the actual HTTP receipts, not an unverified target or chart', async () => {
    const { prepared, fixture, plan } = evaluationFixture()
    const { outcome, bodies } = await captureXenonWire(prepared)
    const batchResult = Result.getOrThrow(outcome).result!
    expect(bodies.length).toBeGreaterThan(0)
    const evidence = {
      observation: fixture.observation.payload,
      batchPlan: plan,
      batchResult,
      decidedAt: batchResult.completedAt,
    }
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toContain('AMD')
    const decode = (input: unknown) =>
      withVerifiedJevTargetCapture(() => Schema.decodeUnknownResult(JevEntryTargetSchema)(input))
    expect(Result.isSuccess(decode(structuredClone(target)).result)).toBe(true)
    const changed = structuredClone(target)
    const amd = changed.evidence.batchPlan.candidates.find((c) => c.symbol === 'AMD')
    if (amd?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing AMD target evidence')
    const inputs = record(record(amd.request.request.numericalState['xenonCandidate'])['featureInputs'])
    record(inputs['peerContext'])['marketAlignment'] = 'OPPOSING'
    expect(Result.isFailure(decode(changed).result)).toBe(true)
  })

  test('locally consistent edits and fresh hashes cannot replace the admitted observation', async () => {
    const { fixture, plan, prepared, request } = evaluationFixture()
    const options = { featureFlags: OBSERVED_ON_FLAGS }
    const observation = structuredClone(fixture.observation.payload)
    expect(Result.isSuccess(reproduceJevTradingSignalBatchEvidence(observation, structuredClone(plan), options))).toBe(
      true,
    )
    const { batchId: _, ...material } = plan
    for (const edit of ['print', 'peer', 'prefix', 'removed']) {
      const changed = structuredClone(request)
      const state = changed.request.numericalState
      const inputs = record(record(state['xenonCandidate'])['featureInputs'])
      if (edit === 'print') {
        record(record(state['candidate'])['latestTrade'])['price'] = 102
        record(inputs['tapeContext'])['latestPrintVsQuote'] = 'ABOVE_ASK'
      } else if (edit === 'peer') {
        record(inputs['peerContext'])['marketAlignment'] = 'OPPOSING'
      } else if (edit === 'prefix') {
        record(inputs['observedMarket'])['sessionRangeLocation'] = 'AT_LOW'
      } else {
        for (const field of ['observedMarket', 'marketContext', 'tapeContext', 'peerContext']) delete inputs[field]
        const exec = record(state['execution'])
        exec['observedRankingMaxSpreadBps'] = null
        exec['effectiveMaximumEntrySpreadBps'] = exec['tradeAnchoredMaxDisplayedIexSpreadBps']!
      }
      const forged = reseal(changed)
      const rehashed = Result.getOrThrow(
        makeJevBatchPlan({
          ...material,
          candidates: plan.candidates.map((entry) => (entry.symbol === 'AMD' ? { ...entry, request: forged } : entry)),
        }),
      )
      expect(rehashed.batchId, edit).not.toBe(plan.batchId)
      expect(Result.isFailure(reproduceJevRequestFromObservation(forged, observation, options)), edit).toBe(true)
      expect(Result.isFailure(reproduceJevTradingSignalBatchEvidence(observation, rehashed, options)), edit).toBe(true)
      const { bodies, outcome } = await captureXenonWire(prepared, xenonDispatches(rehashed), rehashed)
      expect(bodies, edit).toHaveLength(0)
      expect(Result.isFailure(outcome), edit).toBe(true)
    }
  }, 30_000)
})

describe('observed V60 point-in-time sources', () => {
  test('selects IEX prints by nanoseconds rather than the spelling or order of timestamps', () => {
    const {
      owned: { verified },
    } = populated
    const { context, built } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, 'AMD')
    const original = verified.snapshot.trades.find((trade) => trade.symbol === 'AMD')!
    const later = original.eventAt.replace('Z', '000001Z')
    const newTrade = { ...original, eventAt: later, ingestedAt: later, price: 102, sourceOffset: '12345' }
    const trades = [newTrade, ...verified.snapshot.trades]
    const snapshot = { ...verified.snapshot, trades }
    const facts = () => {
      const entry = Result.getOrThrow(xenonV59RequestFromObservation({ ...verified, snapshot }, context))
      return Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entry.input)).jevRequest.state.candidate
    }
    expect(built.jevRequest.state.candidate.tapeContext?.latestPrintVsQuote).toBe('INSIDE_SPREAD')
    expect(facts().tapeContext?.latestPrintVsQuote).toBe('ABOVE_ASK')
    newTrade.price = 99
    trades.reverse()
    expect(facts().tapeContext?.latestPrintVsQuote).toBe('BELOW_BID')
    freezeEvidence(snapshot)
    expect(facts().tapeContext?.latestPrintVsQuote).toBe('BELOW_BID')
    expect(facts()).toEqual(facts())
    expect(Object.isFrozen(built.context.featureInputs)).toBe(true)
  })

  test('rejects wrong-symbol and post-cut IEX ticks even when the observed ranking was already built', () => {
    const {
      owned: { verified },
    } = populated
    const { context } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, 'AMD')
    const { snapshot } = verified
    const future = verified.observedAt.replace('Z', '000001Z')
    const quote = snapshot.latestQuotes['AMD']!
    for (const change of [
      { ingestedAt: future },
      { symbol: 'MSFT' },
      { marketSession: 'pre' as const },
      { delayClass: 'delayed_15m_consolidated' as const },
    ]) {
      const latestQuotes = { ...snapshot.latestQuotes, AMD: { ...quote, ...change } }
      expect(
        Result.isFailure(
          xenonV59RequestFromObservation({ ...verified, snapshot: { ...snapshot, latestQuotes } }, context),
        ),
      ).toBe(true)
    }
    for (const change of [{ ingestedAt: future }, { marketSession: 'pre' as const }]) {
      const trades = snapshot.trades.map((t) => (t.symbol === 'AMD' ? { ...t, ...change } : t))
      expect(
        Result.isFailure(xenonV59RequestFromObservation({ ...verified, snapshot: { ...snapshot, trades } }, context)),
      ).toBe(true)
    }
  })

  test('rejects shared SPY lookahead in both the benchmark and the peer index on a reused mutable source', () => {
    const {
      owned: { verified },
    } = populated
    const { context } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, 'AMD')
    const snapshot = structuredClone(verified.snapshot)
    const spy = snapshot.bars.find((b) => b.symbol === 'SPY' && b.eventAt === xenonTestSession.at(180))!
    const facts = () => {
      const entry = Result.getOrThrow(xenonV59RequestFromObservation({ ...verified, snapshot }, context))
      return Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entry.input)).jevRequest.state.candidate
    }
    expect(facts().peerContext?.coverage).toBe('FULL')
    Object.assign(spy, { close: 1, low: 1 })
    expect(facts().marketContext?.benchmarkRegime).toBe('STRONG_HEADWIND')
    const { universeSymbolHash } = spy
    const { symbols } = snapshot.manifest
    Object.assign(snapshot.manifest, { symbols: symbols.filter((symbol) => symbol !== 'SPY') })
    expect(facts().peerContext?.coverage).toBe('SPARSE')
    expect(facts().marketContext?.benchmarkRegime).toBe('UNAVAILABLE')
    Object.assign(snapshot.manifest, { symbols })
    Object.assign(spy, { universeSymbolHash: '0'.repeat(64) })
    expect(facts().peerContext?.coverage).toBe('SPARSE')
    expect(facts().marketContext?.benchmarkRegime).not.toBe('STRONG_HEADWIND')
    Object.assign(spy, { universeSymbolHash, ingestedAt: verified.observedAt.replace('Z', '000001Z') })
    const rejected = facts()
    expect(rejected.peerContext?.coverage).toBe('SPARSE')
    expect(rejected.marketContext?.benchmarkRegime).not.toBe('STRONG_HEADWIND')
    freezeEvidence(snapshot)
    expect(facts()).toEqual(rejected)
  })
})

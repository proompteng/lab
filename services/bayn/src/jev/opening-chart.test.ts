import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { buildOpeningChartRequest, OpeningChartHistorySchema, type OpeningChartHistory } from './opening-chart'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, retainedRollingV59Document } from './protocol'
import { makeJevTradingSignalBatch, xenonV59RequestFromObservation } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'

const historyCalendar = Result.getOrThrow(
  normalizeMarketCalendarResult(
    [
      { session_open: '0930', session_close: '1300', date: '2026-09-03', open: '09:30', close: '13:00' },
      { session_open: '0930', session_close: '1600', date: '2026-09-04', open: '09:30', close: '16:00' },
    ],
    { start: '2026-09-03', end: '2026-09-04' },
  ),
)

const opening = (minute = 1, trending = true, firstOpen = 100, document = retainedRollingV59Document) => {
  const { calendar } = streamingFixtureRequest()
  const open = Date.parse('2026-09-04T13:30:00.000Z')
  const observedAt = new Date(open + (minute + 1) * 60000 + 1000).toISOString()
  // The final decision can finish an opening pair only after a verified first fill.
  const prior = minute === 3 ? ({ filledSymbol: 'AAPL', filledSide: 'SHORT' } as const) : undefined
  const portfolio = xenonOpeningPortfolioAt(observedAt, prior)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const constant = (value: number) => Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, value]))
  const raw = makeIntradayMomentumTestSnapshot(protocol, query, constant(0.002), 100, constant(1000))
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: 100.2,
        ...(Date.parse(bar.eventAt) === open ? { open: firstOpen, high: Math.max(bar.high, firstOpen) } : {}),
      })),
    },
    query,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const payload = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      ...(prior === undefined ? {} : { xenonFilledSymbols: [prior.filledSymbol] }),
      protocol,
      snapshot,
      ...v59SessionFixture(query.candidateSymbols, accountId, observedAt, open, true, trending),
    }),
  ).payload
  const observation = Result.getOrThrow(ownJevObservation(payload)).verified
  const [ctx] = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
  if (ctx === undefined) throw new Error('Missing opening context')
  const symbol = ctx.order.symbol
  const close = Date.parse('2026-09-03T17:00:00.000Z')
  const history = Schema.decodeUnknownSync(OpeningChartHistorySchema)({
    calendar: historyCalendar,
    prior: Array.from({ length: 30 }, (_, i) => ({
      symbol,
      minute: i - 30,
      eventAt: new Date(close + (i - 30) * 60000).toISOString(),
      ingested: close,
      final: true,
      open: 99,
      high: 100,
      low: 98,
      close: trending ? 99 : 100,
      volume: 1000,
    })),
  })
  const build = (override: Partial<OpeningChartHistory> = {}) =>
    buildOpeningChartRequest(observation, ctx, { ...history, ...override })
  return { observation, ctx, build, history, symbol }
}

test.each([1, 2, 3])('augments only the chart at opening minute %i', (minute) => {
  const { observation, ctx, build, history } = opening(minute)
  const control = () =>
    Result.getOrThrow(
      buildV59XenonJevRequestFromEntryInput(Result.getOrThrow(xenonV59RequestFromObservation(observation, ctx)).input),
    )
  const original = control()
  const result = Result.getOrThrow(build())
  expect(result.controlRequestHash).toBe(original.jevRequestHash)
  expect(result.requestHash).not.toBe(original.jevRequestHash)
  const live = opening(minute, true, 100, candidateJevProtocolV59Document)
  const prepared = Result.getOrThrow(xenonV59RequestFromObservation(live.observation, live.ctx)).input
  const rendered = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(prepared))
  expect(rendered.jevRequestHash).toBe(result.requestHash)
  expect(result.priorCount).toBe(30)
  expect(result.corporateActionCoverage).toBe('UNAVAILABLE')
  expect(Result.getOrThrow(build({ prior: history.prior.toReversed() })).requestHash).toBe(result.requestHash)
  expect(control().jevRequestHash).toBe(original.jevRequestHash)
})

test('accepts F3 opening contexts and rejects mismatched minutes and non-opening tags', () => {
  const { ctx, build, observation, history } = opening(1, false)
  expect(ctx.order.tag.startsWith('F3_W1A_')).toBeTrue()
  expect(Result.isSuccess(build())).toBeTrue()
  expect(Result.isFailure(buildOpeningChartRequest(observation, { ...ctx, signalMinute: 2 }, history))).toBeTrue()
  expect(
    Result.isFailure(
      buildOpeningChartRequest(observation, { ...ctx, order: { ...ctx.order, tag: 'F3_W1B_ETF' } }, history),
    ),
  ).toBeTrue()
})

test('quarantines large opening gaps without corporate action evidence', () => {
  const live = opening(1, true, 130, candidateJevProtocolV59Document)
  expect(Result.isFailure(xenonV59RequestFromObservation(live.observation, live.ctx))).toBeTrue()
  const { build } = opening(1, true, 130)
  const result = build()
  if (Result.isSuccess(result)) throw new Error('Expected a discontinuity')
  expect(result.failure.message).toContain('discontinuity')
})

test('rejects missing closing history and never renders a two-bar substitute for the active opening', () => {
  const { observation, ctx } = opening(1, true, 100, candidateJevProtocolV59Document)
  const missing = { ...observation, xenonHistory: [] }
  expect(Result.isFailure(xenonV59RequestFromObservation(missing, ctx))).toBeTrue()
  const request = Result.getOrThrow(xenonV59RequestFromObservation(observation, ctx)).input
  const tampered = JSON.parse(JSON.stringify(request))
  delete tampered.numericalState.xenonCandidate.openingHistory
  expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tampered))).toBeTrue()
})

test('requires the preceding session close and ignores unavailable bars without padding', () => {
  const {
    history: { calendar, prior },
    build,
    observation,
  } = opening()
  const close = prior.at(-1)!
  const late = Date.parse(observation.snapshot.manifest.observedAt) + 1
  const sparse = [prior[0]!, close]
  expect(
    Result.getOrThrow(build({ prior: [...sparse, { ...prior[1]!, final: false }, { ...prior[2]!, ingested: late }] }))
      .priorCount,
  ).toBe(2)
  expect(Result.isFailure(build({ calendar: { ...calendar, normalizedResponseHash: '0'.repeat(64) } }))).toBeTrue()
  for (const invalid of [
    [],
    [...prior, close],
    prior.slice(0, -1),
    [{ ...close, ingested: late }],
    [{ ...close, close: 98 }],
    [{ ...close, eventAt: '2026-09-03T19:59:00.000Z' }],
  ]) {
    expect(Result.isFailure(build({ prior: invalid }))).toBeTrue()
  }
})

test('requires causal coverage when supplied and rejects a split across the opening', () => {
  const { build, symbol, observation } = opening()
  const session = observation.snapshot.manifest.sessionDate
  const asOf = observation.snapshot.manifest.observedAt
  const corporateActions = Schema.decodeUnknownSync(OpeningChartHistorySchema.fields.corporateActions)({
    schemaVersion: 'bayn.v48-corporate-actions.v1',
    asOf,
    calendar: [session],
    coverage: { [symbol]: { from: session, through: session } },
    events: [],
  })
  expect(Result.getOrThrow(build({ corporateActions })).corporateActionCoverage).toBe('VERIFIED')
  expect(
    Result.isFailure(build({ corporateActions: { ...corporateActions, asOf: '2026-09-05T10:00:00.000Z' } })),
  ).toBeTrue()
  expect(
    Result.isFailure(
      build({
        corporateActions: {
          ...corporateActions,
          events: [{ symbol, session, knownAt: asOf, kind: 'split', split: { fromShares: 1, toShares: 3 } }],
        },
      }),
    ),
  ).toBeTrue()
})

test('excludes only a candidate missing minute 2 during opening grace minute 3 instead of failing the batch', () => {
  const { calendar } = streamingFixtureRequest()
  const open = Date.parse('2026-09-04T13:30:00.000Z')
  const observedAt = new Date(open + 4 * 60_000 + 1_000).toISOString()
  const expiresAt = new Date(Date.parse(observedAt) + candidateJevProtocolV59Document.inferenceValidityMs).toISOString()
  const prior = { filledSymbol: 'AAPL', filledSide: 'SHORT' } as const
  const portfolio = xenonOpeningPortfolioAt(observedAt, prior)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
  const constant = (value: number) => Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, value]))
  const raw = makeIntradayMomentumTestSnapshot(protocol, query, constant(0.002), 100, constant(1000))
  const full = streamingFixtureFromRaw({ ...raw, bars: raw.bars.map((bar) => ({ ...bar, close: 100.2 })) }, query)
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const sessionFx = v59SessionFixture(query.candidateSymbols, accountId, observedAt, open, true, true)
  const baselinePayload = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      xenonFilledSymbols: [prior.filledSymbol],
      protocol,
      snapshot: full.snapshot,
      ...sessionFx,
    }),
  ).payload
  const baselineObs = Result.getOrThrow(ownJevObservation(baselinePayload)).verified
  const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(baselineObs, { graceMinutes: 2 }))
  const target = contexts[0]
  if (target === undefined) throw new Error('Expected at least one opening grace candidate')

  const minute2Ms = open + 2 * 60_000
  const holeSnapshot = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars
        .map((bar) => ({ ...bar, close: 100.2 }))
        .filter((bar) => !(bar.symbol === target.order.symbol && Date.parse(bar.eventAt) === minute2Ms)),
    },
    query,
  ).snapshot
  const holePayload = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      xenonFilledSymbols: [prior.filledSymbol],
      protocol,
      snapshot: holeSnapshot,
      ...sessionFx,
    }),
  ).payload
  const holeObs = Result.getOrThrow(ownJevObservation(holePayload)).verified
  const holeCtx = Result.getOrThrow(xenonEntryOrdersWithFeatures(holeObs, { graceMinutes: 2 })).find(
    (entry) => entry.order.symbol === target.order.symbol,
  )
  if (holeCtx === undefined) throw new Error('Expected target context in hole observation')
  expect(Result.isFailure(xenonV59RequestFromObservation(holeObs, holeCtx))).toBeTrue()

  const plan = Result.getOrThrow(
    makeJevTradingSignalBatch({ observation: holePayload, expiresAt, planVersion: JevBatchPlanVersion.V8 }),
  )
  const excludedTarget = plan.candidates.find((c) => c.symbol === target.order.symbol)
  expect(excludedTarget).toMatchObject({
    status: JevCandidatePlanStatus.Excluded,
    reason: JevEntryExclusion.DeterministicSignal,
  })
  expect(plan.candidates.some((c) => c.status === JevCandidatePlanStatus.Requested)).toBeTrue()
})

test('excludes only the symbol missing closingBars at minute 1 while keeping other candidates eligible', () => {
  const { calendar } = streamingFixtureRequest()
  const open = Date.parse('2026-09-04T13:30:00.000Z')
  const observedAt = new Date(open + 2 * 60_000 + 1_000).toISOString()
  const expiresAt = new Date(Date.parse(observedAt) + candidateJevProtocolV59Document.inferenceValidityMs).toISOString()
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
  const constant = (value: number) => Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, value]))
  const raw = makeIntradayMomentumTestSnapshot(protocol, query, constant(0.002), 100, constant(1000))
  const { snapshot } = streamingFixtureFromRaw(
    { ...raw, bars: raw.bars.map((bar) => ({ ...bar, close: 100.2 })) },
    query,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const sessionFx = v59SessionFixture(query.candidateSymbols, accountId, observedAt, open, true, true)
  const fullPayload = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      ...sessionFx,
    }),
  ).payload
  const fullObs = Result.getOrThrow(ownJevObservation(fullPayload)).verified
  const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(fullObs, { graceMinutes: 2 }))
  if (contexts.length < 2) throw new Error('Expected multiple opening candidates')
  const droppedSymbol = contexts[0]!.order.symbol
  const lastDay = sessionFx.xenonHistory.at(-1)!
  const { closingBars: _dropped, ...withoutClosing } = lastDay.symbols[droppedSymbol]!
  const partialHistory = [
    ...sessionFx.xenonHistory.slice(0, -1),
    { ...lastDay, symbols: { ...lastDay.symbols, [droppedSymbol]: withoutClosing } },
  ]
  const partialPayload = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory: partialHistory,
      equityShortEligibility: sessionFx.equityShortEligibility,
    }),
  ).payload
  const plan = Result.getOrThrow(
    makeJevTradingSignalBatch({ observation: partialPayload, expiresAt, planVersion: JevBatchPlanVersion.V8 }),
  )
  expect(plan.candidates.find((c) => c.symbol === droppedSymbol)).toMatchObject({
    status: JevCandidatePlanStatus.Excluded,
    reason: JevEntryExclusion.DeterministicSignal,
  })
  const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
  expect(requested.length).toBeGreaterThanOrEqual(1)
  expect(requested.every((c) => c.symbol !== droppedSymbol)).toBeTrue()
  expect(requested.some((c) => c.symbol === 'AMZN')).toBeTrue()
})

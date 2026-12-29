import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { v52CandidateSymbols } from '../../src/jev/v47-equity-policy'
import { evaluateV59XenonJevFilter, type V59XenonFilterDecision } from '../../src/jev/v59-xenon-jev-questions'
import { makeV59Response, v59SessionFixture } from '../../src/jev/v59-xenon-cutover.test-support'
import { streamingFixtureRequest } from '../../src/testing/streaming-market-fixture'
import { OpeningSessionSchema, prepareOpeningPair } from './opening-chart-study'
import { replayOpeningGate, scoreOpeningConviction, summarizeOpeningConviction, tailShape } from './opening-conviction'
import { replayOpeningArchive } from './replay-opening-conviction'

test('rejects an unverified archive before extracting the replay', () => {
  expect(() => replayOpeningArchive(Buffer.from('altered'), '0'.repeat(64))).toThrow('SHA-256 mismatch')
})

const decision: V59XenonFilterDecision = {
  symbol: 'NVDA',
  tag: 'F1_DIR_SEMI',
  side: 'LONG',
  admitted: false,
  rejectionReason: 'BIMODAL_SCORE_RISK',
  tier: null,
  catalystBand: 'YES',
  excursionBand: 'YES',
  redFlagBand: 'UNCERTAIN',
  maxRedFlagMicros: 530_000n,
  maxScoreLowerTailMicros: 360_000n,
  compositeQualityMicros: 702_671n,
}

test('the original low-tail rule differs from a two-peak test', () => {
  const flat = tailShape({ '0': 0.1, '1': 0.25, '2': 0.35, '3': 0.2, '4': 0.1 })
  expect(flat).toEqual({ tail: 0.35, blocked: true, twoPeaks: false })
  expect(tailShape({ '0': 0.3, '1': 0.1, '2': 0.1, '3': 0.2, '4': 0.3 })).toEqual({
    tail: 0.4,
    blocked: true,
    twoPeaks: true,
  })
  expect(replayOpeningGate({ ...decision, compositeQualityMicros: 720_000n }, 'shape', flat.twoPeaks).admitted).toBe(
    true,
  )
  expect(replayOpeningGate(decision, 'shape', true)).toEqual(decision)
})

test('removing the low tail alone still applies the Monday NVDA floor', () => {
  expect(replayOpeningGate(decision, 'noTail', false)).toMatchObject({
    admitted: false,
    rejectionReason: 'MIDDLE_BAND_UNCERTAIN',
  })
  expect(replayOpeningGate({ ...decision, compositeQualityMicros: 720_000n }, 'noTail', false)).toMatchObject({
    admitted: true,
    tier: 'CAUTIOUS_STANDARD',
  })
  for (const rejectionReason of [
    'RED_FLAG_VETO',
    'UNREADABLE_CHART',
    'REGIME_EXHAUSTION',
    'FAIL_CLOSED_API_ERROR',
  ] as const) {
    const rejected = { ...decision, rejectionReason }
    expect(replayOpeningGate(rejected, 'noTail', false)).toEqual(rejected)
  }
})

test('catalyst and composite ablations are isolated from each other and earlier gates', () => {
  const mixed: V59XenonFilterDecision = {
    ...decision,
    rejectionReason: 'BOTH_CORE_UNCERTAIN',
    maxScoreLowerTailMicros: 0n,
    catalystBand: 'UNCERTAIN',
    excursionBand: 'UNCERTAIN',
    redFlagBand: 'NO',
    maxRedFlagMicros: 0n,
    compositeQualityMicros: 650_000n,
  }
  expect(replayOpeningGate(mixed, 'noCatalystGate', false).admitted).toBe(false)
  expect(replayOpeningGate(mixed, 'noCompositeFloor', false).admitted).toBe(false)
  expect(replayOpeningGate(mixed, 'neitherFloorNorCatalyst', false).admitted).toBe(true)
  expect(replayOpeningGate(decision, 'neitherFloorNorCatalyst', false)).toEqual(decision)
})

test('vetoOnly matches production VETO_ONLY and unfiltered admits every leg', () => {
  expect(replayOpeningGate(decision, 'vetoOnly', false)).toEqual({
    ...decision,
    admitted: true,
    rejectionReason: null,
    tier: null,
  })
  expect(replayOpeningGate(decision, 'vetoOnly', true)).toEqual(decision)
  for (const rejectionReason of [
    'RED_FLAG_VETO',
    'UNREADABLE_CHART',
    'REGIME_EXHAUSTION',
    'FAIL_CLOSED_API_ERROR',
  ] as const) {
    const vetoed = { ...decision, rejectionReason }
    expect(replayOpeningGate(vetoed, 'vetoOnly', false)).toEqual(vetoed)
    expect(replayOpeningGate(vetoed, 'unfiltered', false)).toEqual({
      ...vetoed,
      admitted: true,
      rejectionReason: null,
      tier: null,
    })
  }
  const lowConviction: V59XenonFilterDecision = {
    ...decision,
    rejectionReason: 'THESIS_UNSUPPORTED',
    catalystBand: 'NO',
  }
  expect(replayOpeningGate(lowConviction, 'vetoOnly', false)).toEqual({
    ...lowConviction,
    admitted: true,
    rejectionReason: null,
    tier: null,
  })
})

test('summarizeOpeningConviction separates eligible vs admitted legs, gap-through censoring, concentration and vetoOnlyVsUnfiltered', () => {
  const { sessionDate, calendar } = streamingFixtureRequest()
  const open = Date.parse('2026-09-04T13:30:00Z')
  const observedAtMs = open + 122_000
  const { xenonHistory } = v59SessionFixture(
    v52CandidateSymbols,
    'paper',
    new Date(observedAtMs).toISOString(),
    open,
    true,
  )
  const priorSession = {
    date: '2026-09-03',
    regularOpenAt: '2026-09-03T13:30:00.000Z',
    regularCloseAt: '2026-09-03T17:00:00.000Z',
    sessionOpenAt: '2026-09-03T13:30:00.000Z',
    sessionCloseAt: '2026-09-03T17:00:00.000Z',
  }
  const bar = (
    symbol: string,
    minute: number,
    overrides?: { open?: number; high?: number; low?: number; close?: number },
  ) => {
    const start = (minute < 0 ? Date.parse(priorSession.regularCloseAt) : open) + minute * 60_000
    return {
      symbol,
      minute,
      eventAt: new Date(start).toISOString(),
      ingested: start + 60_000,
      final: true,
      open: overrides?.open ?? 100,
      high: overrides?.high ?? 102,
      low: overrides?.low ?? 99,
      close: overrides?.close ?? 101,
      volume: 5000,
    }
  }
  const dayBars = v52CandidateSymbols.flatMap((symbol) =>
    Array.from({ length: 122 }, (_, minute) => bar(symbol, minute)),
  )
  const session = Schema.decodeUnknownSync(OpeningSessionSchema)({
    calendar: { ...calendar, providerSessions: [priorSession, ...calendar.providerSessions] },
    sessionDate,
    xenonHistory,
    observedAtMs,
    equityMicros: '92905770000',
    spreads: Object.fromEntries(v52CandidateSymbols.map((symbol) => [symbol, 2])),
    bars: dayBars,
    prior: v52CandidateSymbols.flatMap((symbol) => [bar(symbol, -1), bar(symbol, -2)]),
  })
  const pairs = prepareOpeningPair(session)
  expect(pairs.length).toBeGreaterThanOrEqual(2)
  const responses = new Map<string, unknown>()
  for (const [idx, pair] of pairs.entries()) {
    const raw = makeV59Response(
      pair.candidate.request,
      idx === 0 ? { exhaustionChase: 0.9 } : { catalyst: 0.5, excursion: 0.5 },
    )
    const prodVeto = evaluateV59XenonJevFilter({
      symbol: pair.order.symbol,
      tag: pair.features.tag,
      side: pair.features.side,
      request: pair.candidate.request,
      rawResponse: raw,
      admission: 'VETO_ONLY',
    })
    expect(prodVeto.admitted).toBe(idx !== 0)
    responses.set(pair.candidate.requestHash, raw)
  }

  const scored = scoreOpeningConviction(session, pairs, 'candidate', responses)
  const summary = summarizeOpeningConviction([scored])
  expect(summary.excursion30m.reduce((total, group) => total + group.count, 0)).toBe(pairs.length)
  for (const group of summary.excursion30m) {
    const counts = Object.values(group.outcomes)
    expect(counts.reduce((x, y) => x + y, 0)).toBe(group.count)
    expect(group.outcomes.UNOBSERVED).toBe(0)
  }
  const vetoVariant = summary.variants.find((v) => v.variant === 'vetoOnly')!
  const unfilteredVariant = summary.variants.find((v) => v.variant === 'unfiltered')!
  expect(vetoVariant.eligibleLegs).toBe(pairs.length - 1)
  expect(unfilteredVariant.eligibleLegs).toBe(pairs.length)
  expect(unfilteredVariant.admittedLegs).toBeGreaterThan(0)
  expect(unfilteredVariant.markedOnly?.topSymbol).not.toBeNull()
  // On 2026-09-04 TAF is active (pause is 2026-10-01..2026-12-31), so 2027-01-04 resumed-TAF fees match session fees.
  expect(unfilteredVariant.markedOnly?.resumedTaf2027NetUsd).toBe(unfilteredVariant.markedOnly!.netUsd)
  expect(summary.vetoOnlyVsUnfiltered.vetoedLegs).toBe(1)
  expect(summary.vetoOnlyVsUnfiltered.vetoedLegDetails[0]?.rejectionReason).toBe('RED_FLAG_VETO')
  expect(summary.vetoOnlyVsUnfiltered.matchedMarkedDates).toBe(1)
})

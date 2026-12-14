import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { replayV48ShadowDecision } from '../intraday-replay/v48'
import type { IsoDate } from '../schemas'
import { replayIntradayCore, type IntradayBar } from '../strategy/deterministic-intraday-core'
import { bar } from '../strategy/deterministic-intraday-core/core-test-support'
import { JevClient } from './client'
import { v48EquityMarketProfile as market } from './markets'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import type { V48CorporateActionEvent, V48CorporateActions } from './v48-corporate-actions'
import { decodeV48Cut, prepareV48Cut, type V48Cut } from './v48-cut'
import { v48InventoryHash, manageV48HeldRiskWithoutContinuity } from './v48-management'
import { runPreparedV48Cut } from './v48-runtime'
import { settleV48ShadowDay, v48Hash, v48Tape, type V48NativeSource, type V48ShadowDay } from './v48-source'
import {
  atCut,
  clientFor,
  completedHalf,
  corporateActionsFor,
  feedFor,
  full,
  holdingCut,
  prepare,
  priorDates,
  priorSource,
  runCut,
  shadowHistory,
  stamp,
  v48Cut,
} from './v48.test-support'

const notCalled = () => {
  throw new Error('Entry lane must not run')
}

interface SplitSpec {
  readonly symbol: string
  readonly session: IsoDate
  readonly fromShares: number
  readonly toShares: number
  readonly knownAt?: string
}

const scaleNativeBar = <T extends IntradayBar>(item: T | null, priceScale: number, volumeScale: number): T | null =>
  item === null
    ? null
    : {
        ...item,
        open: item.open * priceScale,
        high: item.high * priceScale,
        low: item.low * priceScale,
        close: item.close * priceScale,
        vwap: item.vwap * priceScale,
        volume: item.volume * volumeScale,
      }

const scaleNativePanel = <T extends IntradayBar>(
  panel: Readonly<Record<string, readonly (T | null)[]>>,
  ratioFor: (symbol: string) => { readonly price: number; readonly volume: number },
): Record<string, (T | null)[]> =>
  Object.fromEntries(
    Object.entries(panel).map(([symbol, series]) => {
      const { price, volume } = ratioFor(symbol)
      return [
        symbol,
        price === 1 && volume === 1 ? [...series] : series.map((item) => scaleNativeBar(item, price, volume)),
      ]
    }),
  )

/**
 * Transform a constant-basis native source into the raw pre/post-split share basis implied by `splits`
 * relative to `referenceSession` (where the reference world trades at 1x).
 * For any split effective on `s > source.calendar.date` (up to `referenceSession`), `source` is pre-split:
 *   rawPrice = refPrice * (toShares / fromShares), rawVolume = refVolume * (fromShares / toShares).
 * For `source.previousClose`, splits on `s >= source.calendar.date` are still ahead of the prior close.
 */
const applyRawSplitWorld = (
  source: V48NativeSource,
  splits: readonly SplitSpec[],
  referenceSession: IsoDate,
  extraDates: readonly IsoDate[] = [],
): V48NativeSource => {
  const date = source.calendar.date
  const rawRatio = (symbol: string, inclusive: boolean) => {
    let price = 1
    let volume = 1
    for (const split of splits) {
      if (split.symbol !== symbol) continue
      const inFuture = inclusive ? split.session >= date : split.session > date
      if (inFuture && split.session <= referenceSession) {
        price *= split.toShares / split.fromShares
        volume *= split.fromShares / split.toShares
      } else if (
        !inFuture &&
        split.session > referenceSession &&
        (inclusive ? split.session <= date : split.session <= date)
      ) {
        price *= split.fromShares / split.toShares
        volume *= split.toShares / split.fromShares
      }
    }
    return { price, volume }
  }
  const visibleEvents: V48CorporateActionEvent[] = splits
    .filter((split) => split.session <= date)
    .map((split) => ({
      symbol: split.symbol,
      session: split.session,
      knownAt: split.knownAt ?? `${split.session}T12:00:00.000Z`,
      kind: 'split' as const,
      split: { fromShares: split.fromShares, toShares: split.toShares },
    }))
  return {
    ...source,
    corporateActions: corporateActionsFor(date, source.observedAt, visibleEvents, extraDates),
    previousClose: Object.fromEntries(
      Object.entries(source.previousClose).map(([symbol, close]) => [
        symbol,
        close === null ? null : close * rawRatio(symbol, true).price,
      ]),
    ),
    ...(source.preOpen === undefined
      ? {}
      : { preOpen: scaleNativePanel(source.preOpen, (symbol) => rawRatio(symbol, false)) }),
    one: scaleNativePanel(source.one, (symbol) => rawRatio(symbol, false)),
    five: scaleNativePanel(source.five, (symbol) => rawRatio(symbol, false)),
  }
}

const settleSplitHistory = (
  splits: readonly SplitSpec[],
  referenceSession: IsoDate = '2026-11-27',
  count = 40,
): V48ShadowDay[] => {
  const days: V48ShadowDay[] = []
  for (let i = 0; i < count; i++) {
    const raw = applyRawSplitWorld(priorSource(i), splits, referenceSession)
    days.push(Result.getOrThrow(settleV48ShadowDay(raw, days)))
  }
  return days
}

const runWithHistory = (cut: V48Cut, days: readonly V48ShadowDay[]) => {
  const prepared = prepare(cut, cut.source.observedAt, [...days])
  return Effect.runPromise(
    atCut(
      cut.source.observedAt,
      runPreparedV48Cut(prepared, feedFor(cut), () => Effect.void).pipe(
        Effect.provideService(JevClient, clientFor(cut)),
      ),
    ),
  ).then((result) => ({ prepared, result }))
}

test('14-session opening forward and historical splits reproduce raw contamination and restore exact equivalence', async () => {
  const baseDays = shadowHistory()
  const baseCut1 = v48Cut(1, 1)
  const baseCut5 = v48Cut(5, 1)
  const ref1 = await runWithHistory(baseCut1, baseDays)
  const ref5 = await runWithHistory(baseCut5, baseDays)

  // 1) Forward 2-for-1 split effective TODAY (2026-11-27) on AMD.
  const todayFwdSplits: SplitSpec[] = [{ symbol: 'AMD', session: '2026-11-27', fromShares: 1, toShares: 2 }]
  const fwdDays = settleSplitHistory(todayFwdSplits)
  const fwdCut1 = { ...baseCut1, source: applyRawSplitWorld(baseCut1.source, todayFwdSplits, '2026-11-27') }
  const fwdCut5 = { ...baseCut5, source: applyRawSplitWorld(baseCut5.source, todayFwdSplits, '2026-11-27') }

  // Concrete raw contamination proof: without split adjustment, W9-1 disappears (fake -49.5% gap) and W8-2 RVOL doubles.
  const rawFwd1 = replayIntradayCore(
    {
      ...baseCut1.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: fwdCut1.source.previousClose,
      one: fwdCut1.source.one,
      core: fwdCut1.source.five,
      sectors: fwdCut1.source.five,
    },
    fwdDays.map((d) => d.tape),
    1,
  )
  expect(rawFwd1.candidates.find((c) => c.symbol === 'AMD' && c.sleeve === 'W9-1')).toBeUndefined()
  const rawFwd5 = replayIntradayCore(
    {
      ...baseCut5.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: fwdCut5.source.previousClose,
      one: fwdCut5.source.one,
      core: fwdCut5.source.five,
      sectors: fwdCut5.source.five,
    },
    fwdDays.map((d) => d.tape),
    5,
  )
  expect(rawFwd5.candidates.find((c) => c.symbol === 'AMD' && c.sleeve === 'W8-2')?.relativeVolume).toBe(4)

  // With explicit as-of split continuity: exact match on Jev batch, shortlist, allocations, targetWeights, and replay.
  const cleanFwd1 = await runWithHistory(fwdCut1, fwdDays)
  const cleanFwd5 = await runWithHistory(fwdCut5, fwdDays)
  expect(cleanFwd1.prepared.document.corporateActions).toEqual({
    status: 'verified',
    asOf: fwdCut1.source.observedAt,
    calendarStart: priorDates[0]!,
    calendarEnd: '2026-11-27',
    appliedSplits: [{ symbol: 'AMD', session: '2026-11-27', fromShares: 1, toShares: 2 }],
  })
  expect(cleanFwd1.prepared.document.batch!.requestHash).toBe(ref1.prepared.document.batch!.requestHash)
  expect(cleanFwd1.prepared.document.batch!.shortlist).toEqual(ref1.prepared.document.batch!.shortlist)
  expect(cleanFwd1.result.decision.targetWeights).toEqual(ref1.result.decision.targetWeights)
  expect(cleanFwd1.result.decision.allocations).toEqual(ref1.result.decision.allocations)
  expect(cleanFwd5.prepared.document.batch!.requestHash).toBe(ref5.prepared.document.batch!.requestHash)
  expect(cleanFwd5.prepared.document.batch!.shortlist).toEqual(ref5.prepared.document.batch!.shortlist)
  // Raw previousClose on today and prior rows remain completely unmutated; cut/decision hashes are separated.
  expect(cleanFwd1.prepared.document.cut.source.previousClose['AMD']).toBe(200)
  expect(fwdDays[39]!.document.source.one['AMD']![0]!.open).toBe(200)
  expect(cleanFwd1.prepared.cutHash).not.toBe(ref1.prepared.cutHash)
  expect(cleanFwd1.result.decisionHash).not.toBe(ref1.result.decisionHash)
  expect(
    Result.getOrThrow(
      replayV48ShadowDecision({
        cutHash: cleanFwd1.prepared.cutHash,
        document: cleanFwd1.prepared.document,
        decisionHash: cleanFwd1.result.decisionHash,
        decision: cleanFwd1.result.decision,
        history: fwdDays,
      }),
    ),
  ).toEqual(cleanFwd1.result.decision)

  // 2) Historical 4-for-1 split inside 14-session lookback (day 35): raw ATR inflates 0.04 -> 0.091071; v48 restores 0.04.
  const histSplits: SplitSpec[] = [{ symbol: 'AMD', session: priorDates[35]!, fromShares: 1, toShares: 4 }]
  const histDays = settleSplitHistory(histSplits)
  const histCut5 = { ...baseCut5, source: applyRawSplitWorld(baseCut5.source, histSplits, '2026-11-27') }
  const rawHist5 = replayIntradayCore(
    {
      ...baseCut5.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: histCut5.source.previousClose,
      one: histCut5.source.one,
      core: histCut5.source.five,
      sectors: histCut5.source.five,
    },
    histDays.map((d) => d.tape),
    5,
  )
  const rawCand = rawHist5.candidates.find((c) => c.symbol === 'AMD' && c.sleeve === 'W8-2')!
  expect('atrFraction' in rawCand && rawCand.atrFraction).toBeGreaterThan(0.09)
  const cleanHist5 = await runWithHistory(histCut5, histDays)
  expect(cleanHist5.prepared.document.batch!.requestHash).toBe(ref5.prepared.document.batch!.requestHash)
  expect(cleanHist5.prepared.document.batch!.shortlist).toEqual(ref5.prepared.document.batch!.shortlist)
  expect(cleanHist5.result.decision.targetWeights).toEqual(ref5.result.decision.targetWeights)

  // Settled 2 bp shadow returns across the split boundary match the equivalent no-split settlement.
  const baseSettled = Result.getOrThrow(settleV48ShadowDay(completedHalf(), baseDays))
  const histSettled = Result.getOrThrow(
    settleV48ShadowDay(applyRawSplitWorld(completedHalf(), histSplits, '2026-11-27'), histDays),
  )
  expect(histSettled.document.returns).toEqual(baseSettled.document.returns)
})

test('14-session opening reverse splits suppress raw breakouts and fabricate raw gap-ups, while v48 restores exact behavior', async () => {
  const baseDays = shadowHistory()
  const baseCut5 = v48Cut(5, 1)
  const ref5 = await runWithHistory(baseCut5, baseDays)

  // 1-for-5 reverse split today on AMD: raw orbRvol collapses from 2.0 to 0.4 (< 1), dropping W8-2 breakout.
  const rev5Splits: SplitSpec[] = [{ symbol: 'AMD', session: '2026-11-27', fromShares: 5, toShares: 1 }]
  const rev5Days = settleSplitHistory(rev5Splits)
  const rev5Cut5 = { ...baseCut5, source: applyRawSplitWorld(baseCut5.source, rev5Splits, '2026-11-27') }
  const rawRev5 = replayIntradayCore(
    {
      ...baseCut5.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: rev5Cut5.source.previousClose,
      one: rev5Cut5.source.one,
      core: rev5Cut5.source.five,
      sectors: rev5Cut5.source.five,
    },
    rev5Days.map((d) => d.tape),
    5,
  )
  expect(rawRev5.candidates.find((c) => c.symbol === 'AMD' && c.sleeve === 'W8-2')).toBeUndefined()
  const cleanRev5 = await runWithHistory(rev5Cut5, rev5Days)
  expect(cleanRev5.prepared.document.batch!.requestHash).toBe(ref5.prepared.document.batch!.requestHash)
  const cleanRevCand = cleanRev5.prepared.document.batch!.shortlist[0]!
  const refRevCand = ref5.prepared.document.batch!.shortlist[0]!
  expect(cleanRevCand.entryPriceMicros).toBe(refRevCand.entryPriceMicros)
  expect(cleanRevCand.stopPriceMicros).toBe(refRevCand.stopPriceMicros)
  expect(cleanRevCand.targetPriceMicros).toBe(refRevCand.targetPriceMicros)
  expect(cleanRevCand.relativeVolume).toBe(refRevCand.relativeVolume)
  expect(Math.abs(cleanRevCand.deterministicEdgeBps - refRevCand.deterministicEdgeBps)).toBeLessThan(1e-11)
  expect(Math.abs(cleanRevCand.nativeWeight - refRevCand.nativeWeight)).toBeLessThan(1e-12)
  expect(cleanRev5.result.decision.targetWeights).toEqual(ref5.result.decision.targetWeights)

  // 1-for-2 reverse split today on a true -1% gap-down day: raw gap looks like +98% and falsely emits W9-1 LONG.
  const baseCut1 = v48Cut(1, 1)
  const gapDownAmd = [
    { ...baseCut1.source.one['AMD']![0]!, ...bar(99, 99, 300_000) },
    { ...baseCut1.source.one['AMD']![1]!, ...bar(99.2, 99.6, 300_000) },
  ]
  const gapDownBaseCut: V48Cut = {
    ...baseCut1,
    source: { ...baseCut1.source, one: { ...baseCut1.source.one, AMD: gapDownAmd } },
  }
  expect(prepare(gapDownBaseCut, gapDownBaseCut.source.observedAt, baseDays).document.batch).toBeNull()

  const rev2Splits: SplitSpec[] = [{ symbol: 'AMD', session: '2026-11-27', fromShares: 2, toShares: 1 }]
  const rev2Days = settleSplitHistory(rev2Splits)
  const rev2GapDownCut = {
    ...gapDownBaseCut,
    source: applyRawSplitWorld(gapDownBaseCut.source, rev2Splits, '2026-11-27'),
  }
  const rawFalseGap = replayIntradayCore(
    {
      ...rev2GapDownCut.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: rev2GapDownCut.source.previousClose,
      one: rev2GapDownCut.source.one,
      core: rev2GapDownCut.source.five,
      sectors: rev2GapDownCut.source.five,
    },
    rev2Days.map((d) => d.tape),
    1,
  )
  expect(rawFalseGap.candidates.find((c) => c.symbol === 'AMD' && c.sleeve === 'W9-1')).toBeDefined()
  expect(prepare(rev2GapDownCut, rev2GapDownCut.source.observedAt, rev2Days).document.batch).toBeNull()
})

test('40-session catch-up leader and follower splits restore exact signal gating, rvolBucket, and batch digests', async () => {
  const baseDays = shadowHistory()
  const baseCut14 = v48Cut(14, 1)
  const ref14 = await runWithHistory(baseCut14, baseDays)

  // 1) Leader NVDA 10:1 forward split on day 35: quiet 0.8x day falsely fires raw W81-01/W92-06 semis; v48 blocks it.
  const quietFive = {
    ...baseCut14.source.five,
    NVDA: baseCut14.source.five['NVDA']!.map((b) => (b === null ? null : { ...b, volume: 80_000 })),
    SMH: baseCut14.source.five['SMH']!.map((b) => (b === null ? null : { ...b, volume: 80_000 })),
  }
  const quietCut: V48Cut = { ...baseCut14, source: { ...baseCut14.source, five: quietFive } }
  const refQuiet = prepare(quietCut, quietCut.source.observedAt, baseDays)
  expect(refQuiet.document.batch!.shortlist.some((c) => c.leaders.includes('NVDA'))).toBe(false)

  const nvdaFwdSplits: SplitSpec[] = [{ symbol: 'NVDA', session: priorDates[35]!, fromShares: 1, toShares: 10 }]
  const nvdaFwdDays = settleSplitHistory(nvdaFwdSplits)
  const nvdaQuietCut = { ...quietCut, source: applyRawSplitWorld(quietCut.source, nvdaFwdSplits, '2026-11-27') }
  const rawQuietSemis = replayIntradayCore(
    {
      ...nvdaQuietCut.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: nvdaQuietCut.source.previousClose,
      one: nvdaQuietCut.source.one,
      core: nvdaQuietCut.source.five,
      sectors: nvdaQuietCut.source.five,
    },
    nvdaFwdDays.map((d) => d.tape),
    14,
  )
  expect(rawQuietSemis.candidates.some((c) => c.leaders.includes('NVDA'))).toBe(true)
  const cleanQuiet = prepare(nvdaQuietCut, nvdaQuietCut.source.observedAt, nvdaFwdDays)
  expect(cleanQuiet.document.batch!.shortlist.some((c) => c.leaders.includes('NVDA'))).toBe(false)
  expect(cleanQuiet.document.batch!.requestHash).toBe(refQuiet.document.batch!.requestHash)

  // 2) Single-leader XBI 1:5 reverse split on day 35: valid 2.5x surge drops raw VRTX; v48 restores VRTX identically.
  const xbiRevSplits: SplitSpec[] = [{ symbol: 'XBI', session: priorDates[35]!, fromShares: 5, toShares: 1 }]
  const xbiRevDays = settleSplitHistory(xbiRevSplits)
  const xbiCut = { ...baseCut14, source: applyRawSplitWorld(baseCut14.source, xbiRevSplits, '2026-11-27') }
  const rawXbiRev = replayIntradayCore(
    {
      ...xbiCut.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: xbiCut.source.previousClose,
      one: xbiCut.source.one,
      core: xbiCut.source.five,
      sectors: xbiCut.source.five,
    },
    xbiRevDays.map((d) => d.tape),
    14,
  )
  expect(rawXbiRev.candidates.some((c) => c.symbol === 'VRTX')).toBe(false)
  const cleanXbi = await runWithHistory(xbiCut, xbiRevDays)
  expect(cleanXbi.prepared.document.batch!.shortlist.some((c) => c.symbol === 'VRTX')).toBe(true)
  expect(cleanXbi.prepared.document.batch!.requestHash).toBe(ref14.prepared.document.batch!.requestHash)

  // 3) Follower TSLA 4:1 forward split on day 35: raw relativeVolume jumps 1.0 -> 2.2857 ('elevated'), v48 restores 1.0 ('normal').
  const tslaFwdSplits: SplitSpec[] = [{ symbol: 'TSLA', session: priorDates[35]!, fromShares: 1, toShares: 4 }]
  const tslaFwdDays = settleSplitHistory(tslaFwdSplits)
  const tslaCut = { ...baseCut14, source: applyRawSplitWorld(baseCut14.source, tslaFwdSplits, '2026-11-27') }
  const rawTsla = replayIntradayCore(
    {
      ...tslaCut.source,
      session: '2026-11-27',
      minutes: 210,
      previousClose: tslaCut.source.previousClose,
      one: tslaCut.source.one,
      core: tslaCut.source.five,
      sectors: tslaCut.source.five,
    },
    tslaFwdDays.map((d) => d.tape),
    14,
  )
  expect(rawTsla.candidates.find((c) => c.symbol === 'TSLA')!.relativeVolume).toBeGreaterThan(2)
  const cleanTsla = await runWithHistory(tslaCut, tslaFwdDays)
  expect(cleanTsla.prepared.document.batch!.shortlist.find((c) => c.symbol === 'TSLA')!.relativeVolume).toBe(1)
  expect(cleanTsla.prepared.document.batch!.request.state).toEqual(ref14.prepared.document.batch!.request.state)
  expect(cleanTsla.prepared.document.batch!.requestHash).toBe(ref14.prepared.document.batch!.requestHash)
  expect(cleanTsla.result.decision.targetWeights).toEqual(ref14.result.decision.targetWeights)
})

test('composed splits, cancelling splits, and unsettled intervening-session splits preserve exact invariance', async () => {
  const baseDays = shadowHistory()
  const baseCut5 = v48Cut(5, 1)
  const baseCut14 = v48Cut(14, 1)
  const ref5 = await runWithHistory(baseCut5, baseDays)
  const ref14 = await runWithHistory(baseCut14, baseDays)

  // Composed splits: AMD 1->2 on day 25 then 2->3 on day 35 (net 1->3); TSLA 1->2 on day 28 then 2->1 on day 34 (exact cancel);
  // plus unsettled intervening regular session 2026-11-25 split on NVDA (1->2).
  const composed: SplitSpec[] = [
    { symbol: 'AMD', session: priorDates[25]!, fromShares: 1, toShares: 2 },
    { symbol: 'AMD', session: priorDates[35]!, fromShares: 2, toShares: 3 },
    { symbol: 'TSLA', session: priorDates[28]!, fromShares: 1, toShares: 2 },
    { symbol: 'TSLA', session: priorDates[34]!, fromShares: 2, toShares: 1 },
    { symbol: 'NVDA', session: '2026-11-25', fromShares: 1, toShares: 2 },
  ]
  const days = settleSplitHistory(composed, '2026-11-27')
  const cut5 = { ...baseCut5, source: applyRawSplitWorld(baseCut5.source, composed, '2026-11-27', ['2026-11-25']) }
  const cut14 = { ...baseCut14, source: applyRawSplitWorld(baseCut14.source, composed, '2026-11-27', ['2026-11-25']) }
  const res5 = await runWithHistory(cut5, days)
  const res14 = await runWithHistory(cut14, days)

  expect(res5.prepared.document.corporateActions).toMatchObject({
    status: 'verified',
    appliedSplits: [
      { symbol: 'AMD', session: priorDates[25]!, fromShares: 1, toShares: 2 },
      { symbol: 'AMD', session: priorDates[35]!, fromShares: 2, toShares: 3 },
      { symbol: 'NVDA', session: '2026-11-25', fromShares: 1, toShares: 2 },
      { symbol: 'TSLA', session: priorDates[28]!, fromShares: 1, toShares: 2 },
      { symbol: 'TSLA', session: priorDates[34]!, fromShares: 2, toShares: 1 },
    ],
  })
  expect(res5.prepared.document.batch!.requestHash).toBe(ref5.prepared.document.batch!.requestHash)
  expect(res5.result.decision.targetWeights).toEqual(ref5.result.decision.targetWeights)
  expect(res14.result.decision.targetWeights).toEqual(ref14.result.decision.targetWeights)
  // Every catch-up candidate matches within < 1e-12 across non-dyadic composed 1->2 + 2->3 = 1->3 splits.
  for (const refItem of ref14.prepared.document.batch!.shortlist) {
    const matched = res14.prepared.document.batch!.shortlist.find((c) => c.symbol === refItem.symbol)!
    expect(matched).toBeDefined()
    expect(matched.entryPriceMicros).toBe(refItem.entryPriceMicros)
    expect(matched.stopPriceMicros).toBe(refItem.stopPriceMicros)
    expect(matched.targetPriceMicros).toBe(refItem.targetPriceMicros)
    expect(Math.abs(matched.deterministicEdgeBps - refItem.deterministicEdgeBps)).toBeLessThan(1e-11)
    expect(Math.abs(matched.relativeVolume - refItem.relativeVolume)).toBeLessThan(1e-12)
  }
  // Dyadic composed splits (1->2 then 1->2 = 1->4, plus cancelling 1->2 then 2->1 and intervening 1->2) match requestHash bit-for-bit.
  const dyadicComposed: SplitSpec[] = [
    { symbol: 'AMD', session: priorDates[25]!, fromShares: 1, toShares: 2 },
    { symbol: 'AMD', session: priorDates[35]!, fromShares: 1, toShares: 2 },
    { symbol: 'TSLA', session: priorDates[28]!, fromShares: 1, toShares: 2 },
    { symbol: 'TSLA', session: priorDates[34]!, fromShares: 2, toShares: 1 },
    { symbol: 'NVDA', session: '2026-11-25', fromShares: 1, toShares: 2 },
  ]
  const dyadicDays = settleSplitHistory(dyadicComposed, '2026-11-27')
  const dyadicCut14 = {
    ...baseCut14,
    source: applyRawSplitWorld(baseCut14.source, dyadicComposed, '2026-11-27', ['2026-11-25']),
  }
  const dyadicRes14 = await runWithHistory(dyadicCut14, dyadicDays)
  expect(dyadicRes14.prepared.document.batch!.requestHash).toBe(ref14.prepared.document.batch!.requestHash)
  expect(dyadicRes14.result.decision.targetWeights).toEqual(ref14.result.decision.targetWeights)
})

test('key invariance holds on both sides of a split while preserving raw current execution prices and prior rows', async () => {
  const baseDays = shadowHistory()
  const baseCut5 = v48Cut(5, 1)
  const ref5 = await runWithHistory(baseCut5, baseDays)

  // World C: IDENTICAL pre-split history as baseDays (zero change to prior rows/hashes/returns!),
  // then AMD splits 1->2 effective TODAY so today trades raw at $50 (half price) and 2x shares!
  const todaySplit: SplitSpec = { symbol: 'AMD', session: '2026-11-27', fromShares: 1, toShares: 2 }
  const halfPriceScale = (symbol: string) => (symbol === 'AMD' ? { price: 0.5, volume: 2 } : { price: 1, volume: 1 })
  const postSplitSource: V48NativeSource = {
    ...baseCut5.source,
    corporateActions: corporateActionsFor('2026-11-27', baseCut5.source.observedAt, [
      {
        symbol: 'AMD',
        session: '2026-11-27',
        knownAt: '2026-11-27T12:00:00.000Z',
        kind: 'split',
        split: { fromShares: 1, toShares: 2 },
      },
    ]),
    // previousClose stays raw yesterday ($100), while today's bars/quotes/prints are raw post-split ($50, 2x shares).
    preOpen: scaleNativePanel(baseCut5.source.preOpen!, halfPriceScale),
    one: scaleNativePanel(baseCut5.source.one, halfPriceScale),
    five: scaleNativePanel(baseCut5.source.five, halfPriceScale),
  }
  const postSplitCut: V48Cut = {
    ...baseCut5,
    source: postSplitSource,
    quotes: baseCut5.quotes.map((q) =>
      q.symbol === 'AMD'
        ? {
            ...q,
            bid_price: Number(q.bid_price) * 0.5,
            ask_price: Number(q.ask_price) * 0.5,
            bid_size: Number(q.bid_size) * 2,
            ask_size: Number(q.ask_size) * 2,
          }
        : q,
    ),
  }
  const postRes = await runWithHistory(postSplitCut, baseDays)
  const refCand = ref5.prepared.document.batch!.shortlist.find((c) => c.symbol === 'AMD')!
  const postCand = postRes.prepared.document.batch!.shortlist.find((c) => c.symbol === 'AMD')!

  // Dimensionless signal metrics, Jev request, allocations, and targetWeights are invariant across both sides of the split.
  expect(postRes.prepared.document.batch!.requestHash).toBe(ref5.prepared.document.batch!.requestHash)
  expect(postRes.result.decision.targetWeights).toEqual(ref5.result.decision.targetWeights)
  expect(postRes.result.decision.allocations).toEqual(ref5.result.decision.allocations)
  expect(postCand.deterministicEdgeBps).toBe(refCand.deterministicEdgeBps)
  expect(postCand.nativeWeight).toBe(refCand.nativeWeight)
  expect(postCand.relativeVolume).toBe(refCand.relativeVolume)
  expect('atrFraction' in postCand && 'atrFraction' in refCand && postCand.atrFraction === refCand.atrFraction).toBe(
    true,
  )

  // Current execution prices stay in today's raw post-split units (exact half), and share intent doubles (same notional).
  expect(BigInt(postCand.entryPriceMicros) * 2n).toBe(BigInt(refCand.entryPriceMicros))
  expect(BigInt(postCand.stopPriceMicros) * 2n).toBe(BigInt(refCand.stopPriceMicros))
  expect(BigInt(postCand.targetPriceMicros) * 2n).toBe(BigInt(refCand.targetPriceMicros))
  expect(postCand.intent).toBe(refCand.intent * 2)

  // Settled 2 bp shadow returns on the post-split day match the no-split day exactly, with zero mutation to baseDays.
  const baseSettled = Result.getOrThrow(settleV48ShadowDay(completedHalf(), baseDays))
  const postHalf = completedHalf()
  const postSettledSource: V48NativeSource = {
    ...postHalf,
    corporateActions: corporateActionsFor('2026-11-27', postHalf.observedAt, [
      {
        symbol: 'AMD',
        session: '2026-11-27',
        knownAt: '2026-11-27T12:00:00.000Z',
        kind: 'split',
        split: { fromShares: todaySplit.fromShares, toShares: todaySplit.toShares },
      },
    ]),
    preOpen: scaleNativePanel(postHalf.preOpen!, halfPriceScale),
    one: scaleNativePanel(postHalf.one, halfPriceScale),
    five: scaleNativePanel(postHalf.five, halfPriceScale),
  }
  const postSettled = Result.getOrThrow(settleV48ShadowDay(postSettledSource, baseDays))
  expect(postSettled.document.returns).toEqual(baseSettled.document.returns)
  expect(postSettled.hash).not.toBe(baseSettled.hash)
  expect(baseDays.map((d) => d.hash)).toEqual(shadowHistory().map((d) => d.hash))
})

test('never infers a split from a price jump and always applies an explicit split even on an unchanged raw open', () => {
  const baseDays = shadowHistory()
  const baseCut1 = v48Cut(1, 1)

  // 1) Genuine -50% crash with explicit verified no-split evidence: never inferred as a 2:1 split -> gap is -50% (no W9-1 LONG).
  const crashAmd = baseCut1.source.one['AMD']!.map((b, i) =>
    i === 0 ? { ...b!, ...bar(50, 50, 200_000) } : { ...b!, ...bar(50.5, 51, 200_000) },
  )
  const crashCut: V48Cut = {
    ...baseCut1,
    source: { ...baseCut1.source, one: { ...baseCut1.source.one, AMD: crashAmd } },
  }
  const crashPrepared = prepare(crashCut, crashCut.source.observedAt, baseDays)
  expect(crashPrepared.document.corporateActions).toMatchObject({ status: 'verified', appliedSplits: [] })
  expect(crashPrepared.document.batch).toBeNull()

  // 2) Explicit 2:1 split where post-split stock rallies +100% overnight so raw open ($101) vs raw prevClose ($100) looks small,
  // yet explicit split adjusts prevClose $100 -> $50 (true +102% gap -> W9-1 weight shrinks via 0.0025 / max(atr, |gap|)).
  const doubledVolAmd = baseCut1.source.one['AMD']!.map((b) => (b === null ? null : { ...b, volume: b.volume * 2 }))
  const explicitSplitCut: V48Cut = {
    ...baseCut1,
    source: {
      ...baseCut1.source,
      one: { ...baseCut1.source.one, AMD: doubledVolAmd },
      corporateActions: corporateActionsFor('2026-11-27', baseCut1.source.observedAt, [
        {
          symbol: 'AMD',
          session: '2026-11-27',
          knownAt: '2026-11-27T12:00:00.000Z',
          kind: 'split',
          split: { fromShares: 1, toShares: 2 },
        },
      ]),
    },
  }
  const noSplitWeight = prepare(baseCut1, baseCut1.source.observedAt, baseDays).document.batch!.shortlist[0]!
    .nativeWeight
  const splitWeight = prepare(explicitSplitCut, explicitSplitCut.source.observedAt, baseDays).document.batch!
    .shortlist[0]!.nativeWeight
  expect(noSplitWeight).toBeCloseTo(0.06, 12)
  expect(splitWeight).toBeCloseTo(0.0025 / (101 / 50 - 1), 12)
})

test('unavailable, missing, unsupported, future-known, contradictory, and malformed evidence never pass as clear', async () => {
  const baseDays = shadowHistory()
  const baseCut = v48Cut(14, 1)
  const baseCa = baseCut.source.corporateActions!

  // 1) Omitted corporateActions fails strict decoding and settlement.
  const { corporateActions: _omitted, ...withoutCa } = baseCut.source
  expect(Result.isFailure(decodeV48Cut({ ...baseCut, source: withoutCa }))).toBe(true)
  expect(Result.isFailure(settleV48ShadowDay(withoutCa, baseDays))).toBe(true)

  // 2) Unavailable (null), missing symbol coverage, truncated interval, missing calendar session, unsupported event:
  //    all fail settlement, and in prepareV48Cut (flat) seal status='reconcile' with batch=null (never clear, never call Jev).
  const { AMD: _missingAmd, ...missingAmdCoverage } = baseCa.coverage
  const nonClearCases: readonly [string, V48CorporateActions | null, 'unavailable' | 'incomplete' | 'unsupported'][] = [
    ['unavailable null', null, 'unavailable'],
    ['missing symbol', { ...baseCa, coverage: missingAmdCoverage }, 'incomplete'],
    [
      'truncated start',
      { ...baseCa, coverage: { ...baseCa.coverage, AMD: { from: priorDates[1]!, through: '2026-11-27' } } },
      'incomplete',
    ],
    [
      'truncated end',
      { ...baseCa, coverage: { ...baseCa.coverage, AMD: { from: priorDates[0]!, through: priorDates[39]! } } },
      'incomplete',
    ],
    [
      'missing today calendar session',
      {
        ...baseCa,
        calendar: baseCa.calendar.filter((d) => d !== '2026-11-27'),
        coverage: Object.fromEntries(
          Object.entries(baseCa.coverage).map(([sym, win]) => [sym, { ...win, through: priorDates[39]! }]),
        ),
      },
      'incomplete',
    ],
    [
      'unsupported reorganization',
      {
        ...baseCa,
        events: [
          {
            symbol: 'AMD',
            session: '2026-11-27',
            knownAt: '2026-11-27T12:00:00.000Z',
            kind: 'unsupported',
            eventType: 'reorganization',
          },
        ],
      },
      'unsupported',
    ],
    [
      'unsupported cash dividend on unsettled intervening session',
      {
        ...baseCa,
        calendar: [...baseCa.calendar.slice(0, -1), '2026-11-25', '2026-11-27'],
        events: [
          {
            symbol: 'QQQ',
            session: '2026-11-25',
            knownAt: '2026-11-25T12:00:00.000Z',
            kind: 'unsupported',
            eventType: 'cash_dividend',
          },
        ],
      },
      'unsupported',
    ],
  ]
  for (const [label, ca, expectedStatus] of nonClearCases) {
    const cut: V48Cut = { ...baseCut, source: { ...baseCut.source, corporateActions: ca } }
    const half = completedHalf()
    expect(Result.isFailure(settleV48ShadowDay({ ...half, corporateActions: ca }, baseDays)), label).toBe(true)
    const prepared = prepare(cut, cut.source.observedAt, baseDays)
    expect(prepared.document.status, label).toBe('reconcile')
    expect(prepared.document.batch, label).toBeNull()
    expect(prepared.document.watches, label).toBeNull()
    expect(prepared.document.corporateActions.status, label).toBe(expectedStatus)
    const { decision, decisionHash } = await runCut(cut, feedFor(cut), { evaluate: notCalled })
    expect(decision.status, label).toBe('reconcile')
    expect(decision.targetWeights, label).toEqual({})
    expect(decision.outcome.jev, label).toBeNull()
    expect(
      Result.getOrThrow(
        replayV48ShadowDecision({
          cutHash: prepared.cutHash,
          document: prepared.document,
          decisionHash,
          decision,
          history: baseDays,
        }),
      ),
      label,
    ).toEqual(decision)
  }

  // 3) Future-known, contradictory, and malformed evidence fail closed in both prepareV48Cut and settleV48ShadowDay.
  const badCases: readonly [string, unknown][] = [
    ['future asOf', { ...baseCa, asOf: stamp(baseCut.source.observedAt, 0, 1) }],
    [
      'future event knownAt',
      {
        ...baseCa,
        events: [
          {
            symbol: 'AMD',
            session: '2026-11-27',
            knownAt: stamp(baseCa.asOf, 0, 1),
            kind: 'split',
            split: { fromShares: 1, toShares: 2 },
          },
        ],
      },
    ],
    ['future calendar date', { ...baseCa, calendar: [...baseCa.calendar, '2026-11-30'] }],
    ['weekend calendar date', { ...baseCa, calendar: [...baseCa.calendar.slice(0, -1), '2026-11-28'] }],
    ['unsorted calendar', { ...baseCa, calendar: [...baseCa.calendar].reverse() }],
    [
      'duplicate conflicting split',
      {
        ...baseCa,
        events: [
          {
            symbol: 'AMD',
            session: '2026-11-27',
            knownAt: '2026-11-27T12:00:00.000Z',
            kind: 'split',
            split: { fromShares: 1, toShares: 2 },
          },
          {
            symbol: 'AMD',
            session: '2026-11-27',
            knownAt: '2026-11-27T12:00:00.000Z',
            kind: 'split',
            split: { fromShares: 1, toShares: 4 },
          },
        ],
      },
    ],
    [
      'noop split 2:2',
      {
        ...baseCa,
        events: [
          {
            symbol: 'AMD',
            session: '2026-11-27',
            knownAt: '2026-11-27T12:00:00.000Z',
            kind: 'split',
            split: { fromShares: 2, toShares: 2 },
          },
        ],
      },
    ],
    [
      'foreign symbol in coverage',
      { ...baseCa, coverage: { ...baseCa.coverage, BTC: { from: priorDates[0]!, through: '2026-11-27' } } },
    ],
    [
      'inverted coverage window',
      { ...baseCa, coverage: { ...baseCa.coverage, AMD: { from: '2026-11-27', through: priorDates[0]! } } },
    ],
    [
      'contradicts prior verified history (injects split on prior clean day)',
      {
        ...baseCa,
        events: [
          {
            symbol: 'AMD',
            session: priorDates[35]!,
            knownAt: `${priorDates[35]!}T12:00:00.000Z`,
            kind: 'split',
            split: { fromShares: 1, toShares: 2 },
          },
        ],
      },
    ],
    [
      'contradicts prior verified history (injects unsupported event on prior clean day)',
      {
        ...baseCa,
        events: [
          {
            symbol: 'QQQ',
            session: priorDates[38]!,
            knownAt: `${priorDates[38]!}T12:00:00.000Z`,
            kind: 'unsupported',
            eventType: 'cash_dividend',
          },
        ],
      },
    ],
    [
      'contradicts prior verified calendar (inserts extra session inside prior overlap)',
      {
        ...baseCa,
        calendar: [...baseCa.calendar.slice(0, 5), '2026-09-08', ...baseCa.calendar.slice(5)].sort(),
      },
    ],
    [
      'contradicts prior verified calendar (drops session inside prior overlap)',
      {
        ...baseCa,
        calendar: baseCa.calendar.filter((d) => d !== priorDates[10]),
      },
    ],
  ]
  for (const [label, ca] of badCases) {
    const decoded = decodeV48Cut({ ...baseCut, source: { ...baseCut.source, corporateActions: ca } })
    const failed =
      Result.isFailure(decoded) ||
      Result.isFailure(prepareV48Cut(decoded.success, baseDays, [], baseCut.source.observedAt))
    expect(failed, label).toBe(true)
  }

  // Contradiction in the opposite direction: prior settled history had a split on day 35, today omits it -> rejected!
  const splitHistory = settleSplitHistory([{ symbol: 'AMD', session: priorDates[35]!, fromShares: 1, toShares: 2 }])
  expect(
    Result.isFailure(
      prepareV48Cut(Result.getOrThrow(decodeV48Cut(baseCut)), splitHistory, [], baseCut.source.observedAt),
    ),
  ).toBe(true)
})

test('missing, incomplete, or unsupported corporate-action evidence never suppresses held-risk control or flattening', () => {
  const baseDays = shadowHistory()
  const baseHold = holdingCut(16)
  const baseCa = baseHold.source.corporateActions!
  const { TSLA: _dropTsla, ...missingTsla } = baseCa.coverage
  const degradedCas: readonly (V48CorporateActions | null)[] = [
    null,
    { ...baseCa, coverage: missingTsla },
    {
      ...baseCa,
      events: [
        {
          symbol: 'TSLA',
          session: '2026-11-27',
          knownAt: '2026-11-27T12:00:00.000Z',
          kind: 'unsupported',
          eventType: 'spinoff',
        },
      ],
    },
  ]

  for (const ca of degradedCas) {
    // 1) Live quote stop breach on held position still flattens immediately.
    const stopBreached: V48Cut = {
      ...baseHold,
      source: { ...baseHold.source, corporateActions: ca },
      quotes: baseHold.quotes.map((q) => ({ ...q, bid_price: 99.6, ask_price: 99.62 })),
    }
    const breachedPrep = prepare(stopBreached, stopBreached.source.observedAt, baseDays)
    expect(breachedPrep.document.status).toBe('manage')
    expect(breachedPrep.document.batch).toBeNull()
    expect(breachedPrep.document.management).toEqual([
      { slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false },
    ])

    // 2) Healthy protected held position reconciles (status='manage', batch=null) instead of holding/opening entries.
    const healthyHeld: V48Cut = { ...baseHold, source: { ...baseHold.source, corporateActions: ca } }
    const healthyPrep = prepare(healthyHeld, healthyHeld.source.observedAt, baseDays)
    expect(healthyPrep.document.status).toBe('manage')
    expect(healthyPrep.document.batch).toBeNull()
    expect(healthyPrep.document.management).toEqual([{ slot: 2, symbol: 'TSLA', action: 'reconcile' }])

    // 3) Unprotected, overnight, time-expired held positions and working orders still flatten/cancel.
    const held = baseHold.book.held[0]!
    const unprotectedBook = {
      ...baseHold.book,
      held: [{ ...held, protection: null, hedgeWeightBps: 500 }],
      working: [{ slot: 5, symbol: 'AMD', entryMinute: 16, weightBps: 500, hedgeWeightBps: 500 }],
      expectedInventoryHash: v48InventoryHash({
        held: [{ ...held, protection: null, hedgeWeightBps: 500 }],
        working: [{ slot: 5, symbol: 'AMD', entryMinute: 16, weightBps: 500, hedgeWeightBps: 500 }],
      }),
    }
    const unprotPrep = prepare(
      { ...baseHold, source: { ...baseHold.source, corporateActions: ca }, book: unprotectedBook },
      baseHold.source.observedAt,
      baseDays,
    )
    expect(unprotPrep.document.status).toBe('manage')
    expect(unprotPrep.document.management).toEqual([
      { action: 'cancel', slot: 5, symbol: 'AMD', cancelHedge: true },
      { action: 'flatten', slot: 2, symbol: 'TSLA', closeHedge: true },
    ])

    // 4) Time-expired catch-up holding at minute 74 (entry 15 + 60 = 75) still flattens even without quotes or CA.
    const lateHold = holdingCut(74)
    const latePrep = prepare(
      { ...lateHold, source: { ...lateHold.source, corporateActions: ca }, quotes: [] },
      lateHold.source.observedAt,
      baseDays,
    )
    expect(latePrep.document.status).toBe('manage')
    expect(latePrep.document.management).toEqual([{ slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false }])

    // 5) Closing hard_flat and missed_flat on both early-close and full-day calendars always cancel & flatten.
    for (const calendar of [baseHold.source.calendar, full]) {
      const at = stamp(calendar.regularCloseAt, -5)
      const flatInput: V48Cut = {
        ...baseHold,
        source: { ...baseHold.source, calendar, observedAt: at, corporateActions: ca, one: {}, five: {}, preOpen: {} },
        decisionMinute: (Date.parse(at) - Date.parse(calendar.regularOpenAt)) / 60_000 - 1,
        quotes: [],
        subscriptions: [],
        book: {
          ...baseHold.book,
          asOf: at,
          held: baseHold.book.held.map((h) => ({ ...h, hedgeWeightBps: 500 })),
          working: [{ slot: 5, symbol: 'AMD', entryMinute: 18, weightBps: 600, hedgeWeightBps: 600 }],
        },
      }
      const flatPrep = prepare(flatInput, at, baseDays)
      expect(flatPrep.document.status).toBe('hard_flat')
      expect(flatPrep.document.batch).toBeNull()
      expect(flatPrep.document.management).toEqual([
        { action: 'cancel', slot: 5, symbol: 'AMD', cancelHedge: true },
        { action: 'flatten', slot: 2, symbol: 'TSLA', closeHedge: true },
      ])
      expect(prepare(flatInput, stamp(at, 0, 1), baseDays).document.status).toBe('missed_flat')
    }
  }
  expect(market.universe.length).toBe(protocol.universe.length)
  expect(v48Hash(baseCa)).toMatch(/^[a-f0-9]{64}$/)
})

test('CA outages preserve authoritative slot deadlines across W8-2 (115 vs 119), W9-1, W81-01, W92-06, and working orders', () => {
  const baseDays = shadowHistory()

  const settleWithOpeningGaps = (gapByDayIndex: Readonly<Record<number, number>>) => {
    const days: V48ShadowDay[] = []
    for (let i = 0; i < 40; i++) {
      const raw = priorSource(i)
      const missingCount = gapByDayIndex[i] ?? 0
      const patched =
        missingCount === 0
          ? raw
          : {
              ...raw,
              one: {
                ...raw.one,
                AMD: raw.one['AMD']!.map((item, minute) => (minute >= 120 - missingCount ? null : item)),
              },
            }
      days.push(Result.getOrThrow(settleV48ShadowDay(patched, days)))
    }
    return days
  }

  const heldCutAt = (
    minute: number,
    holding: {
      readonly slot: number
      readonly symbol: string
      readonly entryMinute: number
      readonly entryPriceMicros?: string
      readonly stopPriceMicros?: string
      readonly hedgeWeightBps?: number
      readonly quotePrice?: number
    },
    caMode: 'verified' | 'null' | 'missing_coverage' | 'unsupported',
  ): V48Cut => {
    const cut = v48Cut(minute)
    const baseCa = cut.source.corporateActions!
    const { [holding.symbol]: _drop, ...missingCoverage } = baseCa.coverage
    const corporateActions: V48CorporateActions | null =
      caMode === 'verified'
        ? baseCa
        : caMode === 'null'
          ? null
          : caMode === 'missing_coverage'
            ? { ...baseCa, coverage: missingCoverage }
            : {
                ...baseCa,
                events: [
                  {
                    symbol: holding.symbol,
                    session: cut.source.calendar.date,
                    knownAt: `${cut.source.calendar.date}T12:00:00.000Z`,
                    kind: 'unsupported',
                    eventType: 'spinoff',
                  },
                ],
              }
    const quoteTemplate = cut.quotes[0]!
    const quotePrice = holding.quotePrice ?? 101.5
    const held = {
      session: cut.source.calendar.date,
      slot: holding.slot,
      symbol: holding.symbol,
      side: 'LONG' as const,
      entryPriceMicros: holding.entryPriceMicros ?? '101300000',
      filledAt: stamp(cut.source.calendar.regularOpenAt, holding.entryMinute, 2),
      fullyFilled: true,
      exitPending: false,
      protection: {
        brokerOrderId: 'stop-1',
        clientOrderId: 'client-1',
        stopPriceMicros: holding.stopPriceMicros ?? '100488000',
        replaces: null,
      },
      weightBps: 500,
      hedgeWeightBps: holding.hedgeWeightBps ?? 0,
    }
    return {
      ...cut,
      source: { ...cut.source, corporateActions },
      quotes: [{ ...quoteTemplate, symbol: holding.symbol, bid_price: quotePrice, ask_price: quotePrice + 0.02 }],
      book: {
        ...cut.book,
        held: [held],
        expectedInventoryHash: v48InventoryHash({ held: [held], working: [] }),
      },
    }
  }

  const amdRunner = { slot: 12, symbol: 'AMD', entryMinute: 6 } as const
  const degradedModes = ['null', 'missing_coverage', 'unsupported'] as const

  // 1) W8-2 (slots 10..21) with 114..119 non-null opening bars in the last 14 prior sessions uses deadline 115.
  // Check both ends of the 114..119 band and both ends of the 14-session lookback window (day 39 and day 26).
  const oneMissingRecent = settleWithOpeningGaps({ 39: 1 }) // 119 non-null bars on newest prior session
  const sixMissingOldestIn14 = settleWithOpeningGaps({ 26: 6 }) // 114 non-null bars on oldest session inside 14-day window
  for (const shortCoverageDays of [oneMissingRecent, sixMissingOldestIn14]) {
    const openingCandidate = replayIntradayCore(
      v48Tape(v48Cut(5).source, 5),
      shortCoverageDays.map((d) => d.tape),
      5,
      { requireReferenceLiquidation: false },
    ).candidates.find((c) => c.slot === 12 && c.sleeve === 'W8-2')
    expect(openingCandidate?.exitByMinute).toBe(115)

    // Verified baseline: holds at minute 113, flattens at minute 114.
    const verified113 = prepare(
      heldCutAt(113, { ...amdRunner, stopPriceMicros: openingCandidate!.stopPriceMicros.toString() }, 'verified'),
      undefined,
      shortCoverageDays,
    )
    expect(verified113.document.management).toEqual([])
    const verified114 = prepare(
      heldCutAt(114, { ...amdRunner, stopPriceMicros: openingCandidate!.stopPriceMicros.toString() }, 'verified'),
      undefined,
      shortCoverageDays,
    )
    expect(verified114.document.status).toBe('manage')
    expect(verified114.document.management).toEqual([{ slot: 12, symbol: 'AMD', action: 'flatten', closeHedge: false }])

    // Degraded CA (null, incomplete coverage, unsupported): must NOT delay flatten from minute 114 to 118.
    for (const mode of degradedModes) {
      const at113 = prepare(heldCutAt(113, amdRunner, mode), undefined, shortCoverageDays)
      expect(at113.document.status).toBe('manage')
      expect(at113.document.batch).toBeNull()
      expect(at113.document.management).toEqual([{ slot: 12, symbol: 'AMD', action: 'reconcile' }])

      const at114 = prepare(heldCutAt(114, amdRunner, mode), undefined, shortCoverageDays)
      expect(at114.document.status).toBe('manage')
      expect(at114.document.batch).toBeNull()
      expect(at114.document.management).toEqual([{ slot: 12, symbol: 'AMD', action: 'flatten', closeHedge: false }])
    }
  }

  // 2) W8-2 with full 120/120 non-null opening bars across all 14 prior sessions preserves deadline 119
  // (even when an older session outside the 14-session lookback, day 25, had missing opening bars).
  const gapOutside14 = settleWithOpeningGaps({ 25: 6 })
  for (const fullCoverageDays of [baseDays, gapOutside14]) {
    const openingCandidate = replayIntradayCore(
      v48Tape(v48Cut(5).source, 5),
      fullCoverageDays.map((d) => d.tape),
      5,
      { requireReferenceLiquidation: false },
    ).candidates.find((c) => c.slot === 12 && c.sleeve === 'W8-2')
    expect(openingCandidate?.exitByMinute).toBe(119)

    for (const mode of degradedModes) {
      expect(prepare(heldCutAt(114, amdRunner, mode), undefined, fullCoverageDays).document.management).toEqual([
        { slot: 12, symbol: 'AMD', action: 'reconcile' },
      ])
      expect(prepare(heldCutAt(117, amdRunner, mode), undefined, fullCoverageDays).document.management).toEqual([
        { slot: 12, symbol: 'AMD', action: 'reconcile' },
      ])
      expect(prepare(heldCutAt(118, amdRunner, mode), undefined, fullCoverageDays).document.management).toEqual([
        { slot: 12, symbol: 'AMD', action: 'flatten', closeHedge: false },
      ])
    }
  }

  // 3) W8-2 with fewer than 14 prior sessions fails safe to the earlier 115 deadline (flattens at minute 114).
  const shortHistory = baseDays.slice(0, 13)
  expect(prepare(heldCutAt(113, amdRunner, 'null'), undefined, shortHistory).document.management).toEqual([
    { slot: 12, symbol: 'AMD', action: 'reconcile' },
  ])
  expect(prepare(heldCutAt(114, amdRunner, 'null'), undefined, shortHistory).document.management).toEqual([
    { slot: 12, symbol: 'AMD', action: 'flatten', closeHedge: false },
  ])

  // 4) W8-2 missing post-fill 1m bar during CA outage still flattens immediately (matching planIntradayExit).
  const healthyMid = heldCutAt(50, amdRunner, 'null')
  expect(prepare(healthyMid, undefined, baseDays).document.management).toEqual([
    { slot: 12, symbol: 'AMD', action: 'reconcile' },
  ])
  const missingPostFillBar: V48Cut = {
    ...healthyMid,
    source: {
      ...healthyMid.source,
      one: {
        ...healthyMid.source.one,
        AMD: healthyMid.source.one['AMD']!.map((item, minute) => (minute === 40 ? null : item)),
      },
    },
  }
  expect(prepare(missingPostFillBar, undefined, baseDays).document.management).toEqual([
    { slot: 12, symbol: 'AMD', action: 'flatten', closeHedge: false },
  ])

  // 5) W9-1 (slots 22..33) deadline 60 with hedge preserved: minute 58 -> reconcile, minute 59 -> flatten + closeHedge.
  const amdGap = { slot: 24, symbol: 'AMD', entryMinute: 2, hedgeWeightBps: 400 } as const
  expect(prepare(heldCutAt(58, amdGap, 'null'), undefined, baseDays).document.management).toEqual([
    { slot: 24, symbol: 'AMD', action: 'reconcile' },
  ])
  expect(prepare(heldCutAt(59, amdGap, 'null'), undefined, baseDays).document.management).toEqual([
    { slot: 24, symbol: 'AMD', action: 'flatten', closeHedge: true },
  ])
  // Missing W9-1 decision bar (entryMinute - 1 = 1) also flattens immediately with hedge.
  const gapCut30 = heldCutAt(30, amdGap, 'null')
  const missingGapDecisionBar: V48Cut = {
    ...gapCut30,
    source: {
      ...gapCut30.source,
      one: {
        ...gapCut30.source.one,
        AMD: gapCut30.source.one['AMD']!.map((item, minute) => (minute === 1 ? null : item)),
      },
    },
  }
  expect(prepare(missingGapDecisionBar, undefined, baseDays).document.management).toEqual([
    { slot: 24, symbol: 'AMD', action: 'flatten', closeHedge: true },
  ])

  // 6) Catch-up W81-01 (slots 0..3, +60m) and W92-06 (slots 4..9, +45m) boundaries + 5m bar alignment + early-close cap.
  const tslaCore = {
    slot: 2,
    symbol: 'TSLA',
    entryMinute: 15,
    entryPriceMicros: '100000000',
    stopPriceMicros: '99710000',
    quotePrice: 100.1,
  } as const
  expect(prepare(heldCutAt(73, tslaCore, 'null'), undefined, baseDays).document.management).toEqual([
    { slot: 2, symbol: 'TSLA', action: 'reconcile' },
  ])
  expect(prepare(heldCutAt(74, tslaCore, 'null'), undefined, baseDays).document.management).toEqual([
    { slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])
  // Slightly late broker fill timestamp inside the minute-15 5m bar (entryMinute = 16) aligns to 15 (deadline 75, not 76).
  expect(
    prepare(heldCutAt(74, { ...tslaCore, entryMinute: 16 }, 'null'), undefined, baseDays).document.management,
  ).toEqual([{ slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false }])

  const shopSector = {
    slot: 6,
    symbol: 'SHOP',
    entryMinute: 15,
    entryPriceMicros: '100000000',
    stopPriceMicros: '99710000',
    quotePrice: 100.1,
  } as const
  expect(prepare(heldCutAt(58, shopSector, 'null'), undefined, baseDays).document.management).toEqual([
    { slot: 6, symbol: 'SHOP', action: 'reconcile' },
  ])
  expect(prepare(heldCutAt(59, shopSector, 'null'), undefined, baseDays).document.management).toEqual([
    { slot: 6, symbol: 'SHOP', action: 'flatten', closeHedge: false },
  ])

  // Early-close session flat cap (210 - 5 = 205): W92-06 filled at minute 170 (170 + 45 = 215 -> capped at 205).
  const baseCut16 = v48Cut(16)
  const baseTape = v48Tape(baseCut16.source, 16)
  const openMs = Date.parse(baseCut16.source.calendar.regularOpenAt)
  const lateSectorHeld = {
    session: baseCut16.source.calendar.date,
    slot: 6,
    symbol: 'SHOP',
    side: 'LONG' as const,
    entryPriceMicros: '100000000',
    filledAt: stamp(baseCut16.source.calendar.regularOpenAt, 170, 2),
    fullyFilled: true,
    exitPending: false,
    protection: { brokerOrderId: 'stop-2', clientOrderId: 'client-2', stopPriceMicros: '99710000', replaces: null },
    weightBps: 500,
    hedgeWeightBps: 0,
  }
  const lateBook = {
    ...baseCut16.book,
    asOf: stamp(baseCut16.source.calendar.regularOpenAt, 205),
    held: [lateSectorHeld],
    working: [
      { slot: 12, symbol: 'AMD', entryMinute: 204, weightBps: 500, hedgeWeightBps: 0 },
      { slot: 24, symbol: 'AMD', entryMinute: 205, weightBps: 500, hedgeWeightBps: 500 },
    ],
    expectedInventoryHash: v48InventoryHash({
      held: [lateSectorHeld],
      working: [
        { slot: 12, symbol: 'AMD', entryMinute: 204, weightBps: 500, hedgeWeightBps: 0 },
        { slot: 24, symbol: 'AMD', entryMinute: 205, weightBps: 500, hedgeWeightBps: 500 },
      ],
    }),
  }
  expect(
    manageV48HeldRiskWithoutContinuity(
      lateBook,
      baseTape,
      baseDays.map((d) => d.tape),
      new Map(),
      openMs,
      203,
      stamp(baseCut16.source.calendar.regularOpenAt, 204),
      true,
    ),
  ).toEqual([
    { slot: 12, symbol: 'AMD', action: 'reconcile' },
    { slot: 24, symbol: 'AMD', action: 'reconcile' },
    { slot: 6, symbol: 'SHOP', action: 'reconcile' },
  ])
  expect(
    manageV48HeldRiskWithoutContinuity(
      lateBook,
      baseTape,
      baseDays.map((d) => d.tape),
      new Map(),
      openMs,
      204,
      stamp(baseCut16.source.calendar.regularOpenAt, 205),
      true,
    ),
  ).toEqual([
    { action: 'cancel', slot: 12, symbol: 'AMD', cancelHedge: false },
    { slot: 24, symbol: 'AMD', action: 'reconcile' },
    { slot: 6, symbol: 'SHOP', action: 'flatten', closeHedge: false },
  ])
})

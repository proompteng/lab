import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { sha256 } from '../hash'
import { quantityScale } from '../quantity'
import {
  optimizeSpreadAwareEntryLimit,
  scoreEntryLimitSpreadQuality,
  type EntryLimitObservation,
} from './entry-limit-optimizer'
import { FlowExhaustionRejectionReason } from './flow-exhaustion-gate'
import { IntradayAlphaSetup, IntradayAlphaSide, evaluateIntradayAlphaFilter } from './intraday-alpha-filter'
import { prepareIntradayBreadthExhaustion } from './intraday-alpha-filter-breadth'
import { IntradayRegimeRejectionReason, type IntradayRegimeBar } from './intraday-regime-policy'
import { allocateConcurrentPortfolioRisk, type PortfolioRiskCandidate } from './portfolio-risk-allocator'
import { candidateJevProtocolV53Document } from './protocol'
import { RiskParitySide } from './risk-parity-sizing'
import { equityAlphaFilterPolicyForProtocol, portfolioRiskPolicyForProtocol } from './v47-equity-policy'

const { Long, Short } = IntradayAlphaSide
const sessionOpenAt = '2026-12-18T14:30:00.000Z'
const at = (minute: number) => new Date(Date.parse(sessionOpenAt) + minute * 60_000).toISOString()
const observedAt = at(10)
const bar = (symbol: string, minute: number, change = 0n): IntradayRegimeBar => ({
  symbol,
  barStartAt: at(minute),
  openPriceMicros: '100000000',
  highPriceMicros: (100_000_000n + (change > 0n ? change : 0n)).toString(),
  lowPriceMicros: (100_000_000n + (change < 0n ? change : 0n)).toString(),
  closePriceMicros: (100_000_000n + change).toString(),
  volumeAtoms: '1000',
})

const panel = (side: IntradayAlphaSide, aligned: number, extension = 100_000n) =>
  ['NVDA', ...Array.from({ length: 17 }, (_, i) => `S${i}`), 'QQQ', 'IWM'].flatMap((symbol, index) => {
    const delta = index === 0 ? extension : index < aligned ? 100_000n : 0n
    return Array.from({ length: 10 }, (_, m) => bar(symbol, m, m < 9 ? 0n : side === Long ? delta : -delta))
  })
const prepare = (bars: readonly IntradayRegimeBar[]) =>
  Result.getOrThrow(prepareIntradayBreadthExhaustion({ sessionOpenAt, observedAt, bars }))
const evaluate = (bars: readonly IntradayRegimeBar[], side = Long, symbol = 'NVDA') =>
  Result.getOrThrow(prepare(bars)({ symbol, side, evaluatedAt: observedAt }))

describe('opt-in breadth and flow exhaustion', () => {
  test('requires 30% alignment to enter and signals an exit strictly below 25%, on either side', () => {
    for (const side of [Long, Short]) {
      for (const votes of [4, 5, 6, 7]) {
        const result = evaluate(panel(side, votes), side)
        expect(result.flow.admitted).toBe(true)
        expect(result.breadth.alignedBreadthBps).toBe(votes * 500)
        expect(result.admitted).toBe(votes >= 6)
        expect(result.breadth.rejectionReason).toBe(
          votes < 6 ? IntradayRegimeRejectionReason.AdverseBreadthRegime : null,
        )
        expect(result.flipExit.shouldExit).toBe(votes < 5)
      }
    }
  })

  test('rejects relative extension one micro past 25 bp even with aligned breadth, without forcing an exit', () => {
    for (const side of [Long, Short]) {
      expect(evaluate(panel(side, 6, 250_000n), side).admitted).toBe(true)
      const bars = panel(side, 6, 250_001n)
      const result = evaluate(bars, side)
      expect(result.admitted).toBe(false)
      expect(result.breadth.admitted).toBe(true)
      expect(result.flipExit.shouldExit).toBe(false)
      expect(result.flow.rejectionReasons).toEqual([FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded])
      const movingBenchmark = bars.map((row) =>
        row.symbol === 'QQQ' && row.barStartAt === at(9) ? bar('QQQ', 9, side === Long ? 1n : -1n) : row,
      )
      expect(evaluate(movingBenchmark, side).admitted).toBe(true)
    }
    const qqq = panel(Long, 6).map((row) =>
      row.symbol === 'QQQ' && row.barStartAt === at(9) ? bar('QQQ', 9, 250_001n) : row,
    )
    expect(evaluate(qqq, Long, 'QQQ').flow).toMatchObject({ admitted: false, benchmarkSymbolUsed: 'IWM' })
  })

  test('requires ten common completed minutes, never replacing a gap with a zero-volume or forming print', () => {
    const justBefore = '2026-12-18T14:39:59.999999999Z'
    const cut = Result.getOrThrow(
      prepareIntradayBreadthExhaustion({ sessionOpenAt, observedAt: justBefore, bars: panel(Long, 6) }),
    )
    const early = Result.getOrThrow(cut({ symbol: 'NVDA', side: Long, evaluatedAt: justBefore }))
    expect(early.flow).toMatchObject({ admitted: false, ownWindowBarCount: 9, benchmarkWindowBarCount: 9 })
    for (const symbol of ['NVDA', 'QQQ']) {
      const gapped = panel(Long, 6).map((row) =>
        row.symbol === symbol && row.barStartAt === at(4) ? { ...row, volumeAtoms: '0' } : row,
      )
      const result = evaluate([...gapped, bar(symbol, 10, 1_000_000n)])
      expect(result.admitted).toBe(false)
      expect(result.breadth.admitted).toBe(true)
      expect(result.flow.rejectionReasons).toEqual([
        symbol === 'NVDA'
          ? FlowExhaustionRejectionReason.InsufficientOwnHistory
          : FlowExhaustionRejectionReason.InsufficientBenchmarkHistory,
      ])
    }
  })

  test('rolls flow on the exact minute boundary while keeping the session open in breadth', () => {
    const rows = panel(Long, 6).map((row) =>
      row.symbol === 'NVDA' && row.barStartAt === at(0)
        ? { ...row, openPriceMicros: '99000000', lowPriceMicros: '99000000' }
        : row,
    )
    const next = rows.filter((row) => row.barStartAt === at(9)).map((row) => ({ ...row, barStartAt: at(10) }))
    const bars = [...rows, ...next]
    const replay = (evaluatedAt: string) => {
      const signal = Result.getOrThrow(
        prepareIntradayBreadthExhaustion({ sessionOpenAt, observedAt: evaluatedAt, bars }),
      )
      return Result.getOrThrow(signal({ symbol: 'NVDA', side: Long, evaluatedAt }))
    }
    const before = replay('2026-12-18T14:40:59.999999999Z')
    expect(before.flow.rejectionReasons).toEqual([FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded])
    const after = replay(at(11))
    expect(after.flow).toMatchObject({
      ownWindowBarCount: 10,
      benchmarkWindowBarCount: 10,
      signedRelativeExtensionBpsMicros: '10000000',
    })
    expect(after.breadth.alignedBreadthBps).toBe(3_000)
    expect(after.admitted).toBe(true)
  })

  test('stale breadth cannot admit or force a flip, and an exit does not need a passing flow gate', () => {
    const stale = panel(Long, 6).filter((row) => row.barStartAt !== at(9) || ['NVDA', 'QQQ'].includes(row.symbol))
    const result = evaluate(stale)
    expect(result.flow.admitted).toBe(true)
    expect(result.admitted).toBe(false)
    expect(result.breadth.rejectionReason).toBe(IntradayRegimeRejectionReason.InsufficientBreadthEvidence)
    expect(result.flipExit.shouldExit).toBe(false)
    const missingFlow = evaluate(panel(Long, 4).filter((row) => row.barStartAt !== at(2)))
    expect(missingFlow.flow.admitted).toBe(false)
    expect(missingFlow.flipExit.shouldExit).toBe(true)
  })

  test('the prepared cut is immutable, independent of row order and blind to pre-open and future prices', () => {
    const bars = panel(Long, 6)
    const baseline = evaluate(bars)
    const signal = prepare([...bars, ...[-1, 10, 11].map((m) => bar('NVDA', m, 10_000_000n))].reverse())
    const candidate = { symbol: 'NVDA', side: Long, evaluatedAt: observedAt }
    Object.assign(bars[9]!, bar('NVDA', 9, 5_000_000n))
    const verdict = Result.getOrThrow(signal(candidate))
    expect(verdict).toEqual(baseline)
    expect(Object.isFrozen(verdict.breadth)).toBe(true)
    expect(Object.isFrozen(verdict.flipExit)).toBe(true)
    expect(Result.getOrThrow(signal({ ...candidate, side: Short })).breadth.alignedBreadthBps).toBe(0)
    expect(Result.isFailure(signal({ ...candidate, symbol: '' }))).toBe(true)
    for (const evaluatedAt of [at(9), '2026-12-18T14:40:00.000000001Z', 'invalid'])
      expect(Result.isFailure(signal({ ...candidate, evaluatedAt }))).toBe(true)
  })

  test('rejects duplicate instants, overlapping minutes and invalid OHLC at the cut boundary', () => {
    for (const invalid of [
      { ...bar('NVDA', 2), barStartAt: '2026-12-18T14:32:00.000000000Z' },
      bar('NVDA', 2.5),
      { ...bar('NVDA', 2), closePriceMicros: '0' },
    ]) {
      const input = { sessionOpenAt, observedAt, bars: [...panel(Long, 6), invalid] }
      expect(Result.isFailure(prepareIntradayBreadthExhaustion(input))).toBe(true)
    }
    const bars = [...panel(Long, 6), bar('NVDA', 9.5)]
    const midMinute = (observedAt: string) => prepareIntradayBreadthExhaustion({ sessionOpenAt, observedAt, bars })
    expect(Result.isSuccess(midMinute('2026-12-18T14:40:29.999999999Z'))).toBe(true)
    expect(Result.isFailure(midMinute(at(10.5)))).toBe(true)
  })
})

test('shadow replay ranks only surviving quotes, reserves four slots and preserves the exact v53 bytes', () => {
  const protocol = candidateJevProtocolV53Document
  const before = JSON.stringify(protocol)
  expect(sha256(before)).toBe('eb9710691477fdbaa8853151168670e9b00e4fef959dfa8768ff3d14cda47b08')
  const bars = protocol.candidateSymbols.flatMap((symbol, index) => {
    const move = symbol === 'NVDA' ? 260_000n : index < 8 ? 100_000n : -100_000n
    return Array.from({ length: 10 }, (_, m) => bar(symbol, m, m === 9 ? move : 0n))
  })
  const signal = prepare(bars)
  const price = 100_000_000n
  const depth = 100n * quantityScale
  const policy = equityAlphaFilterPolicyForProtocol(protocol)
  const eligible: { quality: bigint; candidate: PortfolioRiskCandidate }[] = []
  const rejected = new Map<string, string>()
  for (const [symbol, side, spreadBps] of [
    ['NVDA', Long, 1n],
    ['AMD', Long, 50n],
    ['COHR', Short, 2n],
    ['SMH', Long, 5n],
    ['MSFT', Short, 1n],
    ['META', Long, 2n],
    ['AAPL', Short, 3n],
    ['AVGO', Long, 4n],
  ] as const) {
    const alpha = Result.getOrThrow(
      evaluateIntradayAlphaFilter(
        {
          symbol,
          side,
          setup: side === Long ? IntradayAlphaSetup.SupportRecovery : IntradayAlphaSetup.ResistanceRejection,
          modeledGainMicros: '100000000',
          modeledLossMicros: '100000000',
          referencePriceMicros: price.toString(),
          stopDistanceMicros: '1000000',
          targetDistanceMicros: '1000000',
          plannedTargetQuantityAtoms: depth.toString(),
          displayedBidQuantityAtoms: depth.toString(),
          evaluatedAt: observedAt,
        },
        policy,
      ),
    )
    expect(alpha.admitted).toBe(true)
    const overlay = Result.getOrThrow(signal(alpha.candidate))
    expect(overlay.breadth.admitted).toBe(true)
    if (!overlay.admitted) {
      rejected.set(symbol, overlay.flow.rejectionReasons.join(','))
      continue
    }
    const halfSpread = (price * spreadBps) / 20_000n
    const signedDistance = side === Long ? 1_000_000n : -1_000_000n
    const input: EntryLimitObservation = {
      symbol,
      side,
      observedAt,
      quote: {
        feed: 'iex',
        source: 'ws',
        eventAt: symbol === 'COHR' ? at(9) : observedAt,
        ingestedAt: observedAt,
        bidPriceMicros: price - halfSpread,
        askPriceMicros: price + halfSpread,
        bidQuantityAtoms: depth,
        askQuantityAtoms: depth,
      },
      trade: { feed: 'iex', eventAt: observedAt, ingestedAt: observedAt, priceMicros: price },
      stopPriceMicros: price - signedDistance,
      takeProfitPriceMicros: price + signedDistance,
    }
    const score = scoreEntryLimitSpreadQuality(input)
    if (!score.admitted) {
      rejected.set(symbol, score.reason)
      continue
    }
    const limit = optimizeSpreadAwareEntryLimit(input)
    if (!limit.admitted) throw new Error(limit.reason)
    eligible.push({
      quality: score.spreadQualityBps,
      candidate: {
        symbol,
        side: side === Long ? RiskParitySide.Long : RiskParitySide.Short,
        plannedEntryPriceMicros: price.toString(),
        effectiveEntryPriceMicros: limit.entryLimitPriceMicros.toString(),
        stopPriceMicros: input.stopPriceMicros.toString(),
        maximumShares: (depth / quantityScale).toString(),
      },
    })
  }
  expect(Object.fromEntries(rejected)).toEqual({
    NVDA: FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded,
    AMD: 'DISPLAYED_SPREAD_TOO_WIDE',
    COHR: 'STALE_QUOTE',
  })
  const equity = '100000000000'
  const candidates = eligible.sort((a, b) => Number(b.quality - a.quality)).map(({ candidate }) => candidate)
  const allocation = Result.getOrThrow(
    allocateConcurrentPortfolioRisk({
      policy: portfolioRiskPolicyForProtocol(protocol),
      book: { cashMicros: equity, buyingPowerMicros: equity, positions: [] },
      candidates,
      reservations: [],
      drawdown: { highWaterEquityMicros: equity, halted: false },
    }),
  )
  expect(allocation.reservations.map(({ symbol }) => symbol)).toEqual(['MSFT', 'META', 'AAPL', 'AVGO'])
  expect(allocation.decisions[4]).toEqual({ admitted: false, reason: 'SLOT_LIMIT' })
  expect(JSON.stringify(protocol)).toBe(before)
})

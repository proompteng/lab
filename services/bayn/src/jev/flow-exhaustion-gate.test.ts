import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { strictParseOptions } from '../schemas'
import {
  FlowExhaustionGateDecisionSchema,
  FlowExhaustionMissingDataBehavior,
  FlowExhaustionRejectionReason,
  FlowExhaustionSide,
  decodeFlowExhaustionGatePolicy,
  defaultFlowExhaustionGatePolicy,
  defaultFlowExhaustionGatePolicyHash,
  evaluateFlowExhaustionGate,
  neutralFallbackFlowExhaustionGatePolicy,
  neutralFallbackFlowExhaustionGatePolicyHash,
  resolveFlowExhaustionBenchmarkSymbol,
  type FlowExhaustionBar,
} from './flow-exhaustion-gate'
import { v47EquityPolicyHash, v51EquityPolicyHash, v52EquityPolicyHash } from './v47-equity-policy'

const makeBar = (
  symbol: string,
  minuteOffset: number,
  openMicros: bigint,
  closeMicros: bigint,
  options?: { readonly highMicros?: bigint; readonly lowMicros?: bigint; readonly volumeAtoms?: bigint },
): FlowExhaustionBar => {
  const baseMs = Date.parse('2026-12-10T14:30:00.000Z')
  const startIso = new Date(baseMs + minuteOffset * 60_000).toISOString()
  const maxOC = openMicros > closeMicros ? openMicros : closeMicros
  const minOC = openMicros < closeMicros ? openMicros : closeMicros
  const high = options?.highMicros ?? maxOC
  const low = options?.lowMicros ?? minOC
  return {
    symbol,
    barStartAt: startIso,
    openPriceMicros: openMicros.toString(),
    highPriceMicros: high.toString(),
    lowPriceMicros: low.toString(),
    closePriceMicros: closeMicros.toString(),
    volumeAtoms: (options?.volumeAtoms ?? 100_000_000_000n).toString(),
  }
}

const atMinute = (minuteOffset: number, extraMs = 0): string =>
  new Date(Date.parse('2026-12-10T14:30:00.000Z') + minuteOffset * 60_000 + extraMs).toISOString()

const makeLinearSeries = (
  symbol: string,
  startMinute: number,
  count: number,
  startMicros: bigint,
  endMicros: bigint,
): FlowExhaustionBar[] => {
  const bars: FlowExhaustionBar[] = []
  for (let i = 0; i < count; i += 1) {
    const o = startMicros + ((endMicros - startMicros) * BigInt(i)) / BigInt(count)
    const c = startMicros + ((endMicros - startMicros) * BigInt(i + 1)) / BigInt(count)
    bars.push(makeBar(symbol, startMinute + i, o, c))
  }
  return bars
}

describe('flow-exhaustion-gate', () => {
  it('validates canonical default presets, hashes, and rejects invalid policies', () => {
    expect(Result.isSuccess(decodeFlowExhaustionGatePolicy(defaultFlowExhaustionGatePolicy))).toBe(true)
    expect(Result.isSuccess(decodeFlowExhaustionGatePolicy(neutralFallbackFlowExhaustionGatePolicy))).toBe(true)
    expect(defaultFlowExhaustionGatePolicyHash).toBe(
      Result.getOrThrow(canonicalHashV1Result(defaultFlowExhaustionGatePolicy)),
    )
    expect(neutralFallbackFlowExhaustionGatePolicyHash).toBe(
      Result.getOrThrow(canonicalHashV1Result(neutralFallbackFlowExhaustionGatePolicy)),
    )
    expect(defaultFlowExhaustionGatePolicyHash).not.toBe(neutralFallbackFlowExhaustionGatePolicyHash)

    expect(
      Result.isFailure(
        decodeFlowExhaustionGatePolicy({
          ...defaultFlowExhaustionGatePolicy,
          fallbackBenchmarkSymbol: defaultFlowExhaustionGatePolicy.benchmarkSymbol,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFlowExhaustionGatePolicy({
          ...defaultFlowExhaustionGatePolicy,
          minimumWindowBars: 11,
          lookbackBars: 10,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFlowExhaustionGatePolicy({
          ...defaultFlowExhaustionGatePolicy,
          maximumRelativeFlowExtensionBps: 10_001,
        }),
      ),
    ).toBe(true)

    const badDecision = evaluateFlowExhaustionGate(
      { symbol: 'NVDA', side: FlowExhaustionSide.Long, evaluatedAt: atMinute(20), ownBars: [], benchmarkBars: [] },
      { ...defaultFlowExhaustionGatePolicy, fallbackBenchmarkSymbol: 'QQQ' },
    )
    expect(badDecision.admitted).toBe(false)
    expect(badDecision.neutralPassthrough).toBe(false)
    expect(badDecision.rejectionReasons).toEqual([FlowExhaustionRejectionReason.InvalidPolicy])
  })

  it('rejects malformed bar series (wrong symbol, duplicate timestamps, invalid OHLC) fail-closed even under neutral fallback', () => {
    const validBench = makeLinearSeries('QQQ', 10, 10, 500_000_000n, 500_000_000n)
    const wrongSymbol = makeLinearSeries('AAPL', 10, 10, 100_000_000n, 100_000_000n)
    const wrongSymDecision = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: wrongSymbol,
        benchmarkBars: validBench,
      },
      neutralFallbackFlowExhaustionGatePolicy,
    )
    expect(wrongSymDecision.admitted).toBe(false)
    expect(wrongSymDecision.neutralPassthrough).toBe(false)
    expect(wrongSymDecision.rejectionReasons).toEqual([FlowExhaustionRejectionReason.InvalidBarSeries])

    const duplicate = [...makeLinearSeries('NVDA', 10, 5, 100_000_000n, 100_000_000n)]
    duplicate.push(duplicate[duplicate.length - 1]!)
    const dupDecision = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(15),
        ownBars: duplicate,
        benchmarkBars: validBench,
      },
      neutralFallbackFlowExhaustionGatePolicy,
    )
    expect(dupDecision.admitted).toBe(false)
    expect(dupDecision.rejectionReasons).toEqual([FlowExhaustionRejectionReason.InvalidBarSeries])

    const badOhlc = {
      ...makeBar('NVDA', 10, 100_000_000n, 101_000_000n),
      highPriceMicros: '99000000',
    }
    const ohlcDecision = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: [badOhlc, ...makeLinearSeries('NVDA', 11, 9, 100_000_000n, 100_000_000n)],
        benchmarkBars: validBench,
      },
      neutralFallbackFlowExhaustionGatePolicy,
    )
    expect(ohlcDecision.admitted).toBe(false)
    expect(ohlcDecision.rejectionReasons).toEqual([FlowExhaustionRejectionReason.InvalidCandidate])
  })

  it('enforces strict decisionHash integrity and tamper detection via FlowExhaustionGateDecisionSchema', () => {
    const ownBars = makeLinearSeries('NVDA', 10, 10, 100_000_000n, 100_200_000n)
    const benchBars = makeLinearSeries('QQQ', 10, 10, 500_000_000n, 500_000_000n)
    const decision = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt: atMinute(20, 5_000),
      ownBars,
      benchmarkBars: benchBars,
    })

    const decoded = Schema.decodeUnknownSync(FlowExhaustionGateDecisionSchema, strictParseOptions)(decision)
    expect(decoded).toEqual(decision)
    expect(decoded.admitted).toBe(true)
    expect(decoded.policyHash).toBe(defaultFlowExhaustionGatePolicyHash)

    expect(() =>
      Schema.decodeUnknownSync(
        FlowExhaustionGateDecisionSchema,
        strictParseOptions,
      )({
        ...decision,
        admitted: false,
      }),
    ).toThrow()

    expect(() =>
      Schema.decodeUnknownSync(
        FlowExhaustionGateDecisionSchema,
        strictParseOptions,
      )({
        ...decision,
        decisionHash: 'f'.repeat(64),
      }),
    ).toThrow()
  })

  it('enforces exact zero-lookahead causality by ignoring in-progress and future bars', () => {
    const baseOwn = makeLinearSeries('NVDA', 10, 10, 100_000_000n, 100_100_000n)
    const baseBench = makeLinearSeries('QQQ', 10, 10, 500_000_000n, 500_000_000n)
    const evaluatedAt = atMinute(20, 30_000)

    const clean = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt,
      ownBars: baseOwn,
      benchmarkBars: baseBench,
    })

    // Append an in-progress bar starting at minute 20 (ends at 21 > 20:30) and a future bar at minute 21 with extreme moves.
    const contaminatedOwn = [
      ...baseOwn,
      makeBar('NVDA', 20, 100_100_000n, 150_000_000n),
      makeBar('NVDA', 21, 150_000_000n, 200_000_000n),
    ]
    const contaminatedBench = [...baseBench, makeBar('QQQ', 20, 500_000_000n, 400_000_000n)]
    const withFuture = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt,
      ownBars: contaminatedOwn,
      benchmarkBars: contaminatedBench,
    })

    expect(withFuture).toEqual(clean)
    expect(withFuture.decisionHash).toBe(clean.decisionHash)
    expect(withFuture.ownWindowBarCount).toBe(10)
    expect(withFuture.benchmarkWindowBarCount).toBe(10)
  })

  it('enforces exact BigInt 25.000000 bps boundary for LONG and SHORT via cross-multiplication', () => {
    // Base price 1,000,000,000 micros ($1,000.00): 25 bps = 2,500,000 micros; 25.000001 bps = 2,500,001 micros.
    const flatBench = makeLinearSeries('QQQ', 10, 10, 500_000_000n, 500_000_000n)
    const evalAt = atMinute(20)

    const longExact = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt: evalAt,
      ownBars: makeLinearSeries('NVDA', 10, 10, 1_000_000_000n, 1_002_500_000n),
      benchmarkBars: flatBench,
    })
    expect(longExact.admitted).toBe(true)
    expect(longExact.signedRelativeExtensionBpsMicros).toBe('25000000')

    const longOver = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt: evalAt,
      ownBars: makeLinearSeries('NVDA', 10, 10, 1_000_000_000n, 1_002_500_001n),
      benchmarkBars: flatBench,
    })
    expect(longOver.admitted).toBe(false)
    expect(longOver.rejectionReasons).toEqual([FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded])
    expect(longOver.signedRelativeExtensionBpsMicros).toBe('25000010')

    const shortExact = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Short,
      evaluatedAt: evalAt,
      ownBars: makeLinearSeries('NVDA', 10, 10, 1_000_000_000n, 997_500_000n),
      benchmarkBars: flatBench,
    })
    expect(shortExact.admitted).toBe(true)
    expect(shortExact.signedRelativeExtensionBpsMicros).toBe('25000000')

    const shortOver = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Short,
      evaluatedAt: evalAt,
      ownBars: makeLinearSeries('NVDA', 10, 10, 1_000_000_000n, 997_499_999n),
      benchmarkBars: flatBench,
    })
    expect(shortOver.admitted).toBe(false)
    expect(shortOver.rejectionReasons).toEqual([FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded])
    expect(shortOver.signedRelativeExtensionBpsMicros).toBe('25000010')

    // Common market move cancels out: both stock and QQQ rally +40 bps => relative extension is 0 bps (admitted).
    const commonRally = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt: evalAt,
      ownBars: makeLinearSeries('NVDA', 10, 10, 100_000_000n, 100_400_000n),
      benchmarkBars: makeLinearSeries('QQQ', 10, 10, 500_000_000n, 502_000_000n),
    })
    expect(commonRally.admitted).toBe(true)
    expect(commonRally.signedRelativeExtensionBpsMicros).toBe('0')
  })

  it('uses IWM fallback benchmark when evaluating QQQ itself to avoid zero self-subtraction', () => {
    expect(resolveFlowExhaustionBenchmarkSymbol('QQQ', defaultFlowExhaustionGatePolicy)).toBe('IWM')
    expect(resolveFlowExhaustionBenchmarkSymbol('NVDA', defaultFlowExhaustionGatePolicy)).toBe('QQQ')

    const decision = evaluateFlowExhaustionGate({
      symbol: 'QQQ',
      side: FlowExhaustionSide.Long,
      evaluatedAt: atMinute(20),
      ownBars: makeLinearSeries('QQQ', 10, 10, 500_000_000n, 501_500_000n), // +30 bps
      benchmarkBars: makeLinearSeries('IWM', 10, 10, 200_000_000n, 200_000_000n), // 0 bps
    })
    expect(decision.benchmarkSymbolUsed).toBe('IWM')
    expect(decision.admitted).toBe(false)
    expect(decision.rejectionReasons).toEqual([FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded])
    expect(decision.signedRelativeExtensionBpsMicros).toBe('30000000')
  })

  it('distinguishes FAIL_CLOSED vs NEUTRAL_PASSTHROUGH for stale and insufficient history', () => {
    const oneBar = makeLinearSeries('NVDA', 19, 1, 100_000_000n, 100_000_000n)
    const staleBench = makeLinearSeries('QQQ', 5, 10, 500_000_000n, 500_000_000n) // ends minute 15 -> 5m stale at minute 20

    const closed = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: oneBar,
        benchmarkBars: staleBench,
      },
      defaultFlowExhaustionGatePolicy,
    )
    expect(closed.admitted).toBe(false)
    expect(closed.neutralPassthrough).toBe(false)
    expect(closed.rejectionReasons).toEqual([
      FlowExhaustionRejectionReason.InsufficientOwnHistory,
      FlowExhaustionRejectionReason.StaleBenchmarkBars,
    ])

    const passthrough = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: oneBar,
        benchmarkBars: staleBench,
      },
      neutralFallbackFlowExhaustionGatePolicy,
    )
    expect(passthrough.admitted).toBe(true)
    expect(passthrough.neutralPassthrough).toBe(true)
    expect(passthrough.rejectionReasons).toEqual([
      FlowExhaustionRejectionReason.InsufficientOwnHistory,
      FlowExhaustionRejectionReason.StaleBenchmarkBars,
    ])
    expect(
      Schema.decodeUnknownSync(FlowExhaustionGateDecisionSchema, strictParseOptions)(passthrough).neutralPassthrough,
    ).toBe(true)
  })

  it('supports optional volume-weighted bar OFI exhaustion gate with zero-range and zero-volume safety', () => {
    const policyWithOfi = {
      ...defaultFlowExhaustionGatePolicy,
      maximumAlignedOrderFlowImbalanceBps: 2_500,
      missingDataBehavior: FlowExhaustionMissingDataBehavior.FailClosed,
    }
    const flatBench = makeLinearSeries('QQQ', 10, 10, 500_000_000n, 500_000_000n)
    // Bars close at exact high (+10000 bps CLV) with flat open-to-close return => passes relative ext, fails OFI.
    const exhaustedBars = [
      makeBar('NVDA', 18, 100_000_000n, 100_000_000n, {
        highMicros: 100_000_000n,
        lowMicros: 99_000_000n,
        volumeAtoms: 1_000n,
      }),
      makeBar('NVDA', 19, 100_000_000n, 100_000_000n, {
        highMicros: 100_000_000n,
        lowMicros: 99_000_000n,
        volumeAtoms: 2_000n,
      }),
    ]
    const longRejected = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: exhaustedBars,
        benchmarkBars: flatBench,
      },
      policyWithOfi,
    )
    expect(longRejected.admitted).toBe(false)
    expect(longRejected.rejectionReasons).toEqual([FlowExhaustionRejectionReason.OrderFlowImbalanceExhausted])
    expect(longRejected.alignedOrderFlowImbalanceBps).toBe('10000')

    const shortAdmitted = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Short,
        evaluatedAt: atMinute(20),
        ownBars: exhaustedBars,
        benchmarkBars: flatBench,
      },
      policyWithOfi,
    )
    expect(shortAdmitted.admitted).toBe(true)
    expect(shortAdmitted.alignedOrderFlowImbalanceBps).toBe('-10000')

    // Zero-range and zero-volume bars must not divide by zero.
    const zeroBars = [
      makeBar('NVDA', 18, 100_000_000n, 100_000_000n, {
        highMicros: 100_000_000n,
        lowMicros: 100_000_000n,
        volumeAtoms: 0n,
      }),
      makeBar('NVDA', 19, 100_000_000n, 100_000_000n, {
        highMicros: 100_000_000n,
        lowMicros: 100_000_000n,
        volumeAtoms: 0n,
      }),
    ]
    const zeroDecision = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: zeroBars,
        benchmarkBars: flatBench,
      },
      policyWithOfi,
    )
    expect(zeroDecision.admitted).toBe(true)
    expect(zeroDecision.alignedOrderFlowImbalanceBps).toBeNull()
  })

  it('aligns own and benchmark return intervals to common bar timestamps before comparing', () => {
    // Own has 10 bars: +40 bps in minutes 10..17, flat in minutes 18..19.
    // Benchmark only has the latest 2 bars (18..19, flat). Comparing unaligned endpoints would spuriously report +40 bps.
    const ownBars = [
      ...makeLinearSeries('NVDA', 10, 8, 100_000_000n, 100_400_000n),
      ...makeLinearSeries('NVDA', 18, 2, 100_400_000n, 100_400_000n),
    ]
    const partialBench = makeLinearSeries('QQQ', 18, 2, 500_000_000n, 500_000_000n)
    const aligned = evaluateFlowExhaustionGate({
      symbol: 'NVDA',
      side: FlowExhaustionSide.Long,
      evaluatedAt: atMinute(20),
      ownBars,
      benchmarkBars: partialBench,
    })
    expect(aligned.admitted).toBe(true)
    expect(aligned.ownWindowBarCount).toBe(2)
    expect(aligned.benchmarkWindowBarCount).toBe(2)
    expect(aligned.ownReturnBpsMicros).toBe('0')
    expect(aligned.benchmarkReturnBpsMicros).toBe('0')
    expect(aligned.signedRelativeExtensionBpsMicros).toBe('0')

    // When fewer than minimumWindowBars timestamps overlap, classify as missing history.
    const disjointOwn = [
      makeBar('NVDA', 10, 100_000_000n, 100_000_000n),
      makeBar('NVDA', 19, 100_400_000n, 100_400_000n),
    ]
    const disjointBench = [
      makeBar('QQQ', 11, 500_000_000n, 500_000_000n),
      makeBar('QQQ', 19, 500_000_000n, 500_000_000n),
    ]
    const closed = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: disjointOwn,
        benchmarkBars: disjointBench,
      },
      defaultFlowExhaustionGatePolicy,
    )
    expect(closed.admitted).toBe(false)
    expect(closed.neutralPassthrough).toBe(false)
    expect(closed.ownWindowBarCount).toBe(1)
    expect(closed.benchmarkWindowBarCount).toBe(1)
    expect(closed.rejectionReasons).toEqual([FlowExhaustionRejectionReason.InsufficientBenchmarkHistory])

    const passthrough = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: disjointOwn,
        benchmarkBars: disjointBench,
      },
      neutralFallbackFlowExhaustionGatePolicy,
    )
    expect(passthrough.admitted).toBe(true)
    expect(passthrough.neutralPassthrough).toBe(true)
    expect(passthrough.rejectionReasons).toEqual([FlowExhaustionRejectionReason.InsufficientBenchmarkHistory])

    // Both series individually pass the 2m freshness limit (ends at minute 20 and 19),
    // but their intersection [10, 11] ends at minute 12 (8m stale) and must fail freshness.
    const staleOverlapOwn = [
      makeBar('NVDA', 10, 100_000_000n, 100_000_000n),
      makeBar('NVDA', 11, 100_000_000n, 100_000_000n),
      makeBar('NVDA', 19, 100_000_000n, 100_000_000n),
    ]
    const staleOverlapBench = [
      makeBar('QQQ', 10, 500_000_000n, 500_000_000n),
      makeBar('QQQ', 11, 500_000_000n, 500_000_000n),
      makeBar('QQQ', 18, 500_000_000n, 500_000_000n),
    ]
    const staleClosed = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: staleOverlapOwn,
        benchmarkBars: staleOverlapBench,
      },
      defaultFlowExhaustionGatePolicy,
    )
    expect(staleClosed.admitted).toBe(false)
    expect(staleClosed.neutralPassthrough).toBe(false)
    expect(staleClosed.ownWindowBarCount).toBe(2)
    expect(staleClosed.benchmarkWindowBarCount).toBe(2)
    expect(staleClosed.ownReturnBpsMicros).toBeNull()
    expect(staleClosed.rejectionReasons).toEqual([FlowExhaustionRejectionReason.StaleBenchmarkBars])

    const stalePassthrough = evaluateFlowExhaustionGate(
      {
        symbol: 'NVDA',
        side: FlowExhaustionSide.Long,
        evaluatedAt: atMinute(20),
        ownBars: staleOverlapOwn,
        benchmarkBars: staleOverlapBench,
      },
      neutralFallbackFlowExhaustionGatePolicy,
    )
    expect(stalePassthrough.admitted).toBe(true)
    expect(stalePassthrough.neutralPassthrough).toBe(true)
    expect(stalePassthrough.rejectionReasons).toEqual([FlowExhaustionRejectionReason.StaleBenchmarkBars])
  })

  it('leaves pinned active protocol policy hashes completely unchanged', () => {
    expect(v47EquityPolicyHash).toBeString()
    expect(v51EquityPolicyHash).toBeString()
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
  })
})

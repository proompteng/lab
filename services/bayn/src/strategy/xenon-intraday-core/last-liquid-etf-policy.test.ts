import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { candidateJevProtocolV60Document, candidateJevProtocolV60Identity } from '../../jev/protocol'
import { v60EquityPolicyHash } from '../../jev/protocol-schema'
import { originatingXenonDecisionMinute } from '../../jev/xenon-signals'
import {
  decodeLastLiquidEtfPolicy,
  defaultLastLiquidEtfPolicy,
  effectiveLastLiquidEtfHoldMinutes,
  evaluateLastLiquidEtfOutcome,
  evaluateLastLiquidEtfPolicy,
  lastLiquidBroadEtfSymbols,
  lastLiquidEtfOrderTag,
  lastLiquidEtfPolicyHash,
  type LastLiquidEtfSymbolObservation,
} from './last-liquid-etf-policy'
import { defaultXenonIntradayCorePolicy, xenonIntradayCoreIdentity } from './policy'
import type { XenonObservedQuote } from './signals'

const tightQuote = (mid = 400): XenonObservedQuote => {
  const bidPrice = mid - 0.01
  const askPrice = mid + 0.01
  const midPrice = 0.5 * (bidPrice + askPrice)
  const spreadBps = ((askPrice - bidPrice) / midPrice) * 10_000
  return {
    bidPrice,
    askPrice,
    midPrice,
    spreadBps,
    bidNotionalUsd: 100_000,
    askNotionalUsd: 100_000,
  }
}

const obs = (
  symbol: string,
  prevRegularClose: number | null,
  first30mClose: number | null,
  signalClose: number | null,
  observedQuote?: XenonObservedQuote | null,
): LastLiquidEtfSymbolObservation => ({
  symbol,
  prevRegularClose,
  first30mClose,
  signalClose,
  ...(observedQuote === undefined ? {} : { observedQuote }),
})

describe('bayn.xenon-last-liquid-etf-policy.v1', () => {
  test('decodes default policy deterministically and rejects SPY or altered hard flat', () => {
    const decoded = decodeLastLiquidEtfPolicy(defaultLastLiquidEtfPolicy)
    expect(Result.isSuccess(decoded)).toBe(true)
    const hash1 = Result.getOrThrow(lastLiquidEtfPolicyHash(Result.getOrThrow(decoded)))
    const hash2 = Result.getOrThrow(lastLiquidEtfPolicyHash(defaultLastLiquidEtfPolicy))
    expect(hash1).toMatch(/^[0-9a-f]{64}$/)
    expect(hash1).toBe(hash2)
    expect(lastLiquidBroadEtfSymbols).toEqual(['IWM', 'QQQ'])

    expect(
      Result.isFailure(
        decodeLastLiquidEtfPolicy({
          ...defaultLastLiquidEtfPolicy,
          candidateSymbols: ['IWM', 'QQQ', 'SPY'],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeLastLiquidEtfPolicy({
          ...defaultLastLiquidEtfPolicy,
          hardFlatBeforeCloseMinutes: 0,
        }),
      ),
    ).toBe(true)
  })

  test('excludes context-only SPY and trades eligible QQQ/IWM equal-weight', () => {
    const res = evaluateLastLiquidEtfPolicy({
      equityUsd: 100_000,
      totalMinutes: 390,
      minute: 359,
      hasPrevRegularSession: true,
      positions: [],
      observations: [
        obs('SPY', 500, 502, 503, tightQuote(503)),
        obs('QQQ', 400, 404, 405, tightQuote(405)),
        obs('IWM', 200, 198, 197, tightQuote(197)),
      ],
    })

    expect(res.sessionRejectionReason).toBeNull()
    expect(res.effectiveHoldMinutes).toBe(24)
    expect(res.orders.map((o) => [o.symbol, o.side, o.tag, o.notionalUsd, o.maxHoldMinutes])).toEqual([
      ['IWM', 'SHORT', lastLiquidEtfOrderTag, 22_500, 24],
      ['QQQ', 'LONG', lastLiquidEtfOrderTag, 22_500, 24],
    ])
    const spyDecision = res.symbolDecisions.find((d) => d.symbol === 'SPY')
    expect(spyDecision).toEqual({
      symbol: 'SPY',
      r1Bps: null,
      side: null,
      admitted: false,
      rejectionReason: 'NON_CANDIDATE_CONTEXT_ONLY_EXCLUDED',
    })
  })

  test('single eligible ETF keeps own-ETF benchmark and never bypasses control checks', () => {
    const wideQuote: XenonObservedQuote = {
      bidPrice: 199.5,
      askPrice: 200.5,
      midPrice: 200,
      spreadBps: 50,
      bidNotionalUsd: 100_000,
      askNotionalUsd: 100_000,
    }
    const viaLiquidity = evaluateLastLiquidEtfPolicy({
      equityUsd: 100_000,
      totalMinutes: 390,
      minute: 359,
      hasPrevRegularSession: true,
      positions: [],
      observations: [obs('QQQ', 400, 402, 403, tightQuote(403)), obs('IWM', 200, 198, 199, wideQuote)],
    })
    expect(viaLiquidity.orders.map((o) => [o.symbol, o.side, o.notionalUsd])).toEqual([['QQQ', 'LONG', 45_000]])
    expect(viaLiquidity.symbolDecisions.find((d) => d.symbol === 'IWM')?.rejectionReason).toBe(
      'LIQUIDITY_UNAVAILABLE_OR_WIDE',
    )

    const viaDefense = evaluateLastLiquidEtfPolicy({
      equityUsd: 100_000,
      totalMinutes: 390,
      minute: 359,
      hasPrevRegularSession: true,
      positions: [],
      observations: [obs('QQQ', 400, 402, 403), obs('IWM', 200, 198, 199)],
      eligibleCandidate: (symbol, side) => !(symbol === 'IWM' && side === 'SHORT'),
    })
    expect(viaDefense.orders.map((o) => [o.symbol, o.side, o.notionalUsd])).toEqual([['QQQ', 'LONG', 45_000]])
    expect(viaDefense.symbolDecisions.find((d) => d.symbol === 'IWM')?.rejectionReason).toBe('INELIGIBLE_CANDIDATE')
  })

  test('enforces full-session, post-P2, grace window, hard-flat clamping, open positions, and prior-session guards', () => {
    const base = {
      equityUsd: 100_000,
      totalMinutes: 390,
      minute: 359,
      hasPrevRegularSession: true,
      positions: [],
      observations: [obs('QQQ', 400, 402, 403)],
    }

    expect(evaluateLastLiquidEtfPolicy({ ...base, totalMinutes: 210, minute: 179 }).sessionRejectionReason).toBe(
      'SHORTENED_SESSION_EXCLUDED',
    )
    expect(evaluateLastLiquidEtfPolicy({ ...base, minute: 329 }).sessionRejectionReason).toBe('P2_NOT_EXITED')
    expect(evaluateLastLiquidEtfPolicy({ ...base, minute: 358 }).sessionRejectionReason).toBe(
      'OUTSIDE_FINAL_INTERVAL_WINDOW',
    )
    expect(evaluateLastLiquidEtfPolicy({ ...base, minute: 362, graceMinutes: 2 }).sessionRejectionReason).toBe(
      'OUTSIDE_FINAL_INTERVAL_WINDOW',
    )
    expect(evaluateLastLiquidEtfPolicy({ ...base, hasPrevRegularSession: false }).sessionRejectionReason).toBe(
      'MISSING_PRIOR_SESSION',
    )
    expect(
      evaluateLastLiquidEtfPolicy({
        ...base,
        positions: [{ symbol: 'QQQ', side: 'LONG', shares: 10, markPrice: 403 }],
      }).sessionRejectionReason,
    ).toBe('OPEN_POSITIONS_PRESENT')

    expect(effectiveLastLiquidEtfHoldMinutes({ effectiveMinute: 359, totalMinutes: 390 })).toBe(24)
    expect(effectiveLastLiquidEtfHoldMinutes({ effectiveMinute: 361, totalMinutes: 390 })).toBe(22)
    expect(effectiveLastLiquidEtfHoldMinutes({ effectiveMinute: 362, totalMinutes: 390 })).toBe(0)
    expect(effectiveLastLiquidEtfHoldMinutes({ effectiveMinute: 359, totalMinutes: 210 })).toBe(0)

    const graceRes = evaluateLastLiquidEtfPolicy({ ...base, minute: 361, graceMinutes: 2 })
    expect(graceRes.orders).toHaveLength(1)
    expect(graceRes.orders[0]?.maxHoldMinutes).toBe(22)
  })

  test('rejects zero signal, builds ordered protective brackets, and scales cleanly under 3x riskMultiplier', () => {
    const zero = evaluateLastLiquidEtfPolicy({
      equityUsd: 100_000,
      totalMinutes: 390,
      minute: 359,
      hasPrevRegularSession: true,
      positions: [],
      observations: [obs('QQQ', 400, 400, 401)],
    })
    expect(zero.orders).toHaveLength(0)
    expect(zero.symbolDecisions[0]?.rejectionReason).toBe('ZERO_SIGNAL')

    const scaled = evaluateLastLiquidEtfPolicy({
      equityUsd: 100_000,
      riskMultiplier: 3,
      totalMinutes: 390,
      minute: 359,
      hasPrevRegularSession: true,
      positions: [],
      observations: [obs('QQQ', 400, 404, 405)],
    })
    expect(scaled.orders).toHaveLength(1)
    const order = scaled.orders[0]!
    expect(order.notionalUsd).toBe(135_000)
    expect(order.bracketMicros.safetyTakeProfitPriceMicros).toBeNull()
    expect(order.bracketMicros.stopDistanceBps).toBe(150)
    expect(order.bracketMicros.stopLimitPriceMicros).toBeLessThan(order.bracketMicros.stopPriceMicros)
    expect(order.bracketMicros.stopPriceMicros).toBeLessThan(order.bracketMicros.entryLimitPriceMicros)
  })

  test('evaluates adverse execution cases: 10bp entry collar miss, 150bp stop breach, and break-even RT cost', () => {
    const missed = evaluateLastLiquidEtfOutcome({
      side: 'LONG',
      signalClosePrice: 400,
      entryOpenPrice: 400.45,
      exitOpenPrice: 402,
      roundTripCostBps: 2,
      maxEntryCollarBps: 10,
    })
    expect(missed).toEqual({
      filled: false,
      stopped: false,
      grossBps: 0,
      netBps: 0,
      breakEvenRoundTripBps: 0,
    })

    const stopped = evaluateLastLiquidEtfOutcome({
      side: 'LONG',
      signalClosePrice: 400,
      entryOpenPrice: 400,
      exitOpenPrice: 401,
      intervalLow: 393.9,
      roundTripCostBps: 2,
      stopBps: 150,
      stopLimitSlippageBps: 20,
    })
    expect(stopped).toEqual({
      filled: true,
      stopped: true,
      grossBps: -170,
      netBps: -172,
      breakEvenRoundTripBps: -170,
    })

    const filled = evaluateLastLiquidEtfOutcome({
      side: 'SHORT',
      signalClosePrice: 400,
      entryOpenPrice: 400,
      exitOpenPrice: 399.6,
      intervalHigh: 401,
      roundTripCostBps: 4,
    })
    expect(filled.filled).toBe(true)
    expect(filled.stopped).toBe(false)
    expect(filled.grossBps).toBeCloseTo(10, 6)
    expect(filled.netBps).toBeCloseTo(6, 6)
    expect(filled.breakEvenRoundTripBps).toBeCloseTo(10, 6)
  })

  test('remains unwired from V60/Xenon live runtime and preserves pinned protocol hashes', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV60Identity.protocolHash).toMatch(/^[0-9a-f]{64}$/)
    expect(Result.isSuccess(xenonIntradayCoreIdentity(defaultXenonIntradayCorePolicy))).toBe(true)
    expect(originatingXenonDecisionMinute(359, 0, candidateJevProtocolV60Document, 390)).toBeNull()
  })
})

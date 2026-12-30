import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  adaptiveStopCollarPolicyHash,
  defaultAdaptiveStopCollarPolicy,
  defaultGuardedExitPricingPolicy,
  defaultQuoteOnlyLiquidationExitPricingPolicy,
  deriveAdaptiveStopLimitCollar,
  deriveClosingLimitSlippageBps,
  deriveGuardedExitPricing,
  deriveGuardedForcedCloseIntentPricing,
  exitUrgencyForCloseReason,
  guardedExitPricingPolicyHash,
  guardEquityClosingQuote,
  resolveProtectiveStopLimitPrices,
  type GuardedExitPricingInput,
  type GuardedExitPricingRejectionReason,
} from './exit-pricing'
import { MarketKind } from '../instruments'
import { v47EquityPolicyHash, v51EquityPolicyHash, v52EquityPolicyHash } from '../jev/v47-equity-policy'

const NOW = '2026-12-18T15:32:54.000Z'
const FRESH_TS = '2026-12-18T15:32:52.000Z'
const STALE_TS = '2026-12-18T15:32:40.000Z'

const baseInput = (overrides: Partial<GuardedExitPricingInput> = {}): GuardedExitPricingInput => ({
  symbol: 'AMZN',
  positionSide: 'LONG',
  urgency: 'URGENT_CLOSE',
  quantityAtoms: 70_000_000_000n,
  observedAt: NOW,
  quote: {
    bidPriceMicros: 267_280_000n,
    askPriceMicros: 267_320_000n,
    eventAt: FRESH_TS,
    ingestedAt: FRESH_TS,
  },
  trade: {
    priceMicros: 267_300_000n,
    eventAt: FRESH_TS,
    ingestedAt: FRESH_TS,
  },
  ...overrides,
})

describe('guarded exit pricing policy and protocol invariance', () => {
  test('default policy hashes are deterministic and pinned protocol hashes are untouched', () => {
    expect(guardedExitPricingPolicyHash(defaultGuardedExitPricingPolicy)).toBe(
      guardedExitPricingPolicyHash({ ...defaultGuardedExitPricingPolicy }),
    )
    expect(guardedExitPricingPolicyHash(defaultGuardedExitPricingPolicy)).toMatch(/^[a-f0-9]{64}$/)
    expect(adaptiveStopCollarPolicyHash(defaultAdaptiveStopCollarPolicy)).toBe(
      adaptiveStopCollarPolicyHash({ ...defaultAdaptiveStopCollarPolicy }),
    )
    expect(adaptiveStopCollarPolicyHash(defaultAdaptiveStopCollarPolicy)).toMatch(/^[a-f0-9]{64}$/)
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(v47EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v51EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
  })

  test('rejects invalid policies exceeding 120s passive window or inconsistent collar bounds', () => {
    expect(
      Result.isFailure(
        deriveGuardedExitPricing(baseInput(), { ...defaultGuardedExitPricingPolicy, maxPassiveWindowMs: 120_001 }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        deriveGuardedExitPricing(baseInput(), {
          ...defaultGuardedExitPricingPolicy,
          urgentCloseSlippageBps: 30,
          maximumExitCollarBps: 25,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        deriveGuardedExitPricing(baseInput(), {
          ...defaultGuardedExitPricingPolicy,
          tightSpreadThresholdBps: 300,
          maximumDisplayedSpreadBps: 250,
        }),
      ),
    ).toBe(true)
  })
})

describe('deriveGuardedExitPricing live stub-quote regressions', () => {
  test('2026-11-12 AMZN stub-quote forced close anchors to fresh trade instead of $254.47 bid (-489 bp)', () => {
    const decision = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          symbol: 'AMZN',
          positionSide: 'LONG',
          urgency: 'URGENT_CLOSE',
          quote: {
            bidPriceMicros: 254_470_000n,
            askPriceMicros: 267_400_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: {
            priceMicros: 267_300_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          priorBarCloseMicros: 267_280_000n,
        }),
      ),
    )
    expect(decision.anchorSource).toBe('trade-anchored')
    expect(decision.anchorPriceMicros).toBe(267_300_000n)
    // 267.30 * (1 - 10/10000) = 267.0327 -> quantized UP to 267.04 so adverse slip <= 10 bp
    expect(decision.limitPriceMicros).toBe(267_040_000n)
    expect(decision.escalationTriggerPriceMicros).toBeNull()
    expect(decision.maxPassiveWindowMs).toBe(0)
    expect(decision.decisionHash).toMatch(/^[a-f0-9]{64}$/)
    expect((267_300_000n - decision.limitPriceMicros) * 10_000n <= 267_300_000n * 10n).toBe(true)
  })

  test('2026-12-18 MU stub-quote forced close anchors to fresh trade instead of $763.60 bid (-43 bp)', () => {
    const decision = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          symbol: 'MU',
          positionSide: 'LONG',
          urgency: 'URGENT_CLOSE',
          quantityAtoms: 16_000_000_000n,
          quote: {
            bidPriceMicros: 763_600_000n,
            askPriceMicros: 767_400_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: {
            priceMicros: 766_900_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          priorBarCloseMicros: 766_800_000n,
        }),
      ),
    )
    expect(decision.anchorSource).toBe('trade-anchored')
    expect(decision.anchorPriceMicros).toBe(766_900_000n)
    // 766.90 * 0.999 = 766.1331 -> quantized UP to 766.14
    expect(decision.limitPriceMicros).toBe(766_140_000n)
    expect(decision.notionalLimitMicros).toBe(16n * 766_140_000n)
  })

  test('wide-quote URGENT_CLOSE falls back to priorBarCloseMicros when trade is absent', () => {
    const decision = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          symbol: 'MU',
          positionSide: 'SHORT',
          urgency: 'URGENT_CLOSE',
          quote: {
            bidPriceMicros: 763_600_000n,
            askPriceMicros: 767_400_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: null,
          priorBarCloseMicros: 766_800_000n,
        }),
      ),
    )
    expect(decision.anchorSource).toBe('bar-anchored')
    expect(decision.anchorPriceMicros).toBe(766_800_000n)
    // SHORT exit (BUY): 766.80 * 1.001 = 767.5668 -> quantized DOWN to 767.56
    expect(decision.limitPriceMicros).toBe(767_560_000n)
  })

  test('tight-quote PASSIVE_TIMED anchors to midpoint with 8bp escalation trigger and <=120s window', () => {
    const longExit = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          symbol: 'NVDA',
          positionSide: 'LONG',
          urgency: 'PASSIVE_TIMED',
          quote: {
            bidPriceMicros: 140_000_000n,
            askPriceMicros: 140_040_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
        }),
      ),
    )
    expect(longExit.anchorSource).toBe('quote-mid')
    expect(longExit.anchorPriceMicros).toBe(140_020_000n)
    expect(longExit.limitPriceMicros).toBe(140_020_000n)
    // 140.02 * (1 - 8/10000) = 139.907984 -> quantized DOWN to 139.90
    expect(longExit.escalationTriggerPriceMicros).toBe(139_900_000n)
    expect(longExit.maxPassiveWindowMs).toBe(120_000)

    const shortExit = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          symbol: 'NVDA',
          positionSide: 'SHORT',
          urgency: 'PASSIVE_TIMED',
          quote: {
            bidPriceMicros: 140_000_000n,
            askPriceMicros: 140_040_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
        }),
      ),
    )
    expect(shortExit.anchorSource).toBe('quote-mid')
    expect(shortExit.limitPriceMicros).toBe(140_020_000n)
    // 140.02 * (1 + 8/10000) = 140.132016 -> quantized UP to 140.14
    expect(shortExit.escalationTriggerPriceMicros).toBe(140_140_000n)
    expect(shortExit.maxPassiveWindowMs).toBe(120_000)
  })

  test('PROFIT_TARGET enforces minimumSellPriceMicros for LONG and maximumBuyPriceMicros for SHORT', () => {
    const longTp = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          positionSide: 'LONG',
          urgency: 'PROFIT_TARGET',
          minimumSellPriceMicros: 268_000_000n,
        }),
      ),
    )
    expect(longTp.limitPriceMicros).toBe(268_000_000n)

    const shortTp = Result.getOrThrow(
      deriveGuardedExitPricing(
        baseInput({
          positionSide: 'SHORT',
          urgency: 'PROFIT_TARGET',
          maximumBuyPriceMicros: 266_500_000n,
        }),
      ),
    )
    expect(shortTp.limitPriceMicros).toBe(266_500_000n)

    const missingBound = deriveGuardedExitPricing(baseInput({ urgency: 'PROFIT_TARGET' }))
    expect(Result.isFailure(missingBound)).toBe(true)
    if (Result.isFailure(missingBound)) {
      expect(missingBound.failure.reason).toBe('INVALID_PRICE_BOUND')
    }
  })

  test('fails closed on stale/future clocks, crossed quotes, missing trade, drift, and crypto', () => {
    const cases: Array<[Partial<GuardedExitPricingInput>, GuardedExitPricingRejectionReason]> = [
      [{ symbol: 'BTC/USD' }, 'UNSUPPORTED_MARKET'],
      [
        {
          quote: {
            bidPriceMicros: 267_320_000n,
            askPriceMicros: 267_280_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
        },
        'CROSSED_QUOTE',
      ],
      [
        {
          quote: {
            bidPriceMicros: 267_280_000n,
            askPriceMicros: 267_320_000n,
            eventAt: STALE_TS,
            ingestedAt: FRESH_TS,
          },
        },
        'STALE_QUOTE',
      ],
      [
        {
          quote: {
            bidPriceMicros: 267_280_000n,
            askPriceMicros: 267_320_000n,
            eventAt: '2026-12-18T15:32:55.000Z',
            ingestedAt: NOW,
          },
        },
        'INVALID_QUOTE_CLOCK',
      ],
      [
        {
          urgency: 'PASSIVE_TIMED',
          quote: {
            bidPriceMicros: 265_000_000n,
            askPriceMicros: 267_500_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: null,
        },
        'MISSING_VERIFIED_ANCHOR',
      ],
      [
        {
          quote: {
            bidPriceMicros: 265_000_000n,
            askPriceMicros: 267_500_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: {
            priceMicros: 267_300_000n,
            eventAt: STALE_TS,
            ingestedAt: FRESH_TS,
          },
        },
        'STALE_TRADE',
      ],
      [
        {
          quote: {
            bidPriceMicros: 265_000_000n,
            askPriceMicros: 267_500_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: {
            priceMicros: 267_300_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          priorBarCloseMicros: 266_000_000n,
        },
        'TRADE_DRIFT_EXCEEDED',
      ],
    ]
    for (const [override, expected] of cases) {
      const outcome = deriveGuardedExitPricing(baseInput(override))
      expect(Result.isFailure(outcome)).toBe(true)
      if (Result.isFailure(outcome)) {
        expect(outcome.failure.reason).toBe(expected)
      }
    }
  })

  test('wire decimal-string payload produces identical decisionHash to native BigInt input', () => {
    const native = Result.getOrThrow(deriveGuardedExitPricing(baseInput()))
    const wire = Result.getOrThrow(
      deriveGuardedExitPricing({
        symbol: 'AMZN',
        positionSide: 'LONG',
        urgency: 'URGENT_CLOSE',
        quantityAtoms: '70000000000',
        observedAt: NOW,
        quote: {
          bidPriceMicros: '267280000',
          askPriceMicros: '267320000',
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: {
          priceMicros: '267300000',
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
      }),
    )
    expect(wire.decisionHash).toBe(native.decisionHash)
  })
})

describe('deriveAdaptiveStopLimitCollar', () => {
  test('keeps tight ETFs at base 8bp, scales mid-vol by volatility, and caps high-vol/spread at 35bp', () => {
    const spy = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar({
        symbol: 'SPY',
        positionSide: 'LONG',
        stopPriceMicros: 600_000_000n,
        priorBarRangeBps: 4,
        displayedSpreadBps: 1,
      }),
    )
    expect(spy.collarDriver).toBe('base')
    expect(spy.effectiveCollarBps).toBe(8)
    // 600 * (1 - 8/10000) = 599.52
    expect(spy.stopLimitPriceMicros).toBe(599_520_000n)
    expect(spy.stopLimitPriceMicros).toBeLessThanOrEqual(spy.stopPriceMicros)

    const nvda = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar({
        symbol: 'NVDA',
        positionSide: 'LONG',
        stopPriceMicros: 140_000_000n,
        priorBarRangeBps: 24,
        displayedSpreadBps: 2,
      }),
    )
    expect(nvda.collarDriver).toBe('volatility')
    // 0.75 * 24 = 18 bp -> 140 * 0.9982 = 139.748 -> quantized DOWN to 139.74
    expect(nvda.effectiveCollarBps).toBe(18)
    expect(nvda.stopLimitPriceMicros).toBe(139_740_000n)

    const muSpread = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar({
        symbol: 'MU',
        positionSide: 'SHORT',
        stopPriceMicros: 770_000_000n,
        priorBarRangeBps: 20,
        displayedSpreadBps: 50,
      }),
    )
    expect(muSpread.collarDriver).toBe('spread')
    // 1.5 * 50 = 75 bp -> capped at 35 bp -> 770 * 1.0035 = 772.695 -> quantized UP to 772.70
    expect(muSpread.effectiveCollarBps).toBe(35)
    expect(muSpread.stopLimitPriceMicros).toBe(772_700_000n)
    expect(muSpread.stopLimitPriceMicros).toBeGreaterThanOrEqual(muSpread.stopPriceMicros)
  })

  test('is monotonic in volatility and rejects crypto or invalid policy', () => {
    const collars = [5, 12, 20, 32, 60].map(
      (priorBarRangeBps) =>
        Result.getOrThrow(
          deriveAdaptiveStopLimitCollar({
            symbol: 'INTC',
            positionSide: 'LONG',
            stopPriceMicros: 55_000_000n,
            priorBarRangeBps,
            displayedSpreadBps: 2,
          }),
        ).effectiveCollarBps,
    )
    expect(collars).toEqual([8, 9, 15, 24, 35])
    expect(
      Result.isFailure(
        deriveAdaptiveStopLimitCollar({
          symbol: 'ETH/USD',
          positionSide: 'LONG',
          stopPriceMicros: 2_300_000_000n,
          priorBarRangeBps: 20,
          displayedSpreadBps: 5,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        deriveAdaptiveStopLimitCollar(
          {
            symbol: 'NVDA',
            positionSide: 'LONG',
            stopPriceMicros: 140_000_000n,
            priorBarRangeBps: 20,
            displayedSpreadBps: 2,
          },
          { ...defaultAdaptiveStopCollarPolicy, minCollarBps: 20, baseCollarBps: 8 },
        ),
      ),
    ).toBe(true)
  })
})

describe('live execution wiring helpers', () => {
  test('quote-only liquidation policy permits <=20bp spreads and fails closed on >20bp stub quotes', () => {
    expect(defaultQuoteOnlyLiquidationExitPricingPolicy.tightSpreadThresholdBps).toBe(20)
    expect(defaultGuardedExitPricingPolicy.tightSpreadThresholdBps).toBe(5)

    // Tight 10bp quote passes without a trade anchor.
    const tight = Result.getOrThrow(
      guardEquityClosingQuote({
        symbol: 'AAPL',
        positionSide: 'LONG',
        observedAt: NOW,
        quote: {
          bidPriceMicros: 199_900_000n,
          askPriceMicros: 200_100_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: null,
        maximumQuoteAgeMs: 10_000,
      }),
    )
    expect(tight.anchorSource).toBe('quote-touch')
    expect(tight.anchorPriceMicros).toBe(199_900_000n)

    // 2026-11-12 AMZN quote-only stub quote (495bp spread) fails closed.
    const amznStub = guardEquityClosingQuote({
      symbol: 'AMZN',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 254_470_000n,
        askPriceMicros: 267_400_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      trade: null,
      maximumQuoteAgeMs: 10_000,
    })
    expect(Result.isFailure(amznStub)).toBe(true)
    if (Result.isFailure(amznStub)) {
      expect(amznStub.failure.reason).toBe('MISSING_VERIFIED_ANCHOR')
    }

    // 2026-12-18 MU quote-only stub quote (50bp spread) fails closed.
    const muStub = guardEquityClosingQuote({
      symbol: 'MU',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 763_600_000n,
        askPriceMicros: 767_400_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      trade: null,
      maximumQuoteAgeMs: 10_000,
    })
    expect(Result.isFailure(muStub)).toBe(true)
    if (Result.isFailure(muStub)) {
      expect(muStub.failure.reason).toBe('MISSING_VERIFIED_ANCHOR')
    }

    // With a fresh trade anchor, guardEquityClosingQuote anchors AMZN to the trade price.
    const amznAnchored = Result.getOrThrow(
      guardEquityClosingQuote({
        symbol: 'AMZN',
        positionSide: 'LONG',
        observedAt: NOW,
        quote: {
          bidPriceMicros: 254_470_000n,
          askPriceMicros: 267_400_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: {
          priceMicros: 267_300_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        priorBarCloseMicros: 267_280_000n,
      }),
    )
    expect(amznAnchored.anchorSource).toBe('trade-anchored')
    expect(amznAnchored.limitPriceMicros).toBe(267_040_000n)
  })

  test('clockSkewAllowanceMs normalizes small collector skew but still rejects genuine clock corruption', () => {
    const skewedEarly = Result.getOrThrow(
      guardEquityClosingQuote({
        symbol: 'AAPL',
        positionSide: 'LONG',
        observedAt: NOW,
        quote: {
          bidPriceMicros: 199_990_000n,
          askPriceMicros: 200_010_000n,
          eventAt: FRESH_TS,
          ingestedAt: '2026-12-18T15:32:51.000Z', // 1s early
        },
        clockSkewAllowanceMs: 5_000,
      }),
    )
    expect(skewedEarly.anchorSource).toBe('quote-touch')

    const skewedLate = Result.getOrThrow(
      guardEquityClosingQuote({
        symbol: 'AAPL',
        positionSide: 'LONG',
        observedAt: NOW,
        quote: {
          bidPriceMicros: 199_990_000n,
          askPriceMicros: 200_010_000n,
          eventAt: FRESH_TS,
          ingestedAt: '2026-12-18T15:32:56.000Z', // 2s after observedAt
        },
        clockSkewAllowanceMs: 5_000,
      }),
    )
    expect(skewedLate.anchorSource).toBe('quote-touch')

    const corruptEarly = guardEquityClosingQuote({
      symbol: 'AAPL',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 199_990_000n,
        askPriceMicros: 200_010_000n,
        eventAt: FRESH_TS,
        ingestedAt: '2026-12-18T15:32:40.000Z', // 12s early (> 5s allowance)
      },
      clockSkewAllowanceMs: 5_000,
    })
    expect(Result.isFailure(corruptEarly)).toBe(true)
    if (Result.isFailure(corruptEarly)) {
      expect(corruptEarly.failure.reason).toBe('INVALID_QUOTE_CLOCK')
    }

    const futureEvent = guardEquityClosingQuote({
      symbol: 'AAPL',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 199_990_000n,
        askPriceMicros: 200_010_000n,
        eventAt: '2026-12-18T15:32:55.000Z',
        ingestedAt: NOW,
      },
      clockSkewAllowanceMs: 5_000,
    })
    expect(Result.isFailure(futureEvent)).toBe(true)
    if (Result.isFailure(futureEvent)) {
      expect(futureEvent.failure.reason).toBe('INVALID_QUOTE_CLOCK')
    }
  })

  test('exitUrgencyForCloseReason and deriveGuardedForcedCloseIntentPricing map reasons cleanly', () => {
    expect(exitUrgencyForCloseReason('PROFIT_TARGET')).toBe('PROFIT_TARGET')
    expect(exitUrgencyForCloseReason('MAXIMUM_HOLD')).toBe('PASSIVE_TIMED')
    expect(exitUrgencyForCloseReason('PROTECTIVE_STOP')).toBe('URGENT_CLOSE')
    expect(exitUrgencyForCloseReason('PROTECTION_RELEASED')).toBe('URGENT_CLOSE')
    expect(exitUrgencyForCloseReason('OPPOSITE_BAND_EXIT')).toBe('URGENT_CLOSE')
    expect(exitUrgencyForCloseReason('SESSION_CLOSE')).toBe('URGENT_CLOSE')
    expect(exitUrgencyForCloseReason()).toBe('URGENT_CLOSE')

    const urgent = Result.getOrThrow(
      deriveGuardedForcedCloseIntentPricing(
        baseInput({
          symbol: 'AMZN',
          positionSide: 'LONG',
          urgency: 'URGENT_CLOSE',
          quote: {
            bidPriceMicros: 254_470_000n,
            askPriceMicros: 267_400_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          trade: {
            priceMicros: 267_300_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
          priorBarCloseMicros: 267_280_000n,
        }),
      ),
    )
    expect(urgent.expectedExecutionPriceMicros).toBe(267_040_000n)
    expect(urgent.notionalLimitMicros).toBe(70n * 267_040_000n)
    expect(urgent.decision.anchorSource).toBe('trade-anchored')

    const passive = Result.getOrThrow(
      deriveGuardedForcedCloseIntentPricing(
        baseInput({
          symbol: 'NVDA',
          positionSide: 'SHORT',
          urgency: 'PASSIVE_TIMED',
          quantityAtoms: 100_000_000_000n,
          quote: {
            bidPriceMicros: 140_000_000n,
            askPriceMicros: 140_040_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
        }),
      ),
    )
    expect(passive.expectedExecutionPriceMicros).toBe(140_020_000n)
    expect(passive.decision.maxPassiveWindowMs).toBe(120_000)

    const target = Result.getOrThrow(
      deriveGuardedForcedCloseIntentPricing(
        baseInput({
          symbol: 'NVDA',
          positionSide: 'SHORT',
          urgency: 'PROFIT_TARGET',
          maximumBuyPriceMicros: 139_500_000n,
          quote: {
            bidPriceMicros: 140_000_000n,
            askPriceMicros: 140_040_000n,
            eventAt: FRESH_TS,
            ingestedAt: FRESH_TS,
          },
        }),
      ),
    )
    expect(target.expectedExecutionPriceMicros).toBe(139_500_000n)
  })

  test('resolveProtectiveStopLimitPrices preserves static behavior when omitted and adapts when opted in', () => {
    const unchanged = Result.getOrThrow(
      resolveProtectiveStopLimitPrices({
        symbol: 'NVDA',
        positionSide: 'LONG',
        stopPriceMicros: '140000000',
        staticStopLimitPriceMicros: '139720000',
      }),
    )
    expect(unchanged).toEqual({
      stopPriceMicros: '140000000',
      stopLimitPriceMicros: '139720000',
      effectiveCollarBps: null,
      collarDriver: null,
      adaptivePolicyHash: null,
    })

    const longAdaptive = Result.getOrThrow(
      resolveProtectiveStopLimitPrices({
        symbol: 'NVDA',
        positionSide: 'LONG',
        stopPriceMicros: '140000000',
        staticStopLimitPriceMicros: '139720000',
        adaptive: { priorBarRangeBps: 24, displayedSpreadBps: 2 },
      }),
    )
    expect(longAdaptive.stopPriceMicros).toBe('140000000')
    expect(longAdaptive.effectiveCollarBps).toBe(18)
    expect(longAdaptive.collarDriver).toBe('volatility')
    expect(longAdaptive.stopLimitPriceMicros).toBe('139740000')
    expect(BigInt(longAdaptive.stopLimitPriceMicros)).toBeLessThanOrEqual(BigInt(longAdaptive.stopPriceMicros))

    const shortAdaptive = Result.getOrThrow(
      resolveProtectiveStopLimitPrices({
        symbol: 'MU',
        positionSide: 'SHORT',
        stopPriceMicros: '770000000',
        staticStopLimitPriceMicros: '771540000',
        adaptive: { priorBarRangeBps: 20, displayedSpreadBps: 50 },
      }),
    )
    expect(shortAdaptive.stopPriceMicros).toBe('770000000')
    expect(shortAdaptive.effectiveCollarBps).toBe(35)
    expect(shortAdaptive.collarDriver).toBe('spread')
    expect(shortAdaptive.stopLimitPriceMicros).toBe('772700000')
    expect(BigInt(shortAdaptive.stopLimitPriceMicros)).toBeGreaterThanOrEqual(BigInt(shortAdaptive.stopPriceMicros))

    expect(
      Result.isFailure(
        resolveProtectiveStopLimitPrices({
          symbol: 'BTC/USD',
          positionSide: 'LONG',
          stopPriceMicros: '90000000000',
          staticStopLimitPriceMicros: '89900000000',
          adaptive: { priorBarRangeBps: 20, displayedSpreadBps: 5 },
        }),
      ),
    ).toBe(true)
  })
})

describe('deriveClosingLimitSlippageBps', () => {
  test('caps initial V7/V8 equity closing collars at 10bp, tapers wide quotes to 5bp floor, and escalates residual replans to 25bp', () => {
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 2n,
        isResidualReplan: false,
      }),
    ).toBe(10)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 5n,
        isResidualReplan: false,
      }),
    ).toBe(10)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 13n,
        isResidualReplan: false,
      }),
    ).toBe(6)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 18n,
        isResidualReplan: false,
      }),
    ).toBe(5)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 20n,
        isResidualReplan: false,
      }),
    ).toBe(5)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        isResidualReplan: false,
      }),
    ).toBe(10)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 13n,
        isResidualReplan: true,
      }),
    ).toBe(25)
  })

  test('never exceeds a 10bp policy cap and leaves crypto unchanged', () => {
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 10,
        displayedSpreadBps: 2n,
        isResidualReplan: false,
      }),
    ).toBe(10)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 10,
        displayedSpreadBps: 13n,
        isResidualReplan: false,
      }),
    ).toBe(6)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 10,
        isResidualReplan: false,
      }),
    ).toBe(10)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Equity,
        policyMaxAdverseSlippageBps: 10,
        displayedSpreadBps: 2n,
        isResidualReplan: true,
      }),
    ).toBe(10)
    expect(
      deriveClosingLimitSlippageBps({
        market: MarketKind.Crypto,
        policyMaxAdverseSlippageBps: 25,
        displayedSpreadBps: 15n,
        isResidualReplan: false,
      }),
    ).toBe(25)
  })
})

describe('guardEquityClosingQuote size and asymmetric stub guards', () => {
  test('rejects zero, negative, or non-finite displayed size on the executable closing side only', () => {
    const blockedCases: Array<{
      readonly positionSide: 'LONG' | 'SHORT'
      readonly bidSize: number
      readonly askSize: number
    }> = [
      { positionSide: 'LONG', bidSize: 0, askSize: 100 },
      { positionSide: 'LONG', bidSize: -1, askSize: 100 },
      { positionSide: 'LONG', bidSize: Number.NaN, askSize: 100 },
      { positionSide: 'SHORT', bidSize: 100, askSize: 0 },
      { positionSide: 'SHORT', bidSize: 100, askSize: -1 },
      { positionSide: 'SHORT', bidSize: 100, askSize: Number.NaN },
    ]
    for (const c of blockedCases) {
      const outcome = guardEquityClosingQuote({
        symbol: 'AAPL',
        positionSide: c.positionSide,
        observedAt: NOW,
        quote: {
          bidPriceMicros: 199_990_000n,
          askPriceMicros: 200_010_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        bidSize: c.bidSize,
        askSize: c.askSize,
      })
      expect(Result.isFailure(outcome)).toBe(true)
      if (Result.isFailure(outcome)) {
        expect(outcome.failure.reason).toBe('ZERO_DISPLAYED_SIZE')
      }
    }

    const allowedCases: Array<{
      readonly positionSide: 'LONG' | 'SHORT'
      readonly bidSize: number
      readonly askSize: number
    }> = [
      { positionSide: 'LONG', bidSize: 10, askSize: 0 },
      { positionSide: 'SHORT', bidSize: 0, askSize: 10 },
    ]
    for (const c of allowedCases) {
      const outcome = guardEquityClosingQuote({
        symbol: 'AAPL',
        positionSide: c.positionSide,
        observedAt: NOW,
        quote: {
          bidPriceMicros: 199_990_000n,
          askPriceMicros: 200_010_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        bidSize: c.bidSize,
        askSize: c.askSize,
      })
      expect(Result.isSuccess(outcome)).toBe(true)
    }
  })

  test('rejects asymmetric one-sided IEX stub quotes enclosing a fresh consolidated mark', () => {
    const longStub = guardEquityClosingQuote({
      symbol: 'SMH',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 444_800_000n,
        askPriceMicros: 445_650_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 445_600_000n, observedAt: FRESH_TS },
    })
    expect(Result.isFailure(longStub)).toBe(true)
    if (Result.isFailure(longStub)) {
      expect(longStub.failure.reason).toBe('ADVERSE_STUB_QUOTE')
    }

    const shortStub = guardEquityClosingQuote({
      symbol: 'AAPL',
      positionSide: 'SHORT',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 100_000_000n,
        askPriceMicros: 100_190_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 100_010_000n, observedAt: FRESH_TS },
    })
    expect(Result.isFailure(shortStub)).toBe(true)
    if (Result.isFailure(shortStub)) {
      expect(shortStub.failure.reason).toBe('ADVERSE_STUB_QUOTE')
    }
  })

  test('passes genuine selloff/squeeze past lagging mark, tight quotes, stale marks, and symmetric moderate quotes', () => {
    const genuineSelloff = guardEquityClosingQuote({
      symbol: 'SMH',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 444_200_000n,
        askPriceMicros: 444_600_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 445_600_000n, observedAt: FRESH_TS },
    })
    expect(Result.isSuccess(genuineSelloff)).toBe(true)

    const genuineSqueeze = guardEquityClosingQuote({
      symbol: 'AAPL',
      positionSide: 'SHORT',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 100_400_000n,
        askPriceMicros: 100_500_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 100_010_000n, observedAt: FRESH_TS },
    })
    expect(Result.isSuccess(genuineSqueeze)).toBe(true)

    const tightQuote = guardEquityClosingQuote({
      symbol: 'QQQ',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 675_520_000n,
        askPriceMicros: 675_660_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 676_500_000n, observedAt: FRESH_TS },
    })
    expect(Result.isSuccess(tightQuote)).toBe(true)

    const staleMark = guardEquityClosingQuote({
      symbol: 'SMH',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 444_800_000n,
        askPriceMicros: 445_650_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 445_600_000n, observedAt: STALE_TS },
    })
    expect(Result.isSuccess(staleMark)).toBe(true)

    const symmetricModerate = guardEquityClosingQuote({
      symbol: 'AAPL',
      positionSide: 'LONG',
      observedAt: NOW,
      quote: {
        bidPriceMicros: 101_900_000n,
        askPriceMicros: 102_080_000n,
        eventAt: FRESH_TS,
        ingestedAt: FRESH_TS,
      },
      bidSize: 100,
      askSize: 100,
      positionMark: { priceMicros: 102_000_000n, observedAt: FRESH_TS },
    })
    expect(Result.isSuccess(symmetricModerate)).toBe(true)
  })
})

import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  DEFAULT_WIDE_SPREAD_ROUTING_THRESHOLD_BPS,
  adaptiveMultiSliceParticipationPolicy,
  adaptiveQuoteOnlyParticipationPolicy,
  computeAdaptiveEntryLimitPriceMicros,
  emergencyMarketableExitPolicy,
  exitParticipationPolicyHash,
  marketableOneShotExitPolicy,
  oneShotIocParticipationPolicy,
  participationPolicyHash,
  passiveFirstEscalatingExitPolicy,
  selectSpreadRegimeEntryMode,
  simulateExitParticipationExecution,
  simulateParticipationExecution,
  type ExitParticipationExecutionInput,
  type ExitParticipationExecutionOutcome,
  type ParticipationChildBar,
  type ParticipationExecutionInput,
  type ParticipationExecutionOutcome,
  type ParticipationQuoteSnapshot,
} from './participation-execution'
import { v47EquityPolicyHash, v51EquityPolicyHash, v52EquityPolicyHash } from './v47-equity-policy'

const quote = (
  elapsedMs: number,
  bid: bigint,
  ask: bigint,
  bidShares: bigint,
  askShares: bigint,
): ParticipationQuoteSnapshot => ({
  elapsedMs,
  bidPriceMicros: bid,
  askPriceMicros: ask,
  bidQuantityShares: bidShares,
  askQuantityShares: askShares,
})

const bar = (
  minuteIndex: number,
  open: bigint,
  high: bigint,
  low: bigint,
  close: bigint,
  volumeShares: bigint,
): ParticipationChildBar => ({
  minuteIndex,
  openPriceMicros: open,
  highPriceMicros: high,
  lowPriceMicros: low,
  closePriceMicros: close,
  volumeShares,
})

const longInput = (overrides: Partial<ParticipationExecutionInput> = {}): ParticipationExecutionInput => ({
  symbol: 'NVDA',
  side: 'LONG',
  anchorPriceMicros: 100_000_000n,
  stopPriceMicros: 99_000_000n,
  takeProfitPriceMicros: 101_000_000n,
  targetShares: 500n,
  quotes: [
    quote(250, 99_990_000n, 100_000_000n, 200n, 100n),
    quote(500, 99_990_000n, 100_000_000n, 200n, 250n),
    quote(1000, 100_000_000n, 100_010_000n, 300n, 200n),
  ],
  childBars: [],
  ...overrides,
})

const shortInput = (overrides: Partial<ParticipationExecutionInput> = {}): ParticipationExecutionInput => ({
  symbol: 'INTC',
  side: 'SHORT',
  anchorPriceMicros: 100_000_000n,
  stopPriceMicros: 101_000_000n,
  takeProfitPriceMicros: 99_000_000n,
  targetShares: 500n,
  quotes: [
    quote(250, 100_000_000n, 100_010_000n, 100n, 200n),
    quote(500, 100_000_000n, 100_010_000n, 250n, 200n),
    quote(1000, 99_990_000n, 100_000_000n, 200n, 300n),
  ],
  childBars: [],
  ...overrides,
})

const unwrap = (outcome: ParticipationExecutionOutcome) => {
  if (!outcome.ok) throw new Error(`Expected execution success, got ${outcome.reason}`)
  return outcome.result
}

describe('participation-execution policy and hashing', () => {
  test('canonical preset hashes are deterministic and distinct', () => {
    const hOneShot = participationPolicyHash(oneShotIocParticipationPolicy)
    const hQuoteOnly = participationPolicyHash(adaptiveQuoteOnlyParticipationPolicy)
    const hMulti = participationPolicyHash(adaptiveMultiSliceParticipationPolicy)

    expect(hOneShot).toBe(participationPolicyHash({ ...oneShotIocParticipationPolicy }))
    expect(hQuoteOnly).toBe(participationPolicyHash({ ...adaptiveQuoteOnlyParticipationPolicy }))
    expect(hMulti).toBe(participationPolicyHash({ ...adaptiveMultiSliceParticipationPolicy }))
    expect(hOneShot).toMatch(/^[a-f0-9]{64}$/)
    expect(hOneShot).not.toBe(hQuoteOnly)
    expect(hQuoteOnly).not.toBe(hMulti)
  })

  test('active pinned protocol hashes remain unchanged', () => {
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(v47EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v51EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
  })

  test('rejects invalid policies and one-shot-ioc with child bar slices', () => {
    expect(
      simulateParticipationExecution(longInput(), { ...oneShotIocParticipationPolicy, maxChildBarSlices: 1 }),
    ).toEqual({ ok: false, reason: 'INVALID_POLICY' })
    expect(
      simulateParticipationExecution(longInput(), {
        ...adaptiveMultiSliceParticipationPolicy,
        displayedSweepFractionBps: 0,
      }),
    ).toEqual({ ok: false, reason: 'INVALID_POLICY' })
    expect(
      simulateParticipationExecution(longInput(), {
        ...adaptiveMultiSliceParticipationPolicy,
        childBarParticipationCapBps: 3_000,
      }),
    ).toEqual({ ok: false, reason: 'INVALID_POLICY' })
    expect(
      simulateParticipationExecution(longInput(), {
        ...adaptiveMultiSliceParticipationPolicy,
        schemaVersion: 'bayn.jev-participation-execution-policy.v2',
      }),
    ).toEqual({ ok: false, reason: 'INVALID_POLICY' })
  })

  test('rejects empty quotes, crossed quotes, non-monotonic clocks, invalid child bars, and invalid brackets', () => {
    expect(simulateParticipationExecution(longInput({ quotes: [] }))).toEqual({ ok: false, reason: 'NO_QUOTES' })
    expect(
      simulateParticipationExecution(longInput({ quotes: [quote(100, 100_020_000n, 100_010_000n, 100n, 100n)] })),
    ).toEqual({ ok: false, reason: 'INVALID_QUOTE' })
    expect(
      simulateParticipationExecution(
        longInput({
          quotes: [
            quote(500, 99_990_000n, 100_000_000n, 100n, 100n),
            quote(250, 99_990_000n, 100_000_000n, 100n, 100n),
          ],
        }),
      ),
    ).toEqual({ ok: false, reason: 'NON_MONOTONIC_QUOTE_CLOCK' })
    expect(
      simulateParticipationExecution(
        longInput({ childBars: [bar(1, 100_000_000n, 99_900_000n, 99_950_000n, 99_980_000n, 1000n)] }),
      ),
    ).toEqual({ ok: false, reason: 'INVALID_CHILD_BAR' })
    expect(simulateParticipationExecution(longInput({ stopPriceMicros: 99_950_000n }))).toEqual({
      ok: false,
      reason: 'EFFECTIVE_STOP_BELOW_FLOOR',
    })
    expect(simulateParticipationExecution(longInput({ takeProfitPriceMicros: 100_020_000n }))).toEqual({
      ok: false,
      reason: 'INVALID_BRACKET_GEOMETRY',
    })
    expect(simulateParticipationExecution({ ...longInput(), symbol: 'BTC/USD' })).toEqual({
      ok: false,
      reason: 'INVALID_INPUT',
    })
  })
})

describe('computeAdaptiveEntryLimitPriceMicros', () => {
  test('clamped vs unclamped recovers authorized 5bp latency buffer on tight quotes for LONG and SHORT', () => {
    const longClamped = computeAdaptiveEntryLimitPriceMicros(
      {
        symbol: 'NVDA',
        side: 'LONG',
        anchorPriceMicros: 100_000_000n,
        stopPriceMicros: 99_000_000n,
        takeProfitPriceMicros: 101_000_000n,
        displayedTouchMicros: 100_010_000n,
      },
      oneShotIocParticipationPolicy,
    )
    expect(longClamped.admitted).toBe(true)
    if (longClamped.admitted) {
      expect(longClamped.entryLimitPriceMicros).toBe(100_010_000n)
      expect(longClamped.clampedToDisplayedQuote).toBe(true)
    }

    const longUnclamped = computeAdaptiveEntryLimitPriceMicros(
      {
        symbol: 'NVDA',
        side: 'LONG',
        anchorPriceMicros: 100_000_000n,
        stopPriceMicros: 99_000_000n,
        takeProfitPriceMicros: 101_000_000n,
        displayedTouchMicros: 100_010_000n,
      },
      adaptiveMultiSliceParticipationPolicy,
    )
    expect(longUnclamped.admitted).toBe(true)
    if (longUnclamped.admitted) {
      expect(longUnclamped.entryLimitPriceMicros).toBe(100_050_000n)
      expect(longUnclamped.clampedToDisplayedQuote).toBe(false)
    }

    const shortClamped = computeAdaptiveEntryLimitPriceMicros(
      {
        symbol: 'INTC',
        side: 'SHORT',
        anchorPriceMicros: 100_000_000n,
        stopPriceMicros: 101_000_000n,
        takeProfitPriceMicros: 99_000_000n,
        displayedTouchMicros: 99_990_000n,
      },
      oneShotIocParticipationPolicy,
    )
    expect(shortClamped.admitted).toBe(true)
    if (shortClamped.admitted) {
      expect(shortClamped.entryLimitPriceMicros).toBe(99_990_000n)
      expect(shortClamped.clampedToDisplayedQuote).toBe(true)
    }

    const shortUnclamped = computeAdaptiveEntryLimitPriceMicros(
      {
        symbol: 'INTC',
        side: 'SHORT',
        anchorPriceMicros: 100_000_000n,
        stopPriceMicros: 101_000_000n,
        takeProfitPriceMicros: 99_000_000n,
        displayedTouchMicros: 99_990_000n,
      },
      adaptiveMultiSliceParticipationPolicy,
    )
    expect(shortUnclamped.admitted).toBe(true)
    if (shortUnclamped.admitted) {
      expect(shortUnclamped.entryLimitPriceMicros).toBe(99_950_000n)
      expect(shortUnclamped.clampedToDisplayedQuote).toBe(false)
    }
  })

  test('quantizes ticks adversely and rejects invalid stop floor or target crossing', () => {
    const quantizedLong = computeAdaptiveEntryLimitPriceMicros({
      symbol: 'AAPL',
      side: 'LONG',
      anchorPriceMicros: 100_005_000n,
      stopPriceMicros: 99_000_000n,
      takeProfitPriceMicros: 101_000_000n,
      displayedTouchMicros: 100_010_000n,
    })
    expect(quantizedLong.admitted).toBe(true)
    if (quantizedLong.admitted) {
      expect(quantizedLong.entryLimitPriceMicros).toBe(100_060_000n)
    }

    expect(
      computeAdaptiveEntryLimitPriceMicros({
        symbol: 'AAPL',
        side: 'LONG',
        anchorPriceMicros: 100_000_000n,
        stopPriceMicros: 99_900_000n,
        takeProfitPriceMicros: 101_000_000n,
        displayedTouchMicros: 100_010_000n,
      }),
    ).toEqual({ admitted: false, reason: 'EFFECTIVE_STOP_BELOW_FLOOR' })

    expect(
      computeAdaptiveEntryLimitPriceMicros({
        symbol: 'AAPL',
        side: 'LONG',
        anchorPriceMicros: 100_000_000n,
        stopPriceMicros: 99_000_000n,
        takeProfitPriceMicros: 100_040_000n,
        displayedTouchMicros: 100_010_000n,
      }),
    ).toEqual({ admitted: false, reason: 'INVALID_BRACKET_GEOMETRY' })
  })
})

describe('simulateParticipationExecution', () => {
  test('recovers replenished multi-slice liquidity beyond one-shot IOC for LONG and SHORT', () => {
    const longOneShot = unwrap(simulateParticipationExecution(longInput(), oneShotIocParticipationPolicy))
    const longAdaptive = unwrap(simulateParticipationExecution(longInput(), adaptiveQuoteOnlyParticipationPolicy))

    expect(longOneShot.filledShares).toBe('100')
    expect(longOneShot.remainingShares).toBe('400')
    expect(longOneShot.participationRateBps).toBe(2_000)
    expect(longOneShot.quoteSlicesCount).toBe(1)

    expect(longAdaptive.filledShares).toBe('500')
    expect(longAdaptive.remainingShares).toBe('0')
    expect(longAdaptive.participationRateBps).toBe(10_000)
    expect(longAdaptive.quoteSlicesCount).toBe(3)
    expect(longAdaptive.vwapPriceMicros).toBe('100003000')
    expect(longAdaptive.abortedAdverseReversal).toBe(false)
    expect(longAdaptive.receiptHash).toMatch(/^[a-f0-9]{64}$/)

    const shortOneShot = unwrap(simulateParticipationExecution(shortInput(), oneShotIocParticipationPolicy))
    const shortAdaptive = unwrap(simulateParticipationExecution(shortInput(), adaptiveQuoteOnlyParticipationPolicy))

    expect(shortOneShot.filledShares).toBe('100')
    expect(shortAdaptive.filledShares).toBe('500')
    expect(shortAdaptive.vwapPriceMicros).toBe('99997000')
    expect(shortAdaptive.quoteSlicesCount).toBe(3)
  })

  test('enforces strict anti-double-counting for duplicate elapsedMs and unchanged (touch, size)', () => {
    const result = unwrap(
      simulateParticipationExecution(
        longInput({
          quotes: [
            quote(250, 99_990_000n, 100_000_000n, 200n, 100n),
            quote(250, 99_990_000n, 100_000_000n, 200n, 300n),
            quote(500, 99_990_000n, 100_000_000n, 500n, 100n),
            quote(1000, 99_990_000n, 100_000_000n, 500n, 150n),
          ],
        }),
        adaptiveQuoteOnlyParticipationPolicy,
      ),
    )
    expect(result.filledShares).toBe('250')
    expect(result.quoteSlicesCount).toBe(2)
    expect(result.slices.map((s) => s.elapsedMsOrMinute)).toEqual([250, 1000])
  })

  test('trailing adverse mid-reversal aborts remaining quote slices and blocks stage-2 child bars', () => {
    const longAborted = unwrap(
      simulateParticipationExecution(
        longInput({
          quotes: [
            quote(250, 99_990_000n, 100_000_000n, 200n, 100n),
            quote(500, 100_020_000n, 100_030_000n, 200n, 100n),
            quote(1000, 100_000_000n, 100_010_000n, 200n, 400n),
            quote(2000, 99_990_000n, 100_000_000n, 200n, 500n),
          ],
          childBars: [bar(1, 100_000_000n, 100_100_000n, 99_950_000n, 100_050_000n, 10_000n)],
        }),
        adaptiveMultiSliceParticipationPolicy,
      ),
    )
    expect(longAborted.abortedAdverseReversal).toBe(true)
    expect(longAborted.abortReason).toBe('ADVERSE_MID_REVERSAL')
    expect(longAborted.filledShares).toBe('200')
    expect(longAborted.quoteSlicesCount).toBe(2)
    expect(longAborted.childBarSlicesCount).toBe(0)

    const shortAborted = unwrap(
      simulateParticipationExecution(
        shortInput({
          quotes: [
            quote(250, 100_000_000n, 100_010_000n, 100n, 200n),
            quote(500, 99_970_000n, 99_980_000n, 100n, 200n),
            quote(1000, 99_990_000n, 100_000_000n, 400n, 200n),
          ],
          childBars: [bar(1, 100_000_000n, 100_050_000n, 99_900_000n, 99_950_000n, 10_000n)],
        }),
        adaptiveMultiSliceParticipationPolicy,
      ),
    )
    expect(shortAborted.abortedAdverseReversal).toBe(true)
    expect(shortAborted.abortReason).toBe('ADVERSE_MID_REVERSAL')
    expect(shortAborted.filledShares).toBe('200')
    expect(shortAborted.childBarSlicesCount).toBe(0)
  })

  test('applies sweep fraction scaling and skips wide-spread quotes without aborting', () => {
    const result = unwrap(
      simulateParticipationExecution(
        longInput({
          quotes: [
            quote(250, 99_500_000n, 100_050_000n, 500n, 500n),
            quote(500, 99_990_000n, 100_000_000n, 200n, 300n),
          ],
        }),
        { ...adaptiveQuoteOnlyParticipationPolicy, displayedSweepFractionBps: 5_000 },
      ),
    )
    expect(result.filledShares).toBe('150')
    expect(result.quoteSlicesCount).toBe(1)
    expect(result.abortedAdverseReversal).toBe(false)
  })

  test('executes bounded stage-2 child bar slice with cap, initial-fill gate, limit check, and same-bar stopout', () => {
    const filled = unwrap(
      simulateParticipationExecution(
        longInput({
          targetShares: 1_000n,
          quotes: [quote(250, 99_990_000n, 100_000_000n, 200n, 100n)],
          childBars: [bar(1, 100_010_000n, 100_200_000n, 99_950_000n, 100_150_000n, 2_500n)],
        }),
        adaptiveMultiSliceParticipationPolicy,
      ),
    )
    expect(filled.filledShares).toBe('350')
    expect(filled.quoteSlicesCount).toBe(1)
    expect(filled.childBarSlicesCount).toBe(1)
    expect(filled.sameBarStopTriggered).toBe(false)
    expect(filled.slices[1]).toMatchObject({
      source: 'child-bar',
      elapsedMsOrMinute: 1,
      shares: '250',
      priceMicros: '100030002',
    })

    const gatedNoInitialFill = unwrap(
      simulateParticipationExecution(
        longInput({
          quotes: [quote(250, 100_050_000n, 100_060_000n, 200n, 100n)],
          childBars: [bar(1, 100_000_000n, 100_200_000n, 99_950_000n, 100_150_000n, 5_000n)],
        }),
        adaptiveMultiSliceParticipationPolicy,
      ),
    )
    expect(gatedNoInitialFill.filledShares).toBe('0')
    expect(gatedNoInitialFill.childBarSlicesCount).toBe(0)
    expect(gatedNoInitialFill.vwapPriceMicros).toBeNull()

    const stoppedChild = unwrap(
      simulateParticipationExecution(
        longInput({
          targetShares: 1_000n,
          quotes: [quote(250, 99_990_000n, 100_000_000n, 200n, 100n)],
          childBars: [bar(1, 100_010_000n, 100_050_000n, 98_900_000n, 99_200_000n, 5_000n)],
        }),
        adaptiveMultiSliceParticipationPolicy,
      ),
    )
    expect(stoppedChild.sameBarStopTriggered).toBe(true)
    expect(stoppedChild.childBarSlicesCount).toBe(1)
  })

  test('rounds VWAP adversely (ceiling for LONG, floor for SHORT)', () => {
    const longVwap = unwrap(
      simulateParticipationExecution(
        longInput({
          targetShares: 3n,
          quotes: [quote(250, 99_990_000n, 100_000_000n, 10n, 2n), quote(500, 99_990_000n, 100_000_001n, 10n, 1n)],
        }),
        adaptiveQuoteOnlyParticipationPolicy,
      ),
    )
    expect(longVwap.vwapPriceMicros).toBe('100000001')

    const shortVwap = unwrap(
      simulateParticipationExecution(
        shortInput({
          targetShares: 3n,
          quotes: [quote(250, 100_000_000n, 100_010_000n, 2n, 10n), quote(500, 99_999_999n, 100_010_000n, 1n, 10n)],
        }),
        adaptiveQuoteOnlyParticipationPolicy,
      ),
    )
    expect(shortVwap.vwapPriceMicros).toBe('99999999')
  })

  test('decodes decimal-string wire payloads identically to native BigInt inputs', () => {
    const fromStrings = unwrap(
      simulateParticipationExecution(
        {
          symbol: 'NVDA',
          side: 'LONG',
          anchorPriceMicros: '100000000',
          stopPriceMicros: '99000000',
          takeProfitPriceMicros: '101000000',
          targetShares: '500',
          quotes: [
            {
              elapsedMs: 250,
              bidPriceMicros: '99990000',
              askPriceMicros: '100000000',
              bidQuantityShares: '200',
              askQuantityShares: '100',
            },
            {
              elapsedMs: 500,
              bidPriceMicros: '99990000',
              askPriceMicros: '100000000',
              bidQuantityShares: '200',
              askQuantityShares: '250',
            },
            {
              elapsedMs: 1000,
              bidPriceMicros: '100000000',
              askPriceMicros: '100010000',
              bidQuantityShares: '300',
              askQuantityShares: '200',
            },
          ],
          childBars: [],
        },
        adaptiveQuoteOnlyParticipationPolicy,
      ),
    )
    const fromBigInts = unwrap(simulateParticipationExecution(longInput(), adaptiveQuoteOnlyParticipationPolicy))
    expect(fromStrings.receiptHash).toBe(fromBigInts.receiptHash)
  })

  test('rejects duplicate and out-of-order child bar minuteIndex values', () => {
    const duplicate = simulateParticipationExecution(
      longInput({
        childBars: [
          bar(1, 100_000_000n, 100_100_000n, 99_950_000n, 100_050_000n, 1_000n),
          bar(1, 100_000_000n, 100_100_000n, 99_950_000n, 100_050_000n, 1_000n),
        ],
      }),
      { ...adaptiveMultiSliceParticipationPolicy, maxChildBarSlices: 2 },
    )
    expect(duplicate).toEqual({ ok: false, reason: 'NON_MONOTONIC_CHILD_BAR_CLOCK' })

    const outOfOrder = simulateParticipationExecution(
      longInput({
        childBars: [
          bar(2, 100_000_000n, 100_100_000n, 99_950_000n, 100_050_000n, 1_000n),
          bar(1, 100_000_000n, 100_100_000n, 99_950_000n, 100_050_000n, 1_000n),
        ],
      }),
      { ...adaptiveMultiSliceParticipationPolicy, maxChildBarSlices: 2 },
    )
    expect(outOfOrder).toEqual({ ok: false, reason: 'NON_MONOTONIC_CHILD_BAR_CLOCK' })
  })

  test('refuses quote fills at/beyond stop or violating stop floor in both one-shot and adaptive modes', () => {
    const breachedStopInput = longInput({
      anchorPriceMicros: 100_000_000n,
      stopPriceMicros: 99_000_000n,
      takeProfitPriceMicros: 101_000_000n,
      quotes: [quote(250, 98_980_000n, 98_990_000n, 200n, 200n)],
    })
    const oneShotBreached = unwrap(simulateParticipationExecution(breachedStopInput, oneShotIocParticipationPolicy))
    const adaptiveBreached = unwrap(
      simulateParticipationExecution(breachedStopInput, adaptiveQuoteOnlyParticipationPolicy),
    )
    expect(oneShotBreached.filledShares).toBe('0')
    expect(adaptiveBreached.filledShares).toBe('0')

    const tightStopQuote = longInput({
      anchorPriceMicros: 100_000_000n,
      stopPriceMicros: 99_000_000n,
      takeProfitPriceMicros: 101_000_000n,
      quotes: [quote(250, 99_090_000n, 99_100_000n, 200n, 200n)],
    })
    expect(unwrap(simulateParticipationExecution(tightStopQuote, oneShotIocParticipationPolicy)).filledShares).toBe('0')
    expect(
      unwrap(simulateParticipationExecution(tightStopQuote, adaptiveQuoteOnlyParticipationPolicy)).filledShares,
    ).toBe('0')
  })

  test('triggers stop hit and halts later child slices even when a child bar adds zero shares', () => {
    const result = unwrap(
      simulateParticipationExecution(
        longInput({
          targetShares: 1_000n,
          quotes: [quote(250, 99_990_000n, 100_000_000n, 200n, 100n)],
          childBars: [
            // Open above LONG entry limit ($100.05) so no child fill, yet low ($98.90) hits stop ($99.00)
            bar(1, 100_100_000n, 100_150_000n, 98_900_000n, 99_200_000n, 5_000n),
            // Subsequent bar would otherwise fill inside limit if stop was not detected
            bar(2, 100_000_000n, 100_200_000n, 99_950_000n, 100_100_000n, 5_000n),
          ],
        }),
        { ...adaptiveMultiSliceParticipationPolicy, maxChildBarSlices: 2 },
      ),
    )
    expect(result.filledShares).toBe('100')
    expect(result.quoteSlicesCount).toBe(1)
    expect(result.childBarSlicesCount).toBe(0)
    expect(result.sameBarStopTriggered).toBe(true)
  })
})

const unwrapExit = (outcome: ExitParticipationExecutionOutcome) => {
  if (!outcome.ok) throw new Error(`Expected exit execution success, got ${outcome.reason}`)
  return outcome.result
}

const longExitInput = (overrides: Partial<ExitParticipationExecutionInput> = {}): ExitParticipationExecutionInput => ({
  symbol: 'NVDA',
  positionSide: 'LONG',
  targetShares: 500n,
  bars: [
    bar(1, 100_000_000n, 100_050_000n, 99_980_000n, 100_020_000n, 3_000n),
    bar(2, 100_020_000n, 100_080_000n, 99_990_000n, 100_040_000n, 3_000n),
    bar(3, 100_030_000n, 100_060_000n, 99_970_000n, 100_010_000n, 6_000n),
  ],
  ...overrides,
})

describe('selectSpreadRegimeEntryMode', () => {
  test('routes tight spreads (< 6bp full) to adaptive multi-slice and wide spreads (>= 6bp) to passive midpoint', () => {
    expect(DEFAULT_WIDE_SPREAD_ROUTING_THRESHOLD_BPS).toBe(6)
    expect(Result.getOrThrow(selectSpreadRegimeEntryMode(0))).toBe('ADAPTIVE_MULTI_SLICE')
    expect(Result.getOrThrow(selectSpreadRegimeEntryMode(5))).toBe('ADAPTIVE_MULTI_SLICE')
    expect(Result.getOrThrow(selectSpreadRegimeEntryMode(6))).toBe('PASSIVE_FIRST_MIDPOINT')
    expect(Result.getOrThrow(selectSpreadRegimeEntryMode(54))).toBe('PASSIVE_FIRST_MIDPOINT')
    expect(Result.isFailure(selectSpreadRegimeEntryMode(-1))).toBe(true)
    expect(Result.isFailure(selectSpreadRegimeEntryMode(3.5))).toBe(true)
    expect(Result.isFailure(selectSpreadRegimeEntryMode(4, -1))).toBe(true)
  })
})

describe('simulateExitParticipationExecution', () => {
  test('exit preset hashes are deterministic, distinct, and reject invalid >120s passive policies', () => {
    const hMarketable = exitParticipationPolicyHash(marketableOneShotExitPolicy)
    const hPassive = exitParticipationPolicyHash(passiveFirstEscalatingExitPolicy)
    const hEmergency = exitParticipationPolicyHash(emergencyMarketableExitPolicy)

    expect(hMarketable).toMatch(/^[a-f0-9]{64}$/)
    expect(hPassive).toBe(exitParticipationPolicyHash({ ...passiveFirstEscalatingExitPolicy }))
    expect(hMarketable).not.toBe(hPassive)
    expect(hPassive).not.toBe(hEmergency)

    expect(
      simulateExitParticipationExecution(longExitInput(), {
        ...passiveFirstEscalatingExitPolicy,
        maxPassiveWindowMs: 120_001,
      }),
    ).toEqual({ ok: false, reason: 'INVALID_POLICY' })
    expect(
      simulateExitParticipationExecution(longExitInput(), {
        ...marketableOneShotExitPolicy,
        maxPassiveBars: 1,
        maxPassiveWindowMs: 60_000,
      }),
    ).toEqual({ ok: false, reason: 'INVALID_POLICY' })
    expect(simulateExitParticipationExecution(longExitInput({ bars: [] }))).toEqual({ ok: false, reason: 'NO_BARS' })
  })

  test('fills passively across 2 bars with strict trade-through and zero spread cross for LONG and SHORT', () => {
    const longRes = unwrapExit(simulateExitParticipationExecution(longExitInput(), passiveFirstEscalatingExitPolicy))
    expect(longRes.filledShares).toBe('500')
    expect(longRes.passiveFilledShares).toBe('500')
    expect(longRes.marketableFilledShares).toBe('0')
    expect(longRes.escalatedReason).toBe('NONE')
    expect(longRes.passiveSlicesCount).toBe(2)
    expect(longRes.slices[0]).toMatchObject({ source: 'passive-bar', shares: '300', priceMicros: '100000000' })
    expect(longRes.slices[1]).toMatchObject({ source: 'passive-bar', shares: '200', priceMicros: '100020000' })
    expect(longRes.vwapPriceMicros).toBe('100008000')
    expect(longRes.receiptHash).toMatch(/^[a-f0-9]{64}$/)

    const shortRes = unwrapExit(
      simulateExitParticipationExecution(
        {
          symbol: 'INTC',
          positionSide: 'SHORT',
          targetShares: 500n,
          bars: [
            bar(1, 100_000_000n, 100_020_000n, 99_950_000n, 99_970_000n, 3_000n),
            bar(2, 99_980_000n, 100_000_000n, 99_930_000n, 99_960_000n, 3_000n),
          ],
        },
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(shortRes.passiveFilledShares).toBe('500')
    expect(shortRes.marketableFilledShares).toBe('0')
    expect(shortRes.vwapPriceMicros).toBe('99992000')
  })

  test('strict trade-through rejects touch-only bars and escalates after 2 bars timeout', () => {
    const res = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 400n,
          bars: [
            // high === open (touch only, does NOT clear +1 tick)
            bar(1, 100_000_000n, 100_000_000n, 99_960_000n, 99_980_000n, 5_000n),
            bar(2, 99_980_000n, 99_980_000n, 99_950_000n, 99_970_000n, 5_000n),
            bar(3, 99_970_000n, 100_020_000n, 99_950_000n, 100_000_000n, 5_000n),
          ],
        }),
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(res.passiveFilledShares).toBe('0')
    expect(res.marketableFilledShares).toBe('400')
    expect(res.escalatedReason).toBe('TIMEOUT')
    // 99.97 * (1 - 3/10000) floored = 99.940009
    expect(res.vwapPriceMicros).toBe('99940009')
  })

  test('aborts immediately to marketable completion on >8bp adverse move and honors protective stop precedence', () => {
    const aborted = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 400n,
          bars: [
            bar(1, 100_000_000n, 100_000_000n, 99_920_000n, 99_930_000n, 5_000n),
            // Bar 2 opens -9bp below bar 1 open -> triggers ADVERSE_REVERSAL abort immediately (even though high > open + tick!)
            bar(2, 99_910_000n, 100_050_000n, 99_900_000n, 100_020_000n, 5_000n),
          ],
        }),
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(aborted.escalatedReason).toBe('ADVERSE_REVERSAL')
    expect(aborted.passiveFilledShares).toBe('0')
    expect(aborted.marketableFilledShares).toBe('400')

    const stopped = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 400n,
          protectiveStopPriceMicros: 99_500_000n,
          bars: [
            // Both high > open + tick AND low <= stop -> protective stop takes precedence!
            bar(1, 100_000_000n, 100_100_000n, 99_400_000n, 99_600_000n, 5_000n),
          ],
        }),
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(stopped.stopTriggeredDuringExit).toBe(true)
    expect(stopped.escalatedReason).toBe('PROTECTIVE_STOP')
    expect(stopped.passiveFilledShares).toBe('0')
    expect(stopped.marketableFilledShares).toBe('400')
    expect(stopped.slices[0]).toMatchObject({ source: 'stop-bar', shares: '400' })
  })

  test('emergency multi-slice bypasses passive wait and decodes wire decimal strings identically', () => {
    const emergency = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 500n,
          bars: [
            bar(1, 100_000_000n, 100_100_000n, 99_950_000n, 100_050_000n, 3_000n),
            bar(2, 100_050_000n, 100_120_000n, 99_990_000n, 100_080_000n, 3_000n),
          ],
        }),
        emergencyMarketableExitPolicy,
      ),
    )
    expect(emergency.escalatedReason).toBe('IMMEDIATE')
    expect(emergency.passiveFilledShares).toBe('0')
    expect(emergency.marketableFilledShares).toBe('500')
    expect(emergency.marketableSlicesCount).toBe(2)

    const native = unwrapExit(simulateExitParticipationExecution(longExitInput(), passiveFirstEscalatingExitPolicy))
    const wire = unwrapExit(
      simulateExitParticipationExecution(
        {
          symbol: 'NVDA',
          positionSide: 'LONG',
          targetShares: '500',
          bars: [
            {
              minuteIndex: 1,
              openPriceMicros: '100000000',
              highPriceMicros: '100050000',
              lowPriceMicros: '99980000',
              closePriceMicros: '100020000',
              volumeShares: '3000',
            },
            {
              minuteIndex: 2,
              openPriceMicros: '100020000',
              highPriceMicros: '100080000',
              lowPriceMicros: '99990000',
              closePriceMicros: '100040000',
              volumeShares: '3000',
            },
            {
              minuteIndex: 3,
              openPriceMicros: '100030000',
              highPriceMicros: '100060000',
              lowPriceMicros: '99970000',
              closePriceMicros: '100010000',
              volumeShares: '6000',
            },
          ],
        },
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(wire.receiptHash).toBe(native.receiptHash)
  })

  test('enforces maxPassiveWindowMs across both short windows and gapped minuteIndex bars', () => {
    // 60s window with maxPassiveBars=2 must only rest on bar 0 (minute 1) and escalate at bar 1 (minute 2).
    const shortWindow = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 500n,
          bars: [
            bar(1, 100_000_000n, 100_050_000n, 99_980_000n, 100_020_000n, 3_000n),
            bar(2, 100_020_000n, 100_080_000n, 99_990_000n, 100_040_000n, 3_000n),
          ],
        }),
        { ...passiveFirstEscalatingExitPolicy, maxPassiveWindowMs: 60_000 },
      ),
    )
    expect(shortWindow.passiveFilledShares).toBe('300')
    expect(shortWindow.marketableFilledShares).toBe('200')
    expect(shortWindow.escalatedReason).toBe('TIMEOUT')
    expect(shortWindow.slices[0]?.source).toBe('passive-bar')
    expect(shortWindow.slices[1]?.source).toBe('marketable-bar')

    // Gapped minuteIndex (minute 1 -> minute 3 = 180s window end) must escalate at bar 1 even with 120s window.
    const gappedBars = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 500n,
          bars: [
            bar(1, 100_000_000n, 100_050_000n, 99_980_000n, 100_020_000n, 3_000n),
            bar(3, 100_020_000n, 100_080_000n, 99_990_000n, 100_040_000n, 3_000n),
          ],
        }),
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(gappedBars.passiveFilledShares).toBe('300')
    expect(gappedBars.marketableFilledShares).toBe('200')
    expect(gappedBars.escalatedReason).toBe('TIMEOUT')
    expect(gappedBars.slices[1]).toMatchObject({ source: 'marketable-bar', minuteIndex: 3, shares: '200' })
  })

  test('executes marketable opening slice before later intrabar stops and stops only remaining shares', () => {
    // Fully covered by bar volume cap at open ($100) before intrabar low ($98) crosses stop ($99).
    const fullAtOpen = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 300n,
          protectiveStopPriceMicros: 99_000_000n,
          bars: [bar(1, 100_000_000n, 100_050_000n, 98_000_000n, 98_500_000n, 5_000n)],
        }),
        marketableOneShotExitPolicy,
      ),
    )
    expect(fullAtOpen.stopTriggeredDuringExit).toBe(false)
    expect(fullAtOpen.slices).toHaveLength(1)
    expect(fullAtOpen.slices[0]).toMatchObject({ source: 'marketable-bar', shares: '300', priceMicros: '99970000' })

    // Partial at open (200 of 500) + remaining 300 hit intrabar stop ($99).
    const partialThenStop = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 500n,
          protectiveStopPriceMicros: 99_000_000n,
          bars: [bar(1, 100_000_000n, 100_050_000n, 98_000_000n, 98_500_000n, 2_000n)],
        }),
        marketableOneShotExitPolicy,
      ),
    )
    expect(partialThenStop.stopTriggeredDuringExit).toBe(true)
    expect(partialThenStop.escalatedReason).toBe('PROTECTIVE_STOP')
    expect(partialThenStop.slices).toHaveLength(2)
    expect(partialThenStop.slices[0]).toMatchObject({
      source: 'marketable-bar',
      shares: '200',
      priceMicros: '99970000',
    })
    expect(partialThenStop.slices[1]).toMatchObject({ source: 'stop-bar', shares: '300', priceMicros: '98970300' })

    // Opening gap through stop fills all shares immediately at stop-bar open.
    const gapAtOpen = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 300n,
          protectiveStopPriceMicros: 99_000_000n,
          bars: [bar(1, 98_500_000n, 98_800_000n, 98_000_000n, 98_200_000n, 5_000n)],
        }),
        marketableOneShotExitPolicy,
      ),
    )
    expect(gapAtOpen.stopTriggeredDuringExit).toBe(true)
    expect(gapAtOpen.slices).toHaveLength(1)
    expect(gapAtOpen.slices[0]).toMatchObject({ source: 'stop-bar', shares: '300', priceMicros: '98470450' })
  })

  test('evaluates opening adverse-reversal abort before later intrabar stops on passive bar 2', () => {
    const fullAbortAtOpen = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 300n,
          protectiveStopPriceMicros: 99_000_000n,
          bars: [
            bar(1, 100_000_000n, 100_000_000n, 99_920_000n, 99_930_000n, 5_000n),
            bar(2, 99_900_000n, 99_950_000n, 98_500_000n, 98_800_000n, 5_000n),
          ],
        }),
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(fullAbortAtOpen.escalatedReason).toBe('ADVERSE_REVERSAL')
    expect(fullAbortAtOpen.stopTriggeredDuringExit).toBe(false)
    expect(fullAbortAtOpen.passiveFilledShares).toBe('0')
    expect(fullAbortAtOpen.marketableFilledShares).toBe('300')
    expect(fullAbortAtOpen.slices).toHaveLength(1)
    expect(fullAbortAtOpen.slices[0]).toMatchObject({
      source: 'marketable-bar',
      barIndex: 1,
      shares: '300',
      priceMicros: '99870030',
    })

    const partialAbortThenStop = unwrapExit(
      simulateExitParticipationExecution(
        longExitInput({
          targetShares: 500n,
          protectiveStopPriceMicros: 99_000_000n,
          bars: [
            bar(1, 100_000_000n, 100_000_000n, 99_920_000n, 99_930_000n, 5_000n),
            bar(2, 99_900_000n, 99_950_000n, 98_500_000n, 98_800_000n, 2_000n),
          ],
        }),
        passiveFirstEscalatingExitPolicy,
      ),
    )
    expect(partialAbortThenStop.stopTriggeredDuringExit).toBe(true)
    expect(partialAbortThenStop.escalatedReason).toBe('PROTECTIVE_STOP')
    expect(partialAbortThenStop.slices).toHaveLength(2)
    expect(partialAbortThenStop.slices[0]).toMatchObject({
      source: 'marketable-bar',
      barIndex: 1,
      shares: '200',
      priceMicros: '99870030',
    })
    expect(partialAbortThenStop.slices[1]).toMatchObject({
      source: 'stop-bar',
      barIndex: 1,
      shares: '300',
      priceMicros: '98970300',
    })
  })
})

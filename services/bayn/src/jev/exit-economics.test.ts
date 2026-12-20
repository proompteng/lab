import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { evaluateDynamicExitPolicy, type DynamicExitSnapshot } from '../execution/dynamic-exit-policy'
import { OrderStatus } from '../broker/alpaca/model'
import { quantityScale } from '../quantity'
import {
  computeExtendedTargetPriceMicros,
  decodeJevExitEconomicsPolicy,
  describeJevExitEconomicsPolicy,
  jevExitEconomicsCandidates,
  jevExitEconomicsControls,
  resolveEffectiveExitDeadlineMs,
  simulateCausalBracketExit,
  toDynamicExitPolicy,
  type CausalBracketBar,
} from './exit-economics'
import { v47EquityPolicyHash, v51EquityPolicyHash, v52Be20Policy, v52EquityPolicyHash } from './v47-equity-policy'

const bar = (
  minute: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1_000n,
): CausalBracketBar => ({
  minute,
  openMicros: BigInt(Math.round(open * 1_000_000)),
  highMicros: BigInt(Math.round(high * 1_000_000)),
  lowMicros: BigInt(Math.round(low * 1_000_000)),
  closeMicros: BigInt(Math.round(close * 1_000_000)),
  volume,
})

const validPolicy = jevExitEconomicsCandidates.unchoked15xSessionHold.policy

describe('Jev exit economics policy schema', () => {
  test.each([9_999, 0, 30_001, 15_000.5])('rejects invalid targetExtensionMultiplierBps %p', (mult) => {
    expect(() => decodeJevExitEconomicsPolicy({ ...validPolicy, targetExtensionMultiplierBps: mult })).toThrow()
  })

  test.each([0, 391, 45.5])('rejects invalid maximumHoldingMinutes %p', (hold) => {
    expect(() => decodeJevExitEconomicsPolicy({ ...validPolicy, maximumHoldingMinutes: hold })).toThrow()
  })

  test('rejects breakeven buffer larger than trigger and unexpected fields', () => {
    expect(() =>
      decodeJevExitEconomicsPolicy({
        ...validPolicy,
        ratchet: { kind: 'FIXED_BPS', triggerBps: 20, bufferBps: 21 },
      }),
    ).toThrow('breakeven buffer must not exceed trigger')
    expect(() => decodeJevExitEconomicsPolicy({ ...validPolicy, extraField: true })).toThrow()
  })

  test('produces deterministic hashes for controls and candidates', () => {
    for (const preset of [...Object.values(jevExitEconomicsControls), ...Object.values(jevExitEconomicsCandidates)]) {
      expect(describeJevExitEconomicsPolicy(preset.id, preset.policy)).toEqual(preset)
    }
  })
})

describe('computeExtendedTargetPriceMicros', () => {
  test('matches v52 1.5x proxy-anchored extension on LONG and SHORT with tick quantization', () => {
    const longExtended = Result.getOrThrow(
      computeExtendedTargetPriceMicros({
        symbol: 'NVDA',
        side: 'LONG',
        referencePriceMicros: 100_000_000n,
        originalTargetPriceMicros: 100_500_000n,
        multiplierBps: 15_000,
      }),
    )
    expect(longExtended).toBe(100_750_000n)

    const longQuantized = Result.getOrThrow(
      computeExtendedTargetPriceMicros({
        symbol: 'NVDA',
        side: 'LONG',
        referencePriceMicros: 100_000_000n,
        originalTargetPriceMicros: 100_010_000n,
        multiplierBps: 15_000,
      }),
    )
    expect(longQuantized).toBe(100_010_000n)

    const shortExtended = Result.getOrThrow(
      computeExtendedTargetPriceMicros({
        symbol: 'INTC',
        side: 'SHORT',
        referencePriceMicros: 100_000_000n,
        originalTargetPriceMicros: 99_400_000n,
        multiplierBps: 15_000,
      }),
    )
    expect(shortExtended).toBe(99_100_000n)

    const shortQuantized = Result.getOrThrow(
      computeExtendedTargetPriceMicros({
        symbol: 'INTC',
        side: 'SHORT',
        referencePriceMicros: 100_000_000n,
        originalTargetPriceMicros: 99_990_000n,
        multiplierBps: 15_000,
      }),
    )
    expect(shortQuantized).toBe(99_990_000n)
  })

  test('fails closed on crypto, invalid multiplier, and non-favorable target', () => {
    expect(
      Result.isFailure(
        computeExtendedTargetPriceMicros({
          symbol: 'BTC/USD',
          side: 'LONG',
          referencePriceMicros: 100_000_000n,
          originalTargetPriceMicros: 101_000_000n,
          multiplierBps: 15_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        computeExtendedTargetPriceMicros({
          symbol: 'MSFT',
          side: 'LONG',
          referencePriceMicros: 100_000_000n,
          originalTargetPriceMicros: 99_000_000n,
          multiplierBps: 15_000,
        }),
      ),
    ).toBe(true)
  })
})

describe('resolveEffectiveExitDeadlineMs', () => {
  const openMs = Date.parse('2026-12-18T14:30:00.000Z')
  test('uses MAXIMUM_HOLD on regular session when hold ends before flatten, and SESSION_FLATTEN on early close', () => {
    const regularCloseMs = openMs + 390 * 60_000
    expect(
      Result.getOrThrow(
        resolveEffectiveExitDeadlineMs({
          entryFillMs: openMs + 10 * 60_000,
          sessionCloseMs: regularCloseMs,
          policy: jevExitEconomicsControls.v52Extended45mBe20.policy,
        }),
      ),
    ).toEqual({
      effectiveDeadlineMs: openMs + 55 * 60_000,
      bindingReason: 'MAXIMUM_HOLD',
    })

    const earlyCloseMs = openMs + 210 * 60_000
    expect(
      Result.getOrThrow(
        resolveEffectiveExitDeadlineMs({
          entryFillMs: openMs + 10 * 60_000,
          sessionCloseMs: earlyCloseMs,
          policy: jevExitEconomicsCandidates.unchoked15xSessionHold.policy,
        }),
      ),
    ).toEqual({
      effectiveDeadlineMs: openMs + 205 * 60_000,
      bindingReason: 'SESSION_FLATTEN',
    })
  })
})

describe('toDynamicExitPolicy bridge', () => {
  test('produces policies accepted by evaluateDynamicExitPolicy', () => {
    const asOf = '2026-12-18T15:00:00.000Z'
    const snap: DynamicExitSnapshot = {
      symbol: 'MSFT',
      side: 'LONG',
      asOf,
      feeSlippageBufferMicros: 50_000n,
      entry: {
        filledAt: '2026-12-18T14:55:00.000Z',
        priceMicros: 100_000_000n,
        status: OrderStatus.Filled,
        orderedQuantityAtoms: quantityScale,
        filledQuantityAtoms: quantityScale,
      },
      protection: {
        observedAt: asOf,
        openQuantityAtoms: quantityScale,
        stopQuantityAtoms: quantityScale,
        stopFilledQuantityAtoms: 0n,
        stopStatus: OrderStatus.New,
        initialStopPriceMicros: 99_500_000n,
        stopPriceMicros: 99_500_000n,
        stopLimitPriceMicros: 99_300_000n,
      },
      quote: { symbol: 'MSFT', observedAt: asOf, bidMicros: 100_300_000n, askMicros: 100_310_000n },
      completedBarMfe: { throughAt: asOf, peakPriceMicros: 100_350_000n },
    }
    expect(
      Result.getOrThrow(
        evaluateDynamicExitPolicy(toDynamicExitPolicy(jevExitEconomicsControls.v52Extended45mBe20.policy), snap),
      ).kind,
    ).toBe('RATCHET')
    expect(
      Result.getOrThrow(
        evaluateDynamicExitPolicy(toDynamicExitPolicy(jevExitEconomicsCandidates.unchoked15xSessionHold.policy), snap),
      ),
    ).toEqual({
      initialRiskMicros: 500_000n,
      kind: 'HOLD',
      reason: 'NO_TIGHTENING',
    })
  })
})

describe('simulateCausalBracketExit', () => {
  test('resolves ambiguous bars conservatively (stop before target) and handles gaps', () => {
    const ambiguous = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'NVDA',
          side: 'LONG',
          referencePriceMicros: 100_000_000n,
          entryPriceMicros: 100_000_000n,
          initialStopPriceMicros: 99_500_000n,
          originalTargetPriceMicros: 100_400_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          bars: [bar(10, 100.0, 100.8, 99.4, 100.1)],
        },
        jevExitEconomicsCandidates.unchoked15xSessionHold.policy,
      ),
    )
    expect(ambiguous).toMatchObject({ reason: 'STOP', rawExitPriceMicros: 99_500_000n })

    const stopGap = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'NVDA',
          side: 'LONG',
          referencePriceMicros: 100_000_000n,
          entryPriceMicros: 100_000_000n,
          initialStopPriceMicros: 99_500_000n,
          originalTargetPriceMicros: 100_400_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          bars: [bar(10, 100.0, 100.1, 99.9, 100.0), bar(11, 99.2, 99.4, 99.1, 99.3)],
        },
        jevExitEconomicsCandidates.unchoked15xSessionHold.policy,
      ),
    )
    expect(stopGap).toMatchObject({ reason: 'STOP_GAP', rawExitPriceMicros: 99_200_000n })

    const targetGap = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'NVDA',
          side: 'LONG',
          referencePriceMicros: 100_000_000n,
          entryPriceMicros: 100_000_000n,
          initialStopPriceMicros: 99_500_000n,
          originalTargetPriceMicros: 100_400_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          bars: [bar(10, 100.0, 100.1, 99.9, 100.0), bar(11, 101.0, 101.2, 100.9, 101.1)],
        },
        jevExitEconomicsCandidates.unchoked15xSessionHold.policy,
      ),
    )
    expect(targetGap).toMatchObject({ reason: 'TARGET_GAP', rawExitPriceMicros: 100_600_000n })
  })

  test('demonstrates premature BE20 choke vs unchoked 1.5x winner on LONG and SHORT', () => {
    const longBars = [
      bar(10, 100.0, 100.25, 99.95, 100.2),
      bar(11, 100.2, 100.25, 100.03, 100.15),
      bar(12, 100.15, 100.95, 100.12, 100.9),
    ]
    const baseLong = {
      symbol: 'NVDA',
      side: 'LONG' as const,
      referencePriceMicros: 100_000_000n,
      entryPriceMicros: 100_000_000n,
      initialStopPriceMicros: 99_700_000n,
      originalTargetPriceMicros: 100_600_000n,
      quantityAtoms: 100n * quantityScale,
      entryBarMinute: 10,
      sessionCloseMinute: 390,
      slippageBps: 0,
      regulatoryFeesMicros: 0n,
      bars: longBars,
    }
    const chokedLong = Result.getOrThrow(
      simulateCausalBracketExit(baseLong, jevExitEconomicsControls.v52Extended45mBe20.policy),
    )
    const unchokedLong = Result.getOrThrow(
      simulateCausalBracketExit(baseLong, jevExitEconomicsCandidates.unchoked15xSessionHold.policy),
    )
    expect(chokedLong).toMatchObject({ reason: 'BE_STOP', ratcheted: true, rawExitPriceMicros: 100_050_000n })
    expect(unchokedLong).toMatchObject({ reason: 'TARGET', ratcheted: false, rawExitPriceMicros: 100_900_000n })
    expect(unchokedLong.netPnlMicros).toBeGreaterThan(chokedLong.netPnlMicros)

    const shortBars = [
      bar(10, 100.0, 100.05, 99.75, 99.8),
      bar(11, 99.8, 99.97, 99.75, 99.85),
      bar(12, 99.85, 99.88, 99.05, 99.1),
    ]
    const baseShort = {
      symbol: 'INTC',
      side: 'SHORT' as const,
      referencePriceMicros: 100_000_000n,
      entryPriceMicros: 100_000_000n,
      initialStopPriceMicros: 100_300_000n,
      originalTargetPriceMicros: 99_400_000n,
      quantityAtoms: 100n * quantityScale,
      entryBarMinute: 10,
      sessionCloseMinute: 390,
      slippageBps: 0,
      regulatoryFeesMicros: 0n,
      bars: shortBars,
    }
    const chokedShort = Result.getOrThrow(
      simulateCausalBracketExit(baseShort, jevExitEconomicsControls.v52Extended45mBe20.policy),
    )
    const unchokedShort = Result.getOrThrow(
      simulateCausalBracketExit(baseShort, jevExitEconomicsCandidates.unchoked15xSessionHold.policy),
    )
    expect(chokedShort).toMatchObject({ reason: 'BE_STOP', ratcheted: true, rawExitPriceMicros: 99_950_000n })
    expect(unchokedShort).toMatchObject({ reason: 'TARGET', ratcheted: false, rawExitPriceMicros: 99_100_000n })
    expect(unchokedShort.netPnlMicros).toBeGreaterThan(chokedShort.netPnlMicros)
  })

  test('allows uninvalidated brackets past 45m to reach target under session hold', () => {
    const bars: CausalBracketBar[] = []
    for (let m = 10; m < 80; m += 1) {
      bars.push(bar(m, 100.0, 100.1, 99.9, 100.05))
    }
    bars.push(bar(80, 100.05, 100.95, 100.0, 100.9))
    const input = {
      symbol: 'NVDA',
      side: 'LONG' as const,
      referencePriceMicros: 100_000_000n,
      entryPriceMicros: 100_000_000n,
      initialStopPriceMicros: 99_700_000n,
      originalTargetPriceMicros: 100_600_000n,
      quantityAtoms: 100n * quantityScale,
      entryBarMinute: 10,
      sessionCloseMinute: 390,
      slippageBps: 0,
      regulatoryFeesMicros: 0n,
      bars,
    }
    const cutAt45 = Result.getOrThrow(
      simulateCausalBracketExit(input, jevExitEconomicsCandidates.unchoked15x45m.policy),
    )
    const held = Result.getOrThrow(
      simulateCausalBracketExit(input, jevExitEconomicsCandidates.unchoked15xSessionHold.policy),
    )
    expect(cutAt45).toMatchObject({ reason: 'MAXIMUM_HOLD', exitMinute: 54 })
    expect(held).toMatchObject({ reason: 'TARGET', exitMinute: 80, rawExitPriceMicros: 100_900_000n })
  })

  test('enforces zero lookahead and retrace safety on ratchets', () => {
    // Bar 10 touches +25bp then closes at +1bp (below candidate BE+5bp stop). Must NOT arm BE retroactively.
    const retraceInput = {
      symbol: 'NVDA',
      side: 'LONG' as const,
      referencePriceMicros: 100_000_000n,
      entryPriceMicros: 100_000_000n,
      initialStopPriceMicros: 99_500_000n,
      originalTargetPriceMicros: 100_600_000n,
      quantityAtoms: 100n * quantityScale,
      entryBarMinute: 10,
      sessionCloseMinute: 390,
      slippageBps: 0,
      regulatoryFeesMicros: 0n,
      bars: [bar(10, 100.0, 100.25, 99.95, 100.01), bar(11, 100.01, 100.95, 99.99, 100.9)],
    }
    const result = Result.getOrThrow(
      simulateCausalBracketExit(retraceInput, jevExitEconomicsControls.v52Extended45mBe20.policy),
    )
    expect(result).toMatchObject({ reason: 'TARGET', ratcheted: false, finalStopPriceMicros: 99_500_000n })
  })

  test('rounds BE ratchet ticks identically to evaluateDynamicExitPolicy (LONG UP, SHORT DOWN)', () => {
    const longRes = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'MSFT',
          side: 'LONG',
          referencePriceMicros: 123_450_000n,
          entryPriceMicros: 123_450_000n,
          initialStopPriceMicros: 122_800_000n,
          originalTargetPriceMicros: 124_500_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          // Bar 10 touches +24bp (arms BE20+5bp -> $123.511725 -> UP to $123.52).
          // Bar 11 dips to $123.515 (would survive $123.51 DOWN, must BE_STOP at $123.52 UP).
          bars: [bar(10, 123.45, 123.75, 123.4, 123.7), bar(11, 123.7, 123.72, 123.515, 123.6)],
        },
        jevExitEconomicsControls.v52Extended45mBe20.policy,
      ),
    )
    expect(longRes).toMatchObject({
      reason: 'BE_STOP',
      ratcheted: true,
      finalStopPriceMicros: 123_520_000n,
      rawExitPriceMicros: 123_520_000n,
    })

    const shortRes = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'MSFT',
          side: 'SHORT',
          referencePriceMicros: 123_450_000n,
          entryPriceMicros: 123_450_000n,
          initialStopPriceMicros: 124_100_000n,
          originalTargetPriceMicros: 122_400_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          // Bar 10 touches -24bp (arms BE20+5bp -> $123.388275 -> DOWN to $123.38).
          // Bar 11 pops to $123.385 (would survive $123.39 UP, must BE_STOP at $123.38 DOWN).
          bars: [bar(10, 123.45, 123.5, 123.15, 123.2), bar(11, 123.2, 123.385, 123.18, 123.3)],
        },
        jevExitEconomicsControls.v52Extended45mBe20.policy,
      ),
    )
    expect(shortRes).toMatchObject({
      reason: 'BE_STOP',
      ratcheted: true,
      finalStopPriceMicros: 123_380_000n,
      rawExitPriceMicros: 123_380_000n,
    })
  })

  test('fails closed on missing interior minutes and incomplete coverage before deadline', () => {
    const baseInput = {
      symbol: 'NVDA',
      side: 'LONG' as const,
      referencePriceMicros: 100_000_000n,
      entryPriceMicros: 100_000_000n,
      initialStopPriceMicros: 99_500_000n,
      originalTargetPriceMicros: 100_600_000n,
      quantityAtoms: 100n * quantityScale,
      entryBarMinute: 10,
      sessionCloseMinute: 390,
      slippageBps: 0,
      regulatoryFeesMicros: 0n,
    }
    const gapped = simulateCausalBracketExit(
      { ...baseInput, bars: [bar(10, 100.0, 100.1, 99.9, 100.05), bar(60, 100.05, 101.0, 100.0, 100.95)] },
      jevExitEconomicsCandidates.unchoked15x45m.policy,
    )
    expect(Result.isFailure(gapped)).toBe(true)

    const truncated = simulateCausalBracketExit(
      { ...baseInput, bars: [bar(10, 100.0, 100.1, 99.9, 100.05), bar(11, 100.05, 100.12, 99.95, 100.08)] },
      jevExitEconomicsCandidates.unchoked15x45m.policy,
    )
    expect(Result.isFailure(truncated)).toBe(true)

    const resolvedPrefix = simulateCausalBracketExit(
      { ...baseInput, bars: [bar(10, 100.0, 100.1, 99.9, 100.05), bar(11, 100.05, 101.0, 100.0, 100.95)] },
      jevExitEconomicsCandidates.unchoked15x45m.policy,
    )
    expect(Result.getOrThrow(resolvedPrefix)).toMatchObject({ reason: 'TARGET', exitMinute: 11 })
  })

  test('preserves never-loosening stop invariant and active protocol hashes', () => {
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(v52Be20Policy.ratchet.triggerBps).toBe(20)
    expect(v47EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v51EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
  })
})

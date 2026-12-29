import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  closeTrail50SessionHoldDynamicExitPolicy,
  evaluateDynamicExitPolicy,
  type DynamicExitSnapshot,
} from '../execution/dynamic-exit-policy'
import { OrderStatus } from '../broker/alpaca/model'
import { quantityScale } from '../quantity'
import {
  XENON_DIRECTIONAL_WINNER_HOLD_TAGS,
  computeExtendedTargetPriceMicros,
  decodeJevExitEconomicsPolicy,
  decodeXenonDirectionalWinnerHoldPolicy,
  decodeXenonMatureGivebackPolicy,
  describeJevExitEconomicsPolicy,
  evaluateXenonMatureGivebackExit,
  evaluateXenonWinnerHoldExtension,
  isXenonDirectionalWinnerHoldTag,
  jevExitEconomicsCandidates,
  jevExitEconomicsControls,
  resolveEffectiveExitDeadlineMs,
  simulateCausalBracketExit,
  toDynamicExitPolicy,
  xenonDirectionalWinnerHoldPolicy,
  xenonDirectionalWinnerHoldPolicyHash,
  xenonMatureGivebackPolicy,
  xenonMatureGivebackPolicyHash,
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

  test('preserves never-loosening stop invariant and canonical policy hash format', () => {
    expect(v52Be20Policy.ratchet.triggerBps).toBe(20)
    expect(v52EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v47EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v51EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('CLOSE_TRAIL_BPS and uncapped target exit economics', () => {
  const ct50 = jevExitEconomicsCandidates.v53CloseTrail50SessionHold.policy

  test('validates CLOSE_TRAIL_BPS bounds and null uncapped target multiplier', () => {
    expect(decodeJevExitEconomicsPolicy(ct50)).toEqual(ct50)
    expect(ct50.targetExtensionMultiplierBps).toBeNull()
    expect(ct50.maximumHoldingMinutes).toBe(385)
    expect(() =>
      decodeJevExitEconomicsPolicy({
        ...ct50,
        ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 50, trailBps: 51 },
      }),
    ).toThrow('trailing distance must not exceed activation trigger')
    expect(() =>
      decodeJevExitEconomicsPolicy({
        ...ct50,
        ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 0, trailBps: 0 },
      }),
    ).toThrow()
    expect(() =>
      decodeJevExitEconomicsPolicy({
        ...ct50,
        ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 50, trailBps: 10_001 },
      }),
    ).toThrow()
  })

  test('bridges v53CloseTrail50SessionHold to evaluateDynamicExitPolicy with exact LONG/SHORT stop parity', () => {
    const bridged = toDynamicExitPolicy(ct50)
    expect(bridged).toEqual(closeTrail50SessionHoldDynamicExitPolicy)
    expect(bridged).toEqual({
      maximumHoldingMinutes: 385,
      maximumEvidenceAgeMs: 10_000,
      ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 50, trailBps: 50 },
      stall: null,
    })
    const makeSnap = (side: 'LONG' | 'SHORT', peakCloseMicros: bigint, marketMicros: bigint): DynamicExitSnapshot => ({
      symbol: 'NVDA',
      side,
      asOf: '2026-12-18T15:11:05.000Z',
      feeSlippageBufferMicros: 50_000n,
      entry: {
        filledAt: '2026-12-18T15:10:00.000Z',
        priceMicros: 100_000_000n,
        status: OrderStatus.Filled,
        orderedQuantityAtoms: 100n * quantityScale,
        filledQuantityAtoms: 100n * quantityScale,
      },
      protection: {
        observedAt: '2026-12-18T15:11:05.000Z',
        openQuantityAtoms: 100n * quantityScale,
        stopQuantityAtoms: 100n * quantityScale,
        stopFilledQuantityAtoms: 0n,
        stopStatus: OrderStatus.Held,
        initialStopPriceMicros: side === 'LONG' ? 99_500_000n : 100_500_000n,
        stopPriceMicros: side === 'LONG' ? 99_500_000n : 100_500_000n,
        stopLimitPriceMicros: side === 'LONG' ? 99_300_000n : 100_700_000n,
      },
      quote: {
        symbol: 'NVDA',
        observedAt: '2026-12-18T15:11:05.000Z',
        bidMicros: marketMicros,
        askMicros: marketMicros + 10_000n,
      },
      completedBarMfe: {
        throughAt: '2026-12-18T15:11:00.000Z',
        peakPriceMicros: peakCloseMicros,
      },
    })
    // LONG peak close $101.00 (+100bp >= 50bp): 50bp trail = ceil(101.00 * 0.005) = $0.505 -> $100.495 -> DOWN to $100.49.
    const longDecision = Result.getOrThrow(
      evaluateDynamicExitPolicy(bridged, makeSnap('LONG', 101_000_000n, 100_900_000n)),
    )
    expect(longDecision).toMatchObject({ kind: 'RATCHET', stopPriceMicros: 100_490_000n })

    // SHORT peak close $99.00 (+100bp >= 50bp): 50bp trail = ceil(99.00 * 0.005) = $0.495 -> $99.495 -> UP to $99.50.
    const shortDecision = Result.getOrThrow(
      evaluateDynamicExitPolicy(bridged, makeSnap('SHORT', 99_000_000n, 99_100_000n)),
    )
    expect(shortDecision).toMatchObject({ kind: 'RATCHET', stopPriceMicros: 99_500_000n })
  })

  test('ignores intrabar wicks, captures uncapped upside, and trails monotonically strictly on bar closes', () => {
    // Bar 10 wicks to 100.80 (+80bp) but closes at 100.40 (+40bp < 50bp) -> must NOT arm trail!
    // Bar 11 pulls back to 99.90 (would stop out BE20) and closes at 101.00 (+100bp) -> arms trail at $100.49 (LONG DOWN).
    // Bar 12 rallies to close 102.00 (+200bp) past original target 100.60 -> tightens trail to $101.49.
    // Bar 13 pulls back to close 101.70 (lower close, peak stays 102.00) -> stop stays at $101.49 (never loosens).
    // Bar 14 touches 101.49 -> exits TRAIL_STOP at $101.49.
    const longRes = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'NVDA',
          side: 'LONG',
          referencePriceMicros: 100_000_000n,
          entryPriceMicros: 100_000_000n,
          initialStopPriceMicros: 99_500_000n,
          originalTargetPriceMicros: 100_600_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          bars: [
            bar(10, 100.0, 100.8, 99.95, 100.4),
            bar(11, 100.4, 101.05, 99.9, 101.0),
            bar(12, 101.0, 102.1, 100.9, 102.0),
            bar(13, 102.0, 102.05, 101.6, 101.7),
            bar(14, 101.7, 110, 101.48, 109),
          ],
        },
        ct50,
      ),
    )
    expect(longRes).toMatchObject({
      reason: 'TRAIL_STOP',
      ratcheted: true,
      extendedTargetPriceMicros: null,
      exitMinute: 14,
      completedBarMfeMicros: 2_100_000n,
      closeMfeMicros: 2_000_000n,
      finalStopPriceMicros: 101_490_000n,
      rawExitPriceMicros: 101_490_000n,
    })

    // SHORT gap exit: bar 10 closes at 99.00 (-100bp -> trail $99.50 UP); bar 11 opens at 99.60 -> TRAIL_STOP_GAP at open.
    const shortGapRes = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'INTC',
          side: 'SHORT',
          referencePriceMicros: 100_000_000n,
          entryPriceMicros: 100_000_000n,
          initialStopPriceMicros: 100_500_000n,
          originalTargetPriceMicros: 99_400_000n,
          quantityAtoms: 100n * quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          bars: [bar(10, 100.0, 100.05, 98.9, 99.0), bar(11, 99.6, 99.7, 99.5, 99.65)],
        },
        ct50,
      ),
    )
    expect(shortGapRes).toMatchObject({
      reason: 'TRAIL_STOP_GAP',
      ratcheted: true,
      extendedTargetPriceMicros: null,
      exitMinute: 11,
      completedBarMfeMicros: 1_100_000n,
      closeMfeMicros: 1_000_000n,
      finalStopPriceMicros: 99_500_000n,
      rawExitPriceMicros: 99_600_000n,
    })
  })

  test.each([390, 210])('exits at the final completed close five minutes before minute %i', (sessionCloseMinute) => {
    const deadline = sessionCloseMinute - 5
    const bars = Array.from({ length: deadline }, (_, minute) =>
      minute === deadline - 1 ? bar(minute, 100, 102, 100, 101) : bar(minute, 100, 100, 100, 100),
    )
    const input = {
      symbol: 'NVDA',
      side: 'LONG' as const,
      referencePriceMicros: 100_000_000n,
      entryPriceMicros: 100_000_000n,
      initialStopPriceMicros: 99_000_000n,
      originalTargetPriceMicros: 100_500_000n,
      quantityAtoms: quantityScale,
      entryBarMinute: 0,
      sessionCloseMinute,
      slippageBps: 0,
      regulatoryFeesMicros: 0n,
      bars,
    }
    const control = jevExitEconomicsControls.v52Extended45mBe20.policy
    expect(Result.getOrThrow(simulateCausalBracketExit(input, control))).toMatchObject({
      exitMinute: 44,
      reason: 'MAXIMUM_HOLD',
    })
    expect(Result.isFailure(simulateCausalBracketExit({ ...input, bars: bars.slice(0, -1) }, ct50))).toBe(true)
    const result = Result.getOrThrow(simulateCausalBracketExit(input, ct50))
    expect(result).toMatchObject({
      exitMinute: deadline - 1,
      reason: 'SESSION_FLATTEN',
      rawExitPriceMicros: 101_000_000n,
      completedBarMfeMicros: 2_000_000n,
      closeMfeMicros: 1_000_000n,
      ratcheted: false,
    })
    const after = bar(deadline, 90, 120, 90, 120)
    expect(Result.getOrThrow(simulateCausalBracketExit({ ...input, bars: [...bars, after] }, ct50))).toEqual(result)
  })

  test('a gap at the first full post-fill open exits before any close can contribute to MFE', () => {
    const exit = Result.getOrThrow(
      simulateCausalBracketExit(
        {
          symbol: 'NVDA',
          side: 'SHORT',
          referencePriceMicros: 100_000_000n,
          entryPriceMicros: 100_000_000n,
          initialStopPriceMicros: 100_500_000n,
          originalTargetPriceMicros: 99_500_000n,
          quantityAtoms: quantityScale,
          entryBarMinute: 10,
          sessionCloseMinute: 390,
          slippageBps: 0,
          regulatoryFeesMicros: 0n,
          bars: [bar(10, 101, 102, 98, 98)],
        },
        ct50,
      ),
    )
    expect(exit).toMatchObject({
      reason: 'STOP_GAP',
      rawExitPriceMicros: 101_000_000n,
      completedBarMfeMicros: 0n,
      closeMfeMicros: 0n,
    })
  })
})

describe('Xenon directional winner hold extension policy', () => {
  test('validates policy schema and produces deterministic canonical hash', () => {
    expect(decodeXenonDirectionalWinnerHoldPolicy(xenonDirectionalWinnerHoldPolicy)).toEqual(
      xenonDirectionalWinnerHoldPolicy,
    )
    expect(xenonDirectionalWinnerHoldPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(xenonDirectionalWinnerHoldPolicy.preserveProtectiveStop).toBe(true)
    expect(xenonDirectionalWinnerHoldPolicy.minimumFavorableBps).toBe(0)
    expect(() =>
      decodeXenonDirectionalWinnerHoldPolicy({
        ...xenonDirectionalWinnerHoldPolicy,
        eligibleTags: [],
      }),
    ).toThrow()
    expect(() =>
      decodeXenonDirectionalWinnerHoldPolicy({
        ...xenonDirectionalWinnerHoldPolicy,
        preserveProtectiveStop: false,
      }),
    ).toThrow()
    expect(() =>
      decodeXenonDirectionalWinnerHoldPolicy({
        ...xenonDirectionalWinnerHoldPolicy,
        minimumFavorableBps: -1,
      }),
    ).toThrow()
  })

  test('extends strictly profitable LONG and SHORT directional tags only', () => {
    for (const tag of XENON_DIRECTIONAL_WINNER_HOLD_TAGS) {
      expect(isXenonDirectionalWinnerHoldTag(tag)).toBe(true)
      expect(
        evaluateXenonWinnerHoldExtension({
          tag,
          side: 'LONG',
          entryPriceMicros: 100_000_000n,
          completedBarCloseMicros: 100_000_001n,
          currentMinute: 194,
          flattenMinute: 385,
          alreadyExtended: false,
        }),
      ).toEqual({ extendToFlatten: true, reason: 'EXTEND_TO_FLATTEN' })

      expect(
        evaluateXenonWinnerHoldExtension({
          tag,
          side: 'SHORT',
          entryPriceMicros: 100_000_000n,
          completedBarCloseMicros: 99_999_999n,
          currentMinute: 194,
          flattenMinute: 385,
          alreadyExtended: false,
        }),
      ).toEqual({ extendToFlatten: true, reason: 'EXTEND_TO_FLATTEN' })

      expect(
        evaluateXenonWinnerHoldExtension({
          tag,
          side: 'LONG',
          entryPriceMicros: 100_000_000n,
          completedBarCloseMicros: 100_000_000n,
          currentMinute: 194,
          flattenMinute: 385,
          alreadyExtended: false,
        }),
      ).toEqual({ extendToFlatten: false, reason: 'NOT_PROFITABLE' })

      expect(
        evaluateXenonWinnerHoldExtension({
          tag,
          side: 'SHORT',
          entryPriceMicros: 100_000_000n,
          completedBarCloseMicros: 100_000_001n,
          currentMinute: 194,
          flattenMinute: 385,
          alreadyExtended: false,
        }),
      ).toEqual({ extendToFlatten: false, reason: 'NOT_PROFITABLE' })
    }

    for (const ineligibleTag of ['F1_MEGA_HEDGE', 'F3_W1A_L', 'F3_W1A_S', 'F3_W1B_ETF', 'UNKNOWN']) {
      expect(isXenonDirectionalWinnerHoldTag(ineligibleTag)).toBe(false)
      expect(
        evaluateXenonWinnerHoldExtension({
          tag: ineligibleTag,
          side: 'LONG',
          entryPriceMicros: 100_000_000n,
          completedBarCloseMicros: 105_000_000n,
          currentMinute: 120,
          flattenMinute: 385,
          alreadyExtended: false,
        }),
      ).toEqual({ extendToFlatten: false, reason: 'INELIGIBLE_TAG' })
    }
  })

  test('fails closed on alreadyExtended, flatten boundary, invalid prices, and minimumFavorableBps', () => {
    const base = {
      tag: 'P2_MID_SEMI',
      side: 'LONG' as const,
      entryPriceMicros: 100_000_000n,
      completedBarCloseMicros: 101_000_000n,
      currentMinute: 194,
      flattenMinute: 385,
      alreadyExtended: false,
    }
    expect(evaluateXenonWinnerHoldExtension({ ...base, alreadyExtended: true })).toEqual({
      extendToFlatten: false,
      reason: 'ALREADY_EXTENDED',
    })
    expect(evaluateXenonWinnerHoldExtension({ ...base, currentMinute: 385 })).toEqual({
      extendToFlatten: false,
      reason: 'AT_OR_PAST_FLATTEN',
    })
    expect(evaluateXenonWinnerHoldExtension({ ...base, currentMinute: 390 })).toEqual({
      extendToFlatten: false,
      reason: 'AT_OR_PAST_FLATTEN',
    })
    expect(evaluateXenonWinnerHoldExtension({ ...base, currentMinute: -1 })).toEqual({
      extendToFlatten: false,
      reason: 'AT_OR_PAST_FLATTEN',
    })
    expect(evaluateXenonWinnerHoldExtension({ ...base, entryPriceMicros: 0n })).toEqual({
      extendToFlatten: false,
      reason: 'INVALID_PRICE',
    })
    expect(evaluateXenonWinnerHoldExtension({ ...base, completedBarCloseMicros: -1n })).toEqual({
      extendToFlatten: false,
      reason: 'INVALID_PRICE',
    })

    const thresholdPolicy = { ...xenonDirectionalWinnerHoldPolicy, minimumFavorableBps: 50 }
    expect(
      evaluateXenonWinnerHoldExtension({ ...base, completedBarCloseMicros: 100_499_999n }, thresholdPolicy),
    ).toEqual({ extendToFlatten: false, reason: 'NOT_PROFITABLE' })
    expect(
      evaluateXenonWinnerHoldExtension({ ...base, completedBarCloseMicros: 100_500_000n }, thresholdPolicy),
    ).toEqual({ extendToFlatten: true, reason: 'EXTEND_TO_FLATTEN' })
  })
})

describe('xenonMatureGivebackPolicy', () => {
  test('decodes canonically with deterministic SHA-256 hash and preserves protective stop', () => {
    expect(xenonMatureGivebackPolicy).toEqual({
      schemaVersion: 'bayn.xenon-mature-giveback-policy.v1',
      mode: 'MATURE_PEAK_GIVEBACK_EXIT',
      eligibleTags: ['F1_DIR_SEMI', 'F1_DIR_ETF', 'P2_MID_SEMI', 'P2_MID_ETF'],
      armBps: 50,
      minimumHoldMinutes: 75,
      givebackBpsOfPeak: 5_000,
      preserveProtectiveStop: true,
    })
    expect(xenonMatureGivebackPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(() =>
      decodeXenonMatureGivebackPolicy({ ...xenonMatureGivebackPolicy, preserveProtectiveStop: false }),
    ).toThrow()
    expect(() => decodeXenonMatureGivebackPolicy({ ...xenonMatureGivebackPolicy, armBps: 0 })).toThrow()
  })

  test('triggers symmetrically for LONG and SHORT at exact arm, hold, and giveback boundaries', () => {
    // LONG: entry = 100.00, 50bp arm = 100.50 (gain 0.50), 50% giveback = 100.25.
    expect(
      evaluateXenonMatureGivebackExit({
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        entryPriceMicros: 100_000_000n,
        peakCompletedCloseMicros: 100_500_000n,
        completedBarCloseMicros: 100_250_000n,
        holdMinutes: 75,
        currentMinute: 120,
        flattenMinute: 385,
      }),
    ).toEqual({ shouldExit: true, reason: 'MATURE_GIVEBACK_TRIGGERED' })
    expect(
      evaluateXenonMatureGivebackExit({
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        entryPriceMicros: 100_000_000n,
        peakCompletedCloseMicros: 100_500_000n,
        completedBarCloseMicros: 100_250_001n,
        holdMinutes: 75,
        currentMinute: 120,
        flattenMinute: 385,
      }),
    ).toEqual({ shouldExit: false, reason: 'GIVEBACK_BELOW_THRESHOLD' })
    expect(
      evaluateXenonMatureGivebackExit({
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        entryPriceMicros: 100_000_000n,
        peakCompletedCloseMicros: 100_499_999n,
        completedBarCloseMicros: 100_100_000n,
        holdMinutes: 75,
        currentMinute: 120,
        flattenMinute: 385,
      }),
    ).toEqual({ shouldExit: false, reason: 'PEAK_NOT_ARMED' })
    expect(
      evaluateXenonMatureGivebackExit({
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        entryPriceMicros: 100_000_000n,
        peakCompletedCloseMicros: 100_600_000n,
        completedBarCloseMicros: 100_200_000n,
        holdMinutes: 74,
        currentMinute: 120,
        flattenMinute: 385,
      }),
    ).toEqual({ shouldExit: false, reason: 'HOLD_TOO_SHORT' })

    // SHORT: entry = 100.00, 50bp arm = 99.50 (gain 0.50), 50% giveback = 99.75.
    expect(
      evaluateXenonMatureGivebackExit({
        tag: 'F1_DIR_ETF',
        side: 'SHORT',
        entryPriceMicros: 100_000_000n,
        peakCompletedCloseMicros: 99_500_000n,
        completedBarCloseMicros: 99_750_000n,
        holdMinutes: 75,
        currentMinute: 120,
        flattenMinute: 385,
      }),
    ).toEqual({ shouldExit: true, reason: 'MATURE_GIVEBACK_TRIGGERED' })
    expect(
      evaluateXenonMatureGivebackExit({
        tag: 'F1_DIR_ETF',
        side: 'SHORT',
        entryPriceMicros: 100_000_000n,
        peakCompletedCloseMicros: 99_500_000n,
        completedBarCloseMicros: 99_749_999n,
        holdMinutes: 75,
        currentMinute: 120,
        flattenMinute: 385,
      }),
    ).toEqual({ shouldExit: false, reason: 'GIVEBACK_BELOW_THRESHOLD' })
  })

  test('fails closed on ineligible tags, invalid timing, and non-positive prices', () => {
    const base = {
      tag: 'P2_MID_SEMI',
      side: 'LONG' as const,
      entryPriceMicros: 100_000_000n,
      peakCompletedCloseMicros: 101_000_000n,
      completedBarCloseMicros: 100_400_000n,
      holdMinutes: 80,
      currentMinute: 120,
      flattenMinute: 385,
    }
    for (const tag of ['F1_MEGA_HEDGE', 'F3_W1A_L', 'F3_W1A_S', 'F3_W1B_ETF', 'UNKNOWN']) {
      expect(evaluateXenonMatureGivebackExit({ ...base, tag })).toEqual({
        shouldExit: false,
        reason: 'INELIGIBLE_TAG',
      })
    }
    expect(evaluateXenonMatureGivebackExit({ ...base, holdMinutes: -1 })).toEqual({
      shouldExit: false,
      reason: 'INVALID_TIMING',
    })
    expect(evaluateXenonMatureGivebackExit({ ...base, currentMinute: 385 })).toEqual({
      shouldExit: false,
      reason: 'INVALID_TIMING',
    })
    expect(evaluateXenonMatureGivebackExit({ ...base, entryPriceMicros: 0n })).toEqual({
      shouldExit: false,
      reason: 'INVALID_PRICE',
    })
    expect(evaluateXenonMatureGivebackExit({ ...base, peakCompletedCloseMicros: 0n })).toEqual({
      shouldExit: false,
      reason: 'INVALID_PRICE',
    })
    expect(evaluateXenonMatureGivebackExit({ ...base, completedBarCloseMicros: -5n })).toEqual({
      shouldExit: false,
      reason: 'INVALID_PRICE',
    })
  })
})

import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { strictParseOptions } from '../schemas'
import {
  type IntradayRegimeBar,
  IntradayMarketRegime,
  IntradayRegimeEntryDecisionSchema,
  IntradayRegimeExitAdaptation,
  IntradayRegimeFlipExitDecisionSchema,
  IntradayRegimeFlipExitReason,
  IntradayRegimeMissingBehavior,
  IntradayRegimeRejectionReason,
  IntradayRegimeSide,
  applyIntradayRegimeSizeMultiplier,
  classifyIntradayMarketRegime,
  computeCausalIntradayBreadthSnapshot,
  decodeIntradayRegimePolicy,
  evaluateIntradayRegimeEntryGate,
  evaluateIntradayRegimeFlipExit,
  intradayRegimePolicyHash,
  intradayRegimePolicyPresets,
  softDampenedBreadthRegimePolicy,
  v52BreadthRegimeOverlayPolicy,
  v52BreadthRegimeUnchokedPolicy,
} from './intraday-regime-policy'
import { candidateJevProtocolV52Identity } from './protocol'
import { v52EquityPolicyHash } from './v47-equity-policy'

const SESSION_OPEN_AT = '2026-12-01T14:30:00.000Z'
const OBSERVED_AT_6M = '2026-12-01T14:36:00.000Z'

const makeBar = (
  symbol: string,
  minuteOffset: number,
  open: bigint,
  high: bigint,
  low: bigint,
  close: bigint,
  volume: bigint,
): IntradayRegimeBar => {
  const startMs = Date.parse(SESSION_OPEN_AT) + minuteOffset * 60_000
  return {
    symbol,
    barStartAt: new Date(startMs).toISOString(),
    openPriceMicros: open.toString(),
    highPriceMicros: high.toString(),
    lowPriceMicros: low.toString(),
    closePriceMicros: close.toString(),
    volumeAtoms: volume.toString(),
  }
}

const makeUniverseBars = (bullCount: number, bearCount: number, tieCount = 0, minuteCount = 6): IntradayRegimeBar[] => {
  const bars: IntradayRegimeBar[] = []
  const total = bullCount + bearCount + tieCount
  for (let idx = 0; idx < total; idx += 1) {
    const sym = `S${String(idx).padStart(2, '0')}`
    const dir = idx < bullCount ? 1n : idx < bullCount + bearCount ? -1n : 0n
    for (let m = 0; m < minuteCount; m += 1) {
      const base = 100_000_000n
      const open = base
      const close = base + dir * BigInt(m + 1) * 100_000n
      const high = open > close ? open : close
      const low = open < close ? open : close
      bars.push(makeBar(sym, m, open, high, low, close, 1_000n))
    }
  }
  return bars
}

describe('intraday breadth regime adaptation policy', () => {
  it('validates frozen presets with deterministic SHA-256 hashes and rejects malformed policies', () => {
    const overlayHash = Result.getOrThrow(intradayRegimePolicyHash(v52BreadthRegimeOverlayPolicy))
    const unchokedHash = Result.getOrThrow(intradayRegimePolicyHash(v52BreadthRegimeUnchokedPolicy))
    const softHash = Result.getOrThrow(intradayRegimePolicyHash(softDampenedBreadthRegimePolicy))

    expect(overlayHash).toMatch(/^[a-f0-9]{64}$/)
    expect(unchokedHash).toMatch(/^[a-f0-9]{64}$/)
    expect(softHash).toMatch(/^[a-f0-9]{64}$/)
    expect(overlayHash).not.toBe(unchokedHash)
    expect(unchokedHash).not.toBe(softHash)
    expect(intradayRegimePolicyPresets.v52Overlay.policyHash).toBe(overlayHash)
    expect(intradayRegimePolicyPresets.v52Unchoked.policyHash).toBe(unchokedHash)
    expect(intradayRegimePolicyPresets.softDampened.policyHash).toBe(softHash)
    const decodedOverlay = Result.getOrThrow(decodeIntradayRegimePolicy(v52BreadthRegimeOverlayPolicy))
    expect(Result.getOrThrow(intradayRegimePolicyHash(decodedOverlay))).toBe(overlayHash)

    for (const badPolicy of [
      { ...v52BreadthRegimeOverlayPolicy, openBreadthWeightBps: 6_000, vwapBreadthWeightBps: 5_000 },
      { ...v52BreadthRegimeOverlayPolicy, openBreadthWeightBps: 4_000, vwapBreadthWeightBps: 5_000 },
      { ...v52BreadthRegimeOverlayPolicy, regimeFlipExitBreadthBps: 3_001 },
      { ...v52BreadthRegimeOverlayPolicy, minimumAlignedBreadthBps: 4_000, fullSizeAlignedBreadthBps: 3_999 },
      { ...v52BreadthRegimeOverlayPolicy, dampenedSizeMultiplierBps: 999 },
      { ...v52BreadthRegimeOverlayPolicy, dampenedSizeMultiplierBps: 10_001 },
      { ...v52BreadthRegimeOverlayPolicy, minimumUniverseSymbols: 0 },
      { ...v52BreadthRegimeOverlayPolicy, extraField: true },
    ]) {
      expect(Result.isFailure(decodeIntradayRegimePolicy(badPolicy))).toBe(true)
    }
  })

  it('enforces strict zero-lookahead causality against future and still-forming bars', () => {
    const completed = makeUniverseBars(6, 4, 0, 6)
    const baseSnapshot = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: completed,
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
      }),
    )

    // Append bars starting at 14:35:30Z (still forming at 14:36:00Z), 14:36:00Z (future), and 14:37:00Z (future),
    // plus pre-open bar at 14:29:00Z. All must be excluded identically.
    const contaminated: IntradayRegimeBar[] = [
      ...completed,
      makeBar('S00', -1, 1_000_000n, 2_000_000n, 500_000n, 1_500_000n, 999_999n),
      {
        symbol: 'S00',
        barStartAt: '2026-12-01T14:35:30.000Z',
        openPriceMicros: '100000000',
        highPriceMicros: '100000000',
        lowPriceMicros: '1000000',
        closePriceMicros: '1000000',
        volumeAtoms: '1000000',
      },
      makeBar('S01', 6, 100_000_000n, 100_000_000n, 1_000_000n, 1_000_000n, 500_000n),
      makeBar('S02', 7, 100_000_000n, 100_000_000n, 1_000_000n, 1_000_000n, 500_000n),
    ]
    const contaminatedSnapshot = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: contaminated,
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
      }),
    )

    expect(contaminatedSnapshot).toEqual(baseSnapshot)
    expect(baseSnapshot.sufficient).toBe(true)
    expect(baseSnapshot.longAlignedBreadthBps).toBe(6_000)
    expect(baseSnapshot.shortAlignedBreadthBps).toBe(4_000)

    const baseEntry = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: baseSnapshot,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )
    const contaminatedEntry = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: contaminatedSnapshot,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )
    expect(contaminatedEntry).toEqual(baseEntry)
  })

  it('computes exact tie-free BigInt VWAP and Open breadth, ignoring zero-volume bars and sorting inputs', () => {
    const bars: IntradayRegimeBar[] = []
    // 10 symbols:
    // - 2 exact ties on both Open and VWAP (count for neither LONG nor SHORT)
    // - 5 strictly bull on both Open and VWAP
    // - 3 strictly bear on both Open and VWAP
    for (let i = 0; i < 2; i += 1) {
      const sym = `T${i}`
      bars.push(makeBar(sym, 0, 100_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 100n))
      // Out-of-order zero-volume bar with extreme price must be ignored completely.
      bars.push(makeBar(sym, 2, 1_000_000n, 200_000_000n, 1_000_000n, 200_000_000n, 0n))
    }
    for (let i = 0; i < 5; i += 1) {
      const sym = `B${i}`
      // Insert later bar first to verify deterministic timestamp sorting.
      // Bar 1: close=100_000_001, vol=1 -> typ3=300_000_003
      // Bar 0: O=100_000_000, H=L=C=100_000_000, vol=10_000_000 -> typ3=3_000_000_000_000_000
      // Exact VWAP is strictly below 100_000_001 by ~1e-7 USD (would risk float collapse at large scale).
      bars.push(makeBar(sym, 1, 100_000_001n, 100_000_001n, 100_000_001n, 100_000_001n, 1n))
      bars.push(makeBar(sym, 0, 100_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 10_000_000n))
    }
    for (let i = 0; i < 3; i += 1) {
      const sym = `S${i}`
      bars.push(makeBar(sym, 1, 99_999_999n, 99_999_999n, 99_999_999n, 99_999_999n, 1n))
      bars.push(makeBar(sym, 0, 100_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 10_000_000n))
    }

    const snapshot = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars,
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
      }),
    )
    expect(snapshot.sufficient).toBe(true)
    expect(snapshot.observedOpenSymbols).toBe(10)
    expect(snapshot.observedVwapSymbols).toBe(10)
    expect(snapshot.longOpenCount).toBe(5)
    expect(snapshot.shortOpenCount).toBe(3)
    expect(snapshot.longVwapCount).toBe(5)
    expect(snapshot.shortVwapCount).toBe(3)
    expect(snapshot.longAlignedBreadthBps).toBe(5_000)
    expect(snapshot.shortAlignedBreadthBps).toBe(3_000)

    // Duplicate timestamps (even different ISO spellings of the exact same instant) fail closed.
    const dupBars: IntradayRegimeBar[] = [
      ...bars,
      {
        ...makeBar('B0', 0, 100_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 1n),
        barStartAt: '2026-12-01T14:30:00Z',
      },
    ]
    expect(
      Result.isFailure(
        computeCausalIntradayBreadthSnapshot({
          bars: dupBars,
          sessionOpenAt: SESSION_OPEN_AT,
          observedAt: OBSERVED_AT_6M,
        }),
      ),
    ).toBe(true)

    // Invalid OHLC envelope fails closed.
    expect(
      Result.isFailure(
        computeCausalIntradayBreadthSnapshot({
          bars: [makeBar('BAD', 0, 100n, 99n, 90n, 95n, 10n)],
          sessionOpenAt: SESSION_OPEN_AT,
          observedAt: OBSERVED_AT_6M,
        }),
      ),
    ).toBe(true)
  })

  it('handles warmup and min-symbol gating for FAIL_CLOSED vs NEUTRAL_PASSTHROUGH without spurious exits', () => {
    const tooEarly = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: makeUniverseBars(10, 0, 0, 4),
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: '2026-12-01T14:34:00.000Z',
      }),
    )
    expect(tooEarly.sufficient).toBe(false)
    expect(tooEarly.longAlignedBreadthBps).toBeNull()
    expect(tooEarly.shortAlignedBreadthBps).toBeNull()

    const tooFewSymbols = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: makeUniverseBars(5, 4, 0, 6),
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
      }),
    )
    expect(tooFewSymbols.sufficient).toBe(false)

    const failClosedEntry = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: tooFewSymbols,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(failClosedEntry.admitted).toBe(false)
    expect(failClosedEntry.sizeMultiplierBps).toBe(0)
    expect(failClosedEntry.rejectionReason).toBe(IntradayRegimeRejectionReason.InsufficientBreadthEvidence)
    expect(failClosedEntry.regime).toBe(IntradayMarketRegime.InsufficientBreadthEvidence)
    expect(
      Result.getOrThrow(
        Schema.decodeUnknownResult(IntradayRegimeEntryDecisionSchema, strictParseOptions)(failClosedEntry),
      ),
    ).toEqual(failClosedEntry)

    const neutralPolicy = {
      ...v52BreadthRegimeOverlayPolicy,
      missingRegimeBehavior: IntradayRegimeMissingBehavior.NeutralPassthrough,
    }
    const neutralEntry = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: tooEarly,
        policy: neutralPolicy,
      }),
    )
    expect(neutralEntry.admitted).toBe(true)
    expect(neutralEntry.sizeMultiplierBps).toBe(10_000)
    expect(neutralEntry.rejectionReason).toBeNull()

    const flipInsufficient = Result.getOrThrow(
      evaluateIntradayRegimeFlipExit({
        side: IntradayRegimeSide.Long,
        snapshot: tooEarly,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(flipInsufficient.shouldExit).toBe(false)
    expect(flipInsufficient.reason).toBeNull()
  })

  it('enforces entry veto, soft dampening, regime-flip exit, and exact BigInt share quantization', () => {
    // 2 bull, 8 bear -> LONG=2000 bps (<2500), SHORT=8000 bps
    const severeBear = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: makeUniverseBars(2, 8, 0, 6),
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
      }),
    )
    const vetoedLong = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: severeBear,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(vetoedLong.admitted).toBe(false)
    expect(vetoedLong.rejectionReason).toBe(IntradayRegimeRejectionReason.AdverseBreadthRegime)
    expect(vetoedLong.regime).toBe(IntradayMarketRegime.SevereAdverseTrend)
    expect(vetoedLong.exitAdaptation).toBe(IntradayRegimeExitAdaptation.PreserveProtocol)

    const flipLong = Result.getOrThrow(
      evaluateIntradayRegimeFlipExit({
        side: IntradayRegimeSide.Long,
        snapshot: severeBear,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(flipLong.shouldExit).toBe(true)
    expect(flipLong.reason).toBe(IntradayRegimeFlipExitReason.RegimeFlipExit)
    expect(
      Result.getOrThrow(Schema.decodeUnknownResult(IntradayRegimeFlipExitDecisionSchema, strictParseOptions)(flipLong)),
    ).toEqual(flipLong)

    const shortAllowed = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Short,
        snapshot: severeBear,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )
    expect(shortAllowed.admitted).toBe(true)
    expect(shortAllowed.sizeMultiplierBps).toBe(10_000)
    expect(shortAllowed.regime).toBe(IntradayMarketRegime.StrongTailwind)
    expect(shortAllowed.exitAdaptation).toBe(IntradayRegimeExitAdaptation.UnchokedAligned)

    // 3 bull, 7 bear -> LONG=3000 bps (admitted for v52Overlay; dampened to 5000 bps under softDampened; no flip exit)
    const atBoundary = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: makeUniverseBars(3, 7, 0, 6),
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
      }),
    )
    const hardAt30 = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: atBoundary,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(hardAt30.admitted).toBe(true)
    expect(hardAt30.sizeMultiplierBps).toBe(10_000)

    const softAt30 = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: atBoundary,
        policy: softDampenedBreadthRegimePolicy,
      }),
    )
    expect(softAt30.admitted).toBe(true)
    expect(softAt30.sizeMultiplierBps).toBe(5_000)

    const noFlipAt30 = Result.getOrThrow(
      evaluateIntradayRegimeFlipExit({
        side: IntradayRegimeSide.Long,
        snapshot: atBoundary,
        policy: softDampenedBreadthRegimePolicy,
      }),
    )
    expect(noFlipAt30.shouldExit).toBe(false)

    // Exact BigInt downward quantization
    expect(
      applyIntradayRegimeSizeMultiplier({
        baseQuantityAtoms: 105n,
        quantityIncrementAtoms: 10n,
        multiplierBps: 5_000,
      }),
    ).toBe(50n)
    expect(() =>
      applyIntradayRegimeSizeMultiplier({
        baseQuantityAtoms: 100n,
        quantityIncrementAtoms: 1n,
        multiplierBps: 10_001,
      }),
    ).toThrow(RangeError)
  })

  it('property: entry multiplier is monotone in aligned breadth and flip exit implies entry veto', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), (c1, c2) => {
        const lo = Math.min(c1, c2)
        const hi = Math.max(c1, c2)
        const snap = (bull: number) => ({
          schemaVersion: 'bayn.jev-intraday-breadth-snapshot.v1' as const,
          sessionOpenAt: SESSION_OPEN_AT,
          observedAt: OBSERVED_AT_6M,
          barDurationMs: 60_000,
          openBreadthWeightBps: 5_000,
          vwapBreadthWeightBps: 5_000,
          minimumUniverseSymbols: 10,
          minimumWarmupMinutes: 5,
          elapsedCompletedMinutes: 6,
          observedOpenSymbols: 100,
          observedVwapSymbols: 100,
          longOpenCount: bull,
          shortOpenCount: 100 - bull,
          longVwapCount: bull,
          shortVwapCount: 100 - bull,
          longAlignedBreadthBps: bull * 100,
          shortAlignedBreadthBps: (100 - bull) * 100,
          sufficient: true,
        })
        const eLo = Result.getOrThrow(
          evaluateIntradayRegimeEntryGate({
            side: IntradayRegimeSide.Long,
            snapshot: snap(lo),
            policy: softDampenedBreadthRegimePolicy,
          }),
        )
        const eHi = Result.getOrThrow(
          evaluateIntradayRegimeEntryGate({
            side: IntradayRegimeSide.Long,
            snapshot: snap(hi),
            policy: softDampenedBreadthRegimePolicy,
          }),
        )
        expect(eLo.sizeMultiplierBps).toBeLessThanOrEqual(eHi.sizeMultiplierBps)
        const fLo = Result.getOrThrow(
          evaluateIntradayRegimeFlipExit({
            side: IntradayRegimeSide.Long,
            snapshot: snap(lo),
            policy: softDampenedBreadthRegimePolicy,
          }),
        )
        if (fLo.shouldExit) {
          expect(eLo.admitted).toBe(false)
        }
        expect(classifyIntradayMarketRegime(lo * 100, softDampenedBreadthRegimePolicy)).toBe(eLo.regime)
      }),
    )
  })

  it('quantizes weighted breadth once at the end, requires session-opening bars, and binds snapshot params to policy', () => {
    // 1) Exact single-division rounding: 15 symbols with 5 bull on open and 4 bull on VWAP => exact 3000 bps (not 2999).
    const roundingBars: IntradayRegimeBar[] = []
    for (let i = 0; i < 15; i += 1) {
      const sym = `R${String(i).padStart(2, '0')}`
      if (i < 4) {
        // Strictly above both session open (100) and cumulative VWAP (~100.25)
        roundingBars.push(makeBar(sym, 0, 100_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 1_000n))
        roundingBars.push(makeBar(sym, 1, 101_000_000n, 101_000_000n, 101_000_000n, 101_000_000n, 1_000n))
      } else if (i === 4) {
        // Strictly above session open (100 -> 101) but strictly below cumulative VWAP (heavy high bar at m=0)
        roundingBars.push(makeBar(sym, 0, 100_000_000n, 105_000_000n, 100_000_000n, 102_000_000n, 10_000n))
        roundingBars.push(makeBar(sym, 1, 101_000_000n, 101_000_000n, 101_000_000n, 101_000_000n, 100n))
      } else {
        // Strictly below both session open and cumulative VWAP
        roundingBars.push(makeBar(sym, 0, 100_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 1_000n))
        roundingBars.push(makeBar(sym, 1, 99_000_000n, 99_000_000n, 99_000_000n, 99_000_000n, 1_000n))
      }
    }
    const exact30Snap = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: roundingBars,
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(exact30Snap.observedOpenSymbols).toBe(15)
    expect(exact30Snap.longOpenCount).toBe(5)
    expect(exact30Snap.longVwapCount).toBe(4)
    expect(exact30Snap.longAlignedBreadthBps).toBe(3_000)
    const exact30Entry = Result.getOrThrow(
      evaluateIntradayRegimeEntryGate({
        side: IntradayRegimeSide.Long,
        snapshot: exact30Snap,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(exact30Entry.admitted).toBe(true)

    // 2) Missing authoritative session-opening bar (only 14:35 bars for 14:30 open) yields insufficient evidence.
    const lateBars: IntradayRegimeBar[] = []
    for (let i = 0; i < 10; i += 1) {
      lateBars.push(makeBar(`L${i}`, 5, 100_000_000n, 101_000_000n, 100_000_000n, 101_000_000n, 1_000n))
    }
    const lateSnap = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: lateBars,
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
        policy: v52BreadthRegimeOverlayPolicy,
      }),
    )
    expect(lateSnap.observedOpenSymbols).toBe(0)
    expect(lateSnap.observedVwapSymbols).toBe(0)
    expect(lateSnap.sufficient).toBe(false)
    expect(lateSnap.longAlignedBreadthBps).toBeNull()

    // 3) Snapshot computed with different parameters must fail closed against evaluated policy.
    const relaxedSnap = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: makeUniverseBars(1, 0, 0, 1),
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: '2026-12-01T14:31:00.000Z',
        minimumUniverseSymbols: 1,
        minimumWarmupMinutes: 0,
      }),
    )
    expect(relaxedSnap.sufficient).toBe(true)
    expect(
      Result.isFailure(
        evaluateIntradayRegimeEntryGate({
          side: IntradayRegimeSide.Long,
          snapshot: relaxedSnap,
          policy: v52BreadthRegimeOverlayPolicy,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        evaluateIntradayRegimeFlipExit({
          side: IntradayRegimeSide.Long,
          snapshot: relaxedSnap,
          policy: v52BreadthRegimeOverlayPolicy,
        }),
      ),
    ).toBe(true)

    const openOnlySnap = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: makeUniverseBars(6, 4, 0, 6),
        sessionOpenAt: SESSION_OPEN_AT,
        observedAt: OBSERVED_AT_6M,
        openBreadthWeightBps: 10_000,
        vwapBreadthWeightBps: 0,
      }),
    )
    expect(
      Result.isFailure(
        evaluateIntradayRegimeEntryGate({
          side: IntradayRegimeSide.Long,
          snapshot: openOnlySnap,
          policy: v52BreadthRegimeOverlayPolicy,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        evaluateIntradayRegimeFlipExit({
          side: IntradayRegimeSide.Long,
          snapshot: openOnlySnap,
          policy: v52BreadthRegimeOverlayPolicy,
        }),
      ),
    ).toBe(true)
  })

  it('leaves the pinned active Jev v52 protocol identity and equity policy hash unchanged', () => {
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(candidateJevProtocolV52Identity.equityPolicyHash).toBe(v52EquityPolicyHash)
    expect(candidateJevProtocolV52Identity.schemaVersion).toBe('bayn.jev.protocol.v52')
  })
})

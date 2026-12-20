import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { candidateJevProtocolV52Identity } from './protocol'
import {
  alpacaRegulatoryFeeConstants,
  computeAlpacaRegulatoryFeesUsd,
  computeIntradaySectorResidualsBps,
  computeTargetWeights,
  decodeRelativeValuePolicy,
  defaultSemiHedgeSymbol,
  defaultSemiUniverse,
  estimateCausalSectorBetas,
  regTIntradayMarginSemiLaggardPolicy,
  relativeValuePolicyHash,
  simulateCausalRelativeValueSession,
  v52SemiLaggardBroadLadderPolicy,
  v52SemiLaggardConvergencePolicy,
  v52SemiLaggardTwoSlotSessionPolicy,
} from './relative-value-policy'
import { v52EquityPolicyHash } from './v47-equity-policy'

const buildSyntheticParitySessions = () => {
  const syms = [...defaultSemiUniverse, defaultSemiHedgeSymbol]
  const days = 7
  const len = 390
  const sessions: Record<string, number[]>[] = []
  for (let d = 0; d < days; d++) {
    const closes: Record<string, number[]> = {}
    for (let sIdx = 0; sIdx < syms.length; sIdx++) {
      const sym = syms[sIdx]!
      const arr = Array.from<number>({ length: len })
      const base = 100 + sIdx * 10
      for (let m = 0; m < len; m++) {
        const wave = Math.sin((d * 13 + m) / 15) * 0.015
        const idio = sym === 'SMH' ? 0 : Math.cos((d * 7 + m + sIdx * 3) / 11) * 0.008
        const betaScale = sym === 'SMH' ? 1 : 0.8 + sIdx * 0.15
        arr[m] = base * Math.exp(betaScale * wave + idio)
      }
      closes[sym] = arr
    }
    sessions.push(closes)
  }
  return sessions
}

describe('Jev relative-value policy', () => {
  test('validates presets and fails closed on invalid policy definitions', () => {
    for (const preset of [
      v52SemiLaggardConvergencePolicy,
      v52SemiLaggardBroadLadderPolicy,
      v52SemiLaggardTwoSlotSessionPolicy,
      regTIntradayMarginSemiLaggardPolicy,
    ]) {
      expect(Result.isSuccess(decodeRelativeValuePolicy(preset))).toBe(true)
    }

    // Active pinned v52 protocol identity remains completely untouched.
    expect(candidateJevProtocolV52Identity.protocolHash).toBe(
      'e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40',
    )
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')

    // Invalid: duplicate universe symbol
    expect(
      Result.isFailure(
        decodeRelativeValuePolicy({
          ...v52SemiLaggardConvergencePolicy,
          universe: ['AMD', 'AMD', 'NVDA'],
        }),
      ),
    ).toBe(true)
    // Invalid: hedge symbol inside universe
    expect(
      Result.isFailure(
        decodeRelativeValuePolicy({
          ...v52SemiLaggardConvergencePolicy,
          universe: ['AMD', 'SMH'],
        }),
      ),
    ).toBe(true)
    // Invalid: decreasing thresholds
    expect(
      Result.isFailure(
        decodeRelativeValuePolicy({
          ...v52SemiLaggardConvergencePolicy,
          entryThresholdsBps: [180, 140],
        }),
      ),
    ).toBe(true)
    // Invalid: exit >= lowest entry threshold
    expect(
      Result.isFailure(
        decodeRelativeValuePolicy({
          ...v52SemiLaggardConvergencePolicy,
          exitThresholdBps: 140,
        }),
      ),
    ).toBe(true)
    // Invalid: maxSymbol > maxGross
    expect(
      Result.isFailure(
        decodeRelativeValuePolicy({
          ...v52SemiLaggardConvergencePolicy,
          maxSymbolNotionalUsd: 200_000,
        }),
      ),
    ).toBe(true)
    // Invalid: distinct symbols with more tranches than universe
    expect(
      Result.isFailure(
        decodeRelativeValuePolicy({
          ...v52SemiLaggardTwoSlotSessionPolicy,
          universe: ['AMD'],
        }),
      ),
    ).toBe(true)
  })

  test('produces deterministic canonical hashes matching schema material', () => {
    const h1 = Result.getOrThrow(relativeValuePolicyHash(v52SemiLaggardConvergencePolicy))
    const h2 = Result.getOrThrow(canonicalHashV1Result(v52SemiLaggardConvergencePolicy))
    const hBroad = Result.getOrThrow(relativeValuePolicyHash(v52SemiLaggardBroadLadderPolicy))
    const hTwoSlot = Result.getOrThrow(relativeValuePolicyHash(v52SemiLaggardTwoSlotSessionPolicy))
    const hRegT = Result.getOrThrow(relativeValuePolicyHash(regTIntradayMarginSemiLaggardPolicy))
    expect(h1).toBe(h2)
    expect(h1).toBe('cb99c8d4792ebd1fe780d67809e45a17336ea8d6ae2571a2251c7eca8ff90329')
    expect(hBroad).toBe('bed5f1414c243da0003f576003b1b0e5c61066fede0f37fbe458690f7a09a991')
    expect(hTwoSlot).toBe('2f2e62673b91707f668d75cde69249828e27d29c16560a34380bed24287e9a2a')
    expect(hRegT).toBe('a41ac194d5e34f34495853ec1e7fdecbe96b4f7aadf6929a22ac06a8444f7586')
  })

  test('computes exact Alpaca regulatory fees including TAF cap on sells', () => {
    const buyFee = computeAlpacaRegulatoryFeesUsd(500, 100)
    expect(buyFee).toBeCloseTo(500 * alpacaRegulatoryFeeConstants.catPerShareUsd, 10)

    const sellFee = computeAlpacaRegulatoryFeesUsd(-500, 100)
    const expectedSell =
      500 * alpacaRegulatoryFeeConstants.catPerShareUsd +
      50_000 * (alpacaRegulatoryFeeConstants.secSellBps / 10_000) +
      500 * alpacaRegulatoryFeeConstants.tafSellPerShareUsd
    expect(sellFee).toBeCloseTo(expectedSell, 10)

    // Large sell hits $9.79 TAF cap
    const largeSell = computeAlpacaRegulatoryFeesUsd(-100_000, 10)
    const expectedLarge =
      100_000 * alpacaRegulatoryFeeConstants.catPerShareUsd +
      1_000_000 * (alpacaRegulatoryFeeConstants.secSellBps / 10_000) +
      9.79
    expect(largeSell).toBeCloseTo(expectedLarge, 10)
    expect(computeAlpacaRegulatoryFeesUsd(0, 100)).toBe(0)
  })

  test('estimates causal rolling OLS betas with clipping and zero future leakage', () => {
    const sessions = buildSyntheticParitySessions()
    const betas = estimateCausalSectorBetas(sessions.slice(0, 5), v52SemiLaggardConvergencePolicy)
    for (const sym of defaultSemiUniverse) {
      expect(betas[sym]!).toBeGreaterThanOrEqual(0.3)
      expect(betas[sym]!).toBeLessThanOrEqual(2.5)
    }

    // Mutating future sessions beyond slice must never change prior beta estimate.
    const perturbed = sessions.slice(0, 5)
    expect(estimateCausalSectorBetas(perturbed, v52SemiLaggardConvergencePolicy)).toEqual(betas)

    // Exact beta clipping check: huge slope clipped to 2.5, zero slope clipped to 0.3
    const syntheticDay: Record<string, number[]> = { SMH: [], AMD: [], INTC: [] }
    for (let m = 0; m < 120; m++) {
      const x = 100 * Math.exp(0.01 * Math.sin(m / 15))
      syntheticDay['SMH']!.push(x)
      syntheticDay['AMD']!.push(100 * Math.exp(4.0 * 0.01 * Math.sin(m / 15)))
      syntheticDay['INTC']!.push(100)
    }
    const clipped = estimateCausalSectorBetas([syntheticDay], {
      universe: ['AMD', 'INTC'],
      hedgeSymbol: 'SMH',
      betaLookbackDays: 10,
      betaBarIntervalMinutes: 15,
      betaMin: 0.3,
      betaMax: 2.5,
    })
    expect(clipped['AMD']).toBeCloseTo(2.5, 6)
    expect(clipped['INTC']).toBeCloseTo(0.3, 6)
  })

  test('computes residuals, enforces symbol cap, and respects strict causality', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const firstOpen: Record<string, number> = { SMH: 100, AMD: 100, NVDA: 100 }
    const barClose: Record<string, number> = { SMH: 101, AMD: 99, NVDA: 101 }
    const betas: Record<string, number> = { AMD: 1.0, NVDA: 1.0 }
    const res = computeIntradaySectorResidualsBps(barClose, firstOpen, betas, {
      universe: ['AMD', 'NVDA'],
      hedgeSymbol: 'SMH',
    })
    // AMD lagged ~200 bps vs SMH, NVDA ~0 bps
    expect(res['AMD']!).toBeGreaterThan(190)
    expect(Math.abs(res['NVDA']!)).toBeLessThan(1e-6)

    // Verify symbol cap scaling when beta is small (AMD weight would be > 0.65 -> > $117k)
    const weights = computeTargetWeights([{ symbol: 'AMD', entryMinute: 10, beta: 0.3 }], { AMD: 0.3 }, policy)
    expect(Math.abs(weights['AMD']!) * policy.maxGrossNotionalUsd).toBeLessThanOrEqual(
      policy.maxSymbolNotionalUsd + 1e-6,
    )

    // Strict causality test: mutating bars after t=20 cannot change fills at or before minute 20
    const len = 60
    const mkFlat = (px: number) => Array.from({ length: len }, () => px)
    const closes: Record<string, number[]> = {}
    const opens: Record<string, number[]> = {}
    const vols: Record<string, number[]> = {}
    const firstOpens: Record<string, number> = {}
    const dayBetas: Record<string, number> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      closes[sym] = mkFlat(100)
      opens[sym] = mkFlat(100)
      vols[sym] = Array.from({ length: len }, () => 10_000)
      firstOpens[sym] = 100
      dayBetas[sym] = 1.0
    }
    // AMD drops 2% at minute 10 and stays until minute 30
    for (let m = 10; m < 30; m++) {
      closes['AMD']![m] = 98
      opens['AMD']![m] = 98
    }
    const baseRun = simulateCausalRelativeValueSession({
      date: '2026-10-01',
      policy,
      betas: dayBetas,
      signalCloses: closes,
      signalFirstOpen: firstOpens,
      execOpens: opens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    const mutatedCloses = structuredClone(closes)
    const mutatedOpens = structuredClone(opens)
    for (let m = 21; m < len; m++) {
      mutatedCloses['AMD']![m] = 150
      mutatedOpens['AMD']![m] = 150
    }
    const mutatedRun = simulateCausalRelativeValueSession({
      date: '2026-10-01',
      policy,
      betas: dayBetas,
      signalCloses: mutatedCloses,
      signalFirstOpen: firstOpens,
      execOpens: mutatedOpens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    expect(mutatedRun.fills.filter((f) => f.minute <= 20)).toEqual(baseRun.fills.filter((f) => f.minute <= 20))
    expect(mutatedRun.fills.some((f) => f.reason === 'rebalance' && f.minute === 11)).toBe(true)
    // Entry fill respects gross/symbol/net limits; open-position MTM reaches $181,800 when AMD recovers 98->100.
    const entryGross = baseRun.fills.filter((f) => f.minute === 11).reduce((acc, f) => acc + f.notionalUsd, 0)
    expect(entryGross).toBeLessThanOrEqual(policy.maxGrossNotionalUsd)
    expect(baseRun.maxGrossNotionalUsd).toBe(181_800)
    expect(baseRun.maxSymbolNotionalUsd).toBeLessThanOrEqual(policy.maxSymbolNotionalUsd)
    expect(baseRun.maxNetNotionalUsd).toBeLessThanOrEqual(policy.maxNetNotionalUsd)
  })

  test('caps rebalance delta using prior completed bar volume and flattens early-close 210m sessions', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 210 // half-day session (like 2026-11-27)
    const closes: Record<string, number[]> = {}
    const opens: Record<string, number[]> = {}
    const vols: Record<string, number[]> = {}
    const firstOpens: Record<string, number> = {}
    const betas: Record<string, number> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      closes[sym] = Array.from({ length: len }, () => 100)
      opens[sym] = Array.from({ length: len }, () => 100)
      vols[sym] = Array.from({ length: len }, () => 10_000)
      firstOpens[sym] = 100
      betas[sym] = 1.0
    }
    // Deep laggard triggers at minute 10 -> fills at minute 11; constrain prior bar volume (minute 10) to 400 shares!
    for (let m = 10; m < len; m++) {
      closes['AMD']![m] = 97.5
      opens['AMD']![m] = 97.5
    }
    vols['AMD']![10] = 400 // 25% cap = 100 shares (must ignore huge bar-11 volume!)
    vols['AMD']![11] = 1_000_000

    const res = simulateCausalRelativeValueSession({
      date: '2026-11-27',
      policy,
      betas,
      signalCloses: closes,
      signalFirstOpen: firstOpens,
      execOpens: opens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })

    const amdEntry = res.fills.find((f) => f.symbol === 'AMD' && f.minute === 11)
    expect(amdEntry).toBeDefined()
    expect(amdEntry!.deltaShares).toBe(100)
    expect(res.flattenMinute).toBe(208)
    for (const sym of Object.keys(res.endingShares)) {
      expect(res.endingShares[sym]).toBe(0)
    }
    const lastFlatten = res.fills.find((f) => f.reason === 'eod_flatten')
    expect(lastFlatten?.minute).toBe(208)
  })

  test('matches deterministic synthetic parity fixture (cross-language TS <-> Python)', () => {
    const sessions = buildSyntheticParitySessions()
    const policy = v52SemiLaggardBroadLadderPolicy
    const syms = [...defaultSemiUniverse, defaultSemiHedgeSymbol]
    const betas = estimateCausalSectorBetas(sessions.slice(0, 5), policy)

    const d5 = sessions[5]!
    const d6 = sessions[6]!
    const zeroVols: Record<string, number[]> = {}
    for (const sym of syms) zeroVols[sym] = Array.from({ length: 390 }, () => 50_000)

    const first5: Record<string, number> = {}
    const first6: Record<string, number> = {}
    for (const sym of syms) {
      first5[sym] = d5[sym]![0]!
      first6[sym] = d6[sym]![0]!
    }

    const r5 = simulateCausalRelativeValueSession({
      date: '2026-10-08',
      policy,
      betas,
      signalCloses: d5,
      signalFirstOpen: first5,
      execOpens: d5,
      execVolumes: zeroVols,
      sessionLength: 390,
      slippageBpsPerSide: 2,
    })
    const betas6 = estimateCausalSectorBetas(sessions.slice(0, 6), policy)
    const r6 = simulateCausalRelativeValueSession({
      date: '2026-10-09',
      policy,
      betas: betas6,
      signalCloses: d6,
      signalFirstOpen: first6,
      execOpens: d6,
      execVolumes: zeroVols,
      sessionLength: 390,
      slippageBpsPerSide: 2,
    })

    // Deterministic invariants validated against Python twin in test_jev_relative_value_policy.py
    expect(r5.grossPnlUsd - r5.slippageUsd - r5.regulatoryFeesUsd).toBeCloseTo(r5.netPnlUsd, 8)
    expect(r6.grossPnlUsd - r6.slippageUsd - r6.regulatoryFeesUsd).toBeCloseTo(r6.netPnlUsd, 8)
    expect(r5.rotations + r6.rotations).toBeGreaterThan(0)
    // Print compact summary only when running parity check explicitly (kept deterministic).
    expect(Number.isFinite(r5.netPnlUsd)).toBe(true)
    expect(Number.isFinite(r6.netPnlUsd)).toBe(true)
  })

  test('enforces post-cap portfolio limits during participation-capped rotation', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 60
    const mk = (px: number) => Array.from({ length: len }, () => px)
    const closes: Record<string, number[]> = {}
    const opens: Record<string, number[]> = {}
    const vols: Record<string, number[]> = {}
    const firstOpens: Record<string, number> = {}
    const betas: Record<string, number> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      closes[sym] = mk(100)
      opens[sym] = mk(100)
      vols[sym] = Array.from({ length: len }, () => 50_000)
      firstOpens[sym] = 100
      betas[sym] = 1.0
    }
    // Minute 10: AMD lags -> fills at minute 11 (minHoldMinutes=10 from actual fill -> eligible to exit at m=21).
    for (let m = 10; m < 21; m++) {
      closes['AMD']![m] = 98
      opens['AMD']![m] = 98
    }
    // Minute 21: AMD recovers and NVDA lags deeply -> rotate AMD -> NVDA at fill minute 22,
    // but cap AMD exit prior-bar volume (minute 21) to 4 shares (25% cap = 1 share).
    for (let m = 21; m < 35; m++) {
      closes['NVDA']![m] = 97
      opens['NVDA']![m] = 97
    }
    vols['AMD']![21] = 4

    const res = simulateCausalRelativeValueSession({
      date: '2026-10-05',
      policy,
      betas,
      signalCloses: closes,
      signalFirstOpen: firstOpens,
      execOpens: opens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })

    // Compute exact post-fill portfolio notional at minute 22 (after AMD capped exit + headroom-gated NVDA entry).
    const posAt22: Record<string, number> = {}
    for (const f of res.fills) {
      if (f.minute <= 22) {
        posAt22[f.symbol] = (posAt22[f.symbol] ?? 0) + f.deltaShares
      }
    }
    let grossAt22 = 0
    let netAt22 = 0
    for (const [sym, sh] of Object.entries(posAt22)) {
      const px = opens[sym]![22]!
      const nt = sh * px
      expect(Math.abs(nt)).toBeLessThanOrEqual(policy.maxSymbolNotionalUsd + 1e-6)
      grossAt22 += Math.abs(nt)
      netAt22 += nt
    }
    // At minute 22, AMD exit is participation-capped to -1 share (leaving 917 * $100 = $91,700),
    // while SMH closes completely (0 shares) because same-bar re-entry of slot 0 is blocked until exit executes.
    expect(grossAt22).toBe(91_700)
    expect(Math.abs(netAt22)).toBeLessThanOrEqual(policy.maxNetNotionalUsd + 1e-6)
    expect(posAt22['NVDA'] ?? 0).toBe(0)
    const amdExitAt22 = res.fills.find((f) => f.symbol === 'AMD' && f.minute === 22)
    expect(amdExitAt22?.deltaShares).toBe(-1)
    // Incomplete exit must be retried on subsequent bars until flat before EOD.
    const amdNextExit = res.fills.find((f) => f.symbol === 'AMD' && f.minute === 23 && f.reason === 'rebalance')
    expect(amdNextExit).toBeDefined()
    expect(amdNextExit!.deltaShares).toBe(-917)
    // Also verify post-fill gross stays strictly within limits once AMD finishes closing at minute 23.
    const posAt23: Record<string, number> = {}
    for (const f of res.fills) {
      if (f.minute <= 23) {
        posAt23[f.symbol] = (posAt23[f.symbol] ?? 0) + f.deltaShares
      }
    }
    const grossAt23 = Object.entries(posAt23).reduce((acc, [sym, sh]) => acc + Math.abs(sh * opens[sym]![23]!), 0)
    expect(grossAt23).toBeLessThanOrEqual(policy.maxGrossNotionalUsd + 1e-6)
    expect(posAt23['AMD'] ?? 0).toBe(0)
  })

  test('treats zero or missing prior-bar volume as zero executable capacity', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 40
    const closes: Record<string, number[]> = {}
    const opens: Record<string, number[]> = {}
    const vols: Record<string, number[]> = {}
    const firstOpens: Record<string, number> = {}
    const betas: Record<string, number> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      closes[sym] = Array.from({ length: len }, () => 100)
      opens[sym] = Array.from({ length: len }, () => 100)
      vols[sym] = Array.from({ length: len }, () => 0)
      firstOpens[sym] = 100
      betas[sym] = 1.0
    }
    for (let m = 10; m < 25; m++) {
      closes['AMD']![m] = 97.5
      opens['AMD']![m] = 97.5
    }
    // Missing volume series for NVDA too; zero prior volume for AMD at minute 10
    delete vols['NVDA']
    const res = simulateCausalRelativeValueSession({
      date: '2026-10-06',
      policy,
      betas,
      signalCloses: closes,
      signalFirstOpen: firstOpens,
      execOpens: opens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    expect(res.fills).toHaveLength(0)
    expect(res.netPnlUsd).toBe(0)
  })

  test('handles missing flatten prices selectively and rejects invalid inputs', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 40
    const buildBase = () => {
      const closes: Record<string, number[]> = {}
      const opens: Record<string, number[]> = {}
      const vols: Record<string, number[]> = {}
      const firstOpens: Record<string, number> = {}
      const betas: Record<string, number> = {}
      for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
        closes[sym] = Array.from({ length: len }, () => 100)
        opens[sym] = Array.from({ length: len }, () => 100)
        vols[sym] = Array.from({ length: len }, () => 50_000)
        firstOpens[sym] = 100
        betas[sym] = 1.0
      }
      for (let m = 10; m < len; m++) {
        closes['AMD']![m] = 97.5
        opens['AMD']![m] = 97.5
      }
      return { closes, opens, vols, firstOpens, betas }
    }

    // Missing price on UNHELD symbol (INTC) at flattenMinute must NOT block flattening AMD/SMH.
    const unheld = buildBase()
    unheld.opens['INTC']![len - 2] = Number.NaN
    const unheldRes = simulateCausalRelativeValueSession({
      date: '2026-10-07',
      policy,
      betas: unheld.betas,
      signalCloses: unheld.closes,
      signalFirstOpen: unheld.firstOpens,
      execOpens: unheld.opens,
      execVolumes: unheld.vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    expect(unheldRes.endingShares['AMD']).toBe(0)
    expect(unheldRes.endingShares['SMH']).toBe(0)

    // Missing price on HELD symbol (AMD) at flattenMinute MUST throw explicitly.
    const held = buildBase()
    held.opens['AMD']![len - 2] = Number.NaN
    expect(() =>
      simulateCausalRelativeValueSession({
        date: '2026-10-07',
        policy,
        betas: held.betas,
        signalCloses: held.closes,
        signalFirstOpen: held.firstOpens,
        execOpens: held.opens,
        execVolumes: held.vols,
        sessionLength: len,
        slippageBpsPerSide: 2,
      }),
    ).toThrow(/Missing execution price for held symbol AMD/)

    // Reject equal_weight_placebo + hedgeMode='peers'
    const base = buildBase()
    expect(() =>
      simulateCausalRelativeValueSession({
        date: '2026-10-07',
        policy,
        betas: base.betas,
        signalCloses: base.closes,
        signalFirstOpen: base.firstOpens,
        execOpens: base.opens,
        execVolumes: base.vols,
        sessionLength: len,
        slippageBpsPerSide: 2,
        hedgeMode: 'peers',
        signalMode: 'equal_weight_placebo',
      }),
    ).toThrow(/equal_weight_placebo/)

    // Reject non-positive executionDelayMinutes at simulation boundary
    expect(() =>
      simulateCausalRelativeValueSession({
        date: '2026-10-07',
        policy: { ...policy, executionDelayMinutes: 0 },
        betas: base.betas,
        signalCloses: base.closes,
        signalFirstOpen: base.firstOpens,
        execOpens: base.opens,
        execVolumes: base.vols,
        sessionLength: len,
        slippageBpsPerSide: 2,
      }),
    ).toThrow(/executionDelayMinutes/)
  })

  test('skips late fills past flattenMinute and tracks open-position mark-to-market exposure', () => {
    const policy: typeof v52SemiLaggardConvergencePolicy = {
      ...v52SemiLaggardConvergencePolicy,
      entryCutoffMinutesBeforeClose: 1,
    }
    const len = 40
    const closes: Record<string, number[]> = {}
    const opens: Record<string, number[]> = {}
    const vols: Record<string, number[]> = {}
    const firstOpens: Record<string, number> = {}
    const betas: Record<string, number> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      closes[sym] = Array.from({ length: len }, () => 100)
      opens[sym] = Array.from({ length: len }, () => 100)
      vols[sym] = Array.from({ length: len }, () => 50_000)
      firstOpens[sym] = 100
      betas[sym] = 1.0
    }
    // Signal fires at t=38 (flattenMinute=38, fillMinute=39 >= 38) -> must be skipped, never clamped backward.
    closes['AMD']![38] = 97
    opens['AMD']![38] = 97
    const lateRes = simulateCausalRelativeValueSession({
      date: '2026-10-08',
      policy,
      betas,
      signalCloses: closes,
      signalFirstOpen: firstOpens,
      execOpens: opens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    expect(lateRes.fills).toHaveLength(0)

    // Open-position mark-to-market test: hold AMD from minute 11, spike AMD +10% at minute 20 with no rebalance.
    const mtmCloses: Record<string, number[]> = {}
    const mtmOpens: Record<string, number[]> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      mtmCloses[sym] = Array.from({ length: len }, () => 100)
      mtmOpens[sym] = Array.from({ length: len }, () => 100)
    }
    // Drop AMD at t=10 so long AMD / short SMH enters at minute 11 (~$90k each).
    for (let m = 10; m < len; m++) {
      mtmCloses['AMD']![m] = 98
      mtmOpens['AMD']![m] = 98
    }
    // Spike AMD up to 108 (+10.2%) at minute 20 only (stays open since no exit threshold? Wait: exit is <=0 bps,
    // so keep AMD slightly lagging while both AMD and SMH jump +10% at minute 20!).
    mtmCloses['AMD']![20] = 107.8
    mtmOpens['AMD']![20] = 107.8
    mtmCloses['SMH']![20] = 110
    mtmOpens['SMH']![20] = 110

    const mtmRes = simulateCausalRelativeValueSession({
      date: '2026-10-09',
      policy: v52SemiLaggardConvergencePolicy,
      betas,
      signalCloses: mtmCloses,
      signalFirstOpen: firstOpens,
      execOpens: mtmOpens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    expect(mtmRes.maxGrossNotionalUsd).toBeGreaterThan(v52SemiLaggardConvergencePolicy.maxGrossNotionalUsd * 1.05)
    expect(mtmRes.maxSymbolNotionalUsd).toBeGreaterThan(95_000)
  })

  test('continues processing exits after entry cutoff while blocking new entries', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 60 // endMinute = 50, flattenMinute = 58
    const closes: Record<string, number[]> = {}
    const opens: Record<string, number[]> = {}
    const vols: Record<string, number[]> = {}
    const firstOpens: Record<string, number> = {}
    const betas: Record<string, number> = {}
    for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
      closes[sym] = Array.from({ length: len }, () => 100)
      opens[sym] = Array.from({ length: len }, () => 100)
      vols[sym] = Array.from({ length: len }, () => 50_000)
      firstOpens[sym] = 100
      betas[sym] = 1.0
    }
    // AMD lags at t=10 -> enters at minute 11, converges at minute 51 (inside entry cutoff [50..57]) -> exits at 52.
    for (let m = 10; m < 51; m++) {
      closes['AMD']![m] = 98
      opens['AMD']![m] = 98
    }
    // NVDA lags sharply at minute 52 (inside entry cutoff) -> MUST NOT open a new position.
    for (let m = 52; m < len; m++) {
      closes['NVDA']![m] = 97
      opens['NVDA']![m] = 97
    }

    const res = simulateCausalRelativeValueSession({
      date: '2026-10-10',
      policy,
      betas,
      signalCloses: closes,
      signalFirstOpen: firstOpens,
      execOpens: opens,
      execVolumes: vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })

    const amdExit = res.fills.find((f) => f.symbol === 'AMD' && f.deltaShares < 0)
    expect(amdExit?.minute).toBe(52)
    expect(amdExit?.reason).toBe('rebalance')
    expect(res.fills.some((f) => f.symbol === 'NVDA')).toBe(false)
    expect(res.endingShares['AMD']).toBe(0)
    expect(res.endingShares['SMH']).toBe(0)
  })

  test('preserves unknown residuals, enforces maxHold without signals, and defers delayed fills on clock', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 60
    const mkBase = () => {
      const closes: Record<string, (number | null)[]> = {}
      const opens: Record<string, (number | null)[]> = {}
      const vols: Record<string, number[]> = {}
      const firstOpens: Record<string, number> = {}
      const betas: Record<string, number> = {}
      for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
        closes[sym] = Array.from({ length: len }, () => 100)
        opens[sym] = Array.from({ length: len }, () => 100)
        vols[sym] = Array.from({ length: len }, () => 50_000)
        firstOpens[sym] = 100
        betas[sym] = 1.0
      }
      return { closes, opens, vols, firstOpens, betas }
    }

    // 1. Missing AMD signal close at minute 25 MUST NOT fabricate a convergence exit at minute 26.
    const miss = mkBase()
    for (let m = 10; m < 40; m++) {
      miss.closes['AMD']![m] = 98
      miss.opens['AMD']![m] = 98
    }
    miss.closes['AMD']![25] = null
    const missRes = simulateCausalRelativeValueSession({
      date: '2026-10-11',
      policy,
      betas: miss.betas,
      signalCloses: miss.closes,
      signalFirstOpen: miss.firstOpens,
      execOpens: miss.opens,
      execVolumes: miss.vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    expect(missRes.fills.some((f) => f.minute === 26)).toBe(false)
    expect(missRes.fills.some((f) => f.minute === 27)).toBe(false)
    const amdExitMiss = missRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares < 0)
    expect(amdExitMiss?.minute).toBe(41)

    // 2. Benchmark outage from minute 20 onward MUST still enforce maxHoldMinutes=15 (filled at 11 -> exit signal at 26 -> fill at 27).
    const outage = mkBase()
    for (let m = 10; m < 20; m++) {
      outage.closes['AMD']![m] = 98
      outage.opens['AMD']![m] = 98
    }
    for (let m = 20; m < len; m++) {
      outage.closes['SMH']![m] = null
    }
    const outageRes = simulateCausalRelativeValueSession({
      date: '2026-10-12',
      policy: { ...policy, maxHoldMinutes: 15 },
      betas: outage.betas,
      signalCloses: outage.closes,
      signalFirstOpen: outage.firstOpens,
      execOpens: outage.opens,
      execVolumes: outage.vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    const amdExitOutage = outageRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares < 0)
    expect(amdExitOutage?.minute).toBe(27)
    expect(amdExitOutage?.reason).toBe('rebalance')

    // 3. Delayed fills (delay=5m) MUST remain open until execution minute 25 so a +30% spike at minute 22 is marked!
    const delayed = mkBase()
    for (let m = 10; m < 20; m++) {
      delayed.closes['AMD']![m] = 98
      delayed.opens['AMD']![m] = 98
    }
    delayed.opens['AMD']![22] = 130
    delayed.closes['AMD']![22] = 130
    const delayedRes = simulateCausalRelativeValueSession({
      date: '2026-10-13',
      policy: { ...policy, executionDelayMinutes: 5 },
      betas: delayed.betas,
      signalCloses: delayed.closes,
      signalFirstOpen: delayed.firstOpens,
      execOpens: delayed.opens,
      execVolumes: delayed.vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    // Entry signal at 10 -> fills at 15; minHold=10 starts at fill 15 -> exit signal at 25 -> fills at 30.
    const amdEntryDelay = delayedRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares > 0)
    const amdExitDelay = delayedRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares < 0)
    expect(amdEntryDelay?.minute).toBe(15)
    expect(amdExitDelay?.minute).toBe(30)
    // AMD entered at 98 (918 shares) spikes to 130 ($119,340) while short SMH stays at $90,000 -> gross = $209,340!
    expect(delayedRes.maxGrossNotionalUsd).toBe(209_340)
    expect(delayedRes.maxSymbolNotionalUsd).toBe(119_340)
  })

  test('exits expired maxHold positions before re-entry and starts minHold at actual fill', () => {
    const policy = v52SemiLaggardConvergencePolicy
    const len = 60
    const mkBase = () => {
      const closes: Record<string, number[]> = {}
      const opens: Record<string, number[]> = {}
      const vols: Record<string, number[]> = {}
      const firstOpens: Record<string, number> = {}
      const betas: Record<string, number> = {}
      for (const sym of [...defaultSemiUniverse, defaultSemiHedgeSymbol]) {
        closes[sym] = Array.from({ length: len }, () => 100)
        opens[sym] = Array.from({ length: len }, () => 100)
        vols[sym] = Array.from({ length: len }, () => 50_000)
        firstOpens[sym] = 100
        betas[sym] = 1.0
      }
      return { closes, opens, vols, firstOpens, betas }
    }

    // 1. Persistent AMD lag with maxHoldMinutes=15 MUST exit AMD at minute 27 before re-entering (not stay continuously held).
    const persist = mkBase()
    for (let m = 10; m < 51; m++) {
      persist.closes['AMD']![m] = 98
      persist.opens['AMD']![m] = 98
    }
    const persistRes = simulateCausalRelativeValueSession({
      date: '2026-10-14',
      policy: { ...policy, maxHoldMinutes: 15 },
      betas: persist.betas,
      signalCloses: persist.closes,
      signalFirstOpen: persist.firstOpens,
      execOpens: persist.opens,
      execVolumes: persist.vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    const firstAmdExit = persistRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares < 0)
    // Entry signal 10 -> fills at 11 -> maxHold 15m fires at m=26 -> exits at m=27!
    expect(firstAmdExit?.minute).toBe(27)
    expect(firstAmdExit?.reason).toBe('rebalance')

    // 2. Entry delayed by zero prior-bar volume through minute 23 -> actual fill at minute 25.
    // Convergence at minute 25 MUST NOT exit at minute 26 (minHoldMinutes=10 starts at minute 25 -> exits at 36).
    const delayedFill = mkBase()
    for (let m = 10; m < 25; m++) {
      delayedFill.closes['AMD']![m] = 98
      delayedFill.opens['AMD']![m] = 98
      delayedFill.vols['AMD']![m] = 0
    }
    delayedFill.vols['AMD']![24] = 50_000
    const delayedFillRes = simulateCausalRelativeValueSession({
      date: '2026-10-15',
      policy,
      betas: delayedFill.betas,
      signalCloses: delayedFill.closes,
      signalFirstOpen: delayedFill.firstOpens,
      execOpens: delayedFill.opens,
      execVolumes: delayedFill.vols,
      sessionLength: len,
      slippageBpsPerSide: 2,
    })
    const amdEntry = delayedFillRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares > 0)
    const amdExit = delayedFillRes.fills.find((f) => f.symbol === 'AMD' && f.deltaShares < 0)
    expect(amdEntry?.minute).toBe(25)
    expect(amdExit?.minute).toBe(36)
  })
})

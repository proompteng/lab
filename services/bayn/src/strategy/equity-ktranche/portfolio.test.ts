import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { defaultCompoundingPolicy } from '../../compounding/kernel'
import { defaultMetaScoreUpdateConfig } from '../../compounding/meta-allocator'
import {
  evaluateShadowCompoundingStep,
  initializeShadowCompounding,
  ShadowSleeveLifecycle,
} from '../../compounding/shadow-advisor'
import {
  decodeEquityKTranchePolicy,
  defaultEquityKTranchePolicy,
  equityKTranchePolicySchemaVersion,
  EquityKTrancheProfile,
  equityKTrancheSectorColumns,
  equityKTrancheUniverse,
  makeEquityKTrancheShadowSleeveConfig,
} from './policy'
import {
  buildNeutralBasis,
  diagonalRiskShare,
  type EquityKTrancheMarketContext,
  makeEquityKTrancheStrategy,
  projectDiagonalConcentration,
  standardizeCrossSection,
} from './portfolio'

const intradayAndCarryEtfs = ['QQQ', 'SMH', 'SPY', 'SHY', 'TLT', 'GLD'] as const

const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

const makeSyntheticMarket = (
  seed: number,
  options?: { readonly spikeIndex?: number; readonly missingIndex?: number },
) => {
  const rng = seeded(seed)
  const n = equityKTrancheUniverse.length
  const available = Array.from({ length: n }, (_, i) => i !== options?.missingIndex)
  const spyBeta = Array.from({ length: n }, () => 0.6 + 0.9 * rng())
  const diagonalVol = Array.from({ length: n }, () => 0.16 + 0.22 * rng())
  const returnHistory = Array.from({ length: 63 }, () =>
    Array.from({ length: n }, (_, i) => {
      const vol = (diagonalVol[i] ?? 0.2) / Math.sqrt(252)
      return (rng() - 0.5) * 2.5 * vol
    }),
  )
  const makeSeeds = (baseOffset: number) =>
    Array.from({ length: 5 }, (_, s) =>
      Array.from({ length: n }, (_, i) => {
        if (options?.spikeIndex !== undefined && i === options.spikeIndex) return 45.0
        return Math.sin((i + 1) * (s + 1) + baseOffset) + (rng() - 0.5) * 0.4
      }),
    )
  const xbrlQualityScores = Array.from({ length: n }, (_, i) => (i % 19 === 0 ? Number.NaN : (rng() - 0.5) * 2.0))
  const market: EquityKTrancheMarketContext = {
    sessionDate: '2023-12-29',
    symbols: [...equityKTrancheUniverse],
    residualSeedScores: makeSeeds(1),
    tugSeedScores: makeSeeds(7),
    xbrlQualityScores,
    priorSamePhaseTranches: [],
    risk: {
      available,
      spyBeta,
      returnHistory,
      diagonalVol,
    },
  }
  return market
}

describe('ALPHA-50 equity-ktranche production shadow sleeve', () => {
  test('decodes deterministic policy hash, rejects excess properties, and is zero-crypto + disjoint from ETFs', () => {
    const first = Result.getOrThrow(defaultEquityKTranchePolicy())
    const second = Result.getOrThrow(
      decodeEquityKTranchePolicy({
        schema: equityKTranchePolicySchemaVersion,
        profile: EquityKTrancheProfile.ResTugXbrlK4,
      }),
    )
    expect(first.hash).toBe(second.hash)
    expect(first.universe).toHaveLength(138)
    expect(first.parameters.authority).toBe('OBSERVE')
    expect(first.parameters.zeroCrypto).toBe(true)
    expect(first.parameters.sealedHoldoutLooks).toBe(0)
    expect(first.parameters.cadenceSessions).toBe(10)
    expect(first.parameters.trancheDepth).toBe(4)
    expect(first.parameters.repairLimit).toBe(0.098)
    expect(first.parameters.repairSteps).toBe(32)

    // Strict schema rejects unknown properties or unrecognized profiles.
    expect(
      Result.isFailure(
        decodeEquityKTranchePolicy({
          schema: equityKTranchePolicySchemaVersion,
          profile: EquityKTrancheProfile.ResTugXbrlK4,
          extra: true,
        }),
      ),
    ).toBe(true)

    // Every registered SP100 symbol is strictly disjoint from intraday/carry ETFs and contains no crypto pairs.
    const etfs = new Set<string>(intradayAndCarryEtfs)
    for (const symbol of first.universe) {
      expect(etfs.has(symbol)).toBe(false)
      expect(symbol).not.toContain('BTC')
      expect(symbol).not.toContain('ETH')
      expect(symbol).not.toContain('/')
    }
    expect(equityKTrancheSectorColumns.reduce((sum, cols) => sum + cols.length, 0)).toBe(138)
  })

  test('produces exact 11-GICS sector+beta neutral, unit-gross, diagonal-risk-capped K4 books', () => {
    const policy = Result.getOrThrow(defaultEquityKTranchePolicy())
    const strategy = makeEquityKTrancheStrategy(policy)
    expect(strategy.holdingPeriod).toBe('MULTI_SESSION')

    const priorTranches: (readonly number[])[] = []
    let latestAuditGross = 0
    for (let step = 0; step < 5; step += 1) {
      const market = makeSyntheticMarket(42 + step * 17, { missingIndex: 99 })
      const decision = Result.getOrThrow(
        strategy.decide({
          market: { ...market, priorSamePhaseTranches: [...priorTranches] },
        }),
      )
      expect(decision.authority).toBe('OBSERVE')
      expect(decision.policyHash).toBe(policy.hash)
      expect(decision.weights[99]).toBe(0)
      expect(decision.audit.trancheCount).toBe(Math.min(step + 1, 4))
      expect(decision.audit.gross).toBeLessThanOrEqual(1.0 + 1e-9)
      expect(decision.audit.gross).toBeGreaterThan(0.99)
      expect(decision.audit.forecastVol).toBeLessThanOrEqual(0.1 + 1e-9)
      expect(decision.audit.maxDiagonalShare).toBeLessThanOrEqual(0.1 + 1e-9)
      expect(decision.audit.dollarResidual).toBeLessThan(1e-12)
      expect(decision.audit.sectorBetaResidual).toBeLessThan(1e-12)

      // Independent sector-by-sector neutrality verification.
      for (const sectorIndices of equityKTrancheSectorColumns) {
        let sectorSum = 0
        for (const idx of sectorIndices) sectorSum += decision.weights[idx] ?? 0
        expect(Math.abs(sectorSum)).toBeLessThan(1e-12)
      }
      // Independent SPY beta neutrality verification.
      let betaExposure = 0
      for (let i = 0; i < decision.weights.length; i += 1) {
        betaExposure += (decision.weights[i] ?? 0) * (market.risk.spyBeta[i] ?? 0)
      }
      expect(Math.abs(betaExposure)).toBeLessThan(1e-12)

      priorTranches.push(decision.currentTranche)
      latestAuditGross = decision.audit.gross
    }
    expect(latestAuditGross).toBeGreaterThan(0.99)
  })

  test('alternating diagonal concentration repair caps single-name variance share under extreme score spike', () => {
    const policy = Result.getOrThrow(defaultEquityKTranchePolicy())
    const strategy = makeEquityKTrancheStrategy(policy)
    const market = makeSyntheticMarket(901, { spikeIndex: 0 })
    const decision = Result.getOrThrow(strategy.decide({ market }))

    expect(decision.audit.maxDiagonalShare).toBeLessThanOrEqual(0.1 + 1e-9)
    expect(diagonalRiskShare(decision.weights, market.risk.diagonalVol)).toBeLessThanOrEqual(0.1 + 1e-9)
    expect(decision.audit.dollarResidual).toBeLessThan(1e-12)
    expect(decision.audit.sectorBetaResidual).toBeLessThan(1e-12)

    // Direct cone projection invariant on concentrated risk units.
    const cone = projectDiagonalConcentration(
      [10, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      Array<boolean>(12).fill(true),
      0.098,
    )
    expect(diagonalRiskShare(cone, Array<number>(12).fill(1))).toBeLessThanOrEqual(0.098 + 1e-12)
    expect(standardizeCrossSection([1, 2, 3], [true, true, true]).reduce((a, b) => a + b, 0)).toBeCloseTo(0, 12)
    expect(buildNeutralBasis(market.risk.available, market.risk.spyBeta).length).toBe(12)
  })

  test('excluded NaN risk estimates cannot poison diagonal risk checks and match registered ALPHA-50 repair parity', () => {
    const policy = Result.getOrThrow(defaultEquityKTranchePolicy())
    const strategy = makeEquityKTrancheStrategy(policy)
    const base = makeSyntheticMarket(42, { spikeIndex: 0, missingIndex: 99 })
    const diagonalVol = [...base.risk.diagonalVol]
    const spyBeta = [...base.risk.spyBeta]
    diagonalVol[99] = Number.NaN
    spyBeta[99] = Number.NaN

    const decision = Result.getOrThrow(
      strategy.decide({
        market: {
          ...base,
          risk: {
            ...base.risk,
            diagonalVol,
            spyBeta,
          },
        },
      }),
    )

    expect(decision.weights[99]).toBe(0)
    expect(decision.audit.maxDiagonalShare).toBeLessThanOrEqual(0.1 + 1e-9)
    expect(diagonalRiskShare(decision.weights, diagonalVol, base.risk.available)).toBeLessThanOrEqual(0.1 + 1e-9)
    // Exact float64 parity (< 1e-12) against Python ALPHA-50 (inner_share=0.098, max_iterations=32).
    expect(decision.weights[0]).toBeCloseTo(0.05917922729956836, 12)
    expect(decision.weights[1]).toBeCloseTo(0.015559665726418087, 12)
    expect(decision.audit.maxDiagonalShare).toBeCloseTo(0.09880616218108934, 12)

    // Non-finite volatility on a non-zero weight must fail closed as Infinity rather than zero.
    expect(diagonalRiskShare([0.5, -0.5], [Number.NaN, 0.2], [true, true])).toBe(Number.POSITIVE_INFINITY)
    expect(diagonalRiskShare([0.5, -0.5], [0, 0.2], [true, true])).toBe(Number.POSITIVE_INFINITY)
  })

  test('fails closed on crypto/foreign symbol injection, bad seed counts, or non-finite risk inputs', () => {
    const policy = Result.getOrThrow(defaultEquityKTranchePolicy())
    const strategy = makeEquityKTrancheStrategy(policy)

    const badSymbolMarket = makeSyntheticMarket(7)
    const injectedSymbols = [...badSymbolMarket.symbols]
    injectedSymbols[0] = 'BTC/USD'
    expect(Result.isFailure(strategy.decide({ market: { ...badSymbolMarket, symbols: injectedSymbols } }))).toBe(true)

    const badSeedsMarket = makeSyntheticMarket(7)
    expect(
      Result.isFailure(
        strategy.decide({
          market: { ...badSeedsMarket, residualSeedScores: badSeedsMarket.residualSeedScores.slice(0, 4) },
        }),
      ),
    ).toBe(true)

    const badVolMarket = makeSyntheticMarket(7)
    const badDiagonal = [...badVolMarket.risk.diagonalVol]
    badDiagonal[3] = 0
    expect(
      Result.isFailure(
        strategy.decide({ market: { ...badVolMarket, risk: { ...badVolMarket.risk, diagonalVol: badDiagonal } } }),
      ),
    ).toBe(true)
  })

  test('integrates cleanly alongside B0 + Intraday B1 under MetaAllocator shadow compounding with positive lift', () => {
    const baseSleeves = [
      {
        sleeveId: 'B0',
        manifestGen: 0,
        ownedSymbols: ['SPY'],
        initialScoreMicros: '2000000',
        maxWeightMicros: '250000',
      },
      {
        sleeveId: 'Intraday B1',
        manifestGen: 0,
        ownedSymbols: ['SMH'],
        initialScoreMicros: '1000000',
        maxWeightMicros: '650000',
      },
    ]
    const alpha50Sleeve = makeEquityKTrancheShadowSleeveConfig()
    const baseConfig = {
      initialWealthMicros: '100000000000',
      initialPeakMicros: '100000000000',
      maxDrawdownMicros: defaultCompoundingPolicy.maxDrawdownMicros,
      maxStepLossMicros: defaultCompoundingPolicy.maxStepLossMicros,
      maxLeverageMicros: '1000000',
      maxStepCostMicros: '1000000',
      aggregateExperimentCapMicros: '50000',
      shadowMicroCapMicros: '25000',
      floorScoreMicros: defaultMetaScoreUpdateConfig.floorScoreMicros,
      learningRateMicros: defaultMetaScoreUpdateConfig.learningRateMicros,
      decay: { returnBoundMicros: '50000', betMicros: '10000000', thresholdMultiplier: '2' },
    }

    let control = Result.getOrThrow(initializeShadowCompounding({ ...baseConfig, sleeves: baseSleeves }))
    let treatment = Result.getOrThrow(
      initializeShadowCompounding({ ...baseConfig, sleeves: [...baseSleeves, alpha50Sleeve] }),
    )

    const sessions = ['2023-12-18', '2023-12-19', '2023-12-20', '2023-12-21', '2023-12-22'] as const
    for (let idx = 0; idx < sessions.length; idx += 1) {
      const sessionDate = sessions[idx] ?? '2023-12-18'
      const baseActions =
        idx === 0
          ? (['B0', 'Intraday B1'] as const).flatMap((sleeveId) => [
              { _tag: 'ApplyEvidence' as const, sleeveId, evidenceGen: 0 },
              { _tag: 'QualifyPaper' as const, sleeveId },
              { _tag: 'PromoteShadow' as const, sleeveId, killEpoch: 0 },
            ])
          : []
      const baseObservations = [
        { sleeveId: 'B0', returnMicros: '400', decayDiffMicros: '400', manifestGen: 0, hasPendingExposure: false },
        {
          sleeveId: 'Intraday B1',
          returnMicros: idx % 2 === 0 ? '300' : '-200',
          decayDiffMicros: idx % 2 === 0 ? '300' : '-200',
          manifestGen: 0,
          hasPendingExposure: false,
        },
      ]
      const ctrlStep = Result.getOrThrow(
        evaluateShadowCompoundingStep(control, {
          sessionDate,
          actions: baseActions,
          marketAvailable: true,
          carryReturnMicros: '100',
          realizedCostMicros: '1000000',
          observations: baseObservations,
        }),
      )
      control = ctrlStep.state

      const trtStep = Result.getOrThrow(
        evaluateShadowCompoundingStep(treatment, {
          sessionDate,
          actions:
            idx === 0
              ? [...baseActions, { _tag: 'AuthorizeMicroExperiment' as const, sleeveId: 'ALPHA-50', killEpoch: 0 }]
              : [],
          marketAvailable: true,
          carryReturnMicros: '100',
          realizedCostMicros: '1000000',
          observations: [
            ...baseObservations,
            {
              sleeveId: 'ALPHA-50',
              returnMicros: '1200',
              decayDiffMicros: '1200',
              manifestGen: 0,
              hasPendingExposure: false,
            },
          ],
        }),
      )
      treatment = trtStep.state
      expect(trtStep.receipt.survivedBarrier).toBe(true)
      expect(trtStep.receipt.carrySymbol).toBe('SHY')
      const alpha50State = trtStep.receipt.sleeves.find((s) => s.sleeveId === 'ALPHA-50')
      expect(alpha50State?.lifecycle).toBe(ShadowSleeveLifecycle.AuthorizedMicro)
    }

    expect(treatment.wealthMicros).toBeGreaterThan(control.wealthMicros)
  })
})

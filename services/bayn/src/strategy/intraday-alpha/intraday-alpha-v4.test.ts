import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { shortEligibilityFixture } from '../../execution/equity-short.test-support'
import { canonicalHashV1Result } from '../../hash'
import { oppositeAlphaBandCrossed } from '../../jev/exit'
import { decodeJevProtocol, defaultJevProtocolDocument } from '../../jev/protocol'
import { reproduceTrailingBaselineAcquisition } from '../../market-data/intraday/baseline-acquisition'
import {
  buildTrailingBaseline,
  intradayAlphaTrailingBaselineSchemaVersion,
  pureEtfCheckpointMinutes,
  trailingBaselineCoversQuery,
  type IntradayAlphaTrailingBaseline,
  type PriorSessionCheckpointSummary,
  type PriorSessionDailySummary,
} from '../../market-data/intraday/trailing-baseline'
import { IsoDateSchema } from '../../schemas'
import {
  makeResearchStrategyBinding,
  ResearchStrategyEngine,
  validateResearchStrategyBinding,
} from '../../system-assessment/strategy-binding'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  TargetPlanStatus,
} from '../../target-planner'
import { OrderType, TimeInForce } from '../../execution/contracts'
import {
  decideIntradayAlphaEntry,
  IntradayAlphaDecisionReason,
  isBalancedMiddayBasket,
  makeIntradayAlphaDefinition,
} from './decision'
import { makeOwnedIntradayAlphaObservation } from './observation'
import { makeRuntimeProvenanceResult } from '../../contracts'
import { fixtureRuntime } from '../../testing/runtime-fixtures'
import {
  alphaObservationVersion,
  decodeIntradayAlphaPolicy,
  decodeIntradayAlphaV4Policy,
  intradayAlphaV4BehaviorHash,
  intradayAlphaV4CandidateSymbols,
  intradayAlphaStrategyIdentity,
  isIntradayAlphaV4Policy,
  makeIntradayAlphaTrailingBaselineQuery,
  makeIntradayAlphaV4Policy,
} from './policy'
import { IntradayAlphaPhase, IntradayAlphaSetup } from './constants'
import { allocateInverseAtrSideWeights, extractIntradayAlphaCandidates, resolveAlphaSessionContext } from './signals'
import { makeAlphaStreamingSnapshot, makeFlatAlphaPortfolio } from './test-support'
import { isIntradayAlphaTarget, isMiddayAlphaTarget } from '../runtime-decision'
import { prepareObserveStartup } from '../../observe-composition/startup'
import { nativeReplayStrategyIdentity, nativeReplayStrategyManifest } from '../../intraday-replay/native-policy'
import { JevResearchPolicy } from '../../jev/acceptance'

const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
const v4Policy = Result.getOrThrow(decodeIntradayAlphaV4Policy(makeIntradayAlphaV4Policy(protocol)))
const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-09-04')
const priorDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-09-03')
const accountId = 'alpha-v4-test-account'

const makeV4Baseline = (
  overrides?: Readonly<
    Record<
      string,
      {
        readonly prevClose?: number
        readonly prev2Close?: number
        readonly atr14Ratio?: number
        readonly avgSwingByCheckpoint?: Readonly<Record<string, number>>
      }
    >
  >,
): IntradayAlphaTrailingBaseline => ({
  schemaVersion: intradayAlphaTrailingBaselineSchemaVersion,
  sessionDate,
  lookbackSessions: 14,
  latestPriorSessionDate: priorDate,
  symbols: Object.fromEntries(
    intradayAlphaV4CandidateSymbols.map((symbol) => {
      const custom = overrides?.[symbol]
      const isNoise = symbol === 'QQQ' || symbol === 'SMH'
      const defaultPrev = symbol === 'QQQ' ? 500 : symbol === 'SMH' ? 250 : 140
      return [
        symbol,
        {
          priorSessions: 14,
          prevClose: custom?.prevClose ?? defaultPrev,
          prev2Close: custom?.prev2Close ?? defaultPrev,
          atr14Ratio: custom?.atr14Ratio ?? (symbol === 'QQQ' ? 0.015 : symbol === 'SMH' ? 0.025 : 0.04),
          ...(isNoise
            ? {
                avgSwingByCheckpoint:
                  custom?.avgSwingByCheckpoint ??
                  Object.fromEntries(
                    pureEtfCheckpointMinutes.map((cp) => [String(cp), symbol === 'QQQ' ? 0.004 : 0.006]),
                  ),
              }
            : {}),
        },
      ]
    }),
  ),
})

const makeAllShortEligible = (observedAt: string, exclude: readonly string[] = []) =>
  Object.fromEntries(
    intradayAlphaV4CandidateSymbols
      .filter((symbol) => !exclude.includes(symbol))
      .map((symbol) => [symbol, shortEligibilityFixture(accountId, symbol, observedAt)]),
  )

describe('bayn.intraday-alpha-policy.v4 (Afternoon Multi-Horizon Reversal + 1.2x Noise Area)', () => {
  test('policy schema, identity, research binding, and startup preparation validate cleanly', () => {
    expect(isIntradayAlphaV4Policy(v4Policy)).toBe(true)
    expect(v4Policy.candidateSymbols).toHaveLength(19)
    expect(v4Policy.equitySymbols).toHaveLength(17)
    expect(v4Policy.equitySymbols).not.toContain('IWM')
    expect(v4Policy.equitySymbols).not.toContain('CRDO')
    expect(v4Policy.equitySymbols).not.toContain('QQQ')
    expect(v4Policy.equitySymbols).not.toContain('SMH')
    expect(v4Policy.maximumPositions).toBe(8)
    expect(v4Policy.maximumGrossWeight).toBe(1.58)
    expect(v4Policy.maximumSymbolWeight).toBe(0.35)
    expect(v4Policy.afternoonReversion.sideGrossWeight * 2).toBeLessThanOrEqual(1)
    expect(alphaObservationVersion(v4Policy)).toBe('bayn.intraday-alpha-observation.v4')
    expect(Result.isSuccess(decodeIntradayAlphaPolicy(v4Policy))).toBe(true)

    const identity = Result.getOrThrow(intradayAlphaStrategyIdentity(v4Policy))
    expect(identity.strategy.behaviorHash).toBe(intradayAlphaV4BehaviorHash)
    expect(identity.strategy.parameterSchemaVersion).toBe('bayn.intraday-alpha-policy.v4')

    const binding = Result.getOrThrow(
      makeResearchStrategyBinding({ engine: ResearchStrategyEngine.IntradayAlphaV4, parameters: v4Policy }),
    )
    expect(Result.isSuccess(validateResearchStrategyBinding(binding))).toBe(true)
    expect(binding.protocolHash).toBe(identity.protocolHash)

    const provenance = Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...fixtureRuntime.provenance,
        strategy: identity.strategy,
      }),
    )
    const startup = prepareObserveStartup({
      accountId,
      authorityGenerationHash: 'b'.repeat(64),
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: {
        definition: makeIntradayAlphaDefinition(v4Policy),
        provenance,
      },
    })
    expect(Result.isSuccess(startup)).toBe(true)
  })

  test('buildTrailingBaseline emits strictly causal prev2Close for v4 while keeping v2 digests unchanged', () => {
    const dates = ['2026-08-26', '2026-08-27', '2026-08-28', '2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03']
    const dailyRows: PriorSessionDailySummary[] = []
    const checkpointRows: PriorSessionCheckpointSummary[] = []
    for (const [idx, date] of dates.entries()) {
      const iso = Schema.decodeUnknownSync(IsoDateSchema)(date)
      for (const symbol of ['AAPL', 'QQQ', 'SMH']) {
        const base = symbol === 'QQQ' ? 500 : symbol === 'SMH' ? 250 : 150
        const close = base + idx * 2
        dailyRows.push({ symbol, sessionDate: iso, open: base, high: close + 2, low: base - 1, close })
        if (symbol === 'QQQ' || symbol === 'SMH') {
          for (const cp of pureEtfCheckpointMinutes) {
            checkpointRows.push({ symbol, sessionDate: iso, minuteFromOpen: cp, close: base * 1.005 })
          }
        }
      }
    }

    const legacy = Result.getOrThrow(
      buildTrailingBaseline({
        sessionDate,
        symbols: ['AAPL', 'QQQ', 'SMH'],
        noiseAreaSymbols: ['QQQ', 'SMH'],
        lookbackSessions: 14,
        minimumSessions: 5,
        dailyRows,
        checkpointRows: [],
      }),
    )
    expect(legacy.symbols['AAPL']?.prev2Close).toBeUndefined()

    const query = makeIntradayAlphaTrailingBaselineQuery(v4Policy, sessionDate)
    expect(query.includePrev2Close).toBe(true)
    expect(query.checkpointMinutesFromOpen).toEqual(pureEtfCheckpointMinutes)

    const v4Baseline = Result.getOrThrow(
      buildTrailingBaseline({
        sessionDate,
        symbols: ['AAPL', 'QQQ', 'SMH'],
        noiseAreaSymbols: ['QQQ', 'SMH'],
        lookbackSessions: 14,
        minimumSessions: 5,
        checkpointMinutesFromOpen: pureEtfCheckpointMinutes,
        includePrev2Close: true,
        dailyRows,
        checkpointRows,
      }),
    )
    expect(v4Baseline.symbols['AAPL']?.prevClose).toBe(162)
    expect(v4Baseline.symbols['AAPL']?.prev2Close).toBe(160)
    expect(v4Baseline.symbols['QQQ']?.avgSwingByCheckpoint?.['240']).toBeCloseTo(0.005, 5)
    expect(
      trailingBaselineCoversQuery(
        { ...query, symbols: ['AAPL', 'QQQ', 'SMH'], noiseAreaSymbols: ['QQQ', 'SMH'] },
        v4Baseline,
      ),
    ).toBe(true)

    const acquisition = Result.getOrThrow(
      reproduceTrailingBaselineAcquisition({
        schemaVersion: 'bayn.intraday-alpha-baseline-acquisition.v1',
        query: {
          sessionDate,
          symbols: ['AAPL', 'QQQ', 'SMH'],
          noiseAreaSymbols: ['QQQ', 'SMH'],
          lookbackSessions: 14,
          minimumSessions: 5,
          checkpointMinutesFromOpen: pureEtfCheckpointMinutes,
          includePrev2Close: true,
          sourceContract: query.sourceContract,
        },
        startedAt: '2026-09-04T13:20:00.000Z',
        completedAt: '2026-09-04T13:20:01.000Z',
        inputs: {
          intradayDailyRows: dailyRows,
          checkpointRows,
          adjustedDailyFallback: null,
        },
        trailingBaseline: v4Baseline,
      }),
    )
    expect(Result.getOrThrow(canonicalHashV1Result(acquisition.trailingBaseline))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v4Baseline)),
    )
  })

  test('allocateInverseAtrSideWeights enforces exact bps sum and water-filling cap redistribution', () => {
    const weights = allocateInverseAtrSideWeights(
      [
        { symbol: 'AAPL', atr14Ratio: 0.01 }, // uncapped share would exceed 0.35 -> caps at 0.35
        { symbol: 'AMD', atr14Ratio: 0.05 },
        { symbol: 'NVDA', atr14Ratio: 0.05 },
      ],
      0.49,
      0.35,
    )
    expect(weights.get('AAPL')).toBe(0.35)
    expect(weights.get('AMD')).toBe(0.07)
    expect(weights.get('NVDA')).toBe(0.07)
    const total = [...weights.values()].reduce((sum, value) => sum + value, 0)
    expect(Math.round(total * 10_000)).toBe(4_900)
  })

  test('Sleeve 1 (QQQ+SMH 1.2x Noise Area) enters with fill-anchored protection and triggers OppositeBandExit', () => {
    const baseline = makeV4Baseline({
      QQQ: { prevClose: 500, prev2Close: 498, atr14Ratio: 0.015 },
      SMH: { prevClose: 250, prev2Close: 249, atr14Ratio: 0.025 },
    })
    // At 10:00 ET (minutesFromOpen = 30), QQQ 1.2x band = 500 * (1 + 1.2 * 0.004) = 502.40 -> +70 bp breaks out above band & VWAP!
    const { snapshot, observedAt } = makeAlphaStreamingSnapshot({
      minutesFromOpen: 30,
      policy: v4Policy,
      profiles: {
        QQQ: { basePrice: 500, endReturnBps: 70 },
        SMH: { basePrice: 250, endReturnBps: 10 },
      },
    })
    const portfolio = makeFlatAlphaPortfolio(observedAt, '93000000000', '372000000000', accountId)
    const owned = Result.getOrThrow(
      makeOwnedIntradayAlphaObservation({
        schemaVersion: 'bayn.intraday-alpha-observation.v4',
        cycleId: '1'.repeat(64),
        authorityGenerationHash: '2'.repeat(64),
        protocol,
        portfolio,
        trailingBaseline: baseline,
        equityShortEligibility: makeAllShortEligible(observedAt),
        snapshot,
      }),
    )
    const target = Result.getOrThrow(
      decideIntradayAlphaEntry(
        {
          schemaVersion: 'bayn.intraday-alpha-evidence.v2',
          observation: owned.payload,
          morningOrbTakenSymbols: [],
          middayReversionCompleted: false,
          noiseAreaTakenSymbols: [],
          catalystVetos: [],
          decidedAt: observedAt,
        },
        v4Policy,
      ),
    )
    expect(target.schemaVersion).toBe('bayn.intraday-alpha-target.v4')
    expect(isIntradayAlphaTarget(target)).toBe(true)
    expect(target.phase).toBe(IntradayAlphaPhase.NoiseAreaTrend)
    expect(target.reason).toBe(IntradayAlphaDecisionReason.SelectedNoiseArea)
    expect(target.selectedSymbols).toEqual(['QQQ'])
    const qqqPlan = target.exitPolicy.plans['QQQ']
    expect(qqqPlan?.levels.fillAnchored?.bandMultiplier).toBe(1.2)
    expect(qqqPlan?.levels.source.setup).toBe(IntradayAlphaSetup.NoiseAreaLong)

    // Verify OppositeBandExit triggers at 10:30 ET (minutesFromOpen = 60) when QQQ reverses below lower 1.2x band (497.60)
    const reverse = makeAlphaStreamingSnapshot({
      minutesFromOpen: 60,
      policy: v4Policy,
      pureEtf: true,
      profiles: {
        QQQ: { basePrice: 500, endReturnBps: -80 },
      },
    })
    expect(Result.getOrThrow(oppositeAlphaBandCrossed(reverse.snapshot, qqqPlan!))).toBe(true)
  })

  test('Sleeve 2 (13:30 Afternoon Multi-Horizon Reversal) builds balanced 3L+3S dollar-neutral basket and plans cleanly on $93k account', () => {
    const baseline = makeV4Baseline({
      // 3 deeply oversold across 1d + 2d + intraday -> should be the 3 LONGS
      WDC: { prevClose: 105, prev2Close: 108, atr14Ratio: 0.03 },
      COHR: { prevClose: 104, prev2Close: 107, atr14Ratio: 0.04 },
      MU: { prevClose: 103, prev2Close: 106, atr14Ratio: 0.05 },
      // 3 deeply overbought across 1d + 2d + intraday -> should be the 3 SHORTS
      AMD: { prevClose: 95, prev2Close: 92, atr14Ratio: 0.03 },
      LITE: { prevClose: 96, prev2Close: 93, atr14Ratio: 0.04 },
      MRVL: { prevClose: 97, prev2Close: 94, atr14Ratio: 0.05 },
    })
    const profiles = Object.fromEntries(
      intradayAlphaV4CandidateSymbols.map((symbol) => {
        if (symbol === 'WDC' || symbol === 'COHR' || symbol === 'MU')
          return [symbol, { basePrice: 100, endReturnBps: -250 }]
        if (symbol === 'AMD' || symbol === 'LITE' || symbol === 'MRVL')
          return [symbol, { basePrice: 100, endReturnBps: 250 }]
        if (symbol === 'QQQ') return [symbol, { basePrice: 500, endReturnBps: 5 }]
        if (symbol === 'SMH') return [symbol, { basePrice: 250, endReturnBps: 5 }]
        return [symbol, { basePrice: 140, endReturnBps: 0 }]
      }),
    )
    // 13:30 ET => minutesFromOpen = 240 (completedMinuteFromOpen = 239). QQQ/SMH did not break out so falls through cleanly!
    const { snapshot, observedAt } = makeAlphaStreamingSnapshot({
      minutesFromOpen: 240,
      policy: v4Policy,
      profiles,
    })
    const portfolio = makeFlatAlphaPortfolio(observedAt, '93000000000', '372000000000', accountId)
    const owned = Result.getOrThrow(
      makeOwnedIntradayAlphaObservation({
        schemaVersion: 'bayn.intraday-alpha-observation.v4',
        cycleId: '3'.repeat(64),
        authorityGenerationHash: '4'.repeat(64),
        protocol,
        portfolio,
        trailingBaseline: baseline,
        equityShortEligibility: makeAllShortEligible(observedAt),
        snapshot,
      }),
    )
    const target = Result.getOrThrow(
      decideIntradayAlphaEntry(
        {
          schemaVersion: 'bayn.intraday-alpha-evidence.v2',
          observation: owned.payload,
          morningOrbTakenSymbols: [],
          middayReversionCompleted: false,
          noiseAreaTakenSymbols: [],
          catalystVetos: [],
          decidedAt: observedAt,
        },
        v4Policy,
      ),
    )

    expect(target.schemaVersion).toBe('bayn.intraday-alpha-target.v4')
    expect(isMiddayAlphaTarget(target)).toBe(true)
    expect(target.phase).toBe(IntradayAlphaPhase.MiddayReversion)
    expect(target.reason).toBe(IntradayAlphaDecisionReason.SelectedMiddayReversion)
    expect(target.selectedSymbols).toEqual(['AMD', 'COHR', 'LITE', 'MRVL', 'MU', 'WDC'])

    const longWeightSum = ['WDC', 'COHR', 'MU'].reduce((s, sym) => s + (target.targetWeights[sym] ?? 0), 0)
    const shortWeightSum = ['AMD', 'LITE', 'MRVL'].reduce((s, sym) => s + Math.abs(target.targetWeights[sym] ?? 0), 0)
    expect(Math.round(longWeightSum * 10_000)).toBe(4_900)
    expect(Math.round(shortWeightSum * 10_000)).toBe(4_900)
    // Inverse-ATR ordering: lower ATR (WDC/AMD 0.03) gets larger weight than higher ATR (MU/MRVL 0.05)
    expect(target.targetWeights['WDC']!).toBeGreaterThan(target.targetWeights['MU']!)
    expect(Math.abs(target.targetWeights['AMD']!)).toBeGreaterThan(Math.abs(target.targetWeights['MRVL']!))

    // End-to-end target-planner proof on Account #1 ($93k equity, 4x margin BP, $40k/sym, $180k gross)
    const quantizeCent = (price: number) => String(Math.round(price * 100) * 10_000)
    const bidPriceMicros = Object.fromEntries(
      target.selectedSymbols.map((symbol) => [symbol, quantizeCent(snapshot.latestQuotes[symbol]!.bidPrice)]),
    )
    const askPriceMicros = Object.fromEntries(
      target.selectedSymbols.map((symbol) => [symbol, quantizeCent(snapshot.latestQuotes[symbol]!.askPrice)]),
    )
    const referencePricesMaterial = {
      schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
      signalDate: sessionDate,
      observedAt,
      snapshotId: snapshot.manifest.snapshotId,
      snapshotContentHash: snapshot.manifest.contentHash,
      priceReference: 'verified-adverse-quote-boundary' as const,
      priceMicros: askPriceMicros,
      bidPriceMicros,
      askPriceMicros,
    }
    const planned = Result.getOrThrow(
      planTargets({
        schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
        strategyName: 'jev',
        cycleId: '3'.repeat(64),
        decisionHash: Result.getOrThrow(canonicalHashV1Result(target)),
        policyHash: '7'.repeat(64),
        accountId,
        signalDate: sessionDate,
        observedAt,
        maximumInputAgeMs: 300_000,
        submissionCutoffAt: '2026-09-04T19:55:00.000Z',
        targetWeights: Object.fromEntries(target.selectedSymbols.map((s) => [s, target.targetWeights[s]!])),
        referencePrices: {
          ...referencePricesMaterial,
          contentHash: Result.getOrThrow(canonicalHashV1Result(referencePricesMaterial)),
        },
        brokerState: portfolio.brokerState,
        precision: {
          quantityIncrementAtoms: '1000000000',
          priceIncrementMicros: '10000',
          minimumBuyNotionalMicros: '1000000',
        },
        allocationCapitalMicros: portfolio.brokerState.account.equityMicros,
        executionTerms: {
          equityShortEntries: makeAllShortEligible(observedAt),
          executionPurpose: 'disjoint-entry',
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.ImmediateOrCancel,
          priceReference: 'verified-adverse-quote-boundary',
          snapshotId: snapshot.manifest.snapshotId,
          snapshotContentHash: snapshot.manifest.contentHash,
          maximumBuyQuantityAtoms: Object.fromEntries(
            target.selectedSymbols.map((s) => [
              s,
              (target.targetWeights[s] ?? 0) > 0 ? target.exitPolicy.plans[s]!.maximumQuantityAtoms : '0',
            ]),
          ),
          maximumSellQuantityAtoms: Object.fromEntries(
            target.selectedSymbols.map((s) => [
              s,
              (target.targetWeights[s] ?? 0) < 0 ? target.exitPolicy.plans[s]!.maximumQuantityAtoms : '0',
            ]),
          ),
        },
      }),
    )
    expect(planned.status).toBe(TargetPlanStatus.Planned)
    expect(planned.intentTargets).toHaveLength(6)
    expect(isBalancedMiddayBasket(planned, target.selectedSymbols)).toBe(true)
    const totalPlannedGrossMicros = planned.intentTargets.reduce((sum, leg) => {
      const px = BigInt(planned.targets.find((item) => item.symbol === leg.symbol)!.referencePriceMicros)
      const notional = (BigInt(leg.quantityAtoms) * px) / 1_000_000_000n
      expect(notional).toBeLessThanOrEqual(40_000_000_000n)
      return sum + notional
    }, 0n)
    expect(totalPlannedGrossMicros).toBeLessThanOrEqual(180_000_000_000n)
  })

  test('Sleeve 2 skips early-close half-days and fails closed when no shorts are borrow-eligible', () => {
    const halfDayCal = Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ session_open: '0930', session_close: '1300', date: '2026-11-27', open: '09:30', close: '13:00' }],
        { start: '2026-11-27', end: '2026-11-27' },
      ),
    )
    const halfSnap = makeAlphaStreamingSnapshot({
      minutesFromOpen: 180,
      policy: v4Policy,
      snapshotCalendar: halfDayCal,
      profiles: {},
    })
    const ctx = Result.getOrThrow(
      resolveAlphaSessionContext({
        snapshot: halfSnap.snapshot,
        policy: v4Policy,
        noiseAreaAllTaken: true,
      }),
    )
    expect(ctx.phase).toBe(IntradayAlphaPhase.OutsideWindow)

    // Full day at 13:30 ET with NO short borrow eligibility -> must emit 0 legs (no naked directional fallback!)
    const baseline = makeV4Baseline({
      WDC: { prevClose: 105, prev2Close: 108, atr14Ratio: 0.03 },
      AMD: { prevClose: 95, prev2Close: 92, atr14Ratio: 0.03 },
    })
    const { snapshot, observedAt } = makeAlphaStreamingSnapshot({
      minutesFromOpen: 240,
      policy: v4Policy,
      profiles: {
        WDC: { basePrice: 100, endReturnBps: -250 },
        AMD: { basePrice: 100, endReturnBps: 250 },
        QQQ: { basePrice: 500, endReturnBps: 5 },
        SMH: { basePrice: 250, endReturnBps: 5 },
      },
    })
    const portfolio = makeFlatAlphaPortfolio(observedAt, '93000000000', '372000000000', accountId)
    const owned = Result.getOrThrow(
      makeOwnedIntradayAlphaObservation({
        schemaVersion: 'bayn.intraday-alpha-observation.v4',
        cycleId: '5'.repeat(64),
        authorityGenerationHash: '6'.repeat(64),
        protocol,
        portfolio,
        trailingBaseline: baseline,
        equityShortEligibility: {},
        snapshot,
      }),
    )
    const extracted = Result.getOrThrow(
      extractIntradayAlphaCandidates({
        snapshot,
        policy: v4Policy,
        trailingBaseline: baseline,
        accountId,
        equityShortEligibility: {},
      }),
    )
    expect(extracted.context.phase).toBe(IntradayAlphaPhase.MiddayReversion)
    expect(extracted.shortPool).toHaveLength(0)

    const target = Result.getOrThrow(
      decideIntradayAlphaEntry(
        {
          schemaVersion: 'bayn.intraday-alpha-evidence.v2',
          observation: owned.payload,
          morningOrbTakenSymbols: [],
          middayReversionCompleted: false,
          noiseAreaTakenSymbols: [],
          catalystVetos: [],
          decidedAt: observedAt,
        },
        v4Policy,
      ),
    )
    expect(target.selectedSymbols).toEqual([])
  })

  test('v4 rejects missing 09:30 opening bars on both Noise Area and Afternoon Reversal sleeves', () => {
    const baseline = makeV4Baseline({
      QQQ: { prevClose: 500, prev2Close: 498, atr14Ratio: 0.015 },
      SMH: { prevClose: 250, prev2Close: 249, atr14Ratio: 0.025 },
      WDC: { prevClose: 105, prev2Close: 108, atr14Ratio: 0.03 },
      COHR: { prevClose: 104, prev2Close: 107, atr14Ratio: 0.04 },
      MU: { prevClose: 103, prev2Close: 106, atr14Ratio: 0.05 },
      AMD: { prevClose: 95, prev2Close: 92, atr14Ratio: 0.03 },
      LITE: { prevClose: 96, prev2Close: 93, atr14Ratio: 0.04 },
      MRVL: { prevClose: 97, prev2Close: 94, atr14Ratio: 0.05 },
    })

    // Sleeve 1: QQQ breaks out above 1.2x band, but is missing its 09:30 ET opening bar (minute 0) -> excluded!
    const noiseMissingOpen = makeAlphaStreamingSnapshot({
      minutesFromOpen: 30,
      policy: v4Policy,
      profiles: {
        QQQ: { basePrice: 500, endReturnBps: 70, gapMinutes: [0] },
        SMH: { basePrice: 250, endReturnBps: 5 },
      },
    })
    const noiseExtracted = Result.getOrThrow(
      extractIntradayAlphaCandidates({
        snapshot: noiseMissingOpen.snapshot,
        policy: v4Policy,
        trailingBaseline: baseline,
        accountId,
        equityShortEligibility: makeAllShortEligible(noiseMissingOpen.observedAt),
      }),
    )
    expect(noiseExtracted.longPool.map((c) => c.symbol)).not.toContain('QQQ')

    // Sleeve 2: WDC starts at 10:00 ET (missing minutes 0..29) so it still has 210 bars by 13:30 ET
    // (passing minimumSessionBars=180 and minimumRecent15MinBars=12) -> MUST still be excluded!
    const missingFirst30 = Array.from({ length: 30 }, (_, index) => index)
    const afternoonMissingOpen = makeAlphaStreamingSnapshot({
      minutesFromOpen: 240,
      policy: v4Policy,
      profiles: Object.fromEntries(
        intradayAlphaV4CandidateSymbols.map((symbol) => {
          if (symbol === 'WDC') return [symbol, { basePrice: 100, endReturnBps: -250, gapMinutes: missingFirst30 }]
          if (symbol === 'COHR' || symbol === 'MU') return [symbol, { basePrice: 100, endReturnBps: -250 }]
          if (symbol === 'AMD' || symbol === 'LITE' || symbol === 'MRVL')
            return [symbol, { basePrice: 100, endReturnBps: 250 }]
          if (symbol === 'QQQ') return [symbol, { basePrice: 500, endReturnBps: 5 }]
          if (symbol === 'SMH') return [symbol, { basePrice: 250, endReturnBps: 5 }]
          return [symbol, { basePrice: 140, endReturnBps: 0 }]
        }),
      ),
    })
    const afternoonExtracted = Result.getOrThrow(
      extractIntradayAlphaCandidates({
        snapshot: afternoonMissingOpen.snapshot,
        policy: v4Policy,
        trailingBaseline: baseline,
        accountId,
        equityShortEligibility: makeAllShortEligible(afternoonMissingOpen.observedAt),
      }),
    )
    expect(afternoonExtracted.context.phase).toBe(IntradayAlphaPhase.MiddayReversion)
    expect(afternoonExtracted.longPool.map((c) => c.symbol)).not.toContain('WDC')
    expect(afternoonExtracted.longPool.map((c) => c.symbol)).toContain('COHR')
  })

  test('v4 observation rejects premature completed bars and compiled replay catalog binds IntradayAlphaV4', () => {
    const baseline = makeV4Baseline()
    const premature = makeAlphaStreamingSnapshot({
      minutesFromOpen: 30,
      policy: v4Policy,
      prematureSymbol: 'QQQ',
      profiles: {
        QQQ: { basePrice: 500, endReturnBps: 70 },
        SMH: { basePrice: 250, endReturnBps: 10 },
      },
    })
    const portfolio = makeFlatAlphaPortfolio(premature.observedAt, '93000000000', '372000000000', accountId)
    const rejected = makeOwnedIntradayAlphaObservation({
      schemaVersion: 'bayn.intraday-alpha-observation.v4',
      cycleId: '7'.repeat(64),
      authorityGenerationHash: '8'.repeat(64),
      protocol,
      portfolio,
      trailingBaseline: baseline,
      equityShortEligibility: makeAllShortEligible(premature.observedAt),
      snapshot: premature.snapshot,
    })
    expect(Result.isFailure(rejected)).toBe(true)
    if (Result.isFailure(rejected)) {
      expect(rejected.failure).toMatchObject({
        message: 'Intraday alpha v4 observation contains premature completed-bar evidence',
      })
    }

    const manifest = Result.getOrThrow(nativeReplayStrategyManifest(protocol))
    expect(manifest).toHaveLength(6)
    const v4Binding = manifest.find((entry) => entry.engine === ResearchStrategyEngine.IntradayAlphaV4)
    expect(v4Binding).toBeDefined()
    if (v4Binding === undefined) throw new Error('Expected IntradayAlphaV4 in compiled replay catalog')
    expect(Result.isSuccess(nativeReplayStrategyIdentity(JevResearchPolicy.Candidate, v4Binding, protocol))).toBe(true)
    expect(Result.isSuccess(nativeReplayStrategyIdentity(JevResearchPolicy.Incumbent, v4Binding, protocol))).toBe(true)
    expect(Result.isFailure(nativeReplayStrategyIdentity(JevResearchPolicy.Momentum, v4Binding, protocol))).toBe(true)
  })
})

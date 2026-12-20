import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../../broker/identity'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import {
  makeCycleDraft,
  makeCycleIdentity,
  makeExecutionCalendarObservation,
  makeIntradayCycleWindow,
} from '../../cycle/construction'
import { CycleState, type AutonomousCycle } from '../../cycle/model'
import { DecisionConstruction } from '../../decision-construction'
import { operationalError } from '../../errors'
import { BrokerAccess, grantedCapitalAuthority } from '../../execution/authority'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
} from '../../execution/contracts'
import { shortEligibilityFixture } from '../../execution/equity-short.test-support'
import { IntentStore, type StoredIntent } from '../../execution/intents/domain'
import { MutationEventType, MutationStore } from '../../execution/mutations/model'
import { makeExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../../execution/risk-policy'
import { canonicalHashV1Result } from '../../hash'
import { JevResearchPolicy } from '../../jev/acceptance'
import { jevInstructions } from '../../jev/instructions'
import { JevExitReason, oppositeAlphaBandCrossed } from '../../jev/exit'
import { jevModel } from '../../jev/contract'
import { JevBatchStore } from '../../jev/batch-evaluation'
import { JevClient } from '../../jev/client'
import { EntryInferenceJournal } from '../../jev/entry-inference'
import { JevEvaluationStore } from '../../jev/evaluation'
import { currentEquityMarketProfile as equityMarketProfile } from '../../jev/markets'
import { currentProtectionEvidenceVersion, decodeJevPortfolio, JevPositionStore, JevPurpose } from '../../jev/portfolio'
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
import { constructStreamingSnapshot } from '../../market-data/streaming/snapshot'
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
import { prepareBacktest } from '../../intraday-replay/backtest'
import { preparedReplayAlphaBaselineFixture } from '../../intraday-replay/alpha-prepared-baseline.test-support'
import { nativeReplayStrategyIdentity, nativeReplayStrategyManifest } from '../../intraday-replay/native-policy'
import { makeIntradayAlphaRuntime } from '../../intraday-replay/strategy'
import {
  NativeAlphaBaselinePreparation,
  reproduceAlphaBaselinePreparation,
} from '../../observe-composition/alpha-baseline-preparation'
import { preparedAlphaBaselineFixture } from '../../observe-composition/alpha-baseline-preparation.test-support'
import { CandidateObservationStore } from '../../observe-composition/candidate-observation'
import {
  buildMutationShadowCycleDecision,
  prepareClosingExecutionCycleDecision,
} from '../../observe-composition/decision-builder'
import { executionCycleCloseSchedule } from '../../observe-composition/execution-window'
import { advancePositionProtection } from '../../observe-composition/position-protection-interpreter'
import { constructExecutionDecision, constructObserveShadowDecision } from '../../shadow-decision'
import { decodeExecutionDecisionDocument } from '../../shadow-decision-contract'
import { reconciledStateHash } from '../../simulation-reconciliation/broker-model'
import { shortEntryBrokerReads } from '../../testing/entry-broker-reads.test-support'
import { replayRateCardFixture } from '../../testing/inference-rate-card.test-support'
import { replayTestInstruments } from '../../testing/replay-instruments'
import { currentJevReplayFixture, retainedReplayCaptureFixture } from '../../testing/retained-replay-fixture'
import { config, fixtureRuntime } from '../../testing/runtime-fixtures'
import { actualAlphaProtectionPrices } from './exit-plan'
import {
  decideIntradayAlphaEntry,
  IntradayAlphaDecisionReason,
  isBalancedMiddayBasket,
  makeIntradayAlphaDefinition,
} from './decision'
import { makeOwnedIntradayAlphaObservation } from './observation'
import { makeRuntimeProvenanceResult } from '../../contracts'
import {
  alphaObservationVersion,
  decodeIntradayAlphaPolicy,
  decodeIntradayAlphaV4Policy,
  intradayAlphaV4BehaviorHash,
  intradayAlphaV4CandidateSymbols,
  intradayAlphaStrategyIdentity,
  isIntradayAlphaV4Policy,
  makeIntradayAlphaPolicy,
  makeIntradayAlphaTrailingBaselineQuery,
  makeIntradayAlphaV4Policy,
  makePureEtfPolicy,
} from './policy'
import { IntradayAlphaPhase, IntradayAlphaSetup } from './constants'
import { allocateInverseAtrSideWeights, extractIntradayAlphaCandidates, resolveAlphaSessionContext } from './signals'
import { makeAlphaStreamingSnapshot, makeFlatAlphaPortfolio } from './test-support'
import { isIntradayAlphaTarget, isMiddayAlphaTarget } from '../runtime-decision'
import { prepareObserveStartup } from '../../observe-composition/startup'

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

  test('requires true session-open bar at sessionOpenMs for both Sleeve 2 and Sleeve 1 (#4990783617)', () => {
    const baseline = makeV4Baseline({
      WDC: { prevClose: 105, prev2Close: 108, atr14Ratio: 0.03 },
      COHR: { prevClose: 104, prev2Close: 107, atr14Ratio: 0.04 },
      AMD: { prevClose: 95, prev2Close: 92, atr14Ratio: 0.03 },
      LITE: { prevClose: 96, prev2Close: 93, atr14Ratio: 0.04 },
      QQQ: { prevClose: 500, prev2Close: 498, atr14Ratio: 0.015 },
      SMH: { prevClose: 250, prev2Close: 249, atr14Ratio: 0.025 },
    })

    // Sleeve 2: WDC missing opening 30 minutes (210 bars >= 180, 15 recent >= 13) and COHR missing only m=0 (239 bars).
    const first30 = Array.from({ length: 30 }, (_, index) => index)
    const profiles = Object.fromEntries(
      intradayAlphaV4CandidateSymbols.map((symbol) => {
        if (symbol === 'WDC') return [symbol, { basePrice: 100, endReturnBps: -250, gapMinutes: first30 }]
        if (symbol === 'COHR') return [symbol, { basePrice: 100, endReturnBps: -250, gapMinutes: [0] }]
        if (symbol === 'AMD' || symbol === 'LITE') return [symbol, { basePrice: 100, endReturnBps: 250 }]
        if (symbol === 'QQQ') return [symbol, { basePrice: 500, endReturnBps: 5 }]
        if (symbol === 'SMH') return [symbol, { basePrice: 250, endReturnBps: 5 }]
        return [symbol, { basePrice: 140, endReturnBps: 0 }]
      }),
    )
    const missingOpenSnap = makeAlphaStreamingSnapshot({ minutesFromOpen: 240, policy: v4Policy, profiles })
    const missingOpen = Result.getOrThrow(
      extractIntradayAlphaCandidates({
        snapshot: missingOpenSnap.snapshot,
        policy: v4Policy,
        trailingBaseline: baseline,
        accountId,
        equityShortEligibility: makeAllShortEligible(missingOpenSnap.observedAt),
      }),
    )
    expect(missingOpen.context.phase).toBe(IntradayAlphaPhase.MiddayReversion)
    expect(missingOpen.longPool.map((c) => c.symbol)).not.toContain('WDC')
    expect(missingOpen.longPool.map((c) => c.symbol)).not.toContain('COHR')
    expect(missingOpen.shortPool.map((c) => c.symbol)).not.toContain('WDC')
    expect(missingOpen.shortPool.map((c) => c.symbol)).not.toContain('COHR')

    // Positive control: with true m=0 present, WDC and COHR are ranked and selected.
    const fullOpenProfiles = {
      ...profiles,
      WDC: { basePrice: 100, endReturnBps: -250 },
      COHR: { basePrice: 100, endReturnBps: -250 },
    }
    const fullOpenSnap = makeAlphaStreamingSnapshot({
      minutesFromOpen: 240,
      policy: v4Policy,
      profiles: fullOpenProfiles,
    })
    const fullOpen = Result.getOrThrow(
      extractIntradayAlphaCandidates({
        snapshot: fullOpenSnap.snapshot,
        policy: v4Policy,
        trailingBaseline: baseline,
        accountId,
        equityShortEligibility: makeAllShortEligible(fullOpenSnap.observedAt),
      }),
    )
    expect(fullOpen.longPool.slice(0, 2).map((c) => c.symbol)).toEqual(['WDC', 'COHR'])

    // Sleeve 1: QQQ missing only m=0 (29 bars) is skipped cleanly without throwing in exit planning; SMH enters.
    const sleeve1Snap = makeAlphaStreamingSnapshot({
      minutesFromOpen: 30,
      policy: v4Policy,
      profiles: {
        QQQ: { basePrice: 500, endReturnBps: 120, gapMinutes: [0] },
        SMH: { basePrice: 250, endReturnBps: 120 },
      },
    })
    const sleeve1Portfolio = makeFlatAlphaPortfolio(sleeve1Snap.observedAt, '93000000000', '372000000000', accountId)
    const sleeve1Obs = Result.getOrThrow(
      makeOwnedIntradayAlphaObservation({
        schemaVersion: 'bayn.intraday-alpha-observation.v4',
        cycleId: '7'.repeat(64),
        authorityGenerationHash: '8'.repeat(64),
        protocol,
        portfolio: sleeve1Portfolio,
        trailingBaseline: baseline,
        equityShortEligibility: makeAllShortEligible(sleeve1Snap.observedAt),
        snapshot: sleeve1Snap.snapshot,
      }),
    )
    const sleeve1Target = Result.getOrThrow(
      decideIntradayAlphaEntry(
        {
          schemaVersion: 'bayn.intraday-alpha-evidence.v2',
          observation: sleeve1Obs.payload,
          morningOrbTakenSymbols: [],
          middayReversionCompleted: false,
          noiseAreaTakenSymbols: [],
          catalystVetos: [],
          decidedAt: sleeve1Snap.observedAt,
        },
        v4Policy,
      ),
    )
    expect(sleeve1Target.phase).toBe(IntradayAlphaPhase.NoiseAreaTrend)
    expect(sleeve1Target.selectedSymbols).toEqual(['SMH'])
  })

  test('native replay catalog registers v4 and prepareBacktest binds explicit v4 without touching v50/v2/v3 (#4990783610)', () => {
    const manifest = Result.getOrThrow(nativeReplayStrategyManifest(protocol))
    expect(manifest).toHaveLength(6)
    const v4Entry = manifest.find((entry) => entry.engine === ResearchStrategyEngine.IntradayAlphaV4)
    expect(v4Entry).toBeDefined()
    expect(Result.isSuccess(nativeReplayStrategyIdentity(JevResearchPolicy.Candidate, v4Entry!, protocol))).toBe(true)
    expect(Result.isSuccess(nativeReplayStrategyIdentity(JevResearchPolicy.Incumbent, v4Entry!, protocol))).toBe(true)
    expect(Result.isFailure(nativeReplayStrategyIdentity(JevResearchPolicy.Ablation, v4Entry!, protocol))).toBe(true)
    expect(Result.isFailure(nativeReplayStrategyIdentity(JevResearchPolicy.Momentum, v4Entry!, protocol))).toBe(true)
    expect(
      Result.isFailure(
        nativeReplayStrategyIdentity(
          JevResearchPolicy.Candidate,
          { ...v4Entry!, protocolHash: 'f'.repeat(64) },
          protocol,
        ),
      ),
    ).toBe(true)

    const retained = preparedReplayAlphaBaselineFixture(undefined, v4Policy)
    const source = currentJevReplayFixture()
    const { verification: _verification, ...build } = config.build
    const backtestInput = {
      schemaVersion: 'bayn.backtest.v13' as const,
      policy: JevResearchPolicy.Candidate,
      latencyStress: null,
      jevInstructionsHash: Result.getOrThrow(canonicalHashV1Result(jevInstructions)),
      inference: {
        mode: 'measured-providers' as const,
        maximumCalls: 1000,
        models: { jev: jevModel },
        inputDefinition: 'bayn.jev-entry-state.v24',
        costs: replayRateCardFixture(
          {
            jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
            chart: {
              inputMicrosPerMillionTokens: '100000',
              outputMicrosPerMillionTokens: '0',
              cachedInputMicrosPerMillionTokens: '10000',
              cacheWriteInputMicrosPerMillionTokens: '125000',
            },
          },
          jevModel,
        ),
      },
      allocatedDataCostPerSessionMicros: '0',
      replicate: 'v4-proof-test',
      interval: { startAt: '2026-09-04T13:30:00.000Z', endAt: '2026-09-04T20:00:00.000Z' },
      source: {
        ...source.manifest,
        coverageStartMs: Date.parse('2026-09-04T13:30:00Z'),
        coverageEndMs: Date.parse('2026-09-04T20:00:00Z'),
        firstAvailableAtMs: Date.parse('2026-09-04T13:30:00Z'),
        lastAvailableAtMs: Date.parse('2026-09-04T20:00:00Z'),
      },
      openingCashMicros: '100000000000',
      fractionalTrading: false,
      calendar: [
        ...source.calendar,
        { session_open: '0930', session_close: '1600', date: '2026-09-08', open: '09:30', close: '16:00' },
      ],
      assets: equityMarketProfile.universe.map((symbol, index) => ({
        id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`,
        symbol,
        class: 'us_equity',
        exchange: 'NASDAQ',
        status: 'active',
        tradable: true,
        fractionable: true,
      })),
      assetObservationAt: '2026-09-04T13:29:00.000Z',
      assetObservationPolicy: 'retained-as-of-session' as const,
      build: {
        ...build,
        strategyBehaviorHash: retained.binding.strategy.behaviorHash,
        strategyParameterHash: retained.binding.strategy.parameterHash,
      },
      assumptions: {
        instruments: replayTestInstruments,
        latencyMs: 100,
        slippageBps: 0,
        availableLiquidityPpm: 1000000,
        feeMultiplierPpm: 1000000,
      },
      cadence: {
        pollIntervalMs: 30000,
        reconciliationIntervalMs: 30000,
        reconciliationPassTimeoutMs: 30000,
        reconciliationStaleThresholdMs: 120000,
      },
      strategyBinding: retained.binding,
      alphaBaselinePreparations: [retained.source],
    }
    const prepared = Result.getOrThrow(
      prepareBacktest(backtestInput, retainedReplayCaptureFixture(backtestInput.source)),
    )
    expect(prepared.strategy.definition.parameters.schemaVersion).toBe('bayn.intraday-alpha-policy.v4')
    expect(prepared.policyIdentity.protocolHash).toBe(retained.binding.protocolHash)
    expect(prepared.requiresInference).toBe(false)
    expect(prepared.alphaBaselinePreparations).toEqual([retained.source])

    // Live policy identities and risk limits remain completely unchanged.
    const v2Identity = Result.getOrThrow(intradayAlphaStrategyIdentity(makeIntradayAlphaPolicy(protocol)))
    const v3Identity = Result.getOrThrow(intradayAlphaStrategyIdentity(makePureEtfPolicy(protocol)))
    expect(v2Identity.strategy.parameterSchemaVersion).toBe('bayn.intraday-alpha-policy.v2')
    expect(v3Identity.strategy.parameterSchemaVersion).toBe('bayn.intraday-alpha-policy.v3')
    const sandboxRiskPolicy = Result.getOrThrow(
      makeExecutionRiskPolicy(accountId, protocol.universe, BrokerEnvironment.Sandbox, false),
    )
    const sandboxRiskHash = Result.getOrThrow(canonicalHashV1Result(sandboxRiskPolicy))
    const v4RiskDefault = Result.getOrThrow(
      strategyExecutionRiskPolicy(
        accountId,
        makeIntradayAlphaRuntime(v4Policy, { ...fixtureRuntime.provenance, strategy: v4Entry!.strategy }),
        BrokerEnvironment.Sandbox,
      ),
    )
    const v4RiskSandbox = Result.getOrThrow(
      strategyExecutionRiskPolicy(
        accountId,
        makeIntradayAlphaRuntime(v4Policy, { ...fixtureRuntime.provenance, strategy: v4Entry!.strategy }),
        BrokerEnvironment.Sandbox,
        sandboxRiskHash,
      ),
    )
    const v3Risk = Result.getOrThrow(
      strategyExecutionRiskPolicy(
        accountId,
        makeIntradayAlphaRuntime(makePureEtfPolicy(protocol), {
          ...fixtureRuntime.provenance,
          strategy: v3Identity.strategy,
        }),
        BrokerEnvironment.Sandbox,
      ),
    )
    expect(v4RiskDefault.maxSymbolExposureMicros).toBe('40000000000')
    expect(v4RiskDefault.maxGrossExposureMicros).toBe('100000000000')
    expect(v4RiskDefault.maxAdverseSlippageBps).toBe(10)
    expect(v4RiskSandbox.maxSymbolExposureMicros).toBe('40000000000')
    expect(v4RiskSandbox.maxGrossExposureMicros).toBe('180000000000')
    expect(v4RiskSandbox.maxAdverseSlippageBps).toBe(10)
    expect(v3Risk.maxSymbolExposureMicros).toBe('117000000000')
    expect(v3Risk.maxAdverseSlippageBps).toBe(25)
  })

  test('v4 NOISE_AREA_TREND reanchors protection, emits OppositeBandExit, passes close ExecutionDecisionDocumentSchema, and uses 5m flatten lead', async () => {
    const extendedCalendar = Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ session_open: '0800', session_close: '1700', date: sessionDate, open: '09:30', close: '16:00' }],
        { start: sessionDate, end: sessionDate },
      ),
    )
    const preparedBaseline = preparedAlphaBaselineFixture(sessionDate, v4Policy)
    const authorityGenerationHash = '2'.repeat(64)
    const qqqBase = preparedBaseline.payload.acquisition.trailingBaseline.symbols['QQQ']!.prevClose
    const smhBase = preparedBaseline.payload.acquisition.trailingBaseline.symbols['SMH']!.prevClose
    const profiles = {
      QQQ: { basePrice: Math.ceil(qqqBase) + 2, endReturnBps: 250 },
      SMH: { basePrice: Math.ceil(smhBase) + 2, endReturnBps: 250 },
    }
    const { snapshot, cut, observedAt } = makeAlphaStreamingSnapshot({
      minutesFromOpen: 30,
      policy: v4Policy,
      profiles,
      quoteSpreadBps: 6,
      snapshotCalendar: extendedCalendar,
    })
    const identity = Result.getOrThrow(intradayAlphaStrategyIdentity(v4Policy))
    const strategy = makeIntradayAlphaRuntime(v4Policy, { ...fixtureRuntime.provenance, strategy: identity.strategy })
    const startup = Result.getOrThrow(
      prepareObserveStartup({
        strategy,
        accountId,
        authorityGenerationHash,
        reconciliationIntervalMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
      }),
    )
    const brokerIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId,
      }),
    )
    const riskPolicy = Result.getOrThrow(
      makeExecutionRiskPolicy(accountId, protocol.universe, BrokerEnvironment.Sandbox, false),
    )
    const flatPortfolio = makeFlatAlphaPortfolio(observedAt, '93000000000', '372000000000', accountId)
    const calendarSession = extendedCalendar.sessions[0]!
    const executionCalendar = Result.getOrThrow(
      makeExecutionCalendarObservation({
        schemaVersion: extendedCalendar.schemaVersion,
        source: extendedCalendar.source,
        ...calendarSession,
      }),
    )
    const cycleIdentity = Result.getOrThrow(
      makeCycleIdentity({
        schemaVersion: 'bayn.autonomous-cycle-identity.v4',
        qualificationRunId: '1'.repeat(64),
        strategyName: 'jev',
        strategyProtocolHash: identity.protocolHash,
        accountId,
        executionSessionDate: sessionDate,
        executionCalendarSchemaVersion: executionCalendar.executionCalendarSchemaVersion,
        executionCalendarSource: executionCalendar.executionCalendarSource,
        executionCalendarHash: executionCalendar.executionCalendarHash,
        entryAttemptOrdinal: 1,
        executionPolicy: startup.executionPolicy,
      }),
    )
    const cycleWindow = Result.getOrThrow(makeIntradayCycleWindow(executionCalendar, startup.executionPolicy))
    const cycle: AutonomousCycle = {
      ...Result.getOrThrow(makeCycleDraft(cycleIdentity, cycleWindow)),
      state: CycleState.Active,
      stateVersion: 1,
      bindings: {},
      createdAt: observedAt,
      updatedAt: observedAt,
    }
    const baseReconciliation = {
      brokerState: flatPortfolio.brokerState,
      riskContext: {
        authority: {
          schemaVersion: 'bayn.paper-authority.v1' as const,
          generationHash: authorityGenerationHash,
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 2,
          updatedAt: observedAt,
        },
        authorityObservedAt: observedAt,
        brokerIdentity,
        tradingDate: sessionDate,
        dayStartEquityMicros: flatPortfolio.brokerState.account.equityMicros,
        peakEquityMicros: flatPortfolio.brokerState.account.equityMicros,
        dailyTradedNotionalMicros: '0',
        dailyLossMicros: '0',
        drawdownMicros: '0',
        unknownMutationCount: 0,
        observedAt,
      },
      report: {
        reconciliation: flatPortfolio.brokerState.reconciliation,
        metrics: {
          reconciliationStatus: ReconciliationStatus.Exact,
          brokerPollAgeMs: 0,
          brokerEventLagMs: 0,
          cashDifferenceMicros: '0',
          positionDifferenceMicros: '0',
          equityDifferenceMicros: '0',
          discrepancyCount: 0,
          unknownMutationCount: 0,
          oldestUnknownMutationAgeMs: 0,
          accountingExact: true,
        },
      },
    }
    const unused = Effect.die('unexpected')
    const document = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedAt)).pipe(
        Effect.andThen(
          buildMutationShadowCycleDecision({
            authorityGenerationHash,
            cycle,
            executionModel: startup.executionModel,
            policy: riskPolicy,
            strategy,
            reconcile: Effect.succeed(baseReconciliation),
            intradayMarketData: {
              check: Effect.void,
              verifyReference: () => unused,
              loadSnapshot: (query) =>
                query.purpose === 'ENTRY_PRICING'
                  ? Effect.fromResult(constructStreamingSnapshot(cut, query)).pipe(
                      Effect.mapError((cause) =>
                        operationalError({
                          component: 'market-data',
                          operation: 'load-snapshot',
                          message: 'pricing failed',
                          cause,
                        }),
                      ),
                    )
                  : Effect.succeed(snapshot),
            },
          }),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(CandidateObservationStore, {
              record: () => Effect.void,
              latestJevWindowEnd: () => Effect.succeed(Option.none()),
              readIntradayAlphaSessionState: () =>
                Effect.succeed({
                  morningOrbTakenSymbols: [],
                  middayReversionCompleted: false,
                  noiseAreaTakenSymbols: [],
                }),
            }),
            Layer.succeed(NativeAlphaBaselinePreparation, {
              prepare: (request) =>
                Effect.fromResult(reproduceAlphaBaselinePreparation({ ...preparedBaseline.payload, ...request })).pipe(
                  Effect.map(({ contentHash, payload }) => ({
                    contentHash,
                    payload,
                    recordedAt: preparedBaseline.recordedAt,
                  })),
                ),
            }),
            Layer.succeed(BrokerRead, {
              ...shortEntryBrokerReads(flatPortfolio.brokerState.account, observedAt),
              positions: unused,
              orders: () => unused,
              orderById: () => unused,
              orderByClientId: () => unused,
              fillActivities: () => unused,
              feeActivities: () => unused,
              marketCalendar: () =>
                Effect.succeed({
                  value: extendedCalendar,
                  evidence: {
                    requestId: 'alpha-v4-test-calendar',
                    status: 200,
                    contentHash: extendedCalendar.normalizedResponseHash,
                    observedAt,
                  },
                }),
            }),
            Layer.succeed(EntryInferenceJournal, { recordVisualClaims: () => unused, recordTransitions: () => unused }),
            Layer.succeed(JevBatchStore, {
              read: () => unused,
              pending: () => unused,
              begin: () => unused,
              complete: () => unused,
              finish: () => unused,
            }),
            Layer.succeed(JevEvaluationStore, { read: () => unused, recordAll: () => unused, abandon: () => unused }),
            Layer.succeed(JevClient, { evaluate: () => unused }),
            Layer.succeed(DecisionConstruction, {
              observe: constructObserveShadowDecision,
              execution: constructExecutionDecision,
            }),
            TestClock.layer(),
          ),
        ),
      ),
    )

    const target = document.strategyDecision
    if (target?.schemaVersion !== 'bayn.intraday-alpha-target.v4') throw new Error('Expected v4 entry target')
    expect(target.selectedSymbols).toEqual(['QQQ', 'SMH'])
    expect(executionCycleCloseSchedule(cycle, document, protocol).sessionCloseStartLeadMs).toBe(300_000)

    const halfDayCal = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
      Result.getOrThrow(
        normalizeMarketCalendarResult(
          [{ session_open: '0800', session_close: '1400', date: '2026-11-27', open: '09:30', close: '13:00' }],
          { start: '2026-11-27', end: '2026-11-27' },
        ),
      ),
    )
    expect(
      executionCycleCloseSchedule(
        { ...cycle, identity: { ...cycle.identity, executionSessionDate: '2026-11-27' } },
        {
          ...document,
          executionSession: {
            ...document.executionSession!,
            calendar: halfDayCal,
            executionSession: halfDayCal.sessions[0]!,
          },
        },
        protocol,
      ).sessionCloseStartLeadMs,
    ).toBe(300_000)

    // At 10:30 ET, SMH reverses sharply below its lower 1.2x band while QQQ remains armed with fill-anchored prices.
    const reverse = makeAlphaStreamingSnapshot({
      minutesFromOpen: 60,
      policy: v4Policy,
      pureEtf: true,
      profiles: { ...profiles, SMH: { ...profiles.SMH, overrideLatestClose: Math.floor(smhBase) - 5 } },
      quoteSpreadBps: 6,
      snapshotCalendar: extendedCalendar,
    })
    const entryFills = target.selectedSymbols.map((symbol, index) => ({
      schemaVersion: 'bayn.fill.v2' as const,
      accountId,
      fillId: `v4-fill-${index}`,
      brokerOrderId: `v4-order-${index}`,
      clientOrderId: `v4-client-${index}`,
      intentId: document.orderedIntentIds[index] ?? '',
      symbol,
      side: OrderSide.Buy,
      quantityAtoms: '1000000000',
      priceAtoms: symbol === 'SMH' ? '103000000000' : '102000000000',
      feeMicros: '0',
      occurredAt: '2026-09-04T14:00:09.000Z',
    }))
    const qqqPlan = target.exitPolicy.plans['QQQ']!
    const qqqProtection = Result.getOrThrow(actualAlphaProtectionPrices(qqqPlan, entryFills))
    const protectionIntentId = 'e'.repeat(64)
    const buildState = (
      stopPriceMicros: string,
      stopLimitPriceMicros: string,
      profitLimitPriceMicros: string = qqqProtection.profitLimitPriceMicros,
    ) => {
      const material = {
        account: { ...flatPortfolio.brokerState.account, observedAt: reverse.observedAt },
        positions: entryFills.map((fill) => {
          const entry = (BigInt(fill.priceAtoms) / 1_000n).toString()
          return {
            schemaVersion: 'bayn.position.v2' as const,
            accountId,
            symbol: fill.symbol,
            quantityAtoms: fill.quantityAtoms,
            averageEntryPriceMicros: entry,
            costBasisMicros: entry,
            marketPriceMicros: entry,
            marketValueMicros: entry,
            unrealizedPnlMicros: '0',
            observedAt: reverse.observedAt,
          }
        }),
        positionsObservedAt: reverse.observedAt,
        orders: [
          ...entryFills.map((fill) => ({
            schemaVersion: 'bayn.order.v3' as const,
            accountId,
            brokerOrderId: fill.brokerOrderId,
            clientOrderId: fill.clientOrderId,
            intentId: fill.intentId,
            symbol: fill.symbol,
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: fill.quantityAtoms,
            filledQuantityAtoms: fill.quantityAtoms,
            limitPriceMicros: (BigInt(fill.priceAtoms) / 1_000n).toString(),
            status: OrderStatus.Filled,
            observedAt: reverse.observedAt,
          })),
          {
            schemaVersion: 'bayn.order.v3' as const,
            accountId,
            brokerOrderId: 'qqq-parent',
            clientOrderId: 'qqq-parent-id',
            intentId: protectionIntentId,
            symbol: 'QQQ',
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: '1000000000',
            filledQuantityAtoms: '1000000000',
            limitPriceMicros: '102000000',
            status: OrderStatus.Filled,
            observedAt: reverse.observedAt,
          },
          {
            schemaVersion: 'bayn.order.v3' as const,
            accountId,
            brokerOrderId: 'qqq-stop',
            clientOrderId: 'qqq-stop-id',
            intentId: protectionIntentId,
            parentBrokerOrderId: 'qqq-parent',
            symbol: 'QQQ',
            side: OrderSide.Sell,
            orderType: OrderType.StopLimit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: '1000000000',
            filledQuantityAtoms: '0',
            limitPriceMicros: stopLimitPriceMicros,
            stopPriceMicros,
            status: OrderStatus.New,
            observedAt: reverse.observedAt,
          },
          {
            schemaVersion: 'bayn.order.v3' as const,
            accountId,
            brokerOrderId: 'qqq-profit',
            clientOrderId: 'qqq-profit-id',
            intentId: protectionIntentId,
            parentBrokerOrderId: 'qqq-parent',
            symbol: 'QQQ',
            side: OrderSide.Sell,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: '1000000000',
            filledQuantityAtoms: '0',
            limitPriceMicros: profitLimitPriceMicros,
            status: OrderStatus.New,
            observedAt: reverse.observedAt,
          },
        ].toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId)),
        ordersObservedAt: reverse.observedAt,
        accountingHash: flatPortfolio.brokerState.accountingHash,
      }
      const hash = Result.getOrThrow(reconciledStateHash(material))
      const { contentHash: _oldHash, reconciliationId: _oldId, ...receipt } = flatPortfolio.brokerState.reconciliation
      const withId = {
        ...receipt,
        reconciledAt: reverse.observedAt,
        expectedHash: hash,
        observedHash: hash,
      }
      const id = Result.getOrThrow(canonicalHashV1Result(withId))
      return {
        ...material,
        unknownOrderCount: 0,
        reconciliation: {
          ...withId,
          reconciliationId: id,
          contentHash: Result.getOrThrow(canonicalHashV1Result({ ...withId, reconciliationId: id })),
        },
      }
    }
    const qqqStoredProtection: StoredIntent = {
      intent: {
        schemaVersion: 'bayn.execution-intent.v5',
        intentId: protectionIntentId,
        strategyName: 'jev',
        clientOrderId: 'qqq-parent-id',
        cycleId: cycle.identity.cycleId,
        accountId,
        authorityGenerationHash,
        decisionHash: document.contentHash,
        policyHash: document.bindings.policyHash,
        symbol: 'QQQ',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '1000000000',
        limitPriceMicros: qqqProtection.profitLimitPriceMicros,
        notionalLimitMicros: qqqProtection.profitLimitPriceMicros,
        protection: {
          _tag: 'Bracket',
          stopPriceMicros: qqqProtection.stopPriceMicros,
          stopLimitPriceMicros: qqqProtection.stopLimitPriceMicros,
          profitLimitPriceMicros: qqqProtection.profitLimitPriceMicros,
        },
        createdAt: '2026-09-04T14:00:10.000Z',
        state: IntentState.Terminal,
        terminalOutcome: TerminalOutcome.Filled,
      },
      stateVersion: 2,
      updatedAt: '2026-09-04T14:00:10.000Z',
    }
    const runProtection = async (state: ReturnType<typeof buildState>, cancelTracker: { reanchor?: boolean }) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(reverse.observedAt))
          return yield* advancePositionProtection({
            input: {
              accountId,
              authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy,
              intradayMarketData: {
                check: Effect.void,
                verifyReference: () => unused,
                loadSnapshot: (request) =>
                  Effect.succeed(Result.getOrThrow(constructStreamingSnapshot(reverse.cut, request))),
              },
            },
            cycle,
            document,
            protocol,
            policy: riskPolicy,
            reconciliation: {
              ...baseReconciliation,
              brokerState: state,
              report: { ...baseReconciliation.report, reconciliation: state.reconciliation },
              riskContext: {
                ...baseReconciliation.riskContext,
                authority: { ...baseReconciliation.riskContext.authority, updatedAt: reverse.observedAt },
                authorityObservedAt: reverse.observedAt,
              },
            },
            closeDue: false,
            closeExpiresAt: '2026-09-04T20:00:00.000Z',
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                _tag: 'ExecutionProgram',
                schemaVersion: 'bayn.execution-program.v1',
                authority: {
                  brokerAccess: BrokerAccess.Mutation,
                  brokerIdentity,
                  capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
                  strategy: strategy.provenance.strategy,
                },
                recordReconciliation: () => unused,
                invalidateBrokerState: unused,
                dryRunSubmit: () => unused,
                submit: () => unused,
                submitProtectionClose: () => unused,
                cancel: () => unused,
                recover: () => unused,
                cancelProtectionOrder: (cancelIntentId, cancelOrderId, _exitTarget, reanchor) => {
                  if (reanchor !== undefined) cancelTracker.reanchor = reanchor
                  return Effect.succeed({
                    _tag: 'Accepted' as const,
                    phase: 'Fresh' as const,
                    receipt: {
                      command: {
                        intentId: cancelIntentId,
                        accountId,
                        brokerOrderId: cancelOrderId,
                        requestedAt: reverse.observedAt,
                      },
                      requestHash: 'f'.repeat(64),
                      evidence: {
                        requestId: 'cancel-req-1',
                        status: 204,
                        contentHash: 'e'.repeat(64),
                        observedAt: reverse.observedAt,
                      },
                    },
                  })
                },
              },
            },
          })
        }).pipe(
          Effect.provideService(IntentStore, {
            read: () => Effect.succeed(Option.none()),
            protectionForCycle: () => Effect.succeed([qqqStoredProtection]),
            beginProtectionCancel: () => unused,
            recordProtectionCancelAccepted: () => unused,
            commit: () => unused,
          }),
          Effect.provideService(MutationStore, {
            latest: (intentId, operation) =>
              Effect.succeed(
                intentId === protectionIntentId && operation === MutationOperation.Submit
                  ? {
                      schemaVersion: 'bayn.paper-mutation-event.v1' as const,
                      eventId: 'a'.repeat(64),
                      mutationId: 'b'.repeat(64),
                      intentId: protectionIntentId,
                      sequence: 2,
                      operation: MutationOperation.Submit,
                      eventType: MutationEventType.SubmitAccepted,
                      requestHash: 'c'.repeat(64),
                      consistencyDelayMs: 1_000,
                      brokerOrderId: 'qqq-stop',
                      occurredAt: '2026-09-04T14:00:10.000Z',
                    }
                  : undefined,
              ),
            authorizeSubmit: () => unused,
            beginSubmit: () => unused,
            submitAccepted: () => unused,
            submitRejected: () => unused,
            submitDenied: () => unused,
            submitUnknown: () => unused,
            beginCancel: () => unused,
            cancelAccepted: () => unused,
            cancelUnknown: () => unused,
            recoveryFound: () => unused,
            recoveryNotFound: () => unused,
            recoveryUnknown: () => unused,
          }),
          Effect.provideService(JevPositionStore, {
            read: ({ brokerState, managedSymbol }) =>
              Effect.fromResult(
                decodeJevPortfolio({
                  purpose: JevPurpose.Manage,
                  protectionEvidenceVersion: currentProtectionEvidenceVersion,
                  managedSymbol: managedSymbol ?? 'SMH',
                  brokerState,
                  entryDecisionHash: document.contentHash,
                  exitPolicy: target.exitPolicy,
                  entryIntentIds: document.orderedIntentIds.toSorted(),
                  protectionIntentIds: [protectionIntentId],
                  entryFills,
                  entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                  protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
                  exitRequestedAt: null,
                  profitExitRequested: false,
                }),
              ).pipe(
                Effect.flatMap((portfolio) =>
                  portfolio.purpose === JevPurpose.Manage
                    ? Effect.succeed(portfolio)
                    : Effect.fail(
                        operationalError({
                          component: 'database',
                          operation: 'jev-position',
                          message: 'Expected managed portfolio',
                        }),
                      ),
                ),
                Effect.mapError((cause) =>
                  operationalError({
                    component: 'database',
                    operation: 'jev-position',
                    message: 'Could not decode managed portfolio fixture',
                    cause,
                  }),
                ),
              ),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )

    // Pre-entry modeled QQQ bracket (distinct from actual fill-anchored price) triggers ReanchorProtection.
    expect(qqqPlan.levels.stopPriceMicros).not.toBe(qqqProtection.stopPriceMicros)
    const drifted = buildState(
      qqqPlan.levels.stopPriceMicros,
      qqqPlan.levels.stopLimitPriceMicros,
      qqqPlan.levels.profitLimitPriceMicros,
    )
    const reanchorTracker: { reanchor?: boolean } = {}
    const reanchorResult = await runProtection(drifted, reanchorTracker)
    expect(reanchorResult._tag).toBe('PostMutationReconciliation')
    expect(reanchorTracker.reanchor).toBe(true)

    // Armed fill-anchored QQQ lets SMH emit OppositeBandExit while QQQ remains armed.
    const armed = buildState(qqqProtection.stopPriceMicros, qqqProtection.stopLimitPriceMicros)
    const exitResult = await runProtection(armed, {})
    if (exitResult._tag !== 'Ready' || exitResult.exitTarget === undefined)
      throw new Error(`Expected Ready with OppositeBandExit target, got ${JSON.stringify(exitResult)}`)
    expect(exitResult.exitTarget.reason).toBe(JevExitReason.OppositeBandExit)
    expect(exitResult.exitTarget.targetWeights).toEqual({ SMH: 0 })

    // Closing ExecutionDecisionDocument for v4 must pass ExecutionDecisionDocumentSchema validation.
    const closeReconciliation = {
      ...baseReconciliation,
      brokerState: armed,
      report: { ...baseReconciliation.report, reconciliation: armed.reconciliation },
      riskContext: {
        ...baseReconciliation.riskContext,
        authority: { ...baseReconciliation.riskContext.authority, updatedAt: reverse.observedAt },
        authorityObservedAt: reverse.observedAt,
      },
    }
    const closeBuilt = await Effect.runPromise(
      TestClock.setTime(Date.parse(reverse.observedAt)).pipe(
        Effect.andThen(
          prepareClosingExecutionCycleDecision({
            input: {
              accountId,
              authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy,
              intradayMarketData: {
                check: Effect.void,
                verifyReference: () => unused,
                loadSnapshot: (request) =>
                  Effect.succeed(Result.getOrThrow(constructStreamingSnapshot(reverse.cut, request))),
              },
            },
            preparation: startup,
            policy: riskPolicy,
            cycle,
            entryDocument: document,
            closeExpiresAt: '2026-09-04T20:00:00.000Z',
            reconcile: Effect.succeed(closeReconciliation),
            initialReconciliation: closeReconciliation,
            exitTarget: exitResult.exitTarget,
          }),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DecisionConstruction, {
              observe: constructObserveShadowDecision,
              execution: constructExecutionDecision,
            }),
            TestClock.layer(),
          ),
        ),
      ),
    )
    expect(Result.isSuccess(decodeExecutionDecisionDocument(closeBuilt.document))).toBe(true)
    expect(
      Result.isFailure(
        decodeExecutionDecisionDocument({
          ...closeBuilt.document,
          bindings: { ...closeBuilt.document.bindings, strategyProtocolHash: 'f'.repeat(64) },
        }),
      ),
    ).toBe(true)
  })
})

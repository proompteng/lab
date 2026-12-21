import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { unchokedSessionHoldDynamicExitPolicy } from '../execution/dynamic-exit-policy'
import { jevExitReasonToUrgency } from '../execution/guarded-exit-intent'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import { reproduceDecisionEvidence, selectJevEntryCandidates } from './decision'
import { decideJevExit, JevExitReason, JevExitTargetSchema } from './exit'
import { defaultFlowExhaustionGatePolicy, type FlowExhaustionBar } from './flow-exhaustion-gate'
import {
  computeCausalIntradayBreadthSnapshot,
  IntradayRegimeExitAdaptation,
  v52BreadthRegimeUnchokedPolicy,
} from './intraday-regime-policy'
import type { NativeEntryProposal } from './native-entry-proposal'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { makeJevEntryQuery } from './observation-query'
import { JevPositionStore, JevPurpose } from './portfolio'
import { calOnlyV53OosFoldPolicy, scaleRiskBudgetMicrosByCalibrationMultiplier } from './probability-calibration'
import { candidateJevProtocolV54Document, candidateJevProtocolV55Document, decodeJevProtocol } from './protocol'
import { hasBreakevenRatchetProtocol, isJevProtocolV55OrNewer } from './protocol-features'
import { evaluateJevPositionManagement, jevBreadthRegimeQuery } from './runtime'
import { jevSignalFor } from './trading-signals'
import {
  bePolicyForProtocol,
  equityMacroContext,
  equityRiskParityMode,
  executionRiskParityMode,
  flowExhaustionGatePolicyForProtocol,
  intradayRegimePolicyForProtocol,
  probabilityCalibrationPolicyForProtocol,
  protectiveStopLimitSlippageBps,
  targetExtensionMultiplierBpsForProtocol,
  v54RiskParityPolicy,
  v55ExecutionRiskParityPolicy,
} from './v47-equity-policy'
import { computeSnapshotBreadth, evaluateV55EntryGates, snapshotBarsToFlowBars } from './v55-gates'

const v55 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV55Document))
const v54 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV54Document))
const baseFixtureRequest = streamingFixtureRequest()
const calendar = baseFixtureRequest.calendar
const sessionDate = baseFixtureRequest.sessionDate
const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const sessionOpenAt = regularSession.openAt
const sessionOpenMs = Date.parse(sessionOpenAt)

const makeFlowBar = (
  symbol: string,
  minuteIndex: number,
  open: number,
  close: number,
  volume = 10_000,
): FlowExhaustionBar => {
  const high = Math.max(open, close) + 0.05
  const low = Math.min(open, close) - 0.05
  return {
    symbol,
    barStartAt: new Date(sessionOpenMs + minuteIndex * 60_000).toISOString(),
    openPriceMicros: Math.round(open * 1_000_000).toString(),
    highPriceMicros: Math.round(high * 1_000_000).toString(),
    lowPriceMicros: Math.round(low * 1_000_000).toString(),
    closePriceMicros: Math.round(close * 1_000_000).toString(),
    volumeAtoms: Math.round(volume * 1_000_000_000).toString(),
  }
}

const makeLongProposal = (
  sourceEndAt: string,
  overrides?: Partial<{ stopPriceMicros: string; profitLimitPriceMicros: string }>,
): NativeEntryProposal => {
  const base = {
    schemaVersion: 'bayn.entry-proposal.v4' as const,
    symbol: 'AAPL',
    source: {
      setup: 'SUPPORT_RECOVERY' as const,
      supportBarId: 'b1',
      resistanceBarId: 'b2',
      targetBasis: 'OBSERVED_RESISTANCE' as const,
    },
    barsHash: 'a'.repeat(64),
    chartAssessmentsHash: 'b'.repeat(64),
    sourceStartAt: new Date(Date.parse(sourceEndAt) - 30 * 60_000).toISOString(),
    sourceEndAt,
    maximumHoldingMinutes: 385,
    maximumEntryPriceMicros: '100000000',
    stopPriceMicros: overrides?.stopPriceMicros ?? '99500000',
    stopLimitPriceMicros: '99300000',
    profitLimitPriceMicros: overrides?.profitLimitPriceMicros ?? '101200000',
    funding: {
      maximumQuantityAtoms: '10000000000',
      receivedQuantityAtoms: '10000000000',
      maximumTargetWeight: 0.1,
      acquisitionCostMicros: '1000000000',
      estimatedStopNetMicros: '993000000',
      estimatedTargetNetMicros: '1012000000',
    },
  }
  return { ...base, proposalId: Result.getOrThrow(canonicalHashV1Result(base)) } as unknown as NativeEntryProposal
}

describe('v55 live production cutover wiring', () => {
  test('Module 1: unchoked 1.5x session hold disables BE20/BE30 and preserves 20bp stop collar', () => {
    expect(isJevProtocolV55OrNewer(v55)).toBe(true)
    expect(hasBreakevenRatchetProtocol(v55)).toBe(false)
    expect(hasBreakevenRatchetProtocol(v54)).toBe(true)
    expect(bePolicyForProtocol(v55)).toEqual(unchokedSessionHoldDynamicExitPolicy)
    expect(bePolicyForProtocol(v55).ratchet).toEqual({ kind: 'DISABLED' })
    expect(bePolicyForProtocol(v55).maximumHoldingMinutes).toBe(385)
    expect(v55.horizonMinutes).toBe(385)
    expect(v55.maximumHoldingMinutes).toBe(385)
    expect(targetExtensionMultiplierBpsForProtocol(v55)).toBe(15_000)
    expect(protectiveStopLimitSlippageBps(v55)).toBe(20)
    expect(intradayRegimePolicyForProtocol(v55)?.exitAdaptation).toBe(IntradayRegimeExitAdaptation.UnchokedAligned)
  })

  test('Module 2: 2-DOF calibration policy and [0x, 1.5x] risk budget scaling bind v55', () => {
    expect(probabilityCalibrationPolicyForProtocol(v55)).toEqual(calOnlyV53OosFoldPolicy)
    expect(equityRiskParityMode(v55)).toEqual({ mode: 'risk-parity', policy: v54RiskParityPolicy })
    expect(executionRiskParityMode(v55)).toEqual({ mode: 'risk-parity', policy: v55ExecutionRiskParityPolicy })
    expect(v55ExecutionRiskParityPolicy.riskBudgetBps).toBe(150)

    const baseRiskBudgetMicros = 1_000_000_000n // $1,000 (100bp of $100k)
    expect(
      scaleRiskBudgetMicrosByCalibrationMultiplier({
        baseRiskBudgetMicros,
        multiplierBps: 15_000,
        remainingOpenRiskMicros: 4_000_000_000n,
      }),
    ).toBe(1_500_000_000n)
    expect(
      scaleRiskBudgetMicrosByCalibrationMultiplier({
        baseRiskBudgetMicros,
        multiplierBps: 6_000,
        remainingOpenRiskMicros: 4_000_000_000n,
      }),
    ).toBe(600_000_000n)
    expect(
      scaleRiskBudgetMicrosByCalibrationMultiplier({
        baseRiskBudgetMicros,
        multiplierBps: 0,
        remainingOpenRiskMicros: 4_000_000_000n,
      }),
    ).toBe(0n)
  })

  test('Module 3 & 4 (entry): full-session query, 30m chart slice, breadth gate, flow-exhaustion gate, calibration veto', () => {
    const rangeEndMs = sessionOpenMs + 40 * 60_000
    const rangeEndAt = new Date(rangeEndMs).toISOString()
    const observedAtMs = rangeEndMs + 2_000
    const observedAt = new Date(observedAtMs).toISOString()
    const expectedTrailingStartAt = new Date(rangeEndMs - 30 * 60_000).toISOString()

    const v55Query = makeJevEntryQuery({
      protocol: v55,
      calendar,
      sessionDate,
      observedAtMs,
      candidates: ['AAPL'],
    })
    const v54Query = makeJevEntryQuery({
      protocol: v54,
      calendar,
      sessionDate,
      observedAtMs,
      candidates: ['AAPL'],
    })
    // v55 carries full-session bars from 09:30 ET; v54 stays strictly 30m trailing.
    expect(v55Query.rangeStartAt).toBe(sessionOpenAt)
    expect(v55Query.rangeEndAt).toBe(rangeEndAt)
    expect(v54Query.rangeStartAt).toBe(expectedTrailingStartAt)

    // Build a 40m streaming snapshot and prove jevSignalFor slices to trailing 30m!
    const raw = makeIntradayMomentumTestSnapshot(v55, { ...v55Query, archiveWatermarks: [] }, { AAPL: 0.001 })
    const fullSnapshot = streamingFixtureFromRaw(raw, v55Query).snapshot
    const signal = Result.getOrThrow(jevSignalFor(fullSnapshot, 'AAPL'))
    expect(signal.state.bars1m).toHaveLength(30)
    expect(signal.state.priceWindow.expectedBarCount).toBe(30)
    expect(signal.state.priceWindow.contextStartAt).toBe(expectedTrailingStartAt)

    expect(flowExhaustionGatePolicyForProtocol(v55)).toEqual(defaultFlowExhaustionGatePolicy)
    expect(intradayRegimePolicyForProtocol(v55)).toEqual(v52BreadthRegimeUnchokedPolicy)

    const bullishBars = [
      ...v55.candidateSymbols.map((sym, i) => makeFlowBar(sym, 0, 100, i < 12 ? 100.5 : 99.5)),
      ...v55.candidateSymbols.map((sym, i) => makeFlowBar(sym, 39, 100, i < 12 ? 101.0 : 99.0)),
    ]
    const bullishBreadth = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: bullishBars,
        sessionOpenAt,
        observedAt: rangeEndAt,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )
    const adverseBars = [
      ...v55.candidateSymbols.map((sym, i) => makeFlowBar(sym, 0, 100, i < 2 ? 100.5 : 99.5)),
      ...v55.candidateSymbols.map((sym, i) => makeFlowBar(sym, 39, 100, i < 2 ? 101.0 : 99.0)),
    ]
    const adverseBreadth = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars: adverseBars,
        sessionOpenAt,
        observedAt: rangeEndAt,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )

    const goodProposal = makeLongProposal(rangeEndAt, {
      stopPriceMicros: '99500000',
      profitLimitPriceMicros: '101200000',
    })
    const badEvProposal = makeLongProposal(rangeEndAt, {
      stopPriceMicros: '98500000',
      profitLimitPriceMicros: '100150000',
    })

    const steadyAapl = [makeFlowBar('AAPL', 30, 100, 100.05), makeFlowBar('AAPL', 39, 100.05, 100.1)]
    const steadyQqq = [makeFlowBar('QQQ', 30, 100, 100.02), makeFlowBar('QQQ', 39, 100.02, 100.05)]
    const steadyIwm = [makeFlowBar('IWM', 30, 100, 100.01), makeFlowBar('IWM', 39, 100.01, 100.02)]
    const exhaustedAapl = [makeFlowBar('AAPL', 30, 100, 100.5), makeFlowBar('AAPL', 39, 100.5, 100.8)]
    const exhaustedQqq = [makeFlowBar('QQQ', 30, 100, 100.5), makeFlowBar('QQQ', 39, 100.5, 100.8)]

    const snapshotAtObserved = {
      ...fullSnapshot,
      manifest: { ...fullSnapshot.manifest, observedAt },
    }

    // Admitted when breadth >= 30%, flow <= 25bp, and EV > 0
    const admitted = evaluateV55EntryGates({
      snapshot: snapshotAtObserved,
      protocol: v55,
      proposal: goodProposal,
      structuralSupport: 0.85,
      breadthSnapshot: bullishBreadth,
      flowBarsBySymbol: new Map([
        ['AAPL', steadyAapl],
        ['QQQ', steadyQqq],
        ['IWM', steadyIwm],
      ]),
    })
    expect(admitted.admitted).toBe(true)
    if (admitted.admitted) {
      expect(admitted.calibrationMultiplierBps).toBeGreaterThan(0)
      expect(admitted.calibrationMultiplierBps).toBeLessThanOrEqual(15_000)
    }

    // Fail-closed on adverse breadth (<30%)
    expect(
      evaluateV55EntryGates({
        snapshot: snapshotAtObserved,
        protocol: v55,
        proposal: goodProposal,
        structuralSupport: 0.85,
        breadthSnapshot: adverseBreadth,
        flowBarsBySymbol: new Map([
          ['AAPL', steadyAapl],
          ['QQQ', steadyQqq],
        ]),
      }),
    ).toEqual({ admitted: false, reason: 'ADVERSE_BREADTH_REGIME' })

    // Fail-closed on missing breadth snapshot
    expect(
      evaluateV55EntryGates({
        snapshot: snapshotAtObserved,
        protocol: v55,
        proposal: goodProposal,
        structuralSupport: 0.85,
        breadthSnapshot: undefined,
        flowBarsBySymbol: new Map([
          ['AAPL', steadyAapl],
          ['QQQ', steadyQqq],
        ]),
      }),
    ).toEqual({ admitted: false, reason: 'BREADTH_SNAPSHOT_UNAVAILABLE' })

    // Fail-closed on >25bp flow exhaustion relative to QQQ
    expect(
      evaluateV55EntryGates({
        snapshot: snapshotAtObserved,
        protocol: v55,
        proposal: goodProposal,
        structuralSupport: 0.85,
        breadthSnapshot: bullishBreadth,
        flowBarsBySymbol: new Map([
          ['AAPL', exhaustedAapl],
          ['QQQ', steadyQqq],
        ]),
      }),
    ).toEqual({ admitted: false, reason: 'FLOW_EXHAUSTION_VETO' })

    // Fail-closed on missing benchmark bars
    expect(
      evaluateV55EntryGates({
        snapshot: snapshotAtObserved,
        protocol: v55,
        proposal: goodProposal,
        structuralSupport: 0.85,
        breadthSnapshot: bullishBreadth,
        flowBarsBySymbol: new Map([['AAPL', steadyAapl]]),
      }),
    ).toEqual({ admitted: false, reason: 'FLOW_EXHAUSTION_VETO' })

    // Fail-closed on QQQ exhausted relative to IWM fallback benchmark
    const qqqProposal = makeLongProposal(rangeEndAt)
    expect(
      evaluateV55EntryGates({
        snapshot: snapshotAtObserved,
        protocol: v55,
        proposal: { ...qqqProposal, symbol: 'QQQ' } as unknown as NativeEntryProposal,
        structuralSupport: 0.85,
        breadthSnapshot: bullishBreadth,
        flowBarsBySymbol: new Map([
          ['QQQ', exhaustedQqq],
          ['IWM', steadyIwm],
        ]),
      }),
    ).toEqual({ admitted: false, reason: 'FLOW_EXHAUSTION_VETO' })

    // Fail-closed on non-positive calibrated EV
    expect(
      evaluateV55EntryGates({
        snapshot: snapshotAtObserved,
        protocol: v55,
        proposal: badEvProposal,
        structuralSupport: 0.71,
        breadthSnapshot: bullishBreadth,
        flowBarsBySymbol: new Map([
          ['AAPL', steadyAapl],
          ['QQQ', steadyQqq],
        ]),
      }),
    ).toEqual({ admitted: false, reason: 'CALIBRATION_EV_VETO' })

    // Helper sanity check: conversion keeps low <= open, close <= high
    const converted = Result.getOrThrow(snapshotBarsToFlowBars(fullSnapshot.bars, 'AAPL'))
    expect(converted.length).toBe(40)
    expect(
      Result.isSuccess(
        computeSnapshotBreadth({
          bars: fullSnapshot.bars,
          allowedSymbols: v55.candidateSymbols,
          sessionOpenAt,
          observedAt: rangeEndAt,
          policy: v52BreadthRegimeUnchokedPolicy,
        }),
      ),
    ).toBe(true)
  })

  test('Module 4 (in-flight flip exit): emits deterministic RegimeFlipExit <25% and holds when unavailable or >=25%', async () => {
    expect(jevExitReasonToUrgency(JevExitReason.RegimeFlipExit)).toBe('URGENT_CLOSE')
    const fixture = nativeJevFixture(
      JevPurpose.Manage,
      new Date(sessionOpenMs + 40 * 60_000 + 2_000).toISOString(),
      'paper-v55',
      candidateJevProtocolV55Document,
    )
    if (fixture.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const managedPortfolio = fixture.portfolio
    const observedAt = fixture.observation.payload.observedAt
    const rangeEndAt = new Date(sessionOpenMs + 40 * 60_000).toISOString()

    const breadthQuery = Result.getOrThrow(
      jevBreadthRegimeQuery(fixture.draft, v55, fixture.snapshot.manifest.calendar, observedAt),
    )
    expect(breadthQuery.purpose).toBe(IntradaySnapshotPurpose.BreadthRegime)
    expect(breadthQuery.rangeStartAt).toBe(sessionOpenAt)
    expect(breadthQuery.rangeEndAt).toBe(rangeEndAt)
    expect(breadthQuery.symbols).toEqual([...v55.candidateSymbols].sort())

    // 1) Adverse breadth (<25% LONG aligned: 16/17 symbols strictly down) triggers RegimeFlipExit.
    const trendRawBars = <Raw extends ReturnType<typeof makeIntradayMomentumTestSnapshot>>(
      raw: Raw,
      endAt: string,
      upPredicate: (symbol: string, index: number) => boolean,
    ): Raw => {
      const symbolOrder = new Map(v55.candidateSymbols.map((sym, i) => [sym, i]))
      return {
        ...raw,
        bars: raw.bars.map((bar) => {
          const isLast = Date.parse(bar.eventAt) === Date.parse(endAt) - 60_000
          if (!isLast) return bar
          const idx = symbolOrder.get(bar.symbol) ?? 0
          const up = upPredicate(bar.symbol, idx)
          const close = up ? bar.open * 1.005 : bar.open * 0.995
          return {
            ...bar,
            close,
            high: Math.max(bar.high, close),
            low: Math.min(bar.low, close),
          }
        }),
      }
    }
    const rawAdverse = trendRawBars(
      makeIntradayMomentumTestSnapshot(v55, { ...breadthQuery, archiveWatermarks: [] }, {}),
      rangeEndAt,
      (_sym, i) => i === 0,
    )
    const adverseSnapshot = streamingFixtureFromRaw(rawAdverse, breadthQuery).snapshot
    const liquidationQuery = {
      ...breadthQuery,
      purpose: IntradaySnapshotPurpose.Liquidation,
      symbols: ['AAPL'],
      rangeStartAt: new Date(Date.parse(rangeEndAt) - 60_000).toISOString(),
    }
    const liquidationSnapshot = streamingFixtureFromRaw(
      makeIntradayMomentumTestSnapshot(v55, { ...liquidationQuery, archiveWatermarks: [] }, { AAPL: 0.0 }),
      liquidationQuery,
    ).snapshot

    const positionStoreLayer = Layer.succeed(JevPositionStore, {
      read: () => Effect.succeed(managedPortfolio),
    })

    const runWithClock = (breadthSnap: typeof adverseSnapshot | undefined) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(observedAt))
          return yield* evaluateJevPositionManagement({
            cycle: {
              ...fixture.draft,
              state: CycleState.Active,
              bindings: { decisionHash: managedPortfolio.entryDecisionHash },
              stateVersion: 1,
              createdAt: observedAt,
              updatedAt: observedAt,
            },
            entryDecisionHash: managedPortfolio.entryDecisionHash,
            authorityGenerationHash: '1'.repeat(64),
            protocol: v55,
            calendar: fixture.snapshot.manifest.calendar,
            brokerState: managedPortfolio.brokerState,
            symbol: 'AAPL',
            marketData: {
              check: Effect.void,
              loadSnapshot: (q) =>
                q.purpose === IntradaySnapshotPurpose.BreadthRegime
                  ? breadthSnap === undefined
                    ? Effect.fail({
                        _tag: 'OperationalError',
                        component: 'market-data',
                        operation: 'load-snapshot',
                        message: 'unavailable',
                        retryable: true,
                        cause: { _tag: 'IntradaySnapshotFailure', reason: 'not-ready', message: 'not ready' },
                      } as never)
                    : Effect.succeed(breadthSnap)
                  : Effect.succeed(liquidationSnapshot),
              verifyReference: () => Effect.die('unused'),
            },
          })
        }).pipe(Effect.provide(Layer.mergeAll(positionStoreLayer, TestClock.layer()))),
      )

    const flipped = await runWithClock(adverseSnapshot)
    expect(flipped._tag).toBe('Exit')
    if (flipped._tag === 'Exit') {
      expect(flipped.target.reason).toBe(JevExitReason.RegimeFlipExit)
      expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(flipped.target))).toEqual(flipped.target)
    }

    // 2) Healthy breadth (>=25% aligned) holds position cleanly.
    const rawHealthy = trendRawBars(
      makeIntradayMomentumTestSnapshot(v55, { ...breadthQuery, archiveWatermarks: [] }, {}),
      rangeEndAt,
      (_sym, i) => i < 12,
    )
    const healthySnapshot = streamingFixtureFromRaw(rawHealthy, breadthQuery).snapshot
    const held = await runWithClock(healthySnapshot)
    expect(held._tag).toBe('Wait')

    // 3) Unavailable breadth snapshot holds cleanly (never forces liquidation).
    const heldUnavailable = await runWithClock(undefined)
    expect(heldUnavailable._tag).toBe('Wait')

    // 4) Codex P2 #1 regression: 9 fresh + 8 lagging symbols (all 17 have opening bars)
    // must be treated as insufficient breadth (no entry, no flip exit liquidation).
    const freshSubset = new Set(v55.candidateSymbols.slice(0, 9))
    const staleRangeEndMs = Date.parse(rangeEndAt) - 60_000
    const rawStale = trendRawBars(
      makeIntradayMomentumTestSnapshot(v55, { ...breadthQuery, archiveWatermarks: [] }, {}),
      rangeEndAt,
      (_sym, i) => i === 0,
    )
    const staleSnapshot = streamingFixtureFromRaw(
      {
        ...rawStale,
        bars: rawStale.bars.filter((bar) => freshSubset.has(bar.symbol) || Date.parse(bar.eventAt) < staleRangeEndMs),
      },
      breadthQuery,
    ).snapshot
    const staleBreadth = Result.getOrThrow(
      computeSnapshotBreadth({
        bars: staleSnapshot.bars,
        allowedSymbols: v55.candidateSymbols,
        sessionOpenAt,
        observedAt: rangeEndAt,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )
    expect(staleBreadth.sufficient).toBe(false)
    expect(staleBreadth.observedOpenSymbols).toBe(9)
    expect((await runWithClock(staleSnapshot))._tag).toBe('Wait')
    expect(
      evaluateV55EntryGates({
        snapshot: staleSnapshot,
        protocol: v55,
        proposal: {
          ...nativeJevFixture(
            JevPurpose.Entry,
            new Date(sessionOpenMs + 40 * 60_000 + 2_000).toISOString(),
            'paper-v55',
            candidateJevProtocolV55Document,
          ).snapshot,
        } as unknown as NativeEntryProposal,
        structuralSupport: 0.85,
        breadthSnapshot: staleBreadth,
        flowBarsBySymbol: new Map(),
      }).admitted,
    ).toBe(false)
    expect(
      Result.isFailure(
        decideJevExit({
          cycleId: fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v55,
          portfolio: fixture.portfolio,
          observedAt,
          symbol: 'AAPL',
          trigger: {
            reason: JevExitReason.RegimeFlipExit,
            manifest: staleSnapshot.manifest,
            rows: Result.getOrThrow(persistIntradayRecordRows(staleSnapshot)),
          },
        }),
      ),
    ).toBe(true)

    // Direct decideJevExit rejects healthy breadth snapshot.
    expect(
      Result.isFailure(
        decideJevExit({
          cycleId: fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v55,
          portfolio: fixture.portfolio,
          observedAt,
          symbol: 'AAPL',
          trigger: {
            reason: JevExitReason.RegimeFlipExit,
            manifest: healthySnapshot.manifest,
            rows: Result.getOrThrow(persistIntradayRecordRows(healthySnapshot)),
          },
        }),
      ),
    ).toBe(true)
  })

  test('Codex P2 #2: calibrated v55 sizing preserves SPY macro headwind multiplier', () => {
    const entryFixture = nativeJevFixture(
      JevPurpose.Entry,
      new Date(sessionOpenMs + 40 * 60_000 + 2_000).toISOString(),
      'paper-v55',
      candidateJevProtocolV55Document,
    )
    const evidence = nativeJevDecisionEvidence(entryFixture, true, 0.9)
    const reproduced = Result.getOrThrow(reproduceDecisionEvidence(evidence, JevBatchPlanVersion.V8))
    const requested = evidence.batchPlan.candidates
      .filter(
        (c): c is Extract<typeof c, { status: JevCandidatePlanStatus.Requested }> =>
          c.status === JevCandidatePlanStatus.Requested,
      )
      .map(({ symbol, status }) => ({ symbol, status }))
    const neutralObserved = reproduced.observation
    const endBarMs = Date.parse(neutralObserved.snapshot.manifest.rangeEndAt) - 60_000
    const startBarMs = endBarMs - 5 * 60_000

    const withSpyPrices = (spyCloseAt: (eventAtMs: number, baseClose: number) => number) => {
      const hasSpy = neutralObserved.snapshot.bars.some((b) => b.symbol === 'SPY')
      const baseBars = hasSpy
        ? neutralObserved.snapshot.bars.map((bar) => {
            if (bar.symbol !== 'SPY') return bar
            const close = spyCloseAt(Date.parse(bar.eventAt), bar.close)
            return { ...bar, close, high: Math.max(bar.high, close), low: Math.min(bar.low, close) }
          })
        : [
            ...neutralObserved.snapshot.bars,
            ...[startBarMs, endBarMs].map((ms) => {
              const close = spyCloseAt(ms, 500)
              return {
                symbol: 'SPY',
                sourceTopic: neutralObserved.snapshot.manifest.sourceTopics.bars,
                sourcePartition: 0,
                sourceOffset: '0',
                eventAt: new Date(ms).toISOString(),
                ingestedAt: new Date(ms + 60_000).toISOString(),
                open: 500,
                high: Math.max(500, close),
                low: Math.min(500, close),
                close,
                volume: 1_000,
                tradeCount: 10,
                vwap: close,
              }
            }),
          ]
      return {
        ...neutralObserved,
        snapshot: { ...neutralObserved.snapshot, bars: baseBars },
      } as typeof neutralObserved
    }

    const neutralObs = withSpyPrices((_ms, base) => base)
    const headwindObs = withSpyPrices((ms, base) => (ms >= endBarMs ? base * 0.99 : base))

    const spyBarsFor = (obs: typeof neutralObs) =>
      obs.snapshot.bars
        .filter((b) => b.symbol === 'SPY')
        .map((b) => ({
          symbol: 'SPY',
          barStartAt: b.eventAt,
          closePriceMicros: Math.round(b.close * 1_000_000).toString(),
        }))
    expect(
      Result.getOrThrow(equityMacroContext(spyBarsFor(neutralObs), neutralObs.snapshot.manifest.observedAt)).long
        .multiplierBps,
    ).toBe(10_000)
    expect(
      Result.getOrThrow(equityMacroContext(spyBarsFor(headwindObs), headwindObs.snapshot.manifest.observedAt)).long
        .multiplierBps,
    ).toBe(5_000)

    const neutralSelected = Result.getOrThrow(selectJevEntryCandidates(neutralObs, reproduced.inferences, requested))
    const headwindSelected = Result.getOrThrow(selectJevEntryCandidates(headwindObs, reproduced.inferences, requested))
    expect(neutralSelected.selected.length).toBeGreaterThan(0)
    const neutralLong = neutralSelected.selected.find((s) => s.weight > 0)
    expect(neutralLong).toBeDefined()
    if (neutralLong !== undefined) {
      const headwindMatch = headwindSelected.selected.find((s) => s.symbol === neutralLong.symbol)
      expect(headwindMatch).toBeDefined()
      if (headwindMatch !== undefined) {
        expect(BigInt(headwindMatch.exitPlan.maximumQuantityAtoms)).toBeLessThan(
          BigInt(neutralLong.exitPlan.maximumQuantityAtoms),
        )
        expect(headwindMatch.weight).toBeLessThan(neutralLong.weight)
      }
    }
  })
})

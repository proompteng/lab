import { describe, expect, test } from 'bun:test'

import type { MarketCalendarSession } from '../../broker/alpaca/model'
import { defaultXenonIntradayCorePolicy } from '../../strategy/xenon-intraday-core/policy'
import {
  selectObservedP2BasketLegs,
  selectObservedP2Candidates,
  type XenonObservedQuote,
  type XenonObservedRankedCandidate,
} from '../../strategy/xenon-intraday-core/observed-ranking'
import type { XenonSymbolMeta } from '../../strategy/xenon-intraday-core/signals'
import { portfolioRiskClusterForSymbol } from '../portfolio-risk-allocator'
import { JevCandidatePlanStatus, JevCandidateResultStatus, JevEntryExclusion, JevSourceExclusion } from '../batch'
import { JevFailure } from '../contract'
import { JevOutcome } from '../evidence'
import { candidateJevProtocolV60OrderFlowDocument } from '../protocol'
import { JevResolutionStatus } from '../resolution'
import {
  auditCandidateSelectionAttempt,
  auditSavedJevBatchAttempt,
  auditScheduledSessionExclusions,
  compileSetupSchedule,
  incumbentXenonServingPolicy,
} from './index'

const session: MarketCalendarSession = {
  date: '2026-12-31',
  openAt: '2026-12-31T14:30:00.000Z',
  closeAt: '2026-12-31T21:00:00.000Z',
}

const makeQuote = (mid: number, spreadBps: number, tobUsd = 50_000): XenonObservedQuote => {
  const half = (mid * spreadBps) / 20_000
  const bidPrice = mid - half
  const askPrice = mid + half
  return {
    bidPrice,
    askPrice,
    midPrice: 0.5 * (bidPrice + askPrice),
    spreadBps: ((askPrice - bidPrice) / (0.5 * (bidPrice + askPrice))) * 10_000,
    bidNotionalUsd: tobUsd,
    askNotionalUsd: tobUsd,
  }
}

const makeCandidate = (
  si: number,
  sym: string,
  cluster: XenonObservedRankedCandidate['cluster'],
  score: number,
): XenonObservedRankedCandidate => ({
  si,
  sym,
  cluster,
  px: 100,
  pinned: false,
  score,
  netRet30Bps: score * 100,
  spreadBps: 1,
  sideTobUsd: 50_000,
  technicalAllAvailable: true,
  technicalReadyCount: 14,
})

describe('candidate selection exclusion audit & reconciliation', () => {
  test('selectObservedP2BasketLegs emits exact displacements for cluster cap, core slot cap, ETF slot cap, and concentration preference', () => {
    const rankedCoreCandidates = [
      makeCandidate(0, 'NVDA', 'SEMICONDUCTORS', 0.9),
      makeCandidate(1, 'AMD', 'SEMICONDUCTORS', 0.8),
      makeCandidate(2, 'AAPL', 'MEGACAP_TECH', 0.7),
      makeCandidate(3, 'MSFT', 'MEGACAP_TECH', 0.6),
      makeCandidate(4, 'OTHER1', 'OTHER', 0.5),
    ]
    const rankedEtfCandidates = [
      makeCandidate(5, 'QQQ', 'BROAD_INDEX', 0.8),
      makeCandidate(6, 'IWM', 'BROAD_INDEX', 0.6),
    ]

    const result = selectObservedP2BasketLegs({
      side: 1,
      rankedCoreCandidates,
      rankedEtfCandidates,
    })

    expect(result.coreLegs.map((l) => l.sym)).toEqual(['NVDA', 'AAPL'])
    expect(result.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
    expect(result.displacements).toEqual([
      expect.objectContaining({
        symbol: 'AMD',
        category: 'RANK_DISPLACED',
        stage: 'CORE_CLUSTER_CAP',
        selectedSymbol: 'NVDA',
        displacedSymbol: 'AMD',
        cluster: 'SEMICONDUCTORS',
      }),
      expect.objectContaining({
        symbol: 'MSFT',
        category: 'RANK_DISPLACED',
        stage: 'CORE_SLOT_CAP',
        selectedSymbol: 'AAPL',
        displacedSymbol: 'MSFT',
        cluster: 'MEGACAP_TECH',
      }),
      expect.objectContaining({
        symbol: 'OTHER1',
        category: 'RANK_DISPLACED',
        stage: 'CORE_SLOT_CAP',
        selectedSymbol: 'AAPL',
        displacedSymbol: 'OTHER1',
        cluster: 'OTHER',
      }),
      expect.objectContaining({
        symbol: 'IWM',
        category: 'RANK_DISPLACED',
        stage: 'ETF_SLOT_CAP',
        selectedSymbol: 'QQQ',
        displacedSymbol: 'IWM',
        cluster: 'BROAD_INDEX',
      }),
    ])

    // Concentration preference swapping NVDA -> AMD emits CONCENTRATION_PREFERENCE and clears AMD displacement.
    const swapped = selectObservedP2BasketLegs({
      side: 1,
      rankedCoreCandidates: rankedCoreCandidates.slice(0, 3),
      rankedEtfCandidates: [rankedEtfCandidates[0]!],
      preferIndependent: (slots) =>
        slots.map((slot) => (slot.leader.sym === 'NVDA' ? slot.alternatives[0]! : slot.leader)),
    })
    expect(swapped.coreLegs.map((l) => l.sym)).toEqual(['AMD', 'AAPL'])
    expect(swapped.displacements.find((d) => d.symbol === 'AMD')).toBeUndefined()
    expect(swapped.displacements.find((d) => d.symbol === 'NVDA')).toMatchObject({
      category: 'RANK_DISPLACED',
      stage: 'CONCENTRATION_PREFERENCE',
      selectedSymbol: 'AMD',
      displacedSymbol: 'NVDA',
      cluster: 'SEMICONDUCTORS',
    })
  })

  test('selectObservedP2Candidates records first decisive exclusion per symbol across missing, spread, weak economics, and eligibility', () => {
    const syms: readonly XenonSymbolMeta[] = defaultXenonIntradayCorePolicy.candidateSymbols.map((symbol) => ({
      symbol,
      cluster: (portfolioRiskClusterForSymbol(symbol) ?? 'OTHER') as XenonSymbolMeta['cluster'],
      baseHalfSpreadBps: 1,
      tobUsd: 50_000,
    }))
    const n = syms.length
    const cm = Array<number>(n).fill(100.8)
    const c150 = Array<number>(n).fill(100)
    const valM = Array<boolean>(n).fill(true)
    const val150 = Array<boolean>(n).fill(true)
    const atr = Array<number>(n).fill(150)
    const dvol = Array<number>(n).fill(500_000_000)
    const quotes = Array<XenonObservedQuote | null>(n).fill(makeQuote(100.8, 1))
    const windowStats = Array.from({ length: n }, () => ({
      retRecentBps: 10,
      windowVwap: 100.5,
      windowDollarVolumeUsd: 10_000_000,
      pathEfficiency: 0.8,
    }))

    // Inject distinct first-decisive exclusions:
    const idxMissingBar = syms.findIndex((s) => s.symbol === 'COHR')
    const idxWideSpread = syms.findIndex((s) => s.symbol === 'MRVL')
    const idxWeakEdge = syms.findIndex((s) => s.symbol === 'MU')
    valM[idxMissingBar] = false
    quotes[idxWideSpread] = makeQuote(100.8, 40) // > 25bp spread cap
    cm[idxWeakEdge] = 100.05 // 5bp gross < 10bp net floor
    quotes[idxWeakEdge] = makeQuote(100.05, 1) // match bar close so quote-to-bar drift does not mask NET_SIGNAL
    windowStats[idxWeakEdge] = {
      retRecentBps: 10,
      windowVwap: 100.02,
      windowDollarVolumeUsd: 10_000_000,
      pathEfficiency: 0.8,
    }
    const selection = selectObservedP2Candidates({
      policy: defaultXenonIntradayCorePolicy,
      symbols: syms,
      cm,
      c150,
      valM,
      val150,
      atr,
      dvol,
      observed: { quotes, windowStats },
      eligibleCandidate: (symbol) => symbol !== 'AVGO',
      classifyIneligible: (symbol) =>
        symbol === 'AVGO' ? { category: 'OCCUPIED_SYMBOL', detail: 'Held in open position' } : undefined,
    })

    const bySymbol = new Map(selection.exclusions.map((e) => [e.symbol, e]))
    expect(bySymbol.get('COHR')).toMatchObject({ category: 'MISSING_DATA', stage: 'UNIVERSE_BAR' })
    expect(bySymbol.get('MRVL')).toMatchObject({ category: 'EXECUTION_CONSTRAINT', stage: 'SPREAD_CAP' })
    expect(bySymbol.get('MU')).toMatchObject({ category: 'WEAK_ECONOMICS', stage: 'NET_SIGNAL' })
    expect(bySymbol.get('AVGO')).toMatchObject({ category: 'OCCUPIED_SYMBOL', stage: 'ELIGIBILITY_GATE' })
    // Every selected leg must NOT appear in exclusions.
    for (const leg of [...selection.coreLegs, ...selection.etfLegs]) {
      expect(bySymbol.has(leg.sym)).toBe(false)
    }
    // Non-RANK_DISPLACED records omit selectedSymbol/displacedSymbol/cluster.
    expect(bySymbol.get('COHR')?.selectedSymbol).toBeUndefined()
    expect(bySymbol.get('MRVL')?.displacedSymbol).toBeUndefined()
  })

  test('auditScheduledSessionExclusions reconciles raw checks, deduplicates grace retries, tracks unplanned windows, and preserves UNKNOWN for retired inputs', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)

    const attempt1 = auditCandidateSelectionAttempt({
      cycleId: 'c1',
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'NO_TRADE',
      candidates: [
        { status: JevCandidatePlanStatus.Excluded, symbol: 'COHR', reason: JevSourceExclusion.NotReady },
        { status: JevCandidatePlanStatus.Excluded, symbol: 'MRVL', reason: JevSourceExclusion.Freshness },
        {
          status: JevCandidatePlanStatus.Excluded,
          symbol: 'AAPL',
          reason: JevEntryExclusion.ConcurrentPositionOccupied,
        },
        { status: JevCandidatePlanStatus.Excluded, symbol: 'AMD', reason: JevEntryExclusion.DeterministicSignal },
        { status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'QQQ' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'IWM' },
      ],
      results: [
        { status: JevCandidateResultStatus.Resolved, symbol: 'NVDA' },
        { status: JevCandidateResultStatus.Resolved, symbol: 'QQQ' },
        { status: JevCandidateResultStatus.Unattempted, symbol: 'IWM' },
      ],
      selectionExclusions: [
        {
          symbol: 'AMD',
          side: 'LONG',
          category: 'RANK_DISPLACED',
          stage: 'CORE_CLUSTER_CAP',
          detail: 'Displaced by cluster cap',
          cluster: 'SEMICONDUCTORS',
          selectedSymbol: 'NVDA',
          displacedSymbol: 'AMD',
        },
      ],
      plannedOrdersBySymbol: new Map([
        ['NVDA', { side: 'LONG', tag: 'P2_MID_SEMI' }],
        ['QQQ', { side: 'LONG', tag: 'P2_MID_ETF' }],
        ['IWM', { side: 'LONG', tag: 'P2_MID_ETF' }],
      ]),
      entryPlanRejections: {
        NVDA: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        QQQ: 'NO_FUNDED_CANDIDATES',
      },
    })

    // Grace retry at minute 46 repeats the same AMD/NVDA/QQQ opportunity + an unverified historical cut.
    const attempt2 = auditCandidateSelectionAttempt({
      cycleId: 'c2',
      rangeEndAt: '2026-12-31T15:17:00.000Z',
      originatingMinute: 45,
      signalMinute: 46,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: false,
      targetPlanStatus: 'PLANNED',
      selectedSymbols: ['QQQ'],
      candidates: [
        { status: JevCandidatePlanStatus.Excluded, symbol: 'AMD', reason: JevEntryExclusion.DeterministicSignal },
        { status: JevCandidatePlanStatus.Requested, symbol: 'QQQ' },
      ],
    })

    const summary = auditScheduledSessionExclusions({
      session,
      decisionDelaySeconds: protocol.decisionDelaySeconds,
      schedule,
      attempts: [attempt1, attempt2],
    })

    expect(summary.reconciled).toBe(true)
    expect(summary.totalRawCandidateChecks).toBe(9)
    expect(summary.totalSelectedRawChecks).toBe(1)
    expect(summary.verifiedReplayAttempts).toBe(1)
    expect(summary.unverifiedReplayAttempts).toBe(1)
    expect(summary.rawBatchPlanCounts).toEqual({
      requested: 4,
      excludedByReason: {
        'concurrent-position-occupied': 1,
        'deterministic-signal': 2,
        freshness: 1,
        'not-ready': 1,
      },
    })
    expect(summary.rawAttemptCounts.MISSING_DATA).toBe(1)
    expect(summary.rawAttemptCounts.FRESHNESS).toBe(1)
    expect(summary.rawAttemptCounts.EXECUTION_CONSTRAINT).toBe(0)
    expect(summary.rawAttemptCounts.OCCUPIED_SYMBOL).toBe(1)
    expect(summary.rawAttemptCounts.RANK_DISPLACED).toBe(1)
    expect(summary.rawAttemptCounts.JEV_REJECTION).toBe(1)
    expect(summary.rawAttemptCounts.EXPIRY).toBe(1)
    expect(summary.rawAttemptCounts.FUNDING_REJECTION).toBe(1)
    expect(summary.rawAttemptCounts.UNKNOWN).toBe(1)
    // Unverified historical AMD stays UNKNOWN and does NOT double-count as RANK_DISPLACED.
    expect(summary.rankDisplacementCohort).toEqual({
      distinctDisplacedAlternatives: 1,
      rawDisplacedChecks: 1,
      byStage: { CORE_CLUSTER_CAP: 1 },
      rankingExperimentSupported: true,
      verdict: 'SUPPORTED',
      inconclusiveReason: null,
    })
    expect(summary.displacedAlternatives).toHaveLength(1)
    expect(summary.displacedAlternatives[0]).toMatchObject({
      symbol: 'AMD',
      category: 'RANK_DISPLACED',
      stage: 'CORE_CLUSTER_CAP',
      selectedSymbol: 'NVDA',
      displacedSymbol: 'AMD',
    })
    expect(summary.unplannedWindows.length).toBeGreaterThan(0)
    expect(summary.unplannedWindows.length).toBe(summary.scheduledWindows.length - 1)
    expect(summary.prioritizedCauses[0]?.distinctOpportunities).toBeGreaterThan(0)
  })

  test('auditSavedJevBatchAttempt requires rangeEndAt on all-excluded plans instead of falling back to observedAt', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const allExcludedPlan = {
      cycleId: 'c3',
      observedAt: '2026-12-31T15:16:02.000Z',
      candidates: [
        {
          status: JevCandidatePlanStatus.Excluded as const,
          symbol: 'NVDA',
          reason: JevEntryExclusion.DeterministicSignal,
          message: 'No Xenon proposal',
        },
      ],
    } as unknown as Parameters<typeof auditSavedJevBatchAttempt>[0]['plan']

    expect(() =>
      auditSavedJevBatchAttempt({
        plan: allExcludedPlan,
        session,
        schedule,
        verifiedInputsAvailable: false,
      }),
    ).toThrow(/rangeEndAt/)

    const audit = auditSavedJevBatchAttempt({
      plan: allExcludedPlan,
      session,
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      schedule,
      verifiedInputsAvailable: false,
    })
    expect(audit.signalMinute).toBe(45)
    expect(audit.originatingMinute).toBe(45)
    expect(audit.exclusions[0]?.category).toBe('UNKNOWN')
  })

  test('saved PLANNED batch without entryPlanRejections retains UNKNOWN instead of inferring RANK_DISPLACED', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const rangeEndAt = '2026-12-31T15:16:00.000Z'
    const plan = {
      cycleId: 'c4',
      observedAt: '2026-12-31T15:16:02.000Z',
      candidates: [
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'NVDA',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'AMD',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'MSFT',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
      ],
    } as unknown as Parameters<typeof auditSavedJevBatchAttempt>[0]['plan']
    const result = {
      candidates: [
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'NVDA' },
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'AMD' },
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'MSFT' },
      ],
    } as unknown as NonNullable<Parameters<typeof auditSavedJevBatchAttempt>[0]['result']>

    for (const verifiedInputsAvailable of [false, true] as const) {
      const attempt = auditSavedJevBatchAttempt({
        plan,
        result,
        session,
        schedule,
        setupFamily: 'ROLLING',
        targetPlanStatus: 'PLANNED',
        selectedSymbols: ['NVDA'],
        verifiedInputsAvailable,
      })

      expect(attempt.selectedCount).toBe(1)
      expect(attempt.exclusions.map((entry) => entry.symbol)).toEqual(['AMD', 'MSFT'])
      for (const exclusion of attempt.exclusions) {
        expect(exclusion).toMatchObject({
          category: 'UNKNOWN',
          stage: 'UNRESOLVED_ATTEMPT',
        })
        expect(exclusion.selectedSymbol).toBeUndefined()
        expect(exclusion.displacedSymbol).toBeUndefined()
      }

      const summary = auditScheduledSessionExclusions({
        session,
        decisionDelaySeconds: protocol.decisionDelaySeconds,
        schedule,
        attempts: [attempt],
      })
      expect(summary.reconciled).toBe(true)
      expect(summary.rawAttemptCounts.RANK_DISPLACED).toBe(0)
      expect(summary.rawAttemptCounts.UNKNOWN).toBe(2)
      expect(summary.rankDisplacementCohort).toEqual({
        distinctDisplacedAlternatives: 0,
        rawDisplacedChecks: 0,
        byStage: {},
        rankingExperimentSupported: false,
        verdict: 'INCONCLUSIVE',
        inconclusiveReason: verifiedInputsAvailable ? 'NO_ELIGIBLE_RANK_DISPLACEMENT' : 'UNVERIFIED_REPLAY_INPUTS',
      })
    }
  })

  test('saved PLANNED batch with partial entryPlanRejections keeps absent candidates UNKNOWN and preserves explicit rejections', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const rangeEndAt = '2026-12-31T15:16:00.000Z'
    const plan = {
      cycleId: 'c5',
      observedAt: '2026-12-31T15:16:02.000Z',
      candidates: [
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'NVDA',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'AAPL',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'AMD',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'MSFT',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
      ],
    } as unknown as Parameters<typeof auditSavedJevBatchAttempt>[0]['plan']
    const result = {
      candidates: [
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'NVDA' },
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'AAPL' },
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'AMD' },
        { status: JevCandidateResultStatus.Resolved as const, symbol: 'MSFT' },
      ],
    } as unknown as NonNullable<Parameters<typeof auditSavedJevBatchAttempt>[0]['result']>

    const attempt = auditSavedJevBatchAttempt({
      plan,
      result,
      session,
      schedule,
      setupFamily: 'ROLLING',
      targetPlanStatus: 'PLANNED',
      selectedSymbols: ['NVDA'],
      entryPlanRejections: {
        AMD: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        MSFT: 'NO_FUNDED_CANDIDATES',
      },
      verifiedInputsAvailable: true,
    })

    const bySymbol = new Map(attempt.exclusions.map((entry) => [entry.symbol, entry]))
    expect(attempt.selectedCount).toBe(1)
    expect(bySymbol.has('NVDA')).toBe(false)
    expect(bySymbol.get('AAPL')).toMatchObject({ category: 'UNKNOWN', stage: 'UNRESOLVED_ATTEMPT' })
    expect(bySymbol.get('AMD')).toMatchObject({ category: 'JEV_REJECTION', stage: 'JEV_FILTER' })
    expect(bySymbol.get('MSFT')).toMatchObject({ category: 'FUNDING_REJECTION', stage: 'FUNDING_GATE' })

    const summary = auditScheduledSessionExclusions({
      session,
      decisionDelaySeconds: protocol.decisionDelaySeconds,
      schedule,
      attempts: [attempt],
    })
    expect(summary.reconciled).toBe(true)
    expect(summary.rankDisplacementCohort).toEqual({
      distinctDisplacedAlternatives: 0,
      rawDisplacedChecks: 0,
      byStage: {},
      rankingExperimentSupported: false,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'NO_ELIGIBLE_RANK_DISPLACEMENT',
    })
  })

  test('preserves verified RANK_DISPLACED positives and expiry/cutoff classifications while gating on verifiedInputsAvailable', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const selectionExclusions = [
      {
        symbol: 'AMD',
        side: 'LONG',
        category: 'RANK_DISPLACED',
        stage: 'CORE_CLUSTER_CAP',
        detail: 'Displaced by cluster cap',
        cluster: 'SEMICONDUCTORS',
        selectedSymbol: 'NVDA',
        displacedSymbol: 'AMD',
      },
    ] as const

    const verified = auditCandidateSelectionAttempt({
      cycleId: 'c6',
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'PLANNED',
      selectedSymbols: ['NVDA'],
      candidates: [
        { status: JevCandidatePlanStatus.Excluded, symbol: 'AMD', reason: JevEntryExclusion.DeterministicSignal },
        { status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'IWM' },
      ],
      results: [{ status: JevCandidateResultStatus.Unattempted, symbol: 'IWM' }],
      selectionExclusions,
    })
    const verifiedBySymbol = new Map(verified.exclusions.map((entry) => [entry.symbol, entry]))
    expect(verifiedBySymbol.get('AMD')).toMatchObject({
      category: 'RANK_DISPLACED',
      stage: 'CORE_CLUSTER_CAP',
      selectedSymbol: 'NVDA',
      displacedSymbol: 'AMD',
    })
    expect(verifiedBySymbol.get('IWM')).toMatchObject({ category: 'EXPIRY', stage: 'BATCH_UNATTEMPTED_EXPIRY' })
    expect(
      auditScheduledSessionExclusions({
        session,
        decisionDelaySeconds: protocol.decisionDelaySeconds,
        schedule,
        attempts: [verified],
      }).rankDisplacementCohort,
    ).toEqual({
      distinctDisplacedAlternatives: 1,
      rawDisplacedChecks: 1,
      byStage: { CORE_CLUSTER_CAP: 1 },
      rankingExperimentSupported: true,
      verdict: 'SUPPORTED',
      inconclusiveReason: null,
    })

    const unverified = auditCandidateSelectionAttempt({
      cycleId: 'c7',
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: false,
      targetPlanStatus: 'BLOCKED',
      targetPlanReason: 'SUBMISSION_CUTOFF_REACHED',
      selectedSymbols: ['NVDA'],
      candidates: [
        { status: JevCandidatePlanStatus.Excluded, symbol: 'AMD', reason: JevEntryExclusion.DeterministicSignal },
        { status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' },
      ],
      selectionExclusions,
    })
    const unverifiedBySymbol = new Map(unverified.exclusions.map((entry) => [entry.symbol, entry]))
    expect(unverifiedBySymbol.get('AMD')).toMatchObject({
      category: 'UNKNOWN',
      stage: 'HISTORICAL_INPUT_UNAVAILABLE',
    })
    expect(unverifiedBySymbol.get('NVDA')).toMatchObject({
      category: 'EXPIRY',
      stage: 'SUBMISSION_CUTOFF_REACHED',
    })
    expect(
      auditScheduledSessionExclusions({
        session,
        decisionDelaySeconds: protocol.decisionDelaySeconds,
        schedule,
        attempts: [unverified],
      }).rankDisplacementCohort,
    ).toEqual({
      distinctDisplacedAlternatives: 0,
      rawDisplacedChecks: 0,
      byStage: {},
      rankingExperimentSupported: false,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'UNVERIFIED_REPLAY_INPUTS',
    })
  })

  test('classifies abandoned and inference-failed results, handles zero-attempt sessions, and bounds 210m early-close matching', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const earlyClose: MarketCalendarSession = {
      date: '2026-11-27',
      openAt: '2026-11-27T14:30:00.000Z',
      closeAt: '2026-11-27T18:00:00.000Z',
    }

    const emptySummary = auditScheduledSessionExclusions({
      session: earlyClose,
      decisionDelaySeconds: protocol.decisionDelaySeconds,
      schedule,
      attempts: [],
    })
    expect(emptySummary.reconciled).toBe(true)
    expect(emptySummary.unplannedWindows.length).toBe(emptySummary.scheduledWindows.length)
    expect(emptySummary.rankDisplacementCohort).toEqual({
      distinctDisplacedAlternatives: 0,
      rawDisplacedChecks: 0,
      byStage: {},
      rankingExperimentSupported: false,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'NO_OBSERVED_ATTEMPTS',
    })

    const attempt = auditCandidateSelectionAttempt({
      cycleId: 'c8',
      rangeEndAt: '2026-11-27T18:01:00.000Z',
      originatingMinute: null,
      signalMinute: 210,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'NO_TRADE',
      candidates: [
        { status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'AMD' },
      ],
      results: [
        { status: JevCandidateResultStatus.Resolved, symbol: 'NVDA', abandoned: true },
        { status: JevCandidateResultStatus.Resolved, symbol: 'AMD', inferenceFailed: true },
      ],
    })
    const bySymbol = new Map(attempt.exclusions.map((e) => [e.symbol, e]))
    expect(bySymbol.get('NVDA')).toMatchObject({ category: 'EXPIRY', stage: 'BATCH_ABANDONED_EXPIRY' })
    expect(bySymbol.get('AMD')).toMatchObject({ category: 'JEV_INFERENCE_FAILURE', stage: 'JEV_INFERENCE_FAILED' })

    // Minute 210 is out of bounds for a 210m early-close session, so every scheduled window stays unplanned.
    const earlySummary = auditScheduledSessionExclusions({
      session: earlyClose,
      decisionDelaySeconds: protocol.decisionDelaySeconds,
      schedule,
      attempts: [attempt],
    })
    expect(earlySummary.reconciled).toBe(true)
    expect(earlySummary.unplannedWindows.length).toBe(earlySummary.scheduledWindows.length)
    expect(earlySummary.rawStageCounts).toEqual({
      BATCH_ABANDONED_EXPIRY: 1,
      JEV_INFERENCE_FAILED: 1,
    })
  })

  test('verifies authorized selected symbols only, blocks Excluded from selectedCount, and classifies dropped/blocked strategy selections', () => {
    // 1) Excluded candidate cannot be counted as selected even if listed in selectedSymbols;
    //    strategy-selected leg dropped from authorized selectedSymbols classifies as FUNDING_REJECTION/TARGET_PLAN_DROPPED.
    const plannedAttempt = auditCandidateSelectionAttempt({
      cycleId: 'c9',
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'PLANNED',
      selectedSymbols: ['NVDA', 'AAPL'],
      strategySelectedSymbols: ['NVDA', 'AMD'],
      candidates: [
        {
          status: JevCandidatePlanStatus.Excluded,
          symbol: 'AAPL',
          reason: JevEntryExclusion.ConcurrentPositionOccupied,
        },
        { status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'AMD' },
      ],
    })
    expect(plannedAttempt.selectedCount).toBe(1)
    expect(plannedAttempt.totalChecks).toBe(3)
    const plannedBySymbol = new Map(plannedAttempt.exclusions.map((e) => [e.symbol, e]))
    expect(plannedBySymbol.get('AAPL')).toMatchObject({
      category: 'OCCUPIED_SYMBOL',
      stage: 'BATCH_PLAN_CONCURRENT_POSITION_OCCUPIED',
    })
    expect(plannedBySymbol.get('AMD')).toMatchObject({
      category: 'FUNDING_REJECTION',
      stage: 'TARGET_PLAN_DROPPED',
    })

    // 2) BLOCKED batch with strategySelectedSymbols and risk-block reason emits zero selectedCount and FUNDING_REJECTION/<reason>.
    const blockedAttempt = auditCandidateSelectionAttempt({
      cycleId: 'c10',
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'BLOCKED',
      targetPlanReason: 'MAX_OPEN_RISK',
      selectedSymbols: [],
      strategySelectedSymbols: ['NVDA'],
      candidates: [{ status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' }],
    })
    expect(blockedAttempt.selectedCount).toBe(0)
    expect(blockedAttempt.exclusions).toMatchObject([
      {
        symbol: 'NVDA',
        category: 'FUNDING_REJECTION',
        stage: 'MAX_OPEN_RISK',
      },
    ])
  })

  test('classifies failed inference receipt ahead of generic entry-plan rejections while preserving JEV_FILTER for non-failed outcomes', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const rangeEndAt = '2026-12-31T15:16:00.000Z'

    // Direct attempt check across both UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS and NO_FUNDED_CANDIDATES.
    const direct = auditCandidateSelectionAttempt({
      cycleId: 'c11',
      rangeEndAt,
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'NO_TRADE',
      entryPlanRejections: {
        NVDA: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        AMD: 'NO_FUNDED_CANDIDATES',
        MSFT: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
      },
      candidates: [
        { status: JevCandidatePlanStatus.Requested, symbol: 'NVDA' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'AMD' },
        { status: JevCandidatePlanStatus.Requested, symbol: 'MSFT' },
      ],
      results: [
        { status: JevCandidateResultStatus.Resolved, symbol: 'NVDA', inferenceFailed: true },
        { status: JevCandidateResultStatus.Resolved, symbol: 'AMD', inferenceFailed: true },
        { status: JevCandidateResultStatus.Resolved, symbol: 'MSFT', inferenceFailed: false },
      ],
    })
    const directBySymbol = new Map(direct.exclusions.map((entry) => [entry.symbol, entry]))
    expect(directBySymbol.get('NVDA')).toMatchObject({
      category: 'JEV_INFERENCE_FAILURE',
      stage: 'JEV_INFERENCE_FAILED',
    })
    expect(directBySymbol.get('AMD')).toMatchObject({
      category: 'JEV_INFERENCE_FAILURE',
      stage: 'JEV_INFERENCE_FAILED',
    })
    expect(directBySymbol.get('MSFT')).toMatchObject({ category: 'JEV_REJECTION', stage: 'JEV_FILTER' })

    // End-to-end saved batch attempt path with Resolved receipt.outcome.status === JevOutcome.Failed.
    const plan = {
      cycleId: 'c12',
      observedAt: '2026-12-31T15:16:02.000Z',
      candidates: [
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'NVDA',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
        {
          status: JevCandidatePlanStatus.Requested as const,
          symbol: 'MSFT',
          request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
        },
      ],
    } as unknown as Parameters<typeof auditSavedJevBatchAttempt>[0]['plan']
    const result = {
      candidates: [
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'NVDA',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: { outcome: { status: JevOutcome.Failed, failure: JevFailure.Transport } },
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'MSFT',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: {
            outcome: {
              status: JevOutcome.Completed,
              completion: {
                jev: { status: 'RECEIVED' },
                handoff: { disposition: { status: 'READY' } },
              },
            },
          },
        },
      ],
    } as unknown as NonNullable<Parameters<typeof auditSavedJevBatchAttempt>[0]['result']>

    const saved = auditSavedJevBatchAttempt({
      plan,
      result,
      session,
      schedule,
      setupFamily: 'ROLLING',
      targetPlanStatus: 'NO_TRADE',
      entryPlanRejections: {
        NVDA: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        MSFT: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
      },
      verifiedInputsAvailable: true,
    })
    const savedBySymbol = new Map(saved.exclusions.map((entry) => [entry.symbol, entry]))
    expect(savedBySymbol.get('NVDA')).toMatchObject({
      category: 'JEV_INFERENCE_FAILURE',
      stage: 'JEV_INFERENCE_FAILED',
    })
    expect(savedBySymbol.get('MSFT')).toMatchObject({ category: 'JEV_REJECTION', stage: 'JEV_FILTER' })
  })

  test('classifies every receipt failure and expiry shape accurately without miscounting them as JEV_REJECTION', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const rangeEndAt = '2026-12-31T15:16:00.000Z'
    const symbols = ['NVDA', 'AMD', 'MSFT', 'AAPL', 'META', 'QQQ', 'IWM', 'AVGO'] as const
    const plan = {
      cycleId: 'c13',
      observedAt: '2026-12-31T15:16:02.000Z',
      candidates: symbols.map((symbol) => ({
        status: JevCandidatePlanStatus.Requested as const,
        symbol,
        request: { request: { numericalState: { session: { completedBarWindowEndsAt: rangeEndAt } } } },
      })),
    } as unknown as Parameters<typeof auditSavedJevBatchAttempt>[0]['plan']

    const result = {
      candidates: [
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'NVDA',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: { outcome: { status: JevOutcome.Failed, failure: JevFailure.Transport } },
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'AMD',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: { outcome: { status: JevOutcome.Failed, failure: JevFailure.NotDispatched } },
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'MSFT',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: {
            outcome: {
              status: JevOutcome.Completed,
              completion: {
                jev: { status: 'FAILED', failure: JevFailure.Status },
                handoff: { disposition: { status: 'READY' } },
              },
            },
          },
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'AAPL',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: {
            outcome: {
              status: JevOutcome.Completed,
              completion: {
                jev: { status: 'NOT_DISPATCHED' },
                handoff: { disposition: { status: 'READY' } },
              },
            },
          },
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'META',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: {
            outcome: {
              status: JevOutcome.Completed,
              completion: {
                jev: { status: 'NOT_REQUESTED' },
                handoff: { disposition: { status: 'VISUAL_FAILED' } },
              },
            },
          },
        },
        {
          status: JevCandidateResultStatus.Unattempted as const,
          symbol: 'QQQ',
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'IWM',
          resolution: { status: JevResolutionStatus.Abandoned },
          receipt: null,
        },
        {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: 'AVGO',
          resolution: { status: JevResolutionStatus.Recorded },
          receipt: {
            outcome: {
              status: JevOutcome.Completed,
              completion: {
                jev: { status: 'RECEIVED' },
                handoff: { disposition: { status: 'READY' } },
              },
            },
          },
        },
      ],
    } as unknown as NonNullable<Parameters<typeof auditSavedJevBatchAttempt>[0]['result']>

    const attempt = auditSavedJevBatchAttempt({
      plan,
      result,
      session,
      schedule,
      setupFamily: 'ROLLING',
      targetPlanStatus: 'NO_TRADE',
      entryPlanRejections: Object.fromEntries(symbols.map((sym) => [sym, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'])),
      verifiedInputsAvailable: true,
    })

    const bySymbol = new Map(attempt.exclusions.map((entry) => [entry.symbol, entry]))
    expect(bySymbol.get('NVDA')).toMatchObject({
      category: 'JEV_INFERENCE_FAILURE',
      stage: 'JEV_INFERENCE_FAILED',
    })
    expect(bySymbol.get('AMD')).toMatchObject({
      category: 'EXPIRY',
      stage: 'JEV_NOT_DISPATCHED_EXPIRY',
    })
    expect(bySymbol.get('MSFT')).toMatchObject({
      category: 'JEV_INFERENCE_FAILURE',
      stage: 'JEV_INFERENCE_FAILED',
    })
    expect(bySymbol.get('AAPL')).toMatchObject({
      category: 'EXPIRY',
      stage: 'JEV_NOT_DISPATCHED_EXPIRY',
    })
    expect(bySymbol.get('META')).toMatchObject({
      category: 'JEV_INFERENCE_FAILURE',
      stage: 'JEV_INFERENCE_FAILED',
    })
    expect(bySymbol.get('QQQ')).toMatchObject({
      category: 'EXPIRY',
      stage: 'BATCH_UNATTEMPTED_EXPIRY',
    })
    expect(bySymbol.get('IWM')).toMatchObject({
      category: 'EXPIRY',
      stage: 'BATCH_ABANDONED_EXPIRY',
    })
    expect(bySymbol.get('AVGO')).toMatchObject({
      category: 'JEV_REJECTION',
      stage: 'JEV_FILTER',
    })

    const summary = auditScheduledSessionExclusions({
      session,
      decisionDelaySeconds: protocol.decisionDelaySeconds,
      schedule,
      attempts: [attempt],
    })
    expect(summary.reconciled).toBe(true)
    expect(summary.rawAttemptCounts.JEV_INFERENCE_FAILURE).toBe(3)
    expect(summary.distinctOpportunityCounts.JEV_INFERENCE_FAILURE).toBe(3)
    expect(summary.rawAttemptCounts.EXPIRY).toBe(4)
    expect(summary.distinctOpportunityCounts.EXPIRY).toBe(4)
    expect(summary.rawAttemptCounts.JEV_REJECTION).toBe(1)
    expect(summary.distinctOpportunityCounts.JEV_REJECTION).toBe(1)
    expect(summary.rawStageCounts).toEqual({
      BATCH_ABANDONED_EXPIRY: 1,
      BATCH_UNATTEMPTED_EXPIRY: 1,
      JEV_FILTER: 1,
      JEV_INFERENCE_FAILED: 3,
      JEV_NOT_DISPATCHED_EXPIRY: 2,
    })
  })

  test('deduplicates mixed retry outcomes accurately across grace minutes without counting failures or recovered selections as JEV_REJECTION', () => {
    const protocol = candidateJevProtocolV60OrderFlowDocument
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const plannedOrders = new Map([
      ['AAA', { side: 'LONG' as const, tag: 'P2_MID_SEMI' }],
      ['BBB', { side: 'LONG' as const, tag: 'P2_MID_SEMI' }],
      ['CCC', { side: 'LONG' as const, tag: 'P2_MID_SEMI' }],
      ['DDD', { side: 'LONG' as const, tag: 'P2_MID_SEMI' }],
      ['EEE', { side: 'LONG' as const, tag: 'P2_MID_SEMI' }],
    ])
    const candidates = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'].map((symbol) => ({
      status: JevCandidatePlanStatus.Requested as const,
      symbol,
    }))

    // Attempt 1 (minute 45):
    // - AAA: inference failure -> later valid Jev rejection on retry
    // - BBB: inference failure -> later SELECTED on retry
    // - CCC: inference failure -> later unattempted expiry on retry
    // - DDD: unattempted expiry -> later valid Jev rejection on retry
    // - EEE: inference failure -> repeats inference failure on retry
    const attempt1 = auditCandidateSelectionAttempt({
      cycleId: 'retry-1',
      rangeEndAt: '2026-12-31T15:16:00.000Z',
      originatingMinute: 45,
      signalMinute: 45,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'NO_TRADE',
      candidates,
      plannedOrdersBySymbol: plannedOrders,
      entryPlanRejections: {
        AAA: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        BBB: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        CCC: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        EEE: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
      },
      results: [
        { status: JevCandidateResultStatus.Resolved, symbol: 'AAA', inferenceFailed: true },
        { status: JevCandidateResultStatus.Resolved, symbol: 'BBB', inferenceFailed: true },
        { status: JevCandidateResultStatus.Resolved, symbol: 'CCC', inferenceFailed: true },
        { status: JevCandidateResultStatus.Unattempted, symbol: 'DDD' },
        { status: JevCandidateResultStatus.Resolved, symbol: 'EEE', inferenceFailed: true },
      ],
    })

    // Attempt 2 (grace minute 46, same originatingMinute 45).
    const attempt2 = auditCandidateSelectionAttempt({
      cycleId: 'retry-2',
      rangeEndAt: '2026-12-31T15:17:00.000Z',
      originatingMinute: 45,
      signalMinute: 46,
      setupFamily: 'ROLLING',
      verifiedInputsAvailable: true,
      targetPlanStatus: 'PLANNED',
      selectedSymbols: ['BBB'],
      candidates,
      plannedOrdersBySymbol: plannedOrders,
      entryPlanRejections: {
        AAA: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        DDD: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
        EEE: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
      },
      results: [
        { status: JevCandidateResultStatus.Resolved, symbol: 'AAA', inferenceFailed: false },
        { status: JevCandidateResultStatus.Resolved, symbol: 'BBB', inferenceFailed: false },
        { status: JevCandidateResultStatus.Unattempted, symbol: 'CCC' },
        { status: JevCandidateResultStatus.Resolved, symbol: 'DDD', inferenceFailed: false },
        { status: JevCandidateResultStatus.Resolved, symbol: 'EEE', inferenceFailed: true },
      ],
    })

    const summary = auditScheduledSessionExclusions({
      session,
      decisionDelaySeconds: protocol.decisionDelaySeconds,
      schedule,
      attempts: [attempt1, attempt2],
    })

    expect(summary.reconciled).toBe(true)
    expect(summary.totalRawCandidateChecks).toBe(10)
    expect(summary.totalSelectedRawChecks).toBe(1)
    expect(summary.rawAttemptCounts.JEV_INFERENCE_FAILURE).toBe(5)
    expect(summary.rawAttemptCounts.EXPIRY).toBe(2)
    expect(summary.rawAttemptCounts.JEV_REJECTION).toBe(2)
    // Distinct outcomes:
    // - AAA -> JEV_REJECTION
    // - BBB -> suppressed (selected on retry)
    // - CCC -> JEV_INFERENCE_FAILURE (takes precedence over pre-judgment expiry)
    // - DDD -> JEV_REJECTION (takes precedence over pre-judgment expiry)
    // - EEE -> JEV_INFERENCE_FAILURE (never promoted to JEV_REJECTION)
    expect(summary.distinctOpportunityCounts.JEV_REJECTION).toBe(2)
    expect(summary.distinctOpportunityCounts.JEV_INFERENCE_FAILURE).toBe(2)
    expect(summary.distinctOpportunityCounts.EXPIRY).toBe(0)
  })
})

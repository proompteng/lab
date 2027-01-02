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
import { candidateJevProtocolV60OrderFlowDocument } from '../protocol'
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
    expect(summary.rawAttemptCounts.MISSING_DATA).toBe(1)
    expect(summary.rawAttemptCounts.EXECUTION_CONSTRAINT).toBe(1)
    expect(summary.rawAttemptCounts.OCCUPIED_SYMBOL).toBe(1)
    expect(summary.rawAttemptCounts.RANK_DISPLACED).toBe(1)
    expect(summary.rawAttemptCounts.JEV_REJECTION).toBe(1)
    expect(summary.rawAttemptCounts.EXPIRY).toBe(1)
    expect(summary.rawAttemptCounts.FUNDING_REJECTION).toBe(1)
    expect(summary.rawAttemptCounts.UNKNOWN).toBe(1)
    // Unverified historical AMD stays UNKNOWN and does NOT double-count as RANK_DISPLACED.
    expect(summary.rankDisplacementCohort).toEqual({
      distinctDisplacedAlternatives: 1,
      byStage: { CORE_CLUSTER_CAP: 1 },
      rankingExperimentSupported: true,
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
})

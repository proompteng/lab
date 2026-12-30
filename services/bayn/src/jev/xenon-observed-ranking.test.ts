import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  AssetStatus,
  BrokerRead,
  MarketCalendarObservationSchema,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { normalizeAccountConfigurationResult, normalizeAssetResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { BaynFeatureFlagsStatic } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../observe-composition/decision-builder/entry-observation'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder/planning'
import { observeNativeEntry } from '../observe-composition/entry-observation'
import type { ReconciliationPassResult } from '../reconciler'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeRegisteredJevExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { TargetPlanStatus } from '../target-planner/model'
import { provenance } from '../testing/runtime-fixtures'
import {
  JevBatchStore,
  retainJevBatchPreparation,
  retainedJevBatchPreparation,
  type JevBatchEvidence,
} from './batch-evaluation'
import { JevClientLive } from './client'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from './evaluation'
import { JevInferenceWorkStore } from './inference-work'
import { compileJevEntry, JevAwaitingEvidence, jevPricingQuery, loadNativeEntryObservation } from './runtime'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'

import { Authority, KillState, OrderSide, type Fill } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion, legacyFillSchemaVersion } from '../execution/legacy-wire'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { TechnicalReadiness } from '../market-data/features/technical-contract'
import type { IntradayBar } from '../market-data/intraday/model'
import { quantityScale } from '../quantity'
import { JevCandidatePlanStatus, JevEntryExclusion, prepareJevBatchPlan } from './batch'
import { prepareJevEvaluationRequest } from './evidence'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
} from './protocol'
import {
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  resolveXenonV59LiveSignalOptions,
  xenonV59RequestFromObservation,
  type JevTradingSignalOptions,
} from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { lintV59XenonJevRequest } from './v59-xenon-jev-questions'
import { ObservedMarketSchema, type ObservedMarket } from './xenon-observed-market'
import {
  attachTechnicalFeatureToCut,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  requestedCandidateSymbols,
  xenonTestSession,
  type RawFixtureQuote,
} from './xenon-observed.test-support'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  normalizedXenonHoldings,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
} from './xenon-risk.test-support'
import { nativeJevCycleDraft, xenonOpeningPortfolioAt } from './native.test-support'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrdersWithFeatures, xenonOrders } from './xenon-signals'

const { calendar, sessionDate, openAt: open, openMs, at } = xenonTestSession

const priorDates = [
  '2026-08-21',
  '2026-08-24',
  '2026-08-25',
  '2026-08-26',
  '2026-08-27',
  '2026-08-28',
  '2026-08-31',
  '2026-09-01',
  '2026-09-02',
  '2026-09-03',
] as const

const makeQuote = (
  symbol: string,
  midPrice: number,
  spreadBps: number,
  bidSize: number,
  askSize: number,
  eventAt: string,
  ingestedAt = eventAt,
) => {
  const half = (midPrice * spreadBps) / 20_000
  return {
    symbol,
    bidPrice: midPrice - half,
    askPrice: midPrice + half,
    bidSize,
    askSize,
    eventAt,
    ingestedAt,
  }
}

const makeObservation = (options: {
  readonly minute: number
  readonly protocol?:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV58Document
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly defaultRet30Bps?: number
  readonly spreadBps?: Readonly<Record<string, number>>
  readonly defaultSpreadBps?: number
  readonly bidSize?: Readonly<Record<string, number>>
  readonly askSize?: Readonly<Record<string, number>>
  readonly quoteEventAt?: Readonly<Record<string, string>>
  readonly quoteIngestedAt?: Readonly<Record<string, string>>
  readonly crossedQuotes?: readonly string[]
  readonly omitQuotes?: readonly string[]
  readonly candidateExclusions?: readonly {
    readonly symbol: string
    readonly reason: 'not-ready' | 'freshness'
    readonly message: string
  }[]
  readonly observedAt?: string
  readonly maximumQuoteAgeMs?: number
  readonly protocolMaxQuoteAgeMs?: number
  readonly omitBarMinutes?: Readonly<Record<string, readonly number[]>>
  readonly barEventAtOverrides?: Readonly<Record<string, Readonly<Record<number, string>>>>
  readonly barOpenOverrides?: readonly {
    readonly symbol: string
    readonly minute: number
    readonly open: number
  }[]
  readonly barVolumeOverrides?: readonly {
    readonly symbol: string
    readonly minute: number
    readonly volume: number
  }[]
  readonly quoteOverrides?: Readonly<
    Record<
      string,
      {
        readonly symbol?: string
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize: number
        readonly askSize: number
        readonly eventAt: string
        readonly ingestedAt?: string
      }
    >
  >
  readonly barOverrides?: readonly {
    readonly symbol: string
    readonly minute: number
    readonly open?: number
    readonly high?: number
    readonly low?: number
    readonly close: number
    readonly volume?: number
    readonly vwap?: number | null
    readonly ingestedAt?: string
    readonly marketSession?: 'pre' | 'regular' | 'post'
  }[]
  readonly positions?: readonly {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly marketPriceMicros: string
  }[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly trending?: boolean
}) => {
  const m = options.minute
  const observedAt = options.observedAt ?? at(m + 1, 1_000)
  const defaultRet = options.defaultRet30Bps ?? 15
  const trending = options.trending ?? true
  const omit = new Set(options.omitQuotes ?? [])
  const crossed = new Set(options.crossedQuotes ?? [])

  const barMinutes = new Set<number>([0, 1, 29])
  for (let t = Math.max(0, m - 35); t <= m; t++) barMinutes.add(t)

  const originEnd = m - (m % 15) >= 45 && m % 15 <= 2 ? m - (m % 15) : m
  const startMin = Math.max(0, originEnd - 30)

  const closeFor = (symbol: string, t: number): number => {
    const ov = options.barOverrides?.find((b) => b.symbol === symbol && b.minute === t)
    if (ov !== undefined) return ov.close
    const targetRet = options.ret30Bps?.[symbol] ?? defaultRet
    if (t <= startMin) return 100
    const span = Math.max(1, originEnd - startMin)
    const frac = Math.min(1, Math.max(0, (t - startMin) / span))
    return 100 * (1 + (targetRet * frac) / 10_000)
  }

  const bars = v52CandidateSymbols.flatMap((symbol) => {
    const omittedForSym = new Set(options.omitBarMinutes?.[symbol] ?? [])
    return [...barMinutes]
      .sort((a, b) => a - b)
      .filter((t) => !omittedForSym.has(t))
      .map((t) => {
        const ov = options.barOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const openOv = options.barOpenOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const volOv = options.barVolumeOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const close = closeFor(symbol, t)
        return {
          symbol,
          final: true,
          eventAt: options.barEventAtOverrides?.[symbol]?.[t] ?? at(t),
          open: openOv?.open ?? ov?.open ?? (t === 0 ? 100 : close * 0.9999),
          ...(ov?.high === undefined ? {} : { high: ov.high }),
          ...(ov?.low === undefined ? {} : { low: ov.low }),
          close,
          volume: volOv?.volume ?? ov?.volume ?? 1_000,
          ...(ov?.vwap === undefined ? {} : { vwap: ov.vwap }),
          ...(ov?.ingestedAt === undefined ? {} : { ingestedAt: ov.ingestedAt }),
          ...(ov?.marketSession === undefined ? {} : { marketSession: ov.marketSession }),
        }
      })
  })

  const latestQuotes = Object.fromEntries(
    v52CandidateSymbols
      .filter((s) => !omit.has(s))
      .map((symbol) => {
        const qOverride = options.quoteOverrides?.[symbol]
        if (qOverride !== undefined) return [symbol, qOverride]
        const px = closeFor(symbol, originEnd)
        if (crossed.has(symbol)) {
          return [
            symbol,
            {
              symbol,
              bidPrice: px + 0.05,
              askPrice: px - 0.05,
              bidSize: 600,
              askSize: 600,
              eventAt: options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
              ingestedAt: options.quoteIngestedAt?.[symbol] ?? options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
            },
          ]
        }
        return [
          symbol,
          makeQuote(
            symbol,
            px,
            options.spreadBps?.[symbol] ?? options.defaultSpreadBps ?? 2,
            options.bidSize?.[symbol] ?? 600,
            options.askSize?.[symbol] ?? 600,
            options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
            options.quoteIngestedAt?.[symbol] ?? options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
          ),
        ]
      }),
  )

  const protocol =
    options.protocol === undefined
      ? undefined
      : options.protocolMaxQuoteAgeMs === undefined
        ? options.protocol
        : { ...options.protocol, maximumQuoteAgeMs: options.protocolMaxQuoteAgeMs }

  return {
    ...(protocol === undefined ? {} : { protocol }),
    ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
    xenonHistory: priorDates.map((date, index) => ({
      sessionDate: date,
      symbols: Object.fromEntries(
        v52CandidateSymbols.map((symbol) => [
          symbol,
          { close: trending ? 91 + index : 100, rangeBps: 200, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
        ]),
      ),
    })),
    portfolio: {
      brokerState: {
        account: { equityMicros: '93005280000' },
        positions: options.positions ?? [],
      },
    },
    snapshot: {
      manifest: {
        calendar,
        sessionDate,
        rangeStartAt: open,
        rangeEndAt: at(m + 1),
        observedAt,
        ...(options.maximumQuoteAgeMs === undefined ? {} : { maximumQuoteAgeMs: options.maximumQuoteAgeMs }),
        ...(options.candidateExclusions === undefined ? {} : { candidateExclusions: options.candidateExclusions }),
      },
      bars,
      latestQuotes,
    },
  }
}

describe('xenon-signals V60 PAPER observed adaptive ranking', () => {
  test('activates strictly on V60 PAPER protocol with xenonObservedRanking === true and sets real observed tobUsd', () => {
    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, IWM: 45, AMD: 100, MSFT: 90, NVDA: 2 },
      askSize: { AMD: 400, MSFT: 500, IWM: 1200 },
    })
    const onFlags = OBSERVED_ON_FLAGS
    const offFlags = OBSERVED_OFF_FLAGS

    expect(isV60PaperXenonProtocol(candidateJevProtocolV60Document)).toBe(true)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV59Document)).toBe(false)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV58Document)).toBe(false)
    expect(
      isV60PaperXenonProtocol({
        ...candidateJevProtocolV60Document,
        schemaVersion: 'bayn.jev.protocol.v99' as const,
      }),
    ).toBe(false)

    // Flag ON on V60 PAPER -> observed leaders + observedRanking marker + real execution-side tobUsd
    const active = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: onFlags }))
    expect(active.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])
    for (const ctx of active) {
      expect(ctx.observedRanking).toBe(true)
      const q = obs.snapshot.latestQuotes[ctx.order.symbol]!
      expect(ctx.tobUsd).toBeCloseTo(q.askPrice * q.askSize, 6)
    }

    // SHORT direction sets ctx.tobUsd to bidPrice * bidSize
    const shortObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, AMD: -95, MSFT: -85 },
      bidSize: { AMD: 450, MSFT: 550, QQQ: 1100 },
      askSize: { AMD: 10, MSFT: 10, QQQ: 10 },
    })
    const shortActive = Result.getOrThrow(xenonEntryOrdersWithFeatures(shortObs, { featureFlags: onFlags }))
    expect(shortActive.map((c) => [c.order.symbol, c.order.side])).toEqual([
      ['AMD', 'SHORT'],
      ['MSFT', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    for (const ctx of shortActive) {
      expect(ctx.observedRanking).toBe(true)
      const q = shortObs.snapshot.latestQuotes[ctx.order.symbol]!
      expect(ctx.tobUsd).toBeCloseTo(q.bidPrice * q.bidSize, 6)
    }

    // Flag OFF -> byte-identical legacy behavior, no observedRanking marker
    const off = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: offFlags }))
    const omitted = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs))
    expect(off).toEqual(omitted)
    expect(off.map((c) => c.order.symbol)).toEqual(['NVDA', 'INTC', 'QQQ'])
    for (const ctx of off) {
      expect(ctx.observedRanking).toBeUndefined()
    }

    // V59 PAPER & V58 with flag ON -> strictly ignored, legacy output
    for (const olderProtocol of [candidateJevProtocolV59Document, candidateJevProtocolV58Document]) {
      const legacy = Result.getOrThrow(xenonEntryOrdersWithFeatures({ ...obs, protocol: olderProtocol }))
      const withFlag = Result.getOrThrow(
        xenonEntryOrdersWithFeatures({ ...obs, protocol: olderProtocol }, { featureFlags: onFlags }),
      )
      expect(withFlag).toEqual(legacy)
      for (const ctx of withFlag) {
        expect(ctx.observedRanking).toBeUndefined()
      }
    }

    // Opening sleeves (m=1, m=29) on V60 PAPER with flag ON -> observedRanking: true and real execution-side tobUsd
    for (const [openMin, trending] of [
      [1, true],
      [29, false],
    ] as const) {
      const openObs = makeObservation({
        minute: openMin,
        protocol: candidateJevProtocolV60Document,
        trending,
        barOverrides: openMin === 29 ? v52CandidateSymbols.map((symbol) => ({ symbol, minute: 29, close: 100.3 })) : [],
      })
      const baseOpen = Result.getOrThrow(xenonEntryOrdersWithFeatures(openObs))
      const flagOffOpen = Result.getOrThrow(xenonEntryOrdersWithFeatures(openObs, { featureFlags: offFlags }))
      expect(flagOffOpen).toEqual(baseOpen)
      for (const ctx of flagOffOpen) {
        expect(ctx.observedRanking).toBeUndefined()
      }
      const flagOpen = Result.getOrThrow(xenonEntryOrdersWithFeatures(openObs, { featureFlags: onFlags }))
      expect(flagOpen.length).toBeGreaterThan(0)
      for (const ctx of flagOpen) {
        expect(ctx.observedRanking).toBe(true)
        const q = openObs.snapshot.latestQuotes[ctx.order.symbol]!
        const expectedTob = ctx.order.side === 'LONG' ? q.askPrice * q.askSize : q.bidPrice * q.bidSize
        expect(ctx.tobUsd).toBeCloseTo(expectedTob, 6)
      }
    }
  })

  test('rejects future, stale, missing, crossed, zero-size quotes and respects candidateExclusions', () => {
    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      maximumQuoteAgeMs: 10_000,
      ret30Bps: { QQQ: 30, AMD: 100, NVDA: 85, AVGO: 70, MSFT: 90, AAPL: 65, AMZN: 60, GOOGL: 55, INTC: 40 },
      quoteEventAt: {
        AMD: at(181, 2_000), // future eventAt > observedAt (at(181, 1_000))
        NVDA: at(180, 0), // stale (> 10_000ms)
      },
      quoteIngestedAt: {
        AVGO: at(181, 2_000), // future ingestedAt
      },
      crossedQuotes: ['AMZN'], // crossed quote (bid > ask)
      askSize: {
        MSFT: 0, // zero ask size
      },
      candidateExclusions: [{ symbol: 'AAPL', reason: 'freshness', message: 'stale quote' }],
    })

    const active = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(active.map((c) => c.order.symbol)).toEqual(['GOOGL', 'INTC', 'QQQ'])
  })

  test('does not leak grace-tick bar 181 into originating minute 180 ranking', () => {
    const base = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    const mutated = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
      barOverrides: [
        // Huge fake spike on bar 181 (after originatingMinute 180)
        { symbol: 'TSLA', minute: 181, close: 150, volume: 999_999 },
        { symbol: 'NVDA', minute: 181, close: 150, volume: 999_999 },
      ],
    })
    const flags = OBSERVED_ON_FLAGS
    const r1 = Result.getOrThrow(xenonEntryOrdersWithFeatures(base, { graceMinutes: 2, featureFlags: flags }))
    const r2 = Result.getOrThrow(xenonEntryOrdersWithFeatures(mutated, { graceMinutes: 2, featureFlags: flags }))
    expect(r2).toEqual(r1)
  })

  test('wires observedRanking: true and real tobUsd end-to-end into Jev request with observedMarket', () => {
    const { owned, snapshot } = makeObservedEntryFixture()
    const onResult = buildObservedCandidateRequest(owned.verified, OBSERVED_ON_FLAGS)
    expect(onResult.contexts.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])
    expect(onResult.context.observedRanking).toBe(true)
    const amdQuote = snapshot.latestQuotes['AMD']!
    expect(onResult.context.tobUsd).toBeCloseTo(amdQuote.askPrice * amdQuote.askSize, 6)
    const builtState = onResult.built.jevRequest.state as { readonly candidate?: { readonly observedMarket?: unknown } }
    expect(builtState.candidate?.observedMarket).toBeDefined()

    const offResult = buildObservedCandidateRequest(owned.verified, OBSERVED_OFF_FLAGS)
    expect(offResult.context.observedRanking).toBeUndefined()
    const offState = offResult.built.jevRequest.state as { readonly candidate?: { readonly observedMarket?: unknown } }
    expect(offState.candidate?.observedMarket).toBeUndefined()
  })

  test('supports grace continuation with pinned symbols, direction reversal rejection, unrelated holds, and reentry after a loss', () => {
    const base = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    const flags = OBSERVED_ON_FLAGS
    const initial = Result.getOrThrow(xenonEntryOrdersWithFeatures(base, { featureFlags: flags }))
    expect(initial.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])

    // Grace continuation with AMD filled (LONG)
    const first = initial[0]!.order
    const continued = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        {
          ...base,
          xenonFilledSymbols: [first.symbol],
          portfolio: {
            brokerState: {
              ...base.portfolio.brokerState,
              positions: [{ symbol: first.symbol, quantityAtoms: '100000000000', marketPriceMicros: '101000000' }],
            },
          },
        },
        { graceMinutes: 2, featureFlags: flags },
      ),
    )
    expect(continued.map((c) => c.order.symbol)).toEqual(['MSFT', 'QQQ'])
    for (const ctx of continued) expect(ctx.observedRanking).toBe(true)

    // Direction mismatch (filled AMD LONG, planner now SHORT) rejects remaining legs
    const reversedObs = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, AMD: -100, MSFT: -90 },
      xenonFilledSymbols: [first.symbol],
      positions: [{ symbol: first.symbol, quantityAtoms: '100000000000', marketPriceMicros: '101000000' }],
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(reversedObs, { graceMinutes: 2, featureFlags: flags })),
    ).toEqual([])

    // Unrelated held position blocks new P2 entries
    expect(
      Result.getOrThrow(
        xenonOrders(
          {
            ...base,
            portfolio: {
              brokerState: {
                ...base.portfolio.brokerState,
                positions: [{ symbol: 'AAPL', quantityAtoms: '100000000000', marketPriceMicros: '101000000' }],
              },
            },
          },
          { featureFlags: flags },
        ),
      ),
    ).toEqual([])

    // The standard v60 reentry policy applies before observed ranking so the next qualifying cluster peer replaces AMD.
    const reentryFiltered = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: OBSERVED_ON_FLAGS,
        sessionClosedRoundTrips: [
          {
            symbol: 'AMD',
            side: 'LONG',
            netPnlMicros: '-125000000',
            closedMinute: 90,
          },
        ],
      }),
    )
    const reentrySymbols = reentryFiltered.map((c) => c.order.symbol)
    expect(reentrySymbols).toHaveLength(3)
    expect(reentrySymbols).not.toContain('AMD')
    expect(reentrySymbols[0]).toBe('MSFT')
    expect(portfolioRiskClusterForSymbol(reentrySymbols[1]!)).toBe('SEMICONDUCTORS')
    expect(reentrySymbols[2]).toBe('QQQ')

    // When every symbol in SEMICONDUCTORS is blocked by reentry losses, do not backfill from another cluster.
    const allSemisBlocked = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: OBSERVED_ON_FLAGS,
        sessionClosedRoundTrips: v52CandidateSymbols
          .filter((sym) => portfolioRiskClusterForSymbol(sym) === 'SEMICONDUCTORS')
          .map((sym) => ({
            symbol: sym,
            side: 'LONG' as const,
            netPnlMicros: '-125000000',
            closedMinute: 90,
          })),
      }),
    )
    expect(allSemisBlocked.map((c) => c.order.symbol)).toEqual(['MSFT', 'QQQ'])

    // Composes with xenonTripleRisk (scales notional up cleanly)
    const tripleContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(tripleContexts.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])
    expect(tripleContexts[0]!.order.notionalUsd).toBeGreaterThan(initial[0]!.order.notionalUsd * 2.5)

    // Multi-checkpoint rotation: AM semi leader -> midday megacap reversal -> late spread blowout -> flat
    const rot1 = makeObservation({
      minute: 60,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 90, MSFT: 70 },
    })
    const rot2 = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, NVDA: -95, META: -85 },
    })
    const rot3 = makeObservation({
      minute: 240,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 90, MSFT: 70 },
      defaultSpreadBps: 40,
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(rot1, { featureFlags: flags })).map((c) => [
        c.order.symbol,
        c.order.side,
      ]),
    ).toEqual([
      ['AMD', 'LONG'],
      ['MSFT', 'LONG'],
      ['QQQ', 'LONG'],
    ])
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(rot2, { featureFlags: flags })).map((c) => [
        c.order.symbol,
        c.order.side,
      ]),
    ).toEqual([
      ['NVDA', 'SHORT'],
      ['META', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    expect(Result.getOrThrow(xenonEntryOrdersWithFeatures(rot3, { featureFlags: flags }))).toEqual([])
  })

  test('never substitutes an older or newer bar when the exact 5m bar is missing', () => {
    const flags = OBSERVED_ON_FLAGS

    // 1. Missing bar 175 (endMinute - 5) with a sharp jump at bar 179 (-30bp from 179->180):
    // must NOT substitute 179; retRecentBps must stay null so AMD is preserved.
    const missingExactWithNewer = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 80, NVDA: 50 },
      omitBarMinutes: { AMD: [175] },
      barOverrides: [{ symbol: 'AMD', minute: 179, close: 101.35 }],
    })
    const res1 = Result.getOrThrow(xenonEntryOrdersWithFeatures(missingExactWithNewer, { featureFlags: flags }))
    expect(res1.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])

    // 2. Missing bars 175..179 with a spike at bar 170 (endMinute - 10):
    // must NOT substitute 170 for retRecentBps; AMD stays selected (path efficiency reflects the real bar-170 spike).
    const missingExactWithOlder = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 80, NVDA: 50 },
      omitBarMinutes: { AMD: [175, 176, 177, 178, 179] },
      barOverrides: [{ symbol: 'AMD', minute: 170, close: 101.35 }],
    })
    const res2 = Result.getOrThrow(xenonEntryOrdersWithFeatures(missingExactWithOlder, { featureFlags: flags }))
    expect(res2.map((c) => c.order.symbol)).toEqual(['MSFT', 'AMD', 'QQQ'])
  })

  test('never fill-forwards missing 30m endpoint bars for SMH or QQQ and rotates honestly', () => {
    const flags = OBSERVED_ON_FLAGS

    // QQQ misses bar 180 (has 179), SMH misses bar 150 (has 149): neither may fill-forward.
    const gappedEndpoints = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, IWM: 45, SMH: 120, AMD: 95, MSFT: 80 },
      omitBarMinutes: {
        QQQ: [180],
        SMH: [150],
      },
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(gappedEndpoints, { featureFlags: flags }))
    expect(res.map((c) => [c.order.symbol, c.order.side])).toEqual([
      ['AMD', 'LONG'],
      ['MSFT', 'LONG'],
      ['IWM', 'LONG'],
    ])
  })

  test('does not let a severely gapped sparse window inflate pathEfficiency to 1.0', () => {
    const flags = OBSERVED_ON_FLAGS

    // AMD has only 3 bars (150, 165, 180) with same +80bp return as complete-bar NVDA.
    // Give NVDA a gentle zigzag so its true pathEfficiency is ~0.75 (effFactor = 0.875).
    // A 3-bar AMD would falsely get pathEfficiency = 1.0 (effFactor = 1.0) and beat NVDA!
    const zigzagOverrides: { symbol: string; minute: number; close: number }[] = []
    for (let t = 151; t < 180; t++) {
      const base = 100 * (1 + (80 * (t - 150)) / 30 / 10_000)
      const wobble = t % 2 === 0 ? 0.004 : -0.004
      zigzagOverrides.push({ symbol: 'NVDA', minute: t, close: base + wobble })
    }
    const omitAmdMiddle: number[] = []
    for (let t = 151; t < 180; t++) {
      if (t !== 165) omitAmdMiddle.push(t)
    }

    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 80, NVDA: 80, MSFT: 70 },
      omitBarMinutes: { AMD: omitAmdMiddle },
      barOverrides: zigzagOverrides,
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: flags }))
    expect(res.map((c) => c.order.symbol)).toEqual(['NVDA', 'MSFT', 'QQQ'])
  })

  test('zero-volume bars cannot make up a path or provide a return endpoint', () => {
    const observation = makeObservation({
      minute: 45,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 40, IWM: 35, AMD: 120, NVDA: 110, MRVL: 95, MSFT: 85, META: 75 },
      barVolumeOverrides: [
        { symbol: 'QQQ', minute: 45, volume: 0 },
        { symbol: 'AMD', minute: 15, volume: 0 },
        ...Array.from({ length: 16 }, (_, i) => ({ symbol: 'NVDA', minute: 16 + i, volume: 0 })),
        { symbol: 'MSFT', minute: 45, volume: 0 },
      ],
    })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(contexts.map((c) => c.order.symbol)).toEqual(['MRVL', 'META', 'IWM'])
    expect(contexts[0]?.rqBps).toBeCloseTo(35, 6)
  })

  test('fails closed per symbol on malformed bar price/volume and ignores sub-millisecond non-boundary bars', () => {
    const flags = OBSERVED_ON_FLAGS

    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 120, NVDA: 110, AVGO: 100, INTC: 90, MSFT: 80, AAPL: 70 },
      barVolumeOverrides: [
        { symbol: 'AMD', minute: 170, volume: -10 },
        { symbol: 'NVDA', minute: 170, volume: Number.NaN },
      ],
      barOpenOverrides: [{ symbol: 'AVGO', minute: 170, open: 0 }],
      // Sub-millisecond non-boundary timestamp for MSFT bar 180 -> must be ignored, not snapped to minute 180
      barEventAtOverrides: {
        MSFT: {
          180: new Date(openMs + 180 * 60_000)
            .toISOString()
            .replace('Z', '')
            .replace(/\.000$/, '.000500000Z'),
        },
      },
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: flags }))
    expect(res.map((c) => c.order.symbol)).toEqual(['INTC', 'AAPL', 'QQQ'])
  })

  test('enforces nanosecond causality, session-open lower bound, quote-age fallback, share units, and one-sided rejection in extractObservedQuote', () => {
    const flags = OBSERVED_ON_FLAGS
    const cutoffIso = at(181, 1_000)
    const futureNs = new Date(openMs + 181 * 60_000 + 1_000).toISOString().replace('Z', '500000Z')
    const oneNsOlder = new Date(openMs + 181 * 60_000 + 999).toISOString().replace('Z', '999999Z')

    // 1. Sub-ms future eventAt, sub-ms future ingestedAt, pre-session eventAt, one-sided quote, symbol mismatch,
    //    and share-unit depth (< $5,000 at 40 shares * $100.80 = $4,032; must NOT multiply by 100!)
    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      observedAt: cutoffIso,
      ret30Bps: { QQQ: 30, AMD: 120, NVDA: 115, AVGO: 110, INTC: 105, MU: 100, MRVL: 95, MSFT: 90 },
      quoteOverrides: {
        AMD: makeQuote('AMD', 101.2, 2, 600, 600, futureNs, cutoffIso),
        NVDA: makeQuote('NVDA', 101.15, 2, 600, 600, at(181, 500), futureNs),
        AVGO: makeQuote('AVGO', 101.1, 2, 600, 600, new Date(openMs - 60_000).toISOString(), cutoffIso),
        INTC: { ...makeQuote('INTC', 101.05, 2, 0, 600, at(181, 500), cutoffIso), bidPrice: 0, askPrice: 101.06 },
        MU: { ...makeQuote('WRONG', 101.0, 2, 600, 600, at(181, 500), cutoffIso) },
        MRVL: { ...makeQuote('MRVL', 100.95, 2, 600, 40, at(181, 500), cutoffIso), bidPrice: 100.94, askPrice: 100.96 },
        MSFT: { ...makeQuote('MSFT', 100.9, 2, 600, 60, at(181, 500), cutoffIso), bidPrice: 100.89, askPrice: 100.91 },
      },
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: flags }))
    // All 6 invalid/under-depth semis (AMD, NVDA, AVGO, INTC, MU, MRVL) are rejected; COHR takes the open semi slot at default +15bp.
    expect(res.map((c) => c.order.symbol)).toEqual(['MSFT', 'COHR', 'QQQ'])
    expect(res[0]!.tobUsd).toBeCloseTo(100.91 * 60, 6)

    // 2. maximumQuoteAgeMs: 0 rejects a quote even 1ns older than cutoffAt
    const zeroAge = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      observedAt: cutoffIso,
      maximumQuoteAgeMs: 0,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
      quoteEventAt: { AMD: oneNsOlder },
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(zeroAge, { featureFlags: flags })).map((c) => c.order.symbol),
    ).not.toContain('AMD')

    // 3. Negative or NaN maximumQuoteAgeMs fails closed
    for (const badAge of [-1, Number.NaN]) {
      const badAgeObs = makeObservation({
        minute: 180,
        protocol: candidateJevProtocolV60Document,
        observedAt: cutoffIso,
        maximumQuoteAgeMs: badAge,
        ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
      })
      expect(Result.getOrThrow(xenonEntryOrdersWithFeatures(badAgeObs, { featureFlags: flags }))).toEqual([])
    }

    // 4. Omitted manifest.maximumQuoteAgeMs falls back to protocol.maximumQuoteAgeMs (10_000ms)
    const fallbackAgeObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      protocolMaxQuoteAgeMs: 10_000,
      observedAt: cutoffIso,
      ret30Bps: { QQQ: 30, AMD: 100, NVDA: 80, MSFT: 90 },
      quoteEventAt: { AMD: at(180, 0) }, // 61s old > 10s protocol cap
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(fallbackAgeObs, { featureFlags: flags })).map(
        (c) => c.order.symbol,
      ),
    ).toEqual(['MSFT', 'NVDA', 'QQQ'])

    // 5. Non-causal manifest (observedAt < rangeEndAt) fails loudly
    const nonCausal = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      observedAt: at(180, 59_000), // 1s before rangeEndAt = at(181)
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    expect(Result.isFailure(xenonEntryOrdersWithFeatures(nonCausal, { featureFlags: flags }))).toBe(true)
  })

  test('uses reported bar.vwap over close*volume, preserves null honestly, fails closed on malformed vwap, and enforces exact 30m window and causality', () => {
    const flags = OBSERVED_ON_FLAGS
    const ret30Bps = { QQQ: 30, AMD: 100, NVDA: 90, AVGO: 80, INTC: 70, MU: 60, MRVL: 50, MSFT: 85 }
    const closeAt = (ret: number, t: number) => 100 * (1 + (ret * Math.min(1, Math.max(0, (t - 150) / 30))) / 10_000)

    // 1. AMD: close is ABOVE sum(close*volume)/sum(volume) (~100.50), but reported bar.vwap is near the high (~101.20),
    //    so close (101.00) is ~20bp BELOW true reported VWAP (>5bp adverse) -> AMD must be rejected.
    //    NVDA: positive-volume bar has vwap: null -> windowVwap must stay null (no close substitution).
    //    AVGO: zero-volume bar has vwap: null -> does not taint windowVwap.
    const amdVwapOverrides = Array.from({ length: 30 }, (_, i) => {
      const t = 151 + i
      const c = closeAt(100, t)
      return {
        symbol: 'AMD',
        minute: t,
        open: c * 0.9999,
        high: 101.4,
        low: Math.min(c * 0.9999, 100),
        close: c,
        volume: 1_000,
        vwap: 101.2,
      }
    })
    const avgoZeroVol = {
      symbol: 'AVGO',
      minute: 165,
      close: closeAt(80, 165),
      volume: 0,
      vwap: null as number | null,
    }
    const nvdaNullVwap = {
      symbol: 'NVDA',
      minute: 165,
      close: closeAt(90, 165),
      volume: 1_000,
      vwap: null as number | null,
    }
    const vwapObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps,
      barOverrides: [...amdVwapOverrides, nvdaNullVwap, avgoZeroVol],
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(vwapObs, { featureFlags: flags })).map((c) => c.order.symbol),
    ).toEqual(['NVDA', 'MSFT', 'QQQ'])

    // 2. When AMD's positive-volume bar has vwap: null at minute 165 (rest above close), windowVwap is null rather than substituting close.
    //    NVDA has true reported vwap below close (admitted).
    //    Also test malformed vwap (<= 0, NaN, outside [low, high]) fails closed per symbol.
    const malformedVwapObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps,
      barOverrides: [
        { symbol: 'AMD', minute: 170, close: closeAt(100, 170), vwap: 0 },
        { symbol: 'NVDA', minute: 170, close: closeAt(90, 170), vwap: Number.NaN },
        {
          symbol: 'AVGO',
          minute: 170,
          open: 100.6,
          high: 100.8,
          low: 100.4,
          close: closeAt(80, 170),
          vwap: 101.0, // > high
        },
        // Non-regular session bar at minute 180 for INTC -> ignored
        { symbol: 'INTC', minute: 180, close: closeAt(70, 180), marketSession: 'pre' },
        // Lookahead bar (ingestedAt > observedAt) at minute 180 for MU -> ignored
        { symbol: 'MU', minute: 180, close: closeAt(60, 180), ingestedAt: at(181, 2_000) },
      ],
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(malformedVwapObs, { featureFlags: flags })).map(
        (c) => c.order.symbol,
      ),
    ).toEqual(['MSFT', 'MRVL', 'QQQ'])

    // 3. Exact 30m trading window duration (151..180): bar 150 reference bar's huge volume and adverse vwap must NOT leak into windowVwap.
    const refLeakObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, NVDA: 80, MSFT: 85 },
      barOverrides: [
        {
          symbol: 'AMD',
          minute: 150,
          open: 100,
          high: 105,
          low: 100,
          close: 100,
          volume: 100_000_000,
          vwap: 104,
        },
        ...Array.from({ length: 30 }, (_, i) => {
          const t = 151 + i
          const c = closeAt(100, t)
          return {
            symbol: 'AMD',
            minute: t,
            open: c * 0.9999,
            high: c * 1.0005,
            low: c * 0.9995,
            close: c,
            volume: 1_000,
            vwap: c,
          }
        }),
      ],
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(refLeakObs, { featureFlags: flags })).map((c) => c.order.symbol),
    ).toEqual(['AMD', 'MSFT', 'QQQ'])

    // 4. Positive-volume bar at minute 150 with zero volume in (151..180]: windowDollarVolumeUsd must be 0 so AMD is excluded.
    const zeroTradingVolObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, NVDA: 80, MSFT: 85 },
      barOverrides: Array.from({ length: 30 }, (_, i) => ({
        symbol: 'AMD',
        minute: 151 + i,
        close: closeAt(100, 151 + i),
        volume: 0,
      })),
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(zeroTradingVolObs, { featureFlags: flags })).map(
        (c) => c.order.symbol,
      ),
    ).toEqual(['MSFT', 'NVDA', 'QQQ'])
  })

  test('threads real verified TechnicalMarketFeature from source bars into Jev observedMarket and preserves V59 replay', () => {
    const technicalMicros = (value: number): string => {
      const scaled = value * 1_000_000
      const integral = Math.floor(scaled)
      return String(scaled - integral >= 0.5 ? integral + 1 : integral)
    }
    const computeTechnicalValues = (symbolBars: readonly IntradayBar[]) => {
      const ordered = symbolBars.toSorted((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt))
      let ema12 = 0
      let ema26 = 0
      let macdSignal = 0
      let gain14 = 0
      let loss14 = 0
      let sumVol = 0
      let sumCloseVol = 0
      let sumVwapVol = 0
      ordered.forEach((b, i) => {
        ema12 = i === 0 ? b.close : ema12 + (b.close - ema12) * (2 / 13)
        ema26 = i === 0 ? b.close : ema26 + (b.close - ema26) * (2 / 27)
        const macd = ema12 - ema26
        macdSignal = macdSignal + (macd - macdSignal) * (2 / 10)
        const change = i === 0 ? 0 : b.close - ordered[i - 1]!.close
        gain14 = gain14 + (Math.max(change, 0) - gain14) / 14
        loss14 = loss14 + (Math.max(-change, 0) - loss14) / 14
        sumVol += b.volume
        sumCloseVol += b.close * b.volume
        sumVwapVol += (b.vwap ?? 0) * b.volume
      })
      const macd = ema12 - ema26
      const rsi = loss14 === 0 ? (gain14 === 0 ? 0 : 100) : 100 - 100 / (1 + gain14 / loss14)
      const tail20 = ordered.slice(-20).map((b) => b.close)
      const bbMid = tail20.reduce((s, x) => s + x, 0) / tail20.length
      const bbStd = Math.sqrt(tail20.reduce((s, x) => s + (x - bbMid) ** 2, 0) / tail20.length)
      const tail5 = ordered.slice(-5)
      const vol5 = tail5.reduce((s, b) => s + b.volume, 0)
      const wc5 = tail5.reduce((s, b) => s + b.close * b.volume, 0) / vol5
      const vwap5 = tail5.reduce((s, b) => s + (b.vwap ?? 0) * b.volume, 0) / vol5
      const tail61 = ordered.slice(-61)
      const logRets = tail61.slice(1).map((b, i) => Math.log(b.close / tail61[i]!.close))
      const retMean = logRets.reduce((s, r) => s + r, 0) / logRets.length
      const rv = Math.sqrt(logRets.reduce((s, r) => s + (r - retMean) ** 2, 0) / logRets.length)
      const ready = (v: number) => ({ status: TechnicalReadiness.Ready, value: technicalMicros(v) })
      return {
        ema12PriceMicros: ready(ema12),
        ema26PriceMicros: ready(ema26),
        macdPriceMicros: ready(macd),
        macdSignalPriceMicros: ready(macdSignal),
        macdHistogramPriceMicros: ready(macd - macdSignal),
        rsi14Micros: ready(rsi),
        bollingerMiddlePriceMicros: ready(bbMid),
        bollingerUpperPriceMicros: ready(bbMid + 2 * bbStd),
        bollingerLowerPriceMicros: ready(bbMid - 2 * bbStd),
        weightedClose5mPriceMicros: ready(wc5),
        weightedCloseSessionPriceMicros: ready(sumCloseVol / sumVol),
        vwap5mPriceMicros: ready(vwap5),
        vwapSessionPriceMicros: ready(sumVwapVol / sumVol),
        realizedVolatility60ReturnsPpm: ready(rv),
      }
    }

    const patchTechnical: NonNullable<Parameters<typeof makeObservedEntryFixture>[0]>['patchCut'] = (
      cut,
      { query, bars, startMs, endMs, observedAt },
    ) => {
      const amdBars = bars.filter((b) => b.symbol === 'AMD')
      return attachTechnicalFeatureToCut({
        cut,
        query,
        symbol: 'AMD',
        symbolBars: amdBars,
        values: computeTechnicalValues(amdBars),
        producerRevision: 'e2e-signaltruth-test',
        windowStartMs: startMs,
        windowEndMs: endMs,
        computedAtMs: Date.parse(observedAt),
      })
    }

    const fixture = makeObservedEntryFixture({ patchCut: patchTechnical })
    const { owned } = fixture
    const endMs = Date.parse(fixture.query.rangeEndAt)
    const onFlags = OBSERVED_ON_FLAGS
    const offFlags = OBSERVED_OFF_FLAGS

    // 1. Active path: verified TechnicalMarketFeature reaches Jev with real non-UNAVAILABLE comparisons.
    const { context: amdCtx, built: amdBuilt } = buildObservedCandidateRequest(owned.verified, onFlags, 'AMD')
    const actual = amdBuilt.jevRequest.state.candidate.observedMarket
    expect(Object.keys(actual!).sort()).toEqual(Object.keys(ObservedMarketSchema.fields).sort())
    expect(actual).toMatchObject({
      minuteBars: 'COMPLETE',
      technicalAvailability: 'COMPLETE',
      closeVsFiveMinuteVwap: 'SLIGHTLY_ABOVE',
      closeVsSessionVwap: 'FAR_ABOVE',
      closeVsBollingerBands: 'NEAR_UPPER',
      fastVsSlowEma: 'ABOVE',
      macdVsSignal: 'SLIGHTLY_ABOVE',
      rsiRegime: 'EXTREME_OVERBOUGHT',
      realizedVolatility: 'VERY_LOW',
      executionSideDepth: 'DEEP',
      observedSpread: 'TIGHT',
    })

    // 2. Revising a bar in the verified snapshot without updating the attached TechnicalMarketFeature
    //    must drop technical fields honestly to UNAVAILABLE.
    const revisedVerified = {
      ...owned.verified,
      snapshot: {
        ...owned.verified.snapshot,
        bars: owned.verified.snapshot.bars.map((b) =>
          b.symbol === 'AMD' && Date.parse(b.eventAt) === endMs - 60_000 ? { ...b, vwap: b.close * 0.9999 } : b,
        ),
      },
    }
    const revisedInput = Result.getOrThrow(xenonV59RequestFromObservation(revisedVerified, amdCtx))
    const revisedBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(revisedInput.input))
    expect(revisedInput.input.numericalState['candidate']).toMatchObject({
      technicalAvailability: 'UNAVAILABLE',
      technicalIndicators: null,
    })
    const revised = revisedBuilt.jevRequest.state.candidate.observedMarket
    expect(revised).toMatchObject({
      minuteBars: 'COMPLETE',
      technicalAvailability: 'MISSING',
      closeVsFiveMinuteVwap: 'UNAVAILABLE',
      closeVsBollingerBands: 'UNAVAILABLE',
      fastVsSlowEma: 'UNAVAILABLE',
      macdVsSignal: 'UNAVAILABLE',
      rsiRegime: 'UNAVAILABLE',
      realizedVolatility: 'UNAVAILABLE',
      executionSideDepth: 'DEEP',
      observedSpread: 'TIGHT',
    })

    // 3. Flag OFF on V60 omits observedMarket completely.
    const { built: offBuilt } = buildObservedCandidateRequest(owned.verified, offFlags)
    expect((offBuilt.jevRequest.state as { readonly candidate: Record<string, unknown> }).candidate).not.toHaveProperty(
      'observedMarket',
    )

    // 4. Earlier V59 protocol re-evaluates identically with and without technical features (no observedMarket, same hashes).
    const v59ObsWithTech = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV59Document,
      patchCut: patchTechnical,
    }).owned
    const v59ObsWithoutTech = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV59Document,
    }).owned
    const { built: v59WithBuilt } = buildObservedCandidateRequest(v59ObsWithTech.verified, onFlags)
    const { built: v59WithoutBuilt } = buildObservedCandidateRequest(v59ObsWithoutTech.verified, onFlags)
    expect(v59WithBuilt.jevRequestHash).toBe(v59WithoutBuilt.jevRequestHash)
    expect(v59WithBuilt.chartHash).toBe(v59WithoutBuilt.chartHash)
    expect(
      (v59WithBuilt.jevRequest.state as { readonly candidate: Record<string, unknown> }).candidate,
    ).not.toHaveProperty('observedMarket')
  })
})

const makeTestFill = (input: {
  readonly fillId: string
  readonly accountId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly shares: string
  readonly priceMicros: string
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: input.accountId,
  fillId: input.fillId,
  brokerOrderId: `order-${input.fillId}`,
  clientOrderId: `client-${input.fillId}`,
  symbol: input.symbol,
  side: input.side,
  quantityAtoms: (BigInt(input.shares) * quantityScale).toString(),
  priceAtoms: (BigInt(input.priceMicros) * 1_000n).toString(),
  feeMicros: '0',
  occurredAt: input.occurredAt,
})

const makeGrossWinNetLossFills = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly accountId: string
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix: string
}): readonly Fill[] => {
  const openSide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const closeSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  return [
    makeTestFill({
      fillId: `${input.suffix}-open`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: openSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100000000' : '100001000',
      occurredAt: input.openedAt,
    }),
    makeTestFill({
      fillId: `${input.suffix}-close`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: closeSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100001000' : '100000000',
      occurredAt: input.closedAt,
    }),
  ]
}

const LONG_LEADER_RET_FOR = (symbol: string) =>
  symbol === 'AMD'
    ? 110
    : symbol === 'NVDA'
      ? 95
      : symbol === 'MSFT'
        ? 82
        : symbol === 'AMZN'
          ? 75
          : symbol === 'QQQ'
            ? 35
            : 15

describe('observed P2 peer replacement end-to-end through Jev', () => {
  const shortRetFor = (symbol: string) => -LONG_LEADER_RET_FOR(symbol)

  const observedOptions = { featureFlags: OBSERVED_ON_FLAGS }
  const peerReturns: Readonly<Record<string, number>> = { QQQ: 35, IWM: 30, AMD: 110, MRVL: 95, META: 85, TSLA: 80 }
  const tighterQqq = (quote: RawFixtureQuote, close: number) => {
    const half = quote.symbol === 'IWM' ? 0.02 : 0.01
    return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
  }

  for (const side of ['LONG', 'SHORT'] as const) {
    const sign = side === 'LONG' ? 1 : -1

    test(`revalidates tight ${side} quotes against actual trades before the Jev cut and replays the replacements`, async () => {
      const fixture = makeObservedEntryFixture({
        minute: 45,
        retFor: (symbol) => sign * (peerReturns[symbol] ?? 5),
        tradePrice: (symbol, _, close) => (['AMD', 'META', 'QQQ'].includes(symbol) ? close * 1.01 : close),
      })
      const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS)
      expect(batch.plan.candidates.map((c) => c.symbol)).toEqual([...v52CandidateSymbols])
      expect(batch.calledSymbols.toSorted()).toEqual(['IWM', 'MRVL', 'TSLA'])
      for (const request of batch.requestsBySymbol.values()) {
        expect(request.state.candidate).toMatchObject({ direction: side })
        expect(lintV59XenonJevRequest(request)).toEqual([])
      }
      const replay = Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.evidence.batchPlan, observedOptions),
      )
      expect(replay.plan.batchId).toBe(batch.plan.batchId)
      const decision = Result.getOrThrow(decideJevEntry(batch.evidence, observedOptions))
      expect(decision.selectedSymbols).toEqual(['MRVL'])
      expect(sign * decision.targetWeights['MRVL']!).toBeGreaterThan(0)
    })

    test(`keeps both ${side} core requests after the benchmark ETF fills and replays the continuation`, () => {
      const returns: Readonly<Record<string, number>> = { QQQ: 35, IWM: -30, AMD: 110, MSFT: 80 }
      const basket = (filled: boolean) =>
        makeObservedEntryFixture({
          minute: filled ? 46 : 45,
          retFor: (symbol) => sign * (returns[symbol] ?? 5),
          transformQuote: tighterQqq,
          ...(filled
            ? {
                heldPosition: { symbol: 'QQQ', side },
                xenonFilledSymbols: ['QQQ'],
                mutateShortEligibility: ({ QQQ: _held, ...others }) => others,
              }
            : {}),
        })
      const initial = prepareObservedBatchRequests(basket(false), observedOptions)
      expect(initial.requestedSymbols).toEqual(['AMD', 'MSFT', 'QQQ'])
      const continued = basket(true)
      const batch = prepareObservedBatchRequests(continued, observedOptions)
      expect(batch.requestedSymbols).toEqual(['AMD', 'MSFT'])
      for (const { context } of batch.builtBySymbol.values()) expect(context.side).toBe(side)
      const replay = Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(continued.observation.payload, batch.plan, observedOptions),
      )
      expect(replay.plan.batchId).toBe(batch.plan.batchId)
    })

    test(`checks ${side} grace drift at the refreshed price without moving the signal origin`, () => {
      const refreshed = (symbol: string, price: number) => (symbol === 'AMD' ? price * (1 + sign * 0.003) : price)
      const fixture = makeObservedEntryFixture({
        minute: 46,
        closeAtMinute: (symbol, t, origin) => {
          const progress = Math.min(1, Math.max(0, (t - origin + 30) / 30))
          const price = 100 + (sign * (peerReturns[symbol] ?? 5) * progress) / 100
          return t > origin ? refreshed(symbol, price) : price
        },
        transformQuote: (quote, close) => {
          const price = refreshed(quote.symbol, close)
          return { ...quote, bidPrice: price - 0.01, askPrice: price + 0.01, bidSize: 500, askSize: 700 }
        },
        tradePrice: (symbol, _, close) => refreshed(symbol, close),
      })
      const batch = prepareObservedBatchRequests(fixture, observedOptions)
      expect(batch.requestedSymbols).toEqual(['META', 'MRVL', 'QQQ'])
      expect(batch.builtBySymbol.get('MRVL')?.context.side).toBe(side)
    })

    test(`compares the ${side} spread at the actual cent touches, including exactly 25bp`, () => {
      const closeAt = (symbol: string, t: number) => {
        const elapsed = Math.max(0, t - 15)
        if (symbol === 'AMD') return 24 - sign * 0.01 * (30 - elapsed)
        const move = symbol === 'QQQ' ? 0.35 : symbol === 'IWM' ? 0.3 : symbol === 'MRVL' ? 0.45 : 0.05
        return 100 + (sign * move * elapsed) / 30
      }
      for (const halfSpread of [0.03, 0.04]) {
        const fixture = makeObservedEntryFixture({
          minute: 45,
          transformBar: (bar, t) => {
            const close = closeAt(bar.symbol, t)
            const open = close * 0.9999
            return {
              ...bar,
              open,
              high: Math.max(open, close) * 1.0005,
              low: Math.min(open, close) * 0.9995,
              close,
              // $24 AMD needs >= 6,000 shares/min so 1x SHORT (1,500 sh) stays within the 25% prior-1m volume cap.
              volume: bar.symbol === 'AMD' ? 10_000 : 2_000,
              vwap: close,
            }
          },
          transformQuote: (quote, close) => {
            const half = quote.symbol === 'AMD' ? halfSpread : 0.01
            return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 800, askSize: 900 }
          },
        })
        expect(prepareObservedBatchRequests(fixture, observedOptions).requestedSymbols).toEqual([
          halfSpread === 0.03 ? 'AMD' : 'MRVL',
          'QQQ',
        ])
      }
    })

    test(`every approved name can win its cluster and reach a signed ${side} Jev request`, () => {
      const inCluster = (cluster: string) =>
        v52CandidateSymbols.filter((s) => portfolioRiskClusterForSymbol(s) === cluster)
      const semis = inCluster('SEMICONDUCTORS')
      const megas = inCluster('MEGACAP_TECH')
      const etfs = inCluster('BROAD_INDEX')
      const requested = new Set<string>()
      for (const [i, semi] of semis.entries()) {
        const mega = megas[i % megas.length]!
        const etf = etfs[i % etfs.length]!
        const fixture = makeObservedEntryFixture({
          minute: 45,
          retFor: (symbol) => sign * (symbol === semi ? 110 : symbol === mega ? 95 : symbol === etf ? 40 : 15),
        })
        const batch = prepareObservedBatchRequests(fixture, observedOptions)
        expect(batch.requestedSymbols).toEqual([semi, mega, etf].sort())
        for (const [symbol, { context, jevRequest }] of batch.builtBySymbol) {
          expect(jevRequest.state.candidate).toMatchObject({ direction: side })
          expect(context.featureInputs.side).toBe(side)
          expect(sign * context.featureInputs.rawSignalValue).toBeGreaterThan(0)
          expect(context.featureInputs.observedMarket).toBeDefined()
          requested.add(symbol)
        }
      }
      expect([...requested].sort()).toEqual([...v52CandidateSymbols])
    }, 30_000)
  }

  test('does not promote a weaker name when no candidate can be priced', () => {
    const fixture = makeObservedEntryFixture({
      minute: 45,
      retFor: LONG_LEADER_RET_FOR,
      tradePrice: (_symbol, _minute, close) => close * 1.01,
    })
    expect(prepareObservedBatchRequests(fixture, observedOptions).requestedSymbols).toEqual([])
  })

  test('legacy reproduction cannot bypass observed P2 pricing even with a correctly sealed request', () => {
    const fixture = makeObservedEntryFixture({
      minute: 45,
      retFor: (symbol) => (symbol === 'AMD' ? 110 : symbol === 'QQQ' || symbol === 'IWM' ? 12 : 5),
      tradePrice: (symbol, _, close) => (symbol === 'AMD' ? close * 1.01 : close),
    })
    const { plan, requestedSymbols } = prepareObservedBatchRequests(fixture, observedOptions)
    expect(requestedSymbols).toEqual([])
    const { entryInput } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { batchId: _batchId, questionSetHash: _questionSetHash, candidates, ...binding } = plan
    const { cycleId, authorityGenerationHash, snapshotId, observedAt, expiresAt } = binding
    const request = Result.getOrThrow(
      prepareJevEvaluationRequest(
        {
          schemaVersion: 'bayn.jev-evaluation-request.v3',
          cycleId,
          authorityGenerationHash,
          snapshotId,
          observedAt,
          expiresAt,
          symbol: 'AMD',
        },
        entryInput,
      ),
    )
    const unfiltered = Result.getOrThrow(
      prepareJevBatchPlan(
        binding,
        candidates
          .filter((candidate) => candidate.status === JevCandidatePlanStatus.Excluded)
          .map((candidate) =>
            candidate.symbol === 'AMD'
              ? { symbol: 'AMD', status: JevCandidatePlanStatus.Requested, request }
              : candidate,
          ),
      ),
    )
    const payload = fixture.observation.payload
    expect({
      request: Result.isFailure(reproduceJevRequestFromObservation(request.request, payload, observedOptions)),
      batch: Result.isFailure(reproduceJevTradingSignalBatchEvidence(payload, unfiltered.plan, observedOptions)),
    }).toEqual({ request: true, batch: true })
  })

  test('adverse LONG reentry promotes next qualifying cluster peer through Jev and replays identically', async () => {
    const fixture = makeObservedEntryFixture({ minute: 180, retFor: LONG_LEADER_RET_FOR })
    const lossFills = makeGrossWinNetLossFills({
      symbol: 'AMD',
      side: 'LONG',
      accountId: fixture.accountId,
      openedAt: at(40),
      closedAt: at(90),
      suffix: 'obs-amd-loss',
    })
    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS, sessionFills: lossFills }
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, { signalOptions: opts })
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['MSFT', 'NVDA', 'QQQ'])
    expect(batch.calledSymbols).not.toContain('AMD')
    const nvdaState = batch.requestsBySymbol.get('NVDA')?.state as {
      readonly candidate?: { readonly observedMarket?: unknown }
    }
    expect(nvdaState.candidate?.observedMarket).toBeDefined()

    const decision = Result.getOrThrow(decideJevEntry(batch.evidence, opts))
    expect(decision.selectedSymbols).toEqual(['NVDA'])

    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.evidence.batchPlan, opts),
    )
    expect(replayed.plan.batchId).toBe(batch.plan.batchId)

    const oppWinOpts: JevTradingSignalOptions = {
      featureFlags: OBSERVED_ON_FLAGS,
      sessionClosedRoundTrips: [{ symbol: 'AMD', side: 'SHORT', netPnlMicros: '500000000', closedAt: at(90) }],
    }
    expect(prepareObservedBatchRequests(fixture, oppWinOpts).requestedSymbols).toEqual(['MSFT', 'NVDA', 'QQQ'])

    const sameWinOpts: JevTradingSignalOptions = {
      featureFlags: OBSERVED_ON_FLAGS,
      sessionClosedRoundTrips: [{ symbol: 'AMD', side: 'LONG', netPnlMicros: '500000000', closedAt: at(90) }],
    }
    expect(prepareObservedBatchRequests(fixture, sameWinOpts).requestedSymbols).toEqual(['AMD', 'MSFT', 'QQQ'])
  })

  test('stopped side promotes next qualifying cluster peer on LONG and SHORT without blocking opposite side', async () => {
    const longStopped = makeObservedEntryFixture({
      minute: 180,
      retFor: LONG_LEADER_RET_FOR,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'LONG', stoppedAt: at(120) }],
    })
    const longBatch = await buildBatchResultForFixture(longStopped, OBSERVED_ON_FLAGS)
    expect(requestedCandidateSymbols(longBatch.plan)).toEqual(['MSFT', 'NVDA', 'QQQ'])
    const longDecision = Result.getOrThrow(decideJevEntry(longBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(longDecision.selectedSymbols).toEqual(['NVDA'])

    const shortStopped = makeObservedEntryFixture({
      minute: 180,
      retFor: shortRetFor,
      shortAllowed: true,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'SHORT', stoppedAt: at(120) }],
    })
    const shortBatch = await buildBatchResultForFixture(shortStopped, OBSERVED_ON_FLAGS)
    expect(requestedCandidateSymbols(shortBatch.plan)).toEqual(['MSFT', 'NVDA', 'QQQ'])
    const shortDecision = Result.getOrThrow(decideJevEntry(shortBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(shortDecision.selectedSymbols).toEqual(['NVDA'])
    expect(shortDecision.targetWeights['NVDA']!).toBeLessThan(0)

    const oppStopped = makeObservedEntryFixture({
      minute: 180,
      retFor: LONG_LEADER_RET_FOR,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'SHORT', stoppedAt: at(120) }],
    })
    expect(prepareObservedBatchRequests(oppStopped, { featureFlags: OBSERVED_ON_FLAGS }).requestedSymbols).toEqual([
      'AMD',
      'MSFT',
      'QQQ',
    ])
  })

  const observedIntake = async (
    first: ReturnType<typeof makeObservedEntryFixture>,
    refreshed = first,
    options: JevTradingSignalOptions = observedOptions,
  ) => {
    const { cycleId, authorityGenerationHash, xenonHistory } = first.observation.payload
    const events: (string | readonly string[])[] = []
    const result = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId,
          authorityGenerationHash,
          protocol: first.protocol,
          portfolio: first.portfolio,
          xenonHistory: xenonHistory!,
        },
        first.snapshot.manifest.rangeEndAt,
        Effect.sync(() => {
          events.push('snapshot')
          return events.length === 1 ? first.snapshot : refreshed.snapshot
        }),
        (symbols) => {
          events.push(symbols)
          const facts = refreshed.observation.payload.equityShortEligibility
          return Effect.succeed(
            facts === undefined
              ? undefined
              : Object.fromEntries(Object.entries(facts).filter(([symbol]) => symbols.includes(symbol))),
          )
        },
        undefined,
        options,
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    const batch = prepareObservedBatchRequests({ ...refreshed, owned: result.source }, options)
    return { events, batch, observation: result.observation.payload }
  }

  test('preflights only real SHORT alternatives, then reranks using refreshed pricing and confirmed borrow', async () => {
    const inputs = {
      minute: 45,
      retFor: (symbol: string) =>
        symbol === 'AMZN' ? 100 : symbol === 'NVDA' || symbol === 'AVGO' ? -105 : -(peerReturns[symbol] ?? 5),
      sessionStoppedSides: [{ symbol: 'NVDA', side: 'SHORT' as const, stoppedAt: at(40) }],
    }
    const first = makeObservedEntryFixture(inputs)
    const refreshed = makeObservedEntryFixture({
      ...inputs,
      tradePrice: (symbol, _, close) => (symbol === 'META' ? close * 1.01 : close),
      mutateShortEligibility: (facts) => {
        const updated = { ...facts }
        delete updated['AMD']
        updated['QQQ'] = { ...facts['QQQ']!, easyToBorrow: false }
        return updated
      },
    })
    const options: JevTradingSignalOptions = {
      ...observedOptions,
      sessionClosedRoundTrips: [{ symbol: 'AVGO', side: 'SHORT', netPnlMicros: '-25000000', closedAt: at(40) }],
    }
    const { events, batch, observation } = await observedIntake(first, refreshed, options)
    expect(events).toEqual(['snapshot', ['AMD', 'IWM', 'META', 'MRVL', 'QQQ', 'TSLA'], 'snapshot'])
    expect(batch.requestedSymbols).toEqual(['IWM', 'MRVL', 'TSLA'])
    const replay = Result.getOrThrow(reproduceJevTradingSignalBatchEvidence(observation, batch.plan, options))
    expect(replay.plan.batchId).toEqual(batch.plan.batchId)
  })

  test('keeps a contrary SHORT benchmark veto active without fetching borrow eligibility', async () => {
    const fixture = makeObservedEntryFixture({
      minute: 45,
      retFor: (symbol) => (symbol === 'IWM' || symbol === 'QQQ' ? -30 : LONG_LEADER_RET_FOR(symbol)),
    })
    const { events, batch } = await observedIntake(fixture)
    expect(events).toEqual(['snapshot'])
    expect(batch.requestedSymbols).toEqual([])
  })

  test('keeps a flat benchmark veto active regardless of own stop cooldown or borrow eligibility', async () => {
    const fixture = (sign: 1 | -1, shortable: boolean) =>
      makeObservedEntryFixture({
        minute: 45,
        retFor: (symbol) => (symbol === 'QQQ' ? 0 : sign * (peerReturns[symbol] ?? 5)),
        transformQuote: tighterQqq,
        sessionStoppedSides: [{ symbol: 'QQQ', side: 'LONG', stoppedAt: at(40) }],
        mutateShortEligibility: (facts) => ({ ...facts, QQQ: { ...facts['QQQ']!, shortable } }),
      })
    const veto = await observedIntake(fixture(1, true))
    expect(veto.events).toEqual(['snapshot'])
    expect(veto.batch.requestedSymbols).toEqual([])
    const blocked = await observedIntake(fixture(-1, false))
    expect(blocked.events).toEqual(['snapshot'])
    expect(blocked.batch.requestedSymbols).toEqual([])
  })

  test('keeps a weak provisional ETF veto active without fetching borrow eligibility even when unshortable', async () => {
    const fixture = makeObservedEntryFixture({
      minute: 45,
      retFor: (symbol) => (symbol === 'QQQ' ? -5 : -(peerReturns[symbol] ?? 5)),
      mutateShortEligibility: (facts) => ({ ...facts, QQQ: { ...facts['QQQ']!, shortable: false } }),
    })
    const { events, batch } = await observedIntake(fixture)
    expect(batch.requestedSymbols).toEqual([])
    expect(events).toEqual(['snapshot'])
  })

  test('does not read borrow eligibility on a LONG-only cut', async () => {
    const fixture = makeObservedEntryFixture({ minute: 45, retFor: LONG_LEADER_RET_FOR })
    const { events, batch } = await observedIntake(fixture)
    expect(events).toEqual(['snapshot'])
    expect(batch.requestedSymbols).toEqual(['AMD', 'MSFT', 'QQQ'])
  })

  test('confirmed ineligible SHORT promotes peer while preflight remains undisqualified and final funding stays fail-closed', async () => {
    const prePreflight = makeObservedEntryFixture({
      minute: 180,
      retFor: shortRetFor,
      omitShortEligibility: true,
    })
    const preOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(prePreflight.owned.verified, undefined, observedOptions, 'preflight'),
    )
    const prePlanned = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(prePreflight.owned.verified, { ...preOpts, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(prePlanned.map((c) => [c.order.symbol, c.order.side])).toEqual([
      ['AMD', 'SHORT'],
      ['MSFT', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    const preBatch = await buildBatchResultForFixture(prePreflight, OBSERVED_ON_FLAGS)
    expect(preBatch.calledSymbols).toEqual([])
    const preDecision = Result.getOrThrow(decideJevEntry(preBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(preDecision.selectedSymbols).toEqual([])

    const earlyCloseAt = at(240)
    const afterCloseAt = at(240, 1_000)
    const earlyCalendar = {
      ...calendar,
      providerSessions: calendar.providerSessions.map((s) =>
        s.date === sessionDate ? { ...s, regularCloseAt: earlyCloseAt } : s,
      ),
      sessions: calendar.sessions.map((s) => (s.date === sessionDate ? { ...s, closeAt: earlyCloseAt } : s)),
    }
    const afterCloseObs = {
      ...prePreflight.owned.verified,
      snapshot: {
        ...prePreflight.owned.verified.snapshot,
        manifest: {
          ...prePreflight.owned.verified.snapshot.manifest,
          calendar: earlyCalendar,
          observedAt: afterCloseAt,
        },
        latestQuotes: Object.fromEntries(
          Object.entries(prePreflight.owned.verified.snapshot.latestQuotes).map(([sym, q]) => [
            sym,
            { ...q, eventAt: at(240, 500), ingestedAt: at(240, 500) },
          ]),
        ),
      },
    } as typeof prePreflight.owned.verified
    const afterCloseOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(afterCloseObs, undefined, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(afterCloseOpts.eligibleCandidate?.('AMD', 'SHORT')).toBe(false)
    expect(afterCloseOpts.eligibleCandidate?.('MSFT', 'SHORT')).toBe(false)
    expect(afterCloseOpts.eligibleCandidate?.('QQQ', 'SHORT')).toBe(false)

    const confirmedShort = makeObservedEntryFixture({
      minute: 180,
      retFor: (sym) => (sym === 'AVGO' ? -100 : shortRetFor(sym)),
      shortAllowed: true,
      mutateShortEligibility: (base) => {
        const next = { ...base }
        if (next['AMD'] !== undefined) {
          next['AMD'] = { ...next['AMD'], shortable: false, easyToBorrow: false }
        }
        delete next['AVGO']
        return next
      },
    })
    const postBatch = await buildBatchResultForFixture(confirmedShort, OBSERVED_ON_FLAGS)
    const postRequested = requestedCandidateSymbols(postBatch.plan)
    expect(postRequested).toEqual(['MSFT', 'NVDA', 'QQQ'])
    expect(postRequested).not.toContain('AMD')
    expect(postRequested).not.toContain('AVGO')

    const postDecision = Result.getOrThrow(decideJevEntry(postBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(postDecision.selectedSymbols).toEqual(['NVDA'])
    expect(postDecision.targetWeights['NVDA']!).toBeLessThan(0)

    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(confirmedShort.observation.payload, postBatch.evidence.batchPlan, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(replayed.plan.batchId).toBe(postBatch.plan.batchId)
  })

  test('never reopens held or filled names and respects pinned fills while replacing blocked sibling cluster peer', () => {
    const graceFixture = makeObservedEntryFixture({
      minute: 181,
      retFor: LONG_LEADER_RET_FOR,
      xenonFilledSymbols: ['AMD'],
      heldPosition: { symbol: 'AMD', side: 'LONG' },
      sessionStoppedSides: [{ symbol: 'MSFT', side: 'LONG', stoppedAt: at(120) }],
    })
    const graceBatch = prepareObservedBatchRequests(graceFixture, { featureFlags: OBSERVED_ON_FLAGS })
    expect(graceBatch.requestedSymbols).toEqual(['AMZN', 'QQQ'])
    expect(graceBatch.requestedSymbols).not.toContain('AMD')
    expect(graceBatch.requestedSymbols).not.toContain('NVDA')
    const amdCandidate = graceBatch.plan.candidates.find((c) => c.symbol === 'AMD')
    expect(amdCandidate?.status).toBe(JevCandidatePlanStatus.Excluded)
    if (amdCandidate?.status === JevCandidatePlanStatus.Excluded) {
      expect(amdCandidate.reason).toBe(JevEntryExclusion.ConcurrentPositionOccupied)
    }

    const flatFilledObs = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 35, AMD: 110, NVDA: 95, MSFT: 82 },
      xenonFilledSymbols: ['AMD'],
      positions: [],
    })
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(flatFilledObs, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      ),
    ).toEqual([])

    const earlyStopOut = makeObservedEntryFixture({
      minute: 181,
      retFor: LONG_LEADER_RET_FOR,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'LONG', stoppedAt: at(180, 30_000) }],
    })
    expect(prepareObservedBatchRequests(earlyStopOut, { featureFlags: OBSERVED_ON_FLAGS }).requestedSymbols).toEqual([
      'MSFT',
      'NVDA',
      'QQQ',
    ])

    const unrelatedHeld = makeObservedEntryFixture({
      minute: 180,
      retFor: LONG_LEADER_RET_FOR,
      heldPosition: { symbol: 'AAPL', side: 'LONG' },
    })
    expect(prepareObservedBatchRequests(unrelatedHeld, { featureFlags: OBSERVED_ON_FLAGS }).requestedSymbols).toEqual(
      [],
    )
  })

  test('opening F1 rotates leaders on live quotes and wires side-aware spread and depth into the observed Jev request', () => {
    const fixture = makeObservedEntryFixture({
      minute: 1,
      transformBar: (bar, t) => {
        const close = t === 0 ? 100.1 : bar.symbol === 'AAPL' ? 99.8 : bar.symbol === 'META' ? 99.9 : 100.2
        return {
          ...bar,
          open: 100,
          high: Math.max(100, close) + 0.05,
          low: Math.min(100, close) - 0.05,
          close,
          volume: 2_000,
          vwap: close,
        }
      },
      transformQuote: (quote, px) => {
        const bidSize = quote.symbol === 'AAPL' ? 50 : quote.symbol === 'META' ? 800 : 400
        const askSize =
          quote.symbol === 'AMD'
            ? 1_200
            : quote.symbol === 'MU'
              ? 1_100
              : quote.symbol === 'IWM'
                ? 2_000
                : quote.symbol === 'NVDA' || quote.symbol === 'QQQ'
                  ? 50
                  : 400
        const halfSpread =
          quote.symbol === 'AMD' || quote.symbol === 'IWM' ? 0.004 : quote.symbol === 'QQQ' ? 0.02 : 0.005
        return { ...quote, bidPrice: px - halfSpread, askPrice: px + halfSpread, bidSize, askSize }
      },
      tradePrice: () => 100.2,
    })
    const { owned, snapshot, observation } = fixture
    const contexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(contexts.map((c) => `${c.order.tag}:${c.order.symbol}`)).toEqual([
      'F1_MEGA_HEDGE:META',
      'F1_DIR_SEMI:AMD',
      'F1_DIR_SEMI:MU',
      'F1_DIR_ETF:IWM',
    ])
    for (const ctx of contexts) {
      expect(ctx.observedRanking).toBe(true)
      const q = snapshot.latestQuotes[ctx.order.symbol]!
      const expectedTob = ctx.order.side === 'LONG' ? q.askPrice * q.askSize : q.bidPrice * q.bidSize
      expect(ctx.tobUsd).toBeCloseTo(expectedTob, 6)
      const entryInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, ctx))
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input))
      expect(built.context.featureInputs.tobUsd).toBeCloseTo(expectedTob, 6)
      const expectedSpread = ((q.askPrice - q.bidPrice) / ((q.askPrice + q.bidPrice) / 2)) * 10_000
      expect(built.context.featureInputs.spreadBps).toBeCloseTo(expectedSpread, 4)
      const { candidate } = built.jevRequest.state
      expect(candidate.observedMarket).toMatchObject({
        minuteBars: 'COMPLETE',
        closeVsFiveMinuteVwap: 'UNAVAILABLE',
        fastVsSlowEma: 'UNAVAILABLE',
      })
      expect(candidate.marketContext?.webullBarDirection).toBe('UNAVAILABLE')
    }

    const batch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
    expect(batch.requestedSymbols.toSorted()).toEqual(['AMD', 'IWM', 'META', 'MU'])
    expect(
      Result.isSuccess(
        reproduceJevTradingSignalBatchEvidence(observation.payload, batch.plan, { featureFlags: OBSERVED_ON_FLAGS }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        reproduceJevTradingSignalBatchEvidence(observation.payload, batch.plan, { featureFlags: OBSERVED_OFF_FLAGS }),
      ),
    ).toBe(true)

    const legacy = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_OFF_FLAGS }),
    )
    expect(legacy.map((c) => `${c.order.tag}:${c.order.symbol}`)).toEqual([
      'F1_MEGA_HEDGE:AAPL',
      'F1_DIR_SEMI:NVDA',
      'F1_DIR_SEMI:INTC',
      'F1_DIR_ETF:QQQ',
    ])
  })

  test('opening rejects missing, stale, future, crossed, and excluded quotes without frozen fallback', () => {
    const staleAt = at(0, 0)
    const futureAt = at(2, 5_000)
    const obs = makeObservation({
      minute: 1,
      protocol: candidateJevProtocolV60Document,
      observedAt: at(2, 1_000),
      maximumQuoteAgeMs: 10_000,
      omitQuotes: ['NVDA'],
      crossedQuotes: ['INTC'],
      quoteEventAt: { AAPL: staleAt, QQQ: futureAt },
      candidateExclusions: [{ symbol: 'AVGO', reason: 'not-ready', message: 'excluded' }],
      barOverrides: v52CandidateSymbols.map((symbol) => ({
        symbol,
        minute: 1,
        close: symbol === 'AAPL' ? 99.8 : symbol === 'META' ? 99.9 : 100.2,
      })),
    })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: OBSERVED_ON_FLAGS }))
    const syms = contexts.map((c) => c.order.symbol)
    expect(syms).not.toContain('NVDA')
    expect(syms).not.toContain('INTC')
    expect(syms).not.toContain('AAPL')
    expect(syms).not.toContain('QQQ')
    expect(syms).not.toContain('AVGO')
    expect(syms).toContain('META')
    expect(syms).toContain('IWM')
    for (const ctx of contexts) {
      expect(ctx.observedRanking).toBe(true)
    }
  })

  test('F3_W1A opening pair supports grace continuation with committed fills under observedRanking', () => {
    const makeF3Obs = (minute: number, filled: readonly string[] = []) => {
      const barOverrides = v52CandidateSymbols.flatMap((symbol) => {
        const px =
          symbol === 'COHR'
            ? 100.9
            : symbol === 'AAPL'
              ? 100.7
              : symbol === 'TSLA'
                ? 99.1
                : symbol === 'AMD'
                  ? 99.3
                  : symbol === 'MSFT'
                    ? 99.5
                    : 100
        return [
          { symbol, minute: 0, close: px },
          { symbol, minute: 1, close: px },
        ]
      })
      return makeObservation({
        minute,
        protocol: candidateJevProtocolV60Document,
        trending: false,
        barOverrides,
        spreadBps: { COHR: 1.5, TSLA: 1.5, AMD: 1.5 },
        bidSize: { COHR: 50, TSLA: 40, AMD: 600 },
        askSize: { COHR: 600, TSLA: 1_000, AMD: 40 },
        xenonFilledSymbols: filled,
        positions: filled.map((symbol) => ({
          symbol,
          quantityAtoms: '100000000000',
          marketPriceMicros: '100900000',
        })),
      })
    }
    const initial = Result.getOrThrow(xenonEntryOrdersWithFeatures(makeF3Obs(1), { featureFlags: OBSERVED_ON_FLAGS }))
    expect(initial.map((c) => `${c.order.tag}:${c.order.symbol}`)).toEqual(['F3_W1A_L:COHR', 'F3_W1A_S:AMD'])
    const continued = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(makeF3Obs(2, ['COHR']), { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(continued.map((c) => `${c.order.tag}:${c.order.symbol}`)).toEqual(['F3_W1A_S:AMD'])
    for (const ctx of continued) {
      expect(ctx.observedRanking).toBe(true)
    }
  })
})

describe('V60 observedMarket across F1/F3/P2, technical ablation, and V59 controls', () => {
  test('delivers full observedMarket on V60 PAPER F1, F3, and P2 when xenonObservedRanking is true and omits it when false', () => {
    const expectedTagPrefixes: readonly (readonly [number, readonly string[]])[] = [
      [1, ['F1_', 'F3_W1A_']],
      [29, ['F3_W1B_']],
      [180, ['P2_MID']],
    ]
    for (const [minute, allowedPrefixes] of expectedTagPrefixes) {
      const fixture = makeObservedEntryFixture({ minute, retFor: LONG_LEADER_RET_FOR })
      const onOpts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }
      const offOpts: JevTradingSignalOptions = { featureFlags: OBSERVED_OFF_FLAGS }

      const onBatch = prepareObservedBatchRequests(fixture, onOpts)
      const onRequested = onBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      expect(onRequested.length).toBeGreaterThan(0)

      for (const candidate of onRequested) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        const tag = (candidate.request.request.numericalState['xenonCandidate'] as { readonly tag?: string })?.tag ?? ''
        expect(allowedPrefixes.some((p) => tag.startsWith(p))).toBe(true)
        const req = onBatch.builtBySymbol.get(candidate.symbol)!.jevRequest
        expect(lintV59XenonJevRequest(req)).toEqual([])
        const obs = (req.state.candidate as { readonly observedMarket?: ObservedMarket }).observedMarket
        expect(obs).toBeDefined()
        expect(Object.keys(obs!).sort()).toEqual(Object.keys(ObservedMarketSchema.fields).sort())
        const replayedReq = Result.getOrThrow(
          reproduceJevRequestFromObservation(candidate.request, fixture.observation.payload, onOpts),
        )
        expect(replayedReq.requestHash).toBe(candidate.request.requestHash)
      }
      const replayedBatch = Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, onBatch.plan, onOpts),
      )
      expect(replayedBatch.plan.batchId).toBe(onBatch.plan.batchId)

      const offBatch = prepareObservedBatchRequests(fixture, offOpts)
      expect(offBatch.requestedSymbols.length).toBeGreaterThan(0)
      for (const symbol of offBatch.requestedSymbols) {
        expect(offBatch.builtBySymbol.get(symbol)!.jevRequest.state.candidate).not.toHaveProperty('observedMarket')
      }
    }
  })

  test('stripping streaming technical indicators changes V60 Jev request hashes and flips technicalAvailability to MISSING', () => {
    const withTech = makeObservedEntryFixture({
      minute: 180,
      retFor: LONG_LEADER_RET_FOR,
      attachTechnicalSymbol: 'AMD',
    })
    const withoutTech = makeObservedEntryFixture({ minute: 180, retFor: LONG_LEADER_RET_FOR })
    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }

    const batchWith = prepareObservedBatchRequests(withTech, opts)
    const batchWithout = prepareObservedBatchRequests(withoutTech, opts)
    const builtWith = batchWith.builtBySymbol.get('AMD')
    const builtWithout = batchWithout.builtBySymbol.get('AMD')
    expect(builtWith).toBeDefined()
    expect(builtWithout).toBeDefined()
    if (builtWith === undefined || builtWithout === undefined) return

    const obsWith = (builtWith.jevRequest.state as { readonly candidate: { readonly observedMarket: ObservedMarket } })
      .candidate.observedMarket
    const obsWithout = (
      builtWithout.jevRequest.state as { readonly candidate: { readonly observedMarket: ObservedMarket } }
    ).candidate.observedMarket

    expect(obsWith.technicalAvailability).toBe('COMPLETE')
    expect(obsWithout.technicalAvailability).toBe('MISSING')
    expect(obsWith.rsiRegime).toBe('FIRM')
    expect(obsWithout.rsiRegime).toBe('UNAVAILABLE')
    expect(builtWithout.jevRequestHash).not.toBe(builtWith.jevRequestHash)
    expect(
      Result.getOrThrow(reproduceJevTradingSignalBatchEvidence(withTech.observation.payload, batchWith.plan, opts)).plan
        .batchId,
    ).toBe(batchWith.plan.batchId)
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(withoutTech.observation.payload, batchWithout.plan, opts),
      ).plan.batchId,
    ).toBe(batchWithout.plan.batchId)
  })

  test('V59 PAPER stays byte-identical with xenonObservedRanking toggled and rejects injected observedMarket', () => {
    for (const minute of [1, 29, 180] as const) {
      const fixture = makeObservedEntryFixture({
        minute,
        retFor: LONG_LEADER_RET_FOR,
        protocolDocument: candidateJevProtocolV59Document,
      })
      const offBatch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_OFF_FLAGS })
      const onBatch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
      expect(onBatch.plan.batchId).toBe(offBatch.plan.batchId)
      for (const candidate of onBatch.plan.candidates) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        const offCandidate = offBatch.plan.candidates.find((c) => c.symbol === candidate.symbol)
        expect(offCandidate?.status).toBe(JevCandidatePlanStatus.Requested)
        if (offCandidate?.status !== JevCandidatePlanStatus.Requested) continue
        expect(candidate.request.requestHash).toBe(offCandidate.request.requestHash)
        const onBuilt = onBatch.builtBySymbol.get(candidate.symbol)!
        const offBuilt = offBatch.builtBySymbol.get(candidate.symbol)!
        expect(onBuilt.jevRequest.state.candidate).not.toHaveProperty('observedMarket')
        expect(onBuilt.jevRequestHash).toBe(offBuilt.jevRequestHash)
        expect(onBuilt.chartHash).toBe(offBuilt.chartHash)
        expect(onBuilt.policyHash).toBe(offBuilt.policyHash)
      }
    }

    const v60Fixture = makeObservedEntryFixture({ minute: 180, retFor: LONG_LEADER_RET_FOR })
    const v60Batch = prepareObservedBatchRequests(v60Fixture, { featureFlags: OBSERVED_ON_FLAGS })
    const v60Req = v60Batch.plan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(v60Req?.status).toBe(JevCandidatePlanStatus.Requested)
    if (v60Req?.status === JevCandidatePlanStatus.Requested) {
      const injected = {
        ...v60Req.request.request,
        protocol: candidateJevProtocolV59Document,
      }
      expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(injected))).toBe(true)
    }
  })

  test('Dec 29 preflight keeps rqBps at QQQ (+3.4bp) across fill history, cooldown, held exposure, and borrow failure', async () => {
    const retFor = (symbol: string) => (symbol === 'QQQ' ? 3.4 : symbol === 'IWM' ? -13.5 : 8.2)
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const variants: readonly {
      readonly label: string
      readonly fixture: ReturnType<typeof makeObservedEntryFixture>
      readonly options: JevTradingSignalOptions
    }[] = [
      {
        label: 'clean',
        fixture: makeObservedEntryFixture({ minute: 180, retFor, transformQuote: tighterQqq }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
      },
      {
        label: 'losing QQQ LONG fill history',
        fixture: makeObservedEntryFixture({ minute: 180, retFor, transformQuote: tighterQqq }),
        options: {
          featureFlags: OBSERVED_ON_FLAGS,
          sessionClosedRoundTrips: [{ symbol: 'QQQ', side: 'LONG', netPnlMicros: '-25000000', closedAt: at(120) }],
        },
      },
      {
        label: 'QQQ LONG post-stop cooldown',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          transformQuote: tighterQqq,
          sessionStoppedSides: [{ symbol: 'QQQ', side: 'LONG', stoppedAt: at(120) }],
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
      },
      {
        label: 'QQQ open exposure',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          transformQuote: tighterQqq,
          heldPosition: { symbol: 'QQQ', side: 'LONG' },
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
      },
      {
        label: 'QQQ cooldown plus IWM borrow failure',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          transformQuote: tighterQqq,
          sessionStoppedSides: [{ symbol: 'QQQ', side: 'LONG', stoppedAt: at(120) }],
          mutateShortEligibility: (facts) => ({
            ...facts,
            IWM: { ...facts['IWM']!, easyToBorrow: false },
          }),
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
      },
    ]

    for (const { label, fixture, options } of variants) {
      const preOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, options, 'preflight'),
      )
      const prePlan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...preOpts, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(prePlan.rqBps, label).toBeCloseTo(3.4, 6)
      expect(prePlan.orders, label).toEqual([])
      expect(prePlan.observedP2ShortPeers, label).toEqual([])

      const verifiedOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, options, 'verified'),
      )
      const verifiedPlan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...verifiedOpts, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(verifiedPlan.rqBps, label).toBeCloseTo(3.4, 6)
      expect(verifiedPlan.orders, label).toEqual([])

      const events: (string | readonly string[])[] = []
      const loaded = await Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: fixture.observation.payload.cycleId,
            authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
            protocol: fixture.protocol,
            portfolio: fixture.portfolio,
            xenonHistory: fixture.observation.payload.xenonHistory!,
          },
          fixture.snapshot.manifest.rangeEndAt,
          Effect.sync(() => {
            events.push('snapshot')
            return fixture.snapshot
          }),
          (symbols) => {
            events.push(symbols)
            const facts = fixture.observation.payload.equityShortEligibility
            return Effect.succeed(
              facts === undefined
                ? undefined
                : Object.fromEntries(Object.entries(facts).filter(([symbol]) => symbols.includes(symbol))),
            )
          },
          undefined,
          options,
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
            readXenonWindow: () => Effect.succeed(null),
          }),
        ),
      )
      expect(events, label).toEqual(['snapshot'])
      const batch = prepareObservedBatchRequests({ ...fixture, owned: loaded.source }, options)
      expect(batch.requestedSymbols, label).toEqual([])
    }
  }, 30_000)

  test('unshortable QQQ keeps admitted SHORT rqBps anchored at QQQ, substitutes IWM, and replays cleanly', () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ' ? -35 : symbol === 'IWM' ? -25 : symbol === 'AMD' ? -110 : symbol === 'MSFT' ? -95 : -15
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const fixture = makeObservedEntryFixture({
      minute: 180,
      retFor,
      shortAllowed: true,
      transformQuote: tighterQqq,
      mutateShortEligibility: (facts) => ({
        ...facts,
        QQQ: { ...facts['QQQ']!, easyToBorrow: false },
      }),
    })
    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }
    const preOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, opts, 'preflight'),
    )
    const prePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...preOpts, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(prePlan.rqBps).toBeCloseTo(-35, 6)
    expect(prePlan.observedP2ShortPeers).toContain('IWM')

    const verifiedOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, opts, 'verified'),
    )
    const verifiedPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...verifiedOpts, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(verifiedPlan.rqBps).toBeCloseTo(-35, 6)
    expect(verifiedPlan.orders.map((order) => order.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])

    const batch = prepareObservedBatchRequests(fixture, opts)
    expect(batch.requestedSymbols).toEqual(['AMD', 'IWM', 'MSFT'])
    expect(batch.requestedSymbols).not.toContain('QQQ')
    const replay = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.plan, opts),
    )
    expect(replay.plan.batchId).toBe(batch.plan.batchId)
  })

  test('stale, future, and excluded QQQ quotes still disqualify QQQ as the observed P2 benchmark', () => {
    const baseOpts = {
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 35, IWM: -20, AMD: -80, MSFT: -70 },
    } as const
    const cases: readonly { readonly label: string; readonly obs: ReturnType<typeof makeObservation> }[] = [
      {
        label: 'stale QQQ quote',
        obs: makeObservation({
          ...baseOpts,
          maximumQuoteAgeMs: 5_000,
          quoteEventAt: { QQQ: at(180, 50_000) },
          quoteIngestedAt: { QQQ: at(180, 50_000) },
        }),
      },
      {
        label: 'future QQQ eventAt',
        obs: makeObservation({
          ...baseOpts,
          quoteEventAt: { QQQ: at(181, 2_000) },
          quoteIngestedAt: { QQQ: at(181, 500) },
        }),
      },
      {
        label: 'future QQQ ingestedAt',
        obs: makeObservation({
          ...baseOpts,
          quoteEventAt: { QQQ: at(181, 500) },
          quoteIngestedAt: { QQQ: at(181, 2_000) },
        }),
      },
      {
        label: 'excluded QQQ candidate',
        obs: makeObservation({
          ...baseOpts,
          candidateExclusions: [{ symbol: 'QQQ', reason: 'freshness', message: 'stale quote' }],
        }),
      },
    ]

    for (const { label, obs } of cases) {
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(obs, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(plan.rqBps, label).toBeCloseTo(-20, 6)
      expect(
        plan.orders.map((order) => order.symbol),
        label,
      ).toEqual(['AMD', 'MSFT', 'IWM'])
    }
  })

  test('skips SHORT borrow preflight when capacity is exhausted, unrelated position is held, or pinned fill opposes SHORT market', async () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ' ? -35 : symbol === 'IWM' ? -25 : symbol === 'AMD' ? -110 : symbol === 'MSFT' ? -95 : -15
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const observedAt = at(181, 1_000)
    const basePortfolio = xenonOpeningPortfolioAt(observedAt)
    const accountId = basePortfolio.brokerState.account.accountId
    const makeBrokerStateWithHoldings = (held: Parameters<typeof normalizedXenonHoldings>[0]) => {
      const { positions, orders } = normalizedXenonHoldings(held, accountId, observedAt)
      const base = {
        ...basePortfolio.brokerState,
        positions,
        orders,
        positionsObservedAt: observedAt,
        ordersObservedAt: observedAt,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(base))
      return {
        ...base,
        reconciliation: {
          ...base.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      }
    }

    const cases: readonly {
      readonly label: string
      readonly fixture: ReturnType<typeof makeObservedEntryFixture>
    }[] = [
      {
        label: 'exhausted open risk capacity',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          brokerState: makeBrokerStateWithHoldings([
            {
              symbol: 'AMZN',
              quantityAtoms: (700n * quantityScale).toString(),
              marketPriceMicros: '100000000',
              stopPriceMicros: '90200000',
              stopLimitPriceMicros: '90000000',
              profitLimitPriceMicros: '120000000',
            },
            {
              symbol: 'META',
              quantityAtoms: (700n * quantityScale).toString(),
              marketPriceMicros: '100000000',
              stopPriceMicros: '90200000',
              stopLimitPriceMicros: '90000000',
              profitLimitPriceMicros: '120000000',
            },
          ]),
        }),
      },
      {
        label: 'unrelated open position from earlier window',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          heldPosition: { symbol: 'NVDA', side: 'LONG' },
        }),
      },
      {
        label: 'pinned LONG fill opposing SHORT market',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          xenonFilledSymbols: ['AMD'],
          heldPosition: { symbol: 'AMD', side: 'LONG' },
        }),
      },
    ]

    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }
    for (const { label, fixture } of cases) {
      const preOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, opts, 'preflight'),
      )
      const prePlan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...preOpts, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(prePlan.rqBps, label).toBeCloseTo(-35, 6)
      expect(prePlan.orders, label).toEqual([])
      expect(prePlan.observedP2ShortPeers, label).toEqual([])

      const events: (string | readonly string[])[] = []
      const loaded = await Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: fixture.observation.payload.cycleId,
            authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
            protocol: fixture.protocol,
            portfolio: fixture.portfolio,
            xenonHistory: fixture.observation.payload.xenonHistory!,
            ...(fixture.observation.payload.xenonFilledSymbols === undefined
              ? {}
              : { xenonFilledSymbols: fixture.observation.payload.xenonFilledSymbols }),
          },
          fixture.snapshot.manifest.rangeEndAt,
          Effect.sync(() => {
            events.push('snapshot')
            return fixture.snapshot
          }),
          (symbols) => {
            events.push(symbols)
            const facts = fixture.observation.payload.equityShortEligibility
            return Effect.succeed(
              facts === undefined
                ? undefined
                : Object.fromEntries(Object.entries(facts).filter(([symbol]) => symbols.includes(symbol))),
            )
          },
          undefined,
          opts,
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
            readXenonWindow: () => Effect.succeed(null),
          }),
        ),
      )
      expect(events, label).toEqual(['snapshot'])
      const batch = prepareObservedBatchRequests({ ...fixture, owned: loaded.source }, opts)
      expect(batch.requestedSymbols, label).toEqual([])
    }
  }, 30_000)

  test('keeps SHORT benchmark direction invariant across own-trading states with real P3 and #17921 funding', () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ' ? -35 : symbol === 'IWM' ? -25 : symbol === 'AMD' ? -110 : symbol === 'MSFT' ? -95 : -15
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const observedAt = at(181, 1_000)
    const basePortfolio = xenonOpeningPortfolioAt(observedAt)
    const accountId = basePortfolio.brokerState.account.accountId
    const makeBrokerState = (held: Parameters<typeof normalizedXenonHoldings>[0]) => {
      const { positions, orders } = normalizedXenonHoldings(held, accountId, observedAt)
      const base = {
        ...basePortfolio.brokerState,
        positions,
        orders,
        positionsObservedAt: observedAt,
        ordersObservedAt: observedAt,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(base))
      return {
        ...base,
        reconciliation: {
          ...base.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      }
    }

    const variants: readonly {
      readonly label: string
      readonly fixture: ReturnType<typeof makeObservedEntryFixture>
      readonly options: JevTradingSignalOptions
      readonly expectedOrders: readonly string[]
      readonly expectedShortPeers?: readonly string[]
    }[] = [
      {
        label: 'clean flat account',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: ['AMD', 'MSFT', 'QQQ'],
      },
      {
        label: 'pinned QQQ SHORT with protection',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          xenonFilledSymbols: ['QQQ'],
          heldPosition: { symbol: 'QQQ', side: 'SHORT' },
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: ['AMD', 'MSFT'],
      },
      {
        label: 'pinned AMD SHORT with protection',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          xenonFilledSymbols: ['AMD'],
          heldPosition: { symbol: 'AMD', side: 'SHORT' },
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: ['MSFT', 'QQQ'],
      },
      {
        label: 'unrelated held trade',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          heldPosition: { symbol: 'NVDA', side: 'LONG' },
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: [],
        expectedShortPeers: [],
      },
      {
        label: 'QQQ SHORT post-stop cooldown',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          sessionStoppedSides: [{ symbol: 'QQQ', side: 'SHORT', stoppedAt: at(170) }],
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: ['AMD', 'MSFT', 'IWM'],
      },
      {
        label: 'QQQ SHORT reentry block',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
        }),
        options: {
          featureFlags: OBSERVED_ON_FLAGS,
          sessionClosedRoundTrips: [{ symbol: 'QQQ', side: 'SHORT', netPnlMicros: '-25000000', closedAt: at(120) }],
        },
        expectedOrders: ['AMD', 'MSFT', 'IWM'],
      },
      {
        label: 'QQQ unshortable',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          mutateShortEligibility: (facts) => ({ ...facts, QQQ: { ...facts['QQQ']!, easyToBorrow: false } }),
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: ['AMD', 'MSFT', 'IWM'],
      },
      {
        label: 'QQQ and IWM unshortable',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          mutateShortEligibility: (facts) => ({
            ...facts,
            QQQ: { ...facts['QQQ']!, easyToBorrow: false },
            IWM: { ...facts['IWM']!, easyToBorrow: false },
          }),
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: ['AMD', 'MSFT'],
      },
      {
        label: 'exhausted open risk capacity',
        fixture: makeObservedEntryFixture({
          minute: 180,
          retFor,
          shortAllowed: true,
          transformQuote: tighterQqq,
          brokerState: makeBrokerState([
            {
              symbol: 'AMZN',
              quantityAtoms: (700n * quantityScale).toString(),
              marketPriceMicros: '100000000',
              stopPriceMicros: '90200000',
              stopLimitPriceMicros: '90000000',
              profitLimitPriceMicros: '120000000',
            },
            {
              symbol: 'META',
              quantityAtoms: (700n * quantityScale).toString(),
              marketPriceMicros: '100000000',
              stopPriceMicros: '90200000',
              stopLimitPriceMicros: '90000000',
              profitLimitPriceMicros: '120000000',
            },
          ]),
        }),
        options: { featureFlags: OBSERVED_ON_FLAGS },
        expectedOrders: [],
        expectedShortPeers: [],
      },
    ]

    for (const { label, fixture, options, expectedOrders, expectedShortPeers } of variants) {
      const liveOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, options, 'verified'),
      )
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...liveOpts, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(plan.rqBps, label).toBeCloseTo(-35, 6)
      expect(plan.rqBenchmarkAtr10Bps, label).toBeCloseTo(180, 6)
      expect(
        plan.orders.map((order) => order.symbol),
        label,
      ).toEqual([...expectedOrders])
      for (const order of plan.orders) {
        if (order.action === 'ENTER') expect(order.side, label).toBe('SHORT')
      }
      if (expectedShortPeers !== undefined) {
        expect(plan.observedP2ShortPeers, label).toEqual([...expectedShortPeers])
      }
    }

    // Adverse market-failure control: thin/excluded QQQ still disqualifies QQQ identically for clean and cooldown accounts.
    const excludedClean = makeObservedEntryFixture({
      minute: 180,
      retFor: (symbol) =>
        symbol === 'QQQ' ? 35 : symbol === 'IWM' ? -20 : symbol === 'AMD' ? -80 : symbol === 'MSFT' ? -70 : -15,
      shortAllowed: true,
      transformQuote: (quote, close) =>
        quote.symbol === 'QQQ'
          ? { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 500, askSize: 10 }
          : tighterQqq(quote, close),
    })
    const excludedCooldown = makeObservedEntryFixture({
      minute: 180,
      retFor: (symbol) =>
        symbol === 'QQQ' ? 35 : symbol === 'IWM' ? -20 : symbol === 'AMD' ? -80 : symbol === 'MSFT' ? -70 : -15,
      shortAllowed: true,
      sessionStoppedSides: [{ symbol: 'QQQ', side: 'LONG', stoppedAt: at(170) }],
      transformQuote: (quote, close) =>
        quote.symbol === 'QQQ'
          ? { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 500, askSize: 10 }
          : tighterQqq(quote, close),
    })
    for (const fixture of [excludedClean, excludedCooldown]) {
      const liveOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(
          fixture.owned.verified,
          undefined,
          { featureFlags: OBSERVED_ON_FLAGS },
          'verified',
        ),
      )
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...liveOpts, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(plan.rqBps).toBeCloseTo(-20, 6)
      expect(plan.orders.map((order) => order.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])
    }
  }, 30_000)

  test('full SHORT borrow substitution + P3 peer replacement flows through loadNativeEntryObservation, decideJevEntry, and compileJevEntry', async () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ'
        ? -35
        : symbol === 'IWM'
          ? -25
          : symbol === 'AMD'
            ? -110
            : symbol === 'NVDA'
              ? -95
              : symbol === 'MSFT'
                ? -90
                : -15
    // Walsh-like orthogonal oscillations over m=151..174 (smooth ramp on m=175..180 for confirming recent return):
    // AMD & IWM share waveA (corr ~ 1); QQQ & NVDA share waveB (corr ~ 0 vs IWM); MSFT uses waveC (orthogonal to both).
    const waveFor = (symbol: string, t: number): number => {
      if (t <= 150 || t > 174) return 0
      const step = t - 151
      if (symbol === 'AMD' || symbol === 'IWM') return step % 2 === 0 ? 1 : -1
      if (symbol === 'QQQ' || symbol === 'NVDA') return step % 4 < 2 ? 1 : -1
      if (symbol === 'MSFT') return step % 8 < 4 ? 1 : -1
      return 0
    }
    const closeAtMinute = (symbol: string, t: number, origin: number): number => {
      const startMin = Math.max(0, origin - 30)
      const span = Math.max(1, origin - startMin)
      const frac = t <= startMin ? 0 : Math.min(1, (t - startMin) / span)
      return 100 * (1 + (retFor(symbol) * frac + 3 * waveFor(symbol, t)) / 10_000)
    }
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const fixture = makeObservedEntryFixture({
      minute: 180,
      retFor,
      closeAtMinute,
      shortAllowed: true,
      transformQuote: tighterQqq,
      mutateShortEligibility: (facts) => ({
        ...facts,
        QQQ: { ...facts['QQQ']!, easyToBorrow: false },
      }),
    })
    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }
    const events: (string | readonly string[])[] = []
    const loaded = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.observation.payload.cycleId,
          authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
          protocol: fixture.protocol,
          portfolio: fixture.portfolio,
          xenonHistory: fixture.observation.payload.xenonHistory!,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.sync(() => {
          events.push('snapshot')
          return fixture.snapshot
        }),
        (symbols) => {
          events.push(symbols)
          const facts = fixture.observation.payload.equityShortEligibility!
          return Effect.succeed(Object.fromEntries(Object.entries(facts).filter(([s]) => symbols.includes(s))))
        },
        undefined,
        opts,
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    expect(events[0]).toBe('snapshot')
    expect(Array.isArray(events[1])).toBe(true)
    const queriedSymbols = events[1] as readonly string[]
    expect(queriedSymbols).toContain('IWM')
    expect(queriedSymbols).toContain('NVDA')
    expect(queriedSymbols).toContain('QQQ')

    const verifiedOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(loaded.source.verified, undefined, opts, 'verified'),
    )
    const verifiedPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(loaded.source.verified, { ...verifiedOpts, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(verifiedPlan.rqBps).toBeCloseTo(-35, 6)
    expect(verifiedPlan.orders.map((order) => order.symbol)).toEqual(['MSFT', 'NVDA', 'IWM'])

    const batch = prepareObservedBatchRequests({ ...fixture, owned: loaded.source }, opts)
    expect(batch.requestedSymbols).toEqual(['IWM', 'MSFT', 'NVDA'])
    expect(
      Result.getOrThrow(reproduceJevTradingSignalBatchEvidence(loaded.observation.payload, batch.plan, opts)).plan
        .batchId,
    ).toBe(batch.plan.batchId)

    const liveBatch = await buildBatchResultForFixture(
      { ...fixture, owned: loaded.source, observation: loaded.observation },
      OBSERVED_ON_FLAGS,
      {
        responseFor: (_sym, req) =>
          makeV59Response(req, {
            catalyst: 0.9,
            excursion: 0.9,
            exhaustionChase: 0.05,
            adverseReversal: 0.05,
            brokenTape: 0.04,
            scoreProbs: { '0': 0.01, '1': 0.02, '2': 0.07, '3': 0.3, '4': 0.6 },
          }),
      },
    )
    const evidence = Result.getOrThrow(
      prepareJevDecisionEvidence(liveBatch.prepared, liveBatch.batchResult, liveBatch.decidedAt),
    )
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols.length).toBe(1)
    expect(['MSFT', 'NVDA', 'IWM']).toContain(target.selectedSymbols[0]!)
    expect(target.targetWeights[target.selectedSymbols[0]!]!).toBeLessThan(0)
    expect(rollingEntryRejection(target, fixture.snapshot)).toBeUndefined()

    const draft = nativeJevCycleDraft(fixture.protocol, fixture.query.calendar, fixture.accountId, 'a'.repeat(64))
    const pricingAt = new Date(Date.parse(target.decidedAt) + 10).toISOString()
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(
        draft,
        fixture.protocol,
        fixture.query.calendar,
        pricingAt,
        target.selectedSymbols,
        IntradaySnapshotPurpose.EntryPricing,
      ),
    )
    const makePricing = (mutateQuote?: (quote: RawFixtureQuote) => RawFixtureQuote) =>
      streamingFixtureFromRaw(
        {
          ...fixture.raw,
          bars: fixture.bars,
          quotes: fixture.quotes
            .filter((q) => target.selectedSymbols.includes(q.symbol))
            .map((q) => {
              const updated = { ...q, eventAt: pricingAt, ingestedAt: pricingAt }
              return mutateQuote === undefined ? updated : mutateQuote(updated)
            }),
          trades: fixture.trades
            .filter((tr) => target.selectedSymbols.includes(tr.symbol))
            .map((tr) => ({ ...tr, eventAt: pricingAt, ingestedAt: pricingAt })),
        },
        pricingQuery,
      ).snapshot

    const validCompiled = Result.getOrThrow(
      compileJevEntry(target, fixture.snapshot, makePricing(), { featureFlags: OBSERVED_ON_FLAGS }),
    )
    const doc = await buildAndDecodeExecutionDoc(
      {
        draft,
        portfolio: fixture.portfolio,
        protocol: fixture.protocol,
        calendar,
        sessionDate,
        protectionGroups: undefined,
      },
      validCompiled,
    )
    const intentTarget = doc.targetPlan.intentTargets.find((t) => t.symbol === target.selectedSymbols[0]!)
    expect(intentTarget?.side).toBe(OrderSide.Sell)

    // Adverse repricing at fresh submit (wide spread > 25bp) fails closed without flipping direction.
    const wideReprice = compileJevEntry(
      target,
      fixture.snapshot,
      makePricing((q) => ({ ...q, bidPrice: q.bidPrice - 0.2, askPrice: q.askPrice + 0.2 })),
      { featureFlags: OBSERVED_ON_FLAGS },
    )
    expect(Result.isFailure(wideReprice)).toBe(true)
    if (Result.isFailure(wideReprice)) {
      expect(wideReprice.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (wideReprice.failure instanceof JevAwaitingEvidence) {
        expect(wideReprice.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
      }
    }
  }, 30_000)

  test('grace continuation keeps rqBps anchored at QQQ when QQQ quote drifts -20bp (chasing SHORT past anti-chase cap)', () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ' ? -35 : symbol === 'IWM' ? -25 : symbol === 'AMD' ? -110 : symbol === 'MSFT' ? -95 : -15
    const tighterQqqWithDrift = (quote: RawFixtureQuote, close: number) => {
      if (quote.symbol === 'QQQ') {
        const drifted = close * 0.998 // -20bp: favorable to SHORT momentum (within 35bp market drift), > 15bp grace anti-chase cap
        return { ...quote, bidPrice: drifted - 0.01, askPrice: drifted + 0.01, bidSize: 500, askSize: 700 }
      }
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const fixture = makeObservedEntryFixture({
      minute: 181,
      retFor,
      shortAllowed: true,
      xenonFilledSymbols: ['AMD'],
      heldPosition: { symbol: 'AMD', side: 'SHORT' },
      transformQuote: tighterQqqWithDrift,
    })
    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }
    const liveOpts = Result.getOrThrow(resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, opts))
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { ...liveOpts, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(plan.rqBps).toBeCloseTo(-35, 6)
    expect(plan.orders.map((order) => order.symbol)).toEqual(['MSFT', 'IWM'])
    expect(plan.orders.map((order) => order.symbol)).not.toContain('QQQ')
    expect(plan.orders.map((order) => order.symbol)).not.toContain('AMD')
  })

  const runLiveObserveDecisionPipeline = async (input: {
    readonly fixture: ReturnType<typeof makeObservedEntryFixture>
    readonly shortingEnabled?: boolean
    readonly noShorting?: boolean
    readonly assetOverrides?: Readonly<Record<string, { readonly borrowStatus: 'easy_to_borrow' | 'hard_to_borrow' }>>
    readonly sessionStoppedSides?: ReconciliationPassResult['sessionStoppedSides']
    readonly sessionClosedRoundTrips?: ReconciliationPassResult['sessionClosedRoundTrips']
    readonly onBeforeConfirm?: (state: {
      noShorting: boolean
      assetOverrides: Record<string, { readonly borrowStatus: 'easy_to_borrow' | 'hard_to_borrow' }>
    }) => void
    readonly mutatePricingQuote?: (quote: RawFixtureQuote) => RawFixtureQuote
  }) => {
    const { fixture } = input
    const strategy = makeJevStrategyRuntime(fixture.protocol, provenance)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, strategy, BrokerEnvironment.Sandbox),
    )
    const draft = nativeJevCycleDraft(fixture.protocol, fixture.query.calendar, fixture.accountId, 'a'.repeat(64))
    const cycle = { ...makeInitialCycle(draft, fixture.observedAt), state: CycleState.Active }
    const calendarObs = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(fixture.query.calendar)
    const observedAtMs = Date.parse(fixture.observedAt)
    const brokerMut = {
      noShorting: input.noShorting ?? false,
      assetOverrides: { ...input.assetOverrides } as Record<
        string,
        { readonly borrowStatus: 'easy_to_borrow' | 'hard_to_borrow' }
      >,
    }
    const assetReads: { readonly symbol: string; readonly postPricing: boolean }[] = []
    const jevCalled: string[] = []
    const storedBatches = new Map<string, JevBatchEvidence>()
    let pricingEntered = false
    let beforeConfirmCalled = false

    const makeReconciliation = (at: string): ReconciliationPassResult => {
      const base = {
        ...fixture.portfolio.brokerState,
        account: { ...fixture.portfolio.brokerState.account, observedAt: at },
        positionsObservedAt: at,
        ordersObservedAt: at,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(base))
      const brokerState = {
        ...base,
        reconciliation: {
          ...base.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: at,
        },
      }
      return {
        brokerState,
        report: {
          reconciliation: brokerState.reconciliation,
          metrics: {
            brokerPollAgeMs: 0,
            oldestUnknownMutationAgeMs: 0,
            cashDifferenceMicros: '0',
            positionDifferenceMicros: '0',
            equityDifferenceMicros: '0',
            accountingExact: true,
            discrepancyCount: 0,
          },
        },
        riskContext: {
          tradingDate: sessionDate,
          authority: {
            schemaVersion: legacyAuthorityStateSchemaVersion,
            generationHash: 'b'.repeat(64),
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: at,
          },
          authorityObservedAt: at,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: brokerState.account.equityMicros,
          peakEquityMicros: brokerState.account.equityMicros,
        },
        ...(input.sessionStoppedSides === undefined ? {} : { sessionStoppedSides: input.sessionStoppedSides }),
        ...(input.sessionClosedRoundTrips === undefined
          ? {}
          : { sessionClosedRoundTrips: input.sessionClosedRoundTrips }),
      }
    }

    const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString())
    const wrapEvidence = (value: unknown, at: string) => ({
      requestId: 'observed-ranking-live-fixture',
      status: 200,
      contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
      observedAt: at,
    })
    const accountBase = fixture.portfolio.brokerState.account
    const brokerRead = {
      account: nowIso.pipe(
        Effect.map((at) => {
          const value = {
            id: fixture.accountId,
            status: AccountStatus.Active,
            currency: 'USD' as const,
            cashMicros: accountBase.cashMicros,
            cashReportingQuantumMicros: '1' as const,
            equityMicros: accountBase.equityMicros,
            lastEquityMicros: accountBase.equityMicros,
            cryptoStatus: null,
            cryptoFeeTier: null,
            nonMarginableBuyingPowerMicros: null,
            buyingPowerMicros: accountBase.buyingPowerMicros,
            accountBlocked: false,
            tradingBlocked: false,
            tradeSuspendedByUser: false,
            shortingEnabled: input.shortingEnabled ?? true,
            observedAt: at,
          }
          return { value, evidence: wrapEvidence(value, at) }
        }),
      ),
      accountConfiguration: nowIso.pipe(
        Effect.map((at) => {
          const value = Result.getOrThrow(
            normalizeAccountConfigurationResult({ fractional_trading: true, no_shorting: brokerMut.noShorting }, at),
          )
          return { value, evidence: wrapEvidence(value, at) }
        }),
      ),
      assetBySymbol: (symbol: string) =>
        nowIso.pipe(
          Effect.map((at) => {
            assetReads.push({ symbol, postPricing: pricingEntered })
            const borrowStatus = brokerMut.assetOverrides[symbol]?.borrowStatus ?? 'easy_to_borrow'
            const value = Result.getOrThrow(
              normalizeAssetResult(
                {
                  id: '12345678-1234-4234-8234-123456789abc',
                  symbol,
                  class: AssetClass.UsEquity,
                  exchange: AssetExchange.Nasdaq,
                  status: AssetStatus.Active,
                  tradable: true,
                  fractionable: true,
                  marginable: true,
                  shortable: true,
                  borrow_status: borrowStatus,
                },
                symbol,
                at,
              ),
            )
            return { value, evidence: wrapEvidence(value, at) }
          }),
        ),
      marketCalendar: (query: Parameters<BrokerReadShape['marketCalendar']>[0]) =>
        nowIso.pipe(
          Effect.map((at) => ({
            value: calendarObs,
            evidence: { ...wrapEvidence(calendarObs, at), query },
          })),
        ),
    } as unknown as BrokerReadShape

    const jevHttpClient = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array body')
        const raw =
          request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
        const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as V59XenonJevRequest
        jevCalled.push(parsed.state.symbol)
        yield* TestClock.adjust('10 millis')
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(makeV59Response(parsed)), { status: 200 }),
        )
      }),
    )

    const batchStore: JevBatchStore['Service'] = {
      read: (batchId) => Effect.succeed(storedBatches.get(batchId) ?? null),
      pending: () => Effect.succeed([]),
      begin: (batch) =>
        Effect.gen(function* () {
          const claimedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
          const dispatches = batch.plan.candidates
            .filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested)
            .map((candidate) => Result.getOrThrow(makeJevDispatch({ request: candidate.request, claimedAt })))
          const evidence = retainJevBatchPreparation({ plan: batch.plan, result: null }, batch)
          storedBatches.set(batch.plan.batchId, evidence)
          return { ...evidence, dispatches, admissionKind: 'ClaimedForLocalEvaluation' as const }
        }),
      finish: () => Effect.die('unexpected finish'),
      complete: (plan, _obs, result) =>
        Effect.sync(() => {
          const started = storedBatches.get(plan.batchId)
          const prepared = started && retainedJevBatchPreparation(started)
          if (!prepared) throw new Error('Expected admitted batch')
          const evidence = retainJevBatchPreparation({ plan, result }, prepared)
          storedBatches.set(plan.batchId, evidence)
          return evidence
        }),
    }

    const observeInput = {
      authorityGenerationHash: 'b'.repeat(64),
      cycle,
      executionModel: fixture.protocol.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(makeReconciliation(fixture.observedAt)),
      reconcileForPricing: () =>
        Effect.gen(function* () {
          if (!beforeConfirmCalled) {
            beforeConfirmCalled = true
            input.onBeforeConfirm?.(brokerMut)
          }
          yield* TestClock.adjust('10 millis')
          const nowMs = yield* Clock.currentTimeMillis
          return {
            reconciliation: makeReconciliation(new Date(nowMs).toISOString()),
            freshUntil: nowMs + 30_000,
          }
        }),
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: (query: IntradaySnapshotQuery) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((nowMs) => {
              const observedAt = new Date(nowMs).toISOString()
              if (query.purpose === IntradaySnapshotPurpose.EntryPricing) {
                pricingEntered = true
                const targetSet = new Set(query.symbols ?? query.universe)
                return streamingFixtureFromRaw(
                  {
                    ...fixture.raw,
                    bars: fixture.bars,
                    quotes: fixture.quotes
                      .filter((q) => targetSet.has(q.symbol))
                      .map((q) => {
                        const updated = { ...q, eventAt: observedAt, ingestedAt: observedAt }
                        return input.mutatePricingQuote === undefined ? updated : input.mutatePricingQuote(updated)
                      }),
                    trades: fixture.trades
                      .filter((tr) => targetSet.has(tr.symbol))
                      .map((tr) => ({ ...tr, eventAt: observedAt, ingestedAt: observedAt })),
                  },
                  { ...query, observedAt },
                ).snapshot
              }
              if (query.observedAt === fixture.snapshot.manifest.observedAt) return fixture.snapshot
              return streamingFixtureFromRaw(
                { ...fixture.raw, bars: fixture.bars, quotes: fixture.quotes, trades: fixture.trades },
                query,
              ).snapshot
            }),
          ),
        verifyReference: () => Effect.die('unused'),
      },
    }

    const layers = Layer.mergeAll(
      Logger.layer([]),
      entryInferenceFixtureLayer,
      BaynFeatureFlagsStatic(OBSERVED_ON_FLAGS),
      Layer.succeed(BrokerRead, brokerRead),
      Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fixture.observation.payload.xenonHistory!) }),
      Layer.succeed(CandidateObservationStore, {
        record: () => Effect.void,
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }),
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('unused'),
        recordAll: () => Effect.succeed(new Map()),
      }),
      Layer.succeed(JevBatchStore, batchStore),
      Layer.succeed(JevInferenceWorkStore, {
        pending: () => Effect.succeed([]),
        settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
        read: () => Effect.succeed(null),
        claim: () => Effect.die('unexpected claim'),
        resume: () => Effect.succeed(null),
      }),
      JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
      ),
      Layer.succeed(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
    )

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(observedAtMs)
        const prep = yield* Effect.fromResult(prepareObserveDecisionReads(observeInput))
        const read = yield* readObserveDecisionFacts(observeInput, prep, Authority.Execution)
        const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(observeInput, read.facts))
        const { compiled, facts } = yield* compileObserveStrategyDecision(
          observeInput,
          read.facts,
          sessionBinding,
          Authority.Execution,
          read.portfolio,
          observeNativeEntry,
        )
        const document = yield* buildCompiledCycleDecision(
          observeInput,
          { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
          compiled,
          facts,
        )
        if (document.schemaVersion !== 'bayn.paper-cycle-decision.v2') {
          throw new Error(`Expected execution decision document, got ${document.schemaVersion}`)
        }
        return { compiled, facts, document }
      }).pipe(Effect.result, Effect.provide(layers), Effect.provide(TestClock.layer())),
    )

    return {
      outcome,
      assetReads,
      postPricingAssetReads: assetReads.filter((read) => read.postPricing).map((read) => read.symbol),
      jevCalled,
      protocol: fixture.protocol,
    }
  }

  test('live compileObserveStrategyDecision keeps weak benchmark veto invariant across own-trading states while honoring market-data exclusions', async () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ' ? -5 : symbol === 'IWM' ? -25 : symbol === 'AMD' ? -110 : symbol === 'MSFT' ? -95 : -15
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }

    const vetoVariants = [
      { label: 'clean flat account' },
      { label: 'QQQ hard_to_borrow', assetOverrides: { QQQ: { borrowStatus: 'hard_to_borrow' as const } } },
      {
        label: 'QQQ SHORT post-stop cooldown',
        sessionStoppedSides: [{ symbol: 'QQQ', side: 'SHORT' as const, stoppedAt: at(170) }],
      },
      {
        label: 'QQQ SHORT reentry block',
        sessionClosedRoundTrips: [
          { symbol: 'QQQ', side: 'SHORT' as const, netPnlMicros: '-25000000', closedAt: at(120) },
        ],
      },
    ] as const

    for (const variant of vetoVariants) {
      const fixture = makeObservedEntryFixture({
        minute: 180,
        retFor,
        shortAllowed: true,
        transformQuote: tighterQqq,
        ...('sessionStoppedSides' in variant ? { sessionStoppedSides: variant.sessionStoppedSides } : {}),
      })
      const run = await runLiveObserveDecisionPipeline({
        fixture,
        ...('assetOverrides' in variant ? { assetOverrides: variant.assetOverrides } : {}),
        ...('sessionStoppedSides' in variant ? { sessionStoppedSides: variant.sessionStoppedSides } : {}),
        ...('sessionClosedRoundTrips' in variant ? { sessionClosedRoundTrips: variant.sessionClosedRoundTrips } : {}),
      })
      expect(run.assetReads, variant.label).toEqual([])
      expect(run.jevCalled, variant.label).toEqual([])
      if (Result.isFailure(run.outcome)) {
        expect(run.outcome.failure, variant.label).toMatchObject({
          _tag: 'ObserveDecisionAwaitingSignal',
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
        })
      } else {
        expect(run.outcome.success.document.targetPlan.intentTargets, variant.label).toEqual([])
        expect(run.outcome.success.document.targetPlan.status, variant.label).toBe(TargetPlanStatus.NoTrade)
        const wire = JSON.parse(JSON.stringify(run.outcome.success.document)) as unknown
        expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, run.protocol)), variant.label).toBe(
          true,
        )
      }
    }

    // Upstream market-data failure (thin QQQ quote < $5,000) disqualifies QQQ identically for clean and cooldown accounts.
    const thinQqq = (quote: RawFixtureQuote, close: number) =>
      quote.symbol === 'QQQ'
        ? { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 10, askSize: 10 }
        : tighterQqq(quote, close)
    const thinClean = await runLiveObserveDecisionPipeline({
      fixture: makeObservedEntryFixture({ minute: 180, retFor, shortAllowed: true, transformQuote: thinQqq }),
    })
    const cooldown = [{ symbol: 'QQQ', side: 'SHORT' as const, stoppedAt: at(170) }]
    const thinCooldown = await runLiveObserveDecisionPipeline({
      fixture: makeObservedEntryFixture({
        minute: 180,
        retFor,
        shortAllowed: true,
        transformQuote: thinQqq,
        sessionStoppedSides: cooldown,
      }),
      sessionStoppedSides: cooldown,
    })
    const selectedSymbols: string[] = []
    for (const run of [thinClean, thinCooldown]) {
      expect(Result.isSuccess(run.outcome)).toBe(true)
      const { document } = Result.getOrThrow(run.outcome)
      expect(document.dispatchable).toBe(true)
      const target = document.targetPlan.intentTargets[0]!
      expect(target.side).toBe(OrderSide.Sell)
      selectedSymbols.push(target.symbol)
      const wire = JSON.parse(JSON.stringify(document)) as unknown
      expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, run.protocol))).toBe(true)
    }
    expect(selectedSymbols[0]).toBe(selectedSymbols[1])
  }, 30_000)

  test('live compileObserveStrategyDecision preserves SHORT direction across borrow substitution, repricing deterioration, and live borrow revocation', async () => {
    const retFor = (symbol: string) =>
      symbol === 'QQQ' ? -35 : symbol === 'IWM' ? -25 : symbol === 'AMD' ? -110 : symbol === 'MSFT' ? -95 : -15
    const tighterQqq = (quote: RawFixtureQuote, close: number) => {
      const half = quote.symbol === 'IWM' ? 0.02 : 0.01
      return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 500, askSize: 700 }
    }
    const baseOverrides = { QQQ: { borrowStatus: 'hard_to_borrow' as const } }

    const healthy = await runLiveObserveDecisionPipeline({
      fixture: makeObservedEntryFixture({ minute: 180, retFor, shortAllowed: true, transformQuote: tighterQqq }),
      assetOverrides: baseOverrides,
    })
    expect(Result.isSuccess(healthy.outcome)).toBe(true)
    const { document } = Result.getOrThrow(healthy.outcome)
    expect(document.dispatchable).toBe(true)
    expect(healthy.jevCalled).not.toContain('QQQ')
    const target = document.targetPlan.intentTargets[0]!
    expect(target.side).toBe(OrderSide.Sell)
    expect(healthy.postPricingAssetReads).toContain(target.symbol)
    const wire = JSON.parse(JSON.stringify(document)) as unknown
    expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, healthy.protocol))).toBe(true)

    for (const [label, mutatePricingQuote] of [
      [
        'wide spread > 25bp',
        (q: RawFixtureQuote) => ({ ...q, bidPrice: q.bidPrice - 0.2, askPrice: q.askPrice + 0.2 }),
      ],
      [
        'adverse reversal > 10bp against SHORT',
        (q: RawFixtureQuote) => ({ ...q, bidPrice: q.bidPrice + 0.2, askPrice: q.askPrice + 0.2 }),
      ],
    ] as const) {
      const deteriorated = await runLiveObserveDecisionPipeline({
        fixture: makeObservedEntryFixture({ minute: 180, retFor, shortAllowed: true, transformQuote: tighterQqq }),
        assetOverrides: baseOverrides,
        mutatePricingQuote,
      })
      expect(deteriorated.postPricingAssetReads, label).toEqual([])
      expect(Result.isFailure(deteriorated.outcome), label).toBe(true)
      if (Result.isFailure(deteriorated.outcome)) {
        expect(deteriorated.outcome.failure, label).toMatchObject({
          _tag: 'ObserveDecisionAwaitingSignal',
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
        })
      }
    }

    const revokedFixture = makeObservedEntryFixture({
      minute: 180,
      retFor,
      shortAllowed: true,
      transformQuote: tighterQqq,
    })
    const revoked = await runLiveObserveDecisionPipeline({
      fixture: revokedFixture,
      assetOverrides: baseOverrides,
      onBeforeConfirm: (state) => {
        for (const symbol of revokedFixture.query.candidateSymbols ?? []) {
          state.assetOverrides[symbol] = { borrowStatus: 'hard_to_borrow' }
        }
      },
    })
    expect(revoked.postPricingAssetReads.length).toBeGreaterThanOrEqual(1)
    expect(Result.isFailure(revoked.outcome)).toBe(true)
    if (Result.isFailure(revoked.outcome)) {
      expect(revoked.outcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
  }, 30_000)
})

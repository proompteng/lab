import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { BrokerRead, MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { operationalError, type OperationalError } from '../errors'
import { Authority, KillState } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
} from '../feature-flags/catalog'
import { BaynFeatureFlagsLive } from '../feature-flags/service'
import type { FliptFetch } from '../feature-flags/client'
import {
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradaySnapshotQuery,
} from '../market-data/intraday/model'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../observe-composition/decision-builder/entry-observation'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeRegisteredJevExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchStore } from './batch-evaluation'
import { JevClientLive } from './client'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { JevInferenceWorkStore } from './inference-work'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, JevAwaitingEvidence, jevObservedP2BasisQuery, jevPricingQuery } from './runtime'
import { indexedXenonPeers } from './trading-signals'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { matchedPeerCorrelation } from './xenon-peer-context'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  normalizedXenonHoldings,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

const BASE_QUALITY = {
  catalyst: 0.76,
  excursion: 0.75,
  exhaustionChase: 0.12,
  adverseReversal: 0.1,
  brokenTape: 0.08,
  scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
} as const

// Disjoint 5bp pulses at odd steps preserve exact bar-0/bar-30 endpoints and return ranking.
// With 8 pulses: '++++++++' vs '+++++++-' -> r = 0.75 (>= 0.5 crowded);
// '++++++++' vs '+-+-+-+-' -> r = 0.0 (independent).
const pulseBps = (signs: string, step: number) => {
  const sign = step % 2 === 1 ? signs[Math.floor(step / 2)] : undefined
  return sign === '+' ? 5 : sign === '-' ? -5 : 0
}

const makeFliptLayer = (flags: { readonly xenonObservedRanking: boolean; readonly xenonTripleRisk?: boolean }) => {
  const transport: FliptFetch = async (_input, init) => {
    const body = JSON.parse(String(init.body)) as { readonly flagKey: string }
    const enabled =
      body.flagKey === BAYN_XENON_OBSERVED_RANKING_FLAG_KEY
        ? flags.xenonObservedRanking
        : body.flagKey === BAYN_XENON_TRIPLE_RISK_FLAG_KEY
          ? flags.xenonTripleRisk === true
          : false
    return new Response(
      JSON.stringify({
        enabled,
        flagKey: body.flagKey,
        reason: 'DEFAULT_EVALUATION_REASON',
        requestId: 'req-basisjoin',
        timestamp: '2026-12-29T14:32:01.000Z',
        segmentKeys: [],
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    )
  }
  return BaynFeatureFlagsLive(
    {
      enabled: true,
      url: 'http://flipt.test:8013',
      timeoutMs: 250,
      namespaceKey: 'default',
      entityId: 'bayn',
      cacheTtlMs: 0,
    },
    transport,
  )
}

interface QuoteOverride {
  readonly bidPrice?: number
  readonly askPrice?: number
  readonly bidSize?: number
  readonly askSize?: number
  readonly eventAt?: string
  readonly ingestedAt?: string
}

interface PeerSpec {
  readonly retBps: number
  readonly signs?: string
}

interface BasisJoinFixtureOptions {
  readonly minute?: number
  readonly side?: 'LONG' | 'SHORT'
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly specs?: Readonly<Record<string, PeerSpec>>
  readonly defaultRetBps?: number
  readonly defaultSigns?: string
  readonly initialSpreadBpsBySymbol?: Readonly<Record<string, number>>
  readonly held?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
}

const heldSpec = (symbol: string, shares: bigint): HeldPositionSpec => ({
  symbol,
  quantityAtoms: (shares * quantityScale).toString(),
  marketPriceMicros: '100000000',
  stopPriceMicros: '96500000',
  stopLimitPriceMicros: '96200000',
  profitLimitPriceMicros: '115000000',
})

const makeBasisJoinFixture = (options: BasisJoinFixtureOptions = {}) => {
  const minute = options.minute ?? 60
  const side = options.side ?? 'LONG'
  const sign = side === 'SHORT' ? -1 : 1
  const document = candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startMin = Math.max(0, origin - 30)
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options.shortAllowed ?? true
  const defaultRetBps = options.defaultRetBps ?? sign * 10
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const { positions, orders, protectionGroups } = normalizedXenonHoldings(options.held ?? [], accountId, observedAt)

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders,
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState, concurrentDisjointPositions: true }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const closeAt = (symbol: string, barMinute: number): number => {
    const spec = options.specs?.[symbol]
    const retBps = spec?.retBps ?? defaultRetBps
    const signs = spec?.signs ?? options.defaultSigns
    const span = Math.max(1, origin - startMin)
    const step = Math.min(span, Math.max(0, barMinute - startMin))
    const frac = step / span
    const base = 100 * (1 + (retBps * frac) / 10_000)
    const pulse = signs === undefined || barMinute < startMin || barMinute > origin ? 0 : pulseBps(signs, step)
    return base + (100 * pulse) / 10_000
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = closeAt(bar.symbol, barMinute)
    const openPx = close * 0.9999
    return {
      ...bar,
      open: openPx,
      close,
      high: Math.max(openPx, close) * 1.0005,
      low: Math.min(openPx, close) * 0.9995,
      vwap: close,
      volume: 50_000,
    }
  })

  const rawQuotes = raw.quotes.map((quote) => {
    const close = closeAt(quote.symbol, minute)
    const spreadBps = options.initialSpreadBpsBySymbol?.[quote.symbol] ?? 2
    const half = (close * spreadBps) / 20_000
    return {
      ...quote,
      bidPrice: Number((close - half).toFixed(4)),
      askPrice: Number((close + half).toFixed(4)),
      bidSize: 5_000,
      askSize: 5_000,
    }
  })

  const rawTrades = raw.trades.map((trade) => ({ ...trade, price: Number(closeAt(trade.symbol, minute).toFixed(4)) }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))

  const makePricingSnapshot = (
    symbols: readonly string[],
    pricingAt: string,
    overrides?: { readonly quoteFor?: (symbol: string) => QuoteOverride | undefined },
  ) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const base = snapshot.latestQuotes[symbol]!
      const ov = overrides?.quoteFor?.(symbol)
      const eventAt = ov?.eventAt ?? new Date(endMs).toISOString()
      return {
        ...base,
        eventAt,
        ingestedAt: ov?.ingestedAt ?? eventAt,
        bidPrice: ov?.bidPrice ?? base.bidPrice,
        askPrice: ov?.askPrice ?? base.askPrice,
        bidSize: ov?.bidSize ?? base.bidSize,
        askSize: ov?.askSize ?? base.askSize,
      }
    })
    let tradeOffset = 1
    const trades = symbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = Number(closeAt(symbol, minute).toFixed(4))
      const print = (relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(-2_000), print(100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeBasisSnapshot = (
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (symbol: string) => QuoteOverride | undefined
      readonly omitSymbols?: ReadonlySet<string>
    },
  ) => {
    const basisQuery = Result.getOrThrow(jevObservedP2BasisQuery(draft, protocol, calendar, pricingAt))
    const endMs = Date.parse(basisQuery.rangeEndAt)
    const basisSymbols = (basisQuery.symbols ?? basisQuery.universe).filter(
      (symbol) => overrides?.omitSymbols?.has(symbol) !== true,
    )
    const quotes = basisSymbols.map((symbol) => {
      const base = snapshot.latestQuotes[symbol]!
      const ov = overrides?.quoteFor?.(symbol)
      const eventAt = ov?.eventAt ?? new Date(endMs).toISOString()
      return {
        ...base,
        eventAt,
        ingestedAt: ov?.ingestedAt ?? eventAt,
        bidPrice: ov?.bidPrice ?? base.bidPrice,
        askPrice: ov?.askPrice ?? base.askPrice,
        bidSize: ov?.bidSize ?? base.bidSize,
        askSize: ov?.askSize ?? base.askSize,
      }
    })
    let tradeOffset = 1
    const trades = basisSymbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = Number(closeAt(symbol, minute).toFixed(4))
      const print = (relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(-2_000), print(100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, basisQuery).snapshot
  }

  const makePricingAndBasis = (
    symbols: readonly string[],
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (symbol: string) => QuoteOverride | undefined
      readonly omitSymbols?: ReadonlySet<string>
    },
  ) => ({
    pricing: makePricingSnapshot(symbols, pricingAt, overrides),
    basisSnapshot: makeBasisSnapshot(pricingAt, overrides),
  })

  const makeReconciliation = (at: string): ReconciliationPassResult => {
    const updatedBase = {
      ...brokerState,
      account: { ...brokerState.account, observedAt: at },
      positions: brokerState.positions.map((p) => ({ ...p, observedAt: at })),
      positionsObservedAt: at,
      orders: [...brokerState.orders],
      ordersObservedAt: at,
    }
    const updatedHash = Result.getOrThrow(reconciledStateHash(updatedBase))
    const updatedState = {
      ...updatedBase,
      reconciliation: {
        ...updatedBase.reconciliation,
        expectedHash: updatedHash,
        observedHash: updatedHash,
        reconciledAt: at,
      },
    }
    return {
      brokerState: updatedState,
      report: {
        reconciliation: updatedState.reconciliation,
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
        dayStartEquityMicros: updatedState.account.equityMicros,
        peakEquityMicros: updatedState.account.equityMicros,
      },
    }
  }

  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    minute,
    origin,
    openMs,
    observedAt,
    accountId,
    calendar,
    sessionDate,
    protocol,
    draft,
    snapshot,
    portfolio,
    observation,
    owned,
    protectionGroups,
    xenonHistory,
    equityShortEligibility,
    closeAt,
    makePricingSnapshot,
    makeBasisSnapshot,
    makePricingAndBasis,
    makeReconciliation,
  }
}

const runCompileObserve = async (
  fixture: ReturnType<typeof makeBasisJoinFixture>,
  target: Result.Result.Success<ReturnType<typeof decideJevEntry>>,
  opts: {
    readonly flags?: { readonly xenonObservedRanking: boolean; readonly xenonTripleRisk?: boolean }
    readonly loadSnapshot: (query: IntradaySnapshotQuery) => Effect.Effect<StrategyMarketSnapshot, OperationalError>
    readonly assetOverride?: (symbol: string) => {
      readonly shortable?: boolean
      readonly easyToBorrow?: boolean
      readonly borrowStatus?: string | null
    }
    readonly assetError?: (symbol: string) => BrokerReadError | undefined
    readonly startAtOverride?: string
    readonly onJevRequest?: () => void
    readonly onFreshAssetRead?: (symbol: string) => void
  },
) => {
  const strategy = makeJevStrategyRuntime(fixture.protocol, provenance)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(fixture.accountId, strategy, BrokerEnvironment.Sandbox))
  const cycle = { ...makeInitialCycle(fixture.draft, fixture.observedAt), state: CycleState.Active }
  const startAt = opts.startAtOverride ?? target.decidedAt
  const startMs = Date.parse(startAt)
  const reconciliation = fixture.makeReconciliation(startAt)
  const input = {
    authorityGenerationHash: 'b'.repeat(64),
    cycle,
    executionModel: fixture.protocol.executionModel,
    policy,
    strategy,
    reconcile: Effect.succeed(reconciliation),
    reconcileForPricing: () => Effect.succeed({ reconciliation, freshUntil: startMs + 30_000 }),
    intradayMarketData: {
      check: Effect.void,
      loadSnapshot: opts.loadSnapshot,
      verifyReference: () => Effect.die('unused'),
    } as unknown as NonNullable<Parameters<typeof compileObserveStrategyDecision>[0]['intradayMarketData']>,
  }
  const calendarObs = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(fixture.calendar)
  const baseBrokerReads = shortEntryBrokerReads(reconciliation.brokerState.account, startAt)
  const wrappedAssetBySymbol = (symbol: string, purpose: Parameters<BrokerRead['Service']['assetBySymbol']>[1]) => {
    opts.onFreshAssetRead?.(symbol)
    const err = opts.assetError?.(symbol)
    if (err !== undefined) return Effect.fail(err)
    return baseBrokerReads.assetBySymbol(symbol, purpose).pipe(
      Effect.map((res) => {
        const ov = opts.assetOverride?.(symbol)
        if (ov === undefined) return res
        return {
          ...res,
          value: {
            ...res.value,
            equityShort: {
              ...res.value.equityShort!,
              ...(ov.shortable === undefined ? {} : { shortable: ov.shortable }),
              ...(ov.easyToBorrow === undefined ? {} : { easyToBorrow: ov.easyToBorrow }),
            },
          },
        }
      }),
    )
  }
  const brokerReadService = {
    ...baseBrokerReads,
    marketCalendar: (query: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
      Effect.succeed({
        value: calendarObs,
        evidence: {
          requestId: 'cal-basisjoin',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: startAt,
          query,
        },
      }),
    assetBySymbol: wrappedAssetBySymbol,
  } as unknown as BrokerRead['Service']
  const jevHttpClient = HttpClient.make((request) => {
    opts.onJevRequest?.()
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ error: 'unexpected jev call during submit' }), { status: 500 }),
      ),
    )
  })

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const prep = yield* Effect.fromResult(prepareObserveDecisionReads(input))
      const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
      const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
      const compiledResult = yield* compileObserveStrategyDecision(
        input,
        read.facts,
        sessionBinding,
        Authority.Execution,
        read.portfolio,
        () => Effect.succeed({ snapshot: fixture.snapshot, decision: target }),
      )
      return yield* buildCompiledCycleDecision(
        input,
        { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
        compiledResult.compiled,
        compiledResult.facts,
      )
    }).pipe(
      Effect.result,
      Effect.provide(
        Layer.mergeAll(
          Logger.layer([]),
          entryInferenceFixtureLayer,
          makeFliptLayer(opts.flags ?? { xenonObservedRanking: true, xenonTripleRisk: false }),
          Layer.succeed(BrokerRead, brokerReadService),
          Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fixture.xenonHistory) }),
          Layer.succeed(CandidateObservationStore, {
            record: () => Effect.void,
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Layer.succeed(JevEvaluationStore, {
            read: () => Effect.succeed(null),
            abandon: () => Effect.die('unused'),
            recordAll: () => Effect.succeed(new Map()),
          }),
          Layer.succeed(JevBatchStore, {} as unknown as JevBatchStore['Service']),
          Layer.succeed(JevInferenceWorkStore, {} as unknown as JevInferenceWorkStore['Service']),
          JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
          ),
          Layer.succeed(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: constructExecutionDecision,
          }),
          TestClock.layer(),
        ),
      ),
    ),
  )
}

const expectNoEligible = (result: ReturnType<typeof compileJevEntry>, substring: string) => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(JevAwaitingEvidence)
    if (result.failure instanceof JevAwaitingEvidence) {
      expect(result.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
      expect(result.failure.message.toLowerCase()).toContain(substring.toLowerCase())
    }
  }
}

describe('V60 basisjoin submit selection causal proofs', () => {
  test('Scenario 1: preferIndependent substitution admits when crowded peer stays eligible and rejects when peer drops in same direction', async () => {
    // NVDA (SEMI #1) and MSFT (MEGA #1) are crowded (r=0.75); AAPL (MEGA #2) is independent (r=0.0).
    // Decision replaces MSFT with independent AAPL.
    const fixture = makeBasisJoinFixture({
      minute: 60,
      side: 'LONG',
      shortAllowed: false,
      specs: {
        NVDA: { retBps: 140, signs: '++++++++' },
        MSFT: { retBps: 130, signs: '+++++++-' },
        AAPL: { retBps: 110, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (sym, req: V59XenonJevRequest) => makeV59Response(req, sym === 'AAPL' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(batch.calledSymbols).toContain('AAPL')
    expect(batch.calledSymbols).not.toContain('MSFT')
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['AAPL'])

    // Healthy submit: NVDA remains eligible -> AAPL stays admitted via preferIndependent.
    const healthy = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt)
    expect(
      Result.isSuccess(
        compileJevEntry(target, fixture.snapshot, healthy.pricing, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: healthy.basisSnapshot,
        }),
      ),
    ).toBe(true)

    // Adverse submit: NVDA loses eligibility (excluded in EntryBasis) while AAPL's quote is pristine.
    // MSFT reclaims the MEGA slot -> AAPL loses basket membership with zero re-inference.
    const adverse = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      omitSymbols: new Set(['NVDA']),
    })
    expectNoEligible(
      compileJevEntry(target, fixture.snapshot, adverse.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: adverse.basisSnapshot,
      }),
      'no longer belongs to the priced observed p2 basket',
    )
  })

  test('Scenario 2: funded selection re-ranks MSFT ahead of NVDA when MSFT spread tightens, rejecting NVDA with FUNDED_SELECTION_LOST even while NVDA stays in coreLegs', async () => {
    // At decision time: NVDA (+130bp, 2bp spread -> net 126bp) leads MSFT (+145bp, 20bp spread -> net 105bp).
    // All three legs (NVDA, MSFT, QQQ) receive equal HIGH_QUALITY Jev answers; NVDA wins selected[0].
    // NVDA ('++++----') and MSFT ('++--++--') are orthogonal (r=0.0); QQQ ('++0000--') is crowded with both.
    const fixture = makeBasisJoinFixture({
      minute: 60,
      side: 'LONG',
      shortAllowed: false,
      specs: {
        NVDA: { retBps: 130, signs: '++++----' },
        MSFT: { retBps: 145, signs: '++--++--' },
        QQQ: { retBps: 45, signs: '++0000--' },
      },
      initialSpreadBpsBySymbol: { MSFT: 20 },
    })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const peers = indexedXenonPeers(fixture.snapshot, plan.featureContexts[0]!)
    expect(peers).not.toBeNull()
    expect(matchedPeerCorrelation(peers!, 'NVDA', 'MSFT', 60)).toBeLessThan(0.5)
    expect(matchedPeerCorrelation(peers!, 'NVDA', 'QQQ', 60)).toBeGreaterThanOrEqual(0.5)
    expect(matchedPeerCorrelation(peers!, 'MSFT', 'QQQ', 60)).toBeGreaterThanOrEqual(0.5)
    expect(plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['NVDA', 'MSFT', 'QQQ'])

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_sym, req: V59XenonJevRequest) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(batch.calledSymbols.toSorted()).toEqual(['MSFT', 'NVDA', 'QQQ'])
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['NVDA'])

    // Healthy submit -> NVDA stays funded winner.
    const healthy = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt)
    expect(
      Result.isSuccess(
        compileJevEntry(target, fixture.snapshot, healthy.pricing, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: healthy.basisSnapshot,
        }),
      ),
    ).toBe(true)

    // Adverse submit: MSFT tightens from 10bp to 2bp (net 120bp -> 136bp > NVDA 126bp).
    // NVDA remains in coreLegs and its own quote is pristine, yet selectFundedXenonBasket flips
    // winning funded leg to MSFT -> compileJevEntry rejects NVDA with FUNDED_SELECTION_LOST.
    const msftEnd = Number(fixture.closeAt('MSFT', fixture.minute).toFixed(4))
    const adverse = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      quoteFor: (symbol) =>
        symbol === 'MSFT'
          ? {
              bidPrice: Number((msftEnd - 0.01).toFixed(4)),
              askPrice: Number((msftEnd + 0.01).toFixed(4)),
            }
          : undefined,
    })
    expectNoEligible(
      compileJevEntry(target, fixture.snapshot, adverse.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: adverse.basisSnapshot,
      }),
      'no longer the funded observed p2 selection',
    )
  })

  test('Scenario 3: refuses to resize up or re-infer at submit when peer drops out under tight BP', async () => {
    const fixture = makeBasisJoinFixture({
      minute: 60,
      side: 'LONG',
      shortAllowed: false,
      buyingPowerMicros: '4000000000',
      specs: {
        NVDA: { retBps: 140, signs: '++++++++' },
        MSFT: { retBps: 130, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req: V59XenonJevRequest) => makeV59Response(req, sym === 'NVDA' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(target.selectedSymbols).toEqual(['NVDA'])
    const frozenPlanQty = target.exitPolicy.plans['NVDA']!.maximumQuantityAtoms

    // Drop MSFT at submit via EntryBasis omission so freed capacity would allow a larger standalone NVDA order.
    let jevCalls = 0
    const { pricing, basisSnapshot } = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      omitSymbols: new Set(['MSFT']),
    })
    const compiled = Result.getOrThrow(
      compileJevEntry(target, fixture.snapshot, pricing, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        basisSnapshot,
      }),
    )
    expect(compiled.decision.exitPolicy.plans['NVDA']!.maximumQuantityAtoms).toBe(frozenPlanQty)
    expect(compiled.maximumBuyQuantityAtoms['NVDA']).toBe(frozenPlanQty)
    const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
    expect(doc.dispatchable).toBe(true)
    expect(doc.targetPlan.intentTargets[0]?.quantityAtoms).toBe(frozenPlanQty)
    expect(
      Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(JSON.parse(JSON.stringify(doc)), fixture.protocol)),
    ).toBe(true)

    // Confirm full compileObserveStrategyDecision path also keeps frozen quantity with zero Jev HTTP calls.
    const observeResult = await runCompileObserve(fixture, target, {
      flags: OBSERVED_TRIPLE_RISK_FLAGS,
      onJevRequest: () => {
        jevCalls += 1
      },
      loadSnapshot: (query) =>
        Effect.succeed(
          query.purpose === IntradaySnapshotPurpose.EntryPricing
            ? pricing
            : query.purpose === IntradaySnapshotPurpose.EntryBasis
              ? basisSnapshot
              : fixture.snapshot,
        ),
    })
    expect(Result.isSuccess(observeResult)).toBe(true)
    expect(jevCalls).toBe(0)
  })

  test('Scenario 4: confirmed live borrow, per-leg economics, and honest pending vs rejected readiness on SHORT P2', async () => {
    const fixture = makeBasisJoinFixture({
      minute: 60,
      side: 'SHORT',
      shortAllowed: true,
      specs: {
        NVDA: { retBps: -140, signs: '++++++++' },
        MSFT: { retBps: -130, signs: '+-+-+-+-' },
        QQQ: { retBps: -45, signs: '++--++--' },
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (sym, req: V59XenonJevRequest) => makeV59Response(req, sym === 'NVDA' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['NVDA'])
    const healthy = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt)

    // 4a. Confirmed live borrow (bypassCache: true) + valid EntryBasis -> dispatchable with zero Jev calls.
    let borrowReads = 0
    let jevCalls = 0
    const ok = await runCompileObserve(fixture, target, {
      onFreshAssetRead: () => {
        borrowReads += 1
      },
      onJevRequest: () => {
        jevCalls += 1
      },
      loadSnapshot: (q) =>
        Effect.succeed(
          q.purpose === IntradaySnapshotPurpose.EntryPricing
            ? healthy.pricing
            : q.purpose === IntradaySnapshotPurpose.EntryBasis
              ? healthy.basisSnapshot
              : fixture.snapshot,
        ),
    })
    expect(Result.isSuccess(ok)).toBe(true)
    expect(borrowReads).toBeGreaterThan(0)
    expect(jevCalls).toBe(0)

    // 4b. Lost live borrow despite valid EntryBasis -> NoEligibleCandidate.
    const lostBorrow = await runCompileObserve(fixture, target, {
      assetOverride: () => ({ shortable: false, easyToBorrow: false, borrowStatus: 'unavailable' }),
      loadSnapshot: (q) =>
        Effect.succeed(
          q.purpose === IntradaySnapshotPurpose.EntryPricing
            ? healthy.pricing
            : q.purpose === IntradaySnapshotPurpose.EntryBasis
              ? healthy.basisSnapshot
              : fixture.snapshot,
        ),
    })
    expect(Result.isFailure(lostBorrow)).toBe(true)
    if (Result.isFailure(lostBorrow)) {
      expect(lostBorrow.failure).toMatchObject({ readiness: { reason: DecisionReadinessReason.NoEligibleCandidate } })
    }

    // 4c. Rate-limited live borrow -> DecisionPending with exact availableAt.
    const retryAt = new Date(Date.parse(target.decidedAt) + 5_000).toISOString()
    const rateLimited = await runCompileObserve(fixture, target, {
      assetError: () =>
        new BrokerReadError({
          kind: BrokerReadErrorKind.RateLimited,
          operation: 'asset-by-symbol',
          message: '429 rate limited',
          retryable: true,
          retryNotBefore: retryAt,
        }),
      loadSnapshot: (q) =>
        Effect.succeed(
          q.purpose === IntradaySnapshotPurpose.EntryPricing
            ? healthy.pricing
            : q.purpose === IntradaySnapshotPurpose.EntryBasis
              ? healthy.basisSnapshot
              : fixture.snapshot,
        ),
    })
    expect(Result.isFailure(rateLimited)).toBe(true)
    if (Result.isFailure(rateLimited)) {
      expect(rateLimited.failure).toMatchObject({
        readiness: { reason: DecisionReadinessReason.DecisionPending, availableAt: retryAt },
      })
    }

    // 4d. EntryBasis unavailable -> SnapshotUnavailable.
    let basisUnavailBorrowReads = 0
    const basisUnavailable = await runCompileObserve(fixture, target, {
      onFreshAssetRead: () => {
        basisUnavailBorrowReads += 1
      },
      loadSnapshot: (q) =>
        q.purpose === IntradaySnapshotPurpose.EntryBasis
          ? Effect.fail(
              operationalError({
                component: 'market-data',
                operation: 'load-snapshot',
                message: 'basis not ready',
                cause: new IntradaySnapshotFailure({ reason: 'not-ready', message: 'basis not ready' }),
              }),
            )
          : Effect.succeed(q.purpose === IntradaySnapshotPurpose.EntryPricing ? healthy.pricing : fixture.snapshot),
    })
    expect(Result.isFailure(basisUnavailable)).toBe(true)
    if (Result.isFailure(basisUnavailable)) {
      expect(basisUnavailable.failure).toMatchObject({
        readiness: { reason: DecisionReadinessReason.SnapshotUnavailable },
      })
    }
    expect(basisUnavailBorrowReads).toBe(0)

    // 4e. Chosen-leg quote stale -> SnapshotStale without burning live borrow call.
    const staleAt = new Date(Date.parse(healthy.pricing.manifest.observedAt) - 15_000).toISOString()
    const patchQuoteTimes = (snap: StrategyMarketSnapshot, sym: string, eventAt: string, ingestedAt: string) => ({
      ...snap,
      quotes: snap.quotes.map((quote) => (quote.symbol === sym ? { ...quote, eventAt, ingestedAt } : quote)),
      latestQuotes: {
        ...snap.latestQuotes,
        [sym]: { ...snap.latestQuotes[sym]!, eventAt, ingestedAt },
      },
    })
    const stale = {
      pricing: patchQuoteTimes(healthy.pricing, 'NVDA', staleAt, staleAt),
      basisSnapshot: patchQuoteTimes(healthy.basisSnapshot, 'NVDA', staleAt, staleAt),
    }
    let staleBorrowReads = 0
    const staleRes = await runCompileObserve(fixture, target, {
      onFreshAssetRead: () => {
        staleBorrowReads += 1
      },
      loadSnapshot: (q) =>
        Effect.succeed(
          q.purpose === IntradaySnapshotPurpose.EntryPricing
            ? stale.pricing
            : q.purpose === IntradaySnapshotPurpose.EntryBasis
              ? stale.basisSnapshot
              : fixture.snapshot,
        ),
    })
    expect(Result.isFailure(staleRes)).toBe(true)
    if (Result.isFailure(staleRes)) {
      expect(staleRes.failure).toMatchObject({ readiness: { reason: DecisionReadinessReason.SnapshotStale } })
    }
    expect(staleBorrowReads).toBe(0)

    // 4f. Spread blowout > 25bp -> NoEligibleCandidate without burning live borrow call.
    const wide = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      quoteFor: (sym) => (sym === 'NVDA' ? { bidPrice: 98.4, askPrice: 98.8 } : undefined),
    })
    let wideBorrowReads = 0
    const wideRes = await runCompileObserve(fixture, target, {
      onFreshAssetRead: () => {
        wideBorrowReads += 1
      },
      loadSnapshot: (q) =>
        Effect.succeed(
          q.purpose === IntradaySnapshotPurpose.EntryPricing
            ? wide.pricing
            : q.purpose === IntradaySnapshotPurpose.EntryBasis
              ? wide.basisSnapshot
              : fixture.snapshot,
        ),
    })
    expect(Result.isFailure(wideRes)).toBe(true)
    if (Result.isFailure(wideRes)) {
      expect(wideRes.failure).toMatchObject({ readiness: { reason: DecisionReadinessReason.NoEligibleCandidate } })
    }
    expect(wideBorrowReads).toBe(0)

    // 4g. Expired decision-time short eligibility at evaluatedAt -> InferenceExpired (not masked as NoEligibleCandidate).
    const expiredAt = new Date(Date.parse(fixture.observedAt) + 16_000).toISOString()
    const expiredRes = await runCompileObserve(fixture, target, {
      startAtOverride: expiredAt,
      loadSnapshot: (q) =>
        Effect.succeed(
          q.purpose === IntradaySnapshotPurpose.EntryPricing
            ? fixture.makePricingSnapshot(q.symbols ?? q.universe, q.observedAt)
            : q.purpose === IntradaySnapshotPurpose.EntryBasis
              ? fixture.makeBasisSnapshot(q.observedAt)
              : fixture.snapshot,
        ),
    })
    expect(Result.isFailure(expiredRes)).toBe(true)
    if (Result.isFailure(expiredRes)) {
      expect(expiredRes.failure).toMatchObject({ readiness: { reason: DecisionReadinessReason.InferenceExpired } })
    }
  })

  test('Scenario 5: preserves decision-time bar correlations when held pinned symbol quote is excluded in EntryBasis', async () => {
    // Held MSFT is crowded with NVDA (r=0.75) and independent of AMD (r=0.0).
    // Decision picks AMD; at submit held MSFT's quote is excluded from EntryBasis -> AMD stays admitted.
    const fixture = makeBasisJoinFixture({
      minute: 60,
      side: 'LONG',
      shortAllowed: false,
      held: [heldSpec('MSFT', 10n)],
      xenonFilledSymbols: ['MSFT'],
      specs: {
        MSFT: { retBps: 130, signs: '++++++++' },
        NVDA: { retBps: 140, signs: '+++++++-' },
        AMD: { retBps: 110, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (sym, req: V59XenonJevRequest) => makeV59Response(req, sym === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(batch.calledSymbols).toContain('AMD')
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['AMD'])

    // Exclude held MSFT from EntryBasis while NVDA and AMD remain healthy.
    const submit = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      omitSymbols: new Set(['MSFT']),
    })
    expect(submit.basisSnapshot.manifest.candidateExclusions?.some((e) => e.symbol === 'MSFT')).toBe(true)
    const compiled = Result.getOrThrow(
      compileJevEntry(target, fixture.snapshot, submit.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: submit.basisSnapshot,
      }),
    )
    const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
    expect(doc.dispatchable).toBe(true)
  })
})

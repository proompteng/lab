import { resolveV59XenonAdmissionMode } from './xenon-basket'
import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { ReconciliationStatus, type Order, type Valuation } from '../execution/contracts'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { persistStableSnapshot } from '../reconciliation/broker-persistence'
import type { StableBrokerSnapshot } from '../reconciliation/broker-reconciler-model'
import type { BrokerSnapshot, ReconciliationWriteResult } from '../db/reconciliation'
import type { ReconciliationPersistence } from '../db/execution-store/contract'
import {
  AssetClass,
  OrderClass,
  OrderSide as AlpacaOrderSide,
  OrderStatus as AlpacaOrderStatus,
  OrderType as AlpacaOrderType,
  TimeInForce as AlpacaTimeInForce,
  TradeActivityType,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose, decodeJevPortfolio } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  decodeJevProtocol,
} from './protocol'
import { jevProtocolRegistry } from './protocol-registry'
import { canonicalHashV1Result } from '../hash'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { isV60PaperXenonDescriptor, isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const rollingFlags = resolveBaynFeatureFlagsOverride

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const openAt = session.openAt
const openMs = Date.parse(openAt)
const minuteIso = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const makeV59RollingFixture = (options?: {
  readonly protocolDocument?:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV58Document
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly missingQuote?: string
  readonly filledSymbol?: string
  readonly filledSide?: 'LONG' | 'SHORT'
  readonly atr10RangeBpsBySymbol?: Readonly<Record<string, number>>
  readonly lookbackDeltaBps?: number
  readonly extraOrders?: readonly Order[]
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const observedAt = minuteIso(minute + 1, 1_000)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt, {
    ...(options?.filledSymbol === undefined ? {} : { filledSymbol: options.filledSymbol }),
    ...(options?.filledSide === undefined ? {} : { filledSide: options.filledSide }),
  })
  const accountId = basePortfolio.brokerState.account.accountId
  let portfolio = basePortfolio
  if (options?.extraOrders !== undefined && options.extraOrders.length > 0) {
    const normalizedOrders = options.extraOrders.map((o) => ({ ...o, accountId }))
    const state = {
      ...basePortfolio.brokerState,
      orders: [...basePortfolio.brokerState.orders, ...normalizedOrders],
    }
    const hash = Result.getOrThrow(reconciledStateHash(state))
    portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        ...(basePortfolio.concurrentDisjointPositions === true ? { concurrentDisjointPositions: true as const } : {}),
        brokerState: { ...state, reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash } },
      }),
    )
  }
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const deltaBps = options?.lookbackDeltaBps ?? 50
  const endClose = 100 * (1 + deltaBps / 10_000)
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      trades: [
        ...raw.trades.map((trade) => ({
          ...trade,
          price: endClose,
          eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
        })),
        ...raw.trades.map((trade) => ({
          ...trade,
          price: endClose,
          sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
        })),
      ],
      quotes: raw.quotes
        .filter((q) => q.symbol !== options?.missingQuote)
        .map((quote) => ({
          ...quote,
          bidPrice: endClose * 0.9999,
          askPrice: endClose * 1.0001,
        })),
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : endClose,
      })),
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    options?.shortAllowed ?? true,
    true,
  )
  if (options?.atr10RangeBpsBySymbol !== undefined) {
    for (const day of xenonHistory) {
      for (const [sym, rangeBps] of Object.entries(options.atr10RangeBpsBySymbol)) {
        const stats = day.symbols[sym]
        if (stats !== undefined) day.symbols[sym] = { ...stats, rangeBps }
      }
    }
  }
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options?.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { snapshot, observation, owned, portfolio, protocol, accountId, observedAt }
}

describe('V60 PAPER exact protocol scope and same-session fill persistence', () => {
  test('protocol scope guard: isV60PaperXenonProtocol matches exact v60 sandbox only and sets P2_MID to CONVICTION', () => {
    const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
    const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
    const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    expect(isV60PaperXenonProtocol(v58)).toBe(false)
    expect(isV60PaperXenonProtocol(v59)).toBe(false)
    expect(isV60PaperXenonProtocol(v60)).toBe(true)

    const v60Descriptor = jevProtocolRegistry['bayn.jev.protocol.v60']
    expect(
      isV60PaperXenonDescriptor({
        schemaVersion: 'bayn.jev.protocol.v60',
        sandboxOnly: true,
        capabilities: { xenon: true, xenonJevSystemOneFilter: true },
      }),
    ).toBe(true)
    expect(
      isV60PaperXenonDescriptor({
        schemaVersion: 'bayn.jev.protocol.v60',
        sandboxOnly: false,
        capabilities: { xenon: true, xenonJevSystemOneFilter: true },
      }),
    ).toBe(false)
    expect(
      isV60PaperXenonDescriptor({
        schemaVersion: 'bayn.jev.protocol.v61',
        sandboxOnly: true,
        capabilities: { xenon: true, xenonJevSystemOneFilter: true },
      }),
    ).toBe(false)
    expect(isV60PaperXenonDescriptor(v60Descriptor)).toBe(true)
    expect(isV60PaperXenonDescriptor(jevProtocolRegistry['bayn.jev.protocol.v59'])).toBe(false)
    expect(isV60PaperXenonDescriptor(jevProtocolRegistry['bayn.jev.protocol.v58'])).toBe(false)
    expect(isV60PaperXenonDescriptor(undefined)).toBe(false)

    // V60 promotes rolling P2_MID to CONVICTION unconditionally while keeping F1/F3 VETO_ONLY.
    expect(resolveV59XenonAdmissionMode({ protocol: v60, tag: 'P2_MID_SEMI' })).toBe('CONVICTION')
    expect(resolveV59XenonAdmissionMode({ protocol: v60, tag: 'F1_DIR_SEMI' })).toBe('VETO_ONLY')
    expect(resolveV59XenonAdmissionMode({ protocol: v60, tag: 'F3_W1B_ETF' })).toBe('VETO_ONLY')

    // V59 remains strictly VETO_ONLY for all sleeves.
    expect(resolveV59XenonAdmissionMode({ protocol: v59, tag: 'P2_MID_SEMI' })).toBe('VETO_ONLY')
    expect(resolveV59XenonAdmissionMode({ protocol: v59, tag: 'F1_DIR_SEMI' })).toBe('VETO_ONLY')

    // V58 and unknown protocols keep baseline behavior regardless of V60 flags.
    const bothFlags = rollingFlags({ xenonTripleRisk: true, xenonObservedRanking: true })
    const v58Fix = makeV59RollingFixture({ protocolDocument: candidateJevProtocolV58Document, minute: 180 })
    const base = Result.getOrThrow(evaluateXenonPlanWithFullBasket(v58Fix.owned.verified))
    const withFlags = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v58Fix.owned.verified, { featureFlags: bothFlags }),
    )
    expect(withFlags.orders).toEqual(base.orders)
  })

  test('persistStableSnapshot returns canonical same-session sessionFills (excluding prior-day fills and returning [] when flat)', async () => {
    const accountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
    const observedAt = '2026-07-30T15:00:00.000Z'
    const readEv = (identity: string): ReadEvidence => ({
      requestId: `request-${identity}`,
      status: 200,
      contentHash: Result.getOrThrow(canonicalHashV1Result(identity)),
      observedAt,
    })
    const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, observedAt, '2026-07-30T14:59:59.000000Z')
    const valuation: Valuation = {
      schemaVersion: 'bayn.paper-valuation.v1',
      valuationId: Result.getOrThrow(canonicalHashV1Result('valuation-rolling-flags')),
      accountId,
      sourceHash: Result.getOrThrow(canonicalHashV1Result('valuation-rolling-flags-source')),
      cashMicros: cut.account.value.cashMicros,
      longMarketValueMicros: '0',
      shortMarketValueMicros: '0',
      equityMicros: cut.account.value.equityMicros,
      asOf: observedAt,
    }
    const writeResult = (bound: BrokerSnapshot): ReconciliationWriteResult => ({
      equityFees: [],
      reentryFills: bound.fills,
      reconciliation: {
        schemaVersion: 'bayn.paper-reconciliation.v1',
        reconciliationId: Result.getOrThrow(canonicalHashV1Result('reconciliation-rolling-flags')),
        accountId: bound.account.accountId,
        expectedHash: Result.getOrThrow(canonicalHashV1Result('expected-rolling-flags')),
        observedHash: Result.getOrThrow(canonicalHashV1Result('expected-rolling-flags')),
        contentHash: Result.getOrThrow(canonicalHashV1Result('content-rolling-flags')),
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: bound.reconciledAt,
      },
      metrics: {
        discrepancyCount: 0,
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
      },
      accountingHash: Result.getOrThrow(canonicalHashV1Result('accounting-rolling-flags')),
      riskContext: {
        tradingDate: '2026-07-30',
        dayStartEquityMicros: cut.account.value.equityMicros,
        peakEquityMicros: cut.account.value.equityMicros,
        dailyTradedNotionalMicros: '0',
        unknownMutationCount: 0,
        authority: null,
        authorityObservedAt: null,
      },
    })
    const makeStore = (): ReconciliationPersistence => ({
      events: {
        ingest: (input) =>
          Effect.succeed({
            eventId: Result.getOrThrow(canonicalHashV1Result(input.sourceEventId)),
            sourceSequence: '1',
            deduplicated: false,
          }),
        ingestPositions: (input) =>
          Effect.succeed({
            snapshotId: Result.getOrThrow(canonicalHashV1Result(input.sourceHash)),
            eventIds: [],
            deduplicated: false,
          }),
        completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
      },
      accounting: { accountMany: () => Effect.die(new Error('unexpected account call')) },
      valuation: {
        hasAccountBaseline: () => Effect.succeed(true),
        value: () => Effect.succeed(valuation),
      },
      reconciliation: {
        retainCashReporting: () => Effect.void,
        bindings: () => Effect.succeed([]),
        reconcile: (_accountId, nextSnapshot) =>
          nextSnapshot.pipe(Effect.map((bound) => ({ snapshot: bound, persisted: writeResult(bound) }))),
      },
      authorityRestriction: {
        restrictAuthority: () => Effect.die(new Error('unexpected restrictAuthority')),
      },
    })

    const emptyCut: StableBrokerSnapshot = {
      ...cut,
      history: { orders: { observedAt, rows: [] }, fills: [], fees: [] },
    }
    const emptyRes = await Effect.runPromise(persistStableSnapshot(makeStore(), emptyCut, Effect.succeed(observedAt)))
    expect(emptyRes.sessionFills).toEqual([])

    const mixedCut: StableBrokerSnapshot = {
      ...cut,
      history: {
        orders: {
          observedAt,
          rows: [
            {
              value: {
                accountId,
                brokerOrderId: 'ord-today',
                clientOrderId: 'cli-today',
                assetId: 'asset-nvda',
                symbol: 'NVDA',
                assetClass: AssetClass.UsEquity,
                createdAt: '2026-07-30T14:40:00.000Z',
                updatedAt: '2026-07-30T14:40:00.000Z',
                submittedAt: '2026-07-30T14:40:00.000Z',
                filledAt: '2026-07-30T14:40:00.000Z',
                quantityAtoms: '10000000000',
                filledQuantityAtoms: '10000000000',
                filledAveragePriceMicros: '140000000',
                orderClass: OrderClass.Simple,
                orderType: AlpacaOrderType.Limit,
                side: AlpacaOrderSide.Buy,
                timeInForce: AlpacaTimeInForce.Day,
                limitPriceMicros: '140000000',
                status: AlpacaOrderStatus.Filled,
                extendedHours: false,
                observedAt,
              },
              evidence: readEv('ord-today'),
            },
          ],
        },
        fills: [
          {
            value: {
              accountId,
              activityId: 'fill-prior',
              cumulativeQuantityAtoms: '10000000000',
              leavesQuantityAtoms: '0',
              priceAtoms: '140000000000',
              quantityAtoms: '10000000000',
              side: AlpacaOrderSide.Buy,
              symbol: 'NVDA',
              transactionTime: '2026-07-29T18:00:00.000Z',
              brokerOrderId: 'ord-today',
              type: TradeActivityType.Fill,
              orderStatus: AlpacaOrderStatus.Filled,
            },
            evidence: readEv('fill-prior'),
          },
          {
            value: {
              accountId,
              activityId: 'fill-today',
              cumulativeQuantityAtoms: '10000000000',
              leavesQuantityAtoms: '0',
              priceAtoms: '140000000000',
              quantityAtoms: '10000000000',
              side: AlpacaOrderSide.Buy,
              symbol: 'NVDA',
              transactionTime: '2026-07-30T14:40:00.000Z',
              brokerOrderId: 'ord-today',
              type: TradeActivityType.Fill,
              orderStatus: AlpacaOrderStatus.Filled,
            },
            evidence: readEv('fill-today'),
          },
        ],
        fees: [],
      },
    }
    const mixedRes = await Effect.runPromise(persistStableSnapshot(makeStore(), mixedCut, Effect.succeed(observedAt)))
    expect(mixedRes.sessionFills?.map((f) => f.fillId)).toEqual(['fill-today'])
  })
})

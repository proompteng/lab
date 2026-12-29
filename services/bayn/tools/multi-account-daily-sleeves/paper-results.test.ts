import { describe, expect, test } from 'bun:test'
import { ConfigProvider, Effect, Layer, Result } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { JevExitReason } from '@/src/jev/exit'
import { currentEquityMarketProfile as market } from '@/src/jev/markets'
import { decodeAuditInput } from '@/tools/reports/live-profitability/evidence'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'

import { GainQuoteError, type GainQuote } from './gain-quotes'
import { scorePaperDay } from './paper-results'
import { paperSettlementFailure } from './settled-paper'

const sessionDate = '2026-12-28'
const openAt = `${sessionDate}T14:30:00.000Z`
const closeAt = `${sessionDate}T21:00:00.000Z`
const asOf = '2026-12-29T10:20:00.000Z'
const entryFillAt = `${sessionDate}T15:00:00.000Z`
const exitRequestAt = `${sessionDate}T15:01:00.000Z`
const stopCanceledAt = `${sessionDate}T15:01:01.000Z`
const ordersObservedAt = `${sessionDate}T15:01:02.000Z`
const planObservedAt = `${sessionDate}T15:01:03.000Z`
const intentCreatedAt = `${sessionDate}T15:01:04.000Z`
const submitStartedAt = `${sessionDate}T15:01:05.000Z`
const exitFillAt = `${sessionDate}T15:01:06.000Z`
const fillObservedAt = `${sessionDate}T15:01:07.000Z`
const fillAvailableAt = `${sessionDate}T15:01:08.000Z`
const accountId = '11111111-1234-4234-8123-000000000001'
const strategyProtocol = jevPrograms.JEV_V59.strategyProtocol

const makeV59Day = (overrides?: {
  readonly pendingFees?: number
  readonly postedFeeDebitMicros?: string
  readonly overnightCashMicros?: string | null
  readonly positionMarks?: readonly {
    readonly symbol: string
    readonly at: string
    readonly quantityAtoms: string
    readonly priceMicros: string
  }[]
}) => {
  const input = Result.getOrThrow(
    decodeAuditInput({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [
        {
          date: sessionDate,
          dayStartAt: `${sessionDate}T05:00:00.000Z`,
          asOf,
          calendar: { openAt, closeAt },
          expectedSession: null,
          openingEquityMicros: '100000000000',
          openingPositions: [],
          positionMarks: overrides?.positionMarks ?? [
            {
              symbol: 'NVDA',
              at: `${sessionDate}T15:00:30.000Z`,
              quantityAtoms: '2000000000',
              priceMicros: '102000000',
            },
          ],
          reconciliation: {
            at: asOf,
            positionsAt: asOf,
            exact: true,
            coversActivity: true,
            positionCount: 0,
            positions: [],
          },
          entries: [
            {
              id: 'entry-1',
              sleeve: 'JEV_V59',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              quantityAtoms: '2000000000',
              signalMicros: '99500000',
              referenceMicros: '100000000',
              holdMinutes: 149,
              xenonTag: 'P2_MID_SEMI',
            },
          ],
          orders: [
            {
              id: 'order-entry-1',
              entryId: 'entry-1',
              parentId: null,
              symbol: 'NVDA',
              side: OrderSide.Buy,
              type: OrderType.Limit,
              status: OrderStatus.Filled,
              quantityAtoms: '2000000000',
              limitMicros: '100500000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: `${sessionDate}T14:59:58.000Z`,
              terminalAt: entryFillAt,
              submitStartedAt: `${sessionDate}T14:59:58.500Z`,
              brokerAckAt: `${sessionDate}T14:59:59.000Z`,
              protective: false,
            },
            {
              id: 'order-stop-1',
              entryId: 'entry-1',
              parentId: 'order-entry-1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.StopLimit,
              status: OrderStatus.Canceled,
              quantityAtoms: '2000000000',
              limitMicros: '98000000',
              stopMicros: '98500000',
              exitReferenceMicros: null,
              openedAt: entryFillAt,
              terminalAt: stopCanceledAt,
              protective: true,
            },
            {
              id: 'order-tp-1',
              entryId: 'entry-1',
              parentId: 'order-entry-1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.Limit,
              status: OrderStatus.Canceled,
              quantityAtoms: '2000000000',
              limitMicros: '105000000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: entryFillAt,
              terminalAt: stopCanceledAt,
              protective: true,
            },
            {
              id: 'order-close-1',
              entryId: 'entry-1',
              parentId: null,
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.Limit,
              status: OrderStatus.Filled,
              quantityAtoms: '2000000000',
              limitMicros: '101000000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: intentCreatedAt,
              terminalAt: exitFillAt,
              submitStartedAt,
              protective: false,
            },
          ],
          fills: [
            {
              id: 'fill-entry-1',
              orderId: 'order-entry-1',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              at: entryFillAt,
              quantityAtoms: '2000000000',
              priceAtoms: '100000000000',
              feeMicros: '50000',
              realizedMicros: '0',
            },
            {
              id: 'fill-close-1',
              orderId: 'order-close-1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              at: exitFillAt,
              quantityAtoms: '2000000000',
              priceAtoms: '101000000000',
              feeMicros: '50000',
              realizedMicros: '2000000',
            },
          ],
          controller: [
            {
              id: 'pass-1',
              at: `${sessionDate}T15:00:30.000Z`,
              noAdmissibleCut: false,
              closeMarketDataUnavailable: false,
              closeWindowExpired: false,
            },
          ],
          market: { bars: [], quotes: [] },
          postedFeeDebitMicros: overrides?.postedFeeDebitMicros ?? '25000',
          pendingFees: overrides?.pendingFees ?? 0,
          missingFillEvents: 0,
          unverifiedDecisions: 0,
          strategyProtocolHashes: [strategyProtocol],
        },
      ],
    }),
  )

  const cashMicros = overrides?.overnightCashMicros === undefined ? '100001875000' : overrides.overnightCashMicros

  return {
    input,
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: [],
      postedFees: [],
      windowFilledIntents: { overall: 1, byStrategySymbol: [] },
    },
    overnightCash: cashMicros === null ? null : { reconciledAt: asOf, cashMicros },
    clocks: {
      decisions: new Map<string, string>(),
      entryBindings: new Map<string, string>(),
      nextOpen: '2026-12-29T14:30:00.000Z',
      strategyProtocol,
      available: new Map<string, string | null>([
        ['fill-entry-1', entryFillAt],
        ['fill-close-1', fillAvailableAt],
      ]),
      exitTiming: {
        releases: new Map([
          [
            'order-close-1',
            {
              entryId: 'entry-1',
              parentId: 'order-entry-1',
              exitRequestedAt: exitRequestAt,
              triggerReason: JevExitReason.ProfitTarget,
              ordersObservedAt,
              planObservedAt,
              intentCreatedAt,
              maximumHoldDueAt: `${sessionDate}T17:29:00.000Z`,
            },
          ],
        ]),
        fillObserved: new Map([['fill-close-1', fillObservedAt]]),
        canceledObserved: new Map([
          ['order-stop-1', ordersObservedAt],
          ['order-tp-1', ordersObservedAt],
        ]),
      },
    },
    daily: { intradayAccountId: accountId, date: sessionDate, strategyProtocol },
  }
}

const sampleGainQuotes: readonly GainQuote[] = [
  {
    entryId: 'entry-1',
    tickAt: `${sessionDate}T15:00:09.000Z`,
    eventAt: `${sessionDate}T15:00:08.900Z`,
    ingestedAt: `${sessionDate}T15:00:08.950Z`,
    priceMicros: '101500000',
    displayedShares: 4,
    stillDisplayed: true,
  },
  {
    entryId: 'entry-1',
    tickAt: `${sessionDate}T15:00:30.000Z`,
    eventAt: `${sessionDate}T15:00:29.900Z`,
    ingestedAt: `${sessionDate}T15:00:29.950Z`,
    priceMicros: '102000000',
    displayedShares: 4,
    stillDisplayed: true,
  },
]

const forbiddenResultKeys = ['reentryDay', 'pressureDay', 'v4ShadowDay', 'xenonShadowDay'] as const
const forbiddenIntradayKeys = [
  'sip',
  'sipBars',
  'sipShadow',
  'closedDay',
  'v53Ct50Shadow',
  'openingObserve',
  'rollingXenonCostShadow',
  'rollingClusterShadow',
  'evidenceDriftShadow',
  'xenonParityShadow',
  'selfLearningFeedback',
  'shadowCompoundingSession',
] as const

describe('scorePaperDay', () => {
  test('keeps the evening PAPER result provisional before fee activities arrive and while any are pending', async () => {
    for (const [postedFeeDebitMicros, pendingFees, feeSettlementStatus] of [
      ['0', 0, 'AWAITING_POSTING'],
      ['10000', 1, 'PENDING'],
    ] as const) {
      const day = makeV59Day({ postedFeeDebitMicros, pendingFees, overnightCashMicros: null })
      const source = day.input.sessions[0]!
      const input = {...day.input, sessions: [{...source, fills: source.fills.map((fill) => ({...fill, feeMicros:'0'}))}]}
      const { scorecard, intraday } = await Effect.runPromise(
        scorePaperDay({ sessionDate }, {...day, input}, { gainQuotes: () => Effect.succeed([]) }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die('unexpected request')),
          ),
        ),
      )
      expect(intraday.netRealizedMicros).toBeNull()
      expect(intraday).toMatchObject({
        realizedMicros: '2000000',
        directFeesMicros: '0',
        unallocatedPostedFeesMicros: postedFeeDebitMicros,
        feeSettlementStatus,
        strategyProtocolHashes: [strategyProtocol],
        extraCostSensitivity: { breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null },
      })
      expect(scorecard.sessions[0]).toMatchObject({ netMicros: null, trading: { feeSettlementStatus } })
      expect(scorecard.intraday.cumulativeNetMicros).toBeNull()
      expect(paperSettlementFailure(intraday)).not.toBeNull()
    }
  })

  test('scores actual PAPER ledger, fees, positionGains, and exitTiming with zero broker HTTP calls or counterfactual outputs', async () => {
    const receivedEpisodes: string[] = []
    const day = makeV59Day()
    const result = await Effect.runPromise(
      scorePaperDay({ sessionDate }, day, {
        gainQuotes: (episodes) => {
          for (const ep of episodes) receivedEpisodes.push(ep.entry.id)
          return Effect.succeed(sampleGainQuotes)
        },
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected broker request')),
        ),
      ),
    )

    expect(receivedEpisodes).toEqual(['entry-1'])
    for (const key of forbiddenResultKeys) expect(result).not.toHaveProperty(key)
    for (const key of forbiddenIntradayKeys) expect(result.intraday).not.toHaveProperty(key)

    expect(result.scorecard.schemaVersion).toBe('bayn.multi-horizon-scorecard.v1')
    expect(result.scorecard.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(result.scorecard.sessions).toHaveLength(1)
    expect(result.scorecard.executionQuality).toBeDefined()

    expect(result.intraday).toMatchObject({
      date: sessionDate,
      asOf,
      overnightCash: { reconciledAt: asOf, cashMicros: '100001875000' },
      flatToFlat: true,
      alerts: [],
      entries: 1,
      fills: 2,
      realizedMicros: '2000000',
      directFeesMicros: '100000',
      feeSettlementStatus: 'SETTLED_POSTED_FEES',
      strategyProtocolHashes: [strategyProtocol],
      netRealizedMicros: '1875000',
      tradedNotionalMicros: '402000000',
      unallocatedPostedFeesMicros: '25000',
      bySleeve: [
        {
          sleeve: 'JEV_V59',
          entries: 1,
          fills: 2,
          realizedMicros: '2000000',
          directFeesMicros: '100000',
          afterDirectFeesMicros: '1900000',
          tradedNotionalMicros: '402000000',
        },
      ],
    })
    expect(result.intraday.positionGains).toMatchObject({
      status: 'OBSERVED',
      missing: 0,
      jointExposure: { status: 'NO_OVERLAP' },
    })
    const firstPosition =
      result.intraday.positionGains !== undefined && 'positions' in result.intraday.positionGains
        ? result.intraday.positionGains.positions[0]
        : undefined
    expect(firstPosition).toBeDefined()
    expect(firstPosition).not.toHaveProperty('profitLock')
    expect(firstPosition?.peak?.grossMicros).toBe('4000000')
    expect(firstPosition?.exitTiming).toMatchObject({
      status: 'OBSERVED',
      closeReason: 'PROTECTION_RELEASED',
      triggerReason: JevExitReason.ProfitTarget,
      exitRequestedAt: exitRequestAt,
      submittedAt: submitStartedAt,
      firstFillAt: exitFillAt,
    })

    expect(paperSettlementFailure(result.intraday)).toBeNull()
    expect(
      paperSettlementFailure({
        ...result.intraday,
        evidence: { ...result.intraday.evidence, pendingFees: 1 },
      }),
    ).toBe('Cash fees are still pending')
    expect(
      paperSettlementFailure({
        ...result.intraday,
        overnightCash: { cashMicros: '100001874999' },
      }),
    ).toBe('Overnight broker cash does not match intraday net')
  })

  test('degrades ClickHouse quote failure gracefully while preserving scorecard and Postgres exitTiming', async () => {
    const day = makeV59Day()
    const result = await Effect.runPromise(
      scorePaperDay({ sessionDate }, day, {
        gainQuotes: () => Effect.fail(new GainQuoteError({ reason: 'archive' })),
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected broker request')),
        ),
      ),
    )

    expect(result.scorecard.schemaVersion).toBe('bayn.multi-horizon-scorecard.v1')
    expect(result.intraday.netRealizedMicros).toBe('1875000')
    expect(result.intraday.positionGains).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'archive',
    })
    const firstPosition =
      result.intraday.positionGains !== undefined && 'positions' in result.intraday.positionGains
        ? result.intraday.positionGains.positions[0]
        : undefined
    expect(firstPosition?.exitTiming).toMatchObject({
      status: 'OBSERVED',
      closeReason: 'PROTECTION_RELEASED',
    })
  })

  test('wires default readGainQuotes to BAYN_GAIN_CLICKHOUSE_* with zero Alpaca config', async () => {
    const requestedUrls: string[] = []
    const requestedHeaders: Record<string, string | null>[] = []
    const mockFetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : null
        const url = request !== null ? request.url : String(input)
        const headers = new Headers(request?.headers ?? init?.headers)
        requestedUrls.push(url)
        requestedHeaders.push({
          user: headers.get('x-clickhouse-user'),
          key: headers.get('x-clickhouse-key'),
        })
        const row = JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delay_class: 'real_time_exchange_only',
          source_topic: market.sourceTopics.quotes,
          universe_id: market.universeId,
          universe_symbol_hash: market.universeSymbolHash,
          symbol: 'NVDA',
          schema_version: 1,
          event_at: `${sessionDate}T15:00:08.900Z`,
          ingested_at: `${sessionDate}T15:00:08.950Z`,
          bid_price: 101.5,
          ask_price: 101.6,
          bid_size: 4,
          ask_size: 4,
          exchange: [101.5, 101.6, 4, 4],
        })
        return Promise.resolve(new Response(`${row}\n`, { status: 200 }))
      },
      { preconnect: fetch.preconnect },
    )

    const result = await Effect.runPromise(
      scorePaperDay({ sessionDate }, makeV59Day()).pipe(
        Effect.provideService(FetchHttpClient.Fetch, mockFetch),
        // @effect-diagnostics-next-line strictEffectProvide:off -- supply synthetic ClickHouse reader transport and config
        Effect.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                BAYN_GAIN_CLICKHOUSE_URL: 'http://clickhouse.test:8123',
                BAYN_GAIN_CLICKHOUSE_USERNAME: 'reader',
                BAYN_GAIN_CLICKHOUSE_PASSWORD: 'test-only-password',
              }),
            ),
          ),
        ),
      ),
    )

    expect(requestedUrls).toHaveLength(1)
    expect(requestedUrls[0]).toStartWith('http://clickhouse.test:8123')
    expect(requestedHeaders).toEqual([{ user: 'reader', key: 'test-only-password' }])
    expect(result.intraday.positionGains).toMatchObject({ status: 'OBSERVED', missing: 0 })
  })

  test('fails closed on mismatched session date', async () => {
    const failure = await Effect.runPromise(
      scorePaperDay({ sessionDate: '2026-12-29' }, makeV59Day(), {
        gainQuotes: () => Effect.die('should not query ClickHouse on session mismatch'),
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected HTTP request')),
        ),
        Effect.result,
      ),
    )

    expect(Result.isFailure(failure)).toBe(true)
    if (Result.isFailure(failure)) {
      expect(failure.failure._tag).toBe('ScorecardError')
      expect(failure.failure.message).toBe('Intraday audit does not match scheduled session')
    }
  })
})

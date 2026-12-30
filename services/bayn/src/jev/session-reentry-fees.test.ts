import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { type Fill, OrderSide } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { intradayExecutionModel } from '../strategy/intraday-market'
import { evaluateResolvedSessionReentryGate, resolveCausalSessionReentry } from './session-reentry-policy'

const accountId = 'paper-account-1'

const makeFill = (overrides: {
  readonly fillId: string
  readonly symbol?: string
  readonly side: OrderSide
  readonly quantityAtoms?: string
  readonly shares?: string
  readonly priceMicros?: string
  readonly priceAtoms?: string
  readonly feeMicros?: string
  readonly occurredAt: string
  readonly orderId?: string
}): Fill => {
  const quantityAtoms = overrides.quantityAtoms ?? (BigInt(overrides.shares ?? '0') * 1_000_000_000n).toString()
  const priceAtoms = overrides.priceAtoms ?? (BigInt(overrides.priceMicros ?? '0') * 1_000n).toString()
  return {
    schemaVersion: legacyFillSchemaVersion,
    accountId,
    fillId: overrides.fillId,
    brokerOrderId: overrides.orderId ?? `order-${overrides.fillId}`,
    clientOrderId: `client-${overrides.fillId}`,
    symbol: overrides.symbol ?? 'NVDA',
    side: overrides.side,
    quantityAtoms,
    priceAtoms,
    feeMicros: overrides.feeMicros ?? '0',
    occurredAt: overrides.occurredAt,
  }
}

describe('session-reentry-fees', () => {
  test('one-sided explicit buy fee on LONG retains opposite-side sell CAT and blocks break-even reentry', () => {
    // 100 sh @ $100 buy, sell @ $100.0027 => gross = 270_000 micros.
    // On 2026-12-29: explicit buy 50_000 + modeled sell (SEC 210_000 + sell CAT 10_000) = 270_000 => net = 0.
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'l-open',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '50000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'l-close',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100002700',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    const history = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
      }),
    )
    expect(history.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('0')
    expect(
      evaluateResolvedSessionReentryGate({
        history,
        symbol: 'AAPL',
        side: 'LONG',
        evaluatedAt: '2026-12-29T15:10:00.000Z',
      }).reason,
    ).toBe('PRIOR_CLOSE_NON_POSITIVE')
  })

  test('one-sided explicit sell fee on SHORT retains opposite-side buy CAT and blocks break-even reentry', () => {
    // 100 sh SHORT @ $100.0031, cover @ $100 => gross = 310_000 micros.
    // On 2026-12-29: explicit sell 300_000 + modeled buy CAT 10_000 = 310_000 => net = 0.
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 's-open',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100003100',
        feeMicros: '300000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 's-close',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    const history = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
      }),
    )
    expect(history.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('0')
    expect(
      evaluateResolvedSessionReentryGate({
        history,
        symbol: 'AAPL',
        side: 'SHORT',
        evaluatedAt: '2026-12-29T15:10:00.000Z',
      }).reason,
    ).toBe('PRIOR_CLOSE_NON_POSITIVE')
  })

  test('one-sided explicit buy fee on crypto retains modeled sell taker fee', () => {
    // 1 BTC buy @ $100, sell @ $101 => gross = 1_000_000 micros.
    // Explicit buy fee = 600_000 (> round-trip modeled 510_000). Uncharged sell taker (25 bps) = 260_000.
    // Total floor = 600_000 + 260_000 = 860_000 => net = 140_000.
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'c-open',
        symbol: 'BTC/USD',
        side: OrderSide.Buy,
        shares: '1',
        priceMicros: '100000000',
        feeMicros: '600000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'c-close',
        symbol: 'BTC/USD',
        side: OrderSide.Sell,
        shares: '1',
        priceMicros: '101000000',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    const history = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
      }),
    )
    expect(history.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('140000')
  })

  test('preserves non-double-charge and joint-CAT invariants when explicit fees cover both or small sell leg', () => {
    const bothExplicit: readonly Fill[] = [
      makeFill({
        fillId: 'b-open',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '200000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'b-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100010000',
        feeMicros: '300000',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    expect(
      Result.getOrThrow(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          accountId,
          sessionFills: bothExplicit,
        }),
      ).sessionClosedRoundTrips[0]?.netPnlMicros,
    ).toBe('500000')

    const smallSellExplicit: readonly Fill[] = [
      makeFill({
        fillId: 'ss-open',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'ss-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100010000',
        feeMicros: '10000',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    expect(
      Result.getOrThrow(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          accountId,
          sessionFills: smallSellExplicit,
        }),
      ).sessionClosedRoundTrips[0]?.netPnlMicros,
    ).toBe('780000')
  })

  test('explicit fill fees do not erase unattributed broker cash debit excess on multi-trade days', () => {
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'a-open',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '200000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'a-close',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100004500',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
      makeFill({
        fillId: 'n-open',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'n-close',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '101000000',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    // Daily modeled statement: SEC 420_000 + CAT 10_000 = 430_000. Debit = 530_000 => excess = 100_000.
    // AAPL gross = 450_000, floor = 420_000 => net = +30_000 <= excess 100_000 => incomplete.
    const history = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
        sessionEquityFees: [
          {
            accountId,
            activityId: 'debit-multi',
            date: '2026-12-29',
            netAmountMicros: '-530000',
            availableAt: '2026-12-29T15:08:00.000Z',
          },
        ],
      }),
    )
    expect(history.sessionIncompleteSymbols).toEqual(['AAPL'])
    expect(
      evaluateResolvedSessionReentryGate({
        history,
        symbol: 'AAPL',
        side: 'LONG',
        evaluatedAt: '2026-12-29T15:10:00.000Z',
      }).reason,
    ).toBe('INCOMPLETE_POSITION_HISTORY')
    expect(
      evaluateResolvedSessionReentryGate({
        history,
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-12-29T15:10:00.000Z',
      }).admitted,
    ).toBe(true)
  })

  test('explicit fill fees do not erase unattributed broker cash debit excess on single-trade days', () => {
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'st-open',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '200000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'st-close',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100004500',
        feeMicros: '0',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    // Modeled = 220_000, floor = 420_000, debit = 320_000 => excess = 100_000.
    // AAPL gross = 450_000, net = +30_000 <= unresolved 100_000 => incomplete.
    const history = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
        sessionEquityFees: [
          {
            accountId,
            activityId: 'debit-single',
            date: '2026-12-29',
            netAmountMicros: '-320000',
            availableAt: '2026-12-29T15:08:00.000Z',
          },
        ],
      }),
    )
    expect(history.sessionIncompleteSymbols).toEqual(['AAPL'])
    expect(
      evaluateResolvedSessionReentryGate({
        history,
        symbol: 'AAPL',
        side: 'LONG',
        evaluatedAt: '2026-12-29T15:10:00.000Z',
      }).reason,
    ).toBe('INCOMPLETE_POSITION_HISTORY')
  })

  test('fails closed on malformed fee date and pre-date ET fee availability', () => {
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'ts-open',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'ts-close',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100010000',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    const malformedDate = resolveCausalSessionReentry({
      sessionDate: '2026-12-29',
      accountId,
      cutoffAt: '2026-12-29T15:10:00.000Z',
      sessionFills: fills,
      sessionEquityFees: [
        {
          accountId,
          activityId: 'bad-date',
          date: '2026-12-29T07:50:00.000Z',
          netAmountMicros: '-100000',
          availableAt: '2026-12-29T15:08:00.000Z',
        },
      ],
    })
    expect(Result.isFailure(malformedDate)).toBe(true)

    const preDate = resolveCausalSessionReentry({
      sessionDate: '2026-12-29',
      accountId,
      cutoffAt: '2026-12-29T15:10:00.000Z',
      sessionFills: fills,
      sessionEquityFees: [
        {
          accountId,
          activityId: 'early-fee',
          date: '2026-12-29',
          netAmountMicros: '-100000',
          // 2026-12-28 23:59:59.999 EST (strictly before 2026-12-29 ET)
          availableAt: '2026-12-29T04:59:59.999Z',
        },
      ],
    })
    expect(Result.isFailure(preDate)).toBe(true)

    const exactEtMidnight = resolveCausalSessionReentry({
      sessionDate: '2026-12-29',
      accountId,
      cutoffAt: '2026-12-29T15:10:00.000Z',
      sessionFills: fills,
      sessionEquityFees: [
        {
          accountId,
          activityId: 'midnight-fee',
          date: '2026-12-29',
          netAmountMicros: '-220000',
          // 2026-12-29 00:00:00.000 EST
          availableAt: '2026-12-29T05:00:00.000Z',
        },
      ],
    })
    expect(Result.isSuccess(exactEtMidnight)).toBe(true)
  })

  test('replays real live-pg multi-fill marginal sign-flip trips (LONG, SHORT, zero-gross) and blocks reentry', () => {
    // 2026-11-13 NVDA LONG: 94 sh, gross = +$0.10, real fees = $0.33 => net = -$0.23
    const nvdaLong: readonly Fill[] = [
      makeFill({
        fillId: '20261113103004339::1dc0800e-b436-4617-b8b5-94f6f1dedbbc',
        orderId: '910ecca6-da3a-41d5-a1fd-3e0ac3ee1b70',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: '94000000000',
        priceAtoms: '160170000000',
        occurredAt: '2026-11-13T15:30:04.339731000Z',
      }),
      makeFill({
        fillId: '20261113103132655::0dc927bf-a29f-4698-a3c3-0a68c1605b3c',
        orderId: 'dc8136bd-f8ef-4ac2-b6ce-5f13c7c0c4f8',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '17000000000',
        priceAtoms: '160380000000',
        occurredAt: '2026-11-13T15:31:32.655189000Z',
      }),
      makeFill({
        fillId: '20261113103316905::177a2f85-0a17-4fe6-9eb2-08c24658a281',
        orderId: 'afb7dfae-729c-4b06-bd97-2d4c4f20fa10',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '64000000000',
        priceAtoms: '160130000000',
        occurredAt: '2026-11-13T15:33:16.905229000Z',
      }),
      makeFill({
        fillId: '20261113103317480::44c2eb36-8366-482f-99b8-c31a756a4188',
        orderId: 'afb7dfae-729c-4b06-bd97-2d4c4f20fa10',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '13000000000',
        priceAtoms: '160100000000',
        occurredAt: '2026-11-13T15:33:17.480784000Z',
      }),
    ]
    const nvdaHistory = Result.getOrThrow(
      resolveCausalSessionReentry({ sessionDate: '2026-11-13', accountId, sessionFills: nvdaLong }),
    )
    expect(nvdaHistory.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('-230000')
    expect(
      evaluateResolvedSessionReentryGate({
        history: nvdaHistory,
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-11-13T15:35:00.000Z',
      }).reason,
    ).toBe('PRIOR_CLOSE_NON_POSITIVE')

    // 2026-11-20 AAPL SHORT: 40 sh across 5 partial sells + 2 partial buys, gross = +$0.29, fees = $0.30 => net = -$0.01
    const aaplShort: readonly Fill[] = [
      makeFill({
        fillId: '20261120141845750::f1d9c02b-7a11-461e-83ce-e7da8aa8526c',
        orderId: 'c8db903f-5745-4cd8-9810-395f3268137b',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000',
        priceAtoms: '344430000000',
        occurredAt: '2026-11-20T19:18:45.750156000Z',
      }),
      makeFill({
        fillId: '20261120141846701::ffde12f8-2b88-4827-bd05-52f3567a271f',
        orderId: 'c8db903f-5745-4cd8-9810-395f3268137b',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '2000000000',
        priceAtoms: '344460000000',
        occurredAt: '2026-11-20T19:18:46.701194000Z',
      }),
      makeFill({
        fillId: '20261120141847397::3c4c1382-3ecd-405c-8b05-1b9ad812317b',
        orderId: 'c8db903f-5745-4cd8-9810-395f3268137b',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '26000000000',
        priceAtoms: '344460000000',
        occurredAt: '2026-11-20T19:18:47.397371000Z',
      }),
      makeFill({
        fillId: '20261120141856648::42e453e9-e5d6-4fc1-a523-d24ac0a3e460',
        orderId: 'c8db903f-5745-4cd8-9810-395f3268137b',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '10000000000',
        priceAtoms: '344400000000',
        occurredAt: '2026-11-20T19:18:56.648832000Z',
      }),
      makeFill({
        fillId: '20261120141857494::e9b7df4c-ec62-4d91-a68f-69f9f2d9c2c1',
        orderId: 'c8db903f-5745-4cd8-9810-395f3268137b',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000',
        priceAtoms: '344400000000',
        occurredAt: '2026-11-20T19:18:57.494794000Z',
      }),
      makeFill({
        fillId: '20261120142152295::659e4dfb-9cdf-40f8-a094-8c88f340495f',
        orderId: '7a7d158e-57de-41b4-b587-6b0ff4eb2421',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        quantityAtoms: '22000000000',
        priceAtoms: '344440000000',
        occurredAt: '2026-11-20T19:21:52.295917000Z',
      }),
      makeFill({
        fillId: '20261120142152976::34ee9e6c-83bf-4c32-b08d-386b6489bd1d',
        orderId: '7a7d158e-57de-41b4-b587-6b0ff4eb2421',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        quantityAtoms: '18000000000',
        priceAtoms: '344430000000',
        occurredAt: '2026-11-20T19:21:52.976576000Z',
      }),
    ]
    const aaplShortHistory = Result.getOrThrow(
      resolveCausalSessionReentry({ sessionDate: '2026-11-20', accountId, sessionFills: aaplShort }),
    )
    expect(aaplShortHistory.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('-10000')
    expect(
      evaluateResolvedSessionReentryGate({
        history: aaplShortHistory,
        symbol: 'AAPL',
        side: 'SHORT',
        evaluatedAt: '2026-11-20T19:25:00.000Z',
      }).reason,
    ).toBe('PRIOR_CLOSE_NON_POSITIVE')

    // 2026-10-08 AAPL LONG: 22 sh, gross = $0.00, fees = $0.17 => net = -$0.17
    const aaplZero: readonly Fill[] = [
      makeFill({
        fillId: '20261008114648369::3878ebee-1276-4160-b0d8-98bffc42086b',
        orderId: '961aa617-a135-49d6-980d-36c6194279e0',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        quantityAtoms: '22000000000',
        priceAtoms: '338040000000',
        occurredAt: '2026-10-08T15:46:48.369445000Z',
      }),
      makeFill({
        fillId: '20261008120135695::15412b73-29e8-4d98-b772-519a26a68e78',
        orderId: 'ea0c714d-6e0a-48bd-ab07-73c290ed43be',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '12000000000',
        priceAtoms: '337940000000',
        occurredAt: '2026-10-08T16:01:35.695098000Z',
      }),
      makeFill({
        fillId: '20261008120159827::30390ae3-11df-4942-b1ef-133d7b0cd4fb',
        orderId: '388eabb3-44f2-4f6f-ac4c-26e1fa572b5f',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '10000000000',
        priceAtoms: '338160000000',
        occurredAt: '2026-10-08T16:01:59.827680000Z',
      }),
    ]
    const aaplZeroHistory = Result.getOrThrow(
      resolveCausalSessionReentry({ sessionDate: '2026-10-08', accountId, sessionFills: aaplZero }),
    )
    expect(aaplZeroHistory.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('-170000')
    expect(
      evaluateResolvedSessionReentryGate({
        history: aaplZeroHistory,
        symbol: 'AAPL',
        side: 'LONG',
        evaluatedAt: '2026-10-08T16:10:00.000Z',
      }).reason,
    ).toBe('PRIOR_CLOSE_NON_POSITIVE')
  })

  test('reconciles same-day aggregate fee rounding across two winners', () => {
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'r1-open',
        symbol: 'SMH',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'r1-close',
        symbol: 'SMH',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100002300',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
      makeFill({
        fillId: 'r2-open',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'r2-close',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100012200',
        occurredAt: '2026-12-29T15:05:00.000Z',
      }),
    ]
    // Each trip modeled = 220_000 (sum = 440_000). Aggregate daily statement = 430_000.
    // SMH gross = 230_000 => net = +10_000; QQQ gross = 1_220_000 => net = +1_000_000.
    const exact = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
        sessionEquityFees: [
          {
            accountId,
            activityId: 'agg-exact',
            date: '2026-12-29',
            netAmountMicros: '-430000',
            availableAt: '2026-12-29T15:08:00.000Z',
          },
        ],
      }),
    )
    expect(exact.sessionIncompleteSymbols).toEqual([])

    const excess = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.000Z',
        sessionFills: fills,
        sessionEquityFees: [
          {
            accountId,
            activityId: 'agg-excess',
            date: '2026-12-29',
            netAmountMicros: '-450000',
            availableAt: '2026-12-29T15:08:00.000Z',
          },
        ],
      }),
    )
    expect(excess.sessionIncompleteSymbols).toEqual(['SMH'])
  })

  test('aggregates partial-fill TAF per sell order on 2027-01-04 and prices overnight legs by trading date', () => {
    // 2027-01-04: tafSellPerShareMicros = 195, tafMaximumPerOrderMicros = 9_790_000 (~50_205 shares cap).
    // Same order split across 2 partial fills (40_000 + 40_000 = 80_000 sh) caps TAF at $9.79 (9_790_000).
    // Distinct orders (40_000 + 40_000 sh) pay 2 * $7.80 = $15.60 (15_600_000).
    const sameOrderFills: readonly Fill[] = [
      makeFill({
        fillId: 'taf-open',
        orderId: 'taf-buy',
        symbol: 'SPY',
        side: OrderSide.Buy,
        shares: '80000',
        priceMicros: '10000000',
        occurredAt: '2027-01-04T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'taf-s1',
        orderId: 'taf-sell-single',
        symbol: 'SPY',
        side: OrderSide.Sell,
        shares: '40000',
        priceMicros: '10010000',
        occurredAt: '2027-01-04T15:05:00.000Z',
      }),
      makeFill({
        fillId: 'taf-s2',
        orderId: 'taf-sell-single',
        symbol: 'SPY',
        side: OrderSide.Sell,
        shares: '40000',
        priceMicros: '10010000',
        occurredAt: '2027-01-04T15:05:01.000Z',
      }),
    ]
    const distinctOrderFills: readonly Fill[] = [
      sameOrderFills[0]!,
      { ...sameOrderFills[1]!, brokerOrderId: 'taf-sell-1' },
      { ...sameOrderFills[2]!, brokerOrderId: 'taf-sell-2' },
    ]
    const sameOrderNet = BigInt(
      Result.getOrThrow(
        resolveCausalSessionReentry({
          sessionDate: '2027-01-04',
          accountId,
          sessionFills: sameOrderFills,
          feeModel: intradayExecutionModel,
        }),
      ).sessionClosedRoundTrips[0]!.netPnlMicros,
    )
    const distinctOrderNet = BigInt(
      Result.getOrThrow(
        resolveCausalSessionReentry({
          sessionDate: '2027-01-04',
          accountId,
          sessionFills: distinctOrderFills,
          feeModel: intradayExecutionModel,
        }),
      ).sessionClosedRoundTrips[0]!.netPnlMicros,
    )
    expect(sameOrderNet - distinctOrderNet).toBe(5_810_000n)

    // Overnight SHORT opened 2026-12-31 (taf=0) and covered 2027-01-04 (taf=195 on sell only):
    // Opening sell on 2026-12-31 pays 0 TAF, covering buy on 2027-01-04 pays 0 TAF.
    const overnightShort = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2027-01-04',
        accountId,
        sessionPriorFills: [
          makeFill({
            fillId: 'on-s-open',
            symbol: 'AAPL',
            side: OrderSide.Sell,
            shares: '1000',
            priceMicros: '100000000',
            occurredAt: '2026-12-31T20:00:00.000Z',
          }),
        ],
        sessionFills: [
          makeFill({
            fillId: 'on-s-close',
            symbol: 'AAPL',
            side: OrderSide.Buy,
            shares: '1000',
            priceMicros: '99990000',
            occurredAt: '2027-01-04T15:00:00.000Z',
          }),
        ],
      }),
    )
    // Gross = 10_000_000. 2026-12-31 sell: SEC 2_060_000 + CAT 10_000 = 2_070_000 (0 TAF).
    // 2027-01-04 buy: CAT 10_000 (0 TAF). Total = 2_080_000 => net = 7_920_000.
    expect(overnightShort.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('7920000')

    // Overnight LONG opened 2026-12-31 (taf=0) and sold 2027-01-04 (taf=195 -> 200_000):
    const overnightLong = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2027-01-04',
        accountId,
        sessionPriorFills: [
          makeFill({
            fillId: 'on-l-open',
            symbol: 'AAPL',
            side: OrderSide.Buy,
            shares: '1000',
            priceMicros: '100000000',
            occurredAt: '2026-12-31T20:00:00.000Z',
          }),
        ],
        sessionFills: [
          makeFill({
            fillId: 'on-l-close',
            symbol: 'AAPL',
            side: OrderSide.Sell,
            shares: '1000',
            priceMicros: '100010000',
            occurredAt: '2027-01-04T15:00:00.000Z',
          }),
        ],
      }),
    )
    // Gross = 10_000_000. 2026-12-31 buy: CAT 10_000.
    // 2027-01-04 sell: SEC ceil(100_010_000_000 * 0.206 / 10_000) = 2_070_000 + TAF 200_000 + CAT 10_000 = 2_280_000.
    // Total = 2_290_000 => net = 7_710_000.
    expect(overnightLong.sessionClosedRoundTrips[0]?.netPnlMicros).toBe('7710000')
  })
})

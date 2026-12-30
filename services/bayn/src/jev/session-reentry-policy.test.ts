import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { type Fill, OrderSide, OrderStatus } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { intradayExecutionModel } from '../strategy/intraday-market'
import {
  SessionClosedRoundTripsSchema,
  canonicalizeSessionClosedRoundTrips,
  defaultSessionReentryPolicy,
  defaultSessionReentryPolicyHash,
  deriveSessionClosedRoundTrips,
  evaluateSessionReentryGate,
  extractSessionReentryFills,
  hasPositiveFilledBrokerOrders,
  isXenonSessionReentryGateProtocol,
  projectSessionFills,
  resolveCausalSessionReentry,
} from './session-reentry-policy'

const makeFill = (overrides: {
  readonly fillId: string
  readonly symbol?: string
  readonly side: OrderSide
  readonly shares: string
  readonly priceMicros: string
  readonly feeMicros?: string
  readonly occurredAt: string
  readonly orderId?: string
}): Fill => {
  const qtyAtoms = (BigInt(overrides.shares) * 1_000_000_000n).toString()
  const priceAtoms = (BigInt(overrides.priceMicros) * 1_000n).toString()
  return {
    schemaVersion: legacyFillSchemaVersion,
    accountId: 'paper-account-1',
    fillId: overrides.fillId,
    brokerOrderId: overrides.orderId ?? `order-${overrides.fillId}`,
    clientOrderId: `client-${overrides.fillId}`,
    symbol: overrides.symbol ?? 'NVDA',
    side: overrides.side,
    quantityAtoms: qtyAtoms,
    priceAtoms,
    feeMicros: overrides.feeMicros ?? '0',
    occurredAt: overrides.occurredAt,
  }
}

describe('session-reentry-policy', () => {
  test('default policy matches POST_WIN_SAME_ONLY_AND_MAX_2 with stable canonical hash', () => {
    expect(defaultSessionReentryPolicy).toEqual({
      schemaVersion: 'bayn.jev-session-reentry-policy.v1',
      maxClosedRoundTripsPerSymbol: 2,
      requirePriorCloseNetPositive: true,
      requireSameSideAfterClose: true,
      ignoreZeroFillTerminalOrders: true,
    })
    expect(defaultSessionReentryPolicyHash).toMatch(/^[a-f0-9]{64}$/)
  })

  test('admits first entry on symbol with no prior closed round trips', () => {
    const decision = evaluateSessionReentryGate({
      symbol: 'NVDA',
      side: 'LONG',
      evaluatedAt: '2026-12-23T14:33:03.840Z',
      closedRoundTrips: [],
    })
    expect(decision).toEqual({
      admitted: true,
      reason: null,
      closedRoundTripCount: 0,
      lastClosedSide: null,
      lastClosedNetPnlMicros: null,
    })
  })

  test('replays Dec 23 NVDA partial-fill sequence: admits 2nd same-side after win, blocks 3rd entry and retries', () => {
    // Entry #1 LONG: 154 sh @ 134.37 -> exit across 2 partial fills (99 + 55) @ 135.92 (+$238.70 gross)
    // Entry #2 LONG: 187 sh across 2 partial fills (61 + 126) @ 135.90 -> exit across 5 partial fills @ 139.02 (+$583.44 gross)
    // Zero-fill canceled/expired orders produce no fills and do not open or close round trips.
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'f1',
        side: OrderSide.Buy,
        shares: '154',
        priceMicros: '134370000',
        occurredAt: '2026-12-23T14:33:28.082Z',
      }),
      makeFill({
        fillId: 'f2',
        side: OrderSide.Sell,
        shares: '99',
        priceMicros: '135920000',
        feeMicros: '290000',
        occurredAt: '2026-12-23T16:32:17.351Z',
      }),
      makeFill({
        fillId: 'f3',
        side: OrderSide.Sell,
        shares: '55',
        priceMicros: '135920000',
        feeMicros: '160000',
        occurredAt: '2026-12-23T16:32:17.928Z',
      }),
      // Before entry #2 fills, evaluate at 16:32:53.163Z: 1 winning LONG closed -> LONG admitted, SHORT blocked.
      makeFill({
        fillId: 'f4',
        side: OrderSide.Buy,
        shares: '61',
        priceMicros: '135900000',
        occurredAt: '2026-12-23T16:32:57.025Z',
      }),
      makeFill({
        fillId: 'f5',
        side: OrderSide.Buy,
        shares: '126',
        priceMicros: '135900000',
        occurredAt: '2026-12-23T16:32:57.701Z',
      }),
      makeFill({
        fillId: 'f6',
        side: OrderSide.Sell,
        shares: '41',
        priceMicros: '139020000',
        occurredAt: '2026-12-23T19:01:42.846Z',
      }),
      makeFill({
        fillId: 'f7',
        side: OrderSide.Sell,
        shares: '66',
        priceMicros: '139020000',
        occurredAt: '2026-12-23T19:01:43.278Z',
      }),
      makeFill({
        fillId: 'f8',
        side: OrderSide.Sell,
        shares: '68',
        priceMicros: '139020000',
        occurredAt: '2026-12-23T19:01:43.898Z',
      }),
      makeFill({
        fillId: 'f9',
        side: OrderSide.Sell,
        shares: '3',
        priceMicros: '139020000',
        occurredAt: '2026-12-23T19:01:44.705Z',
      }),
      makeFill({
        fillId: 'f10',
        side: OrderSide.Sell,
        shares: '9',
        priceMicros: '139020000',
        feeMicros: '550000',
        occurredAt: '2026-12-23T19:01:45.087Z',
      }),
    ]

    const afterFirst = Result.getOrThrow(
      deriveSessionClosedRoundTrips({ fills, sessionDate: '2026-12-23', asOf: '2026-12-23T16:32:53.163Z' }),
    )
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]).toEqual({
      symbol: 'NVDA',
      side: 'LONG',
      netPnlMicros: '238240000',
      closedAt: '2026-12-23T16:32:17.928Z',
    })

    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-12-23T16:32:53.163Z',
        closedRoundTrips: afterFirst,
      }),
    ).toEqual({
      admitted: true,
      reason: null,
      closedRoundTripCount: 1,
      lastClosedSide: 'LONG',
      lastClosedNetPnlMicros: '238240000',
    })

    // Opposite-side flip after 1 winning close is blocked.
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'SHORT',
        evaluatedAt: '2026-12-23T16:32:53.163Z',
        closedRoundTrips: afterFirst,
      }),
    ).toMatchObject({
      admitted: false,
      reason: 'OPPOSITE_SIDE_REENTRY_BLOCKED',
      closedRoundTripCount: 1,
      lastClosedSide: 'LONG',
    })

    // Still-open partial position (only first 61 of 187 shares filled) must NOT emit a 2nd closed round trip.
    const duringPartial = Result.getOrThrow(
      deriveSessionClosedRoundTrips({ fills, sessionDate: '2026-12-23', asOf: '2026-12-23T16:32:57.500Z' }),
    )
    expect(duringPartial).toHaveLength(1)

    // After 2nd round trip closes at 19:01:45.087Z, BOTH LONG retries (19:02/19:03) and SHORT reversal (19:31) are blocked.
    const afterSecond = Result.getOrThrow(
      deriveSessionClosedRoundTrips({ fills, sessionDate: '2026-12-23', asOf: '2026-12-23T19:02:26.009Z' }),
    )
    expect(afterSecond).toHaveLength(2)
    expect(afterSecond[1]?.netPnlMicros).toBe('582880000')
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-12-23T19:02:26.009Z',
        closedRoundTrips: afterSecond,
      }),
    ).toMatchObject({
      admitted: false,
      reason: 'MAX_SYMBOL_ROUND_TRIPS_REACHED',
      closedRoundTripCount: 2,
    })
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'SHORT',
        evaluatedAt: '2026-12-23T19:31:07.127Z',
        closedRoundTrips: afterSecond,
      }),
    ).toMatchObject({
      admitted: false,
      reason: 'MAX_SYMBOL_ROUND_TRIPS_REACHED',
      closedRoundTripCount: 2,
    })
  })

  test('blocks both same-side and opposite-side reentry after losing or break-even close', () => {
    for (const netPnlMicros of ['-1000000', '0']) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const decision = evaluateSessionReentryGate({
          symbol: 'QQQ',
          side,
          evaluatedAt: '2026-12-24T18:00:00.000Z',
          closedRoundTrips: [
            {
              symbol: 'QQQ',
              side: 'LONG',
              netPnlMicros,
              closedAt: '2026-12-24T17:46:58.864Z',
            },
          ],
        })
        expect(decision.admitted).toBe(false)
        expect(decision.reason).toBe('PRIOR_CLOSE_NON_POSITIVE')
      }
    }
  })

  test('fails closed on non-causal future closes and invalid inputs', () => {
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-12-23T16:32:17.928Z',
        closedRoundTrips: [
          {
            symbol: 'NVDA',
            side: 'LONG',
            netPnlMicros: '1000000',
            closedAt: '2026-12-23T16:32:17.928Z',
          },
        ],
      }),
    ).toMatchObject({ admitted: false, reason: 'NON_CAUSAL_PRIOR_CLOSE' })

    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedMinute: 120,
        closedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '1000000', closedMinute: 121 }],
      }),
    ).toMatchObject({ admitted: false, reason: 'NON_CAUSAL_PRIOR_CLOSE' })

    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedMinute: 120,
        closedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: 'not-a-number', closedMinute: 100 }],
      }),
    ).toMatchObject({ admitted: false, reason: 'INVALID_REENTRY_INPUT' })
  })

  test('fails closed on cross-zero fill sequences and duplicate fillIds', () => {
    const crossZero: readonly Fill[] = [
      makeFill({
        fillId: 'cz-1',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '100000000',
        occurredAt: '2026-12-23T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'cz-2',
        side: OrderSide.Sell,
        shares: '20',
        priceMicros: '101000000',
        occurredAt: '2026-12-23T15:05:00.000Z',
      }),
    ]
    expect(Result.isFailure(deriveSessionClosedRoundTrips({ fills: crossZero, sessionDate: '2026-12-23' }))).toBe(true)

    const duplicate = [crossZero[0]!, crossZero[0]!]
    expect(Result.isFailure(deriveSessionClosedRoundTrips({ fills: duplicate, sessionDate: '2026-12-23' }))).toBe(true)
  })

  test('rounds each fill notional half-up to micros before summing net cashflow', () => {
    // 1 share at 100.2000005 -> half-up rounds to 100_200_001 micros (matches accounting/domain.ts).
    const fills: readonly Fill[] = [
      {
        schemaVersion: legacyFillSchemaVersion,
        accountId: 'paper-account-1',
        fillId: 'r-1',
        brokerOrderId: 'ord-1',
        clientOrderId: 'cli-1',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: '1000000000',
        priceAtoms: '100000000000',
        feeMicros: '0',
        occurredAt: '2026-12-23T15:00:00.000Z',
      },
      {
        schemaVersion: legacyFillSchemaVersion,
        accountId: 'paper-account-1',
        fillId: 'r-2',
        brokerOrderId: 'ord-2',
        clientOrderId: 'cli-2',
        symbol: 'SMH',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000',
        priceAtoms: '100200000500',
        feeMicros: '0',
        occurredAt: '2026-12-23T15:10:00.000Z',
      },
      {
        schemaVersion: legacyFillSchemaVersion,
        accountId: 'paper-account-1',
        fillId: 'r-3',
        brokerOrderId: 'ord-3',
        clientOrderId: 'cli-3',
        symbol: 'SMH',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000',
        priceAtoms: '100200000500',
        feeMicros: '0',
        occurredAt: '2026-12-23T15:11:00.000Z',
      },
      {
        schemaVersion: legacyFillSchemaVersion,
        accountId: 'paper-account-1',
        fillId: 'r-4',
        brokerOrderId: 'ord-4',
        clientOrderId: 'cli-4',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: '1000000000',
        priceAtoms: '100000000000',
        feeMicros: '0',
        occurredAt: '2026-12-23T15:20:00.000Z',
      },
    ]
    const trips = Result.getOrThrow(deriveSessionClosedRoundTrips({ fills, sessionDate: '2026-12-23' }))
    expect(trips).toHaveLength(2)
    // 1 sh @ $100 -> $100.2000005 on 2026-12-23: gross +200_001 minus modeled SEC 10_000 + CAT 10_000 = 180_001.
    expect(trips[0]?.netPnlMicros).toBe('180001')
    expect(trips[1]?.netPnlMicros).toBe('180001')
  })

  test('scopes reentry gate strictly to v60+ Xenon PAPER protocols', () => {
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v60' })).toBe(true)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v59' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v58' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v57' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v52' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol(undefined)).toBe(false)
  })

  test('resolveCausalSessionReentry propagates errors, prefers sessionFills, canonicalizes, and fails closed', () => {
    const propagated = resolveCausalSessionReentry({
      sessionDate: '2026-12-23',
      cutoffAt: '2026-12-23T17:00:00.000Z',
      sessionClosedRoundTripsError: { _tag: 'SessionReentryError', message: 'cross-zero failure' },
      sessionClosedRoundTrips: [],
    })
    expect(Result.isFailure(propagated)).toBe(true)

    const fills: readonly Fill[] = [
      makeFill({
        fillId: 's-1',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '500000000',
        occurredAt: '2026-12-23T15:00:00.000Z',
      }),
      makeFill({
        fillId: 's-2',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        shares: '10',
        priceMicros: '501000000',
        occurredAt: '2026-12-23T16:00:00.000Z',
      }),
      makeFill({
        fillId: 's-3',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '130000000',
        occurredAt: '2026-12-23T17:00:00.000Z',
      }),
      makeFill({
        fillId: 's-4',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        shares: '10',
        priceMicros: '129000000',
        occurredAt: '2026-12-23T17:05:00.000Z',
      }),
    ]
    const fromFills = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-23',
        cutoffAt: '2026-12-23T17:00:00.000Z',
        sessionFills: fills,
        sessionClosedRoundTrips: [
          { symbol: 'NVDA', side: 'LONG', netPnlMicros: '-999', closedAt: '2026-12-23T15:30:00.000Z' },
        ],
      }),
    )
    expect(fromFills.sessionClosedRoundTrips).toEqual([
      // 10 sh QQQ @ $500 -> $501 on 2026-12-23: gross 10_000_000 minus modeled SEC 110_000 + CAT 10_000 = 9_880_000.
      { symbol: 'QQQ', side: 'LONG', netPnlMicros: '9880000', closedAt: '2026-12-23T16:00:00.000Z' },
    ])

    const unsorted = [
      { symbol: 'QQQ', side: 'LONG' as const, netPnlMicros: '100', closedAt: '2026-12-23T16:00:00.000Z' },
      { symbol: 'NVDA', side: 'LONG' as const, netPnlMicros: '200', closedAt: '2026-12-23T16:05:00.000Z' },
    ]
    const canonical = canonicalizeSessionClosedRoundTrips(unsorted)
    expect(Schema.is(SessionClosedRoundTripsSchema)(unsorted)).toBe(false)
    expect(Schema.is(SessionClosedRoundTripsSchema)(canonical)).toBe(true)

    expect(
      Result.isSuccess(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: unsorted,
        }),
      ),
    ).toBe(true)

    // Out-of-session close fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: [
            { symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedAt: '2026-12-22T16:00:00.000Z' },
          ],
        }),
      ),
    ).toBe(true)

    // Equal/future close fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: [
            { symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedAt: '2026-12-23T17:00:00.000Z' },
          ],
        }),
      ),
    ).toBe(true)

    // Missing causal timestamp fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100' }],
        }),
      ),
    ).toBe(true)

    // Invalid PnL fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: [
            { symbol: 'NVDA', side: 'LONG', netPnlMicros: 'bad', closedAt: '2026-12-23T16:00:00.000Z' },
          ],
        }),
      ),
    ).toBe(true)

    // Minute-based cutoff admits closedMinute <= cutoffMinute and rejects > cutoffMinute.
    expect(
      Result.isSuccess(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedMinute: 90 }],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-23',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedMinute: 91 }],
        }),
      ),
    ).toBe(true)
  })

  test('blocks reentry when zero-fee LONG or SHORT gross win becomes a net loss after production trading fees', () => {
    // 100 sh NVDA @ $100.000 -> $100.001 on 2026-12-29 (Q4 TAF pause):
    // gross +$0.10 (+100_000 micros), modeled SEC $0.21 + CAT $0.01 = $0.22 (220_000 micros), net -$0.12.
    for (const side of ['LONG', 'SHORT'] as const) {
      const openSide = side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
      const closeSide = side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
      const fills: readonly Fill[] = [
        makeFill({
          fillId: `gross-win-${side}-open`,
          side: openSide,
          shares: '100',
          priceMicros: side === 'LONG' ? '100000000' : '100001000',
          occurredAt: '2026-12-29T15:00:00.000Z',
        }),
        makeFill({
          fillId: `gross-win-${side}-close`,
          side: closeSide,
          shares: '100',
          priceMicros: side === 'LONG' ? '100001000' : '100000000',
          occurredAt: '2026-12-29T15:10:00.000Z',
        }),
      ]
      const trips = Result.getOrThrow(
        deriveSessionClosedRoundTrips({ fills, sessionDate: '2026-12-29', asOf: '2026-12-29T15:15:00.000Z' }),
      )
      expect(trips).toEqual([
        {
          symbol: 'NVDA',
          side,
          netPnlMicros: '-120000',
          closedAt: '2026-12-29T15:10:00.000Z',
        },
      ])
      expect(
        evaluateSessionReentryGate({
          symbol: 'NVDA',
          side,
          evaluatedAt: '2026-12-29T15:15:00.000Z',
          closedRoundTrips: trips,
        }),
      ).toMatchObject({
        admitted: false,
        reason: 'PRIOR_CLOSE_NON_POSITIVE',
        lastClosedNetPnlMicros: '-120000',
      })
    }

    // Exact break-even after fees (gross +$0.22 vs modeled $0.22) is blocked; +$0.23 is admitted.
    const breakEvenFills: readonly Fill[] = [
      makeFill({
        fillId: 'be-open',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'be-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100002200',
        occurredAt: '2026-12-29T15:10:00.000Z',
      }),
    ]
    const beTrips = Result.getOrThrow(
      deriveSessionClosedRoundTrips({ fills: breakEvenFills, sessionDate: '2026-12-29' }),
    )
    expect(beTrips[0]?.netPnlMicros).toBe('0')
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-12-29T15:15:00.000Z',
        closedRoundTrips: beTrips,
      }),
    ).toMatchObject({ admitted: false, reason: 'PRIOR_CLOSE_NON_POSITIVE' })

    const netWinFills: readonly Fill[] = [
      breakEvenFills[0]!,
      makeFill({
        fillId: 'win-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100002300',
        occurredAt: '2026-12-29T15:10:00.000Z',
      }),
    ]
    const winTrips = Result.getOrThrow(deriveSessionClosedRoundTrips({ fills: netWinFills, sessionDate: '2026-12-29' }))
    expect(winTrips[0]?.netPnlMicros).toBe('10000')
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: '2026-12-29T15:15:00.000Z',
        closedRoundTrips: winTrips,
      }),
    ).toMatchObject({ admitted: true, reason: null, lastClosedNetPnlMicros: '10000' })
  })

  test('aggregates same-order partial fills for per-order TAF cap and respects effective-dated schedules', () => {
    // 60,000 sh sell split across two 30,000 sh partial fills sharing brokerOrderId on 2026-07-30:
    // gross +$600, SEC $123.62, TAF capped once at $9.79 (not 2 x $5.85 = $11.70), CAT $0.36 -> total $133.77.
    const partialCappedFills: readonly Fill[] = [
      makeFill({
        fillId: 'cap-open-1',
        orderId: 'ord-open',
        side: OrderSide.Buy,
        shares: '25000',
        priceMicros: '100000000',
        occurredAt: '2026-07-30T14:00:00.000Z',
      }),
      makeFill({
        fillId: 'cap-open-2',
        orderId: 'ord-open',
        side: OrderSide.Buy,
        shares: '35000',
        priceMicros: '100000000',
        occurredAt: '2026-07-30T14:00:01.000Z',
      }),
      makeFill({
        fillId: 'cap-close-1',
        orderId: 'ord-close-shared',
        side: OrderSide.Sell,
        shares: '30000',
        priceMicros: '100010000',
        occurredAt: '2026-07-30T14:10:00.000Z',
      }),
      makeFill({
        fillId: 'cap-close-2',
        orderId: 'ord-close-shared',
        side: OrderSide.Sell,
        shares: '30000',
        priceMicros: '100010000',
        occurredAt: '2026-07-30T14:10:01.000Z',
      }),
    ]
    const cappedTrips = Result.getOrThrow(
      deriveSessionClosedRoundTrips({ fills: partialCappedFills, sessionDate: '2026-07-30' }),
    )
    expect(cappedTrips).toEqual([
      {
        symbol: 'NVDA',
        side: 'LONG',
        netPnlMicros: '466230000',
        closedAt: '2026-07-30T14:10:01.000Z',
      },
    ])

    // Effective-dated TAF schedule: active on 2026-07-30 and 2027-01-04, paused on 2026-12-29.
    for (const [sessionDate, expectedNet] of [
      ['2026-07-30', '260000'],
      ['2026-12-29', '280000'],
      ['2027-01-04', '260000'],
    ] as const) {
      const fills: readonly Fill[] = [
        makeFill({
          fillId: `date-${sessionDate}-open`,
          side: OrderSide.Buy,
          shares: '100',
          priceMicros: '100000000',
          occurredAt: `${sessionDate}T15:00:00.000Z`,
        }),
        makeFill({
          fillId: `date-${sessionDate}-close`,
          side: OrderSide.Sell,
          shares: '100',
          priceMicros: '100005000',
          occurredAt: `${sessionDate}T15:10:00.000Z`,
        }),
      ]
      const trips = Result.getOrThrow(deriveSessionClosedRoundTrips({ fills, sessionDate }))
      expect(trips[0]?.netPnlMicros).toBe(expectedNet)
    }
  })

  test('reuses a complete frozen projection only while its account, session and precise cutoff still agree', () => {
    const sessionDate = '2026-12-29'
    const buy = makeFill({
      fillId: 'buy',
      side: OrderSide.Buy,
      shares: '10',
      priceMicros: '100000000',
      occurredAt: '2026-12-29T14:31:00.000Z',
    })
    const sell = {
      ...buy,
      fillId: 'sell',
      brokerOrderId: 'sell',
      side: OrderSide.Sell,
      occurredAt: '2026-12-29T14:32:00.000Z',
      priceAtoms: '100100000000',
    }
    const asOf = '2026-12-29T14:32:00.000000002Z'
    const rows = [
      { fill: sell, sourceTimestamp: asOf, availableAt: sell.occurredAt },
      { fill: buy, sourceTimestamp: '2026-12-29T14:31:00.000000001Z', availableAt: buy.occurredAt },
    ]
    const fills = projectSessionFills(rows)
    const cut = { fills, sessionDate, accountId: buy.accountId, asOf, asOfInclusive: true }
    const later = '2026-12-29T14:32:00.000000003Z'
    const extract = (input: typeof cut) => Result.getOrThrow(extractSessionReentryFills(input))
    expect(extract({ ...cut, asOfInclusive: false }).sessionFills.map((f) => f.fillId)).toEqual(['buy'])
    const complete = extract(cut)
    expect(complete.sessionFills.map((f) => f.fillId)).toEqual(['buy', 'sell'])
    expect(complete.sessionFills[1]!.occurredAt).toBe(asOf)
    expect(sell.occurredAt).toBe('2026-12-29T14:32:00.000Z')
    for (const source of [fills, ...fills, complete, complete.sessionFills, complete.sessionPriorFills])
      expect(Object.isFrozen(source)).toBe(true)
    expect(extract({ ...cut, asOf: later })).toBe(complete)
    expect(extract({ ...cut, asOfInclusive: false }).sessionFills).toHaveLength(1)
    expect(extract({ ...cut, accountId: 'other' }).sessionFills).toHaveLength(0)
    expect(Result.isFailure(extractSessionReentryFills({ ...cut, asOf: 'invalid' }))).toBe(true)
    expect(extract({ ...cut, sessionDate: '2026-12-30', asOf: '2026-12-30T14:00:00Z' }).sessionPriorFills).toHaveLength(
      2,
    )
    const source = { ...complete, sessionDate, accountId: buy.accountId, cutoffAt: later }
    const read = () => Result.getOrThrow(resolveCausalSessionReentry(source))
    const original = read()
    expect(BigInt(original.sessionClosedRoundTrips[0]!.netPnlMicros)).toBeGreaterThan(0n)
    expect(Result.getOrThrow(resolveCausalSessionReentry({ ...source, cutoffAt: asOf }))).toEqual({
      sessionClosedRoundTrips: [],
      sessionIncompleteSymbols: ['NVDA'],
    })
    const brokerOrders = [{ ...sell, filledQuantityAtoms: '11000000000' }]
    expect(
      Result.getOrThrow(resolveCausalSessionReentry({ ...source, brokerOrders })).sessionIncompleteSymbols,
    ).toEqual(['NVDA'])
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({ ...source, expectedPositions: [{ symbol: 'NVDA', quantityAtoms: '1' }] }),
      ),
    ).toBe(true)
    const sessionEquityFees = [
      {
        accountId: buy.accountId,
        activityId: 'debit',
        date: sessionDate,
        availableAt: asOf,
        netAmountMicros: '-1500000',
      },
    ]
    const revised = Result.getOrThrow(resolveCausalSessionReentry({ ...source, sessionEquityFees }))
    expect(revised.sessionClosedRoundTrips[0]!.netPnlMicros).toBe('-500000')
    sell.priceAtoms = '99000000000'
    const replacement = extract({ ...cut, fills: projectSessionFills(rows) })
    const corrected = Result.getOrThrow(resolveCausalSessionReentry({ ...source, ...replacement }))
    expect(BigInt(corrected.sessionClosedRoundTrips[0]!.netPnlMicros)).toBeLessThan(0n)
    expect(read()).toEqual(original)
  })

  test('keeps carry fills paired with their session and never reuses a partial cut', () => {
    const sessionDate = '2026-12-29'
    const buy = makeFill({
      fillId: 'carry',
      side: OrderSide.Buy,
      shares: '10',
      priceMicros: '100000000',
      occurredAt: '2026-12-28T20:59:00.000Z',
    })
    const sell = {
      ...buy,
      fillId: 'close',
      brokerOrderId: 'sell',
      side: OrderSide.Sell,
      occurredAt: '2026-12-29T14:31:00.000Z',
      priceAtoms: '100100000000',
    }
    const asOf = '2026-12-29T14:32:00.000Z'
    const fills = projectSessionFills([
      { fill: buy, sourceTimestamp: buy.occurredAt, availableAt: buy.occurredAt },
      { fill: sell, sourceTimestamp: sell.occurredAt, availableAt: asOf },
    ])
    const cut = { fills, sessionDate, accountId: buy.accountId, asOf }
    const before = '2026-12-29T14:31:59.999999999Z'
    expect(Result.getOrThrow(extractSessionReentryFills({ ...cut, asOf: before })).sessionFills).toHaveLength(0)
    const complete = Result.getOrThrow(extractSessionReentryFills(cut))
    expect(complete.sessionFills).toHaveLength(1)
    expect(complete.sessionPriorFills).toHaveLength(1)
    const source = { ...complete, sessionDate, accountId: buy.accountId, cutoffAt: asOf }
    expect(Result.getOrThrow(resolveCausalSessionReentry(source)).sessionClosedRoundTrips).toHaveLength(1)
    for (const alternate of [
      { ...source, cutoffAt: before },
      { ...source, sessionPriorFills: [] },
      { ...source, sessionFills: [] },
    ]) {
      expect(Result.getOrThrow(resolveCausalSessionReentry(alternate))).toEqual({
        sessionClosedRoundTrips: [],
        sessionIncompleteSymbols: ['NVDA'],
      })
    }
    expect(Result.isFailure(resolveCausalSessionReentry({ ...source, sessionPriorFills: [buy, buy] }))).toBe(true)
    expect(Result.getOrThrow(resolveCausalSessionReentry({ ...source, accountId: 'other' }))).toEqual({
      sessionClosedRoundTrips: [],
      sessionIncompleteSymbols: [],
    })
  })

  test('underfilled, missing, and stale evidence close only the affected symbol, including balanced omissions', () => {
    const sessionDate = '2026-12-29'
    const cutoffAt = '2026-12-29T15:15:00.000Z'
    const open = makeFill({
      fillId: 'buy',
      symbol: 'QQQ',
      side: OrderSide.Buy,
      shares: '100',
      priceMicros: '100000000',
      occurredAt: '2026-12-29T15:00:00.000Z',
    })
    const close = makeFill({
      fillId: 'sell',
      symbol: 'QQQ',
      side: OrderSide.Sell,
      shares: '100',
      priceMicros: '100010000',
      occurredAt: '2026-12-29T15:01:00.000Z',
    })
    const brokerOrders = [open, close].map((fill) => ({
      brokerOrderId: fill.brokerOrderId,
      symbol: fill.symbol,
      side: fill.side,
      accountId: fill.accountId,
      filledQuantityAtoms: fill.quantityAtoms,
      status: OrderStatus.Filled,
    }))
    const resolve = (sessionFills: readonly Fill[]) =>
      Result.getOrThrow(
        resolveCausalSessionReentry({
          accountId: open.accountId,
          sessionDate,
          cutoffAt,
          brokerOrders,
          sessionFills,
        }),
      )
    expect(resolve([]).sessionIncompleteSymbols).toEqual(['QQQ'])
    const omitted = resolve([open, close].map((fill) => ({ ...fill, quantityAtoms: '50000000000' })))
    expect(omitted.sessionIncompleteSymbols).toEqual(['QQQ'])
    expect(resolve([close, open]).sessionIncompleteSymbols).toEqual([])
    expect(resolve([{ ...open, symbol: 'SMH' }, close]).sessionIncompleteSymbols).toEqual(['QQQ', 'SMH'])
    const prior = [open, close].map((fill) => ({ ...fill, occurredAt: fill.occurredAt.replace('12-29', '12-28') }))
    const rollover = Result.getOrThrow(
      extractSessionReentryFills({ fills: prior, sessionDate, accountId: open.accountId, asOf: cutoffAt }),
    )
    const next = Result.getOrThrow(
      resolveCausalSessionReentry({ sessionDate, cutoffAt, accountId: open.accountId, brokerOrders, ...rollover }),
    )
    expect(next).toEqual({ sessionClosedRoundTrips: [], sessionIncompleteSymbols: [] })
  })

  test('settled prior activity cannot gate a new equity session or pay the carried trade’s fees', () => {
    const sessionDate = '2026-12-29'
    const cutoffAt = '2026-12-29T15:10:00.000Z'
    const execution = (symbol: string, fillId: string, side: OrderSide, priceMicros: string, occurredAt: string) =>
      makeFill({ symbol, fillId, side, shares: '100', priceMicros, occurredAt })
    const buy = execution('SMH', 'carry', OrderSide.Buy, '100000000', '2026-12-28T20:59:00.000Z')
    const close = execution('SMH', 'today', OrderSide.Sell, '100010000', '2026-12-29T15:01:00.000Z')
    const sessionEquityFees = [
      {
        accountId: buy.accountId,
        activityId: 'prior-fee',
        date: '2026-12-28',
        netAmountMicros: '-2200000',
        availableAt: '2026-12-29T12:00:00.000Z',
      },
    ]
    const prior = [
      execution('QQQ', 'prior-open', OrderSide.Buy, '1001000000', '2026-12-28T14:30:00.000Z'),
      execution('QQQ', 'prior-close', OrderSide.Sell, '1000000000', '2026-12-28T14:31:00.000Z'),
    ]
    const source = {
      sessionDate,
      cutoffAt,
      accountId: buy.accountId,
      sessionEquityFees,
      sessionFills: [close],
      sessionPriorFills: [...prior, buy],
      expectedPositions: [],
      requireCompletePositionCoverage: true,
    }
    const current = Result.getOrThrow(resolveCausalSessionReentry(source))
    expect(current.sessionIncompleteSymbols).toEqual([])
    expect(current.sessionClosedRoundTrips).toHaveLength(1)
    expect(current.sessionClosedRoundTrips[0]?.symbol).toBe('SMH')
    expect(BigInt(current.sessionClosedRoundTrips[0]!.netPnlMicros)).toBeGreaterThan(0n)

    // Yesterday's tied executions prove flat before the carry, but not if they share its instant.
    const tied = prior.map((fill) => ({ ...fill, symbol: buy.symbol, occurredAt: prior[0]!.occurredAt }))
    expect(Result.getOrThrow(resolveCausalSessionReentry({ ...source, sessionPriorFills: [...tied, buy] }))).toEqual(
      current,
    )
    const ambiguousCarry = resolveCausalSessionReentry({
      ...source,
      sessionPriorFills: [...tied, { ...buy, fillId: 'z-carry', occurredAt: tied[0]!.occurredAt }],
    })
    expect(Result.isFailure(ambiguousCarry)).toBe(true)
    if (Result.isFailure(ambiguousCarry)) expect(ambiguousCarry.failure.message).toContain('Ambiguous same-instant')

    // Older crypto inventory settled through a coin debit, not a SELL execution.
    const coin = {
      ...buy,
      fillId: 'old-coin',
      brokerOrderId: 'old-coin-order',
      symbol: 'BTC/USD',
      quantityAtoms: '100',
      occurredAt: '2026-10-19T15:00:00.000Z',
    }
    expect(
      Result.getOrThrow(
        resolveCausalSessionReentry({
          ...source,
          sessionPriorFills: [...source.sessionPriorFills, coin],
          brokerOrders: [
            {
              brokerOrderId: coin.brokerOrderId,
              symbol: coin.symbol,
              side: coin.side,
              filledQuantityAtoms: coin.quantityAtoms,
              status: OrderStatus.Filled,
            },
          ],
        }),
      ),
    ).toEqual(current)
    const beforeSchedule = prior.map((fill) => ({
      ...fill,
      occurredAt: fill.occurredAt.replace('12-28', '06-22'),
      fillId: 'old-' + fill.fillId,
      brokerOrderId: 'old-' + fill.brokerOrderId,
    }))
    expect(
      Result.getOrThrow(
        resolveCausalSessionReentry({
          ...source,
          sessionPriorFills: [...source.sessionPriorFills, ...beforeSchedule],
          sessionEquityFees: [
            ...sessionEquityFees,
            { ...sessionEquityFees[0]!, activityId: 'archived', date: '2026-06-22' },
          ],
        }),
      ),
    ).toEqual(current)
  })

  test('late observed fills and dated USD fees only change the affected trade at a causal cut', () => {
    const open = makeFill({
      fillId: 'open',
      side: OrderSide.Buy,
      shares: '100',
      priceMicros: '100000000',
      occurredAt: '2026-12-29T15:00:00.000Z',
    })
    const close = {
      ...makeFill({
        fillId: 'close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100010000',
        occurredAt: '2026-12-29T15:01:00.000Z',
      }),
      availableAt: '2026-12-29T15:02:00.000Z',
    }
    const fee = {
      accountId: open.accountId,
      date: '2026-12-29',
      activityId: '1',
      netAmountMicros: '-1000000',
      availableAt: '2026-12-29T15:03:00.000Z',
    }
    const source = {
      sessionDate: fee.date,
      accountId: open.accountId,
      sessionFills: [close, open, { ...open, accountId: 'foreign' }],
      sessionEquityFees: [fee, { ...fee, accountId: 'foreign' }, { ...fee, activityId: 'prior', date: '2026-12-28' }],
    }
    const at = (cutoffAt: string) => Result.getOrThrow(resolveCausalSessionReentry({ ...source, cutoffAt }))
    expect(at('2026-12-29T15:01:59.999Z')).toEqual({ sessionClosedRoundTrips: [], sessionIncompleteSymbols: ['NVDA'] })
    expect(at(close.availableAt).sessionClosedRoundTrips[0]?.netPnlMicros).toBe('780000')
    expect(at(fee.availableAt).sessionClosedRoundTrips[0]?.netPnlMicros).toBe('0')
    const repeated = resolveCausalSessionReentry({
      ...source,
      cutoffAt: fee.availableAt,
      sessionEquityFees: [fee, fee],
    })
    expect(Result.isFailure(repeated)).toBe(true)
    const buyFee = Result.getOrThrow(
      resolveCausalSessionReentry({
        ...source,
        cutoffAt: close.availableAt,
        sessionFills: [{ ...open, feeMicros: '800000' }, close],
      }),
    )
    expect(BigInt(buyFee.sessionClosedRoundTrips[0]!.netPnlMicros)).toBeLessThan(0n)
  })

  test('unattributed session fees cannot certify a marginal win or block an unrelated proved win', () => {
    const pair = (symbol: string, priceMicros: string) => [
      makeFill({
        fillId: symbol + '-open',
        symbol,
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: symbol + '-close',
        symbol,
        side: OrderSide.Sell,
        shares: '100',
        priceMicros,
        occurredAt: '2026-12-29T15:01:00.000Z',
      }),
    ]
    const sessionFills = [...pair('SMH', '100010000'), ...pair('QQQ', '101000000')]
    const source = {
      sessionFills,
      sessionDate: '2026-12-29',
      accountId: 'paper-account-1',
      cutoffAt: '2026-12-29T15:02:00.000Z',
    }
    const fee = {
      accountId: source.accountId,
      date: source.sessionDate,
      activityId: 'fee',
      netAmountMicros: '-2000000',
      availableAt: source.cutoffAt,
    }
    const before = Result.getOrThrow(resolveCausalSessionReentry(source))
    const after = Result.getOrThrow(resolveCausalSessionReentry({ ...source, sessionEquityFees: [fee] }))
    expect(after.sessionClosedRoundTrips).toEqual(before.sessionClosedRoundTrips)
    expect(after.sessionIncompleteSymbols).toEqual(['SMH'])
    const covered = Result.getOrThrow(
      resolveCausalSessionReentry({ ...source, sessionEquityFees: [{ ...fee, netAmountMicros: '-430000' }] }),
    )
    expect(covered).toEqual(before)
  })

  test('does not double-charge explicit fees, enforces modeled floor, and fails closed on missing/unsupported fee evidence', () => {
    // Explicit fee >= modeled fee (500_000 > 220_000): deduct 500_000 once, not 720_000.
    const explicitHigh: readonly Fill[] = [
      makeFill({
        fillId: 'eh-open',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        feeMicros: '200000',
        occurredAt: '2026-12-29T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'eh-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100010000',
        feeMicros: '300000',
        occurredAt: '2026-12-29T15:10:00.000Z',
      }),
    ]
    expect(
      Result.getOrThrow(deriveSessionClosedRoundTrips({ fills: explicitHigh, sessionDate: '2026-12-29' }))[0]
        ?.netPnlMicros,
    ).toBe('500000')

    // Partial/understated explicit fee (10_000 < 220_000): floor at modeled 220_000.
    const explicitLow: readonly Fill[] = [
      explicitHigh[0]!,
      makeFill({
        fillId: 'el-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100001000',
        feeMicros: '10000',
        occurredAt: '2026-12-29T15:10:00.000Z',
      }),
    ]
    const lowAdjusted = Result.getOrThrow(
      deriveSessionClosedRoundTrips({
        fills: [
          makeFill({
            fillId: 'el-open-0',
            side: OrderSide.Buy,
            shares: '100',
            priceMicros: '100000000',
            feeMicros: '0',
            occurredAt: '2026-12-29T15:00:00.000Z',
          }),
          explicitLow[1]!,
        ],
        sessionDate: '2026-12-29',
      }),
    )
    expect(lowAdjusted[0]?.netPnlMicros).toBe('-120000')

    // Unsupported equity fee date fails closed.
    const unsupportedFills: readonly Fill[] = [
      makeFill({
        fillId: 'u-open',
        side: OrderSide.Buy,
        shares: '100',
        priceMicros: '100000000',
        occurredAt: '2029-01-04T15:00:00.000Z',
      }),
      makeFill({
        fillId: 'u-close',
        side: OrderSide.Sell,
        shares: '100',
        priceMicros: '100010000',
        occurredAt: '2029-01-04T15:10:00.000Z',
      }),
    ]
    expect(
      Result.isFailure(deriveSessionClosedRoundTrips({ fills: unsupportedFills, sessionDate: '2029-01-04' })),
    ).toBe(true)

    // Zeroed fee model with zero-fee fills fails closed (missing fees cannot imply a win).
    const zeroFeeModel = {
      fees: {
        ...intradayExecutionModel.fees,
        commissionBps: 0,
        secSellBps: 0,
        tafSellPerShareMicros: '0',
        catPerShareMicros: '0',
      },
    }
    expect(
      Result.isFailure(
        deriveSessionClosedRoundTrips({
          fills: explicitHigh.map((fill) => ({ ...fill, feeMicros: '0' })),
          sessionDate: '2026-12-29',
          feeModel: zeroFeeModel,
        }),
      ),
    ).toBe(true)

    // Missing brokerOrderId fails closed.
    expect(
      Result.isFailure(
        deriveSessionClosedRoundTrips({
          fills: [
            { ...explicitHigh[0]!, feeMicros: '0', brokerOrderId: '   ' },
            { ...explicitHigh[1]!, feeMicros: '0' },
          ],
          sessionDate: '2026-12-29',
        }),
      ),
    ).toBe(true)
  })

  test('fails closed on mixed accounts without accountId, cross-day asOf, and invalid UTC timestamps', () => {
    const ownOpen = makeFill({
      fillId: 'iso-own-open',
      side: OrderSide.Buy,
      shares: '10',
      priceMicros: '100000000',
      occurredAt: '2026-12-29T15:00:00.000Z',
    })
    const ownClose = makeFill({
      fillId: 'iso-own-close',
      side: OrderSide.Sell,
      shares: '10',
      priceMicros: '100500000',
      occurredAt: '2026-12-29T15:10:00.000Z',
    })
    const foreignLossOpen: Fill = {
      ...makeFill({
        fillId: 'iso-foreign-open',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T15:01:00.000Z',
      }),
      accountId: 'paper-account-2',
    }
    const foreignLossClose: Fill = {
      ...makeFill({
        fillId: 'iso-foreign-close',
        side: OrderSide.Sell,
        shares: '10',
        priceMicros: '95000000',
        occurredAt: '2026-12-29T15:11:00.000Z',
      }),
      accountId: 'paper-account-2',
    }

    // Omitting accountId with mixed-account fills on sessionDate must fail closed.
    const mixedNoAccount = deriveSessionClosedRoundTrips({
      fills: [ownOpen, ownClose, foreignLossOpen, foreignLossClose],
      sessionDate: '2026-12-29',
    })
    expect(Result.isFailure(mixedNoAccount)).toBe(true)
    if (Result.isFailure(mixedNoAccount)) {
      expect(mixedNoAccount.failure.message).toContain('Mixed accountIds')
    }

    // asOf on a different ET trading date than sessionDate must fail closed.
    expect(
      Result.isFailure(
        deriveSessionClosedRoundTrips({
          fills: [ownOpen, ownClose],
          sessionDate: '2026-12-29',
          asOf: '2026-12-30T15:00:00.000Z',
        }),
      ),
    ).toBe(true)

    // Non-UTC / malformed timestamps must return Result.fail (never throw RangeError).
    expect(
      Result.isFailure(
        deriveSessionClosedRoundTrips({
          fills: [{ ...ownOpen, occurredAt: '2026-12-29T10:00:00-05:00' }, ownClose],
          sessionDate: '2026-12-29',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        deriveSessionClosedRoundTrips({
          fills: [ownOpen, ownClose],
          sessionDate: '2026-12-29',
          asOf: 'not-a-timestamp',
        }),
      ),
    ).toBe(true)
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: 'not-a-timestamp',
        closedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedAt: '2026-12-29T15:10:00.000Z' }],
      }),
    ).toMatchObject({ admitted: false, reason: 'INVALID_REENTRY_INPUT' })
  })

  test('isolates ET trading day across UTC midnight boundaries', () => {
    // 2026-12-29T04:30:00Z is 2026-12-28 23:30 EST (prior session).
    // 2026-12-30T00:30:00Z is 2026-12-29 19:30 EST (same session 2026-12-29).
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'prev-et-open',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T04:00:00.000Z',
      }),
      makeFill({
        fillId: 'prev-et-close',
        side: OrderSide.Sell,
        shares: '10',
        priceMicros: '90000000',
        occurredAt: '2026-12-29T04:30:00.000Z',
      }),
      makeFill({
        fillId: 'cur-et-open',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '100000000',
        occurredAt: '2026-12-29T20:00:00.000Z',
      }),
      makeFill({
        fillId: 'cur-et-close',
        side: OrderSide.Sell,
        shares: '10',
        priceMicros: '101000000',
        occurredAt: '2026-12-30T00:30:00.000Z',
      }),
    ]
    const trips = Result.getOrThrow(
      deriveSessionClosedRoundTrips({ fills, sessionDate: '2026-12-29', asOf: '2026-12-30T01:00:00.000Z' }),
    )
    expect(trips).toHaveLength(1)
    expect(trips[0]?.closedAt).toBe('2026-12-30T00:30:00.000Z')
    expect(BigInt(trips[0]!.netPnlMicros) > 0n).toBe(true)
  })

  test('fails closed on ambiguous same-instant opposite-side fills and handles same-instant partials', () => {
    const ambiguous = deriveSessionClosedRoundTrips({
      fills: [
        makeFill({
          fillId: 'a-sell',
          side: OrderSide.Sell,
          shares: '10',
          priceMicros: '101000000',
          occurredAt: '2026-12-29T15:00:00.000Z',
        }),
        makeFill({
          fillId: 'b-buy',
          side: OrderSide.Buy,
          shares: '10',
          priceMicros: '100000000',
          occurredAt: '2026-12-29T15:00:00.000Z',
        }),
      ],
      sessionDate: '2026-12-29',
    })
    expect(Result.isFailure(ambiguous)).toBe(true)
    if (Result.isFailure(ambiguous)) {
      expect(ambiguous.failure.message).toContain('Ambiguous same-instant opposite-side fills')
    }

    // Same-instant same-side partial fills + partial exit + scale-in before flat close as one round trip.
    const sameInstantPartials = Result.getOrThrow(
      deriveSessionClosedRoundTrips({
        fills: [
          makeFill({
            fillId: 'p-open-1',
            orderId: 'ord-open',
            side: OrderSide.Buy,
            shares: '60',
            priceMicros: '100000000',
            occurredAt: '2026-12-29T15:00:00.000Z',
          }),
          makeFill({
            fillId: 'p-open-2',
            orderId: 'ord-open',
            side: OrderSide.Buy,
            shares: '40',
            priceMicros: '100000000',
            occurredAt: '2026-12-29T15:00:00.000Z',
          }),
          makeFill({
            fillId: 'p-trim',
            orderId: 'ord-trim',
            side: OrderSide.Sell,
            shares: '50',
            priceMicros: '101000000',
            occurredAt: '2026-12-29T15:05:00.000Z',
          }),
          makeFill({
            fillId: 'p-add',
            orderId: 'ord-add',
            side: OrderSide.Buy,
            shares: '20',
            priceMicros: '100500000',
            occurredAt: '2026-12-29T15:06:00.000Z',
          }),
          makeFill({
            fillId: 'p-flat',
            orderId: 'ord-flat',
            side: OrderSide.Sell,
            shares: '70',
            priceMicros: '101000000',
            occurredAt: '2026-12-29T15:10:00.000Z',
          }),
        ],
        sessionDate: '2026-12-29',
        asOf: '2026-12-29T15:15:00.000Z',
      }),
    )
    expect(sameInstantPartials).toHaveLength(1)
    expect(sameInstantPartials[0]?.closedAt).toBe('2026-12-29T15:10:00.000Z')
    // Gross: -10000 + 5050 - 2010 + 7070 = +110.00 -> net positive after ~$0.25 fees.
    expect(BigInt(sameInstantPartials[0]!.netPnlMicros) > 109_000_000n).toBe(true)
  })

  test('fails closed on mixed timestamps vs cutoffs and heterogeneous clocks per symbol', () => {
    // cutoffAt without cutoffMinute + closedMinute-only trip must fail closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T16:00:00.000Z',
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedMinute: 30 }],
        }),
      ),
    ).toBe(true)

    // cutoffMinute without cutoffAt + closedAt-only trip must fail closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [
            { symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedAt: '2026-12-29T15:00:00.000Z' },
          ],
        }),
      ),
    ).toBe(true)

    // Both cutoffs set + trip with valid closedAt < cutoffAt AND future closedMinute > cutoffMinute must fail closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T16:00:00.000Z',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [
            {
              symbol: 'NVDA',
              side: 'LONG',
              netPnlMicros: '100',
              closedAt: '2026-12-29T15:00:00.000Z',
              closedMinute: 91,
            },
          ],
        }),
      ),
    ).toBe(true)

    // Same symbol mixing closedAt-only and closedMinute-only trips must fail closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T16:00:00.000Z',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [
            { symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedAt: '2026-12-29T15:00:00.000Z' },
            { symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedMinute: 45 },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('extracts overnight carry fills and replays losing/winning overnight closes across fee schedules', () => {
    const priorFlatOpen = makeFill({
      fillId: 'pf-open',
      orderId: 'ord-pf-open',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      shares: '10',
      priceMicros: '100000000',
      occurredAt: '2026-09-29T15:00:00.000Z',
    })
    const priorFlatClose = makeFill({
      fillId: 'pf-close',
      orderId: 'ord-pf-close',
      symbol: 'AAPL',
      side: OrderSide.Sell,
      shares: '10',
      priceMicros: '105000000',
      occurredAt: '2026-09-29T19:00:00.000Z',
    })
    const carryOpen = makeFill({
      fillId: 'carry-open',
      orderId: 'ord-carry-open',
      symbol: 'SMH',
      side: OrderSide.Buy,
      shares: '100',
      priceMicros: '250000000',
      occurredAt: '2026-09-30T19:50:00.000Z',
    })
    const carryCloseLoss1 = makeFill({
      fillId: 'carry-close-1',
      orderId: 'ord-carry-close',
      symbol: 'SMH',
      side: OrderSide.Sell,
      shares: '40',
      priceMicros: '249000000',
      occurredAt: '2026-10-01T14:00:00.000Z',
    })
    const carryCloseLoss2 = makeFill({
      fillId: 'carry-close-2',
      orderId: 'ord-carry-close',
      symbol: 'SMH',
      side: OrderSide.Sell,
      shares: '60',
      priceMicros: '248500000',
      occurredAt: '2026-10-01T14:01:00.000Z',
    })
    const { sessionPriorFills: carry, sessionFills: today } = Result.getOrThrow(
      extractSessionReentryFills({
        fills: [priorFlatOpen, priorFlatClose, carryOpen, carryCloseLoss1, carryCloseLoss2],
        sessionDate: '2026-10-01',
        accountId: 'paper-account-1',
        asOf: '2026-10-01T14:05:00.000Z',
      }),
    )
    expect(carry.map((f) => f.fillId)).toEqual(['pf-open', 'pf-close', 'carry-open'])
    expect(today.map((f) => f.fillId)).toEqual(['carry-close-1', 'carry-close-2'])

    // Direct replay and split priorSessionFills replay must agree and apply each leg's dated tariff.
    // Open 2026-09-30: CAT 100*100 = 10_000.
    // Close 2026-10-01 (Q4 TAF pause): sell notional = 40*249 + 60*248.5 = 24_870.00 USD;
    // SEC ceil/half-up @ 0.206bps = 512_322 -> check dated model, CAT 10_000, TAF 0.
    const sameOrderClose = makeFill({
      fillId: 'carry-reopen-buy',
      orderId: 'ord-reopen',
      symbol: 'SMH',
      side: OrderSide.Buy,
      shares: '100',
      priceMicros: '248600000',
      occurredAt: '2026-10-01T14:02:00.000Z',
    })
    const fromCombined = Result.getOrThrow(
      deriveSessionClosedRoundTrips({
        fills: [priorFlatOpen, priorFlatClose, carryOpen, carryCloseLoss1, carryCloseLoss2, sameOrderClose],
        sessionDate: '2026-10-01',
        accountId: 'paper-account-1',
        asOf: '2026-10-01T14:05:00.000Z',
      }),
    )
    const fromSplit = Result.getOrThrow(
      deriveSessionClosedRoundTrips({
        fills: [carryCloseLoss1, carryCloseLoss2, sameOrderClose],
        priorSessionFills: carry,
        sessionDate: '2026-10-01',
        accountId: 'paper-account-1',
        asOf: '2026-10-01T14:05:00.000Z',
      }),
    )
    expect(fromSplit).toEqual(fromCombined)
    expect(fromSplit).toHaveLength(1)
    expect(fromSplit[0]?.symbol).toBe('SMH')
    expect(fromSplit[0]?.side).toBe('LONG')
    expect(fromSplit[0]?.closedAt).toBe('2026-10-01T14:01:00.000Z')
    expect(BigInt(fromSplit[0]!.netPnlMicros) < -130_000_000n).toBe(true)

    const lossGateLong = evaluateSessionReentryGate({
      symbol: 'SMH',
      side: 'LONG',
      evaluatedAt: '2026-10-01T14:05:00.000Z',
      closedRoundTrips: fromSplit,
    })
    expect(lossGateLong).toMatchObject({ admitted: false, reason: 'PRIOR_CLOSE_NON_POSITIVE' })
    const lossGateShort = evaluateSessionReentryGate({
      symbol: 'SMH',
      side: 'SHORT',
      evaluatedAt: '2026-10-01T14:05:00.000Z',
      closedRoundTrips: fromSplit,
    })
    expect(lossGateShort).toMatchObject({ admitted: false, reason: 'PRIOR_CLOSE_NON_POSITIVE' })

    // Overnight winning LONG admits same-side LONG and blocks reverse-side SHORT.
    const winCarryClose = makeFill({
      fillId: 'carry-win-close',
      orderId: 'ord-carry-win-close',
      symbol: 'SMH',
      side: OrderSide.Sell,
      shares: '100',
      priceMicros: '252000000',
      occurredAt: '2026-10-01T14:01:00.000Z',
    })
    const winTrips = Result.getOrThrow(
      deriveSessionClosedRoundTrips({
        fills: [winCarryClose],
        priorSessionFills: carry,
        sessionDate: '2026-10-01',
        accountId: 'paper-account-1',
        asOf: '2026-10-01T14:05:00.000Z',
      }),
    )
    expect(winTrips).toHaveLength(1)
    expect(winTrips[0]?.side).toBe('LONG')
    expect(
      evaluateSessionReentryGate({
        symbol: 'SMH',
        side: 'LONG',
        evaluatedAt: '2026-10-01T14:05:00.000Z',
        closedRoundTrips: winTrips,
      }).admitted,
    ).toBe(true)
    expect(
      evaluateSessionReentryGate({
        symbol: 'SMH',
        side: 'SHORT',
        evaluatedAt: '2026-10-01T14:05:00.000Z',
        closedRoundTrips: winTrips,
      }),
    ).toMatchObject({ admitted: false, reason: 'OPPOSITE_SIDE_REENTRY_BLOCKED' })
  })

  test('fails closed on zero proceeds, stale terminal order status, fill/order mismatch, and position divergence', () => {
    // Sub-micro notional rounding to 0n (missing proceeds).
    const zeroProceedsFill: Fill = {
      schemaVersion: legacyFillSchemaVersion,
      accountId: 'paper-account-1',
      fillId: 'zero-proc-1',
      brokerOrderId: 'ord-zero-proc',
      clientOrderId: 'client-zero-proc',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      quantityAtoms: '1',
      priceAtoms: '1',
      feeMicros: '0',
      occurredAt: '2026-12-29T15:00:00.000Z',
    }
    expect(
      Result.isFailure(deriveSessionClosedRoundTrips({ fills: [zeroProceedsFill], sessionDate: '2026-12-29' })),
    ).toBe(true)

    // Stale terminal status (Filled / PartiallyFilled) with filledQuantityAtoms === '0'.
    expect(hasPositiveFilledBrokerOrders([{ filledQuantityAtoms: '0', status: OrderStatus.Filled }])).toBe(true)
    expect(hasPositiveFilledBrokerOrders([{ filledQuantityAtoms: '0', status: OrderStatus.PartiallyFilled }])).toBe(
      true,
    )
    expect(hasPositiveFilledBrokerOrders([{ filledQuantityAtoms: '0', status: OrderStatus.Canceled }])).toBe(false)
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T15:10:00.000Z',
          sessionFills: [],
          brokerOrders: [{ brokerOrderId: 'ord-stale', filledQuantityAtoms: '0', status: OrderStatus.Filled }],
        }),
      ),
    ).toBe(true)

    // Replayed fill quantity exceeding brokerOrder.filledQuantityAtoms fails closed.
    const open = makeFill({
      fillId: 'mm-1',
      orderId: 'ord-mm',
      side: OrderSide.Buy,
      shares: '10',
      priceMicros: '100000000',
      occurredAt: '2026-12-29T15:00:00.000Z',
    })
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T15:10:00.000Z',
          sessionFills: [open],
          brokerOrders: [
            {
              brokerOrderId: 'ord-mm',
              filledQuantityAtoms: (5n * 1_000_000_000n).toString(),
              status: OrderStatus.Filled,
            },
          ],
        }),
      ),
    ).toBe(true)

    // Unclosed fill with flat expectedPositions (missing closing fill or excluded boundary close) fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T15:10:00.000Z',
          sessionFills: [open],
          expectedPositions: [],
        }),
      ),
    ).toBe(true)

    // Unmatched closing fill without carry open and flat expectedPositions fails closed.
    const orphanClose = makeFill({
      fillId: 'orphan-1',
      orderId: 'ord-orphan',
      side: OrderSide.Sell,
      shares: '10',
      priceMicros: '99000000',
      occurredAt: '2026-12-29T15:05:00.000Z',
    })
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T15:10:00.000Z',
          sessionFills: [orphanClose],
          expectedPositions: [],
        }),
      ),
    ).toBe(true)

    // Multi-partial exit missing the final closing partial fill with flat expectedPositions fails closed.
    const partialClose = makeFill({
      fillId: 'mm-close-1',
      orderId: 'ord-mm-close',
      side: OrderSide.Sell,
      shares: '6',
      priceMicros: '99000000',
      occurredAt: '2026-12-29T15:05:00.000Z',
    })
    expect(
      Result.isFailure(
        resolveCausalSessionReentry({
          sessionDate: '2026-12-29',
          cutoffAt: '2026-12-29T15:10:00.000Z',
          sessionFills: [open, partialClose],
          expectedPositions: [],
        }),
      ),
    ).toBe(true)
  })
})

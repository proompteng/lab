import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { type Fill, OrderSide } from '../execution/contracts'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import {
  SessionClosedRoundTripsSchema,
  canonicalizeSessionClosedRoundTrips,
  defaultSessionReentryPolicy,
  defaultSessionReentryPolicyHash,
  deriveSessionClosedRoundTrips,
  evaluateSessionReentryGate,
  isXenonSessionReentryGateEnabled,
  isXenonSessionReentryGateProtocol,
  resolveCausalSessionClosedRoundTrips,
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
      netPnlMicros: '238250000',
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
      lastClosedNetPnlMicros: '238250000',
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
    expect(afterSecond[1]?.netPnlMicros).toBe('582890000')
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
    expect(trips[0]?.netPnlMicros).toBe('200001')
    expect(trips[1]?.netPnlMicros).toBe('200001')
  })

  test('scopes reentry gate strictly to v59/v60+ Xenon PAPER protocols and fail-closed flag helper', () => {
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v59' })).toBe(true)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v58' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v57' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.v52' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBe(false)
    expect(isXenonSessionReentryGateProtocol(undefined)).toBe(false)

    expect(isXenonSessionReentryGateEnabled(undefined)).toBe(false)
    expect(isXenonSessionReentryGateEnabled(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false }))).toBe(false)
    expect(isXenonSessionReentryGateEnabled(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }))).toBe(false)
    expect(
      isXenonSessionReentryGateEnabled(
        resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false, xenonSessionReentryGate: false }),
      ),
    ).toBe(false)
    expect(
      isXenonSessionReentryGateEnabled(
        resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false, xenonSessionReentryGate: true }),
      ),
    ).toBe(true)
  })

  test('resolveCausalSessionClosedRoundTrips propagates errors, prefers sessionFills, canonicalizes, and fails closed', () => {
    const propagated = resolveCausalSessionClosedRoundTrips({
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
      resolveCausalSessionClosedRoundTrips({
        sessionDate: '2026-12-23',
        cutoffAt: '2026-12-23T17:00:00.000Z',
        sessionFills: fills,
        sessionClosedRoundTrips: [
          { symbol: 'NVDA', side: 'LONG', netPnlMicros: '-999', closedAt: '2026-12-23T15:30:00.000Z' },
        ],
      }),
    )
    expect(fromFills).toEqual([
      { symbol: 'QQQ', side: 'LONG', netPnlMicros: '10000000', closedAt: '2026-12-23T16:00:00.000Z' },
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
        resolveCausalSessionClosedRoundTrips({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: unsorted,
        }),
      ),
    ).toBe(true)

    // Out-of-session close fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionClosedRoundTrips({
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
        resolveCausalSessionClosedRoundTrips({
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
        resolveCausalSessionClosedRoundTrips({
          sessionDate: '2026-12-23',
          cutoffAt: '2026-12-23T17:00:00.000Z',
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100' }],
        }),
      ),
    ).toBe(true)

    // Invalid PnL fails closed.
    expect(
      Result.isFailure(
        resolveCausalSessionClosedRoundTrips({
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
        resolveCausalSessionClosedRoundTrips({
          sessionDate: '2026-12-23',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedMinute: 90 }],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        resolveCausalSessionClosedRoundTrips({
          sessionDate: '2026-12-23',
          cutoffMinute: 90,
          sessionClosedRoundTrips: [{ symbol: 'NVDA', side: 'LONG', netPnlMicros: '100', closedMinute: 91 }],
        }),
      ),
    ).toBe(true)
  })
})

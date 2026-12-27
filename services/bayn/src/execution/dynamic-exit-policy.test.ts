import { describe, expect, test } from 'bun:test'

import { Result } from 'effect'
import fc from 'fast-check'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import {
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  U128_MAX,
  type Order,
} from '../broker/alpaca/model'
import { verifyRatchetedProtectionGroup } from '../broker/alpaca/protection-group'
import { buildAtomicStopReplaceRequest } from '../broker/alpaca/replace-order'
import { canonicalHashV1Result } from '../hash'
import { quantityScale } from '../quantity'
import {
  closeTrail50SessionHoldDynamicExitPolicy,
  closeTrail50SessionHoldDynamicExitPolicyHash,
  evaluateDynamicExitPolicy,
  planDynamicExitAlpacaReplacement,
  unchokedHold45DynamicExitPolicy,
  unchokedHold45DynamicExitPolicyHash,
  unchokedSessionHoldDynamicExitPolicy,
  unchokedSessionHoldDynamicExitPolicyHash,
  type DynamicExitPolicy,
  type DynamicExitSnapshot,
} from './dynamic-exit-policy'

const sides = ['LONG', 'SHORT'] as const
type Side = (typeof sides)[number]
const signOf = (side: Side) => (side === 'LONG' ? 1n : -1n)
const entry = 100_000_000n
const band = 20_000n
const filledAt = '2026-12-11T15:00:00.000Z'
const start = Date.parse(filledAt)
const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString()
const policy: DynamicExitPolicy = {
  maximumHoldingMinutes: 45,
  maximumEvidenceAgeMs: 1_000,
  ratchet: {
    kind: 'R_MULTIPLE',
    tiers: [
      { triggerRMilliples: 750, lockRMilliples: 0 },
      { triggerRMilliples: 1_500, lockRMilliples: 500 },
    ],
  },
  stall: null,
}
const stallFields = { stallThresholdMinutes: 30, minimumProgressRMilliples: 250 }

type SnapshotOptions = {
  readonly entryPrice?: bigint
  readonly initialStop?: bigint
  readonly mfe?: bigint
  readonly market?: bigint
  readonly offset?: bigint
  readonly buffer?: bigint
  readonly minutes?: number
}
const snapshot = (
  side: Side,
  {
    entryPrice = entry,
    initialStop = entryPrice - signOf(side) * 400_000n,
    mfe = 700_000n,
    market = entryPrice + signOf(side) * 800_000n,
    offset = band,
    buffer = 12_000n,
    minutes = 3,
  }: SnapshotOptions = {},
): DynamicExitSnapshot => {
  const asOf = at(minutes)
  return {
    symbol: 'MSFT',
    side,
    asOf,
    feeSlippageBufferMicros: buffer,
    entry: {
      filledAt,
      priceMicros: entryPrice,
      status: OrderStatus.Filled,
      orderedQuantityAtoms: quantityScale,
      filledQuantityAtoms: quantityScale,
    },
    protection: {
      observedAt: asOf,
      openQuantityAtoms: quantityScale,
      stopQuantityAtoms: quantityScale,
      stopFilledQuantityAtoms: 0n,
      stopStatus: OrderStatus.New,
      initialStopPriceMicros: initialStop,
      stopPriceMicros: initialStop,
      stopLimitPriceMicros: initialStop - signOf(side) * offset,
    },
    quote: { symbol: 'MSFT', observedAt: asOf, bidMicros: market, askMicros: market },
    completedBarMfe: { throughAt: asOf, peakPriceMicros: entryPrice + signOf(side) * mfe },
  }
}
const decide = (input: DynamicExitSnapshot, config = policy) =>
  Result.getOrThrow(evaluateDynamicExitPolicy(config, input))
const tightened = (input: DynamicExitSnapshot, config = policy) => {
  const decision = decide(input, config)
  if (decision.kind !== 'RATCHET' && decision.kind !== 'STALL_TIGHTEN') throw new Error(`unexpected ${decision.kind}`)
  return decision
}

describe('dynamic exit policy', () => {
  for (const side of sides) {
    const sign = signOf(side)
    test(`${side} gates 0.75R and 1.5R on completed-bar MFE and preserves the stop-limit offset`, () => {
      expect(decide(snapshot(side, { mfe: 299_999n })).kind).toBe('HOLD')
      expect(tightened(snapshot(side, { mfe: 300_000n }))).toEqual({
        kind: 'RATCHET',
        initialRiskMicros: 400_000n,
        stopPriceMicros: entry + sign * 20_000n,
        stopLimitPriceMicros: entry,
      })
      expect(tightened(snapshot(side, { mfe: 599_999n })).stopPriceMicros).toBe(entry + sign * 20_000n)
      expect(tightened(snapshot(side, { mfe: 600_000n })).stopPriceMicros).toBe(entry + sign * 220_000n)
    })

    test(`${side} compares exact trigger fractions and rounds profit up before the broker tick beyond MAX_SAFE_INTEGER`, () => {
      const base = 9_100_000_000_000_000n
      const entryPrice = base + sign
      const initialStop = base - sign * 400_000n
      const input = { entryPrice, initialStop, buffer: 9_999n }
      expect(tightened(snapshot(side, { ...input, mfe: 600_001n })).stopPriceMicros).toBe(base + sign * 10_000n)
      const atTier = tightened(snapshot(side, { ...input, mfe: 600_002n }))
      expect(atTier.initialRiskMicros).toBe(400_001n)
      // Truncating the 0.5-micro part of the promised profit would leave this a whole tick weaker.
      expect(atTier.stopPriceMicros).toBe(base + sign * 220_000n)
      expect(atTier.stopLimitPriceMicros).toBe(base + sign * 200_000n)
    })

    test(`${side} uses the executable side of the quote and retains the old stop at or inside the cent guard`, () => {
      const stop = entry + sign * 220_000n
      const input = snapshot(side)
      const quoteAt = (market: bigint) => ({
        ...input,
        quote: {
          ...input.quote,
          bidMicros: side === 'LONG' ? market : market - 50_000n,
          askMicros: side === 'LONG' ? market + 50_000n : market,
        },
      })
      for (const relative of [-10_000n, 0n, 9_999n]) {
        expect(decide(quoteAt(stop + sign * relative))).toMatchObject({
          kind: 'RETRACE_EXIT_CHECK',
          reason: 'RATCHET_TOO_CLOSE_TO_MARKET',
        })
        expect(
          Result.getOrThrow(planDynamicExitAlpacaReplacement(policy, quoteAt(stop + sign * relative))),
        ).not.toHaveProperty('request')
      }
      expect(tightened(quoteAt(stop + sign * 10_000n)).stopPriceMicros).toBe(stop)
      expect(decide(quoteAt(input.protection.stopPriceMicros))).toMatchObject({
        kind: 'RETRACE_EXIT_CHECK',
        reason: 'ACTIVE_EXIT_AT_MARKET',
      })
    })

    test(`${side} respects the sealed target and never backs an already tighter stop down to an older tier`, () => {
      const original = snapshot(side)
      const tp = {
        priceMicros: entry + sign * 210_000n,
        quantityAtoms: quantityScale,
        filledQuantityAtoms: 0n,
        status: OrderStatus.New,
      }
      const market = entry + sign * 160_000n
      expect(
        decide({
          ...original,
          protection: { ...original.protection, takeProfit: tp },
          quote: { ...original.quote, askMicros: market, bidMicros: market },
        }),
      ).toMatchObject({ kind: 'HOLD', reason: 'SEALED_TARGET' })
      const input = snapshot(side, { mfe: 300_000n })
      const stopPriceMicros = entry + sign * 350_000n
      expect(
        decide({
          ...input,
          protection: { ...input.protection, stopPriceMicros, stopLimitPriceMicros: stopPriceMicros - sign * band },
        }).kind,
      ).toBe('HOLD')
    })

    test(`${side} distinguishes stall time, exact progress, tighten, and the maximum hold`, () => {
      const decay: DynamicExitPolicy = { ...policy, stall: { ...stallFields, action: 'TIME_DECAY_EXIT' } }
      const tighten: DynamicExitPolicy = {
        ...policy,
        stall: { ...stallFields, action: 'STALL_TIGHTEN', remainingRiskRMilliples: 500 },
      }
      const options = { mfe: 99_999n, market: entry }
      const before = snapshot(side, { ...options, minutes: 29 })
      expect(
        decide(
          {
            ...before,
            asOf: '2026-12-11T15:29:59.999999999Z',
            quote: { ...before.quote, observedAt: '2026-12-11T15:29:59.999999999Z' },
            protection: { ...before.protection, observedAt: '2026-12-11T15:29:59.999999999Z' },
          },
          decay,
        ).kind,
      ).toBe('HOLD')
      const atStall = snapshot(side, { ...options, minutes: 30 })
      expect(decide(atStall, decay)).toMatchObject({ kind: 'TIME_DECAY_EXIT', reason: 'STALL' })
      expect(decide(snapshot(side, { ...options, minutes: 30, mfe: 100_000n }), decay).kind).toBe('HOLD')
      expect(tightened(atStall, tighten)).toMatchObject({
        kind: 'STALL_TIGHTEN',
        stopPriceMicros: entry - sign * 200_000n,
      })
      expect(decide(snapshot(side, { ...options, minutes: 45 }), decay)).toMatchObject({
        kind: 'TIME_DECAY_EXIT',
        reason: 'MAXIMUM_HOLD',
      })
    })
  }

  test('1R delays a 41bp stop relative to BE30 and reaches a 20bp stop sooner', () => {
    const relative: DynamicExitPolicy = {
      ...policy,
      ratchet: { kind: 'R_MULTIPLE', tiers: [{ triggerRMilliples: 1_000, lockRMilliples: 0 }] },
    }
    const fixed: DynamicExitPolicy = { ...policy, ratchet: { kind: 'FIXED_BPS', triggerBps: 30 } }
    const wide = snapshot('LONG', { initialStop: entry - 410_000n, mfe: 305_000n })
    const tight = snapshot('LONG', { initialStop: entry - 200_000n, mfe: 200_000n })
    expect([decide(wide, relative).kind, decide(wide, fixed).kind]).toEqual(['HOLD', 'RATCHET'])
    expect([decide(tight, relative).kind, decide(tight, fixed).kind]).toEqual(['RATCHET', 'HOLD'])
  })

  test('changes tick regimes without altering the absolute offset or emitting an illegal limit', () => {
    const long = { entryPrice: 995_500n, initialStop: 990_000n, mfe: 8_000n, market: 1_030_000n, buffer: 5_400n }
    expect(tightened(snapshot('LONG', { ...long, offset: 10_000n }))).toMatchObject({
      stopPriceMicros: 1_010_000n,
      stopLimitPriceMicros: 1_000_000n,
    })
    expect(decide(snapshot('LONG', { ...long, offset: 200n }))).toMatchObject({
      kind: 'HOLD',
      reason: 'UNREPRESENTABLE_STOP_LIMIT',
    })
    const short = { entryPrice: 995_500n, initialStop: 1_000_000n, mfe: 6_000n, market: 970_000n, offset: 10_000n }
    expect(tightened(snapshot('SHORT', { ...short, buffer: 5_500n }))).toMatchObject({
      stopPriceMicros: 990_000n,
      stopLimitPriceMicros: 1_000_000n,
    })
    expect(decide(snapshot('SHORT', { ...short, buffer: 200n }))).toMatchObject({
      kind: 'HOLD',
      reason: 'UNREPRESENTABLE_STOP_LIMIT',
    })
  })

  test('rejects invalid policy fields and non-monotonic triggers or locks', () => {
    const tiers = (...pairs: readonly (readonly [number, number])[]) => ({
      ...policy,
      ratchet: {
        kind: 'R_MULTIPLE',
        tiers: pairs.map(([triggerRMilliples, lockRMilliples]) => ({ triggerRMilliples, lockRMilliples })),
      },
    })
    for (const invalid of [
      tiers([750, 0], [750, 500]),
      tiers([750, 0], [500, 250]),
      tiers([750, 10], [1_500, 0]),
      tiers([750, 0], [1_500, 0]),
      tiers([750, 750]),
      tiers([750.5, 0]),
      tiers([Number.MAX_SAFE_INTEGER + 1, 0]),
      { ...policy, maximumEvidenceAgeMs: 60_000 },
      { ...policy, stall: { ...stallFields, stallThresholdMinutes: 45, action: 'TIME_DECAY_EXIT' } },
      { ...policy, stall: { ...stallFields, action: 'STALL_TIGHTEN', remainingRiskRMilliples: 1_000 } },
      { ...policy, unused: true },
    ]) {
      expect(evaluateDynamicExitPolicy(invalid, snapshot('LONG'))).toMatchObject({
        failure: { reason: 'INVALID_POLICY' },
      })
    }
  })

  test('fails closed on bad prices, geometry, fill, protection or quotes', () => {
    const a = snapshot('LONG')
    const updateProtection = (patch: Partial<DynamicExitSnapshot['protection']>) => ({
      ...a,
      protection: { ...a.protection, ...patch },
    })
    const cases = [
      [{ ...a, entry: { ...a.entry, priceMicros: Number(a.entry.priceMicros) } }, 'INVALID_SNAPSHOT'],
      [{ ...a, feeSlippageBufferMicros: U128_MAX + 1n }, 'INVALID_SNAPSHOT'],
      [updateProtection({ initialStopPriceMicros: entry }), 'INVALID_GEOMETRY'],
      [updateProtection({ initialStopPriceMicros: entry + 10_000n }), 'INVALID_GEOMETRY'],
      [updateProtection({ stopPriceMicros: entry - 410_000n }), 'INVALID_GEOMETRY'],
      [updateProtection({ stopLimitPriceMicros: a.protection.stopPriceMicros + 10_000n }), 'INVALID_GEOMETRY'],
      [updateProtection({ stopLimitPriceMicros: a.protection.stopLimitPriceMicros + 1n }), 'INVALID_GEOMETRY'],
      [
        updateProtection({
          takeProfit: {
            priceMicros: entry,
            quantityAtoms: quantityScale,
            filledQuantityAtoms: 0n,
            status: OrderStatus.New,
          },
        }),
        'INVALID_GEOMETRY',
      ],
      [{ ...a, entry: { ...a.entry, status: OrderStatus.PartiallyFilled } }, 'AMBIGUOUS_FILL_OR_PROTECTION'],
      [{ ...a, entry: { ...a.entry, filledQuantityAtoms: quantityScale - 1n } }, 'AMBIGUOUS_FILL_OR_PROTECTION'],
      [updateProtection({ openQuantityAtoms: 0n }), 'AMBIGUOUS_FILL_OR_PROTECTION'],
      [updateProtection({ stopQuantityAtoms: quantityScale + 1n }), 'AMBIGUOUS_FILL_OR_PROTECTION'],
      [updateProtection({ stopFilledQuantityAtoms: 1n }), 'AMBIGUOUS_FILL_OR_PROTECTION'],
      [updateProtection({ stopStatus: OrderStatus.PendingReplace }), 'AMBIGUOUS_FILL_OR_PROTECTION'],
      [
        updateProtection({
          takeProfit: {
            priceMicros: entry + 1_000_000n,
            quantityAtoms: quantityScale,
            filledQuantityAtoms: 1n,
            status: OrderStatus.PartiallyFilled,
          },
        }),
        'AMBIGUOUS_FILL_OR_PROTECTION',
      ],
      [{ ...a, quote: { ...a.quote, bidMicros: a.quote.askMicros + 1n } }, 'INVALID_QUOTE'],
      [{ ...a, quote: { ...a.quote, symbol: 'AAPL' } }, 'INVALID_QUOTE'],
    ] as const
    for (const [input, reason] of cases)
      expect(evaluateDynamicExitPolicy(policy, input)).toMatchObject({ failure: { reason } })
  })

  test('uses nanosecond freshness and rejects MFE from an incomplete, stale, missing, or pre-fill bar', () => {
    const a = snapshot('LONG', { minutes: 3 })
    const cases = [
      [{ ...a, asOf: '2026-02-30T15:03:00.000Z' }, 'INVALID_SNAPSHOT'],
      [{ ...a, entry: { ...a.entry, filledAt: at(4) } }, 'STALE_OR_FUTURE_EVIDENCE'],
      [{ ...a, quote: { ...a.quote, observedAt: '2026-12-11T15:03:00.000000001Z' } }, 'STALE_OR_FUTURE_EVIDENCE'],
      [{ ...a, protection: { ...a.protection, observedAt: at(4) } }, 'STALE_OR_FUTURE_EVIDENCE'],
      [
        { ...a, protection: { ...a.protection, observedAt: '2026-12-11T15:02:58.999999999Z' } },
        'STALE_OR_FUTURE_EVIDENCE',
      ],
      [{ ...a, quote: { ...a.quote, observedAt: at(2) } }, 'STALE_OR_FUTURE_EVIDENCE'],
      [{ ...a, quote: { ...a.quote, observedAt: '2026-12-11T15:02:59.999999999Z' } }, 'STALE_OR_FUTURE_EVIDENCE'],
      [
        { ...a, protection: { ...a.protection, observedAt: '2026-12-11T15:02:59.999999999Z' } },
        'STALE_OR_FUTURE_EVIDENCE',
      ],
      [{ ...a, completedBarMfe: null }, 'INVALID_COMPLETED_BAR_MFE'],
      [{ ...a, completedBarMfe: { throughAt: at(2), peakPriceMicros: entry } }, 'INVALID_COMPLETED_BAR_MFE'],
      [{ ...a, completedBarMfe: { throughAt: at(4), peakPriceMicros: entry } }, 'INVALID_COMPLETED_BAR_MFE'],
      [{ ...a, completedBarMfe: { throughAt: at(3), peakPriceMicros: entry - 1n } }, 'INVALID_COMPLETED_BAR_MFE'],
      [
        { ...snapshot('LONG', { minutes: 1 }), entry: { ...a.entry, filledAt: '2026-12-11T15:00:00.000000001Z' } },
        'INVALID_COMPLETED_BAR_MFE',
      ],
    ] as const
    for (const [input, reason] of cases)
      expect(evaluateDynamicExitPolicy(policy, input)).toMatchObject({ failure: { reason } })
    expect(decide({ ...snapshot('LONG', { minutes: 0 }), completedBarMfe: null }).kind).toBe('HOLD')
  })
})

describe('dynamic exit Alpaca adapter', () => {
  for (const side of sides) {
    test(`${side} emits an exact PATCH accepted by the native protection lineage verifier`, () => {
      const sign = signOf(side)
      const entryPrice = 20_000_000_000n
      const target = entryPrice + sign * 2_000_000n
      const a = snapshot(side, { entryPrice })
      const identity = { brokerOrderId: 'old-stop', currentClientOrderId: 'old-client' }
      const input = {
        ...a,
        protection: {
          ...a.protection,
          identity,
          takeProfit: {
            priceMicros: target,
            quantityAtoms: quantityScale,
            filledQuantityAtoms: 0n,
            status: OrderStatus.New,
          },
        },
      }
      const result = Result.getOrThrow(planDynamicExitAlpacaReplacement(policy, input))
      if (!('request' in result)) throw new Error('expected a replacement request')
      const { request } = result
      expect(Result.getOrThrow(planDynamicExitAlpacaReplacement(policy, input))).toEqual(result)
      const { method, path, body } = request
      expect({ method, path, body }).toEqual({
        method: 'PATCH',
        path: '/v2/orders/old-stop',
        body: {
          stop_price: side === 'LONG' ? '20000.22' : '19999.78',
          limit_price: side === 'LONG' ? '20000.2' : '19999.8',
          client_order_id: request.clientOrderId,
        },
      })
      expect(request.requestHash).toBe(Result.getOrThrow(canonicalHashV1Result({ method, path, body })))
      // At this price neither 0 nor 1 bps yields the existing 2-cent band.
      for (const limitSlippageBps of [0, 1]) {
        const lossy = Result.getOrThrow(
          buildAtomicStopReplaceRequest({
            ...identity,
            side: request.positionSide,
            symbol: a.symbol,
            limitSlippageBps,
            currentStopPriceMicros: request.currentStopPriceMicros,
            stopPriceMicros: request.stopPriceMicros,
          }),
        )
        expect(lossy.stopLimitPriceMicros).not.toBe(request.stopLimitPriceMicros)
      }

      const parent: Order = {
        accountId: 'acct',
        assetId: 'asset',
        assetClass: AssetClass.UsEquity,
        symbol: a.symbol,
        orderClass: OrderClass.Bracket,
        side: side === 'LONG' ? OrderSide.Buy : OrderSide.Sell,
        brokerOrderId: 'parent',
        clientOrderId: 'entry-client',
        createdAt: filledAt,
        observedAt: a.asOf,
        quantityAtoms: quantityScale.toString(),
        filledQuantityAtoms: quantityScale.toString(),
        status: OrderStatus.Filled,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        extendedHours: false,
      }
      const child = {
        ...parent,
        side: request.orderSide,
        parentBrokerOrderId: parent.brokerOrderId,
        filledQuantityAtoms: '0',
      }
      const takeProfitLeg: Order = {
        ...child,
        brokerOrderId: 'tp',
        clientOrderId: 'tp-client',
        limitPriceMicros: target.toString(),
        status: OrderStatus.Held,
      }
      const priorStop: Order = {
        ...child,
        brokerOrderId: identity.brokerOrderId,
        clientOrderId: identity.currentClientOrderId,
        orderType: OrderType.StopLimit,
        stopPriceMicros: a.protection.stopPriceMicros.toString(),
        limitPriceMicros: a.protection.stopLimitPriceMicros.toString(),
        status: OrderStatus.Replaced,
        replacedBy: 'new-stop',
      }
      const replacementStop: Order = {
        ...child,
        brokerOrderId: 'new-stop',
        clientOrderId: request.clientOrderId,
        status: OrderStatus.New,
        orderType: OrderType.StopLimit,
        stopPriceMicros: request.stopPriceMicros.toString(),
        limitPriceMicros: request.stopLimitPriceMicros.toString(),
        replaces: priorStop.brokerOrderId,
      }
      const group = Result.getOrThrow(
        verifyRatchetedProtectionGroup(
          { ...parent, legs: [takeProfitLeg, replacementStop] },
          {
            symbol: a.symbol,
            quantityAtoms: quantityScale.toString(),
            protection: {
              _tag: side === 'LONG' ? 'Bracket' : 'EquityShortBracket',
              stopPriceMicros: a.protection.initialStopPriceMicros.toString(),
              stopLimitPriceMicros: a.protection.stopLimitPriceMicros.toString(),
              profitLimitPriceMicros: target.toString(),
            },
          },
          { steps: [{ request, priorStop, replacementStop, takeProfitLeg, priorTakeProfitLeg: takeProfitLeg }] },
        ),
      )
      expect(group.activeStopLeg).toEqual(replacementStop)
      expect(group.profitLeg).toEqual(takeProfitLeg)
      expect(group.activeStopLimitPriceMicros).toBe(result.stopLimitPriceMicros)

      const collision = {
        ...input,
        protection: {
          ...input.protection,
          identity: {
            ...identity,
            existingClientOrderIds: [request.clientOrderId],
          },
        },
      }
      expect(planDynamicExitAlpacaReplacement(policy, collision)).toMatchObject({
        failure: { reason: 'REPLACE_REQUEST_REJECTED' },
      })
      expect(planDynamicExitAlpacaReplacement(policy, a)).toMatchObject({
        failure: { reason: 'REPLACE_REQUEST_REJECTED' },
      })
    })
  }
})

test('property: successive stops and limits only advance on legal ticks with an unchanged band and a safe market gap', () => {
  const steps = fc.array(
    fc.record({ mfe: fc.integer({ min: 1, max: 3_000 }), marketMove: fc.integer({ min: -100, max: 3_500 }) }),
    {
      minLength: 2,
      maxLength: 12,
    },
  )
  fc.assert(
    fc.property(
      fc.constantFrom(...sides),
      fc.oneof(
        fc.bigInt({ min: 850_000n, max: 1_250_000n }),
        fc.bigInt({ min: 9_100_000_000_000_000n, max: 9_100_000_010_000_000n }),
      ),
      fc.bigInt({ min: 30_000n, max: 100_000n }),
      fc.bigInt({ min: 0n, max: 30_000n }),
      steps,
      (side, entryPrice, spreadRisk, buffer, observations) => {
        const sign = signOf(side)
        const initialStop = quantizeInstrumentPriceMicros(
          'MSFT',
          entryPrice - sign * spreadRisk,
          side === 'LONG' ? 'DOWN' : 'UP',
        )
        const risk = sign * (entryPrice - initialStop)
        let stop = initialStop
        let limit = quantizeInstrumentPriceMicros('MSFT', initialStop - sign * band, side === 'LONG' ? 'DOWN' : 'UP')
        const offset = sign * (stop - limit)
        let mfe = 0n
        for (const [index, observation] of observations.entries()) {
          const excursion = (risk * BigInt(observation.mfe)) / 1_000n
          if (excursion > mfe) mfe = excursion
          const market = entryPrice + sign * ((risk * BigInt(observation.marketMove)) / 1_000n)
          const a = snapshot(side, { entryPrice, initialStop, mfe, market, buffer, minutes: index + 1 })
          const decision = decide({
            ...a,
            protection: { ...a.protection, stopPriceMicros: stop, stopLimitPriceMicros: limit },
          })
          const lock = mfe * 1_000n >= risk * 1_500n ? (risk + 1n) / 2n : 0n
          const raw = entryPrice + sign * (buffer + lock)
          const newStop = quantizeInstrumentPriceMicros(a.symbol, raw, side === 'LONG' ? 'UP' : 'DOWN')
          const newLimit = newStop - sign * offset
          const shouldTighten =
            mfe * 1_000n >= risk * 750n &&
            sign * (newStop - stop) > 0n &&
            sign * (market - newStop) >= 10_000n &&
            newLimit % (newLimit >= 1_000_000n ? 10_000n : 100n) === 0n
          expect(decision.kind === 'RATCHET').toBe(shouldTighten)
          if (decision.kind !== 'RATCHET') continue
          expect(sign * (decision.stopPriceMicros - stop)).toBeGreaterThan(0n)
          expect(sign * (decision.stopLimitPriceMicros - limit)).toBeGreaterThan(0n)
          expect(sign * (market - decision.stopPriceMicros)).toBeGreaterThanOrEqual(10_000n)
          expect(sign * (decision.stopPriceMicros - decision.stopLimitPriceMicros)).toBe(offset)
          for (const price of [decision.stopPriceMicros, decision.stopLimitPriceMicros]) {
            expect(price % (price >= 1_000_000n ? 10_000n : 100n)).toBe(0n)
          }
          const promisedProfit = risk * (lock === 0n ? 0n : 500n) + 1_000n * buffer
          expect(sign * (decision.stopPriceMicros - entryPrice) * 1_000n).toBeGreaterThanOrEqual(promisedProfit)
          stop = decision.stopPriceMicros
          limit = decision.stopLimitPriceMicros
        }
      },
    ),
    { numRuns: 400 },
  )
})

describe('DISABLED ratchet mode and unchoked dynamic exit presets', () => {
  for (const side of sides) {
    const sign = signOf(side)
    test(`${side} holds across large MFE without emitting RATCHET while preserving stop/target/hold checks`, () => {
      expect(decide(snapshot(side, { mfe: 2_500_000n, minutes: 10 }), unchokedSessionHoldDynamicExitPolicy)).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'HOLD',
        reason: 'NO_TIGHTENING',
      })
      expect(decide(snapshot(side, { mfe: 2_500_000n, minutes: 45 }), unchokedHold45DynamicExitPolicy)).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'TIME_DECAY_EXIT',
        reason: 'MAXIMUM_HOLD',
      })
      expect(decide(snapshot(side, { mfe: 2_500_000n, minutes: 385 }), unchokedSessionHoldDynamicExitPolicy)).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'TIME_DECAY_EXIT',
        reason: 'MAXIMUM_HOLD',
      })
      expect(
        decide(
          snapshot(side, { mfe: 2_500_000n, market: entry - sign * 400_000n, minutes: 10 }),
          unchokedSessionHoldDynamicExitPolicy,
        ),
      ).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'RETRACE_EXIT_CHECK',
        reason: 'ACTIVE_EXIT_AT_MARKET',
      })
      const baseSnap = snapshot(side, { mfe: 2_500_000n, minutes: 10 })
      const stale = { ...baseSnap, quote: { ...baseSnap.quote, observedAt: at(1) } }
      expect(evaluateDynamicExitPolicy(unchokedSessionHoldDynamicExitPolicy, stale)).toMatchObject({
        failure: { reason: 'STALE_OR_FUTURE_EVIDENCE' },
      })
      const loosened = {
        ...baseSnap,
        protection: {
          ...baseSnap.protection,
          stopPriceMicros: baseSnap.protection.initialStopPriceMicros - sign * 10_000n,
        },
      }
      expect(evaluateDynamicExitPolicy(unchokedSessionHoldDynamicExitPolicy, loosened)).toMatchObject({
        failure: { reason: 'INVALID_GEOMETRY' },
      })
    })
  }

  test('exports validated, hash-bound unchoked presets', () => {
    expect(unchokedHold45DynamicExitPolicy.ratchet).toEqual({ kind: 'DISABLED' })
    expect(unchokedHold45DynamicExitPolicy.maximumHoldingMinutes).toBe(45)
    expect(unchokedHold45DynamicExitPolicyHash).toBe(
      Result.getOrThrow(canonicalHashV1Result(unchokedHold45DynamicExitPolicy)),
    )
    expect(unchokedSessionHoldDynamicExitPolicy.ratchet).toEqual({ kind: 'DISABLED' })
    expect(unchokedSessionHoldDynamicExitPolicy.maximumHoldingMinutes).toBe(385)
    expect(unchokedSessionHoldDynamicExitPolicyHash).toBe(
      Result.getOrThrow(canonicalHashV1Result(unchokedSessionHoldDynamicExitPolicy)),
    )
  })
})

describe('CLOSE_TRAIL_BPS ratchet mode and closeTrail50 preset', () => {
  for (const side of sides) {
    const sign = signOf(side)
    test(`${side} holds below trigger, trails monotonically with conservative tick rounding, and respects safety checks`, () => {
      // Below +50bp trigger (+49bp): HOLD NO_TIGHTENING
      expect(
        decide(
          snapshot(side, { mfe: 490_000n, market: entry + sign * 490_000n }),
          closeTrail50SessionHoldDynamicExitPolicy,
        ),
      ).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'HOLD',
        reason: 'NO_TIGHTENING',
      })

      // Peak +100bp ($101.00 LONG / $99.00 SHORT):
      // LONG: ceil(101_000_000 * 50 / 10_000) = 505_000 -> 100_495_000 -> DOWN to 100_490_000
      // SHORT: ceil(99_000_000 * 50 / 10_000) = 495_000 -> 99_495_000 -> UP to 99_500_000
      const expectedStop = side === 'LONG' ? 100_490_000n : 99_500_000n
      const decision = tightened(
        snapshot(side, { mfe: 1_000_000n, market: entry + sign * 900_000n }),
        closeTrail50SessionHoldDynamicExitPolicy,
      )
      expect(decision).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'RATCHET',
        stopPriceMicros: expectedStop,
        stopLimitPriceMicros: expectedStop - sign * band,
      })

      // Already tighter stop: never loosens (HOLD NO_TIGHTENING)
      const tighterSnap = snapshot(side, { mfe: 1_000_000n, market: entry + sign * 900_000n })
      const alreadyTighter: DynamicExitSnapshot = {
        ...tighterSnap,
        protection: {
          ...tighterSnap.protection,
          stopPriceMicros: expectedStop + sign * 10_000n,
          stopLimitPriceMicros: expectedStop + sign * 10_000n - sign * band,
        },
      }
      expect(decide(alreadyTighter, closeTrail50SessionHoldDynamicExitPolicy)).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'HOLD',
        reason: 'NO_TIGHTENING',
      })

      // Market too close to trailed stop: RATCHET_TOO_CLOSE_TO_MARKET
      expect(
        decide(
          snapshot(side, { mfe: 1_000_000n, market: expectedStop + sign * 5_000n }),
          closeTrail50SessionHoldDynamicExitPolicy,
        ),
      ).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'RETRACE_EXIT_CHECK',
        reason: 'RATCHET_TOO_CLOSE_TO_MARKET',
      })

      // Sealed take profit blocks trailing stop from crossing target
      const tpSnap = snapshot(side, { mfe: 1_000_000n, market: expectedStop - sign * 100_000n })
      const sealedSnap: DynamicExitSnapshot = {
        ...tpSnap,
        protection: {
          ...tpSnap.protection,
          takeProfit: {
            priceMicros: expectedStop,
            quantityAtoms: quantityScale,
            filledQuantityAtoms: 0n,
            status: OrderStatus.New,
          },
        },
      }
      expect(decide(sealedSnap, closeTrail50SessionHoldDynamicExitPolicy)).toEqual({
        initialRiskMicros: 400_000n,
        kind: 'HOLD',
        reason: 'SEALED_TARGET',
      })
    })
  }

  test('fails closed on invalid CLOSE_TRAIL_BPS policy and exports deterministic preset hash', () => {
    const invalid: DynamicExitPolicy = {
      ...closeTrail50SessionHoldDynamicExitPolicy,
      ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 40, trailBps: 50 },
    }
    expect(evaluateDynamicExitPolicy(invalid, snapshot('LONG'))).toMatchObject({
      failure: { reason: 'INVALID_POLICY' },
    })
    expect(closeTrail50SessionHoldDynamicExitPolicy.ratchet).toEqual({
      kind: 'CLOSE_TRAIL_BPS',
      triggerBps: 50,
      trailBps: 50,
    })
    expect(closeTrail50SessionHoldDynamicExitPolicy.maximumHoldingMinutes).toBe(385)
    expect(closeTrail50SessionHoldDynamicExitPolicyHash).toBe(
      Result.getOrThrow(canonicalHashV1Result(closeTrail50SessionHoldDynamicExitPolicy)),
    )
  })
})

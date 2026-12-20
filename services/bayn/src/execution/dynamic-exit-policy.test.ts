import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Array as Arr, Result } from 'effect'
import fc from 'fast-check'

import {
  dynamicExitStudyInputVersion,
  evaluateDynamicExitStudy,
  replayDynamicExitEpisode,
  type DynamicExitStudyEpisode,
} from '../../tools/research/dynamic-exit-study'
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

type Moves = readonly [open: number, favorable: number, adverse: number, close: number]
const flat: Moves = [0, 20_000, -20_000, 0]
const episode = (
  side: Side,
  rows: readonly Moves[],
  sessionDate: DynamicExitStudyEpisode['sessionDate'] = '2026-12-11',
): DynamicExitStudyEpisode => {
  const price = (move: number) => (entry + signOf(side) * BigInt(move)).toString()
  const t = (minute: number) => at(minute).replace('2026-12-11', sessionDate)
  return {
    id: `${sessionDate}-${side}`,
    sessionDate,
    side,
    symbol: 'MSFT',
    observedAt: t(0),
    entryAt: t(0),
    entryMinute: null,
    flattenAt: t(rows.length),
    entryPriceMicros: price(0),
    initialStopPriceMicros: price(-400_000),
    initialStopLimitPriceMicros: price(-420_000),
    targetPriceMicros: price(1_000_000),
    entryOrderQuantityAtoms: quantityScale.toString(),
    quantityAtoms: quantityScale.toString(),
    feeSlippageBufferMicros: '0',
    regulatoryFeesMicros: '0',
    bars: rows.map(([open, favorable, adverse, close], index) => ({
      startAt: t(index),
      openMicros: price(open),
      closeMicros: price(close),
      highMicros: price(side === 'LONG' ? favorable : adverse),
      lowMicros: price(side === 'LONG' ? adverse : favorable),
    })),
  }
}

const offMinute = (side: Side, moves: readonly number[]) => {
  const row = episode(side, [flat, flat, flat])
  const prints = moves.map((move, index) => ({
    at: `2026-12-11T15:00:00.00000000${index + 2}Z`,
    priceMicros: (entry + signOf(side) * BigInt(move)).toString(),
  }))
  if (!Arr.isArrayNonEmpty(prints)) throw new Error('fixture needs at least one print')
  return {
    ...row,
    entryAt: '2026-12-11T15:00:00.000000001Z',
    entryMinute: { throughAt: at(1), prints },
    bars: row.bars.slice(1),
  }
}

describe('entry minute protection', () => {
  for (const side of sides) {
    test(`${side} settles the first eligible protection print before any full minute`, () => {
      const stop = offMinute(side, [-450_000, 1_100_000])
      const target = offMinute(side, [1_100_000, -450_000])
      expect(replayDynamicExitEpisode({ ...stop, regulatoryFeesMicros: '3' }, policy, 1)).toMatchObject({
        reason: 'STOP',
        exitBarStartAt: null,
        exitPrintAt: '2026-12-11T15:00:00.000000002Z',
        exitPriceMicros: entry - signOf(side) * 450_000n,
        netPnlMicros: side === 'LONG' ? -459_958n : -460_048n,
        stopTightens: 0,
      })
      expect(replayDynamicExitEpisode(target, policy, 5)).toMatchObject({
        reason: 'TARGET',
        exitPriceMicros: entry + signOf(side) * 1_000_000n,
        netPnlMicros: 1_000_000n,
        stopTightens: 0,
      })
    })

    test(`${side} requires a full tick through a resting target and books no price improvement`, () => {
      const touch = offMinute(side, [1_000_000, 1_009_999, -430_000])
      expect(replayDynamicExitEpisode(touch, policy, 0)).toMatchObject({
        reason: 'STOP',
        exitPrintAt: '2026-12-11T15:00:00.000000004Z',
        netPnlMicros: -430_000n,
        activeStopLimitPriceMicros: entry - signOf(side) * 420_000n,
        triggerBeyondStopLimit: true,
        proxyBeyondStopLimit: true,
      })
      expect(replayDynamicExitEpisode(offMinute(side, [1_000_000, 1_010_000]), policy, 5)).toMatchObject({
        reason: 'TARGET',
        exitPrintAt: '2026-12-11T15:00:00.000000003Z',
        netPnlMicros: 1_000_000n,
        triggerBeyondStopLimit: false,
        proxyBeyondStopLimit: false,
      })
    })

    test(`${side} never uses the partial minute to ratchet a stop`, () => {
      const row = offMinute(side, [750_000, -1])
      expect(replayDynamicExitEpisode(row, policy, 0)).toMatchObject({
        reason: 'SESSION_FLATTEN',
        exitBarStartAt: at(2),
        exitPrintAt: null,
        stopTightens: 0,
        refusedTightens: 0,
      })
    })
  }

  test('uses the next valid price below a one dollar short target', () => {
    const row = offMinute('SHORT', [0, 0])
    const prints = row.entryMinute.prints.map((r, i) => ({ ...r, priceMicros: i === 0 ? '999901' : '999900' }))
    expect(
      replayDynamicExitEpisode(
        {
          ...row,
          targetPriceMicros: '1000000',
          entryMinute: { ...row.entryMinute, prints },
        },
        policy,
        0,
      ),
    ).toMatchObject({ reason: 'TARGET', exitPrintAt: '2026-12-11T15:00:00.000000003Z', exitPriceMicros: 1_000_000n })
  })

  test('requires ordered evidence strictly between the final fill and the first full minute', () => {
    const row = offMinute('LONG', [-400_000, 0])
    const { entryMinute } = row
    const print = (at: string) => ({ at, priceMicros: '100000000' })
    for (const invalid of [
      undefined,
      null,
      { ...entryMinute, throughAt: at(2) },
      { ...entryMinute, prints: [] },
      { ...entryMinute, prints: [print(at(0))] },
      { ...entryMinute, prints: [print(row.entryAt)] },
      { ...entryMinute, prints: [print(at(1))] },
      { ...entryMinute, prints: [...entryMinute.prints].reverse() },
      { ...entryMinute, prints: [...entryMinute.prints, print('2026-12-11T15:00:00.000000003Z')] },
      {
        ...entryMinute,
        prints: [...entryMinute.prints, { at: '2026-12-11T15:00:59.999Z', priceMicros: (U128_MAX + 1n).toString() }],
      },
    ]) {
      expect(() => replayDynamicExitEpisode({ ...row, entryMinute: invalid }, policy, 0)).toThrow()
    }
    expect(() => replayDynamicExitEpisode({ ...episode('LONG', [flat]), entryMinute }, policy, 0)).toThrow(
      'entry minute',
    )
    expect(() => replayDynamicExitEpisode({ ...row, bars: row.bars.slice(0, 1) }, policy, 0)).toThrow('coverage')
    expect(() => replayDynamicExitEpisode({ ...row, quantityAtoms: '1' }, policy, 0)).toThrow('AMBIGUOUS_FILL')
  })

  test('receipts identify entry-minute exposure and exits in every arm and reject the old contract', () => {
    const tape = {
      schemaVersion: dynamicExitStudyInputVersion,
      sessionDates: ['2026-12-10', '2026-12-11'],
      exitSlippageBps: 0,
      episodes: [offMinute('SHORT', [0, -400_000]), episode('LONG', [flat], '2026-12-10')],
    }
    expect(() => evaluateDynamicExitStudy({ ...tape, schemaVersion: 'bayn.dynamic-exit-study-input.v2' })).toThrow()
    const report = evaluateDynamicExitStudy(tape)
    expect(report).toMatchObject({
      schemaVersion: 'bayn.dynamic-exit-study-report.v4',
      targetFillModel: 'ONE_TICK_THROUGH',
      entryMinuteEpisodes: 1,
    })
    for (const arm of report.policies) {
      expect(arm.sessions.map((row) => row.entryMinuteExits)).toEqual([0, 1])
      expect(arm.sessions[1]).toMatchObject({ netPnlMicros: '-400000', exitCounts: { STOP: 1 } })
    }
  })
})

describe('causal minute replay', () => {
  for (const side of sides) {
    test(`${side} checks the original stop first on a stop + target + trigger bar`, () => {
      expect(replayDynamicExitEpisode(episode(side, [[0, 1_200_000, -450_000, 300_000]]), policy, 0)).toMatchObject({
        reason: 'STOP',
        exitBarStartAt: at(0),
        netPnlMicros: -400_000n,
        stopTightens: 0,
      })
      expect(
        replayDynamicExitEpisode(episode(side, [[-450_000, 1_200_000, -500_000, 30_000]]), policy, 1),
      ).toMatchObject({
        reason: 'STOP',
        exitPriceMicros: entry - signOf(side) * 450_000n,
        netPnlMicros: side === 'LONG' ? -459_955n : -460_045n,
      })
    })

    test(`${side} separates stop gaps from slippage and compares with the tightened limit`, () => {
      const hit = (move: number): Moves => [move, 10_000, move, 0]
      expect(replayDynamicExitEpisode(episode(side, [hit(-420_000)]), policy, 0)).toMatchObject({
        triggerBeyondStopLimit: false,
        proxyBeyondStopLimit: false,
      })
      expect(replayDynamicExitEpisode(episode(side, [hit(-420_000)]), policy, 1)).toMatchObject({
        triggerBeyondStopLimit: false,
        proxyBeyondStopLimit: true,
      })
      const raised: Moves = [0, 350_000, -10_000, 350_000]
      expect(replayDynamicExitEpisode(episode(side, [raised, hit(-30_000)]), policy, 0)).toMatchObject({
        reason: 'STOP',
        stopTightens: 1,
        activeStopLimitPriceMicros: entry - signOf(side) * band,
        triggerBeyondStopLimit: true,
        proxyBeyondStopLimit: true,
      })
    })

    test(`${side} applies time decay at the next open, not the signal close or the next bar extreme`, () => {
      const decay: DynamicExitPolicy = {
        ...policy,
        stall: { ...stallFields, stallThresholdMinutes: 2, action: 'TIME_DECAY_EXIT' },
      }
      const row = (open: number): Moves => [open, 1_200_000, -500_000, 0]
      expect(replayDynamicExitEpisode(episode(side, [flat, flat, row(50_000)]), decay, 0)).toMatchObject({
        reason: 'TIME_DECAY_EXIT',
        exitBarStartAt: at(2),
        netPnlMicros: 50_000n,
      })
      expect(replayDynamicExitEpisode(episode(side, [flat, flat, row(-450_000)]), decay, 0)).toMatchObject({
        reason: 'STOP',
        exitBarStartAt: at(2),
        netPnlMicros: -450_000n,
      })
      expect(replayDynamicExitEpisode(episode(side, [flat, flat, row(1_000_000)]), decay, 3)).toMatchObject({
        reason: 'TIME_DECAY_EXIT',
        exitPriceMicros: entry + signOf(side) * 1_000_000n,
      })
      expect(replayDynamicExitEpisode(episode(side, [flat, flat, row(1_100_000)]), decay, 3)).toMatchObject({
        reason: 'TARGET',
        exitBarStartAt: at(2),
        netPnlMicros: 1_000_000n,
      })
    })
  }

  test('a retrace at the decision close leaves the original stop working', () => {
    const data = episode('LONG', [
      [0, 350_000, -20_000, -10_000],
      [-10_000, 1_010_000, -20_000, 500_000],
    ])
    expect(replayDynamicExitEpisode(data, policy, 0)).toMatchObject({
      reason: 'TARGET',
      stopTightens: 0,
      refusedTightens: 1,
    })
  })

  test('the study stall arms tighten after minute 30 or exit at the next open', () => {
    const early = Array.from({ length: 30 }, () => flat)
    const tape = policySplitTape(studyDates)
    const study = evaluateDynamicExitStudy({
      ...tape,
      episodes: [
        episode('LONG', [...early, [0, 20_000, -260_000, -200_000], [-200_000, 20_000, -450_000, 0]], studyDates[0]),
      ],
    })
    const session = (id: string) => study.policies.find((arm) => arm.id === id)?.sessions[0]
    expect(session('R075_R150')).toMatchObject({ netPnlMicros: '-400000', stopTightens: 0, exitCounts: { STOP: 1 } })
    expect(session('R075_R150_STALL_TIGHTEN')).toMatchObject({
      netPnlMicros: '-200000',
      stopTightens: 1,
      exitCounts: { STOP: 1 },
    })
    expect(session('R075_R150_TIME_DECAY')).toMatchObject({
      netPnlMicros: '0',
      stopTightens: 0,
      exitCounts: { TIME_DECAY_EXIT: 1 },
    })
  })

  test('rejects missing or invalid tape and does not read into a bar ending past the hold cap', () => {
    const data = episode('LONG', [flat, flat, [0, 1_100_000, -500_000, 0]])
    const shortHold = { ...policy, maximumHoldingMinutes: 2 }
    const [first, second, third] = data.bars
    if (first === undefined || second === undefined || third === undefined) throw new Error('fixture missing bars')
    expect(replayDynamicExitEpisode(data, shortHold, 0)).toMatchObject({
      reason: 'MAXIMUM_HOLD',
      exitBarStartAt: at(1),
    })
    expect(() => replayDynamicExitEpisode({ ...data, bars: [first, third] }, shortHold, 0)).toThrow('consecutive full')
    expect(() => replayDynamicExitEpisode({ ...data, bars: [first] }, shortHold, 0)).toThrow(
      'missing full minute coverage',
    )
    expect(() => replayDynamicExitEpisode({ ...data, quantityAtoms: '1' }, shortHold, 0)).toThrow(
      'AMBIGUOUS_FILL_OR_PROTECTION',
    )
    expect(() =>
      replayDynamicExitEpisode({ ...data, bars: [{ ...first, highMicros: '1' }, second, third] }, shortHold, 0),
    ).toThrow('invalid OHLC')
    const partial = offMinute('LONG', [0])
    expect(() => replayDynamicExitEpisode({ ...partial, bars: data.bars }, shortHold, 0)).toThrow('full post-fill')
    expect(replayDynamicExitEpisode({ ...partial, bars: [second, third] }, shortHold, 0)).toMatchObject({
      reason: 'MAXIMUM_HOLD',
      exitBarStartAt: at(1),
    })
  })

  test('property: an intrabar trigger cannot change that bar’s exit, and stop still wins the next bar tie', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...sides),
        fc.integer({ min: 300_000, max: 599_999 }),
        fc.integer({ min: -399_999, max: -1 }),
        fc.integer({ min: 10_000, max: 200_000 }),
        fc.integer({ min: 1_000_000, max: 1_500_000 }),
        (side, trigger, low, close, nextHigh) => {
          const first: Moves = [0, trigger, low, close]
          const second: Moves = [close, nextHigh, low, close]
          const exit = replayDynamicExitEpisode(episode(side, [first, second]), policy, 0)
          expect(exit).toMatchObject({
            reason: 'STOP',
            exitBarStartAt: at(1),
            activeStopPriceMicros: entry,
            stopTightens: 1,
          })
          expect(replayDynamicExitEpisode(episode(side, [first, flat]), policy, 0)).toEqual(exit)
          const stoppedFirst: Moves = [0, trigger, -400_000, close]
          expect(replayDynamicExitEpisode(episode(side, [stoppedFirst, second]), policy, 0)).toMatchObject({
            reason: 'STOP',
            exitBarStartAt: at(0),
            netPnlMicros: -400_000n,
            stopTightens: 0,
          })
        },
      ),
      { numRuns: 200 },
    )
  })
})

const studyDates = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'] as const
const policySplitTape = (dates: readonly DynamicExitStudyEpisode['sessionDate'][]) => ({
  schemaVersion: dynamicExitStudyInputVersion,
  exitSlippageBps: 0,
  sessionDates: dates,
  episodes: dates.map((date, i) =>
    episode(
      'LONG',
      [[0, 200_000, -20_000, 80_000], i < 2 ? [80_000, 100_000, -450_000, 0] : [80_000, 1_010_000, -100_000, 0]],
      date,
    ),
  ),
})

const opportunity = (id: string, minute: number, side: Side, moves: readonly Moves[]) => {
  const data = episode(side, moves)
  return {
    ...data,
    id,
    observedAt: at(minute),
    entryAt: at(minute),
    flattenAt: at(minute + moves.length),
    bars: data.bars.map((row, index) => ({ ...row, startAt: at(minute + index) })),
  }
}

const chronologicalTape = (episodes: DynamicExitStudyEpisode[]) => ({
  schemaVersion: dynamicExitStudyInputVersion,
  sessionDates: ['2026-12-10', '2026-12-11'],
  exitSlippageBps: 0,
  episodes,
})

describe('chronological exit comparison', () => {
  const target: Moves = [0, 1_010_000, -20_000, 0]
  const stop: Moves = [0, 20_000, -400_000, 0]
  const early = opportunity(
    'initial',
    0,
    'LONG',
    Array.from({ length: 20 }, () => flat),
  )
  const later = opportunity('later', 17, 'LONG', [target])

  test('rebuilds occupancy for the touch control and counts only admitted stop-limit breaches', () => {
    const touch = opportunity('touch', 0, 'LONG', [
      [0, 1_009_999, -20_000, 0],
      [-430_000, 0, -430_000, 0],
    ])
    const second = opportunity('second', 1, 'SHORT', [target])
    const skipped = opportunity('blocked', 2, 'LONG', [[-430_000, 0, -430_000, 0]])
    const report = evaluateDynamicExitStudy(chronologicalTape([touch, second, skipped]))
    const hold = report.policies.find((p) => p.id === 'HOLD45')
    expect(hold?.sessions[1]).toMatchObject({
      admitted: 1,
      occupied: 1,
      cooldown: 1,
      netPnlMicros: '-430000',
      triggersBeyondStopLimit: 1,
      proxiesBeyondStopLimit: 1,
    })
    expect(hold?.targetTouchControl).toMatchObject({
      admitted: 3,
      totalNetPnlMicros: '1570000',
      pairedVsTradeThrough: { deltaNetPnlMicros: '2000000' },
    })
    expect(report.loso.referenceOosNetPnlMicros).toBe('-430000')
  })

  test('books capacity at observation time, independently for each policy, regardless of tape order', () => {
    const pending = { ...opportunity('pending', 16, 'SHORT', [target]), observedAt: at(14) }
    const a = evaluateDynamicExitStudy(chronologicalTape([later, early, pending]))
    const b = evaluateDynamicExitStudy(chronologicalTape([pending, later, early]))
    expect(a.policies).toEqual(b.policies)
    const arm = (id: string) => a.policies.find((p) => p.id === id)
    expect(arm('HOLD45')?.sessions[1]).toMatchObject({
      admitted: 1,
      occupied: 2,
      cooldown: 0,
      netPnlMicros: '0',
      isolatedNetPnlMicros: '2000000',
    })
    expect(arm('HOLD15')?.sessions[1]).toMatchObject({
      admitted: 2,
      occupied: 1,
      cooldown: 0,
      netPnlMicros: '1000000',
      isolatedNetPnlMicros: '2000000',
    })
    expect(arm('HOLD15')?.pairedVsReference).toEqual({
      deltaNetPnlMicros: '1000000',
      betterSessions: 1,
      worseSessions: 0,
      tiedSessions: 1,
      minimumLeaveOneSessionDeltaMicros: '0',
      maximumLeaveOneSessionDeltaMicros: '1000000',
    })
    expect(a.loso.folds[0]).toMatchObject({ selectedPolicyId: 'HOLD15', trainNetPnlMicros: '1000000' })
    expect(a.loso.folds[1]).toMatchObject({ selectedPolicyId: 'BE30', oosNetPnlMicros: '0' })
  })

  test('blocks only the stopped symbol and side for the next 15 minutes and ignores skipped outcomes', () => {
    const rows = [
      opportunity('stop', 0, 'SHORT', [stop]),
      opportunity('cooling', 2, 'SHORT', [stop]),
      opportunity('long', 4, 'LONG', [target]),
      { ...opportunity('other', 6, 'SHORT', [target]), symbol: 'AMZN' },
      opportunity('last blocked', 15, 'SHORT', [stop]),
      opportunity('allowed', 16, 'SHORT', [target]),
    ]
    const report = evaluateDynamicExitStudy(chronologicalTape(rows))
    for (const run of report.policies) {
      expect(run.sessions[1]).toMatchObject({
        admitted: 4,
        occupied: 0,
        cooldown: 2,
        exitCounts: { STOP: 1, TARGET: 3 },
        netPnlMicros: '2600000',
      })
    }
  })

  test('uses the actual print for cooldown and conservatively holds a touched bar through its close', () => {
    const start = offMinute('SHORT', [-400_000])
    const before = { ...opportunity('too soon', 15, 'SHORT', [target]), observedAt: at(15) }
    const exact = { ...opportunity('exact', 16, 'SHORT', [target]), observedAt: '2026-12-11T15:15:00.000000002Z' }
    const sameBar = { ...opportunity('during bar', 18, 'LONG', [target]), observedAt: '2026-12-11T15:16:59.999999999Z' }
    const report = evaluateDynamicExitStudy(chronologicalTape([exact, sameBar, before, start]))
    expect(report.policies[0]?.sessions[1]).toMatchObject({
      admitted: 2,
      occupied: 1,
      cooldown: 1,
      entryMinuteExits: 1,
      netPnlMicros: '600000',
    })
  })

  test('rejects an observation after the fill, a previous date, or an ambiguous observation tie', () => {
    for (const observedAt of ['2026-12-11T15:00:00.000000001Z', '2026-12-10T15:00:00.000Z']) {
      expect(() => evaluateDynamicExitStudy(chronologicalTape([{ ...early, observedAt }]))).toThrow('observation')
    }
    expect(() =>
      evaluateDynamicExitStudy(chronologicalTape([early, { ...later, observedAt: '2026-12-11T15:00:00.000000Z' }])),
    ).toThrow('simultaneous')
    expect(() => evaluateDynamicExitStudy(chronologicalTape([early, { ...later, quantityAtoms: '1' }]))).toThrow(
      'AMBIGUOUS_FILL',
    )
  })
})

describe('dynamic exit study selection', () => {
  test('CSCV scores all six disjoint complements, ranks ties by midrank, and detects overfit', () => {
    const report = evaluateDynamicExitStudy(policySplitTape(studyDates))
    const { cscv } = report
    if (cscv.kind !== 'ESTIMATED') throw new Error('expected CSCV estimate')
    expect(cscv).toMatchObject({ splitCount: 6, belowMedian: 2, pbo: 2 / 6 })
    for (const { trainDates, testDates } of cscv.splits) {
      expect(trainDates).toHaveLength(2)
      expect(trainDates.filter((date) => testDates.includes(date))).toEqual([])
      expect([...trainDates, ...testDates].sort()).toEqual([...studyDates])
    }
    expect(cscv.splits[0]).toMatchObject({
      trainDates: studyDates.slice(0, 2),
      selectedPolicyId: 'BE15',
      oosRelativeRank: 1 / 9,
    })
    expect(cscv.splits.at(-1)).toMatchObject({
      trainDates: studyDates.slice(2),
      selectedPolicyId: 'BE30',
      oosRelativeRank: 4 / 9,
    })
  })

  test('LOSO chooses from training sessions only and an odd session count never silently drops a day', () => {
    const dates = studyDates.slice(0, 3)
    const report = evaluateDynamicExitStudy(policySplitTape(dates))
    expect(report.cscv).toEqual({ kind: 'UNAVAILABLE', reason: 'ODD_SESSION_COUNT', pbo: null })
    expect(report.loso).toMatchObject({
      oosNetPnlMicros: '-800000',
      referenceOosNetPnlMicros: '200000',
      deltaOosNetPnlMicros: '-1000000',
    })
    expect(report.loso.folds[2]).toMatchObject({
      heldOutDate: dates[2],
      trainDates: dates.slice(0, 2),
      selectedPolicyId: 'BE15',
      oosNetPnlMicros: '0',
      referenceOosNetPnlMicros: '1000000',
    })
    for (const fold of report.loso.folds) expect(fold.trainDates).not.toContain(fold.heldOutDate)
  })

  test('the offline CLI writes a private deterministic receipt and enumerates all 252 splits of 10 sessions', () => {
    const path = mkdtempSync(join(tmpdir(), 'bayn-dynamic-exit-'))
    try {
      const sessionDates = [
        '2026-11-24',
        '2026-11-25',
        '2026-11-27',
        '2026-12-01',
        '2026-12-02',
        '2026-12-04',
        ...studyDates,
      ] as const
      const tape = { ...policySplitTape(studyDates), sessionDates }
      const input = join(path, 'tape.json')
      const out = join(path, 'report.json')
      writeFileSync(input, JSON.stringify(tape), { mode: 0o600 })
      const cli = fileURLToPath(new URL('../../tools/research/dynamic-exit-study.ts', import.meta.url))
      const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, input, ...args])
      const result = run('--out', out)
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
      const bytes = readFileSync(out, 'utf8')
      expect(statSync(out).mode & 0o777).toBe(0o600)
      expect(run().stdout.toString()).toBe(bytes)
      expect(run('--out', out).exitCode).not.toBe(0)
      expect(readFileSync(out, 'utf8')).toBe(bytes)
      const { receiptHash, ...report } = evaluateDynamicExitStudy(tape)
      expect(JSON.parse(bytes)).toEqual({ ...report, receiptHash })
      expect(receiptHash).toBe(Result.getOrThrow(canonicalHashV1Result(report)))
      expect(report.cscv).toMatchObject({ splitCount: 252 })
      expect(report.loso.folds).toHaveLength(10)
      expect(report.policies[0]?.sessions[0]).toMatchObject({ sessionDate: '2026-11-24', netPnlMicros: '0' })
    } finally {
      rmSync(path, { recursive: true, force: true })
    }
  })

  test('rejects duplicate episodes or session dates rather than weighting them twice', () => {
    const tape = policySplitTape(studyDates)
    expect(() => evaluateDynamicExitStudy({ ...tape, episodes: [...tape.episodes, ...tape.episodes] })).toThrow(
      'duplicate episode ID',
    )
    expect(() => evaluateDynamicExitStudy({ ...tape, sessionDates: [...studyDates, ...studyDates] })).toThrow(
      'duplicate session date',
    )
    expect(() => evaluateDynamicExitStudy({ ...tape, sessionDates: studyDates.slice(1) })).toThrow(
      'missing from the session manifest',
    )
  })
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

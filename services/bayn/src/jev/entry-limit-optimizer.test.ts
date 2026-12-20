import { describe, expect, spyOn, test } from 'bun:test'
import { Schema } from 'effect'
import fc from 'fast-check'

import { sha256 } from '../hash'
import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import {
  ENTRY_LIMIT_BPS_SCALE,
  ENTRY_LIMIT_QUOTE_AGE_CAP_NS,
  EntryLimitObservationSchema,
  EntryLimitOptimizerPolicySchema,
  defaultEntryLimitOptimizerPolicy,
  entryLimitOptimizerPolicyHash,
  optimizeEntryLimit,
  optimizeSpreadAwareEntryLimit,
  scoreEntryLimitSpreadQuality,
  spreadAwareEntryLimitPolicyHash,
  type EntryLimitDecision,
  type EntryLimitObservation,
} from './entry-limit-optimizer'
import { RiskParitySide, evaluateEffectiveStopFloorGuard } from './risk-parity-sizing'
import {
  EntryLimitStudyInputSchema,
  renderEntryLimitStudyJson,
  renderEntryLimitStudyMarkdown,
  runEntryLimitOptimizerStudy,
} from '../../tools/research/entry-limit-optimizer-study'

const ms = 1_000_000n
const second = 1_000n * ms
const time = (offset: bigint) => {
  const nanos = 3n * second + offset
  return `2026-12-11T15:00:${(nanos / second).toString().padStart(2, '0')}.${(nanos % second).toString().padStart(9, '0')}Z`
}

type Side = EntryLimitObservation['side']
type Quote = EntryLimitObservation['quote']

const quoteAt = (age: bigint, source: Quote['source'] = 'ws'): Quote => ({
  feed: 'iex',
  source,
  eventAt: time(-age),
  ingestedAt: time(-age),
  bidPriceMicros: 99_980_000n,
  askPriceMicros: 100_020_000n,
  bidQuantityAtoms: 100n * quantityScale,
  askQuantityAtoms: 100n * quantityScale,
})

const observation = (side: Side = 'LONG', quote = quoteAt(0n)): EntryLimitObservation => ({
  symbol: 'MSFT',
  side,
  observedAt: time(0n),
  quote,
  trade: { feed: 'iex', eventAt: time(0n), ingestedAt: time(0n), priceMicros: 100_000_000n },
  stopPriceMicros: side === 'LONG' ? 99_000_000n : 101_000_000n,
  takeProfitPriceMicros: side === 'LONG' ? 102_000_000n : 98_000_000n,
})

const atPrices = (
  side: Side,
  bid: bigint,
  anchor: bigint,
  ask: bigint,
  quote = quoteAt(0n),
): EntryLimitObservation => ({
  ...observation(side, { ...quote, bidPriceMicros: bid, askPriceMicros: ask }),
  trade: { feed: 'iex', eventAt: time(0n), ingestedAt: time(0n), priceMicros: anchor },
  stopPriceMicros: side === 'LONG' ? anchor - anchor / 20n : anchor + anchor / 20n,
  takeProfitPriceMicros: side === 'LONG' ? anchor + anchor / 20n : anchor - anchor / 20n,
})

const admitted = (result: EntryLimitDecision) => {
  if (!result.admitted) throw new Error(`Expected an entry limit, got ${result.reason}`)
  return result
}

describe('IEX entry limit optimizer', () => {
  test('replaces the flat entry premium with the authorized premium from the trade', () => {
    const live = admitted(optimizeEntryLimit(observation()))
    expect(live).toMatchObject({
      entryLimitPriceMicros: 100_020_000n,
      spreadRegime: 'tight',
      displayedSpreadBps: 4_000n,
      quoteDriftBps: 0n,
      limitSlippageBps: 2_000n,
    })
    const poll = admitted(optimizeEntryLimit(observation('LONG', quoteAt(0n, 'rest'))))
    expect(poll.entryLimitPriceMicros).toBe(100_010_000n)
    expect(admitted(optimizeEntryLimit(observation('LONG', quoteAt(600n * ms, 'rest')))).entryLimitPriceMicros).toBe(
      100_000_000n,
    )
    const drift = admitted(optimizeEntryLimit(atPrices('LONG', 99_989_999n, 100_000_000n, 100_030_001n)))
    expect(drift).toMatchObject({ entryLimitPriceMicros: 100_010_000n, quoteDriftBps: 1_000n, limitSlippageBps: 0n })
    const partialDrift = admitted(optimizeEntryLimit(atPrices('LONG', 99_985_000n, 100_000_000n, 100_025_000n)))
    expect(partialDrift).toMatchObject({
      entryLimitPriceMicros: 100_010_000n,
      quoteDriftBps: 500n,
      limitSlippageBps: 500n,
    })
    expect(admitted(optimizeEntryLimit(atPrices('SHORT', 99_975_000n, 100_000_000n, 100_015_000n)))).toMatchObject({
      entryLimitPriceMicros: 99_990_000n,
      quoteDriftBps: 500n,
      limitSlippageBps: 500n,
    })
  })

  test('uses exact WS and REST age caps from event time, not ingestion lag', () => {
    for (const source of ['ws', 'rest'] as const) {
      const cap = ENTRY_LIMIT_QUOTE_AGE_CAP_NS[source]
      expect(admitted(optimizeEntryLimit(observation('LONG', quoteAt(cap, source)))).quoteAgeNanos).toBe(cap)
      expect(optimizeEntryLimit(observation('LONG', { ...quoteAt(cap + 1n, source), ingestedAt: time(0n) }))).toEqual({
        admitted: false,
        reason: 'STALE_QUOTE',
      })
    }
    expect(optimizeEntryLimit(observation('LONG', quoteAt(-1n)))).toEqual({
      admitted: false,
      reason: 'INVALID_QUOTE_CLOCK',
    })
    expect(optimizeEntryLimit(observation('LONG', { ...quoteAt(0n), ingestedAt: time(-1n) }))).toEqual({
      admitted: false,
      reason: 'INVALID_QUOTE_CLOCK',
    })
  })

  test('segregates tight and recoverable spreads and rejects spreads even a fraction above the ceiling', () => {
    expect(admitted(optimizeEntryLimit(atPrices('LONG', 99_975_000n, 100_000_000n, 100_025_000n))).spreadRegime).toBe(
      'tight',
    )
    expect(admitted(optimizeEntryLimit(atPrices('LONG', 99_975_000n, 100_000_000n, 100_025_001n))).spreadRegime).toBe(
      'trade-anchored-wide',
    )
    expect(admitted(optimizeEntryLimit(atPrices('LONG', 99_750_000n, 100_000_000n, 100_250_000n)))).toMatchObject({
      spreadRegime: 'trade-anchored-wide',
      displayedSpreadBps: 50_000n,
      entryLimitPriceMicros: 100_020_000n,
    })
    expect(optimizeEntryLimit(atPrices('LONG', 99_750_000n, 100_000_000n, 100_250_001n))).toEqual({
      admitted: false,
      reason: 'DISPLAYED_SPREAD_TOO_WIDE',
    })
  })

  test('kills drift on either side of the trade without rounding away a half micro', () => {
    const moves = [
      [99_950_000n, 100_250_000n, 99_950_000n, 100_250_001n],
      [99_750_000n, 100_050_000n, 99_749_999n, 100_050_000n],
    ] as const
    for (const [bid, ask, worseBid, worseAsk] of moves) {
      expect(admitted(optimizeEntryLimit(atPrices('LONG', bid, 100_000_000n, ask))).entryLimitPriceMicros).toBe(
        100_000_000n,
      )
      expect(optimizeEntryLimit(atPrices('SHORT', worseBid, 100_000_000n, worseAsk))).toEqual({
        admitted: false,
        reason: 'TRADE_TO_QUOTE_DRIFT',
      })
    }
  })

  test('requires both sides of an uncrossed book and a fresh available trade inside it', () => {
    for (const ask of [99_980_000n, 99_979_999n]) {
      expect(optimizeEntryLimit(observation('LONG', { ...quoteAt(0n), askPriceMicros: ask }))).toEqual({
        admitted: false,
        reason: 'LOCKED_OR_CROSSED_QUOTE',
      })
    }
    for (const depth of ['bidQuantityAtoms', 'askQuantityAtoms'] as const) {
      expect(optimizeEntryLimit(observation('LONG', { ...quoteAt(0n), [depth]: 100n * quantityScale - 1n }))).toEqual({
        admitted: false,
        reason: 'INSUFFICIENT_DISPLAYED_DEPTH',
      })
    }
    const live = observation()
    const trade = { feed: 'iex', eventAt: time(-2n * second), ingestedAt: time(0n), priceMicros: 100_000_000n } as const
    expect(optimizeEntryLimit({ ...live, trade }).admitted).toBe(true)
    expect(optimizeEntryLimit({ ...live, trade: { ...trade, eventAt: time(-2n * second - 1n) } })).toEqual({
      admitted: false,
      reason: 'STALE_TRADE',
    })
    expect(optimizeEntryLimit({ ...live, trade: { ...trade, ingestedAt: time(1n) } })).toEqual({
      admitted: false,
      reason: 'INVALID_TRADE_CLOCK',
    })
    expect(optimizeEntryLimit({ ...live, trade: { ...trade, eventAt: time(1n) } })).toEqual({
      admitted: false,
      reason: 'INVALID_TRADE_CLOCK',
    })
    expect(optimizeEntryLimit({ ...live, trade: null })).toEqual({ admitted: false, reason: 'MISSING_TRADE' })
    for (const priceMicros of [99_979_999n, 100_020_001n]) {
      expect(optimizeEntryLimit({ ...live, trade: { ...trade, priceMicros } })).toEqual({
        admitted: false,
        reason: 'TRADE_OUTSIDE_QUOTE',
      })
    }
    for (const priceMicros of [99_980_000n, 100_020_000n]) {
      expect(optimizeEntryLimit({ ...live, trade: { ...trade, priceMicros } }).admitted).toBe(true)
    }
  })

  test('snaps inward at the $1 tick transition and rejects if there is no legal tick', () => {
    expect(admitted(optimizeEntryLimit(atPrices('LONG', 999_850n, 999_980n, 1_000_050n))).entryLimitPriceMicros).toBe(
      1_000_000n,
    )
    expect(admitted(optimizeEntryLimit(atPrices('SHORT', 999_850n, 999_980n, 1_000_050n))).entryLimitPriceMicros).toBe(
      999_900n,
    )
    for (const side of ['LONG', 'SHORT'] as const) {
      expect(optimizeEntryLimit(atPrices(side, 100_000_001n, 100_004_000n, 100_009_999n))).toEqual({
        admitted: false,
        reason: 'NO_LEGAL_TICK_IN_COLLAR',
      })
    }
  })

  test('fails at bracket equality and at a one-micro stop collapse after quantization', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const buy = side === 'LONG'
      const live = observation(side)
      const geometricLimit = admitted(optimizeEntryLimit(live)).entryLimitPriceMicros
      expect(optimizeEntryLimit({ ...live, takeProfitPriceMicros: geometricLimit })).toEqual({
        admitted: false,
        reason: 'INVALID_BRACKET_GEOMETRY',
      })
      expect(optimizeEntryLimit({ ...live, stopPriceMicros: 100_000_000n })).toEqual({
        admitted: false,
        reason: 'INVALID_BRACKET_GEOMETRY',
      })
      const [bid, anchor, ask, stop] = buy
        ? ([99_970_000n, 100_005_000n, 100_006_000n, 99_850_000n] as const)
        : ([99_994_000n, 99_995_000n, 100_030_000n, 100_150_000n] as const)
      const postSnap = { ...atPrices(side, bid, anchor, ask), stopPriceMicros: stop }
      expect(admitted(optimizeEntryLimit(postSnap))).toMatchObject({
        entryLimitPriceMicros: 100_000_000n,
        effectiveStopDistanceBps: 15_000n,
      })
      const collapsedStop = stop + (buy ? 1n : -1n)
      expect(optimizeEntryLimit({ ...postSnap, stopPriceMicros: collapsedStop })).toEqual({
        admitted: false,
        reason: 'EFFECTIVE_STOP_BELOW_FLOOR',
      })
      const guard = (stopPriceMicros: bigint) =>
        evaluateEffectiveStopFloorGuard({
          side: buy ? RiskParitySide.Long : RiskParitySide.Short,
          plannedEntryPriceMicros: anchor,
          effectiveEntryPriceMicros: 100_000_000n,
          stopPriceMicros,
        })
      expect(guard(stop).admitted).toBe(true)
      expect(guard(collapsedStop).admitted).toBe(false)
    }
  })

  test('Effect Schema rejects unsupported feeds, symbols, numbers, clocks and policies', () => {
    const live = observation()
    for (const invalid of [
      { ...live, observedAt: '2026-02-30T15:00:03.000Z' },
      { ...live, symbol: 'BTC/USD' },
      { ...live, side: 'BUY' },
      { ...live, stopPriceMicros: 99_000_000 },
      { ...live, extra: undefined },
      { ...live, quote: { ...live.quote, source: 'unknown' } },
      { ...live, quote: { ...live.quote, feed: 'sip' } },
      { ...live, quote: { ...live.quote, bidPriceMicros: 0n } },
      { ...live, quote: { ...live.quote, askQuantityAtoms: -1n } },
      { ...live, trade: { ...live.trade, feed: 'delayed_sip' } },
      null,
    ])
      expect(optimizeEntryLimit(invalid)).toEqual({ admitted: false, reason: 'INVALID_OBSERVATION' })
    const policy = defaultEntryLimitOptimizerPolicy
    for (const invalid of [
      { ...policy, maximumEntryOffsetBps: 5_001n },
      { ...policy, maximumDisplayedSpreadBps: 50_001n },
      { ...policy, maximumTradeToQuoteDriftBps: 0n },
      { ...policy, minimumDisplayedQuantityAtoms: 0n },
      { ...policy, maximumTradeAgeMs: 0n },
      { ...policy, feed: 'sip' },
      { ...policy, extra: true },
      null,
    ])
      expect(optimizeEntryLimit(live, invalid)).toEqual({ admitted: false, reason: 'INVALID_POLICY' })

    const encode = Schema.encodeSync(EntryLimitObservationSchema)
    const decode = Schema.decodeUnknownSync(EntryLimitObservationSchema, strictParseOptions)
    const encoded = encode(live)
    expect(decode(encoded)).toEqual(live)
    for (const stopPriceMicros of [99_000_000, '099000000', '+99000000', '99e6', '99.0', '99000000 ']) {
      expect(() => decode({ ...encoded, stopPriceMicros })).toThrow()
    }
  })

  test('binds policy to canonical decimal JSON and does not depend on caller state or ambient time', () => {
    const policy = defaultEntryLimitOptimizerPolicy
    const material =
      '{"feed":"iex","maximumDisplayedSpreadBps":"50000","maximumEntryOffsetBps":"5000",' +
      '"maximumTradeAgeMs":"2000","maximumTradeToQuoteDriftBps":"10000",' +
      '"minimumDisplayedQuantityAtoms":"100000000000","schemaVersion":"bayn.jev-entry-limit-optimizer-policy.v1"}'
    const hash = sha256(material)
    expect(entryLimitOptimizerPolicyHash(policy)).toBe(hash)
    const reordered = Schema.decodeUnknownSync(EntryLimitOptimizerPolicySchema)(
      Object.fromEntries(Object.entries(JSON.parse(material)).reverse()),
    )
    expect(entryLimitOptimizerPolicyHash(reordered)).toBe(hash)
    expect(entryLimitOptimizerPolicyHash({ ...policy, maximumEntryOffsetBps: 4_999n })).not.toBe(hash)

    const live = observation()
    Object.freeze(live.quote)
    Object.freeze(live.trade)
    Object.freeze(live)
    const before = structuredClone(live)
    const fetch = spyOn(globalThis, 'fetch')
    const now = spyOn(Date, 'now')
    let first, repeat, sideEffectCalls
    try {
      first = optimizeEntryLimit(live, policy)
      repeat = optimizeEntryLimit(live, reordered)
      sideEffectCalls = fetch.mock.calls.length + now.mock.calls.length
    } finally {
      fetch.mockRestore()
      now.mockRestore()
    }
    expect(sideEffectCalls).toBe(0)
    expect(first).toEqual(repeat)
    expect(first).toMatchObject({ policyHash: hash })
    expect(live).toEqual(before)
  })

  test('property: age and weaker transport never increase price aggression', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Side>('LONG', 'SHORT'),
        fc.constantFrom<Quote['source']>('ws', 'rest'),
        fc.bigInt({ min: 10_000n, max: 100_000_000n }),
        fc.bigInt({ min: 1n, max: 24_000n }),
        fc.bigInt({ min: 0n, max: 500n * ms }),
        fc.bigInt({ min: 0n, max: second }),
        (side, source, ticks, halfSpreadBps, head, tail) => {
          const anchor = ticks * 10_000n
          const half = (anchor * halfSpreadBps) / ENTRY_LIMIT_BPS_SCALE
          const cap = ENTRY_LIMIT_QUOTE_AGE_CAP_NS[source]
          const older = head + tail > cap ? cap : head + tail
          const limit = (age: bigint, transport: Quote['source']) =>
            admitted(optimizeEntryLimit(atPrices(side, anchor - half, anchor, anchor + half, quoteAt(age, transport))))
              .entryLimitPriceMicros
          const direction = side === 'LONG' ? 1n : -1n
          expect(direction * (limit(head, source) - limit(older, source))).toBeGreaterThanOrEqual(0n)
          expect(direction * (limit(head, 'ws') - limit(head, 'rest'))).toBeGreaterThanOrEqual(0n)
        },
      ),
      { seed: 412411, numRuns: 300 },
    )
  })

  test('property: greater adverse trade-to-midpoint drift cannot widen a fixed-spread limit', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Side>('LONG', 'SHORT'),
        fc.bigInt({ min: 0n, max: 200_000n }),
        fc.bigInt({ min: 0n, max: 200_000n }),
        (side, lesser, extra) => {
          const direction = side === 'LONG' ? 1n : -1n
          const anchor = 200_000_000n
          const limit = (drift: bigint) => {
            const mid = anchor + direction * drift
            return admitted(optimizeEntryLimit(atPrices(side, mid - 220_000n, anchor, mid + 220_000n)))
              .entryLimitPriceMicros
          }
          const greater = lesser + extra > 200_000n ? 200_000n : lesser + extra
          expect(direction * (limit(lesser) - limit(greater))).toBeGreaterThanOrEqual(0n)
        },
      ),
      { seed: 244977, numRuns: 250 },
    )
  })

  test('property: choose the most aggressive legal tick, including values above 2^53', () => {
    const anchors = fc.oneof(
      fc.bigInt({ min: 970_000n, max: 1_030_000n }),
      fc.bigInt({ min: 40_000_000n, max: 4_000_000_000n }),
      fc.bigInt({ min: 2n ** 56n, max: 2n ** 60n }),
    )
    fc.assert(
      fc.property(
        fc.constantFrom<Side>('LONG', 'SHORT'),
        fc.constantFrom<Quote['source']>('ws', 'rest'),
        anchors,
        fc.bigInt({ min: 300n, max: 24_000n }),
        fc.bigInt({ min: 0n, max: 500n * ms }),
        (side, source, anchor, halfSpreadBps, age) => {
          const half = (anchor * halfSpreadBps) / 10_000_000n
          const result = optimizeEntryLimit(atPrices(side, anchor - half, anchor, anchor + half, quoteAt(age, source)))
          // The symmetric book removes drift. Compute the exact interval and its first and last legal ticks independently.
          const wide = 2n * half * 10_000_000n > anchor * 5_000n
          const maxOffset = anchor * 5_000n
          const halfSpread = half * 10_000_000n
          const radius =
            ((halfSpread < maxOffset ? halfSpread : maxOffset) * (second - age)) /
            (10_000_000n * second * (wide ? 2n : 1n) * (source === 'rest' ? 2n : 1n))
          const low = anchor - radius
          const high = anchor + radius
          const tick = (price: bigint) => (price >= 1_000_000n ? 10_000n : 100n)
          const first = low + ((tick(low) - (low % tick(low))) % tick(low))
          const last = high - (high % tick(high))
          if (first > last) {
            expect(result).toEqual({ admitted: false, reason: 'NO_LEGAL_TICK_IN_COLLAR' })
            return
          }
          const decision = admitted(result)
          expect(decision.entryLimitPriceMicros).toBe(side === 'LONG' ? last : first)
          expect(decision.entryLimitPriceMicros % tick(decision.entryLimitPriceMicros)).toBe(0n)
          expect(decision.effectiveStopDistanceBps).toBeGreaterThanOrEqual(15_000n)
          expect(decision.quoteDriftBps + decision.limitSlippageBps).toBeLessThanOrEqual(5_000n)
        },
      ),
      { seed: 6190249, numRuns: 500 },
    )
  })
})

describe('opt-in spread budget', () => {
  test('scores remaining spread headroom and prices the exact residual, not the rounded score', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const sign = side === 'LONG' ? 1n : -1n
      for (const [half, quality, premium] of [
        [5_000n, 8_000n, 0n],
        [10_000n, 6_000n, 10_000n],
        [20_000n, 2_000n, 10_000n],
        [20_001n, 1_999n, 0n],
        [25_000n, 0n, 0n],
      ] as const) {
        const anchor = 100_000_000n
        const input = atPrices(side, anchor - half, anchor, anchor + half)
        const score = scoreEntryLimitSpreadQuality(input)
        expect(score).toEqual({ admitted: true, spreadQualityBps: quality })
        expect(scoreEntryLimitSpreadQuality({ observedAt: input.observedAt, quote: input.quote })).toEqual(score)
        const guarded = admitted(optimizeSpreadAwareEntryLimit(input))
        expect(guarded.entryLimitPriceMicros).toBe(anchor + sign * premium)
        expect(guarded.policyHash).toBe(spreadAwareEntryLimitPolicyHash)
        const control = admitted(optimizeEntryLimit(input))
        expect(guarded.policyHash).not.toBe(control.policyHash)
        if (half >= 20_000n) expect(control.entryLimitPriceMicros).toBe(anchor + sign * 20_000n)
      }
    }
  })

  test('the quote-only score and priced order reject the same bad evidence before using the trade', () => {
    const rejectBoth = (
      input: EntryLimitObservation,
      reason: Extract<EntryLimitDecision, { admitted: false }>['reason'],
    ) => {
      const rejection = { admitted: false, reason } satisfies EntryLimitDecision
      expect(scoreEntryLimitSpreadQuality(input)).toEqual(rejection)
      expect(optimizeSpreadAwareEntryLimit({ ...input, trade: null })).toEqual(rejection)
    }
    for (const field of ['bidPriceMicros', 'askPriceMicros'] as const)
      rejectBoth(observation('LONG', { ...quoteAt(0n), [field]: 0n }), 'INVALID_OBSERVATION')
    for (const field of ['bidQuantityAtoms', 'askQuantityAtoms'] as const)
      rejectBoth(observation('LONG', { ...quoteAt(0n), [field]: 0n }), 'INSUFFICIENT_DISPLAYED_DEPTH')
    for (const source of ['ws', 'rest'] as const) {
      const cap = ENTRY_LIMIT_QUOTE_AGE_CAP_NS[source]
      expect(scoreEntryLimitSpreadQuality(observation('LONG', quoteAt(cap, source))).admitted).toBe(true)
      rejectBoth(observation('LONG', { ...quoteAt(cap + 1n, source), ingestedAt: time(0n) }), 'STALE_QUOTE')
    }
    rejectBoth(observation('LONG', quoteAt(-1n)), 'INVALID_QUOTE_CLOCK')
    rejectBoth(observation('LONG', { ...quoteAt(0n), ingestedAt: time(-1n) }), 'INVALID_QUOTE_CLOCK')
    for (const ask of [99_980_000n, 99_979_999n])
      rejectBoth(observation('LONG', { ...quoteAt(0n), askPriceMicros: ask }), 'LOCKED_OR_CROSSED_QUOTE')
    rejectBoth(atPrices('LONG', 99_975_000n, 100_000_000n, 100_025_001n), 'DISPLAYED_SPREAD_TOO_WIDE')
    for (const half of [250_000n, 500_000n, 1_175_000n])
      rejectBoth(atPrices('SHORT', 100_000_000n - half, 100_000_000n, 100_000_000n + half), 'DISPLAYED_SPREAD_TOO_WIDE')
    expect(optimizeSpreadAwareEntryLimit({ ...observation(), trade: null })).toEqual({
      admitted: false,
      reason: 'MISSING_TRADE',
    })
    const stale = { feed: 'iex', priceMicros: 100_000_000n, eventAt: time(-2n * second - 1n), ingestedAt: time(0n) }
    expect(optimizeSpreadAwareEntryLimit({ ...observation(), trade: stale })).toEqual({
      admitted: false,
      reason: 'STALE_TRADE',
    })
  })

  test('a zero premium still permits a passive tick, but not a stop collapse', () => {
    const input = atPrices('LONG', 99_975_000n, 100_005_000n, 100_025_000n)
    expect(admitted(optimizeSpreadAwareEntryLimit(input)).entryLimitPriceMicros).toBe(100_000_000n)
    expect(optimizeSpreadAwareEntryLimit({ ...input, stopPriceMicros: 99_850_001n })).toEqual({
      admitted: false,
      reason: 'EFFECTIVE_STOP_BELOW_FLOOR',
    })
  })

  test('property: no legal tick spends more than 5 bp across both price bases or widens the original collar', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Side>('LONG', 'SHORT'),
        fc.constantFrom<Quote['source']>('ws', 'rest'),
        fc.bigInt({ min: 1_000_000n, max: 2n ** 55n }),
        fc.bigInt({ min: 1n, max: 5_100n }),
        fc.bigInt({ min: 0n, max: 100n }),
        fc.bigInt({ min: 0n, max: 500n * ms }),
        (side, source, mid, width, skew, age) => {
          const half = (mid * width) / 20_000_000n + 1n
          const anchor = mid - half + (2n * half * skew) / 100n
          const input = atPrices(side, mid - half, anchor, mid + half, quoteAt(age, source))
          const result = optimizeSpreadAwareEntryLimit(input)
          const remaining = mid * 5_000n - 2n * half * 10_000_000n
          if (remaining < 0n) {
            expect(result).toEqual({ admitted: false, reason: 'DISPLAYED_SPREAD_TOO_WIDE' })
            return
          }
          if (!result.admitted) {
            expect(result.reason).toBe('NO_LEGAL_TICK_IN_COLLAR')
            return
          }
          const control = admitted(optimizeEntryLimit(input))
          const direction = side === 'LONG' ? 1n : -1n
          const price = result.entryLimitPriceMicros
          expect(direction * (price - control.entryLimitPriceMicros)).toBeLessThanOrEqual(0n)
          expect(direction * (price - anchor) * 10_000_000n * mid).toBeLessThanOrEqual(remaining * anchor)
        },
      ),
      { seed: 53_005, numRuns: 500 },
    )
  })
})

describe('offline entry limit study', () => {
  const forwardQuote = (offsetMs: bigint, bidPriceMicros: bigint, askPriceMicros: bigint): Quote => ({
    ...quoteAt(-offsetMs * ms),
    bidPriceMicros,
    askPriceMicros,
  })
  const item = (id: string, quotes: readonly Quote[] = [], coverageMs = 500n) => ({
    id,
    observation: observation(),
    quantityAtoms: 100n * quantityScale,
    coverageThroughAt: time(coverageMs * ms),
    quotes,
  })
  const fixture = {
    schemaVersion: 'bayn.jev-entry-limit-study-input.v1',
    fillWindowMs: 150n,
    markoutHorizonMs: 100n,
    cases: [
      item('liquid', [
        forwardQuote(80n, 100_030_000n, 100_050_000n),
        forwardQuote(120n, 99_990_000n, 100_010_000n),
        forwardQuote(170n, 99_990_000n, 100_010_000n),
        forwardQuote(210n, 100_070_000n, 100_090_000n),
        forwardQuote(230n, 98_950_000n, 99_050_000n),
      ]),
    ],
  } satisfies typeof EntryLimitStudyInputSchema.Type

  const encode = (input: typeof EntryLimitStudyInputSchema.Type) =>
    new TextEncoder().encode(JSON.stringify(Schema.encodeSync(EntryLimitStudyInputSchema)(input)))

  test('replays both limits on the same tape and reads marks only as of their horizons', () => {
    const bytes = encode(fixture)
    const run = () => runEntryLimitOptimizerStudy(bytes, sha256(bytes))
    const report = run()
    expect(report.cases[0]?.baseline).toMatchObject({
      status: 'touch',
      limitPriceMicros: 100_130_000n,
      modeledEntryToStopLimitBps: 116_848n,
      touchAt: time(80n * ms),
      touchPriceMicros: 100_050_000n,
      markoutBps: -4_997n,
      adverseMarkout: true,
    })
    expect(report.cases[0]?.adaptive).toMatchObject({
      status: 'touch',
      limitPriceMicros: 100_020_000n,
      modeledEntryToStopLimitBps: 105_978n,
      touchAt: time(120n * ms),
      touchPriceMicros: 100_010_000n,
      markoutBps: 6_999n,
      adverseMarkout: false,
    })
    expect(report.matchedMarks).toBe(1)
    expect(report.touchesByArm).toEqual({ both: 1, flatOnly: 0, adaptiveOnly: 0 })
    expect(report.cases[0]?.adaptiveCollar).toMatchObject({ spreadRegime: 'tight', limitSlippageBps: 2_000n })
    expect(report.meanPairedMarkoutDeltaBps).toBe(11_996n)
    expect(renderEntryLimitStudyJson(report)).toBe(renderEntryLimitStudyJson(run()))
    expect(renderEntryLimitStudyJson(report)).toContain('"markoutBps": "-4997"')
    expect(renderEntryLimitStudyMarkdown(report)).toBe(renderEntryLimitStudyMarkdown(run()))
    expect(renderEntryLimitStudyMarkdown(report)).toContain('not a fill')
  })

  test('keeps spread recovery, thin depth, missing trades, incomplete windows and missing marks separate', () => {
    const wide = {
      ...item('wide', [forwardQuote(150n, 99_990_000n, 100_010_000n)], 160n),
      observation: atPrices('LONG', 99_950_000n, 100_000_000n, 100_050_000n),
    }
    const thin = item('thin', [{ ...forwardQuote(50n, 99_990_000n, 100_010_000n), askQuantityAtoms: 1n }])
    const missingTrade = { ...item('missingTrade'), observation: { ...observation(), trade: null } }
    const bytes = encode({ ...fixture, cases: [wide, thin, missingTrade, item('censored', [], 149n)] })
    const report = runEntryLimitOptimizerStudy(bytes, sha256(bytes))
    expect(report.flatSpreadRejectedAdaptiveAdmitted).toBe(1)
    expect(report.touchesByArm).toEqual({ both: 0, flatOnly: 0, adaptiveOnly: 1 })
    expect(report.summary.baseline).toMatchObject({
      admitted: 3,
      rejected: 1,
      touches: 0,
      noTouch: 2,
      censored: 1,
      marks: 0,
    })
    expect(report.summary.adaptive).toMatchObject({
      admitted: 3,
      rejected: 1,
      touches: 1,
      noTouch: 1,
      censored: 1,
      marks: 0,
    })
    expect(report.cases[0]?.adaptive).toMatchObject({ status: 'touch', markoutBps: null, adverseMarkout: null })
    expect(report.cases[2]?.adaptive).toEqual({ status: 'rejected', reason: 'MISSING_TRADE' })
    expect(report.meanPairedMarkoutDeltaBps).toBeNull()
  })

  test('uses the bid for short touch, skips pre-decision prints and excludes stale midpoint marks', () => {
    const short = {
      ...item(
        'short',
        [
          { ...forwardQuote(10n, 100_050_000n, 100_060_000n), eventAt: time(-1n) },
          forwardQuote(20n, 99_990_000n, 100_010_000n),
          { ...forwardQuote(35n, 100_010_000n, 100_020_000n), bidQuantityAtoms: 100n * quantityScale - 1n },
        ],
        700n,
      ),
      observation: observation('SHORT', quoteAt(600n * ms, 'rest')),
    }
    const bytes = encode({ ...fixture, fillWindowMs: 50n, markoutHorizonMs: 600n, cases: [short] })
    const report = runEntryLimitOptimizerStudy(bytes, sha256(bytes))
    expect(report.cases[0]?.baseline).toMatchObject({
      status: 'touch',
      limitPriceMicros: 99_890_000n,
      touchAt: time(20n * ms),
      touchPriceMicros: 99_990_000n,
      markoutBps: null,
      adverseMarkout: null,
    })
    expect(report.cases[0]?.adaptive).toMatchObject({ status: 'no-touch', limitPriceMicros: 100_000_000n })
    expect(report.touchesByArm).toEqual({ both: 0, flatOnly: 1, adaptiveOnly: 0 })
    expect(report.byQuoteSource.rest.baseline.touches).toBe(1)
  })

  test('refuses damaged bytes, duplicate cases, repeated arrivals and inverted clocks', () => {
    const bytes = encode(fixture)
    expect(() => runEntryLimitOptimizerStudy(bytes, '0'.repeat(64))).toThrow('SHA-256 differs')
    const quote = forwardQuote(80n, 100_030_000n, 100_050_000n)
    for (const [cases, diagnostic] of [
      [[item('duplicate'), item('duplicate')], 'Duplicate case id'],
      [[item('repeat', [quote, quote])], 'quote tape must be ordered'],
      [[item('future', [{ ...quote, eventAt: time(81n * ms) }])], 'valid clocks within coverage'],
      [[item('beyond', [quote], 50n)], 'valid clocks within coverage'],
    ] as const) {
      const [first, ...rest] = cases
      const malformed = encode({ ...fixture, cases: [first, ...rest] })
      expect(() => runEntryLimitOptimizerStudy(malformed, sha256(malformed))).toThrow(diagnostic)
    }
  })
})

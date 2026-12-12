import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { makeExecutionCalendarObservation } from '../cycle/construction'
import { decodeJevProtocol, defaultJevProtocolDocument } from '../jev/protocol'
import type { IntradaySnapshotQuery } from '../market-data/intraday/model'
import type { KafkaProjectionCut } from '../market-data/streaming/kafka'
import { incorporateRecordedMarketValue } from '../market-data/streaming/projection'
import { constructStreamingSnapshot, type StreamingVerifiedMarketSnapshot } from '../market-data/streaming/snapshot'
import { quantityScale } from '../quantity'
import { checkProperty } from '../testing/property-test-support'
import { streamingFixture } from '../testing/streaming-market-fixture'
import { deriveIntradayAlphaTargetMaterial } from './intraday-alpha/decision'
import { makeOwnedIntradayAlphaObservation } from './intraday-alpha/observation'
import { makeIntradayAlphaPolicy } from './intraday-alpha/policy'
import { computeOpeningRange, computeObservedSessionVwap } from './intraday-alpha/signals'
import {
  makeAlphaStreamingSnapshot,
  makeFlatAlphaPortfolio,
  makeTestTrailingBaseline,
} from './intraday-alpha/test-support'
import { decideIntradayMomentum } from './intraday-momentum/decision'

const mutation = fc.record({
  minute: fc.integer({ min: 0, max: 240 }),
  index: fc.nat(),
  cents: fc.integer({ min: 1, max: 100_000_000 }),
  volume: fc.oneof(fc.constant(0), fc.nat()),
})
type Mutation = typeof mutation extends fc.Arbitrary<infer T> ? T : never
interface Source {
  cut: KafkaProjectionCut
  query: IntradaySnapshotQuery
  snapshot: StreamingVerifiedMarketSnapshot
}

// Append a genuinely delivered later minute, then ask the production projection for the earlier cut.
// Keep the Kafka coordinates identical across mutations so a decision's entire evidence is comparable.
const withFuture = (source: Source, { minute, index, cents, volume }: Mutation) => {
  const { cut, query, snapshot } = source
  const bar = snapshot.bars[index % snapshot.bars.length]!
  const price = cents / 100
  const event = Date.parse(query.rangeEndAt) + minute * 60_000
  const arrival = event + 60_001
  const next = cut.positions.find((p) => p.topic === bar.sourceTopic && p.partition === bar.sourcePartition)!
  const incoming = {
    ...bar,
    eventAt: new Date(event).toISOString(),
    ingestedAt: new Date(arrival).toISOString(),
    sourceOffset: next.offset,
    open: price,
    high: price,
    low: price,
    close: price,
    vwap: price,
    volume,
  }
  const projection = incorporateRecordedMarketValue(
    cut.projection,
    incoming,
    cut.projection.sources.get(query.universeId)!,
    arrival,
  )
  expect(projection.bars.get(bar.symbol)?.[0]?.value).toEqual(incoming)
  const positions = cut.positions.map((p) => (p === next ? { ...p, offset: String(BigInt(p.offset) + 1n) } : p))
  return Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection, positions }, query))
}

const control = { minute: 0, index: 0, cents: 10000, volume: 100 }

test('property: future bar mutations cannot change the verified intraday momentum target or its identity', () => {
  const source = streamingFixture()
  const { calendar } = source.query
  const session = calendar.sessions[0]!
  const bound = Result.getOrThrow(
    makeExecutionCalendarObservation({ schemaVersion: calendar.schemaVersion, source: calendar.source, ...session }),
  )
  const decide = (snapshot: StreamingVerifiedMarketSnapshot) =>
    Result.getOrThrow(
      decideIntradayMomentum(
        {
          snapshot,
          session: {
            sessionDate: source.query.sessionDate,
            openAt: session.openAt,
            closeAt: session.closeAt,
            calendarHash: bound.executionCalendarHash,
          },
        },
        source.protocol,
      ),
    )
  const baseline = decide(withFuture(source, control))
  expect(baseline.selectedSymbols).toHaveLength(1)
  const bytes = JSON.stringify(baseline)
  checkProperty(
    'momentum-causal-cut',
    fc.property(mutation, (input) => {
      expect(JSON.stringify(decide(withFuture(source, input)))).toBe(bytes)
    }),
  )
}, 150_000)

const alphaFixture = () => {
  const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
  const policy = makeIntradayAlphaPolicy(protocol)
  const source = makeAlphaStreamingSnapshot({
    minutesFromOpen: 31,
    profiles: { QQQ: { basePrice: 500, endReturnBps: 90, overrideLatestClose: 504.5 } },
  })
  const decide = (snapshot: StreamingVerifiedMarketSnapshot, equity?: bigint, prevClose = 500, atr14Ratio = 0.014) => {
    const portfolio = makeFlatAlphaPortfolio(source.observedAt, equity?.toString())
    const trailingBaseline = makeTestTrailingBaseline({ QQQ: { prevClose, atr14Ratio } })
    const { payload, verified } = Result.getOrThrow(
      makeOwnedIntradayAlphaObservation({
        cycleId: 'c'.repeat(64),
        authorityGenerationHash: 'd'.repeat(64),
        protocol,
        portfolio,
        snapshot,
        trailingBaseline,
      }),
    )
    return Result.getOrThrow(
      deriveIntradayAlphaTargetMaterial(
        policy,
        {
          schemaVersion: 'bayn.intraday-alpha-evidence.v2',
          observation: payload,
          decidedAt: source.observedAt,
          morningOrbTakenSymbols: [],
          middayReversionCompleted: false,
          noiseAreaTakenSymbols: [],
          catalystVetos: [],
        },
        verified,
      ),
    )
  }
  return { decide, source, policy }
}

test('property: future bar mutations cannot change alpha selection, weights, or funded protection', () => {
  const { decide, source } = alphaFixture()
  const baseline = decide(withFuture(source, control))
  expect(baseline.selectedSymbols).toEqual(['QQQ'])
  expect(baseline.exitPolicy.plans['QQQ']).toBeDefined()
  const bytes = JSON.stringify(baseline)
  checkProperty(
    'alpha-causal-cut',
    fc.property(mutation, (input) => {
      expect(JSON.stringify(decide(withFuture(source, input)))).toBe(bytes)
    }),
    30,
  )
}, 150_000)

test('two unit-price minutes with overflowing aggregate volume have no usable VWAP', () => {
  const { source } = alphaFixture()
  const bars = source.snapshot.bars.filter((bar) => bar.symbol === 'QQQ').slice(0, 2)
  expect(bars).toHaveLength(2)
  const overflow = bars.map((bar) => ({
    ...bar,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    vwap: null,
    volume: Number.MAX_VALUE,
  }))
  expect(
    computeObservedSessionVwap(overflow, Date.parse(source.rangeStartAt), Date.parse(source.rangeEndAt)),
  ).toBeNull()
})

test('property: flat or halted minutes cannot create an opening range or a non-finite VWAP', () => {
  const { source } = alphaFixture()
  const start = Date.parse(source.rangeStartAt)
  const end = Date.parse(source.rangeEndAt)
  const bars = source.snapshot.bars.filter((bar) => bar.symbol === 'QQQ')
  expect(bars.length).toBeGreaterThan(15)
  checkProperty(
    'alpha-halts',
    fc.property(
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.oneof(fc.constant(0), fc.nat()),
      fc.constantFrom(NaN, Infinity, Number.MAX_VALUE),
      (price, volume, invalid) => {
        const flat = bars.map((bar) => ({
          ...bar,
          open: price,
          high: price,
          low: price,
          close: price,
          vwap: null,
          volume,
        }))
        expect(computeOpeningRange(flat, start, 15, 10)).toBeNull()
        const vwap = computeObservedSessionVwap(flat, start, end)
        if (volume === 0) expect(vwap).toBeNull()
        else expect(vwap).toBeCloseTo(price, 6)
        expect(
          computeObservedSessionVwap(
            [...flat, { ...flat[0]!, eventAt: source.rangeEndAt, volume: invalid }],
            start,
            end,
          ),
        ).toBe(vwap)
        expect(
          computeObservedSessionVwap(
            flat.map((bar) => ({ ...bar, volume: invalid })),
            start,
            end,
          ),
        ).toBeNull()
      },
    ),
  )
})

test('property: overnight gaps and volatile history cannot exceed alpha weight or funding limits', () => {
  const { decide, source, policy } = alphaFixture()
  checkProperty(
    'alpha-gap-funding',
    fc.property(
      fc.bigInt({ min: 1n, max: 10n ** 13n }),
      fc.oneof(fc.integer({ min: 1, max: 50_000 }), fc.integer({ min: 50_001, max: 100_000_000 })),
      fc.integer({ min: 1, max: 500_000 }),
      (capital, cents, volatility) => {
        const target = decide(source.snapshot, capital, cents / 100, volatility / 1_000_000)
        if (cents >= 50_450) expect(target.selectedSymbols).toEqual([])
        if (cents <= 50_000 && capital >= 100_000_000_000n) expect(target.selectedSymbols).toEqual(['QQQ'])
        const weights = Object.values(target.targetWeights)
        for (const weight of weights) {
          expect(Number.isFinite(weight)).toBe(true)
          expect(Math.abs(weight)).toBeLessThanOrEqual(policy.maximumSymbolWeight)
        }
        expect(weights.reduce((sum, w) => sum + Math.abs(w), 0)).toBeLessThanOrEqual(policy.maximumGrossWeight)
        for (const signal of target.signals) {
          expect(Number.isFinite(signal.scoreBps)).toBe(true)
          expect(Number.isFinite(signal.relVwapDevBps)).toBe(true)
        }
        let spent = 0n
        for (const symbol of target.selectedSymbols) {
          const plan = target.exitPolicy.plans[symbol]!
          if (!('acquisitionCostMicros' in plan)) throw new Error('expected long breakout')
          const qty = BigInt(plan.maximumQuantityAtoms)
          expect(qty).toBeGreaterThan(0n)
          expect(qty % quantityScale).toBe(0n)
          const cost = BigInt(plan.acquisitionCostMicros)
          expect(cost).toBeGreaterThanOrEqual((qty / quantityScale) * BigInt(plan.levels.maximumEntryPriceMicros))
          spent += cost
        }
        expect(spent).toBeLessThanOrEqual(capital)
      },
    ),
    30,
  )
}, 150_000)

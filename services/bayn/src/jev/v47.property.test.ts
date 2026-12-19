import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { makeBe30Command, reproduceBe30Plan } from '../execution/be30'
import { be30Basis, be30Snapshot } from '../execution/be30.test-support'
import { quantityScale } from '../quantity'
import { checkProperty } from '../testing/property-test-support'
import { makeNativeChartEvidence } from './chart-evidence'
import { jevEntryEconomics } from './entry-economics'
import { EntrySetup, makeEntryProposals } from './entry-proposals'
import { ShortEntrySetup, makeShortEntryProposals } from './short-entry'
import { buildChartJevRequest } from './chart-questions'
import { makeCompositeEntryJudgmentRequest } from './composite-questions'
import { compositeRank } from './composite-scoring'
import { applyCrossAssetPositionMultiplier } from './cross-asset-alpha-signal'
import { defaultJevProtocolDocument } from './protocol'
import { labelTargetObstruction } from './target-obstruction'
import { obstructionFixture } from './target-obstruction.test-support'
import { equityMacroContext } from './v47-equity-policy'

test('property: v47 six-way rank is bounded, exact and monotone in each dimension', () => {
  const unit = fc.integer({ min: 0, max: 1_000_000 })
  const score = fc.integer({ min: 0, max: 4_000_000 })
  checkProperty(
    'v47-composite',
    fc.property(
      fc.record({
        setup: unit,
        stop: unit,
        exhaustion: unit,
        cleanliness: score,
        momentum: score,
        path: score,
      }),
      (raw) => {
        const input = {
          setup: raw.setup / 1e6,
          stop: raw.stop / 1e6,
          exhaustion: raw.exhaustion / 1e6,
          cleanliness: raw.cleanliness / 1e6,
          momentum: raw.momentum / 1e6,
          path: raw.path / 1e6,
        }
        const rank = compositeRank(input)
        expect(rank).toBe(
          BigInt(4 * (raw.setup + raw.stop + 1_000_000 - raw.exhaustion) + raw.cleanliness + raw.momentum + raw.path),
        )
        expect(rank >= 0n && rank <= 24_000_000n).toBe(true)
        for (const key of ['cleanliness', 'path', 'momentum', 'setup', 'stop', 'exhaustion'] as const) {
          const best = key === 'exhaustion' ? 0 : key === 'setup' || key === 'stop' ? 1 : 4
          expect(compositeRank({ ...input, [key]: best })).toBeGreaterThanOrEqual(rank)
        }
      },
    ),
    500,
  )
})

test('property: repeated strict interior pivots are mirrored on shorts; gaps and foreign sources never clear', () => {
  checkProperty(
    'v47-obstruction',
    fc.property(fc.boolean(), fc.integer({ min: 10100, max: 10600 }), fc.boolean(), (short, cents, repeated) => {
      const { chart, proposal } = obstructionFixture(short, [cents / 100, (cents + (repeated ? 0 : 1)) / 100])
      const target = BigInt(proposal.profitLimitPriceMicros)
      const price = BigInt(short ? 20_000 - cents : cents) * 10_000n
      const inside = short ? price > target : price < target
      const expected = repeated && cents > 10100 && inside ? 'PRESENT' : 'ABSENT'
      expect(labelTargetObstruction(chart, proposal, 7).status).toBe(expected)
      expect(labelTargetObstruction(chart, proposal, 8).status).toBe('UNKNOWN')
      expect(labelTargetObstruction(chart, { ...proposal, symbol: 'MSFT' }, 7).status).toBe('UNKNOWN')
    }),
    100,
  )
}, 120_000)

const spy = (changeBps: number, ageMs: number = 0) => {
  const end = Date.parse('2026-12-11T15:30:00.000Z')
  const bar = (minutes: number, price: number) => ({
    symbol: 'SPY',
    barStartAt: new Date(end - minutes * 60_000).toISOString(),
    closePriceMicros: price.toString(),
  })
  return Result.getOrThrow(
    equityMacroContext(
      [bar(6, 100_000_000), bar(1, 100_000_000 + changeBps * 10_000), bar(0, 500_000_000)].slice(
        0,
        ageMs === 0 ? 3 : 2,
      ),
      new Date(end + ageMs).toISOString(),
    ),
  )
}

test('property: causal SPY headwind never adds leverage or uses an unfinished bar; stale evidence is neutral', () => {
  checkProperty(
    'v47-spy',
    fc.property(
      fc.boolean(),
      fc.integer({ min: 0, max: 400 }),
      fc.integer({ min: 1, max: 100_000 }),
      (short, bps, shares) => {
        const signed = short ? bps : -bps
        const context = spy(signed)
        const direction = short ? 'short' : 'long'
        const multiplierBps = context[direction].multiplierBps
        expect(multiplierBps).toBe(10_000 - 500 * Math.min(10, Math.max(0, bps - 5)))
        expect(context[short ? 'long' : 'short'].multiplierBps).toBe(10_000)
        expect(spy(signed, 120_000)[direction].multiplierBps).toBe(multiplierBps)
        expect(spy(signed, 120_001)[direction]).toEqual({ regime: 'BENCHMARK_UNAVAILABLE', multiplierBps: 10_000 })
        const funded = applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: BigInt(shares) * quantityScale,
          multiplierBps,
        })
        const whole = (BigInt(shares) * BigInt(multiplierBps)) / 10_000n
        expect(funded).toBe((whole === 0n ? 1n : whole) * quantityScale)
        expect(funded).toBeLessThanOrEqual(BigInt(shares) * quantityScale)
      },
    ),
    250,
  )
})

test('property: BE30 cannot fire early, loosen protection, alter the target or accept a partial fill', () => {
  checkProperty(
    'v47-be30',
    fc.property(
      fc.constantFrom('LONG' as const, 'SHORT' as const),
      fc.integer({ min: 0, max: 60 }),
      fc.integer({ min: 50, max: 300 }),
      (side, bps, price) => {
        const snapshot = be30Snapshot(side, bps, price)
        const command = Result.getOrThrow(makeBe30Command(be30Basis, snapshot))
        expect(command !== null).toBe(bps >= 30)
        expect(
          Result.isFailure(
            makeBe30Command(be30Basis, { ...snapshot, entry: { ...snapshot.entry, filledQuantityAtoms: 1n } }),
          ),
        ).toBe(true)
        if (command === null) return
        const { plan } = Result.getOrThrow(reproduceBe30Plan(command))
        const sign = side === 'LONG' ? 1n : -1n
        const offset = sign * (plan.request.stopPriceMicros - snapshot.entry.priceMicros)
        expect(offset).toBeGreaterThanOrEqual(snapshot.feeSlippageBufferMicros)
        expect(offset).toBeLessThan(snapshot.feeSlippageBufferMicros + 10_000n)
        expect(sign * (plan.request.stopPriceMicros - plan.request.currentStopPriceMicros)).toBeGreaterThan(0n)
        expect(plan.request.takeProfitLimitPriceMicros).toBe(snapshot.protection.takeProfit?.priceMicros)
        expect(Result.isFailure(reproduceBe30Plan({ ...command, stopPriceMicros: '1' }))).toBe(true)
      },
    ),
    250,
  )
}, 120_000)

test('property: both PNG stages fit the transport budgets with every admissible long and short setup funded', () => {
  const verify = (count: number, noise: readonly number[]) => {
    const chart = Result.getOrThrow(
      makeNativeChartEvidence({
        symbol: 'AAPL',
        windowEndAt: '2026-11-24T17:00:00.000Z',
        bars: Array.from({ length: count }, (_, i) => {
          const minuteBeforeWindowEnd = count - i
          const n = noise[i % noise.length] ?? 0
          const volume = 100 + n
          const delta = n / 1000
          if (minuteBeforeWindowEnd > 3)
            return {
              minuteBeforeWindowEnd,
              high: minuteBeforeWindowEnd === 5 ? 105 : 101 + delta,
              low: minuteBeforeWindowEnd === 4 ? 97 : 99 - delta,
              open: 99.25 + delta,
              close: 100.75 - delta,
              volume,
            }
          return minuteBeforeWindowEnd === 1
            ? { minuteBeforeWindowEnd, high: 100.1, low: 99.55, open: 99.78, close: 100, volume }
            : { minuteBeforeWindowEnd, low: 98, high: 99.97, open: 99, close: 99.94, volume }
        }),
      }),
    )
    const presence = { status: 'ASSESSED', probability: 0.95 } as const
    const anchor = (minute: number) => {
      const bar = chart.bars.at(-minute)
      if (!bar) throw new Error('Missing anchor')
      return { ...presence, barId: bar.id }
    }
    const assessments = {
      schemaVersion: 'bayn.chart-assessments.v4' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: { presence, anchor: anchor(4) },
      resistance: { presence, anchor: anchor(5) },
      base: { presence, first: anchor(3), last: anchor(2) },
    }
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '100000000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '250000000000',
    }
    const input = {
      ...funding,
      chart,
      protocol: defaultJevProtocolDocument,
      assessments,
      bidMicros: BigInt(funding.bidMicros),
      askMicros: BigInt(funding.askMicros),
      displayedBidQuantityAtoms: BigInt(funding.displayedBidQuantityAtoms),
    }
    const economics = Result.getOrThrow(jevEntryEconomics({ ...input, feeAt: chart.windowEndAt, symbol: chart.symbol }))
    if (economics === null) throw new Error('Missing economics')
    const longs = Result.getOrThrow(makeEntryProposals({ ...input, economics }))
    const shorts = Result.getOrThrow(makeShortEntryProposals(input))
    const proposals = [...longs.proposals, ...shorts]
    expect(proposals.map((p) => p.source.setup)).toEqual([
      EntrySetup.SupportRecovery,
      EntrySetup.BaseBreakout,
      ShortEntrySetup.ResistanceRejection,
    ])
    const visual = Result.getOrThrow(buildChartJevRequest({ chart, funding, protocol: input.protocol }))
    const stage2 = Result.getOrThrow(
      makeCompositeEntryJudgmentRequest({
        model: input.protocol.model,
        chart,
        assessments,
        proposals,
        funding,
        macro: spy(10),
        expectedBarCount: count,
      }),
    )
    if (stage2 === null) throw Error('Missing composite request')
    expect(Object.keys(visual.request.questions)).toHaveLength(6)
    expect(Object.keys(stage2.request.questions)).toHaveLength(16)
    for (const stage of [visual, stage2]) {
      expect(Object.keys(stage.request.questions).length).toBeLessThanOrEqual(32)
      expect(Buffer.byteLength(stage.body)).toBeLessThanOrEqual(128_000)
      expect(Object.keys(stage.request.assets ?? {})).toEqual(['bayn_chart_image_' + chart.pngHash])
    }
  }
  verify(30, [100, 500, 750])
  verify(120, [50, 900, 300])
  checkProperty(
    'v47-transport',
    fc.property(
      fc.integer({ min: 5, max: 120 }),
      fc.array(fc.integer({ min: 0, max: 999 }), { minLength: 1, maxLength: 120 }),
      verify,
    ),
    40,
  )
}, 120_000)

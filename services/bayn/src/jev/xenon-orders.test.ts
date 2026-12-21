import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { OrderSide, OrderType, TimeInForce } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { protectedEntryBuyPriceCeilings, protectedEntrySellPriceFloors } from '../strategy/runtime-decision'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { compileJevEntry } from './runtime'
import { nativeJevDecisionEvidence } from './native.test-support'
import { xenonEntryFixture } from './xenon-entry.test-support'

const fixture = (shortAllowed: boolean, minute = 1, bidSize = 1_000) => {
  const { snapshot, observation, protocol } = xenonEntryFixture(shortAllowed, minute, bidSize)
  const evidence = nativeJevDecisionEvidence({ observation, protocol })
  const target = Result.getOrThrow(decideJevEntry(evidence))
  return { snapshot, target }
}

for (const short of [false, true]) {
  test(`Jev v58 restores a deterministic Xenon ${short ? 'short' : 'long'} and compiles its funded bracket`, () => {
    const { snapshot, target } = fixture(short)
    expect(target.evidence.batchPlan.candidates.every((candidate) => candidate.status === 'EXCLUDED')).toBe(true)
    expect(target.selectedSymbols).toHaveLength(1)
    const symbol = target.selectedSymbols[0]!
    const plan = target.exitPolicy.plans[symbol]!
    expect(plan.levels.source.setup).toBe('XENON_V2D')
    expect(plan.levels.maximumHoldingMinutes).toBe(119)
    expect(Math.sign(target.targetWeights[symbol]!)).toBe(short ? -1 : 1)
    const parsed = Schema.decodeUnknownSync(JevEntryTargetSchema)(JSON.parse(JSON.stringify(target)))
    const compiled = Result.getOrThrow(compileJevEntry(parsed, snapshot, snapshot))
    const quantity = BigInt((short ? compiled.maximumSellQuantityAtoms : compiled.maximumBuyQuantityAtoms)[symbol]!)
    expect(quantity).toBeGreaterThan(0n)
    expect(quantity).toBeLessThanOrEqual(BigInt(plan.maximumQuantityAtoms))
    const limit = (short ? protectedEntrySellPriceFloors(parsed) : protectedEntryBuyPriceCeilings(parsed))[symbol]!
    expect(limit).toBe(short ? 100_150_000n : 100_250_000n)
    const pricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol,
        side: short ? OrderSide.Sell : OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: quantity,
        referencePriceMicros: BigInt((short ? compiled.bidPriceMicros : compiled.askPriceMicros)[symbol]!),
        limitSlippageBps: BigInt(parsed.evidence.observation.protocol.maximumEntryLimitSlippageBps),
        ...(short ? { minimumSellPriceMicros: limit } : { maximumBuyPriceMicros: limit }),
      }),
    )
    expect(pricing.expectedExecutionPriceMicros).toBe(limit)
    expect((quantity * limit) / 1_000_000_000n).toBeLessThanOrEqual(36_000_000_000n)
    expect(BigInt(plan.levels.stopPriceMicros) > limit).toBe(short)
    expect(BigInt(plan.levels.profitLimitPriceMicros) > limit).toBe(!short)
    const quote = snapshot.latestQuotes[symbol]!
    const drift = short ? -0.07 : 0.07
    const drifted = {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [symbol]: { ...quote, bidPrice: quote.bidPrice + drift, askPrice: quote.askPrice + drift },
      },
    }
    expect(compileJevEntry(parsed, snapshot, drifted)).toMatchObject({
      failure: { message: expect.stringContaining('Xenon entry quote drift') },
    })
    const tampered = JSON.parse(JSON.stringify(target))
    tampered.exitPolicy.plans[symbol].levels.source.tag = 'P2_MID_ETF'
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(tampered))).toBe(true)
  })
}

test('Jev v58 reaches the afternoon Xenon basket using completed bars and a 149 minute hold', () => {
  const { snapshot, target } = fixture(false, 180)
  expect(target.selectedSymbols).toHaveLength(1)
  const symbol = target.selectedSymbols[0]!
  const plan = target.exitPolicy.plans[symbol]!
  expect(plan.levels.source).toMatchObject({ setup: 'XENON_V2D', tag: 'P2_MID_SEMI' })
  expect(plan.levels.maximumHoldingMinutes).toBe(149)
  const compiled = Result.getOrThrow(compileJevEntry(target, snapshot, snapshot))
  expect(BigInt(compiled.maximumBuyQuantityAtoms[symbol]!)).toBeGreaterThan(0n)
})

test('Jev v58 cannot open a new cycle from a prior minute of Xenon signals', () => {
  const { target } = fixture(true, 2)
  expect(target.selectedSymbols).toEqual([])
  expect(target.exitPolicy.plans).toEqual({})
})

test('Jev v58 excludes the short hedge when the broker quote lacks depth', () => {
  const { target } = fixture(true, 1, 1)
  const symbol = target.selectedSymbols[0]!
  expect(target.targetWeights[symbol]).toBeGreaterThan(0)
  expect(Object.values(target.entryPlanRejections)).toContain('NO_FUNDED_CANDIDATES')
})

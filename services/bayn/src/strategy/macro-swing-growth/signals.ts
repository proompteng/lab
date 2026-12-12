import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import {
  IsoDateSchema,
  PositiveFiniteSchema,
  Sha256Schema,
  strictParseOptions,
  StrictNonEmptyStringSchema,
} from '../../schemas'
import { EpochMs } from '../macro-etf-core/signals'
import {
  asset,
  AssetSchema,
  decodeMacroSwingGrowthPolicy,
  failure,
  parameters as p,
  positionCap,
  universe,
  validAllocation,
} from './policy'

const clip = (x: number, low = 0, high = 1) => Math.max(low, Math.min(x, high))
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0)
const denominator = (x: number) => clip(x, 1e-14, 1e12)
const at = <A>(xs: readonly A[], i: number): A => {
  const value = xs[i]
  if (value === undefined) throw new RangeError(`Unbound macro swing vector index ${i}`)
  return value
}

const variance = (returns: readonly number[]) => {
  const mean = sum(returns) / returns.length
  const squares = returns.reduce((total, value) => total + (value - mean) ** 2, 0)
  return (p.annualSessions * squares) / (returns.length - 1)
}
const volatility = (returns: readonly number[]) =>
  Math.sqrt(p.fastVarianceShare * variance(returns.slice(-20)) + (1 - p.fastVarianceShare) * variance(returns))

type Closes = readonly (readonly (number | null)[])[]
const observation = (prefix: Closes, i: number) => {
  const prices: number[] = []
  for (let t = prefix.length - 1; t >= 0; t--) {
    const close = at(at(prefix, t), i)
    if (close === null) break
    prices.push(close)
  }
  if (prices.length < (i < asset.NVDA ? p.etfCloses : p.stockCloses)) return Result.succeed(null)

  const daily = Array.from({ length: p.etfCloses - 1 }, (_, t) => at(prices, t) / at(prices, t + 1) - 1).reverse()
  const sigma = volatility(daily)
  if (!Number.isFinite(sigma)) return failure('Nonfinite macro swing volatility')
  const vol = clip(sigma, p.volatilityFloor, p.volatilityCeiling)
  let score = 0
  let mass = 0
  for (const [j, horizon] of p.horizons.entries()) {
    if (prices.length <= horizon) continue
    const z = (Math.log(at(prices, 0) / at(prices, horizon)) * Math.sqrt(p.annualSessions / horizon)) / vol
    if (!Number.isFinite(z)) return failure('Nonfinite macro swing trend')
    const weight = at(p.trendWeights, j)
    score += weight * clip(z, -3, 3)
    mass += weight
  }
  const z = clip(score / mass, -2, 2)
  return Result.succeed({
    daily,
    vol,
    conviction: clip(p.convictionBase + p.convictionSlope * z),
    relative: Math.exp(p.relativeSlope * z),
  })
}

// Only the trailing completed closes enter the signal. No opening price, current bar or future eligibility.
const nextWeights = (prefix: Closes) =>
  Result.gen(function* () {
    const marks: Result.Result.Success<ReturnType<typeof observation>>[] = []
    for (const i of universe.keys()) marks.push(yield* observation(prefix, i))
    const equity = marks.slice(asset.SPY, asset.DBC).flatMap((m) => (m === null ? [] : [m.conviction]))
    const breadth = equity.length === 0 ? 0 : sum(equity) / equity.length
    const [market, emerging] = p.canaries
    const spy = at(marks, asset[market])
    const em = at(marks, asset[emerging])?.conviction ?? breadth
    const on = spy === null ? 0 : clip(0.5 * spy.conviction + 0.25 * em + 0.25 * breadth)
    const growth = marks.slice(asset.NVDA).some((m) => m !== null) ? p.equityBudget * on * p.growthShare : 0

    const budget = Array<number>(universe.length).fill(0)
    const assign = (offset: number, priors: readonly number[], total: number) => {
      const scores = priors.map((prior, i) => prior * (at(marks, offset + i)?.relative ?? 0))
      const mass = denominator(sum(scores))
      scores.forEach((score, i) => {
        budget[offset + i] = total * (score / mass) * (at(marks, offset + i)?.conviction ?? 0)
      })
    }
    const international = (1 - p.spyShare) / 3
    assign(asset.SPY, [p.spyShare, international, international, international], p.equityBudget * on - growth)
    budget[asset.DBC] = p.commodityBudget * (at(marks, asset.DBC)?.conviction ?? 0)
    assign(asset.GLD, p.havenPriors, p.defenseBase + p.defenseBoost * (1 - on))
    assign(asset.NVDA, Array<number>(universe.length - asset.NVDA).fill(1), growth)

    const projectedVolatility = (weights: readonly number[]) => {
      const projected = Array<number>(p.etfCloses - 1).fill(0)
      for (const [i, mark] of marks.entries()) {
        if (mark === null) continue
        const weight = at(weights, i)
        mark.daily.forEach((r, j) => {
          projected[j] = at(projected, j) + weight * r
        })
      }
      return volatility(projected)
    }
    const raw = marks.map((mark, i) => (mark === null ? 0 : at(budget, i) / mark.vol))
    const capacity = p.grossCap * clip(2 * sum(budget))
    const sigma = projectedVolatility(raw)
    const scale = Math.min(p.targetVolatility / denominator(sigma), capacity / denominator(sum(raw)))
    const capped = raw.map((weight, i) => Math.min(weight * scale, positionCap(i)))
    const sector = clip(p.growthCap / denominator(sum(capped.slice(asset.NVDA))))
    const scaled = capped.map((weight, i) => (i < asset.NVDA ? weight : weight * sector))
    // Capping an offsetting position can raise portfolio volatility.
    const check = projectedVolatility(scaled)
    const correction = clip(p.targetVolatility / denominator(check))
    const weights = scaled.map((weight) => weight * correction)
    if (!Number.isFinite(sigma) || !Number.isFinite(check) || !validAllocation(weights))
      return yield* failure('Invalid macro swing allocation')
    return Object.freeze(weights)
  })

export const PriceVector = Schema.Array(Schema.NullOr(PositiveFiniteSchema)).check(
  Schema.makeFilter((row) => row.length === universe.length),
)
export const OrderedUniverse = Schema.Array(AssetSchema).check(
  Schema.makeFilter((symbols) => symbols.length === universe.length && symbols.every((s, i) => s === universe[i])),
)
const Tape = Schema.Struct({ universe: OrderedUniverse, closes: Schema.NonEmptyArray(PriceVector) })

/** Offline only. Explicit nulls break contiguous history. Row t targets open t, including the cold start in cash. */
export const replayMacroSwingGrowthSignals = (policy: unknown, input: unknown) =>
  Result.gen(function* () {
    yield* decodeMacroSwingGrowthPolicy(policy)
    const tape = Schema.decodeUnknownResult(Tape, strictParseOptions)(input)
    if (Result.isFailure(tape)) return yield* failure('Invalid macro swing replay tape', tape.failure)
    const { closes } = tape.success
    const weights = []
    for (const t of closes.keys()) weights.push(yield* nextWeights(closes.slice(Math.max(0, t - p.stockCloses), t)))
    return Object.freeze(weights)
  })

const Session = Schema.Struct({ date: IsoDateSchema, openAt: EpochMs, closeAt: EpochMs })
const Close = Schema.Struct({
  symbol: AssetSchema,
  date: IsoDateSchema,
  close: PositiveFiniteSchema,
  availableAt: EpochMs,
})
const Evidence = Schema.Struct({
  asOf: EpochMs,
  snapshotHash: Sha256Schema,
  snapshot: Schema.Struct({
    schema: Schema.Literal('bayn.macro-swing-growth-close-snapshot.v1'),
    datasetVersion: StrictNonEmptyStringSchema,
    adjustment: Schema.Literal('all'),
    calendar: Schema.Array(Session),
    bars: Schema.Array(Schema.Array(Close)),
  }),
})

/** A production observation needs the complete roster and full rolling window, unlike historical cold starts. */
export const computeMacroSwingGrowthSignal = (policy: unknown, input: unknown) =>
  Result.gen(function* () {
    const { hash } = yield* decodeMacroSwingGrowthPolicy(policy)
    const evidence = Schema.decodeUnknownResult(Evidence, strictParseOptions)(input)
    if (Result.isFailure(evidence)) return yield* failure('Invalid macro swing close evidence', evidence.failure)
    const { asOf, snapshot, snapshotHash } = evidence.success
    const { bars, calendar } = snapshot
    if (bars.length < p.stockCloses || calendar.length !== bars.length + 1)
      return yield* failure('Expected 201 or more complete sessions and one next open')
    const signal = at(calendar, bars.length - 1)
    const execution = at(calendar, bars.length)
    if (asOf < signal.closeAt || asOf > execution.openAt) return yield* failure('Outside next-open decision window')
    for (const [t, session] of calendar.entries()) {
      if (
        session.openAt >= session.closeAt ||
        new Date(session.openAt).toISOString().slice(0, 10) !== session.date ||
        new Date(session.closeAt).toISOString().slice(0, 10) !== session.date ||
        (t > 0 && at(calendar, t - 1).date >= session.date)
      )
        return yield* failure(`Invalid macro swing session: ${session.date}`)
    }
    const closes: number[][] = []
    for (const [t, rows] of bars.entries()) {
      const session = at(calendar, t)
      const cutoff = Math.min(asOf, at(calendar, t + 1).openAt)
      const prices = Array<number>(universe.length).fill(0)
      for (const row of rows) {
        const i = asset[row.symbol]
        if (
          row.date !== session.date ||
          row.availableAt < session.closeAt ||
          row.availableAt > cutoff ||
          prices[i] !== 0
        )
          return yield* failure(`Unbound, late or duplicate close: ${row.symbol} ${row.date}`)
        prices[i] = row.close
      }
      if (prices.includes(0)) return yield* failure(`Incomplete macro swing close: ${session.date}`)
      closes.push(prices)
    }
    const digest = canonicalHashV1Result(snapshot)
    if (Result.isFailure(digest) || digest.success !== snapshotHash)
      return yield* failure('Close snapshot SHA-256 mismatch')
    const weights = yield* nextWeights(closes.slice(-p.stockCloses))
    return Object.freeze({
      policyHash: hash,
      signalDate: signal.date,
      signalCloseAt: signal.closeAt,
      executionDate: execution.date,
      executionOpenAt: execution.openAt,
      weights,
    })
  })

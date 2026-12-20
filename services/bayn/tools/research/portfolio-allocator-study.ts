import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { Result, Schema } from 'effect'

import { sha256 } from '@/src/hash'
import {
  IntradayAlphaFilterCandidateSchema,
  IntradayAlphaSide,
  defaultIntradayAlphaFilterPolicyHash,
  evaluateIntradayAlphaFilter,
} from '@/src/jev/intraday-alpha-filter'
import {
  PortfolioRiskSymbolSchema,
  allocatePortfolioRisk,
  defaultPortfolioRiskPolicy,
  evaluateIntradayDrawdownThrottle,
  portfolioRiskBalances,
  portfolioRiskPolicyHash,
  portfolioShortCollateralBps,
  type IntradayDrawdownState,
  type PortfolioRiskBook,
  type PortfolioRiskCandidate,
  type PortfolioRiskPolicy,
  type PortfolioRiskPosition,
} from '@/src/jev/portfolio-risk-allocator'
import { RiskParitySide } from '@/src/jev/risk-parity-sizing'
import { quantityScale } from '@/src/quantity'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  UtcInstantSchema,
  strictParseOptions,
} from '@/src/schemas'
import { accountTradingDate } from '@/src/time'
import { dailySharpe, mean, quantile } from '@/tools/midday-research-statistics'

const BPS = 10_000n
const MINUTE_MS = 60_000
const HOLD_MINUTES = 45
const SESSIONS_PER_YEAR = 252
const BOOTSTRAP_DRAWS = 2_000
const BOOTSTRAP_SEED = 0x4241594e
const BOOTSTRAP_MEAN_BLOCK = 3

const QuoteSchema = Schema.Struct({
  symbol: PortfolioRiskSymbolSchema,
  bidMicros: PositiveMicrosSchema,
  askMicros: PositiveMicrosSchema,
})

const {
  evaluatedAt: _evaluatedAt,
  lastSameSideStopAt: _lastStop,
  ...alphaFields
} = IntradayAlphaFilterCandidateSchema.fields
const CandidateSchema = Schema.Struct({
  ...alphaFields,
  symbol: PortfolioRiskSymbolSchema,
  plannedEntryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  targetPriceMicros: PositiveMicrosSchema,
})

export const PortfolioAllocatorStudyTapeSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-portfolio-allocator-tape.v1'),
  tapeKind: Schema.Literals(['historical', 'synthetic']),
  initialEquityMicros: PositiveMicrosSchema,
  additionalCostBpsPerSide: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(100)),
  sessions: Schema.Array(
    Schema.Struct({
      date: IsoDateSchema,
      regularOpenAt: UtcInstantSchema,
      regularCloseAt: UtcInstantSchema,
      frames: Schema.Array(
        Schema.Struct({
          observedAt: UtcInstantSchema,
          quotes: Schema.Array(QuoteSchema),
          candidates: Schema.Array(CandidateSchema),
        }),
      ).check(Schema.isMinLength(2), Schema.isMaxLength(391)),
    }),
  ).check(Schema.isMinLength(1)),
})
type Tape = typeof PortfolioAllocatorStudyTapeSchema.Type
type Symbol = PortfolioRiskCandidate['symbol']
type Quote = { readonly bid: bigint; readonly ask: bigint; readonly buy: bigint; readonly sell: bigint }

const sign = (side: RiskParitySide): bigint => (side === RiskParitySide.Long ? 1n : -1n)
const requireQuote = (quotes: ReadonlyMap<Symbol, Quote>, symbol: Symbol, at: string): Quote => {
  const quote = quotes.get(symbol)
  if (quote === undefined) throw new Error(`${at}: missing executable quote for ${symbol}`)
  return quote
}

const prepareSessions = (tape: Tape) => {
  const cost = BigInt(tape.additionalCostBpsPerSide)
  let previousDate = ''
  return tape.sessions.map((session) => {
    const open = Date.parse(session.regularOpenAt)
    const close = Date.parse(session.regularCloseAt)
    if (
      session.date <= previousDate ||
      accountTradingDate(session.regularOpenAt) !== session.date ||
      accountTradingDate(session.regularCloseAt) !== session.date ||
      open % MINUTE_MS !== 0 ||
      close - open !== (session.frames.length - 1) * MINUTE_MS
    )
      throw new Error(`${session.date}: expected ordered session dates with a complete regular-session minute grid`)
    previousDate = session.date
    const frames = session.frames.map(({ observedAt, quotes, candidates }, minute) => {
      if (Date.parse(observedAt) !== open + minute * MINUTE_MS)
        throw new Error(`${observedAt}: missing or unordered minute in ${session.date}`)
      const closing = minute === session.frames.length - 1
      if (closing && candidates.length > 0) throw new Error(`${observedAt}: entries at the close are not allowed`)

      const bySymbol = new Map<Symbol, Quote>()
      for (const { symbol, bidMicros, askMicros } of quotes) {
        const bid = BigInt(bidMicros)
        const ask = BigInt(askMicros)
        const buy = (ask * (BPS + cost) + BPS - 1n) / BPS
        const sell = (bid * (BPS - cost)) / BPS
        if (bySymbol.has(symbol) || ask < bid || sell <= 0n)
          throw new Error(`${observedAt}: duplicate, crossed or non-executable quote for ${symbol}`)
        bySymbol.set(symbol, { bid, ask, buy, sell })
      }

      const seen = new Set<Symbol>()
      let filterRejections = 0
      let unavailableEntries = 0
      const eligible = candidates.flatMap(
        ({ plannedEntryPriceMicros, stopPriceMicros, targetPriceMicros, ...alpha }) => {
          if (seen.has(alpha.symbol)) throw new Error(`${observedAt}: duplicate entry candidate for ${alpha.symbol}`)
          seen.add(alpha.symbol)
          const quote = requireQuote(bySymbol, alpha.symbol, observedAt)
          const side = alpha.side === IntradayAlphaSide.Long ? RiskParitySide.Long : RiskParitySide.Short
          const direction = sign(side)
          const planned = BigInt(plannedEntryPriceMicros)
          const stop = BigInt(stopPriceMicros)
          const target = BigInt(targetPriceMicros)
          if ((planned - stop) * direction <= 0n || (target - planned) * direction <= 0n)
            throw new Error(`${observedAt}: invalid planned bracket for ${alpha.symbol}`)

          const decision = Result.getOrThrow(evaluateIntradayAlphaFilter({ ...alpha, evaluatedAt: observedAt }))
          if (!decision.admitted) {
            filterRejections++
            return []
          }
          const entryPrice = side === RiskParitySide.Long ? quote.buy : quote.sell
          const plannedAtoms = BigInt(alpha.plannedTargetQuantityAtoms)
          const depth = BigInt(alpha.displayedBidQuantityAtoms)
          const maximumShares =
            (side === RiskParitySide.Short && depth < plannedAtoms ? depth : plannedAtoms) / quantityScale
          if (maximumShares === 0n || (target - entryPrice) * direction <= 0n || stopTouched(side, stop, quote)) {
            unavailableEntries++
            return []
          }
          const candidate: PortfolioRiskCandidate = {
            symbol: alpha.symbol,
            side,
            plannedEntryPriceMicros,
            effectiveEntryPriceMicros: entryPrice.toString(),
            stopPriceMicros,
            maximumShares: maximumShares.toString(),
          }
          return [{ candidate, target, stop, entryPrice }]
        },
      )
      return { observedAt, quotes: bySymbol, eligible, filterRejections, unavailableEntries, minute, closing }
    })
    return { date: session.date, frames }
  })
}

type Session = ReturnType<typeof prepareSessions>[number]
type Frame = Session['frames'][number]
type OpenPosition = {
  readonly position: PortfolioRiskPosition
  readonly shares: bigint
  readonly entryPrice: bigint
  readonly stop: bigint
  readonly target: bigint
  readonly entryMinute: number
}
type Drawdown = { readonly loss: bigint; readonly peak: bigint }

const updatedDrawdown = (worst: Drawdown, peak: bigint, equity: bigint): Drawdown => {
  const loss = peak - equity
  return loss * worst.peak > worst.loss * peak ? { loss, peak } : worst
}
const ratio = (n: bigint, d: bigint): number => {
  const value = Number(n) / Number(d)
  if (!Number.isFinite(value)) throw new Error('Equity ratio is outside the statistical reporting range')
  return value
}
const liquidationPrice = (side: RiskParitySide, quote: Quote) => (side === RiskParitySide.Long ? quote.sell : quote.buy)

const stopTouched = (side: RiskParitySide, stop: bigint, quote: Quote): boolean =>
  side === RiskParitySide.Long ? quote.bid <= stop : quote.ask >= stop

const exitAt = (held: OpenPosition, frame: Frame, quote: Quote) => {
  if (held.entryMinute === frame.minute) return null
  const side = held.position.side
  const price = liquidationPrice(side, quote)
  if (stopTouched(side, held.stop, quote)) return { reason: 'stop', fill: price } as const
  if ((price - held.target) * sign(side) >= 0n) return { reason: 'target', fill: held.target } as const
  if (frame.closing) return { reason: 'close', fill: price } as const
  return frame.minute - held.entryMinute >= HOLD_MINUTES ? ({ reason: 'time', fill: price } as const) : null
}

const replay = (sessions: readonly Session[], initialEquity: bigint, policy: PortfolioRiskPolicy) => {
  let cash = initialEquity
  let peak = cash
  let worst: Drawdown = { loss: 0n, peak }
  let maxDrawdownMicros = 0n
  let peakSlots = 0
  let peakShortCollateral = 0n
  const rejections = new Map<string, number>()
  const exits = { stop: 0, target: 0, time: 0, close: 0 }

  const measured = sessions.map(({ date, frames }) => {
    const opening = cash
    let low = cash
    let high = cash
    let drawdown: Drawdown = { loss: 0n, peak: cash }
    let session: IntradayDrawdownState = { highWaterEquityMicros: cash.toString(), halted: false }
    let realized = 0n
    let entries = 0
    let minimumRiskMultiplierBps = 10_000
    const open = new Map<Symbol, OpenPosition>()

    const mark = (frame: Frame): PortfolioRiskBook => {
      let unrealized = 0n
      const positions: PortfolioRiskPosition[] = []
      for (const [symbol, held] of open) {
        const side = held.position.side
        const quote = requireQuote(frame.quotes, symbol, frame.observedAt)
        // Once a modeled exit is due, value it at its fill, not at an unattainable better mark.
        const price = exitAt(held, frame, quote)?.fill ?? liquidationPrice(side, quote)
        const rawRiskToStop = (price - held.stop) * sign(side) * held.shares
        const remainingRiskToStop = rawRiskToStop > 0n ? rawRiskToStop : 0n
        const entryRisk = BigInt(held.position.stopRiskMicros)
        const boundedStopRisk = remainingRiskToStop < entryRisk ? remainingRiskToStop : entryRisk
        unrealized += (price - held.entryPrice) * sign(side) * held.shares
        positions.push({
          ...held.position,
          notionalMicros: (price * held.shares).toString(),
          stopRiskMicros: boundedStopRisk.toString(),
        })
      }
      if (cash < 0n) throw new Error(`${frame.observedAt}: cash exhausted after settlement`)
      const book = { cashMicros: cash.toString(), buyingPowerMicros: cash.toString(), positions }
      const valued = Result.getOrThrow(portfolioRiskBalances(book))
      const equity = valued.equityMicros
      if (equity !== opening + realized + unrealized) throw new Error(`${frame.observedAt}: capital did not reconcile`)
      if (valued.availableCashMicros < 0n || equity <= 0n)
        throw new Error(`${frame.observedAt}: insolvency or 150% collateral shortfall at mark`)

      if (equity > peak) peak = equity
      if (peak - equity > maxDrawdownMicros) maxDrawdownMicros = peak - equity
      worst = updatedDrawdown(worst, peak, equity)
      if (equity > high) high = equity
      if (equity < low) low = equity
      drawdown = updatedDrawdown(drawdown, high, equity)
      const throttle = Result.getOrThrow(evaluateIntradayDrawdownThrottle(session, equity.toString(), policy))
      session = throttle.state
      minimumRiskMultiplierBps = Math.min(minimumRiskMultiplierBps, Number(throttle.riskMultiplierBpsFloor))
      if (open.size > peakSlots) peakSlots = open.size
      if (valued.shortCollateralMicros > peakShortCollateral) peakShortCollateral = valued.shortCollateralMicros
      return { ...book, buyingPowerMicros: valued.availableCashMicros.toString() }
    }

    for (const frame of frames) {
      let book = mark(frame)
      let closed = false
      for (const [symbol, held] of open) {
        const side = held.position.side
        const direction = sign(side)
        const quote = requireQuote(frame.quotes, symbol, frame.observedAt)
        const exit = exitAt(held, frame, quote)
        if (exit === null) continue
        const { reason, fill } = exit
        cash += fill * held.shares * direction
        realized += (fill - held.entryPrice) * held.shares * direction
        exits[reason]++
        open.delete(symbol)
        closed = true
      }
      if (closed) book = mark(frame)
      for (const { candidate, entryPrice, stop, target } of frame.eligible) {
        const decision = Result.getOrThrow(allocatePortfolioRisk(book, candidate, session, policy))
        session = decision.throttle.state
        if (!decision.admitted) {
          rejections.set(decision.reason, (rejections.get(decision.reason) ?? 0) + 1)
          continue
        }
        const shares = BigInt(decision.shares)
        const position = decision.nextBook.positions.at(-1)
        cash -= shares * entryPrice * sign(candidate.side)
        if (position?.symbol !== candidate.symbol || cash !== BigInt(decision.nextBook.cashMicros))
          throw new Error(`${frame.observedAt}: reservation did not reconcile to the entry fill`)
        const reserved = Result.getOrThrow(portfolioRiskBalances(decision.nextBook))
        if (reserved.shortCollateralMicros > peakShortCollateral) peakShortCollateral = reserved.shortCollateralMicros
        open.set(candidate.symbol, {
          position,
          shares,
          entryPrice,
          stop,
          target,
          entryMinute: frame.minute,
        })
        entries++
        book = mark(frame)
      }
    }
    if (open.size !== 0 || cash - opening !== realized) throw new Error(`${date}: book must close flat and reconciled`)
    return {
      date,
      opening,
      closing: cash,
      high,
      low,
      drawdown,
      entries,
      halted: session.halted,
      minimumRiskMultiplierBps,
    }
  })
  return {
    measured,
    endingEquity: cash,
    worst,
    maxDrawdownMicros,
    peakSlots,
    peakShortCollateral,
    rejections: Object.fromEntries(rejections),
    exits,
  }
}

const metricKeys = ['sharpe', 'calmar', 'maxDrawdown', 'returnOnEquity'] as const
type Metric = (typeof metricKeys)[number]
type Metrics = Readonly<Record<Metric, number | null>>
const finite = (value: number): number | null => (Number.isFinite(value) ? value : null)
const logRatio = (value: bigint, base: bigint, change = ratio(value - base, base)): number =>
  change > -1 ? Math.log1p(change) : Math.log(ratio(value, base))

const pathMetrics = (returns: readonly number[], logGrowth: number, maxDrawdown: number): Metrics => {
  const sharpe = returns.every((value) => value === returns[0]) ? null : dailySharpe(returns)
  return {
    sharpe: sharpe === null ? null : finite(sharpe * Math.sqrt(SESSIONS_PER_YEAR)),
    calmar:
      maxDrawdown === 0 ? null : finite(Math.expm1((logGrowth * SESSIONS_PER_YEAR) / returns.length) / maxDrawdown),
    maxDrawdown,
    returnOnEquity: finite(Math.expm1(logGrowth)),
  }
}

const prepareReturns = (measured: ReturnType<typeof replay>['measured']) =>
  measured.map(({ opening, closing, high, low, drawdown }) => {
    const change = ratio(closing - opening, opening)
    return {
      change,
      logGrowth: logRatio(closing, opening, change),
      logHigh: logRatio(high, opening),
      logLow: logRatio(low, opening),
      drawdown: ratio(drawdown.loss, drawdown.peak),
    }
  })
type Returns = ReturnType<typeof prepareReturns>

const scorePath = (series: Returns, order: readonly number[]): Metrics => {
  let peak = 0
  let equity = 0
  let maxDrawdown = 0
  const returns = order.map((index) => {
    const day = series[index]
    if (day === undefined) throw new Error('Resample index is outside the session series')
    // An inherited peak can precede this session's low even when the session's own high follows it.
    maxDrawdown = Math.max(maxDrawdown, day.drawdown, -Math.expm1(Math.min(0, equity + day.logLow - peak)))
    peak = Math.max(peak, equity + day.logHigh)
    equity += day.logGrowth
    return day.change
  })
  return pathMetrics(returns, equity, maxDrawdown)
}

const interval = (values: readonly (number | null)[]) => {
  const defined = values.filter((value): value is number => value !== null)
  return { defined: defined.length, p025: quantile(defined, 0.025), p975: quantile(defined, 0.975) }
}
const difference = (a: number | null, b: number | null) => (a === null || b === null ? null : finite(a - b))

// Politis & Romano (1994), https://doi.org/10.1080/01621459.1994.10476870.
// Reuse the same circular, geometrically restarted session blocks for every policy.
const bootstrap = (series: readonly Returns[], sessionCount: number) => {
  let seed = BOOTSTRAP_SEED
  const random = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 0x1_0000_0000
  }
  const draws = sessionCount >= 2 ? BOOTSTRAP_DRAWS : 0
  const scores = series.map((returns) => ({ returns, values: [] as Metrics[] }))
  for (let draw = 0; draw < draws; draw++) {
    let index = Math.floor(random() * sessionCount)
    const order = Array.from({ length: sessionCount }, (_, i) => {
      if (i > 0)
        index = random() < 1 / BOOTSTRAP_MEAN_BLOCK ? Math.floor(random() * sessionCount) : (index + 1) % sessionCount
      return index
    })
    for (const { returns, values } of scores) values.push(scorePath(returns, order))
  }
  const baseline = scores[0]?.values
  if (baseline === undefined) throw new Error('Missing bootstrap baseline')
  return {
    draws,
    bands: scores.map(({ values }) => ({
      sharpe: interval(values.map((value) => value.sharpe)),
      calmar: interval(values.map((value) => value.calmar)),
      maxDrawdown: interval(values.map((value) => value.maxDrawdown)),
      returnOnEquity: interval(values.map((value) => value.returnOnEquity)),
      returnOnEquityDeltaVsBaseline: interval(
        values.map((value, i) => {
          const comparator = baseline[i]
          if (comparator === undefined) throw new Error('Bootstrap draw missing its paired baseline')
          return difference(value.returnOnEquity, comparator.returnOnEquity)
        }),
      ),
    })),
  }
}

const selections = ['sharpe', 'calmar'] as const

// Bailey et al., https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf, §2.1.
// Equal chronological blocks maximize coverage, breaking ties toward more splits.
const cscv = (series: readonly Returns[], sessions: number) => {
  const blockCount = [10, 8, 6, 4].filter((n) => n <= sessions).sort((a, b) => (sessions % a) - (sessions % b))[0] ?? 0
  const blockSize = blockCount === 0 ? 0 : Math.floor(sessions / blockCount)
  const covered = blockCount * blockSize
  const summaries = selections.map((metric) => ({ metric, valid: 0, belowMedian: 0, oos: [] as Metrics[] }))
  let splits = 0
  for (let mask = 1; mask < 2 ** blockCount; mask++) {
    const training: number[] = []
    const testing: number[] = []
    for (let index = 0; index < covered; index++) {
      const partition = (mask & (1 << Math.floor(index / blockSize))) !== 0 ? training : testing
      partition.push(index)
    }
    if (training.length !== testing.length) continue
    splits++
    const train = series.map((returns) => scorePath(returns, training))
    const test = series.map((returns) => scorePath(returns, testing))
    for (const summary of summaries) {
      const key = summary.metric
      const trainRanks = train.map((row) => row[key]).filter((value): value is number => value !== null)
      const testRanks = test.map((row) => row[key]).filter((value): value is number => value !== null)
      if (trainRanks.length !== series.length || testRanks.length !== series.length) continue
      const best = Math.max(...trainRanks)
      const winners = test.filter((_, index) => trainRanks[index] === best)
      // Weight tied training winners equally. Use the midrank for ties on the testing half.
      const overfit = winners.filter((winner) => {
        const score = winner[key]
        if (score === null) throw new Error('Valid CSCV split lost its selection score')
        const lower = testRanks.filter((value) => value < score).length
        const ties = testRanks.filter((value) => value === score).length
        return 2 * lower + ties <= series.length
      }).length
      summary.valid++
      summary.belowMedian += overfit / winners.length
      const average = (metric: Metric) => {
        const values = winners.map((winner) => winner[metric]).filter((value): value is number => value !== null)
        return values.length === winners.length ? finite(mean(values)) : null
      }
      summary.oos.push({
        sharpe: average('sharpe'),
        calmar: average('calmar'),
        maxDrawdown: average('maxDrawdown'),
        returnOnEquity: average('returnOnEquity'),
      })
    }
  }

  return {
    blocks: blockCount,
    coveredSessions: covered,
    excludedTailSessions: sessions - covered,
    splits,
    selection: summaries.map(({ metric, valid, belowMedian, oos }) => ({
      metric,
      validSplits: valid,
      probabilityOfBacktestOverfitting: valid === 0 ? null : belowMedian / valid,
      medianTestMetrics: Object.fromEntries(
        metricKeys.map((key) => [
          key,
          quantile(
            oos.flatMap((value) => value[key] ?? []),
            0.5,
          ),
        ]),
      ),
    })),
  }
}

const policyGrid: readonly PortfolioRiskPolicy[] = [1, 2, 3].flatMap((maxConcurrentPositions) =>
  [12, 18, 24].flatMap((riskBudgetBps) =>
    ([1, 2] as const)
      .filter((cap) => cap <= maxConcurrentPositions)
      .flatMap((maxSameDirectionPerCluster) =>
        [80, 40].map((hardHaltDrawdownBps) =>
          Object.freeze({
            ...defaultPortfolioRiskPolicy,
            maxConcurrentPositions,
            riskBudgetBps,
            maxSameDirectionPerCluster,
            hardHaltDrawdownBps,
          }),
        ),
      ),
  ),
)

export const runPortfolioAllocatorStudy = (input: unknown) => {
  const tape = Schema.decodeUnknownSync(PortfolioAllocatorStudyTapeSchema, strictParseOptions)(input)
  const sessions = prepareSessions(tape)
  const initial = BigInt(tape.initialEquityMicros)
  const runs = policyGrid.map((policy) => replay(sessions, initial, policy))
  const series = runs.map((run) => prepareReturns(run.measured))
  const sampled = bootstrap(series, sessions.length)
  const baseline = policyGrid[0]
  if (baseline === undefined) throw new Error('Missing baseline policy')
  return {
    schemaVersion: 'bayn.jev-portfolio-allocator-study.v1',
    tapeKind: tape.tapeKind,
    assumptions: {
      alphaFilterPolicyHash: defaultIntradayAlphaFilterPolicyHash,
      holdMinutes: HOLD_MINUTES,
      markCadenceMinutes: 1,
      additionalCostBpsPerSide: tape.additionalCostBpsPerSide,
      annualizationSessions: SESSIONS_PER_YEAR,
      shortCollateralBps: portfolioShortCollateralBps,
      bootstrapSeed: BOOTSTRAP_SEED,
      bootstrapMeanBlockSessions: BOOTSTRAP_MEAN_BLOCK,
      bootstrapDraws: sampled.draws,
    },
    sessions: sessions.length,
    initialEquityMicros: tape.initialEquityMicros,
    alphaFilterRejections: sessions.reduce(
      (total, session) => total + session.frames.reduce((n, frame) => n + frame.filterRejections, 0),
      0,
    ),
    unavailableEntries: sessions.reduce(
      (total, session) => total + session.frames.reduce((n, frame) => n + frame.unavailableEntries, 0),
      0,
    ),
    baselinePolicyHash: Result.getOrThrow(portfolioRiskPolicyHash(baseline)),
    scenarios: runs.map((run, i) => {
      const policy = policyGrid[i]
      const returns = series[i]
      const bands = sampled.bands[i]
      if (policy === undefined || returns === undefined || bands === undefined)
        throw new Error('Missing replay scenario')
      const maxDrawdown = ratio(run.worst.loss, run.worst.peak)
      const returnOnEquity = ratio(run.endingEquity - initial, initial)
      return {
        policy,
        policyHash: Result.getOrThrow(portfolioRiskPolicyHash(policy)),
        endingEquityMicros: run.endingEquity.toString(),
        netPnlMicros: (run.endingEquity - initial).toString(),
        maxDrawdownMicros: run.maxDrawdownMicros.toString(),
        strictlyBelow150BpsMaxDrawdown: run.worst.loss * BPS < run.worst.peak * 150n,
        peakConcurrentPositions: run.peakSlots,
        peakShortCollateralMicros: run.peakShortCollateral.toString(),
        rejectionCounts: run.rejections,
        exits: run.exits,
        metrics: {
          ...pathMetrics(
            returns.map((day) => day.change),
            logRatio(run.endingEquity, initial, returnOnEquity),
            maxDrawdown,
          ),
          returnOnEquity,
        },
        bootstrap: bands,
        daily: run.measured.map((day) => ({
          date: day.date,
          endEquityMicros: day.closing.toString(),
          netPnlMicros: (day.closing - day.opening).toString(),
          maxDrawdown: ratio(day.drawdown.loss, day.drawdown.peak),
          entries: day.entries,
          halted: day.halted,
          minimumRiskMultiplierBps: day.minimumRiskMultiplierBps,
        })),
      }
    }),
    cscv: cscv(series, sessions.length),
  }
}

const usage = `Usage: bun services/bayn/tools/research/portfolio-allocator-study.ts --input <tape.json> --input-sha256 <sha256>

Input: bayn.jev-portfolio-allocator-tape.v1 (see PortfolioAllocatorStudyTapeSchema).
Supply every regular session, including inactive days, with ordered minute snapshots from open through close.
Quotes and candidate fields must be observable at that decision minute. Supply all strategy candidates before
single-slot selection; filled trades alone are not a counterfactual tape. Candidate order is admission priority.

Research only. Uses whole-share immediate fills, quote spread and adverse extra basis points per side, 45-minute
or earlier stop/target/session-close exits, same-session cash recycling, and fully reserved short collateral.
No forward fills, separate broker fees, borrow charges/availability, execution latency, or market-impact model.
A SHA-256 match verifies the file bytes, not upstream observability or completeness. Sampled MaxDD and retrospective
CSCV/bootstrap are not live risk guarantees or independent holdout results. Returns/drawdowns are fractions.`

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') console.log(usage)
  else {
    try {
      const { values, tokens } = parseArgs({
        args,
        options: { input: { type: 'string' }, 'input-sha256': { type: 'string' } },
        tokens: true,
      })
      if (values.input === undefined || values['input-sha256'] === undefined || tokens.length !== 2)
        throw new Error(usage)
      const expected = Schema.decodeUnknownSync(Sha256Schema)(values['input-sha256'])
      const bytes = await readFile(values.input)
      const inputSha256 = sha256(bytes)
      if (inputSha256 !== expected) throw new Error('Portfolio allocator tape SHA-256 mismatch')
      const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      console.log(JSON.stringify({ inputSha256, ...runPortfolioAllocatorStudy(input) }, null, 2))
    } catch (cause) {
      console.error(cause instanceof Error ? cause.message : String(cause))
      process.exitCode = 1
    }
  }
}

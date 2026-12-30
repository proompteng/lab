import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { sha256 } from '@/src/hash'
import { defaultRiskParitySizingPolicy } from '@/src/jev/risk-parity-sizing'
import { intradayInstantNanos } from '@/src/market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  PositiveIntegerSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { roundDiv, scaledNumber } from '@/src/strategy/execution-model/fixed-point'

const Trip = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  shares: PositiveIntegerSchema,
  entryMicros: PositiveIntegerSchema,
  exitMicros: PositiveIntegerSchema,
  stopMicros: PositiveIntegerSchema,
  stopLimitMicros: PositiveIntegerSchema,
  openedAt: UtcSourceTimestampSchema,
  activeAt: UtcSourceTimestampSchema,
  closedAt: UtcSourceTimestampSchema,
})
const minuteKey = { symbol: SymbolSchema, at: UtcSourceTimestampSchema }
const edgeKey = { ...minuteKey, openedAt: UtcSourceTimestampSchema }
const prices = { low: PositiveFiniteSchema, high: PositiveFiniteSchema }
const Tape = Schema.Struct({
  openingEquityMicros: PositiveIntegerSchema,
  feesMicros: NonNegativeIntegerSchema,
  feed: Schema.Literals(['sip', 'iex']),
  trips: Schema.NonEmptyArray(Trip),
  bars: Schema.Array(Schema.Struct({ ...minuteKey, ...prices })),
  edges: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ ...edgeKey, ...prices, prints: PositiveIntegerSchema }),
        Schema.Struct({ ...edgeKey, low: Schema.Null, high: Schema.Null, prints: Schema.Literal(0) }),
      ]),
    ),
  ),
})

const minute = 60_000_000_000n
const usd = (micros: bigint) => {
  if (!Number.isSafeInteger(Number(micros))) throw new Error('Monetary total exceeds safe microdollar precision')
  return Number(micros) / 1_000_000
}
const round = (value: bigint, divisor: bigint) => Result.getOrThrow(roundDiv(value, divisor))
const priceRange = ({ low, high }: { low: number; high: number }) => {
  if (low > high) throw new Error('Inverted price range')
  return { low: Result.getOrThrow(scaledNumber(low, 'low')), high: Result.getOrThrow(scaledNumber(high, 'high')) }
}

const replayPaths = (tape: typeof Tape.Type, budget: bigint) => {
  const bars = new Map<string, ReturnType<typeof priceRange>>()
  for (const bar of tape.bars) {
    const at = intradayInstantNanos(bar.at)
    const key = `${bar.symbol}:${at}`
    if (at % minute !== 0n || bars.has(key)) throw new Error(`Invalid or duplicate bar ${key}`)
    bars.set(key, priceRange(bar))
  }
  const edges = new Map(
    tape.edges?.map((e) => [`${e.symbol}:${intradayInstantNanos(e.openedAt)}:${intradayInstantNanos(e.at)}`, e]),
  )
  if (tape.edges !== undefined && edges.size !== tape.edges.length) throw new Error('Duplicate partial minute')
  const edgeCoverage =
    tape.edges === undefined
      ? null
      : {
          windows: tape.edges.length,
          prints: tape.edges.reduce((n, e) => n + e.prints, 0),
          empty: tape.edges.filter((e) => e.prints === 0).length,
          missingMinute: 0,
          outsideMinute: 0,
        }
  let previousExit = 0n
  const paths = tape.trips.map((trip) => {
    const opened = intradayInstantNanos(trip.openedAt)
    const active = intradayInstantNanos(trip.activeAt)
    const closed = intradayInstantNanos(trip.closedAt)
    if (
      opened < previousExit ||
      opened > active ||
      active >= closed ||
      trip.openedAt.slice(0, 10) !== trip.closedAt.slice(0, 10)
    )
      throw new Error(`Expected ordered, disjoint intraday trips at ${trip.openedAt}`)
    previousExit = closed
    const direction = trip.side === 'LONG' ? 1n : -1n
    const shares = BigInt(trip.shares)
    const entry = BigInt(trip.entryMicros)
    const lossAt = (price: bigint) => direction * (entry - shares * price)
    const risk = lossAt(BigInt(trip.stopMicros))
    const limitRisk = lossAt(BigInt(trip.stopLimitMicros))
    if (risk <= 0n || limitRisk < risk) throw new Error(`Invalid initial stop geometry at ${trip.openedAt}`)

    let expected = 0
    let observed = 0
    let adverse = 0n
    let edgeAdverse = 0n
    let incompleteEdge = false
    const excursion = (bar: ReturnType<typeof priceRange>) => lossAt(trip.side === 'LONG' ? bar.low : bar.high)
    for (let at = active - (active % minute); at < closed; at += minute) {
      const bar = bars.get(`${trip.symbol}:${at}`)
      if (at < active || at + minute > closed) {
        if (edgeCoverage === null) continue
        const key = `${trip.symbol}:${opened}:${at}`
        const edge = edges.get(key)
        if (edge === undefined) throw new Error(`Missing partial minute ${key}`)
        edges.delete(key)
        const range = edge.low === null ? null : priceRange(edge)
        if (range === null || bar === undefined || range.low < bar.low || range.high > bar.high) {
          incompleteEdge = true
          if (bar === undefined) edgeCoverage.missingMinute++
          else if (range !== null) edgeCoverage.outsideMinute++
          continue
        }
        const loss = excursion(range)
        if (loss > edgeAdverse) edgeAdverse = loss
      } else {
        expected++
        if (bar === undefined) continue
        observed++
        const loss = excursion(bar)
        if (loss > adverse) adverse = loss
      }
    }
    const size = (quantity: bigint) => {
      const buyOrShort = round(entry * quantity, shares)
      const sellOrCover = round(BigInt(trip.exitMicros) * quantity, shares)
      return {
        shares: Number(quantity),
        gross: direction * (sellOrCover - buyOrShort),
        turnover: buyOrShort + sellOrCover,
        risk: round(risk * quantity, shares),
      }
    }
    return {
      symbol: trip.symbol,
      openedAt: trip.openedAt,
      side: trip.side,
      expected,
      observed,
      adverse,
      fullAdverse: edgeAdverse > adverse ? edgeAdverse : adverse,
      incompleteEdge,
      limitRisk,
      ...size(shares),
      capped: size(risk > budget ? (budget * shares) / risk : shares),
    }
  })
  if (edges.size !== 0) throw new Error('Unmatched partial minute')
  return { paths, edgeCoverage }
}

type Path = ReturnType<typeof replayPaths>['paths'][number]
type Trade = Path['capped']
const outcomes = (trades: readonly Trade[]) => ({
  trades: trades.length,
  wins: trades.filter((t) => t.gross > 0n).length,
  losses: trades.filter((t) => t.gross < 0n).length,
  grossUsd: usd(trades.reduce((sum, t) => sum + t.gross, 0n)),
})

const barriers = (complete: readonly Path[], field: 'adverse' | 'fullAdverse') => ({
  complete: complete.length,
  pastLimit: complete.length === 0 ? null : complete.filter((p) => p[field] > p.limitRisk).length,
  touches:
    complete.length === 0
      ? null
      : [50, 75, 100, 125].map((distancePct) => ({
          distancePct,
          ...outcomes(complete.filter((p) => p[field] * 100n >= p.risk * BigInt(distancePct))),
        })),
})

const side = (paths: readonly Path[], hasEdges: boolean) => {
  const covered = paths.filter((p) => p.observed === p.expected)
  return {
    ...outcomes(paths),
    peakStopRiskUsd: usd(paths.reduce((max, t) => (t.risk > max ? t.risk : max), 0n)),
    expectedMinutes: paths.reduce((sum, p) => sum + p.expected, 0),
    observedMinutes: paths.reduce((sum, p) => sum + p.observed, 0),
    noFullMinute: paths.filter((p) => p.expected === 0).length,
    gaps: paths.filter((p) => p.expected > p.observed).length,
    interior: barriers(
      covered.filter((p) => p.expected > 0),
      'adverse',
    ),
    fullPath: hasEdges
      ? barriers(
          covered.filter((p) => !p.incompleteEdge),
          'fullAdverse',
        )
      : null,
  }
}

export const replayJevDownside = (input: unknown) => {
  const tape = Schema.decodeUnknownSync(Tape, strictParseOptions)(input)
  const { riskBudgetBps } = defaultRiskParitySizingPolicy
  const budget = (BigInt(tape.openingEquityMicros) * BigInt(riskBudgetBps)) / 10_000n
  const { paths, edgeCoverage } = replayPaths(tape, budget)
  const longs = paths.filter((p) => p.side === 'LONG')
  const fees = BigInt(tape.feesMicros)
  const account = (rows: readonly Trade[]) => {
    const trades = rows.filter((t) => t.shares > 0)
    const turnover = trades.reduce((sum, t) => sum + t.turnover, 0n)
    const net = trades.reduce((sum, t) => sum + t.gross, -fees)
    return {
      ...outcomes(trades),
      shares: trades.reduce((sum, t) => sum + t.shares, 0),
      worstGrossUsd: trades.length === 0 ? null : Math.min(...trades.map((t) => usd(t.gross))),
      turnoverUsd: usd(turnover),
      netUsd: usd(net),
      stressedNetUsd: usd(net - round(turnover, 10_000n)),
    }
  }
  return {
    researchOnly: true,
    feed: tape.feed,
    fixedFeesUsd: usd(fees),
    stressBpsPerSide: 1,
    riskBudgetBps,
    riskCapUsd: usd(budget),
    sizing:
      'Cap whole shares at the opening-equity budget divided by the distance from entry VWAP to the initial stop. Retain actual prices and all fees.',
    barriers:
      'Full paths add partial-minute prices within their containing bars from last entry to first exit. Touches describe actual outcomes and cannot establish stop eligibility or execution.',
    edgeCoverage,
    observed: account(paths),
    capped: account(paths.map((p) => p.capped)),
    longOnly: account(longs),
    cappedLongOnly: account(longs.map((p) => p.capped)),
    long: side(longs, tape.edges !== undefined),
    short: side(
      paths.filter((p) => p.side === 'SHORT'),
      tape.edges !== undefined,
    ),
    resized: paths
      .filter((p) => p.capped.shares < p.shares)
      .map((p) => ({
        symbol: p.symbol,
        openedAt: p.openedAt,
        shares: p.shares,
        cappedShares: p.capped.shares,
        stopRiskUsd: usd(p.risk),
        grossUsd: usd(p.gross),
        cappedGrossUsd: usd(p.capped.gross),
      })),
    exitsBeyondInitialLimit: paths
      .filter((p) => -p.gross > p.limitRisk)
      .map((p) => ({
        symbol: p.symbol,
        openedAt: p.openedAt,
        limitRiskUsd: usd(p.limitRisk),
        grossUsd: usd(p.gross),
      })),
  }
}

if (import.meta.main) {
  const [, , path, ...rest] = process.argv
  const usage = `Usage: bun jev-downside-replay.ts <tape.json>
Supply one account's ordered, flat-to-flat equity trips and raw bars from a single feed.
JSON fields are openingEquityMicros, feesMicros, feed ("sip" or "iex"), trips, bars and optional edges.
Trips use symbol, side ("LONG" or "SHORT"), whole shares, entryMicros and exitMicros (positive total
notionals), stopMicros and stopLimitMicros (initial per-share prices), openedAt (first entry),
activeAt (last entry) and closedAt (first exit). Use UTC timestamps and integer microdollars.
Bars use symbol, at (minute start), low and high in dollars. For every partial minute, supply one
edge with the same fields plus openedAt and prints. Filter for bar-eligible prints strictly between
activeAt and closedAt. Empty edges use null prices. Missing or inconsistent bar evidence excludes
the path from touch counts. Omit edges entirely for a full-minute-only study.`
  if (path === '--help') process.stdout.write(`${usage}\n`)
  else {
    if (path === undefined || rest.length > 0) throw new Error(usage)
    const bytes = readFileSync(path)
    const report = replayJevDownside(JSON.parse(bytes.toString('utf8')))
    process.stdout.write(`${JSON.stringify({ inputSha256: sha256(bytes), ...report })}\n`)
  }
}

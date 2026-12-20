import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { sha256 } from '@/src/hash'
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
import { replayJevDownside } from '@/tools/research/execution/jev-downside-replay'

const TripSchema = Schema.Struct({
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
const priceFields = { low: PositiveFiniteSchema, high: PositiveFiniteSchema }

const TapeSchema = Schema.Struct({
  openingEquityMicros: PositiveIntegerSchema,
  feesMicros: NonNegativeIntegerSchema,
  feed: Schema.Literals(['sip', 'iex']),
  trips: Schema.NonEmptyArray(TripSchema),
  bars: Schema.Array(Schema.Struct({ ...minuteKey, ...priceFields })),
  edges: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ ...edgeKey, ...priceFields, prints: PositiveIntegerSchema }),
        Schema.Struct({ ...edgeKey, low: Schema.Null, high: Schema.Null, prints: Schema.Literal(0) }),
      ]),
    ),
  ),
})

type Tape = typeof TapeSchema.Type
type PriceRange = { readonly low: bigint; readonly high: bigint }
type ExitSource = 'observed-extreme' | 'actual-exit'
type PostedFeesAttribution = 'exact' | 'tape-total-only'

interface TradeLeg {
  readonly shares: bigint
  readonly gross: bigint
  readonly turnover: bigint
}

interface AnalyzedTrip {
  readonly sessionDate: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly openedAt: string
  readonly activeAt: string
  readonly closedAt: string
  readonly openedNanos: bigint
  readonly closedNanos: bigint
  readonly entryRampDurationNanos: bigint
  readonly shares: bigint
  readonly actual: TradeLeg
  readonly perfectExit: TradeLeg
  readonly perfectExitSource: ExitSource
  readonly hadObservedExtrema: boolean
  readonly fullInteriorMinutes: number
  readonly partialMinutes: number
  readonly nonEmptyEdgeWindows: number
  readonly emptyEdgeWindows: number
  readonly edgePrints: number
}

interface AnalyzedTape {
  readonly feed: Tape['feed']
  readonly feesMicros: bigint
  readonly firstOpenedNanos: bigint
  readonly lastClosedNanos: bigint
  readonly sessionDates: readonly string[]
  readonly trips: readonly AnalyzedTrip[]
}

const MINUTE_NANOS = 60_000_000_000n
const BPS_DENOMINATOR = 10_000n

const toSafeInt = (value: bigint): number => {
  const numeric = Number(value)
  if (!Number.isSafeInteger(numeric)) throw new Error('Monetary or duration value exceeds safe integer precision')
  return numeric
}

const stressMicros = (turnover: bigint, bpsPerSide: 1n | 2n): bigint =>
  Result.getOrThrow(roundDiv(turnover * bpsPerSide, BPS_DENOMINATOR))

const priceRange = ({ low, high }: { readonly low: number; readonly high: number }): PriceRange => {
  if (low > high) throw new Error('Inverted price range')
  return {
    low: Result.getOrThrow(scaledNumber(low, 'low')),
    high: Result.getOrThrow(scaledNumber(high, 'high')),
  }
}

const analyzeSingleTape = (input: unknown): AnalyzedTape => {
  replayJevDownside(input)
  const tape = Schema.decodeUnknownSync(TapeSchema, strictParseOptions)(input)

  const bars = new Map<string, PriceRange>()
  for (const bar of tape.bars) {
    const at = intradayInstantNanos(bar.at)
    const key = `${bar.symbol}:${at}`
    if (at % MINUTE_NANOS !== 0n || bars.has(key)) throw new Error(`Invalid or duplicate bar ${key}`)
    bars.set(key, priceRange(bar))
  }

  const edges = new Map<string, NonNullable<Tape['edges']>[number]>()
  if (tape.edges !== undefined) {
    for (const edge of tape.edges) {
      const at = intradayInstantNanos(edge.at)
      const opened = intradayInstantNanos(edge.openedAt)
      if (at % MINUTE_NANOS !== 0n) throw new Error(`Non-minute-aligned partial minute ${edge.symbol}:${edge.at}`)
      const key = `${edge.symbol}:${opened}:${at}`
      if (edges.has(key)) throw new Error(`Duplicate partial minute ${key}`)
      edges.set(key, edge)
    }
  }

  const trips: AnalyzedTrip[] = []
  const sessionDateSet = new Set<string>()
  let firstOpenedNanos: bigint | null = null
  let lastClosedNanos = 0n

  for (const trip of tape.trips) {
    const opened = intradayInstantNanos(trip.openedAt)
    const active = intradayInstantNanos(trip.activeAt)
    const closed = intradayInstantNanos(trip.closedAt)
    if (firstOpenedNanos === null || opened < firstOpenedNanos) firstOpenedNanos = opened
    if (closed > lastClosedNanos) lastClosedNanos = closed
    const sessionDate = trip.openedAt.slice(0, 10)
    sessionDateSet.add(sessionDate)

    let fullInteriorMinutes = 0
    let partialMinutes = 0
    let nonEmptyEdgeWindows = 0
    let emptyEdgeWindows = 0
    let edgePrints = 0
    let observedBestPrice: bigint | null = null

    const recordRange = (range: PriceRange) => {
      const candidate = trip.side === 'LONG' ? range.high : range.low
      if (
        observedBestPrice === null ||
        (trip.side === 'LONG' ? candidate > observedBestPrice : candidate < observedBestPrice)
      ) {
        observedBestPrice = candidate
      }
    }

    for (let at = active - (active % MINUTE_NANOS); at < closed; at += MINUTE_NANOS) {
      const bar = bars.get(`${trip.symbol}:${at}`)
      if (at < active || at + MINUTE_NANOS > closed) {
        partialMinutes++
        if (tape.edges === undefined) {
          throw new Error(`Missing partial-minute edges for ${trip.symbol}:${opened}:${at}`)
        }
        const key = `${trip.symbol}:${opened}:${at}`
        const edge = edges.get(key)
        if (edge === undefined) throw new Error(`Missing partial minute ${key}`)
        edges.delete(key)
        if (bar === undefined) throw new Error(`Missing containing minute bar for partial minute ${trip.symbol}:${at}`)
        if (edge.low !== null && edge.high !== null) {
          const edgeRange = priceRange(edge)
          if (edgeRange.low < bar.low || edgeRange.high > bar.high) {
            throw new Error(`Partial minute edge outside containing bar at ${trip.symbol}:${at}`)
          }
          recordRange(edgeRange)
          nonEmptyEdgeWindows++
          edgePrints += edge.prints
        } else {
          emptyEdgeWindows++
        }
      } else {
        if (bar === undefined) throw new Error(`Missing full interior minute bar ${trip.symbol}:${at}`)
        recordRange(bar)
        fullInteriorMinutes++
      }
    }

    const direction = trip.side === 'LONG' ? 1n : -1n
    const shares = BigInt(trip.shares)
    const entryNotional = BigInt(trip.entryMicros)
    const actualExitNotional = BigInt(trip.exitMicros)
    const actualGross = direction * (actualExitNotional - entryNotional)
    const actualTurnover = entryNotional + actualExitNotional

    const observedBestExitNotional = observedBestPrice === null ? null : shares * observedBestPrice
    const observedBestGross =
      observedBestExitNotional === null ? null : direction * (observedBestExitNotional - entryNotional)
    let perfectExitNotional = actualExitNotional
    let perfectExitGross = actualGross
    let perfectExitSource: ExitSource = 'actual-exit'
    if (observedBestExitNotional !== null && observedBestGross !== null && observedBestGross > actualGross) {
      perfectExitNotional = observedBestExitNotional
      perfectExitGross = observedBestGross
      perfectExitSource = 'observed-extreme'
    }

    trips.push({
      sessionDate,
      symbol: trip.symbol,
      side: trip.side,
      openedAt: trip.openedAt,
      activeAt: trip.activeAt,
      closedAt: trip.closedAt,
      openedNanos: opened,
      closedNanos: closed,
      entryRampDurationNanos: active - opened,
      shares,
      actual: { shares, gross: actualGross, turnover: actualTurnover },
      perfectExit: {
        shares,
        gross: perfectExitGross,
        turnover: entryNotional + perfectExitNotional,
      },
      perfectExitSource,
      hadObservedExtrema: observedBestGross !== null,
      fullInteriorMinutes,
      partialMinutes,
      nonEmptyEdgeWindows,
      emptyEdgeWindows,
      edgePrints,
    })
  }

  if (edges.size !== 0) throw new Error('Unmatched partial minute')
  if (firstOpenedNanos === null) throw new Error('Tape must contain at least one trip')

  return {
    feed: tape.feed,
    feesMicros: BigInt(tape.feesMicros),
    firstOpenedNanos,
    lastClosedNanos,
    sessionDates: [...sessionDateSet].sort(),
    trips,
  }
}

const selectRows = (rows: readonly TradeLeg[], bps: 0n | 1n | 2n, selectOptimal: boolean) =>
  selectOptimal ? rows.filter((row) => row.gross * BPS_DENOMINATOR > row.turnover * bps) : rows

const sumLegTotals = (rows: readonly TradeLeg[]) => ({
  trades: rows.length,
  shares: toSafeInt(rows.reduce((sum, row) => sum + row.shares, 0n)),
  gross: rows.reduce((sum, row) => sum + row.gross, 0n),
  turnover: rows.reduce((sum, row) => sum + row.turnover, 0n),
})

const summarizeScenario = (rows: readonly TradeLeg[], fixedFees: bigint | null, selectOptimal: boolean) => {
  const zeroTotals = sumLegTotals(selectRows(rows, 0n, selectOptimal))
  const fixedTotals = zeroTotals
  const stress1Totals = sumLegTotals(selectRows(rows, 1n, selectOptimal))
  const stress1 = stressMicros(stress1Totals.turnover, 1n)
  const stress2Totals = sumLegTotals(selectRows(rows, 2n, selectOptimal))
  const stress2 = stressMicros(stress2Totals.turnover, 2n)

  return {
    zeroCostGross: {
      trades: zeroTotals.trades,
      shares: zeroTotals.shares,
      grossMicros: toSafeInt(zeroTotals.gross),
      turnoverMicros: toSafeInt(zeroTotals.turnover),
    },
    afterFixedFees: {
      trades: fixedTotals.trades,
      shares: fixedTotals.shares,
      grossMicros: toSafeInt(fixedTotals.gross),
      turnoverMicros: toSafeInt(fixedTotals.turnover),
      fixedFeesMicros: fixedFees === null ? null : toSafeInt(fixedFees),
      netMicros: fixedFees === null ? null : toSafeInt(fixedTotals.gross - fixedFees),
    },
    afterFixedFeesPlus1Bp: {
      trades: stress1Totals.trades,
      shares: stress1Totals.shares,
      grossMicros: toSafeInt(stress1Totals.gross),
      turnoverMicros: toSafeInt(stress1Totals.turnover),
      stressBpsPerSide: 1 as const,
      stressMicros: toSafeInt(stress1),
      grossMinusStressMicros: toSafeInt(stress1Totals.gross - stress1),
      fixedFeesMicros: fixedFees === null ? null : toSafeInt(fixedFees),
      netMicros: fixedFees === null ? null : toSafeInt(stress1Totals.gross - fixedFees - stress1),
    },
    afterFixedFeesPlus2Bp: {
      trades: stress2Totals.trades,
      shares: stress2Totals.shares,
      grossMicros: toSafeInt(stress2Totals.gross),
      turnoverMicros: toSafeInt(stress2Totals.turnover),
      stressBpsPerSide: 2 as const,
      stressMicros: toSafeInt(stress2),
      grossMinusStressMicros: toSafeInt(stress2Totals.gross - stress2),
      fixedFeesMicros: fixedFees === null ? null : toSafeInt(fixedFees),
      netMicros: fixedFees === null ? null : toSafeInt(stress2Totals.gross - fixedFees - stress2),
    },
  }
}

const summarizeBucket = (trips: readonly AnalyzedTrip[], fixedFees: bigint | null) => {
  const actualRows = trips.map((trip) => trip.actual)
  const perfectExitRows = trips.map((trip) => trip.perfectExit)
  const partialEntryRamps = trips.filter((trip) => trip.entryRampDurationNanos > 0n)

  return {
    actual: summarizeScenario(actualRows, fixedFees, false),
    perfectSelection: summarizeScenario(actualRows, fixedFees, true),
    perfectExits: summarizeScenario(perfectExitRows, fixedFees, false),
    perfectBoth: summarizeScenario(perfectExitRows, fixedFees, true),
    coverage: {
      fullInteriorMinutes: trips.reduce((sum, trip) => sum + trip.fullInteriorMinutes, 0),
      partialMinutes: trips.reduce((sum, trip) => sum + trip.partialMinutes, 0),
      nonEmptyEdgeWindows: trips.reduce((sum, trip) => sum + trip.nonEmptyEdgeWindows, 0),
      emptyEdgeWindows: trips.reduce((sum, trip) => sum + trip.emptyEdgeWindows, 0),
      edgePrints: trips.reduce((sum, trip) => sum + trip.edgePrints, 0),
      tripsUsingObservedExtremeExit: trips.filter((trip) => trip.perfectExitSource === 'observed-extreme').length,
      tripsUsingActualExit: trips.filter((trip) => trip.perfectExitSource === 'actual-exit').length,
      tripsWithoutObservedExtrema: trips.filter((trip) => !trip.hadObservedExtrema).length,
    },
    partialFillLimits: {
      partialEntryRampTrips: partialEntryRamps.length,
      partialEntryRampShares: toSafeInt(partialEntryRamps.reduce((sum, trip) => sum + trip.shares, 0n)),
      partialEntryRampActualGrossMicros: toSafeInt(
        partialEntryRamps.reduce((sum, trip) => sum + trip.actual.gross, 0n),
      ),
      partialEntryRampPerfectExitGrossMicros: toSafeInt(
        partialEntryRamps.reduce((sum, trip) => sum + trip.perfectExit.gross, 0n),
      ),
      tripsActualExitBeatOrMatchedObservedExtreme: trips.filter(
        (trip) => trip.hadObservedExtrema && trip.perfectExitSource === 'actual-exit',
      ).length,
      exitTailUnobservableInTapeSchema: true as const,
      partialEntryRamps: partialEntryRamps.map((trip) => ({
        symbol: trip.symbol,
        side: trip.side,
        openedAt: trip.openedAt,
        activeAt: trip.activeAt,
        closedAt: trip.closedAt,
        shares: toSafeInt(trip.shares),
        entryRampDurationNanos: toSafeInt(trip.entryRampDurationNanos),
        actualGrossMicros: toSafeInt(trip.actual.gross),
        perfectExitGrossMicros: toSafeInt(trip.perfectExit.gross),
        perfectExitSource: trip.perfectExitSource,
      })),
    },
  }
}

const METHODOLOGY = {
  quantity: 'Original whole shares held fixed for every trip; zero resizing or leverage.',
  protectedExposure:
    'Observed price extrema are sampled strictly within actual protected exposure between activeAt (last entry) and closedAt (first exit).',
  partialMinutes:
    'Partial boundary minutes require unique partial-minute edges verified inside their containing minute bar; empty edges contribute no extrema and never fall back to full bar extrema.',
  partialFillLimits:
    'Entry ramps (openedAt < activeAt) precede full protected exposure and are reported separately. Partial exit tails after closedAt are unobservable in the jev-downside-replay tape schema.',
  selectionRule:
    'Perfect selection includes a trip at a given stress tier iff gross * 10000 > turnover * bpsPerSide (exact rational inequality, additive across sessions).',
  costRegimes:
    'Distinguishes zero-cost gross upper bounds from posted fees held fixed plus 1 bp and 2 bp per side on recomputed two-leg turnover. Multi-session single tapes leave per-session fixedFeesMicros and netMicros null because tape JSON carries only tape-total feesMicros.',
  caveat:
    'Hindsight feasibility diagnostic only. Never tradable evidence; price extrema cannot establish fillability, queue priority, or achievable execution.',
} as const

const buildReport = (analyzedTapes: readonly AnalyzedTape[]) => {
  const firstTape = analyzedTapes[0]
  if (firstTape === undefined) throw new Error('At least one tape is required')

  const feed = firstTape.feed
  for (const tape of analyzedTapes) {
    if (tape.feed !== feed) throw new Error(`Mixed feeds across tapes: ${feed} vs ${tape.feed}`)
  }

  const orderedTapes = [...analyzedTapes].sort((left, right) =>
    left.firstOpenedNanos < right.firstOpenedNanos ? -1 : left.firstOpenedNanos > right.firstOpenedNanos ? 1 : 0,
  )

  const seenSessions = new Set<string>()
  let previousTapeLastClosed = 0n
  const sessions: Array<
    {
      readonly sessionDate: string
      readonly postedFeesAttribution: PostedFeesAttribution
    } & ReturnType<typeof summarizeBucket>
  > = []

  const allTrips: AnalyzedTrip[] = []
  let totalFees = 0n

  for (const tape of orderedTapes) {
    if (tape.firstOpenedNanos < previousTapeLastClosed) {
      throw new Error('Overlapping or out-of-order trips across tapes')
    }
    previousTapeLastClosed = tape.lastClosedNanos
    totalFees += tape.feesMicros

    const isSingleSessionTape = tape.sessionDates.length === 1
    const bySession = new Map<string, AnalyzedTrip[]>()
    for (const trip of tape.trips) {
      const bucket = bySession.get(trip.sessionDate)
      if (bucket === undefined) bySession.set(trip.sessionDate, [trip])
      else bucket.push(trip)
      allTrips.push(trip)
    }

    for (const sessionDate of tape.sessionDates) {
      if (seenSessions.has(sessionDate)) {
        throw new Error(`Duplicate session date across tapes: ${sessionDate}`)
      }
      seenSessions.add(sessionDate)
      const sessionTrips = bySession.get(sessionDate) ?? []
      const fixedFees = isSingleSessionTape ? tape.feesMicros : null
      const postedFeesAttribution: PostedFeesAttribution = isSingleSessionTape ? 'exact' : 'tape-total-only'
      sessions.push({
        sessionDate,
        postedFeesAttribution,
        ...summarizeBucket(sessionTrips, fixedFees),
      })
    }
  }

  return {
    schemaVersion: 'bayn.jev-opportunity-ceiling.v1' as const,
    researchOnly: true as const,
    diagnosticKind: 'hindsight-feasibility-ceiling' as const,
    tradableEvidence: false as const,
    feed,
    tapeCount: orderedTapes.length,
    sessionCount: sessions.length,
    methodology: METHODOLOGY,
    sessions,
    total: {
      postedFeesAttribution: 'exact' as const,
      ...summarizeBucket(allTrips, totalFees),
    },
  }
}

export const analyzeJevOpportunityCeiling = (input: unknown) => buildReport([analyzeSingleTape(input)])

export const analyzeJevOpportunityCeilingTapes = (inputs: readonly unknown[]) => {
  if (inputs.length === 0) throw new Error('At least one tape is required')
  return buildReport(inputs.map((input) => analyzeSingleTape(input)))
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const usage = `Usage: bun jev-opportunity-ceiling.ts <tape.json> [tape2.json ...]
Hindsight feasibility diagnostic ONLY (never tradable evidence).
Consumes one or more jev-downside-replay.ts JSON tapes with full unique bar and partial-minute edge coverage.
Reports microdollar totals per session and overall for actual, perfectSelection, perfectExits, and perfectBoth
across zeroCostGross, afterFixedFees, afterFixedFeesPlus1Bp, and afterFixedFeesPlus2Bp.`
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(`${usage}\n`)
  } else {
    if (args.length === 0 || args.some((arg) => arg.startsWith('-'))) throw new Error(usage)
    const bytesList = args.map((filePath) => readFileSync(filePath))
    const parsedList = bytesList.map((bytes): unknown => JSON.parse(bytes.toString('utf8')))
    if (parsedList.length === 1) {
      const onlyBytes = bytesList[0]
      const onlyParsed = parsedList[0]
      if (onlyBytes === undefined) throw new Error(usage)
      const report = analyzeJevOpportunityCeiling(onlyParsed)
      process.stdout.write(`${JSON.stringify({ inputSha256: sha256(onlyBytes), ...report })}\n`)
    } else {
      const report = analyzeJevOpportunityCeilingTapes(parsedList)
      process.stdout.write(`${JSON.stringify({ inputSha256s: bytesList.map((bytes) => sha256(bytes)), ...report })}\n`)
    }
  }
}

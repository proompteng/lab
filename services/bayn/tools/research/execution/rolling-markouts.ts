import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { sha256 } from '@/src/hash'
import { evaluateXenonGraceAntiChaseGuard, v59XenonTradeAnchoredEntryPolicy } from '@/src/jev/xenon-orders'
import { intradayInstantNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  SignalRowSymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { calculateSessionFees, type FeeInput } from '@/src/strategy/execution-model/fees'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import { defaultXenonIntradayCorePolicy, isRollingXenonMinute } from '@/src/strategy/xenon-intraday-core/policy'

const quoteFields = {
  symbol: SignalRowSymbolSchema,
  eventAt: UtcSourceTimestampSchema,
  bidMicros: NonNegativeIntegerSchema,
  bidShares: NonNegativeIntegerSchema,
  askMicros: NonNegativeIntegerSchema,
  askShares: NonNegativeIntegerSchema,
}
const ObservedQuote = Schema.Struct({ ...quoteFields, ingestedAt: UtcSourceTimestampSchema })
const HistoricalSip = Schema.Struct(quoteFields)

const Proposal = Schema.Struct({
  symbol: SignalRowSymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  minute: NonNegativeIntegerSchema,
  observedAt: UtcSourceTimestampSchema,
  originCloseMicros: PositiveIntegerSchema,
  targetMicros: PositiveIntegerSchema,
  quotes: Schema.Array(ObservedQuote),
  historicalSip: Schema.optionalKey(Schema.Array(HistoricalSip)),
})

const Session = Schema.Struct({
  openAt: UtcSourceTimestampSchema,
  closeAt: UtcSourceTimestampSchema,
  windows: Schema.NullOr(Schema.Array(Schema.Union([Schema.Null, Schema.Literal('MISSING'), Proposal]))),
})

const Tape = Schema.Struct({
  feed: Schema.Literals(['iex', 'sip']),
  execution: Schema.Literals(['OBSERVED', 'HISTORICAL_SIP']),
  capMicros: Schema.NullOr(PositiveIntegerSchema),
  delayMs: PositiveIntegerSchema.check(Schema.isLessThan(60_000)),
  holdMs: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(900_000)),
  maxAgeMs: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  exitRetryOffsetsMs: Schema.Array(PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60_000))).check(
    Schema.isMaxLength(5),
  ),
  sessions: Schema.NonEmptyArray(Session),
})
type Settings = Omit<typeof Tape.Type, 'sessions'>
const minuteNs = millisecondsAsNanos(60_000)
const nyClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' })

// Select before checking depth or price. A withdrawal supersedes an earlier usable book.
const quoteReader = (symbol: string, rows: readonly (typeof ObservedQuote.Type | typeof HistoricalSip.Type)[]) => {
  const seen = new Set<string>()
  const quotes = rows
    .map((q) => {
      const event = intradayInstantNanos(q.eventAt)
      const ingest = 'ingestedAt' in q ? intradayInstantNanos(q.ingestedAt) : null
      if (q.symbol !== symbol || (ingest !== null && ingest < event)) throw new Error('Invalid quote for ' + symbol)
      const key = event + '/' + ingest
      if (seen.has(key)) throw new Error('Ambiguous quote at ' + key)
      seen.add(key)
      return { ...q, event, ingest }
    })
    .sort((a, b) => (a.event === b.event ? Number((b.ingest ?? 0n) - (a.ingest ?? 0n)) : a.event > b.event ? -1 : 1))
  return (cut: bigint, ageMs: number) => {
    // Historical exchange events have no Bayn receipt time. A simultaneous event cannot prove precedence.
    const q = quotes.find((q) => (q.ingest === null ? q.event < cut : q.ingest <= cut))
    if (
      q === undefined ||
      cut - q.event > millisecondsAsNanos(ageMs) ||
      q.bidMicros === 0 ||
      q.askMicros < q.bidMicros ||
      q.bidShares === 0 ||
      q.askShares === 0
    )
      return null
    return q
  }
}

const mark = (plan: typeof Proposal.Type, origin: number, open: bigint, sessionClose: bigint, settings: Settings) => {
  const { side, symbol, minute } = plan
  const close = open + BigInt(minute + 1) * minuteNs
  const observed = intradayInstantNanos(plan.observedAt)
  if (
    !defaultXenonIntradayCorePolicy.candidateSymbols.includes(symbol) ||
    minute < origin ||
    minute > origin + 2 ||
    observed < close ||
    observed >= close + minuteNs
  )
    throw new Error('Invalid rolling proposal at minute ' + origin)
  const begin = close + millisecondsAsNanos(settings.delayMs)
  const end = begin + millisecondsAsNanos(settings.holdMs)
  if ((settings.execution === 'HISTORICAL_SIP') !== (plan.historicalSip !== undefined))
    throw new Error('Execution evidence does not match the tape')
  const observedBook = quoteReader(symbol, plan.quotes)
  const read = plan.historicalSip === undefined ? observedBook : quoteReader(symbol, plan.historicalSip)
  if (observed > begin) return 'LATE_DECISION'
  const anchor = observedBook(observed, v59XenonTradeAnchoredEntryPolicy.maximumQuoteAgeMs)
  if (anchor === null) return 'ANCHOR_UNAVAILABLE'
  const long = side === 'LONG'
  const limit = BigInt(long ? anchor.askMicros : anchor.bidMicros)
  if (
    !evaluateXenonGraceAntiChaseGuard({
      side,
      minute,
      originatingMinute: origin,
      originatingBarCloseMicros: BigInt(plan.originCloseMicros),
      referencePriceMicros: limit,
    }).admitted
  )
    return 'GRACE_DRIFT'
  const shares = BigInt(Math.min(plan.targetMicros, settings.capMicros ?? plan.targetMicros)) / limit
  if (shares === 0n) return 'BELOW_ONE_SHARE'
  const entry = read(begin, settings.maxAgeMs)
  if (entry === null) return 'ENTRY_UNAVAILABLE'
  const price = BigInt(long ? entry.askMicros : entry.bidMicros)
  const direction = long ? 1n : -1n
  if ((price - limit) * direction > 0n) return 'LIMIT_MISSED'
  if (shares > BigInt(long ? entry.askShares : entry.bidShares)) return 'ENTRY_DEPTH'
  const opened = { symbol, side, origin, minute, shares: Number(shares), entryMicros: price }
  const closeAt = (at: bigint, after: bigint) => {
    const exit = read(at, settings.maxAgeMs)
    if (exit === null || exit.event <= after) return 'EXIT_UNAVAILABLE' as const
    if (shares > BigInt(long ? exit.bidShares : exit.askShares)) return 'EXIT_DEPTH' as const
    const opposite = BigInt(long ? exit.bidMicros : exit.askMicros)
    const midpointTwice =
      BigInt(exit.bidMicros) + BigInt(exit.askMicros) - BigInt(entry.bidMicros) - BigInt(entry.askMicros)
    return {
      ...opened,
      eventAt: exit.eventAt,
      exitMicros: opposite,
      grossMicros: direction * shares * (opposite - price),
      twiceMidpointMicros: direction * shares * midpointTwice,
    }
  }

  const due = closeAt(end, begin)
  if (typeof due !== 'string') return due
  // Keep the fixed-horizon failure even if a later book would support the whole exit.
  let previous = end
  for (const afterMs of settings.exitRetryOffsetsMs) {
    const cut = end + millisecondsAsNanos(afterMs)
    if (cut >= sessionClose) break
    const retry = closeAt(cut, previous)
    if (typeof retry !== 'string') return { opened, reason: due, retry: { ...retry, afterMs } }
    previous = cut
  }
  return { opened, reason: due, retry: null }
}

type PricedMark = Extract<ReturnType<typeof mark>, { exitMicros: bigint }>

const halfMicros = (twice: bigint) => {
  const abs = twice < 0n ? -twice : twice
  return (twice < 0n ? '-' : '') + String(abs / 2n) + (abs % 2n === 0n ? '' : '.5')
}

const summarize = (date: string, marks: readonly PricedMark[]) => {
  if (marks.length === 0) return null
  const fills: FeeInput[] = []
  let gross = 0n
  let twiceMidpoint = 0n
  let turnover = 0n
  for (const { symbol, side, shares, entryMicros, exitMicros, grossMicros, twiceMidpointMicros } of marks) {
    const n = BigInt(shares)
    const quantityAtoms = n * quantityScale
    fills.push(
      { symbol, side: side === 'LONG' ? 'buy' : 'sell', quantityAtoms, notionalMicros: n * entryMicros },
      { symbol, side: side === 'LONG' ? 'sell' : 'buy', quantityAtoms, notionalMicros: n * exitMicros },
    )
    turnover += n * (entryMicros + exitMicros)
    gross += grossMicros
    twiceMidpoint += twiceMidpointMicros
  }
  const fees = Result.getOrThrow(
    calculateSessionFees(fills, intradayExecutionModel, 1_000_000n, cryptoMaximumTakerFeeBps, date),
  ).totalMicros
  return {
    midpointMicros: halfMicros(twiceMidpoint),
    grossMicros: String(gross),
    turnoverMicros: String(turnover),
    feeMicros: String(fees),
    netMicros: String(gross - fees),
  }
}

const proceeds = (result: PricedMark) => ({
  exitMicros: String(result.exitMicros),
  grossMicros: String(result.grossMicros),
  midpointMicros: halfMicros(result.twiceMidpointMicros),
})

const priceSession = (session: typeof Session.Type, settings: Settings) => {
  const { openAt, closeAt, windows } = session
  const date = openAt.slice(0, 10)
  const open = intradayInstantNanos(openAt)
  const close = intradayInstantNanos(closeAt)
  const total = Number((close - open) / minuteNs)
  if (
    nyClock.format(new Date(openAt)) !== '09:30' ||
    closeAt.slice(0, 10) !== date ||
    open % minuteNs !== 0n ||
    close % minuteNs !== 0n ||
    total < 60 ||
    total > 390
  )
    throw new Error('Invalid regular session for ' + date)
  const origins = Array.from({ length: total }, (_, i) => i).filter((i) => isRollingXenonMinute(i, total))
  if (origins.length === 0 || (windows !== null && windows.length !== origins.length))
    throw new Error('Incomplete rolling schedule for ' + date)
  const counts = {
    MISSING_WINDOW: 0,
    NO_SIGNAL: 0,
    LATE_DECISION: 0,
    ANCHOR_UNAVAILABLE: 0,
    GRACE_DRIFT: 0,
    BELOW_ONE_SHARE: 0,
    ENTRY_UNAVAILABLE: 0,
    LIMIT_MISSED: 0,
    ENTRY_DEPTH: 0,
    EXIT_UNAVAILABLE: 0,
    EXIT_DEPTH: 0,
    MARKED: 0,
  }
  const onTime: PricedMark[] = []
  const recovered: PricedMark[] = []
  const unpricedExits = []
  let unresolved = 0n
  for (const [i, origin] of origins.entries()) {
    const plan = windows?.[i]
    const result =
      plan === undefined || plan === 'MISSING'
        ? 'MISSING_WINDOW'
        : plan === null
          ? 'NO_SIGNAL'
          : mark(plan, origin, open, close, settings)
    if (typeof result === 'string') {
      counts[result]++
      continue
    }
    if ('opened' in result) {
      const { opened, reason, retry } = result
      counts[reason]++
      if (retry === null) unresolved += BigInt(opened.shares) * opened.entryMicros
      else recovered.push(retry)
      unpricedExits.push({
        ...opened,
        entryMicros: String(opened.entryMicros),
        reason,
        retry: retry === null ? null : { afterMs: retry.afterMs, eventAt: retry.eventAt, ...proceeds(retry) },
      })
      continue
    }
    counts.MARKED++
    onTime.push(result)
  }
  const matchedOnly = summarize(date, onTime)
  const complete = unresolved === 0n && counts.MISSING_WINDOW === 0
  return {
    date,
    counts,
    marks: onTime.map((m) => ({
      symbol: m.symbol,
      side: m.side,
      shares: m.shares,
      origin: m.origin,
      minute: m.minute,
      entryMicros: String(m.entryMicros),
      ...proceeds(m),
    })),
    matchedOnly,
    unpricedExits,
    unresolvedEntryMicros: String(unresolved),
    allEntries: complete ? (recovered.length === 0 ? matchedOnly : summarize(date, [...onTime, ...recovered])) : null,
  }
}

export const replayRollingMarkouts = (input: unknown) => {
  const { sessions, ...settings } = Schema.decodeUnknownSync(Tape, strictParseOptions)(input)
  if (settings.exitRetryOffsetsMs.some((offset, i, offsets) => i > 0 && offset <= offsets[i - 1]))
    throw new Error('Exit retry offsets must increase')
  const days = sessions.map((s) => priceSession(s, settings))
  for (let i = 1; i < days.length; i++)
    if (days[i].date <= days[i - 1].date) throw new Error('Sessions must be unique and ordered')
  return { scope: 'ISOLATED_QUOTE_MARKOUTS', ...settings, sessions: days }
}

if (import.meta.main) {
  const [, , path, ...rest] = process.argv
  if (path === undefined || rest.length !== 0) throw new Error('Usage: bun rolling-markouts.ts <tape.json>')
  const bytes = readFileSync(path)
  const report = replayRollingMarkouts(JSON.parse(bytes.toString('utf8')))
  process.stdout.write(JSON.stringify({ inputSha256: sha256(bytes), ...report }) + '\n')
}

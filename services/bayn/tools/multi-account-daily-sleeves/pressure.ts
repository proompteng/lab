import { Effect, Result, Schema } from 'effect'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { currentEquityMarketProfile as market } from '@/src/jev/markets'
import { intradayInstantNanos as ns, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { Sha256Schema, UtcInstantSchema, UtcSourceTimestampSchema, NonNegativeIntegerSchema } from '@/src/schemas'
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import { paperFillQuotes } from './intraday-shadow/quotes'

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const directions = ['bid', 'ask'] as const
type Bucket = (typeof directions)[number]
const rule = {
  version: 'bayn.iex.pressure.v1',
  symbols: market.candidateSymbols,
  universe: market.universeSymbolHash,
  spreadBps: market.maximumEntrySpreadBps,
  maxAgeMs: 2000,
  capture: 'first-observation-minutes-[1,4)-each-ten-minutes',
  selection: 'largest-absolute-depth-imbalance-then-symbol',
  latencyMs: 2000,
  holdMs: 300_000,
  side: 'long',
  shares: 1,
  budgetMicros: 10_000_000_000,
  pricing: 'strict-prior-sip-ask-to-bid',
  stressBps: [1, 5],
  sessions: 20,
  minActive: 5,
  selector: 'positive-stress5-ex-best-day-else-cash',
  directions,
} as const
export const pressurePolicy = { ...rule, hash: hash(rule) }
const qSchema = Schema.Struct({
  symbol: Schema.String,
  feed: Schema.Literal('iex'),
  market_session: Schema.Literal('regular'),
  universe_symbol_hash: Schema.Literal(market.universeSymbolHash),
  delay_class: Schema.Literal('real_time_exchange_only'),
  event_at: UtcSourceTimestampSchema,
  ingested_at: UtcSourceTimestampSchema,
  bid_price: Schema.Finite,
  ask_price: Schema.Finite,
  bid_size: NonNegativeIntegerSchema,
  ask_size: NonNegativeIntegerSchema,
})
const cutsSchema = Schema.Array(
  Schema.Struct({
    slot: NonNegativeIntegerSchema,
    at: UtcInstantSchema,
    hash: Sha256Schema,
    quotes: Schema.Array(qSchema),
  }),
)
const decode = Schema.decodeUnknownResult(cutsSchema)
type Calendar = NonNullable<AuditSession['calendar']>
const micros = (x: number) => Math.round(x * 1_000_000)
interface Signal {
  slot: number
  symbol: string
  bucket: Bucket
  enter: string
  exit: string
  clip: number
}

// Select before loading any consolidated quote, including on days without a single Jev fill.
export const pressurePlan = (raw: unknown, calendar: Calendar) => {
  const decoded = decode(raw)
  const open = Date.parse(calendar.openAt),
    span = Date.parse(calendar.closeAt) - open
  if (Result.isFailure(decoded) || decoded.success.length === 0 || ![210 * 60000, 390 * 60000].includes(span))
    return null
  const cuts = decoded.success,
    signals: Signal[] = []
  const slots = span / 600000
  let previous = -1
  for (const cut of cuts) {
    const now = Date.parse(cut.at)
    const offset = now - open - cut.slot * 600000
    const names = new Set(cut.quotes.map((q) => q.symbol))
    if (
      cut.slot <= previous ||
      cut.slot >= slots ||
      offset < 60000 ||
      offset >= 240000 ||
      names.size !== cut.quotes.length ||
      names.size !== rule.symbols.length ||
      !rule.symbols.every((name) => names.has(name))
    )
      return null
    previous = cut.slot
    let strongest = 0,
      signal: Signal | null = null
    for (const q of cut.quotes) {
      const age = ns(cut.at) - ns(q.event_at)
      if (ns(q.ingested_at) >= ns(cut.at) || age <= 0n || age > millisecondsAsNanos(rule.maxAgeMs)) continue
      const bid = micros(q.bid_price),
        ask = micros(q.ask_price)
      if (
        !Number.isSafeInteger(ask) ||
        !Number.isSafeInteger(bid) ||
        bid <= 0 ||
        ask <= bid ||
        ask > rule.budgetMicros ||
        (ask - bid) * 20000 > rule.spreadBps * (ask + bid) ||
        q.bid_size === 0 ||
        q.ask_size === 0
      )
        continue
      const pressure = Math.abs(q.bid_size - q.ask_size) / (q.bid_size + q.ask_size)
      if (
        pressure === 0 ||
        pressure < strongest ||
        (pressure === strongest && signal !== null && signal.symbol < q.symbol)
      )
        continue
      strongest = pressure
      const entry = now + rule.latencyMs
      signal = {
        slot: cut.slot,
        symbol: q.symbol,
        bucket: q.bid_size > q.ask_size ? 'bid' : 'ask',
        enter: new Date(entry).toISOString(),
        exit: new Date(entry + rule.holdMs).toISOString(),
        clip: Math.floor(rule.budgetMicros / ask),
      }
    }
    if (signal !== null) signals.push(signal)
  }
  return { policy: pressurePolicy.hash, slots, captured: cuts.length, inputHash: hash(cuts), signals }
}

type Plan = NonNullable<ReturnType<typeof pressurePlan>>
type Quote = AuditSession['market']['quotes'][number]
const touch = (book: readonly Quote[], symbol: string, at: string) => {
  const time = ns(at)
  const eligible = book.filter(
    (q) =>
      q.feed === 'sip' &&
      q.symbol === symbol &&
      ns(q.at) < time &&
      time - ns(q.at) <= millisecondsAsNanos(rule.maxAgeMs),
  )
  const last = eligible.toSorted((a, b) => Number(ns(b.at) - ns(a.at)))[0]
  if (
    last === undefined ||
    last.askMicros === null ||
    last.bidMicros === null ||
    BigInt(last.askMicros) <= BigInt(last.bidMicros) ||
    last.askShares < 1 ||
    last.bidShares < 1 ||
    eligible.some(
      (q) =>
        ns(q.at) === ns(last.at) &&
        (q.bidMicros !== last.bidMicros ||
          q.askMicros !== last.askMicros ||
          q.bidShares !== last.bidShares ||
          q.askShares !== last.askShares),
    )
  )
    return null
  return {
    at: last.at,
    ask: BigInt(last.askMicros),
    bid: BigInt(last.bidMicros),
    bidShares: last.bidShares,
    askShares: last.askShares,
  }
}

export const pricePressure = (plan: Plan, book: readonly Quote[]) => {
  const buckets = directions.map((bucket) => {
    const selected = plan.signals.filter((s) => s.bucket === bucket)
    let missing = 0,
      depthCovered = 0,
      pnl = 0n,
      turnover = 0n
    for (const s of selected) {
      const start = touch(book, s.symbol, s.enter),
        end = touch(book, s.symbol, s.exit)
      if (start === null || end === null || start.ask > rule.budgetMicros) {
        missing++
        continue
      }
      if (start.askShares >= s.clip && end.bidShares >= s.clip) depthCovered++
      pnl += end.bid - start.ask
      turnover += end.bid + start.ask
    }
    const stressed = (bps: bigint) => (missing > 0 ? null : (pnl - (turnover * bps + 9999n) / 10000n).toString())
    return {
      bucket,
      signals: selected.length,
      missing,
      depthCovered,
      turnoverMicros: missing > 0 ? null : turnover.toString(),
      touchMicros: stressed(0n),
      stress1Micros: stressed(1n),
      stress5Micros: stressed(5n),
    }
  })
  return {
    policy: plan.policy,
    slots: plan.slots,
    captured: plan.captured,
    inputHash: plan.inputHash,
    signalHash: hash(plan.signals),
    bookHash: hash(book),
    buckets,
  }
}

export const measurePressure = Effect.fn('daily-sleeves.measurePressure')(function* (
  raw: unknown,
  calendar: Calendar,
  nextOpen: string,
  account: string,
) {
  const plan = pressurePlan(raw, calendar)
  if (plan === null) return { blocked: 'inputs' as const }
  const instants = plan.signals.flatMap(({ symbol, enter, exit }) => [
    { symbol, at: enter },
    { symbol, at: exit },
  ])
  return yield* paperFillQuotes(instants).pipe(
    Effect.timeout('80 seconds'),
    Effect.match({
      onFailure: (error) => ({ blocked: error._tag === 'TimeoutError' ? ('timeout' as const) : error.reason }),
      onSuccess: (book) => ({
        ...pricePressure(plan, book),
        open: calendar.openAt,
        nextOpen,
        accountHash: sha256(account),
      }),
    }),
  )
})
export type PressureResult = Effect.Success<ReturnType<typeof measurePressure>>
type Day = Extract<PressureResult, { open: string }>
export const choosePressure = (days: readonly Day[]) => {
  let choice: Bucket | null = null,
    best = 0n
  for (const [i, bucket] of directions.entries()) {
    const active = days.map((d) => d.buckets[i]!).filter((b) => b.signals > 0)
    if (active.length < rule.minActive || active.some((b) => b.stress5Micros === null)) continue
    const net = active.map((b) => BigInt(b.stress5Micros!))
    const robust = net.reduce((a, b) => a + b, 0n) - net.reduce((a, b) => (a > b ? a : b), 0n)
    if (robust > best) {
      choice = bucket
      best = robust
    }
  }
  return choice
}
interface Frozen {
  forOpen: string
  frozenAt: string
  sourceRevision: string
  historyHash: string
  bucket: Bucket | null
}
interface Observation {
  day: Day
  applied: Frozen | null
}
export interface PressureTrack {
  observations: Observation[]
  next: Frozen
}

export const learnPressure = (previous: PressureTrack | null, day: Day, frozenAt: string, sourceRevision: string) => {
  if (day.policy !== pressurePolicy.hash || !(ns(day.open) < ns(frozenAt) && ns(frozenAt) < ns(day.nextOpen)))
    return null
  const prior = previous?.observations ?? [],
    last = prior.at(-1)?.day,
    frozen = previous?.next
  if (
    previous !== null &&
    (frozen === undefined ||
      last === undefined ||
      last.nextOpen !== frozen.forOpen ||
      last.accountHash !== day.accountHash ||
      ns(frozen.forOpen) > ns(day.open) ||
      !(ns(last.open) < ns(frozen.frozenAt) && ns(frozen.frozenAt) < ns(frozen.forOpen)) ||
      prior.some((o) => o.day.policy !== day.policy) ||
      frozen.historyHash !== hash(prior) ||
      frozen.bucket !== choosePressure(prior.map((o) => o.day)))
  )
    return null
  const missedOpen = frozen !== undefined && frozen.forOpen !== day.open ? frozen.forOpen : null
  const applied = missedOpen === null ? (frozen ?? null) : null
  const observations = [...(missedOpen === null ? prior : []), { day, applied }].slice(-rule.sessions)
  const next = {
    forOpen: day.nextOpen,
    frozenAt,
    sourceRevision,
    historyHash: hash(observations),
    bucket: choosePressure(observations.map((o) => o.day)),
  }
  const paired = observations.filter((o) => o.applied !== null)
  const selected = paired.flatMap((o) => o.day.buckets.filter((b) => b.bucket === o.applied?.bucket))
  const missing = selected.reduce((n, b) => n + b.missing, 0)
  const total = (key: 'stress1Micros' | 'stress5Micros' | 'turnoverMicros') =>
    missing > 0 || paired.length === 0 ? null : selected.reduce((n, b) => n + BigInt(b[key]!), 0n).toString()
  return {
    track: { observations, next },
    report: {
      mode: 'shadow' as const,
      day,
      applied,
      missedOpen,
      next,
      rolling: {
        pairedSessions: paired.length,
        selectedSessions: selected.length,
        signals: selected.reduce((n, b) => n + b.signals, 0),
        missing,
        stress1Micros: total('stress1Micros'),
        stress5Micros: total('stress5Micros'),
        turnoverMicros: total('turnoverMicros'),
      },
    },
  }
}

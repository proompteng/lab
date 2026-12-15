import { planIntradayExit, replayIntradayCore, type IntradayTape } from '@/src/strategy/deterministic-intraday-core'
import { intradayLimits, intradayRisk, micros } from '@/src/strategy/deterministic-intraday-core/model'
import { currentEquityMarketProfile } from '@/src/jev/markets'
import { intradayInstantNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import {
  catchupFollowersIdle,
  catchupGroups,
} from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import {
  openingBreakout,
  openingStocks,
} from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { isUtcSourceTimestamp } from '@/src/schemas'
import { closeTime, minuteMs, quoteWindowMs } from './data'
import type { ShadowQuote } from './quotes'

export const shadowSleeves = ['W92-06', 'W81-01', 'W9-1'] as const
export type Sleeve = (typeof shadowSleeves)[number]
export type Quotes = Readonly<Record<string, ShadowQuote | null>>

// Independent unit NAVs. Cash intent is signed notional, share intent is already scaled by signal price.
interface Signal {
  slot: number
  sleeve: Sleeve
  symbol: string
  minute: number
  exitBy: number
  units: 'shares' | 'signed_notional'
  intent: number
  qqqShares: number
  admitted: boolean
}

export interface Decisions {
  entries: Signal[]
  exits: number[]
}

interface Leg {
  symbol: string
  shares: number
  price: number
  quote: ShadowQuote
}

interface Ticket extends Signal {
  decidedAt: number
  entry: Leg[] | null
  miss: 'data_gap' | 'no_capacity' | 'late' | 'missing_quote' | 'quote_failure' | null
  exit: Leg[] | null
  exitAttempts: { at: number; status: 'priced' | 'missing_quote' | 'quote_failure' }[]
}

export interface Cut extends Decisions {
  through: number
  at: number
  revision: string
  inputHash: string
  bars: { expected: number; missing: number; empty: boolean }
  late: boolean
  skipped: number
  gaps: Partial<Record<Sleeve, string[]>>
  screen: ReturnType<typeof screenEntries>
}

export interface Journal {
  session: string
  openMs: number
  minutes: 210 | 390
  historyHash: string
  cuts: (Omit<Cut, 'entries'> & { admissions: Signal[] })[]
  tickets: Ticket[]
}

const decisionGaps = (
  tape: IntradayTape,
  history: readonly IntradayTape[],
  through: number,
  journal: Journal,
  { gapWatch, attempts }: ReturnType<typeof replayIntradayCore>,
): Cut['gaps'] => {
  const gaps: Cut['gaps'] = {}
  const missing = (sleeve: Sleeve, symbol: string) => {
    const names = (gaps[sleeve] ??= [])
    if (!names.includes(symbol)) names.push(symbol)
  }
  if (through <= 10) {
    // The first print fixes the watch list. Later bars cannot add an unwatched stock.
    for (const name of [...openingStocks, 'QQQ'] as const) {
      const last = name === 'QQQ' || gapWatch.includes(name) ? through : 0
      for (let i = 0; i <= last; i++) if (tape.one[name]?.[i] == null) missing('W9-1', name)
    }
  }
  for (const t of journal.tickets) {
    if (
      t.entry === null ||
      t.exit !== null ||
      t.sleeve !== 'W9-1' ||
      t.exitAttempts.length > 0 ||
      through + 1 >= t.exitBy
    )
      continue
    if (tape.one[t.symbol]?.[through] == null) missing(t.sleeve, t.symbol)
  }
  const b = (through + 1) / 5 - 1
  if (Number.isInteger(b) && b >= 2 && b + 4 <= tape.minutes / 5 - 1) {
    for (const group of catchupGroups) {
      if (group.panel === 'sectors' && b + 1 > 53) continue
      const sleeve = group.panel === 'core' ? 'W81-01' : 'W92-06'
      const indices = [b - 2, b - 1, b]
      const firstHole = (name: string) => indices.find((i) => tape[group.panel][name]?.[i] == null)
      const missingLeaders = group.leaders.filter((name) => firstHole(name) !== undefined)
      for (const name of missingLeaders) missing(sleeve, name)
      for (const name of group.followers) {
        const hole = firstHole(name)
        if (hole === undefined) continue
        const start = 5 * hole
        // A pre-gap reservation lasts at least until its deadline. The second
        // slot exhausts the group. Never rely on a decision made after the gap.
        const reserved = attempts.some(
          ({ candidate: c }) =>
            c.decisionMinute < start &&
            (c.slot === group.slot + 1 || (c.slot === group.slot && c.exitByMinute > 5 * b)),
        )
        if (missingLeaders.length > 0 || (!reserved && !catchupFollowersIdle(group, tape, history, b))) {
          missing(sleeve, name)
          continue
        }
        // The reference schedule and the shadow can close at different times.
        // A later hole cannot affect either after both exits are accounted for.
        const prior = attempts.filter(({ candidate }) => candidate.symbol === name)
        const tickets = journal.tickets.filter((t) => t.symbol === name)
        const cutoff = millisecondsAsNanos(journal.openMs + start * minuteMs)
        if (
          prior.length !== tickets.length ||
          prior.some(({ candidate, exitFillMinute }) => {
            const t = tickets.find((t) => t.slot === candidate.slot)
            return (
              exitFillMinute === null ||
              exitFillMinute >= start ||
              t === undefined ||
              !closedAsRecorded(journal, t) ||
              t.exit!.some((leg) => intradayInstantNanos(leg.quote.at) >= cutoff)
            )
          })
        )
          missing(sleeve, name)
      }
    }
  }
  return gaps
}

export const decide = (
  tape: IntradayTape,
  history: readonly IntradayTape[],
  through: number,
  journal: Journal,
): Decisions & Pick<Cut, 'gaps'> => {
  if (
    journal.session !== tape.session ||
    history.length !== intradayRisk.lookback ||
    history.some((day, i) => day.session >= tape.session || (i > 0 && day.session <= history[i - 1]!.session))
  )
    throw new RangeError('Shadow decisions require the previous 40 sessions')
  const replay = replayIntradayCore(tape, history, through, { requireReferenceLiquidation: false })
  const { attempts, orbWatch, gapWatch } = replay
  const entries: Signal[] = []
  const exits: number[] = []
  for (const { candidate: c, admitted } of attempts) {
    // Retain W10's admission order, but only open positions in the selected three books.
    if (c.sleeve === 'W8-2' || c.nativeWeight <= 0) continue
    if (c.decisionMinute === through && !journal.tickets.some((t) => t.slot === c.slot))
      entries.push({
        slot: c.slot,
        sleeve: c.sleeve,
        symbol: c.symbol,
        minute: through,
        exitBy: c.exitByMinute,
        units: c.intentUnits,
        intent: c.intent,
        qqqShares: c.qqqIntentShares,
        admitted,
      })
  }
  for (const t of journal.tickets) {
    if (t.entry === null || t.exit !== null) continue
    const candidate = attempts.find((a) => a.candidate.slot === t.slot)?.candidate
    // An intent to close survives missing marks. Never silently abandon a position at its deadline.
    if (
      t.exitAttempts.length > 0 ||
      through + 1 >= t.exitBy ||
      (candidate?.symbol === t.symbol &&
        planIntradayExit({
          candidate,
          session: tape,
          throughMinute: through,
          entryFillPriceMicros: micros(t.entry[0]!.price),
          oneMinuteBars: tape.one[t.symbol] ?? [],
        }) === 'flatten')
    )
      exits.push(t.slot)
  }
  const gaps = decisionGaps(tape, history, through, journal, replay)
  const opening = [...history.slice(-14), tape]
  const missingClose = openingStocks.filter((name) =>
    opening.some((d) => !Number.isFinite(d.previousClose[name]) || (d.previousClose[name] ?? 0) <= 0),
  )
  const add = (sleeve: Sleeve, missing: readonly string[]) => {
    if (missing.length > 0) gaps[sleeve] = [...new Set([...(gaps[sleeve] ?? []), ...missing])]
  }
  if (through <= 10) add('W9-1', missingClose)

  // W8 is not traded here, but its runners reserve streams first. Bound the possible
  // roster before allowing a missing reference bar to free space for another sleeve.
  if (entries.length > 0 && through >= 5 && through < 119 + 15) {
    const hole = (symbol: string, last: number) => {
      const bars = tape.one[symbol]
      if (bars === undefined || bars.length <= last) return true
      for (let m = 0; m <= last; m++) if (bars[m] == null) return true
      return false
    }
    // A missing opening print can change either watch list. Later gaps in the first
    // five bars exclude only that stock from the volume ranking. Restoring it
    // can displace a ranked name, never promote another unranked name.
    const gapThrough = Math.min(through, 10)
    const unknownWatch = missingClose.length > 0 || hole('QQQ', gapThrough) || openingStocks.some((s) => hole(s, 0))
    const runners = unknownWatch
      ? openingStocks
      : [...orbWatch, ...openingStocks.filter((s) => hole(s, 4) || (gapWatch.includes(s) && hole(s, gapThrough)))]
    const lastTailwindMinute = Math.max(
      -1,
      ...orbWatch.map((s) => openingBreakout(tape, tape.one[s]!, through).checkedThrough),
    )
    const uncertain = [
      ...missingClose,
      ...runners.filter((s) => hole(s, Math.min(through, 119))),
      ...intradayLimits.benchmarks.filter((s) =>
        s === 'QQQ' ? hole(s, Math.min(through, 29)) : lastTailwindMinute >= 0 && hole(s, lastTailwindMinute),
      ),
    ]
    if (uncertain.length > 0) {
      for (const entry of entries) {
        const potential = new Set([
          ...intradayLimits.benchmarks,
          ...runners,
          ...attempts.map((o) => o.candidate.symbol),
        ])
        if (entry.units === 'signed_notional') for (const name of intradayLimits.extraLeaders) potential.add(name)
        if (potential.size > intradayLimits.maxSymbols) add(entry.sleeve, uncertain)
      }
    }
  }
  return { entries, exits, gaps }
}

const symbols = (signal: Signal) => (signal.qqqShares === 0 ? [signal.symbol] : [signal.symbol, 'QQQ'])
export const entryNames = (entries: Signal[]) => [...new Set(entries.filter((s) => s.admitted).flatMap(symbols))]
export const entryScreen = { maxAgeMs: 1000, maxSpreadBps: currentEquityMarketProfile.maximumEntrySpreadBps } as const

const validQuote = (q: ShadowQuote) =>
  typeof q.at === 'string' &&
  isUtcSourceTimestamp(q.at) &&
  Number.isSafeInteger(Math.round(q.bid * 1e6)) &&
  Math.round(q.bid * 1e6) > 0 &&
  Number.isSafeInteger(Math.round(q.ask * 1e6)) &&
  q.ask >= q.bid &&
  Number.isSafeInteger(q.bidSize) &&
  q.bidSize > 0 &&
  Number.isSafeInteger(q.askSize) &&
  q.askSize > 0

// Freeze admission before either feed's forward window. The faster SIP mark may
// predate the first forward IEX quote, which therefore cannot be used as a filter.
export const screenEntries = (entries: Signal[], at: number, quotes: Quotes | null) => {
  if (quotes === null) return null
  const check = (symbol: string) => {
    const q = quotes[symbol]
    if (q == null || !validQuote(q)) return null
    const age = millisecondsAsNanos(at) - intradayInstantNanos(q.at)
    if (age <= 0n || age > millisecondsAsNanos(entryScreen.maxAgeMs)) return null
    const bid = micros(q.bid),
      ask = micros(q.ask)
    return (ask - bid) * 20_000n <= (ask + bid) * BigInt(entryScreen.maxSpreadBps)
  }
  const slots: number[] = [],
    unavailable: number[] = []
  for (const s of entries) {
    if (!s.admitted) continue
    const checks = symbols(s).map(check)
    if (checks.includes(null)) unavailable.push(s.slot)
    else if (checks.every(Boolean)) slots.push(s.slot)
  }
  return { quotes, slots, unavailable }
}

const blocked = (cut: Cut, s: Signal) => cut.skipped > 0 || cut.bars.empty || cut.gaps[s.sleeve] !== undefined

export const quoteSymbols = (journal: Journal, cut: Cut) => [
  ...new Set([
    ...(cut.late ? [] : entryNames(cut.entries.filter((s) => !blocked(cut, s)))),
    ...journal.tickets
      .filter((t) => cut.exits.includes(t.slot))
      .flatMap((t) => t.entry?.map((leg) => leg.symbol) ?? []),
  ]),
]

const mark = (
  journal: Journal,
  at: number,
  quotes: Quotes,
  symbol: string,
  intent: number,
  units: Signal['units'],
): Leg | null => {
  const quote = quotes[symbol]
  if (quote == null || !validQuote(quote) || !Number.isSafeInteger(at) || at < journal.openMs) return null
  const event = intradayInstantNanos(quote.at)
  if (
    event <= millisecondsAsNanos(at) ||
    event > millisecondsAsNanos(Math.min(at + quoteWindowMs, closeTime(journal) - 1))
  )
    return null
  const price = intent > 0 ? quote.ask : quote.bid
  const shares = units === 'shares' ? intent : intent / price
  return { symbol, price, shares, quote }
}

// Validate both sides against the recorded admission before using persisted prices.
export const closedAsRecorded = (journal: Journal, t: Ticket) => {
  const attempt = t.exitAttempts.at(-1)
  if (t.miss !== null || attempt?.status !== 'priced') return false
  // An unpriced exit stays due on every subsequent cut until the first complete mark.
  let seen = 0
  let previous = t.decidedAt
  for (const cut of journal.cuts) {
    if (!cut.exits.includes(t.slot)) {
      if (seen < t.exitAttempts.length && (seen > 0 || cut.through + 1 >= t.exitBy)) return false
      continue
    }
    const receipt = t.exitAttempts[seen++]
    if (
      receipt === undefined ||
      receipt.at !== cut.at ||
      receipt.at <= previous ||
      cut.exits.indexOf(t.slot) !== cut.exits.lastIndexOf(t.slot) ||
      (receipt !== attempt && receipt.status !== 'missing_quote')
    )
      return false
    previous = cut.at
  }
  if (seen !== t.exitAttempts.length) return false
  const legs = symbols(t)
  if (t.entry?.length !== legs.length || t.exit?.length !== legs.length) return false
  return legs.every((symbol, i) => {
    const buy = t.entry![i]!,
      sell = t.exit![i]!
    if (buy.symbol !== symbol || sell.symbol !== symbol) return false
    const open = mark(
      journal,
      t.decidedAt,
      { [symbol]: buy.quote },
      symbol,
      i === 0 ? t.intent : t.qqqShares,
      i === 0 ? t.units : 'shares',
    )
    const close = mark(journal, attempt.at, { [symbol]: sell.quote }, symbol, -buy.shares, 'shares')
    return (
      open !== null &&
      close !== null &&
      open.price === buy.price &&
      open.shares === buy.shares &&
      close.price === sell.price &&
      close.shares === sell.shares
    )
  })
}

const together = (legs: (Leg | null)[]) => (legs.every((leg): leg is Leg => leg !== null) ? legs : null)

// The mark reader returns the first executable quote strictly after the decision. No bar-open fills.
export const settleCut = (journal: Journal, cut: Cut, quotes: Quotes | null): Journal => {
  if ((journal.cuts.at(-1)?.through ?? -1) >= cut.through) return journal
  const { entries, exits, ...record } = cut
  const admissions = entries.filter((s) => s.admitted).map((s) => ({ ...s }))
  const tickets = journal.tickets.map((t) => {
    if (!exits.includes(t.slot) || t.entry === null || t.exit !== null) return t
    const legs = t.entry.map((leg) => mark(journal, cut.at, quotes ?? {}, leg.symbol, -leg.shares, 'shares'))
    const exit = together(legs)
    const invalid = t.entry.some(({ symbol }, i) => quotes?.[symbol] != null && legs[i] === null)
    return {
      ...t,
      exit,
      exitAttempts: [
        ...t.exitAttempts,
        {
          at: cut.at,
          status:
            exit !== null
              ? ('priced' as const)
              : quotes === null || invalid
                ? ('quote_failure' as const)
                : ('missing_quote' as const),
        },
      ],
    }
  })
  for (const s of entries) {
    const declined = !s.admitted
      ? 'no_capacity'
      : cut.late
        ? 'late'
        : blocked(cut, s)
          ? 'data_gap'
          : quotes === null
            ? 'quote_failure'
            : null
    const entry =
      declined === null
        ? together([
            mark(journal, cut.at, quotes ?? {}, s.symbol, s.intent, s.units),
            ...(s.qqqShares === 0 ? [] : [mark(journal, cut.at, quotes ?? {}, 'QQQ', s.qqqShares, 'shares')]),
          ])
        : null
    tickets.push({
      ...s,
      decidedAt: cut.at,
      entry,
      miss: declined ?? (entry === null ? 'missing_quote' : null),
      exit: null,
      exitAttempts: [],
    })
  }
  return { ...journal, cuts: [...journal.cuts, { ...record, admissions, exits }], tickets }
}

export const score = (journal: Journal) =>
  shadowSleeves.map((sleeve) => {
    const orders = journal.tickets.filter((t) => t.sleeve === sleeve)
    let cash = 0,
      mid = 0,
      turnover = 0,
      open = 0,
      closed = 0
    for (const { entry, exit } of orders) {
      if (entry === null) continue
      if (exit === null) open++
      else closed++
      // Entry marks already incur turnover and modeled fees, even when the exit is unpriced.
      // Keep realized P&L and spread restricted to completed tickets.
      for (const leg of [...entry, ...(exit ?? [])]) {
        const amount = leg.price * leg.shares
        turnover += Math.abs(amount)
        if (exit !== null) {
          cash -= amount
          mid -= (leg.shares * (leg.quote.ask + leg.quote.bid)) / 2
        }
      }
    }
    const grossBps = cash * 10000
    const feeBps = (turnover * intradayRisk.shadowRoundTripBps) / 2
    // The executable spread is in gross already. Stress adds 2, 5 or 10 bp round trip on actual turnover.
    return {
      sleeve,
      signals: orders.length,
      open,
      closed,
      missed: orders.length - open - closed,
      turnover,
      midMoveBps: mid * 10000,
      spreadBps: mid * 10000 - grossBps,
      feeBps,
      realizedBps: grossBps,
      netBps: open === 0 ? grossBps - feeBps : null,
      stress5Bps: open === 0 ? grossBps - 2.5 * turnover : null,
      stress10Bps: open === 0 ? grossBps - 5 * turnover : null,
    }
  })

export type AuditPrices = Readonly<Record<string, Quotes | null>>

const closedTickets = (journal: Journal) => journal.tickets.filter((ticket) => ticket.exit !== null)

const midpoint = (leg: Leg) => (leg.quote.ask + leg.quote.bid) / 2

const attribute = (slot: number, sleeve: Sleeve, phase: 'entry' | 'exit', iex: Leg, sip: Leg) => {
  const { symbol, shares } = iex
  const midMoveBps = (midpoint(iex) - midpoint(sip)) * shares * 10_000
  const grossDeltaBps = (iex.price - sip.price) * shares * 10_000
  const feeSavingsBps = ((iex.price - sip.price) * Math.abs(shares) * intradayRisk.shadowRoundTripBps) / 2
  return {
    slot,
    sleeve,
    phase,
    symbol,
    shares,
    iexAt: iex.quote.at,
    sipAt: sip.quote.at,
    midMoveBps,
    spreadSavingsBps: grossDeltaBps - midMoveBps,
    feeSavingsBps,
    netDeltaBps: grossDeltaBps + feeSavingsBps,
  }
}

interface MissingMark {
  slot: number
  symbol: string
  phase: 'entry' | 'exit'
  reason: 'quote_failure' | 'missing_quote'
}

export const auditPrices = async (
  journal: Journal,
  read: (at: number, symbols: string[]) => Promise<Quotes | null>,
) => {
  const requests = new Map<number, Set<string>>()
  const add = (at: number, legs: Leg[]) => {
    const names = requests.get(at) ?? new Set<string>()
    for (const leg of legs) names.add(leg.symbol)
    requests.set(at, names)
  }
  for (const ticket of closedTickets(journal)) {
    add(ticket.decidedAt, ticket.entry!)
    add(ticket.exitAttempts.at(-1)!.at, ticket.exit!)
  }
  const prices: Record<string, Quotes | null> = {}
  for (const [at, names] of requests) prices[at] = await read(at, [...names])
  return prices
}

// Execution remains tied to IEX. Reprice only complete pairs, retaining both forward timestamps.
export const comparePrices = (journal: Journal, prices: AuditPrices) => {
  const closed = closedTickets(journal)
  const missing: MissingMark[] = []
  const legs: ReturnType<typeof attribute>[] = []
  const reprice = (ticket: Ticket, phase: 'entry' | 'exit', at: number) => {
    const quotes = prices[at]
    return together(
      ticket[phase]!.map(({ symbol, shares }) => {
        const leg = mark(journal, at, quotes ?? {}, symbol, shares, 'shares')
        if (leg === null)
          missing.push({
            slot: ticket.slot,
            symbol,
            phase,
            reason: quotes == null || !Object.hasOwn(quotes, symbol) ? 'quote_failure' : 'missing_quote',
          })
        return leg
      }),
    )
  }
  const original: Ticket[] = [],
    consolidated: Ticket[] = []
  for (const t of closed) {
    const entry = reprice(t, 'entry', t.decidedAt)
    const exit = reprice(t, 'exit', t.exitAttempts.at(-1)!.at)
    if (entry === null || exit === null) continue
    for (const [phase, paired] of [
      ['entry', entry],
      ['exit', exit],
    ] as const)
      for (const [i, leg] of paired.entries()) legs.push(attribute(t.slot, t.sleeve, phase, t[phase]![i]!, leg))
    original.push(t)
    consolidated.push({ ...t, entry, exit })
  }
  return {
    eligible: closed.length,
    matched: original.length,
    slots: original.map((t) => t.slot),
    prices,
    missing,
    legs,
    iex: score({ ...journal, tickets: original }),
    sip: score({ ...journal, tickets: consolidated }),
  }
}

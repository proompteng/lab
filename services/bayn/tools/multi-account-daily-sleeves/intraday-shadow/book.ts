import { planIntradayExit, replayIntradayCore, type IntradayTape } from '@/src/strategy/deterministic-intraday-core'
import { intradayRisk, micros } from '@/src/strategy/deterministic-intraday-core/model'
import { currentEquityMarketProfile } from '@/src/jev/markets'
import { intradayInstantNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import type { ShadowQuote } from './quotes'

export const shadowSleeves = ['W92-06', 'W81-01', 'W9-1'] as const
type Sleeve = (typeof shadowSleeves)[number]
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
  miss: 'no_capacity' | 'late' | 'missing_quote' | 'quote_failure' | null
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
  screen: ReturnType<typeof screenEntries>
}

export interface Journal {
  session: string
  minutes: 210 | 390
  historyHash: string
  cuts: Omit<Cut, 'entries' | 'exits'>[]
  tickets: Ticket[]
}

export const decide = (
  tape: IntradayTape,
  history: readonly IntradayTape[],
  through: number,
  journal: Journal,
): Decisions => {
  if (
    journal.session !== tape.session ||
    history.length !== intradayRisk.lookback ||
    history.some((day) => day.session >= tape.session)
  )
    throw new RangeError('Shadow decisions require the previous 40 sessions')
  const { attempts } = replayIntradayCore(tape, history, through, { requireReferenceLiquidation: false })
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
  return { entries, exits }
}

const symbols = (signal: Signal) => (signal.qqqShares === 0 ? [signal.symbol] : [signal.symbol, 'QQQ'])
export const entryNames = (entries: Signal[]) => [...new Set(entries.filter((s) => s.admitted).flatMap(symbols))]
export const entryScreen = { maxAgeMs: 1000, maxSpreadBps: currentEquityMarketProfile.maximumEntrySpreadBps } as const

// Freeze admission before either feed's forward window. The faster SIP mark may
// predate the first forward IEX quote, which therefore cannot be used as a filter.
export const screenEntries = (entries: Signal[], at: number, quotes: Quotes | null) => {
  if (quotes === null) return null
  const eligible = (symbol: string) => {
    const q = quotes[symbol]
    if (q == null) return false
    const age = millisecondsAsNanos(at) - intradayInstantNanos(q.at)
    const bid = micros(q.bid),
      ask = micros(q.ask)
    return (
      age > 0n &&
      age <= millisecondsAsNanos(entryScreen.maxAgeMs) &&
      (ask - bid) * 20_000n <= (ask + bid) * BigInt(entryScreen.maxSpreadBps)
    )
  }
  return { quotes, slots: entries.filter((s) => s.admitted && symbols(s).every(eligible)).map((s) => s.slot) }
}

export const quoteSymbols = (journal: Journal, cut: Cut) => [
  ...new Set([
    ...(cut.late ? [] : entryNames(cut.entries)),
    ...journal.tickets
      .filter((t) => cut.exits.includes(t.slot))
      .flatMap((t) => t.entry?.map((leg) => leg.symbol) ?? []),
  ]),
]

const mark = (quotes: Quotes, symbol: string, intent: number, units: Signal['units']): Leg | null => {
  const quote = quotes[symbol]
  if (quote == null) return null
  const price = intent > 0 ? quote.ask : quote.bid
  const shares = units === 'shares' ? intent : intent / price
  return { symbol, price, shares, quote }
}

const together = (legs: (Leg | null)[]) => (legs.every((leg): leg is Leg => leg !== null) ? legs : null)

// The mark reader returns the first executable quote strictly after the decision. No bar-open fills.
export const settleCut = (journal: Journal, cut: Cut, quotes: Quotes | null): Journal => {
  if ((journal.cuts.at(-1)?.through ?? -1) >= cut.through) return journal
  const { entries, exits, ...record } = cut
  const tickets = journal.tickets.map((t) => {
    if (!exits.includes(t.slot) || t.entry === null || t.exit !== null) return t
    const exit = together(t.entry.map((leg) => mark(quotes ?? {}, leg.symbol, -leg.shares, 'shares')))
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
              : quotes === null
                ? ('quote_failure' as const)
                : ('missing_quote' as const),
        },
      ],
    }
  })
  for (const s of entries) {
    const declined = !s.admitted ? 'no_capacity' : cut.late ? 'late' : quotes === null ? 'quote_failure' : null
    const entry =
      declined === null
        ? together([
            mark(quotes ?? {}, s.symbol, s.intent, s.units),
            ...(s.qqqShares === 0 ? [] : [mark(quotes ?? {}, 'QQQ', s.qqqShares, 'shares')]),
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
  return { ...journal, cuts: [...journal.cuts, record], tickets }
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
        const leg = mark(quotes ?? {}, symbol, shares, 'shares')
        if (leg === null)
          missing.push({ slot: ticket.slot, symbol, phase, reason: quotes == null ? 'quote_failure' : 'missing_quote' })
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

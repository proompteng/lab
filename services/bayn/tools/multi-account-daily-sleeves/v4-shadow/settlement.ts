import { Result } from 'effect'

import { OrderSide, type Fill } from '@/src/execution/contracts'
import { actualAlphaProtectionPrices } from '@/src/strategy/intraday-alpha/exit-plan'
import type { Quotes } from '../intraday-shadow/book'
import type { ShadowQuote } from '../intraday-shadow/quotes'
import {
  priceToMicros,
  type V4ShadowCut,
  type V4ShadowJournal,
  type V4ShadowQuoteMark,
  type V4ShadowTicket,
} from './types'

export const evaluateQuoteMark = (
  direction: 'LONG' | 'SHORT',
  kind: 'entry' | 'exit',
  quote: ShadowQuote | null | undefined,
  opts: {
    readonly entryLimitMicros?: bigint
    readonly stopLimitMicros?: bigint
    readonly quoteFailed?: boolean
  } = {},
): V4ShadowQuoteMark => {
  if (opts.quoteFailed === true) {
    return {
      status: 'quote_failure',
      quote: null,
      fillPriceMicros: null,
      midPriceMicros: null,
      spreadCostMicros: null,
      collarSlackBps: null,
      stopCollarPass: null,
    }
  }
  if (quote === null || quote === undefined) {
    return {
      status: 'missing_quote',
      quote: null,
      fillPriceMicros: null,
      midPriceMicros: null,
      spreadCostMicros: null,
      collarSlackBps: null,
      stopCollarPass: null,
    }
  }
  const bidMicros = priceToMicros(quote.bid, 'DOWN')
  const askMicros = priceToMicros(quote.ask, 'UP')
  const midMicros = (bidMicros + askMicros) / 2n
  const isBuy = (kind === 'entry' && direction === 'LONG') || (kind === 'exit' && direction === 'SHORT')
  const touchMicros = isBuy ? askMicros : bidMicros
  const spreadCostPerShare = isBuy ? touchMicros - midMicros : midMicros - touchMicros

  if (kind === 'entry' && opts.entryLimitMicros !== undefined) {
    const limit = opts.entryLimitMicros
    const pass = direction === 'LONG' ? touchMicros <= limit : touchMicros >= limit
    const slackBps =
      limit > 0n ? Number(((direction === 'LONG' ? limit - touchMicros : touchMicros - limit) * 10_000n) / limit) : null
    return {
      status: pass ? 'filled' : 'collar_miss',
      quote,
      fillPriceMicros: touchMicros.toString(),
      midPriceMicros: midMicros.toString(),
      spreadCostMicros: spreadCostPerShare.toString(),
      collarSlackBps: slackBps,
      stopCollarPass: null,
    }
  }

  let stopCollarPass: boolean | null = null
  if (kind === 'exit' && opts.stopLimitMicros !== undefined) {
    stopCollarPass = direction === 'LONG' ? touchMicros >= opts.stopLimitMicros : touchMicros <= opts.stopLimitMicros
  }
  return {
    status: 'filled',
    quote,
    fillPriceMicros: touchMicros.toString(),
    midPriceMicros: midMicros.toString(),
    spreadCostMicros: spreadCostPerShare.toString(),
    collarSlackBps: null,
    stopCollarPass,
  }
}

export const v4CutQuoteSymbols = (cut: V4ShadowCut): readonly string[] =>
  [...new Set([...cut.entries.map((e) => e.symbol), ...cut.exits.map((e) => e.symbol)])].sort()

export const settleV4ShadowCut = (
  journal: V4ShadowJournal,
  cut: V4ShadowCut,
  forwardIexQuotes: Quotes | null,
): V4ShadowJournal => {
  const quoteFailed = forwardIexQuotes === null
  const exitByTicketId = new Map(cut.exits.map((e) => [e.ticketId, e]))
  const lastRetryMinute = journal.minutes - 2

  const nextTickets: V4ShadowTicket[] = journal.tickets.map((ticket) => {
    const exit = exitByTicketId.get(ticket.ticketId)
    if (exit === undefined || !ticket.open) return ticket
    const q = forwardIexQuotes?.[ticket.symbol]
    const mark = evaluateQuoteMark(ticket.direction, 'exit', q, {
      ...(exit.reason === 'PROTECTIVE_STOP' ? { stopLimitMicros: BigInt(ticket.stopLimitPriceMicros) } : {}),
      quoteFailed,
    })
    const stillWaiting = mark.status !== 'filled' && cut.minute < lastRetryMinute
    return {
      ...ticket,
      exitReason: ticket.exitReason ?? exit.reason,
      exitDecidedMinute: cut.minute,
      exitDecidedAt: cut.at,
      iexExit: mark,
      open: stillWaiting,
    }
  })

  const nextTakenSleeve1: Record<string, Record<string, number>> = Object.fromEntries(
    Object.entries(journal.takenSleeve1ByVariant).map(([vid, rec]) => [vid, { ...rec }]),
  )
  const nextCompletedTurns: Record<string, string[]> = Object.fromEntries(
    Object.entries(journal.completedTurnsByVariant).map(([vid, list]) => [vid, [...list]]),
  )

  for (const entry of cut.entries) {
    const q = forwardIexQuotes?.[entry.symbol]
    const entryLimit = BigInt(entry.entryLimitMicros)
    const iexEntry = evaluateQuoteMark(entry.direction, 'entry', q, {
      entryLimitMicros: entryLimit,
      quoteFailed,
    })

    // Fill-anchored Sleeve 1 protection uses IEX fill when filled, otherwise entryLimit anchor
    // so SIP post-close audit still receives an honest live exitDecidedAt timestamp.
    let stopPriceMicros = entry.plan.levels.stopPriceMicros
    let stopLimitPriceMicros = entry.plan.levels.stopLimitPriceMicros
    let profitLimitPriceMicros = entry.plan.levels.profitLimitPriceMicros
    if (entry.plan.levels.fillAnchored !== undefined) {
      const anchorPriceMicros =
        iexEntry.status === 'filled' && iexEntry.fillPriceMicros !== null
          ? BigInt(iexEntry.fillPriceMicros)
          : entryLimit
      const syntheticFill: Pick<Fill, 'symbol' | 'side' | 'priceAtoms' | 'quantityAtoms'> = {
        symbol: entry.symbol,
        side: entry.direction === 'SHORT' ? OrderSide.Sell : OrderSide.Buy,
        priceAtoms: (anchorPriceMicros * 1_000n).toString(),
        quantityAtoms: entry.quantityAtoms,
      }
      const anchored = actualAlphaProtectionPrices(entry.plan, [syntheticFill])
      if (Result.isSuccess(anchored)) {
        stopPriceMicros = anchored.success.stopPriceMicros
        stopLimitPriceMicros = anchored.success.stopLimitPriceMicros
        profitLimitPriceMicros = anchored.success.profitLimitPriceMicros
      }
    }

    nextTickets.push({
      ticketId: entry.ticketId,
      variantId: entry.variantId,
      sleeve: entry.sleeve,
      turnId: entry.turnId,
      symbol: entry.symbol,
      direction: entry.direction,
      decidedMinute: entry.decidedMinute,
      decidedAt: cut.at,
      flattenMinute: entry.flattenMinute,
      shares: entry.shares,
      quantityAtoms: entry.quantityAtoms,
      entryLimitMicros: entry.entryLimitMicros,
      barCloseMicros: entry.barCloseMicros,
      plan: entry.plan,
      stopPriceMicros,
      stopLimitPriceMicros,
      profitLimitPriceMicros,
      iexEntry,
      exitReason: null,
      exitDecidedMinute: null,
      exitDecidedAt: null,
      iexExit: null,
      open: true,
    })

    if (entry.sleeve === 'NOISE_AREA_TREND') {
      const rec = (nextTakenSleeve1[entry.variantId] ??= {})
      rec[entry.symbol] = (rec[entry.symbol] ?? 0) + 1
    } else if (entry.turnId !== null) {
      const list = (nextCompletedTurns[entry.variantId] ??= [])
      if (!list.includes(entry.turnId)) list.push(entry.turnId)
    }
  }

  return {
    ...journal,
    lastMinute: cut.minute,
    evaluatedTicks: journal.evaluatedTicks + 1,
    cuts: [...journal.cuts, { minute: cut.minute, at: cut.at, entries: cut.entries.length, exits: cut.exits.length }],
    tickets: nextTickets,
    takenSleeve1ByVariant: nextTakenSleeve1,
    completedTurnsByVariant: nextCompletedTurns,
  }
}

import { Result, Schema } from 'effect'

import { PositionSide } from '../broker/alpaca/model'
import type { IntradayQuoteRow } from '../market-data/intraday/rows'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignalRowSymbolSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
} from '../schemas'
import {
  intradaySlotExitDeadline,
  openingGapSlotStart,
  openingRunnerSlotStart,
  planIntradayBreakeven,
  planIntradayExit,
  type DeterministicIntradayCandidate,
  type IntradayTape,
} from '../strategy/deterministic-intraday-core'
import { micros } from '../strategy/deterministic-intraday-core/model'
import { utcInstantFromEpochMillis } from '../time'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { evaluateEntrySpreadGate } from './spread-gate'
import { v48Hash } from './v48-source'

const slot = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(33))
const leg = {
  symbol: SignalRowSymbolSchema,
  weightBps: PositiveIntegerSchema,
  hedgeWeightBps: NonNegativeIntegerSchema,
}
const holding = Schema.Struct({
  ...leg,
  session: IsoDateSchema,
  slot,
  side: Schema.Literals(['LONG', 'SHORT']),
  filledAt: UtcInstantSchema,
  entryPriceMicros: PositiveMicrosSchema,
  fullyFilled: Schema.Boolean,
  exitPending: Schema.Boolean,
  scaledOut: Schema.optionalKey(Schema.Boolean),
  protection: Schema.NullOr(
    Schema.Struct({
      brokerOrderId: StrictNonEmptyStringSchema,
      clientOrderId: StrictNonEmptyStringSchema,
      stopPriceMicros: PositiveMicrosSchema,
      replaces: Schema.NullOr(StrictNonEmptyStringSchema),
    }),
  ),
})
export const V48BookSchema = Schema.Struct({
  asOf: UtcInstantSchema,
  expectedInventoryHash: Sha256Schema,
  unknownOrderCount: NonNegativeIntegerSchema,
  openingNavMicros: PositiveMicrosSchema,
  buyingPowerBps: NonNegativeIntegerSchema,
  grossCapBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(protocol.grossCapBps)),
  availableSlots: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(34)),
  held: Schema.Array(holding),
  working: Schema.Array(Schema.Struct({ ...leg, slot, entryMinute: NonNegativeIntegerSchema })),
  reservedSymbols: Schema.Array(SignalRowSymbolSchema).check(Schema.isUnique()),
})
export type V48Book = typeof V48BookSchema.Type

// Compare the observed tickets with the independent, fill-reconciled projection, not a caller's "flat" flag.
export const v48InventoryHash = ({ held, working }: Pick<V48Book, 'held' | 'working'>) => v48Hash({ held, working })
export const v48Reconciled = (book: V48Book) => {
  const tickets = [...book.held, ...book.working]
  return (
    book.unknownOrderCount === 0 &&
    book.expectedInventoryHash === v48InventoryHash(book) &&
    new Set(tickets.map((t) => t.slot)).size === tickets.length
  )
}

export const v48Exposure = (book: V48Book) =>
  [...book.working, ...book.held].flatMap(({ symbol, weightBps, hedgeWeightBps }) => [
    { symbol, weightBps },
    ...(hedgeWeightBps === 0 ? [] : [{ symbol: 'QQQ', weightBps: hedgeWeightBps }]),
  ])

export const V48ReplacementSchema = Schema.Struct({
  slot,
  brokerOrderId: StrictNonEmptyStringSchema,
  clientOrderId: StrictNonEmptyStringSchema,
  stopPriceMicros: PositiveMicrosSchema,
})
export type V48Replacement = typeof V48ReplacementSchema.Type

const cancel = ({ slot, symbol, hedgeWeightBps }: V48Book['working'][number]) => ({
  action: 'cancel' as const,
  slot,
  symbol,
  cancelHedge: hedgeWeightBps > 0,
})

export const v48FlatActions = (book: V48Book) => [
  ...book.working.map(cancel),
  ...book.held.map(({ slot, symbol, hedgeWeightBps }) => ({
    action: 'flatten' as const,
    slot,
    symbol,
    closeHedge: hedgeWeightBps > 0,
  })),
]

const freshManagementQuote = (quote: IntradayQuoteRow | undefined, observedAt: string): quote is IntradayQuoteRow => {
  if (quote?.market_session !== 'regular') return false
  const spread = evaluateEntrySpreadGate({ policy: protocol.spread, observation: { observedAt, quote } })
  return (
    spread.admitted ||
    (spread.spreadBpsMicros !== null && (spread.reason === 'DISPLAYED_SIZE' || spread.reason === 'SPREAD_EXCEEDS_CAP'))
  )
}

/** Independent of the entry batch. No plan implies a fill or releases a held or working leg. */
export const manageV48Positions = (
  book: V48Book,
  tape: IntradayTape,
  candidates: readonly DeterministicIntradayCandidate[],
  quotes: ReadonlyMap<string, IntradayQuoteRow>,
  openMs: number,
  throughMinute: number,
  observedAt: string,
  replacements: readonly V48Replacement[],
  reconciled: boolean,
) => {
  const held = book.held.map((position) => {
    const { slot, symbol, protection } = position
    const ticket = { slot, symbol }
    const close = { ...ticket, action: 'flatten' as const, closeHedge: position.hedgeWeightBps > 0 }
    const reconcile = { ...ticket, action: 'reconcile' as const }
    if (position.session !== tape.session) return close
    if (position.exitPending) return reconcile
    if (protection === null) return close
    const candidate = candidates.find((item) => item.slot === slot)
    const fill = Date.parse(position.filledAt)
    if (
      candidate === undefined ||
      candidate.symbol !== symbol ||
      candidate.side !== position.side ||
      candidate.entryMinute > throughMinute ||
      Math.floor((fill - openMs) / 60_000) !== candidate.entryMinute ||
      fill > Date.parse(book.asOf) ||
      (candidate.qqqIntentShares !== 0) !== position.hedgeWeightBps > 0
    )
      return reconcile

    const entry = BigInt(position.entryPriceMicros)
    const bars = tape.one[symbol] ?? []
    // Exclude the partial minute containing a mid-bar fill; exact-at-open fills keep the entry bar.
    const firstPostFillMinute = Math.ceil((fill - openMs) / 60_000)
    const exit = planIntradayExit({
      candidate,
      session: tape,
      throughMinute,
      entryFillPriceMicros: entry,
      oneMinuteBars: bars,
      firstPostFillMinute,
      scaledOut: position.scaledOut ?? false,
    })
    if (exit === 'flatten') return close
    if (!position.fullyFilled || !reconciled) return reconcile

    const quote = quotes.get(symbol)
    if (!freshManagementQuote(quote, observedAt)) return reconcile
    const long = candidate.side === 'LONG'
    const market = Math.round(Number(long ? quote.bid_price : quote.ask_price) * 1_000_000)
    if (!Number.isSafeInteger(market) || market <= 0) return reconcile
    const currentMarketPriceMicros = BigInt(market)
    const currentStopPriceMicros = BigInt(protection.stopPriceMicros)
    if (long ? currentMarketPriceMicros <= currentStopPriceMicros : currentMarketPriceMicros >= currentStopPriceMicros)
      return close
    const priors = replacements.filter((item) => item.slot === slot)
    if (priors.length > 1) return reconcile
    const prior = priors[0]
    if (prior !== undefined) {
      // A reservation is not an accepted replacement. Never plan a second PATCH.
      if (
        protection.replaces === prior.brokerOrderId &&
        protection.brokerOrderId !== prior.brokerOrderId &&
        protection.clientOrderId === prior.clientOrderId &&
        protection.stopPriceMicros === prior.stopPriceMicros
      )
        return exit === 'reduce_half'
          ? { ...ticket, action: 'reduce_half' as const }
          : { ...ticket, action: 'hold' as const }
      return reconcile
    }
    if (protection.replaces !== null) return reconcile
    if (exit === 'reduce_half') return { ...ticket, action: 'reduce_half' as const }

    // Exclude the partial minute containing a mid-bar fill. A missing full bar breaks the proof.
    const completedBars = []
    for (let m = firstPostFillMinute; m <= throughMinute; m++) {
      const bar = bars[m]
      if (bar == null) return reconcile
      completedBars.push({
        barEndAt: utcInstantFromEpochMillis(openMs + (m + 1) * 60_000),
        highPriceMicros: micros(bar.high),
        lowPriceMicros: micros(bar.low),
      })
    }
    const ratchet = planIntradayBreakeven({
      symbol,
      brokerOrderId: protection.brokerOrderId,
      currentClientOrderId: protection.clientOrderId,
      side: long ? PositionSide.Long : PositionSide.Short,
      entryPriceMicros: entry,
      entryOccurredAt: position.filledAt,
      initialStopPriceMicros: candidate.stopPriceMicros,
      currentStopPriceMicros,
      currentMarketPriceMicros,
      takeProfitLimitPriceMicros: candidate.targetPriceMicros,
      limitSlippageBps: protocol.protection.limitSlippageBps,
      observedAt,
      completedBars,
    })
    if (Result.isFailure(ratchet)) return reconcile
    if (ratchet.success._tag === 'RetraceRequiresExitCheck') return close
    if (ratchet.success._tag === 'Hold') return { ...ticket, action: 'hold' as const }
    const { request } = ratchet.success
    return {
      ...ticket,
      action: 'replace' as const,
      keepExistingStopActive: true,
      requestHash: request.requestHash,
      body: request.body,
      brokerOrderId: request.brokerOrderId,
      clientOrderId: request.clientOrderId,
      stopPriceMicros: request.stopPriceMicros.toString(),
      stopLimitPriceMicros: request.stopLimitPriceMicros.toString(),
    }
  })
  const working = book.working.map((order) =>
    order.entryMinute <= throughMinute
      ? cancel(order)
      : { slot: order.slot, symbol: order.symbol, action: 'reconcile' as const },
  )
  return [...working, ...held.filter((item) => item.action !== 'hold')]
}

/** Fail-safe held-risk control when corporate-action continuity is unavailable, incomplete, or unsupported. */
export const manageV48HeldRiskWithoutContinuity = (
  book: V48Book,
  tape: IntradayTape,
  prior: readonly IntradayTape[],
  quotes: ReadonlyMap<string, IntradayQuoteRow>,
  openMs: number,
  throughMinute: number,
  observedAt: string,
  reconciled: boolean,
) => {
  const held = book.held.map((position) => {
    const { slot, symbol, protection } = position
    const ticket = { slot, symbol }
    const close = { ...ticket, action: 'flatten' as const, closeHedge: position.hedgeWeightBps > 0 }
    const reconcile = { ...ticket, action: 'reconcile' as const }
    if (position.session !== tape.session) return close
    if (position.exitPending) return reconcile
    if (protection === null) return close
    const fill = Date.parse(position.filledAt)
    if (fill > Date.parse(book.asOf) || fill < openMs) return reconcile
    const entryMinute = Math.floor((fill - openMs) / 60_000)
    if (entryMinute > throughMinute) return reconcile
    const exitByMinute = intradaySlotExitDeadline({
      slot,
      symbol,
      entryMinute,
      sessionMinutes: tape.minutes,
      prior,
    })
    if (exitByMinute === null || throughMinute + 1 >= Math.min(exitByMinute, tape.minutes - 5)) return close
    if (slot >= openingRunnerSlotStart) {
      const bars = tape.one[symbol] ?? []
      if (entryMinute === 0 || bars[entryMinute - 1] == null) return close
      if (slot < openingGapSlotStart) {
        const firstPostFillMinute = Math.ceil((fill - openMs) / 60_000)
        for (let m = firstPostFillMinute; m <= throughMinute; m++) {
          if (bars[m] == null) return close
        }
      }
    }
    if (!position.fullyFilled || !reconciled) return reconcile
    const quote = quotes.get(symbol)
    if (freshManagementQuote(quote, observedAt)) {
      const long = position.side === 'LONG'
      const market = Math.round(Number(long ? quote.bid_price : quote.ask_price) * 1_000_000)
      if (Number.isSafeInteger(market) && market > 0) {
        const currentMarketPriceMicros = BigInt(market)
        const currentStopPriceMicros = BigInt(protection.stopPriceMicros)
        if (
          long ? currentMarketPriceMicros <= currentStopPriceMicros : currentMarketPriceMicros >= currentStopPriceMicros
        )
          return close
      }
    }
    return reconcile
  })
  const working = book.working.map((order) =>
    order.entryMinute <= throughMinute
      ? cancel(order)
      : { slot: order.slot, symbol: order.symbol, action: 'reconcile' as const },
  )
  return [...working, ...held]
}

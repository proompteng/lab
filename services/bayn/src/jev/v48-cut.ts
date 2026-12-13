import { Result, Schema } from 'effect'

import { freezeEvidence } from '../immutable-evidence'
import { IntradayQuoteRowSchema, type IntradayQuoteRow } from '../market-data/intraday/rows'
import { compareIntradayInstants } from '../market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  SignalRowSymbolSchema,
  isUtcInstant,
  isUtcOrderTimestamp,
  strictParseOptions,
} from '../schemas'
import {
  intradaySleeveRisk,
  prepareIntradayEntries,
  replayIntradayCore,
  type DeterministicIntradayCandidate,
  type EntryEvidence,
  type IntradayTape,
  type PreparedIntradayEntries,
  type ScreenedCandidate,
} from '../strategy/deterministic-intraday-core'
import { micros } from '../strategy/deterministic-intraday-core/model'
import { utcInstantFromEpochMillis } from '../time'
import { makeIntradayChartEvidence } from './chart-evidence'
import { v48EquityMarketProfile as market } from './markets'
import { v48DeterministicCoreIdentity as identity, v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { resolveV48CorporateActionContinuity } from './v48-corporate-actions'
import {
  manageV48HeldRiskWithoutContinuity,
  manageV48Positions,
  v48Exposure,
  v48FlatActions,
  v48Reconciled,
  V48BookSchema,
  type V48Replacement,
} from './v48-management'
import { v48Failure, v48Hash, v48Priors, v48Tape, V48NativeSourceSchema, type V48ShadowDay } from './v48-source'
import { V48SubscriptionPathSchema, v48Coverage } from './v48-streams'

export const V48CutSchema = Schema.Struct({
  schemaVersion: Schema.Literal(protocol.inputDefinition),
  source: V48NativeSourceSchema,
  decisionMinute: NonNegativeIntegerSchema.check(Schema.isLessThan(390)),
  book: V48BookSchema,
  quotes: Schema.Array(IntradayQuoteRowSchema),
  subscriptions: Schema.Array(Schema.NullOr(V48SubscriptionPathSchema)),
  chartSymbol: Schema.optionalKey(SignalRowSymbolSchema),
  fallback: Schema.Literals([protocol.jev.fallback, protocol.jev.restrictedFallback]),
})
export type V48Cut = typeof V48CutSchema.Type
export const decodeV48Cut = (input: unknown) =>
  Schema.decodeUnknownResult(
    V48CutSchema,
    strictParseOptions,
  )(input).pipe(
    Result.map(freezeEvidence),
    Result.mapError((cause) => v48Failure('Invalid v48 cut', cause)),
  )

const isQuoteTimestamp = (value: string) => isUtcInstant(value) || isUtcOrderTimestamp(value)

export const v48Quotes = (rows: readonly IntradayQuoteRow[], observedAt?: string) => {
  if (observedAt !== undefined && !isUtcInstant(observedAt))
    throw new RangeError('Expected a canonical snapshot instant for IEX quotes')
  const quotes = new Map<string, IntradayQuoteRow>()
  for (const quote of rows) {
    if (
      quotes.has(quote.symbol) ||
      quote.feed !== market.feed ||
      quote.universe_id !== market.universeId ||
      quote.universe_symbol_hash !== market.universeSymbolHash ||
      !market.universe.some((symbol) => symbol === quote.symbol) ||
      !isQuoteTimestamp(quote.event_at) ||
      !isQuoteTimestamp(quote.ingested_at) ||
      compareIntradayInstants(quote.ingested_at, quote.event_at) < 0 ||
      (observedAt !== undefined && compareIntradayInstants(quote.ingested_at, observedAt) > 0)
    )
      throw new RangeError('Expected one causal quote per symbol from the registered IEX snapshot')
    quotes.set(quote.symbol, quote)
  }
  return quotes
}

const benchmark = (source: V48Cut['source'], open: number, minute: number): EntryEvidence['spy'] => {
  const start = minute - protocol.spy.lookbackBars
  const first = start < 0 ? source.preOpen?.['SPY']?.at(start) : source.one['SPY']?.[start]
  const last = source.one['SPY']?.[minute]
  if (first == null || last == null) return null
  const point = (m: number, close: number) => ({
    symbol: 'SPY',
    barStartAt: utcInstantFromEpochMillis(open + m * 60_000),
    closePriceMicros: micros(close).toString(),
  })
  return [point(start, first.close), point(minute, last.close)]
}

// An incomplete window is unchecked, not clear. Include the target itself when looking for a blocking pivot.
const obstructions = (
  source: V48Cut['source'],
  open: number,
  sessionOpen: number,
  candidates: readonly DeterministicIntradayCandidate[],
) => {
  const availablePre = Math.min(protocol.native.preOpenMinutes, Math.max(0, Math.floor((open - sessionOpen) / 60_000)))
  const levels = new Map<number, bigint | null>()
  for (const candidate of candidates) {
    const series = source.one[candidate.symbol]
    if (series === undefined) continue
    const neededPre = Math.min(availablePre, Math.max(0, protocol.obstruction.lookback - series.length))
    const preSeries = source.preOpen?.[candidate.symbol]
    if (neededPre > 0 && preSeries === undefined) continue
    const preBars = neededPre > 0 ? preSeries!.slice(-neededPre) : []
    const bars = [...preBars, ...series].slice(-protocol.obstruction.lookback)
    if (bars.length < protocol.obstruction.minimumBars || bars.includes(null)) continue
    const long = candidate.side === 'LONG'
    let nearest: bigint | null = null
    for (let i = 1; i < bars.length - 1; i++) {
      const field = long ? 'high' : 'low'
      const price = bars[i]![field]
      const pivot = long
        ? price > bars[i - 1]![field] && price > bars[i + 1]![field]
        : price < bars[i - 1]![field] && price < bars[i + 1]![field]
      if (!pivot) continue
      const level = micros(price)
      if (long ? level <= candidate.entryPriceMicros : level >= candidate.entryPriceMicros) continue
      if (nearest === null || (long ? level < nearest : level > nearest)) nearest = level
    }
    levels.set(candidate.slot, nearest)
  }
  return levels
}

const chartAt = (tape: IntradayTape, symbol: string, cutAt: string) => {
  const series = tape.one[symbol]?.slice(-protocol.chart.windowMinutes) ?? []
  return Result.getOrThrow(
    makeIntradayChartEvidence({
      symbol,
      windowEndAt: cutAt,
      bars: series.flatMap((bar, i) =>
        bar === null
          ? []
          : [
              {
                minuteBeforeWindowEnd: series.length - i,
                open: bar.open,
                high: bar.high,
                low: bar.low,
                close: bar.close,
                volume: bar.volume,
              },
            ],
      ),
    }),
  )
}

const wireCandidate = ({ entryPriceMicros, stopPriceMicros, targetPriceMicros, ...rest }: ScreenedCandidate) => ({
  ...rest,
  entryPriceMicros: entryPriceMicros.toString(),
  stopPriceMicros: stopPriceMicros.toString(),
  targetPriceMicros: targetPriceMicros.toString(),
})

type Management = readonly (ReturnType<typeof manageV48Positions>[number] | ReturnType<typeof v48FlatActions>[number])[]
type CutStatus = 'ready' | 'manage' | 'reconcile' | 'expired' | 'unacknowledged' | 'hard_flat' | 'missed_flat'

export const prepareV48Cut = (
  cut: V48Cut,
  history: readonly V48ShadowDay[],
  replacements: readonly V48Replacement[],
  preparedAt: string,
) =>
  Result.try({
    try: () => {
      const { source, book, decisionMinute } = cut
      const tape = v48Tape(source, decisionMinute)
      const open = Date.parse(source.calendar.regularOpenAt)
      const sessionOpen = Date.parse(source.calendar.sessionOpenAt)
      const cutMs = open + (decisionMinute + 1) * 60_000
      const flatMs = Date.parse(source.calendar.regularCloseAt) - protocol.hardFlatBeforeCloseMinutes * 60_000
      const deadline = Math.min(cutMs + protocol.maximumDecisionLagMs, flatMs)
      const now = Date.parse(preparedAt)
      const observed = Date.parse(source.observedAt)
      const bookAsOf = Date.parse(book.asOf)
      if (!isUtcInstant(preparedAt) || !isUtcInstant(book.asOf) || !(now >= observed && observed >= bookAsOf))
        throw new RangeError('Future snapshot or broker cut')
      if (new Set(replacements.map((item) => item.slot)).size !== replacements.length)
        throw new RangeError('Duplicate v48 stop replacement slot')
      const prior = v48Priors(history, source)
      const continuity = resolveV48CorporateActionContinuity(
        source,
        history.map((day) => ({
          session: day.tape.session,
          observedAt: day.document.source.observedAt,
          corporateActions: day.document.source.corporateActions,
        })),
      )
      const risk = intradaySleeveRisk(prior.returns, tape.session, protocol.risk.lookback)
      const cutAt = utcInstantFromEpochMillis(cutMs)
      const seal = (
        status: CutStatus,
        management: Management,
        entries: PreparedIntradayEntries | null = null,
        watches: { readonly orbWatch: readonly string[]; readonly gapWatch: readonly string[] } | null = null,
      ) => {
        const batch = entries?.batch
        const document = freezeEvidence({
          identity,
          cut,
          cutAt,
          preparedAt,
          deadline: utcInstantFromEpochMillis(deadline),
          status,
          corporateActions: continuity.receipt,
          management,
          replacements,
          risk,
          history: prior.returns.map((row, i) => ({ ...row, hash: prior.hashes[i]! })),
          watches: watches === null ? null : { orb: watches.orbWatch, gap: watches.gapWatch },
          batch:
            batch == null
              ? null
              : {
                  request: batch.request,
                  requestHash: batch.requestHash,
                  shortlist: batch.candidates.map((c, i) => ({ label: protocol.jev.labels[i]!, ...wireCandidate(c) })),
                  overflow: batch.overflow.map(wireCandidate),
                },
        })
        return { document, cutHash: v48Hash(document), entries }
      }
      // A late/missing liquidation print or unavailable corporate-action archive must never prevent a flatten request.
      if (now >= flatMs) {
        const actions = v48FlatActions(book)
        const unresolved = actions.length > 0 || !v48Reconciled(book) || Date.parse(book.asOf) < flatMs
        return seal(now > flatMs && unresolved ? 'missed_flat' : 'hard_flat', actions)
      }
      const quotes = v48Quotes(cut.quotes, source.observedAt)
      const reconciled = bookAsOf >= cutMs && now - bookAsOf < protocol.maximumDecisionLagMs && v48Reconciled(book)
      if (continuity.status !== 'verified') {
        const management = manageV48HeldRiskWithoutContinuity(
          book,
          tape,
          prior.tapes,
          quotes,
          open,
          decisionMinute,
          preparedAt,
          reconciled,
        )
        if (management.length > 0) return seal('manage', management)
        if (now >= deadline) return seal('expired', [])
        return seal('reconcile', [])
      }
      // Live book management tracks broker inventory, not simulated reference liquidations.
      const adjusted = continuity.adjust(tape, prior.tapes)
      const replay = replayIntradayCore(adjusted.today, adjusted.prior, decisionMinute, {
        requireReferenceLiquidation: false,
      })
      const management = manageV48Positions(
        book,
        tape,
        replay.attempts.map((order) => order.candidate),
        quotes,
        open,
        decisionMinute,
        preparedAt,
        replacements,
        reconciled,
      )
      if (management.length > 0) return seal('manage', management)
      if (now >= deadline) return seal('expired', [])
      if (!reconciled) return seal('reconcile', [])
      const { streams, active } = v48Coverage(cut.subscriptions, sessionOpen, open, decisionMinute)
      const exposure = v48Exposure(book)
      if (
        active == null ||
        ![...book.reservedSymbols, ...exposure.map((item) => item.symbol)].every((symbol) =>
          active.bars.includes(symbol),
        )
      )
        return seal('unacknowledged', [])
      const candidates = replay.candidates.filter(
        (c) =>
          !book.held.some((h) => h.slot === c.slot || (h.symbol === c.symbol && h.side !== c.side)) &&
          !book.working.some((order) => order.slot === c.slot),
      )
      const entries = Result.getOrThrow(
        prepareIntradayEntries({
          candidates,
          account: {
            session: tape.session,
            decisionMinute,
            streams,
            exposure,
            grossCapBps: Math.min(
              book.grossCapBps,
              book.buyingPowerBps + exposure.reduce((total, leg) => total + leg.weightBps, 0),
            ),
            availableSlots: book.availableSlots,
            reservedSymbols: book.reservedSymbols,
          },
          risk,
          fallback: cut.fallback,
          budgetMs: protocol.jev.maxBudgetMs,
          evidence: {
            calendar: source.calendar,
            observedAt: preparedAt,
            policy: protocol.spread,
            quotes,
            spy: benchmark(source, open, decisionMinute),
            obstructionBySlot: obstructions(source, open, sessionOpen, candidates),
          },
          ...(cut.chartSymbol === undefined ? {} : { chart: chartAt(tape, cut.chartSymbol, cutAt) }),
        }),
      )
      return seal('ready', [], entries, replay)
    },
    catch: (cause) => v48Failure('Cannot construct the v48 decision cut', cause),
  })

export type PreparedV48Cut = Result.Result.Success<ReturnType<typeof prepareV48Cut>>

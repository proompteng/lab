import { Result, Schema } from 'effect'

import { canonicalJsonEqualV1 } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
import { IntradayQuoteRowSchema } from '../market-data/intraday/rows'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { NonNegativeIntegerSchema, PositiveMicrosSchema, SignalRowSymbolSchema, UtcInstantSchema } from '../schemas'
import { replayIntradayEntries, type IntradayAllocation } from '../strategy/deterministic-intraday-core'
import type { JevInference } from './client'
import { JevFailure, JevInferenceSchema } from './contract'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { evaluateEntrySpreadGate } from './spread-gate'
import { v48Quotes, type PreparedV48Cut } from './v48-cut'
import { V48BookSchema } from './v48-management'
import { v48Failure, v48Hash } from './v48-source'
import { V48AcknowledgmentSchema, v48Acknowledged, v48ActiveAcknowledgment, v48StreamChanges } from './v48-streams'

export const V48OpenSchema = Schema.Struct({
  book: V48BookSchema,
  quotes: Schema.Array(IntradayQuoteRowSchema),
  borrowable: Schema.Array(SignalRowSymbolSchema).check(Schema.isUnique()),
  firstPrints: Schema.Array(
    Schema.Struct({
      symbol: SignalRowSymbolSchema,
      feed: Schema.Literal('iex'),
      barStartAt: UtcInstantSchema,
      occurredAt: UtcInstantSchema,
      receivedAt: UtcInstantSchema,
      priceMicros: PositiveMicrosSchema,
    }),
  ),
})
export type V48Open = typeof V48OpenSchema.Type

export const V48OutcomeSchema = Schema.Struct({
  dispatchAt: UtcInstantSchema,
  assessedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  jev: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ inference: JevInferenceSchema, unavailable: Schema.Null }),
      Schema.Struct({
        inference: Schema.Null,
        unavailable: Schema.Enum(JevFailure),
        status: Schema.NullOr(NonNegativeIntegerSchema),
      }),
    ]),
  ),
  acknowledgments: Schema.Array(V48AcknowledgmentSchema).check(Schema.isMaxLength(2)),
  open: Schema.NullOr(V48OpenSchema),
})
export type V48Outcome = typeof V48OutcomeSchema.Type
export type V48Proposal = Result.Result.Success<ReturnType<typeof replayIntradayEntries>>

export const v48Budget = (prepared: PreparedV48Cut, dispatchAt: string) =>
  Math.min(protocol.jev.maxBudgetMs, Date.parse(prepared.document.deadline) - Date.parse(dispatchAt))

export const v48InferenceInWindow = (
  prepared: PreparedV48Cut,
  dispatchAt: string,
  assessedAt: string,
  inference: JevInference,
) =>
  inference.startedAt >= dispatchAt &&
  inference.startedAt <= inference.completedAt &&
  inference.completedAt <= assessedAt &&
  Date.parse(inference.completedAt) - Date.parse(dispatchAt) < v48Budget(prepared, dispatchAt)

export const v48Rotation = (prepared: PreparedV48Cut, proposal: V48Proposal | null) => {
  const { watches, cut } = prepared.document
  if (proposal === null || watches === null) return []
  const active = v48ActiveAcknowledgment(cut.subscriptions[cut.decisionMinute])
  if (active === null) throw new RangeError('Missing active IEX acknowledgment')
  return v48StreamChanges(active.bars, proposal.streams.symbols, cut.decisionMinute + 1, watches.orb, watches.gap)
}

const safeMicros = (raw: number | string) => {
  const value = Math.round(Number(raw) * 1_000_000)
  return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null
}

const readOpenMaps = (open: V48Open) => {
  const quotes = v48Quotes(open.quotes)
  const prints = new Map(open.firstPrints.map((print) => [print.symbol, print]))
  if (prints.size !== open.firstPrints.length) throw new RangeError('Ambiguous next open')
  return { quotes, prints }
}

const jevMatchesProposal = (jev: V48Outcome['jev'], proposal: V48Proposal | null) => {
  const assessment = proposal?.assessment
  if (assessment == null) return jev === null
  if (assessment.inference === null)
    return (
      jev !== null &&
      jev.inference === null &&
      jev.unavailable === assessment.unavailable &&
      jev.status === assessment.status
    )
  return jev?.inference != null && canonicalJsonEqualV1(jev.inference, assessment.inference)
}

// Read back the same reconciled exposure and reprice both legs. Never infer an open or fill from the clock.
const checkOpen = (
  entries: readonly IntradayAllocation[],
  prepared: PreparedV48Cut,
  outcome: V48Outcome,
  ready: number,
  maps: ReturnType<typeof readOpenMaps> | null,
) => {
  const { open } = outcome
  if (open === null || maps === null) return 'missed_open'
  const { asOf, ...current } = open.book
  const { asOf: _asOf, ...before } = prepared.document.cut.book
  const at = Date.parse(asOf)
  if (!canonicalJsonEqualV1(current, before) || at < ready || at > Date.parse(outcome.finishedAt)) return 'reconcile'
  const { quotes, prints } = maps
  const consumed = new Map<string, number>()
  for (const {
    decision: { candidate },
    weightBps,
    qqqWeightBps,
  } of entries) {
    const legs = [{ symbol: candidate.symbol, bps: weightBps, short: candidate.side === 'SHORT' }]
    if (qqqWeightBps !== 0) legs.push({ symbol: 'QQQ', bps: Math.abs(qqqWeightBps), short: qqqWeightBps < 0 })
    for (const { symbol, bps, short } of legs) {
      const quote = quotes.get(symbol)
      const print = prints.get(symbol)
      if (
        print === undefined ||
        print.barStartAt !== prepared.document.cutAt ||
        Date.parse(print.occurredAt) < at ||
        print.receivedAt < print.occurredAt ||
        print.receivedAt > outcome.finishedAt
      )
        return 'missed_open'
      // A quote must already have been available at the first print and still be fresh on receipt.
      if (
        quote?.market_session !== 'regular' ||
        intradayAgeNanos(outcome.finishedAt, quote.event_at) > millisecondsAsNanos(protocol.spread.maximumQuoteAgeMs) ||
        (short && !open.borrowable.includes(symbol))
      )
        return 'preflight'
      const bid = safeMicros(quote.bid_price)
      const ask = safeMicros(quote.ask_price)
      if (bid === null || ask === null || ask < bid) return 'preflight'
      const price = short ? bid : ask
      const stop = candidate.stopPriceMicros,
        target = candidate.targetPriceMicros
      const sign = short ? -1n : 1n
      const stock = symbol === candidate.symbol
      if (
        stock &&
        [bid, ask, BigInt(print.priceMicros)].some((p) => sign * (p - stop) <= 0n || sign * (target - p) <= 0n)
      )
        return 'preflight'
      const remaining = sign * (target - price)
      const reward = sign * (target - candidate.entryPriceMicros)
      if (
        !evaluateEntrySpreadGate({
          policy: protocol.spread,
          observation: {
            observedAt: print.occurredAt,
            quote,
            ...(stock ? { targetDistanceMicros: (remaining < reward ? remaining : reward).toString() } : {}),
          },
        }).admitted
      )
        return 'preflight'
      const depthKey = `${symbol}:${short ? 'SHORT' : 'LONG'}`
      const used = (consumed.get(depthKey) ?? 0) + bps
      consumed.set(depthKey, used)
      const depth = BigInt(Math.floor(Number(short ? quote.bid_size : quote.ask_size)))
      if (BigInt(used) * BigInt(current.openingNavMicros) > depth * price * 10_000n) return 'preflight'
    }
  }
  return 'admitted'
}

export const completeV48Decision = (prepared: PreparedV48Cut, outcome: V48Outcome, proposal: V48Proposal | null) =>
  Result.try({
    try: () => {
      const { document, cutHash } = prepared
      const { dispatchAt, assessedAt, finishedAt, acknowledgments, jev } = outcome
      const dispatch = Date.parse(dispatchAt),
        assessed = Date.parse(assessedAt),
        finished = Date.parse(finishedAt)
      const deadline = Date.parse(document.deadline)
      if (
        !(Date.parse(document.preparedAt) <= dispatch && dispatch <= assessed && assessed <= finished) ||
        (jev?.inference != null && !v48InferenceInWindow(prepared, dispatchAt, assessedAt, jev.inference))
      )
        throw new RangeError('Noncausal v48 decision clocks')
      if (
        (document.status !== 'ready' || prepared.entries === null || v48Budget(prepared, dispatchAt) <= 0) &&
        (proposal !== null || jev !== null)
      )
        throw new RangeError('Unexpected v48 proposal or inference')
      if (!jevMatchesProposal(jev, proposal)) throw new RangeError('Mismatched v48 Jev receipt')
      const changes = v48Rotation(prepared, proposal)
      let previous = v48ActiveAcknowledgment(document.cut.subscriptions[document.cut.decisionMinute])
      let ready = assessed
      let confirmed = true
      for (const [index, ack] of acknowledgments.entries()) {
        const change = changes[index]
        if (
          !confirmed ||
          change === undefined ||
          previous === null ||
          Date.parse(ack.requestedAt) > finished ||
          Date.parse(ack.acknowledgedAt) > finished
        )
          throw new RangeError('Unexpected IEX acknowledgment')
        confirmed = v48Acknowledged(change, ack, ready, deadline, previous)
        previous = ack
        ready = Date.parse(ack.acknowledgedAt)
      }
      const acknowledged = confirmed && changes.length === acknowledgments.length
      const proposed = proposal?.entries ?? []
      if (outcome.open !== null && (!acknowledged || proposed.length === 0))
        throw new RangeError('Unexpected execution readback')
      const openMaps = outcome.open === null ? null : readOpenMaps(outcome.open)
      const status =
        document.status !== 'ready'
          ? document.status
          : finished >= deadline
            ? 'expired'
            : !acknowledged
              ? 'unacknowledged'
              : proposed.length === 0
                ? 'no_entry'
                : checkOpen(proposed, prepared, outcome, ready, openMaps)
      const targetWeights: Record<string, number> = {}
      const allocations = proposed.map(({ decision: { candidate }, weightBps, qqqWeightBps }) => {
        const { symbol, side, slot, sleeve, entryMinute, exitByMinute } = candidate
        const signed = side === 'LONG' ? weightBps : -weightBps
        if (status === 'admitted') {
          targetWeights[symbol] = (targetWeights[symbol] ?? 0) + signed
          if (qqqWeightBps !== 0) targetWeights['QQQ'] = (targetWeights['QQQ'] ?? 0) + qqqWeightBps
        }
        return { symbol, side, sleeve, slot, weightBps, qqqWeightBps, entryMinute, exitByMinute }
      })
      for (const symbol of Object.keys(targetWeights)) targetWeights[symbol] = targetWeights[symbol]! / 10_000
      const decision = freezeEvidence({
        schemaVersion: 'bayn.jev-v48-shadow-decision.v1' as const,
        cutHash,
        status,
        outcome,
        changes,
        allocations,
        targetWeights,
        management: document.management,
        grossBps: proposal?.grossBps ?? null,
        judgments:
          proposal?.assessment?.decisions.map(({ candidate, ...judgment }) => ({
            slot: candidate.slot,
            ...judgment,
          })) ?? [],
      })
      return { decision, decisionHash: v48Hash(decision) }
    },
    catch: (cause) => v48Failure('Cannot complete the v48 shadow decision', cause),
  })

export type V48Result = Result.Result.Success<ReturnType<typeof completeV48Decision>>

export const reproduceV48Decision = (prepared: PreparedV48Cut, outcome: V48Outcome) =>
  Result.gen(function* () {
    const { entries } = prepared
    const budgetMs = v48Budget(prepared, outcome.dispatchAt)
    if (entries === null || budgetMs <= 0) {
      if (outcome.jev !== null) return yield* Result.fail(v48Failure('Unexpected v48 inference'))
      return yield* completeV48Decision(prepared, outcome, null)
    }
    const proposal = yield* replayIntradayEntries({ ...entries, budgetMs }, outcome.jev).pipe(
      Result.mapError((cause) => v48Failure('Invalid retained Jev assessment', cause)),
    )
    return yield* completeV48Decision(prepared, outcome, proposal)
  })

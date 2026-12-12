import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../../src/broker/alpaca-price'
import { OrderSide, OrderType, TimeInForce } from '../../src/execution/contracts'
import { deriveExecutionIntentPricing } from '../../src/execution/intent-pricing'
import { sha256 } from '../../src/hash'
import {
  ENTRY_LIMIT_BPS_SCALE,
  ENTRY_LIMIT_MINIMUM_STOP_BPS,
  ENTRY_LIMIT_QUOTE_AGE_CAP_NS,
  ENTRY_LIMIT_TIGHT_SPREAD_BPS,
  EntryLimitObservationSchema,
  EntryLimitOptimizerPolicySchema,
  EntryLimitPositiveIntegerSchema,
  EntryLimitQuoteSchema,
  defaultEntryLimitOptimizerPolicy,
  entryLimitOptimizerPolicyHash,
  optimizeEntryLimit,
} from '../../src/jev/entry-limit-optimizer'
import { intradayInstantNanos } from '../../src/market-data/intraday/time'
import {
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../../src/schemas'

const nanosPerMs = 1_000_000n
const flatLegBps = 5n
const wholeBpsScale = 10_000n

export const EntryLimitStudyInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-entry-limit-study-input.v1'),
  policy: Schema.optionalKey(EntryLimitOptimizerPolicySchema),
  fillWindowMs: EntryLimitPositiveIntegerSchema,
  markoutHorizonMs: EntryLimitPositiveIntegerSchema,
  cases: Schema.NonEmptyArray(
    Schema.Struct({
      id: StrictNonEmptyStringSchema,
      observation: EntryLimitObservationSchema,
      quantityAtoms: EntryLimitPositiveIntegerSchema,
      coverageThroughAt: UtcSourceTimestampSchema,
      quotes: Schema.Array(EntryLimitQuoteSchema),
    }),
  ),
})

type StudyInput = typeof EntryLimitStudyInputSchema.Type
type StudyCase = StudyInput['cases'][number]
type Quote = typeof EntryLimitQuoteSchema.Type

const spreadExceedsFlatCap = ({ bidPriceMicros: bid, askPriceMicros: ask }: Quote) =>
  (ask - bid) * 2n * ENTRY_LIMIT_BPS_SCALE > (bid + ask) * ENTRY_LIMIT_TIGHT_SPREAD_BPS

const bps = (delta: bigint, reference: bigint) => (delta * ENTRY_LIMIT_BPS_SCALE) / reference

// Incumbent quote-only pricing benchmark: 5 bps spread gate, 5 bps quote drift, 5 bps
// limit offset, and the existing 15 bps protective stop floor at the passive touch.
// This does not replay signal selection, sizing, fees, or funding.
const flatLimit = ({ observation, quantityAtoms }: StudyCase) => {
  const { symbol, side, quote, stopPriceMicros: stop, takeProfitPriceMicros: target, observedAt } = observation
  const { bidPriceMicros: bid, askPriceMicros: ask } = quote
  if (bid >= ask) return { reason: 'LOCKED_OR_CROSSED_QUOTE' } as const
  if (spreadExceedsFlatCap(quote)) return { reason: 'FLAT_SPREAD_CAP' } as const
  if (quote.bidQuantityAtoms === 0n || quote.askQuantityAtoms === 0n) return { reason: 'NO_DISPLAYED_DEPTH' } as const
  const event = intradayInstantNanos(quote.eventAt)
  const arrival = intradayInstantNanos(quote.ingestedAt)
  if (event > arrival || arrival > intradayInstantNanos(observedAt)) return { reason: 'INVALID_QUOTE_CLOCK' } as const

  const buy = side === 'LONG'
  const touch = buy ? ask : bid
  const passive = buy ? bid : ask
  const distance = buy ? passive - stop : stop - passive
  if (distance * ENTRY_LIMIT_BPS_SCALE < passive * ENTRY_LIMIT_MINIMUM_STOP_BPS)
    return { reason: 'EFFECTIVE_STOP_BELOW_FLOOR' } as const

  const driftBoundary =
    (touch * (wholeBpsScale + (buy ? flatLegBps : -flatLegBps)) + (buy ? 0n : wholeBpsScale - 1n)) / wholeBpsScale
  const pricing = deriveExecutionIntentPricing({
    symbol,
    side: buy ? OrderSide.Buy : OrderSide.Sell,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms,
    referencePriceMicros: quantizeInstrumentPriceMicros(symbol, driftBoundary, buy ? 'UP' : 'DOWN'),
    limitSlippageBps: flatLegBps,
  })
  if (Result.isFailure(pricing)) return { reason: 'INVALID_FLAT_PRICE' } as const
  const limit = pricing.success.expectedExecutionPriceMicros
  return (buy ? limit >= target : limit <= target) ? ({ reason: 'INVALID_BRACKET_GEOMETRY' } as const) : { limit }
}

const prepareTape = ({ id, observation, coverageThroughAt, quotes, quantityAtoms }: StudyCase) => {
  const decisionAt = intradayInstantNanos(observation.observedAt)
  const coverage = intradayInstantNanos(coverageThroughAt)
  if (coverage < decisionAt) throw new Error(`Case ${id}: coverage ends before the decision`)
  let lastArrival = decisionAt
  let lastEvent: bigint | undefined
  const rows = quotes.map((quote) => {
    const event = intradayInstantNanos(quote.eventAt)
    const arrival = intradayInstantNanos(quote.ingestedAt)
    if (
      arrival <= lastArrival ||
      arrival > coverage ||
      event > arrival ||
      (lastEvent !== undefined && event < lastEvent)
    )
      throw new Error(`Case ${id}: quote tape must be ordered after the decision, with valid clocks within coverage`)
    lastArrival = arrival
    lastEvent = event
    return { quote, event, arrival }
  })
  return { ...observation, decisionAt, coverage, rows, quantityAtoms }
}

type Tape = ReturnType<typeof prepareTape>
const usableQuote = ({ quote, event }: Tape['rows'][number], at: bigint) =>
  quote.bidPriceMicros < quote.askPriceMicros &&
  quote.bidQuantityAtoms > 0n &&
  quote.askQuantityAtoms > 0n &&
  at - event <= ENTRY_LIMIT_QUOTE_AGE_CAP_NS[quote.source]

const replayLimit = (
  tape: Tape,
  price: { readonly limit: bigint } | { readonly reason: string },
  fillWindow: bigint,
  markoutHorizon: bigint,
) => {
  if ('reason' in price) return { status: 'rejected', reason: price.reason } as const

  const buy = tape.side === 'LONG'
  const direction = buy ? 1n : -1n
  const limit = price.limit
  // Keep the same 5 bps stop-limit buffer for both arms. Entry evidence cannot calibrate a stop fill.
  const stopBoundary =
    (tape.stopPriceMicros * (wholeBpsScale - direction * flatLegBps) + (buy ? wholeBpsScale - 1n : 0n)) / wholeBpsScale
  const stopLimit = quantizeInstrumentPriceMicros(tape.symbol, stopBoundary, buy ? 'UP' : 'DOWN')
  if (stopLimit <= 0n) return { status: 'rejected', reason: 'INVALID_STOP_LIMIT' } as const
  const decisionTouch = buy ? tape.quote.askPriceMicros : tape.quote.bidPriceMicros
  const pricing = {
    limitPriceMicros: limit,
    limitOffsetFromDecisionTouchBps: bps(direction * (limit - decisionTouch), decisionTouch),
    modeledEntryToStopLimitBps: bps(direction * (limit - stopLimit), limit),
  }

  const deadline = tape.decisionAt + fillWindow
  const touch = tape.rows.find((row) => {
    const { quote, event, arrival } = row
    const touchPrice = buy ? quote.askPriceMicros : quote.bidPriceMicros
    const depth = buy ? quote.askQuantityAtoms : quote.bidQuantityAtoms
    return (
      arrival <= deadline &&
      event > tape.decisionAt &&
      usableQuote(row, arrival) &&
      depth >= tape.quantityAtoms &&
      direction * (limit - touchPrice) >= 0n
    )
  })
  if (touch === undefined) return { ...pricing, status: tape.coverage < deadline ? 'censored' : 'no-touch' } as const

  const touchPrice = buy ? touch.quote.askPriceMicros : touch.quote.bidPriceMicros
  const markAt = touch.arrival + markoutHorizon
  const asOf = tape.coverage < markAt ? undefined : tape.rows.findLast((row) => row.arrival <= markAt)
  const mark = asOf !== undefined && usableQuote(asOf, markAt) ? asOf.quote : null
  const move = mark === null ? null : direction * (mark.bidPriceMicros + mark.askPriceMicros - 2n * touchPrice)
  return {
    ...pricing,
    status: 'touch',
    touchAt: touch.quote.ingestedAt,
    touchPriceMicros: touchPrice,
    touchCostBps: bps(direction * (touchPrice - decisionTouch), decisionTouch),
    markoutBps: move === null ? null : bps(move, 2n * touchPrice),
    adverseMarkout: move === null ? null : move < 0n,
  } as const
}

type Outcome = ReturnType<typeof replayLimit>
const mean = (sum: bigint, count: number) => (count === 0 ? null : sum / BigInt(count))

const summarize = (outcomes: readonly Outcome[]) => {
  let admitted = 0
  let censored = 0
  let touches = 0
  let marks = 0
  let adverse = 0
  let markout = 0n
  let stopDistance = 0n
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') continue
    admitted++
    stopDistance += outcome.modeledEntryToStopLimitBps
    if (outcome.status === 'censored') censored++
    if (outcome.status !== 'touch') continue
    touches++
    if (outcome.markoutBps === null) continue
    marks++
    markout += outcome.markoutBps
    if (outcome.adverseMarkout === true) adverse++
  }
  return {
    admitted,
    rejected: outcomes.length - admitted,
    touches,
    noTouch: admitted - touches - censored,
    censored,
    marks,
    adverse,
    meanMarkoutBps: mean(markout, marks),
    meanModeledEntryToStopLimitBps: mean(stopDistance, admitted),
  }
}

export const runEntryLimitOptimizerStudy = (bytes: Uint8Array, expectedSha256: string) => {
  const inputSha256 = sha256(bytes)
  if (inputSha256 !== expectedSha256) throw new Error('Study input SHA-256 differs')
  const input = Schema.decodeUnknownSync(
    Schema.fromJsonString(EntryLimitStudyInputSchema),
    strictParseOptions,
  )(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const policy = input.policy ?? defaultEntryLimitOptimizerPolicy
  const seen = new Set<string>()
  const cases = input.cases.map((studyCase) => {
    if (seen.has(studyCase.id)) throw new Error(`Duplicate case id: ${studyCase.id}`)
    seen.add(studyCase.id)
    const tape = prepareTape(studyCase)
    const replay = (pricing: Parameters<typeof replayLimit>[1]) =>
      replayLimit(tape, pricing, input.fillWindowMs * nanosPerMs, input.markoutHorizonMs * nanosPerMs)
    const adaptive = optimizeEntryLimit(studyCase.observation, policy)
    return {
      id: studyCase.id,
      symbol: tape.symbol,
      side: tape.side,
      quoteSource: tape.quote.source,
      quoteAgeNanos: tape.decisionAt - intradayInstantNanos(tape.quote.eventAt),
      exceedsFlatSpreadCap: spreadExceedsFlatCap(tape.quote),
      baseline: replay(flatLimit(studyCase)),
      adaptive: replay(adaptive.admitted ? { limit: adaptive.entryLimitPriceMicros } : adaptive),
      adaptiveCollar: adaptive.admitted
        ? {
            spreadRegime: adaptive.spreadRegime,
            quoteDriftBps: adaptive.quoteDriftBps,
            limitSlippageBps: adaptive.limitSlippageBps,
            effectiveStopDistanceBps: adaptive.effectiveStopDistanceBps,
          }
        : null,
    }
  })
  const summarizeCases = (subset: typeof cases) => ({
    baseline: summarize(subset.map((row) => row.baseline)),
    adaptive: summarize(subset.map((row) => row.adaptive)),
  })
  let bothTouch = 0
  let flatOnlyTouch = 0
  let adaptiveOnlyTouch = 0
  let matchedMarks = 0
  let pairedMarkoutDelta = 0n
  for (const { baseline, adaptive } of cases) {
    if (baseline.status !== 'touch') {
      if (adaptive.status === 'touch') adaptiveOnlyTouch++
      continue
    }
    if (adaptive.status !== 'touch') {
      flatOnlyTouch++
      continue
    }
    bothTouch++
    if (baseline.markoutBps === null || adaptive.markoutBps === null) continue
    matchedMarks++
    pairedMarkoutDelta += adaptive.markoutBps - baseline.markoutBps
  }
  return {
    schemaVersion: 'bayn.jev-entry-limit-study-report.v1',
    inputSha256,
    policyHash: entryLimitOptimizerPolicyHash(policy),
    fillWindowMs: input.fillWindowMs,
    markoutHorizonMs: input.markoutHorizonMs,
    summary: summarizeCases(cases),
    byQuoteSource: {
      ws: summarizeCases(cases.filter((row) => row.quoteSource === 'ws')),
      rest: summarizeCases(cases.filter((row) => row.quoteSource === 'rest')),
    },
    flatSpreadRejectedAdaptiveAdmitted: cases.filter(
      (row) =>
        row.baseline.status === 'rejected' &&
        row.baseline.reason === 'FLAT_SPREAD_CAP' &&
        row.adaptive.status !== 'rejected',
    ).length,
    touchesByArm: { both: bothTouch, flatOnly: flatOnlyTouch, adaptiveOnly: adaptiveOnlyTouch },
    matchedMarks,
    meanPairedMarkoutDeltaBps: mean(pairedMarkoutDelta, matchedMarks),
    cases,
  } as const
}

type Report = ReturnType<typeof runEntryLimitOptimizerStudy>
export const renderEntryLimitStudyJson = (report: Report): string =>
  `${JSON.stringify(report, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2)}\n`

export const renderEntryLimitStudyMarkdown = (report: Report): string => {
  const line = (label: string, stats: ReturnType<typeof summarize>) =>
    `| ${label} | ${stats.admitted} | ${stats.rejected} | ${stats.touches} | ${stats.noTouch} | ${stats.censored} | ${stats.adverse}/${stats.marks} | ${stats.meanMarkoutBps ?? 'n/a'} | ${stats.meanModeledEntryToStopLimitBps ?? 'n/a'} |`
  return [
    '# Bayn IEX entry limit replay',
    '',
    `Input SHA-256: \`${report.inputSha256}\`. Adaptive policy SHA-256: \`${report.policyHash}\`.`,
    `Touch window: ${report.fillWindowMs} ms. Markout horizon after touch: ${report.markoutHorizonMs} ms.`,
    'The first fresh post-decision quote with enough displayed contra-side depth at the limit or better counts as a touch, not a fill.',
    'Markouts use the last fresh displayed midpoint available by the horizon. Missing marks are excluded, not zeroed.',
    'All Bps fields use milli-bps. Signed means truncate toward zero. Negative markouts are adverse.',
    'The flat arm uses nominal 5 + 5 + 5 bps. Both arms keep the same 5 bps protective stop-limit buffer.',
    'This offline comparison models no queue priority, broker fill, stop execution, fees, or net P&L.',
    '',
    '| Arm | Admitted | Rejected | Touch | No touch | Censored | Adverse / marked | Mean markout | Mean entry to stop limit |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    line('Flat', report.summary.baseline),
    line('Adaptive', report.summary.adaptive),
    line('WS flat', report.byQuoteSource.ws.baseline),
    line('WS adaptive', report.byQuoteSource.ws.adaptive),
    line('REST flat', report.byQuoteSource.rest.baseline),
    line('REST adaptive', report.byQuoteSource.rest.adaptive),
    '',
    `Adaptive admissions rejected by the flat spread cap: ${report.flatSpreadRejectedAdaptiveAdmitted}.`,
    `Observed touches on matched cases: both ${report.touchesByArm.both}, flat only ${report.touchesByArm.flatOnly}, adaptive only ${report.touchesByArm.adaptiveOnly}.`,
    `Paired markouts: ${report.matchedMarks}. Mean adaptive minus flat markout: ${report.meanPairedMarkoutDeltaBps ?? 'n/a'}.`,
    '',
  ].join('\n')
}

const usage = `Usage: bun services/bayn/tools/research/entry-limit-optimizer-study.ts --input <json> --input-sha256 <sha256> --format <json|markdown>
Input version: bayn.jev-entry-limit-study-input.v1. Use fillWindowMs, markoutHorizonMs, and cases with id, observation,
quantityAtoms, coverageThroughAt and quotes. All integers are decimal strings; sizes are normalized share atoms.
Observation: symbol, LONG/SHORT side, observedAt, quote, trade, stopPriceMicros, takeProfitPriceMicros.
Each quote: feed "iex", source "ws" or "rest", eventAt, ingestedAt, bidPriceMicros, askPriceMicros,
bidQuantityAtoms, askQuantityAtoms. Each trade: feed "iex", eventAt, ingestedAt, priceMicros.
Supply recorded IEX transport and event/ingest times, not provenance inferred from quote age. Use trade: null when no
trade was available. Supply quotes arriving after the decision with increasing arrival times and nondecreasing event times.
Coverage must describe the actual captured window. Quote and trade timestamps use UTC with up to nanosecond precision.
Redirect each report format to a path outside the checkout. The study uses no broker, database or network connection.
`

if (import.meta.main) {
  try {
    const { values, tokens } = parseArgs({
      args: process.argv.slice(2),
      tokens: true,
      options: {
        input: { type: 'string' },
        'input-sha256': { type: 'string' },
        format: { type: 'string' },
        help: { type: 'boolean' },
      },
    })
    if (values.help === true && tokens.length === 1) process.stdout.write(usage)
    else {
      const { input, 'input-sha256': digest, format } = values
      if (
        tokens.length !== 3 ||
        input === undefined ||
        digest === undefined ||
        !Schema.is(Sha256Schema)(digest) ||
        (format !== 'json' && format !== 'markdown')
      )
        throw new Error(usage.trimEnd())
      const report = runEntryLimitOptimizerStudy(readFileSync(input), digest)
      process.stdout.write(
        format === 'json' ? renderEntryLimitStudyJson(report) : renderEntryLimitStudyMarkdown(report),
      )
    }
  } catch (cause) {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`)
    process.exitCode = 1
  }
}

import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { MarketCalendarObservationSchema } from '../../src/broker/alpaca/model'
import { canonicalHashV1Result } from '../../src/hash'
import { JevInferenceSchema } from '../../src/jev/contract'
import { IsoDateSchema, UtcInstantSchema } from '../../src/schemas'
import { computeXenonBoundedExcursionPrice, renderXenonCandidateChart } from '../../src/jev/annotated-chart-renderer'
import {
  buildV59XenonJevRequest,
  evaluateV59XenonJevFilter,
  V59_XENON_ORDER_TAGS,
} from '../../src/jev/v59-xenon-jev-questions'
import { XenonHistorySchema } from '../../src/jev/xenon-history'
import { xenonEntryOrdersWithFeatures } from '../../src/jev/xenon-signals'
import { openingOutcome } from './opening-outcomes'

const price = Schema.Finite.check(Schema.isGreaterThan(0))
const recordedBar = Schema.Struct({
  symbol: Schema.NonEmptyString,
  minute: Schema.Int,
  open: price,
  high: price,
  low: price,
  close: price,
  volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  eventAt: UtcInstantSchema,
  ingested: Schema.Int,
  final: Schema.Boolean,
})
type RecordedBar = typeof recordedBar.Type

export const OpeningSessionSchema = Schema.Struct({
  calendar: MarketCalendarObservationSchema,
  sessionDate: IsoDateSchema,
  equityMicros: Schema.NonEmptyString,
  observedAtMs: Schema.Int,
  bars: Schema.Array(recordedBar),
  prior: Schema.Array(recordedBar),
  xenonHistory: XenonHistorySchema,
  spreads: Schema.Record(Schema.String, Schema.Finite),
})
type OpeningSession = typeof OpeningSessionSchema.Type

export const prepareOpeningPair = (session: OpeningSession) => {
  const { calendar, sessionDate, observedAtMs, xenonHistory } = session
  const index = calendar.providerSessions.findIndex((day) => day.date === sessionDate)
  const today = calendar.providerSessions[index]
  const previous = calendar.providerSessions[index - 1]
  if (today === undefined || previous === undefined || previous.date !== xenonHistory.at(-1)?.sessionDate)
    throw new Error('Missing consecutive opening sessions')
  const open = Date.parse(today.regularOpenAt)
  const close = Date.parse(previous.regularCloseAt)
  const end = open + 120_000
  const seen = new Set<string>()
  for (const bar of session.bars) {
    if (!bar.final) continue
    const key = bar.symbol + '/' + bar.minute
    if (seen.has(key) || Date.parse(bar.eventAt) !== open + bar.minute * 60_000)
      throw new Error('Duplicate or misaligned final bar ' + key)
    seen.add(key)
  }
  if (observedAtMs < end || observedAtMs >= end + 60_000)
    throw new Error('Expected the opening decision after two bars')
  const available = (bar: RecordedBar) =>
    bar.final && bar.ingested <= observedAtMs && bar.ingested >= Date.parse(bar.eventAt)
  const bars = session.bars.filter((b) => available(b) && b.minute >= 0 && b.minute < 2)
  const manifest = { calendar, sessionDate, rangeStartAt: today.regularOpenAt, rangeEndAt: new Date(end).toISOString() }
  const contexts = Result.getOrThrow(
    xenonEntryOrdersWithFeatures({
      snapshot: { manifest, bars },
      xenonHistory,
      portfolio: { brokerState: { account: { equityMicros: session.equityMicros }, positions: [] } },
    }),
  )
  return contexts.map((ctx) => {
    const { symbol, side, bracketMicros } = ctx.order
    const tag = V59_XENON_ORDER_TAGS.find((t) => t === ctx.order.tag)
    const spreadBps = session.spreads[symbol]
    const ascending = (a: RecordedBar, b: RecordedBar) => a.minute - b.minute
    const current = bars.filter((b) => b.symbol === symbol).sort(ascending)
    const prior = session.prior
      .filter(
        (b) =>
          b.symbol === symbol &&
          available(b) &&
          b.minute >= -30 &&
          b.minute < 0 &&
          Date.parse(b.eventAt) === close + b.minute * 60_000,
      )
      .sort(ascending)
    if (tag === undefined || spreadBps === undefined || current.length !== 2 || prior.length === 0)
      throw new Error('Incomplete opening pair for ' + symbol)
    const { rawSignalValue, atr10Bps, volScale, dvol10Usd, tobUsd, stopBps } = ctx
    const features = {
      symbol,
      side,
      tag,
      spreadBps,
      wideRecovered: spreadBps > 5,
      rawSignalValue,
      atr10Bps,
      volScale,
      dvol10Usd,
      tobUsd,
      stopBps,
    }
    const referencePrice = Number(ctx.originatingBarCloseMicros) / 1e6
    const render = (history: readonly RecordedBar[]) => {
      const start = performance.now()
      const visible = [...history, ...current].map((b) => ({
        ...b,
        minuteBeforeWindowEnd: 2 - b.minute + (b.minute < 0 ? 1 : 0),
      }))
      const chart = Result.getOrThrow(
        renderXenonCandidateChart(visible, {
          referencePrice,
          direction: side,
          stopBps,
          stopPrice: Number(bracketMicros.stopPriceMicros) / 1e6,
          ...(history.length > 0 ? { sessionStartIndex: history.length } : {}),
          lookbackStartIndex: history.length,
          lookbackEndIndex: visible.length - 1,
          favorableExcursionPrice: computeXenonBoundedExcursionPrice(referencePrice, side, stopBps),
        }),
      )
      const { request, requestHash } = Result.getOrThrow(
        buildV59XenonJevRequest({ features, pngBase64: chart.dataBase64, pngHash: chart.pngHash }),
      )
      return { request, requestHash, renderMs: performance.now() - start }
    }
    return { order: ctx.order, features, priorCount: prior.length, control: render([]), candidate: render(prior) }
  })
}

export const scoreOpeningBasket = (
  session: OpeningSession,
  pairs: ReturnType<typeof prepareOpeningPair>,
  arm: 'control' | 'candidate',
  responses: ReadonlyMap<string, unknown>,
) => {
  if (pairs.length === 0) throw new Error('No opening candidates')
  const decisions = pairs.map((pair) => {
    const { symbol, tag, side } = pair.features
    const { request, requestHash } = pair[arm]
    if (!responses.has(requestHash)) throw new Error('Missing Jev response for ' + symbol)
    const decision = evaluateV59XenonJevFilter({ symbol, tag, side, request, rawResponse: responses.get(requestHash) })
    if (decision.rejectionReason === 'FAIL_CLOSED_API_ERROR') throw new Error('Invalid Jev response for ' + symbol)
    return decision
  })
  const decisionsBySymbol = Object.fromEntries(decisions.map((d) => [d.symbol, d]))
  const outcome = openingOutcome({
    orders: pairs.map((p) => p.order),
    decisionsBySymbol,
    bars: session.bars.filter((bar) => bar.final),
    sessionDate: session.sessionDate,
  })
  return { decisions, outcome }
}

const readRows = (path: string) =>
  readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line): unknown => JSON.parse(line))

if (import.meta.main) {
  const [sessionPath, receiptPath] = process.argv.slice(2)
  if (sessionPath === undefined) throw new Error('Expected sessions.jsonl and optionally receipts.jsonl')
  const responses = new Map<string, unknown>()
  if (receiptPath !== undefined) {
    for (const row of readRows(receiptPath)) {
      const receipt = Schema.decodeUnknownSync(JevInferenceSchema)(row)
      if (
        responses.has(receipt.requestHash) ||
        Result.getOrThrow(canonicalHashV1Result(receipt.response)) !== receipt.responseHash
      )
        throw new Error('Duplicate or corrupt receipt ' + receipt.requestHash)
      responses.set(receipt.requestHash, receipt.response)
    }
  }
  for (const row of readRows(sessionPath)) {
    const session = Schema.decodeUnknownSync(OpeningSessionSchema)(row)
    const pairs = prepareOpeningPair(session)
    const { sessionDate } = session
    if (receiptPath === undefined) {
      for (const { features, priorCount, control, candidate } of pairs)
        console.log(JSON.stringify({ sessionDate, symbol: features.symbol, priorCount, control, candidate }))
      continue
    }
    const control = scoreOpeningBasket(session, pairs, 'control', responses)
    const candidate = scoreOpeningBasket(session, pairs, 'candidate', responses)
    console.log(
      JSON.stringify({ sessionDate, control, candidate }, (_, value) =>
        typeof value === 'bigint' ? String(value) : value,
      ),
    )
  }
}

import { Result, Schema } from 'effect'
import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { marketHoursAreCanonical } from '../market-hours'
import {
  IsoDateSchema,
  PositiveIntegerSchema,
  SignalRowSymbolSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
} from '../schemas'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevContractError } from './contract'
import type { OwnedJevObservation } from './observation'
import { xenonV59RequestFromObservation } from './trading-signals'
import { maximumUnverifiedGap } from './xenon-history'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { buildV59XenonJevRequest, type XenonFeatureInputs } from './v59-xenon-jev-questions'
import type { XenonCandidateFeatureContext } from './xenon-signals'

const price = Schema.Finite.check(Schema.isGreaterThan(0))
export const OpeningChartBarSchema = Schema.Struct({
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
export type OpeningChartBar = typeof OpeningChartBarSchema.Type

const OpeningChartSplitSchema = Schema.Struct({
  fromShares: PositiveIntegerSchema,
  toShares: PositiveIntegerSchema,
}).check(
  Schema.makeFilter(({ fromShares, toShares }) => fromShares !== toShares, {
    expected: 'a change in share units',
  }),
)

const OpeningChartCorporateActionEventSchema = Schema.Union([
  Schema.Struct({
    symbol: SignalRowSymbolSchema,
    session: IsoDateSchema,
    knownAt: UtcInstantSchema,
    kind: Schema.Literal('split'),
    split: OpeningChartSplitSchema,
  }),
  Schema.Struct({
    symbol: SignalRowSymbolSchema,
    session: IsoDateSchema,
    knownAt: UtcInstantSchema,
    kind: Schema.Literal('unsupported'),
    eventType: StrictNonEmptyStringSchema,
  }),
])

const OpeningChartCorporateActionsSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.v48-corporate-actions.v1'),
  asOf: UtcInstantSchema,
  calendar: Schema.Array(IsoDateSchema).check(Schema.isMinLength(1)),
  coverage: Schema.Record(
    SignalRowSymbolSchema,
    Schema.Struct({
      from: IsoDateSchema,
      through: IsoDateSchema,
    }),
  ),
  events: Schema.Array(OpeningChartCorporateActionEventSchema),
})

export const OpeningChartHistorySchema = Schema.Struct({
  calendar: MarketCalendarObservationSchema,
  prior: Schema.Array(OpeningChartBarSchema),
  corporateActions: Schema.optionalKey(OpeningChartCorporateActionsSchema),
})
export type OpeningChartHistory = typeof OpeningChartHistorySchema.Type

const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const selectOpeningPriorBars = (
  bars: readonly OpeningChartBar[],
  symbol: string,
  close: number,
  observedAtMs: number,
) => {
  const prior = bars
    .filter((bar) => {
      if (bar.symbol !== symbol || !bar.final || bar.minute < -30 || bar.minute >= 0) return false
      const start = close + bar.minute * 60_000
      return Date.parse(bar.eventAt) === start && bar.ingested >= start + 60_000 && bar.ingested <= observedAtMs
    })
    .sort((a, b) => a.minute - b.minute)
  if (prior.at(-1)?.minute !== -1) return invalid('Missing preceding session closing bar for ' + symbol)
  if (new Set(prior.map((bar) => bar.minute)).size !== prior.length)
    return invalid('Duplicate prior minute for ' + symbol)
  return Result.succeed(prior)
}

export const renderOpeningRequest = (
  current: readonly VisualBar[],
  prior: readonly OpeningChartBar[],
  features: XenonFeatureInputs,
  referencePrice: number,
  stopPrice: number,
) =>
  Result.gen(function* () {
    const visible = [
      ...prior.map((bar) => ({ ...bar, minuteBeforeWindowEnd: current.length - bar.minute + 1 })),
      ...current,
    ]
    const chart = yield* renderXenonCandidateChart(visible, {
      referencePrice,
      direction: features.side,
      stopPrice,
      stopBps: features.stopBps,
      ...(prior.length > 0 ? { sessionStartIndex: prior.length } : {}),
      lookbackStartIndex: prior.length,
      lookbackEndIndex: visible.length - 1,
    })
    return yield* buildV59XenonJevRequest({ features, pngBase64: chart.dataBase64, pngHash: chart.pngHash })
  })

export const buildOpeningChartRequest = (
  observation: OwnedJevObservation['verified'],
  ctx: XenonCandidateFeatureContext,
  history: OpeningChartHistory,
) =>
  Result.gen(function* () {
    const { symbol, tag } = ctx.order
    if (
      ctx.originatingMinute !== 1 ||
      ctx.signalMinute < 1 ||
      ctx.signalMinute > 3 ||
      ctx.signalLookbackStartMinute !== 0 ||
      !(tag.startsWith('F1_') || tag.startsWith('F3_W1A_'))
    )
      return yield* invalid('Expected an opening Xenon context')
    const { calendar, corporateActions } = history
    const { sessionDate, observedAt, rangeStartAt, rangeEndAt } = observation.snapshot.manifest
    const observedAtMs = Date.parse(observedAt)
    const latest = observation.xenonHistory?.at(-1)
    const index = calendar.providerSessions.findIndex((day) => day.date === sessionDate)
    const today = calendar.providerSessions[index]
    const previous = calendar.providerSessions[index - 1]
    if (
      !marketHoursAreCanonical(calendar) ||
      today === undefined ||
      previous === undefined ||
      previous.date !== latest?.sessionDate ||
      today.regularOpenAt !== rangeStartAt ||
      Date.parse(rangeEndAt) !== Date.parse(rangeStartAt) + (ctx.signalMinute + 1) * 60_000 ||
      Date.parse(rangeEndAt) > observedAtMs
    )
      return yield* invalid('Opening history must cover consecutive regular sessions and the decision minute')
    const prior = yield* selectOpeningPriorBars(
      history.prior,
      symbol,
      Date.parse(previous.regularCloseAt),
      observedAtMs,
    )
    const lastClose = latest.symbols[symbol]?.close
    if (lastClose === undefined || lastClose !== prior.at(-1)?.close)
      return yield* invalid('Opening chart close disagrees with Xenon history for ' + symbol)

    const { input } = yield* xenonV59RequestFromObservation(observation, ctx).pipe(
      Result.mapError((cause) =>
        cause._tag === 'JevContractError'
          ? cause
          : new JevContractError({ message: 'Failed to reproduce opening control for ' + symbol, cause }),
      ),
    )
    const current = input.chartSource.bars
    if (current.length !== ctx.signalMinute + 1 || current[0] === undefined)
      return yield* invalid('Missing opening bars for ' + symbol)
    if (corporateActions !== undefined) {
      const { asOf, coverage, events } = corporateActions
      const window = coverage[symbol]
      if (
        Date.parse(asOf) > observedAtMs ||
        !corporateActions.calendar.includes(sessionDate) ||
        window === undefined ||
        window.from > sessionDate ||
        window.through < sessionDate ||
        events.some(
          (event) =>
            Date.parse(event.knownAt) > Date.parse(asOf) || (event.symbol === symbol && event.session === sessionDate),
        )
      )
        return yield* invalid('Unverified or discontinuous corporate-action history for ' + symbol)
    } else if (Math.abs(current[0].open - lastClose) >= lastClose * maximumUnverifiedGap) {
      return yield* invalid('Unverified opening price discontinuity for ' + symbol)
    }
    const { context, jevRequestHash } = yield* buildV59XenonJevRequestFromEntryInput(input)
    const { request, requestHash, pngHash } = yield* renderOpeningRequest(
      current,
      prior,
      context.featureInputs,
      Number(context.entryPriceMicros) / 1e6,
      Number(context.stopPriceMicros) / 1e6,
    )
    return {
      request,
      requestHash,
      pngHash,
      controlRequestHash: jevRequestHash,
      priorCount: prior.length,
      corporateActionCoverage: corporateActions === undefined ? 'UNAVAILABLE' : 'VERIFIED',
    } as const
  })

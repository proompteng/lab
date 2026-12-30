import { BigDecimal, Result, Schema } from 'effect'

import { marketFeatureClockSkewAllowanceMs } from '../market-data/features/contract'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import {
  restoreWebullBars,
  webullMaximumAvailabilityLagMs,
  type ObservedWebullBar,
} from '../market-data/streaming/webull-projection'
import { WebullSession, webullPriceFields } from '../market-data/webull-contract'
import { NonNegativeIntegerSchema, SymbolSchema, UtcInstantSchema, UtcOrderTimestampSchema } from '../schemas'
import { parseUtcMillis } from '../time'
import { JevContractError } from './contract'

export const webullEntryContextPolicy = {
  schemaVersion: 'bayn.jev-webull-entry-context.v1',
  provider: 'webull',
  feed: 'nasdaq_basic',
  role: 'Supplemental completed-minute context. IEX remains the chart and execution-price source.',
  coverage: 'Provider-specific HTTP bars; consolidated SIP/NBBO coverage is not established.',
  units: 'USD per share and share volume as exact provider decimals. Do not combine this volume with IEX volume.',
} as const

export const WebullEntryContextSchema = Schema.NullOr(
  Schema.Struct({
    schemaVersion: Schema.Literal(webullEntryContextPolicy.schemaVersion),
    provider: Schema.Literal(webullEntryContextPolicy.provider),
    feed: Schema.Literal(webullEntryContextPolicy.feed),
    role: Schema.Literal(webullEntryContextPolicy.role),
    coverage: Schema.Literal(webullEntryContextPolicy.coverage),
    units: Schema.Literal(webullEntryContextPolicy.units),
    symbol: SymbolSchema,
    windowStartAt: UtcInstantSchema,
    windowEndAt: UtcInstantSchema,
    session: Schema.Enum(WebullSession),
    ...webullPriceFields,
    receivedAt: UtcOrderTimestampSchema,
    availableAt: UtcInstantSchema,
    availabilityLagMs: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(webullMaximumAvailabilityLagMs)),
  }),
)
export type WebullEntryContext = typeof WebullEntryContextSchema.Type

export const indexWebullEntryBars = (
  snapshot: StrategyMarketSnapshot,
  endMs: number = Date.parse(snapshot.manifest.rangeEndAt),
  observedAtMs: number = Date.parse(snapshot.manifest.observedAt),
): Result.Result<ReadonlyMap<string, ObservedWebullBar> | null, JevContractError> => {
  const evidence = snapshot.manifest.streaming.webull
  if (evidence === undefined) return Result.succeed(null)
  return restoreWebullBars(evidence, endMs, observedAtMs).pipe(
    Result.map((bars) => {
      const bySymbol = new Map<string, ObservedWebullBar>()
      for (const bar of bars) {
        if (!bySymbol.has(bar.value.symbol)) bySymbol.set(bar.value.symbol, bar)
      }
      return bySymbol
    }),
    Result.mapError(
      (cause) => new JevContractError({ message: 'Webull entry context cannot reproduce its native source', cause }),
    ),
  )
}

export const formatWebullEntryContext = (
  selected: ObservedWebullBar | undefined,
  symbol: string,
  windowEndAt: string,
  endMs: number,
): WebullEntryContext =>
  selected === undefined
    ? null
    : {
        ...webullEntryContextPolicy,
        symbol,
        windowStartAt: new Date(selected.value.startMs).toISOString(),
        windowEndAt,
        session: selected.value.session,
        open: selected.value.open,
        high: selected.value.high,
        low: selected.value.low,
        close: selected.value.close,
        volume: selected.value.volume,
        receivedAt: selected.receivedAt,
        availableAt: new Date(selected.delivery.availableAtMs).toISOString(),
        availabilityLagMs: selected.delivery.availableAtMs - endMs,
      }

export const webullEntryContext = (snapshot: StrategyMarketSnapshot, symbol: string) => {
  const end = Date.parse(snapshot.manifest.rangeEndAt)
  return indexWebullEntryBars(snapshot, end, Date.parse(snapshot.manifest.observedAt)).pipe(
    Result.map((bySymbol) =>
      bySymbol === null
        ? null
        : formatWebullEntryContext(bySymbol.get(symbol), symbol, snapshot.manifest.rangeEndAt, end),
    ),
  )
}

export const verifyWebullEntryContext = (
  context: WebullEntryContext,
  symbol: string,
  windowEndAt: string,
  observedAt: string | undefined,
) => {
  if (context === null) return true
  if (observedAt === undefined) return false
  const end = parseUtcMillis(windowEndAt)
  const available = parseUtcMillis(context.availableAt)
  const observedAtMs = parseUtcMillis(observedAt)
  const windowStartMs = parseUtcMillis(context.windowStartAt)
  const receivedAtMs = parseUtcMillis(context.receivedAt)
  if (
    end === undefined ||
    available === undefined ||
    observedAtMs === undefined ||
    windowStartMs === undefined ||
    receivedAtMs === undefined
  )
    return false
  const endNanos = millisecondsAsNanos(end)
  const observedAtNanos = intradayInstantNanos(observedAt)
  const receivedNanos = intradayInstantNanos(context.receivedAt)
  const maxLagNanos = millisecondsAsNanos(webullMaximumAvailabilityLagMs)
  const open = BigDecimal.fromStringUnsafe(context.open)
  const high = BigDecimal.fromStringUnsafe(context.high)
  const low = BigDecimal.fromStringUnsafe(context.low)
  const close = BigDecimal.fromStringUnsafe(context.close)
  return (
    Math.floor(observedAtMs / 60_000) * 60_000 === end &&
    context.symbol === symbol &&
    context.windowEndAt === windowEndAt &&
    windowStartMs === end - 60_000 &&
    available <= observedAtMs &&
    context.availabilityLagMs >= 0 &&
    context.availabilityLagMs <= webullMaximumAvailabilityLagMs &&
    available - end === context.availabilityLagMs &&
    receivedNanos >= endNanos &&
    receivedNanos <= observedAtNanos &&
    receivedNanos - endNanos <= maxLagNanos &&
    receivedAtMs <= available + marketFeatureClockSkewAllowanceMs &&
    BigDecimal.isLessThanOrEqualTo(low, high) &&
    BigDecimal.isLessThanOrEqualTo(low, open) &&
    BigDecimal.isLessThanOrEqualTo(low, close) &&
    BigDecimal.isGreaterThanOrEqualTo(high, open) &&
    BigDecimal.isGreaterThanOrEqualTo(high, close)
  )
}

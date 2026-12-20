import { hasCompositeEntryProtocol } from '../jev/protocol-features'
import { Data, DateTime, Effect, FileSystem, Result, Schema } from 'effect'

import { equityClockSession } from '../equity-hours'
import { canonicalHashV1Result, sha256 } from '../hash'
import { JevCandidatePlanStatus } from '../jev/batch'
import { currentEquityMarketProfile } from '../jev/markets'
import { reproduceJevCandidateObservation } from '../jev/observation'
import { makeMomentumEntryQuery } from '../jev/observation-query'
import { jevBenchmarkSignalFor } from '../jev/trading-signals'
import { marketFeatureClockSkewAllowanceMs } from '../market-data/features/contract'
import type { IntradayBar, IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { marketQuoteMaximumAgeMs } from '../market-data/history'
import { intradayAgeNanos, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { HistoricalMarketArrival, HistoricalMarketCursor } from '../market-data/streaming/historical'
import {
  observedBarsAt,
  observedQuoteAt,
  type ObservedMarketValue,
  type StreamingProjection,
} from '../market-data/streaming/projection'
import { decodeRawMarketRecord, marketSourceForTopic, RawMarketEventKind } from '../market-data/streaming/raw-events'
import { constructSimulatedSnapshot } from '../market-data/streaming/snapshot'
import { CaptureDisposition, restoreKafkaTransportTimestamp } from '../market-data/streaming/transport-evidence'
import { exchangeSessions, isContinuousMarket } from '../market-hours'
import {
  PositiveIntegerSchema,
  Sha256Schema,
  SourceRevisionSchema,
  StrictNonEmptyStringSchema,
  strictParseOptions,
} from '../schemas'
import { ExecutionDecisionDocumentSchema } from '../shadow-decision-contract'
import { numberToMicros } from '../strategy/execution-model/fixed-point'
import { momentumControlCandidates } from '../strategy/repeated-momentum/signals'
import { matchedObservationMaterial } from './matched-entry-study'
import {
  BacktestSourceManifestSchema,
  openBacktestSource,
  type BacktestSourceManifest,
  type BacktestSourceReceipt,
} from './source'

export enum CausalDeliveryChronologyStatus {
  OriginalWorkerArrival = 'ORIGINAL_WORKER_ARRIVAL',
  MissingDeliveryChronology = 'MISSING_DELIVERY_CHRONOLOGY',
}

export enum MissingDeliveryChronologyReason {
  TransportNotOriginalCapture = 'TRANSPORT_NOT_ORIGINAL_CAPTURE',
  ReceiptNotOriginalCapture = 'RECEIPT_NOT_ORIGINAL_CAPTURE',
  OriginalStreamAvailabilityNotObserved = 'ORIGINAL_STREAM_AVAILABILITY_NOT_OBSERVED',
  DeliveryModelNotOriginalCapture = 'DELIVERY_MODEL_NOT_ORIGINAL_CAPTURE',
  NativeVisiblePartitionsMissing = 'NATIVE_VISIBLE_PARTITIONS_MISSING',
}

export enum RawTradeDirectionStatus {
  UnavailableInIexFeed = 'UNAVAILABLE_IN_IEX_FEED',
}

export enum CausalTradeDirectionMethod {
  CausalLeeReadyQuoteThenTick = 'CAUSAL_LEE_READY_QUOTE_THEN_TICK',
}

export enum CausalTradeSignMethod {
  QuoteRuleAboveMid = 'QUOTE_RULE_ABOVE_MID',
  QuoteRuleBelowMid = 'QUOTE_RULE_BELOW_MID',
  TickRuleUptick = 'TICK_RULE_UPTICK',
  TickRuleDowntick = 'TICK_RULE_DOWNTICK',
  TickRuleNoQuoteUptick = 'TICK_RULE_NO_QUOTE_UPTICK',
  TickRuleNoQuoteDowntick = 'TICK_RULE_NO_QUOTE_DOWNTICK',
  UnclassifiedMidpoint = 'UNCLASSIFIED_MIDPOINT',
  UnclassifiedNoQuote = 'UNCLASSIFIED_NO_QUOTE',
}

export enum CausalQuoteStatus {
  Available = 'AVAILABLE',
  Stale = 'STALE',
  Missing = 'MISSING',
}

export enum BenchmarkAlignmentStatus {
  Aligned = 'ALIGNED',
  MissingBenchmark = 'MISSING_BENCHMARK',
}

export enum BenchmarkMissingReason {
  QuoteMissing = 'BENCHMARK_QUOTE_MISSING',
  QuoteStale = 'BENCHMARK_QUOTE_STALE',
  QuoteInvalid = 'BENCHMARK_QUOTE_INVALID',
  CompletedBarMissing = 'BENCHMARK_COMPLETED_BAR_MISSING',
  RollingFeatureMissing = 'BENCHMARK_ROLLING_FEATURE_MISSING',
  TradeMissing = 'BENCHMARK_TRADE_MISSING',
  SnapshotUnavailable = 'BENCHMARK_SNAPSHOT_UNAVAILABLE',
}

export enum CausalSessionBucket {
  PreMarket = 'PRE_MARKET',
  MorningRth = 'MORNING_RTH',
  AfternoonRth = 'AFTERNOON_RTH',
  PostMarket = 'POST_MARKET',
  OutsideIexSession = 'OUTSIDE_IEX_SESSION',
}

export enum CausalDecisionDirection {
  Long = 'LONG',
  Short = 'SHORT',
  Flat = 'FLAT',
}

export enum CausalProjectionFailureCode {
  MissingDeliveryChronology = 'MISSING_DELIVERY_CHRONOLOGY',
  InvalidInput = 'INVALID_INPUT',
  DecisionEvidenceMismatch = 'DECISION_EVIDENCE_MISMATCH',
  FrontierVerificationFailed = 'FRONTIER_VERIFICATION_FAILED',
  NativeObservationMismatch = 'NATIVE_OBSERVATION_MISMATCH',
  BenchmarkEligibilityConflict = 'BENCHMARK_ELIGIBILITY_CONFLICT',
}

export const defaultCausalTradeFlowWindowsMs = Object.freeze([10_000, 60_000, 300_000] as const)

const maximumDecisionBytes = 16 * 1024 * 1024
const newYorkTimeZone = 'America/New_York'
const benchmarkSymbol = 'SPY'
const quoteSizeUnits = 'RAW_IEX_PROVIDER_SIZE_UNITS' as const

const TradeFlowWindowSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_800_000))

export const CausalEntryProjectionInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-causal-entry-projection-input.v1'),
  replayRevision: SourceRevisionSchema,
  source: BacktestSourceManifestSchema,
  tradeFlowWindowsMs: Schema.optionalKey(
    Schema.Array(TradeFlowWindowSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(8),
      Schema.isUnique(),
      Schema.makeFilter(
        (windows) => windows.every((value, index) => index === 0 || (windows[index - 1] ?? 0) < value),
        { expected: 'strictly ascending positive millisecond windows' },
      ),
    ),
  ),
  decisions: Schema.Array(Schema.Struct({ path: StrictNonEmptyStringSchema, sha256: Sha256Schema })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4096),
  ),
})
export type CausalEntryProjectionInput = typeof CausalEntryProjectionInputSchema.Type

export type CausalDeliveryChronologyAssessment =
  | {
      readonly status: CausalDeliveryChronologyStatus.OriginalWorkerArrival
      readonly transport: 'original-capture'
      readonly receiptSchemaVersion: 'bayn.original-capture-replay-receipt.v2'
      readonly deliveryModelSchemaVersion: 'bayn.original-capture-arrivals.v1'
      readonly captureId: string
      readonly consumerEpoch: string
      readonly exportManifestHash: string
      readonly intervalReceiptHash: string
      readonly reasons: readonly []
    }
  | {
      readonly status: CausalDeliveryChronologyStatus.MissingDeliveryChronology
      readonly transport: BacktestSourceManifest['transport']
      readonly receiptSchemaVersion: BacktestSourceReceipt['value']['schemaVersion']
      readonly deliveryModelSchemaVersion: BacktestSourceManifest['deliveryModel']['schemaVersion']
      readonly originalStreamAvailability: 'NOT_OBSERVED' | 'UNVERIFIED_NON_NATIVE'
      readonly reasons: readonly MissingDeliveryChronologyReason[]
    }

export class CausalEntryProjectionFailure extends Data.TaggedError('CausalEntryProjectionFailure')<{
  readonly code: CausalProjectionFailureCode
  readonly message: string
  readonly deliveryChronology?: CausalDeliveryChronologyAssessment
  readonly cause?: unknown
}> {}

const fail = (
  code: CausalProjectionFailureCode,
  message: string,
  cause?: unknown,
  deliveryChronology?: CausalDeliveryChronologyAssessment,
) =>
  new CausalEntryProjectionFailure({
    code,
    message,
    ...(cause === undefined ? {} : { cause }),
    ...(deliveryChronology === undefined ? {} : { deliveryChronology }),
  })

const normalizeZero = (value: number): number => (value === 0 ? 0 : value)

/** Classify whether a source manifest and independently pinned receipt prove original worker-arrival chronology. */
export const assessCausalDeliveryChronology = (
  source: BacktestSourceManifest,
  capture: BacktestSourceReceipt,
): CausalDeliveryChronologyAssessment => {
  const reasons: MissingDeliveryChronologyReason[] = []
  if (source.transport !== 'original-capture') reasons.push(MissingDeliveryChronologyReason.TransportNotOriginalCapture)
  if (capture.value.schemaVersion !== 'bayn.original-capture-replay-receipt.v2')
    reasons.push(MissingDeliveryChronologyReason.ReceiptNotOriginalCapture)
  if ('originalStreamAvailability' in capture.value && capture.value.originalStreamAvailability === 'NOT_OBSERVED')
    reasons.push(MissingDeliveryChronologyReason.OriginalStreamAvailabilityNotObserved)
  if (source.deliveryModel.schemaVersion !== 'bayn.original-capture-arrivals.v1')
    reasons.push(MissingDeliveryChronologyReason.DeliveryModelNotOriginalCapture)
  if (source.nativeVisiblePartitions === undefined || source.nativeVisiblePartitions.length === 0)
    reasons.push(MissingDeliveryChronologyReason.NativeVisiblePartitionsMissing)
  if (
    reasons.length === 0 &&
    source.transport === 'original-capture' &&
    capture.value.schemaVersion === 'bayn.original-capture-replay-receipt.v2' &&
    source.deliveryModel.schemaVersion === 'bayn.original-capture-arrivals.v1'
  ) {
    return {
      status: CausalDeliveryChronologyStatus.OriginalWorkerArrival,
      transport: 'original-capture',
      receiptSchemaVersion: 'bayn.original-capture-replay-receipt.v2',
      deliveryModelSchemaVersion: 'bayn.original-capture-arrivals.v1',
      captureId: source.deliveryModel.captureId,
      consumerEpoch: source.deliveryModel.consumerEpoch,
      exportManifestHash: source.deliveryModel.exportManifestHash,
      intervalReceiptHash: source.deliveryModel.intervalReceiptHash,
      reasons: [],
    }
  }
  return {
    status: CausalDeliveryChronologyStatus.MissingDeliveryChronology,
    transport: source.transport,
    receiptSchemaVersion: capture.value.schemaVersion,
    deliveryModelSchemaVersion: source.deliveryModel.schemaVersion,
    originalStreamAvailability:
      'originalStreamAvailability' in capture.value && capture.value.originalStreamAvailability === 'NOT_OBSERVED'
        ? 'NOT_OBSERVED'
        : 'UNVERIFIED_NON_NATIVE',
    reasons,
  }
}

export interface CausalQuoteSample {
  readonly eventAt: string
  readonly eventAtNanos: bigint
  readonly availableAtMs: number
  readonly sequence: number
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly twoSided: boolean
}

export interface RawIexTradeIdentity {
  readonly providerTradeId: string | null
  readonly exchange: string | null
}

class RawJsonNumberToken {
  constructor(readonly source: string) {}
}

/**
 * Losslessly extracts provider trade ID (`payload.i`, preserving 64-bit integers beyond
 * `Number.MAX_SAFE_INTEGER`) and exchange code (`payload.x`) from a raw Alpaca IEX trade envelope.
 */
export const extractRawIexTradeIdentity = (rawJson: string): RawIexTradeIdentity => {
  try {
    const parsed: unknown = JSON.parse(
      rawJson,
      (_key: string, value: unknown, context?: { readonly source?: string }) =>
        typeof value === 'number' ? new RawJsonNumberToken(context?.source ?? String(value)) : value,
    )
    if (typeof parsed !== 'object' || parsed === null || !('payload' in parsed)) {
      return { providerTradeId: null, exchange: null }
    }
    const payload = (parsed as { readonly payload?: unknown }).payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return { providerTradeId: null, exchange: null }
    }
    const record = payload as Readonly<Record<string, unknown>>
    const rawId = record['i']
    let providerTradeId: string | null = null
    if (rawId instanceof RawJsonNumberToken) {
      if (/^\d+$/.test(rawId.source)) providerTradeId = BigInt(rawId.source).toString()
    } else if (typeof rawId === 'string') {
      const trimmed = rawId.trim()
      if (trimmed.length > 0) providerTradeId = trimmed
    }
    const rawExchange = record['x']
    const exchange = typeof rawExchange === 'string' && rawExchange.trim().length > 0 ? rawExchange.trim() : null
    return { providerTradeId, exchange }
  } catch {
    return { providerTradeId: null, exchange: null }
  }
}

const providerTradeKey = (eventAt: string, identity: RawIexTradeIdentity): string | null =>
  identity.providerTradeId === null
    ? null
    : `${identity.exchange ?? ''}\0${eventAt.slice(0, 10)}\0${identity.providerTradeId}`

export interface CausalSignedTrade {
  readonly symbol: string
  readonly price: number
  readonly priceMicros: string
  readonly size: number
  readonly notionalMicros: string
  readonly eventAt: string
  readonly eventAtNanos: bigint
  readonly ingestedAt: string
  readonly availableAtMs: number
  readonly sequence: number
  readonly sourceTopic: string
  readonly sourcePartition: number
  readonly sourceOffset: string
  readonly recordHash: string
  readonly providerTradeId: string | null
  readonly exchange: string | null
  readonly rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed
  readonly causalSign: -1 | 0 | 1
  readonly causalMethod: CausalTradeSignMethod
  readonly referenceQuoteSequence: number | null
  readonly referenceQuoteEventAt: string | null
  readonly outOfOrderExchangePrint: boolean
  readonly tickSignAfter: -1 | 0 | 1
}

/** Pure causal Lee-Ready classification using strictly prior arrived quotes and trades. */
export const classifyCausalIexTrade = (input: {
  readonly priceMicros: bigint
  readonly eventAtNanos: bigint
  readonly availableAtMs: number
  readonly sequence: number
  readonly priorQuotes: readonly CausalQuoteSample[]
  readonly priorQuoteStartIndex?: number
  readonly anchorQuote?: CausalQuoteSample | null
  readonly maximumQuoteAgeMs: number
  readonly priorTradePriceMicros: bigint | null
  readonly priorNonZeroTickSign: -1 | 0 | 1
}): {
  readonly rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed
  readonly causalSign: -1 | 0 | 1
  readonly causalMethod: CausalTradeSignMethod
  readonly referenceQuoteSequence: number | null
  readonly referenceQuoteEventAt: string | null
  readonly nextNonZeroTickSign: -1 | 0 | 1
} => {
  const maxAgeNanos = millisecondsAsNanos(input.maximumQuoteAgeMs)
  const startIndex = input.priorQuoteStartIndex ?? 0
  let reference: CausalQuoteSample | undefined
  let sawPreTradeQuote = false
  for (let index = input.priorQuotes.length - 1; index >= startIndex; index--) {
    const candidate = input.priorQuotes[index]
    if (candidate === undefined) continue
    if (candidate.sequence >= input.sequence || candidate.availableAtMs > input.availableAtMs) continue
    if (candidate.eventAtNanos > input.eventAtNanos) continue
    sawPreTradeQuote = true
    if (candidate.twoSided && input.eventAtNanos - candidate.eventAtNanos <= maxAgeNanos) {
      reference = candidate
    }
    break
  }
  const anchor = input.anchorQuote ?? null
  if (
    reference === undefined &&
    !sawPreTradeQuote &&
    anchor !== null &&
    anchor.sequence < input.sequence &&
    anchor.availableAtMs <= input.availableAtMs &&
    anchor.eventAtNanos <= input.eventAtNanos &&
    anchor.twoSided &&
    input.eventAtNanos - anchor.eventAtNanos <= maxAgeNanos
  ) {
    reference = anchor
  }

  let tickSign: -1 | 0 | 1 = 0
  if (input.priorTradePriceMicros !== null) {
    if (input.priceMicros > input.priorTradePriceMicros) tickSign = 1
    else if (input.priceMicros < input.priorTradePriceMicros) tickSign = -1
    else tickSign = input.priorNonZeroTickSign
  }
  const nextNonZeroTickSign: -1 | 0 | 1 = tickSign !== 0 ? tickSign : input.priorNonZeroTickSign

  if (reference !== undefined) {
    const twicePrice = 2n * input.priceMicros
    const midSum = reference.bidMicros + reference.askMicros
    if (twicePrice > midSum) {
      return {
        rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
        causalSign: 1,
        causalMethod: CausalTradeSignMethod.QuoteRuleAboveMid,
        referenceQuoteSequence: reference.sequence,
        referenceQuoteEventAt: reference.eventAt,
        nextNonZeroTickSign,
      }
    }
    if (twicePrice < midSum) {
      return {
        rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
        causalSign: -1,
        causalMethod: CausalTradeSignMethod.QuoteRuleBelowMid,
        referenceQuoteSequence: reference.sequence,
        referenceQuoteEventAt: reference.eventAt,
        nextNonZeroTickSign,
      }
    }
    return {
      rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
      causalSign: tickSign,
      causalMethod:
        tickSign > 0
          ? CausalTradeSignMethod.TickRuleUptick
          : tickSign < 0
            ? CausalTradeSignMethod.TickRuleDowntick
            : CausalTradeSignMethod.UnclassifiedMidpoint,
      referenceQuoteSequence: reference.sequence,
      referenceQuoteEventAt: reference.eventAt,
      nextNonZeroTickSign,
    }
  }

  return {
    rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
    causalSign: tickSign,
    causalMethod:
      tickSign > 0
        ? CausalTradeSignMethod.TickRuleNoQuoteUptick
        : tickSign < 0
          ? CausalTradeSignMethod.TickRuleNoQuoteDowntick
          : CausalTradeSignMethod.UnclassifiedNoQuote,
    referenceQuoteSequence: null,
    referenceQuoteEventAt: null,
    nextNonZeroTickSign,
  }
}

interface SymbolFlowState {
  quotes: CausalQuoteSample[]
  quoteHead: number
  anchorQuote: CausalQuoteSample | null
  trades: CausalSignedTrade[]
  tradeHead: number
  duplicateTradeAvailableAtMs: number[]
  duplicateHead: number
  seenProviderTradeKeys: Set<string>
  anchorLatestTrade: CausalSignedTrade | null
  lastTrade: CausalSignedTrade | null
  lastTradePriceMicros: bigint | null
  lastNonZeroTickSign: -1 | 0 | 1
}

const emptySymbolFlowState = (): SymbolFlowState => ({
  quotes: [],
  quoteHead: 0,
  anchorQuote: null,
  trades: [],
  tradeHead: 0,
  duplicateTradeAvailableAtMs: [],
  duplicateHead: 0,
  seenProviderTradeKeys: new Set<string>(),
  anchorLatestTrade: null,
  lastTrade: null,
  lastTradePriceMicros: null,
  lastNonZeroTickSign: 0,
})

const tradeNotionalMicros = (priceMicros: bigint, price: number, size: number): bigint => {
  if (Number.isSafeInteger(size) && size >= 0) return priceMicros * BigInt(size)
  const exact = numberToMicros(price * size, 'trade notional')
  return Result.isSuccess(exact) ? exact.success : BigInt(Math.round(Number(priceMicros) * size))
}

const createCausalMarketFlowTracker = (maxWindowMs: number, maximumQuoteAgeMs: number) => {
  const symbols = new Map<string, SymbolFlowState>()
  const retentionMs = maxWindowMs + maximumQuoteAgeMs
  const getState = (symbol: string): SymbolFlowState => {
    const existing = symbols.get(symbol)
    if (existing !== undefined) return existing
    const created = emptySymbolFlowState()
    symbols.set(symbol, created)
    return created
  }

  const pruneQuotes = (state: SymbolFlowState, nowMs: number) => {
    const cutoffMs = nowMs - retentionMs
    while (state.quoteHead < state.quotes.length) {
      const entry = state.quotes[state.quoteHead]
      if (entry === undefined || entry.availableAtMs >= cutoffMs) break
      state.anchorQuote = entry
      state.quoteHead++
    }
    if (state.quoteHead > 1024 && state.quoteHead * 2 >= state.quotes.length) {
      state.quotes = state.quotes.slice(state.quoteHead)
      state.quoteHead = 0
    }
  }

  const pruneTrades = (state: SymbolFlowState, nowMs: number) => {
    const cutoffMs = nowMs - maxWindowMs
    while (state.tradeHead < state.trades.length) {
      const entry = state.trades[state.tradeHead]
      if (entry === undefined || entry.availableAtMs > cutoffMs) break
      if (
        state.anchorLatestTrade === null ||
        entry.eventAtNanos > state.anchorLatestTrade.eventAtNanos ||
        (entry.eventAtNanos === state.anchorLatestTrade.eventAtNanos &&
          entry.sequence > state.anchorLatestTrade.sequence)
      ) {
        state.anchorLatestTrade = entry
      }
      state.tradeHead++
    }
    if (state.tradeHead > 1024 && state.tradeHead * 2 >= state.trades.length) {
      state.trades = state.trades.slice(state.tradeHead)
      state.tradeHead = 0
    }
  }

  const recordQuote = (entry: ObservedMarketValue<IntradayQuote>) => {
    const bidResult = numberToMicros(entry.value.bidPrice, 'quote bid')
    const askResult = numberToMicros(entry.value.askPrice, 'quote ask')
    if (Result.isFailure(bidResult) || Result.isFailure(askResult)) return
    const bidMicros = bidResult.success
    const askMicros = askResult.success
    const twoSided = bidMicros > 0n && askMicros >= bidMicros && entry.value.bidSize > 0 && entry.value.askSize > 0
    const state = getState(entry.value.symbol)
    state.quotes.push({
      eventAt: entry.value.eventAt,
      eventAtNanos: intradayInstantNanos(entry.value.eventAt),
      availableAtMs: entry.availableAtMs,
      sequence: entry.sequence,
      bidMicros,
      askMicros,
      twoSided,
    })
    pruneQuotes(state, entry.availableAtMs)
  }

  const priorExchangeTradeFor = (
    state: SymbolFlowState,
    eventAtNanos: bigint,
    updatesLatestPriceState: boolean,
  ): { readonly priceMicros: bigint | null; readonly nonZeroTickSign: -1 | 0 | 1 } => {
    if (updatesLatestPriceState) {
      return { priceMicros: state.lastTradePriceMicros, nonZeroTickSign: state.lastNonZeroTickSign }
    }
    let best: CausalSignedTrade | null = null
    for (let index = state.tradeHead; index < state.trades.length; index++) {
      const candidate = state.trades[index]
      if (candidate === undefined || candidate.eventAtNanos > eventAtNanos) continue
      if (
        best === null ||
        candidate.eventAtNanos > best.eventAtNanos ||
        (candidate.eventAtNanos === best.eventAtNanos && candidate.sequence > best.sequence)
      ) {
        best = candidate
      }
    }
    if (best !== null) {
      return { priceMicros: BigInt(best.priceMicros), nonZeroTickSign: best.tickSignAfter }
    }
    if (state.anchorLatestTrade !== null && state.anchorLatestTrade.eventAtNanos <= eventAtNanos) {
      return {
        priceMicros: BigInt(state.anchorLatestTrade.priceMicros),
        nonZeroTickSign: state.anchorLatestTrade.tickSignAfter,
      }
    }
    return { priceMicros: null, nonZeroTickSign: 0 }
  }

  const pruneDuplicates = (state: SymbolFlowState, nowMs: number) => {
    const cutoffMs = nowMs - maxWindowMs
    while (state.duplicateHead < state.duplicateTradeAvailableAtMs.length) {
      const entry = state.duplicateTradeAvailableAtMs[state.duplicateHead]
      if (entry === undefined || entry > cutoffMs) break
      state.duplicateHead++
    }
    if (state.duplicateHead > 1024 && state.duplicateHead * 2 >= state.duplicateTradeAvailableAtMs.length) {
      state.duplicateTradeAvailableAtMs = state.duplicateTradeAvailableAtMs.slice(state.duplicateHead)
      state.duplicateHead = 0
    }
  }

  const recordDuplicateTrade = (symbol: string, availableAtMs: number) => {
    const state = getState(symbol)
    state.duplicateTradeAvailableAtMs.push(availableAtMs)
    pruneDuplicates(state, availableAtMs)
  }

  const recordTrade = (
    entry: ObservedMarketValue<IntradayTrade>,
    updatesLatestPriceState: boolean,
    identity: RawIexTradeIdentity,
  ): boolean => {
    const priceResult = numberToMicros(entry.value.price, 'trade price')
    if (Result.isFailure(priceResult)) return false
    const priceMicros = priceResult.success
    const eventAtNanos = intradayInstantNanos(entry.value.eventAt)
    const state = getState(entry.value.symbol)
    const providerKey = providerTradeKey(entry.value.eventAt, identity)
    if (providerKey !== null) {
      if (state.seenProviderTradeKeys.has(providerKey)) {
        state.duplicateTradeAvailableAtMs.push(entry.availableAtMs)
        pruneDuplicates(state, entry.availableAtMs)
        return false
      }
      state.seenProviderTradeKeys.add(providerKey)
    }
    const priorTrade = priorExchangeTradeFor(state, eventAtNanos, updatesLatestPriceState)
    const classified = classifyCausalIexTrade({
      priceMicros,
      eventAtNanos,
      availableAtMs: entry.availableAtMs,
      sequence: entry.sequence,
      priorQuotes: state.quotes,
      priorQuoteStartIndex: state.quoteHead,
      anchorQuote: state.anchorQuote,
      maximumQuoteAgeMs,
      priorTradePriceMicros: priorTrade.priceMicros,
      priorNonZeroTickSign: priorTrade.nonZeroTickSign,
    })
    const signedTrade: CausalSignedTrade = {
      symbol: entry.value.symbol,
      price: entry.value.price,
      priceMicros: priceMicros.toString(),
      size: entry.value.size,
      notionalMicros: tradeNotionalMicros(priceMicros, entry.value.price, entry.value.size).toString(),
      eventAt: entry.value.eventAt,
      eventAtNanos,
      ingestedAt: entry.value.ingestedAt,
      availableAtMs: entry.availableAtMs,
      sequence: entry.sequence,
      sourceTopic: entry.value.sourceTopic,
      sourcePartition: entry.value.sourcePartition,
      sourceOffset: entry.value.sourceOffset,
      recordHash: entry.recordHash,
      providerTradeId: identity.providerTradeId,
      exchange: identity.exchange,
      rawTradeDirection: classified.rawTradeDirection,
      causalSign: classified.causalSign,
      causalMethod: classified.causalMethod,
      referenceQuoteSequence: classified.referenceQuoteSequence,
      referenceQuoteEventAt: classified.referenceQuoteEventAt,
      outOfOrderExchangePrint: !updatesLatestPriceState,
      tickSignAfter: classified.nextNonZeroTickSign,
    }
    if (updatesLatestPriceState) {
      state.lastTrade = signedTrade
      state.lastTradePriceMicros = priceMicros
      state.lastNonZeroTickSign = classified.nextNonZeroTickSign
    }
    state.trades.push(signedTrade)
    pruneTrades(state, entry.availableAtMs)
    return true
  }

  const latestFreshTwoSidedQuoteAt = (
    state: SymbolFlowState,
    atMs: number,
    maxAgeMs: number,
  ): CausalQuoteSample | null => {
    const atNanos = millisecondsAsNanos(atMs)
    const maxAgeNanos = millisecondsAsNanos(maxAgeMs)
    for (let index = state.quotes.length - 1; index >= state.quoteHead; index--) {
      const candidate = state.quotes[index]
      if (candidate === undefined) continue
      if (candidate.availableAtMs > atMs || candidate.eventAtNanos > atNanos) continue
      return candidate.twoSided && atNanos - candidate.eventAtNanos <= maxAgeNanos ? candidate : null
    }
    const anchor = state.anchorQuote
    if (
      anchor !== null &&
      anchor.availableAtMs <= atMs &&
      anchor.eventAtNanos <= atNanos &&
      anchor.twoSided &&
      atNanos - anchor.eventAtNanos <= maxAgeNanos
    )
      return anchor
    return null
  }

  const summarize = (
    symbol: string,
    observedAtMs: number,
    windowsMs: readonly number[],
    quoteMaxAgeMs: number,
  ): Result.Result<
    {
      readonly lastTrade: ReturnType<typeof serializeCausalTrade> | null
      readonly windows: readonly ProjectedTradeFlowWindow[]
    },
    CausalEntryProjectionFailure
  > =>
    Result.gen(function* () {
      const state = symbols.get(symbol)
      const observedAtNanos = millisecondsAsNanos(observedAtMs)
      const endQuote = state === undefined ? null : latestFreshTwoSidedQuoteAt(state, observedAtMs, quoteMaxAgeMs)
      const windows: ProjectedTradeFlowWindow[] = []
      for (const windowMs of windowsMs) {
        const startMs = observedAtMs - windowMs
        let acceptedQuoteCount = 0
        let tradeCount = 0
        let outOfOrderTradeCount = 0
        let duplicateTradeCount = 0
        let totalVolume = 0
        let buyVolume = 0
        let sellVolume = 0
        let unclassifiedVolume = 0
        let signedVolume = 0
        let totalNotionalMicros = 0n
        let signedNotionalMicros = 0n
        let quoteRuleBuyCount = 0
        let quoteRuleSellCount = 0
        let tickRuleBuyCount = 0
        let tickRuleSellCount = 0
        let unclassifiedCount = 0
        let maxEventLagMs: number | null = null
        const tradeHashes: string[] = []

        if (state !== undefined) {
          for (let index = state.quoteHead; index < state.quotes.length; index++) {
            const quote = state.quotes[index]
            if (
              quote !== undefined &&
              quote.availableAtMs > startMs &&
              quote.availableAtMs <= observedAtMs &&
              quote.eventAtNanos <= observedAtNanos
            )
              acceptedQuoteCount++
          }
          for (let index = state.tradeHead; index < state.trades.length; index++) {
            const trade = state.trades[index]
            if (
              trade === undefined ||
              trade.availableAtMs <= startMs ||
              trade.availableAtMs > observedAtMs ||
              trade.eventAtNanos > observedAtNanos
            )
              continue
            tradeCount++
            if (trade.outOfOrderExchangePrint) outOfOrderTradeCount++
            totalVolume += trade.size
            const notional = BigInt(trade.notionalMicros)
            totalNotionalMicros += notional
            tradeHashes.push(trade.recordHash)
            const lagMs = Number(millisecondsAsNanos(trade.availableAtMs) - trade.eventAtNanos) / 1_000_000
            maxEventLagMs = maxEventLagMs === null ? lagMs : Math.max(maxEventLagMs, lagMs)
            if (trade.causalSign > 0) {
              buyVolume += trade.size
              signedVolume += trade.size
              signedNotionalMicros += notional
            } else if (trade.causalSign < 0) {
              sellVolume += trade.size
              signedVolume -= trade.size
              signedNotionalMicros -= notional
            } else {
              unclassifiedVolume += trade.size
            }
            switch (trade.causalMethod) {
              case CausalTradeSignMethod.QuoteRuleAboveMid:
                quoteRuleBuyCount++
                break
              case CausalTradeSignMethod.QuoteRuleBelowMid:
                quoteRuleSellCount++
                break
              case CausalTradeSignMethod.TickRuleUptick:
              case CausalTradeSignMethod.TickRuleNoQuoteUptick:
                tickRuleBuyCount++
                break
              case CausalTradeSignMethod.TickRuleDowntick:
              case CausalTradeSignMethod.TickRuleNoQuoteDowntick:
                tickRuleSellCount++
                break
              case CausalTradeSignMethod.UnclassifiedMidpoint:
              case CausalTradeSignMethod.UnclassifiedNoQuote:
                unclassifiedCount++
                break
            }
          }
          for (let index = state.duplicateHead; index < state.duplicateTradeAvailableAtMs.length; index++) {
            const duplicateAtMs = state.duplicateTradeAvailableAtMs[index]
            if (duplicateAtMs !== undefined && duplicateAtMs > startMs && duplicateAtMs <= observedAtMs) {
              duplicateTradeCount++
            }
          }
        }
        const startQuote = state === undefined ? null : latestFreshTwoSidedQuoteAt(state, startMs, quoteMaxAgeMs)
        const quoteMidChangeBps =
          startQuote !== null && endQuote !== null
            ? normalizeZero(
                (Number(endQuote.bidMicros + endQuote.askMicros - (startQuote.bidMicros + startQuote.askMicros)) /
                  Number(startQuote.bidMicros + startQuote.askMicros)) *
                  10_000,
              )
            : null
        const windowTradeHashesDigest = yield* canonicalHashV1Result(tradeHashes).pipe(
          Result.mapError((cause) =>
            fail(CausalProjectionFailureCode.InvalidInput, 'Cannot hash window trade receipts', cause),
          ),
        )
        windows.push({
          windowMs,
          rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
          acceptedQuoteCount,
          quoteMidChangeBps,
          tradeCount,
          outOfOrderTradeCount,
          duplicateTradeCount,
          totalVolume: normalizeZero(totalVolume),
          buyVolume: normalizeZero(buyVolume),
          sellVolume: normalizeZero(sellVolume),
          unclassifiedVolume: normalizeZero(unclassifiedVolume),
          signedVolume: normalizeZero(signedVolume),
          orderFlowImbalance: totalVolume > 0 ? normalizeZero(signedVolume / totalVolume) : null,
          totalNotionalMicros: totalNotionalMicros.toString(),
          signedNotionalMicros: signedNotionalMicros.toString(),
          quoteRuleBuyCount,
          quoteRuleSellCount,
          tickRuleBuyCount,
          tickRuleSellCount,
          unclassifiedCount,
          maxTradeArrivalLagMs: maxEventLagMs === null ? null : normalizeZero(maxEventLagMs),
          windowTradeHashesDigest,
        })
      }
      const last =
        state?.lastTrade !== null &&
        state?.lastTrade !== undefined &&
        state.lastTrade.availableAtMs <= observedAtMs &&
        state.lastTrade.eventAtNanos <= observedAtNanos
          ? serializeCausalTrade(state.lastTrade)
          : null
      return { lastTrade: last, windows }
    })

  return { recordQuote, recordTrade, recordDuplicateTrade, summarize }
}

const serializeCausalTrade = (trade: CausalSignedTrade) => ({
  price: trade.price,
  priceMicros: trade.priceMicros,
  size: trade.size,
  notionalMicros: trade.notionalMicros,
  eventAt: trade.eventAt,
  ingestedAt: trade.ingestedAt,
  availableAtMs: trade.availableAtMs,
  sequence: trade.sequence,
  sourceTopic: trade.sourceTopic,
  sourcePartition: trade.sourcePartition,
  sourceOffset: trade.sourceOffset,
  recordHash: trade.recordHash,
  providerTradeId: trade.providerTradeId,
  exchange: trade.exchange,
  rawTradeDirection: trade.rawTradeDirection,
  causalSign: trade.causalSign,
  causalMethod: trade.causalMethod,
  referenceQuoteSequence: trade.referenceQuoteSequence,
  referenceQuoteEventAt: trade.referenceQuoteEventAt,
})

export interface ProjectedTradeFlowWindow {
  readonly windowMs: number
  readonly rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed
  readonly acceptedQuoteCount: number
  readonly quoteMidChangeBps: number | null
  readonly tradeCount: number
  readonly outOfOrderTradeCount: number
  readonly duplicateTradeCount: number
  readonly totalVolume: number
  readonly buyVolume: number
  readonly sellVolume: number
  readonly unclassifiedVolume: number
  readonly signedVolume: number
  readonly orderFlowImbalance: number | null
  readonly totalNotionalMicros: string
  readonly signedNotionalMicros: string
  readonly quoteRuleBuyCount: number
  readonly quoteRuleSellCount: number
  readonly tickRuleBuyCount: number
  readonly tickRuleSellCount: number
  readonly unclassifiedCount: number
  readonly maxTradeArrivalLagMs: number | null
  readonly windowTradeHashesDigest: string
}

export interface ProjectedCandidateTradeFlowWindow extends ProjectedTradeFlowWindow {
  readonly residualQuoteMidChangeBps: number | null
  readonly residualOrderFlowImbalance: number | null
}

const projectIexQuote = (
  entry: ObservedMarketValue<IntradayQuote> | undefined,
  observedAt: string,
  observedAtMs: number,
  rangeStartAt: string,
  maximumQuoteAgeMs: number,
) => {
  if (entry === undefined || intradayInstantNanos(entry.value.eventAt) < intradayInstantNanos(rangeStartAt)) {
    return {
      status: CausalQuoteStatus.Missing,
      quoteSizeUnits,
      twoSided: false,
      bidPrice: null,
      askPrice: null,
      bidMicros: null,
      askMicros: null,
      midMicros: null,
      spreadMicros: null,
      spreadBps: null,
      bidSize: null,
      askSize: null,
      sizeImbalance: null,
      eventAt: null,
      ingestedAt: null,
      availableAtMs: null,
      ageMs: null,
      arrivalAgeMs: null,
      arrivalLagMs: null,
      sequence: null,
      sourceTopic: null,
      sourcePartition: null,
      sourceOffset: null,
      recordHash: null,
    } as const
  }
  const quote = entry.value
  const ageNanos = intradayAgeNanos(observedAt, quote.eventAt)
  const ageMs = normalizeZero(Number(ageNanos) / 1_000_000)
  const arrivalLagMs = normalizeZero(
    Number(millisecondsAsNanos(entry.availableAtMs) - intradayInstantNanos(quote.eventAt)) / 1_000_000,
  )
  const stale = ageNanos < 0n || ageNanos > millisecondsAsNanos(maximumQuoteAgeMs)
  const bidResult = numberToMicros(quote.bidPrice, 'projected bid')
  const askResult = numberToMicros(quote.askPrice, 'projected ask')
  const bidMicros = Result.isSuccess(bidResult) ? bidResult.success : null
  const askMicros = Result.isSuccess(askResult) ? askResult.success : null
  const twoSided =
    bidMicros !== null &&
    askMicros !== null &&
    bidMicros > 0n &&
    askMicros >= bidMicros &&
    quote.bidSize > 0 &&
    quote.askSize > 0
  const spreadMicros = twoSided && bidMicros !== null && askMicros !== null ? askMicros - bidMicros : null
  const midMicros = twoSided && bidMicros !== null && askMicros !== null ? (bidMicros + askMicros) / 2n : null
  const spreadBps =
    twoSided && bidMicros !== null && askMicros !== null && spreadMicros !== null
      ? normalizeZero((Number(spreadMicros) / (Number(bidMicros + askMicros) / 2)) * 10_000)
      : null
  const totalSize = quote.bidSize + quote.askSize
  const sizeImbalance = totalSize > 0 ? normalizeZero((quote.bidSize - quote.askSize) / totalSize) : null
  const arrivalAgeMs = normalizeZero(observedAtMs - entry.availableAtMs)
  return {
    status: stale ? CausalQuoteStatus.Stale : CausalQuoteStatus.Available,
    quoteSizeUnits,
    twoSided,
    bidPrice: quote.bidPrice,
    askPrice: quote.askPrice,
    bidMicros: bidMicros === null ? null : bidMicros.toString(),
    askMicros: askMicros === null ? null : askMicros.toString(),
    midMicros: midMicros === null ? null : midMicros.toString(),
    spreadMicros: spreadMicros === null ? null : spreadMicros.toString(),
    spreadBps,
    bidSize: quote.bidSize,
    askSize: quote.askSize,
    sizeImbalance,
    eventAt: quote.eventAt,
    ingestedAt: quote.ingestedAt,
    availableAtMs: entry.availableAtMs,
    ageMs,
    arrivalAgeMs,
    arrivalLagMs,
    sequence: entry.sequence,
    sourceTopic: quote.sourceTopic,
    sourcePartition: quote.sourcePartition,
    sourceOffset: quote.sourceOffset,
    recordHash: entry.recordHash,
  } as const
}

const computeBarReturnsBps = (bars: readonly IntradayBar[], rangeEndAt: string) => {
  const rangeEndMs = Date.parse(rangeEndAt)
  const sorted = bars.toSorted((left, right) => left.eventAt.localeCompare(right.eventAt))
  const last = sorted.at(-1)
  const hasEndingMinute = last !== undefined && Date.parse(last.eventAt) === rangeEndMs - 60_000
  const horizonReturn = (minutes: number): number | null => {
    if (!hasEndingMinute || last === undefined) return null
    const referenceAt = rangeEndMs - minutes * 60_000
    const reference = sorted.find((bar) => Date.parse(bar.eventAt) === referenceAt)
    if (reference === undefined || reference.open <= 0) return null
    return normalizeZero((last.close / reference.open - 1) * 10_000)
  }
  return {
    completedEndingMinuteBar: hasEndingMinute,
    observedBarCount: sorted.length,
    returnsBps: {
      '1': horizonReturn(1),
      '5': horizonReturn(5),
      '15': horizonReturn(15),
      '30': horizonReturn(30),
    },
  } as const
}

export const classifyCausalSessionBucket = (observedAt: string) => {
  const marketSession = equityClockSession(observedAt)
  const zoned = DateTime.makeZonedUnsafe(observedAt, { timeZone: newYorkTimeZone })
  const parts = DateTime.toParts(zoned)
  const sessionBucket =
    marketSession === 'pre'
      ? CausalSessionBucket.PreMarket
      : marketSession === 'post'
        ? CausalSessionBucket.PostMarket
        : marketSession === 'regular'
          ? parts.hour < 12
            ? CausalSessionBucket.MorningRth
            : CausalSessionBucket.AfternoonRth
          : CausalSessionBucket.OutsideIexSession
  return {
    marketSession,
    sessionBucket,
    newYorkHour: parts.hour,
    newYorkMinute: parts.minute,
  } as const
}

const directionForWeight = (weight: number): CausalDecisionDirection =>
  weight > 0 ? CausalDecisionDirection.Long : weight < 0 ? CausalDecisionDirection.Short : CausalDecisionDirection.Flat

const inspectBenchmarkMissingReasons = (input: {
  readonly state: StreamingProjection
  readonly observedAtMs: number
  readonly rangeStartAt: string
  readonly rangeEndAt: string
  readonly quote: ReturnType<typeof projectIexQuote>
  readonly completedEndingMinuteBar: boolean
}): readonly BenchmarkMissingReason[] => {
  const reasons: BenchmarkMissingReason[] = []
  if (input.quote.status === CausalQuoteStatus.Missing) reasons.push(BenchmarkMissingReason.QuoteMissing)
  else if (input.quote.status === CausalQuoteStatus.Stale) reasons.push(BenchmarkMissingReason.QuoteStale)
  else if (input.quote.bidPrice === null || input.quote.askPrice === null || input.quote.bidPrice <= 0)
    reasons.push(BenchmarkMissingReason.QuoteInvalid)
  if (!input.completedEndingMinuteBar) reasons.push(BenchmarkMissingReason.CompletedBarMissing)
  const trade = input.state.tradeHistory
    .get(benchmarkSymbol)
    ?.findLast((entry) => entry.availableAtMs <= input.observedAtMs)
  if (trade === undefined || intradayInstantNanos(trade.value.eventAt) < intradayInstantNanos(input.rangeStartAt))
    reasons.push(BenchmarkMissingReason.TradeMissing)
  const rangeEndMs = Date.parse(input.rangeEndAt)
  const hasFeature = (input.state.features.get(benchmarkSymbol) ?? []).some(
    (entry) => entry.availableAtMs <= input.observedAtMs && entry.value.material.windowEndMs === rangeEndMs,
  )
  if (!hasFeature) reasons.push(BenchmarkMissingReason.RollingFeatureMissing)
  return reasons
}

const decodeOutOfOrderVisibleTrade = (
  arrival: Extract<HistoricalMarketArrival, { readonly schemaVersion: 'bayn.original-market-arrival.v2' }>,
  current: HistoricalMarketCursor,
): ObservedMarketValue<IntradayTrade> | null => {
  if (
    arrival.receipt.tombstone ||
    arrival.receipt.reason === 'assignment-invalidated' ||
    arrival.receipt.disposition !== CaptureDisposition.Ignored
  )
    return null
  const universe = marketSourceForTopic(current.marketSources, arrival.record.topic)
  if (universe === undefined) return null
  const timestampMs = restoreKafkaTransportTimestamp(arrival.originalTransport)
  const decoded = decodeRawMarketRecord(
    { ...arrival.record, ...(timestampMs === undefined ? {} : { timestampMs }) },
    universe,
  )
  if (Result.isFailure(decoded) || decoded.success.kind !== RawMarketEventKind.Trade) return null
  const trade = decoded.success.value
  const ingestedAtNanos = intradayInstantNanos(trade.ingestedAt)
  const maxAvailableNanos = (BigInt(arrival.availableAtMs + marketFeatureClockSkewAllowanceMs) + 1n) * 1_000_000n - 1n
  const skewNanos = millisecondsAsNanos(marketFeatureClockSkewAllowanceMs)
  if (ingestedAtNanos > maxAvailableNanos || ingestedAtNanos + skewNanos < intradayInstantNanos(trade.eventAt))
    return null
  const recordHash = arrival.receipt.rawValueSha256 ?? sha256(arrival.record.value)
  return {
    value: trade,
    availableAtMs: arrival.availableAtMs,
    sequence: current.projection.sequence,
    recordHash,
  }
}

/**
 * Offline causal entry feature projection bound to verified original worker-arrival frontiers.
 * Excludes all late arrivals (including same-millisecond post-cut deliveries and late deliveries
 * whose exchange event time precedes the cut), preserves raw IEX best quotes/sizes, derives
 * causal trade flow without fabricating raw trade direction, and aligns SPY to the same clock.
 */
export const runCausalEntryProjection = (raw: unknown, arrivalsPath: string, capture: BacktestSourceReceipt) =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(
      CausalEntryProjectionInputSchema,
      strictParseOptions,
    )(raw).pipe(
      Effect.mapError((cause) =>
        fail(CausalProjectionFailureCode.InvalidInput, 'Invalid causal entry projection input', cause),
      ),
    )
    const chronology = assessCausalDeliveryChronology(input.source, capture)
    if (chronology.status !== CausalDeliveryChronologyStatus.OriginalWorkerArrival) {
      return yield* fail(
        CausalProjectionFailureCode.MissingDeliveryChronology,
        `${CausalDeliveryChronologyStatus.MissingDeliveryChronology}: Causal entry projection requires verified original worker-arrival delivery chronology (${chronology.reasons.join(', ')})`,
        undefined,
        chronology,
      )
    }

    const tradeFlowWindowsMs: readonly number[] = input.tradeFlowWindowsMs ?? defaultCausalTradeFlowWindowsMs
    const maxWindowMs = tradeFlowWindowsMs.at(-1) ?? 300_000
    const sourceHash = yield* Effect.fromResult(canonicalHashV1Result(input.source)).pipe(
      Effect.mapError((cause) => fail(CausalProjectionFailureCode.InvalidInput, 'Cannot hash source manifest', cause)),
    )
    const runId = yield* Effect.fromResult(canonicalHashV1Result({ revision: input.replayRevision, sourceHash })).pipe(
      Effect.mapError((cause) => fail(CausalProjectionFailureCode.InvalidInput, 'Cannot hash run identity', cause)),
    )
    const source = yield* openBacktestSource(arrivalsPath, input.source, runId, capture).pipe(
      Effect.mapError((cause) =>
        fail(
          CausalProjectionFailureCode.FrontierVerificationFailed,
          'Cannot open verified original-capture source',
          cause,
        ),
      ),
    )

    const equityTopics = currentEquityMarketProfile.sourceTopics
    const tracker = createCausalMarketFlowTracker(maxWindowMs, marketQuoteMaximumAgeMs)
    let lastObservedProjectionSequence = 0
    const seenTradeOffsets = new Map<number, bigint>()
    const lastValidTradeByPartition = new Map<number, { readonly offset: bigint; readonly symbol: string }>()
    const onVisibleArrival = (arrival: HistoricalMarketArrival, current: HistoricalMarketCursor) => {
      if (
        !('receipt' in arrival) ||
        arrival.receipt.tombstone ||
        arrival.receipt.reason === 'assignment-invalidated' ||
        arrival.receipt.disposition === CaptureDisposition.Rejected
      ) {
        if (current.projection.sequence > lastObservedProjectionSequence) {
          lastObservedProjectionSequence = current.projection.sequence
        }
        return
      }
      if (current.projection.sequence <= lastObservedProjectionSequence) {
        if (arrival.record.topic === equityTopics.trades) {
          const offset = BigInt(arrival.record.offset)
          const lastValid = lastValidTradeByPartition.get(arrival.record.partition)
          if (lastValid !== undefined && offset === lastValid.offset) {
            tracker.recordDuplicateTrade(lastValid.symbol, arrival.availableAtMs)
          }
        }
        return
      }
      lastObservedProjectionSequence = current.projection.sequence
      if (arrival.record.topic === equityTopics.quotes) {
        if (arrival.receipt.disposition !== CaptureDisposition.Accepted) return
        for (const entry of current.projection.quotes.values()) {
          if (entry.sequence === current.projection.sequence) {
            tracker.recordQuote(entry)
            break
          }
        }
      } else if (arrival.record.topic === equityTopics.trades) {
        const offset = BigInt(arrival.record.offset)
        const priorOffset = seenTradeOffsets.get(arrival.record.partition)
        if (priorOffset !== undefined && offset <= priorOffset) {
          const lastValid = lastValidTradeByPartition.get(arrival.record.partition)
          if (lastValid !== undefined && offset === lastValid.offset) {
            tracker.recordDuplicateTrade(lastValid.symbol, arrival.availableAtMs)
          }
          return
        }
        seenTradeOffsets.set(arrival.record.partition, offset)
        const identity = extractRawIexTradeIdentity(arrival.record.value)
        if (arrival.receipt.disposition === CaptureDisposition.Accepted) {
          for (const entry of current.projection.trades.values()) {
            if (entry.sequence === current.projection.sequence) {
              lastValidTradeByPartition.set(arrival.record.partition, { offset, symbol: entry.value.symbol })
              tracker.recordTrade(entry, true, identity)
              break
            }
          }
        } else {
          const outOfOrderTrade = decodeOutOfOrderVisibleTrade(arrival, current)
          if (outOfOrderTrade !== null) {
            lastValidTradeByPartition.set(arrival.record.partition, { offset, symbol: outOfOrderTrade.value.symbol })
            tracker.recordTrade(outOfOrderTrade, false, identity)
          }
        }
      }
    }

    const fs = yield* FileSystem.FileSystem
    const seenBatches = new Set<string>()
    const cuts = []
    let alignedBenchmarkCuts = 0
    let missingBenchmarkCuts = 0
    const missingReasonCounts: Record<string, number> = {}
    const sessionBucketCounts: Record<string, number> = {}

    for (const witness of input.decisions) {
      const stat = yield* fs
        .stat(witness.path)
        .pipe(
          Effect.mapError((cause) =>
            fail(CausalProjectionFailureCode.DecisionEvidenceMismatch, 'Cannot stat native decision file', cause),
          ),
        )
      if (stat.size > BigInt(maximumDecisionBytes))
        return yield* fail(
          CausalProjectionFailureCode.DecisionEvidenceMismatch,
          'Native decision exceeds the 16 MiB evidence limit',
        )
      const bytes = yield* fs
        .readFile(witness.path)
        .pipe(
          Effect.mapError((cause) =>
            fail(CausalProjectionFailureCode.DecisionEvidenceMismatch, 'Cannot read native decision file', cause),
          ),
        )
      if (bytes.length > maximumDecisionBytes || sha256(bytes) !== witness.sha256)
        return yield* fail(
          CausalProjectionFailureCode.DecisionEvidenceMismatch,
          'Native decision evidence differs from the pinned file',
        )
      const document = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(ExecutionDecisionDocumentSchema),
        strictParseOptions,
      )(new TextDecoder().decode(bytes)).pipe(
        Effect.mapError((cause) =>
          fail(CausalProjectionFailureCode.DecisionEvidenceMismatch, 'Invalid native decision document', cause),
        ),
      )
      const target = document.strategyDecision
      if (target?.schemaVersion !== 'bayn.jev-entry-target.v7')
        return yield* fail(
          CausalProjectionFailureCode.DecisionEvidenceMismatch,
          'Causal projection requires a native Jev entry decision',
        )
      const { observation, batchPlan, batchResult } = target.evidence
      const native = yield* Effect.fromResult(reproduceJevCandidateObservation(observation)).pipe(
        Effect.mapError((cause) =>
          fail(CausalProjectionFailureCode.DecisionEvidenceMismatch, 'Cannot reproduce native observation', cause),
        ),
      )
      const manifest = native.snapshot.manifest
      if (
        (native.protocol.schemaVersion !== 'bayn.jev.protocol.v44' &&
          native.protocol.schemaVersion !== 'bayn.jev.protocol.v45' &&
          native.protocol.schemaVersion !== 'bayn.jev.protocol.v46' &&
          !hasCompositeEntryProtocol(native.protocol)) ||
        manifest.schemaVersion !== 'bayn.streaming-market-snapshot.v1' ||
        manifest.feed !== 'iex' ||
        manifest.delayClass !== 'real_time_exchange_only' ||
        manifest.universeId !== currentEquityMarketProfile.universeId ||
        native.contentHash !== batchPlan.observationHash ||
        manifest.contentHash !== document.bindings.snapshotContentHash ||
        seenBatches.has(batchPlan.batchId)
      )
        return yield* fail(
          CausalProjectionFailureCode.DecisionEvidenceMismatch,
          'Causal projection request does not bind a unique v44, v45, v46, v47, v49, v50, or v52 IEX equity observation',
        )
      seenBatches.add(batchPlan.batchId)

      const observedAtMs = Date.parse(manifest.observedAt)
      const frontier = yield* source
        .advanceToBenchmarkCut(observedAtMs, manifest.streaming, Date.parse(batchResult.completedAt), onVisibleArrival)
        .pipe(
          Effect.mapError((cause) =>
            fail(
              CausalProjectionFailureCode.FrontierVerificationFailed,
              'Original arrivals do not reproduce the native worker frontier',
              cause,
            ),
          ),
        )
      const cursor = yield* source.cursor
      const reproduced = yield* Effect.fromResult(
        constructSimulatedSnapshot(cursor, source.source, {
          ...manifest,
          universe: currentEquityMarketProfile.universe,
        }),
      ).pipe(
        Effect.mapError((cause) =>
          fail(
            CausalProjectionFailureCode.NativeObservationMismatch,
            'Original arrival cut does not reproduce the native candidate snapshot',
            cause,
          ),
        ),
      )
      const expectedMaterial = yield* Effect.fromResult(
        canonicalHashV1Result(matchedObservationMaterial(native.snapshot)),
      ).pipe(
        Effect.mapError((cause) =>
          fail(CausalProjectionFailureCode.NativeObservationMismatch, 'Cannot hash native snapshot material', cause),
        ),
      )
      const actualMaterial = yield* Effect.fromResult(
        canonicalHashV1Result(matchedObservationMaterial(reproduced)),
      ).pipe(
        Effect.mapError((cause) =>
          fail(
            CausalProjectionFailureCode.NativeObservationMismatch,
            'Cannot hash reproduced snapshot material',
            cause,
          ),
        ),
      )
      if (actualMaterial !== expectedMaterial)
        return yield* fail(
          CausalProjectionFailureCode.NativeObservationMismatch,
          'Original arrival cut does not reproduce the native candidate data',
        )

      const startNanos = intradayInstantNanos(manifest.rangeStartAt)
      const endNanos = intradayInstantNanos(manifest.rangeEndAt)
      const spyQuoteEntry = observedQuoteAt(cursor.projection, benchmarkSymbol, observedAtMs)
      const spyQuote = projectIexQuote(
        spyQuoteEntry,
        manifest.observedAt,
        observedAtMs,
        manifest.rangeStartAt,
        manifest.maximumQuoteAgeMs,
      )
      const spyObservedBars = observedBarsAt(
        cursor.projection,
        benchmarkSymbol,
        startNanos,
        endNanos,
        observedAtMs,
      ).map((entry) => entry.value)
      const spyBarMetrics = computeBarReturnsBps(spyObservedBars, manifest.rangeEndAt)
      const spyFlow = yield* Effect.fromResult(
        tracker.summarize(benchmarkSymbol, observedAtMs, tradeFlowWindowsMs, manifest.maximumQuoteAgeMs),
      )

      const comparisonResult = constructSimulatedSnapshot(
        cursor,
        source.source,
        makeMomentumEntryQuery({
          protocol: native.protocol,
          calendar: manifest.calendar,
          sessionDate: manifest.sessionDate,
          observedAtMs,
          candidates: manifest.candidateSymbols ?? [],
        }),
      )

      let benchmarkStatus: BenchmarkAlignmentStatus = BenchmarkAlignmentStatus.MissingBenchmark
      let benchmarkMissingReasons: readonly BenchmarkMissingReason[] = []
      let comparatorSnapshotHash: string | null = null
      let momentumSymbol: string | null = null

      if (Result.isSuccess(comparisonResult)) {
        const comparison = comparisonResult.success
        const nativeExclusions = yield* Effect.fromResult(
          canonicalHashV1Result(manifest.candidateExclusions ?? []),
        ).pipe(
          Effect.mapError((cause) =>
            fail(CausalProjectionFailureCode.BenchmarkEligibilityConflict, 'Cannot hash native exclusions', cause),
          ),
        )
        const comparatorExclusions = yield* Effect.fromResult(
          canonicalHashV1Result(comparison.manifest.candidateExclusions ?? []),
        ).pipe(
          Effect.mapError((cause) =>
            fail(CausalProjectionFailureCode.BenchmarkEligibilityConflict, 'Cannot hash comparator exclusions', cause),
          ),
        )
        if (comparatorExclusions !== nativeExclusions)
          return yield* fail(
            CausalProjectionFailureCode.BenchmarkEligibilityConflict,
            'Benchmark query changed native candidate eligibility',
          )
        const signalResult = jevBenchmarkSignalFor(comparison, benchmarkSymbol)
        const hasEndingSpyBar = comparison.bars.some(
          (bar) =>
            bar.symbol === benchmarkSymbol && Date.parse(bar.eventAt) === Date.parse(manifest.rangeEndAt) - 60_000,
        )
        if (Result.isSuccess(signalResult) && hasEndingSpyBar) {
          const ranked = yield* Effect.fromResult(momentumControlCandidates(comparison)).pipe(
            Effect.mapError((cause) =>
              fail(
                CausalProjectionFailureCode.BenchmarkEligibilityConflict,
                'Cannot rank aligned momentum comparator candidates',
                cause,
              ),
            ),
          )
          benchmarkStatus = BenchmarkAlignmentStatus.Aligned
          comparatorSnapshotHash = comparison.manifest.contentHash
          momentumSymbol = ranked[0]?.symbol ?? null
        } else {
          const diagnosed = inspectBenchmarkMissingReasons({
            state: cursor.projection,
            observedAtMs,
            rangeStartAt: manifest.rangeStartAt,
            rangeEndAt: manifest.rangeEndAt,
            quote: spyQuote,
            completedEndingMinuteBar: hasEndingSpyBar,
          })
          benchmarkMissingReasons = diagnosed.length > 0 ? diagnosed : [BenchmarkMissingReason.SnapshotUnavailable]
        }
      } else {
        const diagnosed = inspectBenchmarkMissingReasons({
          state: cursor.projection,
          observedAtMs,
          rangeStartAt: manifest.rangeStartAt,
          rangeEndAt: manifest.rangeEndAt,
          quote: spyQuote,
          completedEndingMinuteBar: spyBarMetrics.completedEndingMinuteBar,
        })
        benchmarkMissingReasons = diagnosed.length > 0 ? diagnosed : [BenchmarkMissingReason.SnapshotUnavailable]
      }

      if (benchmarkStatus === BenchmarkAlignmentStatus.Aligned) {
        alignedBenchmarkCuts++
      } else {
        missingBenchmarkCuts++
        for (const reason of benchmarkMissingReasons) {
          missingReasonCounts[reason] = (missingReasonCounts[reason] ?? 0) + 1
        }
      }

      const sessionClass = classifyCausalSessionBucket(manifest.observedAt)
      sessionBucketCounts[sessionClass.sessionBucket] = (sessionBucketCounts[sessionClass.sessionBucket] ?? 0) + 1
      const calendarSession = isContinuousMarket(manifest.calendar)
        ? undefined
        : exchangeSessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
      const sessionOpenMs = calendarSession === undefined ? null : Date.parse(calendarSession.openAt)
      const sessionCloseMs = calendarSession === undefined ? null : Date.parse(calendarSession.closeAt)
      const minutesSinceOpen = sessionOpenMs === null ? null : normalizeZero((observedAtMs - sessionOpenMs) / 60_000)
      const minutesUntilClose = sessionCloseMs === null ? null : normalizeZero((sessionCloseMs - observedAtMs) / 60_000)
      const elapsedSessionFraction =
        sessionOpenMs !== null && sessionCloseMs !== null && sessionCloseMs > sessionOpenMs
          ? normalizeZero((observedAtMs - sessionOpenMs) / (sessionCloseMs - sessionOpenMs))
          : null

      const selectedSymbol = target.selectedSymbols[0] ?? null
      const selectedWeight = selectedSymbol === null ? 0 : (target.targetWeights[selectedSymbol] ?? 0)
      const selectedDirection = directionForWeight(selectedWeight)

      const benchmarkAligned = benchmarkStatus === BenchmarkAlignmentStatus.Aligned
      const spyWindowByMs = new Map(spyFlow.windows.map((entry) => [entry.windowMs, entry]))
      const candidateSymbols = [...(manifest.candidateSymbols ?? [])].toSorted((a, b) => a.localeCompare(b))
      const candidates = []

      for (const symbol of candidateSymbols) {
        const planEntry = batchPlan.candidates.find((entry) => entry.symbol === symbol)
        const quoteEntry = observedQuoteAt(cursor.projection, symbol, observedAtMs)
        const quote = projectIexQuote(
          quoteEntry,
          manifest.observedAt,
          observedAtMs,
          manifest.rangeStartAt,
          manifest.maximumQuoteAgeMs,
        )
        const bars = observedBarsAt(cursor.projection, symbol, startNanos, endNanos, observedAtMs).map(
          (entry) => entry.value,
        )
        const barMetrics = computeBarReturnsBps(bars, manifest.rangeEndAt)
        const flow = yield* Effect.fromResult(
          tracker.summarize(symbol, observedAtMs, tradeFlowWindowsMs, manifest.maximumQuoteAgeMs),
        )
        const residualReturn = (horizon: '1' | '5' | '15' | '30'): number | null => {
          if (!benchmarkAligned) return null
          const candidateVal = barMetrics.returnsBps[horizon]
          const benchmarkVal = spyBarMetrics.returnsBps[horizon]
          return candidateVal === null || benchmarkVal === null ? null : normalizeZero(candidateVal - benchmarkVal)
        }
        const candidateFlowWindows: ProjectedCandidateTradeFlowWindow[] = flow.windows.map((window) => {
          const spyWindow = benchmarkAligned ? spyWindowByMs.get(window.windowMs) : undefined
          return {
            ...window,
            residualQuoteMidChangeBps:
              spyWindow !== undefined && window.quoteMidChangeBps !== null && spyWindow.quoteMidChangeBps !== null
                ? normalizeZero(window.quoteMidChangeBps - spyWindow.quoteMidChangeBps)
                : null,
            residualOrderFlowImbalance:
              spyWindow !== undefined && window.orderFlowImbalance !== null && spyWindow.orderFlowImbalance !== null
                ? normalizeZero(window.orderFlowImbalance - spyWindow.orderFlowImbalance)
                : null,
          }
        })
        const weight = target.targetWeights[symbol] ?? 0
        candidates.push({
          symbol,
          planStatus: planEntry?.status ?? JevCandidatePlanStatus.Excluded,
          exclusionReason: planEntry?.status === JevCandidatePlanStatus.Excluded ? planEntry.reason : null,
          entryPlanRejection: target.entryPlanRejections[symbol] ?? null,
          selected: target.selectedSymbols.includes(symbol),
          targetWeight: normalizeZero(weight),
          direction: directionForWeight(weight),
          quote,
          completedEndingMinuteBar: barMetrics.completedEndingMinuteBar,
          observedBarCount: barMetrics.observedBarCount,
          returnsBps: barMetrics.returnsBps,
          residualReturnsBps: {
            '1': residualReturn('1'),
            '5': residualReturn('5'),
            '15': residualReturn('15'),
            '30': residualReturn('30'),
          },
          lastTrade: flow.lastTrade,
          tradeFlowByWindowMs: candidateFlowWindows,
        })
      }

      const frontierAvailableAtMs = frontier.lastArrival?.availableAtMs ?? null
      const visibleLastArrivalAtMs = cursor.lastArrival?.availableAtMs ?? null
      cuts.push({
        batchId: batchPlan.batchId,
        cycleId: batchPlan.cycleId,
        resultHash: batchResult.resultHash,
        decisionHash: document.contentHash,
        decisionFileSha256: witness.sha256,
        observationHash: batchPlan.observationHash,
        snapshotHash: manifest.contentHash,
        reproducedSnapshotHash: reproduced.manifest.contentHash,
        nativeSnapshotIncludedBenchmark: manifest.symbols.includes(benchmarkSymbol),
        session: {
          sessionDate: manifest.sessionDate,
          observedAt: manifest.observedAt,
          rangeStartAt: manifest.rangeStartAt,
          rangeEndAt: manifest.rangeEndAt,
          marketSession: sessionClass.marketSession,
          sessionBucket: sessionClass.sessionBucket,
          newYorkHour: sessionClass.newYorkHour,
          newYorkMinute: sessionClass.newYorkMinute,
          minutesSinceOpen,
          minutesUntilClose,
          elapsedSessionFraction,
        },
        frontier: {
          deliveryChronology: CausalDeliveryChronologyStatus.OriginalWorkerArrival,
          captureId: chronology.captureId,
          consumerEpoch: chronology.consumerEpoch,
          visibleConsumerSequence: cursor.processedRecords,
          visibleProjectionSequence: cursor.projection.sequence,
          visibleLastArrivalAtMs,
          frontierConsumerSequence: frontier.processedRecords,
          frontierProjectionSequence: frontier.projection.sequence,
          frontierAvailableAtMs,
          frontierAheadRecords: frontier.processedRecords - cursor.processedRecords,
          frontierAheadMs: frontierAvailableAtMs === null ? null : Math.max(0, frontierAvailableAtMs - observedAtMs),
        },
        decision: {
          decidedAt: target.decidedAt,
          batchCompletedAt: batchResult.completedAt,
          portfolioPurpose: native.portfolio.purpose,
          selectedSymbols: target.selectedSymbols,
          selectedDirection,
          targetWeights: target.targetWeights,
        },
        benchmark: {
          symbol: benchmarkSymbol,
          status: benchmarkStatus,
          missingReasons: benchmarkMissingReasons,
          comparatorSnapshotHash,
          momentumSymbol,
          quote: spyQuote,
          completedEndingMinuteBar: spyBarMetrics.completedEndingMinuteBar,
          observedBarCount: spyBarMetrics.observedBarCount,
          returnsBps: spyBarMetrics.returnsBps,
          lastTrade: spyFlow.lastTrade,
          tradeFlowByWindowMs: spyFlow.windows,
        },
        candidates,
      })
    }

    yield* source.finish.pipe(
      Effect.mapError((cause) =>
        fail(
          CausalProjectionFailureCode.FrontierVerificationFailed,
          'Original capture source tail verification failed',
          cause,
        ),
      ),
    )

    const material = {
      schemaVersion: 'bayn.jev-causal-entry-projection.v1',
      qualification: 'UNQUALIFIED',
      replayRevision: input.replayRevision,
      sourceHash,
      sourceDataSha256: input.source.dataSha256,
      sourceReceiptHash: capture.contentHash,
      deliveryChronology: chronology,
      tradeDirection: {
        rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
        causalDirectionMethod: CausalTradeDirectionMethod.CausalLeeReadyQuoteThenTick,
        quoteSizeUnits,
      },
      benchmark: {
        symbol: benchmarkSymbol,
        alignedCuts: alignedBenchmarkCuts,
        missingBenchmarkCuts,
        missingReasonCounts,
      },
      tradeFlowWindowsMs,
      sessionBucketCounts,
      cuts,
      limitations: [
        'Offline causal feature projection only; UNQUALIFIED and grants no strategy, execution, or capital authority.',
        'Raw Alpaca IEX equity trades carry no feed-supplied aggressor side; trade signs are causally inferred from prior arrived IEX quotes with causal tick-rule fallback and remain distinct from raw trade direction.',
        'IEX quote sizes are raw exchange-only provider units, not consolidated NBBO depth or executable capacity.',
        'Missing or stale SPY benchmark cuts remain explicit MISSING_BENCHMARK records with null residual metrics; late arrivals after the visible worker frontier are never admitted even when event time precedes the cut.',
      ],
    } as const
    const receiptHash = yield* Effect.fromResult(canonicalHashV1Result(material)).pipe(
      Effect.mapError((cause) =>
        fail(CausalProjectionFailureCode.InvalidInput, 'Cannot hash causal entry projection receipt', cause),
      ),
    )
    return { ...material, receiptHash }
  })

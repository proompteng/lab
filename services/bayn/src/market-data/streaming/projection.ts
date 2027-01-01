import { MarketKind } from '../../instruments'
import { equityRetainedBarMinutes, marketHistoryMinutes } from '../history'
import {
  cryptoFeatureDefinitionMaterial,
  decodeCryptoMarketFeature,
  isCryptoMarketFeature,
} from '../features/crypto-contract'
import type { NativeMarketFeature } from '../features/native-feature'
import { sameBarMarketValues } from '../intraday/bar-publication'
import { freezeEvidence, isFrozenEvidence } from '../../immutable-evidence'
import { Result, Schema } from 'effect'
import type { RawMarketEvent } from './raw-events'
import type { TechnicalMarketFeature } from '../features/technical-contract'
import {
  incorporateTechnicalRecord,
  incorporateTechnicalRecordMutable,
  type MutableTechnicalHost,
  type TechnicalInputRejection,
} from './technical-projection'
import {
  emptyWebullProjection,
  incorporateWebullRecord,
  MutableWebullProjection,
  type ObservedWebullBar,
  type WebullProjection,
} from './webull-projection'
import {
  emptyTaSignalsProjection,
  incorporateTaSignalRecord,
  MutableTaSignalsProjection,
  type TaSignalRejection,
  type TaSignalsProjection,
} from './ta-signals-projection'
import {
  emptyHftOfiProjection,
  incorporateStreamingQuote,
  incorporateStreamingTrade,
  MutableHftOfiProjection,
  type HftOfiProjection,
} from './hft-ofi-buckets'
import {
  BoundedRingBuffer,
  LIVE_ACCEPTED_DATA,
  LIVE_ACCEPTED_SILENT,
  LIVE_IGNORED_SEQ_CHANGED,
  LIVE_IGNORED_UNCHANGED,
  LIVE_REJECTED_PRIMARY_SEQ_CHANGED,
  LIVE_REJECTED_PRIMARY_UNCHANGED,
  type HistorySequence,
  type LiveIncorporationResult,
} from './ring-buffer'

import { compareIntradayInstants, intradayInstantNanos } from '../intraday/time'
import type { IntradayBar, IntradayQuote, IntradayTrade } from '../intraday/model'
import {
  decodeRollingMarketFeature,
  MarketFeatureFailure,
  MarketFeatureDefinition,
  marketFeatureClockSkewAllowanceMs,
} from '../features/contract'
import {
  decodeRawMarketRecord,
  marketSourceKind,
  RawMarketEventKind,
  utf8KafkaRecordSha256,
  type KafkaMarketRecord,
  type StreamingUniverse,
} from './raw-events'

const decodeFeatureIdentity = Schema.decodeUnknownResult(
  Schema.Struct({ material: Schema.Struct({ definitionId: Schema.NonEmptyString }) }),
)

const clockSkewAllowanceNanos = BigInt(marketFeatureClockSkewAllowanceMs) * 1_000_000n

export interface ObservedMarketValue<A> {
  readonly value: A
  readonly availableAtMs: number
  readonly sequence: number
  readonly recordHash: string
}
export interface ObservedQuoteSource {
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly availableAtMs: number
}
export interface ObservedTrade extends ObservedMarketValue<IntradayTrade> {
  readonly executionId?: string
}
export interface ObservedBar extends ObservedMarketValue<IntradayBar> {
  readonly firstPublication?: ObservedMarketValue<IntradayBar>
}
export interface ObservedFeature<A = NativeMarketFeature> extends ObservedMarketValue<A> {
  readonly topic: string
  readonly partition: number
  readonly offset: string
}
export interface StreamingProjection {
  readonly webull: WebullProjection
  readonly taSignals: TaSignalsProjection
  readonly hftOfi: HftOfiProjection
  readonly availabilityMode: 'observed' | 'simulated'
  readonly epoch: string
  readonly sequence: number
  readonly sources: ReadonlyMap<string, StreamingUniverse>
  readonly offsets: ReadonlyMap<string, string>
  /** Capture accepts valid bars even when they are too old to change the retained history. */
  readonly lastUnretainedBarSequence: number
  readonly bars: ReadonlyMap<string, readonly ObservedBar[]>
  readonly quotes: ReadonlyMap<string, ObservedMarketValue<IntradayQuote>>
  readonly trades: ReadonlyMap<string, ObservedTrade>
  readonly quoteHistory: ReadonlyMap<string, readonly ObservedMarketValue<IntradayQuote>[]>
  readonly tradeHistory: ReadonlyMap<string, readonly ObservedTrade[]>
  readonly minimumObservationMs: number
  /** Oldest minute once a symbol fills its retained window. Survives worker transfers and compact cuts. */
  readonly fullBarWindowStarts: ReadonlyMap<string, string>
  readonly minimumQuoteObservationMs: ReadonlyMap<string, number>
  readonly minimumTradeObservationMs: ReadonlyMap<string, number>
  readonly minimumBarRevisionObservationMs: ReadonlyMap<string, ReadonlyMap<string, number>>
  readonly features: ReadonlyMap<string, readonly ObservedFeature[]>
  /** The accepted feature for this disposition, including one too old for retained join history. */
  readonly featureArrival: ObservedFeature | null
  readonly technicalTopic?: string
  readonly technicalFeatures: ReadonlyMap<string, readonly ObservedFeature<TechnicalMarketFeature>[]>
  readonly technicalFeatureArrival: ObservedFeature<TechnicalMarketFeature> | null
  readonly technicalRejections: readonly TechnicalInputRejection[]
  readonly technicalRejectionsDiscardedThrough: Pick<TechnicalInputRejection, 'availableAtMs' | 'sequence'> | null
  readonly discardedRejectionsThroughMs: ReadonlyMap<string, number>
  /** Bounded per-partition hashes for identical same-eventAt redeliveries kept out of active quote/trade histories. */
  readonly duplicateRecordHashes: ReadonlyMap<
    string,
    readonly { readonly offset: string; readonly recordHash: string }[]
  >
  readonly rejections: ReadonlyMap<
    string,
    readonly {
      readonly availableAtMs: number
      readonly offset: string
      readonly reason: string
      readonly symbol?: string
    }[]
  >
}

export type LiveReadableProjection = Omit<StreamingProjection, 'quoteHistory' | 'tradeHistory'> & {
  readonly quoteHistory: ReadonlyMap<string, HistorySequence<ObservedMarketValue<IntradayQuote>>>
  readonly tradeHistory: ReadonlyMap<string, HistorySequence<ObservedTrade>>
}

export type { LiveIncorporationResult }
export const emptyStreamingProjection = (
  epoch: string,
  technicalTopic?: string,
  webullTopic?: string,
  taSignalsTopic?: string,
): StreamingProjection => ({
  webull: emptyWebullProjection(webullTopic),
  taSignals: emptyTaSignalsProjection(taSignalsTopic),
  hftOfi: emptyHftOfiProjection(),
  availabilityMode: 'observed',
  epoch,
  sequence: 0,
  sources: new Map(),
  offsets: new Map(),
  lastUnretainedBarSequence: 0,
  bars: new Map(),
  quotes: new Map(),
  trades: new Map(),
  quoteHistory: new Map(),
  tradeHistory: new Map(),
  minimumObservationMs: 0,
  fullBarWindowStarts: new Map(),
  minimumQuoteObservationMs: new Map(),
  minimumTradeObservationMs: new Map(),
  minimumBarRevisionObservationMs: new Map(),
  features: new Map(),
  featureArrival: null,
  ...(technicalTopic === undefined ? {} : { technicalTopic }),
  technicalFeatures: new Map(),
  technicalFeatureArrival: null,
  technicalRejections: [],
  technicalRejectionsDiscardedThrough: null,
  discardedRejectionsThroughMs: new Map(),
  duplicateRecordHashes: new Map(),
  rejections: new Map(),
})
export const topicPartitionKey = (topic: string, partition: number): string => `${topic}:${partition}`

export const discardedRejectionsOverlap = (
  state: Pick<LiveReadableProjection, 'discardedRejectionsThroughMs'>,
  windowStartMs: number,
  topic?: string,
): boolean => {
  for (const [key, discardedThroughMs] of state.discardedRejectionsThroughMs) {
    if ((topic === undefined || key.startsWith(`${topic}:`)) && windowStartMs <= discardedThroughMs) return true
  }
  return false
}

const compareOffsets = (a: string, b: string) => {
  if (a === b) return 0
  const left = BigInt(a)
  const right = BigInt(b)
  return left < right ? -1 : left > right ? 1 : 0
}
const sameIntradayInstant = (left: string, right: string): boolean =>
  left === right || (left.length !== right.length && compareIntradayInstants(left, right) === 0)

export const canonicalBarMinuteKey = (value: string): string => {
  if (value.length === 30 && value.charCodeAt(19) === 46 && value.charCodeAt(29) === 90) return value
  const withoutZulu = value.slice(0, -1)
  const dot = withoutZulu.lastIndexOf('.')
  if (dot === -1) return `${withoutZulu}.000000000Z`
  return `${withoutZulu.slice(0, dot)}.${withoutZulu.slice(dot + 1).padEnd(9, '0')}Z`
}

const hasFullBarWindow = (bars: readonly ObservedBar[], limit: number): boolean => {
  if (bars.length < limit) return false
  let count = 0
  let previousMinute: string | undefined
  for (const entry of bars) {
    const { eventAt } = entry.value
    if (previousMinute !== undefined && sameIntradayInstant(eventAt, previousMinute)) continue
    if (++count === limit) return true
    previousMinute = eventAt
  }
  return false
}

const advanceFloor = (floors: ReadonlyMap<string, number>, key: string, instant: number | undefined) =>
  instant !== undefined && instant > (floors.get(key) ?? -1) ? new Map(floors).set(key, instant) : floors

const discardBarRevisionFloor = (
  floors: StreamingProjection['minimumBarRevisionObservationMs'],
  symbol: string,
  minute: string | undefined,
) => {
  const prior = floors.get(symbol)
  if (minute === undefined || prior === undefined || !prior.has(minute)) return floors
  const next = new Map(floors)
  if (prior.size === 1) next.delete(symbol)
  else {
    const retained = new Map(prior)
    retained.delete(minute)
    next.set(symbol, retained)
  }
  return next
}

export const compareBarRevisions = (a: IntradayBar, b: IntradayBar): number =>
  compareIntradayInstants(a.ingestedAt, b.ingestedAt) ||
  a.sourcePartition - b.sourcePartition ||
  compareOffsets(a.sourceOffset, b.sourceOffset)
export const compareCurrentMarketRecord = (
  a: IntradayQuote | IntradayTrade,
  b: IntradayQuote | IntradayTrade,
): number =>
  compareIntradayInstants(a.eventAt, b.eventAt) ||
  a.sourcePartition - b.sourcePartition ||
  compareOffsets(a.sourceOffset, b.sourceOffset)

const sameQuoteOrTradeIdentity = (a: IntradayQuote | IntradayTrade, b: IntradayQuote | IntradayTrade): boolean =>
  a.provider === b.provider &&
  a.universeId === b.universeId &&
  a.universeSymbolHash === b.universeSymbolHash &&
  a.feed === b.feed &&
  a.marketSession === b.marketSession &&
  a.delayClass === b.delayClass &&
  a.symbol === b.symbol &&
  intradayInstantNanos(a.eventAt) === intradayInstantNanos(b.eventAt) &&
  a.schemaVersion === b.schemaVersion &&
  a.sourceTopic === b.sourceTopic

export const sameQuoteMarketValues = (a: IntradayQuote, b: IntradayQuote): boolean =>
  sameQuoteOrTradeIdentity(a, b) &&
  Object.is(a.bidPrice, b.bidPrice) &&
  Object.is(a.bidSize, b.bidSize) &&
  Object.is(a.askPrice, b.askPrice) &&
  Object.is(a.askSize, b.askSize)

export const sameTradeMarketValues = (a: IntradayTrade, b: IntradayTrade): boolean =>
  sameQuoteOrTradeIdentity(a, b) && Object.is(a.price, b.price) && Object.is(a.size, b.size)

const findMatchingSameEventTrade = (
  history: readonly ObservedTrade[] | undefined,
  trade: IntradayTrade,
  executionId: string,
): ObservedTrade | undefined => {
  if (history === undefined || history.length === 0) return undefined
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index]!
    if (!sameIntradayInstant(entry.value.eventAt, trade.eventAt)) break
    if (entry.executionId === executionId && sameTradeMarketValues(trade, entry.value)) return entry
  }
  return undefined
}

/** Copy a bounded immutable FIFO without triggering a second backing-store grow at capacity. */
const appendBoundedHistory = <A>(previous: readonly A[] | undefined, entry: A, limit: number): readonly A[] => {
  if (previous === undefined || previous.length === 0) return [entry]
  if (previous.length === limit) {
    const next = previous.slice(1)
    next.push(entry)
    return next
  }
  const next = previous.length > limit ? previous.slice(-(limit - 1)) : previous.slice()
  next.push(entry)
  return next
}

const reject = (
  state: StreamingProjection,
  record: KafkaMarketRecord,
  availableAtMs: number,
  reason: string,
  symbol?: string,
): StreamingProjection => {
  const key = topicPartitionKey(record.topic, record.partition)
  const existing = state.rejections.get(key)
  const discarded = existing !== undefined && existing.length >= 256 ? existing[existing.length - 256] : undefined
  const history = appendBoundedHistory(
    existing,
    { availableAtMs, offset: record.offset, reason, ...(symbol === undefined ? {} : { symbol }) },
    256,
  )
  let discardedRejectionsThroughMs = state.discardedRejectionsThroughMs
  if (discarded !== undefined) {
    const previousDiscarded = discardedRejectionsThroughMs.get(key)
    const nextDiscarded = Math.max(previousDiscarded ?? -1, discarded.availableAtMs)
    if (previousDiscarded === undefined || nextDiscarded !== previousDiscarded) {
      discardedRejectionsThroughMs = new Map(discardedRejectionsThroughMs).set(key, nextDiscarded)
    }
  }
  return {
    ...state,
    discardedRejectionsThroughMs,
    rejections: new Map(state.rejections).set(key, history),
  }
}

const matchesRawCoordinate = (
  entry: ObservedMarketValue<IntradayBar | IntradayQuote | IntradayTrade>,
  topic: string,
  partition: number,
  offset: string,
): boolean =>
  entry.value.sourceOffset === offset && entry.value.sourcePartition === partition && entry.value.sourceTopic === topic

const findCoordinateInValues = (
  entries: ReadonlyMap<string, ObservedMarketValue<IntradayBar | IntradayQuote | IntradayTrade>>,
  topic: string,
  partition: number,
  offset: string,
): ObservedMarketValue<IntradayBar | IntradayQuote | IntradayTrade> | undefined => {
  for (const entry of entries.values()) {
    if (matchesRawCoordinate(entry, topic, partition, offset)) return entry
  }
  return undefined
}

const findCoordinateInHistories = (
  histories: ReadonlyMap<string, readonly ObservedMarketValue<IntradayBar | IntradayQuote | IntradayTrade>[]>,
  topic: string,
  partition: number,
  offset: string,
  checkHeadFirst = false,
): ObservedMarketValue<IntradayBar | IntradayQuote | IntradayTrade> | undefined => {
  if (checkHeadFirst) {
    for (const history of histories.values()) {
      const head = history[0]
      if (head !== undefined && matchesRawCoordinate(head, topic, partition, offset)) return head
    }
    for (const history of histories.values()) {
      for (let index = 1; index < history.length; index++) {
        const entry = history[index]!
        if (matchesRawCoordinate(entry, topic, partition, offset)) return entry
      }
    }
    return undefined
  }
  for (const history of histories.values()) {
    for (let index = history.length - 1; index >= 0; index--) {
      const entry = history[index]!
      if (matchesRawCoordinate(entry, topic, partition, offset)) return entry
    }
  }
  return undefined
}

const recordDuplicateCoordinate = (state: StreamingProjection, record: KafkaMarketRecord): StreamingProjection => {
  const key = topicPartitionKey(record.topic, record.partition)
  const history = appendBoundedHistory(
    state.duplicateRecordHashes.get(key),
    { offset: record.offset, recordHash: utf8KafkaRecordSha256(record) },
    512,
  )
  return {
    ...state,
    duplicateRecordHashes: new Map(state.duplicateRecordHashes).set(key, history),
  }
}

const findDuplicateCoordinate = (
  state: StreamingProjection,
  record: KafkaMarketRecord,
): { readonly recordHash: string } | undefined => {
  const history = state.duplicateRecordHashes.get(topicPartitionKey(record.topic, record.partition))
  if (history === undefined) return undefined
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index]!
    if (entry.offset === record.offset) return entry
  }
  return undefined
}

const findRetainedCoordinate = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
): { readonly recordHash: string } | undefined => {
  const { topic, partition, offset } = record
  if (topic === universe.topics.features) {
    for (const history of previous.features.values()) {
      for (let index = 0; index < history.length; index++) {
        const entry = history[index]!
        if (entry.offset === offset && entry.partition === partition && entry.topic === topic) return entry
      }
    }
    return undefined
  }
  if (topic === universe.topics.quotes && topic !== universe.topics.bars) {
    return (
      findCoordinateInValues(previous.quotes, topic, partition, offset) ??
      findCoordinateInHistories(previous.quoteHistory, topic, partition, offset) ??
      findDuplicateCoordinate(previous, record) ??
      findCoordinateInHistories(previous.bars, topic, partition, offset, true) ??
      findCoordinateInValues(previous.trades, topic, partition, offset) ??
      findCoordinateInHistories(previous.tradeHistory, topic, partition, offset)
    )
  }
  if (topic === universe.topics.trades && topic !== universe.topics.bars) {
    return (
      findCoordinateInValues(previous.trades, topic, partition, offset) ??
      findCoordinateInHistories(previous.tradeHistory, topic, partition, offset) ??
      findDuplicateCoordinate(previous, record) ??
      findCoordinateInHistories(previous.bars, topic, partition, offset, true) ??
      findCoordinateInValues(previous.quotes, topic, partition, offset) ??
      findCoordinateInHistories(previous.quoteHistory, topic, partition, offset)
    )
  }
  return (
    findCoordinateInHistories(previous.bars, topic, partition, offset, true) ??
    findCoordinateInValues(previous.quotes, topic, partition, offset) ??
    findCoordinateInValues(previous.trades, topic, partition, offset) ??
    findCoordinateInHistories(previous.quoteHistory, topic, partition, offset) ??
    findCoordinateInHistories(previous.tradeHistory, topic, partition, offset) ??
    findDuplicateCoordinate(previous, record)
  )
}

const incorporateDecodedRecord = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
  decodedEvent?: RawMarketEvent,
  featureRecordedAtMs = availableAtMs,
  technicalRecordedAtMs = availableAtMs,
  acceptedQuote?: { quote: ObservedMarketValue<IntradayQuote> | null },
): StreamingProjection => {
  if (universe.topics.webullBars !== undefined && record.topic === universe.topics.webullBars)
    return incorporateWebullRecord(previous, record, universe, availableAtMs)
  if (universe.topics.technicalFeatures !== undefined && record.topic === universe.topics.technicalFeatures)
    return incorporateTechnicalRecord(previous, record, universe, availableAtMs, technicalRecordedAtMs)
  if (universe.topics.taSignals !== undefined && record.topic === universe.topics.taSignals)
    return incorporateTaSignalRecord(previous, record, universe, availableAtMs)
  if (
    !Number.isSafeInteger(record.partition) ||
    record.partition < 0 ||
    record.partition > 2_147_483_647 ||
    !/^(0|[1-9][0-9]*)$/.test(record.offset) ||
    !Number.isSafeInteger(availableAtMs) ||
    availableAtMs < 0 ||
    !Number.isSafeInteger(featureRecordedAtMs) ||
    featureRecordedAtMs < 0
  ) {
    return reject(previous, record, availableAtMs, 'invalid-transport-coordinate')
  }
  const parsedOffset = BigInt(record.offset)
  if (parsedOffset > 9_223_372_036_854_775_807n) {
    return reject(previous, record, availableAtMs, 'invalid-transport-coordinate')
  }
  const key = topicPartitionKey(record.topic, record.partition)
  const priorOffset = previous.offsets.get(key)
  if (priorOffset !== undefined && (record.offset === priorOffset || parsedOffset <= BigInt(priorOffset))) {
    const retained = findRetainedCoordinate(previous, record, universe)
    return retained !== undefined && retained.recordHash !== utf8KafkaRecordSha256(record)
      ? reject(previous, record, availableAtMs, 'conflicting-immutable-record')
      : previous
  }
  const sequence = previous.sequence + 1
  const state: StreamingProjection = {
    ...previous,
    sequence,
    sources:
      previous.sources.get(universe.universeId) === universe
        ? previous.sources
        : new Map(previous.sources).set(universe.universeId, universe),
    featureArrival: null,
    technicalFeatureArrival: null,
    offsets: new Map(previous.offsets).set(key, record.offset),
  }
  if (record.topic === universe.topics.features) {
    const document = Result.try({
      try: (): unknown => JSON.parse(record.value),
      catch: () => new MarketFeatureFailure({ reason: 'schema', message: 'feature is not JSON' }),
    })
    if (Result.isFailure(document)) return reject(state, record, availableAtMs, document.failure.reason)
    const identity = decodeFeatureIdentity(document.success)
    if (Result.isFailure(identity)) return reject(state, record, availableAtMs, 'schema')
    const crypto = marketSourceKind(universe) === MarketKind.Crypto
    const requiredDefinition = crypto ? cryptoFeatureDefinitionMaterial[0] : MarketFeatureDefinition.ObservedPriceWindow
    // Shared retained topics may contain other feature definitions. They provide no
    // input or authority for this strategy; the selected definition is decoded strictly.
    if (identity.success.material.definitionId !== requiredDefinition) return state
    const parsed: Result.Result<NativeMarketFeature, MarketFeatureFailure> = crypto
      ? decodeCryptoMarketFeature(document.success)
      : decodeRollingMarketFeature(document.success)
    if (Result.isFailure(parsed)) return reject(state, record, availableAtMs, parsed.failure.reason)
    const feature = parsed.success
    const material = feature.material
    if (
      (!isCryptoMarketFeature(feature) &&
        (feature.material.universeId !== universe.universeId ||
          feature.material.universeSymbolHash !== universe.universeSymbolHash)) ||
      !universe.symbols.includes(material.symbol) ||
      material.inputs.some((input) => input.sourceTopic !== universe.topics.bars) ||
      feature.computedAtMs > featureRecordedAtMs + marketFeatureClockSkewAllowanceMs ||
      (record.timestampMs !== undefined &&
        (!Number.isSafeInteger(record.timestampMs) || Math.abs(record.timestampMs - feature.computedAtMs) > 5000))
    )
      return reject(state, record, availableAtMs, 'identity-or-availability', material.symbol)
    const existing = state.features.get(material.symbol) ?? []
    if (existing.some((entry) => entry.value.featureId === feature.featureId)) return state
    const incoming: ObservedFeature = {
      value: feature,
      availableAtMs,
      sequence,
      recordHash: utf8KafkaRecordSha256(record),
      topic: record.topic,
      partition: record.partition,
      offset: record.offset,
    }
    const features = [...existing, incoming]
      .toSorted((a, b) => b.value.material.windowEndMs - a.value.material.windowEndMs || b.sequence - a.sequence)
      .slice(0, 64)
    return { ...state, featureArrival: incoming, features: new Map(state.features).set(material.symbol, features) }
  }
  const parsed = decodedEvent === undefined ? decodeRawMarketRecord(record, universe) : Result.succeed(decodedEvent)
  if (Result.isFailure(parsed)) return reject(state, record, availableAtMs, parsed.failure.reason)
  const event = parsed.success
  if (event.kind === RawMarketEventKind.Ignored) return state
  const { ingestedAt, eventAt } = event.value
  const ingestedAtNanos = intradayInstantNanos(ingestedAt)
  if (
    ingestedAtNanos > (BigInt(availableAtMs + marketFeatureClockSkewAllowanceMs) + 1n) * 1_000_000n - 1n ||
    (!(eventAt.length === ingestedAt.length && eventAt <= ingestedAt) &&
      ingestedAtNanos + clockSkewAllowanceNanos < intradayInstantNanos(eventAt))
  )
    return reject(state, record, availableAtMs, 'availability', event.value.symbol)
  switch (event.kind) {
    case RawMarketEventKind.Bar: {
      const bar = isFrozenEvidence(event.value)
        ? event.value
        : freezeEvidence(Object.isFrozen(event.value) ? event.value : { ...event.value })
      const existing = state.bars.get(bar.symbol) ?? []
      const fullWindowStart = state.fullBarWindowStarts.get(bar.symbol)
      if (fullWindowStart !== undefined && compareIntradayInstants(bar.eventAt, fullWindowStart) < 0)
        return { ...state, lastUnretainedBarSequence: sequence }
      const newest = existing[0]
      const cmpNewest = newest === undefined ? 1 : compareIntradayInstants(bar.eventAt, newest.value.eventAt)
      const newerMinute = cmpNewest > 0
      let groupStart = 0
      let current: ObservedBar | undefined
      if (cmpNewest === 0) {
        current = newest
      } else if (cmpNewest < 0) {
        // Histories are sorted descending by eventAt; binary search finds the first revision for this minute.
        let lo = 1
        let hi = existing.length
        while (lo < hi) {
          const mid = (lo + hi) >>> 1
          if (compareIntradayInstants(existing[mid]!.value.eventAt, bar.eventAt) > 0) lo = mid + 1
          else hi = mid
        }
        groupStart = lo
        if (lo < existing.length && sameIntradayInstant(existing[lo]!.value.eventAt, bar.eventAt)) {
          current = existing[lo]
        }
      }
      if (current !== undefined && compareBarRevisions(bar, current.value) <= 0) return state
      const firstPublication =
        current !== undefined && sameBarMarketValues(current.value, bar)
          ? (current.firstPublication ?? {
              value: current.value,
              availableAtMs: current.availableAtMs,
              sequence: current.sequence,
              recordHash: current.recordHash,
            })
          : undefined
      const revision: ObservedBar = {
        value: bar,
        availableAtMs,
        sequence,
        recordHash: utf8KafkaRecordSha256(record),
        ...(firstPublication === undefined ? {} : { firstPublication }),
      }
      // Updating an existing minute never increases the retained minute count; splice only its revision group.
      if (current !== undefined) {
        let groupEnd = groupStart + 1
        while (groupEnd < existing.length && sameIntradayInstant(existing[groupEnd]!.value.eventAt, bar.eventAt)) {
          groupEnd++
        }
        const groupCount = groupEnd - groupStart
        const bars = existing.slice()
        let minimumObservationMs = state.minimumObservationMs
        let minimumBarRevisionObservationMs = state.minimumBarRevisionObservationMs
        if (groupCount < 4) {
          bars.splice(groupStart, 0, revision)
        } else {
          const evictedAtMs = existing[groupStart + 2]!.availableAtMs
          minimumObservationMs = Math.max(minimumObservationMs, evictedAtMs)
          const prior = minimumBarRevisionObservationMs.get(bar.symbol)
          const minutes = advanceFloor(prior ?? new Map(), canonicalBarMinuteKey(bar.eventAt), evictedAtMs)
          if (minutes !== prior)
            minimumBarRevisionObservationMs = new Map(minimumBarRevisionObservationMs).set(bar.symbol, minutes)
          if (groupCount === 4) {
            bars[groupStart + 3] = existing[groupStart + 2]!
            bars[groupStart + 2] = existing[groupStart + 1]!
            bars[groupStart + 1] = existing[groupStart]!
            bars[groupStart] = revision
          } else {
            bars.splice(
              groupStart,
              groupCount,
              revision,
              existing[groupStart]!,
              existing[groupStart + 1]!,
              existing[groupStart + 2]!,
            )
          }
        }
        return {
          ...state,
          minimumObservationMs,
          minimumBarRevisionObservationMs,
          bars: new Map(state.bars).set(bar.symbol, bars),
        }
      }
      // A new minute added to a full window displaces the entire oldest revision group.
      const bars = newerMinute ? [revision, ...existing] : existing.slice()
      if (!newerMinute) bars.splice(groupStart, 0, revision)
      const limit = bar.feed === 'us' ? marketHistoryMinutes[MarketKind.Crypto] + 1 : equityRetainedBarMinutes
      if (fullWindowStart === undefined && !hasFullBarWindow(bars, limit))
        return { ...state, bars: new Map(state.bars).set(bar.symbol, bars) }
      if (fullWindowStart !== undefined) {
        while (bars.length > 1 && sameIntradayInstant(bars[bars.length - 1]!.value.eventAt, fullWindowStart)) bars.pop()
      }
      const oldest = canonicalBarMinuteKey(bars[bars.length - 1]!.value.eventAt)
      return {
        ...state,
        fullBarWindowStarts: new Map(state.fullBarWindowStarts).set(bar.symbol, oldest),
        minimumBarRevisionObservationMs: discardBarRevisionFloor(
          state.minimumBarRevisionObservationMs,
          bar.symbol,
          fullWindowStart,
        ),
        bars: new Map(state.bars).set(bar.symbol, bars),
      }
    }
    case RawMarketEventKind.Quote: {
      const symbol = event.value.symbol
      const current = state.quotes.get(symbol)
      if (current !== undefined && compareCurrentMarketRecord(event.value, current.value) <= 0) return state
      const duplicateValues = current !== undefined && sameQuoteMarketValues(event.value, current.value)
      if (duplicateValues && compareIntradayInstants(event.value.ingestedAt, current.value.ingestedAt) > 0) {
        return recordDuplicateCoordinate(state, record)
      }
      const entry: ObservedMarketValue<IntradayQuote> = {
        value: event.value,
        availableAtMs,
        sequence,
        recordHash: utf8KafkaRecordSha256(record),
      }
      if (acceptedQuote !== undefined) acceptedQuote.quote = entry
      const previousHistory = state.quoteHistory.get(symbol)
      const evicted =
        previousHistory !== undefined && previousHistory.length >= 512
          ? previousHistory[previousHistory.length - 512]
          : undefined
      const history = appendBoundedHistory(previousHistory, entry, 512)
      return {
        ...state,
        hftOfi: duplicateValues ? state.hftOfi : incorporateStreamingQuote(state.hftOfi, event.value, availableAtMs),
        quoteHistory: new Map(state.quoteHistory).set(symbol, history),
        minimumObservationMs: Math.max(state.minimumObservationMs, evicted?.availableAtMs ?? 0),
        minimumQuoteObservationMs: advanceFloor(state.minimumQuoteObservationMs, symbol, evicted?.availableAtMs),
        quotes: new Map(state.quotes).set(symbol, entry),
      }
    }
    case RawMarketEventKind.Trade: {
      const symbol = event.value.symbol
      const current = state.trades.get(symbol)
      if (current !== undefined && compareCurrentMarketRecord(event.value, current.value) <= 0) return state
      const previousHistory = state.tradeHistory.get(symbol)
      const matchedDuplicate =
        event.executionId === undefined
          ? undefined
          : findMatchingSameEventTrade(previousHistory, event.value, event.executionId)
      const duplicateValues = matchedDuplicate !== undefined
      if (
        matchedDuplicate !== undefined &&
        compareIntradayInstants(event.value.ingestedAt, matchedDuplicate.value.ingestedAt) > 0
      ) {
        return recordDuplicateCoordinate(state, record)
      }
      const entry: ObservedTrade = {
        value: event.value,
        availableAtMs,
        sequence,
        recordHash: utf8KafkaRecordSha256(record),
        ...(event.executionId === undefined ? {} : { executionId: event.executionId }),
      }
      const evicted =
        previousHistory !== undefined && previousHistory.length >= 512
          ? previousHistory[previousHistory.length - 512]
          : undefined
      const history = appendBoundedHistory(previousHistory, entry, 512)
      return {
        ...state,
        hftOfi: duplicateValues ? state.hftOfi : incorporateStreamingTrade(state.hftOfi, event.value, availableAtMs),
        tradeHistory: new Map(state.tradeHistory).set(symbol, history),
        minimumObservationMs: Math.max(state.minimumObservationMs, evicted?.availableAtMs ?? 0),
        minimumTradeObservationMs: advanceFloor(state.minimumTradeObservationMs, symbol, evicted?.availableAtMs),
        trades: new Map(state.trades).set(symbol, entry),
      }
    }
  }
}

export const incorporateMarketRecord = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
): StreamingProjection => incorporateDecodedRecord(previous, record, universe, availableAtMs)

/** Research can model earlier feature arrivals while retaining the real production timestamp. */
export const incorporateSimulatedMarketRecord = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
  featureRecordedAtMs = availableAtMs,
  technicalRecordedAtMs = availableAtMs,
): StreamingProjection =>
  incorporateDecodedRecord(
    previous.availabilityMode === 'simulated' ? previous : { ...previous, availabilityMode: 'simulated' },
    record,
    universe,
    availableAtMs,
    undefined,
    featureRecordedAtMs,
    technicalRecordedAtMs,
  )

/** Expose the single accepted quote entry from the reducer without enlarging StreamingProjection. */
export const incorporateSimulatedMarketRecordWithQuote = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
  featureRecordedAtMs = availableAtMs,
  technicalRecordedAtMs = availableAtMs,
): {
  readonly projection: StreamingProjection
  readonly acceptedQuote: ObservedMarketValue<IntradayQuote> | null
} => {
  const accepted: { quote: ObservedMarketValue<IntradayQuote> | null } = { quote: null }
  const projection = incorporateDecodedRecord(
    previous.availabilityMode === 'simulated' ? previous : { ...previous, availabilityMode: 'simulated' },
    record,
    universe,
    availableAtMs,
    undefined,
    featureRecordedAtMs,
    technicalRecordedAtMs,
    accepted,
  )
  return { projection, acceptedQuote: accepted.quote }
}

/** Recorded-decision replay passes decoded archived rows through the same reducer without re-encoding binary64 values. */
export const incorporateRecordedMarketValue = (
  previous: StreamingProjection,
  value: IntradayBar | IntradayQuote | IntradayTrade,
  universe: StreamingUniverse,
  availableAtMs: number,
): StreamingProjection => {
  const event: RawMarketEvent =
    'open' in value
      ? { kind: RawMarketEventKind.Bar, value }
      : 'bidPrice' in value
        ? { kind: RawMarketEventKind.Quote, value }
        : { kind: RawMarketEventKind.Trade, value }
  return incorporateDecodedRecord(
    previous,
    {
      topic: value.sourceTopic,
      partition: value.sourcePartition,
      offset: value.sourceOffset,
      value: JSON.stringify(value),
    },
    universe,
    availableAtMs,
    event,
  )
}

/** Choose the winning revision that had arrived at the observation, preserving earlier cuts across corrections. */
export const observedQuoteAt = (
  state: Pick<LiveReadableProjection, 'quoteHistory'>,
  symbol: string,
  observedAtMs: number,
  source: ObservedQuoteSource | null = null,
) =>
  state.quoteHistory
    .get(symbol)
    ?.findLast(
      (entry) =>
        entry.availableAtMs <= observedAtMs &&
        (source === null ||
          (entry.availableAtMs === source.availableAtMs &&
            entry.value.sourceTopic === source.topic &&
            entry.value.sourcePartition === source.partition &&
            entry.value.sourceOffset === source.offset)),
    )

export const observedBarsAt = (
  state: Pick<LiveReadableProjection, 'bars'>,
  symbol: string,
  startNanos: bigint,
  endNanos: bigint,
  observedAtMs: number,
): readonly ObservedBar[] => {
  const selected = new Map<bigint, ObservedBar>()
  for (const entry of state.bars.get(symbol) ?? []) {
    if (entry.availableAtMs > observedAtMs) continue
    const minute = intradayInstantNanos(entry.value.eventAt)
    if (minute < startNanos || minute >= endNanos) continue
    const prior = selected.get(minute)
    if (prior === undefined || compareBarRevisions(entry.value, prior.value) > 0) selected.set(minute, entry)
  }
  return [...selected.values()].toSorted((a, b) => compareIntradayInstants(a.value.eventAt, b.value.eventAt))
}

interface PrimaryRejection {
  readonly availableAtMs: number
  readonly offset: string
  readonly reason: string
  readonly symbol?: string
}

interface DuplicateRecordHash {
  readonly offset: string
  readonly recordHash: string
}

const MAX_INT64_OFFSET_TEXT = '9223372036854775807'
const emptyDuplicateRecordHashesMap: ReadonlyMap<string, readonly DuplicateRecordHash[]> = new Map()
const emptyPrimaryRejectionsMap: ReadonlyMap<string, readonly PrimaryRejection[]> = new Map()

const isCanonicalInt64Offset = (value: string): boolean => {
  const length = value.length
  if (length === 0 || length > 19) return false
  if (length > 1 && value.charCodeAt(0) === 48) return false
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return length < 19 || value <= MAX_INT64_OFFSET_TEXT
}

const compareCanonicalInt64Offsets = (left: string, right: string): number => {
  if (left === right) return 0
  if (left.length !== right.length) return left.length - right.length
  return left < right ? -1 : 1
}

const findMatchingSameEventTradeInRing = (
  history: BoundedRingBuffer<ObservedTrade> | undefined,
  trade: IntradayTrade,
  executionId: string,
): ObservedTrade | undefined => {
  if (history === undefined || history.length === 0) return undefined
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history.at(index)!
    if (!sameIntradayInstant(entry.value.eventAt, trade.eventAt)) break
    if (entry.executionId === executionId && sameTradeMarketValues(trade, entry.value)) return entry
  }
  return undefined
}

const findCoordinateInRingHistories = <A extends IntradayQuote | IntradayTrade>(
  histories: ReadonlyMap<string, BoundedRingBuffer<ObservedMarketValue<A>>>,
  topic: string,
  partition: number,
  offset: string,
): ObservedMarketValue<A> | undefined => {
  for (const ring of histories.values()) {
    const match = ring.findLast((entry) => matchesRawCoordinate(entry, topic, partition, offset))
    if (match !== undefined) return match
  }
  return undefined
}

/**
 * Single-owner mutable live streaming projection used exclusively inside `makeKafkaMarketProjection`.
 * Eliminates per-record Map cloning and O(512) history shifts while preserving:
 * - True Copy-on-Write isolation for `snapshot()` (`read` / `readForLiquidation`),
 * - Zero-clone transient `readView()` for `readCompact`, `hasEntryFeature`, `inspectPricingQuote`, and 30s reports,
 * - Bit-exact parity with pure `incorporateMarketRecord`.
 */
export class LiveStreamingProjection {
  readonly availabilityMode = 'observed' as const
  readonly epoch: string
  sequence = 0
  lastUnretainedBarSequence = 0
  minimumObservationMs = 0
  featureArrival: ObservedFeature | null = null
  technicalTopic: string | undefined
  technicalFeatureArrival: ObservedFeature<TechnicalMarketFeature> | null = null
  technicalRejectionsDiscardedThrough: Pick<TechnicalInputRejection, 'availableAtMs' | 'sequence'> | null = null

  private sources = new Map<string, StreamingUniverse>()
  private offsets = new Map<string, string>()
  private bars = new Map<string, readonly ObservedBar[]>()
  private quotes = new Map<string, ObservedMarketValue<IntradayQuote>>()
  private trades = new Map<string, ObservedTrade>()
  private readonly quoteHistory = new Map<string, BoundedRingBuffer<ObservedMarketValue<IntradayQuote>>>()
  private readonly tradeHistory = new Map<string, BoundedRingBuffer<ObservedTrade>>()
  private fullBarWindowStarts = new Map<string, string>()
  private minimumQuoteObservationMs = new Map<string, number>()
  private minimumTradeObservationMs = new Map<string, number>()
  private minimumBarRevisionObservationMs = new Map<string, Map<string, number>>()
  private features = new Map<string, readonly ObservedFeature[]>()
  private technicalFeatures = new Map<string, readonly ObservedFeature<TechnicalMarketFeature>[]>()
  private readonly technicalRejections = new BoundedRingBuffer<TechnicalInputRejection>(256)
  private discardedRejectionsThroughMs = new Map<string, number>()
  private readonly duplicateRecordHashes = new Map<string, BoundedRingBuffer<DuplicateRecordHash>>()
  private readonly rejections = new Map<string, BoundedRingBuffer<PrimaryRejection>>()
  private readonly hftOfi = new MutableHftOfiProjection()
  private readonly webull: MutableWebullProjection
  private readonly taSignals: MutableTaSignalsProjection

  // Copy-on-Write flags: flipped true ONLY when `snapshot()` exposes an internal Map.
  private sourcesShared = false
  private offsetsShared = false
  private barsShared = false
  private quotesShared = false
  private tradesShared = false
  private fullBarWindowStartsShared = false
  private minimumQuoteObservationMsShared = false
  private minimumTradeObservationMsShared = false
  private minimumBarRevisionObservationMsShared = false
  private readonly ownedBarRevisionFloorSymbols = new Set<string>()
  private featuresShared = false
  private technicalFeaturesShared = false
  private discardedRejectionsThroughMsShared = false

  private materializedRejectionsCache: ReadonlyMap<string, readonly PrimaryRejection[]> | undefined
  private snapshotCache: StreamingProjection | undefined

  private readonly technicalHost: MutableTechnicalHost

  constructor(epoch: string, technicalTopic?: string, webullTopic?: string, taSignalsTopic?: string) {
    this.epoch = epoch
    this.technicalTopic = technicalTopic
    this.webull = new MutableWebullProjection(webullTopic)
    this.taSignals = new MutableTaSignalsProjection(taSignalsTopic)
    this.technicalHost = {
      getSequence: () => this.sequence,
      getOffset: (key) => this.offsets.get(key),
      advanceSequenceAndOffset: (key, offset, universe) => this.advanceSequenceAndOffset(key, offset, universe),
      setTechnicalTopic: (topic) => {
        this.snapshotCache = undefined
        this.technicalTopic = topic
      },
      getTechnicalFeatures: (symbol) => this.technicalFeatures.get(symbol),
      setTechnicalFeatures: (symbol, features) => {
        this.snapshotCache = undefined
        if (this.technicalFeaturesShared) {
          this.technicalFeatures = new Map(this.technicalFeatures)
          this.technicalFeaturesShared = false
        }
        this.technicalFeatures.set(symbol, features)
      },
      allTechnicalFeatureValues: () => this.technicalFeatures.values(),
      setTechnicalFeatureArrival: (arrival) => {
        this.snapshotCache = undefined
        this.technicalFeatureArrival = arrival
      },
      appendTechnicalRejection: (rejection, compareObs) => {
        this.snapshotCache = undefined
        const discarded = this.technicalRejections.push(rejection)
        if (
          discarded !== undefined &&
          (this.technicalRejectionsDiscardedThrough === null ||
            compareObs(discarded, this.technicalRejectionsDiscardedThrough) > 0)
        ) {
          this.technicalRejectionsDiscardedThrough = {
            availableAtMs: discarded.availableAtMs,
            sequence: discarded.sequence,
          }
        }
      },
    }
  }

  get offsetsMap(): ReadonlyMap<string, string> {
    return this.offsets
  }

  get sourcesMap(): ReadonlyMap<string, StreamingUniverse> {
    return this.sources
  }

  get rejectedPartitionCount(): number {
    return this.rejections.size
  }

  lastTechnicalRejection(): TechnicalInputRejection | undefined {
    return this.technicalRejections.last()
  }

  lastWebullRejection() {
    return this.webull.lastRejection()
  }

  lastWebullMqttRejection() {
    return this.webull.lastMqttRejection()
  }

  lastTaSignalRejection(): TaSignalRejection | undefined {
    return this.taSignals.lastRejection()
  }

  webullBarsView(): ReadonlyMap<string, readonly ObservedWebullBar[]> {
    return this.webull.barsView()
  }

  private advanceSequenceAndOffset(key: string, offset: string, universe: StreamingUniverse): number {
    this.snapshotCache = undefined
    const sequence = ++this.sequence
    if (this.sources.get(universe.universeId) !== universe) {
      if (this.sourcesShared) {
        this.sources = new Map(this.sources)
        this.sourcesShared = false
      }
      this.sources.set(universe.universeId, universe)
    }
    this.featureArrival = null
    this.technicalFeatureArrival = null
    if (this.offsetsShared) {
      this.offsets = new Map(this.offsets)
      this.offsetsShared = false
    }
    this.offsets.set(key, offset)
    return sequence
  }

  private rejectPrimary(
    record: KafkaMarketRecord,
    availableAtMs: number,
    reason: string,
    sequenceChanged: boolean,
    symbol?: string,
  ): LiveIncorporationResult {
    this.snapshotCache = undefined
    this.materializedRejectionsCache = undefined
    const key = topicPartitionKey(record.topic, record.partition)
    let ring = this.rejections.get(key)
    if (ring === undefined) {
      ring = new BoundedRingBuffer<PrimaryRejection>(256)
      this.rejections.set(key, ring)
    }
    const discarded = ring.push({
      availableAtMs,
      offset: record.offset,
      reason,
      ...(symbol === undefined ? {} : { symbol }),
    })
    if (discarded !== undefined) {
      const previousDiscarded = this.discardedRejectionsThroughMs.get(key)
      const nextDiscarded = Math.max(previousDiscarded ?? -1, discarded.availableAtMs)
      if (previousDiscarded === undefined || nextDiscarded !== previousDiscarded) {
        if (this.discardedRejectionsThroughMsShared) {
          this.discardedRejectionsThroughMs = new Map(this.discardedRejectionsThroughMs)
          this.discardedRejectionsThroughMsShared = false
        }
        this.discardedRejectionsThroughMs.set(key, nextDiscarded)
      }
    }
    return sequenceChanged ? LIVE_REJECTED_PRIMARY_SEQ_CHANGED : LIVE_REJECTED_PRIMARY_UNCHANGED
  }

  private recordDuplicateCoordinate(record: KafkaMarketRecord): void {
    this.snapshotCache = undefined
    const key = topicPartitionKey(record.topic, record.partition)
    let ring = this.duplicateRecordHashes.get(key)
    if (ring === undefined) {
      ring = new BoundedRingBuffer<DuplicateRecordHash>(512)
      this.duplicateRecordHashes.set(key, ring)
    }
    ring.push({ offset: record.offset, recordHash: utf8KafkaRecordSha256(record) })
  }

  private findDuplicateCoordinate(record: KafkaMarketRecord): DuplicateRecordHash | undefined {
    const ring = this.duplicateRecordHashes.get(topicPartitionKey(record.topic, record.partition))
    return ring?.findLast((entry) => entry.offset === record.offset)
  }

  private findRetainedCoordinate(
    record: KafkaMarketRecord,
    universe: StreamingUniverse,
  ): { readonly recordHash: string } | undefined {
    const { topic, partition, offset } = record
    if (topic === universe.topics.features) {
      for (const history of this.features.values()) {
        for (let index = 0; index < history.length; index++) {
          const entry = history[index]!
          if (entry.offset === offset && entry.partition === partition && entry.topic === topic) return entry
        }
      }
      return undefined
    }
    if (topic === universe.topics.quotes && topic !== universe.topics.bars) {
      return (
        findCoordinateInValues(this.quotes, topic, partition, offset) ??
        findCoordinateInRingHistories(this.quoteHistory, topic, partition, offset) ??
        this.findDuplicateCoordinate(record) ??
        findCoordinateInHistories(this.bars, topic, partition, offset, true) ??
        findCoordinateInValues(this.trades, topic, partition, offset) ??
        findCoordinateInRingHistories(this.tradeHistory, topic, partition, offset)
      )
    }
    if (topic === universe.topics.trades && topic !== universe.topics.bars) {
      return (
        findCoordinateInValues(this.trades, topic, partition, offset) ??
        findCoordinateInRingHistories(this.tradeHistory, topic, partition, offset) ??
        this.findDuplicateCoordinate(record) ??
        findCoordinateInHistories(this.bars, topic, partition, offset, true) ??
        findCoordinateInValues(this.quotes, topic, partition, offset) ??
        findCoordinateInRingHistories(this.quoteHistory, topic, partition, offset)
      )
    }
    return (
      findCoordinateInHistories(this.bars, topic, partition, offset, true) ??
      findCoordinateInValues(this.quotes, topic, partition, offset) ??
      findCoordinateInValues(this.trades, topic, partition, offset) ??
      findCoordinateInRingHistories(this.quoteHistory, topic, partition, offset) ??
      findCoordinateInRingHistories(this.tradeHistory, topic, partition, offset) ??
      this.findDuplicateCoordinate(record)
    )
  }

  private advanceBarRevisionFloor(symbol: string, minuteKey: string, evictedAtMs: number): void {
    const prior = this.minimumBarRevisionObservationMs.get(symbol)
    if (evictedAtMs <= (prior?.get(minuteKey) ?? -1)) return
    if (this.minimumBarRevisionObservationMsShared) {
      this.minimumBarRevisionObservationMs = new Map(this.minimumBarRevisionObservationMs)
      this.minimumBarRevisionObservationMsShared = false
    }
    let inner = prior
    if (inner === undefined || !this.ownedBarRevisionFloorSymbols.has(symbol)) {
      inner = new Map(prior)
      this.minimumBarRevisionObservationMs.set(symbol, inner)
      this.ownedBarRevisionFloorSymbols.add(symbol)
    }
    inner.set(minuteKey, evictedAtMs)
  }

  private discardBarRevisionFloor(symbol: string, minute: string | undefined): void {
    const prior = this.minimumBarRevisionObservationMs.get(symbol)
    if (minute === undefined || prior === undefined || !prior.has(minute)) return
    if (this.minimumBarRevisionObservationMsShared) {
      this.minimumBarRevisionObservationMs = new Map(this.minimumBarRevisionObservationMs)
      this.minimumBarRevisionObservationMsShared = false
    }
    if (prior.size === 1) {
      this.minimumBarRevisionObservationMs.delete(symbol)
      this.ownedBarRevisionFloorSymbols.delete(symbol)
      return
    }
    let inner = prior
    if (!this.ownedBarRevisionFloorSymbols.has(symbol)) {
      inner = new Map(prior)
      this.minimumBarRevisionObservationMs.set(symbol, inner)
      this.ownedBarRevisionFloorSymbols.add(symbol)
    }
    inner.delete(minute)
  }

  private getMaterializedRejections(): ReadonlyMap<string, readonly PrimaryRejection[]> {
    if (this.rejections.size === 0) return emptyPrimaryRejectionsMap
    if (this.materializedRejectionsCache !== undefined) return this.materializedRejectionsCache
    const out = new Map<string, readonly PrimaryRejection[]>()
    for (const [key, ring] of this.rejections) {
      out.set(key, ring.toArray())
    }
    this.materializedRejectionsCache = out
    return out
  }

  incorporate(record: KafkaMarketRecord, universe: StreamingUniverse, availableAtMs: number): LiveIncorporationResult {
    if (universe.topics.webullBars !== undefined && record.topic === universe.topics.webullBars) {
      const result = this.webull.incorporate(this.technicalHost, record, universe, availableAtMs)
      if (result !== LIVE_IGNORED_UNCHANGED) this.snapshotCache = undefined
      return result
    }
    if (universe.topics.technicalFeatures !== undefined && record.topic === universe.topics.technicalFeatures) {
      const result = incorporateTechnicalRecordMutable(
        this.technicalHost,
        record,
        universe,
        availableAtMs,
        availableAtMs,
      )
      if (result !== LIVE_IGNORED_UNCHANGED) this.snapshotCache = undefined
      return result
    }
    if (universe.topics.taSignals !== undefined && record.topic === universe.topics.taSignals) {
      const result = this.taSignals.incorporate(this.technicalHost, record, universe, availableAtMs)
      if (result !== LIVE_IGNORED_UNCHANGED) this.snapshotCache = undefined
      return result
    }

    if (
      !Number.isSafeInteger(record.partition) ||
      record.partition < 0 ||
      record.partition > 2_147_483_647 ||
      !isCanonicalInt64Offset(record.offset) ||
      !Number.isSafeInteger(availableAtMs) ||
      availableAtMs < 0
    ) {
      return this.rejectPrimary(record, availableAtMs, 'invalid-transport-coordinate', false)
    }
    const key = topicPartitionKey(record.topic, record.partition)
    const priorOffset = this.offsets.get(key)
    if (priorOffset !== undefined) {
      const notAdvancing =
        record.offset === priorOffset ||
        (isCanonicalInt64Offset(priorOffset)
          ? compareCanonicalInt64Offsets(record.offset, priorOffset) <= 0
          : BigInt(record.offset) <= BigInt(priorOffset))
      if (notAdvancing) {
        const retained = this.findRetainedCoordinate(record, universe)
        return retained !== undefined && retained.recordHash !== utf8KafkaRecordSha256(record)
          ? this.rejectPrimary(record, availableAtMs, 'conflicting-immutable-record', false)
          : LIVE_IGNORED_UNCHANGED
      }
    }

    const sequence = this.advanceSequenceAndOffset(key, record.offset, universe)

    if (record.topic === universe.topics.features) {
      const document = Result.try({
        try: (): unknown => JSON.parse(record.value),
        catch: () => new MarketFeatureFailure({ reason: 'schema', message: 'feature is not JSON' }),
      })
      if (Result.isFailure(document)) return this.rejectPrimary(record, availableAtMs, document.failure.reason, true)
      const identity = decodeFeatureIdentity(document.success)
      if (Result.isFailure(identity)) return this.rejectPrimary(record, availableAtMs, 'schema', true)
      const crypto = marketSourceKind(universe) === MarketKind.Crypto
      const requiredDefinition = crypto
        ? cryptoFeatureDefinitionMaterial[0]
        : MarketFeatureDefinition.ObservedPriceWindow
      if (identity.success.material.definitionId !== requiredDefinition) return LIVE_IGNORED_SEQ_CHANGED
      const parsed: Result.Result<NativeMarketFeature, MarketFeatureFailure> = crypto
        ? decodeCryptoMarketFeature(document.success)
        : decodeRollingMarketFeature(document.success)
      if (Result.isFailure(parsed)) return this.rejectPrimary(record, availableAtMs, parsed.failure.reason, true)
      const feature = parsed.success
      const material = feature.material
      if (
        (!isCryptoMarketFeature(feature) &&
          (feature.material.universeId !== universe.universeId ||
            feature.material.universeSymbolHash !== universe.universeSymbolHash)) ||
        !universe.symbols.includes(material.symbol) ||
        material.inputs.some((input) => input.sourceTopic !== universe.topics.bars) ||
        feature.computedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs ||
        (record.timestampMs !== undefined &&
          (!Number.isSafeInteger(record.timestampMs) || Math.abs(record.timestampMs - feature.computedAtMs) > 5000))
      )
        return this.rejectPrimary(record, availableAtMs, 'identity-or-availability', true, material.symbol)
      const existing = this.features.get(material.symbol) ?? []
      if (existing.some((entry) => entry.value.featureId === feature.featureId)) return LIVE_IGNORED_SEQ_CHANGED
      const incoming: ObservedFeature = {
        value: feature,
        availableAtMs,
        sequence,
        recordHash: utf8KafkaRecordSha256(record),
        topic: record.topic,
        partition: record.partition,
        offset: record.offset,
      }
      const nextFeatures = [...existing, incoming]
        .toSorted((a, b) => b.value.material.windowEndMs - a.value.material.windowEndMs || b.sequence - a.sequence)
        .slice(0, 64)
      if (this.featuresShared) {
        this.features = new Map(this.features)
        this.featuresShared = false
      }
      this.featureArrival = incoming
      this.features.set(material.symbol, nextFeatures)
      return LIVE_ACCEPTED_DATA
    }

    const parsed = decodeRawMarketRecord(record, universe)
    if (Result.isFailure(parsed)) return this.rejectPrimary(record, availableAtMs, parsed.failure.reason, true)
    const event = parsed.success
    if (event.kind === RawMarketEventKind.Ignored) return LIVE_IGNORED_SEQ_CHANGED
    const { ingestedAt, eventAt } = event.value
    const ingestedAtNanos = intradayInstantNanos(ingestedAt)
    if (
      ingestedAtNanos > (BigInt(availableAtMs + marketFeatureClockSkewAllowanceMs) + 1n) * 1_000_000n - 1n ||
      (!(eventAt.length === ingestedAt.length && eventAt <= ingestedAt) &&
        ingestedAtNanos + clockSkewAllowanceNanos < intradayInstantNanos(eventAt))
    )
      return this.rejectPrimary(record, availableAtMs, 'availability', true, event.value.symbol)

    switch (event.kind) {
      case RawMarketEventKind.Bar: {
        const bar = isFrozenEvidence(event.value)
          ? event.value
          : freezeEvidence(Object.isFrozen(event.value) ? event.value : { ...event.value })
        const existing = this.bars.get(bar.symbol) ?? []
        const fullWindowStart = this.fullBarWindowStarts.get(bar.symbol)
        if (fullWindowStart !== undefined && compareIntradayInstants(bar.eventAt, fullWindowStart) < 0) {
          this.lastUnretainedBarSequence = sequence
          return LIVE_ACCEPTED_SILENT
        }
        const newest = existing[0]
        const cmpNewest = newest === undefined ? 1 : compareIntradayInstants(bar.eventAt, newest.value.eventAt)
        const newerMinute = cmpNewest > 0
        let groupStart = 0
        let current: ObservedBar | undefined
        if (cmpNewest === 0) {
          current = newest
        } else if (cmpNewest < 0) {
          let lo = 1
          let hi = existing.length
          while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (compareIntradayInstants(existing[mid]!.value.eventAt, bar.eventAt) > 0) lo = mid + 1
            else hi = mid
          }
          groupStart = lo
          if (lo < existing.length && sameIntradayInstant(existing[lo]!.value.eventAt, bar.eventAt)) {
            current = existing[lo]
          }
        }
        if (current !== undefined && compareBarRevisions(bar, current.value) <= 0) return LIVE_IGNORED_SEQ_CHANGED
        const firstPublication =
          current !== undefined && sameBarMarketValues(current.value, bar)
            ? (current.firstPublication ?? {
                value: current.value,
                availableAtMs: current.availableAtMs,
                sequence: current.sequence,
                recordHash: current.recordHash,
              })
            : undefined
        const revision: ObservedBar = {
          value: bar,
          availableAtMs,
          sequence,
          recordHash: utf8KafkaRecordSha256(record),
          ...(firstPublication === undefined ? {} : { firstPublication }),
        }
        if (current !== undefined) {
          let groupEnd = groupStart + 1
          while (groupEnd < existing.length && sameIntradayInstant(existing[groupEnd]!.value.eventAt, bar.eventAt)) {
            groupEnd++
          }
          const groupCount = groupEnd - groupStart
          const nextBars = existing.slice()
          if (groupCount < 4) {
            nextBars.splice(groupStart, 0, revision)
          } else {
            const evictedAtMs = existing[groupStart + 2]!.availableAtMs
            if (evictedAtMs > this.minimumObservationMs) this.minimumObservationMs = evictedAtMs
            this.advanceBarRevisionFloor(bar.symbol, canonicalBarMinuteKey(bar.eventAt), evictedAtMs)
            if (groupCount === 4) {
              nextBars[groupStart + 3] = existing[groupStart + 2]!
              nextBars[groupStart + 2] = existing[groupStart + 1]!
              nextBars[groupStart + 1] = existing[groupStart]!
              nextBars[groupStart] = revision
            } else {
              nextBars.splice(
                groupStart,
                groupCount,
                revision,
                existing[groupStart]!,
                existing[groupStart + 1]!,
                existing[groupStart + 2]!,
              )
            }
          }
          if (this.barsShared) {
            this.bars = new Map(this.bars)
            this.barsShared = false
          }
          this.bars.set(bar.symbol, nextBars)
          return LIVE_ACCEPTED_DATA
        }
        const nextBars = newerMinute ? [revision, ...existing] : existing.slice()
        if (!newerMinute) nextBars.splice(groupStart, 0, revision)
        const limit = bar.feed === 'us' ? marketHistoryMinutes[MarketKind.Crypto] + 1 : equityRetainedBarMinutes
        if (fullWindowStart === undefined && !hasFullBarWindow(nextBars, limit)) {
          if (this.barsShared) {
            this.bars = new Map(this.bars)
            this.barsShared = false
          }
          this.bars.set(bar.symbol, nextBars)
          return LIVE_ACCEPTED_DATA
        }
        if (fullWindowStart !== undefined) {
          while (
            nextBars.length > 1 &&
            sameIntradayInstant(nextBars[nextBars.length - 1]!.value.eventAt, fullWindowStart)
          )
            nextBars.pop()
        }
        const oldest = canonicalBarMinuteKey(nextBars[nextBars.length - 1]!.value.eventAt)
        if (this.fullBarWindowStartsShared) {
          this.fullBarWindowStarts = new Map(this.fullBarWindowStarts)
          this.fullBarWindowStartsShared = false
        }
        this.fullBarWindowStarts.set(bar.symbol, oldest)
        this.discardBarRevisionFloor(bar.symbol, fullWindowStart)
        if (this.barsShared) {
          this.bars = new Map(this.bars)
          this.barsShared = false
        }
        this.bars.set(bar.symbol, nextBars)
        return LIVE_ACCEPTED_DATA
      }
      case RawMarketEventKind.Quote: {
        const symbol = event.value.symbol
        const current = this.quotes.get(symbol)
        if (current !== undefined && compareCurrentMarketRecord(event.value, current.value) <= 0)
          return LIVE_IGNORED_SEQ_CHANGED
        const duplicateValues = current !== undefined && sameQuoteMarketValues(event.value, current.value)
        if (duplicateValues && compareIntradayInstants(event.value.ingestedAt, current.value.ingestedAt) > 0) {
          this.recordDuplicateCoordinate(record)
          return LIVE_IGNORED_SEQ_CHANGED
        }
        const entry: ObservedMarketValue<IntradayQuote> = {
          value: event.value,
          availableAtMs,
          sequence,
          recordHash: utf8KafkaRecordSha256(record),
        }
        let ring = this.quoteHistory.get(symbol)
        if (ring === undefined) {
          ring = new BoundedRingBuffer<ObservedMarketValue<IntradayQuote>>(512)
          this.quoteHistory.set(symbol, ring)
        }
        const evicted = ring.push(entry)
        if (!duplicateValues) {
          this.hftOfi.incorporateStreamingQuote(event.value, availableAtMs, true, ingestedAtNanos)
        }
        if (evicted !== undefined) {
          if (evicted.availableAtMs > this.minimumObservationMs) this.minimumObservationMs = evicted.availableAtMs
          if (evicted.availableAtMs > (this.minimumQuoteObservationMs.get(symbol) ?? -1)) {
            if (this.minimumQuoteObservationMsShared) {
              this.minimumQuoteObservationMs = new Map(this.minimumQuoteObservationMs)
              this.minimumQuoteObservationMsShared = false
            }
            this.minimumQuoteObservationMs.set(symbol, evicted.availableAtMs)
          }
        }
        if (this.quotesShared) {
          this.quotes = new Map(this.quotes)
          this.quotesShared = false
        }
        this.quotes.set(symbol, entry)
        return LIVE_ACCEPTED_DATA
      }
      case RawMarketEventKind.Trade: {
        const symbol = event.value.symbol
        const current = this.trades.get(symbol)
        if (current !== undefined && compareCurrentMarketRecord(event.value, current.value) <= 0)
          return LIVE_IGNORED_SEQ_CHANGED
        const previousHistory = this.tradeHistory.get(symbol)
        const matchedDuplicate =
          event.executionId === undefined
            ? undefined
            : findMatchingSameEventTradeInRing(previousHistory, event.value, event.executionId)
        const duplicateValues = matchedDuplicate !== undefined
        if (
          matchedDuplicate !== undefined &&
          compareIntradayInstants(event.value.ingestedAt, matchedDuplicate.value.ingestedAt) > 0
        ) {
          this.recordDuplicateCoordinate(record)
          return LIVE_IGNORED_SEQ_CHANGED
        }
        const entry: ObservedTrade = {
          value: event.value,
          availableAtMs,
          sequence,
          recordHash: utf8KafkaRecordSha256(record),
          ...(event.executionId === undefined ? {} : { executionId: event.executionId }),
        }
        let ring = previousHistory
        if (ring === undefined) {
          ring = new BoundedRingBuffer<ObservedTrade>(512)
          this.tradeHistory.set(symbol, ring)
        }
        const evicted = ring.push(entry)
        if (!duplicateValues) {
          this.hftOfi.incorporateStreamingTrade(event.value, availableAtMs, true, ingestedAtNanos)
        }
        if (evicted !== undefined) {
          if (evicted.availableAtMs > this.minimumObservationMs) this.minimumObservationMs = evicted.availableAtMs
          if (evicted.availableAtMs > (this.minimumTradeObservationMs.get(symbol) ?? -1)) {
            if (this.minimumTradeObservationMsShared) {
              this.minimumTradeObservationMs = new Map(this.minimumTradeObservationMs)
              this.minimumTradeObservationMsShared = false
            }
            this.minimumTradeObservationMs.set(symbol, evicted.availableAtMs)
          }
        }
        if (this.tradesShared) {
          this.trades = new Map(this.trades)
          this.tradesShared = false
        }
        this.trades.set(symbol, entry)
        return LIVE_ACCEPTED_DATA
      }
    }
  }

  /** Transient synchronous read view with zero Map cloning and zero ring-buffer array materialization. */
  readView(): LiveReadableProjection {
    return {
      webull: this.webull.readView(),
      taSignals: this.taSignals.readView(),
      hftOfi: this.hftOfi.readView(),
      availabilityMode: this.availabilityMode,
      epoch: this.epoch,
      sequence: this.sequence,
      sources: this.sources,
      offsets: this.offsets,
      lastUnretainedBarSequence: this.lastUnretainedBarSequence,
      bars: this.bars,
      quotes: this.quotes,
      trades: this.trades,
      quoteHistory: this.quoteHistory,
      tradeHistory: this.tradeHistory,
      minimumObservationMs: this.minimumObservationMs,
      fullBarWindowStarts: this.fullBarWindowStarts,
      minimumQuoteObservationMs: this.minimumQuoteObservationMs,
      minimumTradeObservationMs: this.minimumTradeObservationMs,
      minimumBarRevisionObservationMs: this.minimumBarRevisionObservationMs,
      features: this.features,
      featureArrival: this.featureArrival,
      ...(this.technicalTopic === undefined ? {} : { technicalTopic: this.technicalTopic }),
      technicalFeatures: this.technicalFeatures,
      technicalFeatureArrival: this.technicalFeatureArrival,
      technicalRejections: this.technicalRejections.toArray(),
      technicalRejectionsDiscardedThrough: this.technicalRejectionsDiscardedThrough,
      discardedRejectionsThroughMs: this.discardedRejectionsThroughMs,
      duplicateRecordHashes: emptyDuplicateRecordHashesMap,
      rejections: this.getMaterializedRejections(),
    }
  }

  /**
   * Detach the small non-history metadata maps of a compact query projection returned by `readCompact`
   * without flipping live CoW flags or materializing full 512-slot quote/trade histories.
   */
  isolateCompactProjection(compact: StreamingProjection): StreamingProjection {
    const isolatedBarRevisionFloors = new Map<string, ReadonlyMap<string, number>>()
    for (const [symbol, minutes] of this.minimumBarRevisionObservationMs) {
      isolatedBarRevisionFloors.set(symbol, new Map(minutes))
    }
    const isolatedRejections = new Map<string, readonly PrimaryRejection[]>()
    for (const [key, ring] of this.rejections) {
      isolatedRejections.set(key, ring.toArray())
    }
    return {
      ...compact,
      hftOfi: this.hftOfi.cloneIsolated(),
      sources: new Map(this.sources),
      offsets: new Map(this.offsets),
      fullBarWindowStarts: new Map(this.fullBarWindowStarts),
      minimumQuoteObservationMs: new Map(this.minimumQuoteObservationMs),
      minimumTradeObservationMs: new Map(this.minimumTradeObservationMs),
      minimumBarRevisionObservationMs: isolatedBarRevisionFloors,
      technicalRejections: this.technicalRejections.toArray(),
      discardedRejectionsThroughMs: new Map(this.discardedRejectionsThroughMs),
      rejections: isolatedRejections,
      webull: {
        ...compact.webull,
        mqtt: new Map(compact.webull.mqtt),
        recentRecordHashes: this.webull.materializeRecentRecordHashes(),
      },
    }
  }

  /**
   * Copy-on-Write isolated immutable snapshot for `read` / `readForLiquidation`.
   * Preserves live `offsets` identity until the next live write and detaches every map before future mutations.
   */
  snapshot(): StreamingProjection {
    if (this.snapshotCache !== undefined) return this.snapshotCache
    this.sourcesShared = true
    this.offsetsShared = true
    this.barsShared = true
    this.quotesShared = true
    this.tradesShared = true
    this.fullBarWindowStartsShared = true
    this.minimumQuoteObservationMsShared = true
    this.minimumTradeObservationMsShared = true
    this.minimumBarRevisionObservationMsShared = true
    this.ownedBarRevisionFloorSymbols.clear()
    this.featuresShared = true
    this.technicalFeaturesShared = true
    this.discardedRejectionsThroughMsShared = true

    const materializedQuoteHistory = new Map<string, readonly ObservedMarketValue<IntradayQuote>[]>()
    for (const [symbol, ring] of this.quoteHistory) {
      materializedQuoteHistory.set(symbol, ring.toArray())
    }
    const materializedTradeHistory = new Map<string, readonly ObservedTrade[]>()
    for (const [symbol, ring] of this.tradeHistory) {
      materializedTradeHistory.set(symbol, ring.toArray())
    }
    const materializedDuplicateHashes = new Map<string, readonly DuplicateRecordHash[]>()
    for (const [key, ring] of this.duplicateRecordHashes) {
      materializedDuplicateHashes.set(key, ring.toArray())
    }
    const materializedRejections =
      this.rejections.size === 0
        ? new Map<string, readonly PrimaryRejection[]>()
        : new Map(this.getMaterializedRejections())

    this.snapshotCache = {
      webull: this.webull.snapshot(),
      taSignals: this.taSignals.snapshot(),
      hftOfi: this.hftOfi.snapshot(),
      availabilityMode: this.availabilityMode,
      epoch: this.epoch,
      sequence: this.sequence,
      sources: this.sources,
      offsets: this.offsets,
      lastUnretainedBarSequence: this.lastUnretainedBarSequence,
      bars: this.bars,
      quotes: this.quotes,
      trades: this.trades,
      quoteHistory: materializedQuoteHistory,
      tradeHistory: materializedTradeHistory,
      minimumObservationMs: this.minimumObservationMs,
      fullBarWindowStarts: this.fullBarWindowStarts,
      minimumQuoteObservationMs: this.minimumQuoteObservationMs,
      minimumTradeObservationMs: this.minimumTradeObservationMs,
      minimumBarRevisionObservationMs: this.minimumBarRevisionObservationMs,
      features: this.features,
      featureArrival: this.featureArrival,
      ...(this.technicalTopic === undefined ? {} : { technicalTopic: this.technicalTopic }),
      technicalFeatures: this.technicalFeatures,
      technicalFeatureArrival: this.technicalFeatureArrival,
      technicalRejections: this.technicalRejections.toArray(),
      technicalRejectionsDiscardedThrough: this.technicalRejectionsDiscardedThrough,
      discardedRejectionsThroughMs: this.discardedRejectionsThroughMs,
      duplicateRecordHashes: materializedDuplicateHashes,
      rejections: materializedRejections,
    }
    return this.snapshotCache
  }
}

export const createLiveStreamingProjection = (
  epoch: string,
  technicalTopic?: string,
  webullTopic?: string,
  taSignalsTopic?: string,
): LiveStreamingProjection => new LiveStreamingProjection(epoch, technicalTopic, webullTopic, taSignalsTopic)

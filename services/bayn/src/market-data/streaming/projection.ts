import { MarketKind } from '../../instruments'
import { equityRetainedBarMinutes, marketHistoryMinutes } from '../history'
import {
  cryptoFeatureDefinitionMaterial,
  decodeCryptoMarketFeature,
  isCryptoMarketFeature,
} from '../features/crypto-contract'
import type { NativeMarketFeature } from '../features/native-feature'
import { sameBarMarketValues } from '../intraday/bar-publication'
import { sha256 } from '../../hash'
import { freezeEvidence, isFrozenEvidence } from '../../immutable-evidence'
import { Result, Schema } from 'effect'
import type { RawMarketEvent } from './raw-events'
import type { TechnicalMarketFeature } from '../features/technical-contract'
import { incorporateTechnicalRecord, type TechnicalInputRejection } from './technical-projection'
import { emptyWebullProjection, incorporateWebullRecord, type WebullProjection } from './webull-projection'
import {
  emptyHftOfiProjection,
  incorporateStreamingQuote,
  incorporateStreamingTrade,
  type HftOfiProjection,
} from './hft-ofi-buckets'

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
    readonly { readonly availableAtMs: number; readonly offset: string; readonly reason: string }[]
  >
}
export const emptyStreamingProjection = (
  epoch: string,
  technicalTopic?: string,
  webullTopic?: string,
): StreamingProjection => ({
  webull: emptyWebullProjection(webullTopic),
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
  state: StreamingProjection,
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
    const next = previous.slice()
    next.splice(0, 1)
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
): StreamingProjection => {
  const key = topicPartitionKey(record.topic, record.partition)
  const existing = state.rejections.get(key)
  const discarded = existing !== undefined && existing.length >= 256 ? existing[existing.length - 256] : undefined
  const history = appendBoundedHistory(existing, { availableAtMs, offset: record.offset, reason }, 256)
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
    { offset: record.offset, recordHash: sha256(record.value) },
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
  if (universe.topics.taSignals !== undefined && record.topic === universe.topics.taSignals) {
    if (
      !Number.isSafeInteger(record.partition) ||
      record.partition < 0 ||
      record.partition > 2_147_483_647 ||
      !/^(0|[1-9][0-9]*)$/.test(record.offset) ||
      BigInt(record.offset) > 9_223_372_036_854_775_807n ||
      !Number.isSafeInteger(availableAtMs) ||
      availableAtMs < 0
    )
      return previous
    const key = topicPartitionKey(record.topic, record.partition)
    const priorOffset = previous.offsets.get(key)
    if (priorOffset !== undefined && BigInt(record.offset) <= BigInt(priorOffset)) return previous
    return {
      ...previous,
      sequence: previous.sequence + 1,
      sources:
        previous.sources.get(universe.universeId) === universe
          ? previous.sources
          : new Map(previous.sources).set(universe.universeId, universe),
      featureArrival: null,
      technicalFeatureArrival: null,
      offsets: new Map(previous.offsets).set(key, record.offset),
    }
  }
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
    return retained !== undefined && retained.recordHash !== sha256(record.value)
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
      return reject(state, record, availableAtMs, 'identity-or-availability')
    const existing = state.features.get(material.symbol) ?? []
    if (existing.some((entry) => entry.value.featureId === feature.featureId)) return state
    const incoming: ObservedFeature = {
      value: feature,
      availableAtMs,
      sequence,
      recordHash: sha256(record.value),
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
    return reject(state, record, availableAtMs, 'availability')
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
        recordHash: sha256(record.value),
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
        recordHash: sha256(record.value),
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
        recordHash: sha256(record.value),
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
  state: Pick<StreamingProjection, 'quoteHistory'>,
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
  state: StreamingProjection,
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

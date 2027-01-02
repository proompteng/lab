import { Result, Schema } from 'effect'

import { sha256 } from '../../hash'
import { MarketKind } from '../../instruments'
import { isContinuousMarket, regularEquitySessions } from '../../market-hours'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
} from '../../schemas'
import { marketFeatureClockSkewAllowanceMs } from '../features/contract'
import type { IntradaySnapshotQuery } from '../intraday/model'
import { intradayInstantNanos } from '../intraday/time'
import type { StreamingProjection } from './projection'
import { marketSourceKind, type KafkaMarketRecord, type StreamingUniverse } from './raw-events'
import {
  BoundedRingBuffer,
  LIVE_ACCEPTED_SILENT,
  LIVE_IGNORED_SEQ_CHANGED,
  LIVE_IGNORED_UNCHANGED,
  LIVE_REJECTED_TA_SIGNAL_SEQ_CHANGED,
  LIVE_REJECTED_TA_SIGNAL_UNCHANGED,
  type LiveIncorporationResult,
  type MutableProjectionHost,
} from './ring-buffer'
import {
  decodeTaSignal,
  decodeTaSignalForUniverse,
  isTaSignalOffset,
  isTaSignalPartition,
  TaSignalOffsetSchema,
  TaSignalPartitionSchema,
  type TaSignal,
} from './ta-signal'

export const taSignalPt1sMaximumAgeMs = 30_000
export const taSignalMaximumRetainedPt1mWindows = 4
export const taSignalMaximumRetainedPt1sWindows = 64
export const taSignalMaximumRetainedRevisionsPerWindow = 4
export const taSignalMaximumRejections = 256
const taSignalMaximumRecentRecordHashesPerPartition = 256

const maximumTimestampMs = 253402300799999
const nanosPerMillisecond = 1_000_000n
const pt1sMaximumAgeNanos = BigInt(taSignalPt1sMaximumAgeMs) * nanosPerMillisecond

const Timestamp = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(maximumTimestampMs))

export const TaSignalReceiptSchema = Schema.Struct({
  symbol: SymbolSchema,
  partition: TaSignalPartitionSchema,
  offset: TaSignalOffsetSchema,
  sequence: PositiveIntegerSchema,
  availableAtMs: Timestamp,
  value: StrictNonEmptyStringSchema,
})
export type TaSignalReceipt = typeof TaSignalReceiptSchema.Type

export const TaSignalsSnapshotEvidenceSchema = Schema.Struct({
  topic: StrictNonEmptyStringSchema,
  records: Schema.Array(TaSignalReceiptSchema),
})
export type TaSignalsSnapshotEvidence = typeof TaSignalsSnapshotEvidenceSchema.Type

export type TaSignalWindowSize = 'PT1S' | 'PT1M'

export interface ObservedTaSignal {
  readonly value: TaSignal
  readonly rawValue: string
  readonly recordHash: string
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly sequence: number
  readonly availableAtMs: number
  readonly windowSize: TaSignalWindowSize
  readonly windowStartMs: number
  readonly windowEndMs: number
  readonly windowStartNanos: bigint
  readonly windowEndNanos: bigint
  readonly ingestNanos: bigint
}

export interface TaSignalRejection {
  readonly availableAtMs: number
  readonly sequence: number
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly reason: string
  readonly conflict?: boolean
}

export interface SymbolTaSignalWindows {
  readonly pt1s: readonly ObservedTaSignal[]
  readonly pt1m: readonly ObservedTaSignal[]
}

export interface TaSignalConflict {
  readonly availableAtMs: number
  readonly sequence: number
  readonly offset: string
}

export interface DiscardedTaSignalConflict {
  readonly sequence: number
  readonly earliestAvailableAtMs: number
}

export interface PartitionTaSignalConflicts {
  readonly recent: readonly TaSignalConflict[]
  readonly discarded?: DiscardedTaSignalConflict
}

export interface RetainedTaSignalRecordHash {
  readonly offset: string
  readonly recordHash: string
}

export interface TaSignalsProjection {
  readonly topic?: string
  readonly symbols: ReadonlyMap<string, SymbolTaSignalWindows>
  readonly rejections: readonly TaSignalRejection[]
  readonly conflictsByPartition: ReadonlyMap<string, PartitionTaSignalConflicts>
  readonly recentRecordHashes: ReadonlyMap<string, readonly RetainedTaSignalRecordHash[]>
}

export const emptyTaSignalsProjection = (topic?: string): TaSignalsProjection => ({
  ...(topic === undefined ? {} : { topic }),
  symbols: new Map(),
  rejections: [],
  conflictsByPartition: new Map(),
  recentRecordHashes: new Map(),
})

const compareCanonicalOffsets = (left: string, right: string): number => {
  if (left === right) return 0
  if (left.length !== right.length) return left.length - right.length
  return left < right ? -1 : 1
}

const appendBounded = <T>(items: readonly T[], next: T, maxLength: number): readonly T[] => {
  if (items.length < maxLength) return [...items, next]
  const result = items.slice(items.length - maxLength + 1)
  result.push(next)
  return result
}

/** Symmetric total order independent of producer seq resets and arrival order. */
export const compareTaSignalRevisions = (left: ObservedTaSignal, right: ObservedTaSignal): number => {
  if (left.ingestNanos !== right.ingestNanos) return left.ingestNanos < right.ingestNanos ? -1 : 1
  if (left.partition !== right.partition) return left.partition - right.partition
  return compareCanonicalOffsets(left.offset, right.offset)
}

const decodeCanonicalBase64 = (value: string): Buffer | null => {
  if (value.length === 0) return null
  const bytes = Buffer.from(value, 'base64')
  return bytes.byteLength > 0 && bytes.toString('base64') === value ? bytes : null
}

const rejectTaSignal = (
  state: StreamingProjection,
  record: KafkaMarketRecord,
  availableAtMs: number,
  reason: string,
  conflict = false,
): StreamingProjection => {
  const rejection: TaSignalRejection = {
    availableAtMs,
    sequence: state.sequence,
    topic: record.topic,
    partition: record.partition,
    offset: record.offset,
    reason,
    ...(conflict ? { conflict: true } : {}),
  }
  const rejections = appendBounded(state.taSignals.rejections, rejection, taSignalMaximumRejections)
  if (!conflict) {
    return {
      ...state,
      taSignals: {
        ...state.taSignals,
        rejections,
      },
    }
  }
  const key = `${record.topic}:${record.partition}`
  const prior = state.taSignals.conflictsByPartition.get(key)
  const nextConflict: TaSignalConflict = { availableAtMs, sequence: state.sequence, offset: record.offset }
  let nextPartition: PartitionTaSignalConflicts
  if (prior === undefined) {
    nextPartition = { recent: [nextConflict] }
  } else if (prior.recent.length < taSignalMaximumRejections) {
    nextPartition = { ...prior, recent: [...prior.recent, nextConflict] }
  } else {
    const evicted = prior.recent[0]!
    const discarded: DiscardedTaSignalConflict =
      prior.discarded === undefined
        ? { sequence: evicted.sequence, earliestAvailableAtMs: evicted.availableAtMs }
        : {
            sequence: Math.max(prior.discarded.sequence, evicted.sequence),
            earliestAvailableAtMs: Math.min(prior.discarded.earliestAvailableAtMs, evicted.availableAtMs),
          }
    const recent = prior.recent.slice(1)
    recent.push(nextConflict)
    nextPartition = { recent, discarded }
  }
  const conflictsByPartition = new Map(state.taSignals.conflictsByPartition).set(key, nextPartition)
  return {
    ...state,
    taSignals: {
      ...state.taSignals,
      rejections,
      conflictsByPartition,
    },
  }
}

const findRetainedTaSignal = (
  projection: TaSignalsProjection,
  topic: string,
  partition: number,
  offset: string,
): ObservedTaSignal | undefined => {
  for (const windows of projection.symbols.values()) {
    for (const entry of windows.pt1s) {
      if (entry.topic === topic && entry.partition === partition && entry.offset === offset) return entry
    }
    for (const entry of windows.pt1m) {
      if (entry.topic === topic && entry.partition === partition && entry.offset === offset) return entry
    }
  }
  return undefined
}

const findWindowCutIndex = (existing: readonly ObservedTaSignal[], maxWindows: number): number => {
  if (maxWindows <= 0) return 0
  let distinctWindows = 0
  let previousWindowEnd: bigint | undefined
  for (let i = 0; i < existing.length; i++) {
    const windowEnd = existing[i]!.windowEndNanos
    if (windowEnd !== previousWindowEnd) {
      distinctWindows += 1
      if (distinctWindows === maxWindows) return i
      previousWindowEnd = windowEnd
    }
  }
  return existing.length
}

const retainWindowRevision = (
  existing: readonly ObservedTaSignal[],
  incoming: ObservedTaSignal,
  maxWindows: number,
): readonly ObservedTaSignal[] => {
  if (existing.length === 0) return [incoming]
  if (incoming.windowEndNanos > existing[0]!.windowEndNanos) {
    const cutIndex = existing.length < maxWindows ? existing.length : findWindowCutIndex(existing, maxWindows)
    return [incoming, ...existing.slice(0, cutIndex)]
  }
  let low = 0
  let high = existing.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (existing[mid]!.windowEndNanos > incoming.windowEndNanos) low = mid + 1
    else high = mid
  }
  if (low < existing.length && existing[low]!.windowEndNanos === incoming.windowEndNanos) {
    let groupEnd = low + 1
    while (groupEnd < existing.length && existing[groupEnd]!.windowEndNanos === incoming.windowEndNanos) {
      groupEnd += 1
    }
    for (let i = low; i < groupEnd; i++) {
      if (existing[i]!.recordHash === incoming.recordHash) return existing
    }
    const groupLen = groupEnd - low
    if (
      groupLen >= taSignalMaximumRetainedRevisionsPerWindow &&
      compareTaSignalRevisions(incoming, existing[groupEnd - 1]!) <= 0
    ) {
      return existing
    }
    let insertAt = low
    while (insertAt < groupEnd && compareTaSignalRevisions(incoming, existing[insertAt]!) <= 0) {
      insertAt += 1
    }
    const next = existing.slice()
    if (groupLen >= taSignalMaximumRetainedRevisionsPerWindow) next.splice(groupEnd - 1, 1)
    next.splice(insertAt, 0, incoming)
    return next
  }
  if (low === existing.length) {
    if (existing.length >= maxWindows && findWindowCutIndex(existing, maxWindows) < existing.length) {
      return existing
    }
    return [...existing, incoming]
  }
  const cutIndex = existing.length < maxWindows ? existing.length : findWindowCutIndex(existing, maxWindows)
  const next = existing.slice(0, cutIndex)
  next.splice(low, 0, incoming)
  return next
}

/** Optional TA signals are isolated from primary IEX projection rejections and pricing state. */
export const incorporateTaSignalRecord = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
): StreamingProjection => {
  if (
    !Number.isSafeInteger(availableAtMs) ||
    availableAtMs < 0 ||
    availableAtMs > maximumTimestampMs ||
    !isTaSignalPartition(record.partition) ||
    !isTaSignalOffset(record.offset) ||
    (record.timestampMs !== undefined &&
      (!Number.isSafeInteger(record.timestampMs) ||
        record.timestampMs < 0 ||
        record.timestampMs > maximumTimestampMs ||
        record.timestampMs > availableAtMs + marketFeatureClockSkewAllowanceMs))
  ) {
    return rejectTaSignal(previous, record, availableAtMs, 'invalid-ta-signal-transport')
  }
  if (marketSourceKind(universe) !== MarketKind.Equity) {
    return rejectTaSignal(previous, record, availableAtMs, 'ta-signal-equity-only')
  }
  const key = `${record.topic}:${record.partition}`
  const recordHash = sha256(record.value)
  const priorOffset = previous.offsets.get(key)
  if (priorOffset !== undefined && compareCanonicalOffsets(record.offset, priorOffset) <= 0) {
    const recent = previous.taSignals.recentRecordHashes.get(key)
    const recentHash = recent?.find((entry) => entry.offset === record.offset)?.recordHash
    const priorHash =
      recentHash ?? findRetainedTaSignal(previous.taSignals, record.topic, record.partition, record.offset)?.recordHash
    if (priorHash !== undefined) {
      return priorHash !== recordHash
        ? rejectTaSignal(previous, record, availableAtMs, 'conflicting-immutable-ta-signal-record', true)
        : previous
    }
    if (recent !== undefined && recent.length > 0 && compareCanonicalOffsets(record.offset, recent[0]!.offset) >= 0) {
      return rejectTaSignal(previous, record, availableAtMs, 'conflicting-immutable-ta-signal-record', true)
    }
    return previous
  }
  const sequence = previous.sequence + 1
  const recentRecordHashes = new Map(previous.taSignals.recentRecordHashes)
  const priorRecent = recentRecordHashes.get(key) ?? []
  recentRecordHashes.set(
    key,
    appendBounded(priorRecent, { offset: record.offset, recordHash }, taSignalMaximumRecentRecordHashesPerPartition),
  )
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
    taSignals: {
      ...previous.taSignals,
      topic: record.topic,
      recentRecordHashes,
    },
  }
  const bytes = decodeCanonicalBase64(record.value)
  if (bytes === null) return rejectTaSignal(state, record, availableAtMs, 'invalid-ta-signal-base64')
  const parsed = decodeTaSignalForUniverse(bytes, {
    observedAtMs: availableAtMs,
    allowedSymbols: universe.symbols,
  })
  if (Result.isFailure(parsed)) return rejectTaSignal(state, record, availableAtMs, parsed.failure.reason)
  if (parsed.success.kind === 'ignored') return state
  const signal = parsed.success.signal
  if (signal.session !== 'regular') return state
  const windowSize: TaSignalWindowSize = signal.window.size
  const windowStartMs = signal.window.startMs
  const windowEndMs = signal.window.endMs
  const windowStartNanos = BigInt(windowStartMs) * nanosPerMillisecond
  const windowEndNanos = BigInt(windowEndMs) * nanosPerMillisecond
  const ingestNanos = intradayInstantNanos(signal.ingestTs)
  const incoming: ObservedTaSignal = {
    value: signal,
    rawValue: record.value,
    recordHash,
    topic: record.topic,
    partition: record.partition,
    offset: record.offset,
    sequence,
    availableAtMs,
    windowSize,
    windowStartMs,
    windowEndMs,
    windowStartNanos,
    windowEndNanos,
    ingestNanos,
  }
  const prior = state.taSignals.symbols.get(signal.symbol) ?? { pt1s: [], pt1m: [] }
  const nextList =
    windowSize === 'PT1M'
      ? retainWindowRevision(prior.pt1m, incoming, taSignalMaximumRetainedPt1mWindows)
      : retainWindowRevision(prior.pt1s, incoming, taSignalMaximumRetainedPt1sWindows)
  const currentList = windowSize === 'PT1M' ? prior.pt1m : prior.pt1s
  if (nextList === currentList) return state
  const nextWindows: SymbolTaSignalWindows =
    windowSize === 'PT1M' ? { ...prior, pt1m: nextList } : { ...prior, pt1s: nextList }
  return {
    ...state,
    taSignals: {
      ...state.taSignals,
      symbols: new Map(state.taSignals.symbols).set(signal.symbol, nextWindows),
    },
  }
}

const findRetainedTaSignalInSymbols = (
  symbols: ReadonlyMap<string, SymbolTaSignalWindows>,
  topic: string,
  partition: number,
  offset: string,
): ObservedTaSignal | undefined => {
  for (const windows of symbols.values()) {
    for (const entry of windows.pt1s) {
      if (entry.topic === topic && entry.partition === partition && entry.offset === offset) return entry
    }
    for (const entry of windows.pt1m) {
      if (entry.topic === topic && entry.partition === partition && entry.offset === offset) return entry
    }
  }
  return undefined
}

const emptyTaRecentRecordHashes: ReadonlyMap<string, readonly RetainedTaSignalRecordHash[]> = new Map()

/** Single-owner mutable TA signals projection with O(1) hash ring buffers and CoW snapshots. */
export class MutableTaSignalsProjection {
  private topic: string | undefined
  private symbols = new Map<string, SymbolTaSignalWindows>()
  private readonly rejections = new BoundedRingBuffer<TaSignalRejection>(taSignalMaximumRejections)
  private conflictsByPartition = new Map<string, PartitionTaSignalConflicts>()
  private readonly recentRecordHashes = new Map<string, BoundedRingBuffer<RetainedTaSignalRecordHash>>()
  private symbolsShared = false
  private conflictsShared = false
  private snapshotCache: TaSignalsProjection | undefined

  constructor(topic?: string) {
    this.topic = topic
  }

  lastRejection(): TaSignalRejection | undefined {
    return this.rejections.last()
  }

  private reject(
    sequence: number,
    record: KafkaMarketRecord,
    availableAtMs: number,
    reason: string,
    conflict: boolean,
    sequenceChanged: boolean,
  ): LiveIncorporationResult {
    this.snapshotCache = undefined
    this.rejections.push({
      availableAtMs,
      sequence,
      topic: record.topic,
      partition: record.partition,
      offset: record.offset,
      reason,
      ...(conflict ? { conflict: true } : {}),
    })
    if (conflict) {
      const key = `${record.topic}:${record.partition}`
      const prior = this.conflictsByPartition.get(key)
      const nextConflict: TaSignalConflict = { availableAtMs, sequence, offset: record.offset }
      let nextPartition: PartitionTaSignalConflicts
      if (prior === undefined) {
        nextPartition = { recent: [nextConflict] }
      } else if (prior.recent.length < taSignalMaximumRejections) {
        nextPartition = { ...prior, recent: [...prior.recent, nextConflict] }
      } else {
        const evicted = prior.recent[0]!
        const discarded: DiscardedTaSignalConflict =
          prior.discarded === undefined
            ? { sequence: evicted.sequence, earliestAvailableAtMs: evicted.availableAtMs }
            : {
                sequence: Math.max(prior.discarded.sequence, evicted.sequence),
                earliestAvailableAtMs: Math.min(prior.discarded.earliestAvailableAtMs, evicted.availableAtMs),
              }
        const recent = prior.recent.slice(1)
        recent.push(nextConflict)
        nextPartition = { recent, discarded }
      }
      if (this.conflictsShared) {
        this.conflictsByPartition = new Map(this.conflictsByPartition)
        this.conflictsShared = false
      }
      this.conflictsByPartition.set(key, nextPartition)
    }
    return sequenceChanged ? LIVE_REJECTED_TA_SIGNAL_SEQ_CHANGED : LIVE_REJECTED_TA_SIGNAL_UNCHANGED
  }

  incorporate(
    host: MutableProjectionHost,
    record: KafkaMarketRecord,
    universe: StreamingUniverse,
    availableAtMs: number,
  ): LiveIncorporationResult {
    if (
      !Number.isSafeInteger(availableAtMs) ||
      availableAtMs < 0 ||
      availableAtMs > maximumTimestampMs ||
      !isTaSignalPartition(record.partition) ||
      !isTaSignalOffset(record.offset) ||
      (record.timestampMs !== undefined &&
        (!Number.isSafeInteger(record.timestampMs) ||
          record.timestampMs < 0 ||
          record.timestampMs > maximumTimestampMs ||
          record.timestampMs > availableAtMs + marketFeatureClockSkewAllowanceMs))
    ) {
      return this.reject(host.getSequence(), record, availableAtMs, 'invalid-ta-signal-transport', false, false)
    }
    if (marketSourceKind(universe) !== MarketKind.Equity) {
      return this.reject(host.getSequence(), record, availableAtMs, 'ta-signal-equity-only', false, false)
    }
    const key = `${record.topic}:${record.partition}`
    const recordHash = sha256(record.value)
    const priorOffset = host.getOffset(key)
    if (priorOffset !== undefined && compareCanonicalOffsets(record.offset, priorOffset) <= 0) {
      const recent = this.recentRecordHashes.get(key)
      const recentHash = recent?.find((entry) => entry.offset === record.offset)?.recordHash
      const priorHash =
        recentHash ??
        findRetainedTaSignalInSymbols(this.symbols, record.topic, record.partition, record.offset)?.recordHash
      if (priorHash !== undefined) {
        return priorHash !== recordHash
          ? this.reject(
              host.getSequence(),
              record,
              availableAtMs,
              'conflicting-immutable-ta-signal-record',
              true,
              false,
            )
          : LIVE_IGNORED_UNCHANGED
      }
      if (
        recent !== undefined &&
        recent.length > 0 &&
        compareCanonicalOffsets(record.offset, recent.at(0)!.offset) >= 0
      ) {
        return this.reject(
          host.getSequence(),
          record,
          availableAtMs,
          'conflicting-immutable-ta-signal-record',
          true,
          false,
        )
      }
      return LIVE_IGNORED_UNCHANGED
    }
    const sequence = host.advanceSequenceAndOffset(key, record.offset, universe)
    this.snapshotCache = undefined
    this.topic = record.topic
    let recentRing = this.recentRecordHashes.get(key)
    if (recentRing === undefined) {
      recentRing = new BoundedRingBuffer<RetainedTaSignalRecordHash>(taSignalMaximumRecentRecordHashesPerPartition)
      this.recentRecordHashes.set(key, recentRing)
    }
    recentRing.push({ offset: record.offset, recordHash })

    const bytes = decodeCanonicalBase64(record.value)
    if (bytes === null) return this.reject(sequence, record, availableAtMs, 'invalid-ta-signal-base64', false, true)
    const parsed = decodeTaSignalForUniverse(bytes, {
      observedAtMs: availableAtMs,
      allowedSymbols: universe.symbols,
    })
    if (Result.isFailure(parsed))
      return this.reject(sequence, record, availableAtMs, parsed.failure.reason, false, true)
    if (parsed.success.kind === 'ignored') return LIVE_IGNORED_SEQ_CHANGED
    const signal = parsed.success.signal
    if (signal.session !== 'regular') return LIVE_IGNORED_SEQ_CHANGED
    const windowSize: TaSignalWindowSize = signal.window.size
    const windowStartMs = signal.window.startMs
    const windowEndMs = signal.window.endMs
    const windowStartNanos = BigInt(windowStartMs) * nanosPerMillisecond
    const windowEndNanos = BigInt(windowEndMs) * nanosPerMillisecond
    const ingestNanos = intradayInstantNanos(signal.ingestTs)
    const incoming: ObservedTaSignal = {
      value: signal,
      rawValue: record.value,
      recordHash,
      topic: record.topic,
      partition: record.partition,
      offset: record.offset,
      sequence,
      availableAtMs,
      windowSize,
      windowStartMs,
      windowEndMs,
      windowStartNanos,
      windowEndNanos,
      ingestNanos,
    }
    const prior = this.symbols.get(signal.symbol) ?? { pt1s: [], pt1m: [] }
    const nextList =
      windowSize === 'PT1M'
        ? retainWindowRevision(prior.pt1m, incoming, taSignalMaximumRetainedPt1mWindows)
        : retainWindowRevision(prior.pt1s, incoming, taSignalMaximumRetainedPt1sWindows)
    const currentList = windowSize === 'PT1M' ? prior.pt1m : prior.pt1s
    if (nextList === currentList) return LIVE_IGNORED_SEQ_CHANGED
    const nextWindows: SymbolTaSignalWindows =
      windowSize === 'PT1M' ? { ...prior, pt1m: nextList } : { ...prior, pt1s: nextList }
    if (this.symbolsShared) {
      this.symbols = new Map(this.symbols)
      this.symbolsShared = false
    }
    this.symbols.set(signal.symbol, nextWindows)
    return LIVE_ACCEPTED_SILENT
  }

  /** Transient synchronous read view that does not mark internal maps as CoW-shared. */
  readView(): TaSignalsProjection {
    return {
      ...(this.topic === undefined ? {} : { topic: this.topic }),
      symbols: this.symbols,
      rejections: this.rejections.toArray(),
      conflictsByPartition: this.conflictsByPartition,
      recentRecordHashes: emptyTaRecentRecordHashes,
    }
  }

  /** CoW-isolated immutable snapshot for `readCut`. */
  snapshot(): TaSignalsProjection {
    if (this.snapshotCache !== undefined) return this.snapshotCache
    this.symbolsShared = true
    this.conflictsShared = true
    const materializedRecent = new Map<string, readonly RetainedTaSignalRecordHash[]>()
    for (const [key, ring] of this.recentRecordHashes) {
      materializedRecent.set(key, ring.toArray())
    }
    this.snapshotCache = {
      ...(this.topic === undefined ? {} : { topic: this.topic }),
      symbols: this.symbols,
      rejections: this.rejections.toArray(),
      conflictsByPartition: this.conflictsByPartition,
      recentRecordHashes: materializedRecent,
    }
    return this.snapshotCache
  }
}

export const selectTaSignals = (
  state: TaSignalsProjection,
  query: Pick<IntradaySnapshotQuery, 'purpose' | 'feed' | 'calendar' | 'sessionDate' | 'rangeEndAt' | 'observedAt'>,
  symbols: readonly string[],
): readonly ObservedTaSignal[] => {
  if (query.purpose !== undefined || query.feed !== 'iex' || isContinuousMarket(query.calendar)) return []
  const session = regularEquitySessions(query.calendar).find((entry) => entry.date === query.sessionDate)
  if (session === undefined) return []
  const sessionOpenMs = Date.parse(session.openAt)
  const sessionCloseMs = Date.parse(session.closeAt)
  const observedAtMs = Date.parse(query.observedAt)
  const observedAtNanos = intradayInstantNanos(query.observedAt)
  const rangeEndNanos = intradayInstantNanos(query.rangeEndAt)
  const hasAnyConflicts = state.conflictsByPartition.size > 0
  const hasPartitionConflict = (entry: ObservedTaSignal): boolean => {
    if (!hasAnyConflicts) return false
    const conflicts = state.conflictsByPartition.get(`${entry.topic}:${entry.partition}`)
    if (conflicts === undefined) return false
    if (
      conflicts.discarded !== undefined &&
      conflicts.discarded.earliestAvailableAtMs <= observedAtMs &&
      entry.sequence <= conflicts.discarded.sequence
    ) {
      return true
    }
    for (let i = conflicts.recent.length - 1; i >= 0; i--) {
      const conflict = conflicts.recent[i]!
      if (conflict.sequence < entry.sequence) break
      if (conflict.availableAtMs <= observedAtMs) return true
    }
    return false
  }
  const eligible = (entry: ObservedTaSignal): boolean =>
    entry.availableAtMs <= observedAtMs &&
    entry.ingestNanos <= observedAtNanos &&
    entry.windowEndNanos <= observedAtNanos &&
    entry.value.sessionDate === query.sessionDate &&
    entry.windowStartMs >= sessionOpenMs &&
    entry.windowEndMs <= sessionCloseMs &&
    !hasPartitionConflict(entry)
  const selected: ObservedTaSignal[] = []
  for (const symbol of new Set(symbols)) {
    const windows = state.symbols.get(symbol)
    if (windows === undefined) continue
    let bestPt1m: ObservedTaSignal | undefined
    for (const entry of windows.pt1m) {
      if (entry.windowEndNanos !== rangeEndNanos || !eligible(entry)) continue
      if (bestPt1m === undefined || compareTaSignalRevisions(entry, bestPt1m) > 0) bestPt1m = entry
    }
    if (bestPt1m !== undefined) selected.push(bestPt1m)
    let bestPt1s: ObservedTaSignal | undefined
    for (const entry of windows.pt1s) {
      if (observedAtNanos - entry.windowEndNanos > pt1sMaximumAgeNanos || !eligible(entry)) continue
      if (
        bestPt1s === undefined ||
        entry.windowEndNanos > bestPt1s.windowEndNanos ||
        (entry.windowEndNanos === bestPt1s.windowEndNanos && compareTaSignalRevisions(entry, bestPt1s) > 0)
      ) {
        bestPt1s = entry
      }
    }
    if (bestPt1s !== undefined) selected.push(bestPt1s)
  }
  return selected.toSorted((left, right) => left.sequence - right.sequence)
}

export const taSignalsSnapshotEvidence = (
  state: TaSignalsProjection,
  query: Pick<IntradaySnapshotQuery, 'purpose' | 'feed' | 'calendar' | 'sessionDate' | 'rangeEndAt' | 'observedAt'>,
  symbols: readonly string[],
): TaSignalsSnapshotEvidence | undefined => {
  if (state.topic === undefined) return undefined
  const records = selectTaSignals(state, query, symbols).map((entry) => ({
    symbol: entry.value.symbol,
    partition: entry.partition,
    offset: entry.offset,
    sequence: entry.sequence,
    availableAtMs: entry.availableAtMs,
    value: entry.rawValue,
  }))
  return { topic: state.topic, records }
}

export const verifyRecordedTaSignalReceipt = (receipt: TaSignalReceipt): Result.Result<TaSignal, string> => {
  const bytes = decodeCanonicalBase64(receipt.value)
  if (bytes === null) return Result.fail('Recorded TA signal is not canonical base64')
  const parsed = decodeTaSignal(bytes, { observedAtMs: receipt.availableAtMs })
  if (Result.isFailure(parsed)) return Result.fail(`Recorded TA signal failed decoding: ${parsed.failure.reason}`)
  if (parsed.success.session !== 'regular') return Result.fail('Recorded TA signal must belong to the regular session')
  if (parsed.success.symbol !== receipt.symbol) return Result.fail('Recorded TA signal symbol differs from its receipt')
  return Result.succeed(parsed.success)
}

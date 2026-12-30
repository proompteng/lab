import { Result, Schema } from 'effect'

import { sha256 } from '../../hash'
import { MarketKind } from '../../instruments'
import { isContinuousMarket, regularEquitySessions } from '../../market-hours'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
} from '../../schemas'
import { marketFeatureClockSkewAllowanceMs } from '../features/contract'
import type { IntradaySnapshotQuery } from '../intraday/model'
import { intradayInstantNanos } from '../intraday/time'
import type { StreamingProjection } from './projection'
import { marketSourceKind, type KafkaMarketRecord, type StreamingUniverse } from './raw-events'
import { decodeTaSignal, type TaSignal } from './ta-signal'

export const taSignalPt1sMaximumAgeMs = 30_000
export const taSignalMaximumRetainedPt1mWindows = 4
export const taSignalMaximumRetainedPt1sWindows = 64
export const taSignalMaximumRetainedRevisionsPerWindow = 4
export const taSignalMaximumRejections = 256
const taSignalMaximumRecentRecordHashesPerPartition = 256

const maximumTimestampMs = 253402300799999
const maximumPartition = 2_147_483_647
const maximumOffset = 9_223_372_036_854_775_807n
const offsetPattern = /^(?:0|[1-9][0-9]*)$/
const nanosPerMillisecond = 1_000_000n
const pt1sMaximumAgeNanos = BigInt(taSignalPt1sMaximumAgeMs) * nanosPerMillisecond

const Timestamp = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(maximumTimestampMs))

export const TaSignalReceiptSchema = Schema.Struct({
  symbol: SymbolSchema,
  partition: NonNegativeIntegerSchema,
  offset: UnsignedMicrosSchema,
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

export interface RetainedTaSignalRecordHash {
  readonly offset: string
  readonly recordHash: string
}

export interface TaSignalsProjection {
  readonly topic?: string
  readonly symbols: ReadonlyMap<string, SymbolTaSignalWindows>
  readonly rejections: readonly TaSignalRejection[]
  readonly conflictThroughSequence: number
  readonly conflictsByPartition?: ReadonlyMap<string, readonly TaSignalConflict[]>
  readonly discardedConflictsByPartition?: ReadonlyMap<string, DiscardedTaSignalConflict>
  readonly recentRecordHashes?: ReadonlyMap<string, readonly RetainedTaSignalRecordHash[]>
}

export const emptyTaSignalsProjection = (topic?: string): TaSignalsProjection => ({
  ...(topic === undefined ? {} : { topic }),
  symbols: new Map(),
  rejections: [],
  conflictThroughSequence: 0,
  conflictsByPartition: new Map(),
  discardedConflictsByPartition: new Map(),
  recentRecordHashes: new Map(),
})

const compareOffsets = (left: string, right: string): number => {
  if (left === right) return 0
  const a = BigInt(left)
  const b = BigInt(right)
  return a < b ? -1 : a > b ? 1 : 0
}

/** Symmetric total order independent of producer seq resets and arrival order. */
export const compareTaSignalRevisions = (left: ObservedTaSignal, right: ObservedTaSignal): number => {
  if (left.ingestNanos !== right.ingestNanos) return left.ingestNanos < right.ingestNanos ? -1 : 1
  if (left.partition !== right.partition) return left.partition - right.partition
  return compareOffsets(left.offset, right.offset)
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
  const rejections = [...state.taSignals.rejections, rejection].slice(-taSignalMaximumRejections)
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
  const conflictsByPartition = new Map(state.taSignals.conflictsByPartition ?? [])
  const priorPartitionConflicts = conflictsByPartition.get(key) ?? []
  const nextPartitionConflicts = [
    ...priorPartitionConflicts,
    { availableAtMs, sequence: state.sequence, offset: record.offset },
  ]
  let conflictThroughSequence = state.taSignals.conflictThroughSequence
  let discardedConflictsByPartition = state.taSignals.discardedConflictsByPartition
  if (nextPartitionConflicts.length > taSignalMaximumRejections) {
    const discarded = nextPartitionConflicts[0]
    if (discarded !== undefined) {
      const nextDiscarded = new Map(discardedConflictsByPartition ?? [])
      const priorDiscarded = nextDiscarded.get(key)
      nextDiscarded.set(key, {
        sequence: Math.max(priorDiscarded?.sequence ?? 0, discarded.sequence),
        earliestAvailableAtMs:
          priorDiscarded === undefined
            ? discarded.availableAtMs
            : Math.min(priorDiscarded.earliestAvailableAtMs, discarded.availableAtMs),
      })
      discardedConflictsByPartition = nextDiscarded
      conflictThroughSequence = Math.max(conflictThroughSequence, discarded.sequence)
    }
  }
  conflictsByPartition.set(key, nextPartitionConflicts.slice(-taSignalMaximumRejections))
  return {
    ...state,
    taSignals: {
      ...state.taSignals,
      rejections,
      conflictThroughSequence,
      conflictsByPartition,
      ...(discardedConflictsByPartition === undefined ? {} : { discardedConflictsByPartition }),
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

const retainWindowRevision = (
  existing: readonly ObservedTaSignal[],
  incoming: ObservedTaSignal,
  maxWindows: number,
): readonly ObservedTaSignal[] => {
  if (
    existing.some(
      (entry) => entry.windowEndNanos === incoming.windowEndNanos && entry.recordHash === incoming.recordHash,
    )
  )
    return existing
  const groups = new Map<bigint, ObservedTaSignal[]>()
  let oldestEnd: bigint | undefined
  for (const entry of existing) {
    let group = groups.get(entry.windowEndNanos)
    if (group === undefined) {
      group = []
      groups.set(entry.windowEndNanos, group)
      if (oldestEnd === undefined || entry.windowEndNanos < oldestEnd) oldestEnd = entry.windowEndNanos
    }
    group.push(entry)
  }
  const existingGroup = groups.get(incoming.windowEndNanos)
  if (
    existingGroup === undefined &&
    groups.size >= maxWindows &&
    oldestEnd !== undefined &&
    incoming.windowEndNanos < oldestEnd
  )
    return existing
  const updatedGroup = existingGroup === undefined ? [incoming] : [...existingGroup, incoming]
  updatedGroup.sort((left, right) => compareTaSignalRevisions(right, left))
  groups.set(incoming.windowEndNanos, updatedGroup.slice(0, taSignalMaximumRetainedRevisionsPerWindow))
  return [...groups.entries()]
    .toSorted(([leftEnd], [rightEnd]) => (leftEnd > rightEnd ? -1 : leftEnd < rightEnd ? 1 : 0))
    .slice(0, maxWindows)
    .flatMap(([, entries]) => entries)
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
    !Number.isSafeInteger(record.partition) ||
    record.partition < 0 ||
    record.partition > maximumPartition ||
    !offsetPattern.test(record.offset) ||
    BigInt(record.offset) > maximumOffset ||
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
  if (priorOffset !== undefined && BigInt(record.offset) <= BigInt(priorOffset)) {
    const retained = findRetainedTaSignal(previous.taSignals, record.topic, record.partition, record.offset)
    const recent = previous.taSignals.recentRecordHashes?.get(key)
    const priorHash = retained?.recordHash ?? recent?.find((entry) => entry.offset === record.offset)?.recordHash
    if (priorHash !== undefined) {
      return priorHash !== recordHash
        ? rejectTaSignal(previous, record, availableAtMs, 'conflicting-immutable-ta-signal-record', true)
        : previous
    }
    if (recent !== undefined && recent.length > 0 && BigInt(record.offset) >= BigInt(recent[0]!.offset)) {
      return rejectTaSignal(previous, record, availableAtMs, 'conflicting-immutable-ta-signal-record', true)
    }
    return previous
  }
  const sequence = previous.sequence + 1
  const recentRecordHashes = new Map(previous.taSignals.recentRecordHashes ?? [])
  const priorRecent = recentRecordHashes.get(key) ?? []
  recentRecordHashes.set(
    key,
    [...priorRecent, { offset: record.offset, recordHash }].slice(-taSignalMaximumRecentRecordHashesPerPartition),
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
  const parsed = decodeTaSignal(bytes, { observedAtMs: availableAtMs })
  if (Result.isFailure(parsed)) return rejectTaSignal(state, record, availableAtMs, parsed.failure.reason)
  const signal = parsed.success
  if (!universe.symbols.includes(signal.symbol) || signal.session !== 'regular') {
    return state
  }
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
  const hasPartitionConflict = (entry: ObservedTaSignal): boolean => {
    const key = `${entry.topic}:${entry.partition}`
    if (state.conflictsByPartition !== undefined || state.discardedConflictsByPartition !== undefined) {
      const discarded = state.discardedConflictsByPartition?.get(key)
      if (
        discarded !== undefined &&
        discarded.earliestAvailableAtMs <= observedAtMs &&
        entry.sequence <= discarded.sequence
      ) {
        return true
      }
      const conflicts = state.conflictsByPartition?.get(key)
      if (
        conflicts !== undefined &&
        conflicts.some((conflict) => conflict.availableAtMs <= observedAtMs && conflict.sequence >= entry.sequence)
      ) {
        return true
      }
      return false
    }
    return (
      entry.sequence <= state.conflictThroughSequence ||
      state.rejections.some(
        (rejection) =>
          rejection.conflict === true &&
          rejection.topic === entry.topic &&
          rejection.partition === entry.partition &&
          rejection.availableAtMs <= observedAtMs &&
          rejection.sequence >= entry.sequence,
      )
    )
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

import { Result } from 'effect'
import { marketFeatureClockSkewAllowanceMs } from '../features/contract'
import { decodeTechnicalMarketFeature, type TechnicalMarketFeature } from '../features/technical-contract'
import { utf8KafkaRecordSha256, type KafkaMarketRecord, type StreamingUniverse } from './raw-events'
import type { LiveReadableProjection, ObservedFeature, StreamingProjection } from './projection'
import {
  LIVE_ACCEPTED_DATA,
  LIVE_IGNORED_SEQ_CHANGED,
  LIVE_IGNORED_UNCHANGED,
  LIVE_REJECTED_TECHNICAL_SEQ_CHANGED,
  LIVE_REJECTED_TECHNICAL_UNCHANGED,
  type LiveIncorporationResult,
  type MutableProjectionHost,
} from './ring-buffer'

export interface TechnicalInputRejection {
  readonly availableAtMs: number
  readonly sequence: number
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly reason: string
}

const maxTechnicalRevisionsPerWindow = 4
const maxTechnicalFeaturesPerSymbol = 64

type TechnicalInput = TechnicalMarketFeature['material']['inputs'][number]

const compareBigInt = (left: bigint, right: bigint) => (left < right ? -1 : left > right ? 1 : 0)

const compareTechnicalInputRevision = (left: TechnicalInput, right: TechnicalInput) =>
  compareBigInt(BigInt(left.ingestionTimeNanos), BigInt(right.ingestionTimeNanos)) ||
  left.sourcePartition - right.sourcePartition ||
  compareBigInt(BigInt(left.sourceOffset), BigInt(right.sourceOffset))

const technicalInputsDominate = (dominant: TechnicalMarketFeature, dominated: TechnicalMarketFeature): boolean => {
  const left = dominant.material.inputs
  const right = dominated.material.inputs
  if (left.length < right.length) return false
  let i = 0
  let strictlyNewer = left.length > right.length
  for (const target of right) {
    const targetTime = target.eventTimeNanos
    while (i < left.length && BigInt(left[i]!.eventTimeNanos) < BigInt(targetTime)) i++
    const candidate = left[i]
    if (candidate === undefined || candidate.eventTimeNanos !== targetTime) return false
    const cmp = compareTechnicalInputRevision(candidate, target)
    if (cmp < 0) return false
    if (cmp > 0) strictlyNewer = true
    i++
  }
  return strictlyNewer
}

const supersedesTechnicalFeature = (
  other: ObservedFeature<TechnicalMarketFeature>,
  candidate: ObservedFeature<TechnicalMarketFeature>,
): boolean => {
  const left = other.value.material
  const right = candidate.value.material
  if (
    left.sessionDate !== right.sessionDate ||
    left.windowEndMs !== right.windowEndMs ||
    other.value.featureId === candidate.value.featureId
  )
    return false
  if (technicalInputsDominate(other.value, candidate.value)) return true
  if (technicalInputsDominate(candidate.value, other.value)) return false
  return other.sequence > candidate.sequence
}

const retainTechnicalFeatures = (
  entries: readonly ObservedFeature<TechnicalMarketFeature>[],
): readonly ObservedFeature<TechnicalMarketFeature>[] => {
  const sorted = entries.toSorted(
    (left, right) =>
      right.value.material.windowEndMs - left.value.material.windowEndMs ||
      right.value.material.inputs.length - left.value.material.inputs.length ||
      right.sequence - left.sequence,
  )
  const perWindow = new Map<string, number>()
  const retained: ObservedFeature<TechnicalMarketFeature>[] = []
  for (const entry of sorted) {
    const key = `${entry.value.material.sessionDate}:${entry.value.material.windowEndMs}`
    const count = perWindow.get(key) ?? 0
    if (count >= maxTechnicalRevisionsPerWindow) continue
    perWindow.set(key, count + 1)
    retained.push(entry)
    if (retained.length === maxTechnicalFeaturesPerSymbol) break
  }
  return retained
}

const compareObservation = (
  left: Pick<TechnicalInputRejection, 'availableAtMs' | 'sequence'>,
  right: Pick<TechnicalInputRejection, 'availableAtMs' | 'sequence'>,
) => left.availableAtMs - right.availableAtMs || left.sequence - right.sequence

export const technicalReceiptAvailableAt = (
  state: Pick<
    LiveReadableProjection,
    'technicalTopic' | 'technicalRejectionsDiscardedThrough' | 'technicalFeatures' | 'technicalRejections'
  >,
  candidate: ObservedFeature<TechnicalMarketFeature>,
  observedAtMs: number,
) =>
  candidate.topic === state.technicalTopic &&
  candidate.availableAtMs <= observedAtMs &&
  (state.technicalRejectionsDiscardedThrough === null ||
    compareObservation(candidate, state.technicalRejectionsDiscardedThrough) > 0) &&
  !(state.technicalFeatures.get(candidate.value.material.symbol) ?? []).some(
    (other) => other.availableAtMs <= observedAtMs && supersedesTechnicalFeature(other, candidate),
  ) &&
  !state.technicalRejections.some(
    (rejection) => rejection.availableAtMs <= observedAtMs && rejection.sequence >= candidate.sequence,
  )

const rejectTechnical = (
  state: StreamingProjection,
  record: KafkaMarketRecord,
  availableAtMs: number,
  reason: string,
): StreamingProjection => {
  const rejections = [
    ...state.technicalRejections,
    {
      availableAtMs,
      sequence: state.sequence,
      topic: record.topic,
      partition: record.partition,
      offset: record.offset,
      reason,
    },
  ]
  const discarded = rejections.length > 256 ? rejections[rejections.length - 257] : undefined
  return {
    ...state,
    technicalFeatureArrival: null,
    technicalRejections: rejections.slice(-256),
    technicalRejectionsDiscardedThrough:
      discarded !== undefined &&
      (state.technicalRejectionsDiscardedThrough === null ||
        compareObservation(discarded, state.technicalRejectionsDiscardedThrough) > 0)
        ? { availableAtMs: discarded.availableAtMs, sequence: discarded.sequence }
        : state.technicalRejectionsDiscardedThrough,
  }
}

/** Optional derived inputs have their own rejection history; they cannot invalidate accepted baseline data. */
export const incorporateTechnicalRecord = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
  recordedAtMs = availableAtMs,
): StreamingProjection => {
  if (
    !Number.isSafeInteger(record.partition) ||
    record.partition < 0 ||
    record.partition > 2_147_483_647 ||
    !/^(0|[1-9][0-9]*)$/.test(record.offset) ||
    BigInt(record.offset) > 9_223_372_036_854_775_807n ||
    !Number.isSafeInteger(availableAtMs) ||
    availableAtMs < 0 ||
    !Number.isSafeInteger(recordedAtMs) ||
    recordedAtMs < 0
  )
    return rejectTechnical(previous, record, availableAtMs, 'invalid-technical-transport')
  const key = `${record.topic}:${record.partition}`
  const hash = utf8KafkaRecordSha256(record)
  const priorOffset = previous.offsets.get(key)
  if (priorOffset !== undefined && BigInt(record.offset) <= BigInt(priorOffset)) {
    const retained = [...previous.technicalFeatures.values()]
      .flat()
      .find(
        (value) =>
          value.topic === record.topic && value.partition === record.partition && value.offset === record.offset,
      )
    return retained !== undefined && retained.recordHash !== hash
      ? rejectTechnical(previous, record, availableAtMs, 'conflicting-immutable-technical-record')
      : previous
  }
  const state: StreamingProjection = {
    ...previous,
    sequence: previous.sequence + 1,
    sources: new Map(previous.sources).set(universe.universeId, universe),
    featureArrival: null,
    technicalFeatureArrival: null,
    technicalTopic: record.topic,
    offsets: new Map(previous.offsets).set(key, record.offset),
  }
  const parsed = Result.try({ try: (): unknown => JSON.parse(record.value), catch: () => 'invalid-json' }).pipe(
    Result.flatMap(decodeTechnicalMarketFeature),
  )
  if (Result.isFailure(parsed)) return rejectTechnical(state, record, availableAtMs, 'invalid-technical-feature')
  const feature = parsed.success,
    material = feature.material
  if (
    material.universeId !== universe.universeId ||
    material.universeSymbolHash !== universe.universeSymbolHash ||
    !universe.symbols.includes(material.symbol) ||
    material.inputs.some((input) => input.sourceTopic !== universe.topics.bars) ||
    feature.computedAtMs > recordedAtMs + marketFeatureClockSkewAllowanceMs ||
    (record.timestampMs !== undefined &&
      (!Number.isSafeInteger(record.timestampMs) ||
        Math.abs(record.timestampMs - feature.computedAtMs) > marketFeatureClockSkewAllowanceMs))
  )
    return rejectTechnical(state, record, availableAtMs, 'technical-identity-or-availability')
  const retained = state.technicalFeatures.get(material.symbol) ?? []
  // Keep the first observed availability of a semantic value across at-least-once delivery.
  if (
    retained.some(
      (entry) =>
        entry.value.featureId === feature.featureId ||
        (entry.value.material.sessionDate === material.sessionDate &&
          entry.value.material.windowEndMs === material.windowEndMs &&
          technicalInputsDominate(entry.value, feature)),
    )
  )
    return state
  const incoming: ObservedFeature<TechnicalMarketFeature> = {
    value: feature,
    availableAtMs,
    sequence: state.sequence,
    recordHash: hash,
    topic: record.topic,
    partition: record.partition,
    offset: record.offset,
  }
  const features = retainTechnicalFeatures([...retained, incoming])
  return {
    ...state,
    technicalFeatureArrival: incoming,
    technicalFeatures: new Map(state.technicalFeatures).set(material.symbol, features),
  }
}

export interface MutableTechnicalHost extends MutableProjectionHost {
  setTechnicalTopic(topic: string): void
  getTechnicalFeatures(symbol: string): readonly ObservedFeature<TechnicalMarketFeature>[] | undefined
  setTechnicalFeatures(symbol: string, features: readonly ObservedFeature<TechnicalMarketFeature>[]): void
  allTechnicalFeatureValues(): IterableIterator<readonly ObservedFeature<TechnicalMarketFeature>[]>
  setTechnicalFeatureArrival(arrival: ObservedFeature<TechnicalMarketFeature> | null): void
  appendTechnicalRejection(
    rejection: TechnicalInputRejection,
    compareObs: (
      left: Pick<TechnicalInputRejection, 'availableAtMs' | 'sequence'>,
      right: Pick<TechnicalInputRejection, 'availableAtMs' | 'sequence'>,
    ) => number,
  ): void
}

/** Single-owner live technical feature updater with zero Map cloning when not CoW-shared. */
export const incorporateTechnicalRecordMutable = (
  host: MutableTechnicalHost,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
  recordedAtMs = availableAtMs,
): LiveIncorporationResult => {
  const rejectWith = (reason: string, sequenceChanged: boolean): LiveIncorporationResult => {
    host.setTechnicalFeatureArrival(null)
    host.appendTechnicalRejection(
      {
        availableAtMs,
        sequence: host.getSequence(),
        topic: record.topic,
        partition: record.partition,
        offset: record.offset,
        reason,
      },
      compareObservation,
    )
    return sequenceChanged ? LIVE_REJECTED_TECHNICAL_SEQ_CHANGED : LIVE_REJECTED_TECHNICAL_UNCHANGED
  }
  if (
    !Number.isSafeInteger(record.partition) ||
    record.partition < 0 ||
    record.partition > 2_147_483_647 ||
    !/^(0|[1-9][0-9]*)$/.test(record.offset) ||
    BigInt(record.offset) > 9_223_372_036_854_775_807n ||
    !Number.isSafeInteger(availableAtMs) ||
    availableAtMs < 0 ||
    !Number.isSafeInteger(recordedAtMs) ||
    recordedAtMs < 0
  )
    return rejectWith('invalid-technical-transport', false)
  const key = `${record.topic}:${record.partition}`
  const hash = utf8KafkaRecordSha256(record)
  const priorOffset = host.getOffset(key)
  if (priorOffset !== undefined && BigInt(record.offset) <= BigInt(priorOffset)) {
    let retained: ObservedFeature<TechnicalMarketFeature> | undefined
    for (const entries of host.allTechnicalFeatureValues()) {
      for (const value of entries) {
        if (value.topic === record.topic && value.partition === record.partition && value.offset === record.offset) {
          retained = value
          break
        }
      }
      if (retained !== undefined) break
    }
    return retained !== undefined && retained.recordHash !== hash
      ? rejectWith('conflicting-immutable-technical-record', false)
      : LIVE_IGNORED_UNCHANGED
  }
  const sequence = host.advanceSequenceAndOffset(key, record.offset, universe)
  host.setTechnicalTopic(record.topic)
  const parsed = Result.try({ try: (): unknown => JSON.parse(record.value), catch: () => 'invalid-json' }).pipe(
    Result.flatMap(decodeTechnicalMarketFeature),
  )
  if (Result.isFailure(parsed)) return rejectWith('invalid-technical-feature', true)
  const feature = parsed.success
  const material = feature.material
  if (
    material.universeId !== universe.universeId ||
    material.universeSymbolHash !== universe.universeSymbolHash ||
    !universe.symbols.includes(material.symbol) ||
    material.inputs.some((input) => input.sourceTopic !== universe.topics.bars) ||
    feature.computedAtMs > recordedAtMs + marketFeatureClockSkewAllowanceMs ||
    (record.timestampMs !== undefined &&
      (!Number.isSafeInteger(record.timestampMs) ||
        Math.abs(record.timestampMs - feature.computedAtMs) > marketFeatureClockSkewAllowanceMs))
  )
    return rejectWith('technical-identity-or-availability', true)
  const retained = host.getTechnicalFeatures(material.symbol) ?? []
  if (
    retained.some(
      (entry) =>
        entry.value.featureId === feature.featureId ||
        (entry.value.material.sessionDate === material.sessionDate &&
          entry.value.material.windowEndMs === material.windowEndMs &&
          technicalInputsDominate(entry.value, feature)),
    )
  )
    return LIVE_IGNORED_SEQ_CHANGED
  const incoming: ObservedFeature<TechnicalMarketFeature> = {
    value: feature,
    availableAtMs,
    sequence,
    recordHash: hash,
    topic: record.topic,
    partition: record.partition,
    offset: record.offset,
  }
  const features = retainTechnicalFeatures([...retained, incoming])
  host.setTechnicalFeatureArrival(incoming)
  host.setTechnicalFeatures(material.symbol, features)
  return LIVE_ACCEPTED_DATA
}

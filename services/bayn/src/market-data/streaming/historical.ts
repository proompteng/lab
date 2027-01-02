import { SimulatedSnapshotSourceSchema } from './evidence-schema'
import { Data, Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../../hash'
import { sha256 } from '../../hash'
import { CaptureDisposition, OriginalKafkaTransportSchema, restoreKafkaTransportTimestamp } from './transport-evidence'
import { kafkaCaptureDisposition } from './kafka'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../../schemas'
import type { IntradayQuote } from '../intraday/model'
import {
  emptyStreamingProjection,
  incorporateSimulatedMarketRecordWithQuote,
  topicPartitionKey,
  type ObservedMarketValue,
} from './projection'
import { MarketKind } from '../../instruments'
import {
  expectedKafkaRecordValue,
  marketSourceKind,
  MarketSourcesSchema,
  marketSourceForTopic,
  type MarketSource,
  type MarketSources,
} from './raw-events'

const ArrivalFields = {
  availableAtMs: NonNegativeIntegerSchema,
  record: Schema.Struct({
    topic: StrictNonEmptyStringSchema,
    partition: NonNegativeIntegerSchema,
    offset: UnsignedMicrosSchema,
    value: Schema.String,
    timestampMs: Schema.optionalKey(NonNegativeIntegerSchema),
  }),
}
const OriginalArrivalReceiptSchema = Schema.Struct({
  captureId: StrictNonEmptyStringSchema,
  consumerEpoch: StrictNonEmptyStringSchema,
  sequence: PositiveIntegerSchema,
  consumerSequence: PositiveIntegerSchema,
  projectionSequence: NonNegativeIntegerSchema,
  disposition: Schema.Enum(CaptureDisposition),
  tombstone: Schema.Boolean,
  rawValueSha256: Schema.NullOr(Sha256Schema),
  rawByteLength: Schema.NullOr(NonNegativeIntegerSchema),
  reason: Schema.optionalKey(StrictNonEmptyStringSchema),
})
export const OriginalMarketArrivalV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.original-market-arrival.v2'),
  ...ArrivalFields,
  originalTransport: OriginalKafkaTransportSchema,
  rawValueBase64: Schema.NullOr(Schema.String),
  receipt: OriginalArrivalReceiptSchema,
})
const OriginalArrivalV3CommonFields = {
  schemaVersion: Schema.Literal('bayn.original-market-arrival.v3'),
  availableAtMs: NonNegativeIntegerSchema,
  record: Schema.Struct({
    topic: StrictNonEmptyStringSchema,
    partition: NonNegativeIntegerSchema,
    offset: UnsignedMicrosSchema,
  }),
  originalTransport: OriginalKafkaTransportSchema,
  receipt: OriginalArrivalReceiptSchema,
}
export const OriginalMarketArrivalV3Schema = Schema.Union([
  Schema.Struct({
    ...OriginalArrivalV3CommonFields,
    rawEncoding: Schema.Literals(['utf8', 'base64']),
    rawValue: Schema.String,
  }),
  Schema.Struct({
    ...OriginalArrivalV3CommonFields,
    rawEncoding: Schema.Literal('tombstone'),
    rawValue: Schema.Null,
  }),
])
export const SuppliedMarketArrivalSchema = Schema.Struct(ArrivalFields)
export type SuppliedMarketArrival = typeof SuppliedMarketArrivalSchema.Type
export const HistoricalMarketArrivalSchema = Schema.Union([
  SuppliedMarketArrivalSchema,
  OriginalMarketArrivalV2Schema,
  OriginalMarketArrivalV3Schema,
])
export type HistoricalMarketArrival = typeof HistoricalMarketArrivalSchema.Type
export type OriginalMarketArrivalV2 = typeof OriginalMarketArrivalV2Schema.Type
export type OriginalMarketArrivalV3 = typeof OriginalMarketArrivalV3Schema.Type
export type OriginalMarketArrival = OriginalMarketArrivalV2 | OriginalMarketArrivalV3

export const isOriginalMarketArrival = (event: HistoricalMarketArrival): event is OriginalMarketArrival =>
  'schemaVersion' in event &&
  (event.schemaVersion === 'bayn.original-market-arrival.v2' ||
    event.schemaVersion === 'bayn.original-market-arrival.v3')

export interface VerifiedOriginalArrivalPayload {
  readonly rawBytes: Buffer | null
  readonly value: string
}

export const verifyOriginalMarketArrivalPayload = (
  arrival: OriginalMarketArrival,
  source: MarketSource | undefined,
): VerifiedOriginalArrivalPayload | undefined => {
  if (arrival.schemaVersion === 'bayn.original-market-arrival.v2') {
    if (arrival.record.timestampMs !== undefined) return undefined
    const rawBytes = arrival.rawValueBase64 === null ? null : Buffer.from(arrival.rawValueBase64, 'base64')
    if (rawBytes === null) {
      if (
        !arrival.receipt.tombstone ||
        arrival.record.value !== '' ||
        arrival.receipt.rawValueSha256 !== null ||
        arrival.receipt.rawByteLength !== null
      )
        return undefined
      return { rawBytes: null, value: '' }
    }
    if (
      arrival.receipt.tombstone ||
      rawBytes.toString('base64') !== arrival.rawValueBase64 ||
      sha256(rawBytes) !== arrival.receipt.rawValueSha256 ||
      rawBytes.byteLength !== arrival.receipt.rawByteLength
    )
      return undefined
    const expectedValue = expectedKafkaRecordValue(rawBytes, source, arrival.record.topic)
    if (expectedValue !== arrival.record.value) return undefined
    return { rawBytes, value: expectedValue }
  }
  if (arrival.rawEncoding === 'tombstone') {
    if (
      arrival.rawValue !== null ||
      !arrival.receipt.tombstone ||
      arrival.receipt.rawValueSha256 !== null ||
      arrival.receipt.rawByteLength !== null
    )
      return undefined
    return { rawBytes: null, value: '' }
  }
  if (arrival.receipt.tombstone) return undefined
  const rawBytes =
    arrival.rawEncoding === 'utf8' ? Buffer.from(arrival.rawValue, 'utf8') : Buffer.from(arrival.rawValue, 'base64')
  const canonicalEncoded = arrival.rawEncoding === 'utf8' ? rawBytes.toString('utf8') : rawBytes.toString('base64')
  if (
    canonicalEncoded !== arrival.rawValue ||
    rawBytes.byteLength !== arrival.receipt.rawByteLength ||
    sha256(rawBytes) !== arrival.receipt.rawValueSha256
  )
    return undefined
  return { rawBytes, value: expectedKafkaRecordValue(rawBytes, source, arrival.record.topic) }
}
const decodeHistoricalMarketArrival = Schema.decodeUnknownResult(HistoricalMarketArrivalSchema, strictParseOptions)

/** Explicit counterfactual delivery; computedAt and the published payload are never rewritten. */
export const HistoricalStreamingInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.historical-market-arrivals.v1'),
  runId: Sha256Schema,
  deliveryModel: Schema.Struct({
    schemaVersion: Schema.Literal('bayn.supplied-arrival-times.v1'),
    description: StrictNonEmptyStringSchema,
    tieBreak: Schema.Literal('availability-topic-partition-offset'),
  }),
  regeneratedFeatures: Schema.optionalKey(
    Schema.Struct({
      runId: Sha256Schema,
      recordedAtMs: NonNegativeIntegerSchema,
    }),
  ),
  observedAtMs: NonNegativeIntegerSchema,
  events: Schema.Array(HistoricalMarketArrivalSchema).check(Schema.isMaxLength(500_000)),
})

export class HistoricalMarketArrivalFailure extends Data.TaggedError('HistoricalMarketArrivalFailure')<{
  readonly message: string
  readonly topic: string
  readonly partition: number
  readonly offset: string
}> {}

export const replayHistoricalMarketArrivals = (input: unknown, marketSources: MarketSources) =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(HistoricalStreamingInputSchema, strictParseOptions)(input)
    const original = decoded.events.find((event) => 'receipt' in event)
    if (original !== undefined)
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'Original receipts require the ordered cursor and cannot claim the legacy delivery model',
          topic: original.record.topic,
          partition: original.record.partition,
          offset: original.record.offset,
        }),
      )
    const inputHash = yield* canonicalHashV1Result({ input: decoded, marketSources })
    const events = [...decoded.events].sort((a, b) => compareArrivalPositions(arrivalPosition(a), arrivalPosition(b)))
    const cursor = yield* createHistoricalMarketCursor(
      decoded.runId,
      marketSources,
      decoded.regeneratedFeatures?.recordedAtMs,
    )
    // Validate the entire supplied ordering, including records after this observation.
    const offsets = new Map<string, bigint>()
    for (const event of events) {
      const { record } = event
      const key = topicPartitionKey(record.topic, record.partition)
      const offset = BigInt(record.offset)
      const previous = offsets.get(key)
      if (previous !== undefined && offset < previous)
        return yield* Result.fail(
          new HistoricalMarketArrivalFailure({
            message: 'Simulated availability reverses Kafka partition offsets',
            topic: record.topic,
            partition: record.partition,
            offset: record.offset,
          }),
        )
      offsets.set(key, offset)
    }
    let current: HistoricalMarketCursor = cursor
    for (const event of events) {
      if (event.availableAtMs > decoded.observedAtMs) break
      current = yield* advanceHistoricalMarketCursor(current, event)
    }
    const projection = current.projection
    return {
      schemaVersion: 'bayn.historical-market-replay.v1' as const,
      evidenceMode: 'simulated-consumer-availability' as const,
      runId: decoded.runId,
      inputHash,
      deliveryModel: decoded.deliveryModel,
      regeneratedFeatures: decoded.regeneratedFeatures,
      observedAtMs: decoded.observedAtMs,
      projection,
    }
  })

type OriginalArrival = Extract<HistoricalMarketArrival, { readonly schemaVersion: string }>
type HistoricalArrivalPosition = Pick<HistoricalMarketArrival, 'availableAtMs'> &
  Pick<HistoricalMarketArrival['record'], 'topic' | 'partition' | 'offset'> & {
    readonly receipt?: OriginalArrival['receipt']
  }

export const arrivalPosition = (event: HistoricalMarketArrival): HistoricalArrivalPosition => ({
  availableAtMs: event.availableAtMs,
  topic: event.record.topic,
  partition: event.record.partition,
  offset: event.record.offset,
  ...('receipt' in event ? { receipt: event.receipt } : {}),
})
export const compareArrivalPositions = (a: HistoricalArrivalPosition, b: HistoricalArrivalPosition): number => {
  if (a.availableAtMs !== b.availableAtMs) return a.availableAtMs - b.availableAtMs
  if (a.receipt !== undefined && b.receipt !== undefined) return a.receipt.sequence - b.receipt.sequence
  if (a.topic !== b.topic) return a.topic < b.topic ? -1 : 1
  if (a.partition !== b.partition) return a.partition - b.partition
  return BigInt(a.offset) < BigInt(b.offset) ? -1 : BigInt(a.offset) > BigInt(b.offset) ? 1 : 0
}

/** Incremental state accepts already ordered arrivals without retaining the source file. */
export interface HistoricalMarketCursor {
  readonly source?: typeof SimulatedSnapshotSourceSchema.Type
  readonly runId: string
  readonly marketSources: MarketSources
  readonly regeneratedFeaturesRecordedAtMs?: number
  readonly regeneratedTechnicalFeaturesRecordedAtMs?: number
  readonly projection: ReturnType<typeof emptyStreamingProjection>
  readonly processedRecords: number
  readonly suppliedOffsets: ReadonlyMap<string, string>
  readonly lastArrival: HistoricalArrivalPosition | null
}

export const createHistoricalMarketCursor = (
  runId: string,
  inputSources: MarketSources,
  regeneratedFeaturesRecordedAtMs?: number,
  source?: typeof SimulatedSnapshotSourceSchema.Type,
) =>
  Result.gen(function* () {
    yield* Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(runId)
    const marketSources = yield* Schema.decodeUnknownResult(MarketSourcesSchema, strictParseOptions)(inputSources)
    const technicalTopics = marketSources.flatMap((source) =>
      source.topics.technicalFeatures === undefined ? [] : [source.topics.technicalFeatures],
    )
    if (technicalTopics.length > 1)
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'A replay projection supports one native technical feature topic',
          topic: technicalTopics.join(','),
          partition: 0,
          offset: '0',
        }),
      )
    const cryptoTaSource = marketSources.find(
      (source) => marketSourceKind(source) === MarketKind.Crypto && source.topics.taSignals !== undefined,
    )
    if (cryptoTaSource !== undefined)
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'TA signals are restricted to equity market sources',
          topic: cryptoTaSource.topics.taSignals ?? '',
          partition: 0,
          offset: '0',
        }),
      )
    const taSignalsTopics = marketSources.flatMap((source) =>
      source.topics.taSignals === undefined ? [] : [source.topics.taSignals],
    )
    if (taSignalsTopics.length > 1)
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'A replay projection supports one native TA signal topic',
          topic: taSignalsTopics.join(','),
          partition: 0,
          offset: '0',
        }),
      )
    const sourcesHash = yield* canonicalHashV1Result(marketSources)
    if (regeneratedFeaturesRecordedAtMs !== undefined)
      yield* Schema.decodeUnknownResult(NonNegativeIntegerSchema, strictParseOptions)(regeneratedFeaturesRecordedAtMs)
    const provenance =
      source === undefined
        ? undefined
        : yield* Schema.decodeUnknownResult(
            SimulatedSnapshotSourceSchema.check(
              Schema.makeFilter(
                (value) =>
                  value.runId === runId &&
                  Result.getOrElse(canonicalHashV1Result(value.marketSources), () => '') === sourcesHash &&
                  value.regeneratedFeaturesRecordedAtMs === regeneratedFeaturesRecordedAtMs &&
                  (value.regeneratedTechnicalFeaturesRecordedAtMs === undefined || technicalTopics.length === 1),
              ),
            ),
            strictParseOptions,
          )(source)
    return {
      ...(provenance === undefined ? {} : { source: provenance }),
      runId,
      marketSources,
      ...(regeneratedFeaturesRecordedAtMs === undefined ? {} : { regeneratedFeaturesRecordedAtMs }),
      ...(provenance?.regeneratedTechnicalFeaturesRecordedAtMs === undefined
        ? {}
        : { regeneratedTechnicalFeaturesRecordedAtMs: provenance.regeneratedTechnicalFeaturesRecordedAtMs }),
      projection: {
        ...emptyStreamingProjection(
          `historical-${runId}`,
          technicalTopics[0],
          marketSources.find((source) => source.topics.webullBars !== undefined)?.topics.webullBars,
          taSignalsTopics[0],
        ),
        availabilityMode: 'simulated',
      },
      processedRecords: 0,
      suppliedOffsets: new Map<string, string>(),
      lastArrival: null,
    } satisfies HistoricalMarketCursor
  })

export const advanceHistoricalMarketCursorWithQuote = (cursor: HistoricalMarketCursor, input: unknown) =>
  Result.gen(function* () {
    const event = yield* decodeHistoricalMarketArrival(input)
    const { record } = event
    const last = cursor.lastArrival
    const receipt = 'receipt' in event ? event.receipt : undefined
    const original = isOriginalMarketArrival(event) ? event : undefined
    const model = cursor.source?.deliveryModel
    const originalModel = model?.schemaVersion === 'bayn.original-capture-arrivals.v1' ? model : undefined
    if (
      (receipt !== undefined && originalModel === undefined) ||
      (originalModel !== undefined &&
        (original === undefined ||
          receipt?.captureId !== originalModel.captureId ||
          receipt.consumerEpoch !== originalModel.consumerEpoch)) ||
      (last !== null &&
        ((receipt === undefined) !== (last.receipt === undefined) ||
          (receipt !== undefined &&
            last.receipt !== undefined &&
            (receipt.captureId !== last.receipt.captureId ||
              receipt.consumerEpoch !== last.receipt.consumerEpoch ||
              receipt.sequence <= last.receipt.sequence))))
    )
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'Original receipt order cannot mix captures, consumer epochs, or legacy delivery models',
          topic: record.topic,
          partition: record.partition,
          offset: record.offset,
        }),
      )
    const partitionKey = topicPartitionKey(record.topic, record.partition)
    const offset = cursor.suppliedOffsets.get(partitionKey)
    const position = arrivalPosition(event)
    const order = last === null ? 1 : compareArrivalPositions(position, last)
    if (order < 0 || (offset !== undefined && BigInt(record.offset) < BigInt(offset)))
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'Historical arrivals must preserve availability order and Kafka partition offsets',
          topic: record.topic,
          partition: record.partition,
          offset: record.offset,
        }),
      )
    let projection = cursor.projection
    let acceptedQuote: ObservedMarketValue<IntradayQuote> | null = null
    const universe = marketSourceForTopic(cursor.marketSources, record.topic)
    if (universe === undefined)
      return yield* Result.fail(
        new HistoricalMarketArrivalFailure({
          message: 'Arrival topic is absent from the frozen market sources',
          topic: record.topic,
          partition: record.partition,
          offset: record.offset,
        }),
      )
    if (isOriginalMarketArrival(event)) {
      const verified = verifyOriginalMarketArrivalPayload(event, universe)
      const priorConsumerSequence =
        last?.receipt !== undefined && 'consumerSequence' in last.receipt ? last.receipt.consumerSequence : 0
      if (
        verified === undefined ||
        event.receipt.consumerSequence !== priorConsumerSequence + 1 ||
        (originalModel !== undefined && event.receipt.consumerSequence > originalModel.finalConsumerSequence)
      )
        return yield* Result.fail(
          new HistoricalMarketArrivalFailure({
            message: 'Original arrival lost its exact bytes, timestamp or delivered sequence',
            topic: record.topic,
            partition: record.partition,
            offset: record.offset,
          }),
        )
      if (!event.receipt.tombstone && event.receipt.reason !== 'assignment-invalidated') {
        const timestampMs = restoreKafkaTransportTimestamp(event.originalTransport)
        const incorporated = incorporateSimulatedMarketRecordWithQuote(
          cursor.projection,
          { ...event.record, value: verified.value, ...(timestampMs === undefined ? {} : { timestampMs }) },
          universe,
          event.availableAtMs,
        )
        projection = incorporated.projection
        acceptedQuote = incorporated.acceptedQuote
      }
      const disposition = event.receipt.tombstone
        ? CaptureDisposition.Rejected
        : event.receipt.reason === 'assignment-invalidated'
          ? CaptureDisposition.Ignored
          : kafkaCaptureDisposition(cursor.projection, projection)
      if (projection.sequence !== event.receipt.projectionSequence || disposition !== event.receipt.disposition)
        return yield* Result.fail(
          new HistoricalMarketArrivalFailure({
            message: 'Original arrival does not reproduce its captured reducer disposition or sequence',
            topic: record.topic,
            partition: record.partition,
            offset: record.offset,
          }),
        )
    } else {
      const incorporated = incorporateSimulatedMarketRecordWithQuote(
        cursor.projection,
        event.record,
        universe,
        event.availableAtMs,
        cursor.regeneratedFeaturesRecordedAtMs ?? event.availableAtMs,
        cursor.regeneratedTechnicalFeaturesRecordedAtMs ?? event.availableAtMs,
      )
      projection = incorporated.projection
      acceptedQuote = incorporated.acceptedQuote
    }
    return {
      cursor: {
        ...cursor,
        projection,
        processedRecords: cursor.processedRecords + 1,
        suppliedOffsets: new Map(cursor.suppliedOffsets).set(partitionKey, record.offset),
        lastArrival: position,
      } satisfies HistoricalMarketCursor,
      acceptedQuote,
    }
  })

export const advanceHistoricalMarketCursor = (cursor: HistoricalMarketCursor, input: unknown) =>
  Result.map(advanceHistoricalMarketCursorWithQuote(cursor, input), ({ cursor: nextCursor }) => nextCursor)

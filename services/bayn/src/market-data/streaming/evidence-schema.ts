import { BarPublicationPolicy } from '../intraday/bar-publication'
import { IntradayBarRowSchema } from '../intraday/rows'
import { Schema } from 'effect'

import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
} from '../../schemas'
import { TechnicalMarketFeatureSchema } from '../features/technical-contract'
import { NativeMarketFeatureSchema } from '../features/native-feature'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import { MarketSourcesSchema } from './raw-events'
import { TaSignalsSnapshotEvidenceSchema } from './ta-signals-projection'
import { WebullSnapshotEvidenceSchema } from './webull-projection'

const PositionFields = { topic: StrictNonEmptyStringSchema, partition: NonNegativeIntegerSchema }
const Timestamp = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(253402300799999))
const BootstrapSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.kafka-bootstrap.v1'),
  epoch: StrictNonEmptyStringSchema,
  observedAtMs: Timestamp,
  lowerTimestampMs: Timestamp,
  timestampPolicy: Schema.Enum(KafkaBootstrapTimestampPolicy),
  partitions: Schema.Array(
    Schema.Struct({
      ...PositionFields,
      logStartOffset: UnsignedMicrosSchema,
      startOffset: UnsignedMicrosSchema,
      endOffset: UnsignedMicrosSchema,
    }),
  ).check(Schema.isMinLength(1)),
})
export const TechnicalSnapshotEvidenceSchema = Schema.Struct({
  topic: StrictNonEmptyStringSchema,
  features: Schema.Array(
    Schema.Struct({
      ...PositionFields,
      offset: UnsignedMicrosSchema,
      availableAtMs: Timestamp,
      sequence: PositiveIntegerSchema,
      value: TechnicalMarketFeatureSchema,
    }),
  ),
  unavailableSymbols: Schema.Array(StrictNonEmptyStringSchema),
})
const StreamingRecordReceiptSchema = Schema.Struct({
  sourceTopic: StrictNonEmptyStringSchema,
  sourcePartition: NonNegativeIntegerSchema,
  sourceOffset: UnsignedMicrosSchema,
  availableAtMs: Timestamp,
  sequence: PositiveIntegerSchema,
  contentHash: Sha256Schema,
})
const CutFields = {
  barPublicationPolicy: Schema.Literal(BarPublicationPolicy.ObservedHistory),
  technical: Schema.optionalKey(TechnicalSnapshotEvidenceSchema),
  webull: Schema.optionalKey(WebullSnapshotEvidenceSchema),
  taSignals: Schema.optionalKey(TaSignalsSnapshotEvidenceSchema),
  positions: Schema.Array(Schema.Struct({ ...PositionFields, offset: UnsignedMicrosSchema })).check(
    Schema.isMinLength(1),
  ),
  sequence: NonNegativeIntegerSchema,
  records: Schema.Array(StreamingRecordReceiptSchema),
  barPublications: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        row: IntradayBarRowSchema,
        receipt: StreamingRecordReceiptSchema,
      }),
    ).check(Schema.isMinLength(1)),
  ),
  features: Schema.Array(
    Schema.Struct({
      ...PositionFields,
      offset: UnsignedMicrosSchema,
      availableAtMs: Timestamp,
      sequence: PositiveIntegerSchema,
      value: NativeMarketFeatureSchema,
    }),
  ),
} as const

export const StreamingSnapshotEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.streaming-input-cut.v1'),
  bootstrap: BootstrapSchema,
  ...CutFields,
})

export const OriginalCaptureDeliverySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.original-capture-arrivals.v1'),
  description: StrictNonEmptyStringSchema,
  tieBreak: Schema.Literal('availability-receipt-sequence'),
  captureId: StrictNonEmptyStringSchema,
  consumerEpoch: StrictNonEmptyStringSchema,
  exportManifestHash: Sha256Schema,
  intervalReceiptHash: Sha256Schema,
  finalConsumerSequence: NonNegativeIntegerSchema,
})

export const SimulatedSnapshotSourceSchema = Schema.Struct({
  runId: Sha256Schema,
  sourceManifestHash: Sha256Schema,
  deliveryModel: Schema.Union([
    Schema.Struct({
      schemaVersion: Schema.Literal('bayn.supplied-arrival-times.v1'),
      description: StrictNonEmptyStringSchema,
      tieBreak: Schema.Literal('availability-topic-partition-offset'),
    }),
    OriginalCaptureDeliverySchema,
  ]),
  marketSources: MarketSourcesSchema,
  regeneratedFeaturesRecordedAtMs: Schema.optionalKey(Timestamp),
  regeneratedTechnicalFeaturesRecordedAtMs: Schema.optionalKey(Timestamp),
})
export const SimulatedSnapshotEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.simulated-input-cut.v2'),
  ...SimulatedSnapshotSourceSchema.fields,
  ...CutFields,
})

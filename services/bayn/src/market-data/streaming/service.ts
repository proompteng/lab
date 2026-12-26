import { Effect, Layer, Result } from 'effect'
import { PgClient } from '@effect/sql-pg'

import { operationalError } from '../../errors'
import { canonicalJsonEqualV1 } from '../../hash'
import { marketDataOperationError } from '../errors'
import { IntradayMarketData, type IntradayMarketDataService, type IntradaySnapshotQuery } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { KafkaMarketProjection } from './kafka'
import {
  recoverStreamingSnapshotReference,
  streamingSnapshotReference,
  type StreamingVerifiedSnapshotReference,
} from './reference'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot, isOwnedMarketSnapshot } from './snapshot'
import { snapshotCutMeasurement, snapshotFailureMeasurement } from './telemetry'

const copyReference = (reference: StreamingVerifiedSnapshotReference): StreamingVerifiedSnapshotReference =>
  Object.freeze({ ...reference, manifest: structuredClone(reference.manifest) })

export const StreamingIntradayMarketDataLive = Layer.effect(
  IntradayMarketData,
  Effect.gen(function* () {
    const kafka = yield* KafkaMarketProjection
    const postgres = yield* PgClient.PgClient
    const observed = new Map<string, StreamingVerifiedSnapshotReference>()
    const loadSnapshot = (query: IntradaySnapshotQuery) =>
      Effect.gen(function* () {
        const snapshot =
          kafka.readSnapshot !== undefined
            ? yield* kafka
                .readSnapshot(query)
                .pipe(
                  Effect.mapError((cause) =>
                    marketDataOperationError(
                      'load',
                      cause._tag === 'KafkaMarketFailure'
                        ? 'Kafka market projection is not ready'
                        : 'Streaming snapshot verification failed',
                      cause,
                    ),
                  ),
                )
            : yield* Effect.gen(function* () {
                const cut = yield* kafka
                  .read(query)
                  .pipe(
                    Effect.mapError((cause) =>
                      marketDataOperationError(
                        'load',
                        cause._tag === 'KafkaMarketFailure'
                          ? 'Kafka market projection is not ready'
                          : 'Streaming snapshot verification failed',
                        cause,
                      ),
                    ),
                  )
                return yield* Effect.fromResult(constructStreamingSnapshot(cut, query)).pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning('Streaming market snapshot rejected').pipe(
                      Effect.annotateLogs(snapshotFailureMeasurement(cause, query, cut.projection)),
                      Effect.annotateLogs({ inputCut: snapshotCutMeasurement(cut, query) }),
                    ),
                  ),
                  Effect.mapError((cause) =>
                    marketDataOperationError('load', 'Streaming snapshot verification failed', cause),
                  ),
                )
              })
        observed.set(snapshot.manifest.snapshotId, streamingSnapshotReference(snapshot))
        if (observed.size > 32) {
          const oldest = observed.keys().next()
          if (oldest.done !== true) observed.delete(oldest.value)
        }
        return snapshot
      })
    const verifyReference: IntradayMarketDataService['verifyReference'] = (snapshot) =>
      Effect.gen(function* () {
        const manifest = snapshot.manifest
        if (manifest.schemaVersion !== 'bayn.streaming-market-snapshot.v1')
          return yield* operationalError({
            component: 'market-data',
            operation: 'load',
            message: 'Live market data requires a captured Kafka snapshot',
          })
        const cached = observed.get(manifest.snapshotId)
        const captured = cached?.manifest.contentHash === manifest.contentHash ? cached : undefined
        if (captured !== undefined && isOwnedMarketSnapshot(snapshot)) return copyReference(captured)
        const replay = persistIntradayRecordRows(snapshot).pipe(
          Result.flatMap((rows) => reproduceStreamingSnapshot(manifest, rows)),
        )
        if (Result.isFailure(replay))
          return yield* operationalError({
            component: 'market-data',
            operation: 'load',
            message: 'Streaming snapshot evidence does not reproduce its recorded cut',
            cause: replay.failure,
          })
        if (!canonicalJsonEqualV1(snapshot.latestQuotes, replay.success.latestQuotes))
          return yield* operationalError({
            component: 'market-data',
            operation: 'load',
            message: 'Streaming snapshot pricing differs from its recorded cut',
          })
        if (captured !== undefined) return copyReference(captured)
        return yield* recoverStreamingSnapshotReference(manifest).pipe(
          Effect.provideService(PgClient.PgClient, postgres),
        )
      })
    return {
      check: kafka.check.pipe(
        Effect.tapError((cause) =>
          kafka.status.pipe(
            Effect.flatMap((status) =>
              Effect.logWarning('Execution market projection check failed', {
                epoch: status.epoch,
                ready: status.ready,
                sequence: status.sequence,
                operation: cause.operation,
                reason: cause.message,
              }),
            ),
          ),
        ),
        Effect.mapError((cause) => marketDataOperationError('check', 'Kafka projection is rebuilding', cause)),
      ),
      hasEntryFeature: (query) =>
        kafka
          .hasEntryFeature(query)
          .pipe(
            Effect.mapError((cause) => marketDataOperationError('load', 'Kafka market projection is not ready', cause)),
          ),
      loadSnapshot,
      verifyReference,
    } satisfies IntradayMarketDataService
  }),
)

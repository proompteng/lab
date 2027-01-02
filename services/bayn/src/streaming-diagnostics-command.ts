import { jevMarketForFeed } from './jev/markets'
import { nativeFeatureMatchesBars, rollingWindowStartMs } from './market-data/features/native-feature'
import { observedBarsAt, type StreamingProjection } from './market-data/streaming/projection'
import { compressionsAlgorithms } from '@platformatic/kafka'
import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Data, Effect, FileSystem, Layer, Logger, Result, Schedule, Schema, Stdio, Stream } from 'effect'
import { SnapshotManifestFields } from './market-data/streaming/manifest-schema'
import { diagnoseStreamingInputs } from './market-data/streaming/inputs'
import { readStreamingHftOfiBuckets } from './market-data/streaming/snapshot'
import { SymbolSchema, strictParseOptions } from './schemas'
import { verifyIntradaySnapshotQuery } from './market-data/intraday/verification'
import type { IntradaySnapshotQuery } from './market-data/intraday/model'
import { kafkaMarketConfig } from './config/source'
import { canonicalJsonV1Result } from './hash'

import {
  isTechnicalFeatureV4,
  technicalFeatureInputCount,
  technicalFeatureMatchesBars,
} from './market-data/features/technical-contract'
import { technicalReceiptAvailableAt } from './market-data/streaming/technical-projection'
import { selectWebullBars } from './market-data/streaming/webull-projection'
import { makeKafkaMarketProjection, type KafkaMarketConfig } from './market-data/streaming/kafka'
import { kafkaBootstrapDeadlineMs } from './market-data/streaming/bootstrap'
import type { MarketSource } from './market-data/streaming/raw-events'

class StreamingDiagnosticsFailure extends Data.TaggedError('StreamingDiagnosticsFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const summarizeStreamingSymbol = (projection: StreamingProjection, symbol: string, observedAtMs: number) => {
  const flow = readStreamingHftOfiBuckets(projection, symbol, new Date(observedAtMs).toISOString(), {
    observedAtMs,
    bucketDurationMs: 5_000,
  })
  const allBars = (projection.bars.get(symbol) ?? []).filter((entry) => entry.availableAtMs <= observedAtMs)
  const features = (projection.features.get(symbol) ?? []).filter((entry) => entry.availableAtMs <= observedAtMs)
  const technicalFeatures = (projection.technicalFeatures.get(symbol) ?? []).filter(
    (entry) => entry.availableAtMs <= observedAtMs,
  )
  const matches = features.filter(({ value }) => {
    const bars = observedBarsAt(
      projection,
      symbol,
      BigInt(rollingWindowStartMs(value)) * 1_000_000n,
      BigInt(value.material.windowEndMs) * 1_000_000n,
      observedAtMs,
    ).map(({ value: bar }) => bar)
    const match = nativeFeatureMatchesBars(value, bars)
    return Result.isSuccess(match) && match.success
  })
  const technicalMatches = technicalFeatures.filter((candidate) => {
    if (!technicalReceiptAvailableAt(projection, candidate, observedAtMs)) return false
    const { value } = candidate
    const v4 = isTechnicalFeatureV4(value)
    const startMs = v4
      ? value.material.windowStartMs
      : Math.max(value.material.windowStartMs, value.material.windowEndMs - 30 * 60_000)
    const bars = observedBarsAt(
      projection,
      symbol,
      BigInt(startMs) * 1_000_000n,
      BigInt(value.material.windowEndMs) * 1_000_000n,
      observedAtMs,
    ).map((entry) => entry.value)
    if (!v4 && bars.length !== 30) return false
    const match = technicalFeatureMatchesBars(value, bars, startMs)
    return Result.isSuccess(match) && match.success
  })
  return {
    symbol,
    ...(projection.technicalTopic === undefined
      ? {}
      : {
          technical: {
            topic: projection.technicalTopic,
            retainedFeatures: technicalFeatures.length,
            matchedFeatures: technicalMatches.map(({ value, availableAtMs, topic, partition, offset }) => ({
              featureId: value.featureId,
              windowEndMs: value.material.windowEndMs,
              computedAtMs: value.computedAtMs,
              availableAtMs,
              topic,
              partition,
              offset,
              matchedRawBars: isTechnicalFeatureV4(value) ? technicalFeatureInputCount(value) : 30,
              values: value.material.values,
            })),
          },
        }),
    ...(projection.webull.topic === undefined
      ? {}
      : {
          webull: {
            topic: projection.webull.topic,
            retainedBars: projection.webull.bars.get(symbol)?.length ?? 0,
            completedMinute: selectWebullBars(
              projection.webull,
              [symbol],
              Math.floor(observedAtMs / 60_000) * 60_000,
              observedAtMs,
            ).map((bar) => ({
              value: bar.value,
              captureId: bar.captureId,
              availableAtMs: bar.delivery.availableAtMs,
              sourcePartition: bar.delivery.record.partition,
              sourceOffset: bar.delivery.record.offset,
              availabilityLagMs: bar.delivery.availableAtMs - bar.value.startMs - 60_000,
            })),
          },
        }),
    ...(projection.taSignals.topic === undefined
      ? {}
      : {
          taSignals: {
            topic: projection.taSignals.topic,
            retainedPt1s: (projection.taSignals.symbols.get(symbol)?.pt1s ?? []).filter(
              (entry) => entry.availableAtMs <= observedAtMs,
            ).length,
            retainedPt1m: (projection.taSignals.symbols.get(symbol)?.pt1m ?? []).filter(
              (entry) => entry.availableAtMs <= observedAtMs,
            ).length,
          },
        }),
    retainedBars: allBars.length,
    retainedFeatures: features.length,
    latestQuoteAt:
      projection.quoteHistory.get(symbol)?.findLast((entry) => entry.availableAtMs <= observedAtMs)?.value.eventAt ??
      null,
    latestTradeAt:
      projection.tradeHistory.get(symbol)?.findLast((entry) => entry.availableAtMs <= observedAtMs)?.value.eventAt ??
      null,
    completed5sOrderFlow: {
      quoteBucketStarts: flow.quoteBuckets.map((bucket) => bucket.bucketStartAt),
      tradeBucketStarts: flow.tradeBuckets.map((bucket) => bucket.bucketStartAt),
    },
    matchedFeatures: matches.map(({ value, availableAtMs }) => ({
      featureId: value.featureId,
      windowEndMs: value.material.windowEndMs,
      computedAtMs: value.computedAtMs,
      availableAtMs,
    })),
  }
}

const DiagnosticQuerySchema = Schema.Struct({
  sessionDate: SnapshotManifestFields.sessionDate,
  calendar: SnapshotManifestFields.calendar,
  rangeStartAt: SnapshotManifestFields.rangeStartAt,
  rangeEndAt: SnapshotManifestFields.rangeEndAt,
  observedAt: SnapshotManifestFields.observedAt,
  universeId: SnapshotManifestFields.universeId,
  universeSymbolHash: SnapshotManifestFields.universeSymbolHash,
  universe: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  symbols: Schema.optionalKey(SnapshotManifestFields.symbols),
  candidateSymbols: SnapshotManifestFields.candidateSymbols,
  candidateEvidencePolicy: SnapshotManifestFields.candidateEvidencePolicy,
  benchmarkEvidencePolicy: SnapshotManifestFields.benchmarkEvidencePolicy,
  benchmarkSymbols: SnapshotManifestFields.benchmarkSymbols,
  purpose: SnapshotManifestFields.purpose,
  feed: SnapshotManifestFields.feed,
  delayClass: SnapshotManifestFields.delayClass,
  sourceTopics: SnapshotManifestFields.sourceTopics,
  maximumQuoteAgeMs: SnapshotManifestFields.maximumQuoteAgeMs,
  minimumWatermarkLagMs: SnapshotManifestFields.minimumWatermarkLagMs,
})
export const decodeStreamingDiagnosticQuery = (raw: unknown) =>
  Schema.decodeUnknownResult(
    DiagnosticQuerySchema,
    strictParseOptions,
  )(raw).pipe(Result.flatMap(verifyIntradaySnapshotQuery))

export const streamingInputDiagnosticReceipt = (projection: StreamingProjection, query: IntradaySnapshotQuery) => {
  const diagnostics = diagnoseStreamingInputs(projection, query)
  return Result.isSuccess(diagnostics)
    ? { status: 'AVAILABLE' as const, ...diagnostics.success }
    : {
        status: 'UNAVAILABLE' as const,
        reason: diagnostics.failure.reason,
        message: diagnostics.failure.message,
        candidates: (query.candidateSymbols ?? []).map((symbol) => ({
          symbol,
          eligibility: { status: 'UNAVAILABLE' as const },
        })),
      }
}
const usage =
  'Usage: bayn-streaming-diagnostics --query <query.json> [--bootstrap-timeout-seconds <1..14400>] | --codecs | --help'
export const parseStreamingDiagnosticsArgs = (args: readonly string[]) => {
  if (args.length === 1 && args[0] === '--codecs') return { kind: 'codecs' } as const
  if (args.length === 1 && args[0] === '--help') return { kind: 'help' } as const
  const timeoutSeconds = args.length === 4 ? Number(args[3]) : kafkaBootstrapDeadlineMs / 1000
  if (
    (args.length === 2 ||
      (args.length === 4 && args[2] === '--bootstrap-timeout-seconds' && /^[1-9]\d*$/.test(args[3] ?? ''))) &&
    args[0] === '--query' &&
    args[1] !== undefined &&
    args[1].trim().length > 0 &&
    Number.isSafeInteger(timeoutSeconds) &&
    timeoutSeconds >= 1 &&
    timeoutSeconds <= 14_400
  )
    return { kind: 'probe', queryPath: args[1], bootstrapTimeoutMs: timeoutSeconds * 1000 } as const
  return { kind: 'invalid' } as const
}
const print = (value: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    yield* Stream.run(Stream.make(`${value}\n`), stdio.stdout())
  })
export const streamingDiagnosticMarketSource = (
  query: IntradaySnapshotQuery,
  config: Pick<KafkaMarketConfig, 'technicalFeaturesTopic' | 'webullBarsTopic' | 'taSignalsTopic'>,
): MarketSource => ({
  universeId: query.universeId,
  universeSymbolHash: query.universeSymbolHash,
  symbols: query.universe,
  topics: {
    ...query.sourceTopics,
    features: jevMarketForFeed(query.feed).streamingInput.featureTopic,
    ...(query.feed === 'us' || config.technicalFeaturesTopic === undefined
      ? {}
      : { technicalFeatures: config.technicalFeaturesTopic }),
    ...(query.feed === 'us' || config.webullBarsTopic === undefined ? {} : { webullBars: config.webullBarsTopic }),
    ...(query.feed === 'us' || config.taSignalsTopic === undefined ? {} : { taSignals: config.taSignalsTopic }),
  },
})

const main = (args: ReturnType<typeof parseStreamingDiagnosticsArgs>) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (args.kind === 'help') return yield* print(usage)
      if (args.kind === 'codecs') {
        yield* Effect.try({
          try: () => {
            const payload = Buffer.from('Bayn Kafka codec verification '.repeat(32))
            for (const algorithm of ['gzip', 'snappy', 'lz4', 'zstd'] as const) {
              const codec = compressionsAlgorithms[algorithm]
              if (!codec.available || !codec.decompressSync(codec.compressSync(payload)).equals(payload))
                throw new StreamingDiagnosticsFailure({ message: `Kafka codec verification failed: ${algorithm}` })
            }
          },
          catch: (cause) => new StreamingDiagnosticsFailure({ message: 'Kafka codec verification failed', cause }),
        })
        return yield* print('Kafka codecs verified: gzip,snappy,lz4,zstd')
      }
      if (args.kind === 'invalid') return yield* new StreamingDiagnosticsFailure({ message: usage })
      const fs = yield* FileSystem.FileSystem
      const text = yield* fs.readFileString(args.queryPath)
      const raw = yield* Effect.try({
        try: (): unknown => JSON.parse(text),
        catch: (cause) => new StreamingDiagnosticsFailure({ message: 'Invalid diagnostic query JSON', cause }),
      })
      const query = yield* Effect.fromResult(decodeStreamingDiagnosticQuery(raw))
      const config = yield* kafkaMarketConfig
      if (config === undefined)
        return yield* new StreamingDiagnosticsFailure({
          message: 'Diagnostics require the configured Bayn Kafka identity',
        })
      const market = yield* makeKafkaMarketProjection(
        { ...config, bootstrapTimeoutMs: args.bootstrapTimeoutMs },
        [streamingDiagnosticMarketSource(query, config)],
        undefined,
        Date.parse(query.rangeStartAt),
      )
      const cut = yield* market.read.pipe(
        Effect.retry({ schedule: Schedule.spaced('1 second'), times: args.bootstrapTimeoutMs / 1000 + 30 }),
      )
      const diagnostics = streamingInputDiagnosticReceipt(cut.projection, query)
      const symbols = query.universe.map((symbol) =>
        summarizeStreamingSymbol(cut.projection, symbol, Date.parse(query.observedAt)),
      )
      yield* print(
        yield* Effect.fromResult(
          canonicalJsonV1Result({
            schemaVersion: 'bayn.streaming-diagnostic-receipt.v2',
            evidenceMode: 'retained-input-join-at-requested-observation',
            query,
            diagnostics,
            bootstrapTimeoutMs: args.bootstrapTimeoutMs,
            bootstrap: cut.bootstrap,
            positions: cut.positions,
            sequence: cut.projection.sequence,
            ...(cut.projection.webull.topic === undefined
              ? {}
              : { webullRejections: cut.projection.webull.rejections }),
            rejections: Object.fromEntries(cut.projection.rejections),
            ...(cut.projection.technicalTopic === undefined
              ? {}
              : { technicalRejections: cut.projection.technicalRejections }),
            ...(cut.projection.taSignals.topic === undefined
              ? {}
              : { taSignalRejections: cut.projection.taSignals.rejections }),
            symbols,
          }),
        ),
      )
    }),
  ).pipe(Effect.timeout((args.kind === 'probe' ? args.bootstrapTimeoutMs : kafkaBootstrapDeadlineMs) + 60_000))
if (import.meta.main)
  NodeRuntime.runMain(
    main(parseStreamingDiagnosticsArgs(process.argv.slice(2))).pipe(
      Effect.tapCause(Effect.logError),
      // @effect-diagnostics-next-line strictEffectProvide:off -- read-only diagnostic entry point owns and closes its Kafka resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )

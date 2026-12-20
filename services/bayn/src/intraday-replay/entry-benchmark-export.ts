import { hasCompositeEntryProtocol } from '../jev/protocol-features'
import { Data, Effect, FileSystem, Result, Schema } from 'effect'
import { canonicalHashV1Result, sha256 } from '../hash'
import { currentEquityMarketProfile } from '../jev/markets'
import { reproduceJevCandidateObservation } from '../jev/observation'
import { makeMomentumEntryQuery } from '../jev/observation-query'
import { jevBenchmarkSignalFor } from '../jev/trading-signals'
import { constructSimulatedSnapshot } from '../market-data/streaming/snapshot'
import { ExecutionDecisionDocumentSchema } from '../shadow-decision-contract'
import { Sha256Schema, SourceRevisionSchema, StrictNonEmptyStringSchema, strictParseOptions } from '../schemas'
import { momentumControlCandidates } from '../strategy/repeated-momentum/signals'
import { matchedObservationMaterial } from './matched-entry-study'
import { BacktestSourceManifestSchema, openBacktestSource, type BacktestSourceReceipt } from './source'

export const EntryBenchmarkExportInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-entry-benchmark-input.v1'),
  replayRevision: SourceRevisionSchema,
  source: BacktestSourceManifestSchema,
  decisions: Schema.Array(Schema.Struct({ path: StrictNonEmptyStringSchema, sha256: Sha256Schema })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4096),
  ),
})

export class EntryBenchmarkExportFailure extends Data.TaggedError('EntryBenchmarkExportFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}

const fail = (message: string) => new EntryBenchmarkExportFailure({ message })

export const runEntryBenchmarkExport = (raw: unknown, arrivalsPath: string, capture: BacktestSourceReceipt) =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(EntryBenchmarkExportInputSchema, strictParseOptions)(raw)
    if (input.source.transport !== 'original-capture')
      return yield* fail('Benchmark evidence needs the original worker arrival journal')
    const sourceHash = yield* Effect.fromResult(canonicalHashV1Result(input.source))
    const runId = yield* Effect.fromResult(canonicalHashV1Result({ revision: input.replayRevision, sourceHash }))
    const source = yield* openBacktestSource(arrivalsPath, input.source, runId, capture)
    const fs = yield* FileSystem.FileSystem
    const seenBatches = new Set<string>()
    const decisions = []
    const maximumDecisionBytes = 16 * 1024 * 1024
    for (const witness of input.decisions) {
      if ((yield* fs.stat(witness.path)).size > BigInt(maximumDecisionBytes))
        return yield* fail('Native decision exceeds the 16 MiB evidence limit')
      const bytes = yield* fs.readFile(witness.path)
      if (bytes.length > maximumDecisionBytes || sha256(bytes) !== witness.sha256)
        return yield* fail('Native decision evidence differs from the pinned file')
      const document = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(ExecutionDecisionDocumentSchema),
        strictParseOptions,
      )(new TextDecoder().decode(bytes))
      const target = document.strategyDecision
      if (target?.schemaVersion !== 'bayn.jev-entry-target.v7')
        return yield* fail('Benchmark evidence requires a native Jev entry decision')
      const { observation, batchPlan, batchResult } = target.evidence
      const native = yield* Effect.fromResult(reproduceJevCandidateObservation(observation))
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
        (manifest.symbols.includes('SPY') && manifest.benchmarkEvidencePolicy === undefined) ||
        native.contentHash !== batchPlan.observationHash ||
        manifest.contentHash !== document.bindings.snapshotContentHash ||
        seenBatches.has(batchPlan.batchId)
      )
        return yield* fail(
          'Benchmark request does not bind a unique candidate-only v44, v45, v46, v47, v49, v50, or v52 equity observation',
        )
      seenBatches.add(batchPlan.batchId)
      const observedAtMs = Date.parse(manifest.observedAt)
      const frontier = yield* source.advanceToBenchmarkCut(
        observedAtMs,
        manifest.streaming,
        Date.parse(batchResult.completedAt),
      )
      const cursor = yield* source.cursor
      const reproduced = yield* Effect.fromResult(
        constructSimulatedSnapshot(cursor, source.source, {
          ...manifest,
          universe: currentEquityMarketProfile.universe,
        }),
      )
      const expected = yield* Effect.fromResult(canonicalHashV1Result(matchedObservationMaterial(native.snapshot)))
      const actual = yield* Effect.fromResult(canonicalHashV1Result(matchedObservationMaterial(reproduced)))
      if (actual !== expected) return yield* fail('Original arrival cut does not reproduce the native candidate data')

      const comparison = yield* Effect.fromResult(
        constructSimulatedSnapshot(
          cursor,
          source.source,
          makeMomentumEntryQuery({
            protocol: native.protocol,
            calendar: manifest.calendar,
            sessionDate: manifest.sessionDate,
            observedAtMs,
            candidates: manifest.candidateSymbols ?? [],
          }),
        ).pipe(
          Result.mapError(
            (cause) =>
              new EntryBenchmarkExportFailure({
                message: 'SPY comparator cannot be reproduced at the native observation cut',
                cause,
              }),
          ),
        ),
      )
      yield* Effect.fromResult(jevBenchmarkSignalFor(comparison, 'SPY'))
      if (
        !comparison.bars.some(
          (bar) => bar.symbol === 'SPY' && Date.parse(bar.eventAt) === Date.parse(manifest.rangeEndAt) - 60_000,
        )
      )
        return yield* fail('SPY has no completed bar at the native observation ending minute')
      const nativeExclusions = yield* Effect.fromResult(canonicalHashV1Result(manifest.candidateExclusions ?? []))
      const comparatorExclusions = yield* Effect.fromResult(
        canonicalHashV1Result(comparison.manifest.candidateExclusions ?? []),
      )
      if (comparatorExclusions !== nativeExclusions)
        return yield* fail('Benchmark query changed native candidate eligibility')
      const ranked = yield* Effect.fromResult(momentumControlCandidates(comparison))
      decisions.push({
        batchId: batchPlan.batchId,
        resultHash: batchResult.resultHash,
        decisionHash: document.contentHash,
        decisionFileSha256: witness.sha256,
        observationHash: batchPlan.observationHash,
        snapshotHash: manifest.contentHash,
        observedAt: manifest.observedAt,
        consumerSequence: frontier.processedRecords,
        projectionSequence: frontier.projection.sequence,
        frontierAvailableAtMs: frontier.lastArrival?.availableAtMs ?? null,
        visibleConsumerSequence: cursor.processedRecords,
        visibleProjectionSequence: cursor.projection.sequence,
        comparatorSnapshotHash: comparison.manifest.contentHash,
        momentumSymbol: ranked[0]?.symbol ?? null,
      })
    }
    yield* source.finish
    const material = {
      schemaVersion: 'bayn.jev-entry-benchmark-export.v2',
      qualification: 'UNQUALIFIED',
      replayRevision: input.replayRevision,
      sourceHash,
      sourceReceiptHash: capture.contentHash,
      decisions,
    } as const
    return { ...material, receiptHash: yield* Effect.fromResult(canonicalHashV1Result(material)) }
  })

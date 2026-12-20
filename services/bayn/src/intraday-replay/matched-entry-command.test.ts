import { replayTestInstruments } from '../testing/replay-instruments'
import { cryptoMarketProfile, currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { Deferred, Effect, Exit, Fiber, FileSystem, Result, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { sha256, canonicalHashV1Result } from '../hash'
import { makeStrategyProtocolHashResult } from '../contracts'
import { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { JevBatchPlanVersion } from '../jev/batch'
import { makeJevTradingSignalBatch } from '../jev/trading-signals'
import { makeJevObservation } from '../jev/observation'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { historicalRawArrivals } from '../testing/historical-streaming-fixture'
import { retainedReplayCaptureFixture } from '../testing/retained-replay-fixture'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import {
  compareArrivalPositions,
  arrivalPosition,
  HistoricalMarketArrivalSchema,
} from '../market-data/streaming/historical'
import { emptyStreamingProjection, incorporateMarketRecord } from '../market-data/streaming/projection'
import { kafkaCaptureDisposition } from '../market-data/streaming/kafka'
import { makeNativeArrivalChunk, nativeArrival, nativeArrivalCaptureId } from '../market-data/streaming/native-arrival'
import { nativeArrivalEpochFixture } from '../market-data/streaming/native-arrival.test-support'
import { exportNativeArrivalPrefix } from './native-arrival-export'
import { runMatchedCommand } from '@/tools/research/execution/matched-entry-study'
import {
  matchedEntryDefinition,
  MatchedDataRole,
  MatchedRecommendation,
  runMatchedEntryStudy,
  runMatchedEntryStudyMultiEpoch,
  type MatchedEpochSourceBinding,
} from './matched-entry-study'
import { ControlExit } from './control-portfolio'
import { OrderSide } from '../execution/contracts'
import {
  backtestSourcePartitions,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
  type BacktestSourceManifest,
} from './source'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { matchedCommittedDecisionFixture } from './matched-entry.test-support'
import { SignalStudyFailure } from './signal-study'
import { CycleState } from '../cycle/model'
import { JevPurpose } from '../jev/portfolio'
import { defaultJevProtocolDocument, retainedJevProtocolV46Document, jevBehaviorHash } from '../jev/protocol'
import { IsoDateSchema } from '../schemas'
import { makeInferenceExpenseSessionReport } from '../inference-cost-command'
import { makeInferenceExpenseQuote } from '../inference-expense'
import {
  costReportFromEvidence,
  expenseCoverageFromEvidence,
  expenseSourceFixture,
} from '../inference-expense.test-support'
import {
  makeOperatingCostReport,
  OperatingCostCategory,
  OperatingCostCoverage,
  type OperatingCostEvidence,
} from '../operating-costs'

const inventoryFor = (data: ReturnType<typeof fixture>, sessionDate = data.input.inventory[0]?.sessionDate ?? '') => {
  const batch = data.input.study.batches[0]
  if (batch === undefined) throw new Error('Missing synthetic batch')
  const protocolHash = Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: data.registration.protocolHash,
      parameterSchemaVersion: batch.observation.protocol.schemaVersion,
    }),
  )
  const batches =
    sessionDate === batch.observation.manifest.sessionDate
      ? [
          {
            batchId: batch.batchPlan.batchId,
            cycleId: batch.batchPlan.cycleId,
            observationHash: batch.batchPlan.observationHash,
            purpose: JevPurpose.Entry,
            resultHash: batch.batchResult.resultHash,
          },
        ]
      : []
  const cycles = [
    ...(batches.length === 0
      ? []
      : [
          {
            cycleId: batch.batchPlan.cycleId,
            protocolHash,
            state: CycleState.Completed,
            decisionHash: null,
          },
        ]),
    {
      cycleId: '0'.repeat(64),
      protocolHash,
      state: CycleState.Blocked,
      decisionHash: null,
    },
  ].sort((a, b) => a.cycleId.localeCompare(b.cycleId))
  const receipt = {
    schemaVersion: 'bayn.jev-study-export.v1',
    accountBindingHash: Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: 'bayn.jev-study-account.v1',
        accountId: batch.observation.portfolio.brokerState.account.accountId,
      }),
    ),
    sessionDate,
    asOf: '2026-09-12T00:00:00.000Z',
    cycleCount: cycles.length,
    batchCount: batches.length,
    entryBatchCount: batches.length,
    managementBatchCount: 0,
    pendingResultCount: 0,
    sourceCoverage: 'RECORDED_OBSERVATIONS_ONLY',
    qualification: 'UNQUALIFIED',
    controllerCoverage: 'UNKNOWN',
    bytes: 1000,
    dataSha256: 'f'.repeat(64),
  }
  return {
    schemaVersion: 'bayn.jev-study-inventory.v1',
    receipt: { ...receipt, receiptHash: Result.getOrThrow(canonicalHashV1Result(receipt)) },
    cycles,
    batches,
  }
}

const fixture = (
  transientStopAfterMs?: number,
  partialExitAfterMs?: number,
  maximumHoldingMinutes: number = defaultJevProtocolDocument.maximumHoldingMinutes,
) => {
  const base = nativeJevFixture(JevPurpose.Entry, undefined, 'jev-native-test', {
    ...(maximumHoldingMinutes === defaultJevProtocolDocument.maximumHoldingMinutes
      ? defaultJevProtocolDocument
      : retainedJevProtocolV46Document),
    maximumHoldingMinutes,
    horizonMinutes: maximumHoldingMinutes,
  })
  const dates = ['2026-09-04', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11'] as const
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(
      dates.map((date) => ({ session_open: '0930', session_close: '1600', date, open: '09:30', close: '16:00' })),
      { start: dates[0] ?? '', end: dates[4] ?? '' },
    ),
  )
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(base.cut, { ...base.query, calendar }))
  const cut = base.cut
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: base.observation.payload.cycleId,
      authorityGenerationHash: base.observation.payload.authorityGenerationHash,
      protocol: base.protocol,
      portfolio: base.portfolio,
      snapshot,
    }),
  )
  const native = { ...base, snapshot, observation }
  const retained = nativeJevDecisionEvidence(native)
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: retained.observation,
      expiresAt: retained.batchPlan.expiresAt,
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const evidence = {
    ...retained,
    batchPlan,
    batchResult: nativeJevBatchResult(batchPlan, retained.decidedAt, (symbol) => symbol === 'AAPL'),
  }
  const { decidedAt: _decidedAt, ...batch } = evidence
  const at = Date.parse(snapshot.manifest.observedAt)
  const events = [
    ...historicalRawArrivals(snapshot, at),
    ...[...cut.projection.features.values()].flat().map((f) => ({
      availableAtMs: at,
      record: { topic: f.topic, partition: f.partition, offset: f.offset, value: JSON.stringify(f.value) },
    })),
  ]
  const original = snapshot.latestQuotes['AAPL']
  if (original === undefined) throw new Error('Missing quote')
  let offset = events
    .filter((e) => e.record.topic === original.sourceTopic && e.record.partition === original.sourcePartition)
    .reduce((maximum, e) => (BigInt(e.record.offset) > maximum ? BigInt(e.record.offset) : maximum), 0n)
  for (let t = at + 100; t < at + (maximumHoldingMinutes + 1) * 60_000; t += 5000) {
    const quote = {
      ...original,
      sourceOffset: String(++offset),
      eventAt: new Date(t).toISOString(),
      ingestedAt: new Date(t).toISOString(),
      ...(t === at + (transientStopAfterMs ?? -1)
        ? { bidPrice: original.bidPrice * 0.99, askPrice: original.askPrice * 0.99 }
        : {}),
      bidSize: t === at + (partialExitAfterMs ?? -1) ? 1 : 1000,
      askSize: 1000,
    }
    events.push(...historicalRawArrivals({ bars: [], trades: [], quotes: [quote] }, t))
  }
  events.sort((a, b) => compareArrivalPositions(arrivalPosition(a), arrivalPosition(b)))
  const body = events.map((e) => JSON.stringify(e)).join('\n') + '\n'
  const positions = new Map<
    string,
    { topic: string; partition: number; startOffset: string; endOffsetExclusive: string }
  >()
  for (const event of events) {
    const key = `${event.record.topic}:${event.record.partition}`
    positions.set(key, {
      topic: event.record.topic,
      partition: event.record.partition,
      startOffset: positions.get(key)?.startOffset ?? event.record.offset,
      endOffsetExclusive: String(BigInt(event.record.offset) + 1n),
    })
  }
  const source: BacktestSourceManifest = {
    schemaVersion: 'bayn.backtest-source.v2',
    encoding: 'ndjson-gzip',
    transport: 'captured-kafka',
    dataSha256: sha256(gzipSync(body)),
    recordCount: events.length,
    coverageStartMs: Date.parse(calendar.sessions[0]?.openAt ?? ''),
    coverageEndMs: Date.parse(calendar.sessions[4]?.closeAt ?? ''),
    firstAvailableAtMs: events[0]?.availableAtMs ?? 0,
    lastAvailableAtMs: events.at(-1)?.availableAtMs ?? 0,
    origin: 'Synthetic native matched test capture',
    positions: [...positions.values()].sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition),
    marketSources: [
      {
        universeId: equityMarketProfile.universeId,
        universeSymbolHash: equityMarketProfile.universeSymbolHash,
        symbols: equityMarketProfile.universe,
        topics: { ...equityMarketProfile.sourceTopics, features: 'torghut.market-features.v1' },
      },
    ] as const,
    deliveryModel: {
      schemaVersion: 'bayn.supplied-arrival-times.v1',
      description: 'Synthetic observation-time capture',
      tieBreak: 'availability-topic-partition-offset',
    },
  }
  const completeSource = {
    ...source,
    positions: backtestSourcePartitions(source).map(
      ({ topic, partition }) =>
        positions.get(`${topic}:${partition}`) ?? { topic, partition, startOffset: '0', endOffsetExclusive: '0' },
    ),
  }
  const registration = {
    schemaVersion: 'bayn.matched-entry-registration.v2',
    definitionHash: Result.getOrThrow(canonicalHashV1Result(matchedEntryDefinition)),
    sourceRevision: 'a'.repeat(40),
    protocolHash: Result.getOrThrow(canonicalHashV1Result(base.protocol)),
    registeredAt: '2026-09-03T00:00:00.000Z',
    dataRole: MatchedDataRole.Development,
    sessionDates: dates,
    latencyMs: 100,
    executionAssumptionsHash: Result.getOrThrow(
      canonicalHashV1Result({
        instruments: replayTestInstruments,
        latencyMs: 100,
        slippageBps: 0,
        availableLiquidityPpm: 1000000,
        feeMultiplierPpm: 1000000,
      }),
    ),
    latencyEvidenceHash: null,
    capacityEvidenceHash: null,
  }
  const input = {
    schemaVersion: 'bayn.matched-entry-input.v2',
    timings: [{ batchId: batch.batchPlan.batchId, witness: null }],
    witnesses: [],
    study: {
      schemaVersion: 'bayn.jev-signal-study-input.v2',
      runId: 'e'.repeat(64),
      source: completeSource,
      assumptions: {
        instruments: replayTestInstruments,
        latencyMs: 100,
        slippageBps: 0,
        availableLiquidityPpm: 1000000,
        feeMultiplierPpm: 1000000,
      },
      batches: [batch],
    },
    inventory: dates.map((sessionDate) => ({
      sessionDate,
      entryBatchIds: sessionDate === dates[0] ? [batch.batchPlan.batchId] : [],
      evidenceHash: null,
    })),
    costs: [{ batchId: batch.batchPlan.batchId, inference: null, sharedOperating: null }],
  }
  return { body, input, registration, receipt: retainedReplayCaptureFixture(completeSource), native, evidence }
}

test('matched replay reproduces and records the original observation before later deliveries in its millisecond', async () => {
  const data = fixture()
  const at = Date.parse(data.native.snapshot.manifest.observedAt)
  const events = Schema.decodeUnknownSync(Schema.Array(HistoricalMarketArrivalSchema))(
    data.body
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line)),
  )
  const boundary = events.findIndex((event) => event.availableAtMs > at)
  expect(boundary).toBeGreaterThan(0)
  const market = data.input.study.source.marketSources[0]!
  const bootstrap = {
    ...nativeArrivalEpochFixture.bootstrap,
    observedAtMs: at - 1000,
    partitions: data.input.study.source.positions.map(({ topic, partition, startOffset }) => ({
      topic,
      partition,
      startOffset,
      logStartOffset: startOffset,
      endOffset: startOffset,
    })),
  }
  const epoch = {
    ...nativeArrivalEpochFixture,
    bootstrap,
    sources: [market] as const,
    captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, [market])),
  }
  let projection = emptyStreamingProjection(bootstrap.epoch)
  const nativeRecords = (input: typeof events, start: number) =>
    input.map((event, index) => {
      const sequence = start + index + 1
      const availableAtMs = start > 0 && index === 0 ? at : event.availableAtMs
      const before = projection
      const rawValue = Buffer.from(event.record.value)
      const payload: { ingestTs?: string; computedAtMs?: number } = JSON.parse(event.record.value)
      const record = {
        ...event.record,
        timestampMs: payload.computedAtMs ?? Date.parse(payload.ingestTs ?? ''),
        leaderEpoch: 0,
        rawValue,
        rawValueSha256: sha256(rawValue),
        rawByteLength: rawValue.length,
      }
      projection = incorporateMarketRecord(projection, record, market, availableAtMs)
      return nativeArrival(epoch, {
        record,
        availableAtMs,
        consumerSequence: sequence,
        projectionSequence: projection.sequence,
        disposition: kafkaCaptureDisposition(before, projection),
        assignmentInvalidated: false,
      })
    })
  const prefix = nativeRecords(events.slice(0, boundary), 0)
  const positions = bootstrap.partitions.map(({ topic, partition, startOffset }) => {
    const last = projection.offsets.get(`${topic}:${partition}`)
    return { topic, partition, offset: last === undefined ? startOffset : String(BigInt(last) + 1n) }
  })
  const snapshot = Result.getOrThrow(
    constructStreamingSnapshot(
      { projection, positions, bootstrap },
      { ...data.native.query, calendar: data.native.snapshot.manifest.calendar },
    ),
  )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: data.native.observation.payload.cycleId,
      authorityGenerationHash: data.native.observation.payload.authorityGenerationHash,
      protocol: data.native.protocol,
      portfolio: data.native.portfolio,
      snapshot,
    }),
  ).payload
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation,
      expiresAt: data.evidence.batchPlan.expiresAt,
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const batchResult = nativeJevBatchResult(batchPlan, data.evidence.decidedAt, (symbol) => symbol === 'AAPL')
  const records = [...prefix, ...nativeRecords(events.slice(boundary), boundary)]
  const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
  const { report, sourceManifestHash, sourceReceiptSha256 } = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = `${yield* fs.makeTempDirectoryScoped()}/capture`
      const exported = yield* exportNativeArrivalPrefix({
        epoch,
        throughOrdinal: 0,
        outputPath: dir,
        chunks: Stream.make(chunk),
      })
      const source = yield* Effect.fromResult(
        validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(`${dir}/source.json`))),
      )
      const receipt = yield* Effect.fromResult(
        validateBacktestSourceReceipt(
          yield* fs.readFileString(`${dir}/source-receipt.json`),
          exported.sourceReceiptSha256,
        ),
      )
      const studyReport = yield* runMatchedEntryStudy(
        {
          ...data.input,
          timings: [{ batchId: batchPlan.batchId, witness: null }],
          costs: [{ batchId: batchPlan.batchId, inference: null, sharedOperating: null }],
          inventory: data.input.inventory.map((row) => ({
            ...row,
            entryBatchIds: row.entryBatchIds.map(() => batchPlan.batchId),
          })),
          study: { ...data.input.study, source, batches: [{ observation, batchPlan, batchResult }] },
        },
        data.registration,
        `${dir}/arrivals.ndjson.gz`,
        receipt,
      )
      return {
        report: studyReport,
        sourceManifestHash: yield* Effect.fromResult(canonicalHashV1Result(source)),
        sourceReceiptSha256: exported.sourceReceiptSha256,
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  expect(report.originalCuts).toEqual([
    {
      batchId: batchPlan.batchId,
      consumerEpoch: bootstrap.epoch,
      captureId: epoch.captureId,
      sourceManifestHash,
      sourceReceiptHash: sourceReceiptSha256,
      consumerSequence: boundary,
      projectionSequence: snapshot.manifest.streaming.sequence,
    },
  ])
  expect(report.sourceEpochs).toHaveLength(1)
  expect(report.sourceEpochs[0]).toMatchObject({
    captureId: epoch.captureId,
    consumerEpoch: bootstrap.epoch,
    sourceManifestHash,
    sourceReceiptHash: sourceReceiptSha256,
  })
  expect(report.pairs[0]?.jev?.status).toBe('RESOLVED')
})

const witnessedFixture = () =>
  Effect.gen(function* () {
    const data = fixture(5100)
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const arrivals = `${directory}/arrivals.gz`
    yield* fs.writeFile(arrivals, gzipSync(data.body))
    const batch = data.input.study.batches[0]
    if (batch === undefined) throw new Error('Missing native batch')
    const committed = yield* matchedCommittedDecisionFixture(data.native, data.evidence)
    const decisionBytes = JSON.stringify(committed)
    const decisionEvidenceHash = sha256(decisionBytes)
    const decisionPath = `${directory}/decision.json`
    yield* fs.writeFileString(decisionPath, decisionBytes)
    const at = Date.parse(batch.observation.observedAt)
    const clocks = {
      inputAvailableAt: batch.observation.observedAt,
      deterministicSelectedAt: batch.observation.observedAt,
      deterministicSymbol: 'AAPL',
      batchCompletedAt: batch.batchResult.completedAt,
      decisionCommittedAt: new Date(at + 5100).toISOString(),
    }
    const timingBytes = JSON.stringify({
      schemaVersion: 'bayn.jev-entry-timing.v2',
      clock: 'effect.Clock.currentTimeMillis',
      sourceRevision: data.registration.sourceRevision,
      batchId: batch.batchPlan.batchId,
      observationHash: batch.batchPlan.observationHash,
      snapshotHash: batch.observation.manifest.contentHash,
      decisionHash: committed.contentHash,
      ...clocks,
    })
    const evidenceHash = sha256(timingBytes)
    const path = `${directory}/timing.json`
    yield* fs.writeFileString(path, timingBytes)
    const input = {
      ...data.input,
      witnesses: [
        { path, sha256: evidenceHash },
        { path: decisionPath, sha256: decisionEvidenceHash },
      ],
      timings: [{ batchId: batch.batchPlan.batchId, witness: { ...clocks, evidenceHash, decisionEvidenceHash } }],
    }
    return {
      data,
      fs,
      directory,
      arrivals,
      batch,
      committed,
      at,
      clocks,
      timingBytes,
      evidenceHash,
      decisionEvidenceHash,
      input,
    }
  })

test.each(
  (['latency', 'capacity', 'inventory'] as const).flatMap((gate) =>
    (['verified', 'missing', 'changed'] as const).map((state) => [gate, state] as const),
  ),
)('matched study verifies %s witness bytes when %s', async (gate, state) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = fixture()
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const path = `${directory}/evidence.bin`
      const bytes =
        gate === 'inventory'
          ? new TextEncoder().encode(JSON.stringify(inventoryFor(data)))
          : new Uint8Array([0, 255, 192, 128, 10])
      const evidenceHash = sha256(bytes)
      if (state !== 'missing')
        yield* fs.writeFile(path, state === 'changed' ? new Uint8Array([0, 255, 192, 128, 11]) : bytes)
      const registration = {
        ...data.registration,
        latencyEvidenceHash: gate === 'latency' ? evidenceHash : null,
        capacityEvidenceHash: gate === 'capacity' ? evidenceHash : null,
      }
      const input = {
        ...data.input,
        witnesses: [{ path, sha256: evidenceHash }],
        inventory: data.input.inventory.map((entry, index) => ({
          ...entry,
          evidenceHash: gate === 'inventory' && index === 0 ? evidenceHash : null,
        })),
      }
      const result = yield* runMatchedEntryStudy(input, registration, arrivals, data.receipt).pipe(Effect.result)
      if (state === 'verified') {
        Result.getOrThrow(result)
        expect(Result.isSuccess(result)).toBeTrue()
      } else {
        expect(Result.isFailure(result)).toBeTrue()
        if (Result.isFailure(result)) {
          expect(result.failure).toBeInstanceOf(SignalStudyFailure)
          expect(result.failure).toMatchObject({
            message:
              state === 'missing'
                ? 'Referenced private witness cannot be read'
                : 'Referenced private witness bytes differ',
          })
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const costBindingFailure = 'Cost witness does not bind the entry batch, session, category, amount and coverage'
const missingCostWitness = 'Referenced private witness is missing from input'
const changedCostWitness = 'Referenced private witness bytes differ'
const invalidCostWitness = 'Cost witness is not a matched allocation receipt'
const costCases = [
  ['verified', null],
  ['certified-zero', null],
  ['unknown', null],
  ['partial', null],
  ['partial-zero', null],
  ['estimate', invalidCostWitness],
  ['malformed-json', invalidCostWitness],
  ['wrong-amount', costBindingFailure],
  ['wrong-batch', costBindingFailure],
  ['wrong-category', costBindingFailure],
  ['wrong-date', costBindingFailure],
  ['wrong-coverage', costBindingFailure],
  ['unlisted-source', missingCostWitness],
  ['forged-source-digest', missingCostWitness],
  ['missing-source-file', 'Referenced private witness cannot be read'],
  ['mismatched-source-digest', changedCostWitness],
  ['mismatched-receipt-digest', changedCostWitness],
] as const

test.each(
  (['INFERENCE', 'SHARED_OPERATING'] as const).flatMap((kind) =>
    costCases.map(([state, message]) => [kind, state, message] as const),
  ),
)('matched study validates %s allocation evidence when %s', async (kind, state, message) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = fixture()
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const basisPath = `${directory}/basis.json`
      const basisText = JSON.stringify({ fixture: 'independently reviewed allocation source' })
      const basisHash = sha256(basisText)
      const batchId = data.evidence.batchPlan.batchId
      const costMicros = state === 'certified-zero' || state === 'partial-zero' ? '0' : '17'
      const unresolvedCount = state === 'partial' || state === 'partial-zero' ? 1 : 0
      const allocation = {
        schemaVersion: 'bayn.matched-entry-cost-witness.v1',
        batchId: state === 'wrong-batch' ? 'f'.repeat(64) : batchId,
        sessionDate:
          state === 'wrong-date' ? data.registration.sessionDates[1] : data.native.snapshot.manifest.sessionDate,
        kind: state === 'wrong-category' ? (kind === 'INFERENCE' ? 'SHARED_OPERATING' : 'INFERENCE') : kind,
        costMicros: state === 'wrong-amount' ? '117' : costMicros,
        unresolvedCount: state === 'wrong-coverage' ? 1 : unresolvedCount,
        sourceEvidenceHash: state === 'forged-source-digest' ? 'e'.repeat(64) : basisHash,
      }
      const receiptText =
        state === 'malformed-json'
          ? '{'
          : JSON.stringify(
              state === 'estimate'
                ? { coverage: 'METERED_ESTIMATE', estimatedTotalCostMicros: costMicros }
                : allocation,
            )
      const evidenceHash = sha256(receiptText)
      const receiptPath = `${directory}/cost.json`
      const witnesses = []
      if (state !== 'unknown') {
        yield* fs.writeFileString(receiptPath, state === 'mismatched-receipt-digest' ? `${receiptText}\n` : receiptText)
        witnesses.push({ path: receiptPath, sha256: evidenceHash })
        if (state !== 'unlisted-source') witnesses.push({ path: basisPath, sha256: basisHash })
        if (state !== 'missing-source-file')
          yield* fs.writeFileString(basisPath, state === 'mismatched-source-digest' ? `${basisText}\n` : basisText)
      }
      const claim = state === 'unknown' ? null : { costMicros, evidenceHash, unresolvedCount }
      const input = {
        ...data.input,
        witnesses,
        costs: [
          {
            batchId,
            inference: kind === 'INFERENCE' ? claim : null,
            sharedOperating: kind === 'SHARED_OPERATING' ? claim : null,
          },
        ],
      }
      const result = yield* runMatchedEntryStudy(input, data.registration, arrivals, data.receipt).pipe(Effect.result)
      if (message !== null) {
        expect(Result.isFailure(result) && result.failure instanceof SignalStudyFailure && result.failure.message).toBe(
          message,
        )
        if (message === invalidCostWitness) {
          expect(result).toMatchObject({ failure: { cause: expect.any(Schema.SchemaError) } })
        }
        return
      }
      const report = Result.getOrThrow(result)
      expect<unknown>(report.costReceipts).toEqual(claim === null ? [] : [{ ...allocation, evidenceHash }])
      const pair = report.pairs[0]
      expect(kind === 'INFERENCE' ? pair?.inferenceCostMicros : pair?.sharedOperatingCostMicros).toBe(
        claim !== null && claim.unresolvedCount === 0 ? claim.costMicros : null,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const aliasedCostSourceFailure = 'Cost source witness cannot alias another study witness or allocation receipt'

test.each([
  ['shared-basis', null],
  ['inventory-alias', aliasedCostSourceFailure],
  ['forward-receipt-alias', aliasedCostSourceFailure],
  ['backward-receipt-alias', aliasedCostSourceFailure],
] as const)('matched study enforces cost-source witness role separation when %s', async (scenario, message) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = fixture()
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const inventoryText = JSON.stringify(inventoryFor(data))
      const inventoryHash = sha256(inventoryText)
      const inventoryPath = `${directory}/inventory.json`
      yield* fs.writeFileString(inventoryPath, inventoryText)
      const basisBytes = new TextEncoder().encode('reviewed allocation basis packet\n')
      const basisHash = sha256(basisBytes)
      const basisPath = `${directory}/basis.txt`
      yield* fs.writeFile(basisPath, basisBytes)
      const batchId = data.evidence.batchPlan.batchId
      const sessionDate = data.native.snapshot.manifest.sessionDate
      const makeReceipt = (
        kind: 'INFERENCE' | 'SHARED_OPERATING',
        costMicros: string,
        unresolvedCount: number,
        sourceEvidenceHash: string,
      ) => {
        const receipt = {
          schemaVersion: 'bayn.matched-entry-cost-witness.v1' as const,
          batchId,
          sessionDate,
          kind,
          costMicros,
          unresolvedCount,
          sourceEvidenceHash,
        }
        const text = JSON.stringify(receipt)
        return { receipt, text, hash: sha256(text) }
      }
      let inference = makeReceipt('INFERENCE', '0', 0, basisHash)
      let sharedOperating = makeReceipt('SHARED_OPERATING', '17', 1, basisHash)
      if (scenario === 'inventory-alias') inference = makeReceipt('INFERENCE', '0', 0, inventoryHash)
      if (scenario === 'forward-receipt-alias') inference = makeReceipt('INFERENCE', '0', 0, sharedOperating.hash)
      if (scenario === 'backward-receipt-alias')
        sharedOperating = makeReceipt('SHARED_OPERATING', '17', 1, inference.hash)
      const inferencePath = `${directory}/inference-cost.json`
      const sharedPath = `${directory}/shared-cost.json`
      yield* fs.writeFileString(inferencePath, inference.text)
      yield* fs.writeFileString(sharedPath, sharedOperating.text)
      const input = {
        ...data.input,
        inventory: data.input.inventory.map((entry, index) =>
          index === 0 ? { ...entry, evidenceHash: inventoryHash } : entry,
        ),
        witnesses: [
          { path: inventoryPath, sha256: inventoryHash },
          { path: basisPath, sha256: basisHash },
          { path: inferencePath, sha256: inference.hash },
          { path: sharedPath, sha256: sharedOperating.hash },
        ],
        costs: [
          {
            batchId,
            inference: { costMicros: inference.receipt.costMicros, evidenceHash: inference.hash, unresolvedCount: 0 },
            sharedOperating: {
              costMicros: sharedOperating.receipt.costMicros,
              evidenceHash: sharedOperating.hash,
              unresolvedCount: 1,
            },
          },
        ],
      }
      const result = yield* runMatchedEntryStudy(input, data.registration, arrivals, data.receipt).pipe(Effect.result)
      if (message !== null) {
        expect(Result.isFailure(result) && result.failure instanceof SignalStudyFailure && result.failure.message).toBe(
          message,
        )
        return
      }
      const report = Result.getOrThrow(result)
      expect<unknown>(report.costReceipts).toEqual([
        { ...inference.receipt, evidenceHash: inference.hash },
        { ...sharedOperating.receipt, evidenceHash: sharedOperating.hash },
      ])
      expect(report.pairs[0]?.inferenceCostMicros).toBe('0')
      expect(report.pairs[0]?.sharedOperatingCostMicros).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test.each([
  'arbitrary',
  'unsupported',
  'duplicate',
  'edited',
  'omitted',
  'purpose',
  'pending',
  'foreign',
  'protocol',
  'parameter-hash',
  'pending-cycle',
  'active-cycle',
  'early',
  'complete',
] as const)('matched inventory semantics fail closed for %s evidence', async (scenario) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = fixture()
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const retained = inventoryFor(data)
      let cycles =
        scenario === 'protocol' || scenario === 'parameter-hash'
          ? retained.cycles.map((cycle) =>
              cycle.cycleId === '0'.repeat(64)
                ? { ...cycle, protocolHash: scenario === 'protocol' ? '0'.repeat(64) : data.registration.protocolHash }
                : cycle,
            )
          : retained.cycles
      if (scenario === 'pending-cycle' || scenario === 'active-cycle')
        cycles = cycles.map((cycle) =>
          cycle.cycleId === '0'.repeat(64)
            ? { ...cycle, state: scenario === 'pending-cycle' ? CycleState.Pending : CycleState.Active }
            : cycle,
        )
      let batchRows = retained.batches
      if (scenario === 'duplicate') batchRows = [...batchRows, ...batchRows]
      if (scenario === 'edited') batchRows = batchRows.map((batch) => ({ ...batch, batchId: '1'.repeat(64) }))
      if (scenario === 'omitted') batchRows = []
      if (scenario === 'purpose') batchRows = batchRows.map((batch) => ({ ...batch, purpose: JevPurpose.Manage }))
      const { receiptHash: _hash, ...oldReceipt } = retained.receipt
      const receipt = {
        ...oldReceipt,
        batchCount: batchRows.length,
        entryBatchCount: batchRows.filter((batch) => batch.purpose === JevPurpose.Entry).length,
        managementBatchCount: batchRows.filter((batch) => batch.purpose === JevPurpose.Manage).length,
        pendingResultCount: scenario === 'pending' ? batchRows.length : 0,
        accountBindingHash: scenario === 'foreign' ? '0'.repeat(64) : oldReceipt.accountBindingHash,
        asOf: scenario === 'early' ? '2026-09-04T13:30:00.000Z' : oldReceipt.asOf,
      }
      const bytes = JSON.stringify(
        scenario === 'arbitrary'
          ? { arbitrary: true }
          : {
              ...retained,
              cycles,
              schemaVersion: scenario === 'unsupported' ? 'bayn.jev-study-inventory.v0' : retained.schemaVersion,
              receipt: { ...receipt, receiptHash: Result.getOrThrow(canonicalHashV1Result(receipt)) },
              batches: scenario === 'pending' ? batchRows.map((batch) => ({ ...batch, resultHash: null })) : batchRows,
            },
      )
      const evidenceHash = sha256(bytes)
      const path = `${directory}/inventory.json`
      yield* fs.writeFileString(path, bytes)
      const input = {
        ...data.input,
        witnesses: [{ path, sha256: evidenceHash }],
        inventory: data.input.inventory.map((value, index) =>
          index === 0
            ? {
                ...value,
                evidenceHash,
                entryBatchIds: [
                  ...new Set(
                    batchRows.filter((batch) => batch.purpose === JevPurpose.Entry).map((batch) => batch.batchId),
                  ),
                ],
              }
            : value,
        ),
      }
      const result = yield* Effect.result(runMatchedEntryStudy(input, data.registration, arrivals, data.receipt))
      if (['arbitrary', 'unsupported', 'duplicate', 'foreign'].includes(scenario)) {
        expect(Result.isFailure(result)).toBeTrue()
      } else {
        const report = Result.getOrThrow(result)
        expect(report.inventories).toHaveLength(1)
        expect(report.inventories[0]?.cycles).toEqual(cycles)
        if (scenario === 'early')
          expect(report.summary.completenessProblems).toContain('inventory-cut-before-session-close:2026-09-04')
        else if (scenario === 'protocol' || scenario === 'parameter-hash')
          expect(report.summary.completenessProblems).toContain('native-inventory-protocol-mismatch:2026-09-04')
        else if (scenario === 'pending-cycle' || scenario === 'active-cycle')
          expect(report.summary.completenessProblems).toContain('nonterminal-inventory-cycle:2026-09-04')
        else if (scenario !== 'complete')
          expect(report.summary.completenessProblems).toContain('native-inventory-batch-mismatch:2026-09-04')
        else {
          expect(report.summary.completenessProblems).not.toContain('native-inventory-batch-mismatch:2026-09-04')
          expect(report.summary.completenessProblems).not.toContain('native-inventory-protocol-mismatch:2026-09-04')
          expect(cycles.every((cycle) => cycle.protocolHash !== data.registration.protocolHash)).toBeTrue()
        }
        expect(report.summary.means.selectionBudgetReturnBps).toBeNull()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('all scheduled native inventories retain zero-batch sessions without filling other evidence gaps', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = fixture()
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const witnesses = []
      const inventory = []
      for (const scope of data.input.inventory) {
        const bytes = JSON.stringify(inventoryFor(data, scope.sessionDate))
        const evidenceHash = sha256(bytes)
        const path = `${directory}/${scope.sessionDate}.json`
        yield* fs.writeFileString(path, bytes)
        witnesses.push({ path, sha256: evidenceHash })
        inventory.push({ ...scope, evidenceHash })
      }
      const report = yield* runMatchedEntryStudy(
        { ...data.input, witnesses, inventory },
        data.registration,
        arrivals,
        data.receipt,
      )
      expect(report.inventories).toHaveLength(5)
      expect(report.strategyProtocolHashes).toEqual([inventoryFor(data).cycles[0]?.protocolHash])
      expect(report.strategyProtocolHashes).not.toContain(data.registration.protocolHash)
      expect(
        report.inventories
          .slice(1)
          .every(
            (entry) =>
              entry.batches.length === 0 && entry.cycles.length === 1 && entry.cycles[0]?.decisionHash === null,
          ),
      ).toBeTrue()
      expect(report.summary.completenessProblems.some((problem) => problem.includes('inventory'))).toBeFalse()
      expect(report.summary.completenessProblems).toContain(`missing-entry-timing:${data.evidence.batchPlan.batchId}`)
      expect(report.summary.means.selectionBudgetReturnBps).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('native inventories round-trip pending entry batches and no-batch cycles', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = fixture()
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const retained = inventoryFor(data)
      const batchRows = retained.batches.map((batch) => ({ ...batch, resultHash: null }))
      const cycles = [...retained.cycles]
      const { receiptHash: _hash, ...original } = retained.receipt
      const receipt = {
        ...original,
        cycleCount: cycles.length,
        batchCount: 1,
        managementBatchCount: 0,
        pendingResultCount: 1,
      }
      const bytes = JSON.stringify({
        ...retained,
        cycles,
        batches: batchRows,
        receipt: { ...receipt, receiptHash: Result.getOrThrow(canonicalHashV1Result(receipt)) },
      })
      const evidenceHash = sha256(bytes)
      const path = `${directory}/inventory.json`
      yield* fs.writeFileString(path, bytes)
      const input = {
        ...data.input,
        study: {
          ...data.input.study,
          batches: data.input.study.batches.map((batch) => ({ ...batch, batchResult: null })),
        },
        inventory: data.input.inventory.map((scope, index) => (index === 0 ? { ...scope, evidenceHash } : scope)),
        witnesses: [{ path, sha256: evidenceHash }],
      }
      const report = yield* runMatchedEntryStudy(input, data.registration, arrivals, data.receipt)
      expect(report.inventories[0]?.batches).toEqual(batchRows)
      expect(report.inventories[0]?.cycles).toEqual(cycles)
      expect(report.summary.completenessProblems).not.toContain('native-inventory-batch-mismatch:2026-09-04')
      expect(report.summary.means.selectionBudgetReturnBps).toBeNull()
      const empty = yield* Effect.result(
        runMatchedEntryStudy(
          { ...input, study: { ...input.study, batches: [] } },
          data.registration,
          arrivals,
          data.receipt,
        ),
      )
      expect(Result.isFailure(empty)).toBeTrue()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('witnessed immediate and delayed arms on the same symbol keep independent fills and hold clocks', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { data, arrivals, at, input } = yield* witnessedFixture()
      const report = yield* runMatchedEntryStudy(input, data.registration, arrivals, data.receipt)
      const pair = report.pairs[0]
      expect(pair?.timingAvailable).toBe(true)
      expect(pair?.immediateMomentum?.fills[0]?.observedAt).toBe(new Date(at + 100).toISOString())
      expect(pair?.delayedMomentum?.fills[0]?.observedAt).toBe(new Date(at + 5200).toISOString())
      expect(pair?.immediateMomentum?.fills[0]?.priceMicros).not.toBe(pair?.delayedMomentum?.fills[0]?.priceMicros)
      expect(pair?.jev?.status).toBe('RESOLVED')
      expect(pair?.jev?.fills[0]?.symbol).toBe(pair?.delayedMomentum?.fills[0]?.symbol)
      expect(pair?.jev?.fills[0]?.observedAt).toBe(pair?.delayedMomentum?.fills[0]?.observedAt)
      expect(pair?.immediateMomentum?.episodes[0]?.exitedAtMs).not.toBe(pair?.delayedMomentum?.episodes[0]?.exitedAtMs)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test.each([
  ['selection-clock', 'Timing receipt belongs to another batch, source or clock'],
  ['decision-file', 'Timing receipt does not bind the committed native entry decision'],
  ['decision-hash', 'Timing receipt does not bind the committed native entry decision'],
] as const)(
  'timing witness rejects an unrelated %s',
  async (variant, message) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const {
          data,
          fs,
          directory,
          arrivals,
          batch,
          committed,
          at,
          clocks,
          timingBytes,
          evidenceHash,
          decisionEvidenceHash,
          input,
        } = yield* witnessedFixture()
        let changed = input
        if (variant === 'selection-clock') {
          changed = {
            ...input,
            timings: [
              {
                batchId: batch.batchPlan.batchId,
                witness: {
                  ...clocks,
                  evidenceHash,
                  decisionEvidenceHash,
                  deterministicSelectedAt: new Date(at - 1).toISOString(),
                },
              },
            ],
          }
        } else {
          const alternate = yield* matchedCommittedDecisionFixture(data.native, data.evidence, '2')
          expect(alternate.contentHash).not.toBe(committed.contentHash)
          if (variant === 'decision-file') {
            const alternateBytes = JSON.stringify(alternate)
            const alternateHash = sha256(alternateBytes)
            const alternatePath = `${directory}/alternate-decision.json`
            yield* fs.writeFileString(alternatePath, alternateBytes)
            changed = {
              ...input,
              witnesses: [...input.witnesses, { path: alternatePath, sha256: alternateHash }],
              timings: [
                {
                  batchId: batch.batchPlan.batchId,
                  witness: { ...clocks, evidenceHash, decisionEvidenceHash: alternateHash },
                },
              ],
            }
          } else {
            const wrongReceiptBytes = JSON.stringify({
              ...JSON.parse(timingBytes),
              decisionHash: alternate.contentHash,
            })
            const wrongReceiptHash = sha256(wrongReceiptBytes)
            const wrongReceiptPath = `${directory}/wrong-timing.json`
            yield* fs.writeFileString(wrongReceiptPath, wrongReceiptBytes)
            changed = {
              ...input,
              witnesses: [...input.witnesses, { path: wrongReceiptPath, sha256: wrongReceiptHash }],
              timings: [
                {
                  batchId: batch.batchPlan.batchId,
                  witness: { ...clocks, decisionEvidenceHash, evidenceHash: wrongReceiptHash },
                },
              ],
            }
          }
        }
        const result = yield* runMatchedEntryStudy(changed, data.registration, arrivals, data.receipt).pipe(
          Effect.result,
        )
        expect(Result.isFailure(result) && result.failure instanceof SignalStudyFailure && result.failure.message).toBe(
          message,
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
  },
  30_000,
)

test('offline command reproduces native observations, prices shared lifecycle once, hashes report and refuses overwrite', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const checkout = yield* fs.makeTempDirectoryScoped()
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const git = (args: readonly string[]) =>
        ChildProcess.make('git', args, { cwd: checkout, stdin: 'ignore', stderr: 'ignore' })
      expect(Number(yield* spawner.exitCode(git(['init', '--quiet'])))).toBe(0)
      yield* fs.writeFileString(`${checkout}/source.ts`, 'export const value = 1\n')
      expect(Number(yield* spawner.exitCode(git(['add', 'source.ts'])))).toBe(0)
      expect(
        Number(
          yield* spawner.exitCode(
            git([
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.invalid',
              '-c',
              'commit.gpgsign=false',
              'commit',
              '--quiet',
              '-m',
              'fixture',
            ]),
          ),
        ),
      ).toBe(0)
      const sourceRevision = (yield* spawner.string(git(['rev-parse', 'HEAD']))).trim()
      let changeDuringEvaluation = false
      let revisionReads = 0
      const run = (args: readonly string[]) =>
        runMatchedCommand(args).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (command._tag !== 'StandardCommand' || command.command !== 'git')
                return Effect.die('Unexpected process in offline matched command')
              expect(command.options.cwd).toBe(fileURLToPath(new URL('../../../../', import.meta.url)))
              const changed =
                changeDuringEvaluation && command.args[0] === 'rev-parse' && ++revisionReads === 2
                  ? fs.writeFileString(`${checkout}/source.ts`, 'export const value = 4\n')
                  : Effect.void
              return changed.pipe(
                Effect.andThen(
                  spawner.spawn(ChildProcess.make('git', command.args, { ...command.options, cwd: checkout })),
                ),
              )
            }),
          ),
        )
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const inputPath = `${directory}/input.json`
      const registeredPath = `${directory}/registration.json`
      const receiptPath = `${directory}/receipt.json`
      const inputText = JSON.stringify(data.input)
      const registeredText = JSON.stringify({ ...data.registration, sourceRevision })
      const receiptText = JSON.stringify(data.receipt.value)
      yield* fs.writeFileString(inputPath, inputText)
      yield* fs.writeFileString(registeredPath, registeredText)
      yield* fs.writeFileString(receiptPath, receiptText)
      const outputPath = `${directory}/report.json`
      const args = [
        '--input',
        inputPath,
        '--input-sha256',
        sha256(inputText),
        '--registration',
        registeredPath,
        '--registration-sha256',
        sha256(registeredText),
        '--arrivals',
        arrivals,
        '--source-receipt',
        receiptPath,
        '--source-receipt-sha256',
        sha256(receiptText),
        '--output',
        outputPath,
      ]
      const mismatchedText = JSON.stringify({ ...data.registration, sourceRevision: '0'.repeat(40) })
      yield* fs.writeFileString(registeredPath, mismatchedText)
      expect(
        Result.isFailure(
          yield* run(args.map((v) => (v === sha256(registeredText) ? sha256(mismatchedText) : v))).pipe(Effect.result),
        ),
      ).toBeTrue()
      expect(yield* fs.exists(outputPath)).toBeFalse()
      yield* fs.writeFileString(registeredPath, registeredText)
      yield* fs.writeFileString(`${checkout}/source.ts`, 'export const value = 2\n')
      expect(Result.isFailure(yield* run(args).pipe(Effect.result))).toBeTrue()
      expect(yield* fs.exists(outputPath)).toBeFalse()
      expect(Number(yield* spawner.exitCode(git(['add', 'source.ts'])))).toBe(0)
      expect(Result.isFailure(yield* run(args).pipe(Effect.result))).toBeTrue()
      expect(yield* fs.exists(outputPath)).toBeFalse()
      expect(
        Number(yield* spawner.exitCode(git(['restore', '--source=HEAD', '--staged', '--worktree', 'source.ts']))),
      ).toBe(0)
      yield* fs.writeFileString(`${checkout}/untracked.ts`, 'export const value = 3\n')
      expect(Result.isFailure(yield* run(args).pipe(Effect.result))).toBeTrue()
      expect(yield* fs.exists(outputPath)).toBeFalse()
      yield* fs.remove(`${checkout}/untracked.ts`)
      changeDuringEvaluation = true
      expect(Result.isFailure(yield* run(args).pipe(Effect.result))).toBeTrue()
      expect(revisionReads).toBe(2)
      expect(yield* fs.exists(outputPath)).toBeFalse()
      changeDuringEvaluation = false
      expect(Number(yield* spawner.exitCode(git(['restore', 'source.ts'])))).toBe(0)
      yield* fs.rename(`${checkout}/.git`, `${checkout}/git-metadata`)
      expect(Result.isFailure(yield* run(args).pipe(Effect.result))).toBeTrue()
      expect(yield* fs.exists(outputPath)).toBeFalse()
      yield* fs.rename(`${checkout}/git-metadata`, `${checkout}/.git`)
      const report = yield* run(args)
      if (report === undefined) return yield* Effect.die('Expected a completed study report')
      expect(report.schemaVersion).toBe('bayn.matched-entry-study.v12')
      expect(report.originalCuts).toEqual([])
      expect(report.sourceEpochs).toEqual([])
      expect(report.summary.completenessProblems).toContain(
        `original-native-cut-not-observed:${report.pairs[0]?.batchId}`,
      )
      expect(report.pairs).toHaveLength(1)
      expect(report.pairs[0]?.jev?.fills[0]?.symbol).toBe(report.pairs[0]?.delayedMomentum?.fills[0]?.symbol)
      expect(report.pairs[0]?.jev?.fills[0]?.observedAt).toBe(report.pairs[0]?.delayedMomentum?.fills[0]?.observedAt)
      expect(report.pairs[0]?.jev?.status).toBe('RESOLVED')
      expect(report.pairs[0]?.jev?.episodes[0]?.exitedAtMs).toBe(
        Date.parse(report.observations[0]?.decidedAt ?? '') +
          100 +
          defaultJevProtocolDocument.maximumHoldingMinutes * 60_000 +
          100,
      )
      expect(report.summary.completion).toBe('INCOMPLETE')
      expect(report.summary.means.selectionBudgetReturnBps).toBeNull()
      const { reportHash, ...material } = report
      expect(Result.getOrThrow(canonicalHashV1Result(material))).toBe(reportHash)
      expect(JSON.parse(yield* fs.readFileString(outputPath))).toEqual(report)
      expect(Result.isFailure(yield* run(args).pipe(Effect.result))).toBeTrue()
      expect(
        Result.isFailure(
          yield* run(args.map((v) => (v === sha256(inputText) ? '0'.repeat(64) : v))).pipe(Effect.result),
        ),
      ).toBeTrue()
      const late = {
        ...data.registration,
        dataRole: MatchedDataRole.Prospective,
        registeredAt: '2026-09-04T13:30:00.000Z',
      }
      for (const retiredDefinition of [
        {
          ...matchedEntryDefinition,
          schemaVersion: 'bayn.matched-entry-definition.v10',
          sourceComparison:
            'bayn.matched-model-input-material.v2 with native epoch, projection sequence and partition offsets',
          costs:
            'Every batch pays its witnessed entry-inference cost on JEV including abstentions. Shared allocated operating cost is charged equally per opportunity. Stress adds ten bps per filled leg.',
        },
        {
          ...matchedEntryDefinition,
          schemaVersion: 'bayn.matched-entry-definition.v11',
          sourceComparison:
            'bayn.matched-model-input-material.v2 with native epoch, projection sequence and partition offsets',
        },
      ]) {
        const oldDefinitionHash = Result.getOrThrow(canonicalHashV1Result(retiredDefinition))
        const oldRegistration = { ...data.registration, definitionHash: oldDefinitionHash }
        const oldResult = yield* runMatchedEntryStudy(data.input, oldRegistration, arrivals, data.receipt).pipe(
          Effect.result,
        )
        expect(Result.isFailure(oldResult)).toBeTrue()
        if (Result.isFailure(oldResult))
          expect(oldResult.failure).toMatchObject({ message: 'Frozen definition or routing assumptions differ' })
      }
      expect(
        Result.isFailure(yield* runMatchedEntryStudy(data.input, late, arrivals, data.receipt).pipe(Effect.result)),
      ).toBeTrue()
      const changedFees = {
        ...data.input,
        study: { ...data.input.study, assumptions: { ...data.input.study.assumptions, feeMultiplierPpm: 2000000 } },
      }
      expect(
        Result.isFailure(
          yield* runMatchedEntryStudy(changedFees, data.registration, arrivals, data.receipt).pipe(Effect.result),
        ),
      ).toBeTrue()
      const duplicate = {
        ...data.input,
        study: { ...data.input.study, batches: [...data.input.study.batches, ...data.input.study.batches] },
      }
      expect(
        Result.isFailure(
          yield* runMatchedEntryStudy(duplicate, data.registration, arrivals, data.receipt).pipe(Effect.result),
        ),
      ).toBeTrue()
      const slowAssumptions = { ...data.input.study.assumptions, latencyMs: 20000 }
      const slow = { ...data.input, study: { ...data.input.study, assumptions: slowAssumptions } }
      const slowReport = yield* runMatchedEntryStudy(
        slow,
        {
          ...data.registration,
          latencyMs: 20000,
          executionAssumptionsHash: Result.getOrThrow(canonicalHashV1Result(slowAssumptions)),
        },
        arrivals,
        data.receipt,
      )
      expect(slowReport.pairs[0]?.jev?.status).toBe('RESOLVED')
      const missingReport = yield* runMatchedEntryStudy(
        { ...data.input, inventory: data.input.inventory.slice(1) },
        data.registration,
        arrivals,
        data.receipt,
      )
      expect(missingReport.summary.completenessProblems).toContain('missing-session-inventory:2026-09-04')
      const mutated = {
        ...data.input,
        study: { ...data.input.study, source: { ...data.input.study.source, dataSha256: 'f'.repeat(64) } },
      }
      expect(
        Result.isFailure(
          yield* runMatchedEntryStudy(mutated, data.registration, arrivals, data.receipt).pipe(Effect.result),
        ),
      ).toBeTrue()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

test.each([
  { latencyMs: 20_000, partialExit: false },
  { latencyMs: 20_000, partialExit: true },
  { latencyMs: 17_500, partialExit: true },
])(
  'long routing latency preserves idle five-second polls and skips only an actual pending exit: %j',
  async ({ latencyMs, partialExit }) => {
    const data = fixture(30_100, partialExit ? 50_100 : undefined)
    const assumptions = { ...data.input.study.assumptions, latencyMs }
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const arrivals = `${directory}/arrivals.gz`
        yield* fs.writeFile(arrivals, gzipSync(data.body))
        const report = yield* runMatchedEntryStudy(
          { ...data.input, study: { ...data.input.study, assumptions } },
          {
            ...data.registration,
            latencyMs: assumptions.latencyMs,
            executionAssumptionsHash: Result.getOrThrow(canonicalHashV1Result(assumptions)),
          },
          arrivals,
          data.receipt,
        )
        const result = report.pairs[0]?.jev
        expect(result?.status).toBe('RESOLVED')
        expect(result?.problems).toEqual([])
        expect(result?.episodes[0]?.reason).toBe(ControlExit.ProtectiveStop)
        const observedAt = Date.parse(report.observations[0]?.observedAt ?? '')
        expect(result?.episodes[0]?.exitedAtMs).toBe(observedAt + (partialExit ? 70_100 : 50_100))
        expect(result?.orders).toHaveLength(partialExit ? 3 : 2)
        expect(result?.orders.filter((order) => order.side === OrderSide.Sell).map((order) => order.atMs)).toEqual(
          partialExit ? [observedAt + 50_100, observedAt + 70_100] : [observedAt + 50_100],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
  },
  30_000,
)

test.each(['timeout', 'interruption', 'defect'] as const)(
  'checkout verification releases its process exactly once after %s and writes no report',
  async (termination) => {
    const data = fixture()
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const inputText = JSON.stringify(data.input)
        const registrationText = JSON.stringify(data.registration)
        yield* fs.writeFileString(`${directory}/input.json`, inputText)
        yield* fs.writeFileString(`${directory}/registration.json`, registrationText)
        const started = yield* Deferred.make<void>()
        let finalized = 0
        const worker = yield* runMatchedCommand([
          '--input',
          `${directory}/input.json`,
          '--input-sha256',
          sha256(inputText),
          '--registration',
          `${directory}/registration.json`,
          '--registration-sha256',
          sha256(registrationText),
          '--arrivals',
          `${directory}/absent.gz`,
          '--source-receipt',
          `${directory}/absent.json`,
          '--source-receipt-sha256',
          '0'.repeat(64),
          '--output',
          `${directory}/report.json`,
        ]).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
                Effect.sync(() => {
                  finalized += 1
                }),
              ).pipe(Effect.andThen(termination === 'defect' ? Effect.die('synthetic Git defect') : Effect.never)),
            ),
          ),
          Effect.forkScoped,
        )
        yield* Deferred.await(started)
        if (termination === 'timeout') yield* TestClock.adjust('10 seconds')
        if (termination === 'interruption') yield* Fiber.interrupt(worker)
        expect(Exit.isFailure(yield* Fiber.await(worker))).toBeTrue()
        expect(finalized).toBe(1)
        expect(yield* fs.exists(`${directory}/report.json`)).toBeFalse()
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.provide(NodeServices.layer)),
    )
  },
)

test('matched studies reject a registered protocol with a different capital-risk budget', async () => {
  const data = fixture(undefined, undefined, 9)
  const result = await Effect.runPromise(
    runMatchedEntryStudy(data.input, data.registration, '/unused-matched-arrivals', data.receipt).pipe(
      Effect.result,
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result))
    expect(result.failure).toMatchObject({ message: 'Matched lifecycle requires the frozen protective protocol' })
})

const makeBaynCostSourceFixtures = (sessionDateInput: string, accountId = 'paper-test') => {
  const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)(sessionDateInput)
  const nextSessionDate = Schema.decodeUnknownSync(IsoDateSchema)(
    new Date(Date.parse(sessionDate) + 86_400_000).toISOString().slice(0, 10),
  )
  const observedAt = `${sessionDate}T14:00:00.000Z`
  const accountBindingHash = Result.getOrThrow(
    canonicalHashV1Result({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
  )
  const rateCard = {
    schemaVersion: 'bayn.inference-rate-card.v1',
    rates: [
      {
        provider: 'typesafe',
        model: 'jev-1.13.0',
        currency: 'USD',
        source: 'synthetic rate card fixture',
        effectiveFrom: `${sessionDate}T00:00:00.000Z`,
        effectiveUntil: '2026-12-31T23:59:59.999Z',
        inputMicrosPerMillionTokens: '42000',
        outputMicrosPerMillionTokens: '0',
      },
    ],
  } as const
  const buildInferenceReport = (options: { missing?: boolean; notDispatched?: boolean } = {}) => {
    const row = expenseSourceFixture({
      accountId,
      observedAt,
      inputTokens: 100_000,
      missing: options.missing,
      notDispatched: options.notDispatched,
      state: { task: { decisionPurpose: 'ENTRY' } },
    })
    const { accountId: _account, sessionDate: _sessionDate, asOf, ...request } = row
    const evidence = {
      schemaVersion: 'bayn.inference-cost-evidence.v2' as const,
      accountBindingHash,
      sessionDate,
      asOf,
      requests: [request],
    }
    const report = Result.getOrThrow(costReportFromEvidence(evidence, rateCard))
    return { row: { ...row, sessionDate }, evidence, report }
  }
  const metered = buildInferenceReport()
  const undispatched = buildInferenceReport({ notDispatched: true })
  const missingUsage = buildInferenceReport({ missing: true })

  const buildLedgerReportV3 = (missing: boolean) => {
    const target = missing ? missingUsage : metered
    const quote = Result.getOrThrow(makeInferenceExpenseQuote(target.row, rateCard))
    const coverage = Result.getOrThrow(
      expenseCoverageFromEvidence(target.evidence, accountId, [{ quote, verifiedAt: target.row.asOf }]),
    )
    const ledgerV2 = {
      schemaVersion: 'bayn.inference-expense-ledger-report.v2' as const,
      accountBindingHash,
      sessionDate,
      sourceAsOf: target.row.asOf,
      ledgerTimestampMax: '1',
      verifiedSessionTransferCount: missing ? 0 : 1,
      ledger: 7002,
      unit: 'USD_PICO' as const,
      invoiceReconciled: false as const,
      exactLedgerPrefix: true as const,
      quotedRequestCount: 1,
      claimedRequestCount: 1,
      pricedRequestCount: missing ? 0 : 1,
      gapRequestCount: missing ? 1 : 0,
      transferCount: missing ? 0 : 1,
      knownEstimatedCostPicoUsd: missing ? '0' : '4200000000',
    }
    return {
      ledgerV2,
      ledgerV3: makeInferenceExpenseSessionReport(ledgerV2, coverage, target.row.asOf),
    }
  }

  const invoiceSourceHash = '1'.repeat(64)
  const sharedInvoiceSourceHash = '3'.repeat(64)
  const verifiedSources = new Set([invoiceSourceHash, sharedInvoiceSourceHash])
  const buildOperatingEvidence = (complete: boolean, partialResearch = false): OperatingCostEvidence => ({
    schemaVersion: 'bayn.operating-cost-evidence.v1',
    accountBindingHash,
    sessionDate,
    asOf: `${sessionDate}T23:00:00.000Z`,
    currency: 'USD',
    trading: null,
    coverage: Object.values(OperatingCostCategory).map((category) => ({
      category,
      status:
        partialResearch && category === OperatingCostCategory.Research
          ? OperatingCostCoverage.Partial
          : complete
            ? OperatingCostCoverage.Complete
            : OperatingCostCoverage.Unknown,
      sourceHash:
        complete || (partialResearch && category === OperatingCostCategory.Research) ? invoiceSourceHash : null,
    })),
    consumption: [],
    prepaidFunding: [],
  })

  const completeZeroOperatingEvidence = buildOperatingEvidence(true)
  const completeZeroOperatingReport = Result.getOrThrow(
    makeOperatingCostReport(undispatched.report, completeZeroOperatingEvidence, verifiedSources),
  )
  const completePositiveOperatingEvidence: OperatingCostEvidence = {
    ...completeZeroOperatingEvidence,
    consumption: [
      {
        provider: 'reviewed-provider',
        documentId: '2'.repeat(64),
        lineId: 'line-1',
        sourceHash: invoiceSourceHash,
        category: OperatingCostCategory.Inference,
        serviceStartDate: sessionDate,
        serviceEndDateExclusive: nextSessionDate,
        grossAmountMicros: '5000',
        credits: [],
        allocations: [{ accountBindingHash, sessionDate, amountMicros: '5000', sourceHash: invoiceSourceHash }],
        unallocatedMicros: '0',
      },
    ],
  }
  const completePositiveOperatingReport = Result.getOrThrow(
    makeOperatingCostReport(metered.report, completePositiveOperatingEvidence, verifiedSources),
  )
  const completePositiveSharedOperatingEvidence: OperatingCostEvidence = {
    ...completePositiveOperatingEvidence,
    consumption: [
      ...completePositiveOperatingEvidence.consumption,
      {
        provider: 'shared-provider',
        documentId: '4'.repeat(64),
        lineId: 'data-1',
        sourceHash: sharedInvoiceSourceHash,
        category: OperatingCostCategory.Data,
        serviceStartDate: sessionDate,
        serviceEndDateExclusive: nextSessionDate,
        grossAmountMicros: '2000',
        credits: [],
        allocations: [{ accountBindingHash, sessionDate, amountMicros: '2000', sourceHash: sharedInvoiceSourceHash }],
        unallocatedMicros: '0',
      },
      {
        provider: 'shared-provider',
        documentId: '4'.repeat(64),
        lineId: 'infra-1',
        sourceHash: sharedInvoiceSourceHash,
        category: OperatingCostCategory.Infrastructure,
        serviceStartDate: sessionDate,
        serviceEndDateExclusive: nextSessionDate,
        grossAmountMicros: '3000',
        credits: [],
        allocations: [{ accountBindingHash, sessionDate, amountMicros: '3000', sourceHash: sharedInvoiceSourceHash }],
        unallocatedMicros: '0',
      },
      {
        provider: 'shared-provider',
        documentId: '4'.repeat(64),
        lineId: 'research-1',
        sourceHash: sharedInvoiceSourceHash,
        category: OperatingCostCategory.Research,
        serviceStartDate: sessionDate,
        serviceEndDateExclusive: nextSessionDate,
        grossAmountMicros: '1000',
        credits: [],
        allocations: [{ accountBindingHash, sessionDate, amountMicros: '1000', sourceHash: sharedInvoiceSourceHash }],
        unallocatedMicros: '0',
      },
    ],
  }
  const completePositiveSharedOperatingReport = Result.getOrThrow(
    makeOperatingCostReport(metered.report, completePositiveSharedOperatingEvidence, verifiedSources),
  )
  const incompleteOperatingEvidence = buildOperatingEvidence(false)
  const incompleteOperatingReport = Result.getOrThrow(
    makeOperatingCostReport(metered.report, incompleteOperatingEvidence, verifiedSources),
  )
  const partialCategoryOperatingReport = Result.getOrThrow(
    makeOperatingCostReport(metered.report, buildOperatingEvidence(true, true), verifiedSources),
  )
  const missingMeteredOperatingReport = Result.getOrThrow(
    makeOperatingCostReport(missingUsage.report, completeZeroOperatingEvidence, verifiedSources),
  )
  const completeEconomicReport = {
    schemaVersion: 'bayn.inference-economic-report.v1' as const,
    inference: metered.report,
    economic: completePositiveOperatingReport,
  }
  const completePositiveSharedEconomicReport = {
    schemaVersion: 'bayn.inference-economic-report.v1' as const,
    inference: metered.report,
    economic: completePositiveSharedOperatingReport,
  }
  const incompleteEconomicReport = {
    schemaVersion: 'bayn.inference-economic-report.v1' as const,
    inference: metered.report,
    economic: incompleteOperatingReport,
  }

  return {
    accountBindingHash,
    inferenceReportV3: metered.report,
    ...buildLedgerReportV3(true),
    meteredLedgerV3: buildLedgerReportV3(false).ledgerV3,
    completeZeroOperatingEvidence,
    completeZeroOperatingReport,
    completePositiveOperatingEvidence,
    completePositiveOperatingReport,
    completePositiveSharedOperatingEvidence,
    completePositiveSharedOperatingReport,
    completePositiveSharedEconomicReport,
    incompleteOperatingEvidence,
    incompleteOperatingReport,
    partialCategoryOperatingReport,
    missingMeteredOperatingReport,
    completeEconomicReport,
    incompleteEconomicReport,
  }
}

test('matched study enforces disjoint roles for calibration, cost claims, source receipt and arrivals archive', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      const arrivalsBytes = gzipSync(data.body)
      yield* fs.writeFile(arrivals, arrivalsBytes)
      const sourceReceiptText = JSON.stringify(data.receipt.value)
      const sourceReceiptPath = `${directory}/source-receipt.json`
      yield* fs.writeFileString(sourceReceiptPath, sourceReceiptText)
      const spacedSourceReceiptText = `${sourceReceiptText} \n`
      const spacedSourceReceiptPath = `${directory}/source-receipt-copy.json`
      const spacedSourceReceiptHash = sha256(spacedSourceReceiptText)
      yield* fs.writeFileString(spacedSourceReceiptPath, spacedSourceReceiptText)
      const registrationText = JSON.stringify(data.registration)
      const registrationCopyPath = `${directory}/registration-copy.json`
      const registrationCopyHash = sha256(registrationText)
      yield* fs.writeFileString(registrationCopyPath, registrationText)
      const inventoryText = JSON.stringify(inventoryFor(data))
      const inventoryHash = sha256(inventoryText)
      const inventoryPath = `${directory}/inventory.json`
      yield* fs.writeFileString(inventoryPath, inventoryText)
      const latencyBytes = new TextEncoder().encode('latency-calibration-v1\n')
      const latencyHash = sha256(latencyBytes)
      const latencyPath = `${directory}/latency.txt`
      yield* fs.writeFile(latencyPath, latencyBytes)
      const capacityBytes = new TextEncoder().encode('capacity-calibration-v1\n')
      const capacityHash = sha256(capacityBytes)
      const capacityPath = `${directory}/capacity.txt`
      yield* fs.writeFile(capacityPath, capacityBytes)
      const basisBytes = new TextEncoder().encode('reviewed-cost-source-packet\n')
      const basisHash = sha256(basisBytes)
      const basisPath = `${directory}/basis.txt`
      yield* fs.writeFile(basisPath, basisBytes)
      const batchId = data.evidence.batchPlan.batchId
      const sessionDate = data.native.snapshot.manifest.sessionDate

      const makeReceipt = (
        kind: 'INFERENCE' | 'SHARED_OPERATING',
        sourceEvidenceHash: string,
        costMicros = '0',
        unresolvedCount = 0,
      ) => {
        const receipt = {
          schemaVersion: 'bayn.matched-entry-cost-witness.v1' as const,
          batchId,
          sessionDate,
          kind,
          costMicros,
          unresolvedCount,
          sourceEvidenceHash,
        }
        const text = JSON.stringify(receipt)
        return { receipt, text, hash: sha256(text) }
      }

      const validInf = makeReceipt('INFERENCE', basisHash, '17', 0)
      const validInfPath = `${directory}/valid-inf.json`
      yield* fs.writeFileString(validInfPath, validInf.text)
      const validShared = makeReceipt('SHARED_OPERATING', basisHash, '0', 0)
      const validSharedPath = `${directory}/valid-shared.json`
      yield* fs.writeFileString(validSharedPath, validShared.text)

      // Positive control: all roles strictly disjoint, shared reviewed cost source allowed.
      const validReport = yield* runMatchedEntryStudy(
        {
          ...data.input,
          inventory: data.input.inventory.map((entry, index) =>
            index === 0 ? { ...entry, evidenceHash: inventoryHash } : entry,
          ),
          witnesses: [
            { path: latencyPath, sha256: latencyHash },
            { path: capacityPath, sha256: capacityHash },
            { path: inventoryPath, sha256: inventoryHash },
            { path: basisPath, sha256: basisHash },
            { path: validInfPath, sha256: validInf.hash },
            { path: validSharedPath, sha256: validShared.hash },
          ],
          costs: [
            {
              batchId,
              inference: { costMicros: '17', evidenceHash: validInf.hash, unresolvedCount: 0 },
              sharedOperating: { costMicros: '0', evidenceHash: validShared.hash, unresolvedCount: 0 },
            },
          ],
        },
        { ...data.registration, latencyEvidenceHash: latencyHash, capacityEvidenceHash: capacityHash },
        arrivals,
        data.receipt,
      )
      expect(validReport.summary.completenessProblems).not.toContain('missing-latency-calibration')
      expect(validReport.summary.completenessProblems).not.toContain('missing-capacity-calibration')
      expect(validReport.pairs[0]?.inferenceCostMicros).toBe('17')
      expect(validReport.pairs[0]?.sharedOperatingCostMicros).toBe('0')

      const arrivalsReceipt = makeReceipt('INFERENCE', data.input.study.source.dataSha256)
      const arrivalsReceiptPath = `${directory}/arrivals-receipt.json`
      yield* fs.writeFileString(arrivalsReceiptPath, arrivalsReceipt.text)

      const sourceReceiptAlias = makeReceipt('INFERENCE', data.receipt.contentHash)
      const sourceReceiptAliasPath = `${directory}/source-receipt-alias.json`
      yield* fs.writeFileString(sourceReceiptAliasPath, sourceReceiptAlias.text)

      const spacedSourceReceiptAlias = makeReceipt('INFERENCE', spacedSourceReceiptHash)
      const spacedSourceReceiptAliasPath = `${directory}/spaced-source-receipt-alias.json`
      yield* fs.writeFileString(spacedSourceReceiptAliasPath, spacedSourceReceiptAlias.text)

      const registrationCopyAlias = makeReceipt('SHARED_OPERATING', registrationCopyHash)
      const registrationCopyAliasPath = `${directory}/registration-copy-alias.json`
      yield* fs.writeFileString(registrationCopyAliasPath, registrationCopyAlias.text)

      const cases = [
        {
          name: 'claim aliases latency calibration',
          registration: { ...data.registration, latencyEvidenceHash: validInf.hash },
          input: {
            ...data.input,
            witnesses: [
              { path: validInfPath, sha256: validInf.hash },
              { path: basisPath, sha256: basisHash },
            ],
            costs: [
              {
                batchId,
                inference: { costMicros: '17', evidenceHash: validInf.hash, unresolvedCount: 0 },
                sharedOperating: null,
              },
            ],
          },
          expectedMessage: 'Private witness hashes must stay disjoint across study roles',
        },
        {
          name: 'claim aliases capacity calibration',
          registration: { ...data.registration, capacityEvidenceHash: validShared.hash },
          input: {
            ...data.input,
            witnesses: [
              { path: validSharedPath, sha256: validShared.hash },
              { path: basisPath, sha256: basisHash },
            ],
            costs: [
              {
                batchId,
                inference: null,
                sharedOperating: { costMicros: '0', evidenceHash: validShared.hash, unresolvedCount: 0 },
              },
            ],
          },
          expectedMessage: 'Private witness hashes must stay disjoint across study roles',
        },
        {
          name: 'latency aliases capacity calibration',
          registration: { ...data.registration, latencyEvidenceHash: latencyHash, capacityEvidenceHash: latencyHash },
          input: { ...data.input, witnesses: [{ path: latencyPath, sha256: latencyHash }] },
          expectedMessage: 'Private witness hashes must stay disjoint across study roles',
        },
        {
          name: 'calibration aliases inventory',
          registration: { ...data.registration, latencyEvidenceHash: inventoryHash },
          input: {
            ...data.input,
            inventory: data.input.inventory.map((entry, index) =>
              index === 0 ? { ...entry, evidenceHash: inventoryHash } : entry,
            ),
            witnesses: [{ path: inventoryPath, sha256: inventoryHash }],
          },
          expectedMessage: 'Private witness hashes must stay disjoint across study roles',
        },
        {
          name: 'calibration aliases source receipt',
          registration: { ...data.registration, capacityEvidenceHash: data.receipt.contentHash },
          input: { ...data.input, witnesses: [{ path: sourceReceiptPath, sha256: data.receipt.contentHash }] },
          expectedMessage: 'Private witness hashes must stay disjoint across study roles',
        },
        {
          name: 'calibration aliases arrivals archive',
          registration: { ...data.registration, latencyEvidenceHash: data.input.study.source.dataSha256 },
          input: {
            ...data.input,
            witnesses: [{ path: arrivals, sha256: data.input.study.source.dataSha256 }],
          },
          expectedMessage: 'Private witness hashes must stay disjoint across study roles',
        },
        {
          name: 'cost source aliases arrivals archive',
          registration: data.registration,
          input: {
            ...data.input,
            witnesses: [
              { path: arrivalsReceiptPath, sha256: arrivalsReceipt.hash },
              { path: arrivals, sha256: data.input.study.source.dataSha256 },
            ],
            costs: [
              {
                batchId,
                inference: { costMicros: '0', evidenceHash: arrivalsReceipt.hash, unresolvedCount: 0 },
                sharedOperating: null,
              },
            ],
          },
          expectedMessage: aliasedCostSourceFailure,
        },
        {
          name: 'cost source aliases source receipt raw bytes',
          registration: data.registration,
          input: {
            ...data.input,
            witnesses: [
              { path: sourceReceiptAliasPath, sha256: sourceReceiptAlias.hash },
              { path: sourceReceiptPath, sha256: data.receipt.contentHash },
            ],
            costs: [
              {
                batchId,
                inference: { costMicros: '0', evidenceHash: sourceReceiptAlias.hash, unresolvedCount: 0 },
                sharedOperating: null,
              },
            ],
          },
          expectedMessage: aliasedCostSourceFailure,
        },
        {
          name: 'cost source copies source receipt with extra whitespace',
          registration: data.registration,
          input: {
            ...data.input,
            witnesses: [
              { path: spacedSourceReceiptAliasPath, sha256: spacedSourceReceiptAlias.hash },
              { path: spacedSourceReceiptPath, sha256: spacedSourceReceiptHash },
            ],
            costs: [
              {
                batchId,
                inference: { costMicros: '0', evidenceHash: spacedSourceReceiptAlias.hash, unresolvedCount: 0 },
                sharedOperating: null,
              },
            ],
          },
          expectedMessage: aliasedCostSourceFailure,
        },
        {
          name: 'cost source copies registration document',
          registration: data.registration,
          input: {
            ...data.input,
            witnesses: [
              { path: registrationCopyAliasPath, sha256: registrationCopyAlias.hash },
              { path: registrationCopyPath, sha256: registrationCopyHash },
            ],
            costs: [
              {
                batchId,
                inference: null,
                sharedOperating: { costMicros: '0', evidenceHash: registrationCopyAlias.hash, unresolvedCount: 0 },
              },
            ],
          },
          expectedMessage: aliasedCostSourceFailure,
        },
      ] as const

      for (const testCase of cases) {
        const result = yield* runMatchedEntryStudy(testCase.input, testCase.registration, arrivals, data.receipt).pipe(
          Effect.result,
        )
        expect(Result.isFailure(result), testCase.name).toBeTrue()
        if (Result.isFailure(result)) {
          expect(result.failure, testCase.name).toBeInstanceOf(SignalStudyFailure)
          if (result.failure instanceof SignalStudyFailure)
            expect(result.failure.message, testCase.name).toBe(testCase.expectedMessage)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

test('matched study rejects empty source bytes and undeclared or nested allocation receipts', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const batchId = data.evidence.batchPlan.batchId
      const sessionDate = data.native.snapshot.manifest.sessionDate

      const undeclaredReceipt = {
        schemaVersion: 'bayn.matched-entry-cost-witness.v1' as const,
        batchId,
        sessionDate,
        kind: 'INFERENCE' as const,
        costMicros: '0',
        unresolvedCount: 0,
        sourceEvidenceHash: '9'.repeat(64),
      }
      const nestedWrapper = {
        reviewedBy: 'synthetic-wrapper',
        packets: [{ child: undeclaredReceipt }],
      }

      const emptyFilePath = `${directory}/empty-cal.bin`
      const emptyBytes = new Uint8Array(0)
      const emptyHash = sha256(emptyBytes)
      yield* fs.writeFile(emptyFilePath, emptyBytes)

      const emptyCalResult = yield* runMatchedEntryStudy(
        { ...data.input, witnesses: [{ path: emptyFilePath, sha256: emptyHash }] },
        { ...data.registration, latencyEvidenceHash: emptyHash },
        arrivals,
        data.receipt,
      ).pipe(Effect.result)
      expect(Result.isFailure(emptyCalResult)).toBeTrue()
      if (Result.isFailure(emptyCalResult))
        expect(emptyCalResult.failure).toMatchObject({ message: 'Referenced private witness cannot be empty' })

      const undeclaredCalText = JSON.stringify(undeclaredReceipt)
      const undeclaredCalHash = sha256(undeclaredCalText)
      const undeclaredCalPath = `${directory}/undeclared-cal.json`
      yield* fs.writeFileString(undeclaredCalPath, undeclaredCalText)
      const undeclaredCalResult = yield* runMatchedEntryStudy(
        { ...data.input, witnesses: [{ path: undeclaredCalPath, sha256: undeclaredCalHash }] },
        { ...data.registration, latencyEvidenceHash: undeclaredCalHash },
        arrivals,
        data.receipt,
      ).pipe(Effect.result)
      expect(Result.isFailure(undeclaredCalResult)).toBeTrue()

      const malformedSources = [
        {
          name: 'zero-byte source',
          bytes: new Uint8Array(0),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be empty',
        },
        {
          name: 'whitespace-only source',
          bytes: new TextEncoder().encode(' \t\r\n '),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be empty',
        },
        {
          name: 'empty JSON object source',
          bytes: new TextEncoder().encode('{}'),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be empty',
        },
        {
          name: 'empty JSON array source',
          bytes: new TextEncoder().encode('[]'),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be empty',
        },
        {
          name: 'JSON null source',
          bytes: new TextEncoder().encode('null'),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be empty',
        },
        {
          name: 'undeclared allocation receipt (complete)',
          bytes: new TextEncoder().encode(JSON.stringify(undeclaredReceipt)),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be or contain a matched allocation receipt',
        },
        {
          name: 'undeclared allocation receipt (partial)',
          bytes: new TextEncoder().encode(JSON.stringify(undeclaredReceipt)),
          unresolvedCount: 1,
          expectedMessage: 'Cost source witness cannot be or contain a matched allocation receipt',
        },
        {
          name: 'nested allocation receipt wrapper (complete)',
          bytes: new TextEncoder().encode(JSON.stringify(nestedWrapper)),
          unresolvedCount: 0,
          expectedMessage: 'Cost source witness cannot be or contain a matched allocation receipt',
        },
        {
          name: 'nested allocation receipt wrapper (partial)',
          bytes: new TextEncoder().encode(JSON.stringify(nestedWrapper)),
          unresolvedCount: 1,
          expectedMessage: 'Cost source witness cannot be or contain a matched allocation receipt',
        },
      ] as const

      for (const [index, entry] of malformedSources.entries()) {
        const sourceHash = sha256(entry.bytes)
        const sourcePath = `${directory}/source-${index}.bin`
        yield* fs.writeFile(sourcePath, entry.bytes)
        const receipt = {
          schemaVersion: 'bayn.matched-entry-cost-witness.v1' as const,
          batchId,
          sessionDate,
          kind: 'INFERENCE' as const,
          costMicros: '0',
          unresolvedCount: entry.unresolvedCount,
          sourceEvidenceHash: sourceHash,
        }
        const receiptText = JSON.stringify(receipt)
        const receiptHash = sha256(receiptText)
        const receiptPath = `${directory}/receipt-${index}.json`
        yield* fs.writeFileString(receiptPath, receiptText)
        const result = yield* runMatchedEntryStudy(
          {
            ...data.input,
            witnesses: [
              { path: receiptPath, sha256: receiptHash },
              { path: sourcePath, sha256: sourceHash },
            ],
            costs: [
              {
                batchId,
                inference: { costMicros: '0', evidenceHash: receiptHash, unresolvedCount: entry.unresolvedCount },
                sharedOperating: null,
              },
            ],
          },
          data.registration,
          arrivals,
          data.receipt,
        ).pipe(Effect.result)
        expect(Result.isFailure(result), entry.name).toBeTrue()
        if (Result.isFailure(result)) {
          expect(result.failure, entry.name).toBeInstanceOf(SignalStudyFailure)
          if (result.failure instanceof SignalStudyFailure)
            expect(result.failure.message, entry.name).toBe(entry.expectedMessage)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

const runCostSourceCase = (
  data: ReturnType<typeof fixture>,
  arrivals: string,
  directory: string,
  id: number,
  kind: 'INFERENCE' | 'SHARED_OPERATING',
  sourcePayload: unknown,
  costMicros: string,
  unresolvedCount: number,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const batchId = data.evidence.batchPlan.batchId
    const sessionDate = data.native.snapshot.manifest.sessionDate
    const sourceText = typeof sourcePayload === 'string' ? sourcePayload : JSON.stringify(sourcePayload)
    const sourceHash = sha256(sourceText)
    const sourcePath = `${directory}/bayn-source-${id}.json`
    yield* fs.writeFileString(sourcePath, sourceText)
    const receipt = {
      schemaVersion: 'bayn.matched-entry-cost-witness.v1' as const,
      batchId,
      sessionDate,
      kind,
      costMicros,
      unresolvedCount,
      sourceEvidenceHash: sourceHash,
    }
    const receiptText = JSON.stringify(receipt)
    const receiptHash = sha256(receiptText)
    const receiptPath = `${directory}/bayn-receipt-${id}.json`
    yield* fs.writeFileString(receiptPath, receiptText)
    const claim = { costMicros, evidenceHash: receiptHash, unresolvedCount }
    return {
      receipt: { ...receipt, evidenceHash: receiptHash },
      result: yield* runMatchedEntryStudy(
        {
          ...data.input,
          witnesses: [
            { path: receiptPath, sha256: receiptHash },
            { path: sourcePath, sha256: sourceHash },
          ],
          costs: [
            {
              batchId,
              inference: kind === 'INFERENCE' ? claim : null,
              sharedOperating: kind === 'SHARED_OPERATING' ? claim : null,
            },
          ],
        },
        data.registration,
        arrivals,
        data.receipt,
      ).pipe(Effect.result),
    }
  })

test('matched study rejects incomplete or mismatched recognized Bayn inference and operating cost sources', async () => {
  const data = fixture()
  const sessionDate = data.native.snapshot.manifest.sessionDate
  const accountId = data.native.portfolio.brokerState.account.accountId
  const baynSources = makeBaynCostSourceFixtures(sessionDate, accountId)
  const otherSessionSources = makeBaynCostSourceFixtures(data.registration.sessionDates[1] ?? '2026-09-08', accountId)
  const foreignAccountSources = makeBaynCostSourceFixtures(sessionDate, 'other-idle-account')
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))

      const tamperedOperatingReport = {
        ...baynSources.completePositiveOperatingReport,
        totalOperatingCostMicros: '0',
      }

      const rejectedCases = [
        {
          name: 'wrapped incomplete ledger v3 as complete positive inference',
          kind: 'INFERENCE' as const,
          source: { wrapper: 'audit-envelope', report: baynSources.ledgerV3 },
          costMicros: '17',
          unresolvedCount: 0,
        },
        {
          name: 'wrapped incomplete ledger v3 as certified zero inference',
          kind: 'INFERENCE' as const,
          source: { wrapper: 'audit-envelope', report: baynSources.ledgerV3 },
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'metered-complete but invoice-unreconciled ledger v3 as complete inference',
          kind: 'INFERENCE' as const,
          source: baynSources.meteredLedgerV3,
          costMicros: '17',
          unresolvedCount: 0,
        },
        {
          name: 'ledger v2 unreconciled as certified zero inference',
          kind: 'INFERENCE' as const,
          source: baynSources.ledgerV2,
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'standalone inference cost report v3 as complete inference',
          kind: 'INFERENCE' as const,
          source: baynSources.inferenceReportV3,
          costMicros: '17',
          unresolvedCount: 0,
        },
        {
          name: 'wrapped incomplete operating report v2 as certified zero shared operating',
          kind: 'SHARED_OPERATING' as const,
          source: { reviewedPacket: baynSources.incompleteOperatingReport },
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'wrapped incomplete operating report v2 as certified zero inference',
          kind: 'INFERENCE' as const,
          source: { reviewedPacket: baynSources.incompleteOperatingReport },
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'operating report v2 with partial RESEARCH category as complete shared operating',
          kind: 'SHARED_OPERATING' as const,
          source: baynSources.partialCategoryOperatingReport,
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'operating report v2 with missing metered inference usage as complete inference',
          kind: 'INFERENCE' as const,
          source: baynSources.missingMeteredOperatingReport,
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'operating report v2 with tampered reportHash',
          kind: 'SHARED_OPERATING' as const,
          source: tamperedOperatingReport,
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'operating evidence v1 packet with UNKNOWN categories as certified zero',
          kind: 'SHARED_OPERATING' as const,
          source: { evidence: baynSources.incompleteOperatingEvidence, artifacts: [] },
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'inference-economic report v1 with incomplete economic as complete inference',
          kind: 'INFERENCE' as const,
          source: baynSources.incompleteEconomicReport,
          costMicros: '17',
          unresolvedCount: 0,
        },
        {
          name: 'inference-only ledger v3 used for shared operating even as partial',
          kind: 'SHARED_OPERATING' as const,
          source: baynSources.ledgerV3,
          costMicros: '17',
          unresolvedCount: 1,
        },
        {
          name: 'complete operating report v2 from another session date',
          kind: 'SHARED_OPERATING' as const,
          source: otherSessionSources.completeZeroOperatingReport,
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'complete zero operating report v2 from another account',
          kind: 'INFERENCE' as const,
          source: foreignAccountSources.completeZeroOperatingReport,
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'opaque JSON explicitly declaring invoiceReconciled=false as certified zero',
          kind: 'INFERENCE' as const,
          source: { invoiceId: 'inv-1', invoiceReconciled: false, totalMicros: '0' },
          costMicros: '0',
          unresolvedCount: 0,
        },
        {
          name: 'opaque JSON bare METERED_ESTIMATE as complete cost',
          kind: 'INFERENCE' as const,
          source: { coverage: 'METERED_ESTIMATE', estimatedTotalCostMicros: '17' },
          costMicros: '17',
          unresolvedCount: 0,
        },
        {
          name: 'opaque JSON declaring UNKNOWN category coverage as certified zero',
          kind: 'SHARED_OPERATING' as const,
          source: { categories: [{ category: 'DATA', coverage: 'UNKNOWN' }] },
          costMicros: '0',
          unresolvedCount: 0,
        },
      ] as const

      for (const [index, entry] of rejectedCases.entries()) {
        const { result } = yield* runCostSourceCase(
          data,
          arrivals,
          directory,
          index + 1,
          entry.kind,
          entry.source,
          entry.costMicros,
          entry.unresolvedCount,
        )
        expect(Result.isFailure(result), entry.name).toBeTrue()
        if (Result.isFailure(result)) expect(result.failure, entry.name).toBeInstanceOf(SignalStudyFailure)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

test('matched study accepts certified valid and zero costs backed by complete Bayn reports and opaque packets', async () => {
  const data = fixture()
  const sessionDate = data.native.snapshot.manifest.sessionDate
  const baynSources = makeBaynCostSourceFixtures(sessionDate, data.native.portfolio.brokerState.account.accountId)
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))

      const acceptedCompleteCases = [
        {
          name: 'complete zero operating report v2 for certified zero shared operating',
          kind: 'SHARED_OPERATING' as const,
          source: baynSources.completeZeroOperatingReport,
          costMicros: '0',
          reconciledForQualification: true,
        },
        {
          name: 'complete positive operating report v2 for complete inference',
          kind: 'INFERENCE' as const,
          source: baynSources.completePositiveOperatingReport,
          costMicros: '5000',
          reconciledForQualification: true,
        },
        {
          name: 'complete inference-economic report v1 for complete inference',
          kind: 'INFERENCE' as const,
          source: baynSources.completeEconomicReport,
          costMicros: '5000',
          reconciledForQualification: true,
        },
        {
          name: 'complete inference-economic report v1 for certified zero shared operating',
          kind: 'SHARED_OPERATING' as const,
          source: baynSources.completeEconomicReport,
          costMicros: '0',
          reconciledForQualification: true,
        },
        {
          name: 'complete operating evidence v1 packet for certified zero shared operating',
          kind: 'SHARED_OPERATING' as const,
          source: { evidence: baynSources.completeZeroOperatingEvidence, artifacts: [] },
          costMicros: '0',
          reconciledForQualification: true,
        },
        {
          name: 'opaque reviewed invoice JSON for certified zero inference',
          kind: 'INFERENCE' as const,
          source: { invoiceId: 'inv-2026-09-04', provider: 'reviewed-vendor', totalMicros: '0' },
          costMicros: '0',
          reconciledForQualification: false,
        },
      ] as const

      for (const [index, entry] of acceptedCompleteCases.entries()) {
        const { receipt, result } = yield* runCostSourceCase(
          data,
          arrivals,
          directory,
          index + 1,
          entry.kind,
          entry.source,
          entry.costMicros,
          0,
        )
        expect(Result.isSuccess(result), entry.name).toBeTrue()
        const report = Result.getOrThrow(result)
        expect<unknown>(report.costReceipts, entry.name).toEqual([receipt])
        expect(
          entry.kind === 'INFERENCE'
            ? report.pairs[0]?.inferenceCostMicros
            : report.pairs[0]?.sharedOperatingCostMicros,
          entry.name,
        ).toBe(entry.costMicros)
        if (entry.reconciledForQualification) {
          expect(report.summary.completenessProblems, entry.name).not.toContain(
            `unreconciled-cost-source:${sessionDate}:${entry.kind}`,
          )
        } else {
          expect(report.summary.completenessProblems, entry.name).toContain(
            `unreconciled-cost-source:${sessionDate}:${entry.kind}`,
          )
          expect(report.summary.completion, entry.name).toBe('INCOMPLETE')
          expect(report.summary.means.jevNetBudgetReturnBps, entry.name).toBeNull()
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

test('matched study preserves supported partial subtotals from incomplete Bayn cost reports with unknown final cost', async () => {
  const data = fixture()
  const baynSources = makeBaynCostSourceFixtures(
    data.native.snapshot.manifest.sessionDate,
    data.native.portfolio.brokerState.account.accountId,
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))

      const acceptedPartialCases = [
        {
          name: 'wrapped incomplete ledger v3 as partial positive inference subtotal',
          kind: 'INFERENCE' as const,
          source: { wrapper: 'audit-envelope', report: baynSources.ledgerV3 },
          costMicros: '17',
          unresolvedCount: 1,
        },
        {
          name: 'wrapped incomplete ledger v3 as partial zero inference subtotal',
          kind: 'INFERENCE' as const,
          source: { wrapper: 'audit-envelope', report: baynSources.ledgerV3 },
          costMicros: '0',
          unresolvedCount: 1,
        },
        {
          name: 'wrapped incomplete operating report v2 as partial positive shared operating subtotal',
          kind: 'SHARED_OPERATING' as const,
          source: { reviewedPacket: baynSources.incompleteOperatingReport },
          costMicros: '17',
          unresolvedCount: 1,
        },
        {
          name: 'wrapped incomplete operating report v2 as partial zero shared operating subtotal',
          kind: 'SHARED_OPERATING' as const,
          source: { reviewedPacket: baynSources.incompleteOperatingReport },
          costMicros: '0',
          unresolvedCount: 1,
        },
      ] as const

      for (const [index, entry] of acceptedPartialCases.entries()) {
        const { receipt, result } = yield* runCostSourceCase(
          data,
          arrivals,
          directory,
          index + 1,
          entry.kind,
          entry.source,
          entry.costMicros,
          entry.unresolvedCount,
        )
        expect(Result.isSuccess(result), entry.name).toBeTrue()
        const report = Result.getOrThrow(result)
        expect<unknown>(report.costReceipts, entry.name).toEqual([receipt])
        expect(
          entry.kind === 'INFERENCE'
            ? report.pairs[0]?.inferenceCostMicros
            : report.pairs[0]?.sharedOperatingCostMicros,
          entry.name,
        ).toBeNull()
        expect(report.summary.completion, entry.name).toBe('INCOMPLETE')
        expect(report.summary.means.jevNetBudgetReturnBps, entry.name).toBeNull()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

test('offline command rejects private witnesses aliasing registration, source receipt or arrivals archive without writing a report', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const checkout = yield* fs.makeTempDirectoryScoped()
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const git = (args: readonly string[]) =>
        ChildProcess.make('git', args, { cwd: checkout, stdin: 'ignore', stderr: 'ignore' })
      expect(Number(yield* spawner.exitCode(git(['init', '--quiet'])))).toBe(0)
      yield* fs.writeFileString(`${checkout}/source.ts`, 'export const value = 1\n')
      expect(Number(yield* spawner.exitCode(git(['add', 'source.ts'])))).toBe(0)
      expect(
        Number(
          yield* spawner.exitCode(
            git([
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.invalid',
              '-c',
              'commit.gpgsign=false',
              'commit',
              '--quiet',
              '-m',
              'fixture',
            ]),
          ),
        ),
      ).toBe(0)
      const sourceRevision = (yield* spawner.string(git(['rev-parse', 'HEAD']))).trim()
      const arrivals = `${directory}/arrivals.gz`
      yield* fs.writeFile(arrivals, gzipSync(data.body))
      const registeredPath = `${directory}/registration.json`
      const receiptPath = `${directory}/receipt.json`
      const registeredText = JSON.stringify({ ...data.registration, sourceRevision })
      const receiptText = JSON.stringify(data.receipt.value)
      yield* fs.writeFileString(registeredPath, registeredText)
      yield* fs.writeFileString(receiptPath, receiptText)
      const registeredHash = sha256(registeredText)
      const receiptHash = sha256(receiptText)

      const run = (args: readonly string[]) =>
        runMatchedCommand(args).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (command._tag !== 'StandardCommand' || command.command !== 'git')
                return Effect.die('Unexpected process in offline matched command')
              return spawner.spawn(ChildProcess.make('git', command.args, { ...command.options, cwd: checkout }))
            }),
          ),
        )

      for (const [name, witness] of [
        ['registration', { path: registeredPath, sha256: registeredHash }],
        ['source-receipt', { path: receiptPath, sha256: receiptHash }],
        ['arrivals', { path: arrivals, sha256: data.input.study.source.dataSha256 }],
      ] as const) {
        const inputPath = `${directory}/input-${name}.json`
        const outputPath = `${directory}/report-${name}.json`
        const inputText = JSON.stringify({ ...data.input, witnesses: [witness] })
        yield* fs.writeFileString(inputPath, inputText)
        const result = yield* run([
          '--input',
          inputPath,
          '--input-sha256',
          sha256(inputText),
          '--registration',
          registeredPath,
          '--registration-sha256',
          registeredHash,
          '--arrivals',
          arrivals,
          '--source-receipt',
          receiptPath,
          '--source-receipt-sha256',
          receiptHash,
          '--output',
          outputPath,
        ]).pipe(Effect.result)
        expect(Result.isFailure(result), name).toBeTrue()
        if (Result.isFailure(result))
          expect(result.failure, name).toMatchObject({
            message: 'Private witness cannot alias the study input, registration, source receipt or arrivals archive',
          })
        expect(yield* fs.exists(outputPath), name).toBeFalse()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 30_000)

const makeMultiBatchCohortFixture = (options: { includeSecondEntry?: boolean } = {}) => {
  const data = fixture()
  const firstBatch = data.input.study.batches[0]
  if (firstBatch === undefined) throw new Error('Missing first batch')
  const makeExtraEntry = (cycleId: string) => {
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId,
        authorityGenerationHash: data.native.observation.payload.authorityGenerationHash,
        protocol: data.native.protocol,
        portfolio: data.native.portfolio,
        snapshot: data.native.snapshot,
      }),
    )
    const retained = nativeJevDecisionEvidence({ ...data.native, observation })
    const batchPlan = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: retained.observation,
        expiresAt: retained.batchPlan.expiresAt,
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    const batchResult = nativeJevBatchResult(batchPlan, retained.decidedAt, (symbol) => symbol === 'AAPL')
    return { observation: retained.observation, batchPlan, batchResult }
  }

  const entryBatches = options.includeSecondEntry ? [firstBatch, makeExtraEntry('1'.repeat(64))] : [firstBatch]
  const allBatches = entryBatches
  const accountId = data.native.portfolio.brokerState.account.accountId
  const protocolHash = Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: data.registration.protocolHash,
      parameterSchemaVersion: data.native.protocol.schemaVersion,
    }),
  )
  const makeVerifiedInventory = (sessionDate: string, inventoryOptions: { earlyCut?: boolean } = {}) => {
    const sessBatches = allBatches
      .filter((batch) => batch.observation.manifest.sessionDate === sessionDate)
      .map((batch) => ({
        batchId: batch.batchPlan.batchId,
        cycleId: batch.batchPlan.cycleId,
        observationHash: batch.batchPlan.observationHash,
        purpose: batch.observation.portfolio.purpose,
        resultHash: batch.batchResult.resultHash,
      }))
      .sort((a, b) => a.batchId.localeCompare(b.batchId))
    const cycles = [
      ...sessBatches.map((batch) => ({
        cycleId: batch.cycleId,
        protocolHash,
        state: CycleState.Completed,
        decisionHash: null,
      })),
      { cycleId: '0'.repeat(64), protocolHash, state: CycleState.Blocked, decisionHash: null },
    ].sort((a, b) => a.cycleId.localeCompare(b.cycleId))
    const receipt = {
      schemaVersion: 'bayn.jev-study-export.v1',
      accountBindingHash: Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId }),
      ),
      sessionDate,
      asOf: inventoryOptions.earlyCut ? '2026-09-04T15:00:00.000Z' : '2026-09-12T00:00:00.000Z',
      cycleCount: cycles.length,
      batchCount: sessBatches.length,
      entryBatchCount: sessBatches.filter((batch) => batch.purpose === JevPurpose.Entry).length,
      managementBatchCount: sessBatches.filter((batch) => batch.purpose === JevPurpose.Manage).length,
      pendingResultCount: 0,
      sourceCoverage: 'RECORDED_OBSERVATIONS_ONLY',
      qualification: 'UNQUALIFIED',
      controllerCoverage: 'UNKNOWN',
      bytes: 1000,
      dataSha256: 'f'.repeat(64),
    }
    return {
      schemaVersion: 'bayn.jev-study-inventory.v1',
      receipt: { ...receipt, receiptHash: Result.getOrThrow(canonicalHashV1Result(receipt)) },
      cycles,
      batches: sessBatches,
    }
  }
  return { data, entryBatches, allBatches, accountId, makeVerifiedInventory }
}

const runCohortCostScenario = (
  fx: ReturnType<typeof makeMultiBatchCohortFixture>,
  arrivals: string,
  directory: string,
  id: string,
  claims: readonly {
    readonly batchIndex: number
    readonly kind: 'INFERENCE' | 'SHARED_OPERATING'
    readonly costMicros: string
    readonly unresolvedCount: number
    readonly source: unknown
  }[],
  options: {
    readonly overrideInventoryEntryBatchIds?: readonly string[]
    readonly verifiedInventory?: boolean
    readonly earlyInventoryCut?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const witnesses: { path: string; sha256: string }[] = []
    const witnessSeen = new Set<string>()
    const registerWitness = (name: string, text: string) =>
      Effect.gen(function* () {
        const hash = sha256(text)
        if (!witnessSeen.has(hash)) {
          const path = `${directory}/${id}-${name}.json`
          yield* fs.writeFileString(path, text)
          witnesses.push({ path, sha256: hash })
          witnessSeen.add(hash)
        }
        return hash
      })
    const inventory = []
    for (const [index, sessionDate] of fx.data.registration.sessionDates.entries()) {
      const defaultEntryIds = fx.entryBatches
        .filter((batch) => batch.observation.manifest.sessionDate === sessionDate)
        .map((batch) => batch.batchPlan.batchId)
      const entryBatchIds =
        index === 0 && options.overrideInventoryEntryBatchIds !== undefined
          ? [...options.overrideInventoryEntryBatchIds]
          : defaultEntryIds
      const evidenceHash =
        options.verifiedInventory === false
          ? null
          : yield* registerWitness(
              `inv-${sessionDate}`,
              JSON.stringify(
                fx.makeVerifiedInventory(sessionDate, { earlyCut: index === 0 && options.earlyInventoryCut === true }),
              ),
            )
      inventory.push({ sessionDate, entryBatchIds, evidenceHash })
    }
    const costsByBatch = new Map<
      string,
      {
        batchId: string
        inference: { costMicros: string; evidenceHash: string; unresolvedCount: number } | null
        sharedOperating: { costMicros: string; evidenceHash: string; unresolvedCount: number } | null
      }
    >(
      fx.entryBatches.map((batch) => [
        batch.batchPlan.batchId,
        { batchId: batch.batchPlan.batchId, inference: null, sharedOperating: null },
      ]),
    )
    for (const [index, entry] of claims.entries()) {
      const batch = fx.entryBatches[entry.batchIndex]
      if (batch === undefined) throw new Error(`Missing batch index ${entry.batchIndex}`)
      const sourceText = typeof entry.source === 'string' ? entry.source : JSON.stringify(entry.source)
      const sourceHash = yield* registerWitness(`src-${index}`, sourceText)
      const receipt = {
        schemaVersion: 'bayn.matched-entry-cost-witness.v1' as const,
        batchId: batch.batchPlan.batchId,
        sessionDate: batch.observation.manifest.sessionDate,
        kind: entry.kind,
        costMicros: entry.costMicros,
        unresolvedCount: entry.unresolvedCount,
        sourceEvidenceHash: sourceHash,
      }
      const receiptHash = yield* registerWitness(`rec-${index}`, JSON.stringify(receipt))
      const row = costsByBatch.get(batch.batchPlan.batchId)
      if (row === undefined) throw new Error('Missing cost row')
      const inline = { costMicros: entry.costMicros, evidenceHash: receiptHash, unresolvedCount: entry.unresolvedCount }
      if (entry.kind === 'INFERENCE') row.inference = inline
      else row.sharedOperating = inline
    }
    return yield* runMatchedEntryStudy(
      {
        ...fx.data.input,
        timings: fx.entryBatches.map((batch) => ({ batchId: batch.batchPlan.batchId, witness: null })),
        witnesses,
        study: { ...fx.data.input.study, batches: fx.allBatches },
        inventory,
        costs: [...costsByBatch.values()],
      },
      fx.data.registration,
      arrivals,
      fx.data.receipt,
    ).pipe(Effect.result)
  })

test('matched study enforces cost-source conservation against forged zero, under-allocation, excess and double allocation', async () => {
  const fx1 = makeMultiBatchCohortFixture()
  const fx2 = makeMultiBatchCohortFixture({ includeSecondEntry: true })
  const sessionDate = fx1.data.native.snapshot.manifest.sessionDate
  const baynSources = makeBaynCostSourceFixtures(sessionDate, fx1.accountId)
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals1 = `${directory}/arrivals1.gz`
      const arrivals2 = `${directory}/arrivals2.gz`
      yield* fs.writeFile(arrivals1, gzipSync(fx1.data.body))
      yield* fs.writeFile(arrivals2, gzipSync(fx2.data.body))

      const brokenOperatingEvidence = {
        ...baynSources.completePositiveSharedOperatingEvidence,
        consumption: baynSources.completePositiveSharedOperatingEvidence.consumption.map((line, index) =>
          index === 0 ? { ...line, allocations: [], unallocatedMicros: '0' } : line,
        ),
      }
      const conflictingSecondEvidence: OperatingCostEvidence = {
        ...baynSources.completePositiveSharedOperatingEvidence,
        consumption: baynSources.completePositiveSharedOperatingEvidence.consumption.map((line, index) =>
          index === 0
            ? {
                ...line,
                grossAmountMicros: '4000',
                allocations: line.allocations.map((allocation) => ({ ...allocation, amountMicros: '4000' })),
              }
            : line,
        ),
      }
      const whitespaceDuplicatedReport = `${JSON.stringify(baynSources.completePositiveSharedOperatingReport)}\n`

      const rejectedCases = [
        {
          name: 'forged certified-zero inference on reconciled operating report v2 (single batch)',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'forged certified-zero shared operating on reconciled operating report v2 (single batch)',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'forged certified-zero inference on inference-economic report v1 (single batch)',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedEconomicReport,
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'forged certified-zero shared operating on operating-cost evidence v1 (single batch)',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingEvidence,
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'under-allocated inference on exact single-batch cohort (17 vs 5000)',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '17',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'excess single-batch inference allocation (5001 vs 5000)',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '5001',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'positive shared operating allocated against zero shared-operating category of positive inference report',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: baynSources.completePositiveOperatingReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'positive inference allocated against source-certified zero report',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '1',
              unresolvedCount: 0,
              source: baynSources.completeZeroOperatingReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'unbalanced operating-cost evidence v1 consumption arithmetic',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: brokenOperatingEvidence,
            },
          ],
          expectedMessage: 'Cost source witness operating evidence is invalid',
        },
        {
          name: 'forged certified-zero across exact two-batch cohort',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'split-source forged zero evasion (reconciled report + opaque invoice)',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: 'reviewed standalone invoice packet\n',
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'double allocation of inference across two batches (5000 + 5000 vs 5000)',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'double allocation of shared operating across two batches (4000 + 4000 vs 6000)',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '4000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '4000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'whitespace-duplicated report cannot authorize double allocation across two batches',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: whitespaceDuplicatedReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'complete plus partial subtotal still cannot exceed reconciled report total',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '3000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '3000',
              unresolvedCount: 1,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          expectedMessage: 'Allocated costs exceed the reconciled cost source total',
        },
        {
          name: 'reconciled session report on inference still enforces shared-operating conservation against opaque zero',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: 'reviewed standalone invoice packet\n',
            },
          ],
          expectedMessage: 'Complete cost allocations do not conserve the reconciled cost source total',
        },
        {
          name: 'conflicting reconciled reports across inference and shared operating for the same session are rejected',
          fx: fx1,
          arrivals: arrivals1,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '5000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveOperatingReport,
            },
          ],
          expectedMessage: 'Reconciled cost sources disagree on the session total for the same cost category',
        },
        {
          name: 'conflicting reconciled reports for the same session and kind are rejected',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '0',
              unresolvedCount: 0,
              source: baynSources.completeZeroOperatingReport,
            },
          ],
          expectedMessage: 'Reconciled cost sources disagree on the session total for the same cost category',
        },
        {
          name: 'conflicting operating-cost evidence documents fail operating-cost window consistency',
          fx: fx2,
          arrivals: arrivals2,
          claims: [
            {
              batchIndex: 0,
              kind: 'INFERENCE' as const,
              costMicros: '2500',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingEvidence,
            },
            {
              batchIndex: 1,
              kind: 'INFERENCE' as const,
              costMicros: '2500',
              unresolvedCount: 0,
              source: conflictingSecondEvidence,
            },
          ],
          expectedMessage:
            'Operating-cost window has conflicting document identities, allocations or omitted allocated expenses',
        },
      ] as const

      for (const [index, entry] of rejectedCases.entries()) {
        const result = yield* runCohortCostScenario(entry.fx, entry.arrivals, directory, `rej-${index}`, entry.claims)
        expect(Result.isFailure(result), entry.name).toBeTrue()
        if (Result.isFailure(result)) {
          expect(result.failure, entry.name).toBeInstanceOf(SignalStudyFailure)
          if (result.failure instanceof SignalStudyFailure)
            expect(result.failure.message, entry.name).toBe(entry.expectedMessage)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 120_000)

test('matched study preserves exact cohort conservation, true zero, partial cohorts and opaque qualification gating', async () => {
  const fx1 = makeMultiBatchCohortFixture()
  const fx2 = makeMultiBatchCohortFixture({ includeSecondEntry: true })
  const sessionDate = fx1.data.native.snapshot.manifest.sessionDate
  const baynSources = makeBaynCostSourceFixtures(sessionDate, fx1.accountId)
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals1 = `${directory}/arrivals1.gz`
      const arrivals2 = `${directory}/arrivals2.gz`
      yield* fs.writeFile(arrivals1, gzipSync(fx1.data.body))
      yield* fs.writeFile(arrivals2, gzipSync(fx2.data.body))

      // 1. Exact two-batch conservation across both INFERENCE (2000+3000=5000) and SHARED_OPERATING (3000+3000=6000)
      const conservedTwoBatch = Result.getOrThrow(
        yield* runCohortCostScenario(fx2, arrivals2, directory, 'exact-2batch', [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '2000',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedEconomicReport,
          },
          {
            batchIndex: 1,
            kind: 'INFERENCE',
            costMicros: '3000',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedEconomicReport,
          },
          {
            batchIndex: 0,
            kind: 'SHARED_OPERATING',
            costMicros: '3000',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedEconomicReport,
          },
          {
            batchIndex: 1,
            kind: 'SHARED_OPERATING',
            costMicros: '3000',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedEconomicReport,
          },
        ]),
      )
      expect(conservedTwoBatch.pairs.map((pair) => pair.inferenceCostMicros)).toEqual(['2000', '3000'])
      expect(conservedTwoBatch.pairs.map((pair) => pair.sharedOperatingCostMicros)).toEqual(['3000', '3000'])
      expect(
        conservedTwoBatch.summary.completenessProblems.some((problem) =>
          problem.startsWith('unreconciled-cost-source:'),
        ),
      ).toBeFalse()

      // 2. True source-certified zero on exact two-batch cohort
      const certifiedZeroTwoBatch = Result.getOrThrow(
        yield* runCohortCostScenario(fx2, arrivals2, directory, 'zero-2batch', [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '0',
            unresolvedCount: 0,
            source: baynSources.completeZeroOperatingReport,
          },
          {
            batchIndex: 1,
            kind: 'INFERENCE',
            costMicros: '0',
            unresolvedCount: 0,
            source: baynSources.completeZeroOperatingReport,
          },
          {
            batchIndex: 0,
            kind: 'SHARED_OPERATING',
            costMicros: '0',
            unresolvedCount: 0,
            source: baynSources.completeZeroOperatingReport,
          },
          {
            batchIndex: 1,
            kind: 'SHARED_OPERATING',
            costMicros: '0',
            unresolvedCount: 0,
            source: baynSources.completeZeroOperatingReport,
          },
        ]),
      )
      expect(certifiedZeroTwoBatch.pairs.map((pair) => pair.inferenceCostMicros)).toEqual(['0', '0'])
      expect(certifiedZeroTwoBatch.pairs.map((pair) => pair.sharedOperatingCostMicros)).toEqual(['0', '0'])
      expect(
        certifiedZeroTwoBatch.summary.completenessProblems.some((problem) =>
          problem.startsWith('unreconciled-cost-source:'),
        ),
      ).toBeFalse()

      // 3. Partial cohort (one batch costed, second batch partial/unresolved) is NOT forced to allocate the full session
      const partialBatchCohort = Result.getOrThrow(
        yield* runCohortCostScenario(fx2, arrivals2, directory, 'partial-2batch', [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '2500',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedOperatingReport,
          },
          {
            batchIndex: 1,
            kind: 'INFERENCE',
            costMicros: '1000',
            unresolvedCount: 1,
            source: baynSources.completePositiveSharedOperatingReport,
          },
        ]),
      )
      expect(partialBatchCohort.pairs[0]?.inferenceCostMicros).toBe('2500')
      expect(partialBatchCohort.pairs[1]?.inferenceCostMicros).toBeNull()
      expect(partialBatchCohort.summary.completion).toBe('INCOMPLETE')

      // 4. Partial study slice (inventory lists an omitted second batch) is NOT forced to allocate whole session,
      //    but still rejects excess above the reconciled report total.
      const omittedSecondIds = [fx1.entryBatches[0]!.batchPlan.batchId, '7'.repeat(64)]
      const partialSliceOk = Result.getOrThrow(
        yield* runCohortCostScenario(
          fx1,
          arrivals1,
          directory,
          'partial-slice-ok',
          [
            {
              batchIndex: 0,
              kind: 'INFERENCE',
              costMicros: '17',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          { overrideInventoryEntryBatchIds: omittedSecondIds, verifiedInventory: false },
        ),
      )
      expect(partialSliceOk.pairs[0]?.inferenceCostMicros).toBe('17')
      expect(partialSliceOk.summary.completenessProblems).toContain(`entry-inventory-mismatch:${sessionDate}`)
      expect(partialSliceOk.summary.completion).toBe('INCOMPLETE')

      const partialSliceExcess = yield* runCohortCostScenario(
        fx1,
        arrivals1,
        directory,
        'partial-slice-excess',
        [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '5001',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedOperatingReport,
          },
        ],
        { overrideInventoryEntryBatchIds: omittedSecondIds, verifiedInventory: false },
      )
      expect(Result.isFailure(partialSliceExcess)).toBeTrue()

      // 4b. Unwitnessed inventory (evidenceHash: null) does not prove full session coverage:
      //     it does not falsely force a partial cohort to allocate the full session, yet stays INCOMPLETE
      //     and still rejects excess above the reconciled total.
      const unwitnessedPartial = Result.getOrThrow(
        yield* runCohortCostScenario(
          fx1,
          arrivals1,
          directory,
          'unwitnessed-inventory-partial',
          [
            {
              batchIndex: 0,
              kind: 'INFERENCE',
              costMicros: '17',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          { verifiedInventory: false },
        ),
      )
      expect(unwitnessedPartial.pairs[0]?.inferenceCostMicros).toBe('17')
      expect(unwitnessedPartial.summary.completenessProblems).toContain(`missing-inventory-witness:${sessionDate}`)
      expect(unwitnessedPartial.summary.completion).toBe('INCOMPLETE')

      const unwitnessedExcess = yield* runCohortCostScenario(
        fx1,
        arrivals1,
        directory,
        'unwitnessed-inventory-excess',
        [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '5001',
            unresolvedCount: 0,
            source: baynSources.completePositiveSharedOperatingReport,
          },
        ],
        { verifiedInventory: false },
      )
      expect(Result.isFailure(unwitnessedExcess)).toBeTrue()

      // 5. Early pre-close inventory cut is a partial cohort (later batches may still arrive) and stays INCOMPLETE
      const earlyCutCohort = Result.getOrThrow(
        yield* runCohortCostScenario(
          fx1,
          arrivals1,
          directory,
          'early-cut-partial',
          [
            {
              batchIndex: 0,
              kind: 'SHARED_OPERATING',
              costMicros: '1000',
              unresolvedCount: 0,
              source: baynSources.completePositiveSharedOperatingReport,
            },
          ],
          { earlyInventoryCut: true },
        ),
      )
      expect(earlyCutCohort.pairs[0]?.sharedOperatingCostMicros).toBe('1000')
      expect(earlyCutCohort.summary.completenessProblems).toContain(`inventory-cut-before-session-close:${sessionDate}`)
      expect(earlyCutCohort.summary.completion).toBe('INCOMPLETE')

      // 6. Disclosed unresolved partial subtotal (including partial zero) against a complete positive report is preserved
      const disclosedPartialZero = Result.getOrThrow(
        yield* runCohortCostScenario(fx1, arrivals1, directory, 'partial-zero-complete-src', [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '0',
            unresolvedCount: 1,
            source: baynSources.completePositiveSharedOperatingReport,
          },
        ]),
      )
      expect(disclosedPartialZero.costReceipts).toHaveLength(1)
      expect(disclosedPartialZero.pairs[0]?.inferenceCostMicros).toBeNull()
      expect(disclosedPartialZero.summary.completion).toBe('INCOMPLETE')

      // 7. Standalone opaque invoice packet is never treated as numeric proof for qualification
      const opaqueStandalone = Result.getOrThrow(
        yield* runCohortCostScenario(fx1, arrivals1, directory, 'opaque-standalone', [
          {
            batchIndex: 0,
            kind: 'INFERENCE',
            costMicros: '0',
            unresolvedCount: 0,
            source: 'reviewed standalone per-batch invoice\n',
          },
          {
            batchIndex: 0,
            kind: 'SHARED_OPERATING',
            costMicros: '0',
            unresolvedCount: 0,
            source: { invoiceId: 'inv-standalone', totalMicros: '0' },
          },
        ]),
      )
      expect(opaqueStandalone.pairs[0]?.inferenceCostMicros).toBe('0')
      expect(opaqueStandalone.pairs[0]?.sharedOperatingCostMicros).toBe('0')
      expect(opaqueStandalone.summary.completenessProblems).toContain(
        `unreconciled-cost-source:${sessionDate}:INFERENCE`,
      )
      expect(opaqueStandalone.summary.completenessProblems).toContain(
        `unreconciled-cost-source:${sessionDate}:SHARED_OPERATING`,
      )
      expect(opaqueStandalone.summary.completion).toBe('INCOMPLETE')
      expect(opaqueStandalone.summary.means.jevNetBudgetReturnBps).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 120_000)

interface OriginalEpochFixtureSpec {
  readonly directory: string
  readonly label: string
  readonly consumerEpoch: string
  readonly offsetShift: bigint
  readonly cycleBindingPrefix: string
  readonly observedAts?: readonly string[]
  readonly baseObservedAt?: string
  readonly coverageStartMs?: number
  readonly coverageEndMs?: number
  readonly postEntryPriceMultiplier?: number
  readonly jevSelectedSymbol?: string | null
  readonly decidedAfterMs?: number
  readonly sameMsPostCutArrival?: boolean
  readonly includeZeroBatches?: boolean
  readonly featuresTopic?: string
  readonly partialVisibility?: boolean
  readonly cryptoTrafficOnly?: boolean
  readonly rejectedEquityRecordOnly?: boolean
  readonly quoteStepMs?: number
}

const multiEpochTestDates = ['2026-09-04', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11'] as const
const multiEpochTestCalendar = Result.getOrThrow(
  normalizeMarketCalendarResult(
    multiEpochTestDates.map((date) => ({
      session_open: '0930',
      session_close: '1600',
      date,
      open: '09:30',
      close: '16:00',
    })),
    { start: multiEpochTestDates[0], end: multiEpochTestDates[4] },
  ),
)

const exportOriginalEpochFixture = (spec: OriginalEpochFixtureSpec) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const baseObservedAt = spec.baseObservedAt ?? '2026-09-04T14:00:00.000Z'
    const observedAts = spec.includeZeroBatches ? [] : (spec.observedAts ?? [baseObservedAt])
    const firstObservedAt = observedAts[0] ?? baseObservedAt
    const firstAt = Date.parse(firstObservedAt)
    const template = nativeJevFixture(
      JevPurpose.Entry,
      '2026-09-04T14:00:00.000Z',
      'jev-native-test',
      defaultJevProtocolDocument,
    )
    const market = {
      universeId: equityMarketProfile.universeId,
      universeSymbolHash: equityMarketProfile.universeSymbolHash,
      symbols: equityMarketProfile.universe,
      topics: { ...equityMarketProfile.sourceTopics, features: spec.featuresTopic ?? 'torghut.market-features.v1' },
    } as const
    const cryptoMarket = {
      universeId: cryptoMarketProfile.universeId,
      universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
      symbols: cryptoMarketProfile.universe,
      topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
    } as const
    const includeCrypto = spec.cryptoTrafficOnly === true || spec.rejectedEquityRecordOnly === true
    const sources = includeCrypto ? ([market, cryptoMarket] as const) : ([market] as const)
    const equityPartitions = spec.partialVisibility
      ? [...new Set(Object.values(market.topics))].sort().map((topic) => ({ topic, partition: 0 }))
      : backtestSourcePartitions({
          schemaVersion: 'bayn.backtest-source.v2',
          encoding: 'ndjson-gzip',
          transport: 'captured-kafka',
          dataSha256: '0'.repeat(64),
          recordCount: 1,
          coverageStartMs: firstAt,
          coverageEndMs: firstAt,
          firstAvailableAtMs: firstAt,
          lastAvailableAtMs: firstAt,
          origin: 'topology-helper',
          positions: [
            { topic: equityMarketProfile.sourceTopics.bars, partition: 0, startOffset: '0', endOffsetExclusive: '1' },
          ],
          marketSources: [market],
          deliveryModel: {
            schemaVersion: 'bayn.supplied-arrival-times.v1',
            description: 'topology-helper',
            tieBreak: 'availability-topic-partition-offset',
          },
        })
    const cryptoPartitions = includeCrypto
      ? [...new Set(Object.values(cryptoMarket.topics))].flatMap((topic) =>
          [0, 1, 2].map((partition) => ({ topic, partition })),
        )
      : []
    const allPartitions = [...equityPartitions, ...cryptoPartitions].sort(
      (a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition,
    )
    const bootstrap = {
      ...nativeArrivalEpochFixture.bootstrap,
      epoch: spec.consumerEpoch,
      observedAtMs: Math.min(spec.coverageStartMs ?? firstAt, firstAt) - 1_000,
      partitions: allPartitions.map(({ topic, partition }) => ({
        topic,
        partition,
        startOffset: String(spec.offsetShift),
        logStartOffset: String(spec.offsetShift),
        endOffset: String(spec.offsetShift),
      })),
    }
    const epoch = {
      ...nativeArrivalEpochFixture,
      bootstrap,
      sources,
      captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, sources)),
    }
    const nextOffset = new Map<string, bigint>(
      bootstrap.partitions.map(({ topic, partition, startOffset }) => [`${topic}:${partition}`, BigInt(startOffset)]),
    )
    const takeOffset = (topic: string, partition: number) => {
      const key = `${topic}:${partition}`
      const value = nextOffset.get(key) ?? spec.offsetShift
      nextOffset.set(key, value + 1n)
      return String(value)
    }
    let projection = emptyStreamingProjection(bootstrap.epoch)
    let consumerSequence = 0
    const records: ReturnType<typeof nativeArrival>[] = []
    const appendRecord = (
      topic: string,
      partition: number,
      offset: string,
      value: string,
      availableAtMs: number,
      targetMarket: (typeof sources)[number] = market,
      timestampMsOverride?: number,
    ) => {
      const before = projection
      const rawValue = Buffer.from(value)
      let timestampMs = timestampMsOverride ?? availableAtMs
      if (timestampMsOverride === undefined) {
        try {
          const payload: { ingestTs?: string; computedAtMs?: number } = JSON.parse(value)
          timestampMs = payload.computedAtMs ?? Date.parse(payload.ingestTs ?? '')
        } catch {
          timestampMs = availableAtMs
        }
      }
      const record = {
        topic,
        partition,
        offset,
        value,
        timestampMs,
        leaderEpoch: 0,
        rawValue,
        rawValueSha256: sha256(rawValue),
        rawByteLength: rawValue.length,
      }
      projection = incorporateMarketRecord(projection, record, targetMarket, availableAtMs)
      consumerSequence += 1
      records.push(
        nativeArrival(epoch, {
          record,
          availableAtMs,
          consumerSequence,
          projectionSequence: projection.sequence,
          disposition: kafkaCaptureDisposition(before, projection),
          assignmentInvalidated: false,
        }),
      )
    }
    const templateQuote = template.snapshot.latestQuotes['AAPL']
    if (templateQuote === undefined) throw new Error('Missing template AAPL quote')
    const appendQuote = (availableAtMs: number, priceMultiplier = 1, eventAtMs = availableAtMs) => {
      if (includeCrypto) {
        const offset = takeOffset(cryptoMarket.topics.quotes, 0)
        const value = JSON.stringify({
          schemaVersion: 'alpaca.crypto.quote.v1',
          symbol: 'BTC/USD',
          ingestTs: new Date(eventAtMs).toISOString(),
          seq: Number(offset) + 1,
          payload: {
            T: 'q',
            S: 'BTC/USD',
            bp: 50_000,
            bs: 10,
            ap: 50_001,
            as: 10,
            t: new Date(eventAtMs).toISOString(),
          },
        })
        appendRecord(cryptoMarket.topics.quotes, 0, offset, value, availableAtMs, cryptoMarket)
        return
      }
      const partition = spec.partialVisibility ? 0 : templateQuote.sourcePartition
      const offset = takeOffset(templateQuote.sourceTopic, partition)
      const quote = {
        ...templateQuote,
        sourcePartition: partition,
        sourceOffset: offset,
        eventAt: new Date(eventAtMs).toISOString(),
        ingestedAt: new Date(eventAtMs).toISOString(),
        bidPrice: Number((templateQuote.bidPrice * priceMultiplier).toFixed(4)),
        askPrice: Number((templateQuote.askPrice * priceMultiplier).toFixed(4)),
        bidSize: 1000,
        askSize: 1000,
      }
      const arrival = historicalRawArrivals({ bars: [], trades: [], quotes: [quote] }, availableAtMs)[0]
      if (arrival === undefined) throw new Error('Missing quote arrival')
      appendRecord(arrival.record.topic, partition, offset, arrival.record.value, availableAtMs)
    }
    if (spec.coverageStartMs !== undefined && (observedAts.length === 0 || spec.coverageStartMs < firstAt)) {
      appendQuote(spec.coverageStartMs, 1, spec.coverageStartMs)
      if (spec.rejectedEquityRecordOnly) {
        const offset = takeOffset(market.topics.quotes, 0)
        appendRecord(
          market.topics.quotes,
          0,
          offset,
          'not-valid-json',
          spec.coverageStartMs,
          market,
          spec.coverageStartMs,
        )
      }
    }
    const produced: {
      readonly observation: Result.Result.Success<ReturnType<typeof makeJevObservation>>['payload']
      readonly batchPlan: Result.Result.Success<ReturnType<typeof makeJevTradingSignalBatch>>
      readonly batchResult: ReturnType<typeof nativeJevBatchResult>
      readonly snapshot: Result.Result.Success<ReturnType<typeof constructStreamingSnapshot>>
      readonly native: Pick<ReturnType<typeof nativeJevFixture>, 'protocol' | 'portfolio' | 'observation' | 'draft'> & {
        readonly snapshot: Result.Result.Success<ReturnType<typeof constructStreamingSnapshot>>
      }
      readonly evidence: ReturnType<typeof nativeJevDecisionEvidence>
      readonly at: number
      readonly cutConsumerSequence: number
      readonly cutProjectionSequence: number
    }[] = []
    const postEntryPriceMultiplier = spec.postEntryPriceMultiplier ?? 1
    const decidedAfterMs = spec.decidedAfterMs ?? 1_000
    for (const [index, observedAtIso] of observedAts.entries()) {
      const at = Date.parse(observedAtIso)
      const sessionDate = yield* Schema.decodeUnknownEffect(IsoDateSchema)(observedAtIso.slice(0, 10))
      const sessionCalendar = Result.getOrThrow(
        normalizeMarketCalendarResult(
          [{ session_open: '0930', session_close: '1600', date: sessionDate, open: '09:30', close: '16:00' }],
          { start: sessionDate, end: sessionDate },
        ),
      )
      const cycleBindingId = `${spec.cycleBindingPrefix}${String(index).padStart(64 - spec.cycleBindingPrefix.length, '0')}`
      const base = nativeJevFixture(
        JevPurpose.Entry,
        observedAtIso,
        'jev-native-test',
        defaultJevProtocolDocument,
        cycleBindingId,
        { AAPL: 0.02, AMZN: 0.01 },
        sessionCalendar,
      )
      // Re-number bar/quote/trade offsets sequentially on this epoch's lineage and rebuild matching rolling features.
      const shiftedRaw = {
        bars: base.snapshot.bars.map((row) => ({
          ...row,
          sourceOffset: takeOffset(row.sourceTopic, row.sourcePartition),
        })),
        quotes: base.snapshot.quotes.map((row) => ({
          ...row,
          sourceOffset: takeOffset(row.sourceTopic, row.sourcePartition),
        })),
        trades: base.snapshot.trades.map((row) => ({
          ...row,
          sourceOffset: takeOffset(row.sourceTopic, row.sourcePartition),
        })),
      }
      const rebuilt = streamingFixtureFromRaw(shiftedRaw, {
        ...base.query,
        sessionDate,
        calendar: multiEpochTestCalendar,
      })
      const batchEvents = [
        ...historicalRawArrivals(shiftedRaw, at),
        ...[...rebuilt.cut.projection.features.values()].flat().map((feature) => ({
          availableAtMs: at,
          record: {
            topic: feature.topic,
            partition: feature.partition,
            offset: takeOffset(feature.topic, feature.partition),
            value: JSON.stringify(feature.value),
          },
        })),
      ].sort((a, b) => compareArrivalPositions(arrivalPosition(a), arrivalPosition(b)))
      for (const event of batchEvents) {
        appendRecord(event.record.topic, event.record.partition, event.record.offset, event.record.value, at)
      }
      const cutConsumerSequence = consumerSequence
      const cutProjectionSequence = projection.sequence
      const positions = bootstrap.partitions.map(({ topic, partition, startOffset }) => {
        const last = projection.offsets.get(`${topic}:${partition}`)
        return { topic, partition, offset: last === undefined ? startOffset : String(BigInt(last) + 1n) }
      })
      const snapshot = Result.getOrThrow(
        constructStreamingSnapshot(
          { projection, positions, bootstrap },
          { ...base.query, sessionDate, calendar: multiEpochTestCalendar },
        ),
      )
      const native = {
        ...base,
        snapshot,
        observation: Result.getOrThrow(
          makeJevObservation({
            cycleId: base.observation.payload.cycleId,
            authorityGenerationHash: base.observation.payload.authorityGenerationHash,
            protocol: base.protocol,
            portfolio: base.portfolio,
            snapshot,
          }),
        ),
      }
      const observation = native.observation.payload
      const retained = nativeJevDecisionEvidence(native)
      const batchPlan = Result.getOrThrow(
        makeJevTradingSignalBatch({
          observation,
          expiresAt: retained.batchPlan.expiresAt,
          planVersion: JevBatchPlanVersion.V8,
        }),
      )
      const selected = spec.jevSelectedSymbol === undefined ? 'AAPL' : spec.jevSelectedSymbol
      const completedAt = new Date(at + decidedAfterMs).toISOString()
      const batchResult = nativeJevBatchResult(
        batchPlan,
        completedAt,
        (symbol) => selected !== null && symbol === selected,
      )
      const evidence = { ...retained, observation, batchPlan, batchResult, decidedAt: completedAt }
      produced.push({
        observation,
        batchPlan,
        batchResult,
        snapshot,
        native,
        evidence,
        at,
        cutConsumerSequence,
        cutProjectionSequence,
      })
      const nextObserved = observedAts[index + 1]
      const nextObservedMs = nextObserved === undefined ? undefined : Date.parse(nextObserved)
      if (nextObservedMs !== at) {
        const holdTailMs = (defaultJevProtocolDocument.maximumHoldingMinutes + 1) * 60_000
        const nextBatchAt =
          nextObservedMs === undefined ? at + holdTailMs : Math.min(at + holdTailMs, nextObservedMs - 60_000)
        const tailLimit = spec.coverageEndMs === undefined ? nextBatchAt : Math.min(nextBatchAt, spec.coverageEndMs)
        if (spec.sameMsPostCutArrival !== false && at <= tailLimit) {
          appendQuote(at, 1, at)
        }
        const quoteStepMs = spec.quoteStepMs ?? 5_000
        for (let t = at + 100; t < tailLimit; t += quoteStepMs) {
          const factor = t >= at + 10_000 ? postEntryPriceMultiplier : 1
          appendQuote(t, factor, t)
        }
      }
    }
    if (records.length === 0) {
      const startAt = spec.coverageStartMs ?? firstAt
      appendQuote(startAt, 1, startAt)
    }
    const lastAvailableAtMs = records.at(-1)?.availableAtMs ?? firstAt
    if (spec.coverageEndMs !== undefined && spec.coverageEndMs > lastAvailableAtMs) {
      appendQuote(spec.coverageEndMs, postEntryPriceMultiplier, spec.coverageEndMs)
    }
    const chunks: Result.Result.Success<ReturnType<typeof makeNativeArrivalChunk>>[] = []
    const chunkSize = 250
    for (let start = 0; start < records.length; start += chunkSize) {
      const slice = records.slice(start, start + chunkSize)
      const previousHash = chunks.at(-1)?.contentHash ?? null
      chunks.push(Result.getOrThrow(makeNativeArrivalChunk(epoch, chunks.length, previousHash, slice)))
    }
    const dir = `${spec.directory}/${spec.label}`
    const exported = yield* exportNativeArrivalPrefix({
      epoch,
      throughOrdinal: chunks.length - 1,
      outputPath: dir,
      chunks: Stream.fromIterable(chunks),
    })
    const source = yield* Effect.fromResult(
      validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(`${dir}/source.json`))),
    )
    const sourceManifestHash = yield* Effect.fromResult(canonicalHashV1Result(source))
    const receiptPath = `${dir}/source-receipt.json`
    const receiptText = yield* fs.readFileString(receiptPath)
    const receipt = yield* Effect.fromResult(validateBacktestSourceReceipt(receiptText, exported.sourceReceiptSha256))
    const arrivalsPath = `${dir}/arrivals.ndjson.gz`
    const binding: MatchedEpochSourceBinding = {
      captureId: epoch.captureId,
      consumerEpoch: bootstrap.epoch,
      arrivalsPath,
      arrivalsSha256: exported.dataSha256,
      receipt,
    }
    const descriptor = {
      captureId: epoch.captureId,
      consumerEpoch: bootstrap.epoch,
      arrivalsPath,
      arrivalsSha256: exported.dataSha256,
      receiptPath,
      receiptSha256: exported.sourceReceiptSha256,
    }
    return {
      dir,
      epoch,
      source,
      sourceManifestHash,
      arrivalsPath,
      arrivalsSha256: exported.dataSha256,
      receiptPath,
      receiptText,
      receipt,
      receiptSha256: exported.sourceReceiptSha256,
      binding,
      descriptor,
      produced,
    }
  })

const multiEpochAssumptions = {
  instruments: replayTestInstruments,
  latencyMs: 100,
  slippageBps: 0,
  availableLiquidityPpm: 1_000_000,
  feeMultiplierPpm: 1_000_000,
} as const

const makeMultiEpochRegistration = (sourceRevision = 'a'.repeat(40), dataRole = MatchedDataRole.Development) => ({
  schemaVersion: 'bayn.matched-entry-registration.v2' as const,
  definitionHash: Result.getOrThrow(canonicalHashV1Result(matchedEntryDefinition)),
  sourceRevision,
  protocolHash: Result.getOrThrow(canonicalHashV1Result(defaultJevProtocolDocument)),
  registeredAt: '2026-09-03T00:00:00.000Z',
  dataRole,
  sessionDates: multiEpochTestDates,
  latencyMs: multiEpochAssumptions.latencyMs,
  executionAssumptionsHash: Result.getOrThrow(canonicalHashV1Result(multiEpochAssumptions)),
  latencyEvidenceHash: null as string | null,
  capacityEvidenceHash: null as string | null,
})

test('multi-epoch matched study routes two distinct original-capture epochs independently, proves CLI checkout verification and preserves deterministic output', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const checkout = yield* fs.makeTempDirectoryScoped()
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const git = (args: readonly string[]) =>
        ChildProcess.make('git', args, { cwd: checkout, stdin: 'ignore', stderr: 'ignore' })
      expect(Number(yield* spawner.exitCode(git(['init', '--quiet'])))).toBe(0)
      yield* fs.writeFileString(`${checkout}/source.ts`, 'export const value = 1\n')
      expect(Number(yield* spawner.exitCode(git(['add', 'source.ts'])))).toBe(0)
      expect(
        Number(
          yield* spawner.exitCode(
            git([
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.invalid',
              '-c',
              'commit.gpgsign=false',
              'commit',
              '--quiet',
              '-m',
              'multi-epoch-fixture',
            ]),
          ),
        ),
      ).toBe(0)
      const sourceRevision = (yield* spawner.string(git(['rev-parse', 'HEAD']))).trim()

      // Two concurrent replicas observing in the exact same millisecond with distinct consumer epochs,
      // distinct bootstrap predecessor offsets, and distinct post-entry quote paths.
      const epochA = yield* exportOriginalEpochFixture({
        directory,
        label: 'epoch-a',
        consumerEpoch: '11111111-1111-4111-8111-111111111111',
        offsetShift: 1_000n,
        cycleBindingPrefix: 'a1',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        postEntryPriceMultiplier: 1.003,
      })
      const epochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'epoch-b',
        consumerEpoch: '22222222-2222-4222-8222-222222222222',
        offsetShift: 5_000n,
        cycleBindingPrefix: 'b2',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        postEntryPriceMultiplier: 0.99,
      })
      const batchA = epochA.produced[0]!
      const batchB = epochB.produced[0]!
      const registration = makeMultiEpochRegistration(sourceRevision)
      const inputV3 = {
        schemaVersion: 'bayn.matched-entry-input.v3' as const,
        timings: [
          { batchId: batchA.batchPlan.batchId, witness: null },
          { batchId: batchB.batchPlan.batchId, witness: null },
        ],
        witnesses: [],
        study: {
          schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1' as const,
          runId: 'e'.repeat(64),
          sources: [epochA.source, epochB.source],
          assumptions: multiEpochAssumptions,
          batches: [
            { observation: batchA.observation, batchPlan: batchA.batchPlan, batchResult: batchA.batchResult },
            { observation: batchB.observation, batchPlan: batchB.batchPlan, batchResult: batchB.batchResult },
          ],
        },
        inventory: multiEpochTestDates.map((sessionDate) => ({
          sessionDate,
          entryBatchIds: sessionDate === '2026-09-04' ? [batchA.batchPlan.batchId, batchB.batchPlan.batchId] : [],
          evidenceHash: null,
        })),
        costs: [
          { batchId: batchA.batchPlan.batchId, inference: null, sharedOperating: null },
          { batchId: batchB.batchPlan.batchId, inference: null, sharedOperating: null },
        ],
      }

      // Single-source v2 cannot evaluate batches from both epochs (source.ts:564-571 / epoch check fails closed).
      const singleEpochFail = yield* runMatchedEntryStudy(
        {
          ...inputV3,
          schemaVersion: 'bayn.matched-entry-input.v2',
          study: {
            schemaVersion: 'bayn.jev-signal-study-input.v2',
            runId: inputV3.study.runId,
            source: epochA.source,
            assumptions: multiEpochAssumptions,
            batches: inputV3.study.batches,
          },
        },
        registration,
        epochA.arrivalsPath,
        epochA.receipt,
      ).pipe(Effect.result)
      expect(Result.isFailure(singleEpochFail)).toBeTrue()

      // Offline CLI with separately hash-bound --epoch-sources manifest succeeds and verifies checkout.
      const inputPath = `${directory}/input-v3.json`
      const registrationPath = `${directory}/registration.json`
      const epochSourcesPath = `${directory}/epoch-sources.json`
      const outputPath = `${directory}/report.json`
      const inputText = JSON.stringify(inputV3)
      const registrationText = JSON.stringify(registration)
      const epochSourcesText = JSON.stringify({
        schemaVersion: 'bayn.matched-entry-epoch-sources.v1',
        epochs: [epochA.descriptor, epochB.descriptor],
      })
      yield* fs.writeFileString(inputPath, inputText)
      yield* fs.writeFileString(registrationPath, registrationText)
      yield* fs.writeFileString(epochSourcesPath, epochSourcesText)
      const run = (args: readonly string[]) =>
        runMatchedCommand(args).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (command._tag !== 'StandardCommand' || command.command !== 'git')
                return Effect.die('Unexpected process in offline matched command')
              return spawner.spawn(ChildProcess.make('git', command.args, { ...command.options, cwd: checkout }))
            }),
          ),
        )
      const report = yield* run([
        '--input',
        inputPath,
        '--input-sha256',
        sha256(inputText),
        '--registration',
        registrationPath,
        '--registration-sha256',
        sha256(registrationText),
        '--epoch-sources',
        epochSourcesPath,
        '--epoch-sources-sha256',
        sha256(epochSourcesText),
        '--output',
        outputPath,
      ])
      if (report === undefined) return yield* Effect.die('Expected a completed multi-epoch report')
      expect(report.schemaVersion).toBe('bayn.matched-entry-study.v12')
      expect(report.sourceManifestHash).toBeNull()
      expect(report.sourceReceiptHash).toBeNull()
      expect(report.sourceRecordCount).toBe(epochA.source.recordCount + epochB.source.recordCount)
      expect(report.sourceEpochs).toHaveLength(2)
      expect(report.sourceEpochs.map((entry) => entry.consumerEpoch)).toEqual([
        epochA.epoch.bootstrap.epoch,
        epochB.epoch.bootstrap.epoch,
      ])
      expect(report.sourceEpochs.map((entry) => entry.captureId)).toEqual([
        epochA.epoch.captureId,
        epochB.epoch.captureId,
      ])
      expect(report.originalCuts).toEqual([
        {
          batchId: batchA.batchPlan.batchId,
          consumerEpoch: epochA.epoch.bootstrap.epoch,
          captureId: epochA.epoch.captureId,
          sourceManifestHash: epochA.sourceManifestHash,
          sourceReceiptHash: epochA.receiptSha256,
          consumerSequence: batchA.cutConsumerSequence,
          projectionSequence: batchA.cutProjectionSequence,
        },
        {
          batchId: batchB.batchPlan.batchId,
          consumerEpoch: epochB.epoch.bootstrap.epoch,
          captureId: epochB.epoch.captureId,
          sourceManifestHash: epochB.sourceManifestHash,
          sourceReceiptHash: epochB.receiptSha256,
          consumerSequence: batchB.cutConsumerSequence,
          projectionSequence: batchB.cutProjectionSequence,
        },
      ])
      // Exact batch ordering preserved and independent per-worker quote trajectories yield distinct exit paths & P&L.
      expect(report.observations.map((entry) => entry.batchId)).toEqual([
        batchA.batchPlan.batchId,
        batchB.batchPlan.batchId,
      ])
      expect(report.pairs.map((entry) => entry.batchId)).toEqual([batchA.batchPlan.batchId, batchB.batchPlan.batchId])
      expect(report.pairs[0]?.jev?.status).toBe('RESOLVED')
      expect(report.pairs[1]?.jev?.status).toBe('RESOLVED')
      expect(report.pairs[0]?.jev?.episodes[0]?.reason).toBe(ControlExit.MaximumHold)
      expect(report.pairs[1]?.jev?.episodes[0]?.reason).toBe(ControlExit.ProtectiveStop)
      expect(BigInt(report.pairs[0]?.jev?.netExecutionPnlMicros ?? '0')).toBeGreaterThan(0n)
      expect(BigInt(report.pairs[1]?.jev?.netExecutionPnlMicros ?? '0')).toBeLessThan(0n)
      const { reportHash, ...reportMaterial } = report
      expect(Result.getOrThrow(canonicalHashV1Result(reportMaterial))).toBe(reportHash)
      expect(JSON.parse(yield* fs.readFileString(outputPath))).toEqual(report)

      // Reordering epoch manifests and epoch bindings preserves canonical sourceEpochs, originalCuts, pairs and summary.
      const reordered = yield* runMatchedEntryStudyMultiEpoch(
        { ...inputV3, study: { ...inputV3.study, sources: [epochB.source, epochA.source] } },
        registration,
        [epochB.binding, epochA.binding],
      )
      expect(reordered.sourceEpochs).toEqual(report.sourceEpochs)
      expect(reordered.originalCuts).toEqual(report.originalCuts)
      expect(reordered.observations).toEqual(report.observations)
      expect(reordered.pairs).toEqual(report.pairs)
      expect(reordered.summary).toEqual(report.summary)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 60_000)

test('multi-epoch matched study reaches COMPLETE qualification across 5 gap-free sessions and becomes INCOMPLETE on a 1ms gap', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const open0 = Date.parse(multiEpochTestCalendar.sessions[0]!.openAt)
      const midSession2 = Date.parse('2026-09-09T16:50:00.000Z')
      const close4 = Date.parse(multiEpochTestCalendar.sessions[4]!.closeAt)
      // 12 selections on Epoch A (4 on Session 0 + 4 on Session 1 + 4 on Session 2 morning, spaced 46m apart inside v52's 09:30–12:00 ET window)
      // + 8 selections on Epoch B (4 on Session 3 + 4 on Session 4 morning, covering midSession2..close4)
      const times = ['13:32', '14:20', '15:08', '15:56'] as const
      const epochAObservedAts = [
        ...times.map((time) => `2026-09-04T${time}:00.000Z`),
        ...times.map((time) => `2026-09-08T${time}:00.000Z`),
        ...times.map((time) => `2026-09-09T${time}:00.000Z`),
      ]
      const epochBObservedAts = [
        ...times.map((time) => `2026-09-10T${time}:00.000Z`),
        ...times.map((time) => `2026-09-11T${time}:00.000Z`),
      ]
      const epochA = yield* exportOriginalEpochFixture({
        directory,
        label: 'complete-epoch-a',
        consumerEpoch: '33333333-3333-4333-8333-333333333333',
        offsetShift: 10_000n,
        cycleBindingPrefix: 'c3',
        observedAts: epochAObservedAts,
        coverageStartMs: open0,
        coverageEndMs: midSession2 + 5_000,
        quoteStepMs: 10_000,
        postEntryPriceMultiplier: 1.002,
        jevSelectedSymbol: null,
      })
      const epochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'complete-epoch-b',
        consumerEpoch: '44444444-4444-4444-8444-444444444444',
        offsetShift: 20_000n,
        cycleBindingPrefix: 'd4',
        observedAts: epochBObservedAts,
        coverageStartMs: midSession2,
        coverageEndMs: close4,
        quoteStepMs: 10_000,
        postEntryPriceMultiplier: 1.002,
        jevSelectedSymbol: null,
      })
      const allProduced = [...epochA.produced, ...epochB.produced]
      const registration = makeMultiEpochRegistration('a'.repeat(40), MatchedDataRole.Prospective)
      const latencyBytes = new TextEncoder().encode(JSON.stringify({ kind: 'latency-calibration', p99Ms: 95 }))
      const capacityBytes = new TextEncoder().encode(JSON.stringify({ kind: 'capacity-calibration', verified: true }))
      const latencyHash = sha256(latencyBytes)
      const capacityHash = sha256(capacityBytes)
      const latencyPath = `${directory}/latency.json`
      const capacityPath = `${directory}/capacity.json`
      yield* fs.writeFile(latencyPath, latencyBytes)
      yield* fs.writeFile(capacityPath, capacityBytes)
      const completeRegistration = {
        ...registration,
        latencyEvidenceHash: latencyHash,
        capacityEvidenceHash: capacityHash,
      }
      const witnesses: { path: string; sha256: string }[] = [
        { path: latencyPath, sha256: latencyHash },
        { path: capacityPath, sha256: capacityHash },
      ]
      const protocolHash = Result.getOrThrow(
        makeStrategyProtocolHashResult({
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash: completeRegistration.protocolHash,
          parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
        }),
      )
      const accountId = allProduced[0]!.observation.portfolio.brokerState.account.accountId
      const accountBindingHash = Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId }),
      )
      const inventory = []
      for (const sessionDate of multiEpochTestDates) {
        const sessionBatches = allProduced.filter((entry) => entry.snapshot.manifest.sessionDate === sessionDate)
        const batchRows = sessionBatches
          .map((entry) => ({
            batchId: entry.batchPlan.batchId,
            cycleId: entry.batchPlan.cycleId,
            observationHash: entry.batchPlan.observationHash,
            purpose: JevPurpose.Entry,
            resultHash: entry.batchResult.resultHash,
          }))
          .sort((a, b) => a.batchId.localeCompare(b.batchId))
        const cycles = [
          ...sessionBatches.map((entry) => ({
            cycleId: entry.batchPlan.cycleId,
            protocolHash,
            state: CycleState.Completed,
            decisionHash: null,
          })),
          { cycleId: '0'.repeat(64), protocolHash, state: CycleState.Blocked, decisionHash: null },
        ].sort((a, b) => a.cycleId.localeCompare(b.cycleId))
        const receiptMaterial = {
          schemaVersion: 'bayn.jev-study-export.v1',
          accountBindingHash,
          sessionDate,
          asOf: '2026-09-12T00:00:00.000Z',
          cycleCount: cycles.length,
          batchCount: batchRows.length,
          entryBatchCount: batchRows.length,
          managementBatchCount: 0,
          pendingResultCount: 0,
          sourceCoverage: 'RECORDED_OBSERVATIONS_ONLY',
          qualification: 'UNQUALIFIED',
          controllerCoverage: 'UNKNOWN',
          bytes: 1000,
          dataSha256: sha256(`inventory-data-${sessionDate}`),
        }
        const invText = JSON.stringify({
          schemaVersion: 'bayn.jev-study-inventory.v1',
          receipt: { ...receiptMaterial, receiptHash: Result.getOrThrow(canonicalHashV1Result(receiptMaterial)) },
          cycles,
          batches: batchRows,
        })
        const invHash = sha256(invText)
        const invPath = `${directory}/inv-${sessionDate}.json`
        yield* fs.writeFileString(invPath, invText)
        witnesses.push({ path: invPath, sha256: invHash })
        inventory.push({
          sessionDate,
          entryBatchIds: batchRows.map((row) => row.batchId),
          evidenceHash: invHash,
        })
      }
      const timings = []
      const costs = []
      const costSourcesByDate = new Map<string, string>()
      for (const sessionDate of ['2026-09-04', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11'] as const) {
        const baynSources = makeBaynCostSourceFixtures(sessionDate, accountId)
        const text = JSON.stringify(baynSources.completeZeroOperatingReport)
        const hash = sha256(text)
        const path = `${directory}/cost-source-${sessionDate}.json`
        yield* fs.writeFileString(path, text)
        witnesses.push({ path, sha256: hash })
        costSourcesByDate.set(sessionDate, hash)
      }
      for (const [index, entry] of allProduced.entries()) {
        const committed = yield* matchedCommittedDecisionFixture(entry.native, entry.evidence)
        const decisionText = JSON.stringify(committed)
        const decisionHash = sha256(decisionText)
        const decisionPath = `${directory}/decision-${index}.json`
        yield* fs.writeFileString(decisionPath, decisionText)
        witnesses.push({ path: decisionPath, sha256: decisionHash })
        const clocks = {
          inputAvailableAt: entry.observation.observedAt,
          deterministicSelectedAt: entry.observation.observedAt,
          deterministicSymbol: 'AAPL',
          batchCompletedAt: entry.batchResult.completedAt,
          decisionCommittedAt: new Date(Date.parse(entry.batchResult.completedAt) + 100).toISOString(),
        }
        const timingText = JSON.stringify({
          schemaVersion: 'bayn.jev-entry-timing.v2',
          clock: 'effect.Clock.currentTimeMillis',
          sourceRevision: completeRegistration.sourceRevision,
          batchId: entry.batchPlan.batchId,
          observationHash: entry.batchPlan.observationHash,
          snapshotHash: entry.snapshot.manifest.contentHash,
          decisionHash: committed.contentHash,
          ...clocks,
        })
        const timingHash = sha256(timingText)
        const timingPath = `${directory}/timing-${index}.json`
        yield* fs.writeFileString(timingPath, timingText)
        witnesses.push({ path: timingPath, sha256: timingHash })
        timings.push({
          batchId: entry.batchPlan.batchId,
          witness: { ...clocks, evidenceHash: timingHash, decisionEvidenceHash: decisionHash },
        })
        const sourceEvidenceHash = costSourcesByDate.get(entry.snapshot.manifest.sessionDate)!
        const infText = JSON.stringify({
          schemaVersion: 'bayn.matched-entry-cost-witness.v1',
          batchId: entry.batchPlan.batchId,
          sessionDate: entry.snapshot.manifest.sessionDate,
          kind: 'INFERENCE',
          costMicros: '0',
          unresolvedCount: 0,
          sourceEvidenceHash,
        })
        const opText = JSON.stringify({
          schemaVersion: 'bayn.matched-entry-cost-witness.v1',
          batchId: entry.batchPlan.batchId,
          sessionDate: entry.snapshot.manifest.sessionDate,
          kind: 'SHARED_OPERATING',
          costMicros: '0',
          unresolvedCount: 0,
          sourceEvidenceHash,
        })
        const infHash = sha256(infText)
        const opHash = sha256(opText)
        const infPath = `${directory}/inf-${index}.json`
        const opPath = `${directory}/op-${index}.json`
        yield* fs.writeFileString(infPath, infText)
        yield* fs.writeFileString(opPath, opText)
        witnesses.push({ path: infPath, sha256: infHash }, { path: opPath, sha256: opHash })
        costs.push({
          batchId: entry.batchPlan.batchId,
          inference: { costMicros: '0', evidenceHash: infHash, unresolvedCount: 0 },
          sharedOperating: { costMicros: '0', evidenceHash: opHash, unresolvedCount: 0 },
        })
      }

      const completeInput = {
        schemaVersion: 'bayn.matched-entry-input.v3' as const,
        timings,
        witnesses,
        study: {
          schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1' as const,
          runId: 'e'.repeat(64),
          sources: [epochA.source, epochB.source],
          assumptions: multiEpochAssumptions,
          batches: allProduced.map(({ observation, batchPlan, batchResult }) => ({
            observation,
            batchPlan,
            batchResult,
          })),
        },
        inventory,
        costs,
      }
      const completeReport = yield* runMatchedEntryStudyMultiEpoch(completeInput, completeRegistration, [
        epochA.binding,
        epochB.binding,
      ])
      expect(completeReport.summary.completenessProblems).toEqual([])
      expect(completeReport.summary.completion).toBe('COMPLETE')
      expect(completeReport.summary.differentSelections).toBe(20)
      expect(completeReport.summary.opportunityCount).toBe(20)
      expect(completeReport.summary.recommendation).toBe(MatchedRecommendation.Stop)
      expect(Object.values(completeReport.summary.means).every((value) => value !== null)).toBeTrue()
      expect(completeReport.originalCuts).toHaveLength(20)
      expect(new Set(completeReport.originalCuts.map((cut) => cut.consumerEpoch)).size).toBe(2)

      // Introducing a 1ms interior gap inside Session 2 (2026-09-09) keeps qualification INCOMPLETE and withholds means.
      const gappedEpochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'gapped-epoch-b',
        consumerEpoch: '44444444-4444-4444-8444-444444444444',
        offsetShift: 20_000n,
        cycleBindingPrefix: 'd4',
        observedAts: ['2026-09-10T14:00:00.000Z'],
        coverageStartMs: midSession2 + 5_001,
        coverageEndMs: close4,
        quoteStepMs: 10_000,
        postEntryPriceMultiplier: 1.002,
        jevSelectedSymbol: null,
      })
      const gappedProduced = [...epochA.produced, ...gappedEpochB.produced]
      const gappedInventory = []
      for (const sessionDate of multiEpochTestDates) {
        const sessionBatches = gappedProduced.filter((entry) => entry.snapshot.manifest.sessionDate === sessionDate)
        const batchRows = sessionBatches
          .map((entry) => ({
            batchId: entry.batchPlan.batchId,
            cycleId: entry.batchPlan.cycleId,
            observationHash: entry.batchPlan.observationHash,
            purpose: JevPurpose.Entry,
            resultHash: entry.batchResult.resultHash,
          }))
          .sort((a, b) => a.batchId.localeCompare(b.batchId))
        const cycles = [
          ...sessionBatches.map((entry) => ({
            cycleId: entry.batchPlan.cycleId,
            protocolHash,
            state: CycleState.Completed,
            decisionHash: null,
          })),
          { cycleId: '0'.repeat(64), protocolHash, state: CycleState.Blocked, decisionHash: null },
        ].sort((a, b) => a.cycleId.localeCompare(b.cycleId))
        const receiptMaterial = {
          schemaVersion: 'bayn.jev-study-export.v1',
          accountBindingHash,
          sessionDate,
          asOf: '2026-09-12T00:00:00.000Z',
          cycleCount: cycles.length,
          batchCount: batchRows.length,
          entryBatchCount: batchRows.length,
          managementBatchCount: 0,
          pendingResultCount: 0,
          sourceCoverage: 'RECORDED_OBSERVATIONS_ONLY',
          qualification: 'UNQUALIFIED',
          controllerCoverage: 'UNKNOWN',
          bytes: 1000,
          dataSha256: sha256(`gapped-inventory-${sessionDate}`),
        }
        const invText = JSON.stringify({
          schemaVersion: 'bayn.jev-study-inventory.v1',
          receipt: { ...receiptMaterial, receiptHash: Result.getOrThrow(canonicalHashV1Result(receiptMaterial)) },
          cycles,
          batches: batchRows,
        })
        const invHash = sha256(invText)
        const invPath = `${directory}/gapped-inv-${sessionDate}.json`
        yield* fs.writeFileString(invPath, invText)
        witnesses.push({ path: invPath, sha256: invHash })
        gappedInventory.push({
          sessionDate,
          entryBatchIds: batchRows.map((row) => row.batchId),
          evidenceHash: invHash,
        })
      }
      const gappedReport = yield* runMatchedEntryStudyMultiEpoch(
        {
          schemaVersion: 'bayn.matched-entry-input.v3',
          timings: gappedProduced.map((entry) => ({ batchId: entry.batchPlan.batchId, witness: null })),
          witnesses,
          study: {
            schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1',
            runId: 'e'.repeat(64),
            sources: [epochA.source, gappedEpochB.source],
            assumptions: multiEpochAssumptions,
            batches: gappedProduced.map(({ observation, batchPlan, batchResult }) => ({
              observation,
              batchPlan,
              batchResult,
            })),
          },
          inventory: gappedInventory,
          costs: gappedProduced.map((entry) => ({
            batchId: entry.batchPlan.batchId,
            inference: null,
            sharedOperating: null,
          })),
        },
        completeRegistration,
        [epochA.binding, gappedEpochB.binding],
      )
      expect(gappedReport.summary.completion).toBe('INCOMPLETE')
      expect(gappedReport.summary.completenessProblems).toContain('source-does-not-cover-session:2026-09-09')
      expect(gappedReport.summary.completenessProblems).not.toContain('source-does-not-cover-session:2026-09-04')
      expect(gappedReport.summary.completenessProblems).not.toContain('source-does-not-cover-session:2026-09-11')
      expect(gappedReport.summary.recommendation).toBe(MatchedRecommendation.Inconclusive)
      expect(Object.values(gappedReport.summary.means).every((value) => value === null)).toBeTrue()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 120_000)

test('multi-epoch matched study never assigns a mid-hold lifecycle to another worker epoch even when session coverage is gap-free', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const open0 = Date.parse(multiEpochTestCalendar.sessions[0]!.openAt)
      const close4 = Date.parse(multiEpochTestCalendar.sessions[4]!.closeAt)
      const atA = Date.parse('2026-09-04T14:00:00.000Z')
      // Epoch A ends 60s after observation (before 15m max hold), while Epoch B overlaps at +30s and runs to close4.
      const epochA = yield* exportOriginalEpochFixture({
        directory,
        label: 'spill-epoch-a',
        consumerEpoch: '55555555-5555-4555-8555-555555555555',
        offsetShift: 1_000n,
        cycleBindingPrefix: 'e5',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageStartMs: open0,
        coverageEndMs: atA + 60_000,
        postEntryPriceMultiplier: 1.001,
      })
      const epochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'spill-epoch-b',
        consumerEpoch: '66666666-6666-4666-8666-666666666666',
        offsetShift: 5_000n,
        cycleBindingPrefix: 'f6',
        baseObservedAt: '2026-09-04T14:02:00.000Z',
        coverageStartMs: atA + 30_000,
        coverageEndMs: close4,
        postEntryPriceMultiplier: 1.002,
      })
      const batchA = epochA.produced[0]!
      const batchB = epochB.produced[0]!
      const report = yield* runMatchedEntryStudyMultiEpoch(
        {
          schemaVersion: 'bayn.matched-entry-input.v3',
          timings: [
            { batchId: batchA.batchPlan.batchId, witness: null },
            { batchId: batchB.batchPlan.batchId, witness: null },
          ],
          witnesses: [],
          study: {
            schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1',
            runId: 'e'.repeat(64),
            sources: [epochA.source, epochB.source],
            assumptions: multiEpochAssumptions,
            batches: [
              { observation: batchA.observation, batchPlan: batchA.batchPlan, batchResult: batchA.batchResult },
              { observation: batchB.observation, batchPlan: batchB.batchPlan, batchResult: batchB.batchResult },
            ],
          },
          inventory: multiEpochTestDates.map((sessionDate) => ({
            sessionDate,
            entryBatchIds: sessionDate === '2026-09-04' ? [batchA.batchPlan.batchId, batchB.batchPlan.batchId] : [],
            evidenceHash: null,
          })),
          costs: [
            { batchId: batchA.batchPlan.batchId, inference: null, sharedOperating: null },
            { batchId: batchB.batchPlan.batchId, inference: null, sharedOperating: null },
          ],
        },
        makeMultiEpochRegistration(),
        [epochA.binding, epochB.binding],
      )
      // Session schedule itself has zero gaps, yet Batch A stays UNRESOLVED because it never borrows Epoch B's quotes.
      expect(
        report.summary.completenessProblems.some((p) => p.startsWith('source-does-not-cover-session:')),
      ).toBeFalse()
      expect(report.pairs[0]?.jev?.status).toBe('UNRESOLVED')
      expect(report.pairs[0]?.jev?.netExecutionPnlMicros).toBeNull()
      expect(report.pairs[1]?.jev?.status).toBe('RESOLVED')
      expect(report.summary.completenessProblems).toContain(`incomplete-pair:${batchA.batchPlan.batchId}`)
      expect(report.summary.completion).toBe('INCOMPLETE')
      expect(report.summary.means.jevNetBudgetReturnBps).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 60_000)

test('multi-epoch matched study fails closed on unknown epochs, ambiguity, digest/predecessor mismatches, missing decision binding, foreign markets and CLI witness aliasing', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const epochA = yield* exportOriginalEpochFixture({
        directory,
        label: 'fail-epoch-a',
        consumerEpoch: '77777777-7777-4777-8777-777777777777',
        offsetShift: 1_000n,
        cycleBindingPrefix: 'a7',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        postEntryPriceMultiplier: 1.002,
      })
      const epochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'fail-epoch-b',
        consumerEpoch: '88888888-8888-4888-8888-888888888888',
        offsetShift: 5_000n,
        cycleBindingPrefix: 'b8',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        postEntryPriceMultiplier: 0.992,
      })
      const zeroBatchEpoch = yield* exportOriginalEpochFixture({
        directory,
        label: 'fail-epoch-zero',
        consumerEpoch: '99999999-9999-4999-8999-999999999999',
        offsetShift: 9_000n,
        cycleBindingPrefix: 'c9',
        baseObservedAt: '2026-09-08T14:00:00.000Z',
        includeZeroBatches: true,
      })
      const batchA = epochA.produced[0]!
      const batchB = epochB.produced[0]!
      const registration = makeMultiEpochRegistration()
      const baseInput = {
        schemaVersion: 'bayn.matched-entry-input.v3' as const,
        timings: [
          { batchId: batchA.batchPlan.batchId, witness: null },
          { batchId: batchB.batchPlan.batchId, witness: null },
        ],
        witnesses: [] as { path: string; sha256: string }[],
        study: {
          schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1' as const,
          runId: 'e'.repeat(64),
          sources: [epochA.source, epochB.source],
          assumptions: multiEpochAssumptions,
          batches: [
            { observation: batchA.observation, batchPlan: batchA.batchPlan, batchResult: batchA.batchResult },
            { observation: batchB.observation, batchPlan: batchB.batchPlan, batchResult: batchB.batchResult },
          ],
        },
        inventory: multiEpochTestDates.map((sessionDate) => ({
          sessionDate,
          entryBatchIds: sessionDate === '2026-09-04' ? [batchA.batchPlan.batchId, batchB.batchPlan.batchId] : [],
          evidenceHash: null,
        })),
        costs: [
          { batchId: batchA.batchPlan.batchId, inference: null, sharedOperating: null },
          { batchId: batchB.batchPlan.batchId, inference: null, sharedOperating: null },
        ],
      }

      // 1. Unknown / omitted epoch (Epoch B omitted while Batch B references Epoch B)
      const unknownEpoch = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [epochA.source] } },
        registration,
        [epochA.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(unknownEpoch)).toBeTrue()
      if (Result.isFailure(unknownEpoch))
        expect(unknownEpoch.failure).toMatchObject({
          message: 'Native observation epoch is missing from the supplied original-capture sources',
        })

      // 2. Ambiguous / duplicate consumerEpoch in study sources
      const duplicateEpoch = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [epochA.source, epochA.source] } },
        registration,
        [epochA.binding, epochA.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(duplicateEpoch)).toBeTrue()
      if (Result.isFailure(duplicateEpoch))
        expect(duplicateEpoch.failure).toMatchObject({
          message: 'Duplicate or ambiguous original-capture epoch in study sources',
        })

      // 3. Mismatched count between input.study.sources and bindings
      const countMismatch = yield* runMatchedEntryStudyMultiEpoch(baseInput, registration, [epochA.binding]).pipe(
        Effect.result,
      )
      expect(Result.isFailure(countMismatch)).toBeTrue()

      // 4. Swapped receipts between Epoch A and Epoch B
      const swappedReceipt = yield* runMatchedEntryStudyMultiEpoch(baseInput, registration, [
        { ...epochA.binding, receipt: epochB.receipt },
        epochB.binding,
      ]).pipe(Effect.result)
      expect(Result.isFailure(swappedReceipt)).toBeTrue()

      // 5. Tampered bytes in a zero-batch coverage archive still fail closed during preflight
      const corruptZeroPath = `${directory}/corrupt-zero.ndjson.gz`
      yield* fs.writeFile(corruptZeroPath, Buffer.from('corrupt-bytes'))
      const corruptZero = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [epochA.source, epochB.source, zeroBatchEpoch.source] } },
        registration,
        [epochA.binding, epochB.binding, { ...zeroBatchEpoch.binding, arrivalsPath: corruptZeroPath }],
      ).pipe(Effect.result)
      expect(Result.isFailure(corruptZero)).toBeTrue()

      // 6. Missing decision binding within the responsible epoch (even on an abstention!) fails closed
      const truncatedAbstainEpoch = yield* exportOriginalEpochFixture({
        directory,
        label: 'fail-abstain-trunc',
        consumerEpoch: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        offsetShift: 11_000n,
        cycleBindingPrefix: 'ab',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageEndMs: Date.parse('2026-09-04T14:00:00.500Z'),
        decidedAfterMs: 2_000,
        jevSelectedSymbol: null,
      })
      const abstainBatch = truncatedAbstainEpoch.produced[0]!
      const missingBinding = yield* runMatchedEntryStudyMultiEpoch(
        {
          ...baseInput,
          timings: [{ batchId: abstainBatch.batchPlan.batchId, witness: null }],
          costs: [{ batchId: abstainBatch.batchPlan.batchId, inference: null, sharedOperating: null }],
          inventory: multiEpochTestDates.map((sessionDate) => ({
            sessionDate,
            entryBatchIds: sessionDate === '2026-09-04' ? [abstainBatch.batchPlan.batchId] : [],
            evidenceHash: null,
          })),
          study: {
            ...baseInput.study,
            sources: [truncatedAbstainEpoch.source, epochB.source],
            batches: [
              {
                observation: abstainBatch.observation,
                batchPlan: abstainBatch.batchPlan,
                batchResult: abstainBatch.batchResult,
              },
            ],
          },
        },
        registration,
        [truncatedAbstainEpoch.binding, epochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(missingBinding)).toBeTrue()
      if (Result.isFailure(missingBinding))
        expect(missingBinding.failure).toMatchObject({
          message: 'Responsible epoch archive does not cover the retained decision binding',
        })

      // 7. Predecessor bootstrap offset mismatch on Epoch B cut fails closed
      const wrongPredecessorEpochB = {
        ...epochB.source,
        positions: epochB.source.positions.map((pos, idx) =>
          idx === 0 ? { ...pos, startOffset: String(BigInt(pos.startOffset) + 1n) } : pos,
        ),
      }
      const predecessorMismatch = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [epochA.source, wrongPredecessorEpochB] } },
        registration,
        [epochA.binding, epochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(predecessorMismatch)).toBeTrue()

      // 7b. Tampered observation cut sequence / positions on Epoch B fails closed
      const wrongCutEpochB = {
        ...batchB.observation,
        manifest: {
          ...batchB.observation.manifest,
          streaming: {
            ...batchB.observation.manifest.streaming,
            sequence: batchB.observation.manifest.streaming.sequence + 1,
          },
        },
      }
      const wrongCutResult = yield* runMatchedEntryStudyMultiEpoch(
        {
          ...baseInput,
          study: {
            ...baseInput.study,
            batches: [
              { observation: batchA.observation, batchPlan: batchA.batchPlan, batchResult: batchA.batchResult },
              { observation: wrongCutEpochB, batchPlan: batchB.batchPlan, batchResult: batchB.batchResult },
            ],
          },
        },
        registration,
        [epochA.binding, epochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(wrongCutResult)).toBeTrue()

      // 7c. Missing observation coverage in responsible epoch (observedAt outside Epoch A even though Epoch B covers session)
      const shortCoverageEpochA = {
        ...epochA.source,
        coverageEndMs: batchA.at - 1,
      }
      const shortObsResult = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [shortCoverageEpochA, epochB.source] } },
        registration,
        [epochA.binding, epochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(shortObsResult)).toBeTrue()

      // 8. Non-original-capture transport (captured-kafka) rejected inside v3
      const capturedFixture = fixture()
      const mixedTransport = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [epochA.source, capturedFixture.input.study.source] } },
        registration,
        [epochA.binding, epochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(mixedTransport)).toBeTrue()
      if (Result.isFailure(mixedTransport))
        expect(mixedTransport.failure).toMatchObject({
          message: 'Multi-epoch matched study admits only original-capture epoch archives',
        })

      // 9. Foreign-market original-capture archive (crypto-only) rejected in equity study
      const cryptoMarket = {
        universeId: cryptoMarketProfile.universeId,
        universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
        symbols: cryptoMarketProfile.universe,
        topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
      } as const
      const cryptoPartitions = [
        ...Array.from({ length: 3 }, (_, partition) => ({
          topic: cryptoMarket.topics.bars,
          partition,
          startOffset: '0',
          endOffsetExclusive: '0',
        })),
        ...Array.from({ length: 3 }, (_, partition) => ({
          topic: cryptoMarket.topics.features,
          partition,
          startOffset: '0',
          endOffsetExclusive: '0',
        })),
      ].sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition)
      const cryptoDeliveryModel = {
        schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
        description: 'Foreign crypto archive fixture',
        tieBreak: 'availability-receipt-sequence' as const,
        captureId: sha256('foreign-crypto-capture'),
        consumerEpoch: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        exportManifestHash: '1'.repeat(64),
        intervalReceiptHash: '2'.repeat(64),
        finalConsumerSequence: 1,
      }
      const foreignCryptoSource = Result.getOrThrow(
        validateBacktestSourceManifest({
          schemaVersion: 'bayn.backtest-source.v2',
          encoding: 'ndjson-gzip',
          transport: 'original-capture',
          dataSha256: sha256('foreign-crypto-bytes'),
          recordCount: 1,
          coverageStartMs: Date.parse('2026-09-08T13:30:00.000Z'),
          coverageEndMs: Date.parse('2026-09-08T20:00:00.000Z'),
          firstAvailableAtMs: Date.parse('2026-09-08T13:30:00.000Z'),
          lastAvailableAtMs: Date.parse('2026-09-08T20:00:00.000Z'),
          origin: `bayn-native-arrival:${cryptoDeliveryModel.captureId}`,
          positions: cryptoPartitions,
          nativeVisiblePartitions: cryptoPartitions.map(({ topic, partition }) => ({ topic, partition })),
          marketSources: [cryptoMarket],
          deliveryModel: cryptoDeliveryModel,
        }),
      )
      const foreignReceiptText = JSON.stringify({
        schemaVersion: 'bayn.original-capture-replay-receipt.v2',
        recordedAt: '2026-09-09T00:00:00.000Z',
        origin: foreignCryptoSource.origin,
        coverageStartMs: foreignCryptoSource.coverageStartMs,
        coverageEndMs: foreignCryptoSource.coverageEndMs,
        marketSources: foreignCryptoSource.marketSources,
        positions: foreignCryptoSource.positions,
        nativeVisiblePartitions: foreignCryptoSource.nativeVisiblePartitions,
        deliveryModel: cryptoDeliveryModel,
        sourceDataSha256: foreignCryptoSource.dataSha256,
      })
      const foreignReceipt = Result.getOrThrow(
        validateBacktestSourceReceipt(foreignReceiptText, sha256(foreignReceiptText)),
      )
      const foreignMarketResult = yield* runMatchedEntryStudyMultiEpoch(
        { ...baseInput, study: { ...baseInput.study, sources: [epochA.source, epochB.source, foreignCryptoSource] } },
        registration,
        [
          epochA.binding,
          epochB.binding,
          {
            captureId: cryptoDeliveryModel.captureId,
            consumerEpoch: cryptoDeliveryModel.consumerEpoch,
            arrivalsPath: `${directory}/unused-crypto.gz`,
            arrivalsSha256: foreignCryptoSource.dataSha256,
            receipt: foreignReceipt,
          },
        ],
      ).pipe(Effect.result)
      expect(Result.isFailure(foreignMarketResult)).toBeTrue()
      if (Result.isFailure(foreignMarketResult))
        expect(foreignMarketResult.failure).toMatchObject({
          message: 'Original-capture epoch source does not cover the studied market universe',
        })

      // 10. CLI mode mismatches, bad --epoch-sources-sha256, and witness aliasing fail closed without writing output
      const checkout = yield* fs.makeTempDirectoryScoped()
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const git = (args: readonly string[]) =>
        ChildProcess.make('git', args, { cwd: checkout, stdin: 'ignore', stderr: 'ignore' })
      expect(Number(yield* spawner.exitCode(git(['init', '--quiet'])))).toBe(0)
      yield* fs.writeFileString(`${checkout}/source.ts`, 'export const value = 1\n')
      expect(Number(yield* spawner.exitCode(git(['add', 'source.ts'])))).toBe(0)
      expect(
        Number(
          yield* spawner.exitCode(
            git([
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.invalid',
              '-c',
              'commit.gpgsign=false',
              'commit',
              '--quiet',
              '-m',
              'cli-fail-fixture',
            ]),
          ),
        ),
      ).toBe(0)
      const rev = (yield* spawner.string(git(['rev-parse', 'HEAD']))).trim()
      const regText = JSON.stringify({ ...registration, sourceRevision: rev })
      const regPath = `${directory}/cli-reg.json`
      yield* fs.writeFileString(regPath, regText)
      const epochSourcesText = JSON.stringify({
        schemaVersion: 'bayn.matched-entry-epoch-sources.v1',
        epochs: [epochA.descriptor, epochB.descriptor],
      })
      const epochSourcesPath = `${directory}/cli-epoch-sources.json`
      yield* fs.writeFileString(epochSourcesPath, epochSourcesText)
      const epochSourcesHash = sha256(epochSourcesText)
      const v3Path = `${directory}/cli-v3.json`
      const v3Text = JSON.stringify(baseInput)
      yield* fs.writeFileString(v3Path, v3Text)
      const runCli = (args: readonly string[]) =>
        runMatchedCommand(args).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (command._tag !== 'StandardCommand' || command.command !== 'git')
                return Effect.die('Unexpected process in offline matched command')
              return spawner.spawn(ChildProcess.make('git', command.args, { ...command.options, cwd: checkout }))
            }),
          ),
          Effect.result,
        )
      // v3 with single-source flags fails
      const v3WithSingleFlags = yield* runCli([
        '--input',
        v3Path,
        '--input-sha256',
        sha256(v3Text),
        '--registration',
        regPath,
        '--registration-sha256',
        sha256(regText),
        '--arrivals',
        epochA.arrivalsPath,
        '--source-receipt',
        epochA.receiptPath,
        '--source-receipt-sha256',
        epochA.receiptSha256,
        '--output',
        `${directory}/never-1.json`,
      ])
      expect(Result.isFailure(v3WithSingleFlags)).toBeTrue()
      // Wrong --epoch-sources-sha256 fails
      const badEpochSourcesHash = yield* runCli([
        '--input',
        v3Path,
        '--input-sha256',
        sha256(v3Text),
        '--registration',
        regPath,
        '--registration-sha256',
        sha256(regText),
        '--epoch-sources',
        epochSourcesPath,
        '--epoch-sources-sha256',
        '0'.repeat(64),
        '--output',
        `${directory}/never-2.json`,
      ])
      expect(Result.isFailure(badEpochSourcesHash)).toBeTrue()
      // Witness aliasing epoch-sources manifest, Epoch B receipt, or Epoch B archive fails
      for (const [label, alias] of [
        ['epoch-sources', { path: epochSourcesPath, sha256: epochSourcesHash }],
        ['epoch-b-receipt', { path: epochB.receiptPath, sha256: epochB.receiptSha256 }],
        ['epoch-b-arrivals', { path: epochB.arrivalsPath, sha256: epochB.arrivalsSha256 }],
      ] as const) {
        const aliasInputText = JSON.stringify({ ...baseInput, witnesses: [alias] })
        const aliasInputPath = `${directory}/alias-${label}.json`
        yield* fs.writeFileString(aliasInputPath, aliasInputText)
        const aliasResult = yield* runCli([
          '--input',
          aliasInputPath,
          '--input-sha256',
          sha256(aliasInputText),
          '--registration',
          regPath,
          '--registration-sha256',
          sha256(regText),
          '--epoch-sources',
          epochSourcesPath,
          '--epoch-sources-sha256',
          epochSourcesHash,
          '--output',
          `${directory}/never-${label}.json`,
        ])
        expect(Result.isFailure(aliasResult), label).toBeTrue()
        if (Result.isFailure(aliasResult))
          expect(aliasResult.failure, label).toMatchObject({
            message: 'Private witness cannot alias the study input, registration, source receipt or arrivals archive',
          })
      }
      expect(yield* fs.exists(`${directory}/never-1.json`)).toBeFalse()
      expect(yield* fs.exists(`${directory}/never-2.json`)).toBeFalse()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 120_000)

test('multi-epoch matched study rejects inconsistent topic/partition visibility, zero-studied-market-arrival multi-market epochs and unverified v2 post-coverage observations', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const open0 = Date.parse(multiEpochTestCalendar.sessions[0]!.openAt)
      const midSession2 = Date.parse('2026-09-09T16:00:00.000Z')
      const close4 = Date.parse(multiEpochTestCalendar.sessions[4]!.closeAt)
      const fullEpochA = yield* exportOriginalEpochFixture({
        directory,
        label: 'vis-full-a',
        consumerEpoch: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        offsetShift: 1_000n,
        cycleBindingPrefix: 'c1',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageStartMs: open0,
        coverageEndMs: midSession2 + 5_000,
        postEntryPriceMultiplier: 1.002,
      })
      const partialVisEpochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'vis-partial-b',
        consumerEpoch: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        offsetShift: 2_000n,
        cycleBindingPrefix: 'c2',
        includeZeroBatches: true,
        coverageStartMs: midSession2,
        coverageEndMs: close4,
        partialVisibility: true,
      })
      const wrongFeatureEpochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'vis-wrong-feature-b',
        consumerEpoch: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
        offsetShift: 3_000n,
        cycleBindingPrefix: 'c3',
        includeZeroBatches: true,
        coverageStartMs: midSession2,
        coverageEndMs: close4,
        featuresTopic: 'torghut.wrong-features.v999',
      })
      const cryptoOnlyTrafficEpochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'vis-crypto-only-b',
        consumerEpoch: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
        offsetShift: 4_000n,
        cycleBindingPrefix: 'c4',
        includeZeroBatches: true,
        coverageStartMs: open0,
        coverageEndMs: close4,
        cryptoTrafficOnly: true,
      })
      const rejectedEquityOnlyEpochB = yield* exportOriginalEpochFixture({
        directory,
        label: 'vis-rejected-eq-b',
        consumerEpoch: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc5',
        offsetShift: 5_000n,
        cycleBindingPrefix: 'c5',
        includeZeroBatches: true,
        coverageStartMs: open0,
        coverageEndMs: close4,
        rejectedEquityRecordOnly: true,
      })
      const batchA = fullEpochA.produced[0]!
      const registration = makeMultiEpochRegistration()
      const makeInputWithEpochB = (epochB: typeof partialVisEpochB) => ({
        schemaVersion: 'bayn.matched-entry-input.v3' as const,
        timings: [{ batchId: batchA.batchPlan.batchId, witness: null }],
        witnesses: [],
        study: {
          schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1' as const,
          runId: 'e'.repeat(64),
          sources: [fullEpochA.source, epochB.source],
          assumptions: multiEpochAssumptions,
          batches: [{ observation: batchA.observation, batchPlan: batchA.batchPlan, batchResult: batchA.batchResult }],
        },
        inventory: multiEpochTestDates.map((sessionDate) => ({
          sessionDate,
          entryBatchIds: sessionDate === '2026-09-04' ? [batchA.batchPlan.batchId] : [],
          evidenceHash: null,
        })),
        costs: [{ batchId: batchA.batchPlan.batchId, inference: null, sharedOperating: null }],
      })

      // 1. Overlapping coverage epoch with partial/degraded partition visibility (4/22 partitions) fails closed
      const partialVisResult = yield* runMatchedEntryStudyMultiEpoch(
        makeInputWithEpochB(partialVisEpochB),
        registration,
        [fullEpochA.binding, partialVisEpochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(partialVisResult)).toBeTrue()
      if (Result.isFailure(partialVisResult))
        expect(partialVisResult.failure).toMatchObject({
          message: 'Original-capture epoch source has inconsistent partition visibility for the studied market',
        })

      // 2. Overlapping coverage epoch with wrong features topic fails closed
      const wrongFeatureResult = yield* runMatchedEntryStudyMultiEpoch(
        makeInputWithEpochB(wrongFeatureEpochB),
        registration,
        [fullEpochA.binding, wrongFeatureEpochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(wrongFeatureResult)).toBeTrue()
      if (Result.isFailure(wrongFeatureResult))
        expect(wrongFeatureResult.failure).toMatchObject({
          message: 'Original-capture epoch source does not cover the studied market universe',
        })

      // 3. Broader multi-market [equity, crypto] epoch with zero studied equity arrivals fails closed
      const cryptoOnlyResult = yield* runMatchedEntryStudyMultiEpoch(
        makeInputWithEpochB(cryptoOnlyTrafficEpochB),
        registration,
        [fullEpochA.binding, cryptoOnlyTrafficEpochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(cryptoOnlyResult)).toBeTrue()
      if (Result.isFailure(cryptoOnlyResult))
        expect(cryptoOnlyResult.failure).toMatchObject({
          message: 'Original-capture epoch source has no arrivals for the studied market',
        })

      // 4. Broader multi-market [equity, crypto] epoch with only a malformed/rejected equity record fails closed
      const rejectedEquityResult = yield* runMatchedEntryStudyMultiEpoch(
        makeInputWithEpochB(rejectedEquityOnlyEpochB),
        registration,
        [fullEpochA.binding, rejectedEquityOnlyEpochB.binding],
      ).pipe(Effect.result)
      expect(Result.isFailure(rejectedEquityResult)).toBeTrue()
      if (Result.isFailure(rejectedEquityResult))
        expect(rejectedEquityResult.failure).toMatchObject({
          message: 'Original-capture epoch source incorporated no arrivals for the studied market',
        })

      // 5. Legacy v2 captured-kafka source cannot silently skip reproducing an entry observed after coverageEndMs
      const v2Data = fixture()
      const v2ShortSource = {
        ...v2Data.input.study.source,
        coverageEndMs: Date.parse(v2Data.evidence.observation.observedAt) - 1,
        lastAvailableAtMs: Date.parse(v2Data.evidence.observation.observedAt) - 1,
      }
      const v2ShortReceipt = retainedReplayCaptureFixture(v2ShortSource)
      const v2UnverifiedCutoff = yield* runMatchedEntryStudy(
        {
          ...v2Data.input,
          study: { ...v2Data.input.study, source: v2ShortSource },
        },
        v2Data.registration,
        '/unused-post-coverage-arrivals',
        v2ShortReceipt,
      ).pipe(Effect.result)
      expect(Result.isFailure(v2UnverifiedCutoff)).toBeTrue()
      if (Result.isFailure(v2UnverifiedCutoff))
        expect(v2UnverifiedCutoff.failure).toMatchObject({
          message: 'Source archive does not cover the retained observation',
        })

      // 6. Legacy v2 validates manifest/receipt cuts up front identically to v3 before touching arrivalsPath
      const v2ReceiptMismatch = yield* runMatchedEntryStudy(
        v2Data.input,
        v2Data.registration,
        '/unused-mismatched-arrivals',
        v2ShortReceipt,
      ).pipe(Effect.result)
      expect(Result.isFailure(v2ReceiptMismatch)).toBeTrue()
      if (Result.isFailure(v2ReceiptMismatch))
        expect(v2ReceiptMismatch.failure).toMatchObject({
          message: 'Study source manifest differs from its independently pinned receipt',
        })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 60_000)

test('multi-epoch matched study enforces shared-millisecond multi-cut ordering, truncated entry/exit arrival isolation and cross-epoch cost conservation', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const open0 = Date.parse(multiEpochTestCalendar.sessions[0]!.openAt)
      const close4 = Date.parse(multiEpochTestCalendar.sessions[4]!.closeAt)
      const at0 = Date.parse('2026-09-04T14:00:00.000Z')

      // 1. Shared millisecond inside ONE epoch: two native cuts at the exact same millisecond with distinct projection sequences,
      //    a post-cut arrival in that same millisecond, and zero routing latency.
      const sharedMsEpoch = yield* exportOriginalEpochFixture({
        directory,
        label: 'shared-ms-epoch',
        consumerEpoch: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        offsetShift: 1_000n,
        cycleBindingPrefix: 'd1',
        observedAts: ['2026-09-04T14:00:00.000Z', '2026-09-04T14:00:00.000Z'],
        coverageStartMs: open0,
        coverageEndMs: close4,
        postEntryPriceMultiplier: 1.002,
        decidedAfterMs: 0,
        jevSelectedSymbol: 'AAPL',
      })
      const zeroLatencyAssumptions = { ...multiEpochAssumptions, latencyMs: 0 }
      const zeroLatencyReg = {
        ...makeMultiEpochRegistration(),
        latencyMs: 0,
        executionAssumptionsHash: Result.getOrThrow(canonicalHashV1Result(zeroLatencyAssumptions)),
      }
      const sharedMsReport = yield* runMatchedEntryStudyMultiEpoch(
        {
          schemaVersion: 'bayn.matched-entry-input.v3',
          timings: sharedMsEpoch.produced.map((entry) => ({ batchId: entry.batchPlan.batchId, witness: null })),
          witnesses: [],
          study: {
            schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1',
            runId: 'e'.repeat(64),
            sources: [sharedMsEpoch.source],
            assumptions: zeroLatencyAssumptions,
            batches: sharedMsEpoch.produced.map(({ observation, batchPlan, batchResult }) => ({
              observation,
              batchPlan,
              batchResult,
            })),
          },
          inventory: multiEpochTestDates.map((sessionDate) => ({
            sessionDate,
            entryBatchIds:
              sessionDate === '2026-09-04' ? sharedMsEpoch.produced.map((entry) => entry.batchPlan.batchId) : [],
            evidenceHash: null,
          })),
          costs: sharedMsEpoch.produced.map((entry) => ({
            batchId: entry.batchPlan.batchId,
            inference: null,
            sharedOperating: null,
          })),
        },
        zeroLatencyReg,
        [sharedMsEpoch.binding],
      )
      expect(sharedMsReport.originalCuts).toHaveLength(2)
      expect(sharedMsReport.originalCuts[0]!.projectionSequence).toBeLessThan(
        sharedMsReport.originalCuts[1]!.projectionSequence,
      )
      expect(sharedMsReport.pairs.every((pair) => pair.jev?.status === 'RESOLVED')).toBeTrue()

      // 2. Truncated responsible epochs ending before EntryArrival and before ExitArrival never borrow a broader epoch's quotes.
      const broaderHealthy = yield* exportOriginalEpochFixture({
        directory,
        label: 'trunc-broader-healthy',
        consumerEpoch: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        offsetShift: 2_000n,
        cycleBindingPrefix: 'd2',
        includeZeroBatches: true,
        coverageStartMs: open0,
        coverageEndMs: close4,
      })
      const truncEntryArr = yield* exportOriginalEpochFixture({
        directory,
        label: 'trunc-entry-arrival',
        consumerEpoch: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
        offsetShift: 3_000n,
        cycleBindingPrefix: 'd3',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageStartMs: open0,
        coverageEndMs: at0 + 1_050, // after completedAt (+1000), before EntryArrival (+1100)
        jevSelectedSymbol: 'AAPL',
      })
      const truncExitArr = yield* exportOriginalEpochFixture({
        directory,
        label: 'trunc-exit-arrival',
        consumerEpoch: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
        offsetShift: 4_000n,
        cycleBindingPrefix: 'd4',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageStartMs: open0,
        coverageEndMs: at0 + 11_150, // after stop Poll (+11100), before ExitArrival (+11200)
        postEntryPriceMultiplier: 0.99,
        jevSelectedSymbol: 'AAPL',
        quoteStepMs: 1_000,
      })
      for (const [label, truncEpoch] of [
        ['entry-arrival', truncEntryArr],
        ['exit-arrival', truncExitArr],
      ] as const) {
        const b = truncEpoch.produced[0]!
        const truncReport = yield* runMatchedEntryStudyMultiEpoch(
          {
            schemaVersion: 'bayn.matched-entry-input.v3',
            timings: [{ batchId: b.batchPlan.batchId, witness: null }],
            witnesses: [],
            study: {
              schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1',
              runId: 'e'.repeat(64),
              sources: [truncEpoch.source, broaderHealthy.source],
              assumptions: multiEpochAssumptions,
              batches: [{ observation: b.observation, batchPlan: b.batchPlan, batchResult: b.batchResult }],
            },
            inventory: multiEpochTestDates.map((sessionDate) => ({
              sessionDate,
              entryBatchIds: sessionDate === '2026-09-04' ? [b.batchPlan.batchId] : [],
              evidenceHash: null,
            })),
            costs: [{ batchId: b.batchPlan.batchId, inference: null, sharedOperating: null }],
          },
          makeMultiEpochRegistration(),
          [truncEpoch.binding, broaderHealthy.binding],
        )
        expect(
          truncReport.summary.completenessProblems.some((p) => p.startsWith('source-does-not-cover-session:')),
          label,
        ).toBeFalse()
        expect(truncReport.pairs[0]?.jev?.status, label).toBe('UNRESOLVED')
        expect(truncReport.pairs[0]?.jev?.netExecutionPnlMicros, label).toBeNull()
        expect(truncReport.summary.completion, label).toBe('INCOMPLETE')
      }

      // 3. Cross-epoch same-session cost conservation and direct library artifact aliasing checks.
      const sameSessA = yield* exportOriginalEpochFixture({
        directory,
        label: 'cost-same-sess-a',
        consumerEpoch: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
        offsetShift: 5_000n,
        cycleBindingPrefix: 'd5',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageStartMs: open0,
        coverageEndMs: close4,
        postEntryPriceMultiplier: 1.012,
        jevSelectedSymbol: 'AAPL',
      })
      const sameSessB = yield* exportOriginalEpochFixture({
        directory,
        label: 'cost-same-sess-b',
        consumerEpoch: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd6',
        offsetShift: 6_000n,
        cycleBindingPrefix: 'd6',
        baseObservedAt: '2026-09-04T14:00:00.000Z',
        coverageStartMs: open0,
        coverageEndMs: close4,
        postEntryPriceMultiplier: 0.99,
        jevSelectedSymbol: 'AAPL',
      })
      const producedPair = [sameSessA.produced[0]!, sameSessB.produced[0]!] as const
      const accountId = producedPair[0].observation.portfolio.brokerState.account.accountId
      const accountBindingHash = Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId }),
      )
      const regDev = makeMultiEpochRegistration('a'.repeat(40), MatchedDataRole.Development)
      const protocolHash = Result.getOrThrow(
        makeStrategyProtocolHashResult({
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash: regDev.protocolHash,
          parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
        }),
      )
      const baseWitnesses: { path: string; sha256: string }[] = []
      const inventory: {
        sessionDate: (typeof multiEpochTestDates)[number]
        entryBatchIds: string[]
        evidenceHash: string
      }[] = []
      for (const sessionDate of multiEpochTestDates) {
        const sessionBatches = sessionDate === '2026-09-04' ? [...producedPair] : []
        const batchRows = sessionBatches
          .map((entry) => ({
            batchId: entry.batchPlan.batchId,
            cycleId: entry.batchPlan.cycleId,
            observationHash: entry.batchPlan.observationHash,
            purpose: JevPurpose.Entry,
            resultHash: entry.batchResult.resultHash,
          }))
          .sort((a, b) => a.batchId.localeCompare(b.batchId))
        const cycles = [
          ...sessionBatches.map((entry) => ({
            cycleId: entry.batchPlan.cycleId,
            protocolHash,
            state: CycleState.Completed,
            decisionHash: null,
          })),
          { cycleId: '0'.repeat(64), protocolHash, state: CycleState.Blocked, decisionHash: null },
        ].sort((a, b) => a.cycleId.localeCompare(b.cycleId))
        const receiptMaterial = {
          schemaVersion: 'bayn.jev-study-export.v1',
          accountBindingHash,
          sessionDate,
          asOf: '2026-09-12T00:00:00.000Z',
          cycleCount: cycles.length,
          batchCount: batchRows.length,
          entryBatchCount: batchRows.length,
          managementBatchCount: 0,
          pendingResultCount: 0,
          sourceCoverage: 'RECORDED_OBSERVATIONS_ONLY',
          qualification: 'UNQUALIFIED',
          controllerCoverage: 'UNKNOWN',
          bytes: 1000,
          dataSha256: sha256(`cross-epoch-inv-${sessionDate}`),
        }
        const invText = JSON.stringify({
          schemaVersion: 'bayn.jev-study-inventory.v1',
          receipt: { ...receiptMaterial, receiptHash: Result.getOrThrow(canonicalHashV1Result(receiptMaterial)) },
          cycles,
          batches: batchRows,
        })
        const invHash = sha256(invText)
        const invPath = `${directory}/cross-inv-${sessionDate}.json`
        yield* fs.writeFileString(invPath, invText)
        baseWitnesses.push({ path: invPath, sha256: invHash })
        inventory.push({ sessionDate, entryBatchIds: batchRows.map((row) => row.batchId), evidenceHash: invHash })
      }
      const baynSources = makeBaynCostSourceFixtures('2026-09-04', accountId)
      // completePositiveSharedOperatingReport has INFERENCE=5000, SHARED_OPERATING=6000 (Data 2000 + Infra 3000 + Research 1000)
      const costSrcText = JSON.stringify(baynSources.completePositiveSharedOperatingReport)
      const costSrcHash = sha256(costSrcText)
      const costSrcPath = `${directory}/cross-cost-source.json`
      yield* fs.writeFileString(costSrcPath, costSrcText)
      baseWitnesses.push({ path: costSrcPath, sha256: costSrcHash })

      const runCrossEpochCostCase = (
        label: string,
        allocs: readonly [
          { readonly inf: string; readonly op: string; readonly sourceText?: string },
          { readonly inf: string; readonly op: string; readonly sourceText?: string },
        ],
      ) =>
        Effect.gen(function* () {
          const witnesses = [...baseWitnesses]
          const costs: {
            batchId: string
            inference: { costMicros: string; evidenceHash: string; unresolvedCount: number }
            sharedOperating: { costMicros: string; evidenceHash: string; unresolvedCount: number }
          }[] = []
          for (const [index, entry] of producedPair.entries()) {
            const alloc = allocs[index]!
            let srcHash = costSrcHash
            if (alloc.sourceText !== undefined) {
              srcHash = sha256(alloc.sourceText)
              const srcPath = `${directory}/cross-src-${label}-${index}.json`
              yield* fs.writeFileString(srcPath, alloc.sourceText)
              witnesses.push({ path: srcPath, sha256: srcHash })
            }
            const infText = JSON.stringify({
              schemaVersion: 'bayn.matched-entry-cost-witness.v1',
              batchId: entry.batchPlan.batchId,
              sessionDate: '2026-09-04',
              kind: 'INFERENCE',
              costMicros: alloc.inf,
              unresolvedCount: 0,
              sourceEvidenceHash: srcHash,
            })
            const opText = JSON.stringify({
              schemaVersion: 'bayn.matched-entry-cost-witness.v1',
              batchId: entry.batchPlan.batchId,
              sessionDate: '2026-09-04',
              kind: 'SHARED_OPERATING',
              costMicros: alloc.op,
              unresolvedCount: 0,
              sourceEvidenceHash: srcHash,
            })
            const infHash = sha256(infText)
            const opHash = sha256(opText)
            const infPath = `${directory}/cross-inf-${label}-${index}.json`
            const opPath = `${directory}/cross-op-${label}-${index}.json`
            yield* fs.writeFileString(infPath, infText)
            yield* fs.writeFileString(opPath, opText)
            witnesses.push({ path: infPath, sha256: infHash }, { path: opPath, sha256: opHash })
            costs.push({
              batchId: entry.batchPlan.batchId,
              inference: { costMicros: alloc.inf, evidenceHash: infHash, unresolvedCount: 0 },
              sharedOperating: { costMicros: alloc.op, evidenceHash: opHash, unresolvedCount: 0 },
            })
          }
          return yield* runMatchedEntryStudyMultiEpoch(
            {
              schemaVersion: 'bayn.matched-entry-input.v3',
              timings: producedPair.map((entry) => ({ batchId: entry.batchPlan.batchId, witness: null })),
              witnesses,
              study: {
                schemaVersion: 'bayn.jev-matched-multi-epoch-study.v1',
                runId: 'e'.repeat(64),
                sources: [sameSessA.source, sameSessB.source],
                assumptions: multiEpochAssumptions,
                batches: producedPair.map(({ observation, batchPlan, batchResult }) => ({
                  observation,
                  batchPlan,
                  batchResult,
                })),
              },
              inventory,
              costs,
            },
            regDev,
            [sameSessA.binding, sameSessB.binding],
          ).pipe(Effect.result)
        })

      // Exact split across both overlapping epochs conserves session totals (2000+3000=5000 inf, 2500+3500=6000 op)
      const conserved = yield* runCrossEpochCostCase('conserved', [
        { inf: '2000', op: '2500' },
        { inf: '3000', op: '3500' },
      ])
      expect(Result.isSuccess(conserved)).toBeTrue()
      // Under-allocation across the two overlapping epochs fails closed
      const underAllocated = yield* runCrossEpochCostCase('under', [
        { inf: '2000', op: '2500' },
        { inf: '2999', op: '3500' },
      ])
      expect(Result.isFailure(underAllocated)).toBeTrue()
      if (Result.isFailure(underAllocated))
        expect(underAllocated.failure).toMatchObject({
          message: 'Complete cost allocations do not conserve the reconciled cost source total',
        })
      // Over-allocation across the two overlapping epochs fails closed
      const overAllocated = yield* runCrossEpochCostCase('over', [
        { inf: '2000', op: '2500' },
        { inf: '3001', op: '3500' },
      ])
      expect(Result.isFailure(overAllocated)).toBeTrue()
      if (Result.isFailure(overAllocated))
        expect(overAllocated.failure).toMatchObject({
          message: 'Allocated costs exceed the reconciled cost source total',
        })
      // Direct library cost-source aliasing of export-manifest.json and interval-receipt.json fails closed
      for (const artifactName of ['export-manifest.json', 'interval-receipt.json'] as const) {
        const aliased = yield* runCrossEpochCostCase(`alias-${artifactName}`, [
          { inf: '0', op: '0', sourceText: yield* fs.readFileString(`${sameSessA.dir}/${artifactName}`) },
          { inf: '0', op: '0' },
        ])
        expect(Result.isFailure(aliased), artifactName).toBeTrue()
        if (Result.isFailure(aliased))
          expect(aliased.failure, artifactName).toMatchObject({
            message: 'Cost source witness cannot alias another study witness or allocation receipt',
          })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
}, 60_000)

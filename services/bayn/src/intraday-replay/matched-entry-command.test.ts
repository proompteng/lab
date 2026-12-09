import { replayTestInstruments } from '../testing/replay-instruments'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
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
import { matchedEntryDefinition, MatchedDataRole, runMatchedEntryStudy } from './matched-entry-study'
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
import { defaultJevProtocolDocument, jevBehaviorHash } from '../jev/protocol'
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

const fixture = (transientStopAfterMs?: number, partialExitAfterMs?: number, maximumHoldingMinutes = 15) => {
  const base = nativeJevFixture(JevPurpose.Entry, undefined, 'jev-native-test', {
    ...defaultJevProtocolDocument,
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
  for (let t = at + 100; t < at + 16 * 60_000; t += 5000) {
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
  const report = await Effect.runPromise(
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
      return yield* runMatchedEntryStudy(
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
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  expect(report.originalCuts).toEqual([
    {
      batchId: batchPlan.batchId,
      consumerSequence: boundary,
      projectionSequence: snapshot.manifest.streaming.sequence,
    },
  ])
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
      expect(report.schemaVersion).toBe('bayn.matched-entry-study.v11')
      expect(report.originalCuts).toEqual([])
      expect(report.summary.completenessProblems).toContain(
        `original-native-cut-not-observed:${report.pairs[0]?.batchId}`,
      )
      expect(report.pairs).toHaveLength(1)
      expect(report.pairs[0]?.jev?.fills[0]?.symbol).toBe(report.pairs[0]?.delayedMomentum?.fills[0]?.symbol)
      expect(report.pairs[0]?.jev?.fills[0]?.observedAt).toBe(report.pairs[0]?.delayedMomentum?.fills[0]?.observedAt)
      expect(report.pairs[0]?.jev?.status).toBe('RESOLVED')
      expect(report.pairs[0]?.jev?.episodes[0]?.exitedAtMs).toBe(
        Date.parse(report.observations[0]?.decidedAt ?? '') + 100 + 15 * 60_000 + 100,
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
      const oldDefinitionHash = Result.getOrThrow(
        canonicalHashV1Result({
          ...matchedEntryDefinition,
          schemaVersion: 'bayn.matched-entry-definition.v10',
          costs:
            'Every batch pays its witnessed entry-inference cost on JEV including abstentions. Shared allocated operating cost is charged equally per opportunity. Stress adds ten bps per filled leg.',
        }),
      )
      const oldRegistration = { ...data.registration, definitionHash: oldDefinitionHash }
      const oldResult = yield* runMatchedEntryStudy(data.input, oldRegistration, arrivals, data.receipt).pipe(
        Effect.result,
      )
      expect(Result.isFailure(oldResult)).toBeTrue()
      if (Result.isFailure(oldResult))
        expect(oldResult.failure).toMatchObject({ message: 'Frozen definition or routing assumptions differ' })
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
}, 90_000)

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
}, 90_000)

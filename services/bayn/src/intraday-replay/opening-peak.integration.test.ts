import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, FileSystem, Layer, Redacted, Result, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../broker/identity'
import { DecisionEvidenceMismatch } from '../cycle/store/model'
import { makeCycleQueries, type ReplayCycleOpeningPeak } from '../cycle/store/queries'
import { postgresWallClock } from '../db/clock'
import { ExecutionCycleClosureStoreLive } from '../db/execution-cycle-closure-postgres'
import { PersistedCapitalGrantStoreLive } from '../db/persisted-capital-grant'
import { PostgresClientLive } from '../db/postgres-client'
import { BlockedCycleIntentStoreLive } from '../execution/intents/blocked-cycle-postgres'
import { intentPlanSchemaVersion } from '../execution/contracts'
import { makeExecutionIntentFromDecodedPlan } from '../execution/intents/domain'
import { IntentStoreLive } from '../execution/intents/postgres'
import { MutationStoreLive } from '../execution/mutations/program'
import { makeExecutionRiskPolicy, resolveExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFenceLive } from '../execution/writer-fence'
import { canonicalHashV1Result, sha256 } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import { JevClient } from '../jev/client'
import { jevModel, prepareJevRequest } from '../jev/contract'
import { chartProviderFixture, entryProviderFixture } from '../jev/entry-inference.test-support'
import { jevInstructions } from '../jev/instructions'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { nativeJevInference } from '../jev/native.test-support'
import { Journal, type JournalService } from '../ledger'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { arrivalPosition, compareArrivalPositions } from '../market-data/streaming/historical'
import { kafkaCaptureDisposition } from '../market-data/streaming/kafka'
import { emptyStreamingProjection, incorporateMarketRecord, observedQuoteAt } from '../market-data/streaming/projection'
import { captureKafkaTransport } from '../market-data/streaming/transport-evidence'
import { OperationDeadlineClock } from '../operation-timeout'
import { evaluate as evaluateRisk } from '../risk'
import {
  decodeExecutionDecisionDocument,
  executionDecisionPlannerInput,
  executionRiskState,
  makeExecutionDecisionDocument,
  type ExecutionDecisionDocument,
} from '../shadow-decision-contract'
import { loadSharedJevProtocol } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from '../system-assessment/strategy-binding'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { historicalRawArrivals } from '../testing/historical-streaming-fixture'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { replayTestInstruments } from '../testing/replay-instruments'
import { retainReplayArrivals } from '../testing/retained-replay-fixture'
import { config as baseConfig } from '../testing/runtime-fixtures'
import { nativeSimulationFixture } from '../testing/simulated-streaming-fixture'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { BacktestIssue, prepareBacktest, runBacktest } from './backtest'
import { makeReplayExecutionRuntime } from './runtime'
import { makeReplayBroker, ReplayBrokerFailure } from './broker'
import { makeSimulatedExecutionClock, type SimulatedExecutionClock } from './clock'
import { BrokerAccess, noCapitalAuthority } from '../execution/authority'
import { makeJevStrategyRuntime } from '../strategy'
import { readEquityExecutionTape } from './equity-execution-tape'
import { equityExecutionTapeFixture } from './equity-execution-tape.test-support'
import { nativeReplayPolicyIdentity } from './native-policy'
import { validateBacktestSourceReceipt } from './source'
import { resetPublicSchema } from '../testing/postgres-schema.test-support'

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test

const makeInMemoryJournal = (): JournalService => {
  const postedTransfers = new Set<bigint>()
  return {
    post: (plan) =>
      Effect.sync(() => {
        for (const transfer of plan.transfers) postedTransfers.add(transfer.id)
      }),
    verifyAccount: (_accountId, plans) =>
      Effect.succeed(plans.every((plan) => plan.transfers.every((transfer) => postedTransfers.has(transfer.id)))),
    journalAndReconcile: () => Effect.die('Unexpected simulation journal call in native replay test'),
    check: Effect.void,
    checkRun: () => Effect.void,
  }
}

const withSchemaValidPeakEquity = (
  document: ExecutionDecisionDocument,
  peakEquityMicros: string,
  protocolUniverse: readonly string[],
): ExecutionDecisionDocument => {
  const riskContext = document.bindings.riskContext
  if (riskContext === undefined) throw new Error('Expected bound riskContext on execution decision')
  const policy = Result.getOrThrow(
    resolveExecutionRiskPolicy(
      document.bindings.accountId,
      protocolUniverse,
      BrokerEnvironment.Sandbox,
      document.bindings.policyHash,
    ),
  )
  const { contentHash: _contentHash, ...material } = document
  return Result.getOrThrow(
    makeExecutionDecisionDocument({
      ...material,
      bindings: {
        ...material.bindings,
        riskContext: { ...riskContext, peakEquityMicros },
      },
      deltaRisk: material.deltaRisk.map((risk, index) => {
        if (risk.facts === undefined) return risk
        const target = material.targetPlan.intentTargets[index]
        if (target === undefined) throw new Error('Expected target matching deltaRisk entry')
        const intent = Result.getOrThrow(
          makeExecutionIntentFromDecodedPlan(
            {
              schemaVersion: intentPlanSchemaVersion,
              ...target,
              notionalLimitMicros: risk.notionalLimitMicros,
              limitPriceMicros: risk.limitPriceMicros,
              ...(risk.protection === undefined ? {} : { protection: risk.protection }),
              ...(document.replanGenerationHash === undefined
                ? {}
                : { replanGenerationHash: document.replanGenerationHash }),
            },
            document.bindings.authorityGenerationHash,
          ),
        )
        const entry = executionRiskState(risk.facts.state, executionDecisionPlannerInput(document))
        if (entry === undefined) throw new Error('Missing risk orders')
        const state = { ...entry, peakEquityMicros }
        const evaluation = Result.getOrThrow(
          evaluateRisk({
            intent,
            state,
            policy,
            ...(risk.facts.proposedPositions === undefined ? {} : { proposedPositions: risk.facts.proposedPositions }),
          }),
        )
        return {
          ...risk,
          facts: { ...risk.facts, state },
          evaluation,
        }
      }),
    }),
  )
}

const withBoundPeakEquity = (
  document: ExecutionDecisionDocument,
  peakEquityMicros: string,
): ExecutionDecisionDocument => {
  const riskContext = document.bindings.riskContext
  if (riskContext === undefined) throw new Error('Expected bound riskContext on execution decision')
  return {
    ...document,
    bindings: {
      ...document.bindings,
      riskContext: { ...riskContext, peakEquityMicros },
    },
  }
}

const buildTwoCycleInheritedDrawdownFixture = () => {
  const protocol = Result.getOrThrow(loadSharedJevProtocol())
  const simulation = nativeSimulationFixture(undefined, undefined, undefined, true)
  const openMs = Date.parse('2026-09-04T14:00:00.000Z')
  const closeMs = Date.parse('2026-09-04T14:40:00.000Z')
  const initialAtMs = Date.parse(simulation.query.observedAt)
  const reentryAtMs = initialAtMs + 240_100
  const observations = [
    { at: initialAtMs + 1, fullWindow: false, offset: 1_000n, returns: { AAPL: 0.02, AMZN: 0.01 } },
    { at: initialAtMs + 10_000, fullWindow: false, offset: 10_000n, returns: { AAPL: 0.12, AMZN: 0.01 } },
    { at: reentryAtMs, fullWindow: true, offset: 30_000n, returns: { AAPL: 0.02, AMZN: 0.01 } },
    { at: reentryAtMs + 1, fullWindow: false, offset: 40_000n, returns: { AAPL: 0.02, AMZN: 0.01 } },
    {
      at: reentryAtMs + 15_000,
      fullWindow: false,
      offset: 60_000n,
      returns: { AAPL: 0.12, AMZN: 0.12, GOOGL: 0.12 },
    },
  ] as const
  const lifecycleArrivals = observations.flatMap(({ at, fullWindow, offset, returns }) => {
    const windowEnd = Math.floor(at / 60_000) * 60_000
    const query = {
      ...simulation.query,
      symbols: [...equityMarketProfile.candidateSymbols, 'SPY'].sort(),
      candidateSymbols: equityMarketProfile.candidateSymbols,
      rangeStartAt: utcInstantFromEpochMillis(windowEnd - (fullWindow ? 30 : 1) * 60_000),
      rangeEndAt: utcInstantFromEpochMillis(windowEnd),
      observedAt: utcInstantFromEpochMillis(at),
      ...(fullWindow ? {} : { purpose: IntradaySnapshotPurpose.EntryPricing }),
    }
    const original = makeIntradayMomentumTestSnapshot(protocol, { ...query, archiveWatermarks: [] }, returns, 100, {
      AAPL: 500,
      AMZN: 500,
      GOOGL: 500,
    })
    const shiftOffset = <A extends { readonly sourceOffset: string }>(row: A): A => ({
      ...row,
      sourceOffset: String(BigInt(row.sourceOffset) + offset),
    })
    const raw = {
      ...original,
      bars: original.bars.map((bar) =>
        shiftOffset(
          bar.eventAt === original.bars[0]?.eventAt && bar.symbol !== 'SPY'
            ? {
                ...bar,
                high: Math.max(bar.high, bar.open * (bar.symbol === 'AAPL' ? 1.067 : 1.045)),
                low: Math.min(bar.low, bar.open * 0.99),
              }
            : bar,
        ),
      ),
      quotes: original.quotes.map((row) => ({
        ...shiftOffset(row),
        askSize: at <= initialAtMs + 200 || (at >= reentryAtMs && at <= reentryAtMs + 200) ? 500 : 0,
      })),
      trades: original.trades.map(shiftOffset),
    }
    const arrivals = historicalRawArrivals(raw, at)
    if (fullWindow) {
      const { cut } = streamingFixtureFromRaw(raw, query)
      arrivals.push(
        ...[...cut.projection.features.values()].flat().map((feature) => ({
          availableAtMs: at,
          record: {
            topic: feature.topic,
            partition: feature.partition,
            offset: String(BigInt(feature.offset) + offset),
            value: JSON.stringify(feature.value),
          },
        })),
      )
    }
    return arrivals
  })
  const baseArrivals = [...simulation.input.arrivals.events, ...lifecycleArrivals]
    .map((event) =>
      event.record.topic === simulation.cursor.marketSources[0].topics.features
        ? { ...event, record: { ...event.record, partition: 0 } }
        : event,
    )
    .toSorted((left, right) => compareArrivalPositions(arrivalPosition(left), arrivalPosition(right)))
  const retained = retainReplayArrivals(baseArrivals, simulation.cursor.marketSources, simulation.source.deliveryModel)
  const consumerEpoch = 'SYNTHETIC-opening-peak-regression'
  const captureId = sha256(consumerEpoch)
  let projection = emptyStreamingProjection(consumerEpoch)
  const originalRecords = retained.events.map((arrival, index) => {
    const before = projection
    projection = incorporateMarketRecord(
      projection,
      arrival.record,
      retained.manifest.marketSources[0],
      arrival.availableAtMs,
    )
    const raw = Buffer.from(arrival.record.value)
    return {
      schemaVersion: 'bayn.original-market-arrival.v2' as const,
      availableAtMs: arrival.availableAtMs,
      record: arrival.record,
      originalTransport: captureKafkaTransport(undefined),
      rawValueBase64: raw.toString('base64'),
      receipt: {
        captureId,
        consumerEpoch,
        sequence: index + 1,
        consumerSequence: index + 1,
        projectionSequence: projection.sequence,
        disposition: kafkaCaptureDisposition(before, projection),
        tombstone: false,
        rawValueSha256: sha256(raw),
        rawByteLength: raw.byteLength,
      },
    }
  })
  const arrivalsBytes = gzipSync(originalRecords.map((record) => JSON.stringify(record)).join('\n') + '\n')
  const source = {
    ...retained.manifest,
    transport: 'original-capture' as const,
    dataSha256: sha256(arrivalsBytes),
    recordCount: originalRecords.length,
    coverageStartMs: Math.min(openMs - 60_000, retained.manifest.coverageStartMs),
    coverageEndMs: Math.max(closeMs, retained.manifest.coverageEndMs),
    nativeVisiblePartitions: retained.manifest.positions.map(({ topic, partition }) => ({ topic, partition })),
    deliveryModel: {
      schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
      description: 'Synthetic original-capture fixture for inherited opening peak replay',
      tieBreak: 'availability-receipt-sequence' as const,
      captureId,
      consumerEpoch,
      exportManifestHash: '2'.repeat(64),
      intervalReceiptHash: '3'.repeat(64),
      finalConsumerSequence: originalRecords.length,
    },
  }
  const receiptText = JSON.stringify({
    schemaVersion: 'bayn.original-capture-replay-receipt.v2',
    recordedAt: new Date(source.coverageEndMs).toISOString(),
    origin: source.origin,
    coverageStartMs: source.coverageStartMs,
    coverageEndMs: source.coverageEndMs,
    marketSources: source.marketSources,
    positions: source.positions,
    nativeVisiblePartitions: source.nativeVisiblePartitions,
    deliveryModel: source.deliveryModel,
    sourceDataSha256: source.dataSha256,
  })
  const receipt = Result.getOrThrow(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
  const fixtureQuotes = new Map(simulation.snapshot.quotes.map((quote) => [quote.symbol, quote]))
  const tapeTimes = [
    { atMs: initialAtMs, scale: 1 },
    { atMs: initialAtMs + 10_000, scale: 1.12 },
    { atMs: reentryAtMs, scale: 1 },
    { atMs: reentryAtMs + 15_000, scale: 1.12 },
  ] as const
  const tapeFixture = equityExecutionTapeFixture(
    { startAt: new Date(openMs).toISOString(), endAt: new Date(closeMs).toISOString() },
    tapeTimes.flatMap(({ atMs, scale }) =>
      equityMarketProfile.universe.map((symbol) => {
        const quote = fixtureQuotes.get(symbol)
        const price = quote === undefined ? 0 : quote.bidPrice * (symbol === 'SPY' ? 1 : scale)
        return {
          kind: 'quote' as const,
          symbol,
          at: new Date(atMs).toISOString(),
          bid: price,
          ask: price,
          bidSize: 500,
          askSize: 500,
        }
      }),
    ),
  )
  return { protocol, openMs, closeMs, arrivalsBytes, source, receipt, tapeFixture }
}

postgresTest(
  'inherited-drawdown native replay binds entries below opening peak, tracks peak crossing, and preserves strict live admission',
  async () => {
    if (baynTestPostgresUrl === undefined) throw new Error('Missing isolated replay database')
    const url = new URL(baynTestPostgresUrl)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Opening-peak replay regression requires an isolated local _test database')

    const { protocol, openMs, closeMs, arrivalsBytes, source, receipt, tapeFixture } =
      buildTwoCycleInheritedDrawdownFixture()
    const openingCashMicros = '92909030000'
    const inheritedPeakEquityMicros = '93200000000'
    const historicalAccountId = 'historical-paper-account'
    const historicalPolicy = {
      ...Result.getOrThrow(makeExecutionRiskPolicy(historicalAccountId, protocol.universe, BrokerEnvironment.Sandbox)),
      schemaVersion: 'bayn.execution-risk-policy.v5' as const,
      maxDailyTradedNotionalMicros: null,
      maxGrossExposureMicros: '100000000000',
    }
    const policy = JevResearchPolicy.Incumbent
    const strategyIdentity = Result.getOrThrow(nativeReplayPolicyIdentity(policy, protocol))
    const { verification: _verification, ...rootBuild } = baseConfig.build
    const prepared = Result.getOrThrow(
      prepareBacktest(
        {
          schemaVersion: 'bayn.backtest.v13',
          alphaBaselinePreparations: [],
          regularSessionReporting: true,
          strategyBinding: Result.getOrThrow(
            makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
          ),
          policy,
          latencyStress: null,
          jevInstructionsHash: Result.getOrThrow(canonicalHashV1Result(jevInstructions)),
          replicate: `opening-peak-${randomUUID()}`,
          inference: {
            mode: 'measured-providers',
            maximumCalls: 1000,
            models: { jev: jevModel },
            inputDefinition: 'bayn.jev-entry-state.v24',
            costs: replayRateCardFixture({
              jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
              chart: {
                inputMicrosPerMillionTokens: '100000',
                outputMicrosPerMillionTokens: '0',
                cachedInputMicrosPerMillionTokens: '10000',
                cacheWriteInputMicrosPerMillionTokens: '125000',
              },
            }),
          },
          allocatedDataCostPerSessionMicros: '0',
          interval: { startAt: new Date(openMs).toISOString(), endAt: new Date(closeMs).toISOString() },
          equityExecutionTape: tapeFixture.reference,
          source,
          openingCashMicros,
          retainedOpeningRisk: {
            accountId: historicalAccountId,
            policyHash: Result.getOrThrow(canonicalHashV1Result(historicalPolicy)),
            evidenceSha256: 'e'.repeat(64),
            observedAt: '2026-09-04T13:59:59.999Z',
            dayStartEquityMicros: openingCashMicros,
            peakEquityMicros: inheritedPeakEquityMicros,
            dailyTradedNotionalMicros: '0',
          },
          fractionalTrading: false,
          calendar: [
            { session_open: '1000', session_close: '1040', date: '2026-09-04', open: '10:00', close: '10:40' },
            { session_open: '0930', session_close: '1600', date: '2026-09-08', open: '09:30', close: '16:00' },
          ],
          assets: equityMarketProfile.universe.map((symbol, index) => ({
            id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`,
            symbol,
            class: 'us_equity',
            exchange: 'NASDAQ',
            status: 'active',
            tradable: true,
            fractionable: true,
          })),
          assetObservationAt: '2026-09-04T13:59:00.000Z',
          assetObservationPolicy: 'retained-as-of-session',
          build: {
            ...rootBuild,
            strategyBehaviorHash: strategyIdentity.strategy.behaviorHash,
            strategyParameterHash: strategyIdentity.strategy.parameterHash,
          },
          assumptions: {
            instruments: replayTestInstruments,
            latencyMs: 100,
            slippageBps: 0,
            availableLiquidityPpm: 1000000,
            feeMultiplierPpm: 1000000,
          },
          cadence: {
            pollIntervalMs: 30000,
            reconciliationIntervalMs: 30000,
            reconciliationPassTimeoutMs: 30000,
            reconciliationStaleThresholdMs: 120000,
          },
        },
        receipt,
      ),
    )

    const tape = await Effect.runPromise(
      readEquityExecutionTape(Stream.make(tapeFixture.bytes), tapeFixture.reference, {
        universeId: equityMarketProfile.universeId,
        universeSymbolHash: equityMarketProfile.universeSymbolHash,
        symbols: equityMarketProfile.universe,
      }),
    )
    const databases = {
      operationTimeoutMs: 30000,
      postgres: { url: Redacted.make(baynTestPostgresUrl), tls: false, caPath: '/unused' },
      tigerBeetle: { clusterId: 20912n, ledger: 70912, replicaAddresses: ['127.0.0.1:1'] },
    }
    const base = Layer.mergeAll(WriterFenceLive, Layer.succeed(Journal, makeInMemoryJournal())).pipe(
      Layer.provideMerge(PostgresClientLive(databases)),
    )
    const stores = Layer.mergeAll(
      IntentStoreLive,
      BlockedCycleIntentStoreLive,
      MutationStoreLive,
      ExecutionCycleClosureStoreLive,
      PersistedCapitalGrantStoreLive,
    ).pipe(Layer.provideMerge(base))

    const jevProvider = entryProviderFixture(
      {
        evaluate: (raw) =>
          Effect.gen(function* () {
            const started = yield* Clock.currentTimeMillis
            const { request } = Result.getOrThrow(prepareJevRequest(raw))
            const { symbol } = yield* Schema.decodeUnknownEffect(Schema.Struct({ symbol: Schema.String }))(
              request.state,
            ).pipe(Effect.orDie)
            const now = yield* Clock.currentTimeMillis
            return {
              ...nativeJevInference(
                raw,
                utcInstantFromEpochMillis(now),
                symbol === 'AAPL',
                symbol === 'AAPL' ? 0.9 : 0.1,
              ),
              startedAt: utcInstantFromEpochMillis(started),
            }
          }),
      },
      chartProviderFixture,
    )

    await Effect.runPromise(
      Effect.gen(function* () {
        const providerClock = yield* Clock.clockWith(Effect.succeed)
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const arrivalsPath = `${directory}/arrivals.ndjson.gz`
        yield* fs.writeFile(arrivalsPath, arrivalsBytes)
        const sql = yield* PgClient.PgClient
        yield* resetPublicSchema(sql)

        const report = yield* runBacktest(
          prepared,
          arrivalsPath,
          databases,
          () => Effect.void,
          () => Effect.void,
          { jev: jevProvider },
          tape,
        ).pipe(Effect.provide(TestClock.layer()), Effect.provideService(OperationDeadlineClock, providerClock))

        const authorityRows = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              maximum: Schema.String,
              effective: Schema.String,
              kill_state: Schema.String,
              reason: Schema.NullOr(Schema.String),
            }),
          ),
        )(yield* sql`SELECT maximum, effective, kill_state, reason FROM authority_state WHERE singleton`)
        expect(authorityRows).toEqual([{ maximum: 'PAPER', effective: 'PAPER', kill_state: 'CLEAR', reason: null }])
        expect(report.issues.filter((issue) => issue !== BacktestIssue.MissingDecisionData)).toEqual([])
        expect(report.brokerState.fills).toHaveLength(4)
        expect(report.brokerState.ledger.positions).toEqual([])
        expect(
          report.brokerState.orders.filter(
            ({ order }) => !['filled', 'canceled', 'expired', 'rejected'].includes(order.status),
          ),
        ).toEqual([])

        const decisionRows = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              document: Schema.Unknown,
              max_recorded_equity_micros: Schema.String,
            }),
          ),
        )(
          yield* sql`
            SELECT
              cycle_decision_document(d.document) AS document,
              (
                SELECT max(v.equity_micros)::text
                FROM valuations AS v
                JOIN reconciliations AS r
                  ON r.reconciliation_id = d.document #>> '{bindings,reconciliationId}'
                WHERE v.account_id = d.document #>> '{bindings,accountId}'
                  AND v.as_of <= r.reconciled_at
              ) AS max_recorded_equity_micros
            FROM autonomous_cycle_shadow_decisions AS d
            WHERE d.document ->> 'mode' = 'PAPER'
              AND d.document ->> 'dispatchable' = 'true'
            ORDER BY d.created_at ASC
          `,
        )
        expect(decisionRows.length).toBeGreaterThanOrEqual(2)

        const [firstRow, secondRow] = decisionRows
        if (firstRow === undefined || secondRow === undefined)
          throw new Error('Expected at least two persisted native entry decisions')
        const firstDecision = Result.getOrThrow(decodeExecutionDecisionDocument(firstRow.document))
        const secondDecision = Result.getOrThrow(decodeExecutionDecisionDocument(secondRow.document))

        // First persisted entry binds while recorded accounting equity is strictly below the inherited peak.
        expect(firstRow.max_recorded_equity_micros).toBe(openingCashMicros)
        expect(BigInt(firstRow.max_recorded_equity_micros)).toBeLessThan(BigInt(inheritedPeakEquityMicros))
        expect(firstDecision.bindings.riskContext?.peakEquityMicros).toBe(inheritedPeakEquityMicros)
        expect(firstDecision.deltaRisk[0]?.facts?.state.peakEquityMicros).toBe(inheritedPeakEquityMicros)

        // Second persisted entry binds after realized profit pushes observed accounting peak above the floor.
        expect(BigInt(secondRow.max_recorded_equity_micros)).toBeGreaterThan(BigInt(inheritedPeakEquityMicros))
        expect(secondDecision.bindings.riskContext?.peakEquityMicros).toBe(secondRow.max_recorded_equity_micros)
        expect(secondDecision.deltaRisk[0]?.facts?.state.peakEquityMicros).toBe(secondRow.max_recorded_equity_micros)
        expect(BigInt(report.peakEquityMicros)).toBeGreaterThan(BigInt(inheritedPeakEquityMicros))

        const admissions = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ decision_id: Schema.String })),
        )(yield* sql`SELECT DISTINCT decision_id FROM execution_decision_admissions`)
        const admittedIds = new Set(admissions.map((row) => row.decision_id))
        expect(admittedIds.has(firstDecision.contentHash)).toBe(true)
        expect(admittedIds.has(secondDecision.contentHash)).toBe(true)

        const sourceManifestHash = Result.getOrThrow(canonicalHashV1Result(source))
        const replayClock = yield* makeSimulatedExecutionClock(prepared.runId, sourceManifestHash, providerClock)
        const otherReplayClock = yield* makeSimulatedExecutionClock('f'.repeat(64), sourceManifestHash, providerClock)
        const replayOpeningPeak: ReplayCycleOpeningPeak = {
          clock: replayClock,
          openingPeakEquityMicros: inheritedPeakEquityMicros,
        }
        const replayQueries = makeCycleQueries(sql, replayOpeningPeak)

        // Configured replay store admits exact opening peak before crossing and exact observed peak after crossing.
        expect(yield* replayQueries.decisionEvidenceMismatch(firstDecision)).toBeNull()
        expect(yield* replayQueries.decisionEvidenceMismatch(secondDecision)).toBeNull()

        // Before crossing: reject un-inherited opening equity and arbitrary fabricated peaks (full schema-valid documents).
        for (const forgedPeak of [
          openingCashMicros,
          (BigInt(inheritedPeakEquityMicros) - 1n).toString(),
          (BigInt(inheritedPeakEquityMicros) + 1n).toString(),
        ]) {
          expect(
            yield* replayQueries.decisionEvidenceMismatch(
              withSchemaValidPeakEquity(firstDecision, forgedPeak, protocol.universe),
            ),
          ).toBe(DecisionEvidenceMismatch.RiskContext)
        }

        // After crossing: reject stale lower inherited peaks and arbitrary fabricated peaks.
        expect(
          yield* replayQueries.decisionEvidenceMismatch(
            withSchemaValidPeakEquity(
              secondDecision,
              (BigInt(secondRow.max_recorded_equity_micros) + 1n).toString(),
              protocol.universe,
            ),
          ),
        ).toBe(DecisionEvidenceMismatch.RiskContext)
        for (const staleLowerPeak of [
          openingCashMicros,
          inheritedPeakEquityMicros,
          (BigInt(secondRow.max_recorded_equity_micros) - 1n).toString(),
        ]) {
          expect(
            yield* replayQueries.decisionEvidenceMismatch(withBoundPeakEquity(secondDecision, staleLowerPeak)),
          ).toBe(DecisionEvidenceMismatch.RiskContext)
        }

        // Without an opening override, live/Paper, explicit wall clock, and plain replay clock reject peaks above MAX(valuations.equity_micros).
        for (const unconfigured of [
          makeCycleQueries(sql),
          makeCycleQueries(sql, postgresWallClock(sql)),
          makeCycleQueries(sql, replayClock),
        ]) {
          expect(yield* unconfigured.decisionEvidenceMismatch(firstDecision)).toBe(DecisionEvidenceMismatch.RiskContext)
          expect(yield* unconfigured.decisionEvidenceMismatch(secondDecision)).toBeNull()
        }

        // Explicit wall-clock, cross-account SQL clock, tampered clock, and untrusted replay overrides fail closed.
        for (const misconfigured of [
          makeCycleQueries(sql, {
            clock: postgresWallClock(sql) as unknown as SimulatedExecutionClock,
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            clock: { ...replayClock, now: postgresWallClock(sql).now } as unknown as SimulatedExecutionClock,
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            clock: { ...replayClock, now: sql`clock_timestamp()` },
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            clock: otherReplayClock,
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            clock: { ...replayClock, now: otherReplayClock.now },
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            clock: { ...replayClock, now: sql`'2026-09-04T14:00:00.000Z'::timestamptz` },
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          } as unknown as ReplayCycleOpeningPeak),
          makeCycleQueries(sql, {
            clock: { ...replayClock, sourceManifestHash: 'f'.repeat(64) },
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, {
            clock: { ...replayClock, accountId: 'paper-account-1' },
            openingPeakEquityMicros: inheritedPeakEquityMicros,
          }),
          makeCycleQueries(sql, { clock: replayClock, openingPeakEquityMicros: '0' }),
          makeCycleQueries(sql, { clock: replayClock, openingPeakEquityMicros: '-100' }),
          makeCycleQueries(sql, { clock: replayClock, openingPeakEquityMicros: 'not-a-number' }),
        ]) {
          expect(yield* misconfigured.decisionEvidenceMismatch(firstDecision)).toBe(
            DecisionEvidenceMismatch.RiskContext,
          )
          expect(yield* misconfigured.decisionEvidenceMismatch(secondDecision)).toBe(
            DecisionEvidenceMismatch.RiskContext,
          )
        }

        // Even with a trusted registered replay override, missing valuations at or before reconciliation fail closed.
        const missingValuationMismatch = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE valuations (LIKE public.valuations) ON COMMIT DROP`
            return yield* replayQueries.decisionEvidenceMismatch(firstDecision)
          }),
        )
        expect(missingValuationMismatch).toBe(DecisionEvidenceMismatch.RiskContext)

        // Direct replay runtime construction also rejects non-positive opening peak equity before creating stores.
        const simulation = nativeSimulationFixture()
        const broker = yield* makeReplayBroker({
          runId: prepared.runId,
          sourceManifestHash,
          openingCashMicros,
          protocol: { ...protocol, ...equityMarketProfile },
          assumptions: { latencyMs: 0, slippageBps: 0, availableLiquidityPpm: 1000000, feeMultiplierPpm: 1000000 },
          fractionalTrading: false,
          calendar: prepared.input.calendar,
          assets: prepared.assets,
          quoteAt: (symbol, atMs, quoteSource) =>
            Effect.succeed(observedQuoteAt(simulation.cursor.projection, symbol, atMs, quoteSource)),
          advanceToArrival: () => Effect.void,
        })
        const invalidRuntime = yield* makeReplayExecutionRuntime({
          openingRisk: {
            riskPolicyHash: prepared.openingRisk?.riskPolicyHash ?? '0'.repeat(64),
            peakEquityMicros: '0',
          },
          decisionLatencyStress: null,
          currentUtcInstant: Effect.succeed('2026-09-04T14:00:00.000Z'),
          config: {
            ...databases,
            build: prepared.runtimeBuild,
            reconciliationStaleThresholdMs: prepared.input.cadence.reconciliationStaleThresholdMs,
            execution: {
              brokerIdentity: prepared.identity,
              brokerAccess: BrokerAccess.ReadOnly,
              capitalAuthority: noCapitalAuthority,
            },
          },
          strategy: makeJevStrategyRuntime(protocol, {
            ...prepared.strategy.provenance,
          }),
          broker,
          source: {
            ...simulation.source,
            runId: prepared.runId,
            sourceManifestHash,
          },
          cursor: Effect.succeed(simulation.cursor),
          clock: replayClock,
          recordPass: () => Effect.void,
          ...prepared.input.cadence,
        }).pipe(Effect.provideService(JevClient, jevProvider), Effect.flip)
        expect(invalidRuntime.cause).toBeInstanceOf(ReplayBrokerFailure)
      }).pipe(Effect.scoped, Effect.provide(stores), Effect.provide(NodeServices.layer)),
    )
  },
  60_000,
)

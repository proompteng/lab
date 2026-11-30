import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Result, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import { backfillAlpacaHistory } from '@/tools/market-data/backfill'
import { exportHistoricalDataset } from '@/tools/market-data/history-export'
import { exportModeledAlphaWarmup } from '@/tools/market-data/history-alpha-warmup'
import { MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { canonicalHashV1Result, sha256 } from '../../hash'
import {
  prepareModeledReplayAlphaBaselines,
  selectModeledReplayAlphaBaseline,
} from '../../intraday-replay/alpha-modeled-baseline'
import { verifyModeledReplayAlphaEvidence } from '../../intraday-replay/alpha-report'
import { prepareBacktest } from '../../intraday-replay/backtest'
import { validateBacktestSourceManifest, validateBacktestSourceReceipt } from '../../intraday-replay/source'
import { JevResearchPolicy } from '../../jev/acceptance'
import { jevModel } from '../../jev/contract'
import { jevInstructions } from '../../jev/instructions'
import { defaultJevProtocolDocument } from '../../jev/protocol'
import { loadActiveStrategyProtocol } from '../../strategy'
import { makeOwnedIntradayAlphaObservation } from '../../strategy/intraday-alpha/observation'
import { intradayAlphaEquityMarketProfile } from '../../strategy/intraday-alpha/policy'
import { makeAlphaStreamingSnapshot, makeFlatAlphaPortfolio } from '../../strategy/intraday-alpha/test-support'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from '../../system-assessment/strategy-binding'
import { replayRateCardFixture } from '../../testing/inference-rate-card.test-support'
import { replayTestInstruments } from '../../testing/replay-instruments'
import { config } from '../../testing/runtime-fixtures'
import { readHistoricalDataset } from './dataset'
import { historyFixtureCredentials } from './history-fixture.test-support'
import { alpacaRestArrivalNormalization, alpacaRestReplayReceiptVersion } from './model'
import { deriveModeledAlphaBaselines } from './modeled-alpha-warmup'

const start = '2023-10-18'
const targets = ['2023-11-30', '2023-12-01'] as const
const symbols = ['QQQ', 'SMH', 'SPY']
const days = Array.from({ length: 45 }, (_, index) => new Date(Date.parse(start) + index * 86_400_000))
  .filter((date) => date.getUTCDay() !== 0 && date.getUTCDay() !== 6)
  .map((date) => date.toISOString().slice(0, 10))
  .filter((date) => date !== '2023-11-23')

const provider = HttpClient.make((request) => {
  const url = Option.getOrThrow(HttpClientRequest.toUrl(request))
  const requested = (url.searchParams.get('symbols') ?? '').split(',')
  const respond = (body: unknown) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)))
  if (url.pathname.endsWith('/calendar')) {
    return respond(
      days.map((date) => ({
        date,
        open: '09:30',
        close: date === '2023-11-24' ? '13:00' : '16:00',
        session_open: '0400',
        session_close: '2000',
      })),
    )
  }
  const t = new Date(Date.parse(url.searchParams.get('start') ?? '')).toISOString()
  if (url.pathname.endsWith('/quotes'))
    return respond({
      quotes: Object.fromEntries(
        requested.map((symbol) => [
          symbol,
          [{ t, bp: 100, bs: 10, ap: 100.1, as: 20, bx: 'V', ax: 'V', c: ['R'], z: 'C' }],
        ]),
      ),
      next_page_token: null,
    })
  if (url.pathname.endsWith('/trades'))
    return respond({
      trades: Object.fromEntries(
        requested.map((symbol) => [symbol, [{ t, p: 100, s: 100, i: 1, x: 'V', c: [' '], z: 'C' }]]),
      ),
      next_page_token: null,
    })
  const date = (url.searchParams.get('start') ?? '').slice(0, 10)
  const open = Date.parse(`${date}T${date < '2023-11-05' ? '13:30' : '14:30'}:00Z`)
  const minutes = date === '2023-11-24' ? 210 : 390
  return respond({
    bars: Object.fromEntries(
      requested.map((symbol) => [
        symbol,
        Array.from({ length: minutes }, (_, minute) => minute)
          .filter((minute) => symbol !== 'SMH' || date !== targets[0] || minute < 150 || minute === minutes - 1)
          .map((minute) => {
            const price = 100 + minute / 1000
            return {
              t: new Date(open + minute * 60_000).toISOString(),
              o: price,
              h: price + 1,
              l: price - 1,
              c: price + 0.1,
              v: 100,
              vw: price,
              n: 1,
            }
          }),
      ]),
    ),
    next_page_token: null,
  })
})

test('REST warm-up uses verified prior IEX bars and binds gaps to the development replay receipt', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const archive = yield* backfillAlpacaHistory(
        {
          schemaVersion: 'bayn.alpaca-backfill.v1',
          startDate: start,
          endDate: targets[1],
          symbols,
          executionSessions: targets,
        },
        directory,
      )
      const dataset = yield* readHistoricalDataset(directory, archive.datasetId)
      const policy = yield* Effect.fromResult(loadActiveStrategyProtocol())
      const binding = yield* Effect.fromResult(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.PureEtf,
          parameters: policy,
        }),
      )
      const warmup = yield* exportModeledAlphaWarmup(dataset, targets, binding.protocolHash)
      const [first, second] = Result.getOrThrow(deriveModeledAlphaBaselines(warmup, policy))
      if (first?.baseline == null || second?.baseline == null)
        throw new Error('Expected both test sessions to have a baseline')
      expect(Object.keys(first?.baseline?.symbols ?? {})).toEqual(['QQQ', 'SMH'])
      expect(Object.keys(second?.baseline?.symbols ?? {})).toEqual(['QQQ'])
      expect(warmup.barChunks.map(({ sessionDate }) => sessionDate)).toEqual(
        warmup.calendar.slice(0, -1).map(({ date }) => date),
      )
      expect(warmup.checkpointRows.some((row) => row.sessionDate === '2023-11-24' && row.minuteFromOpen > 210)).toBe(
        false,
      )
      const future = { ...warmup, dailyRows: warmup.dailyRows.filter((row) => row.sessionDate !== targets[0]) }
      const alternative = Result.getOrThrow(deriveModeledAlphaBaselines(future, policy))
      expect(alternative[0]).toEqual(first)
      expect(alternative[1]?.baseline).toBeNull()
      expect(Result.isFailure(deriveModeledAlphaBaselines({ ...warmup, targetSessions: ['2024-01-02'] }, policy))).toBe(
        true,
      )
      expect(
        Result.isFailure(deriveModeledAlphaBaselines({ ...warmup, barChunks: warmup.barChunks.slice(1) }, policy)),
      ).toBe(true)

      const sessions = warmup.calendar.filter(({ date }) => targets.some((target) => target === date))
      const market = intradayAlphaEquityMarketProfile
      const envelope = {
        schemaVersion: alpacaRestReplayReceiptVersion,
        normalization: alpacaRestArrivalNormalization,
        origin: `alpaca-history:${archive.datasetId}`,
        datasetId: archive.datasetId,
        recordedAt: '2026-11-30T08:00:00.000Z',
        acquiredSymbols: symbols,
        unacquiredSymbols: market.universe.filter((symbol) => !symbols.includes(symbol)),
        legacyQuoteLotSizes: { QQQ: 100, SMH: 100, SPY: 100 },
        rawChunkHashes: ['1'.repeat(64)],
        featureReceiptHash: '2'.repeat(64),
        sourceDataSha256: '3'.repeat(64),
        coordinates: 'virtual-topic-partition-zero-offset-order',
        originalStreamAvailability: 'NOT_OBSERVED',
        coverageStartMs: Date.parse('2023-11-30T14:30:00Z'),
        coverageEndMs: Date.parse('2023-12-01T21:00:00Z'),
        marketSources: [
          {
            universeId: market.universeId,
            universeSymbolHash: market.universeSymbolHash,
            symbols: market.universe,
            topics: { ...market.sourceTopics, features: market.streamingInput.featureTopic },
          },
        ],
        positions: [{ topic: market.sourceTopics.bars, partition: 0, startOffset: '0', endOffsetExclusive: '1' }],
        modeledAlphaWarmup: warmup,
      }
      const text = JSON.stringify(envelope)
      const pinnedHash = sha256(text)
      const source = Result.getOrThrow(validateBacktestSourceReceipt(text, pinnedHash))
      const modeled = Result.getOrThrow(prepareModeledReplayAlphaBaselines(binding, source, sessions))
      expect(Result.isFailure(selectModeledReplayAlphaBaseline(modeled, targets[0], '2023-11-30T14:29:59.999Z'))).toBe(
        true,
      )
      expect(
        Result.getOrThrow(selectModeledReplayAlphaBaseline(modeled, targets[0], '2023-11-30T14:30:00.000Z')),
      ).toEqual({
        sourceReceiptHash: pinnedHash,
        trailingBaseline: first?.baseline,
      })
      expect(Result.isFailure(prepareModeledReplayAlphaBaselines(binding, source, sessions.slice(1)))).toBe(true)
      expect(
        Result.isFailure(
          validateBacktestSourceReceipt(JSON.stringify({ ...envelope, modeledAlphaWarmup: future }), pinnedHash),
        ),
      ).toBe(true)
      expect(Result.getOrThrow(canonicalHashV1Result(modeled.sessions))).toBe(
        Result.getOrThrow(canonicalHashV1Result([first, second])),
      )

      const sessionDate = targets[0]
      const calendar = yield* Schema.decodeUnknownEffect(MarketCalendarObservationSchema)(
        Result.getOrThrow(
          normalizeMarketCalendarResult(
            dataset.calendar.filter(({ date }) => date === sessionDate),
            { start: sessionDate, end: sessionDate },
          ),
        ),
      )
      const marketInput = makeAlphaStreamingSnapshot({
        pureEtf: true,
        minutesFromOpen: 30,
        profiles: { QQQ: { basePrice: 101, endReturnBps: 200 }, SMH: { basePrice: 101, endReturnBps: 180 } },
        snapshotCalendar: calendar,
      })
      const runId = 'a'.repeat(64)
      const observed = Result.getOrThrow(
        makeOwnedIntradayAlphaObservation({
          schemaVersion: 'bayn.intraday-alpha-observation.v3',
          cycleId: 'b'.repeat(64),
          authorityGenerationHash: 'c'.repeat(64),
          protocol: policy.sharedProtocol,
          portfolio: makeFlatAlphaPortfolio(marketInput.observedAt, '100000000000', '100000000000', `replay-${runId}`),
          snapshot: marketInput.snapshot,
          trailingBaseline: first.baseline,
        }),
      )
      const row = {
        payload: observed.payload,
        contentHash: observed.contentHash,
        baselineUse: {
          schemaVersion: 'bayn.replay-alpha-baseline-use.v3' as const,
          sourceReceiptHash: pinnedHash,
          observationHash: observed.contentHash,
          cycleId: observed.payload.cycleId,
          authorityGenerationHash: observed.payload.authorityGenerationHash,
          sessionDate,
          windowEndAt: marketInput.query.rangeEndAt,
          commandIssuedAt: marketInput.observedAt,
          admissionObservedAt: marketInput.observedAt,
          admissionExpiresAt: new Date(Date.parse(marketInput.observedAt) + 60_000).toISOString(),
          baselineHash: Result.getOrThrow(canonicalHashV1Result(first.baseline)),
        },
      }
      const evidence = { binding, modeled, observations: [row], baselineGaps: [], decisions: [], runId }
      expect(Result.getOrThrow(verifyModeledReplayAlphaEvidence(evidence))).toHaveLength(1)
      expect(
        Result.isFailure(
          verifyModeledReplayAlphaEvidence({
            ...evidence,
            observations: [{ ...row, baselineUse: { ...row.baselineUse, sourceReceiptHash: 'd'.repeat(64) } }],
          }),
        ),
      ).toBe(true)

      const jar = process.env['BAYN_TEST_DORVUD_JAR']
      if (jar !== undefined) {
        const output = `${directory}/exported`
        const exported = yield* exportHistoricalDataset(
          {
            schemaVersion: 'bayn.alpaca-history-export.v1',
            datasetId: archive.datasetId,
            sessionDates: targets,
            universe: {
              ...envelope.marketSources[0],
              topics: { ...envelope.marketSources[0]?.topics, technicalFeatures: 'test.alpha.technical' },
            },
            rawDeliveryDelayMs: 1,
            barFinalizationDelayMs: 10,
            featureProcessingDelayMs: 5,
            featureProducerRevision: '5'.repeat(40),
            featureJarSha256: sha256(yield* fs.readFile(jar)),
            legacyQuoteLotSizes: envelope.legacyQuoteLotSizes,
            modeledAlphaProtocolHash: binding.protocolHash,
          },
          directory,
          output,
          jar,
        )
        const exportedSource = Result.getOrThrow(
          validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(`${output}/source.json`))),
        )
        const exportedReceipt = Result.getOrThrow(
          validateBacktestSourceReceipt(
            yield* fs.readFileString(`${output}/source-receipt.json`),
            exported.sourceReceiptHash,
          ),
        )
        const { verification: _verification, ...build } = config.build
        const backtest = {
          schemaVersion: 'bayn.backtest.v14',
          policy: JevResearchPolicy.Candidate,
          strategyBinding: binding,
          latencyStress: null,
          jevInstructionsHash: Result.getOrThrow(canonicalHashV1Result(jevInstructions)),
          inference: {
            mode: 'measured-providers',
            maximumCalls: 1,
            models: { jev: jevModel },
            inputDefinition: defaultJevProtocolDocument.inputDefinition,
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
          replicate: 'modeled-warmup-fixture',
          interval: { startAt: '2023-11-30T14:30:00.000Z', endAt: '2023-12-01T21:00:00.000Z' },
          source: exportedSource,
          openingCashMicros: '100000000000',
          fractionalTrading: false,
          calendar: [
            ...dataset.calendar,
            { date: '2023-12-04', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
          ],
          assets: market.universe.map((symbol, index) => ({
            id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`,
            symbol,
            class: 'us_equity',
            exchange: 'NASDAQ',
            status: 'active',
            tradable: true,
            fractionable: true,
          })),
          assetObservationAt: '2023-11-30T14:29:00.000Z',
          assetObservationPolicy: 'retained-as-of-session',
          build: {
            ...build,
            strategyBehaviorHash: binding.strategy.behaviorHash,
            strategyParameterHash: binding.strategy.parameterHash,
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
        }
        const prepared = Result.getOrThrow(prepareBacktest(backtest, exportedReceipt))
        expect(prepared.modeledAlpha?.sessions).toEqual([first, second])
        expect(
          Result.isFailure(
            prepareBacktest(
              { ...backtest, schemaVersion: 'bayn.backtest.v13', alphaBaselinePreparations: [] },
              exportedReceipt,
            ),
          ),
        ).toBe(true)
      }
      const firstChunk = dataset.manifest.chunks.find((chunk) => chunk.sha256 === warmup.barChunks[0]?.sha256)
      if (firstChunk === undefined) throw new Error('Expected the first warm-up bar capture')
      const tampered = `${directory}/${firstChunk.path}`
      yield* fs.writeFileString(tampered, '{}')
      expect(
        Result.isFailure(yield* Effect.result(exportModeledAlphaWarmup(dataset, targets, binding.protocolHash))),
      ).toBe(true)
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HttpClient.HttpClient, provider),
          Layer.succeed(ConfigProvider.ConfigProvider, historyFixtureCredentials),
        ),
      ),
    ),
  )
}, 20_000)

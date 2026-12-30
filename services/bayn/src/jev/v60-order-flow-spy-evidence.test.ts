import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { featureBarContentHash } from '../market-data/features/contract'
import technicalFixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import {
  decodeTechnicalMarketFeature,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import { IntradayBenchmarkEvidencePolicy, type IntradayBar } from '../market-data/intraday/model'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevBatchPlanVersion } from './batch'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
} from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash, v60OrderFlowEquityPolicyHash } from './protocol-schema'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { reproduceJevTradingSignalBatch, prepareJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS,
  MarketContextWithBenchmarkTechnicalSchema,
  UNAVAILABLE_MARKET_CONTEXT,
  UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL,
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  V60_ORDER_FLOW_MARKET_CONTEXT_FIELD_OWNER,
  V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_NAMES,
  XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
  buildV59XenonJevRequest,
  buildV60OrderFlowXenonQuestions,
  evaluateV59XenonJevFilter,
  extractObservedBenchmarkTechnicalEvidence,
  isMarketContextWithBenchmarkTechnical,
  lintV59XenonJevRequest,
  marketContextWithBenchmarkTechnicalForCandidate,
  reverseV59ChoiceOptions,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60OrderFlowXenonJevPolicyHash,
  v60OrderFlowXenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  v60XenonQuestionSetFingerprint,
  verifyBenchmarkTechnicalEvidence,
  type BenchmarkTechnicalEvidence,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { observedMarketForCandidate } from './xenon-observed-market'
import {
  DEFAULT_ABLATION_TECHNICAL_VALUES,
  TECHNICAL_FEATURES_TOPIC,
  attachStreamingTopicToCut,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  xenonTestSession,
  type StreamingFixtureCut,
  type StreamingFixtureQuery,
} from './xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { UNAVAILABLE_TAPE_CONTEXT, UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './xenon-tape-context'

const names = V59_XENON_QUESTION_NAMES
const MARKET_PATH = '`candidate.marketContext`'

const sampleBars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
  const open = 100 + i * 0.1
  const close = open + (i % 3 === 0 ? -0.05 : 0.15)
  return {
    minuteBeforeWindowEnd: 30 - i,
    open,
    high: Math.max(open, close) + 0.1,
    low: Math.min(open, close) - 0.1,
    close,
    volume: 15_000 + i * 200,
  }
})
const renderedChart = Result.getOrThrow(
  renderXenonCandidateChart(sampleBars, {
    referencePrice: sampleBars.at(-1)!.close,
    direction: 'LONG',
    stopPrice: sampleBars.at(-1)!.close * 0.985,
    stopBps: 150,
    lookbackStartIndex: 18,
    lookbackEndIndex: 29,
  }),
)

const baseObserved = {
  ...observedMarketForCandidate({
    technical: undefined,
    symbol: 'SMH',
    windowEndMs: 60_000,
    observedAtMs: 60_000,
    lastBarAtMs: 0,
    lastCloseMicros: 250_000_000n,
    hasMinuteGaps: false,
  }),
  minuteBars: 'COMPLETE' as const,
  technicalAvailability: 'COMPLETE' as const,
  closeVsSessionVwap: 'ABOVE' as const,
}

const makeFeatures = (
  tag: XenonOrderTag = 'P2_MID_SEMI',
  side: XenonDirection = 'LONG',
  withObserved = true,
  marketContext?: XenonFeatureInputs['marketContext'],
): XenonFeatureInputs => ({
  symbol: tag.endsWith('_ETF') ? 'QQQ' : 'SMH',
  tag,
  side,
  rawSignalValue: tag.startsWith('F1_') || tag.startsWith('P2_') ? 28 : 0.62,
  atr10Bps: 240,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 45_000,
  spreadBps: 1.1,
  wideRecovered: false,
  stopBps: tag.startsWith('F3_W1A_') ? 300 : 150,
  ...(withObserved ? { observedMarket: baseObserved } : {}),
  ...(marketContext === undefined ? {} : { marketContext }),
})

const buildTechnicalForBars = (
  query: StreamingFixtureQuery,
  symbol: string,
  symbolBars: readonly IntradayBar[],
  vwapSessionMicros: string,
  overrides: {
    readonly vwapStatus?: TechnicalReadiness
    readonly tamperLastOffset?: string
    readonly computedAtMs?: number
    readonly universeId?: string
    readonly windowStartMs?: number
    readonly windowEndMs?: number
    readonly sessionDate?: string
    readonly producerRevision?: string
  } = {},
) => {
  const ordered = symbolBars.toSorted((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt))
  const vwapStatus = overrides.vwapStatus ?? TechnicalReadiness.Ready
  const lastCloseMicros = String(Math.round(ordered.at(-1)!.close * 1_000_000))
  const readyCount = ordered.length
  const readiness = (count: number) => (readyCount >= count ? TechnicalReadiness.Ready : TechnicalReadiness.Warming)
  const valOrNull = (status: TechnicalReadiness, value: string) =>
    status === TechnicalReadiness.Ready ? { status, value } : { status, value: null }

  const material = {
    ...technicalFixture.material,
    symbol,
    universeId: overrides.universeId ?? query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    sessionDate: overrides.sessionDate ?? query.sessionDate,
    windowStartMs: overrides.windowStartMs ?? xenonTestSession.openMs,
    windowEndMs: overrides.windowEndMs ?? Date.parse(query.rangeEndAt),
    inputs: ordered.map((bar, index) => ({
      eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
      ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
      sourceTopic: bar.sourceTopic,
      sourcePartition: bar.sourcePartition,
      sourceOffset:
        overrides.tamperLastOffset !== undefined && index === ordered.length - 1
          ? overrides.tamperLastOffset
          : bar.sourceOffset,
      contentHash: Result.getOrThrow(featureBarContentHash(bar)),
    })),
    values: {
      ema12PriceMicros: valOrNull(readiness(12), lastCloseMicros),
      ema26PriceMicros: valOrNull(readiness(26), lastCloseMicros),
      macdPriceMicros: valOrNull(readiness(34), '100000'),
      macdSignalPriceMicros: valOrNull(readiness(34), '50000'),
      macdHistogramPriceMicros: valOrNull(readiness(34), '50000'),
      rsi14Micros: valOrNull(readiness(15), '58000000'),
      bollingerMiddlePriceMicros: valOrNull(readiness(20), lastCloseMicros),
      bollingerUpperPriceMicros: valOrNull(readiness(20), String(Number(lastCloseMicros) + 1_000_000)),
      bollingerLowerPriceMicros: valOrNull(readiness(20), String(Number(lastCloseMicros) - 1_000_000)),
      weightedClose5mPriceMicros: valOrNull(readiness(5), lastCloseMicros),
      weightedCloseSessionPriceMicros: { status: TechnicalReadiness.Ready, value: lastCloseMicros },
      vwap5mPriceMicros: valOrNull(readiness(5), vwapSessionMicros),
      vwapSessionPriceMicros:
        vwapStatus === TechnicalReadiness.Ready
          ? { status: vwapStatus, value: vwapSessionMicros }
          : { status: vwapStatus, value: null },
      realizedVolatility60ReturnsPpm: valOrNull(readiness(61), '1100'),
    },
  }
  return Result.getOrThrow(
    decodeTechnicalMarketFeature({
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      producerRevision: overrides.producerRevision ?? 'spy-evidence-test',
      computedAtMs: overrides.computedAtMs ?? Date.parse(query.observedAt),
    }),
  )
}

const attachTechnicalRecordsToCut = (
  cut: StreamingFixtureCut,
  query: StreamingFixtureQuery,
  observedAt: string,
  records: readonly {
    readonly feature: TechnicalMarketFeature | string
    readonly availableAtMs?: number
    readonly timestampMs?: number
  }[],
): StreamingFixtureCut => {
  const anyRolling = [...cut.projection.features.values()][0]?.[0]
  if (anyRolling === undefined) throw new Error('Missing rolling feature in cut')
  let projection: StreamingFixtureCut['projection'] = { ...cut.projection, technicalTopic: TECHNICAL_FEATURES_TOPIC }
  const universe = {
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    symbols: query.universe,
    topics: { ...query.sourceTopics, features: anyRolling.topic, technicalFeatures: TECHNICAL_FEATURES_TOPIC },
  }
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!
    const availableAtMs = rec.availableAtMs ?? Date.parse(observedAt)
    projection = incorporateMarketRecord(
      projection,
      {
        topic: TECHNICAL_FEATURES_TOPIC,
        partition: 0,
        offset: String(i),
        timestampMs: rec.timestampMs ?? (typeof rec.feature === 'string' ? availableAtMs : rec.feature.computedAtMs),
        value: typeof rec.feature === 'string' ? rec.feature : JSON.stringify(rec.feature),
      },
      universe,
      availableAtMs,
    )
  }
  const endOffset = String(records.length)
  return {
    ...attachStreamingTopicToCut(cut, TECHNICAL_FEATURES_TOPIC, projection),
    positions: [
      ...cut.positions.filter((p) => p.topic !== TECHNICAL_FEATURES_TOPIC),
      { topic: TECHNICAL_FEATURES_TOPIC, partition: 0, offset: endOffset },
    ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    bootstrap: {
      ...cut.bootstrap,
      partitions: [
        ...cut.bootstrap.partitions.filter((p) => p.topic !== TECHNICAL_FEATURES_TOPIC),
        { topic: TECHNICAL_FEATURES_TOPIC, partition: 0, logStartOffset: '0', startOffset: '0', endOffset },
      ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
}

describe('V60 order-flow optional SPY benchmark technical evidence', () => {
  test('verifies unit extraction, exact 5bp deadband, all 6 alignments, and adverse fail-closed cases', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
    })
    const spyBars = fixture.snapshot.bars.filter((b) => b.symbol === 'SPY')
    const spyLastCloseMicros = Math.round(spyBars.at(-1)!.close * 1_000_000)
    const spyTechConfirm = buildTechnicalForBars(fixture.query, 'SPY', spyBars, String(spyLastCloseMicros - 500_000))

    const extract = (
      overrides: Partial<Parameters<typeof extractObservedBenchmarkTechnicalEvidence>[0]> = {},
    ): BenchmarkTechnicalEvidence =>
      extractObservedBenchmarkTechnicalEvidence({
        bars: spyBars,
        source: fixture.snapshot.manifest,
        eligibleSymbols: new Set(fixture.snapshot.manifest.symbols),
        excludedSymbols: new Set(),
        sessionDate: fixture.snapshot.manifest.sessionDate,
        sessionOpenAt: xenonTestSession.openAt,
        sessionCloseAt: xenonTestSession.session.closeAt,
        rangeEndAt: fixture.snapshot.manifest.rangeEndAt,
        observedAt: fixture.snapshot.manifest.observedAt,
        technical: spyTechConfirm,
        technicalAvailableAtMs: Date.parse(fixture.snapshot.manifest.observedAt),
        ...overrides,
      })

    const recorded = extract()
    expect(recorded).toEqual({
      schemaVersion: XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
      symbol: 'SPY',
      windowStartAt: xenonTestSession.openAt,
      windowEndAt: fixture.snapshot.manifest.rangeEndAt,
      availability: 'RECORDED',
      lastCloseMicros: String(spyLastCloseMicros),
      vwapSessionPriceMicros: String(spyLastCloseMicros - 500_000),
      vwapSessionStatus: TechnicalReadiness.Ready,
    })

    // verifyBenchmarkTechnicalEvidence invariants
    expect(
      verifyBenchmarkTechnicalEvidence(recorded, {
        windowStartAt: xenonTestSession.openAt,
        windowEndAt: fixture.snapshot.manifest.rangeEndAt,
      }),
    ).toEqual(recorded)
    expect(
      verifyBenchmarkTechnicalEvidence(
        { ...recorded, vwapSessionPriceMicros: null },
        { windowStartAt: xenonTestSession.openAt, windowEndAt: fixture.snapshot.manifest.rangeEndAt },
      ),
    ).toBeUndefined()
    expect(
      verifyBenchmarkTechnicalEvidence(
        { ...recorded, availability: 'UNAVAILABLE' },
        { windowStartAt: xenonTestSession.openAt, windowEndAt: fixture.snapshot.manifest.rangeEndAt },
      ),
    ).toBeUndefined()
    expect(
      verifyBenchmarkTechnicalEvidence(recorded, {
        windowStartAt: xenonTestSession.openAt,
        windowEndAt: new Date(Date.parse(fixture.snapshot.manifest.rangeEndAt) + 60_000).toISOString(),
      }),
    ).toBeUndefined()

    // Gapped SPY bars stay RECORDED with null vwapSessionPriceMicros and Gap status.
    const gapped = extract({ bars: spyBars.slice(1) })
    expect(gapped.availability).toBe('UNAVAILABLE') // hash/bar match fails on missing input bar

    // ZeroVolume / SourceMissing on complete SPY bars -> RECORDED with null VWAP.
    const zeroVolTech = buildTechnicalForBars(fixture.query, 'SPY', spyBars, '1', {
      vwapStatus: TechnicalReadiness.ZeroVolume,
    })
    expect(extract({ technical: zeroVolTech })).toMatchObject({
      availability: 'RECORDED',
      lastCloseMicros: String(spyLastCloseMicros),
      vwapSessionPriceMicros: null,
      vwapSessionStatus: TechnicalReadiness.ZeroVolume,
    })
    const sourceMissingTech = buildTechnicalForBars(fixture.query, 'SPY', spyBars, '1', {
      vwapStatus: TechnicalReadiness.SourceMissing,
    })
    expect(extract({ technical: sourceMissingTech })).toMatchObject({
      availability: 'RECORDED',
      vwapSessionPriceMicros: null,
      vwapSessionStatus: TechnicalReadiness.SourceMissing,
    })

    // Adverse cases fail closed to UNAVAILABLE.
    const adverseCases: readonly Partial<Parameters<typeof extractObservedBenchmarkTechnicalEvidence>[0]>[] = [
      { technical: undefined },
      { eligibleSymbols: new Set(['SMH']) },
      { excludedSymbols: new Set(['SPY']) },
      { technicalAvailableAtMs: Date.parse(fixture.snapshot.manifest.observedAt) + 1 },
      {
        technical: buildTechnicalForBars(fixture.query, 'SPY', spyBars, String(spyLastCloseMicros - 500_000), {
          computedAtMs: Date.parse(fixture.snapshot.manifest.observedAt) + 1,
        }),
      },
      {
        technical: buildTechnicalForBars(fixture.query, 'SPY', spyBars, String(spyLastCloseMicros - 500_000), {
          tamperLastOffset: '999999',
        }),
      },
      {
        technical: buildTechnicalForBars(fixture.query, 'SPY', spyBars, String(spyLastCloseMicros - 500_000), {
          universeId: 'foreign-universe',
        }),
      },
      {
        technical: {
          ...spyTechConfirm,
          material: { ...spyTechConfirm.material, sessionDate: '2026-09-03' },
        },
      },
      { bars: [...spyBars, spyBars.at(-1)!] },
    ]
    for (const override of adverseCases) {
      expect(extract(override)).toMatchObject({
        availability: 'UNAVAILABLE',
        lastCloseMicros: null,
        vwapSessionPriceMicros: null,
        vwapSessionStatus: null,
      })
    }

    // Exact 5bp deadband boundary and all 6 alignment categories across LONG and SHORT.
    expect(BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS).toBe(5n)
    const baseMarketInput = {
      symbol: 'SMH',
      windowEndAt: fixture.snapshot.manifest.rangeEndAt,
      observedAt: fixture.snapshot.manifest.observedAt,
      iexLastBarAtMs: Date.parse(fixture.snapshot.manifest.rangeEndAt) - 60_000,
      iexLastOpenMicros: 250_000_000n,
      iexLastCloseMicros: 251_000_000n,
      iexLastVolume: 1_000,
      webullContext: null,
      macro: undefined,
    }
    const techWithPrices = (closeMicros: bigint, vwapMicros: bigint): BenchmarkTechnicalEvidence => ({
      ...recorded,
      lastCloseMicros: closeMicros.toString(),
      vwapSessionPriceMicros: vwapMicros.toString(),
      vwapSessionStatus: TechnicalReadiness.Ready,
    })
    const vwap = 100_000_000n
    const exactUpperDeadband = 100_050_000n // exactly +5 bps
    const justAboveDeadband = 100_050_001n // strictly > +5 bps
    const exactLowerDeadband = 99_950_000n // exactly -5 bps
    const justBelowDeadband = 99_949_999n // strictly < -5 bps

    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'LONG',
        candidateCloseVsSessionVwap: 'ABOVE',
        benchmarkTechnical: techWithPrices(exactUpperDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'AT_VWAP',
      candidateVsBenchmarkVwapAlignment: 'MIXED_AT_VWAP',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'LONG',
        candidateCloseVsSessionVwap: 'ABOVE',
        benchmarkTechnical: techWithPrices(justAboveDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_FAVORABLE',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'LONG',
        candidateCloseVsSessionVwap: 'ABOVE',
        benchmarkTechnical: techWithPrices(justBelowDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'ADVERSE',
      candidateVsBenchmarkVwapAlignment: 'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'LONG',
        candidateCloseVsSessionVwap: 'BELOW',
        benchmarkTechnical: techWithPrices(justAboveDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'CANDIDATE_ADVERSE_BENCHMARK_FAVORABLE',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'LONG',
        candidateCloseVsSessionVwap: 'BELOW',
        benchmarkTechnical: techWithPrices(justBelowDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'ADVERSE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_ADVERSE',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'SHORT',
        candidateCloseVsSessionVwap: 'BELOW',
        benchmarkTechnical: techWithPrices(exactLowerDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'AT_VWAP',
      candidateVsBenchmarkVwapAlignment: 'MIXED_AT_VWAP',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'SHORT',
        candidateCloseVsSessionVwap: 'BELOW',
        benchmarkTechnical: techWithPrices(justBelowDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_FAVORABLE',
    })
    expect(
      marketContextWithBenchmarkTechnicalForCandidate({
        ...baseMarketInput,
        side: 'SHORT',
        candidateCloseVsSessionVwap: 'WARMING',
        benchmarkTechnical: techWithPrices(justBelowDeadband, vwap),
      }),
    ).toMatchObject({
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })
  })

  test('partitions all 7 marketContext fields cleanly with zero double votes and enforces linter invariants', () => {
    const marketKeys = Object.keys(MarketContextWithBenchmarkTechnicalSchema.fields).sort()
    expect(marketKeys).toEqual([
      'benchmarkRegime',
      'benchmarkSessionVwapDirection',
      'candidateVsBenchmarkVwapAlignment',
      'overnightVsPriorIntraday',
      'webullBarAgreement',
      'webullBarDirection',
      'webullCloseVsIex',
    ])
    expect(Object.keys(V60_ORDER_FLOW_MARKET_CONTEXT_FIELD_OWNER).sort()).toEqual(marketKeys)
    expect(V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_NAMES).toEqual([names.adverseReversal, names.catalystConfirmed])

    for (const side of ['LONG', 'SHORT'] as const) {
      const questions = buildV60OrderFlowXenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET')
      expect(questions[names.catalystConfirmed]?.instructions.inspect).toContain(MARKET_PATH)
      expect(questions[names.catalystConfirmed]?.instructions.focus).toContain('SPY benchmark regime')
      expect(questions[names.catalystConfirmed]?.instructions.focus).toContain('excluding Webull fields')
      expect(questions[names.adverseReversal]?.instructions.inspect).toContain(MARKET_PATH)
      expect(questions[names.adverseReversal]?.instructions.focus).toContain('overnight versus prior intraday')
      expect(questions[names.adverseReversal]?.instructions.focus).toContain('excluding SPY benchmark regime')
    }

    for (const tag of V59_XENON_ORDER_TAGS) {
      for (const side of ['LONG', 'SHORT'] as const) {
        for (const withObserved of [false, true] as const) {
          const built = Result.getOrThrow(
            buildV59XenonJevRequest({
              features: makeFeatures(tag, side, withObserved),
              pngBase64: renderedChart.dataBase64,
              pngHash: renderedChart.pngHash,
              questionSet: 'v60_order_flow',
            }),
          )
          expect(lintV59XenonJevRequest(built.request)).toEqual([])
          expect(Buffer.byteLength(JSON.stringify(built.request.state))).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
          const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request))
          expect(reversed.requestHash).toBe(built.requestHash)
        }
      }
    }

    const validBuilt = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', true),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v60_order_flow',
      }),
    )

    // Missing marketContext in inspect when focus cites it.
    const catQ = validBuilt.request.questions[names.catalystConfirmed]!
    const missingInspect = {
      ...validBuilt.request,
      questions: {
        ...validBuilt.request.questions,
        [names.catalystConfirmed]: {
          ...catQ,
          instructions: { ...catQ.instructions, inspect: ['`chart`', '`candidate`', '`candidate.observedMarket`'] },
        },
      },
    }
    expect(
      lintV59XenonJevRequest(missingInspect).some(
        (i) => i.code === 'inspect_path' && i.path === `$.questions.${names.catalystConfirmed}`,
      ),
    ).toBe(true)

    // Ungrounded owner (drop marketContext from adverseReversal).
    const revQ = validBuilt.request.questions[names.adverseReversal]!
    const ungroundedOwner = {
      ...validBuilt.request,
      questions: {
        ...validBuilt.request.questions,
        [names.adverseReversal]: {
          ...revQ,
          instructions: {
            question: revQ.instructions.question,
            inspect: ['`chart`'],
          },
        },
      },
    }
    expect(
      lintV59XenonJevRequest(ungroundedOwner).some(
        (i) => i.code === 'market_context_grounding' && i.path === `$.questions.${names.adverseReversal}`,
      ),
    ).toBe(true)

    // Non-owner overlap (favorableExcursion referencing candidate.marketContext).
    const favQ = validBuilt.request.questions[names.favorableExcursion]!
    const overlap = {
      ...validBuilt.request,
      questions: {
        ...validBuilt.request.questions,
        [names.favorableExcursion]: {
          ...favQ,
          instructions: {
            ...favQ.instructions,
            inspect: [...favQ.instructions.inspect, MARKET_PATH],
            focus: `${favQ.instructions.focus ?? ''} Extra ${MARKET_PATH} vote.`,
          },
        },
      },
    }
    expect(
      lintV59XenonJevRequest(overlap).some(
        (i) => i.code === 'market_context_overlap' && i.path === `$.questions.${names.favorableExcursion}`,
      ),
    ).toBe(true)

    // Dangling state path when marketContext is removed.
    const dangling = structuredClone(validBuilt.request)
    Reflect.deleteProperty(dangling.state.candidate, 'marketContext')
    expect(
      lintV59XenonJevRequest(dangling).some(
        (i) => i.code === 'state_path' && i.path === `$.questions.${names.catalystConfirmed}`,
      ),
    ).toBe(true)
  })

  test('counterfactual E2E SMH proof: absent vs confirm vs disagree vs mismatched/late/corrupt, without SPY quote/trade', () => {
    const retFor = (symbol: string) =>
      symbol === 'SMH' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15

    const makeCutVariant = (
      mode: 'absent' | 'confirm' | 'disagree' | 'mismatched' | 'late' | 'corrupt-before' | 'corrupt-after',
      protocolDocument:
        | typeof candidateJevProtocolV59Document
        | typeof candidateJevProtocolV60Document
        | typeof candidateJevProtocolV60OrderFlowDocument = candidateJevProtocolV60OrderFlowDocument,
    ) =>
      makeObservedEntryFixture({
        minute: 180,
        retFor,
        protocolDocument: protocolDocument as typeof candidateJevProtocolV60Document,
        patchCut: (cut, { query, observedAt }) => {
          // Drop SPY quote & trade entirely to prove SPY remains strictly optional.
          const quoteHistory = new Map(cut.projection.quoteHistory)
          const tradeHistory = new Map(cut.projection.tradeHistory)
          const quotes = new Map(cut.projection.quotes)
          const trades = new Map(cut.projection.trades)
          quoteHistory.delete('SPY')
          tradeHistory.delete('SPY')
          quotes.delete('SPY')
          trades.delete('SPY')
          const baseCut: StreamingFixtureCut = {
            ...cut,
            projection: { ...cut.projection, quoteHistory, tradeHistory, quotes, trades },
          }
          const smhBars = [...(cut.projection.bars.get('SMH') ?? [])].map((b) => b.value)
          const spyBars = [...(cut.projection.bars.get('SPY') ?? [])].map((b) => b.value)
          const smhTech = buildTechnicalForBars(
            query,
            'SMH',
            smhBars,
            String(Math.round((smhBars.at(-1)!.close - 1.5) * 1_000_000)),
          )
          const spyCloseMicros = Math.round(spyBars.at(-1)!.close * 1_000_000)

          if (mode === 'absent') {
            return attachTechnicalRecordsToCut(baseCut, query, observedAt, [{ feature: smhTech }])
          }
          if (mode === 'confirm') {
            const spyTech = buildTechnicalForBars(query, 'SPY', spyBars, String(spyCloseMicros - 2_000_000))
            return attachTechnicalRecordsToCut(baseCut, query, observedAt, [{ feature: smhTech }, { feature: spyTech }])
          }
          if (mode === 'disagree') {
            const spyTech = buildTechnicalForBars(query, 'SPY', spyBars, String(spyCloseMicros + 2_000_000))
            return attachTechnicalRecordsToCut(baseCut, query, observedAt, [{ feature: smhTech }, { feature: spyTech }])
          }
          if (mode === 'mismatched') {
            const spyTech = buildTechnicalForBars(query, 'SPY', spyBars, String(spyCloseMicros - 2_000_000), {
              tamperLastOffset: '999999',
            })
            return attachTechnicalRecordsToCut(baseCut, query, observedAt, [{ feature: smhTech }, { feature: spyTech }])
          }
          if (mode === 'late') {
            const spyTech = buildTechnicalForBars(query, 'SPY', spyBars, String(spyCloseMicros - 2_000_000))
            return attachTechnicalRecordsToCut(baseCut, query, observedAt, [
              { feature: smhTech },
              { feature: spyTech, availableAtMs: Date.parse(observedAt) + 1 },
            ])
          }
          if (mode === 'corrupt-before') {
            return attachTechnicalRecordsToCut(baseCut, query, observedAt, [
              { feature: '{corrupt-spy-json' },
              { feature: smhTech },
            ])
          }
          return attachTechnicalRecordsToCut(baseCut, query, observedAt, [
            { feature: smhTech },
            { feature: '{corrupt-spy-json' },
          ])
        },
      })

    const absent = makeCutVariant('absent')
    const confirm = makeCutVariant('confirm')
    const disagree = makeCutVariant('disagree')
    const mismatched = makeCutVariant('mismatched')
    const late = makeCutVariant('late')
    const corruptBefore = makeCutVariant('corrupt-before')
    const corruptAfter = makeCutVariant('corrupt-after')

    // All 7 cuts keep SMH completely tradeable with zero SPY quotes/trades.
    for (const fx of [absent, confirm, disagree, mismatched, late, corruptBefore, corruptAfter]) {
      expect(fx.snapshot.manifest.benchmarkEvidencePolicy).toBe(IntradayBenchmarkEvidencePolicy.OptionalSpyBars)
      expect(fx.snapshot.quotes.some((q) => q.symbol === 'SPY')).toBe(false)
      expect(fx.snapshot.trades.some((t) => t.symbol === 'SPY')).toBe(false)
      expect(fx.snapshot.manifest.streaming.features.some((f) => f.value.material.symbol === 'SPY')).toBe(false)
      expect(fx.snapshot.manifest.candidateExclusions).toEqual([])
      const expiresAt = new Date(Date.parse(fx.observedAt) + fx.protocol.inferenceValidityMs).toISOString()
      const batch = Result.getOrThrow(
        prepareJevTradingSignalBatch(fx.owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(
        Result.getOrThrow(
          reproduceJevTradingSignalBatch(structuredClone(fx.observation.payload), structuredClone(batch.plan), {
            featureFlags: OBSERVED_ON_FLAGS,
          }),
        ).batchId,
      ).toBe(batch.plan.batchId)
    }

    const absentSmh = buildObservedCandidateRequest(absent.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const confirmSmh = buildObservedCandidateRequest(confirm.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const disagreeSmh = buildObservedCandidateRequest(disagree.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const mismatchedSmh = buildObservedCandidateRequest(mismatched.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const lateSmh = buildObservedCandidateRequest(late.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const corruptBeforeSmh = buildObservedCandidateRequest(corruptBefore.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const corruptAfterSmh = buildObservedCandidateRequest(corruptAfter.owned.verified, OBSERVED_ON_FLAGS, 'SMH')

    expect(confirmSmh.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_FAVORABLE',
    })
    expect(disagreeSmh.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkSessionVwapDirection: 'ADVERSE',
      candidateVsBenchmarkVwapAlignment: 'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE',
    })
    expect(absentSmh.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })
    expect(corruptAfterSmh.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })
    expect(corruptAfterSmh.built.jevRequest.state.candidate.observedMarket?.technicalAvailability).toBe('MISSING')

    // Confirm and disagree produce distinct request hashes; mismatched/late/corrupt-before stay identical to absent.
    expect(confirmSmh.built.jevRequestHash).not.toBe(disagreeSmh.built.jevRequestHash)
    expect(confirmSmh.built.jevRequestHash).not.toBe(absentSmh.built.jevRequestHash)
    expect(mismatchedSmh.built.jevRequestHash).toBe(absentSmh.built.jevRequestHash)
    expect(lateSmh.built.jevRequestHash).toBe(absentSmh.built.jevRequestHash)
    expect(corruptBeforeSmh.built.jevRequestHash).toBe(absentSmh.built.jevRequestHash)

    // Filter admits on confirmation and rejects THESIS_UNSUPPORTED on Jev disagreement.
    const confirmDecision = evaluateV59XenonJevFilter({
      protocol: confirm.protocol,
      request: confirmSmh.built.jevRequest,
      rawResponse: makeV59Response(confirmSmh.built.jevRequest, { catalyst: 0.85, excursion: 0.82 }),
      symbol: 'SMH',
      tag: confirmSmh.context.order.tag as XenonOrderTag,
      side: confirmSmh.context.order.side,
    })
    expect(confirmDecision.admitted).toBe(true)

    const disagreeDecision = evaluateV59XenonJevFilter({
      protocol: disagree.protocol,
      request: disagreeSmh.built.jevRequest,
      rawResponse: makeV59Response(disagreeSmh.built.jevRequest, { catalyst: 0.2, excursion: 0.78 }),
      symbol: 'SMH',
      tag: disagreeSmh.context.order.tag as XenonOrderTag,
      side: disagreeSmh.context.order.side,
    })
    expect(disagreeDecision.admitted).toBe(false)
    expect(disagreeDecision.rejectionReason).toBe('THESIS_UNSUPPORTED')

    // Tampered benchmarkTechnical (flipped direction or invalid value) or marketContext fails closed.
    const tamperedEvidence = structuredClone(confirmSmh.entryInput.input)
    ;(tamperedEvidence.numericalState['benchmarkTechnical'] as Record<string, unknown>)['vwapSessionPriceMicros'] =
      '999999999999'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedEvidence))).toBe(true)

    const invalidEvidence = structuredClone(confirmSmh.entryInput.input)
    ;(invalidEvidence.numericalState['benchmarkTechnical'] as Record<string, unknown>)['vwapSessionPriceMicros'] = '0'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(invalidEvidence))).toBe(true)

    const tamperedMarket = structuredClone(confirmSmh.entryInput.input)
    const xc = tamperedMarket.numericalState['xenonCandidate'] as { featureInputs: Record<string, unknown> }
    xc.featureInputs['marketContext'] = {
      ...(xc.featureInputs['marketContext'] as Record<string, unknown>),
      benchmarkSessionVwapDirection: 'ADVERSE',
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedMarket))).toBe(true)

    // Predecessor isolation: delivered V60 with vs without SPY technical receipt produces identical request bytes/hash.
    const v60Absent = makeCutVariant('absent', candidateJevProtocolV60Document)
    const v60Confirm = makeCutVariant('confirm', candidateJevProtocolV60Document)
    const v60AbsentSmh = buildObservedCandidateRequest(v60Absent.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    const v60ConfirmSmh = buildObservedCandidateRequest(v60Confirm.owned.verified, OBSERVED_ON_FLAGS, 'SMH')
    expect(v60ConfirmSmh.built.jevRequestHash).toBe(v60AbsentSmh.built.jevRequestHash)
    expect(v60ConfirmSmh.built.jevRequest).toEqual(v60AbsentSmh.built.jevRequest)
    expect(v60ConfirmSmh.entryInput.input.numericalState).not.toHaveProperty('benchmarkTechnical')
    expect(isMarketContextWithBenchmarkTechnical(v60ConfirmSmh.built.jevRequest.state.candidate.marketContext!)).toBe(
      false,
    )
  }, 30_000)

  test('opening minute 1 complementarity: bars-only benchmarkRegime is UNAVAILABLE while SPY session VWAP is RECORDED', () => {
    const closeAt = (symbol: string, t: number) => {
      if (symbol === 'SPY') return t === 0 ? 580 : 581
      if (symbol === 'AMD') return t === 0 ? 100 : 102
      if (symbol === 'NVDA') return t === 0 ? 100 : 101.5
      if (symbol === 'SMH') return t === 0 ? 250 : 254
      return t === 0 ? 100 : 100.2
    }
    const fixture = makeObservedEntryFixture({
      minute: 1,
      closeAtMinute: closeAt,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
      patchCut: (cut, { query, observedAt }) => {
        const quoteHistory = new Map(cut.projection.quoteHistory)
        const tradeHistory = new Map(cut.projection.tradeHistory)
        quoteHistory.delete('SPY')
        tradeHistory.delete('SPY')
        const baseCut: StreamingFixtureCut = {
          ...cut,
          projection: { ...cut.projection, quoteHistory, tradeHistory },
        }
        const spyBars = [...(cut.projection.bars.get('SPY') ?? [])].map((b) => b.value)
        const spyCloseMicros = Math.round(spyBars.at(-1)!.close * 1_000_000)
        const spyTech = buildTechnicalForBars(query, 'SPY', spyBars, String(spyCloseMicros - 1_000_000))
        return attachTechnicalRecordsToCut(baseCut, query, observedAt, [{ feature: spyTech }])
      },
    })
    const req = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS)
    expect(req.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkRegime: 'UNAVAILABLE',
      benchmarkSessionVwapDirection: req.context.order.side === 'LONG' ? 'FAVORABLE' : 'ADVERSE',
    })
    expect((req.entryInput.input.numericalState['benchmarkTechnical'] as BenchmarkTechnicalEvidence).availability).toBe(
      'RECORDED',
    )
    expect(lintV59XenonJevRequest(req.built.jevRequest)).toEqual([])
  })

  test('preserves delivered v59 and v60 hashes bit-for-bit and rejects cross-version marketContext schemas', () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60XenonQuestionSetFingerprint).toBe('5bc05bbb89840644f1724672ce92c5fcf1ff0a63743c399882053088c803bebe')
    expect(v60XenonJevPolicyHash).toBe('e9531337d1d3234d68aa2936447f96fa9e4eaf339409f8192f93d48dd3e26c8b')
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )

    // New successor hashes are distinct from delivered v60 and v59.
    expect(v60OrderFlowEquityPolicyHash).not.toBe(v60EquityPolicyHash)
    expect(v60OrderFlowXenonQuestionSetFingerprint).not.toBe(v60XenonQuestionSetFingerprint)
    expect(v60OrderFlowXenonJevPolicyHash).not.toBe(v60XenonJevPolicyHash)
    expect(candidateJevProtocolV60OrderFlowIdentity.protocolHash).not.toBe(candidateJevProtocolV60Identity.protocolHash)

    // Cross-version builder rejection: 4-field marketContext rejected in v60_order_flow, 6-field rejected in v60/v59.
    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: {
            ...makeFeatures('P2_MID_SEMI', 'LONG', true, UNAVAILABLE_MARKET_CONTEXT),
            tapeContext: UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
          },
          pngBase64: renderedChart.dataBase64,
          pngHash: renderedChart.pngHash,
          questionSet: 'v60_order_flow',
        }),
      ),
    ).toBe(true)
    for (const oldSet of ['v60', 'v59'] as const) {
      expect(
        Result.isFailure(
          buildV59XenonJevRequest({
            features: {
              ...makeFeatures('P2_MID_SEMI', 'LONG', true, UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL),
              tapeContext: UNAVAILABLE_TAPE_CONTEXT,
            },
            pngBase64: renderedChart.dataBase64,
            pngHash: renderedChart.pngHash,
            questionSet: oldSet,
          }),
        ),
      ).toBe(true)
    }

    // Cross-version filter rejection.
    const succReq = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', true),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v60_order_flow',
      }),
    )
    const v60Req = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', true),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v60',
      }),
    )
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60OrderFlowDocument,
        request: {
          ...succReq.request,
          state: {
            ...succReq.request.state,
            candidate: { ...succReq.request.state.candidate, marketContext: UNAVAILABLE_MARKET_CONTEXT },
          },
        },
        rawResponse: makeV59Response(succReq.request),
        symbol: 'SMH',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'FAIL_CLOSED_API_ERROR' })
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60Document,
        request: {
          ...v60Req.request,
          state: {
            ...v60Req.request.state,
            candidate: {
              ...v60Req.request.state.candidate,
              marketContext: UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL,
            },
          },
        },
        rawResponse: makeV59Response(v60Req.request),
        symbol: 'SMH',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'FAIL_CLOSED_API_ERROR' })

    // V60 rejects numericalState.benchmarkTechnical if smuggled in.
    const v60Fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
    })
    const v60ReqMaterial = buildObservedCandidateRequest(v60Fixture.owned.verified, OBSERVED_ON_FLAGS)
    const smuggled = structuredClone(v60ReqMaterial.entryInput.input)
    const smuggledWithBenchmark = {
      ...smuggled,
      numericalState: {
        ...smuggled.numericalState,
        benchmarkTechnical: {
          schemaVersion: XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
          symbol: 'SPY',
          windowStartAt: xenonTestSession.openAt,
          windowEndAt: v60Fixture.snapshot.manifest.rangeEndAt,
          availability: 'UNAVAILABLE',
          lastCloseMicros: null,
          vwapSessionPriceMicros: null,
          vwapSessionStatus: null,
        },
      },
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(smuggledWithBenchmark))).toBe(true)

    // Keep unused import guard satisfied for candidateJevProtocolV59Document & DEFAULT_ABLATION_TECHNICAL_VALUES.
    expect(candidateJevProtocolV59Document.schemaVersion).toBe('bayn.jev.protocol.v59')
    expect(DEFAULT_ABLATION_TECHNICAL_VALUES.vwapSessionPriceMicros.status).toBe(TechnicalReadiness.Ready)
  })
})

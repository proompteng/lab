import { describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { featureBarContentHash } from '../market-data/features/contract'
import technicalFixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import {
  decodeTechnicalMarketFeature,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import type { IntradayBar } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { reproduceStreamingSnapshot } from '../market-data/streaming/replay'
import { taSignalAvroSchema, taSignalSchemaId, taSignalWireMagicByte } from '../market-data/streaming/ta-signal'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import { makeOwnedJevObservation, reproduceJevCandidateObservation } from './observation'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
} from './protocol'
import { SINGLE_STAGE_MAX_STATE_BYTES, SINGLE_STAGE_MAX_WIRE_BYTES } from './single-stage-kernel'
import { prepareJevTradingSignalBatch, reproduceJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER,
  V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES,
  buildV59XenonJevRequest,
  buildV60OrderFlowXenonQuestions,
  buildV60XenonQuestions,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60OrderFlowXenonJevPolicyHash,
  v60OrderFlowXenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  v60XenonQuestionSetFingerprint,
  type V59XenonQuestion,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import { observedMarketForCandidate, type ObservedMarket } from './xenon-observed-market'
import {
  TECHNICAL_FEATURES_TOPIC,
  attachStreamingTopicToCut,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  xenonTestSession,
  type StreamingFixtureCut,
  type StreamingFixtureQuery,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './xenon-tape-context'
import {
  TA_SIGNALS_CONTEXT_MAX_BYTES,
  TA_SIGNALS_PT1S_MAX_AGE_MS,
  TA_SIGNALS_TOPIC,
  TaSignalsContextSchema,
  UNAVAILABLE_TA_SIGNALS_CONTEXT,
  XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION,
  buildObservedTaSignalEvidenceFromManifest,
  classifyTaSignalsContext,
  verifyObservedTaSignalEvidence,
  type TaSignalsSnapshotEvidence,
  type XenonTaSignalsContext,
} from './xenon-ta-signals'

interface AvscTypeLike {
  toBuffer(value: unknown): Buffer
}

interface AvscLike {
  readonly Type: {
    forSchema(
      schema: unknown,
      options: {
        readonly wrapUnions: boolean
        readonly registry: Readonly<Record<string, unknown>>
      },
    ): AvscTypeLike
  }
  readonly types: {
    readonly LongType: {
      __with(spec: {
        fromBuffer(buf: Buffer): bigint
        toBuffer(value: bigint): Buffer
        fromJSON(value: string | number): bigint
        toJSON(value: bigint): string
        isValid(value: unknown): boolean
        compare(left: bigint, right: bigint): number
      }): unknown
    }
  }
}

const loadAvsc = (): AvscLike => {
  const req = createRequire(import.meta.url)
  const kafkaEntry = realpathSync(req.resolve('@platformatic/kafka'))
  const kafkaReq = createRequire(kafkaEntry)
  return kafkaReq('avsc') as AvscLike
}

const avsc = loadAvsc()
const bigIntLongType = avsc.types.LongType.__with({
  fromBuffer: (buf) => buf.readBigInt64LE(0),
  toBuffer: (value) => {
    const buf = Buffer.allocUnsafe(8)
    buf.writeBigInt64LE(value, 0)
    return buf
  },
  fromJSON: (value) => BigInt(value),
  toJSON: (value) => value.toString(),
  isValid: (value) => typeof value === 'bigint',
  compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
})
const taSignalAvroType = avsc.Type.forSchema(taSignalAvroSchema, {
  wrapUnions: false,
  registry: { long: bigIntLongType },
})

interface AvroTaSignalInput {
  readonly symbol: string
  readonly seq: bigint
  readonly size: 'PT1S' | 'PT1M'
  readonly start: string
  readonly end: string
  readonly eventTs?: string
  readonly ingestTs?: string
  readonly isFinal?: boolean | null
  readonly source?: string | null
  readonly ema?: { readonly ema12: number; readonly ema26: number } | null
  readonly macd?: { readonly macd: number; readonly signal: number; readonly hist: number } | null
  readonly rsi14?: number | null
  readonly boll?: { readonly mid: number; readonly upper: number; readonly lower: number } | null
  readonly vwap?: { readonly session: number; readonly w5m: number | null } | null
  readonly volRealized?: { readonly w60s: number } | null
  readonly imbalance?: {
    readonly spread: number
    readonly bidPx: number
    readonly askPx: number
    readonly bidSz: number
    readonly askSz: number
  } | null
}

const encodeRealTaSignalBase64 = (input: AvroTaSignalInput): string => {
  const defaultEventTs = input.size === 'PT1S' ? input.end : input.start
  const payload = taSignalAvroType.toBuffer({
    ingest_ts: input.ingestTs ?? input.end,
    event_ts: input.eventTs ?? defaultEventTs,
    symbol: input.symbol,
    seq: input.seq,
    is_final: input.isFinal === undefined ? true : input.isFinal,
    source: input.source === undefined ? 'ta' : input.source,
    window: {
      size: input.size,
      step: input.size,
      start: input.start,
      end: input.end,
    },
    macd: input.macd ?? null,
    ema: input.ema ?? null,
    rsi14: input.rsi14 ?? null,
    boll: input.boll ?? null,
    vwap: input.vwap ?? null,
    imbalance:
      input.imbalance === undefined || input.imbalance === null
        ? null
        : {
            spread: input.imbalance.spread,
            bid_px: input.imbalance.bidPx,
            ask_px: input.imbalance.askPx,
            bid_sz: input.imbalance.bidSz,
            ask_sz: input.imbalance.askSz,
          },
    vol_realized: input.volRealized ?? null,
    microstructure_signal_v1: null,
    version: 2,
  })
  const header = Buffer.allocUnsafe(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  return Buffer.concat([header, payload]).toString('base64')
}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected object')
  return value as Record<string, unknown>
}

const sampleBars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
  const open = 100 + i * 0.12
  const close = open + (i % 3 === 0 ? -0.1 : 0.2)
  return {
    minuteBeforeWindowEnd: 30 - i,
    open,
    high: Math.max(open, close) + 0.15,
    low: Math.min(open, close) - 0.15,
    close,
    volume: 15_000 + i * 500,
  }
})

const latestClose = sampleBars.at(-1)!.close
const renderedChart = Result.getOrThrow(
  renderXenonCandidateChart(sampleBars, {
    referencePrice: latestClose,
    direction: 'LONG',
    stopPrice: latestClose * 0.985,
    stopBps: 150,
    lookbackStartIndex: 18,
    lookbackEndIndex: 29,
  }),
)

const baseObserved: ObservedMarket = {
  ...observedMarketForCandidate({
    technical: undefined,
    symbol: 'NVDA',
    windowEndMs: 60_000,
    observedAtMs: 60_000,
    lastBarAtMs: 0,
    lastCloseMicros: 135_000_000n,
    hasMinuteGaps: false,
  }),
  minuteBars: 'COMPLETE',
  technicalAvailability: 'COMPLETE',
  closeVsFastEma: 'ABOVE',
  closeVsSlowEma: 'ABOVE',
  fastVsSlowEma: 'ABOVE',
  macdLevel: 'POSITIVE',
  macdVsSignal: 'ABOVE',
  macdHistogram: 'POSITIVE',
  rsiRegime: 'FIRM',
  closeVsBollingerBands: 'UPPER_HALF',
  bollingerBandwidth: 'NORMAL',
  closeVsFiveMinuteVwap: 'ABOVE',
  closeVsSessionVwap: 'ABOVE',
  fiveMinuteVsSessionVwap: 'SLIGHTLY_ABOVE',
  closeVsFiveMinuteWeightedClose: 'SLIGHTLY_ABOVE',
  closeVsSessionWeightedClose: 'ABOVE',
  realizedVolatility: 'MODERATE',
  recentFiveMinuteReturn: 'UP',
  lookbackReturn: 'UP',
  lookbackPathEfficiency: 'ORDERLY',
  sessionRangeLocation: 'UPPER_THIRD',
  observedSpread: 'TIGHT',
  executionSideDepth: 'DEEP',
  quoteDepthBalance: 'BID_LEAN',
  quoteVsLastClose: 'SLIGHTLY_ABOVE',
  fiveMinuteVsEarlierTodayShareVolume: 'ELEVATED',
  sessionVsHistoricalDollarVolume: 'NORMAL',
}

const sampleTaSignals: XenonTaSignalsContext = {
  secondFiveMinuteVwapPosture: 'FAVORABLE',
  secondSessionVwapPosture: 'FAVORABLE_SLIGHT',
  secondTrendConfirmation: 'CONFIRMING',
  secondOscillatorPosture: 'NEUTRAL',
  secondVolatilityState: 'NORMAL',
  endDepthBalance: 'FAVORABLE_LEAN',
  endDepthCadence: 'MINUTE',
}

const makeFeatures = (
  tag: XenonOrderTag = 'P2_MID_SEMI',
  side: XenonDirection = 'LONG',
  observedMarket?: ObservedMarket,
  taSignals?: XenonTaSignalsContext,
): XenonFeatureInputs => ({
  symbol: tag.endsWith('_ETF') ? 'QQQ' : 'NVDA',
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
  tapeContext: UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
  ...(observedMarket === undefined ? {} : { observedMarket }),
  ...(taSignals === undefined ? {} : { taSignals }),
})

const collectQuestionStrings = (questions: Readonly<Record<string, V59XenonQuestion>>): readonly string[] => {
  const out: string[] = []
  for (const q of Object.values(questions)) {
    out.push(q.instructions.question, ...q.instructions.inspect)
    if (q.instructions.focus !== undefined) out.push(q.instructions.focus)
    if (q.type === 'noul') {
      out.push(q.criteria.true, q.criteria.false)
    } else if (q.type === 'choice') {
      for (const crit of Object.values(q.criteria)) {
        out.push(crit.what, crit.not_for, ...(crit.examples ?? []))
      }
    } else {
      for (const level of q.criteria) {
        out.push(level.what, ...level.examples)
      }
    }
  }
  return out
}

const names = V59_XENON_QUESTION_NAMES
const TA_PATH = '`candidate.taSignals`'

const BASE_SESSION = {
  feed: 'iex' as const,
  sessionOpenAt: '2026-12-29T14:30:00.000Z',
  sessionCloseAt: '2026-12-29T21:00:00.000Z',
  windowEndAt: '2026-12-29T15:00:00.000Z',
  observedAt: '2026-12-29T15:00:05.000Z',
}

const makePt1sSignal = (overrides: Partial<AvroTaSignalInput> = {}): AvroTaSignalInput => ({
  symbol: 'NVDA',
  seq: 100n,
  size: 'PT1S',
  start: '2026-12-29T14:59:58.000Z',
  end: '2026-12-29T14:59:59.000Z',
  eventTs: '2026-12-29T14:59:59.000Z',
  ingestTs: '2026-12-29T15:00:01.000Z',
  isFinal: true,
  source: 'ta',
  ...overrides,
})

const makePt1mSignal = (overrides: Partial<AvroTaSignalInput> = {}): AvroTaSignalInput => ({
  symbol: 'NVDA',
  seq: 200n,
  size: 'PT1M',
  start: '2026-12-29T14:59:00.000Z',
  end: '2026-12-29T15:00:00.000Z',
  eventTs: '2026-12-29T14:59:00.000Z',
  ingestTs: '2026-12-29T15:00:02.000Z',
  isFinal: true,
  source: 'ta',
  ...overrides,
})

const makeRecord = (
  signal: AvroTaSignalInput,
  overrides: Partial<TaSignalsSnapshotEvidence['records'][number]> = {},
): TaSignalsSnapshotEvidence['records'][number] => ({
  symbol: signal.symbol,
  partition: 0,
  offset: '10',
  sequence: 1,
  availableAtMs: Date.parse(BASE_SESSION.observedAt) - 1_000,
  value: encodeRealTaSignalBase64(signal),
  ...overrides,
})

const buildTechnicalForBars = (
  query: StreamingFixtureQuery,
  symbol: string,
  symbolBars: readonly IntradayBar[],
  vwapSessionMicros: string,
) => {
  const ordered = symbolBars.toSorted((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt))
  const lastCloseMicros = String(Math.round(ordered.at(-1)!.close * 1_000_000))
  const readyCount = ordered.length
  const readiness = (count: number) => (readyCount >= count ? TechnicalReadiness.Ready : TechnicalReadiness.Warming)
  const valOrNull = (status: TechnicalReadiness, value: string) =>
    status === TechnicalReadiness.Ready ? { status, value } : { status, value: null }

  const material = {
    ...technicalFixture.material,
    symbol,
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    sessionDate: query.sessionDate,
    windowStartMs: xenonTestSession.openMs,
    windowEndMs: Date.parse(query.rangeEndAt),
    inputs: ordered.map((bar) => ({
      eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
      ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
      sourceTopic: bar.sourceTopic,
      sourcePartition: bar.sourcePartition,
      sourceOffset: bar.sourceOffset,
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
      vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: vwapSessionMicros },
      realizedVolatility60ReturnsPpm: valOrNull(readiness(61), '1100'),
    },
  }
  return Result.getOrThrow(
    decodeTechnicalMarketFeature({
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      producerRevision: 'ta-join-test',
      computedAtMs: Date.parse(query.observedAt),
    }),
  )
}

const attachTechnicalAndTaToCut = (
  cut: StreamingFixtureCut,
  query: StreamingFixtureQuery,
  observedAt: string,
  technicalRecords: readonly TechnicalMarketFeature[],
  taRecords: readonly {
    readonly symbol: string
    readonly value: string
    readonly availableAtMs: number
  }[],
): StreamingFixtureCut => {
  const anyRolling = [...cut.projection.features.values()][0]?.[0]
  if (anyRolling === undefined) throw new Error('Missing rolling feature in cut')
  const universe = {
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    symbols: query.universe,
    topics: {
      ...query.sourceTopics,
      features: anyRolling.topic,
      technicalFeatures: TECHNICAL_FEATURES_TOPIC,
      taSignals: TA_SIGNALS_TOPIC,
    },
  }
  let projection: StreamingFixtureCut['projection'] = {
    ...cut.projection,
    technicalTopic: TECHNICAL_FEATURES_TOPIC,
    taSignals: { ...cut.projection.taSignals, topic: TA_SIGNALS_TOPIC },
  }
  for (let i = 0; i < technicalRecords.length; i++) {
    const feature = technicalRecords[i]!
    projection = incorporateMarketRecord(
      projection,
      {
        topic: TECHNICAL_FEATURES_TOPIC,
        partition: 0,
        offset: String(i),
        timestampMs: feature.computedAtMs,
        value: JSON.stringify(feature),
      },
      universe,
      Date.parse(observedAt),
    )
  }
  for (let i = 0; i < taRecords.length; i++) {
    const rec = taRecords[i]!
    projection = incorporateMarketRecord(
      projection,
      {
        topic: TA_SIGNALS_TOPIC,
        partition: 0,
        offset: String(i),
        value: rec.value,
      },
      universe,
      rec.availableAtMs,
    )
  }
  const withTech = attachStreamingTopicToCut(cut, TECHNICAL_FEATURES_TOPIC, projection)
  const withTa = attachStreamingTopicToCut(withTech, TA_SIGNALS_TOPIC, withTech.projection)
  const techEndOffset = String(technicalRecords.length)
  const taEndOffset = String(taRecords.length)
  const endOffsets = new Map<string, string>([
    [TECHNICAL_FEATURES_TOPIC, techEndOffset],
    [TA_SIGNALS_TOPIC, taEndOffset],
  ])
  return {
    ...withTa,
    positions: [
      ...withTa.positions.filter((p) => !endOffsets.has(p.topic)),
      { topic: TECHNICAL_FEATURES_TOPIC, partition: 0, offset: techEndOffset },
      { topic: TA_SIGNALS_TOPIC, partition: 0, offset: taEndOffset },
    ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    bootstrap: {
      ...withTa.bootstrap,
      partitions: [
        ...withTa.bootstrap.partitions.filter((p) => !endOffsets.has(p.topic)),
        {
          topic: TECHNICAL_FEATURES_TOPIC,
          partition: 0,
          logStartOffset: '0',
          startOffset: '0',
          endOffset: techEndOffset,
        },
        {
          topic: TA_SIGNALS_TOPIC,
          partition: 0,
          logStartOffset: '0',
          startOffset: '0',
          endOffset: taEndOffset,
        },
      ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
}

describe('V60 order-flow optional TA signals consumer (real Avro wiredecode)', () => {
  test('extracts causal fresh PT1S and PT1M deterministically and enforces 30s freshness and fail-closed checks', () => {
    expect(TA_SIGNALS_PT1S_MAX_AGE_MS).toBe(30_000)
    const empty = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: undefined,
      }),
    )
    expect(empty.schemaVersion).toBe(XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION)
    expect(empty.pt1s).toBeNull()
    expect(empty.pt1m).toBeNull()
    expect(classifyTaSignalsContext({ evidence: empty, side: 'LONG', referencePrice: 100 })).toEqual(
      UNAVAILABLE_TA_SIGNALS_CONTEXT,
    )

    const pt1s = makePt1sSignal({ vwap: { session: 100, w5m: 100 } })

    expect(
      Result.isFailure(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          feed: 'sip',
          symbol: 'NVDA',
          manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(pt1s)] },
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: { topic: 'torghut.trades.v1', records: [makeRecord(pt1s)] },
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: {
            topic: TA_SIGNALS_TOPIC,
            records: [makeRecord(makePt1sSignal({ symbol: 'AMD' }), { symbol: 'NVDA' })],
          },
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: {
            topic: TA_SIGNALS_TOPIC,
            records: [{ ...makeRecord(pt1s), value: 'not-canonical!!!' }],
          },
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: {
            topic: TA_SIGNALS_TOPIC,
            records: [{ ...makeRecord(pt1s), value: Buffer.from('not-avro', 'utf8').toString('base64') }],
          },
        }),
      ),
    ).toBe(true)

    // Non-final and non-TA records are rejected by real Avro wiredecode.
    expect(
      Result.isFailure(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: {
            topic: TA_SIGNALS_TOPIC,
            records: [makeRecord(makePt1sSignal({ isFinal: false, seq: 1n }))],
          },
        }),
      ),
    ).toBe(true)

    // 30s freshness boundary: 31s stale PT1S is ignored, 29s fresh PT1S is accepted.
    const stale31s = makePt1sSignal({
      seq: 5n,
      start: '2026-12-29T14:59:33.000Z',
      end: '2026-12-29T14:59:34.000Z',
      eventTs: '2026-12-29T14:59:34.000Z',
      ingestTs: '2026-12-29T14:59:35.000Z',
      vwap: { session: 95, w5m: 95 },
    })
    const fresh29s = makePt1sSignal({
      seq: 6n,
      start: '2026-12-29T14:59:35.000Z',
      end: '2026-12-29T14:59:36.000Z',
      eventTs: '2026-12-29T14:59:36.000Z',
      ingestTs: '2026-12-29T14:59:37.000Z',
      vwap: { session: 100, w5m: 100 },
    })
    const wrongEndPt1m = makePt1mSignal({
      seq: 7n,
      start: '2026-12-29T14:58:00.000Z',
      end: '2026-12-29T14:59:00.000Z',
      eventTs: '2026-12-29T14:58:00.000Z',
      ingestTs: '2026-12-29T14:59:02.000Z',
      imbalance: { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 900, askSz: 100 },
    })
    const futureIngest = makePt1sSignal({ seq: 8n, ingestTs: '2026-12-29T15:00:06.000Z' })
    const lateAvailable = makePt1sSignal({ seq: 9n })

    const filteredStale = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(stale31s, { offset: '1', sequence: 1 }),
            makeRecord(wrongEndPt1m, { offset: '2', sequence: 2 }),
            makeRecord(futureIngest, { offset: '3', sequence: 3 }),
            makeRecord(lateAvailable, {
              offset: '4',
              sequence: 4,
              availableAtMs: Date.parse(BASE_SESSION.observedAt) + 1,
            }),
          ],
        },
      }),
    )
    expect(filteredStale.pt1s).toBeNull()
    expect(filteredStale.pt1m).toBeNull()

    const accepted29s = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(fresh29s, { offset: '5', sequence: 5 })],
        },
      }),
    )
    expect(accepted29s.pt1s?.seq).toBe('6')

    // Deterministic revision ordering aligned with compareTaSignalRevisions: windowEnd -> ingestTs -> partition -> offset.
    const earlierIngest = makePt1sSignal({
      seq: 99n,
      ingestTs: '2026-12-29T15:00:00.000Z',
      vwap: { session: 100.3, w5m: 100.2 },
    })
    const laterIngestLowerSeq = makePt1sSignal({
      seq: 12n,
      ingestTs: '2026-12-29T15:00:01.000Z',
      vwap: { session: 99.7, w5m: 99.8 },
    })
    const amdPt1s = makePt1sSignal({ symbol: 'AMD', seq: 999n, vwap: { session: 50, w5m: 50 } })
    const validPt1m = makePt1mSignal({
      seq: 50n,
      imbalance: { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 800, askSz: 200 },
    })
    const selected = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(amdPt1s, { offset: '1', sequence: 1 }),
            makeRecord(laterIngestLowerSeq, { offset: '4', sequence: 4 }),
            makeRecord(earlierIngest, { offset: '5', sequence: 5 }),
            makeRecord(validPt1m, { offset: '6', sequence: 6 }),
          ],
        },
      }),
    )
    expect(selected.pt1s?.seq).toBe('12')
    expect(selected.pt1s?.vwap).toEqual({ session: 99.7, w5m: 99.8 })
    expect(selected.pt1m?.seq).toBe('50')

    // Tampered eventTs fails verifyObservedTaSignalEvidence closed.
    expect(
      verifyObservedTaSignalEvidence(
        {
          ...selected,
          pt1s: { ...selected.pt1s!, eventTs: '2026-12-29T14:59:58.000Z' },
        },
        {
          feed: 'iex',
          symbol: 'NVDA',
          sessionOpenAt: BASE_SESSION.sessionOpenAt,
          sessionCloseAt: BASE_SESSION.sessionCloseAt,
          windowEndAt: BASE_SESSION.windowEndAt,
          observedAt: BASE_SESSION.observedAt,
        },
      ),
    ).toBeUndefined()
  })

  test('preserves Tuesday partial readiness honesty and exact LONG vs SHORT directional symmetry', () => {
    const allNullPt1s = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(makePt1sSignal())] },
      }),
    )
    expect(classifyTaSignalsContext({ evidence: allNullPt1s, side: 'LONG', referencePrice: 100 })).toEqual(
      UNAVAILABLE_TA_SIGNALS_CONTEXT,
    )
    expect(classifyTaSignalsContext({ evidence: allNullPt1s, side: 'SHORT', referencePrice: 100 })).toEqual(
      UNAVAILABLE_TA_SIGNALS_CONTEXT,
    )

    const vwapBoth = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ vwap: { session: 100, w5m: 99.8 } }))],
        },
      }),
    )
    expect(classifyTaSignalsContext({ evidence: vwapBoth, side: 'LONG', referencePrice: 100.25 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondFiveMinuteVwapPosture: 'FAVORABLE_FAR',
      secondSessionVwapPosture: 'FAVORABLE',
    })
    expect(classifyTaSignalsContext({ evidence: vwapBoth, side: 'SHORT', referencePrice: 100.25 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondFiveMinuteVwapPosture: 'ADVERSE_FAR',
      secondSessionVwapPosture: 'ADVERSE',
    })

    const vwapSessionOnly = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ vwap: { session: 100, w5m: null } }))],
        },
      }),
    )
    expect(classifyTaSignalsContext({ evidence: vwapSessionOnly, side: 'LONG', referencePrice: 100.1 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondSessionVwapPosture: 'FAVORABLE_SLIGHT',
    })

    const bollOnly = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ boll: { mid: 100, upper: 101, lower: 99 } }))],
        },
      }),
    )
    expect(classifyTaSignalsContext({ evidence: bollOnly, side: 'LONG', referencePrice: 101.2 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondOscillatorPosture: 'OVEREXTENDED',
    })
    expect(classifyTaSignalsContext({ evidence: bollOnly, side: 'SHORT', referencePrice: 101.2 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondOscillatorPosture: 'UNSTRETCHED',
    })

    const emaUp = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ ema: { ema12: 101, ema26: 100 } }))],
        },
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: emaUp, side: 'LONG', referencePrice: 100 }).secondTrendConfirmation,
    ).toBe('CONFIRMING')
    expect(
      classifyTaSignalsContext({ evidence: emaUp, side: 'SHORT', referencePrice: 100 }).secondTrendConfirmation,
    ).toBe('OPPOSING')

    const macdDown = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ macd: { macd: -0.2, signal: -0.1, hist: -0.1 } }))],
        },
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: macdDown, side: 'LONG', referencePrice: 100 }).secondTrendConfirmation,
    ).toBe('OPPOSING')
    expect(
      classifyTaSignalsContext({ evidence: macdDown, side: 'SHORT', referencePrice: 100 }).secondTrendConfirmation,
    ).toBe('CONFIRMING')

    const trendMixed = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(
              makePt1sSignal({
                ema: { ema12: 101, ema26: 100 },
                macd: { macd: -0.2, signal: -0.1, hist: -0.1 },
              }),
            ),
          ],
        },
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: trendMixed, side: 'LONG', referencePrice: 100 }).secondTrendConfirmation,
    ).toBe('MIXED')

    const oscAgree = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ rsi14: 74, boll: { mid: 100, upper: 101, lower: 99 } }))],
        },
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: oscAgree, side: 'LONG', referencePrice: 100.8 }).secondOscillatorPosture,
    ).toBe('STRETCHED')

    const oscMixed = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ rsi14: 75, boll: { mid: 100, upper: 101, lower: 99 } }))],
        },
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: oscMixed, side: 'LONG', referencePrice: 100 }).secondOscillatorPosture,
    ).toBe('MIXED')

    const volHigh = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ volRealized: { w60s: 0.001 } }))],
        },
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: volHigh, side: 'LONG', referencePrice: 100 }).secondVolatilityState,
    ).toBe('HIGH')

    // PT1M consumed ONLY for fresh end-of-window imbalance; PT1M indicators MUST be ignored.
    const pt1mOnlyIndicators = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(
              makePt1mSignal({
                ema: { ema12: 120, ema26: 100 },
                macd: { macd: 1, signal: 0.5, hist: 0.5 },
                rsi14: 90,
                boll: { mid: 100, upper: 101, lower: 99 },
                vwap: { session: 90, w5m: 95 },
                volRealized: { w60s: 0.002 },
                imbalance: { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 900, askSz: 100 },
              }),
            ),
          ],
        },
      }),
    )
    expect(pt1mOnlyIndicators.pt1s).toBeNull()
    expect(pt1mOnlyIndicators.endDepthCadence).toBe('MINUTE')
    expect(classifyTaSignalsContext({ evidence: pt1mOnlyIndicators, side: 'LONG', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      endDepthBalance: 'FAVORABLE_HEAVY',
      endDepthCadence: 'MINUTE',
    })
    expect(classifyTaSignalsContext({ evidence: pt1mOnlyIndicators, side: 'SHORT', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      endDepthBalance: 'ADVERSE_HEAVY',
      endDepthCadence: 'MINUTE',
    })
  })

  test('consumes freshest eligible PT1S/PT1M end-depth with deterministic ties and no backfill', () => {
    const verifyBounds = {
      feed: 'iex',
      symbol: 'NVDA',
      sessionOpenAt: BASE_SESSION.sessionOpenAt,
      sessionCloseAt: BASE_SESSION.sessionCloseAt,
      windowEndAt: BASE_SESSION.windowEndAt,
      observedAt: BASE_SESSION.observedAt,
    }
    const bullImb = { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 900, askSz: 100 }
    const bearImb = { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 100, askSz: 900 }
    const leanBullImb = { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 700, askSz: 300 }

    // 1. PT1S-only end-depth (upstream #17945 NVDA missing-quote case) + LONG/SHORT symmetry.
    const freshPt1s = makePt1sSignal({
      seq: 301n,
      start: '2026-12-29T15:00:03.000Z',
      end: '2026-12-29T15:00:04.000Z',
      eventTs: '2026-12-29T15:00:04.000Z',
      ingestTs: '2026-12-29T15:00:04.500Z',
      imbalance: bullImb,
    })
    const pt1sOnly = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(freshPt1s, { offset: '1', sequence: 1 })],
        },
      }),
    )
    expect(pt1sOnly.pt1s?.imbalance).toEqual(bullImb)
    expect(pt1sOnly.pt1m).toBeNull()
    expect(pt1sOnly.endDepthCadence).toBe('SECOND')
    expect(verifyObservedTaSignalEvidence(pt1sOnly, verifyBounds)).toEqual(pt1sOnly)
    expect(classifyTaSignalsContext({ evidence: pt1sOnly, side: 'LONG', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      endDepthBalance: 'FAVORABLE_HEAVY',
      endDepthCadence: 'SECOND',
    })
    expect(classifyTaSignalsContext({ evidence: pt1sOnly, side: 'SHORT', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      endDepthBalance: 'ADVERSE_HEAVY',
      endDepthCadence: 'SECOND',
    })

    // 2. Fresher PT1S (15:00:04Z) beats older PT1M (15:00:00Z), independent of arrival order.
    const pt1mAtCut = makePt1mSignal({ seq: 302n, imbalance: bearImb })
    for (const records of [
      [makeRecord(pt1mAtCut, { offset: '1', sequence: 1 }), makeRecord(freshPt1s, { offset: '2', sequence: 2 })],
      [makeRecord(freshPt1s, { offset: '2', sequence: 2 }), makeRecord(pt1mAtCut, { offset: '1', sequence: 1 })],
    ]) {
      const both = Result.getOrThrow(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records },
        }),
      )
      expect(both.endDepthCadence).toBe('SECOND')
      expect(classifyTaSignalsContext({ evidence: both, side: 'LONG', referencePrice: 100 })).toEqual({
        ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
        endDepthBalance: 'FAVORABLE_HEAVY',
        endDepthCadence: 'SECOND',
      })
    }

    // 3. Fresher PT1M (15:00:00Z) beats older PT1S (14:59:59Z), independent of arrival order.
    const olderPt1s = makePt1sSignal({
      seq: 303n,
      start: '2026-12-29T14:59:58.000Z',
      end: '2026-12-29T14:59:59.000Z',
      eventTs: '2026-12-29T14:59:59.000Z',
      ingestTs: '2026-12-29T15:00:03.000Z',
      imbalance: bullImb,
    })
    for (const records of [
      [makeRecord(olderPt1s, { offset: '1', sequence: 1 }), makeRecord(pt1mAtCut, { offset: '2', sequence: 2 })],
      [makeRecord(pt1mAtCut, { offset: '2', sequence: 2 }), makeRecord(olderPt1s, { offset: '1', sequence: 1 })],
    ]) {
      const both = Result.getOrThrow(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records },
        }),
      )
      expect(both.endDepthCadence).toBe('MINUTE')
      expect(classifyTaSignalsContext({ evidence: both, side: 'LONG', referencePrice: 100 })).toEqual({
        ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
        endDepthBalance: 'ADVERSE_HEAVY',
        endDepthCadence: 'MINUTE',
      })
    }

    // 4. Exact windowEndNanos tie (15:00:00Z): PT1S wins deterministically over PT1M even with earlier ingest/offset.
    const tiedPt1s = makePt1sSignal({
      seq: 304n,
      start: '2026-12-29T14:59:59.000Z',
      end: '2026-12-29T15:00:00.000Z',
      eventTs: '2026-12-29T15:00:00.000Z',
      ingestTs: '2026-12-29T15:00:00.500Z',
      imbalance: leanBullImb,
    })
    const tiedPt1mLaterIngest = makePt1mSignal({
      seq: 999n,
      ingestTs: '2026-12-29T15:00:04.000Z',
      imbalance: bearImb,
    })
    for (const records of [
      [
        makeRecord(tiedPt1mLaterIngest, { offset: '50', sequence: 50 }),
        makeRecord(tiedPt1s, { offset: '1', sequence: 1 }),
      ],
      [
        makeRecord(tiedPt1s, { offset: '1', sequence: 1 }),
        makeRecord(tiedPt1mLaterIngest, { offset: '50', sequence: 50 }),
      ],
    ]) {
      const tied = Result.getOrThrow(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records },
        }),
      )
      expect(tied.endDepthCadence).toBe('SECOND')
      expect(classifyTaSignalsContext({ evidence: tied, side: 'LONG', referencePrice: 100 })).toEqual({
        ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
        endDepthBalance: 'FAVORABLE_LEAN',
        endDepthCadence: 'SECOND',
      })
    }

    // 5. Freshness boundary on PT1S imbalance: 31s stale ignored, 29s fresh accepted.
    const stalePt1sImb = makePt1sSignal({
      seq: 305n,
      start: '2026-12-29T14:59:33.000Z',
      end: '2026-12-29T14:59:34.000Z',
      eventTs: '2026-12-29T14:59:34.000Z',
      ingestTs: '2026-12-29T14:59:35.000Z',
      imbalance: bullImb,
    })
    const freshPt1sImb29s = makePt1sSignal({
      seq: 306n,
      start: '2026-12-29T14:59:35.000Z',
      end: '2026-12-29T14:59:36.000Z',
      eventTs: '2026-12-29T14:59:36.000Z',
      ingestTs: '2026-12-29T14:59:37.000Z',
      imbalance: bullImb,
    })
    expect(
      Result.getOrThrow(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: {
            topic: TA_SIGNALS_TOPIC,
            records: [makeRecord(stalePt1sImb, { offset: '1', sequence: 1 })],
          },
        }),
      ).endDepthCadence,
    ).toBe('UNAVAILABLE')
    expect(
      Result.getOrThrow(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: {
            topic: TA_SIGNALS_TOPIC,
            records: [makeRecord(freshPt1sImb29s, { offset: '2', sequence: 2 })],
          },
        }),
      ).endDepthCadence,
    ).toBe('SECOND')

    // 6. No earlier partial reconstruction on PT1S: newer PT1S with null imbalance MUST NOT backfill from older PT1S.
    const earlierPt1sWithImb = makePt1sSignal({
      seq: 307n,
      start: '2026-12-29T15:00:01.000Z',
      end: '2026-12-29T15:00:02.000Z',
      eventTs: '2026-12-29T15:00:02.000Z',
      ingestTs: '2026-12-29T15:00:02.500Z',
      imbalance: bullImb,
    })
    const newerPt1sNullImb = makePt1sSignal({
      seq: 308n,
      start: '2026-12-29T15:00:03.000Z',
      end: '2026-12-29T15:00:04.000Z',
      eventTs: '2026-12-29T15:00:04.000Z',
      ingestTs: '2026-12-29T15:00:04.500Z',
      imbalance: null,
    })
    const noBackfill = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(earlierPt1sWithImb, { offset: '1', sequence: 1 }),
            makeRecord(newerPt1sNullImb, { offset: '2', sequence: 2 }),
          ],
        },
      }),
    )
    expect(noBackfill.pt1s?.seq).toBe('308')
    expect(noBackfill.pt1s?.imbalance).toBeNull()
    expect(noBackfill.endDepthCadence).toBe('UNAVAILABLE')
    expect(classifyTaSignalsContext({ evidence: noBackfill, side: 'LONG', referencePrice: 100 })).toEqual(
      UNAVAILABLE_TA_SIGNALS_CONTEXT,
    )

    const fallbackToPt1m = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(earlierPt1sWithImb, { offset: '1', sequence: 1 }),
            makeRecord(newerPt1sNullImb, { offset: '2', sequence: 2 }),
            makeRecord(pt1mAtCut, { offset: '3', sequence: 3 }),
          ],
        },
      }),
    )
    expect(fallbackToPt1m.pt1s?.imbalance).toBeNull()
    expect(fallbackToPt1m.endDepthCadence).toBe('MINUTE')
    expect(classifyTaSignalsContext({ evidence: fallbackToPt1m, side: 'LONG', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      endDepthBalance: 'ADVERSE_HEAVY',
      endDepthCadence: 'MINUTE',
    })

    // 7. No resurrection on PT1M: newer PT1M revision with null imbalance supersedes earlier PT1M with imbalance.
    const earlierPt1mWithImb = makePt1mSignal({
      seq: 309n,
      ingestTs: '2026-12-29T15:00:01.000Z',
      imbalance: bullImb,
    })
    const newerPt1mNullImb = makePt1mSignal({
      seq: 310n,
      ingestTs: '2026-12-29T15:00:02.000Z',
      imbalance: null,
    })
    const noResurrection = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(earlierPt1mWithImb, { offset: '1', sequence: 1 }),
            makeRecord(newerPt1mNullImb, { offset: '2', sequence: 2 }),
          ],
        },
      }),
    )
    expect(noResurrection.pt1m).toBeNull()
    expect(noResurrection.endDepthCadence).toBe('UNAVAILABLE')

    // 8. One-sided / zero-size PT1S quote decodes cleanly, preserves indicators, and nulls end-depth.
    const oneSidedPt1s = makePt1sSignal({
      seq: 311n,
      start: '2026-12-29T15:00:03.000Z',
      end: '2026-12-29T15:00:04.000Z',
      eventTs: '2026-12-29T15:00:04.000Z',
      ingestTs: '2026-12-29T15:00:04.500Z',
      rsi14: 55,
      imbalance: { spread: 100, bidPx: 0, askPx: 100, bidSz: 0, askSz: 50 },
    })
    const zeroSizePt1s = makePt1sSignal({
      seq: 312n,
      start: '2026-12-29T15:00:03.000Z',
      end: '2026-12-29T15:00:04.000Z',
      eventTs: '2026-12-29T15:00:04.000Z',
      ingestTs: '2026-12-29T15:00:04.500Z',
      rsi14: 55,
      imbalance: { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 0, askSz: 50 },
    })
    for (const sig of [oneSidedPt1s, zeroSizePt1s]) {
      const ev = Result.getOrThrow(
        buildObservedTaSignalEvidenceFromManifest({
          ...BASE_SESSION,
          symbol: 'NVDA',
          manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(sig)] },
        }),
      )
      expect(ev.pt1s?.rsi14).toBe(55)
      expect(ev.pt1s?.imbalance).toBeNull()
      expect(ev.endDepthCadence).toBe('UNAVAILABLE')
      expect(classifyTaSignalsContext({ evidence: ev, side: 'LONG', referencePrice: 100 })).toEqual({
        ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
        secondOscillatorPosture: 'NEUTRAL',
      })
    }

    // 9. Malformed inputs remain rejected closed via verifyRecordedTaSignalReceipt.
    const badInputs = [
      makePt1sSignal({ seq: 313n, source: 'other' }),
      makePt1sSignal({
        seq: 314n,
        start: '2026-12-29T13:00:00.000Z',
        end: '2026-12-29T13:00:01.000Z',
        eventTs: '2026-12-29T13:00:01.000Z',
        ingestTs: '2026-12-29T13:00:01.500Z',
      }),
      makePt1sSignal({
        seq: 315n,
        imbalance: { spread: 0.01, bidPx: 100.02, askPx: 100.01, bidSz: 100, askSz: 100 },
      }),
      makePt1sSignal({
        seq: 316n,
        imbalance: { spread: 0.5, bidPx: 100, askPx: 100.01, bidSz: 100, askSz: 100 },
      }),
    ]
    for (const bad of badInputs) {
      expect(
        Result.isFailure(
          buildObservedTaSignalEvidenceFromManifest({
            ...BASE_SESSION,
            symbol: 'NVDA',
            manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(bad)] },
          }),
        ),
      ).toBe(true)
    }

    // 10. Tampered persisted evidence (v1, endDepthCadence, pt1s.imbalance, inverted Bollinger) rejected closed.
    expect(
      verifyObservedTaSignalEvidence({ ...pt1sOnly, schemaVersion: 'bayn.xenon-ta-signals-evidence.v1' }, verifyBounds),
    ).toBeUndefined()
    expect(verifyObservedTaSignalEvidence({ ...pt1sOnly, endDepthCadence: 'MINUTE' }, verifyBounds)).toBeUndefined()
    expect(
      verifyObservedTaSignalEvidence({ ...pt1sOnly, endDepthCadence: 'UNAVAILABLE' }, verifyBounds),
    ).toBeUndefined()
    expect(
      verifyObservedTaSignalEvidence(
        {
          ...pt1sOnly,
          pt1s: {
            ...pt1sOnly.pt1s!,
            imbalance: { spread: 0.01, bidPx: 100.05, askPx: 100.01, bidSz: 100, askSz: 100 },
          },
        },
        verifyBounds,
      ),
    ).toBeUndefined()
    expect(
      verifyObservedTaSignalEvidence(
        {
          ...pt1sOnly,
          pt1s: {
            ...pt1sOnly.pt1s!,
            boll: { mid: 100, upper: 99, lower: 101 },
          },
        },
        verifyBounds,
      ),
    ).toBeUndefined()
  })

  test('grounds all 7 taSignals fields on 5 non-overlapping axes within byte budget and lint rules', () => {
    const taKeys = Object.keys(TaSignalsContextSchema.fields)
    expect(taKeys.length).toBe(7)
    expect(Object.keys(V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER).sort()).toEqual(taKeys.toSorted())
    expect(V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES.length).toBe(5)
    expect(new Set(V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES).size).toBe(5)
    expect(V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER).toEqual({
      secondFiveMinuteVwapPosture: names.vwapPosture,
      secondSessionVwapPosture: names.vwapPosture,
      secondTrendConfirmation: names.favorableExcursion,
      secondOscillatorPosture: names.exhaustionChase,
      secondVolatilityState: names.tapeRegime,
      endDepthBalance: names.tapeQuality,
      endDepthCadence: names.tapeQuality,
    })

    const isTaContext = Schema.is(TaSignalsContextSchema)
    expect(isTaContext({ ...sampleTaSignals, endDepthBalance: 'UNAVAILABLE' })).toBe(false)
    expect(isTaContext({ ...sampleTaSignals, endDepthCadence: 'UNAVAILABLE' })).toBe(false)
    expect(isTaContext(UNAVAILABLE_TA_SIGNALS_CONTEXT)).toBe(true)
    expect(isTaContext(sampleTaSignals)).toBe(true)

    const bannedPatterns = [
      /likely to touch/i,
      /how liquid/i,
      /tape readability/i,
      /\bpredict\b/i,
      /\bforecast\b/i,
      /[0-9]/,
    ]
    const nonOwners = Object.values(names).filter((n) => !V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES.includes(n))

    for (const side of ['LONG', 'SHORT'] as const) {
      const questions = buildV60OrderFlowXenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET')
      expect(Object.keys(questions).length).toBe(12)
      for (const owner of V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES) {
        expect(questions[owner]?.instructions.inspect).toContain(TA_PATH)
        expect(questions[owner]?.instructions.inspect.length).toBeLessThanOrEqual(4)
      }
      for (const nonOwner of nonOwners) {
        expect(JSON.stringify(questions[nonOwner])).not.toContain('candidate.taSignals')
      }
    }

    for (const tag of V59_XENON_ORDER_TAGS) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const built = Result.getOrThrow(
          buildV59XenonJevRequest({
            features: makeFeatures(tag, side, baseObserved, sampleTaSignals),
            pngBase64: renderedChart.dataBase64,
            pngHash: renderedChart.pngHash,
            questionSet: 'v60_order_flow',
          }),
        )
        const compact = Result.getOrThrow(
          buildV59XenonJevRequestCompact({
            features: makeFeatures(tag, side, baseObserved, sampleTaSignals),
            pngBase64: renderedChart.dataBase64,
            pngHash: renderedChart.pngHash,
            questionSet: 'v60_order_flow',
          }),
        )
        expect(compact.request).toEqual(built.request)
        expect(compact.requestHash).toBe(built.requestHash)
        expect(built.questionCount).toBe(12)
        expect(lintV59XenonJevRequest(built.request)).toEqual([])
        expect(Buffer.byteLength(JSON.stringify(built.request.state.candidate.taSignals), 'utf8')).toBeLessThanOrEqual(
          TA_SIGNALS_CONTEXT_MAX_BYTES,
        )
        expect(Buffer.byteLength(JSON.stringify(built.request.state), 'utf8')).toBeLessThanOrEqual(
          SINGLE_STAGE_MAX_STATE_BYTES,
        )
        expect(Buffer.byteLength(JSON.stringify(built.request), 'utf8')).toBeLessThanOrEqual(
          SINGLE_STAGE_MAX_WIRE_BYTES,
        )

        const texts = collectQuestionStrings(built.request.questions)
        for (const text of texts) {
          for (const pattern of bannedPatterns) expect(pattern.test(text)).toBe(false)
          for (const key of taKeys) expect(text).not.toContain(key)
        }

        const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request))
        expect(lintV59XenonJevRequest(reversed.request)).toEqual([])
        expect(reversed.requestHash).toBe(built.requestHash)
        expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)
      }
    }

    const built = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', baseObserved, sampleTaSignals),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v60_order_flow',
      }),
    )
    const favQ = built.request.questions[names.favorableExcursion]!
    expect(
      lintV59XenonJevRequest({
        ...built.request,
        questions: {
          ...built.request.questions,
          [names.favorableExcursion]: {
            ...favQ,
            instructions: { ...favQ.instructions, inspect: ['`chart`', '`candidate.observedMarket`'] },
          },
        },
      }).some((i) => i.code === 'inspect_path' && i.path === `$.questions.${names.favorableExcursion}`),
    ).toBe(true)

    const regimeQ = built.request.questions[names.tapeRegime]!
    expect(
      lintV59XenonJevRequest({
        ...built.request,
        questions: {
          ...built.request.questions,
          [names.tapeRegime]: {
            ...regimeQ,
            instructions: {
              question:
                'Which tape regime best fits the latest completed candles in `chart` given `candidate.observedMarket`?',
              inspect: ['`chart`', '`candidate.observedMarket`'],
              focus: 'Use available band width, realized volatility, path efficiency.',
            },
          },
        },
      }).some((i) => i.code === 'ta_signals_grounding' && i.path === `$.questions.${names.tapeRegime}`),
    ).toBe(true)

    const corridorQ = built.request.questions[names.corridorClarity]!
    expect(
      lintV59XenonJevRequest({
        ...built.request,
        questions: {
          ...built.request.questions,
          [names.corridorClarity]: {
            ...corridorQ,
            instructions: {
              ...corridorQ.instructions,
              inspect: ['`chart`', TA_PATH],
              focus: `Check ${TA_PATH} for extra votes.`,
            },
          },
        },
      }).some((i) => i.code === 'ta_signals_overlap' && i.path === `$.questions.${names.corridorClarity}`),
    ).toBe(true)

    const missingState = structuredClone(built.request)
    Reflect.deleteProperty(missingState.state.candidate, 'taSignals')
    expect(
      lintV59XenonJevRequest(missingState).some(
        (i) => i.code === 'state_path' && i.path === `$.questions.${names.tapeRegime}`,
      ),
    ).toBe(true)

    const mismatchedCadence = structuredClone(built.request)
    record(mismatchedCadence.state.candidate.taSignals)['endDepthCadence'] = 'UNAVAILABLE'
    expect(
      lintV59XenonJevRequest(mismatchedCadence).some(
        (i) => i.code === 'ta_signals_state' && i.path === '$.state.candidate.taSignals',
      ),
    ).toBe(true)
  })

  test('verifies sealed request round-trip, tamper rejection, adverse vetoes, and protocol version isolation', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
    })

    const offBatch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_OFF_FLAGS })
    for (const candidate of offBatch.plan.candidates) {
      if (candidate.status !== JevCandidatePlanStatus.Requested) continue
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(candidate.request.request))
      expect(built.jevRequest.state.candidate.taSignals).toBeUndefined()
      expect(record(candidate.request.request.numericalState['candidate'])['taSignalEvidence']).toBeUndefined()
    }

    const onBatch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
    const amdReq = onBatch.plan.candidates.find((c) => c.symbol === 'AMD')!
    if (amdReq.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD requested')
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdReq.request.request))
    expect(built.jevRequest.state.candidate.taSignals).toEqual(UNAVAILABLE_TA_SIGNALS_CONTEXT)
    expect(built.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
    expect(
      verifyObservedTaSignalEvidence(record(amdReq.request.request.numericalState['candidate'])['taSignalEvidence'], {
        feed: 'iex',
        symbol: 'AMD',
        sessionOpenAt: fixture.query.rangeStartAt,
        sessionCloseAt: new Date(Date.parse(fixture.query.rangeStartAt) + 390 * 60_000).toISOString(),
        windowEndAt: fixture.query.rangeEndAt,
        observedAt: fixture.observedAt,
      }),
    ).toBeDefined()

    const tamperedEvidence = structuredClone(amdReq.request.request)
    record(record(tamperedEvidence.numericalState['candidate'])['taSignalEvidence'])['symbol'] = 'MSFT'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedEvidence))).toBe(true)

    const tamperedContext = structuredClone(amdReq.request.request)
    record(record(tamperedContext.numericalState['xenonCandidate'])['featureInputs'])['taSignals'] = sampleTaSignals
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedContext))).toBe(true)

    const okResp = makeV59Response(built.jevRequest)
    expect(Result.isSuccess(decodeV59JevResponse(built.jevRequest, okResp))).toBe(true)
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60OrderFlowDocument,
        request: built.jevRequest,
        rawResponse: okResp,
        symbol: 'AMD',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(true)

    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60OrderFlowDocument,
        request: built.jevRequest,
        rawResponse: makeV59Response(built.jevRequest, { exhaustionChase: 0.85 }),
        symbol: 'AMD',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'RED_FLAG_VETO' })

    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: makeFeatures('P2_MID_SEMI', 'LONG', baseObserved, sampleTaSignals),
          pngBase64: renderedChart.dataBase64,
          pngHash: renderedChart.pngHash,
          questionSet: 'v60',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: makeFeatures('P2_MID_SEMI', 'LONG', undefined, sampleTaSignals),
          pngBase64: renderedChart.dataBase64,
          pngHash: renderedChart.pngHash,
          questionSet: 'v59',
        }),
      ),
    ).toBe(true)
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV59Document,
        request: built.jevRequest,
        rawResponse: okResp,
        symbol: 'AMD',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60Document,
        request: built.jevRequest,
        rawResponse: okResp,
        symbol: 'AMD',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')

    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60OrderFlowXenonQuestionSetFingerprint).not.toBe(v60XenonQuestionSetFingerprint)
    expect(v60OrderFlowXenonJevPolicyHash).not.toBe(v60XenonJevPolicyHash)
    expect(JSON.stringify(buildV60XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET'))).not.toContain(
      'candidate.taSignals',
    )
  })

  test('combined cold replay: real Avro TA signals + optional SPY technical + #17779 priorSessionPrices', () => {
    const retFor = (symbol: string) =>
      symbol === 'SMH' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15

    const fixture = makeObservedEntryFixture({
      minute: 60,
      retFor,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
      patchCut: (cut, { query, observedAt }) => {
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
        const msftBars = [...(cut.projection.bars.get('MSFT') ?? [])].map((b) => b.value)
        const spyBars = [...(cut.projection.bars.get('SPY') ?? [])].map((b) => b.value)
        const smhClose = smhBars.at(-1)!.close
        const msftClose = msftBars.at(-1)!.close
        const spyCloseMicros = Math.round(spyBars.at(-1)!.close * 1_000_000)

        const smhTech = buildTechnicalForBars(query, 'SMH', smhBars, String(Math.round((smhClose - 1.5) * 1_000_000)))
        const spyTech = buildTechnicalForBars(query, 'SPY', spyBars, String(spyCloseMicros - 2_000_000))

        const windowEndMs = Date.parse(query.rangeEndAt)
        const observedMs = Date.parse(observedAt)
        const pt1sEnd = query.rangeEndAt
        const pt1sStart = new Date(windowEndMs - 1_000).toISOString()
        const pt1mEnd = query.rangeEndAt
        const pt1mStart = new Date(windowEndMs - 60_000).toISOString()

        const smhQuote = quotes.get('SMH')?.value
        const bidPx = smhQuote?.bidPrice ?? smhClose - 0.01
        const askPx = smhQuote?.askPrice ?? smhClose + 0.01
        const smhMid = 0.5 * (bidPx + askPx)
        const msftMid = msftClose

        return attachTechnicalAndTaToCut(
          baseCut,
          query,
          observedAt,
          [smhTech, spyTech],
          [
            {
              symbol: 'SMH',
              availableAtMs: observedMs - 500,
              value: encodeRealTaSignalBase64({
                symbol: 'SMH',
                seq: 42n,
                size: 'PT1S',
                start: pt1sStart,
                end: pt1sEnd,
                ingestTs: pt1sEnd,
                vwap: { session: smhMid * 0.998, w5m: smhMid * 0.995 },
                ema: { ema12: smhMid * 1.002, ema26: smhMid * 0.999 },
                macd: { macd: 0.15, signal: 0.08, hist: 0.07 },
                rsi14: 55,
                boll: { mid: smhMid, upper: smhMid * 1.01, lower: smhMid * 0.99 },
                volRealized: { w60s: 0.0002 },
                imbalance: {
                  spread: Number((askPx - bidPx).toFixed(6)),
                  bidPx,
                  askPx,
                  bidSz: 900,
                  askSz: 100,
                },
              }),
            },
            {
              symbol: 'SMH',
              availableAtMs: observedMs - 400,
              value: encodeRealTaSignalBase64({
                symbol: 'SMH',
                seq: 43n,
                size: 'PT1M',
                start: pt1mStart,
                end: pt1mEnd,
                ingestTs: pt1mEnd,
                imbalance: {
                  spread: Number((askPx - bidPx).toFixed(6)),
                  bidPx,
                  askPx,
                  bidSz: 100,
                  askSz: 900,
                },
              }),
            },
            {
              symbol: 'MSFT',
              availableAtMs: observedMs - 300,
              value: encodeRealTaSignalBase64({
                symbol: 'MSFT',
                seq: 44n,
                size: 'PT1S',
                start: pt1sStart,
                end: pt1sEnd,
                ingestTs: pt1sEnd,
                vwap: { session: msftMid * 0.999, w5m: null },
              }),
            },
          ],
        )
      },
    })

    // 1. Streaming snapshot + cold snapshot replay round-trip preserve real Avro TA receipts and optional SPY tech.
    const snapshot = fixture.snapshot
    expect(snapshot.quotes.some((q) => q.symbol === 'SPY')).toBe(false)
    expect(snapshot.manifest.streaming.technical?.features.map((f) => f.value.material.symbol)).toContain('SPY')
    expect(snapshot.manifest.streaming.taSignals?.records).toHaveLength(3)
    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    const replayedSnap = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
    expect(replayedSnap.manifest.contentHash).toBe(snapshot.manifest.contentHash)

    // 2. Attach #17779 priorSessionPrices via xenonHistory into an owned observation and cold-replay it.
    const basePayload = fixture.observation.payload
    const prior = basePayload.xenonHistory!.at(-1)!
    const priorDay = prior.sessionDate
    const priorSmh = prior.symbols['SMH']!
    const priorOpen = 90
    const ownedWithAll = Result.getOrThrow(
      makeOwnedJevObservation({
        cycleId: basePayload.cycleId,
        authorityGenerationHash: basePayload.authorityGenerationHash,
        portfolio: basePayload.portfolio,
        protocol: candidateJevProtocolV60OrderFlowDocument,
        snapshot,
        ...(basePayload.equityShortEligibility === undefined
          ? {}
          : { equityShortEligibility: basePayload.equityShortEligibility }),
        xenonHistory: [
          ...basePayload.xenonHistory!.slice(0, -1),
          {
            sessionDate: priorDay,
            symbols: {
              ...prior.symbols,
              SMH: {
                ...priorSmh,
                open: priorOpen,
              },
            },
          },
        ],
      }),
    )
    const coldObs = Result.getOrThrow(
      reproduceJevCandidateObservation(JSON.parse(JSON.stringify(ownedWithAll.payload))),
    )
    expect(coldObs.contentHash).toBe(ownedWithAll.verified.contentHash)

    // 3. Batch prepare + cold batch reproduce.
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(ownedWithAll, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatch(structuredClone(ownedWithAll.payload), structuredClone(batch.plan), {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ).batchId,
    ).toBe(batch.plan.batchId)

    // 4. Unified SMH request carries all 3 feature families simultaneously within byte limits.
    const smhReq = buildObservedCandidateRequest(coldObs, OBSERVED_ON_FLAGS, 'SMH')
    const built = smhReq.built
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    expect(built.jevRequest.state.candidate.marketContext).toMatchObject({
      overnightVsPriorIntraday: 'LOWER',
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_FAVORABLE',
    })
    expect(built.jevRequest.state.candidate.taSignals).toEqual({
      secondFiveMinuteVwapPosture: 'FAVORABLE_FAR',
      secondSessionVwapPosture: 'FAVORABLE',
      secondTrendConfirmation: 'CONFIRMING',
      secondOscillatorPosture: 'NEUTRAL',
      secondVolatilityState: 'NORMAL',
      endDepthBalance: 'FAVORABLE_HEAVY',
      endDepthCadence: 'SECOND',
    })
    expect(Buffer.byteLength(JSON.stringify(built.jevRequest.state.candidate.taSignals), 'utf8')).toBeLessThanOrEqual(
      TA_SIGNALS_CONTEXT_MAX_BYTES,
    )
    expect(Buffer.byteLength(JSON.stringify(built.jevRequest.state), 'utf8')).toBeLessThanOrEqual(
      SINGLE_STAGE_MAX_STATE_BYTES,
    )
    expect(Buffer.byteLength(JSON.stringify(built.jevRequest), 'utf8')).toBeLessThanOrEqual(SINGLE_STAGE_MAX_WIRE_BYTES)

    // Tampering with populated pt1s, pt1s.imbalance, pt1m, endDepthCadence, taSignals, benchmarkTechnical, or overnightVsPriorIntraday fails closed.
    const tamperedPt1s = structuredClone(smhReq.entryInput.input)
    record(record(record(tamperedPt1s.numericalState['candidate'])['taSignalEvidence'])['pt1s'])['rsi14'] = 95
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedPt1s))).toBe(true)

    const tamperedPt1sImb = structuredClone(smhReq.entryInput.input)
    record(
      record(record(record(tamperedPt1sImb.numericalState['candidate'])['taSignalEvidence'])['pt1s'])['imbalance'],
    )['bidSz'] = 10
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedPt1sImb))).toBe(true)

    // PT1S wins the tie, so an invalid PT1M imbalance still fails schema verification closed.
    const tamperedPt1m = structuredClone(smhReq.entryInput.input)
    record(record(record(record(tamperedPt1m.numericalState['candidate'])['taSignalEvidence'])['pt1m'])['imbalance'])[
      'bidSz'
    ] = -1
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedPt1m))).toBe(true)

    const tamperedEvidenceCadence = structuredClone(smhReq.entryInput.input)
    record(record(tamperedEvidenceCadence.numericalState['candidate'])['taSignalEvidence'])['endDepthCadence'] =
      'MINUTE'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedEvidenceCadence))).toBe(true)

    const tamperedContextCadence = structuredClone(smhReq.entryInput.input)
    record(record(record(tamperedContextCadence.numericalState['xenonCandidate'])['featureInputs'])['taSignals'])[
      'endDepthCadence'
    ] = 'MINUTE'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedContextCadence))).toBe(true)

    const tamperedSpy = structuredClone(smhReq.entryInput.input)
    record(tamperedSpy.numericalState['benchmarkTechnical'])['vwapSessionPriceMicros'] = '999999999999'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedSpy))).toBe(true)

    const tamperedOvernight = structuredClone(smhReq.entryInput.input)
    record(record(record(tamperedOvernight.numericalState['xenonCandidate'])['featureInputs'])['marketContext'])[
      'overnightVsPriorIntraday'
    ] = 'HIGHER'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedOvernight))).toBe(true)

    const okResp = makeV59Response(built.jevRequest)
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60OrderFlowDocument,
        request: built.jevRequest,
        rawResponse: okResp,
        symbol: 'SMH',
        tag: smhReq.context.order.tag as XenonOrderTag,
        side: smhReq.context.order.side,
      }).admitted,
    ).toBe(true)
  }, 30_000)

  test('non-NVDA supplemental symbols (INTC, QQQ) populate full PT1S Jev fields and degrade cleanly after quiet gaps', () => {
    const fullIntc = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'INTC',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(
              makePt1sSignal({
                symbol: 'INTC',
                seq: 301n,
                vwap: { session: 24.9, w5m: 24.95 },
                ema: { ema12: 25.05, ema26: 24.98 },
                macd: { macd: 0.07, signal: 0.03, hist: 0.04 },
                rsi14: 61,
                boll: { mid: 25.0, upper: 25.2, lower: 24.8 },
                volRealized: { w60s: 0.0002 },
                imbalance: { spread: 0.01, bidPx: 25.0, askPx: 25.01, bidSz: 900, askSz: 100 },
              }),
            ),
          ],
        },
      }),
    )
    expect(classifyTaSignalsContext({ evidence: fullIntc, side: 'LONG', referencePrice: 25.02 })).toEqual({
      secondFiveMinuteVwapPosture: 'FAVORABLE',
      secondSessionVwapPosture: 'FAVORABLE_FAR',
      secondTrendConfirmation: 'CONFIRMING',
      secondOscillatorPosture: 'NEUTRAL',
      secondVolatilityState: 'NORMAL',
      endDepthBalance: 'FAVORABLE_HEAVY',
      endDepthCadence: 'SECOND',
    })
    expect(classifyTaSignalsContext({ evidence: fullIntc, side: 'SHORT', referencePrice: 25.02 })).toEqual({
      secondFiveMinuteVwapPosture: 'ADVERSE',
      secondSessionVwapPosture: 'ADVERSE_FAR',
      secondTrendConfirmation: 'OPPOSING',
      secondOscillatorPosture: 'NEUTRAL',
      secondVolatilityState: 'NORMAL',
      endDepthBalance: 'ADVERSE_HEAVY',
      endDepthCadence: 'SECOND',
    })

    const postGapQqq = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'QQQ',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(
              makePt1sSignal({
                symbol: 'QQQ',
                seq: 302n,
                vwap: { session: 500.0, w5m: 500.5 },
                imbalance: { spread: 0.02, bidPx: 500.99, askPx: 501.01, bidSz: 200, askSz: 800 },
              }),
            ),
          ],
        },
      }),
    )
    expect(classifyTaSignalsContext({ evidence: postGapQqq, side: 'SHORT', referencePrice: 501.0 })).toEqual({
      secondFiveMinuteVwapPosture: 'ADVERSE_SLIGHT',
      secondSessionVwapPosture: 'ADVERSE',
      secondTrendConfirmation: 'UNAVAILABLE',
      secondOscillatorPosture: 'UNAVAILABLE',
      secondVolatilityState: 'UNAVAILABLE',
      endDepthBalance: 'FAVORABLE_HEAVY',
      endDepthCadence: 'SECOND',
    })
  })
})

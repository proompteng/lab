import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { compactStreamingProjection } from '../market-data/streaming/query-cut'
import { constructStreamingSnapshot, hftOfiBucketsForSnapshot } from '../market-data/streaming/snapshot'
import { quantityScale } from '../quantity'
import { JevCandidatePlanStatus, jevBatchQuestionSetHash } from './batch'
import { decideJevEntry, JevEntryTargetSchema, withVerifiedJevTargetCapture } from './decision'
import { prepareEntryInferenceInput, type EntryInferenceInput } from './entry-inference-input'
import {
  evaluateHftOfiGate,
  HftOfiMissingDataBehavior,
  HftOfiSide,
  type HftOfiQuoteBucket,
  type HftOfiTradeBucket,
} from './hft-ofi-gate'
import { makeJevObservation, makeOwnedJevObservation, reproduceJevCandidateObservation } from './observation'
import { hftOfiGatePolicyForProtocol } from './v47-equity-policy'
import {
  canSelectXenonTripleRisk,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  decodeChartJevProtocol,
  matchesQualifyingJevProtocolIdentity,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicy,
  v60OrderFlowEquityPolicyHash,
} from './protocol'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { reproduceJevRequestFromObservation, reproduceJevTradingSignalBatchEvidence } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  buildV59XenonJevRequest,
  buildV60OrderFlowXenonQuestions,
  buildV60XenonQuestions,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  tapeContextWithOrderFlowForCandidate,
  tapeContextWithOrderFlowFromEvidence,
  v60OrderFlowXenonJevPolicyHash,
  v60OrderFlowXenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonDirection,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  prepareObservedBatchRequests,
  sampleXenonChart,
  type StreamingFixtureCut,
  type StreamingFixtureQuery,
} from './xenon-observed.test-support'
import {
  XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION,
  XENON_ORDER_FLOW_BUCKET_DURATION_MS,
  XENON_ORDER_FLOW_LOOKBACK_BUCKETS,
  buildCompleted5sOrderFlowEvidence,
  classifyCompleted5sOrderFlow,
  compactCompleted5sSymbolBuckets,
  verifyCompleted5sOrderFlowEvidence,
} from './xenon-order-flow'
import { TAPE_CONTEXT_MAX_BYTES, UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './xenon-tape-context'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { captureXenonWire } from './xenon-wire.test-support'
import { makeJevEntryQuery } from './observation-query'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { xenonOpeningPortfolioAt } from './native.test-support'

const record = (value: unknown) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected object')
  return value as Record<string, unknown>
}

const makeQuoteBucket = (
  symbol: string,
  bucketStartAt: string,
  cksOfiAtoms: string,
  lastBidSizeAtoms = '100',
  lastAskSizeAtoms = '100',
  overrides: Partial<HftOfiQuoteBucket> = {},
): HftOfiQuoteBucket => ({
  symbol,
  bucketStartAt,
  lastBidPriceMicros: '100000000',
  lastAskPriceMicros: '100010000',
  lastBidSizeAtoms,
  lastAskSizeAtoms,
  cksOfiAtoms,
  ...overrides,
})

const makeTradeBucket = (
  symbol: string,
  bucketStartAt: string,
  volumeAtoms: string,
  uptickVolumeAtoms: string,
  downtickVolumeAtoms: string,
  overrides: Partial<HftOfiTradeBucket> = {},
): HftOfiTradeBucket => ({
  symbol,
  bucketStartAt,
  volumeAtoms,
  uptickVolumeAtoms,
  downtickVolumeAtoms,
  ...overrides,
})

const makeObservedFlowFixture = (options: {
  readonly protocolDocument:
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV60OrderFlowDocument
  readonly minute?: number
  readonly extraBuckets?: (ctx: {
    readonly observedAt: string
    readonly cut: StreamingFixtureCut
    readonly query: StreamingFixtureQuery
    readonly bars: readonly ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number][]
    readonly startMs: number
    readonly endMs: number
  }) => StreamingFixtureCut
}) =>
  makeObservedEntryFixture({
    minute: options.minute ?? 180,
    protocolDocument: options.protocolDocument as typeof candidateJevProtocolV60Document,
    ...(options.extraBuckets === undefined ? {} : { patchCut: (cut, ctx) => options.extraBuckets!({ ...ctx, cut }) }),
  })

const buildCompactedFlowCut = (
  cut: StreamingFixtureCut,
  query: StreamingFixtureQuery,
  observedAt: string,
  orderedBars: readonly ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number][],
  symbolTicks: Readonly<
    Record<
      string,
      {
        readonly direction: 'UP' | 'DOWN' | 'FLAT'
        readonly sizeMultiplier?: number
        readonly quotesOnly?: boolean
      }
    >
  >,
): StreamingFixtureCut => {
  const endMs = Date.parse(query.rangeEndAt)
  const observedMs = Date.parse(observedAt)
  const rawQuotes = [...cut.projection.quoteHistory.entries()].flatMap(([, list]) => list.map((e) => e.value))
  const rawTrades = [...cut.projection.tradeHistory.entries()].flatMap(([, list]) => list.map((e) => e.value))
  let nextQuoteOffset = 0
  const quotes = rawQuotes.flatMap((q) => {
    const spec = symbolTicks[q.symbol]
    if (spec === undefined) return [{ ...q, sourceOffset: String(nextQuoteOffset++) }]
    const mult = spec.sizeMultiplier ?? 1
    const t0 = new Date(endMs - 14_500).toISOString()
    const t1 = new Date(endMs - 9_500).toISOString()
    const t2 = new Date(endMs - 4_500).toISOString()
    const baseBid = q.bidSize
    const baseAsk = q.askSize
    const s1 =
      spec.direction === 'UP'
        ? { bidSize: (baseBid + 200) * mult, askSize: Math.max(1, baseAsk - 100) * mult }
        : spec.direction === 'DOWN'
          ? { bidSize: Math.max(1, baseBid - 100) * mult, askSize: (baseAsk + 200) * mult }
          : { bidSize: baseBid * mult, askSize: baseAsk * mult }
    const s2 =
      spec.direction === 'UP'
        ? { bidSize: (baseBid + 400) * mult, askSize: Math.max(1, baseAsk - 200) * mult }
        : spec.direction === 'DOWN'
          ? { bidSize: Math.max(1, baseBid - 200) * mult, askSize: (baseAsk + 400) * mult }
          : { bidSize: baseBid * mult, askSize: baseAsk * mult }
    return [
      {
        ...q,
        sourceOffset: String(nextQuoteOffset++),
        eventAt: t0,
        ingestedAt: t0,
        bidSize: baseBid * mult,
        askSize: baseAsk * mult,
      },
      { ...q, sourceOffset: String(nextQuoteOffset++), eventAt: t1, ingestedAt: t1, ...s1 },
      { ...q, sourceOffset: String(nextQuoteOffset++), eventAt: t2, ingestedAt: t2, ...s2 },
      {
        ...q,
        sourceOffset: String(nextQuoteOffset++),
        eventAt: new Date(observedMs - 500).toISOString(),
        ingestedAt: new Date(observedMs - 400).toISOString(),
        ...s2,
      },
    ]
  })
  let nextTradeOffset = 0
  const trades = rawTrades.flatMap((t) => {
    const spec = symbolTicks[t.symbol]
    if (spec === undefined) return [{ ...t, sourceOffset: String(nextTradeOffset++) }]
    const mult = spec.sizeMultiplier ?? 1
    if (spec.quotesOnly === true) {
      const openBucketAt = new Date(observedMs - 500).toISOString()
      return [{ ...t, sourceOffset: String(nextTradeOffset++), eventAt: openBucketAt, ingestedAt: openBucketAt }]
    }
    const t0 = new Date(endMs - 14_500).toISOString()
    const t1 = new Date(endMs - 9_500).toISOString()
    const t2 = new Date(endMs - 4_500).toISOString()
    const p0 = t.price
    const step = spec.direction === 'UP' ? 0.05 : spec.direction === 'DOWN' ? -0.05 : 0
    return [
      { ...t, sourceOffset: String(nextTradeOffset++), eventAt: t0, ingestedAt: t0, price: p0, size: 100 * mult },
      {
        ...t,
        sourceOffset: String(nextTradeOffset++),
        eventAt: t1,
        ingestedAt: t1,
        price: p0 + step,
        size: 300 * mult,
      },
      {
        ...t,
        sourceOffset: String(nextTradeOffset++),
        eventAt: t2,
        ingestedAt: t2,
        price: p0 + 2 * step,
        size: 500 * mult,
      },
    ]
  })
  const rebuilt = streamingFixtureFromRaw({ bars: orderedBars, quotes, trades }, query)
  const projection = Result.getOrThrow(compactStreamingProjection(rebuilt.cut, query))
  return { ...rebuilt.cut, projection }
}

const makeRawEntryCutWithFlow = (firstIngestedAt?: string) => {
  const protocol = Result.getOrThrow(decodeChartJevProtocol(candidateJevProtocolV59Document))
  const observedAt = '2026-09-04T13:32:01.000Z'
  const { calendar, sessionDate, archiveWatermarks } = streamingFixtureRequest()
  const query = makeJevEntryQuery({
    protocol,
    calendar,
    sessionDate,
    observedAtMs: Date.parse(observedAt),
    candidates: ['NVDA'],
  })
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...query, archiveWatermarks })
  const quote = raw.quotes.find((row) => row.symbol === 'NVDA')!
  const trade = raw.trades.find((row) => row.symbol === 'NVDA')!
  const first = {
    sourceOffset: '0',
    eventAt: '2026-09-04T13:31:54.500Z',
    ingestedAt: firstIngestedAt ?? '2026-09-04T13:31:54.600Z',
  }
  const second = { sourceOffset: '1', eventAt: '2026-09-04T13:31:59.999999999Z', ingestedAt: query.rangeEndAt }
  const { cut } = streamingFixtureFromRaw(
    {
      bars: raw.bars,
      quotes: [
        { ...quote, ...first, bidSize: 90 },
        { ...quote, ...second },
        { ...quote, sourceOffset: '2' },
      ],
      trades: [
        { ...trade, ...first, price: 99 },
        { ...trade, ...second },
        { ...trade, sourceOffset: '2' },
      ],
    },
    query,
  )
  const projection = Result.getOrThrow(compactStreamingProjection(cut, query))
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(structuredClone({ ...cut, projection }), query))
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  return {
    observedAt,
    query,
    snapshot,
    portfolio,
    baseInput: {
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      snapshot,
      ...v59SessionFixture(
        protocol.candidateSymbols,
        portfolio.brokerState.account.accountId,
        observedAt,
        Date.parse(query.rangeStartAt),
        true,
      ),
    },
  }
}

describe('V60 completed 5s order-flow Jev integration', () => {
  test('reproduces prior V59/V60 skip vs successor automatic capture and pinned identity preservation', () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60OrderFlowEquityPolicyHash).not.toBe(v60EquityPolicyHash)
    expect(v60OrderFlowXenonJevPolicyHash).not.toBe(v60XenonJevPolicyHash)
    expect(v60OrderFlowXenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(candidateJevProtocolV60OrderFlowIdentity.equityPolicyHash).toBe(v60OrderFlowEquityPolicyHash)
    expect(candidateJevProtocolV60OrderFlowIdentity.protocolHash).not.toBe(
      Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV60Document)),
    )
    expect(
      matchesQualifyingJevProtocolIdentity(
        candidateJevProtocolV60OrderFlowDocument,
        candidateJevProtocolV60OrderFlowIdentity.protocolHash,
      ),
    ).toBe(true)
    expect(canSelectXenonTripleRisk(candidateJevProtocolV60OrderFlowDocument)).toBe(true)
    expect(v60OrderFlowEquityPolicy.candidateContext.openingPairSleeveFamily).toBe('OPENING_MOMENTUM_PAIR')
    expect(hftOfiGatePolicyForProtocol(candidateJevProtocolV60OrderFlowDocument)).toBeUndefined()

    const { baseInput, snapshot } = makeRawEntryCutWithFlow()
    expect(snapshot.quotes).toHaveLength(1)
    expect(snapshot.trades).toHaveLength(1)
    const attached = hftOfiBucketsForSnapshot(snapshot)
    expect(attached?.['NVDA']?.quoteBuckets).toHaveLength(2)
    expect(attached?.['NVDA']?.tradeBuckets).toHaveLength(2)

    const v59Obs = Result.getOrThrow(
      makeOwnedJevObservation({ ...baseInput, protocol: candidateJevProtocolV59Document }),
    )
    expect(v59Obs.payload).not.toHaveProperty('hftOfiBuckets')

    const v60Obs = Result.getOrThrow(
      makeOwnedJevObservation({ ...baseInput, protocol: candidateJevProtocolV60Document }),
    )
    expect(v60Obs.payload).not.toHaveProperty('hftOfiBuckets')

    const flowObs = Result.getOrThrow(
      makeOwnedJevObservation({ ...baseInput, protocol: candidateJevProtocolV60OrderFlowDocument }),
    )
    expect(flowObs.payload.hftOfiBuckets?.['NVDA']?.quoteBuckets).toHaveLength(2)
    expect(flowObs.payload.hftOfiBuckets?.['NVDA']?.tradeBuckets).toHaveLength(2)
    expect(flowObs.verified.contentHash).not.toBe(v60Obs.verified.contentHash)
    expect(Reflect.set(flowObs.payload.hftOfiBuckets!['NVDA']!.quoteBuckets[0]!, 'cksOfiAtoms', '0')).toBe(false)
    expect(Reflect.set(flowObs.payload.hftOfiBuckets!['NVDA']!.tradeBuckets[0]!, 'uptickVolumeAtoms', '0')).toBe(false)

    const replay = Result.getOrThrow(reproduceJevCandidateObservation(JSON.parse(JSON.stringify(flowObs.payload))))
    expect(replay.contentHash).toBe(flowObs.verified.contentHash)
  })

  test('enforces exact cutoff boundaries, cadence, session bounds, and rejects invalid/tampered buckets', () => {
    const symbol = 'AMD'
    const sessionOpenAt = '2026-09-04T13:30:00.000Z'
    const sessionCloseAt = '2026-09-04T20:00:00.000Z'
    const observedAt = '2026-09-04T16:31:00.000Z'

    const exactEndBucket = makeQuoteBucket(symbol, '2026-09-04T16:30:55.000Z', '100')
    const boundaryExcludedOld = makeQuoteBucket(symbol, '2026-09-04T16:30:25.000Z', '50')
    const exactIncludedOld = makeQuoteBucket(symbol, '2026-09-04T16:30:30.000Z', '75')
    const compacted = Result.getOrThrow(
      compactCompleted5sSymbolBuckets({
        symbol,
        observedAt,
        sessionOpenAt,
        sessionCloseAt,
        buckets: {
          quoteBuckets: [boundaryExcludedOld, exactIncludedOld, exactEndBucket],
          tradeBuckets: [
            makeTradeBucket(symbol, '2026-09-04T16:30:25.000Z', '100', '100', '0'),
            makeTradeBucket(symbol, '2026-09-04T16:30:55.000Z', '200', '150', '50'),
          ],
        },
      }),
    )
    expect(compacted.quoteBuckets.map((b) => b.bucketStartAt)).toEqual([
      '2026-09-04T16:30:30.000Z',
      '2026-09-04T16:30:55.000Z',
    ])
    expect(compacted.tradeBuckets.map((b) => b.bucketStartAt)).toEqual(['2026-09-04T16:30:55.000Z'])

    // Premarket bucket dropped cleanly during compaction, not rejected.
    const openingCompacted = Result.getOrThrow(
      compactCompleted5sSymbolBuckets({
        symbol,
        observedAt: '2026-09-04T13:30:15.000Z',
        sessionOpenAt,
        sessionCloseAt,
        buckets: {
          quoteBuckets: [
            makeQuoteBucket(symbol, '2026-09-04T13:29:55.000Z', '10'),
            makeQuoteBucket(symbol, '2026-09-04T13:30:05.000Z', '20'),
          ],
          tradeBuckets: [],
        },
      }),
    )
    expect(openingCompacted.quoteBuckets.map((b) => b.bucketStartAt)).toEqual(['2026-09-04T13:30:05.000Z'])

    const badCases: readonly {
      readonly label: string
      readonly quoteBuckets: readonly HftOfiQuoteBucket[]
      readonly tradeBuckets: readonly HftOfiTradeBucket[]
    }[] = [
      {
        label: 'future +1ns',
        quoteBuckets: [makeQuoteBucket(symbol, '2026-09-04T16:30:55.000000001Z', '10')],
        tradeBuckets: [],
      },
      {
        label: 'off-5s grid',
        quoteBuckets: [makeQuoteBucket(symbol, '2026-09-04T16:30:56.000Z', '10')],
        tradeBuckets: [],
      },
      {
        label: 'duplicate start',
        quoteBuckets: [
          makeQuoteBucket(symbol, '2026-09-04T16:30:50.000Z', '10'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:50.000Z', '20'),
        ],
        tradeBuckets: [],
      },
      {
        label: 'out of order',
        quoteBuckets: [
          makeQuoteBucket(symbol, '2026-09-04T16:30:55.000Z', '10'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:50.000Z', '20'),
        ],
        tradeBuckets: [],
      },
      {
        label: 'wrong symbol',
        quoteBuckets: [makeQuoteBucket('NVDA', '2026-09-04T16:30:55.000Z', '10')],
        tradeBuckets: [],
      },
      {
        label: 'crossed quote',
        quoteBuckets: [
          makeQuoteBucket(symbol, '2026-09-04T16:30:55.000Z', '10', '100', '100', {
            lastBidPriceMicros: '101000000',
            lastAskPriceMicros: '100000000',
          }),
        ],
        tradeBuckets: [],
      },
      {
        label: 'zero volume trade',
        quoteBuckets: [],
        tradeBuckets: [makeTradeBucket(symbol, '2026-09-04T16:30:55.000Z', '0', '0', '0')],
      },
      {
        label: 'uptick+downtick > volume',
        quoteBuckets: [],
        tradeBuckets: [makeTradeBucket(symbol, '2026-09-04T16:30:55.000Z', '100', '80', '30')],
      },
      {
        label: 'post-close',
        quoteBuckets: [makeQuoteBucket(symbol, '2026-09-04T20:00:00.000Z', '10')],
        tradeBuckets: [],
      },
    ]
    for (const c of badCases) {
      expect(
        Result.isFailure(
          compactCompleted5sSymbolBuckets({
            symbol,
            observedAt: c.label === 'post-close' ? '2026-09-04T20:00:10.000Z' : observedAt,
            sessionOpenAt,
            sessionCloseAt,
            buckets: { quoteBuckets: c.quoteBuckets, tradeBuckets: c.tradeBuckets },
          }),
        ),
        c.label,
      ).toBe(true)
    }

    const validEvidence = Result.getOrThrow(
      buildCompleted5sOrderFlowEvidence({
        symbol,
        observedAt,
        sessionOpenAt,
        sessionCloseAt,
        buckets: {
          quoteBuckets: [makeQuoteBucket(symbol, '2026-09-04T16:30:55.000Z', '100')],
          tradeBuckets: [],
        },
      }),
    )
    expect(validEvidence.schemaVersion).toBe(XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION)
    expect(validEvidence.bucketDurationMs).toBe(XENON_ORDER_FLOW_BUCKET_DURATION_MS)
    expect(validEvidence.lookbackBuckets).toBe(XENON_ORDER_FLOW_LOOKBACK_BUCKETS)
    expect(
      verifyCompleted5sOrderFlowEvidence(validEvidence, {
        symbol,
        feed: 'iex',
        observedAt,
        sessionOpenAt,
        sessionCloseAt,
      }),
    ).toEqual(validEvidence)
    for (const bad of [
      { ...validEvidence, feed: 'sip' },
      { ...validEvidence, symbol: 'NVDA' },
      { ...validEvidence, cutoffAt: '2026-09-04T16:31:01.000Z' },
      { ...validEvidence, bucketDurationMs: 1_000 },
      { ...validEvidence, lookbackBuckets: 2 },
      {
        ...validEvidence,
        quoteBuckets: [
          makeQuoteBucket(symbol, '2026-09-04T16:30:30.000Z', '1'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:35.000Z', '1'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:40.000Z', '1'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:45.000Z', '1'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:50.000Z', '1'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:55.000Z', '1'),
          makeQuoteBucket(symbol, '2026-09-04T16:30:25.000Z', '1'),
        ],
      },
    ]) {
      expect(
        verifyCompleted5sOrderFlowEvidence(bad, { symbol, feed: 'iex', observedAt, sessionOpenAt, sessionCloseAt }),
      ).toBeUndefined()
    }
  })

  test('direction symmetry, exact-BigInt scale invariance, gate parity, and honest missing/partial states', () => {
    const symbol = 'AMD'
    const evaluatedAt = '2026-09-04T16:31:00.000Z'
    const q1 = makeQuoteBucket(symbol, '2026-09-04T16:30:50.000Z', '100', '100', '100')
    const q2 = makeQuoteBucket(symbol, '2026-09-04T16:30:55.000Z', '50', '100', '100')
    const t1 = makeTradeBucket(symbol, '2026-09-04T16:30:50.000Z', '100', '80', '10')
    const t2 = makeTradeBucket(symbol, '2026-09-04T16:30:55.000Z', '100', '70', '10')

    const longSummary = classifyCompleted5sOrderFlow({ quoteBuckets: [q1, q2], tradeBuckets: [t1, t2] }, 'LONG')
    const shortSummary = classifyCompleted5sOrderFlow({ quoteBuckets: [q1, q2], tradeBuckets: [t1, t2] }, 'SHORT')
    expect(longSummary).toEqual({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'MULTI_BUCKET',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'FAVORABLE',
    })
    expect(shortSummary).toEqual({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'MULTI_BUCKET',
      sampledQuoteOrderFlow: 'ADVERSE',
      sampledTradeTickFlow: 'ADVERSE',
    })

    // Exact BigInt scale invariance with quantityScale (1e9).
    const scaled = (v: string) => (BigInt(v) * quantityScale).toString()
    const scaledLong = classifyCompleted5sOrderFlow(
      {
        quoteBuckets: [
          makeQuoteBucket(
            symbol,
            q1.bucketStartAt,
            scaled(q1.cksOfiAtoms),
            scaled(q1.lastBidSizeAtoms),
            scaled(q1.lastAskSizeAtoms),
          ),
          makeQuoteBucket(
            symbol,
            q2.bucketStartAt,
            scaled(q2.cksOfiAtoms),
            scaled(q2.lastBidSizeAtoms),
            scaled(q2.lastAskSizeAtoms),
          ),
        ],
        tradeBuckets: [
          makeTradeBucket(
            symbol,
            t1.bucketStartAt,
            scaled(t1.volumeAtoms),
            scaled(t1.uptickVolumeAtoms),
            scaled(t1.downtickVolumeAtoms),
          ),
          makeTradeBucket(
            symbol,
            t2.bucketStartAt,
            scaled(t2.volumeAtoms),
            scaled(t2.uptickVolumeAtoms),
            scaled(t2.downtickVolumeAtoms),
          ),
        ],
      },
      'LONG',
    )
    expect(scaledLong).toEqual(longSummary)

    // Parity with legacy evaluateHftOfiGate normalized bps formulas (no gate active for V60).
    const gate = evaluateHftOfiGate(
      { symbol, side: HftOfiSide.Long, evaluatedAt, quoteBuckets: [q1, q2], tradeBuckets: [t1, t2] },
      {
        schemaVersion: 'bayn.jev-hft-ofi-gate-policy.v1',
        bucketDurationMs: XENON_ORDER_FLOW_BUCKET_DURATION_MS,
        lookbackBuckets: XENON_ORDER_FLOW_LOOKBACK_BUCKETS,
        minimumQuoteBuckets: 1,
        maximumQuoteAgeMs: XENON_ORDER_FLOW_BUCKET_DURATION_MS * XENON_ORDER_FLOW_LOOKBACK_BUCKETS,
        missingDataBehavior: HftOfiMissingDataBehavior.NeutralPassthrough,
      },
    )
    expect(gate.alignedOfiNormalizedBps).toBe('3750')
    expect(gate.alignedTradeAggressionBps).toBe('6500')

    // Missing/partial and zero-tick-only honesty across real 19-day IEX sparsity profiles.
    expect(classifyCompleted5sOrderFlow({ quoteBuckets: [], tradeBuckets: [] }, 'LONG')).toEqual({
      sampledQuoteFlowCoverage: 'UNAVAILABLE',
      sampledTradeFlowCoverage: 'UNAVAILABLE',
      sampledQuoteOrderFlow: 'UNAVAILABLE',
      sampledTradeTickFlow: 'UNAVAILABLE',
    })
    expect(classifyCompleted5sOrderFlow({ quoteBuckets: [q1, q2], tradeBuckets: [t1] }, 'LONG')).toEqual({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'SINGLE_BUCKET',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'FAVORABLE',
    })
    expect(classifyCompleted5sOrderFlow({ quoteBuckets: [q1, q2], tradeBuckets: [] }, 'LONG')).toEqual({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'UNAVAILABLE',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'UNAVAILABLE',
    })
    expect(classifyCompleted5sOrderFlow({ quoteBuckets: [], tradeBuckets: [t1] }, 'SHORT')).toEqual({
      sampledQuoteFlowCoverage: 'UNAVAILABLE',
      sampledTradeFlowCoverage: 'SINGLE_BUCKET',
      sampledQuoteOrderFlow: 'UNAVAILABLE',
      sampledTradeTickFlow: 'ADVERSE',
    })
    expect(
      classifyCompleted5sOrderFlow(
        { quoteBuckets: [q1], tradeBuckets: [makeTradeBucket(symbol, t1.bucketStartAt, '100', '0', '0')] },
        'LONG',
      ),
    ).toEqual({
      sampledQuoteFlowCoverage: 'SINGLE_BUCKET',
      sampledTradeFlowCoverage: 'SINGLE_BUCKET',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'UNAVAILABLE',
    })
    expect(
      classifyCompleted5sOrderFlow(
        {
          quoteBuckets: [makeQuoteBucket(symbol, q1.bucketStartAt, '0')],
          tradeBuckets: [makeTradeBucket(symbol, t1.bucketStartAt, '100', '50', '50')],
        },
        'LONG',
      ),
    ).toEqual({
      sampledQuoteFlowCoverage: 'SINGLE_BUCKET',
      sampledTradeFlowCoverage: 'SINGLE_BUCKET',
      sampledQuoteOrderFlow: 'BALANCED',
      sampledTradeTickFlow: 'BALANCED',
    })
  })

  test('compares the verified opening print with the previous regular session in the observed Jev request', () => {
    const fixture = makeObservedFlowFixture({ protocolDocument: candidateJevProtocolV60OrderFlowDocument, minute: 60 })
    const actual = fixture.owned.verified
    const history = actual.xenonHistory!
    const prior = history.at(-1)!
    const build = (open: number) =>
      buildObservedCandidateRequest(
        {
          ...actual,
          xenonHistory: history.with(-1, {
            ...prior,
            symbols: Object.fromEntries(
              Object.entries(prior.symbols).map(([symbol, stats]) => [symbol, { ...stats, open }]),
            ),
          }),
        },
        OBSERVED_ON_FLAGS,
      )
    const lower = build(90)
    const higher = build(110)
    expect(lower.built.jevRequest.state.candidate.marketContext).toMatchObject({ overnightVsPriorIntraday: 'LOWER' })
    expect(higher.built.jevRequest.state.candidate.marketContext).toMatchObject({ overnightVsPriorIntraday: 'HIGHER' })
    expect(lintV59XenonJevRequest(lower.built.jevRequest)).toEqual([])
    const context = lower.built.context
    const input = lower.entryInput.input
    const forged = {
      ...input,
      numericalState: {
        ...input.numericalState,
        xenonCandidate: {
          ...context,
          featureInputs: { ...context.featureInputs, marketContext: higher.built.context.featureInputs.marketContext! },
        },
      },
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(forged))).toBe(true)
    const missing = buildObservedCandidateRequest(actual, OBSERVED_ON_FLAGS)
    expect(missing.built.jevRequest.state.candidate.marketContext).not.toHaveProperty('overnightVsPriorIntraday')
  })

  test('end-to-end streaming -> observation -> cold replay -> Jev wire -> downstream decision & tamper rejection', async () => {
    const fixture = makeObservedFlowFixture({
      protocolDocument: candidateJevProtocolV60OrderFlowDocument,
      minute: 180,
      extraBuckets: ({ cut, query, observedAt, bars }) =>
        buildCompactedFlowCut(cut, query, observedAt, bars, {
          AMD: { direction: 'UP' },
          MSFT: { direction: 'DOWN' },
        }),
    })
    expect(fixture.observation.payload.hftOfiBuckets?.['AMD']).toBeDefined()
    expect(fixture.observation.payload.hftOfiBuckets?.['MSFT']).toBeDefined()

    // Existing switch OFF preserves CHART_ONLY with zero order-flow context.
    const offBuilt = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_OFF_FLAGS)
    expect(offBuilt.built.jevRequest.state.candidate.tapeContext).toBeUndefined()
    expect(record(offBuilt.entryInput.input.numericalState['candidate'])['completedOrderFlow']).toBeUndefined()

    // Existing switch ON attaches ONLY the single requesting candidate's completedOrderFlow.
    const { prepared, plan, requestedSymbols } = prepareObservedBatchRequests(fixture, {
      featureFlags: OBSERVED_ON_FLAGS,
    })
    expect(requestedSymbols).toContain('AMD')
    expect(requestedSymbols).toContain('MSFT')
    const amdReq = plan.candidates.find((c) => c.symbol === 'AMD')!
    const msftReq = plan.candidates.find((c) => c.symbol === 'MSFT')!
    if (amdReq.status !== JevCandidatePlanStatus.Requested || msftReq.status !== JevCandidatePlanStatus.Requested) {
      throw new Error('Expected AMD and MSFT requested')
    }
    expect(record(record(amdReq.request.request.numericalState['candidate'])['completedOrderFlow'])['symbol']).toBe(
      'AMD',
    )
    expect(record(record(msftReq.request.request.numericalState['candidate'])['completedOrderFlow'])['symbol']).toBe(
      'MSFT',
    )

    const amdBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdReq.request.request))
    const msftBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(msftReq.request.request))
    expect(lintV59XenonJevRequest(amdBuilt.jevRequest)).toEqual([])
    expect(lintV59XenonJevRequest(msftBuilt.jevRequest)).toEqual([])
    expect(Buffer.byteLength(JSON.stringify(amdBuilt.jevRequest.state))).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
    expect(Buffer.byteLength(JSON.stringify(amdBuilt.jevRequest.state.candidate.tapeContext))).toBeLessThan(
      TAPE_CONTEXT_MAX_BYTES,
    )
    expect(amdBuilt.jevRequest.state.candidate.tapeContext).toMatchObject({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'MULTI_BUCKET',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'FAVORABLE',
    })
    expect(msftBuilt.jevRequest.state.candidate.tapeContext).toMatchObject({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'MULTI_BUCKET',
      sampledQuoteOrderFlow: 'ADVERSE',
      sampledTradeTickFlow: 'ADVERSE',
    })
    expect(amdBuilt.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
    const reversed = Result.getOrThrow(reverseV59ChoiceOptions(amdBuilt.jevRequest))
    expect(reversed.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
    expect(reversed.requestHash).toBe(amdBuilt.jevRequestHash)
    const forwardWireOrderHash = Result.getOrThrow(
      canonicalHashV1Result({ wireBody: JSON.stringify(amdBuilt.jevRequest) }),
    )
    expect(reversed.wireOrderHash).not.toBe(forwardWireOrderHash)

    const q = buildV60OrderFlowXenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET')
    const tapeQualityQ = q[V59_XENON_QUESTION_NAMES.tapeQuality]!
    expect(tapeQualityQ.instructions.question).toContain('How strong is trading participation')
    expect(tapeQualityQ.instructions.focus).toContain('sampled venue order flow as partial context')
    expect(tapeQualityQ.instructions.focus).toContain('treating missing flow as unknown')
    if (tapeQualityQ.type !== 'score') throw new Error('Expected score question for tapeQuality')
    const criteriaText = tapeQualityQ.criteria.map((c) => `${c.what} ${c.examples.join(' ')}`).join('\n')
    expect(criteriaText).not.toMatch(/opposing|adverse|order flow/i)
    const bannedPatterns = [
      /likely to touch/i,
      /how liquid/i,
      /tape readability/i,
      /\bpredict\b/i,
      /\bforecast\b/i,
      /[0-9]/,
    ]
    for (const text of [
      tapeQualityQ.instructions.question,
      tapeQualityQ.instructions.focus ?? '',
      ...tapeQualityQ.criteria.flatMap((c) => [c.what, ...c.examples]),
    ]) {
      for (const pattern of bannedPatterns) expect(pattern.test(text)).toBe(false)
    }

    // Mixed batch fail-closed rejection.
    const historicalFixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
    })
    const historicalBatch = prepareObservedBatchRequests(historicalFixture, { featureFlags: OBSERVED_ON_FLAGS })
    const histReq = historicalBatch.plan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested)!
    if (histReq.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected historical request')
    expect(Result.isFailure(jevBatchQuestionSetHash([amdReq, histReq]))).toBe(true)

    // Cold JSON replay + wire + downstream Jev decision.
    const coldObs = Result.getOrThrow(
      reproduceJevCandidateObservation(JSON.parse(JSON.stringify(fixture.observation.payload))),
    )
    expect(coldObs.contentHash).toBe(fixture.owned.verified.contentHash)
    const replayedPlan = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(
        JSON.parse(JSON.stringify(fixture.observation.payload)),
        structuredClone(plan),
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(replayedPlan.plan.batchId).toBe(plan.batchId)

    const { outcome } = await captureXenonWire(prepared)
    const batchResult = Result.getOrThrow(outcome).result!
    const target = Result.getOrThrow(
      decideJevEntry(
        { observation: fixture.observation.payload, batchPlan: plan, batchResult, decidedAt: batchResult.completedAt },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(target.hftOfiGateDecisions).toBeUndefined()
    expect(target.selectedSymbols.length).toBeGreaterThan(0)
    for (const sym of ['AMD', 'MSFT', 'QQQ'] as const) {
      expect(target.entryPlanRejections?.[sym]).not.toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    }
    expect(
      Result.isSuccess(
        withVerifiedJevTargetCapture(() => Schema.decodeUnknownResult(JevEntryTargetSchema)(structuredClone(target)))
          .result,
      ),
    ).toBe(true)

    // Adverse tapeQuality score drives downstream filter decision.
    const strongResp = makeV59Response(amdBuilt.jevRequest)
    const adverseResp = {
      ...strongResp,
      answers: {
        ...strongResp.answers,
        [V59_XENON_QUESTION_NAMES.tapeQuality]: {
          type: 'score' as const,
          score: 0.4,
          confidence: 0.9,
          probabilities: { '0': 0.6, '1': 0.4, '2': 0, '3': 0, '4': 0 },
        },
      },
    }
    expect(Result.isSuccess(decodeV59JevResponse(amdBuilt.jevRequest, adverseResp))).toBe(true)
    const strongDec = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      admission: 'CONVICTION',
      request: amdBuilt.jevRequest,
      rawResponse: strongResp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    const adverseDec = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      admission: 'CONVICTION',
      request: amdBuilt.jevRequest,
      rawResponse: adverseResp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(strongDec.admitted).toBe(true)
    expect(adverseDec.admitted).toBe(false)
    expect(adverseDec.rejectionReason).toBe('BIMODAL_SCORE_RISK')

    // Strict #17863 binding: symbol, side, question direction/version, and exact Score legend checks.
    const wrongSymbolDec = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      admission: 'CONVICTION',
      request: amdBuilt.jevRequest,
      rawResponse: strongResp,
      symbol: 'MSFT',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(wrongSymbolDec.admitted).toBe(false)
    expect(wrongSymbolDec.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')

    const wrongSideDec = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      admission: 'CONVICTION',
      request: amdBuilt.jevRequest,
      rawResponse: strongResp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'SHORT',
    })
    expect(wrongSideDec.admitted).toBe(false)
    expect(wrongSideDec.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')

    const wrongDirectionQuestionsReq = {
      ...amdBuilt.jevRequest,
      questions: buildV60OrderFlowXenonQuestions('SHORT', 'CHART_WITH_OBSERVED_MARKET'),
    }
    const wrongDirectionResp = makeV59Response(wrongDirectionQuestionsReq)
    const wrongDirectionDec = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      admission: 'CONVICTION',
      request: wrongDirectionQuestionsReq,
      rawResponse: wrongDirectionResp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(wrongDirectionDec.admitted).toBe(false)
    expect(wrongDirectionDec.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')

    const histBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(histReq.request.request))
    const histResp = makeV59Response(histBuilt.jevRequest)
    // Cross-version question mismatch: v60 observed-market questions under v60_order_flow and vice versa fail closed.
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60OrderFlowDocument,
        admission: 'CONVICTION',
        request: histBuilt.jevRequest,
        rawResponse: histResp,
        symbol: histBuilt.jevRequest.state.symbol,
        tag: 'P2_MID_SEMI',
        side: histBuilt.jevRequest.state.candidate.direction,
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60Document,
        admission: 'CONVICTION',
        request: amdBuilt.jevRequest,
        rawResponse: strongResp,
        symbol: 'AMD',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')

    // Tampered Score legend on tapeQuality fails decode and filter closed.
    const tapeAnswer = strongResp.answers[V59_XENON_QUESTION_NAMES.tapeQuality]!
    if (tapeAnswer.type !== 'score' || tapeAnswer.legend === undefined) {
      throw new Error('Expected score answer with legend')
    }
    const tamperedLegendResp = {
      ...strongResp,
      answers: {
        ...strongResp.answers,
        [V59_XENON_QUESTION_NAMES.tapeQuality]: {
          ...tapeAnswer,
          legend: { ...tapeAnswer.legend, '0': { what: 'Tampered criterion', examples: ['Forged'] } },
        },
      },
    }
    expect(Result.isFailure(decodeV59JevResponse(amdBuilt.jevRequest, tamperedLegendResp))).toBe(true)
    const tamperedLegendDec = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      admission: 'CONVICTION',
      request: amdBuilt.jevRequest,
      rawResponse: tamperedLegendResp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(tamperedLegendDec.admitted).toBe(false)
    expect(tamperedLegendDec.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')

    // Tampering with completedOrderFlow or tapeContext fails verification.
    const tamperedFlow = structuredClone(amdReq.request.request) as EntryInferenceInput
    const flowObj = record(record(tamperedFlow.numericalState['candidate'])['completedOrderFlow'])
    flowObj['symbol'] = 'MSFT'
    expect(Result.isFailure(prepareEntryInferenceInput(tamperedFlow))).toBe(true)
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedFlow))).toBe(true)

    const tamperedTape = structuredClone(amdReq.request.request) as EntryInferenceInput
    record(record(tamperedTape.numericalState['xenonCandidate'])['featureInputs'])['tapeContext'] = {
      ...(record(record(amdReq.request.request.numericalState['xenonCandidate'])['featureInputs'])[
        'tapeContext'
      ] as object),
      sampledQuoteOrderFlow: 'ADVERSE',
    }
    expect(Result.isFailure(prepareEntryInferenceInput(tamperedTape))).toBe(true)

    // Smuggling completedOrderFlow onto historical V60 fails closed.
    const smuggled = structuredClone(histReq.request.request) as EntryInferenceInput
    record(smuggled.numericalState['candidate'])['completedOrderFlow'] = record(
      amdReq.request.request.numericalState['candidate'],
    )['completedOrderFlow']
    expect(Result.isFailure(prepareEntryInferenceInput(smuggled))).toBe(true)
    expect(
      Result.isFailure(
        reproduceJevRequestFromObservation(amdReq.request, historicalFixture.observation.payload, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ),
    ).toBe(true)

    // Tampering with observation.hftOfiBuckets after sealing fails reproduction.
    const tamperedObs = JSON.parse(JSON.stringify(fixture.observation.payload))
    tamperedObs.hftOfiBuckets['AMD'].quoteBuckets[1].cksOfiAtoms = '0'
    const retried = Result.getOrThrow(reproduceJevCandidateObservation(tamperedObs))
    expect(retried.contentHash).not.toBe(fixture.owned.verified.contentHash)
    expect(
      Result.isFailure(
        reproduceJevRequestFromObservation(amdReq.request, tamperedObs, { featureFlags: OBSERVED_ON_FLAGS }),
      ),
    ).toBe(true)
  }, 30_000)

  test('opening window works with completed order flow and keeps EntryInferenceInput scoped to one symbol', () => {
    const opening = makeObservedFlowFixture({
      protocolDocument: candidateJevProtocolV60OrderFlowDocument,
      minute: 1,
      extraBuckets: ({ cut, query, observedAt, bars }) =>
        buildCompactedFlowCut(cut, query, observedAt, bars, {
          AMD: { direction: 'UP' },
          AVGO: { direction: 'UP' },
          NVDA: { direction: 'DOWN' },
          AAPL: { direction: 'DOWN' },
        }),
    })
    const { built, entryInput, context } = buildObservedCandidateRequest(
      opening.owned.verified,
      OBSERVED_ON_FLAGS,
      'AAPL',
    )
    expect(context.order.tag).toBe('F1_MEGA_HEDGE')
    expect(context.order.side).toBe('SHORT')
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    const flow = record(record(entryInput.input.numericalState['candidate'])['completedOrderFlow'])
    expect(flow['symbol']).toBe('AAPL')
    expect(built.jevRequest.state.candidate.tapeContext).toMatchObject({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'MULTI_BUCKET',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'FAVORABLE',
    })
    expect(JSON.stringify(entryInput.input.numericalState['candidate'])).not.toContain('"NVDA"')
    expect(JSON.stringify(entryInput.input.numericalState['candidate'])).not.toContain('"AMD"')
    expect(JSON.stringify(entryInput.input.numericalState['candidate'])).not.toContain('"AVGO"')
    expect(Buffer.byteLength(JSON.stringify(built.jevRequest.state))).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
  })

  test('quotes-only streaming cut (0 trade buckets) yields explicit UNAVAILABLE trade flow with no gate or veto', async () => {
    const fixture = makeObservedFlowFixture({
      protocolDocument: candidateJevProtocolV60OrderFlowDocument,
      minute: 180,
      extraBuckets: ({ cut, query, observedAt, bars }) =>
        buildCompactedFlowCut(cut, query, observedAt, bars, {
          AMD: { direction: 'UP', quotesOnly: true },
          MSFT: { direction: 'DOWN', quotesOnly: true },
        }),
    })
    expect(fixture.observation.payload.hftOfiBuckets?.['AMD']?.quoteBuckets.length).toBeGreaterThanOrEqual(2)
    expect(fixture.observation.payload.hftOfiBuckets?.['AMD']?.tradeBuckets).toEqual([])
    expect(fixture.observation.payload.hftOfiBuckets?.['MSFT']?.quoteBuckets.length).toBeGreaterThanOrEqual(2)
    expect(fixture.observation.payload.hftOfiBuckets?.['MSFT']?.tradeBuckets).toEqual([])

    const { prepared, plan } = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
    const amdReq = plan.candidates.find((c) => c.symbol === 'AMD')!
    const msftReq = plan.candidates.find((c) => c.symbol === 'MSFT')!
    if (amdReq.status !== JevCandidatePlanStatus.Requested || msftReq.status !== JevCandidatePlanStatus.Requested) {
      throw new Error('Expected AMD and MSFT requested')
    }
    const amdBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdReq.request.request))
    const msftBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(msftReq.request.request))
    expect(lintV59XenonJevRequest(amdBuilt.jevRequest)).toEqual([])
    expect(lintV59XenonJevRequest(msftBuilt.jevRequest)).toEqual([])
    expect(Buffer.byteLength(JSON.stringify(amdBuilt.jevRequest.state.candidate.tapeContext))).toBeLessThan(
      TAPE_CONTEXT_MAX_BYTES,
    )
    expect(amdBuilt.jevRequest.state.candidate.tapeContext).toMatchObject({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'UNAVAILABLE',
      sampledQuoteOrderFlow: 'FAVORABLE',
      sampledTradeTickFlow: 'UNAVAILABLE',
    })
    expect(msftBuilt.jevRequest.state.candidate.tapeContext).toMatchObject({
      sampledQuoteFlowCoverage: 'MULTI_BUCKET',
      sampledTradeFlowCoverage: 'UNAVAILABLE',
      sampledQuoteOrderFlow: 'ADVERSE',
      sampledTradeTickFlow: 'UNAVAILABLE',
    })

    const coldObs = Result.getOrThrow(
      reproduceJevCandidateObservation(JSON.parse(JSON.stringify(fixture.observation.payload))),
    )
    expect(coldObs.contentHash).toBe(fixture.owned.verified.contentHash)

    const { outcome } = await captureXenonWire(prepared)
    const batchResult = Result.getOrThrow(outcome).result!
    const target = Result.getOrThrow(
      decideJevEntry(
        { observation: fixture.observation.payload, batchPlan: plan, batchResult, decidedAt: batchResult.completedAt },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(target.hftOfiGateDecisions).toBeUndefined()
    expect(target.selectedSymbols).toContain('AMD')
  }, 30_000)

  test('excludes late-ingested quote/trade ticks via causal flowAvailableAtNanos cutoff', () => {
    const lateCut = makeRawEntryCutWithFlow('2026-09-04T13:32:01.000000001Z')
    expect(hftOfiBucketsForSnapshot(lateCut.snapshot)).toBeUndefined()
    const obs = Result.getOrThrow(
      makeOwnedJevObservation({ ...lateCut.baseInput, protocol: candidateJevProtocolV60OrderFlowDocument }),
    )
    expect(obs.payload).not.toHaveProperty('hftOfiBuckets')
    expect(classifyCompleted5sOrderFlow(undefined, 'LONG')).toEqual({
      sampledQuoteFlowCoverage: 'UNAVAILABLE',
      sampledTradeFlowCoverage: 'UNAVAILABLE',
      sampledQuoteOrderFlow: 'UNAVAILABLE',
      sampledTradeTickFlow: 'UNAVAILABLE',
    })
  })

  test('side-correct wording, OPENING_MOMENTUM_PAIR sleeve label, and strict #17863 binding on unified successor', () => {
    const bannedPatterns = [
      /likely to touch/i,
      /how liquid/i,
      /tape readability/i,
      /\bpredict\b/i,
      /\bforecast\b/i,
      /[0-9]/,
    ]
    for (const tag of V59_XENON_ORDER_TAGS) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const features = makeXenonFeatureInputs({
          symbol: tag.endsWith('_ETF') ? 'QQQ' : 'NVDA',
          tag,
          side,
          stopBps: tag.startsWith('F3_W1A_') ? 300 : 150,
          tapeContext: UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
        })
        const built = Result.getOrThrow(
          buildV59XenonJevRequest({
            features,
            pngBase64: sampleXenonChart.dataBase64,
            pngHash: sampleXenonChart.pngHash,
            questionSet: 'v60_order_flow',
          }),
        )
        expect(lintV59XenonJevRequest(built.request)).toEqual([])
        expect(built.questionCount).toBe(12)
        expect(built.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
        expect(built.request.state.candidate.sleeveFamily).toBe(
          tag.startsWith('F3_W1A_') ? 'OPENING_MOMENTUM_PAIR' : built.request.state.candidate.sleeveFamily,
        )
        if (tag.startsWith('F3_W1A_')) {
          const { tapeContext: _unused, ...histFeatures } = features
          const hist = Result.getOrThrow(
            buildV59XenonJevRequest({
              features: histFeatures,
              pngBase64: sampleXenonChart.dataBase64,
              pngHash: sampleXenonChart.pngHash,
              questionSet: 'v60',
            }),
          )
          expect(hist.request.state.candidate.sleeveFamily).toBe('OPENING_MEAN_REVERSION_PAIR')
        }
        const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request))
        expect(reversed.requestHash).toBe(built.requestHash)
        expect(reversed.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
        expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)
      }
    }

    const shortQ = buildV60OrderFlowXenonQuestions('SHORT', 'CHART_WITH_OBSERVED_MARKET')
    const longQ = buildV60OrderFlowXenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET')
    const shortRegime = shortQ[V59_XENON_QUESTION_NAMES.tapeRegime]
    const shortExhaustion = shortQ[V59_XENON_QUESTION_NAMES.exhaustionChase]
    const tapeQ = shortQ[V59_XENON_QUESTION_NAMES.tapeQuality]
    if (shortRegime?.type !== 'choice' || shortExhaustion?.type !== 'noul' || tapeQ?.type !== 'score') {
      throw new Error('Unexpected question types')
    }
    expect(shortRegime.criteria['orderly_directional']?.examples?.[0]).toContain(
      'red bodies stepping steadily downward',
    )
    expect(shortExhaustion.criteria.true).toContain('vertical drop')
    expect(shortExhaustion.criteria.true).toContain('opposing lows')
    expect(tapeQ.instructions.focus).toContain('print placement as descriptive')
    for (const qSet of [shortQ, longQ]) {
      for (const q of Object.values(qSet)) {
        const texts = [q.instructions.question, q.instructions.focus ?? '']
        if (q.type === 'noul') texts.push(q.criteria.true, q.criteria.false)
        else if (q.type === 'choice') {
          for (const c of Object.values(q.criteria)) texts.push(c.what, c.not_for, ...(c.examples ?? []))
        } else {
          for (const l of q.criteria) texts.push(l.what, ...l.examples)
        }
        for (const text of texts) {
          for (const pattern of bannedPatterns) expect(pattern.test(text)).toBe(false)
        }
      }
    }

    // Strict #17863 binding matrix across LONG and SHORT on unified successor.
    for (const side of ['LONG', 'SHORT'] as const) {
      const opp: XenonDirection = side === 'LONG' ? 'SHORT' : 'LONG'
      const tag: XenonOrderTag = 'F3_W1A_L'
      const succReq = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: makeXenonFeatureInputs({
            symbol: 'AMD',
            tag,
            side,
            stopBps: 300,
            tapeContext: UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
          }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v60_order_flow',
        }),
      ).request
      const histReq = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: makeXenonFeatureInputs({ symbol: 'AMD', tag, side, stopBps: 300 }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v60',
        }),
      ).request
      const oppSuccReq = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: makeXenonFeatureInputs({
            symbol: 'AMD',
            tag,
            side: opp,
            stopBps: 300,
            tapeContext: UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
          }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v60_order_flow',
        }),
      ).request
      const evalSucc = (req: V59XenonJevRequest, rawResp: unknown, symbol = 'AMD', evalSide: XenonDirection = side) =>
        evaluateV59XenonJevFilter({
          protocol: candidateJevProtocolV60OrderFlowDocument,
          admission: 'VETO_ONLY',
          request: req,
          rawResponse: rawResp,
          symbol,
          tag,
          side: evalSide,
        })
      const validResp = makeV59Response(succReq)
      expect(evalSucc(succReq, validResp).admitted).toBe(true)

      // Omitted Score legend remains valid.
      const omittedLegend: V59XenonJevResponse = {
        ...validResp,
        answers: Object.fromEntries(
          Object.entries(validResp.answers).map(([k, v]) =>
            v.type === 'score'
              ? [k, { type: v.type, score: v.score, confidence: v.confidence, probabilities: v.probabilities }]
              : [k, v],
          ),
        ),
      }
      expect(evalSucc(succReq, omittedLegend).admitted).toBe(true)

      // Reversed choice order remains valid.
      const revReq = Result.getOrThrow(reverseV59ChoiceOptions(succReq)).request
      expect(evalSucc(revReq, makeV59Response(revReq)).admitted).toBe(true)

      // Reject mismatched symbol, side, swapped questions, cross-version questions, wrong sleeve label, and tampered Score legend.
      const scoreKey = V59_XENON_QUESTION_NAMES.tapeQuality
      const scoreAns = validResp.answers[scoreKey]!
      if (scoreAns.type !== 'score' || scoreAns.legend === undefined) throw new Error('Expected score legend')
      const reversedLegend: V59XenonJevResponse = {
        ...validResp,
        answers: {
          ...validResp.answers,
          [scoreKey]: {
            ...scoreAns,
            legend: { ...scoreAns.legend, '0': scoreAns.legend['4']!, '4': scoreAns.legend['0']! },
          },
        },
      }
      const alteredLegend: V59XenonJevResponse = {
        ...validResp,
        answers: {
          ...validResp.answers,
          [scoreKey]: {
            ...scoreAns,
            legend: { ...scoreAns.legend, '2': { what: 'Forged criterion', examples: ['Forged example'] } },
          },
        },
      }
      const wrongSleeveReq: V59XenonJevRequest = {
        ...succReq,
        state: {
          ...succReq.state,
          candidate: { ...succReq.state.candidate, sleeveFamily: 'OPENING_MEAN_REVERSION_PAIR' },
        },
      }
      const crossVerQuestionsReq: V59XenonJevRequest = {
        ...succReq,
        questions: buildV60XenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET'),
      }
      const v59QuestionsReq: V59XenonJevRequest = {
        ...succReq,
        questions: Result.getOrThrow(
          buildV59XenonJevRequest({
            features: makeXenonFeatureInputs({ symbol: 'AMD', tag, side, stopBps: 300 }),
            pngBase64: sampleXenonChart.dataBase64,
            pngHash: sampleXenonChart.pngHash,
            questionSet: 'v59',
          }),
        ).request.questions,
      }
      for (const [req, resp, sym, sd] of [
        [succReq, validResp, 'MSFT', side],
        [succReq, validResp, 'AMD', opp],
        [{ ...succReq, questions: oppSuccReq.questions }, makeV59Response(oppSuccReq), 'AMD', side],
        [histReq, makeV59Response(histReq), 'AMD', side],
        [crossVerQuestionsReq, makeV59Response(crossVerQuestionsReq), 'AMD', side],
        [v59QuestionsReq, makeV59Response(v59QuestionsReq), 'AMD', side],
        [wrongSleeveReq, makeV59Response(wrongSleeveReq), 'AMD', side],
        [succReq, reversedLegend, 'AMD', side],
        [succReq, alteredLegend, 'AMD', side],
      ] as const) {
        expect(evalSucc(req, resp, sym, sd)).toMatchObject({
          admitted: false,
          rejectionReason: 'FAIL_CLOSED_API_ERROR',
          compositeQualityMicros: 0n,
        })
      }
      // On SHORT CHART_ONLY, historical V60 questions also differ and must fail closed on v60_order_flow.
      if (side === 'SHORT') {
        const shortHistQReq: V59XenonJevRequest = {
          ...succReq,
          questions: buildV60XenonQuestions('SHORT', 'CHART_ONLY'),
        }
        expect(evalSucc(shortHistQReq, makeV59Response(shortHistQReq), 'AMD', side)).toMatchObject({
          admitted: false,
          rejectionReason: 'FAIL_CLOSED_API_ERROR',
          compositeQualityMicros: 0n,
        })
      }
      // Historical V60 must reject successor OPENING_MOMENTUM_PAIR state.
      expect(
        evaluateV59XenonJevFilter({
          protocol: candidateJevProtocolV60Document,
          admission: 'VETO_ONLY',
          request: succReq,
          rawResponse: validResp,
          symbol: 'AMD',
          tag,
          side,
        }),
      ).toMatchObject({
        admitted: false,
        rejectionReason: 'FAIL_CLOSED_API_ERROR',
        compositeQualityMicros: 0n,
      })
    }
  })

  test('grounded tape paths, temporally ordered prints, snapshot/evidence parity, and #17875 P2 fixes', () => {
    const sessionOpenMs = Date.parse('2026-09-04T13:30:00.000Z')
    const windowEndMs = sessionOpenMs + 30 * 60_000
    const observedAt = new Date(windowEndMs + 2_000).toISOString()
    const makeBars = (closes: readonly number[]) =>
      closes.map((close, idx) => {
        const open = idx === 0 ? 100 : closes[idx - 1]!
        const eventAt = new Date(sessionOpenMs + idx * 60_000).toISOString()
        return {
          symbol: 'AMD',
          eventAt,
          ingestedAt: new Date(sessionOpenMs + (idx + 1) * 60_000).toISOString(),
          marketSession: 'regular',
          final: true,
          open,
          high: Math.max(open, close) + 0.1,
          low: Math.min(open, close) - 0.1,
          close,
          volume: idx < 15 ? 1_000 : 2_000,
          minuteBeforeWindowEnd: 30 - idx,
        }
      })

    // First 15m climbs 100 -> 105, next 15m pulls back to 102 (net still positive = FAVORABLE_PULLBACK for LONG, ADVERSE_PULLBACK for SHORT).
    const pullbackCloses = Array.from({ length: 30 }, (_, idx) =>
      idx < 15 ? 100 + (idx + 1) * (5 / 15) : 105 - (idx - 14) * (3 / 15),
    )
    const bars = makeBars(pullbackCloses)
    const quoteEventAt = new Date(windowEndMs + 1_500).toISOString()
    const priorTradeEventAt = new Date(windowEndMs + 500).toISOString()
    const liveLong = tapeContextWithOrderFlowForCandidate({
      symbol: 'AMD',
      side: 'LONG',
      observedAt,
      sessionOpenAt: new Date(sessionOpenMs).toISOString(),
      windowEndAt: new Date(windowEndMs).toISOString(),
      maximumQuoteAgeMs: 5_000,
      bars,
      quote: { symbol: 'AMD', bidPrice: 101.8, askPrice: 101.9, bidSize: 100, askSize: 100, eventAt: quoteEventAt },
      latestTrade: { symbol: 'AMD', price: 102.0, size: 50, eventAt: priorTradeEventAt },
      completedOrderFlow: undefined,
    })
    const evLong = tapeContextWithOrderFlowFromEvidence({
      side: 'LONG',
      observedAt,
      sessionStartMs: sessionOpenMs,
      windowEndMs,
      maximumQuoteAgeMs: 5_000,
      bars,
      quote: { bid: 101.8, ask: 101.9, bidSize: 100, askSize: 100, ageMs: 500 },
      latestTrade: { price: 102.0, size: 50, ageMs: 1_500 },
      completedOrderFlow: undefined,
    })
    expect(liveLong).toEqual(evLong)
    expect(liveLong.thirtyToFifteenMinutePath).toBe('FAVORABLE_PULLBACK')
    expect(liveLong.latestPrintVsQuote).toBe('QUOTE_BELOW_PRIOR_PRINT')

    const liveShort = tapeContextWithOrderFlowForCandidate({
      symbol: 'AMD',
      side: 'SHORT',
      observedAt,
      sessionOpenAt: new Date(sessionOpenMs).toISOString(),
      windowEndAt: new Date(windowEndMs).toISOString(),
      maximumQuoteAgeMs: 5_000,
      bars,
      quote: {
        symbol: 'AMD',
        bidPrice: 102.1,
        askPrice: 102.2,
        bidSize: 100,
        askSize: 100,
        eventAt: priorTradeEventAt,
      },
      latestTrade: { symbol: 'AMD', price: 102.0, size: 50, eventAt: quoteEventAt },
      completedOrderFlow: undefined,
    })
    expect(liveShort.thirtyToFifteenMinutePath).toBe('ADVERSE_PULLBACK')
    expect(liveShort.latestPrintVsQuote).toBe('PRINT_BELOW_EARLIER_QUOTE')

    // Missing interior bar invalidates path instead of manufacturing continuity.
    const gapped = tapeContextWithOrderFlowFromEvidence({
      side: 'LONG',
      observedAt,
      sessionStartMs: sessionOpenMs,
      windowEndMs,
      maximumQuoteAgeMs: 5_000,
      bars: bars.filter((b) => b.minuteBeforeWindowEnd !== 10),
      quote: { bid: 101.9, ask: 101.9, bidSize: 100, askSize: 100, ageMs: 500 },
      latestTrade: { price: 101.9, size: 50, ageMs: 500 },
      completedOrderFlow: undefined,
    })
    expect(gapped.thirtyToFifteenMinutePath).toBe('UNAVAILABLE')
    expect(gapped.latestPrintVsQuote).toBe('AT_LOCKED_QUOTE')

    // #17875 P2 regression 1: nonpositive trade size must produce UNAVAILABLE print placement.
    const zeroSizeTrade = tapeContextWithOrderFlowFromEvidence({
      side: 'LONG',
      observedAt,
      sessionStartMs: sessionOpenMs,
      windowEndMs,
      maximumQuoteAgeMs: 5_000,
      bars,
      quote: { bid: 101.8, ask: 101.9, bidSize: 100, askSize: 100, ageMs: 500 },
      latestTrade: { price: 101.9, size: 0, ageMs: 500 },
      completedOrderFlow: undefined,
    })
    expect(zeroSizeTrade.latestPrintVsQuote).toBe('UNAVAILABLE')

    // #17875 P2 regression 2: NaN windowEndMs must return UNAVAILABLE without throwing RangeError.
    const nanWindow = tapeContextWithOrderFlowFromEvidence({
      side: 'LONG',
      observedAt,
      sessionStartMs: sessionOpenMs,
      windowEndMs: Number.NaN,
      maximumQuoteAgeMs: 5_000,
      bars,
      quote: { bid: 101.8, ask: 101.9, bidSize: 100, askSize: 100, ageMs: 500 },
      latestTrade: { price: 101.9, size: 10, ageMs: 500 },
      completedOrderFlow: undefined,
    })
    expect(nanWindow).toEqual({ ...UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW, latestPrintVsQuote: 'AT_ASK' })
  })

  test('filters unexpected symbols during completed 5s order-flow compaction and fails closed without candidateSymbols', () => {
    const { baseInput, snapshot, query } = makeRawEntryCutWithFlow()
    const attached = hftOfiBucketsForSnapshot(snapshot)!
    const nvda = attached['NVDA']!
    expect(query.candidateSymbols).toEqual(['NVDA'])
    expect(nvda.quoteBuckets).toHaveLength(2)

    const mixedBuckets = {
      ZZZZ: {
        quoteBuckets: nvda.quoteBuckets.map((b) => ({ ...b, symbol: 'ZZZZ' })),
        tradeBuckets: nvda.tradeBuckets.map((b) => ({ ...b, symbol: 'ZZZZ' })),
      },
      NVDA: nvda,
    }
    const created = makeJevObservation({
      ...baseInput,
      protocol: candidateJevProtocolV60OrderFlowDocument,
      hftOfiBuckets: mixedBuckets,
    })
    expect(Result.isSuccess(created)).toBe(true)
    const obs = Result.getOrThrow(created)
    expect(Object.keys(obs.payload.hftOfiBuckets ?? {})).toEqual(['NVDA'])
    expect(obs.payload.hftOfiBuckets?.['NVDA']?.quoteBuckets.map((b) => b.bucketStartAt)).toEqual(
      nvda.quoteBuckets.map((b) => b.bucketStartAt),
    )

    const { candidateSymbols: _omitted, ...manifestWithoutCandidates } = snapshot.manifest
    const omitted = makeJevObservation({
      ...baseInput,
      protocol: candidateJevProtocolV60OrderFlowDocument,
      snapshot: { ...snapshot, manifest: manifestWithoutCandidates },
      hftOfiBuckets: mixedBuckets,
    })
    expect(Result.isFailure(omitted)).toBe(true)
    if (Result.isFailure(omitted)) {
      expect(omitted.failure.message).toContain('[SNAPSHOT]')
    }
  })
})

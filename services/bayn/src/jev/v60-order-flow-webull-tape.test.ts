import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { reproduceStreamingSnapshot } from '../market-data/streaming/replay'
import { JevCandidatePlanStatus } from './batch'
import { makeStrategyProtocolHashResult } from '../contracts'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  jevBehaviorHash,
} from './protocol'
import { v60OrderFlowEquityPolicyHash } from './protocol-schema'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { reproduceJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  UNAVAILABLE_WEBULL_TAPE_CONTEXT,
  WEBULL_TAPE_CONTEXT_MAX_BYTES,
  WebullTapeContextSchema,
  XENON_WEBULL_TAPE_EVIDENCE_SCHEMA_VERSION,
  buildV59XenonJevRequest,
  classifyWebullTapeContext,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  v60OrderFlowXenonJevPolicyHash,
  verifyObservedWebullTapeEvidence,
  type ObservedWebullTapeEvidence,
} from './v59-xenon-jev-questions'
import {
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  prepareObservedBatchRequests,
  sampleXenonChart,
  type StreamingFixtureCut,
  type StreamingFixtureQuery,
} from './xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

const WEBULL_TOPIC = 'dorvud.webull.raw.v1'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'

const isoNanos = (ms: number): string => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z')

const record = (value: unknown): Record<string, Schema.Json> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected JSON object')
  return value as Record<string, Schema.Json>
}

const encodeVarint = (value: number | bigint): number[] => {
  let remaining = BigInt(value)
  const out: number[] = []
  while (remaining >= 0x80n) {
    out.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  out.push(Number(remaining))
  return out
}

const pbBytes = (fieldNumber: number, payload: Uint8Array): Buffer =>
  Buffer.concat([
    Buffer.from(encodeVarint((fieldNumber << 3) | 2)),
    Buffer.from(encodeVarint(payload.byteLength)),
    Buffer.from(payload),
  ])

const pbString = (fieldNumber: number, value: string): Buffer => pbBytes(fieldNumber, Buffer.from(value, 'utf-8'))

const makeMqttRecord = (input: {
  readonly offset: string
  readonly topic: 'tick' | 'quote'
  readonly symbol: string
  readonly providerMessageAtMs: number
  readonly receivedAtMs: number
  readonly sessionId?: string
  readonly price?: string
  readonly volume?: string
  readonly side?: string
  readonly bid?: readonly [string, string]
  readonly ask?: readonly [string, string]
}) => {
  const basic = Buffer.concat([
    pbString(1, input.symbol),
    pbString(2, `inst-${input.symbol}`),
    pbString(3, String(input.providerMessageAtMs)),
    pbString(4, 'RTH'),
  ])
  const level = (fieldNumber: number, pair: readonly [string, string]) =>
    pbBytes(fieldNumber, Buffer.concat([pbString(1, pair[0]), pbString(2, pair[1])]))
  const payload =
    input.topic === 'tick'
      ? Buffer.concat([
          pbBytes(1, basic),
          pbString(2, '12:30:00'),
          pbString(3, input.price ?? '100.50'),
          pbString(4, input.volume ?? '100'),
          ...(input.side === undefined ? [] : [pbString(5, input.side)]),
        ])
      : Buffer.concat([
          pbBytes(1, basic),
          ...(input.ask ? [level(2, input.ask)] : []),
          ...(input.bid ? [level(3, input.bid)] : []),
        ])
  return {
    topic: WEBULL_TOPIC,
    partition: 0,
    offset: input.offset,
    timestampMs: input.receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `7e8cfeb4-538f-42bd-b2bf-${input.offset.padStart(12, '0')}`,
      receivedAt: new Date(input.receivedAtMs).toISOString(),
      source: { type: 'mqtt', sessionId: input.sessionId ?? SESSION_ID, topic: input.topic },
      payloadBase64: payload.toString('base64'),
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
    }),
  }
}

const attachWebullMqtt =
  (input: {
    readonly symbols: readonly string[]
    readonly priceFor: (symbol: string) => {
      readonly bid: number
      readonly ask: number
      readonly tickPrice: number
    }
    readonly staleIexTradeFor?: readonly string[]
  }) =>
  (cut: StreamingFixtureCut, ctx: { readonly query: StreamingFixtureQuery; readonly observedAt: string }) => {
    const observedAtMs = Date.parse(ctx.observedAt)
    const b1Start = Math.floor((observedAtMs - 15_000) / 5_000) * 5_000
    const b2Start = b1Start + 5_000
    const source = cut.projection.sources.get(ctx.query.universeId)
    if (source === undefined) throw new Error('Missing fixture source')
    const universe = { ...source, topics: { ...source.topics, webullBars: WEBULL_TOPIC } }

    let projection: StreamingFixtureCut['projection'] = {
      ...cut.projection,
      webull: { ...cut.projection.webull, topic: WEBULL_TOPIC },
    }
    if (input.staleIexTradeFor !== undefined && input.staleIexTradeFor.length > 0) {
      const staleAt = new Date(observedAtMs - 17_290).toISOString()
      const trades = new Map(projection.trades)
      const tradeHistory = new Map(projection.tradeHistory)
      for (const sym of input.staleIexTradeFor) {
        const existing = trades.get(sym)
        if (existing === undefined) throw new Error(`Missing IEX trade for ${sym}`)
        const staleTrade = { ...existing, value: { ...existing.value, eventAt: staleAt, ingestedAt: staleAt } }
        trades.set(sym, staleTrade)
        tradeHistory.set(sym, [staleTrade])
      }
      projection = { ...projection, trades, tradeHistory }
    }

    let offset = 0
    for (const symbol of input.symbols) {
      const px = input.priceFor(symbol)
      const tickTs1 = b1Start + 1_000
      const tickTs2 = b2Start + 1_200
      const quoteTs = observedAtMs - 600
      projection = incorporateMarketRecord(
        projection,
        makeMqttRecord({
          offset: String(offset++),
          topic: 'tick',
          symbol,
          providerMessageAtMs: tickTs1,
          receivedAtMs: tickTs1 + 40,
          price: px.ask.toFixed(2),
          volume: '200',
          side: 'B',
        }),
        universe,
        tickTs1 + 90,
      )
      projection = incorporateMarketRecord(
        projection,
        makeMqttRecord({
          offset: String(offset++),
          topic: 'tick',
          symbol,
          providerMessageAtMs: tickTs2,
          receivedAtMs: tickTs2 + 45,
          price: (px.ask + 0.02).toFixed(2),
          volume: '150',
          side: 'G',
        }),
        universe,
        tickTs2 + 95,
      )
      projection = incorporateMarketRecord(
        projection,
        makeMqttRecord({
          offset: String(offset++),
          topic: 'quote',
          symbol,
          providerMessageAtMs: quoteTs,
          receivedAtMs: quoteTs + 35,
          bid: [px.bid.toFixed(2), '400'],
          ask: [px.ask.toFixed(2), '100'],
        }),
        universe,
        quoteTs + 75,
      )
    }

    return {
      ...cut,
      projection,
      positions: [...cut.positions, { topic: WEBULL_TOPIC, partition: 0, offset: String(offset) }].toSorted((a, b) =>
        a.topic.localeCompare(b.topic),
      ),
      bootstrap: {
        ...cut.bootstrap,
        partitions: [
          ...cut.bootstrap.partitions,
          { topic: WEBULL_TOPIC, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: String(offset) },
        ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
      },
    }
  }

const makeEvidence = (overrides: Partial<ObservedWebullTapeEvidence> = {}): ObservedWebullTapeEvidence => {
  const cutoffMs = Date.parse('2026-12-29T17:30:02.000Z')
  const bucketStart = Math.floor((cutoffMs - 15_000) / 5_000) * 5_000
  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)
  return {
    schemaVersion: XENON_WEBULL_TAPE_EVIDENCE_SCHEMA_VERSION,
    provider: 'webull',
    feed: 'nasdaq_basic',
    topic: WEBULL_TOPIC,
    symbol: 'AMD',
    cutoffAt: new Date(cutoffMs).toISOString(),
    maximumFreshAgeMs: 10_000,
    tradeWindowMs: 30_000,
    bucketDurationMs: 5_000,
    latestQuote: {
      sessionId: SESSION_ID,
      captureId: '55555555-5555-4555-8555-555555555555',
      instrumentId: 'inst-AMD',
      providerMessageAtMs: cutoffMs - 500,
      providerSession: 'RTH',
      receivedAt: isoNanos(cutoffMs - 450),
      availableAtMs: cutoffMs - 400,
      sequence: 10,
      sourcePartition: 0,
      sourceOffset: '10',
      payloadSha256: hashA,
      recordHash: hashB,
      bidPrice: '100.00',
      bidSize: '400',
      askPrice: '100.10',
      askSize: '100',
    },
    latestTick: {
      sessionId: SESSION_ID,
      captureId: '66666666-6666-4666-8666-666666666666',
      instrumentId: 'inst-AMD',
      providerMessageAtMs: cutoffMs - 400,
      providerSession: 'RTH',
      receivedAt: isoNanos(cutoffMs - 360),
      availableAtMs: cutoffMs - 320,
      sequence: 11,
      sourcePartition: 0,
      sourceOffset: '11',
      payloadSha256: hashA,
      recordHash: hashB,
      tradeClock: '12:30:01',
      price: '100.12',
      volume: '100',
      providerSide: 'G',
    },
    tradeBuckets: [
      {
        symbol: 'AMD',
        sessionId: SESSION_ID,
        bucketStartMs: bucketStart,
        tickCount: 2,
        totalVolume: '100',
        buyAggressorVolume: '80',
        sellAggressorVolume: '20',
        neutralVolume: '0',
        firstPrice: '100.05',
        lastPrice: '100.10',
        lowPrice: '100.05',
        highPrice: '100.10',
        firstProviderMessageAtMs: bucketStart + 200,
        lastProviderMessageAtMs: bucketStart + 1_200,
        lastReceivedAt: isoNanos(bucketStart + 1_250),
        firstSequence: 1,
        lastSequence: 2,
        maxAvailableAtMs: bucketStart + 1_300,
        captureChainHash: hashA,
      },
      {
        symbol: 'AMD',
        sessionId: SESSION_ID,
        bucketStartMs: bucketStart + 5_000,
        tickCount: 1,
        totalVolume: '100',
        buyAggressorVolume: '70',
        sellAggressorVolume: '20',
        neutralVolume: '10',
        firstPrice: '100.10',
        lastPrice: '100.12',
        lowPrice: '100.10',
        highPrice: '100.12',
        firstProviderMessageAtMs: bucketStart + 5_500,
        lastProviderMessageAtMs: bucketStart + 5_500,
        lastReceivedAt: isoNanos(bucketStart + 5_550),
        firstSequence: 3,
        lastSequence: 3,
        maxAvailableAtMs: bucketStart + 5_600,
        captureChainHash: hashB,
      },
    ],
    ...overrides,
  }
}

describe('V60 Webull MQTT tape & depth corroboration', () => {
  test('preserves live signed PAPER authority hashes bit-for-bit', () => {
    const parameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV60OrderFlowDocument))
    const protocolHash = Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash: jevBehaviorHash,
        parameterHash,
        parameterSchemaVersion: candidateJevProtocolV60OrderFlowDocument.schemaVersion,
      }),
    )
    expect(v60OrderFlowEquityPolicyHash).toBe('e4379b47c0db32e01b6bb376a1c24b38d8bcd382d941833fe895e9fb2b3852c1')
    expect(parameterHash).toBe('50138e53385cebdbadb8c0f20bac8f2611ef1255a6275f42500f15eacd204825')
    expect(protocolHash).toBe('d1a99ff4ca0bc68559b28197e59d17a96127c3ac6a9b17ada781cd490c41f95a')
  })

  test('classifies aggressor flow, print placement vs IEX, and depth balance for LONG/SHORT with split guards', () => {
    const ev = makeEvidence()
    const longCtx = classifyWebullTapeContext({
      evidence: ev,
      side: 'LONG',
      iexQuote: { bid: 100.0, ask: 100.1 },
    })
    expect(longCtx).toEqual({
      tapeCoverage: 'MULTI_BUCKET',
      aggressorFlow: 'FAVORABLE',
      latestPrintVsIexQuote: 'FAVORABLE_BEYOND_IEX_QUOTE',
      depthBalance: 'FAVORABLE_HEAVY',
    })
    expect(Buffer.byteLength(JSON.stringify(longCtx))).toBeLessThanOrEqual(WEBULL_TAPE_CONTEXT_MAX_BYTES)

    const shortCtx = classifyWebullTapeContext({
      evidence: ev,
      side: 'SHORT',
      iexQuote: { bid: 100.0, ask: 100.1 },
    })
    expect(shortCtx).toEqual({
      tapeCoverage: 'MULTI_BUCKET',
      aggressorFlow: 'ADVERSE',
      latestPrintVsIexQuote: 'ADVERSE_BEYOND_IEX_QUOTE',
      depthBalance: 'ADVERSE_HEAVY',
    })

    // Edge & locked quote placement.
    expect(
      classifyWebullTapeContext({
        evidence: ev,
        side: 'LONG',
        iexQuote: { bid: 100.12, ask: 100.12 },
      }).latestPrintVsIexQuote,
    ).toBe('INSIDE_IEX_QUOTE')
    expect(
      classifyWebullTapeContext({
        evidence: makeEvidence({ latestTick: { ...ev.latestTick!, price: '100.10' } }),
        side: 'LONG',
        iexQuote: { bid: 100.0, ask: 100.1 },
      }).latestPrintVsIexQuote,
    ).toBe('AT_FAVORABLE_EDGE')
    expect(
      classifyWebullTapeContext({
        evidence: makeEvidence({ latestTick: { ...ev.latestTick!, price: '100.00' } }),
        side: 'LONG',
        iexQuote: { bid: 100.0, ask: 100.1 },
      }).latestPrintVsIexQuote,
    ).toBe('AT_ADVERSE_EDGE')

    // Unsigned / neutral ticks produce UNAVAILABLE aggressor flow.
    const neutralOnly = makeEvidence({
      tradeBuckets: [
        {
          ...ev.tradeBuckets[0]!,
          buyAggressorVolume: '0',
          sellAggressorVolume: '0',
          neutralVolume: '100',
        },
      ],
    })
    expect(
      classifyWebullTapeContext({ evidence: neutralOnly, side: 'LONG', iexQuote: { bid: 100.0, ask: 100.1 } }),
    ).toMatchObject({ tapeCoverage: 'SINGLE_BUCKET', aggressorFlow: 'UNAVAILABLE' })

    // Split-scale mismatch (>=20%) fails both cross-venue fields closed.
    const splitMismatch = classifyWebullTapeContext({
      evidence: ev,
      side: 'LONG',
      iexQuote: { bid: 200.0, ask: 200.2 },
    })
    expect(splitMismatch.latestPrintVsIexQuote).toBe('UNAVAILABLE')
    expect(splitMismatch.depthBalance).toBe('UNAVAILABLE')

    // One-sided / crossed Webull quote fails depthBalance closed.
    expect(
      classifyWebullTapeContext({
        evidence: makeEvidence({
          latestQuote: { ...ev.latestQuote!, bidPrice: null, bidSize: null },
        }),
        side: 'LONG',
        iexQuote: { bid: 100.0, ask: 100.1 },
      }).depthBalance,
    ).toBe('UNAVAILABLE')
    expect(
      classifyWebullTapeContext({
        evidence: makeEvidence({
          latestQuote: { ...ev.latestQuote!, bidPrice: '100.20', askPrice: '100.10' },
        }),
        side: 'LONG',
        iexQuote: { bid: 100.0, ask: 100.1 },
      }).depthBalance,
    ).toBe('UNAVAILABLE')

    // Undefined evidence returns UNAVAILABLE summary.
    expect(classifyWebullTapeContext({ evidence: undefined, side: 'LONG', iexQuote: { bid: 100, ask: 101 } })).toEqual(
      UNAVAILABLE_WEBULL_TAPE_CONTEXT,
    )

    // Schema invariant: aggressorFlow cannot be FAVORABLE when tapeCoverage is UNAVAILABLE.
    expect(
      Schema.is(WebullTapeContextSchema)({
        tapeCoverage: 'UNAVAILABLE',
        aggressorFlow: 'FAVORABLE',
        latestPrintVsIexQuote: 'UNAVAILABLE',
        depthBalance: 'UNAVAILABLE',
      }),
    ).toBe(false)
  })

  test('corroborates sparse-IEX candidates in signed V60_ORDER_FLOW ENTRY and cold-replays identically', () => {
    const baselineFixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
    })
    const baselineBatch = prepareObservedBatchRequests(baselineFixture, { featureFlags: OBSERVED_ON_FLAGS })
    const baselineAmd = baselineBatch.plan.candidates.find((c) => c.symbol === 'AMD')
    if (baselineAmd?.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected baseline AMD requested')
    const baseQuote = record(record(baselineAmd.request.request.numericalState['candidate'])['quote'])
    const amdBid = Number(baseQuote['bid'])
    const amdAsk = Number(baseQuote['ask'])

    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
      patchCut: attachWebullMqtt({
        symbols: ['AMD', 'MSFT'],
        priceFor: (sym) =>
          sym === 'AMD'
            ? { bid: amdBid, ask: amdAsk, tickPrice: amdAsk + 0.02 }
            : { bid: amdBid, ask: amdAsk, tickPrice: amdAsk },
        staleIexTradeFor: ['AMD'],
      }),
    })

    const rows = Result.getOrThrow(persistIntradayRecordRows(fixture.snapshot))
    const replayedSnapshot = Result.getOrThrow(reproduceStreamingSnapshot(fixture.snapshot.manifest, rows))
    expect(replayedSnapshot.manifest).toEqual(fixture.snapshot.manifest)

    const batch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested.length).toBeGreaterThanOrEqual(1)
    const amdReq = requested.find((c) => c.symbol === 'AMD')
    if (amdReq?.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD requested')

    // IEX funding and chartSource remain unchanged; IEX stays the authorizing source.
    expect(amdReq.request.request.funding).toEqual(baselineAmd.request.request.funding)
    expect(amdReq.request.request.chartSource).toEqual(baselineAmd.request.request.chartSource)

    // Quantify coverage gain: AMD had a 17.29s stale IEX latestTrade & UNAVAILABLE IEX trade flow, now has corroborated Webull tape!
    const amdCandidateState = record(amdReq.request.request.numericalState['candidate'])
    expect(record(amdCandidateState['latestTrade'])['ageMs']).toBe(17_290)
    expect(amdCandidateState['webullTapeEvidence']).toBeDefined()

    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdReq.request.request))
    expect(built.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
    expect(built.jevRequest.state.candidate.webullTape).toEqual({
      tapeCoverage: 'MULTI_BUCKET',
      aggressorFlow: 'FAVORABLE',
      latestPrintVsIexQuote: 'FAVORABLE_BEYOND_IEX_QUOTE',
      depthBalance: 'FAVORABLE_HEAVY',
    })
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    expect(Buffer.byteLength(JSON.stringify(built.jevRequest.state))).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
    expect(Buffer.byteLength(JSON.stringify(built.jevRequest.state.candidate.webullTape))).toBeLessThanOrEqual(
      WEBULL_TAPE_CONTEXT_MAX_BYTES,
    )

    // Reversed options, response decode, and filter evaluation.
    const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.jevRequest))
    expect(reversed.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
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

    // Full batch cold replay reproduces identically.
    const reproducedBatch = Result.getOrThrow(
      reproduceJevTradingSignalBatch(structuredClone(fixture.observation.payload), structuredClone(batch.plan), {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(reproducedBatch.batchId).toBe(batch.plan.batchId)

    // Tamper rejections on webullTapeEvidence and featureInputs.webullTape.
    const tamperedEv = structuredClone(amdReq.request.request)
    record(record(tamperedEv.numericalState['candidate'])['webullTapeEvidence'])['symbol'] = 'MSFT'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedEv))).toBe(true)

    const tamperedVol = structuredClone(amdReq.request.request)
    const evObj = record(record(tamperedVol.numericalState['candidate'])['webullTapeEvidence'])
    const buckets = evObj['tradeBuckets'] as Record<string, Schema.Json>[]
    buckets[0]!['totalVolume'] = '99999'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedVol))).toBe(true)

    const tamperedSummary = structuredClone(amdReq.request.request)
    record(record(tamperedSummary.numericalState['xenonCandidate'])['featureInputs'])['webullTape'] = {
      tapeCoverage: 'MULTI_BUCKET',
      aggressorFlow: 'ADVERSE',
      latestPrintVsIexQuote: 'ADVERSE_BEYOND_IEX_QUOTE',
      depthBalance: 'ADVERSE_HEAVY',
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedSummary))).toBe(true)
  })

  test('rejects tampered persisted evidence and isolates non-order-flow protocols', () => {
    const ev = makeEvidence()
    const expected = {
      feed: 'iex',
      symbol: 'AMD',
      sessionOpenAt: '2026-12-29T14:30:00.000Z',
      sessionCloseAt: '2026-12-29T21:00:00.000Z',
      observedAt: ev.cutoffAt,
      maximumFreshAgeMs: 10_000,
    }
    expect(verifyObservedWebullTapeEvidence(ev, expected)).toBeDefined()
    const crossedQuoteEvidence = makeEvidence({
      latestQuote: { ...ev.latestQuote!, bidPrice: '100.20', askPrice: '100.10' },
    })
    const verifiedCrossed = verifyObservedWebullTapeEvidence(crossedQuoteEvidence, expected)
    expect(verifiedCrossed).toBeDefined()
    expect(
      classifyWebullTapeContext({
        evidence: verifiedCrossed,
        side: 'LONG',
        iexQuote: { bid: 100.0, ask: 100.1 },
      }).depthBalance,
    ).toBe('UNAVAILABLE')
    const invalidCases = [
      { ...ev, symbol: 'MSFT' },
      { ...ev, cutoffAt: '2026-12-29T17:30:03.000Z' },
      { ...ev, latestQuote: { ...ev.latestQuote!, sessionId: '99999999-9999-4999-8999-999999999999' } },
      { ...ev, latestTick: { ...ev.latestTick!, receivedAt: isoNanos(Date.parse(ev.cutoffAt) + 1) } },
      { ...ev, latestTick: { ...ev.latestTick!, providerMessageAtMs: Date.parse(ev.cutoffAt) - 10_001 } },
      { ...ev, tradeBuckets: [{ ...ev.tradeBuckets[0]!, totalVolume: '999' }] },
      { ...ev, tradeBuckets: [{ ...ev.tradeBuckets[0]!, lowPrice: '200' }] },
    ]
    for (const bad of invalidCases) {
      expect(verifyObservedWebullTapeEvidence(bad, expected)).toBeUndefined()
    }

    const webullTape = {
      tapeCoverage: 'MULTI_BUCKET' as const,
      aggressorFlow: 'FAVORABLE' as const,
      latestPrintVsIexQuote: 'AT_FAVORABLE_EDGE' as const,
      depthBalance: 'FAVORABLE_LEAN' as const,
    }
    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: makeXenonFeatureInputs({ webullTape }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v60',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: makeXenonFeatureInputs({ webullTape }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v59',
        }),
      ),
    ).toBe(true)
    expect(candidateJevProtocolV59Document.schemaVersion).toBe('bayn.jev.protocol.v59')
    expect(candidateJevProtocolV60Document.schemaVersion).toBe('bayn.jev.protocol.v60')
  })
})

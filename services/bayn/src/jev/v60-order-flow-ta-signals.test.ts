import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { MarketFeatureFailure } from '../market-data/features/feature-core'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevCandidatePlanStatus } from './batch'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
} from './protocol'
import { SINGLE_STAGE_MAX_STATE_BYTES, SINGLE_STAGE_MAX_WIRE_BYTES } from './single-stage-kernel'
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
import { xenonV59RequestFromObservation } from './trading-signals'
import { observedMarketForCandidate, type ObservedMarket } from './xenon-observed-market'
import { makeObservedEntryFixture, prepareObservedBatchRequests } from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import { UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './xenon-tape-context'
import {
  TA_SIGNALS_CONTEXT_MAX_BYTES,
  TA_SIGNALS_TOPIC,
  TaSignalsContextSchema,
  UNAVAILABLE_TA_SIGNALS_CONTEXT,
  XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION,
  buildObservedTaSignalEvidenceFromManifest,
  classifyTaSignalsContext,
  verifyObservedTaSignalEvidence,
  type ManifestTaSignals,
  type TaSignal,
  type TaSignalDecoder,
  type XenonTaSignalsContext,
} from './xenon-ta-signals'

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
  minuteEndDepthBalance: 'FAVORABLE_LEAN',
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

// Test-only JSON envelope encoder/decoder standing in for sibling arm `wiredecode`
// (`services/bayn/src/market-data/streaming/ta-signal.ts`). Never used in production.
const encodeTestTaSignal = (signal: TaSignal): string => Buffer.from(JSON.stringify(signal), 'utf8').toString('base64')
const testTaSignalDecoder: TaSignalDecoder = (bytes: Buffer) => {
  try {
    return Result.succeed(JSON.parse(bytes.toString('utf8')) as TaSignal)
  } catch (cause) {
    return Result.fail(new MarketFeatureFailure({ reason: 'schema', message: 'invalid test TA payload', cause }))
  }
}

const BASE_SESSION = {
  feed: 'iex' as const,
  sessionOpenAt: '2026-12-29T14:30:00.000Z',
  sessionCloseAt: '2026-12-29T21:00:00.000Z',
  windowEndAt: '2026-12-29T15:00:00.000Z',
  observedAt: '2026-12-29T15:00:05.000Z',
}

const makePt1sSignal = (overrides: Partial<TaSignal> = {}): TaSignal => ({
  symbol: 'NVDA',
  seq: 100,
  eventTs: '2026-12-29T14:59:59.000Z',
  ingestTs: '2026-12-29T15:00:01.000Z',
  isFinal: true,
  source: 'torghut-ta',
  window: {
    size: 'PT1S',
    step: 'PT1S',
    start: '2026-12-29T14:59:58.000Z',
    end: '2026-12-29T14:59:59.000Z',
  },
  ...overrides,
})

const makePt1mSignal = (overrides: Partial<TaSignal> = {}): TaSignal => ({
  symbol: 'NVDA',
  seq: 200,
  eventTs: '2026-12-29T15:00:00.000Z',
  ingestTs: '2026-12-29T15:00:02.000Z',
  isFinal: true,
  source: 'torghut-ta',
  window: {
    size: 'PT1M',
    step: 'PT1M',
    start: '2026-12-29T14:59:00.000Z',
    end: '2026-12-29T15:00:00.000Z',
  },
  ...overrides,
})

const makeRecord = (
  signal: TaSignal,
  overrides: Partial<ManifestTaSignals['records'][number]> = {},
): ManifestTaSignals['records'][number] => ({
  symbol: signal.symbol,
  partition: 0,
  offset: '10',
  sequence: 1,
  availableAtMs: Date.parse(BASE_SESSION.observedAt) - 1_000,
  value: encodeTestTaSignal(signal),
  ...overrides,
})

describe('V60 order-flow optional TA signals consumer', () => {
  test('extracts causal fresh PT1S and PT1M deterministically and fails closed on invalid inputs', () => {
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

    // Records present without injected decoder must fail closed (never stub or ignore).
    const pt1s = makePt1sSignal({ vwap: { session: 100, w5m: 100 } })
    const noDecoder = buildObservedTaSignalEvidenceFromManifest({
      ...BASE_SESSION,
      symbol: 'NVDA',
      manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(pt1s)] },
    })
    expect(Result.isFailure(noDecoder)).toBe(true)

    // Non-IEX feed fails closed.
    const nonIex = buildObservedTaSignalEvidenceFromManifest({
      ...BASE_SESSION,
      feed: 'sip',
      symbol: 'NVDA',
      manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(pt1s)] },
      decodeTaSignal: testTaSignalDecoder,
    })
    expect(Result.isFailure(nonIex)).toBe(true)

    // Wrong topic fails closed.
    const wrongTopic = buildObservedTaSignalEvidenceFromManifest({
      ...BASE_SESSION,
      symbol: 'NVDA',
      manifestTaSignals: { topic: 'torghut.trades.v1', records: [makeRecord(pt1s)] },
      decodeTaSignal: testTaSignalDecoder,
    })
    expect(Result.isFailure(wrongTopic)).toBe(true)

    // Symbol mismatch fails closed.
    const symbolMismatch = buildObservedTaSignalEvidenceFromManifest({
      ...BASE_SESSION,
      symbol: 'NVDA',
      manifestTaSignals: {
        topic: TA_SIGNALS_TOPIC,
        records: [makeRecord(makePt1sSignal({ symbol: 'AMD' }), { symbol: 'NVDA' })],
      },
      decodeTaSignal: testTaSignalDecoder,
    })
    expect(Result.isFailure(symbolMismatch)).toBe(true)

    // Non-canonical base64 fails closed.
    const badBase64 = buildObservedTaSignalEvidenceFromManifest({
      ...BASE_SESSION,
      symbol: 'NVDA',
      manifestTaSignals: {
        topic: TA_SIGNALS_TOPIC,
        records: [{ ...makeRecord(pt1s), value: 'not-canonical!!!' }],
      },
      decodeTaSignal: testTaSignalDecoder,
    })
    expect(Result.isFailure(badBase64)).toBe(true)

    // Decoder failure fails closed.
    const decoderFail = buildObservedTaSignalEvidenceFromManifest({
      ...BASE_SESSION,
      symbol: 'NVDA',
      manifestTaSignals: {
        topic: TA_SIGNALS_TOPIC,
        records: [{ ...makeRecord(pt1s), value: Buffer.from('not-json', 'utf8').toString('base64') }],
      },
      decodeTaSignal: testTaSignalDecoder,
    })
    expect(Result.isFailure(decoderFail)).toBe(true)

    // Ignores non-final, future, pre-open, post-close, stale PT1S (savepoint replay lag), and wrong-end PT1M.
    const filtered = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [
            makeRecord(makePt1sSignal({ isFinal: false, seq: 1, vwap: { session: 90, w5m: 90 } }), {
              offset: '1',
              sequence: 1,
            }),
            makeRecord(makePt1sSignal({ seq: 2, ingestTs: '2026-12-29T15:00:06.000Z' }), { offset: '2', sequence: 2 }),
            makeRecord(
              makePt1sSignal({
                seq: 3,
                eventTs: '2026-12-29T15:00:06.000Z',
                window: { size: 'PT1S', start: '2026-12-29T15:00:05.000Z', end: '2026-12-29T15:00:06.000Z' },
              }),
              { offset: '3', sequence: 3 },
            ),
            makeRecord(
              makePt1sSignal({
                seq: 4,
                window: { size: 'PT1S', start: '2026-12-29T14:29:58.000Z', end: '2026-12-29T14:29:59.000Z' },
              }),
              { offset: '4', sequence: 4 },
            ),
            makeRecord(
              makePt1sSignal({
                seq: 5,
                eventTs: '2026-12-29T14:58:58.000Z',
                window: { size: 'PT1S', start: '2026-12-29T14:58:57.000Z', end: '2026-12-29T14:58:58.000Z' },
              }),
              { offset: '5', sequence: 5 },
            ),
            makeRecord(makePt1sSignal({ seq: 6 }), {
              offset: '6',
              sequence: 6,
              availableAtMs: Date.parse(BASE_SESSION.observedAt) + 1,
            }),
            makeRecord(
              makePt1mSignal({
                seq: 7,
                eventTs: '2026-12-29T14:59:00.000Z',
                window: { size: 'PT1M', start: '2026-12-29T14:58:00.000Z', end: '2026-12-29T14:59:00.000Z' },
                imbalance: { spread: 0.01, bidPx: 100, askPx: 100.01, bidSz: 900, askSz: 100 },
              }),
              { offset: '7', sequence: 7 },
            ),
          ],
        },
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(filtered.pt1s).toBeNull()
    expect(filtered.pt1m).toBeNull()

    // Deterministic latest selection across multiple causal records (ignoring unrelated symbol AMD).
    const olderPt1s = makePt1sSignal({
      seq: 10,
      eventTs: '2026-12-29T14:59:50.000Z',
      window: { size: 'PT1S', start: '2026-12-29T14:59:49.000Z', end: '2026-12-29T14:59:50.000Z' },
      vwap: { session: 95, w5m: 95 },
    })
    const newerPt1s = makePt1sSignal({
      seq: 11,
      eventTs: '2026-12-29T14:59:59.000Z',
      window: { size: 'PT1S', start: '2026-12-29T14:59:58.000Z', end: '2026-12-29T14:59:59.000Z' },
      vwap: { session: 100.3, w5m: 100.2 },
    })
    const newerPt1sHigherSeq = makePt1sSignal({
      seq: 12,
      eventTs: '2026-12-29T14:59:59.000Z',
      window: { size: 'PT1S', start: '2026-12-29T14:59:58.000Z', end: '2026-12-29T14:59:59.000Z' },
      vwap: { session: 99.7, w5m: 99.8 },
    })
    const amdPt1s = makePt1sSignal({ symbol: 'AMD', seq: 99, vwap: { session: 50, w5m: 50 } })
    const validPt1m = makePt1mSignal({
      seq: 50,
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
            makeRecord(newerPt1sHigherSeq, { offset: '4', sequence: 4 }),
            makeRecord(olderPt1s, { offset: '2', sequence: 2 }),
            makeRecord(newerPt1s, { offset: '3', sequence: 3 }),
            makeRecord(validPt1m, { offset: '5', sequence: 5 }),
          ],
        },
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(selected.pt1s?.seq).toBe('12')
    expect(selected.pt1s?.vwap).toEqual({ session: 99.7, w5m: 99.8 })
    expect(selected.pt1m?.seq).toBe('50')
  })

  test('preserves Tuesday partial readiness honesty and exact LONG vs SHORT directional symmetry', () => {
    // 1. Mirrors 15/15 Tuesday latest NVDA PT1S seconds: all indicator fields null -> UNAVAILABLE, not adverse.
    const allNullPt1s = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: { topic: TA_SIGNALS_TOPIC, records: [makeRecord(makePt1sSignal())] },
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(classifyTaSignalsContext({ evidence: allNullPt1s, side: 'LONG', referencePrice: 100 })).toEqual(
      UNAVAILABLE_TA_SIGNALS_CONTEXT,
    )
    expect(classifyTaSignalsContext({ evidence: allNullPt1s, side: 'SHORT', referencePrice: 100 })).toEqual(
      UNAVAILABLE_TA_SIGNALS_CONTEXT,
    )

    // 2. VWAP-only PT1S (both session+w5m, and session-only with w5m null).
    const vwapBoth = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ vwap: { session: 100, w5m: 99.8 } }))],
        },
        decodeTaSignal: testTaSignalDecoder,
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
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(classifyTaSignalsContext({ evidence: vwapSessionOnly, side: 'LONG', referencePrice: 100.1 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondSessionVwapPosture: 'FAVORABLE_SLIGHT',
    })

    // 3. Bollinger-only PT1S (mirrors 120/10191 Tuesday first-second NVDA signals).
    // Never fakes RSI or volatility readiness; never double-counts Bollinger into secondVolatilityState.
    const bollOnly = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ boll: { mid: 100, upper: 101, lower: 99 } }))],
        },
        decodeTaSignal: testTaSignalDecoder,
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

    // 4. Trend group confirmation: ema only, macd only, agreeing, disagreeing -> MIXED.
    const emaUp = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ ema: { ema12: 101, ema26: 100 } }))],
        },
        decodeTaSignal: testTaSignalDecoder,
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
        decodeTaSignal: testTaSignalDecoder,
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
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: trendMixed, side: 'LONG', referencePrice: 100 }).secondTrendConfirmation,
    ).toBe('MIXED')

    // 5. Oscillator group confirmation: rsi only, agreeing, disagreeing -> MIXED.
    const oscAgree = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ rsi14: 74, boll: { mid: 100, upper: 101, lower: 99 } }))],
        },
        decodeTaSignal: testTaSignalDecoder,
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
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: oscMixed, side: 'LONG', referencePrice: 100 }).secondOscillatorPosture,
    ).toBe('MIXED')

    // 6. Realized 60s volatility buckets.
    const volHigh = Result.getOrThrow(
      buildObservedTaSignalEvidenceFromManifest({
        ...BASE_SESSION,
        symbol: 'NVDA',
        manifestTaSignals: {
          topic: TA_SIGNALS_TOPIC,
          records: [makeRecord(makePt1sSignal({ volRealized: { w60s: 0.001 } }))],
        },
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(
      classifyTaSignalsContext({ evidence: volHigh, side: 'LONG', referencePrice: 100 }).secondVolatilityState,
    ).toBe('HIGH')

    // 7. PT1M consumed ONLY for fresh end-of-window imbalance; PT1M indicators MUST be ignored.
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
        decodeTaSignal: testTaSignalDecoder,
      }),
    )
    expect(pt1mOnlyIndicators.pt1s).toBeNull()
    expect(classifyTaSignalsContext({ evidence: pt1mOnlyIndicators, side: 'LONG', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      minuteEndDepthBalance: 'FAVORABLE_HEAVY',
    })
    expect(classifyTaSignalsContext({ evidence: pt1mOnlyIndicators, side: 'SHORT', referencePrice: 100 })).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      minuteEndDepthBalance: 'ADVERSE_HEAVY',
    })
  })

  test('grounds all 6 taSignals fields on 5 non-overlapping axes within byte budget and lint rules', () => {
    const taKeys = Object.keys(TaSignalsContextSchema.fields)
    expect(taKeys.length).toBe(6)
    expect(Object.keys(V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER).sort()).toEqual(taKeys.toSorted())
    expect(V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES.length).toBe(5)
    expect(new Set(V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES).size).toBe(5)
    expect(V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER).toEqual({
      secondFiveMinuteVwapPosture: names.vwapPosture,
      secondSessionVwapPosture: names.vwapPosture,
      secondTrendConfirmation: names.favorableExcursion,
      secondOscillatorPosture: names.exhaustionChase,
      secondVolatilityState: names.tapeRegime,
      minuteEndDepthBalance: names.tapeQuality,
    })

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

    // Linter rejects missing inspect, ungrounded owner, non-owner overlap, and dangling path.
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
  })

  test('verifies sealed request round-trip, tamper rejection, adverse vetoes, and protocol version isolation', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
    })

    // Switch OFF keeps CHART_ONLY with zero TA evidence.
    const offBatch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_OFF_FLAGS })
    for (const candidate of offBatch.plan.candidates) {
      if (candidate.status !== JevCandidatePlanStatus.Requested) continue
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(candidate.request.request))
      expect(built.jevRequest.state.candidate.taSignals).toBeUndefined()
      expect(record(candidate.request.request.numericalState['candidate'])['taSignalEvidence']).toBeUndefined()
    }

    // Switch ON with empty manifest taSignals attaches verified UNAVAILABLE taSignals and passes sealed checks.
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

    // Tampering with taSignalEvidence or featureInputs.taSignals fails sealed verification closed.
    const tamperedEvidence = structuredClone(amdReq.request.request)
    record(record(tamperedEvidence.numericalState['candidate'])['taSignalEvidence'])['symbol'] = 'MSFT'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedEvidence))).toBe(true)

    const tamperedContext = structuredClone(amdReq.request.request)
    record(record(tamperedContext.numericalState['xenonCandidate'])['featureInputs'])['taSignals'] = sampleTaSignals
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedContext))).toBe(true)

    // Adverse filter rejections still veto cleanly while UNAVAILABLE taSignals admits cleanly.
    const okResp = makeV59Response(built.jevRequest)
    expect(Result.isSuccess(decodeV59JevResponse(built.jevRequest, okResp))).toBe(true)
    const admitted = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: built.jevRequest,
      rawResponse: okResp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(admitted.admitted).toBe(true)

    const exhausted = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: built.jevRequest,
      rawResponse: makeV59Response(built.jevRequest, { exhaustionChase: 0.85 }),
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(exhausted.admitted).toBe(false)
    expect(exhausted.rejectionReason).toBe('RED_FLAG_VETO')

    // Protocol isolation: historical v59 and v60 reject taSignals and preserve hashes byte-for-byte.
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
    expect(v60XenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v60OrderFlowXenonQuestionSetFingerprint).not.toBe(v60XenonQuestionSetFingerprint)
    expect(v60OrderFlowXenonJevPolicyHash).not.toBe(v60XenonJevPolicyHash)
    const historicalV60 = buildV60XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET')
    expect(JSON.stringify(historicalV60)).not.toContain('candidate.taSignals')
  })

  test('round-trips populated manifest.streaming.taSignals with string seq through xenonV59RequestFromObservation', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
    })
    const verified = fixture.owned.verified
    const contexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const amdCtx = contexts.find((c) => c.order.symbol === 'AMD')!
    const msftCtx = contexts.find((c) => c.order.symbol === 'MSFT')!
    const amdQuote = verified.snapshot.latestQuotes['AMD']!
    const msftQuote = verified.snapshot.latestQuotes['MSFT']!
    const amdMid = 0.5 * (amdQuote.bidPrice + amdQuote.askPrice)
    const msftMid = 0.5 * (msftQuote.bidPrice + msftQuote.askPrice)
    const windowEndAt = verified.snapshot.manifest.rangeEndAt
    const windowEndMs = Date.parse(windowEndAt)
    const observedAt = verified.snapshot.manifest.observedAt
    const observedMs = Date.parse(observedAt)
    const sessionOpenAt = verified.snapshot.manifest.rangeStartAt
    const sessionCloseAt = new Date(Date.parse(sessionOpenAt) + 390 * 60_000).toISOString()

    // Use string seq values matching sibling arm `wiredecode` (`codex/bayn-profit29-wiredecode`).
    const amdPt1s: TaSignal = {
      symbol: 'AMD',
      seq: '42',
      eventTs: windowEndAt,
      ingestTs: windowEndAt,
      isFinal: true,
      source: 'ta',
      window: {
        size: 'PT1S',
        step: 'PT1S',
        start: new Date(windowEndMs - 1_000).toISOString(),
        end: windowEndAt,
      },
      vwap: { session: amdMid * 0.998, w5m: amdMid * 0.995 },
      ema: { ema12: amdMid * 1.002, ema26: amdMid * 0.999 },
      macd: { macd: 0.15, signal: 0.08, hist: 0.07 },
      rsi14: 55,
      boll: { mid: amdMid, upper: amdMid * 1.01, lower: amdMid * 0.99 },
      volRealized: { w60s: 0.0002 },
    }
    const amdPt1m: TaSignal = {
      symbol: 'AMD',
      seq: '43',
      eventTs: windowEndAt,
      ingestTs: windowEndAt,
      isFinal: true,
      source: 'ta',
      window: {
        size: 'PT1M',
        step: 'PT1M',
        start: new Date(windowEndMs - 60_000).toISOString(),
        end: windowEndAt,
      },
      imbalance: {
        spread: 0.02,
        bidPx: amdQuote.bidPrice,
        askPx: amdQuote.askPrice,
        bidSz: 700,
        askSz: 300,
      },
    }
    const msftPt1sVwapOnly: TaSignal = {
      symbol: 'MSFT',
      seq: '44',
      eventTs: windowEndAt,
      ingestTs: windowEndAt,
      isFinal: true,
      source: 'ta',
      window: {
        size: 'PT1S',
        step: 'PT1S',
        start: new Date(windowEndMs - 1_000).toISOString(),
        end: windowEndAt,
      },
      vwap: { session: msftMid * 0.999, w5m: null },
    }
    const manifestTaSignals: ManifestTaSignals = {
      topic: TA_SIGNALS_TOPIC,
      records: [
        {
          symbol: 'AMD',
          partition: 0,
          offset: '100',
          sequence: 1,
          availableAtMs: observedMs - 500,
          value: encodeTestTaSignal(amdPt1s),
        },
        {
          symbol: 'AMD',
          partition: 0,
          offset: '101',
          sequence: 2,
          availableAtMs: observedMs - 400,
          value: encodeTestTaSignal(amdPt1m),
        },
        {
          symbol: 'MSFT',
          partition: 0,
          offset: '102',
          sequence: 3,
          availableAtMs: observedMs - 300,
          value: encodeTestTaSignal(msftPt1sVwapOnly),
        },
      ],
    }

    const streamingWithTa = {
      ...verified.snapshot.manifest.streaming,
      taSignals: manifestTaSignals,
    }
    const withTa = {
      ...verified,
      snapshot: {
        ...verified.snapshot,
        manifest: {
          ...verified.snapshot.manifest,
          streaming: streamingWithTa,
        },
      },
    } as typeof verified

    // Populated manifest without an injected decoder MUST fail closed.
    expect(Result.isFailure(xenonV59RequestFromObservation(withTa, amdCtx))).toBe(true)

    const amdEntry = Result.getOrThrow(xenonV59RequestFromObservation(withTa, amdCtx, testTaSignalDecoder))
    const amdBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdEntry.input))
    expect(lintV59XenonJevRequest(amdBuilt.jevRequest)).toEqual([])
    expect(amdBuilt.jevRequest.state.candidate.taSignals).toEqual({
      secondFiveMinuteVwapPosture: 'FAVORABLE_FAR',
      secondSessionVwapPosture: 'FAVORABLE',
      secondTrendConfirmation: 'CONFIRMING',
      secondOscillatorPosture: 'NEUTRAL',
      secondVolatilityState: 'NORMAL',
      minuteEndDepthBalance: 'FAVORABLE_LEAN',
    })
    expect(
      Buffer.byteLength(JSON.stringify(amdBuilt.jevRequest.state.candidate.taSignals), 'utf8'),
    ).toBeLessThanOrEqual(TA_SIGNALS_CONTEXT_MAX_BYTES)
    expect(Buffer.byteLength(JSON.stringify(amdBuilt.jevRequest.state), 'utf8')).toBeLessThanOrEqual(
      SINGLE_STAGE_MAX_STATE_BYTES,
    )
    expect(Buffer.byteLength(JSON.stringify(amdBuilt.jevRequest), 'utf8')).toBeLessThanOrEqual(
      SINGLE_STAGE_MAX_WIRE_BYTES,
    )

    const amdEvidence = record(amdEntry.input.numericalState['candidate'])['taSignalEvidence']
    expect(
      verifyObservedTaSignalEvidence(amdEvidence, {
        feed: 'iex',
        symbol: 'AMD',
        sessionOpenAt,
        sessionCloseAt,
        windowEndAt,
        observedAt,
      }),
    ).toBeDefined()

    // Tampering with populated pt1s or pt1m evidence fails sealed verification closed.
    const tamperedPt1s = structuredClone(amdEntry.input)
    record(record(record(tamperedPt1s.numericalState['candidate'])['taSignalEvidence'])['pt1s'])['rsi14'] = 95
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedPt1s))).toBe(true)

    const tamperedPt1m = structuredClone(amdEntry.input)
    record(record(record(record(tamperedPt1m.numericalState['candidate'])['taSignalEvidence'])['pt1m'])['imbalance'])[
      'bidSz'
    ] = 10
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedPt1m))).toBe(true)

    const okResp = makeV59Response(amdBuilt.jevRequest)
    expect(
      evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV60OrderFlowDocument,
        request: amdBuilt.jevRequest,
        rawResponse: okResp,
        symbol: 'AMD',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(true)

    // Second symbol with VWAP-only PT1S keeps every other field UNAVAILABLE.
    const msftEntry = Result.getOrThrow(xenonV59RequestFromObservation(withTa, msftCtx, testTaSignalDecoder))
    const msftBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(msftEntry.input))
    expect(lintV59XenonJevRequest(msftBuilt.jevRequest)).toEqual([])
    expect(msftBuilt.jevRequest.state.candidate.taSignals).toEqual({
      ...UNAVAILABLE_TA_SIGNALS_CONTEXT,
      secondSessionVwapPosture: 'FAVORABLE_SLIGHT',
    })
  })
})

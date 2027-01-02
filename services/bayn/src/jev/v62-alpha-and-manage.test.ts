import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { IntradayBar, IntradayTrade } from '../market-data/intraday/model'
import { incorporateMarketRecord, type StreamingProjection } from '../market-data/streaming/projection'
import { reproduceStreamingSnapshot } from '../market-data/streaming/replay'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { retainedIntradayExecutionModel } from '../strategy/intraday-market'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  computeObservedP2NetSignal,
  computeObservedP2RegulatoryFeeBps,
  evaluateObservedP2LegEconomics,
  observedP2ContinuationRejection,
  selectObservedP2Candidates,
  type ObservedP2FeeContext,
} from '../strategy/xenon-intraday-core/observed-ranking'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  usdToNotionalMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { jevBatchQuestionSetHash } from './batch'
import { jevModel, type JevRequest } from './contract'
import { decodeStagedEntryHandoff, decodeXenonEntryHandoff, verifyEntryCompletion } from './entry-inference-evidence'
import {
  prepareEntryInferenceInput,
  verifyEntryInferenceSource,
  type EntryInferenceMaterial,
} from './entry-inference-input'
import { buildJevExitAdviceEvidenceState, extractJevExitAdviceMarketEvidence } from './exit-advice-evidence'
import { evaluateJevExitAdviceResponse } from './exit-advice'
import {
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicy,
  jevExitAdvicePolicyHash,
} from './exit-advice-policy'
import { nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { JevPurpose } from './portfolio'
import {
  activeJevProtocolDocument,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
  type JevProtocolMaterial,
} from './protocol'
import { isJevProtocolV62OrNewer } from './protocol-features'
import { isRegisteredJevProtocolVersion } from './protocol-registry'
import { v61EquityPolicyHash, v62EquityPolicyHash } from './protocol-schema'
import { incumbentJevServingPolicy } from './serving-policy'
import { incumbentXenonEntryPolicy, type IncumbentXenonEntrySetup } from './setups/incumbent-entry'
import { lookupSetupByTag } from './setups/registry'
import {
  checkSingleStageStateValue,
  lintSingleStageQuestions,
  type SingleStageJaggednessLintIssue,
} from './single-stage-kernel'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { xenonV59RequestFromObservation, xenonV59RequestMaterialFromObservation } from './trading-signals'
import { v52CandidateSymbols, v60PortfolioRiskPolicy } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput, validateV59XenonEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { evaluateV59XenonJevFilter, warmV62MinuteOneFeaturesFromPriorSession } from './v59-xenon-filter'
import {
  buildV60OrderFlowXenonQuestions,
  V59_XENON_QUESTION_NAMES,
  v60OrderFlowXenonJevPolicyHash,
} from './v59-xenon-prompt'
import {
  buildV62ExitAdviceQuestions,
  classifyV62ActionableZone,
  evaluateV62ExitAdviceResponse,
  isV62ActionableExitAdviceZone,
  v62ExitAdvicePolicy,
  v62ExitAdvicePolicyHash,
  type V62ActionableZoneInput,
} from './v62-exit-advice-policy'
import { v62PortfolioRiskPolicy } from './v62-risk-policy'
import {
  buildV62XenonJevRequest,
  buildV62XenonJevRequestCompact,
  buildV62XenonQuestions,
  lintV62XenonJevRequest,
  matchesV62XenonQuestionsForDirection,
  V62_CANDIDATE_PATHS,
  V62_WEBULL_TAPE_FIELD_OWNER,
  v62XenonJevPolicyHash,
  v62XenonQuestionSetFingerprint,
} from './v62-xenon-prompt'
import { independentXenonChoices, preferIndependentXenonLegs } from './xenon-concentration'
import {
  computeV60P2LegAllocationWeight,
  V60_P2_BPS_MICROS,
  V60_P2_MIN_ALLOCATION_WEIGHT_MICROS,
  V62_P2_OVEREXTENSION_POLICY,
} from './xenon-economics'
import {
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  type StreamingFixtureCut,
  type StreamingFixtureQuery,
} from './xenon-observed.test-support'
import { computeCausalAtr14BpsFromSnapshotBars, fundXenonEntry, priceXenonEntry } from './xenon-orders'
import {
  buildPeerContextIndex,
  matchedPeerCorrelation,
  PEER_CONTEXT_CONFIG,
  V62_PEER_CONTEXT_CONFIG,
} from './xenon-peer-context'
import { makeScaleFixture, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import {
  evaluateObservedP2SubmitEconomics,
  evaluateV62OpeningQuoteCorroboration,
  evaluateXenonPlanWithFullBasket,
  observedRollingContinuationRejection,
  xenonEntryOrdersWithFeatures,
} from './xenon-signals'
import { UNAVAILABLE_WEBULL_TAPE_CONTEXT, WebullTapeContextSchema } from './xenon-webull-tape'

const PINNED_V61_SERVING_POLICY_HASH = '36c77ef11436cbefdbcbfd7cda1bca1490c07a914e1e4ecae4c1b39a04bc0095'
const PINNED_V61_BEHAVIOR_HASH = '5391a8924c304f3efe9f8dde23cc434519dca848239d11a416bb18c86bbade43'
const PINNED_V61_PARAMETER_HASH = '737305a19b3943ef6e19dbebeadd474fa17f64855dc2beaf33eedace449da5a3'
const PINNED_V61_EQUITY_POLICY_HASH = 'dcb760b786dc4da8eefc04bf1e54f9a319eccf121f96d7ded7b9f5fa49acc2e6'
const PINNED_V61_PROTOCOL_HASH = '24e173bff0adce949b41a4603b266055395c6685fc8a60548d2aa53c538d366e'
const PINNED_V61_EXIT_ADVICE_POLICY_HASH = '9ec352961645f3620649009aad5b113133e2dbb410ec70d1336627c7275c51a9'

const DORMANT_V62_SCHEMA_VERSION = 'bayn.jev.protocol.v62' as const

const v61Protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV61Document))
const dormantV62Protocol = Object.freeze({
  ...v61Protocol,
  schemaVersion: DORMANT_V62_SCHEMA_VERSION,
})
const dormantV62ProtocolMaterial = dormantV62Protocol as unknown as JevProtocolMaterial

const WEBULL_TOPIC = 'dorvud.webull.raw.v1'
const WEBULL_SESSION_ID = '55555555-5555-4555-8555-555555555555'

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

const makeWebullMqttRecord = (input: {
  readonly offset: string
  readonly topic: 'tick' | 'quote'
  readonly symbol: string
  readonly providerMessageAtMs: number
  readonly receivedAtMs: number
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
          pbString(2, '09:31:00'),
          pbString(3, input.price ?? '100.50'),
          pbString(4, input.volume ?? '200'),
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
      captureId: `8f9cfeb4-538f-42bd-b2bf-${input.offset.padStart(12, '0')}`,
      receivedAt: new Date(input.receivedAtMs).toISOString(),
      source: { type: 'mqtt', sessionId: WEBULL_SESSION_ID, topic: input.topic },
      payloadBase64: payload.toString('base64'),
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
    }),
  }
}

const makePlannedOrder = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: XenonPlannedEnterOrder['tag'] = 'P2_MID_SEMI',
  refPriceUsd = 100,
  stopBps = 150,
  notionalUsd = 20_000,
): XenonPlannedEnterOrder => {
  const bracketMicros = planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: usdToMicros(refPriceUsd),
    stopBps,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
    safetyTakeProfitBps: 1500,
  })!
  return {
    action: 'ENTER',
    symbol,
    side,
    notionalUsd,
    notionalMicros: usdToNotionalMicros(notionalUsd),
    maxHoldMinutes: 149,
    tag,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    bracketMicros,
  }
}

const makePulseBarsForPeerIndex = (
  symbolSigns: Readonly<Record<string, string>>,
  openAt = '2026-09-04T13:30:00.000Z',
  startMinute = 30,
  endMinute = 60,
) => {
  const openMs = Date.parse(openAt)
  const source = {
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    universeId: 'xenon-test',
    universeSymbolHash: 'a'.repeat(64),
  } as const
  const pulse = (signs: string, step: number) => {
    const sign = step % 2 === 1 ? signs[Math.floor(step / 2)] : undefined
    return sign === '+' ? 5 : sign === '-' ? -5 : 0
  }
  const bars = []
  for (const [symbol, signs] of Object.entries(symbolSigns)) {
    for (let m = startMinute; m <= endMinute; m++) {
      const step = m - startMinute
      const close = (10_000 + step + pulse(signs, step)) / 100
      const eventAt = new Date(openMs + m * 60_000).toISOString()
      const ingestedAt = new Date(openMs + (m + 1) * 60_000).toISOString()
      bars.push({
        ...source,
        provider: 'alpaca',
        symbol,
        eventAt,
        close,
        final: true,
        ingestedAt,
        marketSession: 'regular',
      })
    }
  }
  const windowEndMs = openMs + (endMinute + 1) * 60_000
  const observedAt = new Date(windowEndMs + 1_000).toISOString()
  return buildPeerContextIndex({
    source,
    sessionOpenAt: openAt,
    windowEndMs,
    observedAt,
    startMinute,
    endMinute,
    eligibleSymbols: Object.keys(symbolSigns),
    bars,
  })!
}

describe('Wave 3A dormant bayn.jev.protocol.v62 alpha, P2 correlation, MANAGE policy, webullTape inspect, and dated regulatory fee schedule', () => {
  test('1. live v61 protocol identity, serving policy hash, and exit-advice policy hash remain 100% byte-identical', () => {
    expect(isJevProtocolV62OrNewer(candidateJevProtocolV61Document)).toBe(false)
    expect(isJevProtocolV62OrNewer(dormantV62Protocol)).toBe(true)
    expect(activeJevProtocolDocument).toBe(candidateJevProtocolV61Document)
    expect(incumbentJevServingPolicy.policyHash).toBe(PINNED_V61_SERVING_POLICY_HASH)
    expect(candidateJevProtocolV61Identity).toEqual({
      schemaVersion: 'bayn.jev.protocol.v61',
      behaviorHash: PINNED_V61_BEHAVIOR_HASH,
      parameterHash: PINNED_V61_PARAMETER_HASH,
      equityPolicyHash: PINNED_V61_EQUITY_POLICY_HASH,
      protocolHash: PINNED_V61_PROTOCOL_HASH,
    })
    expect(jevExitAdvicePolicyHash).toBe(PINNED_V61_EXIT_ADVICE_POLICY_HASH)
    expect(v62ExitAdvicePolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v62ExitAdvicePolicyHash).not.toBe(jevExitAdvicePolicyHash)
  })

  test('2. P2 cross-cluster correlation admits 2-3 diversified legs across Semi/Megacap/ETF under v62 while strictly capping same cluster at 1 and leaving v61 unchanged', () => {
    expect(PEER_CONTEXT_CONFIG.crowdedCorrelationAtLeast).toBe(0.5)
    expect(V62_PEER_CONTEXT_CONFIG.crossClusterCrowdedCorrelationAtLeast).toBe(0.8)

    // Dec 31-like trending session: SEMI (NVDA), MEGACAP (MSFT), ETF (QQQ) share ~0.60-0.75 correlation
    // (above v61's 0.50 threshold, below v62's 0.80 cross-cluster threshold), while NVDA & AMD share SEMI cluster.
    const peersModerateTrend = makePulseBarsForPeerIndex({
      NVDA: '++++++++++++',
      AMD: '++++++++++++',
      MSFT: '+++++++++---',
      QQQ: '+++++++++---',
      AVGO: '+-+-+-+-+-+-',
    })
    const corrNvdaMsft = matchedPeerCorrelation(peersModerateTrend, 'NVDA', 'MSFT', 60)!
    expect(corrNvdaMsft).toBeGreaterThanOrEqual(0.5)
    expect(corrNvdaMsft).toBeLessThan(0.8)

    const nvda = makePlannedOrder('NVDA', 'LONG', 'P2_MID_SEMI')
    const amd = makePlannedOrder('AMD', 'LONG', 'P2_MID_SEMI')
    const msft = makePlannedOrder('MSFT', 'LONG', 'P2_MID_MEGA')
    const qqq = makePlannedOrder('QQQ', 'LONG', 'P2_MID_ETF')
    const quality = () => 800_000n

    const candidateChoices = [[nvda, msft, qqq], [nvda, msft], [nvda, amd], [nvda]] as const

    // Under v61: peerLimit === clusterLimit === 1 and threshold === 0.50 -> collapses to 1 leg ([nvda]).
    const v61Allowed = independentXenonChoices({
      choices: candidateChoices,
      held: new Map(),
      policy: v60PortfolioRiskPolicy,
      peers: peersModerateTrend,
      originatingMinute: 60,
      observedQuality: quality,
      protocol: v61Protocol,
    })
    expect(v61Allowed.map((c) => c.map((o) => o.symbol))).toEqual([['NVDA']])

    // Under v62: cross-cluster admits ALL 3 diversified legs ([NVDA, MSFT, QQQ]) AND 2-leg ([NVDA, MSFT]),
    // while STILL rejecting same-cluster [NVDA, AMD] (maxCoreLegsPerCluster = 1 strictly preserved!).
    const v62Allowed = independentXenonChoices({
      choices: candidateChoices,
      held: new Map(),
      policy: v62PortfolioRiskPolicy,
      peers: peersModerateTrend,
      originatingMinute: 60,
      observedQuality: quality,
      protocol: dormantV62Protocol,
    })
    expect(v62Allowed.map((c) => c.map((o) => o.symbol))).toEqual([['NVDA', 'MSFT', 'QQQ'], ['NVDA', 'MSFT'], ['NVDA']])

    // Extreme trend session where all 3 clusters correlate >= 0.85:
    // v61 collapses to 1 leg; v62's peerLimit = 2 admits 2 cross-cluster legs ([NVDA, MSFT]) while still blocking 2 in same cluster!
    const peersExtremeTrend = makePulseBarsForPeerIndex({
      NVDA: '++++++++++++',
      AMD: '++++++++++++',
      MSFT: '+++++++++++-',
      QQQ: '+++++++++++-',
    })
    expect(matchedPeerCorrelation(peersExtremeTrend, 'NVDA', 'MSFT', 60)!).toBeGreaterThanOrEqual(0.8)

    const v61Extreme = independentXenonChoices({
      choices: candidateChoices,
      held: new Map(),
      policy: v60PortfolioRiskPolicy,
      peers: peersExtremeTrend,
      originatingMinute: 60,
      observedQuality: quality,
      protocol: v61Protocol,
    })
    expect(v61Extreme.map((c) => c.map((o) => o.symbol))).toEqual([['NVDA']])

    const v62Extreme = independentXenonChoices({
      choices: candidateChoices,
      held: new Map(),
      policy: v62PortfolioRiskPolicy,
      peers: peersExtremeTrend,
      originatingMinute: 60,
      observedQuality: quality,
      protocol: dormantV62Protocol,
    })
    expect(v62Extreme.map((c) => c.map((o) => o.symbol))).toEqual([['NVDA', 'MSFT'], ['NVDA']])

    // preferIndependentXenonLegs also preserves diversified 3-leg leaders under v62 without displacing MSFT/QQQ.
    const preferV62 = preferIndependentXenonLegs(
      peersModerateTrend,
      60,
      true,
      v62PortfolioRiskPolicy,
      dormantV62Protocol,
    )
    const pickedV62 = preferV62(
      [
        { leader: { sym: 'NVDA' }, alternatives: [] },
        { leader: { sym: 'MSFT' }, alternatives: [{ sym: 'AVGO' }] },
        { leader: { sym: 'QQQ' }, alternatives: [] },
      ],
      'LONG',
      [],
    )
    expect(pickedV62.map((x) => x.sym)).toEqual(['NVDA', 'MSFT', 'QQQ'])
  })

  test('3. 09:31 ET opening gate corroborates wide/thin IEX quotes via trade tape and Webull Nasdaq Basic MQTT under v62 while failing closed on stale/future/sparse inputs and keeping v61 unchanged', () => {
    const req = streamingFixtureRequest()
    const session = regularEquitySessions(req.calendar).find((s) => s.date === req.sessionDate)!
    const openMs = Date.parse(session.openAt)
    const bar0At = new Date(openMs).toISOString()
    const bar1At = new Date(openMs + 60_000).toISOString()
    const rangeEndAt = new Date(openMs + 2 * 60_000).toISOString()
    const observedAt = new Date(openMs + 2 * 60_000 + 2_000).toISOString()
    const observedMs = Date.parse(observedAt)

    // Wide & thin single-venue IEX quote at 09:31 ET: spread = 12 bp (exceeds 2.5-4.1 bp), TOB = $4,000 (< $10k).
    const wideThinQuote = {
      symbol: 'NVDA',
      bidPrice: 100.44,
      askPrice: 100.56,
      bidSize: 40,
      askSize: 40,
      eventAt: new Date(observedMs - 1_500).toISOString(),
      ingestedAt: new Date(observedMs - 1_200).toISOString(),
    }
    const wideThinObservedQuote = {
      bidPrice: 100.44,
      askPrice: 100.56,
      midPrice: 100.5,
      spreadBps: ((100.56 - 100.44) / 100.5) * 10_000,
      bidNotionalUsd: 100.44 * 40,
      askNotionalUsd: 100.56 * 40,
    }
    const bar1 = {
      symbol: 'NVDA',
      eventAt: bar1At,
      open: 100.0,
      high: 100.6,
      low: 99.95,
      close: 100.5,
      volume: 12_000,
      final: true,
    }
    const freshTrade = {
      symbol: 'NVDA',
      price: 100.5,
      size: 250,
      eventAt: new Date(observedMs - 1_000).toISOString(),
      ingestedAt: new Date(observedMs - 800).toISOString(),
    }

    // 3a. Causal IEX trade-tape corroboration succeeds.
    const tradeCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: bar1,
      quote: wideThinQuote,
      observedQuote: wideThinObservedQuote,
      trades: [freshTrade],
      excluded: false,
    })
    expect(tradeCorr.corroborated).toBe(true)
    expect(tradeCorr.source).toBe('IEX_TRADE_TAPE')
    expect(tradeCorr.effectiveHalfSpreadBps).toBeLessThanOrEqual(5)
    expect(tradeCorr.effectiveHalfSpreadBps).toBeLessThan(wideThinObservedQuote.spreadBps * 0.5)
    expect(tradeCorr.effectiveLongTobUsd).toBeGreaterThanOrEqual(10_000)

    // 3b. Fail-closed checks: stale trade (> 30s), future trade (zero lookahead), drifted trade, wide > 250bp IEX quote, sparse COHR.
    const staleCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: bar1,
      quote: wideThinQuote,
      observedQuote: wideThinObservedQuote,
      trades: [
        {
          ...freshTrade,
          eventAt: new Date(observedMs - 35_000).toISOString(),
          ingestedAt: new Date(observedMs - 34_000).toISOString(),
        },
      ],
      excluded: false,
    })
    expect(staleCorr.corroborated).toBe(false)

    const futureCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: bar1,
      quote: wideThinQuote,
      observedQuote: wideThinObservedQuote,
      trades: [
        {
          ...freshTrade,
          eventAt: new Date(observedMs + 500).toISOString(),
          ingestedAt: new Date(observedMs + 600).toISOString(),
        },
      ],
      excluded: false,
    })
    expect(futureCorr.corroborated).toBe(false)

    const driftedCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: bar1,
      quote: wideThinQuote,
      observedQuote: wideThinObservedQuote,
      trades: [{ ...freshTrade, price: 102.0 }],
      excluded: false,
    })
    expect(driftedCorr.corroborated).toBe(false)

    const insaneSpreadCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: bar1,
      quote: { ...wideThinQuote, bidPrice: 98.0, askPrice: 103.0 },
      observedQuote: { ...wideThinObservedQuote, bidPrice: 98.0, askPrice: 103.0, spreadBps: 497.5 },
      trades: [freshTrade],
      excluded: false,
    })
    expect(insaneSpreadCorr.corroborated).toBe(false)

    const sparseCohrCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'COHR',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: { ...bar1, symbol: 'COHR' },
      quote: { ...wideThinQuote, symbol: 'COHR' },
      observedQuote: wideThinObservedQuote,
      trades: [{ ...freshTrade, symbol: 'COHR' }],
      excluded: false,
    })
    expect(sparseCohrCorr.corroborated).toBe(false)

    // Froussard L732 regression: low-dollar-volume bar must NOT fabricate policy.minTobUsd ($10k) liquidity.
    const lowDvolCorr = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: { ...bar1, open: 10, high: 10.05, low: 9.95, close: 10, volume: 10_000 },
      quote: { ...wideThinQuote, bidPrice: 9.994, askPrice: 10.006, bidSize: 40, askSize: 40 },
      observedQuote: {
        bidPrice: 9.994,
        askPrice: 10.006,
        midPrice: 10,
        spreadBps: 12,
        bidNotionalUsd: 399.76,
        askNotionalUsd: 400.24,
      },
      trades: [{ ...freshTrade, price: 10 }],
      excluded: false,
    })
    expect(lowDvolCorr.corroborated).toBe(true)
    expect(lowDvolCorr.effectiveLongTobUsd).toBe(5_000)
    expect(lowDvolCorr.effectiveShortTobUsd).toBe(5_000)

    // 3c. Causal Webull Nasdaq Basic MQTT corroboration AND end-to-end 09:31 ET opening evaluation: v61 rejects, v62 admits!
    const { query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV61Document)
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const { xenonHistory } = v59SessionFixture(
      query.candidateSymbols,
      portfolio.brokerState.account.accountId,
      observedAt,
      openMs,
      true,
      true,
    )
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    // Build realistic 09:31 ET snapshot where ALL symbols have wide (14 bp) thin ($4,000) single-venue IEX quotes
    // and strong opening bar0->bar1 dispersion so F1/F3 candidates would fire if corroborated.
    const raw = makeIntradayMomentumTestSnapshot(
      v61Protocol,
      query,
      perSymbol((sym) =>
        sym === 'NVDA' || sym === 'AMD' || sym === 'AVGO' ? 0.015 : sym === 'SPY' || sym === 'QQQ' ? 0.008 : 0.002,
      ),
      100,
      perSymbol(() => 40),
    )
    const wideRawQuotes = raw.quotes.map((q) => {
      const mid = (q.bidPrice + q.askPrice) / 2
      return {
        ...q,
        bidPrice: Number((mid * 0.9993).toFixed(2)),
        askPrice: Number((mid * 1.0007).toFixed(2)),
        bidSize: 40,
        askSize: 40,
        eventAt: new Date(observedMs - 1_500).toISOString(),
        ingestedAt: new Date(observedMs - 1_200).toISOString(),
      }
    })
    const openBars = raw.bars
      .filter((b) => Date.parse(b.eventAt) <= openMs + 60_000)
      .map((b) => {
        const isMin0 = b.eventAt === bar0At
        const isSemi = b.symbol === 'NVDA' || b.symbol === 'AMD' || b.symbol === 'AVGO' || b.symbol === 'SMH'
        const isMega = b.symbol === 'MSFT' || b.symbol === 'AAPL' || b.symbol === 'META' || b.symbol === 'AMZN'
        const openPx = 100
        const closePx = isMin0 ? (isSemi ? 101.6 : isMega ? 100.1 : 100.8) : isSemi ? 102.2 : isMega ? 99.8 : 101.0
        return {
          ...b,
          open: openPx,
          high: Math.max(openPx, closePx) + 0.1,
          low: Math.min(openPx, closePx) - 0.1,
          close: closePx,
          volume: 25_000,
          vwap: (openPx + closePx) / 2,
          ingestedAt: new Date(Date.parse(b.eventAt) + 60_500).toISOString(),
        }
      })
    const freshTradesForAll: IntradayTrade[] = query.candidateSymbols.map((sym, idx) => {
      const bar = openBars.find((b) => b.symbol === sym && b.eventAt === bar1At)!
      return {
        provider: 'alpaca',
        universeId: query.universeId,
        universeSymbolHash: query.universeSymbolHash,
        feed: 'iex',
        marketSession: 'regular',
        delayClass: 'real_time_exchange_only',
        symbol: sym,
        eventAt: new Date(observedMs - 1_000).toISOString(),
        ingestedAt: new Date(observedMs - 800).toISOString(),
        sourceTopic: query.sourceTopics.trades,
        sourcePartition: 0,
        sourceOffset: String(1000 + idx),
        schemaVersion: 1,
        price: bar.close,
        size: 300,
      }
    })
    const { cut, query: builtQuery } = streamingFixtureFromRaw(
      { ...raw, bars: openBars, quotes: wideRawQuotes },
      { ...query, rangeEndAt, observedAt },
    )
    // Also attach real Webull Nasdaq Basic MQTT quote + tick for NVDA to prove WEBULL_NASDAQ_BASIC path.
    const source = cut.projection.sources.get(builtQuery.universeId)!
    const universeWithWebull = { ...source, topics: { ...source.topics, webullBars: WEBULL_TOPIC } }
    let proj: StreamingProjection = { ...cut.projection, webull: { ...cut.projection.webull, topic: WEBULL_TOPIC } }
    const nvdaClose = openBars.find((b) => b.symbol === 'NVDA' && b.eventAt === bar1At)!.close
    const mqQuote = makeWebullMqttRecord({
      offset: '0',
      topic: 'quote',
      symbol: 'NVDA',
      providerMessageAtMs: observedMs - 1_000,
      receivedAtMs: observedMs - 900,
      bid: [(nvdaClose - 0.01).toFixed(2), '500'],
      ask: [(nvdaClose + 0.01).toFixed(2), '500'],
    })
    const mqTick = makeWebullMqttRecord({
      offset: '1',
      topic: 'tick',
      symbol: 'NVDA',
      providerMessageAtMs: observedMs - 800,
      receivedAtMs: observedMs - 700,
      price: nvdaClose.toFixed(2),
      volume: '300',
      side: 'B',
    })
    proj = incorporateMarketRecord(proj, mqQuote, universeWithWebull, observedMs - 850)
    proj = incorporateMarketRecord(proj, mqTick, universeWithWebull, observedMs - 650)
    const snapshotWithMqtt = Result.getOrThrow(
      constructStreamingSnapshot(
        {
          ...cut,
          projection: proj,
          positions: [...cut.positions, { topic: WEBULL_TOPIC, partition: 0, offset: '2' }].toSorted((a, b) =>
            a.topic.localeCompare(b.topic),
          ),
          bootstrap: {
            ...cut.bootstrap,
            partitions: [
              ...cut.bootstrap.partitions,
              { topic: WEBULL_TOPIC, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '2' },
            ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
          },
        },
        builtQuery,
      ),
    )

    // Verify pure Webull Nasdaq Basic corroboration (with NO IEX trades at all) admits NVDA.
    const nvdaQuote = snapshotWithMqtt.latestQuotes['NVDA']!
    const webullOnly = evaluateV62OpeningQuoteCorroboration({
      symbol: 'NVDA',
      feed: 'iex',
      observedAt,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      bar: openBars.find((b) => b.symbol === 'NVDA' && b.eventAt === bar1At)!,
      quote: nvdaQuote,
      observedQuote: {
        bidPrice: nvdaQuote.bidPrice,
        askPrice: nvdaQuote.askPrice,
        midPrice: 0.5 * (nvdaQuote.bidPrice + nvdaQuote.askPrice),
        spreadBps:
          ((nvdaQuote.askPrice - nvdaQuote.bidPrice) / (0.5 * (nvdaQuote.bidPrice + nvdaQuote.askPrice))) * 10_000,
        bidNotionalUsd: nvdaQuote.bidPrice * nvdaQuote.bidSize,
        askNotionalUsd: nvdaQuote.askPrice * nvdaQuote.askSize,
      },
      trades: [],
      snapshot: snapshotWithMqtt,
      excluded: false,
    })
    expect(webullOnly.corroborated).toBe(true)
    expect(webullOnly.source).toBe('WEBULL_NASDAQ_BASIC')
    expect(webullOnly.effectiveHalfSpreadBps).toBeLessThan(2)

    // End-to-end 09:31 ET plan: under v61 wide/thin IEX kills all candidates; under v62 corroboration admits opening legs!
    const snapForPlan = { ...snapshotWithMqtt, trades: freshTradesForAll }
    const v61Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        { protocol: v61Protocol, snapshot: snapForPlan, portfolio, xenonHistory },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    const v62Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        { protocol: dormantV62Protocol, snapshot: snapForPlan, portfolio, xenonHistory },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(v61Plan.orders).toEqual([])
    expect(v62Plan.orders.length).toBeGreaterThan(0)
  })

  test('4. dormant v62 MANAGE exit-advice policy eliminates min 5-9.9 no-ops, closes (-15, 0] stall dead zone, and adds spread-guarded WINNER_REVERSAL', () => {
    const baseWinner: V62ActionableZoneInput = {
      reachedSustainedWinner30bp: true,
      peakFavorableExcursionBps: 45,
      sustainedPeakFavorableExcursionBps: 42,
      netUnrealizedBps: 20,
      elapsedHoldMinutes: 12,
      postFillBarCount: 6,
      givebackFromPeakBps: 22,
      barConfirmedGivebackBps: 18,
      givebackShareOfPeak: 0.52,
      spreadCondition: 'NORMAL',
      depthCondition: 'ADEQUATE',
      quoteSpreadBps: 6,
    }

    // 4a. Minute 5-9.9 and < 5 post-fill bars MUST return NEUTRAL (0 paid no-ops / 0 cooldown lockouts!).
    for (const mins of [5, 6.5, 8.0, 9.9]) {
      const zone = classifyV62ActionableZone({ ...baseWinner, elapsedHoldMinutes: mins })
      expect(zone).toBe('NEUTRAL')
      expect(isV62ActionableExitAdviceZone(zone)).toBe(false)
    }
    expect(classifyV62ActionableZone({ ...baseWinner, elapsedHoldMinutes: 12, postFillBarCount: 4 })).toBe('NEUTRAL')
    expect(classifyV62ActionableZone(baseWinner)).toBe('SUSTAINED_WINNER')

    // 4b. Closed (-15 bp, 0 bp] stall dead zone: v61 had zone <= 0 but truth table <= -15; v62 aligns both at 0 bp!
    expect(jevExitAdvicePolicy.failedThesisZoneStallMaxNetBps).toBe(0)
    expect(jevExitAdvicePolicy.failedThesisStallMaxNetBps).toBe(-15)
    expect(v62ExitAdvicePolicy.failedThesisZoneStallMaxNetBps).toBe(0)
    expect(v62ExitAdvicePolicy.failedThesisStallMaxNetBps).toBe(0)
    const stallAtMinus8: V62ActionableZoneInput = {
      reachedSustainedWinner30bp: false,
      peakFavorableExcursionBps: 6,
      sustainedPeakFavorableExcursionBps: 4,
      netUnrealizedBps: -8,
      elapsedHoldMinutes: 20,
      postFillBarCount: 15,
      givebackFromPeakBps: null,
      barConfirmedGivebackBps: null,
      givebackShareOfPeak: null,
      spreadCondition: 'NORMAL',
      quoteSpreadBps: 5,
    }
    expect(classifyV62ActionableZone(stallAtMinus8)).toBe('FAILED_TRADE')
    expect(classifyV62ActionableZone({ ...stallAtMinus8, netUnrealizedBps: 0 })).toBe('FAILED_TRADE')
    expect(classifyV62ActionableZone({ ...stallAtMinus8, netUnrealizedBps: 1 })).toBe('NEUTRAL')

    // 4c. Spread-guarded WINNER_REVERSAL: MFE >= +35-40 bp retracing into (-10 bp, +6 bp] with healthy spread.
    const winnerReversalInput: V62ActionableZoneInput = {
      reachedSustainedWinner30bp: true,
      peakFavorableExcursionBps: 44,
      sustainedPeakFavorableExcursionBps: 40,
      netUnrealizedBps: 4,
      elapsedHoldMinutes: 12,
      postFillBarCount: 6,
      givebackFromPeakBps: 36,
      barConfirmedGivebackBps: 18,
      givebackShareOfPeak: 0.9,
      spreadCondition: 'NORMAL',
      depthCondition: 'ADEQUATE',
      quoteSpreadBps: 8,
    }
    expect(classifyV62ActionableZone(winnerReversalInput)).toBe('WINNER_REVERSAL')
    expect(classifyV62ActionableZone({ ...winnerReversalInput, netUnrealizedBps: -5 })).toBe('WINNER_REVERSAL')
    expect(classifyV62ActionableZone({ ...winnerReversalInput, netUnrealizedBps: 6 })).toBe('WINNER_REVERSAL')
    // Wide spread / thin depth / >20bp quote spread MUST hold (NEUTRAL)!
    expect(classifyV62ActionableZone({ ...winnerReversalInput, spreadCondition: 'WIDE' })).toBe('NEUTRAL')
    expect(classifyV62ActionableZone({ ...winnerReversalInput, depthCondition: 'THIN' })).toBe('NEUTRAL')
    expect(classifyV62ActionableZone({ ...winnerReversalInput, quoteSpreadBps: 24 })).toBe('NEUTRAL')

    // 4d. Static v62 MANAGE questions pass jaggedness lint and inspect `webullTape`.
    const q = JEV_EXIT_ADVICE_QUESTION_NAMES
    for (const side of ['LONG', 'SHORT'] as const) {
      const qs = buildV62ExitAdviceQuestions(side)
      const issues: SingleStageJaggednessLintIssue[] = []
      lintSingleStageQuestions(
        qs,
        {
          maxQuestions: 16,
          boxForbiddenDetail: 'v62 forbids Box',
          choiceCompanionNouls: JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
        },
        issues,
      )
      expect(issues).toEqual([])
      const adv = qs[q.adverseReversalConfirmed]!
      const part = qs[q.participationQuality]!
      expect(adv.instructions?.inspect).toContain('`webullTape`')
      expect(part.instructions?.inspect).toContain('`webullTape`')
    }

    // 4e. Pure truth table emits FAILED_THESIS in (-15, 0], PROTECT_WINNER_REVERSAL on healthy spread, and HOLD on wide spread.
    const questions = buildV62ExitAdviceQuestions('LONG')
    const req: JevRequest = {
      model: jevModel,
      state: { position: { side: 'LONG' } },
      questions: questions as unknown as JevRequest['questions'],
    }
    const partQuestion = questions[q.participationQuality]
    const partLegend =
      partQuestion?.type === 'score'
        ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
        : {}
    const rawAdverseResponse = {
      model: jevModel,
      answers: {
        [q.evidenceIdentifiable]: { type: 'noul', noul: 0.92 },
        [q.trajectoryRegime]: {
          type: 'choice',
          choice: 'adverse_reversal',
          confidence: 0.9,
          probabilities: {
            favorable_continuation: 0.04,
            orderly_pullback: 0.08,
            stalled_drift: 0.18,
            adverse_reversal: 0.7,
          },
        },
        [q.thesisIntact]: { type: 'noul', noul: 0.2 },
        [q.adverseReversalConfirmed]: { type: 'noul', noul: 0.85 },
        [q.continuationLikely]: { type: 'noul', noul: 0.18 },
        [q.participationQuality]: {
          type: 'score',
          score: 1.03,
          confidence: 0.85,
          probabilities: { '0': 0.35, '1': 0.4, '2': 0.15, '3': 0.07, '4': 0.03 },
          legend: partLegend,
        },
        [q.winnerExhaustion]: { type: 'noul', noul: 0.82 },
      },
      usage: { input_tokens: 420, output_tokens: 32 },
    }
    const rawStalledResponse = {
      model: jevModel,
      answers: {
        [q.evidenceIdentifiable]: { type: 'noul', noul: 0.92 },
        [q.trajectoryRegime]: {
          type: 'choice',
          choice: 'stalled_drift',
          confidence: 0.88,
          probabilities: {
            favorable_continuation: 0.05,
            orderly_pullback: 0.1,
            stalled_drift: 0.65,
            adverse_reversal: 0.2,
          },
        },
        [q.thesisIntact]: { type: 'noul', noul: 0.2 },
        [q.adverseReversalConfirmed]: { type: 'noul', noul: 0.35 },
        [q.continuationLikely]: { type: 'noul', noul: 0.15 },
        [q.participationQuality]: {
          type: 'score',
          score: 0.87,
          confidence: 0.85,
          probabilities: { '0': 0.4, '1': 0.4, '2': 0.15, '3': 0.03, '4': 0.02 },
          legend: partLegend,
        },
        [q.winnerExhaustion]: { type: 'noul', noul: 0.4 },
      },
      usage: { input_tokens: 420, output_tokens: 32 },
    }
    const v61StalledHold = evaluateJevExitAdviceResponse({
      facts: {
        actionableZone: 'FAILED_TRADE',
        reachedSustainedWinner30bp: false,
        postFillBarCount: 15,
        elapsedHoldMinutes: 20,
        netUnrealizedBps: -8,
        givebackFromPeakBps: null,
        barConfirmedGivebackBps: null,
        givebackShareOfPeak: null,
        quoteSpreadBps: 5,
      } as Parameters<typeof evaluateJevExitAdviceResponse>[0]['facts'],
      request: req,
      rawResponse: rawStalledResponse,
    })
    expect(v61StalledHold.action).toBe('HOLD')

    const failedRes = evaluateV62ExitAdviceResponse({
      facts: { ...stallAtMinus8, actionableZone: 'FAILED_TRADE', quoteSpreadBps: 5 },
      request: req,
      rawResponse: rawStalledResponse,
    })
    expect(failedRes.action).toBe('EXIT')
    expect(failedRes.subreason).toBe('FAILED_THESIS')

    const reversalRes = evaluateV62ExitAdviceResponse({
      facts: { ...winnerReversalInput, actionableZone: 'WINNER_REVERSAL', quoteSpreadBps: 8 },
      request: req,
      rawResponse: rawAdverseResponse,
    })
    expect(reversalRes.action).toBe('EXIT')
    expect(reversalRes.subreason).toBe('PROTECT_WINNER_REVERSAL')

    const wideHoldRes = evaluateV62ExitAdviceResponse({
      facts: { ...winnerReversalInput, actionableZone: 'WINNER_REVERSAL', spreadCondition: 'WIDE', quoteSpreadBps: 25 },
      request: req,
      rawResponse: rawAdverseResponse,
    })
    expect(wideHoldRes.action).toBe('HOLD')
    expect(wideHoldRes.subreason).toBeNull()
  })

  test('5. exit-advice-evidence.ts extracts causal Webull MQTT tape/quote for v62 while keeping v61 output 100% byte-identical', () => {
    const fixtureReq = streamingFixtureRequest()
    const session = regularEquitySessions(fixtureReq.calendar).find((s) => s.date === fixtureReq.sessionDate)!
    const openMs = Date.parse(session.openAt)
    const rangeEndAt = new Date(openMs + 15 * 60_000).toISOString()
    const observedAt = new Date(openMs + 15 * 60_000 + 2_000).toISOString()
    const observedMs = Date.parse(observedAt)
    const filledAt = new Date(openMs + 2 * 60_000).toISOString()

    const { query: entryQuery } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV61Document)
    const raw = makeIntradayMomentumTestSnapshot(
      v61Protocol,
      entryQuery,
      Object.fromEntries(entryQuery.candidateSymbols.map((s) => [s, 0.002])),
      100,
    )
    const { cut, query } = streamingFixtureFromRaw(raw, { ...entryQuery, rangeEndAt, observedAt })
    const source = cut.projection.sources.get(query.universeId)!
    const universe = { ...source, topics: { ...source.topics, webullBars: WEBULL_TOPIC } }
    let proj: StreamingProjection = { ...cut.projection, webull: { ...cut.projection.webull, topic: WEBULL_TOPIC } }
    const b1Start = Math.floor((observedMs - 15_000) / 5_000) * 5_000
    const b2Start = b1Start + 5_000
    const nvdaIexQuote = cut.projection.quotes.get('NVDA')!.value
    const mid = 0.5 * (nvdaIexQuote.bidPrice + nvdaIexQuote.askPrice)
    const mqttRecords = [
      makeWebullMqttRecord({
        offset: '0',
        topic: 'tick',
        symbol: 'NVDA',
        providerMessageAtMs: b1Start + 1_000,
        receivedAtMs: b1Start + 1_100,
        price: (mid + 0.02).toFixed(2),
        volume: '500',
        side: 'B',
      }),
      makeWebullMqttRecord({
        offset: '1',
        topic: 'tick',
        symbol: 'NVDA',
        providerMessageAtMs: b2Start + 1_000,
        receivedAtMs: b2Start + 1_100,
        price: (mid + 0.03).toFixed(2),
        volume: '600',
        side: 'B',
      }),
      makeWebullMqttRecord({
        offset: '2',
        topic: 'quote',
        symbol: 'NVDA',
        providerMessageAtMs: observedMs - 1_000,
        receivedAtMs: observedMs - 900,
        bid: [(mid - 0.01).toFixed(2), '800'],
        ask: [(mid + 0.01).toFixed(2), '200'],
      }),
      makeWebullMqttRecord({
        offset: '3',
        topic: 'tick',
        symbol: 'NVDA',
        providerMessageAtMs: observedMs - 800,
        receivedAtMs: observedMs - 700,
        price: (mid + 0.04).toFixed(2),
        volume: '300',
        side: 'B',
      }),
    ]
    for (const rec of mqttRecords) {
      proj = incorporateMarketRecord(proj, rec, universe, rec.timestampMs + 25)
    }
    const snapshot = Result.getOrThrow(
      constructStreamingSnapshot(
        {
          ...cut,
          projection: proj,
          positions: [...cut.positions, { topic: WEBULL_TOPIC, partition: 0, offset: '4' }].toSorted((a, b) =>
            a.topic.localeCompare(b.topic),
          ),
          bootstrap: {
            ...cut.bootstrap,
            partitions: [
              ...cut.bootstrap.partitions,
              { topic: WEBULL_TOPIC, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '4' },
            ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
          },
        },
        query,
      ),
    )

    const nvdaBars = snapshot.bars.filter((b) => b.symbol === 'NVDA' && b.final)
    const firstFillMs = Date.parse(filledAt)
    const postFillBars = nvdaBars.filter((b) => Date.parse(b.eventAt) >= firstFillMs)
    const baseInput = {
      contextSnapshot: snapshot,
      symbol: 'NVDA',
      positionSide: 'LONG' as const,
      firstFillMs,
      observedAt,
      observedMs,
      executablePrice: nvdaIexQuote.bidPrice,
      quote: nvdaIexQuote,
      bidMicros: usdToMicros(nvdaIexQuote.bidPrice),
      askMicros: usdToMicros(nvdaIexQuote.askPrice),
      maximumQuoteAgeMs: 15_000,
      allBars: snapshot.bars,
      sessionSymbolBars: nvdaBars,
      postFillBars,
      latestTrade: snapshot.trades.findLast((t) => t.symbol === 'NVDA'),
      windowEndMs: Date.parse(rangeEndAt),
    }
    const evDefault = extractJevExitAdviceMarketEvidence(baseInput)
    const evV61 = extractJevExitAdviceMarketEvidence({ ...baseInput, protocol: v61Protocol })
    const evV62 = extractJevExitAdviceMarketEvidence({ ...baseInput, protocol: dormantV62Protocol })

    // v61 omits webullTape completely and stays 100% byte-identical to default extraction!
    expect(evDefault.webullTape).toBeUndefined()
    expect(evV61.webullTape).toBeUndefined()
    expect(Result.getOrThrow(canonicalHashV1Result(evV61))).toBe(Result.getOrThrow(canonicalHashV1Result(evDefault)))

    const stateV61 = buildJevExitAdviceEvidenceState({
      ...evV61,
      latestPrintAlignment: 'FAVORABLE',
      spreadCondition: 'TIGHT',
      depthCondition: 'DEEP',
    })
    const stateDefault = buildJevExitAdviceEvidenceState({
      ...evDefault,
      latestPrintAlignment: 'FAVORABLE',
      spreadCondition: 'TIGHT',
      depthCondition: 'DEEP',
    })
    expect('webullTape' in stateV61).toBe(false)
    expect(Result.getOrThrow(canonicalHashV1Result(stateV61))).toBe(
      Result.getOrThrow(canonicalHashV1Result(stateDefault)),
    )

    // v62 populates verified causal webullTape AND passes checkSingleStageStateValue cleanly!
    expect(evV62.webullTape).toBeDefined()
    expect(evV62.webullTape!.tapeCoverage).toBe('MULTI_BUCKET')
    expect(evV62.webullTape!.depthBalance).toBe('FAVORABLE_HEAVY')
    expect(evV62.webullTape!.aggressorFlow).toBe('FAVORABLE')
    const stateV62 = buildJevExitAdviceEvidenceState({
      ...evV62,
      latestPrintAlignment: 'FAVORABLE',
      spreadCondition: 'TIGHT',
      depthCondition: 'DEEP',
    })
    expect(stateV62.webullTape).toEqual(evV62.webullTape)
    const stateIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(stateV62, '$.state', stateIssues, new Set(), null)
    expect(stateIssues).toEqual([])

    // Stale contextSnapshot relative to evaluation observedAt fails closed to UNAVAILABLE webullTape!
    const staleEvV62 = extractJevExitAdviceMarketEvidence({
      ...baseInput,
      protocol: dormantV62Protocol,
      observedAt: new Date(observedMs + 60_000).toISOString(),
      observedMs: observedMs + 60_000,
    })
    expect(staleEvV62.webullTape?.tapeCoverage).toBe('UNAVAILABLE')
  })

  test('6. dormant v62 ENTRY prompt includes candidate.webullTape in inspect, passes lintSingleStageQuestions + checkSingleStageStateValue, and catches unread webullTape', () => {
    expect(V62_CANDIDATE_PATHS).toContain('webullTape')
    expect(Object.keys(V62_WEBULL_TAPE_FIELD_OWNER).sort()).toEqual(Object.keys(WebullTapeContextSchema.fields).sort())
    expect(v62XenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v62XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)

    for (const side of ['LONG', 'SHORT'] as const) {
      const qs = buildV62XenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET')
      const issues: SingleStageJaggednessLintIssue[] = []
      lintSingleStageQuestions(qs, { maxQuestions: 32, boxForbiddenDetail: 'no box' }, issues)
      expect(issues).toEqual([])
      expect(qs[V59_XENON_QUESTION_NAMES.adverseReversal]!.instructions.inspect).toContain('`candidate.webullTape`')
      expect(qs[V59_XENON_QUESTION_NAMES.brokenTape]!.instructions.inspect).toContain('`candidate.webullTape`')
      // Every question obeys max 4 inspect entries.
      for (const q of Object.values(qs)) {
        expect(q.instructions.inspect.length).toBeLessThanOrEqual(4)
      }
    }

    const validObservedMarket = {
      minuteBars: 'COMPLETE' as const,
      technicalAvailability: 'COMPLETE' as const,
      closeVsFastEma: 'ABOVE' as const,
      closeVsSlowEma: 'ABOVE' as const,
      fastVsSlowEma: 'ABOVE' as const,
      macdLevel: 'POSITIVE' as const,
      macdVsSignal: 'ABOVE' as const,
      macdHistogram: 'POSITIVE' as const,
      rsiRegime: 'FIRM' as const,
      closeVsBollingerBands: 'UPPER_HALF' as const,
      bollingerBandwidth: 'NORMAL' as const,
      closeVsFiveMinuteVwap: 'ABOVE' as const,
      closeVsSessionVwap: 'ABOVE' as const,
      fiveMinuteVsSessionVwap: 'ABOVE' as const,
      closeVsFiveMinuteWeightedClose: 'ABOVE' as const,
      closeVsSessionWeightedClose: 'ABOVE' as const,
      realizedVolatility: 'MODERATE' as const,
      recentFiveMinuteReturn: 'UP' as const,
      lookbackReturn: 'UP' as const,
      lookbackPathEfficiency: 'ORDERLY' as const,
      sessionRangeLocation: 'UPPER_THIRD' as const,
      observedSpread: 'TIGHT' as const,
      executionSideDepth: 'DEEP' as const,
      quoteDepthBalance: 'BID_LEAN' as const,
      quoteVsLastClose: 'AT' as const,
      fiveMinuteVsEarlierTodayShareVolume: 'ELEVATED' as const,
      sessionVsHistoricalDollarVolume: 'NORMAL' as const,
    }
    const features = makeXenonFeatureInputs({
      observedMarket: validObservedMarket,
      webullTape: {
        tapeCoverage: 'MULTI_BUCKET',
        depthBalance: 'FAVORABLE_LEAN',
        aggressorFlow: 'FAVORABLE',
        latestPrintVsIexQuote: 'INSIDE_IEX_QUOTE',
      },
    })
    const prepared = Result.getOrThrow(
      buildV62XenonJevRequest({
        features,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
        signalMinute: 60,
      }),
    )
    expect(lintV62XenonJevRequest(prepared.request)).toEqual([])
    expect(matchesV62XenonQuestionsForDirection(prepared.request, 'LONG')).toBe(true)
    expect(matchesV62XenonQuestionsForDirection(prepared.request, 'SHORT')).toBe(false)

    const compact = Result.getOrThrow(
      buildV62XenonJevRequestCompact({
        features,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
        verifiedChart: sampleXenonChart,
        signalMinute: 60,
      }),
    )
    expect(compact.requestHash).toBe(prepared.requestHash)

    // Mutating a request to drop `candidate.webullTape` from `inspect` MUST be flagged as unread_state_path!
    const stripped = JSON.parse(JSON.stringify(prepared.request))
    for (const q of Object.values(stripped.questions) as Array<{
      instructions: { inspect: string[]; focus?: string }
    }>) {
      q.instructions.inspect = q.instructions.inspect.filter((p) => p !== '`candidate.webullTape`')
      if (typeof q.instructions.focus === 'string') {
        q.instructions.focus = q.instructions.focus.replaceAll('`candidate.webullTape`', 'tape')
      }
    }
    const strippedIssues = lintV62XenonJevRequest(stripped)
    expect(strippedIssues.some((i) => i.code === 'unread_state_path')).toBe(true)
  })

  test('7. F1_MEGA_HEDGE uses liquidity-only filter under v62 (never directional SPY continuation vetoes) and minute-1 prior-session warmup has zero lookahead', () => {
    const hedgeFeatures = makeXenonFeatureInputs({
      symbol: 'MSFT',
      tag: 'F1_MEGA_HEDGE',
      side: 'SHORT',
      observedMarket: {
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
        fiveMinuteVsSessionVwap: 'ABOVE',
        closeVsFiveMinuteWeightedClose: 'ABOVE',
        closeVsSessionWeightedClose: 'ABOVE',
        realizedVolatility: 'MODERATE',
        recentFiveMinuteReturn: 'UP',
        lookbackReturn: 'UP',
        lookbackPathEfficiency: 'ORDERLY',
        sessionRangeLocation: 'UPPER_THIRD',
        observedSpread: 'TIGHT',
        executionSideDepth: 'DEEP',
        quoteDepthBalance: 'BID_LEAN',
        quoteVsLastClose: 'AT',
        fiveMinuteVsEarlierTodayShareVolume: 'NORMAL',
        sessionVsHistoricalDollarVolume: 'NORMAL',
      },
    })
    const v62Req = Result.getOrThrow(
      buildV62XenonJevRequest({
        features: hedgeFeatures,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
        signalMinute: 1,
      }),
    ).request

    // Hostile directional SPY continuation response (low catalyst, low excursion, high adverseReversal, bad conviction/corridor)
    // but clean tape & liquidity hygiene (brokenTape = 0.08, chartIdentifiable = 0.90, clean tapeQuality).
    const cleanTapeBadDirection = makeV59Response(v62Req, {
      catalyst: 0.05,
      excursion: 0.05,
      exhaustionChase: 0.88,
      adverseReversal: 0.9,
      brokenTape: 0.08,
      chartIdentifiable: 0.9,
      scoreProbs: { '0': 0.01, '1': 0.04, '2': 0.15, '3': 0.5, '4': 0.3 },
    })
    // Override directionalConviction & corridorClarity to score 0 while keeping tapeQuality clean.
    const convBase = cleanTapeBadDirection.answers[V59_XENON_QUESTION_NAMES.directionalConviction]!
    const corrBase = cleanTapeBadDirection.answers[V59_XENON_QUESTION_NAMES.corridorClarity]!
    const hostileDirectionalResp = {
      ...cleanTapeBadDirection,
      answers: {
        ...cleanTapeBadDirection.answers,
        [V59_XENON_QUESTION_NAMES.directionalConviction]: {
          ...convBase,
          type: 'score' as const,
          score: 0.25,
          confidence: 0.9,
          probabilities: { '0': 0.8, '1': 0.15, '2': 0.05, '3': 0, '4': 0 },
        },
        [V59_XENON_QUESTION_NAMES.corridorClarity]: {
          ...corrBase,
          type: 'score' as const,
          score: 0.4,
          confidence: 0.9,
          probabilities: { '0': 0.7, '1': 0.2, '2': 0.1, '3': 0, '4': 0 },
        },
      },
    }

    const v62HedgeAdmitted = evaluateV59XenonJevFilter({
      protocol: dormantV62Protocol,
      request: v62Req,
      rawResponse: hostileDirectionalResp,
      symbol: 'MSFT',
      tag: 'F1_MEGA_HEDGE',
      side: 'SHORT',
    })
    expect(v62HedgeAdmitted.admitted).toBe(true)
    expect(v62HedgeAdmitted.rejectionReason).toBeNull()

    // Broken tape STILL rejects F1_MEGA_HEDGE under v62!
    const brokenTapeResp = makeV59Response(v62Req, { brokenTape: 0.82 })
    const v62HedgeBroken = evaluateV59XenonJevFilter({
      protocol: dormantV62Protocol,
      request: v62Req,
      rawResponse: brokenTapeResp,
      symbol: 'MSFT',
      tag: 'F1_MEGA_HEDGE',
      side: 'SHORT',
    })
    expect(v62HedgeBroken.admitted).toBe(false)
    expect(v62HedgeBroken.rejectionReason).toBe('RED_FLAG_VETO')

    // Poor tapeQuality lower tail STILL rejects F1_MEGA_HEDGE under v62!
    const badTapeQualityResp = makeV59Response(v62Req, {
      brokenTape: 0.05,
      scoreProbs: { '0': 0.25, '1': 0.2, '2': 0.25, '3': 0.2, '4': 0.1 },
    })
    const v62HedgeBadTape = evaluateV59XenonJevFilter({
      protocol: dormantV62Protocol,
      request: v62Req,
      rawResponse: badTapeQualityResp,
      symbol: 'MSFT',
      tag: 'F1_MEGA_HEDGE',
      side: 'SHORT',
    })
    expect(v62HedgeBadTape.admitted).toBe(false)
    expect(v62HedgeBadTape.rejectionReason).toBe('BIMODAL_SCORE_RISK')

    // Under v61, directional vetoes still reject F1_MEGA_HEDGE!
    const v61HedgeDecision = evaluateV59XenonJevFilter({
      protocol: v61Protocol,
      request: v62Req,
      rawResponse: hostileDirectionalResp,
      symbol: 'MSFT',
      tag: 'F1_MEGA_HEDGE',
      side: 'SHORT',
    })
    expect(v61HedgeDecision.admitted).toBe(false)

    // Minute-1 prior-session warmup: warms 5m return, path efficiency, volume ratio, and $/min cleanly with zero lookahead.
    const priorClosingBars = Array.from(
      { length: 10 },
      (_, i) => [10 - i, 99.5 + i * 0.05, 99.6 + i * 0.05, 99.45 + i * 0.05, 99.55 + i * 0.05, 2_000] as const,
    )
    const currentBars = new Map([
      [0, { open: 100.0, high: 100.3, low: 99.95, close: 100.25, volume: 4_000 }],
      [1, { open: 100.25, high: 100.6, low: 100.2, close: 100.55, volume: 5_000 }],
    ])
    const currentBarsWithCorruptedFuture = new Map([
      ...currentBars.entries(),
      [2, { open: 100.55, high: 150.0, low: 50.0, close: 55.0, volume: 999_999 }],
      [3, { open: 55.0, high: 200.0, low: 10.0, close: 190.0, volume: 999_999 }],
    ])
    const warmInput = {
      protocol: dormantV62Protocol,
      currentSessionDate: '2027-01-05',
      priorSessionDate: '2027-01-04',
      priorSessionClosingBars: priorClosingBars,
      currentBarsByMinute: currentBars,
      signalMinute: 1,
      totalSessionMinutes: 390,
      lookbackStartMinute: 0,
      dvol10Usd: 2_000_000_000,
    }
    const warmedV62 = warmV62MinuteOneFeaturesFromPriorSession(warmInput)
    const warmedWithFuture = warmV62MinuteOneFeaturesFromPriorSession({
      ...warmInput,
      currentBarsByMinute: currentBarsWithCorruptedFuture,
    })
    expect(warmedV62.warmedFromPriorSession).toBe(true)
    expect(warmedV62.priorTailBarsUsed).toBe(10)
    expect(warmedV62.barContext.recentFiveMinuteReturnStatus).toBe('READY')
    expect(warmedV62.barContext.lookbackPathEfficiencyStatus).toBe('READY')
    expect(warmedV62.barContext.recentVolumeStatus).toBe('READY')
    expect(warmedV62.barContext.sessionAvgDollarVolumePerMinute).toBeGreaterThan(0)
    // Strictly zero lookahead: corrupted bars at m=2,3 have ZERO effect on minute-1 warmup!
    expect(warmedWithFuture).toEqual(warmedV62)

    // Rejects same-day / future priorSessionDate, >= 20% overnight gap, and stays unwarmed for v61!
    expect(
      warmV62MinuteOneFeaturesFromPriorSession({ ...warmInput, priorSessionDate: '2027-01-05' }).warmedFromPriorSession,
    ).toBe(false)
    expect(
      warmV62MinuteOneFeaturesFromPriorSession({ ...warmInput, protocol: v61Protocol }).warmedFromPriorSession,
    ).toBe(false)
    expect(
      warmV62MinuteOneFeaturesFromPriorSession({
        ...warmInput,
        currentBarsByMinute: new Map([
          [0, { open: 130.0, high: 131.0, low: 129.0, close: 130.5, volume: 4_000 }],
          [1, { open: 130.5, high: 131.5, low: 130.0, close: 131.0, volume: 5_000 }],
        ]),
      }).warmedFromPriorSession,
    ).toBe(false)
  })

  test('8. xenon-economics.ts hard-rejects non-positive P2 edge + applies 30m overextension penalty, and observed-ranking.ts deducts estimated date-effective FINRA TAF/SEC/CAT schedule', () => {
    // 8a. Non-positive cost-adjusted edge: v61 falls back to 1_000n floor; v62 hard-rejects (0n, no floor)!
    // Round-trip spread cost is 2 * spreadBpsMicros: 12 - (2 * 5 + 3) = -1 bp.
    const nonPositiveInput = {
      alignedReturnBpsMicros: 12n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 5n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 3n * V60_P2_BPS_MICROS,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
    }
    const v61Weight = computeV60P2LegAllocationWeight({ ...nonPositiveInput, protocol: v61Protocol })
    expect(v61Weight.weightMicros).toBe(V60_P2_MIN_ALLOCATION_WEIGHT_MICROS)
    expect(v61Weight.weightFloorApplied).toBe(true)

    const v62Weight = computeV60P2LegAllocationWeight({ ...nonPositiveInput, protocol: dormantV62Protocol })
    expect(v62Weight.costAdjustedEdgeBpsMicros).toBe(-1n * V60_P2_BPS_MICROS)
    expect(v62Weight.weightMicros).toBe(0n)
    expect(v62Weight.weightFloorApplied).toBe(false)
    expect(v62Weight.rejectedNonPositiveEdge).toBe(true)

    // 8b. Late-stage 30m overextension penalty under v62: ATR10 = 100 bp, start = 50 bp, cap = 100 bp (up to 75% haircut).
    expect(V62_P2_OVEREXTENSION_POLICY.startAtrFractionBps).toBe(5_000n)
    expect(V62_P2_OVEREXTENSION_POLICY.capAtrFractionBps).toBe(10_000n)
    const normalMoveV62 = computeV60P2LegAllocationWeight({
      protocol: dormantV62Protocol,
      atr10Bps: 100n,
      alignedReturnBpsMicros: 45n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 4n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 1n * V60_P2_BPS_MICROS,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
    })
    const overextendedV62 = computeV60P2LegAllocationWeight({
      protocol: dormantV62Protocol,
      atr10Bps: 100n,
      alignedReturnBpsMicros: 100n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 4n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 1n * V60_P2_BPS_MICROS,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
    })
    expect(normalMoveV62.overextensionPenaltyBpsMicros).toBe(0n)
    expect(overextendedV62.overextensionPenaltyBpsMicros).toBe(75n * V60_P2_BPS_MICROS)
    // 100 bp return - 75 bp overextension penalty - (2 * 4 bp spread + 1 bp fee) = 16 bp.
    expect(overextendedV62.costAdjustedEdgeBpsMicros).toBe(16n * V60_P2_BPS_MICROS)
    expect(overextendedV62.weightMicros).toBeLessThan(normalMoveV62.weightMicros)

    // 8c. Estimated date-effective regulatory schedule (distinct from actual broker-billed charges):
    // Per SEC Release 34-106409 (SR-FINRA-2026-021, 91 FR 60435), Q4 2026 TAF is waived ($0) for 2026-10-01..2026-12-31 NY date.
    // Per SEC Release 34-106410 (SR-FINRA-2026-020, 91 FR 60427), the SR-FINRA-2024-019 (89 FR 93714) $0.000232/sh / $11.61-cap
    // step-up is deferred by two years to 2029-01-01, so 2027-2028 equity TAF remains $0.000195/sh (capped at $9.79/order)
    // plus SEC (0.206 bp sell) and CAT (2 * $0.000003/sh).
    const feeModel = dormantV62Protocol.executionModel
    const date2027 = '2027-01-05T16:30:00.000Z'
    const dateQ4_2026 = '2026-12-30T16:30:00.000Z'

    const feeLowPrice20 = computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel, feeAt: date2027 })
    const feeHighPrice500 = computeObservedP2RegulatoryFeeBps({ priceUsd: 500, feeModel, feeAt: date2027 })
    const feeVeryLowPrice5 = computeObservedP2RegulatoryFeeBps({ priceUsd: 5, feeModel, feeAt: date2027 })
    // $20: 0.206 + (0.000195/20)*10000 + (0.000006/20)*10000 = 0.206 + 0.0975 + 0.003 = 0.3065 bp
    expect(feeLowPrice20).toBeCloseTo(0.3065, 6)
    // $500: 0.206 + 0.0039 + 0.00012 = 0.21002 bp
    expect(feeHighPrice500).toBeCloseTo(0.21002, 6)
    // $5: 0.206 + 0.39 + 0.012 = 0.608 bp (visibly penalizes low-price stocks vs high-price stocks!)
    expect(feeVeryLowPrice5).toBeCloseTo(0.608, 6)
    expect(feeVeryLowPrice5).toBeGreaterThan(feeLowPrice20)
    expect(feeLowPrice20).toBeGreaterThan(feeHighPrice500)

    // FINRA $9.79/order cap check: $10 stock, $1,000,000 order (100,000 shares -> uncapped TAF $19.50 capped at $9.79 -> 0.0979 bp).
    const feeCapped = computeObservedP2RegulatoryFeeBps({
      priceUsd: 10,
      feeModel,
      feeAt: date2027,
      referenceNotionalUsd: 1_000_000,
    })
    expect(feeCapped).toBeCloseTo(0.206 + 0.0979 + 0.006, 6)

    // Q4 2026 pause: $0 TAF -> only SEC + CAT!
    const feePause2026 = computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel, feeAt: dateQ4_2026 })
    expect(feePause2026).toBeCloseTo(0.206 + 0.003, 6)

    // Unverified future date fails closed (NaN) and rejects observed P2 leg economics cleanly!
    expect(computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel, feeAt: '2030-01-05T16:30:00.000Z' })).toBeNaN()

    // Impact on computeObservedP2NetSignal + evaluateObservedP2LegEconomics:
    // Marginal $5 stock with 14.4 bp return and 2 bp spread (2 * 2 = 4 bp round-trip spread):
    // v61 (regulatoryFeeBps = 0): 14.4 - 4.0 = 10.4 bp >= 10 bp -> PASSES!
    // v62 (2027 TAF+SEC+CAT = 0.608 bp): 14.4 - 4.0 - 0.608 = 9.792 bp < 10 bp -> REJECTED!
    const v61Net = computeObservedP2NetSignal(1, 14.4, 2, 120, 1)
    const v62Net = computeObservedP2NetSignal(1, 14.4, 2, 120, 1, feeVeryLowPrice5)
    expect(v61Net.horizonScaledNetRet30Bps).toBeCloseTo(10.4, 6)
    expect(v62Net.horizonScaledNetRet30Bps).toBeCloseTo(10.4 - feeVeryLowPrice5, 6)

    const feeCtx2027: ObservedP2FeeContext = { feeModel, feeAt: date2027 }
    const quoteAt5 = {
      bidPrice: 4.9995,
      askPrice: 5.0005,
      midPrice: 5.0,
      spreadBps: 2.0,
      bidNotionalUsd: 50_000,
      askNotionalUsd: 50_000,
    }
    const windowStats = {
      retRecentBps: 5,
      windowVwap: 4.99,
      windowDollarVolumeUsd: 2_000_000,
      pathEfficiency: 0.7,
    }
    const v61Econ = evaluateObservedP2LegEconomics({
      symbol: 'LOWPX',
      side: 'LONG',
      startClose: 5.0 / (1 + 14.4 / 10_000),
      endClose: 5.0,
      quote: quoteAt5,
      atrBps: 120,
    })
    const v62Econ = evaluateObservedP2LegEconomics({
      symbol: 'LOWPX',
      side: 'LONG',
      startClose: 5.0 / (1 + 14.4 / 10_000),
      endClose: 5.0,
      quote: quoteAt5,
      atrBps: 120,
      feeContext: feeCtx2027,
    })
    expect(v61Econ.admitted).toBe(true)
    expect(v62Econ.admitted).toBe(false)
    if (!v62Econ.admitted) {
      expect(v62Econ.kind).toBe('NET_RETURN_BELOW_MIN')
    }
    expect(
      observedP2ContinuationRejection({
        symbol: 'LOWPX',
        side: 'LONG',
        startClose: 5.0 / (1 + 14.4 / 10_000),
        endClose: 5.0,
        quote: quoteAt5,
        windowStats,
        atrBps: 120,
        feeContext: feeCtx2027,
      }),
    ).toContain('10bp net rolling signal')
  })

  test('8b. regulatory fee schedule regressions: Q4 2026 waiver transitions, per-order cap, fail-closed missing/unsupported dates, and end-to-end v62 caller wiring', () => {
    const feeModel = dormantV62Protocol.executionModel
    const expectedActiveAt20 = 0.206 + (0.000195 / 20) * 10_000 + (0.000006 / 20) * 10_000 // 0.3065 bp
    const expectedWaivedAt20 = 0.206 + (0.000006 / 20) * 10_000 // 0.209 bp

    // Exact America/New_York date transitions across SR-FINRA-2026-021 (Q4 2026 waiver)
    // and SR-FINRA-2026-020 (2027-2028 flat at 195 micros / $9.79 cap; 2029-01-01 fails closed).
    for (const at of [
      '2026-09-30',
      '2026-10-01T03:59:59.000Z',
      '2027-01-01T05:00:00.000Z',
      '2027-01-04',
      '2028-12-31',
    ]) {
      expect(computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel, feeAt: at })).toBeCloseTo(
        expectedActiveAt20,
        6,
      )
    }
    for (const at of ['2026-10-01T04:00:00.000Z', '2026-10-01', '2026-12-31', '2027-01-01T04:59:59.000Z']) {
      expect(computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel, feeAt: at })).toBeCloseTo(
        expectedWaivedAt20,
        6,
      )
    }

    // Per-order $9.79 cap: $10 stock at $100k (10,000 sh -> $1.95 uncapped) vs $1M (100,000 sh -> $9.79 capped).
    expect(
      computeObservedP2RegulatoryFeeBps({
        priceUsd: 10,
        feeModel,
        feeAt: '2027-01-04',
        referenceNotionalUsd: 100_000,
      }),
    ).toBeCloseTo(0.206 + 0.195 + 0.006, 6)
    expect(
      computeObservedP2RegulatoryFeeBps({
        priceUsd: 10,
        feeModel,
        feeAt: '2027-01-04',
        referenceNotionalUsd: 1_000_000,
      }),
    ).toBeCloseTo(0.206 + 0.0979 + 0.006, 6)
    // Invalid referenceNotionalUsd and malformed cap string fail closed (no silent cap skip).
    for (const badRef of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        computeObservedP2RegulatoryFeeBps({
          priceUsd: 10,
          feeModel,
          feeAt: '2027-01-04',
          referenceNotionalUsd: badRef,
        }),
      ).toBeNaN()
    }
    expect(
      computeObservedP2RegulatoryFeeBps({
        priceUsd: 10,
        feeModel: { fees: { ...feeModel.fees, tafMaximumPerOrderMicros: 'abc' } },
        feeAt: '2027-01-04',
        referenceNotionalUsd: 1_000_000,
      }),
    ).toBeNaN()

    // Missing, malformed, or unsupported dates fail closed across ALL helpers (even on retained fixed schedule).
    expect(
      computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel: retainedIntradayExecutionModel, feeAt: '' }),
    ).toBeNaN()
    expect(
      computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel: retainedIntradayExecutionModel, feeAt: '   ' }),
    ).toBeNaN()
    const badDates = ['', '   ', 'not-a-date', '2026-06-30', '2029-01-01', '2030-01-05T16:30:00.000Z']
    const quoteAt5 = {
      bidPrice: 4.9995,
      askPrice: 5.0005,
      midPrice: 5.0,
      spreadBps: 2.0,
      bidNotionalUsd: 50_000,
      askNotionalUsd: 50_000,
    }
    const windowStats = {
      retRecentBps: 5,
      windowVwap: 4.99,
      windowDollarVolumeUsd: 2_000_000,
      pathEfficiency: 0.7,
    }
    const startClose5 = 5.0 / (1 + 20 / 10_000)
    const testSyms = v52CandidateSymbols.slice(0, 6).map((symbol) => ({
      symbol,
      cluster: portfolioRiskClusterForSymbol(symbol) ?? ('OTHER' as const),
      baseHalfSpreadBps: 1,
      tobUsd: 50_000,
      candidateSymbol: true,
    }))
    for (const badDate of badDates) {
      expect(computeObservedP2RegulatoryFeeBps({ priceUsd: 20, feeModel, feeAt: badDate })).toBeNaN()
      const badCtx: ObservedP2FeeContext = { feeModel, feeAt: badDate }
      const sel = selectObservedP2Candidates({
        policy: { ...defaultXenonIntradayCorePolicy, candidateSymbols: testSyms.map((s) => s.symbol) },
        symbols: testSyms,
        cm: testSyms.map(() => 5.0),
        c150: testSyms.map(() => startClose5),
        valM: testSyms.map(() => true),
        val150: testSyms.map(() => true),
        atr: testSyms.map(() => 120),
        dvol: testSyms.map(() => 5_000_000),
        observed: {
          quotes: testSyms.map(() => quoteAt5),
          windowStats: testSyms.map(() => windowStats),
          feeContext: badCtx,
        },
        pinnedSymbols: new Set([testSyms[0]!.symbol]),
      })
      expect(sel.side).toBeNull()
      expect(sel.coreLegs).toEqual([])
      expect(sel.etfLegs).toEqual([])
      expect(
        observedP2ContinuationRejection({
          symbol: 'LOWPX',
          side: 'LONG',
          startClose: startClose5,
          endClose: 5.0,
          quote: quoteAt5,
          windowStats,
          atrBps: 120,
          feeContext: badCtx,
        }),
      ).toContain('verified regulatory fee schedule')
      const legRes = evaluateObservedP2LegEconomics({
        symbol: 'LOWPX',
        side: 'LONG',
        startClose: startClose5,
        endClose: 5.0,
        quote: quoteAt5,
        atrBps: 120,
        feeContext: badCtx,
      })
      expect(legRes.admitted).toBe(false)
      if (!legRes.admitted) {
        expect(legRes.kind).toBe('INVALID_FEE_SCHEDULE')
      }
    }

    // End-to-end caller wiring through evaluateXenonPlanWithFullBasket -> XenonIntradayCorePlanner.onBar -> selectObservedP2Candidates:
    // Marginal $5 setup with 14.4 bp gross return and 2 bp spread (4 bp round-trip spread => 10.4 bp before regulatory fees):
    // - v61 on 2027-01-05 (regulatoryFeeBps = 0): 10.4 >= 10 -> ADMITTED
    // - v62 on 2026-12-30 (Q4 2026 TAF waiver: SEC 0.206 + CAT 0.012 = 0.218 bp): 10.4 - 0.218 = 10.182 >= 10 -> ADMITTED
    // - v62 on 2027-01-05 (resumed TAF 0.39 + SEC 0.206 + CAT 0.012 = 0.608 bp): 10.4 - 0.608 = 9.792 < 10 -> REJECTED!
    const marginalStart5 = Number((5.0 / (1 + 14.4 / 10_000)).toFixed(6))
    const marginalScale = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      quotePriceUsd: 5.0,
      initialHalfSpreadUsd: 0.0005,
      closeAtMinute: (_symbol, barMinute) => (barMinute <= 150 ? marginalStart5 : 5.0),
    })
    const { snapshot: baseSnap, portfolio: basePort, xenonHistory: baseHist } = marginalScale.owned.verified
    if (baseHist === undefined) throw new Error('expected xenonHistory')
    const baseCalendar = streamingFixtureRequest().calendar
    const baseSessionDate = baseSnap.manifest.sessionDate
    const baseOpenMs = Date.parse(regularEquitySessions(baseCalendar).find((s) => s.date === baseSessionDate)!.openAt)
    const shiftIso = (iso: string, deltaMs: number) => new Date(Date.parse(iso) + deltaMs).toISOString()
    const shiftFixtureToDate = (targetDate: `${number}-${number}-${number}`) => {
      const targetOpenAt = `${targetDate}T14:30:00.000Z`
      const deltaMs = Date.parse(targetOpenAt) - baseOpenMs
      const shiftedCalendar = {
        ...baseCalendar,
        sessions: baseCalendar.sessions.map((s) =>
          s.date === baseSessionDate
            ? { date: targetDate, openAt: shiftIso(s.openAt, deltaMs), closeAt: shiftIso(s.closeAt, deltaMs) }
            : s,
        ),
        providerSessions: baseCalendar.providerSessions.map((s) =>
          s.date === baseSessionDate
            ? {
                ...s,
                date: targetDate,
                sessionOpenAt: shiftIso(s.sessionOpenAt, deltaMs),
                sessionCloseAt: shiftIso(s.sessionCloseAt, deltaMs),
                regularOpenAt: shiftIso(s.regularOpenAt, deltaMs),
                regularCloseAt: shiftIso(s.regularCloseAt, deltaMs),
              }
            : s,
        ),
      }
      const shiftedQuotes = Object.fromEntries(
        Object.entries(baseSnap.latestQuotes).map(([sym, q]) => [
          sym,
          {
            ...q,
            bidPrice: 4.9995,
            askPrice: 5.0005,
            bidSize: 10_000,
            askSize: 10_000,
            eventAt: shiftIso(q.eventAt, deltaMs),
            ...(q.ingestedAt === undefined ? {} : { ingestedAt: shiftIso(q.ingestedAt, deltaMs) }),
          },
        ]),
      )
      return {
        snapshot: {
          ...baseSnap,
          manifest: {
            ...baseSnap.manifest,
            calendar: shiftedCalendar,
            sessionDate: targetDate,
            rangeStartAt: shiftIso(baseSnap.manifest.rangeStartAt, deltaMs),
            rangeEndAt: shiftIso(baseSnap.manifest.rangeEndAt, deltaMs),
            observedAt: shiftIso(baseSnap.manifest.observedAt, deltaMs),
          },
          bars: baseSnap.bars.map((b) => ({
            ...b,
            open: b.close,
            high: b.close + 0.005,
            low: b.close - 0.005,
            vwap: b.close,
            eventAt: shiftIso(b.eventAt, deltaMs),
            ...(b.ingestedAt === undefined ? {} : { ingestedAt: shiftIso(b.ingestedAt, deltaMs) }),
          })),
          quotes: baseSnap.quotes.map((q) => ({
            ...q,
            bidPrice: 4.9995,
            askPrice: 5.0005,
            bidSize: 10_000,
            askSize: 10_000,
            eventAt: shiftIso(q.eventAt, deltaMs),
            ...(q.ingestedAt === undefined ? {} : { ingestedAt: shiftIso(q.ingestedAt, deltaMs) }),
          })),
          latestQuotes: shiftedQuotes,
        },
        portfolio: {
          ...basePort,
          brokerState: {
            ...basePort.brokerState,
            account: {
              ...basePort.brokerState.account,
              observedAt: shiftIso(basePort.brokerState.account.observedAt, deltaMs),
            },
            positionsObservedAt: shiftIso(basePort.brokerState.positionsObservedAt, deltaMs),
            ordersObservedAt: shiftIso(basePort.brokerState.ordersObservedAt, deltaMs),
          },
        },
        xenonHistory: baseHist,
        openMs: Date.parse(targetOpenAt),
      }
    }

    const fix2026Waiver = shiftFixtureToDate('2026-12-30')
    const fix2027Resumed = shiftFixtureToDate('2027-01-05')

    const v61Plan2027 = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        {
          protocol: v61Protocol,
          snapshot: fix2027Resumed.snapshot,
          portfolio: fix2027Resumed.portfolio,
          xenonHistory: fix2027Resumed.xenonHistory,
        },
        { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    const v62PlanWaived = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        {
          protocol: dormantV62ProtocolMaterial,
          snapshot: fix2026Waiver.snapshot,
          portfolio: fix2026Waiver.portfolio,
          xenonHistory: fix2026Waiver.xenonHistory,
        },
        { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    const v62PlanResumed = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        {
          protocol: dormantV62ProtocolMaterial,
          snapshot: fix2027Resumed.snapshot,
          portfolio: fix2027Resumed.portfolio,
          xenonHistory: fix2027Resumed.xenonHistory,
        },
        { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(v61Plan2027.orders.some((o) => o.action === 'ENTER')).toBe(true)
    expect(v62PlanWaived.orders.some((o) => o.action === 'ENTER')).toBe(true)
    expect(v62PlanResumed.orders.some((o) => o.action === 'ENTER')).toBe(false)

    // Unsupported date (2029-01-04) and missing executionModel fail closed across all 3 callers (no silent zero).
    const fix2029Unsupported = shiftFixtureToDate('2029-01-04')
    const v62NoModel = Object.freeze({
      ...dormantV62Protocol,
      executionModel: undefined,
    }) as unknown as JevProtocolMaterial
    expect(
      Result.isFailure(
        evaluateXenonPlanWithFullBasket(
          {
            protocol: dormantV62ProtocolMaterial,
            snapshot: fix2029Unsupported.snapshot,
            portfolio: fix2029Unsupported.portfolio,
            xenonHistory: fix2029Unsupported.xenonHistory,
          },
          { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        evaluateXenonPlanWithFullBasket(
          {
            protocol: v62NoModel,
            snapshot: fix2027Resumed.snapshot,
            portfolio: fix2027Resumed.portfolio,
            xenonHistory: fix2027Resumed.xenonHistory,
          },
          { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS },
        ),
      ),
    ).toBe(true)

    for (const [proto, fix] of [
      [dormantV62ProtocolMaterial, fix2029Unsupported],
      [v62NoModel, fix2027Resumed],
    ] as const) {
      expect(
        observedRollingContinuationRejection({
          symbol: 'NVDA',
          side: 'LONG',
          protocol: proto,
          manifest: fix.snapshot.manifest,
          bars: fix.snapshot.bars,
          latestQuotes: fix.snapshot.latestQuotes,
          xenonHistory: fix.xenonHistory,
          open: fix.openMs,
          minute: 180,
          originatingMinute: 180,
        }),
      ).toContain('verified regulatory fee schedule')

      const submitRes = evaluateObservedP2SubmitEconomics({
        symbol: 'NVDA',
        side: 'LONG',
        protocol: proto,
        decisionManifest: fix.snapshot.manifest,
        decisionBars: fix.snapshot.bars,
        pricingManifest: fix.snapshot.manifest,
        pricingQuote: fix.snapshot.latestQuotes['NVDA'],
        xenonHistory: fix.xenonHistory,
      })
      expect(submitRes.admitted).toBe(false)
      if (!submitRes.admitted) {
        expect(submitRes.category).toBe('contract')
        expect(submitRes.kind).toBe('INVALID_FEE_SCHEDULE')
      }
    }
  })

  test('9. xenon-orders.ts originates ATR14-scaled 8-35 bp adaptiveStopCollar for v62 while keeping stopPriceMicros invariant and v61 byte-identical', () => {
    const scale = makeScaleFixture({ minute: 180, shortAllowed: true })
    const { snapshot, portfolio } = scale.owned.verified
    const equityShortEligibility = scale.owned.verified.equityShortEligibility
    const rangeEndMs = Date.parse(snapshot.manifest.rangeEndAt)
    const lastBarEventAt = new Date(rangeEndMs - 60_000).toISOString()
    const v61Obs = {
      protocol: v61Protocol,
      snapshot,
      portfolio,
      ...(equityShortEligibility === undefined ? {} : { equityShortEligibility }),
    }
    const v62Obs = {
      protocol: dormantV62ProtocolMaterial,
      snapshot,
      portfolio,
      ...(equityShortEligibility === undefined ? {} : { equityShortEligibility }),
    }

    // Causal ATR14 helper ignores future bars beyond lastBarEventAt!
    const nvdaLastBar = snapshot.bars.findLast((b) => b.symbol === 'NVDA' && b.final && b.eventAt === lastBarEventAt)!
    const baseAtr14 = computeCausalAtr14BpsFromSnapshotBars(snapshot.bars, 'NVDA', lastBarEventAt)
    const futureBar: IntradayBar = {
      ...nvdaLastBar,
      eventAt: new Date(rangeEndMs + 60_000).toISOString(),
      high: nvdaLastBar.close * 1.5,
      low: nvdaLastBar.close * 0.5,
    }
    expect(computeCausalAtr14BpsFromSnapshotBars([...snapshot.bars, futureBar], 'NVDA', lastBarEventAt)).toBe(baseAtr14)

    const plenty = () => 1_000_000n
    for (const side of ['LONG', 'SHORT'] as const) {
      const symbol = side === 'LONG' ? 'QQQ' : 'NVDA'
      const lastBar = snapshot.bars.findLast((b) => b.symbol === symbol && b.final && b.eventAt === lastBarEventAt)!
      const order = makePlannedOrder(symbol, side, side === 'LONG' ? 'P2_MID_ETF' : 'P2_MID_SEMI', lastBar.close, 150)

      // v61: fixed 20 bp protectiveStopLimitSlippageBps, adaptiveStopCollar === undefined.
      const pricedV61 = Result.getOrThrow(
        priceXenonEntry({
          symbol,
          side,
          protocol: v61Protocol,
          snapshot,
          lastBar,
          originatingBarCloseMicros: usdToMicros(lastBar.close),
          minute: 180,
          originatingMinute: 180,
          stopBps: 150,
        }),
      )!
      expect(pricedV61.adaptiveStopCollar).toBeUndefined()

      // v62 calm ETF (ATR14 = 10 bp -> floor 8 bp): stopPriceMicros invariant, stopLimit tightened to 8 bp!
      const pricedV62Calm = Result.getOrThrow(
        priceXenonEntry({
          symbol,
          side,
          protocol: dormantV62ProtocolMaterial,
          snapshot,
          lastBar,
          originatingBarCloseMicros: usdToMicros(lastBar.close),
          minute: 180,
          originatingMinute: 180,
          stopBps: 150,
          options: { atr14Bps: 10 },
        }),
      )!
      expect(pricedV62Calm.stopPriceMicros).toBe(pricedV61.stopPriceMicros)
      expect(pricedV62Calm.adaptiveStopCollar?.effectiveCollarBps).toBe(8)

      // v62 volatile semi (ATR14 = 120 bp -> cap 35 bp): stopPriceMicros invariant, stopLimit widened to 35 bp!
      const pricedV62Vol = Result.getOrThrow(
        priceXenonEntry({
          symbol,
          side,
          protocol: dormantV62ProtocolMaterial,
          snapshot,
          lastBar,
          originatingBarCloseMicros: usdToMicros(lastBar.close),
          minute: 180,
          originatingMinute: 180,
          stopBps: 150,
          options: { atr14Bps: 120 },
        }),
      )!
      expect(pricedV62Vol.stopPriceMicros).toBe(pricedV61.stopPriceMicros)
      expect(pricedV62Vol.adaptiveStopCollar?.effectiveCollarBps).toBe(35)

      if (side === 'LONG') {
        expect(pricedV62Calm.stopLimitPriceMicros).toBeGreaterThan(pricedV61.stopLimitPriceMicros)
        expect(pricedV62Vol.stopLimitPriceMicros).toBeLessThan(pricedV61.stopLimitPriceMicros)
      } else {
        expect(pricedV62Calm.stopLimitPriceMicros).toBeLessThan(pricedV61.stopLimitPriceMicros)
        expect(pricedV62Vol.stopLimitPriceMicros).toBeGreaterThan(pricedV61.stopLimitPriceMicros)
      }

      // End-to-end fundXenonEntry wires adaptiveStopCollar onto exitPlan.levels.stopLimitPriceMicros while leaving v61 byte-identical.
      const fundedV61 = Result.getOrThrow(
        fundXenonEntry(v61Obs, order, plenty, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 180,
          originatingMinute: 180,
        }),
      )!
      const fundedV62Calm = Result.getOrThrow(
        fundXenonEntry(v62Obs, order, plenty, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 180,
          originatingMinute: 180,
          atr14Bps: 10,
        }),
      )!
      const fundedV62Vol = Result.getOrThrow(
        fundXenonEntry(v62Obs, order, plenty, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 180,
          originatingMinute: 180,
          atr14Bps: 120,
        }),
      )!
      expect(fundedV61.adaptiveStopCollar).toBeUndefined()
      expect(fundedV61.exitPlan.levels.stopLimitPriceMicros).toBe(pricedV61.stopLimitPriceMicros.toString())
      expect(fundedV62Calm.adaptiveStopCollar?.effectiveCollarBps).toBe(8)
      expect(fundedV62Calm.exitPlan.levels.stopPriceMicros).toBe(fundedV61.exitPlan.levels.stopPriceMicros)
      expect(fundedV62Calm.exitPlan.levels.stopLimitPriceMicros).toBe(pricedV62Calm.stopLimitPriceMicros.toString())
      expect(fundedV62Vol.adaptiveStopCollar?.effectiveCollarBps).toBe(35)
      expect(fundedV62Vol.exitPlan.levels.stopPriceMicros).toBe(fundedV61.exitPlan.levels.stopPriceMicros)
      expect(fundedV62Vol.exitPlan.levels.stopLimitPriceMicros).toBe(pricedV62Vol.stopLimitPriceMicros.toString())
    }
  })

  test('10. end-to-end dormant v62 ENTRY wires buildV62XenonJevRequestCompact, v62 fingerprints, Webull MQTT observations, handoff/completion replay, and batch sealing while leaving active v61 byte-identical', () => {
    const trustedV62Protocol = Object.freeze({
      ...v61Protocol,
      schemaVersion: DORMANT_V62_SCHEMA_VERSION,
      equityPolicyHash: v62EquityPolicyHash,
    })
    const trustedV62ProtocolMaterial = trustedV62Protocol as unknown as JevProtocolMaterial

    const attachWebullMqtt =
      (symbols: readonly string[]) =>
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
        let offset = 0
        for (const symbol of symbols) {
          const iexQuote = cut.projection.quotes.get(symbol)?.value
          const bid = iexQuote?.bidPrice ?? 100
          const ask = iexQuote?.askPrice ?? 100.1
          const tickTs1 = b1Start + 1_000
          const tickTs2 = b2Start + 1_200
          const quoteTs = observedAtMs - 600
          projection = incorporateMarketRecord(
            projection,
            makeWebullMqttRecord({
              offset: String(offset++),
              topic: 'tick',
              symbol,
              providerMessageAtMs: tickTs1,
              receivedAtMs: tickTs1 + 40,
              price: ask.toFixed(2),
              volume: '200',
              side: 'B',
            }),
            universe,
            tickTs1 + 90,
          )
          projection = incorporateMarketRecord(
            projection,
            makeWebullMqttRecord({
              offset: String(offset++),
              topic: 'tick',
              symbol,
              providerMessageAtMs: tickTs2,
              receivedAtMs: tickTs2 + 45,
              price: (ask + 0.02).toFixed(2),
              volume: '150',
              side: 'G',
            }),
            universe,
            tickTs2 + 95,
          )
          projection = incorporateMarketRecord(
            projection,
            makeWebullMqttRecord({
              offset: String(offset++),
              topic: 'quote',
              symbol,
              providerMessageAtMs: quoteTs,
              receivedAtMs: quoteTs + 35,
              bid: [bid.toFixed(2), '400'],
              ask: [ask.toFixed(2), '100'],
            }),
            universe,
            quoteTs + 75,
          )
        }

        return {
          ...cut,
          projection,
          positions: [...cut.positions, { topic: WEBULL_TOPIC, partition: 0, offset: String(offset) }].toSorted(
            (a, b) => a.topic.localeCompare(b.topic),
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

    // Build BOTH Webull-observed and non-Webull fixtures under active v61 so we verify exact parity and real MQTT replay.
    const webullFixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV61Document as never,
      patchCut: attachWebullMqtt(['AMD', 'MSFT']),
    })
    const rows = Result.getOrThrow(persistIntradayRecordRows(webullFixture.snapshot))
    const replayedSnapshot = Result.getOrThrow(reproduceStreamingSnapshot(webullFixture.snapshot.manifest, rows))
    expect(replayedSnapshot.manifest).toEqual(webullFixture.snapshot.manifest)

    const noWebullFixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV61Document as never,
    })

    const v61Verified = webullFixture.owned.verified
    const v62Obs = {
      ...v61Verified,
      protocol: trustedV62ProtocolMaterial,
    }
    const v62NoWebullObs = {
      ...noWebullFixture.owned.verified,
      protocol: trustedV62ProtocolMaterial,
    }

    const v61Contexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(v61Verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const amdCtx = v61Contexts.find((c) => c.order.symbol === 'AMD')
    if (amdCtx === undefined) throw new Error('Expected AMD candidate context in fixture')
    const side = amdCtx.order.side
    const expiresAt = new Date(Date.parse(v61Verified.observedAt) + v61Protocol.inferenceValidityMs).toISOString()
    const requestOptions = {
      companionContexts: v61Contexts,
      featureFlags: OBSERVED_ON_FLAGS,
      expiresAt,
    }

    // 1. Construct real entry material for active v61 AND dormant v62 (with & without Webull MQTT).
    const v61Entry = Result.getOrThrow(xenonV59RequestFromObservation(v61Verified, amdCtx, requestOptions))
    const v62Entry = Result.getOrThrow(xenonV59RequestMaterialFromObservation(v62Obs, amdCtx, requestOptions))
    const v62NoWebullCtx = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(noWebullFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    ).find((c) => c.order.symbol === 'AMD')
    if (v62NoWebullCtx === undefined) throw new Error('Expected AMD candidate context in no-Webull fixture')
    const v62NoWebullEntry = Result.getOrThrow(
      xenonV59RequestMaterialFromObservation(v62NoWebullObs, v62NoWebullCtx, {
        companionContexts: [v62NoWebullCtx],
        featureFlags: OBSERVED_ON_FLAGS,
        expiresAt: new Date(
          Date.parse(noWebullFixture.owned.verified.observedAt) + v61Protocol.inferenceValidityMs,
        ).toISOString(),
      }),
    )

    // 2. Dormant v62 remains unregistered & rejected by live prepareEntryInferenceInput, while verify/validate succeed.
    expect(isRegisteredJevProtocolVersion(DORMANT_V62_SCHEMA_VERSION)).toBe(false)
    expect(Result.isFailure(prepareEntryInferenceInput(v62Entry.input))).toBe(true)
    expect(Result.isSuccess(verifyEntryInferenceSource(v62Entry.input))).toBe(true)
    expect(Result.isSuccess(validateV59XenonEntryInput(v62Entry.input))).toBe(true)
    expect(Result.isSuccess(validateV59XenonEntryInput(v62NoWebullEntry.input))).toBe(true)

    // 3. Build via public buildV59XenonJevRequestFromEntryInput AND incumbentXenonEntryPolicy setup presenter.
    const v61Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v61Entry.input))
    const v62Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v62Entry.input))
    const v62NoWebullBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v62NoWebullEntry.input))
    const setup = Result.getOrThrow(
      lookupSetupByTag(incumbentXenonEntryPolicy, amdCtx.order.tag),
    ) as IncumbentXenonEntrySetup
    const v62SetupBuilt = Result.getOrThrow(setup.entry.present(v62Entry.input, incumbentXenonEntryPolicy))

    // Active v61 stays byte-identical with v60_order_flow policy hash and questions.
    expect(v61Built.policyHash).toBe(v60OrderFlowXenonJevPolicyHash)
    expect(v61Built.jevRequest.questions).toEqual(buildV60OrderFlowXenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET'))
    expect(v61Built.jevRequest.questions[V59_XENON_QUESTION_NAMES.adverseReversal]!.instructions.inspect).not.toContain(
      '`candidate.webullTape`',
    )

    // Dormant v62 uses v62XenonJevPolicyHash, buildV62XenonQuestions, real Webull MQTT tape, and passes lint.
    expect(v62Built.policyHash).toBe(v62XenonJevPolicyHash)
    expect(v62Built.policyHash).not.toBe(v60OrderFlowXenonJevPolicyHash)
    expect(v62SetupBuilt.jevRequestHash).toBe(v62Built.jevRequestHash)
    expect(v62SetupBuilt.policyHash).toBe(v62XenonJevPolicyHash)
    expect(v62Built.jevRequest.questions).toEqual(buildV62XenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET'))
    expect(v62Built.jevRequest.questions[V59_XENON_QUESTION_NAMES.adverseReversal]!.instructions.inspect).toContain(
      '`candidate.webullTape`',
    )
    expect(v62Built.jevRequest.questions[V59_XENON_QUESTION_NAMES.brokenTape]!.instructions.inspect).toContain(
      '`candidate.webullTape`',
    )
    expect(v62Built.jevRequest.state.candidate.webullTape).toEqual({
      tapeCoverage: 'MULTI_BUCKET',
      aggressorFlow: side === 'LONG' ? 'FAVORABLE' : 'ADVERSE',
      latestPrintVsIexQuote: side === 'LONG' ? 'FAVORABLE_BEYOND_IEX_QUOTE' : 'ADVERSE_BEYOND_IEX_QUOTE',
      depthBalance: side === 'LONG' ? 'FAVORABLE_HEAVY' : 'ADVERSE_HEAVY',
    })
    expect(v62NoWebullBuilt.jevRequest.state.candidate.webullTape).toEqual(UNAVAILABLE_WEBULL_TAPE_CONTEXT)
    expect(lintV62XenonJevRequest(v62Built.jevRequest)).toEqual([])
    expect(lintV62XenonJevRequest(v62NoWebullBuilt.jevRequest)).toEqual([])
    expect(matchesV62XenonQuestionsForDirection(v62Built.jevRequest, side)).toBe(true)
    expect(matchesV62XenonQuestionsForDirection(v62NoWebullBuilt.jevRequest, side)).toBe(true)

    // Exact hash parity with direct buildV62XenonJevRequestCompact on the rendered chart asset.
    const assetKey = v62Built.jevRequest.state.chart
    const assetEntry = v62Built.jevRequest.assets[assetKey]!
    const directCompact = Result.getOrThrow(
      buildV62XenonJevRequestCompact({
        features: v62Built.context.featureInputs,
        pngBase64: assetEntry.data_base64,
        signalMinute: v62Built.context.signalMinute,
        ...(v62Built.jevRequest.state.legend.price_scale_layout === undefined
          ? {}
          : {
              chartScaleLayout: {
                mode: 'split_bracket_inset' as const,
                stopInMainPane: v62Built.jevRequest.state.legend.crimson_dashed_line.includes('in both left'),
                targetInMainPane: v62Built.jevRequest.state.legend.emerald_dashed_line.includes('in both left'),
              },
            }),
      }),
    )
    expect(directCompact.requestHash).toBe(v62Built.jevRequestHash)

    // 4. Cold handoff & completion replay verification via decodeXenonEntryHandoff, decodeStagedEntryHandoff, verifyEntryCompletion.
    const requestId = 'a'.repeat(64)
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId,
      inputHash: v62Entry.requestHash,
      visualRequestHash: v62Built.chartHash,
      recordedAt: v61Verified.observedAt,
      disposition: {
        status: 'READY' as const,
        jevRequest: JSON.parse(JSON.stringify(v62Built.jevRequest)) as JevRequest,
        jevRequestHash: v62Built.jevRequestHash,
      },
    }
    const v62Handoff = {
      ...handoffMaterial,
      handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
    }
    const handoffSource = {
      requestId,
      input: v62Entry.input,
      observedAt: v61Verified.observedAt,
      expiresAt,
    }
    const decodedHandoff = Result.getOrThrow(decodeXenonEntryHandoff(handoffSource, v62Handoff))
    expect(decodedHandoff.handoffHash).toBe(v62Handoff.handoffHash)

    const stagedDecoded = Result.getOrThrow(
      decodeStagedEntryHandoff(
        handoffSource,
        v62Handoff,
        v62Entry.requestHash,
        () => {
          throw new Error('unexpected box fallback')
        },
        {} as never,
      ),
    )
    expect(stagedDecoded.handoffHash).toBe(v62Handoff.handoffHash)

    const v62Response = makeV59Response(v62Built.jevRequest)
    const v62ResponseHash = Result.getOrThrow(canonicalHashV1Result(v62Response))
    const verifiedCompletion = Result.getOrThrow(
      verifyEntryCompletion(
        { expiresAt, input: v62Entry.input },
        {
          completedAt: v61Verified.observedAt,
          jev: {
            status: 'RECEIVED',
            inference: {
              requestHash: v62Built.jevRequestHash,
              responseHash: v62ResponseHash,
              response: v62Response as never,
              startedAt: v61Verified.observedAt,
              completedAt: v61Verified.observedAt,
            },
          },
        },
        decodedHandoff,
      ),
    )
    expect(verifiedCompletion.jev.status).toBe('RECEIVED')

    // Tamper rejections: v61 questions in v62 handoff, forged visualRequestHash, tampered webullTapeEvidence/featureInputs.webullTape, cross-paired/forged equityPolicyHash, wrong setupBinding.questionSetHash.
    const swappedQMaterial = {
      ...handoffMaterial,
      disposition: {
        status: 'READY' as const,
        jevRequest: JSON.parse(JSON.stringify(v61Built.jevRequest)) as JevRequest,
        jevRequestHash: v61Built.jevRequestHash,
      },
    }
    const swappedQHandoff = {
      ...swappedQMaterial,
      handoffHash: Result.getOrThrow(canonicalHashV1Result(swappedQMaterial)),
    }
    expect(Result.isFailure(decodeXenonEntryHandoff(handoffSource, swappedQHandoff))).toBe(true)

    const forgedChartMaterial = {
      ...handoffMaterial,
      visualRequestHash: v61Built.chartHash,
    }
    const forgedChartHandoff = {
      ...forgedChartMaterial,
      handoffHash: Result.getOrThrow(canonicalHashV1Result(forgedChartMaterial)),
    }
    expect(Result.isFailure(decodeXenonEntryHandoff(handoffSource, forgedChartHandoff))).toBe(true)

    const tamperedWebullEv = structuredClone(v62Entry.input) as Record<string, unknown>
    const candState = (tamperedWebullEv['numericalState'] as Record<string, unknown>)['candidate'] as Record<
      string,
      unknown
    >
    ;(candState['webullTapeEvidence'] as Record<string, unknown>)['symbol'] = 'MSFT'
    expect(Result.isFailure(validateV59XenonEntryInput(tamperedWebullEv as unknown as EntryInferenceMaterial))).toBe(
      true,
    )
    expect(
      Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedWebullEv as unknown as EntryInferenceMaterial)),
    ).toBe(true)

    const tamperedWebullCtx = structuredClone(v62Entry.input) as Record<string, unknown>
    const xCand = (tamperedWebullCtx['numericalState'] as Record<string, unknown>)['xenonCandidate'] as Record<
      string,
      unknown
    >
    ;(xCand['featureInputs'] as Record<string, unknown>)['webullTape'] = UNAVAILABLE_WEBULL_TAPE_CONTEXT
    expect(Result.isFailure(validateV59XenonEntryInput(tamperedWebullCtx as unknown as EntryInferenceMaterial))).toBe(
      true,
    )

    const crossPairedV62 = {
      ...v62Entry.input,
      protocol: { ...trustedV62ProtocolMaterial, equityPolicyHash: v61EquityPolicyHash },
    }
    expect(Result.isFailure(verifyEntryInferenceSource(crossPairedV62))).toBe(true)
    expect(Result.isFailure(validateV59XenonEntryInput(crossPairedV62))).toBe(true)
    expect(Result.isFailure(decodeXenonEntryHandoff({ ...handoffSource, input: crossPairedV62 }, v62Handoff))).toBe(
      true,
    )

    const forgedV62 = {
      ...v62Entry.input,
      protocol: { ...trustedV62ProtocolMaterial, equityPolicyHash: 'e'.repeat(64) },
    }
    expect(Result.isFailure(verifyEntryInferenceSource(forgedV62))).toBe(true)
    expect(Result.isFailure(validateV59XenonEntryInput(forgedV62))).toBe(true)

    const wrongSetupQuestionSet = structuredClone(v62Entry.input) as Record<string, unknown>
    const wrongBinding = (
      (wrongSetupQuestionSet['numericalState'] as Record<string, unknown>)['xenonCandidate'] as Record<string, unknown>
    )['setupBinding'] as Record<string, unknown>
    wrongBinding['questionSetHash'] = v60OrderFlowXenonJevPolicyHash
    expect(
      Result.isFailure(validateV59XenonEntryInput(wrongSetupQuestionSet as unknown as EntryInferenceMaterial)),
    ).toBe(true)

    // 5. Filter evaluation & cross-protocol rejections.
    expect(
      evaluateV59XenonJevFilter({
        protocol: trustedV62ProtocolMaterial,
        request: v62Built.jevRequest,
        rawResponse: v62Response,
        symbol: 'AMD',
        tag: amdCtx.order.tag,
        side,
      }).admitted,
    ).toBe(true)
    expect(
      setup.entry.interpret(
        { request: v62Built.jevRequest, response: v62Response },
        { protocol: trustedV62ProtocolMaterial, symbol: 'AMD', tag: amdCtx.order.tag, side },
      ).admitted,
    ).toBe(true)
    expect(
      evaluateV59XenonJevFilter({
        protocol: trustedV62ProtocolMaterial,
        request: v61Built.jevRequest,
        rawResponse: makeV59Response(v61Built.jevRequest),
        symbol: 'AMD',
        tag: amdCtx.order.tag,
        side,
      }).admitted,
    ).toBe(false)
    expect(
      evaluateV59XenonJevFilter({
        protocol: v61Protocol,
        request: v62Built.jevRequest,
        rawResponse: v62Response,
        symbol: 'AMD',
        tag: amdCtx.order.tag,
        side,
      }).admitted,
    ).toBe(false)

    // 6. Batch question-set hash seals v62 distinctly and rejects mixed v61+v62 or v61 questionSetHash bindings.
    const v61Candidate = { symbol: 'AMD', request: { request: v61Entry.input } }
    const v62Candidate = { symbol: 'AMD', request: { request: v62Entry.input } }
    const v61BatchHash = Result.getOrThrow(jevBatchQuestionSetHash([v61Candidate]))
    const v62BatchHash = Result.getOrThrow(jevBatchQuestionSetHash([v62Candidate]))
    expect(v62BatchHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v62BatchHash).not.toBe(v61BatchHash)
    expect(Result.isFailure(jevBatchQuestionSetHash([v61Candidate, v62Candidate]))).toBe(true)
    expect(
      Result.isFailure(
        jevBatchQuestionSetHash([
          { symbol: 'AMD', request: { request: wrongSetupQuestionSet as unknown as EntryInferenceMaterial } },
        ]),
      ),
    ).toBe(true)
  })
})

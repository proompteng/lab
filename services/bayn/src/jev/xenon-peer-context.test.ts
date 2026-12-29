import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
} from './protocol'
import {
  SINGLE_STAGE_MAX_STATE_BYTES,
  lintSingleStageQuestions,
  type SingleStageJaggednessLintIssue,
} from './single-stage-kernel'
import { xenonV59RequestFromObservation } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_QUESTION_NAMES,
  buildV59XenonJevRequest,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  type XenonDirection,
  type XenonFeatureInputs,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import {
  UNAVAILABLE_PEER_CONTEXT,
  peerContextForCandidate,
  type XenonPeerContext,
} from './xenon-peer-context'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const sessionOpenAt = session.openAt
const openMs = Date.parse(sessionOpenAt)
const START_MIN = 150
const END_MIN = 180
const WINDOW_END_MS = openMs + (END_MIN + 1) * 60_000
const OBSERVED_AT_MS = WINDOW_END_MS + 1_000

const at = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const ELIGIBLE_UNIVERSE = ['NVDA', 'SMH', 'AMD', 'AVGO', 'QQQ', 'SPY', 'IWM', 'MSFT'] as const

type TestBar = {
  readonly symbol: string
  readonly eventAt: string
  readonly close: number
  readonly final: boolean
}

const seriesFromLogSteps = (
  symbol: string,
  steps: readonly number[],
  options?: {
    readonly startMinute?: number
    readonly basePrice?: number
    readonly invert?: boolean
    readonly final?: boolean
  },
): TestBar[] => {
  const start = options?.startMinute ?? START_MIN
  const sign = options?.invert === true ? -1 : 1
  let logPrice = Math.log(options?.basePrice ?? 100)
  const bars: TestBar[] = [{ symbol, eventAt: at(start), close: Math.exp(logPrice), final: options?.final ?? true }]
  for (let i = 0; i < steps.length; i++) {
    logPrice += sign * steps[i]!
    bars.push({
      symbol,
      eventAt: at(start + i + 1),
      close: Math.exp(logPrice),
      final: options?.final ?? true,
    })
  }
  return bars
}

const buildTrendSteps = (
  totalBps: number,
  options?: {
    readonly count?: number
    readonly oscAmpBps?: number
    readonly oscPeriod?: 'pair' | 'alt'
    readonly tailStepBps?: number
    readonly tailCount?: number
  },
): number[] => {
  const count = options?.count ?? END_MIN - START_MIN
  const tailCount = options?.tailCount ?? 5
  const amp = (options?.oscAmpBps ?? 0) / 10_000
  const tailStep = options?.tailStepBps === undefined ? undefined : options.tailStepBps / 10_000
  const bodyCount = tailStep === undefined ? count : count - tailCount
  const totalLog = totalBps / 10_000
  const tailTotal = tailStep === undefined ? 0 : tailStep * tailCount
  const bodyDrift = (totalLog - tailTotal) / bodyCount
  const steps: number[] = []
  for (let i = 0; i < count; i++) {
    const osc =
      options?.oscPeriod === 'pair'
        ? i % 4 < 2
          ? amp
          : -amp
        : options?.oscPeriod === 'alt'
          ? i % 2 === 0
            ? amp
            : -amp
          : 0
    const base = tailStep !== undefined && i >= bodyCount ? tailStep : bodyDrift
    steps.push(base + osc)
  }
  return steps
}

const makeSamplePng = () => {
  const bars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
    const open = 100 + i * 0.1
    const close = open + (i % 3 === 0 ? -0.05 : 0.15)
    return {
      minuteBeforeWindowEnd: 30 - i,
      open,
      high: Math.max(open, close) + 0.12,
      low: Math.min(open, close) - 0.12,
      close,
      volume: 15_000,
    }
  })
  const latestClose = bars.at(-1)!.close
  return Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: latestClose,
      direction: 'LONG',
      stopPrice: latestClose * 0.985,
      stopBps: 150,
      lookbackStartIndex: 18,
      lookbackEndIndex: 29,
    }),
  )
}

const samplePng = makeSamplePng()

const makeP2Features = (
  side: XenonDirection = 'LONG',
  peerContext?: XenonPeerContext,
  symbol = 'NVDA',
): XenonFeatureInputs => ({
  symbol,
  tag: 'P2_MID_SEMI',
  side,
  rawSignalValue: side === 'LONG' ? 25 : -25,
  atr10Bps: 240,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 45_000,
  spreadBps: 1.1,
  wideRecovered: false,
  stopBps: 150,
  ...(peerContext === undefined ? {} : { peerContext }),
})

const derive = (
  bars: readonly TestBar[],
  overrides?: Partial<{
    readonly candidateSymbol: string
    readonly side: XenonDirection
    readonly sessionOpenAt: string
    readonly windowEndMs: number
    readonly observedAtMs: number
    readonly startMinute: number
    readonly endMinute: number
    readonly eligibleSymbols: readonly string[]
    readonly excludedSymbols: ReadonlySet<string>
  }>,
) =>
  peerContextForCandidate({
    candidateSymbol: overrides?.candidateSymbol ?? 'NVDA',
    side: overrides?.side ?? 'LONG',
    sessionOpenAt: overrides?.sessionOpenAt ?? sessionOpenAt,
    windowEndMs: overrides?.windowEndMs ?? WINDOW_END_MS,
    observedAtMs: overrides?.observedAtMs ?? OBSERVED_AT_MS,
    startMinute: overrides?.startMinute ?? START_MIN,
    endMinute: overrides?.endMinute ?? END_MIN,
    eligibleSymbols: overrides?.eligibleSymbols ?? ELIGIBLE_UNIVERSE,
    ...(overrides?.excludedSymbols === undefined ? {} : { excludedSymbols: overrides.excludedSymbols }),
    bars,
  })

describe('xenon-peer-context derivation', () => {
  test('distinguishes independent leader, correlated passenger, shared trend, and peer reversal', () => {
    // Independent leader: orthogonal minute oscillation vs peers/SPY, higher total return, confirming tail
    const independentBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(90, { oscAmpBps: 12, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(15, { oscAmpBps: 8, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(18, { oscAmpBps: 8, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(12, { oscAmpBps: 8, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(14, { oscAmpBps: 7, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(10, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(8, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 1 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(12, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
    ]
    expect(derive(independentBars)).toEqual({
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'LEADING',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'INDEPENDENT',
    })

    // Correlated passenger (Tuesday NVDA+SMH+QQQ shape): tightly co-moving with peers/SPY while lagging them
    const passengerBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(22, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(25, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(28, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(26, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(23, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(24, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(20, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(23, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 2 })),
    ]
    const passenger = derive(passengerBars)
    expect(passenger.coverage).toBe('FULL')
    expect(passenger.marketAlignment).toBe('ALIGNED')
    expect(['INLINE', 'LAGGING']).toContain(passenger.groupLeadership)
    expect(passenger.crowdingRisk).toBe('PASSENGER')

    // Shared trend: candidate leads group and SPY while moving together with high correlation
    const sharedTrendBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(90, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 4 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(25, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(28, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(26, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(23, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(20, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(18, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(21, { oscAmpBps: 10, oscPeriod: 'alt', tailStepBps: 3 })),
    ]
    expect(derive(sharedTrendBars)).toEqual({
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'LEADING',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'SHARED_TREND',
    })

    // Peer/sector reversal: 30m window still positive, but last 5m own-group peers & SPY reverse sharply
    const reversingBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(40, { oscAmpBps: 10, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(20, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -8 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(20, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -8 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(20, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -8 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(18, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -6 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(16, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -8 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(14, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -5 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(16, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: -5 })),
    ]
    const reversing = derive(reversingBars)
    expect(reversing.marketAlignment).toBe('ALIGNED')
    expect(reversing.peerReversal).toBe('REVERSING')
  })

  test('excludes self from peer pools including BROAD_INDEX QQQ using SPY and IWM', () => {
    const baseBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(20, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(22, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(24, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(26, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(20, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(18, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(16, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(19, { oscAmpBps: 4, oscPeriod: 'alt', tailStepBps: 1 })),
    ]
    // Mutating NVDA sharply negative must not change marketAlignment or peerReversal derived from peers
    const mutatedNvdaBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(-300, { oscAmpBps: 15, oscPeriod: 'pair', tailStepBps: -40 })),
      ...baseBars.filter((bar) => bar.symbol !== 'NVDA'),
    ]
    const before = derive(baseBars)
    const after = derive(mutatedNvdaBars)
    expect(after.marketAlignment).toBe(before.marketAlignment)
    expect(after.peerReversal).toBe(before.peerReversal)

    // QQQ (BROAD_INDEX) uses {SPY, IWM} as its own group peers (excluding QQQ itself)
    const qqqBars = [
      ...seriesFromLogSteps('QQQ', buildTrendSteps(60, { oscAmpBps: 12, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(10, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(8, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('NVDA', buildTrendSteps(15, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(14, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(12, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
    ]
    const qqqCtx = derive(qqqBars, { candidateSymbol: 'QQQ' })
    expect(qqqCtx).toEqual({
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'LEADING',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'INDEPENDENT',
    })
  })

  test('normalizes direction symmetrically between LONG and SHORT log-return mirrors', () => {
    const specs: readonly [string, number, number, 'pair' | 'alt', number][] = [
      ['NVDA', 90, 12, 'alt', 3],
      ['SMH', 15, 8, 'pair', 2],
      ['AMD', 18, 8, 'pair', 2],
      ['AVGO', 12, 8, 'pair', 2],
      ['QQQ', 14, 7, 'pair', 2],
      ['SPY', 10, 6, 'pair', 2],
      ['IWM', 8, 6, 'pair', 1],
      ['MSFT', 12, 6, 'pair', 2],
    ]
    const longBars = specs.flatMap(([sym, total, amp, period, tail]) =>
      seriesFromLogSteps(sym, buildTrendSteps(total, { oscAmpBps: amp, oscPeriod: period, tailStepBps: tail })),
    )
    const mirroredShortBars = specs.flatMap(([sym, total, amp, period, tail]) =>
      seriesFromLogSteps(sym, buildTrendSteps(total, { oscAmpBps: amp, oscPeriod: period, tailStepBps: tail }), {
        invert: true,
      }),
    )
    const longCtx = derive(longBars, { side: 'LONG' })
    const mirroredShortCtx = derive(mirroredShortBars, { side: 'SHORT' })
    expect(mirroredShortCtx).toEqual(longCtx)

    // Flipping side on the same upward-trending bars flips alignment and reversal polarity
    const shortOnUpBars = derive(longBars, { side: 'SHORT' })
    expect(longCtx.marketAlignment).toBe('ALIGNED')
    expect(shortOnUpBars.marketAlignment).toBe('OPPOSING')
    expect(longCtx.peerReversal).toBe('CONFIRMING')
    expect(shortOnUpBars.peerReversal).toBe('REVERSING')
  })

  test('handles missing SPY, sparse peers, stale/excluded/duplicate/non-final/future/cold/cross-session bars explicitly', () => {
    const fullBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(50, { oscAmpBps: 8, oscPeriod: 'alt', tailStepBps: 2 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(15, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(18, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(12, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(14, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(10, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(12, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
    ]

    // Missing SPY -> SPARSE coverage, broad/group still computed
    const noSpy = derive(fullBars.filter((bar) => bar.symbol !== 'SPY'))
    expect(noSpy.coverage).toBe('SPARSE')
    expect(noSpy.marketAlignment).toBe('ALIGNED')
    expect(noSpy.groupLeadership).toBe('LEADING')

    // Sparse peers (< 4 broad peers and < 2 group peers) -> SPARSE with UNAVAILABLE unmet fields
    const onlyTwoPeers = derive(
      fullBars.filter((bar) => bar.symbol === 'NVDA' || bar.symbol === 'SMH' || bar.symbol === 'MSFT'),
    )
    expect(onlyTwoPeers).toEqual({
      coverage: 'SPARSE',
      marketAlignment: 'UNAVAILABLE',
      groupLeadership: 'UNAVAILABLE',
      peerReversal: 'UNAVAILABLE',
      crowdingRisk: 'UNAVAILABLE',
    })

    // Stale peer (missing endMinute bar) and excluded peer drop out cleanly without forward-filling
    const staleSmh = fullBars.filter((bar) => !(bar.symbol === 'SMH' && bar.eventAt === at(END_MIN)))
    const withStaleAndExcluded = derive(staleSmh, { excludedSymbols: new Set(['AMD', 'AVGO', 'SPY']) })
    expect(withStaleAndExcluded.coverage).toBe('SPARSE')
    expect(withStaleAndExcluded.marketAlignment).toBe('UNAVAILABLE')
    expect(withStaleAndExcluded.groupLeadership).toBe('UNAVAILABLE')

    // Duplicate bar for one peer excludes only that peer; duplicate for candidate fails closed
    const dupSmhBar: TestBar = { symbol: 'SMH', eventAt: at(END_MIN), close: 999, final: true }
    const withDupPeer = derive([...fullBars, dupSmhBar])
    expect(withDupPeer.groupLeadership).toBe('LEADING')
    expect(withDupPeer.coverage).toBe('FULL')

    const dupCandBar: TestBar = { symbol: 'NVDA', eventAt: at(END_MIN), close: 999, final: true }
    expect(derive([...fullBars, dupCandBar])).toEqual(UNAVAILABLE_PEER_CONTEXT)

    // Cold session (endMinute <= startMinute)
    expect(derive(fullBars, { startMinute: END_MIN, endMinute: END_MIN })).toEqual(UNAVAILABLE_PEER_CONTEXT)

    // Future cut (observedAtMs < windowEndMs) or misaligned cut
    expect(derive(fullBars, { observedAtMs: WINDOW_END_MS - 1 })).toEqual(UNAVAILABLE_PEER_CONTEXT)
    expect(derive(fullBars, { windowEndMs: WINDOW_END_MS + 60_000 })).toEqual(UNAVAILABLE_PEER_CONTEXT)

    // Future bars (minute > endMinute), non-final bars, and cross-session bars (< sessionOpenAt) are ignored
    const pollutedBars: TestBar[] = [
      ...fullBars,
      { symbol: 'SPY', eventAt: at(END_MIN + 1), close: 1, final: true },
      { symbol: 'SMH', eventAt: at(END_MIN), close: 1, final: false },
      { symbol: 'AMD', eventAt: new Date(openMs - 60_000).toISOString(), close: 1, final: true },
    ]
    expect(derive(pollutedBars)).toEqual(derive(fullBars))
  })
})

describe('xenon-peer-context request wiring, budget, policy, and hash invariants', () => {
  test('fits compact state budget (<240 incremental bytes, <=4096 total) with zero jaggedness lint issues', () => {
    const peerContext: XenonPeerContext = {
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'LEADING',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'INDEPENDENT',
    }
    const baseReq = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: makeP2Features('LONG'),
        pngBase64: samplePng.dataBase64,
        pngHash: samplePng.pngHash,
      }),
    )
    const peerReq = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: makeP2Features('LONG', peerContext),
        pngBase64: samplePng.dataBase64,
        pngHash: samplePng.pngHash,
      }),
    )
    const baseStateBytes = Buffer.byteLength(JSON.stringify(baseReq.request.state), 'utf8')
    const peerStateBytes = Buffer.byteLength(JSON.stringify(peerReq.request.state), 'utf8')
    const incrementalBytes = peerStateBytes - baseStateBytes
    expect(incrementalBytes).toBeGreaterThan(0)
    expect(incrementalBytes).toBeLessThan(240)
    expect(peerStateBytes).toBeLessThanOrEqual(SINGLE_STAGE_MAX_STATE_BYTES)
    expect(lintV59XenonJevRequest(peerReq.request)).toEqual([])
    expect(peerReq.request.state.candidate.peerContext).toEqual(peerContext)
    expect(peerReq.requestHash).not.toBe(baseReq.requestHash)

    // buildV59XenonJevRequest parity and omitted-key hash stability
    const fullOmitted = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeP2Features('LONG'),
        pngBase64: samplePng.dataBase64,
        pngHash: samplePng.pngHash,
      }),
    )
    expect(fullOmitted.requestHash).toBe(baseReq.requestHash)
    expect('peerContext' in fullOmitted.request.state.candidate).toBe(false)
  })

  test('wires peerContext end-to-end on V60 observed rolling entries, omits when flag off, and fails closed on V59', () => {
    const minute = 180
    const observedAt = at(minute + 1, 1_000)
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
    const draft = nativeJevCycleDraft(protocol, calendar, portfolio.brokerState.account.accountId, 'a'.repeat(64))
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 10_000),
    )
    const startMs = Date.parse(query.rangeStartAt)
    const retFor = (symbol: string) =>
      symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
    const closeAtMinute = (symbol: string, t: number) => {
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }
    const bars = raw.bars.map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      const close = closeAtMinute(bar.symbol, t)
      return { ...bar, open: close * 0.9999, high: close * 1.0005, low: close * 0.9995, close, volume: 2_000, vwap: close }
    })
    const quotes = raw.quotes.map((quote) => {
      const close = closeAtMinute(quote.symbol, minute)
      return { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 500, askSize: 700 }
    })
    const trades = raw.trades.map((trade) => ({ ...trade, price: closeAtMinute(trade.symbol, minute) }))
    const { snapshot } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      portfolio.brokerState.account.accountId,
      observedAt,
      openMs,
      true,
      true,
    )
    const owned = Result.getOrThrow(
      ownJevObservation(
        Result.getOrThrow(
          makeJevObservation({
            cycleId: draft.identity.cycleId,
            authorityGenerationHash: 'b'.repeat(64),
            portfolio,
            protocol,
            snapshot,
            xenonHistory,
            equityShortEligibility,
          }),
        ).payload,
      ),
    )

    const onContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, {
        graceMinutes: 2,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }),
      }),
    )
    const onInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, onContexts[0]!))
    const onBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(onInput.input))
    expect(lintV59XenonJevRequest(onBuilt.jevRequest)).toEqual([])
    const onState = onBuilt.jevRequest.state as { readonly candidate?: { readonly peerContext?: XenonPeerContext } }
    expect(onState.candidate?.peerContext?.coverage).toBe('FULL')
    expect(onState.candidate?.peerContext?.marketAlignment).toBe('ALIGNED')

    // Flag OFF omits peerContext completely
    const offContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, {
        graceMinutes: 2,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false }),
      }),
    )
    const offInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, offContexts[0]!))
    const offBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(offInput.input))
    const offState = offBuilt.jevRequest.state as { readonly candidate?: { readonly peerContext?: unknown } }
    expect(offState.candidate?.peerContext).toBeUndefined()

    // Fail-closed guard: peerContext rejected on V59 protocol
    const v59Tampered = {
      ...onInput.input,
      protocol: candidateJevProtocolV59Document,
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(v59Tampered))).toBe(true)

    // Fail-closed guard: peerContext rejected on non-P2_MID opening tag under V60
    const rawXenon = onInput.input.numericalState['xenonCandidate'] as Record<string, unknown>
    const rawFeat = rawXenon['featureInputs'] as Record<string, unknown>
    const openingTampered = {
      ...onInput.input,
      numericalState: {
        ...onInput.input.numericalState,
        xenonCandidate: {
          ...rawXenon,
          tag: 'F1_DIR_SEMI',
          featureInputs: { ...rawFeat, tag: 'F1_DIR_SEMI' },
        },
      },
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(openingTampered))).toBe(true)
  })

  test('behavioral evidence -> request -> filter policy admits independent leader and rejects passenger or reversing sector', () => {
    const req = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: makeP2Features('LONG', {
          coverage: 'FULL',
          marketAlignment: 'ALIGNED',
          groupLeadership: 'LEADING',
          peerReversal: 'CONFIRMING',
          crowdingRisk: 'INDEPENDENT',
        }),
        pngBase64: samplePng.dataBase64,
        pngHash: samplePng.pngHash,
      }),
    ).request

    const leaderDecision = evaluateV59XenonJevFilter({
      admission: 'CONVICTION',
      request: req,
      rawResponse: makeV59Response(req),
      symbol: 'NVDA',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(leaderDecision.admitted).toBe(true)
    expect(leaderDecision.tier).toBe('HIGH_CONVICTION')

    const passengerDecision = evaluateV59XenonJevFilter({
      admission: 'CONVICTION',
      request: req,
      rawResponse: makeV59Response(req, { excursion: 0.2 }),
      symbol: 'NVDA',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(passengerDecision.admitted).toBe(false)
    expect(passengerDecision.rejectionReason).toBe('THESIS_UNSUPPORTED')

    const reversingDecision = evaluateV59XenonJevFilter({
      admission: 'CONVICTION',
      request: req,
      rawResponse: makeV59Response(req, { adverseReversal: 0.85 }),
      symbol: 'NVDA',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(reversingDecision.admitted).toBe(false)
    expect(reversingDecision.rejectionReason).toBe('RED_FLAG_VETO')
  })

  test('proposed cda955fbb7 handoff clauses pass single-stage jaggedness lint for LONG and SHORT', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const dirWord = side === 'LONG' ? 'long' : 'short'
      const revBar = side === 'LONG' ? 'red bearish' : 'green bullish'
      const revTail = side === 'LONG' ? 'upper' : 'lower'
      const issues: SingleStageJaggednessLintIssue[] = []
      lintSingleStageQuestions(
        {
          [V59_XENON_QUESTION_NAMES.favorableExcursion]: {
            type: 'noul',
            instructions: {
              question: `Does \`candidate.observedMarket\` with \`candidate.peerContext\` show aligned independent support for the ${dirWord} direction?`,
              inspect: ['`candidate.observedMarket`', '`candidate.peerContext`', '`candidate`'],
              focus: 'Require complete aligned observed readings with independent leading peer support',
            },
            criteria: {
              true: `Complete aligned \`candidate.observedMarket\` readings pair with FULL \`candidate.peerContext\` showing ALIGNED marketAlignment, LEADING groupLeadership, CONFIRMING peerReversal, with INDEPENDENT or SHARED_TREND crowdingRisk`,
              false: `Opposing, mixed, sparse, or unavailable \`candidate.observedMarket\` or \`candidate.peerContext\` readings, LAGGING groupLeadership, REVERSING peerReversal, or PASSENGER crowdingRisk`,
            },
          },
          [V59_XENON_QUESTION_NAMES.adverseReversal]: {
            type: 'noul',
            instructions: {
              question: `In \`chart\`, do the latest completed candles show an active ${revBar} reversal against the ${dirWord} arrow?`,
              inspect: ['`chart`', '`candidate.observedMarket`', '`candidate.peerContext`'],
              focus: 'Flag active counter-direction candle rejection alongside REVERSING peerReversal in `candidate.peerContext`',
            },
            criteria: {
              true: `Recent completed bars print prominent ${revBar} bodies with long ${revTail} rejection tails pushing toward the crimson line, or \`candidate.peerContext\` marks REVERSING peerReversal`,
              false: `Recent completed bars hold calm balanced wicks moving steadily with the ${dirWord} arrow while \`candidate.peerContext\` marks CONFIRMING peerReversal`,
            },
          },
        },
        {
          maxQuestions: 32,
          boxForbiddenDetail: 'v60 forbids Box questions',
          choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
        },
        issues,
      )
      expect(issues).toEqual([])
    }
  })

  test('preserves all historical V59 and V60 policy hashes unchanged', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('0322b0522f28b6f8650d7a309367d5563939147a588918e1319c40fc98bc42bc')
  })
})

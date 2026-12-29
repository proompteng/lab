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
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { utcInstantFromEpochMillis } from '../time'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import {
  prepareJevTradingSignalBatch,
  reproduceJevTradingSignalBatch,
  xenonV59RequestFromObservation,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import {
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
  buildPeerContextIndex,
  peerContextForCandidate,
  peerContextFromIndex,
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
  readonly ingestedAt?: string
  readonly marketSession?: string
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
    observedAt: new Date(overrides?.observedAtMs ?? OBSERVED_AT_MS).toISOString(),
    startMinute: overrides?.startMinute ?? START_MIN,
    endMinute: overrides?.endMinute ?? END_MIN,
    eligibleSymbols: overrides?.eligibleSymbols ?? ELIGIBLE_UNIVERSE,
    ...(overrides?.excludedSymbols === undefined ? {} : { excludedSymbols: overrides.excludedSymbols }),
    bars: bars.map((b) => ({
      ...b,
      ingestedAt: b.ingestedAt ?? new Date(Date.parse(b.eventAt) + 60_000).toISOString(),
      marketSession: b.marketSession ?? 'regular',
    })),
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

    const cutoff = new Date(OBSERVED_AT_MS).toISOString()
    const later = cutoff.replace('Z', '000001Z')
    const delayed = (at: string) => fullBars.map((b) => (b.symbol === 'SPY' ? { ...b, ingestedAt: at } : b))
    expect(derive(delayed(cutoff))).toEqual(derive(fullBars))
    const absent = derive(fullBars.filter((b) => b.symbol !== 'SPY'))
    expect(derive(delayed(later))).toEqual(absent)
    expect(derive(fullBars.map((b) => (b.symbol === 'SPY' ? { ...b, marketSession: 'pre' } : b)))).toEqual(absent)
    expect(derive(fullBars.map((b) => (b.symbol === 'NVDA' ? { ...b, ingestedAt: later } : b)))).toEqual(
      UNAVAILABLE_PEER_CONTEXT,
    )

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
      return {
        ...bar,
        open: close * 0.9999,
        high: close * 1.0005,
        low: close * 0.9995,
        close,
        volume: 2_000,
        vwap: close,
      }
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

    // Fail-closed guard: a rolling window cannot be relabeled as an opening entry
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

  test('conviction filter honors negative answers even when peer evidence looks favorable', () => {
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

  test('preserves all historical V59 and V60 policy hashes unchanged', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('5845dbd8e1d26194ef1cc22a4309a5c0e34a6ffc97e223a7a386658f8387b056')
  })
})

describe('xenon-peer-context causal index parity and cache safety', () => {
  const buildRollingV60Observation = () => {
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
      symbol === 'AMD'
        ? 95
        : symbol === 'MSFT'
          ? 85
          : symbol === 'QQQ'
            ? 35
            : symbol === 'NVDA'
              ? 88
              : symbol === 'AVGO'
                ? 82
                : 15
    const closeAtMinute = (symbol: string, t: number) => {
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }
    const bars = raw.bars.map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      const close = closeAtMinute(bar.symbol, t)
      return {
        ...bar,
        open: close * 0.9999,
        high: close * 1.0005,
        low: close * 0.9995,
        close,
        volume: 2_000,
        vwap: close,
      }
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
    const payload = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
      }),
    ).payload
    const expiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + protocol.inferenceValidityMs)
    return { payload, expiresAt, minute, observedAt }
  }

  test('indexed lookup matches peerContextForCandidate identically across symbols, sides, and edge cases', () => {
    const fullBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(90, { oscAmpBps: 12, oscPeriod: 'alt', tailStepBps: 3 })),
      ...seriesFromLogSteps('SMH', buildTrendSteps(15, { oscAmpBps: 8, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AMD', buildTrendSteps(18, { oscAmpBps: 8, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('AVGO', buildTrendSteps(12, { oscAmpBps: 8, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('QQQ', buildTrendSteps(14, { oscAmpBps: 7, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('SPY', buildTrendSteps(10, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
      ...seriesFromLogSteps('IWM', buildTrendSteps(8, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 1 })),
      ...seriesFromLogSteps('MSFT', buildTrendSteps(12, { oscAmpBps: 6, oscPeriod: 'pair', tailStepBps: 2 })),
    ]
    const toPeerBars = (bars: readonly TestBar[]) =>
      bars.map((b) => ({
        ...b,
        ingestedAt: b.ingestedAt ?? new Date(Date.parse(b.eventAt) + 60_000).toISOString(),
        marketSession: b.marketSession ?? 'regular',
      }))
    const cutoff = new Date(OBSERVED_AT_MS).toISOString()
    const later = cutoff.replace('Z', '000001Z')

    const scenarios: readonly {
      readonly name: string
      readonly bars: readonly TestBar[]
      readonly eligibleSymbols?: readonly string[]
      readonly excludedSymbols?: ReadonlySet<string>
      readonly windowEndMs?: number
      readonly observedAtMs?: number
    }[] = [
      { name: 'full', bars: fullBars },
      { name: 'missing-spy', bars: fullBars.filter((b) => b.symbol !== 'SPY') },
      {
        name: 'sparse',
        bars: fullBars.filter((b) => b.symbol === 'NVDA' || b.symbol === 'SMH' || b.symbol === 'MSFT'),
      },
      {
        name: 'stale-peer',
        bars: fullBars.filter((b) => !(b.symbol === 'SMH' && b.eventAt === at(END_MIN))),
      },
      { name: 'excluded-peers', bars: fullBars, excludedSymbols: new Set(['AMD', 'AVGO', 'SPY']) },
      {
        name: 'dup-peer-inside',
        bars: [...fullBars, { symbol: 'SMH', eventAt: at(END_MIN), close: 999, final: true }],
      },
      {
        name: 'dup-peer-outside',
        bars: [
          ...fullBars,
          { symbol: 'SPY', eventAt: at(START_MIN - 1), close: 100, final: true },
          { symbol: 'SPY', eventAt: at(START_MIN - 1), close: 101, final: true },
        ],
      },
      {
        name: 'dup-candidate-inside',
        bars: [...fullBars, { symbol: 'NVDA', eventAt: at(END_MIN), close: 999, final: true }],
      },
      {
        name: 'non-final-and-non-regular',
        bars: fullBars.map((b) =>
          b.symbol === 'AVGO' && b.eventAt === at(END_MIN)
            ? { ...b, final: false }
            : b.symbol === 'IWM' && b.eventAt === at(END_MIN)
              ? { ...b, marketSession: 'pre' }
              : b,
        ),
      },
      {
        name: 'future-1ns-spy',
        bars: fullBars.map((b) => (b.symbol === 'SPY' && b.eventAt === at(END_MIN) ? { ...b, ingestedAt: later } : b)),
      },
      {
        name: 'future-1ns-cand',
        bars: fullBars.map((b) => (b.symbol === 'NVDA' && b.eventAt === at(END_MIN) ? { ...b, ingestedAt: later } : b)),
      },
      { name: 'misaligned-window', bars: fullBars, windowEndMs: WINDOW_END_MS + 60_000 },
      { name: 'future-cutoff', bars: fullBars, observedAtMs: WINDOW_END_MS - 1 },
    ]

    const testCandidates = [...ELIGIBLE_UNIVERSE, 'FAKE_UNCLUSTERED'] as const
    for (const scenario of scenarios) {
      const common = {
        sessionOpenAt,
        windowEndMs: scenario.windowEndMs ?? WINDOW_END_MS,
        observedAt: new Date(scenario.observedAtMs ?? OBSERVED_AT_MS).toISOString(),
        startMinute: START_MIN,
        endMinute: END_MIN,
        eligibleSymbols: scenario.eligibleSymbols ?? ELIGIBLE_UNIVERSE,
        ...(scenario.excludedSymbols === undefined ? {} : { excludedSymbols: scenario.excludedSymbols }),
        bars: toPeerBars(scenario.bars),
      }
      const index = buildPeerContextIndex(common)
      for (const sym of testCandidates) {
        for (const side of ['LONG', 'SHORT'] as const) {
          const direct = peerContextForCandidate({ ...common, candidateSymbol: sym, side })
          const indexed = peerContextFromIndex(index, sym, side)
          expect(indexed).toEqual(direct)
        }
      }
    }

    // Outside-window duplicate must not corrupt SPY
    const outsideDup = scenarios.find((s) => s.name === 'dup-peer-outside')!
    const outsideIdx = buildPeerContextIndex({
      sessionOpenAt,
      windowEndMs: WINDOW_END_MS,
      observedAt: cutoff,
      startMinute: START_MIN,
      endMinute: END_MIN,
      eligibleSymbols: ELIGIBLE_UNIVERSE,
      bars: toPeerBars(outsideDup.bars),
    })
    expect(peerContextFromIndex(outsideIdx, 'NVDA', 'LONG').coverage).toBe('FULL')
  })

  test('V60 observed rolling batch warm and cold runs produce identical batchId, hashes, and wire bodies', () => {
    const { payload, expiresAt } = buildRollingV60Observation()
    const options = { featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }) }
    const warmOwned = Result.getOrThrow(ownJevObservation(payload))
    const warmFirst = Result.getOrThrow(
      prepareJevTradingSignalBatch(warmOwned, expiresAt, JevBatchPlanVersion.V8, options),
    )
    const warmSecond = Result.getOrThrow(
      prepareJevTradingSignalBatch(warmOwned, expiresAt, JevBatchPlanVersion.V8, options),
    )
    const coldOwned = Result.getOrThrow(ownJevObservation(structuredClone(payload)))
    const cold = Result.getOrThrow(prepareJevTradingSignalBatch(coldOwned, expiresAt, JevBatchPlanVersion.V8, options))

    expect(warmSecond.plan.batchId).toBe(warmFirst.plan.batchId)
    expect(cold.plan.batchId).toBe(warmFirst.plan.batchId)
    expect(cold.plan.candidates).toEqual(warmFirst.plan.candidates)

    const requestedWarm = warmFirst.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    const requestedCold = cold.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requestedWarm.length).toBeGreaterThan(0)
    expect(requestedCold.length).toBe(requestedWarm.length)

    for (let i = 0; i < requestedWarm.length; i++) {
      const rw = requestedWarm[i]!
      const rc = requestedCold[i]!
      expect(rc.request.requestId).toBe(rw.request.requestId)
      expect(rc.request.requestHash).toBe(rw.request.requestHash)
      const builtWarm = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(rw.request.request))
      const builtCold = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(rc.request.request))
      expect(builtCold.chartHash).toBe(builtWarm.chartHash)
      expect(builtCold.jevRequestHash).toBe(builtWarm.jevRequestHash)
      expect(JSON.stringify(builtCold.jevRequest)).toBe(JSON.stringify(builtWarm.jevRequest))
      expect(builtCold.jevRequest.state).toEqual(builtWarm.jevRequest.state)
    }

    const reproduced = Result.getOrThrow(
      reproduceJevTradingSignalBatch(structuredClone(payload), cold.plan, options),
    )
    expect(reproduced.batchId).toBe(cold.plan.batchId)
  })

  test('mutable non-frozen snapshots never hit stale bar or peerContext caches', () => {
    const { payload, minute, observedAt } = buildRollingV60Observation()
    const owned = Result.getOrThrow(ownJevObservation(payload))
    const mutableSnapshot = structuredClone(owned.verified.snapshot) as unknown as {
      manifest: typeof owned.verified.snapshot.manifest
      bars: Array<Record<string, unknown>>
      trades: typeof owned.verified.snapshot.trades
      latestQuotes: typeof owned.verified.snapshot.latestQuotes
    }
    const mutableObs = {
      ...owned.verified,
      snapshot: mutableSnapshot as unknown as typeof owned.verified.snapshot,
    }
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
    const initialContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(mutableObs, { graceMinutes: 2, featureFlags: flags }),
    )
    expect(initialContexts.length).toBeGreaterThan(0)
    const initialInput = Result.getOrThrow(xenonV59RequestFromObservation(mutableObs, initialContexts[0]!))
    const initialBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(initialInput.input))
    const initialState = initialBuilt.jevRequest.state as {
      readonly candidate?: { readonly peerContext?: XenonPeerContext }
    }
    expect(initialState.candidate?.peerContext?.coverage).toBe('FULL')

    // Mutate SPY endMinute bar ingestedAt to observedAt + 1ns -> must drop coverage from FULL to SPARSE
    const later = observedAt.replace('Z', '000001Z')
    const spyEndBar = mutableSnapshot.bars.find(
      (b) => b['symbol'] === 'SPY' && b['eventAt'] === at(minute),
    )!
    spyEndBar['ingestedAt'] = later
    const afterSpyMut = Result.getOrThrow(xenonV59RequestFromObservation(mutableObs, initialContexts[0]!))
    const afterSpyBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(afterSpyMut.input))
    const afterSpyState = afterSpyBuilt.jevRequest.state as {
      readonly candidate?: { readonly peerContext?: XenonPeerContext }
    }
    expect(afterSpyState.candidate?.peerContext?.coverage).toBe('SPARSE')

    // Duplicate a bar in place -> xenonEntryOrdersWithFeatures must fail closed (no stale bar cache)
    const candBar = mutableSnapshot.bars.find(
      (b) => b['symbol'] === initialContexts[0]!.order.symbol && b['eventAt'] === at(minute),
    )!
    mutableSnapshot.bars.push({ ...candBar })
    expect(
      Result.isFailure(xenonEntryOrdersWithFeatures(mutableObs, { graceMinutes: 2, featureFlags: flags })),
    ).toBe(true)
  })
})

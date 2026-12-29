import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { candidateJevProtocolV59Document, v59EquityPolicyHash, v60EquityPolicyHash } from './protocol'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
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
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  xenonTestSession,
} from './xenon-observed.test-support'
import { UNAVAILABLE_PEER_CONTEXT, peerContextForCandidate, type XenonPeerContext } from './xenon-peer-context'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

const { openAt: sessionOpenAt, openMs, at } = xenonTestSession
const START_MIN = 150
const END_MIN = 180
const WINDOW_END_MS = openMs + (END_MIN + 1) * 60_000
const OBSERVED_AT_MS = WINDOW_END_MS + 1_000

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

type BarSpec = readonly [
  symbol: string,
  totalBps: number,
  oscAmpBps: number,
  oscPeriod: 'pair' | 'alt',
  tailStepBps: number,
]

const universeBars = (specs: readonly BarSpec[], invert = false): TestBar[] =>
  specs.flatMap(([sym, total, amp, period, tail]) =>
    seriesFromLogSteps(sym, buildTrendSteps(total, { oscAmpBps: amp, oscPeriod: period, tailStepBps: tail }), {
      invert,
    }),
  )

const makeP2Features = (
  side: XenonDirection = 'LONG',
  peerContext?: XenonPeerContext,
  symbol = 'NVDA',
): XenonFeatureInputs =>
  makeXenonFeatureInputs({
    symbol,
    side,
    rawSignalValue: side === 'LONG' ? 25 : -25,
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
    const independentBars = universeBars([
      ['NVDA', 90, 12, 'alt', 3],
      ['SMH', 15, 8, 'pair', 2],
      ['AMD', 18, 8, 'pair', 2],
      ['AVGO', 12, 8, 'pair', 2],
      ['QQQ', 14, 7, 'pair', 2],
      ['SPY', 10, 6, 'pair', 2],
      ['IWM', 8, 6, 'pair', 1],
      ['MSFT', 12, 6, 'pair', 2],
    ])
    expect(derive(independentBars)).toEqual({
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'LEADING',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'INDEPENDENT',
    })

    const passengerBars = universeBars([
      ['NVDA', 22, 10, 'alt', 2],
      ['SMH', 25, 10, 'alt', 2],
      ['AMD', 28, 10, 'alt', 2],
      ['AVGO', 26, 10, 'alt', 2],
      ['QQQ', 23, 10, 'alt', 2],
      ['SPY', 24, 10, 'alt', 2],
      ['IWM', 20, 10, 'alt', 2],
      ['MSFT', 23, 10, 'alt', 2],
    ])
    const passenger = derive(passengerBars)
    expect(passenger.coverage).toBe('FULL')
    expect(passenger.marketAlignment).toBe('ALIGNED')
    expect(['INLINE', 'LAGGING']).toContain(passenger.groupLeadership)
    expect(passenger.crowdingRisk).toBe('PASSENGER')

    const sharedTrendBars = universeBars([
      ['NVDA', 90, 10, 'alt', 4],
      ['SMH', 25, 10, 'alt', 3],
      ['AMD', 28, 10, 'alt', 3],
      ['AVGO', 26, 10, 'alt', 3],
      ['QQQ', 23, 10, 'alt', 3],
      ['SPY', 20, 10, 'alt', 3],
      ['IWM', 18, 10, 'alt', 3],
      ['MSFT', 21, 10, 'alt', 3],
    ])
    expect(derive(sharedTrendBars)).toEqual({
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'LEADING',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'SHARED_TREND',
    })

    const reversingBars = universeBars([
      ['NVDA', 40, 10, 'pair', 2],
      ['SMH', 20, 4, 'alt', -8],
      ['AMD', 20, 4, 'alt', -8],
      ['AVGO', 20, 4, 'alt', -8],
      ['QQQ', 18, 4, 'alt', -6],
      ['SPY', 16, 4, 'alt', -8],
      ['IWM', 14, 4, 'alt', -5],
      ['MSFT', 16, 4, 'alt', -5],
    ])
    const reversing = derive(reversingBars)
    expect(reversing.marketAlignment).toBe('ALIGNED')
    expect(reversing.peerReversal).toBe('REVERSING')
  })

  test('excludes self from peer pools including BROAD_INDEX QQQ using SPY and IWM', () => {
    const baseBars = universeBars([
      ['NVDA', 20, 4, 'alt', 1],
      ['SMH', 22, 4, 'alt', 1],
      ['AMD', 24, 4, 'alt', 1],
      ['AVGO', 26, 4, 'alt', 1],
      ['QQQ', 20, 4, 'alt', 1],
      ['SPY', 18, 4, 'alt', 1],
      ['IWM', 16, 4, 'alt', 1],
      ['MSFT', 19, 4, 'alt', 1],
    ])
    const mutatedNvdaBars = [
      ...seriesFromLogSteps('NVDA', buildTrendSteps(-300, { oscAmpBps: 15, oscPeriod: 'pair', tailStepBps: -40 })),
      ...baseBars.filter((bar) => bar.symbol !== 'NVDA'),
    ]
    const before = derive(baseBars)
    const after = derive(mutatedNvdaBars)
    expect(after.marketAlignment).toBe(before.marketAlignment)
    expect(after.peerReversal).toBe(before.peerReversal)

    const qqqBars = universeBars([
      ['QQQ', 60, 12, 'alt', 3],
      ['SPY', 10, 6, 'pair', 2],
      ['IWM', 8, 6, 'pair', 2],
      ['NVDA', 15, 6, 'pair', 2],
      ['AMD', 14, 6, 'pair', 2],
      ['MSFT', 12, 6, 'pair', 2],
    ])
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
    const specs: readonly BarSpec[] = [
      ['NVDA', 90, 12, 'alt', 3],
      ['SMH', 15, 8, 'pair', 2],
      ['AMD', 18, 8, 'pair', 2],
      ['AVGO', 12, 8, 'pair', 2],
      ['QQQ', 14, 7, 'pair', 2],
      ['SPY', 10, 6, 'pair', 2],
      ['IWM', 8, 6, 'pair', 1],
      ['MSFT', 12, 6, 'pair', 2],
    ]
    const longBars = universeBars(specs)
    const mirroredShortBars = universeBars(specs, true)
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
    const fullBars = universeBars([
      ['NVDA', 50, 8, 'alt', 2],
      ['SMH', 15, 6, 'pair', 2],
      ['AMD', 18, 6, 'pair', 2],
      ['AVGO', 12, 6, 'pair', 2],
      ['QQQ', 14, 6, 'pair', 2],
      ['SPY', 10, 6, 'pair', 2],
      ['MSFT', 12, 6, 'pair', 2],
    ])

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
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    const peerReq = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: makeP2Features('LONG', peerContext),
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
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
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    expect(fullOmitted.requestHash).toBe(baseReq.requestHash)
    expect('peerContext' in fullOmitted.request.state.candidate).toBe(false)
  })

  test('wires peerContext end-to-end on V60 observed rolling entries, omits when flag off, and fails closed on V59', () => {
    const { owned } = makeObservedEntryFixture()
    const { entryInput: onInput, built: onBuilt } = buildObservedCandidateRequest(owned.verified, OBSERVED_ON_FLAGS)
    expect(lintV59XenonJevRequest(onBuilt.jevRequest)).toEqual([])
    const onState = onBuilt.jevRequest.state as { readonly candidate?: { readonly peerContext?: XenonPeerContext } }
    expect(onState.candidate?.peerContext?.coverage).toBe('FULL')
    expect(onState.candidate?.peerContext?.marketAlignment).toBe('ALIGNED')

    const { built: offBuilt } = buildObservedCandidateRequest(owned.verified, OBSERVED_OFF_FLAGS)
    const offState = offBuilt.jevRequest.state as { readonly candidate?: { readonly peerContext?: unknown } }
    expect(offState.candidate?.peerContext).toBeUndefined()

    const v59Tampered = {
      ...onInput.input,
      protocol: candidateJevProtocolV59Document,
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(v59Tampered))).toBe(true)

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
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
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
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
  })
})

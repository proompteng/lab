import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { canonicalHashV1Result } from '../hash'
import { planXenonProtectiveBracket, usdToNotionalMicros } from '../strategy/xenon-intraday-core/signals'
import { OvernightCrossMarketStatus, type OvernightCrossMarketEvaluation } from './cross-asset-alpha-signal'
import {
  buildCrossMarketOpeningRequest,
  buildOpeningAdmissionRequest,
  crossMarketOpeningPolicyHash,
  crossMarketQuestion,
  evaluateCrossMarketOpeningAdmission,
  evaluateOpeningAdmission,
  calibrateOpeningRoles,
  openingAdmissionPolicyHash,
} from './opening-admission'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import { buildV59XenonJevRequest, type XenonOrderTag } from './v59-xenon-jev-questions'

const hash = (x: unknown) => Result.getOrThrow(canonicalHashV1Result(x))
function leg(symbol: string, tag: XenonOrderTag, side: 'LONG' | 'SHORT') {
  const { request } = Result.getOrThrow(
    buildV59XenonJevRequest({
      pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+r0pUAAAAASUVORK5CYII=',
      features: {
        symbol,
        side,
        tag,
        rawSignalValue: 28,
        atr10Bps: 150,
        volScale: 1,
        dvol10Usd: 2_000_000_000,
        tobUsd: 45000,
        spreadBps: 1,
        wideRecovered: false,
        stopBps: 300,
      },
    }),
  )
  const order = {
    symbol,
    tag,
    side,
    action: 'ENTER' as const,
    notionalUsd: 10_000,
    notionalMicros: usdToNotionalMicros(10_000),
    maxHoldMinutes: 119,
    stopPrice: side === 'LONG' ? 97 : 103,
    bracketMicros: planXenonProtectiveBracket({
      symbol,
      side,
      refPriceMicros: 100_000_000n,
      stopBps: 300,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })!,
  }
  return { order, request }
}
const dir = leg('NVDA', 'F1_DIR_SEMI', 'LONG')
const hedge = leg('AAPL', 'F1_MEGA_HEDGE', 'SHORT')
const long = leg('AVGO', 'F3_W1A_L', 'LONG')
const short = leg('AMZN', 'F3_W1A_S', 'SHORT')
function receipt(leg: typeof dir, options?: Parameters<typeof makeV59Response>[1], weakDirection = false) {
  const { request, requestHash } = Result.getOrThrow(buildOpeningAdmissionRequest(leg.request))
  const raw = makeV59Response(request, options)
  const { xenon_catalyst_confirmed: xenon_opening_support, ...rest } = raw.answers
  const answers = { ...rest, xenon_opening_support }
  if (weakDirection)
    Object.assign(answers, {
      xenon_directional_conviction: makeV59Response(request, {
        scoreProbs: { '0': 0.1, '1': 0.25, '2': 0.35, '3': 0.1, '4': 0.2 },
      }).answers['xenon_directional_conviction'],
    })
  const response = { ...raw, answers }
  return { requestHash, response, responseHash: hash(response) }
}

test('requires the exact opening question and model response, even on unchanged charts', () => {
  const legs = [dir, hedge]
  const old = legs.map(({ request }) => {
    const response = makeV59Response(request)
    return { requestHash: hash(request), response, responseHash: hash(response) }
  })
  expect(calibrateOpeningRoles(legs, old, 'roles').symbols).toEqual(['NVDA', 'AAPL'])
  const observed = evaluateOpeningAdmission(legs, old)
  expect(observed).toMatchObject({ policyHash: openingAdmissionPolicyHash, status: 'UNKNOWN', symbols: [] })
  expect(observed.decisions.map((d) => d.reason)).toEqual(['MISSING_RECEIPT', 'MISSING_RECEIPT'])
  const good = receipt(dir)
  const partner = receipt(hedge)
  for (const bad of [
    [good, good],
    [{ ...good, responseHash: '0'.repeat(64) }],
    [{ ...good, response: old[0]!.response, responseHash: old[0]!.responseHash }],
  ]) {
    expect(evaluateOpeningAdmission(legs, [partner, ...bad])).toMatchObject({ status: 'UNKNOWN', symbols: [] })
  }
  expect(evaluateOpeningAdmission([{ ...dir, request: hedge.request }, hedge], [good, partner]).status).toBe('UNKNOWN')
  expect(Result.isFailure(buildOpeningAdmissionRequest(leg('NVDA', 'P2_MID_SEMI', 'LONG').request))).toBe(true)
})

test('hedges must reduce exposure and stay clear of the hard vetoes even with a confirmed opening', () => {
  const valid = receipt(dir)
  const carry = receipt(hedge, { excursion: 0.1 }, true)
  expect(evaluateOpeningAdmission([dir, hedge], [valid, carry])).toMatchObject({
    status: 'OBSERVED',
    symbols: ['NVDA', 'AAPL'],
    exposure: { beforeUsd: 10_000, afterUsd: 0 },
  })
  expect(evaluateOpeningAdmission([dir], [valid], [hedge.order]).symbols).toEqual(['NVDA'])
  expect(evaluateOpeningAdmission([dir], [valid]).symbols).toEqual([])
  const oversized = {
    ...hedge,
    order: { ...hedge.order, notionalUsd: 20_000, notionalMicros: usdToNotionalMicros(20_000) },
  }
  expect(evaluateOpeningAdmission([dir, oversized], [valid, carry]).symbols).toEqual([])
  expect(evaluateOpeningAdmission([dir, hedge], [receipt(dir, {}, true), carry]).symbols).toEqual([])
  for (const options of [{ chartIdentifiable: 0.3 }, { brokenTape: 0.7 }, { catalyst: 0.69 }]) {
    expect(evaluateOpeningAdmission([dir, hedge], [valid, receipt(hedge, options)])).toMatchObject({
      status: 'OBSERVED',
      symbols: [],
    })
  }
})

test('pair legs need joint excursion support and equal counts on both sides', () => {
  const extra = leg('MU', 'F3_W1A_L', 'LONG')
  const paired = [receipt(long, { excursion: 0.6 }, true), receipt(short, { excursion: 0.8 })]
  expect(evaluateOpeningAdmission([long, short], paired).symbols).toEqual(['AVGO', 'AMZN'])
  expect(evaluateOpeningAdmission([long, short], [paired[0]!, receipt(short, { excursion: 0.79 })]).symbols).toEqual([])
  expect(evaluateOpeningAdmission([long, extra, short], [...paired, receipt(extra)]).symbols).toEqual(['MU', 'AMZN'])
  expect(evaluateOpeningAdmission([long, short], [paired[0]!])).toMatchObject({ status: 'UNKNOWN', symbols: [] })
  expect(evaluateOpeningAdmission([long], [paired[0]!], [short.order])).toMatchObject({
    status: 'UNKNOWN',
    symbols: [],
    decisions: [{ reason: 'MISSING_FILLED_PAIR_RECEIPT' }],
  })
})

const makeOvernight = (overrides?: Partial<OvernightCrossMarketEvaluation>): OvernightCrossMarketEvaluation => ({
  mode: 'shadow',
  grantsLiveCapitalAuthority: false,
  status: OvernightCrossMarketStatus.Aligned,
  observedPeerCount: 2,
  meanIdiosyncraticReturnBpsTrunc: '150',
  signedTransmissionBpsTrunc: '150',
  adverseHeadwindBpsFloor: '0',
  shadowMultiplierBps: 10_000,
  unobservableReason: null,
  ...overrides,
})

function crossMarketReceipt(
  item: typeof dir,
  overnight: OvernightCrossMarketEvaluation,
  cmNoul: number,
  options?: Parameters<typeof makeV59Response>[1],
) {
  const { request, requestHash } = Result.getOrThrow(buildCrossMarketOpeningRequest(item.request, overnight))
  const raw = makeV59Response(request as unknown as typeof item.request, options)
  const { xenon_catalyst_confirmed: xenon_opening_support, ...rest } = raw.answers
  const answers = {
    ...rest,
    xenon_opening_support,
    [crossMarketQuestion]: { type: 'noul' as const, noul: cmNoul },
  }
  const response = { ...raw, answers }
  return { requestHash, response, responseHash: hash(response) }
}

test('cross-market opening Jev request passes jaggedness lint and refuses non-causal or non-opening inputs', () => {
  const aligned = makeOvernight()
  const built = Result.getOrThrow(buildCrossMarketOpeningRequest(dir.request, aligned))
  const plain = Result.getOrThrow(buildOpeningAdmissionRequest(dir.request))
  expect(built.requestHash).not.toBe(plain.requestHash)
  expect(built.request.state.overnightTransmission).toEqual({
    posture: 'ALIGNED',
    signalStrength: 'STRONG',
    peerCoverage: 'COMPLETE',
  })
  expect(
    Result.isFailure(
      buildCrossMarketOpeningRequest(
        dir.request,
        makeOvernight({
          status: OvernightCrossMarketStatus.CausalityViolationFutureForeignClose,
          unobservableReason: 'foreign_close_after_us_regular_open',
        }),
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      buildCrossMarketOpeningRequest(dir.request, makeOvernight({ status: OvernightCrossMarketStatus.InvalidInput })),
    ),
  ).toBe(true)
  expect(Result.isFailure(buildCrossMarketOpeningRequest(leg('NVDA', 'P2_MID_SEMI', 'LONG').request, aligned))).toBe(
    true,
  )
})

test('cross-market opening admission strictly requires genuine hash-bound Jev evidence', () => {
  const aligned = makeOvernight()
  const hedgeAligned = makeOvernight({
    status: OvernightCrossMarketStatus.Headwind,
    signedTransmissionBpsTrunc: '-150',
    adverseHeadwindBpsFloor: '150',
    shadowMultiplierBps: 6_667,
  })
  const legs = [
    { ...dir, overnight: aligned },
    { ...hedge, overnight: hedgeAligned },
  ]
  const old = [receipt(dir), receipt(hedge)]
  expect(evaluateCrossMarketOpeningAdmission(legs, old)).toMatchObject({
    mode: 'shadow',
    grantsLiveCapitalAuthority: false,
    requiresGenuineJevEvidence: true,
    policyHash: crossMarketOpeningPolicyHash,
    status: 'UNKNOWN',
    symbols: [],
  })
  const dirOk = crossMarketReceipt(dir, aligned, 0.8)
  const hedgeOk = crossMarketReceipt(hedge, hedgeAligned, 0.65, { excursion: 0.1 })
  // Missing one receipt fails closed (Jev cannot be bypassed)
  expect(evaluateCrossMarketOpeningAdmission(legs, [dirOk])).toMatchObject({ status: 'UNKNOWN', symbols: [] })
  // Duplicate receipt fails closed
  expect(evaluateCrossMarketOpeningAdmission(legs, [dirOk, dirOk, hedgeOk])).toMatchObject({
    status: 'UNKNOWN',
    symbols: [],
  })
  // Valid receipts admit both legs in shadow mode
  expect(evaluateCrossMarketOpeningAdmission(legs, [dirOk, hedgeOk])).toMatchObject({
    mode: 'shadow',
    grantsLiveCapitalAuthority: false,
    requiresGenuineJevEvidence: true,
    status: 'OBSERVED',
    symbols: ['NVDA', 'AAPL'],
  })
  // Active Jev denial on aligned directional leg rejects the basket
  const dirDenied = crossMarketReceipt(dir, aligned, 0.2)
  expect(evaluateCrossMarketOpeningAdmission(legs, [dirDenied, hedgeOk])).toMatchObject({
    status: 'OBSERVED',
    symbols: [],
  })
  expect(evaluateCrossMarketOpeningAdmission(legs, [dirDenied, hedgeOk]).decisions[0]?.reason).toBe(
    'OVERNIGHT_TRANSMISSION_REJECTED_BY_JEV',
  )
})

test('under overnight headwind Jev must confirm overcoming the headwind; holidays rely on Jev chart evidence', () => {
  const dirHeadwind = makeOvernight({
    status: OvernightCrossMarketStatus.Headwind,
    signedTransmissionBpsTrunc: '-160',
    adverseHeadwindBpsFloor: '160',
    shadowMultiplierBps: 6_334,
  })
  const hedgeAligned = makeOvernight({
    status: OvernightCrossMarketStatus.Aligned,
    signedTransmissionBpsTrunc: '160',
  })
  const legs = [
    { ...dir, overnight: dirHeadwind },
    { ...hedge, overnight: hedgeAligned },
  ]
  const hedgeOk = crossMarketReceipt(hedge, hedgeAligned, 0.8, { excursion: 0.1 })
  // Strong chart opening (0.85) alone is insufficient if Jev gives only 0.55 on overcoming headwind
  const dirWeak = crossMarketReceipt(dir, dirHeadwind, 0.55, { catalyst: 0.85 })
  const rejected = evaluateCrossMarketOpeningAdmission(legs, [dirWeak, hedgeOk])
  expect(rejected).toMatchObject({ status: 'OBSERVED', symbols: [] })
  expect(rejected.decisions[0]?.reason).toBe('OVERNIGHT_HEADWIND_UNCONFIRMED_BY_JEV')
  // When Jev genuinely confirms >= 0.70, directional leg passes
  const dirStrong = crossMarketReceipt(dir, dirHeadwind, 0.8, { catalyst: 0.85 })
  expect(evaluateCrossMarketOpeningAdmission(legs, [dirStrong, hedgeOk])).toMatchObject({
    status: 'OBSERVED',
    symbols: ['NVDA', 'AAPL'],
  })
  // Unobservable foreign holiday relies strictly on Jev's chart judgment (no fake penalty/boost)
  const holiday = makeOvernight({
    status: OvernightCrossMarketStatus.UnobservableForeignHoliday,
    observedPeerCount: 1,
    meanIdiosyncraticReturnBpsTrunc: null,
    signedTransmissionBpsTrunc: null,
    adverseHeadwindBpsFloor: null,
    unobservableReason: 'insufficient_fresh_foreign_peers',
  })
  const hLegs = [
    { ...dir, overnight: holiday },
    { ...hedge, overnight: holiday },
  ]
  expect(
    evaluateCrossMarketOpeningAdmission(hLegs, [
      crossMarketReceipt(dir, holiday, 0.2),
      crossMarketReceipt(hedge, holiday, 0.2, { excursion: 0.1 }),
    ]),
  ).toMatchObject({ status: 'OBSERVED', symbols: ['NVDA', 'AAPL'] })
})

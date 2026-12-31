import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { makeJevObservation, ownJevObservation } from './observation'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  jevBehaviorHash,
  v60EquityPolicyHash,
} from './protocol'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { compileJevEntry } from './runtime'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  type RawFixtureBar,
  type RawFixtureQuote,
} from './xenon-observed.test-support'
import {
  buildBatchResultForFixture,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  TRIPLE_RISK_FLAGS,
} from './xenon-risk.test-support'
import {
  evaluateObservedP2SubmitEconomics,
  evaluateXenonPlanWithFullBasket,
  xenonEntryOrdersWithFeatures,
} from './xenon-signals'

const MINUTE_MS = 60_000
const LOOKBACK = 30
const staggeredRamp: Readonly<Record<string, number>> = { MSFT: 1, QQQ: -1 }

const setHistoryRangeBps = (
  fixture: ReturnType<typeof makeObservedEntryFixture>,
  symbol: string,
  rangeBps: number,
): ReturnType<typeof makeObservedEntryFixture> => {
  const history = fixture.observation.payload.xenonHistory
  if (history === undefined) return fixture
  const updatedHistory = history.map((day) => ({
    ...day,
    symbols: {
      ...day.symbols,
      [symbol]: { ...day.symbols[symbol]!, rangeBps },
    },
  }))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: fixture.observation.payload.cycleId,
      authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
      portfolio: fixture.portfolio,
      protocol: fixture.protocol,
      snapshot: fixture.snapshot,
      xenonHistory: updatedHistory,
      ...(fixture.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
      ...(fixture.observation.payload.xenonFilledSymbols === undefined
        ? {}
        : { xenonFilledSymbols: fixture.observation.payload.xenonFilledSymbols }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { ...fixture, observation, owned }
}

const makeGraceBarClose = (input: {
  readonly sign: 1 | -1
  readonly origin: number
  readonly minute: number
  readonly originRetBySymbol: Readonly<Record<string, number>>
  readonly graceRetBySymbol?: Readonly<Record<string, number>>
  readonly defaultRetBps?: number
  readonly plateauFromOffset?: number
  readonly rampOffsets?: Readonly<Record<string, number>>
}) => {
  const { sign, origin, minute, originRetBySymbol, graceRetBySymbol = {}, defaultRetBps = 5 } = input
  const startMin = origin - LOOKBACK
  const plateauStart = input.plateauFromOffset === undefined ? undefined : origin - input.plateauFromOffset
  return (symbol: string, t: number): number => {
    const originRet = originRetBySymbol[symbol] ?? defaultRetBps
    if (t <= startMin) return 100
    if (t > origin) {
      const targetRet = t === minute ? (graceRetBySymbol[symbol] ?? originRet) : originRet
      return 100 * (1 + (sign * targetRet) / 10_000)
    }
    if (plateauStart !== undefined && t >= plateauStart) {
      return 100 * (1 + (sign * originRet) / 10_000)
    }
    const endRamp = plateauStart ?? origin
    // Identical ramps and plateaus describe a single exposure. Alternate the other
    // two legs' moves without changing AMD, the endpoints, or any grace close.
    const step = t - startMin
    const offset = (input.rampOffsets ?? staggeredRamp)[symbol] ?? 0
    const frac = Math.min(1, (step + (step % 2) * offset) / Math.max(1, endRamp - startMin))
    return 100 * (1 + (sign * originRet * frac) / 10_000)
  }
}

const makeSpreadQuote = (input: {
  readonly spreadBpsBySymbol?: Readonly<Record<string, number>>
  readonly defaultSpreadBps?: number
  readonly bidSizeBySymbol?: Readonly<Record<string, number>>
  readonly askSizeBySymbol?: Readonly<Record<string, number>>
  readonly midOverrideBySymbol?: Readonly<Record<string, number>>
}) => {
  const defaultSpread = input.defaultSpreadBps ?? 2
  return (quote: RawFixtureQuote, defaultClose: number): RawFixtureQuote => {
    const mid = input.midOverrideBySymbol?.[quote.symbol] ?? defaultClose
    const spreadBps = input.spreadBpsBySymbol?.[quote.symbol] ?? defaultSpread
    const half = (mid * spreadBps) / 20_000
    return {
      ...quote,
      bidPrice: mid - half,
      askPrice: mid + half,
      bidSize: input.bidSizeBySymbol?.[quote.symbol] ?? 500,
      askSize: input.askSizeBySymbol?.[quote.symbol] ?? 700,
    }
  }
}

const makeTargetForOrigin = async (
  side: 'LONG' | 'SHORT',
  minute: number,
  originRetBySymbol: Readonly<Record<string, number>>,
  spreadBpsBySymbol: Readonly<Record<string, number>>,
  featureFlags: BaynFeatureFlags,
  options?: {
    readonly rangeBpsBySymbol?: Readonly<Record<string, number>>
    readonly targetSymbol?: string
    readonly plateauFromOffset?: number
  },
) => {
  const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
  const origin = minute - (minute % 15)
  const closeAt = makeGraceBarClose({
    sign,
    origin,
    minute,
    originRetBySymbol,
    ...(options?.plateauFromOffset === undefined ? {} : { plateauFromOffset: options.plateauFromOffset }),
  })
  let fixture = makeObservedEntryFixture({
    minute,
    closeAtMinute: closeAt,
    transformQuote: makeSpreadQuote({ spreadBpsBySymbol }),
    tradePrice: (sym) => closeAt(sym, origin),
  })
  for (const [sym, rangeBps] of Object.entries(options?.rangeBpsBySymbol ?? {})) {
    fixture = setHistoryRangeBps(fixture, sym, rangeBps)
  }
  const targetSymbol = options?.targetSymbol
  const batch = await buildBatchResultForFixture(fixture, featureFlags, {
    responseFor: (sym, req) =>
      makeV59Response(
        req,
        targetSymbol === undefined || sym === targetSymbol
          ? {
              catalyst: 0.96,
              excursion: 0.95,
              exhaustionChase: 0.03,
              adverseReversal: 0.03,
              brokenTape: 0.02,
              scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
            }
          : {
              catalyst: 0.76,
              excursion: 0.75,
              exhaustionChase: 0.12,
              adverseReversal: 0.1,
              brokenTape: 0.08,
              scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
            },
      ),
  })
  const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags }))
  return { fixture, batch, target, origin, closeAt }
}

const withReplacedBar = (
  snapshot: ReturnType<typeof makeObservedEntryFixture>['snapshot'],
  symbol: string,
  minute: number,
  openMs: number,
  mutate: (bar: (typeof snapshot.bars)[number]) => (typeof snapshot.bars)[number],
) => {
  const eventAt = new Date(openMs + minute * MINUTE_MS).toISOString()
  return {
    ...snapshot,
    bars: snapshot.bars.map((bar) => (bar.symbol === symbol && bar.eventAt === eventAt ? mutate(bar) : bar)),
  }
}

const buildPricingSnapshot = (
  fixture: ReturnType<typeof makeObservedEntryFixture>,
  symbol: string,
  price: number,
  spreadBps: number,
) => {
  const half = (price * spreadBps) / 20_000
  const baseQuote = fixture.snapshot.latestQuotes[symbol]!
  return {
    ...fixture.snapshot,
    latestQuotes: {
      ...fixture.snapshot.latestQuotes,
      [symbol]: { ...baseQuote, bidPrice: price - half, askPrice: price + half, bidSize: 800, askSize: 800 },
    },
    trades: fixture.snapshot.trades.map((trade) => (trade.symbol === symbol ? { ...trade, price } : trade)),
  }
}

describe('V60 observed P2 rolling grace economics', () => {
  for (const [label, featureFlags] of [
    ['1x', OBSERVED_ON_FLAGS],
    ['3x', OBSERVED_TRIPLE_RISK_FLAGS],
  ] as const) {
    test.each([
      { side: 'LONG' as const, minute: 61 },
      { side: 'LONG' as const, minute: 62 },
      { side: 'SHORT' as const, minute: 61 },
      { side: 'SHORT' as const, minute: 62 },
    ])(
      `drops deteriorated positive-gross / sub-10bp-net $side leg at minute $minute without synthetic substitution (${label})`,
      async ({ side, minute }) => {
        const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
        const origin = minute - (minute % 15)
        // AMD starts at +22bp gross with 4bp spread (14bp net, costSurvival=14/22=0.636)
        // and fades to +14bp gross (6bp net < 10bp, adverse drift 8bp <= 10bp cap) during grace.
        // NVDA (same cluster) stays at +16bp gross with 3bp spread (10bp net, costSurvival=10/16=0.625),
        // so AMD strictly leads at origin and NVDA is only picked if code erroneously re-ranks on grace.
        const originRet = { QQQ: 35, AMD: 22, MSFT: 40, NVDA: 16 }
        const graceRet = { AMD: 14 }
        const spreadBps = { AMD: 4, NVDA: 3 }
        const closeAt = makeGraceBarClose({
          sign,
          origin,
          minute,
          originRetBySymbol: originRet,
          graceRetBySymbol: graceRet,
          plateauFromOffset: 8,
        })
        const quoteMidOverride = { AMD: closeAt('AMD', minute) }
        const fixture = makeObservedEntryFixture({
          minute,
          closeAtMinute: closeAt,
          transformQuote: makeSpreadQuote({ spreadBpsBySymbol: spreadBps, midOverrideBySymbol: quoteMidOverride }),
          tradePrice: (sym) => quoteMidOverride[sym as keyof typeof quoteMidOverride] ?? closeAt(sym, origin),
        })

        // Origin minute alone admits AMD (positive control).
        const originFixture = makeObservedEntryFixture({
          minute: origin,
          closeAtMinute: makeGraceBarClose({
            sign,
            origin,
            minute: origin,
            originRetBySymbol: originRet,
            plateauFromOffset: 8,
          }),
          transformQuote: makeSpreadQuote({ spreadBpsBySymbol: spreadBps }),
          tradePrice: (sym) => closeAt(sym, origin),
        })
        const originPlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(originFixture.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        expect(originPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toContain('AMD')

        // At grace minute, AMD is dropped before Jev AND NVDA is NOT substituted in its place.
        const gracePlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const graceSymbols = gracePlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)
        expect(graceSymbols).not.toContain('AMD')
        expect(graceSymbols).not.toContain('NVDA')
        expect(graceSymbols).toEqual(['MSFT', 'QQQ'])

        const batch = prepareObservedBatchRequests(fixture, { featureFlags })
        expect(batch.requestedSymbols).toEqual(['MSFT', 'QQQ'])
        expect(batch.requestedSymbols).not.toContain('AMD')
        expect(batch.requestedSymbols).not.toContain('NVDA')

        // Matching handoff gate also rejects an AMD target against the deteriorated grace snapshot.
        const { target } = await makeTargetForOrigin(side, minute, originRet, spreadBps, featureFlags, {
          targetSymbol: 'AMD',
          plateauFromOffset: 8,
        })
        expect(target.selectedSymbols).toEqual(['AMD'])
        expect(rollingEntryRejection(target, fixture.snapshot)).toBeDefined()
        expect(rollingEntryRejection(target, fixture.snapshot)).toContain('10bp')
      },
    )
  }

  test.each(['LONG', 'SHORT'] as const)(
    'rejects a positive-gross %s leg whose 2x spread turns net signal negative during grace',
    async (side) => {
      const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
      const minute = 61
      const origin = 60
      // Origin +31bp gross with 10bp spread -> +11bp net (>= 10bp, volNorm ~0.061).
      // Grace +15bp gross with 10bp spread -> -5bp net (< 0bp). Quote sits at +21.5bp
      // so drift vs grace bar is +6.5bp (favorable, <= 35bp) and drift vs origin bar is -9.5bp (>= -10bp).
      const originRet = { QQQ: 35, AMD: 31, MSFT: 45 }
      const graceRet = { AMD: 15 }
      const spreadBps = { AMD: 10 }
      const closeAt = makeGraceBarClose({
        sign,
        origin,
        minute,
        originRetBySymbol: originRet,
        graceRetBySymbol: graceRet,
        plateauFromOffset: 8,
      })
      const amdQuoteMid = 100 * (1 + (sign * 21.5) / 10_000)
      const fixture = makeObservedEntryFixture({
        minute,
        closeAtMinute: closeAt,
        transformQuote: makeSpreadQuote({
          spreadBpsBySymbol: spreadBps,
          midOverrideBySymbol: { AMD: amdQuoteMid },
        }),
        tradePrice: (sym) => (sym === 'AMD' ? amdQuoteMid : closeAt(sym, origin)),
      })

      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['MSFT', 'QQQ'])

      const { target } = await makeTargetForOrigin(side, minute, originRet, spreadBps, OBSERVED_ON_FLAGS, {
        targetSymbol: 'AMD',
        plateauFromOffset: 8,
      })
      expect(target.selectedSymbols).toEqual(['AMD'])
      const rejection = rollingEntryRejection(target, fixture.snapshot)
      expect(rejection).toBeDefined()
      expect(rejection).toContain('net')
    },
  )

  test('rejects vol-normalized net signal falling below 0.05 even when net return stays above 10bp', async () => {
    const minute = 61
    const origin = 60
    // High-ATR symbol (300bp) needs >= 15bp net to meet minVolNormNetSignal = 0.05.
    // Origin: +22bp gross, 2bp spread -> 18bp net, volNorm = 0.06 >= 0.05 (admitted).
    // Grace: +16bp gross, 2bp spread -> 12bp net (>= 10bp), but volNorm = 0.04 < 0.05 (rejected).
    const originRet = { QQQ: 35, AMD: 22, MSFT: 40 }
    const graceRet = { AMD: 16 }
    const spreadBps = { AMD: 2 }
    const closeAt = makeGraceBarClose({
      sign: 1,
      origin,
      minute,
      originRetBySymbol: originRet,
      graceRetBySymbol: graceRet,
      plateauFromOffset: 8,
    })
    const fixture = setHistoryRangeBps(
      makeObservedEntryFixture({
        minute,
        closeAtMinute: closeAt,
        transformQuote: makeSpreadQuote({
          spreadBpsBySymbol: spreadBps,
          midOverrideBySymbol: { AMD: closeAt('AMD', minute) },
        }),
        tradePrice: (sym) => (sym === 'AMD' ? closeAt('AMD', minute) : closeAt(sym, origin)),
      }),
      'AMD',
      300,
    )

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['MSFT', 'QQQ'])

    const { target } = await makeTargetForOrigin('LONG', minute, originRet, spreadBps, OBSERVED_ON_FLAGS, {
      rangeBpsBySymbol: { AMD: 300 },
      targetSymbol: 'AMD',
      plateauFromOffset: 8,
    })
    expect(target.selectedSymbols).toEqual(['AMD'])
    expect(rollingEntryRejection(target, fixture.snapshot)).toContain('volatility')
  })

  test('rejects recent 5m reversal and adverse window VWAP break on grace bar', async () => {
    const minute = 61
    const origin = 60
    const openMs = Date.parse('2026-09-04T13:30:00.000Z')
    const originRet = { QQQ: 35, AMD: 25, MSFT: 40 }
    const spreadBps = { AMD: 2 }
    // Sharp recent reversal: plateau at +25bp through bar 56, grace bar pulls back to +16bp (-9bp < -8bp limit).
    // Net return is still +12bp >= 10bp and volNorm is 12/180 = 0.067 >= 0.05!
    const reversalClose = makeGraceBarClose({
      sign: 1,
      origin,
      minute,
      originRetBySymbol: originRet,
      graceRetBySymbol: { AMD: 16 },
      plateauFromOffset: 8,
    })
    const reversalFixture = makeObservedEntryFixture({
      minute,
      closeAtMinute: reversalClose,
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        midOverrideBySymbol: { AMD: reversalClose('AMD', minute) },
      }),
      tradePrice: (sym) => (sym === 'AMD' ? reversalClose('AMD', minute) : reversalClose(sym, origin)),
    })
    const reversalPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(reversalFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(reversalPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['MSFT', 'QQQ'])

    const { target } = await makeTargetForOrigin('LONG', minute, originRet, spreadBps, OBSERVED_ON_FLAGS, {
      targetSymbol: 'AMD',
      plateauFromOffset: 8,
    })
    expect(target.selectedSymbols).toEqual(['AMD'])
    expect(rollingEntryRejection(target, reversalFixture.snapshot)).toContain('reversal')

    // Adverse VWAP break: bar 61 close = 100.18 (+18bp, net +14bp), window VWAP lifted to 100.25 (-7bp < -5bp limit).
    const vwapClose = makeGraceBarClose({
      sign: 1,
      origin,
      minute,
      originRetBySymbol: originRet,
      graceRetBySymbol: { AMD: 18 },
      plateauFromOffset: 8,
    })
    const vwapFixture = makeObservedEntryFixture({
      minute,
      closeAtMinute: vwapClose,
      transformBar: (bar: RawFixtureBar, t: number): RawFixtureBar => {
        const close = vwapClose(bar.symbol, t)
        const vwap = bar.symbol === 'AMD' && t >= 31 && t <= minute ? 100.25 : close
        return {
          ...bar,
          open: close * 0.9999,
          high: Math.max(close, vwap) + 0.05,
          low: Math.min(close, vwap) - 0.05,
          close,
          volume: 2_000,
          vwap,
        }
      },
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        midOverrideBySymbol: { AMD: vwapClose('AMD', minute) },
      }),
      tradePrice: (sym) => (sym === 'AMD' ? vwapClose('AMD', minute) : vwapClose(sym, origin)),
    })
    // Confirm origin bar close vs vwap still passes at 100.25 (0bp offset) while grace bar fails (-7bp offset).
    expect(rollingEntryRejection(target, vwapFixture.snapshot)).toContain('VWAP')
    const baseSnapshot = vwapFixture.snapshot
    const cleanVwap = {
      ...baseSnapshot,
      bars: baseSnapshot.bars.map((bar) =>
        bar.symbol === 'AMD' && Date.parse(bar.eventAt) >= openMs + 31 * MINUTE_MS
          ? { ...bar, vwap: bar.close, high: bar.close + 0.05, low: bar.close - 0.05 }
          : bar,
      ),
    }
    expect(rollingEntryRejection(target, cleanVwap)).toBeUndefined()
  })

  test('fails closed at rollingEntryRejection on degraded quote, missing/stale/excluded quote, and invalid grace bars', async () => {
    const minute = 61
    const originRet = { QQQ: 35, AMD: 30, MSFT: 40 }
    const spreadBps = { AMD: 2 }
    const { fixture, target, closeAt } = await makeTargetForOrigin(
      'LONG',
      minute,
      originRet,
      spreadBps,
      OBSERVED_ON_FLAGS,
      { targetSymbol: 'AMD' },
    )
    const openMs = Date.parse(fixture.snapshot.manifest.rangeStartAt)
    expect(target.selectedSymbols).toEqual(['AMD'])
    expect(rollingEntryRejection(target, fixture.snapshot)).toBeUndefined()

    const amdQuote = fixture.snapshot.latestQuotes['AMD']!
    const amdClose = closeAt('AMD', minute)
    const withQuote = (nextQuote: typeof amdQuote | undefined) => ({
      ...fixture.snapshot,
      latestQuotes:
        nextQuote === undefined
          ? Object.fromEntries(Object.entries(fixture.snapshot.latestQuotes).filter(([sym]) => sym !== 'AMD'))
          : { ...fixture.snapshot.latestQuotes, AMD: nextQuote },
    })

    // Spread > 25bp
    expect(
      rollingEntryRejection(target, withQuote({ ...amdQuote, bidPrice: amdClose - 0.14, askPrice: amdClose + 0.14 })),
    ).toContain('spread')
    // Thin execution-side TOB (< $5,000)
    expect(rollingEntryRejection(target, withQuote({ ...amdQuote, askSize: 40 }))).toContain('liquidity')
    // Quote-to-bar drift > 35bp
    expect(
      rollingEntryRejection(target, withQuote({ ...amdQuote, bidPrice: amdClose + 0.39, askPrice: amdClose + 0.41 })),
    ).toContain('drift')
    // Adverse quote drift < -10bp
    expect(
      rollingEntryRejection(target, withQuote({ ...amdQuote, bidPrice: amdClose - 0.13, askPrice: amdClose - 0.11 })),
    ).toContain('drift')
    // Missing quote
    expect(rollingEntryRejection(target, withQuote(undefined))).toContain('quote')
    // Stale quote beyond maximumQuoteAgeMs
    const staleEventAt = new Date(openMs + minute * MINUTE_MS - 120_000).toISOString()
    expect(
      rollingEntryRejection(target, withQuote({ ...amdQuote, eventAt: staleEventAt, ingestedAt: staleEventAt })),
    ).toContain('quote')
    // Excluded symbol
    expect(
      rollingEntryRejection(target, {
        ...fixture.snapshot,
        manifest: {
          ...fixture.snapshot.manifest,
          candidateExclusions: [{ symbol: 'AMD', reason: 'freshness', message: 'excluded' }],
        },
      }),
    ).toContain('quote')
    // Non-final grace bar
    expect(
      rollingEntryRejection(
        target,
        withReplacedBar(fixture.snapshot, 'AMD', minute, openMs, (bar) => ({ ...bar, final: false })),
      ),
    ).toContain('lacks completed')
    // Future-ingested grace bar
    const futureIngestedAt = new Date(Date.parse(fixture.snapshot.manifest.observedAt) + 5_000).toISOString()
    expect(
      rollingEntryRejection(
        target,
        withReplacedBar(fixture.snapshot, 'AMD', minute, openMs, (bar) => ({ ...bar, ingestedAt: futureIngestedAt })),
      ),
    ).toContain('lacks completed')
    // Duplicate grace bar
    const dupBar = fixture.snapshot.bars.find(
      (bar) => bar.symbol === 'AMD' && bar.eventAt === new Date(openMs + minute * MINUTE_MS).toISOString(),
    )!
    expect(rollingEntryRejection(target, { ...fixture.snapshot, bars: [...fixture.snapshot.bars, dupBar] })).toContain(
      'duplicate',
    )
  })

  for (const [label, featureFlags] of [
    ['1x', OBSERVED_ON_FLAGS],
    ['3x', OBSERVED_TRIPLE_RISK_FLAGS],
  ] as const) {
    test.each(['LONG', 'SHORT'] as const)(
      `keeps filled leg pinned, drops deteriorated %s leg, and replays/compiles surviving delayed leg (${label})`,
      async (side) => {
        const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
        const minute = 62
        const origin = 60
        const originRet = { QQQ: 35, AMD: 22, MSFT: 45, NVDA: 16 }
        const graceRet = { AMD: 14 }
        const spreadBps = { AMD: 4, NVDA: 3, MSFT: 2, QQQ: 2 }
        const ramp = {
          sign,
          origin,
          minute,
          originRetBySymbol: originRet,
          graceRetBySymbol: graceRet,
          plateauFromOffset: 8,
        } as const
        const closeAt = makeGraceBarClose(ramp)
        const amdGraceMid = closeAt('AMD', minute)
        const inputs = {
          minute,
          transformQuote: makeSpreadQuote({
            spreadBpsBySymbol: spreadBps,
            midOverrideBySymbol: { AMD: amdGraceMid },
          }),
          tradePrice: (sym: string) => (sym === 'AMD' ? amdGraceMid : closeAt(sym, origin)),
          xenonFilledSymbols: ['MSFT'],
          heldPosition: { symbol: 'MSFT', side },
        }
        const fixture = makeObservedEntryFixture({ ...inputs, closeAtMinute: closeAt })
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        expect(plan.fullOriginatingOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual([
          'MSFT',
          'QQQ',
          'AMD',
        ])
        expect(plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['QQQ'])

        const batch = await buildBatchResultForFixture(fixture, featureFlags)
        expect(batch.calledSymbols).toEqual(['QQQ'])
        const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags }))
        expect(target.selectedSymbols).toEqual(['QQQ'])
        expect(rollingEntryRejection(target, fixture.snapshot)).toBeUndefined()

        const cold = JSON.parse(JSON.stringify(target))
        expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(cold))).toBe(true)
        const pricing = buildPricingSnapshot(fixture, 'QQQ', closeAt('QQQ', origin), 2)
        const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
        expect(compiled.decision.selectedSymbols).toEqual(['QQQ'])
        expect(BigInt(target.exitPolicy.plans['QQQ']!.maximumQuantityAtoms)).toBeGreaterThanOrEqual(quantityScale)

        const shared = makeObservedEntryFixture({
          ...inputs,
          closeAtMinute: makeGraceBarClose({ ...ramp, rampOffsets: {} }),
        })
        const duplicate = await buildBatchResultForFixture(shared, featureFlags)
        expect(duplicate.calledSymbols).toEqual(['QQQ'])
        const blocked = Result.getOrThrow(decideJevEntry(duplicate.evidence, { featureFlags }))
        expect(blocked.selectedSymbols).toEqual([])
        expect(blocked.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
      },
    )
  }

  test('preserves full successful delayed basket when all pending legs stay confirmed at minute+1 and minute+2', async () => {
    for (const minute of [61, 62] as const) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
        const origin = 60
        const originRet = { QQQ: 35, AMD: 45, MSFT: 40 }
        const closeAt = makeGraceBarClose({ sign, origin, minute, originRetBySymbol: originRet })
        const fixture = makeObservedEntryFixture({
          minute,
          closeAtMinute: closeAt,
          transformQuote: makeSpreadQuote({ defaultSpreadBps: 2 }),
          tradePrice: (sym) => closeAt(sym, origin),
        })
        const batch = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
        expect(batch.requestedSymbols).toEqual(['AMD', 'MSFT', 'QQQ'])
        const contexts = Result.getOrThrow(
          xenonEntryOrdersWithFeatures(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
        )
        expect(contexts.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])
      }
    }
  })

  test('preserves legacy 3bp gross rule when xenonObservedRanking is OFF or on V59', async () => {
    const minute = 61
    const origin = 60
    // AMD at +14bp gross with 4bp spread (~6bp net): rejected under observed ranking,
    // still accepted under legacy 3bp gross rule when observed ranking is inactive.
    const originRet = { QQQ: 35, AMD: 22, MSFT: 40 }
    const graceRet = { AMD: 14 }
    const spreadBps = { AMD: 4 }
    const closeAt = makeGraceBarClose({
      sign: 1,
      origin,
      minute,
      originRetBySymbol: originRet,
      graceRetBySymbol: graceRet,
      plateauFromOffset: 8,
    })
    const fixture = makeObservedEntryFixture({
      minute,
      closeAtMinute: closeAt,
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        midOverrideBySymbol: { AMD: closeAt('AMD', minute) },
      }),
      tradePrice: (sym) => (sym === 'AMD' ? closeAt('AMD', minute) : closeAt(sym, origin)),
    })

    for (const offFlags of [undefined, defaultBaynFeatureFlags, OBSERVED_OFF_FLAGS, TRIPLE_RISK_FLAGS] as const) {
      const originTargetFixture = await makeTargetForOrigin(
        'LONG',
        minute,
        originRet,
        spreadBps,
        offFlags ?? defaultBaynFeatureFlags,
        { targetSymbol: 'NVDA' },
      )
      const symbol = originTargetFixture.target.selectedSymbols[0]
      if (symbol === undefined) continue
      const openMs = Date.parse(fixture.snapshot.manifest.rangeStartAt)
      const fadedSnapshot = withReplacedBar(fixture.snapshot, symbol, minute, openMs, (bar) => ({
        ...bar,
        close: 100.06,
      }))
      // Under legacy 3bp rule, 6bp gross passes even with 4bp spread (-2bp net).
      expect(rollingEntryRejection(originTargetFixture.target, fadedSnapshot)).toBeUndefined()
    }

    const v59Fixture = makeObservedEntryFixture({
      minute,
      protocolDocument: candidateJevProtocolV59Document,
      closeAtMinute: closeAt,
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        midOverrideBySymbol: { AMD: closeAt('AMD', minute) },
      }),
      tradePrice: (sym) => (sym === 'AMD' ? closeAt('AMD', minute) : closeAt(sym, origin)),
    })
    const v59Off = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_OFF_FLAGS }),
    )
    const v59On = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(v59On).toEqual(v59Off)
    expect(candidateJevProtocolV60Document.schemaVersion).toBe('bayn.jev.protocol.v60')
  })

  test('breaks Jev compositeQualityMicros ties in favor of tighter cost-adjusted ETF and preserves strict Jev ordering', async () => {
    const minute = 180
    const origin = 180
    const originRet = { QQQ: 50, AMD: 58, MSFT: 40 }
    const spreadBps = { QQQ: 1, AMD: 20, MSFT: 12 }
    const closeAt = makeGraceBarClose({ sign: 1, origin, minute, originRetBySymbol: originRet })
    const fixture = makeObservedEntryFixture({
      minute,
      closeAtMinute: closeAt,
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        bidSizeBySymbol: { QQQ: 1_500 },
        askSizeBySymbol: { QQQ: 1_500 },
      }),
      tradePrice: (sym) => closeAt(sym, origin),
    })

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['QQQ', 'AMD', 'MSFT'])

    // Tied Jev quality across all three admitted candidates selects the cost-adjusted leader (QQQ) first.
    const tiedBatch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_sym, req) =>
        makeV59Response(req, {
          catalyst: 0.86,
          excursion: 0.85,
          exhaustionChase: 0.06,
          adverseReversal: 0.06,
          brokenTape: 0.04,
          scoreProbs: { '0': 0.01, '1': 0.02, '2': 0.1, '3': 0.45, '4': 0.42 },
        }),
    })
    const tiedTarget = Result.getOrThrow(decideJevEntry(tiedBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(tiedTarget.selectedSymbols).toEqual(['QQQ'])

    const coldTied = Result.getOrThrow(
      Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(tiedTarget))),
    )
    const compiledTied = Result.getOrThrow(
      compileJevEntry(coldTied, fixture.snapshot, buildPricingSnapshot(fixture, 'QQQ', closeAt('QQQ', origin), 1), {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(compiledTied.decision.selectedSymbols).toEqual(['QQQ'])

    // Strict higher Jev quality on a core leg (AMD) still overrides cost-adjusted tie order.
    const corePreferredBatch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (sym, req) =>
        makeV59Response(
          req,
          sym === 'AMD'
            ? {
                catalyst: 0.96,
                excursion: 0.95,
                exhaustionChase: 0.03,
                adverseReversal: 0.03,
                brokenTape: 0.02,
                scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
              }
            : {
                catalyst: 0.76,
                excursion: 0.75,
                exhaustionChase: 0.12,
                adverseReversal: 0.1,
                brokenTape: 0.08,
                scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
              },
        ),
    })
    const corePreferredTarget = Result.getOrThrow(
      decideJevEntry(corePreferredBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(corePreferredTarget.selectedSymbols).toEqual(['AMD'])
  })

  test('enforces horizon-scaled floors at late truncated-hold P2 minute 300 while preserving strong breakouts and policy hashes', async () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(jevBehaviorHash).toBe('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67')

    const minute = 300
    const origin = 300
    // At m=300 on a 390m regular session, remaining hold = 29m (scale = sqrt(29/149) ~= 0.4412, req >= ~22.67bp net).
    const originRet = { QQQ: 39, AMD: 20, MSFT: 40 }
    const spreadBps = { QQQ: 2, AMD: 2, MSFT: 2 }
    const closeAt = makeGraceBarClose({ sign: 1, origin, minute, originRetBySymbol: originRet })
    const fixture = makeObservedEntryFixture({
      minute,
      closeAtMinute: closeAt,
      transformQuote: makeSpreadQuote({ spreadBpsBySymbol: spreadBps }),
      tradePrice: (sym) => closeAt(sym, origin),
    })

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const symbols = plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)
    expect(symbols).toContain('MSFT')
    expect(symbols).toContain('QQQ')
    expect(symbols).not.toContain('AMD')

    // Strong late breakout completes decideJevEntry -> cold replay -> compileJevEntry.
    const strongBatch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (sym, req) =>
        makeV59Response(
          req,
          sym === 'MSFT'
            ? {
                catalyst: 0.96,
                excursion: 0.95,
                exhaustionChase: 0.03,
                adverseReversal: 0.03,
                brokenTape: 0.02,
                scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
              }
            : {
                catalyst: 0.76,
                excursion: 0.75,
                exhaustionChase: 0.12,
                adverseReversal: 0.1,
                brokenTape: 0.08,
                scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
              },
        ),
    })
    const strongTarget = Result.getOrThrow(decideJevEntry(strongBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(strongTarget.selectedSymbols).toEqual(['MSFT'])

    const coldStrong = Result.getOrThrow(
      Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(strongTarget))),
    )
    const compiledStrong = Result.getOrThrow(
      compileJevEntry(coldStrong, fixture.snapshot, buildPricingSnapshot(fixture, 'MSFT', closeAt('MSFT', origin), 2), {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(compiledStrong.decision.selectedSymbols).toEqual(['MSFT'])

    // Direct submit-economics check rejects weak AMD at m=300 and admits strong MSFT at m=300.
    const amdPricing = buildPricingSnapshot(fixture, 'AMD', closeAt('AMD', origin), 2)
    expect(
      evaluateObservedP2SubmitEconomics({
        symbol: 'AMD',
        side: 'LONG',
        protocol: fixture.protocol,
        decisionManifest: fixture.snapshot.manifest,
        decisionBars: fixture.snapshot.bars,
        pricingManifest: amdPricing.manifest,
        pricingQuote: amdPricing.latestQuotes['AMD'],
        ...(fixture.observation.payload.xenonHistory === undefined
          ? {}
          : { xenonHistory: fixture.observation.payload.xenonHistory }),
      }),
    ).toMatchObject({ admitted: false, category: 'ineligible', kind: 'NET_RETURN_BELOW_MIN' })

    const msftPricing = buildPricingSnapshot(fixture, 'MSFT', closeAt('MSFT', origin), 2)
    expect(
      evaluateObservedP2SubmitEconomics({
        symbol: 'MSFT',
        side: 'LONG',
        protocol: fixture.protocol,
        decisionManifest: fixture.snapshot.manifest,
        decisionBars: fixture.snapshot.bars,
        pricingManifest: msftPricing.manifest,
        pricingQuote: msftPricing.latestQuotes['MSFT'],
        ...(fixture.observation.payload.xenonHistory === undefined
          ? {}
          : { xenonHistory: fixture.observation.payload.xenonHistory }),
      }),
    ).toEqual({ admitted: true })

    // Grace continuation at m=301 rejects faded weak AMD (20*sqrt(28/149)-4 = 4.67bp < 10bp required for 28m hold).
    const graceCloseAt = makeGraceBarClose({
      sign: 1,
      origin: 300,
      minute: 301,
      originRetBySymbol: { QQQ: 39, AMD: 35, MSFT: 40 },
      graceRetBySymbol: { AMD: 20 },
      plateauFromOffset: 8,
    })
    const graceFixture = makeObservedEntryFixture({
      minute: 301,
      closeAtMinute: graceCloseAt,
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        midOverrideBySymbol: { AMD: graceCloseAt('AMD', 301) },
      }),
      tradePrice: (sym) => (sym === 'AMD' ? graceCloseAt('AMD', 301) : graceCloseAt(sym, 300)),
    })
    const { target: lateGraceTarget } = await makeTargetForOrigin(
      'LONG',
      301,
      { QQQ: 39, AMD: 35, MSFT: 40 },
      spreadBps,
      OBSERVED_ON_FLAGS,
      { targetSymbol: 'AMD', plateauFromOffset: 8 },
    )
    expect(lateGraceTarget.selectedSymbols).toEqual(['AMD'])
    expect(rollingEntryRejection(lateGraceTarget, graceFixture.snapshot)).toContain('net')
  }, 20_000)

  test('enforces fixed round-trip spread cost across selection, grace, submit, and compile at m=285 for LONG and SHORT', async () => {
    // At m=285 on a 390m session, remainingHold = 329 - 285 = 44m (scale = sqrt(44/149) ~= 0.5434).
    // 60bp gross with 20bp spread (40bp fixed RT): 60*sqrt(44/149) - 40 = -7.395bp < 10bp (REJECT).
    // 95bp gross with 20bp spread (40bp fixed RT): 95*sqrt(44/149) - 40 = +11.625bp >= 10bp (ADMIT).
    for (const side of ['LONG', 'SHORT'] as const) {
      const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
      const origin = 285
      const originRet = { QQQ: 95, IWM: 95, AMD: 60, MSFT: 95 }
      const spreadBps = { QQQ: 2, IWM: 20, AMD: 20, MSFT: 20 }
      const closeAt = makeGraceBarClose({
        sign,
        origin,
        minute: origin,
        originRetBySymbol: originRet,
        plateauFromOffset: 8,
      })
      const fixture = setHistoryRangeBps(
        makeObservedEntryFixture({
          minute: origin,
          closeAtMinute: closeAt,
          transformQuote: makeSpreadQuote({
            spreadBpsBySymbol: spreadBps,
            bidSizeBySymbol: { QQQ: 500, IWM: 500, AMD: 500, MSFT: 500 },
            askSizeBySymbol: { QQQ: 500, IWM: 500, AMD: 500, MSFT: 500 },
          }),
          tradePrice: (sym) => closeAt(sym, origin),
        }),
        'AMD',
        100,
      )
      const msftFix = setHistoryRangeBps(setHistoryRangeBps(fixture, 'MSFT', 100), 'QQQ', 100)

      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(msftFix.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      )
      const entered = plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)
      expect(entered).toContain('MSFT')
      expect(entered).toContain('QQQ')
      expect(entered).not.toContain('AMD')

      const amdPricing = buildPricingSnapshot(msftFix, 'AMD', closeAt('AMD', origin), 20)
      expect(
        evaluateObservedP2SubmitEconomics({
          symbol: 'AMD',
          side,
          protocol: msftFix.protocol,
          decisionManifest: msftFix.snapshot.manifest,
          decisionBars: msftFix.snapshot.bars,
          pricingManifest: amdPricing.manifest,
          pricingQuote: amdPricing.latestQuotes['AMD'],
          ...(msftFix.observation.payload.xenonHistory === undefined
            ? {}
            : { xenonHistory: msftFix.observation.payload.xenonHistory }),
        }),
      ).toMatchObject({ admitted: false, category: 'ineligible', kind: 'NET_RETURN_BELOW_MIN' })

      const msftPricing = buildPricingSnapshot(msftFix, 'MSFT', closeAt('MSFT', origin), 20)
      expect(
        evaluateObservedP2SubmitEconomics({
          symbol: 'MSFT',
          side,
          protocol: msftFix.protocol,
          decisionManifest: msftFix.snapshot.manifest,
          decisionBars: msftFix.snapshot.bars,
          pricingManifest: msftPricing.manifest,
          pricingQuote: msftPricing.latestQuotes['MSFT'],
          ...(msftFix.observation.payload.xenonHistory === undefined
            ? {}
            : { xenonHistory: msftFix.observation.payload.xenonHistory }),
        }),
      ).toEqual({ admitted: true })

      // Grace continuation at m=286 rejects AMD when it fades from 95bp to 60bp gross with 20bp spread.
      const graceCloseAt = makeGraceBarClose({
        sign,
        origin,
        minute: 286,
        originRetBySymbol: { QQQ: 95, AMD: 95, MSFT: 95 },
        graceRetBySymbol: { AMD: 60 },
        plateauFromOffset: 8,
      })
      const graceFixture = setHistoryRangeBps(
        makeObservedEntryFixture({
          minute: 286,
          closeAtMinute: graceCloseAt,
          transformQuote: makeSpreadQuote({
            spreadBpsBySymbol: spreadBps,
            bidSizeBySymbol: { QQQ: 500, AMD: 500, MSFT: 500 },
            askSizeBySymbol: { QQQ: 500, AMD: 500, MSFT: 500 },
            midOverrideBySymbol: { AMD: graceCloseAt('AMD', 286) },
          }),
          tradePrice: (sym) => (sym === 'AMD' ? graceCloseAt('AMD', 286) : graceCloseAt(sym, origin)),
        }),
        'AMD',
        100,
      )
      const { target: graceTarget } = await makeTargetForOrigin(
        side,
        286,
        { QQQ: 95, AMD: 95, MSFT: 95 },
        spreadBps,
        OBSERVED_ON_FLAGS,
        { rangeBpsBySymbol: { AMD: 100, MSFT: 100, QQQ: 100 }, targetSymbol: 'AMD', plateauFromOffset: 8 },
      )
      expect(graceTarget.selectedSymbols).toEqual(['AMD'])
      expect(rollingEntryRejection(graceTarget, graceFixture.snapshot)).toContain('net')

      // Strong breakout clearing fixed 40bp RT + 10bp net passes decideJevEntry -> cold replay -> compileJevEntry.
      const strongBatch = await buildBatchResultForFixture(msftFix, OBSERVED_ON_FLAGS, {
        responseFor: (sym, req) =>
          makeV59Response(
            req,
            sym === 'MSFT'
              ? {
                  catalyst: 0.96,
                  excursion: 0.95,
                  exhaustionChase: 0.03,
                  adverseReversal: 0.03,
                  brokenTape: 0.02,
                  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
                }
              : {
                  catalyst: 0.76,
                  excursion: 0.75,
                  exhaustionChase: 0.12,
                  adverseReversal: 0.1,
                  brokenTape: 0.08,
                  scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
                },
          ),
      })
      const strongTarget = Result.getOrThrow(decideJevEntry(strongBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(strongTarget.selectedSymbols).toEqual(['MSFT'])
      const coldStrong = Result.getOrThrow(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(strongTarget))),
      )
      const compiledStrong = Result.getOrThrow(
        compileJevEntry(coldStrong, msftFix.snapshot, msftPricing, { featureFlags: OBSERVED_ON_FLAGS }),
      )
      expect(compiledStrong.decision.selectedSymbols).toEqual(['MSFT'])
    }
  }, 60_000)

  test('elects tighter cost-surviving intra-cluster peer before exclusion through decideJevEntry, compile, and replay', async () => {
    const minute = 180
    const origin = 180
    // Within SEMICONDUCTORS, AMD has a higher raw score (72bp gross, 20bp spread -> 32bp net)
    // than NVDA (40bp gross, 1bp spread -> 38bp net), but NVDA has much higher cost-adjusted score.
    const originRet = { QQQ: 35, AMD: 72, NVDA: 40, MSFT: 80 }
    const spreadBps = { QQQ: 1, AMD: 20, NVDA: 1, MSFT: 1 }
    const closeAt = makeGraceBarClose({ sign: 1, origin, minute, originRetBySymbol: originRet })
    let fixture = makeObservedEntryFixture({
      minute,
      closeAtMinute: closeAt,
      transformQuote: makeSpreadQuote({
        spreadBpsBySymbol: spreadBps,
        bidSizeBySymbol: { QQQ: 1_500, AMD: 700, NVDA: 700, MSFT: 700 },
        askSizeBySymbol: { QQQ: 1_500, AMD: 700, NVDA: 700, MSFT: 700 },
      }),
      tradePrice: (sym) => closeAt(sym, origin),
    })
    for (const sym of ['QQQ', 'AMD', 'NVDA', 'MSFT']) {
      fixture = setHistoryRangeBps(fixture, sym, 100)
    }

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const entered = plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)
    expect(entered).toContain('NVDA')
    expect(entered).toContain('MSFT')
    expect(entered).toContain('QQQ')
    expect(entered).not.toContain('AMD')

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_sym, req) =>
        makeV59Response(req, {
          catalyst: 0.86,
          excursion: 0.85,
          exhaustionChase: 0.06,
          adverseReversal: 0.06,
          brokenTape: 0.04,
          scoreProbs: { '0': 0.01, '1': 0.02, '2': 0.1, '3': 0.45, '4': 0.42 },
        }),
    })
    expect(batch.calledSymbols).toContain('NVDA')
    expect(batch.calledSymbols).not.toContain('AMD')
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    const coldTarget = Result.getOrThrow(
      Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
    )
    const selectedSym = coldTarget.selectedSymbols[0]!
    expect(selectedSym).not.toBe('AMD')
    const compiled = Result.getOrThrow(
      compileJevEntry(
        coldTarget,
        fixture.snapshot,
        buildPricingSnapshot(fixture, selectedSym, closeAt(selectedSym, origin), 2),
        {
          featureFlags: OBSERVED_ON_FLAGS,
        },
      ),
    )
    expect(compiled.decision.selectedSymbols).toEqual([selectedSym])
  })
})

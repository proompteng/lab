import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { OrderSide, type Fill } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { compileJevEntry } from './runtime'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  xenonTestSession,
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
import { evaluateXenonPlanWithFullBasket, xenonEntryOrdersWithFeatures } from './xenon-signals'

const MINUTE_MS = 60_000
const LOOKBACK = 30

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

const LEADER_RAMP_BLOCKS: Readonly<Record<string, readonly [startOffset: number, endOffset: number]>> = {
  NVDA: [1, 5],
  MSFT: [6, 10],
  QQQ: [11, 15],
  AMD: [16, 20],
}

const makeGraceBarClose = (input: {
  readonly sign: 1 | -1
  readonly origin: number
  readonly minute: number
  readonly originRetBySymbol: Readonly<Record<string, number>>
  readonly graceRetBySymbol?: Readonly<Record<string, number>>
  readonly defaultRetBps?: number
}) => {
  const { sign, origin, minute, originRetBySymbol, graceRetBySymbol = {}, defaultRetBps = 5 } = input
  const startMin = origin - LOOKBACK
  return (symbol: string, t: number): number => {
    const originRet = originRetBySymbol[symbol] ?? defaultRetBps
    if (t <= startMin) return 100
    if (t > origin) {
      const targetRet = t === minute ? (graceRetBySymbol[symbol] ?? originRet) : originRet
      return 100 * (1 + (sign * targetRet) / 10_000)
    }
    // Disjoint 5-minute monotonic blocks yield -0.20 pairwise correlation among leaders
    // and +0.20 vs the 25-minute default ramp, while staying flat from origin-9..origin.
    const [blockStart, blockEnd] = LEADER_RAMP_BLOCKS[symbol] ?? [1, 25]
    const rampStart = startMin + blockStart - 1
    const rampEnd = startMin + blockEnd
    if (t <= rampStart) return 100
    const frac = Math.min(1, (t - rampStart) / Math.max(1, rampEnd - rampStart))
    return 100 * (1 + (sign * originRet * frac) / 10_000)
  }
}

const makeLiquidBarTransform =
  (
    closeAt: (symbol: string, t: number) => number,
    vwapAt?: (symbol: string, t: number, close: number) => number,
  ): ((bar: RawFixtureBar, t: number) => RawFixtureBar) =>
  (bar, t) => {
    const close = closeAt(bar.symbol, t)
    const vwap = vwapAt === undefined ? close : vwapAt(bar.symbol, t, close)
    const open = close * 0.9999
    return {
      ...bar,
      open,
      high: Math.max(open, close, vwap) + 0.05,
      low: Math.min(open, close, vwap) - 0.05,
      close,
      volume: 50_000,
      vwap,
    }
  }

const withProtectedHeldPosition = (
  fixture: ReturnType<typeof makeObservedEntryFixture>,
  input: {
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly shares: bigint
    readonly origin: number
  },
): {
  readonly fixture: ReturnType<typeof makeObservedEntryFixture>
  readonly sessionFills: readonly Fill[]
} => {
  const portfolio = xenonOpeningPortfolioAt(fixture.observedAt, {
    filledSymbol: input.symbol,
    filledSide: input.side,
    filledShares: input.shares,
  })
  const accountId = portfolio.brokerState.account.accountId
  const equityShortEligibility =
    fixture.observation.payload.equityShortEligibility === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(fixture.observation.payload.equityShortEligibility).map(([sym, entry]) => [
            sym,
            { ...entry, accountId },
          ]),
        )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: fixture.observation.payload.cycleId,
      authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
      portfolio,
      protocol: fixture.protocol,
      snapshot: fixture.snapshot,
      ...(fixture.observation.payload.xenonHistory === undefined
        ? {}
        : { xenonHistory: fixture.observation.payload.xenonHistory }),
      ...(equityShortEligibility === undefined ? {} : { equityShortEligibility }),
      xenonFilledSymbols: [input.symbol],
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  const sessionFills: readonly Fill[] = [
    {
      schemaVersion: legacyFillSchemaVersion,
      accountId,
      fillId: 'held-open-fill-1',
      brokerOrderId: 'held-open-order-1',
      clientOrderId: 'held-open-client-1',
      symbol: input.symbol,
      side: input.side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy,
      quantityAtoms: (input.shares * quantityScale).toString(),
      priceAtoms: '100000000',
      feeMicros: '0',
      occurredAt: xenonTestSession.at(input.origin, 200),
    },
  ]
  return {
    fixture: { ...fixture, accountId, portfolio, observation, owned },
    sessionFills,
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
  },
) => {
  const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
  const origin = minute - (minute % 15)
  const closeAt = makeGraceBarClose({
    sign,
    origin,
    minute,
    originRetBySymbol,
  })
  let fixture = makeObservedEntryFixture({
    minute,
    shortAllowed: true,
    closeAtMinute: closeAt,
    transformBar: makeLiquidBarTransform(closeAt),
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
        // AMD starts at +22bp gross with 4bp spread (~14bp net >= 10bp, volNorm ~0.078 >= 0.05).
        // At grace minute it fades to +14bp gross (>= 3bp legacy rule), leaving only ~6bp net < 10bp.
        // NVDA (same cluster) stays strong enough to be a substitute only if code erroneously re-ranks.
        const originRet = { QQQ: 35, AMD: 22, MSFT: 40, NVDA: 17 }
        const graceRet = { AMD: 14 }
        const spreadBps = { AMD: 4 }
        const closeAt = makeGraceBarClose({
          sign,
          origin,
          minute,
          originRetBySymbol: originRet,
          graceRetBySymbol: graceRet,
        })
        const quoteMidOverride = { AMD: closeAt('AMD', minute) }
        const fixture = makeObservedEntryFixture({
          minute,
          shortAllowed: true,
          closeAtMinute: closeAt,
          transformBar: makeLiquidBarTransform(closeAt),
          transformQuote: makeSpreadQuote({ spreadBpsBySymbol: spreadBps, midOverrideBySymbol: quoteMidOverride }),
          tradePrice: (sym) => quoteMidOverride[sym as keyof typeof quoteMidOverride] ?? closeAt(sym, origin),
        })

        // Origin minute alone admits AMD (positive control).
        const originCloseAt = makeGraceBarClose({
          sign,
          origin,
          minute: origin,
          originRetBySymbol: originRet,
        })
        const originFixture = makeObservedEntryFixture({
          minute: origin,
          shortAllowed: true,
          closeAtMinute: originCloseAt,
          transformBar: makeLiquidBarTransform(originCloseAt),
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
      })
      const amdQuoteMid = 100 * (1 + (sign * 21.5) / 10_000)
      const fixture = makeObservedEntryFixture({
        minute,
        shortAllowed: true,
        closeAtMinute: closeAt,
        transformBar: makeLiquidBarTransform(closeAt),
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
    })
    const fixture = setHistoryRangeBps(
      makeObservedEntryFixture({
        minute,
        shortAllowed: true,
        closeAtMinute: closeAt,
        transformBar: makeLiquidBarTransform(closeAt),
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
    })
    const reversalFixture = makeObservedEntryFixture({
      minute,
      shortAllowed: true,
      closeAtMinute: reversalClose,
      transformBar: makeLiquidBarTransform(reversalClose),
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
    })
    const vwapFixture = makeObservedEntryFixture({
      minute,
      shortAllowed: true,
      closeAtMinute: vwapClose,
      transformBar: makeLiquidBarTransform(vwapClose, (symbol, t, close) =>
        symbol === 'AMD' && t >= 31 && t <= minute ? 100.25 : close,
      ),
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
        const originRet = { QQQ: 35, AMD: 22, MSFT: 45, NVDA: 17 }
        const graceRet = { AMD: 14 }
        const spreadBps = { AMD: 4, MSFT: 2, QQQ: 2 }
        const closeAt = makeGraceBarClose({
          sign,
          origin,
          minute,
          originRetBySymbol: originRet,
          graceRetBySymbol: graceRet,
        })
        const amdGraceMid = closeAt('AMD', minute)
        const baseFixture = makeObservedEntryFixture({
          minute,
          shortAllowed: true,
          closeAtMinute: closeAt,
          transformBar: makeLiquidBarTransform(closeAt),
          transformQuote: makeSpreadQuote({
            spreadBpsBySymbol: spreadBps,
            midOverrideBySymbol: { AMD: amdGraceMid },
          }),
          tradePrice: (sym) => (sym === 'AMD' ? amdGraceMid : closeAt(sym, origin)),
        })
        const { fixture, sessionFills } = withProtectedHeldPosition(baseFixture, {
          symbol: 'MSFT',
          side,
          shares: 10n,
          origin,
        })
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags, sessionFills }),
        )
        expect(plan.fullOriginatingOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual([
          'MSFT',
          'AMD',
          'QQQ',
        ])
        expect(plan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['QQQ'])

        const batch = await buildBatchResultForFixture(fixture, featureFlags, { signalOptions: { sessionFills } })
        expect(batch.calledSymbols).toEqual(['QQQ'])
        const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags, sessionFills }))
        expect(target.selectedSymbols).toEqual(['QQQ'])
        expect(rollingEntryRejection(target, fixture.snapshot)).toBeUndefined()

        const cold = JSON.parse(JSON.stringify(target))
        expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(cold))).toBe(true)
        const pricing = buildPricingSnapshot(fixture, 'QQQ', closeAt('QQQ', origin), 2)
        const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
        expect(compiled.decision.selectedSymbols).toEqual(['QQQ'])
        expect(quantityScale > 0n).toBe(true)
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
          shortAllowed: true,
          closeAtMinute: closeAt,
          transformBar: makeLiquidBarTransform(closeAt),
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
    })
    const fixture = makeObservedEntryFixture({
      minute,
      shortAllowed: true,
      closeAtMinute: closeAt,
      transformBar: makeLiquidBarTransform(closeAt),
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
      shortAllowed: true,
      protocolDocument: candidateJevProtocolV59Document,
      closeAtMinute: closeAt,
      transformBar: makeLiquidBarTransform(closeAt),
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
})

import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { RiskOutcome } from '../execution/contracts'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  decideJevEntry,
  JevEntryTargetSchema,
  prepareJevDecisionEvidence,
  withVerifiedJevTargetCapture,
} from './decision'
import { entryCapacity } from './entry-capacity'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  aggregateXenonExecutableExpectancy,
  compareXenonExecutableExpectancy,
  xenonExecutableExpectancy,
} from './xenon-economics'
import type { ShortFundedExitPlan } from './short-exit-plan'
import type { JevFundedExitPlan } from './strategy-exit-plan'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  normalizedXenonHoldings,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const PINNED_V59_POLICY_HASH = '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89'
const PINNED_V60_POLICY_HASH = '1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

const BASE_QUALITY = {
  catalyst: 0.76,
  excursion: 0.75,
  exhaustionChase: 0.12,
  adverseReversal: 0.1,
  brokenTape: 0.08,
  scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
} as const

// Disjoint 5bp pulses at odd steps preserve exact bar-0/bar-30 endpoints.
// '++++++++' vs '+-+-+-+-' has correlation 0.0 (independent); '++++++++' vs '+++++++-' has correlation 0.75 (crowded).
const pulseBps = (signs: string, step: number) => {
  const sign = step % 2 === 1 ? signs[Math.floor(step / 2)] : undefined
  return sign === '+' ? 5 : sign === '-' ? -5 : 0
}

interface ExpectancySpec {
  readonly retBps: number
  readonly signs?: string
}

interface ExpectancyFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly specs?: Readonly<Record<string, ExpectancySpec>>
  readonly defaultRetBps?: number
  readonly priceFor?: (symbol: string) => number
  readonly volumeFor?: (symbol: string) => number
  readonly quoteFor?: (
    symbol: string,
    close: number,
  ) => { readonly bidPrice: number; readonly askPrice: number; readonly bidSize: number; readonly askSize: number }
  readonly tradePriceFor?: (symbol: string, close: number) => number
  readonly held?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly trending?: boolean
  readonly flatWithDrift?: 'up' | 'down'
}

const makeExpectancyFixture = (options: ExpectancyFixtureOptions = {}) => {
  const minute = options.minute ?? 60
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startMin = Math.max(0, origin - 30)
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options.shortAllowed ?? true
  const defaultRetBps = options.defaultRetBps ?? 5
  const priceFor = options.priceFor ?? (() => 100)
  const volumeFor = options.volumeFor ?? (() => 50_000)

  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const { positions, orders, protectionGroups } = normalizedXenonHoldings(options.held ?? [], accountId, observedAt)

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders,
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }),
  )

  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const closeAt = (symbol: string, barMinute: number): number => {
    const basePx = priceFor(symbol)
    if (options.flatWithDrift !== undefined) {
      const sign = options.flatWithDrift === 'up' ? 1 : -1
      const symIdx = query.candidateSymbols.indexOf(symbol)
      const spread = (symIdx - 8) * 0.05
      if (barMinute === 0) return Number((basePx + spread).toFixed(4))
      return Number((basePx + sign * Math.max(0, barMinute) * 0.01).toFixed(4))
    }
    const spec = options.specs?.[symbol]
    const retBps = spec?.retBps ?? defaultRetBps
    const span = Math.max(1, origin - startMin)
    const step = Math.min(span, Math.max(0, barMinute - startMin))
    const frac = step / span
    const base = basePx * (1 + (retBps * frac) / 10_000)
    const pulse =
      spec?.signs === undefined || barMinute < startMin || barMinute > origin ? 0 : pulseBps(spec.signs, step)
    return Number((base + (basePx * pulse) / 10_000).toFixed(4))
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = closeAt(bar.symbol, barMinute)
    const openPx = Number((close * 0.9999).toFixed(4))
    const high = Number((Math.max(openPx, close) * 1.0005).toFixed(4))
    const low = Number((Math.min(openPx, close) * 0.9995).toFixed(4))
    return {
      ...bar,
      open: openPx,
      close,
      high,
      low,
      vwap: close,
      volume: volumeFor(bar.symbol),
    }
  })

  const quoteFor =
    options.quoteFor ??
    ((_symbol: string, close: number) => ({
      bidPrice: Number((close - 0.01).toFixed(2)),
      askPrice: Number((close + 0.01).toFixed(2)),
      bidSize: 5_000,
      askSize: 5_000,
    }))
  const tradePriceFor = options.tradePriceFor ?? ((_symbol: string, close: number) => close)

  const rawQuotes = raw.quotes.map((quote) => {
    const close = closeAt(quote.symbol, minute)
    const q = quoteFor(quote.symbol, close)
    return {
      ...quote,
      bidPrice: q.bidPrice,
      askPrice: q.askPrice,
      bidSize: q.bidSize,
      askSize: q.askSize,
    }
  })

  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: tradePriceFor(trade.symbol, closeAt(trade.symbol, minute)),
  }))

  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { equityShortEligibility, xenonHistory } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    options.trending ?? true,
  )

  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return { ...q, eventAt, ingestedAt: eventAt }
    })
    const trades = symbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = tradePriceFor(symbol, closeAt(symbol, minute))
      const mk = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [mk(1, -2_000), mk(2, 100)]
    })
    return streamingFixtureFromRaw({ ...raw, bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const observation = Result.getOrThrow(
    makeJevObservation({
      protocol,
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      snapshot,
      portfolio,
      equityShortEligibility,
      xenonHistory,
      ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    minute,
    origin,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    accountId,
    protocol,
    draft,
    snapshot,
    portfolio,
    observation,
    owned,
    protectionGroups,
    equityShortEligibility,
    xenonHistory,
    makePricingSnapshot,
  }
}

const plannedEnters = (fixture: ReturnType<typeof makeExpectancyFixture>, featureFlags: BaynFeatureFlags) =>
  Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
  ).fullOriginatingOrders.filter((order) => order.action === 'ENTER')

const decideAndReplay = async (
  fixture: ReturnType<typeof makeExpectancyFixture>,
  featureFlags: BaynFeatureFlags,
  responseFor?: (symbol: string, request: V59XenonJevRequest) => unknown,
  verifyExecDoc = false,
) => {
  const batch = await buildBatchResultForFixture(fixture, featureFlags, {
    responseFor: responseFor ?? ((_sym, req) => makeV59Response(req, HIGH_QUALITY)),
  })
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
  const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags }))
  if (verifyExecDoc && target.selectedSymbols.length > 0) {
    const cold = withVerifiedJevTargetCapture(() =>
      Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
    )
    const replay = Result.getOrThrow(cold.result)
    expect(cold.capture.source?.plan.batchId).toBe(batch.plan.batchId)
    const pricing = fixture.makePricingSnapshot(replay.selectedSymbols, replay.decidedAt)
    const compiled = Result.getOrThrow(compileJevEntry(replay, fixture.snapshot, pricing, { featureFlags }))
    expect(compiled.decision.selectedSymbols).toEqual(target.selectedSymbols)
    const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
  }
  return { batch, target }
}

const independentSpecs = (
  dir: 1 | -1,
  leadSym: string,
  peerSym: string,
  etfSym: string,
  leadRet = 80,
  peerRet = 40,
) => ({
  [leadSym]: { retBps: dir * leadRet, signs: '++++++++' },
  [peerSym]: { retBps: dir * peerRet, signs: '+-+-+-+-' },
  [etfSym]: { retBps: dir * 30, signs: '++--++--' },
  QQQ: { retBps: dir * 30, signs: '++--++--' },
  IWM: { retBps: dir * 30, signs: '++--++--' },
})

describe('V60 executable expectancy ordering in rolling P2 funding', () => {
  for (const [label, featureFlags] of [
    ['1x', OBSERVED_ON_FLAGS],
    ['3x', OBSERVED_TRIPLE_RISK_FLAGS],
  ] as const) {
    test.each(['LONG', 'SHORT'] as const)(
      `identical execution touch with wider opposite spread loses to tighter-spread %s peer (${label})`,
      async (side) => {
        const short = side === 'SHORT'
        const dir: 1 | -1 = short ? -1 : 1
        const wideSym = 'NVDA'
        const tightSym = 'MSFT'
        const etfSym = 'QQQ'
        const fixture = makeExpectancyFixture({
          shortAllowed: short,
          defaultRetBps: dir * 5,
          specs: independentSpecs(dir, wideSym, tightSym, etfSym, 120, 60),
          quoteFor: (sym, close) => {
            const touch = Number(close.toFixed(2))
            if (sym === wideSym) {
              // 14bp spread, exact same execution touch as tightSym
              return short
                ? { bidPrice: touch, askPrice: Number((touch + 0.14).toFixed(2)), bidSize: 1_000, askSize: 1_000 }
                : { bidPrice: Number((touch - 0.14).toFixed(2)), askPrice: touch, bidSize: 1_000, askSize: 1_000 }
            }
            // Isolate tightSym (2bp, 2000 shares) from wideSym/benchmark ETFs (14bp, 500 shares).
            const spread = sym === tightSym ? 0.02 : 0.14
            const sz = sym === tightSym ? 2_000 : 500
            return short
              ? { bidPrice: touch, askPrice: Number((touch + spread).toFixed(2)), bidSize: sz, askSize: sz }
              : { bidPrice: Number((touch - spread).toFixed(2)), askPrice: touch, bidSize: sz, askSize: sz }
          },
          tradePriceFor: (_sym, close) => Number(close.toFixed(2)),
        })
        const planned = plannedEnters(fixture, featureFlags)
        expect(planned[0]?.symbol).toBe(wideSym)
        expect(planned.map((o) => o.symbol)).toContain(tightSym)

        const { target } = await decideAndReplay(fixture, featureFlags, undefined, true)
        expect(target.selectedSymbols).toEqual([tightSym])
      },
    )

    test.each(['LONG', 'SHORT'] as const)(
      `shallow displayed depth loses to deep %s peer without blind full-depth veto (${label})`,
      async (side) => {
        const short = side === 'SHORT'
        const dir: 1 | -1 = short ? -1 : 1
        const shallowSym = 'NVDA'
        const deepSym = 'MSFT'
        const etfSym = 'QQQ'
        const fixture = makeExpectancyFixture({
          shortAllowed: short,
          defaultRetBps: dir * 5,
          specs: independentSpecs(dir, shallowSym, deepSym, etfSym, 240, 50),
          quoteFor: (sym, close) => {
            const p = Number(close.toFixed(2))
            const sz = sym === shallowSym ? 60 : sym === deepSym ? 2_000 : 500
            const half = sym === shallowSym || sym === deepSym ? 0.01 : 0.03
            return {
              bidPrice: Number((p - half).toFixed(2)),
              askPrice: Number((p + half).toFixed(2)),
              bidSize: sz,
              askSize: sz,
            }
          },
        })
        const planned = plannedEnters(fixture, featureFlags)
        expect(planned[0]?.symbol).toBe(shallowSym)

        // With all three equally supported by Jev, deep peer displaces shallow leader.
        const { target } = await decideAndReplay(fixture, featureFlags, undefined, true)
        expect(target.selectedSymbols).toEqual([deepSym])

        // No blind full-depth veto: if only shallow leader is Jev-admitted, it still funds cleanly.
        const { target: onlyShallow } = await decideAndReplay(fixture, featureFlags, (sym, req) =>
          makeV59Response(req, sym === shallowSym ? HIGH_QUALITY : { ...HIGH_QUALITY, brokenTape: 0.95 }),
        )
        expect(onlyShallow.selectedSymbols).toEqual([shallowSym])
        expect(BigInt(onlyShallow.exitPolicy.plans[shallowSym]!.maximumQuantityAtoms) / quantityScale).toBeGreaterThan(
          60n,
        )
      },
    )
  }

  test('non-megacap depth-clipped COHR SHORT loses to full-sized MSFT SHORT', async () => {
    const fixture = makeExpectancyFixture({
      shortAllowed: true,
      defaultRetBps: -5,
      // Align COHR and MSFT minute-60 prices at ~$100.00 to isolate depth clipping from cent-quantization noise.
      priceFor: (sym) => (sym === 'COHR' ? 100 / 0.976 : sym === 'MSFT' ? 100 / 0.995 : 100),
      specs: {
        COHR: { retBps: -240, signs: '++++++++' },
        MSFT: { retBps: -50, signs: '+-+-+-+-' },
        QQQ: { retBps: -30, signs: '++--++--' },
        IWM: { retBps: -30, signs: '++--++--' },
      },
      quoteFor: (sym, close) => {
        const p = Number(close.toFixed(2))
        // COHR is non-megacap: bidSize=55 caps SHORT shares to 55 ($5.5k), while MSFT has deep 1000 shares
        const sz = sym === 'COHR' ? 55 : 1_000
        const half = sym === 'COHR' || sym === 'MSFT' ? 0.01 : 0.02
        return {
          bidPrice: Number((p - half).toFixed(2)),
          askPrice: Number((p + half).toFixed(2)),
          bidSize: sz,
          askSize: sz,
        }
      },
    })
    const planned = plannedEnters(fixture, OBSERVED_ON_FLAGS)
    expect(planned[0]?.symbol).toBe('COHR')
    // Non-megacap COHR still funds cleanly when it is the only admitted leg
    const { target: onlyCohr } = await decideAndReplay(fixture, OBSERVED_ON_FLAGS, (sym, req) =>
      makeV59Response(req, sym === 'COHR' ? HIGH_QUALITY : { ...HIGH_QUALITY, brokenTape: 0.95 }),
    )
    expect(onlyCohr.selectedSymbols).toEqual(['COHR'])
    expect(BigInt(onlyCohr.exitPolicy.plans['COHR']!.maximumQuantityAtoms) / quantityScale).toBe(55n)

    // With equal Jev support, deep full-sized MSFT wins over depth-clipped COHR
    const { target } = await decideAndReplay(fixture, OBSERVED_ON_FLAGS)
    expect(target.selectedSymbols).toEqual(['MSFT'])
  })

  test('tight buying power flips dominance from deep wide-spread leg to moderate-depth tight-spread leg', async () => {
    const makeBpFixture = (side: 'LONG' | 'SHORT', buyingPowerMicros: string) => {
      const short = side === 'SHORT'
      const dir: 1 | -1 = short ? -1 : 1
      return makeExpectancyFixture({
        shortAllowed: short,
        defaultRetBps: dir * 5,
        buyingPowerMicros,
        specs: independentSpecs(dir, 'NVDA', 'MSFT', 'QQQ', 120, 60),
        quoteFor: (sym, close) => {
          const touch = Number(close.toFixed(2))
          if (sym === 'NVDA') {
            // Moderate depth (100 shares), tight 2bp spread
            return short
              ? { bidPrice: touch, askPrice: Number((touch + 0.02).toFixed(2)), bidSize: 100, askSize: 100 }
              : { bidPrice: Number((touch - 0.02).toFixed(2)), askPrice: touch, bidSize: 100, askSize: 100 }
          }
          // Deep (1000 shares), wider 14bp spread
          return short
            ? { bidPrice: touch, askPrice: Number((touch + 0.14).toFixed(2)), bidSize: 1_000, askSize: 1_000 }
            : { bidPrice: Number((touch - 0.14).toFixed(2)), askPrice: touch, bidSize: 1_000, askSize: 1_000 }
        },
        tradePriceFor: (_sym, close) => Number(close.toFixed(2)),
      })
    }

    // Abundant BP: NVDA funds ~359 shares with only 100 fillable -> deep MSFT wins
    for (const side of ['LONG', 'SHORT'] as const) {
      const rich = makeBpFixture(side, PAPER_ACCOUNT_BP_MICROS)
      const { target: richTarget } = await decideAndReplay(rich, OBSERVED_ON_FLAGS)
      expect(richTarget.selectedSymbols).toEqual(['MSFT'])

      // Tight BP: ~99 shares fits inside NVDA's 100-share TOB -> tighter 2bp NVDA beats 14bp MSFT
      const tightBp = side === 'SHORT' ? '15000000000' : '10000000000'
      const tight = makeBpFixture(side, tightBp)
      const { target: tightTarget } = await decideAndReplay(tight, OBSERVED_ON_FLAGS)
      expect(tightTarget.selectedSymbols).toEqual(['NVDA'])
    }
  })

  test('asymmetric bid/ask depth flips selected symbol between LONG and SHORT', async () => {
    const quoteFor = (sym: string, close: number) => {
      const p = Number(close.toFixed(2))
      const bidSize = sym === 'NVDA' ? 500 : 60
      const askSize = sym === 'MSFT' ? 500 : 60
      return {
        bidPrice: Number((p - 0.01).toFixed(2)),
        askPrice: Number((p + 0.01).toFixed(2)),
        bidSize,
        askSize,
      }
    }
    const longFix = makeExpectancyFixture({
      shortAllowed: false,
      defaultRetBps: 5,
      specs: independentSpecs(1, 'NVDA', 'MSFT', 'QQQ', 80, 60),
      quoteFor,
    })
    const shortFix = makeExpectancyFixture({
      shortAllowed: true,
      defaultRetBps: -5,
      specs: independentSpecs(-1, 'MSFT', 'NVDA', 'QQQ', 80, 60),
      quoteFor,
    })
    const { target: longTarget } = await decideAndReplay(longFix, OBSERVED_ON_FLAGS)
    const { target: shortTarget } = await decideAndReplay(shortFix, OBSERVED_ON_FLAGS)
    expect(longTarget.selectedSymbols).toEqual(['MSFT'])
    expect(shortTarget.selectedSymbols).toEqual(['NVDA'])
  })

  test('multi-leg collateral choice selects independent pair over lone planner leader at equal Jev support', async () => {
    // Under SHORT 150% collateral, BP=$8,300 can fund [MSFT] (1 share @ ~$5,500 = ~$8,250 BP) OR
    // [COHR, QQQ] (two ~$100 legs, scaled to fit $8,300 BP), but cannot pair MSFT with either peer.
    const fixturePair = makeExpectancyFixture({
      shortAllowed: true,
      defaultRetBps: -5,
      buyingPowerMicros: '8300000000',
      priceFor: (sym) => (sym === 'MSFT' ? 5_500 / 0.988 : 100),
      specs: {
        MSFT: { retBps: -120, signs: '++++++++' },
        COHR: { retBps: -60, signs: '+-+-+-+-' },
        QQQ: { retBps: -45, signs: '++--++--' },
        IWM: { retBps: -25, signs: '++--++--' },
      },
      quoteFor: (_sym, close) => {
        const p = Number(close.toFixed(2))
        return {
          bidPrice: Number((p - 0.01).toFixed(2)),
          askPrice: Number((p + 0.01).toFixed(2)),
          bidSize: 1_000,
          askSize: 1_000,
        }
      },
    })
    const planned = plannedEnters(fixturePair, OBSERVED_ON_FLAGS)
    expect(planned.map((o) => o.symbol)).toEqual(['MSFT', 'COHR', 'QQQ'])

    const { target } = await decideAndReplay(fixturePair, OBSERVED_ON_FLAGS)
    // Both [COHR, QQQ] are funded as a 2-leg choice, beating lone [MSFT] (1-leg choice).
    expect(target.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
    expect(['COHR', 'QQQ']).toContain(target.selectedSymbols[0]!)
  })

  test('negative visual responses, wrong model, malformed JSON, and lower Jev quality never get promoted', async () => {
    const fixture = makeExpectancyFixture({
      shortAllowed: false,
      specs: {
        NVDA: { retBps: 120, signs: '++++++++' },
        MSFT: { retBps: 60, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
        IWM: { retBps: 25, signs: '++--++--' },
      },
      quoteFor: (sym, close) => {
        const touch = Number(close.toFixed(2))
        if (sym === 'NVDA') {
          return { bidPrice: Number((touch - 0.14).toFixed(2)), askPrice: touch, bidSize: 60, askSize: 60 }
        }
        return { bidPrice: Number((touch - 0.02).toFixed(2)), askPrice: touch, bidSize: 1_000, askSize: 1_000 }
      },
      tradePriceFor: (_sym, close) => Number(close.toFixed(2)),
    })

    // Higher Jev quality on NVDA MUST still beat MSFT despite worse spread and thinner depth.
    const { target: higherQuality } = await decideAndReplay(fixture, OBSERVED_ON_FLAGS, (sym, req) =>
      makeV59Response(req, sym === 'NVDA' ? HIGH_QUALITY : BASE_QUALITY),
    )
    expect(higherQuality.selectedSymbols).toEqual(['NVDA'])

    // Red-flag veto on tight/deep MSFT cannot be overridden by superior expectancy.
    const { target: vetoed } = await decideAndReplay(fixture, OBSERVED_ON_FLAGS, (sym, req) =>
      makeV59Response(req, sym === 'MSFT' ? { ...HIGH_QUALITY, brokenTape: 0.95 } : BASE_QUALITY),
    )
    expect(vetoed.entryPlanRejections['MSFT']).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(vetoed.selectedSymbols).not.toContain('MSFT')

    // Wrong model and malformed response fail closed even for tight/deep MSFT.
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const etfSym = plan.fullOriginatingOrders.filter((o) => o.action === 'ENTER')[2]!.symbol
    const cap = entryCapacity(fixture.owned.verified, { featureFlags: OBSERVED_ON_FLAGS })!
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    const invalidBasket = Result.getOrThrow(
      selectFundedXenonBasket(
        fixture.owned.verified,
        cap,
        plan,
        (sym) => {
          const req = batch.requestsBySymbol.get(sym)
          if (req === undefined) return undefined
          if (sym === 'MSFT') return { request: req, rawResponse: { malformed: true } }
          if (sym === etfSym) {
            return { request: req, rawResponse: makeV59Response(req, { ...HIGH_QUALITY, model: 'jev-1.14.0' }) }
          }
          return { request: req, rawResponse: makeV59Response(req, HIGH_QUALITY) }
        },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(invalidBasket.entryPlanRejections['MSFT']).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(invalidBasket.entryPlanRejections[etfSym]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(invalidBasket.selected.map((s) => s.symbol)).toEqual(['NVDA'])
  })

  test('non-borrowable SHORT never wins despite superior spread and depth', async () => {
    const fixture = makeExpectancyFixture({
      shortAllowed: true,
      defaultRetBps: -5,
      specs: {
        NVDA: { retBps: -120, signs: '++++++++' },
        MSFT: { retBps: -60, signs: '+-+-+-+-' },
        QQQ: { retBps: -45, signs: '++--++--' },
        IWM: { retBps: -25, signs: '++--++--' },
      },
      quoteFor: (sym, close) => {
        const touch = Number(close.toFixed(2))
        if (sym === 'NVDA') {
          return { bidPrice: touch, askPrice: Number((touch + 0.14).toFixed(2)), bidSize: 60, askSize: 60 }
        }
        return { bidPrice: touch, askPrice: Number((touch + 0.02).toFixed(2)), bidSize: 1_000, askSize: 1_000 }
      },
      tradePriceFor: (_sym, close) => Number(close.toFixed(2)),
    })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const etfSym = plan.fullOriginatingOrders.filter((o) => o.action === 'ENTER')[2]!.symbol
    const cap = entryCapacity(fixture.owned.verified, { featureFlags: OBSERVED_ON_FLAGS })!
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    const result = Result.getOrThrow(
      selectFundedXenonBasket(
        {
          ...fixture.owned.verified,
          equityShortEligibility: {
            ...fixture.owned.verified.equityShortEligibility,
            MSFT: { ...fixture.owned.verified.equityShortEligibility!['MSFT']!, easyToBorrow: false },
          },
        },
        cap,
        plan,
        (sym) => {
          const req = batch.requestsBySymbol.get(sym)
          const rawResponse = batch.responsesBySymbol.get(sym)
          if (req === undefined || rawResponse === undefined) return undefined
          return { request: req, rawResponse }
        },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(result.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
    expect(result.selected.map((s) => s.symbol)).toEqual([etfSym])
  })

  test('preserves pinned policy hashes, V59, flag-off, and opening F1/F3_W1A priority', async () => {
    expect(v59EquityPolicyHash).toBe(PINNED_V59_POLICY_HASH)
    expect(v60EquityPolicyHash).toBe(PINNED_V60_POLICY_HASH)

    const quoteFor = (sym: string, close: number) => {
      const p = Number(close.toFixed(2))
      const wide = sym === 'NVDA' || sym === 'AMD'
      return {
        bidPrice: Number((p - (wide ? 0.14 : 0.01)).toFixed(2)),
        askPrice: Number((p + (wide ? 0.02 : 0.01)).toFixed(2)),
        bidSize: wide ? 60 : 1_000,
        askSize: wide ? 60 : 1_000,
      }
    }

    // V59 with observed flag on keeps planner #1.
    const v59Fixture = makeExpectancyFixture({
      protocolDocument: candidateJevProtocolV59Document,
      shortAllowed: false,
      specs: independentSpecs(1, 'NVDA', 'MSFT', 'QQQ', 120, 60),
      quoteFor,
    })
    const [v59First] = plannedEnters(v59Fixture, OBSERVED_ON_FLAGS).map((o) => o.symbol)
    const { target: v59Target } = await decideAndReplay(v59Fixture, OBSERVED_ON_FLAGS)
    expect(v59Target.selectedSymbols).toEqual([v59First!])

    // V60 with observed flag off keeps planner #1.
    const flagOffFixture = makeExpectancyFixture({
      shortAllowed: false,
      specs: independentSpecs(1, 'NVDA', 'MSFT', 'QQQ', 120, 60),
      quoteFor,
    })
    const [offFirst] = plannedEnters(flagOffFixture, defaultBaynFeatureFlags).map((o) => o.symbol)
    const { target: offTarget } = await decideAndReplay(flagOffFixture, OBSERVED_OFF_FLAGS)
    expect(offTarget.selectedSymbols).toEqual([offFirst!])

    // V60 F1 opening keeps F1_MEGA_HEDGE first.
    const f1Fixture = makeExpectancyFixture({
      minute: 1,
      shortAllowed: true,
      trending: true,
      quoteFor: (sym, close) => {
        const p = Number(close.toFixed(2))
        return {
          bidPrice: Number((p - 0.01).toFixed(2)),
          askPrice: Number((p + 0.01).toFixed(2)),
          bidSize: sym === 'NVDA' || sym === 'MSFT' ? 60 : 1_000,
          askSize: sym === 'NVDA' || sym === 'MSFT' ? 60 : 1_000,
        }
      },
    })
    const f1Hedge = plannedEnters(f1Fixture, OBSERVED_TRIPLE_RISK_FLAGS).find((o) => o.tag === 'F1_MEGA_HEDGE')
    if (f1Hedge !== undefined) {
      const { target: f1Target } = await decideAndReplay(f1Fixture, OBSERVED_TRIPLE_RISK_FLAGS)
      expect(f1Target.selectedSymbols).toEqual([f1Hedge.symbol])
    }

    // V60 F3_W1A keeps existing pair order.
    const f3Fixture = makeExpectancyFixture({
      minute: 1,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'up',
      quoteFor: (_sym, close) => {
        const p = Number(close.toFixed(2))
        return {
          bidPrice: Number((p - 0.01).toFixed(2)),
          askPrice: Number((p + 0.01).toFixed(2)),
          bidSize: 500,
          askSize: 500,
        }
      },
    })
    const f3Orders = plannedEnters(f3Fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    const f3Longs = f3Orders.filter((o) => o.tag === 'F3_W1A_L').map((o) => o.symbol)
    if (f3Longs.length > 0) {
      const { target: f3Target } = await decideAndReplay(f3Fixture, OBSERVED_TRIPLE_RISK_FLAGS)
      expect(f3Longs).toContain(f3Target.selectedSymbols[0]!)
    }
  })
})

describe('xenonExecutableExpectancy algebraic properties', () => {
  const longPlan = (shares: bigint, acq: bigint, stopNet: bigint, targetNet: bigint): JevFundedExitPlan =>
    ({
      maximumQuantityAtoms: (shares * quantityScale).toString(),
      acquisitionCostMicros: acq.toString(),
      estimatedStopNetMicros: stopNet.toString(),
      estimatedTargetNetMicros: targetNet.toString(),
    }) as JevFundedExitPlan

  const shortPlan = (shares: bigint, stopPnl: bigint, targetPnl: bigint): ShortFundedExitPlan =>
    ({
      collateralMicros: '15000000000',
      maximumQuantityAtoms: (shares * quantityScale).toString(),
      estimatedStopPnlMicros: stopPnl.toString(),
      estimatedTargetPnlMicros: targetPnl.toString(),
    }) as ShortFundedExitPlan

  test('computes exact BigInt expectancy for LONG and SHORT and rejects non-positive inputs', () => {
    const longExp = xenonExecutableExpectancy({
      exitPlan: longPlan(100n, 10_000_000_000n, 9_830_000_000n, 11_500_000_000n),
      bidMicros: 99_950_000n,
      askMicros: 100_000_000n,
      displayedSideShares: 50n,
    })!
    expect(longExp).toEqual({
      shares: 100n,
      fillableShares: 50n,
      stopLossMicros: 170_000_000n,
      targetNetMicros: 1_500_000_000n,
      crossingSpreadMicros: 5_000_000n,
      executableNetMicros: 747_500_000n,
    })

    const shortExp = xenonExecutableExpectancy({
      exitPlan: shortPlan(100n, -170_000_000n, 1_500_000_000n),
      bidMicros: 100_000_000n,
      askMicros: 100_020_000n,
      displayedSideShares: 200n,
    })!
    expect(shortExp).toEqual({
      shares: 100n,
      fillableShares: 100n,
      stopLossMicros: 170_000_000n,
      targetNetMicros: 1_500_000_000n,
      crossingSpreadMicros: 2_000_000n,
      executableNetMicros: 1_498_000_000n,
    })

    // Zero shares, non-positive stop loss, or non-positive target net return null.
    expect(
      xenonExecutableExpectancy({
        exitPlan: longPlan(0n, 10_000_000_000n, 9_830_000_000n, 11_500_000_000n),
        bidMicros: 99_980_000n,
        askMicros: 100_000_000n,
        displayedSideShares: 100n,
      }),
    ).toBeNull()
    expect(
      xenonExecutableExpectancy({
        exitPlan: longPlan(100n, 10_000_000_000n, 10_000_000_000n, 11_500_000_000n),
        bidMicros: 99_980_000n,
        askMicros: 100_000_000n,
        displayedSideShares: 100n,
      }),
    ).toBeNull()
    expect(
      xenonExecutableExpectancy({
        exitPlan: shortPlan(100n, -100_000_000n, 0n),
        bidMicros: 99_980_000n,
        askMicros: 100_000_000n,
        displayedSideShares: 100n,
      }),
    ).toBeNull()
    expect(aggregateXenonExecutableExpectancy([])).toBeNull()
  })

  test('is monotone in spread and depth, transitive, and breaks exact ratio ties by executableNetMicros', () => {
    const tight = xenonExecutableExpectancy({
      exitPlan: longPlan(100n, 10_000_000_000n, 9_830_000_000n, 11_500_000_000n),
      bidMicros: 99_980_000n,
      askMicros: 100_000_000n,
      displayedSideShares: 100n,
    })!
    const wide = xenonExecutableExpectancy({
      exitPlan: longPlan(100n, 10_000_000_000n, 9_830_000_000n, 11_500_000_000n),
      bidMicros: 99_860_000n,
      askMicros: 100_000_000n,
      displayedSideShares: 100n,
    })!
    const shallow = xenonExecutableExpectancy({
      exitPlan: longPlan(100n, 10_000_000_000n, 9_830_000_000n, 11_500_000_000n),
      bidMicros: 99_980_000n,
      askMicros: 100_000_000n,
      displayedSideShares: 40n,
    })!
    expect(compareXenonExecutableExpectancy(tight, wide)).toBe(1)
    expect(compareXenonExecutableExpectancy(wide, shallow)).toBe(1)
    expect(compareXenonExecutableExpectancy(tight, shallow)).toBe(1)

    // Identical executableNet / stopLoss ratio (10:1) breaks tie by larger executableNetMicros.
    const small = { ...tight, stopLossMicros: 100n, executableNetMicros: 1_000n }
    const large = { ...tight, stopLossMicros: 200n, executableNetMicros: 2_000n }
    expect(compareXenonExecutableExpectancy(large, small)).toBe(1)
    expect(compareXenonExecutableExpectancy(small, large)).toBe(-1)
    expect(compareXenonExecutableExpectancy(large, large)).toBe(0)

    const agg = aggregateXenonExecutableExpectancy([tight, wide])!
    expect(agg.shares).toBe(200n)
    expect(agg.stopLossMicros).toBe(340_000_000n)
    expect(agg.executableNetMicros).toBe(tight.executableNetMicros + wide.executableNetMicros)
  })
})

import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevEntryExclusion } from './batch'
import { decideJevEntry } from './decision'
import { evaluateJevEntryEvidenceDrift } from './entry-invalidation'
import { jevEntryQuoteIsFresh } from './exit'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry, JevAwaitingEvidence } from './runtime'
import { jevTradeAnchoredQuoteExclusion } from './trading-signals'
import { protectiveStopLimitSlippageBps, v58SafetyTakeProfitBps } from './v47-equity-policy'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { fundXenonEntry, type FundedXenonEntry, type XenonFundingObservation } from './xenon-orders'
import { originatingXenonDecisionMinute } from './xenon-signals'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
} from './xenon-risk.test-support'

const PINNED_V59_POLICY_HASH = '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89'
const PINNED_V60_POLICY_HASH = '1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab'

const makeV60Fixture = (options?: {
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly trending?: boolean
  readonly decliningP2?: boolean
  readonly priceUsd?: number
  readonly originPriceUsd?: number
  readonly barVolume?: number
  readonly bidPrice?: number
  readonly askPrice?: number
  readonly bidSize?: number
  readonly askSize?: number
  readonly tradePrice?: number
  readonly tradeAgeMs?: number
  readonly omitTrades?: boolean
  readonly quoteEventAt?: string
  readonly quoteIngestedAt?: string
  readonly symbolOverride?: string
  readonly protocolOverrides?: Partial<ReturnType<typeof nativeJevMarketInputs>['protocol']>
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
}) => {
  const minute = options?.minute ?? 180
  const document = candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const priceUsd = options?.priceUsd ?? 100
  const originPriceUsd = options?.originPriceUsd ?? priceUsd
  const shortAllowed = options?.shortAllowed ?? true
  const trending = options?.trending ?? true
  const decliningP2 = options?.decliningP2 ?? false
  const barVolume = options?.barVolume ?? 500_000
  const targetSymbol = options?.symbolOverride ?? 'QQQ'
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positionsObservedAt: observedAt,
    ordersObservedAt: observedAt,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...basePortfolio,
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
  const { protocol: baseProtocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const protocol =
    options?.protocolOverrides === undefined ? baseProtocol : { ...baseProtocol, ...options.protocolOverrides }
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    priceUsd,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    let close = priceUsd
    if (decliningP2) {
      close = barMinute <= origin - 30 ? Number((originPriceUsd * 1.004).toFixed(4)) : originPriceUsd
    } else if (barMinute === origin - 30) {
      close = Number((originPriceUsd * 0.998).toFixed(4))
    } else if (barMinute === origin) {
      close = originPriceUsd
    } else {
      close = priceUsd
    }
    return {
      ...bar,
      open: close,
      close,
      high: Number((close + 0.05).toFixed(4)),
      low: Number((close - 0.05).toFixed(4)),
      vwap: close,
      volume: barVolume,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => {
    if (quote.symbol !== targetSymbol) {
      return {
        ...quote,
        bidPrice: Number((priceUsd - 0.02).toFixed(4)),
        askPrice: Number((priceUsd + 0.02).toFixed(4)),
        bidSize: 5_000,
        askSize: 5_000,
      }
    }
    return {
      ...quote,
      bidPrice: options?.bidPrice ?? Number((priceUsd - 0.02).toFixed(4)),
      askPrice: options?.askPrice ?? Number((priceUsd + 0.02).toFixed(4)),
      bidSize: options?.bidSize ?? 5_000,
      askSize: options?.askSize ?? 5_000,
      ...(options?.quoteEventAt === undefined ? {} : { eventAt: options.quoteEventAt }),
      ...(options?.quoteIngestedAt === undefined ? {} : { ingestedAt: options.quoteIngestedAt }),
    }
  })
  const tradeEventAt =
    options?.tradeAgeMs === undefined ? undefined : new Date(Date.parse(observedAt) - options.tradeAgeMs).toISOString()
  const rawTrades = options?.omitTrades
    ? raw.trades.filter((trade) => trade.symbol !== targetSymbol)
    : raw.trades.map((trade) => {
        if (trade.symbol !== targetSymbol) return { ...trade, price: priceUsd }
        return {
          ...trade,
          price: options?.tradePrice ?? priceUsd,
          ...(tradeEventAt === undefined ? {} : { eventAt: tradeEventAt, ingestedAt: tradeEventAt }),
        }
      })
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    trending,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    minute,
    origin,
    openMs,
    observedAt,
    accountId,
    calendar,
    portfolio,
    protocol,
    snapshot,
    draft,
    observation,
    owned,
    equityShortEligibility,
  }
}

const makeOrder = (input: {
  readonly protocol: ReturnType<typeof makeV60Fixture>['protocol']
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly refPriceUsd: number
  readonly stopBps: number
  readonly notionalMicros?: bigint
  readonly tag?: XenonPlannedEnterOrder['tag']
}): XenonPlannedEnterOrder => {
  const bracketMicros = planXenonProtectiveBracket({
    symbol: input.symbol,
    side: input.side,
    refPriceMicros: usdToMicros(input.refPriceUsd),
    stopBps: input.stopBps,
    stopLimitSlippageBps: protectiveStopLimitSlippageBps(input.protocol),
    entryLimitSlippageBps: 10,
    safetyTakeProfitBps: v58SafetyTakeProfitBps,
  })!
  const notionalMicros = input.notionalMicros ?? 20_000_000_000n
  return {
    action: 'ENTER',
    symbol: input.symbol,
    side: input.side,
    notionalMicros,
    notionalUsd: Number(notionalMicros) / 1_000_000,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: 149,
    tag: input.tag ?? 'P2_MID_ETF',
    bracketMicros,
  }
}

const fundingObs = (fixture: ReturnType<typeof makeV60Fixture>): XenonFundingObservation => ({
  protocol: fixture.protocol,
  snapshot: fixture.snapshot,
  portfolio: fixture.portfolio,
  equityShortEligibility: fixture.equityShortEligibility,
})

const entryPriceOf = (funded: FundedXenonEntry): bigint =>
  BigInt(
    'minimumEntryPriceMicros' in funded.exitPlan.levels
      ? funded.exitPlan.levels.minimumEntryPriceMicros
      : funded.exitPlan.levels.maximumEntryPriceMicros,
  )

const runV60Target = async (fixture: ReturnType<typeof makeV60Fixture>) => {
  const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
  return Result.getOrThrow(
    decideJevEntry(
      {
        observation: fixture.observation.payload,
        batchPlan: batch.plan,
        batchResult: batch.batchResult,
        decidedAt: batch.decidedAt,
      },
      { featureFlags: TRIPLE_RISK_FLAGS },
    ),
  )
}

describe('V60 policy hash invariance', () => {
  test('preserves pinned v59 and v60 equity policy hashes', () => {
    expect(v59EquityPolicyHash).toBe(PINNED_V59_POLICY_HASH)
    expect(v60EquityPolicyHash).toBe(PINNED_V60_POLICY_HASH)
  })
})

describe('V60 fundXenonEntry executable price and stop integrity', () => {
  test('rejects LONG when 15s-old trade sits above a tight quote that dropped near or past the stop', () => {
    for (const stopBps of [95, 85] as const) {
      const fixture = makeV60Fixture({
        minute: 180,
        priceUsd: 100,
        bidPrice: 99.1,
        askPrice: 99.12,
        tradePrice: 100,
        tradeAgeMs: 15_000,
      })
      const order = makeOrder({ protocol: fixture.protocol, symbol: 'QQQ', side: 'LONG', refPriceUsd: 100, stopBps })
      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      )
      expect(funded).toBeNull()
    }
  })

  test('rejects SHORT when 15s-old trade sits below a tight quote that rose near or past the stop', () => {
    for (const stopBps of [95, 85] as const) {
      const fixture = makeV60Fixture({
        minute: 180,
        priceUsd: 100,
        decliningP2: true,
        bidPrice: 100.88,
        askPrice: 100.9,
        tradePrice: 100,
        tradeAgeMs: 15_000,
      })
      const order = makeOrder({ protocol: fixture.protocol, symbol: 'QQQ', side: 'SHORT', refPriceUsd: 100, stopBps })
      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      )
      expect(funded).toBeNull()
    }
  })

  test('rejects non-marketable runaway tight quotes instead of bypassing grace anti-chase with an old trade', () => {
    const longFixture = makeV60Fixture({
      minute: 181,
      priceUsd: 100,
      originPriceUsd: 100,
      bidPrice: 100.38,
      askPrice: 100.4,
      tradePrice: 100,
      tradeAgeMs: 15_000,
    })
    const longOrder = makeOrder({
      protocol: longFixture.protocol,
      symbol: 'QQQ',
      side: 'LONG',
      refPriceUsd: 100,
      stopBps: 150,
    })
    expect(
      Result.getOrThrow(
        fundXenonEntry(fundingObs(longFixture), longOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 181,
          originatingMinute: 180,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      ),
    ).toBeNull()

    const shortFixture = makeV60Fixture({
      minute: 181,
      priceUsd: 100,
      originPriceUsd: 100,
      decliningP2: true,
      bidPrice: 99.6,
      askPrice: 99.62,
      tradePrice: 100,
      tradeAgeMs: 15_000,
    })
    const shortOrder = makeOrder({
      protocol: shortFixture.protocol,
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100,
      stopBps: 150,
    })
    expect(
      Result.getOrThrow(
        fundXenonEntry(fundingObs(shortFixture), shortOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 181,
          originatingMinute: 180,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      ),
    ).toBeNull()
  })

  test('retains a marketable limit inside both the trade and current quote budgets on a small pullback', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fixture = makeV60Fixture({
        minute: 180,
        priceUsd: 100,
        decliningP2: short,
        bidPrice: short ? 100 : 99.98,
        askPrice: short ? 100.02 : 100,
        tradePrice: short ? 99.99 : 100.01,
        tradeAgeMs: 2_000,
      })
      const order = makeOrder({ protocol: fixture.protocol, symbol: 'QQQ', side, refPriceUsd: 100, stopBps: 150 })
      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      )
      expect(funded).not.toBeNull()
      expect(entryPriceOf(funded!)).toBe(short ? 99_900_000n : 100_100_000n)
    }
  })

  test('admits favorable pullback on tight quote with out-of-envelope trade clamped to live executable touch', () => {
    const longFixture = makeV60Fixture({
      minute: 180,
      priceUsd: 100,
      bidPrice: 99.5,
      askPrice: 99.52,
      tradePrice: 100,
      tradeAgeMs: 15_000,
    })
    const longOrder = makeOrder({
      protocol: longFixture.protocol,
      symbol: 'QQQ',
      side: 'LONG',
      refPriceUsd: 100,
      stopBps: 150,
    })
    const longFunded = Result.getOrThrow(
      fundXenonEntry(fundingObs(longFixture), longOrder, () => 1_000n, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: longFixture.minute,
        originatingMinute: longFixture.origin,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: 5_000_000_000n,
        buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
      }),
    )
    expect(longFunded).not.toBeNull()
    expect(entryPriceOf(longFunded!)).toBe(99_520_000n)

    const shortFixture = makeV60Fixture({
      minute: 180,
      priceUsd: 100,
      decliningP2: true,
      bidPrice: 100.48,
      askPrice: 100.5,
      tradePrice: 100,
      tradeAgeMs: 15_000,
    })
    const shortOrder = makeOrder({
      protocol: shortFixture.protocol,
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100,
      stopBps: 150,
    })
    const shortFunded = Result.getOrThrow(
      fundXenonEntry(fundingObs(shortFixture), shortOrder, () => 1_000n, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: shortFixture.minute,
        originatingMinute: shortFixture.origin,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: 5_000_000_000n,
        buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
      }),
    )
    expect(shortFunded).not.toBeNull()
    expect(entryPriceOf(shortFunded!)).toBe(100_480_000n)
  })

  test('quantizes sub-cent tight quote touch outward and enforces 15bp stop distance on quantized entry', () => {
    const longOk = makeV60Fixture({
      minute: 180,
      priceUsd: 100,
      bidPrice: 99.98,
      askPrice: 100.004,
      tradePrice: 100,
      tradeAgeMs: 15_000,
    })
    const longOkOrder = makeOrder({
      protocol: longOk.protocol,
      symbol: 'QQQ',
      side: 'LONG',
      refPriceUsd: 100,
      stopBps: 150,
    })
    const longOkFunded = Result.getOrThrow(
      fundXenonEntry(fundingObs(longOk), longOkOrder, () => 1_000n, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: longOk.minute,
        originatingMinute: longOk.origin,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: 5_000_000_000n,
        buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
      }),
    )
    expect(longOkFunded).not.toBeNull()
    expect(entryPriceOf(longOkFunded!)).toBe(100_010_000n)

    const shortOk = makeV60Fixture({
      minute: 180,
      priceUsd: 100,
      decliningP2: true,
      bidPrice: 99.996,
      askPrice: 100.02,
      tradePrice: 100,
      tradeAgeMs: 15_000,
    })
    const shortOkOrder = makeOrder({
      protocol: shortOk.protocol,
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100,
      stopBps: 150,
    })
    const shortOkFunded = Result.getOrThrow(
      fundXenonEntry(fundingObs(shortOk), shortOkOrder, () => 1_000n, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: shortOk.minute,
        originatingMinute: shortOk.origin,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: 5_000_000_000n,
        buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
      }),
    )
    expect(shortOkFunded).not.toBeNull()
    expect(entryPriceOf(shortOkFunded!)).toBe(99_990_000n)

    const longThin = makeV60Fixture({
      minute: 180,
      priceUsd: 100.02,
      bidPrice: 99.98,
      askPrice: 100.004,
      tradePrice: 100.02,
      tradeAgeMs: 15_000,
    })
    const longThinOrder = makeOrder({
      protocol: longThin.protocol,
      symbol: 'QQQ',
      side: 'LONG',
      refPriceUsd: 100.02,
      stopBps: 15,
    })
    expect(
      Result.getOrThrow(
        fundXenonEntry(fundingObs(longThin), longThinOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: longThin.minute,
          originatingMinute: longThin.origin,
          originatingBarCloseMicros: usdToMicros(100.02),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      ),
    ).toBeNull()

    const shortThin = makeV60Fixture({
      minute: 180,
      priceUsd: 99.98,
      decliningP2: true,
      bidPrice: 99.996,
      askPrice: 100.02,
      tradePrice: 99.98,
      tradeAgeMs: 15_000,
    })
    const shortThinOrder = makeOrder({
      protocol: shortThin.protocol,
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 99.98,
      stopBps: 15,
    })
    expect(
      Result.getOrThrow(
        fundXenonEntry(fundingObs(shortThin), shortThinOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: shortThin.minute,
          originatingMinute: shortThin.origin,
          originatingBarCloseMicros: usdToMicros(99.98),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      ),
    ).toBeNull()
  })

  test('rejects tight-quote no-trade fallback when the closing side has already crossed the stop', () => {
    const longFixture = makeV60Fixture({
      minute: 180,
      priceUsd: 100,
      bidPrice: 99.84,
      askPrice: 99.88,
      omitTrades: true,
    })
    const longOrder = makeOrder({
      protocol: longFixture.protocol,
      symbol: 'QQQ',
      side: 'LONG',
      refPriceUsd: 100,
      stopBps: 15,
    })
    expect(
      Result.getOrThrow(
        fundXenonEntry(fundingObs(longFixture), longOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: longFixture.minute,
          originatingMinute: longFixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      ),
    ).toBeNull()

    const shortFixture = makeV60Fixture({
      minute: 180,
      priceUsd: 100,
      decliningP2: true,
      bidPrice: 100.12,
      askPrice: 100.16,
      omitTrades: true,
    })
    const shortOrder = makeOrder({
      protocol: shortFixture.protocol,
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100,
      stopBps: 15,
    })
    expect(
      Result.getOrThrow(
        fundXenonEntry(fundingObs(shortFixture), shortOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: shortFixture.minute,
          originatingMinute: shortFixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      ),
    ).toBeNull()
  })

  test('rejects wide-IEX recovered quotes with zero displayed size on V60', () => {
    for (const [bidSize, askSize] of [
      [0, 5_000],
      [5_000, 0],
    ] as const) {
      const fixture = makeV60Fixture({
        minute: 180,
        priceUsd: 100,
        bidPrice: 99.3,
        askPrice: 100.7,
        bidSize,
        askSize,
        tradePrice: 100,
      })
      const order = makeOrder({
        protocol: fixture.protocol,
        symbol: 'QQQ',
        side: 'LONG',
        refPriceUsd: 100,
        stopBps: 150,
      })
      expect(
        Result.getOrThrow(
          fundXenonEntry(fundingObs(fixture), order, () => 1_000n, {
            executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
            minute: fixture.minute,
            originatingMinute: fixture.origin,
            originatingBarCloseMicros: usdToMicros(100),
            featureFlags: TRIPLE_RISK_FLAGS,
            remainingOpenRiskMicros: 5_000_000_000n,
            buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
          }),
        ),
      ).toBeNull()
    }
  })

  test('returns null cleanly when fees erode target profit on LONG and SHORT', () => {
    const baseModel = makeV60Fixture().protocol.executionModel
    const highFeeExecutionModel = {
      ...baseModel,
      fees: {
        ...baseModel.fees,
        commissionBps: 900,
      },
    }
    for (const side of ['LONG', 'SHORT'] as const) {
      const fixture = makeV60Fixture({
        minute: 180,
        priceUsd: 100,
        decliningP2: side === 'SHORT',
      })
      const highFeeProtocol = { ...fixture.protocol, executionModel: highFeeExecutionModel }
      const order = makeOrder({ protocol: highFeeProtocol, symbol: 'QQQ', side, refPriceUsd: 100, stopBps: 150 })
      const result = fundXenonEntry({ ...fundingObs(fixture), protocol: highFeeProtocol }, order, () => 1_000n, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: fixture.minute,
        originatingMinute: fixture.origin,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: 5_000_000_000n,
        buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
      })
      expect(Result.isSuccess(result)).toBe(true)
      expect(Result.getOrThrow(result)).toBeNull()
    }
  })
})

describe('Stale, future, and inverted-provenance quote guards', () => {
  test('jevEntryQuoteIsFresh rejects future and inverted ingestedAt timestamps', () => {
    const observedAt = '2026-09-04T14:30:32.000Z'
    const eventAt = '2026-09-04T14:30:28.000Z'
    expect(jevEntryQuoteIsFresh({ eventAt, ingestedAt: '2026-09-04T14:30:29.000Z' }, observedAt, 10_000)).toBe(true)
    expect(jevEntryQuoteIsFresh({ eventAt, ingestedAt: '2026-09-04T14:30:32.001Z' }, observedAt, 10_000)).toBe(false)
    expect(jevEntryQuoteIsFresh({ eventAt, ingestedAt: '2026-09-04T14:30:27.999Z' }, observedAt, 10_000)).toBe(false)
  })

  test('jevTradeAnchoredQuoteExclusion rejects stale, future, and inverted tight quotes', () => {
    const base = makeV60Fixture({ minute: 180, priceUsd: 100 })
    const obsMs = Date.parse(base.observedAt)
    const fresh = base.snapshot.latestQuotes['QQQ']!
    expect(Result.getOrThrow(jevTradeAnchoredQuoteExclusion({ snapshot: base.snapshot, symbol: 'QQQ' }))).toBeNull()

    for (const badQuote of [
      { ...fresh, eventAt: new Date(obsMs - 60_000).toISOString(), ingestedAt: new Date(obsMs - 59_000).toISOString() },
      { ...fresh, eventAt: new Date(obsMs + 1_000).toISOString(), ingestedAt: new Date(obsMs + 1_000).toISOString() },
      { ...fresh, eventAt: new Date(obsMs - 1_000).toISOString(), ingestedAt: new Date(obsMs + 1_000).toISOString() },
      { ...fresh, eventAt: new Date(obsMs - 1_000).toISOString(), ingestedAt: new Date(obsMs - 2_000).toISOString() },
    ]) {
      const snap = {
        ...base.snapshot,
        latestQuotes: { ...base.snapshot.latestQuotes, QQQ: badQuote },
      }
      expect(Result.getOrThrow(jevTradeAnchoredQuoteExclusion({ snapshot: snap, symbol: 'QQQ' }))).toBe(
        JevEntryExclusion.Spread,
      )
    }
  })

  test('evaluateJevEntryEvidenceDrift rejects stale tight quote anchors and enforces executable-side chase', () => {
    const fixture = makeV60Fixture({ minute: 180, priceUsd: 100 })
    const obsAt = fixture.observedAt
    const obsMs = Date.parse(obsAt)
    const baseQuote = fixture.snapshot.latestQuotes['QQQ']!
    const staleQuote = {
      ...baseQuote,
      eventAt: new Date(obsMs - 60_000).toISOString(),
      ingestedAt: new Date(obsMs - 59_000).toISOString(),
      bidPrice: 99.99,
      askPrice: 100.01,
    }
    const missingAnchor = Result.getOrThrow(
      evaluateJevEntryEvidenceDrift({
        short: false,
        maximumChaseDriftBps: 10,
        maximumReversalDriftBps: null,
        observationQuote: staleQuote,
        pricingQuote: baseQuote,
        observationObservedAt: obsAt,
        observationMaximumQuoteAgeMs: 10_000,
        pricingObservedAt: obsAt,
        pricingMaximumQuoteAgeMs: 10_000,
        requireAnchors: true,
      }),
    )
    expect(missingAnchor.valid).toBe(false)
    expect(missingAnchor.kind).toBe('MISSING_DRIFT_ANCHOR')
    expect(missingAnchor.observationAnchorKind).toBeNull()

    const fallbackTrade = Result.getOrThrow(
      evaluateJevEntryEvidenceDrift({
        short: false,
        maximumChaseDriftBps: 10,
        maximumReversalDriftBps: null,
        observationQuote: staleQuote,
        pricingQuote: baseQuote,
        observationTradeMicros: 100_000_000n,
        observationObservedAt: obsAt,
        observationMaximumQuoteAgeMs: 10_000,
        pricingObservedAt: obsAt,
        pricingMaximumQuoteAgeMs: 10_000,
        requireAnchors: true,
      }),
    )
    expect(fallbackTrade.valid).toBe(true)
    expect(fallbackTrade.observationAnchorKind).toBe('fresh-trade')

    const wideObs = { ...baseQuote, bidPrice: 99.1, askPrice: 100.9 }
    const tightLongChase = { ...baseQuote, bidPrice: 100.08, askPrice: 100.12 }
    const chaseFail = Result.getOrThrow(
      evaluateJevEntryEvidenceDrift({
        short: false,
        maximumChaseDriftBps: 10,
        maximumReversalDriftBps: null,
        observationQuote: wideObs,
        pricingQuote: tightLongChase,
        observationTradeMicros: 100_000_000n,
        enforcePricingExecutableChase: true,
      }),
    )
    expect(chaseFail.valid).toBe(false)
    expect(chaseFail.kind).toBe('POST_OBSERVATION_CHASE')

    const tightLongOk = { ...baseQuote, bidPrice: 100.02, askPrice: 100.06 }
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: null,
          observationQuote: wideObs,
          pricingQuote: tightLongOk,
          observationTradeMicros: 100_000_000n,
          enforcePricingExecutableChase: true,
        }),
      ).valid,
    ).toBe(true)
  })
})

describe('V60 compileJevEntry stop floor, spread-crossed target, freshness, and wide-to-tight chase', () => {
  test('LONG P2 rejects hair-trigger stop, spread-crossed target, stale quote, and wide-to-tight chase', async () => {
    const fixture = makeScaleFixture({ minute: 180, shortAllowed: false, barVolume: 500_000 })
    const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
    const target = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const sym = target.selectedSymbols[0]!
    expect(sym).toBeDefined()
    const plan = target.exitPolicy.plans[sym]!
    const baseQuote = fixture.snapshot.latestQuotes[sym]!
    const obsMs = Date.parse(fixture.observedAt)
    const stop = Number(plan.levels.stopPriceMicros) / 1_000_000
    const profit = Number(plan.levels.profitLimitPriceMicros) / 1_000_000

    // 1. Hair-trigger stop (8bp above stop, bid > stop, < 15bp min effective stop distance)
    const hairObs = {
      ...fixture.snapshot,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [sym]: { ...baseQuote, bidPrice: stop + 0.05, askPrice: stop + 0.08 },
      },
    }
    const hairRes = compileJevEntry(target, hairObs, hairObs)
    expect(Result.isFailure(hairRes)).toBe(true)
    if (Result.isFailure(hairRes)) {
      expect(hairRes.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (hairRes.failure instanceof JevAwaitingEvidence) {
        expect(hairRes.failure.message).toContain('effective stop distance below minimum')
      }
    }

    // 2. Spread-crossed profit target (bid < target <= ask)
    const targetObs = {
      ...fixture.snapshot,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [sym]: { ...baseQuote, bidPrice: profit - 0.02, askPrice: profit + 0.01 },
      },
    }
    const targetRes = compileJevEntry(target, targetObs, targetObs)
    expect(Result.isFailure(targetRes)).toBe(true)
    if (Result.isFailure(targetRes)) {
      expect(targetRes.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (targetRes.failure instanceof JevAwaitingEvidence) {
        expect(targetRes.failure.message).toContain('profit target already reached')
      }
    }

    // 3. Stale and inverted-provenance quotes rejected on non-EntryPricing snapshot purpose as well
    const { purpose: _omittedPurpose, ...manifestWithoutPurpose } = fixture.snapshot.manifest
    const invertedPricing = {
      ...fixture.snapshot,
      manifest: manifestWithoutPurpose,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [sym]: {
          ...baseQuote,
          eventAt: new Date(obsMs - 1_000).toISOString(),
          ingestedAt: new Date(obsMs - 2_000).toISOString(),
        },
      },
    }
    const staleRes = compileJevEntry(target, fixture.snapshot, invertedPricing)
    expect(Result.isFailure(staleRes)).toBe(true)
    if (Result.isFailure(staleRes)) {
      expect(staleRes.failure).toBeInstanceOf(JevAwaitingEvidence)
    }

    // 4. Wide-obs -> tight-pricing executable chase (mid +9.98bp <= 10bp, executable ask +11.98bp > 10bp)
    const wideObs = {
      ...fixture.snapshot,
      latestQuotes: { ...fixture.snapshot.latestQuotes, [sym]: { ...baseQuote, bidPrice: 99.3, askPrice: 101.1 } },
      trades: fixture.snapshot.trades.map((t) => (t.symbol === sym ? { ...t, price: 100.2 } : t)),
    }
    const tightChase = {
      ...fixture.snapshot,
      latestQuotes: { ...fixture.snapshot.latestQuotes, [sym]: { ...baseQuote, bidPrice: 100.28, askPrice: 100.32 } },
    }
    const chaseRes = compileJevEntry(target, wideObs, tightChase)
    expect(Result.isFailure(chaseRes)).toBe(true)
    if (Result.isFailure(chaseRes)) {
      expect(chaseRes.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (chaseRes.failure instanceof JevAwaitingEvidence) {
        expect(chaseRes.failure.message).toContain('POST_OBSERVATION_CHASE')
      }
    }

    // 5. True-positive wide-obs -> tight-pricing (+5.99bp executable ask <= 10bp) succeeds
    const tightOk = {
      ...fixture.snapshot,
      latestQuotes: { ...fixture.snapshot.latestQuotes, [sym]: { ...baseQuote, bidPrice: 100.22, askPrice: 100.26 } },
    }
    expect(Result.isSuccess(compileJevEntry(target, wideObs, tightOk))).toBe(true)
  })

  test('SHORT P2 rejects hair-trigger stop, spread-crossed target, and wide-to-tight chase with true positive', async () => {
    const fixture = makeV60Fixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      priceUsd: 100,
      originPriceUsd: 100,
      barVolume: 500_000,
    })
    const target = await runV60Target(fixture)
    const shortSym = target.selectedSymbols.find((s) => {
      const p = target.exitPolicy.plans[s]
      return p !== undefined && 'positionSide' in p.levels && p.levels.positionSide === 'SHORT'
    })
    expect(shortSym).toBeDefined()
    const sym = shortSym!
    const plan = target.exitPolicy.plans[sym]!
    const baseQuote = fixture.snapshot.latestQuotes[sym]!
    const stop = Number(plan.levels.stopPriceMicros) / 1_000_000
    const profit = Number(plan.levels.profitLimitPriceMicros) / 1_000_000

    // 1. Hair-trigger short stop (8bp below stop, ask < stop, < 15bp min effective stop distance)
    const hairObs = {
      ...fixture.snapshot,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [sym]: { ...baseQuote, bidPrice: stop - 0.08, askPrice: stop - 0.05 },
      },
    }
    const hairRes = compileJevEntry(target, hairObs, hairObs)
    expect(Result.isFailure(hairRes)).toBe(true)
    if (Result.isFailure(hairRes)) {
      expect(hairRes.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (hairRes.failure instanceof JevAwaitingEvidence) {
        expect(hairRes.failure.message).toContain('effective stop distance below minimum')
      }
    }

    // 2. Spread-crossed profit target on short (bid <= target < ask)
    const targetObs = {
      ...fixture.snapshot,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [sym]: { ...baseQuote, bidPrice: profit - 0.01, askPrice: profit + 0.02 },
      },
    }
    const targetRes = compileJevEntry(target, targetObs, targetObs)
    expect(Result.isFailure(targetRes)).toBe(true)
    if (Result.isFailure(targetRes)) {
      expect(targetRes.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (targetRes.failure instanceof JevAwaitingEvidence) {
        expect(targetRes.failure.message).toContain('profit target already reached')
      }
    }

    // 3. Wide-obs -> tight-pricing short executable chase (mid -10.00bp <= 10bp, executable bid -12.00bp > 10bp)
    const wideObs = {
      ...fixture.snapshot,
      latestQuotes: { ...fixture.snapshot.latestQuotes, [sym]: { ...baseQuote, bidPrice: 99.1, askPrice: 100.9 } },
      trades: fixture.snapshot.trades.map((t) => (t.symbol === sym ? { ...t, price: 100 } : t)),
    }
    const tightShortChase = {
      ...fixture.snapshot,
      latestQuotes: { ...fixture.snapshot.latestQuotes, [sym]: { ...baseQuote, bidPrice: 99.88, askPrice: 99.92 } },
    }
    const chaseRes = compileJevEntry(target, wideObs, tightShortChase)
    expect(Result.isFailure(chaseRes)).toBe(true)
    if (Result.isFailure(chaseRes)) {
      expect(chaseRes.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (chaseRes.failure instanceof JevAwaitingEvidence) {
        expect(chaseRes.failure.message).toContain('POST_OBSERVATION_CHASE')
      }
    }

    // 4. True-positive wide-obs -> tight-pricing short (-6.00bp executable bid <= 10bp) succeeds
    const tightShortOk = {
      ...fixture.snapshot,
      latestQuotes: { ...fixture.snapshot.latestQuotes, [sym]: { ...baseQuote, bidPrice: 99.94, askPrice: 99.98 } },
    }
    expect(Result.isSuccess(compileJevEntry(target, wideObs, tightShortOk))).toBe(true)
  })
})

import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'

import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevCandidatePlanStatus } from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, loadNativeEntryObservation } from './runtime'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
  type ScaleFixtureOptions,
} from './xenon-risk.test-support'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

const buildCustomF3Fixture = (options: {
  readonly minute: number
  readonly prices: Readonly<Record<string, number>>
  readonly quoteOverrides?: Readonly<
    Record<string, { readonly bidSize: number; readonly askSize: number; readonly halfSpreadUsd?: number } | null>
  >
  readonly easyToBorrow?: Readonly<Record<string, boolean>>
  readonly defaultEasyToBorrow?: boolean
  readonly defaultBar0Price?: number
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly barVolume?: number
}) => {
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = '2026-09-04T13:30:00.000Z'
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (options.minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options.equityMicros ?? '93005280000'
  const buyingPowerMicros = options.buyingPowerMicros ?? '186010560000'

  const held = options.heldPositions ?? []
  const positions = held
    .map((p) => {
      const qty = BigInt(p.quantityAtoms)
      const price = BigInt(p.marketPriceMicros)
      const avgEntry = BigInt(p.averageEntryPriceMicros ?? p.marketPriceMicros)
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: avgEntry.toString(),
        costBasisMicros: ((qty * avgEntry) / quantityScale).toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: ((qty * price) / quantityScale).toString(),
        unrealizedPnlMicros: ((qty * (price - avgEntry)) / quantityScale).toString(),
        observedAt,
      }
    })
    .toSorted((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const baseFixture =
    held.length > 0
      ? makeScaleFixture({
          minute: options.minute,
          trending: false,
          flatWithDrift: 'up',
          equityMicros,
          buyingPowerMicros,
          heldPositions: held,
          ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
          protocolDocument: document,
          barVolume: options.barVolume ?? 50_000,
        })
      : undefined

  const brokerStateBase = baseFixture
    ? baseFixture.portfolio.brokerState
    : {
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
        orders: [],
        ordersObservedAt: observedAt,
        unknownOrderCount: 0,
      }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = baseFixture
    ? brokerStateBase
    : {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      }
  const portfolio = baseFixture
    ? baseFixture.portfolio
    : Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          brokerState,
          concurrentDisjointPositions: true,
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
  const priceFor = (sym: string) => options.prices[sym] ?? options.defaultBar0Price ?? 100
  const rawBars = raw.bars.map((bar) => {
    const px = priceFor(bar.symbol)
    const high = Math.max(100, px) + 0.05
    const low = Math.min(100, px) - 0.05
    return {
      ...bar,
      open: 100,
      close: px,
      high,
      low,
      vwap: Number(((high + low) / 2).toFixed(4)),
      volume: options.barVolume ?? 50_000,
    }
  })
  const rawQuotes = raw.quotes.flatMap((quote) => {
    const override = options.quoteOverrides?.[quote.symbol]
    if (override === null) return []
    const px = priceFor(quote.symbol)
    const half = override?.halfSpreadUsd ?? 0.01
    return [
      {
        ...quote,
        bidPrice: Number((px - half).toFixed(2)),
        askPrice: Number((px + half).toFixed(2)),
        bidSize: override?.bidSize ?? 5_000,
        askSize: override?.askSize ?? 5_000,
      },
    ]
  })
  const rawTrades = raw.trades.map((trade) => ({ ...trade, price: priceFor(trade.symbol) }))
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: rawBars,
      quotes: rawQuotes,
      trades: rawTrades,
    },
    query,
  )
  const { xenonHistory, equityShortEligibility: baseShortElig } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    options.defaultEasyToBorrow ?? false,
    false,
  )
  const equityShortEligibility = perSymbol((symbol) => ({
    ...baseShortElig[symbol]!,
    easyToBorrow: options.easyToBorrow?.[symbol] ?? options.defaultEasyToBorrow ?? false,
  }))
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
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    snapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    equityShortEligibility,
  }
}

const makeColdPricingSnapshot = (
  fixture: ReturnType<typeof makeScaleFixture>,
  symbol: string,
  refPx: number,
  decidedAt: string,
) => {
  const base = fixture.makePricingSnapshot([symbol], decidedAt)
  return {
    ...base,
    latestQuotes: {
      ...base.latestQuotes,
      [symbol]: {
        ...base.latestQuotes[symbol]!,
        bidPrice: Number((refPx - 0.02).toFixed(2)),
        askPrice: Number((refPx + 0.02).toFixed(2)),
        bidSize: 5_000,
        askSize: 5_000,
      },
    },
    trades: base.trades.map((trade) => (trade.symbol === symbol ? { ...trade, price: refPx } : trade)),
  }
}

describe('V60 observed F3_W1A pair balance, borrow eligibility, and 1-pair funding', () => {
  test('denied borrow with overlap conflict loads preflight eligibility, picks valid non-crossed pair, and cold-replays', async () => {
    // AAPL(+1.0) and NVDA(+0.5) are both borrowable; all lower-ranked names are denied borrow.
    // Old greedy long-first took [AAPL, NVDA] and emitted [] because no lower-ranked short was borrowable.
    const fixture = buildCustomF3Fixture({
      minute: 1,
      prices: { AAPL: 101.0, NVDA: 100.5, AMD: 99.8, MSFT: 99.2 },
      defaultEasyToBorrow: false,
      easyToBorrow: { AAPL: true, NVDA: true },
    })

    const requestedShortSymbols: string[][] = []
    await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.draft.identity.cycleId,
          authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
          protocol: fixture.protocol,
          portfolio: fixture.portfolio,
          xenonHistory: fixture.observation.payload.xenonHistory!,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.succeed(fixture.snapshot),
        (symbols) => {
          requestedShortSymbols.push([...symbols])
          return Effect.succeed(fixture.equityShortEligibility)
        },
        undefined,
        { featureFlags: OBSERVED_ON_FLAGS },
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    expect(requestedShortSymbols.flat()).toContain('NVDA')

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        eligibleCandidate: (sym, side) => side !== 'SHORT' || fixture.equityShortEligibility[sym]!.easyToBorrow,
      }),
    )
    expect(plan.fullOriginatingOrders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:AAPL',
      'F3_W1A_S:NVDA',
    ])

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(batch.calledSymbols.toSorted()).toEqual(['AAPL', 'NVDA'])
    expect(batch.calledSymbols.length).toBeLessThanOrEqual(4)

    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['AAPL'])
    expect(target.targetWeights['AAPL']!).toBeGreaterThan(0)

    const cold = JSON.parse(JSON.stringify(target)) as Record<string, unknown>
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(cold))).toBe(true)
    const pricing = makeColdPricingSnapshot(
      makeScaleFixture({ minute: 1, trending: false }),
      'AAPL',
      101.0,
      target.decidedAt,
    )
    const compiled = Result.getOrThrow(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(compiled.decision.selectedSymbols).toEqual(['AAPL'])
  })

  test('adverse cases: all borrow denied or only crossed shorts borrowable emit 0 orders and 0 Jev calls', async () => {
    const allDenied = buildCustomF3Fixture({
      minute: 1,
      prices: { AAPL: 101.0, NVDA: 100.5, AMD: 99.5, MSFT: 99.0 },
      defaultEasyToBorrow: false,
    })
    const deniedBatch = await buildBatchResultForFixture(allDenied, OBSERVED_ON_FLAGS)
    expect(deniedBatch.calledSymbols).toEqual([])
    expect(
      Result.getOrThrow(decideJevEntry(deniedBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS })).selectedSymbols,
    ).toEqual([])

    const onlyCrossed = buildCustomF3Fixture({
      minute: 1,
      prices: { AAPL: 101.0, NVDA: 100.5, AMD: 99.8, MSFT: 99.2 },
      defaultEasyToBorrow: false,
      easyToBorrow: { AAPL: true },
      quoteOverrides: {
        AAPL: { bidSize: 5_000, askSize: 10 }, // AAPL SHORT-only, highest score -> crossed against every LONG
      },
    })
    const crossedBatch = await buildBatchResultForFixture(onlyCrossed, OBSERVED_ON_FLAGS)
    expect(crossedBatch.calledSymbols).toEqual([])
    expect(
      Result.getOrThrow(decideJevEntry(crossedBatch.evidence, { featureFlags: OBSERVED_ON_FLAGS })).selectedSymbols,
    ).toEqual([])
  })

  test('V60 3x observed F3_W1A funds full 1-pair size under 2x BP instead of shrinking for an unfillable 2nd pair', async () => {
    // At equity $93,005.28 with 3x sizing (f3EquityCapUsd=$63k, per-order 210bp risk budget=$1,953.11):
    // 4 legs need ~$315k BP; 2 legs need ~$157.5k BP; 2x margin BP is $186,010.56.
    // Old 4-leg funding shrank L1 to ~59% ($37.2k) to reserve BP for an unfillable 2nd pair.
    const opening: ScaleFixtureOptions = {
      minute: 1,
      trending: false,
      flatWithDrift: 'up',
      initialHalfSpreadUsd: 0.01,
      barVolume: 50_000,
      buyingPowerMicros: '186010560000',
    }
    const fixture = makeScaleFixture(opening)
    const planned = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    ).fullOriginatingOrders.filter((o) => o.action === 'ENTER')
    expect(planned).toHaveLength(2)

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(batch.calledSymbols).toHaveLength(2)

    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(target.selectedSymbols).toHaveLength(1)
    const firstSym = target.selectedSymbols[0]!
    const firstPlan = target.exitPolicy.plans[firstSym]!
    const firstShares = BigInt(firstPlan.maximumQuantityAtoms) / quantityScale
    const firstEntryMicros = BigInt(
      'minimumEntryPriceMicros' in firstPlan.levels
        ? firstPlan.levels.minimumEntryPriceMicros
        : firstPlan.levels.maximumEntryPriceMicros,
    )
    const perOrderBudgetMicros = (93_005_280_000n * 210n) / 10_000n
    const firstLoss =
      'collateralMicros' in firstPlan
        ? -BigInt(firstPlan.estimatedStopPnlMicros)
        : BigInt(firstPlan.acquisitionCostMicros) - BigInt(firstPlan.estimatedStopNetMicros)
    // Must stay near the 210bp per-order risk budget (full 1-pair size, matched to partner), NOT shrunk to ~59% for 4 legs.
    expect(firstShares).toBeGreaterThan(550n)
    expect(firstLoss).toBeLessThanOrEqual(perOrderBudgetMicros)
    expect(firstLoss).toBeGreaterThan((perOrderBudgetMicros * 99n) / 100n)

    // If the sole primary SHORT leg is Jev-vetoed, no orphan LONG is submitted.
    const primaryShort = planned.find((o) => o.tag === 'F3_W1A_S')!.symbol
    const backupBatch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      vetoSymbols: new Set([primaryShort]),
    })
    const backupTarget = Result.getOrThrow(
      decideJevEntry(backupBatch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    expect(backupTarget.selectedSymbols).toEqual([])

    // m=2 with firstSym filled completes the pair with full 1-pair size and calls only the single missing leg.
    const m2Fixture = makeScaleFixture({
      ...opening,
      minute: 2,
      xenonFilledSymbols: [firstSym],
      heldPositions: [
        {
          symbol: firstSym,
          quantityAtoms: firstPlan.maximumQuantityAtoms,
          averageEntryPriceMicros: firstEntryMicros.toString(),
          marketPriceMicros: firstEntryMicros.toString(),
          stopPriceMicros: firstPlan.levels.stopPriceMicros,
          stopLimitPriceMicros: firstPlan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: firstPlan.levels.profitLimitPriceMicros,
        },
      ],
    })
    const m2Batch = await buildBatchResultForFixture(m2Fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(m2Batch.calledSymbols).toEqual([primaryShort])
    const m2Target = Result.getOrThrow(decideJevEntry(m2Batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(m2Target.selectedSymbols).toHaveLength(1)
    const secondSym = m2Target.selectedSymbols[0]!
    expect(m2Target.targetWeights[secondSym]!).toBeLessThan(0)
    const secondPlan = m2Target.exitPolicy.plans[secondSym]!
    const secondShares = BigInt(secondPlan.maximumQuantityAtoms) / quantityScale
    const secondEntryMicros = BigInt(
      'minimumEntryPriceMicros' in secondPlan.levels
        ? secondPlan.levels.minimumEntryPriceMicros
        : secondPlan.levels.maximumEntryPriceMicros,
    )
    const secondLoss =
      'collateralMicros' in secondPlan
        ? -BigInt(secondPlan.estimatedStopPnlMicros)
        : BigInt(secondPlan.acquisitionCostMicros) - BigInt(secondPlan.estimatedStopNetMicros)
    expect(secondShares).toBeGreaterThan(550n)
    expect(secondLoss).toBeLessThanOrEqual(perOrderBudgetMicros)
    // Matched to held leg-1 dollars rather than inflating up to the leg-2 stop-limit risk cap.
    const firstNotional = firstShares * firstEntryMicros
    const secondNotional = secondShares * secondEntryMicros
    const notionalGap = firstNotional > secondNotional ? firstNotional - secondNotional : secondNotional - firstNotional
    expect(notionalGap).toBeLessThanOrEqual(firstEntryMicros > secondEntryMicros ? firstEntryMicros : secondEntryMicros)

    // m=3 (lastTick) with balanced pair [firstSym, secondSym] emits 0 orders and 0 Jev calls.
    const m3Balanced = makeScaleFixture({
      ...opening,
      minute: 3,
      xenonFilledSymbols: [firstSym, secondSym],
      heldPositions: [
        {
          symbol: firstSym,
          quantityAtoms: firstPlan.maximumQuantityAtoms,
          averageEntryPriceMicros: firstEntryMicros.toString(),
          marketPriceMicros: firstEntryMicros.toString(),
          stopPriceMicros: firstPlan.levels.stopPriceMicros,
          stopLimitPriceMicros: firstPlan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: firstPlan.levels.profitLimitPriceMicros,
        },
        {
          symbol: secondSym,
          quantityAtoms: `-${secondPlan.maximumQuantityAtoms}`,
          averageEntryPriceMicros: secondEntryMicros.toString(),
          marketPriceMicros: secondEntryMicros.toString(),
          stopPriceMicros: secondPlan.levels.stopPriceMicros,
          stopLimitPriceMicros: secondPlan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: secondPlan.levels.profitLimitPriceMicros,
        },
      ],
    })
    const m3BalancedBatch = await buildBatchResultForFixture(m3Balanced, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(m3BalancedBatch.calledSymbols).toEqual([])
    expect(
      Result.getOrThrow(decideJevEntry(m3BalancedBatch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
        .selectedSymbols,
    ).toEqual([])
  })

  test('partial fills complete on m=2 and last tick m=3 even when only 1 opposite leg remains and held quote is missing', async () => {
    const partialLongQty = (100n * quantityScale).toString()
    const partialShortQty = (-100n * quantityScale).toString()

    // Partial LONG fill of AAPL completed by sole eligible SHORT NVDA on m=3 (lastTick) while AAPL quote is absent.
    const longHeldM3 = buildCustomF3Fixture({
      minute: 3,
      prices: { AAPL: 101.0, NVDA: 99.2 },
      quoteOverrides: { AAPL: null },
      defaultEasyToBorrow: false,
      easyToBorrow: { NVDA: true },
      xenonFilledSymbols: ['AAPL'],
      heldPositions: [
        {
          symbol: 'AAPL',
          quantityAtoms: partialLongQty,
          averageEntryPriceMicros: '101000000',
          marketPriceMicros: '101000000',
          stopPriceMicros: '97970000',
          stopLimitPriceMicros: '97770000',
          profitLimitPriceMicros: '116150000',
        },
      ],
    })
    const longM3Batch = await buildBatchResultForFixture(longHeldM3, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(longM3Batch.calledSymbols).toEqual(['NVDA'])
    const longM3Target = Result.getOrThrow(
      decideJevEntry(longM3Batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    expect(longM3Target.selectedSymbols).toEqual(['NVDA'])
    expect(longM3Target.targetWeights['NVDA']!).toBeLessThan(0)
    // Matched via heldCapPpb (~$10.1k partial fill instead of full $63k target).
    const shortShares = BigInt(longM3Target.exitPolicy.plans['NVDA']!.maximumQuantityAtoms) / quantityScale
    expect(shortShares).toBeGreaterThan(0n)
    expect(shortShares).toBeLessThanOrEqual(110n)

    // Partial SHORT fill of NVDA completed by sole eligible LONG AAPL on m=3 (lastTick).
    const shortHeldM3 = buildCustomF3Fixture({
      minute: 3,
      prices: { AAPL: 101.0, NVDA: 99.2 },
      quoteOverrides: { NVDA: null },
      defaultEasyToBorrow: false,
      xenonFilledSymbols: ['NVDA'],
      heldPositions: [
        {
          symbol: 'NVDA',
          quantityAtoms: partialShortQty,
          averageEntryPriceMicros: '99200000',
          marketPriceMicros: '99200000',
          stopPriceMicros: '102180000',
          stopLimitPriceMicros: '102390000',
          profitLimitPriceMicros: '84320000',
        },
      ],
    })
    const shortM3Batch = await buildBatchResultForFixture(shortHeldM3, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(shortM3Batch.calledSymbols).toEqual(['AAPL'])
    const shortM3Target = Result.getOrThrow(
      decideJevEntry(shortM3Batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    expect(shortM3Target.selectedSymbols).toEqual(['AAPL'])
    expect(shortM3Target.targetWeights['AAPL']!).toBeGreaterThan(0)

    // Fresh m=3 (lastTick, 0 fills) emits 0 orders and 0 Jev calls.
    const freshM3 = buildCustomF3Fixture({
      minute: 3,
      prices: { AAPL: 101.0, NVDA: 99.2 },
      defaultEasyToBorrow: true,
    })
    const freshM3Batch = await buildBatchResultForFixture(freshM3, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(freshM3Batch.calledSymbols).toEqual([])
    expect(
      Result.getOrThrow(decideJevEntry(freshM3Batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
        .selectedSymbols,
    ).toEqual([])
  })

  test('non-observed V60 and V59 remain untouched on overlap conflict', async () => {
    const v60Off = buildCustomF3Fixture({
      minute: 1,
      prices: { AAPL: 101.0, NVDA: 100.5, AMD: 99.8, MSFT: 99.2 },
      defaultEasyToBorrow: false,
      easyToBorrow: { AAPL: true, NVDA: true },
    })
    const v60OffPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v60Off.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_OFF_FLAGS,
      }),
    )
    expect(v60OffPlan.fullOriginatingOrders.filter((o) => o.action === 'ENTER')).toHaveLength(4)

    const v59 = buildCustomF3Fixture({
      minute: 1,
      protocolDocument: candidateJevProtocolV59Document,
      prices: { AAPL: 101.0, NVDA: 100.5, AMD: 99.8, MSFT: 99.2 },
      defaultEasyToBorrow: false,
      easyToBorrow: { AAPL: true, NVDA: true },
    })
    const v59Batch = await buildBatchResultForFixture(v59, OBSERVED_OFF_FLAGS)
    expect(v59Batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).length).toBe(4)
  })

  test('all 17 tied opening closes at identical prior close emit 0 orders, 0 eligibility calls, and 0 Jev calls', async () => {
    const fixture = buildCustomF3Fixture({
      minute: 1,
      prices: {},
      defaultBar0Price: 100,
      defaultEasyToBorrow: true,
    })

    const requestedShortSymbols: string[][] = []
    await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.draft.identity.cycleId,
          authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
          protocol: fixture.protocol,
          portfolio: fixture.portfolio,
          xenonHistory: fixture.observation.payload.xenonHistory!,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.succeed(fixture.snapshot),
        (symbols) => {
          requestedShortSymbols.push([...symbols])
          return Effect.succeed(fixture.equityShortEligibility)
        },
        undefined,
        { featureFlags: OBSERVED_ON_FLAGS },
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    expect(requestedShortSymbols).toEqual([])

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(plan.fullOriginatingOrders).toEqual([])

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS)
    expect(batch.calledSymbols).toEqual([])
    expect(
      Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS })).selectedSymbols,
    ).toEqual([])
  })

  test('observed F3_W1A selects single best pair and consumes zero extra Jev calls on unreachable cohort', async () => {
    // COHR (+1.5%) and TSLA (-1.5%) form the unique best pair despite alphabetically earlier AAPL/AMD/AMZN.
    const fixture = buildCustomF3Fixture({
      minute: 1,
      prices: { AAPL: 100.4, AMD: 100.2, AMZN: 99.8, COHR: 101.5, TSLA: 98.5 },
      defaultBar0Price: 100,
      defaultEasyToBorrow: true,
    })
    const planned = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    ).fullOriginatingOrders.filter((o) => o.action === 'ENTER')
    expect(planned.map((o) => `${o.tag}:${o.symbol}`)).toEqual(['F3_W1A_L:COHR', 'F3_W1A_S:TSLA'])

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(batch.calledSymbols.toSorted()).toEqual(['COHR', 'TSLA'])

    const vetoed = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      vetoSymbols: new Set(['TSLA']),
    })
    expect(
      Result.getOrThrow(decideJevEntry(vetoed.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).selectedSymbols,
    ).toEqual([])
  })
})

import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide, OrderStatus, OrderType, type Order } from '../execution/contracts'
import { quantityScale } from '../quantity'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { JevCandidateResultStatus } from './batch'
import { entryCapacity } from './entry-capacity'
import { JevOutcome } from './evidence'
import { jevExitLimitValue } from './liquidation-economics'
import { candidateJevProtocolV59Document } from './protocol'
import { shortCoverCostMicros } from './short-entry'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { fundV59Order, selectFundedXenonBasket } from './xenon-basket'
import { conservativeXenonEntryEconomics } from './xenon-orders'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const EQUITY_MICROS = BigInt(PAPER_ACCOUNT_EQUITY_MICROS)
const PER_ORDER_3X_MICROS = (EQUITY_MICROS * 210n) / 10_000n // 1_953_110_880n
const OPEN_RISK_3X_MICROS = (EQUITY_MICROS * 1_125n) / 10_000n // 10_463_094_000n
const OPEN_RISK_1X_MICROS = (EQUITY_MICROS * 375n) / 10_000n // 3_487_698_000n

const makeHeldSpec = (overrides: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly shares: bigint
  readonly avgEntryMicros: string
  readonly markMicros: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
}): HeldPositionSpec => ({
  symbol: overrides.symbol,
  quantityAtoms: ((overrides.side === 'SHORT' ? -1n : 1n) * overrides.shares * quantityScale).toString(),
  averageEntryPriceMicros: overrides.avgEntryMicros,
  marketPriceMicros: overrides.markMicros,
  stopPriceMicros: overrides.stopPriceMicros,
  stopLimitPriceMicros: overrides.stopLimitPriceMicros,
  profitLimitPriceMicros: overrides.profitLimitPriceMicros,
})

const withOrders = (
  fixture: ReturnType<typeof makeScaleFixture>,
  transform: (orders: readonly Order[]) => readonly Order[],
) => ({
  ...fixture.portfolio,
  brokerState: {
    ...fixture.portfolio.brokerState,
    orders: transform(fixture.portfolio.brokerState.orders),
  },
})

const heldExitFeesMicros = (
  protocol: ReturnType<typeof makeScaleFixture>['protocol'],
  symbol: string,
  direction: 'LONG' | 'SHORT',
  feeAt: string,
  quantityAtoms: bigint,
  stopLimitPriceMicros: bigint,
): bigint => {
  if (direction === 'LONG') {
    const exit = Result.getOrThrow(
      jevExitLimitValue({
        protocol,
        symbol,
        feeAt,
        quantityAtoms,
        limitPriceMicros: stopLimitPriceMicros,
      }),
    )
    return exit.proceedsMicros - exit.conservativeNetMicros
  }
  const coverCost = Result.getOrThrow(
    shortCoverCostMicros({
      protocol,
      symbol,
      feeAt,
      quantityAtoms,
      priceMicros: stopLimitPriceMicros,
    }),
  )
  const coverNotional = (quantityAtoms * stopLimitPriceMicros + quantityScale - 1n) / quantityScale
  return coverCost > coverNotional ? coverCost - coverNotional : 0n
}

const makePlannedOrder = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly refPriceUsd: number
  readonly notionalMicros: bigint
  readonly tag: XenonPlannedEnterOrder['tag']
}): XenonPlannedEnterOrder => {
  const refPriceMicros = usdToMicros(input.refPriceUsd)
  const bracketMicros = planXenonProtectiveBracket({
    symbol: input.symbol,
    side: input.side,
    refPriceMicros,
    stopBps: 150,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
    safetyTakeProfitBps: 1500,
  })!
  return {
    action: 'ENTER',
    symbol: input.symbol,
    side: input.side,
    tag: input.tag,
    notionalUsd: Number(input.notionalMicros) / 1_000_000,
    notionalMicros: input.notionalMicros,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: 120,
    bracketMicros,
  }
}

describe('V60 aggregate portfolio risk consistency', () => {
  test('entryCapacity fails closed on partial stop coverage, over-coverage, and duplicate OCO stop groups while keeping orders:[] 210bp fallback', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const fixture = makeScaleFixture({
        minute: 180,
        heldPositions: [
          makeHeldSpec({
            symbol: 'NVDA',
            side,
            shares: 100n,
            avgEntryMicros: '100000000',
            markMicros: '100000000',
            stopPriceMicros: side === 'LONG' ? '98500000' : '101500000',
            stopLimitPriceMicros: side === 'LONG' ? '98300000' : '101710000',
            profitLimitPriceMicros: side === 'LONG' ? '115000000' : '85000000',
          }),
        ],
      })

      // Partial coverage: only 60 of 100 shares covered (e.g., partial fill mismatch).
      const partialPortfolio = withOrders(fixture, (orders) =>
        orders.map((order) =>
          order.orderType === OrderType.StopLimit || order.parentBrokerOrderId !== undefined
            ? {
                ...order,
                quantityAtoms: (60n * quantityScale).toString(),
              }
            : order,
        ),
      )
      expect(
        entryCapacity({ protocol: fixture.protocol, portfolio: partialPortfolio }, { featureFlags: TRIPLE_RISK_FLAGS }),
      ).toBeNull()

      // Over-coverage: 120 shares of stop protection on a 100-share position.
      const overPortfolio = withOrders(fixture, (orders) =>
        orders.map((order) =>
          order.orderType === OrderType.StopLimit || order.parentBrokerOrderId !== undefined
            ? {
                ...order,
                quantityAtoms: (120n * quantityScale).toString(),
              }
            : order,
        ),
      )
      expect(
        entryCapacity({ protocol: fixture.protocol, portfolio: overPortfolio }, { featureFlags: TRIPLE_RISK_FLAGS }),
      ).toBeNull()

      // Duplicate stop in the same OCO group (two 50-share stops sharing parentBrokerOrderId).
      const dupGroupPortfolio = withOrders(fixture, (orders) => {
        const stop = orders.find((order) => order.orderType === OrderType.StopLimit)!
        const limit = orders.find(
          (order) => order.orderType === OrderType.Limit && order.parentBrokerOrderId !== undefined,
        )!
        const halfQty = (50n * quantityScale).toString()
        const stopA: Order = { ...stop, brokerOrderId: `${stop.brokerOrderId}-a`, quantityAtoms: halfQty }
        const stopB: Order = {
          ...stop,
          brokerOrderId: `${stop.brokerOrderId}-b`,
          clientOrderId: `${stop.clientOrderId}-b`,
          quantityAtoms: halfQty,
        }
        return [stopA, stopB, limit]
      })
      expect(
        entryCapacity(
          { protocol: fixture.protocol, portfolio: dupGroupPortfolio },
          { featureFlags: TRIPLE_RISK_FLAGS },
        ),
      ).toBeNull()

      // Empty orders list preserves the 210bp uncovered fallback contract.
      const noOrdersPortfolio = withOrders(fixture, () => [])
      const fallbackCap = entryCapacity(
        { protocol: fixture.protocol, portfolio: noOrdersPortfolio },
        { featureFlags: TRIPLE_RISK_FLAGS },
      )
      expect(fallbackCap).not.toBeNull()
      expect(fallbackCap!.heldOpenRiskMicros).toBe(PER_ORDER_3X_MICROS)
      expect(fallbackCap!.remainingOpenRiskMicros).toBe(OPEN_RISK_3X_MICROS - PER_ORDER_3X_MICROS)
    }
  })

  test('entryCapacity rejects unpaired Pending stop and mismatched sibling, accepts paired Bracket and standalone OCO Pending stops', () => {
    const fixture = makeScaleFixture({
      minute: 180,
      heldPositions: [
        makeHeldSpec({
          symbol: 'NVDA',
          side: 'LONG',
          shares: 100n,
          avgEntryMicros: '100000000',
          markMicros: '105000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        }),
      ],
    })
    const feeAt = fixture.portfolio.brokerState.positionsObservedAt
    const expectedPriceRisk = 100n * (105_000_000n - 98_300_000n)
    const expectedExitFees = heldExitFeesMicros(
      fixture.protocol,
      'NVDA',
      'LONG',
      feeAt,
      100n * quantityScale,
      98_300_000n,
    )
    const expectedHeldRisk = expectedPriceRisk + expectedExitFees

    // Baseline paired Bracket Pending stop succeeds with exact mark-to-stopLimit + exit fees.
    const bracketCap = entryCapacity(
      { protocol: fixture.protocol, portfolio: fixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )
    expect(bracketCap).not.toBeNull()
    expect(bracketCap!.heldOpenRiskMicros).toBe(expectedHeldRisk)
    expect(bracketCap!.remainingOpenRiskMicros).toBe(OPEN_RISK_3X_MICROS - expectedHeldRisk)

    // Unpaired Pending stop (no working Limit sibling) fails closed.
    const unpairedPending = withOrders(fixture, (orders) =>
      orders.filter((order) => order.orderType === OrderType.StopLimit),
    )
    expect(
      entryCapacity({ protocol: fixture.protocol, portfolio: unpairedPending }, { featureFlags: TRIPLE_RISK_FLAGS }),
    ).toBeNull()

    // Mismatched sibling quantity fails closed.
    const mismatchedSibling = withOrders(fixture, (orders) =>
      orders.map((order) =>
        order.orderType === OrderType.Limit && order.parentBrokerOrderId !== undefined
          ? { ...order, quantityAtoms: (90n * quantityScale).toString() }
          : order,
      ),
    )
    expect(
      entryCapacity({ protocol: fixture.protocol, portfolio: mismatchedSibling }, { featureFlags: TRIPLE_RISK_FLAGS }),
    ).toBeNull()

    // Standalone OCO: Limit is parent (parentBrokerOrderId undefined), Pending StopLimit points at Limit.brokerOrderId.
    const standaloneOco = withOrders(fixture, (orders) => {
      const stop = orders.find((order) => order.orderType === OrderType.StopLimit)!
      const limit = orders.find(
        (order) => order.orderType === OrderType.Limit && order.parentBrokerOrderId !== undefined,
      )!
      const { parentBrokerOrderId: _droppedParent, ...limitParent } = limit
      const ocoStop: Order = { ...stop, parentBrokerOrderId: limitParent.brokerOrderId }
      return [limitParent, ocoStop]
    })
    const ocoCap = entryCapacity(
      { protocol: fixture.protocol, portfolio: standaloneOco },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )
    expect(ocoCap).not.toBeNull()
    expect(ocoCap!.heldOpenRiskMicros).toBe(expectedHeldRisk)
  })

  test('entryCapacity fails closed on any unconsumed open or reserved working order', () => {
    const fixture = makeScaleFixture({
      minute: 180,
      heldPositions: [
        makeHeldSpec({
          symbol: 'NVDA',
          side: 'LONG',
          shares: 50n,
          avgEntryMicros: '100000000',
          markMicros: '100000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        }),
      ],
    })

    for (const status of [OrderStatus.New, OrderStatus.PartiallyFilled] as const) {
      const withWorkingEntry = withOrders(fixture, (orders) => {
        const { parentBrokerOrderId: _p, stopPriceMicros: _s, ...template } = orders[0]!
        const workingOrder: Order = {
          ...template,
          brokerOrderId: 'working-opening-qqq',
          clientOrderId: 'client-working-opening-qqq',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          orderType: OrderType.Limit,
          status,
          quantityAtoms: (100n * quantityScale).toString(),
          filledQuantityAtoms: status === OrderStatus.PartiallyFilled ? (10n * quantityScale).toString() : '0',
          limitPriceMicros: '100000000',
        }
        return [...orders, workingOrder]
      })
      expect(
        entryCapacity({ protocol: fixture.protocol, portfolio: withWorkingEntry }, { featureFlags: TRIPLE_RISK_FLAGS }),
      ).toBeNull()
    }

    // Extra resting Buy order on already-held symbol NVDA also fails closed.
    const withRestingSameSymbol = withOrders(fixture, (orders) => {
      const { parentBrokerOrderId: _p, stopPriceMicros: _s, ...template } = orders[0]!
      const resting: Order = {
        ...template,
        brokerOrderId: 'working-add-nvda',
        clientOrderId: 'client-working-add-nvda',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        status: OrderStatus.New,
        quantityAtoms: (10n * quantityScale).toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: '99000000',
      }
      return [...orders, resting]
    })
    expect(
      entryCapacity(
        { protocol: fixture.protocol, portfolio: withRestingSameSymbol },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()
  })

  test('fundV59Order on V60 enforces remainingExposureMicros at exposurePriceMicros (max(entry, bid)) for SHORT and exposes exact conservativeEconomics', () => {
    // SHORT with bid = $100.00, entry = $99.90 (trade-anchored limit offset -10bp below bid).
    const fixture = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      quotePriceUsd: 100.02,
      initialHalfSpreadUsd: 0.02, // bid = 100.00, ask = 100.04
      barVolume: 200_000,
    })
    // Tight fresh quote without a recent print triggers the -10bp sell-limit offset (entry = $99.90 < bid = $100.00).
    const snapshotWithoutQqqTrades = {
      ...fixture.snapshot,
      trades: fixture.snapshot.trades.filter((trade) => trade.symbol !== 'QQQ'),
    }
    const baseCap = entryCapacity(
      { protocol: fixture.protocol, portfolio: fixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const order = makePlannedOrder({
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100.0,
      notionalMicros: 50_000_000_000n,
      tag: 'P2_MID_ETF',
    })
    const originMinute = originatingXenonDecisionMinute(180, 2, fixture.protocol) ?? 180
    const ctx = {
      order,
      mac: null,
      bar0Sc: null,
      mktEr: null,
      rqBps: 100,
      rawSignalValue: 100,
      atr10Bps: 150,
      volScale: 1,
      dvol10Usd: 10_000_000,
      tobUsd: 100_000,
      stopBps: 150,
      signalLookbackStartMinute: originMinute - 30,
      signalMinute: 180,
      originatingMinute: originMinute,
      originatingBarCloseMicros: usdToMicros(100.0),
    }

    const fullFunded = Result.getOrThrow(
      fundV59Order(
        {
          protocol: fixture.protocol,
          snapshot: snapshotWithoutQqqTrades,
          portfolio: fixture.portfolio,
          ...(fixture.observation.payload.equityShortEligibility === undefined
            ? {}
            : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
        },
        baseCap,
        order,
        ctx,
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )!
    expect(fullFunded).not.toBeNull()
    const entryPrice = BigInt(
      'minimumEntryPriceMicros' in fullFunded.exitPlan.levels
        ? fullFunded.exitPlan.levels.minimumEntryPriceMicros
        : fullFunded.exitPlan.levels.maximumEntryPriceMicros,
    )
    const bidMicros = 100_000_000n
    expect(entryPrice).toBeLessThan(bidMicros)

    const N = 100n
    const entryNotionalAtN = N * entryPrice
    const exposureNotionalAtN = N * bidMicros
    // Cap strictly between N * entry and N * bid so entry-only sizing would pick N shares.
    const tightRemainingGross = entryNotionalAtN + 1_000_000n
    expect(tightRemainingGross).toBeLessThan(exposureNotionalAtN)

    const constrainedCap = {
      ...baseCap,
      heldGrossMicros: baseCap.maxPortfolioGrossMicros - tightRemainingGross,
      remainingGrossMicros: tightRemainingGross,
    }
    const constrainedFunded = Result.getOrThrow(
      fundV59Order(
        {
          protocol: fixture.protocol,
          snapshot: snapshotWithoutQqqTrades,
          portfolio: fixture.portfolio,
          ...(fixture.observation.payload.equityShortEligibility === undefined
            ? {}
            : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
        },
        constrainedCap,
        order,
        ctx,
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )!
    expect(constrainedFunded).not.toBeNull()
    expect(constrainedFunded.conservativeEconomics).toBeDefined()
    const shares = BigInt(constrainedFunded.exitPlan.maximumQuantityAtoms) / quantityScale
    expect(shares).toBeLessThan(N)
    expect(constrainedFunded.conservativeEconomics!.exposureNotionalMicros).toBeLessThanOrEqual(tightRemainingGross)

    const recomputed = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol: fixture.protocol,
        symbol: 'QQQ',
        side: 'SHORT',
        feeAt: snapshotWithoutQqqTrades.manifest.rangeEndAt,
        entryPriceMicros: entryPrice,
        exposurePriceMicros: bidMicros,
        stopLimitPriceMicros: BigInt(constrainedFunded.exitPlan.levels.stopLimitPriceMicros),
        shares,
      }),
    )
    expect(constrainedFunded.conservativeEconomics).toEqual(recomputed)
  })

  test('V60 3x mixed LONG+SHORT basket with prior fills enforces exact 1,125bp open-risk cap (incl. fees), 210bp per-order cap, and gross cap', async () => {
    // Prior filled held positions:
    // 1) NVDA LONG 50 shares, in-profit (avgEntry 100, mark 104, stop 98.50, stopLimit 98.30)
    // 2) MSFT SHORT 50 shares, underwater but above stop-limit (avgEntry 100, mark 100.80, stop 101.50, stopLimit 101.71)
    const heldPositions: readonly HeldPositionSpec[] = [
      makeHeldSpec({
        symbol: 'NVDA',
        side: 'LONG',
        shares: 50n,
        avgEntryMicros: '100000000',
        markMicros: '104000000',
        stopPriceMicros: '98500000',
        stopLimitPriceMicros: '98300000',
        profitLimitPriceMicros: '115000000',
      }),
      makeHeldSpec({
        symbol: 'MSFT',
        side: 'SHORT',
        shares: 50n,
        avgEntryMicros: '100000000',
        markMicros: '100800000',
        stopPriceMicros: '101500000',
        stopLimitPriceMicros: '101710000',
        profitLimitPriceMicros: '85000000',
      }),
    ]
    const fixture = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      barVolume: 100_000,
      heldPositions,
    })
    const cap = entryCapacity(
      { protocol: fixture.protocol, portfolio: fixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    expect(cap).not.toBeNull()

    const feeAt = fixture.portfolio.brokerState.positionsObservedAt
    const expectedNvdaHeldRisk =
      50n * (104_000_000n - 98_300_000n) +
      heldExitFeesMicros(fixture.protocol, 'NVDA', 'LONG', feeAt, 50n * quantityScale, 98_300_000n)
    const expectedMsftHeldRisk =
      50n * (101_710_000n - 100_800_000n) +
      heldExitFeesMicros(fixture.protocol, 'MSFT', 'SHORT', feeAt, 50n * quantityScale, 101_710_000n)
    expect(cap.heldOpenRiskMicros).toBe(expectedNvdaHeldRisk + expectedMsftHeldRisk)
    expect(cap.heldGrossMicros).toBe(50n * 104_000_000n + 50n * 100_800_000n)
    expect(cap.heldNetMicros).toBe(50n * 104_000_000n - 50n * 100_800_000n)

    const obs = {
      protocol: fixture.protocol,
      snapshot: fixture.snapshot,
      portfolio: fixture.portfolio,
      ...(fixture.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
      ...(fixture.observation.payload.xenonHistory === undefined
        ? {}
        : { xenonHistory: fixture.observation.payload.xenonHistory }),
    }
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(obs, {
        graceMinutes: 2,
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    const originMinute = originatingXenonDecisionMinute(180, 2, fixture.protocol) ?? 180
    // Pick two disjoint non-held symbols for a mixed LONG + SHORT P2 basket using genuine Jev request/response pairs.
    const longOrder = makePlannedOrder({
      symbol: 'AMD',
      side: 'LONG',
      refPriceUsd: 100.2,
      notionalMicros: 90_000_000_000n,
      tag: 'P2_MID_SEMI',
    })
    const shortOrder = makePlannedOrder({
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100.2,
      notionalMicros: 90_000_000_000n,
      tag: 'P2_MID_ETF',
    })
    const baseCtx = {
      mac: null,
      bar0Sc: null,
      mktEr: null,
      rqBps: 100,
      rawSignalValue: 100,
      atr10Bps: 150,
      volScale: 1,
      dvol10Usd: 10_000_000,
      tobUsd: 100_000,
      stopBps: 150,
      signalLookbackStartMinute: originMinute - 30,
      signalMinute: 180,
      originatingMinute: originMinute,
      originatingBarCloseMicros: usdToMicros(100.2),
    }
    const customPlan = {
      ...plan,
      fullOriginatingOrders: [longOrder, shortOrder],
      featureContexts: [
        { ...baseCtx, order: longOrder },
        { ...baseCtx, order: shortOrder },
      ],
    }

    const longFixture = makeScaleFixture({ minute: 180, shortAllowed: false, barVolume: 100_000 })
    const shortFixture = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: 100_000 })
    const longBatch = await buildBatchResultForFixture(longFixture, TRIPLE_RISK_FLAGS)
    const shortBatch = await buildBatchResultForFixture(shortFixture, TRIPLE_RISK_FLAGS)
    const firstResolved = (batch: Awaited<ReturnType<typeof buildBatchResultForFixture>>) => {
      const entry = batch.batchResult.candidates.find((c) => c.status === JevCandidateResultStatus.Resolved)
      const completion =
        entry?.status === JevCandidateResultStatus.Resolved &&
        entry.receipt !== null &&
        entry.receipt.outcome.status === JevOutcome.Completed
          ? entry.receipt.outcome.completion
          : undefined
      if (
        completion === undefined ||
        completion.handoff.disposition.status !== 'READY' ||
        completion.jev.status !== 'RECEIVED'
      ) {
        throw new Error('Expected a resolved Jev candidate in fixture batch')
      }
      return completion.handoff.disposition.jevRequest as V59XenonJevRequest
    }
    const makeLookupEntry = (baseReq: V59XenonJevRequest, order: XenonPlannedEnterOrder) => {
      const patched = {
        ...baseReq,
        state: {
          ...baseReq.state,
          symbol: order.symbol,
          tag: order.tag,
          side: order.side,
        },
      } as V59XenonJevRequest
      return { request: patched, rawResponse: makeV59Response(patched) }
    }
    const longReq = firstResolved(longBatch)
    const shortReq = firstResolved(shortBatch)
    const lookupBySymbol = new Map([
      [longOrder.symbol, makeLookupEntry(longReq, longOrder)],
      [shortOrder.symbol, makeLookupEntry(shortReq, shortOrder)],
    ])
    const lookup = (symbol: string) => lookupBySymbol.get(symbol)

    // Constrain remaining open risk to be strictly smaller than combined per-order legs so proportional scaling triggers.
    const tighterRemainingOpenRisk = 2_500_000_000n // $2,500 combined open risk across LONG + SHORT legs
    const constrainedCap = {
      ...cap,
      heldOpenRiskMicros: OPEN_RISK_3X_MICROS - tighterRemainingOpenRisk,
      remainingOpenRiskMicros: tighterRemainingOpenRisk,
    }
    const basket = Result.getOrThrow(
      selectFundedXenonBasket(obs, constrainedCap, customPlan, lookup, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    expect(basket.entryPlanRejections).toEqual({})
    expect(basket.selected).toHaveLength(1)
    const selectedPlan = basket.selected[0]!.exitPlan
    const selectedLoss =
      'collateralMicros' in selectedPlan
        ? -BigInt(selectedPlan.estimatedStopPnlMicros)
        : BigInt(selectedPlan.acquisitionCostMicros) - BigInt(selectedPlan.estimatedStopNetMicros)
    expect(selectedLoss).toBeLessThanOrEqual(PER_ORDER_3X_MICROS)
    expect(constrainedCap.heldOpenRiskMicros + selectedLoss).toBeLessThanOrEqual(OPEN_RISK_3X_MICROS)
    expect(selectedLoss).toBeLessThan(tighterRemainingOpenRisk)

    // Verify exact fee-boundary step-down: when remainingOpenRiskMicros covers price-only loss for BOTH legs
    // at a given share count but entry+exit fees push combined loss over budget, basket scales down strictly.
    const longStandalone = Result.getOrThrow(
      fundV59Order(obs, constrainedCap, longOrder, { ...baseCtx, order: longOrder }, { featureFlags: TRIPLE_RISK_FLAGS }),
    )!
    const shortStandalone = Result.getOrThrow(
      fundV59Order(
        obs,
        constrainedCap,
        shortOrder,
        { ...baseCtx, order: shortOrder },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )!
    expect(longStandalone.conservativeEconomics).toBeDefined()
    expect(shortStandalone.conservativeEconomics).toBeDefined()
    const combinedFullRisk =
      longStandalone.conservativeEconomics!.conservativeStopLossMicros +
      shortStandalone.conservativeEconomics!.conservativeStopLossMicros
    const combinedPriceOnly =
      (BigInt(longStandalone.exitPlan.maximumQuantityAtoms) / quantityScale) *
        (BigInt(
          'maximumEntryPriceMicros' in longStandalone.exitPlan.levels
            ? longStandalone.exitPlan.levels.maximumEntryPriceMicros
            : longStandalone.exitPlan.levels.minimumEntryPriceMicros,
        ) -
          BigInt(longStandalone.exitPlan.levels.stopLimitPriceMicros)) +
      (BigInt(shortStandalone.exitPlan.maximumQuantityAtoms) / quantityScale) *
        (BigInt(shortStandalone.exitPlan.levels.stopLimitPriceMicros) -
          BigInt(
            'minimumEntryPriceMicros' in shortStandalone.exitPlan.levels
              ? shortStandalone.exitPlan.levels.minimumEntryPriceMicros
              : shortStandalone.exitPlan.levels.maximumEntryPriceMicros,
          ))
    expect(combinedFullRisk).toBeGreaterThan(combinedPriceOnly)
    const feeBoundaryCap = {
      ...cap,
      heldOpenRiskMicros: OPEN_RISK_3X_MICROS - (combinedPriceOnly + 1n),
      remainingOpenRiskMicros: combinedPriceOnly + 1n,
    }
    const feeBoundaryBasket = Result.getOrThrow(
      selectFundedXenonBasket(obs, feeBoundaryCap, customPlan, lookup, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    expect(feeBoundaryBasket.selected).toHaveLength(1)
    const boundaryShares = BigInt(feeBoundaryBasket.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const unclippedShares = BigInt(longStandalone.exitPlan.maximumQuantityAtoms) / quantityScale
    expect(boundaryShares).toBeLessThan(unclippedShares)
  })

  test('V59 entryCapacity remains untouched by V60 strict stop coverage and unconsumed-order guards', () => {
    const fixture = makeScaleFixture({
      protocolDocument: candidateJevProtocolV59Document,
      minute: 180,
      heldPositions: [
        makeHeldSpec({
          symbol: 'NVDA',
          side: 'LONG',
          shares: 100n,
          avgEntryMicros: '100000000',
          markMicros: '105000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        }),
      ],
    })
    const partialWithExtraOrder = withOrders(fixture, (orders) => {
      const stop = orders.find((order) => order.orderType === OrderType.StopLimit)!
      const partialStop: Order = { ...stop, quantityAtoms: (60n * quantityScale).toString() }
      const { parentBrokerOrderId: _p, stopPriceMicros: _s, ...stopBase } = stop
      const workingOrder: Order = {
        ...stopBase,
        brokerOrderId: 'v59-extra-working',
        clientOrderId: 'v59-extra-working-client',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        status: OrderStatus.New,
        quantityAtoms: (10n * quantityScale).toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: '100000000',
      }
      return [partialStop, workingOrder]
    })
    const v59Cap = entryCapacity({ protocol: fixture.protocol, portfolio: partialWithExtraOrder })
    expect(v59Cap).not.toBeNull()
    expect(v59Cap!.remainingOpenRiskMicros).toBeLessThan(OPEN_RISK_1X_MICROS)
    expect(v59Cap!.remainingOpenRiskMicros).toBeGreaterThan(0n)
  })
})

import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  TimeInForce,
  type Order,
} from './model'
import {
  verifyProtectionGroup,
  verifyRatchetedProtectionGroup,
  type RatchetedStopLineageStep,
} from './protection-group'
import { buildAtomicStopReplaceRequest, type AtomicStopReplaceRequest } from './replace-order'

const at = '2026-12-10T16:00:00.000Z'
const entryDecisionHash = 'a'.repeat(64)

const makeOrder = (patch: Partial<Order>): Order => ({
  accountId: 'acct-1',
  brokerOrderId: '11111111-1111-4111-8111-111111111111',
  clientOrderId: 'entry-client-1',
  createdAt: at,
  updatedAt: at,
  submittedAt: at,
  assetId: 'asset-aapl',
  symbol: 'AAPL',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: '10000000000',
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Bracket,
  orderType: OrderType.Limit,
  side: OrderSide.Buy,
  timeInForce: TimeInForce.Day,
  limitPriceMicros: '100000000',
  status: OrderStatus.New,
  extendedHours: false,
  observedAt: at,
  ...patch,
})

const makeLongBracketFixture = () => {
  const levels = {
    stopPriceMicros: '99000000',
    stopLimitPriceMicros: '98800000',
    profitLimitPriceMicros: '103000000',
  }
  const parentId = '10000000-0000-4000-8000-000000000001'
  const profitId = '10000000-0000-4000-8000-000000000002'
  const stop0Id = '10000000-0000-4000-8000-000000000003'
  const stop1Id = '10000000-0000-4000-8000-000000000004'
  const stop2Id = '10000000-0000-4000-8000-000000000005'

  const profit = makeOrder({
    brokerOrderId: profitId,
    parentBrokerOrderId: parentId,
    clientOrderId: 'tp-client-long',
    orderClass: OrderClass.Simple,
    orderType: OrderType.Limit,
    side: OrderSide.Sell,
    limitPriceMicros: levels.profitLimitPriceMicros,
    status: OrderStatus.New,
  })
  const stop0 = makeOrder({
    brokerOrderId: stop0Id,
    parentBrokerOrderId: parentId,
    clientOrderId: 'stop-client-0',
    orderClass: OrderClass.Simple,
    orderType: OrderType.StopLimit,
    side: OrderSide.Sell,
    stopPriceMicros: levels.stopPriceMicros,
    limitPriceMicros: levels.stopLimitPriceMicros,
    status: OrderStatus.Held,
  })
  const parent = makeOrder({
    brokerOrderId: parentId,
    clientOrderId: 'entry-client-long',
    orderClass: OrderClass.Bracket,
    side: OrderSide.Buy,
    filledQuantityAtoms: '10000000000',
    status: OrderStatus.Filled,
    legs: [profit, stop0],
  })
  const expected = {
    symbol: 'AAPL',
    quantityAtoms: '10000000000',
    protection: { _tag: 'Bracket' as const, ...levels },
  }

  const req1 = Result.getOrThrow(
    buildAtomicStopReplaceRequest({
      brokerOrderId: stop0Id,
      symbol: 'AAPL',
      side: PositionSide.Long,
      currentStopPriceMicros: 99_000_000n,
      stopPriceMicros: 100_050_000n,
      takeProfitLimitPriceMicros: 103_000_000n,
      limitSlippageBps: 20,
      currentClientOrderId: stop0.clientOrderId,
      ratchetKey: 'be-1',
    }),
  )
  const stop0Replaced: Order = {
    ...stop0,
    status: OrderStatus.Replaced,
    replacedAt: '2026-12-10T16:05:00.000Z',
    replacedBy: stop1Id,
  }
  const stop1Active: Order = {
    ...stop0,
    brokerOrderId: stop1Id,
    clientOrderId: req1.clientOrderId,
    replaces: stop0Id,
    stopPriceMicros: req1.stopPriceMicros.toString(),
    limitPriceMicros: req1.stopLimitPriceMicros.toString(),
    status: OrderStatus.Held,
    updatedAt: '2026-12-10T16:05:00.000Z',
  }
  const step1: RatchetedStopLineageStep = {
    request: req1,
    priorStop: stop0Replaced,
    replacementStop: stop1Active,
    takeProfitLeg: profit,
  }
  const parentAfterStep1: Order = { ...parent, legs: [profit, stop1Active] }

  const req2 = Result.getOrThrow(
    buildAtomicStopReplaceRequest({
      brokerOrderId: stop1Id,
      symbol: 'AAPL',
      side: PositionSide.Long,
      currentStopPriceMicros: req1.stopPriceMicros,
      stopPriceMicros: 101_200_000n,
      takeProfitLimitPriceMicros: 103_000_000n,
      limitSlippageBps: 20,
      currentClientOrderId: stop1Active.clientOrderId,
      existingClientOrderIds: [stop0.clientOrderId],
      ratchetKey: 'trail-2',
    }),
  )
  const stop1Replaced: Order = {
    ...stop1Active,
    status: OrderStatus.Replaced,
    replacedAt: '2026-12-10T16:15:00.000Z',
    replacedBy: stop2Id,
  }
  const stop2Active: Order = {
    ...stop1Active,
    brokerOrderId: stop2Id,
    clientOrderId: req2.clientOrderId,
    replaces: stop1Id,
    stopPriceMicros: req2.stopPriceMicros.toString(),
    limitPriceMicros: req2.stopLimitPriceMicros.toString(),
    status: OrderStatus.New,
    updatedAt: '2026-12-10T16:15:00.000Z',
  }
  const step2: RatchetedStopLineageStep = {
    request: req2,
    priorStop: stop1Replaced,
    replacementStop: stop2Active,
    takeProfitLeg: profit,
  }
  const parentAfterStep2: Order = { ...parent, legs: [profit, stop2Active] }

  return {
    levels,
    parent,
    profit,
    stop0,
    stop0Replaced,
    stop1Active,
    stop1Replaced,
    stop2Active,
    req1,
    req2,
    step1,
    step2,
    parentAfterStep1,
    parentAfterStep2,
    expected,
  }
}

const makeShortOcoFixture = () => {
  const levels = {
    stopPriceMicros: '275000000',
    stopLimitPriceMicros: '275550000',
    profitLimitPriceMicros: '262000000',
  }
  const parentId = '20000000-0000-4000-8000-000000000001'
  const stop0Id = '20000000-0000-4000-8000-000000000002'
  const stop1Id = '20000000-0000-4000-8000-000000000003'
  const stop2Id = '20000000-0000-4000-8000-000000000004'

  const stop0 = makeOrder({
    brokerOrderId: stop0Id,
    parentBrokerOrderId: parentId,
    clientOrderId: 'short-oco-stop-0',
    assetId: 'asset-googl',
    symbol: 'GOOGL',
    quantityAtoms: '5000000000',
    orderClass: OrderClass.OneCancelsOther,
    orderType: OrderType.StopLimit,
    side: OrderSide.Buy,
    stopPriceMicros: levels.stopPriceMicros,
    limitPriceMicros: levels.stopLimitPriceMicros,
    status: OrderStatus.Held,
  })
  const parentBase = makeOrder({
    brokerOrderId: parentId,
    clientOrderId: 'short-oco-tp',
    assetId: 'asset-googl',
    symbol: 'GOOGL',
    quantityAtoms: '5000000000',
    orderClass: OrderClass.OneCancelsOther,
    orderType: OrderType.Limit,
    side: OrderSide.Buy,
    limitPriceMicros: levels.profitLimitPriceMicros,
    status: OrderStatus.New,
  })
  const parent: Order = { ...parentBase, legs: [stop0] }
  const expected = {
    symbol: 'GOOGL',
    quantityAtoms: '5000000000',
    protection: { _tag: 'EquityShortOco' as const, ...levels, entryDecisionHash },
  }

  const req1 = Result.getOrThrow(
    buildAtomicStopReplaceRequest({
      brokerOrderId: stop0Id,
      symbol: 'GOOGL',
      side: PositionSide.Short,
      currentStopPriceMicros: 275_000_000n,
      stopPriceMicros: 270_900_000n,
      takeProfitLimitPriceMicros: 262_000_000n,
      limitSlippageBps: 20,
      currentClientOrderId: stop0.clientOrderId,
      ratchetKey: 'short-be-1',
    }),
  )
  const stop0Replaced: Order = {
    ...stop0,
    status: OrderStatus.Replaced,
    replacedAt: '2026-12-10T16:10:00.000Z',
    replacedBy: stop1Id,
  }
  const stop1Active: Order = {
    ...stop0,
    brokerOrderId: stop1Id,
    clientOrderId: req1.clientOrderId,
    replaces: stop0Id,
    stopPriceMicros: req1.stopPriceMicros.toString(),
    limitPriceMicros: req1.stopLimitPriceMicros.toString(),
    status: OrderStatus.Held,
  }
  const step1: RatchetedStopLineageStep = {
    request: req1,
    priorStop: stop0Replaced,
    replacementStop: stop1Active,
  }
  const parentAfterStep1: Order = { ...parentBase, legs: [stop1Active] }

  const req2 = Result.getOrThrow(
    buildAtomicStopReplaceRequest({
      brokerOrderId: stop1Id,
      symbol: 'GOOGL',
      side: PositionSide.Short,
      currentStopPriceMicros: req1.stopPriceMicros,
      stopPriceMicros: 266_500_000n,
      takeProfitLimitPriceMicros: 262_000_000n,
      limitSlippageBps: 20,
      currentClientOrderId: stop1Active.clientOrderId,
      existingClientOrderIds: [stop0.clientOrderId],
      ratchetKey: 'short-trail-2',
    }),
  )
  const stop1Replaced: Order = {
    ...stop1Active,
    status: OrderStatus.Replaced,
    replacedAt: '2026-12-10T16:20:00.000Z',
    replacedBy: stop2Id,
  }
  const stop2Active: Order = {
    ...stop1Active,
    brokerOrderId: stop2Id,
    clientOrderId: req2.clientOrderId,
    replaces: stop1Id,
    stopPriceMicros: req2.stopPriceMicros.toString(),
    limitPriceMicros: req2.stopLimitPriceMicros.toString(),
    status: OrderStatus.New,
  }
  const step2: RatchetedStopLineageStep = {
    request: req2,
    priorStop: stop1Replaced,
    replacementStop: stop2Active,
  }
  const parentAfterStep2: Order = { ...parentBase, legs: [stop2Active] }

  return {
    parent,
    parentBase,
    stop0,
    stop0Replaced,
    stop1Active,
    stop1Replaced,
    stop2Active,
    step1,
    step2,
    parentAfterStep1,
    parentAfterStep2,
    expected,
  }
}

describe('verifyProtectionGroup backward compatibility (v44/v45)', () => {
  test('preserves exact behavior and error messages for unchanged bracket and OCO positions', () => {
    const long = makeLongBracketFixture()
    expect(Result.getOrThrow(verifyProtectionGroup(long.parent, long.expected))).toEqual([long.profit, long.stop0])

    const shortOco = makeShortOcoFixture()
    expect(Result.getOrThrow(verifyProtectionGroup(shortOco.parent, shortOco.expected))).toEqual([shortOco.stop0])

    // Without ratchetedStopLineage, a tightened stop still produces the exact v44 price mismatch error.
    const unratcheted = verifyProtectionGroup(long.parentAfterStep1, long.expected)
    expect(Result.isFailure(unratcheted)).toBe(true)
    if (Result.isFailure(unratcheted)) {
      expect(unratcheted.failure).toBe('broker protection prices differ from the strategy plan')
    }

    const standalone = verifyProtectionGroup(long.parent, {
      symbol: 'AAPL',
      quantityAtoms: '10000000000',
      protection: { _tag: 'StopLimit', stopPriceMicros: '99000000', entryDecisionHash },
    })
    expect(Result.isFailure(standalone)).toBe(true)
    if (Result.isFailure(standalone)) {
      expect(standalone.failure).toBe('a standalone stop has no broker-generated children')
    }
  })
})

describe('verifyRatchetedProtectionGroup & verifyProtectionGroup with ratchetedStopLineage', () => {
  test('verifies single-hop and multi-hop LONG bracket ratchets with intact take-profit leg', () => {
    const f = makeLongBracketFixture()

    const single = Result.getOrThrow(
      verifyRatchetedProtectionGroup(f.parentAfterStep1, f.expected, { steps: [f.step1] }),
    )
    expect(single.originalStopBrokerOrderId).toBe(f.stop0.brokerOrderId)
    expect(single.replacedStopBrokerOrderIds).toEqual([f.stop0.brokerOrderId])
    expect(single.activeStopLeg).toEqual(f.stop1Active)
    expect(single.profitLeg).toEqual(f.profit)
    expect(single.sealedStopPriceMicros).toBe(99_000_000n)
    expect(single.activeStopPriceMicros).toBe(100_050_000n)
    expect(single.profitLimitPriceMicros).toBe(103_000_000n)
    expect(single.verifiedSteps).toHaveLength(1)

    // verifyProtectionGroup forwards ratchetedStopLineage seamlessly.
    expect(
      Result.getOrThrow(
        verifyProtectionGroup(f.parentAfterStep1, { ...f.expected, ratchetedStopLineage: { steps: [f.step1] } }),
      ),
    ).toEqual([f.profit, f.stop1Active])

    // Multi-hop (breakeven -> trailing ratchet)
    const chained = Result.getOrThrow(
      verifyRatchetedProtectionGroup(f.parentAfterStep2, f.expected, { steps: [f.step1, f.step2] }),
    )
    expect(chained.originalStopBrokerOrderId).toBe(f.stop0.brokerOrderId)
    expect(chained.replacedStopBrokerOrderIds).toEqual([f.stop0.brokerOrderId, f.stop1Active.brokerOrderId])
    expect(chained.activeStopPriceMicros).toBe(101_200_000n)
    expect(chained.verifiedSteps).toHaveLength(2)
  })

  test('verifies single-hop and multi-hop SHORT (RESISTANCE_REJECTION) OCO and Bracket ratchets', () => {
    const f = makeShortOcoFixture()

    const single = Result.getOrThrow(
      verifyRatchetedProtectionGroup(f.parentAfterStep1, f.expected, { steps: [f.step1] }),
    )
    expect(single.originalStopBrokerOrderId).toBe(f.stop0.brokerOrderId)
    expect(single.activeStopLeg).toEqual(f.stop1Active)
    expect(single.profitLeg).toEqual(f.parentAfterStep1)
    expect(single.sealedStopPriceMicros).toBe(275_000_000n)
    expect(single.activeStopPriceMicros).toBe(270_900_000n)
    expect(single.profitLimitPriceMicros).toBe(262_000_000n)

    const chained = Result.getOrThrow(
      verifyRatchetedProtectionGroup(f.parentAfterStep2, f.expected, { steps: [f.step1, f.step2] }),
    )
    expect(chained.replacedStopBrokerOrderIds).toEqual([f.stop0.brokerOrderId, f.stop1Active.brokerOrderId])
    expect(chained.activeStopPriceMicros).toBe(266_500_000n)

    // Also verify EquityShortBracket
    const bracketParentId = '30000000-0000-4000-8000-000000000001'
    const bracketProfit: Order = {
      ...f.parentBase,
      brokerOrderId: '30000000-0000-4000-8000-000000000002',
      parentBrokerOrderId: bracketParentId,
      clientOrderId: 'short-bracket-tp',
      orderClass: OrderClass.Simple,
    }
    const bracketStop0: Order = {
      ...f.stop0Replaced,
      parentBrokerOrderId: bracketParentId,
      orderClass: OrderClass.Simple,
    }
    const bracketStop1: Order = {
      ...f.stop1Active,
      parentBrokerOrderId: bracketParentId,
      orderClass: OrderClass.Simple,
    }
    const bracketParent = makeOrder({
      brokerOrderId: bracketParentId,
      clientOrderId: 'short-bracket-entry',
      assetId: 'asset-googl',
      symbol: 'GOOGL',
      quantityAtoms: '5000000000',
      filledQuantityAtoms: '5000000000',
      orderClass: OrderClass.Bracket,
      orderType: OrderType.Limit,
      side: OrderSide.Sell,
      limitPriceMicros: '271000000',
      status: OrderStatus.Filled,
      legs: [bracketProfit, bracketStop1],
    })
    const shortBracketResult = Result.getOrThrow(
      verifyRatchetedProtectionGroup(
        bracketParent,
        {
          symbol: 'GOOGL',
          quantityAtoms: '5000000000',
          protection: {
            _tag: 'EquityShortBracket',
            stopPriceMicros: '275000000',
            stopLimitPriceMicros: '275550000',
            profitLimitPriceMicros: '262000000',
          },
        },
        {
          steps: [
            {
              request: f.step1.request,
              priorStop: bracketStop0,
              replacementStop: bracketStop1,
              takeProfitLeg: bracketProfit,
            },
          ],
        },
      ),
    )
    expect(shortBracketResult.activeStopPriceMicros).toBe(270_900_000n)
  })

  test('allows equal (non-loosening) stop replacement and post-exit historical reconciliation with replace-time TP receipt', () => {
    const f = makeLongBracketFixture()
    const equalReq = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: f.stop0.brokerOrderId,
        symbol: 'AAPL',
        side: PositionSide.Long,
        currentStopPriceMicros: 99_000_000n,
        stopPriceMicros: 99_000_000n,
        takeProfitLimitPriceMicros: 103_000_000n,
        limitSlippageBps: 15,
        currentClientOrderId: f.stop0.clientOrderId,
        ratchetKey: 'same-level',
      }),
    )
    const equalStop1: Order = {
      ...f.stop1Active,
      clientOrderId: equalReq.clientOrderId,
      stopPriceMicros: equalReq.stopPriceMicros.toString(),
      limitPriceMicros: equalReq.stopLimitPriceMicros.toString(),
    }
    const equalResult = Result.getOrThrow(
      verifyRatchetedProtectionGroup({ ...f.parent, legs: [f.profit, equalStop1] }, f.expected, {
        steps: [{ request: equalReq, priorStop: f.stop0Replaced, replacementStop: equalStop1 }],
      }),
    )
    expect(equalResult.activeStopPriceMicros).toBe(99_000_000n)

    // Post-exit: ratcheted breakeven stop filled and TP leg canceled; replace-time step.takeProfitLeg proves TP was untouched at replace time.
    const filledStop1: Order = {
      ...f.stop1Active,
      status: OrderStatus.Filled,
      filledQuantityAtoms: '10000000000',
      filledAt: '2026-12-10T16:30:00.000Z',
    }
    const canceledProfit: Order = {
      ...f.profit,
      status: OrderStatus.Canceled,
      canceledAt: '2026-12-10T16:30:00.000Z',
    }
    const postExit = Result.getOrThrow(
      verifyRatchetedProtectionGroup({ ...f.parent, legs: [canceledProfit, filledStop1] }, f.expected, {
        steps: [f.step1],
      }),
    )
    expect(postExit.activeStopLeg.status).toBe(OrderStatus.Filled)
  })

  test('fails closed on empty lineage, loosened stop, crossed take-profit, and broken replaced_by/replaces links', () => {
    const f = makeLongBracketFixture()

    // Empty lineage
    const empty = verifyRatchetedProtectionGroup(f.parentAfterStep1, f.expected, { steps: [] })
    expect(Result.isFailure(empty) && empty.failure.reason).toBe('EMPTY_LINEAGE')

    // Loosened stop (hand-crafted request bypassing builder)
    const loosenedRequest: AtomicStopReplaceRequest = {
      ...f.req1,
      stopPriceMicros: 98_500_000n,
      stopLimitPriceMicros: 98_300_000n,
    }
    const loosenedStop: Order = {
      ...f.stop1Active,
      stopPriceMicros: '98500000',
      limitPriceMicros: '98300000',
    }
    const loosened = verifyRatchetedProtectionGroup({ ...f.parent, legs: [f.profit, loosenedStop] }, f.expected, {
      steps: [{ request: loosenedRequest, priorStop: f.stop0Replaced, replacementStop: loosenedStop }],
    })
    expect(Result.isFailure(loosened)).toBe(true)
    if (Result.isFailure(loosened)) {
      expect(loosened.failure.reason).toBe('STEP_LINEAGE_FAILED')
      expect(loosened.failure.lineageReason).toBe('STOP_LOOSENS_PROTECTION')
    }

    // Crossed take-profit (LONG stop >= TP 103.00)
    const crossedRequest: AtomicStopReplaceRequest = {
      ...f.req1,
      stopPriceMicros: 103_000_000n,
      stopLimitPriceMicros: 102_800_000n,
    }
    const crossedStop: Order = {
      ...f.stop1Active,
      stopPriceMicros: '103000000',
      limitPriceMicros: '102800000',
    }
    const crossed = verifyRatchetedProtectionGroup({ ...f.parent, legs: [f.profit, crossedStop] }, f.expected, {
      steps: [{ request: crossedRequest, priorStop: f.stop0Replaced, replacementStop: crossedStop }],
    })
    expect(Result.isFailure(crossed)).toBe(true)
    if (Result.isFailure(crossed)) {
      expect(crossed.failure.reason).toBe('STEP_LINEAGE_FAILED')
      expect(crossed.failure.lineageReason).toBe('STOP_CROSSES_TAKE_PROFIT')
    }

    // Broken replacedBy link
    const brokenReplacedBy = verifyRatchetedProtectionGroup(f.parentAfterStep1, f.expected, {
      steps: [{ ...f.step1, priorStop: { ...f.stop0Replaced, replacedBy: '99999999-9999-4999-8999-999999999999' } }],
    })
    expect(Result.isFailure(brokenReplacedBy)).toBe(true)
    if (Result.isFailure(brokenReplacedBy)) {
      expect(brokenReplacedBy.failure.reason).toBe('STEP_LINEAGE_FAILED')
      expect(brokenReplacedBy.failure.lineageReason).toBe('BROKEN_REPLACED_BY_LINEAGE')
    }

    // Broken replaces link
    const brokenReplaces = verifyRatchetedProtectionGroup(
      { ...f.parent, legs: [f.profit, { ...f.stop1Active, replaces: '99999999-9999-4999-8999-999999999999' }] },
      f.expected,
      {
        steps: [
          {
            ...f.step1,
            replacementStop: { ...f.stop1Active, replaces: '99999999-9999-4999-8999-999999999999' },
          },
        ],
      },
    )
    expect(Result.isFailure(brokenReplaces)).toBe(true)
    if (Result.isFailure(brokenReplaces)) {
      expect(brokenReplaces.failure.reason).toBe('STEP_LINEAGE_FAILED')
      expect(brokenReplaces.failure.lineageReason).toBe('BROKEN_REPLACES_LINEAGE')
    }

    // Prior stop not marked replaced
    const notReplaced = verifyRatchetedProtectionGroup(f.parentAfterStep1, f.expected, {
      steps: [{ ...f.step1, priorStop: { ...f.stop0Replaced, status: OrderStatus.Held } }],
    })
    expect(Result.isFailure(notReplaced)).toBe(true)
    if (Result.isFailure(notReplaced)) {
      expect(notReplaced.failure.lineageReason).toBe('PRIOR_ORDER_NOT_REPLACED')
    }
  })

  test('fails closed on anchor mismatch, chain gap, missing/tampered TP, quantity/symbol tampering, and active stop drift', () => {
    const f = makeLongBracketFixture()

    // Anchor stop price does not match sealed entry plan
    const wrongAnchor = verifyRatchetedProtectionGroup(f.parentAfterStep1, f.expected, {
      steps: [{ ...f.step1, priorStop: { ...f.stop0Replaced, stopPriceMicros: '98500000' } }],
    })
    expect(Result.isFailure(wrongAnchor) && wrongAnchor.failure.reason).toBe('ANCHOR_STOP_MISMATCH')

    // Missing hop in 2-step chain (passing step2 alone fails anchor check because step2.priorStop.replaces is set and price differs)
    const missingHop = verifyRatchetedProtectionGroup(f.parentAfterStep2, f.expected, { steps: [f.step2] })
    expect(Result.isFailure(missingHop) && missingHop.failure.reason).toBe('ANCHOR_STOP_MISMATCH')

    // Broken continuity between step1 and step2
    const brokenChain = verifyRatchetedProtectionGroup(f.parentAfterStep2, f.expected, {
      steps: [
        f.step1,
        {
          ...f.step2,
          priorStop: { ...f.stop1Replaced, stopPriceMicros: '100100000' },
          request: { ...f.req2, currentStopPriceMicros: 100_100_000n },
        },
      ],
    })
    expect(Result.isFailure(brokenChain) && brokenChain.failure.reason).toBe('BROKEN_CHAIN_CONTINUITY')

    // Missing take-profit leg on parent
    const missingTp = verifyRatchetedProtectionGroup({ ...f.parent, legs: [f.stop1Active] }, f.expected, {
      steps: [f.step1],
    })
    expect(Result.isFailure(missingTp) && missingTp.failure.reason).toBe('INVALID_GROUP_STRUCTURE')

    // Tampered take-profit price
    const tamperedTpPrice = verifyRatchetedProtectionGroup(
      { ...f.parent, legs: [{ ...f.profit, limitPriceMicros: '104000000' }, f.stop1Active] },
      f.expected,
      { steps: [f.step1] },
    )
    expect(Result.isFailure(tamperedTpPrice) && tamperedTpPrice.failure.reason).toBe('INVALID_TAKE_PROFIT_PRICE')

    // Take-profit leg marked replaced
    const replacedTp = verifyRatchetedProtectionGroup(
      { ...f.parent, legs: [{ ...f.profit, status: OrderStatus.Replaced, replacedBy: 'other' }, f.stop1Active] },
      f.expected,
      { steps: [f.step1] },
    )
    expect(Result.isFailure(replacedTp) && replacedTp.failure.reason).toBe('TAKE_PROFIT_LEG_MUTATED')

    // Active stop drifted from final audited replacement stop
    const driftedActive = verifyRatchetedProtectionGroup(
      { ...f.parent, legs: [f.profit, { ...f.stop1Active, stopPriceMicros: '100060000' }] },
      f.expected,
      { steps: [f.step1] },
    )
    expect(Result.isFailure(driftedActive) && driftedActive.failure.reason).toBe('ACTIVE_STOP_MISMATCH')

    // Active stop already replaced again beyond provided lineage
    const activeAlreadyReplaced = verifyRatchetedProtectionGroup(
      {
        ...f.parent,
        legs: [f.profit, { ...f.stop1Active, status: OrderStatus.Replaced, replacedBy: f.stop2Active.brokerOrderId }],
      },
      f.expected,
      { steps: [f.step1] },
    )
    expect(Result.isFailure(activeAlreadyReplaced) && activeAlreadyReplaced.failure.reason).toBe('ACTIVE_STOP_MISMATCH')

    // Quantity tampering on active stop
    const qtyTampered = verifyRatchetedProtectionGroup(
      { ...f.parent, legs: [f.profit, { ...f.stop1Active, quantityAtoms: '9000000000' }] },
      f.expected,
      { steps: [f.step1] },
    )
    expect(Result.isFailure(qtyTampered) && qtyTampered.failure.reason).toBe('ACTIVE_STOP_MISMATCH')

    // Symbol tampering on active stop
    const symbolTampered = verifyRatchetedProtectionGroup(
      { ...f.parent, legs: [f.profit, { ...f.stop1Active, symbol: 'MSFT' }] },
      f.expected,
      { steps: [f.step1] },
    )
    expect(Result.isFailure(symbolTampered) && symbolTampered.failure.reason).toBe('INVALID_LEG_TERMS')

    // Short loosened stop (higher stop price than sealed initial stop)
    const s = makeShortOcoFixture()
    const shortLoosenedReq: AtomicStopReplaceRequest = {
      ...s.step1.request,
      stopPriceMicros: 276_000_000n,
      stopLimitPriceMicros: 276_550_000n,
    }
    const shortLoosenedStop: Order = {
      ...s.stop1Active,
      stopPriceMicros: '276000000',
      limitPriceMicros: '276550000',
    }
    const shortLoosened = verifyRatchetedProtectionGroup({ ...s.parentBase, legs: [shortLoosenedStop] }, s.expected, {
      steps: [{ request: shortLoosenedReq, priorStop: s.stop0Replaced, replacementStop: shortLoosenedStop }],
    })
    expect(Result.isFailure(shortLoosened)).toBe(true)
    if (Result.isFailure(shortLoosened)) {
      expect(shortLoosened.failure.reason).toBe('STEP_LINEAGE_FAILED')
      expect(shortLoosened.failure.lineageReason).toBe('STOP_LOOSENS_PROTECTION')
    }
  })
})

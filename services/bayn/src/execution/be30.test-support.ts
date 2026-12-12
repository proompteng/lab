import { OrderStatus } from '../broker/alpaca/model'
import { be30CostBuffer } from './be30'
import type { DynamicExitSnapshot } from './dynamic-exit-policy'

export const be30Basis = {
  intentId: '1'.repeat(64),
  entryDecisionHash: '2'.repeat(64),
  authorityGenerationHash: '3'.repeat(64),
  cycleId: '4'.repeat(64),
  accountId: 'test-account',
  reconciliationId: '5'.repeat(64),
  excursionContentHash: '6'.repeat(64),
  validUntil: '2026-12-11T15:32:05.000Z',
  parentBrokerOrderId: 'bracket',
  profitBrokerOrderId: 'target',
  profitClientOrderId: 'target-client',
}

export const be30Snapshot = (side: 'LONG' | 'SHORT', excursionBps = 30, entryDollars = 100): DynamicExitSnapshot => {
  const price = BigInt(entryDollars) * 1_000_000n
  const direction = side === 'LONG' ? 1n : -1n
  const quantity = 5_000_000_000n
  const asOf = '2026-12-11T15:32:03.000Z'
  return {
    symbol: 'AAPL',
    side,
    asOf,
    feeSlippageBufferMicros: be30CostBuffer(price),
    entry: {
      filledAt: '2026-12-11T15:30:21.123Z',
      status: OrderStatus.Filled,
      priceMicros: price,
      orderedQuantityAtoms: quantity,
      filledQuantityAtoms: quantity,
    },
    protection: {
      observedAt: asOf,
      openQuantityAtoms: quantity,
      stopQuantityAtoms: quantity,
      stopFilledQuantityAtoms: 0n,
      stopStatus: OrderStatus.New,
      initialStopPriceMicros: price - direction * 1_000_000n,
      stopPriceMicros: price - direction * 1_000_000n,
      stopLimitPriceMicros: price - direction * 1_050_000n,
      takeProfit: {
        priceMicros: price + direction * 2_000_000n,
        quantityAtoms: quantity,
        filledQuantityAtoms: 0n,
        status: OrderStatus.New,
      },
      identity: {
        brokerOrderId: 'stop',
        currentClientOrderId: 'stop-client',
        existingClientOrderIds: ['bracket-client', 'target-client'],
      },
    },
    quote: {
      symbol: 'AAPL',
      observedAt: asOf,
      bidMicros: price + direction * 600_000n,
      askMicros: price + direction * 600_000n + 10_000n,
    },
    completedBarMfe: {
      throughAt: '2026-12-11T15:32:00.000Z',
      peakPriceMicros: price + (direction * price * BigInt(excursionBps)) / 10_000n,
    },
  }
}

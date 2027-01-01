import { Result, pipe } from 'effect'

import { AccountStatus, DiscrepancyKind, type Position } from '../execution/contracts'
import { reportedPositionBasis } from './position-cost-reporting'
import {
  absolute,
  compareValue,
  fail,
  indexUniqueMap,
  instant,
  integer,
  type DiscrepancyInput,
  type ProjectedPosition,
  type ReconciliationAccountSource,
  type ReconciliationDecision,
  type ReconciliationSnapshot,
} from './broker-model'

export interface PositionComparison {
  readonly difference: bigint
  readonly discrepancies: readonly DiscrepancyInput[]
}

const matchesReportedBasis = (input: {
  readonly priceAtomsDenominator: bigint
  readonly priceAtomsNumerator: bigint
  readonly quantity: bigint
  readonly averagePriceMicros: bigint
  readonly costMicros: bigint
}): boolean => {
  const { priceAtomsDenominator, priceAtomsNumerator, quantity, averagePriceMicros, costMicros } = input
  const { averageMicros, atomAverageMicros, weightedCost, atomAverageCost, microAverageCost } = reportedPositionBasis(
    priceAtomsNumerator,
    priceAtomsDenominator,
    quantity,
  )
  return (
    (averagePriceMicros === averageMicros && (costMicros === weightedCost || costMicros === microAverageCost)) ||
    (averagePriceMicros === atomAverageMicros && costMicros === atomAverageCost)
  )
}

const comparePosition = (
  snapshot: ReconciliationSnapshot,
  observed: ReadonlyMap<string, Position>,
  projected: ReadonlyMap<string, ProjectedPosition>,
  symbol: string,
): ReconciliationDecision<PositionComparison> => {
  const expectedPosition = projected.get(symbol)
  const observedPosition = observed.get(symbol)
  const expectedQuantityText = expectedPosition?.quantityAtoms ?? '0'
  const observedQuantityText = observedPosition?.quantityAtoms ?? '0'
  const expectedCostText = expectedPosition?.costBasisMicros ?? '0'
  return pipe(
    Result.all({
      expectedQuantity: integer('projected-position-quantity', symbol, expectedQuantityText),
      observedQuantity: integer('position-quantity', symbol, observedQuantityText),
      expectedCost: integer('projected-position-cost', symbol, expectedCostText),
      basisDenominator: integer(
        'projected-position-quantity',
        symbol,
        expectedPosition?.costBasisAnchor?.priceAtomsDenominator ?? expectedQuantityText,
      ).pipe(
        Result.map((value) =>
          expectedPosition?.costBasisAnchor === null || expectedPosition === undefined ? absolute(value) : value,
        ),
      ),
      basisNumerator: integer(
        'projected-position-cost',
        symbol,
        expectedPosition?.costBasisAnchor?.priceAtomsNumerator ?? expectedCostText,
      ).pipe(
        Result.map((value) =>
          expectedPosition?.costBasisAnchor === null || expectedPosition === undefined
            ? absolute(value) * 1_000_000_000_000n
            : value,
        ),
      ),
      averagePrice: integer('position-average-price', symbol, observedPosition?.averageEntryPriceMicros ?? '0'),
      observedCost:
        observedPosition === undefined
          ? Result.succeed(0n)
          : integer('position-cost-basis', symbol, observedPosition.costBasisMicros),
    }),
    Result.flatMap(
      ({
        expectedCost,
        expectedQuantity,
        observedCost,
        observedQuantity,
        averagePrice,
        basisDenominator,
        basisNumerator,
      }) => {
        // A partial disposal preserves the verified entry average, while posted fills allocate whole micros.
        // Both broker fields must reproduce from that basis; ledger and cash amounts remain exact.
        const reportedAverageMatches =
          expectedQuantity === observedQuantity &&
          observedQuantity !== 0n &&
          expectedCost * observedQuantity > 0n &&
          (observedCost === 0n || observedCost * observedQuantity > 0n) &&
          basisDenominator > 0n &&
          basisNumerator > 0n &&
          matchesReportedBasis({
            priceAtomsDenominator: basisDenominator,
            priceAtomsNumerator: basisNumerator,
            quantity: absolute(observedQuantity),
            averagePriceMicros: averagePrice,
            costMicros: absolute(observedCost),
          })
        return pipe(
          Result.all({
            quantity: compareValue(
              snapshot.accountId,
              DiscrepancyKind.Position,
              `${symbol}:quantity`,
              expectedQuantity.toString(),
              observedQuantity.toString(),
            ),
            cost: compareValue(
              snapshot.accountId,
              DiscrepancyKind.Position,
              `${symbol}:cost`,
              expectedCost.toString(),
              (reportedAverageMatches ? expectedCost : observedCost).toString(),
            ),
          }),
          Result.map(({ cost, quantity }) => ({
            difference: absolute(expectedQuantity - observedQuantity),
            discrepancies: [...quantity, ...cost],
          })),
        )
      },
    ),
  )
}

export const comparePositions = (snapshot: ReconciliationSnapshot): ReconciliationDecision<PositionComparison> => {
  const observed = indexUniqueMap(snapshot.positions, (position) => position.symbol, 'broker-position')
  if (Result.isFailure(observed)) return Result.fail(observed.failure)
  const projected = indexUniqueMap(snapshot.projectedPositions, (position) => position.symbol, 'projected-position')
  if (Result.isFailure(projected)) return Result.fail(projected.failure)
  const symbolSet = new Set<string>(observed.success.keys())
  for (const symbol of projected.success.keys()) symbolSet.add(symbol)
  const symbols = [...symbolSet].sort()
  let difference = 0n
  const discrepancies: DiscrepancyInput[] = []
  for (const symbol of symbols) {
    const comparison = comparePosition(snapshot, observed.success, projected.success, symbol)
    if (Result.isFailure(comparison)) return Result.fail(comparison.failure)
    difference += comparison.success.difference
    for (const item of comparison.success.discrepancies) discrepancies.push(item)
  }
  return Result.succeed({ difference, discrepancies })
}

const accountBinding = (
  source: ReconciliationAccountSource,
  identity: string,
  expectedAccountId: string,
  observedAccountId: string,
): ReconciliationDecision<void> =>
  observedAccountId === expectedAccountId
    ? Result.succeed(undefined)
    : fail({ _tag: 'AccountBindingMismatch', source, identity, expectedAccountId, observedAccountId })

export const validateAccountBindings = (snapshot: ReconciliationSnapshot): ReconciliationDecision<void> => {
  const account = accountBinding('account', snapshot.account.accountId, snapshot.accountId, snapshot.account.accountId)
  if (Result.isFailure(account)) return account
  const valuation = accountBinding(
    'valuation',
    snapshot.valuation.valuationId,
    snapshot.accountId,
    snapshot.valuation.accountId,
  )
  if (Result.isFailure(valuation)) return valuation
  for (const position of snapshot.positions) {
    if (position.accountId !== snapshot.accountId) {
      return accountBinding('position', position.symbol, snapshot.accountId, position.accountId)
    }
  }
  for (const order of snapshot.orders) {
    if (order.accountId !== snapshot.accountId) {
      return accountBinding('order', order.brokerOrderId, snapshot.accountId, order.accountId)
    }
  }
  for (const fill of snapshot.fills) {
    if (fill.accountId !== snapshot.accountId) {
      return accountBinding('fill', fill.fillId, snapshot.accountId, fill.accountId)
    }
  }
  return Result.succeed(undefined)
}

export interface ScalarComparison {
  readonly difference: bigint
  readonly discrepancies: readonly DiscrepancyInput[]
}

export const compareCash = (snapshot: ReconciliationSnapshot): ReconciliationDecision<ScalarComparison> =>
  pipe(
    Result.all({
      expected: integer('expected-cash', snapshot.accountId, snapshot.expectedCashMicros),
      observed: integer('account-cash', snapshot.accountId, snapshot.account.cashMicros),
    }),
    Result.flatMap(({ expected, observed }) =>
      pipe(
        compareValue(
          snapshot.accountId,
          DiscrepancyKind.Cash,
          snapshot.accountId,
          expected.toString(),
          observed.toString(),
        ),
        Result.map((discrepancies) => ({ difference: observed - expected, discrepancies })),
      ),
    ),
  )

export const compareEquity = (snapshot: ReconciliationSnapshot): ReconciliationDecision<ScalarComparison> =>
  pipe(
    Result.all({
      expected: integer('valuation-equity', snapshot.accountId, snapshot.valuation.equityMicros),
      observed: integer('account-equity', snapshot.accountId, snapshot.account.equityMicros),
    }),
    Result.flatMap(({ expected, observed }) =>
      pipe(
        // Separate responses are not atomic, even when their receipt timestamps coincide.
        snapshot.positions.some((position) => position.quantityAtoms !== '0')
          ? Result.succeed<readonly DiscrepancyInput[]>([])
          : compareValue(
              snapshot.accountId,
              DiscrepancyKind.Valuation,
              snapshot.accountId,
              expected.toString(),
              observed.toString(),
            ),
        Result.map((discrepancies) => ({ difference: observed - expected, discrepancies })),
      ),
    ),
  )

export const compareAccountStatus = (
  snapshot: ReconciliationSnapshot,
): ReconciliationDecision<readonly DiscrepancyInput[]> =>
  compareValue(
    snapshot.accountId,
    DiscrepancyKind.Account,
    snapshot.accountId,
    AccountStatus.Active,
    snapshot.account.status,
  )

export const compareLedger = (snapshot: ReconciliationSnapshot): ReconciliationDecision<readonly DiscrepancyInput[]> =>
  snapshot.ledgerExact
    ? Result.succeed([])
    : compareValue(
        snapshot.accountId,
        DiscrepancyKind.Accounting,
        `${snapshot.accountId}:ledger`,
        'EXACT',
        `MISMATCH:${snapshot.accountingHash}`,
      )

export interface TemporalMetrics {
  readonly brokerPollAgeMs: number
  readonly oldestUnknownMutationAgeMs: number
}

export const temporalMetrics = (snapshot: ReconciliationSnapshot): ReconciliationDecision<TemporalMetrics> => {
  const reconciledAt = instant('reconciledAt', snapshot.accountId, snapshot.reconciledAt)
  if (Result.isFailure(reconciledAt)) return Result.fail(reconciledAt.failure)
  const accountObservedAt = instant('account.observedAt', snapshot.account.accountId, snapshot.account.observedAt)
  if (Result.isFailure(accountObservedAt)) return Result.fail(accountObservedAt.failure)
  const valuationAsOf = instant('valuation.asOf', snapshot.valuation.valuationId, snapshot.valuation.asOf)
  if (Result.isFailure(valuationAsOf)) return Result.fail(valuationAsOf.failure)
  let minBrokerTime = Math.min(accountObservedAt.success, valuationAsOf.success)
  for (const position of snapshot.positions) {
    const parsed = instant('position.observedAt', position.symbol, position.observedAt)
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
    if (parsed.success < minBrokerTime) minBrokerTime = parsed.success
  }
  let lastOrderObservedAt: string | undefined
  let lastOrderObservedAtMs = 0
  let seenOrderObservedAt: Map<string, number> | undefined
  for (const order of snapshot.orders) {
    const observedAt = order.observedAt
    let parsedMs: number
    if (observedAt === lastOrderObservedAt) {
      parsedMs = lastOrderObservedAtMs
    } else if (seenOrderObservedAt !== undefined && seenOrderObservedAt.has(observedAt)) {
      parsedMs = seenOrderObservedAt.get(observedAt)!
      lastOrderObservedAt = observedAt
      lastOrderObservedAtMs = parsedMs
    } else {
      const parsed = instant('order.observedAt', order.brokerOrderId, observedAt)
      if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
      parsedMs = parsed.success
      if (lastOrderObservedAt !== undefined) {
        seenOrderObservedAt ??= new Map([[lastOrderObservedAt, lastOrderObservedAtMs]])
        seenOrderObservedAt.set(observedAt, parsedMs)
      }
      lastOrderObservedAt = observedAt
      lastOrderObservedAtMs = parsedMs
    }
    if (parsedMs < minBrokerTime) minBrokerTime = parsedMs
  }
  let minUnknownTime: number | undefined
  for (const intent of snapshot.intents) {
    if (intent.unknownSince === undefined) continue
    const parsed = instant('intent.unknownSince', intent.intentId, intent.unknownSince)
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
    if (minUnknownTime === undefined || parsed.success < minUnknownTime) minUnknownTime = parsed.success
  }
  return Result.succeed({
    brokerPollAgeMs: Math.max(0, reconciledAt.success - minBrokerTime),
    oldestUnknownMutationAgeMs: minUnknownTime === undefined ? 0 : Math.max(0, reconciledAt.success - minUnknownTime),
  })
}

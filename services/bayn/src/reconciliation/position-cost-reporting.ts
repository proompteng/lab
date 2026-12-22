import type { FeeAccrual } from '../accounting/fee-accrual'
import type { AccountingTransaction } from '../accounting/schema'
import { equityShortAccountingSchemaVersion } from '../accounting/schema'
import { accountTradingDate } from '../time'
import { OrderSide } from '../execution/contracts'
import type { ProjectedPosition } from '../simulation-reconciliation/broker-model'
import { compareCodePoint } from '../compare'

type CoinAccrual = Extract<FeeAccrual, { readonly kind: 'COIN' }>
interface WeightedPosition {
  readonly quantity: bigint
  readonly nativeCost: bigint
  readonly numerator: bigint
  readonly denominator: bigint
}

export const reportedPositionBasis = (numerator: bigint, denominator: bigint, quantity: bigint) => {
  const averageAtoms = (numerator * 2n + denominator) / (denominator * 2n)
  const averageMicros = (numerator * 2n + denominator * 1000n) / (denominator * 2000n)
  const divisor = denominator * 1_000_000_000_000n
  return {
    averageMicros,
    atomAverageMicros: (averageAtoms + 500n) / 1000n,
    weightedCost: (numerator * quantity * 2n + divisor) / (divisor * 2n),
    atomAverageCost: (averageAtoms * quantity + 500_000_000_000n) / 1_000_000_000_000n,
    microAverageCost: (averageMicros * quantity + 500_000_000n) / 1_000_000_000n,
  }
}

const greatestCommonDivisor = (left: bigint, right: bigint): bigint => {
  while (right !== 0n) [left, right] = [right, left % right]
  return left
}

const applyTrade = (state: WeightedPosition, trade: AccountingTransaction): WeightedPosition | null => {
  const quantity = state.quantity + BigInt(trade.quantityDeltaAtoms)
  const nativeCost = state.nativeCost + BigInt(trade.costBasisDeltaMicros)
  if (quantity < 0n || nativeCost < 0n || (quantity === 0n && nativeCost !== 0n)) return null
  if (quantity === 0n) return { quantity, nativeCost, numerator: 0n, denominator: 1n }
  if (trade.side === OrderSide.Sell) return { ...state, quantity, nativeCost }
  const numerator =
    state.numerator * state.quantity + BigInt(trade.quantityAtoms) * BigInt(trade.priceAtoms) * state.denominator
  const denominator = state.denominator * quantity
  const divisor = greatestCommonDivisor(numerator, denominator)
  return { quantity, nativeCost, numerator: numerator / divisor, denominator: denominator / divisor }
}

const cohortSources = (
  accrual: CoinAccrual,
  trades: ReadonlyMap<string, AccountingTransaction>,
): readonly AccountingTransaction[] | null => {
  const sources: AccountingTransaction[] = []
  for (const source of accrual.sourceTrades) {
    const trade = trades.get(source.transactionId)
    if (
      trade === undefined ||
      trade.side !== OrderSide.Buy ||
      trade.accountId !== accrual.accountId ||
      trade.symbol !== accrual.symbol ||
      trade.occurredAt > accrual.observedAt ||
      trade.quantityAtoms !== source.quantityAtoms ||
      trade.priceAtoms !== source.priceAtoms
    )
      return null
    sources.push(trade)
  }
  return sources
}

const equityPositionCostAnchor = (
  position: Omit<ProjectedPosition, 'costBasisAnchor'>,
  trades: readonly AccountingTransaction[],
  observedAt: string,
): ProjectedPosition['costBasisAnchor'] => {
  const direction = BigInt(position.quantityAtoms) < 0n ? -1n : 1n
  const openingSide = direction < 0n ? OrderSide.Sell : OrderSide.Buy
  let state = { quantity: 0n, nativeCost: 0n, averageMicros: 0n, openedAt: '' }
  for (const trade of trades) {
    if (trade.occurredAt > observedAt) return null
    if (direction < 0n && trade.schemaVersion !== equityShortAccountingSchemaVersion) return null
    const quantity = state.quantity + direction * BigInt(trade.quantityDeltaAtoms)
    const nativeCost = state.nativeCost + direction * BigInt(trade.costBasisDeltaMicros)
    if (quantity < 0n || nativeCost < 0n || (quantity === 0n && nativeCost !== 0n)) return null
    if (quantity === 0n) {
      state = { quantity, nativeCost, averageMicros: 0n, openedAt: '' }
      continue
    }
    const denominator = quantity * 1000n
    const numerator =
      state.averageMicros * state.quantity * 1000n + BigInt(trade.quantityAtoms) * BigInt(trade.priceAtoms)
    state = {
      quantity,
      nativeCost,
      // Alpaca carries the rounded intraday average into the next opening fill.
      averageMicros:
        trade.side === openingSide ? (numerator * 2n + denominator) / (denominator * 2n) : state.averageMicros,
      openedAt: state.openedAt || trade.occurredAt,
    }
  }
  if (
    state.quantity <= 0n ||
    state.averageMicros <= 0n ||
    (direction * state.quantity).toString() !== position.quantityAtoms ||
    (direction * state.nativeCost).toString() !== position.costBasisMicros ||
    accountTradingDate(state.openedAt) !== accountTradingDate(observedAt)
  )
    return null
  return { priceAtomsNumerator: (state.averageMicros * 1000n).toString(), priceAtomsDenominator: '1' }
}

export const positionCostAnchor = (
  accountId: string,
  position: Omit<ProjectedPosition, 'costBasisAnchor'>,
  transactions: readonly AccountingTransaction[],
  accruals: readonly FeeAccrual[],
  observedAt: string,
  fillExecutionTimes: ReadonlyMap<string, string>,
): ProjectedPosition['costBasisAnchor'] => {
  const native = transactions
    .filter((t) => t.accountId === accountId && t.symbol === position.symbol)
    .toSorted(
      (a, b) => compareCodePoint(a.occurredAt, b.occurredAt) || compareCodePoint(a.transactionId, b.transactionId),
    )
  if (!position.symbol.includes('/')) {
    let quantity = 0n
    let cost = 0n
    let firstOpen = 0
    for (const [index, trade] of native.entries()) {
      quantity += BigInt(trade.quantityDeltaAtoms)
      cost += BigInt(trade.costBasisDeltaMicros)
      // A flat millisecond boundary makes all earlier fill ordering irrelevant to the current average.
      if (quantity === 0n && cost === 0n && native[index + 1]?.occurredAt !== trade.occurredAt) firstOpen = index + 1
    }
    const ordered = []
    const timestamps = new Set<string>()
    for (const trade of native.slice(firstOpen)) {
      const at = fillExecutionTimes.get(trade.brokerEventId)
      if (at === undefined || `${at.slice(0, 23)}Z` !== trade.occurredAt || timestamps.has(at)) return null
      timestamps.add(at)
      ordered.push({ trade, at })
    }
    return equityPositionCostAnchor(
      position,
      ordered.toSorted((a, b) => compareCodePoint(a.at, b.at)).map(({ trade }) => trade),
      observedAt,
    )
  }
  const byId = new Map(native.map((trade) => [trade.transactionId, trade]))
  const cohorts = accruals
    .filter((a): a is CoinAccrual => a.kind === 'COIN' && a.accountId === accountId && a.symbol === position.symbol)
    .toSorted((a, b) => compareCodePoint(a.observedAt, b.observedAt))
  const initial = cohorts.findLast((cohort) => {
    const sources = cohortSources(cohort, byId)
    return (
      sources !== null &&
      sources.reduce((sum, t) => sum + BigInt(t.quantityAtoms), 0n).toString() === cohort.projectedQuantityAtoms &&
      sources.reduce((sum, t) => sum + BigInt(t.costBasisDeltaMicros), 0n).toString() === cohort.projectedCostMicros
    )
  })
  if (initial === undefined) return null
  const initialIds = new Set(initial.sourceTrades.map((t) => t.transactionId))
  const firstSourceAt = native
    .filter((t) => initialIds.has(t.transactionId))
    .reduce((first, t) => (t.occurredAt < first ? t.occurredAt : first), initial.observedAt)
  const relevant = native.filter((t) => t.occurredAt >= firstSourceAt)
  const applied = new Set<string>()
  let state: WeightedPosition = { quantity: 0n, nativeCost: 0n, numerator: 0n, denominator: 1n }
  for (const cohort of cohorts.slice(cohorts.indexOf(initial))) {
    const sources = cohortSources(cohort, byId)
    if (sources === null || sources.some((t) => applied.has(t.transactionId))) return null
    const sourceIds = new Set(sources.map((t) => t.transactionId))
    for (const trade of relevant) {
      if (
        applied.has(trade.transactionId) ||
        (!sourceIds.has(trade.transactionId) &&
          !(trade.side === OrderSide.Sell && trade.occurredAt <= cohort.observedAt))
      )
        continue
      const next = applyTrade(state, trade)
      if (next === null) return null
      state = next
      applied.add(trade.transactionId)
    }
    if (
      state.quantity.toString() !== cohort.projectedQuantityAtoms ||
      state.nativeCost.toString() !== cohort.projectedCostMicros
    )
      return null
    const quantity = BigInt(cohort.observedQuantityAtoms)
    const nativeCost = BigInt(cohort.observedCostMicros)
    const reporting = reportedPositionBasis(state.numerator, state.denominator, quantity)
    if (
      quantity >= state.quantity ||
      nativeCost > state.nativeCost ||
      (nativeCost !== reporting.weightedCost && nativeCost !== reporting.atomAverageCost)
    )
      return null
    state = { ...state, quantity, nativeCost }
  }
  for (const trade of relevant) {
    if (applied.has(trade.transactionId)) continue
    const next = applyTrade(state, trade)
    if (next === null) return null
    state = next
  }
  if (
    state.quantity <= 0n ||
    state.quantity.toString() !== position.quantityAtoms ||
    state.nativeCost.toString() !== position.costBasisMicros
  )
    return null
  return { priceAtomsNumerator: state.numerator.toString(), priceAtomsDenominator: state.denominator.toString() }
}

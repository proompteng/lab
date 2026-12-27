import { Data, Result } from 'effect'

import {
  isStopProtection,
  isBracketProtection,
  isEquityShortProtection,
  type NativeProtection,
} from '../../execution/contracts'
import type { ObservedBrokerState } from './observed-snapshot'
import { quantityScale } from '../../quantity'
import { OrderClass, OrderSide, OrderStatus, OrderType, PositionSide, TimeInForce, U128_MAX, type Order } from './model'
import {
  verifyReplacedStopLineage,
  type AtomicStopReplaceRequest,
  type StopReplaceLineageErrorReason,
  type VerifiedReplacedStopLineage,
} from './replace-order'

export interface RatchetedStopLineageStep {
  readonly request: AtomicStopReplaceRequest
  readonly priorStop: Order
  readonly replacementStop: Order
  readonly takeProfitLeg?: Order
  readonly priorTakeProfitLeg?: Order
}

export interface RatchetedStopLineage {
  readonly steps: readonly RatchetedStopLineageStep[]
}

export interface ExpectedProtectionGroup {
  readonly symbol: string
  readonly quantityAtoms: string
  readonly protection: NativeProtection
  readonly ratchetedStopLineage?: RatchetedStopLineage
}

export type ProtectionGroupLineageErrorReason =
  | 'STANDALONE_STOP_UNSUPPORTED'
  | 'INVALID_GROUP_STRUCTURE'
  | 'INVALID_LEG_TERMS'
  | 'INVALID_TAKE_PROFIT_PRICE'
  | 'TAKE_PROFIT_LEG_MUTATED'
  | 'EMPTY_LINEAGE'
  | 'ANCHOR_STOP_MISMATCH'
  | 'STEP_LINEAGE_FAILED'
  | 'BROKEN_CHAIN_CONTINUITY'
  | 'ACTIVE_STOP_MISMATCH'
  | 'DUPLICATE_ORDER_IDENTITY'
  | 'INSUFFICIENT_COVERAGE'

export class ProtectionGroupLineageError extends Data.TaggedError('ProtectionGroupLineageError')<{
  readonly reason: ProtectionGroupLineageErrorReason
  readonly message: string
  readonly stepIndex?: number
  readonly lineageReason?: StopReplaceLineageErrorReason
}> {}

export interface VerifiedRatchetedProtectionGroup {
  readonly legs: readonly Order[]
  readonly profitLeg: Order
  readonly activeStopLeg: Order
  readonly originalStopBrokerOrderId: string
  readonly replacedStopBrokerOrderIds: readonly string[]
  readonly verifiedSteps: readonly VerifiedReplacedStopLineage[]
  readonly sealedStopPriceMicros: bigint
  readonly activeStopPriceMicros: bigint
  readonly activeStopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
}

const parsePositiveMicros = (value: string | undefined): bigint | undefined => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= U128_MAX ? parsed : undefined
}

const parseNonNegativeMicros = (value: string): bigint | undefined => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed >= 0n && parsed <= U128_MAX ? parsed : undefined
}

const failGroupLineage = (
  reason: ProtectionGroupLineageErrorReason,
  message: string,
  extra?: { readonly stepIndex?: number; readonly lineageReason?: StopReplaceLineageErrorReason },
): Result.Result<never, ProtectionGroupLineageError> =>
  Result.fail(
    new ProtectionGroupLineageError({
      reason,
      message,
      ...(extra?.stepIndex === undefined ? {} : { stepIndex: extra.stepIndex }),
      ...(extra?.lineageReason === undefined ? {} : { lineageReason: extra.lineageReason }),
    }),
  )

const sameSealedTakeProfitIdentity = (observedProfit: Order, stepProfit: Order): boolean =>
  stepProfit.brokerOrderId === observedProfit.brokerOrderId &&
  stepProfit.clientOrderId === observedProfit.clientOrderId &&
  stepProfit.accountId === observedProfit.accountId &&
  stepProfit.assetId === observedProfit.assetId &&
  stepProfit.assetClass === observedProfit.assetClass &&
  stepProfit.symbol === observedProfit.symbol &&
  stepProfit.side === observedProfit.side &&
  stepProfit.orderType === OrderType.Limit &&
  stepProfit.timeInForce === observedProfit.timeInForce &&
  stepProfit.extendedHours === observedProfit.extendedHours &&
  stepProfit.limitPriceMicros === observedProfit.limitPriceMicros &&
  stepProfit.stopPriceMicros === undefined &&
  stepProfit.notionalMicros === undefined &&
  stepProfit.parentBrokerOrderId === observedProfit.parentBrokerOrderId &&
  stepProfit.status !== OrderStatus.Replaced &&
  stepProfit.replacedBy === undefined &&
  stepProfit.replacedAt === undefined &&
  stepProfit.replaces === undefined

const sameStopTerms = (left: Order, right: Order): boolean =>
  left.brokerOrderId === right.brokerOrderId &&
  left.clientOrderId === right.clientOrderId &&
  left.accountId === right.accountId &&
  left.assetId === right.assetId &&
  left.assetClass === right.assetClass &&
  left.symbol === right.symbol &&
  left.side === right.side &&
  left.orderType === OrderType.StopLimit &&
  right.orderType === OrderType.StopLimit &&
  left.timeInForce === right.timeInForce &&
  left.extendedHours === right.extendedHours &&
  left.notionalMicros === undefined &&
  right.notionalMicros === undefined &&
  left.parentBrokerOrderId === right.parentBrokerOrderId &&
  left.stopPriceMicros === right.stopPriceMicros &&
  left.limitPriceMicros === right.limitPriceMicros

/**
 * Verifies a bracket or OCO protection group whose resting stop-limit leg was atomically
 * tightened through one or more audited PATCH /v2/orders/{id} replacements.
 */
export const verifyRatchetedProtectionGroup = (
  parent: Order,
  expected: Omit<ExpectedProtectionGroup, 'ratchetedStopLineage'>,
  lineage: RatchetedStopLineage,
): Result.Result<VerifiedRatchetedProtectionGroup, ProtectionGroupLineageError> =>
  Result.gen(function* () {
    const terms = expected.protection
    if (isStopProtection(terms)) {
      return yield* failGroupLineage(
        'STANDALONE_STOP_UNSUPPORTED',
        'a standalone stop has no broker-generated children',
      )
    }

    const legs = parent.legs ?? []
    const bracket = isBracketProtection(terms)
    const short = isEquityShortProtection(terms)
    const expectedPositionSide = short ? PositionSide.Short : PositionSide.Long
    const entrySide = short ? OrderSide.Sell : OrderSide.Buy
    const exitSide = short ? OrderSide.Buy : OrderSide.Sell
    const stop = legs.find((leg) => leg.orderType === OrderType.StopLimit)
    const profit = bracket ? legs.find((leg) => leg.orderType === OrderType.Limit) : parent
    const all = [parent, ...legs]
    const original = parsePositiveMicros(expected.quantityAtoms)

    if (
      original === undefined ||
      original % quantityScale !== 0n ||
      parent.quantityAtoms !== expected.quantityAtoms ||
      parent.orderClass !== (bracket ? OrderClass.Bracket : OrderClass.OneCancelsOther) ||
      parent.side !== (bracket ? entrySide : exitSide) ||
      legs.length !== (bracket ? 2 : 1) ||
      stop === undefined ||
      profit === undefined ||
      new Set(all.map((order) => order.brokerOrderId)).size !== all.length ||
      new Set(all.map((order) => order.clientOrderId)).size !== all.length
    ) {
      return yield* failGroupLineage(
        'INVALID_GROUP_STRUCTURE',
        'broker protection group does not match its parent identity, class, or quantity',
      )
    }

    for (const order of [stop, profit]) {
      const quantity = parsePositiveMicros(order.quantityAtoms)
      const filled = parseNonNegativeMicros(order.filledQuantityAtoms)
      if (
        order.accountId !== parent.accountId ||
        order.symbol !== expected.symbol ||
        order.side !== exitSide ||
        order.timeInForce !== TimeInForce.Day ||
        order.extendedHours ||
        order.notionalMicros !== undefined ||
        quantity === undefined ||
        filled === undefined ||
        quantity > original ||
        filled > quantity ||
        (order !== parent && order.parentBrokerOrderId !== parent.brokerOrderId)
      ) {
        return yield* failGroupLineage(
          'INVALID_LEG_TERMS',
          'broker protection leg has invalid identity, side, duration, or quantity',
        )
      }
    }

    if (
      profit.status === OrderStatus.Replaced ||
      profit.replacedBy !== undefined ||
      profit.replacedAt !== undefined ||
      profit.replaces !== undefined
    ) {
      return yield* failGroupLineage(
        'TAKE_PROFIT_LEG_MUTATED',
        'broker take-profit leg must remain sealed and never replaced',
      )
    }

    if (profit.limitPriceMicros !== terms.profitLimitPriceMicros || profit.stopPriceMicros !== undefined) {
      return yield* failGroupLineage(
        'INVALID_TAKE_PROFIT_PRICE',
        'broker protection take-profit price differs from the strategy plan',
      )
    }

    if (stop.status === OrderStatus.Replaced || stop.replacedBy !== undefined || stop.replacedAt !== undefined) {
      return yield* failGroupLineage(
        'ACTIVE_STOP_MISMATCH',
        'active broker stop leg has already been replaced beyond the provided lineage',
      )
    }

    if (lineage.steps.length === 0) {
      return yield* failGroupLineage(
        'EMPTY_LINEAGE',
        'ratcheted protection group verification requires at least one audited stop replacement step',
      )
    }

    const sealedStopPriceMicros = parsePositiveMicros(terms.stopPriceMicros)
    const sealedStopLimitPriceMicros = parsePositiveMicros(terms.stopLimitPriceMicros)
    const profitLimitPriceMicros = parsePositiveMicros(terms.profitLimitPriceMicros)
    const profitQty = parsePositiveMicros(profit.quantityAtoms)
    const profitFilled = parseNonNegativeMicros(profit.filledQuantityAtoms)
    const stopQty = parsePositiveMicros(stop.quantityAtoms)
    const stopFilled = parseNonNegativeMicros(stop.filledQuantityAtoms)

    if (
      sealedStopPriceMicros === undefined ||
      sealedStopLimitPriceMicros === undefined ||
      profitLimitPriceMicros === undefined ||
      profitQty === undefined ||
      profitFilled === undefined ||
      stopQty === undefined ||
      stopFilled === undefined
    ) {
      return yield* failGroupLineage(
        'INVALID_LEG_TERMS',
        'broker protection prices or quantities are outside valid positive micros bounds',
      )
    }

    const firstStep = lineage.steps[0]
    if (firstStep === undefined) {
      return yield* failGroupLineage(
        'EMPTY_LINEAGE',
        'ratcheted protection group verification requires at least one audited stop replacement step',
      )
    }

    const firstStop = firstStep.priorStop
    const firstStopQty = parsePositiveMicros(firstStop.quantityAtoms)
    if (
      firstStop.replaces !== undefined ||
      firstStop.stopPriceMicros !== terms.stopPriceMicros ||
      firstStop.limitPriceMicros !== terms.stopLimitPriceMicros ||
      firstStop.accountId !== parent.accountId ||
      firstStop.symbol !== expected.symbol ||
      firstStop.side !== exitSide ||
      firstStop.orderType !== OrderType.StopLimit ||
      firstStop.timeInForce !== TimeInForce.Day ||
      firstStop.extendedHours ||
      firstStop.notionalMicros !== undefined ||
      firstStop.parentBrokerOrderId !== parent.brokerOrderId ||
      firstStop.filledQuantityAtoms !== '0' ||
      firstStopQty === undefined ||
      firstStopQty > original ||
      (profitFilled === 0n && firstStopQty !== original)
    ) {
      return yield* failGroupLineage(
        'ANCHOR_STOP_MISMATCH',
        'initial replaced stop does not match the sealed entry strategy protection plan',
        { stepIndex: 0 },
      )
    }

    const seenBrokerIds = new Set<string>([parent.brokerOrderId])
    const seenClientIds = new Set<string>([parent.clientOrderId])
    if (bracket) {
      seenBrokerIds.add(profit.brokerOrderId)
      seenClientIds.add(profit.clientOrderId)
    }

    const verifiedSteps: VerifiedReplacedStopLineage[] = []
    const replacedStopBrokerOrderIds: string[] = []

    for (let index = 0; index < lineage.steps.length; index += 1) {
      const step = lineage.steps[index]
      if (step === undefined) continue

      const { request, priorStop, replacementStop, takeProfitLeg, priorTakeProfitLeg } = step
      if (seenBrokerIds.has(priorStop.brokerOrderId) || seenClientIds.has(priorStop.clientOrderId)) {
        return yield* failGroupLineage(
          'DUPLICATE_ORDER_IDENTITY',
          `ratcheted stop lineage repeats brokerOrderId or clientOrderId at step ${index}`,
          { stepIndex: index },
        )
      }
      seenBrokerIds.add(priorStop.brokerOrderId)
      seenClientIds.add(priorStop.clientOrderId)

      if (priorStop.filledQuantityAtoms !== '0') {
        return yield* failGroupLineage(
          'BROKEN_CHAIN_CONTINUITY',
          `replaced stop at step ${index} has non-zero filledQuantityAtoms (${priorStop.filledQuantityAtoms})`,
          { stepIndex: index },
        )
      }

      if (
        request.positionSide !== expectedPositionSide ||
        request.symbol !== expected.symbol ||
        request.orderSide !== exitSide ||
        priorStop.parentBrokerOrderId !== parent.brokerOrderId ||
        replacementStop.parentBrokerOrderId !== parent.brokerOrderId
      ) {
        return yield* failGroupLineage(
          'BROKEN_CHAIN_CONTINUITY',
          `ratcheted stop step ${index} does not match expected group side, symbol, or parent linkage`,
          { stepIndex: index },
        )
      }

      const priorStopPrice = parsePositiveMicros(priorStop.stopPriceMicros)
      if (priorStopPrice === undefined || priorStopPrice !== request.currentStopPriceMicros) {
        return yield* failGroupLineage(
          'BROKEN_CHAIN_CONTINUITY',
          `ratcheted stop step ${index} request currentStopPriceMicros does not match prior stop price`,
          { stepIndex: index },
        )
      }

      if (index > 0) {
        const previousStep = lineage.steps[index - 1]
        if (previousStep === undefined) {
          return yield* failGroupLineage(
            'BROKEN_CHAIN_CONTINUITY',
            `missing previous ratchet step before step ${index}`,
            { stepIndex: index },
          )
        }
        const prevReplacement = previousStep.replacementStop
        const prevQty = parsePositiveMicros(prevReplacement.quantityAtoms)
        const currQty = parsePositiveMicros(priorStop.quantityAtoms)
        if (
          !sameStopTerms(prevReplacement, priorStop) ||
          priorStop.replaces !== previousStep.priorStop.brokerOrderId ||
          prevQty === undefined ||
          currQty === undefined ||
          currQty > prevQty ||
          (profitFilled === 0n && currQty !== prevQty)
        ) {
          return yield* failGroupLineage(
            'BROKEN_CHAIN_CONTINUITY',
            `ratcheted stop chain broke continuity between step ${index - 1} and step ${index}`,
            { stepIndex: index },
          )
        }
      }

      if (takeProfitLeg !== undefined) {
        const stepProfitQty = parsePositiveMicros(takeProfitLeg.quantityAtoms)
        if (
          !sameSealedTakeProfitIdentity(profit, takeProfitLeg) ||
          stepProfitQty === undefined ||
          profitQty > stepProfitQty ||
          (stopFilled === 0n && profitQty !== stepProfitQty)
        ) {
          return yield* failGroupLineage(
            'TAKE_PROFIT_LEG_MUTATED',
            `observed take-profit leg drifted from audited step ${index} take-profit evidence`,
            { stepIndex: index },
          )
        }
      }

      const stepLineage = verifyReplacedStopLineage({
        request,
        priorStop,
        replacementStop,
        takeProfitLeg: takeProfitLeg ?? profit,
        ...(priorTakeProfitLeg === undefined ? {} : { priorTakeProfitLeg }),
      })
      if (Result.isFailure(stepLineage)) {
        return yield* failGroupLineage('STEP_LINEAGE_FAILED', stepLineage.failure.message, {
          stepIndex: index,
          lineageReason: stepLineage.failure.reason,
        })
      }

      const verified = stepLineage.success
      const replacementQty = parsePositiveMicros(verified.quantityAtoms)
      if (
        replacementQty === undefined ||
        replacementQty > original ||
        (profitFilled === 0n && replacementQty !== original) ||
        (short
          ? verified.stopLimitPriceMicros < verified.stopPriceMicros
          : verified.stopLimitPriceMicros > verified.stopPriceMicros)
      ) {
        return yield* failGroupLineage(
          'INVALID_LEG_TERMS',
          `verified replacement stop at step ${index} violates quantity or stop-limit collar bounds`,
          { stepIndex: index },
        )
      }

      verifiedSteps.push(verified)
      replacedStopBrokerOrderIds.push(priorStop.brokerOrderId)
    }

    const lastStep = lineage.steps[lineage.steps.length - 1]
    const lastVerified = verifiedSteps[verifiedSteps.length - 1]
    if (lastStep === undefined || lastVerified === undefined) {
      return yield* failGroupLineage(
        'EMPTY_LINEAGE',
        'ratcheted protection group verification requires at least one audited stop replacement step',
      )
    }

    if (seenBrokerIds.has(stop.brokerOrderId) || seenClientIds.has(stop.clientOrderId)) {
      return yield* failGroupLineage(
        'DUPLICATE_ORDER_IDENTITY',
        'active replacement stop repeats a brokerOrderId or clientOrderId from the protection group lineage',
      )
    }

    const lastReplacementQty = parsePositiveMicros(lastStep.replacementStop.quantityAtoms)
    if (
      !sameStopTerms(lastStep.replacementStop, stop) ||
      stop.replaces !== lastStep.priorStop.brokerOrderId ||
      lastReplacementQty === undefined ||
      stopQty > lastReplacementQty ||
      (profitFilled === 0n && (stopQty !== lastReplacementQty || stopQty !== original))
    ) {
      return yield* failGroupLineage(
        'ACTIVE_STOP_MISMATCH',
        'active broker stop leg does not match the final audited replacement stop',
      )
    }

    const activeStopPriceMicros = lastVerified.stopPriceMicros
    const activeStopLimitPriceMicros = lastVerified.stopLimitPriceMicros
    if (
      short
        ? activeStopPriceMicros > sealedStopPriceMicros || activeStopPriceMicros <= profitLimitPriceMicros
        : activeStopPriceMicros < sealedStopPriceMicros || activeStopPriceMicros >= profitLimitPriceMicros
    ) {
      return yield* failGroupLineage(
        'ACTIVE_STOP_MISMATCH',
        'active ratcheted stop loosened protection relative to the sealed entry stop or crossed take-profit',
      )
    }

    const stopRemaining = stopQty - stopFilled
    const profitRemaining = profitQty - profitFilled
    const residual = original - stopFilled - profitFilled
    if (residual < 0n) {
      return yield* failGroupLineage(
        'INSUFFICIENT_COVERAGE',
        'broker protection legs over-filled the original position',
      )
    }
    if (residual > 0n && (stopRemaining < residual || profitRemaining < residual)) {
      return yield* failGroupLineage('INSUFFICIENT_COVERAGE', 'broker protection does not cover the remaining position')
    }

    return {
      legs,
      profitLeg: profit,
      activeStopLeg: stop,
      originalStopBrokerOrderId: firstStop.brokerOrderId,
      replacedStopBrokerOrderIds,
      verifiedSteps,
      sealedStopPriceMicros,
      activeStopPriceMicros,
      activeStopLimitPriceMicros,
      profitLimitPriceMicros,
    }
  })

/** The nested broker response establishes child identity; the immutable intent establishes its terms. */
export const verifyProtectionGroup = (
  parent: Order,
  expected: ExpectedProtectionGroup,
): Result.Result<readonly Order[], string> => {
  if (expected.ratchetedStopLineage !== undefined) {
    return verifyRatchetedProtectionGroup(parent, expected, expected.ratchetedStopLineage).pipe(
      Result.map((verified) => verified.legs),
      Result.mapError((error) => error.message),
    )
  }
  const terms = expected.protection
  if (isStopProtection(terms)) return Result.fail('a standalone stop has no broker-generated children')
  const legs = parent.legs ?? []
  const bracket = isBracketProtection(terms)
  const short = isEquityShortProtection(terms)
  const entrySide = short ? OrderSide.Sell : OrderSide.Buy
  const exitSide = short ? OrderSide.Buy : OrderSide.Sell
  const stop = legs.find((leg) => leg.orderType === OrderType.StopLimit)
  const profit = bracket ? legs.find((leg) => leg.orderType === OrderType.Limit) : parent
  const all = [parent, ...legs]
  const original = BigInt(expected.quantityAtoms)
  if (
    original <= 0n ||
    original % quantityScale !== 0n ||
    parent.quantityAtoms !== expected.quantityAtoms ||
    parent.orderClass !== (bracket ? OrderClass.Bracket : OrderClass.OneCancelsOther) ||
    parent.side !== (bracket ? entrySide : exitSide) ||
    legs.length !== (bracket ? 2 : 1) ||
    stop === undefined ||
    profit === undefined ||
    new Set(all.map((order) => order.brokerOrderId)).size !== all.length ||
    new Set(all.map((order) => order.clientOrderId)).size !== all.length
  )
    return Result.fail('broker protection group does not match its parent identity, class, or quantity')
  for (const order of [stop, profit]) {
    const quantity = parsePositiveMicros(order.quantityAtoms)
    const filled = parseNonNegativeMicros(order.filledQuantityAtoms)
    if (
      order.accountId !== parent.accountId ||
      order.symbol !== expected.symbol ||
      order.side !== exitSide ||
      order.timeInForce !== TimeInForce.Day ||
      order.extendedHours ||
      order.notionalMicros !== undefined ||
      quantity === undefined ||
      filled === undefined ||
      quantity > original ||
      filled > quantity ||
      (order !== parent && order.parentBrokerOrderId !== parent.brokerOrderId)
    )
      return Result.fail('broker protection leg has invalid identity, side, duration, or quantity')
  }
  if (
    stop.stopPriceMicros !== terms.stopPriceMicros ||
    stop.limitPriceMicros !== terms.stopLimitPriceMicros ||
    profit.limitPriceMicros !== terms.profitLimitPriceMicros ||
    profit.stopPriceMicros !== undefined
  )
    return Result.fail('broker protection prices differ from the strategy plan')
  const stopQty = BigInt(stop.quantityAtoms ?? '0')
  const profitQty = BigInt(profit.quantityAtoms ?? '0')
  const stopFilled = BigInt(stop.filledQuantityAtoms)
  const profitFilled = BigInt(profit.filledQuantityAtoms)
  const stopRemaining = stopQty - stopFilled
  const profitRemaining = profitQty - profitFilled
  const residual = original - stopFilled - profitFilled
  // A partial take-profit changes the sibling stop quantity. During broker cancellation races
  // the group may already be terminal; current coverage is checked again before any replacement.
  // Over-fills (dual-leg races or invalid filled quantities exceeding original) must always fail closed.
  if (residual < 0n) return Result.fail('broker protection legs over-filled the original position')
  if (residual > 0n && (stopRemaining < residual || profitRemaining < residual))
    return Result.fail('broker protection does not cover the remaining position')
  return Result.succeed(legs)
}

// The snapshot owner resolves parent identities and individually confirms omitted held stops.
// A stored bracket request alone cannot prove that either exit is still working.
export const hasWorkingBracketCoverage = (
  broker: ObservedBrokerState,
  concurrentHoldings: readonly (ExpectedProtectionGroup & { readonly parentOrderId: string | null })[],
): boolean => {
  const account = broker.snapshot.account.value.id
  const positions = broker.snapshot.positions.value
  const orders = broker.openOrders.value
  if (
    concurrentHoldings.length === 0 ||
    positions.length !== concurrentHoldings.length ||
    orders.length !== 2 * positions.length
  )
    return false
  for (const { symbol, parentOrderId, quantityAtoms, protection } of concurrentHoldings) {
    if (parentOrderId === null || !isBracketProtection(protection)) return false
    const short = isEquityShortProtection(protection)
    const position = positions.find((p) => p.accountId === account && p.symbol === symbol)
    if (position?.quantityAtoms !== (short ? `-${quantityAtoms}` : quantityAtoms)) return false
    const pair = orders.filter(
      (order) =>
        order.parentBrokerOrderId === parentOrderId &&
        order.accountId === account &&
        order.symbol === symbol &&
        order.side === (short ? OrderSide.Buy : OrderSide.Sell) &&
        order.quantityAtoms === quantityAtoms &&
        order.filledQuantityAtoms === '0' &&
        order.timeInForce === TimeInForce.Day &&
        !order.extendedHours,
    )
    const profit = pair.find((order) => order.orderType === OrderType.Limit)
    const stop = pair.find((order) => order.orderType === OrderType.StopLimit)
    if (
      profit?.status !== OrderStatus.New ||
      profit.limitPriceMicros !== protection.profitLimitPriceMicros ||
      stop === undefined ||
      (stop.status !== OrderStatus.New && stop.status !== OrderStatus.Held) ||
      stop.stopPriceMicros !== protection.stopPriceMicros ||
      stop.limitPriceMicros !== protection.stopLimitPriceMicros
    )
      return false
  }
  return true
}

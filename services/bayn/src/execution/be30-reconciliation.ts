import { Result } from 'effect'

import { PositionSide, type Order, type ReadEvidence } from '../broker/alpaca/model'
import {
  verifyProtectionGroup,
  verifyRatchetedProtectionGroup,
  type ExpectedProtectionGroup,
} from '../broker/alpaca/protection-group'
import { isActiveWorkingOrderStatus } from '../broker/alpaca/replace-order'
import { alpacaOrderStatusToContract, alpacaOrderTypeToContract } from '../broker/alpaca/wire-adapters'
import { isBracketProtection, isEquityShortProtection, isStopProtection, OrderStatus, OrderType } from './contracts'
import { be30ProtectionMatches, reproduceBe30Plan, type Be30Command } from './be30'

const invalid = () => Result.fail('Protective stop does not reproduce its committed BE30 command')

/** Prove the link from the original stop to its current successor even after a process restart. */
export const reconcileBe30 = (
  parent: Order,
  expected: ExpectedProtectionGroup,
  command: Be30Command,
  history: readonly { readonly value: Order; readonly evidence?: ReadEvidence }[],
) =>
  Result.gen(function* () {
    const terms = expected.protection
    const nested = parent.legs?.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit)
    const profit = isBracketProtection(terms)
      ? parent.legs?.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.Limit)
      : parent
    if (
      nested === undefined ||
      profit === undefined ||
      isStopProtection(terms) ||
      nested.parentBrokerOrderId !== parent.brokerOrderId
    )
      return yield* invalid()
    const reproduced = reproduceBe30Plan(command)
    if (
      Result.isFailure(reproduced) ||
      reproduced.success.plan.request.positionSide !==
        (isEquityShortProtection(terms) ? PositionSide.Short : PositionSide.Long)
    )
      return yield* invalid()
    if (nested.replaces === undefined && nested.replacedBy === undefined) {
      if (!be30ProtectionMatches(command, reproduced.success.snapshot, parent, nested, profit)) return yield* invalid()
      return undefined
    }

    // Alpaca may nest the original or the successor. Resolve both links before attributing
    // the flat history row to the bracket, retaining each row's own broker read evidence.
    const nestedPrior = alpacaOrderStatusToContract(nested.status) === OrderStatus.Replaced
    const otherId = nestedPrior ? nested.replacedBy : nested.replaces
    const otherRow = history.find((row) => row.value.brokerOrderId === otherId)
    const other = otherRow?.value
    if (
      otherRow === undefined ||
      other === undefined ||
      other.legs !== undefined ||
      (other.parentBrokerOrderId !== undefined && other.parentBrokerOrderId !== parent.brokerOrderId)
    )
      return yield* invalid()
    const linkedStop = { ...other, parentBrokerOrderId: parent.brokerOrderId }
    const prior = nestedPrior ? nested : linkedStop
    const stop = nestedPrior ? linkedStop : nested
    if (
      prior.brokerOrderId === stop.brokerOrderId ||
      stop.replaces !== prior.brokerOrderId ||
      alpacaOrderStatusToContract(stop.status) === OrderStatus.Replaced ||
      stop.replacedAt !== undefined ||
      prior.notionalMicros !== undefined ||
      profit.replacedAt !== undefined ||
      alpacaOrderStatusToContract(prior.status) !== OrderStatus.Replaced ||
      prior.replacedBy !== stop.brokerOrderId ||
      stop.replacedBy !== undefined ||
      prior.replaces !== undefined ||
      prior.accountId !== parent.accountId ||
      prior.symbol !== expected.symbol ||
      prior.assetId !== stop.assetId ||
      prior.assetClass !== stop.assetClass ||
      prior.timeInForce !== stop.timeInForce ||
      prior.extendedHours ||
      prior.filledQuantityAtoms !== '0' ||
      prior.quantityAtoms !== expected.quantityAtoms ||
      prior.side !== stop.side ||
      prior.stopPriceMicros !== terms.stopPriceMicros ||
      prior.limitPriceMicros !== terms.stopLimitPriceMicros ||
      !be30ProtectionMatches(command, reproduced.success.snapshot, parent, prior, profit) ||
      stop.clientOrderId !== command.replacementClientOrderId ||
      stop.stopPriceMicros !== command.stopPriceMicros ||
      stop.limitPriceMicros !== command.stopLimitPriceMicros ||
      profit.replaces !== undefined ||
      profit.replacedBy !== undefined
    )
      return yield* invalid()
    const priorStop = prior
    const activeParent = nestedPrior
      ? { ...parent, legs: parent.legs?.map((leg) => (leg === nested ? stop : leg)) ?? [] }
      : parent
    const linked = {
      activeParent,
      priorStop,
      linkedStop,
      activeStopEvidence: nestedPrior ? otherRow.evidence : undefined,
      snapshot: reproduced.success.snapshot,
    }
    const lineage = {
      steps: [{ request: reproduced.success.plan.request, priorStop, replacementStop: stop, takeProfitLeg: profit }],
    }
    if (
      isActiveWorkingOrderStatus(stop.status) &&
      isActiveWorkingOrderStatus(profit.status) &&
      stop.filledQuantityAtoms === '0' &&
      profit.filledQuantityAtoms === '0'
    ) {
      const verifiedRatchet = yield* verifyRatchetedProtectionGroup(activeParent, expected, lineage).pipe(
        Result.mapError((error) => error.message),
      )
      return { ...linked, lineage, verifiedRatchet }
    }
    // Fills or cancellation can race the PATCH readback. Check residual quantities against
    // the committed prices; a settled group must never be reported as working protection.
    yield* verifyProtectionGroup(activeParent, {
      ...expected,
      protection: {
        ...terms,
        stopPriceMicros: command.stopPriceMicros,
        stopLimitPriceMicros: command.stopLimitPriceMicros,
      },
    })
    return { ...linked, lineage: undefined, verifiedRatchet: undefined }
  })

import { Schema } from 'effect'

import { OrderSide, OrderStatus, OrderType, type Intent, type Order, type Position } from './contracts'
import {
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
} from '../schemas'
import { parseUtcMillis } from '../time'

export const ProtectionCloseBasisSchema = Schema.Struct({
  proofId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  cycleId: Sha256Schema,
  reconciliationId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  protectionIntentId: Sha256Schema,
  symbol: SymbolSchema,
  signedQuantityAtoms: SignedMicrosSchema.check(Schema.makeFilter((quantity) => quantity !== '0')),
  checkedAt: UtcInstantSchema,
  retainedBracket: Schema.optionalKey(
    Schema.Struct({
      intentId: Sha256Schema,
      symbol: SymbolSchema,
      signedQuantityAtoms: SignedMicrosSchema.check(Schema.makeFilter((quantity) => quantity !== '0')),
      orderIds: Schema.Tuple([StrictNonEmptyStringSchema, StrictNonEmptyStringSchema]).check(
        Schema.makeFilter(([first, second]) => first < second),
      ),
    }),
  ),
  releasedOrderIds: Schema.Array(StrictNonEmptyStringSchema).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(3),
    Schema.makeFilter((ids) => ids.every((id, index) => index === 0 || id > (ids[index - 1] ?? ''))),
  ),
})
export type ProtectionCloseBasis = typeof ProtectionCloseBasisSchema.Type

interface ProtectionCloseBook {
  readonly account: { readonly accountId: string }
  readonly reconciliation: { readonly reconciliationId: string; readonly reconciledAt: string }
  readonly positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'accountId'>[]
  readonly orders: readonly Pick<Order, 'brokerOrderId' | 'intentId' | 'accountId' | 'symbol' | 'status'>[]
}

const isWorking = (status: OrderStatus) =>
  status === OrderStatus.New || status === OrderStatus.Pending || status === OrderStatus.PartiallyFilled

/** Keep the original exact book intact. Only the matching native protection group can be treated as settled. */
export const matchesProtectionCloseBook = (
  basis: ProtectionCloseBasis,
  book: ProtectionCloseBook,
  cycleId: string,
  observedAt: string,
  maximumAgeMs: number,
): boolean => {
  const position = book.positions.find((p) => p.symbol === basis.symbol)
  const retained = basis.retainedBracket
  const otherOrders = book.orders.filter(
    (order) => order.intentId !== basis.protectionIntentId && isWorking(order.status),
  )
  if (retained === undefined) {
    if (book.positions.length !== 1 || otherOrders.length !== 0) return false
  } else if (
    retained.intentId === basis.protectionIntentId ||
    retained.symbol === basis.symbol ||
    book.positions.length !== 2 ||
    !book.positions.some(
      (p) =>
        p.accountId === basis.accountId &&
        p.symbol === retained.symbol &&
        p.quantityAtoms === retained.signedQuantityAtoms,
    ) ||
    otherOrders.length !== 2 ||
    !retained.orderIds.every((id) =>
      otherOrders.some(
        (order) =>
          order.accountId === basis.accountId &&
          order.symbol === retained.symbol &&
          order.intentId === retained.intentId &&
          order.brokerOrderId === id &&
          order.status !== OrderStatus.PartiallyFilled,
      ),
    )
  )
    return false
  const group = book.orders.filter(({ intentId }) => intentId === basis.protectionIntentId)
  const observedAtMs = parseUtcMillis(observedAt)
  const checkedAtMs = parseUtcMillis(basis.checkedAt)
  if (observedAtMs === undefined || checkedAtMs === undefined) return false
  const age = observedAtMs - checkedAtMs
  return (
    basis.cycleId === cycleId &&
    basis.accountId === book.account.accountId &&
    basis.reconciliationId === book.reconciliation.reconciliationId &&
    basis.checkedAt >= book.reconciliation.reconciledAt &&
    age >= 0 &&
    age < maximumAgeMs &&
    position?.accountId === basis.accountId &&
    position.symbol === basis.symbol &&
    position.quantityAtoms === basis.signedQuantityAtoms &&
    group.length === basis.releasedOrderIds.length &&
    group.every(
      (order) =>
        order.accountId === basis.accountId &&
        order.symbol === basis.symbol &&
        basis.releasedOrderIds.includes(order.brokerOrderId),
    ) &&
    group.some(({ status }) => isWorking(status))
  )
}

export const protectionCloseReducesPosition = (
  basis: ProtectionCloseBasis,
  intent: Pick<
    Intent,
    | 'accountId'
    | 'cycleId'
    | 'authorityGenerationHash'
    | 'symbol'
    | 'side'
    | 'quantityAtoms'
    | 'orderType'
    | 'protection'
  >,
): boolean => {
  const inventory = BigInt(basis.signedQuantityAtoms)
  const quantity = BigInt(intent.quantityAtoms)
  return (
    intent.accountId === basis.accountId &&
    intent.cycleId === basis.cycleId &&
    intent.authorityGenerationHash === basis.authorityGenerationHash &&
    intent.symbol === basis.symbol &&
    intent.orderType === OrderType.Limit &&
    intent.protection === undefined &&
    quantity > 0n &&
    (inventory > 0n
      ? intent.side === OrderSide.Sell && quantity <= inventory
      : intent.side === OrderSide.Buy && quantity <= -inventory)
  )
}

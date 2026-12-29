import { Schema } from 'effect'

import { OrderSide, OrderStatus, OrderType, type Intent, type Order, type Position } from './contracts'
import {
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
} from '../schemas'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'

// The active Jev book holds at most four disjoint symbols, including the close.
export const maximumRetainedProtections = 3

/** Bound a post-release close window from the verified live broker readback while preserving the original trigger deadline. */
export const protectionReleaseCommitDeadlineAt = (
  trigger: {
    readonly commitDeadlineAt: string
    readonly evidence: { readonly protocol: { readonly maximumQuoteAgeMs: number } }
  },
  checkedAt: string,
): string | undefined => {
  const triggerDeadlineMs = parseUtcMillis(trigger.commitDeadlineAt)
  const checkedAtMs = parseUtcMillis(checkedAt)
  const maximumQuoteAgeMs = trigger.evidence.protocol.maximumQuoteAgeMs
  if (
    triggerDeadlineMs === undefined ||
    checkedAtMs === undefined ||
    !Number.isSafeInteger(maximumQuoteAgeMs) ||
    maximumQuoteAgeMs <= 0
  )
    return undefined
  return utcInstantFromEpochMillis(Math.max(triggerDeadlineMs, checkedAtMs + maximumQuoteAgeMs))
}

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
  retainedBrackets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        intentId: Sha256Schema,
        symbol: SymbolSchema,
        signedQuantityAtoms: SignedMicrosSchema.check(Schema.makeFilter((quantity) => quantity !== '0')),
        orderIds: Schema.Tuple([StrictNonEmptyStringSchema, StrictNonEmptyStringSchema]).check(
          Schema.makeFilter(([first, second]) => first < second),
        ),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(maximumRetainedProtections)),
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
  const retained = basis.retainedBrackets ?? []
  const otherOrders = book.orders.filter(
    (order) => order.intentId !== basis.protectionIntentId && isWorking(order.status),
  )
  if (
    retained.length > maximumRetainedProtections ||
    book.positions.length !== retained.length + 1 ||
    otherOrders.length !== retained.length * 2 ||
    new Set([basis.symbol, ...retained.map((bracket) => bracket.symbol)]).size !== book.positions.length ||
    new Set([basis.protectionIntentId, ...retained.map((bracket) => bracket.intentId)]).size !==
      book.positions.length ||
    new Set([...basis.releasedOrderIds, ...retained.flatMap((bracket) => bracket.orderIds)]).size !==
      basis.releasedOrderIds.length + otherOrders.length ||
    !retained.every(
      (bracket) =>
        book.positions.some(
          (p) =>
            p.accountId === basis.accountId &&
            p.symbol === bracket.symbol &&
            p.quantityAtoms === bracket.signedQuantityAtoms,
        ) &&
        bracket.orderIds.every((id) =>
          otherOrders.some(
            (order) =>
              order.accountId === basis.accountId &&
              order.symbol === bracket.symbol &&
              order.intentId === bracket.intentId &&
              order.brokerOrderId === id &&
              order.status !== OrderStatus.PartiallyFilled,
          ),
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
    new Set(group.map((order) => order.brokerOrderId)).size === group.length &&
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

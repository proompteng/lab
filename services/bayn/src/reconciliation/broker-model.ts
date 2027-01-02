import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { HashMap, Result, Schema, pipe } from 'effect'

import {
  DiscrepancyKind,
  IntentState,
  OrderSchema,
  OrderStatus,
  type AccountSnapshot,
  type AuthorityState,
  type Fill,
  type Order,
  type Position,
  type Reconciliation,
  type TerminalOutcome,
  type Valuation,
} from '../execution/contracts'
import {
  attachVerifiedFrozenCanonicalBytes,
  canonicalHashV1Result,
  canonicalJsonV1Result,
  sha256,
  type CanonicalHashFailure,
} from '../hash'
import { freezeEvidence, freezeMaterialization, isFrozenEvidence } from '../immutable-evidence'
import { createBoundedLruMap } from '../lru'
import type { SessionDrawdown } from '../risk/account-protection'
import { PositiveIntegerSchema, Sha256Schema, UtcInstantSchema, strictParseOptions, type IsoDate } from '../schemas'
import { accountTradingDate, newYorkDateFromEpochMillis, parseUtcMillis } from '../time'

export const settledOrderTailSchemaVersion = 'bayn.settled-order-tail.v1' as const
export const brokerStateV1SchemaVersion = 'bayn.paper-risk-broker-state.v1' as const
export const brokerStateV2SchemaVersion = 'bayn.paper-risk-broker-state.v2' as const

export const SettledOrderTailSchema = Schema.Struct({
  tailHash: Sha256Schema,
  orderCount: PositiveIntegerSchema,
  latestObservedAt: UtcInstantSchema,
})
export type SettledOrderTail = typeof SettledOrderTailSchema.Type
export type SettledOrderPayload = Omit<Order, 'observedAt'>

export interface IntentExpectation {
  readonly intentId: string
  readonly clientOrderId: string
  readonly symbol: string
  readonly side: Order['side']
  readonly orderType: Order['orderType']
  readonly submittedOrderType: Order['orderType']
  readonly submittedQuantityAtoms?: string
  readonly submittedNotionalMicros?: string
  readonly submittedLimitPriceMicros?: string
  readonly submittedStopPriceMicros?: string
  readonly parentBrokerOrderId?: string
  readonly timeInForce: Order['timeInForce']
  readonly quantityAtoms: string
  readonly state: IntentState
  readonly terminalOutcome?: TerminalOutcome
  readonly expectsBrokerOrder: boolean
  readonly brokerOrderId?: string
  readonly unknownSince?: string
  readonly submitLeaseExpiresAt?: string
}

export interface DurableFill {
  readonly fillId: string
  readonly brokerOrderId: string
  readonly accounted: boolean
}

export interface ProjectedPosition {
  readonly symbol: string
  readonly quantityAtoms: string
  readonly costBasisMicros: string
  readonly costBasisAnchor: { readonly priceAtomsNumerator: string; readonly priceAtomsDenominator: string } | null
}

export interface ReconciliationSnapshot {
  readonly accountId: string
  readonly stateHash: string
  readonly account: AccountSnapshot
  readonly positions: readonly Position[]
  readonly orders: readonly Order[]
  readonly fills: readonly Fill[]
  readonly intents: readonly IntentExpectation[]
  readonly durableFills: readonly DurableFill[]
  readonly projectedPositions: readonly ProjectedPosition[]
  readonly expectedCashMicros: string
  readonly valuation: Valuation
  readonly accountingHash: string
  readonly ledgerExact: boolean
  readonly reconciledAt: string
}

export interface ReconciledStateMaterial {
  readonly account: AccountSnapshot
  readonly positions: readonly Position[]
  readonly positionsObservedAt: string
  readonly orders: readonly Order[]
  readonly ordersObservedAt: string
  readonly settledOrderTail?: SettledOrderTail
  readonly accountingHash: string
}

export interface ReconciledBrokerState extends ReconciledStateMaterial {
  readonly reconciliation: Reconciliation
  readonly unknownOrderCount: number
}

interface ReconciliationRiskMaterial {
  readonly tradingDate: IsoDate
  readonly unknownMutationCount: number
  readonly dailyTradedNotionalMicros: string
  readonly dayStartEquityMicros: string
  readonly peakEquityMicros: string
  readonly sessionDrawdown?: SessionDrawdown
}

export type ReconciliationRiskContext = ReconciliationRiskMaterial &
  (
    | { readonly authority: AuthorityState; readonly authorityObservedAt: string }
    | { readonly authority: null; readonly authorityObservedAt: null }
  )

export interface DiscrepancyInput {
  readonly discrepancyId: string
  readonly kind: DiscrepancyKind
  readonly identity: string
  readonly expected: string
  readonly observed: string
  readonly evidenceHash: string
}

export interface ReconciliationMetrics {
  readonly brokerPollAgeMs: number
  readonly oldestUnknownMutationAgeMs: number
  readonly cashDifferenceMicros: string
  readonly positionDifferenceMicros: string
  readonly equityDifferenceMicros: string
  readonly accountingExact: boolean
  readonly discrepancyCount: number
}

export interface ReconciliationComparison {
  readonly expectedHash: string
  readonly observedHash: string
  readonly discrepancies: readonly DiscrepancyInput[]
  readonly metrics: ReconciliationMetrics
}

export const absent = '<absent>'
export const expectedResolution = '<resolved>'
export const openOrder = '<open>'

export type ReconciliationIdentityCollection =
  | 'broker-client-order'
  | 'broker-fill'
  | 'broker-order'
  | 'broker-position'
  | 'discrepancy'
  | 'durable-fill'
  | 'intent-client-order'
  | 'projected-position'

type ReconciliationHashOperation =
  | 'broker-state-hash'
  | 'discrepancy-evidence'
  | 'discrepancy-id'
  | 'observed-hash'
  | 'reconciled-state-hash'
  | 'settled-order-tail-hash'

export type ReconciliationInstantField =
  | 'account.observedAt'
  | 'intent.unknownSince'
  | 'order.observedAt'
  | 'position.observedAt'
  | 'reconciledAt'
  | 'valuation.asOf'

export type ReconciliationAccountSource = 'account' | 'fill' | 'order' | 'position' | 'valuation'

export type ReconciliationIntegerSource =
  | 'account-cash'
  | 'account-equity'
  | 'expected-cash'
  | 'fill-quantity'
  | 'order-filled-quantity'
  | 'position-average-price'
  | 'position-cost-basis'
  | 'position-quantity'
  | 'projected-position-cost'
  | 'projected-position-quantity'
  | 'valuation-equity'

export type ReconciliationDecisionError =
  | {
      readonly _tag: 'CanonicalizationFailed'
      readonly operation: ReconciliationHashOperation
      readonly identity?: string
      readonly cause: CanonicalHashFailure
    }
  | {
      readonly _tag: 'InvalidInstant'
      readonly field: ReconciliationInstantField
      readonly identity: string
      readonly value: string
    }
  | {
      readonly _tag: 'InvalidInteger'
      readonly source: ReconciliationIntegerSource
      readonly identity: string
      readonly value: string
    }
  | {
      readonly _tag: 'DuplicateIdentity'
      readonly collection: ReconciliationIdentityCollection
      readonly identity: string
    }
  | {
      readonly _tag: 'DiscrepancyWithoutDifference'
      readonly kind: DiscrepancyKind
      readonly identity: string
      readonly value: string
    }
  | {
      readonly _tag: 'IntentTerminalStateMismatch'
      readonly intentId: string
      readonly state: IntentState
      readonly terminalOutcome: TerminalOutcome | null
    }
  | {
      readonly _tag: 'IntentBrokerOrderBindingMismatch'
      readonly intentId: string
      readonly expectsBrokerOrder: boolean
      readonly brokerOrderId: string | null
    }
  | { readonly _tag: 'BrokerOrderIdentityMissing'; readonly intentId: string; readonly clientOrderId: string }
  | {
      readonly _tag: 'AccountBindingMismatch'
      readonly source: ReconciliationAccountSource
      readonly identity: string
      readonly expectedAccountId: string
      readonly observedAccountId: string
    }

export type ReconciliationDecision<A> = Result.Result<A, ReconciliationDecisionError>
export const fail = <A>(error: ReconciliationDecisionError): ReconciliationDecision<A> => Result.fail(error)

export interface ReconciliationCanonicalHashInput {
  readonly operation: ReconciliationHashOperation
  readonly value: unknown
  readonly identity?: string
}

export const canonicalHash = (input: ReconciliationCanonicalHashInput): ReconciliationDecision<string> =>
  Result.mapError(
    canonicalHashV1Result(input.value),
    (cause): ReconciliationDecisionError => ({
      _tag: 'CanonicalizationFailed',
      operation: input.operation,
      ...(input.identity === undefined ? {} : { identity: input.identity }),
      cause,
    }),
  )

export const absolute = (value: bigint): bigint => (value < 0n ? -value : value)
const canonicalIntegerPattern = /^(?:0|-?[1-9][0-9]*)$/

export const integer = (
  source: ReconciliationIntegerSource,
  identity: string,
  value: string,
): ReconciliationDecision<bigint> =>
  canonicalIntegerPattern.test(value)
    ? Result.succeed(BigInt(value))
    : fail({ _tag: 'InvalidInteger', source, identity, value })

// Frozen normalized orders whose exact canonical JSON has already been computed by canonicalJsonV1Result.
const frozenOrderCanonicalJson = new WeakMap<Order, string>()
// Frozen orders proven valid under `OrderSchema` with `strictParseOptions`.
const verifiedFrozenOrders = new WeakSet<Order>()
// Frozen dense arrays whose every element is in `verifiedFrozenOrders`.
const verifiedFrozenOrderArrays = new WeakSet<readonly Order[]>()
// Pre-encoded canonical UTF-8 `[order0,order1,...]` buffers for frozen order arrays.
const frozenOrderArrayUtf8 = new WeakMap<readonly Order[], Buffer>()
type CachedVerifiedOrder = { readonly order: Order; readonly keys: readonly string[] }

const verifiedFrozenOrderCache = createBoundedLruMap<string, CachedVerifiedOrder>(8_192)

const decodeOrderResult = Schema.decodeUnknownResult(OrderSchema, strictParseOptions)
const decodeOrderArrayResult = Schema.decodeUnknownResult(Schema.Array(OrderSchema), strictParseOptions)

const emptyVerifiedFrozenOrders: readonly Order[] = freezeEvidence([])
verifiedFrozenOrderArrays.add(emptyVerifiedFrozenOrders)

let lastVerifiedFrozenOrders: readonly Order[] | undefined
let lastVerifiedFrozenOrderEntries: readonly CachedVerifiedOrder[] | undefined

const orderKeysCache = new WeakMap<Order, readonly string[]>()

const cachedOrderEntry = (order: Order): CachedVerifiedOrder => {
  let keys = orderKeysCache.get(order)
  if (keys === undefined) {
    keys = Object.keys(order)
    orderKeysCache.set(order, keys)
  }
  return { order, keys }
}

const sameOrderElementRefs = (left: readonly Order[], right: readonly Order[]): boolean => {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

const finalizeVerifiedFrozenOrders = (interned: Order[]): readonly Order[] => {
  if (lastVerifiedFrozenOrders !== undefined && sameOrderElementRefs(lastVerifiedFrozenOrders, interned)) {
    return lastVerifiedFrozenOrders
  }
  freezeMaterialization(interned)
  verifiedFrozenOrderArrays.add(interned)
  primeFrozenOrderArrayUtf8(interned)
  lastVerifiedFrozenOrders = interned
  lastVerifiedFrozenOrderEntries = interned.map(cachedOrderEntry)
  return interned
}

export const registerFrozenOrderCanonicalJson = (order: Order, canonicalJson: string): void => {
  if (Object.isFrozen(order)) frozenOrderCanonicalJson.set(order, canonicalJson)
}

export const isVerifiedFrozenOrderArray = (value: unknown): value is readonly Order[] =>
  typeof value === 'object' && value !== null && verifiedFrozenOrderArrays.has(value as readonly Order[])

const isDensePlainArray = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value) &&
  !types.isProxy(value) &&
  Object.getOwnPropertySymbols(value).length === 0 &&
  Object.getOwnPropertyNames(value).length === value.length + 1

const strictPlainOrderEquals = (cached: Order, cachedKeys: readonly string[], raw: unknown): boolean => {
  if (raw === cached) return true
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || types.isProxy(raw)) return false
  const prototype: unknown = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (Object.getOwnPropertySymbols(raw).length !== 0) return false
  if (Object.getOwnPropertyNames(raw).length !== cachedKeys.length) return false
  const cachedRecord = cached as unknown as Record<string, unknown>
  for (let index = 0; index < cachedKeys.length; index++) {
    const key = cachedKeys[index]!
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return false
    if (!Object.is(descriptor.value, cachedRecord[key])) return false
  }
  return true
}

const primeFrozenOrderArrayUtf8 = (orders: readonly Order[]): Buffer | undefined => {
  if (orders.length === 0 || !Object.isFrozen(orders) || !isDensePlainArray(orders)) return undefined
  const existing = frozenOrderArrayUtf8.get(orders)
  if (existing !== undefined) return existing
  const encodedParts: string[] = []
  for (let index = 0; index < orders.length; index++) {
    const order = orders[index]
    const encoded = order === undefined ? undefined : frozenOrderCanonicalJson.get(order)
    if (encoded === undefined) return undefined
    encodedParts.push(encoded)
  }
  const utf8 = Buffer.from(`[${encodedParts.join(',')}]`, 'utf8')
  frozenOrderArrayUtf8.set(orders, utf8)
  if (isFrozenEvidence(orders)) {
    attachVerifiedFrozenCanonicalBytes(orders, utf8, sha256(utf8))
  }
  return utf8
}

const lookupVerifiedFrozenOrder = (raw: unknown, indexHint: number): Order | undefined => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || types.isProxy(raw)) return undefined
  if (verifiedFrozenOrders.has(raw as Order)) return raw as Order
  const hint = lastVerifiedFrozenOrderEntries?.[indexHint]
  if (hint !== undefined && strictPlainOrderEquals(hint.order, hint.keys, raw)) {
    return hint.order
  }
  const idDesc = Object.getOwnPropertyDescriptor(raw, 'brokerOrderId')
  if (idDesc !== undefined && idDesc.enumerable === true && 'value' in idDesc && typeof idDesc.value === 'string') {
    const cached = verifiedFrozenOrderCache.get(idDesc.value)
    if (cached !== undefined && strictPlainOrderEquals(cached.order, cached.keys, raw)) {
      return cached.order
    }
  }
  return undefined
}

/**
 * Validate and intern an unknown order array into a frozen dense array of
 * `OrderSchema`-verified frozen Order instances with canonical JSON and UTF-8
 * bytes primed for `fastBrokerStateHash` and `hash.ts` caches.
 * Cache hits verify exact plain own-data-property equality before reuse; any
 * cache miss or non-plain input runs full `OrderSchema` with `strictParseOptions`.
 */
export const decodeAndInternFrozenOrders = (input: unknown): Result.Result<readonly Order[], Schema.SchemaError> => {
  if (isVerifiedFrozenOrderArray(input)) return Result.succeed(input)
  if (!isDensePlainArray(input)) return decodeOrderArrayResult(input)
  if (input.length === 0) return Result.succeed(emptyVerifiedFrozenOrders)
  const interned: Order[] = []
  for (let index = 0; index < input.length; index++) {
    const elemDesc = Object.getOwnPropertyDescriptor(input, index)
    if (elemDesc === undefined || elemDesc.enumerable !== true || !('value' in elemDesc)) {
      return decodeOrderArrayResult(input)
    }
    const raw = elemDesc.value
    const matched = lookupVerifiedFrozenOrder(raw, index)
    if (matched !== undefined) {
      interned.push(matched)
      continue
    }
    const decoded = decodeOrderResult(raw)
    if (Result.isFailure(decoded)) {
      return decodeOrderArrayResult(input)
    }
    const frozenOrder = freezeEvidence(structuredClone(decoded.success))
    const encoded = canonicalJsonV1Result(frozenOrder)
    if (Result.isSuccess(encoded)) {
      registerFrozenOrderCanonicalJson(frozenOrder, encoded.success)
    }
    verifiedFrozenOrders.add(frozenOrder)
    const entry = cachedOrderEntry(frozenOrder)
    verifiedFrozenOrderCache.set(frozenOrder.brokerOrderId, entry)
    interned.push(frozenOrder)
  }
  return Result.succeed(finalizeVerifiedFrozenOrders(interned))
}

/**
 * Verify order-book coherence invariants in a single pass (matching `StateSchema`:
 * strictly sorted unique `brokerOrderId`, unique `clientOrderId`, matching
 * `accountId`, and `observedAt <= ordersObservedAt` with exact latest match
 * across inline orders and any `settledOrderTail`).
 */
export const verifyOrdersBookCoherent = (
  orders: readonly Order[],
  accountId: string,
  ordersObservedAt: string,
  settledOrderTailLatestObservedAt?: string,
): boolean => {
  if (settledOrderTailLatestObservedAt !== undefined && settledOrderTailLatestObservedAt > ordersObservedAt) {
    return false
  }
  let previousBrokerOrderId: string | undefined
  const seenClientOrderIds = new Set<string>()
  let latestOrderObservation = settledOrderTailLatestObservedAt ?? ''
  for (let index = 0; index < orders.length; index++) {
    const order = orders[index]!
    if (previousBrokerOrderId !== undefined && !(previousBrokerOrderId < order.brokerOrderId)) return false
    previousBrokerOrderId = order.brokerOrderId
    if (seenClientOrderIds.has(order.clientOrderId)) return false
    seenClientOrderIds.add(order.clientOrderId)
    if (order.accountId !== accountId || order.observedAt > ordersObservedAt) return false
    if (order.observedAt > latestOrderObservation) latestOrderObservation = order.observedAt
  }
  return (
    (orders.length === 0 && settledOrderTailLatestObservedAt === undefined) ||
    latestOrderObservation === ordersObservedAt
  )
}

const MILLISECONDS_PER_DAY = 86_400_000
const SETTLED_TAIL_RECENT_DAYS = 5

const shiftIsoDate = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + days * MILLISECONDS_PER_DAY).toISOString().slice(0, 10)

const terminalOrderStatuses: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.Filled,
  OrderStatus.Canceled,
  OrderStatus.Expired,
  OrderStatus.Rejected,
  OrderStatus.Replaced,
])

export const stripOrderObservedAt = (order: Order): SettledOrderPayload => {
  const { observedAt: _observedAt, ...settled } = order
  return settled
}

const isSortedByBrokerOrderId = (orders: readonly Order[]): boolean => {
  for (let index = 1; index < orders.length; index++) {
    if (orders[index - 1]!.brokerOrderId > orders[index]!.brokerOrderId) return false
  }
  return true
}

const compareBrokerOrderId = (left: Order, right: Order): number =>
  left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0

interface CachedSettledOrderTail {
  readonly accountId: string
  readonly strippedOrders: readonly { readonly order: SettledOrderPayload; readonly keys: readonly string[] }[]
  readonly tailHash: string
}

const settledOrderTailHashCache = createBoundedLruMap<string, CachedSettledOrderTail>(32)

const strictPlainOrderEqualsExcludingObservedAt = (
  cached: SettledOrderPayload,
  cachedKeys: readonly string[],
  raw: unknown,
): boolean => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || types.isProxy(raw)) return false
  const prototype: unknown = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (Object.getOwnPropertySymbols(raw).length !== 0) return false
  const observedAtDesc = Object.getOwnPropertyDescriptor(raw, 'observedAt')
  const hasObservedAt = observedAtDesc !== undefined
  if (hasObservedAt && (observedAtDesc.enumerable !== true || !('value' in observedAtDesc))) return false
  if (Object.getOwnPropertyNames(raw).length !== cachedKeys.length + (hasObservedAt ? 1 : 0)) return false
  const cachedRecord = cached as unknown as Record<string, unknown>
  for (let index = 0; index < cachedKeys.length; index++) {
    const key = cachedKeys[index]!
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return false
    if (!Object.is(descriptor.value, cachedRecord[key])) return false
  }
  return true
}

const isCacheablePlainOrder = (raw: Order): boolean => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || types.isProxy(raw)) return false
  const prototype: unknown = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (Object.getOwnPropertySymbols(raw).length !== 0) return false
  const names = Object.getOwnPropertyNames(raw)
  for (let index = 0; index < names.length; index++) {
    const key = names[index]!
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return false
    const value = descriptor.value
    if (
      value !== undefined &&
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      return false
    }
  }
  return true
}

/**
 * Compute the canonical SHA-256 hash of a settled order tail with per-poll `observedAt` stripped.
 * Uses a bounded 32-account LRU cache verified by exact field equality so unchanged tails avoid
 * re-serializing and re-hashing thousands of historical orders on every poll.
 */
export const settledOrderTailHash = (
  accountId: string,
  settledTailOrders: readonly Order[],
): ReconciliationDecision<string> => {
  const sortedOrders = isSortedByBrokerOrderId(settledTailOrders)
    ? settledTailOrders
    : settledTailOrders.toSorted(compareBrokerOrderId)
  const cached = settledOrderTailHashCache.get(accountId)
  if (cached !== undefined && cached.strippedOrders.length === sortedOrders.length) {
    let matches = true
    for (let index = 0; index < sortedOrders.length; index++) {
      const entry = cached.strippedOrders[index]!
      if (!strictPlainOrderEqualsExcludingObservedAt(entry.order, entry.keys, sortedOrders[index])) {
        matches = false
        break
      }
    }
    if (matches) return Result.succeed(cached.tailHash)
  }
  const strippedOrders = sortedOrders.map(stripOrderObservedAt)
  const hashed = canonicalHash({
    operation: 'settled-order-tail-hash',
    value: {
      schemaVersion: settledOrderTailSchemaVersion,
      accountId,
      orders: strippedOrders,
    },
  })
  if (Result.isSuccess(hashed) && sortedOrders.every(isCacheablePlainOrder)) {
    const cachedEntries = strippedOrders.map((stripped) => {
      const frozen = freezeEvidence(structuredClone(stripped))
      return { order: frozen, keys: Object.keys(frozen) }
    })
    settledOrderTailHashCache.set(accountId, {
      accountId,
      strippedOrders: cachedEntries,
      tailHash: hashed.success,
    })
  }
  return hashed
}

export interface PartitionBrokerOrdersInput {
  readonly accountId: string
  readonly orders: readonly Order[]
  readonly orderOccurredAtById?: ReadonlyMap<string, string>
  readonly positions: readonly Position[]
  readonly fills: readonly Fill[]
  readonly intents: readonly IntentExpectation[]
  readonly reconciledAt: string
}

export interface PartitionedBrokerOrders {
  readonly workingOrders: readonly Order[]
  readonly settledOrderTail: SettledOrderTail | undefined
  readonly settledTailOrders: readonly Order[]
}

/**
 * Partition broker orders into the compact active working set (`workingOrders`) and the immutable
 * historical `settledTailOrders` referenced by `settledOrderTail`.
 *
 * Keeps an order inline when it is non-terminal, unattributed (`intentId === undefined`), bound to
 * a non-terminal intent, belongs to a held position symbol, has activity or missing timestamp
 * within the 5-calendar-day cutoff (inclusive), or shares an `intentId` or bracket/OCO/BE30
 * `parentBrokerOrderId` lineage with any kept order (computed to fixed point).
 */
export const partitionBrokerOrders = (
  input: PartitionBrokerOrdersInput,
): ReconciliationDecision<PartitionedBrokerOrders> => {
  const { accountId, orders, orderOccurredAtById, positions, fills, intents, reconciledAt } = input
  if (orderOccurredAtById === undefined || orders.length === 0) {
    return Result.succeed({
      workingOrders: orders,
      settledOrderTail: undefined,
      settledTailOrders: [],
    })
  }
  if (parseUtcMillis(reconciledAt) === undefined) {
    return fail({ _tag: 'InvalidInstant', field: 'reconciledAt', identity: accountId, value: reconciledAt })
  }
  const sessionDate = accountTradingDate(reconciledAt)
  const recentCutoffDate = shiftIsoDate(sessionDate, -SETTLED_TAIL_RECENT_DAYS)

  // Broker-created children get a synthetic ACKNOWLEDGED expectation even after a
  // bracket closes. Only the parent intent owns its lifecycle. An open leg or any
  // unresolved mutation still retains the whole family through the lineage tests below.
  const settledIntentIds = new Set<string>()
  const unresolvedIntentIds = new Set<string>()
  for (const intent of intents) {
    if (intent.parentBrokerOrderId === undefined && intent.state === IntentState.Terminal)
      settledIntentIds.add(intent.intentId)
    if (
      intent.unknownSince !== undefined ||
      (intent.state !== IntentState.Terminal &&
        !(intent.state === IntentState.Acknowledged && intent.parentBrokerOrderId !== undefined))
    )
      unresolvedIntentIds.add(intent.intentId)
  }

  const heldSymbols = new Set<string>()
  for (let index = 0; index < positions.length; index++) {
    const position = positions[index]!
    if (!canonicalIntegerPattern.test(position.quantityAtoms) || BigInt(position.quantityAtoms) !== 0n) {
      heldSymbols.add(position.symbol)
    }
  }

  const recentFillOrderIds = new Set<string>()
  for (let index = 0; index < fills.length; index++) {
    const fill = fills[index]!
    const fillMillis = parseUtcMillis(fill.occurredAt)
    if (fillMillis === undefined || newYorkDateFromEpochMillis(fillMillis) >= recentCutoffDate) {
      recentFillOrderIds.add(fill.brokerOrderId)
    }
  }

  const keep = Array.from({ length: orders.length }, () => false)
  const keptIntentIds = new Set<string>()
  const keptGroupRoots = new Set<string>()

  for (let index = 0; index < orders.length; index++) {
    const order = orders[index]!
    const occurredAt = orderOccurredAtById.get(order.brokerOrderId)
    const occurredMillis = occurredAt === undefined ? undefined : parseUtcMillis(occurredAt)
    const isRecentOrMissingTimestamp =
      occurredMillis === undefined ||
      newYorkDateFromEpochMillis(occurredMillis) >= recentCutoffDate ||
      recentFillOrderIds.has(order.brokerOrderId)
    const shouldKeep =
      !terminalOrderStatuses.has(order.status) ||
      order.intentId === undefined ||
      !settledIntentIds.has(order.intentId) ||
      unresolvedIntentIds.has(order.intentId) ||
      heldSymbols.has(order.symbol) ||
      isRecentOrMissingTimestamp
    if (shouldKeep) {
      keep[index] = true
      if (order.intentId !== undefined) keptIntentIds.add(order.intentId)
      keptGroupRoots.add(order.parentBrokerOrderId ?? order.brokerOrderId)
      keptGroupRoots.add(order.brokerOrderId)
    }
  }

  let promoted = true
  while (promoted) {
    promoted = false
    for (let index = 0; index < orders.length; index++) {
      if (keep[index] === true) continue
      const order = orders[index]!
      const groupRoot = order.parentBrokerOrderId ?? order.brokerOrderId
      const sharesIntent = order.intentId !== undefined && keptIntentIds.has(order.intentId)
      const sharesGroup = keptGroupRoots.has(groupRoot) || keptGroupRoots.has(order.brokerOrderId)
      if (sharesIntent || sharesGroup) {
        keep[index] = true
        promoted = true
        if (order.intentId !== undefined) keptIntentIds.add(order.intentId)
        keptGroupRoots.add(groupRoot)
        keptGroupRoots.add(order.brokerOrderId)
      }
    }
  }

  const workingOrders: Order[] = []
  const settledTailOrders: Order[] = []
  for (let index = 0; index < orders.length; index++) {
    const order = orders[index]!
    if (keep[index] === true) {
      workingOrders.push(order)
    } else {
      settledTailOrders.push(order)
    }
  }

  if (settledTailOrders.length === 0) {
    return Result.succeed({
      workingOrders: orders,
      settledOrderTail: undefined,
      settledTailOrders: [],
    })
  }

  let latestObservedAt = ''
  for (let index = 0; index < settledTailOrders.length; index++) {
    const observedAt = settledTailOrders[index]!.observedAt
    if (observedAt > latestObservedAt) latestObservedAt = observedAt
  }

  return Result.map(settledOrderTailHash(accountId, settledTailOrders), (tailHash) => ({
    workingOrders: Object.freeze(workingOrders),
    settledOrderTail: {
      tailHash,
      orderCount: settledTailOrders.length,
      latestObservedAt,
    },
    settledTailOrders,
  }))
}

/**
 * Intern already-schema-decoded orders into a bounded LRU of frozen Order instances
 * with canonical JSON primed for `fastBrokerStateHash` and `hash.ts` caches.
 * Exact field equality is verified before reusing any cached entry.
 */
export const internVerifiedFrozenOrders = (orders: readonly Order[]): readonly Order[] => {
  if (verifiedFrozenOrderArrays.has(orders)) return orders
  if (!isDensePlainArray(orders) || orders.length === 0) return orders
  const interned: Order[] = []
  let allVerified = true
  for (let index = 0; index < orders.length; index++) {
    const elemDesc = Object.getOwnPropertyDescriptor(orders, index)
    if (elemDesc === undefined || elemDesc.enumerable !== true || !('value' in elemDesc)) return orders
    const order = elemDesc.value as Order
    const matched = lookupVerifiedFrozenOrder(order, index)
    if (matched !== undefined) {
      interned.push(matched)
      continue
    }
    const decoded = decodeOrderResult(order)
    const frozenOrder = freezeEvidence(structuredClone(Result.isSuccess(decoded) ? decoded.success : order))
    const encoded = canonicalJsonV1Result(frozenOrder)
    if (Result.isSuccess(encoded)) {
      registerFrozenOrderCanonicalJson(frozenOrder, encoded.success)
    }
    if (Result.isSuccess(decoded)) {
      verifiedFrozenOrders.add(frozenOrder)
      verifiedFrozenOrderCache.set(frozenOrder.brokerOrderId, cachedOrderEntry(frozenOrder))
    } else {
      allVerified = false
    }
    interned.push(frozenOrder)
  }
  if (allVerified) {
    return finalizeVerifiedFrozenOrders(interned)
  }
  return freezeEvidence(interned)
}

const fastBrokerStateHash = (state: ReconciledStateMaterial): ReconciliationDecision<string> | undefined => {
  if (state.orders.length === 0 || !isDensePlainArray(state.orders)) {
    return undefined
  }
  const ordersFrozen = Object.isFrozen(state.orders)
  let cachedOrdersUtf8 = ordersFrozen ? frozenOrderArrayUtf8.get(state.orders) : undefined
  let resolvedOrders: readonly Order[] | undefined
  if (cachedOrdersUtf8 === undefined) {
    const canMatchLast =
      lastVerifiedFrozenOrders !== undefined &&
      lastVerifiedFrozenOrders.length === state.orders.length &&
      frozenOrderArrayUtf8.has(lastVerifiedFrozenOrders)
    let matchesLast = canMatchLast
    let directAllRegistered = true
    for (let index = 0; index < state.orders.length; index++) {
      const elemDesc = Object.getOwnPropertyDescriptor(state.orders, index)
      if (elemDesc === undefined || elemDesc.enumerable !== true || !('value' in elemDesc)) return undefined
      const order = elemDesc.value as Order | undefined
      if (order === undefined) return undefined
      if (frozenOrderCanonicalJson.has(order)) {
        if (matchesLast && lastVerifiedFrozenOrders![index] !== order) matchesLast = false
        if (resolvedOrders !== undefined) (resolvedOrders as Order[])[index] = order
        continue
      }
      directAllRegistered = false
      const matched = lookupVerifiedFrozenOrder(order, index)
      if (matched === undefined || !frozenOrderCanonicalJson.has(matched)) return undefined
      if (matchesLast && lastVerifiedFrozenOrders![index] !== matched) matchesLast = false
      if (resolvedOrders === undefined) {
        resolvedOrders = state.orders.slice(0, index)
      }
      ;(resolvedOrders as Order[])[index] = matched
    }
    if (matchesLast && lastVerifiedFrozenOrders !== undefined) {
      cachedOrdersUtf8 = frozenOrderArrayUtf8.get(lastVerifiedFrozenOrders)
    } else if (directAllRegistered && ordersFrozen) {
      cachedOrdersUtf8 = primeFrozenOrderArrayUtf8(state.orders)
    }
  }
  const accountJson = canonicalJsonV1Result(state.account)
  if (Result.isFailure(accountJson)) return undefined
  const ordersObservedAtJson = canonicalJsonV1Result(state.ordersObservedAt)
  if (Result.isFailure(ordersObservedAtJson)) return undefined
  const positionsJson = canonicalJsonV1Result(state.positions)
  if (Result.isFailure(positionsJson)) return undefined
  const positionsObservedAtJson = canonicalJsonV1Result(state.positionsObservedAt)
  if (Result.isFailure(positionsObservedAtJson)) return undefined
  const settledOrderTailJson =
    state.settledOrderTail === undefined ? undefined : canonicalJsonV1Result(state.settledOrderTail)
  if (settledOrderTailJson !== undefined && Result.isFailure(settledOrderTailJson)) return undefined
  const schemaVersion = settledOrderTailJson === undefined ? brokerStateV1SchemaVersion : brokerStateV2SchemaVersion
  const tailSuffix = settledOrderTailJson === undefined ? '' : `,"settledOrderTail":${settledOrderTailJson.success}`
  try {
    const hasher = createHash('sha256')
    if (cachedOrdersUtf8 !== undefined) {
      hasher.update(`{"account":${accountJson.success},"orders":`, 'utf8')
      hasher.update(cachedOrdersUtf8)
      hasher.update(
        `,"ordersObservedAt":${ordersObservedAtJson.success},"positions":${positionsJson.success},"positionsObservedAt":${positionsObservedAtJson.success},"schemaVersion":"${schemaVersion}"${tailSuffix}}`,
        'utf8',
      )
      return Result.succeed(hasher.digest('hex'))
    }
    const ordersToHash = resolvedOrders ?? state.orders
    let buffer = `{"account":${accountJson.success},"orders":[`
    for (let index = 0; index < ordersToHash.length; index++) {
      const order = ordersToHash[index]
      const encoded = order === undefined ? undefined : frozenOrderCanonicalJson.get(order)
      if (encoded === undefined) return undefined
      if (index > 0) buffer += ','
      buffer += encoded
      if (buffer.length >= 32_768) {
        hasher.update(buffer)
        buffer = ''
      }
    }
    buffer += `],"ordersObservedAt":${ordersObservedAtJson.success},"positions":${positionsJson.success},"positionsObservedAt":${positionsObservedAtJson.success},"schemaVersion":"${schemaVersion}"${tailSuffix}}`
    hasher.update(buffer)
    return Result.succeed(hasher.digest('hex'))
  } catch {
    return undefined
  }
}

export const reconciledStateHash = (state: ReconciledStateMaterial): ReconciliationDecision<string> =>
  pipe(
    fastBrokerStateHash(state) ??
      canonicalHash({
        operation: 'broker-state-hash',
        value:
          state.settledOrderTail === undefined
            ? {
                schemaVersion: brokerStateV1SchemaVersion,
                account: state.account,
                positions: state.positions,
                positionsObservedAt: state.positionsObservedAt,
                orders: state.orders,
                ordersObservedAt: state.ordersObservedAt,
              }
            : {
                schemaVersion: brokerStateV2SchemaVersion,
                account: state.account,
                positions: state.positions,
                positionsObservedAt: state.positionsObservedAt,
                orders: state.orders,
                ordersObservedAt: state.ordersObservedAt,
                settledOrderTail: state.settledOrderTail,
              },
      }),
    Result.flatMap((brokerStateHash) =>
      canonicalHash({
        operation: 'reconciled-state-hash',
        value: {
          schemaVersion: 'bayn.paper-risk-reconciled-state.v1',
          brokerStateHash,
          accountingHash: state.accountingHash,
        },
      }),
    ),
  )

export const instant = (
  field: ReconciliationInstantField,
  identity: string,
  value: string,
): ReconciliationDecision<number> => {
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds)
    ? Result.succeed(milliseconds)
    : fail({ _tag: 'InvalidInstant', field, identity, value })
}

export const indexUniqueMap = <A>(
  values: readonly A[],
  identity: (value: A) => string,
  collection: ReconciliationIdentityCollection,
): ReconciliationDecision<ReadonlyMap<string, A>> => {
  const indexed = new Map<string, A>()
  for (const value of values) {
    const key = identity(value)
    if (indexed.has(key)) return fail({ _tag: 'DuplicateIdentity', collection, identity: key })
    indexed.set(key, value)
  }
  return Result.succeed(indexed)
}

export const indexUnique = <A>(
  values: readonly A[],
  identity: (value: A) => string,
  collection: ReconciliationIdentityCollection,
): ReconciliationDecision<HashMap.HashMap<string, A>> =>
  Result.map(indexUniqueMap(values, identity, collection), (indexed) => HashMap.fromIterable(indexed))

const discrepancy = (
  accountId: string,
  kind: DiscrepancyKind,
  identity: string,
  expected: string,
  observed: string,
): ReconciliationDecision<DiscrepancyInput> =>
  expected === observed
    ? fail({ _tag: 'DiscrepancyWithoutDifference', kind, identity, value: expected })
    : pipe(
        canonicalHash({
          operation: 'discrepancy-id',
          value: { schemaVersion: 'bayn.paper-discrepancy-id.v1', accountId, kind, identity },
          identity,
        }),
        Result.flatMap((discrepancyId) =>
          pipe(
            canonicalHash({
              operation: 'discrepancy-evidence',
              value: { schemaVersion: 'bayn.paper-discrepancy-evidence.v1', discrepancyId, expected, observed },
              identity,
            }),
            Result.map((evidenceHash) => ({ discrepancyId, kind, identity, expected, observed, evidenceHash })),
          ),
        ),
      )

export const compareValue = (
  accountId: string,
  kind: DiscrepancyKind,
  identity: string,
  expected: string,
  observed: string,
): ReconciliationDecision<readonly DiscrepancyInput[]> =>
  expected === observed
    ? Result.succeed([])
    : pipe(
        discrepancy(accountId, kind, identity, expected, observed),
        Result.map((value) => [value]),
      )

export const renderReconciliationDecisionError = (error: ReconciliationDecisionError): string => {
  switch (error._tag) {
    case 'CanonicalizationFailed':
      return `reconciliation ${error.operation} canonicalization failed${error.identity === undefined ? '' : ` for ${error.identity}`}`
    case 'InvalidInstant':
      return `reconciliation ${error.field} for ${error.identity} is invalid: ${error.value}`
    case 'InvalidInteger':
      return `reconciliation ${error.source} for ${error.identity} is invalid: ${error.value}`
    case 'DuplicateIdentity':
      return `duplicate ${error.collection} identity ${error.identity}`
    case 'DiscrepancyWithoutDifference':
      return `reconciliation discrepancy ${error.kind}:${error.identity} has equal value ${error.value}`
    case 'IntentTerminalStateMismatch':
      return `intent ${error.intentId} terminal state ${error.state} and outcome ${error.terminalOutcome ?? '<absent>'} disagree`
    case 'IntentBrokerOrderBindingMismatch':
      return `intent ${error.intentId} broker-order expectation ${error.expectsBrokerOrder} and identity ${error.brokerOrderId ?? '<absent>'} disagree`
    case 'BrokerOrderIdentityMissing':
      return `intent ${error.intentId} for client order ${error.clientOrderId} has no broker order identity`
    case 'AccountBindingMismatch':
      return `${error.source} ${error.identity} account ${error.observedAccountId} does not match ${error.expectedAccountId}`
  }
}

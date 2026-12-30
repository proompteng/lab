import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { HashMap, Result, pipe } from 'effect'

import {
  DiscrepancyKind,
  IntentState,
  type AccountSnapshot,
  type AuthorityState,
  type Fill,
  type Order,
  type Position,
  type Reconciliation,
  type TerminalOutcome,
  type Valuation,
} from '../execution/contracts'
import { canonicalHashV1Result, canonicalJsonEqualV1, canonicalJsonV1Result, type CanonicalHashFailure } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
import { createBoundedLruMap } from '../lru'
import type { SessionDrawdown } from '../risk/account-protection'
import type { IsoDate } from '../schemas'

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
const verifiedFrozenOrderCache = createBoundedLruMap<string, Order>(8_192)

export const registerFrozenOrderCanonicalJson = (order: Order, canonicalJson: string): void => {
  if (Object.isFrozen(order)) frozenOrderCanonicalJson.set(order, canonicalJson)
}

const sameOrderFields = (left: Order, right: Order): boolean => {
  if (left === right) return true
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  const l = left as unknown as Record<string, unknown>
  const r = right as unknown as Record<string, unknown>
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index]!
    if (!Object.prototype.hasOwnProperty.call(r, key)) return false
    const lv = l[key]
    const rv = r[key]
    if (lv === rv) continue
    if (
      typeof lv === 'object' &&
      lv !== null &&
      typeof rv === 'object' &&
      rv !== null &&
      canonicalJsonEqualV1(lv, rv)
    ) {
      continue
    }
    return false
  }
  return true
}

/**
 * Intern already-schema-decoded orders into a bounded LRU of frozen Order instances
 * with canonical JSON primed for `fastBrokerStateHash` and `hash.ts` caches.
 * Exact field equality is verified before reusing any cached entry.
 */
export const internVerifiedFrozenOrders = (orders: readonly Order[]): readonly Order[] => {
  if (!Array.isArray(orders) || types.isProxy(orders) || orders.length === 0) return orders
  const interned: Order[] = []
  for (let index = 0; index < orders.length; index++) {
    const order = orders[index]!
    const cached = verifiedFrozenOrderCache.get(order.brokerOrderId)
    if (cached !== undefined && sameOrderFields(cached, order)) {
      interned.push(cached)
      continue
    }
    const frozenOrder = freezeEvidence(structuredClone(order))
    const encoded = canonicalJsonV1Result(frozenOrder)
    if (Result.isSuccess(encoded)) {
      registerFrozenOrderCanonicalJson(frozenOrder, encoded.success)
    }
    verifiedFrozenOrderCache.set(frozenOrder.brokerOrderId, frozenOrder)
    interned.push(frozenOrder)
  }
  return freezeEvidence(interned)
}

const fastBrokerStateHash = (state: ReconciledStateMaterial): ReconciliationDecision<string> | undefined => {
  if (
    state.orders.length === 0 ||
    !Array.isArray(state.orders) ||
    types.isProxy(state.orders) ||
    Object.getOwnPropertySymbols(state.orders).length !== 0 ||
    Object.getOwnPropertyNames(state.orders).length !== state.orders.length + 1
  ) {
    return undefined
  }
  for (let index = 0; index < state.orders.length; index++) {
    const order = state.orders[index]
    if (order === undefined || !frozenOrderCanonicalJson.has(order)) return undefined
  }
  const accountJson = canonicalJsonV1Result(state.account)
  if (Result.isFailure(accountJson)) return undefined
  const ordersObservedAtJson = canonicalJsonV1Result(state.ordersObservedAt)
  if (Result.isFailure(ordersObservedAtJson)) return undefined
  const positionsJson = canonicalJsonV1Result(state.positions)
  if (Result.isFailure(positionsJson)) return undefined
  const positionsObservedAtJson = canonicalJsonV1Result(state.positionsObservedAt)
  if (Result.isFailure(positionsObservedAtJson)) return undefined
  try {
    const hasher = createHash('sha256')
    let buffer = `{"account":${accountJson.success},"orders":[`
    for (let index = 0; index < state.orders.length; index++) {
      const order = state.orders[index]
      const encoded = order === undefined ? undefined : frozenOrderCanonicalJson.get(order)
      if (encoded === undefined) return undefined
      if (index > 0) buffer += ','
      buffer += encoded
      if (buffer.length >= 32_768) {
        hasher.update(buffer)
        buffer = ''
      }
    }
    buffer += `],"ordersObservedAt":${ordersObservedAtJson.success},"positions":${positionsJson.success},"positionsObservedAt":${positionsObservedAtJson.success},"schemaVersion":"bayn.paper-risk-broker-state.v1"}`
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
        value: {
          schemaVersion: 'bayn.paper-risk-broker-state.v1',
          account: state.account,
          positions: state.positions,
          positionsObservedAt: state.positionsObservedAt,
          orders: state.orders,
          ordersObservedAt: state.ordersObservedAt,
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

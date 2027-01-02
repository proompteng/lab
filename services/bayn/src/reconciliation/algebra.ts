import { isDeepStrictEqual, types } from 'node:util'
import { submittedOrderEvidence } from '../execution/submission-evidence'
import { Result, Schema } from 'effect'

import { brokerFeePredatesOpeningCash } from '../accounting/broker-fees'
import { AccountingInventorySide, prepareAccounting } from '../accounting/domain'
import type { PositionCost, PreparedAccounting } from '../accounting/model'
import type { AccountingFailure } from '../accounting/failure'
import type { AccountingTransaction } from '../accounting/schema'
import { equityShortAccountingSchemaVersion } from '../accounting/schema'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { MutationEventType } from '../execution/mutations/model'
import { canonicalHashV1Result, type CanonicalHashFailure } from '../hash'
import { createBoundedLruMap } from '../lru'
import { accountTradingDate, parseUtcMillis } from '../time'
import type { LedgerPlan } from '../ledger-plan'
import {
  Authority,
  AuthorityStateSchema,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationSchema,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type AccountSnapshot,
  type AccountingReceipt,
  type Discrepancy,
  type Fill,
  type Order,
  type Position,
  type Reconciliation,
  type Valuation,
} from '../execution/contracts'
import {
  legacyAuthorityStateSchemaVersion,
  legacyReconciliationIdSchemaVersion,
  legacyReconciliationSchemaVersion,
} from '../execution/legacy-wire'
import { compareReconciliation } from './broker-compare'
import {
  partitionBrokerOrders,
  reconciledStateHash,
  renderReconciliationDecisionError,
  type DurableFill,
  type IntentExpectation,
  type ProjectedPosition,
  type ReconciliationComparison,
  type ReconciliationDecisionError,
  type ReconciliationRiskContext,
  type SettledOrderTail,
} from './broker-model'
import { strictParseOptions, type IsoDate } from '../schemas'

import { reportedCashMicros, type CashReportingQuantum } from '../broker/alpaca/cash-reporting'
import type { FeeAccrual } from '../accounting/fee-accrual'
import { positionCostAnchor } from './position-cost-reporting'

export interface IntentProjectionRow {
  readonly intent_id: string
  readonly client_order_id: string
  readonly symbol: string
  readonly side: OrderSide
  readonly order_type: OrderType
  readonly time_in_force: TimeInForce
  readonly quantity_atoms: string
  readonly notional_limit_micros: string
  readonly state: IntentState
  readonly terminal_outcome: TerminalOutcome | null
  readonly broker_order_id: string | null
  readonly mutation_operation: MutationOperation | null
  readonly mutation_event_type: MutationEventType | null
  readonly mutation_occurred_at: string | null
  readonly submit_request_body?: unknown
  readonly submit_request_hash: string | null
  readonly submit_lease_expires_at?: string | null
}

export interface IntentProjection {
  readonly intents: readonly IntentExpectation[]
  readonly unknownMutationCount: number
}

export interface OpeningCashRow {
  readonly cash_micros: string
  readonly observed_at: string
}

export interface ReconciliationSnapshotMaterial {
  readonly account: AccountSnapshot
  readonly cashReportingQuantumMicros: CashReportingQuantum
  readonly positions: readonly Position[]
  readonly positionsObservedAt: string
  readonly orders: readonly Order[]
  readonly orderOccurredAtById?: ReadonlyMap<string, string>
  readonly ordersObservedAt: string
  readonly fills: readonly Fill[]
  readonly valuation: Valuation
  readonly reconciledAt: string
}

export interface AccountingVerification {
  readonly exactReceipts: ReadonlyMap<string, boolean>
  readonly plans: readonly LedgerPlan[]
}

type AccountingLedgerIdentity = {
  readonly tigerBeetle: {
    readonly clusterId: bigint
    readonly ledger: number
  }
}

export interface AccountingComparison {
  readonly accountingHash: string
  readonly comparison: ReconciliationComparison
  readonly brokerOrders: readonly Order[]
  readonly settledOrderTail?: SettledOrderTail
  readonly settledTailOrders?: readonly Order[]
}

export interface AgedDiscrepancies {
  readonly discrepancies: readonly Discrepancy[]
  readonly status: ReconciliationStatus
}

export interface RiskContextRow {
  readonly trading_date: IsoDate
  readonly authority_schema_version: typeof legacyAuthorityStateSchemaVersion | null
  readonly authority_generation_hash: string | null
  readonly authority_maximum: Authority | null
  readonly authority_effective: Authority | null
  readonly authority_kill: KillState | null
  readonly authority_reason: string | null
  readonly authority_version: string | null
  readonly authority_updated_at: string | null
  readonly authority_observed_at: Date | null
  readonly daily_traded_notional_micros: string
  readonly day_start_equity_micros: string
  readonly peak_equity_micros: string
  readonly prior_session_halt?: boolean
  readonly session_drawdown?: {
    readonly highWaterEquityMicros: string
    readonly maxDrawdownBpsFloor: number
  } | null
}

type AccountingProjectionOperation = 'accounting-hash'

type AccountingAmountSource = 'opening-cash' | 'transaction-cash-delta'

type ReconciliationIdentityOperation = 'content-hash' | 'decode' | 'reconciliation-id'

export type ReconciliationAlgebraFailure =
  | { readonly _tag: 'AccountingTransactionMismatch'; readonly transactionId: string; readonly brokerEventId: string }
  | {
      readonly _tag: 'AccountingPlanFailed'
      readonly transactionId: string
      readonly brokerEventId: string
      readonly cause: AccountingFailure
    }
  | { readonly _tag: 'DuplicateReceiptBrokerEvent'; readonly brokerEventId: string }
  | {
      readonly _tag: 'ReceiptVerificationFailed'
      readonly brokerEventId: string
      readonly cause: CanonicalHashFailure
    }
  | {
      readonly _tag: 'BrokerFeePredatesOpeningCash'
      readonly activityId: string
      readonly feeDate: string
      readonly openingObservedAt: string
    }
  | {
      readonly _tag: 'AccountingPredatesOpeningCash'
      readonly transactionId: string
      readonly transactionOccurredAt: string
      readonly openingObservedAt: string
    }
  | {
      readonly _tag: 'AccountingAmountParseFailed'
      readonly source: AccountingAmountSource
      readonly value: string
      readonly transactionId?: string
    }
  | {
      readonly _tag: 'AccountingProjectionFailed'
      readonly operation: AccountingProjectionOperation
      readonly cause: CanonicalHashFailure
    }
  | {
      readonly _tag: 'ReconciliationDecisionFailed'
      readonly error: ReconciliationDecisionError
    }
  | {
      readonly _tag: 'IntentSubmitRepresentationInvalid'
      readonly intentId: string
      readonly requestHash: string | null
      readonly cause: unknown
    }
  | {
      readonly _tag: 'DuplicateReconciliationDiscrepancy'
      readonly source: 'current' | 'previous'
      readonly discrepancyId: string
    }
  | {
      readonly _tag: 'ReconciliationIdentityFailed'
      readonly operation: ReconciliationIdentityOperation
      readonly cause: unknown
    }
  | {
      readonly _tag: 'StoredReconciliationMismatch'
      readonly reconciliationId: string
      readonly expectedContentHash: string
      readonly storedContentHash: string
    }
  | {
      readonly _tag: 'InvalidRiskContext'
      readonly reason:
        | 'authority-evidence-without-state'
        | 'authority-state-incomplete'
        | 'authority-update-after-observation'
        | 'authority-version-invalid'
      readonly details: Readonly<Record<string, unknown>>
    }
  | { readonly _tag: 'AuthorityStateDecodeFailed'; readonly cause: unknown }
  | {
      readonly _tag: 'RiskContextTimestampFailed'
      readonly field: 'authority_observed_at'
      readonly epochMillis: number
    }

const unresolvedEvents = new Set<MutationEventType>([
  MutationEventType.SubmitStarted,
  MutationEventType.SubmitUnknown,
  MutationEventType.RecoveryNotFound,
  MutationEventType.RecoveryUnknown,
  MutationEventType.CancelStarted,
  MutationEventType.CancelAccepted,
  MutationEventType.CancelUnknown,
])

const decodeAuthorityState = Schema.decodeUnknownResult(AuthorityStateSchema, strictParseOptions)
const decodeReconciliation = Schema.decodeUnknownResult(ReconciliationSchema, strictParseOptions)

const fail = (failure: ReconciliationAlgebraFailure): Result.Result<never, ReconciliationAlgebraFailure> =>
  Result.fail(failure)

type SubmittedOrderRepresentation = Pick<
  IntentExpectation,
  'submittedLimitPriceMicros' | 'submittedNotionalMicros' | 'submittedOrderType' | 'submittedQuantityAtoms'
>

const invalidSubmitRepresentation = (row: IntentProjectionRow, cause: unknown): ReconciliationAlgebraFailure => ({
  _tag: 'IntentSubmitRepresentationInvalid',
  intentId: row.intent_id,
  requestHash: row.submit_request_hash,
  cause,
})

const submittedOrderRepresentation = (
  row: IntentProjectionRow,
): Result.Result<SubmittedOrderRepresentation, ReconciliationAlgebraFailure> => {
  if (row.broker_order_id === null) {
    if (
      row.state === IntentState.IoStarted &&
      row.submit_request_hash !== null &&
      row.submit_request_body !== undefined &&
      row.submit_request_body !== null
    ) {
      const evidence = submittedOrderEvidence(row.submit_request_body, {
        requestHash: row.submit_request_hash,
        symbol: row.symbol,
        side: row.side,
        clientOrderId: row.client_order_id,
      })
      if (Result.isSuccess(evidence)) return Result.succeed(evidence.success)
    }
    return Result.succeed({ submittedOrderType: row.order_type })
  }
  if (row.submit_request_hash === null) {
    return Result.fail(
      invalidSubmitRepresentation(row, 'accepted broker order is missing its durable submit request hash'),
    )
  }

  return submittedOrderEvidence(row.submit_request_body, {
    requestHash: row.submit_request_hash,
    symbol: row.symbol,
    side: row.side,
    clientOrderId: row.client_order_id,
  }).pipe(Result.mapError((cause) => invalidSubmitRepresentation(row, cause)))
}

const mutationIsUnresolved = (row: IntentProjectionRow): boolean =>
  row.mutation_event_type !== null &&
  (unresolvedEvents.has(row.mutation_event_type) ||
    (row.mutation_operation === MutationOperation.Cancel &&
      row.mutation_event_type === MutationEventType.RecoveryFound &&
      row.state !== IntentState.Terminal))

const projectIntentExpectation = (
  row: IntentProjectionRow,
): Result.Result<IntentExpectation, ReconciliationAlgebraFailure> =>
  Result.map(submittedOrderRepresentation(row), (submitted) => ({
    intentId: row.intent_id,
    clientOrderId: row.client_order_id,
    symbol: row.symbol,
    side: row.side,
    orderType: row.order_type,
    ...submitted,
    timeInForce: row.time_in_force,
    quantityAtoms: row.quantity_atoms,
    state: row.state,
    ...(row.terminal_outcome === null ? {} : { terminalOutcome: row.terminal_outcome }),
    expectsBrokerOrder: row.broker_order_id !== null,
    ...(row.broker_order_id === null ? {} : { brokerOrderId: row.broker_order_id }),
    ...(mutationIsUnresolved(row) && row.mutation_occurred_at !== null
      ? { unknownSince: row.mutation_occurred_at }
      : {}),
    ...(row.submit_lease_expires_at === undefined || row.submit_lease_expires_at === null
      ? {}
      : { submitLeaseExpiresAt: row.submit_lease_expires_at }),
  }))

export const projectIntentExpectations = (
  rows: readonly IntentProjectionRow[],
): Result.Result<IntentProjection, ReconciliationAlgebraFailure> => {
  const intents = Result.all(rows.map(projectIntentExpectation))
  return Result.map(intents, (projected) => ({
    intents: projected,
    unknownMutationCount: projected.filter((intent) => intent.unknownSince !== undefined).length,
  }))
}

export const canonicalAccountingReceiptMaterial = (receipt: AccountingReceipt) => ({
  schemaVersion: receipt.schemaVersion,
  ...(receipt.intentId === undefined ? {} : { intentId: receipt.intentId }),
  brokerEventId: receipt.brokerEventId,
  tigerBeetleClusterId: receipt.tigerBeetleClusterId,
  tigerBeetleLedger: receipt.tigerBeetleLedger,
  accountIds: receipt.accountIds,
  transferIds: receipt.transferIds,
  debitMicros: receipt.debitMicros,
  creditMicros: receipt.creditMicros,
})

const receiptMatches = (
  { transaction, ledger: plan }: PreparedAccounting,
  receipt: AccountingReceipt,
  contentHash: string,
  config: AccountingLedgerIdentity,
): boolean => {
  const accountIds = plan.accounts.map((account) => account.id.toString())
  const transferIds = plan.transfers.map((transfer) => transfer.id.toString())
  const posted = plan.transfers.reduce((sum, transfer) => sum + transfer.amount, 0n).toString()
  return (
    receipt.brokerEventId === transaction.brokerEventId &&
    receipt.intentId === transaction.intentId &&
    receipt.tigerBeetleClusterId === config.tigerBeetle.clusterId.toString() &&
    receipt.tigerBeetleLedger === config.tigerBeetle.ledger &&
    receipt.debitMicros === posted &&
    receipt.creditMicros === posted &&
    receipt.accountIds.length === accountIds.length &&
    receipt.accountIds.every((value, index) => value === accountIds[index]) &&
    receipt.transferIds.length === transferIds.length &&
    receipt.transferIds.every((value, index) => value === transferIds[index]) &&
    contentHash === receipt.contentHash
  )
}

const parseAccountingAmount = (
  source: AccountingAmountSource,
  value: string,
  transactionId?: string,
): Result.Result<bigint, ReconciliationAlgebraFailure> =>
  /^-?[0-9]+$/.test(value)
    ? Result.succeed(BigInt(value))
    : fail({
        _tag: 'AccountingAmountParseFailed',
        source,
        value,
        ...(transactionId === undefined ? {} : { transactionId }),
      })

const accountingHash = (value: unknown): Result.Result<string, ReconciliationAlgebraFailure> =>
  Result.mapError(
    canonicalHashV1Result(value),
    (cause): ReconciliationAlgebraFailure => ({
      _tag: 'AccountingProjectionFailed',
      operation: 'accounting-hash',
      cause,
    }),
  )

interface AccountingHistoryRow {
  readonly transaction: AccountingTransaction
  readonly fill: Fill
  readonly prior: PositionCost
}

export const makeAccountingHistoryVerifier = (ledger: number) => {
  type VerifiedRow = { readonly input: AccountingHistoryRow; readonly accounting: PreparedAccounting }
  let previous = new Map<string, VerifiedRow>()

  return (
    history: readonly AccountingHistoryRow[],
  ): Result.Result<readonly PreparedAccounting[], ReconciliationAlgebraFailure> =>
    Result.gen(function* () {
      const next = new Map<string, VerifiedRow>()
      const prepared: PreparedAccounting[] = []
      for (const row of history) {
        const { transaction, fill, prior } = row
        const cached = previous.get(transaction.transactionId)
        if (cached !== undefined && isDeepStrictEqual(row, cached.input)) {
          next.set(transaction.transactionId, cached)
          prepared.push(cached.accounting)
          continue
        }
        const expected = yield* Result.mapError(
          prepareAccounting(
            transaction.brokerEventId,
            fill,
            prior,
            ledger,
            transaction.schemaVersion === equityShortAccountingSchemaVersion
              ? AccountingInventorySide.Short
              : AccountingInventorySide.Long,
          ),
          (cause): ReconciliationAlgebraFailure => ({
            _tag: 'AccountingPlanFailed',
            transactionId: transaction.transactionId,
            brokerEventId: transaction.brokerEventId,
            cause,
          }),
        )
        // Reconstruction verifies the expected hashes; compare every stored field, including its claimed hashes.
        if (!isDeepStrictEqual(transaction, expected.transaction))
          return yield* fail({
            _tag: 'AccountingTransactionMismatch',
            transactionId: transaction.transactionId,
            brokerEventId: transaction.brokerEventId,
          })
        // The next cut can share plans with consumers only while every retained record is immutable.
        expected.ledger.accounts.forEach(Object.freeze)
        expected.ledger.transfers.forEach(Object.freeze)
        Object.freeze(expected.ledger.accounts)
        Object.freeze(expected.ledger.transfers)
        Object.freeze(expected.ledger)
        Object.freeze(expected.transaction)
        const accounting = Object.freeze(expected)
        next.set(transaction.transactionId, {
          input: { transaction: { ...transaction }, fill: { ...fill }, prior: { ...prior } },
          accounting,
        })
        prepared.push(accounting)
      }
      previous = next
      return prepared
    })
}

export type AccountingHistoryVerifier = ReturnType<typeof makeAccountingHistoryVerifier>

export const makeAccountingReceiptVerifier = (config: AccountingLedgerIdentity) => {
  const hashes = new WeakMap<PreparedAccounting, { receipt: AccountingReceipt; contentHash: string }>()
  return (
    prepared: readonly PreparedAccounting[],
    receipts: readonly AccountingReceipt[],
  ): Result.Result<AccountingVerification, ReconciliationAlgebraFailure> =>
    Result.gen(function* () {
      const receiptsByEvent = new Map<string, AccountingReceipt>()
      for (const receipt of receipts) {
        if (receiptsByEvent.has(receipt.brokerEventId)) {
          return yield* fail({ _tag: 'DuplicateReceiptBrokerEvent', brokerEventId: receipt.brokerEventId })
        }
        receiptsByEvent.set(receipt.brokerEventId, receipt)
      }
      const exactReceipts = new Map<string, boolean>()
      for (const accounting of prepared) {
        const { brokerEventId } = accounting.transaction
        const receipt = receiptsByEvent.get(brokerEventId)
        if (receipt === undefined) {
          exactReceipts.set(brokerEventId, false)
          continue
        }
        const cached = hashes.get(accounting)
        let contentHash: string
        // Rehash changed receipt content and verify the ledger binding on every cut.
        if (cached !== undefined && isDeepStrictEqual(receipt, cached.receipt)) {
          contentHash = cached.contentHash
        } else {
          contentHash = yield* Result.mapError(
            canonicalHashV1Result(canonicalAccountingReceiptMaterial(receipt)),
            (cause): ReconciliationAlgebraFailure => ({ _tag: 'ReceiptVerificationFailed', brokerEventId, cause }),
          )
          hashes.set(accounting, {
            receipt: { ...receipt, accountIds: [...receipt.accountIds], transferIds: [...receipt.transferIds] },
            contentHash,
          })
        }
        exactReceipts.set(brokerEventId, receiptMatches(accounting, receipt, contentHash, config))
      }
      return { exactReceipts, plans: prepared.map(({ ledger }) => ledger) }
    })
}

const MAX_CACHED_ACCOUNTING_STATES = 32
// Memoization tracker for already-frozen plain graphs (cannot attach own properties post-freeze).
const verifiedDeeplyFrozen = new WeakSet<object>()

const isDeeplyFrozenPlain = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return true
  if (types.isProxy(value) || !Object.isFrozen(value)) return false
  if (verifiedDeeplyFrozen.has(value)) return true
  if (Array.isArray(value)) {
    if (
      Object.getOwnPropertySymbols(value).length !== 0 ||
      Object.getOwnPropertyNames(value).length !== value.length + 1
    ) {
      return false
    }
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index)
      if (descriptor?.enumerable !== true || !('value' in descriptor) || !isDeeplyFrozenPlain(descriptor.value)) {
        return false
      }
    }
    verifiedDeeplyFrozen.add(value)
    return true
  }
  const proto: unknown = Object.getPrototypeOf(value)
  if ((proto !== Object.prototype && proto !== null) || Object.getOwnPropertySymbols(value).length !== 0) {
    return false
  }
  const names = Object.getOwnPropertyNames(value)
  for (let index = 0; index < names.length; index++) {
    const key = names[index]
    if (key === undefined) continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor?.enumerable !== true || !('value' in descriptor) || !isDeeplyFrozenPlain(descriptor.value)) {
      return false
    }
  }
  verifiedDeeplyFrozen.add(value)
  return true
}

const isPlainDataRecord = (value: unknown, expectedKeys: number): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  if ((proto !== Object.prototype && proto !== null) || Object.getOwnPropertySymbols(value).length !== 0) {
    return false
  }
  const names = Object.getOwnPropertyNames(value)
  if (names.length !== expectedKeys) return false
  for (let index = 0; index < names.length; index++) {
    const key = names[index]
    if (key === undefined) continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor?.enumerable !== true || !('value' in descriptor)) return false
  }
  return true
}

interface ClonedFeeActivity {
  readonly accountId: string
  readonly activityId: string
  readonly date: string
  readonly netAmountMicros: string
  readonly cryptoCashFee: true | undefined
  readonly coinDebit:
    | { readonly symbol: string; readonly quantityAtoms: string; readonly priceAtoms: string }
    | undefined
}

const clonePlainFeeActivity = (fee: import('../broker/alpaca/model').FeeActivity): ClonedFeeActivity | undefined => {
  let expectedKeys = 4
  const hasCryptoCashFee = Object.hasOwn(fee, 'cryptoCashFee')
  if (hasCryptoCashFee) {
    if (fee.cryptoCashFee !== true) return undefined
    expectedKeys++
  }
  const hasCoinDebit = Object.hasOwn(fee, 'coinDebit')
  if (hasCoinDebit) {
    if (fee.coinDebit === undefined || !isPlainDataRecord(fee.coinDebit, 3)) return undefined
    expectedKeys++
  }
  if (!isPlainDataRecord(fee, expectedKeys)) return undefined
  return {
    accountId: fee.accountId,
    activityId: fee.activityId,
    date: fee.date,
    netAmountMicros: fee.netAmountMicros,
    cryptoCashFee: hasCryptoCashFee ? true : undefined,
    coinDebit:
      hasCoinDebit && fee.coinDebit !== undefined
        ? {
            symbol: fee.coinDebit.symbol,
            quantityAtoms: fee.coinDebit.quantityAtoms,
            priceAtoms: fee.coinDebit.priceAtoms,
          }
        : undefined,
  }
}

const isDenseNonProxyArray = (value: readonly unknown[]): boolean =>
  Array.isArray(value) &&
  !types.isProxy(value) &&
  Object.getOwnPropertySymbols(value).length === 0 &&
  Object.getOwnPropertyNames(value).length === value.length + 1

const sameFeeActivities = (
  fees: readonly import('../broker/alpaca/model').FeeActivity[] | undefined,
  cached: readonly ClonedFeeActivity[],
  cachedFrozenFees: readonly import('../broker/alpaca/model').FeeActivity[] | undefined,
): boolean => {
  if (fees === undefined) return cached.length === 0
  if (fees === cachedFrozenFees && Object.isFrozen(fees) && verifiedDeeplyFrozen.has(fees)) return true
  if (!isDenseNonProxyArray(fees)) return false
  if (fees.length === 0) return cached.length === 0
  if (fees.length !== cached.length) return false
  for (let index = 0; index < fees.length; index++) {
    const current = fees[index]
    const prior = cached[index]
    if (current === undefined || prior === undefined) return false
    const currentVerifiedFrozen = Object.isFrozen(current) && verifiedDeeplyFrozen.has(current)
    if (!currentVerifiedFrozen) {
      const expectedKeys = 4 + (prior.cryptoCashFee === true ? 1 : 0) + (prior.coinDebit !== undefined ? 1 : 0)
      if (!isPlainDataRecord(current, expectedKeys)) return false
    }
    if (
      current.accountId !== prior.accountId ||
      current.activityId !== prior.activityId ||
      current.date !== prior.date ||
      current.netAmountMicros !== prior.netAmountMicros ||
      current.cryptoCashFee !== prior.cryptoCashFee
    ) {
      return false
    }
    if (prior.coinDebit !== undefined) {
      const debit = current.coinDebit
      if (
        debit === undefined ||
        (!currentVerifiedFrozen && !isPlainDataRecord(debit, 3)) ||
        debit.symbol !== prior.coinDebit.symbol ||
        debit.quantityAtoms !== prior.coinDebit.quantityAtoms ||
        debit.priceAtoms !== prior.coinDebit.priceAtoms
      ) {
        return false
      }
    } else if (currentVerifiedFrozen && current.coinDebit !== undefined) {
      return false
    }
  }
  return true
}

const allElementsDeeplyFrozen = (items: readonly unknown[]): boolean => {
  if (!isDenseNonProxyArray(items)) return false
  if (Object.isFrozen(items) && isDeeplyFrozenPlain(items)) return true
  for (let index = 0; index < items.length; index++) {
    if (!isDeeplyFrozenPlain(items[index])) return false
  }
  return true
}

const sameFrozenElementReferences = <A>(current: readonly A[], cached: readonly A[]): boolean => {
  if (current === cached && Object.isFrozen(current) && verifiedDeeplyFrozen.has(current)) return true
  if (!isDenseNonProxyArray(current) || current.length !== cached.length) return false
  for (let index = 0; index < current.length; index++) {
    if (current[index] !== cached[index]) return false
  }
  return true
}

interface CachedAccountingState {
  readonly openingCashMicros: string
  readonly openingObservedAt: string
  readonly transactions: readonly AccountingTransaction[]
  readonly fees: readonly ClonedFeeActivity[]
  readonly frozenFees: readonly import('../broker/alpaca/model').FeeActivity[] | undefined
  readonly brokerFeeAccruals: readonly FeeAccrual[]
  readonly brokerFeeCashDeltaMicros: string
  readonly cashReportingQuantumMicros: CashReportingQuantum
  readonly cashReportingOffsetMicros: string
  readonly cashSettlementDeltaMicros: string
  readonly brokerCashSettlements: readonly import('../accounting/cash-settlement').CashSettlementData[]
  readonly receipts: readonly AccountingReceipt[]
  readonly ledgerExact: boolean
  readonly expectedCashMicros: string
  readonly accountingHash: string
}

const accountingStateCache = createBoundedLruMap<string, CachedAccountingState>(MAX_CACHED_ACCOUNTING_STATES)

const touchAccountingStateCache = (accountId: string, entry: CachedAccountingState): void => {
  accountingStateCache.set(accountId, entry)
}

interface CachedPositionCostAnchors {
  readonly projectedPositions: readonly Omit<ProjectedPosition, 'costBasisAnchor'>[]
  readonly transactions: readonly AccountingTransaction[]
  readonly brokerFeeAccruals: readonly FeeAccrual[]
  readonly tradingDate: string | undefined
  readonly maxTradeOccurredAt: string
  readonly validForLaterSameDay: boolean
  readonly observedAt: string
  readonly usedFillExecutionTimes: readonly (readonly [string, string | undefined])[]
  readonly result: readonly ProjectedPosition[]
}

const positionCostAnchorCache = createBoundedLruMap<string, CachedPositionCostAnchors>(MAX_CACHED_ACCOUNTING_STATES)

const safeAccountTradingDate = (observedAt: string): string | undefined =>
  Number.isFinite(Date.parse(observedAt)) ? accountTradingDate(observedAt) : undefined

const emptyTransactions: readonly AccountingTransaction[] = []
const emptyFeeAccruals: readonly FeeAccrual[] = []

const projectPositionsWithCostAnchors = (
  accountId: string,
  projectedPositions: readonly Omit<ProjectedPosition, 'costBasisAnchor'>[],
  transactions: readonly AccountingTransaction[],
  brokerFeeAccruals: readonly FeeAccrual[],
  positionsObservedAt: string,
  fillExecutionTimes: ReadonlyMap<string, string>,
): readonly ProjectedPosition[] => {
  if (projectedPositions.length === 0) return []
  const cached = positionCostAnchorCache.get(accountId)
  if (
    cached !== undefined &&
    projectedPositions === cached.projectedPositions &&
    transactions === cached.transactions &&
    brokerFeeAccruals === cached.brokerFeeAccruals &&
    Object.isFrozen(projectedPositions) &&
    verifiedDeeplyFrozen.has(projectedPositions) &&
    Object.isFrozen(transactions) &&
    verifiedDeeplyFrozen.has(transactions) &&
    Object.isFrozen(brokerFeeAccruals) &&
    verifiedDeeplyFrozen.has(brokerFeeAccruals) &&
    (positionsObservedAt === cached.observedAt ||
      (cached.validForLaterSameDay &&
        cached.tradingDate !== undefined &&
        safeAccountTradingDate(positionsObservedAt) === cached.tradingDate &&
        (cached.maxTradeOccurredAt === '' || positionsObservedAt >= cached.maxTradeOccurredAt))) &&
    cached.usedFillExecutionTimes.every(([eventId, expectedAt]) => fillExecutionTimes.get(eventId) === expectedAt)
  ) {
    return cached.result
  }

  const cacheable =
    Object.isFrozen(projectedPositions) &&
    isDeeplyFrozenPlain(projectedPositions) &&
    Object.isFrozen(transactions) &&
    isDeeplyFrozenPlain(transactions) &&
    Object.isFrozen(brokerFeeAccruals) &&
    isDeeplyFrozenPlain(brokerFeeAccruals)
  const trackedFillTimes = cacheable ? new Map<string, string | undefined>() : undefined
  const trackedFillExecutionTimes: ReadonlyMap<string, string> =
    trackedFillTimes === undefined
      ? fillExecutionTimes
      : {
          get size() {
            return fillExecutionTimes.size
          },
          get: (key: string) => {
            const value = fillExecutionTimes.get(key)
            trackedFillTimes.set(key, value)
            return value
          },
          has: (key: string) => {
            const value = fillExecutionTimes.get(key)
            trackedFillTimes.set(key, value)
            return value !== undefined
          },
          forEach: (callbackfn, thisArg) => fillExecutionTimes.forEach(callbackfn, thisArg),
          entries: () => fillExecutionTimes.entries(),
          keys: () => fillExecutionTimes.keys(),
          values: () => fillExecutionTimes.values(),
          [Symbol.iterator]: () => fillExecutionTimes[Symbol.iterator](),
        }

  let maxTradeOccurredAt = ''
  let computed: readonly ProjectedPosition[]
  if (projectedPositions.length === 1) {
    const position = projectedPositions[0]
    if (position === undefined) return []
    if (cacheable && !position.symbol.includes('/')) {
      for (const transaction of transactions) {
        if (
          transaction.accountId === accountId &&
          transaction.symbol === position.symbol &&
          transaction.occurredAt > maxTradeOccurredAt
        ) {
          maxTradeOccurredAt = transaction.occurredAt
        }
      }
    }
    computed = [
      {
        ...position,
        costBasisAnchor: positionCostAnchor(
          accountId,
          position,
          transactions,
          position.symbol.includes('/') ? brokerFeeAccruals : emptyFeeAccruals,
          positionsObservedAt,
          trackedFillExecutionTimes,
        ),
      },
    ]
  } else {
    const transactionsBySymbol = new Map<string, AccountingTransaction[]>()
    let coinAccrualsBySymbol: Map<string, FeeAccrual[]> | undefined
    const equitySymbols = cacheable ? new Set<string>() : undefined
    for (const position of projectedPositions) {
      transactionsBySymbol.set(position.symbol, [])
      if (position.symbol.includes('/')) {
        if (brokerFeeAccruals.length > 0) {
          coinAccrualsBySymbol ??= new Map()
          coinAccrualsBySymbol.set(position.symbol, [])
        }
      } else {
        equitySymbols?.add(position.symbol)
      }
    }
    for (const transaction of transactions) {
      if (transaction.accountId !== accountId) continue
      const bucket = transactionsBySymbol.get(transaction.symbol)
      if (bucket === undefined) continue
      bucket.push(transaction)
      if (equitySymbols?.has(transaction.symbol) === true && transaction.occurredAt > maxTradeOccurredAt) {
        maxTradeOccurredAt = transaction.occurredAt
      }
    }
    if (coinAccrualsBySymbol !== undefined) {
      for (const accrual of brokerFeeAccruals) {
        if (accrual.kind !== 'COIN' || accrual.accountId !== accountId) continue
        coinAccrualsBySymbol.get(accrual.symbol)?.push(accrual)
      }
    }
    computed = projectedPositions.map((position) => ({
      ...position,
      costBasisAnchor: positionCostAnchor(
        accountId,
        position,
        transactionsBySymbol.get(position.symbol) ?? emptyTransactions,
        position.symbol.includes('/')
          ? (coinAccrualsBySymbol?.get(position.symbol) ?? emptyFeeAccruals)
          : emptyFeeAccruals,
        positionsObservedAt,
        trackedFillExecutionTimes,
      ),
    }))
  }

  if (cacheable && trackedFillTimes !== undefined) {
    const frozenResult = Object.freeze(
      computed.map((position) =>
        Object.freeze({
          ...position,
          costBasisAnchor: position.costBasisAnchor === null ? null : Object.freeze({ ...position.costBasisAnchor }),
        }),
      ),
    )
    const tradingDate = safeAccountTradingDate(positionsObservedAt)
    positionCostAnchorCache.set(accountId, {
      projectedPositions,
      transactions,
      brokerFeeAccruals,
      tradingDate,
      maxTradeOccurredAt,
      validForLaterSameDay:
        tradingDate !== undefined && (maxTradeOccurredAt === '' || positionsObservedAt >= maxTradeOccurredAt),
      observedAt: positionsObservedAt,
      usedFillExecutionTimes: [...trackedFillTimes.entries()],
      result: frozenResult,
    })
    return frozenResult
  }

  return computed
}

export const compareOpeningCash = (input: {
  readonly accountId: string
  readonly openingCash: OpeningCashRow
  readonly transactions: readonly AccountingTransaction[]
  readonly fillExecutionTimes: ReadonlyMap<string, string>
  readonly fees?: readonly import('../broker/alpaca/model').FeeActivity[]
  readonly brokerFeeAccruals: readonly FeeAccrual[]
  readonly cashReportingOffsetMicros: string
  readonly cashSettlementDeltaMicros: string
  readonly brokerCashSettlements: readonly import('../accounting/cash-settlement').CashSettlementData[]
  readonly brokerFeeCashDeltaMicros: string
  readonly receipts: readonly AccountingReceipt[]
  readonly ledgerExact: boolean
  readonly snapshot: ReconciliationSnapshotMaterial
  readonly intents: readonly IntentExpectation[]
  readonly durableFills: readonly DurableFill[]
  readonly projectedPositions: readonly Omit<ProjectedPosition, 'costBasisAnchor'>[]
}): Result.Result<AccountingComparison, ReconciliationAlgebraFailure> =>
  Result.gen(function* () {
    const cached = accountingStateCache.get(input.accountId)
    let expectedCashMicros: string
    let accountingHashValue: string
    if (
      cached !== undefined &&
      isPlainDataRecord(input.openingCash, 2) &&
      input.openingCash.cash_micros === cached.openingCashMicros &&
      input.openingCash.observed_at === cached.openingObservedAt &&
      input.brokerFeeCashDeltaMicros === cached.brokerFeeCashDeltaMicros &&
      input.snapshot.cashReportingQuantumMicros === cached.cashReportingQuantumMicros &&
      input.cashReportingOffsetMicros === cached.cashReportingOffsetMicros &&
      input.cashSettlementDeltaMicros === cached.cashSettlementDeltaMicros &&
      input.ledgerExact === cached.ledgerExact &&
      sameFrozenElementReferences(input.receipts, cached.receipts) &&
      sameFrozenElementReferences(input.transactions, cached.transactions) &&
      sameFrozenElementReferences(input.brokerFeeAccruals, cached.brokerFeeAccruals) &&
      sameFrozenElementReferences(input.brokerCashSettlements, cached.brokerCashSettlements) &&
      sameFeeActivities(input.fees, cached.fees, cached.frozenFees)
    ) {
      touchAccountingStateCache(input.accountId, cached)
      expectedCashMicros = cached.expectedCashMicros
      accountingHashValue = cached.accountingHash
    } else {
      const predecessor = input.transactions.find(
        (transaction) => transaction.occurredAt < input.openingCash.observed_at,
      )
      if (predecessor !== undefined) {
        return yield* fail({
          _tag: 'AccountingPredatesOpeningCash',
          transactionId: predecessor.transactionId,
          transactionOccurredAt: predecessor.occurredAt,
          openingObservedAt: input.openingCash.observed_at,
        })
      }
      let expectedCash = yield* parseAccountingAmount('opening-cash', input.openingCash.cash_micros)
      for (const transaction of input.transactions) {
        expectedCash += yield* parseAccountingAmount(
          'transaction-cash-delta',
          transaction.cashDeltaMicros,
          transaction.transactionId,
        )
      }
      for (const fee of input.fees ?? []) {
        if (brokerFeePredatesOpeningCash(fee, input.openingCash.observed_at))
          return yield* fail({
            _tag: 'BrokerFeePredatesOpeningCash',
            activityId: fee.activityId,
            feeDate: fee.date,
            openingObservedAt: input.openingCash.observed_at,
          })
      }
      expectedCash += yield* parseAccountingAmount('transaction-cash-delta', input.brokerFeeCashDeltaMicros)
      expectedCash += yield* parseAccountingAmount('transaction-cash-delta', input.cashSettlementDeltaMicros)
      const reportingOffset = yield* parseAccountingAmount('transaction-cash-delta', input.cashReportingOffsetMicros)
      expectedCashMicros = reportedCashMicros(
        (expectedCash + reportingOffset).toString(),
        input.snapshot.cashReportingQuantumMicros,
      )
      accountingHashValue = yield* accountingHash({
        schemaVersion: 'bayn.accounting-state.v4',
        accountId: input.accountId,
        openingCash: input.openingCash,
        transactions: input.transactions,
        ...(input.fees === undefined || input.fees.length === 0 ? {} : { brokerFees: input.fees }),
        brokerFeeAccruals: input.brokerFeeAccruals,
        brokerFeeCashDeltaMicros: input.brokerFeeCashDeltaMicros,
        cashReportingQuantumMicros: input.snapshot.cashReportingQuantumMicros,
        cashReportingOffsetMicros: input.cashReportingOffsetMicros,
        cashSettlementDeltaMicros: input.cashSettlementDeltaMicros,
        brokerCashSettlements: input.brokerCashSettlements,
        receipts: input.receipts,
        ledgerExact: input.ledgerExact,
      })

      if (
        isPlainDataRecord(input.openingCash, 2) &&
        allElementsDeeplyFrozen(input.receipts) &&
        allElementsDeeplyFrozen(input.transactions) &&
        allElementsDeeplyFrozen(input.brokerFeeAccruals) &&
        allElementsDeeplyFrozen(input.brokerCashSettlements)
      ) {
        const clonedFees: ClonedFeeActivity[] = []
        let feesCacheable = true
        for (const fee of input.fees ?? []) {
          const cloned = clonePlainFeeActivity(fee)
          if (cloned === undefined) {
            feesCacheable = false
            break
          }
          clonedFees.push(cloned)
        }
        if (feesCacheable) {
          touchAccountingStateCache(input.accountId, {
            openingCashMicros: input.openingCash.cash_micros,
            openingObservedAt: input.openingCash.observed_at,
            transactions: Object.isFrozen(input.transactions) ? input.transactions : [...input.transactions],
            fees: clonedFees,
            frozenFees:
              input.fees !== undefined && Object.isFrozen(input.fees) && isDeeplyFrozenPlain(input.fees)
                ? input.fees
                : undefined,
            brokerFeeAccruals: Object.isFrozen(input.brokerFeeAccruals)
              ? input.brokerFeeAccruals
              : [...input.brokerFeeAccruals],
            brokerFeeCashDeltaMicros: input.brokerFeeCashDeltaMicros,
            cashReportingQuantumMicros: input.snapshot.cashReportingQuantumMicros,
            cashReportingOffsetMicros: input.cashReportingOffsetMicros,
            cashSettlementDeltaMicros: input.cashSettlementDeltaMicros,
            brokerCashSettlements: Object.isFrozen(input.brokerCashSettlements)
              ? input.brokerCashSettlements
              : [...input.brokerCashSettlements],
            receipts: Object.isFrozen(input.receipts) ? input.receipts : [...input.receipts],
            ledgerExact: input.ledgerExact,
            expectedCashMicros,
            accountingHash: accountingHashValue,
          })
        }
      }
    }
    const partitioned = yield* Result.mapError(
      partitionBrokerOrders({
        accountId: input.accountId,
        orders: input.snapshot.orders,
        ...(input.snapshot.orderOccurredAtById === undefined
          ? {}
          : { orderOccurredAtById: input.snapshot.orderOccurredAtById }),
        positions: input.snapshot.positions,
        fills: input.snapshot.fills,
        intents: input.intents,
        reconciledAt: input.snapshot.reconciledAt,
      }),
      (error): ReconciliationAlgebraFailure => ({ _tag: 'ReconciliationDecisionFailed', error }),
    )
    const stateHash = yield* Result.mapError(
      reconciledStateHash({
        account: input.snapshot.account,
        positions: input.snapshot.positions,
        positionsObservedAt: input.snapshot.positionsObservedAt,
        orders: partitioned.workingOrders,
        ordersObservedAt: input.snapshot.ordersObservedAt,
        ...(partitioned.settledOrderTail === undefined ? {} : { settledOrderTail: partitioned.settledOrderTail }),
        accountingHash: accountingHashValue,
      }),
      (error): ReconciliationAlgebraFailure => ({ _tag: 'ReconciliationDecisionFailed', error }),
    )
    const comparison = yield* Result.mapError(
      compareReconciliation({
        accountId: input.accountId,
        stateHash,
        account: input.snapshot.account,
        positions: input.snapshot.positions,
        orders: input.snapshot.orders,
        fills: input.snapshot.fills,
        intents: input.intents,
        durableFills: input.durableFills,
        projectedPositions: projectPositionsWithCostAnchors(
          input.accountId,
          input.projectedPositions,
          input.transactions,
          input.brokerFeeAccruals,
          input.snapshot.positionsObservedAt,
          input.fillExecutionTimes,
        ),
        expectedCashMicros,
        valuation: input.snapshot.valuation,
        accountingHash: accountingHashValue,
        ledgerExact: input.ledgerExact,
        reconciledAt: input.snapshot.reconciledAt,
      }),
      (error): ReconciliationAlgebraFailure => ({ _tag: 'ReconciliationDecisionFailed', error }),
    )
    return {
      accountingHash: accountingHashValue,
      comparison,
      brokerOrders: partitioned.workingOrders,
      ...(partitioned.settledOrderTail === undefined
        ? {}
        : {
            settledOrderTail: partitioned.settledOrderTail,
            settledTailOrders: partitioned.settledTailOrders,
          }),
    }
  })

export const ageDiscrepancies = (
  comparison: ReconciliationComparison,
  previous: readonly Discrepancy[],
  reconciledAt: string,
): Result.Result<AgedDiscrepancies, ReconciliationAlgebraFailure> => {
  const prior = new Map<string, Discrepancy>()
  for (const discrepancy of previous) {
    if (prior.has(discrepancy.discrepancyId)) {
      return fail({
        _tag: 'DuplicateReconciliationDiscrepancy',
        source: 'previous',
        discrepancyId: discrepancy.discrepancyId,
      })
    }
    prior.set(discrepancy.discrepancyId, discrepancy)
  }

  const current = new Set<string>()
  const discrepancies: Discrepancy[] = []
  for (const discrepancy of comparison.discrepancies) {
    if (current.has(discrepancy.discrepancyId)) {
      return fail({
        _tag: 'DuplicateReconciliationDiscrepancy',
        source: 'current',
        discrepancyId: discrepancy.discrepancyId,
      })
    }
    current.add(discrepancy.discrepancyId)
    discrepancies.push({
      ...discrepancy,
      firstObservedAt: prior.get(discrepancy.discrepancyId)?.firstObservedAt ?? reconciledAt,
      lastObservedAt: reconciledAt,
    })
  }
  return Result.succeed({
    discrepancies,
    status: discrepancies.length === 0 ? ReconciliationStatus.Exact : ReconciliationStatus.Discrepancy,
  })
}

export const makeReconciliationIdentity = (input: {
  readonly accountId: string
  readonly comparison: ReconciliationComparison
  readonly aged: AgedDiscrepancies
  readonly reconciledAt: string
}): Result.Result<Reconciliation, ReconciliationAlgebraFailure> =>
  Result.gen(function* () {
    const material = {
      schemaVersion: legacyReconciliationSchemaVersion,
      accountId: input.accountId,
      expectedHash: input.comparison.expectedHash,
      observedHash: input.comparison.observedHash,
      status: input.aged.status,
      discrepancies: input.aged.discrepancies,
      reconciledAt: input.reconciledAt,
    }
    const reconciliationId = yield* Result.mapError(
      canonicalHashV1Result({
        schemaVersion: legacyReconciliationIdSchemaVersion,
        material,
      }),
      (cause): ReconciliationAlgebraFailure => ({
        _tag: 'ReconciliationIdentityFailed',
        operation: 'reconciliation-id',
        cause,
      }),
    )
    const contentHash = yield* Result.mapError(
      canonicalHashV1Result({ ...material, reconciliationId }),
      (cause): ReconciliationAlgebraFailure => ({
        _tag: 'ReconciliationIdentityFailed',
        operation: 'content-hash',
        cause,
      }),
    )
    return yield* Result.mapError(
      decodeReconciliation({ ...material, reconciliationId, contentHash }),
      (cause): ReconciliationAlgebraFailure => ({
        _tag: 'ReconciliationIdentityFailed',
        operation: 'decode',
        cause,
      }),
    )
  })

export const decideReconciliation = (input: {
  readonly accountId: string
  readonly comparison: ReconciliationComparison
  readonly previous: readonly Discrepancy[]
  readonly reconciledAt: string
}): Result.Result<Reconciliation, ReconciliationAlgebraFailure> =>
  Result.gen(function* () {
    const aged = yield* ageDiscrepancies(input.comparison, input.previous, input.reconciledAt)
    return yield* makeReconciliationIdentity({ ...input, aged })
  })

export const validateReconciliationReadback = (
  reconciliation: Reconciliation,
  storedContentHash: string,
): Result.Result<void, ReconciliationAlgebraFailure> =>
  storedContentHash === reconciliation.contentHash
    ? Result.succeed(undefined)
    : fail({
        _tag: 'StoredReconciliationMismatch',
        reconciliationId: reconciliation.reconciliationId,
        expectedContentHash: reconciliation.contentHash,
        storedContentHash,
      })

const timestamp = (field: 'authority_observed_at', value: Date): Result.Result<string, ReconciliationAlgebraFailure> =>
  Number.isFinite(value.getTime())
    ? Result.succeed(value.toISOString())
    : fail({ _tag: 'RiskContextTimestampFailed', field, epochMillis: value.getTime() })

const riskMaterial = (row: RiskContextRow, unknownMutationCount: number) => ({
  tradingDate: row.trading_date,
  unknownMutationCount,
  dailyTradedNotionalMicros: row.daily_traded_notional_micros,
  dayStartEquityMicros: row.day_start_equity_micros,
  peakEquityMicros: row.peak_equity_micros,
  ...(row.session_drawdown === undefined || row.session_drawdown === null
    ? {}
    : {
        sessionDrawdown: {
          highWaterEquityMicros: row.session_drawdown.highWaterEquityMicros,
          maxDrawdownBpsFloor: row.session_drawdown.maxDrawdownBpsFloor,
          priorDenial: row.prior_session_halt === true,
        },
      }),
})

export const riskContextFromRow = (
  row: RiskContextRow,
  unknownMutationCount: number,
): Result.Result<ReconciliationRiskContext, ReconciliationAlgebraFailure> =>
  Result.gen(function* () {
    const authorityMissing =
      row.authority_schema_version === null &&
      row.authority_generation_hash === null &&
      row.authority_maximum === null &&
      row.authority_effective === null &&
      row.authority_kill === null &&
      row.authority_version === null &&
      row.authority_updated_at === null
    if (authorityMissing) {
      if (row.authority_reason !== null || row.authority_observed_at !== null) {
        return yield* fail({
          _tag: 'InvalidRiskContext',
          reason: 'authority-evidence-without-state',
          details: {
            authorityReasonPresent: row.authority_reason !== null,
            authorityObservedAtPresent: row.authority_observed_at !== null,
          },
        })
      }
      return { ...riskMaterial(row, unknownMutationCount), authority: null, authorityObservedAt: null }
    }

    const missingFields: string[] = []
    if (row.authority_schema_version === null) missingFields.push('authority_schema_version')
    if (row.authority_generation_hash === null) missingFields.push('authority_generation_hash')
    if (row.authority_maximum === null) missingFields.push('authority_maximum')
    if (row.authority_effective === null) missingFields.push('authority_effective')
    if (row.authority_kill === null) missingFields.push('authority_kill')
    if (row.authority_version === null) missingFields.push('authority_version')
    if (row.authority_updated_at === null) missingFields.push('authority_updated_at')
    if (row.authority_observed_at === null) missingFields.push('authority_observed_at')
    if (
      row.authority_schema_version === null ||
      row.authority_generation_hash === null ||
      row.authority_maximum === null ||
      row.authority_effective === null ||
      row.authority_kill === null ||
      row.authority_version === null ||
      row.authority_updated_at === null ||
      row.authority_observed_at === null
    ) {
      return yield* fail({
        _tag: 'InvalidRiskContext',
        reason: 'authority-state-incomplete',
        details: { missingFields },
      })
    }

    const version = Number(row.authority_version)
    if (!Number.isSafeInteger(version) || version <= 0) {
      return yield* fail({
        _tag: 'InvalidRiskContext',
        reason: 'authority-version-invalid',
        details: { authorityVersion: row.authority_version },
      })
    }

    const authority = yield* Result.mapError(
      decodeAuthorityState({
        schemaVersion: row.authority_schema_version,
        generationHash: row.authority_generation_hash,
        maximum: row.authority_maximum,
        effective: row.authority_effective,
        kill: row.authority_kill,
        ...(row.authority_reason === null ? {} : { reason: row.authority_reason }),
        version,
        updatedAt: row.authority_updated_at,
      }),
      (cause): ReconciliationAlgebraFailure => ({ _tag: 'AuthorityStateDecodeFailed', cause }),
    )
    const authorityObservedAt = yield* timestamp('authority_observed_at', row.authority_observed_at)
    // Observation clocks remain millisecond-resolution; the unmodified timestamp still binds exact SQL identity.
    const authorityUpdatedAtMs = parseUtcMillis(authority.updatedAt)
    const authorityObservedAtMs = parseUtcMillis(authorityObservedAt)
    if (
      authorityUpdatedAtMs === undefined ||
      authorityObservedAtMs === undefined ||
      authorityUpdatedAtMs > authorityObservedAtMs
    ) {
      return yield* fail({
        _tag: 'InvalidRiskContext',
        reason: 'authority-update-after-observation',
        details: { authorityUpdatedAt: authority.updatedAt, authorityObservedAt },
      })
    }
    return {
      ...riskMaterial(row, unknownMutationCount),
      authority,
      authorityObservedAt,
    }
  })

interface ReconciliationAlgebraFailureDetails {
  readonly failure: 'decode' | 'invariant'
  readonly message: string
  readonly cause: unknown
}

export const reconciliationAlgebraFailureDetails = (
  failure: ReconciliationAlgebraFailure,
): ReconciliationAlgebraFailureDetails => {
  switch (failure._tag) {
    case 'AccountingTransactionMismatch':
      return {
        failure: 'invariant',
        message: `accounting transaction ${failure.transactionId} differs from its fill and inventory history`,
        cause: failure,
      }
    case 'AccountingPlanFailed':
      return {
        failure: 'invariant',
        message: `accounting ledger plan verification failed for transaction ${failure.transactionId}`,
        cause: failure.cause,
      }
    case 'DuplicateReceiptBrokerEvent':
      return {
        failure: 'invariant',
        message: `duplicate accounting receipt broker event ${failure.brokerEventId}`,
        cause: failure,
      }
    case 'ReceiptVerificationFailed':
      return {
        failure: 'invariant',
        message: `accounting receipt verification failed for broker event ${failure.brokerEventId}`,
        cause: failure.cause,
      }
    case 'BrokerFeePredatesOpeningCash':
      return {
        failure: 'invariant',
        message: `broker fee ${failure.activityId} predates the opening cash baseline and requires earlier baseline evidence`,
        cause: failure,
      }
    case 'AccountingPredatesOpeningCash':
      return {
        failure: 'invariant',
        message: `accounting transaction ${failure.transactionId} predates the opening cash snapshot`,
        cause: failure,
      }
    case 'AccountingAmountParseFailed':
      return {
        failure: 'invariant',
        message:
          failure.source === 'opening-cash'
            ? `opening cash is not an integer micros value: ${failure.value}`
            : `accounting transaction ${failure.transactionId ?? 'unknown'} cash delta is not an integer micros value: ${failure.value}`,
        cause: failure,
      }
    case 'AccountingProjectionFailed':
      return {
        failure: 'invariant',
        message: `execution accounting ${failure.operation} computation failed`,
        cause: failure.cause,
      }
    case 'ReconciliationDecisionFailed':
      return {
        failure: 'invariant',
        message: renderReconciliationDecisionError(failure.error),
        cause: failure.error,
      }
    case 'IntentSubmitRepresentationInvalid':
      return {
        failure: 'invariant',
        message: `intent ${failure.intentId} durable submit representation is invalid`,
        cause: failure.cause,
      }
    case 'DuplicateReconciliationDiscrepancy':
      return {
        failure: 'invariant',
        message: `duplicate ${failure.source} reconciliation discrepancy ${failure.discrepancyId}`,
        cause: failure,
      }
    case 'ReconciliationIdentityFailed':
      return {
        failure: failure.operation === 'decode' ? 'decode' : 'invariant',
        message: `reconciliation ${failure.operation} computation failed`,
        cause: failure.cause,
      }
    case 'StoredReconciliationMismatch':
      return {
        failure: 'invariant',
        message: `stored reconciliation ${failure.reconciliationId} differs from deterministic replay`,
        cause: failure,
      }
    case 'InvalidRiskContext':
      return {
        failure: 'invariant',
        message: `reconciliation risk context is invalid: ${failure.reason}`,
        cause: failure,
      }
    case 'AuthorityStateDecodeFailed':
      return {
        failure: 'decode',
        message: 'durable reconciliation authority state is invalid',
        cause: failure.cause,
      }
    case 'RiskContextTimestampFailed':
      return {
        failure: 'invariant',
        message: `reconciliation risk context timestamp ${failure.field} is invalid`,
        cause: failure,
      }
  }
}

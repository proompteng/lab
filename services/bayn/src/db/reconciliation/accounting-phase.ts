import { PgClient } from '@effect/sql-pg'
import { Context, Effect, Result, Schema } from 'effect'

import type { PreparedAccounting } from '../../accounting/model'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import type { RuntimeConfig } from '../../config/model'
import {
  DiscrepancySchema,
  FillSchema,
  IntentState,
  NativeProtectionSchema,
  OrderSide,
  OrderType,
  TerminalOutcome,
  TimeInForce,
  decodeAccountingReceipt,
  isEquityShortProtection,
  isStopProtection,
  type AccountingReceipt,
  type Discrepancy,
  type Fill,
} from '../../execution/contracts'
import { MutationEventType } from '../../execution/mutations/model'
import {
  decideAccountingReceipt,
  decideAccountingReceiptReplay,
  planAccountingReceipt,
  type ExecutionStoreDecisionFailure,
} from '../../execution/store-decisions'
import { decodeReceipt, decodeReceiptRows } from '../../execution/store-rows'
import { projectSessionFills } from '../../jev/session-reentry-policy'
import type { JournalService } from '../../ledger'
import type { LedgerPlan } from '../../ledger-plan'
import {
  AccountingReceiptRowSchema,
  AccountingTransactionRowSchema,
  type DecodedAccountingHistoryFlatRow,
  accountingReceiptFromRow,
  accountingTransactionFromRow,
  tryDecodeAccountingHistoryFlatRow,
  tryDecodeAccountingReceiptRow,
} from '../../reconciliation/accounting-rows'
import {
  makeAccountingHistoryVerifier,
  makeAccountingReceiptVerifier,
  projectIntentExpectations,
  type AccountingHistoryVerifier,
  type IntentProjectionRow,
} from '../../reconciliation/algebra'
import {
  MAX_ACCOUNT_CACHE_ENTRIES,
  MAX_ROW_CACHE_ENTRIES,
  createBoundedLruMap,
  fillsEqual,
  isSha256,
  isStrictNonEmptyString,
  isUtcInstant,
  valuesDeepEqual,
  type ReconciliationTableFingerprints,
} from '../../reconciliation/cache'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '../../schemas'
import type { IntentExpectation } from '../../reconciliation/broker-model'
import { withObservedStage } from '../../telemetry'
import { currentUtcInstant } from '../../time'
import type { BrokerFeeAccounting } from '../broker-fees'
import type { CashSettlementAccounting } from '../cash-settlements'
import { cashAccrualReportingOffsetMicros } from '../fee-accruals'
import {
  fromDecision,
  runStore,
  storeError,
  type AccountReconciliationCache,
  type AccountingReadPhase,
  type BrokerSnapshot,
  type ReconciliationStoreError,
} from './types'

const IntentRow = Schema.Struct({
  intent_id: Sha256,
  client_order_id: NonEmptyString,
  symbol: Schema.String,
  side: Schema.Enum(OrderSide),
  order_type: Schema.Enum(OrderType),
  time_in_force: Schema.Enum(TimeInForce),
  quantity_atoms: Schema.String,
  notional_limit_micros: Schema.String,
  state: Schema.Enum(IntentState),
  terminal_outcome: Schema.NullOr(Schema.Enum(TerminalOutcome)),
  broker_order_id: Schema.NullOr(NonEmptyString),
  mutation_operation: Schema.NullOr(Schema.Enum(MutationOperation)),
  mutation_event_type: Schema.NullOr(Schema.Enum(MutationEventType)),
  mutation_occurred_at: Schema.NullOr(UtcInstant),
  submit_request_hash: Schema.NullOr(Sha256),
  submit_request_body: Schema.Unknown,
})

const ProtectionChildRow = Schema.Struct({
  intent_id: Sha256,
  broker_order_id: NonEmptyString,
  client_order_id: NonEmptyString,
  parent_broker_order_id: NonEmptyString,
  symbol: Schema.String,
  quantity_atoms: Schema.String,
  order_type: Schema.Literals([OrderType.Limit, OrderType.StopLimit]),
  protection: NativeProtectionSchema,
})

const PreviousReconciliationRows = Schema.Array(
  Schema.Struct({ discrepancies: Schema.Array(DiscrepancySchema) }),
).check(Schema.isMaxLength(1))

const decodeIntents = Schema.decodeUnknownEffect(Schema.Array(IntentRow), strictParseOptions)
const decodeAccountingHistoryRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...AccountingTransactionRowSchema.fields,
      fill: FillSchema,
      fill_source_timestamp: UtcOrderTimestampSchema,
      event_observed_at: UtcInstant,
      prior_quantity_atoms: Schema.String,
      prior_cost_micros: Schema.String,
    }),
  ),
  strictParseOptions,
)
const decodeReceipts = Schema.decodeUnknownEffect(Schema.Array(AccountingReceiptRowSchema), strictParseOptions)
const decodePreviousReconciliation = Schema.decodeUnknownEffect(PreviousReconciliationRows, strictParseOptions)

const orderSideValues = new Set<string>(Object.values(OrderSide))
const orderTypeValues = new Set<string>(Object.values(OrderType))
const timeInForceValues = new Set<string>(Object.values(TimeInForce))
const intentStateValues = new Set<string>(Object.values(IntentState))
const terminalOutcomeValues = new Set<string>(Object.values(TerminalOutcome))
const mutationOperationValues = new Set<string>(Object.values(MutationOperation))
const mutationEventTypeValues = new Set<string>(Object.values(MutationEventType))

const isOrderSide = (value: unknown): value is OrderSide => typeof value === 'string' && orderSideValues.has(value)
const isOrderType = (value: unknown): value is OrderType => typeof value === 'string' && orderTypeValues.has(value)
const isTimeInForce = (value: unknown): value is TimeInForce =>
  typeof value === 'string' && timeInForceValues.has(value)
const isIntentState = (value: unknown): value is IntentState =>
  typeof value === 'string' && intentStateValues.has(value)
const isTerminalOutcome = (value: unknown): value is TerminalOutcome =>
  typeof value === 'string' && terminalOutcomeValues.has(value)
const isMutationOperation = (value: unknown): value is MutationOperation =>
  typeof value === 'string' && mutationOperationValues.has(value)
const isMutationEventType = (value: unknown): value is MutationEventType =>
  typeof value === 'string' && mutationEventTypeValues.has(value)

const tryDecodeIntentRow = (row: Record<string, unknown>): IntentProjectionRow | null => {
  if (Object.keys(row).length !== 16) return null
  const intentId = row['intent_id']
  const clientOrderId = row['client_order_id']
  const symbol = row['symbol']
  const side = row['side']
  const orderType = row['order_type']
  const timeInForce = row['time_in_force']
  const quantityAtoms = row['quantity_atoms']
  const notionalLimitMicros = row['notional_limit_micros']
  const state = row['state']
  const terminalOutcome = row['terminal_outcome']
  const brokerOrderId = row['broker_order_id']
  const mutationOperation = row['mutation_operation']
  const mutationEventType = row['mutation_event_type']
  const mutationOccurredAt = row['mutation_occurred_at']
  const submitRequestHash = row['submit_request_hash']
  const submitRequestBody = row['submit_request_body']

  if (
    !isSha256(intentId) ||
    !isStrictNonEmptyString(clientOrderId) ||
    typeof symbol !== 'string' ||
    !isOrderSide(side) ||
    !isOrderType(orderType) ||
    !isTimeInForce(timeInForce) ||
    typeof quantityAtoms !== 'string' ||
    typeof notionalLimitMicros !== 'string' ||
    !isIntentState(state) ||
    (terminalOutcome !== null && !isTerminalOutcome(terminalOutcome)) ||
    (brokerOrderId !== null && !isStrictNonEmptyString(brokerOrderId)) ||
    (mutationOperation !== null && !isMutationOperation(mutationOperation)) ||
    (mutationEventType !== null && !isMutationEventType(mutationEventType)) ||
    (mutationOccurredAt !== null && !isUtcInstant(mutationOccurredAt)) ||
    (submitRequestHash !== null && !isSha256(submitRequestHash))
  )
    return null

  return {
    intent_id: intentId,
    client_order_id: clientOrderId,
    symbol,
    side,
    order_type: orderType,
    time_in_force: timeInForce,
    quantity_atoms: quantityAtoms,
    notional_limit_micros: notionalLimitMicros,
    state,
    terminal_outcome: terminalOutcome,
    broker_order_id: brokerOrderId,
    mutation_operation: mutationOperation,
    mutation_event_type: mutationEventType,
    mutation_occurred_at: mutationOccurredAt,
    submit_request_hash: submitRequestHash,
    submit_request_body: submitRequestBody,
  }
}

const reshapeFlatAccountingHistoryRow = (row: Record<string, unknown>): Record<string, unknown> => {
  const fill: Record<string, unknown> = {
    schemaVersion: row['fill_schema_version'],
    accountId: row['fill_account_id'],
    fillId: row['fill_id'],
    brokerOrderId: row['fill_broker_order_id'],
    clientOrderId: row['fill_client_order_id'],
    ...(row['fill_intent_id'] === null ? {} : { intentId: row['fill_intent_id'] }),
    symbol: row['fill_symbol'],
    side: row['fill_side'],
    quantityAtoms: row['fill_quantity_atoms'],
    priceAtoms: row['fill_price_atoms'],
    feeMicros: row['fill_fee_micros'],
    occurredAt: row['event_occurred_at'],
  }
  return {
    schema_version: row['schema_version'],
    transaction_id: row['transaction_id'],
    broker_event_id: row['broker_event_id'],
    intent_id: row['intent_id'],
    account_id: row['account_id'],
    symbol: row['symbol'],
    side: row['side'],
    quantity_atoms: row['quantity_atoms'],
    price_atoms: row['price_atoms'],
    notional_micros: row['notional_micros'],
    fee_micros: row['fee_micros'],
    cost_basis_micros: row['cost_basis_micros'],
    realized_pnl_micros: row['realized_pnl_micros'],
    quantity_delta_atoms: row['quantity_delta_atoms'],
    cost_basis_delta_micros: row['cost_basis_delta_micros'],
    cash_delta_micros: row['cash_delta_micros'],
    ledger_plan_hash: row['ledger_plan_hash'],
    content_hash: row['content_hash'],
    occurred_at: row['occurred_at'],
    fill,
    fill_source_timestamp: row['fill_source_timestamp'],
    event_observed_at: row['event_observed_at'],
    prior_quantity_atoms: row['prior_quantity_atoms'],
    prior_cost_micros: row['prior_cost_micros'],
  }
}

const readAccountingHistoryBase = (sql: PgClient.PgClient, accountId: string) =>
  Effect.gen(function* () {
    const rawRows = yield* sql<Record<string, unknown>>`
      WITH inventory_debits AS MATERIALIZED (
        SELECT account_id, symbol, effective_at,
          sum(quantity_atoms) AS quantity_atoms,
          sum(cost_basis_micros) AS cost_basis_micros
        FROM broker_inventory_debits
        WHERE account_id = ${accountId} AND posted
        GROUP BY account_id, symbol, effective_at
      ), debit_prefix AS MATERIALIZED (
        SELECT symbol, effective_at,
          sum(quantity_atoms) OVER (PARTITION BY symbol ORDER BY effective_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_qty,
          sum(cost_basis_micros) OVER (PARTITION BY symbol ORDER BY effective_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_cost
        FROM inventory_debits
      ), debit_symbols AS MATERIALIZED (
        SELECT DISTINCT symbol FROM debit_prefix
      ), ranked AS (
        SELECT
          transaction.schema_version, transaction.transaction_id, transaction.broker_event_id,
          transaction.intent_id, transaction.account_id, transaction.symbol, transaction.side,
          transaction.quantity_atoms::text AS quantity_atoms,
          transaction.price_atoms::text AS price_atoms,
          transaction.notional_micros::text AS notional_micros,
          transaction.fee_micros::text AS fee_micros,
          transaction.cost_basis_micros::text AS cost_basis_micros,
          transaction.realized_pnl_micros::text AS realized_pnl_micros,
          transaction.quantity_delta_atoms::text AS quantity_delta_atoms,
          transaction.cost_basis_delta_micros::text AS cost_basis_delta_micros,
          transaction.cash_delta_micros::text AS cash_delta_micros,
          transaction.ledger_plan_hash, transaction.content_hash, transaction.occurred_at,
          historical_fill.schema_version AS fill_schema_version,
          historical_fill.account_id AS fill_account_id,
          historical_fill.fill_id,
          historical_fill.source_timestamp AS fill_source_timestamp,
          to_char(event.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS event_observed_at,
          historical_fill.broker_order_id AS fill_broker_order_id,
          historical_fill.client_order_id AS fill_client_order_id,
          historical_fill.intent_id AS fill_intent_id,
          historical_fill.symbol AS fill_symbol,
          historical_fill.side AS fill_side,
          historical_fill.quantity_atoms::text AS fill_quantity_atoms,
          historical_fill.price_atoms::text AS fill_price_atoms,
          historical_fill.fee_micros::text AS fill_fee_micros,
          to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS event_occurred_at,
          (COALESCE(sum(transaction.quantity_delta_atoms) OVER (
            PARTITION BY transaction.account_id, transaction.symbol
            ORDER BY historical_fill.source_timestamp COLLATE "C", historical_fill.fill_id COLLATE "C"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) - COALESCE(debits.cum_qty, 0))::text AS prior_quantity_atoms,
          (COALESCE(sum(transaction.cost_basis_delta_micros) OVER (
            PARTITION BY transaction.account_id, transaction.symbol
            ORDER BY historical_fill.source_timestamp COLLATE "C", historical_fill.fill_id COLLATE "C"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) - COALESCE(debits.cum_cost, 0))::text AS prior_cost_micros
        FROM accounting_transactions AS transaction
        JOIN fills AS historical_fill ON historical_fill.event_id = transaction.broker_event_id
        JOIN broker_events AS event ON event.event_id = transaction.broker_event_id
        LEFT JOIN LATERAL (
          SELECT dp.cum_qty, dp.cum_cost
          FROM debit_prefix dp
          WHERE transaction.symbol IN (SELECT symbol FROM debit_symbols)
            AND dp.symbol = transaction.symbol AND dp.effective_at <= transaction.occurred_at
          ORDER BY dp.effective_at DESC
          LIMIT 1
        ) AS debits ON true
        WHERE transaction.account_id = ${accountId}
      )
      SELECT * FROM ranked ORDER BY occurred_at, transaction_id COLLATE "C"
    `
    if (rawRows.length === 0) return [] as readonly DecodedAccountingHistoryFlatRow[]

    const entries: DecodedAccountingHistoryFlatRow[] = []
    for (const rawRow of rawRows) {
      const parsed = tryDecodeAccountingHistoryFlatRow(rawRow)
      if (parsed === null) {
        const decoded = yield* decodeAccountingHistoryRows(rawRows.map(reshapeFlatAccountingHistoryRow))
        return decoded.map((row) => ({
          transaction: accountingTransactionFromRow(row),
          fill: row.fill,
          sourceTimestamp: row.fill_source_timestamp,
          availableAt: row.event_observed_at,
          prior: { quantityAtoms: row.prior_quantity_atoms, costMicros: row.prior_cost_micros },
        })) as readonly DecodedAccountingHistoryFlatRow[]
      }
      entries.push(parsed)
    }
    return entries as readonly DecodedAccountingHistoryFlatRow[]
  })

export const readAccountingHistory = (
  sql: PgClient.PgClient,
  accountId: string,
  observedFills: readonly Fill[],
  verify: AccountingHistoryVerifier,
) =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const baseRows = yield* readAccountingHistoryBase(sql, accountId)
      const observed = new Map(observedFills.map((fill) => [fill.fillId, fill]))
      return yield* fromDecision(
        'reconcile',
        verify(
          baseRows.map((row) => ({
            transaction: row.transaction,
            fill: observed.get(row.fill.fillId) ?? row.fill,
            prior: row.prior,
          })),
        ),
      )
    }),
  )

const observedFillMatchesCached = (observedFill: Fill, cachedFill: Fill): boolean => {
  if (observedFill === cachedFill) return true
  if (
    observedFill.schemaVersion !== cachedFill.schemaVersion ||
    observedFill.accountId !== cachedFill.accountId ||
    observedFill.fillId !== cachedFill.fillId ||
    observedFill.brokerOrderId !== cachedFill.brokerOrderId ||
    observedFill.clientOrderId !== cachedFill.clientOrderId ||
    observedFill.intentId !== cachedFill.intentId ||
    observedFill.symbol !== cachedFill.symbol ||
    observedFill.side !== cachedFill.side ||
    observedFill.quantityAtoms !== cachedFill.quantityAtoms ||
    observedFill.priceAtoms !== cachedFill.priceAtoms ||
    observedFill.feeMicros !== cachedFill.feeMicros ||
    observedFill.occurredAt !== cachedFill.occurredAt
  ) {
    return false
  }
  const cachedHasIntentId = Object.hasOwn(cachedFill, 'intentId')
  if (Object.hasOwn(observedFill, 'intentId') !== cachedHasIntentId) return false
  const expectedKeys = cachedHasIntentId ? 12 : 11
  let keyCount = 0
  for (const key in observedFill) {
    if (Object.hasOwn(observedFill, key)) keyCount += 1
  }
  return keyCount === expectedKeys
}

const deepFreezePlain = <A>(value: A): A => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) deepFreezePlain(value[index])
    } else {
      for (const entry of Object.values(value as Record<string, unknown>)) deepFreezePlain(entry)
    }
    Object.freeze(value)
  }
  return value
}

const emptyFrozenFees = Object.freeze([] as readonly import('../../broker/alpaca/model').FeeActivity[])
const emptyFrozenAccruals = Object.freeze([] as readonly import('../../accounting/fee-accrual').FeeAccrual[])
const emptyFrozenSettlements = Object.freeze(
  [] as readonly import('../../accounting/cash-settlement').CashSettlementData[],
)

const sameReferenceElements = <A>(left: readonly A[], right: readonly A[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export interface PreparedAccountingPhase {
  readonly expectedPlans: readonly LedgerPlan[]
  readonly phaseWithoutLedger: Omit<AccountingReadPhase, 'ledgerExact' | 'previousDiscrepancies'>
}

export const makeAccountingPhaseReader = (
  sql: PgClient.PgClient,
  journal: JournalService,
  config: Pick<RuntimeConfig, 'tigerBeetle'>,
  getAccountCache: (accountId: string) => AccountReconciliationCache,
) => {
  const verifyAccountingHistory = makeAccountingHistoryVerifier(config.tigerBeetle.ledger)
  const verifyAccountingReceipts = makeAccountingReceiptVerifier(config)
  const verifiedIntentRowCache = createBoundedLruMap<
    string,
    { readonly row: IntentProjectionRow; readonly expectation: IntentExpectation }
  >(MAX_ROW_CACHE_ENTRIES)
  const transactionsCache = createBoundedLruMap<
    string,
    {
      readonly prepared: readonly import('../../accounting/model').PreparedAccounting[]
      readonly transactions: readonly import('../../accounting/schema').AccountingTransaction[]
    }
  >(MAX_ACCOUNT_CACHE_ENTRIES)
  const combinedIntentsCache = createBoundedLruMap<
    string,
    {
      readonly projected: readonly IntentExpectation[]
      readonly children: readonly IntentExpectation[]
      readonly combined: readonly IntentExpectation[]
    }
  >(MAX_ACCOUNT_CACHE_ENTRIES)
  const frozenFeesCache = createBoundedLruMap<
    string,
    {
      readonly key: string
      readonly sourceRefs: readonly import('../../broker/alpaca/model').FeeActivity[]
      readonly frozen: readonly import('../../broker/alpaca/model').FeeActivity[]
    }
  >(MAX_ACCOUNT_CACHE_ENTRIES)
  const frozenAccrualsCache = createBoundedLruMap<
    string,
    {
      readonly key: string
      readonly sourceRefs: readonly import('../../accounting/fee-accrual').FeeAccrual[]
      readonly frozen: readonly import('../../accounting/fee-accrual').FeeAccrual[]
    }
  >(MAX_ACCOUNT_CACHE_ENTRIES)
  const frozenSettlementsCache = createBoundedLruMap<
    string,
    {
      readonly key: string
      readonly sourceRefs: readonly import('../../accounting/cash-settlement').CashSettlementData[]
      readonly frozen: readonly import('../../accounting/cash-settlement').CashSettlementData[]
    }
  >(MAX_ACCOUNT_CACHE_ENTRIES)

  const projectIntentsMemoized = (rows: readonly IntentProjectionRow[]) =>
    Effect.gen(function* () {
      const results: (IntentExpectation | undefined)[] = Array.from({ length: rows.length })
      const missingIndices: number[] = []
      const missingRows: IntentProjectionRow[] = []

      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!
        const cached = verifiedIntentRowCache.get(row.intent_id)
        if (cached !== undefined && valuesDeepEqual(row, cached.row)) {
          results[i] = cached.expectation
        } else {
          missingIndices.push(i)
          missingRows.push(row)
        }
      }

      if (missingRows.length > 0) {
        const projected = yield* fromDecision('reconcile', projectIntentExpectations(missingRows))
        for (let j = 0; j < missingIndices.length; j += 1) {
          const idx = missingIndices[j]!
          const row = missingRows[j]!
          const expectation = Object.freeze(projected.intents[j]!)
          results[idx] = expectation
          verifiedIntentRowCache.set(row.intent_id, { row, expectation })
        }
      }

      const intents = results as IntentExpectation[]
      let unknownMutationCount = 0
      for (const intent of intents) {
        if (intent.unknownSince !== undefined) unknownMutationCount += 1
      }
      return { intents: Object.freeze(intents), unknownMutationCount }
    })

  const readPhase = (
    snapshot: BrokerSnapshot,
    feeAccounting: BrokerFeeAccounting,
    cashSettlements: CashSettlementAccounting,
    fingerprints: ReconciliationTableFingerprints,
    be30CommandsFp = '',
  ): Effect.Effect<PreparedAccountingPhase, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const accountId = snapshot.account.accountId
        const cache = getAccountCache(accountId)
        const accruals = feeAccounting.accruals

        const intentsKey = `${fingerprints.intentsFp}|${fingerprints.mutationsFp}`
        let projectedIntents: readonly IntentExpectation[]
        let unknownMutationCount: number
        if (cache.intents !== undefined && cache.intents.key === intentsKey) {
          projectedIntents = cache.intents.intents
          unknownMutationCount = cache.intents.unknownMutationCount
        } else {
          const rawIntentRows = yield* sql<Record<string, unknown>>`
            WITH events AS (
              SELECT m.intent_id,
                (array_agg(m.operation ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC))[1] AS operation,
                (array_agg(m.event_type ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC))[1] AS event_type,
                (array_agg(m.occurred_at ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC))[1] AS occurred_at,
                (array_agg(m.broker_order_id ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC) FILTER (WHERE m.broker_order_id IS NOT NULL))[1] AS broker_order_id,
                (array_agg(m.request_hash ORDER BY m.sequence DESC) FILTER (WHERE m.operation = 'SUBMIT'))[1] AS request_hash,
                (array_agg(m.request_body ORDER BY m.sequence DESC) FILTER (WHERE m.event_type = 'SUBMIT_STARTED'))[1] AS request_body
              FROM mutation_events m
              WHERE m.intent_id IN (SELECT intent_id FROM intents WHERE account_id = ${accountId})
              GROUP BY m.intent_id
            )
            SELECT
              intent.intent_id,
              intent.client_order_id,
              intent.symbol,
              intent.side,
              intent.order_type,
              intent.time_in_force,
              intent.quantity_atoms::text AS quantity_atoms,
              intent.notional_limit_micros::text AS notional_limit_micros,
              intent.state,
              intent.terminal_outcome,
              events.broker_order_id,
              events.operation AS mutation_operation,
              events.event_type AS mutation_event_type,
              to_char(events.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS mutation_occurred_at,
              events.request_hash AS submit_request_hash,
              events.request_body AS submit_request_body
            FROM intents AS intent
            LEFT JOIN events ON events.intent_id = intent.intent_id
            WHERE intent.account_id = ${accountId}
            ORDER BY intent.client_order_id COLLATE "C"
          `
          let intentRows: IntentProjectionRow[] | null = []
          for (const rawRow of rawIntentRows) {
            const parsed = tryDecodeIntentRow(rawRow)
            if (parsed === null) {
              intentRows = null
              break
            }
            intentRows.push(parsed)
          }
          const decodedIntents = intentRows ?? (yield* decodeIntents(rawIntentRows))
          const projected = yield* projectIntentsMemoized(decodedIntents)
          projectedIntents = projected.intents
          unknownMutationCount = projected.unknownMutationCount
          cache.intents = {
            key: intentsKey,
            intents: projectedIntents,
            unknownMutationCount,
          }
        }

        const childrenKey = `${fingerprints.childrenFp}|${fingerprints.intentsFp}|${be30CommandsFp}`
        let childExpectations: readonly IntentExpectation[]
        if (cache.children !== undefined && cache.children.key === childrenKey && !cache.children.hasNonUniform) {
          childExpectations = cache.children.expectations
        } else {
          const rawChildren = yield* sql<Record<string, unknown>>`
            WITH child_orders AS (
              SELECT o.event_id, o.intent_id, o.broker_order_id, o.client_order_id, o.parent_broker_order_id,
                o.symbol, o.quantity_atoms, o.order_type
              FROM orders o
              WHERE o.account_id = ${accountId} AND o.parent_broker_order_id IS NOT NULL AND o.intent_id IS NOT NULL
            ), grouped AS (
              SELECT broker_order_id,
                min(intent_id) AS intent_id,
                min(client_order_id) AS client_order_id,
                min(parent_broker_order_id) AS parent_broker_order_id,
                min(symbol) AS symbol,
                min(quantity_atoms) AS quantity_atoms,
                min(order_type) AS order_type,
                (
                  min(intent_id) IS NOT DISTINCT FROM max(intent_id)
                  AND min(client_order_id) IS NOT DISTINCT FROM max(client_order_id)
                  AND min(parent_broker_order_id) IS NOT DISTINCT FROM max(parent_broker_order_id)
                  AND min(symbol) IS NOT DISTINCT FROM max(symbol)
                  AND min(quantity_atoms) IS NOT DISTINCT FROM max(quantity_atoms)
                  AND min(order_type) IS NOT DISTINCT FROM max(order_type)
                  AND (count(quantity_atoms) = 0 OR count(quantity_atoms) = count(*))
                ) AS uniform
              FROM child_orders
              GROUP BY broker_order_id
            ), resolved AS (
              SELECT intent_id, broker_order_id, client_order_id, parent_broker_order_id, symbol,
                quantity_atoms::text AS quantity_atoms, order_type, true AS is_uniform
              FROM grouped
              WHERE uniform
              UNION ALL
              (SELECT DISTINCT ON (o.broker_order_id)
                o.intent_id, o.broker_order_id, o.client_order_id, o.parent_broker_order_id, o.symbol,
                o.quantity_atoms::text AS quantity_atoms, o.order_type, false AS is_uniform
               FROM child_orders o
               JOIN grouped g ON g.broker_order_id = o.broker_order_id AND NOT g.uniform
               JOIN broker_events e ON e.event_id = o.event_id
               ORDER BY o.broker_order_id, e.source_sequence DESC)
            )
            SELECT r.intent_id, r.broker_order_id, r.client_order_id, r.parent_broker_order_id,
              r.symbol, r.quantity_atoms, r.order_type,
              CASE WHEN ratchet.intent_id IS NOT NULL THEN i.protection || jsonb_build_object(
                'stopPriceMicros',ratchet.command->>'stopPriceMicros',
                'stopLimitPriceMicros',ratchet.command->>'stopLimitPriceMicros')
              ELSE i.protection END AS protection, r.is_uniform
            FROM resolved r
            JOIN intents i ON i.intent_id = r.intent_id
            LEFT JOIN jev_be30_commands ratchet ON ratchet.intent_id=r.intent_id AND ratchet.account_id=i.account_id
              AND r.order_type='STOP_LIMIT' AND ratchet.command->>'replacementClientOrderId'=r.client_order_id
              AND ratchet.command->>'parentBrokerOrderId'=r.parent_broker_order_id
            ORDER BY r.broker_order_id
          `
          let hasNonUniform = false
          const strippedChildren = rawChildren.map((row) => {
            if (row['is_uniform'] !== true) hasNonUniform = true
            const { is_uniform: _uniform, ...rest } = row
            return rest
          })
          const children = yield* Schema.decodeUnknownEffect(
            Schema.Array(ProtectionChildRow),
            strictParseOptions,
          )(strippedChildren)
          const builtChildren = yield* Effect.forEach(children, (child) =>
            Effect.gen(function* () {
              const terms = child.protection
              if (isStopProtection(terms))
                return yield* storeError(
                  'reconcile',
                  'invariant',
                  'a standalone stop cannot own broker-generated children',
                )
              return Object.freeze({
                intentId: child.intent_id,
                clientOrderId: child.client_order_id,
                brokerOrderId: child.broker_order_id,
                parentBrokerOrderId: child.parent_broker_order_id,
                symbol: child.symbol,
                side: isEquityShortProtection(terms) ? OrderSide.Buy : OrderSide.Sell,
                orderType: child.order_type,
                submittedOrderType: child.order_type,
                timeInForce: TimeInForce.Day,
                quantityAtoms: child.quantity_atoms,
                submittedQuantityAtoms: child.quantity_atoms,
                submittedLimitPriceMicros:
                  child.order_type === OrderType.StopLimit ? terms.stopLimitPriceMicros : terms.profitLimitPriceMicros,
                ...(child.order_type === OrderType.StopLimit
                  ? { submittedStopPriceMicros: terms.stopPriceMicros }
                  : {}),
                state: IntentState.Acknowledged,
                expectsBrokerOrder: true,
              })
            }),
          )
          childExpectations = Object.freeze(builtChildren)
          if (!hasNonUniform) {
            cache.children = {
              key: childrenKey,
              hasNonUniform: false,
              expectations: childExpectations,
            }
          } else {
            cache.children = undefined
          }
        }
        let intents: readonly IntentExpectation[]
        const cachedCombinedIntents = combinedIntentsCache.get(accountId)
        if (
          cachedCombinedIntents !== undefined &&
          cachedCombinedIntents.projected === projectedIntents &&
          cachedCombinedIntents.children === childExpectations
        ) {
          intents = cachedCombinedIntents.combined
        } else {
          intents = Object.freeze([...projectedIntents, ...childExpectations])
          combinedIntentsCache.set(accountId, {
            projected: projectedIntents,
            children: childExpectations,
            combined: intents,
          })
        }

        const historyKey = `${fingerprints.txFp}|${fingerprints.fillsFp}|${fingerprints.fillEventsFp}|${fingerprints.feesFp}|${fingerprints.accrualsFp}|${fingerprints.matchesFp}`
        const { prepared, reentryFills } = yield* Effect.gen(function* () {
          const cachedHistory = cache.accountingHistory
          if (cachedHistory !== undefined && cachedHistory.key === historyKey) {
            let observedMatchesCached = true
            for (let index = 0; index < snapshot.fills.length; index += 1) {
              const observedFill = snapshot.fills[index]!
              const cachedFill = cachedHistory.fillsByFillId.get(observedFill.fillId)
              if (cachedFill !== undefined && !observedFillMatchesCached(observedFill, cachedFill)) {
                observedMatchesCached = false
                break
              }
            }
            if (observedMatchesCached) return cachedHistory
          }

          const observed = new Map<string, Fill>()
          for (const fill of snapshot.fills) observed.set(fill.fillId, fill)
          const baseRows =
            cachedHistory?.key === historyKey
              ? cachedHistory.baseRows
              : yield* readAccountingHistoryBase(sql, accountId)
          let allObservedMatched = true
          const historyInputs = baseRows.map((row) => {
            const observedFill = observed.get(row.fill.fillId)
            if (observedFill !== undefined && !fillsEqual(observedFill, row.fill)) {
              allObservedMatched = false
            }
            return {
              transaction: row.transaction,
              fill: observedFill ?? row.fill,
              prior: row.prior,
            }
          })
          const verified = yield* fromDecision('reconcile', verifyAccountingHistory(historyInputs))
          // Accounting hashes bind the millisecond fill. Only the decision projection uses the broker's full clock.
          const reentryFills = projectSessionFills(baseRows)
          if (allObservedMatched) {
            const fillsByFillId = new Map<string, Fill>()
            for (const row of baseRows) {
              Object.freeze(row.fill)
              fillsByFillId.set(row.fill.fillId, row.fill)
            }
            const frozenPrepared = Object.freeze([...verified])
            transactionsCache.set(accountId, {
              prepared: frozenPrepared,
              transactions: Object.freeze(frozenPrepared.map(({ transaction }) => transaction)),
            })
            cache.accountingHistory = {
              key: historyKey,
              baseRows,
              reentryFills,
              fillsByFillId,
              prepared: frozenPrepared,
            }
            return cache.accountingHistory
          }
          return { prepared: verified, reentryFills }
        }).pipe(withObservedStage('bayn.reconciliation.accounting-history'))

        const cachedTransactions = transactionsCache.get(accountId)
        const transactions =
          cachedTransactions !== undefined && cachedTransactions.prepared === prepared
            ? cachedTransactions.transactions
            : Object.freeze(prepared.map(({ transaction }) => transaction))

        const receiptsKey = `${fingerprints.receiptsFp}|${fingerprints.txFp}`
        const receipts = yield* Effect.gen(function* () {
          if (cache.receipts !== undefined && cache.receipts.key === receiptsKey) {
            return cache.receipts.receipts
          }
          const rawReceiptRows = yield* sql<Record<string, unknown>>`
            SELECT
              r.schema_version, r.receipt_id, r.intent_id, r.broker_event_id,
              r.tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
              r.tigerbeetle_ledger::integer AS tigerbeetle_ledger,
              r.account_ids::text[] AS account_ids,
              r.transfer_ids::text[] AS transfer_ids,
              r.debit_micros::text AS debit_micros, r.credit_micros::text AS credit_micros,
              r.content_hash, r.recorded_at
            FROM accounting_receipts r
            JOIN accounting_transactions t ON t.broker_event_id = r.broker_event_id
            WHERE t.account_id = ${accountId}
            ORDER BY r.broker_event_id COLLATE "C"
          `
          let fastReceipts: AccountingReceipt[] | null = []
          for (const rawRow of rawReceiptRows) {
            const parsed = tryDecodeAccountingReceiptRow(rawRow)
            if (parsed === null) {
              fastReceipts = null
              break
            }
            Object.freeze(parsed.accountIds)
            Object.freeze(parsed.transferIds)
            fastReceipts.push(Object.freeze(parsed))
          }
          let decodedReceipts: readonly AccountingReceipt[]
          if (fastReceipts !== null) {
            decodedReceipts = Object.freeze(fastReceipts)
          } else {
            const receiptRows = yield* decodeReceipts(rawReceiptRows)
            const fallbackReceipts = yield* Effect.forEach(receiptRows, (row) =>
              decodeAccountingReceipt(accountingReceiptFromRow(row)),
            )
            decodedReceipts = Object.freeze(fallbackReceipts)
          }
          cache.receipts = { key: receiptsKey, receipts: decodedReceipts }
          return decodedReceipts
        }).pipe(withObservedStage('bayn.reconciliation.accounting-receipt-read', { dependency: 'postgresql' }))

        const { exactReceipts, plans } = yield* Effect.suspend(() => {
          const cachedVerification = cache.receiptVerification
          if (
            cachedVerification !== undefined &&
            cachedVerification.receipts === receipts &&
            cachedVerification.prepared === prepared
          ) {
            return Effect.succeed({
              exactReceipts: cachedVerification.exactReceipts,
              plans: cachedVerification.plans,
            })
          }
          return fromDecision('reconcile', verifyAccountingReceipts(prepared, receipts)).pipe(
            Effect.tap((verified) =>
              Effect.sync(() => {
                cache.receiptVerification = {
                  receipts,
                  prepared,
                  exactReceipts: verified.exactReceipts,
                  plans: Object.freeze([...verified.plans]),
                }
              }),
            ),
          )
        }).pipe(withObservedStage('bayn.reconciliation.accounting-receipt-verify'))

        const expectedPlans: readonly LedgerPlan[] = [
          ...plans,
          ...cashSettlements.plans,
          ...feeAccounting.plans,
          ...accruals.map((accrual) => accrual.plan),
        ]
        let frozenFees: readonly import('../../broker/alpaca/model').FeeActivity[]
        if (feeAccounting.fees.length === 0) {
          frozenFees = emptyFrozenFees
        } else {
          const cachedFees = frozenFeesCache.get(accountId)
          if (
            cachedFees !== undefined &&
            cachedFees.key === fingerprints.feesFp &&
            sameReferenceElements(feeAccounting.fees, cachedFees.sourceRefs)
          ) {
            frozenFees = cachedFees.frozen
          } else {
            frozenFees = deepFreezePlain(structuredClone(feeAccounting.fees))
            frozenFeesCache.set(accountId, {
              key: fingerprints.feesFp,
              sourceRefs: [...feeAccounting.fees],
              frozen: frozenFees,
            })
          }
        }

        let frozenAccruals: readonly import('../../accounting/fee-accrual').FeeAccrual[]
        if (accruals.length === 0) {
          frozenAccruals = emptyFrozenAccruals
        } else {
          const accrualData = accruals.map((accrual) => accrual.data)
          const cachedAccruals = frozenAccrualsCache.get(accountId)
          if (
            cachedAccruals !== undefined &&
            cachedAccruals.key === fingerprints.accrualsFp &&
            sameReferenceElements(accrualData, cachedAccruals.sourceRefs)
          ) {
            frozenAccruals = cachedAccruals.frozen
          } else {
            frozenAccruals = deepFreezePlain(structuredClone(accrualData))
            frozenAccrualsCache.set(accountId, {
              key: fingerprints.accrualsFp,
              sourceRefs: accrualData,
              frozen: frozenAccruals,
            })
          }
        }

        let frozenSettlements: readonly import('../../accounting/cash-settlement').CashSettlementData[]
        if (cashSettlements.settlements.length === 0) {
          frozenSettlements = emptyFrozenSettlements
        } else {
          const cachedSettlements = frozenSettlementsCache.get(accountId)
          if (
            cachedSettlements !== undefined &&
            cachedSettlements.key === fingerprints.settlementsFp &&
            sameReferenceElements(cashSettlements.settlements, cachedSettlements.sourceRefs)
          ) {
            frozenSettlements = cachedSettlements.frozen
          } else {
            frozenSettlements = deepFreezePlain(structuredClone(cashSettlements.settlements))
            frozenSettlementsCache.set(accountId, {
              key: fingerprints.settlementsFp,
              sourceRefs: [...cashSettlements.settlements],
              frozen: frozenSettlements,
            })
          }
        }

        return {
          expectedPlans,
          phaseWithoutLedger: {
            intents,
            unknownMutationCount,
            reentryFills,
            transactions,
            receipts,
            exactReceipts,
            fees: frozenFees,
            accruals: frozenAccruals,
            cashReportingOffsetMicros: cashAccrualReportingOffsetMicros(accruals),
            cashSettlements: {
              ...cashSettlements,
              settlements: frozenSettlements,
            },
            brokerFeeCashDeltaMicros: (
              BigInt(feeAccounting.cashDeltaMicros) -
              accruals.reduce((sum, accrual) => sum + BigInt(accrual.cashDebitMicros ?? '0'), 0n)
            ).toString(),
          },
        }
      }),
    )

  const verifyLedger = (
    accountId: string,
    expectedPlans: readonly LedgerPlan[],
  ): Effect.Effect<boolean, ReconciliationStoreError> =>
    journal.verifyAccount(accountId, expectedPlans).pipe(
      withObservedStage('bayn.reconciliation.accounting-ledger-verify', { dependency: 'tigerbeetle' }),
      Effect.mapError((cause) =>
        storeError('reconcile', 'ledger', 'TigerBeetle account verification failed during reconciliation', cause),
      ),
    )

  const readPreviousDiscrepancies = (
    accountId: string,
  ): Effect.Effect<readonly Discrepancy[], ReconciliationStoreError> =>
    runStore(
      'reconcile',
      sql`
        SELECT discrepancies
        FROM reconciliations
        WHERE account_id = ${accountId}
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC
        LIMIT 1
      `.pipe(
        Effect.flatMap(decodePreviousReconciliation),
        Effect.map(([previous]) => previous?.discrepancies ?? []),
      ),
    )

  const assembleAccountingPhase = (
    prepared: PreparedAccountingPhase,
    ledgerExact: boolean,
    previousDiscrepancies: readonly Discrepancy[],
  ): AccountingReadPhase => ({
    ...prepared.phaseWithoutLedger,
    ledgerExact,
    previousDiscrepancies,
  })

  return {
    readPhase,
    verifyLedger,
    readPreviousDiscrepancies,
    assembleAccountingPhase,
  }
}

export interface DeferredFillLedgerScope {
  readonly transaction: unknown
  readonly accountId: string
  readonly defer: (items: readonly PreparedAccounting[]) => void
}

export const CurrentDeferredFillLedgerPost = Context.Reference<DeferredFillLedgerScope | undefined>(
  '@proompteng/bayn/db/reconciliation/accounting-phase/CurrentDeferredFillLedgerPost',
  { defaultValue: () => undefined },
)

export const recordAccountingReceiptsInTransaction = <E>(
  sql: PgClient.PgClient,
  tigerBeetle: Pick<RuntimeConfig['tigerBeetle'], 'clusterId' | 'ledger'>,
  preparedItems: readonly PreparedAccounting[],
  liftDecision: <A>(decision: Result.Result<A, ExecutionStoreDecisionFailure>) => Effect.Effect<A, E>,
) =>
  preparedItems.length === 0
    ? Effect.succeed<readonly AccountingReceipt[]>([])
    : Effect.gen(function* () {
        const plannedItems = yield* Effect.forEach(preparedItems, (prepared) =>
          liftDecision(planAccountingReceipt(prepared, tigerBeetle.clusterId.toString(), tigerBeetle.ledger)),
        )
        const recordedAt = yield* currentUtcInstant
        const candidates = yield* Effect.forEach(plannedItems, (planned) => decodeReceipt({ ...planned, recordedAt }))
        const uniqueCandidates: AccountingReceipt[] = []
        const seenBrokerEventIds = new Set<string>()
        for (const candidate of candidates) {
          if (seenBrokerEventIds.has(candidate.brokerEventId)) continue
          seenBrokerEventIds.add(candidate.brokerEventId)
          uniqueCandidates.push(candidate)
        }

        const insertPayload = uniqueCandidates.map((candidate) => ({
          receipt_id: candidate.receiptId,
          schema_version: candidate.schemaVersion,
          intent_id: candidate.intentId ?? null,
          broker_event_id: candidate.brokerEventId,
          tigerbeetle_cluster_id: candidate.tigerBeetleClusterId,
          tigerbeetle_ledger: candidate.tigerBeetleLedger,
          account_ids: [...candidate.accountIds],
          transfer_ids: [...candidate.transferIds],
          debit_micros: candidate.debitMicros,
          credit_micros: candidate.creditMicros,
          content_hash: candidate.contentHash,
          recorded_at: candidate.recordedAt,
        }))

        const inserted = yield* sql<Record<string, unknown>>`
          INSERT INTO accounting_receipts (
            receipt_id, schema_version, intent_id, broker_event_id, tigerbeetle_cluster_id, tigerbeetle_ledger,
            account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
          )
          SELECT
            r.receipt_id,
            r.schema_version,
            r.intent_id,
            r.broker_event_id,
            r.tigerbeetle_cluster_id::numeric,
            r.tigerbeetle_ledger,
            r.account_ids::numeric[],
            r.transfer_ids::numeric[],
            r.debit_micros::numeric,
            r.credit_micros::numeric,
            r.content_hash,
            r.recorded_at::timestamptz
          FROM jsonb_to_recordset(${JSON.stringify(insertPayload)}::jsonb) AS r(
            receipt_id text,
            schema_version text,
            intent_id text,
            broker_event_id text,
            tigerbeetle_cluster_id text,
            tigerbeetle_ledger bigint,
            account_ids text[],
            transfer_ids text[],
            debit_micros text,
            credit_micros text,
            content_hash text,
            recorded_at text
          )
          ON CONFLICT (broker_event_id) DO NOTHING
          RETURNING
            schema_version, receipt_id, intent_id, broker_event_id,
            tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
            tigerbeetle_ledger::integer AS tigerbeetle_ledger,
            ARRAY(
              SELECT item.value::text FROM unnest(account_ids) AS item(value) ORDER BY item.value
            ) AS account_ids,
            ARRAY(
              SELECT item.value::text FROM unnest(transfer_ids) AS item(value) ORDER BY item.value
            ) AS transfer_ids,
            debit_micros::text AS debit_micros, credit_micros::text AS credit_micros,
            content_hash, recorded_at
        `.pipe(
          Effect.flatMap(decodeReceiptRows),
          Effect.flatMap((rows) => Effect.all(rows.map((row) => decodeReceipt(accountingReceiptFromRow(row))))),
        )

        const storedByEventId = new Map<string, AccountingReceipt>()
        for (const receipt of inserted) {
          storedByEventId.set(receipt.brokerEventId, receipt)
        }

        const missingEventIds: string[] = []
        for (const candidate of uniqueCandidates) {
          if (!storedByEventId.has(candidate.brokerEventId)) missingEventIds.push(candidate.brokerEventId)
        }
        if (missingEventIds.length > 0) {
          const existing = yield* sql<Record<string, unknown>>`
            SELECT
              schema_version, receipt_id, intent_id, broker_event_id,
              tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
              tigerbeetle_ledger::integer AS tigerbeetle_ledger,
              ARRAY(
                SELECT item.value::text FROM unnest(account_ids) AS item(value) ORDER BY item.value
              ) AS account_ids,
              ARRAY(
                SELECT item.value::text FROM unnest(transfer_ids) AS item(value) ORDER BY item.value
              ) AS transfer_ids,
              debit_micros::text AS debit_micros, credit_micros::text AS credit_micros,
              content_hash, recorded_at
            FROM accounting_receipts
            WHERE broker_event_id = ANY(${missingEventIds}::text[])
          `.pipe(
            Effect.flatMap(decodeReceiptRows),
            Effect.flatMap((rows) => Effect.all(rows.map((row) => decodeReceipt(accountingReceiptFromRow(row))))),
          )
          const grouped = new Map<string, AccountingReceipt[]>()
          for (const receipt of existing) {
            const list = grouped.get(receipt.brokerEventId)
            if (list !== undefined) list.push(receipt)
            else grouped.set(receipt.brokerEventId, [receipt])
          }
          for (const [brokerEventId, group] of grouped) {
            const decided = yield* liftDecision(decideAccountingReceipt(group))
            if (decided !== undefined) storedByEventId.set(brokerEventId, decided)
          }
        }

        const receipts: AccountingReceipt[] = []
        for (const candidate of candidates) {
          const verified = yield* liftDecision(
            decideAccountingReceiptReplay(storedByEventId.get(candidate.brokerEventId), candidate),
          )
          receipts.push(verified)
        }
        return receipts as readonly AccountingReceipt[]
      })

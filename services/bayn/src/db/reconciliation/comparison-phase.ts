import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { IntentState } from '../../execution/contracts'
import { compareOpeningCash } from '../../reconciliation/algebra'
import {
  isSha256,
  isStrictNonEmptyString,
  isUtcOrderTimestamp,
  type ReconciliationTableFingerprints,
} from '../../reconciliation/cache'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '../../schemas'
import { readOpeningCash } from '../account-baseline'
import { FeeDataJsonbPaths, jsonbNumeric, jsonbText } from '../jsonb-paths'
import { openingCashFromFingerprints } from './fingerprints'
import {
  fromDecision,
  runStore,
  type AccountReconciliationCache,
  type AccountingReadPhase,
  type BrokerSnapshot,
  type ComparisonReadPhase,
  type DurableFillDecodedRow,
  type ReconciliationStoreError,
} from './types'

const DurableFillRow = Schema.Struct({
  source_timestamp: UtcOrderTimestampSchema,
  fill_id: NonEmptyString,
  broker_order_id: NonEmptyString,
  broker_event_id: Sha256,
  transaction_id: Schema.NullOr(Sha256),
  receipt_id: Schema.NullOr(Sha256),
})

const ProjectedPositionRow = Schema.Struct({
  symbol: Schema.String,
  quantity_atoms: Schema.String,
  cost_basis_micros: Schema.String,
})

const ActiveSubmitLeaseRow = Schema.Struct({
  intent_id: Sha256,
  lease_expires_at: UtcInstant,
})

const decodeDurableFills = Schema.decodeUnknownEffect(Schema.Array(DurableFillRow), strictParseOptions)
const decodeProjectedPositions = Schema.decodeUnknownEffect(Schema.Array(ProjectedPositionRow), strictParseOptions)
const decodeActiveSubmitLeases = Schema.decodeUnknownEffect(Schema.Array(ActiveSubmitLeaseRow), strictParseOptions)

const tryDecodeDurableFillRow = (row: Record<string, unknown>): DurableFillDecodedRow | null => {
  if (Object.keys(row).length !== 6) return null
  const fillId = row['fill_id']
  const sourceTimestamp = row['source_timestamp']
  const brokerOrderId = row['broker_order_id']
  const brokerEventId = row['broker_event_id']
  const transactionId = row['transaction_id']
  const receiptId = row['receipt_id']

  if (
    !isStrictNonEmptyString(fillId) ||
    !isUtcOrderTimestamp(sourceTimestamp) ||
    !isStrictNonEmptyString(brokerOrderId) ||
    !isSha256(brokerEventId) ||
    (transactionId !== null && !isSha256(transactionId)) ||
    (receiptId !== null && !isSha256(receiptId))
  )
    return null

  return {
    fill_id: fillId,
    source_timestamp: sourceTimestamp,
    broker_order_id: brokerOrderId,
    broker_event_id: brokerEventId,
    transaction_id: transactionId,
    receipt_id: receiptId,
  }
}

export const makeComparisonPhaseReader = (
  sql: PgClient.PgClient,
  getAccountCache: (accountId: string) => AccountReconciliationCache,
) => {
  return (
    accountId: string,
    snapshot: BrokerSnapshot,
    accounting: AccountingReadPhase,
    fingerprints: ReconciliationTableFingerprints,
  ): Effect.Effect<ComparisonReadPhase, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const cache = getAccountCache(accountId)

        const durableFillsKey = `${fingerprints.fillsFp}|${fingerprints.txFp}|${fingerprints.receiptsFp}`
        let durableFillEntry = cache.durableFills
        if (durableFillEntry === undefined || durableFillEntry.key !== durableFillsKey) {
          const rawDurableFills = yield* sql<Record<string, unknown>>`
            SELECT
              fill.fill_id,
              fill.source_timestamp,
              fill.broker_order_id,
              fill.event_id AS broker_event_id,
              transaction.transaction_id,
              receipt.receipt_id
            FROM fills AS fill
            LEFT JOIN accounting_transactions AS transaction ON transaction.broker_event_id = fill.event_id
            LEFT JOIN accounting_receipts AS receipt ON receipt.broker_event_id = fill.event_id
            WHERE fill.account_id = ${accountId}
            ORDER BY fill.fill_id COLLATE "C"
          `
          let fastRows: DurableFillDecodedRow[] | null = []
          for (const rawRow of rawDurableFills) {
            const parsed = tryDecodeDurableFillRow(rawRow)
            if (parsed === null) {
              fastRows = null
              break
            }
            fastRows.push(parsed)
          }
          const rows = fastRows ?? (yield* decodeDurableFills(rawDurableFills))
          const fillExecutionTimes = new Map(rows.map((row) => [row.broker_event_id, row.source_timestamp]))
          durableFillEntry = {
            key: durableFillsKey,
            rows,
            fillExecutionTimes,
          }
          cache.durableFills = durableFillEntry
        }

        let durableFills: readonly {
          readonly fillId: string
          readonly brokerOrderId: string
          readonly accounted: boolean
        }[]
        if (
          durableFillEntry.lastExactReceipts === accounting.exactReceipts &&
          durableFillEntry.lastDurableFills !== undefined
        ) {
          durableFills = durableFillEntry.lastDurableFills
        } else {
          durableFills = Object.freeze(
            durableFillEntry.rows.map((row) => ({
              fillId: row.fill_id,
              brokerOrderId: row.broker_order_id,
              accounted:
                row.transaction_id !== null &&
                row.receipt_id !== null &&
                accounting.exactReceipts.get(row.broker_event_id) === true,
            })),
          )
          durableFillEntry.lastExactReceipts = accounting.exactReceipts
          durableFillEntry.lastDurableFills = durableFills
        }

        const positionsKey = `${fingerprints.txFp}|${fingerprints.feesFp}|${fingerprints.accrualsFp}|${fingerprints.matchesFp}`
        let projectedPositions: readonly {
          readonly symbol: string
          readonly quantityAtoms: string
          readonly costBasisMicros: string
        }[]
        if (cache.projectedPositions !== undefined && cache.projectedPositions.key === positionsKey) {
          projectedPositions = cache.projectedPositions.positions
        } else {
          const projectedPositionRows = yield* sql<Record<string, unknown>>`
            WITH fee_matches AS (
              SELECT activity_id, sum(coin_quantity_atoms) AS matched_qty
              FROM broker_fee_accrual_matches
              WHERE account_id = ${accountId}
              GROUP BY activity_id
            )
            SELECT symbol, sum(quantity_atoms)::text AS quantity_atoms, sum(cost_basis_micros)::text AS cost_basis_micros
            FROM (
              SELECT symbol, quantity_delta_atoms AS quantity_atoms, cost_basis_delta_micros AS cost_basis_micros
              FROM accounting_transactions WHERE account_id = ${accountId}
              UNION ALL
              SELECT ${jsonbText('f.data', FeeDataJsonbPaths.coinDebitSymbol)} AS symbol,
                -(${jsonbNumeric('f.data', FeeDataJsonbPaths.coinDebitQuantityAtoms)} - COALESCE(m.matched_qty, 0)) AS quantity_atoms,
                -f.coin_cost_basis_micros AS cost_basis_micros
              FROM broker_fee_accounting f
              LEFT JOIN fee_matches m ON m.activity_id = f.activity_id
              WHERE f.account_id = ${accountId} AND f.posted_at IS NOT NULL AND f.data ? 'coinDebit'
              UNION ALL
              SELECT symbol, -coin_quantity_atoms, -expense_micros
              FROM broker_fee_accruals
              WHERE account_id = ${accountId} AND posted_at IS NOT NULL AND kind = 'COIN'
            ) AS inventory
            GROUP BY symbol HAVING sum(quantity_atoms) <> 0 ORDER BY symbol COLLATE "C"
          `.pipe(Effect.flatMap(decodeProjectedPositions))
          projectedPositions = Object.freeze(
            projectedPositionRows.map((row) =>
              Object.freeze({
                symbol: row.symbol,
                quantityAtoms: row.quantity_atoms,
                costBasisMicros: row.cost_basis_micros,
              }),
            ),
          )
          cache.projectedPositions = { key: positionsKey, positions: projectedPositions }
        }

        const openingCash = openingCashFromFingerprints(fingerprints) ?? (yield* readOpeningCash(sql, accountId))
        const hasInFlightSubmit = accounting.intents.some((intent) => intent.state === IntentState.IoStarted)
        const intents = hasInFlightSubmit
          ? yield* sql<Record<string, unknown>>`
              SELECT
                intent_id,
                to_char(lease_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS lease_expires_at
              FROM public.intent_submit_leases
              WHERE account_id = ${accountId}
                AND lease_expires_at > ${snapshot.reconciledAt}::timestamptz
            `.pipe(
              Effect.flatMap(decodeActiveSubmitLeases),
              Effect.map((leaseRows) => {
                if (leaseRows.length === 0) return accounting.intents
                const leaseByIntentId = new Map(leaseRows.map((row) => [row.intent_id, row.lease_expires_at] as const))
                return Object.freeze(
                  accounting.intents.map((intent) => {
                    const leaseExpiresAt =
                      intent.state === IntentState.IoStarted ? leaseByIntentId.get(intent.intentId) : undefined
                    return leaseExpiresAt === undefined
                      ? intent
                      : Object.freeze({ ...intent, submitLeaseExpiresAt: leaseExpiresAt })
                  }),
                )
              }),
            )
          : accounting.intents
        return yield* fromDecision(
          'reconcile',
          compareOpeningCash({
            accountId,
            openingCash,
            transactions: accounting.transactions,
            fillExecutionTimes: durableFillEntry.fillExecutionTimes,
            fees: accounting.fees,
            brokerFeeAccruals: accounting.accruals,
            brokerFeeCashDeltaMicros: accounting.brokerFeeCashDeltaMicros,
            cashReportingOffsetMicros: accounting.cashReportingOffsetMicros,
            cashSettlementDeltaMicros: accounting.cashSettlements.cashDeltaMicros,
            brokerCashSettlements: accounting.cashSettlements.settlements,
            receipts: accounting.receipts,
            ledgerExact: accounting.ledgerExact,
            snapshot,
            intents,
            durableFills,
            projectedPositions,
          }),
        )
      }),
    )
}

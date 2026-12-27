import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { prepareAccounting, AccountingInventorySide } from '../../accounting/domain'
import { renderAccountingFailure } from '../../accounting/failure'
import type { PositionCost, PreparedAccounting } from '../../accounting/model'
import type { AccountingTransaction } from '../../accounting/schema'
import type { FillEventInput } from '../../broker/observations'
import type { JournalService } from '../../ledger'
import { currentUtcInstant } from '../../time'
import type { AccountingReceipt } from '../../execution/contracts'
import type { WriterFenceService } from '../../execution/writer-fence'
import { accountingReceiptFromRow, accountingTransactionFromRow } from '../../reconciliation/accounting-rows'
import type { BrokerEventInterpreter } from './broker-events'
import type { ExecutionStoreError, ExecutionStoreRuntimeConfig } from './contract'
import {
  decideAccountingReceipt,
  decideAccountingReceiptReplay,
  decidePredecessorCoverage,
  decidePreparedAccountingReplay,
  decidePreparedTransaction,
  decideSuccessorAbsence,
  planAccountingReceipt,
} from '../../execution/store-decisions'
import { liftStoreDecision, executionStoreError, runExecutionOperation } from './errors'
import {
  decodeFillInput,
  decodePositionCost,
  decodeReceipt,
  decodeReceiptRows,
  decodeTransaction,
  decodeTransactionRows,
  decodeUnresolvedPredecessor,
} from '../../execution/store-rows'

export interface AccountingInterpreter {
  readonly account: (input: FillEventInput) => Effect.Effect<AccountingReceipt, ExecutionStoreError>
}

export const makeAccountingInterpreter = (
  sql: PgClient.PgClient,
  journal: JournalService,
  config: ExecutionStoreRuntimeConfig,
  events: Pick<BrokerEventInterpreter, 'append'>,
  writerFence: WriterFenceService,
): AccountingInterpreter => {
  const economicallyPrecedes = (input: FillEventInput) => sql`
    (
      candidate_fill.source_timestamp COLLATE "C" < (${input.sourceTimestamp}::text COLLATE "C")
      OR (
        candidate_fill.source_timestamp = ${input.sourceTimestamp}
        AND candidate_fill.fill_id COLLATE "C" < (${input.fill.fillId}::text COLLATE "C")
      )
    )
  `

  const economicallyFollows = (input: FillEventInput) => sql`
    (
      candidate_fill.source_timestamp COLLATE "C" > (${input.sourceTimestamp}::text COLLATE "C")
      OR (
        candidate_fill.source_timestamp = ${input.sourceTimestamp}
        AND candidate_fill.fill_id COLLATE "C" > (${input.fill.fillId}::text COLLATE "C")
      )
    )
  `

  const priorPosition = (input: FillEventInput): Effect.Effect<PositionCost, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      sql<Record<string, unknown>>`
        SELECT
          (COALESCE(sum(transaction.quantity_delta_atoms), 0) -
            COALESCE((SELECT sum(fee.quantity_atoms) FROM broker_inventory_debits AS fee
              WHERE fee.account_id = ${input.accountId} AND fee.symbol = ${input.fill.symbol}
                AND fee.posted AND fee.effective_at <= ${input.occurredAt}::timestamptz), 0))::text AS quantity_atoms,
          (COALESCE(sum(transaction.cost_basis_delta_micros), 0) -
            COALESCE((SELECT sum(fee.cost_basis_micros) FROM broker_inventory_debits AS fee
              WHERE fee.account_id = ${input.accountId} AND fee.symbol = ${input.fill.symbol}
                AND fee.posted AND fee.effective_at <= ${input.occurredAt}::timestamptz), 0))::text AS cost_micros
        FROM accounting_transactions AS transaction
        JOIN fills AS candidate_fill ON candidate_fill.event_id = transaction.broker_event_id
        WHERE transaction.account_id = ${input.accountId}
          AND transaction.symbol = ${input.fill.symbol}
          AND ${economicallyPrecedes(input)}
      `.pipe(
        Effect.flatMap(decodePositionCost),
        Effect.map(([position]) => ({
          quantityAtoms: position.quantity_atoms,
          costMicros: position.cost_micros,
        })),
      ),
    )

  const requirePostedPredecessors = (input: FillEventInput): Effect.Effect<void, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      sql<Record<string, unknown>>`
        SELECT EXISTS (
          SELECT 1
          FROM broker_events AS event
          JOIN fills AS candidate_fill ON candidate_fill.event_id = event.event_id
          LEFT JOIN accounting_transactions AS transaction ON transaction.broker_event_id = event.event_id
          LEFT JOIN accounting_receipts AS receipt ON receipt.broker_event_id = transaction.broker_event_id
          WHERE event.broker = ${input.broker}
            AND event.account_id = ${input.accountId}
            AND event.event_kind = 'FILL'
            AND ${economicallyPrecedes(input)}
            AND (transaction.transaction_id IS NULL OR receipt.receipt_id IS NULL)
        ) AS unresolved
      `.pipe(
        Effect.flatMap(decodeUnresolvedPredecessor),
        Effect.flatMap(([result]) => liftStoreDecision('account', decidePredecessorCoverage(result.unresolved))),
      ),
    )

  const requireNoPreparedSuccessors = (input: FillEventInput): Effect.Effect<void, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      sql<Record<string, unknown>>`
        SELECT EXISTS (
          SELECT 1
          FROM accounting_transactions AS transaction
          JOIN fills AS candidate_fill ON candidate_fill.event_id = transaction.broker_event_id
          WHERE transaction.account_id = ${input.accountId}
            AND transaction.symbol = ${input.fill.symbol}
            AND ${economicallyFollows(input)}
        ) AS unresolved
      `.pipe(
        Effect.flatMap(decodeUnresolvedPredecessor),
        Effect.flatMap(([result]) => liftStoreDecision('account', decideSuccessorAbsence(result.unresolved))),
      ),
    )

  const readPrepared = (brokerEventId: string): Effect.Effect<AccountingTransaction | undefined, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      sql<Record<string, unknown>>`
        SELECT
          schema_version, transaction_id, broker_event_id, intent_id, account_id, symbol, side,
          quantity_atoms::text AS quantity_atoms, price_atoms::text AS price_atoms,
          notional_micros::text AS notional_micros, fee_micros::text AS fee_micros,
          cost_basis_micros::text AS cost_basis_micros, realized_pnl_micros::text AS realized_pnl_micros,
          quantity_delta_atoms::text AS quantity_delta_atoms,
          cost_basis_delta_micros::text AS cost_basis_delta_micros,
          cash_delta_micros::text AS cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
        FROM accounting_transactions
        WHERE broker_event_id = ${brokerEventId}
      `.pipe(
        Effect.flatMap(decodeTransactionRows),
        Effect.flatMap((rows) => Effect.all(rows.map((row) => decodeTransaction(accountingTransactionFromRow(row))))),
        Effect.flatMap((transactions) => liftStoreDecision('account', decidePreparedTransaction(transactions))),
      ),
    )

  const insertPrepared = (prepared: PreparedAccounting): Effect.Effect<void, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      sql`
        INSERT INTO accounting_transactions (
          transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol, side,
          quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros,
          realized_pnl_micros, quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros,
          ledger_plan_hash, content_hash, occurred_at
        ) VALUES (
          ${prepared.transaction.transactionId}, ${prepared.transaction.schemaVersion},
          ${prepared.transaction.brokerEventId}, ${prepared.transaction.intentId ?? null},
          ${prepared.transaction.accountId}, ${prepared.transaction.symbol}, ${prepared.transaction.side},
          ${prepared.transaction.quantityAtoms}, ${prepared.transaction.priceAtoms},
          ${prepared.transaction.notionalMicros}, ${prepared.transaction.feeMicros},
          ${prepared.transaction.costBasisMicros}, ${prepared.transaction.realizedPnlMicros},
          ${prepared.transaction.quantityDeltaAtoms}, ${prepared.transaction.costBasisDeltaMicros},
          ${prepared.transaction.cashDeltaMicros}, ${prepared.transaction.ledgerPlanHash},
          ${prepared.transaction.contentHash}, ${prepared.transaction.occurredAt}
        )
      `.pipe(Effect.asVoid),
    )

  const expectedAccounting = (
    eventId: string,
    input: FillEventInput,
    position: PositionCost,
  ): Effect.Effect<PreparedAccounting, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      Effect.gen(function* () {
        const rows = yield* sql`SELECT protection FROM intents WHERE intent_id = ${input.fill.intentId ?? ''}
        AND account_id = ${input.accountId} AND symbol = ${input.fill.symbol}`
        const [bound] = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ protection: Schema.NullOr(Schema.Struct({ _tag: Schema.String })) })),
        )(rows)
        const tag = bound?.protection?._tag
        // Signed prior inventory comes from the posted accounting chain, never a raw broker position.
        const inventorySide =
          BigInt(position.quantityAtoms) < 0n ||
          tag === 'EquityShortBracket' ||
          tag === 'EquityShortOco' ||
          tag === 'EquityShortStopLimit'
            ? AccountingInventorySide.Short
            : AccountingInventorySide.Long
        return yield* Effect.fromResult(
          prepareAccounting(eventId, input.fill, position, config.tigerBeetle.ledger, inventorySide),
        ).pipe(
          Effect.mapError((cause) =>
            executionStoreError({
              operation: 'account',
              failure: 'invariant',
              message: `fill accounting plan is invalid: ${renderAccountingFailure(cause)}`,
              cause,
            }),
          ),
        )
      }),
    )

  const prepare = (input: FillEventInput): Effect.Effect<PreparedAccounting, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      writerFence.transaction(
        Effect.gen(function* () {
          const event = yield* events.append(input)
          const stored = yield* readPrepared(event.eventId)
          yield* requirePostedPredecessors(input)
          if (stored === undefined) yield* requireNoPreparedSuccessors(input)
          const position = yield* priorPosition(input)
          const expected = yield* expectedAccounting(event.eventId, input, position)
          const replay = yield* liftStoreDecision('account', decidePreparedAccountingReplay(stored, expected))
          if (stored === undefined) yield* insertPrepared(replay)
          return replay
        }),
      ),
    )

  const readReceipt = (brokerEventId: string): Effect.Effect<AccountingReceipt | undefined, ExecutionStoreError> =>
    runExecutionOperation(
      'receipt',
      sql<Record<string, unknown>>`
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
        WHERE broker_event_id = ${brokerEventId}
      `.pipe(
        Effect.flatMap(decodeReceiptRows),
        Effect.flatMap((rows) => Effect.all(rows.map((row) => decodeReceipt(accountingReceiptFromRow(row))))),
        Effect.flatMap((receipts) => liftStoreDecision('receipt', decideAccountingReceipt(receipts))),
      ),
    )

  const recordReceipt = (prepared: PreparedAccounting): Effect.Effect<AccountingReceipt, ExecutionStoreError> =>
    runExecutionOperation(
      'receipt',
      liftStoreDecision(
        'receipt',
        planAccountingReceipt(prepared, config.tigerBeetle.clusterId.toString(), config.tigerBeetle.ledger),
      ).pipe(
        Effect.flatMap((planned) =>
          writerFence.transaction(
            Effect.gen(function* () {
              const recordedAt = yield* currentUtcInstant
              const candidate = yield* decodeReceipt({ ...planned, recordedAt })
              yield* sql`
                INSERT INTO accounting_receipts (
                  receipt_id, schema_version, intent_id, broker_event_id, tigerbeetle_cluster_id, tigerbeetle_ledger,
                  account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
                ) VALUES (
                  ${candidate.receiptId}, ${candidate.schemaVersion}, ${candidate.intentId ?? null},
                  ${candidate.brokerEventId}, ${candidate.tigerBeetleClusterId}, ${candidate.tigerBeetleLedger},
                  ${candidate.accountIds}::numeric[], ${candidate.transferIds}::numeric[], ${candidate.debitMicros}, ${candidate.creditMicros},
                  ${candidate.contentHash}, ${candidate.recordedAt}
                )
                ON CONFLICT (broker_event_id) DO NOTHING
              `
              const stored = yield* readReceipt(candidate.brokerEventId)
              return yield* liftStoreDecision('receipt', decideAccountingReceiptReplay(stored, candidate))
            }),
          ),
        ),
      ),
    )

  const account = (input: FillEventInput): Effect.Effect<AccountingReceipt, ExecutionStoreError> =>
    runExecutionOperation(
      'account',
      decodeFillInput(input).pipe(
        Effect.flatMap(prepare),
        Effect.tap((prepared) =>
          journal.post(prepared.ledger).pipe(
            Effect.mapError((cause) =>
              executionStoreError({
                operation: 'account',
                failure: 'ledger',
                message: 'TigerBeetle accounting post failed',
                cause,
              }),
            ),
          ),
        ),
        Effect.flatMap(recordReceipt),
      ),
    )

  return { account }
}

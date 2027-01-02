import { PgClient } from '@effect/sql-pg'
import { Context, Effect, Option } from 'effect'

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
import { liftStoreDecision, executionStoreError, failExecutionStore, runExecutionOperation } from './errors'
import {
  decodeFillInput,
  decodeIntentProtectionBatchRows,
  decodeInventoryDebitBatchRows,
  decodeReceipt,
  decodeReceiptRows,
  decodeSymbolPositionBatchRows,
  decodeTransaction,
  decodeTransactionRows,
  decodeUnresolvedFillRows,
} from '../../execution/store-rows'

interface EconomicKey {
  readonly sourceTimestamp: string
  readonly fillId: string
}

const compareCollateC = (left: string, right: string): number => {
  if (left === right) return 0
  const minLen = Math.min(left.length, right.length)
  for (let i = 0; i < minLen; i++) {
    const a = left.charCodeAt(i)
    const b = right.charCodeAt(i)
    if (a >= 128 || b >= 128) return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
    if (a !== b) return a < b ? -1 : 1
  }
  return left.length < right.length ? -1 : 1
}

const compareEconomicKey = (left: EconomicKey, right: EconomicKey): number => {
  const byTime = compareCollateC(left.sourceTimestamp, right.sourceTimestamp)
  return byTime !== 0 ? byTime : compareCollateC(left.fillId, right.fillId)
}

export interface DeferredFillLedgerScope {
  readonly transaction: Option.Option<unknown>
  readonly accountId: string
  readonly defer: (items: readonly PreparedAccounting[]) => void
}

export const CurrentDeferredFillLedgerPost = Context.Reference<DeferredFillLedgerScope | undefined>(
  '@proompteng/bayn/db/execution-store/accounting/CurrentDeferredFillLedgerPost',
  { defaultValue: () => undefined },
)

export interface AccountingInterpreter {
  readonly accountMany: (
    inputs: readonly FillEventInput[],
  ) => Effect.Effect<readonly AccountingReceipt[], ExecutionStoreError>
}

export const recordAccountingReceiptsInTransaction = (
  sql: PgClient.PgClient,
  tigerBeetle: Pick<ExecutionStoreRuntimeConfig['tigerBeetle'], 'clusterId' | 'ledger'>,
  preparedItems: readonly PreparedAccounting[],
): Effect.Effect<readonly AccountingReceipt[], ExecutionStoreError> =>
  preparedItems.length === 0
    ? Effect.succeed([])
    : runExecutionOperation(
        'receipt',
        Effect.gen(function* () {
          const plannedItems = yield* Effect.forEach(preparedItems, (prepared) =>
            liftStoreDecision(
              'receipt',
              planAccountingReceipt(prepared, tigerBeetle.clusterId.toString(), tigerBeetle.ledger),
            ),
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
              const decided = yield* liftStoreDecision('receipt', decideAccountingReceipt(group))
              if (decided !== undefined) storedByEventId.set(brokerEventId, decided)
            }
          }

          const receipts: AccountingReceipt[] = []
          for (const candidate of candidates) {
            const verified = yield* liftStoreDecision(
              'receipt',
              decideAccountingReceiptReplay(storedByEventId.get(candidate.brokerEventId), candidate),
            )
            receipts.push(verified)
          }
          return receipts
        }),
      )

export const makeAccountingInterpreter = (
  sql: PgClient.PgClient,
  journal: JournalService,
  config: ExecutionStoreRuntimeConfig,
  events: Pick<BrokerEventInterpreter, 'appendFills'>,
  writerFence: WriterFenceService,
): AccountingInterpreter => {
  const prepareMany = (inputs: readonly FillEventInput[]) =>
    writerFence.transaction(
      Effect.gen(function* () {
        const first = inputs[0]!
        const { broker, accountId } = first
        const appended = yield* events.appendFills(inputs)

        const newEventIds: string[] = []
        const replayedEventIdSet = new Set<string>()
        for (const receipt of appended) {
          if (receipt.deduplicated) replayedEventIdSet.add(receipt.eventId)
          else newEventIds.push(receipt.eventId)
        }
        const replayedEventIds = [...replayedEventIdSet]

        const minKeyBySymbol = new Map<string, EconomicKey>()
        const debitKeyMap = new Map<string, { readonly symbol: string; readonly occurredAt: string }>()
        const intentIdSet = new Set<string>()
        for (const input of inputs) {
          const key: EconomicKey = { sourceTimestamp: input.sourceTimestamp, fillId: input.fill.fillId }
          const existingMin = minKeyBySymbol.get(input.fill.symbol)
          if (existingMin === undefined || compareEconomicKey(key, existingMin) < 0) {
            minKeyBySymbol.set(input.fill.symbol, key)
          }
          const debitKey = `${input.fill.symbol}\0${input.occurredAt}`
          if (!debitKeyMap.has(debitKey)) {
            debitKeyMap.set(debitKey, { symbol: input.fill.symbol, occurredAt: input.occurredAt })
          }
          if (input.fill.intentId !== undefined) intentIdSet.add(input.fill.intentId)
        }

        const boundSymbols: string[] = []
        const boundMinTimestamps: string[] = []
        const boundMinFillIds: string[] = []
        for (const [symbol, minKey] of minKeyBySymbol) {
          boundSymbols.push(symbol)
          boundMinTimestamps.push(minKey.sourceTimestamp)
          boundMinFillIds.push(minKey.fillId)
        }
        const debitSymbols: string[] = []
        const debitOccurredAts: string[] = []
        for (const { symbol, occurredAt } of debitKeyMap.values()) {
          debitSymbols.push(symbol)
          debitOccurredAts.push(occurredAt)
        }
        const intentIds = [...intentIdSet]

        const unresolvedRows = yield* sql<Record<string, unknown>>`
          WITH unresolved_fills AS MATERIALIZED (
            SELECT
              candidate_fill.event_id,
              candidate_fill.source_timestamp,
              candidate_fill.fill_id
            FROM fills AS candidate_fill
            LEFT JOIN accounting_transactions AS transaction
              ON transaction.broker_event_id = candidate_fill.event_id
            LEFT JOIN accounting_receipts AS receipt
              ON receipt.broker_event_id = transaction.broker_event_id
            WHERE candidate_fill.account_id = ${accountId}
              AND ${newEventIds.length === 0 ? sql`true` : sql`NOT (candidate_fill.event_id = ANY(${newEventIds}::text[]))`}
              AND (transaction.transaction_id IS NULL OR receipt.receipt_id IS NULL)
          )
          SELECT
            u.event_id,
            u.source_timestamp,
            u.fill_id
          FROM unresolved_fills AS u
          JOIN broker_events AS event
            ON event.event_id = u.event_id
          WHERE event.broker = ${broker}
            AND event.account_id = ${accountId}
            AND event.event_kind = 'FILL'
        `.pipe(Effect.flatMap(decodeUnresolvedFillRows))

        const remainingUnresolved = new Map<string, EconomicKey>()
        for (const row of unresolvedRows) {
          remainingUnresolved.set(row.event_id, {
            sourceTimestamp: row.source_timestamp,
            fillId: row.fill_id,
          })
        }

        const replayedTxByEventId = new Map<string, AccountingTransaction>()
        if (replayedEventIds.length > 0) {
          const txRows = yield* sql<Record<string, unknown>>`
            SELECT
              schema_version, transaction_id, broker_event_id, intent_id, account_id, symbol, side,
              quantity_atoms::text AS quantity_atoms, price_atoms::text AS price_atoms,
              notional_micros::text AS notional_micros, fee_micros::text AS fee_micros,
              cost_basis_micros::text AS cost_basis_micros, realized_pnl_micros::text AS realized_pnl_micros,
              quantity_delta_atoms::text AS quantity_delta_atoms,
              cost_basis_delta_micros::text AS cost_basis_delta_micros,
              cash_delta_micros::text AS cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
            FROM accounting_transactions
            WHERE broker_event_id = ANY(${replayedEventIds}::text[])
          `.pipe(
            Effect.flatMap(decodeTransactionRows),
            Effect.flatMap((rows) =>
              Effect.all(rows.map((row) => decodeTransaction(accountingTransactionFromRow(row)))),
            ),
          )
          const grouped = new Map<string, AccountingTransaction[]>()
          for (const tx of txRows) {
            const list = grouped.get(tx.brokerEventId)
            if (list !== undefined) list.push(tx)
            else grouped.set(tx.brokerEventId, [tx])
          }
          for (const [brokerEventId, transactions] of grouped) {
            const decided = yield* liftStoreDecision('account', decidePreparedTransaction(transactions))
            if (decided !== undefined) replayedTxByEventId.set(brokerEventId, decided)
          }
        }

        const positionRows = yield* sql<Record<string, unknown>>`
          WITH symbol_bounds AS (
            SELECT symbol, min_source_timestamp, min_fill_id
            FROM unnest(
              ${boundSymbols}::text[],
              ${boundMinTimestamps}::text[],
              ${boundMinFillIds}::text[]
            ) AS s(symbol, min_source_timestamp, min_fill_id)
          ),
          acct_tx AS MATERIALIZED (
            SELECT
              transaction.symbol,
              transaction.broker_event_id,
              transaction.quantity_delta_atoms,
              transaction.cost_basis_delta_micros,
              candidate_fill.source_timestamp,
              candidate_fill.fill_id,
              (candidate_fill.source_timestamp COLLATE "C", candidate_fill.fill_id COLLATE "C")
                < (b.min_source_timestamp COLLATE "C", b.min_fill_id COLLATE "C") AS is_before_batch
            FROM symbol_bounds AS b
            JOIN accounting_transactions AS transaction
              ON transaction.account_id = ${accountId}
              AND transaction.symbol = b.symbol
            JOIN fills AS candidate_fill
              ON candidate_fill.event_id = transaction.broker_event_id
          )
          SELECT
            'BASE'::text AS kind,
            symbol,
            NULL::text AS broker_event_id,
            NULL::text AS source_timestamp,
            NULL::text AS fill_id,
            COALESCE(sum(quantity_delta_atoms), 0)::text AS quantity_atoms,
            COALESCE(sum(cost_basis_delta_micros), 0)::text AS cost_micros
          FROM acct_tx
          WHERE is_before_batch
          GROUP BY symbol
          UNION ALL
          SELECT
            'TAIL'::text AS kind,
            symbol,
            broker_event_id,
            source_timestamp,
            fill_id,
            quantity_delta_atoms::text AS quantity_atoms,
            cost_basis_delta_micros::text AS cost_micros
          FROM acct_tx
          WHERE NOT is_before_batch
        `.pipe(Effect.flatMap(decodeSymbolPositionBatchRows))

        const baseBySymbol = new Map<string, { readonly qty: bigint; readonly cost: bigint }>()
        const tailBySymbol = new Map<
          string,
          Map<
            string,
            {
              readonly sourceTimestamp: string
              readonly fillId: string
              readonly qtyDelta: bigint
              readonly costDelta: bigint
            }
          >
        >()
        for (const row of positionRows) {
          if (row.kind === 'BASE') {
            baseBySymbol.set(row.symbol, { qty: BigInt(row.quantity_atoms), cost: BigInt(row.cost_micros) })
            continue
          }
          if (row.broker_event_id === null || row.source_timestamp === null || row.fill_id === null) {
            return yield* failExecutionStore('account', 'invariant', 'symbol tail position row is incomplete')
          }
          let symbolTail = tailBySymbol.get(row.symbol)
          if (symbolTail === undefined) {
            symbolTail = new Map()
            tailBySymbol.set(row.symbol, symbolTail)
          }
          symbolTail.set(row.broker_event_id, {
            sourceTimestamp: row.source_timestamp,
            fillId: row.fill_id,
            qtyDelta: BigInt(row.quantity_atoms),
            costDelta: BigInt(row.cost_micros),
          })
        }

        const debitRows = yield* sql<Record<string, unknown>>`
          WITH posted_debits AS MATERIALIZED (
            SELECT symbol, effective_at, quantity_atoms, cost_basis_micros
            FROM broker_inventory_debits
            WHERE account_id = ${accountId}
              AND symbol = ANY(${boundSymbols}::text[])
              AND posted
          )
          SELECT
            k.symbol,
            k.occurred_at,
            COALESCE(sum(d.quantity_atoms), 0)::text AS quantity_atoms,
            COALESCE(sum(d.cost_basis_micros), 0)::text AS cost_micros
          FROM unnest(${debitSymbols}::text[], ${debitOccurredAts}::text[]) AS k(symbol, occurred_at)
          LEFT JOIN posted_debits AS d
            ON d.symbol = k.symbol
            AND d.effective_at <= k.occurred_at::timestamptz
          GROUP BY k.symbol, k.occurred_at
        `.pipe(Effect.flatMap(decodeInventoryDebitBatchRows))

        const debitsBySymbolAndAt = new Map<string, { readonly qty: bigint; readonly cost: bigint }>()
        for (const row of debitRows) {
          debitsBySymbolAndAt.set(`${row.symbol}\0${row.occurred_at}`, {
            qty: BigInt(row.quantity_atoms),
            cost: BigInt(row.cost_micros),
          })
        }

        const intentProtectionByKey = new Map<string, string | null>()
        if (intentIds.length > 0) {
          const protectionRows = yield* sql<Record<string, unknown>>`
            SELECT intent_id, symbol, protection->>'_tag' AS protection_tag
            FROM intents
            WHERE account_id = ${accountId}
              AND intent_id = ANY(${intentIds}::text[])
          `.pipe(Effect.flatMap(decodeIntentProtectionBatchRows))
          for (const row of protectionRows) {
            intentProtectionByKey.set(`${row.intent_id}\0${row.symbol}`, row.protection_tag)
          }
        }

        const inBatchPreparedByEventId = new Map<string, PreparedAccounting>()
        const toInsertTransactions: PreparedAccounting[] = []
        const preparedItems: PreparedAccounting[] = []

        for (let i = 0; i < inputs.length; i++) {
          const input = inputs[i]!
          const eventId = appended[i]!.eventId
          const inputKey: EconomicKey = { sourceTimestamp: input.sourceTimestamp, fillId: input.fill.fillId }
          const stored = inBatchPreparedByEventId.get(eventId)?.transaction ?? replayedTxByEventId.get(eventId)

          for (const unresolvedKey of remainingUnresolved.values()) {
            if (compareEconomicKey(unresolvedKey, inputKey) < 0) {
              yield* liftStoreDecision('account', decidePredecessorCoverage(true))
            }
          }

          const symbolTail = tailBySymbol.get(input.fill.symbol)
          if (stored === undefined && symbolTail !== undefined) {
            for (const entry of symbolTail.values()) {
              if (compareEconomicKey(entry, inputKey) > 0) {
                yield* liftStoreDecision('account', decideSuccessorAbsence(true))
              }
            }
          }

          const base = baseBySymbol.get(input.fill.symbol)
          let qty = base?.qty ?? 0n
          let cost = base?.cost ?? 0n
          if (symbolTail !== undefined) {
            for (const entry of symbolTail.values()) {
              if (compareEconomicKey(entry, inputKey) < 0) {
                qty += entry.qtyDelta
                cost += entry.costDelta
              }
            }
          }
          const debits = debitsBySymbolAndAt.get(`${input.fill.symbol}\0${input.occurredAt}`)
          if (debits !== undefined) {
            qty -= debits.qty
            cost -= debits.cost
          }
          const position: PositionCost = {
            quantityAtoms: qty.toString(),
            costMicros: cost.toString(),
          }

          const tag =
            input.fill.intentId === undefined
              ? undefined
              : (intentProtectionByKey.get(`${input.fill.intentId}\0${input.fill.symbol}`) ?? undefined)
          // Signed prior inventory comes from the posted accounting chain, never a raw broker position.
          const inventorySide =
            qty < 0n || tag === 'EquityShortBracket' || tag === 'EquityShortOco' || tag === 'EquityShortStopLimit'
              ? AccountingInventorySide.Short
              : AccountingInventorySide.Long

          const expected = yield* Effect.fromResult(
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

          const replay = yield* liftStoreDecision('account', decidePreparedAccountingReplay(stored, expected))
          if (stored === undefined) {
            toInsertTransactions.push(replay)
            inBatchPreparedByEventId.set(eventId, replay)
            let updatedTail = tailBySymbol.get(input.fill.symbol)
            if (updatedTail === undefined) {
              updatedTail = new Map()
              tailBySymbol.set(input.fill.symbol, updatedTail)
            }
            updatedTail.set(eventId, {
              sourceTimestamp: input.sourceTimestamp,
              fillId: input.fill.fillId,
              qtyDelta: BigInt(replay.transaction.quantityDeltaAtoms),
              costDelta: BigInt(replay.transaction.costBasisDeltaMicros),
            })
          }
          remainingUnresolved.delete(eventId)
          preparedItems.push(replay)
        }

        if (toInsertTransactions.length > 0) {
          const txRows = toInsertTransactions.map((p) => ({
            transaction_id: p.transaction.transactionId,
            schema_version: p.transaction.schemaVersion,
            broker_event_id: p.transaction.brokerEventId,
            intent_id: p.transaction.intentId ?? null,
            account_id: p.transaction.accountId,
            symbol: p.transaction.symbol,
            side: p.transaction.side,
            quantity_atoms: p.transaction.quantityAtoms,
            price_atoms: p.transaction.priceAtoms,
            notional_micros: p.transaction.notionalMicros,
            fee_micros: p.transaction.feeMicros,
            cost_basis_micros: p.transaction.costBasisMicros,
            realized_pnl_micros: p.transaction.realizedPnlMicros,
            quantity_delta_atoms: p.transaction.quantityDeltaAtoms,
            cost_basis_delta_micros: p.transaction.costBasisDeltaMicros,
            cash_delta_micros: p.transaction.cashDeltaMicros,
            ledger_plan_hash: p.transaction.ledgerPlanHash,
            content_hash: p.transaction.contentHash,
            occurred_at: p.transaction.occurredAt,
          }))

          yield* sql`
            INSERT INTO accounting_transactions (
              transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol, side,
              quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros,
              realized_pnl_micros, quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros,
              ledger_plan_hash, content_hash, occurred_at
            )
            SELECT
              r.transaction_id,
              r.schema_version,
              r.broker_event_id,
              r.intent_id,
              r.account_id,
              r.symbol,
              r.side,
              r.quantity_atoms::numeric,
              r.price_atoms::numeric,
              r.notional_micros::numeric,
              r.fee_micros::numeric,
              r.cost_basis_micros::numeric,
              r.realized_pnl_micros::numeric,
              r.quantity_delta_atoms::numeric,
              r.cost_basis_delta_micros::numeric,
              r.cash_delta_micros::numeric,
              r.ledger_plan_hash,
              r.content_hash,
              r.occurred_at::timestamptz
            FROM jsonb_to_recordset(${JSON.stringify(txRows)}::jsonb) AS r(
              transaction_id text,
              schema_version text,
              broker_event_id text,
              intent_id text,
              account_id text,
              symbol text,
              side text,
              quantity_atoms text,
              price_atoms text,
              notional_micros text,
              fee_micros text,
              cost_basis_micros text,
              realized_pnl_micros text,
              quantity_delta_atoms text,
              cost_basis_delta_micros text,
              cash_delta_micros text,
              ledger_plan_hash text,
              content_hash text,
              occurred_at text
            )
          `
        }

        return preparedItems
      }),
    )

  const recordReceiptsMany = (
    preparedItems: readonly PreparedAccounting[],
  ): Effect.Effect<readonly AccountingReceipt[], ExecutionStoreError> =>
    runExecutionOperation(
      'receipt',
      writerFence.transaction(recordAccountingReceiptsInTransaction(sql, config.tigerBeetle, preparedItems)),
    )

  const accountMany = (
    rawInputs: readonly FillEventInput[],
  ): Effect.Effect<readonly AccountingReceipt[], ExecutionStoreError> =>
    rawInputs.length === 0
      ? Effect.succeed([])
      : runExecutionOperation(
          'account',
          Effect.gen(function* () {
            const inputs = yield* Effect.forEach(rawInputs, (input) => decodeFillInput(input))
            const first = inputs[0]!
            if (inputs.some((input) => input.broker !== first.broker || input.accountId !== first.accountId)) {
              return yield* failExecutionStore('account', 'invariant', 'broker history spans multiple accounts')
            }
            const currentTx = yield* Effect.serviceOption(sql.transactionService)
            const deferredScope = yield* CurrentDeferredFillLedgerPost
            const matchesDeferredScope =
              deferredScope !== undefined &&
              deferredScope.accountId === first.accountId &&
              ((Option.isSome(currentTx) &&
                Option.isSome(deferredScope.transaction) &&
                currentTx.value === deferredScope.transaction.value) ||
                (Option.isNone(currentTx) && Option.isNone(deferredScope.transaction)))
            if (Option.isSome(currentTx) && !matchesDeferredScope) {
              return yield* failExecutionStore(
                'account',
                'invariant',
                'fill accounting must commit prepared transactions before TigerBeetle ledger posting',
              )
            }
            const preparedItems = yield* prepareMany(inputs)
            if (matchesDeferredScope) {
              deferredScope.defer(preparedItems)
              return []
            }
            yield* Effect.forEach(
              preparedItems,
              (prepared) =>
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
              { discard: true },
            )
            return yield* recordReceiptsMany(preparedItems)
          }),
        )

  return { accountMany }
}

import type { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import { OrderSchema, type Order } from '../../execution/contracts'
import {
  reconciledStateHash,
  settledOrderTailHash,
  verifyOrdersBookCoherent,
  type ReconciledBrokerState,
} from '../../reconciliation/broker-model'
import { compareText } from '../../reconciliation/broker-reconciler-model'
import { strictParseOptions } from '../../schemas'
import { runStore, storeError } from './types'

// A poll usually spans only a handful of pages. Store each page clock once, independently
// of the immutable order versions. Both arrays follow the signed brokerOrderId ordering.
export const settledOrderClock = (orders: readonly Order[]) => {
  const pages = new Map<string, number>()
  const pageByOrder = orders.map(({ observedAt }) => {
    const page = pages.get(observedAt)
    if (page !== undefined) return page
    const next = pages.size
    pages.set(observedAt, next)
    return next
  })
  return { times: [...pages.keys()], ...(pages.size > 1 ? { pageByOrder } : {}) }
}

const decodeOrders = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ orders: Schema.Array(OrderSchema) })]),
  strictParseOptions,
)

// Historical readers need the original merged sequence. Risk, strategy and admission continue
// to consume the signed compact state, never a new broker read or the most recent order version.
export const readReconciliationOrders = (sql: PgClient.PgClient, state: ReconciledBrokerState) =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const {
        account: { accountId },
        reconciliation,
        settledOrderTail: tail,
      } = state
      const stateHash = reconciledStateHash(state)
      if (
        reconciliation.accountId !== accountId ||
        Result.isFailure(stateHash) ||
        stateHash.success !== reconciliation.expectedHash
      )
        return yield* storeError('reconcile', 'invariant', 'Order history does not match the signed reconciliation')
      if (!verifyOrdersBookCoherent(state.orders, accountId, state.ordersObservedAt, tail?.latestObservedAt))
        return yield* storeError('reconcile', 'invariant', 'Order history has an invalid working set')
      if (tail === undefined) return state.orders
      const [row] = yield* decodeOrders(
        yield* sql`
          SELECT jsonb_agg(public.bayn_order_payload(o) || jsonb_build_object('observedAt',
            c.times[CASE WHEN c."pageByOrder" IS NULL THEN 1 ELSE 1 + c."pageByOrder"[s.ordinality] END]
          ) ORDER BY s.ordinality) AS orders
          FROM reconciliations r
          JOIN broker_order_tails t ON t.tail_hash = r.settled_order_tail_hash AND t.account_id = r.account_id
          CROSS JOIN LATERAL jsonb_to_record(r.settled_order_clock) AS c(times text[], "pageByOrder" integer[])
          CROSS JOIN LATERAL unnest(t.source_sequences) WITH ORDINALITY s(source_sequence, ordinality)
          JOIN broker_events e ON e.account_id = r.account_id AND e.broker = 'ALPACA' AND e.source_sequence = s.source_sequence
          JOIN orders o ON o.event_id = e.event_id AND o.account_id = r.account_id
          WHERE r.reconciliation_id = ${reconciliation.reconciliationId} AND r.account_id = ${accountId}
            AND r.content_hash = ${reconciliation.contentHash} AND r.expected_hash = ${stateHash.success}
            AND t.tail_hash = ${tail.tailHash} AND t.order_count = ${tail.orderCount}::integer
        `,
      )
      const digest = settledOrderTailHash(accountId, row.orders)
      if (
        Result.isFailure(digest) ||
        digest.success !== tail.tailHash ||
        row.orders.length !== tail.orderCount ||
        !verifyOrdersBookCoherent(row.orders, accountId, tail.latestObservedAt)
      )
        return yield* storeError('reconcile', 'invariant', 'Settled order history does not match its reference')
      const orders = [...state.orders, ...row.orders].sort((a, b) => compareText(a.brokerOrderId, b.brokerOrderId))
      if (!verifyOrdersBookCoherent(orders, accountId, state.ordersObservedAt))
        return yield* storeError('reconcile', 'invariant', 'Order history is not a coherent broker sequence')
      return orders
    }),
  )

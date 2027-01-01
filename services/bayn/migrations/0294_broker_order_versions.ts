import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // The immutable order event owns the body. Its first observation is not the clock of a later poll.
  yield* sql`CREATE FUNCTION public.bayn_order_payload(o public.orders) RETURNS jsonb
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'schemaVersion', o.schema_version, 'accountId', o.account_id,
        'brokerOrderId', o.broker_order_id, 'clientOrderId', o.client_order_id,
        'parentBrokerOrderId', o.parent_broker_order_id, 'intentId', o.intent_id,
        'symbol', o.symbol, 'side', o.side, 'orderType', o.order_type, 'timeInForce', o.time_in_force,
        'quantityAtoms', o.quantity_atoms::text, 'notionalMicros', o.notional_micros::text,
        'filledQuantityAtoms', o.filled_quantity_atoms::text, 'limitPriceMicros', o.limit_price_micros::text,
        'stopPriceMicros', o.stop_price_micros::text, 'status', o.status
      ))
    $$`

  // Account + broker + source_sequence uniquely identifies a retained event. Match every field,
  // even when the most recently ingested event for this order is a different version.
  yield* sql`CREATE FUNCTION public.bayn_order_sources(account text, bodies jsonb) RETURNS numeric[]
    LANGUAGE sql STABLE STRICT AS $$
      SELECT array_agg(source.source_sequence ORDER BY item.ordinality)
      FROM jsonb_array_elements(bodies) WITH ORDINALITY AS item(body, ordinality)
      LEFT JOIN LATERAL (
        SELECT e.source_sequence
        FROM public.orders o JOIN public.broker_events e USING (event_id, account_id)
        WHERE o.account_id = account AND e.broker = 'ALPACA'
          AND o.broker_order_id = item.body->>'brokerOrderId'
          AND public.bayn_order_payload(o) = item.body
        ORDER BY o.broker_updated_at COLLATE "C" DESC, e.source_sequence DESC LIMIT 1
      ) source ON true
    $$`

  // 0290 never retained page clocks. Do not invent them for any pre-cut reconciliation.
  // A missing event yields a null element and aborts the entire conversion.
  yield* sql`ALTER TABLE public.broker_order_tails DROP CONSTRAINT broker_order_tails_check`
  yield* sql`ALTER TABLE public.broker_order_tails
    ALTER COLUMN orders TYPE numeric(20,0)[] USING public.bayn_order_sources(account_id, orders)`
  yield* sql`ALTER TABLE public.broker_order_tails RENAME COLUMN orders TO source_sequences`
  yield* sql`ALTER TABLE public.broker_order_tails
    ADD CONSTRAINT broker_order_tail_sources CHECK (
      cardinality(source_sequences) = order_count AND array_position(source_sequences, NULL) IS NULL
    ), ADD UNIQUE (tail_hash, account_id)`

  yield* sql`ALTER TABLE public.reconciliations
    ADD COLUMN settled_order_clock jsonb,
    ADD CONSTRAINT reconciliation_settled_order_clock CHECK (
      (settled_order_tail_hash IS NULL) = (settled_order_clock IS NULL)
    ) NOT VALID,
    DROP CONSTRAINT reconciliation_settled_order_tail_fk,
    ADD CONSTRAINT reconciliation_settled_order_tail_fk FOREIGN KEY (settled_order_tail_hash, account_id)
      REFERENCES public.broker_order_tails(tail_hash, account_id) ON DELETE RESTRICT NOT VALID`
})

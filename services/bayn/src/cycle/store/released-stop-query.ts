import type { PgClient } from '@effect/sql-pg'

// Read the entire active book, including older cycles during a concurrent exit. Keep recent completed
// gaps across the 30s scrape interval. Broker event time measures the gap, observed time bounds visibility.
export const releasedStopQuery = (sql: PgClient.PgClient) => sql`
  WITH book AS (
    SELECT i.account_id, i.intent_id, i.cycle_id, i.symbol, i.protection IS NOT NULL AS protective
    FROM scoped_cycles c JOIN intents i USING (account_id, cycle_id)
    WHERE c.account_id = (SELECT account_id FROM selected_account)
      AND (c.state IN ('PENDING','ACTIVE') OR c.terminal_at >= CURRENT_TIMESTAMP - interval '2 minutes')
  ), observations AS (
    SELECT b.cycle_id, b.symbol, b.protective, o.broker_order_id, o.side, o.status,
      o.quantity_atoms, o.filled_quantity_atoms, e.occurred_at, e.source_sequence
    FROM book b JOIN orders o USING (account_id, intent_id, symbol)
    JOIN broker_events e USING (account_id, event_id)
    WHERE e.observed_at <= CURRENT_TIMESTAMP
      AND ((b.protective AND o.order_type = 'STOP_LIMIT' AND o.parent_broker_order_id IS NOT NULL)
        OR (NOT b.protective AND o.parent_broker_order_id IS NULL))
  ), latest AS (
    SELECT DISTINCT ON (broker_order_id) * FROM observations
    ORDER BY broker_order_id, source_sequence DESC
  ), releases AS (
    SELECT DISTINCT ON (cycle_id, symbol, side) cycle_id, symbol, side, occurred_at AS released_at
    FROM latest WHERE protective AND status = 'CANCELED'
    ORDER BY cycle_id, symbol, side, occurred_at DESC
  ), holdings AS (
    SELECT r.*, sum(signed.qty) AS remaining,
      sum(signed.qty) FILTER (WHERE e.occurred_at <= r.released_at) AS held
    FROM releases r JOIN book b USING (cycle_id, symbol)
    JOIN fills f USING (account_id, intent_id, symbol)
    JOIN broker_events e USING (account_id, event_id)
    CROSS JOIN LATERAL (SELECT CASE WHEN f.side = r.side THEN -f.quantity_atoms ELSE f.quantity_atoms END AS qty) signed
    WHERE e.observed_at <= CURRENT_TIMESTAMP
    GROUP BY r.cycle_id, r.symbol, r.side, r.released_at
  ), gaps AS (
    SELECT h.*,
      (SELECT min(o.occurred_at) FROM observations o
        WHERE o.cycle_id = h.cycle_id AND o.symbol = h.symbol AND o.side = h.side
          AND o.occurred_at >= h.released_at AND o.status = 'NEW' AND o.quantity_atoms >= h.held) AS confirmed_at,
      NOT EXISTS (
        SELECT 1 FROM latest o
        WHERE o.cycle_id = h.cycle_id AND o.symbol = h.symbol AND o.side = h.side
          AND (o.status IN ('NEW','PARTIALLY_FILLED') OR (o.protective AND o.status = 'PENDING'))
          AND o.quantity_atoms - o.filled_quantity_atoms >= h.remaining
      ) AND (
        NOT EXISTS (SELECT 1 FROM latest_position_snapshot WHERE observed_at > h.released_at)
        OR EXISTS (
          SELECT 1 FROM current_positions p WHERE p.symbol = h.symbol
            AND CASE WHEN h.side = 'SELL' THEN p.quantity_atoms > 0 ELSE p.quantity_atoms < 0 END
        )
      ) AS missing
    FROM holdings h WHERE h.held > 0
  )
  SELECT jsonb_build_object(
    'awaitingMs', coalesce(max(floor(extract(epoch FROM CURRENT_TIMESTAMP - released_at) * 1000))
      FILTER (WHERE remaining > 0 AND missing), 0),
    'confirmedMs', coalesce(max(floor(extract(epoch FROM confirmed_at - released_at) * 1000))
      FILTER (WHERE confirmed_at >= released_at AND confirmed_at >= CURRENT_TIMESTAMP - interval '2 minutes'), 0)
  ) FROM gaps
`

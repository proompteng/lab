import type { PgClient } from '@effect/sql-pg'
import { jsonbText, ProtectionJsonbPaths } from '../../db/jsonb-paths'

// The status read supplies the account, active book and trusted position snapshot. Broker event time
// orders the interval boundaries. Observation time only limits which events the projection can see.
export const releasedStopQuery = (sql: PgClient.PgClient, qualificationRunId: string) => sql`
  WITH recent_cycles AS (
    SELECT c.account_id, c.cycle_id
    FROM autonomous_cycles c
    WHERE c.qualification_run_id = ${qualificationRunId}
      AND c.account_id = (SELECT account_id FROM selected_account)
      AND c.state IN ('PENDING', 'ACTIVE')
    UNION ALL
    SELECT c.account_id, c.cycle_id
    FROM autonomous_cycles c
    WHERE c.qualification_run_id = ${qualificationRunId}
      AND c.account_id = (SELECT account_id FROM selected_account)
      AND c.state IN ('COMPLETED', 'NO_TRADE', 'BLOCKED')
      AND c.terminal_at >= CURRENT_TIMESTAMP - interval '2 minutes'
  ), book AS (
    SELECT i.account_id, i.intent_id, i.cycle_id, i.symbol, i.client_order_id,
      ${jsonbText('i.protection', ProtectionJsonbPaths.tag)} AS protection
    FROM recent_cycles c JOIN intents i USING (account_id, cycle_id)
  ), versions AS (
    SELECT b.cycle_id, b.symbol, b.intent_id, b.protection, o.broker_order_id, o.parent_broker_order_id,
      o.side, o.status, o.order_type, o.quantity_atoms - o.filled_quantity_atoms AS available,
      e.occurred_at AS at,
      -- Provider-version enforcement orders each ID by source sequence, even for tied millisecond clocks.
      lead(e.occurred_at, 1, 'infinity') OVER (
        PARTITION BY o.broker_order_id ORDER BY e.source_sequence
      ) AS until
    FROM book b JOIN orders o USING (account_id, intent_id, symbol)
    JOIN broker_events e USING (account_id, event_id)
    WHERE e.observed_at <= CURRENT_TIMESTAMP
      AND (b.protection IS NULL OR o.side = CASE
        WHEN b.protection IN ('EquityShortBracket','EquityShortOco','EquityShortStopLimit') THEN 'BUY' ELSE 'SELL' END)
      AND (
        (b.protection IS NULL AND o.parent_broker_order_id IS NULL)
        OR (o.order_type = 'STOP_LIMIT' AND (
          (b.protection IN ('Bracket','EquityShortBracket','Oco','EquityShortOco') AND o.parent_broker_order_id IS NOT NULL)
          OR (b.protection IN ('StopLimit','EquityShortStopLimit') AND o.parent_broker_order_id IS NULL
            AND o.client_order_id = b.client_order_id)
        ))
        OR (b.protection IN ('Oco','EquityShortOco') AND o.order_type = 'LIMIT'
          AND o.parent_broker_order_id IS NULL AND o.client_order_id = b.client_order_id)
      )
  ), coverage AS (
    SELECT cycle_id, symbol, side, at, until, available, status = 'NEW' AS confirmed
    FROM versions WHERE (protection IS NULL OR order_type = 'STOP_LIMIT') AND status IN ('NEW','PARTIALLY_FILLED')
    UNION ALL
    -- PENDING also represents suspended and unaccepted orders. A held OCO child needs its own
    -- live closing parent and covers only the quantity they have in common while both are active.
    SELECT s.cycle_id, s.symbol, s.side, greatest(s.at, p.at), least(s.until, p.until),
      least(s.available, p.available), p.status = 'NEW'
    FROM versions s JOIN versions p USING (cycle_id, symbol, side, intent_id)
    WHERE s.protection IN ('Oco','EquityShortOco') AND s.order_type = 'STOP_LIMIT' AND s.status = 'PENDING'
      AND p.broker_order_id = s.parent_broker_order_id AND p.order_type = 'LIMIT'
      AND p.status IN ('NEW','PARTIALLY_FILLED')
  ), events AS (
    SELECT cycle_id, symbol, side, at,
      protection IS NOT NULL AND order_type = 'STOP_LIMIT' AND status = 'CANCELED' AS released, 0 AS delta
    FROM versions
    UNION ALL
    SELECT k.cycle_id, k.symbol, k.side, e.occurred_at, false,
      CASE WHEN f.side = k.side THEN -f.quantity_atoms ELSE f.quantity_atoms END
    FROM (SELECT DISTINCT cycle_id, symbol, side FROM versions
      WHERE order_type = 'STOP_LIMIT' AND status = 'CANCELED') k
    JOIN book b USING (cycle_id, symbol)
    JOIN fills f USING (account_id, intent_id, symbol)
    JOIN broker_events e USING (account_id, event_id)
    WHERE e.observed_at <= CURRENT_TIMESTAMP
  ), balances AS (
    -- Apply fills at the candidate clock before asking whether its remaining size covers the book.
    SELECT cycle_id, symbol, side, at, bool_or(released) AS released,
      sum(sum(delta)) OVER (PARTITION BY cycle_id, symbol, side ORDER BY at) AS held
    FROM events GROUP BY cycle_id, symbol, side, at
  ), states AS (
    -- A release must postdate the last flat balance. Record both edges of each uncovered interval.
    SELECT b.cycle_id, b.symbol, b.side, b.at,
      count(c.at) = 0 AND
        coalesce(max(b.at) FILTER (WHERE b.released AND b.held > 0) OVER history, '-infinity')
        > coalesce(max(b.at) FILTER (WHERE b.held <= 0) OVER history, '-infinity') AS missing,
      bool_or(c.confirmed AND c.at = b.at) AS confirmed
    FROM balances b LEFT JOIN coverage c ON c.cycle_id = b.cycle_id AND c.symbol = b.symbol AND c.side = b.side
      AND c.at <= b.at AND b.at < c.until AND c.available >= b.held AND b.held > 0
    GROUP BY b.cycle_id, b.symbol, b.side, b.at, b.released, b.held
    WINDOW history AS (PARTITION BY b.cycle_id, b.symbol, b.side ORDER BY b.at)
  ), changes AS (
    SELECT *, lag(missing, 1, false) OVER (PARTITION BY cycle_id, symbol, side ORDER BY at) AS previous
    FROM states
  ), intervals AS (
    SELECT *, lead(at) OVER history AS ended_at, lead(confirmed) OVER history AS restored
    FROM changes WHERE missing IS DISTINCT FROM previous
    WINDOW history AS (PARTITION BY cycle_id, symbol, side ORDER BY at)
  )
  SELECT jsonb_build_object(
    'awaitingMs', coalesce(max(floor(extract(epoch FROM CURRENT_TIMESTAMP - at) * 1000))
      FILTER (WHERE ended_at IS NULL AND (
        NOT EXISTS (SELECT 1 FROM latest_position_snapshot WHERE observed_at > i.at)
        OR EXISTS (SELECT 1 FROM current_positions p WHERE p.symbol = i.symbol
          AND CASE WHEN i.side = 'SELL' THEN p.quantity_atoms > 0 ELSE p.quantity_atoms < 0 END)
      )), 0),
    'confirmedMs', coalesce(max(floor(extract(epoch FROM ended_at - at) * 1000))
      FILTER (WHERE restored AND ended_at >= CURRENT_TIMESTAMP - interval '2 minutes'), 0)
  ) FROM intervals i WHERE missing
`

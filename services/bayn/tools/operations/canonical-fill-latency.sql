-- psql -X -v source_revision=<verified deployed SHA> -v start_at=<UTC> -v end_at=<UTC> \
--   -f tools/operations/canonical-fill-latency.sql
-- Read-only account-scoped evidence. Verify the deployed revision covered the entire window separately:
-- broker_events do not retain a per-event build revision. Order history timestamps are NOT fill clocks.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL timezone = 'UTC';
SELECT (:'source_revision' ~ '^[a-f0-9]{40}$'
  AND :'start_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
  AND :'end_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
  AND :'end_at'::timestamptz > :'start_at'::timestamptz
  AND :'end_at'::timestamptz - :'start_at'::timestamptz <= interval '1 hour'
  AND :'end_at'::timestamptz <= transaction_timestamp()) AS valid_window \gset
\if :valid_window
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'Invalid revision or window: require a full SHA and a completed window of at most one hour';
  END $$;
\endif

WITH scope AS MATERIALIZED (
  SELECT account_id FROM broker_observations WHERE source_revision = :'source_revision'
), events AS MATERIALIZED (
  SELECT event.event_id, event.source_event_id, event.source_sequence, event.account_id, event.occurred_at, event.observed_at,
    fill.fill_id, fill.broker_order_id, fill.intent_id,
    intent.cycle_id,
    cycle.state AS cycle_state,
    CASE WHEN cycle.state = 'COMPLETED' THEN cycle.terminal_at ELSE NULL END AS cycle_completed_at,
    cycle.terminal_at AS cycle_terminal_at,
    transaction.transaction_id, transaction.ledger_plan_hash,
    receipt.receipt_id, receipt.recorded_at, receipt.transfer_ids::text[] AS transfer_ids,
    extract(epoch FROM event.observed_at - event.occurred_at) * 1000 AS latency_ms,
    extract(epoch FROM receipt.recorded_at - event.observed_at) * 1000 AS fill_to_receipt_ms,
    extract(epoch FROM receipt.recorded_at - event.occurred_at) * 1000 AS source_to_receipt_ms
  FROM broker_events AS event
  JOIN scope USING (account_id)
  LEFT JOIN fills AS fill ON fill.event_id = event.event_id
  LEFT JOIN intents AS intent ON intent.intent_id = fill.intent_id
  LEFT JOIN autonomous_cycles AS cycle ON cycle.cycle_id = intent.cycle_id
  LEFT JOIN accounting_transactions AS transaction ON transaction.broker_event_id = event.event_id
  LEFT JOIN accounting_receipts AS receipt ON receipt.broker_event_id = event.event_id
  WHERE event.event_kind = 'FILL'
    AND (SELECT count(*) FROM scope) = 1
    AND event.occurred_at >= :'start_at'::timestamptz AND event.occurred_at < :'end_at'::timestamptz
  ORDER BY event.occurred_at, event.source_sequence, event.event_id COLLATE "C"
  LIMIT 1001
), selected_cycles AS MATERIALIZED (
  SELECT DISTINCT cycle_id, account_id, cycle_state, cycle_completed_at, cycle_terminal_at
  FROM events
  WHERE cycle_id IS NOT NULL
    AND (SELECT count(*) FROM events) <= 1000
), cycle_all_fills AS MATERIALIZED (
  SELECT
    selected.cycle_id,
    selected.account_id,
    selected.cycle_state,
    selected.cycle_completed_at,
    selected.cycle_terminal_at,
    event.event_id,
    event.source_sequence,
    event.occurred_at,
    event.observed_at,
    receipt.receipt_id,
    receipt.recorded_at
  FROM selected_cycles AS selected
  JOIN intents AS intent
    ON intent.account_id = selected.account_id
    AND intent.cycle_id = selected.cycle_id
  JOIN fills AS fill
    ON fill.account_id = selected.account_id
    AND fill.intent_id = intent.intent_id
  JOIN broker_events AS event
    ON event.event_id = fill.event_id
    AND event.account_id = selected.account_id
    AND event.event_kind = 'FILL'
  LEFT JOIN accounting_receipts AS receipt
    ON receipt.broker_event_id = event.event_id
), cycle_final_fill AS (
  SELECT DISTINCT ON (cycle_id)
    cycle_id,
    account_id,
    cycle_state,
    cycle_completed_at,
    cycle_terminal_at,
    event_id AS final_fill_event_id,
    source_sequence AS final_fill_source_sequence,
    occurred_at AS final_fill_source_at,
    observed_at AS final_fill_observed_at,
    receipt_id AS final_fill_receipt_id,
    recorded_at AS final_fill_accounted_at
  FROM cycle_all_fills
  ORDER BY cycle_id, occurred_at DESC, source_sequence DESC, event_id COLLATE "C" DESC
), cycle_fill_agg AS (
  SELECT
    cycle_id,
    count(*) AS total_cycle_fills,
    count(*) FILTER (WHERE receipt_id IS NULL) AS missing_cycle_receipts,
    min(occurred_at) AS first_fill_source_at,
    min(observed_at) AS first_fill_observed_at,
    max(observed_at) AS last_cycle_fill_observed_at,
    CASE
      WHEN count(*) FILTER (WHERE receipt_id IS NULL) = 0 THEN max(recorded_at)
      ELSE NULL
    END AS all_postings_accounted_at
  FROM cycle_all_fills
  GROUP BY cycle_id
), cycle_base AS (
  SELECT
    final.*,
    agg.total_cycle_fills,
    agg.missing_cycle_receipts,
    agg.first_fill_source_at,
    agg.first_fill_observed_at,
    agg.last_cycle_fill_observed_at,
    agg.all_postings_accounted_at,
    agg.last_cycle_fill_observed_at + interval '1 hour' AS flat_search_upper_at
  FROM cycle_final_fill AS final
  JOIN cycle_fill_agg AS agg USING (cycle_id)
), cycle_confirmations AS (
  SELECT
    base.cycle_id,
    base.cycle_state,
    base.total_cycle_fills,
    base.missing_cycle_receipts,
    base.first_fill_source_at,
    base.first_fill_observed_at,
    base.final_fill_event_id,
    base.final_fill_source_sequence,
    base.final_fill_source_at,
    base.final_fill_observed_at,
    base.final_fill_receipt_id,
    base.final_fill_accounted_at,
    base.all_postings_accounted_at,
    base.cycle_completed_at,
    base.cycle_terminal_at,
    flat.snapshot_id AS account_flat_snapshot_id,
    flat.reconciliation_id AS account_flat_reconciliation_id,
    flat.snapshot_observed_at AS account_flat_snapshot_observed_at,
    flat.reconciled_at AS account_flat_confirmed_at,
    CASE
      WHEN flat.reconciled_at IS NOT NULL THEN 'CONFIRMED'
      WHEN overlap.has_overlapping_cycle OR other_fill.intervening_fill_cutoff_at IS NOT NULL
        THEN 'OVERLAPPED_OR_REENTERED'
      ELSE 'UNCONFIRMED'
    END AS account_flat_status,
    (base.cycle_completed_at IS NOT NULL
      AND base.missing_cycle_receipts = 0
      AND base.final_fill_source_at < :'end_at'::timestamptz) AS complete_in_window,
    extract(epoch FROM base.final_fill_observed_at - base.final_fill_source_at) * 1000 AS final_fill_source_to_observed_ms,
    CASE
      WHEN base.final_fill_receipt_id IS NOT NULL
        THEN extract(epoch FROM base.final_fill_accounted_at - base.final_fill_observed_at) * 1000
      ELSE NULL
    END AS final_fill_to_receipt_ms,
    CASE
      WHEN base.missing_cycle_receipts = 0
        THEN extract(epoch FROM base.all_postings_accounted_at - base.final_fill_observed_at) * 1000
      ELSE NULL
    END AS final_fill_to_all_postings_ms,
    CASE
      WHEN flat.snapshot_observed_at IS NOT NULL
        THEN extract(epoch FROM flat.snapshot_observed_at - base.final_fill_observed_at) * 1000
      ELSE NULL
    END AS final_fill_to_account_flat_snapshot_ms,
    CASE
      WHEN flat.reconciled_at IS NOT NULL
        THEN extract(epoch FROM flat.reconciled_at - base.final_fill_observed_at) * 1000
      ELSE NULL
    END AS final_fill_to_account_flat_ms,
    CASE
      WHEN base.cycle_terminal_at IS NOT NULL
        THEN extract(epoch FROM base.cycle_terminal_at - base.final_fill_observed_at) * 1000
      ELSE NULL
    END AS final_fill_to_cycle_terminal_ms,
    CASE
      WHEN base.cycle_completed_at IS NOT NULL AND base.missing_cycle_receipts = 0
        THEN extract(epoch FROM base.cycle_completed_at - base.all_postings_accounted_at) * 1000
      ELSE NULL
    END AS last_receipt_to_cycle_completion_ms,
    CASE
      WHEN base.cycle_completed_at IS NOT NULL AND flat.reconciled_at IS NOT NULL
        THEN extract(epoch FROM base.cycle_completed_at - flat.reconciled_at) * 1000
      ELSE NULL
    END AS account_flat_to_cycle_completion_ms,
    CASE
      WHEN base.cycle_completed_at IS NOT NULL AND base.missing_cycle_receipts = 0
        THEN extract(epoch FROM base.cycle_completed_at - base.final_fill_observed_at) * 1000
      ELSE NULL
    END AS final_fill_to_cycle_completion_ms
  FROM cycle_base AS base
  LEFT JOIN LATERAL (
    SELECT min(
      CASE
        WHEN (other_event.occurred_at, other_event.source_sequence, other_event.event_id COLLATE "C")
          > (base.final_fill_source_at, base.final_fill_source_sequence, base.final_fill_event_id COLLATE "C")
          THEN other_event.occurred_at
        ELSE other_event.observed_at
      END
    ) AS intervening_fill_cutoff_at
    FROM broker_events AS other_event
    LEFT JOIN fills AS other_fill_row
      ON other_fill_row.event_id = other_event.event_id
      AND other_fill_row.account_id = other_event.account_id
    LEFT JOIN intents AS other_intent
      ON other_intent.intent_id = other_fill_row.intent_id
      AND other_intent.account_id = other_event.account_id
    WHERE other_event.account_id = base.account_id
      AND other_event.event_kind = 'FILL'
      AND other_event.observed_at >= base.final_fill_source_at
      AND other_event.observed_at <= base.flat_search_upper_at
      AND (
        (other_event.occurred_at, other_event.source_sequence, other_event.event_id COLLATE "C")
          > (base.final_fill_source_at, base.final_fill_source_sequence, base.final_fill_event_id COLLATE "C")
        OR other_event.observed_at > base.last_cycle_fill_observed_at
      )
      AND other_intent.cycle_id IS DISTINCT FROM base.cycle_id
  ) AS other_fill ON true
  LEFT JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1
      FROM broker_events AS other_event
      JOIN fills AS other_fill_row
        ON other_fill_row.event_id = other_event.event_id
        AND other_fill_row.account_id = other_event.account_id
      JOIN intents AS other_intent
        ON other_intent.intent_id = other_fill_row.intent_id
        AND other_intent.account_id = other_event.account_id
      JOIN autonomous_cycles AS other_cycle
        ON other_cycle.cycle_id = other_intent.cycle_id
      WHERE other_event.account_id = base.account_id
        AND other_event.event_kind = 'FILL'
        AND other_event.observed_at >= base.first_fill_source_at
        AND other_event.observed_at <= base.last_cycle_fill_observed_at
        AND other_intent.cycle_id <> base.cycle_id
        AND (
          other_cycle.state IN ('PENDING', 'ACTIVE')
          OR EXISTS (
            SELECT 1
            FROM intents AS later_intent
            JOIN fills AS later_fill
              ON later_fill.account_id = base.account_id
              AND later_fill.intent_id = later_intent.intent_id
            JOIN broker_events AS later_event
              ON later_event.event_id = later_fill.event_id
              AND later_event.account_id = base.account_id
              AND later_event.event_kind = 'FILL'
            WHERE later_intent.account_id = base.account_id
              AND later_intent.cycle_id = other_intent.cycle_id
              AND (
                (later_event.occurred_at, later_event.source_sequence, later_event.event_id COLLATE "C")
                  > (base.final_fill_source_at, base.final_fill_source_sequence, base.final_fill_event_id COLLATE "C")
                OR later_event.observed_at > base.last_cycle_fill_observed_at
              )
          )
        )
    ) AS has_overlapping_cycle
  ) AS overlap ON true
  LEFT JOIN LATERAL (
    SELECT
      rec.reconciliation_id,
      rec.reconciled_at,
      ps.snapshot_id,
      ps.observed_at AS snapshot_observed_at
    FROM reconciliations AS rec
    JOIN position_snapshots AS ps
      ON ps.snapshot_id = rec.position_snapshot_id
      AND ps.account_id = rec.account_id
    WHERE NOT overlap.has_overlapping_cycle
      AND rec.account_id = base.account_id
      AND rec.reconciled_at >= base.last_cycle_fill_observed_at
      AND rec.reconciled_at <= base.flat_search_upper_at
      AND rec.position_snapshot_id IS NOT NULL
      AND rec.reconciled_at >= ps.observed_at
      AND rec.status = 'EXACT'
      AND rec.expected_hash = rec.observed_hash
      AND rec.discrepancies = '[]'::jsonb
      AND ps.position_count = 0
      AND ps.ingestion_order_trusted
      AND ps.observed_at >= base.last_cycle_fill_observed_at
      AND (
        other_fill.intervening_fill_cutoff_at IS NULL
        OR (
          ps.observed_at < other_fill.intervening_fill_cutoff_at
          AND rec.reconciled_at < other_fill.intervening_fill_cutoff_at
        )
      )
    ORDER BY rec.reconciled_at ASC, ps.observed_at ASC, rec.reconciliation_id COLLATE "C" ASC
    LIMIT 1
  ) AS flat ON true
), summary AS (
  SELECT count(*) AS samples, count(*) FILTER (WHERE latency_ms < 0) AS invalid_clocks,
    count(*) FILTER (WHERE fill_id IS NULL) AS missing_fills,
    count(*) FILTER (WHERE receipt_id IS NULL) AS missing_accounting_receipts,
    count(*) - count(DISTINCT (account_id, source_event_id)) AS repeated_source_identities,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS median_ms,
    percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95_ms,
    max(latency_ms) AS maximum_ms,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY fill_to_receipt_ms) AS observation_to_accounting_p50_ms,
    percentile_cont(0.95) WITHIN GROUP (ORDER BY fill_to_receipt_ms) AS observation_to_accounting_p95_ms,
    max(fill_to_receipt_ms) AS observation_to_accounting_max_ms
  FROM events
)
SELECT jsonb_build_object(
  'schemaVersion', 'bayn.canonical-fill-latency.v1',
  'queriedAt', transaction_timestamp(),
  'accountScopeRevision', :'source_revision',
  'accountId', (SELECT min(account_id) FROM scope HAVING count(*) = 1),
  'startAt', :'start_at'::timestamptz, 'endAtExclusive', :'end_at'::timestamptz,
  'status', CASE
    WHEN (SELECT count(*) FROM scope) <> 1 THEN 'UNMEASURED_ACCOUNT_SCOPE'
    WHEN samples = 0 THEN 'UNMEASURED_NO_FILLS'
    WHEN samples > 1000 THEN 'UNMEASURED_ROW_LIMIT'
    WHEN invalid_clocks > 0 OR missing_fills > 0 THEN 'INVALID_EVIDENCE'
    ELSE 'MEASURED' END,
  'summary', to_jsonb(summary),
  'cycleConfirmations', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'cycleId', cycle_id,
      'cycleState', cycle_state,
      'totalCycleFills', total_cycle_fills,
      'missingCycleReceipts', missing_cycle_receipts,
      'completeInWindow', complete_in_window,
      'firstFillSourceAt', first_fill_source_at,
      'firstFillObservedAt', first_fill_observed_at,
      'finalFillEventId', final_fill_event_id,
      'finalFillSourceSequence', final_fill_source_sequence::text,
      'finalFillSourceAt', final_fill_source_at,
      'finalFillObservedAt', final_fill_observed_at,
      'finalFillReceiptId', final_fill_receipt_id,
      'finalFillAccountedAt', final_fill_accounted_at,
      'allPostingsAccountedAt', all_postings_accounted_at,
      'accountFlatStatus', account_flat_status,
      'accountFlatSnapshotId', account_flat_snapshot_id,
      'accountFlatReconciliationId', account_flat_reconciliation_id,
      'accountFlatSnapshotObservedAt', account_flat_snapshot_observed_at,
      'accountFlatConfirmedAt', account_flat_confirmed_at,
      'cycleCompletedAt', cycle_completed_at,
      'cycleTerminalAt', cycle_terminal_at,
      'finalFillSourceToObservedMs', final_fill_source_to_observed_ms,
      'finalFillToReceiptMs', final_fill_to_receipt_ms,
      'finalFillToAllPostingsMs', final_fill_to_all_postings_ms,
      'finalFillToAccountFlatSnapshotMs', final_fill_to_account_flat_snapshot_ms,
      'finalFillToAccountFlatMs', final_fill_to_account_flat_ms,
      'finalFillToCycleTerminalMs', final_fill_to_cycle_terminal_ms,
      'lastReceiptToCycleCompletionMs', last_receipt_to_cycle_completion_ms,
      'accountFlatToCycleCompletionMs', account_flat_to_cycle_completion_ms,
      'finalFillToCycleCompletionMs', final_fill_to_cycle_completion_ms
    ) ORDER BY final_fill_observed_at, final_fill_source_at, final_fill_source_sequence, cycle_id)
    FROM cycle_confirmations
  ), '[]'::jsonb),
  'unmeasuredSegments', jsonb_build_array(
    'provider_publication', 'notification_to_fill_identity', 'durable_wake_to_capture_identity',
    'exclusive_owner_wait', 'per_fill_quota_wait', 'per_fill_materialization',
    'missing_provider_events', 'per_event_source_revision', 'independent_ledger_readback',
    'per_symbol_flat_exposure', 'broker_side_flat_timestamp'
  ),
  'events', CASE WHEN samples BETWEEN 1 AND 1000 THEN (
    SELECT jsonb_agg(jsonb_build_object(
      'eventId', event_id, 'sourceEventId', source_event_id, 'sourceSequence', source_sequence::text, 'fillId', fill_id,
      'brokerOrderId', broker_order_id, 'cycleId', cycle_id,
      'sourceAt', occurred_at, 'firstObservedAt', observed_at,
      'transactionId', transaction_id, 'ledgerPlanHash', ledger_plan_hash,
      'receiptId', receipt_id, 'accountedAt', recorded_at, 'transferIds', transfer_ids,
      'fillToReceiptMs', fill_to_receipt_ms, 'sourceToReceiptMs', source_to_receipt_ms
    ) ORDER BY occurred_at, source_sequence, event_id COLLATE "C") FROM events
  ) ELSE '[]'::jsonb END
) FROM summary;
COMMIT;

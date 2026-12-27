import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  // The successor commits to the reviewed request, held generation, version and reconciliation ID.
  // This migration changes no authority row. Normal OBSERVE settlement and lineage checks still apply.
  yield* sql`
    CREATE FUNCTION paper_fee_recovery_2006_eligible(held authority_state, successor text)
    RETURNS boolean LANGUAGE sql STABLE AS $guard$
    SELECT EXISTS (
      SELECT 1
      FROM authority_generations g
      JOIN reconciliations trip ON trip.account_id = g.account_id
      JOIN account_snapshots original ON original.event_id = trip.account_event_id AND original.account_id = g.account_id
      JOIN LATERAL (
        SELECT * FROM reconciliations WHERE account_id = g.account_id
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1
      ) latest ON true
      JOIN account_snapshots settled ON settled.event_id = latest.account_event_id AND settled.account_id = g.account_id
      JOIN broker_events event ON event.event_id = settled.event_id
      JOIN position_snapshots positions ON positions.snapshot_id = latest.position_snapshot_id AND positions.account_id = g.account_id
      WHERE held.version = 2006 AND held.maximum = 'OBSERVE' AND held.effective = 'OBSERVE' AND held.kill_state = 'ACTIVE'
        AND held.generation_hash = 'e5c4f69f351df391be18f300567f1eaa1dede32b28a01894231adb1213edb7d7'
        AND successor = '6160f6a01eddd81c26b2da9c582469e485c247ee169e303eaeb57dec2bdfee8b'
        AND g.generation_hash = held.generation_hash AND g.authority_version = 2005
        AND g.broker_environment = 'sandbox' AND g.broker_provider = 'alpaca'
        AND trip.reconciliation_id = 'cf9a4fb90ac94c80dadf4d702be8e6fd9e557e19c799fd4595b97337a9097f80'
        AND trip.content_hash = 'c72023686598c215d81bb01d803ae13f20f3c40e28280b7dad57611023a860b8'
        AND held.reason = 'reconciliation discrepancy ' || trip.reconciliation_id
        AND trip.reconciled_at = held.updated_at AND trip.status = 'DISCREPANCY'
        AND jsonb_array_length(trip.discrepancies) = 1 AND trip.discrepancies #>> '{0,kind}' = 'CASH'
        AND original.currency = 'USD' AND settled.currency = 'USD'
        AND original.cash_micros::text = trip.discrepancies #>> '{0,observed}'
        AND settled.cash_micros::text = trip.discrepancies #>> '{0,expected}'
        AND original.cash_micros - settled.cash_micros = 8140000 AND settled.status = 'ACTIVE'
        AND latest.status = 'EXACT' AND latest.reconciled_at > trip.reconciled_at
        AND latest.expected_hash = latest.observed_hash AND latest.discrepancies = '[]'::jsonb
        AND latest.reconciled_at BETWEEN statement_timestamp() - interval '60 seconds' AND statement_timestamp()
        AND event.observed_at BETWEEN statement_timestamp() - interval '60 seconds' AND latest.reconciled_at
        AND positions.observed_at BETWEEN statement_timestamp() - interval '60 seconds' AND latest.reconciled_at
        AND positions.position_count = 0 AND positions.ingestion_order_trusted
        AND NOT EXISTS (SELECT 1 FROM autonomous_cycles WHERE account_id = g.account_id AND state IN ('PENDING','ACTIVE'))
        AND (
          SELECT count(DISTINCT fee.content_hash) = 2 AND sum(fee.net_amount_micros) = -8140000
          FROM broker_fee_accounting fee
          JOIN broker_fee_posting_acknowledgements ack
            ON ack.account_id = fee.account_id AND ack.source_kind = 'ACTIVITY'
            AND ack.source_id = fee.activity_id AND ack.ledger_plan_hash = fee.ledger_plan_hash
          WHERE fee.account_id = g.account_id AND fee.first_observed_at <= trip.reconciled_at
            AND fee.posted_at BETWEEN trip.reconciled_at AND ack.acknowledged_at
            AND ack.acknowledged_at < latest.reconciled_at
            AND (fee.content_hash, fee.net_amount_micros) IN (
              ('fcf1974faef6d642e1ca5fe3fed65a9e83f3d1fb9bdcdadf76c3f53f867184e5', -8100000),
              ('1d8110e583b5ba9299acc0688bc5a8b8fbd001a3577feea3b5fe9fea6c98ee01', -40000)
            )
        )
    )
    $guard$
  `

  yield* sql`
    DO $migration$
    DECLARE
      definition text := pg_get_functiondef('enforce_authority_transition()'::regprocedure);
      previous constant text := $old$AND OLD.reason = 'reconciliation pass incomplete'$old$;
      replacement constant text := $new$AND (
              OLD.reason = 'reconciliation pass incomplete'
              OR paper_fee_recovery_2006_eligible(OLD, NEW.generation_hash)
            )$new$;
    BEGIN
      IF length(definition) - length(replace(definition, previous, '')) <> length(previous) THEN
        RAISE EXCEPTION 'expected exactly one OBSERVE incomplete reconciliation guard' USING ERRCODE = '55000';
      END IF;
      EXECUTE replace(definition, previous, replacement);
    END $migration$
  `
})

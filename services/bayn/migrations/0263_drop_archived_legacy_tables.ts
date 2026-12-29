import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * Drops 9 unreferenced legacy tables after verified cold archival to private Ceph RGW
 * (see `services/bayn/tools/operations/legacy-db-and-pvc-archive-2026-12-22.sha256`,
 * SHA-256 `3a0afcece356773381bbd8726cc541121b916fe651f95d69d6164cea23824470`).
 *
 * Fail-closed ceiling checks guarantee the cutover aborts if any retired table
 * received unarchived writes beyond the exact verified row counts captured on 2026-12-22.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '5s'`
  yield* sql`LOCK TABLE intraday_archive_availability, lifecycle_commands,
    broker_notification_receipts, evaluation_events, research_capture_chunks,
    evaluation_artifacts, gate_outcomes, research_capture_seals, status_history
    IN ACCESS EXCLUSIVE MODE`
  yield* sql`DO $cutover$ BEGIN
    IF (SELECT count(*) FROM intraday_archive_availability) > 13115
      OR (SELECT count(*) FROM lifecycle_commands) > 5829
      OR (SELECT count(*) FROM broker_notification_receipts) > 4355
      OR (SELECT count(*) FROM evaluation_events) > 3488
      OR (SELECT count(*) FROM research_capture_chunks) > 234
      OR (SELECT count(*) FROM evaluation_artifacts) > 102
      OR (SELECT count(*) FROM gate_outcomes) > 42
      OR (SELECT count(*) FROM research_capture_seals) > 13
      OR (SELECT count(*) FROM status_history) > 12
    THEN
      RAISE EXCEPTION 'archived legacy table drop aborted: unarchived rows exceed verified 2026-12-22 archive ceilings'
        USING ERRCODE = '55000';
    END IF;
  END $cutover$`
  yield* sql`DROP TABLE research_capture_seals, research_capture_chunks,
    evaluation_artifacts, evaluation_events, gate_outcomes, status_history,
    lifecycle_commands, broker_notification_receipts, intraday_archive_availability`
  yield* sql`DROP FUNCTION IF EXISTS enforce_lifecycle_command_transition(),
    research_capture_append_boundary()`
})

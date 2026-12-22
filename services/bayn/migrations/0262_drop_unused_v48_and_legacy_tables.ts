import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '5s'`
  yield* sql`LOCK TABLE v48_shadow_history, v48_shadow_cuts, v48_shadow_inferences,
    v48_shadow_decisions, v48_shadow_be30, qualification_trials, evaluation_runs
    IN ACCESS EXCLUSIVE MODE`
  yield* sql`DO $cutover$ BEGIN
    IF EXISTS (SELECT 1 FROM v48_shadow_history)
      OR EXISTS (SELECT 1 FROM v48_shadow_cuts)
      OR EXISTS (SELECT 1 FROM v48_shadow_inferences)
      OR EXISTS (SELECT 1 FROM v48_shadow_decisions)
      OR EXISTS (SELECT 1 FROM v48_shadow_be30)
      OR EXISTS (SELECT 1 FROM qualification_trials)
    THEN
      RAISE EXCEPTION 'retired v48 and legacy qualification table drop requires empty retired tables'
        USING ERRCODE = '55000';
    END IF;
  END $cutover$`
  yield* sql`DROP TRIGGER IF EXISTS burn_completed_evaluation ON evaluation_runs`
  yield* sql`DROP FUNCTION IF EXISTS burn_completed_evaluation()`
  yield* sql`DROP TABLE v48_shadow_be30, v48_shadow_decisions, v48_shadow_inferences,
    v48_shadow_cuts, v48_shadow_history, qualification_trials`
  yield* sql`DROP FUNCTION IF EXISTS enforce_v48_shadow_decision_be30_commit(),
    enforce_v48_shadow_be30_insert(),
    enforce_v48_shadow_decision_insert(),
    enforce_v48_shadow_inference_insert(),
    enforce_v48_shadow_cut_insert(),
    enforce_v48_shadow_history_insert()`
})

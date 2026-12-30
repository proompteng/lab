import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DO $migration$
  DECLARE
    definition text := pg_get_functiondef('enforce_autonomous_cycle_lifecycle()'::regprocedure);
    anchor text := $case$WHEN 'INSUFFICIENT_BUYING_POWER' THEN 'BLOCKED_RISK'$case$;
  BEGIN
    IF cardinality(string_to_array(definition, anchor)) <> 2
      OR strpos(definition, 'INSUFFICIENT_BUY_LIQUIDITY') > 0
      OR strpos(definition, 'INSUFFICIENT_SELL_LIQUIDITY') > 0 THEN
      RAISE EXCEPTION 'unexpected target plan block mapping in autonomous cycle lifecycle' USING ERRCODE = '55000';
    END IF;
    EXECUTE replace(definition, anchor, $cases$WHEN 'INSUFFICIENT_BUY_LIQUIDITY' THEN 'BLOCKED_RISK'
                  WHEN 'INSUFFICIENT_SELL_LIQUIDITY' THEN 'BLOCKED_RISK'
                  WHEN 'INSUFFICIENT_BUYING_POWER' THEN 'BLOCKED_RISK'$cases$);
  END $migration$`
})

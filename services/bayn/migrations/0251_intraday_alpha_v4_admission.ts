import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * Admit bayn.intraday-alpha-policy.v4 (ResearchStrategyEngine.IntradayAlphaV4) across durable
 * authority, observation, baseline-preparation, qualification-registration, and protection guards
 * without altering active v50 authority or rewriting historical rows.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DO $migration$
    DECLARE
      definition text;
      constraint_row record;

    BEGIN
      FOR constraint_row IN SELECT conrelid::regclass AS relation, conname AS name, pg_get_constraintdef(oid) AS ddl
        FROM pg_constraint
        WHERE (conrelid = 'authority_generations'::regclass AND conname IN (
          'authority_generations_strategy_parameter_schema_version_check',
          'authority_generations_strategy_contract_check'
        ))
      LOOP
        IF strpos(constraint_row.ddl, '''bayn.intraday-alpha-policy.v3''::text') = 0
            OR strpos(constraint_row.ddl, '''bayn.intraday-alpha-policy.v4''') > 0 THEN
          RAISE EXCEPTION 'unexpected intraday-alpha v4 authority constraint predecessor: %', constraint_row.name
            USING ERRCODE = '55000';
        END IF;
        definition := replace(constraint_row.ddl, ' NOT VALID', '');
        definition := replace(
          definition,
          '''bayn.intraday-alpha-policy.v3''::text',
          '''bayn.intraday-alpha-policy.v3''::text, ''bayn.intraday-alpha-policy.v4''::text'
        );
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s NOT VALID',
          constraint_row.relation, constraint_row.name, constraint_row.name, definition);
      END LOOP;

      SELECT pg_get_constraintdef(oid) INTO STRICT definition
        FROM pg_constraint
        WHERE conrelid = 'intraday_candidate_observations'::regclass
          AND conname = 'intraday_candidate_observations_check';
      IF strpos(definition, '''bayn.intraday-alpha-observation.v3''::text') = 0
          OR strpos(definition, '''bayn.intraday-alpha-observation.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 observation constraint predecessor' USING ERRCODE = '55000';
      END IF;
      definition := replace(definition, ' NOT VALID', '');
      definition := replace(
        definition,
        '''bayn.intraday-alpha-observation.v3''::text',
        '''bayn.intraday-alpha-observation.v3''::text, ''bayn.intraday-alpha-observation.v4''::text'
      );
      EXECUTE 'ALTER TABLE intraday_candidate_observations DROP CONSTRAINT intraday_candidate_observations_check, '
        || 'ADD CONSTRAINT intraday_candidate_observations_check ' || definition || ' NOT VALID';

      definition := pg_get_functiondef('enforce_entry_policy_identity()'::regprocedure);
      IF strpos(definition, '''bayn.intraday-alpha-policy.v3''') = 0
          OR strpos(definition, '''bayn.intraday-alpha-policy.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 entry policy guard predecessor' USING ERRCODE = '55000';
      END IF;
      EXECUTE replace(
        definition,
        '''bayn.intraday-alpha-policy.v3''',
        '''bayn.intraday-alpha-policy.v3'', ''bayn.intraday-alpha-policy.v4'''
      );

      definition := pg_get_functiondef('enforce_strategy_protection_plan()'::regprocedure);
      IF strpos(definition, $old$'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3'$old$) = 0
          OR strpos(definition, $old$root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v3'$old$) = 0
          OR strpos(definition, '''bayn.intraday-alpha-target.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 protection guard predecessor' USING ERRCODE = '55000';
      END IF;
      definition := replace(
        definition,
        $old$'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3'$old$,
        $new$'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4'$new$
      );
      definition := replace(
        definition,
        $old$root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v3'$old$,
        $new$(root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v3'
          OR (root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v4'
            AND root #>> '{strategyDecision,phase}' = 'NOISE_AREA_TREND'))$new$
      );
      EXECUTE definition;

      SELECT pg_get_functiondef('system_strategy_bound_registration_valid(json)'::regprocedure) INTO STRICT definition;
      IF strpos(definition, $old$WHEN 'INTRADAY_ALPHA_V3' THEN 'bayn.intraday-alpha-policy.v3'$old$) = 0
          OR strpos(definition, $old$'JEV_V44','INTRADAY_ALPHA_V2','INTRADAY_ALPHA_V3'$old$) = 0
          OR strpos(definition, '''INTRADAY_ALPHA_V4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 strategy-bound registration validator' USING ERRCODE = '55000';
      END IF;
      definition := replace(
        definition,
        $old$WHEN 'INTRADAY_ALPHA_V3' THEN 'bayn.intraday-alpha-policy.v3'$old$,
        $new$WHEN 'INTRADAY_ALPHA_V3' THEN 'bayn.intraday-alpha-policy.v3'
             WHEN 'INTRADAY_ALPHA_V4' THEN 'bayn.intraday-alpha-policy.v4'$new$
      );
      EXECUTE replace(
        definition,
        $old$'JEV_V44','INTRADAY_ALPHA_V2','INTRADAY_ALPHA_V3'$old$,
        $new$'JEV_V44','INTRADAY_ALPHA_V2','INTRADAY_ALPHA_V3','INTRADAY_ALPHA_V4'$new$
      );

      SELECT pg_get_functiondef('enqueue_alpha_observation_evidence()'::regprocedure) INTO STRICT definition;
      IF strpos(definition, $old$NOT IN ('bayn.intraday-alpha-observation.v2','bayn.intraday-alpha-observation.v3')$old$) = 0
          OR strpos(definition, $old$CASE NEW.payload->>'schemaVersion' WHEN 'bayn.intraday-alpha-observation.v3'$old$) = 0
          OR strpos(definition, '''bayn.intraday-alpha-observation.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 observation enqueue guard' USING ERRCODE = '55000';
      END IF;
      definition := replace(
        definition,
        $old$NOT IN ('bayn.intraday-alpha-observation.v2','bayn.intraday-alpha-observation.v3')$old$,
        $new$NOT IN ('bayn.intraday-alpha-observation.v2','bayn.intraday-alpha-observation.v3','bayn.intraday-alpha-observation.v4')$new$
      );
      EXECUTE replace(
        definition,
        $old$CASE NEW.payload->>'schemaVersion' WHEN 'bayn.intraday-alpha-observation.v3'$old$,
        $new$CASE NEW.payload->>'schemaVersion' WHEN 'bayn.intraday-alpha-observation.v4' THEN 'INTRADAY_ALPHA_V4' WHEN 'bayn.intraday-alpha-observation.v3'$new$
      );

      SELECT pg_get_functiondef('guard_alpha_observation_witness()'::regprocedure) INTO STRICT definition;
      IF strpos(definition, $old$observation.payload->>'schemaVersion' IN ('bayn.intraday-alpha-observation.v2','bayn.intraday-alpha-observation.v3')$old$) = 0
          OR strpos(definition, '''bayn.intraday-alpha-observation.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 observation witness guard' USING ERRCODE = '55000';
      END IF;
      EXECUTE replace(
        definition,
        $old$observation.payload->>'schemaVersion' IN ('bayn.intraday-alpha-observation.v2','bayn.intraday-alpha-observation.v3')$old$,
        $new$observation.payload->>'schemaVersion' IN ('bayn.intraday-alpha-observation.v2','bayn.intraday-alpha-observation.v3','bayn.intraday-alpha-observation.v4')$new$
      );

      SELECT conname AS name, pg_get_constraintdef(oid) AS ddl INTO STRICT constraint_row
        FROM pg_constraint WHERE conrelid = 'intraday_alpha_baseline_preparations'::regclass
          AND strpos(pg_get_constraintdef(oid), '''bayn.intraday-alpha-policy.v3''::text') > 0;
      IF strpos(constraint_row.ddl, '''bayn.intraday-alpha-policy.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 baseline preparation constraint predecessor' USING ERRCODE = '55000';
      END IF;
      EXECUTE format('ALTER TABLE intraday_alpha_baseline_preparations DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
        constraint_row.name, constraint_row.name, replace(
          constraint_row.ddl,
          $old$'bayn.intraday-alpha-policy.v2'::text, 'bayn.intraday-alpha-policy.v3'::text$old$,
          $new$'bayn.intraday-alpha-policy.v2'::text, 'bayn.intraday-alpha-policy.v3'::text, 'bayn.intraday-alpha-policy.v4'::text$new$
        ));

      SELECT pg_get_functiondef('enqueue_alpha_baseline_evidence()'::regprocedure) INTO STRICT definition;
      IF strpos(definition, $old$IN ('INTRADAY_ALPHA_V2','INTRADAY_ALPHA_V3')$old$) = 0
          OR strpos(definition, '''INTRADAY_ALPHA_V4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 baseline enqueue guard' USING ERRCODE = '55000';
      END IF;
      EXECUTE replace(
        definition,
        $old$IN ('INTRADAY_ALPHA_V2','INTRADAY_ALPHA_V3')$old$,
        $new$IN ('INTRADAY_ALPHA_V2','INTRADAY_ALPHA_V3','INTRADAY_ALPHA_V4')$new$
      );

      SELECT pg_get_functiondef('guard_alpha_baseline_preparation()'::regprocedure) INTO STRICT definition;
      IF strpos(definition, $old$AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'prevClose'])::numeric > 0$old$) = 0
          OR strpos(definition, '''bayn.intraday-alpha-policy.v4''') > 0 THEN
        RAISE EXCEPTION 'unexpected intraday-alpha v4 baseline preparation guard' USING ERRCODE = '55000';
      END IF;
      EXECUTE replace(
        definition,
        $old$AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'prevClose'])::numeric > 0$old$,
        $new$AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'prevClose'])::numeric > 0
            AND (source #>> '{policy,schemaVersion}' <> 'bayn.intraday-alpha-policy.v4'
              OR (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'prev2Close'])::numeric > 0)$new$
      );
    END $migration$`
  yield* sql`CREATE INDEX intraday_candidate_observations_alpha_v4_window
    ON intraday_candidate_observations (
      cycle_id, (payload #>> '{portfolio,purpose}'), (payload #>> '{manifest,rangeEndAt}')
    ) WHERE payload ->> 'schemaVersion' = 'bayn.intraday-alpha-observation.v4'`
  yield* sql`CREATE INDEX intraday_candidate_observations_alpha_v4_entry_window
    ON intraday_candidate_observations (
      (payload #>> '{portfolio,purpose}'), (payload #>> '{manifest,rangeEndAt}') DESC, cycle_id
    ) WHERE payload ->> 'schemaVersion' = 'bayn.intraday-alpha-observation.v4'`
})

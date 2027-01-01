import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Wave 13 critical-path PostgreSQL optimizations:
// 1. NY-session covering index on accounting_transactions for daily notional queries.
// 2. Partial index on mutation_events for SESSION_DRAWDOWN_HALTED checks.
// 3. Trigger-maintained valuation_session_drawdowns summary (eliminates O(N^2) daily
//    window scans in sessionDrawdownQuery on steady-state passes).
// 4. Trigger-maintained intent_mutation_summary + intents(account_id, updated_at DESC)
//    index (cuts unknownMutationCount from full-history LATERAL scan to O(active intents)).
// 5. Track jev_be30_commands in reconciliation_account_revisions so readIntentsFingerprint
//    avoids full-scanning intents on every reconciliation and source-event projection pass.
// 6. Denormalize authority_generation_hash, plan_schema_version, observed_at_text, and
//    expires_at_text onto jev_batch_plans_unresolved so jev-inference-work queries avoid
//    scanning jev_inference_work x jev_batch_results and detoasting plan.payload.
// 7. Add native_protection_cancel_command_metadata + strategy_decision_digest and deadline
//    columns on closure/close-plan metadata tables so enforce_jev_exit_commit_deadline,
//    readProtectionEvidence, and reserveCapture avoid multi-MB JSONB TOAST detoasts.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // 1. Covering NY-session index on accounting_transactions.
  yield* sql`CREATE INDEX IF NOT EXISTS accounting_transactions_account_session_idx
    ON public.accounting_transactions (
      account_id,
      ((occurred_at AT TIME ZONE 'America/New_York')::date),
      occurred_at
    ) INCLUDE (notional_micros)`

  // 2. Partial index on mutation_events for session drawdown halts.
  yield* sql`CREATE INDEX IF NOT EXISTS mutation_events_session_drawdown_halt_idx
    ON public.mutation_events (occurred_at DESC, intent_id)
    WHERE event_type = 'SUBMIT_DENIED' AND denial_reason = 'SESSION_DRAWDOWN_HALTED'`

  // 3. Trigger-maintained O(1) running session drawdown summary for valuations.
  yield* sql`CREATE TABLE IF NOT EXISTS public.valuation_session_drawdowns (
    account_id text NOT NULL,
    trading_date date NOT NULL,
    max_as_of timestamptz NOT NULL,
    max_valuation_id text NOT NULL,
    high_water_equity_micros numeric NOT NULL,
    max_drawdown_bps_floor integer NOT NULL,
    out_of_order boolean NOT NULL DEFAULT false,
    PRIMARY KEY (account_id, trading_date)
  )`

  yield* sql`CREATE OR REPLACE FUNCTION public.maintain_valuation_session_drawdowns()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_day date;
    v_first_bps integer;
  BEGIN
    IF TG_OP = 'TRUNCATE' THEN
      TRUNCATE public.valuation_session_drawdowns;
      RETURN NULL;
    END IF;
    v_day := (NEW.as_of AT TIME ZONE 'America/New_York')::date;
    v_first_bps := CASE WHEN NEW.equity_micros <= 0 THEN 10000 ELSE 0 END;
    INSERT INTO public.valuation_session_drawdowns (
      account_id,
      trading_date,
      max_as_of,
      max_valuation_id,
      high_water_equity_micros,
      max_drawdown_bps_floor,
      out_of_order
    )
    VALUES (
      NEW.account_id,
      v_day,
      NEW.as_of,
      NEW.valuation_id,
      NEW.equity_micros,
      v_first_bps,
      false
    )
    ON CONFLICT (account_id, trading_date) DO UPDATE SET
      out_of_order = valuation_session_drawdowns.out_of_order OR NOT (
        NEW.as_of > valuation_session_drawdowns.max_as_of
        OR (
          NEW.as_of = valuation_session_drawdowns.max_as_of
          AND NEW.valuation_id COLLATE "C" > valuation_session_drawdowns.max_valuation_id COLLATE "C"
        )
      ),
      max_as_of = GREATEST(valuation_session_drawdowns.max_as_of, NEW.as_of),
      max_valuation_id = CASE
        WHEN NEW.as_of > valuation_session_drawdowns.max_as_of
          OR (
            NEW.as_of = valuation_session_drawdowns.max_as_of
            AND NEW.valuation_id COLLATE "C" > valuation_session_drawdowns.max_valuation_id COLLATE "C"
          )
        THEN NEW.valuation_id
        ELSE valuation_session_drawdowns.max_valuation_id
      END,
      high_water_equity_micros = CASE
        WHEN NOT valuation_session_drawdowns.out_of_order AND (
          NEW.as_of > valuation_session_drawdowns.max_as_of
          OR (
            NEW.as_of = valuation_session_drawdowns.max_as_of
            AND NEW.valuation_id COLLATE "C" > valuation_session_drawdowns.max_valuation_id COLLATE "C"
          )
        )
        THEN GREATEST(valuation_session_drawdowns.high_water_equity_micros, NEW.equity_micros)
        ELSE valuation_session_drawdowns.high_water_equity_micros
      END,
      max_drawdown_bps_floor = CASE
        WHEN NOT valuation_session_drawdowns.out_of_order AND (
          NEW.as_of > valuation_session_drawdowns.max_as_of
          OR (
            NEW.as_of = valuation_session_drawdowns.max_as_of
            AND NEW.valuation_id COLLATE "C" > valuation_session_drawdowns.max_valuation_id COLLATE "C"
          )
        )
        THEN GREATEST(
          valuation_session_drawdowns.max_drawdown_bps_floor,
          CASE
            WHEN NEW.equity_micros <= 0 THEN 10000
            ELSE div(
              (GREATEST(valuation_session_drawdowns.high_water_equity_micros, NEW.equity_micros) - NEW.equity_micros) * 10000,
              GREATEST(valuation_session_drawdowns.high_water_equity_micros, NEW.equity_micros)
            )::integer
          END
        )
        ELSE valuation_session_drawdowns.max_drawdown_bps_floor
      END;
    RETURN NULL;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.maintain_valuation_session_drawdowns() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS valuation_session_drawdowns_insert ON public.valuations`
  yield* sql`CREATE TRIGGER valuation_session_drawdowns_insert
    AFTER INSERT ON public.valuations
    FOR EACH ROW EXECUTE FUNCTION public.maintain_valuation_session_drawdowns()`
  yield* sql`DROP TRIGGER IF EXISTS valuation_session_drawdowns_truncate ON public.valuations`
  yield* sql`CREATE TRIGGER valuation_session_drawdowns_truncate
    AFTER TRUNCATE ON public.valuations
    FOR EACH STATEMENT EXECUTE FUNCTION public.maintain_valuation_session_drawdowns()`

  // Backfill recent sessions so live passes hit the summary immediately without scanning historical months.
  yield* sql`WITH recent_marks AS (
      SELECT
        account_id,
        (as_of AT TIME ZONE 'America/New_York')::date AS trading_date,
        as_of,
        valuation_id,
        equity_micros,
        max(equity_micros) OVER (
          PARTITION BY account_id, (as_of AT TIME ZONE 'America/New_York')::date
          ORDER BY as_of, valuation_id COLLATE "C"
          ROWS UNBOUNDED PRECEDING
        ) AS high_water,
        row_number() OVER (
          PARTITION BY account_id, (as_of AT TIME ZONE 'America/New_York')::date
          ORDER BY as_of DESC, valuation_id COLLATE "C" DESC
        ) AS rev_rn
      FROM public.valuations
      WHERE (as_of AT TIME ZONE 'America/New_York')::date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'America/New_York')::date - 2)
    )
    INSERT INTO public.valuation_session_drawdowns (
      account_id,
      trading_date,
      max_as_of,
      max_valuation_id,
      high_water_equity_micros,
      max_drawdown_bps_floor,
      out_of_order
    )
    SELECT
      account_id,
      trading_date,
      max(as_of),
      max(valuation_id) FILTER (WHERE rev_rn = 1),
      max(high_water),
      max(
        CASE
          WHEN equity_micros <= 0 THEN 10000
          ELSE div((high_water - equity_micros) * 10000, high_water)::integer
        END
      ),
      false
    FROM recent_marks
    GROUP BY account_id, trading_date
    ON CONFLICT (account_id, trading_date) DO NOTHING`

  // 4. Trigger-maintained intent_mutation_summary + updated_at index for O(active) unknownMutationCount.
  yield* sql`CREATE INDEX IF NOT EXISTS intents_account_updated_at_idx
    ON public.intents (account_id, updated_at DESC)`

  yield* sql`CREATE TABLE IF NOT EXISTS public.intent_mutation_summary (
    intent_id text PRIMARY KEY
      REFERENCES public.intents (intent_id)
      ON DELETE CASCADE,
    account_id text NOT NULL,
    latest_operation text NOT NULL,
    latest_event_type text NOT NULL,
    latest_sequence integer NOT NULL,
    max_occurred_at timestamptz NOT NULL,
    is_unknown_tip boolean NOT NULL
  )`

  yield* sql`CREATE INDEX IF NOT EXISTS intent_mutation_summary_account_max_occurred_idx
    ON public.intent_mutation_summary (account_id, max_occurred_at DESC)`
  yield* sql`CREATE INDEX IF NOT EXISTS intent_mutation_summary_unknown_tip_idx
    ON public.intent_mutation_summary (account_id)
    WHERE is_unknown_tip`

  yield* sql`CREATE OR REPLACE FUNCTION public.is_unknown_mutation_event_type(p_event_type text)
  RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  AS $fn$
    SELECT p_event_type IN (
      'SUBMIT_STARTED',
      'SUBMIT_UNKNOWN',
      'RECOVERY_NOT_FOUND',
      'RECOVERY_UNKNOWN',
      'CANCEL_STARTED',
      'CANCEL_ACCEPTED',
      'CANCEL_UNKNOWN'
    )
  $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION public.refresh_intent_mutation_summary(p_intent_id text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_account_id text;
    v_latest_operation text;
    v_latest_event_type text;
    v_latest_sequence integer;
    v_max_occurred_at timestamptz;
  BEGIN
    SELECT account_id INTO v_account_id FROM public.intents WHERE intent_id = p_intent_id;
    IF v_account_id IS NULL THEN
      DELETE FROM public.intent_mutation_summary WHERE intent_id = p_intent_id;
      RETURN;
    END IF;
    SELECT
      latest.operation,
      latest.event_type,
      latest.sequence,
      agg.max_occurred_at
    INTO
      v_latest_operation,
      v_latest_event_type,
      v_latest_sequence,
      v_max_occurred_at
    FROM (
      SELECT max(occurred_at) AS max_occurred_at
      FROM public.mutation_events
      WHERE intent_id = p_intent_id
    ) AS agg
    JOIN LATERAL (
      SELECT operation, event_type, sequence
      FROM public.mutation_events
      WHERE intent_id = p_intent_id
      ORDER BY CASE operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, sequence DESC
      LIMIT 1
    ) AS latest ON agg.max_occurred_at IS NOT NULL;

    IF v_latest_operation IS NULL THEN
      DELETE FROM public.intent_mutation_summary WHERE intent_id = p_intent_id;
      RETURN;
    END IF;

    INSERT INTO public.intent_mutation_summary (
      intent_id,
      account_id,
      latest_operation,
      latest_event_type,
      latest_sequence,
      max_occurred_at,
      is_unknown_tip
    )
    VALUES (
      p_intent_id,
      v_account_id,
      v_latest_operation,
      v_latest_event_type,
      v_latest_sequence,
      v_max_occurred_at,
      public.is_unknown_mutation_event_type(v_latest_event_type)
    )
    ON CONFLICT (intent_id) DO UPDATE SET
      account_id = EXCLUDED.account_id,
      latest_operation = EXCLUDED.latest_operation,
      latest_event_type = EXCLUDED.latest_event_type,
      latest_sequence = EXCLUDED.latest_sequence,
      max_occurred_at = EXCLUDED.max_occurred_at,
      is_unknown_tip = EXCLUDED.is_unknown_tip;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.refresh_intent_mutation_summary(text) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.maintain_intent_mutation_summary()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_account_id text;
    v_new_op_rank integer;
  BEGIN
    IF TG_OP = 'TRUNCATE' THEN
      TRUNCATE public.intent_mutation_summary;
      RETURN NULL;
    END IF;
    IF TG_OP = 'INSERT' THEN
      SELECT account_id INTO v_account_id FROM public.intents WHERE intent_id = NEW.intent_id;
      IF v_account_id IS NULL THEN
        RETURN NULL;
      END IF;
      v_new_op_rank := CASE NEW.operation WHEN 'CANCEL' THEN 1 ELSE 0 END;
      INSERT INTO public.intent_mutation_summary (
        intent_id,
        account_id,
        latest_operation,
        latest_event_type,
        latest_sequence,
        max_occurred_at,
        is_unknown_tip
      )
      VALUES (
        NEW.intent_id,
        v_account_id,
        NEW.operation,
        NEW.event_type,
        NEW.sequence,
        NEW.occurred_at,
        public.is_unknown_mutation_event_type(NEW.event_type)
      )
      ON CONFLICT (intent_id) DO UPDATE SET
        latest_operation = CASE
          WHEN v_new_op_rank > (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
            OR (
              v_new_op_rank = (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
              AND NEW.sequence >= intent_mutation_summary.latest_sequence
            )
          THEN NEW.operation
          ELSE intent_mutation_summary.latest_operation
        END,
        latest_event_type = CASE
          WHEN v_new_op_rank > (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
            OR (
              v_new_op_rank = (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
              AND NEW.sequence >= intent_mutation_summary.latest_sequence
            )
          THEN NEW.event_type
          ELSE intent_mutation_summary.latest_event_type
        END,
        latest_sequence = CASE
          WHEN v_new_op_rank > (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
            OR (
              v_new_op_rank = (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
              AND NEW.sequence >= intent_mutation_summary.latest_sequence
            )
          THEN NEW.sequence
          ELSE intent_mutation_summary.latest_sequence
        END,
        is_unknown_tip = CASE
          WHEN v_new_op_rank > (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
            OR (
              v_new_op_rank = (CASE intent_mutation_summary.latest_operation WHEN 'CANCEL' THEN 1 ELSE 0 END)
              AND NEW.sequence >= intent_mutation_summary.latest_sequence
            )
          THEN public.is_unknown_mutation_event_type(NEW.event_type)
          ELSE intent_mutation_summary.is_unknown_tip
        END,
        max_occurred_at = GREATEST(intent_mutation_summary.max_occurred_at, NEW.occurred_at);
      RETURN NULL;
    END IF;
    IF TG_OP = 'DELETE' THEN
      PERFORM public.refresh_intent_mutation_summary(OLD.intent_id);
      RETURN NULL;
    END IF;
    -- UPDATE
    IF OLD.intent_id <> NEW.intent_id THEN
      PERFORM public.refresh_intent_mutation_summary(OLD.intent_id);
    END IF;
    PERFORM public.refresh_intent_mutation_summary(NEW.intent_id);
    RETURN NULL;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.maintain_intent_mutation_summary() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS intent_mutation_summary_row ON public.mutation_events`
  yield* sql`CREATE TRIGGER intent_mutation_summary_row
    AFTER INSERT OR UPDATE OR DELETE ON public.mutation_events
    FOR EACH ROW EXECUTE FUNCTION public.maintain_intent_mutation_summary()`
  yield* sql`DROP TRIGGER IF EXISTS intent_mutation_summary_truncate ON public.mutation_events`
  yield* sql`CREATE TRIGGER intent_mutation_summary_truncate
    AFTER TRUNCATE ON public.mutation_events
    FOR EACH STATEMENT EXECUTE FUNCTION public.maintain_intent_mutation_summary()`

  yield* sql`INSERT INTO public.intent_mutation_summary (
      intent_id,
      account_id,
      latest_operation,
      latest_event_type,
      latest_sequence,
      max_occurred_at,
      is_unknown_tip
    )
    SELECT
      intent.intent_id,
      intent.account_id,
      latest.operation,
      latest.event_type,
      latest.sequence,
      agg.max_occurred_at,
      public.is_unknown_mutation_event_type(latest.event_type)
    FROM public.intents AS intent
    JOIN (
      SELECT intent_id, max(occurred_at) AS max_occurred_at
      FROM public.mutation_events
      GROUP BY intent_id
    ) AS agg ON agg.intent_id = intent.intent_id
    JOIN LATERAL (
      SELECT operation, event_type, sequence
      FROM public.mutation_events AS event
      WHERE event.intent_id = intent.intent_id
      ORDER BY CASE event.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, event.sequence DESC
      LIMIT 1
    ) AS latest ON true
    ON CONFLICT (intent_id) DO NOTHING`

  // 5. Track jev_be30_commands in reconciliation_account_revisions.
  const bumpBe30 = (query: string) => `
    INSERT INTO public.reconciliation_account_revisions (account_id, table_name)
    SELECT DISTINCT account_id, 'jev_be30_commands' FROM (${query}) AS changed
    ORDER BY account_id
    ON CONFLICT (account_id, table_name) DO UPDATE SET revision = EXCLUDED.revision;`

  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION public.bump_reconciliation_jev_be30_commands()
    RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        ${bumpBe30("SELECT COALESCE(account_id, '') AS account_id FROM new_rows")}
      ELSIF TG_OP = 'DELETE' THEN
        ${bumpBe30("SELECT COALESCE(account_id, '') AS account_id FROM old_rows")}
      ELSIF TG_OP = 'UPDATE' THEN
        ${bumpBe30("SELECT COALESCE(account_id, '') AS account_id FROM old_rows UNION ALL SELECT COALESCE(account_id, '') AS account_id FROM new_rows")}
      ELSE
        ${bumpBe30("SELECT '' AS account_id")}
      END IF;
      RETURN NULL;
    END
    $fn$`)

  for (const [event, transition] of [
    ['INSERT', 'REFERENCING NEW TABLE AS new_rows'],
    ['DELETE', 'REFERENCING OLD TABLE AS old_rows'],
    ['UPDATE', 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows'],
    ['TRUNCATE', ''],
  ] as const) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS reconciliation_rev_${event.toLowerCase()} ON public.jev_be30_commands`)
    yield* sql.unsafe(`CREATE TRIGGER reconciliation_rev_${event.toLowerCase()}
      AFTER ${event} ON public.jev_be30_commands ${transition}
      FOR EACH STATEMENT EXECUTE FUNCTION public.bump_reconciliation_jev_be30_commands()`)
  }

  // 6. Extend jev_batch_plans_unresolved so jev-inference-work queries never scan jev_batch_plans.
  yield* sql`LOCK TABLE public.jev_batch_plans IN SHARE ROW EXCLUSIVE MODE`

  yield* sql`ALTER TABLE public.jev_batch_plans_unresolved
    ADD COLUMN IF NOT EXISTS authority_generation_hash text,
    ADD COLUMN IF NOT EXISTS plan_schema_version text,
    ADD COLUMN IF NOT EXISTS observed_at_text text,
    ADD COLUMN IF NOT EXISTS expires_at_text text`

  yield* sql`UPDATE public.jev_batch_plans_unresolved AS unresolved_plan
    SET
      authority_generation_hash = plan.authority_generation_hash,
      plan_schema_version = plan.payload->>'schemaVersion',
      observed_at_text = plan.payload->>'observedAt',
      expires_at_text = plan.payload->>'expiresAt'
    FROM public.jev_batch_plans AS plan
    WHERE plan.batch_id = unresolved_plan.batch_id
      AND (
        unresolved_plan.authority_generation_hash IS NULL
        OR unresolved_plan.plan_schema_version IS NULL
        OR unresolved_plan.observed_at_text IS NULL
        OR unresolved_plan.expires_at_text IS NULL
      )`

  yield* sql`CREATE OR REPLACE FUNCTION public.enqueue_unresolved_jev_batch_plan()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_account_id text;
      v_observed_text text;
      v_expires_text text;
    BEGIN
      SELECT cycle.account_id INTO v_account_id
      FROM public.autonomous_cycles AS cycle
      WHERE cycle.cycle_id = NEW.cycle_id;
      v_observed_text := NEW.payload->>'observedAt';
      v_expires_text := NEW.payload->>'expiresAt';
      INSERT INTO public.jev_batch_plans_unresolved (
        batch_id,
        account_id,
        cycle_id,
        observed_at,
        expires_at,
        authority_generation_hash,
        plan_schema_version,
        observed_at_text,
        expires_at_text
      )
      VALUES (
        NEW.batch_id,
        v_account_id,
        NEW.cycle_id,
        v_observed_text::timestamptz,
        v_expires_text::timestamptz,
        NEW.authority_generation_hash,
        NEW.payload->>'schemaVersion',
        v_observed_text,
        v_expires_text
      )
      ON CONFLICT (batch_id) DO UPDATE SET
        account_id = EXCLUDED.account_id,
        cycle_id = EXCLUDED.cycle_id,
        observed_at = EXCLUDED.observed_at,
        expires_at = EXCLUDED.expires_at,
        authority_generation_hash = EXCLUDED.authority_generation_hash,
        plan_schema_version = EXCLUDED.plan_schema_version,
        observed_at_text = EXCLUDED.observed_at_text,
        expires_at_text = EXCLUDED.expires_at_text;
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE INDEX IF NOT EXISTS jev_batch_plans_unresolved_generation_expires_idx
    ON public.jev_batch_plans_unresolved (authority_generation_hash, expires_at, batch_id COLLATE "C")`

  // 7. Native protection cancel command metadata + digest & deadline extensions on closure/plan metadata.
  yield* sql`ALTER TABLE public.execution_cycle_closure_metadata
    ADD COLUMN IF NOT EXISTS strategy_decision_digest text,
    ADD COLUMN IF NOT EXISTS submission_cutoff_at timestamptz,
    ADD COLUMN IF NOT EXISTS strategy_protocol_maximum_quote_age_ms integer`

  yield* sql`ALTER TABLE public.protection_release_close_plan_metadata
    ADD COLUMN IF NOT EXISTS expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS submission_cutoff_at timestamptz,
    ADD COLUMN IF NOT EXISTS strategy_commit_deadline_at timestamptz,
    ADD COLUMN IF NOT EXISTS protection_checked_at timestamptz,
    ADD COLUMN IF NOT EXISTS strategy_protocol_maximum_quote_age_ms integer`

  yield* sql`CREATE TABLE IF NOT EXISTS public.native_protection_cancel_command_metadata (
    intent_id text NOT NULL,
    broker_order_id text NOT NULL,
    requested_at timestamptz NOT NULL,
    account_id text NOT NULL,
    has_exit_target boolean NOT NULL,
    exit_target_digest text,
    exit_target_cycle_id text,
    exit_target_entry_decision_hash text,
    exit_target_account_id text,
    exit_target_observed_at text,
    exit_target_observed_at_ts timestamptz,
    exit_target_commit_deadline_at timestamptz,
    exit_target_max_quote_age_ms bigint,
    exit_target_reason text,
    exit_target_profit_exit_requested boolean NOT NULL DEFAULT false,
    exit_target_exit_policy jsonb,
    exit_target_entry_feature_flags jsonb,
    PRIMARY KEY (intent_id, broker_order_id, requested_at),
    FOREIGN KEY (intent_id, broker_order_id, requested_at)
      REFERENCES public.native_protection_cancel_commands (intent_id, broker_order_id, requested_at)
      ON DELETE RESTRICT
  )`

  yield* sql`CREATE OR REPLACE FUNCTION public.insert_native_protection_cancel_command_metadata(
    p_intent_id text,
    p_broker_order_id text,
    p_requested_at timestamptz,
    p_account_id text,
    p_exit_target jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_digest text;
  BEGIN
    IF p_exit_target IS NULL THEN
      INSERT INTO public.native_protection_cancel_command_metadata (
        intent_id,
        broker_order_id,
        requested_at,
        account_id,
        has_exit_target,
        exit_target_profit_exit_requested
      )
      VALUES (
        p_intent_id,
        p_broker_order_id,
        p_requested_at,
        p_account_id,
        false,
        false
      )
      ON CONFLICT (intent_id, broker_order_id, requested_at) DO NOTHING;
      RETURN;
    END IF;

    v_digest := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(p_exit_target::text, 'UTF8')),
      'hex'
    );
    INSERT INTO public.native_protection_cancel_command_metadata (
      intent_id,
      broker_order_id,
      requested_at,
      account_id,
      has_exit_target,
      exit_target_digest,
      exit_target_cycle_id,
      exit_target_entry_decision_hash,
      exit_target_account_id,
      exit_target_observed_at,
      exit_target_observed_at_ts,
      exit_target_commit_deadline_at,
      exit_target_max_quote_age_ms,
      exit_target_reason,
      exit_target_profit_exit_requested,
      exit_target_exit_policy,
      exit_target_entry_feature_flags
    )
    SELECT
      p_intent_id,
      p_broker_order_id,
      p_requested_at,
      p_account_id,
      true,
      v_digest,
      jt.cycle_id,
      jt.entry_decision_hash,
      jt.account_id,
      jt.observed_at,
      jt.observed_at::timestamptz,
      jt.commit_deadline_at::timestamptz,
      jt.max_quote_age_ms,
      jt.reason,
      COALESCE(
        jt.reason = 'PROFIT_TARGET'
        OR (
          jt.reason = 'PROTECTION_RELEASED'
          AND jt.portfolio_purpose = 'Manage'
          AND jt.portfolio_profit_exit_requested = 'true'::jsonb
        ),
        false
      ),
      jt.exit_policy,
      jt.entry_feature_flags
    FROM JSON_TABLE(
      p_exit_target,
      '$'
      COLUMNS (
        cycle_id text PATH '$.cycleId',
        entry_decision_hash text PATH '$.entryDecisionHash',
        account_id text PATH '$.evidence.portfolio.brokerState.account.accountId',
        observed_at text PATH '$.observedAt',
        commit_deadline_at text PATH '$.commitDeadlineAt',
        max_quote_age_ms bigint PATH '$.evidence.protocol.maximumQuoteAgeMs',
        reason text PATH '$.reason',
        portfolio_purpose text PATH '$.evidence.portfolio.purpose',
        portfolio_profit_exit_requested jsonb PATH '$.evidence.portfolio.profitExitRequested',
        exit_policy jsonb PATH '$.evidence.portfolio.exitPolicy',
        entry_feature_flags jsonb PATH '$.evidence.portfolio.entryFeatureFlags'
      )
    ) AS jt
    ON CONFLICT (intent_id, broker_order_id, requested_at) DO NOTHING;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.insert_native_protection_cancel_command_metadata(text, text, timestamptz, text, jsonb) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.project_native_protection_cancel_command_metadata()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  BEGIN
    PERFORM public.insert_native_protection_cancel_command_metadata(
      NEW.intent_id,
      NEW.broker_order_id,
      NEW.requested_at,
      NEW.account_id,
      NEW.exit_target
    );
    RETURN NEW;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.project_native_protection_cancel_command_metadata() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS a_native_protection_cancel_commands_metadata
    ON public.native_protection_cancel_commands`
  yield* sql`CREATE TRIGGER a_native_protection_cancel_commands_metadata
    AFTER INSERT ON public.native_protection_cancel_commands
    FOR EACH ROW EXECUTE FUNCTION public.project_native_protection_cancel_command_metadata()`

  // Backfill existing native_protection_cancel_commands rows (small table).
  yield* sql`SELECT public.insert_native_protection_cancel_command_metadata(
      c.intent_id,
      c.broker_order_id,
      c.requested_at,
      c.account_id,
      c.exit_target
    )
    FROM public.native_protection_cancel_commands AS c
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.native_protection_cancel_command_metadata AS m
      WHERE m.intent_id = c.intent_id
        AND m.broker_order_id = c.broker_order_id
        AND m.requested_at = c.requested_at
    )`

  yield* sql`DROP TRIGGER IF EXISTS native_protection_cancel_command_metadata_append_only
    ON public.native_protection_cancel_command_metadata`
  yield* sql`CREATE TRIGGER native_protection_cancel_command_metadata_append_only
    BEFORE UPDATE OR DELETE ON public.native_protection_cancel_command_metadata
    FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`DROP TRIGGER IF EXISTS native_protection_cancel_command_metadata_no_truncate
    ON public.native_protection_cancel_command_metadata`
  yield* sql`CREATE TRIGGER native_protection_cancel_command_metadata_no_truncate
    BEFORE TRUNCATE ON public.native_protection_cancel_command_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`

  // Extend closure metadata trigger helper to record strategy_decision_digest, submission_cutoff_at,
  // and strategy_protocol_maximum_quote_age_ms.
  yield* sql`CREATE OR REPLACE FUNCTION public.insert_execution_cycle_closure_metadata(
    p_cycle_id text,
    p_content_hash text,
    p_close_decision_hash text,
    p_created_at timestamptz,
    p_expires_at timestamptz,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_digest text;
    v_sd jsonb;
    v_sd_digest text;
  BEGIN
    v_digest := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_doc::text, 'UTF8')), 'hex');
    v_sd := p_doc #> '{document,strategyDecision}';
    v_sd_digest := CASE
      WHEN v_sd IS NULL THEN NULL
      ELSE pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_sd::text, 'UTF8')), 'hex')
    END;
    INSERT INTO public.execution_cycle_closure_metadata (
      cycle_id,
      content_hash,
      close_decision_hash,
      entry_decision_hash,
      document_digest,
      created_at,
      expires_at,
      document_created_at,
      account_id,
      authority_generation_hash,
      strategy_decision_hash,
      policy_hash,
      ordered_intent_ids,
      target_plan_targets,
      strategy_decision_schema_version,
      strategy_commit_deadline_at,
      protection_proof_id,
      protection_checked_at,
      protection_close,
      maximum_input_age_ms,
      first_delta_risk_decision_id,
      first_delta_risk_input_hash,
      first_delta_risk_decided_at,
      first_delta_risk_expires_at,
      strategy_decision_digest,
      submission_cutoff_at,
      strategy_protocol_maximum_quote_age_ms
    )
    SELECT
      p_cycle_id,
      p_content_hash,
      p_close_decision_hash,
      jt.entry_decision_hash,
      v_digest,
      p_created_at,
      p_expires_at,
      jt.document_created_at::timestamptz,
      jt.account_id,
      jt.authority_generation_hash,
      jt.strategy_decision_hash,
      jt.policy_hash,
      CASE
        WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
          THEN jt.ordered_intent_ids
        ELSE '[]'::jsonb
      END,
      CASE
        WHEN jsonb_typeof(jt.target_plan_targets) = 'array'
          THEN jt.target_plan_targets
        ELSE '[]'::jsonb
      END,
      jt.sd_schema_version,
      jt.sd_commit_deadline_at::timestamptz,
      jt.protection_proof_id,
      jt.protection_checked_at::timestamptz,
      jt.protection_close,
      jt.maximum_input_age_ms,
      jt.first_delta_risk_decision_id,
      jt.first_delta_risk_input_hash,
      jt.first_delta_risk_decided_at::timestamptz,
      jt.first_delta_risk_expires_at::timestamptz,
      v_sd_digest,
      jt.submission_cutoff_at::timestamptz,
      jt.strategy_protocol_maximum_quote_age_ms
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        entry_decision_hash text PATH '$.entryDecisionHash',
        document_created_at text PATH '$.document.createdAt',
        account_id text PATH '$.document.bindings.accountId',
        authority_generation_hash text PATH '$.document.bindings.authorityGenerationHash',
        strategy_decision_hash text PATH '$.document.bindings.strategyDecisionHash',
        policy_hash text PATH '$.document.bindings.policyHash',
        ordered_intent_ids jsonb PATH '$.document.orderedIntentIds',
        target_plan_targets jsonb PATH '$.document.targetPlan.targets',
        sd_schema_version text PATH '$.document.strategyDecision.schemaVersion',
        sd_commit_deadline_at text PATH '$.document.strategyDecision.commitDeadlineAt',
        protection_proof_id text PATH '$.document.plannerInput.protectionClose.proofId',
        protection_checked_at text PATH '$.document.plannerInput.protectionClose.checkedAt',
        protection_close jsonb PATH '$.document.plannerInput.protectionClose',
        maximum_input_age_ms bigint PATH '$.document.plannerInput.maximumInputAgeMs',
        first_delta_risk_decision_id text PATH '$.document.deltaRisk[0].evaluation.decision.decisionId',
        first_delta_risk_input_hash text PATH '$.document.deltaRisk[0].evaluation.decision.inputHash',
        first_delta_risk_decided_at text PATH '$.document.deltaRisk[0].evaluation.decision.decidedAt',
        first_delta_risk_expires_at text PATH '$.document.deltaRisk[0].evaluation.decision.expiresAt',
        submission_cutoff_at text PATH '$.document.submissionCutoffAt',
        strategy_protocol_maximum_quote_age_ms integer PATH '$.document.strategyDecision.evidence.protocol.maximumQuoteAgeMs'
      )
    ) AS jt
    ON CONFLICT (cycle_id) DO NOTHING;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_cycle_closure_metadata(text, text, text, timestamptz, timestamptz, jsonb) FROM PUBLIC`

  // Extend protection release close plan metadata trigger helper with deadline fields.
  yield* sql`CREATE OR REPLACE FUNCTION public.insert_protection_release_close_plan_metadata(
    p_proof_id text,
    p_cycle_id text,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_digest text;
  BEGIN
    v_digest := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_doc::text, 'UTF8')), 'hex');
    INSERT INTO public.protection_release_close_plan_metadata (
      proof_id,
      cycle_id,
      content_hash,
      close_decision_hash,
      document_digest,
      created_at,
      account_id,
      authority_generation_hash,
      strategy_decision_hash,
      policy_hash,
      ordered_intent_ids,
      first_delta_risk_decision_id,
      first_delta_risk_input_hash,
      first_delta_risk_decided_at,
      first_delta_risk_expires_at,
      expires_at,
      submission_cutoff_at,
      strategy_commit_deadline_at,
      protection_checked_at,
      strategy_protocol_maximum_quote_age_ms
    )
    SELECT
      p_proof_id,
      p_cycle_id,
      jt.content_hash,
      jt.close_decision_hash,
      v_digest,
      jt.created_at::timestamptz,
      jt.account_id,
      jt.authority_generation_hash,
      jt.strategy_decision_hash,
      jt.policy_hash,
      CASE
        WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
          THEN jt.ordered_intent_ids
        ELSE '[]'::jsonb
      END,
      jt.first_delta_risk_decision_id,
      jt.first_delta_risk_input_hash,
      jt.first_delta_risk_decided_at::timestamptz,
      jt.first_delta_risk_expires_at::timestamptz,
      jt.expires_at::timestamptz,
      jt.submission_cutoff_at::timestamptz,
      jt.sd_commit_deadline_at::timestamptz,
      jt.protection_checked_at::timestamptz,
      jt.strategy_protocol_maximum_quote_age_ms
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        content_hash text PATH '$.contentHash',
        close_decision_hash text PATH '$.document.contentHash',
        created_at text PATH '$.createdAt',
        account_id text PATH '$.document.bindings.accountId',
        authority_generation_hash text PATH '$.document.bindings.authorityGenerationHash',
        strategy_decision_hash text PATH '$.document.bindings.strategyDecisionHash',
        policy_hash text PATH '$.document.bindings.policyHash',
        ordered_intent_ids jsonb PATH '$.document.orderedIntentIds',
        first_delta_risk_decision_id text PATH '$.document.deltaRisk[0].evaluation.decision.decisionId',
        first_delta_risk_input_hash text PATH '$.document.deltaRisk[0].evaluation.decision.inputHash',
        first_delta_risk_decided_at text PATH '$.document.deltaRisk[0].evaluation.decision.decidedAt',
        first_delta_risk_expires_at text PATH '$.document.deltaRisk[0].evaluation.decision.expiresAt',
        expires_at text PATH '$.expiresAt',
        submission_cutoff_at text PATH '$.document.submissionCutoffAt',
        sd_commit_deadline_at text PATH '$.document.strategyDecision.commitDeadlineAt',
        protection_checked_at text PATH '$.document.plannerInput.protectionClose.checkedAt',
        strategy_protocol_maximum_quote_age_ms integer PATH '$.document.strategyDecision.evidence.protocol.maximumQuoteAgeMs'
      )
    ) AS jt
    ON CONFLICT (proof_id) DO NOTHING;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.insert_protection_release_close_plan_metadata(text, text, jsonb) FROM PUBLIC`

  // Update enforce_jev_exit_commit_deadline to verify cmd_meta.exit_target_digest = v_strategy_decision_digest
  // instead of detoasting and deep-comparing multi-MB JSONB payloads on every protection-close bind.
  yield* sql`CREATE OR REPLACE FUNCTION enforce_jev_exit_commit_deadline() RETURNS trigger LANGUAGE plpgsql AS $function$
  DECLARE
    v_schema_version text;
    v_account_id text;
    checked_at timestamptz;
    deadline_at timestamptz;
    v_proof_id text;
    v_max_input_age_ms bigint;
    v_meta_checked_at timestamptz;
    v_strategy_decision_digest text;
    v_release_checked_at timestamptz;
    v_max_quote_age_ms bigint;
  BEGIN
    SELECT
      m.strategy_decision_schema_version,
      m.account_id,
      m.strategy_commit_deadline_at,
      m.protection_proof_id,
      m.maximum_input_age_ms,
      m.protection_checked_at,
      m.strategy_decision_digest
    INTO
      v_schema_version,
      v_account_id,
      deadline_at,
      v_proof_id,
      v_max_input_age_ms,
      v_meta_checked_at,
      v_strategy_decision_digest
    FROM public.execution_cycle_closure_metadata AS m
    WHERE m.cycle_id = NEW.cycle_id;

    IF NOT FOUND THEN
      v_schema_version := NEW.document #>> '{document,strategyDecision,schemaVersion}';
      v_account_id := NEW.document #>> '{document,bindings,accountId}';
      deadline_at := (NEW.document #>> '{document,strategyDecision,commitDeadlineAt}')::timestamptz;
      v_proof_id := NEW.document #>> '{document,plannerInput,protectionClose,proofId}';
      IF v_proof_id IS NOT NULL THEN
        v_max_input_age_ms := (NEW.document #>> '{document,plannerInput,maximumInputAgeMs}')::bigint;
        v_meta_checked_at := (NEW.document #>> '{document,plannerInput,protectionClose,checkedAt}')::timestamptz;
      END IF;
    END IF;

    IF v_schema_version IN (
      'bayn.jev-exit-target.v1',
      'bayn.jev-exit-target.v2',
      'bayn.jev-exit-target.v3',
      'bayn.jev-exit-target.v4'
    ) THEN
      RAISE EXCEPTION 'retired Jev exit-target contract' USING ERRCODE = '23514';
    ELSIF v_schema_version = 'bayn.jev-exit-target.v5' THEN
      checked_at := execution_account_commit_now(v_account_id);
      IF v_proof_id IS NOT NULL THEN
        SELECT
          (proof.evidence #>> '{readback,checkedAt}')::timestamptz,
          CASE
            WHEN cmd_meta.intent_id IS NOT NULL THEN cmd_meta.exit_target_max_quote_age_ms
            ELSE (cmd.exit_target #>> '{evidence,protocol,maximumQuoteAgeMs}')::bigint
          END
        INTO
          v_release_checked_at,
          v_max_quote_age_ms
        FROM protection_release_proofs AS proof
        JOIN native_protection_cancel_commands AS cmd
          USING (intent_id, broker_order_id, requested_at)
        LEFT JOIN public.native_protection_cancel_command_metadata AS cmd_meta
          ON to_regclass('pg_temp.native_protection_cancel_commands') IS NULL
         AND cmd_meta.intent_id = cmd.intent_id
         AND cmd_meta.broker_order_id = cmd.broker_order_id
         AND cmd_meta.requested_at = cmd.requested_at
        WHERE proof.proof_id = v_proof_id
          AND proof.evidence ->> 'cycleId' = NEW.cycle_id
          AND proof.evidence #>> '{readback,command,accountId}' = v_account_id
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz = v_meta_checked_at
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz >= CASE
            WHEN cmd_meta.intent_id IS NOT NULL THEN cmd_meta.exit_target_observed_at_ts
            ELSE (cmd.exit_target ->> 'observedAt')::timestamptz
          END
          AND NEW.created_at >= (proof.evidence #>> '{readback,checkedAt}')::timestamptz
          AND proof.requested_at < CASE
            WHEN cmd_meta.intent_id IS NOT NULL THEN cmd_meta.exit_target_commit_deadline_at
            ELSE (cmd.exit_target ->> 'commitDeadlineAt')::timestamptz
          END
          AND v_max_input_age_ms IS NOT NULL
          AND v_max_input_age_ms > 0
          AND checked_at >= (proof.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
          AND checked_at < (proof.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
            + v_max_input_age_ms * interval '1 millisecond'
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
            >= (proof.evidence #>> '{readback,acceptedAt}')::timestamptz
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
            < (proof.evidence #>> '{readback,acceptedAt}')::timestamptz
            + v_max_input_age_ms * interval '1 millisecond'
          AND CASE
            WHEN cmd_meta.intent_id IS NOT NULL AND v_strategy_decision_digest IS NOT NULL
              THEN cmd_meta.has_exit_target AND cmd_meta.exit_target_digest = v_strategy_decision_digest
            ELSE cmd.exit_target = NEW.document #> '{document,strategyDecision}'
          END;
        IF v_release_checked_at IS NULL OR v_max_quote_age_ms IS NULL OR v_max_quote_age_ms <= 0 THEN
          RAISE EXCEPTION 'initial Jev exit evidence expired before transaction commitment' USING ERRCODE = '23514';
        END IF;
        deadline_at := GREATEST(deadline_at, v_release_checked_at + v_max_quote_age_ms * interval '1 millisecond');
      END IF;
      IF deadline_at IS NULL OR checked_at < NEW.created_at OR checked_at >= deadline_at THEN
        RAISE EXCEPTION 'initial Jev exit evidence expired before transaction commitment' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END
  $function$`
})

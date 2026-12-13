import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Challenger evidence has no foreign keys to trading cycles, accounts or orders.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE v48_shadow_history (
    protocol_hash text NOT NULL CHECK (protocol_hash ~ '^[a-f0-9]{64}$'),
    session_date date NOT NULL,
    history_hash text UNIQUE NOT NULL CHECK (history_hash ~ '^[a-f0-9]{64}$'),
    document jsonb NOT NULL CHECK (
      jsonb_typeof(document) = 'object' AND
      document->>'protocolHash' IS NOT DISTINCT FROM protocol_hash AND
      document #>> '{source,feed}' IS NOT DISTINCT FROM 'iex' AND
      document #>> '{source,calendar,date}' IS NOT DISTINCT FROM session_date::text AND
      COALESCE(document #>> '{source,calendar,regularOpenAt}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      COALESCE(document #>> '{source,calendar,regularCloseAt}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      COALESCE(document #>> '{source,observedAt}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      ((document #>> '{source,calendar,regularCloseAt}')::timestamptz - (document #>> '{source,calendar,regularOpenAt}')::timestamptz)
        IN (interval '210 minutes', interval '390 minutes') AND
      (document #>> '{source,observedAt}')::timestamptz >= (document #>> '{source,calendar,regularCloseAt}')::timestamptz AND
      document->'roundTripBps' = '2'::jsonb AND
      jsonb_typeof(document->'returns') = 'array' AND
      jsonb_array_length(document->'returns') = 4 AND
      jsonb_typeof(document #> '{returns,0}') = 'number' AND
      jsonb_typeof(document #> '{returns,1}') = 'number' AND
      jsonb_typeof(document #> '{returns,2}') = 'number' AND
      jsonb_typeof(document #> '{returns,3}') = 'number' AND
      jsonb_typeof(document->'priorHashes') = 'array' AND
      jsonb_array_length(document->'priorHashes') <= 40
    ),
    PRIMARY KEY (protocol_hash, session_date)
  )`
  // Reserve the immutable input before a provider call. A missing result never permits a second dispatch.
  yield* sql`CREATE TABLE v48_shadow_cuts (
    protocol_hash text NOT NULL CHECK (protocol_hash ~ '^[a-f0-9]{64}$'),
    session_date date NOT NULL,
    decision_minute smallint NOT NULL CHECK (decision_minute BETWEEN 0 AND 389),
    cut_hash text UNIQUE NOT NULL CHECK (cut_hash ~ '^[a-f0-9]{64}$'),
    batch_request_hash text GENERATED ALWAYS AS (
      CASE WHEN document->'batch' = 'null'::jsonb THEN NULL ELSE document #>> '{batch,requestHash}' END
    ) STORED,
    document jsonb NOT NULL CHECK (
      jsonb_typeof(document) = 'object' AND
      document #>> '{identity,schemaVersion}' IS NOT DISTINCT FROM 'bayn.jev.protocol.v48' AND
      document #>> '{identity,protocolHash}' IS NOT DISTINCT FROM protocol_hash AND
      document #>> '{cut,schemaVersion}' IS NOT DISTINCT FROM 'bayn.jev-intraday-cut.v1' AND
      document #>> '{cut,source,feed}' IS NOT DISTINCT FROM 'iex' AND
      document #>> '{cut,source,calendar,date}' IS NOT DISTINCT FROM session_date::text AND
      COALESCE(document #>> '{cut,source,calendar,regularOpenAt}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      COALESCE(document #>> '{cut,source,calendar,regularCloseAt}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      COALESCE(document #>> '{cut,source,observedAt}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      COALESCE(document->>'preparedAt', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' AND
      ((document #>> '{cut,source,calendar,regularCloseAt}')::timestamptz - (document #>> '{cut,source,calendar,regularOpenAt}')::timestamptz)
        IN (interval '210 minutes', interval '390 minutes') AND
      ((document #>> '{cut,source,calendar,regularOpenAt}')::timestamptz + ((decision_minute + 1) * interval '1 minute'))
        <= (document #>> '{cut,source,calendar,regularCloseAt}')::timestamptz AND
      (document #>> '{cut,source,observedAt}')::timestamptz
        >= ((document #>> '{cut,source,calendar,regularOpenAt}')::timestamptz + ((decision_minute + 1) * interval '1 minute')) AND
      (document->>'preparedAt')::timestamptz >= (document #>> '{cut,source,observedAt}')::timestamptz AND
      jsonb_typeof(document #> '{cut,decisionMinute}') = 'number' AND
      document #>> '{cut,decisionMinute}' IS NOT DISTINCT FROM decision_minute::text AND
      document->>'status' IN ('ready', 'manage', 'reconcile', 'expired', 'unacknowledged', 'hard_flat', 'missed_flat') AND
      jsonb_typeof(document->'management') = 'array' AND
      jsonb_typeof(document->'replacements') = 'array' AND
      jsonb_typeof(document->'history') = 'array' AND
      jsonb_array_length(document->'history') <= 40 AND
      jsonb_typeof(document #> '{cut,book,held}') = 'array' AND
      document ? 'batch' AND (
        document->'batch' = 'null'::jsonb OR (
          document->>'status' = 'ready' AND
          jsonb_typeof(document->'batch') = 'object' AND
          COALESCE(document #>> '{batch,requestHash}', '') ~ '^[a-f0-9]{64}$'
        )
      ) AND
      (document->>'status' IN ('manage', 'hard_flat', 'missed_flat') OR document->'management' = '[]'::jsonb)
    ),
    PRIMARY KEY (protocol_hash, session_date, decision_minute),
    UNIQUE (protocol_hash, session_date, cut_hash),
    UNIQUE (cut_hash, batch_request_hash)
  )`
  // Retain provider evidence before waiting for an IEX acknowledgment or a first print.
  yield* sql`CREATE TABLE v48_shadow_inferences (
    cut_hash text PRIMARY KEY,
    request_hash text GENERATED ALWAYS AS (document->>'requestHash') STORED NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    document jsonb NOT NULL CHECK (
      jsonb_typeof(document) = 'object' AND
      COALESCE(document->>'requestHash', '') ~ '^[a-f0-9]{64}$' AND
      COALESCE(document->>'responseHash', '') ~ '^[a-f0-9]{64}$' AND
      jsonb_typeof(document #> '{response,answers}') IS NOT DISTINCT FROM 'object'
    ),
    FOREIGN KEY (cut_hash, request_hash) REFERENCES v48_shadow_cuts(cut_hash, batch_request_hash)
  )`
  yield* sql`CREATE TABLE v48_shadow_decisions (
    cut_hash text PRIMARY KEY REFERENCES v48_shadow_cuts(cut_hash),
    decision_hash text UNIQUE NOT NULL CHECK (decision_hash ~ '^[a-f0-9]{64}$'),
    document jsonb NOT NULL CHECK (
      jsonb_typeof(document) = 'object' AND
      document->>'cutHash' IS NOT DISTINCT FROM cut_hash AND
      document->>'schemaVersion' IS NOT DISTINCT FROM 'bayn.jev-v48-shadow-decision.v1' AND
      jsonb_typeof(document->'management') = 'array' AND
      jsonb_typeof(document->'outcome') = 'object'
    )
  )`
  yield* sql`CREATE TABLE v48_shadow_be30 (
    protocol_hash text NOT NULL CHECK (protocol_hash ~ '^[a-f0-9]{64}$'),
    session_date date NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 0 AND 33),
    cut_hash text NOT NULL REFERENCES v48_shadow_decisions(cut_hash),
    PRIMARY KEY (protocol_hash, session_date, slot),
    FOREIGN KEY (protocol_hash, session_date, cut_hash) REFERENCES v48_shadow_cuts(protocol_hash, session_date, cut_hash)
  )`
  yield* sql`CREATE FUNCTION enforce_v48_shadow_history_insert() RETURNS trigger LANGUAGE plpgsql AS $guard$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('v48-shadow:' || NEW.protocol_hash, 0));
      IF EXISTS (
        SELECT 1 FROM v48_shadow_history
        WHERE protocol_hash = NEW.protocol_hash AND session_date > NEW.session_date
        UNION ALL
        SELECT 1 FROM v48_shadow_cuts
        WHERE protocol_hash = NEW.protocol_hash AND session_date > NEW.session_date
      ) THEN
        RAISE EXCEPTION 'Cannot backfill v48 shadow history before a later session' USING ERRCODE = '23514';
      END IF;
      IF NEW.document->'priorHashes' IS DISTINCT FROM COALESCE(
        (
          SELECT jsonb_agg(history_hash ORDER BY session_date ASC)
          FROM (
            SELECT session_date, history_hash
            FROM v48_shadow_history
            WHERE protocol_hash = NEW.protocol_hash
              AND session_date < NEW.session_date
              AND (document #>> '{source,observedAt}')::timestamptz
                < (NEW.document #>> '{source,calendar,regularOpenAt}')::timestamptz
            ORDER BY session_date DESC
            LIMIT 40
          ) prior_window
        ),
        '[]'::jsonb
      ) THEN
        RAISE EXCEPTION 'v48 shadow history priorHashes must match immutable causal prior window' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $guard$`
  yield* sql`CREATE TRIGGER v48_shadow_history_insert_guard BEFORE INSERT ON v48_shadow_history
    FOR EACH ROW EXECUTE FUNCTION enforce_v48_shadow_history_insert()`
  yield* sql`CREATE FUNCTION enforce_v48_shadow_cut_insert() RETURNS trigger LANGUAGE plpgsql AS $guard$
    DECLARE
      expected_history jsonb;
      recorded_history jsonb;
      expected_replacements jsonb;
      prev_status text;
      prev_prepared_at timestamptz;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('v48-shadow:' || NEW.protocol_hash, 0));
      IF EXISTS (
        SELECT 1 FROM v48_shadow_history
        WHERE protocol_hash = NEW.protocol_hash AND session_date >= NEW.session_date
      ) THEN
        RAISE EXCEPTION 'Cannot append v48 shadow cut to a settled or earlier session' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM v48_shadow_cuts
        WHERE protocol_hash = NEW.protocol_hash
          AND (
            session_date > NEW.session_date
            OR (session_date = NEW.session_date AND decision_minute >= NEW.decision_minute)
          )
      ) THEN
        RAISE EXCEPTION 'Cannot append out-of-order v48 shadow cut' USING ERRCODE = '23514';
      END IF;
      SELECT document->>'status', (document->>'preparedAt')::timestamptz
        INTO prev_status, prev_prepared_at
      FROM v48_shadow_cuts
      WHERE protocol_hash = NEW.protocol_hash AND session_date = NEW.session_date
      ORDER BY decision_minute DESC
      LIMIT 1;
      IF prev_prepared_at IS NOT NULL THEN
        IF (NEW.document->>'preparedAt')::timestamptz < prev_prepared_at THEN
          RAISE EXCEPTION 'Cannot append v48 shadow cut with earlier preparedAt' USING ERRCODE = '23514';
        END IF;
        IF prev_status IN ('hard_flat', 'missed_flat') AND NEW.document->>'status' NOT IN ('hard_flat', 'missed_flat') THEN
          RAISE EXCEPTION 'Cannot append non-flat v48 shadow cut after closing flatten' USING ERRCODE = '23514';
        END IF;
      END IF;
      SELECT COALESCE(jsonb_agg(history_hash ORDER BY session_date ASC), '[]'::jsonb)
        INTO expected_history
      FROM (
        SELECT session_date, history_hash
        FROM v48_shadow_history
        WHERE protocol_hash = NEW.protocol_hash
          AND session_date < NEW.session_date
          AND (document #>> '{source,observedAt}')::timestamptz
            < (NEW.document #>> '{cut,source,calendar,regularOpenAt}')::timestamptz
        ORDER BY session_date DESC
        LIMIT 40
      ) prior_window;
      SELECT COALESCE(jsonb_agg(t.item->'hash' ORDER BY t.ord), '[]'::jsonb)
        INTO recorded_history
      FROM jsonb_array_elements(NEW.document->'history') WITH ORDINALITY AS t(item, ord);
      IF recorded_history IS DISTINCT FROM expected_history THEN
        RAISE EXCEPTION 'v48 shadow cut history must match immutable causal prior window' USING ERRCODE = '23514';
      END IF;
      IF NEW.document->>'status' <> 'manage' AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.document->'management') item
        WHERE item->>'action' = 'replace'
      ) THEN
        RAISE EXCEPTION 'Only manage cuts may plan BE30 replacements' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.document->'management') item
        WHERE item->>'action' = 'replace'
          AND (
            jsonb_typeof(item->'slot') <> 'number'
            OR NOT (COALESCE(item->>'slot', '') ~ '^(0|[1-9][0-9]*)$')
            OR (item->>'slot')::int NOT BETWEEN 0 AND 33
          )
      ) THEN
        RAISE EXCEPTION 'v48 shadow cut contains malformed BE30 replace slot' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT (item->>'slot')::int
        FROM jsonb_array_elements(NEW.document->'management') item
        WHERE item->>'action' = 'replace'
        GROUP BY 1 HAVING count(*) > 1
      ) THEN
        RAISE EXCEPTION 'v48 shadow cut contains duplicate BE30 replace slots' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.document->'management') item
        JOIN v48_shadow_be30 b
          ON b.protocol_hash = NEW.protocol_hash
         AND b.session_date = NEW.session_date
         AND b.slot = (item->>'slot')::int
        WHERE item->>'action' = 'replace'
      ) THEN
        RAISE EXCEPTION 'v48 shadow cut cannot replan an already-committed BE30 slot' USING ERRCODE = '23514';
      END IF;
      IF jsonb_array_length(NEW.document #> '{cut,book,held}') = 0 THEN
        IF NEW.document->'replacements' IS DISTINCT FROM '[]'::jsonb THEN
          RAISE EXCEPTION 'v48 shadow cut without held positions must record empty replacements' USING ERRCODE = '23514';
        END IF;
      ELSE
        IF NEW.document->>'status' NOT IN ('hard_flat', 'missed_flat') AND EXISTS (
          SELECT 1 FROM v48_shadow_cuts c
          LEFT JOIN v48_shadow_decisions d USING (cut_hash)
          WHERE c.protocol_hash = NEW.protocol_hash AND c.session_date = NEW.session_date
            AND d.cut_hash IS NULL
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(c.document->'management') item
              WHERE item->>'action' = 'replace'
            )
        ) THEN
          RAISE EXCEPTION 'Prior v48 BE30 replacement cut must complete before reserving another holding cut'
            USING ERRCODE = '23514';
        END IF;
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'slot', b.slot,
              'brokerOrderId', item->>'brokerOrderId',
              'clientOrderId', item->>'clientOrderId',
              'stopPriceMicros', item->>'stopPriceMicros'
            ) ORDER BY b.slot ASC
          ),
          '[]'::jsonb
        )
          INTO expected_replacements
        FROM v48_shadow_be30 b
        JOIN v48_shadow_decisions d USING (cut_hash)
        CROSS JOIN LATERAL jsonb_array_elements(d.document->'management') item
        WHERE b.protocol_hash = NEW.protocol_hash
          AND b.session_date = NEW.session_date
          AND item->>'action' = 'replace'
          AND jsonb_typeof(item->'slot') = 'number'
          AND item->>'slot' ~ '^(0|[1-9][0-9]*)$'
          AND (item->>'slot')::int = b.slot;
        IF NEW.document->'replacements' IS DISTINCT FROM expected_replacements THEN
          RAISE EXCEPTION 'v48 shadow cut replacements must match committed BE30 lineage' USING ERRCODE = '23514';
        END IF;
      END IF;
      RETURN NEW;
    END $guard$`
  yield* sql`CREATE TRIGGER v48_shadow_cuts_insert_guard BEFORE INSERT ON v48_shadow_cuts
    FOR EACH ROW EXECUTE FUNCTION enforce_v48_shadow_cut_insert()`
  yield* sql`CREATE FUNCTION enforce_v48_shadow_inference_insert() RETURNS trigger LANGUAGE plpgsql AS $guard$
    DECLARE
      cut_protocol text;
      cut_date date;
      cut_minute smallint;
    BEGIN
      SELECT protocol_hash, session_date, decision_minute INTO cut_protocol, cut_date, cut_minute
      FROM v48_shadow_cuts
      WHERE cut_hash = NEW.cut_hash;
      IF cut_protocol IS NULL THEN
        RAISE EXCEPTION 'Missing v48 shadow cut for inference' USING ERRCODE = '23503';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('v48-shadow:' || cut_protocol, 0));
      IF EXISTS (
        SELECT 1 FROM v48_shadow_history
        WHERE protocol_hash = cut_protocol AND session_date >= cut_date
      ) THEN
        RAISE EXCEPTION 'Cannot record v48 inference after session settlement' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM v48_shadow_cuts
        WHERE protocol_hash = cut_protocol AND session_date = cut_date
          AND decision_minute > cut_minute
          AND document->>'status' IN ('hard_flat', 'missed_flat')
      ) THEN
        RAISE EXCEPTION 'Cannot record v48 inference after closing flatten' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM v48_shadow_decisions WHERE cut_hash = NEW.cut_hash
      ) THEN
        RAISE EXCEPTION 'Cannot record v48 inference after decision completion' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $guard$`
  yield* sql`CREATE TRIGGER v48_shadow_inferences_insert_guard BEFORE INSERT ON v48_shadow_inferences
    FOR EACH ROW EXECUTE FUNCTION enforce_v48_shadow_inference_insert()`
  yield* sql`CREATE FUNCTION enforce_v48_shadow_decision_insert() RETURNS trigger LANGUAGE plpgsql AS $guard$
    DECLARE
      cut_row v48_shadow_cuts%ROWTYPE;
      inf_doc jsonb;
    BEGIN
      SELECT * INTO cut_row FROM v48_shadow_cuts WHERE cut_hash = NEW.cut_hash;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Missing v48 shadow cut for decision' USING ERRCODE = '23503';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('v48-shadow:' || cut_row.protocol_hash, 0));
      IF EXISTS (
        SELECT 1 FROM v48_shadow_history
        WHERE protocol_hash = cut_row.protocol_hash AND session_date >= cut_row.session_date
      ) THEN
        RAISE EXCEPTION 'Cannot complete v48 decision after session settlement' USING ERRCODE = '23514';
      END IF;
      IF cut_row.document->>'status' NOT IN ('hard_flat', 'missed_flat') AND EXISTS (
        SELECT 1 FROM v48_shadow_cuts
        WHERE protocol_hash = cut_row.protocol_hash AND session_date = cut_row.session_date
          AND decision_minute > cut_row.decision_minute
          AND document->>'status' IN ('hard_flat', 'missed_flat')
      ) THEN
        RAISE EXCEPTION 'Cannot complete pre-flatten v48 decision after closing flatten' USING ERRCODE = '23514';
      END IF;
      IF NEW.document->'management' IS DISTINCT FROM cut_row.document->'management' THEN
        RAISE EXCEPTION 'v48 decision management must match reserved cut management' USING ERRCODE = '23514';
      END IF;
      IF cut_row.batch_request_hash IS NULL AND COALESCE(NEW.document #> '{outcome,jev}', 'null'::jsonb) <> 'null'::jsonb THEN
        RAISE EXCEPTION 'v48 decision without reserved batch cannot carry Jev outcome' USING ERRCODE = '23514';
      END IF;
      SELECT document INTO inf_doc FROM v48_shadow_inferences WHERE cut_hash = NEW.cut_hash;
      IF NULLIF(NEW.document #> '{outcome,jev,inference}', 'null'::jsonb) IS DISTINCT FROM inf_doc THEN
        RAISE EXCEPTION 'v48 decision inference must match v48_shadow_inferences' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $guard$`
  yield* sql`CREATE TRIGGER v48_shadow_decisions_insert_guard BEFORE INSERT ON v48_shadow_decisions
    FOR EACH ROW EXECUTE FUNCTION enforce_v48_shadow_decision_insert()`
  yield* sql`CREATE FUNCTION enforce_v48_shadow_be30_insert() RETURNS trigger LANGUAGE plpgsql AS $guard$
    DECLARE
      replace_count integer;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('v48-shadow:' || NEW.protocol_hash, 0));
      IF EXISTS (
        SELECT 1 FROM v48_shadow_history
        WHERE protocol_hash = NEW.protocol_hash AND session_date >= NEW.session_date
      ) THEN
        RAISE EXCEPTION 'Cannot record v48 BE30 after session settlement' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM v48_shadow_cuts c
        JOIN v48_shadow_cuts f
          ON f.protocol_hash = c.protocol_hash AND f.session_date = c.session_date
        WHERE c.cut_hash = NEW.cut_hash
          AND f.decision_minute > c.decision_minute
          AND f.document->>'status' IN ('hard_flat', 'missed_flat')
      ) THEN
        RAISE EXCEPTION 'Cannot record v48 BE30 after closing flatten' USING ERRCODE = '23514';
      END IF;
      SELECT count(*)::int INTO replace_count
      FROM v48_shadow_decisions d
      CROSS JOIN LATERAL jsonb_array_elements(d.document->'management') item
      WHERE d.cut_hash = NEW.cut_hash
        AND item->>'action' = 'replace'
        AND jsonb_typeof(item->'slot') = 'number'
        AND item->>'slot' ~ '^(0|[1-9][0-9]*)$'
        AND (item->>'slot')::int = NEW.slot
        AND COALESCE(btrim(item->>'brokerOrderId'), '') <> ''
        AND COALESCE(btrim(item->>'clientOrderId'), '') <> ''
        AND COALESCE(item->>'stopPriceMicros', '') ~ '^[1-9][0-9]*$';
      IF replace_count <> 1 THEN
        RAISE EXCEPTION 'v48 BE30 slot must match exactly one replace command in decision' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $guard$`
  yield* sql`CREATE TRIGGER v48_shadow_be30_insert_guard BEFORE INSERT ON v48_shadow_be30
    FOR EACH ROW EXECUTE FUNCTION enforce_v48_shadow_be30_insert()`
  yield* sql`CREATE FUNCTION enforce_v48_shadow_decision_be30_commit() RETURNS trigger LANGUAGE plpgsql AS $guard$
    DECLARE
      cut_protocol text;
      cut_date date;
      expected_slots integer[];
      recorded_slots integer[];
    BEGIN
      SELECT protocol_hash, session_date INTO cut_protocol, cut_date
      FROM v48_shadow_cuts
      WHERE cut_hash = NEW.cut_hash;
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.document->'management') item
        WHERE item->>'action' = 'replace'
          AND (
            jsonb_typeof(item->'slot') <> 'number'
            OR NOT (COALESCE(item->>'slot', '') ~ '^(0|[1-9][0-9]*)$')
            OR (item->>'slot')::int NOT BETWEEN 0 AND 33
          )
      ) THEN
        RAISE EXCEPTION 'v48 decision contains malformed BE30 replace slot' USING ERRCODE = '23514';
      END IF;
      SELECT COALESCE(array_agg((item->>'slot')::int ORDER BY (item->>'slot')::int), ARRAY[]::integer[])
        INTO expected_slots
      FROM jsonb_array_elements(NEW.document->'management') item
      WHERE item->>'action' = 'replace';
      SELECT COALESCE(array_agg(slot::int ORDER BY slot::int), ARRAY[]::integer[])
        INTO recorded_slots
      FROM v48_shadow_be30
      WHERE protocol_hash = cut_protocol AND session_date = cut_date AND cut_hash = NEW.cut_hash;
      IF recorded_slots IS DISTINCT FROM expected_slots THEN
        RAISE EXCEPTION 'v48 decision BE30 replace commands must commit 1:1 with v48_shadow_be30' USING ERRCODE = '23514';
      END IF;
      RETURN NULL;
    END $guard$`
  yield* sql`CREATE CONSTRAINT TRIGGER v48_shadow_decisions_be30_commit
    AFTER INSERT ON v48_shadow_decisions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION enforce_v48_shadow_decision_be30_commit()`
  for (const name of [
    'v48_shadow_history',
    'v48_shadow_cuts',
    'v48_shadow_inferences',
    'v48_shadow_decisions',
    'v48_shadow_be30',
  ]) {
    yield* sql`CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON ${sql(name)}
      FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
    yield* sql`CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ${sql(name)}
      FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`
  }
})

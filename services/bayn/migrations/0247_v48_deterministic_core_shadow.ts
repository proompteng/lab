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
      document->>'protocolHash' IS NOT DISTINCT FROM protocol_hash AND
      document #>> '{source,calendar,date}' IS NOT DISTINCT FROM session_date::text AND
      document->>'roundTripBps' IS NOT DISTINCT FROM '2' AND
      jsonb_array_length(document->'returns') IS NOT DISTINCT FROM 4 AND
      jsonb_typeof(document #> '{returns,0}') = 'number' AND
      jsonb_typeof(document #> '{returns,1}') = 'number' AND
      jsonb_typeof(document #> '{returns,2}') = 'number' AND
      jsonb_typeof(document #> '{returns,3}') = 'number'
    ),
    PRIMARY KEY (protocol_hash, session_date)
  )`
  // Reserve the immutable input before a provider call. A missing result never permits a second dispatch.
  yield* sql`CREATE TABLE v48_shadow_cuts (
    protocol_hash text NOT NULL CHECK (protocol_hash ~ '^[a-f0-9]{64}$'),
    session_date date NOT NULL,
    decision_minute smallint NOT NULL CHECK (decision_minute BETWEEN 0 AND 389),
    cut_hash text UNIQUE NOT NULL CHECK (cut_hash ~ '^[a-f0-9]{64}$'),
    document jsonb NOT NULL CHECK (
      document #>> '{identity,schemaVersion}' IS NOT DISTINCT FROM 'bayn.jev.protocol.v48' AND
      document #>> '{identity,protocolHash}' IS NOT DISTINCT FROM protocol_hash AND
      document #>> '{cut,source,calendar,date}' IS NOT DISTINCT FROM session_date::text AND
      document #>> '{cut,decisionMinute}' IS NOT DISTINCT FROM decision_minute::text AND
      document ? 'batch' AND (document->'batch' = 'null'::jsonb OR
        COALESCE(document #>> '{batch,requestHash}', '') ~ '^[a-f0-9]{64}$')
    ),
    PRIMARY KEY (protocol_hash, session_date, decision_minute)
  )`
  // Retain provider evidence before waiting for an IEX acknowledgment or a first print.
  yield* sql`CREATE TABLE v48_shadow_inferences (
    cut_hash text PRIMARY KEY REFERENCES v48_shadow_cuts(cut_hash),
    document jsonb NOT NULL CHECK (
      COALESCE(document->>'requestHash', '') ~ '^[a-f0-9]{64}$' AND
      COALESCE(document->>'responseHash', '') ~ '^[a-f0-9]{64}$' AND
      jsonb_typeof(document #> '{response,answers}') IS NOT DISTINCT FROM 'object'
    )
  )`
  yield* sql`CREATE TABLE v48_shadow_decisions (
    cut_hash text PRIMARY KEY REFERENCES v48_shadow_cuts(cut_hash),
    decision_hash text UNIQUE NOT NULL CHECK (decision_hash ~ '^[a-f0-9]{64}$'),
    document jsonb NOT NULL CHECK (
      document->>'cutHash' IS NOT DISTINCT FROM cut_hash AND
      document->>'schemaVersion' IS NOT DISTINCT FROM 'bayn.jev-v48-shadow-decision.v1'
    )
  )`
  yield* sql`CREATE TABLE v48_shadow_be30 (
    protocol_hash text NOT NULL CHECK (protocol_hash ~ '^[a-f0-9]{64}$'),
    session_date date NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 0 AND 33),
    cut_hash text NOT NULL REFERENCES v48_shadow_decisions(cut_hash),
    PRIMARY KEY (protocol_hash, session_date, slot)
  )`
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

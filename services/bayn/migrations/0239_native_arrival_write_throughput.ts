import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // Chunk payloads are already gzip-compressed; skip futile TOAST pglz re-compression on insert.
  yield* sql`ALTER TABLE native_arrival_chunks ALTER COLUMN compressed SET STORAGE EXTERNAL`
  // Select only the prefix metadata columns needed by the append guard instead of reading the toasted payload column.
  yield* sql`CREATE OR REPLACE FUNCTION native_arrival_append_guard() RETURNS trigger LANGUAGE plpgsql AS $guard$
    DECLARE
      prior_ordinal bigint;
      prior_content_hash text;
      prior_header jsonb;
      material jsonb;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.capture_id, 49181));
      SELECT ordinal, content_hash, header::jsonb
        INTO prior_ordinal, prior_content_hash, prior_header
        FROM native_arrival_chunks
        WHERE capture_id = NEW.capture_id
        ORDER BY ordinal DESC
        LIMIT 1;
      IF TG_TABLE_NAME = 'native_arrival_chunks' THEN
        IF EXISTS (SELECT 1 FROM native_arrival_ends WHERE capture_id = NEW.capture_id) THEN
          RAISE EXCEPTION 'native arrival epoch is already stopped' USING ERRCODE = '55000';
        END IF;
        material := NEW.header::jsonb;
        IF NEW.ordinal IS DISTINCT FROM coalesce(prior_ordinal + 1, 0)
          OR (material->>'firstConsumerSequence')::numeric IS DISTINCT FROM coalesce((prior_header->>'lastConsumerSequence')::numeric + 1, 1)
          OR material->>'previousHash' IS DISTINCT FROM prior_content_hash
          OR (prior_ordinal IS NOT NULL AND (material->>'firstAvailableAtMs')::numeric < (prior_header->>'lastAvailableAtMs')::numeric)
        THEN RAISE EXCEPTION 'native arrival chunk does not extend the exact ordered prefix' USING ERRCODE = '23514'; END IF;
      ELSE
        material := NEW.payload;
        IF (material->>'durableConsumerSequence')::numeric IS DISTINCT FROM coalesce((prior_header->>'lastConsumerSequence')::numeric, 0)
          OR material->>'lastChunkHash' IS DISTINCT FROM prior_content_hash
        THEN RAISE EXCEPTION 'native arrival stop differs from the durable prefix' USING ERRCODE = '23514'; END IF;
      END IF;
      RETURN NEW;
    END $guard$`
})

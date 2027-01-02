import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Allow zstd-compressed bayn.native-arrival-chunk.v2 rows alongside legacy
// gzip bayn.native-arrival-chunk.v1 rows using instant metadata-only DDL
// (NOT VALID avoids scanning the retained 100+ GB table under lock_timeout).
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`DO $migration$
  DECLARE previous_check text;
  BEGIN
    LOCK TABLE public.native_arrival_chunks IN ACCESS EXCLUSIVE MODE;
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_check
    FROM pg_constraint
    WHERE conrelid = 'public.native_arrival_chunks'::regclass
      AND conname = 'native_arrival_chunks_check'
      AND contype = 'c';
    EXECUTE format($check$
      ALTER TABLE public.native_arrival_chunks DROP CONSTRAINT native_arrival_chunks_check,
        ADD CONSTRAINT native_arrival_chunks_check CHECK (
          (%s) OR ((
            octet_length(header) BETWEEN 1 AND 4096
            AND encode(sha256(convert_to(header, 'UTF8')), 'hex') = content_hash
            AND header::jsonb->>'schemaVersion' IS NOT DISTINCT FROM 'bayn.native-arrival-chunk.v2'
            AND header::jsonb->>'compression' IS NOT DISTINCT FROM 'zstd'
            AND header::jsonb->>'captureId' IS NOT DISTINCT FROM capture_id
            AND header::jsonb->>'ordinal' IS NOT DISTINCT FROM ordinal::text
            AND (header::jsonb->>'firstConsumerSequence')::numeric >= 1
            AND (header::jsonb->>'lastConsumerSequence')::numeric >= (header::jsonb->>'firstConsumerSequence')::numeric
            AND (header::jsonb->>'firstAvailableAtMs')::numeric <= (header::jsonb->>'lastAvailableAtMs')::numeric
            AND (header::jsonb->>'uncompressedBytes')::numeric BETWEEN 1 AND 4194304
            AND header::jsonb->>'recordsHash' ~ '^[0-9a-f]{64}$'
          ) IS TRUE)
        ) NOT VALID
    $check$, previous_check);
  END $migration$`
})

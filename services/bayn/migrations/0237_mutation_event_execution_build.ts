import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // Historical mutation rows stay NULL (unknown); never backfill from authority generation or time.
  // Keep event_id stable for existing evidence/research readers and bind writer provenance via execution_build_digest.
  yield* sql`ALTER TABLE mutation_events
    ADD COLUMN execution_build jsonb,
    ADD COLUMN execution_build_digest text,
    ADD CONSTRAINT mutation_events_execution_build_check CHECK (
      (execution_build IS NULL AND execution_build_digest IS NULL) OR (
        jsonb_typeof(execution_build) = 'object'
        AND execution_build - ARRAY['sourceRevision', 'imageRepository', 'imageDigest'] = '{}'::jsonb
        AND (execution_build ? 'sourceRevision')
        AND (execution_build ? 'imageRepository')
        AND (execution_build ? 'imageDigest')
        AND jsonb_typeof(execution_build->'sourceRevision') = 'string'
        AND jsonb_typeof(execution_build->'imageRepository') = 'string'
        AND jsonb_typeof(execution_build->'imageDigest') = 'string'
        AND (execution_build->>'sourceRevision') ~ '^[0-9a-f]{40}$'
        AND (execution_build->>'imageRepository') ~ '^[a-z0-9.-]+(:[0-9]+)?/[a-z0-9._/-]+$'
        AND (execution_build->>'imageDigest') ~ '^sha256:[0-9a-f]{64}$'
        AND execution_build_digest ~ '^[0-9a-f]{64}$'
        AND execution_build_digest = encode(
          sha256(
            convert_to(
              '{"eventId":"' || event_id
                || '","executionBuild":{"imageDigest":"' || (execution_build->>'imageDigest')
                || '","imageRepository":"' || (execution_build->>'imageRepository')
                || '","sourceRevision":"' || (execution_build->>'sourceRevision')
                || '"},"schemaVersion":"bayn.mutation-execution-build.v1"}',
              'UTF8'
            )
          ),
          'hex'
        )
      ) IS TRUE
    )`
})

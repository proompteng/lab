import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Redacted, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { postgresMigrations } from '@/src/db/postgres-migrations'
import { provideTestLayer } from '@/src/effect-test-support'
import { sha256 } from '@/src/hash'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import {
  ControllerBuildCoverageStatus,
  ControllerBuildGroupSchema,
  ControllerBuildTruncationReason,
  DiagnosticEvidenceClass,
} from '@/tools/operations/postclose-controller-evidence/core'
import {
  readBoundedControllerBuildEvidence,
  readPostcloseStandbyWitness,
} from '@/tools/operations/postclose-controller-evidence/postgres'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe

const mainAccount = 'paper-main-postclose-fixture'
const macroAccount = 'paper-macro-postclose-fixture'
const mainKey = sha256('postclose-fixture-main-key')
const macroKey = sha256('postclose-fixture-macro-key')
const revOld = '3cee2b71a641363c11bca664642ebd9ce75a822f'
const revNew = 'd8eaaea5b7f8fcb97169dc8e2b045d242dcc0ecf'
const digestOld = `sha256:${sha256('postclose-fixture-image-old')}`
const digestNew = `sha256:${sha256('postclose-fixture-image-new')}`
const startAt = '2026-12-08T14:30:00.000000Z'
const endAt = '2026-12-08T21:00:00.000000Z'

const collectPlanNodes = (node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  const record = node as Record<string, unknown>
  if (typeof record['Node Type'] === 'string') out.push(record)
  const plans = record['Plans']
  if (Array.isArray(plans)) {
    for (const child of plans) collectPlanNodes(child, out)
  }
  return out
}

const seedFixture = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const obsGen = sha256('postclose-obs-gen')
  const mainGen = sha256('postclose-main-gen')
  const macroGen = sha256('postclose-macro-gen')
  const recMain = sha256('postclose-rec-main')
  const recMacro = sha256('postclose-rec-macro')

  yield* sql`
    INSERT INTO public.reconciliations (
      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at
    ) VALUES
      (${recMain}, 'bayn.paper-reconciliation.v1', ${mainAccount}, ${recMain}, ${recMain}, ${recMain}, 'EXACT', '[]'::jsonb, '2026-12-08T14:34:00Z'::timestamptz),
      (${recMacro}, 'bayn.paper-reconciliation.v1', ${macroAccount}, ${recMacro}, ${recMacro}, ${recMacro}, 'EXACT', '[]'::jsonb, '2026-12-08T14:34:00Z'::timestamptz)
  `
  yield* sql`
    INSERT INTO public.authority_generations (
      generation_hash, schema_version, maximum, authority_version, activated_at
    ) VALUES (${obsGen}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, '2026-11-01T00:00:00Z'::timestamptz)
  `
  yield* sql`
    INSERT INTO public.authority_generations (
      generation_hash, schema_version, activation_schema_version, previous_generation_hash, maximum, authority_version,
      activation_source_revision, activation_image_repository, activation_image_digest,
      strategy_name, strategy_behavior_hash, strategy_parameter_hash, strategy_parameter_schema_version,
      strategy_protocol_hash, account_id, broker_identity_schema_version, broker_identity_hash, broker_provider,
      broker_environment, risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
      research_plan_hash, activated_at
    ) VALUES
      (${mainGen}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3', ${obsGen}, 'PAPER', 2,
       ${revOld}, 'registry.example/bayn', ${digestOld}, 'jev', ${mainGen}, ${mainGen}, 'bayn.jev.protocol.v44',
       ${mainGen}, ${mainAccount}, 'bayn.broker-identity.v2', ${mainKey}, 'alpaca', 'sandbox',
       ${mainGen}, ${mainGen}, ${recMain}, ${recMain}, ${mainGen}, '2026-12-01T00:00:00Z'::timestamptz),
      (${macroGen}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3', ${obsGen}, 'PAPER', 3,
       ${revOld}, 'registry.example/bayn', ${digestOld}, 'jev', ${macroGen}, ${macroGen}, 'bayn.intraday-alpha-policy.v3',
       ${macroGen}, ${macroAccount}, 'bayn.broker-identity.v2', ${macroKey}, 'alpaca', 'sandbox',
       ${macroGen}, ${macroGen}, ${recMacro}, ${recMacro}, ${macroGen}, '2026-12-01T00:00:00Z'::timestamptz)
  `
  yield* sql`
    INSERT INTO public.broker_observations (
      account_id, source_revision, generation, available, poll_started_at, observed_at, completed_at, snapshot_hash, state_hash
    ) VALUES (
      ${mainAccount}, ${revNew}, 10, true,
      '2026-12-08T21:05:00Z'::timestamptz, '2026-12-08T21:05:01Z'::timestamptz, '2026-12-08T21:05:02Z'::timestamptz,
      ${sha256('snap-main')}, ${sha256('state-main')}
    )
  `

  // Seed historical rows (outside interval), Dec 8 Main rows with large incompressible TOAST blobs + rolling deploy
  // transitions + MISSING executionBuild + boundary timestamps (exact startAt included, exact endAt excluded),
  // plus Dec 8 Macro rows that must NEVER leak into Main's controllerBuilds.
  yield* sql`
    WITH blobs AS (
      SELECT
        (SELECT string_agg(md5(i::text || 'small'), '') FROM generate_series(1, 200) i) AS small_blob,
        (SELECT string_agg(md5(i::text || 'large-abstention'), '') FROM generate_series(1, 1400) i) AS large_blob
    )
    INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
    -- 3,000 tiny historical rows outside window so planner naturally selects execution_controller_observations_time
    SELECT
      CASE WHEN g % 2 = 0 THEN ${mainKey}::text ELSE ${macroKey}::text END,
      '2026-11-01T14:30:00Z'::timestamptz + (g * interval '5 minutes'),
      jsonb_build_object(
        'controller_key', CASE WHEN g % 2 = 0 THEN ${mainKey}::text ELSE ${macroKey}::text END,
        'last_pass', jsonb_build_object(
          'executionBuild', jsonb_build_object('sourceRevision', '0000000000000000000000000000000000000000', 'imageDigest', ${digestOld}::text)
        )
      )
    FROM generate_series(1, 3000) g
    UNION ALL
    -- 60 Dec 8 Main rows inside [14:30Z, 21:00Z): exact startAt included, rolling deploy interleaved, 2 MISSING rows
    SELECT
      ${mainKey}::text,
      '2026-12-08T14:30:00Z'::timestamptz + ((g - 1) * interval '6 minutes'),
      jsonb_build_object(
        'controller_key', ${mainKey}::text,
        'last_pass', CASE
          WHEN g >= 59 THEN jsonb_build_object(
            'blob', (CASE WHEN g % 3 = 0 THEN blobs.large_blob ELSE blobs.small_blob END) || g::text
          )
          WHEN g <= 25 OR g IN (27, 29) THEN jsonb_build_object(
            'executionBuild', jsonb_build_object('sourceRevision', ${revOld}::text, 'imageDigest', ${digestOld}::text),
            'blob', (CASE WHEN g % 3 = 0 THEN blobs.large_blob ELSE blobs.small_blob END) || g::text
          )
          ELSE jsonb_build_object(
            'executionBuild', jsonb_build_object('sourceRevision', ${revNew}::text, 'imageDigest', ${digestNew}::text),
            'blob', (CASE WHEN g % 3 = 0 THEN blobs.large_blob ELSE blobs.small_blob END) || g::text
          )
        END
      )
    FROM generate_series(1, 60) g CROSS JOIN blobs
    UNION ALL
    -- Exact endAtExclusive boundary row for Main (MUST be excluded)
    SELECT
      ${mainKey}::text,
      '2026-12-08T21:00:00Z'::timestamptz,
      jsonb_build_object(
        'controller_key', ${mainKey}::text,
        'last_pass', jsonb_build_object(
          'executionBuild', jsonb_build_object('sourceRevision', 'ffffffffffffffffffffffffffffffffffffffff', 'imageDigest', ${digestNew}::text),
          'blob', blobs.small_blob
        )
      )
    FROM blobs
    UNION ALL
    -- 20 Dec 8 Macro rows inside window (MUST NOT leak into Main)
    SELECT
      ${macroKey}::text,
      '2026-12-08T15:00:00Z'::timestamptz + (g * interval '1 minute'),
      jsonb_build_object(
        'controller_key', ${macroKey}::text,
        'last_pass', jsonb_build_object(
          'executionBuild', jsonb_build_object('sourceRevision', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'imageDigest', ${digestOld}::text),
          'blob', blobs.small_blob || g::text
        )
      )
    FROM generate_series(1, 20) g CROSS JOIN blobs
  `
  yield* sql`ANALYZE public.execution_controller_observations, public.authority_generations, public.reconciliations, public.broker_observations`
})

integration('post-close bounded controller evidence PostgreSQL integration', () => {
  test('matches single-SQL key-constrained semantics losslessly, uses indexed plans, and emits exact truncation', async () => {
    const url = localPostgresTestUrl(baynTestPostgresUrl)
    const layer = Layer.mergeAll(
      NodeServices.layer,
      PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }),
    )

    await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          yield* postgresMigrations
          yield* seedFixture
          const sql = yield* PgClient.PgClient

          // 1. Exact single-SQL key-constrained reference aggregate (ground truth for Main in [startAt, endAt))
          const referenceRows = yield* sql`
            WITH ctrl AS (
              SELECT status->'last_pass'->'executionBuild' AS b, recorded_at
              FROM public.execution_controller_observations
              WHERE controller_key = ${mainKey}
                AND recorded_at >= ${startAt}::timestamptz
                AND recorded_at <  ${endAt}::timestamptz
            )
            SELECT
              COALESCE(b->>'sourceRevision', 'MISSING') AS rev,
              COALESCE(b->>'imageDigest', 'MISSING') AS digest,
              count(*)::integer AS n,
              to_char(min(recorded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS lo,
              to_char(max(recorded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS hi
            FROM ctrl
            GROUP BY 1, 2
            ORDER BY lo, rev, digest
          `
          const reference = yield* Schema.decodeUnknownEffect(Schema.Array(ControllerBuildGroupSchema))(referenceRows)
          expect(reference.reduce((sum, row) => sum + row.n, 0)).toBe(60)

          // 2. Bounded byte-budgeted multi-chunk read (force multiple chunks via 120 KiB byte budget)
          const bounded = yield* readBoundedControllerBuildEvidence(sql, {
            accountId: mainAccount,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            startAt,
            endAtExclusive: endAt,
            requireStandby: false,
            maxRowsPerChunk: 20,
            maxDiskBytesPerChunk: 120_000,
            chunkTimeoutMs: 2_000,
          })
          expect(bounded.status).toBe(ControllerBuildCoverageStatus.Complete)
          expect(bounded.complete).toBe(true)
          expect(bounded.truncationReason).toBeNull()
          expect(bounded.coverage.totalObservations).toBe(60)
          expect(bounded.coverage.scannedObservations).toBe(60)
          expect(bounded.coverage.remainingObservations).toBe(0)
          expect(bounded.coverage.chunksCompleted).toBeGreaterThan(3)
          expect(bounded.coverage.totalStatusDiskBytes).toBeGreaterThan(500_000)
          expect(bounded.coverage.scannedStatusDiskBytes).toBe(bounded.coverage.totalStatusDiskBytes)
          // Exact semantic parity: same rev/digest/n/lo/hi, no Macro leakage, no out-of-window rows
          expect(bounded.builds).toEqual(reference)

          // 3. Structured exact truncation when chunk budget stops before end of interval
          const truncated = yield* readBoundedControllerBuildEvidence(sql, {
            accountId: mainAccount,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            startAt,
            endAtExclusive: endAt,
            requireStandby: false,
            maxRowsPerChunk: 10,
            maxDiskBytesPerChunk: 120_000,
            maxChunks: 2,
          })
          expect(truncated.status).toBe(ControllerBuildCoverageStatus.Truncated)
          expect(truncated.complete).toBe(false)
          expect(truncated.truncationReason).toBe(ControllerBuildTruncationReason.ChunkLimitExceeded)
          expect(truncated.coverage.chunksCompleted).toBe(2)
          expect(truncated.coverage.scannedObservations).toBeGreaterThan(0)
          expect(truncated.coverage.remainingObservations).toBe(
            truncated.coverage.totalObservations - truncated.coverage.scannedObservations,
          )
          expect(truncated.coverage.coveredThroughObservationId).not.toBeNull()
          expect(truncated.coverage.nextObservationId).not.toBeNull()

          // 4. Plain EXPLAIN (FORMAT JSON) plan verification: Pass 1 uses execution_controller_observations_time,
          //    Pass 2 uses execution_controller_observations_pkey (zero Seq Scan on execution_controller_observations).
          const pass1Explain = yield* sql`
            EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT observation_id::text, xmin::text, recorded_at, pg_column_size(status)
            FROM public.execution_controller_observations
            WHERE controller_key = ANY(${[mainKey]}::text[])
              AND recorded_at >= ${startAt}::timestamptz
              AND recorded_at <  ${endAt}::timestamptz
            ORDER BY observation_id
          `
          const pass1Plan = (pass1Explain[0] as { readonly 'QUERY PLAN': readonly [{ readonly Plan: unknown }] })[
            'QUERY PLAN'
          ][0].Plan
          const pass1Nodes = collectPlanNodes(pass1Plan)
          expect(
            pass1Nodes.some(
              (node) =>
                node['Relation Name'] === 'execution_controller_observations' && node['Node Type'] === 'Seq Scan',
            ),
          ).toBe(false)
          expect(pass1Nodes.some((node) => node['Index Name'] === 'execution_controller_observations_time')).toBe(true)
          // Zero TOAST detoast proof: total buffers stay far below the TOAST block count (>1 MB TOAST = >128 8-KiB pages)
          const pass1Buffers =
            Number((pass1Plan as Record<string, unknown>)['Shared Hit Blocks'] ?? 0) +
            Number((pass1Plan as Record<string, unknown>)['Shared Read Blocks'] ?? 0)
          const minimumToastBlocks = Math.floor(bounded.coverage.totalStatusDiskBytes / 8192)
          expect(minimumToastBlocks).toBeGreaterThan(80)
          expect(pass1Buffers).toBeLessThan(Math.floor(minimumToastBlocks / 2))

          const sampleRefs = yield* sql`
            SELECT observation_id::text AS id, xmin::text AS version
            FROM public.execution_controller_observations
            WHERE controller_key = ${mainKey}
              AND recorded_at >= ${startAt}::timestamptz
              AND recorded_at <  ${endAt}::timestamptz
            ORDER BY observation_id
            LIMIT 8
          `
          const sampleIds = sampleRefs.map((row) => String((row as Record<string, unknown>)['id']))
          const sampleVersions = sampleRefs.map((row) => String((row as Record<string, unknown>)['version']))
          const pass2Explain = yield* sql`
            EXPLAIN (FORMAT JSON)
            WITH expected(observation_id, version) AS (
              SELECT * FROM unnest(${sampleIds}::bigint[], ${sampleVersions}::text[])
            ),
            matched AS (
              SELECT o.recorded_at, o.status->'last_pass'->'executionBuild' AS build
              FROM expected e
              JOIN public.execution_controller_observations o
                ON o.observation_id = e.observation_id
               AND o.xmin::text = e.version
               AND o.controller_key = ANY(${[mainKey]}::text[])
               AND o.recorded_at >= ${startAt}::timestamptz
               AND o.recorded_at <  ${endAt}::timestamptz
            )
            SELECT COALESCE(build->>'sourceRevision', 'MISSING'), COALESCE(build->>'imageDigest', 'MISSING'),
              count(*), min(recorded_at), max(recorded_at)
            FROM matched GROUP BY 1, 2
          `
          const pass2Nodes = collectPlanNodes(
            (pass2Explain[0] as { readonly 'QUERY PLAN': readonly [{ readonly Plan: unknown }] })['QUERY PLAN'][0].Plan,
          )
          expect(pass2Nodes.some((node) => node['Index Name'] === 'execution_controller_observations_pkey')).toBe(true)
          expect(
            pass2Nodes.some(
              (node) =>
                node['Relation Name'] === 'execution_controller_observations' && node['Node Type'] === 'Seq Scan',
            ),
          ).toBe(false)

          // 5. Full post-close standby witness preserves all 5 subsections + promotionEligible=false
          const witness = yield* readPostcloseStandbyWitness(sql, {
            accountId: mainAccount,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            sessionDate: '2026-12-08',
            startAt,
            endAtExclusive: endAt,
            sealedBindingSha256: sha256('dec8-sealed-binding'),
            promotionEligible: false,
            requireStandby: false,
            maxRowsPerChunk: 20,
            maxDiskBytesPerChunk: 120_000,
          })
          expect(witness.scope.promotionEligible).toBe(false)
          expect(witness.scope.evidenceClass).toBe(DiagnosticEvidenceClass.DiagnosticOnlyNonQualifying)
          expect(witness.brokerObs.map((row) => row.account_id)).toEqual([mainAccount])
          expect(witness.reconciliations.map((row) => row.account_id)).toEqual([mainAccount])
          expect(witness.controllerBuilds.complete).toBe(true)
          expect(witness.controllerBuilds.builds).toEqual(reference)
          expect(witness.omittedAndUnmeasuredSources.length).toBeGreaterThanOrEqual(4)
        }),
        layer,
      ),
    )
  })
})

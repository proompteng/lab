import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Config, Data, Effect, Option, Stdio, Stream } from 'effect'

import { PostgresClientLive, PostgresTlsServerNameSchema } from '@/src/db/postgres-client'
import { canonicalHashV1Result, sha256 } from '@/src/hash'

class ConversionError extends Data.TaggedError('ConversionError')<{ readonly message: string }> {}
const invalid = (message: string) => new ConversionError({ message })

const observation = 'intraday_candidate_observations'
const decision = 'autonomous_cycle_shadow_decisions'
const sources = {
  [observation]: ['content_hash', 'content_hash', null],
  jev_evaluation_requests: ['request_id', 'request_id', 'requestId'],
  jev_inference_handoffs: ['request_id', 'handoff_hash', 'handoffHash'],
  jev_evaluation_receipts: ['request_id', 'receipt_hash', 'receiptHash'],
  jev_batch_plans: ['batch_id', 'batch_id', 'batchId'],
  jev_batch_results: ['batch_id', 'result_hash', 'resultHash'],
  [decision]: ['cycle_id', 'decision_hash', 'contentHash'],
} as const

type Source = keyof typeof sources
const isSource = (name: string): name is Source => Object.hasOwn(sources, name)

interface Row {
  readonly key: string
  readonly identity: string
  readonly body: Record<string, unknown>
  readonly digest: string
  readonly seal: string | null
  readonly xid: string | null
  readonly bytes: number
  readonly resolvable: boolean
  readonly eligible: boolean
  readonly pending: boolean
}

// Only the owner can run this under the cutover fence. Never disable triggers. The same
// transaction holds the writer lock, replaces the mutation rejection with a conversion
// derived solely from OLD, verifies the result, and restores the exact original guard.
const rewrite = (sql: PgClient.PgClient, source: Source, keys: string[]) =>
  Effect.gen(function* () {
    const guard = source === decision ? source + '_append_only' : source + '_immutable'
    const [original] = yield* sql<{ readonly definition: string }>`
      SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
      WHERE tgrelid = ${'public.' + source}::regclass AND tgname = ${guard} AND tgenabled = 'O'
        AND tgfoid = 'public.reject_evidence_mutation()'::regprocedure AND tgtype = 27`
    if (original === undefined) return yield* invalid('Unexpected evidence mutation guard')
    if (source === decision) {
      yield* sql`CREATE OR REPLACE FUNCTION pg_temp.repack_evidence() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'immutable evidence'; END IF;
          NEW := OLD;
          NEW.observation_hash := public.decision_observation_hash(OLD.document);
          NEW.batch_id := OLD.document #>> '{strategyDecision,evidence,batchPlan,batchId}';
          NEW.document := public.compact_cycle_document(OLD.document, NEW.observation_hash);
          RETURN NEW;
        END $fn$`
    } else {
      // Reuse the exact 0291 projections and date parsing without minting a historical xid.
      const [projection] = yield* sql<{ readonly code: string }>`
        SELECT prosrc AS code FROM pg_proc WHERE oid = ${'public.populate_' + source + '_metadata()'}::regprocedure`
      const stamp = 'NEW.inserted_xid := pg_catalog.pg_current_xact_id();'
      if (!projection?.code.includes(stamp) || !projection.code.trimEnd().endsWith('END'))
        return yield* invalid('Unexpected 0291 projection')
      const code = projection.code
        .replace(
          'BEGIN',
          `BEGIN
        IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'immutable evidence'; END IF;
        NEW := OLD;`,
        )
        .replace(stamp, '')
        .replace(
          /RETURN NEW;\s*END\s*$/,
          source === observation
            ? 'NEW.payload := public.compact_candidate_payload(OLD.payload); RETURN NEW; END'
            : 'RETURN NEW; END',
        )
      yield* sql.unsafe(
        `CREATE OR REPLACE FUNCTION pg_temp.repack_evidence() RETURNS trigger LANGUAGE plpgsql AS $fn$${code}$fn$`,
      )
    }
    yield* sql.unsafe(`CREATE OR REPLACE TRIGGER ${guard} BEFORE UPDATE OR DELETE ON public.${source}
      FOR EACH ROW EXECUTE FUNCTION pg_temp.repack_evidence()`)
    const [key] = sources[source]
    const column = source === decision ? 'document' : 'payload'
    yield* sql`UPDATE public.${sql(source)} SET ${sql(column)} = ${sql(column)}
      WHERE ${sql(key)} IN ${sql.in(keys)}`
    yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
    yield* sql.unsafe(original.definition.replace('CREATE TRIGGER', 'CREATE OR REPLACE TRIGGER'))
    yield* sql`DROP FUNCTION pg_temp.repack_evidence()`
  })

export const compactCycleEvidencePage = (
  sql: PgClient.PgClient,
  source: Source,
  after: string,
  highWater: string,
  limit: number,
  apply: boolean,
  prior = '0'.repeat(64),
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const large = source === observation || source === decision
      if (
        !isSource(source) ||
        !/^[a-f0-9]{64}$/.test(highWater) ||
        !/^[a-f0-9]{64}$/.test(prior) ||
        (after !== '' && !/^[a-f0-9]{64}$/.test(after)) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > (large ? 8 : 128)
      )
        return yield* invalid('Expected a table, SHA-256 keys and page of 1–8 large or 1–128 smaller records')
      yield* sql`SET LOCAL lock_timeout = '2s'`
      // Grandfathered versions must keep their original bytes and absent provenance.
      // PostgreSQL rechecks NOT VALID constraints on any UPDATE, even a metadata-only one.
      const [checks] = yield* sql<{ readonly test: string | null }>`
      SELECT string_agg(format('(%s) IS NOT FALSE', pg_get_expr(conbin, conrelid)), ' AND ') AS test
      FROM pg_constraint WHERE conrelid = ${'public.' + source}::regclass AND contype = 'c' AND NOT convalidated`
      const eligible = sql.unsafe(checks?.test ?? 'TRUE')
      const [key, identity, signature] = sources[source]
      const document = source === decision
      const column = document ? 'document' : 'payload'
      const body = document
        ? sql`cycle_decision_document(document)`
        : source === observation
          ? sql`candidate_observation_payload(payload)`
          : sql`payload`
      const pending = document
        ? sql`(document #>> '{strategyDecision,evidence,observation,schemaVersion}' IS NOT NULL OR
         document #>> '{bindings,decisionMarketData,snapshotId}' IS NOT NULL OR
         document #>> '{bindings,executionMarketData,snapshotId}' IS NOT NULL)`
        : source === observation
          ? sql`payload_sha256 IS NULL OR payload #>> '{manifest,schemaVersion}' IN
         ('bayn.streaming-market-snapshot.v1','bayn.simulated-market-snapshot.v2')`
          : sql`payload_sha256 IS NULL`
      // The read-only pass validates the proposed mapping before the first writer swap.
      // On apply the transaction checks these same bytes after installing the references.
      const resolvable =
        document && !apply
          ? sql`CASE WHEN pending AND eligible THEN
            public.cycle_decision_document(public.compact_cycle_document(body,
              public.decision_observation_hash(body)))::text = body::text ELSE true END`
          : sql`true`
      const read = (verify: boolean) => sql<Row>`WITH page AS MATERIALIZED (
      SELECT ${sql(key)} AS key, ${sql(identity)} AS identity, ${body} AS body,
        ${
          document
            ? sql`NULL::text AS xid, (SELECT m.document_digest FROM public.execution_shadow_decision_metadata m
          WHERE m.cycle_id = src.cycle_id AND m.decision_hash = src.decision_hash) AS seal`
            : sql`inserted_xid::text AS xid, encode(payload_sha256, 'hex') AS seal`
        },
        pg_column_size(${sql(column)}) AS bytes, (${pending}) AS pending, (${eligible}) AS eligible
      FROM public.${sql(source)} src WHERE ${sql(key)} > ${after} AND ${sql(key)} <= ${highWater}
      ORDER BY ${sql(key)} LIMIT ${limit})
      SELECT key, identity, xid, seal, bytes, pending, eligible, ${resolvable} AS resolvable, ${verify ? sql`body` : sql`NULL`} AS body,
        encode(sha256(convert_to(body::text,'UTF8')), 'hex') AS digest FROM page ORDER BY key`
      const before = yield* read(true)
      let digest = prior
      for (const row of before) {
        if (row.resolvable !== true) return yield* invalid(`Unresolvable evidence on ${source} ${row.key}`)
        const material = { ...row.body }
        if (signature !== null) {
          if (material[signature] !== row.identity) return yield* invalid(`Wrong identity on ${source} ${row.key}`)
          delete material[signature]
        }
        if (
          (yield* Effect.fromResult(canonicalHashV1Result(material))) !== row.identity ||
          (row.seal !== null && row.digest !== row.seal)
        )
          return yield* invalid(`Invalid digest on ${source} ${row.key}`)
        digest = sha256(digest + row.key + row.identity + row.digest)
      }
      const keys = before.filter((r) => r.pending && r.eligible).map((r) => r.key)
      const changed = apply && keys.length > 0
      if (changed) {
        // Hold the writer lock only for the rewrite and its exact readback.
        yield* sql`LOCK TABLE public.${sql(source)} IN SHARE ROW EXCLUSIVE MODE NOWAIT`
        yield* rewrite(sql, source, keys)
      }
      const result = changed ? yield* read(false) : before
      if (result.length !== before.length) return yield* invalid('Evidence page changed during conversion')
      for (const [i, row] of before.entries()) {
        const mapped = result[i]
        if (
          mapped?.key !== row.key ||
          mapped.identity !== row.identity ||
          mapped.digest !== row.digest ||
          mapped.xid !== row.xid ||
          (apply && row.eligible && (mapped.pending || (!document && mapped.seal !== row.digest)))
        )
          return yield* invalid(`Inexact mapping on ${source} ${row.key}`)
      }
      return {
        source,
        highWater,
        digest,
        retained: before.filter((r) => r.pending && !r.eligible).length,
        next: before.at(-1)?.key ?? after,
        verified: before.length,
        pending: keys.length,
        changed: changed ? keys.length : 0,
        beforeBytes: before.reduce((n, r) => n + r.bytes, 0),
        afterBytes: result.reduce((n, r) => n + r.bytes, 0),
      }
    }),
  )

if (import.meta.main) {
  NodeRuntime.runMain(
    Effect.gen(function* () {
      const [mode, source, after, highWater, count, pages = '1', initialDigest = '-', ...rest] = process.argv.slice(2)
      const maxPages = Number(pages)
      if (
        (mode !== 'verify' && mode !== 'apply') ||
        source === undefined ||
        !isSource(source) ||
        after === undefined ||
        highWater === undefined ||
        rest.length !== 0 ||
        !Number.isSafeInteger(maxPages) ||
        maxPages < 1
      )
        return yield* invalid(
          'Usage: compact-cycle-evidence verify|apply <table> <last key or -> <high water> <rows> [max pages] [prior digest]',
        )
      const postgres = yield* Config.all({
        url: Config.Redacted('BAYN_POSTGRES_URL'),
        tls: Config.Boolean('BAYN_POSTGRES_TLS').pipe(Config.withDefault(true)),
        caPath: Config.String('BAYN_POSTGRES_CA_PATH').pipe(
          Config.withDefault('/var/run/secrets/bayn/postgres/ca.crt'),
        ),
        servername: Config.option(Config.schema(PostgresTlsServerNameSchema, 'BAYN_POSTGRES_TLS_SERVERNAME')).pipe(
          Config.map(Option.getOrUndefined),
        ),
      })
      yield* Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const stdio = yield* Stdio.Stdio
        let cursor = after === '-' ? '' : after
        let digest = initialDigest === '-' ? '0'.repeat(64) : initialDigest
        for (let page = 0; page < maxPages; page += 1) {
          const report = yield* compactCycleEvidencePage(
            sql,
            source,
            cursor,
            highWater,
            Number(count),
            mode === 'apply',
            digest,
          )
          yield* Stream.run(Stream.make(JSON.stringify(report) + '\n'), stdio.stdout())
          cursor = report.next
          digest = report.digest
          if (report.verified < Number(count) || cursor === highWater) break
        }
      }).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entrypoint owns its private one-connection pool
        Effect.provide(
          PostgresClientLive(
            { postgres, operationTimeoutMs: 60_000 },
            { maxConnections: 1, applicationName: 'bayn-compact-cycle-evidence', readOnly: mode === 'verify' },
          ),
        ),
      )
    }).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entrypoint owns Node services
      Effect.provide(NodeServices.layer),
    ),
  )
}

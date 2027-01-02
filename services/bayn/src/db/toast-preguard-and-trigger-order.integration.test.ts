import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import toastPreguardAndTriggerOrder from '../../migrations/0302_toast_preguard_and_trigger_order'
import { makeStrategyProtocolHashResult } from '../contracts'
import { makeCycleQueries } from '../cycle/store/queries'
import { ExecutionControllerStatusStore } from '../execution/controller-status'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import { candidateJevProtocolV61Document, candidateJevProtocolV61Identity, decodeJevProtocol } from '../jev/protocol'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { resetAndMigratePostgresSchema } from '../testing/postgres-schema.test-support'
import { prepareClonedPostgres, type PostgresTestTemplate } from '../testing/postgres-template.test-support'
import { streamingFixture } from '../testing/streaming-market-fixture'
import { streamingSnapshotReference, type StreamingVerifiedSnapshotReference } from '../market-data/streaming/reference'
import { persistenceDocumentFixture } from '../system-assessment/decision-persistence.test-support'
import { ExecutionControllerStatusStoreLive } from './execution-controller-status-postgres'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const url = baynTestPostgresUrl ?? 'postgres://postgres@127.0.0.1:55432/bayn_test'

const makePostgres = (databaseUrl: string) =>
  ExecutionControllerStatusStoreLive.pipe(
    Layer.provideMerge(PgClient.layer({ url: Redacted.make(databaseUrl), maxConnections: 1 })),
    Layer.provideMerge(NodeServices.layer),
  )

const v61 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV61Document))
const accountId = 'paper-toast-fence-acct'

const makeIncompressibleArray = (prefix: string, count = 200) =>
  Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx}`,
    digest: sha256(`${prefix}-${idx}`),
    salt: sha256(`${prefix}-salt-${idx}`),
  }))

const extractSqlFailure = (error: unknown): { code?: string; detail?: string | undefined; message: string } => {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === null || current === undefined || seen.has(current)) continue
    seen.add(current)
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>
      if (typeof rec['code'] === 'string' && rec['code'].length === 5) {
        return {
          code: rec['code'],
          detail: typeof rec['detail'] === 'string' ? rec['detail'] : undefined,
          message: typeof rec['message'] === 'string' ? rec['message'] : String(error),
        }
      }
      if (Array.isArray(rec['reasons'])) {
        for (const r of rec['reasons']) queue.push(r)
      }
      if (rec['error'] !== undefined) queue.push(rec['error'])
      if (rec['defect'] !== undefined) queue.push(rec['defect'])
      if (rec['cause'] !== undefined) queue.push(rec['cause'])
      if (rec['reason'] !== undefined) queue.push(rec['reason'])
    }
  }
  return { message: String(error) }
}

const readToastStats = (tableName: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* sql.withTransaction(sql`SELECT pg_stat_force_next_flush()`)
    yield* sql`SELECT pg_stat_clear_snapshot()`
    const [row] = yield* sql<{
      toast_relname: string
      live_tup: number
      dead_tup: number
      tup_ins: number
      rel_bytes: number
    }>`
      SELECT
        t.relname AS toast_relname,
        pg_stat_get_live_tuples(c.reltoastrelid)::int AS live_tup,
        pg_stat_get_dead_tuples(c.reltoastrelid)::int AS dead_tup,
        pg_stat_get_tuples_inserted(c.reltoastrelid)::int AS tup_ins,
        pg_relation_size(c.reltoastrelid)::int AS rel_bytes
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      JOIN pg_class AS t ON t.oid = c.reltoastrelid
      WHERE n.nspname = 'public'
        AND c.relname = ${tableName}
    `
    if (row === undefined) throw new Error(`Missing TOAST relation for public.${tableName}`)
    return row
  })

const seedV61Generation = (input: {
  readonly generationHash: string
  readonly previousGenerationHash: string
  readonly authorityVersion: number
  readonly activatedAt: string
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const parameterHash = yield* Effect.fromResult(canonicalHashV1Result(v61))
    const protocolHash = yield* Effect.fromResult(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash: candidateJevProtocolV61Identity.behaviorHash,
        parameterHash,
        parameterSchemaVersion: v61.schemaVersion,
      }),
    )
    const riskPolicy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(accountId, v61.universe))
    const riskPolicyHash = yield* Effect.fromResult(canonicalHashV1Result(riskPolicy))
    const recId = sha256(`rec-${input.generationHash}`)
    const recHash = sha256(`rec-hash-${input.generationHash}`)
    const recContentHash = sha256(`content-${recId}`)
    yield* sql`INSERT INTO reconciliations (
      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at
    ) VALUES (
      ${recId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${recHash}, ${recHash},
      ${recContentHash}, 'EXACT', '[]'::jsonb, ${input.activatedAt}
    ) ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO authority_generations (
      generation_hash, schema_version, activation_schema_version, previous_generation_hash,
      maximum, authority_version,
      activation_source_revision, activation_image_repository, activation_image_digest,
      strategy_name, strategy_behavior_hash, strategy_parameter_hash,
      strategy_parameter_schema_version, account_id, risk_policy_hash, proof_plan_hash,
      reconciliation_id, reconciliation_content_hash, activated_at,
      broker_identity_schema_version, broker_identity_hash, broker_provider,
      broker_environment, research_plan_hash, strategy_protocol_hash
    ) VALUES (
      ${input.generationHash},
      'bayn.authority-generation-history.v1',
      'bayn.paper-authority-generation.v3',
      ${input.previousGenerationHash},
      'PAPER',
      ${input.authorityVersion},
      ${'a'.repeat(40)},
      'registry.ide-newton.ts.net/lab/bayn',
      ${`sha256:${'b'.repeat(64)}`},
      'jev',
      ${candidateJevProtocolV61Identity.behaviorHash},
      ${parameterHash},
      ${v61.schemaVersion},
      ${accountId},
      ${riskPolicyHash},
      ${sha256(`proof-${input.generationHash}`)},
      ${recId},
      ${recContentHash},
      ${input.activatedAt},
      'bayn.broker-identity.v2',
      ${sha256(`broker-${accountId}`)},
      'alpaca',
      'sandbox',
      ${sha256(`research-plan-${input.generationHash}`)},
      ${protocolHash}
    )`
  })

const seedCycleRow = (input: { readonly cycleId: string; readonly sessionDate?: string; readonly ordinal?: number }) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const sessionDate = input.sessionDate ?? '2026-10-02'
    const execOpen = `${sessionDate}T13:30:00.000Z`
    const execClose = `${sessionDate}T20:00:00.000Z`
    const subCutoff = `${sessionDate}T19:55:00.000Z`
    const windowMs = Date.parse(subCutoff) - Date.parse(execOpen)
    yield* sql`INSERT INTO autonomous_cycles (
      cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
      strategy_protocol_hash, account_id, execution_policy_schema_version, execution_policy_hash,
      strategy_execution_model_hash, submission_window_ms, window_schema_version,
      execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
      execution_session_date, submission_open_at, execution_open_at, execution_close_at,
      submission_cutoff_at, warmup_after_open_ms, submission_cutoff_before_close_ms,
      entry_attempt_ordinal, state, state_version, created_at, updated_at
    ) VALUES (
      ${input.cycleId},
      'bayn.autonomous-cycle.v4',
      'bayn.autonomous-cycle-identity.v4',
      'jev',
      ${sha256(`qual-${accountId}`)},
      ${candidateJevProtocolV61Identity.protocolHash},
      ${accountId},
      'bayn.autonomous-cycle-execution-policy.v3',
      ${sha256(`exec-policy-${accountId}`)},
      ${sha256(`exec-model-${accountId}`)},
      ${windowMs},
      'bayn.autonomous-cycle-window.v3',
      'bayn.alpaca-market-calendar-observation.v2',
      'alpaca-v2-calendar',
      ${sha256(`cal-${sessionDate}`)},
      ${sessionDate},
      ${execOpen},
      ${execOpen},
      ${execClose},
      ${subCutoff},
      0,
      300000,
      ${input.ordinal ?? 1},
      'PENDING',
      1,
      ${execOpen},
      ${execOpen}
    )`
  })

const makeStreamingManifest = (snapshotId: string, observedAt: string, largePadding: unknown) => ({
  schemaVersion: 'bayn.streaming-market-snapshot.v1',
  snapshotId,
  contentHash: sha256(`manifest-content-${snapshotId}`),
  observedAt,
  rangeStartAt: '2026-10-02T13:30:00.000Z',
  rangeEndAt: observedAt,
  streaming: {
    schemaVersion: 'bayn.streaming-input-cut.v1',
    bars: largePadding,
  },
})

describePostgres('migration 0302 TOAST pre-guards and active-generation trigger ordering', () => {
  let template: PostgresTestTemplate

  beforeAll(async () => {
    template = await prepareClonedPostgres(url, (databaseUrl) =>
      Effect.runPromise(resetAndMigratePostgresSchema.pipe(Effect.provide(makePostgres(databaseUrl)))),
    )
  }, 60_000)

  afterAll(async () => {
    await template?.dispose()
  })

  const withFreshDb = async <A>(
    body: Effect.Effect<A, unknown, Layer.Success<ReturnType<typeof makePostgres>>>,
  ): Promise<A> => {
    const database = await template.clone()
    try {
      const runtime = ManagedRuntime.make(makePostgres(database.url))
      try {
        return await runtime.runPromise(body)
      } finally {
        await runtime.dispose()
      }
    } finally {
      await database.dispose()
    }
  }

  test('verifies pg_trigger COLLATE "C" firing order and idempotent re-application of 0302', async () => {
    await withFreshDb(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Re-running 0302 is strictly idempotent.
        yield* toastPreguardAndTriggerOrder

        const obsTriggers = yield* sql<{ tgname: string }>`
          SELECT t.tgname
          FROM pg_trigger AS t
          JOIN pg_class AS c ON c.oid = t.tgrelid
          JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'intraday_candidate_observations'
            AND NOT t.tgisinternal
            AND (t.tgtype & 2) <> 0
            AND (t.tgtype & 4) <> 0
          ORDER BY t.tgname COLLATE "C"
        `
        const obsNames = obsTriggers.map((row) => row.tgname)
        expect(obsNames).not.toContain('trg_fence_active_gen_candidate_observations')
        const metaIdx = obsNames.indexOf('zz_intraday_candidate_observations_populate_metadata')
        const fenceIdx = obsNames.indexOf('zz_z_fence_active_gen_candidate_observations')
        const compactIdx = obsNames.indexOf('zzz_compact_candidate')
        expect(metaIdx).toBeGreaterThanOrEqual(0)
        expect(fenceIdx).toBeGreaterThan(metaIdx)
        expect(compactIdx).toBeGreaterThan(fenceIdx)

        const decisionTriggers = yield* sql<{ tgname: string }>`
          SELECT t.tgname
          FROM pg_trigger AS t
          JOIN pg_class AS c ON c.oid = t.tgrelid
          JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'autonomous_cycle_shadow_decisions'
            AND NOT t.tgisinternal
            AND (t.tgtype & 2) <> 0
            AND (t.tgtype & 4) <> 0
          ORDER BY t.tgname COLLATE "C"
        `
        const decisionNames = decisionTriggers.map((row) => row.tgname)
        expect(decisionNames).not.toContain('trg_fence_active_gen_shadow_decisions')
        const decMetaIdx = decisionNames.indexOf('autonomous_cycle_shadow_decisions_metadata')
        const decFenceIdx = decisionNames.indexOf('zz_z_fence_active_gen_shadow_decisions')
        expect(decMetaIdx).toBeGreaterThanOrEqual(0)
        expect(decFenceIdx).toBeGreaterThan(decMetaIdx)
      }),
    )
  })

  test('produces zero dead TOAST tuples on repeated duplicate blob and snapshot inserts while keeping xmin = inserted_xid intact', async () => {
    await withFreshDb(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const controllerKey = 'a'.repeat(64)
        const planHash = 'b'.repeat(64)
        const completedAt = '2026-10-02T15:00:00.000Z'

        const largeCalendar = { sessions: makeIncompressibleArray('cal', 180) }
        const largeAbstention = { selectedSymbols: [], evidence: { candidates: makeIncompressibleArray('abs', 180) } }
        const largeOrders = makeIncompressibleArray('ord', 180)
        const largeHoldSource = { manifest: { id: 'hold-m' }, rows: makeIncompressibleArray('hold', 180) }

        const makeObsStatus = (seq: number) => ({
          controller_key: controllerKey,
          plan_hash: planHash,
          active: true,
          epoch: 1,
          last_sequence: seq,
          last_receipt_hash: sha256(`receipt-${seq}`),
          completed_at: completedAt,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'JEV_POSITION_HELD',
            observedAt: completedAt,
            closedEntryWindow: { schemaVersion: 'bayn.closed-entry-window.v1', calendar: largeCalendar },
            entryAbstention: largeAbstention,
            positionHold: {
              evidence: {
                portfolio: { brokerState: { cash: '100000', orders: largeOrders } },
                source: largeHoldSource,
              },
            },
          },
        })

        // 1. First observation populates all 4 TOASTed blob kinds in execution_controller_blob_sources.
        yield* sql`INSERT INTO public.execution_controller_observations (controller_key, status)
          VALUES (${controllerKey}, ${sql.json(makeObsStatus(1))})`
        const blobAfterFirst = yield* readToastStats('execution_controller_blob_sources')
        expect(blobAfterFirst.tup_ins).toBeGreaterThan(0)
        expect(blobAfterFirst.rel_bytes).toBeGreaterThan(0)

        // 2. 20 duplicate-blob inserts through retain_controller_observations() produce 0 dead TOAST tuples.
        for (let seq = 2; seq <= 21; seq += 1) {
          yield* sql`INSERT INTO public.execution_controller_observations (controller_key, status)
            VALUES (${controllerKey}, ${sql.json(makeObsStatus(seq))})`
        }
        const blobAfterDupObs = yield* readToastStats('execution_controller_blob_sources')
        expect(blobAfterDupObs.dead_tup).toBe(blobAfterFirst.dead_tup)
        expect(blobAfterDupObs.tup_ins).toBe(blobAfterFirst.tup_ins)
        expect(blobAfterDupObs.rel_bytes).toBe(blobAfterFirst.rel_bytes)

        // Verify xmin = inserted_xid::xid stays intact and replay_controller_status() stays lossless.
        const [obsIntegrity] = yield* sql<{ total: number; trusted: number; hold_rows: number }>`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (
              WHERE inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid
            )::int AS trusted,
            jsonb_array_length(
              (SELECT replay_controller_status(o) #> '{last_pass,positionHold,evidence,source,rows}'
               FROM public.execution_controller_observations AS o
               WHERE o.controller_key = ${controllerKey}
               ORDER BY o.observation_id DESC
               LIMIT 1)
            )::int AS hold_rows
          FROM public.execution_controller_observations
          WHERE controller_key = ${controllerKey}
        `
        expect(obsIntegrity).toEqual({ total: 21, trusted: 21, hold_rows: 180 })

        // 3. Repeated updates through compact_controller_status() (0296 ORDERS blob path) produce 0 dead TOAST tuples.
        const statusOrders = makeIncompressibleArray('status-ord', 180)
        const makeStatusLastPass = (seq: number) => ({
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'JEV_POSITION_HELD',
          observedAt: completedAt,
          seqMarker: seq,
          positionHold: {
            evidence: {
              portfolio: { brokerState: { cash: '100000', orders: statusOrders } },
            },
          },
        })
        yield* sql`INSERT INTO public.execution_controller_status (
          controller_key, plan_hash, active, epoch, next_sequence, last_sequence,
          last_outcome, last_receipt_hash, completed_at, last_pass
        ) VALUES (
          'status-ctrl', ${planHash}, true, 1, 2, 1,
          'Waiting', ${sha256('st-1')}, ${completedAt}, ${sql.json(makeStatusLastPass(1))}
        )`
        const blobAfterStatusFirst = yield* readToastStats('execution_controller_blob_sources')
        expect(blobAfterStatusFirst.tup_ins).toBeGreaterThan(blobAfterDupObs.tup_ins)

        for (let seq = 2; seq <= 15; seq += 1) {
          yield* sql`UPDATE public.execution_controller_status
            SET next_sequence = ${seq + 1},
                last_sequence = ${seq},
                last_receipt_hash = ${sha256(`st-${seq}`)},
                last_pass = ${sql.json(makeStatusLastPass(seq))},
                last_pass_orders_blob_sha256 = NULL
            WHERE controller_key = 'status-ctrl'`
        }
        const blobAfterStatusDups = yield* readToastStats('execution_controller_blob_sources')
        expect(blobAfterStatusDups.dead_tup).toBe(blobAfterStatusFirst.dead_tup)
        expect(blobAfterStatusDups.tup_ins).toBe(blobAfterStatusFirst.tup_ins)
        expect(blobAfterStatusDups.rel_bytes).toBe(blobAfterStatusFirst.rel_bytes)

        // 4. Repeated duplicate streaming manifests through compact_candidate_payload() (0295)
        //    and CycleQueries.persistDecisionWithEvidence() (queries.ts WHERE NOT EXISTS) produce 0 dead TOAST tuples.
        const cycleId = sha256('cycle-toast-snap')
        yield* seedCycleRow({ cycleId, ordinal: 1 })
        const obsAt = '2026-10-02T14:00:01.000Z'
        const snapId = sha256('toast-snap-1')
        const largeManifest = makeStreamingManifest(snapId, obsAt, makeIncompressibleArray('snap-bars', 220))
        const makeCandidatePayload = (idx: number) => ({
          schemaVersion: 'bayn.jev-observation.v1',
          cycleId,
          observedAt: obsAt,
          authorityGenerationHash: null,
          marker: idx,
          portfolio: { purpose: 'ENTRY', brokerState: { account: { accountId } } },
          manifest: largeManifest,
        })

        yield* sql`INSERT INTO public.intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
          VALUES (${sha256('cand-obs-1')}, ${cycleId}, ${obsAt}, ${sql.json(makeCandidatePayload(1))})`
        const snapAfterFirst = yield* readToastStats('streaming_snapshot_references')
        expect(snapAfterFirst.tup_ins).toBeGreaterThan(0)
        expect(snapAfterFirst.rel_bytes).toBeGreaterThan(0)

        for (let idx = 2; idx <= 15; idx += 1) {
          yield* sql`INSERT INTO public.intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
            VALUES (${sha256(`cand-obs-${idx}`)}, ${cycleId}, ${obsAt}, ${sql.json(makeCandidatePayload(idx))})`
        }
        const snapAfterCandidateDups = yield* readToastStats('streaming_snapshot_references')
        expect(snapAfterCandidateDups.dead_tup).toBe(snapAfterFirst.dead_tup)
        expect(snapAfterCandidateDups.tup_ins).toBe(snapAfterFirst.tup_ins)
        expect(snapAfterCandidateDups.rel_bytes).toBe(snapAfterFirst.rel_bytes)

        const [candIntegrity] = yield* sql<{ total: number; trusted: number }>`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (
              WHERE inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid
            )::int AS trusted
          FROM public.intraday_candidate_observations
          WHERE cycle_id = ${cycleId}
        `
        expect(candIntegrity).toEqual({ total: 15, trusted: 15 })

        // Verify CycleQueries.persistDecisionWithEvidence WHERE NOT EXISTS guard on existing streaming snapshot refs.
        const sf = streamingFixture()
        const ref = streamingSnapshotReference(sf.snapshot)
        const bigFoldedManifest = {
          ...ref.manifest,
          snapshotId: sha256('folded-decision-snap'),
          contentHash: sha256('folded-decision-content'),
          streaming: {
            ...ref.manifest.streaming,
            extraPadding: makeIncompressibleArray('folded-dec', 200),
          },
        }
        const bigPricingManifest = {
          ...ref.manifest,
          snapshotId: sha256('folded-pricing-snap'),
          contentHash: sha256('folded-pricing-content'),
          streaming: {
            ...ref.manifest.streaming,
            extraPadding: makeIncompressibleArray('folded-price', 200),
          },
        }
        yield* sql`INSERT INTO public.streaming_snapshot_references (
          snapshot_id, schema_version, content_hash, observed_at, manifest
        ) VALUES
          (${bigFoldedManifest.snapshotId}, ${ref.schemaVersion}, ${bigFoldedManifest.contentHash},
           ${bigFoldedManifest.observedAt}::timestamptz, ${sql.json(bigFoldedManifest)}),
          (${bigPricingManifest.snapshotId}, ${ref.schemaVersion}, ${bigPricingManifest.contentHash},
           ${bigPricingManifest.observedAt}::timestamptz, ${sql.json(bigPricingManifest)})`

        const snapAfterFoldedSeed = yield* readToastStats('streaming_snapshot_references')
        expect(snapAfterFoldedSeed.tup_ins).toBeGreaterThan(snapAfterCandidateDups.tup_ins)

        const queries = makeCycleQueries(sql)
        const baseDoc = yield* persistenceDocumentFixture
        const strategyDecision = baseDoc.strategyDecision
        if (
          strategyDecision === undefined ||
          !('evidence' in strategyDecision) ||
          !('observation' in strategyDecision.evidence)
        ) {
          throw new Error('Expected strategyDecision with evidence.observation in persistenceDocumentFixture')
        }
        const foldedDoc = {
          ...baseDoc,
          strategyDecision: {
            ...strategyDecision,
            evidence: {
              ...strategyDecision.evidence,
              observation: {
                ...strategyDecision.evidence.observation,
                manifest: bigFoldedManifest,
              },
            },
          },
        } as unknown as Parameters<typeof queries.persistDecisionWithEvidence>[1]
        const foldedRef = {
          schemaVersion: ref.schemaVersion,
          manifest: bigFoldedManifest,
        } as unknown as StreamingVerifiedSnapshotReference
        const foldedPricingRef = {
          schemaVersion: ref.schemaVersion,
          manifest: bigPricingManifest,
        } as unknown as StreamingVerifiedSnapshotReference

        for (let attempt = 0; attempt < 10; attempt += 1) {
          const outcome = yield* queries.persistDecisionWithEvidence(cycleId, foldedDoc, {
            foldedStreamingSnapshotReference: foldedRef,
            foldedPricingSnapshotReference: foldedPricingRef,
          })
          expect(outcome.foldedSnapshotReferenceDiverged).toBeUndefined()
          expect(outcome.foldedPricingSnapshotReferenceDiverged).toBeUndefined()
        }
        const snapAfterQueriesDups = yield* readToastStats('streaming_snapshot_references')
        expect(snapAfterQueriesDups.dead_tup).toBe(snapAfterFoldedSeed.dead_tup)
        expect(snapAfterQueriesDups.tup_ins).toBe(snapAfterFoldedSeed.tup_ins)
        expect(snapAfterQueriesDups.rel_bytes).toBe(snapAfterFoldedSeed.rel_bytes)

        // Confirm ExecutionControllerStatusStore remains healthy through all pre-guarded paths.
        const store = yield* ExecutionControllerStatusStore
        expect(yield* store.read('nonexistent')).toBeNull()
      }),
    )
  }, 45_000)

  test('fences stale-generation writes on both intraday_candidate_observations and autonomous_cycle_shadow_decisions before compacting snapshots', async () => {
    await withFreshDb(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const obsRoot = sha256('obs-root-fence')
        const v61Gen1 = sha256('gen-v61-fence-1')
        const obsMid = sha256('obs-mid-fence')
        const v61Gen2 = sha256('gen-v61-fence-2')
        const t1 = '2026-10-02T14:00:01.000Z'
        const t2 = '2026-10-02T14:00:02.000Z'
        const t3 = '2026-10-02T14:00:03.000Z'
        const t4 = '2026-10-02T14:00:04.000Z'
        const exp = '2026-10-02T14:05:00.000Z'

        // Activate v61Gen1 first so we can seed a real gen1 candidate observation, batch plan, and batch result.
        yield* sql`INSERT INTO authority_generations (
          generation_hash, schema_version, maximum, authority_version, activated_at
        ) VALUES (${obsRoot}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${t1})`
        yield* seedV61Generation({
          generationHash: v61Gen1,
          previousGenerationHash: obsRoot,
          authorityVersion: 2,
          activatedAt: t2,
        })
        yield* sql`INSERT INTO authority_state (
          singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
        ) VALUES (true, 'bayn.paper-authority.v1', ${obsRoot}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${t1})`
        yield* sql`UPDATE authority_state SET
          generation_hash = ${v61Gen1}, maximum = 'PAPER', effective = 'PAPER',
          kill_state = 'CLEAR', reason = NULL, version = 2, updated_at = ${t2}
        WHERE singleton`

        const gen1Cycle = sha256('cycle-fence-gen1')
        yield* seedCycleRow({ cycleId: gen1Cycle, ordinal: 1 })
        const gen1SnapId = sha256('snap-gen1-live')
        const gen1Manifest = makeStreamingManifest(gen1SnapId, t2, makeIncompressibleArray('gen1-live', 40))
        const gen1ObsHash = sha256('obs-gen1-live')
        const gen1ObsPayload = {
          schemaVersion: 'bayn.jev-observation.v1',
          cycleId: gen1Cycle,
          observedAt: t2,
          authorityGenerationHash: v61Gen1,
          portfolio: { purpose: 'ENTRY', brokerState: { account: { accountId } } },
          manifest: gen1Manifest,
        }
        // Omit authority_generation_hash column: zz_intraday_candidate_observations_populate_metadata populates it.
        yield* sql`INSERT INTO public.intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
          VALUES (${gen1ObsHash}, ${gen1Cycle}, ${t2}, ${sql.json(gen1ObsPayload)})`

        const gen1BatchId = sha256('batch-gen1-live')
        const gen1BatchPlan = {
          schemaVersion: 'bayn.jev-batch-plan.v8',
          batchId: gen1BatchId,
          cycleId: gen1Cycle,
          authorityGenerationHash: v61Gen1,
          observationHash: gen1ObsHash,
          snapshotId: gen1SnapId,
          observedAt: t2,
          expiresAt: exp,
        }
        yield* sql`INSERT INTO public.jev_batch_plans (
          batch_id, cycle_id, authority_generation_hash, observation_hash, payload
        ) VALUES (
          ${gen1BatchId}, ${gen1Cycle}, ${v61Gen1}, ${gen1ObsHash}, ${sql.json(gen1BatchPlan)}
        )`
        const gen1ResultHash = sha256('result-gen1-live')
        const gen1BatchResult = {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId: gen1BatchId,
          resultHash: gen1ResultHash,
          completedAt: t2,
        }
        yield* sql`INSERT INTO public.jev_batch_results (
          batch_id, result_hash, payload
        ) VALUES (
          ${gen1BatchId}, ${gen1ResultHash}, ${sql.json(gen1BatchResult)}
        )`

        // Rotate authority_state from v61Gen1 -> OBSERVE -> v61Gen2 so v61Gen1 is now stale.
        yield* sql`INSERT INTO authority_generations (
          generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at
        ) VALUES (${obsMid}, 'bayn.authority-generation-history.v1', ${v61Gen1}, 'OBSERVE', 3, ${t3})`
        yield* sql`UPDATE authority_state SET
          generation_hash = ${obsMid}, maximum = 'OBSERVE', effective = 'OBSERVE',
          kill_state = 'CLEAR', reason = NULL, version = 3, updated_at = ${t3}
        WHERE singleton`
        yield* seedV61Generation({
          generationHash: v61Gen2,
          previousGenerationHash: obsMid,
          authorityVersion: 4,
          activatedAt: t4,
        })
        yield* sql`UPDATE authority_state SET
          generation_hash = ${v61Gen2}, maximum = 'PAPER', effective = 'PAPER',
          kill_state = 'CLEAR', reason = NULL, version = 4, updated_at = ${t4}
        WHERE singleton`

        // (A) Stale-generation candidate observation insert (with authority_generation_hash column OMITTED)
        //     must be fenced AFTER populate_metadata and BEFORE zzz_compact_candidate writes streaming_snapshot_references!
        const beforeStaleStats = yield* readToastStats('streaming_snapshot_references')
        const fencedSnapId = sha256('snap-stale-must-not-insert')
        const fencedManifest = makeStreamingManifest(fencedSnapId, t4, makeIncompressibleArray('fenced-bars', 200))
        const staleObsExit = yield* Effect.exit(
          sql`INSERT INTO public.intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
            VALUES (
              ${sha256('obs-stale-fenced')},
              ${gen1Cycle},
              ${t4},
              ${sql.json({
                schemaVersion: 'bayn.jev-observation.v1',
                cycleId: gen1Cycle,
                observedAt: t4,
                authorityGenerationHash: v61Gen1,
                portfolio: { purpose: 'ENTRY', brokerState: { account: { accountId } } },
                manifest: fencedManifest,
              })}
            )`,
        )
        expect(staleObsExit._tag).toBe('Failure')
        if (staleObsExit._tag === 'Failure') {
          const failure = extractSqlFailure(staleObsExit.cause)
          expect(failure.code).toBe('55000')
          expect(failure.detail).toBe('BAYN_STALE_GENERATION_WRITE_FENCED')
        }
        const [fencedSnapCount] = yield* sql<{ cnt: number }>`
          SELECT count(*)::int AS cnt FROM public.streaming_snapshot_references WHERE snapshot_id = ${fencedSnapId}
        `
        expect(fencedSnapCount?.cnt).toBe(0)
        const afterStaleStats = yield* readToastStats('streaming_snapshot_references')
        expect(afterStaleStats.tup_ins).toBe(beforeStaleStats.tup_ins)
        expect(afterStaleStats.dead_tup).toBe(beforeStaleStats.dead_tup)

        // Active-generation candidate observation insert (with authority_generation_hash column OMITTED) succeeds cleanly.
        const gen2Cycle = sha256('cycle-fence-gen2')
        yield* seedCycleRow({ cycleId: gen2Cycle, ordinal: 2 })
        const activeSnapId = sha256('snap-gen2-active')
        const activeManifest = makeStreamingManifest(activeSnapId, t4, makeIncompressibleArray('active-bars', 40))
        const activeObsHash = sha256('obs-gen2-active')
        yield* sql`INSERT INTO public.intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
          VALUES (
            ${activeObsHash},
            ${gen2Cycle},
            ${t4},
            ${sql.json({
              schemaVersion: 'bayn.jev-observation.v1',
              cycleId: gen2Cycle,
              observedAt: t4,
              authorityGenerationHash: v61Gen2,
              portfolio: { purpose: 'ENTRY', brokerState: { account: { accountId } } },
              manifest: activeManifest,
            })}
          )`
        const [activeObsRow] = yield* sql<{
          authority_generation_hash: string | null
          trusted: boolean
          snap_count: number
        }>`
          SELECT
            o.authority_generation_hash,
            (o.inserted_xid IS NOT NULL AND o.xmin <> '2'::xid AND o.xmin = o.inserted_xid::xid) AS trusted,
            (SELECT count(*)::int FROM public.streaming_snapshot_references WHERE snapshot_id = ${activeSnapId}) AS snap_count
          FROM public.intraday_candidate_observations AS o
          WHERE o.content_hash = ${activeObsHash}
        `
        expect(activeObsRow).toEqual({
          authority_generation_hash: v61Gen2,
          trusted: true,
          snap_count: 1,
        })

        // (B) Stale-generation shadow decision insert (with batch_id column OMITTED) must be fenced
        //     AFTER autonomous_cycle_shadow_decisions_metadata extracts NEW.batch_id!
        const staleDecisionHash = sha256('decision-stale-gen1')
        const marketBinding = {
          ...gen1Manifest,
          schemaVersion: 'bayn.execution-market-data-binding.v3',
          snapshotSchemaVersion: 'bayn.streaming-market-snapshot.v1',
        }
        const staleDecisionDoc = {
          schemaVersion: 'bayn.paper-cycle-decision.v2',
          contentHash: staleDecisionHash,
          mode: 'PAPER',
          dispatchable: false,
          createdAt: t4,
          orderedIntentIds: [],
          deltaRisk: [],
          targetPlan: { status: 'NO_TRADE' },
          bindings: {
            cycleId: gen1Cycle,
            accountId,
            strategyName: 'jev',
            strategyDecisionHash: sha256('strat-dec-gen1'),
            policyHash: sha256('pol-gen1'),
            authorityGenerationHash: v61Gen1,
            snapshotId: gen1SnapId,
            decisionMarketData: marketBinding,
            executionMarketData: marketBinding,
          },
          strategyDecision: {
            evidence: {
              observation: gen1ObsPayload,
              batchPlan: gen1BatchPlan,
              batchResult: gen1BatchResult,
            },
          },
        }
        const staleDecisionExit = yield* Effect.exit(
          sql`INSERT INTO public.autonomous_cycle_shadow_decisions (
            cycle_id, schema_version, document, created_at
          ) VALUES (
            ${gen1Cycle}, 'bayn.paper-cycle-decision.v2', ${sql.json(staleDecisionDoc)}, ${t4}
          )`,
        )
        expect(staleDecisionExit._tag).toBe('Failure')
        if (staleDecisionExit._tag === 'Failure') {
          const failure = extractSqlFailure(staleDecisionExit.cause)
          expect(failure.code).toBe('55000')
          expect(failure.detail).toBe('BAYN_STALE_GENERATION_WRITE_FENCED')
        }
        const [staleDecisionCount] = yield* sql<{ cnt: number }>`
          SELECT count(*)::int AS cnt
          FROM public.autonomous_cycle_shadow_decisions
          WHERE cycle_id = ${gen1Cycle}
        `
        expect(staleDecisionCount?.cnt).toBe(0)
      }),
    )
  }, 45_000)
})

import { beginRecordedJevBatch, evaluateRecordedJevBatch } from '../jev/batch-admission.test-support'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { EntryInferenceJournal } from '../jev/entry-inference'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Redacted,
  Result,
  Schedule,
  Schema,
} from 'effect'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'
import { PostgresClientLive } from './postgres-client'
import {
  awaitJevInferenceDispatch,
  JevInferenceDispatchListener,
  JevInferenceDispatchListenerLive,
} from './jev-inference-work-postgres'
import {
  getVerifiedObservationTupleForBatch,
  getVerifiedRequestTuple,
  setVerifiedRequestTuple,
} from './jev-evaluation-read'
import { prepareEntryInferenceInput } from '../jev/entry-inference-input'
import { prepareJevEvaluationRequest } from '../jev/evidence'
import { makeExecutionCycleDriverLive, makeNativeEntryInferenceRuntime } from '../composition/native-execution-runtime'
import { operationalError } from '../errors'
import { Authority, KillState } from '../execution/contracts'
import { JevCandidatePlanStatus } from '../jev/batch'
import { JevBatchStore, evaluateAdmittedJevBatch, retainedJevBatchPreparation } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { JevEvaluationStore } from '../jev/evaluation'
import { executeJevInferenceWork, JevInferenceWorkStore } from '../jev/inference-work'
import { streamingSnapshotReference, recoverStreamingSnapshotReference } from '../market-data/streaming/reference'
import {
  describeJevBatchPostgres,
  atObservation,
  fixture,
  immediateDispatches,
  observed,
  plan,
  successful,
} from './jev-batch-postgres.test-support'

setDefaultTimeout(30_000)

describeJevBatchPostgres((postgres) => {
  test('deferred inference survives admission before send and grants exactly one dispatch claim', async () => {
    let finishCalls = 0
    let providerCalls = 0
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const admissionDeadlineAt = observed + 15_000
        const admitted = yield* evaluateRecordedJevBatch(plan, fixture.observation.payload, {
          admissionDeadlineAt,
        }).pipe(
          Effect.provideService(JevBatchStore, {
            ...batches,
            begin: (batch, options) =>
              batches.begin(batch, {
                ...options,
                deferProviderDispatch: true,
                sourceReference: streamingSnapshotReference(fixture.snapshot),
              }),
            finish: (batchId) =>
              Effect.sync(() => {
                finishCalls += 1
              }).pipe(Effect.andThen(batches.finish(batchId))),
          }),
        )
        expect(finishCalls).toBe(0)
        expect(providerCalls).toBe(0)
        expect(admitted.plan).toEqual(plan)
        expect(admitted.result).toBeNull()
        const replayed = yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
          admissionDeadlineAt,
        })
        expect(replayed.dispatches).toEqual([])
        expect(replayed.result).toBeNull()
        expect((yield* recoverStreamingSnapshotReference(fixture.snapshot.manifest)).manifest).toEqual(
          fixture.snapshot.manifest,
        )
        // A fresh adapter sees work even if the owner crashed before sending it.
        expect(yield* work.pending(plan.authorityGenerationHash)).toEqual([
          {
            schemaVersion: 'bayn.jev-inference-job.v1',
            jobId: plan.batchId,
            batchId: plan.batchId,
            cycleId: plan.cycleId,
            authorityGenerationHash: plan.authorityGenerationHash,
            expiresAt: plan.expiresAt,
            admissionDeadlineAt,
            status: 'Prepared',
          },
        ])
        const claims = yield* Effect.all([work.claim(plan.batchId), work.claim(plan.batchId)], { concurrency: 2 })
        const claimed = claims.find((value) => value !== null)
        expect(claims.filter((value) => value !== null)).toHaveLength(1)
        if (claimed === undefined || claimed === null) throw new Error('Expected one durable dispatch claim')
        expect(immediateDispatches(claimed.admission).length).toBe(
          plan.candidates.filter(({ status }) => status === JevCandidatePlanStatus.Requested).length,
        )
        expect(yield* work.claim(plan.batchId)).toBeNull()
        expect((yield* work.read(plan.batchId))?.status).toBe('Claimed')
        const sql = yield* PgClient.PgClient
        expect(
          Result.isFailure(
            yield* sql`UPDATE jev_inference_work SET claimed_at = NULL
          WHERE batch_id = ${plan.batchId}`.pipe(Effect.result),
          ),
        ).toBe(true)
        expect(
          Result.isFailure(
            yield* sql`UPDATE jev_inference_work SET admission_deadline_at = NULL
          WHERE batch_id = ${plan.batchId}`.pipe(Effect.result),
          ),
        ).toBe(true)
      }).pipe(
        atObservation,
        Effect.provideService(JevClient, {
          evaluate: () =>
            Effect.sync(() => {
              providerCalls += 1
            }).pipe(Effect.andThen(Effect.die('Admission cannot dispatch provider work'))),
        }),
      ),
    )
  })

  test('a compact job read cannot authorize dispatch from a changed stored plan', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const sql = yield* PgClient.PgClient
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        yield* sql`ALTER TABLE jev_batch_plans DISABLE TRIGGER jev_batch_plans_immutable`
        yield* sql`UPDATE jev_batch_plans SET payload = jsonb_set(payload, '{questionSetHash}', to_jsonb(${'0'.repeat(64)}::text))
          WHERE batch_id = ${plan.batchId}`
        yield* sql`ALTER TABLE jev_batch_plans ENABLE TRIGGER jev_batch_plans_immutable`
        expect((yield* work.read(plan.batchId))?.status).toBe('Prepared')
        expect(yield* work.claim(plan.batchId).pipe(Effect.result)).toMatchObject({ _tag: 'Failure' })
        expect((yield* work.read(plan.batchId))?.status).toBe('Claimed')
        expect(yield* work.claim(plan.batchId)).toBeNull()
      }).pipe(atObservation),
    )
  })

  test('source tampering after durable admission burns the claim without granting provider dispatch', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const sql = yield* PgClient.PgClient
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        expect(
          yield* sql`UPDATE jev_inference_work
            SET source_sha256=decode(repeat('00',32),'hex'), claimed_at=clock_timestamp()
            WHERE batch_id=${plan.batchId}`.pipe(Effect.result),
        ).toMatchObject({ _tag: 'Failure' })
        yield* sql`ALTER TABLE intraday_candidate_observations DISABLE TRIGGER intraday_candidate_observations_immutable`
        yield* sql`UPDATE intraday_candidate_observations SET payload=payload || '{"sourceChanged": true}'::jsonb
          WHERE content_hash = ${plan.observationHash}`
        yield* sql`ALTER TABLE intraday_candidate_observations ENABLE TRIGGER intraday_candidate_observations_immutable`
        expect(yield* work.claim(plan.batchId).pipe(Effect.result)).toMatchObject({ _tag: 'Failure' })
        expect((yield* work.read(plan.batchId))?.status).toBe('Claimed')
        expect(yield* work.claim(plan.batchId)).toBeNull()
      }).pipe(atObservation),
    )
  })

  test('completion rejects a copied source claim and a source changed after dispatch', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const sql = yield* PgClient.PgClient
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        let attemptedCompletion = false
        const run = yield* executeJevInferenceWork(plan.batchId).pipe(
          Effect.provideService(JevBatchStore, {
            ...batches,
            complete: (sourcePlan, source, result) =>
              Effect.gen(function* () {
                if (typeof source !== 'object' || source === null) throw new Error('Missing claimed source')
                expect(yield* batches.complete(sourcePlan, { ...source }, result).pipe(Effect.result)).toMatchObject({
                  _tag: 'Failure',
                })
                yield* sql`ALTER TABLE intraday_candidate_observations DISABLE TRIGGER intraday_candidate_observations_immutable`
                yield* sql`UPDATE intraday_candidate_observations SET payload=payload || '{"sourceChanged": true}'::jsonb
                    WHERE content_hash = ${plan.observationHash}`
                yield* sql`ALTER TABLE intraday_candidate_observations ENABLE TRIGGER intraday_candidate_observations_immutable`
                yield* sql`ALTER TABLE jev_inference_work DISABLE TRIGGER guard_jev_inference_work`
                yield* sql`UPDATE jev_inference_work
                  SET source_sha256 = sha256(convert_to(observation.payload::text, 'UTF8'))
                  FROM intraday_candidate_observations observation
                  WHERE batch_id = ${plan.batchId} AND observation.content_hash = ${plan.observationHash}`
                yield* sql`ALTER TABLE jev_inference_work ENABLE TRIGGER guard_jev_inference_work`
                attemptedCompletion = true
                return yield* batches.complete(sourcePlan, source, result)
              }).pipe(
                Effect.mapError((cause) =>
                  operationalError({ component: 'database', operation: 'test', message: 'Completion rejected', cause }),
                ),
              ),
          }),
          Effect.result,
        )
        expect(attemptedCompletion).toBe(true)
        expect(run).toMatchObject({ _tag: 'Failure' })
        expect(yield* sql`SELECT batch_id FROM jev_batch_results`).toEqual([])
        expect(yield* work.claim(plan.batchId)).toBeNull()
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })

  test('a lost claimed worker never redispatches provider work and settles at the original expiry', async () => {
    let providerCalls = 0
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        yield* work.claim(plan.batchId)
        const pending = yield* executeJevInferenceWork(plan.batchId)
        expect(pending).toMatchObject({ status: 'Pending', expiresAt: plan.expiresAt })
        expect(providerCalls).toBe(0)
        yield* TestClock.setTime(Date.parse(plan.expiresAt))
        const settled = yield* executeJevInferenceWork(plan.batchId)
        expect(settled).toMatchObject({ status: 'Completed', expiresAt: plan.expiresAt })
        expect(providerCalls).toBe(0)
        expect(yield* work.pending()).toEqual([])
      }).pipe(
        atObservation,
        Effect.provideService(JevClient, {
          evaluate: () =>
            Effect.sync(() => {
              providerCalls += 1
            }).pipe(Effect.andThen(Effect.die('Claimed work cannot redispatch'))),
        }),
      ),
    )
  })

  test('the native worker settles admitted inference during a stalled financial startup and reuses its exact result', async () => {
    let providerCalls = 0
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const sql = yield* PgClient.PgClient
        const scope = {
          controllerKey: '1'.repeat(64),
          planHash: '2'.repeat(64),
          accountId: fixture.portfolio.brokerState.account.accountId,
        }
        yield* sql`INSERT INTO execution_controller_status (controller_key, plan_hash, epoch, next_sequence, active)
          VALUES (${scope.controllerKey}, ${scope.planHash}, 1, 0, true)`
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
          admissionDeadlineAt: observed + 15_000,
        })
        yield* sql`INSERT INTO authority_state (schema_version, generation_hash, maximum, effective, kill_state, version, updated_at)
          VALUES ('bayn.paper-authority.v1', ${plan.authorityGenerationHash}, ${Authority.Observe}, ${Authority.Observe},
            ${KillState.Clear}, 1, ${plan.observedAt})`
        const services = yield* Effect.context<
          | JevBatchStore
          | JevEvaluationStore
          | JevClient
          | EntryInferenceJournal
          | JevInferenceDispatchListener
          | JevInferenceWorkStore
          | PgClient.PgClient
        >()
        const clock = yield* Clock.Clock
        const inference = makeNativeEntryInferenceRuntime(
          {
            runPromise: Effect.runPromiseWith(Context.add(services, Clock.Clock, clock)),
          },
          scope,
        )
        const initializing = yield* Deferred.make<void>()
        const financial = yield* Effect.acquireRelease(
          Effect.sync(() =>
            ManagedRuntime.make(
              makeExecutionCycleDriverLive(
                5_000,
                Deferred.succeed(initializing, undefined).pipe(Effect.andThen(Effect.never)),
              ),
            ),
          ),
          (runtime) => runtime.disposeEffect,
        )
        const startup = yield* Effect.promise((signal) => financial.runPromiseExit(Effect.void, { signal })).pipe(
          Effect.forkScoped,
        )
        yield* Deferred.await(initializing)
        const oldCommand = {
          schemaVersion: 'bayn.inference-dispatch.v1',
          controllerKey: scope.controllerKey,
          epoch: 1,
          sourceRevision: 'a'.repeat(40),
          jobId: plan.batchId,
        } as const
        const dispatched = yield* Effect.promise((signal) => inference.awaitDispatch(oldCommand, [], signal))
        expect(dispatched).toEqual({ active: true, pending: [plan.batchId], dispatch: [plan.batchId] })
        yield* sql`UPDATE execution_controller_status SET epoch=2 WHERE controller_key=${scope.controllerKey}`
        expect(yield* Effect.promise((signal) => inference.awaitDispatch(oldCommand, [], signal))).toEqual({
          active: false,
        })
        expect(yield* Effect.promise((signal) => inference.executeInference(oldCommand, signal))).toMatchObject({
          status: 'Pending',
        })
        expect(providerCalls).toBe(0)
        expect((yield* work.read(plan.batchId))?.status).toBe('Prepared')
        const execute = Effect.promise((signal) => inference.executeInference({ ...oldCommand, epoch: 2 }, signal))
        const completed = yield* execute
        expect(completed).toMatchObject({ status: 'Completed', expiresAt: plan.expiresAt })
        expect(startup.pollUnsafe()).toBeUndefined()
        const recorded = yield* batches.read(plan.batchId)
        expect(recorded?.result?.resultHash).toBe(completed?.status === 'Completed' ? completed.resultHash : undefined)
        expect(recorded && retainedJevBatchPreparation(recorded)?.plan).toEqual(plan)
        const firstCalls = providerCalls
        expect(firstCalls).toBeGreaterThan(0)
        expect(yield* execute).toEqual(completed)
        expect(providerCalls).toBe(firstCalls)
        const resumed = yield* work.resume(plan.cycleId, plan.authorityGenerationHash)
        expect(resumed?.batchId).toBe(plan.batchId)
        if (resumed === null) throw Error('expected committed inference to resume')
        expect(yield* resumed.loadSource).toEqual({
          observation: fixture.observation.payload,
          snapshot: fixture.snapshot,
          contentHash: plan.observationHash,
        })
        expect(yield* work.resume(plan.cycleId, 'e'.repeat(64))).toBeNull()
        expect(yield* work.pending()).toEqual([])
        yield* sql`ALTER TABLE intraday_candidate_observations DISABLE TRIGGER intraday_candidate_observations_immutable`
        yield* sql`UPDATE intraday_candidate_observations SET payload = payload || '{"changedAfterCompletion":true}'::jsonb
          WHERE content_hash = ${plan.observationHash}`
        yield* sql`ALTER TABLE intraday_candidate_observations ENABLE TRIGGER intraday_candidate_observations_immutable`
        expect(yield* work.resume(plan.cycleId, plan.authorityGenerationHash).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
        })
        yield* TestClock.setTime(observed + 15_000)
        expect(yield* work.resume(plan.cycleId, plan.authorityGenerationHash)).toBeNull()
      }).pipe(
        Effect.scoped,
        atObservation,
        Effect.provideService(JevClient, {
          evaluate: (...args) =>
            Effect.sync(() => {
              providerCalls += 1
            }).pipe(Effect.andThen(entryProviderFixture(successful).evaluate(...args))),
        }),
      ),
    )
  })

  test('fresh batch admission, handoff commit, and completion avoid redundant readback and conflict queries', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const statements: string[] = []
        const trackingSql = new Proxy(sql, {
          apply(target, receiver, args) {
            const stmt = Reflect.apply(target, receiver, args)
            if (Array.isArray(args[0]) && 'raw' in args[0]) {
              statements.push(args[0].join('?').replaceAll(/\s+/g, ' ').trim())
            }
            return stmt
          },
        })
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const { makeJevBatchStore } = yield* Effect.promise(() => import('./jev-batch-postgres'))
        const { makeEntryInferenceJournal } = yield* Effect.promise(() => import('./entry-inference-postgres'))
        const trackedBatches = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, trackingSql))
        const trackedJournal = yield* makeEntryInferenceJournal.pipe(
          Effect.provideService(PgClient.PgClient, trackingSql),
        )

        statements.length = 0
        yield* beginRecordedJevBatch(trackedBatches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        // Fresh insert must not re-read jev_batch_plans or re-verify the freshly inserted snapshot reference.
        expect(
          statements.filter((s) => s.includes('FROM jev_batch_plans AS plan LEFT JOIN jev_batch_results')),
        ).toEqual([])
        expect(statements.filter((s) => s.includes('FROM streaming_snapshot_references'))).toEqual([])

        statements.length = 0
        const claimed = yield* work.claim(plan.batchId)
        if (claimed === null) throw new Error('Expected durable claim')
        const evaluated = yield* evaluateAdmittedJevBatch(claimed.admission, claimed.completionSource).pipe(
          Effect.provideService(JevBatchStore, trackedBatches),
          Effect.provideService(EntryInferenceJournal, trackedJournal),
        )
        expect(evaluated.result).not.toBeNull()
        const handoffInserts = statements.filter((s) => s.includes('INSERT INTO jev_inference_handoffs'))
        expect(handoffInserts.length).toBeGreaterThan(0)
        for (const stmt of handoffInserts) {
          expect(stmt).toContain('LEFT JOIN jev_inference_handoffs stored USING (request_id)')
        }
        expect(
          statements.filter(
            (s) =>
              s.includes('FROM jev_inference_handoffs') &&
              s.includes('handoff_hash') &&
              !s.includes('INSERT INTO jev_inference_handoffs'),
          ),
        ).toEqual([])
        expect(
          statements.filter((s) =>
            s.includes("LEFT JOIN jev_evaluation_receipts receipt ON receipt.request_id=candidate->>'requestId'"),
          ),
        ).toEqual([])
        expect(statements.filter((s) => s.includes('INSERT INTO jev_evaluation_receipts'))).toHaveLength(1)
        expect(statements.filter((s) => s.includes('INSERT INTO jev_evaluation_resolutions'))).toHaveLength(1)
        const batchResultInserts = statements.filter((s) => s.includes('INSERT INTO jev_batch_results'))
        expect(batchResultInserts).toHaveLength(1)
        // Fresh completion collapses receipts + resolutions + batch result into one CTE (2 RTTs total: lock + completion CTE).
        expect(batchResultInserts[0]).toContain('INSERT INTO jev_evaluation_receipts')
        expect(batchResultInserts[0]).toContain('INSERT INTO jev_evaluation_resolutions')
        // Request locking in entry-inference-postgres uses the pinned zero-egress tuple fast path after begin().
        expect(statements.some((s) => s.includes('THEN NULL::jsonb') && s.includes('jev_evaluation_requests'))).toBe(
          true,
        )
        expect((yield* batches.read(plan.batchId))?.result?.resultHash).toBe(evaluated.result?.resultHash)
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })

  test('warm reads reject changed plan and observation payloads', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        const claimed = yield* work.claim(plan.batchId)
        if (claimed === null) throw new Error('Expected durable claim')
        const evaluated = yield* evaluateAdmittedJevBatch(claimed.admission, claimed.completionSource)
        expect(evaluated.result).not.toBeNull()
        expect((yield* batches.read(plan.batchId))?.result?.resultHash).toBe(evaluated.result?.resultHash)
        const [origPlan] = yield* sql<{ payload: unknown }>`
          SELECT payload FROM jev_batch_plans WHERE batch_id = ${plan.batchId}`
        yield* sql`ALTER TABLE jev_batch_plans DISABLE TRIGGER jev_batch_plans_immutable`
        yield* sql`UPDATE jev_batch_plans
          SET payload = jsonb_set(payload, '{snapshotId}', to_jsonb(${'0'.repeat(64)}::text))
          WHERE batch_id = ${plan.batchId}`
        const tamperedPlanRead = yield* batches.read(plan.batchId).pipe(Effect.result)
        expect(Result.isFailure(tamperedPlanRead)).toBe(true)
        yield* sql`UPDATE jev_batch_plans SET payload = ${sql.json(origPlan!.payload)} WHERE batch_id = ${plan.batchId}`
        yield* sql`ALTER TABLE jev_batch_plans ENABLE TRIGGER jev_batch_plans_immutable`
        // Restoring original payload recovers cleanly on the next read.
        expect((yield* batches.read(plan.batchId))?.result?.resultHash).toBe(evaluated.result?.resultHash)
        const [origObs] = yield* sql<{ payload: unknown }>`
          SELECT payload FROM intraday_candidate_observations WHERE content_hash = ${plan.observationHash}`
        yield* sql`ALTER TABLE intraday_candidate_observations DISABLE TRIGGER intraday_candidate_observations_immutable`
        yield* sql`UPDATE intraday_candidate_observations
          SET payload = jsonb_set(payload, '{authorityGenerationHash}', to_jsonb(${'0'.repeat(64)}::text))
          WHERE content_hash = ${plan.observationHash}`
        const tamperedObsRead = yield* batches.read(plan.batchId).pipe(Effect.result)
        expect(Result.isFailure(tamperedObsRead)).toBe(true)
        yield* sql`UPDATE intraday_candidate_observations SET payload = ${sql.json(origObs!.payload)} WHERE content_hash = ${plan.observationHash}`
        yield* sql`ALTER TABLE intraday_candidate_observations ENABLE TRIGGER intraday_candidate_observations_immutable`
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })

  test('a plan changed between claim and completion cannot commit', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        const claimed = yield* work.claim(plan.batchId)
        if (claimed === null) throw new Error('Expected durable claim')
        yield* sql`CREATE TEMP TABLE jev_batch_plans (LIKE public.jev_batch_plans INCLUDING DEFAULTS)`
        yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, snapshot_id, payload)
          SELECT batch_id, cycle_id, authority_generation_hash, observation_hash, snapshot_id,
            jsonb_set(payload, '{snapshotId}', to_jsonb(${'0'.repeat(64)}::text))
          FROM public.jev_batch_plans WHERE batch_id = ${plan.batchId}`
        const result = yield* evaluateAdmittedJevBatch(claimed.admission, claimed.completionSource).pipe(Effect.result)
        expect(Result.isFailure(result)).toBe(true)
        yield* sql`DROP TABLE pg_temp.jev_batch_plans`
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })

  test('inference outbox failure rolls back plan and initial paid-work claims atomically', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`CREATE FUNCTION reject_inference_work() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected work admission failure'; END $$`
        yield* sql`CREATE TRIGGER reject_inference_work BEFORE INSERT ON jev_inference_work
          FOR EACH ROW EXECUTE FUNCTION reject_inference_work()`
        const batches = yield* JevBatchStore
        expect(
          Result.isFailure(
            yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
              deferProviderDispatch: true,
              sourceReference: streamingSnapshotReference(fixture.snapshot),
            }).pipe(Effect.result),
          ),
        ).toBe(true)
        expect(yield* sql`SELECT batch_id FROM jev_batch_plans`).toEqual([])
        expect(yield* sql`SELECT request_id FROM jev_evaluation_requests`).toEqual([])
        expect(yield* sql`SELECT request_id FROM jev_staged_dispatch_claims`).toEqual([])
        expect(yield* sql`SELECT batch_id FROM jev_inference_work`).toEqual([])
        // The source observation and its manifest were committed before the failed batch admission.
        expect(yield* sql`SELECT snapshot_id, manifest FROM streaming_snapshot_references`).toEqual([
          { snapshot_id: plan.snapshotId, manifest: fixture.snapshot.manifest },
        ])
      }).pipe(atObservation),
    )
  })

  test.each(['operator kill', 'safety restriction', 'different account', 'different authority generation'])(
    'ineligible dispatch keeps committed work prepared: %s',
    async (policy) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const work = yield* JevInferenceWorkStore
          const sql = yield* PgClient.PgClient
          yield* beginRecordedJevBatch(yield* JevBatchStore, plan, fixture.observation.payload, {
            deferProviderDispatch: true,
            sourceReference: streamingSnapshotReference(fixture.snapshot),
          })
          const controller = {
            controllerKey: '3'.repeat(64),
            planHash: '4'.repeat(64),
            accountId: fixture.portfolio.brokerState.account.accountId,
            epoch: 1,
          }
          yield* sql`INSERT INTO execution_controller_status (controller_key, plan_hash, epoch, next_sequence, active)
          VALUES (${controller.controllerKey}, ${controller.planHash}, ${controller.epoch}, 0, true)`
          yield* sql`INSERT INTO authority_state (schema_version, generation_hash, maximum, effective, kill_state, version, updated_at)
          VALUES ('bayn.paper-authority.v1', ${plan.authorityGenerationHash}, ${Authority.Observe}, ${Authority.Observe},
            ${KillState.Clear}, 1, ${plan.observedAt})`
          if (policy === 'operator kill') {
            yield* sql`UPDATE authority_state SET kill_state=${KillState.Active}, reason='fixture',
            version=2, updated_at=updated_at+interval '1 millisecond'`
          }
          if (policy === 'different authority generation') {
            const successor = 'e'.repeat(64)
            yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, previous_generation_hash,
            maximum, authority_version, activated_at)
            VALUES (${successor}, 'bayn.authority-generation-history.v1', ${plan.authorityGenerationHash},
              ${Authority.Observe}, 2, ${plan.observedAt}::timestamptz+interval '1 millisecond')`
            yield* sql`UPDATE authority_state SET generation_hash=${successor}, version=2,
            updated_at=updated_at+interval '1 millisecond'`
          }
          if (policy === 'safety restriction') {
            // Seed the already-restricted state without creating unrelated capital-grant evidence.
            yield* sql`ALTER TABLE authority_state DISABLE TRIGGER authority_transition_only`
            yield* sql`UPDATE authority_state SET maximum=${Authority.Execution}, version=2,
            updated_at=updated_at+interval '1 millisecond'`
            yield* sql`ALTER TABLE authority_state ENABLE TRIGGER authority_transition_only`
          }
          const outcome = yield* executeJevInferenceWork(
            plan.batchId,
            policy === 'different account' ? { ...controller, accountId: 'different-account' } : controller,
          )
          expect(outcome?.status).toBe('Pending')
          expect((yield* work.read(plan.batchId))?.status).toBe('Prepared')
        }).pipe(
          atObservation,
          Effect.provideService(JevClient, { evaluate: () => Effect.die('Withdrawn authority cannot spend') }),
        ),
      )
    },
  )

  test('executeJevInferenceWork skips job-read before claim and falls back fail-closed on tuple tampering', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        const sql = yield* PgClient.PgClient
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        const calls: string[] = []
        const completed = yield* executeJevInferenceWork(plan.batchId).pipe(
          Effect.provideService(JevInferenceWorkStore, {
            ...work,
            read: (jobId) =>
              Effect.sync(() => {
                calls.push('read')
              }).pipe(Effect.andThen(work.read(jobId))),
            claim: (jobId, controller) =>
              Effect.sync(() => {
                calls.push('claim')
              }).pipe(Effect.andThen(work.claim(jobId, controller))),
          }),
        )
        expect(completed?.status).toBe('Completed')
        expect(calls).toEqual(['claim'])

        const resumed = yield* work.resume(plan.cycleId, plan.authorityGenerationHash)
        expect(resumed?.batchId).toBe(plan.batchId)
        const loaded = yield* batches.read(plan.batchId)
        expect(loaded?.result).not.toBeNull()

        // Mutating either immutable table invalidates its MVCC tuple version and fails closed via fallback.
        yield* sql`ALTER TABLE intraday_candidate_observations DISABLE TRIGGER intraday_candidate_observations_immutable`
        yield* sql`UPDATE intraday_candidate_observations SET payload = payload || '{"sourceChanged": true}'::jsonb
          WHERE content_hash = ${plan.observationHash}`
        yield* sql`ALTER TABLE intraday_candidate_observations ENABLE TRIGGER intraday_candidate_observations_immutable`
        expect(yield* work.resume(plan.cycleId, plan.authorityGenerationHash).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
        })
        expect(yield* batches.read(plan.batchId).pipe(Effect.result)).toMatchObject({ _tag: 'Failure' })
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })

  test.each(['intraday_candidate_observations', 'jev_batch_plans'] as const)(
    'table rewrite of %s between claim and complete preserves canonical plan->request lock order',
    async (tableName) => {
      const writerRuntime = ManagedRuntime.make(
        PostgresClientLive({
          operationTimeoutMs: 5000,
          postgres: { url: Redacted.make(postgres.database.url), tls: false, caPath: '/unused' },
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      )
      try {
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            const batches = yield* JevBatchStore
            const work = yield* JevInferenceWorkStore
            const sql = yield* PgClient.PgClient
            yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
              deferProviderDispatch: true,
              sourceReference: streamingSnapshotReference(fixture.snapshot),
            })
            const claimed = yield* work.claim(plan.batchId)
            if (claimed === null) throw new Error('Expected claimed batch')
            if (tableName === 'intraday_candidate_observations') {
              yield* sql`VACUUM FULL intraday_candidate_observations`
            } else {
              yield* sql`VACUUM FULL jev_batch_plans`
            }

            const requestIds = plan.candidates.flatMap((c) =>
              c.status === JevCandidatePlanStatus.Requested ? [c.request.requestId] : [],
            )
            let resolvePlanLocked!: () => void
            const planLocked = new Promise<void>((resolve) => {
              resolvePlanLocked = resolve
            })

            const writerFiber = yield* Effect.promise(() =>
              writerRuntime.runPromise(
                Effect.gen(function* () {
                  const writerSql = yield* PgClient.PgClient
                  yield* writerSql.withTransaction(
                    Effect.gen(function* () {
                      yield* writerSql`SELECT batch_id FROM jev_batch_plans WHERE batch_id = ${plan.batchId} FOR NO KEY UPDATE`
                      yield* Effect.sync(resolvePlanLocked)
                      // Give complete() time to execute its fast path and fall back to full SQL lock acquisition.
                      // If the fast path locked requests while locked_plan was empty, the next FOR UPDATE deadlocks.
                      yield* Effect.sleep('250 millis')
                      yield* writerSql`SELECT request_id FROM jev_evaluation_requests
                        WHERE request_id IN ${writerSql.in(requestIds)} ORDER BY request_id COLLATE "C" FOR UPDATE`
                    }),
                  )
                }),
              ),
            ).pipe(Effect.forkChild({ startImmediately: true }))

            yield* Effect.promise(() => planLocked)
            const evaluated = yield* evaluateAdmittedJevBatch(claimed.admission, claimed.completionSource)
            yield* Fiber.join(writerFiber)
            expect(evaluated.result).not.toBeNull()
            expect((yield* batches.read(plan.batchId))?.result).not.toBeNull()
          }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
        )
      } finally {
        await writerRuntime.dispose()
      }
    },
  )

  test('awaitJevInferenceDispatch reuses one persistent LISTEN backend, wakes on NOTIFY, reconnects with re-poll, and closes cleanly', async () => {
    const applicationName = `bayn-jev-watch-${crypto.randomUUID()}`
    const listenerRuntime = ManagedRuntime.make(
      JevInferenceDispatchListenerLive.pipe(
        Layer.provideMerge(
          PostgresClientLive(
            {
              operationTimeoutMs: 5_000,
              postgres: { url: Redacted.make(postgres.database.url), tls: false, caPath: '/unused' },
            },
            { maxConnections: 1, applicationName },
          ),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    )
    const PidRows = Schema.Array(Schema.Struct({ pid: Schema.Int }))
    const findListenerPids = (sql: PgClient.PgClient, poolPid: number) =>
      sql`SELECT pid::integer AS pid FROM pg_stat_activity
        WHERE application_name = ${applicationName} AND pid <> ${poolPid}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(PidRows)),
        Effect.map((rows) => rows.map((row) => row.pid)),
      )
    try {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const observerSql = yield* PgClient.PgClient
          const batches = yield* JevBatchStore
          const scope = {
            controllerKey: '7'.repeat(64),
            planHash: '8'.repeat(64),
            accountId: fixture.portfolio.brokerState.account.accountId,
            epoch: 1,
          }
          yield* observerSql`INSERT INTO execution_controller_status (controller_key, plan_hash, epoch, next_sequence, active)
            VALUES (${scope.controllerKey}, ${scope.planHash}, ${scope.epoch}, 0, true)`
          yield* observerSql`INSERT INTO authority_state (schema_version, generation_hash, maximum, effective, kill_state, version, updated_at)
            VALUES ('bayn.paper-authority.v1', ${plan.authorityGenerationHash}, ${Authority.Observe}, ${Authority.Observe},
              ${KillState.Clear}, 1, ${plan.observedAt})`
          yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
            deferProviderDispatch: true,
            sourceReference: streamingSnapshotReference(fixture.snapshot),
            admissionDeadlineAt: observed + 15_000,
          }).pipe(atObservation)

          // Acquire the single pooled query backend PID before any awaitJevInferenceDispatch call.
          const [poolRow] = yield* Effect.promise(() =>
            listenerRuntime.runPromise(
              PgClient.PgClient.pipe(
                Effect.flatMap((sql) => sql`SELECT pg_backend_pid()::integer AS pid`),
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ pid: Schema.Int })]))),
              ),
            ),
          )
          const poolPid = poolRow.pid
          // Listener starts lazily: zero LISTEN connections before first watch.
          expect(yield* findListenerPids(observerSql, poolPid)).toEqual([])

          // Call 1 returns the queued batch and establishes one persistent LISTEN connection.
          const firstWatch = yield* Effect.promise(() =>
            listenerRuntime.runPromise(awaitJevInferenceDispatch(scope, []).pipe(atObservation)),
          )
          expect(firstWatch).toEqual({ active: true, pending: [plan.batchId], dispatch: [plan.batchId] })
          const pidsAfterFirst = yield* findListenerPids(observerSql, poolPid)
          expect(pidsAfterFirst).toHaveLength(1)
          const firstListenerPid = pidsAfterFirst[0]!

          // Call 2 reuses the exact same LISTEN backend PID and wakes immediately on NOTIFY.
          const parkedNotify = yield* Effect.promise((signal) =>
            listenerRuntime.runPromise(awaitJevInferenceDispatch(scope, [plan.batchId]).pipe(atObservation), {
              signal,
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.sleep('100 millis')
          expect(yield* findListenerPids(observerSql, poolPid)).toEqual([firstListenerPid])
          yield* observerSql`UPDATE execution_controller_status SET epoch = 2 WHERE controller_key = ${scope.controllerKey}`
          yield* observerSql`SELECT pg_notify('bayn_jev_inference_work', '')`
          expect(yield* Fiber.join(parkedNotify).pipe(Effect.timeout('3 seconds'))).toEqual({ active: false })
          expect(yield* findListenerPids(observerSql, poolPid)).toEqual([firstListenerPid])

          // Park a watcher on epoch 2, kill the LISTEN backend, and rotate epoch -> 3 with NO NOTIFY.
          // Reconnect must re-poll immediately so commits during the disconnect are never missed.
          const epoch2Scope = { ...scope, epoch: 2 }
          const parkedReconnect = yield* Effect.promise((signal) =>
            listenerRuntime.runPromise(awaitJevInferenceDispatch(epoch2Scope, [plan.batchId]).pipe(atObservation), {
              signal,
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.sleep('100 millis')
          yield* observerSql`SELECT pg_terminate_backend(${firstListenerPid})`
          yield* observerSql`UPDATE execution_controller_status SET epoch = 3 WHERE controller_key = ${scope.controllerKey}`
          expect(yield* Fiber.join(parkedReconnect).pipe(Effect.timeout('5 seconds'))).toEqual({ active: false })
          const pidsAfterReconnect = yield* findListenerPids(observerSql, poolPid)
          expect(pidsAfterReconnect).toHaveLength(1)
          expect(pidsAfterReconnect[0]).not.toBe(firstListenerPid)
        }),
      )
    } finally {
      await listenerRuntime.dispose()
    }
    // Verify clean backend exit on scope/runtime disposal (no leaked LISTEN socket).
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const observerSql = yield* PgClient.PgClient
        const remaining = yield* observerSql`SELECT pid::integer AS pid FROM pg_stat_activity
          WHERE application_name = ${applicationName}`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(PidRows)),
          Effect.repeat({ while: (rows) => rows.length > 0, schedule: Schedule.spaced('20 millis') }),
          Effect.timeout('2 seconds'),
        )
        expect(remaining).toEqual([])
      }),
    )
  })

  test('claim() observation pin and entry-inference-postgres zero-egress request verification fail closed on tampering', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        // begin() pins both the observation tuple (with bindings) and every inserted evaluation request tuple.
        const pinnedObs = getVerifiedObservationTupleForBatch(sql, plan.batchId)
        expect(pinnedObs?.contentHash).toBe(plan.observationHash)
        expect(pinnedObs?.bindings?.manifestSnapshotId).toBe(plan.snapshotId)
        expect(pinnedObs?.bindings?.eligibleSymbols.length).toBeGreaterThan(0)
        const requested = plan.candidates.flatMap((c) =>
          c.status === JevCandidatePlanStatus.Requested ? [c.request] : [],
        )
        for (const req of requested) {
          const cached = getVerifiedRequestTuple(sql, req.requestId)
          expect(cached?.request).toEqual(req)
          expect(cached?.tupleVersion).toContain(':')
        }

        // Verify the warm pinned claim() query skips the jsonb_to_record/sha256 fallback branch in PG 17.
        const [claimExplain] = yield* sql<{ 'QUERY PLAN': readonly { readonly Plan: unknown }[] }>`
          EXPLAIN (ANALYZE, FORMAT JSON)
          SELECT
            CASE
              WHEN ${pinnedObs!.contentHash}::text IS NOT NULL
                AND ${pinnedObs!.tupleVersion}::text IS NOT NULL
                AND ${pinnedObs!.pgSha256}::text IS NOT NULL
                AND to_regclass('pg_temp.intraday_candidate_observations') IS NULL
                AND plan.observation_hash = ${pinnedObs!.contentHash}::text
                AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObs!.tupleVersion}::text
              THEN work.source_sha256 = decode(${pinnedObs!.pgSha256}::text, 'hex')
              ELSE COALESCE(sha256(convert_to(observation.payload::text, 'UTF8')) = work.source_sha256, false)
            END AS source_matches,
            CASE
              WHEN ${pinnedObs!.contentHash}::text IS NOT NULL
                AND ${pinnedObs!.tupleVersion}::text IS NOT NULL
                AND ${pinnedObs!.pgSha256}::text IS NOT NULL
                AND ${pinnedObs!.bindings !== undefined}::boolean
                AND to_regclass('pg_temp.intraday_candidate_observations') IS NULL
                AND plan.observation_hash = ${pinnedObs!.contentHash}::text
                AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObs!.tupleVersion}::text
              THEN (
                observation.cycle_id = plan.cycle_id
                AND ${pinnedObs!.bindings!.authorityGenerationHash}::text = plan.authority_generation_hash
                AND ${pinnedObs!.bindings!.manifestSnapshotId}::text = plan.payload->>'snapshotId'
                AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(plan.payload->'candidates') AS candidate
                  WHERE candidate->>'status' = ${JevCandidatePlanStatus.Requested}
                    AND NOT (${sql.json(pinnedObs!.bindings!.eligibleSymbols)}::jsonb ? (candidate->>'symbol'))
                )
              )
              ELSE (
                SELECT source."authorityGenerationHash" = plan.authority_generation_hash
                FROM jsonb_to_record(observation.payload) AS source("authorityGenerationHash" text)
              )
            END AS observation_bindings_match
          FROM jev_inference_work AS work
          JOIN jev_batch_plans AS plan USING (batch_id)
          JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
          WHERE work.batch_id = ${plan.batchId}`
        const planJson = JSON.stringify(claimExplain?.['QUERY PLAN'] ?? [])
        expect(planJson).toContain('"Function Name":"jsonb_to_record"')
        expect(planJson).toContain('"Actual Loops":0')

        // Claim succeeds via pinned observation tuple version fast path.
        const claimed = yield* work.claim(plan.batchId)
        if (claimed === null) throw new Error('Expected durable claim')

        // Tampering with jev_evaluation_requests.payload changes its MVCC tuple version so entry-inference-postgres
        // falls back from NULL::jsonb to full payload verification and fails closed.
        const target = requested[0]!
        yield* sql`ALTER TABLE jev_evaluation_requests DISABLE TRIGGER jev_evaluation_requests_immutable`
        yield* sql`UPDATE jev_evaluation_requests
          SET payload = payload || '{"tampered":true}'::jsonb
          WHERE request_id = ${target.requestId}`
        yield* sql`ALTER TABLE jev_evaluation_requests ENABLE TRIGGER jev_evaluation_requests_immutable`
        const failed = yield* evaluateAdmittedJevBatch(claimed.admission, claimed.completionSource).pipe(Effect.result)
        expect(Result.isFailure(failed)).toBe(true)
        expect(yield* sql`SELECT batch_id FROM jev_batch_results`).toEqual([])
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })

  test('claim() fails closed when pg_temp.intraday_candidate_observations shadows a pinned observation', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const batches = yield* JevBatchStore
        const work = yield* JevInferenceWorkStore
        yield* beginRecordedJevBatch(batches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        expect(getVerifiedObservationTupleForBatch(sql, plan.batchId)?.contentHash).toBe(plan.observationHash)
        yield* sql`CREATE TEMP TABLE intraday_candidate_observations (LIKE public.intraday_candidate_observations INCLUDING DEFAULTS)`
        yield* sql`INSERT INTO pg_temp.intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
          SELECT content_hash, cycle_id, observed_at, payload || '{"shadowTamper":true}'::jsonb
          FROM public.intraday_candidate_observations WHERE content_hash = ${plan.observationHash}`
        try {
          expect(yield* work.claim(plan.batchId).pipe(Effect.result)).toMatchObject({ _tag: 'Failure' })
        } finally {
          yield* sql`DROP TABLE IF EXISTS pg_temp.intraday_candidate_observations`
        }
      }).pipe(atObservation),
    )
  })

  test('entry-inference-postgres load() retains pinned request snapshot across in-flight 256-entry LRU eviction', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const work = yield* JevInferenceWorkStore
        const { makeJevBatchStore } = yield* Effect.promise(() => import('./jev-batch-postgres'))
        const { makeEntryInferenceJournal } = yield* Effect.promise(() => import('./entry-inference-postgres'))
        const requested = plan.candidates.flatMap((c) =>
          c.status === JevCandidatePlanStatus.Requested ? [c.request] : [],
        )
        const sample = requested[0]!
        const preparedInput = Result.getOrThrow(prepareEntryInferenceInput(sample.request))
        const evictionFillers = Array.from(
          { length: 260 },
          (_, index) =>
            Result.getOrThrow(
              prepareJevEvaluationRequest(
                {
                  schemaVersion: sample.schemaVersion,
                  cycleId: (index + 1).toString(16).padStart(64, '0'),
                  authorityGenerationHash: sample.authorityGenerationHash,
                  snapshotId: sample.snapshotId,
                  symbol: sample.symbol,
                  observedAt: sample.observedAt,
                  expiresAt: sample.expiresAt,
                },
                preparedInput,
              ),
            ).request,
        )
        let evictedMidQuery = false
        let observedZeroEgress = false
        const evictingSql = new Proxy(sql, {
          apply(target, receiver, args) {
            const stmt = Reflect.apply(target, receiver, args)
            if (Array.isArray(args[0]) && 'raw' in args[0]) {
              const raw = args[0].join('?')
              if (raw.includes('THEN NULL::jsonb') && raw.includes('jev_evaluation_requests')) {
                observedZeroEgress = true
                return stmt.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (evictedMidQuery) return
                      evictedMidQuery = true
                      for (const filler of evictionFillers) {
                        setVerifiedRequestTuple(evictingSql, {
                          requestId: filler.requestId,
                          tupleVersion: `999:999:(0,1):1:0`,
                          request: filler,
                        })
                      }
                      for (const req of requested) {
                        expect(getVerifiedRequestTuple(evictingSql, req.requestId)).toBeUndefined()
                      }
                    }),
                  ),
                )
              }
            }
            return stmt
          },
        })
        const trackedBatches = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, evictingSql))
        const trackedJournal = yield* makeEntryInferenceJournal.pipe(
          Effect.provideService(PgClient.PgClient, evictingSql),
        )
        yield* beginRecordedJevBatch(trackedBatches, plan, fixture.observation.payload, {
          deferProviderDispatch: true,
          sourceReference: streamingSnapshotReference(fixture.snapshot),
        })
        for (const req of requested) {
          expect(getVerifiedRequestTuple(evictingSql, req.requestId)).toBeDefined()
        }
        const claimed = yield* work.claim(plan.batchId)
        if (claimed === null) throw new Error('Expected durable claim')
        const evaluated = yield* evaluateAdmittedJevBatch(claimed.admission, claimed.completionSource).pipe(
          Effect.provideService(JevBatchStore, trackedBatches),
          Effect.provideService(EntryInferenceJournal, trackedJournal),
        )
        expect(observedZeroEgress).toBe(true)
        expect(evictedMidQuery).toBe(true)
        expect(evaluated.result).not.toBeNull()
        expect((yield* trackedBatches.read(plan.batchId))?.result?.resultHash).toBe(evaluated.result?.resultHash)
      }).pipe(Effect.provideService(JevClient, entryProviderFixture(successful)), atObservation),
    )
  })
})

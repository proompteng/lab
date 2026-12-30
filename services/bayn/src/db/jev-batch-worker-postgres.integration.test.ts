import { beginRecordedJevBatch, evaluateRecordedJevBatch } from '../jev/batch-admission.test-support'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { EntryInferenceJournal } from '../jev/entry-inference'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Context, Deferred, Effect, Fiber, Layer, ManagedRuntime, Redacted, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'
import { PostgresClientLive } from './postgres-client'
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
        expect(yield* sql`SELECT snapshot_id FROM streaming_snapshot_references`).toEqual([])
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
})

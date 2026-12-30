import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http2'
import { PgClient } from '@effect/sql-pg'
import * as restate from '@restatedev/restate-sdk'
import { Deferred, Effect, Exit, Redacted, Result, Schema } from 'effect'
import { Reactivity } from 'effect/reactivity'

import { decodeExecutionControllerState } from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { canonicalHashV1Result, sha256 } from '../hash'
import { makeBaynEntryInference } from '../restate/restate-entry-inference'
import { makeBaynExecutionController } from '../restate/restate-execution-controller'
import { acquireRestateHttp2Server } from '../restate/restate-http2-server'
import { GitSourceRevisionSchema } from '../schemas'

const localTarget = (name: string, protocol: 'http:' | 'postgresql:') => {
  const target = new URL(process.env[name] ?? '')
  assert.equal(target.protocol, protocol)
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.search, '')
  if (protocol === 'postgresql:') assert.ok(target.pathname.endsWith('_test'))
  return target
}

const post = (url: URL, path: string, value: unknown) =>
  Effect.promise(async (): Promise<unknown> => {
    const response = await fetch(new URL(path, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Restate ${path} failed: ${response.status} ${await response.text()}`)
    return response.json()
  })

type Persist = <T>(value: T) => Promise<T>

export const replayController = <A>(advance: (persist: Persist) => Promise<A>) =>
  Effect.gen(function* () {
    const admin = localTarget('BAYN_TEST_RESTATE_ADMIN_URL', 'http:')
    const ingress = localTarget('BAYN_TEST_RESTATE_INGRESS_URL', 'http:')
    const url = localTarget('BAYN_TEST_POSTGRES_URL', 'postgresql:')
    const sql = yield* PgClient.makeClient({ url: Redacted.make(url.toString()) })
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    yield* sql`CREATE TEMP TABLE checkpoints (id serial PRIMARY KEY, payload jsonb NOT NULL)`
    const persist: Persist = async <T>(value: T) => {
      const [record] = await run(
        sql<{ id: number }>`INSERT INTO checkpoints(payload) VALUES (${sql.json(value)}) RETURNING id`,
      )
      assert.ok(record)
      const [row] = await run(sql<{ payload: T }>`SELECT payload FROM checkpoints WHERE id = ${record.id}`)
      assert.ok(row)
      return row.payload
    }

    const controllerKey = sha256(randomUUID())
    const config = {
      controllerKey,
      servicePrefix: `replay-${controllerKey.slice(0, 12)}`,
      planHash: sha256('session-replay'),
      sourceRevision: yield* Schema.decodeUnknownEffect(GitSourceRevisionSchema)(process.env['BAYN_REPLAY_REVISION']),
      activationAuthorizationHash: sha256(randomUUID()),
      operationTimeoutMs: 30_000,
    }
    const completion = yield* Deferred.make<A>()
    let attempts = 0
    const controller = makeBaynExecutionController(config, {
      prepareActivation: async () => undefined,
      projectState: async (_, state) => {
        assert.deepEqual(await persist(state), state)
      },
      log: async () => undefined,
      advance: async (command) => {
        try {
          assert.equal(++attempts, 1)
          assert.equal(command.sequence, 0)
          const result = await advance(persist)
          const receiptHash = Result.getOrThrow(canonicalHashV1Result(result))
          Deferred.doneUnsafe(completion, Exit.succeed(result))
          return {
            completedAt: new Date().toISOString(),
            outcome: { _tag: ExecutionControllerOutcome.Completed, receiptHash, nextDelayMs: 1 },
          }
        } catch (cause) {
          Deferred.doneUnsafe(completion, Exit.die(cause))
          throw cause
        }
      },
    })
    const inference = makeBaynEntryInference(config, {
      awaitDispatch: async () => ({ active: false }),
      executeInference: async () => assert.fail('Unexpected background inference'),
    })
    const bridge = restate.service({
      name: `${config.servicePrefix}-driver`,
      handlers: {
        start: (ctx: restate.Context) =>
          ctx.objectClient(controller, controllerKey).activate({
            schemaVersion: 'bayn.execution-controller-activation.v1',
            controllerKey,
            epoch: 1,
            firstSequence: 0,
            planHash: config.planHash,
            sourceRevision: config.sourceRevision,
          }),
        redeliver: async (ctx: restate.Context) => {
          const owner = ctx.objectClient(controller, controllerKey)
          await owner.tick({ schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 })
          return owner.status(undefined)
        },
      },
    })
    const server = createServer(restate.createEndpointHandler({ services: [controller, inference, bridge] }))
    yield* acquireRestateHttp2Server(server, 0)
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    yield* post(admin, '/deployments', { uri: `http://host.docker.internal:${address.port}` })
    yield* post(ingress, `/${bridge.name}/start`, {})
    const result = yield* Deferred.await(completion)
    const status = yield* post(ingress, `/${bridge.name}/redeliver`, {})
    const state = Result.getOrThrow(decodeExecutionControllerState(status))
    assert.equal(state.nextSequence, 1)
    assert.equal(state.nextDueAt, undefined)
    assert.equal(state.lastCompletion?.receiptHash, Result.getOrThrow(canonicalHashV1Result(result)))
    assert.equal(attempts, 1)
    return result
  }).pipe(Effect.provide(Reactivity.layer), Effect.scoped, Effect.timeout('110 seconds'))

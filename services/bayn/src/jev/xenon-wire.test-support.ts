import { zstdDecompressSync } from 'node:zlib'
import { Effect, Layer, Logger, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { JevCandidatePlanStatus } from './batch'
import { JevBatchStore, evaluateAdmittedJevBatch } from './batch-evaluation'
import { JevClientLive } from './client'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch, type JevDispatch } from './evaluation'
import type { PreparedJevBatch } from './trading-signals'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import { V59XenonJevRequestSchema } from './v59-xenon-jev-questions'

const decodeWire = Schema.decodeUnknownSync(V59XenonJevRequestSchema)

export const xenonDispatches = ({ plan }: PreparedJevBatch) =>
  plan.candidates.flatMap((entry) =>
    entry.status === JevCandidatePlanStatus.Requested
      ? [Result.getOrThrow(makeJevDispatch({ request: entry.request, claimedAt: plan.observedAt }))]
      : [],
  )

export const captureXenonWire = async (
  batch: PreparedJevBatch,
  dispatches: readonly JevDispatch[] = xenonDispatches(batch),
) => {
  const { plan } = batch
  const bodies: string[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== 'Uint8Array') throw new Error('Expected a byte body')
      const bytes =
        request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
      const json = Buffer.from(bytes).toString('utf8')
      bodies.push(json)
      const parsed = decodeWire(JSON.parse(json))
      return HttpClientResponse.fromWeb(request, Response.json(makeV59Response(parsed)))
    }),
  )
  const layer = Layer.mergeAll(
    Logger.layer([]),
    JevClientLive(Redacted.make('replay'), 10_000).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http))),
    entryInferenceFixtureLayer,
    Layer.succeed(JevEvaluationStore, {
      read: () => Effect.succeed(null),
      abandon: () => Effect.die('Unexpected abandonment'),
      recordAll: () => Effect.succeed(new Map()),
    }),
    Layer.succeed(JevBatchStore, {
      read: () => Effect.succeed(null),
      pending: () => Effect.succeed([]),
      begin: () => Effect.die('Already admitted'),
      finish: () => Effect.die('Incomplete batch'),
      complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
    }),
  )
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(plan.observedAt))
      return yield* evaluateAdmittedJevBatch({ plan, result: null, dispatches }, batch)
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.result),
  )
  return { bodies, outcome }
}

import { describe, expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Cause, Effect, Exit, Fiber, Redacted, Result, Stream, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { canonicalHashV1Result } from '../hash'
import { JevClient, JevClientForModelLive, JevClientLive, JevError } from './client'
import { JevFailure, jevEndpoint, jevModel, prepareJevRequest, retainedJevModelV49 } from './contract'
import { entryCompletionFixture, entryEvaluationRequestFixture } from './entry-inference.test-support'
import { retainedJevProtocolV49Document } from './protocol'
import { requestFixture, responseFixture } from './test-support'

const key = Redacted.make('test-secret-never-log')
const run = <A, E>(effect: Effect.Effect<A, E, JevClient>, http: HttpClient.HttpClient, timeout = 1000) =>
  effect.pipe(Effect.provide(JevClientLive(key, timeout)), Effect.provideService(HttpClient.HttpClient, http))
const evaluate = JevClient.pipe(Effect.flatMap((client) => client.evaluate(requestFixture, 1000)))
const responseClient = (body: unknown, status = 200) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status }))),
  )

describe('Jev inference transport', () => {
  test.each(['jev-1.13.0', 'jev-1.14.0', 'jev-latest', 'jev-preview'])('never dispatches %s', async (model) => {
    let calls = 0
    const http = HttpClient.make(() => {
      calls++
      return Effect.die('Retired model reached the transport')
    })
    const result = await Effect.runPromise(
      run(
        JevClient.pipe(
          Effect.flatMap((client) => client.evaluate({ ...requestFixture, model }, 1000)),
          Effect.result,
        ),
        http,
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure.failure).toBe(JevFailure.Request)
    expect(calls).toBe(0)
  })
  test('JevClientForModelLive pins each client strictly to its requested model', async () => {
    for (const [pinned, other] of [
      [retainedJevModelV49, jevModel],
      [jevModel, retainedJevModelV49],
    ] as const) {
      let calls = 0
      const http = HttpClient.make((request) => {
        calls += 1
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ ...responseFixture(), model: pinned }))),
        )
      })
      const ok = await Effect.runPromise(
        JevClient.pipe(
          Effect.flatMap((client) => client.evaluate({ ...requestFixture, model: pinned }, 1000)),
          Effect.provide(JevClientForModelLive(key, 1000, pinned)),
          Effect.provideService(HttpClient.HttpClient, http),
        ),
      )
      expect(ok.response.model).toBe(pinned)
      expect(calls).toBe(1)

      const rejected = await Effect.runPromise(
        JevClient.pipe(
          Effect.flatMap((client) => client.evaluate({ ...requestFixture, model: other }, 1000)),
          Effect.result,
          Effect.provide(JevClientForModelLive(key, 1000, pinned)),
          Effect.provideService(HttpClient.HttpClient, http),
        ),
      )
      expect(Result.isFailure(rejected)).toBe(true)
      if (Result.isFailure(rejected)) expect(rejected.failure.failure).toBe(JevFailure.Request)
      expect(calls).toBe(1)
    }
  })

  test('retains the v49 request and response hashes without rebinding either to the active model', async () => {
    const request = entryEvaluationRequestFixture(
      '2026-12-18T15:00:32.000Z',
      'AAPL',
      undefined,
      retainedJevProtocolV49Document,
    )
    const { handoff, jev } = entryCompletionFixture(request)
    if (handoff.disposition.status !== 'READY' || jev.status !== 'RECEIVED') throw new Error('Missing v49 fixture')
    const { jevRequest } = handoff.disposition
    expect(jevRequest.model).toBe('jev-1.14.0')
    expect(jev.inference.response.model).toBe('jev-1.14.0')
    expect(jev.inference.requestHash).toBe(Result.getOrThrow(canonicalHashV1Result(jevRequest)))
    expect(jev.inference.responseHash).toBe(Result.getOrThrow(canonicalHashV1Result(jev.inference.response)))
    const stale = await Effect.runPromise(
      run(Effect.result(evaluate), responseClient({ ...responseFixture(), model: jevRequest.model })),
    )
    expect(Result.isFailure(stale)).toBe(true)
    if (Result.isFailure(stale)) expect(stale.failure.failure).toBe(JevFailure.Response)
  })
  test.each([200, 429])(
    'omits sensitive HTTP headers while retaining rate-limit trace diagnostics for status %i',
    async (status) => {
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(status === 200 ? responseFixture() : { error: 'unavailable' }), {
              status,
              headers: {
                'set-cookie': 'private-session-cookie',
                'x-api-key': 'private-provider-key',
                'x-ratelimit-remaining': '199',
              },
            }),
          ),
        ),
      )
      const result = await Effect.runPromise(
        run(Effect.result(evaluate), http).pipe(Effect.provideService(Tracer.Tracer, tracer)),
      )
      expect(Result.isSuccess(result)).toBe(status === 200)
      const requests = spans.filter((span) => span.name === 'POST')
      expect(requests).toHaveLength(1)
      const span = requests[0]
      expect(span).toBeDefined()
      if (span === undefined) throw new Error('Jev HTTP trace is missing')
      expect(span.attributes.has('http.request.header.authorization')).toBe(false)
      expect(span.attributes.has('http.response.header.set-cookie')).toBe(false)
      expect(span.attributes.has('http.response.header.x-api-key')).toBe(false)
      expect(span.attributes.get('http.response.header.x-ratelimit-remaining')).toBe('199')
      expect(span.attributes.get('http.response.status_code')).toBe(status)
      const attributes = JSON.stringify([...span.attributes])
      for (const sensitive of [Redacted.value(key), 'private-session-cookie', 'private-provider-key'])
        expect(attributes).not.toContain(sensitive)
    },
  )

  test('uses the fixed endpoint and returns replayable hashes with recorded response', async () => {
    let calls = 0
    const http = HttpClient.make((request, url) => {
      calls += 1
      expect(url.toString()).toBe(jevEndpoint)
      expect(request.method).toBe('POST')
      expect(request.headers['content-encoding']).toBeUndefined()
      expect(request.headers['typesafe-danger-zone-images']).toBeUndefined()
      expect(request.headers['typesafe-danger-zone-long-context']).toBeUndefined()
      expect(request.headers['authorization']).toBe(`Bearer ${Redacted.value(key)}`)
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(responseFixture()))))
    })
    const result = await Effect.runPromise(run(evaluate, http))
    expect(calls).toBe(1)
    expect(result.response).toEqual(responseFixture())
    expect(result.requestHash).toBe(Result.getOrThrow(canonicalHashV1Result(requestFixture)))
    expect(result.responseHash).toBe(Result.getOrThrow(canonicalHashV1Result(responseFixture())))
    expect(Date.parse(result.completedAt)).toBeGreaterThanOrEqual(Date.parse(result.startedAt))
  })

  test('opts into images only for a source-bound request carrying its chart asset', async () => {
    const reference = `bayn_chart_image_${'a'.repeat(64)}`
    const input = {
      ...requestFixture,
      state: { chart: reference },
      assets: { [reference]: { type: 'image', format: 'png', data_base64: 'aGVsbG8=' } },
    }
    const http = HttpClient.make((request) => {
      expect(request.headers['typesafe-danger-zone-images']).toBe('true')
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(responseFixture()))))
    })
    const result = await Effect.runPromise(
      run(JevClient.pipe(Effect.flatMap((client) => client.evaluate(input, 1000))), http),
    )
    expect(result.requestHash).toBe(Result.getOrThrow(canonicalHashV1Result(input)))
  })

  test('sends all v50 Stage-2 judgments in one compressed image request with exact replay bytes', async () => {
    const input = entryEvaluationRequestFixture()
    expect(input.request.protocol.schemaVersion).toBe('bayn.jev.protocol.v50')
    expect(input.request.protocol.model).toBe('jev-1.16.0')
    const { handoff, jev } = entryCompletionFixture(input)
    if (handoff.disposition.status !== 'READY' || jev.status !== 'RECEIVED')
      throw new Error('Missing composite handoff')
    const { jevRequest } = handoff.disposition
    expect(jevRequest.model).toBe(jevModel)
    const canonical = Result.getOrThrow(prepareJevRequest(jevRequest))
    expect(
      Object.values(jevRequest.questions)
        .map((question) => question.type)
        .toSorted(),
    ).toEqual(['choice', 'noul', 'noul', 'noul', 'noul', 'score', 'score', 'score', 'score', 'score', 'score'])
    let calls = 0
    const http = HttpClient.make((request, url) => {
      calls++
      expect(url.toString()).toBe(jevEndpoint)
      expect(request.headers['typesafe-danger-zone-images']).toBe('true')
      expect(request.headers['typesafe-danger-zone-long-context']).toBeUndefined()
      expect(request.headers['content-type']).toBe('application/json')
      expect(request.headers['content-encoding']).toBe('zstd')
      expect(request.body._tag).toBe('Uint8Array')
      if (request.body._tag === 'Uint8Array') {
        expect(request.headers['content-length']).toBe(String(request.body.body.byteLength))
        expect(request.body.body.byteLength).toBeLessThan(Buffer.byteLength(canonical.body))
        const body = zstdDecompressSync(request.body.body).toString('utf8')
        expect(body).toBe(canonical.body)
        expect(JSON.parse(body)).toEqual(jevRequest)
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(jev.inference.response))))
    })
    const result = await Effect.runPromise(
      run(JevClient.pipe(Effect.flatMap((client) => client.evaluate(jevRequest, 1000))), http),
    )
    expect(calls).toBe(1)
    expect(result.requestHash).toBe(canonical.requestHash)
    expect(result.responseHash).toBe(jev.inference.responseHash)
    expect(result.response).toEqual(jev.inference.response)
    expect(result.response.model).toBe('jev-1.16.0')
  })

  test.each([401, 422, 429, 529])('retains status %i without retry or alternate model', async (status) => {
    let calls = 0
    const http = HttpClient.make((request) => {
      calls++
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response('{"error":"unavailable"}', {
            status,
            headers: { 'retry-after': '2' },
          }),
        ),
      )
    })
    const result = await Effect.runPromise(run(Effect.result(evaluate), http))
    expect(calls).toBe(1)
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Status)
      expect(result.failure.status).toBe(status)
      expect(result.failure.providerDiagnostics?.retryAfter).toEqual({ kind: 'DELAY', seconds: 2 })
      expect(JSON.stringify(result.failure)).not.toContain(Redacted.value(key))
    }
  })

  test.each(['{invalid', 'x'.repeat(8193)])(
    'retains header diagnostics when failure body is unusable',
    async (body) => {
      let calls = 0
      const http = HttpClient.make((request) => {
        calls += 1
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(body, {
              status: 529,
              headers: { 'request-id': 'provider-request-529', 'retry-after': '2' },
            }),
          ),
        )
      })
      const result = await Effect.runPromise(run(Effect.result(evaluate), http))
      expect(calls).toBe(1)
      if (Result.isSuccess(result)) throw new Error('Expected provider failure')
      expect(result.failure.status).toBe(529)
      expect(result.failure.providerDiagnostics).toEqual({
        schemaVersion: 'bayn.jev-provider-diagnostics.v1',
        requestId: 'provider-request-529',
        retryAfter: { kind: 'DELAY', seconds: 2 },
      })
      expect(result.failure.responseHash).toBeUndefined()
      expect(result.failure.rejectedResponse).toBeUndefined()
    },
  )

  test.each([422, 503, 529])(
    'preserves metered failure body for status %i without authorizing inference',
    async (status) => {
      const usage = { model: requestFixture.model, usage: { input_tokens: 7858, output_tokens: 150 } }
      const body = {
        ...usage,
        error: 'fixture rejection',
        echoedRequest: requestFixture,
        authorization: Redacted.value(key),
      }
      let calls = 0
      const http = HttpClient.make((request) => {
        calls += 1
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })))
      })
      const result = await Effect.runPromise(run(Effect.result(evaluate), http))
      expect(calls).toBe(1)
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure.failure).toBe(JevFailure.Status)
        expect(result.failure.status).toBe(status)
        expect(result.failure.responseHash).toBe(Result.getOrThrow(canonicalHashV1Result(usage)))
        expect(result.failure.rejectedResponse).toBeDefined()
        if (result.failure.rejectedResponse !== undefined)
          expect(Redacted.value(result.failure.rejectedResponse)).toEqual(usage)
        expect(JSON.stringify(result.failure)).not.toContain('fixture rejection')
      }
    },
  )

  test.each([
    '',
    '<html>unavailable</html>',
    '{invalid',
    JSON.stringify({ error: 'unavailable' }),
    JSON.stringify({ model: 'unexpected-model', usage: { input_tokens: 10, output_tokens: 1 } }),
    JSON.stringify({ model: 'jev-1.14.0', usage: { input_tokens: 10, output_tokens: 1 } }),
    JSON.stringify({ model: requestFixture.model, usage: { input_tokens: -1, output_tokens: 1 } }),
    JSON.stringify({ model: requestFixture.model, usage: { input_tokens: 1.5, output_tokens: 1 } }),
  ])('keeps missing or invalid HTTP failure usage unknown: %s', async (body) => {
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 503 }))),
    )
    const result = await Effect.runPromise(run(Effect.result(evaluate), http))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Status)
      expect(result.failure.status).toBe(503)
      expect(result.failure.responseHash).toBeUndefined()
      expect(result.failure.rejectedResponse).toBeUndefined()
    }
  })

  test.each([8192, 8193])('bounds failure JSON to %i bytes before retaining usage', async (length) => {
    const usage = { model: requestFixture.model, usage: { input_tokens: 10, output_tokens: 1 } }
    const prefix = JSON.stringify({ ...usage, padding: '' })
    const body = JSON.stringify({ ...usage, padding: 'x'.repeat(length - prefix.length) })
    expect(new TextEncoder().encode(body).byteLength).toBe(length)
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 503 }))),
    )
    const result = await Effect.runPromise(run(Effect.result(evaluate), http))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Status)
      expect(result.failure.status).toBe(503)
      expect(result.failure.responseHash).toBe(
        length === 8192 ? Result.getOrThrow(canonicalHashV1Result(usage)) : undefined,
      )
      if (result.failure.rejectedResponse !== undefined)
        expect(Redacted.value(result.failure.rejectedResponse)).toEqual(usage)
      else expect(length).toBe(8193)
    }
  })

  test('cancels an oversized unfinished failure body after the byte ceiling', async () => {
    let cancelled = 0
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8193))
      },
      cancel() {
        cancelled += 1
      },
    })
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 503 }))),
    )
    const result = await Effect.runPromise(run(Effect.result(evaluate), http))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Status)
      expect(result.failure.rejectedResponse).toBeUndefined()
    }
    expect(cancelled).toBe(1)
  })

  test.each(['deadline', 'interruption'] as const)('cancels an unfinished failure body once on %s', async (end) => {
    let reading = false
    let cancelled = 0
    const body = new ReadableStream<Uint8Array>({
      pull() {
        reading = true
      },
      cancel() {
        cancelled += 1
      },
    })
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(body, {
            status: 503,
            headers: { 'request-id': 'unfinished-provider-request' },
          }),
        ),
      ),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* run(Effect.result(evaluate), http).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Effect.yieldNow
          expect(reading).toBe(true)
          if (end === 'deadline') {
            yield* TestClock.adjust(1000)
            const result = yield* Fiber.join(fiber)
            expect(Result.isFailure(result)).toBe(true)
            if (Result.isFailure(result)) {
              expect(result.failure.failure).toBe(JevFailure.Timeout)
              expect(result.failure.rejectedResponse).toBeUndefined()
              expect(result.failure.providerDiagnostics?.requestId).toBe('unfinished-provider-request')
            }
          } else yield* Fiber.interrupt(fiber)
          expect(cancelled).toBe(1)
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('preserves HTTP status when reading its error body fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('synthetic stream failure'))
      },
    })
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 503 }))),
    )
    const result = await Effect.runPromise(run(Effect.result(evaluate), http))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Status)
      expect(result.failure.status).toBe(503)
      expect(result.failure.rejectedResponse).toBeUndefined()
    }
  })

  test('propagates failure-body stream defects rather than converting them to unknown usage', async () => {
    const defect = new Error('synthetic failure-body defect')
    const http = HttpClient.make((request) => {
      const response = HttpClientResponse.fromWeb(request, new Response('', { status: 503 }))
      Object.defineProperty(response, 'stream', { value: Stream.die(defect) })
      return Effect.succeed(response)
    })
    const exit = await Effect.runPromiseExit(run(evaluate, http))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(defect)
  })

  test('retains approximately normalized probabilities and their original response hash', async () => {
    const body = responseFixture()
    body.answers.direction.probabilities = { favorable: 0.93, unfavorable: 0.05, unclear: 0.01 }
    const result = await Effect.runPromise(run(evaluate, responseClient(body)))
    expect(result.response).toEqual(body)
    expect(result.responseHash).toBe(Result.getOrThrow(canonicalHashV1Result(body)))
  })

  test('preserves rejected raw response and hash for evidence without printing its contents', async () => {
    const body = responseFixture()
    body.answers.direction.probabilities = { favorable: 0.9, unfavorable: 0.05, unclear: 0.01 }
    const result = await Effect.runPromise(run(Effect.result(evaluate), responseClient(body)))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Response)
      expect(result.failure.responseHash).toBe(Result.getOrThrow(canonicalHashV1Result(body)))
      expect(result.failure.rejectedResponse).toBeDefined()
      if (result.failure.rejectedResponse !== undefined) {
        expect(Redacted.value(result.failure.rejectedResponse)).toEqual(body)
      }
      expect(JSON.parse(JSON.stringify(result.failure)).rejectedResponse).toBe('<redacted>')
    }
  })

  test.each([250, 1000])(
    'cancels in-flight inference at its remaining %sms deadline and finalizes it once',
    async (budgetMs) => {
      let started = 0
      let stopped = 0
      const http = HttpClient.make(() =>
        Effect.sync(() => {
          started += 1
        }).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Effect.sync(() => {
              stopped += 1
            }),
          ),
        ),
      )
      const program = Effect.scoped(
        Effect.gen(function* () {
          const remaining = JevClient.pipe(Effect.flatMap((client) => client.evaluate(requestFixture, budgetMs)))
          const fiber = yield* run(Effect.result(remaining), http).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Effect.yieldNow
          expect(started).toBe(1)
          yield* TestClock.adjust(budgetMs)
          const result = yield* Fiber.join(fiber)
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) expect(result.failure.failure).toBe(JevFailure.Timeout)
          expect(stopped).toBe(1)
        }),
      ).pipe(Effect.provide(TestClock.layer()))
      await Effect.runPromise(program)
    },
  )

  test('caller interruption cancels the HTTP operation without returning an inference', async () => {
    let stopped = 0
    const http = HttpClient.make(() =>
      Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            stopped += 1
          }),
        ),
      ),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* run(evaluate, http).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Effect.yieldNow
          yield* Fiber.interrupt(fiber)
          expect(stopped).toBe(1)
        }),
      ),
    )
  })

  test('does not turn a programming defect into a recoverable no-signal answer', async () => {
    const defect = new Error('programming defect')
    const exit = await Effect.runPromiseExit(
      run(
        evaluate,
        HttpClient.make(() => Effect.die(defect)),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(defect)
  })

  test('rejects invalid startup timeout before sending any request', async () => {
    let calls = 0
    const http = HttpClient.make(() => {
      calls += 1
      return Effect.die('unexpected request')
    })
    const exit = await Effect.runPromiseExit(run(evaluate, http, 0))
    expect(calls).toBe(0)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(JevError)
  })

  test('annotates bayn.jev.inference span with model, token usage, and latency while supporting structured score criteria', async () => {
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const structuredScoreRequest = {
      model: jevModel,
      state: { symbol: 'NVDA' },
      questions: {
        quality: {
          type: 'score' as const,
          instructions: { question: 'How clean is the setup?', inspect: 'symbol' },
          criteria: [
            { what: 'Broken structure', examples: ['Lower low'] },
            { what: 'Clean structure', examples: ['Higher low rebound'] },
          ],
        },
      },
    }
    const structuredScoreResponse = {
      model: jevModel,
      answers: {
        quality: {
          type: 'score',
          score: 0.8,
          confidence: 0.72,
          probabilities: { '0': 0.2, '1': 0.8 },
          legend: {
            '0': { examples: ['Lower low'], what: 'Broken structure' },
            '1': { examples: ['Higher low rebound'], what: 'Clean structure' },
          },
        },
      },
      usage: { input_tokens: 412, output_tokens: 0 },
    }
    const result = await Effect.runPromise(
      run(
        JevClient.pipe(Effect.flatMap((client) => client.evaluate(structuredScoreRequest, 1000))),
        responseClient(structuredScoreResponse),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    )
    expect(result.response.model).toBe(jevModel)
    const inferenceSpan = spans.find((span) => span.name === 'bayn.jev.inference')
    expect(inferenceSpan).toBeDefined()
    expect(inferenceSpan?.attributes.get('jev.model')).toBe(jevModel)
    expect(inferenceSpan?.attributes.get('jev.input_tokens')).toBe(412)
    expect(inferenceSpan?.attributes.get('jev.output_tokens')).toBe(0)
    expect(typeof inferenceSpan?.attributes.get('jev.latency_ms')).toBe('number')
  })

  test('annotates bayn.jev.inference span with non-sensitive contract error and question on score contradiction', async () => {
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const scoreRequest = {
      model: jevModel,
      state: { symbol: 'NVDA' },
      questions: {
        directional_conviction: {
          type: 'score' as const,
          instructions: { question: 'How decisive?', inspect: 'symbol' },
          criteria: ['weak', 'strong'],
        },
      },
    }
    const contradictingResponse = {
      model: jevModel,
      answers: {
        directional_conviction: {
          type: 'score',
          score: 0.99,
          confidence: 0.8,
          probabilities: { '0': 0.9, '1': 0.1 },
          legend: { '0': 'weak', '1': 'strong' },
        },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    }
    const result = await Effect.runPromise(
      run(
        Effect.result(JevClient.pipe(Effect.flatMap((client) => client.evaluate(scoreRequest, 1000)))),
        responseClient(contradictingResponse),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Response)
      expect(result.failure.message).toBe('Jev score contradicts its probability distribution')
    }
    const inferenceSpan = spans.find((span) => span.name === 'bayn.jev.inference')
    expect(inferenceSpan).toBeDefined()
    expect(inferenceSpan?.attributes.get('jev.contract_error')).toBe(
      'Jev score contradicts its probability distribution',
    )
    expect(inferenceSpan?.attributes.get('jev.contract_error_question')).toBe('directional_conviction')
  })
})

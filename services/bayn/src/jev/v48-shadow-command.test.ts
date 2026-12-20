import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { ConfigProvider, Deferred, Effect, Fiber, Option, Redacted, Result, Sink, Stdio, Stream } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { runControlStudyCommand } from '../control-study-command'
import { JevClient, V48ShadowJevClientLive } from './client'
import { JevFailure, jevModel } from './contract'
import { v48DeterministicCoreIdentity, v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { runPreparedV48Cut } from './v48-runtime'
import { makeV48EntryClient, makeV48FeedBridge } from './v48-shadow-command'
import { acknowledgment, atCut, clientFor, feedFor, v48Cut, openFor, prepare, runCut } from './v48.test-support'

const io = (lines: string[], input: string[] = []) =>
  Stdio.layerTest({
    stdin: Stream.make(new TextEncoder().encode(input.join('\n') + '\n')),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          lines.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
        }),
      ),
  })

test('control-study identity is compiled and provider-free; cut without explicit opt-in is rejected before any configuration read', async () => {
  const output: string[] = []
  const command = (args: string[]) =>
    Effect.runPromise(
      runControlStudyCommand(['--v48-shadow', ...args]).pipe(
        Effect.result,
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.make(() => Effect.die('No configuration expected')),
        ),
        Effect.provide(io(output)),
        Effect.provide(NodeServices.layer),
      ),
    )
  expect(Result.isSuccess(await command(['--identity']))).toBe(true)
  expect(output).toEqual([JSON.stringify(v48DeterministicCoreIdentity) + '\n'])
  for (const args of [
    ['--cut', 'path'],
    ['--cut', 'path', '--live'],
    ['--cut', 'path', '--allow-jev', '--paper'],
    ['--replay', '2026-11-27', '390'],
    ['--replay', '2026-02-30', '1'],
  ])
    expect(Result.isFailure(await command(args))).toBe(true)
})

test('the isolated feed bridge sends only ordered IEX channel changes and an open read, never expected answers', async () => {
  const cut = v48Cut()
  const reference = await runCut(cut)
  const open = openFor(cut)
  const input = [
    ...reference.decision.changes.map((c, i) => acknowledgment(c.expected, cut.source.observedAt, { sequence: i + 2 })),
    open,
  ]
  const output: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const bridge = yield* makeV48FeedBridge
      for (const [i, change] of reference.decision.changes.entries())
        expect(yield* bridge.change(change)).toEqual(input[i])
      expect(yield* bridge.readOpen(['AMD'])).toEqual(open)
      expect(yield* bridge.readOpen(['AMD'])).toBeNull()
    }).pipe(
      Effect.scoped,
      Effect.provide(
        io(
          output,
          input.map((row) => JSON.stringify(row)),
        ),
      ),
    ),
  )
  expect(output).toEqual([
    ...reference.decision.changes.map(
      ({ action, bars, quotes, trades }) => JSON.stringify({ action, bars, quotes, trades }) + '\n',
    ),
    '{"action":"read_open","symbols":["AMD"]}\n',
    '{"action":"read_open","symbols":["AMD"]}\n',
  ])
})

test('the isolated feed bridge poisons after an interrupted or malformed exchange so shifted responses cannot be consumed', async () => {
  const cut = v48Cut()
  const reference = await runCut(cut)
  const [first, second] = reference.decision.changes
  const delayedAck = acknowledgment(first!.expected, cut.source.observedAt, { sequence: 2 })
  const output: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const stdin = Stream.fromEffect(
        Deferred.await(gate).pipe(Effect.as(new TextEncoder().encode(JSON.stringify(delayedAck) + '\n'))),
      )
      const layer = Stdio.layerTest({
        stdin,
        stdout: () =>
          Sink.forEach((chunk: string | Uint8Array) =>
            Effect.sync(() => {
              output.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
            }),
          ),
      })
      yield* Effect.gen(function* () {
        const bridge = yield* makeV48FeedBridge
        const fiber = yield* Effect.forkChild(bridge.change(first!).pipe(Effect.timeoutOption(5)))
        yield* TestClock.adjust(10)
        expect(Option.isNone(yield* Fiber.join(fiber))).toBe(true)
        yield* Deferred.succeed(gate, undefined)
        const afterTimeout = yield* Effect.result(bridge.change(second!))
        expect(Result.isFailure(afterTimeout)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(output).toHaveLength(1)

  const badOutput: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const bridge = yield* makeV48FeedBridge
      expect(Result.isFailure(yield* Effect.result(bridge.change(first!)))).toBe(true)
      expect(Result.isFailure(yield* Effect.result(bridge.readOpen(['AMD'])))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(io(badOutput, ['not-json', JSON.stringify(delayedAck)]))),
  )
  expect(badOutput).toHaveLength(1)
})

const shadowTransport = (body: unknown, status: number) => {
  let calls = 0
  const http = HttpClient.make((request) => {
    calls++
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })))
  })
  const layer = V48ShadowJevClientLive(Redacted.make('shadow-test'), protocol.jev.maxBudgetMs)
  return { layer, http, calls: () => calls }
}

test('an eligible v48 cut dispatches only its frozen shadow model and reproduces the reference decision', async () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  const request = prepared.document.batch!.request
  expect(request.model).toBe('jev-1.14.0')
  const expected = await Effect.runPromise(clientFor(cut).evaluate(request))
  const transport = shadowTransport(expected.response, 200)
  const receipts: string[] = []
  const result = await Effect.runPromise(
    atCut(
      cut.source.observedAt,
      runPreparedV48Cut(prepared, feedFor(cut), (_, inference) =>
        Effect.sync(() => {
          receipts.push(inference.responseHash)
        }),
      ).pipe(Effect.provide(transport.layer), Effect.provideService(HttpClient.HttpClient, transport.http)),
    ),
  )
  expect(transport.calls()).toBe(1)
  expect(receipts).toEqual([expected.responseHash])
  expect(result).toEqual(await runCut(cut))
})

test('the v48 transport rejects active model requests and only meters failures from its own model', async () => {
  const request = prepare(v48Cut()).document.batch!.request
  for (const model of [protocol.model, jevModel]) {
    const usage = { model, usage: { input_tokens: 12, output_tokens: 3 } }
    const transport = shadowTransport(usage, 529)
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* JevClient
        const active = yield* Effect.result(client.evaluate({ ...request, model: jevModel }, protocol.jev.maxBudgetMs))
        expect(active).toMatchObject({ _tag: 'Failure', failure: { failure: JevFailure.Request } })
        return yield* Effect.result(client.evaluate(request, protocol.jev.maxBudgetMs))
      }).pipe(Effect.provide(transport.layer), Effect.provideService(HttpClient.HttpClient, transport.http)),
    )
    expect(transport.calls()).toBe(1)
    if (Result.isSuccess(result)) throw new Error('Unexpected shadow response')
    expect(result.failure.status).toBe(529)
    expect(result.failure.rejectedResponse && Redacted.value(result.failure.rejectedResponse)).toEqual(
      model === protocol.model ? usage : undefined,
    )
  }
})

test('entry client clamps backward clock steps to the requested budget and rejects expired or out-of-range budgets', async () => {
  const cut = v48Cut()
  const request = prepare(cut).document.batch!.request
  const stub = clientFor(cut)
  let observedBudget = -1
  const backwardClient = makeV48EntryClient(() =>
    TestClock.setTime(9_999).pipe(
      Effect.as({
        evaluate: (input, remaining) => {
          observedBudget = remaining
          return stub.evaluate(input)
        },
      }),
    ),
  )
  await Effect.runPromise(
    TestClock.setTime(10_000).pipe(
      Effect.andThen(backwardClient.evaluate(request, protocol.jev.maxBudgetMs)),
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(observedBudget).toBe(protocol.jev.maxBudgetMs)

  let evaluateCalled = false
  const slowBuildClient = makeV48EntryClient(() =>
    TestClock.adjust(protocol.jev.maxBudgetMs).pipe(
      Effect.as({
        evaluate: () => {
          evaluateCalled = true
          return stub.evaluate(request)
        },
      }),
    ),
  )
  const timedOut = await Effect.runPromise(
    TestClock.setTime(10_000).pipe(
      Effect.andThen(Effect.result(slowBuildClient.evaluate(request, protocol.jev.maxBudgetMs))),
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(evaluateCalled).toBe(false)
  expect(timedOut).toMatchObject({ _tag: 'Failure', failure: { failure: JevFailure.Timeout } })

  for (const invalidBudget of [0, -1, protocol.jev.maxBudgetMs + 1]) {
    const failed = await Effect.runPromise(
      Effect.result(backwardClient.evaluate(request, invalidBudget)).pipe(Effect.provide(TestClock.layer())),
    )
    expect(failed).toMatchObject({ _tag: 'Failure', failure: { failure: JevFailure.Request } })
  }
})

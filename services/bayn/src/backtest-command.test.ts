import { validateReplayDatabaseTargets } from './intraday-replay/database-targets'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import { Chunk, ConfigProvider, Effect, FileSystem, Layer, Redacted, Result } from 'effect'
import { HttpClient } from 'effect/http'
import {
  compressBacktestPass,
  hashBacktestPassLog,
  makeBacktestPassAppender,
  parseBacktestArgs,
  measuredReplayProviderLayer,
} from './backtest-command'
import { JevResearchPolicy } from './jev/acceptance'
import { JevClient } from './jev/client'
const config = {
  operationTimeoutMs: 1000,
  postgres: { url: Redacted.make('postgresql://test:test@127.0.0.1:55432/bayn_replay'), tls: false, caPath: '/unused' },
  tigerBeetle: { clusterId: 20912n, ledger: 70912, replicaAddresses: ['127.0.0.1:53000'] },
}

test('candidate and ablation acquire only the existing Jev credential', async () => {
  const environment = ConfigProvider.fromUnknown({ BAYN_JEV_API_KEY: 'synthetic-never-dispatched-key' })
  const transport = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die('This test must not dispatch a provider request')),
  )
  for (const policy of [JevResearchPolicy.Ablation, JevResearchPolicy.Candidate] as const) {
    const acquired = await Effect.runPromise(
      JevClient.pipe(
        Effect.provide(measuredReplayProviderLayer(policy, 1000).pipe(Layer.provide(transport))),
        Effect.provideService(ConfigProvider.ConfigProvider, environment),
      ),
    )
    expect(typeof acquired.evaluate).toBe('function')
  }
  const missing = await Effect.runPromiseExit(
    JevClient.pipe(
      Effect.provide(measuredReplayProviderLayer(JevResearchPolicy.Candidate, 1000).pipe(Layer.provide(transport))),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    ),
  )
  expect(missing._tag).toBe('Failure')
})
test('momentum acquires no provider credential and rejects all inference', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* JevClient).evaluate({}, 1000).pipe(Effect.result)
    }).pipe(
      Effect.provide(
        measuredReplayProviderLayer(JevResearchPolicy.Momentum, 1000).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die('Momentum cannot dispatch HTTP')),
            ),
          ),
        ),
      ),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    ),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure.message).toContain('forbidden by the momentum policy')
})

test('concatenated compressed passes reproduce every original JSON byte and record boundary', async () => {
  const lines = [
    JSON.stringify({ state: 'é'.repeat(65537), fills: ['a', 'b'] }),
    JSON.stringify({ state: 'next', fills: [] }),
  ]
  const bytes = await Effect.runPromise(Effect.forEach(lines, compressBacktestPass))
  expect(gunzipSync(Buffer.concat(bytes)).toString('utf8')).toBe(lines.join('\n') + '\n')
})
test('saved passes reconstruct order history and retry from the last retained execution', async () => {
  const first = { quoteId: 'q1', details: 'A'.repeat(131_073) }
  const second = { quoteId: 'q2', details: 'B'.repeat(131_073) }
  const makeOrder = (brokerOrderId: string, status: string, executions: Array<typeof first>) => ({
    requestHash: `request:${brokerOrderId}`,
    order: { brokerOrderId, status },
    executions,
  })
  const passes = [
    { at: 'first', brokerState: { orders: [makeOrder('1', 'open', [first])], fills: [] } },
    { at: 'unchanged', brokerState: { orders: [makeOrder('1', 'cancelled', [first])], fills: [] } },
    {
      at: 'next',
      brokerState: {
        orders: [makeOrder('1', 'filled', [first, second]), makeOrder('2', 'new', [first])],
        fills: ['f'],
      },
    },
  ] as const
  const members: Uint8Array[] = []
  let reject = false
  const appendStored = makeBacktestPassAppender((bytes) =>
    reject ? Effect.fail('unavailable') : Effect.sync(() => void members.push(bytes)),
  )
  const append = (pass: (typeof passes)[number]) =>
    appendStored.record({
      ...pass,
      brokerState: {
        ...pass.brokerState,
        orders: pass.brokerState.orders.map((entry) => ({
          ...entry,
          executions: Chunk.fromIterable(entry.executions),
        })),
      },
    })
  await Effect.runPromise(append(passes[0]))
  await Effect.runPromise(append(passes[1]))
  const terminalOrders = passes[2].brokerState.orders.map(({ order, executions }) => ({
    order,
    executionCount: executions.length,
  }))
  reject = true
  expect((await Effect.runPromiseExit(append(passes[2])))._tag).toBe('Failure')
  expect((await Effect.runPromiseExit(appendStored.verifyTerminalExecutionCounts(terminalOrders)))._tag).toBe('Failure')
  reject = false
  await Effect.runPromise(append(passes[2]))
  await Effect.runPromise(appendStored.verifyTerminalExecutionCounts(terminalOrders))

  const seen = new Map<string, (typeof first)[]>()
  const recovered = members.map((member) => {
    const { schemaVersion, ...row } = JSON.parse(gunzipSync(member).toString('utf8')) as {
      schemaVersion: string
      at: string
      brokerState: { orders: Array<ReturnType<typeof makeOrder> & { executionStart: number }>; fills: string[] }
    }
    expect(schemaVersion).toBe('bayn.backtest-pass.v1')
    const orders = row.brokerState.orders.map(({ executionStart, executions, ...entry }) => {
      const prior = seen.get(entry.order.brokerOrderId) ?? []
      expect(executionStart).toBe(prior.length)
      const history = [...prior, ...executions]
      seen.set(entry.order.brokerOrderId, history)
      return { ...entry, executions: history }
    })
    return { ...row, brokerState: { ...row.brokerState, orders } }
  })
  expect<unknown>(recovered).toEqual(passes)
  expect(gunzipSync(members[1]!).length).toBeLessThan(350)
  expect((await Effect.runPromiseExit(append(passes[0])))._tag).toBe('Failure')
  expect(members).toHaveLength(3)
})
test('pass-log hash preserves exact UTF-8 bytes across stream chunks', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const path = `${directory}/passes.ndjson`
        const text = `${'x'.repeat(65535)}é\n${'y'.repeat(131073)}\n`
        yield* fs.writeFileString(path, text)
        expect(yield* hashBacktestPassLog(path)).toBe(createHash('sha256').update(text).digest('hex'))
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
test('pass-log read failure cannot produce a successful digest', async () => {
  const result = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        return yield* hashBacktestPassLog(`${directory}/missing.ndjson`)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(result._tag).toBe('Failure')
})
test('session command requires source, input and a separate output directory', () => {
  expect(parseBacktestArgs(['--help'])._tag).toBe('Help')
  expect(
    parseBacktestArgs([
      '--input',
      'input.json',
      '--arrivals',
      'raw.ndjson',
      '--source-receipt',
      'capture.json',
      '--source-receipt-sha256',
      'a'.repeat(64),
      '--output',
      'result',
    ]),
  ).toMatchObject({ _tag: 'Run' })
  expect(parseBacktestArgs(['--input', 'input.json'])._tag).toBe('Invalid')
  expect(parseBacktestArgs(['--input', 'input.json', '--arrivals', 'raw.ndjson', '--output', 'result'])._tag).toBe(
    'Invalid',
  )
})
test('session command cannot target live database hosts or unspecified database names', async () => {
  expect((await Effect.runPromiseExit(validateReplayDatabaseTargets(config)))._tag).toBe('Success')
  for (const url of [
    'postgresql://test:test@bayn-rw.bayn.svc:5432/bayn_replay',
    'postgresql://test:test@127.0.0.1:55432/bayn',
    'https://localhost/bayn_replay',
    'postgresql://test:test@localhost/bayn_replay?host=bayn-rw.bayn.svc&database=bayn',
    'postgresql://test:test@localhost/bayn_replay?database=bayn',
    'postgresql://test:test@localhost/bayn_replay?options=-csearch_path%3Dpublic',
    'postgresql://test:test@localhost/bayn_replay#unvalidated-fragment',
  ])
    expect(
      (
        await Effect.runPromiseExit(
          validateReplayDatabaseTargets({ ...config, postgres: { ...config.postgres, url: Redacted.make(url) } }),
        )
      )._tag,
    ).toBe('Failure')
  expect(
    (
      await Effect.runPromiseExit(
        validateReplayDatabaseTargets({
          ...config,
          tigerBeetle: { ...config.tigerBeetle, replicaAddresses: ['tigerbeetle.bayn.svc:3000'] },
        }),
      )
    )._tag,
  ).toBe('Failure')
})

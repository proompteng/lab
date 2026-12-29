import { validateReplayDatabaseTargets } from './intraday-replay/database-targets'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import {
  Cause,
  Chunk,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Path,
  PlatformError,
  Redacted,
  Result,
  Schema,
  Stream,
} from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import {
  BacktestCommandFailure,
  BacktestFailureSchema,
  compressBacktestPass,
  executeBacktestOutcome,
  hashBacktestPassLog,
  makeBacktestPassAppender,
  parseBacktestArgs,
  measuredReplayProviderLayer,
} from './backtest-command'
import { canonicalHashV1Result, sha256 } from './hash'
import { nativeReplayPolicyIdentity } from './intraday-replay/native-policy'
import { strictParseOptions } from './schemas'
import { JevResearchPolicy } from './jev/acceptance'
import { JevClient } from './jev/client'
import { jevModel, retainedJevModelV49 } from './jev/contract'
import { jevInstructions } from './jev/instructions'
import { currentEquityMarketProfile as equityMarketProfile } from './jev/markets'
import { activeStrategyBehaviorHash, loadActiveStrategyProtocol, loadSharedJevProtocol } from './strategy'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from './system-assessment/strategy-binding'
import { replayEntrySizingControlSchemaVersion } from './target-planner/entry-sizing-control'
import {
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  replayFreshAnchorControlSchemaVersion,
} from './target-planner/fresh-anchor-control'
import { replayRateCardFixture } from './testing/inference-rate-card.test-support'
import { replayTestInstruments } from './testing/replay-instruments'
import { currentJevReplayFixture } from './testing/retained-replay-fixture'
import { config as runtimeFixtureConfig } from './testing/runtime-fixtures'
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
test('measured replay binds explicit v49 and default v50 Jev models', async () => {
  const environment = ConfigProvider.fromUnknown({ BAYN_JEV_API_KEY: 'synthetic-never-dispatched-key' })
  const requestFor = (model: typeof jevModel | typeof retainedJevModelV49) => ({
    model,
    state: { check: 'ok' },
    questions: { flag: { type: 'noul', instructions: 'Is the check ok?' } },
  })
  const responseFor = (model: typeof jevModel | typeof retainedJevModelV49) => ({
    model,
    answers: { flag: { type: 'noul', noul: 0.8 } },
    usage: { input_tokens: 10, output_tokens: 0 },
  })
  const transportFor = (expected: typeof jevModel | typeof retainedJevModelV49) =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(responseFor(expected))))),
      ),
    )

  const v49 = await Effect.runPromise(
    JevClient.pipe(
      Effect.flatMap((client) => client.evaluate(requestFor(retainedJevModelV49), 1000)),
      Effect.provide(
        measuredReplayProviderLayer(JevResearchPolicy.Candidate, 1000, retainedJevModelV49).pipe(
          Layer.provide(transportFor(retainedJevModelV49)),
        ),
      ),
      Effect.provideService(ConfigProvider.ConfigProvider, environment),
    ),
  )
  expect(v49.response.model).toBe(retainedJevModelV49)

  const v49RejectsV50 = await Effect.runPromise(
    JevClient.pipe(
      Effect.flatMap((client) => client.evaluate(requestFor(jevModel), 1000)),
      Effect.result,
      Effect.provide(
        measuredReplayProviderLayer(JevResearchPolicy.Candidate, 1000, retainedJevModelV49).pipe(
          Layer.provide(transportFor(retainedJevModelV49)),
        ),
      ),
      Effect.provideService(ConfigProvider.ConfigProvider, environment),
    ),
  )
  expect(Result.isFailure(v49RejectsV50)).toBe(true)

  const defaultV50 = await Effect.runPromise(
    JevClient.pipe(
      Effect.flatMap((client) => client.evaluate(requestFor(jevModel), 1000)),
      Effect.provide(
        measuredReplayProviderLayer(JevResearchPolicy.Candidate, 1000).pipe(Layer.provide(transportFor(jevModel))),
      ),
      Effect.provideService(ConfigProvider.ConfigProvider, environment),
    ),
  )
  expect(defaultV50.response.model).toBe(jevModel)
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

test('compiled native backtest-command accepts valid v13 entrySizingControl and rejects invalid scopes before DB config', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-compiled-backtest-control-'))
  try {
    await symlink(join(import.meta.dir, '../node_modules'), join(directory, 'node_modules'), 'dir')
    const activeProtocol = Result.getOrThrow(loadActiveStrategyProtocol())
    const activeParameterHash = Result.getOrThrow(canonicalHashV1Result(activeProtocol))
    const sharedProtocol = Result.getOrThrow(loadSharedJevProtocol())
    const jevBinding = Result.getOrThrow(
      makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: sharedProtocol }),
    )
    const { verification: _verification, ...baseBuild } = runtimeFixtureConfig.build
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, 'backtest-command.ts')],
      target: 'node',
      outdir: directory,
      naming: 'backtest-command.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
      define: {
        __BAYN_BUILD_SOURCE_REVISION__: JSON.stringify(baseBuild.sourceRevision),
        __BAYN_BUILD_IMAGE_REPOSITORY__: JSON.stringify(baseBuild.imageRepository),
        __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__: JSON.stringify(activeStrategyBehaviorHash),
        __BAYN_BUILD_STRATEGY_PARAMETER_HASH__: JSON.stringify(activeParameterHash),
      },
    })
    if (!built.success) throw new AggregateError(built.logs, 'Compiled backtest-command failed to build')

    const commandPath = join(directory, 'backtest-command.mjs')
    const runNode = async (args: readonly string[]) => {
      const child = Bun.spawn(['node', commandPath, ...args], {
        env: { PATH: process.env['PATH'] },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
        killSignal: 'SIGKILL',
      })
      try {
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        return { exitCode, stdout, stderr, output: `${stdout}\n${stderr}` }
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
        await child.exited
      }
    }

    const [help, instructions] = await Promise.all([runNode(['--help']), runNode(['--instructions'])])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain('Usage: bayn-backtest')

    expect(instructions.exitCode).toBe(0)
    expect(JSON.parse(instructions.stdout)).toMatchObject({
      contentHash: Result.getOrThrow(canonicalHashV1Result(jevInstructions)),
    })

    const source = currentJevReplayFixture()
    const sourceManifest = {
      ...source.manifest,
      coverageStartMs: Date.parse('2026-09-04T13:30:00Z'),
      coverageEndMs: Date.parse('2026-09-04T20:00:00Z'),
      firstAvailableAtMs: Date.parse('2026-09-04T13:30:00Z'),
      lastAvailableAtMs: Date.parse('2026-09-04T20:00:00Z'),
    }
    const receiptText = JSON.stringify({
      schemaVersion: 'bayn.replay-source-capture.v2',
      capturedAt: new Date(sourceManifest.coverageEndMs + 1).toISOString(),
      origin: sourceManifest.origin,
      coverageStartMs: sourceManifest.coverageStartMs,
      coverageEndMs: sourceManifest.coverageEndMs,
      marketSources: sourceManifest.marketSources,
      positions: sourceManifest.positions,
    })
    const receiptPath = join(directory, 'source-receipt.json')
    const receiptSha = sha256(receiptText)
    await writeFile(receiptPath, receiptText)
    const arrivalsPath = join(directory, 'arrivals.ndjson.gz')
    await writeFile(arrivalsPath, new Uint8Array())

    const validControl = {
      schemaVersion: replayEntrySizingControlSchemaVersion,
      timeZone: 'America/New_York',
      sessions: [{ sessionDate: '2026-09-04', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
    }
    const validInput = {
      schemaVersion: 'bayn.backtest.v13',
      policy: JevResearchPolicy.Incumbent,
      strategyBinding: jevBinding,
      alphaBaselinePreparations: [],
      latencyStress: null,
      jevInstructionsHash: Result.getOrThrow(canonicalHashV1Result(jevInstructions)),
      inference: {
        mode: 'measured-providers',
        maximumCalls: 1000,
        models: { jev: jevModel },
        inputDefinition: 'bayn.jev-entry-state.v24',
        costs: replayRateCardFixture({
          jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
          chart: {
            inputMicrosPerMillionTokens: '100000',
            outputMicrosPerMillionTokens: '0',
            cachedInputMicrosPerMillionTokens: '10000',
            cacheWriteInputMicrosPerMillionTokens: '125000',
          },
        }),
      },
      allocatedDataCostPerSessionMicros: '0',
      replicate: 'compiled-entry-sizing-proof',
      interval: { startAt: '2026-09-04T13:30:00.000Z', endAt: '2026-09-04T20:00:00.000Z' },
      source: sourceManifest,
      openingCashMicros: '100000000000',
      fractionalTrading: false,
      calendar: [
        ...source.calendar,
        { session_open: '0930', session_close: '1600', date: '2026-09-08', open: '09:30', close: '16:00' },
      ],
      assets: equityMarketProfile.universe.map((symbol, index) => ({
        id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`,
        symbol,
        class: 'us_equity',
        exchange: 'NASDAQ',
        status: 'active',
        tradable: true,
        fractionable: true,
      })),
      assetObservationAt: '2026-09-04T13:29:00.000Z',
      assetObservationPolicy: 'retained-as-of-session',
      build: {
        ...baseBuild,
        strategyBehaviorHash: jevBinding.strategy.behaviorHash,
        strategyParameterHash: jevBinding.strategy.parameterHash,
      },
      assumptions: {
        instruments: replayTestInstruments,
        latencyMs: 100,
        slippageBps: 0,
        availableLiquidityPpm: 1_000_000,
        feeMultiplierPpm: 1_000_000,
      },
      cadence: {
        pollIntervalMs: 30_000,
        reconciliationIntervalMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        reconciliationStaleThresholdMs: 120_000,
      },
      entrySizingControl: validControl,
    }

    const runWithInput = async (name: string, payload: unknown) => {
      const inputPath = join(directory, `${name}.json`)
      await writeFile(inputPath, JSON.stringify(payload))
      return runNode([
        '--input',
        inputPath,
        '--arrivals',
        arrivalsPath,
        '--source-receipt',
        receiptPath,
        '--source-receipt-sha256',
        receiptSha,
        '--output',
        join(directory, `out-${name}`),
      ])
    }

    const momentum = Result.getOrThrow(nativeReplayPolicyIdentity(JevResearchPolicy.Momentum, sharedProtocol))
    const validFreshControl = {
      schemaVersion: replayFreshAnchorControlSchemaVersion,
      definitionSha256: frozenFreshAnchorDefinitionSha256,
      timeZone: frozenFreshAnchorTimeZone,
      effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
      sessions: ['2026-09-04'],
    }
    const { entrySizingControl: _removedSizing, ...baseWithoutSizing } = validInput
    const [
      validRun,
      outsideSession,
      nonConservative,
      momentumRun,
      validFreshRun,
      incumbentFreshRun,
      mixedControlsRun,
      tamperedHashRun,
    ] = await Promise.all([
      // Valid v13 INCUMBENT_JEV JEV_V44 control passes prepareBacktest and proceeds to DB config.
      runWithInput('valid-v13-control', validInput),
      // Out-of-session rule date is rejected by prepareBacktest before reading DB config.
      runWithInput('outside-session', {
        ...validInput,
        entrySizingControl: {
          ...validControl,
          sessions: [{ sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
        },
      }),
      // Non-conservative scalePpm (1_000_000) is rejected during schema validation before DB config.
      runWithInput('non-conservative', {
        ...validInput,
        entrySizingControl: {
          ...validControl,
          sessions: [{ sessionDate: '2026-09-04', effectiveFromLocalTime: '12:00:00.000', scalePpm: 1_000_000 }],
        },
      }),
      // Non-Jev Momentum policy with entrySizingControl is rejected before DB config.
      runWithInput('momentum-control', {
        ...validInput,
        schemaVersion: 'bayn.backtest.v11',
        policy: JevResearchPolicy.Momentum,
        strategyBinding: undefined,
        alphaBaselinePreparations: undefined,
        build: {
          ...baseBuild,
          strategyBehaviorHash: momentum.strategy.behaviorHash,
          strategyParameterHash: momentum.strategy.parameterHash,
        },
      }),
      // Valid v13 Candidate JEV_V44 frozen freshAnchorControl passes prepareBacktest and proceeds to DB config.
      runWithInput('valid-v13-fresh-anchor', {
        ...baseWithoutSizing,
        policy: JevResearchPolicy.Candidate,
        freshAnchorControl: validFreshControl,
      }),
      // Incumbent with freshAnchorControl, mixed sizing+fresh controls, and tampered definitionSha256 fail before DB config.
      runWithInput('incumbent-fresh-anchor', {
        ...baseWithoutSizing,
        policy: JevResearchPolicy.Incumbent,
        freshAnchorControl: validFreshControl,
      }),
      runWithInput('mixed-controls', {
        ...validInput,
        policy: JevResearchPolicy.Candidate,
        freshAnchorControl: validFreshControl,
      }),
      runWithInput('tampered-fresh-hash', {
        ...baseWithoutSizing,
        policy: JevResearchPolicy.Candidate,
        freshAnchorControl: { ...validFreshControl, definitionSha256: '0'.repeat(64) },
      }),
    ])
    expect(validRun.exitCode).toBe(1)
    expect(validRun.output).toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(outsideSession.exitCode).toBe(1)
    expect(outsideSession.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(outsideSession.output).toContain('Replay entry sizing control requires an unregistered Jev replay')
    expect(nonConservative.exitCode).toBe(1)
    expect(nonConservative.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(momentumRun.exitCode).toBe(1)
    expect(momentumRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(validFreshRun.exitCode).toBe(1)
    expect(validFreshRun.output).toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(incumbentFreshRun.exitCode).toBe(1)
    expect(incumbentFreshRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(incumbentFreshRun.output).toContain(
      'Replay fresh-anchor control requires an unregistered Candidate Jev replay',
    )
    expect(mixedControlsRun.exitCode).toBe(1)
    expect(mixedControlsRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(tamperedHashRun.exitCode).toBe(1)
    expect(tamperedHashRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)

const outcomeIdentity = {
  runId: 'a'.repeat(64),
  sourceManifestHash: 'b'.repeat(64),
  inputText: '{"schemaVersion":"bayn.backtest.v14"}\n',
  sourceReceiptText: '{"schemaVersion":"bayn.alpaca-rest-replay-receipt.v4"}\n',
} as const

const makeV13Report = (executionCount: number) => ({
  schemaVersion: 'bayn.backtest-report.v13' as const,
  runId: outcomeIdentity.runId,
  completion: 'COMPLETE',
  reportHash: '0'.repeat(64),
  jevInstructions: { contentHash: 'c'.repeat(64) },
  inference: { providerDispatchCount: 0, retainedCallCount: 0 },
  schedule: { passCount: 1 },
  brokerState: { orders: [{ order: { brokerOrderId: 'order-1' }, executionCount }] },
})

const decodeFailureFile = (outputPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs
      .readFileString(path.join(outputPath, 'failure.json'))
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(BacktestFailureSchema), strictParseOptions)),
      )
  })

test('output scope publishes atomic report.json with verified pass and report hashes on normal completion', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped()
        const outputPath = path.join(root, 'run')
        const executablePath = path.join(root, 'backtest-command.js')
        yield* fs.writeFileString(executablePath, '// synthetic replay executable\n')

        const summary = yield* executeBacktestOutcome(
          { ...outcomeIdentity, outputPath, executablePath },
          ({ recordPass }) =>
            Effect.gen(function* () {
              yield* recordPass({
                brokerState: {
                  orders: [
                    { order: { brokerOrderId: 'order-1' }, executions: Chunk.fromIterable([{ quoteId: 'q1' }]) },
                  ],
                },
              })
              return makeV13Report(1)
            }),
        )

        expect((yield* fs.readDirectory(outputPath)).toSorted()).toEqual([
          'input.json',
          'passes.ndjson.gz',
          'report.json',
          'source-receipt.json',
        ])
        expect(summary).toEqual({
          runId: outcomeIdentity.runId,
          completion: 'COMPLETE',
          instructionsHash: 'c'.repeat(64),
          providerDispatchCount: 0,
          retainedCallCount: 0,
          reportPath: path.join(outputPath, 'report.json'),
        })
        const report = JSON.parse(yield* fs.readFileString(summary.reportPath)) as Record<string, unknown> & {
          reportHash: string
          executableSha256: string
          passLog: { file: string; sha256: string; records: number }
        }
        const { reportHash, ...body } = report
        expect(reportHash).toBe(Result.getOrThrow(canonicalHashV1Result(body)))
        expect(report.executableSha256).toBe(sha256(yield* fs.readFile(executablePath)))
        expect(report.passLog.sha256).toBe(yield* hashBacktestPassLog(path.join(outputPath, 'passes.ndjson.gz')))
        expect(report.passLog.records).toBe(1)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

test('terminal order mismatch or pass-log failure after replay returns leaves cold-readable failure.json and no report.json', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped()
        const executablePath = path.join(root, 'backtest-command.js')
        yield* fs.writeFileString(executablePath, '// synthetic replay executable\n')

        const mismatchPath = path.join(root, 'mismatch')
        const mismatchExit = yield* executeBacktestOutcome(
          { ...outcomeIdentity, outputPath: mismatchPath, executablePath },
          ({ recordPass }) =>
            Effect.gen(function* () {
              yield* recordPass({
                brokerState: {
                  orders: [
                    { order: { brokerOrderId: 'order-1' }, executions: Chunk.fromIterable([{ quoteId: 'q1' }]) },
                  ],
                },
              })
              return makeV13Report(2)
            }),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(mismatchExit)).toBe(true)
        if (Exit.isFailure(mismatchExit)) {
          const error = Cause.findErrorOption(mismatchExit.cause)
          expect(error._tag === 'Some' && error.value instanceof BacktestCommandFailure).toBe(true)
        }
        expect((yield* fs.readDirectory(mismatchPath)).toSorted()).toEqual([
          'failure.json',
          'input.json',
          'passes.ndjson.gz',
          'source-receipt.json',
        ])
        const mismatchFailure = yield* decodeFailureFile(mismatchPath)
        expect(mismatchFailure).toMatchObject({
          schemaVersion: 'bayn.backtest-failure.v1',
          completion: 'INCOMPLETE',
          profitability: 'UNPROVEN',
          runId: outcomeIdentity.runId,
          sourceManifestHash: outcomeIdentity.sourceManifestHash,
        })
        expect(mismatchFailure.reason).toContain('Terminal order evidence disagrees with the pass journal for order-1')

        const missingPassPath = path.join(root, 'missing-pass-log')
        const missingPassExit = yield* executeBacktestOutcome(
          { ...outcomeIdentity, outputPath: missingPassPath, executablePath },
          () => Effect.succeed(makeV13Report(0)),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(missingPassExit)).toBe(true)
        expect((yield* fs.readDirectory(missingPassPath)).toSorted()).toEqual([
          'failure.json',
          'input.json',
          'source-receipt.json',
        ])
        expect((yield* decodeFailureFile(missingPassPath)).reason).toContain('passes.ndjson.gz')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

test('report-write failure, finalization interruption, and existing output directory preserve atomic failure ownership', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* baseFs.makeTempDirectoryScoped()
        const executablePath = path.join(root, 'backtest-command.js')
        yield* baseFs.writeFileString(executablePath, '// synthetic replay executable\n')

        // Atomic write failure removes report.json.pending and records failure.json without report.json.
        const writeErrorPath = path.join(root, 'write-error')
        const failingReportFs = FileSystem.make({
          ...baseFs,
          open: (targetPath, options) =>
            Effect.gen(function* () {
              const file = yield* baseFs.open(targetPath, options)
              if (!targetPath.endsWith('report.json.pending')) return file
              return {
                ...file,
                writeAll: () =>
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: 'Unknown',
                      module: 'FileSystem',
                      method: 'writeAll',
                      pathOrDescriptor: targetPath,
                      description: 'synthetic report write error',
                    }),
                  ),
              }
            }),
        })
        const writeErrorExit = yield* executeBacktestOutcome(
          { ...outcomeIdentity, outputPath: writeErrorPath, executablePath },
          ({ recordPass }) => recordPass({ brokerState: { orders: [] } }).pipe(Effect.as(makeV13Report(0))),
        ).pipe(Effect.provideService(FileSystem.FileSystem, failingReportFs), Effect.exit)
        expect(Exit.isFailure(writeErrorExit)).toBe(true)
        expect((yield* baseFs.readDirectory(writeErrorPath)).toSorted()).toEqual([
          'failure.json',
          'input.json',
          'passes.ndjson.gz',
          'source-receipt.json',
        ])
        expect((yield* decodeFailureFile(writeErrorPath)).reason).toContain('synthetic report write error')

        // Interruption during post-replay pass hashing preserves interruption exit and writes failure.json.
        const interruptPath = path.join(root, 'interrupted')
        const started = yield* Deferred.make<void>()
        const stallingPassFs: FileSystem.FileSystem = {
          ...baseFs,
          stream: (targetPath, options) =>
            targetPath.endsWith('passes.ndjson.gz')
              ? Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
              : baseFs.stream(targetPath, options),
        }
        const fiber = yield* executeBacktestOutcome(
          { ...outcomeIdentity, outputPath: interruptPath, executablePath },
          ({ recordPass }) => recordPass({ brokerState: { orders: [] } }).pipe(Effect.as(makeV13Report(0))),
        ).pipe(Effect.provideService(FileSystem.FileSystem, stallingPassFs), Effect.forkScoped)
        yield* Deferred.await(started)
        yield* Fiber.interrupt(fiber)
        const interruptedExit = yield* Fiber.await(fiber)
        expect(Exit.isFailure(interruptedExit) && Cause.hasInterruptsOnly(interruptedExit.cause)).toBe(true)
        expect((yield* baseFs.readDirectory(interruptPath)).toSorted()).toEqual([
          'failure.json',
          'input.json',
          'passes.ndjson.gz',
          'source-receipt.json',
        ])
        expect((yield* decodeFailureFile(interruptPath)).completion).toBe('INCOMPLETE')

        // Existing output directory fails exclusive mkdir without running replay or writing failure.json.
        const existingPath = path.join(root, 'existing')
        yield* baseFs.makeDirectory(existingPath, { mode: 0o700 })
        yield* baseFs.writeFileString(path.join(existingPath, 'keep.txt'), 'untouched\n')
        let ran = false
        const existingExit = yield* executeBacktestOutcome(
          { ...outcomeIdentity, outputPath: existingPath, executablePath },
          () =>
            Effect.sync(() => {
              ran = true
              return makeV13Report(0)
            }),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(existingExit)).toBe(true)
        expect(ran).toBe(false)
        expect((yield* baseFs.readDirectory(existingPath)).toSorted()).toEqual(['keep.txt'])
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

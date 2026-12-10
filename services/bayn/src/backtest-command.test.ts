import { validateReplayDatabaseTargets } from './intraday-replay/database-targets'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { canonicalHashV1Result, sha256 } from './hash'
import { nativeReplayPolicyIdentity } from './intraday-replay/native-policy'
import { JevResearchPolicy } from './jev/acceptance'
import { JevClient } from './jev/client'
import { jevModel } from './jev/contract'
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

    const help = await runNode(['--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain('Usage: bayn-backtest')

    const instructions = await runNode(['--instructions'])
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

    // Valid v13 INCUMBENT_JEV JEV_V44 control passes prepareBacktest and proceeds to DB config.
    const validRun = await runWithInput('valid-v13-control', validInput)
    expect(validRun.exitCode).toBe(1)
    expect(validRun.output).toContain('BAYN_BACKTEST_POSTGRES_URL')

    // Out-of-session rule date is rejected by prepareBacktest before reading DB config.
    const outsideSession = await runWithInput('outside-session', {
      ...validInput,
      entrySizingControl: {
        ...validControl,
        sessions: [{ sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
      },
    })
    expect(outsideSession.exitCode).toBe(1)
    expect(outsideSession.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(outsideSession.output).toContain('Replay entry sizing control requires an unregistered Jev replay')

    // Non-conservative scalePpm (1_000_000) is rejected during schema validation before DB config.
    const nonConservative = await runWithInput('non-conservative', {
      ...validInput,
      entrySizingControl: {
        ...validControl,
        sessions: [{ sessionDate: '2026-09-04', effectiveFromLocalTime: '12:00:00.000', scalePpm: 1_000_000 }],
      },
    })
    expect(nonConservative.exitCode).toBe(1)
    expect(nonConservative.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')

    // Non-Jev Momentum policy with entrySizingControl is rejected before DB config.
    const momentum = Result.getOrThrow(nativeReplayPolicyIdentity(JevResearchPolicy.Momentum, sharedProtocol))
    const momentumRun = await runWithInput('momentum-control', {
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
    })
    expect(momentumRun.exitCode).toBe(1)
    expect(momentumRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')

    // Valid v13 Candidate JEV_V44 frozen freshAnchorControl passes prepareBacktest and proceeds to DB config.
    const validFreshControl = {
      schemaVersion: replayFreshAnchorControlSchemaVersion,
      definitionSha256: frozenFreshAnchorDefinitionSha256,
      timeZone: frozenFreshAnchorTimeZone,
      effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
      sessions: ['2026-09-04'],
    }
    const { entrySizingControl: _removedSizing, ...baseWithoutSizing } = validInput
    const validFreshRun = await runWithInput('valid-v13-fresh-anchor', {
      ...baseWithoutSizing,
      policy: JevResearchPolicy.Candidate,
      freshAnchorControl: validFreshControl,
    })
    expect(validFreshRun.exitCode).toBe(1)
    expect(validFreshRun.output).toContain('BAYN_BACKTEST_POSTGRES_URL')

    // Incumbent with freshAnchorControl, mixed sizing+fresh controls, and tampered definitionSha256 fail before DB config.
    const incumbentFreshRun = await runWithInput('incumbent-fresh-anchor', {
      ...baseWithoutSizing,
      policy: JevResearchPolicy.Incumbent,
      freshAnchorControl: validFreshControl,
    })
    expect(incumbentFreshRun.exitCode).toBe(1)
    expect(incumbentFreshRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(incumbentFreshRun.output).toContain(
      'Replay fresh-anchor control requires an unregistered Candidate Jev replay',
    )

    const mixedControlsRun = await runWithInput('mixed-controls', {
      ...validInput,
      policy: JevResearchPolicy.Candidate,
      freshAnchorControl: validFreshControl,
    })
    expect(mixedControlsRun.exitCode).toBe(1)
    expect(mixedControlsRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')

    const tamperedHashRun = await runWithInput('tampered-fresh-hash', {
      ...baseWithoutSizing,
      policy: JevResearchPolicy.Candidate,
      freshAnchorControl: { ...validFreshControl, definitionSha256: '0'.repeat(64) },
    })
    expect(tamperedHashRun.exitCode).toBe(1)
    expect(tamperedHashRun.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)

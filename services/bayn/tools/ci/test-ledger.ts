import { fileURLToPath } from 'node:url'

const durableBroker = 'src/intraday-replay/durable-broker.integration.test.ts'
const runtimeFirst = 'src/intraday-replay/runtime.integration.test.ts'
const runtimeSecond = 'src/intraday-replay/runtime-part-2.integration.test.ts'
const inferencePublicFiles = [
  'src/db/native-equity-short.integration.test.ts',
  'src/intraday-replay/restart.integration.test.ts',
] as const
const inferenceClonedFile = 'src/db/entry-inference-postgres.integration.test.ts'
const inferenceIsolatedFiles = [
  'src/inference-expense-postgres.integration.test.ts',
  'src/research-inference/store.integration.test.ts',
  'src/accounting/equity-short-tigerbeetle.integration.test.ts',
  'src/inference-expense-tigerbeetle.integration.test.ts',
] as const

export const ledgerGroups = {
  runtime: [durableBroker, runtimeFirst, runtimeSecond],
  backtest: ['src/intraday-replay/backtest.integration.test.ts'],
  'latency-non-trading': [
    'src/intraday-replay/latency-cli-jev.integration.test.ts',
    'src/intraday-replay/latency-cli-ablation.integration.test.ts',
    'src/intraday-replay/latency-cli-momentum.integration.test.ts',
  ],
  'latency-momentum-trading': ['src/intraday-replay/latency-cli-momentum-trading.integration.test.ts'],
  'frozen-control': [],
  inference: [...inferencePublicFiles, inferenceClonedFile, ...inferenceIsolatedFiles],
} as const satisfies Record<string, readonly string[]>

export type LedgerGroupName = keyof typeof ledgerGroups

export const compositeLedgerGroups = {
  'latency-non-trading-and-inference': ['inference', 'latency-non-trading'],
} as const satisfies Record<string, readonly LedgerGroupName[]>

export type CompositeLedgerGroupName = keyof typeof compositeLedgerGroups
export type SelectedLedgerGroupName = LedgerGroupName | CompositeLedgerGroupName

export const inferenceExecutionWaves = {
  serialPublic: inferencePublicFiles,
  concurrentTracks: [[inferenceClonedFile], inferenceIsolatedFiles] as const,
} as const

export const executeInferenceGroup = async (
  runSequence: (files: readonly string[]) => Promise<number>,
): Promise<number> => {
  // Run public-schema migration suites first so shared role creation completes before parallel tracks.
  const serialResult = await runSequence(inferenceExecutionWaves.serialPublic)
  if (serialResult !== 0) return serialResult
  const [clonedResult, isolatedResult] = await Promise.all([
    runSequence(inferenceExecutionWaves.concurrentTracks[0]),
    runSequence(inferenceExecutionWaves.concurrentTracks[1]),
  ])
  return clonedResult || isolatedResult
}

export const executeCompositeLatencyInferenceGroup = async (options: {
  readonly runInference: () => Promise<number>
  readonly runLatencyNonTrading: () => Promise<number>
}): Promise<number> => {
  const inferenceResult = await options.runInference()
  if (inferenceResult !== 0) return inferenceResult
  return options.runLatencyNonTrading()
}

const main = async () => {
  const [group = 'all', ...extra] = process.argv.slice(2)
  const primaryPostgres = process.env['BAYN_TEST_POSTGRES_URL']?.trim()
  const primaryTigerBeetle = process.env['BAYN_TEST_TIGERBEETLE_ADDRESS']?.trim()
  const secondPostgres = process.env['BAYN_TEST_SECOND_POSTGRES_URL']?.trim()
  const secondTigerBeetle = process.env['BAYN_TEST_SECOND_TIGERBEETLE_ADDRESS']?.trim()
  const validGroups = [...Object.keys(ledgerGroups), ...Object.keys(compositeLedgerGroups)]
  if (
    extra.length > 0 ||
    primaryPostgres === undefined ||
    primaryPostgres === '' ||
    primaryTigerBeetle === undefined ||
    primaryTigerBeetle === '' ||
    (group !== 'all' && !Object.hasOwn(ledgerGroups, group) && !Object.hasOwn(compositeLedgerGroups, group))
  )
    throw Error(`Use isolated PostgreSQL and TigerBeetle: bun tools/ci/test-ledger.ts [all|${validGroups.join('|')}]`)

  const directory = fileURLToPath(new URL('../..', import.meta.url))
  const run = (args: readonly string[], env = process.env) =>
    Bun.spawn([process.execPath, ...args], {
      cwd: directory,
      env,
      stdout: 'inherit',
      stderr: 'inherit',
    }).exited

  const runFiles = async (files: readonly string[], env = process.env) => {
    for (const file of files) {
      // Tests within one worker own the same disposable schema and must run sequentially.
      const result = await run(['test', '--no-orphans', file], env)
      if (result !== 0) return result
    }
    return 0
  }
  const postgresPort = (url: string) => new URL(url).port || '5432'
  const requireSecondPair = () => {
    if (
      secondPostgres === undefined ||
      secondPostgres === '' ||
      secondTigerBeetle === undefined ||
      secondTigerBeetle === '' ||
      postgresPort(secondPostgres) === postgresPort(primaryPostgres) ||
      new URL(`tcp://${secondTigerBeetle}`).port === new URL(`tcp://${primaryTigerBeetle}`).port
    )
      throw new Error('Isolated second execution requires two distinct PostgreSQL and TigerBeetle servers')
    return {
      ...process.env,
      BAYN_TEST_POSTGRES_URL: secondPostgres,
      BAYN_TEST_TIGERBEETLE_ADDRESS: secondTigerBeetle,
    }
  }

  if (group === 'latency-non-trading-and-inference') {
    const secondEnv = requireSecondPair()
    const result = await executeCompositeLatencyInferenceGroup({
      runInference: () => executeInferenceGroup((trackFiles) => runFiles(trackFiles)),
      runLatencyNonTrading: () => runFiles(ledgerGroups['latency-non-trading'], secondEnv),
    })
    if (result !== 0) process.exit(result)
    return
  }

  for (const [name, files] of Object.entries(ledgerGroups)) {
    if (group !== 'all' && group !== name) continue
    if (name === 'runtime' && (secondPostgres !== undefined || secondTigerBeetle !== undefined)) {
      const secondEnv = requireSecondPair()
      const [first, second] = await Promise.all([
        runFiles([durableBroker, runtimeFirst]),
        runFiles([runtimeSecond], secondEnv),
      ])
      if (first !== 0 || second !== 0) process.exit(first || second)
      continue
    }
    if (name === 'inference') {
      const result = await executeInferenceGroup((trackFiles) => runFiles(trackFiles))
      if (result !== 0) process.exit(result)
      continue
    }
    const result = await runFiles(files)
    if (result !== 0) process.exit(result)
    if (name === 'frozen-control') {
      const frozenResult = await run(['tools/control/test-frozen-control.ts'])
      if (frozenResult !== 0) process.exit(frozenResult)
    }
  }
}

if (import.meta.main) {
  await main()
}

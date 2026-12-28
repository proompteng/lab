import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createMigratedPostgresTemplate,
  dropPostgresDatabase,
  localPostgresTestUrl,
  removePostgresTestDatabases,
} from '@/tools/ci/postgres-test-databases'
import timings from '@/tools/ci/ci-postgres-timings.json'

export const postgresIntegrationFiles: readonly string[] = [
  'tools/ontology/auto-ontology-postgres.integration.test.ts',
  'tools/jev/receipt-observability-export.integration.test.ts',
  'tools/operations/postclose-controller-evidence/postgres.integration.test.ts',
  'tools/reports/live-profitability/overnight.integration.test.ts',
  'src/db/audit-reader-grants.integration.test.ts',
  'src/db/research-writer-role.integration.test.ts',
  'src/db/visual-non-dispatch-migration.integration.test.ts',
  'src/db/equity-short-accounting.integration.test.ts',
  'src/db/candidate-cutover-diagnostics.integration.test.ts',
  'src/db/candidate-observation-window.integration.test.ts',
  'src/db/current-authority-migration.integration.test.ts',
  'src/db/effective-entry-observe-cutover.integration.test.ts',
  'src/db/remove-unused-schema.integration.test.ts',
  'src/db/current-jev-cycle-migration.integration.test.ts',
  'src/db/explicit-limit-migration.integration.test.ts',
  'src/db/explicit-limit-decision-migration.integration.test.ts',
  'src/db/risk-valuation-query.integration.test.ts',
  'src/db/continuous-cash-spot.integration.test.ts',
  'src/db/available-history-migration.integration.test.ts',
  'src/db/jev-management-migration.integration.test.ts',
  'src/db/jev-trade-plan-migration.integration.test.ts',
  'src/db/jev-entry-limits-migration.integration.test.ts',
  'src/execution/writer-fence.integration.test.ts',
  'src/execution/dispatch-latency.integration.test.ts',
  'src/execution/mutations/expired-entry-cancellation.integration.test.ts',
  'src/db/postgres-backend-tracing.integration.test.ts',
  'src/db/snapshot-rows.integration.test.ts',
  'src/db/broker-observations.integration.test.ts',
  'src/db/broker-protection-binding.integration.test.ts',
  'src/cycle/store/observability.integration.test.ts',
  'src/db/execution-store.integration.test.ts',
  'src/db/execution-store/configured-account.integration.test.ts',
  'src/db/execution-controller-status-postgres.integration.test.ts',
  'src/cycle/store/integration.test.ts',
  'src/execution/intents/blocked-cycle-postgres.integration.test.ts',
  'src/forward-performance/postgres/read.integration.test.ts',
  'src/forward-performance/postgres/alpha-decisions.integration.test.ts',
  'src/forward-performance/postgres/cycles.integration.test.ts',
  'src/forward-performance/postgres/first-cycle-queries.integration.test.ts',
  'src/forward-performance/postgres/inference-expense-sessions.integration.test.ts',
  'src/forward-performance/postgres/cash-reporting.integration.test.ts',
  'src/forward-performance/postgres/strategy.integration.test.ts',
  'src/db/forward-performance-receipt.integration.test.ts',
  'src/db/streaming-snapshot.integration.test.ts',
  'src/db/native-arrival-postgres.integration.test.ts',
  'src/market-data/streaming/worker-native-arrival-capture.integration.test.ts',
  'src/native-arrival-export-command.integration.test.ts',
  'src/db/jev-evaluation-postgres.integration.test.ts',
  'src/db/jev-evaluation-cohort-postgres.integration.test.ts',
  'src/db/jev-batch-admission-postgres.integration.test.ts',
  'src/db/jev-batch-dispatch-postgres.integration.test.ts',
  'src/db/jev-batch-evidence-postgres.integration.test.ts',
  'src/db/jev-batch-expiry-paging-postgres.integration.test.ts',
  'src/db/jev-batch-expiry-postgres.integration.test.ts',
  'src/db/jev-batch-finalization-postgres.integration.test.ts',
  'src/db/jev-batch-postgres.integration.test.ts',
  'src/db/jev-batch-worker-postgres.integration.test.ts',
  'src/db/retired-jev-batch-migration.integration.test.ts',
  'src/db/jev-study-export.integration.test.ts',
  'src/db/jev-native-entry-receipts-postgres.integration.test.ts',
  'src/db/jev-native-entry-replay-postgres.integration.test.ts',
  'src/db/jev-native-exit-deadline-postgres.integration.test.ts',
  'src/db/jev-native-exit-recovery-postgres.integration.test.ts',
  'src/db/jev-native-position-postgres.integration.test.ts',
  'src/db/drop-unused-v48-and-legacy-tables.integration.test.ts',
  'src/db/drop-archived-legacy-tables.integration.test.ts',
  'src/db/jev-position-protection-evidence.integration.test.ts',
  'src/intraday-replay/clock.integration.test.ts',
  'src/intraday-replay/fresh-anchor-witness.integration.test.ts',
  'src/intraday-replay/opening-peak.integration.test.ts',
  'src/inference-costs-postgres.integration.test.ts',
  'src/inference-expense-runtime.integration.test.ts',
  'src/inference-expense-listener.integration.test.ts',
  'src/postgres-monitoring.integration.test.ts',
  'src/cycle/store/entry-allocation-query.integration.test.ts',
  'src/system-assessment/postgres.integration.test.ts',
  'src/system-assessment/alpha-observation-witness.integration.test.ts',
  'src/system-assessment/alpha-baseline-witness.integration.test.ts',
  'src/system-assessment/operational-source-cut.integration.test.ts',
  'src/db/risk-clock-rejection.integration.test.ts',
]

export const shadowDecisionsFile = 'src/shadow-decision.test.ts'
export const shadowDecisionsPattern = 'migrated cycle guard|PostgreSQL entry binding and nested'

// These suites inspect or create fixed cluster-wide roles (bayn_audit_ro, bayn_research_writer,
// bayn_app_fixture) without duplicate-role exception guards. Running them outside the concurrent
// worker pool prevents pg_authid_rolname_index lock collisions with concurrent migration 0234
// (bayn_research_writer).
export const clusterExclusiveFiles: ReadonlySet<string> = new Set([
  'src/db/audit-reader-grants.integration.test.ts',
  'src/db/research-writer-role.integration.test.ts',
])

export const maxShardWorkers = 2

export type ParsedShard = {
  readonly shard: string
  readonly index: number
  readonly count: number
}

export type PlannedShard = {
  readonly files: readonly string[]
  readonly milliseconds: number
}

export type PostgresTestTask = {
  readonly file: string
  readonly kind: 'main' | 'shadow'
  readonly estimatedMs: number
  readonly extraArgs: readonly string[]
}

export type ShardTaskPlan = {
  readonly exclusive: readonly PostgresTestTask[]
  readonly concurrent: readonly PostgresTestTask[]
}

export type TaskExecutionResult = {
  readonly task: PostgresTestTask
  readonly exitCode: number
  readonly elapsedMs: number
  readonly recordedTimings: Readonly<Record<string, number>>
}

export const parseShardArg = (
  argv: readonly string[],
  fileCount: number = postgresIntegrationFiles.length,
): ParsedShard | undefined => {
  const [shard = '1/1', ...extra] = argv
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard)
  if (match === null || extra.length > 0) return undefined
  const index = Number(match[1]) - 1
  const count = Number(match[2])
  if (index >= count || count > fileCount) return undefined
  return { shard, index, count }
}

export const resolveWorkerCount = (
  parallelism: number = availableParallelism(),
  cap: number = maxShardWorkers,
): number => {
  const normalizedParallelism = Number.isFinite(parallelism) ? Math.trunc(parallelism) : 1
  const normalizedCap = Number.isFinite(cap) ? Math.trunc(cap) : 1
  return Math.max(1, Math.min(normalizedCap, normalizedParallelism))
}

const makeDurationLookup = (timingFiles: Readonly<Record<string, number>>) => {
  const byFile = new Map(Object.entries(timingFiles))
  const measured = [...byFile.values()].sort((left, right) => left - right)
  const median = measured[Math.floor(measured.length / 2)] ?? 1
  return (file: string) => byFile.get(file) ?? median
}

export const planShards = (
  fileList: readonly string[],
  count: number,
  timingFiles: Readonly<Record<string, number>> = timings.files,
): readonly PlannedShard[] => {
  const duration = makeDurationLookup(timingFiles)
  const shards = Array.from({ length: count }, (_, shardIndex) => ({
    files: new Array<string>(),
    milliseconds: shardIndex === 0 ? duration(shadowDecisionsFile) : 0,
  }))

  // Each worker builds the same plan from the checked-out snapshot and file list.
  for (const file of fileList.toSorted().sort((left, right) => duration(right) - duration(left))) {
    // Fill empty shards first so a request for one shard per file still runs each file.
    const empty = shards.filter((candidate) => candidate.files.length === 0)
    const lightest = (empty.length === 0 ? shards : empty).reduce((best, candidate) =>
      candidate.milliseconds < best.milliseconds ? candidate : best,
    )
    lightest.files.push(file)
    lightest.milliseconds += duration(file)
  }

  return shards
}

export const buildShardTasks = (
  shardFiles: readonly string[],
  shardIndex: number,
  timingFiles: Readonly<Record<string, number>> = timings.files,
): ShardTaskPlan => {
  const duration = makeDurationLookup(timingFiles)
  const exclusive: PostgresTestTask[] = []
  const concurrent: PostgresTestTask[] = []

  for (const file of shardFiles) {
    const task: PostgresTestTask = {
      file,
      kind: 'main',
      estimatedMs: duration(file),
      extraArgs: [],
    }
    if (clusterExclusiveFiles.has(file)) exclusive.push(task)
    else concurrent.push(task)
  }

  if (shardIndex === 0) {
    concurrent.push({
      file: shadowDecisionsFile,
      kind: 'shadow',
      estimatedMs: duration(shadowDecisionsFile),
      extraArgs: ['--test-name-pattern', shadowDecisionsPattern],
    })
  }

  const byLongestFirst = (left: PostgresTestTask, right: PostgresTestTask) =>
    right.estimatedMs - left.estimatedMs || left.file.localeCompare(right.file)

  exclusive.sort(byLongestFirst)
  concurrent.sort(byLongestFirst)
  return { exclusive, concurrent }
}

export const readBunTimingsFile = (path: string): Readonly<Record<string, number>> => {
  if (!existsSync(path)) return {}
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !('files' in parsed)) return {}
  const rawFiles = parsed.files
  if (typeof rawFiles !== 'object' || rawFiles === null) return {}
  const recorded: Record<string, number> = {}
  for (const [file, value] of Object.entries(rawFiles)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      recorded[file] = value
    }
  }
  return recorded
}

export const mergeRecordedTimings = (
  results: readonly TaskExecutionResult[],
): {
  readonly main: Readonly<Record<string, number>>
  readonly shadow: Readonly<Record<string, number>>
} => {
  const mainEntries: Array<readonly [string, number]> = []
  const shadowEntries: Array<readonly [string, number]> = []

  for (const result of results) {
    const target = result.task.kind === 'shadow' ? shadowEntries : mainEntries
    for (const [file, ms] of Object.entries(result.recordedTimings)) {
      target.push([file, ms])
    }
  }

  mainEntries.sort(([left], [right]) => left.localeCompare(right))
  shadowEntries.sort(([left], [right]) => left.localeCompare(right))

  return {
    main: Object.fromEntries(mainEntries),
    shadow: Object.fromEntries(shadowEntries),
  }
}

export const formatTimingsSnapshot = (files: Readonly<Record<string, number>>): string =>
  `${JSON.stringify({ version: 1, files }, null, 2)}\n`

export type RunTaskPlanHooks = {
  readonly beforeConcurrent?: () => Promise<void>
  readonly afterConcurrent?: () => Promise<void>
}

export const runTaskPlan = async (
  plan: ShardTaskPlan,
  workers: number,
  executeTask: (task: PostgresTestTask, workerId: number) => Promise<TaskExecutionResult>,
  hooks?: RunTaskPlanHooks,
): Promise<{
  readonly results: readonly TaskExecutionResult[]
  readonly exitCode: number
  readonly errors: readonly unknown[]
}> => {
  const results: TaskExecutionResult[] = []
  const errors: unknown[] = []

  for (const task of plan.exclusive) {
    try {
      results.push(await executeTask(task, 0))
    } catch (error: unknown) {
      errors.push(error)
    }
  }

  if (plan.concurrent.length > 0) {
    let prepared = false
    try {
      await hooks?.beforeConcurrent?.()
      prepared = true
    } catch (error: unknown) {
      errors.push(error)
    }

    if (prepared) {
      try {
        const concurrency = Math.min(Math.max(1, Math.trunc(workers)), plan.concurrent.length)
        let cursor = 0
        const workerRuns = Array.from({ length: concurrency }, async (_, offset) => {
          const workerId = offset + 1
          while (true) {
            const nextIndex = cursor
            cursor += 1
            const task = plan.concurrent[nextIndex]
            if (task === undefined) break
            try {
              results.push(await executeTask(task, workerId))
            } catch (error: unknown) {
              errors.push(error)
            }
          }
        })

        await Promise.allSettled(workerRuns)
      } finally {
        try {
          await hooks?.afterConcurrent?.()
        } catch (error: unknown) {
          errors.push(error)
        }
      }
    }
  }

  const failed = results.find((result) => result.exitCode !== 0)
  const exitCode = failed !== undefined ? failed.exitCode : errors.length > 0 ? 1 : 0
  return { results, exitCode, errors }
}

export const buildBunTestArgs = (
  task: PostgresTestTask,
  reportPath: string,
  timingFilePath: string | undefined,
): readonly string[] => [
  process.execPath,
  'test',
  '--no-orphans',
  '--isolate',
  '--randomize',
  '--timeout=15000',
  '--preload=./tools/ci/postgres-file-preload.ts',
  '--reporter=junit',
  `--reporter-outfile=${reportPath}`,
  ...(timingFilePath !== undefined ? [`--timings=${timingFilePath}`, '--update-timings'] : []),
  ...task.extraArgs,
  `./${task.file}`,
]

const executePostgresTask = async (
  task: PostgresTestTask,
  workerId: number,
  options: {
    readonly cwd: string
    readonly shardLabel: string
    readonly testUrl: URL
    readonly recordTimings: boolean
    readonly migratedTemplate: string | undefined
  },
): Promise<TaskExecutionResult> => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-postgres-results-'))
  const prefix = `bayn_file_${crypto.randomUUID().replaceAll('-', '')}_`
  const report = join(directory, 'results.xml')
  const timingFile = options.recordTimings ? join(directory, 'timings.json') : undefined
  const label = workerId === 0 ? `${options.shardLabel} serial` : `${options.shardLabel} w${workerId}`
  const startedAt = performance.now()

  console.log(`[postgres ${label}] start ${task.file}`)

  let exitCode = 1
  let recordedTimings: Readonly<Record<string, number>> = {}
  let stdout = ''
  let stderr = ''
  let verifyStdout = ''
  let verifyStderr = ''

  try {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, BAYN_TEST_POSTGRES_FILE_PREFIX: prefix }
    if (workerId > 0 && options.migratedTemplate !== undefined) {
      childEnv['BAYN_TEST_POSTGRES_MIGRATED_TEMPLATE'] = options.migratedTemplate
    } else {
      delete childEnv['BAYN_TEST_POSTGRES_MIGRATED_TEMPLATE']
    }
    const child = Bun.spawn([...buildBunTestArgs(task, report, timingFile)], {
      cwd: options.cwd,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [childStdout, childStderr, childExitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    stdout = childStdout
    stderr = childStderr
    exitCode = child.signalCode !== null ? 1 : childExitCode

    if (exitCode === 0) {
      const verifier = Bun.spawn(['python3', 'scripts/verify-integration-results.py', report, task.file], {
        cwd: options.cwd,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [vOut, vErr, vCode] = await Promise.all([
        new Response(verifier.stdout).text(),
        new Response(verifier.stderr).text(),
        verifier.exited,
      ])
      verifyStdout = vOut
      verifyStderr = vErr
      exitCode = verifier.signalCode !== null ? 1 : vCode
    }

    if (exitCode === 0 && timingFile !== undefined) {
      recordedTimings = readBunTimingsFile(timingFile)
    }
  } finally {
    const elapsedMs = Math.round(performance.now() - startedAt)
    const status = exitCode === 0 ? 'pass' : `fail(exit=${exitCode})`
    console.log(`[postgres ${label}] ${status} ${task.file} (${elapsedMs}ms)`)
    if (stdout !== '') process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`)
    if (stderr !== '') process.stderr.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`)
    if (verifyStdout !== '') process.stdout.write(verifyStdout.endsWith('\n') ? verifyStdout : `${verifyStdout}\n`)
    if (verifyStderr !== '') process.stderr.write(verifyStderr.endsWith('\n') ? verifyStderr : `${verifyStderr}\n`)

    try {
      rmSync(directory, { recursive: true, force: true })
    } finally {
      // Bun cannot run a file's teardown if module loading failed.
      await removePostgresTestDatabases(options.testUrl, prefix)
    }
  }

  return {
    task,
    exitCode,
    elapsedMs: Math.round(performance.now() - startedAt),
    recordedTimings,
  }
}

const main = async () => {
  const parsed = parseShardArg(process.argv.slice(2))
  if (parsed === undefined || process.env['BAYN_TEST_POSTGRES_URL'] === undefined) {
    throw new Error(
      'Usage: BAYN_TEST_POSTGRES_URL=<isolated local _test database> bun tools/ci/test-postgres.ts [index/count]',
    )
  }

  const shards = planShards(postgresIntegrationFiles, parsed.count, timings.files)
  const assigned = shards[parsed.index]
  if (assigned === undefined || assigned.files.length === 0) {
    throw new Error(`PostgreSQL shard ${parsed.shard} has no files`)
  }

  const timingsPath = process.env['BAYN_CI_POSTGRES_TIMINGS_PATH'] ?? ''
  const recordTimings = timingsPath !== ''
  const testUrl = localPostgresTestUrl(process.env['BAYN_TEST_POSTGRES_URL'])
  const cwd = fileURLToPath(new URL('../..', import.meta.url))
  const plan = buildShardTasks(assigned.files, parsed.index, timings.files)
  const workers = resolveWorkerCount()

  console.log(
    `PostgreSQL shard ${parsed.shard}: ${assigned.files.length}/${postgresIntegrationFiles.length} files, estimated ${assigned.milliseconds}ms (${plan.exclusive.length} serial, ${plan.concurrent.length} concurrent x ${workers} workers)`,
  )

  let shardTemplate: string | undefined
  const outcome = await runTaskPlan(
    plan,
    workers,
    (task, workerId) =>
      executePostgresTask(task, workerId, {
        cwd,
        shardLabel: parsed.shard,
        testUrl,
        recordTimings,
        migratedTemplate: shardTemplate,
      }),
    {
      beforeConcurrent: async () => {
        const startedAt = performance.now()
        shardTemplate = await createMigratedPostgresTemplate(testUrl)
        console.log(
          `[postgres ${parsed.shard}] ready migrated template ${shardTemplate} (${Math.round(performance.now() - startedAt)}ms)`,
        )
      },
      afterConcurrent: async () => {
        if (shardTemplate !== undefined) {
          const toDrop = shardTemplate
          shardTemplate = undefined
          await dropPostgresDatabase(testUrl, toDrop)
        }
      },
    },
  )

  if (recordTimings) {
    const merged = mergeRecordedTimings(outcome.results)
    if (Object.keys(merged.main).length > 0) {
      writeFileSync(timingsPath, formatTimingsSnapshot(merged.main), 'utf8')
    }
    if (Object.keys(merged.shadow).length > 0) {
      writeFileSync(`${timingsPath}.shadow.json`, formatTimingsSnapshot(merged.shadow), 'utf8')
    }
  }

  for (const error of outcome.errors) {
    console.error(error)
  }
  if (outcome.exitCode !== 0) process.exit(outcome.exitCode)
}

if (import.meta.main) {
  await main()
}

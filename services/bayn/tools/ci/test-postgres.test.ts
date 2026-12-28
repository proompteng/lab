import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import timings from '@/tools/ci/ci-postgres-timings.json'
import {
  buildBunTestArgs,
  buildShardTasks,
  clusterExclusiveFiles,
  formatTimingsSnapshot,
  mergeRecordedTimings,
  parseShardArg,
  planShards,
  postgresIntegrationFiles,
  readBunTimingsFile,
  resolveWorkerCount,
  runTaskPlan,
  shadowDecisionsFile,
  shadowDecisionsPattern,
  type PostgresTestTask,
  type TaskExecutionResult,
} from '@/tools/ci/test-postgres'

describe('PostgreSQL CI shard planner and worker scheduler', () => {
  test('parseShardArg validates shard bounds and defaults to 1/1', () => {
    expect(parseShardArg([], 77)).toEqual({ shard: '1/1', index: 0, count: 1 })
    expect(parseShardArg(['1/4'], 77)).toEqual({ shard: '1/4', index: 0, count: 4 })
    expect(parseShardArg(['4/4'], 77)).toEqual({ shard: '4/4', index: 3, count: 4 })
    expect(parseShardArg(['0/4'], 77)).toBeUndefined()
    expect(parseShardArg(['5/4'], 77)).toBeUndefined()
    expect(parseShardArg(['1/78'], 77)).toBeUndefined()
    expect(parseShardArg(['1/4', 'extra'], 77)).toBeUndefined()
    expect(parseShardArg(['bad'], 77)).toBeUndefined()
  })

  test('resolveWorkerCount caps concurrent workers at 2 and degrades cleanly to 1', () => {
    expect(resolveWorkerCount(4)).toBe(2)
    expect(resolveWorkerCount(16)).toBe(2)
    expect(resolveWorkerCount(2)).toBe(2)
    expect(resolveWorkerCount(1)).toBe(1)
    expect(resolveWorkerCount(0)).toBe(1)
    expect(resolveWorkerCount(Number.NaN)).toBe(1)
  })

  test('planShards covers every configured integration file exactly once and accounts for shadow decisions', () => {
    const shards = planShards(postgresIntegrationFiles, 4, timings.files)
    expect(shards).toHaveLength(4)
    const flattened = shards.flatMap((shard) => shard.files)
    expect(flattened).toHaveLength(postgresIntegrationFiles.length)
    expect(new Set(flattened)).toEqual(new Set(postgresIntegrationFiles))
    for (const shard of shards) {
      expect(shard.files.length).toBeGreaterThan(0)
      expect(shard.milliseconds).toBeGreaterThan(0)
    }

    // Future unmeasured files (such as a v48 test added before a timings refresh) fall back to median.
    const withNewFile = [...postgresIntegrationFiles, 'src/db/v48-future-migration.integration.test.ts']
    const expanded = planShards(withNewFile, 4, timings.files)
    expect(expanded.flatMap((shard) => shard.files)).toContain('src/db/v48-future-migration.integration.test.ts')

    // One shard per file fills every shard instead of leaving an empty shard.
    const singleFileShards = planShards(['a.test.ts', 'b.test.ts', 'c.test.ts'], 3, {
      'a.test.ts': 1000,
      'b.test.ts': 100,
      'c.test.ts': 100,
      [shadowDecisionsFile]: 5000,
    })
    expect(singleFileShards.map((shard) => shard.files.length)).toEqual([1, 1, 1])
  })

  test('buildShardTasks serializes cluster-wide role suites and orders concurrent tasks longest-first', () => {
    const sampleFiles = [
      'src/db/audit-reader-grants.integration.test.ts',
      'src/db/research-writer-role.integration.test.ts',
      'src/system-assessment/postgres.integration.test.ts',
      'src/db/broker-observations.integration.test.ts',
    ]
    const shardOne = buildShardTasks(sampleFiles, 0, {
      'src/db/audit-reader-grants.integration.test.ts': 2500,
      'src/db/research-writer-role.integration.test.ts': 4200,
      'src/system-assessment/postgres.integration.test.ts': 95000,
      'src/db/broker-observations.integration.test.ts': 33000,
      [shadowDecisionsFile]: 10000,
    })

    expect(shardOne.exclusive.map((task) => task.file)).toEqual([
      'src/db/research-writer-role.integration.test.ts',
      'src/db/audit-reader-grants.integration.test.ts',
    ])
    for (const task of shardOne.concurrent) {
      expect(clusterExclusiveFiles.has(task.file)).toBe(false)
    }
    expect(shardOne.concurrent.map((task) => task.file)).toEqual([
      'src/system-assessment/postgres.integration.test.ts',
      'src/db/broker-observations.integration.test.ts',
      shadowDecisionsFile,
    ])
    const shadowTask = shardOne.concurrent.find((task) => task.kind === 'shadow')
    expect(shadowTask?.extraArgs).toEqual(['--test-name-pattern', shadowDecisionsPattern])

    const shardTwo = buildShardTasks(sampleFiles, 1, timings.files)
    expect(shardTwo.concurrent.some((task) => task.kind === 'shadow')).toBe(false)
  })

  test('buildBunTestArgs preserves per-file isolation, randomization, timeout, preload, and JUnit report flags', () => {
    const task: PostgresTestTask = {
      file: shadowDecisionsFile,
      kind: 'shadow',
      estimatedMs: 10000,
      extraArgs: ['--test-name-pattern', shadowDecisionsPattern],
    }
    const args = buildBunTestArgs(task, '/tmp/report.xml', '/tmp/timings.json')
    expect(args).toEqual([
      process.execPath,
      'test',
      '--no-orphans',
      '--isolate',
      '--randomize',
      '--timeout=15000',
      '--preload=./tools/ci/postgres-file-preload.ts',
      '--reporter=junit',
      '--reporter-outfile=/tmp/report.xml',
      '--timings=/tmp/timings.json',
      '--update-timings',
      '--test-name-pattern',
      shadowDecisionsPattern,
      `./${shadowDecisionsFile}`,
    ])
  })

  test('runTaskPlan finishes exclusive phase before concurrent workers start and dynamically steals work', async () => {
    const plan = buildShardTasks(
      [
        'src/db/audit-reader-grants.integration.test.ts',
        'slow.integration.test.ts',
        'fast-a.integration.test.ts',
        'fast-b.integration.test.ts',
        'fast-c.integration.test.ts',
      ],
      1,
      {
        'src/db/audit-reader-grants.integration.test.ts': 2000,
        'slow.integration.test.ts': 90000,
        'fast-a.integration.test.ts': 10000,
        'fast-b.integration.test.ts': 5000,
        'fast-c.integration.test.ts': 1000,
      },
    )

    let active = 0
    let maxActive = 0
    let exclusiveFinished = false
    let concurrentStartedBeforeExclusiveFinished = false
    const workerAssignments = new Map<string, number>()

    const delays: Readonly<Record<string, number>> = {
      'src/db/audit-reader-grants.integration.test.ts': 15,
      'slow.integration.test.ts': 60,
      'fast-a.integration.test.ts': 10,
      'fast-b.integration.test.ts': 10,
      'fast-c.integration.test.ts': 10,
    }

    const outcome = await runTaskPlan(plan, 2, async (task, workerId): Promise<TaskExecutionResult> => {
      if (workerId > 0 && !exclusiveFinished) concurrentStartedBeforeExclusiveFinished = true
      active += 1
      if (active > maxActive) maxActive = active
      workerAssignments.set(task.file, workerId)

      await Bun.sleep(delays[task.file] ?? 5)

      active -= 1
      if (workerId === 0) exclusiveFinished = true
      return {
        task,
        exitCode: 0,
        elapsedMs: delays[task.file] ?? 5,
        recordedTimings: { [task.file]: delays[task.file] ?? 5 },
      }
    })

    expect(outcome.exitCode).toBe(0)
    expect(outcome.errors).toEqual([])
    expect(concurrentStartedBeforeExclusiveFinished).toBe(false)
    expect(maxActive).toBe(2)
    expect(workerAssignments.get('src/db/audit-reader-grants.integration.test.ts')).toBe(0)
    // Dynamic queue: the worker running slow (60ms) stays on slow while the other worker steals all three fast files.
    const slowWorker = workerAssignments.get('slow.integration.test.ts')
    expect(slowWorker).toBeDefined()
    expect(workerAssignments.get('fast-a.integration.test.ts')).not.toBe(slowWorker)
    expect(workerAssignments.get('fast-b.integration.test.ts')).not.toBe(slowWorker)
    expect(workerAssignments.get('fast-c.integration.test.ts')).not.toBe(slowWorker)
  })

  test('runTaskPlan preserves failures and settles sibling workers on unexpected errors', async () => {
    const plan = buildShardTasks(['pass.test.ts', 'fail.test.ts', 'throw.test.ts'], 1, {
      'pass.test.ts': 3000,
      'fail.test.ts': 2000,
      'throw.test.ts': 1000,
    })

    const completed: string[] = []
    const outcome = await runTaskPlan(plan, 2, async (task): Promise<TaskExecutionResult> => {
      if (task.file === 'throw.test.ts') {
        throw new Error('simulated cleanup failure')
      }
      await Bun.sleep(task.file === 'pass.test.ts' ? 25 : 5)
      completed.push(task.file)
      return {
        task,
        exitCode: task.file === 'fail.test.ts' ? 2 : 0,
        elapsedMs: 10,
        recordedTimings: {},
      }
    })

    expect(outcome.exitCode).toBe(2)
    expect(outcome.errors).toHaveLength(1)
    expect(completed).toContain('pass.test.ts')
    expect(completed).toContain('fail.test.ts')
  })

  test('runTaskPlan handles shards containing only an exclusive task', async () => {
    const plan = buildShardTasks(['src/db/audit-reader-grants.integration.test.ts'], 1, timings.files)
    expect(plan.exclusive).toHaveLength(1)
    expect(plan.concurrent).toHaveLength(0)

    const ran: string[] = []
    let hookCalled = false
    const outcome = await runTaskPlan(
      plan,
      2,
      async (task, workerId): Promise<TaskExecutionResult> => {
        expect(workerId).toBe(0)
        ran.push(task.file)
        return {
          task,
          exitCode: 0,
          elapsedMs: 12,
          recordedTimings: { [task.file]: 12 },
        }
      },
      {
        beforeConcurrent: async () => {
          hookCalled = true
        },
        afterConcurrent: async () => {
          hookCalled = true
        },
      },
    )

    expect(outcome.exitCode).toBe(0)
    expect(outcome.errors).toEqual([])
    expect(hookCalled).toBe(false)
    expect(ran).toEqual(['src/db/audit-reader-grants.integration.test.ts'])
  })

  test('runTaskPlan orders exclusive phase before concurrent hooks and cleans up on error', async () => {
    const plan = buildShardTasks(
      ['src/db/audit-reader-grants.integration.test.ts', 'concurrent-a.test.ts', 'concurrent-b.test.ts'],
      1,
      {
        'src/db/audit-reader-grants.integration.test.ts': 1000,
        'concurrent-a.test.ts': 1000,
        'concurrent-b.test.ts': 1000,
      },
    )
    const events: string[] = []
    const outcome = await runTaskPlan(
      plan,
      2,
      async (task, workerId): Promise<TaskExecutionResult> => {
        events.push(`run:${workerId}:${task.file}`)
        if (task.file === 'concurrent-a.test.ts') throw new Error('boom')
        return { task, exitCode: 0, elapsedMs: 1, recordedTimings: {} }
      },
      {
        beforeConcurrent: async () => {
          events.push('hook:before')
        },
        afterConcurrent: async () => {
          events.push('hook:after')
        },
      },
    )
    expect(events[0]).toBe('run:0:src/db/audit-reader-grants.integration.test.ts')
    expect(events[1]).toBe('hook:before')
    expect(events.at(-1)).toBe('hook:after')
    expect(outcome.exitCode).toBe(1)
    expect(outcome.errors).toHaveLength(1)

    const skippedEvents: string[] = []
    const failedPrepare = await runTaskPlan(
      plan,
      2,
      async (task, workerId): Promise<TaskExecutionResult> => {
        skippedEvents.push(`run:${workerId}:${task.file}`)
        return { task, exitCode: 0, elapsedMs: 1, recordedTimings: {} }
      },
      {
        beforeConcurrent: async () => {
          skippedEvents.push('hook:before')
          throw new Error('template failed')
        },
        afterConcurrent: async () => {
          skippedEvents.push('hook:after')
        },
      },
    )
    expect(skippedEvents).toEqual(['run:0:src/db/audit-reader-grants.integration.test.ts', 'hook:before'])
    expect(failedPrepare.exitCode).toBe(1)
    expect(failedPrepare.errors).toHaveLength(1)
  })

  test('ci-postgres-timings.json has valid version 1 positive integer durations', () => {
    expect(timings.version).toBe(1)
    const entries = Object.entries(timings.files)
    expect(entries.length).toBeGreaterThan(0)
    for (const [file, ms] of entries) {
      expect(file.length).toBeGreaterThan(0)
      expect(Number.isInteger(ms) && ms > 0).toBe(true)
    }
  })

  test('readBunTimingsFile and mergeRecordedTimings produce sorted Bun timing snapshots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-timings-test-'))
    try {
      const mainFile = join(dir, 'main.json')
      writeFileSync(
        mainFile,
        JSON.stringify({
          version: 1,
          files: { 'b.test.ts': 250, 'a.test.ts': 100, invalid: -1 },
        }),
        'utf8',
      )
      expect(readBunTimingsFile(mainFile)).toEqual({ 'b.test.ts': 250, 'a.test.ts': 100 })
      expect(readBunTimingsFile(join(dir, 'missing.json'))).toEqual({})

      const merged = mergeRecordedTimings([
        {
          task: { file: 'b.test.ts', kind: 'main', estimatedMs: 250, extraArgs: [] },
          exitCode: 0,
          elapsedMs: 250,
          recordedTimings: { 'b.test.ts': 250 },
        },
        {
          task: { file: 'a.test.ts', kind: 'main', estimatedMs: 100, extraArgs: [] },
          exitCode: 0,
          elapsedMs: 100,
          recordedTimings: { 'a.test.ts': 100 },
        },
        {
          task: {
            file: shadowDecisionsFile,
            kind: 'shadow',
            estimatedMs: 5000,
            extraArgs: ['--test-name-pattern', shadowDecisionsPattern],
          },
          exitCode: 0,
          elapsedMs: 5000,
          recordedTimings: { [shadowDecisionsFile]: 5000 },
        },
      ])

      expect(Object.keys(merged.main)).toEqual(['a.test.ts', 'b.test.ts'])
      expect(merged.shadow).toEqual({ [shadowDecisionsFile]: 5000 })
      expect(JSON.parse(formatTimingsSnapshot(merged.main))).toEqual({
        version: 1,
        files: { 'a.test.ts': 100, 'b.test.ts': 250 },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

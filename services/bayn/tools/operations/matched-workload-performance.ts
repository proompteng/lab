import { mkdirSync, writeFileSync } from 'node:fs'
import { arch, cpus, loadavg, platform } from 'node:os'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted } from 'effect'

import {
  aggregateVerdict,
  buildAlternatingSchedule,
  compareMatchedArmSeries,
  LOCAL_WORKLOAD_LIMITATIONS,
  MATCHED_WORKLOAD_SCHEMA_VERSION,
  MATCHED_WORKLOAD_USAGE,
  parseMatchedWorkloadArgs,
  readGitRevision,
  SCENARIO_PROFILES,
  validateLocalTestPostgresUrl,
  type MatchedArmRunOutput,
  type MatchedScenarioComparison,
  type MatchedWorkloadArmRole,
  type MatchedWorkloadConfig,
  type MatchedWorkloadLoad,
  type MatchedWorkloadReport,
  type MatchedWorkloadScenario,
} from './matched-workload-core'

interface ClonedTemplate {
  readonly clone: () => Promise<{ readonly url: string; readonly dispose: () => Promise<void> }>
  readonly dispose: () => Promise<void>
}

const ARM_JSON_MARKER = 'MATCHED_WORKLOAD_ARM_JSON:'

const createTemplateDatabase = async (
  testUrl: string,
  initialize: (templateUrl: string) => Promise<void>,
): Promise<ClonedTemplate> => {
  const url = validateLocalTestPostgresUrl(testUrl)
  const admin = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(testUrl), maxConnections: 1 }))
  const makeName = () => `bayn_${crypto.randomUUID().replaceAll('-', '')}_test`
  const dbUrl = (name: string) => {
    const next = new URL(url)
    next.pathname = `/${name}`
    return next.toString()
  }
  const create = (name: string, src: string) =>
    admin.runPromise(Effect.flatMap(PgClient.PgClient, (sql) => sql`CREATE DATABASE ${sql(name)} TEMPLATE ${sql(src)}`))
  const drop = (name: string) =>
    admin.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => sql`DROP DATABASE IF EXISTS ${sql(name)} WITH (FORCE)`).pipe(
        Effect.asVoid,
      ),
    )
  const templateName = makeName()
  const dispose = async () => {
    try {
      await drop(templateName)
    } finally {
      await admin.dispose()
    }
  }
  try {
    await create(templateName, 'template0')
    await initialize(dbUrl(templateName))
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }
  return {
    clone: async () => {
      const name = makeName()
      await create(name, templateName)
      return { url: dbUrl(name), dispose: () => drop(name) }
    },
    dispose,
  }
}

const migrateTemplateForBaynRoot = async (baynRoot: string, templateUrl: string): Promise<string> => {
  const mod = (await import(pathToFileURL(resolve(baynRoot, 'src/db/postgres-migrations.ts')).href)) as {
    readonly postgresMigrations?: Effect.Effect<unknown, Error, PgClient.PgClient>
  }
  if (mod.postgresMigrations === undefined) {
    throw new Error(`Missing postgresMigrations in ${baynRoot}/src/db/postgres-migrations.ts`)
  }
  const runtime = ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(templateUrl), maxConnections: 1 }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* mod.postgresMigrations!
        return (yield* sql<{ readonly version: string }>`SELECT version()`)[0]?.version ?? 'unknown'
      }),
    )
  } finally {
    await runtime.dispose()
  }
}

const invokeArmSubprocess = (input: {
  readonly armScriptPath: string
  readonly arm: MatchedWorkloadArmRole
  readonly pairIndex: number
  readonly scenario: MatchedWorkloadScenario
  readonly load: MatchedWorkloadLoad
  readonly baynRoot: string
  readonly postgresUrl: string
  readonly config: MatchedWorkloadConfig
}): MatchedArmRunOutput => {
  const proc = Bun.spawnSync(
    [
      process.execPath,
      input.armScriptPath,
      '--arm',
      input.arm,
      '--pair-index',
      String(input.pairIndex),
      '--scenario',
      input.scenario,
      '--load',
      input.load,
      '--bayn-root',
      input.baynRoot,
      '--cold-units',
      String(input.config.coldUnits),
      '--warmup-units',
      String(input.config.warmupUnits),
      '--warm-units',
      String(input.config.warmUnits),
      '--tail-floor',
      String(input.config.tailFloor),
    ],
    {
      env: { ...process.env, BAYN_TEST_POSTGRES_URL: input.postgresUrl },
      stdout: 'pipe',
      stderr: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  const stdoutText = proc.stdout.toString().trim()
  const marked = stdoutText.split('\n').findLast((line) => line.startsWith(ARM_JSON_MARKER))
  if (marked === undefined) {
    throw new Error(
      `Arm subprocess failed (exit ${proc.exitCode}) for ${input.scenario}:${input.load} ${input.arm} pair ${input.pairIndex}: ${proc.stderr.toString().slice(0, 1200)}`,
    )
  }
  const parsed = JSON.parse(marked.slice(ARM_JSON_MARKER.length)) as MatchedArmRunOutput
  if (proc.exitCode !== 0 && parsed.errorCount === 0) {
    throw new Error(
      `Arm subprocess exited ${proc.exitCode} without errorCount for ${input.scenario}:${input.load} ${input.arm} pair ${input.pairIndex}`,
    )
  }
  return parsed
}

export const runMatchedWorkloadBenchmark = async (
  config: MatchedWorkloadConfig,
  postgresUrl: string,
): Promise<MatchedWorkloadReport> => {
  validateLocalTestPostgresUrl(postgresUrl)
  const refDir = resolve(config.referenceDir)
  const candDir = resolve(config.candidateDir)
  const armScriptPath = resolve(import.meta.dir, 'matched-workload-arm.ts')
  const schedule = buildAlternatingSchedule(config.pairs)
  const templates = new Map<string, ClonedTemplate>()
  const postgresVersions: Record<string, string> = {}
  const armRuns: MatchedArmRunOutput[] = []
  const comparisons: MatchedScenarioComparison[] = []

  try {
    for (const root of refDir === candDir ? [refDir] : [refDir, candDir]) {
      templates.set(
        root,
        await createTemplateDatabase(postgresUrl, async (url) => {
          postgresVersions[root] = await migrateTemplateForBaynRoot(root, url)
        }),
      )
    }
    for (const scenario of config.scenarios) {
      for (const load of config.loads) {
        const refOutputs: MatchedArmRunOutput[] = []
        const candOutputs: MatchedArmRunOutput[] = []
        for (const entry of schedule) {
          for (const arm of entry.order) {
            const baynRoot = arm === 'reference' ? refDir : candDir
            const db = await templates.get(baynRoot)!.clone()
            try {
              const out = invokeArmSubprocess({
                armScriptPath,
                arm,
                pairIndex: entry.pairIndex,
                scenario,
                load,
                baynRoot,
                postgresUrl: db.url,
                config,
              })
              armRuns.push(out)
              if (arm === 'reference') refOutputs.push(out)
              else candOutputs.push(out)
            } finally {
              await db.dispose()
            }
          }
        }
        comparisons.push(
          compareMatchedArmSeries({
            scenario,
            load,
            phase: 'cold',
            basePhases: refOutputs.map((r) => r.cold),
            candidatePhases: candOutputs.map((r) => r.cold),
            tailFloor: config.tailFloor,
          }),
          compareMatchedArmSeries({
            scenario,
            load,
            phase: 'warm',
            basePhases: refOutputs.map((r) => r.warm),
            candidatePhases: candOutputs.map((r) => r.warm),
            tailFloor: config.tailFloor,
          }),
        )
      }
    }
  } finally {
    for (const template of templates.values()) await template.dispose().catch(() => {})
  }

  const [l1 = 0, l5 = 0, l15 = 0] = loadavg()
  return {
    schemaVersion: MATCHED_WORKLOAD_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    overallVerdict: aggregateVerdict(comparisons),
    config: {
      ...config,
      referenceDir: refDir,
      candidateDir: candDir,
      referenceRevision: readGitRevision(refDir),
      candidateRevision: readGitRevision(candDir),
    },
    host: {
      platform: platform(),
      arch: arch(),
      cpuCount: cpus().length,
      loadAverage: [l1, l5, l15],
      nodeVersion: process.versions.node,
      bunVersion: typeof Bun === 'undefined' ? 'none' : Bun.version,
      postgresVersions,
    },
    alternatingSchedule: schedule,
    scenarioProfiles: SCENARIO_PROFILES,
    comparisons,
    armRuns,
    unmeasuredLimitations: LOCAL_WORKLOAD_LIMITATIONS,
  }
}

const main = async (argv: readonly string[]): Promise<number> => {
  let parsed: ReturnType<typeof parseMatchedWorkloadArgs>
  try {
    parsed = parseMatchedWorkloadArgs(argv, resolve(import.meta.dir, '../..'))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(MATCHED_WORKLOAD_USAGE)
    return 1
  }
  if (parsed.help) {
    console.log(MATCHED_WORKLOAD_USAGE)
    return 0
  }
  const postgresUrl = process.env['BAYN_TEST_POSTGRES_URL']
  try {
    validateLocalTestPostgresUrl(postgresUrl)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
  const report = await runMatchedWorkloadBenchmark(parsed.config, postgresUrl!)
  if (parsed.config.outputPath !== undefined) {
    mkdirSync(dirname(parsed.config.outputPath), { recursive: true })
    writeFileSync(parsed.config.outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  if (parsed.config.compareOutputPath !== undefined && report.comparisons.length > 0) {
    const preferred = report.comparisons.find((c) => c.phase === 'warm') ?? report.comparisons[0]!
    mkdirSync(dirname(parsed.config.compareOutputPath), { recursive: true })
    writeFileSync(parsed.config.compareOutputPath, `${JSON.stringify(preferred.comparePayload, null, 2)}\n`, 'utf8')
  }
  console.log(
    JSON.stringify(
      {
        schemaVersion: report.schemaVersion,
        overallVerdict: report.overallVerdict,
        config: report.config,
        host: report.host,
        comparisons: report.comparisons.map((c) => ({
          scenarioKey: c.scenarioKey,
          phase: c.phase,
          measurementBoundary: c.measurementBoundary,
          boundaryKind: c.boundaryKind,
          verdict: c.comparison.verdict,
          baseMedianP50Ms: c.baseMedianP50Ms,
          candidateMedianP50Ms: c.candidateMedianP50Ms,
          baseMedianP95Ms: c.comparison.baseMedianP95Ms,
          candidateMedianP95Ms: c.comparison.candidateMedianP95Ms,
          baseMedianAchievedRatePerSec: c.baseMedianAchievedRatePerSec,
          candidateMedianAchievedRatePerSec: c.candidateMedianAchievedRatePerSec,
          resources: c.resources,
          ...(c.closeRecovery === undefined ? {} : { closeRecovery: c.closeRecovery }),
          failures: c.comparison.failures,
          inconclusiveReasons: c.comparison.inconclusiveReasons,
          lostEligibleWork: c.candidateCompleteness.lostEligibleWork,
          missedBeforeStart: c.candidateCompleteness.missedBeforeStart,
          incompleteCycles: c.candidateCompleteness.incompleteCycles,
          financialMismatches: c.candidateCompleteness.financialMismatches,
          baseMissedBeforeStart: c.baseCompleteness.missedBeforeStart,
          baseIncompleteCycles: c.baseCompleteness.incompleteCycles,
          baseFinancialMismatches: c.baseCompleteness.financialMismatches,
        })),
        unmeasuredLimitations: report.unmeasuredLimitations,
      },
      null,
      2,
    ),
  )
  return report.overallVerdict === 'FAIL' ? 1 : 0
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Config,
  ConfigProvider,
  Data,
  type DateTime,
  Effect,
  Layer,
  Logger,
  Option,
  Result,
  Schema,
  Stdio,
  Stream,
} from 'effect'

import {
  archiveControllerObservationPartition,
  controllerObservationArchiveClient,
  ControllerObservationPartitionNameSchema,
  countNonLegacyOrdersSourceReferences,
  DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_KEY_PREFIX,
  DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_MIN_AGE_DAYS,
  DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE,
  DEFAULT_CONTROLLER_OBSERVATION_QUALIFICATION_GRACE_DAYS,
  dropArchivedControllerObservationPartition,
  inspectControllerObservationPartitions,
  LEGACY_CONTROLLER_OBSERVATION_PARTITION,
  MAX_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE,
  readPartitionRowStats,
  verifyCommittedControllerArchiveReceiptS3,
  type ArchivableControllerObservationPartition,
  type ArchiveControllerObservationPartitionResult,
  type DropArchivedControllerObservationPartitionResult,
  type PartitionRowStats,
  type VerifiedControllerArchiveReadback,
} from './db/controller-observation-archive'
import { PostgresClientLive, PostgresTlsServerNameSchema } from './db/postgres-client'
import { NonNegativeIntegerSchema, PositiveIntegerSchema, StrictNonEmptyStringSchema } from './schemas'
import type { S3SigV4Client } from './storage/s3-sigv4'

export const controllerArchiveUsage =
  'Usage: controller-archive-command [--dry-run] [--apply-archive] [--apply-drop] [--partition <name>] [--min-age-days <int>] [--qualification-grace-days <int>] [--limit <int>] [--page-size <int>] [--key-prefix <prefix>] [--verify-s3] | --help'

export class ControllerArchiveCliError extends Data.TaggedError('ControllerArchiveCliError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export type ControllerArchiveCommand =
  | { readonly _tag: 'Help' }
  | {
      readonly _tag: 'Run'
      readonly partitionName: string | undefined
      readonly minAgeDays: number
      readonly qualificationGraceDays: number
      readonly limit: number
      readonly pageSize: number
      readonly keyPrefix: string
      readonly applyArchive: boolean
      readonly applyDrop: boolean
      readonly verifyS3: boolean
    }

const parseIntegerOption = (
  flag: string,
  raw: string | undefined,
  allowZero: boolean,
): Result.Result<number, ControllerArchiveCliError> => {
  if (raw === undefined || !/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    return Result.fail(new ControllerArchiveCliError({ message: `${flag} requires a non-negative integer` }))
  }
  const value = Number(raw)
  const valid = allowZero ? Schema.is(NonNegativeIntegerSchema)(value) : Schema.is(PositiveIntegerSchema)(value)
  if (!valid) {
    return Result.fail(
      new ControllerArchiveCliError({
        message: `${flag} requires a ${allowZero ? 'non-negative' : 'positive'} integer`,
      }),
    )
  }
  return Result.succeed(value)
}

export const parseControllerArchiveArgs = (
  args: readonly string[],
): Result.Result<ControllerArchiveCommand, ControllerArchiveCliError> => {
  if (args.length === 1 && args[0] === '--help') return Result.succeed({ _tag: 'Help' } as const)

  let partitionName: string | undefined
  let minAgeDays = DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_MIN_AGE_DAYS
  let qualificationGraceDays = DEFAULT_CONTROLLER_OBSERVATION_QUALIFICATION_GRACE_DAYS
  let limit = 100
  let pageSize = DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE
  let keyPrefix = DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_KEY_PREFIX
  let dryRunFlag = false
  let applyArchive = false
  let applyDrop = false
  let verifyS3 = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    switch (arg) {
      case '--help':
        return Result.fail(new ControllerArchiveCliError({ message: controllerArchiveUsage }))
      case '--dry-run':
        dryRunFlag = true
        break
      case '--apply-archive':
        applyArchive = true
        break
      case '--apply-drop':
        applyDrop = true
        break
      case '--verify-s3':
        verifyS3 = true
        break
      case '--partition': {
        const next = args[++index]
        if (next === undefined || !Schema.is(ControllerObservationPartitionNameSchema)(next)) {
          return Result.fail(
            new ControllerArchiveCliError({
              message:
                '--partition requires a valid non-default public.execution_controller_observations child partition name',
            }),
          )
        }
        partitionName = next
        break
      }
      case '--min-age-days': {
        const parsed = parseIntegerOption('--min-age-days', args[++index], true)
        if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
        minAgeDays = parsed.success
        break
      }
      case '--qualification-grace-days': {
        const parsed = parseIntegerOption('--qualification-grace-days', args[++index], true)
        if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
        qualificationGraceDays = parsed.success
        break
      }
      case '--limit': {
        const parsed = parseIntegerOption('--limit', args[++index], false)
        if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
        limit = parsed.success
        break
      }
      case '--page-size': {
        const parsed = parseIntegerOption('--page-size', args[++index], false)
        if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
        if (parsed.success > MAX_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE) {
          return Result.fail(
            new ControllerArchiveCliError({
              message: `--page-size must be at most ${MAX_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE}`,
            }),
          )
        }
        pageSize = parsed.success
        break
      }
      case '--key-prefix': {
        const next = args[++index]
        if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
          return Result.fail(
            new ControllerArchiveCliError({ message: '--key-prefix requires a non-empty S3 key prefix' }),
          )
        }
        keyPrefix = next
        break
      }
      default:
        return Result.fail(
          new ControllerArchiveCliError({
            message: `Unknown argument ${arg ?? ''}\n${controllerArchiveUsage}`,
          }),
        )
    }
  }

  if (dryRunFlag && (applyArchive || applyDrop)) {
    return Result.fail(
      new ControllerArchiveCliError({
        message: '--dry-run cannot be combined with --apply-archive or --apply-drop',
      }),
    )
  }

  return Result.succeed({
    _tag: 'Run',
    partitionName,
    minAgeDays,
    qualificationGraceDays,
    limit,
    pageSize,
    keyPrefix,
    applyArchive,
    applyDrop,
    verifyS3,
  } as const)
}

const postgresConfig = Config.all({
  url: Config.Redacted('BAYN_POSTGRES_URL'),
  tls: Config.Boolean('BAYN_POSTGRES_TLS').pipe(Config.withDefault(true)),
  caPath: Config.schema(StrictNonEmptyStringSchema, 'BAYN_POSTGRES_CA_PATH').pipe(
    Config.withDefault('/var/run/secrets/bayn/postgres/ca.crt'),
  ),
  servername: Config.option(Config.schema(PostgresTlsServerNameSchema, 'BAYN_POSTGRES_TLS_SERVERNAME')).pipe(
    Config.map(Option.getOrUndefined),
  ),
})

const printLine = (value: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    yield* Stream.run(Stream.make(`${value}\n`), stdio.stdout())
  })

export interface ControllerArchiveDryRunPlanEntry {
  readonly partition: ArchivableControllerObservationPartition
  readonly liveStats: PartitionRowStats
  readonly legacyOrdersSourceRefCount: number | null
  readonly s3Readback: VerifiedControllerArchiveReadback | null
  readonly plannedAction:
    | 'archive-and-drop'
    | 'archive'
    | 'drop'
    | 'skip-ineligible'
    | 'blocked-legacy-orders-ref'
    | 'blocked-receipt-drift'
}

export const runControllerArchiveCommand = (args: readonly string[], injectedS3?: S3SigV4Client, now?: DateTime.Utc) =>
  Effect.gen(function* () {
    const command = yield* Effect.fromResult(parseControllerArchiveArgs(args))
    if (command._tag === 'Help') return yield* printLine(controllerArchiveUsage)

    const isApply = command.applyArchive || command.applyDrop
    const postgres = yield* postgresConfig
    const clientLayer = PostgresClientLive(
      { postgres, operationTimeoutMs: 120_000 },
      { maxConnections: 1, applicationName: 'bayn-controller-observation-archive', readOnly: !isApply },
    )

    const s3 =
      injectedS3 !== undefined
        ? injectedS3
        : isApply || command.verifyS3
          ? yield* controllerObservationArchiveClient
          : Option.getOrUndefined(yield* Effect.option(controllerObservationArchiveClient))

    const report = yield* Effect.gen(function* () {
      const sql = yield* PgClient.PgClient

      if (!isApply) {
        const inspected = yield* inspectControllerObservationPartitions(sql, {
          partitionName: command.partitionName,
          minAgeDays: command.minAgeDays,
          qualificationGraceDays: command.qualificationGraceDays,
          now,
        })
        const selected = inspected.slice(0, command.limit)
        const plan: ControllerArchiveDryRunPlanEntry[] = []

        for (const partition of selected) {
          const liveStats = yield* readPartitionRowStats(sql, partition)
          const legacyOrdersSourceRefCount =
            partition.partitionName === LEGACY_CONTROLLER_OBSERVATION_PARTITION
              ? yield* countNonLegacyOrdersSourceReferences(sql)
              : null
          const s3Readback =
            command.verifyS3 && partition.receipt !== null && s3 !== undefined
              ? yield* verifyCommittedControllerArchiveReceiptS3(s3, partition.receipt)
              : null

          const blockedByLegacyRef = legacyOrdersSourceRefCount !== null && legacyOrdersSourceRefCount > 0
          const blockedByReceiptDrift =
            partition.receipt !== null &&
            (partition.receipt.rowCount !== liveStats.rowCount ||
              partition.receipt.minObservationId !== liveStats.minObservationId ||
              partition.receipt.maxObservationId !== liveStats.maxObservationId ||
              partition.receipt.recordedFrom !== partition.recordedFrom ||
              partition.receipt.recordedTo !== partition.recordedTo)
          const plannedAction: ControllerArchiveDryRunPlanEntry['plannedAction'] = !partition.eligible
            ? 'skip-ineligible'
            : blockedByLegacyRef
              ? 'blocked-legacy-orders-ref'
              : blockedByReceiptDrift
                ? 'blocked-receipt-drift'
                : partition.alreadyArchived
                  ? 'drop'
                  : 'archive'

          plan.push({
            partition,
            liveStats,
            legacyOrdersSourceRefCount,
            s3Readback,
            plannedAction,
          })
        }

        return {
          mode: 'dry-run' as const,
          minAgeDays: command.minAgeDays,
          qualificationGraceDays: command.qualificationGraceDays,
          keyPrefix: command.keyPrefix,
          pageSize: command.pageSize,
          s3Configured: s3 !== undefined,
          plan,
        }
      }

      if (s3 === undefined) {
        return yield* new ControllerArchiveCliError({
          message: 'S3 client was not initialized for apply mode',
        })
      }

      const archived: ArchiveControllerObservationPartitionResult[] = []
      const dropped: DropArchivedControllerObservationPartitionResult[] = []
      const skippedUnarchived: string[] = []

      if (command.partitionName !== undefined) {
        if (command.applyArchive) {
          archived.push(
            yield* archiveControllerObservationPartition(sql, s3, {
              partitionName: command.partitionName,
              keyPrefix: command.keyPrefix,
              minAgeDays: command.minAgeDays,
              qualificationGraceDays: command.qualificationGraceDays,
              pageSize: command.pageSize,
              now,
            }),
          )
        }
        if (command.applyDrop) {
          dropped.push(
            yield* dropArchivedControllerObservationPartition(sql, s3, {
              partitionName: command.partitionName,
              minAgeDays: command.minAgeDays,
              qualificationGraceDays: command.qualificationGraceDays,
              now,
            }),
          )
        }
      } else {
        const inspected = yield* inspectControllerObservationPartitions(sql, {
          minAgeDays: command.minAgeDays,
          qualificationGraceDays: command.qualificationGraceDays,
          now,
        })
        const eligibleAll = inspected.filter((partition) => partition.eligible)

        if (command.applyArchive && !command.applyDrop) {
          const actionable = eligibleAll.filter((partition) => partition.receipt === null).slice(0, command.limit)
          for (const partition of actionable) {
            archived.push(
              yield* archiveControllerObservationPartition(sql, s3, {
                partitionName: partition.partitionName,
                keyPrefix: command.keyPrefix,
                minAgeDays: command.minAgeDays,
                qualificationGraceDays: command.qualificationGraceDays,
                pageSize: command.pageSize,
                now,
              }),
            )
          }
        } else if (!command.applyArchive && command.applyDrop) {
          for (const partition of eligibleAll) {
            if (partition.receipt === null) skippedUnarchived.push(partition.partitionName)
          }
          const actionable = eligibleAll.filter((partition) => partition.receipt !== null).slice(0, command.limit)
          for (const partition of actionable) {
            dropped.push(
              yield* dropArchivedControllerObservationPartition(sql, s3, {
                partitionName: partition.partitionName,
                minAgeDays: command.minAgeDays,
                qualificationGraceDays: command.qualificationGraceDays,
                now,
              }),
            )
          }
        } else {
          const actionable = eligibleAll.slice(0, command.limit)
          for (const partition of actionable) {
            archived.push(
              yield* archiveControllerObservationPartition(sql, s3, {
                partitionName: partition.partitionName,
                keyPrefix: command.keyPrefix,
                minAgeDays: command.minAgeDays,
                qualificationGraceDays: command.qualificationGraceDays,
                pageSize: command.pageSize,
                now,
              }),
            )
            dropped.push(
              yield* dropArchivedControllerObservationPartition(sql, s3, {
                partitionName: partition.partitionName,
                minAgeDays: command.minAgeDays,
                qualificationGraceDays: command.qualificationGraceDays,
                now,
              }),
            )
          }
        }
      }

      return {
        mode:
          command.applyArchive && command.applyDrop
            ? ('apply-archive-and-drop' as const)
            : command.applyArchive
              ? ('apply-archive' as const)
              : ('apply-drop' as const),
        keyPrefix: command.keyPrefix,
        archived,
        dropped,
        skippedUnarchived,
      }
    }).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI command owns its single PostgreSQL connection pool
      Effect.provide(clientLayer),
    )

    yield* printLine(JSON.stringify(report, null, 2))
  })

if (import.meta.main) {
  NodeRuntime.runMain(
    runControllerArchiveCommand(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError('Controller observation cold archive command failed', cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entrypoint owns runtime services, env config, and logger
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
          Logger.layer([Logger.withConsoleError(Logger.formatJson)]),
        ),
      ),
    ),
    { disableErrorReporting: true },
  )
}

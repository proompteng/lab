import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Config,
  ConfigProvider,
  Data,
  Effect,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
  Stdio,
  Stream,
} from 'effect'

import {
  archiveSealedNativeArrivalEpoch,
  DEFAULT_NATIVE_ARRIVAL_ARCHIVE_KEY_PREFIX,
  DEFAULT_NATIVE_ARRIVAL_ARCHIVE_MIN_AGE_DAYS,
  DEFAULT_NATIVE_ARRIVAL_PURGE_BATCH_SIZE,
  DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS,
  listArchivableSealedNativeArrivalEpochs,
  purgeArchivedNativeArrivalChunks,
  type ArchiveSealedNativeArrivalEpochResult,
  type PurgeArchivedNativeArrivalChunksResult,
} from '@/src/db/native-arrival-archive'
import { PostgresClientLive, PostgresTlsServerNameSchema } from '@/src/db/postgres-client'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
} from '@/src/schemas'
import { createS3SigV4Client, S3SigV4Error, type S3SigV4Client } from '@/src/storage/s3-sigv4'

export const archiveNativeArrivalsUsage =
  'Usage: archive-native-arrivals [--capture-id <sha256>] [--min-age-days <int>] [--qualification-grace-days <int>] [--limit <int>] [--key-prefix <prefix>] [--batch-size <int>] [--apply] [--purge] [--skip-readback-recheck] | --help'

export class ArchiveNativeArrivalsCliError extends Data.TaggedError('ArchiveNativeArrivalsCliError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export type ArchiveNativeArrivalsCommand =
  | { readonly _tag: 'Help' }
  | {
      readonly _tag: 'Run'
      readonly captureId: string | undefined
      readonly minAgeDays: number
      readonly qualificationGraceDays: number
      readonly limit: number
      readonly keyPrefix: string
      readonly batchSize: number
      readonly apply: boolean
      readonly purge: boolean
      readonly skipReadbackRecheck: boolean
    }

const parseIntegerOption = (
  flag: string,
  raw: string | undefined,
  allowZero: boolean,
): Result.Result<number, ArchiveNativeArrivalsCliError> => {
  if (raw === undefined || !/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    return Result.fail(new ArchiveNativeArrivalsCliError({ message: `${flag} requires a non-negative integer` }))
  }
  const value = Number(raw)
  const valid = allowZero ? Schema.is(NonNegativeIntegerSchema)(value) : Schema.is(PositiveIntegerSchema)(value)
  if (!valid) {
    return Result.fail(
      new ArchiveNativeArrivalsCliError({
        message: `${flag} requires a ${allowZero ? 'non-negative' : 'positive'} integer`,
      }),
    )
  }
  return Result.succeed(value)
}

export const parseArchiveNativeArrivalsArgs = (
  args: readonly string[],
): Result.Result<ArchiveNativeArrivalsCommand, ArchiveNativeArrivalsCliError> => {
  if (args.length === 1 && args[0] === '--help') return Result.succeed({ _tag: 'Help' } as const)

  let captureId: string | undefined
  let minAgeDays = DEFAULT_NATIVE_ARRIVAL_ARCHIVE_MIN_AGE_DAYS
  let qualificationGraceDays = DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS
  let limit = 100
  let keyPrefix = DEFAULT_NATIVE_ARRIVAL_ARCHIVE_KEY_PREFIX
  let batchSize = DEFAULT_NATIVE_ARRIVAL_PURGE_BATCH_SIZE
  let apply = false
  let purge = false
  let skipReadbackRecheck = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    switch (arg) {
      case '--help':
        return Result.fail(new ArchiveNativeArrivalsCliError({ message: archiveNativeArrivalsUsage }))
      case '--capture-id': {
        const next = args[++index]
        if (next === undefined || !Schema.is(Sha256Schema)(next)) {
          return Result.fail(
            new ArchiveNativeArrivalsCliError({ message: '--capture-id requires a 64-hex SHA-256 capture id' }),
          )
        }
        captureId = next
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
      case '--key-prefix': {
        const next = args[++index]
        if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
          return Result.fail(
            new ArchiveNativeArrivalsCliError({ message: '--key-prefix requires a non-empty S3 key prefix' }),
          )
        }
        keyPrefix = next
        break
      }
      case '--batch-size': {
        const parsed = parseIntegerOption('--batch-size', args[++index], false)
        if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
        batchSize = parsed.success
        break
      }
      case '--apply':
        apply = true
        break
      case '--purge':
        purge = true
        break
      case '--skip-readback-recheck':
        skipReadbackRecheck = true
        break
      default:
        return Result.fail(
          new ArchiveNativeArrivalsCliError({
            message: `Unknown argument ${arg ?? ''}\n${archiveNativeArrivalsUsage}`,
          }),
        )
    }
  }

  return Result.succeed({
    _tag: 'Run',
    captureId,
    minAgeDays,
    qualificationGraceDays,
    limit,
    keyPrefix,
    batchSize,
    apply,
    purge,
    skipReadbackRecheck,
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

const s3Config = Config.all({
  endpoint: Config.schema(StrictNonEmptyStringSchema, 'BAYN_COLD_ARCHIVE_S3_ENDPOINT'),
  bucket: Config.schema(StrictNonEmptyStringSchema, 'BAYN_COLD_ARCHIVE_S3_BUCKET'),
  region: Config.schema(StrictNonEmptyStringSchema, 'BAYN_COLD_ARCHIVE_S3_REGION').pipe(
    Config.withDefault('us-east-1'),
  ),
  accessKeyId: Config.Redacted('BAYN_COLD_ARCHIVE_S3_ACCESS_KEY_ID'),
  secretAccessKey: Config.Redacted('BAYN_COLD_ARCHIVE_S3_SECRET_ACCESS_KEY'),
  sessionToken: Config.option(Config.Redacted('BAYN_COLD_ARCHIVE_S3_SESSION_TOKEN')).pipe(
    Config.map(Option.getOrUndefined),
  ),
})

const makeS3ClientFromEnv = Effect.gen(function* () {
  const cfg = yield* s3Config
  return yield* Effect.try({
    try: () =>
      createS3SigV4Client({
        endpoint: cfg.endpoint,
        bucket: cfg.bucket,
        region: cfg.region,
        accessKeyId: Redacted.value(cfg.accessKeyId),
        secretAccessKey: Redacted.value(cfg.secretAccessKey),
        sessionToken: cfg.sessionToken === undefined ? undefined : Redacted.value(cfg.sessionToken),
      }),
    catch: (cause) =>
      new ArchiveNativeArrivalsCliError({
        message: cause instanceof S3SigV4Error ? cause.message : 'Invalid S3 cold-archive configuration',
      }),
  })
})

const printLine = (value: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    yield* Stream.run(Stream.make(`${value}\n`), stdio.stdout())
  })

export const runArchiveNativeArrivalsCommand = (args: readonly string[], injectedS3?: S3SigV4Client) =>
  Effect.gen(function* () {
    const command = yield* Effect.fromResult(parseArchiveNativeArrivalsArgs(args))
    if (command._tag === 'Help') return yield* printLine(archiveNativeArrivalsUsage)

    const postgres = yield* postgresConfig
    const clientLayer = PostgresClientLive(
      { postgres, operationTimeoutMs: 60_000 },
      { maxConnections: 1, applicationName: 'bayn-native-arrival-cold-archive', readOnly: !command.apply },
    )

    const s3 = command.apply ? (injectedS3 ?? (yield* makeS3ClientFromEnv)) : undefined

    const report = yield* Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const eligible = yield* listArchivableSealedNativeArrivalEpochs(sql, {
        minAgeDays: command.minAgeDays,
        qualificationGraceDays: command.qualificationGraceDays,
        includeArchived: command.purge,
        limit: command.limit,
      })
      const targets = command.captureId === undefined ? eligible.map((item) => item.captureId) : [command.captureId]

      if (!command.apply) {
        return {
          mode: 'dry-run' as const,
          purgeRequested: command.purge,
          minAgeDays: command.minAgeDays,
          qualificationGraceDays: command.qualificationGraceDays,
          keyPrefix: command.keyPrefix,
          eligible,
          selectedCaptureIds: targets,
        }
      }

      if (s3 === undefined) {
        return yield* new ArchiveNativeArrivalsCliError({ message: 'S3 client was not initialized for --apply mode' })
      }

      const archived: ArchiveSealedNativeArrivalEpochResult[] = []
      const purged: PurgeArchivedNativeArrivalChunksResult[] = []

      for (const targetCaptureId of targets) {
        const archiveResult = yield* archiveSealedNativeArrivalEpoch(sql, s3, {
          captureId: targetCaptureId,
          keyPrefix: command.keyPrefix,
          qualificationGraceDays: command.qualificationGraceDays,
        })
        archived.push(archiveResult)
        if (command.purge) {
          // Only honor --skip-readback-recheck when the full-GET readback just succeeded in this exact run.
          const skipRecheck = command.skipReadbackRecheck && archiveResult.status === 'archived'
          const purgeResult = yield* purgeArchivedNativeArrivalChunks(sql, s3, {
            captureId: targetCaptureId,
            batchSize: command.batchSize,
            skipReadbackRecheck: skipRecheck,
            qualificationGraceDays: command.qualificationGraceDays,
          })
          purged.push(purgeResult)
        }
      }

      return {
        mode: command.purge ? ('archive-and-purge' as const) : ('archive-only' as const),
        keyPrefix: command.keyPrefix,
        archived,
        purged,
      }
    }).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI command owns its single PostgreSQL connection pool
      Effect.provide(clientLayer),
    )

    yield* printLine(JSON.stringify(report, null, 2))
  })

if (import.meta.main) {
  NodeRuntime.runMain(
    runArchiveNativeArrivalsCommand(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError('Native arrival cold archive command failed', cause)),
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

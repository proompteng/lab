import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Config, Effect, Option, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { strictParseOptions } from '@/src/schemas'
import {
  ControllerEvidenceError,
  PostcloseStandbyWitnessSchema,
  defaultControllerBuildBudget,
  type PostcloseStandbyWitness,
} from '@/tools/operations/postclose-controller-evidence/core'
import { readPostcloseStandbyWitness } from '@/tools/operations/postclose-controller-evidence/postgres'

const usage = `Usage: bun services/bayn/tools/operations/postclose-controller-evidence/cli.ts
  --account-id <id> --session-date <YYYY-MM-DD> --start-at <UTC> --end-at <UTC>
  [--environment sandbox|live] [--controller-key <sha256>] [--sealed-binding-sha256 <sha256>]
  [--out <new-json-path>] [--include-all-accounts] [--allow-non-standby] [--allow-truncated]
  [--chunk-timeout-ms <ms>] [--subsection-timeout-ms <ms>] [--max-chunk-rows <n>]
  [--max-chunk-bytes <bytes>] [--max-total-ms <ms>] [--max-chunks <n>]

Environment:
  BAYN_POSTGRES_URL (required; bayn_audit_ro on bayn-db-ro)
  BAYN_POSTGRES_CA_PATH (optional TLS CA file)
  BAYN_POSTGRES_TLS_SERVERNAME (optional TLS SNI servername)

Writes atomically to --out without overwriting existing sealed artifacts or leaving 0-byte files.
Always preserves promotionEligible=false. Exits 2 if controllerBuilds is truncated unless --allow-truncated is set.`

export const writeAtomicJsonArtifact = (
  outputPath: string,
  payload: PostcloseStandbyWitness,
): Effect.Effect<{ readonly path: string; readonly sha256: string; readonly bytes: number }, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const target = resolve(outputPath)
    if (existsSync(target)) {
      return yield* new ControllerEvidenceError({
        code: 'OUTPUT_EXISTS',
        message: `Refusing to overwrite existing artifact at ${target}`,
      })
    }
    const validated = yield* Schema.decodeUnknownEffect(
      PostcloseStandbyWitnessSchema,
      strictParseOptions,
    )(payload).pipe(
      Effect.mapError(
        (cause) =>
          new ControllerEvidenceError({
            code: 'INVALID_INPUT',
            message: 'Standby witness payload failed schema validation before write',
            cause,
          }),
      ),
    )
    const serialized = `${JSON.stringify(validated, null, 2)}\n`
    const tmpPath = join(dirname(target), `.standby-witness.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
    return yield* Effect.try({
      try: () => {
        try {
          writeFileSync(tmpPath, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
          const readback = readFileSync(tmpPath)
          const digest = createHash('sha256').update(readback).digest('hex')
          renameSync(tmpPath, target)
          return { path: target, sha256: digest, bytes: readback.byteLength }
        } catch (error) {
          if (existsSync(tmpPath)) rmSync(tmpPath, { force: true })
          throw error
        }
      },
      catch: (cause) =>
        new ControllerEvidenceError({
          code: 'IO_FAILED',
          message: `Failed atomic write for ${outputPath}`,
          cause,
        }),
    })
  })

const parsePositiveIntFlag = (
  name: string,
  raw: string | undefined,
  fallback: number,
): Effect.Effect<number, ControllerEvidenceError> => {
  if (raw === undefined) return Effect.succeed(fallback)
  if (!/^\d+$/.test(raw)) {
    return Effect.fail(
      new ControllerEvidenceError({ code: 'INVALID_INPUT', message: `--${name} must be a positive integer` }),
    )
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    return Effect.fail(
      new ControllerEvidenceError({ code: 'INVALID_INPUT', message: `--${name} must be a positive integer` }),
    )
  }
  return Effect.succeed(value)
}

const program = Effect.gen(function* () {
  const { values } = yield* Effect.try({
    try: () =>
      parseArgs({
        args: process.argv.slice(2),
        strict: true,
        allowPositionals: false,
        options: {
          help: { type: 'boolean' },
          'account-id': { type: 'string' },
          environment: { type: 'string' },
          'session-date': { type: 'string' },
          'start-at': { type: 'string' },
          'end-at': { type: 'string' },
          'controller-key': { type: 'string' },
          'sealed-binding-sha256': { type: 'string' },
          out: { type: 'string' },
          'include-all-accounts': { type: 'boolean' },
          'allow-non-standby': { type: 'boolean' },
          'allow-truncated': { type: 'boolean' },
          'chunk-timeout-ms': { type: 'string' },
          'subsection-timeout-ms': { type: 'string' },
          'max-chunk-rows': { type: 'string' },
          'max-chunk-bytes': { type: 'string' },
          'max-total-ms': { type: 'string' },
          'max-chunks': { type: 'string' },
        },
      }),
    catch: (cause) =>
      new ControllerEvidenceError({
        code: 'INVALID_INPUT',
        message: `Invalid arguments.\n${usage}`,
        cause,
      }),
  })

  if (values.help === true) {
    process.stdout.write(`${usage}\n`)
    return
  }

  const accountId = values['account-id']
  const sessionDate = values['session-date']
  const startAt = values['start-at']
  const endAt = values['end-at']
  if (accountId === undefined || sessionDate === undefined || startAt === undefined || endAt === undefined) {
    return yield* new ControllerEvidenceError({
      code: 'INVALID_INPUT',
      message: `Missing required flags.\n${usage}`,
    })
  }
  const envRaw = values.environment ?? BrokerEnvironment.Sandbox
  const brokerEnvironment =
    envRaw === BrokerEnvironment.Sandbox
      ? BrokerEnvironment.Sandbox
      : envRaw === BrokerEnvironment.Live
        ? BrokerEnvironment.Live
        : yield* new ControllerEvidenceError({
            code: 'INVALID_INPUT',
            message: `--environment must be "${BrokerEnvironment.Sandbox}" or "${BrokerEnvironment.Live}"`,
          })

  const postgresUrl = yield* Config.Redacted('BAYN_POSTGRES_URL').pipe(
    Effect.mapError(
      (cause) =>
        new ControllerEvidenceError({
          code: 'INVALID_INPUT',
          message: 'BAYN_POSTGRES_URL is required',
          cause,
        }),
    ),
  )
  const caPath = Option.getOrUndefined(yield* Config.option(Config.String('BAYN_POSTGRES_CA_PATH')))
  const serverName = Option.getOrUndefined(yield* Config.option(Config.String('BAYN_POSTGRES_TLS_SERVERNAME')))
  const ca =
    caPath === undefined
      ? undefined
      : yield* Effect.try({
          try: () => readFileSync(caPath, 'utf8'),
          catch: (cause) =>
            new ControllerEvidenceError({
              code: 'IO_FAILED',
              message: `Unable to read BAYN_POSTGRES_CA_PATH at ${caPath}`,
              cause,
            }),
        })
  const subsectionTimeoutMs = yield* parsePositiveIntFlag(
    'subsection-timeout-ms',
    values['subsection-timeout-ms'],
    defaultControllerBuildBudget.subsectionTimeoutMs,
  )
  const chunkTimeoutMs = yield* parsePositiveIntFlag(
    'chunk-timeout-ms',
    values['chunk-timeout-ms'],
    defaultControllerBuildBudget.chunkTimeoutMs,
  )
  const maxRowsPerChunk = yield* parsePositiveIntFlag(
    'max-chunk-rows',
    values['max-chunk-rows'],
    defaultControllerBuildBudget.maxRowsPerChunk,
  )
  const maxDiskBytesPerChunk = yield* parsePositiveIntFlag(
    'max-chunk-bytes',
    values['max-chunk-bytes'],
    defaultControllerBuildBudget.maxDiskBytesPerChunk,
  )
  const maxTotalDurationMs = yield* parsePositiveIntFlag(
    'max-total-ms',
    values['max-total-ms'],
    defaultControllerBuildBudget.maxTotalDurationMs,
  )
  const maxChunks = yield* parsePositiveIntFlag(
    'max-chunks',
    values['max-chunks'],
    defaultControllerBuildBudget.maxChunks,
  )

  const sqlLayer = PgClient.layer({
    url: postgresUrl,
    maxConnections: 1,
    applicationName: 'bayn-postclose-standby-witness',
    connectTimeout: '5 seconds',
    ...(ca === undefined && serverName === undefined
      ? {}
      : {
          ssl: {
            ...(ca === undefined ? {} : { ca }),
            ...(serverName === undefined ? {} : { servername: serverName }),
            rejectUnauthorized: true,
          },
        }),
  })

  const witness = yield* Effect.flatMap(PgClient.PgClient, (sql) =>
    readPostcloseStandbyWitness(sql, {
      accountId,
      brokerEnvironment,
      sessionDate,
      startAt,
      endAtExclusive: endAt,
      ...(values['controller-key'] === undefined ? {} : { explicitControllerKey: values['controller-key'] }),
      ...(values['sealed-binding-sha256'] === undefined
        ? {}
        : { sealedBindingSha256: values['sealed-binding-sha256'] }),
      promotionEligible: false,
      requireStandby: values['allow-non-standby'] !== true,
      includeAllAccountsInCompanions: values['include-all-accounts'] === true,
      subsectionTimeoutMs,
      chunkTimeoutMs,
      maxRowsPerChunk,
      maxDiskBytesPerChunk,
      maxTotalDurationMs,
      maxChunks,
    }),
  ).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns one scoped read-only Postgres pool
    Effect.provide(sqlLayer),
  )

  if (values.out !== undefined) {
    const receipt = yield* writeAtomicJsonArtifact(values.out, witness)
    process.stdout.write(`${JSON.stringify({ written: receipt, status: witness.controllerBuilds.status })}\n`)
  } else {
    process.stdout.write(`${JSON.stringify(witness, null, 2)}\n`)
  }

  if (!witness.controllerBuilds.complete && values['allow-truncated'] !== true) {
    process.exitCode = 2
  }
})

if (import.meta.main) {
  NodeRuntime.runMain(
    program.pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          process.stderr.write(`${error.message}\n`)
        }),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entry point
      Effect.provide(NodeServices.layer),
    ),
  )
}

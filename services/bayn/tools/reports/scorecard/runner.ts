import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { PgClient } from '@effect/sql-pg'
import { Clock, Config, Console, Effect, FileSystem, Result, Schedule, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { IsoDateSchema, StrictNonEmptyStringSchema, strictParseOptions } from '@/src/schemas'
import { accountTradingDate, utcInstantFromEpochMillis } from '@/src/time'
import { AccountId } from '@/tools/macro-canary-runner/alpaca'
import { AuditInput } from '@/tools/reports/live-profitability/evidence'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import {
  auditRuntimeIssue,
  readTimedProfitability,
} from '@/tools/reports/live-profitability/live-profitability-audit-postgres'
import { readExecutionQuality, readOvernightCash } from '@/tools/reports/scorecard/execution-quality-postgres'
import {
  buildScorecard,
  renderScorecardJson,
  renderScorecardMarkdown,
  scorecardError,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-core'

enum OutputFormat {
  Markdown = 'markdown',
  Json = 'json',
}

const format = Schema.Enum(OutputFormat)
const path = StrictNonEmptyStringSchema
const Options = Schema.Struct({
  'intraday-dir': Schema.optionalKey(path),
  postgres: Schema.optionalKey(Schema.Boolean),
  session: Schema.optionalKey(IsoDateSchema),
  'macro-core-dir': path,
  'macro-canary-dir': path,
  'macro-v3-dir': Schema.optionalKey(path),
  'equity-ktranche-dir': Schema.optionalKey(path),
  'sip-dir': Schema.optionalKey(path),
  'qualification-file': Schema.optionalKey(path),
  format: Schema.optionalKey(format),
  output: Schema.optionalKey(path),
})

const usage = [
  'Usage: bun services/bayn/tools/reports/scorecard/bayn-daily-scorecard.ts',
  '  (--intraday-dir <dir> | --postgres [--session YYYY-MM-DD]) --macro-core-dir <dir> --macro-canary-dir <dir>',
  '  [--macro-v3-dir <dir>] [--equity-ktranche-dir <dir>] [--sip-dir <dir>] [--qualification-file <path>] [--format markdown|json] [--output <new-path>]',
  '  For --postgres use node dist/bayn-daily-scorecard.js in the Bayn image. It reads the PAPER standby and fresh receipts for --session or today in New York.',
].join('\n')

const parseOptions = (args: readonly string[]) =>
  Result.gen(function* () {
    const { values, tokens } = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            'intraday-dir': { type: 'string' },
            postgres: { type: 'boolean' },
            session: { type: 'string' },
            'macro-core-dir': { type: 'string' },
            'macro-canary-dir': { type: 'string' },
            'macro-v3-dir': { type: 'string' },
            'equity-ktranche-dir': { type: 'string' },
            'sip-dir': { type: 'string' },
            'qualification-file': { type: 'string' },
            format: { type: 'string' },
            output: { type: 'string' },
          },
          tokens: true,
        }),
      catch: (cause) => scorecardError(usage, cause),
    })
    const names = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
    if (new Set(names).size !== names.length)
      return yield* Result.fail(scorecardError(usage, { _tag: 'DuplicateFlag' }))
    const options = yield* Schema.decodeUnknownResult(
      Options,
      strictParseOptions,
    )(values).pipe(Result.mapError((cause) => scorecardError(usage, cause)))
    const directory = options['intraday-dir']
    if (options.postgres === true && directory === undefined && options['qualification-file'] === undefined)
      return { ...options, source: { kind: 'postgres' } as const }
    if (options.session !== undefined)
      return yield* Result.fail(scorecardError(usage, { _tag: 'InvalidSessionOption' }))
    if (options.postgres === true || directory === undefined)
      return yield* Result.fail(scorecardError(usage, { _tag: 'InvalidIntradaySource' }))
    return { ...options, source: { kind: 'directory', directory } as const }
  })

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const fileOptions = { flag: 'wx', mode: 0o600, noFollow: true } as const

const readJson = (fs: FileSystem.FileSystem, filename: string, label: string) =>
  fs.readFileString(filename).pipe(
    Effect.flatMap(parseJson),
    Effect.mapError((cause) => scorecardError(`Cannot read or parse JSON: ${label}`, cause)),
  )

const readDirectory = Effect.fn('bayn.scorecard.readDirectory')(function* (
  fs: FileSystem.FileSystem,
  directory: string,
  label: string,
) {
  const names = yield* fs
    .readDirectory(directory)
    .pipe(Effect.mapError((cause) => scorecardError(`Cannot read receipt directory: ${label}`, cause)))
  const documents = yield* Effect.forEach(names.filter((name) => name.endsWith('.json')).sort(), (file, i) =>
    readJson(fs, join(directory, file), `${label} JSON file #${i + 1}`),
  )
  return documents.flatMap((document) => (Array.isArray(document) ? document : [document]))
})

const readOptionalDirectory = Effect.fn('bayn.scorecard.readOptionalDirectory')(function* (
  fs: FileSystem.FileSystem,
  directory: string,
  label: string,
) {
  const names = yield* fs.readDirectory(directory).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === 'NotFound',
      () => Effect.succeed(null),
    ),
    Effect.mapError((cause) => scorecardError(`Cannot read receipt directory: ${label}`, cause)),
  )
  if (names === null) return []
  const documents = yield* Effect.forEach(names.filter((name) => name.endsWith('.json')).sort(), (file, i) =>
    readJson(fs, join(directory, file), `${label} JSON file #${i + 1}`),
  )
  return documents.flatMap((document) => (Array.isArray(document) ? document : [document]))
})

const readLatest = (fs: FileSystem.FileSystem, directory: string) =>
  fs.readFileString(join(directory, 'latest.json')).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === 'NotFound',
      () => Effect.succeed(null),
    ),
    Effect.flatMap((text) => (text === null ? Effect.succeed([]) : parseJson(text).pipe(Effect.map((row) => [row])))),
    Effect.mapError((cause) => scorecardError('Cannot read latest isolated shadow receipt', cause)),
  )

const transientConnectionCodes = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ECONNRESET',
])

export const isTransientConnectionCause = (value: unknown, depth = 0): boolean => {
  if (depth > 8 || value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (typeof record['code'] === 'string' && transientConnectionCodes.has(record['code'])) return true
  if (typeof record['message'] === 'string') {
    for (const code of transientConnectionCodes) {
      if (record['message'].includes(code)) return true
    }
  }
  return (
    isTransientConnectionCause(record['cause'], depth + 1) ||
    isTransientConnectionCause(record['reason'], depth + 1) ||
    isTransientConnectionCause(record['error'], depth + 1)
  )
}

const standbyStartupRetryTimes = 4
const standbyStartupRetrySchedule = Schedule.spaced('2 seconds')

// Freeze the first captured observation per window before reading prices or outcomes.
// A failed research read must not affect settlement or qualification.
const readQuoteCuts = (sql: PgClient.PgClient, account: string, date: string) =>
  sql`
  WITH times AS (
    SELECT o.cycle_id, o.content_hash, o.observed_at,
      floor(extract(epoch FROM (o.observed_at - c.execution_open_at)) / 600)::int AS slot
    FROM autonomous_cycles c JOIN intraday_candidate_observations o USING(cycle_id)
    WHERE c.account_id=${account} AND c.execution_session_date=${date}::date AND c.strategy_name='jev'
      AND o.observed_at>=c.execution_open_at AND o.observed_at<c.execution_close_at
      AND mod(extract(epoch FROM (o.observed_at - c.execution_open_at)),600) >= 60
      AND mod(extract(epoch FROM (o.observed_at - c.execution_open_at)),600) < 240
  ), cuts AS MATERIALIZED (
    SELECT DISTINCT ON (slot) slot, cycle_id, content_hash, observed_at
    FROM times ORDER BY slot,observed_at,content_hash COLLATE "C"
  )
  SELECT slot, to_char(t.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
    o.content_hash AS hash, o.payload #> '{rows,quotes}' AS quotes
  FROM cuts t JOIN intraday_candidate_observations o USING (cycle_id,content_hash)
  ORDER BY slot
  `.pipe(Effect.match({ onFailure: () => null, onSuccess: (rows): unknown => rows }))

const readStandbyAudit = (fs: FileSystem.FileSystem, account: string, date: string, includeCuts: boolean) =>
  Effect.gen(function* () {
    const username = yield* Config.schema(StrictNonEmptyStringSchema, 'BAYN_SCORECARD_POSTGRES_USERNAME')
    const password = yield* Config.Redacted('BAYN_SCORECARD_POSTGRES_PASSWORD')
    const ca = yield* fs.readFileString('/var/run/secrets/bayn/postgres/ca.crt')
    const read = Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const [role] = yield* sql`SELECT pg_is_in_recovery() AS standby`
      if (role?.['standby'] !== true) return yield* scorecardError('Scorecard requires a PostgreSQL standby', null)
      const { input, clocks } = yield* readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox)
      const validated = yield* Schema.decodeUnknownEffect(AuditInput, strictParseOptions)(input)
      const executionQuality = yield* readExecutionQuality(sql, date, account)
      const clock = clocks.get(date)
      const overnightCash = yield* readOvernightCash(sql, date, account, clock?.nextOpen ?? null)
      const cuts = includeCuts && overnightCash !== null ? { quoteCuts: yield* readQuoteCuts(sql, account, date) } : {}
      return { input: validated, executionQuality, overnightCash, clocks: clock, ...cuts }
    })
    return yield* read.pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- this CLI owns its bounded, read-only database pool
      Effect.provide(
        PgClient.layer({
          host: 'bayn-db-ro.bayn.svc',
          database: 'bayn',
          username,
          password,
          ssl: { ca, rejectUnauthorized: true },
          connectTimeout: '5 seconds',
          maxConnections: 1,
          applicationName: 'bayn-daily-scorecard',
          startupParameters: { default_transaction_read_only: 'on', statement_timeout: '25s' },
        }),
      ),
      // Short-lived CronJob pods can hit kube-router NetworkPolicy ipset sync for 1-3s at startup.
      Effect.retry({
        times: standbyStartupRetryTimes,
        schedule: standbyStartupRetrySchedule,
        while: (error) => isTransientConnectionCause(error),
      }),
    )
  }).pipe(
    Effect.mapError((cause) =>
      scorecardError('Read-only PAPER audit failed; check standby, CA and audit access', cause),
    ),
  )

export const readPaperDay = (session?: string, includeCuts = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const intradayAccountId = yield* Config.schema(AccountId, 'BAYN_AUDIT_ACCOUNT_ID').pipe(
      Effect.mapError((cause) => scorecardError('Invalid PAPER audit account binding', cause)),
    )
    if (auditRuntimeIssue !== null) return yield* scorecardError(auditRuntimeIssue, null)
    const date = session ?? accountTradingDate(utcInstantFromEpochMillis(yield* Clock.currentTimeMillis))
    const audit = yield* readStandbyAudit(fs, intradayAccountId, date, includeCuts)
    return { ...audit, daily: { intradayAccountId, date, strategyProtocol: audit.clocks?.strategyProtocol ?? null } }
  })

const readEvidence = (fs: FileSystem.FileSystem, options: Result.Result.Success<ReturnType<typeof parseOptions>>) =>
  Effect.gen(function* () {
    const coreDir = options['macro-core-dir']
    const canaryDir = options['macro-canary-dir']
    const v3Dir = options['macro-v3-dir']
    const equityKTrancheDir = options['equity-ktranche-dir']
    if (options.source.kind === 'directory') {
      const macroV3 = v3Dir === undefined ? undefined : yield* readOptionalDirectory(fs, v3Dir, 'macro V3')
      const equityKTranche =
        equityKTrancheDir === undefined
          ? undefined
          : yield* readOptionalDirectory(fs, equityKTrancheDir, 'equity K-tranche')
      return {
        intraday: yield* readDirectory(fs, options.source.directory, 'intraday audit'),
        macroCore: yield* readDirectory(fs, coreDir, 'macro ETF core'),
        macroCanary: yield* readDirectory(fs, canaryDir, 'macro canary'),
        ...(macroV3 === undefined ? {} : { macroV3 }),
        ...(equityKTranche === undefined ? {} : { equityKTranche }),
        daily: undefined,
      }
    }
    const { input, executionQuality, daily } = yield* readPaperDay(options.session)
    const macroV3 = v3Dir === undefined ? undefined : yield* readLatest(fs, v3Dir)
    const equityKTranche = equityKTrancheDir === undefined ? undefined : yield* readLatest(fs, equityKTrancheDir)
    return {
      intraday: [analyzeProfitability(input)],
      macroCore: yield* readLatest(fs, coreDir),
      macroCanary: yield* readLatest(fs, canaryDir),
      ...(macroV3 === undefined ? {} : { macroV3 }),
      ...(equityKTranche === undefined ? {} : { equityKTranche }),
      executionQuality,
      daily,
    }
  })

export const runScorecard = (args: readonly string[]) =>
  Effect.gen(function* () {
    if (args.length === 1 && args[0] === '--help') return yield* Console.log(usage)
    const options = yield* Effect.fromResult(parseOptions(args))
    const outputFormat =
      options.format ??
      (yield* Config.schema(format, 'BAYN_SCORECARD_FORMAT').pipe(
        Config.withDefault(OutputFormat.Markdown),
        Effect.mapError((cause) => scorecardError('Invalid BAYN_SCORECARD_FORMAT', cause)),
      ))
    const fs = yield* FileSystem.FileSystem
    const { daily, ...evidence } = yield* readEvidence(fs, options)
    const sip =
      options['sip-dir'] === undefined ? undefined : yield* readDirectory(fs, options['sip-dir'], 'SIP shadow')
    const qualification =
      options['qualification-file'] === undefined
        ? {}
        : { qualification: yield* readJson(fs, options['qualification-file'], 'qualification evidence') }
    const scorecard = yield* Effect.fromResult(
      buildScorecard(
        {
          ...evidence,
          ...qualification,
          ...(sip === undefined ? {} : { sip }),
        },
        daily,
      ),
    )
    const document =
      outputFormat === OutputFormat.Json
        ? yield* Effect.fromResult(renderScorecardJson(scorecard))
        : renderScorecardMarkdown(scorecard)
    const outputPath = options.output
    if (outputPath === undefined) return yield* Console.log(document)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const output = yield* fs.open(outputPath, fileOptions)
        yield* output.writeAll(new TextEncoder().encode(`${document}\n`))
        yield* output.sync
      }),
    ).pipe(Effect.mapError((cause) => scorecardError('Cannot write new scorecard output', cause)))
  })

import { validateReplayDatabaseTargets } from './intraday-replay/database-targets'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { validateBacktestSourceReceipt } from './intraday-replay/source'
import { OperationDeadlineClock } from './operation-timeout'
import { NodeRuntime, NodeServices } from '@effect/platform-node'
import {
  Cause,
  Chunk,
  Clock,
  Config,
  Data,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Path,
  Schema,
  Semaphore,
  Stdio,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'
import { PostgresClientLive } from './db/postgres-client'
import { WriterFenceLive } from './execution/writer-fence'
import { JournalLive } from './ledger'
import { IntentStoreLive } from './execution/intents/postgres'
import { BlockedCycleIntentStoreLive } from './execution/intents/blocked-cycle-postgres'
import { MutationStoreLive } from './execution/mutations/program'
import { ExecutionCycleClosureStoreLive } from './db/execution-cycle-closure-postgres'
import { PersistedCapitalGrantStoreLive } from './db/persisted-capital-grant'
import { canonicalHashV1Result, canonicalJsonV1Result, sha256 } from './hash'
import { operationalError, type OperationalError } from './errors'
import { prepareBacktest, runBacktest, type ReplayDatabaseConfig } from './intraday-replay/backtest'
import { JevClient, JevClientForModelLive } from './jev/client'
import { jevModel, retainedJevModelV49 } from './jev/contract'
import { JevResearchPolicy } from './jev/acceptance'
import type { NativeReplayPolicy } from './intraday-replay/native-policy'
import { momentumReplayProviders, type ReplayInferenceProviders } from './intraday-replay/inference-timing'
import { JevHttpClientLive } from './jev/http'
import { jevInstructions } from './jev/instructions'
import { ReplayBrokerFailure } from './intraday-replay/broker'
import { readEquityExecutionTape } from './intraday-replay/equity-execution-tape'
import { Sha256Schema, strictParseOptions } from './schemas'

const usage =
  'Usage: bayn-backtest --input <backtest.json> --arrivals <source.ndjson.gz> --source-receipt <receipt.json> --source-receipt-sha256 <trusted-hash> --output <new-directory> [--equity-execution-tape <tape.ndjson.gz>] | --instructions | --help'

export const measuredReplayProviderLayer = (
  policy: NativeReplayPolicy,
  timeoutMs: number,
  model: typeof jevModel | typeof retainedJevModelV49 = jevModel,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (policy === JevResearchPolicy.Momentum) return Layer.succeed(JevClient, momentumReplayProviders.jev)
      return JevClientForModelLive(yield* Config.Redacted('BAYN_JEV_API_KEY'), timeoutMs, model)
    }),
  )
export class BacktestCommandFailure extends Data.TaggedError('BacktestCommandFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const BacktestFailureSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.backtest-failure.v1'),
  completion: Schema.Literal('INCOMPLETE'),
  profitability: Schema.Literal('UNPROVEN'),
  runId: Sha256Schema,
  sourceManifestHash: Sha256Schema,
  reason: Schema.String.check(Schema.isMinLength(1)),
})
export const parseBacktestArgs = (args: readonly string[]) => {
  if (args.length === 1 && args[0] === '--help') return { _tag: 'Help' } as const
  if (args.length === 1 && args[0] === '--instructions') return { _tag: 'Instructions' } as const
  if (
    (args.length === 10 ||
      (args.length === 12 &&
        args[10] === '--equity-execution-tape' &&
        args[11] !== undefined &&
        args[11].trim().length > 0 &&
        !args[11].startsWith('--'))) &&
    args[0] === '--input' &&
    args[2] === '--arrivals' &&
    args[4] === '--source-receipt' &&
    args[6] === '--source-receipt-sha256' &&
    args[8] === '--output' &&
    args[1] !== undefined &&
    args[3] !== undefined &&
    args[5] !== undefined &&
    args[7] !== undefined &&
    /^[a-f0-9]{64}$/.test(args[7]) &&
    args[9] !== undefined &&
    [args[1], args[3], args[5], args[9]].every((value) => value.trim().length > 0 && !value.startsWith('--'))
  )
    return {
      _tag: 'Run',
      inputPath: args[1],
      arrivalsPath: args[3],
      sourceReceiptPath: args[5],
      sourceReceiptHash: args[7],
      outputPath: args[9],
      ...(args[11] === undefined ? {} : { equityExecutionTapePath: args[11] }),
    } as const
  return { _tag: 'Invalid' } as const
}
const print = (value: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    yield* Stream.run(Stream.make(`${value}\n`), stdio.stdout())
  })
export const hashBacktestPassLog = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const hash = createHash('sha256')
    yield* fs.stream(filePath).pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))))
    return hash.digest('hex')
  })
export const compressBacktestPass = (line: string) =>
  Effect.try({
    try: () => gzipSync(`${line}\n`, { level: 1 }),
    catch: (cause) =>
      operationalError({
        component: 'strategy',
        operation: 'replay-pass',
        message: 'Cannot compress execution pass',
        cause,
      }),
  })

const passLogEncoding = 'gzip-members-json-lines-order-execution-deltas-v1'
interface PassWithOrderHistory {
  readonly brokerState: {
    readonly orders: readonly {
      readonly order: { readonly brokerOrderId: string }
      readonly executions: Chunk.Chunk<unknown>
    }[]
  }
}

export const makeBacktestPassAppender = <E>(append: (bytes: Uint8Array) => Effect.Effect<void, E>) => {
  const retained = new Map<string, { readonly count: number; readonly last: unknown }>()
  const record = (pass: PassWithOrderHistory) =>
    Effect.gen(function* () {
      const orders = []
      for (const entry of pass.brokerState.orders) {
        const { order, executions } = entry
        const prior = retained.get(order.brokerOrderId)
        const executionStart = prior?.count ?? 0
        if (
          prior !== undefined &&
          (executions.length < prior.count || Chunk.getUnsafe(executions, prior.count - 1) !== prior.last)
        ) {
          return yield* operationalError({
            component: 'strategy',
            operation: 'replay-pass',
            message: `Execution history changed for ${order.brokerOrderId}`,
          })
        }
        orders.push({
          ...entry,
          executionStart,
          executions: Chunk.toReadonlyArray(Chunk.drop(executions, executionStart)),
        })
      }
      const line = yield* Effect.fromResult(
        canonicalJsonV1Result({
          ...pass,
          schemaVersion: 'bayn.backtest-pass.v1',
          brokerState: { ...pass.brokerState, orders },
        }),
      )
      yield* append(yield* compressBacktestPass(line))
      for (const { order, executions } of pass.brokerState.orders) {
        if (executions.length > 0)
          retained.set(order.brokerOrderId, { count: executions.length, last: Chunk.lastUnsafe(executions) })
      }
    }).pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'strategy',
          operation: 'replay-pass',
          message: 'Cannot retain execution pass',
          cause,
        }),
      ),
    )
  const verifyTerminalExecutionCounts = (
    orders: readonly { readonly order: { readonly brokerOrderId: string }; readonly executionCount: number }[],
  ) =>
    Effect.gen(function* () {
      const expected = new Map(
        orders.flatMap(({ order, executionCount }) =>
          executionCount === 0 ? [] : [[order.brokerOrderId, executionCount] as const],
        ),
      )
      for (const [orderId, { count }] of retained) {
        if (expected.get(orderId) !== count)
          return yield* new BacktestCommandFailure({
            message: `Terminal order evidence disagrees with the pass journal for ${orderId}`,
          })
        expected.delete(orderId)
      }
      if (expected.size !== 0)
        return yield* new BacktestCommandFailure({
          message: 'Pass journal is missing terminal order execution evidence',
        })
    })
  return { record, verifyTerminalExecutionCounts }
}

type BacktestReportSchemaVersion = Effect.Success<ReturnType<typeof runBacktest>>['schemaVersion']
type FinalizableBacktestReport = {
  readonly runId: string
  readonly completion: string
  readonly reportHash: string
  readonly jevInstructions: { readonly contentHash: string }
  readonly inference: {
    readonly providerDispatchCount: number
    readonly retainedCallCount: number
  }
  readonly schedule: { readonly passCount: number }
} & (
  | {
      readonly schemaVersion: 'bayn.backtest-report.v13'
      readonly brokerState: {
        readonly orders: readonly {
          readonly order: { readonly brokerOrderId: string }
          readonly executionCount: number
        }[]
      }
    }
  | {
      readonly schemaVersion: Exclude<BacktestReportSchemaVersion, 'bayn.backtest-report.v13'>
    }
)

const publishExclusiveFile = (targetPath: string, content: string, onPublished?: () => void) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (yield* fs.exists(targetPath))
      return yield* new BacktestCommandFailure({ message: `Refusing to overwrite existing output ${targetPath}` })
    const pendingPath = `${targetPath}.pending`
    let published = false
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* Effect.acquireRelease(fs.open(pendingPath, { flag: 'wx', mode: 0o600 }), () =>
          published ? Effect.void : fs.remove(pendingPath).pipe(Effect.ignore),
        )
        yield* file.writeAll(new TextEncoder().encode(content))
        yield* file.sync
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (yield* fs.exists(targetPath))
              return yield* new BacktestCommandFailure({
                message: `Refusing to overwrite existing output ${targetPath}`,
              })
            yield* fs.rename(pendingPath, targetPath)
            published = true
            onPublished?.()
          }),
        )
      }),
    )
  })

const writeBacktestFailure = (
  outputPath: string,
  runId: string,
  sourceManifestHash: string,
  cause: Cause.Cause<unknown>,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const pretty = Cause.pretty(cause)
    const failure = yield* Effect.fromResult(
      Schema.decodeUnknownResult(
        BacktestFailureSchema,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.backtest-failure.v1',
        completion: 'INCOMPLETE',
        profitability: 'UNPROVEN',
        runId,
        sourceManifestHash,
        reason: pretty.length > 0 ? pretty : 'Backtest command failed without a diagnostic cause',
      }),
    )
    const output = yield* Effect.fromResult(canonicalJsonV1Result(failure))
    yield* publishExclusiveFile(path.join(outputPath, 'failure.json'), `${output}\n`)
  })

// Once the fresh output directory is claimed, scope exit must leave either a committed report.json or failure.json.
export const executeBacktestOutcome = <Report extends FinalizableBacktestReport, E, R>(
  options: {
    readonly outputPath: string
    readonly runId: string
    readonly sourceManifestHash: string
    readonly inputText: string
    readonly sourceReceiptText: string
    readonly executablePath?: string
  },
  run: (context: {
    readonly passesPath: string
    readonly inferencePath: string
    readonly recordPass: (pass: PassWithOrderHistory) => Effect.Effect<void, OperationalError>
  }) => Effect.Effect<Report, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const reportPath = path.join(options.outputPath, 'report.json')
      let reportPublished = false
      yield* Effect.acquireRelease(fs.makeDirectory(options.outputPath, { mode: 0o700 }), (_dir, exit) => {
        if (reportPublished) return Effect.void
        if (Exit.isFailure(exit))
          return writeBacktestFailure(options.outputPath, options.runId, options.sourceManifestHash, exit.cause).pipe(
            Effect.orDie,
          )
        const error = new BacktestCommandFailure({
          message: 'Backtest output scope closed without committing a durable report',
        })
        return writeBacktestFailure(
          options.outputPath,
          options.runId,
          options.sourceManifestHash,
          Cause.fail(error),
        ).pipe(Effect.andThen(Effect.die(error)), Effect.orDie)
      })
      yield* fs.writeFileString(path.join(options.outputPath, 'input.json'), options.inputText, { flag: 'wx' })
      yield* fs.writeFileString(path.join(options.outputPath, 'source-receipt.json'), options.sourceReceiptText, {
        flag: 'wx',
      })
      const passesPath = path.join(options.outputPath, 'passes.ndjson.gz')
      const inferencePath = path.join(options.outputPath, 'inference-calls.ndjson')
      const passJournal = makeBacktestPassAppender((bytes) => fs.writeFile(passesPath, bytes, { flag: 'a' }))
      const report: FinalizableBacktestReport = yield* run({
        passesPath,
        inferencePath,
        recordPass: passJournal.record,
      })
      return yield* Effect.gen(function* () {
        if (report.schemaVersion === 'bayn.backtest-report.v13')
          yield* passJournal.verifyTerminalExecutionCounts(report.brokerState.orders)
        const passHash = yield* hashBacktestPassLog(passesPath)
        const { reportHash: _reportHash, ...reportBody } = report
        const executablePath = options.executablePath ?? (yield* path.fromFileUrl(new URL(import.meta.url)))
        const material = {
          ...reportBody,
          executableSha256: sha256(yield* fs.readFile(executablePath)),
          passLog: {
            file: 'passes.ndjson.gz',
            encoding: passLogEncoding,
            sha256: passHash,
            records: report.schedule.passCount,
          },
        }
        const output = yield* Effect.fromResult(
          canonicalJsonV1Result({
            ...material,
            reportHash: yield* Effect.fromResult(canonicalHashV1Result(material)),
          }),
        )
        yield* publishExclusiveFile(reportPath, `${output}\n`, () => {
          reportPublished = true
        })
        return {
          runId: report.runId,
          completion: report.completion,
          instructionsHash: report.jevInstructions.contentHash,
          providerDispatchCount: report.inference.providerDispatchCount,
          retainedCallCount: report.inference.retainedCallCount,
          reportPath,
        }
      }).pipe(Effect.withSpan('bayn.backtest.report-write'))
    }),
  )

const main = Effect.scoped(
  Effect.gen(function* () {
    const args = parseBacktestArgs(process.argv.slice(2))
    if (args._tag === 'Help') return yield* print(usage)
    if (args._tag === 'Instructions')
      return yield* print(
        JSON.stringify({
          document: jevInstructions,
          contentHash: yield* Effect.fromResult(canonicalHashV1Result(jevInstructions)),
        }),
      )
    if (args._tag === 'Invalid') return yield* new BacktestCommandFailure({ message: usage })
    const fs = yield* FileSystem.FileSystem
    const raw = yield* fs.readFileString(args.inputPath)
    const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(raw)
    const sourceReceiptText = yield* fs.readFileString(args.sourceReceiptPath)
    const sourceReceipt = yield* Effect.fromResult(
      validateBacktestSourceReceipt(sourceReceiptText, args.sourceReceiptHash),
    )
    const prepared = yield* Effect.fromResult(prepareBacktest(parsed, sourceReceipt))
    const sourceManifestHash = yield* Effect.fromResult(canonicalHashV1Result(prepared.input.source))
    const tapeReference = prepared.input.equityExecutionTape
    if ((tapeReference === undefined) !== (args.equityExecutionTapePath === undefined))
      return yield* new BacktestCommandFailure({
        message: 'An equity execution tape requires its declared content and file',
      })
    const tape =
      tapeReference === undefined || args.equityExecutionTapePath === undefined
        ? undefined
        : yield* readEquityExecutionTape(
            fs.stream(args.equityExecutionTapePath),
            tapeReference,
            prepared.equityExecutionTapeScope,
          )
    const databaseInput = yield* Config.all({
      postgresUrl: Config.Redacted('BAYN_BACKTEST_POSTGRES_URL'),
      tigerBeetleAddress: Config.String('BAYN_BACKTEST_TIGERBEETLE_ADDRESS'),
      tigerBeetleCluster: Config.schema(
        Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)),
        'BAYN_BACKTEST_TIGERBEETLE_CLUSTER_ID',
      ),
      tigerBeetleLedger: Config.Int('BAYN_BACKTEST_TIGERBEETLE_LEDGER'),
    })
    const databases: ReplayDatabaseConfig = {
      operationTimeoutMs: prepared.latencyStress?.registration.obligations.configuration.operationTimeoutMs ?? 30_000,
      postgres: { url: databaseInput.postgresUrl, tls: false, caPath: '/unused' },
      tigerBeetle: {
        clusterId: BigInt(databaseInput.tigerBeetleCluster),
        ledger: databaseInput.tigerBeetleLedger,
        replicaAddresses: [databaseInput.tigerBeetleAddress],
      },
    }
    yield* validateReplayDatabaseTargets(databases)
    const summary = yield* executeBacktestOutcome(
      {
        outputPath: args.outputPath,
        runId: prepared.runId,
        sourceManifestHash,
        inputText: raw,
        sourceReceiptText,
      },
      ({ inferencePath, recordPass }) =>
        Effect.gen(function* () {
          const inferenceWrite = yield* Semaphore.make(1)
          const base = Layer.mergeAll(WriterFenceLive, JournalLive(databases)).pipe(
            Layer.provideMerge(PostgresClientLive(databases)),
          )
          const stores = Layer.mergeAll(
            IntentStoreLive,
            BlockedCycleIntentStoreLive,
            MutationStoreLive,
            ExecutionCycleClosureStoreLive,
            PersistedCapitalGrantStoreLive,
          ).pipe(Layer.provideMerge(base))
          const deadlineClock = yield* Clock.clockWith(Effect.succeed)
          const execute = (liveProviders: ReplayInferenceProviders | null) =>
            runBacktest(
              prepared,
              args.arrivalsPath,
              databases,
              recordPass,
              (call) =>
                inferenceWrite.withPermit(
                  Effect.fromResult(canonicalJsonV1Result(call)).pipe(
                    Effect.flatMap((line) => fs.writeFileString(inferencePath, `${line}\n`, { flag: 'a' })),
                    Effect.mapError(
                      (cause) =>
                        new ReplayBrokerFailure({ message: 'Cannot retain provider inference receipt', cause }),
                    ),
                  ),
                ),
              liveProviders,
              tape,
            )
          const replay =
            prepared.input.inference.mode === 'retained-responses' || !prepared.requiresInference
              ? execute(null)
              : Effect.gen(function* () {
                  const proxy = yield* Config.NonEmptyString('BAYN_EGRESS_PROXY')
                  const model = prepared.protocol.model
                  if (model !== jevModel && model !== retainedJevModelV49)
                    return yield* new BacktestCommandFailure({
                      message: 'Measured replay does not support this Jev model',
                    })
                  return yield* Effect.gen(function* () {
                    return yield* execute({ jev: yield* JevClient })
                  }).pipe(
                    // @effect-diagnostics-next-line strictEffectProvide:off -- this CLI scope acquires providers only for explicitly measured runs
                    Effect.provide(
                      measuredReplayProviderLayer(
                        prepared.input.policy,
                        prepared.protocol.inferenceValidityMs,
                        model,
                      ).pipe(Layer.provide(JevHttpClientLive(proxy))),
                    ),
                  )
                })
          return yield* replay.pipe(
            // @effect-diagnostics-next-line strictEffectProvide:off -- isolated replay command owns its database and virtual clock resources
            Effect.provide(Layer.mergeAll(stores, TestClock.layer())),
            Effect.provideService(OperationDeadlineClock, deadlineClock),
          )
        }),
    )
    yield* print(JSON.stringify(summary))
  }),
)
export const backtestCommand = main.pipe(
  Effect.tapCause(Effect.logError),
  // @effect-diagnostics-next-line strictEffectProvide:off -- command entry point owns platform resources
  Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
)

if (import.meta.main) NodeRuntime.runMain(backtestCommand, { disableErrorReporting: true })

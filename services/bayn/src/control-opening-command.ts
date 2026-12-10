import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, FileSystem, Layer, Logger, Result, Schema, Stdio, Stream } from 'effect'

import { loadApplicationPlan, type ApplicationPlan } from './application-plan'
import { embeddedBuildMetadata, type EmbeddedBuildMetadata } from './build'
import { alpacaHttpLayer } from './broker/alpaca/http'
import { layer as brokerReadLayer, mapHttpAcquisitionError } from './broker/alpaca/session'
import {
  configuredCapitalActivation,
  readBoundCapitalActivationGeneration,
  validateResearchCapitalRiskPolicy,
  type ConfiguredCapitalActivation,
} from './composition/capital-activation'
import { makeAuthorityPostgres } from './db/execution-store/authority-shared'
import { AuthorityGenerationStore, type AuthorityGenerationStoreShape } from './db/execution-store/contract'
import { ExecutionStoreLive } from './db/execution-store'
import { makeObserveAuthorityInterpreter } from './db/execution-store/observe-authority'
import { PostgresClientLive } from './db/postgres-client'
import type { OperationalError } from './errors'
import { WriterFenceLive } from './execution/writer-fence'
import { resolveExecutionRiskPolicy } from './execution/risk-policy'
import { sha256 } from './hash'
import { ControlStudyPlanSchema } from './intraday-replay/control-binding'
import {
  captureControlStudyOpening,
  retainControlStudyOpening,
  verifyControlOpeningRuntime,
  verifyControlStudyOpeningPreflight,
} from './intraday-replay/control-opening'
import { ControlStudyFailure } from './intraday-replay/control-portfolio'
import { defaultJevProtocolDocument } from './jev/protocol'
import { JournalLive } from './ledger'
import { runOnce, type ReconciliationPassError, type ReconciliationPassResult } from './reconciler'
import { strictParseOptions } from './schemas'
import { currentUtcInstant } from './time'

export const controlOpeningUsage =
  'Usage: bayn-control-opening --plan <json> --plan-sha256 <sha256> (--output <new-private-directory> | --check) | --help'

export type ControlOpeningCommand =
  | { readonly _tag: 'Help' }
  | { readonly _tag: 'Check'; readonly planPath: string; readonly planHash: string }
  | { readonly _tag: 'Capture'; readonly planPath: string; readonly planHash: string; readonly outputPath: string }

export const parseControlOpeningArgs = (
  args: readonly string[],
): Result.Result<ControlOpeningCommand, ControlStudyFailure> => {
  if (args.length === 1 && args[0] === '--help') return Result.succeed({ _tag: 'Help' })
  const invalid = Result.fail(new ControlStudyFailure({ message: controlOpeningUsage }))
  let planPath: string | undefined
  let planHash: string | undefined
  let outputPath: string | undefined
  let check = false
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === '--check') {
      if (check) return invalid
      check = true
      continue
    }
    const value = args[index + 1]
    if (value === undefined || value.trim() === '' || value.startsWith('--')) return invalid
    index++
    if (flag === '--plan') {
      if (planPath !== undefined) return invalid
      planPath = value
    } else if (flag === '--plan-sha256') {
      if (planHash !== undefined) return invalid
      planHash = value
    } else if (flag === '--output') {
      if (outputPath !== undefined) return invalid
      outputPath = value
    } else {
      return invalid
    }
  }
  if (planPath === undefined || planHash === undefined || !/^[a-f0-9]{64}$/.test(planHash)) return invalid
  if (check && outputPath === undefined) return Result.succeed({ _tag: 'Check', planPath, planHash })
  if (!check && outputPath !== undefined) return Result.succeed({ _tag: 'Capture', planPath, planHash, outputPath })
  return invalid
}

export type ReadOnlyAuthorityStore = Pick<
  AuthorityGenerationStoreShape,
  'readAuthorityState' | 'readResearchAuthorityGeneration'
>

export interface ControlOpeningCaptureDependencies {
  readonly authority: ReadOnlyAuthorityStore
  readonly reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError>
  readonly now: Effect.Effect<string>
}

const readOnlyAuthorityPostgresLayer = (config: ApplicationPlan['config']) =>
  PostgresClientLive(config, {
    maxConnections: 1,
    applicationName: 'bayn-control-opening-check',
    readOnly: true,
  })

const captureRuntimeLayer = (config: ApplicationPlan['config']) => {
  const postgres = PostgresClientLive(config)
  const fence = WriterFenceLive.pipe(Layer.provide(postgres))
  const persistence = ExecutionStoreLive(config).pipe(
    Layer.provideMerge(fence),
    Layer.provide(JournalLive(config)),
    Layer.provideMerge(postgres),
  )
  const broker = brokerReadLayer(config.alpaca).pipe(
    Layer.provide(mapHttpAcquisitionError(config.alpaca, alpacaHttpLayer(config.alpaca))),
  )
  return Layer.merge(persistence, broker)
}

type ReadOnlyAuthorityRuntimeError = Layer.Error<ReturnType<typeof readOnlyAuthorityPostgresLayer>> | Cause.TimeoutError
type CaptureRuntimeError = Layer.Error<ReturnType<typeof captureRuntimeLayer>> | Cause.TimeoutError

const defaultWithReadOnlyAuthority = <A, E>(
  application: ApplicationPlan,
  use: (authority: ReadOnlyAuthorityStore) => Effect.Effect<A, E>,
): Effect.Effect<A, E | ReadOnlyAuthorityRuntimeError, FileSystem.FileSystem> => {
  const { config } = application
  return Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const authority = makeObserveAuthorityInterpreter(sql, makeAuthorityPostgres(sql), config.alpaca.identity)
    return yield* use(authority)
  }).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off -- read-only check owns and closes its single read-only PostgreSQL client
    Effect.provide(readOnlyAuthorityPostgresLayer(config)),
    Effect.timeout(config.operationTimeoutMs),
  )
}

const defaultWithCaptureRuntime = <A, E>(
  application: ApplicationPlan,
  use: (runtime: ControlOpeningCaptureDependencies) => Effect.Effect<A, E>,
): Effect.Effect<A, E | CaptureRuntimeError, FileSystem.FileSystem> => {
  const { config } = application
  return Effect.gen(function* () {
    const authority = yield* AuthorityGenerationStore
    const context = yield* Effect.context<Effect.Services<typeof runOnce>>()
    return yield* use({
      authority,
      reconcile: runOnce.pipe(Effect.provideContext(context)),
      now: currentUtcInstant,
    })
  }).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off -- capture owns and closes its native reconciliation clients before publishing files
    Effect.provide(captureRuntimeLayer(config)),
    Effect.timeout(config.operationTimeoutMs),
  )
}

export interface ControlOpeningCommandDependencies {
  readonly embeddedBuild?: EmbeddedBuildMetadata | undefined
  readonly loadApplication?: Effect.Effect<ApplicationPlan, OperationalError>
  readonly withReadOnlyAuthority?: <A, E>(
    application: ApplicationPlan,
    use: (authority: ReadOnlyAuthorityStore) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ReadOnlyAuthorityRuntimeError, FileSystem.FileSystem>
  readonly withCaptureRuntime?: <A, E>(
    application: ApplicationPlan,
    use: (runtime: ControlOpeningCaptureDependencies) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | CaptureRuntimeError, FileSystem.FileSystem>
}

const readBoundGeneration = (
  application: ApplicationPlan,
  configured: ConfiguredCapitalActivation,
  authority: ReadOnlyAuthorityStore,
) =>
  readBoundCapitalActivationGeneration(
    application,
    configured.request,
    configured.buildContinuation,
    configured.buildLineage,
    authority,
  ).pipe(Effect.map((generation) => generation.generationHash))

export const runControlOpeningCommand = (args: readonly string[], dependencies?: ControlOpeningCommandDependencies) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const print = (value: string) => Stream.run(Stream.make(`${value}\n`), stdio.stdout())
    const command = yield* Effect.fromResult(parseControlOpeningArgs(args))
    if (command._tag === 'Help') return yield* print(controlOpeningUsage)
    const { planPath, planHash } = command
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(planPath)
    if (sha256(text) !== planHash) return yield* new ControlStudyFailure({ message: 'Frozen plan hash differs' })
    const frozen = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ControlStudyPlanSchema),
      strictParseOptions,
    )(text)
    const embeddedBuild =
      dependencies !== undefined && 'embeddedBuild' in dependencies ? dependencies.embeddedBuild : embeddedBuildMetadata
    if (embeddedBuild === undefined)
      return yield* new ControlStudyFailure({
        message: 'Opening capture requires the deployed embedded production build',
      })
    const application = yield* dependencies?.loadApplication ?? loadApplicationPlan
    const { config } = application
    const configured = yield* Effect.fromResult(configuredCapitalActivation(application))
    if (configured === null)
      return yield* new ControlStudyFailure({
        message: 'Opening capture requires the existing sealed candidate request',
      })
    yield* validateResearchCapitalRiskPolicy(application, configured.request)
    const policy = yield* Effect.fromResult(
      resolveExecutionRiskPolicy(
        config.alpaca.expectedAccountId,
        defaultJevProtocolDocument.universe,
        config.alpaca.environment,
        configured.request.riskPolicyHash,
      ),
    )
    const { verification: _verification, ...build } = config.build
    const runtime = {
      broker: config.alpaca.identity,
      requestHash: configured.request.requestHash,
      build,
      policy,
    }
    // Reject another account, request, build or policy before acquiring external resources.
    yield* Effect.fromResult(verifyControlOpeningRuntime(frozen, runtime))
    if (command._tag === 'Check') {
      const withReadOnlyAuthority = dependencies?.withReadOnlyAuthority ?? defaultWithReadOnlyAuthority
      const preflight = yield* withReadOnlyAuthority(application, (authority) =>
        verifyControlStudyOpeningPreflight(frozen, runtime, {
          readBoundGeneration: readBoundGeneration(application, configured, authority),
        }),
      )
      yield* print(
        JSON.stringify({
          schemaVersion: 'bayn.control-opening-check.v1',
          planSha256: planHash,
          brokerIdentityHash: preflight.brokerIdentityHash,
          requestHash: preflight.requestHash,
          authorityGenerationHash: preflight.authorityGenerationHash,
          claims:
            'Read-only runtime and bound-authority check only; performs no broker orders, reconciliation, filesystem reservation or opening receipt; actual capture re-checks authority at capture time',
        }),
      )
      return
    }
    const withCaptureRuntime = dependencies?.withCaptureRuntime ?? defaultWithCaptureRuntime
    const capture = withCaptureRuntime(application, ({ authority, reconcile, now }) =>
      captureControlStudyOpening(frozen, runtime, {
        readBoundGeneration: readBoundGeneration(application, configured, authority),
        reconcile,
        now,
      }),
    )
    const result = yield* retainControlStudyOpening(command.outputPath, planHash, capture)
    yield* print(JSON.stringify(result))
  })

if (import.meta.main) {
  const args = process.argv.slice(2)
  const parsed = parseControlOpeningArgs(args)
  const failureMessage =
    Result.isSuccess(parsed) && parsed.success._tag === 'Check'
      ? 'Opening preflight check failed'
      : 'Opening capture failed; no receipt means incomplete capture'
  NodeRuntime.runMain(
    runControlOpeningCommand(args).pipe(
      Effect.tapCause((cause) => Effect.logError(failureMessage, cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- process entry point owns file and output services
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )
}

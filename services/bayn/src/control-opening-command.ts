import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, FileSystem, Layer, Logger, type Result, Schema, Stdio, Stream } from 'effect'

import { loadApplicationPlan, type ApplicationPlan } from './application-plan'
import { embeddedBuildMetadata } from './build'
import { alpacaHttpLayer } from './broker/alpaca/http'
import { layer as brokerReadLayer, mapHttpAcquisitionError } from './broker/alpaca/session'
import {
  configuredCapitalActivation,
  readBoundCapitalActivationGeneration,
  validateResearchCapitalRiskPolicy,
} from './composition/capital-activation'
import { postedOpeningCashFees } from './db/fee-posting'
import { makeAuthorityPostgres } from './db/execution-store/authority-shared'
import { AuthorityGenerationStore, type AuthorityGenerationStoreShape } from './db/execution-store/contract'
import { ExecutionStoreLive } from './db/execution-store'
import { makeObserveAuthorityInterpreter } from './db/execution-store/observe-authority'
import { PostgresClientLive } from './db/postgres-client'
import { WriterFenceLive } from './execution/writer-fence'
import { strategyExecutionRiskPolicy } from './execution/risk-policy'
import { sha256 } from './hash'
import { ControlStudyPlanSchema } from './intraday-replay/control-binding'
import {
  captureControlStudyOpening,
  retainControlStudyOpening,
  verifyControlOpeningRuntime,
  verifyControlStudyOpeningPreflight,
} from './intraday-replay/control-opening'
import { ControlStudyFailure } from './intraday-replay/control-portfolio'
import { JournalLive } from './ledger'
import { runOnce } from './reconciler'
import { strictParseOptions } from './schemas'
import { currentUtcInstant } from './time'

export const controlOpeningUsage =
  'Usage: bayn-control-opening --plan <json> --plan-sha256 <sha256> (--output <new-private-directory> | --check) | --help'

export const resolveControlOpeningRuntime = (
  application: ApplicationPlan,
  configured: NonNullable<Result.Result.Success<ReturnType<typeof configuredCapitalActivation>>>,
) =>
  Effect.gen(function* () {
    const { config } = application
    yield* validateResearchCapitalRiskPolicy(application, configured.request)
    const policy = yield* Effect.fromResult(
      strategyExecutionRiskPolicy(
        config.alpaca.expectedAccountId,
        application.strategy,
        config.alpaca.environment,
        configured.request.riskPolicyHash,
      ),
    )
    const { verification: _verification, ...build } = config.build
    return {
      broker: config.alpaca.identity,
      requestHash: configured.request.requestHash,
      build,
      policy,
    }
  })

export const runControlOpeningCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const print = (value: string) => Stream.run(Stream.make(`${value}\n`), stdio.stdout())
    if (args.length === 1 && args[0] === '--help') return yield* print(controlOpeningUsage)
    const [planFlag, planPath, hashFlag, planHash, modeFlag, outputPath] = args
    const check = args.length === 5 && modeFlag === '--check'
    const captureMode =
      args.length === 6 &&
      modeFlag === '--output' &&
      outputPath !== undefined &&
      outputPath.trim() !== '' &&
      !outputPath.startsWith('--')
    if (
      (!check && !captureMode) ||
      planFlag !== '--plan' ||
      hashFlag !== '--plan-sha256' ||
      planPath === undefined ||
      planPath.trim() === '' ||
      planPath.startsWith('--') ||
      planHash === undefined ||
      !/^[a-f0-9]{64}$/.test(planHash)
    )
      return yield* new ControlStudyFailure({ message: controlOpeningUsage })
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(planPath)
    if (sha256(text) !== planHash) return yield* new ControlStudyFailure({ message: 'Frozen plan hash differs' })
    const frozen = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ControlStudyPlanSchema),
      strictParseOptions,
    )(text)
    if (embeddedBuildMetadata === undefined)
      return yield* new ControlStudyFailure({
        message: 'Opening capture requires the deployed embedded production build',
      })
    const application = yield* loadApplicationPlan
    const { config } = application
    const configured = yield* Effect.fromResult(configuredCapitalActivation(application))
    if (configured === null)
      return yield* new ControlStudyFailure({
        message: 'Opening capture requires the existing sealed candidate request',
      })
    const runtime = yield* resolveControlOpeningRuntime(application, configured)
    // Reject another account, request, build or policy before acquiring external resources.
    yield* Effect.fromResult(verifyControlOpeningRuntime(frozen, runtime))
    const readBoundGeneration = (
      authority: Pick<AuthorityGenerationStoreShape, 'readAuthorityState' | 'readResearchAuthorityGeneration'>,
    ) =>
      readBoundCapitalActivationGeneration(
        application,
        configured.request,
        configured.buildContinuation,
        configured.buildLineage,
        authority,
      ).pipe(Effect.map((generation) => generation.generationHash))
    if (check) {
      const readOnlyPostgres = PostgresClientLive(config, {
        maxConnections: 1,
        applicationName: 'bayn-control-opening-check',
        readOnly: true,
      })
      const preflight = yield* Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const authority = makeObserveAuthorityInterpreter(sql, makeAuthorityPostgres(sql), config.alpaca.identity)
        return yield* verifyControlStudyOpeningPreflight(frozen, runtime, {
          readBoundGeneration: readBoundGeneration(authority),
        })
      }).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- read-only check owns and closes its single read-only PostgreSQL client
        Effect.provide(readOnlyPostgres),
        Effect.timeout(config.operationTimeoutMs),
      )
      return yield* print(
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
    }
    if (outputPath === undefined) return yield* new ControlStudyFailure({ message: controlOpeningUsage })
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
    const capture = Effect.gen(function* () {
      const authority = yield* AuthorityGenerationStore
      const sql = yield* PgClient.PgClient
      return yield* captureControlStudyOpening(frozen, runtime, {
        readPostedCashFees: (account, observedAt) => postedOpeningCashFees(sql, account, observedAt),
        readBoundGeneration: readBoundGeneration(authority),
        reconcile: runOnce,
        now: currentUtcInstant,
      })
    }).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- capture owns and closes its native reconciliation clients before publishing files
      Effect.provide(Layer.merge(persistence, broker)),
      Effect.timeout(config.operationTimeoutMs),
    )
    const result = yield* retainControlStudyOpening(outputPath, planHash, capture)
    yield* print(JSON.stringify(result))
  })

if (import.meta.main) {
  const args = process.argv.slice(2)
  const isCheck = args.length === 5 && args[4] === '--check'
  NodeRuntime.runMain(
    runControlOpeningCommand(args).pipe(
      Effect.tapCause((cause) =>
        Effect.logError(
          isCheck ? 'Opening preflight check failed' : 'Opening capture failed; no receipt means incomplete capture',
          cause,
        ),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- process entry point owns file and output services
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )
}

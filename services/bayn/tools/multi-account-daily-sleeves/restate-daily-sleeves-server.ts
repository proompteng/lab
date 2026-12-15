import { createServer } from 'node:http2'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import * as restate from '@restatedev/restate-sdk'
import { Clock, Config, Data, Effect, FileSystem, Layer, Logger, Result, Schema, Scope } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

import { embeddedBuildMetadata } from '@/src/build'
import { initializeErrorTracking, reportTerminalFailure } from '@/src/error-tracking'
import { acquireRestateHttp2Server } from '@/src/restate/restate-http2-server'
import { decodeRestateRequestIdentityKeys } from '@/src/restate/restate-identity'
import { InternalHttpOriginSchema } from '@/src/restate/restate-invocation-client'
import { acquireRestateTelemetry, currentOpenTelemetryParentSpan } from '@/src/restate/restate-telemetry'
import { GitSourceRevisionSchema, NonNegativeIntegerSchema, UtcSourceTimestampSchema } from '@/src/schemas'
import { utcInstantFromEpochMillis } from '@/src/time'
import { makeConfiguredTelemetryRuntimeLayer, telemetryRuntimeConfig } from '@/src/telemetry'
import { AccountId, makeRunnerAlpaca } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import {
  readSnapshot,
  verifyPaperOpeningWindow,
  type PaperOpeningWindow,
} from '@/tools/macro-canary-runner/paper-rebalance'
import { nyTime, type Window } from '@/tools/macro-canary-runner/market'
import {
  observePaperExecution,
  unresolvedPaperExecution,
  type PaperExecutionBinding,
  type PaperExecutionObservation,
} from '@/tools/multi-account-daily-sleeves/paper-execution-observation'

import { cents } from '@/tools/macro-canary-runner/planner'
import { planMacroCanaryRebalance, submitMacroCanaryOrder } from '@/tools/macro-canary-runner/runner'
import { runRebalance as runMacroCoreRebalance } from '@/tools/macro-etf-core-runner/runner'
import {
  baynDailySleevesName,
  makeBaynDailySleeves,
  type DailySleevesRuntime,
  type PlannedSleeveResult,
  type ScorecardRecord,
  type SleeveReceiptRecord,
  type SubmittedOrderResult,
  type VerifiedWindowResult,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'
import { planMacroV3RebalanceRun, submitMacroV3Order } from '@/tools/multi-account-daily-sleeves/runner'
import { shadowBars, shadowCloses, shadowCalendar } from './intraday-shadow/market'
import { shadowAuditQuotes, shadowQuotes } from './intraday-shadow/quotes'
import { makeIntradayShadow } from './intraday-shadow/runtime'
import { runScorecard } from '@/tools/reports/scorecard/runner'

export class DailySleevesServerError extends Data.TaggedError('DailySleevesServerError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const dailySleevesServerConfig = Config.all({
  port: Config.Port('PORT').pipe(Config.withDefault(9080)),
  sourceRevision:
    embeddedBuildMetadata === undefined
      ? Config.schema(GitSourceRevisionSchema, 'BAYN_CODE_REVISION')
      : Config.succeed(embeddedBuildMetadata.sourceRevision),
  identityKeys: Config.NonEmptyString('RESTATE_REQUEST_IDENTITY_KEYS'),
  ingressOrigin: Config.schema(InternalHttpOriginSchema, 'RESTATE_INGRESS_ORIGIN').pipe(
    Config.withDefault('http://restate.restate.svc.cluster.local:8080'),
  ),
  macroCoreAccountId: Config.schema(AccountId, 'BAYN_MACRO_CORE_ALPACA_ACCOUNT_ID'),
  macroCanaryAccountId: Config.schema(AccountId, 'BAYN_MACRO_CANARY_ALPACA_ACCOUNT_ID'),
})

const runnerLayer = Layer.mergeAll(NodeFileSystem.layer, FetchHttpClient.layer, Logger.layer([Logger.consoleJson]))

const formatError = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message
  if (cause !== null && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { readonly message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(cause)
}

const runWithLayer = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | HttpClient.HttpClient | Scope.Scope>,
  signal: AbortSignal,
): Promise<A> => {
  const parent = currentOpenTelemetryParentSpan()
  const provided = effect.pipe(
    Effect.scoped,
    // @effect-diagnostics-next-line strictEffectProvide:off -- Restate step owns isolated runner resources
    Effect.provide(runnerLayer),
  )
  return Effect.runPromise(parent === undefined ? provided : provided.pipe(Effect.withParentSpan(parent)), { signal })
}

const sleeveBudgetUsd = '10000'
const paperOpeningWindow = (window: Window): PaperOpeningWindow & { readonly executionCloseAt?: string } => {
  const session = window.sessions.find(({ date }) => date === window.executionDate)
  return {
    executionDate: window.executionDate,
    executionOpenAt: window.executionOpenAt,
    lastCloseAt: window.lastCloseAt,
    ...(session === undefined
      ? {}
      : { executionCloseAt: utcInstantFromEpochMillis(nyTime(session.date, session.close)) }),
  }
}

const verifyOpening = (
  sleeve: 'CORE' | 'CANARY',
  accountId: string,
  planned: Extract<PlannedSleeveResult, { readonly ok: true }>,
  signal: AbortSignal,
): Promise<VerifiedWindowResult> =>
  runWithLayer(
    makeRunnerAlpaca(sleeve, Mode.PaperSubmit, true, accountId).pipe(
      Effect.flatMap(({ alpaca }) =>
        verifyPaperOpeningWindow({
          alpaca,
          snapshot: planned.snapshot,
          window: planned.window,
          orders: planned.orders,
          capitalBudgetCents: cents(sleeveBudgetUsd),
        }),
      ),
    ),
    signal,
  ).then(
    ({ dispatchDeadline }) => ({ ok: true, dispatchDeadline }),
    (cause: unknown) => ({ ok: false, error: formatError(cause) }),
  )

export const readPaperExecution = (
  sleeve: 'CORE' | 'CANARY',
  expectedAccountId: string,
  binding: PaperExecutionBinding,
) =>
  Effect.gen(function* () {
    if (binding.accountId !== expectedAccountId)
      return unresolvedPaperExecution(
        binding,
        utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
        'Retained plan account differs from the configured sleeve account',
      )
    // Shadow capability only reads the already bound PAPER account. It never invokes submit or changes an order.
    const { alpaca } = yield* makeRunnerAlpaca(sleeve, Mode.Shadow, true)
    const history = yield* alpaca.orders(binding.signalCloseAt)
    const snapshot = yield* readSnapshot(alpaca, expectedAccountId)
    return observePaperExecution(binding, snapshot, history, utcInstantFromEpochMillis(yield* Clock.currentTimeMillis))
  }).pipe(
    Effect.timeout('12 seconds'),
    Effect.catchTag('TimeoutError', () =>
      Effect.fail(
        new DailySleevesServerError({ message: 'Paper execution observation exceeded its 12-second deadline' }),
      ),
    ),
    Effect.catch((cause) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => unresolvedPaperExecution(binding, utcInstantFromEpochMillis(now), formatError(cause))),
      ),
    ),
  )

const makeLiveDailySleevesRuntime = (accounts: {
  readonly sourceRevision: string
  readonly macroCoreAccountId: string
  readonly macroCanaryAccountId: string
}): DailySleevesRuntime => ({
  sourceRevision: accounts.sourceRevision,
  runCore: async (signal): Promise<SleeveReceiptRecord> => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-macro-core-'))
    const ranAt = new Date().toISOString()
    try {
      const receipt = await runWithLayer(
        runMacroCoreRebalance([
          '--mode',
          'shadow',
          '--profile',
          'F4',
          '--exclude-symbols',
          '',
          '--capital-budget-usd',
          sleeveBudgetUsd,
          '--output',
          join(dir, 'receipt.json'),
        ]),
        signal,
      )
      return { ok: true, phase: 'completed', ranAt, receipt }
    } catch (cause) {
      return { ok: false, phase: 'failed', ranAt, error: formatError(cause) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  canary: {
    observeExecution: (binding, signal): Promise<PaperExecutionObservation> =>
      runWithLayer(readPaperExecution('CANARY', accounts.macroCanaryAccountId, binding), signal),
    plan: async (bootstrapEmptyBook, signal): Promise<PlannedSleeveResult> => {
      const ranAt = new Date().toISOString()
      try {
        const planned = await runWithLayer(
          planMacroCanaryRebalance(
            [
              '--mode',
              'paper-submit',
              '--confirm-paper-account',
              accounts.macroCanaryAccountId,
              ...(bootstrapEmptyBook ? ['--bootstrap-empty-book'] : []),
              '--capital-budget-usd',
              sleeveBudgetUsd,
              '--output',
              'restate-state',
            ],
            TimeInForce.ImmediateOrCancel,
          ),
          signal,
        )
        return {
          ok: true,
          ranAt,
          receipt: planned.receipt,
          planSha256: planned.receipt.planSha256,
          blocked: planned.receipt.plan.blocked,
          orders: planned.receipt.plan.orders.map(({ request }) => request),
          snapshot: planned.snapshot,
          window: paperOpeningWindow(planned.window),
        }
      } catch (cause) {
        return { ok: false, ranAt, error: formatError(cause) }
      }
    },
    verifyWindow: (planned, signal) => verifyOpening('CANARY', accounts.macroCanaryAccountId, planned, signal),
    submitOrder: async (request, dispatchDeadline, signal): Promise<SubmittedOrderResult> => {
      try {
        const ack = await runWithLayer(
          submitMacroCanaryOrder({
            confirmPaperAccount: accounts.macroCanaryAccountId,
            request,
            dispatchDeadline,
          }),
          signal,
        )
        return { ok: true, ack }
      } catch (cause) {
        return { ok: false, error: formatError(cause) }
      }
    },
  },
  v3: {
    observeExecution: (binding, signal): Promise<PaperExecutionObservation> =>
      runWithLayer(readPaperExecution('CORE', accounts.macroCoreAccountId, binding), signal),
    plan: async (bootstrapEmptyBook, signal): Promise<PlannedSleeveResult> => {
      const ranAt = new Date().toISOString()
      try {
        const planned = await runWithLayer(
          planMacroV3RebalanceRun(
            [
              '--mode',
              'paper-submit',
              '--confirm-paper-account',
              accounts.macroCoreAccountId,
              ...(bootstrapEmptyBook ? ['--bootstrap-empty-book'] : []),
              '--exclude-symbols',
              '',
              '--capital-budget-usd',
              sleeveBudgetUsd,
              '--output',
              'restate-state',
            ],
            TimeInForce.ImmediateOrCancel,
          ),
          signal,
        )
        return {
          ok: true,
          ranAt,
          receipt: planned.receipt,
          planSha256: planned.receipt.planSha256,
          blocked: planned.receipt.plan.blocked,
          orders: planned.receipt.plan.orders.map(({ request }) => request),
          snapshot: planned.snapshot,
          window: paperOpeningWindow(planned.window),
        }
      } catch (cause) {
        return { ok: false, ranAt, error: formatError(cause) }
      }
    },
    verifyWindow: (planned, signal) => verifyOpening('CORE', accounts.macroCoreAccountId, planned, signal),
    submitOrder: async (request, dispatchDeadline, signal): Promise<SubmittedOrderResult> => {
      try {
        const ack = await runWithLayer(
          submitMacroV3Order({
            confirmPaperAccount: accounts.macroCoreAccountId,
            request,
            dispatchDeadline,
          }),
          signal,
        )
        return { ok: true, ack }
      } catch (cause) {
        return { ok: false, error: formatError(cause) }
      }
    },
  },
  runScorecard: async (receipts, signal): Promise<ScorecardRecord> => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-scorecard-'))
    const ranAt = new Date().toISOString()
    try {
      const coreDir = join(dir, 'core')
      const canaryDir = join(dir, 'canary')
      const v3Dir = join(dir, 'macro-v3')
      await Promise.all([mkdir(coreDir), mkdir(canaryDir), mkdir(v3Dir)])
      if (receipts.core !== undefined) await writeFile(join(coreDir, 'latest.json'), JSON.stringify(receipts.core))
      if (receipts.canary !== undefined)
        await writeFile(join(canaryDir, 'latest.json'), JSON.stringify(receipts.canary))
      if (receipts.v3 !== undefined) await writeFile(join(v3Dir, 'latest.json'), JSON.stringify(receipts.v3))
      const outputPath = join(dir, 'scorecard.json')
      await runWithLayer(
        runScorecard([
          '--postgres',
          ...(receipts.sessionDate === undefined ? [] : ['--session', receipts.sessionDate]),
          '--macro-core-dir',
          coreDir,
          '--macro-canary-dir',
          canaryDir,
          '--macro-v3-dir',
          v3Dir,
          '--format',
          'json',
          '--output',
          outputPath,
        ]),
        signal,
      )
      const scorecard = JSON.parse(await readFile(outputPath, 'utf8')) as unknown
      return { ok: true, ranAt, scorecard }
    } catch (cause) {
      return { ok: false, ranAt, error: formatError(cause) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
})

const scheduleBootstrapAttempts = 24
const scheduleBootstrapInterval = '5 seconds'
const decodeScheduleBootstrapAcknowledgement = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      sourceRevision: GitSourceRevisionSchema,
      scheduledFor: UtcSourceTimestampSchema,
      delayMs: NonNegativeIntegerSchema,
      alreadyArmed: Schema.Boolean,
    }),
  ),
)

export const bootstrapSchedule = (
  ingressOrigin: string,
  sourceRevision: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
) =>
  Effect.gen(function* () {
    const url = `${ingressOrigin}/${baynDailySleevesName}/daily/ensureScheduled`
    for (let attempt = 1; attempt <= scheduleBootstrapAttempts; attempt++) {
      const outcome = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          })
          const text = await response.text()
          return { ok: response.ok, status: response.status, text }
        },
        catch: (cause) => new DailySleevesServerError({ message: formatError(cause), cause }),
      }).pipe(Effect.result)
      // A rollout can route an early HTTP 200 to the previous deployment before registration switches over.
      const acknowledgement =
        Result.isSuccess(outcome) && outcome.success.ok
          ? decodeScheduleBootstrapAcknowledgement(outcome.success.text)
          : null
      if (
        acknowledgement !== null &&
        Result.isSuccess(acknowledgement) &&
        acknowledgement.success.sourceRevision === sourceRevision
      ) {
        yield* Effect.logInfo('BaynDailySleeves recurring schedule armed via Restate', {
          attempt,
          ...acknowledgement.success,
        })
        return
      }
      const detail = Result.isFailure(outcome)
        ? outcome.failure.message
        : outcome.success.ok
          ? `HTTP ${outcome.success.status}: expected schedule acknowledgement from ${sourceRevision}`
          : `HTTP ${outcome.success.status}: ${outcome.success.text.slice(0, 200)}`
      if (attempt === scheduleBootstrapAttempts) {
        return yield* new DailySleevesServerError({
          message: `BaynDailySleeves schedule could not be armed after ${attempt} attempts: ${detail}`,
        })
      }
      yield* Effect.logWarning('Waiting for Restate registration before arming BaynDailySleeves schedule', {
        attempt,
        maxAttempts: scheduleBootstrapAttempts,
        detail,
      })
      yield* Effect.sleep(scheduleBootstrapInterval)
    }
  })

export const dailySleevesServerProgram = Effect.gen(function* () {
  const config = yield* dailySleevesServerConfig
  if (config.macroCoreAccountId === config.macroCanaryAccountId)
    return yield* new DailySleevesServerError({ message: 'Opening dispatch requires two distinct Paper accounts' })
  if (embeddedBuildMetadata !== undefined && embeddedBuildMetadata.sourceRevision !== config.sourceRevision) {
    return yield* new DailySleevesServerError({
      message: 'Daily sleeves server source revision differs from its immutable image',
    })
  }
  const identityKeys = yield* Effect.fromResult(decodeRestateRequestIdentityKeys(config.identityKeys))
  const telemetryConfig = yield* telemetryRuntimeConfig('bayn-daily-sleeves')
  const telemetry = yield* acquireRestateTelemetry({
    ...telemetryConfig,
    serviceVersion: config.sourceRevision,
  })
  const runtime = makeLiveDailySleevesRuntime({
    sourceRevision: config.sourceRevision,
    macroCoreAccountId: config.macroCoreAccountId,
    macroCanaryAccountId: config.macroCanaryAccountId,
  })
  const dailySleeves = makeBaynDailySleeves(runtime, telemetry.hooks)
  const readBudget = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(12_000)])
  const shadow = makeIntradayShadow(
    {
      revision: config.sourceRevision,
      calendar: (start, end, signal) => runWithLayer(shadowCalendar(start, end), readBudget(signal)),
      closes: (start, end, signal) => runWithLayer(shadowCloses(start, end), readBudget(signal)),
      bars: (day, after, through, signal) => {
        const read = shadowBars(day, after, through)
        // Historical warmup can request two panels per day. Keep it below the shared read limit.
        return runWithLayer(through === day.minutes - 1 ? read.pipe(Effect.delay(750)) : read, readBudget(signal))
      },
      audit: (symbols, after, through, signal) =>
        runWithLayer(shadowAuditQuotes(symbols, after, through), readBudget(signal)),
      quotes: (symbols, after, through, signal) =>
        runWithLayer(shadowQuotes(symbols, after, through), readBudget(signal)),
    },
    telemetry.hooks,
  )
  yield* acquireRestateHttp2Server(
    createServer(restate.createEndpointHandler({ services: [dailySleeves, shadow], identityKeys: [...identityKeys] })),
    config.port,
  )
  yield* bootstrapSchedule(config.ingressOrigin, config.sourceRevision)
  return yield* Effect.never
}).pipe(Effect.scoped)

if (import.meta.main) {
  initializeErrorTracking('bayn-daily-sleeves')
  NodeRuntime.runMain(
    Layer.effectDiscard(dailySleevesServerProgram).pipe(
      Layer.provide(makeConfiguredTelemetryRuntimeLayer('bayn-daily-sleeves')),
      Layer.launch,
      reportTerminalFailure('bayn-daily-sleeves'),
    ),
  )
}

import { createServer } from 'node:http2'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import * as restate from '@restatedev/restate-sdk'
import { Config, Data, Effect, FileSystem, Layer, Logger, Scope } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

import { embeddedBuildMetadata } from '@/src/build'
import { initializeErrorTracking, reportTerminalFailure } from '@/src/error-tracking'
import { acquireRestateHttp2Server } from '@/src/restate/restate-http2-server'
import { decodeRestateRequestIdentityKeys } from '@/src/restate/restate-identity'
import { acquireRestateTelemetry, currentOpenTelemetryParentSpan } from '@/src/restate/restate-telemetry'
import { GitSourceRevisionSchema } from '@/src/schemas'
import { makeConfiguredTelemetryRuntimeLayer, telemetryRuntimeConfig } from '@/src/telemetry'
import { AccountId } from '@/tools/macro-canary-runner/alpaca'
import { runRebalance as runMacroCanaryRebalance } from '@/tools/macro-canary-runner/runner'
import { runRebalance as runMacroCoreRebalance } from '@/tools/macro-etf-core-runner/runner'
import {
  makeBaynDailySleeves,
  type DailySleevesRuntime,
  type ScorecardRecord,
  type SleeveReceiptRecord,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'
import { runMacroV3Rebalance } from '@/tools/multi-account-daily-sleeves/runner'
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
  macroCoreAccountId: Config.schema(AccountId, 'BAYN_MACRO_CORE_ALPACA_ACCOUNT_ID'),
  macroCanaryAccountId: Config.schema(AccountId, 'BAYN_MACRO_CANARY_ALPACA_ACCOUNT_ID'),
})

const runnerLayer = Layer.mergeAll(NodeFileSystem.layer, FetchHttpClient.layer, Logger.layer([Logger.consoleJson]))

const readOptionalJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

const readSubmissionJournals = async (directory: string): Promise<readonly string[]> => {
  try {
    const entries = (await readdir(directory)).filter((name) => name.endsWith('submissions.jsonl')).sort()
    const lines: string[] = []
    for (const entry of entries) {
      const text = await readFile(join(directory, entry), 'utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length > 0) lines.push(trimmed)
      }
    }
    return lines
  } catch {
    return []
  }
}

const formatError = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message
  if (cause !== null && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { readonly message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(cause)
}

const executeInTempDir = async <A, E>(
  prefix: string,
  run: (outputPath: string) => Effect.Effect<A, E, FileSystem.FileSystem | HttpClient.HttpClient | Scope.Scope>,
  signal: AbortSignal,
): Promise<SleeveReceiptRecord> => {
  const dir = await mkdtemp(join(tmpdir(), `bayn-${prefix}-`))
  const outputPath = join(dir, 'receipt.json')
  const ranAt = new Date().toISOString()
  const parent = currentOpenTelemetryParentSpan()
  try {
    const effect = run(outputPath).pipe(
      Effect.scoped,
      // @effect-diagnostics-next-line strictEffectProvide:off -- Restate step owns isolated runner resources
      Effect.provide(runnerLayer),
    )
    const receipt = await Effect.runPromise(
      parent === undefined ? effect : effect.pipe(Effect.withParentSpan(parent)),
      {
        signal,
      },
    )
    const journal = await readSubmissionJournals(dir)
    return {
      ok: true,
      ranAt,
      receipt,
      ...(journal.length > 0 ? { journal } : {}),
    }
  } catch (cause) {
    const receipt = await readOptionalJson(outputPath)
    const journal = await readSubmissionJournals(dir)
    return {
      ok: false,
      ranAt,
      ...(receipt === undefined ? {} : { receipt }),
      ...(journal.length > 0 ? { journal } : {}),
      error: formatError(cause),
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const makeLiveDailySleevesRuntime = (accounts: {
  readonly macroCoreAccountId: string
  readonly macroCanaryAccountId: string
}): DailySleevesRuntime => ({
  runCore: (signal) =>
    executeInTempDir(
      'macro-core',
      (outputPath) =>
        runMacroCoreRebalance([
          '--mode',
          'shadow',
          '--profile',
          'F4',
          '--exclude-symbols',
          '',
          '--capital-budget-usd',
          '10000',
          '--output',
          outputPath,
        ]),
      signal,
    ),
  runCanary: (bootstrapEmptyBook, signal) =>
    executeInTempDir(
      'macro-canary',
      (outputPath) =>
        runMacroCanaryRebalance([
          '--mode',
          'paper-submit',
          '--confirm-paper-account',
          accounts.macroCanaryAccountId,
          ...(bootstrapEmptyBook ? ['--bootstrap-empty-book'] : []),
          '--capital-budget-usd',
          '10000',
          '--output',
          outputPath,
        ]),
      signal,
    ),
  runV3: (bootstrapEmptyBook, signal) =>
    executeInTempDir(
      'macro-v3',
      (outputPath) =>
        runMacroV3Rebalance([
          '--mode',
          'paper-submit',
          '--confirm-paper-account',
          accounts.macroCoreAccountId,
          ...(bootstrapEmptyBook ? ['--bootstrap-empty-book'] : []),
          '--exclude-symbols',
          '',
          '--capital-budget-usd',
          '10000',
          '--output',
          outputPath,
        ]),
      signal,
    ),
  runScorecard: async (receipts, signal): Promise<ScorecardRecord> => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-scorecard-'))
    const ranAt = new Date().toISOString()
    const parent = currentOpenTelemetryParentSpan()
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
      const effect = runScorecard([
        '--postgres',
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
      ]).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- Restate step owns isolated scorecard resources
        Effect.provide(runnerLayer),
      )
      await Effect.runPromise(parent === undefined ? effect : effect.pipe(Effect.withParentSpan(parent)), { signal })
      const scorecard = JSON.parse(await readFile(outputPath, 'utf8')) as unknown
      return { ok: true, ranAt, scorecard }
    } catch (cause) {
      return { ok: false, ranAt, error: formatError(cause) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
})

export const dailySleevesServerProgram = Effect.gen(function* () {
  const config = yield* dailySleevesServerConfig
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
    macroCoreAccountId: config.macroCoreAccountId,
    macroCanaryAccountId: config.macroCanaryAccountId,
  })
  const dailySleeves = makeBaynDailySleeves(runtime, telemetry.hooks)
  yield* acquireRestateHttp2Server(
    createServer(restate.createEndpointHandler({ services: [dailySleeves], identityKeys: [...identityKeys] })),
    config.port,
  )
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

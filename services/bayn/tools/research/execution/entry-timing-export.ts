import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, Layer, Logger, Result, Schema, Stdio, Stream } from 'effect'

import { EntryTimingExportFailure, exportEntryTiming } from '@/src/intraday-replay/entry-timing-export'
import {
  checkPinnedChartPngRuntime,
  type ChartRuntimeCompatibilityError,
  type ChartRuntimeProbe,
} from '@/src/jev/chart-runtime'
import { Sha256Schema, SourceRevisionSchema } from '@/src/schemas'

export const entryTimingExportUsage =
  'Usage: node dist/research/entry-timing-export.js --planning-trace <tempo-json> --planning-trace-sha256 <sha256> --binding-trace <tempo-json> --binding-trace-sha256 <sha256> --decision <native-json> --decision-sha256 <sha256> --source-revision <revision> --output <new-private-directory> | --help'

type EntryTimingExportArgs =
  | { readonly _tag: 'Help' }
  | ({ readonly _tag: 'Export' } & Parameters<typeof exportEntryTiming>[0])

export const parseEntryTimingExportArgs = (
  args: readonly string[],
): Result.Result<EntryTimingExportArgs, EntryTimingExportFailure> => {
  if (args.length === 1 && args[0] === '--help') return Result.succeed({ _tag: 'Help' } as const)
  const allowed = new Set([
    '--planning-trace',
    '--planning-trace-sha256',
    '--binding-trace',
    '--binding-trace-sha256',
    '--decision',
    '--decision-sha256',
    '--source-revision',
    '--output',
  ])
  const invalid = () => Result.fail(new EntryTimingExportFailure({ message: entryTimingExportUsage }))
  const flags = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (
      key === undefined ||
      value === undefined ||
      !allowed.has(key) ||
      flags.has(key) ||
      value.trim() === '' ||
      value.startsWith('--')
    )
      return invalid()
    flags.set(key, value)
  }
  const planningTracePath = flags.get('--planning-trace')
  const planningTraceSha256 = flags.get('--planning-trace-sha256')
  const bindingTracePath = flags.get('--binding-trace')
  const bindingTraceSha256 = flags.get('--binding-trace-sha256')
  const decisionPath = flags.get('--decision')
  const decisionSha256 = flags.get('--decision-sha256')
  const sourceRevision = flags.get('--source-revision')
  const outputPath = flags.get('--output')
  if (
    flags.size !== allowed.size ||
    planningTracePath === undefined ||
    bindingTracePath === undefined ||
    decisionPath === undefined ||
    outputPath === undefined ||
    decisionSha256 === undefined ||
    sourceRevision === undefined ||
    !Schema.is(Sha256Schema)(planningTraceSha256) ||
    !Schema.is(Sha256Schema)(bindingTraceSha256) ||
    !Schema.is(Sha256Schema)(decisionSha256) ||
    !Schema.is(SourceRevisionSchema)(sourceRevision)
  )
    return invalid()
  return Result.succeed({
    _tag: 'Export',
    planningTracePath,
    planningTraceSha256,
    bindingTracePath,
    bindingTraceSha256,
    decisionPath,
    decisionSha256,
    sourceRevision,
    outputPath,
  } as const)
}

export const runEntryTimingExportCommand = (
  args: readonly string[],
  verifyChartRuntime: () => Result.Result<
    ChartRuntimeProbe,
    ChartRuntimeCompatibilityError
  > = checkPinnedChartPngRuntime,
) =>
  Effect.gen(function* () {
    const command = yield* Effect.fromResult(parseEntryTimingExportArgs(args))
    const stdio = yield* Stdio.Stdio
    if (command._tag === 'Help') return yield* Stream.run(Stream.make(`${entryTimingExportUsage}\n`), stdio.stdout())
    yield* Effect.fromResult(verifyChartRuntime()).pipe(
      Effect.mapError((cause) => new EntryTimingExportFailure({ message: cause.message, cause })),
    )
    const receipt = yield* exportEntryTiming(command)
    yield* Stream.run(
      Stream.make(
        `${JSON.stringify({ outputPath: command.outputPath, receiptHash: receipt.receiptHash, timingSha256: receipt.timing.sha256, scope: receipt.scope, qualification: receipt.qualification })}\n`,
      ),
      stdio.stdout(),
    )
    return receipt
  })

if (import.meta.main)
  NodeRuntime.runMain(
    runEntryTimingExportCommand(process.argv.slice(2)).pipe(
      Effect.tapError((error) =>
        Effect.logError(error instanceof EntryTimingExportFailure ? error.message : 'Entry timing export failed'),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- offline command owns file and standard-output resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )

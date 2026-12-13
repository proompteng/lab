import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Data, Effect, Layer, Logger, Result, Schema, Stdio, Stream } from 'effect'

import { sha256 } from '@/src/hash'
import { EntryTimingExportFailure, exportEntryTiming } from '@/src/intraday-replay/entry-timing-export'
import { renderNativeCandlesPng, type VisualBar } from '@/src/jev/chart-evidence'
import { Sha256Schema, SourceRevisionSchema } from '@/src/schemas'

export const entryTimingExportUsage =
  'Usage: node dist/research/entry-timing-export.js --planning-trace <tempo-json> --planning-trace-sha256 <sha256> --binding-trace <tempo-json> --binding-trace-sha256 <sha256> --decision <native-json> --decision-sha256 <sha256> --source-revision <revision> --output <new-private-directory> | --help'

// Synthetic 30-bar chart from services/bayn/src/jev/fixtures/retained-v38/node-entry-equity.json.gz;
// its pinned Nix Node 24.11.1 (standard shared zlib 1.3.1) PNG digest is attested in
// services/bayn/src/jev/fixtures/retained-v38/node-build-parity.provenance.json.
export const pinnedChartPngGolden = {
  pinnedNode: '24.11.1',
  pinnedZlib: '1.3.1',
  bytes: 5386,
  pngSha256: '2b7041fb0838513eaacb7bf1ad9383d31d7b8649547a72d3fa92b179df52a02c',
  bars: Array.from(
    { length: 30 },
    (_, index): VisualBar => ({
      minuteBeforeWindowEnd: 30 - index,
      open: 100,
      high: index === 0 ? 105 : 101,
      low: index === 0 ? 95 : 99,
      close: 100,
      volume: 1000,
    }),
  ),
} as const

export interface ChartRuntimeIdentity {
  readonly executable: string
  readonly node: string | undefined
  readonly bun: string | undefined
  readonly arch: string
  readonly platform: string
  readonly zlib: string | undefined
  readonly sharedZlib: boolean | null
}

export interface ChartRuntimeProbe {
  readonly runtime: ChartRuntimeIdentity
  readonly pngSha256: string
  readonly bytes: number
}

export class ChartRuntimeCompatibilityError extends Data.TaggedError('ChartRuntimeCompatibilityError')<{
  readonly message: string
  readonly runtime: ChartRuntimeIdentity
  readonly expectedPngSha256: string
  readonly actualPngSha256: string
  readonly expectedBytes: number
  readonly actualBytes: number
}> {}

export const currentChartRuntimeIdentity = (): ChartRuntimeIdentity => {
  const sharedZlib = process.config.variables['node_shared_zlib']
  return {
    executable: process.execPath,
    node: process.versions['node'],
    bun: process.versions['bun'],
    arch: process.arch,
    platform: process.platform,
    zlib: process.versions['zlib'],
    sharedZlib: typeof sharedZlib === 'boolean' ? sharedZlib : null,
  }
}

let cachedDefaultProbe: ChartRuntimeProbe | undefined
const defaultChartRuntimeProbe = (): ChartRuntimeProbe => {
  if (cachedDefaultProbe !== undefined) return cachedDefaultProbe
  const png = renderNativeCandlesPng(pinnedChartPngGolden.bars)
  cachedDefaultProbe = {
    runtime: currentChartRuntimeIdentity(),
    pngSha256: sha256(png),
    bytes: png.byteLength,
  }
  return cachedDefaultProbe
}

export const checkPinnedChartPngRuntime = (
  probe: () => ChartRuntimeProbe = defaultChartRuntimeProbe,
): Result.Result<ChartRuntimeProbe, ChartRuntimeCompatibilityError> => {
  const observed = probe()
  if (observed.pngSha256 === pinnedChartPngGolden.pngSha256 && observed.bytes === pinnedChartPngGolden.bytes)
    return Result.succeed(observed)
  return Result.fail(
    new ChartRuntimeCompatibilityError({
      message:
        `Runtime chart PNG compression differs from Bayn's pinned Nix Node ${pinnedChartPngGolden.pinnedNode} ` +
        `(standard shared zlib ${pinnedChartPngGolden.pinnedZlib}); Box visual request hashes in retained Jev decisions ` +
        `cannot reproduce under this runtime (expected pngSha256=${pinnedChartPngGolden.pngSha256} ` +
        `bytes=${pinnedChartPngGolden.bytes}, actual pngSha256=${observed.pngSha256} bytes=${observed.bytes}, ` +
        `runtime=${JSON.stringify(observed.runtime)}). ` +
        'Run the compiled command with the repository-pinned Node build via `nix develop`.',
      runtime: observed.runtime,
      expectedPngSha256: pinnedChartPngGolden.pngSha256,
      actualPngSha256: observed.pngSha256,
      expectedBytes: pinnedChartPngGolden.bytes,
      actualBytes: observed.bytes,
    }),
  )
}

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
  verifyChartRuntime: () => Result.Result<ChartRuntimeProbe, ChartRuntimeCompatibilityError> = () =>
    checkPinnedChartPngRuntime(),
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

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Logger, Schema, Stdio, Stream } from 'effect'
import { sha256 } from '@/src/hash'
import {
  EntryBenchmarkExportFailure,
  EntryBenchmarkExportInputSchema,
  runEntryBenchmarkExport,
} from '@/src/intraday-replay/entry-benchmark-export'
import { verifyRegisteredCheckout } from '@/src/intraday-replay/registered-checkout'
import { validateBacktestSourceReceipt } from '@/src/intraday-replay/source'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'

const usage =
  'Usage: node dist/research/entry-benchmark-export.js --input <json> --input-sha256 <sha256> --arrivals <ndjson.gz> --source-receipt <json> --source-receipt-sha256 <sha256> --output <new-json> | --help'

export const runEntryBenchmarkCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    if (args.length === 1 && args[0] === '--help') return yield* Stream.run(Stream.make(`${usage}\n`), stdio.stdout())
    const flags = new Map<string, string>()
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index]
      const value = args[index + 1]
      if (key === undefined || value === undefined || value.trim() === '' || flags.has(key))
        return yield* new EntryBenchmarkExportFailure({ message: usage })
      flags.set(key, value)
    }
    const inputPath = flags.get('--input')
    const inputHash = flags.get('--input-sha256')
    const arrivalsPath = flags.get('--arrivals')
    const receiptPath = flags.get('--source-receipt')
    const receiptHash = flags.get('--source-receipt-sha256')
    const outputPath = flags.get('--output')
    if (
      flags.size !== 6 ||
      inputPath === undefined ||
      !Schema.is(Sha256Schema)(inputHash) ||
      arrivalsPath === undefined ||
      receiptPath === undefined ||
      !Schema.is(Sha256Schema)(receiptHash) ||
      outputPath === undefined
    )
      return yield* new EntryBenchmarkExportFailure({ message: usage })

    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(inputPath)
    if (sha256(bytes) !== inputHash)
      return yield* new EntryBenchmarkExportFailure({ message: 'Benchmark export input hash differs' })
    const input = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(EntryBenchmarkExportInputSchema),
      strictParseOptions,
    )(new TextDecoder().decode(bytes))
    yield* verifyRegisteredCheckout(input.replayRevision)
    const capture = yield* Effect.fromResult(
      validateBacktestSourceReceipt(yield* fs.readFileString(receiptPath), receiptHash),
    )
    const report = yield* runEntryBenchmarkExport(input, arrivalsPath, capture)
    yield* verifyRegisteredCheckout(input.replayRevision)
    const output = yield* fs.open(outputPath, { flag: 'wx', mode: 0o600 })
    yield* output.writeAll(new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`))
    yield* output.sync
    yield* Stream.run(
      Stream.make(`${JSON.stringify({ receiptHash: report.receiptHash, decisions: report.decisions.length })}\n`),
      stdio.stdout(),
    )
    return report
  }).pipe(Effect.scoped)

if (import.meta.main)
  NodeRuntime.runMain(
    runEntryBenchmarkCommand(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError(cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- offline command owns file and standard-output resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )

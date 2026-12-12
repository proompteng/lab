import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Logger, Schema, Stdio, Stream } from 'effect'
import { sha256 } from '@/src/hash'
import {
  CausalEntryProjectionFailure,
  CausalEntryProjectionInputSchema,
  CausalProjectionFailureCode,
  runCausalEntryProjection,
} from '@/src/intraday-replay/causal-entry-projection'
import { verifyRegisteredCheckout } from '@/src/intraday-replay/registered-checkout'
import { validateBacktestSourceReceipt } from '@/src/intraday-replay/source'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'

const usage =
  'Usage: node dist/research/causal-entry-projection.js --input <json> --input-sha256 <sha256> --arrivals <ndjson.gz> --source-receipt <json> --source-receipt-sha256 <sha256> --output <new-json> | --help'

export const runCausalEntryProjectionCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    if (args.length === 1 && args[0] === '--help') return yield* Stream.run(Stream.make(`${usage}\n`), stdio.stdout())
    const flags = new Map<string, string>()
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index]
      const value = args[index + 1]
      if (key === undefined || value === undefined || value.trim() === '' || flags.has(key))
        return yield* new CausalEntryProjectionFailure({
          code: CausalProjectionFailureCode.InvalidInput,
          message: usage,
        })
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
      return yield* new CausalEntryProjectionFailure({
        code: CausalProjectionFailureCode.InvalidInput,
        message: usage,
      })

    const fs = yield* FileSystem.FileSystem
    const maximumControlFileBytes = 16 * 1024 * 1024
    if (
      (yield* fs.stat(inputPath)).size > BigInt(maximumControlFileBytes) ||
      (yield* fs.stat(receiptPath)).size > BigInt(maximumControlFileBytes)
    )
      return yield* new CausalEntryProjectionFailure({
        code: CausalProjectionFailureCode.InvalidInput,
        message: 'Causal entry projection input or source receipt exceeds the 16 MiB limit',
      })
    const bytes = yield* fs.readFile(inputPath)
    if (bytes.length > maximumControlFileBytes || sha256(bytes) !== inputHash)
      return yield* new CausalEntryProjectionFailure({
        code: CausalProjectionFailureCode.InvalidInput,
        message: 'Causal entry projection input hash differs',
      })
    const input = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CausalEntryProjectionInputSchema),
      strictParseOptions,
    )(new TextDecoder().decode(bytes))
    yield* verifyRegisteredCheckout(input.replayRevision)
    const capture = yield* Effect.fromResult(
      validateBacktestSourceReceipt(yield* fs.readFileString(receiptPath), receiptHash),
    )
    const report = yield* runCausalEntryProjection(input, arrivalsPath, capture)
    yield* verifyRegisteredCheckout(input.replayRevision)
    const output = yield* fs.open(outputPath, { flag: 'wx', mode: 0o600 })
    yield* output.writeAll(new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`))
    yield* output.sync
    yield* Stream.run(
      Stream.make(
        `${JSON.stringify({
          receiptHash: report.receiptHash,
          cuts: report.cuts.length,
          deliveryChronology: report.deliveryChronology.status,
          rawTradeDirection: report.tradeDirection.rawTradeDirection,
          alignedBenchmarkCuts: report.benchmark.alignedCuts,
          missingBenchmarkCuts: report.benchmark.missingBenchmarkCuts,
        })}\n`,
      ),
      stdio.stdout(),
    )
    return report
  }).pipe(Effect.scoped)

if (import.meta.main)
  NodeRuntime.runMain(
    runCausalEntryProjectionCommand(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError(cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- offline command owns file and standard-output resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )

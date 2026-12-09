import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Logger, Schema, Stdio, Stream } from 'effect'
import { sha256 } from '@/src/hash'
import {
  MatchedStudyInputSchema,
  MatchedRegistrationSchema,
  runMatchedEntryStudy,
} from '@/src/intraday-replay/matched-entry-study'
import { SignalStudyFailure } from '@/src/intraday-replay/signal-study'
import { validateBacktestSourceReceipt } from '@/src/intraday-replay/source'
import { verifyRegisteredCheckout } from '@/src/intraday-replay/registered-checkout'
import { strictParseOptions } from '@/src/schemas'

const matchedEntryUsage =
  'Usage: node dist/research/matched-entry-study.js --input <json> --input-sha256 <sha256> --registration <json> --registration-sha256 <sha256> --arrivals <ndjson.gz> --source-receipt <json> --source-receipt-sha256 <sha256> --output <new-json> | --help'

export const runMatchedCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    if (args.length === 1 && args[0] === '--help') {
      const stdio = yield* Stdio.Stdio
      return yield* Stream.run(Stream.make(`${matchedEntryUsage}\n`), stdio.stdout())
    }
    const flags = new Map<string, string>()
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index]
      const value = args[index + 1]
      if (key === undefined || value === undefined || flags.has(key))
        return yield* new SignalStudyFailure({ message: 'Study arguments must be unique flag/value pairs' })
      flags.set(key, value)
    }
    const inputPath = flags.get('--input')
    const inputHash = flags.get('--input-sha256')
    const registeredPath = flags.get('--registration')
    const registeredHash = flags.get('--registration-sha256')
    const arrivals = flags.get('--arrivals')
    const receiptPath = flags.get('--source-receipt')
    const receiptHash = flags.get('--source-receipt-sha256')
    const outputPath = flags.get('--output')
    if (
      flags.size !== 8 ||
      inputPath === undefined ||
      inputHash === undefined ||
      registeredPath === undefined ||
      registeredHash === undefined ||
      arrivals === undefined ||
      receiptPath === undefined ||
      receiptHash === undefined ||
      outputPath === undefined
    )
      return yield* new SignalStudyFailure({
        message: matchedEntryUsage,
      })
    const fs = yield* FileSystem.FileSystem
    const inputText = yield* fs.readFileString(inputPath)
    const registeredText = yield* fs.readFileString(registeredPath)
    if (sha256(inputText) !== inputHash || sha256(registeredText) !== registeredHash)
      return yield* new SignalStudyFailure({ message: 'Study input or registration hash differs' })
    const input = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(MatchedStudyInputSchema),
      strictParseOptions,
    )(inputText)
    const registration = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(MatchedRegistrationSchema),
      strictParseOptions,
    )(registeredText)
    yield* verifyRegisteredCheckout(registration.sourceRevision)
    for (const witness of input.witnesses) {
      if (
        witness.sha256 === inputHash ||
        witness.sha256 === registeredHash ||
        witness.sha256 === receiptHash ||
        witness.sha256 === input.study.source.dataSha256
      )
        return yield* new SignalStudyFailure({
          message: 'Private witness cannot alias the study input, registration, source receipt or arrivals archive',
        })
      if (sha256(yield* fs.readFile(witness.path)) !== witness.sha256)
        return yield* new SignalStudyFailure({ message: 'Private witness hash differs' })
    }
    const receipt = yield* Effect.fromResult(
      validateBacktestSourceReceipt(yield* fs.readFileString(receiptPath), receiptHash),
    )
    const report = yield* runMatchedEntryStudy(input, registration, arrivals, receipt)
    yield* verifyRegisteredCheckout(registration.sourceRevision)
    yield* fs.writeFileString(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
    const stdio = yield* Stdio.Stdio
    yield* Stream.run(
      Stream.make(
        `${JSON.stringify({ outputPath, reportHash: report.reportHash, summary: report.summary }, null, 2)}\n`,
      ),
      stdio.stdout(),
    )
    return report
  }).pipe(Effect.scoped)

if (import.meta.main)
  NodeRuntime.runMain(
    runMatchedCommand(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError(cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- offline command owns file and standard-output resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )

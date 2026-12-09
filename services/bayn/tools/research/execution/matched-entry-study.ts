import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Logger, Schema, Stdio, Stream } from 'effect'
import { sha256 } from '@/src/hash'
import {
  MatchedEpochSourcesManifestSchema,
  MatchedRegistrationSchema,
  MatchedStudyInputUnionSchema,
  runMatchedEntryStudy,
  runMatchedEntryStudyMultiEpoch,
  type MatchedEpochSourceBinding,
} from '@/src/intraday-replay/matched-entry-study'
import { SignalStudyFailure } from '@/src/intraday-replay/signal-study'
import { validateBacktestSourceReceipt } from '@/src/intraday-replay/source'
import { verifyRegisteredCheckout } from '@/src/intraday-replay/registered-checkout'
import { strictParseOptions } from '@/src/schemas'

const matchedEntryUsage =
  'Usage: node dist/research/matched-entry-study.js --input <json> --input-sha256 <sha256> --registration <json> --registration-sha256 <sha256> (--arrivals <ndjson.gz> --source-receipt <json> --source-receipt-sha256 <sha256> | --epoch-sources <json> --epoch-sources-sha256 <sha256>) --output <new-json> | --help'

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
    const epochSourcesPath = flags.get('--epoch-sources')
    const epochSourcesHash = flags.get('--epoch-sources-sha256')
    const outputPath = flags.get('--output')
    const hasBase =
      inputPath !== undefined &&
      inputHash !== undefined &&
      registeredPath !== undefined &&
      registeredHash !== undefined &&
      outputPath !== undefined
    const singleSource =
      hasBase &&
      flags.size === 8 &&
      arrivals !== undefined &&
      receiptPath !== undefined &&
      receiptHash !== undefined &&
      epochSourcesPath === undefined &&
      epochSourcesHash === undefined
        ? { arrivals, receiptPath, receiptHash }
        : null
    const multiEpoch =
      hasBase &&
      flags.size === 7 &&
      epochSourcesPath !== undefined &&
      epochSourcesHash !== undefined &&
      arrivals === undefined &&
      receiptPath === undefined &&
      receiptHash === undefined
        ? { epochSourcesPath, epochSourcesHash }
        : null
    if (!hasBase || (singleSource === null && multiEpoch === null))
      return yield* new SignalStudyFailure({
        message: matchedEntryUsage,
      })
    const fs = yield* FileSystem.FileSystem
    const inputText = yield* fs.readFileString(inputPath)
    const registeredText = yield* fs.readFileString(registeredPath)
    if (sha256(inputText) !== inputHash || sha256(registeredText) !== registeredHash)
      return yield* new SignalStudyFailure({ message: 'Study input or registration hash differs' })
    const input = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(MatchedStudyInputUnionSchema),
      strictParseOptions,
    )(inputText)
    const registration = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(MatchedRegistrationSchema),
      strictParseOptions,
    )(registeredText)
    if (singleSource !== null && input.schemaVersion !== 'bayn.matched-entry-input.v2')
      return yield* new SignalStudyFailure({
        message: 'Single-source flags require a bayn.matched-entry-input.v2 input',
      })
    if (multiEpoch !== null && input.schemaVersion !== 'bayn.matched-entry-input.v3')
      return yield* new SignalStudyFailure({
        message: 'Multi-epoch sources require a bayn.matched-entry-input.v3 input',
      })
    yield* verifyRegisteredCheckout(registration.sourceRevision)
    const verifyWitnesses = (forbidden: ReadonlySet<string>) =>
      Effect.gen(function* () {
        for (const witness of input.witnesses) {
          if (forbidden.has(witness.sha256))
            return yield* new SignalStudyFailure({
              message: 'Private witness cannot alias the study input, registration, source receipt or arrivals archive',
            })
          if (sha256(yield* fs.readFile(witness.path)) !== witness.sha256)
            return yield* new SignalStudyFailure({ message: 'Private witness hash differs' })
        }
      })
    let report
    if (singleSource !== null) {
      if (input.schemaVersion !== 'bayn.matched-entry-input.v2')
        return yield* new SignalStudyFailure({
          message: 'Single-source flags require a bayn.matched-entry-input.v2 input',
        })
      yield* verifyWitnesses(
        new Set([inputHash, registeredHash, singleSource.receiptHash, input.study.source.dataSha256]),
      )
      const receipt = yield* Effect.fromResult(
        validateBacktestSourceReceipt(yield* fs.readFileString(singleSource.receiptPath), singleSource.receiptHash),
      )
      report = yield* runMatchedEntryStudy(input, registration, singleSource.arrivals, receipt)
    } else if (multiEpoch !== null) {
      if (input.schemaVersion !== 'bayn.matched-entry-input.v3')
        return yield* new SignalStudyFailure({
          message: 'Multi-epoch sources require a bayn.matched-entry-input.v3 input',
        })
      const epochSourcesText = yield* fs.readFileString(multiEpoch.epochSourcesPath)
      if (sha256(epochSourcesText) !== multiEpoch.epochSourcesHash)
        return yield* new SignalStudyFailure({ message: 'Epoch sources manifest hash differs' })
      const epochSources = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(MatchedEpochSourcesManifestSchema),
        strictParseOptions,
      )(epochSourcesText)
      yield* verifyWitnesses(
        new Set([
          inputHash,
          registeredHash,
          multiEpoch.epochSourcesHash,
          ...input.study.sources.map((source) => source.dataSha256),
          ...epochSources.epochs.flatMap((epoch) => [epoch.receiptSha256, epoch.arrivalsSha256]),
        ]),
      )
      const bindings: MatchedEpochSourceBinding[] = []
      for (const epoch of epochSources.epochs) {
        const receipt = yield* Effect.fromResult(
          validateBacktestSourceReceipt(yield* fs.readFileString(epoch.receiptPath), epoch.receiptSha256),
        )
        bindings.push({
          captureId: epoch.captureId,
          consumerEpoch: epoch.consumerEpoch,
          arrivalsPath: epoch.arrivalsPath,
          arrivalsSha256: epoch.arrivalsSha256,
          receipt,
        })
      }
      report = yield* runMatchedEntryStudyMultiEpoch(input, registration, bindings)
    } else {
      return yield* new SignalStudyFailure({ message: matchedEntryUsage })
    }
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

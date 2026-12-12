import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Logger, Path, Result, Schema, Stdio, Stream } from 'effect'

import { sha256 } from '@/src/hash'
import { ControlStudyBindingSchema } from '@/src/intraday-replay/control-binding'
import { ControlStudyFailure } from '@/src/intraday-replay/control-portfolio'
import { prepareControlStudy } from '@/src/intraday-replay/control-study'
import { verifyPinnedEquityExecutionTape } from '@/src/intraday-replay/equity-execution-tape'
import {
  MatchedJevReplayArm,
  MatchedJevReplaySpecSchema,
  bindMatchedJevReplayInputs,
  writeMatchedJevReplayInputs,
} from '@/src/intraday-replay/matched-jev-replay-binding'
import { validateBacktestSourceReceipt } from '@/src/intraday-replay/source'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'

export const bindJevReplayInputsUsage =
  'Usage: bun run control:bind-jev-replay --bound <control-bind-directory> --binding-sha256 <sha256> --plan <json> --plan-sha256 <sha256> --opening <json> --opening-sha256 <sha256> --source-receipt <json> --source-receipt-sha256 <sha256> --spec <json> --spec-sha256 <sha256> [--equity-execution-tape <tape.ndjson.gz> --equity-execution-tape-sha256 <sha256>] [--inference-recording <json> --inference-recording-sha256 <sha256>] --output <new-private-directory> | --help'

const allowed = new Set([
  '--bound',
  '--binding-sha256',
  '--plan',
  '--plan-sha256',
  '--opening',
  '--opening-sha256',
  '--source-receipt',
  '--source-receipt-sha256',
  '--spec',
  '--spec-sha256',
  '--equity-execution-tape',
  '--equity-execution-tape-sha256',
  '--inference-recording',
  '--inference-recording-sha256',
  '--output',
])

export type BindJevReplayInputsCommand =
  | { readonly _tag: 'Help' }
  | {
      readonly _tag: 'Run'
      readonly boundPath: string
      readonly bindingSha256: string
      readonly planPath: string
      readonly planSha256: string
      readonly openingPath: string
      readonly openingSha256: string
      readonly sourceReceiptPath: string
      readonly sourceReceiptSha256: string
      readonly specPath: string
      readonly specSha256: string
      readonly equityExecutionTape?: { readonly path: string; readonly sha256: string }
      readonly inferenceRecording?: { readonly path: string; readonly sha256: string }
      readonly outputPath: string
    }

export const parseBindJevReplayInputsArgs = (
  args: readonly string[],
): Result.Result<BindJevReplayInputsCommand, ControlStudyFailure> => {
  if (args.length === 1 && args[0] === '--help') return Result.succeed({ _tag: 'Help' } as const)
  if (args.length === 0 || args.length % 2 !== 0)
    return Result.fail(new ControlStudyFailure({ message: bindJevReplayInputsUsage }))
  const flags = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (
      key === undefined ||
      value === undefined ||
      !allowed.has(key) ||
      flags.has(key) ||
      value.trim() === '' ||
      value.startsWith('--')
    )
      return Result.fail(new ControlStudyFailure({ message: bindJevReplayInputsUsage }))
    flags.set(key, value)
  }
  const boundPath = flags.get('--bound')
  const bindingSha256 = flags.get('--binding-sha256')
  const planPath = flags.get('--plan')
  const planSha256 = flags.get('--plan-sha256')
  const openingPath = flags.get('--opening')
  const openingSha256 = flags.get('--opening-sha256')
  const sourceReceiptPath = flags.get('--source-receipt')
  const sourceReceiptSha256 = flags.get('--source-receipt-sha256')
  const specPath = flags.get('--spec')
  const specSha256 = flags.get('--spec-sha256')
  const tapePath = flags.get('--equity-execution-tape')
  const tapeSha256 = flags.get('--equity-execution-tape-sha256')
  const recordingPath = flags.get('--inference-recording')
  const recordingSha256 = flags.get('--inference-recording-sha256')
  const outputPath = flags.get('--output')
  const isHash = Schema.is(Sha256Schema)
  if (
    boundPath === undefined ||
    bindingSha256 === undefined ||
    planPath === undefined ||
    planSha256 === undefined ||
    openingPath === undefined ||
    openingSha256 === undefined ||
    sourceReceiptPath === undefined ||
    sourceReceiptSha256 === undefined ||
    specPath === undefined ||
    specSha256 === undefined ||
    outputPath === undefined ||
    (tapePath === undefined) !== (tapeSha256 === undefined) ||
    (recordingPath === undefined) !== (recordingSha256 === undefined) ||
    ![bindingSha256, planSha256, openingSha256, sourceReceiptSha256, specSha256].every(isHash) ||
    (tapeSha256 !== undefined && !isHash(tapeSha256)) ||
    (recordingSha256 !== undefined && !isHash(recordingSha256))
  )
    return Result.fail(new ControlStudyFailure({ message: bindJevReplayInputsUsage }))

  return Result.succeed({
    _tag: 'Run',
    boundPath,
    bindingSha256,
    planPath,
    planSha256,
    openingPath,
    openingSha256,
    sourceReceiptPath,
    sourceReceiptSha256,
    specPath,
    specSha256,
    ...(tapePath !== undefined && tapeSha256 !== undefined
      ? { equityExecutionTape: { path: tapePath, sha256: tapeSha256 } }
      : {}),
    ...(recordingPath !== undefined && recordingSha256 !== undefined
      ? { inferenceRecording: { path: recordingPath, sha256: recordingSha256 } }
      : {}),
    outputPath,
  } as const)
}

const readPinnedUtf8 = (filePath: string, expectedSha256: string, label: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs
      .readFile(filePath)
      .pipe(
        Effect.mapError((cause) => new ControlStudyFailure({ message: `Cannot read ${label}: ${filePath}`, cause })),
      )
    if (sha256(bytes) !== expectedSha256)
      return yield* new ControlStudyFailure({ message: `Input hash differs: ${filePath}` })
    return yield* Effect.try({
      try: () => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      catch: (cause) => new ControlStudyFailure({ message: `Invalid UTF-8 in ${label}: ${filePath}`, cause }),
    })
  })

const decodePinnedJson = (filePath: string, expectedSha256: string, label: string) =>
  readPinnedUtf8(filePath, expectedSha256, label).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
        Effect.mapError(
          (cause) => new ControlStudyFailure({ message: `Invalid JSON in ${label}: ${filePath}`, cause }),
        ),
      ),
    ),
  )

export const runBindJevReplayInputsCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const print = (text: string) =>
      Stream.run(Stream.make(`${text}\n`), stdio.stdout()).pipe(
        Effect.mapError((cause) => new ControlStudyFailure({ message: 'Cannot write command output', cause })),
      )
    const command = yield* Effect.fromResult(parseBindJevReplayInputsArgs(args))
    if (command._tag === 'Help') return yield* print(bindJevReplayInputsUsage)

    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const outputExists = yield* fs
      .exists(command.outputPath)
      .pipe(
        Effect.mapError((cause) => new ControlStudyFailure({ message: 'Cannot inspect binding output path', cause })),
      )
    if (outputExists) return yield* new ControlStudyFailure({ message: 'Binding output already exists' })

    const rawBinding = yield* decodePinnedJson(
      path.join(command.boundPath, 'binding.json'),
      command.bindingSha256,
      'control binding receipt',
    )
    const binding = yield* Schema.decodeUnknownEffect(
      ControlStudyBindingSchema,
      strictParseOptions,
    )(rawBinding).pipe(
      Effect.mapError((cause) => new ControlStudyFailure({ message: 'Invalid control binding receipt', cause })),
    )
    if (
      binding.planSha256 !== command.planSha256 ||
      binding.openingSha256 !== command.openingSha256 ||
      binding.sourceReceiptSha256 !== command.sourceReceiptSha256
    )
      return yield* new ControlStudyFailure({
        message: 'Upstream control:bind receipt pins differ from the supplied plan, opening, input or source receipt',
      })
    const rawBoundInput = yield* decodePinnedJson(
      path.join(command.boundPath, 'input.json'),
      binding.inputSha256,
      'bound control input',
    )
    const rawPlan = yield* decodePinnedJson(command.planPath, command.planSha256, 'control plan')
    const rawOpening = yield* decodePinnedJson(command.openingPath, command.openingSha256, 'control opening')
    const sourceReceiptText = yield* readPinnedUtf8(
      command.sourceReceiptPath,
      command.sourceReceiptSha256,
      'source receipt',
    )
    const sourceReceipt = yield* Effect.fromResult(
      validateBacktestSourceReceipt(sourceReceiptText, command.sourceReceiptSha256),
    ).pipe(Effect.mapError((cause) => new ControlStudyFailure({ message: 'Invalid original source receipt', cause })))
    const rawSpec = yield* decodePinnedJson(command.specPath, command.specSha256, 'matched replay spec')
    const decodedSpec = yield* Schema.decodeUnknownEffect(
      MatchedJevReplaySpecSchema,
      strictParseOptions,
    )(rawSpec).pipe(
      Effect.mapError((cause) => new ControlStudyFailure({ message: 'Invalid matched replay spec', cause })),
    )
    const inferenceRecording =
      command.inferenceRecording === undefined
        ? undefined
        : {
            raw: yield* decodePinnedJson(
              command.inferenceRecording.path,
              command.inferenceRecording.sha256,
              'inference recording',
            ),
            fileSha256: command.inferenceRecording.sha256,
          }

    let equityExecutionTape: { readonly sha256: string; readonly startAt: string; readonly endAt: string } | undefined
    if (command.equityExecutionTape !== undefined) {
      if (!decodedSpec.scenario.usesEquityExecutionTape)
        return yield* new ControlStudyFailure({ message: 'Shared native scenario forbids an equity execution tape' })
      const controlStudy = yield* Effect.fromResult(prepareControlStudy(rawBoundInput, sourceReceipt))
      const verifiedTape = yield* verifyPinnedEquityExecutionTape(
        fs.stream(command.equityExecutionTape.path),
        command.equityExecutionTape.sha256,
        controlStudy.prepared.equityExecutionTapeScope,
      ).pipe(
        Effect.mapError((cause) => new ControlStudyFailure({ message: 'Invalid pinned equity execution tape', cause })),
      )
      equityExecutionTape = {
        sha256: verifiedTape.hash,
        startAt: verifiedTape.startAt,
        endAt: verifiedTape.endAt,
      }
    }

    const bound = yield* Effect.fromResult(
      bindMatchedJevReplayInputs({
        rawBinding,
        rawBoundInput,
        rawPlan,
        rawOpening,
        rawSpec,
        sourceReceipt,
        pins: {
          bindingSha256: command.bindingSha256,
          boundInputSha256: binding.inputSha256,
          planSha256: command.planSha256,
          openingSha256: command.openingSha256,
          sourceReceiptSha256: command.sourceReceiptSha256,
          specSha256: command.specSha256,
        },
        ...(equityExecutionTape === undefined ? {} : { equityExecutionTape }),
        ...(inferenceRecording === undefined ? {} : { inferenceRecording }),
      }),
    )

    const published = yield* writeMatchedJevReplayInputs(command.outputPath, bound)
    yield* print(
      JSON.stringify({
        outputPath: published.outputPath,
        manifestSha256: published.manifestSha256,
        commonCutHash: published.manifest.commonCutHash,
        arms: {
          [MatchedJevReplayArm.Candidate]: {
            file: published.manifest.arms[MatchedJevReplayArm.Candidate].file,
            fileSha256: published.manifest.arms[MatchedJevReplayArm.Candidate].fileSha256,
            runId: published.manifest.arms[MatchedJevReplayArm.Candidate].runId,
          },
          [MatchedJevReplayArm.Incumbent]: {
            file: published.manifest.arms[MatchedJevReplayArm.Incumbent].file,
            fileSha256: published.manifest.arms[MatchedJevReplayArm.Incumbent].fileSha256,
            runId: published.manifest.arms[MatchedJevReplayArm.Incumbent].runId,
          },
          [MatchedJevReplayArm.SizeOnly]: {
            file: published.manifest.arms[MatchedJevReplayArm.SizeOnly].file,
            fileSha256: published.manifest.arms[MatchedJevReplayArm.SizeOnly].fileSha256,
            runId: published.manifest.arms[MatchedJevReplayArm.SizeOnly].runId,
          },
        },
      }),
    )
  })

if (import.meta.main)
  NodeRuntime.runMain(
    runBindJevReplayInputsCommand(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError(cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- offline binding command owns file and output services
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )

import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { expect, test } from 'bun:test'
import { NodePath, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Result, Schema, Sink, Stdio, Stream } from 'effect'

import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { EntryTimingExportFailure } from '@/src/intraday-replay/entry-timing-export'
import { nativeEntryTimingFixture } from '@/src/intraday-replay/entry-timing.test-support'
import { matchedCommittedDecisionFixture } from '@/src/intraday-replay/matched-entry.test-support'
import parityProvenance from '@/src/jev/fixtures/retained-v38/node-build-parity.provenance.json'
import { nativeJevDecisionEvidence, nativeJevFixture } from '@/src/jev/native.test-support'
import {
  ChartRuntimeCompatibilityError,
  checkPinnedChartPngRuntime,
  pinnedChartPngGolden,
  pinnedXenonPng,
  type ChartRuntimeProbe,
} from '@/src/jev/chart-runtime'
import { entryTimingExportUsage, runEntryTimingExportCommand } from '@/tools/research/execution/entry-timing-export'

const sourceRevision = 'a'.repeat(40)

const nixProvenance = parityProvenance.results.find((entry) => entry.runtime === 'nix')
const officialProvenance = parityProvenance.results.find((entry) => entry.runtime === 'official')
if (nixProvenance === undefined || officialProvenance === undefined)
  throw new Error('Missing node-build-parity provenance entries')

const chromiumProbe = (): ChartRuntimeProbe => ({
  runtime: {
    executable: '/usr/local/bin/node',
    node: officialProvenance.build.versions.node,
    bun: undefined,
    arch: officialProvenance.build.arch,
    platform: officialProvenance.build.platform,
    zlib: officialProvenance.build.versions.zlib,
    sharedZlib: officialProvenance.build.sharedZlib,
  },
  xenon: { bytes: 1056, pngSha256: '7d2f0a0bd044701d16dafadf8389d59fe1b28046f31e141537d1ed674f2eb50f' },
  pngSha256: officialProvenance.png.pngHash,
  bytes: officialProvenance.png.pngBytes,
})

const pinnedNixProbe = (): ChartRuntimeProbe => ({
  runtime: {
    executable: '/nix/store/node/bin/node',
    node: nixProvenance.build.versions.node,
    bun: undefined,
    arch: nixProvenance.build.arch,
    platform: nixProvenance.build.platform,
    zlib: nixProvenance.build.versions.zlib,
    sharedZlib: nixProvenance.build.sharedZlib,
  },
  xenon: pinnedXenonPng,
  pngSha256: nixProvenance.png.pngHash,
  bytes: nixProvenance.png.pngBytes,
})

const captureStdio = () => {
  const chunks: string[] = []
  const decoder = new TextDecoder()
  const sink = Sink.forEach((chunk: Uint8Array | string) =>
    Effect.sync(() => {
      chunks.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk))
    }),
  )
  return {
    output: () => chunks.join(''),
    service: Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.empty,
      stdout: () => sink,
      stderr: () => sink,
    }),
  }
}

test('pinned synthetic PNG golden matches checked-in retained v38 Node equity bars and parity provenance', () => {
  const raw: unknown = JSON.parse(
    gunzipSync(
      readFileSync(new URL('../../../src/jev/fixtures/retained-v38/node-entry-equity.json.gz', import.meta.url)),
    ).toString('utf8'),
  )
  const decoded = Schema.decodeUnknownSync(
    Schema.Struct({
      strategyDecision: Schema.Struct({
        evidence: Schema.Struct({
          batchPlan: Schema.Struct({
            candidates: Schema.Array(Schema.Unknown),
          }),
        }),
      }),
    }),
  )(raw)
  const requested = decoded.strategyDecision.evidence.batchPlan.candidates
    .map((candidate) =>
      Schema.decodeUnknownResult(
        Schema.Struct({
          status: Schema.Literal('REQUESTED'),
          request: Schema.Struct({
            request: Schema.Struct({
              chartSource: Schema.Struct({
                bars: Schema.Array(
                  Schema.Struct({
                    minuteBeforeWindowEnd: Schema.Finite,
                    open: Schema.Finite,
                    high: Schema.Finite,
                    low: Schema.Finite,
                    close: Schema.Finite,
                    volume: Schema.Finite,
                  }),
                ),
              }),
            }),
          }),
        }),
      )(candidate),
    )
    .find(Result.isSuccess)
  if (requested === undefined) throw new Error('Missing requested candidate in retained v38 Node golden')
  expect([...pinnedChartPngGolden.bars]).toEqual([...requested.success.request.request.chartSource.bars])
  expect(nixProvenance.png.pngHash).toBe(pinnedChartPngGolden.pngSha256)
  expect(nixProvenance.png.pngBytes).toBe(pinnedChartPngGolden.bytes)
  expect(officialProvenance.png.pngHash).not.toBe(pinnedChartPngGolden.pngSha256)
})

test('PNG runtime compatibility checks actual compressed output rather than a blanket zlib metadata rule', () => {
  const nixResult = checkPinnedChartPngRuntime(pinnedNixProbe)
  expect(Result.isSuccess(nixResult)).toBe(true)

  const chromiumResult = checkPinnedChartPngRuntime(chromiumProbe)
  expect(Result.isFailure(chromiumResult)).toBe(true)
  if (Result.isFailure(chromiumResult)) {
    expect(chromiumResult.failure).toBeInstanceOf(ChartRuntimeCompatibilityError)
    expect(chromiumResult.failure.expectedPngSha256).toBe(nixProvenance.png.pngHash)
    expect(chromiumResult.failure.actualPngSha256).toBe(officialProvenance.png.pngHash)
    expect(chromiumResult.failure.message).toContain('1.3.1-470d3a2')
    expect(chromiumResult.failure.message).toContain(nixProvenance.png.pngHash)
    expect(chromiumResult.failure.message).toContain(officialProvenance.png.pngHash)
    expect(chromiumResult.failure.message).toContain('nix develop')
  }

  // Scoped isolated standard zlib reproduces pinned PNG bytes even when process metadata reports bundled zlib.
  const isolatedStandardZlib = checkPinnedChartPngRuntime(() => ({
    ...chromiumProbe(),
    xenon: pinnedXenonPng,
    pngSha256: pinnedChartPngGolden.pngSha256,
    bytes: pinnedChartPngGolden.bytes,
  }))
  expect(Result.isSuccess(isolatedStandardZlib)).toBe(true)

  // A shared system zlib whose PNG bytes diverge must still fail with an actionable diagnostic.
  const divergedSharedZlib = checkPinnedChartPngRuntime(() => ({
    ...pinnedNixProbe(),
    pngSha256: '0'.repeat(64),
  }))
  expect(Result.isFailure(divergedSharedZlib)).toBe(true)

  const wrongXenon = checkPinnedChartPngRuntime(() => ({ ...pinnedNixProbe(), xenon: chromiumProbe().xenon }))
  expect(wrongXenon).toMatchObject({
    _tag: 'Failure',
    failure: {
      message: expect.stringContaining('Xenon V59'),
      actualBytes: 1056,
      expectedBytes: 1050,
      actualPngSha256: chromiumProbe().xenon.pngSha256,
      expectedPngSha256: pinnedXenonPng.pngSha256,
    },
  })
})

test('entry-timing-export --help succeeds without requiring the pinned PNG runtime', async () => {
  const stdio = captureStdio()
  await Effect.runPromise(
    runEntryTimingExportCommand(['--help']).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- test boundary provides isolated services
      Effect.provide(
        Layer.mergeAll(
          NodePath.layer,
          Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
          Layer.succeed(Stdio.Stdio, stdio.service),
        ),
      ),
    ),
  )
  expect(stdio.output()).toBe(`${entryTimingExportUsage}\n`)
})

test('entry-timing-export fails early under Bun before reading files and reports the PNG/zlib cause', async () => {
  let fileOpens = 0
  const fallback = FileSystem.makeNoop({})
  const stdio = captureStdio()
  const args = [
    '--planning-trace',
    '/private/planning.json',
    '--planning-trace-sha256',
    'a'.repeat(64),
    '--binding-trace',
    '/private/binding.json',
    '--binding-trace-sha256',
    'b'.repeat(64),
    '--decision',
    '/private/decision.json',
    '--decision-sha256',
    'c'.repeat(64),
    '--source-revision',
    sourceRevision,
    '--output',
    '/private/out',
  ]
  const failure = await Effect.runPromise(
    runEntryTimingExportCommand(args).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- test boundary provides isolated services
      Effect.provide(
        Layer.mergeAll(
          NodePath.layer,
          Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              open: (path, options) => {
                fileOpens += 1
                return fallback.open(path, options)
              },
            }),
          ),
          Layer.succeed(Stdio.Stdio, stdio.service),
        ),
      ),
      Effect.flip,
    ),
  )
  expect(fileOpens).toBe(0)
  expect(failure).toBeInstanceOf(EntryTimingExportFailure)
  if (failure instanceof EntryTimingExportFailure) {
    expect(failure.cause).toBeInstanceOf(ChartRuntimeCompatibilityError)
    expect(failure.message).toContain(pinnedChartPngGolden.pngSha256)
    expect(failure.message).toContain('zlib')
    expect(failure.message).toContain('nix develop')
    expect(failure.message).not.toBe('Entry timing evidence could not be verified')
  }
})

test('entry-timing-export rejects wrong Chromium-zlib runtime early and preserves strict decision verification when compatible', async () => {
  const program = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const native = nativeJevFixture()
    const decision = yield* matchedCommittedDecisionFixture(native, nativeJevDecisionEvidence(native))
    const fixture = nativeEntryTimingFixture(decision, sourceRevision)
    const input = fixture.input()
    const planningPath = `${directory}/planning.json`
    const bindingPath = `${directory}/binding.json`
    const decisionPath = `${directory}/decision.json`
    yield* fs.writeFile(planningPath, input.planningTraceBytes)
    yield* fs.writeFile(bindingPath, input.bindingTraceBytes)
    yield* fs.writeFile(decisionPath, input.decisionBytes)
    const argsFor = (outputPath: string, decisionFile = decisionPath, decisionDigest = input.decisionSha256) => [
      '--planning-trace',
      planningPath,
      '--planning-trace-sha256',
      input.planningTraceSha256,
      '--binding-trace',
      bindingPath,
      '--binding-trace-sha256',
      input.bindingTraceSha256,
      '--decision',
      decisionFile,
      '--decision-sha256',
      decisionDigest,
      '--source-revision',
      sourceRevision,
      '--output',
      outputPath,
    ]

    const chromiumOutput = `${directory}/chromium-output`
    const chromiumFailure = yield* runEntryTimingExportCommand(argsFor(chromiumOutput), () =>
      checkPinnedChartPngRuntime(chromiumProbe),
    ).pipe(Effect.provideService(Stdio.Stdio, captureStdio().service), Effect.flip)
    expect(chromiumFailure).toBeInstanceOf(EntryTimingExportFailure)
    if (chromiumFailure instanceof EntryTimingExportFailure) {
      expect(chromiumFailure.message).toContain('1.3.1-470d3a2')
      expect(chromiumFailure.message).toContain(officialProvenance.png.pngHash)
      expect(chromiumFailure.message).toContain(nixProvenance.png.pngHash)
    }
    expect(yield* fs.exists(chromiumOutput)).toBe(false)

    const validOutput = `${directory}/valid-output`
    const stdio = captureStdio()
    const receipt = yield* runEntryTimingExportCommand(argsFor(validOutput), () =>
      checkPinnedChartPngRuntime(pinnedNixProbe),
    ).pipe(Effect.provideService(Stdio.Stdio, stdio.service))
    expect(receipt).toBeDefined()
    if (receipt !== undefined) {
      expect(sha256(yield* fs.readFile(`${validOutput}/timing.json`))).toBe(receipt.timing.sha256)
      expect(JSON.parse(stdio.output())).toMatchObject({
        outputPath: validOutput,
        receiptHash: receipt.receiptHash,
        timingSha256: receipt.timing.sha256,
      })
    }

    // Compatible runtime preflight never weakens decision signature/content-hash validation.
    const tamperedContentHash = { ...decision, contentHash: 'f'.repeat(64) }
    const tamperedBytes = new TextEncoder().encode(JSON.stringify(tamperedContentHash))
    const tamperedPath = `${directory}/tampered-decision.json`
    const tamperedOutput = `${directory}/tampered-output`
    yield* fs.writeFile(tamperedPath, tamperedBytes)
    const tamperedResult = yield* runEntryTimingExportCommand(
      argsFor(tamperedOutput, tamperedPath, sha256(tamperedBytes)),
      () => checkPinnedChartPngRuntime(pinnedNixProbe),
    ).pipe(Effect.provideService(Stdio.Stdio, captureStdio().service), Effect.result)
    expect(Result.isFailure(tamperedResult)).toBe(true)
    expect(yield* fs.exists(tamperedOutput)).toBe(false)

    const { contentHash: _ignored, ...material } = decision
    const target = decision.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Missing native Jev v7 target')
    const rehashedMaterial = {
      ...material,
      strategyDecision: {
        ...target,
        selectedSymbols: [],
      },
    }
    const rehashed = {
      ...rehashedMaterial,
      contentHash: Result.getOrThrow(canonicalHashV1Result(rehashedMaterial)),
    }
    const rehashedBytes = new TextEncoder().encode(JSON.stringify(rehashed))
    const rehashedPath = `${directory}/rehashed-decision.json`
    const rehashedOutput = `${directory}/rehashed-output`
    yield* fs.writeFile(rehashedPath, rehashedBytes)
    const rehashedResult = yield* runEntryTimingExportCommand(
      argsFor(rehashedOutput, rehashedPath, sha256(rehashedBytes)),
      () => checkPinnedChartPngRuntime(pinnedNixProbe),
    ).pipe(Effect.provideService(Stdio.Stdio, captureStdio().service), Effect.result)
    expect(Result.isFailure(rehashedResult)).toBe(true)
    expect(yield* fs.exists(rehashedOutput)).toBe(false)
  }).pipe(
    Effect.scoped,
    // @effect-diagnostics-next-line strictEffectProvide:off -- test owns scoped temporary filesystem
    Effect.provide(NodeServices.layer),
  )
  await Effect.runPromise(program)
}, 30_000)

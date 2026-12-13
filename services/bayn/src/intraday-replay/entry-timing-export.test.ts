import { beforeAll, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Buffer } from 'node:buffer'
import { Effect, Exit, FileSystem, Result, Schema } from 'effect'

import { parseEntryTimingExportArgs } from '@/tools/research/execution/entry-timing-export'
import { sha256, canonicalHashV1Result } from '../hash'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import { makeJevEntryQuery } from '../jev/observation-query'
import { jevPricingQuery } from '../jev/runtime'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { type ExecutionDecisionDocument } from '../shadow-decision-contract'
import { ObservedStageOutcome, observedStageOutcomeAttribute } from '../telemetry'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { EntryTimingReceiptSchema } from './entry-timing'
import { buildEntryTimingExport, entryTimingMaximumInputBytes, exportEntryTiming } from './entry-timing-export'
import { matchedCommittedDecisionFixture, matchedCommittedTargetFixture } from './matched-entry.test-support'
import { nativeEntryTimingFixture } from './entry-timing.test-support'

const sourceRevision = 'a'.repeat(40)
const ms = 1_000_000n
let retained: { enter: ExecutionDecisionDocument; abstain: ExecutionDecisionDocument } | undefined
beforeAll(async () => {
  retained = await Effect.runPromise(
    Effect.gen(function* () {
      const native = nativeJevFixture()
      return {
        enter: yield* matchedCommittedDecisionFixture(native, nativeJevDecisionEvidence(native)),
        abstain: yield* matchedCommittedDecisionFixture(native, nativeJevDecisionEvidence(native, false)),
      }
    }),
  )
})

const fixture = (abstain = false) => {
  if (retained === undefined) throw new Error('Native timing fixtures are not prepared')
  return nativeEntryTimingFixture(abstain ? retained.abstain : retained.enter, sourceRevision)
}

test.each([-500n, 500n])('keeps native wall timing independent of a %sms trace-clock offset', (offsetMs) => {
  const f = fixture()
  for (const span of f.spans) {
    span.startTimeUnixNano = String(BigInt(span.startTimeUnixNano) + offsetMs * ms)
    span.endTimeUnixNano = String(BigInt(span.endTimeUnixNano) + offsetMs * ms)
  }
  const result = Result.getOrThrow(buildEntryTimingExport(f.input()))
  expect(result.timing.decisionCommittedAt).toBe(new Date(Number(f.commitNanos / ms + 1n)).toISOString())
})

test.each([false, true])('exports exact native timing with a conservative commit bound, abstention=%s', (abstain) => {
  const f = fixture(abstain)
  const result = Result.getOrThrow(buildEntryTimingExport(f.input()))
  expect(Result.isSuccess(Schema.decodeUnknownResult(EntryTimingReceiptSchema)(result.timing))).toBeTrue()
  expect(result.timing.decisionHash).toBe(f.decision.contentHash)
  expect(result.timing.deterministicSymbol).toBe('AAPL')
  expect(f.target.selectedSymbols).toEqual(abstain ? [] : ['AAPL'])
  const receiptNanos = intradayInstantNanos(result.timing.decisionCommittedAt)
  expect(receiptNanos).toBe(f.commitNanos + 248_266n)
  expect(receiptNanos - f.commitNanos).toBeGreaterThanOrEqual(0n)
  expect(receiptNanos - f.commitNanos).toBeLessThan(ms)
  expect(result.receipt.commitment).toEqual({
    policy: 'UPPER_BOUND_NATIVE_MILLISECOND',
    clock: 'effect.Clock.currentTimeMillis',
    observedAt: new Date(Number(f.commitNanos / ms)).toISOString(),
    receiptAt: result.timing.decisionCommittedAt,
    addedMilliseconds: 1,
  })
  expect(result.receipt.spans.commit.endTimeUnixNano).toBe(String(f.commitNanos))
  expect(result.receipt.timing.sha256).toBe(sha256(result.timingText))
  const { receiptHash, ...material } = result.receipt
  expect(receiptHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  expect(result.receipt.qualification).toBe('UNQUALIFIED')
  expect(result.receipt.scope).toBe('OBSERVED_ENTRY_TIMING_ONLY')
})

test.each([true, false])(
  'v47 exports native timing without a momentum pick with optional SPY bars present=%s',
  async (present) => {
    const native = nativeJevFixture()
    const query = makeJevEntryQuery({
      protocol: native.protocol,
      calendar: native.query.calendar,
      sessionDate: native.query.sessionDate,
      observedAtMs: Date.parse(native.query.observedAt),
      candidates: ['AAPL'],
    })
    const { snapshot } = streamingFixtureFromRaw(
      {
        bars: present ? native.snapshot.bars : native.snapshot.bars.filter((bar) => bar.symbol !== 'SPY'),
        quotes: native.snapshot.quotes.filter((quote) => quote.symbol !== 'SPY'),
        trades: native.snapshot.trades.filter((trade) => trade.symbol !== 'SPY'),
      },
      query,
    )
    const observation = Result.getOrThrow(makeJevObservation({ ...native.input, snapshot }))
    const source = { ...native, snapshot, observation }
    const decision = await Effect.runPromise(matchedCommittedDecisionFixture(source, nativeJevDecisionEvidence(source)))
    const trace = nativeEntryTimingFixture(decision, sourceRevision)
    expect(trace.target.selectedSymbols).toEqual(['AAPL'])
    expect(snapshot.bars.some((bar) => bar.symbol === 'SPY')).toBe(present)
    expect(snapshot.latestQuotes['SPY']).toBeUndefined()
    const result = Result.getOrThrow(buildEntryTimingExport(trace.input()))
    expect(result.timing.decisionHash).toBe(decision.contentHash)
    expect(result.timing.deterministicSymbol).toBeNull()
    expect(result.receipt.qualification).toBe('UNQUALIFIED')
    expect(result.receipt.limitations.some((line) => line.includes('Control selection is unavailable'))).toBe(true)
  },
)

test.each([true, false])('exports a native short with benchmark in scope=%s', async (momentum) => {
  const short = Result.getOrThrow(shortNativeEntryFixture(undefined, undefined, momentum))
  const query = Result.getOrThrow(
    jevPricingQuery(
      short.draft,
      short.protocol,
      short.snapshot.manifest.calendar,
      short.decision.decidedAt,
      short.decision.selectedSymbols,
      IntradaySnapshotPurpose.EntryPricing,
    ),
  )
  const raw = makeJevMarketTestSnapshot(short.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.02 })
  const pricing = streamingFixtureFromRaw(raw, query).snapshot
  const decision = await Effect.runPromise(
    matchedCommittedTargetFixture({ ...short, observation: short.ownedObservation }, short.decision, '1', pricing),
  )
  const f = nativeEntryTimingFixture(decision, sourceRevision)
  expect(f.target.targetWeights['AAPL']).toBeLessThan(0)
  expect(f.target.targetWeights['AAPL']).toBeGreaterThanOrEqual(-0.2)
  expect(short.snapshot.manifest.symbols.includes('SPY')).toBe(momentum)
  const result = Result.getOrThrow(buildEntryTimingExport(f.deferred().input()))
  expect(result.timing.decisionHash).toBe(decision.contentHash)
  expect(result.timing.deterministicSymbol).toBe(momentum ? 'AAPL' : null)
  expect(result.receipt.qualification).toBe('UNQUALIFIED')
})

test('binds the original planning pass to a later durable decision pass on the same worker', () => {
  const f = fixture()
  const deferred = f.deferred()
  const input = deferred.input()
  const result = Result.getOrThrow(buildEntryTimingExport(input))
  expect(result.timing).toEqual(Result.getOrThrow(buildEntryTimingExport(f.input())).timing)
  expect(result.receipt.inputs.planningTrace.sha256).toBe(input.planningTraceSha256)
  expect(result.receipt.inputs.bindingTrace.sha256).toBe(input.bindingTraceSha256)
  expect(result.receipt.spans.planningPass.traceId).not.toBe(result.receipt.spans.bindingPass.traceId)
  expect(result.receipt.schemaVersion).toBe('bayn.jev-entry-timing-export.v3')
  const resource = deferred.planningTrace.batches[0]?.resource
  const instance = resource?.attributes.find((value) => value.key === 'service.instance.id')
  if (instance === undefined) throw new Error('Missing deferred worker')
  instance.value = { stringValue: 'another-worker' }
  expect(Result.isFailure(buildEntryTimingExport(deferred.input()))).toBeTrue()
})

test('rejects two different payloads for the same Tempo trace ID', () => {
  const f = fixture()
  const input = f.input()
  const differentCut = new TextEncoder().encode(JSON.stringify(f.trace, null, 2))
  expect(
    Result.isFailure(
      buildEntryTimingExport({ ...input, bindingTraceBytes: differentCut, bindingTraceSha256: sha256(differentCut) }),
    ),
  ).toBeTrue()
})

test('bounds the entire native millisecond bucket even when the trace end is exact', () => {
  const f = fixture()
  const commit = f.byName('bayn.postgres.commit')
  commit.endTimeUnixNano = String(f.commitNanos - 751_734n)
  const result = Result.getOrThrow(buildEntryTimingExport(f.input()))
  expect(result.receipt.commitment.addedMilliseconds).toBe(1)
  expect(intradayInstantNanos(result.timing.decisionCommittedAt)).toBe(BigInt(commit.endTimeUnixNano) + ms)
})

test.each([
  'bayn.jev.batch-plan',
  'bayn.jev.entry-decision-binding',
  'bayn.postgres.writer-fence',
  'bayn.postgres.commit',
  'bayn.execution.cycle-pass',
])('rejects missing %s', (name) => {
  const f = fixture()
  f.spans.splice(
    f.spans.findIndex((span) => span.name === name),
    1,
  )
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test.each([
  'bayn.jev.batch-plan',
  'bayn.jev.entry-decision-binding',
  'bayn.postgres.writer-fence',
  'bayn.postgres.commit',
])('rejects ambiguous %s', (name) => {
  const f = fixture()
  f.spans.push({ ...structuredClone(f.byName(name)), spanId: Buffer.alloc(8, 9).toString('base64') })
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test.each([ObservedStageOutcome.Failed, ObservedStageOutcome.Pending, ObservedStageOutcome.Interrupted, undefined])(
  'rejects a commit without an explicit successful outcome: %s',
  (outcome) => {
    const f = fixture()
    const commit = f.byName('bayn.postgres.commit')
    if (outcome === undefined) {
      commit.status = { code: 'STATUS_CODE_OK' }
      commit.attributes = commit.attributes.filter(({ key }) => key !== observedStageOutcomeAttribute)
    } else {
      f.set(commit, observedStageOutcomeAttribute, { stringValue: outcome })
    }
    expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
  },
)

test('rejects a commit whose OTLP error contradicts the success annotation', () => {
  const f = fixture()
  f.byName('bayn.postgres.commit').status = { code: 'STATUS_CODE_ERROR' }
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test.each(['bayn.entry_timing.binding_changed', 'bayn.entry_timing.binding_accepted'])('rejects false %s', (key) => {
  const f = fixture()
  f.set(f.byName('bayn.jev.entry-decision-binding'), key, { boolValue: false })
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test('rejects an unrelated matching commit and a rollback under the writer fence', () => {
  for (const unrelated of [true, false]) {
    const f = fixture()
    const commit = f.byName('bayn.postgres.commit')
    if (unrelated) commit.parentSpanId = f.byName('bayn.execution.cycle-pass').spanId
    else
      f.spans.push({
        ...structuredClone(commit),
        name: 'bayn.postgres.rollback',
        spanId: Buffer.alloc(8, 9).toString('base64'),
      })
    expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
  }
})

test.each(['decision_hash', 'batch_id', 'batch_completed_at'])('rejects a substituted commit %s', (key) => {
  const f = fixture()
  f.set(f.byName('bayn.postgres.commit'), `bayn.entry_timing.${key}`, { stringValue: 'f'.repeat(64) })
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test.each(['observation_hash', 'snapshot_hash'])('rejects planning identity substitution: %s', (key) => {
  const f = fixture()
  f.set(f.byName('bayn.jev.batch-plan'), `bayn.entry_timing.${key}`, { stringValue: 'f'.repeat(64) })
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test('rejects source, process and same-trace ancestry substitution', () => {
  const source = fixture()
  expect(Result.isFailure(buildEntryTimingExport({ ...source.input(), sourceRevision: 'b'.repeat(40) }))).toBeTrue()
  const processFixture = fixture()
  const foreign = structuredClone(processFixture.trace.batches[0])
  if (foreign === undefined) throw new Error('Missing trace batch')
  foreign.resource.attributes = foreign.resource.attributes.map((value) =>
    value.key === 'service.instance.id' ? { ...value, value: { stringValue: 'other-worker' } } : value,
  )
  const foreignScope = foreign.scopeSpans[0]
  if (foreignScope === undefined) throw new Error('Missing trace scope')
  foreignScope.spans.splice(0)
  const planning = processFixture.byName('bayn.jev.batch-plan')
  processFixture.spans.splice(processFixture.spans.indexOf(planning), 1)
  foreignScope.spans.push(planning)
  processFixture.trace.batches.push(foreign)
  expect(Result.isFailure(buildEntryTimingExport(processFixture.input()))).toBeTrue()
  const trace = fixture()
  trace.byName('bayn.postgres.commit').traceId = Buffer.alloc(16, 8).toString('base64')
  expect(Result.isFailure(buildEntryTimingExport(trace.input()))).toBeTrue()
}, 30_000)

test.each([
  'zero',
  'short',
  'hex',
  'noncanonical',
  'numeric-enum',
  'duplicate-span',
  'duplicate-attribute',
  'cyclic-parent',
  'malformed-nanos',
])('rejects malformed Tempo evidence: %s', (scenario) => {
  const f = fixture()
  const commit = f.byName('bayn.postgres.commit')
  switch (scenario) {
    case 'zero':
      commit.spanId = Buffer.alloc(8).toString('base64')
      break
    case 'short':
      commit.spanId = Buffer.alloc(7, 3).toString('base64')
      break
    case 'hex':
      commit.spanId = '0303030303030303'
      break
    case 'noncanonical':
      commit.spanId = `${commit.spanId}\n`
      break
    case 'numeric-enum':
      commit.status = { code: '1' }
      break
    case 'duplicate-span':
      f.spans.push(structuredClone(commit))
      break
    case 'duplicate-attribute':
      commit.attributes.push(structuredClone(commit.attributes[0] ?? { key: 'missing', value: {} }))
      break
    case 'cyclic-parent':
      f.byName('bayn.execution.cycle-pass').parentSpanId = commit.spanId
      break
    case 'malformed-nanos':
      commit.endTimeUnixNano = 'not-a-number'
      break
  }
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test('checks raw nanosecond containment before millisecond quantization', () => {
  const f = fixture()
  f.byName('bayn.postgres.writer-fence').endTimeUnixNano = String(f.commitNanos - 1n)
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test('requires readiness within its explicit native cycle-pass interval', () => {
  const f = fixture()
  const cyclePass = f.byName('bayn.execution.cycle-pass')
  f.set(cyclePass, 'bayn.native_wall.started_at', { stringValue: new Date(Number(f.observed / ms + 1n)).toISOString() })
  expect(Result.isSuccess(buildEntryTimingExport(f.input()))).toBeTrue()
  f.set(cyclePass, 'bayn.native_wall.started_at', { stringValue: new Date(Number(f.observed / ms + 2n)).toISOString() })
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
})

test.each(['missing', 'foreign-clock', 'reversed', 'outside-parent', 'fractional-millisecond'])(
  'rejects invalid native wall provenance: %s',
  (scenario) => {
    const f = fixture()
    const commit = f.byName('bayn.postgres.commit')
    switch (scenario) {
      case 'missing':
        commit.attributes = commit.attributes.filter(({ key }) => key !== 'bayn.native_wall.clock')
        break
      case 'foreign-clock':
        f.set(commit, 'bayn.native_wall.clock', { stringValue: 'trace-unix-nanos' })
        break
      case 'reversed':
        f.set(commit, 'bayn.native_wall.finished_at', { stringValue: new Date(Number(f.created / ms)).toISOString() })
        break
      case 'outside-parent':
        f.set(commit, 'bayn.native_wall.finished_at', {
          stringValue: new Date(Number(f.commitNanos / ms + 1n)).toISOString(),
        })
        break
      case 'fractional-millisecond':
        f.set(commit, 'bayn.native_wall.finished_at', {
          stringValue: new Date(Number(f.commitNanos / ms)).toISOString().replace('Z', '001Z'),
        })
        break
    }
    expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
  },
)

test('rejects clock reversals and a selection annotation outside its actual planning span', () => {
  const f = fixture()
  const plan = f.byName('bayn.jev.batch-plan')
  f.set(plan, 'bayn.entry_timing.deterministic_selected_at', {
    stringValue: new Date(Number(f.observed / ms)).toISOString(),
  })
  expect(Result.isFailure(buildEntryTimingExport(f.input()))).toBeTrue()
  const backwards = fixture()
  backwards.byName('bayn.postgres.commit').endTimeUnixNano = String(f.created - 1n)
  expect(Result.isFailure(buildEntryTimingExport(backwards.input()))).toBeTrue()
})

test('rejects changed bytes, changed native identities and old protocols without fallback', () => {
  const f = fixture()
  expect(Result.isFailure(buildEntryTimingExport({ ...f.input(), decisionSha256: 'f'.repeat(64) }))).toBeTrue()
  expect(Result.isFailure(buildEntryTimingExport({ ...f.input(), planningTraceSha256: 'f'.repeat(64) }))).toBeTrue()
  expect(Result.isFailure(buildEntryTimingExport(f.input({ ...f.decision, contentHash: 'f'.repeat(64) })))).toBeTrue()
  const old = {
    ...f.decision,
    strategyDecision: {
      ...f.target,
      evidence: {
        ...f.target.evidence,
        observation: {
          ...f.target.evidence.observation,
          protocol: { ...f.target.evidence.observation.protocol, schemaVersion: 'bayn.jev.protocol.v11' },
        },
      },
    },
  }
  expect(Result.isFailure(buildEntryTimingExport(f.input(old)))).toBeTrue()
})

test('writes private new outputs only after verifying bounded pinned input bytes', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const f = fixture()
      const input = f.deferred().input()
      const planningTracePath = `${directory}/planning-trace.json`
      const bindingTracePath = `${directory}/binding-trace.json`
      const decisionPath = `${directory}/decision.json`
      yield* fs.writeFile(planningTracePath, input.planningTraceBytes)
      yield* fs.writeFile(bindingTracePath, input.bindingTraceBytes)
      yield* fs.writeFile(decisionPath, input.decisionBytes)
      const args = {
        planningTracePath,
        bindingTracePath,
        decisionPath,
        planningTraceSha256: input.planningTraceSha256,
        bindingTraceSha256: input.bindingTraceSha256,
        decisionSha256: input.decisionSha256,
        sourceRevision,
        outputPath: `${directory}/new-output`,
      }
      const receipt = yield* exportEntryTiming(args)
      expect(sha256(yield* fs.readFile(`${args.outputPath}/timing.json`))).toBe(receipt.timing.sha256)
      expect((yield* fs.stat(args.outputPath)).mode & 0o777).toBe(0o700)
      expect((yield* fs.stat(`${args.outputPath}/timing.json`)).mode & 0o777).toBe(0o600)
      expect((yield* fs.stat(`${args.outputPath}/receipt.json`)).mode & 0o777).toBe(0o600)
      expect(Exit.isFailure(yield* Effect.exit(exportEntryTiming(args)))).toBeTrue()
      const invalidOutput = `${directory}/invalid-output`
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            exportEntryTiming({ ...args, outputPath: invalidOutput, bindingTraceSha256: 'f'.repeat(64) }),
          ),
        ),
      ).toBeTrue()
      expect(yield* fs.exists(invalidOutput)).toBeFalse()
      yield* fs.writeFile(planningTracePath, new Uint8Array(entryTimingMaximumInputBytes + 1))
      expect(Exit.isFailure(yield* Effect.exit(exportEntryTiming({ ...args, outputPath: invalidOutput })))).toBeTrue()
      expect(yield* fs.exists(invalidOutput)).toBeFalse()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('command requires unique flags, pinned inputs and an explicit source', () => {
  const args = [
    '--planning-trace',
    '/private/planning-trace.json',
    '--planning-trace-sha256',
    'a'.repeat(64),
    '--binding-trace',
    '/private/binding-trace.json',
    '--binding-trace-sha256',
    'c'.repeat(64),
    '--decision',
    '/private/decision.json',
    '--decision-sha256',
    'b'.repeat(64),
    '--source-revision',
    sourceRevision,
    '--output',
    '/private/new-output',
  ]
  expect(Result.isSuccess(parseEntryTimingExportArgs(args))).toBeTrue()
  expect(Result.isSuccess(parseEntryTimingExportArgs(['--help']))).toBeTrue()
  for (const invalid of [
    [],
    args.slice(0, -2),
    [...args, '--binding-trace', '/other'],
    [...args, '--unknown', 'value'],
    ['--help', 'extra'],
    args.map((value) => (value === sourceRevision ? 'development' : value)),
  ])
    expect(Result.isFailure(parseEntryTimingExportArgs(invalid))).toBeTrue()
})

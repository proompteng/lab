import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { Cause, Effect, Exit, Fiber, Metric, Result, Schedule, Tracer } from 'effect'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import {
  constructExecutionDecision,
  constructObserveShadowDecision as constructObservation,
  type ExecutionDecisionInput,
} from './shadow-decision'
import { decideJevEntry, isOwnedJevEntryTarget } from './jev/decision'
import { decideJevExit, JevExitReason } from './jev/exit'
import { decodeJevPortfolio, JevPurpose } from './jev/portfolio'
import { nativeJevFixture } from './jev/native.test-support'
import { reconciledStateHash } from './reconciliation/broker-model'
import { OrderSide, OrderStatus, OrderType, ReconciliationStatus, TimeInForce, type Order } from './execution/contracts'
import { canonicalHashV1Result } from './hash'
import { isFrozenEvidence } from './immutable-evidence'
import { decisionConstructionFixture } from './shadow-decision-worker.test-support'
import {
  decodeCycleDecisionDocument,
  executionDecisionPlannerInput,
  makeExecutionDecisionDocument,
  type ExecutionDecisionDocument,
} from './shadow-decision-contract'
import {
  markOwnedExecutionMarketDataBinding,
  retainVerifiedExecutionMarketDataRows,
  verifiedExecutionMarketDataRowsSnapshot,
} from './shadow-decision-contract/market-data-binding'
import { makeDecisionConstruction, type DecisionConstructionShape } from './decision-construction'
import { planTargets, quoteBoundTargetPlannerInputSchemaVersion } from './target-planner/index'
import { executionMarketDataBinding, adverseClosingQuotePrices } from './observe-composition/intraday-market-data'
import { intradayReferencePrices } from './observe-composition/decision-builder/reference-prices'
import { reduceRiskInputs } from './observe-composition/decision-builder/risk-inputs'
import { persistIntradayRecordRows } from './market-data/intraday/verification'
import { makeJevMarketTestSnapshot } from './testing/jev-market-fixture'
import { streamingFixtureFromRaw } from './testing/streaming-market-fixture'
import { IntradaySnapshotPurpose } from './market-data/intraday/model'
import { jevPricingQuery } from './jev/runtime'

let directory: string
let input: ExecutionDecisionInput
let expected: ExecutionDecisionDocument
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'bayn-decision-worker-'))
  await Bun.write(join(directory, 'package.json'), JSON.stringify({ type: 'module' }))
  const built = await Bun.build({
    entrypoints: [
      'decision-construction-worker.ts',
      'shadow-decision.ts',
      'decision-construction.ts',
      'shadow-decision-worker.test-support.ts',
    ].map((file) => join(import.meta.dir, file)),
    outdir: directory,
    target: 'node',
  })
  if (!built.success) throw new AggregateError(built.logs, 'Decision worker fixture could not build')
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  input = fixture.input
  expected = fixture.expected
})
afterAll(async () => {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
})

const spawn = () => new Worker(join(directory, 'decision-construction-worker.js'))
const constructionTrace = (rejectLifecycle = false) => {
  const spans: Tracer.NativeSpan[] = []
  let annotations = 0
  const tracer = Tracer.make({
    span(options) {
      const span = new (class extends Tracer.NativeSpan {
        override attribute(key: string, value: unknown) {
          if (key === 'bayn.decision.worker.lifecycle') {
            annotations++
            if (rejectLifecycle) throw new Error('Synthetic diagnostic sink failure')
          }
          super.attribute(key, value)
        }
      })(options)
      if (span.name === 'bayn.execution.decision-build') spans.push(span)
      return span
    },
  })
  return {
    tracer,
    spans,
    annotations: () => annotations,
    lifecycle: () =>
      spans.map((span) =>
        Object.fromEntries([...span.attributes].filter(([key]) => key.startsWith('bayn.decision.worker.'))),
      ),
  }
}
const lifecycle = (value: 'cold' | 'reused') => ({ 'bayn.decision.worker.lifecycle': value })
const usingBuilder = <A, E>(use: (builder: DecisionConstructionShape) => Effect.Effect<A, E>, makeWorker = spawn) =>
  Effect.scoped(makeDecisionConstruction(makeWorker).pipe(Effect.flatMap(use)))

test('real decision worker memory reaches parent metrics and clears on scoped termination', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const active = yield* usingBuilder((builder) =>
        Effect.gen(function* () {
          const document = yield* builder.execution(input)
          yield* TestClock.adjust('15 seconds')
          return { document, metrics: yield* PrometheusMetrics.format() }
        }),
      )
      return { ...active, closed: yield* PrometheusMetrics.format() }
    }).pipe(Effect.provide(TestClock.layer()), Effect.provideService(Metric.MetricRegistry, new Map())),
  )
  expect(result.document).toEqual(expected)
  expect(result.metrics).toMatch(
    /bayn_runtime_memory_bytes\{isolate="decision-construction",kind="heap_used"\} [1-9][0-9]*\n/,
  )
  expect(result.metrics).toMatch(
    /bayn_runtime_memory_sample_timestamp_seconds\{isolate="decision-construction"\} [1-9]/,
  )
  expect(result.closed).toContain('bayn_runtime_memory_sample_timestamp_seconds{isolate="decision-construction"} 0\n')
})
const waitForStart = (signals: Int32Array) =>
  Effect.sync(() => Atomics.load(signals, 0)).pipe(
    Effect.repeat({ until: (value) => value === 1, schedule: Schedule.spaced('1 millis') }),
    Effect.timeout('2 seconds'),
  )
const blockedWorker = (signals: Int32Array) =>
  new Worker(
    `
  const { workerData } = require('node:worker_threads');
  const signals = new Int32Array(workerData);
  Atomics.store(signals, 0, 1);
  Atomics.wait(signals, 1, 0);
`,
    { eval: true, workerData: signals.buffer },
  )

test('scoped worker reuse preserves independent documents, hashes and owned validation receipts', async () => {
  const trace = constructionTrace()
  let worker: Worker | undefined
  let spawns = 0
  const makeWorker = () => {
    spawns++
    worker = spawn()
    return worker
  }
  await Effect.runPromise(
    usingBuilder(
      (builder) =>
        Effect.gen(function* () {
          for (let i = 0; i < 3; i++) {
            const actual = yield* builder.execution(structuredClone(input))
            expect(actual).toEqual(expected)
            expect(Object.isFrozen(actual)).toBe(true)
            expect(Object.isFrozen(actual.strategyDecision)).toBe(true)
            expect(Result.getOrThrow(decodeCycleDecisionDocument(actual))).toBe(actual)
            expect(worker?.threadId).not.toBe(-1)
            expect(worker?.listenerCount('message')).toBe(0)
            expect(worker?.listenerCount('error')).toBe(1)
            expect(worker?.listenerCount('exit')).toBe(1)
          }
          expect(spawns).toBe(1)
        }),
      makeWorker,
    ).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
  )
  expect(trace.lifecycle()).toEqual([lifecycle('cold'), lifecycle('reused'), lifecycle('reused')])
  expect(worker?.threadId).toBe(-1)
  expect(worker?.listenerCount('error')).toBe(0)
  expect(worker?.listenerCount('exit')).toBe(0)
}, 10_000)

test('observation construction preserves its risk rejection across the thread boundary', async () => {
  const trace = constructionTrace()
  const { authorityGenerationHash: _generation, riskContext: _risk, executionSession: _session, ...observation } = input
  const actual = await Effect.runPromise(
    usingBuilder((builder) => builder.observe(observation)).pipe(
      Effect.result,
      Effect.provideService(Tracer.Tracer, trace.tracer),
    ),
  )
  expect(trace.lifecycle()).toEqual([lifecycle('cold')])
  const expected = await Effect.runPromise(constructObservation(observation).pipe(Effect.result))
  expect(Result.isFailure(actual)).toBe(true)
  expect(Result.isFailure(expected)).toBe(true)
  if (Result.isFailure(actual) && Result.isFailure(expected)) {
    expect(actual.failure.failure).toBe(expected.failure.failure)
    expect(actual.failure.message).toBe(expected.failure.message)
  }
}, 10_000)

test('the production Node build keeps controller timers responsive while constructing the same decision', async () => {
  const script = join(directory, 'check-responsiveness.mjs')
  await Bun.write(
    script,
    `
    import { Effect } from ${JSON.stringify(import.meta.resolve('effect'))};
    import { constructExecutionDecision as direct } from ${JSON.stringify(join(directory, 'shadow-decision.js'))};
    import { buildExecutionDecision, DecisionConstructionLive } from ${JSON.stringify(join(directory, 'decision-construction.js'))};
    import { decisionConstructionFixture } from ${JSON.stringify(join(directory, 'shadow-decision-worker.test-support.js'))};
    const { input } = await Effect.runPromise(decisionConstructionFixture);
    async function measure(build) {
      let constructing = true;
      let timerDuringConstruction = false;
      const probe = new Promise(resolve => setTimeout(() => {
        timerDuringConstruction = constructing;
        resolve();
      }, 0));
      const started = performance.now();
      const result = await Effect.runPromise(build(input));
      constructing = false;
      await probe;
      return { hash: result.contentHash, durationMs: performance.now() - started, timerDuringConstruction };
    }
    const threaded = input => buildExecutionDecision(input).pipe(Effect.provide(DecisionConstructionLive));
    console.log(JSON.stringify({ direct: await measure(direct), threaded: await measure(threaded) }));
  `,
  )
  const process = Bun.spawn(['node', script], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  const measured = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
  expect(measured.threaded.hash).toBe(measured.direct.hash)
  expect(measured.direct.timerDuringConstruction).toBe(false)
  expect(measured.threaded.timerDuringConstruction).toBe(true)
}, 20_000)

test('validation errors retain the domain failure and cause across the thread boundary', async () => {
  const result = await Effect.runPromise(
    usingBuilder((builder) =>
      builder.execution({
        ...input,
        snapshot: { ...input.snapshot, contentHash: '0'.repeat(64) },
      }),
    ).pipe(Effect.result),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({ _tag: 'ShadowDecisionError', failure: 'binding' })
    expect(result.failure.cause).toBeDefined()
  }
}, 10_000)

test('controller timers advance during synchronous worker work and cancellation terminates that work', async () => {
  const signals = new Int32Array(new SharedArrayBuffer(8))
  let worker: Worker | undefined
  const makeWorker = () => {
    worker = blockedWorker(signals)
    return worker
  }
  await Effect.runPromise(
    usingBuilder(
      (builder) =>
        Effect.gen(function* () {
          const running = yield* builder.execution(input).pipe(Effect.forkChild)
          yield* waitForStart(signals)
          yield* Effect.sleep('20 millis')
          expect(worker?.threadId).not.toBe(-1)
          yield* Fiber.interrupt(running)
          expect(worker?.threadId).toBe(-1)
        }),
      makeWorker,
    ),
  )
}, 10_000)

test('only one construction runs and interruption releases the permit after termination', async () => {
  const trace = constructionTrace()
  const signals = new Int32Array(new SharedArrayBuffer(8))
  const workers: Worker[] = []
  const makeWorker = () => {
    const worker = workers.length === 0 ? blockedWorker(signals) : spawn()
    workers.push(worker)
    return worker
  }
  await Effect.runPromise(
    usingBuilder(
      (builder) =>
        Effect.gen(function* () {
          const first = yield* builder.execution(input).pipe(Effect.forkChild)
          yield* waitForStart(signals)
          const second = yield* builder.execution(input).pipe(Effect.forkChild)
          yield* Effect.sleep('20 millis')
          expect(workers).toHaveLength(1)
          yield* Fiber.interrupt(first)
          expect(workers[0]?.threadId).toBe(-1)
          expect(yield* Fiber.join(second)).toEqual(expected)
          expect(workers).toHaveLength(2)
          expect(workers[1]?.threadId).not.toBe(-1)
        }),
      makeWorker,
    ).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
  )
  expect(trace.lifecycle()).toEqual([lifecycle('cold'), lifecycle('cold')])
  expect(workers[1]?.threadId).toBe(-1)
}, 10_000)

test('a deadline kills synchronous work and leaves no worker alive', async () => {
  const signals = new Int32Array(new SharedArrayBuffer(8))
  let worker: Worker | undefined
  const makeWorker = () => {
    worker = blockedWorker(signals)
    return worker
  }
  const exit = await Effect.runPromiseExit(
    usingBuilder((builder) => builder.execution(input).pipe(Effect.timeout('100 millis')), makeWorker),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(worker?.threadId).toBe(-1)
}, 10_000)

test('spawn and premature-exit failures fail closed', async () => {
  const startup = () => {
    throw new Error('Synthetic spawn failure')
  }
  const exited = () => new Worker('', { eval: true })
  for (const makeWorker of [startup, exited]) {
    const trace = constructionTrace()
    const result = await Effect.runPromise(
      usingBuilder((builder) => builder.execution(input), makeWorker).pipe(
        Effect.result,
        Effect.provideService(Tracer.Tracer, trace.tracer),
      ),
    )
    expect(trace.lifecycle()).toEqual([lifecycle('cold')])
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure.failure).toBe('contract')
  }
}, 10_000)

test('worker defects remain defects rather than ordinary decision rejections', async () => {
  const makeWorker = () =>
    new Worker(
      `
    const {parentPort} = require('node:worker_threads');
    parentPort.once('message', ({id}) => parentPort.postMessage({id, response: { _tag: 'Defect', cause: new Error('construction defect') }}));
  `,
      { eval: true },
    )
  const exit = await Effect.runPromiseExit(usingBuilder((builder) => builder.execution(input), makeWorker))
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(true)
}, 10_000)

test('a rejected request is terminated before a fresh valid request is constructed', async () => {
  const trace = constructionTrace()
  const workers: Worker[] = []
  await Effect.runPromise(
    usingBuilder(
      (builder) =>
        Effect.gen(function* () {
          const rejected = yield* builder
            .execution({ ...input, snapshot: { ...input.snapshot, contentHash: '0'.repeat(64) } })
            .pipe(Effect.result)
          expect(Result.isFailure(rejected)).toBe(true)
          expect(workers[0]?.threadId).toBe(-1)
          expect(yield* builder.execution(structuredClone(input))).toEqual(expected)
          expect(workers).toHaveLength(2)
        }),
      () => {
        const worker = spawn()
        workers.push(worker)
        return worker
      },
    ).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
  )
  expect(trace.lifecycle()).toEqual([lifecycle('cold'), lifecycle('cold')])
  expect(workers.every((worker) => worker.threadId === -1)).toBe(true)
}, 10_000)

test('an idle worker exit is detected and replaced without hanging the next request', async () => {
  const trace = constructionTrace()
  const workers: Worker[] = []
  await Effect.runPromise(
    usingBuilder(
      (builder) =>
        Effect.gen(function* () {
          expect(yield* builder.execution(input)).toEqual(expected)
          yield* Effect.promise(() => workers[0]!.terminate())
          expect(yield* builder.execution(structuredClone(input)).pipe(Effect.timeout('5 seconds'))).toEqual(expected)
          expect(workers).toHaveLength(2)
        }),
      () => {
        const worker = spawn()
        workers.push(worker)
        return worker
      },
    ).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
  )
  expect(trace.lifecycle()).toEqual([lifecycle('cold'), lifecycle('cold')])
  expect(workers.every((worker) => worker.threadId === -1)).toBe(true)
}, 10_000)

test('scope closure rejects reuse without starting a worker', async () => {
  const trace = constructionTrace()
  let spawns = 0
  const builder = await Effect.runPromise(
    Effect.scoped(
      makeDecisionConstruction(() => {
        spawns++
        return spawn()
      }),
    ),
  )
  const rejected = await Effect.runPromise(
    builder.execution(input).pipe(Effect.result, Effect.provideService(Tracer.Tracer, trace.tracer)),
  )
  expect(trace.lifecycle()).toEqual([{}])
  expect(Result.isFailure(rejected)).toBe(true)
  expect(spawns).toBe(0)
})

test.each(['success', 'failure', 'defect', 'interruption'] as const)(
  'a throwing lifecycle annotation preserves %s and scoped worker cleanup',
  async (outcome) => {
    const trace = constructionTrace(true)
    const signals = new Int32Array(new SharedArrayBuffer(8))
    let worker: Worker | undefined
    const makeWorker = () => {
      worker =
        outcome === 'interruption'
          ? blockedWorker(signals)
          : outcome === 'defect'
            ? new Worker(
                `const {parentPort} = require('node:worker_threads');
                 parentPort.once('message', ({id}) => parentPort.postMessage({id, response: {_tag: 'Defect', cause: 'original defect'}}));`,
                { eval: true },
              )
            : spawn()
      return worker
    }
    const exit = await Effect.runPromiseExit(
      usingBuilder(
        (builder) =>
          Effect.gen(function* () {
            if (outcome === 'interruption') {
              const running = yield* builder.execution(input).pipe(Effect.forkChild)
              yield* waitForStart(signals)
              yield* Fiber.interrupt(running)
              return yield* Fiber.join(running)
            }
            return yield* builder.execution(
              outcome === 'failure'
                ? { ...input, snapshot: { ...input.snapshot, contentHash: '0'.repeat(64) } }
                : input,
            )
          }),
        makeWorker,
      ).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
    )
    expect(trace.annotations()).toBe(1)
    expect(trace.lifecycle()).toEqual([{}])
    expect(worker?.threadId).toBe(-1)
    if (outcome === 'success') {
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) expect(exit.value).toEqual(expected)
    } else {
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons).toHaveLength(1)
        const reason = exit.cause.reasons[0]
        if (outcome === 'failure') {
          expect(reason?._tag).toBe('Fail')
          if (reason?._tag === 'Fail') expect(reason.error).toMatchObject({ failure: 'binding' })
        } else if (outcome === 'defect') {
          expect(reason?._tag).toBe('Die')
          if (reason?._tag === 'Die') expect(reason.defect).toBe('original defect')
        } else expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      }
    }
  },
  10_000,
)

test('wrong request and mode replies fail closed and terminate the worker', async () => {
  for (const response of ['null', '{id: id + 1, response: {_tag: "Executed"}}', '{id, response: {_tag: "Observed"}}']) {
    let worker: Worker | undefined
    const rejected = await Effect.runPromise(
      usingBuilder(
        (builder) => builder.execution(input),
        () => {
          worker = new Worker(
            `const {parentPort} = require('node:worker_threads'); parentPort.once('message', ({id}) => parentPort.postMessage(${response}));`,
            { eval: true },
          )
          return worker
        },
      ).pipe(Effect.result),
    )
    expect(Result.isFailure(rejected)).toBe(true)
    if (Result.isFailure(rejected)) expect(rejected.failure.failure).toBe('contract')
    expect(worker?.threadId).toBe(-1)
  }
}, 10_000)

test('owned Jev entry target preserves exact output across worker boundary and rejects cloned, tampered, getter and proxy inputs', async () => {
  if (input.compiledDecision.schemaVersion !== 'bayn.jev-entry-target.v7')
    throw new Error('Expected Jev entry target fixture')
  // Deserialized copy has no owned provenance.
  expect(isOwnedJevEntryTarget(structuredClone(input.compiledDecision))).toBe(false)

  // Genuine decideJevEntry output is deeply frozen and carries owned provenance.
  const ownedTarget = Result.getOrThrow(decideJevEntry(input.compiledDecision.evidence))
  expect(isOwnedJevEntryTarget(ownedTarget)).toBe(true)
  expect(Object.isFrozen(ownedTarget)).toBe(true)
  expect(() => {
    ;(ownedTarget.selectedSymbols as unknown[]).push('FAKE')
  }).toThrow()
  const ownedInput: ExecutionDecisionInput = { ...input, compiledDecision: ownedTarget }

  // Cloned target loses ownership provenance yet reproduces identically when untampered.
  const clonedTarget = structuredClone(ownedTarget)
  expect(isOwnedJevEntryTarget(clonedTarget)).toBe(false)
  const [fromOwned, fromCloned] = await Effect.runPromise(
    usingBuilder((builder) =>
      Effect.all([builder.execution(ownedInput), builder.execution({ ...input, compiledDecision: clonedTarget })]),
    ),
  )
  expect(fromOwned).toEqual(expected)
  expect(fromCloned).toEqual(expected)
  expect(fromOwned.contentHash).toBe(fromCloned.contentHash)

  // Verify the private worker transport marks ONLY genuine owned targets and never getter/proxy/cloned inputs.
  const observedFlags: (boolean | undefined)[] = []
  const inspectFlagWorker = () =>
    new Worker(
      `const {parentPort} = require('node:worker_threads');
       parentPort.on('message', ({id, ownedEntryTarget}) =>
         parentPort.postMessage({id, response: {_tag: 'Failure', failure: 'contract', message: String(ownedEntryTarget), cause: ''}, memory: undefined})
       );`,
      { eval: true },
    )
  const tamperedTarget = structuredClone(ownedTarget)
  ;(tamperedTarget as { targetWeights: Record<string, number> }).targetWeights = {
    ...tamperedTarget.targetWeights,
    AAPL: 0.99,
  }
  let getterReads = 0
  const { compiledDecision: _ignored, ...rest } = ownedInput
  const getterInput = Object.defineProperty({ ...rest }, 'compiledDecision', {
    enumerable: true,
    get() {
      getterReads += 1
      return getterReads === 1 ? ownedTarget : tamperedTarget
    },
  }) as unknown as ExecutionDecisionInput
  let proxyReads = 0
  const proxyInput = new Proxy(ownedInput, {
    get(target, prop, receiver) {
      if (prop === 'compiledDecision') {
        proxyReads += 1
        return proxyReads === 1 ? ownedTarget : tamperedTarget
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  for (const candidate of [ownedInput, { ...input, compiledDecision: clonedTarget }, getterInput, proxyInput]) {
    const probed = await Effect.runPromise(
      usingBuilder((builder) => builder.execution(candidate), inspectFlagWorker).pipe(Effect.result),
    )
    expect(Result.isFailure(probed)).toBe(true)
    if (Result.isFailure(probed)) {
      observedFlags.push(probed.failure.message === 'true' ? true : undefined)
    }
  }
  expect(observedFlags).toEqual([true, undefined, undefined, undefined])

  // Tampering with cloned target material is rejected by the real worker even after caching the valid target.
  const tamperedRejected = await Effect.runPromise(
    usingBuilder((builder) =>
      Effect.gen(function* () {
        yield* builder.execution(ownedInput)
        return yield* builder.execution({ ...input, compiledDecision: tamperedTarget }).pipe(Effect.result)
      }),
    ),
  )
  expect(Result.isFailure(tamperedRejected)).toBe(true)
  if (Result.isFailure(tamperedRejected)) expect(tamperedRejected.failure.failure).toBe('contract')

  // Real worker rejects getter- and proxy-supplied tampered targets (never granted owned provenance)
  // and rejects stale/expired cutoffs even with an owned target.
  const tamperedGetterInput = Object.defineProperty({ ...rest }, 'compiledDecision', {
    enumerable: true,
    get() {
      return tamperedTarget
    },
  }) as unknown as ExecutionDecisionInput
  const getterRejected = await Effect.runPromise(
    usingBuilder((builder) => builder.execution(tamperedGetterInput)).pipe(Effect.result),
  )
  expect(Result.isFailure(getterRejected)).toBe(true)
  if (Result.isFailure(getterRejected)) expect(getterRejected.failure.failure).toBe('contract')

  const tamperedProxyInput = new Proxy(ownedInput, {
    get(target, prop, receiver) {
      if (prop === 'compiledDecision') return tamperedTarget
      return Reflect.get(target, prop, receiver)
    },
  })
  const proxyRejected = await Effect.runPromise(
    usingBuilder((builder) => builder.execution(tamperedProxyInput)).pipe(Effect.result),
  )
  expect(Result.isFailure(proxyRejected)).toBe(true)
  if (Result.isFailure(proxyRejected)) expect(proxyRejected.failure.failure).toBe('contract')

  expect(getterReads).toBe(1)
  expect(proxyReads).toBe(0)

  const staleRejected = await Effect.runPromise(
    usingBuilder((builder) =>
      builder.execution({
        ...ownedInput,
        submissionCutoffAt: ownedTarget.observedAt,
      }),
    ).pipe(Effect.result),
  )
  expect(Result.isFailure(staleRejected)).toBe(true)
}, 30_000)

test('worker omits owned strategyDecision on return wire and parent reattaches exact instance while failing closed on invalid omission', async () => {
  if (input.compiledDecision.schemaVersion !== 'bayn.jev-entry-target.v7')
    throw new Error('Expected Jev entry target fixture')
  const ownedTarget = Result.getOrThrow(decideJevEntry(input.compiledDecision.evidence))
  const ownedInput: ExecutionDecisionInput = { ...input, compiledDecision: ownedTarget }

  // Wrap the real worker script with a transparent parentPort tap to verify wire omission.
  const tapScript = join(directory, 'tap-worker.mjs')
  await Bun.write(
    tapScript,
    `
    import { parentPort } from 'node:worker_threads';
    const originalPostMessage = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (message) => {
      if (message?.response?._tag === 'Executed') {
        const hasFlag = message.response.omittedOwnedStrategyDecision === true;
        const hasStrategy = message.response.document?.strategyDecision !== undefined;
        if (!hasFlag || hasStrategy) {
          originalPostMessage({
            id: message.id,
            response: { _tag: 'Failure', failure: 'contract', message: 'wire-check-failed:' + hasFlag + ':' + hasStrategy, cause: '' },
            memory: message.memory,
          });
          return;
        }
      }
      originalPostMessage(message);
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const actual = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution(ownedInput),
      () => new Worker(tapScript),
    ),
  )
  expect(actual).toEqual(expected)
  expect(actual.strategyDecision).toBe(ownedTarget)
  expect(Object.isFrozen(actual)).toBe(true)
  expect(Object.isFrozen(actual.strategyDecision)).toBe(true)
  expect(Result.getOrThrow(decodeCycleDecisionDocument(actual))).toBe(actual)

  // Rogue worker returning omittedOwnedStrategyDecision: true for a non-owned input must fail closed and terminate.
  let rogueWorker: Worker | undefined
  const unownedOmissionRejected = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution({ ...input, compiledDecision: structuredClone(input.compiledDecision) }),
      () => {
        rogueWorker = new Worker(
          `const { parentPort } = require('node:worker_threads');
           parentPort.once('message', ({ id }) => parentPort.postMessage({
             id,
             response: { _tag: 'Executed', document: {}, omittedOwnedStrategyDecision: true },
             memory: undefined,
           }));`,
          { eval: true },
        )
        return rogueWorker
      },
    ).pipe(Effect.result),
  )
  expect(Result.isFailure(unownedOmissionRejected)).toBe(true)
  if (Result.isFailure(unownedOmissionRejected)) expect(unownedOmissionRejected.failure.failure).toBe('contract')
  expect(rogueWorker?.threadId).toBe(-1)

  // Rogue worker returning omittedOwnedStrategyDecision: true while still including strategyDecision must fail closed.
  let doubleWorker: Worker | undefined
  const duplicateOmissionRejected = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution(ownedInput),
      () => {
        doubleWorker = new Worker(
          `const { parentPort } = require('node:worker_threads');
           parentPort.once('message', ({ id }) => parentPort.postMessage({
             id,
             response: { _tag: 'Executed', document: { strategyDecision: {} }, omittedOwnedStrategyDecision: true },
             memory: undefined,
           }));`,
          { eval: true },
        )
        return doubleWorker
      },
    ).pipe(Effect.result),
  )
  expect(Result.isFailure(duplicateOmissionRejected)).toBe(true)
  if (Result.isFailure(duplicateOmissionRejected)) expect(duplicateOmissionRejected.failure.failure).toBe('contract')
  expect(doubleWorker?.threadId).toBe(-1)
}, 20_000)

test('compact worker IPC omits owned decisionMarketData, reattaches exact instance, and fails closed on tampered bytes or rogue omission', async () => {
  if (input.compiledDecision.schemaVersion !== 'bayn.jev-entry-target.v7' || input.decisionMarketData === undefined)
    throw new Error('Expected Jev entry target and decisionMarketData fixture')
  const ownedTarget = Result.getOrThrow(decideJevEntry(input.compiledDecision.evidence))
  const ownedMd = markOwnedExecutionMarketDataBinding(structuredClone(input.decisionMarketData))
  const ownedInput: ExecutionDecisionInput = {
    ...input,
    compiledDecision: ownedTarget,
    decisionMarketData: ownedMd,
  }

  // Verify wire omits both strategyDecision and bindings.decisionMarketData and parent reattaches exact instances.
  const tapScript = join(directory, 'tap-md-worker.mjs')
  await Bun.write(
    tapScript,
    `
    import { parentPort } from 'node:worker_threads';
    const originalPostMessage = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (message) => {
      if (message?.response?._tag === 'Executed') {
        const ok =
          message.response.omittedOwnedStrategyDecision === true &&
          message.response.omittedOwnedDecisionMarketData === true &&
          message.response.document?.strategyDecision === undefined &&
          message.response.document?.bindings?.decisionMarketData === undefined;
        if (!ok) {
          originalPostMessage({
            id: message.id,
            response: { _tag: 'Failure', failure: 'contract', message: 'md-wire-check-failed', cause: '' },
            memory: message.memory,
          });
          return;
        }
      }
      originalPostMessage(message);
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const actual = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution(ownedInput),
      () => new Worker(tapScript),
    ),
  )
  expect(actual.contentHash).toBe(expected.contentHash)
  expect(actual.strategyDecision).toBe(ownedTarget)
  expect(actual.bindings.decisionMarketData).toBe(ownedMd)

  // Tampered canonicalBytes on ownedTargetTransport fails closed in worker.
  const tamperTargetScript = join(directory, 'tamper-target-worker.mjs')
  await Bun.write(
    tamperTargetScript,
    `
    import { parentPort } from 'node:worker_threads';
    const listeners = [];
    const origOn = parentPort.on.bind(parentPort);
    parentPort.on = (event, fn) => {
      if (event !== 'message') return origOn(event, fn);
      const wrapped = (msg) => {
        if (msg?.ownedTargetTransport?.canonicalBytes instanceof Uint8Array) {
          const copy = new Uint8Array(msg.ownedTargetTransport.canonicalBytes);
          copy[0] ^= 1;
          fn({ ...msg, ownedTargetTransport: { ...msg.ownedTargetTransport, canonicalBytes: copy } });
          return;
        }
        fn(msg);
      };
      listeners.push(wrapped);
      return origOn(event, wrapped);
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const tamperedTarget = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution(ownedInput),
      () => new Worker(tamperTargetScript),
    ).pipe(Effect.result),
  )
  expect(Result.isFailure(tamperedTarget)).toBe(true)
  if (Result.isFailure(tamperedTarget)) expect(tamperedTarget.failure.failure).toBe('contract')

  // Rogue omittedOwnedDecisionMarketData for unowned decisionMarketData fails closed.
  let rogueMdWorker: Worker | undefined
  const unownedMdOmission = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution({ ...input, compiledDecision: structuredClone(input.compiledDecision) }),
      () => {
        rogueMdWorker = new Worker(
          `const { parentPort } = require('node:worker_threads');
           parentPort.once('message', ({ id }) => parentPort.postMessage({
             id,
             response: { _tag: 'Executed', document: { bindings: {} }, omittedOwnedDecisionMarketData: true },
             memory: undefined,
           }));`,
          { eval: true },
        )
        return rogueMdWorker
      },
    ).pipe(Effect.result),
  )
  expect(Result.isFailure(unownedMdOmission)).toBe(true)
  if (Result.isFailure(unownedMdOmission)) expect(unownedMdOmission.failure.failure).toBe('contract')
  expect(rogueMdWorker?.threadId).toBe(-1)

  // OBSERVE jobs must keep the complete decisionMarketData binding (never strip streaming evidence).
  const observeTapScript = join(directory, 'tap-observe-md-worker.mjs')
  await Bun.write(
    observeTapScript,
    `
    import { parentPort } from 'node:worker_threads';
    const origOn = parentPort.on.bind(parentPort);
    parentPort.on = (event, fn) => {
      if (event !== 'message') return origOn(event, fn);
      return origOn(event, (msg) => {
        if (msg?.strippedEqualManifest === true || msg?.ownedDecisionMarketDataTransport !== undefined) {
          parentPort.postMessage({
            id: msg.id,
            response: { _tag: 'Failure', failure: 'contract', message: 'observe-compacted-md', cause: '' },
            memory: undefined,
          });
          return;
        }
        fn(msg);
      });
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const { authorityGenerationHash: _gen, riskContext: _risk, executionSession: _session, ...observeBase } = ownedInput
  const observeResult = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.observe(observeBase),
      () => new Worker(observeTapScript),
    ).pipe(Effect.result),
  )
  if (Result.isFailure(observeResult)) {
    expect(observeResult.failure.message).not.toBe('observe-compacted-md')
  }
}, 20_000)

test('JevExitTarget deduplicates shared order arrays across worker IPC request and response with exact hash parity', async () => {
  if (input.compiledDecision.schemaVersion !== 'bayn.jev-entry-target.v7') {
    throw new Error('Expected Jev entry target fixture')
  }
  const entryTarget = input.compiledDecision
  const native = nativeJevFixture(JevPurpose.Entry, input.cycle.createdAt, input.policy.accountId)
  const exitAt = new Date(Date.parse(input.cycle.createdAt) + 60_000).toISOString()
  const baseBrokerState = entryTarget.evidence.observation.portfolio.brokerState
  const plannedTarget = expected.targetPlan.intentTargets[0]
  if (plannedTarget === undefined) throw new Error('Expected planned entry target')
  const exitSymbol = plannedTarget.symbol
  const exitPlan = entryTarget.exitPolicy.plans[exitSymbol]
  if (exitPlan === undefined) throw new Error(`Expected exit plan for ${exitSymbol}`)
  const entryQtyAtoms = plannedTarget.quantityAtoms
  const entryPriceMicros =
    'limitPriceMicros' in plannedTarget && typeof plannedTarget.limitPriceMicros === 'string'
      ? plannedTarget.limitPriceMicros
      : exitPlan.levels.stopPriceMicros
  const costBasisMicros = String((BigInt(entryQtyAtoms) * BigInt(entryPriceMicros)) / 1_000_000n)
  const entryOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId: input.policy.accountId,
    brokerOrderId: 'entry-exit-worker-1',
    clientOrderId: 'entry-exit-worker-client-1',
    intentId: '1'.repeat(64),
    symbol: exitSymbol,
    side: plannedTarget.side,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: entryQtyAtoms,
    filledQuantityAtoms: entryQtyAtoms,
    limitPriceMicros: entryPriceMicros,
    status: OrderStatus.Filled,
    observedAt: exitAt,
  }
  const historicalOrders: Order[] = Array.from({ length: 400 }, (_, i) => ({
    schemaVersion: 'bayn.order.v3',
    accountId: input.policy.accountId,
    brokerOrderId: `hist-order-${String(i).padStart(4, '0')}`,
    clientOrderId: `hist-client-${String(i).padStart(4, '0')}`,
    intentId: '2'.repeat(64),
    symbol: 'MSFT',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000',
    filledQuantityAtoms: '0',
    limitPriceMicros: '100000000',
    status: OrderStatus.Canceled,
    observedAt: exitAt,
  }))
  const sharedOrders: Order[] = [entryOrder, ...historicalOrders]
  const position = {
    schemaVersion: 'bayn.position.v2' as const,
    accountId: input.policy.accountId,
    symbol: exitSymbol,
    quantityAtoms: plannedTarget.side === OrderSide.Buy ? entryQtyAtoms : `-${entryQtyAtoms}`,
    averageEntryPriceMicros: entryPriceMicros,
    costBasisMicros: plannedTarget.side === OrderSide.Buy ? costBasisMicros : `-${costBasisMicros}`,
    marketPriceMicros: entryPriceMicros,
    marketValueMicros: plannedTarget.side === OrderSide.Buy ? costBasisMicros : `-${costBasisMicros}`,
    unrealizedPnlMicros: '0',
    observedAt: exitAt,
  }
  const account = { ...baseBrokerState.account, accountId: input.policy.accountId, observedAt: exitAt }
  const accountingHash = 'f'.repeat(64)
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions: [position],
      positionsObservedAt: exitAt,
      orders: sharedOrders,
      ordersObservedAt: exitAt,
      accountingHash,
    }),
  )
  const recMaterial = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: input.policy.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: exitAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: recMaterial }),
  )
  const reconciliation = {
    ...recMaterial,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...recMaterial, reconciliationId })),
  }
  const brokerState = {
    account,
    positions: [position],
    positionsObservedAt: exitAt,
    orders: sharedOrders,
    ordersObservedAt: exitAt,
    accountingHash,
    reconciliation,
    unknownOrderCount: 0 as const,
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Manage,
      entryDecisionHash: expected.contentHash,
      exitPolicy: entryTarget.exitPolicy,
      brokerState,
      protectionIntentIds: [],
      entryIntentIds: [entryOrder.intentId],
      entryFills: [
        {
          schemaVersion: 'bayn.fill.v2',
          accountId: input.policy.accountId,
          fillId: 'fill-exit-worker-1',
          brokerOrderId: entryOrder.brokerOrderId,
          clientOrderId: entryOrder.clientOrderId,
          intentId: entryOrder.intentId,
          symbol: exitSymbol,
          side: plannedTarget.side,
          quantityAtoms: entryQtyAtoms,
          priceAtoms: String(BigInt(entryPriceMicros) * 1000n),
          feeMicros: '0',
          occurredAt: exitPlan.levels.sourceEndAt,
        },
      ],
      entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
      protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      exitRequestedAt: exitAt,
      profitExitRequested: false,
    }),
  )
  const exitTarget = Result.getOrThrow(
    decideJevExit({
      cycleId: input.cycle.identity.cycleId,
      sessionDate: input.cycle.identity.executionSessionDate,
      protocol: native.protocol,
      portfolio,
      observedAt: exitAt,
      trigger: { reason: JevExitReason.ProtectionReleased },
    }),
  )
  const session = input.executionSession
  const query = Result.getOrThrow(
    jevPricingQuery(
      input.cycle,
      native.protocol,
      input.executionSession.calendar,
      exitAt,
      [exitSymbol],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeJevMarketTestSnapshot(
    native.protocol,
    { ...query, archiveWatermarks: [] },
    { [exitSymbol]: -0.02 },
    10,
  )
  const fullSnapshot = streamingFixtureFromRaw(raw, { ...query, symbols: [exitSymbol] }).snapshot
  const snapshot = {
    ...fullSnapshot,
    manifest: { ...fullSnapshot.manifest, symbols: [exitSymbol] },
    bars: fullSnapshot.bars.filter((r) => r.symbol === exitSymbol),
    quotes: fullSnapshot.quotes.filter((r) => r.symbol === exitSymbol),
    trades: fullSnapshot.trades.filter((r) => r.symbol === exitSymbol),
  }
  const binding = Result.getOrThrow(executionMarketDataBinding(snapshot))
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  const closeDecisionHash = Result.getOrThrow(canonicalHashV1Result(exitTarget))
  const quotePrices = Result.getOrThrow(
    adverseClosingQuotePrices(snapshot, [exitSymbol], {
      [exitSymbol]: plannedTarget.side === OrderSide.Buy ? 'LONG' : 'SHORT',
    }),
  )
  const referencePrices = Result.getOrThrow(
    intradayReferencePrices(input.cycle.identity.executionSessionDate, binding, {
      priceMicros: quotePrices.askPriceMicros,
      bidPriceMicros: quotePrices.bidPriceMicros,
      askPriceMicros: quotePrices.askPriceMicros,
    }),
  )
  const plannerInput = {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: input.cycle.identity.strategyName,
    cycleId: input.cycle.identity.cycleId,
    decisionHash: closeDecisionHash,
    policyHash: expected.bindings.policyHash,
    accountId: input.policy.accountId,
    signalDate: input.cycle.identity.executionSessionDate,
    targetWeights: exitTarget.targetWeights,
    brokerState,
    referencePrices,
    precision: {
      quantityIncrementAtoms: '1',
      priceIncrementMicros: native.protocol.executionModel.precision.priceIncrementMicros,
      minimumBuyNotionalMicros: native.protocol.executionModel.precision.minimumBuyNotionalMicros,
    },
    allocationCapitalMicros: '0',
    executionTerms: {
      executionPurpose: 'forced-close' as const,
      orderType: OrderType.Limit as const,
      timeInForce: TimeInForce.Day as const,
      priceReference: 'verified-adverse-quote-boundary' as const,
      snapshotId: binding.snapshotId,
      snapshotContentHash: binding.contentHash,
      maximumBuyQuantityAtoms: { [exitSymbol]: plannedTarget.side === OrderSide.Buy ? '0' : entryQtyAtoms },
      maximumSellQuantityAtoms: { [exitSymbol]: plannedTarget.side === OrderSide.Buy ? entryQtyAtoms : '0' },
    },
    maximumInputAgeMs: input.policy.maxBrokerStateAgeMs,
    submissionCutoffAt: input.cycle.window.executionCloseAt,
    observedAt: exitAt,
  }
  const targetPlan = Result.getOrThrow(planTargets(plannerInput))
  const exitRiskContext = {
    ...input.riskContext,
    tradingDate: input.cycle.identity.executionSessionDate,
    authorityObservedAt: exitAt,
  }
  const riskInputs = Result.getOrThrow(
    reduceRiskInputs({
      limitSlippageBps: input.policy.maxAdverseSlippageBps,
      minimumSellPriceMicros: {},
      maximumBuyPriceMicros: {},
      executionModel: native.protocol.executionModel,
      reconciliation: { brokerState, riskContext: exitRiskContext },
      authorityObservation: { authority: exitRiskContext.authority!, observedAt: exitAt },
      executionSession: session,
      targetPlan,
      snapshotContentHash: binding.contentHash,
      executionMarketData: binding,
      evaluatedAt: exitAt,
      closeOnlyExpiresAt: input.cycle.window.executionCloseAt,
    }),
  )
  const exitInput: ExecutionDecisionInput = {
    cycle: input.cycle,
    snapshot: {
      snapshotId: input.snapshot.snapshotId,
      contentHash: input.snapshot.contentHash,
      finalizedAt: input.snapshot.finalizedAt,
    },
    compiledDecision: exitTarget,
    executionMarketData: binding,
    decisionMarketDataRows: rows,
    executionMarketDataRows: rows,
    plannerInput,
    targetPlan,
    policy: input.policy,
    closeLimitSlippageBps: input.policy.maxAdverseSlippageBps,
    riskInputs,
    authorityGenerationHash: input.authorityGenerationHash,
    riskContext: { ...input.riskContext, authorityObservedAt: exitAt },
    executionSession: session,
    submissionCutoffAt: input.cycle.window.executionCloseAt,
  }

  const directDoc = await Effect.runPromise(constructExecutionDecision(exitInput))

  const tapMetaScript = join(directory, 'tap-exit-orders-worker.mjs')
  await Bun.write(
    tapMetaScript,
    `
    import { parentPort } from 'node:worker_threads';
    const origOn = parentPort.on.bind(parentPort);
    const origPost = parentPort.postMessage.bind(parentPort);
    let sawSharedRequest = false;
    let sawSharedResponse = false;
    parentPort.on = (event, fn) => {
      if (event !== 'message') return origOn(event, fn);
      return origOn(event, (msg) => {
        if (msg?.sharedExitPortfolioOrders === true) sawSharedRequest = true;
        fn(msg);
      });
    };
    parentPort.postMessage = (reply) => {
      if (
        reply?.response?._tag === 'Executed' &&
        reply.response.sharedResponseExitOrders === true
      ) {
        sawSharedResponse = true;
      }
      if (!sawSharedRequest || sawSharedResponse) {
        return origPost({
          id: reply.id,
          memory: reply.memory,
          response: {
            _tag: 'Failure',
            failure: 'contract',
            message: 'unexpected-exit-dedup:' + sawSharedRequest + ':' + sawSharedResponse,
            cause: '',
          },
        });
      }
      return origPost(reply);
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const workerDoc = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution(exitInput),
      () => new Worker(tapMetaScript),
    ),
  )
  expect(workerDoc.contentHash).toBe(directDoc.contentHash)
  expect(workerDoc).toEqual(directDoc)
  expect(workerDoc.strategyDecision?.schemaVersion).toBe('bayn.jev-exit-target.v5')
  expect(Object.hasOwn(workerDoc.plannerInput ?? {}, 'brokerState')).toBe(false)
  const restoredPlannerInput = executionDecisionPlannerInput(workerDoc)
  expect(restoredPlannerInput?.brokerState).toEqual(exitInput.plannerInput.brokerState)
  if (workerDoc.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' && restoredPlannerInput !== undefined) {
    expect(workerDoc.strategyDecision.evidence.portfolio.brokerState.orders).toBe(
      restoredPlannerInput.brokerState.orders,
    )
  }
  expect(workerDoc.deltaRisk[0]?.facts?.state.orders).toEqual(directDoc.deltaRisk[0]?.facts?.state.orders)
  // Legacy uncompressed Jev exit closure documents with inline plannerInput.brokerState still validate.
  const { contentHash: _exitHash, ...exitMaterial } = workerDoc
  const legacyExitDoc = makeExecutionDecisionDocument({
    ...exitMaterial,
    plannerInput: restoredPlannerInput,
  })
  expect(Result.isSuccess(legacyExitDoc)).toBe(true)
  if (Result.isSuccess(legacyExitDoc)) {
    expect(Buffer.byteLength(JSON.stringify(workerDoc))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(legacyExitDoc.success)),
    )
    expect(executionDecisionPlannerInput(legacyExitDoc.success)?.brokerState).toEqual(
      exitInput.plannerInput.brokerState,
    )
  }
  // Tampered refreshedReconciliation on a deduplicated Jev exit document fails closed.
  expect(
    Result.isFailure(
      makeExecutionDecisionDocument({
        ...exitMaterial,
        plannerInput: {
          ...workerDoc.plannerInput!,
          refreshedReconciliation: {
            ...exitInput.plannerInput.brokerState.reconciliation,
            reconciliationId: '0'.repeat(64),
          },
        },
      }),
    ),
  ).toBe(true)
}, 20_000)

test('JevExitTarget omits strategyDecision on worker return wire, keeps caller unfrozen, and fails closed on tampering or rogue omission', async () => {
  const { input, expected } = await Effect.runPromise(decisionConstructionFixture)
  const native = nativeJevFixture()
  const entryTarget = input.compiledDecision
  if (entryTarget.schemaVersion !== 'bayn.jev-entry-target.v7') {
    throw new Error('Expected v7 Jev entry target fixture')
  }
  const plannedTarget = expected.targetPlan.intentTargets[0]
  if (plannedTarget === undefined) throw new Error('Expected a planned entry intent target')
  const exitSymbol = plannedTarget.symbol
  const exitPlan = entryTarget.exitPolicy.plans[exitSymbol]
  if (exitPlan === undefined) throw new Error('Expected an exit policy plan for the entry symbol')
  const exitAt = new Date(Date.parse(exitPlan.levels.sourceEndAt) + 61_000).toISOString()
  const entryQtyAtoms = plannedTarget.quantityAtoms
  const entryPriceMicros = expected.targetPlan.targets.find((t) => t.symbol === exitSymbol)!.referencePriceMicros
  const signedQty = plannedTarget.side === OrderSide.Buy ? BigInt(entryQtyAtoms) : -BigInt(entryQtyAtoms)
  const position = {
    schemaVersion: 'bayn.position.v2' as const,
    accountId: input.policy.accountId,
    symbol: exitSymbol,
    quantityAtoms: signedQty.toString(),
    averageEntryPriceMicros: entryPriceMicros,
    costBasisMicros: ((signedQty * BigInt(entryPriceMicros)) / 1_000_000_000n).toString(),
    marketPriceMicros: entryPriceMicros,
    marketValueMicros: ((signedQty * BigInt(entryPriceMicros)) / 1_000_000_000n).toString(),
    unrealizedPnlMicros: '0',
    observedAt: exitAt,
  }
  const entryOrder = {
    schemaVersion: 'bayn.order.v3' as const,
    accountId: input.policy.accountId,
    brokerOrderId: 'order-0000',
    clientOrderId: 'client-0000',
    intentId: '1'.repeat(64),
    symbol: exitSymbol,
    side: plannedTarget.side,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: entryQtyAtoms,
    filledQuantityAtoms: entryQtyAtoms,
    limitPriceMicros: entryPriceMicros,
    status: OrderStatus.Filled,
    observedAt: exitAt,
  }
  const sharedOrders = [
    entryOrder,
    ...Array.from({ length: 40 }, (_, i) => ({
      ...entryOrder,
      brokerOrderId: `order-${String(i + 1).padStart(4, '0')}`,
      clientOrderId: `client-${String(i + 1).padStart(4, '0')}`,
      intentId: (i + 1).toString(16).padStart(64, 'a'),
      status: OrderStatus.Canceled,
      filledQuantityAtoms: '0',
    })),
  ]
  const account = { ...input.plannerInput.brokerState.account, observedAt: exitAt }
  const accountingHash = 'f'.repeat(64)
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions: [position],
      positionsObservedAt: exitAt,
      orders: sharedOrders,
      ordersObservedAt: exitAt,
      accountingHash,
    }),
  )
  const recMaterial = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: input.policy.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: exitAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: recMaterial }),
  )
  const reconciliation = {
    ...recMaterial,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...recMaterial, reconciliationId })),
  }
  const brokerState = {
    account,
    positions: [position],
    positionsObservedAt: exitAt,
    orders: sharedOrders,
    ordersObservedAt: exitAt,
    accountingHash,
    reconciliation,
    unknownOrderCount: 0 as const,
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Manage,
      entryDecisionHash: expected.contentHash,
      exitPolicy: entryTarget.exitPolicy,
      brokerState,
      protectionIntentIds: [],
      entryIntentIds: [entryOrder.intentId],
      entryFills: [
        {
          schemaVersion: 'bayn.fill.v2',
          accountId: input.policy.accountId,
          fillId: 'fill-exit-omit-1',
          brokerOrderId: entryOrder.brokerOrderId,
          clientOrderId: entryOrder.clientOrderId,
          intentId: entryOrder.intentId,
          symbol: exitSymbol,
          side: plannedTarget.side,
          quantityAtoms: entryQtyAtoms,
          priceAtoms: String(BigInt(entryPriceMicros) * 1000n),
          feeMicros: '0',
          occurredAt: exitPlan.levels.sourceEndAt,
        },
      ],
      entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
      protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      exitRequestedAt: exitAt,
      profitExitRequested: false,
    }),
  )
  const exitTarget = Result.getOrThrow(
    decideJevExit({
      cycleId: input.cycle.identity.cycleId,
      sessionDate: input.cycle.identity.executionSessionDate,
      protocol: native.protocol,
      portfolio,
      observedAt: exitAt,
      trigger: { reason: JevExitReason.ProtectionReleased },
    }),
  )
  expect(Object.isFrozen(exitTarget)).toBe(false)
  const session = input.executionSession
  const query = Result.getOrThrow(
    jevPricingQuery(
      input.cycle,
      native.protocol,
      input.executionSession.calendar,
      exitAt,
      [exitSymbol],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeJevMarketTestSnapshot(
    native.protocol,
    { ...query, archiveWatermarks: [] },
    { [exitSymbol]: -0.02 },
    10,
  )
  const fullSnapshot = streamingFixtureFromRaw(raw, { ...query, symbols: [exitSymbol] }).snapshot
  const snapshot = {
    ...fullSnapshot,
    manifest: { ...fullSnapshot.manifest, symbols: [exitSymbol] },
    bars: fullSnapshot.bars.filter((r) => r.symbol === exitSymbol),
    quotes: fullSnapshot.quotes.filter((r) => r.symbol === exitSymbol),
    trades: fullSnapshot.trades.filter((r) => r.symbol === exitSymbol),
  }
  const binding = Result.getOrThrow(executionMarketDataBinding(snapshot))
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  const closeDecisionHash = Result.getOrThrow(canonicalHashV1Result(exitTarget))
  const quotePrices = Result.getOrThrow(
    adverseClosingQuotePrices(snapshot, [exitSymbol], {
      [exitSymbol]: plannedTarget.side === OrderSide.Buy ? 'LONG' : 'SHORT',
    }),
  )
  const referencePrices = Result.getOrThrow(
    intradayReferencePrices(input.cycle.identity.executionSessionDate, binding, {
      priceMicros: quotePrices.askPriceMicros,
      bidPriceMicros: quotePrices.bidPriceMicros,
      askPriceMicros: quotePrices.askPriceMicros,
    }),
  )
  const plannerInput = {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: input.cycle.identity.strategyName,
    cycleId: input.cycle.identity.cycleId,
    decisionHash: closeDecisionHash,
    policyHash: expected.bindings.policyHash,
    accountId: input.policy.accountId,
    signalDate: input.cycle.identity.executionSessionDate,
    targetWeights: exitTarget.targetWeights,
    brokerState,
    referencePrices,
    precision: {
      quantityIncrementAtoms: '1',
      priceIncrementMicros: native.protocol.executionModel.precision.priceIncrementMicros,
      minimumBuyNotionalMicros: native.protocol.executionModel.precision.minimumBuyNotionalMicros,
    },
    allocationCapitalMicros: '0',
    executionTerms: {
      executionPurpose: 'forced-close' as const,
      orderType: OrderType.Limit as const,
      timeInForce: TimeInForce.Day as const,
      priceReference: 'verified-adverse-quote-boundary' as const,
      snapshotId: binding.snapshotId,
      snapshotContentHash: binding.contentHash,
      maximumBuyQuantityAtoms: { [exitSymbol]: plannedTarget.side === OrderSide.Buy ? '0' : entryQtyAtoms },
      maximumSellQuantityAtoms: { [exitSymbol]: plannedTarget.side === OrderSide.Buy ? entryQtyAtoms : '0' },
    },
    maximumInputAgeMs: input.policy.maxBrokerStateAgeMs,
    submissionCutoffAt: input.cycle.window.executionCloseAt,
    observedAt: exitAt,
  }
  const targetPlan = Result.getOrThrow(planTargets(plannerInput))
  const exitRiskContext = {
    ...input.riskContext,
    tradingDate: input.cycle.identity.executionSessionDate,
    authorityObservedAt: exitAt,
  }
  const riskInputs = Result.getOrThrow(
    reduceRiskInputs({
      limitSlippageBps: input.policy.maxAdverseSlippageBps,
      minimumSellPriceMicros: {},
      maximumBuyPriceMicros: {},
      executionModel: native.protocol.executionModel,
      reconciliation: { brokerState, riskContext: exitRiskContext },
      authorityObservation: { authority: exitRiskContext.authority!, observedAt: exitAt },
      executionSession: session,
      targetPlan,
      snapshotContentHash: binding.contentHash,
      executionMarketData: binding,
      evaluatedAt: exitAt,
      closeOnlyExpiresAt: input.cycle.window.executionCloseAt,
    }),
  )
  const exitInput: ExecutionDecisionInput = {
    cycle: input.cycle,
    snapshot: {
      snapshotId: input.snapshot.snapshotId,
      contentHash: input.snapshot.contentHash,
      finalizedAt: input.snapshot.finalizedAt,
    },
    compiledDecision: exitTarget,
    executionMarketData: binding,
    decisionMarketDataRows: rows,
    executionMarketDataRows: rows,
    plannerInput,
    targetPlan,
    policy: input.policy,
    closeLimitSlippageBps: input.policy.maxAdverseSlippageBps,
    riskInputs,
    authorityGenerationHash: input.authorityGenerationHash,
    riskContext: { ...input.riskContext, authorityObservedAt: exitAt },
    executionSession: session,
    submissionCutoffAt: input.cycle.window.executionCloseAt,
  }

  const directDoc = await Effect.runPromise(constructExecutionDecision(exitInput))

  // Verify worker omits strategyDecision on the return wire and parent reattaches exact frozen target.
  const omitTapScript = join(directory, 'tap-exit-omit-worker.mjs')
  await Bun.write(
    omitTapScript,
    `
    import { parentPort } from 'node:worker_threads';
    const origPost = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (reply) => {
      if (
        reply?.response?._tag === 'Executed' &&
        (reply.response.omittedOwnedStrategyDecision !== true ||
          reply.response.document.strategyDecision !== undefined)
      ) {
        return origPost({
          id: reply.id,
          memory: reply.memory,
          response: {
            _tag: 'Failure',
            failure: 'contract',
            message: 'expected-omitted-exit-target',
            cause: '',
          },
        });
      }
      return origPost(reply);
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const workerDoc = await Effect.runPromise(
    usingBuilder(
      (builder) => builder.execution(exitInput),
      () => new Worker(omitTapScript),
    ),
  )
  expect(workerDoc.contentHash).toBe(directDoc.contentHash)
  expect(workerDoc).toEqual(directDoc)
  expect(isFrozenEvidence(workerDoc.strategyDecision)).toBe(true)
  // Caller's unfrozen exitTarget must remain untouched and unfrozen.
  expect(Object.isFrozen(exitTarget)).toBe(false)

  // Tampered exitTarget (even with recomputed plannerInput.decisionHash) fails closed in direct & worker paths.
  const tamperedExitTarget = {
    ...structuredClone(exitTarget),
    commitDeadlineAt: new Date(Date.parse(exitTarget.commitDeadlineAt) + 1_000).toISOString(),
  }
  const tamperedHash = Result.getOrThrow(canonicalHashV1Result(tamperedExitTarget))
  const tamperedPlannerInput = { ...plannerInput, decisionHash: tamperedHash }
  const tamperedInput: ExecutionDecisionInput = {
    ...exitInput,
    compiledDecision: tamperedExitTarget,
    plannerInput: tamperedPlannerInput,
    targetPlan: Result.getOrThrow(planTargets(tamperedPlannerInput)),
  }
  const directTampered = await Effect.runPromise(Effect.result(constructExecutionDecision(tamperedInput)))
  expect(Result.isFailure(directTampered)).toBe(true)
  const workerTampered = await Effect.runPromise(
    Effect.result(
      usingBuilder(
        (builder) => builder.execution(tamperedInput),
        () => new Worker(omitTapScript),
      ),
    ),
  )
  expect(Result.isFailure(workerTampered)).toBe(true)

  // Rogue worker returning omittedOwnedStrategyDecision=true with mismatched strategyDecisionHash fails closed.
  const rogueExitWorkerScript = join(directory, 'rogue-exit-omit-worker.mjs')
  await Bun.write(
    rogueExitWorkerScript,
    `
    import { parentPort } from 'node:worker_threads';
    const origPost = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (reply) => {
      if (reply?.response?._tag === 'Executed') {
        return origPost({
          ...reply,
          response: {
            ...reply.response,
            omittedOwnedStrategyDecision: true,
            document: {
              ...reply.response.document,
              strategyDecision: undefined,
              bindings: {
                ...reply.response.document.bindings,
                strategyDecisionHash: '0'.repeat(64),
              },
            },
          },
        });
      }
      return origPost(reply);
    };
    await import(${JSON.stringify(join(directory, 'decision-construction-worker.js'))});
  `,
  )
  const rogueExit = await Effect.runPromise(
    Effect.result(
      usingBuilder(
        (builder) => builder.execution(exitInput),
        () => new Worker(rogueExitWorkerScript),
      ),
    ),
  )
  expect(Result.isFailure(rogueExit)).toBe(true)
}, 20_000)

test('decision worker restores owned pricingSnapshot slot on executionMarketDataRows across thread IPC', async () => {
  const pricingBinding = input.executionMarketData
  if (
    pricingBinding === undefined ||
    pricingBinding.schemaVersion !== 'bayn.execution-market-data-binding.v3' ||
    input.executionMarketDataRows === undefined
  )
    throw new Error('Expected streaming EntryPricing binding and executionMarketDataRows in worker fixture')
  const native = nativeJevFixture(JevPurpose.Entry, undefined, input.cycle.identity.accountId)
  const ownedPricingSnapshot = streamingFixtureFromRaw(native.snapshot, {
    calendar: pricingBinding.calendar,
    sessionDate: pricingBinding.sessionDate,
    rangeStartAt: pricingBinding.rangeStartAt,
    rangeEndAt: pricingBinding.rangeEndAt,
    observedAt: pricingBinding.observedAt,
    symbols: pricingBinding.symbols,
    universe: pricingBinding.universe,
    universeSymbolHash: pricingBinding.universeSymbolHash,
    feed: pricingBinding.feed,
    delayClass: pricingBinding.delayClass,
    sourceTopics: pricingBinding.sourceTopics,
    universeId: pricingBinding.universeId,
    maximumQuoteAgeMs: pricingBinding.maximumQuoteAgeMs,
    minimumWatermarkLagMs: pricingBinding.minimumWatermarkLagMs,
    purpose: IntradaySnapshotPurpose.EntryPricing,
  }).snapshot
  const sealedRows = retainVerifiedExecutionMarketDataRows(input.executionMarketDataRows, ownedPricingSnapshot)
  expect(verifiedExecutionMarketDataRowsSnapshot(sealedRows)).toBe(ownedPricingSnapshot)

  const workerDoc = await Effect.runPromise(
    usingBuilder((builder) => builder.execution({ ...input, executionMarketDataRows: sealedRows })),
  )
  expect(workerDoc.contentHash).toBe(expected.contentHash)
  expect(workerDoc.executionMarketDataRows).toBe(sealedRows)
  expect(verifiedExecutionMarketDataRowsSnapshot(workerDoc.executionMarketDataRows)).toBe(ownedPricingSnapshot)
}, 20_000)

import { describe, expect, test } from 'bun:test'

import {
  InvocationIdParser,
  TerminalError,
  type ObjectSharedContext,
  type ObjectContext,
} from '@restatedev/restate-sdk'
import { Result, Schema } from 'effect'

import {
  executionAdvanceObservationSummarySchemaVersion,
  executionControllerMaximumRecoveryWindow,
  executionControllerSuccessorSchedule,
  executionDeploymentProgress,
  decodeExecutionControllerState,
  decodeExecutionControllerTick,
  type ExecutionControllerState,
  type ExecutionControllerTick,
} from '../execution/controller'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { firstIntradayObservationAtMs, selectIntradayExecutionSession } from '../cycle/runner/calendar-decisions'
import { ClosedEntryWindowSchema } from '../cycle/runner/pass-observation'
import { executionAdvanceDeadline } from '../observe-composition/recovery-driver'
import { testHash } from '../system-assessment/fixtures.test-support'
import { operationalRegistrationFixture } from '../system-assessment/operational-period.test-support'
import { TransientExecutionFailure } from '../execution/advance'
import { sha256 } from '../hash'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { MarketChangeReason, marketChangedEventId } from '../execution/events'
import { CycleRunnerError } from '../cycle/runner/model'
import { retainAutonomousCyclePassObservation } from '../cycle/runner/pass-decisions'
import { RetainedAutonomousCyclePassObservationSchema } from '../cycle/runner/pass-observation'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { decisionBuildError, reconciliationRunnerError } from '../observe-composition/decision-builder'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { OperationalError } from '../errors'
import { ReconciliationError } from '../reconciliation/broker-reconciler-model'
import {
  executionControllerAdvanceRunOptions,
  executionControllerAdvanceMaximumAttempts,
  executionControllerBoundedRetryDelayMs,
  executionControllerBrokerReadinessMaximumCycles,
  executionControllerDeploymentCompletionMaximumAttempts,
  executionControllerDeploymentCompletionPollIntervalMs,
  executionControllerDeploymentHandlerTimeouts,
  executionControllerDeploymentRotationBoundMs,
  executionControllerCommandRetryPolicy,
  executionControllerHandlerTimeouts,
  executionControllerInitialTickDelayMs,
  executionControllerRecoveryTickDelayMs,
  executionControllerRecoveryTickIdempotencyKey,
  executionControllerSourceCatchUpTickIdempotencyKey,
  executionControllerTickIdempotencyKey,
  executionControllerTickRetryPolicy,
  executionActivationAuthorizationHash,
  makeBaynExecutionController as makeController,
} from './restate-execution-controller'

const fixtureTransportClock = {
  currentTimeMillisUnsafe: () => Date.parse('2026-08-13T18:00:00.000Z'),
}
type ControllerRuntime = Parameters<typeof makeController>[1]
const makeBaynExecutionController = (
  configuration: Parameters<typeof makeController>[0],
  runtime: Pick<ControllerRuntime, 'advance'> & Partial<ControllerRuntime>,
  hooks?: Parameters<typeof makeController>[2],
  transportClock = fixtureTransportClock,
) =>
  makeController(
    configuration,
    {
      prepareActivation: async () => undefined,
      projectState: async () => undefined,
      log: async () => undefined,
      ...runtime,
    },
    hooks,
    transportClock,
  )

const controllerKey = 'a'.repeat(64)
const planHash = 'b'.repeat(64)
const sourceRevision = 'c'.repeat(40)
const producerId = '11111111-1111-4111-8111-111111111111'
const marketChange = (sequence: number, producer = producerId) => ({
  schemaVersion: 'bayn.execution-wakeup.v1' as const,
  _tag: 'MarketChanged' as const,
  sourceRevision,
  eventId: marketChangedEventId(producer, sequence),
  producerId: producer,
  sequence,
  reason: MarketChangeReason.Data,
})
const config = {
  controllerKey,
  operationTimeoutMs: 30_000,
  planHash,
  sourceRevision,
  activationAuthorizationHash: Result.getOrThrow(
    executionActivationAuthorizationHash(Buffer.alloc(32, 7).toString('base64url')),
  ),
}
const activation = {
  schemaVersion: 'bayn.execution-controller-activation.v1' as const,
  controllerKey,
  epoch: 1,
  firstSequence: 4,
  planHash,
  sourceRevision,
}

const controllerStateFixture = (overrides: Partial<ExecutionControllerState> = {}): ExecutionControllerState => ({
  schemaVersion: 1,
  active: true,
  epoch: 1,
  planHash,
  sourceRevision,
  initialSequence: 4,
  nextSequence: 4,
  ...overrides,
})

type Delivery = {
  readonly method?: string
  readonly parameter: unknown
  readonly delay?: number
  readonly idempotencyKey?: string
}

const handlers = (controller: ReturnType<typeof makeBaynExecutionController>) => {
  const privateState = new Map<string, Map<string, unknown>>()
  let sends = 0
  const contextWithPrivateState = (context: TestContext): TestContext => {
    let retained = privateState.get(context.key)
    if (retained === undefined) {
      retained = new Map()
      privateState.set(context.key, retained)
    }
    const values = retained
    return {
      ...context,
      date: {
        ...context.date,
        now: async () => (context.date?.now ? context.date.now() : fixtureTransportClock.currentTimeMillisUnsafe()),
      },
      get: async (key: string) => (key === 'controller' ? context.get('controller') : (values.get(key) ?? null)),
      set: (key: string, value: ExecutionControllerState | string) => {
        if (key === 'controller') context.set('controller', Result.getOrThrow(decodeExecutionControllerState(value)))
        else values.set(key, value)
      },
      clear: (key: string) => values.delete(key),
      run: <A>(name: string, action: () => Promise<A>, options?: Parameters<TestContext['run']>[2]) =>
        typeof context.run !== 'function'
          ? action()
          : options === undefined
            ? context.run(name, action)
            : context.run(name, action, options),
      genericSend: (delivery: Parameters<TestContext['genericSend']>[0]) => {
        const handle: unknown = context.genericSend(delivery)
        if (typeof handle === 'object' && handle !== null && 'invocationId' in handle) return handle
        return { invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_test${++sends}`)) }
      },
      invocation: (id: Parameters<TestContext['invocation']>[0]) =>
        context.invocation?.(id) ?? { cancel: () => undefined },
    } as unknown as TestContext
  }
  const object = (
    controller as unknown as {
      readonly object: {
        readonly activate: (ctx: TestContext, candidate: unknown) => Promise<ExecutionControllerState>
        readonly rotate: (ctx: TestContext, candidate: unknown) => Promise<ExecutionControllerState>
        readonly tick: (ctx: TestContext, candidate: unknown) => Promise<void>
        readonly wake: (ctx: TestContext, candidate: unknown) => Promise<void>
        readonly health: (ctx: ObjectSharedContext, candidate: unknown) => Promise<unknown>
        readonly marketChanged: (ctx: ObjectSharedContext, candidate: unknown) => Promise<unknown>
        readonly deactivate: (ctx: TestContext, candidate: unknown) => Promise<ExecutionControllerState>
        readonly prepareActivation: (
          ctx: ObjectSharedContext,
          candidate: unknown,
        ) => Promise<ExecutionControllerState | null>
        readonly activateDeployment: (ctx: ObjectSharedContext, candidate: unknown) => Promise<ExecutionControllerState>
      }
    }
  ).object
  return {
    ...object,
    activate: (context: TestContext, candidate: unknown) =>
      object.activate(contextWithPrivateState(context), candidate),
    tick: (context: TestContext, candidate: unknown) => object.tick(contextWithPrivateState(context), candidate),
    wake: (context: TestContext, candidate: unknown) => object.wake(contextWithPrivateState(context), candidate),
    rotate: (context: TestContext, candidate: unknown) => object.rotate(contextWithPrivateState(context), candidate),
    deactivate: (context: TestContext, candidate: unknown) =>
      object.deactivate(contextWithPrivateState(context), candidate),
    marketChanged: (context: ObjectSharedContext, candidate: unknown) =>
      object.marketChanged(
        contextWithPrivateState(context as unknown as TestContext) as unknown as ObjectSharedContext,
        candidate,
      ),
    activateDeployment: (context: ObjectSharedContext, candidate: unknown) =>
      object.activateDeployment(
        {
          ...context,
          run: <A>(name: string, action: () => Promise<A>, options?: Parameters<ObjectSharedContext['run']>[2]) =>
            typeof context.run !== 'function'
              ? action()
              : options === undefined
                ? context.run(name, action)
                : context.run(name, action, options),
          date: {
            ...context.date,
            now: async () => (context.date?.now ? context.date.now() : fixtureTransportClock.currentTimeMillisUnsafe()),
          },
        } as ObjectSharedContext,
        candidate,
      ),
  }
}

type TestContext = ObjectContext<{ readonly controller: ExecutionControllerState }>

const controllerFixture = (...args: Parameters<typeof makeBaynExecutionController>) =>
  handlers(makeBaynExecutionController(...args))

const invocationRequest = (id: string) => ({ id, attemptCompletedSignal: new AbortController().signal })

// Shared fake Restate context for cases that only need a mutable controller slot.
// Scheduling, journaling, and clock behavior remain owned by each scenario.
const mutableControllerContext = (
  read: () => ExecutionControllerState | null,
  write: (next: ExecutionControllerState) => void,
  operations: {
    genericSend?: (delivery: Delivery & { service: string; method: string }) => unknown
    run?: (name: string, action: () => Promise<unknown>) => Promise<unknown>
    request?: () => ReturnType<typeof invocationRequest>
    date?: Partial<TestContext['date']>
    invocation?: (id: string) => { cancel: () => unknown }
  },
): TestContext =>
  ({
    key: controllerKey,
    get: async () => read(),
    set: (_key: string, next: ExecutionControllerState) => write(next),
    ...operations,
  }) as unknown as TestContext

test('a successful successor retires its old deadline and an executing deadline never cancels itself', async () => {
  let state: ExecutionControllerState = controllerStateFixture()
  let invocationId = 'inv_initial'
  let sent = 0
  let idle = false
  let projectionFails = false
  const cancelled: string[] = []
  const object = controllerFixture(config, {
    projectState: async () => {
      if (projectionFails) throw new Error('Controlled deactivation projection failure')
    },
    advance: async () => ({
      completedAt: '2026-08-13T18:00:01.000Z',
      outcome: {
        _tag: ExecutionControllerOutcome.Waiting,
        receiptHash: 'd'.repeat(64),
        nextDelayMs: 1,
        ...(idle ? {} : { nextWakeAt: '2026-08-13T18:00:31.000Z' }),
      },
    }),
  })
  const context = mutableControllerContext(
    () => state,
    (next) => (state = next),
    {
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      genericSend: () => ({
        invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_deadline${++sent}`)),
      }),
      invocation: (id: string) => ({ cancel: () => cancelled.push(id) }),
      request: () => ({ id: invocationId, attemptCompletedSignal: new AbortController().signal }),
    },
  )
  const advance = () =>
    object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence,
    })
  await advance()
  expect(cancelled).toEqual([])
  expect(sent).toBe(1)
  invocationId = 'inv_accelerated'
  await advance()
  expect(cancelled).toEqual(['inv_deadline1'])
  expect(sent).toBe(2)
  invocationId = 'inv_deadline2'
  idle = true
  await advance()
  expect(cancelled).toEqual(['inv_deadline1'])
  expect(sent).toBe(2)
  expect(state.nextDueAt).toBeUndefined()
  expect(state.nextSequence).toBe(7)
  idle = false
  await advance()
  expect(sent).toBe(3)
  const deactivation = {
    schemaVersion: 'bayn.execution-controller-deactivation.v1',
    controllerKey,
    epoch: state.epoch,
    planHash,
    sourceRevision,
  }
  projectionFails = true
  const deactivationFailure = await object.deactivate(context, deactivation).catch((cause: unknown) => cause)
  expect(deactivationFailure).toMatchObject({ message: 'Controlled deactivation projection failure' })
  expect(cancelled).toEqual(['inv_deadline1'])
  expect(state.active).toBe(true)
  projectionFails = false
  await object.deactivate(context, deactivation)
  expect(cancelled).toEqual(['inv_deadline1', 'inv_deadline3'])
  expect(state.active).toBe(false)
})

test('a tick keeps the inference expiry without dispatching work', async () => {
  let state: ExecutionControllerState = controllerStateFixture()
  const deliveries: Array<{ service: string; method: string; parameter: unknown }> = []
  const object = controllerFixture(config, {
    advance: async () => ({
      completedAt: '2026-08-13T18:00:01.000Z',
      outcome: {
        _tag: ExecutionControllerOutcome.Waiting,
        receiptHash: 'd'.repeat(64),
        nextDelayMs: 1,
        nextWakeAt: '2026-08-13T18:01:00.000Z',
      },
    }),
  })
  const context = mutableControllerContext(
    () => state,
    (next) => (state = next),
    {
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      genericSend: (delivery: { service: string; method: string; parameter: unknown }) => deliveries.push(delivery),
      request: () => ({ id: 'prepared-inference-owner', attemptCompletedSignal: new AbortController().signal }),
    },
  )
  await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
  expect(state.nextSequence).toBe(5)
  expect(state.nextDueAt).toBe('2026-08-13T18:01:00.000Z')
  expect(deliveries).toEqual([expect.objectContaining({ service: 'BaynExecutionController', method: 'tick' })])
})

test('market bursts preserve eligibility and ignore duplicate, older and foreign producer hints', async () => {
  let state: ExecutionControllerState = controllerStateFixture({
    marketEligibleAt: '2026-08-13T18:01:02.000Z',
    nextDueAt: '2026-08-13T18:01:02.000Z',
  })
  let now = Date.parse('2026-08-13T18:01:00.000Z')
  const deliveries: unknown[] = []
  const object = controllerFixture(config, {
    advance: async () => {
      throw new Error('a notification cannot directly execute financial work')
    },
  })
  const context = mutableControllerContext(
    () => state,
    (next) => (state = next),
    { genericSend: (delivery: unknown) => deliveries.push(delivery), date: { now: async () => now } },
  )
  const event = marketChange(2)
  await object.wake(context, event)
  expect(deliveries).toHaveLength(0)
  expect(state.nextDueAt).toBe('2026-08-13T18:01:02.000Z')
  now += 2_000
  await object.wake(context, event)
  await object.wake(context, marketChange(1))
  await object.wake(context, { ...event, sourceRevision: 'a'.repeat(40) })
  expect(deliveries).toHaveLength(0)
  await object.wake(context, marketChange(3))
  expect(deliveries).toHaveLength(1)
  expect(state.marketFrontier).toEqual({ producerId, sequence: 3 })
})

test('independent market producers cannot suppress one another and share one queued account tick', async () => {
  let state: ExecutionControllerState = controllerStateFixture()
  const deliveries: Delivery[] = []
  let clockReads = 0
  const object = controllerFixture(config, {
    advance: async () => {
      throw new Error('a hint cannot perform financial work')
    },
  })
  const context = mutableControllerContext(
    () => state,
    (next) => (state = next),
    {
      genericSend: (delivery: Delivery) => deliveries.push(delivery),
      date: {
        now: async () => {
          clockReads++
          return fixtureTransportClock.currentTimeMillisUnsafe()
        },
      },
    },
  )
  await object.wake(context, marketChange(100))
  const replacementProducer = '22222222-2222-4222-8222-222222222222'
  await object.wake(context, marketChange(1, replacementProducer))
  await object.wake(context, marketChange(1, replacementProducer))
  expect(state.marketFrontier).toEqual({ producerId: replacementProducer, sequence: 1 })
  expect(deliveries).toHaveLength(1)
  expect(new Set(deliveries.map((delivery) => delivery.idempotencyKey))).toEqual(new Set(['bayn-execution-wake-1-4']))
  expect(state.nextSequence).toBe(4)
  expect(clockReads).toBe(1)
  expect(state.wakeAcceptedAt).toBe('2026-08-13T18:00:00.000Z')
})

test('the authenticated market gateway awaits only its small private wake and rejects invalid source or identity', async () => {
  const deliveries: unknown[] = []
  let releaseWake: () => void = () => undefined
  let markWakeStarted: () => void = () => undefined
  const wakeStarted = new Promise<void>((resolve) => {
    markWakeStarted = resolve
  })
  const wakeCompletion = new Promise<void>((resolve) => {
    releaseWake = resolve
  })
  let acknowledged = false
  const object = controllerFixture(config, {
    advance: async () => {
      throw new Error('the ingress cannot advance financial work')
    },
  })
  const context = {
    key: controllerKey,
    get: async () => null,
    request: () => ({ headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]) }),
    genericCall: (delivery: unknown) => {
      deliveries.push(delivery)
      markWakeStarted()
      return wakeCompletion
    },
    objectClient: () => {
      throw new Error('the gateway cannot wait for the exclusive owner')
    },
  } as unknown as ObjectSharedContext
  const event = marketChange(1)
  let ack: unknown
  const acknowledgement = object.marketChanged(context, event).then((result) => {
    ack = result
    acknowledged = true
  })
  await wakeStarted
  expect(acknowledged).toBe(false)
  expect(deliveries).toHaveLength(1)
  expect(deliveries[0]).toMatchObject({ service: 'BaynExecutionController', method: 'wake', parameter: event })
  releaseWake()
  await acknowledgement
  expect(acknowledged).toBe(true)
  expect(ack).toEqual({ wake: 'forwarded' })
  expect(
    await object.marketChanged(context, { ...event, sourceRevision: 'd'.repeat(40) }).catch((cause: unknown) => cause),
  ).toMatchObject({
    code: 412,
    message: `market change source is not registered: expected ${'d'.repeat(40)}, served ${sourceRevision}`,
  })
  expect(
    await object.marketChanged(context, { ...event, eventId: 'd'.repeat(64) }).catch((cause: unknown) => cause),
  ).toBeInstanceOf(TerminalError)
  expect(
    await object
      .marketChanged({ ...context, request: () => ({ headers: new Map() }) } as unknown as ObjectSharedContext, event)
      .catch((cause: unknown) => cause),
  ).toMatchObject({ code: 403 })
  expect(deliveries).toHaveLength(1)
})

test('marketChanged short-circuits ineligible Data hints without acquiring exclusive wake while forwarding eligible and control hints', async () => {
  const deliveries: unknown[] = []
  const logs: unknown[] = []
  let clockReads = 0
  let now = Date.parse('2026-08-13T18:01:00.000Z')
  let state: ExecutionControllerState | null = controllerStateFixture({
    marketEligibleAt: '2026-08-13T18:01:02.000Z',
    nextDueAt: '2026-08-13T18:01:05.000Z',
  })
  const object = controllerFixture(config, {
    log: async (level, message, annotations) => {
      logs.push({ level, message, annotations })
    },
    advance: async () => {
      throw new Error('the ingress cannot advance financial work')
    },
  })
  const context = {
    key: controllerKey,
    get: async (key: string) => (key === 'controller' ? state : null),
    date: {
      now: async () => {
        clockReads += 1
        return now
      },
    },
    request: () => ({ headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]) }),
    genericCall: async (delivery: unknown) => {
      deliveries.push(delivery)
    },
  } as unknown as ObjectSharedContext

  // Before marketEligibleAt: deferred with zero exclusive wake calls and zero runtime logs.
  expect(await object.marketChanged(context, marketChange(1))).toEqual({
    wake: 'deferred',
    marketEligibleAt: '2026-08-13T18:01:02.000Z',
  })
  expect(deliveries).toHaveLength(0)
  expect(logs).toHaveLength(0)
  expect(clockReads).toBe(1)

  // Non-Data hints bypass gating even before marketEligibleAt.
  for (const reason of [MarketChangeReason.Startup, MarketChangeReason.Ready, MarketChangeReason.Recovery] as const) {
    expect(await object.marketChanged(context, { ...marketChange(2), reason })).toEqual({ wake: 'forwarded' })
  }
  expect(deliveries).toHaveLength(3)
  expect(clockReads).toBe(1)

  // Suppressed without nextDueAt short-circuits without even reading ctx.date.now().
  state = controllerStateFixture({ marketDataWakeSuppressed: true })
  expect(await object.marketChanged(context, marketChange(3))).toEqual({ wake: 'suppressed' })
  expect(deliveries).toHaveLength(3)
  expect(clockReads).toBe(1)

  // Suppressed with overdue nextDueAt forwards.
  state = controllerStateFixture({
    marketDataWakeSuppressed: true,
    nextDueAt: '2026-08-13T18:01:00.000Z',
  })
  expect(await object.marketChanged(context, marketChange(4))).toEqual({ wake: 'forwarded' })
  expect(deliveries).toHaveLength(4)
  expect(clockReads).toBe(2)

  // In-flight wakeScheduledSequence always forwards without clock read.
  state = controllerStateFixture({
    marketEligibleAt: '2026-08-13T18:01:02.000Z',
    wakeScheduledSequence: 4,
  })
  expect(await object.marketChanged(context, marketChange(5))).toEqual({ wake: 'forwarded' })
  expect(deliveries).toHaveLength(5)
  expect(clockReads).toBe(2)

  // Unrestricted state forwards without clock read.
  state = controllerStateFixture()
  expect(await object.marketChanged(context, marketChange(6))).toEqual({ wake: 'forwarded' })
  expect(deliveries).toHaveLength(6)
  expect(clockReads).toBe(2)

  // At or after marketEligibleAt forwards.
  state = controllerStateFixture({ marketEligibleAt: '2026-08-13T18:01:02.000Z' })
  now = Date.parse('2026-08-13T18:01:02.000Z')
  expect(await object.marketChanged(context, marketChange(7))).toEqual({ wake: 'forwarded' })
  expect(deliveries).toHaveLength(7)
  expect(clockReads).toBe(3)
})

test('same-revision activation replay preserves Data hints until the recovery probe completes or exhausts retries', async () => {
  const deliveries: Delivery[] = []
  let state: ExecutionControllerState = controllerStateFixture({
    epoch: activation.epoch,
    initialSequence: activation.firstSequence,
    nextSequence: activation.firstSequence,
    marketEligibleAt: '2026-08-13T18:02:00.000Z',
    marketDataWakeSuppressed: true,
  })
  let invocationId = 'replay-probe'
  let shouldFail = true
  const object = controllerFixture(config, {
    advance: async () => {
      if (shouldFail) throw new Error('controlled probe failure')
      return {
        completedAt: '2026-08-13T18:00:01.000Z',
        outcome: {
          _tag: ExecutionControllerOutcome.Waiting,
          receiptHash: 'd'.repeat(64),
          nextDelayMs: 1,
        },
      }
    },
  })
  const context = {
    key: controllerKey,
    get: async () => state,
    set: (_key: string, value: ExecutionControllerState) => {
      state = value
    },
    genericSend: (delivery: Delivery) => deliveries.push(delivery),
    genericCall: async (delivery: Delivery) => deliveries.push(delivery),
    run: async <A>(_name: string, action: () => Promise<A>) => action(),
    date: { now: async () => Date.parse('2026-08-13T18:00:00.000Z') },
    request: () => ({
      ...invocationRequest(invocationId),
      headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]),
    }),
  } as unknown as TestContext & ObjectSharedContext

  await object.activate(context, activation)
  deliveries.length = 0
  expect(await object.marketChanged(context, marketChange(1))).toEqual({ wake: 'forwarded' })
  expect(deliveries).toHaveLength(1)

  // Exhausted catch-up probe clears recoveryTick so future suppressed hints short-circuit again.
  await object.tick(context, {
    schemaVersion: 'bayn.execution-controller-tick.v1',
    epoch: state.epoch,
    sequence: state.nextSequence,
    attempt: executionControllerAdvanceMaximumAttempts(true) - 1,
    sourceCatchUpRevision: sourceRevision,
    retryWindowHash: sha256('replay-probe'),
  })
  deliveries.length = 0
  expect(await object.marketChanged(context, marketChange(2))).toEqual({ wake: 'suppressed' })
  expect(deliveries).toHaveLength(0)

  // Second replay sets recoveryTick again and successful tick completion clears it.
  invocationId = 'replay-probe-2'
  shouldFail = false
  await object.activate(context, activation)
  deliveries.length = 0
  expect(await object.marketChanged(context, marketChange(3))).toEqual({ wake: 'forwarded' })
  expect(deliveries).toHaveLength(1)
  await object.tick(context, {
    schemaVersion: 'bayn.execution-controller-tick.v1',
    epoch: state.epoch,
    sequence: state.nextSequence,
    attempt: 0,
    sourceCatchUpRevision: sourceRevision,
    retryWindowHash: sha256('replay-probe-2'),
  })
  // Restore suppressed state to verify recoveryTick was cleared on tick completion (not masked by state change).
  state = { ...state, marketDataWakeSuppressed: true }
  deliveries.length = 0
  expect(await object.marketChanged(context, marketChange(4))).toEqual({ wake: 'suppressed' })
  expect(deliveries).toHaveLength(0)
})

describe.each(['reconcile', 'containment', 'build-decision', 'authority'] as const)('a failed %s pass', (operation) => {
  test.each([
    'broker',
    'broker-event',
    'protection-release',
    'inference',
    'Startup',
    'Ready',
    'Recovery',
    'market-boundary',
  ] as const)('retains market backoff and releases on %s', async (recovery) => {
    let now = Date.parse('2026-08-13T18:00:01.000Z')
    let state: ExecutionControllerState = controllerStateFixture()
    const deliveries: unknown[] = []
    const missing = new BrokerReadError({
      operation: 'preflight',
      kind: BrokerReadErrorKind.Timeout,
      retryable: true,
      observationFailure: 'NO_ADMISSIBLE_CUT',
      message: 'A differently worded local projection failure',
    })
    const reconciliationFailure =
      operation === 'containment'
        ? new ReconciliationError({
            operation: 'containment',
            message: 'authority restriction failed after reconciliation failure',
          })
        : missing
    const error =
      operation === 'authority'
        ? new CycleRunnerError({
            operation: 'read-authority-slot',
            failure: 'context',
            message: 'A differently worded authority restriction',
          })
        : operation === 'build-decision'
          ? new CycleRunnerError({
              operation,
              failure: 'market-data',
              message: 'Decision construction failed',
              cause: decisionBuildError(
                new OperationalError({
                  component: 'market-data',
                  operation: 'reconciliation',
                  retryable: true,
                  message: 'Read failed',
                  cause: missing,
                }),
              ),
            })
          : reconciliationRunnerError(reconciliationFailure)
    const object = controllerFixture(config, {
      advance: async () => ({
        completedAt: '2026-08-13T18:00:00.000Z',
        observation: retainAutonomousCyclePassObservation({
          outcome: 'FAILED',
          observedAt: '2026-08-13T18:00:00.000Z',
          error,
        }),
        outcome: {
          _tag: ExecutionControllerOutcome.Blocked,
          receiptHash: 'd'.repeat(64),
          nextDelayMs: 30_000,
          nextWakeAt: '2026-08-13T18:00:30.000Z',
        },
      }),
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: unknown) => deliveries.push(delivery),
        request: () => ({ id: 'broker-retry-eligibility', attemptCompletedSignal: new AbortController().signal }),
        date: { now: async () => now },
      },
    )
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
    expect(state.marketEligibleAt).toBe('2026-08-13T18:00:30.000Z')
    expect(state.nextDueAt).toBe(state.marketEligibleAt)
    state = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))
    for (let sequence = 1; sequence <= 100; sequence++) await object.wake(context, marketChange(sequence))
    expect(deliveries).toHaveLength(1)
    expect(state.marketFrontier?.sequence).toBe(100)
    now = Date.parse('2026-08-13T18:00:29.999Z')
    await object.wake(context, marketChange(101))
    expect(deliveries).toHaveLength(1)
    if (recovery === 'market-boundary') {
      now = Date.parse('2026-08-13T18:00:30.000Z')
      await object.wake(context, marketChange(102))
    } else if (recovery === 'broker')
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'BrokerObservation',
        sourceRevision,
        eventId: 'a'.repeat(64),
        snapshotHash: 'b'.repeat(64),
        observedAt: '2026-08-13T18:00:01.000Z',
      })
    else if (recovery === 'broker-event')
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'BrokerEvent',
        sourceRevision,
        eventId: 'a'.repeat(64),
        observedAt: '2026-08-13T18:00:01.000Z',
      })
    else if (recovery === 'protection-release')
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'ProtectionRelease',
        sourceRevision,
        eventId: 'a'.repeat(64),
        proofId: 'a'.repeat(64),
        cycleId: 'b'.repeat(64),
        checkedAt: '2026-08-13T18:00:01.000Z',
      })
    else if (recovery === 'inference')
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'InferenceCompleted',
        sourceRevision,
        eventId: 'a'.repeat(64),
        epoch: 1,
        jobId: '1'.repeat(64),
        batchId: '2'.repeat(64),
        cycleId: '3'.repeat(64),
        authorityGenerationHash: '4'.repeat(64),
        expiresAt: '2026-08-13T18:01:00.000Z',
        completedAt: '2026-08-13T18:00:01.000Z',
      })
    else await object.wake(context, { ...marketChange(102), reason: MarketChangeReason[recovery] })
    expect(deliveries).toHaveLength(2)
    expect(state.wakeScheduledSequence).toBe(5)
    expect(state.nextDueAt).toBe('2026-08-13T18:00:30.000Z')
  })
})

test.each(['reconcile', 'read-authority-slot'] as const)(
  'an early %s retry retains the original recovery deadline',
  async (operation) => {
    let now = Date.parse('2026-08-13T18:00:00.000Z')
    let state: ExecutionControllerState = controllerStateFixture()
    let invocationId = 'inv_initial'
    let advances = 0
    const deliveries: Delivery[] = []
    const cancelled: string[] = []
    const object = controllerFixture(
      config,
      {
        advance: async () => {
          advances++
          const completedAt = new Date(now).toISOString()
          return {
            completedAt,
            observation: {
              result: 'FAILURE',
              observedAt: completedAt,
              operation,
              failure: operation === 'read-authority-slot' ? 'context' : 'market-data',
              message: 'The recovery obligation remains unchanged',
            },
            outcome: {
              _tag: ExecutionControllerOutcome.Blocked,
              receiptHash: 'd'.repeat(64),
              nextDelayMs: 30_000,
              nextWakeAt: new Date(now + 30_000).toISOString(),
            },
          }
        },
      },
      [],
      { currentTimeMillisUnsafe: () => now },
    )
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: Delivery) => {
          deliveries.push(delivery)
          return { invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_sent${deliveries.length}`)) }
        },
        invocation: (id: string) => ({ cancel: () => cancelled.push(id) }),
        request: () => ({ id: invocationId, attemptCompletedSignal: new AbortController().signal }),
        date: { now: async () => now },
      },
    )

    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.delay).toBe(30_000)
    now += 12_000
    await object.wake(context, {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'BrokerObservation',
      sourceRevision,
      eventId: 'a'.repeat(64),
      snapshotHash: 'b'.repeat(64),
      observedAt: new Date(now).toISOString(),
    })
    expect(deliveries).toHaveLength(2)
    invocationId = 'inv_sent2'
    await object.tick(context, deliveries[1]?.parameter)
    expect(advances).toBe(2)
    expect(cancelled).toEqual(['inv_sent1'])
    expect(state.nextDueAt).toBe('2026-08-13T18:00:30.000Z')
    expect(state.marketEligibleAt).toBe(state.nextDueAt)
    expect(deliveries).toHaveLength(3)
    expect(deliveries[2]).toMatchObject({
      delay: 18_000,
      parameter: { epoch: 1, sequence: 6, attempt: 0 },
      idempotencyKey: executionControllerTickIdempotencyKey(1, 6, 0),
    })
    state = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))
    await object.tick(context, deliveries[1]?.parameter)
    await object.tick(context, deliveries[0]?.parameter)
    expect(advances).toBe(2)
    expect(deliveries).toHaveLength(3)

    now += 18_000
    invocationId = 'inv_sent3'
    await object.tick(context, deliveries[2]?.parameter)
    expect(advances).toBe(3)
    expect(state.nextDueAt).toBe('2026-08-13T18:01:00.000Z')
    expect(deliveries[3]?.delay).toBe(30_000)
    expect(cancelled).toEqual(['inv_sent1'])
  },
)

test.each(['broker', 'inference', 'Startup', 'Ready', 'Recovery'] as const)(
  'a closed owner without a deadline ignores quote bursts until %s supplies relevant work',
  async (wake) => {
    let state: ExecutionControllerState = controllerStateFixture()
    const deliveries: unknown[] = []
    let advances = 0
    const object = controllerFixture(config, {
      advance: async () => {
        advances++
        return {
          completedAt: '2026-08-13T18:00:00.000Z',
          ...(advances === 1
            ? {
                observation: {
                  result: 'SUCCESS' as const,
                  outcome: 'WINDOW_CLOSED' as const,
                  observedAt: '2026-08-13T18:00:00.000Z',
                },
              }
            : {}),
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: 'd'.repeat(64),
            nextDelayMs: 30_000,
          },
        }
      },
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: unknown) => deliveries.push(delivery),
        request: () => ({ id: 'closed-owner', attemptCompletedSignal: new AbortController().signal }),
        date: { now: async () => Date.parse('2026-08-13T18:00:01.000Z') },
      },
    )
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
    state = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))
    for (let sequence = 1; sequence <= 100; sequence++) await object.wake(context, marketChange(sequence))
    expect(deliveries).toHaveLength(0)
    expect(advances).toBe(1)
    expect(state.marketFrontier?.sequence).toBe(100)
    expect(state.nextDueAt).toBeUndefined()
    if (wake === 'broker')
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'BrokerObservation',
        sourceRevision,
        eventId: 'a'.repeat(64),
        snapshotHash: 'e'.repeat(64),
        observedAt: '2026-08-13T18:00:01.000Z',
      })
    else if (wake === 'inference')
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'InferenceCompleted',
        sourceRevision,
        eventId: 'a'.repeat(64),
        epoch: 1,
        jobId: '1'.repeat(64),
        batchId: '2'.repeat(64),
        cycleId: '3'.repeat(64),
        authorityGenerationHash: '4'.repeat(64),
        expiresAt: '2026-08-13T18:00:10.000Z',
        completedAt: '2026-08-13T18:00:01.000Z',
      })
    else await object.wake(context, { ...marketChange(101), reason: MarketChangeReason[wake] })
    expect(deliveries).toHaveLength(1)
    expect(state.wakeScheduledSequence).toBe(5)
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 5 })
    await object.wake(context, marketChange(102))
    expect(deliveries).toHaveLength(2)
    expect(state.wakeScheduledSequence).toBe(6)
  },
)

test.each(['deadline', 'market-boundary', 'broker'] as const)(
  'source-window admission waits retain native eligibility and permit %s recovery',
  async (recovery) => {
    let now = Date.parse('2026-08-13T18:00:13.000Z')
    const nextWakeAt = '2026-08-13T18:01:02.000Z'
    let state: ExecutionControllerState = controllerStateFixture()
    let advances = 0
    const deliveries: Delivery[] = []
    const object = controllerFixture(
      config,
      {
        advance: async () => {
          advances++
          const observedAt = new Date(now).toISOString()
          const waiting = observedAt < nextWakeAt
          const observation = Schema.decodeUnknownSync(RetainedAutonomousCyclePassObservationSchema)({
            result: 'SUCCESS',
            outcome: waiting ? 'ALREADY_TERMINAL' : 'ACQUIRED',
            observedAt,
            ...(waiting
              ? {
                  readiness: {
                    reason: DecisionReadinessReason.SignalWindowObserved,
                    message:
                      'The current entry signal window is already consumed; successor admission awaits the next due window',
                    availableAt: nextWakeAt,
                  },
                }
              : {}),
          })
          return {
            completedAt: observedAt,
            observation,
            outcome: {
              _tag: waiting ? ExecutionControllerOutcome.Waiting : ExecutionControllerOutcome.Completed,
              receiptHash: sha256(observedAt),
              nextDelayMs: 1,
              ...(waiting ? { nextWakeAt } : {}),
            },
          }
        },
      },
      undefined,
      { currentTimeMillisUnsafe: () => now },
    )
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        request: () => ({ id: 'source-window-eligibility', attemptCompletedSignal: new AbortController().signal }),
        date: { now: async () => now },
      },
    )
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
    expect(advances).toBe(1)
    expect(state.nextSequence).toBe(5)
    expect(state.marketEligibleAt).toBe(nextWakeAt)
    expect(state.nextDueAt).toBe(nextWakeAt)
    expect(deliveries).toEqual([
      expect.objectContaining({
        method: 'tick',
        parameter: { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 5, attempt: 0 },
        delay: 49_000,
      }),
    ])
    const deadline = deliveries[0]!
    state = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))
    deliveries.length = 0
    await object.wake(context, marketChange(1))
    now = Date.parse(nextWakeAt) - 1
    await object.wake(context, marketChange(2))
    expect(deliveries).toEqual([])
    expect(advances).toBe(1)
    expect(state.marketFrontier?.sequence).toBe(2)
    expect(state.marketEligibleAt).toBe(nextWakeAt)
    expect(state.nextDueAt).toBe(nextWakeAt)

    if (recovery === 'deadline') {
      now = Date.parse(nextWakeAt)
      await object.tick(context, deadline.parameter)
    } else {
      if (recovery === 'market-boundary') {
        now = Date.parse(nextWakeAt)
        await object.wake(context, marketChange(3))
      } else {
        await object.wake(context, {
          schemaVersion: 'bayn.execution-wakeup.v1',
          _tag: 'BrokerObservation',
          sourceRevision,
          eventId: 'e'.repeat(64),
          snapshotHash: 'f'.repeat(64),
          observedAt: new Date(now).toISOString(),
        })
      }
      expect(deliveries).toEqual([
        expect.objectContaining({
          method: 'tick',
          parameter: { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 5 },
        }),
      ])
      expect(state.wakeScheduledSequence).toBe(5)
      expect(state.nextDueAt).toBe(nextWakeAt)
      await object.tick(context, deliveries[0]!.parameter)
    }
    expect(advances).toBe(2)
    expect(state.nextSequence).toBe(6)
    if (recovery === 'broker') {
      expect(state.marketEligibleAt).toBe(nextWakeAt)
      expect(state.nextDueAt).toBe(nextWakeAt)
      expect(state.lastCompletion?.outcome).toBe(ExecutionControllerOutcome.Waiting)
    } else {
      expect(state.marketEligibleAt).toBeUndefined()
      expect(state.nextDueAt).toBeUndefined()
      expect(state.lastCompletion?.outcome).toBe(ExecutionControllerOutcome.Completed)
    }
  },
)

test('closed-session completion retains the next eligibility boundary against unrelated market bursts', async () => {
  let state: ExecutionControllerState = controllerStateFixture()
  const deliveries: unknown[] = []
  const nextWakeAt = '2026-08-14T13:31:02.000Z'
  const object = controllerFixture(config, {
    advance: async () => ({
      completedAt: '2026-08-13T18:00:00.000Z',
      observation: { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: '2026-08-13T18:00:00.000Z' },
      outcome: { _tag: ExecutionControllerOutcome.Waiting, receiptHash: 'd'.repeat(64), nextDelayMs: 1, nextWakeAt },
    }),
  })
  const context = mutableControllerContext(
    () => state,
    (next) => (state = next),
    {
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      genericSend: (delivery: unknown) => deliveries.push(delivery),
      request: () => ({ id: 'closed-session-eligibility', attemptCompletedSignal: new AbortController().signal }),
      date: { now: async () => Date.parse('2026-08-13T18:00:01.000Z') },
    },
  )
  await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
  expect(state.marketEligibleAt).toBe(nextWakeAt)
  await object.wake(context, marketChange(1))
  expect(deliveries).toHaveLength(1)
  expect(state.nextDueAt).toBe(nextWakeAt)
})

test.each([
  'BROKER_OBSERVATION_PENDING',
  'POST_MUTATION_RECONCILIATION',
  DecisionReadinessReason.DecisionPending,
  DecisionReadinessReason.InferenceUnavailable,
] as const)(
  'market bursts preserve the original %s boundary while completion events accelerate',
  async (waitReason) => {
    for (const completion of ['BrokerObservation', 'InferenceCompleted'] as const) {
      let state: ExecutionControllerState = controllerStateFixture()
      const deliveries: unknown[] = []
      const nextWakeAt = '2026-08-13T18:00:30.000Z'
      let advances = 0
      const object = controllerFixture(config, {
        advance: async () => {
          advances++
          return {
            completedAt: '2026-08-13T18:00:01.000Z',
            observation:
              waitReason === 'BROKER_OBSERVATION_PENDING'
                ? {
                    result: 'SUCCESS',
                    outcome: 'WAITING',
                    waitReason,
                    observedAt: '2026-08-13T18:00:01.000Z',
                  }
                : {
                    result: 'SUCCESS',
                    outcome: 'RECOVERED',
                    recoveryAction: 'WAITING',
                    ...(waitReason === 'POST_MUTATION_RECONCILIATION'
                      ? { waitReason }
                      : {
                          readiness: {
                            reason: waitReason,
                            availableAt: nextWakeAt,
                            message: 'Awaiting the committed inference result',
                          },
                        }),
                    observedAt: '2026-08-13T18:00:01.000Z',
                  },
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: 'd'.repeat(64),
              nextDelayMs: 1,
              nextWakeAt,
            },
          }
        },
      })
      const context = mutableControllerContext(
        () => state,
        (next) => (state = next),
        {
          run: async <A>(_name: string, action: () => Promise<A>) => action(),
          genericSend: (delivery: unknown) => deliveries.push(delivery),
          request: () => ({ id: 'broker-wait-eligibility', attemptCompletedSignal: new AbortController().signal }),
          date: { now: async () => Date.parse('2026-08-13T18:00:02.000Z') },
        },
      )
      await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
      deliveries.length = 0
      await object.wake(context, marketChange(1))
      await object.wake(context, marketChange(2))
      await object.wake(context, marketChange(3))
      expect(deliveries).toHaveLength(0)
      expect(state.marketEligibleAt).toBe(nextWakeAt)
      expect(state.nextDueAt).toBe(nextWakeAt)
      const common = {
        schemaVersion: 'bayn.execution-wakeup.v1',
        sourceRevision,
        eventId: 'e'.repeat(64),
      }
      await object.wake(
        context,
        completion === 'BrokerObservation'
          ? { ...common, _tag: completion, snapshotHash: 'f'.repeat(64), observedAt: '2026-08-13T18:00:02.000Z' }
          : {
              ...common,
              _tag: completion,
              epoch: 1,
              jobId: '1'.repeat(64),
              batchId: '2'.repeat(64),
              cycleId: '3'.repeat(64),
              authorityGenerationHash: '4'.repeat(64),
              expiresAt: '2026-08-13T18:00:10.000Z',
              completedAt: '2026-08-13T18:00:02.000Z',
            },
      )
      expect(deliveries).toEqual([
        expect.objectContaining({
          service: 'BaynExecutionController',
          method: 'tick',
          parameter: { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 5 },
        }),
      ])
      expect(state.nextDueAt).toBe(nextWakeAt)
      expect(advances).toBe(1)
    }
  },
)

test.each([
  { operation: 'reconcile', absent: true, snapshot: true },
  { operation: 'build-decision', absent: true, snapshot: true },
  { operation: 'reconcile', absent: true, snapshot: false },
  { operation: 'reconcile', absent: false, snapshot: true },
] as const)(
  'broker refresh for $operation requires a rejected cut and known publication ($absent, $snapshot)',
  async ({ operation, absent, snapshot }) => {
    const hash = '9'.repeat(64)
    const completedAt = '2026-08-13T18:00:00.000Z'
    const nextWakeAt = '2026-08-13T18:00:30.000Z'
    let state = controllerStateFixture(snapshot ? { lastBrokerSnapshotHash: hash } : {})
    const deliveries: Delivery[] = []
    const object = controllerFixture(config, {
      advance: async () => ({
        completedAt,
        observation: {
          result: 'FAILURE',
          observedAt: completedAt,
          operation,
          failure: 'market-data',
          message: 'Broker reconciliation unavailable',
          ...(absent ? { brokerObservationFailure: 'NO_ADMISSIBLE_CUT' as const } : {}),
        },
        outcome: {
          _tag: ExecutionControllerOutcome.Blocked,
          receiptHash: 'd'.repeat(64),
          nextDelayMs: 30_000,
          nextWakeAt,
        },
      }),
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        request: () => ({ id: 'rejected-cut', attemptCompletedSignal: new AbortController().signal }),
        date: { now: async () => Date.parse(completedAt) },
      },
    )
    const tick = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 }
    await object.tick(context, tick)
    await object.tick(context, tick)
    expect(state.nextDueAt).toBe(nextWakeAt)
    expect(state.marketEligibleAt).toBe(nextWakeAt)
    expect(deliveries.filter(({ method }) => method === 'tick')).toHaveLength(1)
    expect(deliveries.filter(({ method }) => method !== 'tick')).toEqual(
      absent && snapshot
        ? [
            expect.objectContaining({
              service: 'BaynBrokerObservations',
              method: 'freshness',
              key: controllerKey,
              parameter: { sourceRevision, rejectedSnapshotHash: hash },
              idempotencyKey: `broker-rejected:${sourceRevision}:${hash}:1:4`,
            }),
          ]
        : [],
    )
  },
)

test.each(['POST_MUTATION_RECONCILIATION', 'PROTECTION_EXIT_COMMITTED'] as const)(
  'an accepted %s outcome requests one quota-bound canonical refresh',
  async (waitReason) => {
    let state: ExecutionControllerState = controllerStateFixture()
    const deliveries: unknown[] = []
    const object = controllerFixture(config, {
      advance: async () => ({
        completedAt: '2026-08-13T18:00:01.000Z',
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason,
          observedAt: '2026-08-13T18:00:01.000Z',
        },
        outcome: { _tag: ExecutionControllerOutcome.Waiting, receiptHash: 'd'.repeat(64), nextDelayMs: 1 },
      }),
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: unknown) => deliveries.push(delivery),
        request: () => ({ id: 'post-mutation-refresh', attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const tick = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 }
    await object.tick(context, tick)
    await object.tick(context, tick)
    expect(deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'refresh',
        key: controllerKey,
        parameter:
          waitReason === 'PROTECTION_EXIT_COMMITTED' ? { sourceRevision, forceRefresh: true } : { sourceRevision },
        idempotencyKey: 'bayn-post-mutation-refresh-1-4',
      }),
    ])
  },
)

test('POST_MUTATION_RECONCILIATION binds supersededSnapshotHash while PROTECTION_EXIT_COMMITTED forces refresh', async () => {
  const lastBrokerSnapshotHash = 'e'.repeat(64)
  for (const waitReason of ['POST_MUTATION_RECONCILIATION', 'PROTECTION_EXIT_COMMITTED'] as const) {
    let state: ExecutionControllerState = { ...controllerStateFixture(), lastBrokerSnapshotHash }
    const deliveries: unknown[] = []
    const object = controllerFixture(config, {
      advance: async () => ({
        completedAt: '2026-08-13T18:00:01.000Z',
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason,
          observedAt: '2026-08-13T18:00:01.000Z',
        },
        outcome: { _tag: ExecutionControllerOutcome.Waiting, receiptHash: 'd'.repeat(64), nextDelayMs: 1 },
      }),
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: unknown) => deliveries.push(delivery),
        request: () => ({ id: `refresh-${waitReason}`, attemptCompletedSignal: new AbortController().signal }),
      },
    )
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 })
    expect(deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'refresh',
        key: controllerKey,
        parameter:
          waitReason === 'PROTECTION_EXIT_COMMITTED'
            ? { sourceRevision, forceRefresh: true }
            : { sourceRevision, supersededSnapshotHash: lastBrokerSnapshotHash },
        idempotencyKey: 'bayn-post-mutation-refresh-1-4',
      }),
    ])
  }
})

test.each([
  { waitReason: 'PROTECTION_PUBLICATION_PENDING' as const, nextDelayMs: 5_000, expectFreshness: true },
  { waitReason: 'PROTECTION_CANCEL_PENDING' as const, nextDelayMs: 500, expectFreshness: true },
  { waitReason: 'PROTECTION_CANCEL_PENDING' as const, nextDelayMs: 5_000, expectFreshness: true },
  { waitReason: 'BROKER_OBSERVATION_PENDING' as const, nextDelayMs: 1_000, expectFreshness: true },
  { waitReason: 'BROKER_OBSERVATION_PENDING' as const, nextDelayMs: 30_000, expectFreshness: false },
  { waitReason: 'JEV_POSITION_HELD' as const, nextDelayMs: 5_000, expectFreshness: false },
])(
  'post-cancel wait $waitReason (nextDelayMs=$nextDelayMs) sends rejected freshness only when actionable',
  async ({ waitReason, nextDelayMs, expectFreshness }) => {
    const completedAt = '2026-08-13T18:00:01.000Z'
    const nextWakeAt = new Date(Date.parse(completedAt) + nextDelayMs).toISOString()
    const projectionMs = 80
    const lastBrokerSnapshotHash = 'e'.repeat(64)
    for (const hasSnapshot of [true, false] as const) {
      let state: ExecutionControllerState = controllerStateFixture(hasSnapshot ? { lastBrokerSnapshotHash } : {})
      const deliveries: Delivery[] = []
      const object = controllerFixture(
        config,
        {
          advance: async () => ({
            completedAt,
            observation:
              waitReason === 'BROKER_OBSERVATION_PENDING'
                ? {
                    result: 'SUCCESS',
                    outcome: 'WAITING',
                    waitReason,
                    observedAt: completedAt,
                  }
                : {
                    result: 'SUCCESS',
                    outcome: 'RECOVERED',
                    recoveryAction: 'WAITING',
                    waitReason,
                    observedAt: completedAt,
                  },
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: 'd'.repeat(64),
              nextDelayMs,
              nextWakeAt,
            },
          }),
        },
        [],
        { currentTimeMillisUnsafe: () => Date.parse(completedAt) + projectionMs },
      )
      const context = mutableControllerContext(
        () => state,
        (next) => (state = next),
        {
          run: async <A>(_name: string, action: () => Promise<A>) => action(),
          genericSend: (delivery: Delivery) => deliveries.push(delivery),
          request: () => ({ id: `post-cancel-${waitReason}`, attemptCompletedSignal: new AbortController().signal }),
          date: { now: async () => Date.parse(completedAt) },
        },
      )
      const tick = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 }
      await object.tick(context, tick)
      await object.tick(context, tick)
      expect(state.nextDueAt).toBe(nextWakeAt)
      expect(deliveries.filter(({ method }) => method === 'tick')).toEqual([
        expect.objectContaining({ delay: nextDelayMs - projectionMs }),
      ])
      expect(deliveries.filter(({ method }) => method !== 'tick')).toEqual(
        expectFreshness && hasSnapshot
          ? [
              expect.objectContaining({
                service: 'BaynBrokerObservations',
                method: 'freshness',
                key: controllerKey,
                parameter: { sourceRevision, rejectedSnapshotHash: lastBrokerSnapshotHash },
                idempotencyKey: `broker-rejected:${sourceRevision}:${lastBrokerSnapshotHash}:1:4`,
              }),
            ]
          : [],
      )
    }
  },
)

test.each([
  { absoluteWake: true, replayed: false, liveAt: '2026-08-13T18:00:05.000Z', delay: 2_000 },
  { absoluteWake: true, replayed: true, liveAt: '2026-08-13T18:00:05.000Z', delay: 2_000 },
  { absoluteWake: true, replayed: true, liveAt: '2026-08-13T18:01:00.000Z', delay: 1 },
  { absoluteWake: false, replayed: false, liveAt: '2026-08-13T18:00:03.000Z', delay: 1_000 },
  { absoluteWake: false, replayed: false, liveAt: '2026-08-13T18:00:03.750Z', delay: 250 },
  { absoluteWake: false, replayed: true, liveAt: '2026-08-13T18:00:03.750Z', delay: 250 },
  { absoluteWake: false, replayed: false, liveAt: '2026-08-13T18:00:05.000Z', delay: 1 },
  { absoluteWake: false, replayed: true, liveAt: '2026-08-13T18:01:00.000Z', delay: 1 },
  { absoluteWake: false, replayed: false, liveAt: '2026-08-13T18:00:02.000Z', delay: 1_000 },
])(
  'successor wait uses its persisted due time after worker replay or a pre-send crash (%j)',
  async ({ absoluteWake, replayed, liveAt, delay }) => {
    let state: ExecutionControllerState = controllerStateFixture()
    const deliveries: Delivery[] = []
    const events: string[] = []
    const result = {
      completedAt: '2026-08-13T18:00:03.000Z',
      outcome: {
        _tag: ExecutionControllerOutcome.Waiting,
        receiptHash: 'd'.repeat(64),
        nextDelayMs: absoluteWake ? 8_000 : 1_000,
        ...(absoluteWake ? { nextWakeAt: '2026-08-13T18:00:07.000Z' } : {}),
      },
    }
    const controller = controllerFixture(
      config,
      {
        advance: async () => {
          events.push('advance')
          return result
        },
      },
      [],
      {
        currentTimeMillisUnsafe: () => {
          events.push('transport-clock')
          return Date.parse(liveAt)
        },
      },
    )
    const context = {
      key: controllerKey,
      get: async () => state,
      set: (_key: string, value: ExecutionControllerState) => {
        state = value
        events.push('set')
      },
      run: async (_name: string, action: () => Promise<unknown>) => (replayed ? result : action()),
      genericSend: (delivery: Delivery) => {
        deliveries.push(delivery)
        events.push('send')
      },
      date: {
        toJSON: async () => {
          events.push('clock')
          return '2026-08-13T18:00:05.000Z'
        },
      },
      request: () => invocationRequest('successor-wait-fixture'),
    } as unknown as TestContext
    await controller.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 1,
      sequence: 4,
      issuedAt: '2026-08-13T18:00:00.000Z',
    })
    expect(state.nextDueAt).toBe(absoluteWake ? '2026-08-13T18:00:07.000Z' : undefined)
    if (!absoluteWake) {
      expect(deliveries).toHaveLength(0)
      expect(events).toEqual(replayed ? ['set', 'transport-clock'] : ['advance', 'set', 'transport-clock'])
      return
    }
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({
      delay,
      idempotencyKey: executionControllerTickIdempotencyKey(1, 5, 0),
      parameter: { epoch: 1, sequence: 5, attempt: 0 },
    })
    expect(events).toEqual(
      replayed ? ['set', 'transport-clock', 'send'] : ['advance', 'set', 'transport-clock', 'send'],
    )
  },
)

describe('native Restate execution controller', () => {
  test('journals time with advance, waits for its durable result, and replays without resampling receipt time', async () => {
    const initial: ExecutionControllerState = controllerStateFixture()
    let state = initial
    const deliveries: Delivery[] = []
    const commands: Array<Parameters<Parameters<typeof makeBaynExecutionController>[1]['advance']>[0]> = []
    const advanced = Promise.withResolvers<void>()
    const durable = Promise.withResolvers<void>()
    let now = Date.parse('2026-08-13T18:00:00.000Z')
    let recorded: unknown
    let replay = false
    let runCount = 0
    const object = controllerFixture(
      config,
      {
        advance: async (command) => {
          commands.push(command)
          advanced.resolve()
          return {
            completedAt: command.issuedAt,
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: 'd'.repeat(64),
              nextDelayMs: 1_000,
              nextWakeAt: '2026-08-13T18:00:01.000Z',
            },
          }
        },
      },
      [],
      { currentTimeMillisUnsafe: () => now },
    )
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async (_name: string, action: () => Promise<unknown>) => {
          runCount += 1
          if (!replay) recorded = JSON.parse(JSON.stringify(await action()))
          await durable.promise
          return recorded
        },
        date: {
          toJSON: async () => {
            throw new Error('A separate durable clock boundary is forbidden')
          },
        },
        request: () => ({ id: 'combined-clock-advance', attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const tick = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 4 }
    const first = object.tick(context, tick)
    await advanced.promise
    expect(state).toEqual(initial)
    expect(deliveries).toHaveLength(0)
    now += 19_000
    durable.resolve()
    await first
    const completed = state
    expect(commands).toHaveLength(1)
    expect(commands[0]?.issuedAt).toBe('2026-08-13T18:00:00.000Z')
    expect(runCount).toBe(1)
    expect(deliveries[0]).toMatchObject({ delay: 1, idempotencyKey: executionControllerTickIdempotencyKey(1, 5, 0) })
    state = initial
    replay = true
    now += 60_000
    await object.tick(context, tick)
    expect(commands).toHaveLength(1)
    expect(state).toEqual(completed)
    expect(deliveries[1]).toEqual(deliveries[0])
  })

  test('uses bounded pause-on-exhaustion policies and a complete command timeout', () => {
    expect(executionControllerInitialTickDelayMs).toBe(0)
    expect(executionControllerRecoveryTickDelayMs).toBe(30_000)
    expect(executionControllerAdvanceRunOptions).toEqual({ maxRetryAttempts: 0 })
    expect(executionControllerAdvanceMaximumAttempts(false)).toBe(3)
    expect(executionControllerAdvanceMaximumAttempts(true)).toBe(7)
    expect(executionControllerTickRetryPolicy).toEqual({
      maxAttempts: 3,
      onMaxAttempts: 'pause',
      initialInterval: 1_000,
      maxInterval: 10_000,
      exponentiationFactor: 2,
    })
    expect(executionControllerCommandRetryPolicy).toMatchObject({ maxAttempts: 3, onMaxAttempts: 'pause' })
    expect(executionControllerHandlerTimeouts(30_000)).toEqual({
      inactivityTimeout: 450_000,
      abortTimeout: 30_000,
    })
    expect(executionControllerDeploymentRotationBoundMs(30_000)).toBe(480_000)
    expect(executionControllerDeploymentCompletionPollIntervalMs).toBe(5_000)
    expect(executionControllerDeploymentCompletionMaximumAttempts(30_000)).toBe(85)
    expect(executionControllerDeploymentHandlerTimeouts(30_000)).toEqual({
      inactivityTimeout: 480_000,
      abortTimeout: 30_000,
    })
  })

  test.each(['', 'sleeve-4'])('serializes activation and successor routing for prefix %j', async (servicePrefix) => {
    let state: ExecutionControllerState | null = null
    const deliveries: Delivery[] = []
    const events: string[] = []
    const calls: Array<{
      readonly command: Parameters<Parameters<typeof makeBaynExecutionController>[1]['advance']>[0]
      readonly signal: AbortSignal
    }> = []
    const attempt = new AbortController()
    const projectedStates: ExecutionControllerState[] = []
    const runtime = {
      advance: async (command: (typeof calls)[number]['command'], signal: AbortSignal) => {
        calls.push({ command, signal })
        events.push('advance-completed')
        return {
          completedAt: '2026-08-13T18:00:01.000Z',
          observation: {
            result: 'SUCCESS' as const,
            observedAt: '2026-08-13T18:00:01.000Z',
            outcome: 'WINDOW_CLOSED' as const,
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Blocked,
            receiptHash: 'd'.repeat(64),
            nextDelayMs: 30_000,
            nextWakeAt: '2026-08-13T18:00:31.000Z',
          },
        }
      },
      log: () => Promise.reject(new Error('telemetry unavailable')),
      projectState: async (_key: string, next: ExecutionControllerState) => {
        projectedStates.push(next)
        events.push(next.active ? 'activation-projected' : 'deactivation-projected')
      },
    } satisfies Pick<ControllerRuntime, 'advance'> & Partial<ControllerRuntime>
    const context = {
      key: controllerKey,
      get: async () => state,
      set: (_key: string, next: ExecutionControllerState) => {
        events.push('state-committed')
        state = next
      },
      genericSend: (delivery: Delivery) => {
        if (delivery.method === 'watch') {
          events.push('inference-watch-scheduled')
          deliveries.push(delivery)
          return
        }
        events.push(
          delivery.delay === executionControllerInitialTickDelayMs ? 'first-pass-scheduled' : 'successor-scheduled',
        )
        deliveries.push(delivery)
      },
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
      request: () => ({ id: 'invocation-1', attemptCompletedSignal: attempt.signal }),
    } as unknown as TestContext
    const object = controllerFixture({ ...config, servicePrefix }, runtime)

    expect(await object.activate(context, activation)).toMatchObject({ active: true, epoch: 1, nextSequence: 4 })
    expect(projectedStates).toHaveLength(1)
    expect(projectedStates[0]).toMatchObject({ active: true, epoch: 1, nextSequence: 4 })
    expect(deliveries).toHaveLength(2)
    expect(deliveries.shift()).toMatchObject({
      service: servicePrefix === '' ? 'BaynEntryInference' : 'sleeve-4-BaynEntryInference',
      method: 'watch',
      parameter: { controllerKey, epoch: 1, sourceRevision, pending: [] },
    })
    expect(events).toEqual([
      'activation-projected',
      'inference-watch-scheduled',
      'state-committed',
      'first-pass-scheduled',
    ])
    expect(deliveries[0]).toMatchObject({
      service: servicePrefix === '' ? 'BaynExecutionController' : 'sleeve-4-BaynExecutionController',
      delay: 0,
      idempotencyKey: executionControllerTickIdempotencyKey(1, 4, 0),
      parameter: { epoch: 1, sequence: 4, attempt: 0 },
    })

    const firstTick = deliveries.shift()
    if (firstTick === undefined) throw new Error('activation did not schedule the first tick')
    await object.tick(context, firstTick.parameter)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      command: {
        controllerKey,
        epoch: 1,
        sequence: 4,
        issuedAt: '2026-08-13T18:00:00.000Z',
        sourceRevision,
      },
      signal: attempt.signal,
    })
    expect(state).toMatchObject({
      active: true,
      epoch: 1,
      nextSequence: 5,
      lastCompletion: {
        sequence: 4,
        outcome: 'Blocked',
      },
      nextDueAt: '2026-08-13T18:00:31.000Z',
    })
    expect((state as ExecutionControllerState | null)?.lastCompletion).not.toHaveProperty('lastPass')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({
      service: servicePrefix === '' ? 'BaynExecutionController' : 'sleeve-4-BaynExecutionController',
      delay: 31_000,
      idempotencyKey: executionControllerTickIdempotencyKey(1, 5, 0),
      parameter: { epoch: 1, sequence: 5, attempt: 0 },
    })
    expect(events.slice(-3)).toEqual(['advance-completed', 'state-committed', 'successor-scheduled'])

    await object.tick(context, firstTick.parameter)
    expect(calls).toHaveLength(1)
    expect(deliveries).toHaveLength(1)

    await object.deactivate(context, {
      schemaVersion: 'bayn.execution-controller-deactivation.v1',
      controllerKey,
      epoch: 1,
      planHash,
      sourceRevision,
    })
    expect(state).toMatchObject({ active: false, epoch: 2 })
    expect(projectedStates).toHaveLength(2)
    expect(projectedStates[1]).toMatchObject({ active: false, epoch: 2, nextSequence: 5 })
    const pending = deliveries.shift()
    if (pending === undefined) throw new Error('completed tick did not schedule its successor')
    await object.tick(context, pending.parameter)
    expect(calls).toHaveLength(1)
    expect(deliveries).toHaveLength(0)
  })

  test('explicit reactivation deduplicates replay but can retry an exhausted revision-bound probe', async () => {
    const state: ExecutionControllerState = controllerStateFixture({
      epoch: activation.epoch,
      initialSequence: activation.firstSequence,
      nextSequence: activation.firstSequence,
    })
    const deliveries: Delivery[] = []
    const normalKey = executionControllerTickIdempotencyKey(state.epoch, state.nextSequence, 0)
    const acceptedKeys = new Set([
      normalKey,
      executionControllerSourceCatchUpTickIdempotencyKey(state.epoch, state.nextSequence, 0, sourceRevision),
    ])
    let invocationId = 'source-catch-up'
    let committed = false
    const context = {
      key: controllerKey,
      get: async () => state,
      set: () => {
        committed = true
      },
      genericSend: (delivery: Delivery) => {
        if (delivery.idempotencyKey === undefined || acceptedKeys.has(delivery.idempotencyKey)) return
        acceptedKeys.add(delivery.idempotencyKey)
        deliveries.push(delivery)
      },
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      request: () => invocationRequest(invocationId),
    } as unknown as TestContext
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('activation must not advance inline')),
    })

    expect(await object.activate(context, activation)).toEqual(state)
    expect(await object.activate(context, activation)).toEqual(state)
    expect(committed).toBe(false)
    expect(deliveries).toEqual([
      expect.objectContaining({
        delay: executionControllerInitialTickDelayMs,
        idempotencyKey: executionControllerRecoveryTickIdempotencyKey(
          state.epoch,
          state.nextSequence,
          0,
          sha256(invocationId),
        ),
        parameter: expect.objectContaining({
          epoch: state.epoch,
          sequence: state.nextSequence,
          attempt: 0,
          sourceCatchUpRevision: sourceRevision,
        }),
      }),
    ])
    expect(deliveries[0]?.idempotencyKey).not.toBe(normalKey)
    invocationId = 'new-explicit-recovery'
    expect(await object.activate(context, activation)).toEqual(state)
    expect(deliveries).toHaveLength(2)
    expect(deliveries[1]?.idempotencyKey).not.toBe(deliveries[0]?.idempotencyKey)
    expect(deliveries[1]?.parameter).toMatchObject({
      epoch: state.epoch,
      sequence: state.nextSequence,
      sourceCatchUpRevision: sourceRevision,
    })
  })

  test('quiesces a source catch-up routed to a different immutable worker', async () => {
    const state: ExecutionControllerState = controllerStateFixture({ epoch: 7, initialSequence: 12, nextSequence: 12 })
    const logged: string[] = []
    let advances = 0
    const context = {
      key: controllerKey,
      get: async () => state,
      set: () => undefined,
      genericSend: () => undefined,
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      request: () => invocationRequest('foreign-catch-up'),
    } as unknown as TestContext
    const object = controllerFixture(config, {
      advance: () => {
        advances += 1
        return Promise.reject(new Error('foreign catch-up must not advance'))
      },
      log: (_level, message) => {
        logged.push(message)
        return Promise.resolve()
      },
    })

    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      sourceCatchUpRevision: 'f'.repeat(40),
    })

    expect(advances).toBe(0)
    expect(logged).toEqual(['Bayn execution controller quiesced a foreign source catch-up'])
  })

  test('fails activation closed before Restate state or scheduling when durable projection fails', async () => {
    let state: ExecutionControllerState | null = null
    let sets = 0
    const deliveries: Delivery[] = []
    const context = {
      key: controllerKey,
      get: async () => state,
      set: (_key: string, next: ExecutionControllerState) => {
        sets += 1
        state = next
      },
      genericSend: (delivery: Delivery) => deliveries.push(delivery),
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      request: () => invocationRequest('activation-projection-failed'),
    } as unknown as TestContext
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('must not advance')),
      projectState: () => Promise.reject(new Error('postgres unavailable')),
    })

    expect(object.activate(context, activation)).rejects.toThrow('postgres unavailable')
    expect(state).toBeNull()
    expect(sets).toBe(0)
    expect(deliveries).toHaveLength(0)
  })

  test('fails closed on conflicting activation without scheduling work', async () => {
    const state: ExecutionControllerState = controllerStateFixture({ initialSequence: 0, nextSequence: 0 })
    const deliveries: Delivery[] = []
    const context = {
      key: controllerKey,
      get: async () => state,
      set: () => undefined,
      genericSend: (delivery: Delivery) => deliveries.push(delivery),
      request: () => invocationRequest('invocation-2'),
    } as unknown as TestContext
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('must not advance')),
    })

    let activationFailure: unknown
    try {
      await object.activate(context, { ...activation, firstSequence: 1 })
    } catch (cause) {
      activationFailure = cause
    }
    expect(activationFailure).toBeInstanceOf(Error)
    expect((activationFailure as Error).message).toBe(
      'execution controller activation conflicts with durable controller state',
    )
    expect(deliveries).toHaveLength(0)
  })

  test('deactivates only the exact durable owner binding', async () => {
    const previousBinding = { planHash: 'd'.repeat(64), sourceRevision: 'e'.repeat(40) }
    let state: ExecutionControllerState = {
      schemaVersion: 1,
      active: true,
      epoch: 6,
      ...previousBinding,
      initialSequence: 3,
      nextSequence: 9,
    }
    let projections = 0
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ id: 'deactivate-previous', attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('must not advance')),
      projectState: () => {
        projections += 1
        return Promise.resolve()
      },
    })

    await object.deactivate(context, {
      schemaVersion: 'bayn.execution-controller-deactivation.v1',
      controllerKey,
      epoch: 6,
      ...previousBinding,
    })
    expect(state).toMatchObject({ active: false, epoch: 7, ...previousBinding })
    expect(projections).toBe(1)

    expect(
      object.deactivate(context, {
        schemaVersion: 'bayn.execution-controller-deactivation.v1',
        controllerKey,
        epoch: 7,
        planHash: 'f'.repeat(64),
        sourceRevision: previousBinding.sourceRevision,
      }),
    ).rejects.toThrow('execution controller deactivation conflicts with durable controller state')
    expect(projections).toBe(1)
  })

  test('rejects sequence exhaustion before the durable advance step', async () => {
    const state: ExecutionControllerState = controllerStateFixture({
      epoch: 3,
      initialSequence: Number.MAX_SAFE_INTEGER,
      nextSequence: Number.MAX_SAFE_INTEGER,
    })
    let advances = 0
    const deliveries: Delivery[] = []
    const context = {
      key: controllerKey,
      get: async () => state,
      set: () => undefined,
      genericSend: (delivery: Delivery) => deliveries.push(delivery),
      date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
      request: () => invocationRequest('invocation-exhausted'),
    } as unknown as TestContext
    const object = controllerFixture(config, {
      advance: () => {
        advances += 1
        return Promise.reject(new Error('must not advance'))
      },
    })

    let failure: unknown
    try {
      await object.tick(context, {
        schemaVersion: 'bayn.execution-controller-tick.v1',
        epoch: state.epoch,
        sequence: Number.MAX_SAFE_INTEGER,
      })
    } catch (cause) {
      failure = cause
    }

    expect(failure).toBeInstanceOf(Error)
    expect(failure).toBeInstanceOf(TerminalError)
    expect((failure as TerminalError).code).toBe(400)
    expect((failure as Error).message).toBe('execution controller sequence is exhausted before advance')
    expect(advances).toBe(0)
    expect(deliveries).toHaveLength(0)
  })

  test.each([
    ['plan', { planHash: 'd'.repeat(64) }],
    ['plan and source', { planHash: 'd'.repeat(64), sourceRevision: 'e'.repeat(40) }],
  ] as const)('quiesces a delayed tick with foreign %s before advancing or scheduling', async (_binding, previous) => {
    const state = controllerStateFixture({ ...previous, epoch: 3, initialSequence: 8, nextSequence: 8 })
    const deliveries: Delivery[] = []
    const context = mutableControllerContext(
      () => state,
      () => {
        throw new Error('foreign worker must not change durable state')
      },
      { genericSend: (delivery) => deliveries.push(delivery), request: () => invocationRequest('foreign-binding') },
    )
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('foreign worker must not advance')),
    })
    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence,
    })
    expect(deliveries).toHaveLength(0)
  })

  test('authenticates deployment activation and derives activation counters from durable state', async () => {
    const token = Buffer.alloc(32, 7).toString('base64url')
    const state: ExecutionControllerState = controllerStateFixture({
      active: false,
      epoch: 7,
      initialSequence: 11,
      nextSequence: 17,
    })
    const completedState: ExecutionControllerState = {
      ...state,
      active: true,
      nextSequence: 19,
      lastCompletion: {
        sequence: 18,
        outcome: ExecutionControllerOutcome.Blocked,
        receiptHash: 'f'.repeat(64),
        completedAt: '2026-08-13T18:00:01.000Z',
      },
      nextDueAt: '2026-08-13T18:00:31.000Z',
    }
    let forwarded: unknown
    let genericCalls = 0
    const controller = makeBaynExecutionController(config, {
      advance: () => Promise.reject(new Error('must not advance')),
    })
    const start = handlers(controller).activateDeployment
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'deployment-authorized',
        headers: new Map([['authorization', `Bearer ${token}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      objectClient: () => ({
        prepareActivation: async () => state,
        status: async () => state,
        activate: async (request: unknown) => {
          forwarded = request
          return completedState
        },
      }),
      sleep: () => Promise.reject(new Error('completed activation must not poll')),
      genericCall: (command: { service: string; method: string; key: string; parameter: unknown }) => {
        genericCalls += 1
        expect(command).toMatchObject({
          service: 'BaynBrokerObservations',
          method: 'activate',
          key: controllerKey,
          parameter: { sourceRevision },
        })
        return Promise.resolve({
          sourceRevision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: 'a'.repeat(64),
        })
      },
    } as unknown as ObjectSharedContext

    await start(context, {
      schemaVersion: 'bayn.execution-deployment-activation.v2',
      controllerKey,
      planHash,
      sourceRevision,
    })

    expect(forwarded).toEqual({
      schemaVersion: 'bayn.execution-controller-activation.v1',
      controllerKey,
      epoch: 7,
      firstSequence: 17,
      planHash,
      sourceRevision,
    })
    expect(genericCalls).toBe(1)
  })

  test('does not activate execution while the broker poll has no published cut and waiting is interrupted', async () => {
    const token = Buffer.alloc(32, 7).toString('base64url')
    const controller = makeBaynExecutionController(config, {
      advance: () => Promise.reject(new Error('must not advance')),
    })
    let activations = 0
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'deployment-missing-observation',
        headers: new Map([['authorization', `Bearer ${token}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      objectClient: () => ({
        prepareActivation: async () => null,
        status: async () => null,
        activate: async () => {
          activations += 1
        },
      }),
      genericCall: async () => ({
        sourceRevision,
        epoch: 1,
        sequence: 1,
        captureScheduled: false,
        nextCaptureNotBeforeMs: 0,
      }),
      sleep: async () => {
        throw new Error('readiness wait interrupted')
      },
    } as unknown as ObjectSharedContext
    const failure = await handlers(controller)
      .activateDeployment(context, {
        schemaVersion: 'bayn.execution-deployment-activation.v2',
        controllerKey,
        planHash,
        sourceRevision,
      })
      .catch((cause: unknown) => cause)
    expect(String(failure)).toContain('readiness wait interrupted')
    expect(activations).toBe(0)
  })

  test.each([false, true])(
    'reactivation wakes a deferred controller on the same source revision with held deadline %s',
    async (held) => {
      let state: ExecutionControllerState = controllerStateFixture({
        nextSequence: 10,
        ...(held ? { nextDueAt: '2026-08-13T18:00:30.000Z', marketEligibleAt: '2026-08-13T18:00:30.000Z' } : {}),
        lastCompletion: {
          sequence: 9,
          outcome: ExecutionControllerOutcome.Blocked,
          receiptHash: 'f'.repeat(64),
          completedAt: '2026-08-12T18:00:00.000Z',
        },
      })
      const deferred: Delivery = {
        delay: 8 * 60 * 60 * 1_000,
        idempotencyKey: executionControllerTickIdempotencyKey(1, 10, 0),
        parameter: { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 10, attempt: 0 },
      }
      const deliveries = [deferred]
      const calls: number[] = []
      const object = controllerFixture(config, {
        advance: async (command) => {
          calls.push(command.sequence)
          return {
            completedAt: '2026-08-13T18:00:01.000Z',
            ...(held
              ? {
                  observation: {
                    result: 'FAILURE' as const,
                    observedAt: '2026-08-13T18:00:01.000Z',
                    operation: 'read-authority-slot' as const,
                    failure: 'context' as const,
                    message: 'Authority remains held after a control wake',
                  },
                }
              : {}),
            outcome: {
              _tag: ExecutionControllerOutcome.Blocked,
              receiptHash: 'e'.repeat(64),
              nextDelayMs: 30_000,
              nextWakeAt: '2026-08-13T18:00:31.000Z',
            },
          }
        },
      })
      const controllerContext = mutableControllerContext(
        () => state,
        (next) => (state = next),
        {
          genericSend: (delivery: Delivery) => deliveries.push(delivery),
          run: async <A>(_name: string, action: () => Promise<A>) => action(),
          date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
          request: () => ({ id: 'fresh-recovery-controller', attemptCompletedSignal: new AbortController().signal }),
        },
      )
      const context = {
        key: controllerKey,
        request: () => ({
          id: 'fresh-recovery-deployment',
          headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]),
          attemptCompletedSignal: new AbortController().signal,
        }),
        objectClient: () => ({
          prepareActivation: async () => state,
          status: async () => state,
          activate: (request: unknown) => object.activate(controllerContext, request),
        }),
        genericCall: async () => ({
          sourceRevision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: 'a'.repeat(64),
        }),
        sleep: async () => {
          const index = deliveries.findIndex((delivery) => delivery !== deferred)
          if (index === -1) throw new Error('reactivation did not wake the deferred controller')
          const delivery = deliveries.splice(index, 1)[0]
          if (delivery === undefined) throw new Error('missing recovery delivery')
          await object.tick(controllerContext, delivery.parameter)
        },
      } as unknown as ObjectSharedContext

      expect(
        await object.activateDeployment(context, {
          schemaVersion: 'bayn.execution-deployment-activation.v2',
          controllerKey,
          planHash,
          sourceRevision,
        }),
      ).toMatchObject({
        active: true,
        epoch: 1,
        initialSequence: 4,
        sourceRevision,
        nextSequence: 11,
        lastCompletion: { sequence: 10 },
      })
      expect(calls).toEqual([10])
      expect(deliveries).toHaveLength(2)
      expect(deliveries[1]).toMatchObject({ delay: held ? 30_000 : 31_000, parameter: { epoch: 1, sequence: 11 } })

      await object.tick(controllerContext, deferred.parameter)
      expect(calls).toEqual([10])
      expect(deliveries).toHaveLength(2)
    },
  )

  test('rotates a same-plan source revision and ignores the predecessor tick', async () => {
    const token = Buffer.alloc(32, 7).toString('base64url')
    const previousBinding = { planHash, sourceRevision: 'e'.repeat(40) }
    const rotationConfig = config
    let state: ExecutionControllerState = {
      schemaVersion: 1,
      active: true,
      epoch: 4,
      ...previousBinding,
      initialSequence: 7,
      nextSequence: 12,
      lastCompletion: {
        sequence: 11,
        outcome: ExecutionControllerOutcome.Waiting,
        receiptHash: 'e'.repeat(64),
        completedAt: '2026-08-13T17:59:30.000Z',
      },
    }
    const events: string[] = []
    const deliveries: Delivery[] = []
    const calls: Array<Parameters<Parameters<typeof makeBaynExecutionController>[1]['advance']>[0]> = []
    const projectedStates: ExecutionControllerState[] = []
    let genericCalls = 0
    let sleeps = 0
    const attempt = new AbortController()
    const controller = makeBaynExecutionController(rotationConfig, {
      advance: async (command) => {
        calls.push(command)
        events.push('advance-completed')
        return {
          completedAt: '2026-08-13T18:00:01.000Z',
          outcome: {
            _tag: ExecutionControllerOutcome.Blocked,
            receiptHash: 'f'.repeat(64),
            nextDelayMs: 30_000,
            nextWakeAt: '2026-08-13T18:00:31.000Z',
          },
        }
      },
      projectState: async (_key, next) => {
        projectedStates.push(next)
        events.push(next.active ? 'activation-projected' : 'deactivation-projected')
      },
    })
    const object = handlers(controller)
    const controllerContext = {
      key: controllerKey,
      get: async () => state,
      set: (_key: string, next: ExecutionControllerState) => {
        state = next
        events.push('state-committed')
      },
      genericSend: (delivery: Delivery) => {
        if (delivery.method === 'watch') {
          events.push('inference-watch-scheduled')
          deliveries.push(delivery)
          return
        }
        deliveries.push(delivery)
        events.push(
          delivery.delay === executionControllerInitialTickDelayMs ? 'first-pass-scheduled' : 'successor-scheduled',
        )
      },
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
      request: () => ({ id: 'rotation-controller', attemptCompletedSignal: attempt.signal }),
    } as unknown as TestContext
    const start = handlers(controller).activateDeployment
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'deployment-native-rotation',
        headers: new Map([['authorization', `Bearer ${token}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      objectClient: () => ({
        prepareActivation: async () => state,
        status: async () => state,
        rotate: (request: unknown) => object.rotate(controllerContext, request),
        activate: (request: unknown) => object.activate(controllerContext, request),
      }),
      sleep: async () => {
        sleeps += 1
        expect(deliveries.shift()).toMatchObject({
          method: 'watch',
          parameter: { controllerKey, epoch: 5, sourceRevision, pending: [] },
        })
        const firstTick = deliveries.shift()
        if (firstTick === undefined) throw new Error('rotation did not schedule the new binding first pass')
        await object.tick(controllerContext, firstTick.parameter)
      },
      genericCall: (command: { service: string; method: string; key: string; parameter: unknown }) => {
        genericCalls += 1
        expect(command).toMatchObject({
          service: 'BaynBrokerObservations',
          method: 'activate',
          key: controllerKey,
          parameter: { sourceRevision },
        })
        return Promise.resolve({
          sourceRevision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: 'a'.repeat(64),
        })
      },
    } as unknown as ObjectSharedContext
    const request = {
      schemaVersion: 'bayn.execution-deployment-activation.v2' as const,
      controllerKey,
      planHash,
      sourceRevision,
    }

    expect(await start(context, request)).toMatchObject({
      active: true,
      epoch: 5,
      planHash,
      sourceRevision,
      lastCompletion: { sequence: 12, outcome: ExecutionControllerOutcome.Blocked },
      nextSequence: 13,
    })
    expect(projectedStates).toHaveLength(1)
    expect(projectedStates[0]).toMatchObject({ active: true, epoch: 5, planHash, sourceRevision, nextSequence: 12 })
    expect(events).toEqual([
      'activation-projected',
      'inference-watch-scheduled',
      'state-committed',
      'first-pass-scheduled',
      'advance-completed',
      'state-committed',
      'successor-scheduled',
    ])
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({
      delay: 31_000,
      idempotencyKey: executionControllerTickIdempotencyKey(5, 13, 0),
      parameter: { epoch: 5, sequence: 13, attempt: 0 },
    })
    expect(sleeps).toBe(1)
    expect(genericCalls).toBe(1)

    await object.tick(controllerContext, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 4,
      sequence: 12,
      attempt: 0,
    })
    expect(calls).toHaveLength(1)
    expect(deliveries).toHaveLength(1)
    expect(calls).toEqual(
      [12].map((sequence) => ({
        controllerKey,
        epoch: 5,
        sequence,
        issuedAt: '2026-08-13T18:00:00.000Z',
        sourceRevision,
      })),
    )
    expect(state).toMatchObject({
      active: true,
      epoch: 5,
      nextSequence: 13,
      lastCompletion: { sequence: 12, outcome: 'Blocked' },
      nextDueAt: '2026-08-13T18:00:31.000Z',
    })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({
      delay: 31_000,
      idempotencyKey: executionControllerTickIdempotencyKey(5, 13, 0),
      parameter: { epoch: 5, sequence: 13, attempt: 0 },
    })
    expect(events.at(-1)).toBe('successor-scheduled')
  })

  test('a pinned stale coordinator cannot deactivate the latest durable owner', async () => {
    const oldSourceRevision = 'e'.repeat(40)
    let reads = 0
    let deactivations = 0
    let brokerCalls = 0
    const runtime = {
      advance: () => Promise.reject(new Error('must not advance')),
    } satisfies Pick<ControllerRuntime, 'advance'> & Partial<ControllerRuntime>
    const latest = controllerFixture(config, runtime)
    const pinned = controllerFixture({ ...config, sourceRevision: oldSourceRevision }, runtime)
    const latestContext = {
      key: controllerKey,
      get: async () => {
        reads += 1
        return null
      },
    } as unknown as ObjectSharedContext
    const pinnedContext = {
      key: controllerKey,
      request: () => ({ headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]) }),
      objectClient: () => ({
        prepareActivation: (candidate: unknown) => latest.prepareActivation(latestContext, candidate),
        deactivate: () => {
          deactivations += 1
          throw new Error('must not stop latest owner')
        },
      }),
      genericCall: () => {
        brokerCalls += 1
        throw new Error('must not rotate broker owner')
      },
    } as unknown as ObjectSharedContext
    const failure = await pinned
      .activateDeployment(pinnedContext, {
        schemaVersion: 'bayn.execution-deployment-activation.v2',
        controllerKey,
        planHash,
        sourceRevision: oldSourceRevision,
      })
      .catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(TerminalError)
    if (!(failure instanceof Error)) throw new Error('Expected a stale coordinator rejection')
    expect(failure.message).toBe('execution controller deployment activation does not match this immutable deployment')
    expect(reads).toBe(0)
    expect(deactivations).toBe(0)
    expect(brokerCalls).toBe(0)
  })

  test('rejects retired activation requests before accessing the native owner', async () => {
    let calls = 0
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('must not advance')),
    })
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'retired-deployment',
        headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      objectClient: () => {
        calls += 1
        throw new Error('must not access owner')
      },
    } as unknown as ObjectSharedContext
    for (const candidate of [
      { schemaVersion: 'bayn.execution-deployment-activation.v1', controllerKey, planHash, sourceRevision },
      {
        schemaVersion: 'bayn.execution-deployment-activation.v2',
        controllerKey,
        planHash,
        sourceRevision,
        previousBinding: { planHash, sourceRevision },
      },
    ]) {
      const failure = await object.activateDeployment(context, candidate).catch((cause: unknown) => cause)
      expect(failure).toBeInstanceOf(TerminalError)
      if (!(failure instanceof Error)) throw new Error('Expected a retired activation rejection')
      expect(failure.message).toBe('execution controller deployment activation failed validation')
    }
    expect(calls).toBe(0)
  })

  test.each(['authority mismatch', 'authority read unavailable', 'authority preflight timed out'])(
    'keeps the predecessor and broker owner untouched when successor preflight fails: %s',
    async (message) => {
      const failure = new Error(message)
      const signal = new AbortController().signal
      let reads = 0
      let deactivations = 0
      let brokerCalls = 0
      let preflights = 0
      const object = controllerFixture(config, {
        prepareActivation: async (received) => {
          expect(received).toBe(signal)
          preflights += 1
          throw failure
        },
        advance: async () => {
          throw new Error('must not advance')
        },
        projectState: async () => {
          throw new Error('must not project')
        },
      })
      const target = {
        key: controllerKey,
        get: async () => {
          reads += 1
          throw new Error('must not read predecessor')
        },
        run: async (_name: string, action: () => Promise<unknown>, options: unknown) => {
          expect(options).toEqual({ maxRetryAttempts: 0 })
          return action()
        },
        request: () => ({ attemptCompletedSignal: signal }),
      } as unknown as ObjectSharedContext
      const coordinator = {
        key: controllerKey,
        request: () => ({
          headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]),
        }),
        objectClient: () => ({
          prepareActivation: (candidate: unknown) => object.prepareActivation(target, candidate),
          deactivate: () => {
            deactivations += 1
            throw new Error('must not deactivate')
          },
        }),
        genericCall: () => {
          brokerCalls += 1
          throw new Error('must not rotate broker owner')
        },
      } as unknown as ObjectSharedContext
      const rejected = await object
        .activateDeployment(coordinator, {
          schemaVersion: 'bayn.execution-deployment-activation.v2',
          controllerKey,
          planHash,
          sourceRevision,
        })
        .catch((cause: unknown) => cause)
      expect(rejected).toBe(failure)
      expect({ preflights, reads, deactivations, brokerCalls }).toEqual({
        preflights: 1,
        reads: 0,
        deactivations: 0,
        brokerCalls: 0,
      })
    },
  )

  test('successful successor preflight precedes reading the predecessor', async () => {
    const events: string[] = []
    const object = controllerFixture(config, {
      prepareActivation: async () => {
        events.push('preflight')
      },
      advance: async () => {
        throw new Error('must not advance')
      },
      projectState: async () => {
        throw new Error('must not project')
      },
    })
    const context = {
      key: controllerKey,
      get: async () => {
        events.push('read predecessor')
        return null
      },
      run: async (_name: string, action: () => Promise<unknown>) => action(),
      request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    } as unknown as ObjectSharedContext
    expect(
      await object.prepareActivation(context, {
        schemaVersion: 'bayn.execution-deployment-activation.v2',
        controllerKey,
        planHash,
        sourceRevision,
      }),
    ).toBeNull()
    expect(events).toEqual(['preflight', 'read predecessor'])
  })

  test('activates null native state without calling any legacy service', async () => {
    const token = Buffer.alloc(32, 7).toString('base64url')
    const events: string[] = []
    let genericCalls = 0
    let forwarded: unknown
    let statusReads = 0
    const successorState: ExecutionControllerState = controllerStateFixture({
      initialSequence: 0,
      nextSequence: 2,
      lastCompletion: {
        sequence: 1,
        outcome: ExecutionControllerOutcome.Blocked,
        receiptHash: 'e'.repeat(64),
        completedAt: '2026-08-13T18:00:31.000Z',
      },
      nextDueAt: '2026-08-13T18:01:01.000Z',
    })
    const controller = makeBaynExecutionController(config, {
      advance: () => Promise.reject(new Error('must not advance')),
    })
    const start = handlers(controller).activateDeployment
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'deployment-null-native-state',
        headers: new Map([['authorization', `Bearer ${token}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      genericCall: (command: { service: string; method: string; key: string; parameter: unknown }) => {
        genericCalls += 1
        expect(command).toMatchObject({
          service: 'BaynBrokerObservations',
          method: 'activate',
          key: controllerKey,
          parameter: { sourceRevision },
        })
        return Promise.resolve({
          sourceRevision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: 'a'.repeat(64),
        })
      },
      objectClient: () => ({
        prepareActivation: async () => {
          events.push('native-prepare')
          statusReads += 1
          return null
        },
        status: async () => {
          events.push('native-status')
          statusReads += 1
          return successorState
        },
        activate: async (request: unknown) => {
          events.push('native-activate')
          forwarded = request
          return {
            schemaVersion: 1,
            active: true,
            epoch: 1,
            planHash,
            sourceRevision,
            initialSequence: 0,
            nextSequence: 1,
            lastCompletion: {
              sequence: 0,
              outcome: ExecutionControllerOutcome.Blocked,
              receiptHash: 'd'.repeat(64),
              completedAt: '2026-08-13T18:00:01.000Z',
            },
            nextDueAt: '2026-08-13T18:00:31.000Z',
          }
        },
      }),
      sleep: async () => {
        events.push('native-sleep')
      },
    } as unknown as ObjectSharedContext

    await start(context, {
      schemaVersion: 'bayn.execution-deployment-activation.v2',
      controllerKey,
      planHash,
      sourceRevision,
    })

    expect(events).toEqual(['native-prepare', 'native-activate'])
    expect(forwarded).toMatchObject({ epoch: 1, firstSequence: 0, planHash, sourceRevision })
    expect(genericCalls).toBe(1)
  })

  test.each(['pending', 'wrong-epoch', 'superseded'] as const)(
    'enforces durable successor evidence for the prepared epoch (%s)',
    async (scenario) => {
      const token = Buffer.alloc(32, 7).toString('base64url')
      const pending: ExecutionControllerState = controllerStateFixture({ initialSequence: 0, nextSequence: 0 })
      const replacement: ExecutionControllerState = {
        ...pending,
        epoch: pending.epoch + 1,
        nextSequence: 1,
        lastCompletion: {
          sequence: 0,
          outcome: ExecutionControllerOutcome.Blocked,
          receiptHash: 'd'.repeat(64),
          completedAt: '2026-08-13T18:00:01.000Z',
        },
      }
      const controller = makeBaynExecutionController(config, {
        advance: () => Promise.reject(new Error('must not advance')),
      })
      const start = handlers(controller).activateDeployment
      let sleeps = 0
      let statusReads = 0
      const context = {
        key: controllerKey,
        request: () => ({
          id: 'deployment-first-pass-timeout',
          headers: new Map([['authorization', `Bearer ${token}`]]),
          attemptCompletedSignal: new AbortController().signal,
        }),
        genericCall: async () => ({
          sourceRevision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: 'a'.repeat(64),
        }),
        objectClient: () => ({
          prepareActivation: async () => {
            statusReads += 1
            return pending
          },
          status: async () => {
            statusReads += 1
            return scenario === 'superseded' ? replacement : pending
          },
          activate: async () => (scenario === 'wrong-epoch' ? replacement : pending),
        }),
        sleep: async () => {
          sleeps += 1
        },
      } as unknown as ObjectSharedContext

      let failure: unknown
      try {
        await start(context, {
          schemaVersion: 'bayn.execution-deployment-activation.v2',
          controllerKey,
          planHash,
          sourceRevision,
        })
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeInstanceOf(Error)
      if (scenario !== 'pending') {
        expect((failure as Error).message).toContain('superseded')
        expect(sleeps).toBe(scenario === 'wrong-epoch' ? 0 : 1)
        return
      }
      expect((failure as Error).message).toBe(
        'execution controller deployment activation did not observe a completed durable successor pass',
      )
      expect(sleeps).toBe(executionControllerDeploymentCompletionMaximumAttempts(config.operationTimeoutMs) - 1)
      expect(statusReads).toBe(executionControllerDeploymentCompletionMaximumAttempts(config.operationTimeoutMs))
      expect(executionDeploymentProgress(pending, activation)._tag).toBe('AwaitingPass')
    },
  )

  test('rejects unauthenticated deployment activation and caller-selected activation counters', async () => {
    let objectCalls = 0
    const controller = makeBaynExecutionController(config, {
      advance: () => Promise.reject(new Error('must not advance')),
    })
    const start = handlers(controller).activateDeployment
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'deployment-rejected',
        headers: new Map<string, string>(),
        attemptCompletedSignal: new AbortController().signal,
      }),
      objectClient: () => {
        objectCalls += 1
        return {
          status: () => Promise.resolve(null),
          activate: () => Promise.reject(new Error('must not activate')),
        }
      },
    } as unknown as ObjectSharedContext
    const deployment = {
      schemaVersion: 'bayn.execution-deployment-activation.v2',
      controllerKey,
      planHash,
      sourceRevision,
    }

    expect(start(context, deployment)).rejects.toThrow(
      'execution controller deployment activation authorization failed',
    )
    expect(start(context, { ...deployment, epoch: 19, firstSequence: 41 })).rejects.toThrow(
      'execution controller deployment activation failed validation',
    )
    expect(objectCalls).toBe(0)
  })

  test.each([
    ['wrong plan', controllerKey, 'f'.repeat(64)],
    ['wrong object key', 'd'.repeat(64), planHash],
  ])(
    'rejects an authenticated deployment with the %s before touching either owner',
    async (name, key, requestedPlan) => {
      const token = Buffer.alloc(32, 7).toString('base64url')
      let ownerCalls = 0
      const object = controllerFixture(config, {
        advance: () => Promise.reject(new Error('must not advance')),
      })
      const touchOwner = () => {
        ownerCalls += 1
      }
      const context = {
        key,
        request: () => ({
          ...invocationRequest(name),
          headers: new Map([['authorization', `Bearer ${token}`]]),
        }),
        objectClient: touchOwner,
        genericCall: touchOwner,
      } as unknown as ObjectSharedContext

      expect(
        object.activateDeployment(context, {
          schemaVersion: 'bayn.execution-deployment-activation.v2',
          controllerKey,
          planHash: requestedPlan,
          sourceRevision,
        }),
      ).rejects.toThrow('execution controller deployment activation does not match this immutable deployment')
      expect(ownerCalls).toBe(0)
    },
  )

  test('retries the same command identity durably and starts a diagnosed recovery window after exhaustion', async () => {
    const state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      initialSequence: 12,
      nextSequence: 12,
      lastCompletion: {
        sequence: 11,
        outcome: ExecutionControllerOutcome.Blocked,
        receiptHash: 'e'.repeat(64),
        completedAt: '2026-08-13T17:59:30.000Z',
      },
    })
    const commands: Array<Parameters<Parameters<typeof makeBaynExecutionController>[1]['advance']>[0]> = []
    const deliveries: Delivery[] = []
    const loggedLevels: string[] = []
    const loggedAnnotations: Array<Readonly<Record<string, string | number | boolean>>> = []
    const failure = new TransientExecutionFailure({
      operation: 'advance',
      message: 'execution advance did not complete within its bounded interpreter',
      cause: new CycleRunnerError({
        operation: 'read-authority-slot',
        failure: 'database',
        message: 'cycle runner could not read the authority slot',
        cause: new Error('database-secret-must-not-be-logged'),
      }),
    })
    let invocation = 0
    const context = {
      key: controllerKey,
      get: async () => state,
      set: () => undefined,
      genericSend: (delivery: Delivery) => deliveries.push(delivery),
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      date: { toJSON: async () => `2026-08-13T18:00:0${invocation}.000Z` },
      request: () => ({
        id: `invocation-${invocation++}`,
        attemptCompletedSignal: new AbortController().signal,
      }),
    } as unknown as TestContext
    const object = controllerFixture(
      {
        ...config,
      },
      {
        advance: (command) => {
          commands.push(command)
          return Promise.reject(failure)
        },
        log: (level, _message, annotations) => {
          loggedLevels.push(level)
          loggedAnnotations.push(annotations)
          return Promise.reject(new Error('telemetry unavailable'))
        },
      },
    )
    let tick: unknown = {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 0,
    }

    const maximumAttempts = executionControllerAdvanceMaximumAttempts(false)
    for (let attempt = 0; attempt < maximumAttempts - 1; attempt += 1) {
      await object.tick(context, tick)
      const retry = deliveries.shift()
      if (retry === undefined) throw new Error('transient failure did not schedule its durable retry')
      expect(retry).toMatchObject({
        parameter: {
          epoch: 7,
          sequence: 12,
          attempt: attempt + 1,
          issuedAt: '2026-08-13T18:00:00.000Z',
        },
      })
      tick = retry.parameter
    }

    await object.tick(context, tick)
    const recovery = deliveries.shift()
    if (recovery === undefined) throw new Error('retry exhaustion did not schedule a recovery window')
    expect(recovery.delay).toBe(executionControllerRecoveryTickDelayMs)
    const recoveryTick = recovery.parameter as { readonly retryWindowHash: string }
    expect(recovery.parameter).toMatchObject({
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 0,
      issuedAt: '2026-08-13T18:00:00.000Z',
      recoveryWindow: 1,
    })
    expect(recoveryTick.retryWindowHash).toMatch(/^[0-9a-f]{64}$/)
    expect(recovery.idempotencyKey).toBe(
      executionControllerRecoveryTickIdempotencyKey(7, 12, 0, recoveryTick.retryWindowHash),
    )
    expect(commands).toHaveLength(maximumAttempts)
    expect(new Set(commands.map(({ issuedAt }) => issuedAt))).toEqual(new Set(['2026-08-13T18:00:00.000Z']))
    expect(deliveries).toHaveLength(0)
    expect(loggedLevels).toEqual(['warning', 'warning', 'error', 'warning'])
    expect(loggedAnnotations[2]).toMatchObject({
      failureCauseCategory: 'database',
      failureCauseOperation: 'read-authority-slot',
      failureCauseTag: 'CycleRunnerError',
      failureMessage: 'execution advance did not complete within its bounded interpreter',
      failureOperation: 'advance',
      failureTag: 'TransientExecutionFailure',
    })
    expect(loggedAnnotations[2]?.['failureFingerprint']).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(loggedAnnotations)).not.toContain('database-secret-must-not-be-logged')
  })

  test.each([
    {
      failure: new TransientExecutionFailure({
        operation: 'advance',
        message: 'execution advance did not complete within its bounded interpreter',
        cause: new CycleRunnerError({
          operation: 'read-authority-slot',
          failure: 'database',
          message: 'cycle runner could not read the authority slot',
          cause: new Error('database-secret-must-not-be-logged'),
        }),
      }),
      expected: {
        failureTag: 'TransientExecutionFailure',
        failureOperation: 'advance',
        failureCauseTag: 'CycleRunnerError',
        failureCauseOperation: 'read-authority-slot',
        failureCauseCategory: 'database',
      },
    },
    {
      failure: new OperationalError({
        component: 'strategy',
        operation: 'capital-activation',
        message: 'research capital pre-activation reconciliation was not exact',
        retryable: false,
        cause: { _tag: 'CapitalActivationPreparationRejected' },
      }),
      expected: {
        failureTag: 'OperationalError',
        failureOperation: 'capital-activation',
        failureCauseTag: 'CapitalActivationPreparationRejected',
        failureCauseCategory: 'pre-activation-reconciliation-not-exact',
      },
    },
    ...(
      [
        [
          'capital activation request strategy protocol does not match the current strategy',
          'strategy-protocol-mismatch',
        ],
        ['source-controlled capital risk policy is invalid', 'risk-policy-invalid'],
        ['source-controlled capital risk policy hashing failed', 'risk-policy-hashing-failed'],
        ['research capital request uses the image build contract risk policy', 'build-contract-risk-policy'],
        ['research capital authority does not match this mandate', 'authority-mandate-mismatch'],
        ['research capital current OBSERVE generation validation failed', 'observe-generation-validation-failed'],
        ['research capital current OBSERVE generation changed during validation', 'observe-generation-changed'],
        ['research capital source authority rearm failed', 'source-authority-rearm-failed'],
        ['research capital source authority rearm did not return clear OBSERVE', 'source-authority-not-clear-observe'],
        ['database-secret-must-not-be-logged', 'unclassified-capital-activation'],
        [
          'research capital authority does not match this mandate: database-secret-must-not-be-logged',
          'unclassified-capital-activation',
        ],
      ] as const
    ).map(([message, category]) => ({
      failure: Object.assign(new Error('native execution runtime preparation failed'), {
        _tag: 'NativeExecutionRuntimeError',
        operation: 'initialize',
        cause: new OperationalError({
          component: 'strategy',
          operation: 'capital-activation',
          message,
          retryable: false,
          cause: new Error('database-secret-must-not-be-logged'),
        }),
      }),
      expected: {
        failureTag: 'NativeExecutionRuntimeError',
        failureOperation: 'initialize',
        failureCauseTag: 'OperationalError',
        failureCauseOperation: 'capital-activation',
        failureCauseCategory: category,
      },
    })),
    {
      failure: new Error('database-secret-must-not-be-logged'),
      expected: { failureTag: 'Error', failureOperation: 'unclassified' },
    },
    {
      failure: new TerminalError('database-secret-must-not-be-logged', { errorCode: 409 }),
      expected: { failureTag: 'TerminalError', failureOperation: 'unclassified' },
    },
  ])(
    'retains $expected.failureTag diagnostics and first receipt time across the durable run boundary and replay',
    async ({ failure, expected }) => {
      const state: ExecutionControllerState = controllerStateFixture({
        epoch: 7,
        initialSequence: 12,
        nextSequence: 12,
      })
      const deliveries: Delivery[] = []
      const logged: Array<Readonly<Record<string, string | number | boolean>>> = []
      let advances = 0
      let now = Date.parse('2026-08-13T18:00:00.000Z')
      let recorded: { message: string; code: number; metadata: Record<string, string> } | undefined
      const context = {
        key: controllerKey,
        get: async () => state,
        set: () => undefined,
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>): Promise<A> => {
          if (recorded === undefined) {
            try {
              return await action()
            } catch (cause) {
              // Restate retains message, code and string metadata, not the original error's prototype or fields.
              recorded = JSON.parse(
                JSON.stringify(
                  cause instanceof TerminalError
                    ? { message: cause.message, code: cause.code, metadata: cause.metadata ?? {} }
                    : { message: 'run attempts exhausted', code: 500, metadata: {} },
                ),
              ) as typeof recorded
            }
          }
          if (recorded === undefined) throw new Error('missing retained failure')
          throw new TerminalError(recorded.message, { errorCode: recorded.code, metadata: recorded.metadata })
        },
        date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
        request: () => invocationRequest('diagnostic-replay'),
      } as unknown as TestContext
      const object = controllerFixture(
        config,
        {
          advance: () => {
            advances += 1
            return Promise.reject(failure)
          },
          log: (_level, _message, annotations) => {
            logged.push(annotations)
            return Promise.resolve()
          },
        },
        [],
        { currentTimeMillisUnsafe: () => now },
      )
      const tick = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 12 }
      await object.tick(context, tick)
      now += 60_000
      await object.tick(context, tick)
      expect(advances).toBe(1)
      expect(deliveries).toHaveLength(2)
      expect(deliveries[0]).toMatchObject({ parameter: { issuedAt: '2026-08-13T18:00:00.000Z' } })
      expect(deliveries[1]).toEqual(deliveries[0])
      expect(recorded?.code).toBe(failure instanceof TerminalError ? failure.code : 500)
      expect(logged).toHaveLength(2)
      for (const annotations of logged) {
        expect(annotations).toMatchObject(expected)
        expect(annotations['failureFingerprint']).toMatch(/^[0-9a-f]{64}$/)
      }
      expect(logged[0]?.['failureFingerprint']).toBe(logged[1]?.['failureFingerprint'])
      expect(JSON.stringify({ recorded, logged })).not.toContain('database-secret-must-not-be-logged')
    },
  )

  test.each(['not-json', '{"failureTag":"OperationalError","failureFingerprint":"invalid"}'])(
    'ignores malformed durable diagnostics without exposing the original error (%s)',
    async (metadata) => {
      const state: ExecutionControllerState = controllerStateFixture({
        epoch: 7,
        initialSequence: 12,
        nextSequence: 12,
      })
      const logged: Array<Readonly<Record<string, string | number | boolean>>> = []
      const deliveries: Delivery[] = []
      const context = {
        key: controllerKey,
        get: async () => state,
        set: () => undefined,
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
        request: () => invocationRequest('invalid-diagnostic'),
      } as unknown as TestContext
      const object = controllerFixture(config, {
        advance: () =>
          Promise.reject(
            new TerminalError('provider-secret-must-not-be-logged', {
              errorCode: 500,
              metadata: { 'bayn.execution-advance-failure.v1': metadata },
            }),
          ),
        log: (_level, _message, annotations) => {
          logged.push(annotations)
          return Promise.resolve()
        },
      })
      await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 12 })
      expect(deliveries).toHaveLength(1)
      expect(logged).toHaveLength(1)
      expect(logged[0]).toMatchObject({ failureTag: 'TerminalError', failureOperation: 'unclassified' })
      expect(JSON.stringify(logged)).not.toContain('provider-secret-must-not-be-logged')
    },
  )

  test('a queued wake marker preserves recovery timers through a long outage on the unchanged owned sequence', async () => {
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      initialSequence: 11,
      nextSequence: 12,
      lastCompletion: {
        sequence: 11,
        outcome: ExecutionControllerOutcome.Blocked,
        receiptHash: 'e'.repeat(64),
        completedAt: '2026-08-13T17:59:30.000Z',
      },
    })
    const deliveries: Delivery[] = []
    let invocation = 0
    let healthy = false
    let transportNow = Date.parse('2026-08-13T18:00:00.000Z')
    const issuedAt: string[] = []
    const failure = new TransientExecutionFailure({
      operation: 'advance',
      message: 'execution advance did not complete within its bounded interpreter',
      cause: new Error('persistent database outage'),
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { now: async () => transportNow, toJSON: async () => '2026-08-13T18:00:00.000Z' },
        request: () => ({
          id: `recovery-budget-${invocation}`,
          attemptCompletedSignal: new AbortController().signal,
        }),
      },
    )
    const restart = () =>
      controllerFixture(config, {
        advance: (command) => {
          issuedAt.push(command.issuedAt)
          return healthy
            ? Promise.resolve({
                completedAt: '2026-08-13T18:10:00.000Z',
                outcome: {
                  _tag: ExecutionControllerOutcome.Completed,
                  receiptHash: 'e'.repeat(64),
                  nextDelayMs: 30_000,
                  nextWakeAt: '2026-08-13T18:00:31.000Z',
                },
              })
            : Promise.reject(failure)
        },
      })
    let object = restart()
    await object.wake(context, marketChange(1))
    expect(deliveries.shift()?.idempotencyKey).toBe('bayn-execution-wake-7-12')
    expect(state.wakeScheduledSequence).toBe(12)
    expect(state.wakeAcceptedAt).toBe('2026-08-13T18:00:00.000Z')
    let tick: unknown = {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: executionControllerAdvanceMaximumAttempts(false) - 1,
    }

    const keys = new Set<string | undefined>()
    for (let recoveryWindow = 1; recoveryWindow <= executionControllerMaximumRecoveryWindow + 3; recoveryWindow += 1) {
      await object.tick(context, tick)
      const recovery = deliveries.shift()
      if (recovery === undefined) throw new Error(`recovery window ${recoveryWindow} was not scheduled`)
      expect(recovery.delay).toBe(executionControllerRecoveryTickDelayMs)
      await object.tick(context, tick)
      const replayed = deliveries.shift()
      expect(replayed?.idempotencyKey).toBe(recovery.idempotencyKey)
      expect(replayed?.parameter).toEqual(recovery.parameter)
      expect(recovery.parameter).toMatchObject({
        recoveryWindow: Math.min(recoveryWindow, executionControllerMaximumRecoveryWindow),
        epoch: 7,
        sequence: 12,
        attempt: 0,
        issuedAt: '2026-08-13T18:00:00.000Z',
      })
      expect(keys.has(recovery.idempotencyKey)).toBe(false)
      keys.add(recovery.idempotencyKey)
      expect(state.nextSequence).toBe(12)
      transportNow += 120_000
      object = restart()
      await object.wake(context, marketChange(recoveryWindow + 1))
      expect(deliveries).toHaveLength(0)
      expect(state.wakeScheduledSequence).toBe(12)
      expect(state.wakeAcceptedAt).toBe('2026-08-13T18:00:00.000Z')
      tick = {
        ...(recovery.parameter as object),
        attempt: executionControllerAdvanceMaximumAttempts(false) - 1,
      }
      invocation += 1
    }

    healthy = true
    await object.tick(context, tick)
    expect(state.nextSequence).toBe(13)
    expect(state.epoch).toBe(7)
    expect(state.sourceRevision).toBe(sourceRevision)
    expect(state.wakeScheduledSequence).toBeUndefined()
    expect(state.wakeAcceptedAt).toBeUndefined()
    expect(new Set(issuedAt)).toEqual(new Set(['2026-08-13T18:00:00.000Z']))
    const successor = deliveries.shift()
    expect(successor?.parameter).toMatchObject({ epoch: 7, sequence: 13, attempt: 0 })
    const completedAdvances = issuedAt.length
    await object.tick(context, tick)
    expect(issuedAt).toHaveLength(completedAdvances)
    expect(deliveries).toHaveLength(0)
  })

  test('pre-activation reconciliation failure requests a broker freshness refresh and wakes immediately on a new observation', async () => {
    const staleHash = 'a'.repeat(64)
    const freshHash = 'b'.repeat(64)
    const secondFreshHash = 'c'.repeat(64)
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      initialSequence: 11,
      nextSequence: 12,
      lastBrokerSnapshotHash: staleHash,
      lastCompletion: {
        sequence: 11,
        outcome: ExecutionControllerOutcome.Blocked,
        receiptHash: 'e'.repeat(64),
        completedAt: '2026-08-13T17:59:30.000Z',
      },
    })
    const deliveries: Array<Delivery & { service: string; method: string }> = []
    const cancelled: string[] = []
    let sentCount = 0
    let advances = 0
    let currentInvocationId = 'inv_initial'
    const failure = new TransientExecutionFailure({
      operation: 'advance',
      message: 'execution advance did not complete within its bounded interpreter',
      cause: new OperationalError({
        component: 'strategy',
        operation: 'capital-activation',
        message: 'research capital pre-activation reconciliation failed',
        retryable: true,
      }),
    })
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery & { service: string; method: string }) => {
          deliveries.push(delivery)
          return {
            invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_recovery${++sentCount}`)),
          }
        },
        invocation: (id: string) => ({ cancel: () => cancelled.push(id) }),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: {
          now: async () => Date.parse('2026-08-13T18:00:00.000Z'),
          toJSON: async () => '2026-08-13T18:00:00.000Z',
        },
        request: () => ({ id: currentInvocationId, attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const object = controllerFixture(config, {
      advance: () => {
        advances += 1
        return Promise.reject(failure)
      },
    })

    // Mark wakeScheduledSequence as armed before entering the exhausted recovery window.
    await object.wake(context, marketChange(1))
    deliveries.length = 0
    cancelled.length = 0

    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: executionControllerAdvanceMaximumAttempts(false) - 1,
    })

    const delayedRecovery = deliveries.find(
      (delivery) => delivery.service === 'BaynExecutionController' && delivery.method === 'tick',
    )
    expect(delayedRecovery).toBeDefined()
    const delayedRecoveryId = `inv_recovery${sentCount}`
    expect(deliveries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          service: 'BaynBrokerObservations',
          method: 'freshness',
          key: controllerKey,
          parameter: { sourceRevision, rejectedSnapshotHash: staleHash },
          idempotencyKey: `broker-rejected:${sourceRevision}:${staleHash}:7:12:${executionControllerAdvanceMaximumAttempts(false) - 1}`,
        }),
        expect.objectContaining({
          service: 'BaynExecutionController',
          method: 'tick',
          delay: executionControllerRecoveryTickDelayMs,
        }),
      ]),
    )
    deliveries.length = 0

    // Duplicate broker observation and market change remain suppressed during recovery wait.
    await object.wake(context, {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'BrokerObservation',
      sourceRevision,
      eventId: staleHash,
      snapshotHash: staleHash,
      observedAt: '2026-08-13T18:00:05.000Z',
    })
    await object.wake(context, marketChange(2))
    expect(deliveries).toHaveLength(0)
    expect(cancelled).toHaveLength(0)

    // Strictly new broker observation cancels the delayed recovery tick and wakes immediately with 0ms delay.
    await object.wake(context, {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'BrokerObservation',
      sourceRevision,
      eventId: freshHash,
      snapshotHash: freshHash,
      observedAt: '2026-08-13T18:00:10.000Z',
    })
    const preemptInvocationId = `inv_recovery${sentCount}`
    expect(state.lastBrokerSnapshotHash).toBe(freshHash)
    expect(cancelled).toEqual([delayedRecoveryId])
    expect(deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynExecutionController',
        method: 'tick',
        delay: 0,
        parameter: expect.objectContaining({
          epoch: 7,
          sequence: 12,
          attempt: 0,
          recoveryWindow: 1,
          retryWindowHash: sha256(`broker-recovery:${freshHash}`),
        }),
      }),
    ])
    deliveries.length = 0
    cancelled.length = 0

    // Once preempted, another observation does not schedule a duplicate immediate tick.
    await object.wake(context, {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'BrokerObservation',
      sourceRevision,
      eventId: secondFreshHash,
      snapshotHash: secondFreshHash,
      observedAt: '2026-08-13T18:00:11.000Z',
    })
    expect(deliveries).toHaveLength(0)
    expect(cancelled).toHaveLength(0)

    // If the cancelled delayed recovery tick races delivery, it is dropped without invoking advance.
    const advancesBeforeRace = advances
    currentInvocationId = delayedRecoveryId
    await object.tick(
      context,
      delayedRecovery!.parameter as {
        schemaVersion: 'bayn.execution-controller-tick.v1'
        epoch: number
        sequence: number
        attempt: number
        recoveryWindow: number
        retryWindowHash: string
      },
    )
    expect(advances).toBe(advancesBeforeRace)
    expect(deliveries).toHaveLength(0)

    // If the immediate preempted tick executes and exhausts retries, it schedules exactly one new recovery window.
    currentInvocationId = preemptInvocationId
    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: executionControllerAdvanceMaximumAttempts(false) - 1,
      recoveryWindow: 1,
      retryWindowHash: sha256(`broker-recovery:${freshHash}`),
    })
    expect(advances).toBe(advancesBeforeRace + 1)
    expect(cancelled).toHaveLength(0)
    expect(deliveries.filter((d) => d.service === 'BaynExecutionController' && d.method === 'tick')).toHaveLength(1)
    expect(deliveries.find((d) => d.service === 'BaynExecutionController' && d.method === 'tick')?.delay).toBe(
      executionControllerRecoveryTickDelayMs,
    )
  })

  test('deployment activation bounds broker readiness cycles instead of looping indefinitely', async () => {
    const token = Buffer.alloc(32, 7).toString('base64url')
    const shortConfig = { ...config, operationTimeoutMs: 5_000 }
    let preflights = 0
    let activates = 0
    let sleeps = 0
    const controller = makeBaynExecutionController(shortConfig, {
      advance: () => Promise.reject(new Error('must not advance')),
    })
    const context = {
      key: controllerKey,
      request: () => ({
        id: 'deployment-broker-timeout',
        headers: new Map([['authorization', `Bearer ${token}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      objectClient: () => ({
        prepareActivation: async () => {
          preflights += 1
          return null
        },
        status: async () => null,
        activate: async () => {
          activates += 1
          throw new Error('must not activate when broker never becomes ready')
        },
      }),
      genericCall: async () => ({
        sourceRevision,
        epoch: 1,
        sequence: 1,
        captureScheduled: true,
        nextCaptureNotBeforeMs: 0,
      }),
      sleep: async () => {
        sleeps += 1
      },
    } as unknown as ObjectSharedContext

    const failure = await handlers(controller)
      .activateDeployment(context, {
        schemaVersion: 'bayn.execution-deployment-activation.v2',
        controllerKey,
        planHash,
        sourceRevision,
      })
      .catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(TerminalError)
    expect((failure as Error).message).toBe(
      'execution controller deployment activation timed out awaiting broker readiness',
    )
    expect(preflights).toBe(executionControllerBrokerReadinessMaximumCycles)
    expect(activates).toBe(0)
    expect(sleeps).toBeGreaterThan(0)
  })

  test.each(['Rotate', 'Activate'] as const)(
    'deployment activation exits immediately as Superseded if successorActivated becomes true during broker wait (%s)',
    async (kind) => {
      const token = Buffer.alloc(32, 7).toString('base64url')
      const shortConfig = { ...config, operationTimeoutMs: 5_000 }
      const initialState: ExecutionControllerState | null =
        kind === 'Rotate'
          ? controllerStateFixture({
              epoch: 4,
              sourceRevision: 'd'.repeat(40),
              initialSequence: 7,
              nextSequence: 12,
            })
          : null
      const concurrentSuccessor: ExecutionControllerState = controllerStateFixture({
        active: true,
        epoch: kind === 'Rotate' ? 5 : 1,
        sourceRevision,
        initialSequence: kind === 'Rotate' ? 12 : 0,
        nextSequence: kind === 'Rotate' ? 12 : 0,
      })
      let preflightCalls = 0
      let transitions = 0
      const controller = makeBaynExecutionController(shortConfig, {
        advance: () => Promise.reject(new Error('must not advance')),
      })
      const context = {
        key: controllerKey,
        request: () => ({
          id: `deployment-concurrent-${kind}`,
          headers: new Map([['authorization', `Bearer ${token}`]]),
          attemptCompletedSignal: new AbortController().signal,
        }),
        objectClient: () => ({
          prepareActivation: async () => {
            preflightCalls += 1
            return preflightCalls === 1 ? initialState : concurrentSuccessor
          },
          status: async () => concurrentSuccessor,
          rotate: async () => {
            transitions += 1
            return concurrentSuccessor
          },
          activate: async () => {
            transitions += 1
            return concurrentSuccessor
          },
        }),
        genericCall: async () => ({
          sourceRevision,
          epoch: 1,
          sequence: 1,
          captureScheduled: true,
          nextCaptureNotBeforeMs: 0,
        }),
        sleep: async () => undefined,
      } as unknown as ObjectSharedContext

      const failure = await handlers(controller)
        .activateDeployment(context, {
          schemaVersion: 'bayn.execution-deployment-activation.v2',
          controllerKey,
          planHash,
          sourceRevision,
        })
        .catch((cause: unknown) => cause)

      expect(failure).toBeInstanceOf(TerminalError)
      expect((failure as Error).message).toBe(
        'execution controller deployment activation was superseded while awaiting broker readiness',
      )
      expect(preflightCalls).toBe(2)
      expect(transitions).toBe(0)
    },
  )

  test('recoveryTick is cleared when a probe is dropped for foreign revision, foreign binding, ignored decision, or recovery window rollover', async () => {
    const deliveries: Delivery[] = []
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: activation.epoch,
      initialSequence: activation.firstSequence,
      nextSequence: activation.firstSequence,
      marketDataWakeSuppressed: true,
    })
    let invocationId = 'probe-1'
    const object = controllerFixture(config, {
      advance: async () => {
        throw new Error('controlled advance failure')
      },
    })
    const context = {
      key: controllerKey,
      get: async () => state,
      set: (_key: string, value: ExecutionControllerState) => {
        state = value
      },
      genericSend: (delivery: Delivery) => deliveries.push(delivery),
      genericCall: async (delivery: Delivery) => deliveries.push(delivery),
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      date: { now: async () => Date.parse('2026-08-13T18:00:00.000Z') },
      request: () => ({
        ...invocationRequest(invocationId),
        headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]),
      }),
    } as unknown as TestContext & ObjectSharedContext

    // 1. Foreign sourceCatchUpRevision clears matching recoveryTick.
    await object.activate(context, activation)
    expect(await object.marketChanged(context, marketChange(1))).toEqual({ wake: 'forwarded' })
    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence,
      sourceCatchUpRevision: 'f'.repeat(40),
      retryWindowHash: sha256('probe-1'),
    })
    expect(await object.marketChanged(context, marketChange(2))).toEqual({ wake: 'suppressed' })

    // 2. Ignored stale sequence clears matching recoveryTick (while unmatched hash leaves it armed).
    invocationId = 'probe-2'
    await object.activate(context, activation)
    expect(await object.marketChanged(context, marketChange(3))).toEqual({ wake: 'forwarded' })
    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence + 5,
      sourceCatchUpRevision: sourceRevision,
      retryWindowHash: sha256('unrelated-probe'),
    })
    expect(await object.marketChanged(context, marketChange(4))).toEqual({ wake: 'forwarded' })
    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence + 5,
      sourceCatchUpRevision: sourceRevision,
      retryWindowHash: sha256('probe-2'),
    })
    expect(await object.marketChanged(context, marketChange(5))).toEqual({ wake: 'suppressed' })

    // 3. Recovery window rollover with matching retryWindowHash clears orphaned recoveryTick.
    invocationId = 'probe-3'
    await object.activate(context, activation)
    expect(await object.marketChanged(context, marketChange(6))).toEqual({ wake: 'forwarded' })
    await object.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence,
      attempt: executionControllerAdvanceMaximumAttempts(true) - 1,
      retryWindowHash: sha256('probe-3'),
    })
    expect(await object.marketChanged(context, marketChange(7))).toEqual({ wake: 'suppressed' })
  })

  test('marketChanged logs through ctx.run for replay safety and emits structured console fallback on log failure', async () => {
    const journal = new Map<string, unknown>()
    const logs: Array<{ level: string; message: string }> = []
    const fallbackWarnings: unknown[][] = []
    let failLogs = false
    const object = controllerFixture(config, {
      advance: () => Promise.reject(new Error('must not advance')),
      log: async (level, message) => {
        logs.push({ level, message })
        if (failLogs) throw new Error('structured logger down')
      },
    })
    const context = {
      key: controllerKey,
      get: async () => null,
      console: {
        warn: (...args: unknown[]) => {
          fallbackWarnings.push(args)
        },
      },
      run: async <A>(name: string, action: () => Promise<A>) => {
        if (journal.has(name)) return journal.get(name) as A
        const value = await action()
        journal.set(name, value)
        return value
      },
      request: () => ({
        id: 'market-log-replay',
        headers: new Map([['authorization', `Bearer ${Buffer.alloc(32, 7).toString('base64url')}`]]),
        attemptCompletedSignal: new AbortController().signal,
      }),
      genericCall: async () => undefined,
    } as unknown as ObjectSharedContext

    const event = marketChange(1)
    expect(await object.marketChanged(context, event)).toEqual({ wake: 'forwarded' })
    expect(await object.marketChanged(context, event)).toEqual({ wake: 'forwarded' })
    expect(logs).toEqual([{ level: 'info', message: 'Bayn completed a market wake' }])

    // Foreign revision 412 path also journals its warning log and preserves structured fallback on logger error.
    journal.clear()
    logs.length = 0
    failLogs = true
    const foreignEvent = { ...event, sourceRevision: 'd'.repeat(40) }
    expect(await object.marketChanged(context, foreignEvent).catch((cause: unknown) => cause)).toMatchObject({
      code: 412,
    })
    expect(await object.marketChanged(context, foreignEvent).catch((cause: unknown) => cause)).toMatchObject({
      code: 412,
    })
    expect(logs).toEqual([{ level: 'warning', message: 'Bayn market change awaits source registration' }])
    expect(fallbackWarnings).toEqual([
      [
        'Bayn runtime log delivery failed',
        {
          level: 'warning',
          message: 'Bayn market change awaits source registration',
          errorMessage: 'structured logger down',
        },
      ],
    ])
  })

  test('quiesces a foreign source before advancing and keeps the established owner free', async () => {
    const establishedSourceRevision = 'd'.repeat(40)
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      sourceRevision: establishedSourceRevision,
      initialSequence: 12,
      nextSequence: 12,
      wakeScheduledSequence: 12,
      wakeAcceptedAt: '2026-08-13T17:59:31.000Z',
      lastCompletion: {
        sequence: 11,
        outcome: ExecutionControllerOutcome.Blocked,
        receiptHash: 'e'.repeat(64),
        completedAt: '2026-08-13T17:59:30.000Z',
      },
    })
    const deliveries: Delivery[] = []
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
        request: () => ({ id: 'catch-up-failure', attemptCompletedSignal: new AbortController().signal }),
      },
    )
    let replacementAdvances = 0
    const replacement = controllerFixture(
      {
        ...config,
      },
      {
        advance: () => {
          replacementAdvances += 1
          return Promise.reject(new Error('foreign source must not advance'))
        },
      },
    )
    const established = controllerFixture(
      { ...config, sourceRevision: establishedSourceRevision },
      {
        advance: () =>
          Promise.resolve({
            completedAt: '2026-08-13T18:00:01.000Z',
            outcome: {
              _tag: ExecutionControllerOutcome.Blocked,
              receiptHash: 'f'.repeat(64),
              nextDelayMs: 30_000,
              nextWakeAt: '2026-08-13T18:00:31.000Z',
            },
          }),
      },
    )
    const catchUp = {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 0,
      sourceCatchUpRevision: sourceRevision,
    }

    await replacement.tick(context, catchUp)
    expect(replacementAdvances).toBe(0)
    expect(state.nextSequence).toBe(12)
    expect(state.wakeAcceptedAt).toBe('2026-08-13T17:59:31.000Z')
    expect(state.wakeScheduledSequence).toBe(12)
    expect(deliveries).toHaveLength(0)

    await established.tick(context, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 0,
    })

    expect(state).toMatchObject({
      sourceRevision: establishedSourceRevision,
      nextSequence: 13,
      lastCompletion: { sequence: 12, receiptHash: 'f'.repeat(64) },
    })
    expect(state.wakeAcceptedAt).toBeUndefined()
    expect(state.wakeScheduledSequence).toBeUndefined()
    expect(deliveries).toEqual([
      expect.objectContaining({
        delay: 31_000,
        parameter: expect.objectContaining({ sequence: 13, attempt: 0 }),
      }),
    ])
  })

  test('keeps a replacement tick retryable across the predecessor termination grace period', async () => {
    let state: ExecutionControllerState = controllerStateFixture({ epoch: 7, initialSequence: 12, nextSequence: 12 })
    const deliveries: Delivery[] = []
    let advances = 0
    let invocation = 0
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { toJSON: async () => '2026-08-13T18:00:00.000Z' },
        request: () => ({
          id: `rotation-${invocation++}`,
          attemptCompletedSignal: new AbortController().signal,
        }),
      },
    )
    const object = controllerFixture(
      {
        ...config,
      },
      {
        advance: () => {
          advances += 1
          return advances <= 6
            ? Promise.reject(new Error('predecessor still owns the writer fence'))
            : Promise.resolve({
                completedAt: '2026-08-13T18:00:16.000Z',
                outcome: {
                  _tag: ExecutionControllerOutcome.Blocked,
                  receiptHash: 'f'.repeat(64),
                  nextDelayMs: 30_000,
                  nextWakeAt: '2026-08-13T18:00:31.000Z',
                },
              })
        },
      },
    )
    let tick: unknown = {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 0,
    }

    const handoffDelays: number[] = []
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await object.tick(context, tick)
      const retry = deliveries.shift()
      if (retry === undefined) throw new Error('replacement handoff did not schedule its durable retry')
      if (retry.delay === undefined) throw new Error('replacement handoff retry did not include a delay')
      handoffDelays.push(retry.delay)
      tick = retry.parameter
    }
    await object.tick(context, tick)

    expect(handoffDelays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000])
    expect(handoffDelays.reduce((total, delay) => total + delay, 0)).toBeGreaterThan(60_000)
    expect(advances).toBe(7)
    expect(state).toMatchObject({
      nextSequence: 13,
      lastCompletion: { sequence: 12, receiptHash: 'f'.repeat(64) },
    })
    expect(deliveries).toEqual([
      expect.objectContaining({
        delay: 31_000,
        parameter: expect.objectContaining({ sequence: 13, attempt: 0 }),
      }),
    ])
  })

  test('retains lastProtectionRelease across transient tick retries and clears on completion or canonical observation', async () => {
    const proofId = 'a'.repeat(64)
    const cycleId = 'b'.repeat(64)
    const checkedAt = '2026-08-13T18:00:00.000Z'
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      initialSequence: 12,
      nextSequence: 12,
      lastProtectionRelease: { proofId, cycleId, checkedAt, sequence: 12 },
    })
    const seenReleases: (unknown | undefined)[] = []
    const deliveries: Delivery[] = []
    let pass = 0
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { toJSON: async () => '2026-08-13T18:00:01.000Z' },
        request: () => ({ id: `release-${pass}`, attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const object = controllerFixture(config, {
      advance: async (command) => {
        seenReleases.push(command.protectionRelease)
        pass += 1
        return {
          completedAt: `2026-08-13T18:00:0${pass}.000Z`,
          observation: {
            result: 'SUCCESS' as const,
            outcome: 'RECOVERED' as const,
            recoveryAction: 'WAITING' as const,
            observedAt: `2026-08-13T18:00:0${pass}.000Z`,
            waitReason: pass === 1 ? 'CLOSE_QUOTE_PENDING' : 'POST_MUTATION_RECONCILIATION',
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: 'f'.repeat(64),
            nextDelayMs: 1_000,
            nextWakeAt: `2026-08-13T18:00:0${pass + 1}.000Z`,
          },
        }
      },
    })

    // First tick falls through on a transient quote miss: release hint is retained.
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 12 })
    expect(seenReleases[0]).toEqual({ proofId, cycleId, checkedAt })
    expect(state.lastProtectionRelease).toEqual({ proofId, cycleId, checkedAt, sequence: 12 })

    // Second tick still receives the fresh release hint and completes the fast close, clearing the hint.
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 13 })
    expect(seenReleases[1]).toEqual({ proofId, cycleId, checkedAt })
    expect(state.lastProtectionRelease).toBeUndefined()

    // A full canonical BrokerObservation wake also clears any retained release hint.
    state = { ...state, lastProtectionRelease: { proofId, cycleId, checkedAt, sequence: 14 } }
    await object.wake(context, {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'BrokerObservation',
      sourceRevision: config.sourceRevision,
      eventId: 'c'.repeat(64),
      snapshotHash: 'd'.repeat(64),
      observedAt: '2026-08-13T18:00:05.000Z',
    })
    expect(state.lastProtectionRelease).toBeUndefined()

    // Completing a tick without CLOSE_QUOTE_PENDING (including no observation) clears the hint.
    const noObsObject = controllerFixture(config, {
      advance: async () => ({
        completedAt: '2026-08-13T18:00:06.000Z',
        outcome: {
          _tag: ExecutionControllerOutcome.Waiting,
          receiptHash: 'e'.repeat(64),
          nextDelayMs: 1_000,
        },
      }),
    })
    state = { ...state, nextSequence: 15, lastProtectionRelease: { proofId, cycleId, checkedAt, sequence: 15 } }
    await noObsObject.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 15 })
    expect(state.lastProtectionRelease).toBeUndefined()
  })

  test('early ProtectionRelease and MarketChanged wakes returning CLOSE_QUOTE_PENDING preserve earlier pending deadline and immediate market eligibility', async () => {
    const proofId = 'a'.repeat(64)
    const cycleId = 'b'.repeat(64)
    const checkedAt = '2026-08-13T18:00:00.250Z'
    let nowIso = '2026-08-13T18:00:00.000Z'
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      initialSequence: 10,
      nextSequence: 10,
    })
    const seenReleases: (unknown | undefined)[] = []
    const deliveries: Delivery[] = []
    let pass = 0
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { toJSON: async () => nowIso },
        request: () => ({ id: `early-release-${pass}`, attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const object = controllerFixture(config, {
      advance: async (command) => {
        seenReleases.push(command.protectionRelease)
        pass += 1
        if (pass === 1) {
          return {
            completedAt: nowIso,
            observation: {
              result: 'SUCCESS' as const,
              outcome: 'WAITING' as const,
              waitReason: 'BROKER_OBSERVATION_PENDING',
              observedAt: nowIso,
            },
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: '1'.repeat(64),
              nextDelayMs: 1_000,
              nextWakeAt: '2026-08-13T18:00:01.000Z',
            },
          }
        }
        return {
          completedAt: nowIso,
          observation: {
            result: 'SUCCESS' as const,
            outcome: 'RECOVERED' as const,
            recoveryAction: 'WAITING' as const,
            waitReason: 'CLOSE_QUOTE_PENDING',
            observedAt: nowIso,
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: String(pass).repeat(64),
            nextDelayMs: 5_000,
            nextWakeAt: new Date(Date.parse(nowIso) + 5_000).toISOString(),
          },
        }
      },
    })

    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 10 })
    const pendingDueAt = state.nextDueAt
    expect(pendingDueAt).toBe('2026-08-13T18:00:01.000Z')
    expect(state.marketEligibleAt).toBe('2026-08-13T18:00:01.000Z')

    nowIso = '2026-08-13T18:00:00.250Z'
    await object.wake(context, {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision: config.sourceRevision,
      eventId: proofId,
      proofId,
      cycleId,
      checkedAt,
    })
    expect(state.lastProtectionRelease).toEqual({ proofId, cycleId, checkedAt, sequence: 11 })
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 11 })
    expect(seenReleases[1]).toEqual({ proofId, cycleId, checkedAt })
    expect(state.lastProtectionRelease).toEqual({ proofId, cycleId, checkedAt, sequence: 11 })
    expect(state.nextDueAt).toBe(pendingDueAt)
    expect(state.marketEligibleAt).toBeUndefined()

    nowIso = '2026-08-13T18:00:00.500Z'
    await object.wake(context, marketChange(1))
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 12 })
    expect(seenReleases[2]).toEqual({ proofId, cycleId, checkedAt })
    expect(state.lastProtectionRelease).toEqual({ proofId, cycleId, checkedAt, sequence: 11 })
    expect(state.nextDueAt).toBe(pendingDueAt)
    expect(state.marketEligibleAt).toBeUndefined()
  })

  test('pre-open WINDOW_CLOSED pass crossing session open keeps scheduling enabled instead of suppressing wakes', async () => {
    const registration = operationalRegistrationFixture()
    const candidate = registration.policies[0]
    const executionPolicy = Result.getOrThrow(
      makeCycleExecutionPolicyFromModel(registration.obligations.configuration.protocol.executionModel),
    )
    const session = selectIntradayExecutionSession(
      registration.calendar.marketCalendar,
      executionPolicy,
      '2026-11-04T14:30:00.000Z',
    )!
    const eligibleAtMs = firstIntradayObservationAtMs(session, executionPolicy)
    const evaluatedAt = new Date(eligibleAtMs - 10).toISOString()
    const crossedAt = new Date(eligibleAtMs + 5).toISOString()
    const closedEntryWindow = Schema.decodeUnknownSync(ClosedEntryWindowSchema)({
      schemaVersion: 'bayn.closed-entry-window.v1',
      accountId: candidate.riskPolicy.accountId,
      authorityGenerationHash: candidate.authorityGenerationHash,
      strategyProtocolHash: candidate.protocolHash,
      executionPolicy,
      evaluatedAt,
      decidedAt: new Date(eligibleAtMs + 2).toISOString(),
      calendar: registration.calendar.marketCalendar,
      calendarRead: {
        requestId: 'controller-open-boundary',
        status: 200,
        contentHash: testHash('controller-open-boundary'),
        observedAt: evaluatedAt,
      },
    })
    const deadline = executionAdvanceDeadline(
      {
        observation: { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: crossedAt },
        result: { outcome: 'WINDOW_CLOSED', observedAt: crossedAt, closedEntryWindow },
      },
      crossedAt,
      { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 5 * 60_000 },
    )
    expect(deadline).toBeDefined()
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 7,
      initialSequence: 4,
      nextSequence: 12,
      nextDueAt: new Date(eligibleAtMs).toISOString(),
    })
    const deliveries: Delivery[] = []
    const context = mutableControllerContext(
      () => state,
      (next) => (state = next),
      {
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        date: { toJSON: async () => crossedAt },
        request: () => ({ id: 'inv_openBoundary', attemptCompletedSignal: new AbortController().signal }),
      },
    )
    const object = controllerFixture(
      config,
      {
        advance: async () => ({
          completedAt: crossedAt,
          observation: { result: 'SUCCESS' as const, outcome: 'WINDOW_CLOSED' as const, observedAt: crossedAt },
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: 'd'.repeat(64),
            nextDelayMs: 1_000,
            nextWakeAt: deadline!.at,
          },
        }),
      },
      undefined,
      { currentTimeMillisUnsafe: () => eligibleAtMs + 5 },
    )
    const preview = Result.getOrThrow(
      executionControllerSuccessorSchedule(state, {
        completedAt: crossedAt,
        observation: { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: crossedAt },
        outcome: { _tag: ExecutionControllerOutcome.Waiting, nextWakeAt: deadline!.at },
      }),
    )
    expect(preview.marketDataWakeSuppressed).toBeUndefined()
    await object.tick(context, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence: 12 })
    expect(state.marketDataWakeSuppressed).toBeUndefined()
    expect(state.nextDueAt).toBe(deadline!.at)
    expect(deliveries).toEqual([
      expect.objectContaining({
        method: 'tick',
        delay: 1,
        parameter: expect.objectContaining({ sequence: 13, attempt: 0 }),
      }),
    ])
  })

  const lastAttempt = executionControllerAdvanceMaximumAttempts(false) - 1

  const recoveryFixture = (sequence: number, at: string, dueIn: number) => {
    const start = Date.parse(at)
    const deadline = start + dueIn
    const controls = {
      now: start,
      invocationId: 'inv_wake',
      outcome: undefined as ExecutionControllerOutcome.Waiting | ExecutionControllerOutcome.Completed | undefined,
      advances: 0,
      advanceDuration: 0,
      state: controllerStateFixture({
        epoch: 7,
        initialSequence: 4,
        nextSequence: sequence,
        nextDueAt: new Date(deadline).toISOString(),
        lastBrokerSnapshotHash: '0'.repeat(64),
      }),
    }
    const privateState = new Map<string, unknown>([['deadlineTick', 'inv_deadline']])
    const messages: Delivery[] = []
    const cancelled: string[] = []
    const ids = new Map<string, string>()
    const failures = new Map<string, TerminalError>()
    const ctx = {
      key: controllerKey,
      get: async (key: string) => (key === 'controller' ? controls.state : (privateState.get(key) ?? null)),
      set: (key: string, value: unknown) => {
        if (key === 'controller') controls.state = Result.getOrThrow(decodeExecutionControllerState(value))
        else privateState.set(key, value)
      },
      clear: (key: string) => privateState.delete(key),
      run: async <A>(_name: string, action: () => Promise<A>) => {
        const previous = failures.get(controls.invocationId)
        if (previous) throw previous
        try {
          return await action()
        } catch (error) {
          if (error instanceof TerminalError) failures.set(controls.invocationId, error)
          throw error
        }
      },
      date: { now: async () => controls.now, toJSON: async () => new Date(controls.now).toISOString() },
      request: () => invocationRequest(controls.invocationId),
      invocation: (id: string) => ({ cancel: () => cancelled.push(String(id)) }),
      genericSend: (message: Delivery) => {
        messages.push(message)
        const key = message.idempotencyKey
        if (key === undefined) throw new Error('Expected a keyed tick')
        if (!ids.has(key)) ids.set(key, 'inv_send_' + (ids.size + 1))
        return { invocationId: Promise.resolve(InvocationIdParser.fromString(ids.get(key)!)) }
      },
    } as unknown as TestContext
    const controller = makeBaynExecutionController(
      config,
      {
        advance: async () => {
          controls.advances++
          controls.now += controls.advanceDuration
          if (controls.outcome === undefined) throw new Error('transient outage')
          const completedAt = new Date(controls.now).toISOString()
          return {
            completedAt,
            observation: {
              result: 'SUCCESS',
              observedAt: completedAt,
              outcome: 'RECOVERED',
              recoveryAction: 'WAITING',
              waitReason: 'JEV_POSITION_HELD',
            },
            outcome: {
              _tag: controls.outcome,
              receiptHash: 'e'.repeat(64),
              nextDelayMs: 60_000,
              ...(controls.outcome === ExecutionControllerOutcome.Waiting
                ? { nextWakeAt: new Date(controls.now + 30_000).toISOString() }
                : {}),
            },
          }
        },
      },
      undefined,
      { currentTimeMillisUnsafe: () => controls.now },
    )
    const { tick, wake } = (controller as unknown as { object: ReturnType<typeof handlers> }).object
    const fire = (parameter: unknown) => tick(ctx, parameter)
    const send = (event: unknown) => wake(ctx, event)
    const broker = (hash: string) =>
      send({
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'BrokerObservation',
        sourceRevision,
        eventId: hash,
        snapshotHash: hash,
        observedAt: new Date(controls.now).toISOString(),
      })
    const takeTick = () => {
      expect(messages).toHaveLength(1)
      const message = messages.shift()!
      expect(message.method).toBe('tick')
      const parameter = Result.getOrThrow(decodeExecutionControllerTick(message.parameter))
      return { ...message, parameter, invocationId: ids.get(message.idempotencyKey!)! }
    }
    const initial = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 7, sequence }
    return { controls, start, deadline, initial, messages, cancelled, privateState, fire, send, broker, takeTick }
  }

  test('enforces single recovery schedule ownership across rollover, probes, armed deadlines, and overlapping wakes', async () => {
    const issuedAt = '2026-08-13T18:00:00.000Z'
    const { controls, initial, messages, cancelled, privateState, fire, send, broker, takeTick } = recoveryFixture(
      12,
      issuedAt,
      60_000,
    )
    await fire({ ...initial, attempt: lastAttempt })
    const first = takeTick()
    expect(cancelled.splice(0)).toEqual(['inv_deadline'])
    expect(privateState.has('deadlineTick')).toBe(false)
    await send(marketChange(1))
    expect(messages).toHaveLength(0)
    expect(cancelled).toHaveLength(0)

    const snapshot = '1'.repeat(64)
    await broker(snapshot)
    const preempt = takeTick()
    expect(cancelled.splice(0)).toEqual([first.invocationId])
    expect(preempt).toMatchObject({
      delay: 0,
      parameter: { issuedAt, recoveryWindow: 1, retryWindowHash: sha256(`broker-recovery:${snapshot}`) },
    })
    controls.invocationId = preempt.invocationId
    await fire({ ...preempt.parameter, attempt: lastAttempt })
    const second = takeTick()
    expect(second.parameter).toMatchObject({ recoveryWindow: 2, issuedAt })

    const prior = controls.advances
    controls.invocationId = first.invocationId
    await fire(first.parameter)
    expect(controls.advances).toBe(prior)
    expect(messages).toHaveLength(0)
    const jobId = '2'.repeat(64)
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'InferenceCompleted',
      sourceRevision,
      eventId: jobId,
      epoch: 7,
      jobId,
      batchId: '3'.repeat(64),
      cycleId: '4'.repeat(64),
      authorityGenerationHash: '5'.repeat(64),
      expiresAt: '2026-08-13T18:00:30.000Z',
      completedAt: '2026-08-13T18:00:06.000Z',
    })
    expect(cancelled.splice(0)).toEqual([second.invocationId])
    expect(takeTick()).toMatchObject({
      delay: 0,
      parameter: { issuedAt, recoveryWindow: 2, retryWindowHash: sha256(`wake-recovery:InferenceCompleted:${jobId}`) },
    })
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision,
      eventId: '6'.repeat(64),
      proofId: '6'.repeat(64),
      cycleId: '7'.repeat(64),
      checkedAt: '2026-08-13T18:00:07.000Z',
    })
    expect(messages).toHaveLength(0)
    expect(cancelled).toHaveLength(0)

    const probeHash = sha256('same-revision-probe')
    privateState.set('recoveryTick', probeHash)
    controls.outcome = ExecutionControllerOutcome.Waiting
    controls.invocationId = 'inv_probe'
    await fire({
      ...initial,
      attempt: 0,
      sourceCatchUpRevision: sourceRevision,
      retryWindowHash: probeHash,
      recoveryWindow: 1,
    })
    expect(controls.advances).toBe(prior + 1)
    expect(privateState.has('recoveryTick')).toBe(false)
    expect(privateState.has('recoveryWaiting')).toBe(false)
    expect(controls.state.nextSequence).toBe(13)
    const successor = takeTick()
    expect(successor.parameter.sequence).toBe(13)
    expect(privateState.get('deadlineTick')).toBe(successor.invocationId)

    privateState.set('recoveryWaiting', {
      sequence: 12,
      invocationId: 'inv_staleSeq12',
      retryWindowHash: second.parameter.retryWindowHash,
      preempted: false,
      recoveryWindow: 2,
    })
    cancelled.length = 0
    await send(marketChange(2))
    expect(cancelled).toEqual(['inv_staleSeq12'])
    expect(privateState.has('recoveryWaiting')).toBe(false)
    expect(takeTick().idempotencyKey).toBe('bayn-execution-wake-7-13')
  })

  test('executionControllerBoundedRetryDelayMs preserves earlier pending deadlines without hot-looping stale ones', () => {
    const nowMs = Date.parse('2026-12-28T15:00:03.100Z')
    expect(executionControllerBoundedRetryDelayMs(30_000, undefined, nowMs)).toBe(30_000)
    expect(executionControllerBoundedRetryDelayMs(30_000, 'not-a-timestamp', nowMs)).toBe(30_000)
    expect(executionControllerBoundedRetryDelayMs(30_000, '2026-12-28T15:00:05.000Z', nowMs)).toBe(1_900)
    expect(executionControllerBoundedRetryDelayMs(30_000, '2026-12-28T15:01:00.000Z', nowMs)).toBe(30_000)
    expect(executionControllerBoundedRetryDelayMs(30_000, '2026-12-28T15:00:03.100Z', nowMs)).toBe(30_000)
    expect(executionControllerBoundedRetryDelayMs(30_000, '2026-12-28T15:00:02.000Z', nowMs)).toBe(30_000)
    expect(executionControllerBoundedRetryDelayMs(30_000, '2026-12-28T15:00:03.100Z', nowMs - 0.25)).toBe(1)
  })

  test('preserves a pending JEV_POSITION_HELD protection deadline across early-wake exhaustion, preemption, replay, and stale rollover', async () => {
    const { controls, start, deadline, initial, cancelled, privateState, fire, broker, takeTick } = recoveryFixture(
      13,
      '2026-12-28T15:00:00.000Z',
      5_000,
    )
    controls.now = start + 100
    await fire({ ...initial, attempt: 0 })
    const retry = takeTick()
    expect(retry.delay).toBe(1_000)
    controls.now += 1_000
    controls.invocationId = retry.invocationId
    await fire(retry.parameter)
    const exhausted = takeTick()
    expect(exhausted.delay).toBe(2_000)
    controls.now += 2_000
    controls.invocationId = exhausted.invocationId
    await fire(exhausted.parameter)
    expect(cancelled.splice(0)).toEqual(['inv_deadline'])
    expect(privateState.has('deadlineTick')).toBe(false)
    const first = takeTick()
    expect(first.delay).toBe(1_900)
    const waiting = structuredClone(privateState.get('recoveryWaiting'))

    controls.now += 500
    await fire(exhausted.parameter)
    const replay = takeTick()
    expect(replay.idempotencyKey).toBe(first.idempotencyKey)
    expect(replay.parameter).toEqual(first.parameter)
    expect(replay.delay).toBe(1_400)
    expect(privateState.get('recoveryWaiting')).toEqual(waiting)

    await broker('1'.repeat(64))
    const preempt = takeTick()
    expect(cancelled.splice(0)).toEqual([first.invocationId])
    expect(preempt.delay).toBe(0)
    controls.now = deadline - 500
    controls.invocationId = preempt.invocationId
    await fire({ ...preempt.parameter, attempt: 1 })
    const last = takeTick()
    expect(last.delay).toBe(500)

    controls.now = deadline
    controls.invocationId = last.invocationId
    await fire(last.parameter)
    const second = takeTick()
    expect(second.delay).toBe(executionControllerRecoveryTickDelayMs)
    expect(second.parameter.retryWindowHash).not.toBe(first.parameter.retryWindowHash)
    expect(second.parameter.retryWindowHash).not.toBe(preempt.parameter.retryWindowHash)
    controls.outcome = ExecutionControllerOutcome.Completed
    controls.now += executionControllerRecoveryTickDelayMs
    controls.invocationId = second.invocationId
    await fire(second.parameter)
    expect(controls.state.nextSequence).toBe(14)
    expect(privateState.has('recoveryWaiting')).toBe(false)
  })

  test.each(['deadline', 'preempted', 'replay'] as const)(
    'a failed early advance crossing a protection deadline rechecks once, then backs off (%s)',
    async (scenario) => {
      const { controls, start, deadline, initial, privateState, cancelled, fire, takeTick } = recoveryFixture(
        13,
        '2026-12-28T15:00:00.000Z',
        5_000,
      )
      const issuedAt = new Date(start + 100).toISOString()
      const preempted = { retryWindowHash: sha256('preempt'), recoveryWindow: 1 }
      const tick = { ...initial, issuedAt, attempt: lastAttempt, ...(scenario === 'preempted' ? preempted : {}) }
      if (scenario === 'preempted') {
        privateState.delete('deadlineTick')
        privateState.set('recoveryWaiting', {
          ...preempted,
          sequence: 13,
          invocationId: controls.invocationId,
          preempted: true,
          issuedAt,
        })
      }

      controls.now = deadline - 250
      controls.advanceDuration = scenario === 'replay' ? 100 : 950
      await fire(tick)
      if (scenario === 'replay') {
        // Replay the journaled failure after the deadline, without another native call.
        const before = takeTick()
        expect(before.delay).toBe(150)
        controls.now = deadline + 700
        await fire(tick)
        expect(controls.advances).toBe(1)
      }
      expect(cancelled).toEqual(scenario === 'preempted' ? [] : ['inv_deadline'])
      const recovery = takeTick()
      expect(recovery.delay).toBe(1)
      expect(recovery.parameter.issuedAt).toBe(issuedAt)
      expect(privateState.has('deadlineTick')).toBe(false)

      // issuedAt remains pre-deadline even after the successor has checked the overdue obligation.
      controls.advanceDuration = 0
      let pending = recovery
      for (const expected of [1_000, 2_000, executionControllerRecoveryTickDelayMs]) {
        controls.now += pending.delay!
        controls.invocationId = pending.invocationId
        await fire(pending.parameter)
        pending = takeTick()
        expect(pending.delay).toBe(expected)
        expect(pending.parameter.issuedAt).toBe(issuedAt)
      }
      expect(controls.advances).toBe(4)
    },
  )

  test('preempted recovery exhausting before a 15s pending deadline schedules its rollover at the deadline', async () => {
    const { controls, start, initial, privateState, fire, takeTick } = recoveryFixture(
      13,
      '2026-12-28T15:00:00.000Z',
      15_000,
    )
    const retryWindowHash = sha256('preempt-15s')
    const issuedAt = new Date(start + 100).toISOString()
    controls.now += 6_500
    controls.invocationId = 'inv_preempt'
    privateState.delete('deadlineTick')
    privateState.set('recoveryWaiting', {
      sequence: 13,
      invocationId: controls.invocationId,
      retryWindowHash,
      preempted: true,
      issuedAt,
      recoveryWindow: 1,
    })
    await fire({ ...initial, attempt: lastAttempt, issuedAt, retryWindowHash, recoveryWindow: 1 })
    expect(takeTick().delay).toBe(8_500)
  })

  test('ProtectionRelease wake preempts a delayed RetryAttempt backoff without idempotency collision or duplicate ticks', async () => {
    const issuedAt = '2026-08-13T18:00:08.000Z'
    const { controls, initial, messages, cancelled, send, fire, takeTick } = recoveryFixture(12, issuedAt, 60_000)
    controls.invocationId = 'inv_initial'
    await fire(initial)
    const retry = takeTick()
    expect(retry.delay).toBe(1_000)
    expect(retry.parameter.attempt).toBe(1)
    expect(retry.idempotencyKey).toBe('bayn-execution-controller-7-12-1')
    expect((controls.state as unknown as { pendingRetry?: unknown }).pendingRetry).toEqual({
      sequence: 12,
      invocationId: retry.invocationId,
      attempt: 1,
      issuedAt,
    })

    // A non-ProtectionRelease MarketChanged wake during RetryAttempt (before any ProtectionRelease)
    // retains its frontier, does not cancel the retry, and schedules zero duplicate ticks.
    await send(marketChange(1))
    expect(cancelled).toEqual([])
    expect(messages).toHaveLength(0)
    expect(controls.state.marketFrontier?.sequence).toBe(1)
    expect(controls.state.wakeScheduledSequence).toBeUndefined()

    const proofId = 'a'.repeat(64)
    const cycleId = 'b'.repeat(64)
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision,
      eventId: proofId,
      proofId,
      cycleId,
      checkedAt: '2026-08-13T18:00:08.000Z',
    })
    expect(cancelled).toEqual([retry.invocationId])
    expect((controls.state as unknown as { pendingRetry?: unknown }).pendingRetry).toBeUndefined()
    const immediate = takeTick()
    expect(immediate.delay).toBe(0)
    expect(immediate.idempotencyKey).toBe(`bayn-execution-protection-wake-7-12-${proofId}`)
    expect(immediate.parameter).toEqual({
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 1,
      issuedAt,
    })
    expect(messages).toHaveLength(0)

    // A second wake for the same proof AND a newer proof before execution do not schedule duplicate ticks.
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision,
      eventId: proofId,
      proofId,
      cycleId,
      checkedAt: '2026-08-13T18:00:08.000Z',
    })
    const newerProofId = 'c'.repeat(64)
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision,
      eventId: newerProofId,
      proofId: newerProofId,
      cycleId,
      checkedAt: '2026-08-13T18:00:09.000Z',
    })
    expect(messages).toHaveLength(0)
    expect(cancelled).toEqual([retry.invocationId])
    expect(controls.state.lastProtectionRelease?.proofId).toBe(newerProofId)

    // If the preempted immediate tick fails, its next retry advances to attempt 2 with a distinct key.
    controls.invocationId = immediate.invocationId
    await fire(immediate.parameter)
    const secondRetry = takeTick()
    expect(secondRetry.delay).toBe(2_000)
    expect(secondRetry.parameter.attempt).toBe(2)
    expect(secondRetry.parameter.issuedAt).toBe(issuedAt)
    expect(secondRetry.idempotencyKey).toBe('bayn-execution-controller-7-12-2')
    expect(secondRetry.idempotencyKey).not.toBe(retry.idempotencyKey)

    // A non-ProtectionRelease MarketChanged wake still does not preempt the subsequent RetryAttempt backoff.
    cancelled.length = 0
    await send(marketChange(2))
    expect(cancelled).toEqual([])
    expect(messages).toHaveLength(0)
    expect(controls.state.marketFrontier?.sequence).toBe(2)
  })

  test('ProtectionRelease ignores absent or stale pendingRetry and preempts RetryAttempt inside a preempted recovery window', async () => {
    const issuedAt = '2026-08-13T18:00:08.000Z'
    const { controls, initial, privateState, messages, cancelled, send, fire, takeTick } = recoveryFixture(
      12,
      issuedAt,
      60_000,
    )
    // Stale pendingRetry (sequence < nextSequence) is cancelled and stripped; normal wake path runs once.
    controls.state = Result.getOrThrow(
      decodeExecutionControllerState({
        ...controls.state,
        pendingRetry: {
          sequence: 11,
          invocationId: 'inv_stale_retry',
          attempt: 1,
          issuedAt,
        },
      }),
    )
    const proof1 = '1'.repeat(64)
    const cycleId = '2'.repeat(64)
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision,
      eventId: proof1,
      proofId: proof1,
      cycleId,
      checkedAt: '2026-08-13T18:00:08.000Z',
    })
    expect(cancelled.splice(0)).toEqual(['inv_stale_retry'])
    expect((controls.state as unknown as { pendingRetry?: unknown }).pendingRetry).toBeUndefined()
    expect(takeTick().idempotencyKey).toBe('bayn-execution-wake-7-12')

    // Preempted recovery window with an active RetryAttempt: ProtectionRelease preempts it preserving window metadata.
    const retryWindowHash = sha256('preempted-recovery')
    privateState.delete('deadlineTick')
    privateState.set('recoveryWaiting', {
      sequence: 12,
      invocationId: 'inv_preempt_root',
      retryWindowHash,
      preempted: true,
      issuedAt,
      recoveryWindow: 2,
    })
    const { wakeScheduledSequence: _wakeSeq, wakeAcceptedAt: _wakeAt, ...withoutWake } = controls.state
    controls.state = withoutWake
    controls.invocationId = 'inv_preempt_root'
    await fire({ ...initial, attempt: 0, issuedAt, retryWindowHash, recoveryWindow: 2 })
    const recoveryRetry = takeTick()
    expect(recoveryRetry.parameter).toMatchObject({ attempt: 1, issuedAt, retryWindowHash, recoveryWindow: 2 })

    const proof2 = '3'.repeat(64)
    await send({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ProtectionRelease',
      sourceRevision,
      eventId: proof2,
      proofId: proof2,
      cycleId,
      checkedAt: '2026-08-13T18:00:09.000Z',
    })
    expect(cancelled.splice(0)).toEqual([recoveryRetry.invocationId])
    const preemptedImmediate = takeTick()
    expect(preemptedImmediate.delay).toBe(0)
    expect(preemptedImmediate.idempotencyKey).toBe(`bayn-execution-protection-wake-7-12-${proof2}`)
    expect(preemptedImmediate.parameter).toEqual({
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence: 12,
      attempt: 1,
      issuedAt,
      retryWindowHash,
      recoveryWindow: 2,
    })
    expect(messages).toHaveLength(0)

    // Non-recovery tick succeeding while a recovery-window pendingRetry is armed cancels it and clears recoveryWaiting.
    controls.invocationId = preemptedImmediate.invocationId
    await fire(preemptedImmediate.parameter)
    const recoveryRetry2 = takeTick()
    expect(recoveryRetry2.parameter.attempt).toBe(2)
    controls.outcome = ExecutionControllerOutcome.Completed
    controls.invocationId = 'inv_unrelated_success'
    await fire(initial)
    expect(cancelled.splice(0)).toEqual([recoveryRetry2.invocationId, 'inv_preempt_root'])
    expect((controls.state as unknown as { pendingRetry?: unknown }).pendingRetry).toBeUndefined()
    expect(privateState.has('recoveryWaiting')).toBe(false)
  })

  test('tick journal stays at exact 8 entries on first failure retry and idle completion with zero retryTick keys', async () => {
    const controller = makeBaynExecutionController(
      config,
      {
        advance: async (command) => {
          if (command.sequence === 0 && !retried) {
            retried = true
            throw new Error('Injected first advance failure')
          }
          return {
            completedAt: command.issuedAt,
            observation: { result: 'SUCCESS', observedAt: command.issuedAt, outcome: 'WINDOW_CLOSED' },
            outcome: { _tag: ExecutionControllerOutcome.Waiting, receiptHash: 'd'.repeat(64), nextDelayMs: 500 },
          }
        },
        prepareActivation: () => Promise.resolve(),
        projectState: () => Promise.resolve(),
        log: () => Promise.resolve(),
      },
      undefined,
      { currentTimeMillisUnsafe: () => Date.parse('2026-08-13T18:00:00.000Z') },
    )
    const { tick } = (controller as unknown as { object: ReturnType<typeof handlers> }).object
    let retried = false
    let state: ExecutionControllerState | null = controllerStateFixture({
      epoch: 1,
      initialSequence: 0,
      nextSequence: 0,
    })
    delete (state as { nextDueAt?: string }).nextDueAt
    const privateKeys = new Map<string, unknown>()
    const records: Array<{ invocationId: string; entries: string[]; wroteState: boolean; retryTickOps: string[] }> = []
    let sendCount = 0
    const queued: Array<{ invocationId: string; parameter: unknown }> = []
    const runTick = async (invocationId: string, parameter: unknown) => {
      const entries: string[] = ['Command: Input']
      const retryTickOps: string[] = []
      let wroteState = false
      const ctx = {
        key: controllerKey,
        get: async (key: string) => {
          entries.push(`Command: GetEagerState(${key})`)
          if (key === 'retryTick') retryTickOps.push('get')
          return key === 'controller' ? state : (privateKeys.get(key) ?? null)
        },
        set: (key: string, value: unknown) => {
          entries.push(`Command: SetState(${key})`)
          wroteState = true
          if (key === 'retryTick') retryTickOps.push('set')
          if (key === 'controller') state = Result.getOrThrow(decodeExecutionControllerState(value))
          else privateKeys.set(key, value)
        },
        clear: (key: string) => {
          entries.push(`Command: ClearState(${key})`)
          if (key === 'retryTick') retryTickOps.push('clear')
          privateKeys.delete(key)
        },
        run: async <A>(_name: string, action: () => Promise<A>) => {
          entries.push('Command: Run')
          try {
            const value = await action()
            entries.push('Notification: Run')
            return value
          } catch (error) {
            entries.push('Notification: Run')
            throw error
          }
        },
        invocation: (id: string) => ({
          cancel: () => entries.push(`Command: CancelInvocation(${id})`),
        }),
        request: () => invocationRequest(invocationId),
        genericSend: (delivery: Delivery) => {
          entries.push('Command: OneWayCall')
          const id = `inv_send_${++sendCount}`
          queued.push({ invocationId: id, parameter: delivery.parameter })
          return {
            invocationId: new Promise((resolve) => {
              entries.push('Notification: CallInvocationId')
              resolve(InvocationIdParser.fromString(id))
            }),
          }
        },
      } as unknown as TestContext
      await tick(ctx, parameter)
      entries.push('Command: Output')
      records.push({ invocationId, entries, wroteState, retryTickOps })
    }

    await runTick('inv_tick_0', { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 })
    expect(queued).toHaveLength(1)
    await runTick(queued[0]!.invocationId, queued[0]!.parameter)
    await runTick('inv_tick_idle', { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 1 })

    const setStateTicks = records.filter((record) => record.wroteState)
    expect(setStateTicks).toHaveLength(3)
    for (const record of setStateTicks) {
      expect(record.retryTickOps).toEqual([])
      expect(record.entries).toHaveLength(8)
    }
  })

  test('activate, rotate, and deactivate cancel any armed pendingRetry invocation', async () => {
    const issuedAt = '2026-08-13T18:00:00.000Z'
    const baseState = (): ExecutionControllerState =>
      Result.getOrThrow(
        decodeExecutionControllerState({
          ...controllerStateFixture({ epoch: 7, initialSequence: 4, nextSequence: 12 }),
          pendingRetry: {
            sequence: 12,
            invocationId: 'inv_pending_retry',
            attempt: 1,
            issuedAt,
          },
        }),
      )

    for (const action of ['deactivate', 'rotate', 'activate'] as const) {
      let state: ExecutionControllerState | null = baseState()
      const cancelled: string[] = []
      const object = controllerFixture(
        {
          ...config,
          planHash: action === 'rotate' ? '8'.repeat(64) : config.planHash,
          sourceRevision: action === 'rotate' ? '9'.repeat(40) : config.sourceRevision,
        },
        {
          advance: () => Promise.reject(new Error('unexpected advance')),
          projectState: () => Promise.resolve(),
        },
      )
      const ctx = mutableControllerContext(
        () => state,
        (next) => {
          state = next
        },
        {
          run: async <A>(_name: string, fn: () => Promise<A>) => fn(),
          genericSend: () => undefined,
          invocation: (id: string) => ({ cancel: () => cancelled.push(String(id)) }),
          request: () => invocationRequest(`inv_${action}`),
        },
      )
      if (action === 'deactivate') {
        await object.deactivate(ctx, {
          schemaVersion: 'bayn.execution-controller-deactivation.v1',
          controllerKey,
          epoch: 7,
          planHash: config.planHash,
          sourceRevision: config.sourceRevision,
        })
      } else if (action === 'rotate') {
        await object.rotate(ctx, {
          schemaVersion: 'bayn.execution-controller-rotation.v1',
          deployment: {
            schemaVersion: 'bayn.execution-deployment-activation.v2',
            controllerKey,
            planHash: '8'.repeat(64),
            sourceRevision: '9'.repeat(40),
          },
          predecessor: {
            schemaVersion: 'bayn.execution-controller-deactivation.v1',
            controllerKey,
            epoch: 7,
            planHash: config.planHash,
            sourceRevision: config.sourceRevision,
          },
        })
      } else {
        state = { ...state, active: false, epoch: 8 }
        await object.activate(ctx, {
          schemaVersion: 'bayn.execution-controller-activation.v1',
          controllerKey,
          epoch: 8,
          firstSequence: 12,
          planHash: config.planHash,
          sourceRevision: config.sourceRevision,
        })
      }
      expect(cancelled).toContain('inv_pending_retry')
      expect((state as unknown as { pendingRetry?: unknown }).pendingRetry).toBeUndefined()
    }
  })

  const sameKeyRecoveryFixture = (sequence: number, at: string, dueIn: number) => {
    const start = Date.parse(at)
    const deadline = start + dueIn
    const controls = {
      now: start,
      advanceDuration: 0,
      advances: 0,
      outcome: undefined as ExecutionControllerOutcome | undefined,
      invocationId: 'inv_deadline',
      state: controllerStateFixture({
        epoch: 7,
        initialSequence: sequence,
        nextSequence: sequence,
        nextDueAt: new Date(deadline).toISOString(),
        lastBrokerSnapshotHash: '0'.repeat(64),
      }),
    }
    const privateState = new Map<string, unknown>([['deadlineTick', 'inv_deadline']])
    const invocationsByKey = new Map<string, string>()
    const cancelledIds = new Set<string>()
    const cancelled: string[] = []
    const liveQueue: Array<Delivery & { parameter: ExecutionControllerTick; invocationId: string }> = []
    const sent: Array<Delivery & { invocationId: string; deduplicated: boolean }> = []
    const failures = new Map<string, TerminalError>()
    const ctx = {
      key: controllerKey,
      get: async (key: string) => (key === 'controller' ? controls.state : (privateState.get(key) ?? null)),
      set: (key: string, value: unknown) => {
        if (key === 'controller') controls.state = Result.getOrThrow(decodeExecutionControllerState(value))
        else privateState.set(key, value)
      },
      clear: (key: string) => privateState.delete(key),
      run: async <A>(_name: string, action: () => Promise<A>) => {
        const previous = failures.get(controls.invocationId)
        if (previous) throw previous
        try {
          return await action()
        } catch (error) {
          if (error instanceof TerminalError) failures.set(controls.invocationId, error)
          throw error
        }
      },
      date: { now: async () => controls.now, toJSON: async () => new Date(controls.now).toISOString() },
      request: () => invocationRequest(controls.invocationId),
      invocation: (id: string) => ({
        cancel: () => {
          const text = String(id)
          cancelled.push(text)
          cancelledIds.add(text)
          for (let index = liveQueue.length - 1; index >= 0; index -= 1) {
            if (liveQueue[index]!.invocationId === text) liveQueue.splice(index, 1)
          }
        },
      }),
      genericSend: (message: Delivery) => {
        const key = message.idempotencyKey
        if (key === undefined) throw new Error('Expected a keyed tick')
        const existing = invocationsByKey.get(key)
        if (existing !== undefined) {
          sent.push({ ...message, invocationId: existing, deduplicated: true })
          return { invocationId: Promise.resolve(InvocationIdParser.fromString(existing)) }
        }
        const id = 'inv_send_' + (invocationsByKey.size + 1)
        invocationsByKey.set(key, id)
        const parameter = Result.getOrThrow(decodeExecutionControllerTick(message.parameter))
        liveQueue.push({ ...message, parameter, invocationId: id })
        sent.push({ ...message, invocationId: id, deduplicated: false })
        return { invocationId: Promise.resolve(InvocationIdParser.fromString(id)) }
      },
    } as unknown as TestContext
    const controller = makeBaynExecutionController(
      config,
      {
        advance: async () => {
          controls.advances++
          controls.now += controls.advanceDuration
          if (controls.outcome === undefined) throw new Error('transient outage')
          const completedAt = new Date(controls.now).toISOString()
          return {
            completedAt,
            observation: {
              result: 'SUCCESS',
              observedAt: completedAt,
              outcome: 'RECOVERED',
              recoveryAction: 'WAITING',
              waitReason: 'JEV_POSITION_HELD',
            },
            outcome: {
              _tag: controls.outcome,
              receiptHash: 'e'.repeat(64),
              nextDelayMs: 60_000,
              ...(controls.outcome === ExecutionControllerOutcome.Waiting
                ? { nextWakeAt: new Date(controls.now + 30_000).toISOString() }
                : {}),
            },
          }
        },
      },
      undefined,
      { currentTimeMillisUnsafe: () => controls.now },
    )
    const { tick, wake } = (controller as unknown as { object: ReturnType<typeof handlers> }).object
    const fire = (parameter: unknown) => tick(ctx, parameter)
    const send = (event: unknown) => wake(ctx, event)
    const drainLiveTick = () => {
      const next = liveQueue.shift()
      if (next === undefined) throw new Error('Expected a live queued tick')
      return next
    }
    const initial: ExecutionControllerTick = {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 7,
      sequence,
    }
    return {
      controls,
      privateState,
      cancelled,
      cancelledIds,
      liveQueue,
      sent,
      initial,
      fire,
      send,
      drainLiveTick,
    }
  }

  test('duplicate deadline attempt-0 failure preserves live retry under same-key Restate deduplication and allows ProtectionRelease takeover', async () => {
    const issuedAt = '2026-08-13T18:00:08.000Z'

    // Sub-path A: without ProtectionRelease, the preserved attempt-1 retry remains live and completes sequence 12.
    {
      const { controls, privateState, cancelled, liveQueue, sent, initial, fire, drainLiveTick } =
        sameKeyRecoveryFixture(12, issuedAt, 60_000)
      controls.invocationId = 'inv_early_wake'
      await fire(initial)
      expect(liveQueue).toHaveLength(1)
      const retry1 = liveQueue[0]!
      expect(retry1.idempotencyKey).toBe('bayn-execution-controller-7-12-1')
      expect(retry1.parameter).toMatchObject({ attempt: 1, issuedAt })
      expect(controls.state.pendingRetry).toEqual({
        sequence: 12,
        invocationId: retry1.invocationId,
        attempt: 1,
        issuedAt,
      })

      const sendsBeforeDuplicate = sent.length
      controls.invocationId = 'inv_deadline'
      await fire(initial)
      expect(cancelled).toEqual([])
      expect(sent).toHaveLength(sendsBeforeDuplicate)
      expect(liveQueue).toHaveLength(1)
      expect(liveQueue[0]!.invocationId).toBe(retry1.invocationId)
      expect(controls.state.pendingRetry).toEqual({
        sequence: 12,
        invocationId: retry1.invocationId,
        attempt: 1,
        issuedAt,
      })

      const liveRetry = drainLiveTick()
      controls.outcome = ExecutionControllerOutcome.Completed
      controls.invocationId = liveRetry.invocationId
      await fire(liveRetry.parameter)
      expect(controls.state.nextSequence).toBe(13)
      expect(controls.state.pendingRetry).toBeUndefined()
      expect(privateState.has('deadlineTick')).toBe(false)
    }

    // Sub-path B: ProtectionRelease takes over sequence 12, late attempt-0 preserves attempt 2, and sequence 13 is isolated.
    {
      const { controls, cancelled, cancelledIds, liveQueue, sent, initial, fire, send, drainLiveTick } =
        sameKeyRecoveryFixture(12, issuedAt, 60_000)
      controls.invocationId = 'inv_early_wake'
      await fire(initial)
      const retry1 = liveQueue[0]!

      controls.invocationId = 'inv_deadline'
      await fire(initial)
      expect(cancelled).toEqual([])
      expect(liveQueue).toHaveLength(1)
      expect(liveQueue[0]!.invocationId).toBe(retry1.invocationId)

      const proofId = 'a'.repeat(64)
      const cycleId = 'b'.repeat(64)
      await send({
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'ProtectionRelease',
        sourceRevision,
        eventId: proofId,
        proofId,
        cycleId,
        checkedAt: '2026-08-13T18:00:08.000Z',
      })
      expect(cancelled).toEqual([retry1.invocationId])
      expect(cancelledIds.has(retry1.invocationId)).toBe(true)
      expect(controls.state.pendingRetry).toBeUndefined()
      const immediate = drainLiveTick()
      expect(immediate.delay).toBe(0)
      expect(immediate.idempotencyKey).toBe(`bayn-execution-protection-wake-7-12-${proofId}`)
      expect(immediate.parameter).toEqual({
        schemaVersion: 'bayn.execution-controller-tick.v1',
        epoch: 7,
        sequence: 12,
        attempt: 1,
        issuedAt,
      })

      // Immediate attempt-1 fails -> enqueues live attempt-2 with distinct key.
      controls.invocationId = immediate.invocationId
      await fire(immediate.parameter)
      const retry2 = liveQueue[0]!
      expect(retry2.idempotencyKey).toBe('bayn-execution-controller-7-12-2')
      expect(retry2.invocationId).not.toBe(retry1.invocationId)
      expect(controls.state.pendingRetry).toEqual({
        sequence: 12,
        invocationId: retry2.invocationId,
        attempt: 2,
        issuedAt,
      })

      // Another late attempt-0 failure preserves live attempt-2 instead of cancelling it to re-send cancelled -1.
      const sendsBeforeLateAttempt0 = sent.length
      controls.invocationId = 'inv_deadline_late'
      await fire(initial)
      expect(cancelledIds.has(retry2.invocationId)).toBe(false)
      expect(sent).toHaveLength(sendsBeforeLateAttempt0)
      expect(liveQueue).toHaveLength(1)
      expect(liveQueue[0]!.invocationId).toBe(retry2.invocationId)
      expect(controls.state.pendingRetry?.attempt).toBe(2)

      // Completing sequence 12 clears pendingRetry so sequence 13 ProtectionRelease uses a normal sequence-13 wake.
      const liveRetry2 = drainLiveTick()
      controls.outcome = ExecutionControllerOutcome.Completed
      controls.invocationId = liveRetry2.invocationId
      await fire(liveRetry2.parameter)
      expect(controls.state.nextSequence).toBe(13)
      expect(controls.state.pendingRetry).toBeUndefined()

      const seq13ProofId = 'c'.repeat(64)
      await send({
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'ProtectionRelease',
        sourceRevision,
        eventId: seq13ProofId,
        proofId: seq13ProofId,
        cycleId,
        checkedAt: '2026-08-13T18:00:10.000Z',
      })
      const seq13Wake = drainLiveTick()
      expect(seq13Wake.idempotencyKey).toBe('bayn-execution-wake-7-13')
      expect(seq13Wake.parameter).toEqual({
        schemaVersion: 'bayn.execution-controller-tick.v1',
        epoch: 7,
        sequence: 13,
      })
    }
  })

  test('recovery retries, source catch-up probes, and RETIRE_ALL preserve same-key retry ownership', async () => {
    const issuedAt = '2026-08-13T18:00:08.000Z'
    const h1 = sha256('recovery-window-1')
    const h2 = sha256('recovery-window-2')

    // Preempted recovery window with pendingRetry at attempt 1.
    {
      const { controls, privateState, cancelled, cancelledIds, liveQueue, sent, initial, fire, send, drainLiveTick } =
        sameKeyRecoveryFixture(12, issuedAt, 60_000)
      privateState.delete('deadlineTick')
      privateState.set('recoveryWaiting', {
        sequence: 12,
        invocationId: 'inv_preempt_1',
        retryWindowHash: h1,
        preempted: true,
        issuedAt,
        recoveryWindow: 1,
      })
      controls.invocationId = 'inv_preempt_1'
      await fire({ ...initial, attempt: 0, issuedAt, retryWindowHash: h1, recoveryWindow: 1 })
      const recoveryRetry1 = liveQueue[0]!
      expect(recoveryRetry1.idempotencyKey).toBe(`bayn-execution-controller-7-12-recovery-${h1}-1`)
      expect(controls.state.pendingRetry).toEqual({
        sequence: 12,
        invocationId: recoveryRetry1.invocationId,
        attempt: 1,
        issuedAt,
        retryWindowHash: h1,
        recoveryWindow: 1,
      })

      // Duplicate recovery attempt-0 with same H1 preserves live recovery retry.
      const sendsBeforeDupRecovery = sent.length
      controls.invocationId = 'inv_preempt_1_dup'
      await fire({ ...initial, attempt: 0, issuedAt, retryWindowHash: h1, recoveryWindow: 1 })
      expect(cancelled).toEqual([])
      expect(sent).toHaveLength(sendsBeforeDupRecovery)
      expect(liveQueue).toHaveLength(1)
      expect(liveQueue[0]!.invocationId).toBe(recoveryRetry1.invocationId)

      // Stale non-recovery attempt-0 (retryWindowHash: undefined) preserves live recovery retry.
      controls.invocationId = 'inv_stale_normal'
      await fire(initial)
      expect(cancelled).toEqual([])
      expect(sent).toHaveLength(sendsBeforeDupRecovery)
      expect(liveQueue).toHaveLength(1)
      expect(liveQueue[0]!.invocationId).toBe(recoveryRetry1.invocationId)
      expect(controls.state.pendingRetry?.retryWindowHash).toBe(h1)

      // ProtectionRelease inside preempted recovery window takes over the preserved recovery retry immediately.
      const proofId = 'd'.repeat(64)
      const cycleId = 'e'.repeat(64)
      await send({
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'ProtectionRelease',
        sourceRevision,
        eventId: proofId,
        proofId,
        cycleId,
        checkedAt: '2026-08-13T18:00:09.000Z',
      })
      expect(cancelledIds.has(recoveryRetry1.invocationId)).toBe(true)
      const immediate = drainLiveTick()
      expect(immediate.delay).toBe(0)
      expect(immediate.idempotencyKey).toBe(`bayn-execution-protection-wake-7-12-${proofId}`)
      expect(immediate.parameter).toEqual({
        schemaVersion: 'bayn.execution-controller-tick.v1',
        epoch: 7,
        sequence: 12,
        attempt: 1,
        issuedAt,
        retryWindowHash: h1,
        recoveryWindow: 1,
      })
    }

    // Authoritative recovery tick H2 supersedes stale non-recovery pendingRetry because its key is distinct.
    {
      const { controls, privateState, cancelledIds, liveQueue, initial, fire } = sameKeyRecoveryFixture(
        12,
        issuedAt,
        60_000,
      )
      controls.invocationId = 'inv_normal_0'
      await fire(initial)
      const normalRetry1 = liveQueue[0]!
      expect(normalRetry1.idempotencyKey).toBe('bayn-execution-controller-7-12-1')

      privateState.delete('deadlineTick')
      privateState.set('recoveryWaiting', {
        sequence: 12,
        invocationId: 'inv_preempt_h2',
        retryWindowHash: h2,
        preempted: true,
        issuedAt,
        recoveryWindow: 2,
      })
      controls.invocationId = 'inv_preempt_h2'
      await fire({ ...initial, attempt: 0, issuedAt, retryWindowHash: h2, recoveryWindow: 2 })
      expect(cancelledIds.has(normalRetry1.invocationId)).toBe(true)
      expect(liveQueue).toHaveLength(1)
      expect(liveQueue[0]!.idempotencyKey).toBe(`bayn-execution-controller-7-12-recovery-${h2}-1`)
      expect(controls.state.pendingRetry).toEqual({
        sequence: 12,
        invocationId: liveQueue[0]!.invocationId,
        attempt: 1,
        issuedAt,
        retryWindowHash: h2,
        recoveryWindow: 2,
      })
    }

    // Source catch-up probe retries and exhaustion leave normal pendingRetry and recoveryWaiting intact.
    {
      const { controls, privateState, cancelled, liveQueue, initial, fire } = sameKeyRecoveryFixture(
        12,
        issuedAt,
        60_000,
      )
      controls.invocationId = 'inv_normal_0'
      await fire(initial)
      const normalRetry1 = liveQueue[0]!
      const waiting = {
        sequence: 12,
        invocationId: 'inv_recovery_wait',
        retryWindowHash: h1,
        preempted: false,
        issuedAt,
        recoveryWindow: 1,
      }
      privateState.set('recoveryWaiting', waiting)

      controls.invocationId = 'inv_source_probe'
      await fire({ ...initial, attempt: 0, sourceCatchUpRevision: sourceRevision })
      expect(cancelled).toEqual([])
      expect(liveQueue).toHaveLength(2)
      expect(liveQueue[1]!.idempotencyKey).toBe(`bayn-execution-controller-7-12-source-${sourceRevision}-1`)
      expect(controls.state.pendingRetry?.invocationId).toBe(normalRetry1.invocationId)
      expect(privateState.get('recoveryWaiting')).toEqual(waiting)

      controls.invocationId = 'inv_source_probe_last'
      await fire({ ...initial, attempt: lastAttempt, sourceCatchUpRevision: sourceRevision })
      expect(cancelled).toEqual([])
      expect(controls.state.pendingRetry?.invocationId).toBe(normalRetry1.invocationId)
      expect(privateState.get('recoveryWaiting')).toEqual(waiting)
    }

    // RETIRE_ALL on activate, rotate, and deactivate retires deadlineTick, recoveryTick, recoveryWaiting, and pendingRetry together.
    const baseState = (): ExecutionControllerState =>
      Result.getOrThrow(
        decodeExecutionControllerState({
          ...controllerStateFixture({ epoch: 7, initialSequence: 4, nextSequence: 12 }),
          pendingRetry: {
            sequence: 12,
            invocationId: 'inv_pending_retry',
            attempt: 1,
            issuedAt,
          },
        }),
      )
    for (const action of ['deactivate', 'rotate', 'activate'] as const) {
      let state: ExecutionControllerState | null = baseState()
      const privateKeys = new Map<string, unknown>([
        ['deadlineTick', 'inv_deadlineArmed'],
        ['recoveryTick', sha256('recovery-probe')],
        [
          'recoveryWaiting',
          {
            sequence: 12,
            invocationId: 'inv_recovery_waiting',
            retryWindowHash: h1,
            preempted: false,
            recoveryWindow: 1,
          },
        ],
      ])
      const cancelled: string[] = []
      const { object } = makeBaynExecutionController(
        {
          ...config,
          planHash: action === 'rotate' ? '8'.repeat(64) : config.planHash,
          sourceRevision: action === 'rotate' ? '9'.repeat(40) : config.sourceRevision,
        },
        {
          prepareActivation: () => Promise.resolve(),
          advance: () => Promise.reject(new Error('unexpected advance')),
          projectState: () => Promise.resolve(),
          log: () => Promise.resolve(),
        },
      ) as unknown as { object: ReturnType<typeof handlers> }
      const ctx = {
        key: controllerKey,
        get: async (key: string) => (key === 'controller' ? state : (privateKeys.get(key) ?? null)),
        set: (key: string, value: unknown) => {
          if (key === 'controller') state = Result.getOrThrow(decodeExecutionControllerState(value))
          else privateKeys.set(key, value)
        },
        clear: (key: string) => privateKeys.delete(key),
        run: async <A>(_name: string, fn: () => Promise<A>) => fn(),
        genericSend: () => undefined,
        invocation: (id: string) => ({ cancel: () => cancelled.push(String(id)) }),
        request: () => invocationRequest(`inv_${action}`),
      } as unknown as TestContext
      if (action === 'deactivate') {
        await object.deactivate(ctx, {
          schemaVersion: 'bayn.execution-controller-deactivation.v1',
          controllerKey,
          epoch: 7,
          planHash: config.planHash,
          sourceRevision: config.sourceRevision,
        })
      } else if (action === 'rotate') {
        await object.rotate(ctx, {
          schemaVersion: 'bayn.execution-controller-rotation.v1',
          deployment: {
            schemaVersion: 'bayn.execution-deployment-activation.v2',
            controllerKey,
            planHash: '8'.repeat(64),
            sourceRevision: '9'.repeat(40),
          },
          predecessor: {
            schemaVersion: 'bayn.execution-controller-deactivation.v1',
            controllerKey,
            epoch: 7,
            planHash: config.planHash,
            sourceRevision: config.sourceRevision,
          },
        })
      } else {
        state = { ...state, active: false, epoch: 8 }
        await object.activate(ctx, {
          schemaVersion: 'bayn.execution-controller-activation.v1',
          controllerKey,
          epoch: 8,
          firstSequence: 12,
          planHash: config.planHash,
          sourceRevision: config.sourceRevision,
        })
      }
      expect(cancelled).toContain('inv_deadlineArmed')
      expect(cancelled).toContain('inv_recovery_waiting')
      expect(cancelled).toContain('inv_pending_retry')
      expect(privateKeys.has('deadlineTick')).toBe(false)
      expect(privateKeys.has('recoveryTick')).toBe(false)
      expect(privateKeys.has('recoveryWaiting')).toBe(false)
      expect((state as unknown as { pendingRetry?: unknown }).pendingRetry).toBeUndefined()
    }
  })

  test('tick journals compact observationSummary and replays in-flight legacy full observations during rolling deploys', async () => {
    const completedAt = '2026-08-13T18:00:01.000Z'
    const nextWakeAt = '2026-08-13T18:00:31.000Z'
    const cycleId = '2'.repeat(64)
    const journaled: unknown[] = []
    const deliveries: Delivery[] = []
    let state: ExecutionControllerState = controllerStateFixture({
      lastBrokerSnapshotHash: '9'.repeat(64),
    })

    const object = controllerFixture(config, {
      advance: async () => ({
        completedAt,
        observation: {
          result: 'SUCCESS',
          observedAt: completedAt,
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'POST_MUTATION_RECONCILIATION',
          protectionReleaseCycleId: cycleId,
          positionMarks: [
            {
              entryId: '1'.repeat(64),
              symbol: 'NVDA',
              side: 'BUY',
              observedAt: completedAt,
              eventAt: completedAt,
              ingestedAt: completedAt,
              priceMicros: '100000000',
              oppositePriceMicros: '100010000',
              displayedShares: 100,
            },
          ],
        },
        outcome: {
          _tag: ExecutionControllerOutcome.Waiting,
          receiptHash: 'd'.repeat(64),
          nextDelayMs: 30_000,
          nextWakeAt,
        },
      }),
    })
    const ctx = mutableControllerContext(
      () => state,
      (next) => {
        state = next
      },
      {
        run: async (_name, action) => {
          const value = await action()
          journaled.push(value)
          return value
        },
        genericSend: (delivery) => {
          deliveries.push(delivery)
          return { invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_slim${deliveries.length}`)) }
        },
        request: () => invocationRequest('inv_slim_tick'),
      },
    )

    await object.tick(ctx, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence,
    })

    expect(journaled).toEqual([
      {
        completedAt,
        observationSummary: {
          schemaVersion: executionAdvanceObservationSummarySchemaVersion,
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'POST_MUTATION_RECONCILIATION',
          protectionReleaseCycleId: cycleId,
          hasHeldPositionEvidence: false,
          hasPositionMarks: true,
        },
        outcome: {
          _tag: ExecutionControllerOutcome.Waiting,
          receiptHash: 'd'.repeat(64),
          nextDelayMs: 30_000,
          nextWakeAt,
        },
      },
    ])
    expect(Buffer.byteLength(JSON.stringify(journaled[0]), 'utf8')).toBeLessThan(1024)
    expect(
      Buffer.byteLength(JSON.stringify((journaled[0] as { observationSummary: unknown }).observationSummary), 'utf8'),
    ).toBeLessThan(400)
    expect(deliveries).toContainEqual(
      expect.objectContaining({
        method: 'refresh',
        parameter: {
          sourceRevision,
          cycleId,
          supersededSnapshotHash: '9'.repeat(64),
          consistencyNotBeforeMs: Date.parse(completedAt) + 1_000,
        },
      }),
    )

    // Simulate rolling-deploy replay: ctx.run returns an already-journaled legacy full observation without calling runtime.advance.
    let legacyState: ExecutionControllerState = controllerStateFixture({
      lastBrokerSnapshotHash: '8'.repeat(64),
      lastProtectionRelease: {
        proofId: '3'.repeat(64),
        cycleId,
        checkedAt: completedAt,
        sequence: 4,
      },
    })
    const legacyDeliveries: Delivery[] = []
    const replayController = controllerFixture(config, {
      advance: async () => {
        throw new Error('replay must consume journaled step result without re-running advance')
      },
    })
    const replayCtx = mutableControllerContext(
      () => legacyState,
      (next) => {
        legacyState = next
      },
      {
        run: async () => ({
          completedAt,
          observation: {
            result: 'SUCCESS',
            observedAt: completedAt,
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'CLOSE_QUOTE_PENDING',
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: 'e'.repeat(64),
            nextDelayMs: 5_000,
            nextWakeAt,
          },
        }),
        genericSend: (delivery) => {
          legacyDeliveries.push(delivery)
          return {
            invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_legacy${legacyDeliveries.length}`)),
          }
        },
        request: () => invocationRequest('inv_legacy_replay'),
      },
    )

    await replayController.tick(replayCtx, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: legacyState.epoch,
      sequence: legacyState.nextSequence,
    })

    expect(legacyState.nextSequence).toBe(5)
    expect(legacyState.lastProtectionRelease).toEqual({
      proofId: '3'.repeat(64),
      cycleId,
      checkedAt: completedAt,
      sequence: 4,
    })
  })

  test('scopes rejected-cut freshness idempotency keys per sequence and retry attempt instead of deduplicating permanently on snapshot hash', async () => {
    const staleHash = 'a'.repeat(64)
    const completedAt = '2026-08-13T18:00:01.000Z'
    const nextWakeAt = '2026-08-13T18:00:02.000Z'
    let state: ExecutionControllerState = controllerStateFixture({
      epoch: 3,
      nextSequence: 10,
      lastBrokerSnapshotHash: staleHash,
    })
    const deliveries: Delivery[] = []
    const object = controllerFixture(
      config,
      {
        advance: async () => ({
          completedAt,
          observation: {
            result: 'FAILURE',
            operation: 'reconcile',
            failure: 'market-data',
            message: 'no admissible broker observation cut',
            observedAt: completedAt,
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Blocked,
            receiptHash: 'd'.repeat(64),
            nextDelayMs: 1_000,
            nextWakeAt,
          },
        }),
      },
      [],
      { currentTimeMillisUnsafe: () => Date.parse(completedAt) },
    )
    const ctx = mutableControllerContext(
      () => state,
      (next) => {
        state = next
      },
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        genericSend: (delivery: Delivery) => deliveries.push(delivery),
        request: () => ({ id: 'seq-reject', attemptCompletedSignal: new AbortController().signal }),
        date: { now: async () => Date.parse(completedAt) },
      },
    )
    await object.tick(ctx, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 3, sequence: 10 })
    await object.tick(ctx, { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 3, sequence: 11 })

    const freshnessKeys = deliveries
      .filter((delivery) => delivery.method === 'freshness')
      .map((delivery) => delivery.idempotencyKey)
    expect(freshnessKeys).toEqual([
      `broker-rejected:${sourceRevision}:${staleHash}:3:10`,
      `broker-rejected:${sourceRevision}:${staleHash}:3:11`,
    ])

    // Repeated pre-activation-reconciliation-failed attempts on the same sequence also get distinct keys.
    deliveries.length = 0
    const preActivationFailure = Object.assign(new Error('research capital pre-activation reconciliation failed'), {
      _tag: 'OperationalError',
      operation: 'capital-activation',
    })
    const failingObject = controllerFixture(
      config,
      {
        advance: async () => {
          throw preActivationFailure
        },
      },
      [],
      { currentTimeMillisUnsafe: () => Date.parse(completedAt) },
    )
    await failingObject.tick(ctx, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 3,
      sequence: 12,
      attempt: 0,
    })
    await failingObject.tick(ctx, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 3,
      sequence: 12,
      attempt: 1,
    })
    expect(
      deliveries.filter((delivery) => delivery.method === 'freshness').map((delivery) => delivery.idempotencyKey),
    ).toEqual([
      `broker-rejected:${sourceRevision}:${staleHash}:3:12:0`,
      `broker-rejected:${sourceRevision}:${staleHash}:3:12:1`,
    ])
  })
})

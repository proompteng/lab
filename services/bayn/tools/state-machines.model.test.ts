import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { Cause, Effect, Result } from 'effect'
import fc from 'fast-check'
import { initialTransition, transition, type AnyStateMachine, type EventFrom } from 'xstate'

import { stopReplaceTransactionMachine } from '@/src/broker/alpaca/client'
import { BrokerReadError, BrokerReadErrorKind } from '@/src/broker/alpaca/failures'
import { MutationOperation } from '@/src/broker/alpaca-mutations/model'
import { brokerConnectionMachine } from '@/src/broker/connection'
import { alpacaReadAttemptMachine, httpPoolHealthMachine } from '@/src/broker/alpaca/http'
import { brokerQuotaBudgetMachine } from '@/src/broker/alpaca/poll-budget'
import { snapshotHistoryCacheMachine } from '@/src/broker/alpaca/snapshot-cache'
import { brokerCaptureLifecycleMachine } from '@/src/composition/broker-observation-runtime'
import { kafkaProjectionEpochMachine } from '@/src/market-data/streaming/kafka'
import { workerIpcHintMachine } from '@/src/market-data/streaming/market-projection-worker'
import { nativeArrivalJournalMachine } from '@/src/market-data/streaming/native-arrival-journal'
import { projectionWorkerSupervisorMachine } from '@/src/market-data/streaming/worker'
import { runtimeAuthorityDriverMachine } from '@/src/composition/generation-cycle'
import { CycleState } from '@/src/cycle/model'
import { CycleOperationsCondition } from '@/src/cycle/observability'
import { cyclePassMachine } from '@/src/cycle/runner/pass-continuation'
import { cycleRecoveryMachine } from '@/src/cycle/runner/recovery-selection'
import { makeInitialCycle } from '@/src/cycle/store/decisions'
import { cycleMachine } from '@/src/cycle/transitions'
import { cachedBrokerStateFixture } from '@/src/execution/broker-state-cache.fixture'
import { brokerStateCacheMachine } from '@/src/execution/broker-state-cache'
import { authorityGenerationMachine } from '@/src/execution/capital-grant-algebra'
import {
  Authority,
  IntentState,
  KillState,
  ReconciliationStatus,
  RiskOutcome,
  TerminalOutcome,
} from '@/src/execution/contracts'
import {
  decideExecutionControllerActivation,
  decideExecutionControllerDeactivation,
  executionControllerMachine,
  type ExecutionControllerState,
} from '@/src/execution/controller'
import { controllerStatusMachine } from '@/src/execution/controller-status'
import { controllerWakeMachine } from '@/src/execution/controller-wake'
import { executionIntentMachine } from '@/src/execution/intents/lifecycle'
import { mutationPermissionMachine } from '@/src/execution/mutations/decisions'
import { mutationLedgerMachine } from '@/src/execution/mutations/lifecycle'
import { MutationEventType } from '@/src/execution/mutations/model'
import {
  alpacaEntryProtectionMethod,
  decidePositionProtection,
  positionProtectionMachine,
  type ProtectionOrderState,
} from '@/src/execution/position-protection'
import { protectionReleaseMachine } from '@/src/execution/protection-release'
import { protectionCancelMachine, submitTransmissionMachine } from '@/src/execution/runtime-program'
import { writerFenceTransactionMachine } from '@/src/execution/writer-fence'
import { be30EvaluationMachine } from '@/src/observe-composition/be30'
import { boundCyclePhaseMachine, multiCycleSchedulerMachine } from '@/src/observe-composition/cycle-scheduler-machines'
import {
  bracketLegStateMachine,
  multiSymbolProtectionCoordinatorMachine,
  type BracketLegObservation,
} from '@/src/observe-composition/multi-symbol-protection-machine'
import { mutationIntentBatchMachine } from '@/src/observe-composition/mutation-intent-interpreter'
import { preparedMutationMachine, type MutationAction } from '@/src/observe-composition/mutation-lifecycle'
import {
  reconciliationPreparationCacheMachine,
  recoveryDriverPassMachine,
} from '@/src/observe-composition/recovery-driver'
import { nativeJevFixture } from '@/src/jev/native.test-support'
import { buildLongStopTarget } from '@/src/observe-composition/position-protection.test-support'
import type { ReconciliationPassResult } from '@/src/reconciler'
import { capitalProjectionMachine, initialState, runtimeHealthMachine } from '@/src/runtime-state'
import { MarketChangeReason, marketChangedEventId } from '@/src/execution/events'
import { brokerObservationOwnerMachine } from '@/src/restate/restate-broker-observations'
import { controllerTickRetryMachine, deploymentActivationMachine } from '@/src/restate/restate-execution-controller'
import { marketHintPacerMachine } from '@/src/restate/restate-execution-server'
import { brokerContainmentMachine } from '@/src/reconciliation/broker-containment'
import { reconciliationPassMachine } from '@/src/reconciliation/broker-reconciler-program'
import {
  jevEntryObservationMachine,
  jevPositionManagementMachine,
  type JevBatchAdmissionKind,
  type JevEntryExpirationReason,
} from '@/src/jev/entry-observation-machine'
import { stagedInferenceBatchMachine } from '@/src/jev/staged-inference-batch-machine'
import { closingDecisionSourceMachine } from '@/src/observe-composition/closing-decision-source-machine'
import { xenonPrewarmMachine } from '@/src/observe-composition/xenon-prewarm-machine'
import { inferenceEvaluateMachine, inferenceWatchMachine } from '@/src/restate/inference-machines'
import { xenonSessionPhaseMachine } from '@/src/strategy/xenon-intraday-core/session-phase-machine'
import { valkeyConnectionCacheMachine } from '@/src/valkey-cache-machine'
import {
  intradayShadowSessionMachine,
  scorecardRefreshMachine,
  v4ShadowSessionMachine,
  v4ShadowTicketMachine,
  type V4ShadowExitReasonKind,
} from '@/tools/multi-account-daily-sleeves/shadow-machines'
import { persistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import { TargetPlanStatus, TargetPlanReason, blockedTargetPlanReasons } from '@/src/target-planner/model'

import { checkFiniteModel, modelKey } from './check-finite-model'
import { baynMachines } from './statechart-inventory'
import { account, at, brokerProbes, hash, mutationAuthorities, mutationEvent } from './submission-model-fixtures'

type ChartSnapshot<M extends AnyStateMachine> = ReturnType<M['getInitialSnapshot']>
type Alphabet<M extends AnyStateMachine> =
  | readonly EventFrom<M>[]
  | ((state: ChartSnapshot<M>) => readonly EventFrom<M>[])
const tested = new Set<AnyStateMachine>()
const chart = <M extends AnyStateMachine>(
  machine: M,
  options: {
    readonly seeds?: readonly ChartSnapshot<M>[]
    readonly events: Alphabet<M>
    readonly recovered?: readonly ChartSnapshot<M>['value'][]
    readonly rehydrate?: (before: ChartSnapshot<M>, event: EventFrom<M>, after: ChartSnapshot<M>) => ChartSnapshot<M>
    readonly check?: (before: ChartSnapshot<M>, event: EventFrom<M>, after: ChartSnapshot<M>) => void
  },
) => {
  tested.add(machine)
  test(`${machine.id}: exhaustive transitions, recovery and adversarial replays`, () => {
    const logic: AnyStateMachine = machine
    const [initial, actions] = initialTransition(logic)
    assert.equal(actions.length, 0)
    const seeds = [initial as ChartSnapshot<M>, ...(options.seeds ?? [])]
    const covered = new Set<ReturnType<M['getTransitionData']>[number]>()
    const visited = new Set<ChartSnapshot<M>['value']>()
    const events = (state: ChartSnapshot<M>) =>
      typeof options.events === 'function' ? options.events(state) : options.events
    const step = (before: ChartSnapshot<M>, event: EventFrom<M>) => {
      if (before.status !== 'done') {
        for (const edge of machine.getTransitionData(before, event)) covered.add(edge)
      }
      const [result, executable] = transition(logic, before, event)
      const raw = result as ChartSnapshot<M>
      assert.equal(executable.length, 0, `${machine.id} must not perform I/O`)
      if (before.status === 'done') assert.equal(raw, before, 'terminal decision accepted a replay')
      options.check?.(before, event, raw)
      const after = options.rehydrate?.(before, event, raw) ?? raw
      visited.add(after.value)
      return after
    }
    for (const state of seeds) visited.add(state.value)
    checkFiniteModel({
      seeds,
      key: (state) => modelKey([state.value, state.context]),
      events,
      step,
      recovered: (state) => state.status === 'done' || options.recovered?.includes(state.value) === true,
    })
    for (const node of [machine.root, ...Object.values(machine.states)]) {
      if (node !== machine.root) assert(visited.has(node.key), `unexplored state ${node.id}`)
      for (const transitions of node.transitions.values()) {
        for (const edge of transitions)
          assert(covered.has(edge), `unexplored branch ${node.id} / ${edge.eventType} / ${modelKey(edge.guard)}`)
      }
    }
    fc.assert(
      fc.property(fc.nat(), fc.array(fc.nat(), { minLength: 16, maxLength: 40 }), (start, sequence) => {
        let state = seeds[start % seeds.length]!
        for (const index of sequence) {
          const available = events(state)
          state = step(state, available[index % available.length]!)
        }
      }),
      { seed: 16618, numRuns: 1024 },
    )
  })
}

test('every chart in the Bayn lifecycle inventory is model checked', () => {
  assert.deepEqual(tested, new Set(baynMachines))
})

const bools = [false, true] as const
const protectedStop = buildLongStopTarget((_bid, stop) => ({ bidPrice: stop - 0.03, askPrice: stop + 0.03 }))
const { draft } = nativeJevFixture()
const document = await Effect.runPromise(persistenceDocumentFixture)
const opened = draft.window.submissionOpenAt
const pending = makeInitialCycle(draft, opened)
const active = { ...pending, state: CycleState.Active }
const bound = { ...active, bindings: { decisionHash: document.contentHash } }
const noLongerUnused = { ...active, bindings: { snapshotId: hash('a') } }
const times = [new Date(Date.parse(opened) - 1).toISOString(), opened, draft.window.submissionCutoffAt]

chart(cycleMachine, {
  events: (state) => {
    const types = ['ACTIVATE', 'BIND_DECISION', 'COMPLETE', 'NO_TRADE', 'BLOCK'] as const
    return types.flatMap((type) =>
      [...times, new Date(Date.parse(opened) + 60_000).toISOString()].flatMap((observedAt) =>
        [pending, bound].map((cycle) => ({ type, cycle: { ...cycle, state: state.value }, observedAt })),
      ),
    )
  },
  check: (before, event, after) => {
    if (after.matches(CycleState.Completed) && before !== after) assert(event.cycle.bindings.decisionHash)
  },
})
chart(cyclePassMachine, {
  events: [{ type: 'ACTIVATED' }, { type: 'DECISION_BOUND' }, { type: 'DISCOVERED_EXISTING' }, { type: 'RETURN' }],
})

const observe = (
  cycle: typeof pending | undefined,
  observedAt = opened,
  strategyProtocolHash = draft.identity.strategyProtocolHash,
) =>
  ({
    type: 'OBSERVE',
    evidence: {
      cycle,
      observedAt,
      strategyProtocolHash,
      accountId: draft.identity.accountId,
      cycleBindingId: draft.identity.qualificationRunId,
    },
  }) as const
const blockedDocument = {
  ...document,
  targetPlan: {
    ...document.targetPlan,
    status: TargetPlanStatus.Blocked,
    reason: blockedTargetPlanReasons[0],
    intentTargets: [] as const,
  },
} satisfies typeof document
chart(cycleRecoveryMachine, {
  events: [
    observe(undefined),
    observe(pending),
    observe(bound),
    observe(noLongerUnused),
    observe(active, new Date(Date.parse(opened) + 60_000).toISOString()),
    observe(noLongerUnused, times[0]),
    observe(noLongerUnused, draft.window.submissionCutoffAt),
    observe(noLongerUnused, opened, hash('f')),
    { ...observe(active), evidence: { ...observe(active).evidence, decisionDocument: document } },
    { type: 'VERIFY_DECISION', document },
    {
      type: 'VERIFY_DECISION',
      document: {
        ...document,
        targetPlan: {
          ...document.targetPlan,
          status: TargetPlanStatus.NoTrade,
          reason: TargetPlanReason.TargetsSatisfied,
          intentTargets: [] as const,
        },
      },
    },
    { type: 'VERIFY_DECISION', document: blockedDocument },
  ],
})

const intentEvents = [
  ...Object.values(RiskOutcome).map((outcome) => ({ type: 'RISK_DECIDED' as const, outcome })),
  { type: 'START_SUBMIT' },
  { type: 'START_CANCEL' },
  { type: 'IDENTIFIED' },
  { type: 'SUBMIT_UNKNOWN' },
  { type: 'SUBMIT_REJECTED' },
  ...(['SUBMIT_ACCEPTED', 'RECOVERY_CONFIRMED'] as const).flatMap((type) =>
    [undefined, ...Object.values(TerminalOutcome)].map((terminalOutcome) => ({ type, terminalOutcome })),
  ),
] as const satisfies readonly EventFrom<typeof executionIntentMachine>[]
chart(executionIntentMachine, {
  events: intentEvents,
  check: (before, event, after) => {
    if (event.type === 'START_SUBMIT' && before !== after) assert.equal(before.value, IntentState.Approved)
  },
})
const ledgerEvents = Object.values(MutationEventType).map((type) => ({ type }))
chart(mutationLedgerMachine, {
  events: ledgerEvents,
  recovered: ['Unreserved', MutationEventType.RecoveryFound],
  check: (before, event, after) => {
    if (event.type === MutationEventType.SubmitStarted && before !== after) assert(before.matches('Unreserved'))
  },
})
const durable = [
  undefined,
  ...Object.values(MutationEventType).flatMap((eventType) =>
    Object.values(MutationOperation).flatMap((operation) =>
      bools.map((identified) => mutationEvent(operation, eventType, identified)),
    ),
  ),
]
const dispatchEvents = (
  ['SUBMIT', 'CANCEL', 'RECOVER_SUBMIT', 'RECOVER_CANCEL'] as const satisfies readonly MutationAction[]
).flatMap((action) =>
  durable.flatMap((existing) =>
    [hash('a'), hash('b')].map((intentId) => ({ type: 'DISPATCH' as const, action, intentId, existing })),
  ),
)
chart(preparedMutationMachine, {
  events: [
    ...dispatchEvents,
    ...ledgerEvents.map(({ type: eventType }) => ({ type: 'SETTLE' as const, eventType })),
    ...[IntentState.Terminal, IntentState.IoStarted].flatMap((intentState) =>
      durable.flatMap((submit) =>
        [
          undefined,
          mutationEvent(MutationOperation.Cancel, MutationEventType.CancelStarted),
          mutationEvent(MutationOperation.Cancel, MutationEventType.RecoveryFound),
          mutationEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        ].map((cancel) => ({
          type: 'OBSERVE' as const,
          intentState,
          cancel,
          submit,
        })),
      ),
    ),
  ],
  check: (before, event, after) => {
    if (before.matches('Inspect') && after.matches('StartSubmit'))
      assert(event.type === 'DISPATCH' && event.action === 'SUBMIT' && event.existing === undefined)
  },
})

const commonBinding = { controllerKey: hash('a'), planHash: hash('b'), sourceRevision: 'c'.repeat(40) }
const activation = {
  ...commonBinding,
  schemaVersion: 'bayn.execution-controller-activation.v1',
  epoch: 1,
  firstSequence: 1,
} as const
const deployment = { ...commonBinding, schemaVersion: 'bayn.execution-deployment-activation.v2' } as const
const deactivation = { ...commonBinding, schemaVersion: 'bayn.execution-controller-deactivation.v1', epoch: 1 } as const
const controllerSnapshot = (row: ExecutionControllerState) =>
  executionControllerMachine.resolveState({
    value: row.active ? 'Active' : 'Inactive',
    context: { row, tickDisposition: 'Ignored' },
  })
chart(executionControllerMachine, {
  events: [
    ...[1, 2].flatMap((epoch) => [
      { type: 'ACTIVATE' as const, request: { ...activation, epoch } },
      { type: 'DEACTIVATE' as const, request: { ...deactivation, epoch } },
    ]),
    { type: 'ACTIVATE', request: { ...activation, planHash: hash('0') } },
    { type: 'DEACTIVATE', request: { ...deactivation, planHash: hash('0') } },
    {
      type: 'CHECK_ROTATION_REPLAY',
      request: {
        schemaVersion: 'bayn.execution-controller-rotation.v1',
        deployment,
        predecessor: { ...deactivation, epoch: 1 },
      },
    },
    { type: 'ROTATE_DEPLOYMENT', request: { ...deployment, sourceRevision: 'd'.repeat(40) } },
    ...(['TICK', 'COMPLETE'] as const).flatMap((type) =>
      [1, 2, 0].flatMap((epoch) =>
        [1, 0, 2].flatMap((sequence) =>
          [commonBinding.sourceRevision, 'd'.repeat(40)].map((workerSourceRevision) => ({
            type,
            workerSourceRevision,
            tick: { schemaVersion: 'bayn.execution-controller-tick.v1' as const, epoch, sequence },
          })),
        ),
      ),
    ),
  ],
  recovered: ['Inactive', 'Uninitialized'],
  rehydrate: (before, event, raw) => {
    const { row } = before.context
    // The machine returns a decision. Activation/deactivation commit the row outside the chart.
    if (event.type === 'ACTIVATE' && raw.matches('Active') && before.can(event))
      return controllerSnapshot(Result.getOrThrow(decideExecutionControllerActivation(row, event.request)).state)
    if (event.type === 'DEACTIVATE' && raw.matches('Inactive') && before.can(event))
      return controllerSnapshot(Result.getOrThrow(decideExecutionControllerDeactivation(row, event.request)).state)
    return raw
  },
  check: (before, event, after) => {
    if (event.type !== 'TICK' && event.type !== 'COMPLETE') return
    const row = before.context.row
    const owns =
      row?.active === true &&
      row.epoch === event.tick.epoch &&
      row.nextSequence === event.tick.sequence &&
      row.sourceRevision === event.workerSourceRevision
    assert.equal(event.type === 'TICK' ? after.context.tickDisposition === 'Advance' : before.can(event), owns)
  },
})
chart(controllerWakeMachine, {
  events: bools.flatMap((scheduled) =>
    bools.flatMap((suppressed) =>
      bools.flatMap((gated) => {
        const state = {
          nextSequence: 1,
          ...(scheduled ? { wakeScheduledSequence: 1 } : {}),
          ...(suppressed ? { marketDataWakeSuppressed: true as const } : {}),
          ...(gated ? { marketEligibleAt: at } : {}),
        }
        return [
          ...bools.map((marketData) => ({ type: 'HINT' as const, marketData, state })),
          ...[-1, 0, 1].map((offset) => ({ type: 'CHECK_TIME' as const, nowMs: Date.parse(at) + offset, state })),
        ]
      }),
    ),
  ),
})
const status = {
  schemaVersion: 1,
  controllerKey: commonBinding.controllerKey,
  planHash: commonBinding.planHash,
  epoch: 1,
  active: true,
  nextSequence: 1,
} as const
chart(controllerStatusMachine, {
  events: [
    { type: 'COMMITTED', status },
    ...[null, status, { ...status, epoch: 2 }, { ...status, planHash: hash('f') }].map((stored) => ({
      type: 'READ_BACK' as const,
      stored,
      candidate: status,
    })),
  ],
})

const ready = initialState({})
const available = { status: 'AVAILABLE', checkedAt: at, error: null } as const
chart(runtimeHealthMachine, {
  seeds: [runtimeHealthMachine.resolveState({ value: 'FAILED' })],
  recovered: ['READY'],
  events: [
    { type: 'PROBE', failures: [] },
    { type: 'PROBE', failures: ['disconnected'] },
    { type: 'SERVE_READY', runtime: ready },
    {
      type: 'SERVE_READY',
      runtime: {
        ...ready,
        status: 'READY',
        cycle: { ...ready.cycle, condition: CycleOperationsCondition.Waiting },
        health: {
          ...ready.health,
          dependencies: {
            postgresql: available,
            signal: available,
            tigerBeetle: available,
            cycle: available,
            cycleRunner: available,
          },
        },
      },
    },
  ],
})
chart(capitalProjectionMachine, {
  recovered: ['Realized'],
  events: [
    { type: 'UNAVAILABLE', observation: { _tag: 'Pending', requestHash: null, reason: 'PREPARATION_FAILED' } },
    {
      type: 'VERIFIED',
      observation: {
        _tag: 'Realized',
        requestHash: hash('a'),
        generationHash: hash('b'),
        grant: 'Research',
        scope: 'Standing',
      },
    },
  ],
})
chart(authorityGenerationMachine, {
  seeds: (['Observe', 'Execution'] as const).map((value) =>
    authorityGenerationMachine.resolveState({ value, context: { currentHash: hash('a') } }),
  ),
  events: (['REGISTER_OBSERVE', 'ACTIVATE_GRANT'] as const).flatMap((type) =>
    ['a', 'b'].map((version) => ({ type, generationHash: hash(version) })),
  ),
})
chart(brokerConnectionMachine, { events: brokerProbes, recovered: ['Usable'] })
chart(brokerContainmentMachine, {
  events: [
    Cause.interrupt(1),
    ...bools.map((retryable) =>
      Cause.fail(
        new BrokerReadError({
          operation: 'account',
          kind: BrokerReadErrorKind.Transport,
          retryable,
          message: 'disconnected',
        }),
      ),
    ),
    Cause.die(new Error('defect')),
  ].map((cause) => ({ type: 'PASS_FAILED', cause })),
})

const plan = protectedStop.plan
const armed = {
  _tag: 'Armed',
  intentId: hash('a'),
  method: 'BRACKET',
  quantityAtoms: 1_000_000_000n,
  stopPriceMicros: BigInt(plan.levels.stopPriceMicros),
  stopLimitPriceMicros: BigInt(plan.levels.stopLimitPriceMicros),
  profitLimitPriceMicros: BigInt(plan.levels.profitLimitPriceMicros),
} as const satisfies ProtectionOrderState
const observedOrders: readonly ProtectionOrderState[] = [
  { _tag: 'Absent' },
  { _tag: 'Overlapping' },
  { _tag: 'Unknown', intentId: hash('a') },
  { _tag: 'Canceling', intentId: hash('a') },
  { _tag: 'Orphaned', intentId: hash('a'), bracketOwner: true },
  armed,
  { ...armed, stopPriceMicros: 1n },
]
const protectionEvents = observedOrders.flatMap((protection) =>
  [0n, -1n, 1_000_000_000n, 500_000_000n, BigInt(plan.maximumQuantityAtoms) + 1n].flatMap((exposure) =>
    bools.flatMap((exitDue) =>
      bools.map((working) => {
        const observedAt = '2026-09-04T14:30:32.000Z'
        return {
          type: 'OBSERVE' as const,
          exposure,
          method: alpacaEntryProtectionMethod(plan.levels.symbol, exposure, observedAt),
          facts: {
            plan,
            entry: working ? { _tag: 'Working' as const, intentId: hash('b') } : { _tag: 'Settled' as const },
            quantityAtoms: exposure,
            protection,
            observedAt,
            exitDue,
            fillAnchored: true,
          },
        }
      }),
    ),
  ),
)
const [warmArmed] = protectionEvents.filter(
  (event) =>
    event.facts.protection === armed &&
    !event.facts.exitDue &&
    event.facts.entry._tag === 'Settled' &&
    event.exposure === armed.quantityAtoms,
)
if (warmArmed === undefined) throw new Error('expected exact armed coverage')
chart(positionProtectionMachine, {
  seeds: observedOrders.map(({ _tag }) => positionProtectionMachine.resolveState({ value: _tag })),
  events: (state) => [
    ...bools.map((due) => ({ type: 'CHECK_LOOKUP' as const, due })),
    ...protectionEvents.filter(({ facts }) => facts.protection._tag === state.value),
    ...(state.matches('Armed')
      ? [
          { ...warmArmed, facts: { ...warmArmed.facts, exitTarget: protectedStop.target } },
          {
            ...warmArmed,
            facts: { ...warmArmed.facts, fillAnchored: false, protection: { ...armed, stopPriceMicros: 1n } },
          },
        ]
      : []),
    ...(state.matches('Absent')
      ? [
          {
            ...warmArmed,
            method: 'APPLICATION' as const,
            facts: {
              ...warmArmed.facts,
              protection: { _tag: 'Absent' as const },
              observedAt: '2026-09-04T12:30:32.000Z',
            },
          },
          {
            ...warmArmed,
            facts: {
              ...warmArmed.facts,
              protection: { _tag: 'Absent' as const },
              minimumProtectionQuantityAtoms: warmArmed.exposure + 1n,
            },
          },
        ]
      : []),
  ],
  check: (before, event, after) => {
    if (event.type !== 'OBSERVE' || before.status === 'done') return
    if (after.matches('ArmOco') || after.matches('ArmStop') || after.matches('LiquidateResidual')) {
      const action = decidePositionProtection(event.facts)
      assert(action._tag === 'Arm' || action._tag === 'Liquidate')
      assert(action.quantityAtoms > 0n && action.quantityAtoms <= BigInt(plan.maximumQuantityAtoms))
      assert.equal(event.facts.protection._tag, 'Absent')
      assert.equal(event.facts.entry._tag, 'Settled')
    }
  },
})
chart(protectionReleaseMachine, {
  events: bools.flatMap((a) => [
    { type: 'DECODE_READBACK' as const, valid: a },
    ...bools.flatMap((b) => [
      { type: 'CHECK_GROUP' as const, brokerGroup: a, unchanged: b },
      { type: 'CHECK_ACCOUNT' as const, fresh: a, unchanged: b },
      ...bools.map((c) => ({ type: 'CHECK_BASIS' as const, cancelBound: a, postedInventory: b, knownGroup: c })),
    ]),
  ]),
})

const first = cachedBrokerStateFixture(account)
const nextAt = new Date(Date.parse(at) + 1).toISOString()
chart(brokerStateCacheMachine, {
  recovered: ['Reconciled', 'Consumed'],
  events: [
    { type: 'RECONCILED', cached: first },
    { type: 'RECONCILED', cached: { ...first, version: { ...first.version, reconciliationId: hash('8') } } },
    {
      type: 'RECONCILED',
      cached: { ...first, version: { ...first.version, reconciledAt: nextAt, reconciliationId: hash('9') } },
    },
    { type: 'REJECTED', reason: 'account' },
    { type: 'REJECTED', reason: 'inexact', cut: first.version },
    { type: 'INVALIDATE' },
    ...[0, -1, 1, 1_000, Infinity, NaN].flatMap((maximumAgeMs) =>
      [at, nextAt, 'invalid'].map((observedAt) => ({ type: 'TAKE' as const, observedAt, maximumAgeMs })),
    ),
  ],
  // Consumed is a safe park until a strictly newer cut arrives.
  check: (_, __, state) => {
    assert.equal('cached' in state.context.evidence, state.matches('Reconciled'))
  },
})
chart(mutationPermissionMachine, {
  events: mutationAuthorities.flatMap((authority) => [
    { type: 'CANCEL' as const, authority },
    ...bools.map((closeOnly) => ({ type: 'SUBMIT' as const, authority, closeOnly })),
  ]),
  check: (before, event, after) => {
    if (!before.matches('Checking') || event.type !== 'SUBMIT') return
    if (after.matches('Trading') || after.matches('RecoveryClose')) {
      assert.equal(event.authority.maximum, Authority.Execution)
      assert.notEqual(event.authority.reason, 'operator hold')
    }
  },
})
chart(submitTransmissionMachine, { events: [{ type: 'AUTHORIZED' }, { type: 'FAILED' }] })

const baseBracketFacts: BracketLegObservation = {
  openLegCount: 2,
  hasOpenStop: true,
  hasOpenProfit: true,
  parentNotFilled: false,
  hasRawOpenLegs: true,
  rawProfitHeld: false,
  rawAllOpenLegsHeld: false,
  rawLegPendingCancel: false,
  rawLegPendingReplace: false,
  rawLegNonActivePending: false,
  normalizedProfitPending: false,
}
chart(bracketLegStateMachine, {
  events: [
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, openLegCount: 0, hasOpenStop: false, hasOpenProfit: false } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, rawProfitHeld: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, parentNotFilled: true, rawAllOpenLegsHeld: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, parentNotFilled: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, rawLegPendingCancel: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, rawLegPendingReplace: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, rawLegNonActivePending: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, hasRawOpenLegs: false, normalizedProfitPending: true } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, hasOpenStop: false } },
    { type: 'CLASSIFY', facts: { ...baseBracketFacts, hasOpenProfit: false } },
    { type: 'CLASSIFY', facts: baseBracketFacts },
  ],
  check: (before, event, after) => {
    if (before.status === 'done') return
    if (after.matches('WorkingPair')) {
      assert(event.facts.openLegCount > 0)
      assert(event.facts.hasOpenStop && event.facts.hasOpenProfit)
      assert(!event.facts.parentNotFilled && !event.facts.rawProfitHeld)
      assert(
        !event.facts.rawLegPendingCancel && !event.facts.rawLegPendingReplace && !event.facts.rawLegNonActivePending,
      )
    }
  },
})

const tEarly = at
const tLate = nextAt
chart(multiSymbolProtectionCoordinatorMachine, {
  events: [
    { type: 'RECOVER_MUTATION', candidate: { id: 'r1', symbol: 'AAPL', subRank: 0 } },
    { type: 'CANCEL_WORKING', candidate: { id: 'c1', symbol: 'AAPL', subRank: 0 } },
    {
      type: 'LIQUIDATE',
      candidate: {
        id: 'l1',
        symbol: 'AAPL',
        subRank: 0,
        liquidationUrgency: 0,
        deadlineAt: tEarly,
        hasExitTarget: true,
      },
    },
    {
      type: 'LIQUIDATE',
      candidate: {
        id: 'l2',
        symbol: 'MSFT',
        subRank: 0,
        liquidationUrgency: 8,
        liquidationRequired: true,
      },
    },
    {
      type: 'ARM_OR_CANCEL_PROTECTION',
      candidate: { id: 'p0', symbol: 'AAPL', subRank: 0 },
    },
    {
      type: 'ARM_OR_CANCEL_PROTECTION',
      candidate: { id: 'p2', symbol: 'MSFT', subRank: 2 },
    },
    {
      type: 'WAIT',
      candidate: { id: 'w0', symbol: 'AAPL', subRank: 0 },
    },
    {
      type: 'WAIT',
      candidate: { id: 'w1', symbol: 'MSFT', subRank: 1, deadlineAt: tEarly },
    },
    {
      type: 'WAIT',
      candidate: { id: 'w2', symbol: 'NVDA', subRank: 1, deadlineAt: tLate },
    },
    { type: 'FINALIZE' },
  ],
  check: (before, event, after) => {
    if (before.matches('Liquidate') && (event.type === 'WAIT' || event.type === 'ARM_OR_CANCEL_PROTECTION')) {
      assert(after.matches('Liquidate'), 'Wait or Arm must never drop Liquidate')
    }
    if (before.matches('RecoverMutation') && event.type !== 'FINALIZE') {
      assert(after.matches('RecoverMutation'), 'Nothing may preempt RecoverMutation')
    }
  },
})

chart(be30EvaluationMachine, {
  events: [
    ...bools.map((eligible) => ({ type: 'PRECONDITIONS_EVALUATED' as const, eligible })),
    ...bools.map((freshEvidence) => ({ type: 'EXCURSION_EVALUATED' as const, freshEvidence })),
    ...bools.flatMap((expired) =>
      bools.map((commandReady) => ({ type: 'COMMAND_EVALUATED' as const, expired, commandReady })),
    ),
    ...bools.flatMap((expired) => bools.map((aborted) => ({ type: 'DISPATCH_EVALUATED' as const, expired, aborted }))),
  ],
  check: (before, event, after) => {
    if (before.status !== 'done' && after.matches('Triggered')) {
      assert(before.matches('Dispatching'))
      assert(event.type === 'DISPATCH_EVALUATED' && !event.expired && !event.aborted)
    }
  },
})

chart(boundCyclePhaseMachine, {
  events: [
    ...bools.flatMap((closeDue) =>
      bools.flatMap((entryRequiresCloseOnlyContainment) =>
        bools.map((hasPerLegClosure) => ({
          type: 'START' as const,
          closeDue,
          entryRequiresCloseOnlyContainment,
          hasPerLegClosure,
        })),
      ),
    ),
    ...(['Execute', 'Complete', 'WaitOrBlock'] as const).map((outcome) => ({
      type: 'ENTRY_DRAIN_RESULT' as const,
      outcome,
    })),
    ...(['Execute', 'Ready', 'Complete', 'WaitOrReconcile'] as const).flatMap((outcome) =>
      bools.flatMap((hasCommittedClosure) =>
        [undefined, false, true].map((needsLiquidation) => ({
          type: 'PROTECTION_RESULT' as const,
          outcome,
          hasCommittedClosure,
          ...(needsLiquidation === undefined ? {} : { needsLiquidation }),
        })),
      ),
    ),
    ...(['Close', 'LegSettled', 'CompleteOrBlock', 'Wait'] as const).map((outcome) => ({
      type: 'CLOSURE_RESULT' as const,
      outcome,
    })),
    ...(['Execute', 'WaitForClose', 'Terminalize', 'Wait'] as const).map((outcome) => ({
      type: 'ENTRY_STEP_RESULT' as const,
      outcome,
    })),
    ...(['Execute', 'CompleteOrBlock', 'Wait'] as const).map((outcome) => ({
      type: 'CLOSE_STEP_RESULT' as const,
      outcome,
    })),
  ],
  check: (before, _event, after) => {
    if (before.context.closeDue) {
      assert(!after.matches('ReturnHeld'), 'closeDue=true must never downgrade to ReturnHeld (JEV_POSITION_HELD)')
    }
  },
})

chart(multiCycleSchedulerMachine, {
  events: [
    { type: 'BOUND_ACTIONABLE', id: 'a1' },
    ...bools.flatMap((concurrentRecovery) => [
      {
        type: 'BOUND_WAITING' as const,
        concurrentRecovery,
        candidate: { id: 'bw-low', urgencyTier: 3, deadlineAt: tLate, holdWakeAt: tEarly },
      },
      {
        type: 'BOUND_WAITING' as const,
        concurrentRecovery,
        candidate: { id: 'bw-high', urgencyTier: 0, deadlineAt: tEarly },
      },
    ]),
    { type: 'BOUND_HELD', candidate: { id: 'bh-early', holdWakeAt: tEarly } },
    { type: 'BOUND_HELD', candidate: { id: 'bh-none' } },
    { type: 'BOUND_SCAN_DONE' },
    ...bools.flatMap((hasExpiredUnbound) =>
      bools.flatMap((hasActiveUnbound) =>
        bools.flatMap((concurrentMode) =>
          bools.map((mutationCapable) => ({
            type: 'SELECT_UNBOUND' as const,
            hasExpiredUnbound,
            hasActiveUnbound,
            concurrentMode,
            mutationCapable,
          })),
        ),
      ),
    ),
  ],
  check: (before, event, after) => {
    if (before.matches('EvaluatingUnbound') && event.type === 'SELECT_UNBOUND' && event.hasExpiredUnbound) {
      assert(after.matches('TerminalizeExpiredUnbound'), 'Expired unbound cycles must never be stranded')
    }
  },
})

chart(recoveryDriverPassMachine, {
  recovered: ['Idle'],
  events: [
    { type: 'BEGIN_PASS' },
    { type: 'UNFINISHED_STEP' },
    { type: 'PROTECTION_RELEASE_STEP' },
    { type: 'EXPIRED_ENTRY_STEP' },
    { type: 'PREFLIGHT_STEP' },
    { type: 'ADVANCE_CYCLES_STEP' },
    { type: 'COMPUTE_DEADLINE' },
    { type: 'INTERRUPT' },
    { type: 'RESET' },
    { type: 'CONSUME_TIMEOUT' },
  ],
  check: (before, event, after) => {
    if (event.type === 'INTERRUPT' && !before.matches('Idle')) {
      assert.equal(after.value, 'Idle')
      assert.equal(after.context.interruptedInPreflight, before.matches('PreflightReconciling'))
    }
    if (event.type === 'RESET' || event.type === 'CONSUME_TIMEOUT' || event.type === 'BEGIN_PASS') {
      if (before !== after) assert.equal(after.context.interruptedInPreflight, false)
    }
  },
})

chart(deploymentActivationMachine, {
  events: [
    ...(['Activate', 'Rotate'] as const).flatMap((transition) => [
      { type: 'PREFLIGHT_DECIDED' as const, transition, maximumBrokerCycles: 2, maximumPollAttempts: 2 },
      { type: 'PREFLIGHT_DECIDED' as const, transition, maximumBrokerCycles: 0, maximumPollAttempts: 1 },
    ]),
    { type: 'PREFLIGHT_FAILED' },
    { type: 'BROKER_READY' },
    { type: 'BROKER_CYCLE_EXHAUSTED' },
    { type: 'BROKER_OBSERVATION_FAILED' },
    ...bools.flatMap((predecessorUnchanged) =>
      bools.map((successorActivated) => ({
        type: 'PREDECESSOR_CHECKED' as const,
        predecessorUnchanged,
        successorActivated,
      })),
    ),
    { type: 'PREDECESSOR_CHECK_FAILED' },
    { type: 'TRANSITION_APPLIED' },
    { type: 'TRANSITION_FAILED' },
    ...(['Completed', 'Superseded', 'Inactive', 'InconsistentSequence', 'AwaitingState', 'AwaitingPass'] as const).map(
      (progress) => ({ type: 'PASS_POLLED' as const, progress }),
    ),
  ],
  check: (before, event, after) => {
    if (
      before.matches('CheckingPredecessor') &&
      event.type === 'PREDECESSOR_CHECKED' &&
      !event.predecessorUnchanged &&
      event.successorActivated
    ) {
      assert(after.matches('Superseded'))
    }
    if (after.matches('AwaitingBrokerReady')) {
      assert(after.context.brokerCycles < after.context.maximumBrokerCycles)
    }
  },
})

chart(controllerTickRetryMachine, {
  recovered: ['Idle'],
  events: [
    { type: 'ACTIVATE_FRESH' },
    { type: 'ROTATE_FRESH' },
    { type: 'DEACTIVATE' },
    { type: 'ARM_RECOVERY_PROBE', recoveryHash: hash('1') },
    { type: 'ARM_RECOVERY_PROBE', recoveryHash: hash('2') },
    ...(['ForeignSourceCatchUp', 'ForeignBinding', 'Inactive', 'StaleEpoch', 'StaleSequence'] as const).flatMap(
      (reason) =>
        ([undefined, hash('1'), hash('2')] as const).map((retryWindowHash) => ({
          type: 'TICK_DROPPED' as const,
          reason,
          ...(retryWindowHash === undefined ? {} : { retryWindowHash }),
        })),
    ),
    ...[0, 2].flatMap((attempt) =>
      bools.flatMap((isSourceCatchUp) =>
        ([undefined, hash('1'), hash('2')] as const).map((retryWindowHash) => ({
          type: 'TICK_FAILED' as const,
          attempt,
          maximumAttempts: 3,
          isSourceCatchUp,
          ...(retryWindowHash === undefined ? {} : { retryWindowHash }),
        })),
      ),
    ),
    { type: 'TICK_COMPLETED' },
    { type: 'TICK_COMPLETED', nextDeadlineTickId: 'inv_1' },
  ],
  check: (_before, event, after) => {
    assert.equal(
      after.matches('RecoveryProbeArmed') || after.matches('DeadlineAndRecoveryProbeArmed'),
      after.context.recoveryTickHash !== undefined,
    )
    assert.equal(
      after.matches('DeadlineArmed') || after.matches('DeadlineAndRecoveryProbeArmed'),
      after.context.deadlineTickId !== undefined,
    )
    if (event.type === 'DEACTIVATE') assert(after.matches('Idle'))
    if (event.type === 'TICK_COMPLETED') assert.equal(after.context.recoveryTickHash, undefined)
  },
})

chart(brokerObservationOwnerMachine, {
  recovered: ['Idle'],
  events: [
    { type: 'RECONCILE', notificationId: hash('1') },
    { type: 'RECONCILE', notificationId: hash('2') },
    { type: 'FRESHNESS_DUE' },
    { type: 'MUTATION_REFRESH' },
    { type: 'START_ACTIVATE' },
    { type: 'START_CAPTURE' },
    { type: 'POLL_PUBLISHED' },
    { type: 'QUOTA_WAIT', allowInlineSleep: false },
    { type: 'QUOTA_WAIT', allowInlineSleep: true },
    { type: 'POLL_UNAVAILABLE' },
  ],
  check: (before, event, after) => {
    assert(after.context.quotaWaitRetries <= after.context.maximumQuotaWaitRetries)
    if (before.matches('CapturingWithDirtyRequeue') && event.type === 'POLL_PUBLISHED') {
      assert(after.matches('CaptureScheduled'))
      assert.equal(after.context.pendingNotificationId, before.context.dirtyNotificationId)
      assert.equal(after.context.dirtyNotificationId, undefined)
    }
  },
})

const matchingAuthority = {
  schemaVersion: 'bayn.paper-authority.v1' as const,
  generationHash: first.version.authorityGenerationHash,
  maximum: Authority.Execution,
  effective: Authority.Execution,
  kill: KillState.Clear,
  version: first.version.authorityVersion,
  updatedAt: at,
}
const mismatchedAuthority = { ...matchingAuthority, version: matchingAuthority.version + 1 }
const cachedReconciliation: ReconciliationPassResult = {
  report: {
    reconciliation: {
      ...first.state.reconciliation,
      status: ReconciliationStatus.Exact,
    },
    metrics: {
      brokerPollAgeMs: 0,
      oldestUnknownMutationAgeMs: 0,
      cashDifferenceMicros: '0',
      positionDifferenceMicros: '0',
      equityDifferenceMicros: '0',
      accountingExact: true,
      discrepancyCount: 0,
    },
  },
  brokerState: first.state,
  riskContext: {
    tradingDate: '2026-09-04',
    authority: matchingAuthority,
    authorityObservedAt: at,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: '0',
    dayStartEquityMicros: first.state.account.equityMicros,
    peakEquityMicros: first.state.account.equityMicros,
  },
}
chart(reconciliationPreparationCacheMachine, {
  recovered: ['ConfirmedFresh'],
  events: [
    { type: 'SEED_PREFLIGHT', result: cachedReconciliation },
    { type: 'CONSUME_PREFLIGHT', authority: matchingAuthority },
    { type: 'CONSUME_PREFLIGHT', authority: mismatchedAuthority },
    { type: 'USE_FOR_PRICING' },
    { type: 'REFRESH_SUCCEEDED', result: cachedReconciliation },
    { type: 'REFRESH_FAILED' },
    { type: 'INVALIDATE' },
  ],
  check: (_, __, after) => {
    const hasCached = after.matches('PreflightFresh') || after.matches('ConfirmedFresh')
    assert.equal(after.context.cached !== undefined, hasCached)
  },
})

chart(writerFenceTransactionMachine, {
  events: [
    { type: 'PERMIT_ACQUIRED' },
    { type: 'CONNECTION_RESERVED' },
    { type: 'BEGAN' },
    { type: 'BEGIN_INTERRUPTED' },
    { type: 'BEGIN_FAILED' },
    { type: 'LOCK_ACQUIRED' },
    { type: 'FINALIZE' },
    { type: 'COMMIT' },
    { type: 'FAILED' },
    { type: 'DONE' },
  ],
  check: (before, event, after) => {
    if (before.matches('Beginning') && event.type === 'BEGIN_FAILED') assert.equal(after.value, 'Closed')
    if (before.matches('Beginning') && event.type === 'BEGIN_INTERRUPTED') assert.equal(after.value, 'RollingBack')
  },
})

chart(reconciliationPassMachine, {
  events: [
    { type: 'SNAPSHOT_READ' },
    { type: 'COMMITTED' },
    { type: 'TRADING_DAY_CHANGED' },
    { type: 'SAME_DAY' },
    { type: 'DAY_ROLLED_OVER' },
    { type: 'RETRY_SUCCEEDED' },
    { type: 'RETRY_TRADING_DAY_CHANGED' },
    { type: 'FAILED' },
  ],
  check: (before, event, after) => {
    if (before.matches('RetryingPostCommitRollover') && event.type === 'RETRY_TRADING_DAY_CHANGED') {
      assert.equal(after.value, 'Completed')
    }
  },
})

chart(runtimeAuthorityDriverMachine, {
  recovered: ['ObserveHeld', 'ObserveActive', 'ExecutionMutation', 'ExecutionCloseOnly'],
  events: [
    { type: 'AUTHORITY_CHANGED' },
    { type: 'HOLD_CONFIRMED' },
    { type: 'RESTRICTED_OR_CHANGED' },
    { type: 'HELD' },
    { type: 'CONTINUE' },
    { type: 'BEGIN_SETTLEMENT' },
    { type: 'SETTLED_AND_ROLLED_OVER' },
    { type: 'SETTLEMENT_WAITING' },
    { type: 'REARM' },
    { type: 'BOUND_OBSERVE_HELD' },
    { type: 'BOUND_OBSERVE_ACTIVE' },
    { type: 'BOUND_EXECUTION_MUTATION' },
    { type: 'BOUND_EXECUTION_CLOSE_ONLY' },
    { type: 'REBIND_FAILED' },
    { type: 'REARMED_EXECUTION_MUTATION' },
    { type: 'DEFERRED_CLOSE_ONLY' },
    { type: 'REARM_FAILED' },
  ],
  check: (before, event, after) => {
    if (before.matches('Rearming') && event.type === 'DEFERRED_CLOSE_ONLY') {
      assert.equal(after.value, 'ExecutionCloseOnly')
    }
  },
})

chart(protectionCancelMachine, {
  events: [
    { type: 'NOT_ELIGIBLE' },
    { type: 'ACCEPTED_DURABLE' },
    { type: 'NEW_COMMAND' },
    { type: 'VERIFY_WORKING_ORDER' },
    { type: 'PENDING_UNKNOWN' },
    { type: 'READBACK_SUCCEEDED' },
    { type: 'READBACK_FAILED' },
    { type: 'CANCEL_RETURNED' },
    { type: 'CANCEL_FAILED' },
    { type: 'RECEIPT_ACCEPTED' },
    { type: 'RECEIPT_PENDING_UNKNOWN' },
    { type: 'RECEIPT_FAILED' },
  ],
  check: (before, event, after) => {
    if (before.matches('VerifyingWorkingOrder') && event.type === 'READBACK_FAILED') {
      assert.equal(after.value, 'PendingUnknown')
    }
  },
})

chart(stopReplaceTransactionMachine, {
  events: [
    { type: 'REQUEST_VALID' },
    { type: 'PATCH_ACCEPTED' },
    { type: 'READBACK_COMPLETED' },
    { type: 'LINEAGE_VERIFIED' },
    { type: 'FAILED' },
  ],
})

const baseRecoveryScan = {
  type: 'RECOVERY_SCAN' as const,
  hasDueRecovery: false,
  hasBackoffRecovery: false,
  gateBlocked: false,
  hasDuePending: false,
  hasBackoffPending: false,
  preCommitWait: false,
}
const baseInspectPending = {
  type: 'INSPECT_PENDING' as const,
  drainOpenOrders: false,
  profitDeadlineReached: false,
  entryBasketFailed: false,
  entryPartialFill: false,
  entryExpired: false,
  boundaryCrossed: false,
}
const baseFinishBatch = {
  type: 'FINISH_BATCH' as const,
  drainOpenOrders: false,
  pendingIntentFound: false,
  unsuccessfulIntentFound: false,
  unsuccessfulAwaitingRecovery: false,
  hasDeferredExpiration: false,
  phaseCompleted: false,
}
chart(mutationIntentBatchMachine, {
  events: [
    { ...baseRecoveryScan, hasDueRecovery: true, hasBackoffRecovery: true },
    { ...baseRecoveryScan, hasBackoffRecovery: true },
    { ...baseRecoveryScan, gateBlocked: true, hasDuePending: true, hasBackoffPending: true },
    { ...baseRecoveryScan, gateBlocked: true, hasBackoffPending: true },
    { ...baseRecoveryScan, gateBlocked: true },
    { ...baseRecoveryScan, preCommitWait: true },
    baseRecoveryScan,
    { type: 'COMMITTED' },
    { ...baseInspectPending, entryBasketFailed: true },
    baseInspectPending,
    { type: 'RECOVER_DUE' },
    { type: 'SUBMIT_ADMITTED' },
    { ...baseFinishBatch, drainOpenOrders: true },
    { ...baseFinishBatch, pendingIntentFound: true },
    { ...baseFinishBatch, unsuccessfulIntentFound: true, unsuccessfulAwaitingRecovery: true },
    { ...baseFinishBatch, unsuccessfulIntentFound: true },
    { ...baseFinishBatch, hasDeferredExpiration: true },
    { ...baseFinishBatch, phaseCompleted: true },
    baseFinishBatch,
  ],
  check: (before, event, after) => {
    if (before.matches('ScanningRecovery') && event.type === 'RECOVERY_SCAN') {
      if (event.hasDueRecovery) assert.equal(after.value, 'Executing')
      if (!event.hasDueRecovery && !event.hasBackoffRecovery && event.gateBlocked && event.hasDuePending) {
        assert.equal(after.value, 'Executing')
      }
    }
    if (before.matches('InspectingBatch') && event.type === 'INSPECT_PENDING' && event.entryBasketFailed) {
      assert.equal(after.value, 'Executing')
    }
  },
})

const pacerProducerId = '11111111-1111-4111-8111-111111111111'
const pacerDataEvent = {
  schemaVersion: 'bayn.execution-wakeup.v1' as const,
  _tag: 'MarketChanged' as const,
  sourceRevision: commonBinding.sourceRevision,
  producerId: pacerProducerId,
  sequence: 1,
  reason: MarketChangeReason.Data,
  eventId: marketChangedEventId(pacerProducerId, 1),
}
chart(marketHintPacerMachine, {
  recovered: ['Idle'],
  events: [1, 2].flatMap((generation) => [
    { type: 'SEND_CONTROL' as const, generation },
    { type: 'CONTROL_SUCCEEDED' as const, generation },
    { type: 'CONTROL_FAILED' as const, generation },
    ...[0, 250].flatMap((nowMs) => [
      { type: 'SEND_DATA' as const, generation, event: pacerDataEvent, nowMs },
      { type: 'FLUSH_WAKE' as const, generation, nowMs },
      ...(['forwarded', 'suppressed', 'deferred', undefined] as const).flatMap((ackWake) =>
        [0, 250].map((paceDelayMs) => ({
          type: 'DATA_ACK' as const,
          generation,
          event: pacerDataEvent,
          ackWake,
          paceDelayMs,
          nowMs,
        })),
      ),
      ...bools.map((retryable) => ({
        type: 'DATA_FAILED' as const,
        generation,
        event: pacerDataEvent,
        retryable,
        retryDelayMs: 250,
        nowMs,
      })),
    ]),
  ]),
  check: (before, event, after) => {
    if (
      before.matches('Sending') &&
      (event.type === 'DATA_ACK' || event.type === 'DATA_FAILED') &&
      event.generation !== before.context.generation
    ) {
      assert.deepEqual(after.value, before.value)
      assert.deepEqual(after.context, before.context)
    }
    if (before.matches('Idle') && (event.type === 'DATA_ACK' || event.type === 'DATA_FAILED')) {
      assert(after.matches('Idle'))
      assert.equal(after.context.wakeAtMs, 0)
    }
  },
})

chart(kafkaProjectionEpochMachine, {
  recovered: ['Ready'],
  events: [
    { type: 'START_EPOCH' },
    { type: 'BOOTSTRAP_DEADLINE_SET', deadlineAtMs: 5_000 },
    { type: 'BOOTSTRAPPED' },
    { type: 'CAUGHT_UP' },
    { type: 'ROTATE_CAPTURE' },
    { type: 'INVALIDATE' },
    { type: 'CLOSE_EPOCH' },
    { type: 'EPOCH_CLOSED', ownerClosing: false },
    { type: 'EPOCH_CLOSED', ownerClosing: true },
    { type: 'RETRY_ELAPSED' },
    { type: 'OWNER_CLOSE' },
  ],
  check: (_before, _event, after) => {
    if (after.matches('Ready')) assert.equal(after.context.bootstrapDeadlineAtMs, null)
  },
})

chart(projectionWorkerSupervisorMachine, {
  recovered: ['Ready'],
  events: [{ type: 'READY' }, { type: 'WORKER_FAILED' }, { type: 'STOP' }, { type: 'STOPPED' }],
  check: (before, _event, after) => {
    if (before.matches('Stopping')) assert(!after.matches('Ready') && !after.matches('Restarting'))
  },
})

chart(workerIpcHintMachine, {
  recovered: ['Idle'],
  events: [
    { type: 'SEND', eventId: 'evt-1' },
    { type: 'SEND', eventId: 'evt-2' },
    { type: 'ACK', eventId: 'evt-1' },
    { type: 'ACK', eventId: 'evt-2' },
    { type: 'TIMEOUT' },
    { type: 'RESET' },
  ],
  check: (before, event, after) => {
    if (after.matches('Idle') || after.matches('TimedOut')) assert.equal(after.context.pendingEventId, null)
    if (before.matches('AwaitingAck') && event.type === 'ACK' && event.eventId !== before.context.pendingEventId) {
      assert(after.matches('AwaitingAck'))
    }
  },
})

chart(nativeArrivalJournalMachine, {
  events: [{ type: 'BEGIN_CLOSE' }, { type: 'DRAINED_FOR_END' }, { type: 'END_CONFIRMED' }, { type: 'FAIL' }],
  check: (before, _event, after) => {
    if (before.matches('Stopped')) assert(after.matches('Stopped'))
    if (before.matches('Incomplete')) assert(after.matches('Incomplete'))
    if (!before.matches('Ending') && !before.matches('Stopped')) assert(!after.matches('Stopped'))
  },
})

chart(brokerQuotaBudgetMachine, {
  recovered: ['OpenWindow'],
  events: [
    { type: 'BEGIN_CAPTURE', nowMs: 0, nextWindowId: 1 },
    { type: 'BEGIN_CAPTURE', nowMs: 60_000, nextWindowId: 0 },
    { type: 'BEGIN_CAPTURE', nowMs: 60_600, nextWindowId: 1 },
    { type: 'RESERVE', nowMs: 0, nextWindowId: 1, pacedUntilMs: 600 },
    { type: 'RESERVE', nowMs: 60_000, nextWindowId: 1, pacedUntilMs: 60_600 },
    ...[0, 1].flatMap((windowId) => [
      {
        type: 'OBSERVE' as const,
        windowId,
        observation: {
          nowMs: 0,
          status: 200,
          reportedLimit: 200,
          remaining: 52,
          windowEndsAtMs: 60_000,
          retryAtMs: 0,
          requestCostMs: 600,
        },
        quotaResetAtMs: 0,
        pacedUntilMs: 600,
      },
      {
        type: 'OBSERVE' as const,
        windowId,
        observation: {
          nowMs: 60_000,
          status: 200,
          reportedLimit: 200,
          remaining: 199,
          windowEndsAtMs: 120_000,
          retryAtMs: 0,
          requestCostMs: 600,
        },
        quotaResetAtMs: 0,
        pacedUntilMs: 60_000,
      },
      {
        type: 'OBSERVE' as const,
        windowId,
        observation: {
          nowMs: 60_000,
          status: 200,
          reportedLimit: 200,
          remaining: 190,
          windowEndsAtMs: 120_000,
          retryAtMs: 0,
          requestCostMs: 600,
        },
        quotaResetAtMs: 0,
        pacedUntilMs: 60_600,
      },
      {
        type: 'OBSERVE' as const,
        windowId,
        observation: {
          nowMs: 0,
          status: 429,
          reportedLimit: 200,
          remaining: 0,
          windowEndsAtMs: 60_000,
          retryAtMs: 60_000,
          requestCostMs: 600,
        },
        quotaResetAtMs: 60_000,
        pacedUntilMs: 600,
      },
    ]),
    { type: 'EXTERNAL_BACKOFF', nowMs: 0, quotaResetAtMs: 60_000 },
    { type: 'EXTERNAL_BACKOFF', nowMs: 60_000, quotaResetAtMs: 0 },
  ],
  check: (before, event, after) => {
    if (event.type === 'OBSERVE' && event.windowId !== before.context.windowId) {
      assert.deepEqual(after.context, before.context)
      assert.equal(after.value, before.value)
    }
    if (
      event.type === 'OBSERVE' &&
      event.windowId === before.context.windowId &&
      before.context.headroom !== undefined &&
      event.observation.windowEndsAtMs > before.context.headroom.resetAtMs &&
      event.observation.status === 200 &&
      event.observation.remaining !== undefined
    ) {
      assert.equal(after.context.headroom?.remaining, event.observation.remaining)
    }
  },
})

chart(snapshotHistoryCacheMachine, {
  recovered: ['Cold', 'Warm'],
  events: [
    ...bools.map((generationContinuous) => ({ type: 'START_CAPTURE' as const, generationContinuous })),
    { type: 'REUSE_VALIDATED' },
    ...bools.map((feeVersionChanged) => ({ type: 'HISTORY_CHANGED' as const, feeVersionChanged })),
    { type: 'FEES_VERIFIED' },
    { type: 'CAPTURE_SETTLED' },
    { type: 'CAPTURE_FAILED' },
    { type: 'RESET' },
  ],
  check: (before, event, after) => {
    if (after.matches('Cold')) assert.equal(after.context.hasVerifiedFees, false)
    if (before.matches('Warm') && event.type === 'START_CAPTURE' && !event.generationContinuous) {
      assert.equal(after.context.hasVerifiedFees, false)
    }
  },
})

chart(brokerCaptureLifecycleMachine, {
  events: [
    { type: 'BEGIN_CLAIM' },
    { type: 'CLAIM_RESERVED' },
    { type: 'CLAIM_QUOTA_WAIT' },
    { type: 'CLAIM_UNAVAILABLE' },
    { type: 'PACE_READY' },
    { type: 'TICKET_EXPIRED' },
    { type: 'CAPTURE_SUCCEEDED' },
    ...bools.map((resetPool) => ({ type: 'CAPTURE_FAILED' as const, resetPool })),
    { type: 'CAPTURE_ABORTED' },
    { type: 'PUBLISH_SUCCEEDED' },
    { type: 'PUBLISH_INVALIDATED' },
    { type: 'PUBLISH_FAILED' },
    { type: 'TICKET_FAILED' },
    { type: 'POOL_RESET_DONE' },
    { type: 'POOL_RESET_TIMED_OUT' },
  ],
  check: (before, event, after) => {
    if (before.matches('Capturing') && event.type === 'CAPTURE_FAILED') {
      assert(after.matches('FailingTicket'))
    }
  },
})

chart(alpacaReadAttemptMachine, {
  events: [
    ...bools.flatMap((transient) =>
      bools.flatMap((quotaBackoff) =>
        bools.flatMap((budgetRemaining) =>
          [0, 1, 2].map((maxRetries) => ({
            type: 'RESPONSE' as const,
            transient,
            quotaBackoff,
            maxRetries,
            budgetRemaining,
          })),
        ),
      ),
    ),
    ...bools.flatMap((budgetRemaining) =>
      [0, 1, 2].map((maxRetries) => ({
        type: 'HEADER_STALL_SPLIT' as const,
        maxRetries,
        budgetRemaining,
      })),
    ),
    ...bools.flatMap((transient) =>
      bools.flatMap((budgetRemaining) =>
        [0, 1, 2].map((maxRetries) => ({
          type: 'TRANSPORT_ERROR' as const,
          transient,
          maxRetries,
          budgetRemaining,
        })),
      ),
    ),
    { type: 'DEADLINE_EXCEEDED' },
  ],
  check: (before, event, after) => {
    if (
      before.matches('PrimaryAttempt') &&
      event.type === 'TRANSPORT_ERROR' &&
      event.transient &&
      before.context.retriesUsed < event.maxRetries &&
      event.budgetRemaining
    ) {
      assert(after.matches('IsolatedRetry'))
      assert.equal(after.context.stallSplitUsed, false)
    }
  },
})

chart(httpPoolHealthMachine, {
  recovered: ['PrimaryHealthy', 'IsolatedActive'],
  events: [
    { type: 'ENSURE_ISOLATED' },
    { type: 'ISOLATED_SUCCEEDED' },
    { type: 'ISOLATED_STALLED' },
    { type: 'REBUILD_ISOLATED' },
    { type: 'CLOSE' },
  ],
})

chart(stagedInferenceBatchMachine, {
  events: [
    { type: 'READY_COMMIT_STARTED' },
    { type: 'READY_COMMIT_FINISHED' },
    { type: 'STAGE1_DRAINED' },
    { type: 'NON_READY_FLUSH_STARTED' },
    { type: 'BATCH_COMPLETED' },
    { type: 'BATCH_ABORTED' },
  ],
  check: (before, event, after) => {
    if (before.status !== 'done' && after.matches('Completed')) {
      assert(before.matches('FlushingNonReady') && event.type === 'BATCH_COMPLETED')
    }
  },
})

chart(closingDecisionSourceMachine, {
  events: [
    { type: 'BUDGET_COMPUTED' },
    { type: 'ARCHIVE_PLANNED' },
    { type: 'ARCHIVE_AWAITING_DATA' },
    { type: 'FALLBACK_ELIGIBLE' },
    { type: 'FALLBACK_INELIGIBLE' },
    { type: 'FALLBACK_PLANNED' },
    { type: 'FALLBACK_AWAITING_RECONCILIATION' },
    { type: 'FALLBACK_AWAITING_DATA' },
  ],
  check: (before, event, after) => {
    if (before.status !== 'done' && after.matches('AwaitingReconciliation')) {
      assert(before.matches('ReadingReconciledMark') && event.type === 'FALLBACK_AWAITING_RECONCILIATION')
    }
  },
})

chart(xenonPrewarmMachine, {
  recovered: ['Idle', 'VerifiedForSession'],
  events: [
    { type: 'PRIOR_SESSION_SETTLING' },
    { type: 'WARMED_BEFORE_WINDOW' },
    { type: 'ENTER_PREOPEN_VERIFY' },
    { type: 'VERIFIED_FOR_SESSION' },
    { type: 'VERIFY_FAILED_AT_OPEN' },
    { type: 'SESSION_ROLLED' },
  ],
  check: (before, event, after) => {
    if (event.type === 'SESSION_ROLLED' && !before.matches('Idle')) {
      assert(after.matches('Idle'))
    }
  },
})

chart(inferenceEvaluateMachine, {
  events: [
    { type: 'STATUS_PENDING' },
    { type: 'DEADLINE_ELAPSED' },
    { type: 'STATUS_FINALIZED' },
    { type: 'PENDING_RETRY_EXHAUSTED' },
    { type: 'INVALID_DISPATCH' },
  ],
  check: (before, event, after) => {
    if (before.matches('WaitingDeadline') && event.type !== 'DEADLINE_ELAPSED') {
      assert(after.matches('WaitingDeadline'))
    }
  },
})

chart(inferenceWatchMachine, {
  events: [
    { type: 'WORK_OBSERVED' },
    { type: 'WATCH_INACTIVE' },
    { type: 'DISPATCHED_AND_RESCHEDULED' },
    { type: 'WATCH_FAILED' },
  ],
  check: (before, event, after) => {
    if (before.status !== 'done' && after.matches('Stopped')) {
      assert(before.matches('Watching') && event.type === 'WATCH_INACTIVE')
    }
  },
})

chart(xenonSessionPhaseMachine, {
  recovered: ['SessionClosed'],
  events: [
    { type: 'SESSION_STARTED' },
    { type: 'BAR0_SCORED' },
    { type: 'OPENING_F1_FIRED' },
    { type: 'OPENING_F3_W1A_FIRED' },
    { type: 'OPENING_FLAT' },
    { type: 'W1B_EVALUATED' },
    { type: 'MIDDAY_P2_SINGLE_SHOT' },
    { type: 'MIDDAY_ROLLING_CHECKPOINT' },
    { type: 'SESSION_ENDED' },
  ],
  check: (before, event, after) => {
    if (before.matches('OpeningF3W1aActive')) {
      assert(!after.matches('MiddayP2Completed') && !after.matches('MiddayRollingReady'))
    }
    if (before.matches('MiddayP2Completed') && event.type !== 'SESSION_ENDED') {
      assert(after.matches('MiddayP2Completed'))
    }
  },
})

chart(valkeyConnectionCacheMachine, {
  recovered: ['Ready', 'Disconnected'],
  events: [
    { type: 'CONNECT_REQUESTED' },
    { type: 'CONNECTED' },
    { type: 'COMMAND_STARTED' },
    { type: 'WAIT_REPLICA_ACK' },
    { type: 'COMMAND_SUCCEEDED' },
    { type: 'REPLICA_ACK_TIMEOUT_IDLE_WIRE' },
    { type: 'TRANSPORT_OR_WIRE_BROKEN' },
    { type: 'SOCKET_DESTROYED' },
  ],
  check: (before, event, after) => {
    if (before.matches('AwaitingReplicaAck') && event.type === 'REPLICA_ACK_TIMEOUT_IDLE_WIRE') {
      assert(after.matches('Ready'))
    }
    if (before.matches('DegradedSocket') && event.type !== 'SOCKET_DESTROYED') {
      assert(after.matches('DegradedSocket'))
    }
  },
})

chart(v4ShadowSessionMachine, {
  recovered: ['SessionSealed'],
  events: [
    { type: 'WINDOW_SELECTED' },
    { type: 'WARMUP_DUE' },
    { type: 'BASELINE_WARMED' },
    { type: 'PENDING_CUT_FOUND' },
    { type: 'PENDING_CUT_SETTLED' },
    { type: 'TICK_DUE' },
    { type: 'TICK_PRODUCED_CUT' },
    { type: 'NO_MORE_TICKS' },
    { type: 'CLOSE_REACHED' },
    { type: 'AUDIT_COMPLETED' },
  ],
  check: (before, event, after) => {
    if (before.matches('SessionSealed') && event.type !== 'WINDOW_SELECTED') {
      assert(after.matches('SessionSealed'))
    }
  },
})

const v4ExitReasons: readonly V4ShadowExitReasonKind[] = [
  'PROFIT_TARGET',
  'PROTECTIVE_STOP',
  'OPPOSITE_BAND',
  'TIMED_FLATTEN',
]
chart(v4ShadowTicketMachine, {
  events: [
    { type: 'ENTRY_FILLED' },
    { type: 'ENTRY_UNFILLED_AUDIT_ONLY' },
    ...v4ExitReasons.map((reason) => ({ type: 'TRIGGER_EXIT' as const, reason })),
    { type: 'EXIT_SETTLED' },
  ],
  check: (before, event, after) => {
    if (before.matches('PendingEntry')) {
      assert(!after.matches('ExitTriggeredAwaitingQuote') && !after.matches('Closed'))
    }
    if (before.matches('ExitTriggeredAwaitingQuote') && event.type === 'TRIGGER_EXIT') {
      assert(after.matches('ExitTriggeredAwaitingQuote'))
    }
  },
})

chart(intradayShadowSessionMachine, {
  recovered: ['Sealed'],
  events: [
    { type: 'WINDOW_SELECTED' },
    { type: 'WARMED' },
    { type: 'PENDING_CUT_FOUND' },
    { type: 'PENDING_SETTLED' },
    { type: 'CUT_RECORDED' },
    { type: 'CLOSE_REACHED' },
    { type: 'AUDIT_COMPLETED' },
  ],
  check: (before, event, after) => {
    if (before.matches('Sealed') && event.type !== 'WINDOW_SELECTED') {
      assert(after.matches('Sealed'))
    }
  },
})

chart(scorecardRefreshMachine, {
  events: [
    { type: 'ARM' },
    { type: 'SAME_SESSION_MANUAL_REBIND' },
    { type: 'REFRESH_FAILED_RETRYABLE' },
    { type: 'REFRESH_SUCCEEDED' },
    { type: 'REFRESH_EXHAUSTED' },
    { type: 'DISPLACED' },
  ],
  check: (before, event, after) => {
    if (before.matches('Exhausted') && event.type !== 'ARM') {
      assert(after.matches('Exhausted'))
    }
  },
})

const jevAdmissionKinds: readonly JevBatchAdmissionKind[] = [
  'DeferredToDurableWorker',
  'ClaimedForLocalEvaluation',
  'AlreadyCompleted',
]
const jevExpirationReasons: readonly JevEntryExpirationReason[] = [
  'AdmissionWindowExpired',
  'BatchValidityExpired',
  'ResumedBatchMismatch',
]
chart(jevEntryObservationMachine, {
  events: [
    { type: 'RESUMED_COMPLETED_BATCH' },
    ...bools.flatMap((batchConsumed) =>
      jevExpirationReasons.flatMap((reason) => [
        { type: 'RESUMED_BATCH_EXPIRED' as const, batchConsumed, reason },
        { type: 'BATCH_EXPIRED' as const, batchConsumed, reason },
      ]),
    ),
    { type: 'ADMISSION_WINDOW_EXPIRED' },
    { type: 'NO_ELIGIBLE_CANDIDATE' },
    ...jevAdmissionKinds.map((admissionKind) => ({ type: 'BATCH_ADMITTED' as const, admissionKind })),
    { type: 'DISPATCH_DEFERRED' },
    { type: 'DISPATCH_LOCAL_EVALUATION' },
    { type: 'USE_ALREADY_COMPLETED' },
    { type: 'DEFERRED_RESULT_READY' },
    { type: 'DEFERRED_RESULT_NO_ENTRY' },
    { type: 'EVALUATION_COMPLETED' },
    { type: 'EVALUATION_NO_ENTRY' },
    ...bools.map((windowOpen) => ({ type: 'START_FRESH_OBSERVATION' as const, windowOpen })),
    { type: 'OBSERVATION_WINDOW_CLOSED' },
  ],
  check: (before, event, after) => {
    if (before.matches('Expired') && before.context.batchConsumed) {
      assert(!after.matches('Observing'), 'Consumed expired batch must never restart fresh observation')
    }
    if (before.matches('BatchAdmitted')) {
      if (after.matches('AwaitingDeferredProvider')) {
        assert.equal(before.context.admissionKind, 'DeferredToDurableWorker')
      }
      if (after.matches('Evaluating')) {
        assert.equal(before.context.admissionKind, 'ClaimedForLocalEvaluation')
      }
      if (after.matches('DecisionReady') && event.type === 'USE_ALREADY_COMPLETED') {
        assert.equal(before.context.admissionKind, 'AlreadyCompleted')
      }
    }
  },
})

chart(jevPositionManagementMachine, {
  events: [
    { type: 'PROTECTION_RELEASED' },
    ...bools.map((brokerEvidenceFresh) => ({ type: 'MAXIMUM_HOLD_DUE' as const, brokerEvidenceFresh })),
    { type: 'BEGIN_EXIT_EVALUATION' },
    { type: 'PROTECTIVE_STOP_CROSSED' },
    { type: 'PROFIT_TARGET_CROSSED' },
    { type: 'XENON_PHASE_CLOSE_DUE' },
    { type: 'XENON_UNMATCHED_OPENING' },
    { type: 'XENON_REBALANCE_TRIGGERED' },
    ...bools.map((snapshotStale) => ({ type: 'REGIME_FLIP_DETECTED' as const, snapshotStale })),
    { type: 'SNAPSHOT_STALE' },
    { type: 'SNAPSHOT_RECOVERED' },
    ...bools.flatMap((maximumHoldDue) =>
      bools.map((brokerEvidenceFresh) => ({ type: 'POSITION_HELD' as const, maximumHoldDue, brokerEvidenceFresh })),
    ),
    { type: 'BROKER_RECONCILED' },
  ],
  check: (before, event, after) => {
    if (
      (before.matches('Holding') || before.matches('EvaluatingExit') || before.matches('WaitingSnapshotStale')) &&
      event.type === 'MAXIMUM_HOLD_DUE'
    ) {
      assert(
        after.matches(event.brokerEvidenceFresh ? 'ExitRequired' : 'WaitingReconciliation'),
        'MaximumHold due must preempt waiting/holding and route to ExitRequired or WaitingReconciliation',
      )
    }
    if (
      before.matches('EvaluatingExit') &&
      event.type === 'REGIME_FLIP_DETECTED' &&
      (before.context.snapshotStale || event.snapshotStale)
    ) {
      assert(after.matches('WaitingSnapshotStale'), 'Stale snapshot must never trigger RegimeFlipExit')
    }
    if (
      before.matches('EvaluatingExit') &&
      event.type === 'POSITION_HELD' &&
      (before.context.maximumHoldDue || event.maximumHoldDue)
    ) {
      assert(!after.matches('Held'), 'MaximumHold due must never downgrade to Held')
    }
  },
})

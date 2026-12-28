import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'bun:test'
import { Cause, Effect, Result } from 'effect'
import fc from 'fast-check'
import { initialTransition, transition, type AnyStateMachine, type EventFrom } from 'xstate'

import { BrokerReadError, BrokerReadErrorKind } from '@/src/broker/alpaca/failures'
import { MutationOperation } from '@/src/broker/alpaca-mutations/model'
import { brokerConnectionMachine } from '@/src/broker/connection'
import { alpacaReadAttemptMachine } from '@/src/broker/alpaca/http'
import { kafkaProjectionEpochMachine } from '@/src/market-data/streaming/kafka'
import { nativeArrivalJournalMachine } from '@/src/market-data/streaming/native-arrival-journal'
import {
  marketHintDeliveryMachine,
  marketHintInitialRetryDelayMs,
  marketHintMaxRetryDelayMs,
  marketHintSupersededControlMaxRetries,
} from '@/src/market-data/streaming/readiness'
import { projectionWorkerSupervisorMachine } from '@/src/market-data/streaming/worker'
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
import { submitTransmissionMachine } from '@/src/execution/runtime-program'
import { boundCyclePhaseMachine, multiCycleSchedulerMachine } from '@/src/observe-composition/cycle-scheduler-machines'
import { multiSymbolProtectionCoordinatorMachine } from '@/src/observe-composition/multi-symbol-protection-machine'
import { preparedMutationMachine, type MutationAction } from '@/src/observe-composition/mutation-lifecycle'
import { reconciliationPreparationCacheMachine } from '@/src/observe-composition/recovery-driver'
import { nativeJevFixture } from '@/src/jev/native.test-support'
import { buildLongStopTarget } from '@/src/observe-composition/position-protection.test-support'
import type { ReconciliationPassResult } from '@/src/reconciler'
import { capitalProjectionMachine, initialState, runtimeHealthMachine } from '@/src/runtime-state'
import { MarketChangeReason, marketChangedEventId } from '@/src/execution/events'
import { brokerObservationOwnerMachine } from '@/src/restate/restate-broker-observations'
import { controllerTickRetryMachine, deploymentActivationMachine } from '@/src/restate/restate-execution-controller'
import { marketHintPacerMachine } from '@/src/restate/restate-execution-server'
import { brokerContainmentMachine } from '@/src/reconciliation/broker-containment'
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

const collectProductionFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectProductionFiles(full, out)
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test-support.ts') &&
      !entry.name.endsWith('.fixture.ts')
    ) {
      out.push(full)
    }
  }
  return out
}

test('inventory machines use pure transitions only with live production callers and zero createActor calls', () => {
  const serviceRoot = resolve(import.meta.dir, '..')
  const prodFiles = collectProductionFiles(join(serviceRoot, 'src'))
  const toolFiles = collectProductionFiles(join(serviceRoot, 'tools')).filter(
    (file) => !file.endsWith('state-machines.ts') && !file.endsWith('statechart-inventory.ts'),
  )
  const sources = prodFiles.map((file) => readFileSync(file, 'utf8'))
  const allSources = [...sources, ...toolFiles.map((file) => readFileSync(file, 'utf8'))]
  assert(
    allSources.every((source) => !/\bcreateActor\s*\(/.test(source)),
    'Bayn must use pure XState transitions, never createActor()',
  )
  // Verify every registered machine identifier is executed via a pure XState API in production src/.
  for (const machine of baynMachines) {
    const defPattern = new RegExp(`id:\\s*['"]${machine.id.replaceAll('.', '\\.')}['"]`)
    const ownerIndex = sources.findIndex((source) => defPattern.test(source))
    assert(ownerIndex >= 0, `Could not find definition of machine ${machine.id} in src/`)
    const owner = sources[ownerIndex]!
    const exportName = [...owner.matchAll(/export const (\w+Machine)\s*=/g)]
      .map((m) => ({ name: m[1]!, index: m.index ?? 0 }))
      .filter((m) => m.index < owner.search(defPattern))
      .at(-1)?.name
    assert(exportName !== undefined, `Could not resolve exported symbol for ${machine.id}`)
    const callPattern = new RegExp(
      `(?:getNextSnapshot|transition|initialTransition)\\(\\s*${exportName}\\b|\\b${exportName}\\.resolveState\\(`,
    )
    assert(
      sources.some((source) => callPattern.test(source)),
      `Machine ${machine.id} (${exportName}) has no pure transition caller in src/`,
    )
  }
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
    ...bools.map((predecessorUnchanged) => ({
      type: 'PREDECESSOR_CHECKED' as const,
      predecessorUnchanged,
    })),
    { type: 'PREDECESSOR_CHECK_FAILED' },
    { type: 'TRANSITION_APPLIED' },
    { type: 'TRANSITION_FAILED' },
    ...(['Completed', 'Superseded', 'Inactive', 'InconsistentSequence', 'AwaitingState', 'AwaitingPass'] as const).map(
      (progress) => ({ type: 'PASS_POLLED' as const, progress }),
    ),
  ],
  check: (before, event, after) => {
    if (before.matches('CheckingPredecessor') && event.type === 'PREDECESSOR_CHECKED' && !event.predecessorUnchanged) {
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
    { type: 'RETIRE_ALL' },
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
    if (event.type === 'RETIRE_ALL') assert(after.matches('Idle'))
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
    if (before.matches('Capturing') && event.type === 'POLL_PUBLISHED') {
      assert(after.matches('Idle'))
      assert.equal(after.context.pendingNotificationId, undefined)
    }
    if (event.type === 'RECONCILE' && !before.matches('Capturing')) {
      assert(after.matches('CaptureScheduled') || after.matches('QuotaBackoff'))
      assert.equal(after.context.pendingNotificationId, before.context.pendingNotificationId ?? event.notificationId)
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
const pacerControlEvent = {
  ...pacerDataEvent,
  sequence: 2,
  reason: MarketChangeReason.Recovery,
  eventId: marketChangedEventId(pacerProducerId, 2),
}
chart(marketHintDeliveryMachine, {
  recovered: ['Idle'],
  events: [
    { type: 'ENQUEUE', event: pacerDataEvent },
    { type: 'ENQUEUE', event: pacerControlEvent },
    { type: 'TAKE_NEXT' },
    { type: 'DELIVERY_SUCCEEDED' },
    { type: 'DELIVERY_FAILED', retryable: true },
    { type: 'DELIVERY_FAILED', retryable: false },
    { type: 'RETRY_ELAPSED' },
    { type: 'INTERRUPTED' },
  ],
  check: (before, event, after) => {
    assert(after.context.retryCount >= 0 && after.context.retryCount <= marketHintSupersededControlMaxRetries)
    assert(
      after.context.retryDelayMs >= marketHintInitialRetryDelayMs &&
        after.context.retryDelayMs <= marketHintMaxRetryDelayMs,
    )
    if (after.matches('Idle')) {
      assert.equal(after.context.active, undefined)
      assert.equal(after.context.queued, undefined)
      assert.equal(after.context.retryCount, 0)
    }
    if (after.matches('Queued')) {
      assert.equal(after.context.active, undefined)
      assert(after.context.queued !== undefined)
      assert.equal(after.context.retryCount, 0)
    }
    if (after.matches('Delivering') || after.matches('WaitingRetry')) {
      assert(after.context.active !== undefined)
    }
    if (
      event.type === 'ENQUEUE' &&
      event.event.reason === MarketChangeReason.Data &&
      before.context.queued !== undefined &&
      before.context.queued.reason !== MarketChangeReason.Data &&
      after.context.queued !== undefined
    ) {
      assert.notEqual(after.context.queued.reason, MarketChangeReason.Data, 'Data burst downgraded queued Control hint')
    }
    if (
      before.matches('WaitingRetry') &&
      before.context.active?.reason === MarketChangeReason.Data &&
      event.type === 'ENQUEUE'
    ) {
      assert(after.matches('Queued'), 'ENQUEUE during Data retry must immediately preempt to Queued')
    }
    if (
      before.matches('Delivering') &&
      event.type === 'DELIVERY_FAILED' &&
      before.context.queued !== undefined &&
      before.context.retryCount >= marketHintSupersededControlMaxRetries
    ) {
      assert(after.matches('Queued') && after.context.active === undefined)
    }
  },
})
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
      ...(['Permanent', 'Retryable', 'SourceMismatch'] as const).map((failure) => ({
        type: 'DATA_FAILED' as const,
        generation,
        event: pacerDataEvent,
        failure,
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
    if (before.matches('Sending') && event.type === 'DATA_FAILED' && event.generation === before.context.generation) {
      if (event.failure === 'Permanent') {
        assert(after.matches('Idle'))
      } else {
        const displaced = before.context.registration === 'Displaced' && event.failure === 'SourceMismatch'
        assert(after.matches('PacedWaiting'))
        assert.equal(after.context.wakeAtMs - event.nowMs, displaced ? 2_000 : 250)
        assert.deepEqual(after.context.pendingEvent, event.event)
      }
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

chart(nativeArrivalJournalMachine, {
  events: [{ type: 'BEGIN_CLOSE' }, { type: 'DRAINED_FOR_END' }, { type: 'END_CONFIRMED' }, { type: 'FAIL' }],
  check: (before, _event, after) => {
    if (before.matches('Stopped')) assert(after.matches('Stopped'))
    if (before.matches('Incomplete')) assert(after.matches('Incomplete'))
    if (!before.matches('Ending') && !before.matches('Stopped')) assert(!after.matches('Stopped'))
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

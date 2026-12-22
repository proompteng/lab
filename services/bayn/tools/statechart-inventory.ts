import type { AnyStateMachine } from 'xstate'

import { brokerConnectionMachine } from '@/src/broker/connection'
import { cyclePassMachine } from '@/src/cycle/runner/pass-continuation'
import { cycleRecoveryMachine } from '@/src/cycle/runner/recovery-selection'
import { cycleMachine } from '@/src/cycle/transitions'
import { brokerStateCacheMachine } from '@/src/execution/broker-state-cache'
import { mutationPermissionMachine } from '@/src/execution/mutations/decisions'
import { submitTransmissionMachine } from '@/src/execution/runtime-program'
import { authorityGenerationMachine } from '@/src/execution/capital-grant-algebra'
import { executionControllerMachine } from '@/src/execution/controller'
import { controllerStatusMachine } from '@/src/execution/controller-status'
import { controllerWakeMachine } from '@/src/execution/controller-wake'
import { executionIntentMachine } from '@/src/execution/intents/lifecycle'
import { mutationLedgerMachine } from '@/src/execution/mutations/lifecycle'
import { positionProtectionMachine } from '@/src/execution/position-protection'
import { protectionReleaseMachine } from '@/src/execution/protection-release'
import { be30EvaluationMachine } from '@/src/observe-composition/be30'
import { boundCyclePhaseMachine, multiCycleSchedulerMachine } from '@/src/observe-composition/cycle-scheduler-machines'
import {
  bracketLegStateMachine,
  multiSymbolProtectionCoordinatorMachine,
} from '@/src/observe-composition/multi-symbol-protection-machine'
import { preparedMutationMachine } from '@/src/observe-composition/mutation-lifecycle'
import { capitalProjectionMachine, runtimeHealthMachine } from '@/src/runtime-state'
import { brokerContainmentMachine } from '@/src/simulation-reconciliation/broker-containment'

export const documentedCharts: readonly (readonly [string, string, AnyStateMachine])[] = [
  ['Autonomous cycle', 'cycle/transitions.ts', cycleMachine],
  ['Cycle pass progress', 'cycle/runner/pass-continuation.ts', cyclePassMachine],
  ['Cycle crash recovery', 'cycle/runner/recovery-selection.ts', cycleRecoveryMachine],
  ['Execution intent', 'execution/intents/lifecycle.ts', executionIntentMachine],
  ['Mutation ledger', 'execution/mutations/lifecycle.ts', mutationLedgerMachine],
  ['Prepared mutation recovery and dispatch', 'observe-composition/mutation-lifecycle.ts', preparedMutationMachine],
  ['Position protection', 'execution/position-protection.ts', positionProtectionMachine],
  [
    'Multi-symbol protection coordinator',
    'observe-composition/multi-symbol-protection-machine.ts',
    multiSymbolProtectionCoordinatorMachine,
  ],
  ['Bracket leg classification', 'observe-composition/multi-symbol-protection-machine.ts', bracketLegStateMachine],
  ['BE30 stop ratchet evaluation', 'observe-composition/be30.ts', be30EvaluationMachine],
  ['Bound execution cycle phase', 'observe-composition/cycle-scheduler-machines.ts', boundCyclePhaseMachine],
  ['Multi-cycle recovery scheduler', 'observe-composition/cycle-scheduler-machines.ts', multiCycleSchedulerMachine],
  ['Protection release proof', 'execution/protection-release.ts', protectionReleaseMachine],
  ['Execution controller', 'execution/controller.ts', executionControllerMachine],
  ['Controller wake scheduling', 'execution/controller-wake.ts', controllerWakeMachine],
  ['Controller status readback', 'execution/controller-status.ts', controllerStatusMachine],
  ['Runtime health', 'runtime-state.ts', runtimeHealthMachine],
  ['Capital readback projection', 'runtime-state.ts', capitalProjectionMachine],
  ['Durable authority generation', 'execution/capital-grant-algebra.ts', authorityGenerationMachine],
  ['Broker connection', 'broker/connection.ts', brokerConnectionMachine],
  ['Broker failure containment', 'simulation-reconciliation/broker-containment.ts', brokerContainmentMachine],
]

export const baynMachines: readonly AnyStateMachine[] = [
  ...documentedCharts.map(([, , machine]) => machine),
  brokerStateCacheMachine,
  mutationPermissionMachine,
  submitTransmissionMachine,
]

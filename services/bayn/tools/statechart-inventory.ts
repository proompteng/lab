import type { AnyStateMachine } from 'xstate'

import { brokerConnectionMachine } from '@/src/broker/connection'
import { alpacaReadAttemptMachine } from '@/src/broker/alpaca/http'
import { kafkaProjectionEpochMachine } from '@/src/market-data/streaming/kafka'
import { nativeArrivalJournalMachine } from '@/src/market-data/streaming/native-arrival-journal'
import { marketHintDeliveryMachine } from '@/src/market-data/streaming/readiness'
import { projectionWorkerSupervisorMachine } from '@/src/market-data/streaming/worker'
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
import { boundCyclePhaseMachine, multiCycleSchedulerMachine } from '@/src/observe-composition/cycle-scheduler-machines'
import { multiSymbolProtectionCoordinatorMachine } from '@/src/observe-composition/multi-symbol-protection-machine'
import { preparedMutationMachine } from '@/src/observe-composition/mutation-lifecycle'
import { reconciliationPreparationCacheMachine } from '@/src/observe-composition/recovery-driver'
import { capitalProjectionMachine, runtimeHealthMachine } from '@/src/runtime-state'
import { brokerObservationOwnerMachine } from '@/src/restate/restate-broker-observations'
import { controllerTickRetryMachine, deploymentActivationMachine } from '@/src/restate/restate-execution-controller'
import { marketHintPacerMachine } from '@/src/restate/restate-execution-server'
import { brokerContainmentMachine } from '@/src/reconciliation/broker-containment'

export const documentedCharts: readonly (readonly [string, string, AnyStateMachine])[] = [
  ['Autonomous cycle', 'cycle/transitions.ts', cycleMachine],
  ['Cycle pass progress', 'cycle/runner/pass-continuation.ts', cyclePassMachine],
  ['Cycle crash recovery', 'cycle/runner/recovery-selection.ts', cycleRecoveryMachine],
  ['Reconciliation preparation cache', 'observe-composition/recovery-driver.ts', reconciliationPreparationCacheMachine],
  ['Execution intent', 'execution/intents/lifecycle.ts', executionIntentMachine],
  ['Mutation ledger', 'execution/mutations/lifecycle.ts', mutationLedgerMachine],
  ['Prepared mutation recovery and dispatch', 'observe-composition/mutation-lifecycle.ts', preparedMutationMachine],
  ['Position protection', 'execution/position-protection.ts', positionProtectionMachine],
  [
    'Multi-symbol protection coordinator',
    'observe-composition/multi-symbol-protection-machine.ts',
    multiSymbolProtectionCoordinatorMachine,
  ],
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
  ['Broker failure containment', 'reconciliation/broker-containment.ts', brokerContainmentMachine],
  ['Deployment activation', 'restate/restate-execution-controller.ts', deploymentActivationMachine],
  ['Controller tick retry', 'restate/restate-execution-controller.ts', controllerTickRetryMachine],
  ['Broker observation owner', 'restate/restate-broker-observations.ts', brokerObservationOwnerMachine],
  ['Market hint delivery', 'market-data/streaming/readiness.ts', marketHintDeliveryMachine],
  ['Market hint pacer', 'restate/restate-execution-server.ts', marketHintPacerMachine],
  ['Kafka market projection epoch', 'market-data/streaming/kafka.ts', kafkaProjectionEpochMachine],
  ['Projection worker supervisor', 'market-data/streaming/worker.ts', projectionWorkerSupervisorMachine],
  ['Native arrival journal', 'market-data/streaming/native-arrival-journal.ts', nativeArrivalJournalMachine],
  ['Alpaca read attempt', 'broker/alpaca/http.ts', alpacaReadAttemptMachine],
]

export const baynMachines: readonly AnyStateMachine[] = [
  ...documentedCharts.map(([, , machine]) => machine),
  brokerStateCacheMachine,
  mutationPermissionMachine,
  submitTransmissionMachine,
]

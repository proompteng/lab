import type { AnyStateMachine } from 'xstate'

import { stopReplaceTransactionMachine } from '@/src/broker/alpaca/client'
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
import { cyclePassMachine } from '@/src/cycle/runner/pass-continuation'
import { cycleRecoveryMachine } from '@/src/cycle/runner/recovery-selection'
import { cycleMachine } from '@/src/cycle/transitions'
import { brokerStateCacheMachine } from '@/src/execution/broker-state-cache'
import { mutationPermissionMachine } from '@/src/execution/mutations/decisions'
import { protectionCancelMachine, submitTransmissionMachine } from '@/src/execution/runtime-program'
import { writerFenceTransactionMachine } from '@/src/execution/writer-fence'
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
import { mutationIntentBatchMachine } from '@/src/observe-composition/mutation-intent-interpreter'
import { preparedMutationMachine } from '@/src/observe-composition/mutation-lifecycle'
import {
  reconciliationPreparationCacheMachine,
  recoveryDriverPassMachine,
} from '@/src/observe-composition/recovery-driver'
import { capitalProjectionMachine, runtimeHealthMachine } from '@/src/runtime-state'
import { brokerObservationOwnerMachine } from '@/src/restate/restate-broker-observations'
import { controllerTickRetryMachine, deploymentActivationMachine } from '@/src/restate/restate-execution-controller'
import { marketHintPacerMachine } from '@/src/restate/restate-execution-server'
import { brokerContainmentMachine } from '@/src/reconciliation/broker-containment'
import { reconciliationPassMachine } from '@/src/reconciliation/broker-reconciler-program'
import { jevEntryObservationMachine, jevPositionManagementMachine } from '@/src/jev/entry-observation-machine'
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
} from '@/tools/multi-account-daily-sleeves/shadow-machines'

export const documentedCharts: readonly (readonly [string, string, AnyStateMachine])[] = [
  ['Autonomous cycle', 'cycle/transitions.ts', cycleMachine],
  ['Cycle pass progress', 'cycle/runner/pass-continuation.ts', cyclePassMachine],
  ['Cycle crash recovery', 'cycle/runner/recovery-selection.ts', cycleRecoveryMachine],
  ['Recovery driver pass phase', 'observe-composition/recovery-driver.ts', recoveryDriverPassMachine],
  ['Reconciliation preparation cache', 'observe-composition/recovery-driver.ts', reconciliationPreparationCacheMachine],
  ['Execution intent', 'execution/intents/lifecycle.ts', executionIntentMachine],
  ['Mutation ledger', 'execution/mutations/lifecycle.ts', mutationLedgerMachine],
  ['Prepared mutation recovery and dispatch', 'observe-composition/mutation-lifecycle.ts', preparedMutationMachine],
  ['Mutation intent batch', 'observe-composition/mutation-intent-interpreter.ts', mutationIntentBatchMachine],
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
  ['Protection cancel', 'execution/runtime-program.ts', protectionCancelMachine],
  ['Stop replace transaction', 'broker/alpaca/client.ts', stopReplaceTransactionMachine],
  ['Writer fence transaction', 'execution/writer-fence.ts', writerFenceTransactionMachine],
  ['Execution controller', 'execution/controller.ts', executionControllerMachine],
  ['Controller wake scheduling', 'execution/controller-wake.ts', controllerWakeMachine],
  ['Controller status readback', 'execution/controller-status.ts', controllerStatusMachine],
  ['Runtime health', 'runtime-state.ts', runtimeHealthMachine],
  ['Capital readback projection', 'runtime-state.ts', capitalProjectionMachine],
  ['Durable authority generation', 'execution/capital-grant-algebra.ts', authorityGenerationMachine],
  ['Runtime authority driver', 'composition/generation-cycle.ts', runtimeAuthorityDriverMachine],
  ['Broker connection', 'broker/connection.ts', brokerConnectionMachine],
  ['Broker failure containment', 'reconciliation/broker-containment.ts', brokerContainmentMachine],
  ['Reconciliation pass', 'reconciliation/broker-reconciler-program.ts', reconciliationPassMachine],
  ['Deployment activation', 'restate/restate-execution-controller.ts', deploymentActivationMachine],
  ['Controller tick retry', 'restate/restate-execution-controller.ts', controllerTickRetryMachine],
  ['Broker observation owner', 'restate/restate-broker-observations.ts', brokerObservationOwnerMachine],
  ['Market hint pacer', 'restate/restate-execution-server.ts', marketHintPacerMachine],
  ['Kafka market projection epoch', 'market-data/streaming/kafka.ts', kafkaProjectionEpochMachine],
  ['Projection worker supervisor', 'market-data/streaming/worker.ts', projectionWorkerSupervisorMachine],
  ['Worker IPC hint acknowledgement', 'market-data/streaming/market-projection-worker.ts', workerIpcHintMachine],
  ['Native arrival journal', 'market-data/streaming/native-arrival-journal.ts', nativeArrivalJournalMachine],
  ['Broker quota budget', 'broker/alpaca/poll-budget.ts', brokerQuotaBudgetMachine],
  ['Snapshot history cache', 'broker/alpaca/snapshot-cache.ts', snapshotHistoryCacheMachine],
  ['Broker capture lifecycle', 'composition/broker-observation-runtime.ts', brokerCaptureLifecycleMachine],
  ['Alpaca read attempt', 'broker/alpaca/http.ts', alpacaReadAttemptMachine],
  ['Alpaca HTTP pool health', 'broker/alpaca/http.ts', httpPoolHealthMachine],
  ['Jev entry observation', 'jev/entry-observation-machine.ts', jevEntryObservationMachine],
  ['Jev position management', 'jev/entry-observation-machine.ts', jevPositionManagementMachine],
  ['Staged inference batch', 'jev/staged-inference-batch-machine.ts', stagedInferenceBatchMachine],
  ['Closing decision source', 'observe-composition/closing-decision-source-machine.ts', closingDecisionSourceMachine],
  ['Xenon pre-open prewarm', 'observe-composition/xenon-prewarm-machine.ts', xenonPrewarmMachine],
  ['Restate inference evaluation', 'restate/inference-machines.ts', inferenceEvaluateMachine],
  ['Restate inference watch', 'restate/inference-machines.ts', inferenceWatchMachine],
  ['Xenon intraday session phase', 'strategy/xenon-intraday-core/session-phase-machine.ts', xenonSessionPhaseMachine],
  ['Valkey connection cache', 'valkey-cache-machine.ts', valkeyConnectionCacheMachine],
  ['V4 shadow session', 'tools/multi-account-daily-sleeves/shadow-machines.ts', v4ShadowSessionMachine],
  ['V4 shadow ticket', 'tools/multi-account-daily-sleeves/shadow-machines.ts', v4ShadowTicketMachine],
  ['Intraday shadow session', 'tools/multi-account-daily-sleeves/shadow-machines.ts', intradayShadowSessionMachine],
  ['Scorecard refresh', 'tools/multi-account-daily-sleeves/shadow-machines.ts', scorecardRefreshMachine],
]

export const baynMachines: readonly AnyStateMachine[] = [
  ...documentedCharts.map(([, , machine]) => machine),
  brokerStateCacheMachine,
  mutationPermissionMachine,
  submitTransmissionMachine,
]

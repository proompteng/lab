import type { RuntimeBuildMetadata, RuntimeConfig } from '../config/model'
import type { RuntimeProvenance } from '../contracts'
import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleOperationsCondition, CycleOperationsReason } from '../cycle/observability'
import { CapitalAuthorityKind } from '../execution/authority'
import { executionControllerStatusHasCompletion } from '../execution/controller-status'
import { Authority } from '../execution/contracts'
import { isReady, type RuntimeState } from '../runtime-state'
import {
  booleanGauge,
  counter,
  epochSeconds,
  formatPrometheusDescriptors,
  gauge,
  infoGauge,
  labeledGauge,
  microsDollarsGauge,
  microsToPrometheusDollars,
  oneHotGauge,
  optionalMicrosDollarsGauge,
  optionalSecondsGauge,
  optionalTimestampGauge,
  prometheusNumber,
  secondsGauge,
  timestampGauge,
  type PrometheusMetricDescriptor,
} from './prometheus'
import {
  ExecutionSessionCondition,
  executionSessionPreflightReady,
  executionSessionReadiness,
  expectedSessionWithoutCycle,
} from './session-readiness'
import { publicAuthority, publicBrokerState } from './status'

export type PrometheusMetricsConfig = Pick<
  RuntimeConfig,
  'cycleStallThresholdMs' | 'execution' | 'reconciliationStaleThresholdMs' | 'unknownMutationThresholdMs'
>

const cycleDecisionMetrics = (
  decision: NonNullable<NonNullable<RuntimeState['cycle']['execution']>['decision']>,
): readonly PrometheusMetricDescriptor[] => [
  infoGauge('bayn_cycle_target_plan_info', 'Exact target-plan status and bounded reason for the observed cycle.', {
    status: decision.targetPlanStatus.toLowerCase(),
    reason: (decision.targetPlanReason ?? 'none').toLowerCase(),
  }),
  booleanGauge(
    'bayn_cycle_decision_dispatchable',
    'Whether the observed decision is eligible for broker dispatch.',
    decision.dispatchable,
  ),
  gauge(
    'bayn_cycle_decision_target_count',
    'Number of nonzero target deltas in the observed decision.',
    decision.targetCount,
  ),
  gauge(
    'bayn_cycle_decision_ordered_intent_count',
    'Number of canonical ordered intents in the observed decision.',
    decision.orderedIntentCount,
  ),
  timestampGauge(
    'bayn_cycle_decision_timestamp_seconds',
    'Creation time of the observed immutable decision.',
    decision.createdAt,
  ),
  ...(decision.marketDataObservedAt === null
    ? []
    : [
        labeledGauge(
          'bayn_cycle_decision_market_data_records',
          'Verified intraday market-data records bound to the observed decision.',
          [
            { labels: { kind: 'bars' }, value: decision.barCount },
            { labels: { kind: 'quotes' }, value: decision.quoteCount },
            { labels: { kind: 'trades' }, value: decision.tradeCount },
          ],
        ),
        timestampGauge(
          'bayn_cycle_market_data_observed_timestamp_seconds',
          'Observation time of the market-data snapshot bound to the decision.',
          decision.marketDataObservedAt,
        ),
      ]),
  ...(decision.riskBlockReason === null
    ? []
    : [
        infoGauge(
          'bayn_cycle_risk_block_info',
          'First bounded risk reason that stopped dispatch for the observed decision.',
          { reason: decision.riskBlockReason.toLowerCase() },
        ),
      ]),
  gauge(
    'bayn_cycle_risk_block_reason_count',
    'Number of distinct risk reasons that stopped dispatch.',
    decision.riskBlockReasonCount,
  ),
]

const runtimeAndCycleMetrics = (
  state: RuntimeState,
  runtimeReady: boolean,
  cycleObservationAvailable: boolean,
  cycleRecorded: boolean,
  sessionReadiness: ReturnType<typeof executionSessionReadiness>,
  config: PrometheusMetricsConfig,
): readonly PrometheusMetricDescriptor[] => {
  const cyclePhase =
    cycleObservationAvailable === false
      ? 'unknown'
      : (state.cycle.current?.phase ?? state.cycle.last?.phase ?? 'none').toLowerCase()
  const phases = ['unknown', 'none', ...Object.values(CycleState).map((phase) => phase.toLowerCase())]
  const terminalReasons = [
    'unknown',
    'none',
    ...Object.values(CycleTerminalReason).map((reason) => reason.toLowerCase()),
  ]
  const cycleTerminalReason =
    cycleObservationAvailable === false ? 'unknown' : (state.cycle.last?.terminalReason?.toLowerCase() ?? 'none')
  const cycleDecisionBound =
    state.cycle.current?.decisionHash !== null && state.cycle.current?.decisionHash !== undefined
  const cycleDecision = state.cycle.execution?.decision ?? null

  return [
    booleanGauge(
      'bayn_runtime_ready',
      'Whether the bounded runtime state and required dependencies are operationally ready.',
      runtimeReady,
    ),
    ...optionalTimestampGauge(
      'bayn_runtime_projection_timestamp_seconds',
      'Observation time of the runtime projection rendered by this scrape.',
      state.health.checkedAt,
    ),
    booleanGauge(
      'bayn_cycle_observation_available',
      'Whether the bounded PostgreSQL cycle projection is current.',
      cycleObservationAvailable,
    ),
    oneHotGauge(
      'bayn_cycle_condition',
      'Current bounded autonomous-cycle operations condition.',
      'condition',
      Object.values(CycleOperationsCondition),
      (condition) => state.cycle.condition === condition,
      (condition) => condition.toLowerCase(),
    ),
    oneHotGauge(
      'bayn_cycle_reason',
      'Current bounded autonomous-cycle operations reason.',
      'reason',
      Object.values(CycleOperationsReason),
      (reason) => state.cycle.reason === reason,
      (reason) => reason.toLowerCase(),
    ),
    oneHotGauge(
      'bayn_cycle_phase',
      'Current unfinished cycle phase, or the latest terminal phase when idle.',
      'phase',
      phases,
      (phase) => cyclePhase === phase,
    ),
    oneHotGauge(
      'bayn_cycle_terminal_reason',
      'Exact bounded terminal reason of the latest cycle.',
      'reason',
      terminalReasons,
      (reason) => cycleTerminalReason === reason,
    ),
    ...(cycleObservationAvailable && cycleRecorded
      ? [
          gauge(
            'bayn_cycle_unfinished_count',
            'Number of unfinished cycles for the active execution binding.',
            state.cycle.unfinishedCycleCount,
          ),
          ...(state.cycle.current === null
            ? []
            : [
                secondsGauge(
                  'bayn_cycle_attempt_age_seconds',
                  'Age of the current cycle state transition.',
                  state.cycle.attemptAgeMs ?? 0,
                ),
                booleanGauge(
                  'bayn_cycle_decision_bound',
                  'Whether the current durable cycle has an immutable decision binding.',
                  cycleDecisionBound,
                ),
                booleanGauge(
                  'bayn_cycle_snapshot_bound',
                  'Whether the current durable cycle has an immutable market-data snapshot binding.',
                  state.cycle.current.snapshotId !== null,
                ),
                timestampGauge(
                  'bayn_cycle_submission_open_timestamp_seconds',
                  'Bound broker submission-open time.',
                  state.cycle.current.submissionOpenAt,
                ),
                timestampGauge(
                  'bayn_cycle_submission_cutoff_timestamp_seconds',
                  'Bound broker submission cutoff.',
                  state.cycle.current.submissionCutoffAt,
                ),
                timestampGauge(
                  'bayn_cycle_first_observation_timestamp_seconds',
                  'First complete rolling observation for the current session.',
                  sessionReadiness.firstObservationAt,
                ),
                timestampGauge(
                  'bayn_cycle_decision_deadline_timestamp_seconds',
                  'First observation or new attempt time plus the strategy evaluation allowance.',
                  sessionReadiness.decisionDeadlineAt,
                ),
                timestampGauge(
                  'bayn_cycle_execution_open_timestamp_seconds',
                  'Bound current execution-session open.',
                  state.cycle.current.executionOpenAt,
                ),
                timestampGauge(
                  'bayn_cycle_execution_close_timestamp_seconds',
                  'Bound current execution-session close.',
                  state.cycle.current.executionCloseAt,
                ),
              ]),
          timestampGauge(
            'bayn_cycle_last_terminal_timestamp_seconds',
            'Latest terminal cycle timestamp.',
            state.cycle.last?.terminalAt,
          ),
          ...(cycleDecision === null ? [] : cycleDecisionMetrics(cycleDecision)),
        ]
      : []),
    secondsGauge(
      'bayn_cycle_stall_threshold_seconds',
      'Configured attempt-stall threshold.',
      config.cycleStallThresholdMs,
    ),
  ]
}

const loopAndControllerMetrics = (state: RuntimeState): readonly PrometheusMetricDescriptor[] => {
  const loopResult = state.autonomousCycleLoop.lastPass?.result.toLowerCase() ?? 'unknown'
  const loopHealthy =
    state.autonomousCycleLoop.configured &&
    state.health.dependencies.cycleRunner.status === 'AVAILABLE' &&
    state.autonomousCycleLoop.lastPass?.result !== 'FAILURE'
  const loopLastPassAgeMs =
    state.autonomousCycleLoop.lastPass === null || state.health.checkedAt === null
      ? undefined
      : Math.max(0, Date.parse(state.health.checkedAt) - Date.parse(state.autonomousCycleLoop.lastPass.observedAt))
  const executionController = state.executionController
  const executionControllerStatus = executionController?.status
  const executionControllerCompletion =
    executionControllerStatus !== null &&
    executionControllerStatus !== undefined &&
    executionControllerStatusHasCompletion(executionControllerStatus)
      ? executionControllerStatus
      : undefined
  const executionControllerOutcome = executionControllerCompletion?.lastOutcome.toLowerCase() ?? 'unknown'

  return [
    booleanGauge(
      'bayn_autonomous_cycle_loop_configured',
      'Whether autonomous cycle ownership is configured.',
      state.autonomousCycleLoop.configured,
    ),
    oneHotGauge(
      'bayn_autonomous_cycle_owner',
      'Active durable scheduler owner for the Bayn lifecycle.',
      'owner',
      ['process', 'restate'] as const,
      (owner) => (state.autonomousCycleLoop.owner ?? 'Process').toLowerCase() === owner,
    ),
    booleanGauge(
      'bayn_autonomous_cycle_loop_health_available',
      'Whether the configured scoped loop is live and has not failed or stalled.',
      loopHealthy,
    ),
    booleanGauge(
      'bayn_execution_controller_configured',
      'Whether a durable Restate execution-controller projection is configured.',
      executionController !== undefined,
    ),
    booleanGauge(
      'bayn_execution_controller_read_available',
      'Whether the controller projection was read successfully.',
      executionController?.readAvailable ?? null,
    ),
    booleanGauge(
      'bayn_execution_controller_active',
      'Whether the durable Restate execution controller is active.',
      executionControllerStatus?.active === true,
    ),
    oneHotGauge(
      'bayn_execution_controller_last_outcome',
      'Latest durable controller outcome.',
      'outcome',
      ['unknown', 'completed', 'blocked', 'waiting'] as const,
      (outcome) => executionControllerOutcome === outcome,
    ),
    ...(executionControllerStatus === null || executionControllerStatus === undefined
      ? []
      : [
          gauge('bayn_execution_controller_epoch', 'Active durable controller epoch.', executionControllerStatus.epoch),
        ]),
    ...(executionControllerCompletion === undefined
      ? []
      : [
          gauge(
            'bayn_execution_controller_last_sequence',
            'Latest completed controller sequence.',
            executionControllerCompletion.lastSequence,
          ),
          timestampGauge(
            'bayn_execution_controller_last_completion_timestamp_seconds',
            'Latest durable controller completion time.',
            executionControllerCompletion.completedAt,
          ),
          timestampGauge(
            'bayn_execution_controller_next_due_timestamp_seconds',
            'Next durable controller due time.',
            executionControllerCompletion.nextDueAt,
          ),
        ]),
    oneHotGauge(
      'bayn_autonomous_cycle_loop_last_pass',
      'Latest bounded autonomous cycle pass result.',
      'result',
      ['unknown', 'success', 'failure'] as const,
      (result) => loopResult === result,
    ),
    ...(state.autonomousCycleLoop.lastPass === null
      ? []
      : [
          timestampGauge(
            'bayn_autonomous_cycle_loop_last_pass_timestamp_seconds',
            'Observation time of the latest cycle pass.',
            state.autonomousCycleLoop.lastPass.observedAt,
          ),
          secondsGauge(
            'bayn_autonomous_cycle_loop_last_pass_age_seconds',
            'Age of the latest cycle pass at the last health probe.',
            loopLastPassAgeMs ?? 0,
          ),
        ]),
  ]
}

const executionFunnelMetrics = (
  state: RuntimeState,
  cycleObservationAvailable: boolean,
  cycleRecorded: boolean,
): readonly PrometheusMetricDescriptor[] => {
  const funnel = state.cycle.execution
  const cycleDecision = funnel?.decision ?? null

  return [
    ...(cycleObservationAvailable
      ? [
          ...(state.cycle.releasedStopGap === undefined
            ? []
            : [
                labeledGauge(
                  'bayn_cycle_released_stop_gap_seconds',
                  'Oldest unconfirmed stop replacement or longest broker-timed gap completed in the last two minutes.',
                  [
                    { labels: { evidence: 'awaiting' }, value: state.cycle.releasedStopGap.awaitingMs / 1000 },
                    { labels: { evidence: 'confirmed' }, value: state.cycle.releasedStopGap.confirmedMs / 1000 },
                  ],
                ),
              ]),
          counter(
            'bayn_mutation_events_total',
            'Durable broker mutation event count.',
            state.cycle.mutations.eventCount,
          ),
          counter(
            'bayn_mutation_recovery_found_events_total',
            'Durable broker recovery-found event count.',
            state.cycle.mutations.recoveryFoundCount,
          ),
          gauge(
            'bayn_unresolved_mutations',
            'Durable unresolved broker mutation count.',
            state.cycle.mutations.unresolvedCount,
          ),
          secondsGauge(
            'bayn_oldest_unresolved_mutation_age_seconds',
            'Age of the oldest unresolved broker mutation.',
            state.cycle.oldestUnresolvedMutationAgeMs ?? 0,
          ),
        ]
      : []),
    ...(cycleObservationAvailable && cycleRecorded && funnel !== undefined
      ? [
          labeledGauge(
            'bayn_execution_funnel_count',
            'Current or latest terminal cycle count by opportunity-to-fill stage.',
            [
              ...(cycleDecision === null ? [] : [{ labels: { stage: 'targets' }, value: cycleDecision.targetCount }]),
              { labels: { stage: 'intents' }, value: funnel.intentCount },
              { labels: { stage: 'orders' }, value: funnel.orderCount },
              { labels: { stage: 'fills' }, value: funnel.executedOrderCount },
            ],
          ),
          labeledGauge('bayn_cycle_intents', 'Current or latest terminal cycle intent count by durable state.', [
            { labels: { state: 'planned' }, value: funnel.plannedIntentCount },
            { labels: { state: 'approved' }, value: funnel.approvedIntentCount },
            { labels: { state: 'io_started' }, value: funnel.ioStartedIntentCount },
            { labels: { state: 'acknowledged' }, value: funnel.acknowledgedIntentCount },
            { labels: { state: 'unknown' }, value: funnel.unknownIntentCount },
            { labels: { state: 'terminal' }, value: funnel.terminalIntentCount },
            { labels: { state: 'recovered' }, value: funnel.recoveredIntentCount },
          ]),
          labeledGauge(
            'bayn_cycle_terminal_intents',
            'Current or latest terminal cycle intent count by terminal outcome.',
            [
              { labels: { outcome: 'filled' }, value: funnel.filledIntentCount },
              { labels: { outcome: 'canceled' }, value: funnel.canceledIntentCount },
              { labels: { outcome: 'expired' }, value: funnel.expiredIntentCount },
              { labels: { outcome: 'rejected' }, value: funnel.rejectedIntentCount },
              { labels: { outcome: 'blocked' }, value: funnel.blockedIntentCount },
            ],
          ),
          labeledGauge('bayn_cycle_orders', 'Current or latest terminal cycle broker-order count by outcome group.', [
            { labels: { status: 'all' }, value: funnel.orderCount },
            { labels: { status: 'open' }, value: funnel.openOrderCount },
            { labels: { status: 'filled' }, value: funnel.filledOrderCount },
            { labels: { status: 'canceled' }, value: funnel.canceledOrderCount },
            { labels: { status: 'expired' }, value: funnel.expiredOrderCount },
            { labels: { status: 'rejected' }, value: funnel.rejectedOrderCount },
          ]),
          labeledGauge('bayn_cycle_fills', 'Current or latest terminal cycle broker-fill count by side.', [
            { labels: { side: 'all' }, value: funnel.fillCount },
            { labels: { side: 'buy' }, value: funnel.buyFillCount },
            { labels: { side: 'sell' }, value: funnel.sellFillCount },
          ]),
          ...optionalTimestampGauge(
            'bayn_cycle_latest_intent_timestamp_seconds',
            'Latest current-cycle intent creation time.',
            funnel.latestIntentAt,
          ),
          ...optionalTimestampGauge(
            'bayn_cycle_latest_order_timestamp_seconds',
            'Latest current-cycle broker-order observation time.',
            funnel.latestOrderAt,
          ),
          ...optionalTimestampGauge(
            'bayn_cycle_latest_fill_timestamp_seconds',
            'Latest current-cycle broker-fill observation time.',
            funnel.latestFillAt,
          ),
          ...optionalSecondsGauge(
            'bayn_cycle_intent_to_submit_latency_seconds',
            'Maximum current-cycle intent creation to SUBMIT_STARTED latency.',
            funnel.maximumIntentToSubmitLatencyMs,
          ),
          ...optionalSecondsGauge(
            'bayn_cycle_order_observation_latency_seconds',
            'Maximum current-cycle intent creation to first local order observation latency.',
            funnel.maximumOrderObservationLatencyMs,
          ),
          ...optionalSecondsGauge(
            'bayn_cycle_intent_to_broker_fill_latency_seconds',
            'Maximum current-cycle intent creation to broker fill source timestamp latency.',
            funnel.maximumIntentToBrokerFillLatencyMs,
          ),
          ...optionalSecondsGauge(
            'bayn_cycle_fill_ingestion_latency_seconds',
            'Maximum current-cycle broker fill source timestamp to local fill observation latency.',
            funnel.maximumFillIngestionLatencyMs,
          ),
          gauge(
            'bayn_cycle_latency_clock_regressions',
            'Number of negative clock differences excluded from current-cycle latency samples.',
            funnel.latencyClockRegressionCount,
          ),
          ...optionalSecondsGauge(
            'bayn_cycle_order_acknowledgement_latency_seconds',
            'Maximum current-cycle SUBMIT_STARTED-to-SUBMIT_ACCEPTED latency, including local pretransmission work.',
            funnel.maximumOrderAcknowledgementLatencyMs,
          ),
          ...optionalSecondsGauge(
            'bayn_cycle_fill_latency_seconds',
            'Maximum current-cycle intent creation to local fill observation latency.',
            funnel.maximumFillLatencyMs,
          ),
        ]
      : []),
    ...(cycleObservationAvailable && funnel !== undefined
      ? [
          ...(funnel.positionSnapshotObservedAt === null ||
          funnel.positionCount === null ||
          funnel.grossExposureMicros === null ||
          funnel.netExposureMicros === null ||
          funnel.unrealizedPnlMicros === null
            ? []
            : [
                timestampGauge(
                  'bayn_broker_position_snapshot_observed_timestamp_seconds',
                  'Observation time of the latest complete broker position snapshot.',
                  funnel.positionSnapshotObservedAt,
                ),
                gauge(
                  'bayn_broker_position_count',
                  'Open positions in the latest complete broker position snapshot.',
                  funnel.positionCount,
                ),
                microsDollarsGauge(
                  'bayn_broker_gross_exposure_dollars',
                  'Gross market exposure in the latest complete broker position snapshot.',
                  funnel.grossExposureMicros,
                ),
                microsDollarsGauge(
                  'bayn_broker_net_exposure_dollars',
                  'Net market exposure in the latest complete broker position snapshot.',
                  funnel.netExposureMicros,
                ),
                microsDollarsGauge(
                  'bayn_broker_unrealized_pnl_dollars',
                  'Unrealized PnL in the latest complete broker position snapshot.',
                  funnel.unrealizedPnlMicros,
                ),
              ]),
          ...(funnel.cashMicros === null || funnel.equityMicros === null || funnel.buyingPowerMicros === null
            ? []
            : [
                labeledGauge('bayn_broker_account_dollars', 'Latest broker account value by kind.', [
                  { labels: { kind: 'cash' }, value: microsToPrometheusDollars(funnel.cashMicros) },
                  { labels: { kind: 'equity' }, value: microsToPrometheusDollars(funnel.equityMicros) },
                  { labels: { kind: 'buying_power' }, value: microsToPrometheusDollars(funnel.buyingPowerMicros) },
                ]),
                timestampGauge(
                  'bayn_broker_account_observed_timestamp_seconds',
                  'Observation time of the latest broker account snapshot.',
                  funnel.accountObservedAt,
                ),
              ]),
        ]
      : []),
  ]
}

const reconciliationAndEconomicsMetrics = (
  state: RuntimeState,
  cycleObservationAvailable: boolean,
  config: PrometheusMetricsConfig,
): readonly PrometheusMetricDescriptor[] => {
  const economics = state.cycle.economics
  const accounting = economics?.accounting
  const forwardPerformance = economics?.forwardPerformance ?? null
  const accountingState =
    accounting === undefined
      ? undefined
      : accounting.fillCount === 0 && accounting.transactionCount === 0
        ? 'idle'
        : accounting.unaccountedFillCount === 0 && accounting.unreceiptedTransactionCount === 0
          ? 'exact'
          : 'gap'
  const forwardPerformanceTotalCostsMicros =
    forwardPerformance?.brokerExecutionFeesMicros === null ||
    forwardPerformance?.brokerExecutionFeesMicros === undefined ||
    forwardPerformance.otherChargedCostsMicros === null
      ? null
      : (
          BigInt(forwardPerformance.brokerExecutionFeesMicros) + BigInt(forwardPerformance.otherChargedCostsMicros)
        ).toString()

  return [
    booleanGauge(
      'bayn_zero_mutation_confirmed',
      'Whether the current projection confirms zero durable mutation events.',
      state.cycle.zeroMutation === true,
    ),
    secondsGauge(
      'bayn_unknown_mutation_threshold_seconds',
      'Configured unresolved-mutation alert threshold.',
      config.unknownMutationThresholdMs,
    ),
    ...(cycleObservationAvailable
      ? [
          booleanGauge(
            'bayn_reconciliation_available',
            'Whether a complete reconciliation exists for the selected account.',
            state.cycle.reconciliation !== null,
          ),
          booleanGauge(
            'bayn_reconciliation_exact',
            'Whether the latest selected-account reconciliation is exact.',
            state.cycle.reconciliation?.status === 'EXACT',
          ),
          secondsGauge(
            'bayn_reconciliation_age_seconds',
            'Age of the latest selected-account reconciliation.',
            state.cycle.reconciliationAgeMs ?? 0,
          ),
          booleanGauge(
            'bayn_reconciliation_covers_latest_mutation',
            'Whether reconciliation is at or after the latest selected-account mutation.',
            state.cycle.reconciliationCoversLatestMutation,
          ),
        ]
      : []),
    secondsGauge(
      'bayn_reconciliation_stale_threshold_seconds',
      'Configured reconciliation staleness threshold.',
      config.reconciliationStaleThresholdMs,
    ),
    ...(economics === undefined || accounting === undefined
      ? []
      : [
          labeledGauge(
            'bayn_accounting_activity_count',
            'Current durable broker and accounting activity count by kind.',
            [
              { labels: { kind: 'fills' }, value: accounting.fillCount },
              { labels: { kind: 'transactions' }, value: accounting.transactionCount },
              { labels: { kind: 'receipts' }, value: accounting.receiptCount },
              { labels: { kind: 'realized_closes' }, value: accounting.realizedCloseCount },
            ],
          ),
          labeledGauge('bayn_accounting_uncovered', 'Durable activity not yet covered by accounting persistence.', [
            { labels: { kind: 'fills' }, value: accounting.unaccountedFillCount },
            { labels: { kind: 'transactions' }, value: accounting.unreceiptedTransactionCount },
          ]),
          oneHotGauge(
            'bayn_accounting_state',
            'Current accounting activity coverage state.',
            'state',
            ['idle', 'exact', 'gap'] as const,
            (candidate) => accountingState === candidate,
          ),
          ...(accounting.transactionCount === 0
            ? []
            : [
                microsDollarsGauge(
                  'bayn_accounting_gross_realized_pnl_dollars',
                  'Running gross realized PnL from durable accounting transactions.',
                  accounting.grossRealizedPnlMicros,
                ),
                microsDollarsGauge(
                  'bayn_accounting_execution_fees_dollars',
                  'Running broker execution fees from durable accounting transactions.',
                  accounting.executionFeesMicros,
                ),
                microsDollarsGauge(
                  'bayn_accounting_net_realized_pnl_after_execution_fees_dollars',
                  'Running realized PnL after recorded execution fees; terminal all-cost proof is separate.',
                  accounting.netRealizedPnlAfterExecutionFeesMicros,
                ),
              ]),
          booleanGauge(
            'bayn_forward_performance_receipt_available',
            'Whether an immutable terminal all-cost performance receipt exists.',
            forwardPerformance !== null,
          ),
          ...(forwardPerformance === null
            ? []
            : [
                oneHotGauge(
                  'bayn_forward_performance_evidence',
                  'Terminal performance evidence status.',
                  'status',
                  ['sufficient', 'insufficient_evidence'] as const,
                  (status) => forwardPerformance.evidenceStatus.toLowerCase() === status,
                ),
                oneHotGauge(
                  'bayn_forward_performance_profitability',
                  'Terminal profitability after all recorded costs.',
                  'profitability',
                  ['profitable', 'not_profitable', 'undetermined'] as const,
                  (profitability) => forwardPerformance.profitability.toLowerCase() === profitability,
                ),
                booleanGauge(
                  'bayn_forward_performance_accounting_exact',
                  'Whether the terminal receipt proves exact accounting receipts and ledger replay.',
                  forwardPerformance.accountingReceiptsExact && forwardPerformance.ledgerExact,
                ),
                gauge(
                  'bayn_forward_performance_completed_execution_count',
                  'Accounting transactions in the terminal performance receipt.',
                  forwardPerformance.completedExecutionCount,
                ),
                gauge(
                  'bayn_forward_performance_realized_close_count',
                  'Realized closes in the terminal performance receipt.',
                  forwardPerformance.realizedCloseCount,
                ),
                timestampGauge(
                  'bayn_forward_performance_receipt_timestamp_seconds',
                  'Terminal performance receipt creation time.',
                  forwardPerformance.createdAt,
                ),
                ...optionalMicrosDollarsGauge(
                  'bayn_forward_performance_gross_realized_pnl_dollars',
                  'Terminal gross realized PnL.',
                  forwardPerformance.grossRealizedPnlMicros,
                ),
                ...optionalMicrosDollarsGauge(
                  'bayn_forward_performance_total_costs_dollars',
                  'Terminal broker fees plus other charged costs.',
                  forwardPerformanceTotalCostsMicros,
                ),
                ...optionalMicrosDollarsGauge(
                  'bayn_forward_performance_net_realized_pnl_after_costs_dollars',
                  'Terminal net realized PnL after broker fees, other charged costs, and recorded cash yield.',
                  forwardPerformance.netRealizedPnlAfterCostsMicros,
                ),
                ...(forwardPerformance.netRealizedReturnDecimal === null
                  ? []
                  : [
                      gauge(
                        'bayn_forward_performance_net_realized_return_ratio',
                        'Terminal net realized return after all recorded costs.',
                        forwardPerformance.netRealizedReturnDecimal,
                      ),
                    ]),
              ]),
        ]),
  ]
}

const authorityBrokerAndBuildMetrics = (
  state: RuntimeState,
  config: PrometheusMetricsConfig,
  provenance: RuntimeProvenance,
  provenanceVerification: RuntimeBuildMetadata['verification'],
  runtimeReady: boolean,
  cycleObservationAvailable: boolean,
  expectedSession: ReturnType<typeof expectedSessionWithoutCycle>,
  sessionReadiness: ReturnType<typeof executionSessionReadiness>,
): readonly PrometheusMetricDescriptor[] => {
  const publicBroker = publicBrokerState(state)
  const sessionPreflightReady = executionSessionPreflightReady(state, runtimeReady)
  const missingCycleAlertStart =
    expectedSession === undefined
      ? 0
      : sessionReadiness.ready
        ? epochSeconds(sessionReadiness.decisionDeadlineAt)
        : epochSeconds(expectedSession.submissionOpenAt) - 600
  const capitalActivationRealized = state.capitalActivation?._tag === 'Realized'
  const capitalActivationState =
    state.capitalActivation?._tag === 'NotConfigured' || state.capitalActivation === undefined
      ? 'not_configured'
      : state.capitalActivation._tag.toLowerCase()
  const effectiveAuthority =
    state.cycle.authority === null ? 'unknown' : publicAuthority(state.cycle.authority.effective)
  const capitalActivationRecoveryOnly =
    capitalActivationRealized &&
    state.cycle.authority?.maximum === Authority.Execution &&
    state.cycle.authority.effective === Authority.Observe &&
    state.cycle.alerts.killActive

  return [
    labeledGauge('bayn_broker_access', 'Configured broker access capability.', [
      { labels: { access: 'read-only' }, value: capitalActivationRealized ? 0 : 1 },
      { labels: { access: 'mutation' }, value: capitalActivationRealized ? 1 : 0 },
    ]),
    oneHotGauge(
      'bayn_capital_authority',
      'Configured capital authority.',
      'authority',
      Object.values(CapitalAuthorityKind),
      (authority) =>
        capitalActivationRealized
          ? authority === CapitalAuthorityKind.Granted
          : config.execution.capitalAuthority._tag === authority,
    ),
    ...(cycleObservationAvailable
      ? [
          oneHotGauge(
            'bayn_authority_effective',
            'Durable effective authority when initialized.',
            'authority',
            ['unknown', 'observe', 'execution'] as const,
            (authority) => effectiveAuthority === authority,
          ),
          booleanGauge(
            'bayn_authority_coherent',
            'Whether durable and configured authority agree.',
            !state.cycle.alerts.authorityIncoherent,
          ),
          booleanGauge(
            'bayn_authority_kill_active',
            'Whether the durable execution kill is active.',
            state.cycle.alerts.killActive,
          ),
        ]
      : []),
    booleanGauge(
      'bayn_broker_configured',
      'Whether an exact Alpaca account binding is configured.',
      publicBroker.configured,
    ),
    booleanGauge(
      'bayn_broker_read_available',
      'Whether the bounded Alpaca GET probe succeeds.',
      publicBroker.readAvailable,
    ),
    booleanGauge(
      'bayn_broker_account_bound',
      'Whether the observed Alpaca account matches the configured identity.',
      publicBroker.accountBound,
    ),
    booleanGauge(
      'bayn_broker_execution_eligible',
      'Whether the verified broker binding is eligible for execution.',
      publicBroker.executionEligible,
    ),
    booleanGauge(
      'bayn_broker_orders_enabled',
      'Whether broker mutation dispatch is enabled in this runtime.',
      capitalActivationRealized,
    ),
    booleanGauge(
      'bayn_capital_promotion_enabled',
      'Whether capital promotion is enabled in this runtime.',
      capitalActivationRealized,
    ),
    oneHotGauge(
      'bayn_capital_activation_state',
      'Current capital activation lifecycle state.',
      'state',
      ['not_configured', 'pending', 'realized'] as const,
      (activationState) => capitalActivationState === activationState,
    ),
    booleanGauge(
      'bayn_capital_activation_recovery_only',
      'Whether the realized capital runtime is restricted to recovery and close operations.',
      capitalActivationRecoveryOnly,
    ),
    booleanGauge(
      'bayn_execution_session_preflight_ready',
      'Whether durable execution, authority, reconciliation, broker, and controller prerequisites are ready for the current active session.',
      sessionPreflightReady,
    ),
    booleanGauge(
      'bayn_execution_session_ready',
      'Whether the projected session is usable, including legitimate pre-open, warmup, holding and abstention states.',
      sessionReadiness.ready,
    ),
    timestampGauge(
      'bayn_execution_session_submission_open_timestamp_seconds',
      'Submission open for the expected or active execution session, or zero if unknown.',
      expectedSession?.submissionOpenAt ?? state.cycle.current?.submissionOpenAt,
    ),
    gauge(
      'bayn_execution_missing_cycle_alert_start_timestamp_seconds',
      'Start of the unready interval for a verified equity session with no cycle, or zero if inapplicable.',
      prometheusNumber(missingCycleAlertStart),
    ),
    timestampGauge(
      'bayn_execution_missing_cycle_cutoff_timestamp_seconds',
      'Submission cutoff for a verified equity session with no cycle, or zero if inapplicable.',
      expectedSession?.submissionCutoffAt,
    ),
    oneHotGauge(
      'bayn_execution_session_condition',
      'Current session acceptance condition, separate from controller startup.',
      'condition',
      Object.values(ExecutionSessionCondition),
      (condition) => condition === sessionReadiness.condition,
      (condition) => condition.toLowerCase(),
    ),
    infoGauge(
      'bayn_operation_metrics_expected',
      'This service revision requires native operation metrics in production.',
      { source_revision: provenance.sourceRevision },
    ),
    infoGauge('bayn_build_info', 'Verified runtime build provenance.', {
      source_revision: provenance.sourceRevision,
      image_digest: provenance.image.digest,
      verification: provenanceVerification,
    }),
  ]
}

export const collectPrometheusMetrics = (
  state: RuntimeState,
  config: PrometheusMetricsConfig,
  provenance: RuntimeProvenance,
  provenanceVerification: RuntimeBuildMetadata['verification'],
  runtimeReadyOverride?: boolean,
): readonly PrometheusMetricDescriptor[] => {
  const runtimeReady = runtimeReadyOverride ?? isReady(state)
  const cycleObservationAvailable = state.cycle.condition !== CycleOperationsCondition.Unknown
  const cycleRecorded = state.cycle.current !== null || state.cycle.last !== null
  const expectedSession = expectedSessionWithoutCycle(state)
  const sessionReadiness = executionSessionReadiness(state, runtimeReady, expectedSession)

  return [
    ...runtimeAndCycleMetrics(state, runtimeReady, cycleObservationAvailable, cycleRecorded, sessionReadiness, config),
    ...loopAndControllerMetrics(state),
    ...executionFunnelMetrics(state, cycleObservationAvailable, cycleRecorded),
    ...reconciliationAndEconomicsMetrics(state, cycleObservationAvailable, config),
    ...authorityBrokerAndBuildMetrics(
      state,
      config,
      provenance,
      provenanceVerification,
      runtimeReady,
      cycleObservationAvailable,
      expectedSession,
      sessionReadiness,
    ),
  ]
}

export const renderPrometheusMetrics = (
  state: RuntimeState,
  config: PrometheusMetricsConfig,
  provenance: RuntimeProvenance,
  provenanceVerification: RuntimeBuildMetadata['verification'],
  runtimeReadyOverride?: boolean,
): string =>
  formatPrometheusDescriptors(
    collectPrometheusMetrics(state, config, provenance, provenanceVerification, runtimeReadyOverride),
  )

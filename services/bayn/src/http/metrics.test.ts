import { describe, expect, test } from 'bun:test'

import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleOperationsCondition, CycleOperationsReason } from '../cycle/observability'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { Authority, KillState, ReconciliationStatus } from '../execution/contracts'
import { initialState, type RuntimeState } from '../runtime-state'
import { config, provenance } from '../testing/runtime-fixtures'
import { collectPrometheusMetrics, renderPrometheusMetrics } from './metrics'
import {
  formatPrometheusDescriptors,
  gauge,
  infoGauge,
  microsToPrometheusDollars,
  oneHotGauge,
  prometheusLabel,
  prometheusNumber,
} from './prometheus'

describe('prometheus metric descriptors and formatter', () => {
  test('escapes label values and formats scalar, info, and one-hot descriptors', () => {
    const rendered = formatPrometheusDescriptors([
      gauge('bayn_example_scalar', 'Example scalar metric.', prometheusNumber(42)),
      infoGauge('bayn_example_info', 'Example info metric.', {
        quoted: 'a"b\\c\nd',
      }),
      oneHotGauge(
        'bayn_example_state',
        'Example state metric.',
        'state',
        ['alpha', 'beta'] as const,
        (s) => s === 'beta',
      ),
    ])
    expect(rendered).toBe(
      [
        '# HELP bayn_example_scalar Example scalar metric.',
        '# TYPE bayn_example_scalar gauge',
        'bayn_example_scalar 42',
        '# HELP bayn_example_info Example info metric.',
        '# TYPE bayn_example_info gauge',
        'bayn_example_info{quoted="a\\"b\\\\c\\nd"} 1',
        '# HELP bayn_example_state Example state metric.',
        '# TYPE bayn_example_state gauge',
        'bayn_example_state{state="alpha"} 0',
        'bayn_example_state{state="beta"} 1',
        '',
      ].join('\n'),
    )
    expect(prometheusLabel('a\\b\n"c"')).toBe('a\\\\b\\n\\"c\\"')
    expect(prometheusNumber(Number.NaN)).toBe('0')
    expect(microsToPrometheusDollars('-1234567')).toBe('-1.234567')
    expect(microsToPrometheusDollars('5')).toBe('0.000005')
  })

  test('renders complete cycle, funnel, broker, accounting, forward performance, and build descriptors', () => {
    const base = initialState({})
    const richState: RuntimeState = {
      ...base,
      status: 'READY',
      health: {
        ...base.health,
        checkedAt: '2026-09-17T14:35:00.000Z',
        dependencies: {
          ...base.health.dependencies,
          postgresql: { status: 'AVAILABLE', checkedAt: '2026-09-17T14:35:00.000Z', error: null },
          signal: { status: 'AVAILABLE', checkedAt: '2026-09-17T14:35:00.000Z', error: null },
          tigerBeetle: { status: 'AVAILABLE', checkedAt: '2026-09-17T14:35:00.000Z', error: null },
          cycle: { status: 'AVAILABLE', checkedAt: '2026-09-17T14:35:00.000Z', error: null },
          cycleRunner: { status: 'AVAILABLE', checkedAt: '2026-09-17T14:35:00.000Z', error: null },
        },
      },
      capitalActivation: {
        _tag: 'Realized',
        requestHash: 'e'.repeat(64),
        generationHash: 'b'.repeat(64),
        grant: 'Research',
        scope: 'Standing',
      },
      broker: {
        configured: true,
        accountId: 'paper-acct-1',
        expectedAccountId: 'paper-acct-1',
        accountBound: true,
        readAvailable: true,
        checkedAt: '2026-09-17T14:35:00.000Z',
        executionEligible: true,
        executionDisabledReason: null,
        error: null,
      },
      autonomousCycleLoop: {
        configured: true,
        owner: 'Restate',
        startedAt: '2026-09-17T13:00:00.000Z',
        lastPass: {
          result: 'SUCCESS',
          observedAt: '2026-09-17T14:34:50.000Z',
          outcome: 'ALREADY_ACQUIRED',
        },
      },
      executionController: {
        configured: true,
        controllerKey: 'primary',
        planHash: 'f'.repeat(64),
        readAvailable: true,
        checkedAt: '2026-09-17T14:35:00.000Z',
        error: null,
        status: {
          schemaVersion: 1,
          controllerKey: 'primary',
          planHash: 'f'.repeat(64),
          active: true,
          epoch: 2,
          nextSequence: 11,
          lastSequence: 10,
          lastOutcome: ExecutionControllerOutcome.Completed,
          lastReceiptHash: 'a'.repeat(64),
          completedAt: '2026-09-17T14:34:55.000Z',
          nextDueAt: '2026-09-17T14:35:15.000Z',
        },
      },
      cycle: {
        ...base.cycle,
        condition: CycleOperationsCondition.Running,
        reason: CycleOperationsReason.Active,
        checkedAt: '2026-09-17T14:35:00.000Z',
        unfinishedCycleCount: 1,
        attemptAgeMs: 12_500,
        zeroMutation: false,
        reconciliationAgeMs: 3_000,
        reconciliationCoversLatestMutation: true,
        oldestUnresolvedMutationAgeMs: 0,
        authority: {
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          generationHash: 'b'.repeat(64),
          reason: null,
          updatedAt: '2026-09-17T13:00:00.000Z',
        },
        reconciliation: {
          accountId: 'paper-acct-1',
          reconciliationId: 'rec-1',
          status: ReconciliationStatus.Exact,
          discrepancyCount: 0,
          reconciledAt: '2026-09-17T14:34:57.000Z',
          coversLatestMutation: true,
        },
        current: {
          cycleId: 'cycle-1',
          accountId: 'paper-acct-1',
          signalSessionDate: '2026-09-17',
          executionSessionDate: '2026-09-17',
          executionCalendarSchemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
          phase: CycleState.Active,
          snapshotId: 'snap-1',
          decisionHash: 'c'.repeat(64),
          terminalReason: null,
          publicationDeadlineAt: null,
          submissionOpenAt: '2026-09-17T13:30:00.000Z',
          submissionCutoffAt: '2026-09-17T19:50:00.000Z',
          executionOpenAt: '2026-09-17T13:30:00.000Z',
          executionCloseAt: '2026-09-17T20:00:00.000Z',
          createdAt: '2026-09-17T13:30:01.000Z',
          updatedAt: '2026-09-17T14:34:47.500Z',
          terminalAt: null,
        },
        last: {
          cycleId: 'cycle-0',
          accountId: 'paper-acct-1',
          signalSessionDate: '2026-09-16',
          executionSessionDate: '2026-09-16',
          executionCalendarSchemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
          phase: CycleState.Completed,
          snapshotId: 'snap-0',
          decisionHash: 'd'.repeat(64),
          terminalReason: CycleTerminalReason.UnusedEntryExpired,
          publicationDeadlineAt: null,
          submissionOpenAt: '2026-09-16T13:30:00.000Z',
          submissionCutoffAt: '2026-09-16T19:50:00.000Z',
          executionOpenAt: '2026-09-16T13:30:00.000Z',
          executionCloseAt: '2026-09-16T20:00:00.000Z',
          createdAt: '2026-09-16T13:30:01.000Z',
          updatedAt: '2026-09-16T19:55:00.000Z',
          terminalAt: '2026-09-16T19:55:00.000Z',
        },
        releasedStopGap: { awaitingMs: 28231, confirmedMs: 119415 },
        mutations: {
          eventCount: 4,
          recoveryFoundCount: 1,
          approvedIntentCount: 0,
          acknowledgedIntentCount: 1,
          unresolvedCount: 0,
          oldestUnresolvedAt: null,
          latestOccurredAt: '2026-09-17T13:31:08.000Z',
        },
        execution: {
          decision: {
            targetPlanStatus: 'PLANNED',
            targetPlanReason: 'SELECTED',
            candidateScreen: null,
            dispatchable: true,
            targetCount: 2,
            orderedIntentCount: 2,
            createdAt: '2026-09-17T13:31:05.000Z',
            marketDataObservedAt: '2026-09-17T13:31:04.000Z',
            barCount: 10,
            quoteCount: 20,
            tradeCount: 30,
            riskBlockReason: 'BUYING_POWER_EXCEEDED',
            riskBlockReasonCount: 1,
          },
          intentCount: 2,
          orderCount: 2,
          executedOrderCount: 1,
          plannedIntentCount: 0,
          approvedIntentCount: 0,
          ioStartedIntentCount: 0,
          acknowledgedIntentCount: 1,
          unknownIntentCount: 0,
          terminalIntentCount: 1,
          recoveredIntentCount: 0,
          filledIntentCount: 1,
          canceledIntentCount: 0,
          expiredIntentCount: 0,
          rejectedIntentCount: 0,
          blockedIntentCount: 0,
          openOrderCount: 1,
          filledOrderCount: 1,
          canceledOrderCount: 0,
          expiredOrderCount: 0,
          rejectedOrderCount: 0,
          fillCount: 1,
          buyFillCount: 1,
          sellFillCount: 0,
          latestIntentAt: '2026-09-17T13:31:06.000Z',
          latestOrderAt: '2026-09-17T13:31:07.000Z',
          latestFillAt: '2026-09-17T13:31:08.000Z',
          maximumIntentToSubmitLatencyMs: 250,
          maximumOrderObservationLatencyMs: 500,
          maximumIntentToBrokerFillLatencyMs: 1_200,
          maximumFillIngestionLatencyMs: 300,
          latencyClockRegressionCount: 0,
          maximumOrderAcknowledgementLatencyMs: 120,
          maximumFillLatencyMs: 1_500,
          positionSnapshotObservedAt: '2026-09-17T14:34:56.000Z',
          positionCount: 1,
          grossExposureMicros: '1500000000',
          netExposureMicros: '1500000000',
          unrealizedPnlMicros: '-25500000',
          cashMicros: '8500000000',
          equityMicros: '9974500000',
          buyingPowerMicros: '18500000000',
          accountObservedAt: '2026-09-17T14:34:56.000Z',
        },
        economics: {
          accounting: {
            scope: 'ACCOUNT_HISTORY',
            fillCount: 3,
            transactionCount: 2,
            receiptCount: 2,
            realizedCloseCount: 1,
            unaccountedFillCount: 0,
            unreceiptedTransactionCount: 0,
            grossRealizedPnlMicros: '50000000',
            executionFeesMicros: '1250000',
            netRealizedPnlAfterExecutionFeesMicros: '48750000',
          },
          forwardPerformance: {
            authorityGenerationHash: 'b'.repeat(64),
            sourceRevision: provenance.sourceRevision,
            windowOpenedAt: '2026-09-17T13:30:00.000Z',
            windowClosedAt: '2026-09-17T14:00:00.000Z',
            evidenceStatus: 'SUFFICIENT',
            profitability: 'PROFITABLE',
            accountingReceiptsExact: true,
            ledgerExact: true,
            completedExecutionCount: 2,
            realizedCloseCount: 1,
            createdAt: '2026-09-17T14:00:00.000Z',
            grossRealizedPnlMicros: '50000000',
            brokerExecutionFeesMicros: '1250000',
            otherChargedCostsMicros: '250000',
            netRealizedPnlAfterCostsMicros: '48500000',
            netRealizedReturnDecimal: '0.004850',
          },
          forwardPerformanceUnavailableReason: null,
        },
      },
    }

    const descriptors = collectPrometheusMetrics(richState, config, provenance, config.build.verification, true)
    const rendered = renderPrometheusMetrics(richState, config, provenance, config.build.verification, true)

    expect(descriptors.length).toBeGreaterThan(60)
    expect(rendered).toContain('bayn_cycle_released_stop_gap_seconds{evidence="awaiting"} 28.231\n')
    expect(rendered).toContain('bayn_cycle_released_stop_gap_seconds{evidence="confirmed"} 119.415\n')
    expect(rendered).toContain('bayn_runtime_ready 1\n')
    expect(rendered).toContain('bayn_broker_unrealized_pnl_dollars -25.500000\n')
    expect(rendered).toContain('bayn_forward_performance_total_costs_dollars 1.500000\n')
    expect(rendered).toContain('bayn_cycle_risk_block_info{reason="buying_power_exceeded"} 1\n')
    expect(rendered).toContain('bayn_execution_session_condition{condition="executing"} 1\n')
    expect(rendered.endsWith('\n')).toBe(true)
    const unavailable = { ...richState, cycle: { ...richState.cycle, condition: CycleOperationsCondition.Unknown } }
    expect(renderPrometheusMetrics(unavailable, config, provenance, config.build.verification, false)).not.toContain(
      'bayn_cycle_released_stop_gap_seconds',
    )
  })
})

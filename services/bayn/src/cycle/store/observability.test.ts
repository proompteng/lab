import { describe, expect, test } from 'bun:test'

import { DateTime, Result } from 'effect'

import { Authority, KillState, ReconciliationStatus } from '../../execution/contracts'
import { CycleState, CycleTerminalReason } from '../model'
import { EntryAllocationReason } from '../entry-allocation-observation'
import { ForwardPerformanceUnavailableReason } from '../observability'
import {
  decodeCycleObservabilityProjectionRows,
  projectCycleObservabilityRow,
  type CycleObservabilityProjectionRow,
} from './observability'

const sqlTimestamp = (value: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(value))

const emptyExecutionFunnel = (): CycleObservabilityProjectionRow['execution_funnel'] => ({
  decision: null,
  intentCount: 0,
  plannedIntentCount: 0,
  approvedIntentCount: 0,
  ioStartedIntentCount: 0,
  acknowledgedIntentCount: 0,
  unknownIntentCount: 0,
  terminalIntentCount: 0,
  recoveredIntentCount: 0,
  filledIntentCount: 0,
  canceledIntentCount: 0,
  expiredIntentCount: 0,
  rejectedIntentCount: 0,
  blockedIntentCount: 0,
  orderCount: 0,
  openOrderCount: 0,
  filledOrderCount: 0,
  executedOrderCount: 0,
  canceledOrderCount: 0,
  expiredOrderCount: 0,
  rejectedOrderCount: 0,
  fillCount: 0,
  buyFillCount: 0,
  sellFillCount: 0,
  latestIntentAt: null,
  latestOrderAt: null,
  latestFillAt: null,
  maximumIntentToSubmitLatencyMs: null,
  maximumOrderAcknowledgementLatencyMs: null,
  maximumOrderObservationLatencyMs: null,
  maximumIntentToBrokerFillLatencyMs: null,
  maximumFillIngestionLatencyMs: null,
  latencyClockRegressionCount: 0,
  maximumFillLatencyMs: null,
  positionSnapshotObservedAt: null,
  positionCount: null,
  grossExposureMicros: null,
  netExposureMicros: null,
  unrealizedPnlMicros: null,
  accountObservedAt: null,
  cashMicros: null,
  equityMicros: null,
  buyingPowerMicros: null,
})

const emptyRow = (): CycleObservabilityProjectionRow => ({
  current_cycle_id: null,
  current_account_id: null,
  current_signal_session_date: null,
  current_execution_session_date: null,
  current_execution_calendar_schema_version: null,
  current_state: null,
  current_snapshot_id: null,
  current_decision_hash: null,
  current_terminal_reason: null,
  current_publication_deadline_at: null,
  current_submission_open_at: null,
  current_submission_cutoff_at: null,
  current_execution_open_at: null,
  current_execution_close_at: null,
  current_created_at: null,
  current_updated_at: null,
  current_terminal_at: null,
  last_cycle_id: null,
  last_account_id: null,
  last_signal_session_date: null,
  last_execution_session_date: null,
  last_execution_calendar_schema_version: null,
  last_state: null,
  last_snapshot_id: null,
  last_decision_hash: null,
  last_terminal_reason: null,
  last_publication_deadline_at: null,
  last_submission_open_at: null,
  last_submission_cutoff_at: null,
  last_execution_open_at: null,
  last_execution_close_at: null,
  last_created_at: null,
  last_updated_at: null,
  last_terminal_at: null,
  selected_account_id: null,
  account_mismatch: false,
  unfinished_cycle_count: 0,
  concurrent_holdings: null,
  released_stop_gap: { awaitingMs: 0, confirmedMs: 0 },
  authority_generation_hash: null,
  authority_maximum: null,
  authority_effective: null,
  authority_kill: null,
  authority_reason: null,
  authority_updated_at: null,
  reconciliation_id: null,
  reconciliation_account_id: null,
  reconciliation_status: null,
  reconciliation_discrepancy_count: null,
  reconciled_at: null,
  reconciliation_covers_latest_mutation: null,
  mutation_event_count: 0,
  mutation_recovery_found_count: 0,
  approved_intent_count: 0,
  acknowledged_intent_count: 0,
  unresolved_mutation_count: 0,
  oldest_unresolved_mutation_at: null,
  latest_mutation_at: null,
  execution_funnel: emptyExecutionFunnel(),
  accounting_fill_count: 0,
  accounting_transaction_count: 0,
  accounting_receipt_count: 0,
  accounting_realized_close_count: 0,
  unaccounted_fill_count: 0,
  unreceipted_transaction_count: 0,
  accounting_gross_realized_pnl_micros: '0',
  accounting_execution_fees_micros: '0',
  accounting_net_realized_pnl_after_execution_fees_micros: '0',
  performance_receipt_created_at: null,
  performance_authority_generation_hash: null,
  performance_source_revision: null,
  performance_window_opened_at: null,
  performance_window_closed_at: null,
  performance_evidence_status: null,
  performance_profitability: null,
  performance_gross_realized_pnl_micros: null,
  performance_broker_execution_fees_micros: null,
  performance_other_charged_costs_micros: null,
  performance_net_realized_pnl_after_costs_micros: null,
  performance_net_realized_return_decimal: null,
  performance_completed_execution_count: null,
  performance_realized_close_count: null,
  performance_accounting_receipts_exact: null,
  performance_ledger_exact: null,
})

const currentCycleRow = (): CycleObservabilityProjectionRow => ({
  ...emptyRow(),
  current_cycle_id: '1'.repeat(64),
  current_account_id: 'paper-account-1',
  current_signal_session_date: '2026-07-24',
  current_execution_session_date: '2026-07-27',
  current_execution_calendar_schema_version: 'bayn.alpaca-market-calendar-observation.v2',
  current_state: CycleState.Pending,
  current_snapshot_id: '2'.repeat(64),
  current_decision_hash: null,
  current_terminal_reason: null,
  current_submission_open_at: sqlTimestamp('2026-07-27T13:00:00.000Z'),
  current_submission_cutoff_at: sqlTimestamp('2026-07-27T13:28:00.000Z'),
  current_execution_open_at: sqlTimestamp('2026-07-27T13:30:00.000Z'),
  current_execution_close_at: sqlTimestamp('2026-07-27T20:00:00.000Z'),
  current_created_at: sqlTimestamp('2026-07-24T21:00:00.000Z'),
  current_updated_at: sqlTimestamp('2026-07-24T21:01:00.000Z'),
})

describe('cycle observability projection', () => {
  test('retains a bounded allocation explanation on the last cycle when the next session is already active', () => {
    const current = currentCycleRow()
    const row = {
      ...current,
      last_cycle_id: '9'.repeat(64),
      last_account_id: current.current_account_id,
      last_signal_session_date: current.current_signal_session_date,
      last_execution_session_date: current.current_execution_session_date,
      last_execution_calendar_schema_version: current.current_execution_calendar_schema_version,
      last_state: CycleState.NoTrade,
      last_submission_open_at: current.current_submission_open_at,
      last_submission_cutoff_at: current.current_submission_cutoff_at,
      last_execution_open_at: current.current_execution_open_at,
      last_execution_close_at: current.current_execution_close_at,
      last_created_at: current.current_created_at,
      last_updated_at: current.current_updated_at,
      last_entry_allocation: {
        noTrade: true,
        positiveTarget: true,
        flat: true,
        allocationCapitalMicros: '0',
        priorRecordedTurnoverMicros: '1100000000',
        maximumTurnoverMicros: '1000000000',
      },
    }
    const projection = Result.getOrThrow(projectCycleObservabilityRow(row))
    expect(projection.last?.entryAllocationReason).toBe(EntryAllocationReason.TurnoverBudgetExhausted)
    expect(projection.current?.entryAllocationReason).toBeUndefined()
    expect(projection.last?.terminalReason).toBeNull()
    expect(Result.isSuccess(decodeCycleObservabilityProjectionRows([row]))).toBe(true)
  })

  test('decodes the unknown SQL projection once at the adapter boundary', () => {
    expect(decodeCycleObservabilityProjectionRows([emptyRow()])).toEqual(Result.succeed([emptyRow()]))
    expect(decodeCycleObservabilityProjectionRows([{ ...emptyRow(), unfinished_cycle_count: '0' }])).toMatchObject({
      _tag: 'Failure',
    })
  })

  test.each([
    { performance_source_revision: 'unknown' },
    { performance_window_opened_at: '2026-07-24T13:30:00.000+00:00' },
    { performance_window_closed_at: '2026-02-30T20:00:00.000Z' },
  ])('rejects malformed present receipt provenance at the SQL boundary (%j)', (invalid) => {
    expect(decodeCycleObservabilityProjectionRows([{ ...emptyRow(), ...invalid }])).toMatchObject({
      _tag: 'Failure',
    })
  })

  test('projects the empty durable state without effects', () => {
    expect(projectCycleObservabilityRow(emptyRow())).toEqual(
      Result.succeed({
        current: null,
        last: null,
        releasedStopGap: { awaitingMs: 0, confirmedMs: 0 },
        unfinishedCycleCount: 0,
        authority: null,
        reconciliation: null,
        mutations: {
          eventCount: 0,
          recoveryFoundCount: 0,
          approvedIntentCount: 0,
          acknowledgedIntentCount: 0,
          unresolvedCount: 0,
          oldestUnresolvedAt: null,
          latestOccurredAt: null,
        },
        execution: emptyExecutionFunnel(),
        economics: {
          accounting: {
            scope: 'ACCOUNT_HISTORY',
            fillCount: 0,
            transactionCount: 0,
            receiptCount: 0,
            realizedCloseCount: 0,
            unaccountedFillCount: 0,
            unreceiptedTransactionCount: 0,
            grossRealizedPnlMicros: '0',
            executionFeesMicros: '0',
            netRealizedPnlAfterExecutionFeesMicros: '0',
          },
          forwardPerformance: null,
          forwardPerformanceUnavailableReason: ForwardPerformanceUnavailableReason.NoPersistedReceipt,
        },
      }),
    )
  })

  test('projects complete cycle, authority, reconciliation, and mutation facts', () => {
    const row: CycleObservabilityProjectionRow = {
      ...currentCycleRow(),
      unfinished_cycle_count: 1,
      authority_generation_hash: '3'.repeat(64),
      authority_maximum: Authority.Observe,
      authority_effective: Authority.Observe,
      authority_kill: KillState.Clear,
      authority_reason: null,
      authority_updated_at: '2026-07-24T21:02:00.000Z',
      reconciliation_id: '4'.repeat(64),
      reconciliation_account_id: 'paper-account-1',
      reconciliation_status: ReconciliationStatus.Exact,
      reconciliation_discrepancy_count: 0,
      reconciled_at: sqlTimestamp('2026-07-24T21:03:00.000Z'),
      reconciliation_covers_latest_mutation: true,
      mutation_event_count: 2,
      mutation_recovery_found_count: 1,
      approved_intent_count: 3,
      acknowledged_intent_count: 1,
      unresolved_mutation_count: 1,
      oldest_unresolved_mutation_at: sqlTimestamp('2026-07-24T21:04:00.000Z'),
      latest_mutation_at: sqlTimestamp('2026-07-24T21:05:00.000Z'),
    }

    const projected = projectCycleObservabilityRow(row)
    expect(Result.isSuccess(projected)).toBe(true)
    if (Result.isFailure(projected)) return expect.unreachable(projected.failure.message)
    expect(projected.success).toMatchObject({
      current: {
        cycleId: '1'.repeat(64),
        accountId: 'paper-account-1',
        phase: CycleState.Pending,
        submissionOpenAt: '2026-07-27T13:00:00.000Z',
      },
      unfinishedCycleCount: 1,
      authority: {
        generationHash: '3'.repeat(64),
        maximum: Authority.Observe,
        effective: Authority.Observe,
        kill: KillState.Clear,
      },
      reconciliation: {
        reconciliationId: '4'.repeat(64),
        status: ReconciliationStatus.Exact,
        discrepancyCount: 0,
        coversLatestMutation: true,
      },
      mutations: {
        eventCount: 2,
        recoveryFoundCount: 1,
        approvedIntentCount: 3,
        acknowledgedIntentCount: 1,
        unresolvedCount: 1,
        oldestUnresolvedAt: '2026-07-24T21:04:00.000Z',
        latestOccurredAt: '2026-07-24T21:05:00.000Z',
      },
    })
  })

  test('returns every incomplete projection as typed failure data without throwing', () => {
    const cases = [
      {
        row: { ...emptyRow(), current_cycle_id: '1'.repeat(64) },
        message: 'current cycle projection is incomplete',
      },
      {
        row: { ...emptyRow(), last_cycle_id: '2'.repeat(64) },
        message: 'last cycle projection is incomplete',
      },
      {
        row: { ...emptyRow(), authority_maximum: Authority.Observe },
        message: 'durable authority projection is incomplete',
      },
      {
        row: { ...emptyRow(), reconciliation_id: '3'.repeat(64) },
        message: 'reconciliation projection is incomplete',
      },
      {
        row: { ...emptyRow(), performance_receipt_created_at: sqlTimestamp('2026-07-24T21:06:00.000Z') },
        message: 'forward-performance economics projection is incomplete',
      },
      {
        row: { ...emptyRow(), performance_authority_generation_hash: 'a'.repeat(64) },
        message: 'forward-performance economics projection is incomplete',
      },
    ] as const

    for (const testCase of cases) {
      expect(() => projectCycleObservabilityRow(testCase.row)).not.toThrow()
      const projected = projectCycleObservabilityRow(testCase.row)
      expect(Result.isFailure(projected)).toBe(true)
      if (Result.isSuccess(projected)) return expect.unreachable('incomplete projection unexpectedly succeeded')
      expect(projected.failure).toMatchObject({
        _tag: 'CycleObservabilityError',
        operation: 'read',
        failure: 'invariant',
        message: testCase.message,
      })
    }
  })

  test('separates account history and retained receipt provenance from the current authority', () => {
    const row: CycleObservabilityProjectionRow = {
      ...emptyRow(),
      authority_generation_hash: 'a'.repeat(64),
      authority_maximum: Authority.Execution,
      authority_effective: Authority.Execution,
      authority_kill: KillState.Clear,
      authority_updated_at: '2026-07-27T13:00:00.000Z',
      accounting_fill_count: 4,
      accounting_transaction_count: 4,
      accounting_receipt_count: 4,
      accounting_realized_close_count: 2,
      accounting_gross_realized_pnl_micros: '12500000',
      accounting_execution_fees_micros: '500000',
      accounting_net_realized_pnl_after_execution_fees_micros: '12000000',
      performance_receipt_created_at: sqlTimestamp('2026-07-24T21:06:00.000Z'),
      performance_authority_generation_hash: 'b'.repeat(64),
      performance_source_revision: 'c'.repeat(40),
      performance_window_opened_at: '2026-07-24T13:30:00.000Z',
      performance_window_closed_at: '2026-07-24T21:06:00.000Z',
      performance_evidence_status: 'SUFFICIENT',
      performance_profitability: 'PROFITABLE',
      performance_gross_realized_pnl_micros: '12500000',
      performance_broker_execution_fees_micros: '500000',
      performance_other_charged_costs_micros: '250000',
      performance_net_realized_pnl_after_costs_micros: '11750000',
      performance_net_realized_return_decimal: '0.011750',
      performance_completed_execution_count: 4,
      performance_realized_close_count: 2,
      performance_accounting_receipts_exact: true,
      performance_ledger_exact: true,
    }

    const projected = projectCycleObservabilityRow(row)
    expect(Result.isSuccess(projected)).toBe(true)
    if (Result.isFailure(projected)) return expect.unreachable(projected.failure.message)
    expect(projected.success.economics).toEqual({
      accounting: {
        scope: 'ACCOUNT_HISTORY',
        fillCount: 4,
        transactionCount: 4,
        receiptCount: 4,
        realizedCloseCount: 2,
        unaccountedFillCount: 0,
        unreceiptedTransactionCount: 0,
        grossRealizedPnlMicros: '12500000',
        executionFeesMicros: '500000',
        netRealizedPnlAfterExecutionFeesMicros: '12000000',
      },
      forwardPerformance: {
        createdAt: '2026-07-24T21:06:00.000Z',
        authorityGenerationHash: 'b'.repeat(64),
        sourceRevision: 'c'.repeat(40),
        windowOpenedAt: '2026-07-24T13:30:00.000Z',
        windowClosedAt: '2026-07-24T21:06:00.000Z',
        evidenceStatus: 'SUFFICIENT',
        profitability: 'PROFITABLE',
        grossRealizedPnlMicros: '12500000',
        brokerExecutionFeesMicros: '500000',
        otherChargedCostsMicros: '250000',
        netRealizedPnlAfterCostsMicros: '11750000',
        netRealizedReturnDecimal: '0.011750',
        completedExecutionCount: 4,
        realizedCloseCount: 2,
        accountingReceiptsExact: true,
        ledgerExact: true,
      },
      forwardPerformanceUnavailableReason: null,
    })
    expect(projected.success.authority?.generationHash).toBe('a'.repeat(64))
    expect(Result.isSuccess(decodeCycleObservabilityProjectionRows([row]))).toBe(true)
    expect(
      Result.isSuccess(
        decodeCycleObservabilityProjectionRows([{ ...row, performance_source_revision: 'c'.repeat(64) }]),
      ),
    ).toBe(true)

    const withoutProvenance = projectCycleObservabilityRow({
      ...row,
      performance_source_revision: null,
      performance_window_opened_at: null,
      performance_window_closed_at: null,
    })
    expect(Result.isSuccess(withoutProvenance)).toBe(true)
    if (Result.isFailure(withoutProvenance)) return expect.unreachable(withoutProvenance.failure.message)
    expect(withoutProvenance.success.economics?.forwardPerformance).toMatchObject({
      authorityGenerationHash: 'b'.repeat(64),
      sourceRevision: null,
      windowOpenedAt: null,
      windowClosedAt: null,
    })
  })

  test('projects the current cycle opportunity-to-fill funnel and broker exposure', () => {
    const row: CycleObservabilityProjectionRow = {
      ...currentCycleRow(),
      execution_funnel: {
        ...emptyExecutionFunnel(),
        decision: {
          createdAt: '2026-07-27T13:35:05.000Z',
          marketDataObservedAt: '2026-07-27T13:35:05.000Z',
          barCount: 50,
          quoteCount: 10,
          tradeCount: 10,
          targetPlanStatus: 'PLANNED',
          targetPlanReason: null,
          candidateScreen: null,
          targetCount: 2,
          orderedIntentCount: 2,
          dispatchable: true,
          riskBlockReason: null,
          riskBlockReasonCount: 0,
        },
        intentCount: 2,
        acknowledgedIntentCount: 2,
        filledIntentCount: 2,
        terminalIntentCount: 2,
        orderCount: 4,
        filledOrderCount: 1,
        executedOrderCount: 2,
        canceledOrderCount: 1,
        expiredOrderCount: 1,
        fillCount: 2,
        buyFillCount: 2,
        latestIntentAt: '2026-07-27T13:35:06.000Z',
        latestOrderAt: '2026-07-27T13:35:07.000Z',
        latestFillAt: '2026-07-27T13:35:08.000Z',
        maximumOrderAcknowledgementLatencyMs: 1_000,
        maximumFillLatencyMs: 2_000,
        positionSnapshotObservedAt: '2026-07-27T13:35:08.000Z',
        positionCount: 2,
        grossExposureMicros: '800000000',
        netExposureMicros: '800000000',
        unrealizedPnlMicros: '1250000',
        accountObservedAt: '2026-07-27T13:35:08.000Z',
        cashMicros: '99200000000',
        equityMicros: '100001250000',
        buyingPowerMicros: '396800000000',
      },
    }

    const projected = projectCycleObservabilityRow(row)
    expect(Result.isSuccess(projected)).toBe(true)
    if (Result.isFailure(projected)) return expect.unreachable(projected.failure.message)
    expect(projected.success.execution).toEqual(row.execution_funnel)
  })

  test('keeps explicit account mismatch ahead of other incomplete row failures', () => {
    const row: CycleObservabilityProjectionRow = {
      ...emptyRow(),
      current_cycle_id: '1'.repeat(64),
      selected_account_id: 'paper-account-expected',
      account_mismatch: true,
    }

    const projected = projectCycleObservabilityRow(row)
    expect(Result.isFailure(projected)).toBe(true)
    if (Result.isSuccess(projected)) return expect.unreachable('account mismatch unexpectedly succeeded')
    expect(projected.failure).toMatchObject({
      failure: 'invariant',
      message: 'configured account paper-account-expected differs from the projected current or last cycle',
    })
  })

  test('preserves terminal cycle fields without deriving missing values', () => {
    const row: CycleObservabilityProjectionRow = {
      ...currentCycleRow(),
      current_cycle_id: null,
      current_account_id: null,
      current_signal_session_date: null,
      current_execution_session_date: null,
      current_execution_calendar_schema_version: null,
      current_state: null,
      current_snapshot_id: null,
      current_submission_open_at: null,
      current_submission_cutoff_at: null,
      current_execution_open_at: null,
      current_execution_close_at: null,
      current_created_at: null,
      current_updated_at: null,
      last_cycle_id: '5'.repeat(64),
      last_account_id: 'paper-account-1',
      last_signal_session_date: '2026-07-24',
      last_execution_session_date: '2026-07-27',
      last_execution_calendar_schema_version: 'bayn.alpaca-market-calendar-observation.v2',
      last_state: CycleState.Blocked,
      last_snapshot_id: '6'.repeat(64),
      last_decision_hash: null,
      last_terminal_reason: CycleTerminalReason.MissedPublication,
      last_submission_open_at: sqlTimestamp('2026-07-27T13:00:00.000Z'),
      last_submission_cutoff_at: sqlTimestamp('2026-07-27T13:28:00.000Z'),
      last_execution_open_at: sqlTimestamp('2026-07-27T13:30:00.000Z'),
      last_execution_close_at: sqlTimestamp('2026-07-27T20:00:00.000Z'),
      last_created_at: sqlTimestamp('2026-07-24T21:00:00.000Z'),
      last_updated_at: sqlTimestamp('2026-07-24T21:10:00.000Z'),
      last_terminal_at: sqlTimestamp('2026-07-24T21:10:00.000Z'),
    }

    const projected = projectCycleObservabilityRow(row)
    expect(Result.isSuccess(projected)).toBe(true)
    if (Result.isFailure(projected)) return expect.unreachable(projected.failure.message)
    expect(projected.success.last).toMatchObject({
      cycleId: '5'.repeat(64),
      phase: CycleState.Blocked,
      terminalReason: CycleTerminalReason.MissedPublication,
      terminalAt: '2026-07-24T21:10:00.000Z',
    })
  })
})

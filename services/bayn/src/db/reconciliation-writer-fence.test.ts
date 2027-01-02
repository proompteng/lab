import { describe, expect, test } from 'bun:test'

import { Effect, Exit, Result, Semaphore } from 'effect'

import { prepareCashSettlement } from '../accounting/cash-settlement'
import { prepareAccounting, AccountingInventorySide, brokerFeeLedgerPlan } from '../accounting/domain'
import type { FillEventInput } from '../broker/observations'
import { sourceTimestamp } from '../broker/observations'
import { AccountStatus, Broker, OrderSide, ReconciliationStatus, type Fill } from '../execution/contracts'
import { planAccountingReceipt } from '../execution/store-decisions'
import type { WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import type { JournalService } from '../ledger'
import { hashLedgerPlanResult, type LedgerPlan } from '../ledger-plan'
import type { Observed } from '../reconciliation/broker-reconciler-model'
import type { FeeActivity } from '../broker/alpaca/model'
import { postgresQueryFixture } from '../testing/postgres-fixture.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { makeAccountingInterpreter } from './execution-store/accounting'
import type { BrokerEventInterpreter } from './execution-store/broker-events'
import {
  makeReconciliation,
  ReconciliationStoreError,
  type BrokerSnapshot,
  type ReconciliationIngestion,
} from './reconciliation'

const accountId = 'paper-account-tb-writer-fence-unit'
const openingAt = '2026-12-28T14:00:00.000Z'
const observedAt = '2026-12-28T15:00:00.000Z'
const hash = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))

const makeBaseSnapshot = (overrides?: Partial<BrokerSnapshot>): BrokerSnapshot => ({
  account: {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: '1000000000',
    equityMicros: '1000000000',
    buyingPowerMicros: '1000000000',
    observedAt,
  },
  cashReportingQuantumMicros: '1',
  positions: [],
  positionsObservedAt: observedAt,
  positionSnapshotId: hash('pos-snap'),
  accountEventId: hash('acct-event'),
  orders: [],
  ordersObservedAt: observedAt,
  fills: [],
  fees: [],
  valuation: {
    schemaVersion: 'bayn.paper-valuation.v1',
    valuationId: hash('val'),
    accountId,
    sourceHash: hash('val-src'),
    cashMicros: '1000000000',
    longMarketValueMicros: '0',
    shortMarketValueMicros: '0',
    equityMicros: '1000000000',
    asOf: observedAt,
  },
  reconciledAt: observedAt,
  ...overrides,
})

interface MockDbState {
  txFp: string
  fillsFp: string
  fillEventsFp: string
  receiptsFp: string
  intentsFp: string
  mutationsFp: string
  childrenFp: string
  settlementsFp: string
  feesFp: string
  accrualsFp: string
  matchesFp: string
  correctionsFp: string
  acksFp: string
  authorityVersion: string
  authorityKillState: string
  latestReconciliationId: string | null
  be30CommandsFp: string
  openingCashMicros: string
  pendingPosting: boolean
  cashSettlementPosted: boolean
  feeActivityPosted: boolean
  feeActivityAcked: boolean
  feeAccrualPosted: boolean
  feeAccrualAcked: boolean
  committedTxInsertBatches: number
  uncommittedTxInsertBatches: number
  receiptInsertBatches: number
  settlementPrepSawReceipts: boolean[]
  reconciliationInserts: number
  feeActivity?: Observed<FeeActivity>
  cashSettlementRecord?: Record<string, unknown>
  feeAccrualRecord?: Record<string, unknown>
  fillEvent?: FillEventInput
  fillEventId?: string
  preparedFill?: ReturnType<typeof prepareAccounting> extends Result.Result<infer A, infer _E> ? A : never
}

const makeTrackedHarness = (initial: Partial<MockDbState> = {}) => {
  const state: MockDbState = {
    txFp: 'tx:1',
    fillsFp: 'fills:1',
    fillEventsFp: 'fe:1',
    receiptsFp: 'rcpt:1',
    intentsFp: 'int:1',
    mutationsFp: 'mut:1',
    childrenFp: 'ch:1',
    settlementsFp: 'set:1',
    feesFp: 'fee:1',
    accrualsFp: 'acc:1',
    matchesFp: 'mat:1',
    correctionsFp: 'cor:1',
    acksFp: 'ack:1',
    authorityVersion: '1',
    authorityKillState: 'CLEAR',
    latestReconciliationId: null,
    be30CommandsFp: 'be30:1',
    openingCashMicros: '1000000000',
    pendingPosting: false,
    cashSettlementPosted: true,
    feeActivityPosted: true,
    feeActivityAcked: true,
    feeAccrualPosted: true,
    feeAccrualAcked: true,
    committedTxInsertBatches: 0,
    uncommittedTxInsertBatches: 0,
    receiptInsertBatches: 0,
    settlementPrepSawReceipts: [],
    reconciliationInserts: 0,
    ...initial,
  }

  let fenceDepth = 0
  let txCounter = 0
  const postFenceDepths: number[] = []
  const verifyFenceDepths: number[] = []
  const committedAtPost: number[] = []
  const postedPlans: LedgerPlan[] = []
  let onVerify: ((attempt: number) => void) | undefined
  let verifyAttempts = 0

  const sql = Object.assign(
    postgresQueryFixture((strings, ...values) => {
      const query = strings.join(' ').replace(/\s+/g, ' ').trim()

      if (query.includes('pg_advisory_xact_lock')) return Effect.succeed([])

      if (query.includes('AS pending') && query.includes('broker_fee_posting_acknowledgements')) {
        const hasPending =
          state.pendingPosting ||
          (state.cashSettlementRecord !== undefined && !state.cashSettlementPosted) ||
          (state.feeActivity !== undefined && (!state.feeActivityPosted || !state.feeActivityAcked)) ||
          (state.feeAccrualRecord !== undefined && (!state.feeAccrualPosted || !state.feeAccrualAcked))
        return Effect.succeed([{ pending: hasPending }])
      }

      if (query.includes('INSERT INTO account_cash_reporting')) {
        return Effect.succeed([])
      }

      if (query.includes('FROM account_cash_reporting')) {
        return Effect.succeed([{ quantum_micros: 1 }])
      }

      if (query.includes('FROM position_snapshots s') && query.includes('AS matches')) {
        return Effect.succeed([{ matches: true }])
      }

      if (query.includes('AS tx_fp') && query.includes('AS mutations_fp')) {
        return Effect.succeed([
          {
            tx_fp: state.txFp,
            fills_fp: state.fillsFp,
            fill_events_fp: state.fillEventsFp,
            receipts_fp: state.receiptsFp,
            intents_fp: state.intentsFp,
            mutations_fp: state.mutationsFp,
            children_fp: state.childrenFp,
            settlements_fp: state.settlementsFp,
            fees_fp: state.feesFp,
            accruals_fp: state.accrualsFp,
            matches_fp: state.matchesFp,
            corrections_fp: state.correctionsFp,
            acks_fp: state.acksFp,
            opening_cash_micros: state.openingCashMicros,
            opening_cash_observed_at: openingAt,
          },
        ])
      }

      if (query.includes('AS authority_generation_hash') && query.includes('AS latest_reconciliation_id')) {
        return Effect.succeed([
          {
            authority_generation_hash: hash('gen'),
            authority_version: state.authorityVersion,
            authority_effective: 'OBSERVE',
            authority_kill_state: state.authorityKillState,
            authority_reason: state.authorityKillState === 'ACTIVE' ? 'drift' : null,
            latest_reconciliation_id: state.latestReconciliationId,
            be30_commands_fp: state.be30CommandsFp,
          },
        ])
      }

      if (query.includes('AS cash_micros') && query.includes('FROM account_snapshots AS snapshot')) {
        return Effect.succeed([{ cash_micros: state.openingCashMicros, observed_at: openingAt }])
      }

      if (query.includes('::text AS cash') && query.includes('broker_fee_accruals')) {
        return Effect.succeed([{ cash: state.openingCashMicros }])
      }

      if (query.includes('AS "orderAccountedQuantityAtoms"')) {
        return Effect.succeed([])
      }

      if (query.includes('FROM accounting_transactions t') && query.includes('broker_cash_settlements')) {
        state.settlementPrepSawReceipts.push(state.receiptInsertBatches > 0)
        return Effect.succeed([])
      }

      if (query.includes('SELECT settlement_id,data,rounding_delta_micros::text')) {
        if (state.cashSettlementRecord === undefined) return Effect.succeed([])
        return Effect.succeed([{ ...state.cashSettlementRecord, posted: state.cashSettlementPosted }])
      }

      if (query.includes('UPDATE broker_cash_settlements SET posted_at')) {
        state.cashSettlementPosted = true
        state.settlementsFp = `${state.settlementsFp}+p`
        return Effect.succeed([])
      }

      if (query.includes('FROM broker_fee_accruals a JOIN broker_fee_accrual_cohorts')) {
        if (state.feeAccrualRecord === undefined) return Effect.succeed([])
        return Effect.succeed([{ ...state.feeAccrualRecord, posted: state.feeAccrualPosted }])
      }

      if (query.includes('UPDATE broker_fee_accruals SET posted_at')) {
        state.feeAccrualPosted = true
        state.accrualsFp = `${state.accrualsFp}+p`
        return Effect.succeed([])
      }

      if (query.includes('FROM broker_fee_posting_acknowledgements')) {
        const kind = values[1]
        if (kind === 'ACTIVITY' && state.feeActivity !== undefined && state.feeActivityAcked) {
          return Effect.succeed([{ source_id: state.feeActivity.value.activityId }])
        }
        if (kind === 'ACCRUAL' && state.feeAccrualRecord !== undefined && state.feeAccrualAcked) {
          return Effect.succeed([{ source_id: state.feeAccrualRecord['accrual_id'] }])
        }
        return Effect.succeed([])
      }

      if (query.includes('INSERT INTO broker_fee_posting_acknowledgements')) {
        const kind = values[1]
        if (kind === 'ACTIVITY') state.feeActivityAcked = true
        if (kind === 'ACCRUAL') state.feeAccrualAcked = true
        state.acksFp = `${state.acksFp}+a`
        state.pendingPosting = false
        return Effect.succeed([])
      }

      if (query.includes('AS cash_match_corrections') && query.includes('FROM broker_fee_accounting f')) {
        if (state.feeActivity === undefined) return Effect.succeed([])
        const fee = state.feeActivity.value
        const plan = brokerFeeLedgerPlan(
          accountId,
          fee.activityId,
          fee.netAmountMicros,
          fixtureConfig.tigerBeetle.ledger,
        )
        const contentHash = Result.getOrThrow(canonicalHashV1Result({ schemaVersion: 'bayn.broker-fee.v1', ...fee }))
        const ledgerPlanHash = Result.getOrThrow(hashLedgerPlanResult(plan))
        return Effect.succeed([
          {
            data: fee,
            cash_match_corrections: [],
            matched_cash_micros: '0',
            coin_cost_basis_micros: null,
            read_evidence: state.feeActivity.evidence,
            content_hash: contentHash,
            ledger_plan_hash: ledgerPlanHash,
            tigerbeetle_cluster_id: fixtureConfig.tigerBeetle.clusterId.toString(),
            tigerbeetle_ledger: fixtureConfig.tigerBeetle.ledger,
            posted: state.feeActivityPosted,
          },
        ])
      }

      if (query.includes('INSERT INTO broker_fee_accounting')) {
        state.feeActivityPosted = false
        state.feeActivityAcked = false
        state.feesFp = `${state.feesFp}+i`
        return Effect.succeed([])
      }

      if (query.includes('UPDATE broker_fee_accounting SET posted_at')) {
        state.feeActivityPosted = true
        state.feesFp = `${state.feesFp}+p`
        state.pendingPosting = false
        return Effect.succeed([])
      }

      if (query.includes('FROM intents AS intent') && query.includes('LEFT JOIN events')) {
        return Effect.succeed([])
      }

      if (query.includes('WITH child_orders AS')) {
        return Effect.succeed([])
      }

      if (query.includes('AS prior_quantity_atoms')) {
        if (state.preparedFill === undefined || state.fillEvent === undefined) return Effect.succeed([])
        const tx = state.preparedFill.transaction
        const f = state.fillEvent.fill
        return Effect.succeed([
          {
            schema_version: tx.schemaVersion,
            transaction_id: tx.transactionId,
            broker_event_id: tx.brokerEventId,
            intent_id: tx.intentId ?? null,
            account_id: tx.accountId,
            symbol: tx.symbol,
            side: tx.side,
            quantity_atoms: tx.quantityAtoms,
            price_atoms: tx.priceAtoms,
            notional_micros: tx.notionalMicros,
            fee_micros: tx.feeMicros,
            cost_basis_micros: tx.costBasisMicros,
            realized_pnl_micros: tx.realizedPnlMicros,
            quantity_delta_atoms: tx.quantityDeltaAtoms,
            cost_basis_delta_micros: tx.costBasisDeltaMicros,
            cash_delta_micros: tx.cashDeltaMicros,
            ledger_plan_hash: tx.ledgerPlanHash,
            content_hash: tx.contentHash,
            occurred_at: new Date(tx.occurredAt),
            fill_schema_version: f.schemaVersion,
            fill_account_id: f.accountId,
            fill_id: f.fillId,
            fill_source_timestamp: state.fillEvent.sourceTimestamp,
            event_observed_at: state.fillEvent.observedAt,
            fill_broker_order_id: f.brokerOrderId,
            fill_client_order_id: f.clientOrderId,
            fill_intent_id: f.intentId ?? null,
            fill_symbol: f.symbol,
            fill_side: f.side,
            fill_quantity_atoms: f.quantityAtoms,
            fill_price_atoms: f.priceAtoms,
            fill_fee_micros: f.feeMicros,
            event_occurred_at: f.occurredAt,
            prior_quantity_atoms: '0',
            prior_cost_micros: '0',
          },
        ])
      }

      if (query.includes('WITH unresolved_fills AS MATERIALIZED')) return Effect.succeed([])
      if (query.includes("'BASE'::text AS kind")) return Effect.succeed([])
      if (query.includes('WITH posted_debits AS MATERIALIZED')) return Effect.succeed([])

      if (query.includes('INSERT INTO accounting_transactions')) {
        state.uncommittedTxInsertBatches += 1
        state.txFp = `${state.txFp}+i`
        return Effect.succeed([])
      }

      if (query.includes('INSERT INTO accounting_receipts')) {
        state.receiptInsertBatches += 1
        state.receiptsFp = `${state.receiptsFp}+i`
        const payload = JSON.parse(String(values[0])) as Array<Record<string, unknown>>
        return Effect.succeed(
          payload.map((row) => ({
            ...row,
            tigerbeetle_ledger: Number(row['tigerbeetle_ledger']),
            recorded_at: new Date(String(row['recorded_at'])),
          })),
        )
      }

      if (query.includes('FROM accounting_receipts r')) {
        if (state.preparedFill === undefined || state.receiptInsertBatches === 0) return Effect.succeed([])
        const planned = Result.getOrThrow(
          planAccountingReceipt(
            state.preparedFill,
            fixtureConfig.tigerBeetle.clusterId.toString(),
            fixtureConfig.tigerBeetle.ledger,
          ),
        )
        return Effect.succeed([
          {
            schema_version: planned.schemaVersion,
            receipt_id: planned.receiptId,
            intent_id: planned.intentId ?? null,
            broker_event_id: planned.brokerEventId,
            tigerbeetle_cluster_id: planned.tigerBeetleClusterId,
            tigerbeetle_ledger: planned.tigerBeetleLedger,
            account_ids: [...planned.accountIds],
            transfer_ids: [...planned.transferIds],
            debit_micros: planned.debitMicros,
            credit_micros: planned.creditMicros,
            content_hash: planned.contentHash,
            recorded_at: new Date(observedAt),
          },
        ])
      }

      if (query.includes('SELECT discrepancies FROM reconciliations')) {
        return Effect.succeed([])
      }

      if (query.includes('FROM fills AS fill') && query.includes('LEFT JOIN accounting_transactions')) {
        if (state.fillEvent === undefined || state.preparedFill === undefined) return Effect.succeed([])
        return Effect.succeed([
          {
            fill_id: state.fillEvent.fill.fillId,
            source_timestamp: state.fillEvent.sourceTimestamp,
            broker_order_id: state.fillEvent.fill.brokerOrderId,
            broker_event_id: state.preparedFill.transaction.brokerEventId,
            transaction_id: state.preparedFill.transaction.transactionId,
            receipt_id: state.receiptInsertBatches > 0 ? hash('rcpt-id') : null,
          },
        ])
      }

      if (query.includes('FROM accounting_transactions WHERE account_id') && query.includes('GROUP BY symbol')) {
        if (state.preparedFill === undefined) return Effect.succeed([])
        const tx = state.preparedFill.transaction
        return Effect.succeed([
          {
            symbol: tx.symbol,
            quantity_atoms: tx.quantityDeltaAtoms,
            cost_basis_micros: tx.costBasisDeltaMicros,
          },
        ])
      }

      if (query.includes('INSERT INTO reconciliations')) {
        state.reconciliationInserts += 1
        const contentHash = String(values[5])
        state.latestReconciliationId = String(values[0])
        return Effect.succeed([{ content_hash: contentHash, same_source: true }])
      }

      if (query.includes('AS daily_traded_notional_micros') && query.includes('AS peak_equity_micros')) {
        return Effect.succeed([
          {
            trading_date: '2026-12-28',
            authority_schema_version: 'bayn.paper-authority.v1',
            authority_generation_hash: hash('gen'),
            authority_maximum: 'OBSERVE',
            authority_effective: 'OBSERVE',
            authority_kill: state.authorityKillState,
            authority_reason: state.authorityKillState === 'ACTIVE' ? 'drift' : null,
            authority_version: state.authorityVersion,
            authority_updated_at: observedAt,
            authority_observed_at: new Date(observedAt),
            daily_traded_notional_micros: '0',
            day_start_equity_micros: state.openingCashMicros,
            peak_equity_micros: state.openingCashMicros,
            prior_session_halt: false,
            session_drawdown: null,
          },
        ])
      }

      return Effect.die(new Error(`unexpected query in mock harness: ${query}`))
    }),
    {
      json: (value: unknown) => value,
      in: (values: readonly unknown[]) => values,
    },
  )

  const fence: WriterFenceService = {
    check: Effect.sync(() => {
      if (fenceDepth > 0) throw new Error('WriterFence is currently held')
    }),
    transaction: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      finalize?: (prepared: A) => Effect.Effect<A, E, R> | undefined,
    ) =>
      Effect.suspend(() => {
        const txToken = [++txCounter, 0] as const
        return Effect.sync(() => {
          fenceDepth += 1
        }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const prepared = yield* effect
              if (finalize === undefined) return prepared
              const fin = finalize(prepared)
              return fin === undefined ? prepared : yield* fin
            }).pipe(
              Effect.provideService(sql.transactionService, txToken as never),
              Effect.provideService(sql.transactionSemaphoreService, Semaphore.makeUnsafe(1)),
            ),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              // Simulate COMMIT: flush uncommitted accounting_transactions to committed state.
              state.committedTxInsertBatches += state.uncommittedTxInsertBatches
              state.uncommittedTxInsertBatches = 0
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              state.uncommittedTxInsertBatches = 0
              fenceDepth -= 1
            }),
          ),
        )
      }),
  }

  const journal: JournalService = {
    post: (plan) =>
      Effect.sync(() => {
        postFenceDepths.push(fenceDepth)
        committedAtPost.push(state.committedTxInsertBatches)
        postedPlans.push(plan)
      }),
    verifyAccount: () =>
      Effect.sync(() => {
        verifyFenceDepths.push(fenceDepth)
        verifyAttempts += 1
        onVerify?.(verifyAttempts)
        return true
      }),
    journalAndReconcile: () => Effect.die(new Error('unused')),
    check: Effect.void,
    checkRun: () => Effect.void,
  }

  const clock = { now: sql`clock_timestamp()` }
  const reconciliation = makeReconciliation(sql, journal, fixtureConfig, fence, clock)

  return {
    sql,
    fence,
    journal,
    reconciliation,
    state,
    postFenceDepths,
    verifyFenceDepths,
    committedAtPost,
    postedPlans,
    setOnVerify: (fn: (attempt: number) => void) => {
      onVerify = fn
    },
  }
}

describe('TigerBeetle WriterFence decoupling and fingerprint CAS unit proofs', () => {
  test('(a) zero journal.post or journal.verifyAccount calls occur while holding WriterFence (posting, recovery, and verify)', async () => {
    const feeActivity: Observed<FeeActivity> = {
      value: { accountId, activityId: 'unit-fee-1', date: '2026-12-28', netAmountMicros: '-10000' },
      evidence: { requestId: 'unit-fee-req', status: 200, contentHash: hash('unit-fee-req'), observedAt },
    }
    const preparedSettlement = Result.getOrThrow(
      prepareCashSettlement(
        {
          schemaVersion: 'bayn.broker-cash-settlement.v1',
          accountId,
          transactionId: hash('tx-round'),
          transactionContentHash: hash('tx-round-content'),
          brokerEventId: hash('ev-round'),
          cashDeltaMicros: '-100004900',
          occurredAt: observedAt,
          cashReportingQuantumMicros: '10000',
          precisionAccountEventId: hash('acct-event'),
          observedAt,
        },
        fixtureConfig.tigerBeetle.ledger,
      ),
    )
    const settlementPlanHash = Result.getOrThrow(hashLedgerPlanResult(preparedSettlement.plan))

    const harness = makeTrackedHarness({
      feeActivity,
      feeActivityPosted: false,
      feeActivityAcked: false,
      cashSettlementRecord: {
        settlement_id: preparedSettlement.settlementId,
        data: preparedSettlement.data,
        rounding_delta_micros: preparedSettlement.roundingDeltaMicros,
        content_hash: preparedSettlement.contentHash,
        ledger_plan_hash: settlementPlanHash,
        tigerbeetle_cluster_id: fixtureConfig.tigerBeetle.clusterId.toString(),
        tigerbeetle_ledger: fixtureConfig.tigerBeetle.ledger,
      },
      cashSettlementPosted: false,
      pendingPosting: true,
    })

    const snap = makeBaseSnapshot({
      account: {
        ...makeBaseSnapshot().account,
        cashMicros: '999994900',
        equityMicros: '999994900',
      },
      fees: [feeActivity],
      valuation: {
        ...makeBaseSnapshot().valuation,
        cashMicros: '999994900',
        equityMicros: '999994900',
      },
    })
    let postCountBeforeIngest = -1
    const result = await Effect.runPromise(
      harness.reconciliation.reconcile(
        accountId,
        Effect.sync(() => {
          postCountBeforeIngest = harness.postedPlans.length
          return { ...snap, ledgerPostingRequired: false } satisfies ReconciliationIngestion
        }),
      ),
    )

    expect(result.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    // Recovery posted both the cash settlement and fee activity strictly BEFORE ingestSnapshot ran.
    expect(postCountBeforeIngest).toBe(2)
    expect(harness.postFenceDepths).toEqual([0, 0])
    expect(harness.verifyFenceDepths).toEqual([0])
    expect(harness.state.reconciliationInserts).toBe(1)
  })

  test('(b) concurrent fingerprint or authority drift during unlocked verifyAccount retries cleanly and fails closed on persistent contention', async () => {
    // Case 1: single drift on mutationsFp -> retries unlocked verifyAccount, then stamps EXACT on clean CAS.
    const singleDrift = makeTrackedHarness()
    singleDrift.setOnVerify((attempt) => {
      if (attempt === 1) {
        singleDrift.state.mutationsFp = 'mut:2'
      }
    })
    const recovered = await Effect.runPromise(
      singleDrift.reconciliation.reconcile(
        accountId,
        Effect.succeed({ ...makeBaseSnapshot(), ledgerPostingRequired: false }),
      ),
    )
    expect(recovered.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(singleDrift.verifyFenceDepths).toEqual([0, 0])
    expect(singleDrift.state.reconciliationInserts).toBe(1)

    // Case 2: single drift on authority_state -> retries unlocked verifyAccount, then stamps EXACT with updated authority.
    const authorityDrift = makeTrackedHarness()
    authorityDrift.setOnVerify((attempt) => {
      if (attempt === 1) {
        authorityDrift.state.authorityVersion = '2'
        authorityDrift.state.authorityKillState = 'ACTIVE'
      }
    })
    const afterAuthorityDrift = await Effect.runPromise(
      authorityDrift.reconciliation.reconcile(
        accountId,
        Effect.succeed({ ...makeBaseSnapshot(), ledgerPostingRequired: false }),
      ),
    )
    expect(afterAuthorityDrift.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(afterAuthorityDrift.persisted.riskContext.authority?.version).toBe(2)
    expect(authorityDrift.verifyFenceDepths).toEqual([0, 0])
    expect(authorityDrift.state.reconciliationInserts).toBe(1)

    // Case 2b: single drift on jev_be30_commands revision -> retries unlocked verifyAccount cleanly.
    const be30Drift = makeTrackedHarness()
    be30Drift.setOnVerify((attempt) => {
      if (attempt === 1) {
        be30Drift.state.be30CommandsFp = 'be30:2'
      }
    })
    const afterBe30Drift = await Effect.runPromise(
      be30Drift.reconciliation.reconcile(
        accountId,
        Effect.succeed({ ...makeBaseSnapshot(), ledgerPostingRequired: false }),
      ),
    )
    expect(afterBe30Drift.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(be30Drift.verifyFenceDepths).toEqual([0, 0])
    expect(be30Drift.state.reconciliationInserts).toBe(1)

    // Case 3: persistent drift across all retries -> returns preparation-contention and NEVER writes a reconciliation.
    const persistentDrift = makeTrackedHarness()
    persistentDrift.setOnVerify((attempt) => {
      persistentDrift.state.mutationsFp = `mut:drift:${attempt}`
    })
    const exit = await Effect.runPromiseExit(
      persistentDrift.reconciliation.reconcile(
        accountId,
        Effect.succeed({ ...makeBaseSnapshot(), ledgerPostingRequired: false }),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const error = exit.cause.reasons[0]
      expect(error !== undefined && error._tag === 'Fail' && error.error).toBeInstanceOf(ReconciliationStoreError)
      if (error !== undefined && error._tag === 'Fail') {
        expect(error.error).toMatchObject({
          operation: 'reconcile',
          failure: 'preparation-contention',
        })
      }
    }
    expect(persistentDrift.verifyFenceDepths).toEqual([0, 0, 0])
    expect(persistentDrift.state.reconciliationInserts).toBe(0)
  })

  test('(c) accounting_transactions is durably committed in PG before journal.post runs for fills and arbitrary nested tx fails closed', async () => {
    const fill: Fill = {
      schemaVersion: 'bayn.fill.v2',
      accountId,
      fillId: 'unit-fill-1',
      brokerOrderId: 'unit-order-1',
      clientOrderId: 'unit-client-1',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      quantityAtoms: '1000000000',
      priceAtoms: '100000000000',
      feeMicros: '0',
      occurredAt: observedAt,
    }
    const fillInput: FillEventInput = {
      _tag: 'Fill',
      broker: Broker.Alpaca,
      accountId,
      sourceEventId: 'fill:unit-fill-1',
      contentHash: hash(fill),
      occurredAt: observedAt,
      observedAt,
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(observedAt)),
      fill,
    }
    const fillEventId = hash('fill-event-1')
    const preparedFill = Result.getOrThrow(
      prepareAccounting(
        fillEventId,
        fill,
        { quantityAtoms: '0', costMicros: '0' },
        fixtureConfig.tigerBeetle.ledger,
        AccountingInventorySide.Long,
      ),
    )

    const harness = makeTrackedHarness({
      fillEvent: fillInput,
      fillEventId,
      preparedFill,
    })
    const eventsStub: Pick<BrokerEventInterpreter, 'appendFills'> = {
      appendFills: () =>
        Effect.succeed([
          {
            eventId: fillEventId,
            sourceSequence: '1',
            deduplicated: false,
          },
        ]),
    }
    const accounting = makeAccountingInterpreter(harness.sql, harness.journal, fixtureConfig, eventsStub, harness.fence)

    // 1. Calling accountMany inside an arbitrary PG transaction (outside reconciliation) must fail closed without posting.
    const nestedFailure = await Effect.runPromise(
      Effect.flip(harness.fence.transaction(accounting.accountMany([fillInput]))),
    )
    expect(nestedFailure).toMatchObject({
      operation: 'account',
      failure: 'invariant',
      message: 'fill accounting must commit prepared transactions before TigerBeetle ledger posting',
    })
    expect(harness.postedPlans).toHaveLength(0)

    // 2. Calling accountMany inside reconciliation.reconcile commits accounting_transactions in TX 1 BEFORE journal.post runs unlocked.
    const snap = makeBaseSnapshot({
      account: {
        ...makeBaseSnapshot().account,
        cashMicros: '900000000',
        equityMicros: '1000000000',
      },
      positions: [
        {
          schemaVersion: 'bayn.position.v2',
          accountId,
          symbol: 'AAPL',
          quantityAtoms: '1000000000',
          averageEntryPriceMicros: '100000000',
          costBasisMicros: '100000000',
          marketPriceMicros: '100000000',
          marketValueMicros: '100000000',
          unrealizedPnlMicros: '0',
          observedAt,
        },
      ],
      fills: [fill],
      valuation: {
        ...makeBaseSnapshot().valuation,
        cashMicros: '900000000',
        longMarketValueMicros: '100000000',
        equityMicros: '1000000000',
      },
    })

    const result = await Effect.runPromise(
      harness.reconciliation.reconcile(
        accountId,
        Effect.gen(function* () {
          yield* accounting.accountMany([fillInput])
          return { ...snap, ledgerPostingRequired: true } satisfies ReconciliationIngestion
        }),
      ),
    )

    expect(result.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    // TX 1 committed accounting_transactions BEFORE journal.post ran!
    expect(harness.committedAtPost).toEqual([1])
    // Settlement/fee preparation was deferred until TX 2 AFTER accounting_receipts committed!
    expect(harness.state.settlementPrepSawReceipts).toEqual([true])
    // Zero TigerBeetle RPCs occurred while holding WriterFence!
    expect(harness.postFenceDepths).toEqual([0])
    expect(harness.verifyFenceDepths).toEqual([0])
    expect(harness.state.receiptInsertBatches).toBe(1)
    expect(harness.state.reconciliationInserts).toBe(1)
  })
})

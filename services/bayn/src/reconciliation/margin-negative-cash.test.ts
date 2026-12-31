import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { brokerFeeLedgerPlan, prepareAccounting } from '../accounting/domain'
import type { AccountingTransaction } from '../accounting/schema'
import { prepareFeeAccrual } from '../accounting/fee-accrual'
import { BrokerReadError, cashFeesPending } from '../broker/alpaca/failures'
import {
  AccountStatus as BrokerAccountStatus,
  AssetBorrowStatus,
  AssetClass,
  AssetExchange,
  AssetStatus,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account as BrokerAccount,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import { normalizeAccountResult, normalizeAssetResult } from '../broker/alpaca/normalizers'
import { alpacaOrderStatusToContract } from '../broker/alpaca/wire-adapters'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  AccountStatus,
  Authority,
  DiscrepancyKind,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  TimeInForce,
  type AccountSnapshot,
  type AccountingReceipt,
  type Fill,
  type Intent,
  type Order,
  type Position,
  type Reconciliation,
  type Valuation,
} from '../execution/contracts'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
  type ExecutionStrategyIdentity,
} from '../execution/authority'
import { validateExecutionBrokerSubmitSnapshot } from '../execution/mutation-authority'
import { readProtectionRelease, type ProtectionReleaseBasis } from '../execution/protection-release'
import { canonicalHashV1Result } from '../hash'
import { JevPurpose } from '../jev/portfolio'
import {
  reconcileLedgerPlan,
  type LedgerAccountRecord,
  type LedgerPlan,
  type LedgerTransferRecord,
} from '../ledger-plan'
import { BrokerMode, Gate, evaluate, type Policy, type State } from '../risk'
import {
  TargetPlanStatus,
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
} from '../target-planner'
import { withProviderSessions } from '../testing/market-calendar-fixture'
import { compareOpeningCash, decideReconciliation } from './algebra'
import { decideContainment } from './broker-containment'
import { reconciledStateHash } from './broker-model'

// Dec 29 3x-margin equity basket figures:
// Opening cash:       $93,514.66  ( 93_514_660_000 micros)
// Opening BP (4x):   $374,058.64  (374_058_640_000 micros)
// 3-leg long basket: $266,388.09  (266_388_090_000 micros)
// Post-fill cash:   -$172,873.43 (-172_873_430_000 micros)
// Remaining BP:      $107,670.55  (107_670_550_000 micros)
const OPENING_CASH_MICROS = 93_514_660_000n
const OPENING_BP_MICROS = 374_058_640_000n
const LEG1_NOTIONAL_MICROS = 100_000_000_000n // AMD: 1,000 sh @ $100.00
const LEG2_NOTIONAL_MICROS = 90_000_000_000n // NVDA: 900 sh @ $100.00 (partial fill of 1,000)
const LEG3_NOTIONAL_MICROS = 76_388_090_000n // MSFT: 763.8809 sh @ $100.00 (sum = $266,388.09)
const BASKET_COST_MICROS = LEG1_NOTIONAL_MICROS + LEG2_NOTIONAL_MICROS + LEG3_NOTIONAL_MICROS
const NEGATIVE_CASH_MICROS = OPENING_CASH_MICROS - BASKET_COST_MICROS // -172_873_430_000n
const REMAINING_BP_MICROS = OPENING_BP_MICROS - BASKET_COST_MICROS // 107_670_550_000n
const FEE_DEBIT_MICROS = 1_250_000n // $1.25 regulatory fee

const accountId = 'paper-margin-cashproof'
const ledger = 7001
const clusterId = 1n
const openingAt = '2026-12-29T14:30:00.000Z'
const observedAt = '2026-12-29T17:18:00.000Z'
const evaluatedAt = '2026-12-29T17:18:05.000Z'
const regularCloseAt = '2026-12-29T21:00:00.000Z'
const authorityGenerationHash = '1'.repeat(64)

const hash = (value: string): string => Result.getOrThrow(canonicalHashV1Result({ value }))

const evidence = (id: string, at: string = observedAt): ReadEvidence => ({
  requestId: id,
  status: 200,
  contentHash: hash(id),
  observedAt: at,
})

const readResult = <A>(value: A, id: string, at: string = observedAt): ReadResult<A> => ({
  value,
  evidence: evidence(id, at),
})

const rehashExecutionSession = (
  material: Omit<State['executionSession'], 'bindingHash'>,
): State['executionSession'] => ({
  ...material,
  bindingHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const applyLedgerPlanToBook = (
  accounts: Map<bigint, LedgerAccountRecord>,
  transfers: Map<bigint, LedgerTransferRecord>,
  plan: LedgerPlan,
): { readonly actualAccounts: LedgerAccountRecord[]; readonly actualTransfers: LedgerTransferRecord[] } => {
  for (const account of plan.accounts) {
    if (!accounts.has(account.id)) {
      accounts.set(account.id, { ...account, debits_posted: 0n, credits_posted: 0n })
    }
  }
  for (const transfer of plan.transfers) {
    if (transfers.has(transfer.id)) continue
    transfers.set(transfer.id, transfer)
    const debit = accounts.get(transfer.debit_account_id)
    const credit = accounts.get(transfer.credit_account_id)
    if (debit === undefined || credit === undefined) throw new Error('ledger account missing')
    accounts.set(transfer.debit_account_id, { ...debit, debits_posted: debit.debits_posted + transfer.amount })
    accounts.set(transfer.credit_account_id, { ...credit, credits_posted: credit.credits_posted + transfer.amount })
  }
  return {
    actualAccounts: plan.accounts.map((account) => {
      const stored = accounts.get(account.id)
      if (stored === undefined) throw new Error('ledger account missing after post')
      return stored
    }),
    actualTransfers: plan.transfers.map((transfer) => {
      const stored = transfers.get(transfer.id)
      if (stored === undefined) throw new Error('ledger transfer missing after post')
      return stored
    }),
  }
}

const makeReceipt = (brokerEventId: string, intentId: string, plan: LedgerPlan): AccountingReceipt => {
  const posted = plan.transfers.reduce((sum, transfer) => sum + transfer.amount, 0n).toString()
  const material = {
    schemaVersion: 'bayn.paper-accounting-receipt.v1' as const,
    intentId,
    brokerEventId,
    tigerBeetleClusterId: clusterId.toString(),
    tigerBeetleLedger: ledger,
    accountIds: plan.accounts.map((account) => account.id.toString()),
    transferIds: plan.transfers.map((transfer) => transfer.id.toString()),
    debitMicros: posted,
    creditMicros: posted,
  }
  return {
    ...material,
    receiptId: hash(`receipt:${brokerEventId}`),
    contentHash: Result.getOrThrow(canonicalHashV1Result(material)),
    recordedAt: observedAt,
  }
}

const makeEquityFill = (
  index: number,
  symbol: string,
  quantityAtoms: string,
  priceAtoms: string = '100000000000',
): Fill => ({
  schemaVersion: 'bayn.fill.v2',
  accountId,
  fillId: `fill-${index}`,
  brokerOrderId: `broker-order-${index}`,
  clientOrderId: `client-order-${index}`,
  intentId: hash(`intent-${index}`),
  symbol,
  side: OrderSide.Buy,
  quantityAtoms,
  priceAtoms,
  feeMicros: '0',
  occurredAt: observedAt,
})

const makePosition = (symbol: string, quantityAtoms: string, marketValueMicros: string): Position => ({
  schemaVersion: 'bayn.position.v2',
  accountId,
  symbol,
  quantityAtoms,
  averageEntryPriceMicros: '100000000',
  costBasisMicros: marketValueMicros,
  marketPriceMicros: '100000000',
  marketValueMicros,
  unrealizedPnlMicros: '0',
  observedAt,
})

const cleanBrokerAccount = (overrides: Partial<BrokerAccount> = {}): BrokerAccount => ({
  id: accountId,
  status: BrokerAccountStatus.Active,
  currency: 'USD',
  cashMicros: NEGATIVE_CASH_MICROS.toString(),
  cashReportingQuantumMicros: '1',
  equityMicros: OPENING_CASH_MICROS.toString(),
  lastEquityMicros: OPENING_CASH_MICROS.toString(),
  cryptoStatus: 'ACTIVE',
  cryptoFeeTier: null,
  nonMarginableBuyingPowerMicros: '0',
  buyingPowerMicros: REMAINING_BP_MICROS.toString(),
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  shortingEnabled: true,
  observedAt,
  ...overrides,
})

const makeBrokerPosition = (
  symbol: string,
  qtyAtoms: bigint,
  priceMicros: bigint = 100_000_000n,
  overrides: Partial<BrokerPosition> = {},
): BrokerPosition => {
  const isShort = qtyAtoms < 0n
  const marketValue = (qtyAtoms * priceMicros) / 1_000_000_000n
  return {
    accountId,
    assetId: `asset-${symbol.toLowerCase()}`,
    symbol,
    exchange: AssetExchange.Nasdaq,
    assetClass: AssetClass.UsEquity,
    side: isShort ? PositionSide.Short : PositionSide.Long,
    quantityAtoms: qtyAtoms.toString(),
    averageEntryPriceMicros: priceMicros.toString(),
    costBasisMicros: marketValue.toString(),
    marketPriceMicros: priceMicros.toString(),
    marketValueMicros: marketValue.toString(),
    unrealizedPnlMicros: '0',
    observedAt,
    ...overrides,
  }
}

const makeBrokerOrder = (overrides: Partial<BrokerOrder> = {}): BrokerOrder => ({
  accountId,
  brokerOrderId: 'order-1',
  clientOrderId: 'client-order-1',
  createdAt: openingAt,
  updatedAt: observedAt,
  submittedAt: openingAt,
  assetId: 'asset-amd',
  symbol: 'AMD',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: '1000000000000',
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Simple,
  orderType: BrokerOrderType.Limit,
  side: BrokerOrderSide.Sell,
  timeInForce: BrokerTimeInForce.Day,
  limitPriceMicros: '100000000',
  status: BrokerOrderStatus.New,
  extendedHours: false,
  observedAt,
  ...overrides,
})

const makeMutationAuthority = (limits: ExecutionCapitalLimits) => {
  const identity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const strategy: ExecutionStrategyIdentity = {
    name: 'margin-cashproof-strategy',
    behaviorHash: '2'.repeat(64),
    parameterHash: '3'.repeat(64),
    parameterSchemaVersion: 'bayn.margin-cashproof.protocol.v1',
  }
  const grant = Result.getOrThrow(
    makeCapitalGrantRecord({
      schemaVersion: 'bayn.capital-grant.v2',
      brokerIdentity: identity,
      authorityGenerationHash,
      strategy,
      limits,
      validFrom: '2026-12-29T14:00:00.000Z',
      validUntil: '2026-12-29T22:00:00.000Z',
      issuedAt: '2026-12-29T13:00:00.000Z',
      issuedBy: 'operator:test',
    }),
  )
  const capitalAuthority = grantedCapitalAuthority(grant)
  const constructed = makeExecutionAuthority({
    brokerIdentity: identity,
    brokerAccess: BrokerAccess.Mutation,
    capitalAuthority,
    strategy,
    observedAt,
  })
  if (Result.isFailure(constructed) || constructed.success.brokerAccess !== BrokerAccess.Mutation) {
    throw new Error('expected mutation authority')
  }
  return { authority: constructed.success, strategy }
}

const makeAsset = (symbol: string, marginable: boolean) => {
  const crypto = symbol.includes('/')
  return Result.getOrThrow(
    normalizeAssetResult(
      {
        id: `asset-${symbol.toLowerCase()}`,
        symbol,
        class: crypto ? AssetClass.Crypto : AssetClass.UsEquity,
        exchange: crypto ? AssetExchange.Crypto : AssetExchange.Nasdaq,
        status: AssetStatus.Active,
        tradable: true,
        fractionable: true,
        marginable,
        shortable: marginable,
        borrow_status: marginable ? AssetBorrowStatus.EasyToBorrow : null,
        ...(crypto
          ? { min_order_size: '0.000000001', min_trade_increment: '0.000000001', price_increment: '0.000000001' }
          : {}),
      },
      symbol,
      observedAt,
    ),
  )
}

const makeIntent = (overrides: Partial<Intent> = {}): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId: '5'.repeat(64),
  authorityGenerationHash,
  riskDecisionId: '6'.repeat(64),
  strategyName: 'margin-cashproof-strategy',
  cycleId: '7'.repeat(64),
  decisionHash: '8'.repeat(64),
  policyHash: '9'.repeat(64),
  accountId,
  clientOrderId: 'cashproof-intent-1',
  symbol: 'AMD',
  side: OrderSide.Sell,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1000000000000',
  notionalLimitMicros: '100000000000',
  limitPriceMicros: '100000000',
  state: IntentState.Approved,
  createdAt: observedAt,
  ...overrides,
})

const makeValuation = (cashMicros: bigint, longMV: bigint, shortMV: bigint = 0n): Valuation => ({
  schemaVersion: 'bayn.paper-valuation.v1',
  valuationId: hash(`valuation:${cashMicros}:${longMV}:${shortMV}`),
  accountId,
  sourceHash: hash(`valuation-source:${cashMicros}:${longMV}:${shortMV}`),
  cashMicros: cashMicros.toString(),
  longMarketValueMicros: longMV.toString(),
  shortMarketValueMicros: shortMV.toString(),
  equityMicros: (cashMicros + longMV + shortMV).toString(),
  asOf: observedAt,
})

const makeAccountSnapshot = (cashMicros: bigint, buyingPowerMicros: bigint, equityMicros: bigint): AccountSnapshot => ({
  schemaVersion: 'bayn.paper-account-snapshot.v2',
  cryptoFeeTier: null,
  accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: cashMicros.toString(),
  equityMicros: equityMicros.toString(),
  buyingPowerMicros: buyingPowerMicros.toString(),
  observedAt,
})

const makeRiskState = (
  account: AccountSnapshot,
  positions: readonly Position[],
  symbol: string,
  closeOnly: boolean,
): State => {
  const accountingHash = hash('risk-accounting')
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders: [],
      ordersObservedAt: observedAt,
      accountingHash,
    }),
  )
  const calendar = withProviderSessions({
    schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
    source: 'alpaca-v2-calendar' as const,
    requestedRange: { start: '2026-12-29' as const, end: '2026-12-31' as const },
    timeZone: 'UTC' as const,
    sessions: [
      {
        date: '2026-12-29' as const,
        openAt: observedAt,
        closeAt: '2026-12-29T18:48:00.000Z',
      },
    ],
  })
  const executionSession = rehashExecutionSession({
    schemaVersion: 'bayn.execution-session-binding.v3',
    planningBrokerState: { observedAt, contentHash: stateHash },
    calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
    executionSession: calendar.sessions[0],
    submissionOpenAt: observedAt,
    submissionCutoffAt: '2026-12-29T18:18:00.000Z',
    decisionAfterOpenMs: 0,
    submissionCutoffAfterOpenMs: 60 * 60_000,
  })
  return {
    schemaVersion: 'bayn.paper-risk-state.v2',
    brokerMode: BrokerMode.Execution,
    account,
    positions,
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1',
      reconciliationId: hash('risk-rec'),
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      contentHash: hash('risk-rec-content'),
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: observedAt,
    },
    authority: {
      schemaVersion: 'bayn.paper-authority.v1',
      generationHash: authorityGenerationHash,
      maximum: Authority.Execution,
      effective: closeOnly ? Authority.Observe : Authority.Execution,
      kill: closeOnly ? KillState.Active : KillState.Clear,
      ...(closeOnly ? { reason: 'close-only safety test' } : {}),
      version: 1,
      updatedAt: observedAt,
    },
    authorityObservedAt: observedAt,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: BASKET_COST_MICROS.toString(),
    dayStartEquityMicros: OPENING_CASH_MICROS.toString(),
    peakEquityMicros: OPENING_CASH_MICROS.toString(),
    accountingHash,
    marketDataSymbol: symbol,
    marketDataHash: hash(`md:${symbol}`),
    executionMarketDataHash: hash(`md:${symbol}`),
    referencePriceMicros: '100000000',
    expectedExecutionPriceMicros: '100000000',
    marketDataObservedAt: observedAt,
    executionSession,
    reservedBuyingPowerMicros: '0',
    evaluatedAt,
    ...(closeOnly ? { closeOnly: true, closeOnlyExpiresAt: '2026-12-29T17:19:00.000Z' } : {}),
  }
}

describe('signed negative-cash margin accounting and 3-leg basket protection', () => {
  test('normalizes, values, balances TigerBeetle ledger, and reconciles signed -$172,873.43 cash exactly', () => {
    const normalized = Result.getOrThrow(
      normalizeAccountResult(
        {
          id: accountId,
          account_number: 'PAPER-CASHPROOF',
          status: BrokerAccountStatus.Active,
          currency: 'USD',
          cash: '-172873.43',
          equity: '93514.66',
          last_equity: '93514.66',
          buying_power: '107670.55',
          non_marginable_buying_power: '0',
          account_blocked: false,
          trading_blocked: false,
          trade_suspended_by_user: false,
          shorting_enabled: true,
        },
        accountId,
        observedAt,
      ),
    )
    expect(normalized.cashMicros).toBe(NEGATIVE_CASH_MICROS.toString())
    expect(normalized.equityMicros).toBe(OPENING_CASH_MICROS.toString())
    expect(normalized.buyingPowerMicros).toBe(REMAINING_BP_MICROS.toString())
    expect(normalized.nonMarginableBuyingPowerMicros).toBe('0')

    const fills = [
      makeEquityFill(1, 'AMD', '1000000000000'), // 1,000 sh = $100,000.00
      makeEquityFill(2, 'NVDA', '900000000000'), // 900 sh = $90,000.00
      makeEquityFill(3, 'MSFT', '763880900000'), // 763.8809 sh = $76,388.09
    ]
    const accounts = new Map<bigint, LedgerAccountRecord>()
    const transfers = new Map<bigint, LedgerTransferRecord>()
    const transactions: AccountingTransaction[] = []
    const receipts: AccountingReceipt[] = []
    let lastPlan: LedgerPlan | undefined
    for (const fill of fills) {
      const prepared = Result.getOrThrow(
        prepareAccounting(hash(`event:${fill.fillId}`), fill, { quantityAtoms: '0', costMicros: '0' }, ledger),
      )
      transactions.push(prepared.transaction)
      const isolated = applyLedgerPlanToBook(new Map(), new Map(), prepared.ledger)
      expect(
        Result.isSuccess(reconcileLedgerPlan(prepared.ledger, isolated.actualAccounts, isolated.actualTransfers)),
      ).toBe(true)
      applyLedgerPlanToBook(accounts, transfers, prepared.ledger)
      lastPlan = prepared.ledger
      receipts.push(makeReceipt(prepared.transaction.brokerEventId, fill.intentId!, prepared.ledger))
    }
    const combinedPlan: LedgerPlan = {
      runKey: lastPlan!.runKey,
      runTag: lastPlan!.runTag,
      accounts: [...accounts.values()].map(({ debits_posted: _d, credits_posted: _c, ...rest }) => ({
        ...rest,
        debits_posted: 0n,
        credits_posted: 0n,
      })),
      transfers: [...transfers.values()],
    }
    expect(Result.isSuccess(reconcileLedgerPlan(combinedPlan, [...accounts.values()], [...transfers.values()]))).toBe(
      true,
    )

    const totalCashDelta = transactions.reduce((sum, tx) => sum + BigInt(tx.cashDeltaMicros), 0n)
    expect(totalCashDelta).toBe(-BASKET_COST_MICROS)
    expect(OPENING_CASH_MICROS + totalCashDelta).toBe(NEGATIVE_CASH_MICROS)

    const positions = [
      makePosition('AMD', '1000000000000', LEG1_NOTIONAL_MICROS.toString()),
      makePosition('NVDA', '900000000000', LEG2_NOTIONAL_MICROS.toString()),
      makePosition('MSFT', '763880900000', LEG3_NOTIONAL_MICROS.toString()),
    ]
    const account = makeAccountSnapshot(NEGATIVE_CASH_MICROS, REMAINING_BP_MICROS, OPENING_CASH_MICROS)
    const valuation = makeValuation(NEGATIVE_CASH_MICROS, BASKET_COST_MICROS, 0n)
    expect(valuation.equityMicros).toBe(OPENING_CASH_MICROS.toString())

    const runCompare = (observedAccount: AccountSnapshot, brokerFeeCashDeltaMicros = '0') =>
      Result.getOrThrow(
        compareOpeningCash({
          accountId,
          openingCash: { cash_micros: OPENING_CASH_MICROS.toString(), observed_at: openingAt },
          transactions,
          fillExecutionTimes: new Map(fills.map((f) => [f.fillId, f.occurredAt])),
          brokerFeeAccruals: [],
          cashReportingOffsetMicros: '0',
          cashSettlementDeltaMicros: '0',
          brokerCashSettlements: [],
          brokerFeeCashDeltaMicros,
          receipts,
          ledgerExact: true,
          snapshot: {
            account: observedAccount,
            cashReportingQuantumMicros: '1',
            positions,
            positionsObservedAt: observedAt,
            orders: [],
            ordersObservedAt: observedAt,
            fills,
            valuation,
            reconciledAt: observedAt,
          },
          intents: [],
          durableFills: fills.map((f) => ({ fillId: f.fillId, brokerOrderId: f.brokerOrderId, accounted: true })),
          projectedPositions: [
            { symbol: 'AMD', quantityAtoms: '1000000000000', costBasisMicros: LEG1_NOTIONAL_MICROS.toString() },
            { symbol: 'NVDA', quantityAtoms: '900000000000', costBasisMicros: LEG2_NOTIONAL_MICROS.toString() },
            { symbol: 'MSFT', quantityAtoms: '763880900000', costBasisMicros: LEG3_NOTIONAL_MICROS.toString() },
          ],
        }),
      )

    const exact = runCompare(account)
    const exactRec = Result.getOrThrow(
      decideReconciliation({ accountId, comparison: exact.comparison, previous: [], reconciledAt: observedAt }),
    )
    expect(exactRec.status).toBe(ReconciliationStatus.Exact)
    expect(exactRec.discrepancies).toEqual([])
    expect(exact.comparison.metrics.cashDifferenceMicros).toBe('0')

    // Adversarial: 1-micro unexplained drift at negative cash must still fail closed.
    const driftedAccount = makeAccountSnapshot(NEGATIVE_CASH_MICROS - 1n, REMAINING_BP_MICROS, OPENING_CASH_MICROS)
    const drifted = runCompare(driftedAccount)
    const driftedRec = Result.getOrThrow(
      decideReconciliation({ accountId, comparison: drifted.comparison, previous: [], reconciledAt: observedAt }),
    )
    expect(driftedRec.status).toBe(ReconciliationStatus.Discrepancy)
    expect(driftedRec.discrepancies).toMatchObject([
      {
        kind: DiscrepancyKind.Cash,
        expected: NEGATIVE_CASH_MICROS.toString(),
        observed: (NEGATIVE_CASH_MICROS - 1n).toString(),
      },
    ])
  })

  test('posts equity regulatory fee under negative cash, preserves authority while pending, and keeps crypto fee-accrual negative-cash guard intact', () => {
    const accounts = new Map<bigint, LedgerAccountRecord>()
    const transfers = new Map<bigint, LedgerTransferRecord>()
    const feePlan = brokerFeeLedgerPlan(accountId, 'reg-fee-1229', `-${FEE_DEBIT_MICROS}`, ledger)
    const applied = applyLedgerPlanToBook(accounts, transfers, feePlan)
    expect(Result.isSuccess(reconcileLedgerPlan(feePlan, applied.actualAccounts, applied.actualTransfers))).toBe(true)

    // Before Alpaca updates account.cash: pending fee error is retryable -> PreserveAuthority (no phantom OBSERVE).
    const pendingError = cashFeesPending('Awaiting account cash settlement of 1 posted fees')
    expect(decideContainment(Cause.fail(pendingError))).toEqual({ _tag: 'PreserveAuthority' })

    // Non-retryable broker read failure still restricts authority fail-closed.
    const nonRetryable = new BrokerReadError({
      operation: pendingError.operation,
      kind: pendingError.kind,
      ...(pendingError.observationFailure === undefined ? {} : { observationFailure: pendingError.observationFailure }),
      retryable: false,
      message: pendingError.message,
    })
    expect(decideContainment(Cause.fail(nonRetryable))._tag).toBe('RestrictAuthority')

    // After Alpaca reflects the fee debit, expected cash matches signed negative cash exactly.
    const settledCash = NEGATIVE_CASH_MICROS - FEE_DEBIT_MICROS
    const fills = [makeEquityFill(1, 'AMD', '1000000000000')]
    const tx = Result.getOrThrow(
      prepareAccounting(hash('event:fee-case'), fills[0]!, { quantityAtoms: '0', costMicros: '0' }, ledger),
    )
    const expectedFromOpening = compareOpeningCash({
      accountId,
      openingCash: { cash_micros: (NEGATIVE_CASH_MICROS + LEG1_NOTIONAL_MICROS).toString(), observed_at: openingAt },
      transactions: [tx.transaction],
      fillExecutionTimes: new Map([[fills[0]!.fillId, observedAt]]),
      brokerFeeAccruals: [],
      cashReportingOffsetMicros: '0',
      cashSettlementDeltaMicros: '0',
      brokerCashSettlements: [],
      brokerFeeCashDeltaMicros: `-${FEE_DEBIT_MICROS}`,
      receipts: [makeReceipt(tx.transaction.brokerEventId, fills[0]!.intentId!, tx.ledger)],
      ledgerExact: true,
      snapshot: {
        account: makeAccountSnapshot(settledCash, REMAINING_BP_MICROS, OPENING_CASH_MICROS - FEE_DEBIT_MICROS),
        cashReportingQuantumMicros: '1',
        positions: [makePosition('AMD', '1000000000000', LEG1_NOTIONAL_MICROS.toString())],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
        fills,
        valuation: makeValuation(settledCash, LEG1_NOTIONAL_MICROS),
        reconciledAt: observedAt,
      },
      intents: [],
      durableFills: [{ fillId: fills[0]!.fillId, brokerOrderId: fills[0]!.brokerOrderId, accounted: true }],
      projectedPositions: [
        { symbol: 'AMD', quantityAtoms: '1000000000000', costBasisMicros: LEG1_NOTIONAL_MICROS.toString() },
      ],
    })
    const settled = Result.getOrThrow(expectedFromOpening)
    expect(settled.comparison.discrepancies).toEqual([])
    expect(settled.comparison.metrics.cashDifferenceMicros).toBe('0')

    // Crypto fee-accrual negative-cash rule MUST remain untouched.
    const cryptoNegativeProjected = prepareFeeAccrual(
      {
        schemaVersion: 'bayn.broker-fee-accrual.v2',
        kind: 'CASH',
        accountId,
        symbol: 'USD',
        date: '2026-12-29',
        cycleId: hash('crypto-cycle'),
        accountEventId: hash('crypto-acct'),
        openingAccountEventId: hash('crypto-open'),
        openingCashReportingQuantumMicros: '10000',
        observedAt,
        projectedCashMicros: '-10000',
        observedCashMicros: '0',
        cashReportingQuantumMicros: '10000',
        sourceTrades: [{ transactionId: hash('crypto-tx'), quantityAtoms: '1000000', priceAtoms: '80000000000000' }],
      },
      ledger,
    )
    expect(Result.isFailure(cryptoNegativeProjected)).toBe(true)
    if (Result.isFailure(cryptoNegativeProjected)) {
      expect(cryptoNegativeProjected.failure.message).toBe('Cash fee accrual cannot authorize a negative cash balance')
    }

    const cryptoNegativeObserved = prepareFeeAccrual(
      {
        schemaVersion: 'bayn.broker-fee-accrual.v2',
        kind: 'CASH',
        accountId,
        symbol: 'USD',
        date: '2026-12-29',
        cycleId: hash('crypto-cycle'),
        accountEventId: hash('crypto-acct'),
        openingAccountEventId: hash('crypto-open'),
        openingCashReportingQuantumMicros: '10000',
        observedAt,
        projectedCashMicros: '100000',
        observedCashMicros: '-10000',
        cashReportingQuantumMicros: '10000',
        sourceTrades: [{ transactionId: hash('crypto-tx'), quantityAtoms: '1000000', priceAtoms: '80000000000000' }],
      },
      ledger,
    )
    expect(Result.isFailure(cryptoNegativeObserved)).toBe(true)
    if (Result.isFailure(cryptoNegativeObserved)) {
      expect(cryptoNegativeObserved.failure.message).toBe('Cash fee accrual cannot authorize a negative cash balance')
    }
  })

  test('enforces marginable vs non-marginable BP and permits 3-leg basket close (partial fill + short) under negative cash and zero BP', () => {
    const limits: ExecutionCapitalLimits = {
      maxGrossNotionalMicros: '300000000000',
      maxOrderNotionalMicros: '150000000000',
      maxPositionNotionalMicros: '150000000000',
      maxDailyLossMicros: '50000000000',
      maxOpenOrders: 10,
    }
    const { authority } = makeMutationAuthority(limits)
    const baseContext = {
      closeOnly: false,
      maxBrokerStateAgeMs: 60_000,
      maxNetExposureMicros: '300000000000',
      currentDailyTradedNotionalMicros: '0',
      dayStartEquityMicros: OPENING_CASH_MICROS.toString(),
      maxDailyTradedNotionalMicros: null,
      peakEquityMicros: OPENING_CASH_MICROS.toString(),
      maxDrawdownMicros: '50000000000',
      regularEquityCloseAt: regularCloseAt,
      maximumCryptoEntryTakerFeeBps: null,
    }

    const basePositions = [
      makeBrokerPosition('AMD', 1_000_000_000_000n), // +$100,000 long
      makeBrokerPosition('NVDA', 900_000_000_000n), // +$90,000 long (partial fill)
      makeBrokerPosition('MSFT', -763_880_900_000n), // -$76,388.09 short
    ]
    const submitSnapshot = (
      symbol: string,
      marginable: boolean,
      account: BrokerAccount,
      openOrders: BrokerOrder[],
    ) => ({
      account,
      asset: makeAsset(symbol, marginable),
      positions: basePositions,
      openOrders,
      accountObservedAt: observedAt,
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
      positionsConfirmedAt: observedAt,
      ordersConfirmedAt: observedAt,
    })

    // 1. Marginable equity entry under negative cash with sufficient BP -> allowed.
    const marginableBuy = validateExecutionBrokerSubmitSnapshot(
      authority,
      limits,
      makeIntent({
        symbol: 'AAPL',
        side: OrderSide.Buy,
        quantityAtoms: '100000000000', // $10,000
        notionalLimitMicros: '10000000000',
        limitPriceMicros: '100000000',
      }),
      submitSnapshot('AAPL', true, cleanBrokerAccount(), []),
      observedAt,
      baseContext,
    )
    expect(Result.isSuccess(marginableBuy)).toBe(true)

    // 2. Non-marginable equity entry under negative cash -> rejected with BuyingPowerExceeded.
    const nonMarginableBuy = validateExecutionBrokerSubmitSnapshot(
      authority,
      limits,
      makeIntent({
        symbol: 'AAPL',
        side: OrderSide.Buy,
        quantityAtoms: '100000000000',
        notionalLimitMicros: '10000000000',
        limitPriceMicros: '100000000',
      }),
      submitSnapshot('AAPL', false, cleanBrokerAccount(), []),
      observedAt,
      baseContext,
    )
    expect(Result.isFailure(nonMarginableBuy)).toBe(true)
    if (Result.isFailure(nonMarginableBuy)) {
      expect(nonMarginableBuy.failure._tag).toBe('BuyingPowerExceeded')
    }

    // 3. Crypto entry under negative cash -> rejected (crypto rule untouched).
    const cryptoBuy = validateExecutionBrokerSubmitSnapshot(
      authority,
      limits,
      makeIntent({
        symbol: 'BTC/USD',
        side: OrderSide.Buy,
        quantityAtoms: '1000000',
        notionalLimitMicros: '80000000',
        limitPriceMicros: '80000000000',
        timeInForce: TimeInForce.ImmediateOrCancel,
      }),
      submitSnapshot('BTC/USD', false, cleanBrokerAccount({ cryptoFeeTier: 4 }), []),
      observedAt,
      { ...baseContext, maximumCryptoEntryTakerFeeBps: 25 },
    )
    expect(Result.isFailure(cryptoBuy)).toBe(true)

    // 4. Close-only exits for all 3 legs (including partial-fill long + short cover) under negative cash AND negative BP,
    //    even while sibling legs carry working bracket protection orders in openOrders.
    const zeroBpAccount = cleanBrokerAccount({ buyingPowerMicros: '-5000000000' })
    const siblingOrders: BrokerOrder[] = [
      makeBrokerOrder({
        brokerOrderId: 'stop-nvda',
        clientOrderId: 'stop-nvda',
        symbol: 'NVDA',
        side: BrokerOrderSide.Sell,
        quantityAtoms: '900000000000',
        orderType: BrokerOrderType.StopLimit,
        stopPriceMicros: '95000000',
        limitPriceMicros: '94000000',
      }),
      makeBrokerOrder({
        brokerOrderId: 'stop-msft',
        clientOrderId: 'stop-msft',
        symbol: 'MSFT',
        side: BrokerOrderSide.Buy,
        quantityAtoms: '763880900000',
        orderType: BrokerOrderType.StopLimit,
        stopPriceMicros: '105000000',
        limitPriceMicros: '106000000',
      }),
    ]
    const closeCases = [
      makeIntent({
        symbol: 'AMD',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000000',
        notionalLimitMicros: '100000000000',
      }),
      makeIntent({
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '900000000000',
        notionalLimitMicros: '90000000000',
      }),
      makeIntent({
        symbol: 'MSFT',
        side: OrderSide.Buy,
        quantityAtoms: '763880900000',
        notionalLimitMicros: '76388090000',
      }),
    ]
    for (const closeIntent of closeCases) {
      const openOrders = siblingOrders.filter((order) => order.symbol !== closeIntent.symbol)
      const outcome = validateExecutionBrokerSubmitSnapshot(
        authority,
        limits,
        closeIntent,
        submitSnapshot(closeIntent.symbol, true, zeroBpAccount, openOrders),
        observedAt,
        { ...baseContext, closeOnly: true },
      )
      expect(Result.isSuccess(outcome)).toBe(true)
    }

    // 5. Adversarial: non-reducing order under closeOnly must be rejected.
    const nonReducing = validateExecutionBrokerSubmitSnapshot(
      authority,
      limits,
      makeIntent({
        symbol: 'AMD',
        side: OrderSide.Buy,
        quantityAtoms: '100000000000',
        notionalLimitMicros: '10000000000',
      }),
      submitSnapshot('AMD', true, zeroBpAccount, []),
      observedAt,
      { ...baseContext, closeOnly: true },
    )
    expect(Result.isFailure(nonReducing)).toBe(true)
    if (Result.isFailure(nonReducing)) {
      expect(nonReducing.failure._tag).toBe('CloseOnlyOrderNotReducing')
    }

    // 6. risk.evaluate approves strictly exposure-reducing closes for all 3 legs (including short cover that raises net long).
    const policyInput = {
      schemaVersion: 'bayn.execution-risk-policy.v4' as const,
      accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: ['AMD', 'MSFT', 'NVDA'],
      allowedOrderTypes: [OrderType.Limit] as const,
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
      maxOrderNotionalMicros: '50000000000',
      maxSymbolExposureMicros: '50000000000',
      maxGrossExposureMicros: '100000000000',
      maxNetExposureMicros: '50000000000',
      maxDailyTradedNotionalMicros: '100000000000',
      maxDailyLossMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
      maxIntentAgeMs: 60_000,
      maxBrokerStateAgeMs: 60_000,
      maxMarketDataAgeMs: 60_000,
      maxAdverseSlippageBps: 100,
      maxOpenOrders: 5,
      decisionTtlMs: 30_000,
    }
    const policy: Policy = policyInput
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policyInput))
    const riskPositions = [
      makePosition('AMD', '1000000000000', '100000000000'),
      {
        ...makePosition('MSFT', '-763880900000', '-76388090000'),
        costBasisMicros: '-76388090000',
      },
      makePosition('NVDA', '900000000000', '90000000000'),
    ]
    const riskAccount = makeAccountSnapshot(NEGATIVE_CASH_MICROS, 0n, OPENING_CASH_MICROS)
    for (const closeIntent of closeCases) {
      const { riskDecisionId: _unused, ...plannedIntent } = closeIntent
      const evaluated = evaluate({
        intent: { ...plannedIntent, state: IntentState.Planned, policyHash },
        state: makeRiskState(riskAccount, riskPositions, closeIntent.symbol, true),
        policy,
      })
      expect(Result.isSuccess(evaluated)).toBe(true)
      if (Result.isSuccess(evaluated)) {
        expect(evaluated.success.decision.outcome).toBe(RiskOutcome.Approved)
        const bpGate = evaluated.success.gates.find((g) => g.name === Gate.BuyingPower)
        expect(bpGate?.passed).toBe(true)
      }
    }

    // 7. target-planner forced close of 3-leg basket (2 longs + 1 short) with negative cash and 0 BP succeeds with 0 buy BP required.
    const priceMap = { AMD: '100000000', NVDA: '100000000', MSFT: '100000000' }
    const snapshotId = hash('tp-snapshot')
    const snapshotContentHash = hash('tp-snapshot-content')
    const priceMaterial = {
      schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
      signalDate: '2026-12-29' as const,
      observedAt,
      snapshotId,
      snapshotContentHash,
      priceReference: 'verified-adverse-quote-boundary' as const,
      priceMicros: priceMap,
      bidPriceMicros: priceMap,
      askPriceMicros: priceMap,
    }
    const tpStateHash = Result.getOrThrow(
      reconciledStateHash({
        account: riskAccount,
        positions: riskPositions,
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
        accountingHash: hash('tp-accounting'),
      }),
    )
    const tpRecMaterial = {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      accountId,
      expectedHash: tpStateHash,
      observedHash: tpStateHash,
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: observedAt,
    }
    const tpRecId = Result.getOrThrow(
      canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: tpRecMaterial }),
    )
    const tpRec: Reconciliation = {
      ...tpRecMaterial,
      reconciliationId: tpRecId,
      contentHash: Result.getOrThrow(canonicalHashV1Result({ ...tpRecMaterial, reconciliationId: tpRecId })),
    }
    const planned = planTargets({
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      strategyName: 'margin-cashproof-strategy',
      cycleId: hash('tp-cycle'),
      decisionHash: hash('tp-decision'),
      policyHash: hash('tp-policy'),
      accountId,
      signalDate: '2026-12-29',
      targetWeights: { AMD: 0, NVDA: 0, MSFT: 0 },
      referencePrices: { ...priceMaterial, contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)) },
      brokerState: {
        account: riskAccount,
        positions: riskPositions,
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
        accountingHash: hash('tp-accounting'),
        reconciliation: tpRec,
        unknownOrderCount: 0,
      },
      allocationCapitalMicros: OPENING_CASH_MICROS.toString(),
      precision: {
        quantityIncrementAtoms: '100000',
        priceIncrementMicros: '10000',
        minimumBuyNotionalMicros: '1000000',
      },
      executionTerms: {
        executionPurpose: 'forced-close',
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.ImmediateOrCancel,
        priceReference: 'verified-adverse-quote-boundary',
        snapshotId,
        snapshotContentHash,
        maximumBuyQuantityAtoms: { AMD: '0', MSFT: '763880900000', NVDA: '0' },
        maximumSellQuantityAtoms: { AMD: '1000000000000', MSFT: '0', NVDA: '900000000000' },
      },
      maximumInputAgeMs: 120_000,
      submissionCutoffAt: '2026-12-29T20:45:00.000Z',
      observedAt,
    })
    expect(Result.isSuccess(planned)).toBe(true)
    if (Result.isSuccess(planned)) {
      expect(planned.success).toMatchObject({
        status: TargetPlanStatus.Planned,
        requiredReferenceBuyNotionalMicros: '0',
      })
      expect(planned.success.intentTargets.map((t) => [t.symbol, t.side])).toEqual([
        ['AMD', OrderSide.Sell],
        ['NVDA', OrderSide.Sell],
        ['MSFT', OrderSide.Buy],
      ])
    }
  })

  test('verifies 3-leg protection-release bridge under signed negative cash and fails closed on 1-micro drift or partial sibling', async () => {
    const requestedAt = '2026-12-29T17:18:01.000Z'
    const acceptedAt = '2026-12-29T17:18:02.000Z'
    const checkedAt = '2026-12-29T17:18:03.000Z'
    const commitDeadlineAt = '2026-12-29T17:19:00.000Z'
    const cycleId = hash('pr-cycle')

    const makeBracket = (
      idx: number,
      symbol: string,
      qty: string,
      isShort: boolean,
      parentStatus: BrokerOrderStatus,
      filledQty: string,
      stopStatus: BrokerOrderStatus,
      tpStatus: BrokerOrderStatus,
      at: string,
    ) => {
      const parentSide = isShort ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
      const legSide = isShort ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
      const parentId = `parent-${idx}`
      const stopId = `stop-${idx}`
      const tpId = `tp-${idx}`
      const parentClient = `parent-client-${idx}`
      const stopClient = `stop-client-${idx}`
      const tpClient = `tp-client-${idx}`
      const tpPrice = isShort ? '90000000' : '110000000'
      const stopPrice = isShort ? '105000000' : '95000000'
      const stopLimit = isShort ? '106000000' : '94000000'
      const tpLeg = makeBrokerOrder({
        brokerOrderId: tpId,
        clientOrderId: tpClient,
        parentBrokerOrderId: parentId,
        symbol,
        side: legSide,
        quantityAtoms: qty,
        filledQuantityAtoms: '0',
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.Limit,
        limitPriceMicros: tpPrice,
        timeInForce: BrokerTimeInForce.Day,
        status: tpStatus,
        createdAt: openingAt,
        submittedAt: openingAt,
        updatedAt: at,
        observedAt: at,
        ...(tpStatus === BrokerOrderStatus.Canceled ? { canceledAt: at } : {}),
      })
      const stopLeg = makeBrokerOrder({
        brokerOrderId: stopId,
        clientOrderId: stopClient,
        parentBrokerOrderId: parentId,
        symbol,
        side: legSide,
        quantityAtoms: qty,
        filledQuantityAtoms: '0',
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.StopLimit,
        stopPriceMicros: stopPrice,
        limitPriceMicros: stopLimit,
        timeInForce: BrokerTimeInForce.Day,
        status: stopStatus,
        createdAt: openingAt,
        submittedAt: openingAt,
        updatedAt: at,
        observedAt: at,
        ...(stopStatus === BrokerOrderStatus.Canceled ? { canceledAt: at } : {}),
      })
      const parent = makeBrokerOrder({
        brokerOrderId: parentId,
        clientOrderId: parentClient,
        symbol,
        side: parentSide,
        quantityAtoms: qty,
        filledQuantityAtoms: filledQty,
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.Limit,
        limitPriceMicros: '100000000',
        timeInForce: BrokerTimeInForce.Day,
        status: parentStatus,
        createdAt: openingAt,
        submittedAt: openingAt,
        updatedAt: at,
        observedAt: at,
        ...(parentStatus === BrokerOrderStatus.Filled
          ? { filledAt: openingAt, filledAveragePriceMicros: '100000000' }
          : {}),
        legs: [tpLeg, stopLeg],
      })
      const intent: Intent = makeIntent({
        intentId: hash(`pr-intent-${idx}`),
        cycleId,
        clientOrderId: parentClient,
        symbol,
        side: isShort ? OrderSide.Sell : OrderSide.Buy,
        quantityAtoms: qty,
        notionalLimitMicros: ((BigInt(qty) * 100_000_000n) / 1_000_000_000n).toString(),
        limitPriceMicros: '100000000',
        protection: isShort
          ? {
              _tag: 'EquityShortBracket',
              stopPriceMicros: stopPrice,
              stopLimitPriceMicros: stopLimit,
              profitLimitPriceMicros: tpPrice,
            }
          : {
              _tag: 'Bracket',
              stopPriceMicros: stopPrice,
              stopLimitPriceMicros: stopLimit,
              profitLimitPriceMicros: tpPrice,
            },
      })
      return { intent, parent, tpLeg, stopLeg }
    }

    const toContractOrder = (o: BrokerOrder, intentId: string): Order => ({
      schemaVersion: 'bayn.order.v3',
      accountId,
      intentId,
      brokerOrderId: o.brokerOrderId,
      clientOrderId: o.clientOrderId,
      ...(o.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: o.parentBrokerOrderId }),
      symbol: o.symbol,
      side: o.side === BrokerOrderSide.Buy ? OrderSide.Buy : OrderSide.Sell,
      orderType:
        o.orderType === BrokerOrderType.Limit
          ? OrderType.Limit
          : o.orderType === BrokerOrderType.StopLimit
            ? OrderType.StopLimit
            : OrderType.Market,
      timeInForce:
        o.timeInForce === BrokerTimeInForce.GoodUntilCanceled ? TimeInForce.GoodUntilCanceled : TimeInForce.Day,
      quantityAtoms: o.quantityAtoms!,
      filledQuantityAtoms: o.filledQuantityAtoms,
      ...(o.limitPriceMicros === undefined ? {} : { limitPriceMicros: o.limitPriceMicros }),
      ...(o.stopPriceMicros === undefined ? {} : { stopPriceMicros: o.stopPriceMicros }),
      status: alpacaOrderStatusToContract(o.status),
      observedAt,
    })

    const buildScenario = (siblingPartial: boolean) => {
      // Leg 1 (AMD): releasing leg, parent filled, stop leg being canceled.
      const prior1 = makeBracket(
        1,
        'AMD',
        '1000000000000',
        false,
        BrokerOrderStatus.Filled,
        '1000000000000',
        BrokerOrderStatus.New,
        BrokerOrderStatus.New,
        observedAt,
      )
      const after1 = makeBracket(
        1,
        'AMD',
        '1000000000000',
        false,
        BrokerOrderStatus.Filled,
        '1000000000000',
        BrokerOrderStatus.Canceled,
        BrokerOrderStatus.Canceled,
        checkedAt,
      )
      // Leg 2 (NVDA): retained long sibling.
      const prior2 = makeBracket(
        2,
        'NVDA',
        '1000000000000',
        false,
        siblingPartial ? BrokerOrderStatus.PartiallyFilled : BrokerOrderStatus.Filled,
        siblingPartial ? '900000000000' : '1000000000000',
        BrokerOrderStatus.Held,
        BrokerOrderStatus.New,
        observedAt,
      )
      const after2 = makeBracket(
        2,
        'NVDA',
        '1000000000000',
        false,
        siblingPartial ? BrokerOrderStatus.PartiallyFilled : BrokerOrderStatus.Filled,
        siblingPartial ? '900000000000' : '1000000000000',
        BrokerOrderStatus.Held,
        BrokerOrderStatus.New,
        checkedAt,
      )
      // Leg 3 (MSFT): retained short sibling (whole-share equity bracket quantity).
      const prior3 = makeBracket(
        3,
        'MSFT',
        '763000000000',
        true,
        BrokerOrderStatus.Filled,
        '763000000000',
        BrokerOrderStatus.Held,
        BrokerOrderStatus.New,
        observedAt,
      )
      const after3 = makeBracket(
        3,
        'MSFT',
        '763000000000',
        true,
        BrokerOrderStatus.Filled,
        '763000000000',
        BrokerOrderStatus.Held,
        BrokerOrderStatus.New,
        checkedAt,
      )

      const contractPositions: Position[] = [
        makePosition('AMD', '1000000000000', '100000000000'),
        makePosition(
          'NVDA',
          siblingPartial ? '900000000000' : '1000000000000',
          siblingPartial ? '90000000000' : '100000000000',
        ),
        { ...makePosition('MSFT', '-763000000000', '-76300000000'), costBasisMicros: '-76300000000' },
      ]
      const brokerPositions: BrokerPosition[] = [
        makeBrokerPosition('AMD', 1_000_000_000_000n, 100_000_000n, { observedAt: checkedAt }),
        makeBrokerPosition('NVDA', siblingPartial ? 900_000_000_000n : 1_000_000_000_000n, 100_000_000n, {
          observedAt: checkedAt,
        }),
        makeBrokerPosition('MSFT', -763_000_000_000n, 100_000_000n, { observedAt: checkedAt }),
      ]
      const contractOrders = [
        ...[prior1.parent, prior1.tpLeg, prior1.stopLeg].map((o) => toContractOrder(o, prior1.intent.intentId)),
        ...[prior2.parent, prior2.tpLeg, prior2.stopLeg].map((o) => toContractOrder(o, prior2.intent.intentId)),
        ...[prior3.parent, prior3.tpLeg, prior3.stopLeg].map((o) => toContractOrder(o, prior3.intent.intentId)),
      ]
      const contractAccount = makeAccountSnapshot(NEGATIVE_CASH_MICROS, REMAINING_BP_MICROS, OPENING_CASH_MICROS)
      const stateHash = Result.getOrThrow(
        reconciledStateHash({
          account: contractAccount,
          positions: contractPositions,
          positionsObservedAt: observedAt,
          orders: contractOrders,
          ordersObservedAt: observedAt,
          accountingHash: hash('pr-accounting'),
        }),
      )
      const basis: ProtectionReleaseBasis = {
        command: {
          accountId,
          intentId: prior1.intent.intentId,
          brokerOrderId: prior1.stopLeg.brokerOrderId,
          requestedAt,
        },
        acceptedAt,
        protectionIntent: prior1.intent,
        retainedIntents: [prior2.intent, prior3.intent],
        postedFills: [
          {
            orderId: prior1.parent.brokerOrderId,
            filledQuantityAtoms: '1000000000000',
            signedQuantityAtoms: '1000000000000',
          },
        ],
        trigger: {
          cycleId,
          symbols: ['AMD'],
          observedAt,
          commitDeadlineAt,
          evidence: {
            portfolio: {
              purpose: JevPurpose.Manage,
              concurrentDisjointPositions: true,
              protectionIntentIds: [prior1.intent.intentId, prior2.intent.intentId, prior3.intent.intentId],
              brokerState: {
                account: contractAccount,
                positions: contractPositions,
                positionsObservedAt: observedAt,
                orders: contractOrders,
                ordersObservedAt: observedAt,
                accountingHash: hash('pr-accounting'),
                reconciliation: {
                  schemaVersion: 'bayn.paper-reconciliation.v1',
                  reconciliationId: hash('pr-rec'),
                  accountId,
                  expectedHash: stateHash,
                  observedHash: stateHash,
                  contentHash: hash('pr-rec-content'),
                  status: ReconciliationStatus.Exact,
                  discrepancies: [],
                  reconciledAt: observedAt,
                },
                unknownOrderCount: 0,
              },
            },
          },
        } as unknown as ProtectionReleaseBasis['trigger'],
      }
      const makeRead = (cashMicros: string) => ({
        orderByClientId: (clientOrderId: string) => {
          const found = [after1.parent, after2.parent, after3.parent].find((p) => p.clientOrderId === clientOrderId)
          if (found === undefined) return Effect.die(`unexpected clientOrderId ${clientOrderId}`)
          return Effect.succeed(readResult(found, `order-client:${clientOrderId}`, checkedAt))
        },
        orderById: (id: string) => {
          const found = [after2.stopLeg, after3.stopLeg].find((o) => o.brokerOrderId === id)
          if (found === undefined) return Effect.die(`unexpected orderById ${id}`)
          return Effect.succeed(readResult(found, `order-id:${id}`, checkedAt))
        },
        orders: () => Effect.succeed(readResult([after2.tpLeg, after3.tpLeg], 'open-orders', checkedAt)),
        positions: Effect.succeed(readResult(brokerPositions, 'positions', checkedAt)),
        account: Effect.succeed(
          readResult(cleanBrokerAccount({ cashMicros, observedAt: checkedAt }), 'account', checkedAt),
        ),
      })
      return { basis, makeRead }
    }

    const run = (scenario: ReturnType<typeof buildScenario>, cashMicros: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          return yield* readProtectionRelease(scenario.makeRead(cashMicros), scenario.basis, 60_000)
        }).pipe(Effect.provide(TestClock.layer())),
      )

    // 1. Settled 3-leg basket (2 longs + 1 short) with exact signed negative cash -> VerifiedProtectionRelease.
    const verified = await run(buildScenario(false), NEGATIVE_CASH_MICROS.toString())
    expect(verified).toMatchObject({ _tag: 'VerifiedProtectionRelease' })

    // 2. 1-micro cash drift at negative cash -> fails closed (Unproven: changed-account).
    const drifted = await run(buildScenario(false), (NEGATIVE_CASH_MICROS - 1n).toString())
    expect(drifted).toEqual({ _tag: 'Unproven', reason: 'changed-account' })

    // 3. Partially filled retained sibling leg -> fails closed (Unproven: broker-group).
    const partial = await run(buildScenario(true), NEGATIVE_CASH_MICROS.toString())
    expect(partial).toEqual({ _tag: 'Unproven', reason: 'broker-group' })
  })
})

import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import { brokerFeeLedgerPlan } from '../accounting/domain'
import { prepareFeeAccrual } from '../accounting/fee-accrual'
import { prepareFeeMatchCorrection, verifyBrokerFeeRecord, type StoredBrokerFee } from '../accounting/broker-fees'
import { prepareCashSettlement } from '../accounting/cash-settlement'
import { hashLedgerPlanResult } from '../ledger-plan'
import { captureCashHistory as captureHistory, indexCashHistory } from './cash-history'

const cashChangesAt = (history: Parameters<typeof indexCashHistory>[0], at: string) => indexCashHistory(history)(at)

import type { ForwardPerformanceEvidenceInput } from '../forward-performance/model'
import { JevResearchPolicy, retainedJevResearchPolicies } from '../jev/acceptance'
import {
  captureForwardFinancialEvidence as captureFinancial,
  retainedFinancialMarks,
  type DecisionSessionBinding,
} from './forward-evidence'
import { nativeRegistrationFixture, registrationFixture, testHash } from './fixtures.test-support'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { nativeBrokerRecoveryClose } from './policy'
import { coinRoundTrip, coinActivity } from '../forward-performance/coin-fee-episodes.test-support'
import { prepareAccounting } from '../accounting/domain'
import { OrderSide, Authority, makeResearchCapitalGrantGenerationResult } from '../execution/contracts'
import {
  makeResearchCapitalPlanHash,
  makeResearchCapitalActivationRequest,
  researchCapitalGrantProof,
} from '../execution/configuration'
import { makeBrokerIdentity, BrokerEnvironment, BrokerProvider } from '../broker/identity'

const captureForwardFinancialEvidence = (
  registration: Parameters<typeof captureFinancial>[0],
  policy: JevResearchPolicy,
  forward: ForwardPerformanceEvidenceInput,
  decisions: readonly DecisionSessionBinding[],
) =>
  captureFinancial(registration, policy, forward, {
    decisions,
    fills: (forward.executionEvidence ?? []).flatMap((row) =>
      row.fills.map((fill) => ({
        fillId: fill.brokerEventId,
        occurredAt: fill.occurredAt,
      })),
    ),
  })

const captureCashHistory = (forward: ForwardPerformanceEvidenceInput) =>
  captureHistory(forward, '2026-09-18T00:00:00.000Z')

const fixture = (policy: JevResearchPolicy) => {
  const accountId = `financial-${policy}`
  const registration = registrationFixture()
  const definition = registration.policies.find((definition) => definition.policy === policy)
  if (definition === undefined) throw new Error('Missing financial policy fixture')
  const updated = {
    ...definition,
    accountBindingHash: testHash({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
  }
  const first = registration.calendar.sessions[0]
  const last = registration.calendar.sessions.at(-1)
  if (first === undefined || last === undefined) throw new Error('Missing financial calendar fixture')
  const forward: ForwardPerformanceEvidenceInput = {
    runtime: {
      sourceRevision: definition.sourceRevision,
      imageRepository: 'registry.example.test/bayn',
      imageDigest: `sha256:${definition.imageDigest}`,
    },
    account: { accountId, accountReferenceHash: testHash(accountId), provider: 'alpaca', environment: 'sandbox' },
    durableExecutionBindings: [],
    cycles: [],
    reconciliation: {
      reconciliationId: testHash('reconciliation'),
      contentHash: testHash('reconciliation content'),
      status: 'EXACT',
      performanceExact: true,
      cashYieldAdjustedExact: false,
      reconciledAt: last.closeAt,
    },
    accountTransactions: [],
    accountCashSettlements: [],
    transactions: [],
    accountingReceiptsExact: true,
    ledgerExact: true,
    missingLedgerAccountCount: 0,
    cashYieldEvidenceRequired: false,
    unresolvedMutationCount: 0,
    unclosedCycleCount: 0,
    openPositionCount: 0,
    accountPositionCounts: { postgres: 0, ledger: 0, reconciledAt: last.closeAt, exact: true },
    accountFeeAccruals: [],
    accountBrokerFees: [],
    brokerFeeAccruals: [],
    brokerFees: [
      { accountId, activityId: 'synthetic-account-charge', date: first.sessionDate, netAmountMicros: '-3000000' },
    ],
  }
  return {
    forward,
    registration: {
      ...registration,
      policies: registration.policies.map((definition) => (definition.policy === policy ? updated : definition)),
    },
  }
}

const cashSettlements = (fills: ReturnType<typeof coinRoundTrip>['fills']) =>
  fills.map((trade) => {
    const prepared = Result.getOrThrow(
      prepareCashSettlement(
        {
          schemaVersion: 'bayn.broker-cash-settlement.v1',
          accountId: trade.accountId,
          transactionId: trade.transactionId,
          transactionContentHash: trade.contentHash,
          brokerEventId: trade.brokerEventId,
          cashDeltaMicros: trade.cashDeltaMicros,
          occurredAt: trade.occurredAt,
          observedAt: trade.occurredAt,
          precisionAccountEventId: testHash('cash precision'),
          cashReportingQuantumMicros: '10000',
        },
        7001,
      ),
    )
    return {
      settlement_id: prepared.settlementId,
      data: prepared.data,
      content_hash: prepared.contentHash,
      rounding_delta_micros: prepared.roundingDeltaMicros,
      ledger_plan_hash: Result.getOrThrow(hashLedgerPlanResult(prepared.plan)),
      tigerbeetle_cluster_id: '2001',
      tigerbeetle_ledger: 7001,
      posted: true,
    }
  })

describe('registered financial capture', () => {
  test('native exposure uses receipted fills through the data close and detects final-day broker recovery activity', () => {
    const policy = JevResearchPolicy.Candidate
    const { registration, forward } = fixture(policy)
    const days = registration.calendar.sessions.map((session) => session.sessionDate)
    const marketCalendar = Result.getOrThrow(
      normalizeMarketCalendarResult(
        days.map((date) => ({ date, open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' })),
        { start: days[0]!, end: days.at(-1)! },
      ),
    )
    const native = nativeRegistrationFixture(registration, marketCalendar)
    const recoveryClose = nativeBrokerRecoveryClose(native)!
    const complete = (
      day: StoredBrokerFee['data']['date'],
      exitTime: string,
      reconciledAt: string,
      changeFees: (fees: readonly StoredBrokerFee[]) => readonly StoredBrokerFee[] = (fees) => fees,
    ) => {
      const fills = [
        { side: OrderSide.Buy, priceAtoms: '100000000000', at: '20:56:41' },
        { side: OrderSide.Sell, priceAtoms: '101000000000', at: exitTime },
      ].map(
        ({ side, priceAtoms, at }, index) =>
          Result.getOrThrow(
            prepareAccounting(
              testHash(['native clock fill', index]),
              {
                schemaVersion: 'bayn.fill.v2',
                accountId: forward.account.accountId,
                intentId: testHash(['native clock intent', index]),
                fillId: `native-clock-fill-${index}`,
                brokerOrderId: `native-clock-order-${index}`,
                clientOrderId: `native-clock-client-${index}`,
                symbol: 'AMZN',
                side,
                quantityAtoms: '1000000000',
                priceAtoms,
                feeMicros: '0',
                occurredAt: `${day}T${at}.000Z`,
              },
              side === OrderSide.Buy
                ? { quantityAtoms: '0', costMicros: '0' }
                : { quantityAtoms: '1000000000', costMicros: '100000000' },
              7001,
            ),
          ).transaction,
      )
      const fees = changeFees(
        ['REG', 'CAT'].map((kind) => {
          const base = coinActivity('10000', forward.account.accountId)
          const data = {
            accountId: forward.account.accountId,
            activityId: `native-clock-${kind}`,
            date: day,
            netAmountMicros: '-10000',
          }
          return {
            ...base,
            data,
            coin_cost_basis_micros: null,
            content_hash: testHash({ schemaVersion: 'bayn.broker-fee.v1', ...data }),
            ledger_plan_hash: Result.getOrThrow(
              hashLedgerPlanResult(brokerFeeLedgerPlan(data.accountId, data.activityId, data.netAmountMicros, 7001)),
            ),
            read_evidence: { ...base.read_evidence, observedAt: recoveryClose },
          }
        }),
      )
      return Result.getOrThrow(
        captureFinancial(
          native,
          policy,
          {
            ...forward,
            reconciliation: { ...forward.reconciliation!, reconciledAt },
            accountPositionCounts: { postgres: 0, ledger: 0, exact: true, reconciledAt },
            accountTransactions: fills,
            accountCashSettlements: cashSettlements(fills),
            accountBrokerFees: fees,
            brokerFees: fees.map(({ data }) => data),
            transactions: fills.map((fill) => ({ ...fill, cycleId: testHash('native clock cycle') })),
          },
          {
            decisions: [],
            fills: fills.map(({ brokerEventId, occurredAt }) => ({ fillId: brokerEventId, occurredAt })),
          },
        ),
      ).sessions
    }
    const measured = complete(days[0]!, '21:02:38', recoveryClose)
    expect(measured.every(({ facts }) => facts !== null)).toBe(true)
    expect(measured[0]?.facts).toMatchObject({
      openingPositionCount: 0,
      closingPositionCount: 0,
      grossRealizedPnlMicros: '1000000',
      executionCostMicros: '20000',
      completedEpisodes: 1,
    })
    expect(complete(days[0]!, '21:02:38', recoveryClose, (fees) => fees.slice(0, 1))[0]?.facts).toBeNull()
    expect(complete(days[0]!, '21:02:38', recoveryClose, ([first]) => [first!, first!])[0]?.facts).toBeNull()
    expect(
      complete(days[0]!, '21:02:38', recoveryClose, ([first, second]) => [
        first!,
        { ...second!, data: { ...second!.data, date: days[1]! } },
      ])[0]?.facts,
    ).toBeNull()
    expect(
      complete(days[0]!, '21:02:38', recoveryClose, ([first]) => [
        { ...first!, data: { ...first!.data, netAmountMicros: '-20000' } },
      ])[0]?.facts,
    ).toBeNull()
    expect(complete(days.at(-1)!, '22:02:38', recoveryClose).every(({ facts }) => facts === null)).toBe(true)
    expect(
      complete(days[0]!, '21:02:38', native.calendar.sessions.at(-1)!.closeAt).every(({ facts }) => facts === null),
    ).toBe(true)
  })

  test('financial capture keeps the authorizing build distinct from the registered physical worker', () => {
    const { registration, forward } = fixture(JevResearchPolicy.Candidate)
    const definition = registration.policies.find((p) => p.policy === JevResearchPolicy.Candidate)
    if (definition === undefined) throw new Error('Missing candidate')
    const broker = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: forward.account.accountId,
      }),
    )
    const material = {
      activation: {
        sourceRevision: '0'.repeat(40),
        imageRepository: 'registry.example.test/bayn',
        imageDigest: `sha256:${'0'.repeat(64)}`,
      },
      strategy: {
        name: 'jev',
        behaviorHash: definition.strategyHash,
        parameterHash: definition.parametersHash,
        parameterSchemaVersion: registration.obligations.configuration.protocol.schemaVersion,
        protocolHash: definition.protocolHash,
      },
      broker: { environment: broker.environment, accountId: broker.accountId, identityHash: broker.identityHash },
      riskPolicyHash: definition.riskPolicyHash,
      limits: { maxOpenOrders: 0, maxPositions: 0 },
    } as const
    const planHash = Result.getOrThrow(
      makeResearchCapitalPlanHash({ schemaVersion: 'bayn.research-execution-plan.v1', ...material }),
    )
    const request = Result.getOrThrow(
      makeResearchCapitalActivationRequest({
        schemaVersion: 'bayn.research-execution-mandate.v1',
        grant: { _tag: 'Research', planHash },
        ...material,
      }),
    )
    const { schemaVersion: _proofSchema, ...proof } = researchCapitalGrantProof(request)
    const generation = Result.getOrThrow(
      makeResearchCapitalGrantGenerationResult({
        ...proof,
        schemaVersion: 'bayn.paper-authority-generation.v3',
        maximum: Authority.Execution,
        previousGenerationHash: '1'.repeat(64),
        reconciliationId: '2'.repeat(64),
        reconciliationContentHash: '3'.repeat(64),
        activationSourceRevision: 'b'.repeat(40),
        activationImageDigest: `sha256:${'b'.repeat(64)}`,
      }),
    )
    const buildLineage = {
      schemaVersion: 'bayn.research-capital-build-lineage.v1' as const,
      requestHash: request.requestHash,
      authoredActivation: request.activation,
      activation: {
        sourceRevision: definition.sourceRevision,
        imageRepository: request.activation.imageRepository,
        imageDigest: `sha256:${definition.imageDigest}`,
      },
    }
    const scoped = {
      ...registration,
      policies: registration.policies.map((p) =>
        p.policy === JevResearchPolicy.Candidate
          ? {
              ...p,
              authorityGenerationHash: generation.generationHash,
              capitalAuthorization: { request, buildLineage, generation },
            }
          : p,
      ),
    }
    const binding = {
      accountId: broker.accountId,
      accountReferenceHash: broker.identityHash,
      provider: broker.provider,
      environment: broker.environment,
      qualificationRunId: generation.grant.planHash,
      strategyName: generation.strategyName,
      strategyProtocolHash: generation.strategyProtocolHash,
      strategyBehaviorHash: generation.strategyBehaviorHash,
      strategyParameterHash: generation.strategyParameterHash,
      strategyParameterSchemaVersion: generation.strategyParameterSchemaVersion,
      executionPolicyHash: definition.riskPolicyHash,
      sourceRevision: generation.activationSourceRevision,
      imageRepository: generation.activationImageRepository,
      imageDigest: generation.activationImageDigest,
    }
    const captured = {
      ...forward,
      account: { ...forward.account, accountReferenceHash: broker.identityHash },
      durableExecutionBindings: [binding],
    }
    expect(Result.isSuccess(captureForwardFinancialEvidence(scoped, JevResearchPolicy.Candidate, captured, []))).toBe(
      true,
    )
    for (const changed of [
      { ...binding, sourceRevision: definition.sourceRevision, imageDigest: `sha256:${definition.imageDigest}` },
      { ...binding, sourceRevision: request.activation.sourceRevision, imageDigest: request.activation.imageDigest },
      { ...binding, qualificationRunId: testHash('foreign grant') },
      { ...binding, accountId: 'foreign-account' },
      { ...binding, imageRepository: 'registry.example.test/foreign' },
    ])
      expect(
        Result.isFailure(
          captureForwardFinancialEvidence(
            scoped,
            JevResearchPolicy.Candidate,
            { ...captured, durableExecutionBindings: [changed] },
            [],
          ),
        ),
      ).toBe(true)
  })

  test('exact-cent trades and separately armed exit fills retain financial coverage without invented rounding receipts', () => {
    const { registration, forward } = fixture(JevResearchPolicy.Candidate)
    const first = registration.calendar.sessions[0]!
    const decisions = [testHash('entry document'), testHash('independent stop')]
    const transactions = [OrderSide.Buy, OrderSide.Sell].map(
      (side, index) =>
        Result.getOrThrow(
          prepareAccounting(
            testHash({ event: index }),
            {
              schemaVersion: 'bayn.fill.v2',
              accountId: forward.account.accountId,
              fillId: `fill-${index}`,
              brokerOrderId: `order-${index}`,
              clientOrderId: `client-${index}`,
              intentId: decisions[index],
              symbol: 'AAPL',
              side,
              quantityAtoms: '1000000000',
              priceAtoms: index === 0 ? '100000000000' : '101000000000',
              feeMicros: '0',
              occurredAt: new Date(Date.parse(first.openAt) + (index + 1) * 1000).toISOString(),
            },
            index === 0
              ? { quantityAtoms: '0', costMicros: '0' }
              : { quantityAtoms: '1000000000', costMicros: '100000000' },
            7001,
          ),
        ).transaction,
    )
    const observed = {
      ...forward,
      accountTransactions: transactions,
      transactions: transactions.map((trade) => ({ ...trade, cycleId: testHash('cycle') })),
      // The entry-only forward projection cannot stand in for the independently captured fills.
      executionEvidence: [],
    }
    const execution = {
      decisions: decisions.map((decisionHash) => ({ sessionDate: first.sessionDate, decisionHash })),
      fills: transactions.map((trade) => ({ fillId: trade.brokerEventId, occurredAt: trade.occurredAt })),
    }
    const captured = Result.getOrThrow(captureFinancial(registration, JevResearchPolicy.Candidate, observed, execution))
    expect(captured.sessions[0]?.facts).toMatchObject({
      grossRealizedPnlMicros: '1000000',
      cashSettlementRoundingMicros: '0',
      completedEpisodes: 1,
      decisionIds: decisions,
      fillIds: transactions.map((trade) => trade.brokerEventId),
      unsettledFillCount: 0,
    })
    const history = Result.getOrThrow(captureCashHistory(observed))
    expect(history).not.toBeNull()
    expect(history === null ? null : cashChangesAt(history, first.closeAt)).toBe(1000000n)
    expect(
      Result.getOrThrow(
        captureFinancial(registration, JevResearchPolicy.Candidate, observed, {
          ...execution,
          fills: execution.fills.slice(0, 1),
        }),
      ).sessions[0]?.facts,
    ).toBeNull()
    const altered = {
      ...observed,
      accountTransactions: transactions.map((trade, index) =>
        index === 0 ? { ...trade, cashDeltaMicros: '-100000001' } : trade,
      ),
    }
    expect(Result.getOrThrow(captureCashHistory(altered))).toBeNull()
  })
  test('cash capture retains rounded settlement deltas once and rejects missing or conflicting source records', () => {
    const { forward } = fixture(JevResearchPolicy.Candidate)
    const { fills } = coinRoundTrip(0, forward.account.accountId)
    const settlements = cashSettlements(fills)
    const observed = { ...forward, accountTransactions: fills, accountCashSettlements: settlements }
    const captured = Result.getOrThrow(captureCashHistory(observed))
    if (captured === null) throw new Error('Expected complete cash history')
    expect(captured.changes).toHaveLength(2)
    const expected = fills.reduce(
      (sum, trade, index) =>
        sum + BigInt(trade.cashDeltaMicros) + BigInt(settlements[index]?.rounding_delta_micros ?? '0'),
      0n,
    )
    expect(cashChangesAt(captured, '2026-09-18T16:00:00.000Z')).toBe(expected)
    expect(captured.changes[1]?.amountMicros).toBe('3300000')
    const sell = fills[1]
    if (sell === undefined) throw new Error('Missing synthetic sell')
    const preparedAccrual = Result.getOrThrow(
      prepareFeeAccrual(
        {
          schemaVersion: 'bayn.broker-fee-accrual.v2',
          kind: 'CASH',
          accountId: sell.accountId,
          symbol: 'USD',
          date: '2026-09-18',
          cycleId: testHash('fee cycle'),
          accountEventId: testHash('fee account event'),
          openingAccountEventId: testHash('fee opening'),
          openingCashReportingQuantumMicros: '10000',
          observedAt: '2026-09-18T15:31:00.000Z',
          projectedCashMicros: '100000000',
          observedCashMicros: '99990000',
          cashReportingQuantumMicros: '10000',
          sourceTrades: [
            { transactionId: sell.transactionId, quantityAtoms: sell.quantityAtoms, priceAtoms: sell.priceAtoms },
          ],
        },
        7001,
      ),
    )
    const cashAccrual = {
      accrual_id: preparedAccrual.accrualId,
      data: preparedAccrual.data,
      settlement_date: '2026-09-18' as const,
      content_hash: preparedAccrual.contentHash,
      coin_quantity_atoms: preparedAccrual.coinQuantityAtoms,
      cash_debit_micros: preparedAccrual.cashDebitMicros,
      expense_micros: preparedAccrual.expenseMicros,
      matched_coin_quantity_atoms: '0',
      matched_cash_micros: '10000',
      ledger_plan_hash: Result.getOrThrow(hashLedgerPlanResult(preparedAccrual.plan)),
      tigerbeetle_cluster_id: '2001',
      tigerbeetle_ledger: 7001,
      posted: true,
    }
    const base = coinActivity('82625', sell.accountId)
    const feeData: StoredBrokerFee['data'] = {
      accountId: sell.accountId,
      activityId: 'cash-settlement',
      date: base.data.date,
      cryptoCashFee: true,
      netAmountMicros: '-9000',
    }
    const fee: StoredBrokerFee = {
      ...base,
      data: feeData,
      matched_cash_micros: '10000',
      coin_cost_basis_micros: null,
      content_hash: testHash({ schemaVersion: 'bayn.broker-fee.v1', ...feeData }),
      ledger_plan_hash: Result.getOrThrow(
        hashLedgerPlanResult(brokerFeeLedgerPlan(sell.accountId, feeData.activityId, '1000', 7001)),
      ),
    }
    const correction = Result.getOrThrow(
      prepareFeeMatchCorrection(
        {
          schemaVersion: 'bayn.fee-match-correction.v2',
          accountId: sell.accountId,
          activityId: fee.data.activityId,
          accrualId: cashAccrual.accrual_id,
          feeContentHash: fee.content_hash,
          activityCashMicros: '9000',
          accrualCashMicros: '10000',
          readEvidence: fee.read_evidence,
        },
        7001,
      ),
    )
    const correctedFee = {
      ...fee,
      cash_match_corrections: [
        {
          correction_id: correction.correctionId,
          data: correction.data,
          content_hash: correction.contentHash,
          ledger_plan_hash: Result.getOrThrow(hashLedgerPlanResult(correction.plan)),
          tigerbeetle_cluster_id: '2001',
          tigerbeetle_ledger: 7001,
          posted: true,
        },
      ],
    }
    expect(
      Result.getOrThrow(verifyBrokerFeeRecord(correctedFee, sell.accountId, { clusterId: 2001n, ledger: 7001 }))
        .cashDeltaMicros,
    ).toBe('0')
    const feeObserved = { ...observed, accountFeeAccruals: [cashAccrual], accountBrokerFees: [correctedFee] }
    const fees = Result.getOrThrow(captureCashHistory(feeObserved))
    if (fees === null) throw new Error('Expected captured fee history')
    expect(fees.changes).toHaveLength(3)
    expect(cashChangesAt(fees, '2026-09-18T15:30:03.000Z')).toBeNull()
    expect(cashChangesAt(fees, '2026-09-18T16:00:00.000Z')).toBe(expected - 10000n)
    expect(
      Result.getOrThrow(captureCashHistory({ ...feeObserved, accountBrokerFees: [correctedFee, correctedFee] })),
    ).toBeNull()
    expect(
      Result.getOrThrow(captureCashHistory({ ...feeObserved, accountFeeAccruals: [cashAccrual, cashAccrual] })),
    ).toBeNull()
    expect(
      Result.getOrThrow(
        captureCashHistory({ ...feeObserved, accountFeeAccruals: [{ ...cashAccrual, posted: false }] }),
      ),
    ).toBeNull()

    const laterFeeData: StoredBrokerFee['data'] = {
      accountId: sell.accountId,
      activityId: 'later-posted-fee',
      date: '2026-09-19',
      netAmountMicros: '-1000',
    }
    const laterFee: StoredBrokerFee = {
      ...base,
      data: laterFeeData,
      coin_cost_basis_micros: null,
      content_hash: testHash({ schemaVersion: 'bayn.broker-fee.v1', ...laterFeeData }),
      ledger_plan_hash: Result.getOrThrow(
        hashLedgerPlanResult(brokerFeeLedgerPlan(sell.accountId, laterFeeData.activityId, '-1000', 7001)),
      ),
      read_evidence: { ...base.read_evidence, observedAt: '2026-09-19T16:00:00.000Z' },
    }
    expect(Result.isSuccess(verifyBrokerFeeRecord(laterFee, sell.accountId, { clusterId: 2001n, ledger: 7001 }))).toBe(
      true,
    )
    const laterHistory = Result.getOrThrow(captureCashHistory({ ...observed, accountBrokerFees: [laterFee] }))
    if (laterHistory === null) throw new Error('Missing later fee fixture')
    expect(cashChangesAt(laterHistory, '2026-09-18T16:00:00.000Z')).toBeNull()
    expect(cashChangesAt(laterHistory, '2026-09-19T16:00:00.000Z')).toBe(expected - 1000n)
    for (const invalid of [
      { ...observed, accountCashSettlements: [] },
      { ...observed, accountCashSettlements: [...settlements, ...settlements] },
      { ...observed, accountTransactions: [...fills, ...fills] },
      { ...observed, ledgerExact: false },
      { ...observed, accountCashSettlements: settlements.map((s) => ({ ...s, posted: false })) },
      {
        ...observed,
        accountCashSettlements: settlements.map((s) => ({
          ...s,
          data: { ...s.data, transactionContentHash: testHash('wrong') },
        })),
      },
      {
        ...observed,
        accountCashSettlements: settlements.map((s) => ({
          ...s,
          data: { ...s.data, occurredAt: '2026-09-18T16:00:00.000Z' },
        })),
      },
    ])
      expect(Result.getOrThrow(captureCashHistory(invalid))).toBeNull()
  })

  test('a coin fee closes the actual inventory without leaving a phantom fractional position', () => {
    const { registration, forward } = fixture(JevResearchPolicy.Candidate)
    const first = registration.calendar.sessions[0]
    if (first === undefined) throw new Error('Missing first session')
    const { fills, accrual } = coinRoundTrip(0, forward.account.accountId, testHash('cycle'), {
      sourceDate: first.sessionDate,
    })
    const observed = {
      ...forward,
      accountTransactions: fills,
      accountCashSettlements: cashSettlements(fills),
      transactions: fills.map((fill) => ({ ...fill, cycleId: testHash('cycle') })),
      accountFeeAccruals: [accrual],
      brokerFeeAccruals: [
        {
          accrualId: accrual.accrual_id,
          accountId: forward.account.accountId,
          expenseMicros: accrual.expense_micros,
          settled: false,
        },
      ],
      executionEvidence: fills.map((fill) => ({
        cycleId: testHash('cycle'),
        decisionDocumentHash: testHash('document'),
        decisionHash: testHash('decision'),
        decisionCreatedAt: fill.occurredAt,
        intentId: fill.intentId ?? testHash('intent'),
        accountId: fill.accountId,
        symbol: fill.symbol,
        side: fill.side,
        fills: [
          {
            ...fill,
            fillId: fill.brokerEventId,
            brokerOrderId: 'order',
            clientOrderId: 'client',
            intentId: fill.intentId ?? testHash('intent'),
            sourceTimestamp: fill.occurredAt,
            observedAt: fill.occurredAt,
          },
        ],
      })),
    }
    const calendar = {
      ...registration,
      calendar: {
        ...registration.calendar,
        sessions: registration.calendar.sessions.map((session, index) =>
          index === 0
            ? {
                ...session,
                openAt: `${first.sessionDate}T15:30:00.000Z`,
                closeAt: `${first.sessionDate}T15:32:00.000Z`,
              }
            : session,
        ),
      },
    }
    const captured = Result.getOrThrow(
      captureForwardFinancialEvidence(calendar, JevResearchPolicy.Candidate, observed, []),
    )
    expect(captured.sessions[0]?.facts).toMatchObject({
      openingPositionCount: 0,
      closingPositionCount: 0,
      completedEpisodes: 1,
      unsettledFillCount: 1,
      executionCostMicros: (3_000_000n + BigInt(accrual.expense_micros)).toString(),
      cashSettlementRoundingMicros: '-1738',
    })
  })
  test('verified carried inventory retains trade facts and basis rather than requiring a flat position to measure economics', () => {
    const { registration, forward } = fixture(JevResearchPolicy.Candidate)
    const first = registration.calendar.sessions[0]
    if (first === undefined) throw new Error('Missing first session')
    const buy = coinRoundTrip(0, forward.account.accountId, testHash('cycle'), { sourceDate: first.sessionDate })
      .fills[0]
    if (buy === undefined) throw new Error('Missing synthetic buy')
    const calendar = {
      ...registration,
      calendar: {
        ...registration.calendar,
        sessions: registration.calendar.sessions.map((s, index) =>
          index === 0
            ? { ...s, openAt: `${first.sessionDate}T15:30:00.000Z`, closeAt: `${first.sessionDate}T15:32:00.000Z` }
            : s,
        ),
      },
    }
    const observed = {
      ...forward,
      accountTransactions: [buy],
      accountCashSettlements: cashSettlements([buy]),
      transactions: [{ ...buy, cycleId: testHash('cycle') }],
      brokerFees: [],
      openPositionCount: 1,
      accountPositionCounts: {
        postgres: 1,
        ledger: 1,
        exact: true,
        reconciledAt: forward.reconciliation?.reconciledAt ?? '',
      },
      executionEvidence: [
        {
          cycleId: testHash('cycle'),
          decisionDocumentHash: testHash('document'),
          decisionHash: testHash('decision'),
          decisionCreatedAt: buy.occurredAt,
          intentId: buy.intentId ?? testHash('intent'),
          accountId: buy.accountId,
          symbol: buy.symbol,
          side: buy.side,
          fills: [
            {
              ...buy,
              fillId: buy.brokerEventId,
              brokerOrderId: 'order',
              clientOrderId: 'client',
              intentId: buy.intentId ?? testHash('intent'),
              sourceTimestamp: buy.occurredAt,
              observedAt: buy.occurredAt,
            },
          ],
        },
      ],
    }
    const captured = Result.getOrThrow(
      captureForwardFinancialEvidence(calendar, JevResearchPolicy.Candidate, observed, []),
    )
    expect(captured.sessions[0]?.facts).toMatchObject({
      grossRealizedPnlMicros: '0',
      executionCostMicros: '0',
      cashSettlementRoundingMicros: '-5000',
      openingPositionCount: 0,
      closingPositionCount: 1,
      completedEpisodes: 0,
    })
    expect(captured.sessions[1]?.facts).toMatchObject({
      grossRealizedPnlMicros: '0',
      executionCostMicros: '0',
      cashSettlementRoundingMicros: '0',
      openingPositionCount: 1,
      closingPositionCount: 1,
      completedEpisodes: 0,
    })
    expect(captured.sessions[0]?.facts).not.toHaveProperty('closingUnrealizedPnlMicros')
    const second = calendar.calendar.sessions[1]
    if (second === undefined) throw new Error('Missing second session')
    const lateFee = Result.getOrThrow(
      prepareFeeAccrual(
        {
          schemaVersion: 'bayn.broker-fee-accrual.v2',
          kind: 'CASH',
          accountId: buy.accountId,
          symbol: 'USD',
          date: second.sessionDate,
          cycleId: testHash('cycle'),
          accountEventId: testHash('late account event'),
          openingAccountEventId: testHash('late opening event'),
          openingCashReportingQuantumMicros: '10000',
          observedAt: second.closeAt,
          projectedCashMicros: '100000000',
          observedCashMicros: '99990000',
          cashReportingQuantumMicros: '10000',
          sourceTrades: [
            { transactionId: buy.transactionId, quantityAtoms: buy.quantityAtoms, priceAtoms: buy.priceAtoms },
          ],
        },
        7001,
      ),
    )
    const withLateFee = Result.getOrThrow(
      captureForwardFinancialEvidence(
        calendar,
        JevResearchPolicy.Candidate,
        {
          ...observed,
          accountFeeAccruals: [
            {
              accrual_id: lateFee.accrualId,
              data: lateFee.data,
              settlement_date: second.sessionDate,
              content_hash: lateFee.contentHash,
              coin_quantity_atoms: lateFee.coinQuantityAtoms,
              cash_debit_micros: lateFee.cashDebitMicros,
              expense_micros: lateFee.expenseMicros,
              matched_coin_quantity_atoms: '0',
              matched_cash_micros: '0',
              ledger_plan_hash: Result.getOrThrow(hashLedgerPlanResult(lateFee.plan)),
              tigerbeetle_cluster_id: '2001',
              tigerbeetle_ledger: 7001,
              posted: true,
            },
          ],
          brokerFeeAccruals: [
            {
              accrualId: lateFee.accrualId,
              accountId: buy.accountId,
              expenseMicros: lateFee.expenseMicros,
              settled: false,
            },
          ],
        },
        [],
      ),
    )
    expect(withLateFee.sessions[0]?.facts?.executionCostMicros).toBe('0')
    expect(withLateFee.sessions[1]?.facts).toMatchObject({ executionCostMicros: '10000', unsettledFillCount: 1 })
    expect(
      Result.getOrThrow(
        captureForwardFinancialEvidence(
          calendar,
          JevResearchPolicy.Candidate,
          { ...observed, accountCashSettlements: [] },
          [],
        ),
      ).sessions[0]?.facts,
    ).toBeNull()
  })

  test('every policy retains all twenty sessions and a fee on a zero-trade session', () => {
    for (const policy of retainedJevResearchPolicies) {
      const { registration, forward } = fixture(policy)
      const captured = Result.getOrThrow(captureForwardFinancialEvidence(registration, policy, forward, []))
      expect(captured.policy).toBe(policy)
      expect(captured.sessions.map((session) => session.sessionDate)).toEqual(
        registration.calendar.sessions.map((session) => session.sessionDate),
      )
      expect(captured.sessions[0]?.facts).toMatchObject({
        grossRealizedPnlMicros: '0',
        executionCostMicros: '3000000',
        completedEpisodes: 0,
        filledNotionalMicros: '0',
      })
      expect(captured.sessions.slice(1).every((session) => session.facts?.executionCostMicros === '0')).toBe(true)
    }
  })

  test.each(['2026-09-18', '2026-11-30'])(
    'closed activity and fees on %s do not invalidate another registered window',
    (sourceDate) => {
      const policy = JevResearchPolicy.Candidate
      const { registration, forward } = fixture(policy)
      const { fills, accrual } = coinRoundTrip(0, forward.account.accountId, testHash('out-of-window cycle'), {
        sourceDate,
      })
      const captured = Result.getOrThrow(
        captureForwardFinancialEvidence(
          registration,
          policy,
          {
            ...forward,
            ...(sourceDate > (registration.calendar.sessions.at(-1)?.sessionDate ?? '')
              ? {
                  reconciliation: { ...forward.reconciliation!, reconciledAt: `${sourceDate}T23:59:59.000Z` },
                  accountPositionCounts: {
                    postgres: 0,
                    ledger: 0,
                    exact: true,
                    reconciledAt: `${sourceDate}T23:59:59.000Z`,
                  },
                }
              : {}),
            accountTransactions: fills,
            accountCashSettlements: cashSettlements(fills),
            transactions: fills.map((fill) => ({ ...fill, cycleId: testHash('cycle') })),
            accountFeeAccruals: [accrual],
            brokerFeeAccruals: [
              {
                accrualId: accrual.accrual_id,
                accountId: forward.account.accountId,
                expenseMicros: accrual.expense_micros,
                settled: true,
              },
            ],
            brokerFees: [
              ...(forward.brokerFees ?? []),
              {
                accountId: forward.account.accountId,
                activityId: 'historical-charge',
                date: accrual.data.date,
                netAmountMicros: '-9000000',
              },
            ],
          },
          [],
        ),
      )
      expect(captured.sessions).toHaveLength(20)
      expect(captured.sessions.every((session) => session.facts !== null)).toBe(true)
      expect(captured.sessions[0]?.facts).toMatchObject({
        grossRealizedPnlMicros: '0',
        executionCostMicros: '3000000',
        openingPositionCount: 0,
        closingPositionCount: 0,
        completedEpisodes: 0,
      })
      expect(captured.sessions.slice(1).every((session) => session.facts?.executionCostMicros === '0')).toBe(true)
    },
  )

  test('a post-window accrual attributable to a registered fill keeps financial evidence incomplete', () => {
    const { registration, forward } = fixture(JevResearchPolicy.Candidate)
    const first = registration.calendar.sessions[0]!
    const { fills, accrual } = coinRoundTrip(0, forward.account.accountId, testHash('late fee cycle'), {
      sourceDate: first.sessionDate,
      observedDate: '2026-11-30',
    })
    const captured = Result.getOrThrow(
      captureForwardFinancialEvidence(
        registration,
        JevResearchPolicy.Candidate,
        {
          ...forward,
          reconciliation: { ...forward.reconciliation!, reconciledAt: '2026-11-30T23:59:59.000Z' },
          accountPositionCounts: { postgres: 0, ledger: 0, exact: true, reconciledAt: '2026-11-30T23:59:59.000Z' },
          accountTransactions: fills,
          accountCashSettlements: cashSettlements(fills),
          transactions: fills.map((fill) => ({ ...fill, cycleId: testHash('late fee cycle') })),
          accountFeeAccruals: [accrual],
          brokerFeeAccruals: [
            {
              accrualId: accrual.accrual_id,
              accountId: forward.account.accountId,
              expenseMicros: accrual.expense_micros,
              settled: true,
            },
          ],
        },
        [],
      ),
    )
    expect(captured.sessions.every((session) => session.facts === null)).toBe(true)
  })

  test('a charge inside the evaluation window cannot disappear between registered sessions', () => {
    const { registration, forward } = fixture(JevResearchPolicy.Candidate)
    for (const date of ['2026-11-07', '2026-11-14'] as const) {
      expect(registration.calendar.sessions.some((session) => session.sessionDate === date)).toBe(false)
      const captured = Result.getOrThrow(
        captureForwardFinancialEvidence(
          registration,
          JevResearchPolicy.Candidate,
          {
            ...forward,
            brokerFees: [
              {
                accountId: forward.account.accountId,
                activityId: `unallocated-${date}`,
                date,
                netAmountMicros: '-3000000',
              },
            ],
          },
          [],
        ),
      )
      expect(captured.sessions.every((session) => session.facts === null)).toBe(true)
    }
  })

  test('a control cannot reuse another account or turn an incomplete ledger into measured money', () => {
    const policy = JevResearchPolicy.Momentum
    const { registration, forward } = fixture(policy)
    expect(
      Result.isFailure(captureForwardFinancialEvidence(registration, JevResearchPolicy.Candidate, forward, [])),
    ).toBe(true)
    for (const missing of [
      { ...forward, ledgerExact: false },
      { ...forward, accountingReceiptsExact: false },
      { ...forward, missingLedgerAccountCount: 1 },
      { ...forward, unresolvedMutationCount: 1 },
    ]) {
      const captured = Result.getOrThrow(captureForwardFinancialEvidence(registration, policy, missing, []))
      expect(captured.sessions).toHaveLength(20)
      expect(captured.sessions.every((session) => session.facts === null)).toBe(true)
    }
  })

  test('an unattributed fill in accountTransactions inside the registered window withholds session facts', () => {
    const policy = JevResearchPolicy.Candidate
    const { registration, forward } = fixture(policy)
    const first = registration.calendar.sessions[0]
    const second = registration.calendar.sessions[1]
    if (first === undefined || second === undefined) throw new Error('Missing sessions')
    const betweenAt = new Date(Date.parse(first.closeAt) + 60_000).toISOString()
    const duringAt = new Date(Date.parse(first.openAt) + 1_000).toISOString()
    for (const [label, occurredAt] of [
      ['inter-session', betweenAt],
      ['other-generation-in-session', duringAt],
    ] as const) {
      const rogueFill = Result.getOrThrow(
        prepareAccounting(
          testHash(`rogue-${label}`),
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: forward.account.accountId,
            intentId: testHash(`rogue-intent-${label}`),
            fillId: `rogue-fill-${label}`,
            brokerOrderId: `rogue-order-${label}`,
            clientOrderId: `rogue-client-${label}`,
            symbol: 'AAPL',
            side: OrderSide.Buy,
            quantityAtoms: '1000000000',
            priceAtoms: '100000000000',
            feeMicros: '0',
            occurredAt,
          },
          { quantityAtoms: '0', costMicros: '0' },
          7001,
        ),
      ).transaction
      const captured = Result.getOrThrow(
        captureForwardFinancialEvidence(
          registration,
          policy,
          {
            ...forward,
            accountTransactions: [rogueFill],
            accountCashSettlements: cashSettlements([rogueFill]),
            transactions: [],
            openPositionCount: 1,
            accountPositionCounts: {
              postgres: 1,
              ledger: 1,
              exact: true,
              reconciledAt: forward.reconciliation?.reconciledAt ?? '',
            },
          },
          [],
        ),
      )
      expect(captured.sessions.every((session) => session.facts === null)).toBe(true)
    }
  })

  test('exact nanosecond bounds exclude fills and marks +1ns after session close', () => {
    const policy = JevResearchPolicy.Candidate
    const { registration, forward } = fixture(policy)
    const first = registration.calendar.sessions[0]
    if (first === undefined) throw new Error('Missing first session')
    const definition = registration.policies.find((entry) => entry.policy === policy)
    if (definition === undefined) throw new Error('Missing candidate definition')
    const afterCloseNano = first.closeAt.replace('.000Z', '.000000001Z')
    const exactCloseNano = first.closeAt.replace('.000Z', '.000000000Z')
    const marks = retainedFinancialMarks(
      [
        {
          accountBindingHash: definition.accountBindingHash,
          at: exactCloseNano,
          availableAt: exactCloseNano,
          cashMicros: '0',
          sourceHash: testHash('exact-close-mark'),
          valuation: { inventorySourceHash: testHash('exact-inv'), positions: [] },
        },
        {
          accountBindingHash: definition.accountBindingHash,
          at: afterCloseNano,
          availableAt: afterCloseNano,
          cashMicros: '0',
          sourceHash: testHash('after-close-nano-mark'),
          valuation: { inventorySourceHash: testHash('after-inv'), positions: [] },
        },
      ],
      {
        accountBindingHash: definition.accountBindingHash,
        openAt: first.openAt,
        closeAt: first.closeAt,
        asOf: afterCloseNano,
      },
    )
    expect(marks.map((mark) => mark.at)).toEqual([exactCloseNano])

    const trade = Result.getOrThrow(
      prepareAccounting(
        testHash('nano-close-trade'),
        {
          schemaVersion: 'bayn.fill.v2',
          accountId: forward.account.accountId,
          intentId: testHash('nano-close-intent'),
          fillId: 'nano-close-fill',
          brokerOrderId: 'nano-close-order',
          clientOrderId: 'nano-close-client',
          symbol: 'AAPL',
          side: OrderSide.Buy,
          quantityAtoms: '1000000000',
          priceAtoms: '100000000000',
          feeMicros: '0',
          occurredAt: first.closeAt,
        },
        { quantityAtoms: '0', costMicros: '0' },
        7002,
      ),
    ).transaction
    const captured = Result.getOrThrow(
      captureFinancial(
        registration,
        policy,
        {
          ...forward,
          accountTransactions: [trade],
          accountCashSettlements: cashSettlements([trade]),
          transactions: [{ ...trade, cycleId: testHash('nano-close-cycle') }],
        },
        {
          decisions: [],
          fills: [{ fillId: trade.brokerEventId, occurredAt: afterCloseNano }],
        },
      ),
    )
    expect(captured.sessions[0]?.facts).toBeNull()
  })
})

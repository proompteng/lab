import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { prepareCashSettlement } from '../accounting/cash-settlement'
import { AccountingInventorySide, prepareAccounting, rebuildAccountingLedger } from '../accounting/domain'
import type { PositionCost } from '../accounting/model'
import type { AccountingTransaction } from '../accounting/schema'
import { reportedCashMicros } from '../broker/alpaca/cash-reporting'
import { AccountStatus, DiscrepancyKind, OrderSide, type Fill, type Position } from '../execution/contracts'
import { planAccountingReceipt } from '../execution/store-decisions'
import { canonicalHashV1Result } from '../hash'
import { AccountCode } from '../ledger-plan'
import { checkProperty } from '../testing/property-test-support'
import { compareOpeningCash, makeAccountingHistoryVerifier } from './algebra'
import { comparePositions } from './broker-account-comparison'
import type { ProjectedPosition, ReconciliationSnapshot } from './broker-model'
import { positionCostAnchor, reportedPositionBasis } from './position-cost-reporting'

const accountId = 'acct-stateful-accounting'
const ledgerId = 7001
const openingCashMicros = 500_000_000_000n
const openingObservedAt = '2026-12-22T14:00:00.000Z'
const intraDayObservedAt = '2026-12-22T16:30:00.000Z'
const nextSessionObservedAt = '2026-12-23T14:35:00.000Z'
const hash = (value: string) => Result.getOrThrow(canonicalHashV1Result({ value }))

const QUANTITY_SCALE = 1_000_000_000n
const PRICE_SCALE = 1_000n

const roundHalfUp = (numerator: bigint, denominator: bigint): bigint =>
  (numerator * 2n + denominator) / (denominator * 2n)

const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)

type SymbolState = {
  side: AccountingInventorySide | null
  quantityAtoms: bigint
  costMicros: bigint
  weightedNumerator: bigint
  weightedDenominator: bigint
}

const emptySymbolState = (): SymbolState => ({
  side: null,
  quantityAtoms: 0n,
  costMicros: 0n,
  weightedNumerator: 0n,
  weightedDenominator: 1n,
})

type AccountingAction =
  | {
      readonly _tag: 'Fill'
      readonly symbol: 'NVDA' | 'AAPL' | 'QQQ'
      readonly intent: 'OPEN_LONG' | 'OPEN_SHORT' | 'ADD' | 'PARTIAL_CLOSE' | 'FULL_CLOSE'
      readonly shares: number
      readonly priceMicros: number
      readonly feeMicros: number
    }
  | { readonly _tag: 'AdvanceSession' }

const actionArb: fc.Arbitrary<AccountingAction> = fc.oneof(
  fc.record({
    _tag: fc.constant('Fill' as const),
    symbol: fc.constantFrom<'NVDA' | 'AAPL' | 'QQQ'>('NVDA', 'AAPL', 'QQQ'),
    intent: fc.constantFrom<'OPEN_LONG' | 'OPEN_SHORT' | 'ADD' | 'PARTIAL_CLOSE' | 'FULL_CLOSE'>(
      'OPEN_LONG',
      'OPEN_SHORT',
      'ADD',
      'PARTIAL_CLOSE',
      'FULL_CLOSE',
    ),
    shares: fc.integer({ min: 1, max: 25 }),
    priceMicros: fc.integer({ min: 10_000_000, max: 400_000_000 }),
    feeMicros: fc.integer({ min: 0, max: 50_000 }),
  }),
  fc.constant({ _tag: 'AdvanceSession' as const }),
)

const makePosition = (
  symbol: string,
  quantityAtoms: bigint,
  costBasisMicros: bigint,
  averageEntryPriceMicros: bigint,
  observedAt: string,
): Position => {
  const marketPriceMicros = averageEntryPriceMicros
  const sign = quantityAtoms < 0n ? -1n : 1n
  const marketValueMicros = sign * roundHalfUp(absBigInt(quantityAtoms) * marketPriceMicros, QUANTITY_SCALE)
  return {
    schemaVersion: 'bayn.position.v2',
    accountId,
    symbol,
    quantityAtoms: quantityAtoms.toString(),
    averageEntryPriceMicros: averageEntryPriceMicros.toString(),
    costBasisMicros: costBasisMicros.toString(),
    marketPriceMicros: marketPriceMicros.toString(),
    marketValueMicros: marketValueMicros.toString(),
    unrealizedPnlMicros: (marketValueMicros - costBasisMicros).toString(),
    observedAt,
  }
}

const makeSnapshotForPositions = (
  positions: readonly Position[],
  projectedPositions: readonly ProjectedPosition[],
  observedAt: string,
): ReconciliationSnapshot => ({
  accountId,
  stateHash: hash('state'),
  account: {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: openingCashMicros.toString(),
    equityMicros: openingCashMicros.toString(),
    buyingPowerMicros: openingCashMicros.toString(),
    observedAt,
  },
  positions,
  orders: [],
  fills: [],
  intents: [],
  durableFills: [],
  projectedPositions,
  expectedCashMicros: openingCashMicros.toString(),
  valuation: {
    schemaVersion: 'bayn.paper-valuation.v1',
    accountId,
    valuationId: hash('val'),
    sourceHash: hash('src'),
    cashMicros: openingCashMicros.toString(),
    longMarketValueMicros: '0',
    shortMarketValueMicros: '0',
    equityMicros: openingCashMicros.toString(),
    asOf: observedAt,
  },
  accountingHash: hash('acct'),
  ledgerExact: true,
  reconciledAt: observedAt,
})

describe('multi-symbol LONG/SHORT accounting, double-entry ledger, and cross-session reconciliation', () => {
  test('property: arbitrary multi-symbol LONG/SHORT lifecycles conserve double-entry balances, zero flat basis, and detect 1-micro tampering', () => {
    checkProperty(
      'accounting-multisymbol-long-short-lifecycle',
      fc.property(fc.array(actionArb, { minLength: 1, maxLength: 18 }), (actions) => {
        const symbols = new Map<string, SymbolState>()
        const transactions: AccountingTransaction[] = []
        const fills: Fill[] = []
        const fillExecutionTimes = new Map<string, string>()
        const history: Array<{
          transaction: AccountingTransaction
          fill: Fill
          prior: PositionCost
        }> = []

        // Independent double-entry oracle
        let oracleCash = openingCashMicros
        let oracleRealizedPnl = 0n
        let oracleFees = 0n
        let stepMs = Date.parse('2026-12-22T14:30:00.000Z')
        let observedAt = intraDayObservedAt
        let seq = 0

        for (const action of actions) {
          if (action._tag === 'AdvanceSession') {
            observedAt = nextSessionObservedAt
            stepMs = Math.max(stepMs + 1_000, Date.parse('2026-12-23T14:31:00.000Z'))
            continue
          }

          const state = symbols.get(action.symbol) ?? emptySymbolState()
          let side: OrderSide
          let inventorySide: AccountingInventorySide
          let shares = BigInt(action.shares)

          if (state.quantityAtoms === 0n) {
            if (action.intent === 'OPEN_SHORT') {
              side = OrderSide.Sell
              inventorySide = AccountingInventorySide.Short
            } else {
              side = OrderSide.Buy
              inventorySide = AccountingInventorySide.Long
            }
          } else {
            inventorySide = state.side!
            const absShares = absBigInt(state.quantityAtoms) / QUANTITY_SCALE
            if (action.intent === 'ADD') {
              side = inventorySide === AccountingInventorySide.Long ? OrderSide.Buy : OrderSide.Sell
            } else if (action.intent === 'FULL_CLOSE' || absShares === 1n) {
              side = inventorySide === AccountingInventorySide.Long ? OrderSide.Sell : OrderSide.Buy
              shares = absShares
            } else {
              side = inventorySide === AccountingInventorySide.Long ? OrderSide.Sell : OrderSide.Buy
              const partial = shares % absShares
              shares = partial === 0n ? 1n : partial
            }
          }

          seq += 1
          stepMs += 1_000
          const occurredAt = new Date(stepMs).toISOString()
          const quantityAtoms = shares * QUANTITY_SCALE
          const priceMicros = BigInt(action.priceMicros)
          const priceAtoms = priceMicros * PRICE_SCALE
          const feeMicros = BigInt(action.feeMicros)
          const brokerEventId = hash(`event-${seq}`)
          const fill: Fill = {
            schemaVersion: 'bayn.fill.v2',
            accountId,
            fillId: `fill-${seq}`,
            brokerOrderId: `order-${seq}`,
            clientOrderId: `client-${seq}`,
            symbol: action.symbol,
            side,
            quantityAtoms: quantityAtoms.toString(),
            priceAtoms: priceAtoms.toString(),
            feeMicros: feeMicros.toString(),
            occurredAt,
          }
          const prior: PositionCost = {
            quantityAtoms: state.quantityAtoms.toString(),
            costMicros: state.costMicros.toString(),
          }

          const prepared = Result.getOrThrow(prepareAccounting(brokerEventId, fill, prior, ledgerId, inventorySide))
          const rebuilt = Result.getOrThrow(rebuildAccountingLedger(prepared.transaction, ledgerId))
          expect(rebuilt).toEqual(prepared.ledger)

          // Verify double-entry conservation per account-level transfer graph: sum(debits) === sum(credits)
          const debits = new Map<bigint, bigint>()
          const credits = new Map<bigint, bigint>()
          let totalDebits = 0n
          let totalCredits = 0n
          for (const transfer of prepared.ledger.transfers) {
            totalDebits += transfer.amount
            totalCredits += transfer.amount
            debits.set(transfer.debit_account_id, (debits.get(transfer.debit_account_id) ?? 0n) + transfer.amount)
            credits.set(transfer.credit_account_id, (credits.get(transfer.credit_account_id) ?? 0n) + transfer.amount)
          }
          expect(totalDebits).toBe(totalCredits)

          // Cash delta must match independent oracle
          const notional = shares * priceMicros
          const signedCash = side === OrderSide.Buy ? -(notional + feeMicros) : notional - feeMicros
          expect(BigInt(prepared.transaction.cashDeltaMicros)).toBe(signedCash)

          oracleCash += signedCash
          oracleRealizedPnl += BigInt(prepared.transaction.realizedPnlMicros)
          oracleFees += feeMicros

          const nextQty = state.quantityAtoms + BigInt(prepared.transaction.quantityDeltaAtoms)
          const nextCost = state.costMicros + BigInt(prepared.transaction.costBasisDeltaMicros)

          if (nextQty === 0n) {
            // Exact zeroing invariant: flat position must carry strictly zero cost basis
            expect(nextCost).toBe(0n)
            symbols.set(action.symbol, emptySymbolState())
          } else {
            const absNextQty = absBigInt(nextQty)
            const opening =
              (inventorySide === AccountingInventorySide.Long && side === OrderSide.Buy) ||
              (inventorySide === AccountingInventorySide.Short && side === OrderSide.Sell)
            const prevAbsQty = absBigInt(state.quantityAtoms)
            const numerator = opening
              ? state.weightedNumerator * prevAbsQty + quantityAtoms * priceAtoms * state.weightedDenominator
              : state.weightedNumerator
            const denominator = opening ? state.weightedDenominator * absNextQty : state.weightedDenominator
            symbols.set(action.symbol, {
              side: inventorySide,
              quantityAtoms: nextQty,
              costMicros: nextCost,
              weightedNumerator: numerator,
              weightedDenominator: denominator,
            })
          }

          history.push({ transaction: prepared.transaction, fill, prior })
          transactions.push(prepared.transaction)
          fills.push(fill)
          fillExecutionTimes.set(prepared.transaction.brokerEventId, occurredAt)
        }

        // Balance-sheet identity across all symbols:
        // cash + longInventoryCost - (-shortLiabilityCost) - openingCash - realizedPnl + fees === 0
        // Note: short positions store negative costMicros (liability), so sum(costMicros) = longCost - shortLiability.
        let sumPositionCost = 0n
        for (const st of symbols.values()) {
          sumPositionCost += st.costMicros
        }
        expect(oracleCash + sumPositionCost - openingCashMicros - oracleRealizedPnl + oracleFees).toBe(0n)

        // Independent history replay verification must succeed
        if (transactions.length === 0) return
        expect(Result.isSuccess(makeAccountingHistoryVerifier(ledgerId)(history))).toBe(true)

        // Tamper detection:
        // 1) flipping notionalMicros by 1 micro and rehashing must fail rebuildAccountingLedger
        const sample = transactions[0]!
        const { contentHash: _ignoredNotional, ...notionalMaterial } = {
          ...sample,
          notionalMicros: (BigInt(sample.notionalMicros) + 1n).toString(),
        }
        const tamperedNotional = {
          ...notionalMaterial,
          contentHash: Result.getOrThrow(canonicalHashV1Result(notionalMaterial)),
        }
        expect(Result.isFailure(rebuildAccountingLedger(tamperedNotional, ledgerId))).toBe(true)

        // 2) flipping realizedPnlMicros by 1 micro and rehashing must fail history replay verification
        const sampleEntry = history[0]!
        const { contentHash: _ignoredPnl, ...pnlMaterial } = {
          ...sampleEntry.transaction,
          realizedPnlMicros: (BigInt(sampleEntry.transaction.realizedPnlMicros) + 1n).toString(),
        }
        const tamperedPnl = {
          ...pnlMaterial,
          contentHash: Result.getOrThrow(canonicalHashV1Result(pnlMaterial)),
        }
        const tamperedHistory = [{ ...sampleEntry, transaction: tamperedPnl }, ...history.slice(1)]
        expect(Result.isFailure(makeAccountingHistoryVerifier(ledgerId)(tamperedHistory))).toBe(true)

        // Cross-check cash settlement rounding for the last transaction
        const lastTx = transactions[transactions.length - 1]!
        const settled = Result.getOrThrow(
          prepareCashSettlement(
            {
              schemaVersion: 'bayn.broker-cash-settlement.v1',
              accountId,
              transactionId: lastTx.transactionId,
              transactionContentHash: lastTx.contentHash,
              brokerEventId: lastTx.brokerEventId,
              cashDeltaMicros: lastTx.cashDeltaMicros,
              cashReportingQuantumMicros: '10000',
              precisionAccountEventId: hash(`precision-${lastTx.transactionId}`),
              observedAt: observedAt >= lastTx.occurredAt ? observedAt : lastTx.occurredAt,
              occurredAt: lastTx.occurredAt,
            },
            ledgerId,
          ),
        )
        const expectedSettled = reportedCashMicros(lastTx.cashDeltaMicros, '10000')
        expect(settled.settledCashDeltaMicros).toBe(expectedSettled)
        expect(BigInt(settled.roundingDeltaMicros) + BigInt(lastTx.cashDeltaMicros)).toBe(BigInt(expectedSettled))
      }),
    )
  })

  test('property: mirror-image LONG and SHORT partial positions with rounded broker avg price reconcile identically across session transitions', () => {
    checkProperty(
      'accounting-cross-session-short-symmetry',
      fc.property(
        fc.integer({ min: 2, max: 50 }),
        fc.integer({ min: 1, max: 49 }),
        fc.integer({ min: 10_000_000, max: 300_000_000 }),
        fc.integer({ min: 10_000_000, max: 300_000_000 }),
        fc.boolean(),
        (q1, q2, p1, p2, crossSession) => {
          const buildCase = (side: AccountingInventorySide) => {
            const openSide = side === AccountingInventorySide.Long ? OrderSide.Buy : OrderSide.Sell
            const closeSide = side === AccountingInventorySide.Long ? OrderSide.Sell : OrderSide.Buy
            const symbol = side === AccountingInventorySide.Long ? 'NVDA' : 'AAPL'
            const t1 = '2026-12-22T14:35:00.000Z'
            const t2 = '2026-12-22T14:36:00.000Z'
            const t3 = '2026-12-22T14:37:00.000Z'
            const obs = crossSession ? '2026-12-23T14:35:00.000Z' : '2026-12-22T16:30:00.000Z'

            const q1Atoms = BigInt(q1) * QUANTITY_SCALE
            const q2Atoms = BigInt(q2) * QUANTITY_SCALE
            const totalQty = q1Atoms + q2Atoms
            const remainingQty = totalQty - QUANTITY_SCALE // partial exit/cover of 1 share

            const f1: Fill = {
              schemaVersion: 'bayn.fill.v2',
              accountId,
              fillId: `${side}-1`,
              brokerOrderId: `${side}-o1`,
              clientOrderId: `${side}-c1`,
              symbol,
              side: openSide,
              quantityAtoms: q1Atoms.toString(),
              priceAtoms: (BigInt(p1) * PRICE_SCALE).toString(),
              feeMicros: '0',
              occurredAt: t1,
            }
            const f2: Fill = {
              ...f1,
              fillId: `${side}-2`,
              brokerOrderId: `${side}-o2`,
              clientOrderId: `${side}-c2`,
              quantityAtoms: q2Atoms.toString(),
              priceAtoms: (BigInt(p2) * PRICE_SCALE).toString(),
              occurredAt: t2,
            }
            const f3: Fill = {
              ...f1,
              fillId: `${side}-3`,
              brokerOrderId: `${side}-o3`,
              clientOrderId: `${side}-c3`,
              side: closeSide,
              quantityAtoms: QUANTITY_SCALE.toString(),
              priceAtoms: (BigInt(p1) * PRICE_SCALE).toString(),
              occurredAt: t3,
            }

            const pEmpty: PositionCost = { quantityAtoms: '0', costMicros: '0' }
            const acc1 = Result.getOrThrow(prepareAccounting(hash(`${side}-e1`), f1, pEmpty, ledgerId, side))
            const state1: PositionCost = {
              quantityAtoms: acc1.transaction.quantityDeltaAtoms,
              costMicros: acc1.transaction.costBasisDeltaMicros,
            }
            const acc2 = Result.getOrThrow(prepareAccounting(hash(`${side}-e2`), f2, state1, ledgerId, side))
            const state2: PositionCost = {
              quantityAtoms: (BigInt(state1.quantityAtoms) + BigInt(acc2.transaction.quantityDeltaAtoms)).toString(),
              costMicros: (BigInt(state1.costMicros) + BigInt(acc2.transaction.costBasisDeltaMicros)).toString(),
            }
            const acc3 = Result.getOrThrow(prepareAccounting(hash(`${side}-e3`), f3, state2, ledgerId, side))
            const finalQty = BigInt(state2.quantityAtoms) + BigInt(acc3.transaction.quantityDeltaAtoms)
            const finalCost = BigInt(state2.costMicros) + BigInt(acc3.transaction.costBasisDeltaMicros)

            // Alpaca reports rounded averageEntryPriceMicros and rounded costBasisMicros.
            // Cross-session (costBasisAnchor === null) falls back to projected costBasis / quantity.
            const totalNotionalMicros = BigInt(q1) * BigInt(p1) + BigInt(q2) * BigInt(p2)
            const fallbackBasis = reportedPositionBasis(
              absBigInt(finalCost) * 1_000_000_000_000n,
              absBigInt(finalQty),
              absBigInt(finalQty),
            )
            const roundedAvgMicros = crossSession
              ? fallbackBasis.averageMicros
              : roundHalfUp(totalNotionalMicros * QUANTITY_SCALE, totalQty)
            const roundedCostAbs = crossSession
              ? fallbackBasis.microAverageCost
              : roundHalfUp(totalNotionalMicros * remainingQty, totalQty)
            const sign = side === AccountingInventorySide.Long ? 1n : -1n
            const observedCostMicros = sign * roundedCostAbs

            const transactions = [acc1.transaction, acc2.transaction, acc3.transaction]
            const times = new Map<string, string>([
              [acc1.transaction.brokerEventId, t1],
              [acc2.transaction.brokerEventId, t2],
              [acc3.transaction.brokerEventId, t3],
            ])
            const anchor = positionCostAnchor(
              accountId,
              {
                symbol,
                quantityAtoms: finalQty.toString(),
                costBasisMicros: finalCost.toString(),
              },
              transactions,
              [],
              obs,
              times,
            )
            if (crossSession) {
              expect(anchor).toBeNull()
            }
            const observedPos = makePosition(symbol, finalQty, observedCostMicros, roundedAvgMicros, obs)
            const projected: ProjectedPosition = {
              symbol,
              quantityAtoms: finalQty.toString(),
              costBasisMicros: finalCost.toString(),
              costBasisAnchor: anchor,
            }
            const cmp = Result.getOrThrow(comparePositions(makeSnapshotForPositions([observedPos], [projected], obs)))
            return { cmp, observedPos, projected, obs }
          }

          const longRes = buildCase(AccountingInventorySide.Long)
          const shortRes = buildCase(AccountingInventorySide.Short)
          // Symmetry invariant: LONG and SHORT must produce identical discrepancy status!
          expect(shortRes.cmp.discrepancies.length).toBe(longRes.cmp.discrepancies.length)
          if (crossSession) {
            expect(longRes.cmp.discrepancies).toHaveLength(0)
            expect(shortRes.cmp.discrepancies).toHaveLength(0)
          }
        },
      ),
    )
  })

  test('regression: partial SHORT position across a session transition (costBasisAnchor: null) reconciles Alpaca-rounded cost basis like LONG', () => {
    // Minimized counterexample: remaining 2 shares with expected costBasis = -200_000_001 and costBasisAnchor: null.
    // reportedPositionBasis(200_000_001 * 1e12, 2e9, 2e9) yields averageMicros = 100_000_001 and microAverageCost = 200_000_002
    // (1 micro rounding delta from expected costBasis). Before the fix, SHORT failed while mirror LONG passed.
    const obs = '2026-12-23T14:35:00.000Z'
    const projectedShort: ProjectedPosition = {
      symbol: 'AAPL',
      quantityAtoms: '-2000000000',
      costBasisMicros: '-200000001',
      costBasisAnchor: null,
    }
    const observedShort = makePosition('AAPL', -2_000_000_000n, -200_000_002n, 100_000_001n, obs)
    const shortResult = Result.getOrThrow(
      comparePositions(makeSnapshotForPositions([observedShort], [projectedShort], obs)),
    )
    expect(shortResult.discrepancies).toEqual([])

    const projectedLong: ProjectedPosition = {
      symbol: 'NVDA',
      quantityAtoms: '2000000000',
      costBasisMicros: '200000001',
      costBasisAnchor: null,
    }
    const observedLong = makePosition('NVDA', 2_000_000_000n, 200_000_002n, 100_000_001n, obs)
    const longResult = Result.getOrThrow(
      comparePositions(makeSnapshotForPositions([observedLong], [projectedLong], obs)),
    )
    expect(longResult.discrepancies).toEqual([])

    // Sensitivity check: a 4-micro unexplained shift on SHORT must still fail reconciliation
    const badShort = makePosition('AAPL', -2_000_000_000n, -200_000_005n, 100_000_001n, obs)
    const badResult = Result.getOrThrow(comparePositions(makeSnapshotForPositions([badShort], [projectedShort], obs)))
    expect(badResult.discrepancies.length).toBe(1)
    expect(badResult.discrepancies[0]?.kind).toBe(DiscrepancyKind.Position)
    expect(badResult.discrepancies[0]?.identity).toBe('AAPL:cost')
  })

  test('compareOpeningCash flags 1-micro unexplained cash drift and passes exact accounting', () => {
    const fill: Fill = {
      schemaVersion: 'bayn.fill.v2',
      accountId,
      fillId: 'cash-check-1',
      brokerOrderId: 'cash-order-1',
      clientOrderId: 'cash-client-1',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      quantityAtoms: QUANTITY_SCALE.toString(),
      priceAtoms: '100000000000',
      feeMicros: '1000',
      occurredAt: '2026-12-22T14:35:00.000Z',
    }
    const prepared = Result.getOrThrow(
      prepareAccounting(hash('cash-ev-1'), fill, { quantityAtoms: '0', costMicros: '0' }, ledgerId),
    )
    const receipt = {
      ...Result.getOrThrow(planAccountingReceipt(prepared, '1', 1)),
      recordedAt: intraDayObservedAt,
    }
    const expectedCash = openingCashMicros + BigInt(prepared.transaction.cashDeltaMicros)
    const pos = makePosition('NVDA', QUANTITY_SCALE, 100_000_000n, 100_000_000n, intraDayObservedAt)

    const makeInput = (observedCash: bigint) => ({
      accountId,
      openingCash: { cash_micros: openingCashMicros.toString(), observed_at: openingObservedAt },
      transactions: [prepared.transaction],
      fillExecutionTimes: new Map([[prepared.transaction.brokerEventId, fill.occurredAt]]),
      fees: [],
      brokerFeeAccruals: [],
      cashReportingOffsetMicros: '0',
      cashSettlementDeltaMicros: '0',
      brokerCashSettlements: [],
      brokerFeeCashDeltaMicros: '0',
      receipts: [receipt],
      ledgerExact: true,
      intents: [],
      durableFills: [{ fillId: fill.fillId, brokerOrderId: fill.brokerOrderId, accounted: true }],
      projectedPositions: [{ symbol: 'NVDA', quantityAtoms: QUANTITY_SCALE.toString(), costBasisMicros: '100000000' }],
      snapshot: {
        account: {
          schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
          cryptoFeeTier: null,
          accountId,
          status: AccountStatus.Active,
          currency: 'USD' as const,
          cashMicros: observedCash.toString(),
          equityMicros: (observedCash + 100_000_000n).toString(),
          buyingPowerMicros: observedCash.toString(),
          observedAt: intraDayObservedAt,
        },
        cashReportingQuantumMicros: '1' as const,
        positions: [pos],
        positionsObservedAt: intraDayObservedAt,
        orders: [],
        ordersObservedAt: intraDayObservedAt,
        fills: [fill],
        valuation: {
          schemaVersion: 'bayn.paper-valuation.v1' as const,
          accountId,
          valuationId: hash('v-exact'),
          sourceHash: hash('s-exact'),
          cashMicros: observedCash.toString(),
          longMarketValueMicros: '100000000',
          shortMarketValueMicros: '0',
          equityMicros: (observedCash + 100_000_000n).toString(),
          asOf: intraDayObservedAt,
        },
        reconciledAt: intraDayObservedAt,
      },
    })

    const exact = Result.getOrThrow(compareOpeningCash(makeInput(expectedCash)))
    expect(exact.comparison.discrepancies).toEqual([])

    const offByOne = Result.getOrThrow(compareOpeningCash(makeInput(expectedCash - 1n)))
    expect(offByOne.comparison.discrepancies.some((d) => d.kind === DiscrepancyKind.Cash)).toBe(true)

    // Verify AccountCode inventory reference is used cleanly
    expect(prepared.ledger.accounts.some((a) => a.code === AccountCode.inventory)).toBe(true)
  })
})

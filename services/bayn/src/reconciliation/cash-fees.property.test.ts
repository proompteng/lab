import { expect, test } from 'bun:test'
import { Cause, Effect, Result } from 'effect'
import fc from 'fast-check'

import { pendingPostedCashFeeCount } from '../accounting/broker-fees'
import { prepareCashSettlement } from '../accounting/cash-settlement'
import { prepareAccounting } from '../accounting/domain'
import { normalizeFeeActivitiesResult } from '../broker/alpaca/normalizers'
import { requireSettledCashFees } from '../broker/alpaca/observed-snapshot'
import { planAccountingReceipt } from '../db/execution-store/decisions'
import { AccountStatus, DiscrepancyKind, OrderSide, ReconciliationStatus, type Fill } from '../execution/contracts'
import { sha256 } from '../hash'
import { quantityScale } from '../quantity'
import { decideContainment } from '../simulation-reconciliation/broker-containment'
import { checkProperty } from '../testing/property-test-support'
import { compareOpeningCash, decideReconciliation } from './algebra'

const accountId = 'paper-fees'
const observedAt = '2026-12-12T07:53:32.841Z'
const cent = 10_000n
const fee = fc.oneof(fc.constantFrom(0n, 1n, cent - 1n, cent, cent + 1n), fc.bigInt({ min: 0n, max: 100_000_000n }))
const cohort = fc.array(
  fc.record({
    debit: fee,
    date: fc.constantFrom(...(['2026-12-09', '2026-12-10', '2026-12-11'] as const)),
    settled: fc.boolean(),
    order: fc.integer(),
  }),
  { maxLength: 12 },
)

// Close a single order in parts. Compute cash independently, rounding each execution (not the order) to cents.
const roundTrip = (parts: readonly { shares: number; price: bigint }[]) => {
  const total = parts.reduce((sum, part) => sum + part.shares, 0)
  const executions = [{ shares: total, price: 100_000_000n }, ...parts]
  let quantity = 0n
  let cost = 0n
  let proceeds = 0n
  const fills: Fill[] = []
  const prepared = executions.map(({ shares, price }, index) => {
    const side = index === 0 ? OrderSide.Buy : OrderSide.Sell
    const fill: Fill = {
      schemaVersion: 'bayn.fill.v2',
      accountId,
      fillId: String(index),
      brokerOrderId: side,
      clientOrderId: side,
      symbol: 'AAPL',
      side,
      quantityAtoms: String(BigInt(shares) * quantityScale),
      priceAtoms: String(price * 1000n),
      feeMicros: '0',
      occurredAt: new Date(Date.parse('2026-12-09T15:00:00Z') + index * 1000).toISOString(),
    }
    fills.push(fill)
    const result = Result.getOrThrow(
      prepareAccounting(sha256(fill.fillId), fill, { quantityAtoms: String(quantity), costMicros: String(cost) }, 1),
    )
    quantity += BigInt(result.transaction.quantityDeltaAtoms)
    cost += BigInt(result.transaction.costBasisDeltaMicros)
    const rounded = ((BigInt(shares) * price + cent / 2n) / cent) * cent
    proceeds += index === 0 ? -rounded : rounded
    return result
  })
  expect([quantity, cost]).toEqual([0n, 0n])
  const transactions = prepared.map((p) => p.transaction)
  const settlements = transactions.map((t) =>
    Result.getOrThrow(
      prepareCashSettlement(
        {
          schemaVersion: 'bayn.broker-cash-settlement.v1',
          accountId,
          transactionId: t.transactionId,
          transactionContentHash: t.contentHash,
          brokerEventId: t.brokerEventId,
          cashDeltaMicros: t.cashDeltaMicros,
          cashReportingQuantumMicros: '10000',
          precisionAccountEventId: sha256('account'),
          observedAt,
          occurredAt: t.occurredAt,
        },
        1,
      ),
    ),
  )
  return {
    proceeds,
    fills,
    transactions,
    receipts: prepared.map((p) => ({ ...Result.getOrThrow(planAccountingReceipt(p, '1', 1)), recordedAt: observedAt })),
    brokerCashSettlements: settlements.map((s) => s.data),
    cashSettlementDeltaMicros: String(settlements.reduce((sum, s) => sum + BigInt(s.roundingDeltaMicros), 0n)),
  }
}

test('property: only the exact posted regulatory cohort can defer cash reconciliation across partial fills', () => {
  checkProperty(
    'posted-regulatory-cash',
    fc.property(
      fc.bigInt({ min: 100_000_000_000n, max: 10n ** 19n }),
      fc.array(
        fc.record({
          shares: fc.integer({ min: 1, max: 50 }),
          price: fc.bigInt({ min: 90_000_000n, max: 110_000_000n }),
        }),
        { minLength: 2, maxLength: 6 },
      ),
      cohort,
      fc.bigInt({ min: 1n, max: 1_000_000_000n }),
      (opening, parts, rows, drift) => {
        const { proceeds, fills, ...accounting } = roundTrip(parts)
        const activities = rows.map(({ date, debit }, i) => ({
          activity_type: 'FEE' as const,
          id: date + '::' + i,
          date,
          net_amount:
            (debit === 0n ? '' : '-') + String(debit / 1_000_000n) + '.' + String(debit % 1_000_000n).padStart(6, '0'),
        }))
        const fees = Result.getOrThrow(normalizeFeeActivitiesResult(activities, accountId))
        const pending = rows.flatMap(({ settled, debit }, i) =>
          !settled && debit > 0n ? [{ activityId: activities[i]!.id, confirmed: true }] : [],
        )
        const unsettled = rows.reduce((sum, r) => (r.settled ? sum : sum + r.debit), 0n)
        const feeDelta = fees.reduce((sum, f) => sum + BigInt(f.netAmountMicros), 0n)
        const settled = opening + proceeds - rows.reduce((sum, r) => sum + r.debit, 0n)
        const shuffled = rows
          .map((row, i) => ({ ...row, fee: fees[i]! }))
          .sort((a, b) => a.order - b.order)
          .map((r) => r.fee)
        const compare = (cash: bigint) => {
          const cashMicros = String(cash)
          return Result.getOrThrow(
            compareOpeningCash({
              ...accounting,
              accountId,
              openingCash: { cash_micros: String(opening), observed_at: '2026-12-09T14:30:00.000Z' },
              fillExecutionTimes: new Map(),
              fees: shuffled,
              brokerFeeAccruals: [],
              brokerFeeCashDeltaMicros: String(feeDelta),
              cashReportingOffsetMicros: '0',
              ledgerExact: true,
              intents: [],
              projectedPositions: [],
              durableFills: fills.map(({ fillId, brokerOrderId }) => ({ fillId, brokerOrderId, accounted: true })),
              snapshot: {
                cashReportingQuantumMicros: '1',
                account: {
                  schemaVersion: 'bayn.paper-account-snapshot.v2',
                  accountId,
                  status: AccountStatus.Active,
                  currency: 'USD',
                  cryptoFeeTier: null,
                  cashMicros,
                  equityMicros: cashMicros,
                  buyingPowerMicros: cashMicros,
                  observedAt,
                },
                positions: [],
                positionsObservedAt: observedAt,
                orders: [],
                ordersObservedAt: observedAt,
                fills: fills.toReversed(),
                valuation: {
                  schemaVersion: 'bayn.paper-valuation.v1',
                  accountId,
                  valuationId: sha256('valuation'),
                  sourceHash: sha256('source'),
                  cashMicros,
                  longMarketValueMicros: '0',
                  shortMarketValueMicros: '0',
                  equityMicros: cashMicros,
                  asOf: observedAt,
                },
                reconciledAt: observedAt,
              },
            }),
          ).comparison
        }
        const decide = (comparison: ReturnType<typeof compare>) =>
          Result.getOrThrow(decideReconciliation({ accountId, comparison, previous: [], reconciledAt: observedAt }))
        const exact = compare(settled)
        expect(decide(exact)).toMatchObject({ status: ReconciliationStatus.Exact, discrepancies: [] })
        const before = compare(settled + unsettled)
        const delta = before.metrics.cashDifferenceMicros
        expect(delta).toBe(String(unsettled))
        const count = pendingPostedCashFeeCount(shuffled, pending.toReversed(), delta)
        expect(count).toBe(pending.length)
        expect(pendingPostedCashFeeCount(fees, pending, delta)).toBe(count)
        if (count > 0) {
          expect(before.discrepancies.map((d) => d.kind)).toEqual([DiscrepancyKind.Cash])
          // Settlement lag must block trading without recording a false EXACT or a discrepancy kill.
          const waiting = Effect.runSync(Effect.flip(requireSettledCashFees({ pendingCashFeeCount: count })))
          expect(waiting).toMatchObject({
            observationFailure: 'CASH_FEES_PENDING',
            retryable: true,
          })
          expect(decideContainment(Cause.fail(waiting))).toEqual({ _tag: 'PreserveAuthority' })
          expect(pendingPostedCashFeeCount(fees, [...pending, pending[0]!], delta)).toBe(0)
          expect(pendingPostedCashFeeCount([...fees, fees[0]!], pending, delta)).toBe(0)
          expect(
            pendingPostedCashFeeCount(fees, [{ ...pending[0]!, confirmed: false }, ...pending.slice(1)], delta),
          ).toBe(0)
        }
        for (const diff of [1n, -1n, cent, -cent, drift, -drift]) {
          // Exact settlement (zero difference) is not a mismatch.
          const difference = unsettled + diff === 0n ? diff : unsettled + diff
          const changed = compare(settled + difference)
          expect(changed.metrics.cashDifferenceMicros).toBe(String(difference))
          expect(pendingPostedCashFeeCount(shuffled, pending, changed.metrics.cashDifferenceMicros)).toBe(0)
          expect(decide(changed)).toMatchObject({
            status: ReconciliationStatus.Discrepancy,
            discrepancies: [
              { kind: DiscrepancyKind.Cash, expected: String(settled), observed: String(settled + difference) },
            ],
          })
        }
      },
    ),
  )
}, 150_000)

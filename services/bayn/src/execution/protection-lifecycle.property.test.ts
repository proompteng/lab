import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import fc from 'fast-check'

import {
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  TimeInForce,
  type Order,
} from '../broker/alpaca/model'
import type { ObservedBrokerState } from '../broker/alpaca/observed-snapshot'
import {
  hasWorkingBracketCoverage,
  verifyProtectionGroup,
  verifyRatchetedProtectionGroup,
  type ExpectedProtectionGroup,
  type RatchetedStopLineageStep,
} from '../broker/alpaca/protection-group'
import { buildAtomicStopReplaceRequest, verifyReplacedStopLineage } from '../broker/alpaca/replace-order'
import { AccountStatus as ContractAccountStatus, ReconciliationStatus } from './contracts'
import { makeBrokerStateCache } from './broker-state-cache'
import { checkAsyncProperty, checkProperty } from '../testing/property-test-support'
import { canonicalHashV1Result } from '../hash'

const at = '2026-12-23T15:00:00.000Z'
const entryDecisionHash = 'a'.repeat(64)
const QUANTITY_SCALE = 1_000_000_000n
const hash = (value: string) => Result.getOrThrow(canonicalHashV1Result({ value }))

const makeOrder = (patch: Partial<Order>): Order => ({
  accountId: 'acct-prot',
  brokerOrderId: '10000000-0000-4000-8000-000000000001',
  clientOrderId: 'entry-client-1',
  createdAt: at,
  updatedAt: at,
  submittedAt: at,
  assetId: 'asset-nvda',
  symbol: 'NVDA',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: (10n * QUANTITY_SCALE).toString(),
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Bracket,
  orderType: OrderType.Limit,
  side: OrderSide.Buy,
  timeInForce: TimeInForce.Day,
  limitPriceMicros: '100000000',
  status: OrderStatus.New,
  extendedHours: false,
  observedAt: at,
  ...patch,
})

const buildBracket = (
  short: boolean,
  shares: number,
  profitFilledShares: number,
  stopFilledShares: number,
  stopRemainingOverride?: number,
  profitRemainingOverride?: number,
) => {
  const original = BigInt(shares) * QUANTITY_SCALE
  const profitFilled = BigInt(profitFilledShares) * QUANTITY_SCALE
  const stopFilled = BigInt(stopFilledShares) * QUANTITY_SCALE
  const entrySide = short ? OrderSide.Sell : OrderSide.Buy
  const exitSide = short ? OrderSide.Buy : OrderSide.Sell
  const levels = short
    ? {
        stopPriceMicros: '105000000',
        stopLimitPriceMicros: '105500000',
        profitLimitPriceMicros: '95000000',
      }
    : {
        stopPriceMicros: '95000000',
        stopLimitPriceMicros: '94500000',
        profitLimitPriceMicros: '105000000',
      }
  const parentId = '10000000-0000-4000-8000-000000000001'
  const profitId = '10000000-0000-4000-8000-000000000002'
  const stopId = '10000000-0000-4000-8000-000000000003'
  const profitQty =
    profitRemainingOverride === undefined ? original : profitFilled + BigInt(profitRemainingOverride) * QUANTITY_SCALE
  const stopQty =
    stopRemainingOverride === undefined ? original : stopFilled + BigInt(stopRemainingOverride) * QUANTITY_SCALE
  const profit: Order = makeOrder({
    brokerOrderId: profitId,
    parentBrokerOrderId: parentId,
    clientOrderId: 'profit-client-1',
    orderClass: OrderClass.Simple,
    orderType: OrderType.Limit,
    side: exitSide,
    quantityAtoms: profitQty.toString(),
    filledQuantityAtoms: profitFilled.toString(),
    limitPriceMicros: levels.profitLimitPriceMicros,
    status:
      profitFilled === profitQty
        ? OrderStatus.Filled
        : profitFilled > 0n
          ? OrderStatus.PartiallyFilled
          : OrderStatus.New,
  })
  const stop: Order = makeOrder({
    brokerOrderId: stopId,
    parentBrokerOrderId: parentId,
    clientOrderId: 'stop-client-1',
    orderClass: OrderClass.Simple,
    orderType: OrderType.StopLimit,
    side: exitSide,
    quantityAtoms: stopQty.toString(),
    filledQuantityAtoms: stopFilled.toString(),
    stopPriceMicros: levels.stopPriceMicros,
    limitPriceMicros: levels.stopLimitPriceMicros,
    status:
      stopFilled === stopQty ? OrderStatus.Filled : stopFilled > 0n ? OrderStatus.PartiallyFilled : OrderStatus.Held,
  })
  const parent: Order = makeOrder({
    brokerOrderId: parentId,
    clientOrderId: 'entry-client-1',
    orderClass: OrderClass.Bracket,
    orderType: OrderType.Limit,
    side: entrySide,
    quantityAtoms: original.toString(),
    filledQuantityAtoms: original.toString(),
    status: OrderStatus.Filled,
    legs: [profit, stop],
  })
  const expected: ExpectedProtectionGroup = {
    symbol: 'NVDA',
    quantityAtoms: original.toString(),
    protection: short ? { _tag: 'EquityShortBracket', ...levels } : { _tag: 'Bracket', ...levels },
  }
  return { parent, profit, stop, expected, levels, original, profitFilled, stopFilled, profitQty, stopQty }
}

describe('protection group, partial/over-fill races, stop ratchet lineage, and broker state cache', () => {
  test('property: verifyProtectionGroup fails closed on any over-fill, leg over-fill, or insufficient remaining coverage', () => {
    checkProperty(
      'protection-group-fill-coverage-invariants',
      fc.property(
        fc.boolean(),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 25 }),
        fc.integer({ min: 0, max: 25 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 0, max: 20 }),
        (short, shares, profitFilled, stopFilled, profitRem, stopRem) => {
          const built = buildBracket(short, shares, profitFilled, stopFilled, stopRem, profitRem)
          const res = verifyProtectionGroup(built.parent, built.expected)
          const overLegQty =
            built.profitFilled > built.profitQty ||
            built.stopFilled > built.stopQty ||
            built.profitQty <= 0n ||
            built.stopQty <= 0n ||
            built.profitQty > built.original ||
            built.stopQty > built.original
          const overTotalFilled = built.profitFilled + built.stopFilled > built.original
          const residual = built.original - built.profitFilled - built.stopFilled
          const stopRemaining = built.stopQty - built.stopFilled
          const profitRemaining = built.profitQty - built.profitFilled
          const underCovered = residual > 0n && (stopRemaining < residual || profitRemaining < residual)

          // Independent oracle: over-fill (dual-leg race reversing position) or leg quantity violation MUST fail closed
          if (overLegQty || overTotalFilled || underCovered) {
            expect(Result.isFailure(res)).toBe(true)
          } else {
            expect(Result.isSuccess(res)).toBe(true)
          }
        },
      ),
    )
  })

  test('property: verifyRatchetedProtectionGroup enforces monotonic tighten, sealed TP, lineage continuity, and rejects dual-leg over-fills', () => {
    checkProperty(
      'protection-ratchet-lineage-stateful',
      fc.property(
        fc.boolean(),
        fc.integer({ min: 2, max: 20 }),
        fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 0, max: 20 }),
        (short, shares, tightenStepsBps, profitFilledShares, stopFilledShares) => {
          const base = buildBracket(short, shares, 0, 0)
          const steps: RatchetedStopLineageStep[] = []
          const seenClientIds: string[] = [base.stop.clientOrderId]
          let currentStop = base.stop
          let currentStopPrice = BigInt(base.levels.stopPriceMicros)
          const tpPrice = BigInt(base.levels.profitLimitPriceMicros)

          for (let i = 0; i < tightenStepsBps.length; i += 1) {
            const delta = BigInt(tightenStepsBps[i]!) * 10_000n // 1 cent steps
            const candidate = short ? currentStopPrice - delta : currentStopPrice + delta
            // Stop strictly on protective side of TP
            const validCandidate = short ? candidate > tpPrice : candidate < tpPrice
            if (!validCandidate) break

            const req = Result.getOrThrow(
              buildAtomicStopReplaceRequest({
                brokerOrderId: currentStop.brokerOrderId,
                symbol: 'NVDA',
                side: short ? PositionSide.Short : PositionSide.Long,
                currentStopPriceMicros: currentStopPrice,
                stopPriceMicros: candidate,
                takeProfitLimitPriceMicros: tpPrice,
                limitSlippageBps: 20,
                currentClientOrderId: currentStop.clientOrderId,
                existingClientOrderIds: seenClientIds.slice(0, -1),
                ratchetKey: `r-${i}`,
              }),
            )
            const nextId = `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`
            const priorReplaced: Order = {
              ...currentStop,
              status: OrderStatus.Replaced,
              replacedAt: at,
              replacedBy: nextId,
            }
            const nextActive: Order = {
              ...currentStop,
              brokerOrderId: nextId,
              clientOrderId: req.clientOrderId,
              replaces: currentStop.brokerOrderId,
              stopPriceMicros: req.stopPriceMicros.toString(),
              limitPriceMicros: req.stopLimitPriceMicros.toString(),
              status: OrderStatus.New,
            }
            const stepCheck = verifyReplacedStopLineage({
              request: req,
              priorStop: priorReplaced,
              replacementStop: nextActive,
              expectedQuantityAtoms: base.original.toString(),
              takeProfitLeg: base.profit,
            })
            expect(Result.isSuccess(stepCheck)).toBe(true)

            steps.push({
              request: req,
              priorStop: priorReplaced,
              replacementStop: nextActive,
              takeProfitLeg: base.profit,
            })
            seenClientIds.push(nextActive.clientOrderId)
            currentStop = nextActive
            currentStopPrice = req.stopPriceMicros
          }

          if (steps.length === 0) return

          const pFill = BigInt(profitFilledShares) * QUANTITY_SCALE
          const sFill = BigInt(stopFilledShares) * QUANTITY_SCALE
          const profitLeg: Order = {
            ...base.profit,
            filledQuantityAtoms: pFill.toString(),
            status:
              pFill >= base.original ? OrderStatus.Filled : pFill > 0n ? OrderStatus.PartiallyFilled : OrderStatus.New,
          }
          const activeStop: Order = {
            ...currentStop,
            filledQuantityAtoms: sFill.toString(),
            status:
              sFill >= base.original ? OrderStatus.Filled : sFill > 0n ? OrderStatus.PartiallyFilled : OrderStatus.New,
          }
          const parentWithFills: Order = { ...base.parent, legs: [profitLeg, activeStop] }

          const verified = verifyRatchetedProtectionGroup(parentWithFills, base.expected, { steps })
          const invalidFill = pFill > base.original || sFill > base.original || pFill + sFill > base.original
          if (invalidFill) {
            expect(Result.isFailure(verified)).toBe(true)
          } else {
            expect(Result.isSuccess(verified)).toBe(true)
          }
        },
      ),
    )
  })

  test('regression: verifyProtectionGroup and verifyRatchetedProtectionGroup reject dual-leg over-fill reversing the position', () => {
    // Minimized counterexample: 1-share LONG bracket where both profit and stop report filledQuantityAtoms = 1 share
    const overFilled = buildBracket(false, 1, 1, 1)
    expect(Result.isFailure(verifyProtectionGroup(overFilled.parent, overFilled.expected))).toBe(true)

    // Minimized counterexample: profit reports filledQuantityAtoms = 2 on a 1-share leg
    const overLeg = buildBracket(false, 1, 2, 0)
    expect(Result.isFailure(verifyProtectionGroup(overLeg.parent, overLeg.expected))).toBe(true)

    // Minimized counterexample: ratcheted stop where both profit and stop fill 1 share on a 1-share bracket
    const base = buildBracket(false, 1, 0, 0)
    const req = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: base.stop.brokerOrderId,
        symbol: 'NVDA',
        side: PositionSide.Long,
        currentStopPriceMicros: BigInt(base.levels.stopPriceMicros),
        stopPriceMicros: 98_000_000n,
        takeProfitLimitPriceMicros: BigInt(base.levels.profitLimitPriceMicros),
        limitSlippageBps: 20,
        currentClientOrderId: base.stop.clientOrderId,
        ratchetKey: 'overfill-reg',
      }),
    )
    const nextId = '10000000-0000-4000-8000-000000000099'
    const priorReplaced: Order = { ...base.stop, status: OrderStatus.Replaced, replacedAt: at, replacedBy: nextId }
    const activeBase: Order = {
      ...base.stop,
      brokerOrderId: nextId,
      clientOrderId: req.clientOrderId,
      replaces: base.stop.brokerOrderId,
      stopPriceMicros: req.stopPriceMicros.toString(),
      limitPriceMicros: req.stopLimitPriceMicros.toString(),
      status: OrderStatus.New,
    }
    const filledProfit: Order = {
      ...base.profit,
      filledQuantityAtoms: QUANTITY_SCALE.toString(),
      status: OrderStatus.Filled,
    }
    const filledStop: Order = {
      ...activeBase,
      filledQuantityAtoms: QUANTITY_SCALE.toString(),
      status: OrderStatus.Filled,
    }
    const res = verifyRatchetedProtectionGroup({ ...base.parent, legs: [filledProfit, filledStop] }, base.expected, {
      steps: [{ request: req, priorStop: priorReplaced, replacementStop: activeBase, takeProfitLeg: base.profit }],
    })
    expect(Result.isFailure(res)).toBe(true)
  })

  test('hasWorkingBracketCoverage validates dual concurrent LONG+SHORT brackets and fails on any missing leg', () => {
    const longB = buildBracket(false, 5, 0, 0)
    const shortLevels = {
      stopPriceMicros: '210000000',
      stopLimitPriceMicros: '210500000',
      profitLimitPriceMicros: '190000000',
    }
    const shortParentId = '20000000-0000-4000-8000-000000000001'
    const shortProfit = makeOrder({
      brokerOrderId: '20000000-0000-4000-8000-000000000002',
      parentBrokerOrderId: shortParentId,
      clientOrderId: 'short-tp',
      assetId: 'asset-aapl',
      symbol: 'AAPL',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      side: OrderSide.Buy,
      quantityAtoms: (3n * QUANTITY_SCALE).toString(),
      limitPriceMicros: shortLevels.profitLimitPriceMicros,
      status: OrderStatus.New,
    })
    const shortStop = makeOrder({
      brokerOrderId: '20000000-0000-4000-8000-000000000003',
      parentBrokerOrderId: shortParentId,
      clientOrderId: 'short-sl',
      assetId: 'asset-aapl',
      symbol: 'AAPL',
      orderClass: OrderClass.Simple,
      orderType: OrderType.StopLimit,
      side: OrderSide.Buy,
      quantityAtoms: (3n * QUANTITY_SCALE).toString(),
      stopPriceMicros: shortLevels.stopPriceMicros,
      limitPriceMicros: shortLevels.stopLimitPriceMicros,
      status: OrderStatus.Held,
    })
    const holdings = [
      { ...longB.expected, parentOrderId: longB.parent.brokerOrderId },
      {
        symbol: 'AAPL',
        quantityAtoms: (3n * QUANTITY_SCALE).toString(),
        protection: { _tag: 'EquityShortBracket' as const, ...shortLevels },
        parentOrderId: shortParentId,
      },
    ]
    const makeBrokerState = (openOrders: readonly Order[]): ObservedBrokerState =>
      ({
        snapshot: {
          account: { value: { id: 'acct-prot' } },
          positions: {
            value: [
              { accountId: 'acct-prot', symbol: 'NVDA', quantityAtoms: (5n * QUANTITY_SCALE).toString() },
              { accountId: 'acct-prot', symbol: 'AAPL', quantityAtoms: (-3n * QUANTITY_SCALE).toString() },
            ],
          },
        },
        openOrders: { value: openOrders },
      }) as unknown as ObservedBrokerState

    expect(
      hasWorkingBracketCoverage(makeBrokerState([longB.profit, longB.stop, shortProfit, shortStop]), holdings),
    ).toBe(true)
    // Dropping a held stop leg must immediately fail coverage
    expect(hasWorkingBracketCoverage(makeBrokerState([longB.profit, longB.stop, shortProfit]), holdings)).toBe(false)
    // Ensure unused short-oco reference doesn't drift
    expect(entryDecisionHash.length).toBe(64)
  })

  test('property: BrokerStateCache never serves stale, consumed, or invalidated cuts across interleaved operations', async () => {
    const cacheOpArb = fc.oneof(
      fc.record({
        _tag: fc.constant('Record' as const),
        timeOffsetMs: fc.integer({ min: 0, max: 10_000 }),
        idSuffix: fc.integer({ min: 1, max: 5 }),
        exact: fc.boolean(),
      }),
      fc.constant({ _tag: 'Invalidate' as const }),
      fc.record({
        _tag: fc.constant('Take' as const),
        nowOffsetMs: fc.integer({ min: 0, max: 20_000 }),
        maxAgeMs: fc.integer({ min: 1, max: 5_000 }),
      }),
    )
    await checkAsyncProperty(
      'broker-state-cache-monotonic-invalidation',
      fc.asyncProperty(fc.array(cacheOpArb, { minLength: 1, maxLength: 20 }), async (ops) => {
        const accountId = 'acct-cache'
        const genHash = hash('gen-1')
        const baseMs = Date.parse('2026-12-23T15:00:00.000Z')
        const cache = makeBrokerStateCache(accountId, genHash)

        let oracleWatermark: { reconciledAt: string; reconciliationId: string } | undefined
        let oracleCached: { reconciledAt: string; reconciliationId: string } | undefined
        const newer = (
          a: { reconciledAt: string; reconciliationId: string },
          b: { reconciledAt: string; reconciliationId: string } | undefined,
        ) =>
          b === undefined ||
          a.reconciledAt > b.reconciledAt ||
          (a.reconciledAt === b.reconciledAt && a.reconciliationId > b.reconciliationId)

        for (const op of ops) {
          if (op._tag === 'Invalidate') {
            await Effect.runPromise(cache.invalidate)
            oracleCached = undefined
          } else if (op._tag === 'Record') {
            const reconciledAt = new Date(baseMs + op.timeOffsetMs).toISOString()
            const reconciliationId = hash(`rec-${op.idSuffix}`)
            const cut = { reconciledAt, reconciliationId }
            const stateHash = hash(`st-${op.idSuffix}`)
            const result = {
              report: {
                reconciliation: {
                  reconciliationId,
                  reconciledAt,
                  accountId,
                  status: op.exact ? ReconciliationStatus.Exact : ReconciliationStatus.Discrepancy,
                  expectedHash: stateHash,
                  observedHash: op.exact ? stateHash : hash('diff'),
                  discrepancies: [],
                },
                metrics: { accountingExact: op.exact },
              },
              brokerState: {
                reconciliation: { reconciliationId },
                account: { accountId, status: ContractAccountStatus.Active, observedAt: reconciledAt },
                positions: [],
                positionsObservedAt: reconciledAt,
                orders: [],
                ordersObservedAt: reconciledAt,
              },
              riskContext: {
                unknownMutationCount: 0,
                authority: { generationHash: genHash, version: 1 },
              },
            } as unknown as Parameters<typeof cache.record>[0]
            await Effect.runPromise(cache.record(result))
            if (!op.exact) {
              oracleCached = undefined
              if (newer(cut, oracleWatermark)) oracleWatermark = cut
            } else if (newer(cut, oracleWatermark)) {
              oracleWatermark = cut
              oracleCached = cut
            }
          } else {
            const nowMs = baseMs + op.nowOffsetMs
            const observedAt = new Date(nowMs).toISOString()
            const taken = await Effect.runPromise(Effect.result(cache.take(observedAt, op.maxAgeMs)))
            const expectedFresh =
              oracleCached !== undefined &&
              nowMs - Date.parse(oracleCached.reconciledAt) >= 0 &&
              nowMs - Date.parse(oracleCached.reconciledAt) < op.maxAgeMs
            if (expectedFresh) {
              expect(Result.isSuccess(taken)).toBe(true)
              if (Result.isSuccess(taken)) {
                expect(taken.success.version.reconciliationId).toBe(oracleCached!.reconciliationId)
              }
            } else {
              expect(Result.isFailure(taken)).toBe(true)
            }
            // Any TAKE retires cached evidence
            oracleCached = undefined
          }
        }
      }),
    )
  })
})

import { describe, expect, test } from 'bun:test'

import { DateTime, Result } from 'effect'

import { prepareAccounting } from '../../accounting/domain'
import {
  orderSourceContentHashResult,
  type BrokerEventInput,
  type PositionEventInput,
  type PositionSnapshotInput,
} from '../../broker/observations'
import { canonicalHashV1Result } from '../../hash'
import {
  AccountStatus,
  Broker,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  type AccountingReceipt,
  type Fill,
} from '../../execution/contracts'
import {
  brokerEventIdResult,
  decideAccountingReceiptReplay,
  decideBrokerEventAppend,
  decideNextSourceSequence,
  decideOrderVersion,
  decidePositionSnapshotInsert,
  decidePredecessorCoverage,
  decidePreparedAccountingReplay,
  decideStoredValuation,
  finishPositionSnapshot,
  planAccountingReceipt,
  planPositionSnapshot,
  planValuation,
  requireValuationPositionSnapshot,
  selectLatestOrderVersions,
  validateStoredPositionSnapshot,
  type ExecutionStoreDecisionFailure,
} from './decisions'
import type { CurrentOrderVersionRow, EventRow, PositionRow, PositionSnapshotRow } from './rows'

const accountId = 'paper-account-1'
const occurredAt = '2026-07-22T15:30:00.000Z'
const observedAt = '2026-07-22T15:30:01.000Z'
const hash = (value: string): string => Result.getOrThrow(canonicalHashV1Result({ value }))
const sqlTimestamp = (value: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(value))
const invalidSqlTimestamp = (): Date => {
  const value = Object.create(Date.prototype) as Date
  Object.defineProperty(value, 'getTime', { value: () => Number.NaN })
  return value
}

const value = <A, E>(result: Result.Result<A, E>): A => {
  expect(Result.isSuccess(result)).toBe(true)
  if (Result.isFailure(result)) return expect.unreachable('expected a successful ExecutionStore decision')
  return result.success
}

const failure = <A>(result: Result.Result<A, ExecutionStoreDecisionFailure>): ExecutionStoreDecisionFailure => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isSuccess(result)) return expect.unreachable('expected a failed ExecutionStore decision')
  return result.failure
}

const accountEvent = (): Extract<BrokerEventInput, { readonly _tag: 'Account' }> => ({
  _tag: 'Account',
  broker: Broker.Alpaca,
  accountId,
  sourceEventId: 'account-response-1',
  contentHash: hash('account-response-1'),
  occurredAt,
  observedAt,
  account: {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: '1000000000',
    equityMicros: '1150000000',
    buyingPowerMicros: '2000000000',
    observedAt,
  },
})

const orderEvent = (
  sourceTimestamp = '2026-07-22T15:30:00.500123000Z',
  sourceEventId = `order:broker-order-1:${sourceTimestamp}`,
): Extract<BrokerEventInput, { readonly _tag: 'Order' }> => ({
  _tag: 'Order',
  broker: Broker.Alpaca,
  accountId,
  sourceEventId,
  sourceTimestamp,
  contentHash: hash(sourceEventId),
  occurredAt,
  observedAt,
  order: {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: 'broker-order-1',
    clientOrderId: 'client-order-1',
    symbol: 'NVDA',
    side: OrderSide.Buy,
    orderType: OrderType.Market,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000000',
    filledQuantityAtoms: '0',
    status: OrderStatus.New,
    observedAt,
  },
})

const positionEvent = (
  sourceHash: string,
  assetId: string,
  symbol: string,
  marketValueMicros: string,
): PositionEventInput => ({
  _tag: 'Position',
  broker: Broker.Alpaca,
  accountId,
  sourceEventId: `position:${sourceHash}:${observedAt}:${assetId}`,
  contentHash: hash(`position:${assetId}`),
  occurredAt: observedAt,
  observedAt,
  position: {
    schemaVersion: 'bayn.position.v2',
    costBasisMicros: (
      (BigInt(marketValueMicros.startsWith('-') ? '-500000' : '2000000') * BigInt('100000000')) /
      1_000_000_000n
    ).toString(),
    accountId,
    symbol,
    quantityAtoms: marketValueMicros.startsWith('-') ? '-500000' : '2000000',
    averageEntryPriceMicros: '100000000',
    marketPriceMicros: '100000000',
    marketValueMicros,
    unrealizedPnlMicros: '0',
    observedAt,
  },
})

const positionSnapshot = (): PositionSnapshotInput => {
  const sourceHash = hash('positions-response')
  return {
    accountId,
    sourceHash,
    observedAt,
    positions: [
      positionEvent(sourceHash, 'asset-1', 'NVDA', '200000000'),
      positionEvent(sourceHash, 'asset-2', 'AMD', '-50000000'),
    ],
  }
}

const accountingFill: Fill = {
  schemaVersion: 'bayn.fill.v2',
  accountId,
  fillId: 'fill-1',
  brokerOrderId: 'broker-order-1',
  clientOrderId: 'client-order-1',
  symbol: 'NVDA',
  side: OrderSide.Buy,
  quantityAtoms: '1000000000',
  priceAtoms: '100000000000',
  feeMicros: '0',
  occurredAt,
}

const preparedResult = prepareAccounting('a'.repeat(64), accountingFill, { quantityAtoms: '0', costMicros: '0' }, 7001)
if (Result.isFailure(preparedResult)) throw new Error(`accounting fixture failed: ${preparedResult.failure._tag}`)
const prepared = preparedResult.success
const receiptPlan = value(planAccountingReceipt(prepared, '1', 7001))
const accountingReceipt: AccountingReceipt = {
  ...receiptPlan,
  recordedAt: observedAt,
}

describe('ExecutionStore decisions', () => {
  test('separates broker replay, append, and conflicting source reuse', () => {
    const input = accountEvent()
    const append = value(decideBrokerEventAppend(input, []))
    expect(append).toMatchObject({ _tag: 'AppendBrokerEvent', eventKind: 'ACCOUNT' })
    if (append._tag !== 'AppendBrokerEvent') return expect.unreachable('expected append decision')

    const stored: EventRow = {
      event_id: append.eventId,
      event_kind: append.eventKind,
      content_hash: input.contentHash,
      source_sequence: '7',
    }
    expect(value(decideBrokerEventAppend(input, [stored]))).toEqual({
      _tag: 'ReplayBrokerEvent',
      receipt: { eventId: append.eventId, sourceSequence: '7', deduplicated: true },
    })
    expect(
      failure(decideBrokerEventAppend({ ...input, contentHash: hash('changed-account-response') }, [stored])),
    ).toMatchObject({ failure: 'conflict', message: expect.stringContaining('different content') })
    expect(failure(decideBrokerEventAppend(input, [stored, stored]))).toMatchObject({ failure: 'invariant' })
  })

  test('rejects conflicting historical order versions in either arrival order', () => {
    const early = orderEvent('2026-07-22T15:30:00.500100000Z')
    const latest = orderEvent('2026-07-22T15:30:00.500900000Z')
    const differentId = orderEvent(early.sourceTimestamp, 'order:broker-order-1:2026-07-22T15:30:00.500100Z')
    expect(failure(selectLatestOrderVersions([latest, early, differentId]))).toMatchObject({ failure: 'conflict' })
    expect(failure(selectLatestOrderVersions([early, latest, differentId]))).toMatchObject({ failure: 'conflict' })
  })

  test('orders provider versions independently of millisecond event time and local arrival', () => {
    const currentEvent = orderEvent('2026-07-22T15:30:00.500900000Z')
    const current: CurrentOrderVersionRow = {
      event_id: 'a'.repeat(64),
      content_hash: Result.getOrThrow(
        orderSourceContentHashResult(currentEvent.order, '2026-07-22T15:30:00.500900000Z'),
      ),
      broker_order_id: 'broker-order-1',
      source_event_id: 'order:broker-order-1:2026-07-22T15:30:00.500900000Z',
      source_sequence: '9',
      broker_updated_at: '2026-07-22T15:30:00.500900000Z',
    }
    expect(value(decideOrderVersion(orderEvent('2026-07-22T15:30:00.500100000Z'), current))).toEqual({
      _tag: 'SupersedeOrderVersion',
      receipt: {
        eventId: current.event_id,
        sourceSequence: current.source_sequence,
        deduplicated: true,
        superseded: true,
      },
    })
    expect(value(decideOrderVersion(orderEvent('2026-07-22T15:30:00.501000000Z'), current))).toEqual({
      _tag: 'AcceptOrderVersion',
    })
    expect(value(decideOrderVersion(orderEvent(current.broker_updated_at, current.source_event_id), current))).toEqual({
      _tag: 'AcceptOrderVersion',
    })
    expect(
      failure(
        decideOrderVersion(orderEvent(current.broker_updated_at, `${current.source_event_id}-different`), current),
      ),
    ).toMatchObject({ failure: 'conflict', message: expect.stringContaining('different source identity') })

    const early = orderEvent('2026-07-22T15:30:00.500100000Z')
    const late = orderEvent('2026-07-22T15:30:00.500900000Z')
    expect(value(selectLatestOrderVersions([late, early]))).toEqual([late])
    expect(
      failure(selectLatestOrderVersions([late, orderEvent(late.sourceTimestamp, `${late.sourceEventId}-different`)])),
    ).toMatchObject({ failure: 'conflict', message: expect.stringContaining('different source identity') })

    const retainedTimestamp = '2026-07-22T15:30:00.500900123Z'
    const retainedEvent = orderEvent(retainedTimestamp)
    const retained = {
      ...current,
      content_hash: Result.getOrThrow(orderSourceContentHashResult(retainedEvent.order, retainedTimestamp)),
      source_event_id: retainedEvent.sourceEventId,
      broker_updated_at: retainedTimestamp,
    }
    const truncated = orderEvent('2026-07-22T15:30:00.500900000Z', 'order:broker-order-1:2026-07-22T15:30:00.500900Z')
    expect(value(decideOrderVersion(truncated, retained))).toEqual({
      _tag: 'RetainEquivalentOrderVersion',
      receipt: {
        eventId: retained.event_id,
        sourceSequence: retained.source_sequence,
        deduplicated: true,
        superseded: true,
      },
    })
    expect(
      value(
        decideOrderVersion({ ...truncated, order: { ...truncated.order, status: OrderStatus.Canceled } }, retained),
      ),
    ).toMatchObject({ _tag: 'SupersedeOrderVersion' })
    expect(
      value(
        decideOrderVersion(
          orderEvent('2026-07-22T15:30:00.500899000Z', 'order:broker-order-1:2026-07-22T15:30:00.500899Z'),
          retained,
        ),
      ),
    ).toMatchObject({ _tag: 'SupersedeOrderVersion' })

    const zeroTailTimestamp = '2026-07-22T15:30:00.500900000Z'
    const zeroTailEvent = orderEvent(zeroTailTimestamp)
    const zeroTailRetained = {
      ...current,
      content_hash: Result.getOrThrow(orderSourceContentHashResult(zeroTailEvent.order, zeroTailTimestamp)),
      source_event_id: zeroTailEvent.sourceEventId,
      broker_updated_at: zeroTailTimestamp,
    }
    const zeroTailTruncated = orderEvent(zeroTailTimestamp, 'order:broker-order-1:2026-07-22T15:30:00.500900Z')
    expect(value(decideOrderVersion(zeroTailTruncated, zeroTailRetained))).toEqual({
      _tag: 'RetainEquivalentOrderVersion',
      receipt: {
        eventId: zeroTailRetained.event_id,
        sourceSequence: zeroTailRetained.source_sequence,
        deduplicated: true,
        superseded: true,
      },
    })
    expect(
      failure(
        decideOrderVersion(
          { ...zeroTailTruncated, order: { ...zeroTailTruncated.order, status: OrderStatus.Canceled } },
          zeroTailRetained,
        ),
      ),
    ).toMatchObject({ failure: 'conflict' })

    // Repeated precision-equivalent checks with refreshed observedAt stay valid while any semantic drift fails closed.
    const refreshedTruncated = {
      ...truncated,
      observedAt: '2026-07-22T15:35:00.000Z',
      order: { ...truncated.order, observedAt: '2026-07-22T15:35:00.000Z' },
    }
    expect(value(decideOrderVersion(refreshedTruncated, retained))).toMatchObject({
      _tag: 'RetainEquivalentOrderVersion',
    })
    expect(
      value(
        decideOrderVersion(
          { ...refreshedTruncated, order: { ...refreshedTruncated.order, quantityAtoms: '2000000000' } },
          retained,
        ),
      ),
    ).toMatchObject({ _tag: 'SupersedeOrderVersion' })
    expect(value(decideOrderVersion(refreshedTruncated, { ...retained, content_hash: 'f'.repeat(64) }))).toMatchObject({
      _tag: 'SupersedeOrderVersion',
    })

    // Half-up microsecond rounding from Alpaca REST (e.g. .971331888Z -> .971332Z and second/day carry)
    // retains the nanosecond WebSocket version when payload fields are identical, while genuine updates accept.
    const roundUpWsTimestamp = '2026-12-18T16:02:29.971331888Z'
    const roundUpWsEvent = orderEvent(roundUpWsTimestamp)
    const roundUpRetained = {
      ...current,
      content_hash: Result.getOrThrow(orderSourceContentHashResult(roundUpWsEvent.order, roundUpWsTimestamp)),
      source_event_id: roundUpWsEvent.sourceEventId,
      broker_updated_at: roundUpWsTimestamp,
    }
    const roundUpRest = orderEvent('2026-12-18T16:02:29.971332000Z', 'order:broker-order-1:2026-12-18T16:02:29.971332Z')
    expect(value(decideOrderVersion(roundUpRest, roundUpRetained))).toEqual({
      _tag: 'RetainEquivalentOrderVersion',
      receipt: {
        eventId: roundUpRetained.event_id,
        sourceSequence: roundUpRetained.source_sequence,
        deduplicated: true,
        superseded: true,
      },
    })
    expect(
      value(
        decideOrderVersion(
          { ...roundUpRest, order: { ...roundUpRest.order, status: OrderStatus.Canceled } },
          roundUpRetained,
        ),
      ),
    ).toEqual({ _tag: 'AcceptOrderVersion' })

    // Below the half-microsecond midpoint (.971331499Z), .971332Z is not a rounding of the retained timestamp.
    const subHalfTimestamp = '2026-12-18T16:02:29.971331499Z'
    const subHalfEvent = orderEvent(subHalfTimestamp)
    const subHalfRetained = {
      ...current,
      content_hash: Result.getOrThrow(orderSourceContentHashResult(subHalfEvent.order, subHalfTimestamp)),
      source_event_id: subHalfEvent.sourceEventId,
      broker_updated_at: subHalfTimestamp,
    }
    expect(value(decideOrderVersion(roundUpRest, subHalfRetained))).toEqual({ _tag: 'AcceptOrderVersion' })

    // Second/day rollover on half-up microsecond rounding (23:59:59.999999888Z -> 00:00:00.000000Z).
    const rolloverWsTimestamp = '2026-12-18T23:59:59.999999888Z'
    const rolloverWsEvent = orderEvent(rolloverWsTimestamp)
    const rolloverRetained = {
      ...current,
      content_hash: Result.getOrThrow(orderSourceContentHashResult(rolloverWsEvent.order, rolloverWsTimestamp)),
      source_event_id: rolloverWsEvent.sourceEventId,
      broker_updated_at: rolloverWsTimestamp,
    }
    const rolloverRest = orderEvent(
      '2026-12-19T00:00:00.000000000Z',
      'order:broker-order-1:2026-12-19T00:00:00.000000Z',
    )
    expect(value(decideOrderVersion(rolloverRest, rolloverRetained))).toMatchObject({
      _tag: 'RetainEquivalentOrderVersion',
    })
  })

  test('derives source sequences without a hidden partial bigint conversion', () => {
    expect(value(decideNextSourceSequence('-1'))).toBe('0')
    expect(value(decideNextSourceSequence('9007199254740993'))).toBe('9007199254740994')
    expect(failure(decideNextSourceSequence('not-an-integer'))).toEqual({
      failure: 'invariant',
      message: 'durable broker source sequence is not an integer',
      cause: {
        _tag: 'ExecutionStoreIntegerFailure',
        source: 'source-sequence',
        value: 'not-an-integer',
      },
    })
  })

  test('returns exact canonicalization failures for broker, snapshot, accounting, and receipt identities', () => {
    const hostileAccount = {
      ...accountEvent(),
      accountId: '\ud800',
      account: { ...accountEvent().account, accountId: '\ud800' },
    }
    expect(failure(brokerEventIdResult(hostileAccount))).toMatchObject({
      failure: 'invariant',
      message: 'broker event identity is not canonicalizable',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'broker-event-id',
        cause: { reason: 'invalid-unicode-surrogate', path: '$.accountId' },
      },
    })

    const hostileSnapshot = positionSnapshot()
    const hostilePositions = hostileSnapshot.positions.map((position) => ({
      ...position,
      accountId: '\ud800',
      position: { ...position.position, accountId: '\ud800' },
    }))
    expect(
      failure(planPositionSnapshot({ ...hostileSnapshot, accountId: '\ud800', positions: hostilePositions })),
    ).toMatchObject({
      failure: 'invariant',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'broker-event-id',
        cause: { reason: 'invalid-unicode-surrogate', path: '$.accountId' },
      },
    })

    expect(
      failure(
        decidePreparedAccountingReplay(prepared.transaction, {
          ...prepared,
          transaction: { ...prepared.transaction, accountId: '\ud800' },
        }),
      ),
    ).toMatchObject({
      failure: 'invariant',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'accounting-transaction-candidate',
        cause: { reason: 'invalid-unicode-surrogate', path: '$.accountId' },
      },
    })

    expect(
      failure(
        decideAccountingReceiptReplay(accountingReceipt, {
          ...accountingReceipt,
          accountIds: ['\ud800'],
        }),
      ),
    ).toMatchObject({
      failure: 'invariant',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'accounting-receipt-candidate',
        cause: { reason: 'invalid-unicode-surrogate', path: '$.accountIds[0]' },
      },
    })

    expect(failure(planAccountingReceipt(prepared, '1', Number.NaN))).toMatchObject({
      failure: 'invariant',
      message: 'accounting receipt identity is not canonicalizable',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'accounting-receipt-id',
        cause: { reason: 'non-finite-number', path: '$.tigerBeetleLedger' },
      },
    })

    expect(
      failure(
        planAccountingReceipt({ ...prepared, transaction: { ...prepared.transaction, intentId: '\ud800' } }, '1', 7001),
      ),
    ).toMatchObject({
      failure: 'invariant',
      message: 'accounting receipt content is not canonicalizable',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'accounting-receipt-content',
        cause: { reason: 'invalid-unicode-surrogate', path: '$.intentId' },
      },
    })
  })

  test('plans complete position snapshots and rejects duplicate semantic identity', () => {
    const input = positionSnapshot()
    const plan = value(planPositionSnapshot(input))
    expect(plan.eventIds).toEqual([...plan.eventIds].sort())
    expect(plan.snapshotId).toHaveLength(64)
    expect(plan.contentHash).toHaveLength(64)

    const duplicateSymbol: PositionSnapshotInput = {
      ...input,
      positions: [
        input.positions[0],
        { ...input.positions[1], position: { ...input.positions[1].position, symbol: 'NVDA' } },
      ],
    }
    expect(failure(planPositionSnapshot(duplicateSymbol))).toMatchObject({
      failure: 'conflict',
      message: expect.stringContaining('duplicate'),
    })
  })

  test('validates snapshot replay and exact persisted membership', () => {
    const input = positionSnapshot()
    const plan = value(planPositionSnapshot(input))
    const stored: PositionSnapshotRow = {
      snapshot_id: plan.snapshotId,
      schema_version: 'bayn.paper-position-snapshot.v1',
      account_id: input.accountId,
      source_hash: input.sourceHash,
      observed_at: sqlTimestamp(input.observedAt),
      position_count: plan.eventIds.length,
      content_hash: plan.contentHash,
    }
    expect(value(validateStoredPositionSnapshot(input, plan, [stored]))).toBeUndefined()
    expect(value(decidePositionSnapshotInsert([]))).toBe(true)
    expect(value(decidePositionSnapshotInsert([plan.snapshotId]))).toBe(false)
    expect(
      value(
        finishPositionSnapshot(
          plan,
          plan.eventIds.map((event_id) => ({ event_id })),
          true,
        ),
      ),
    ).toEqual({
      snapshotId: plan.snapshotId,
      eventIds: plan.eventIds,
      deduplicated: true,
    })
    expect(failure(finishPositionSnapshot(plan, [], true))).toMatchObject({ failure: 'conflict' })
    expect(
      failure(validateStoredPositionSnapshot(input, plan, [{ ...stored, observed_at: invalidSqlTimestamp() }])),
    ).toEqual({
      failure: 'invariant',
      message: 'valuation timestamp evidence is invalid',
      cause: {
        _tag: 'ExecutionStoreTimestampFailure',
        source: 'stored-position-snapshot-observed-at',
        epochMillis: Number.NaN,
      },
    })
  })

  test('derives valuation totals as a pure decision and detects replay drift', () => {
    const input = positionSnapshot()
    const plan = value(planPositionSnapshot(input))
    const snapshot: PositionSnapshotRow = value(
      requireValuationPositionSnapshot([
        {
          snapshot_id: plan.snapshotId,
          schema_version: 'bayn.paper-position-snapshot.v1',
          account_id: accountId,
          source_hash: input.sourceHash,
          observed_at: sqlTimestamp(observedAt),
          position_count: 2,
          content_hash: plan.contentHash,
        },
      ]),
    )
    const rows: readonly PositionRow[] = input.positions.map((position, index) => ({
      event_id: plan.eventIds[index] ?? expect.unreachable('expected planned event identity'),
      account_id: accountId,
      source_event_id: position.sourceEventId,
      symbol: position.position.symbol,
      market_value_micros: position.position.marketValueMicros,
      observed_at: sqlTimestamp(observedAt),
    }))
    const valuation = value(
      planValuation(
        { accountEventId: hash('account-event'), positionSnapshotId: plan.snapshotId },
        {
          event_id: hash('account-event'),
          account_id: accountId,
          cash_micros: '1000000000',
          observed_at: sqlTimestamp(observedAt),
        },
        snapshot,
        rows,
        30_000,
      ),
    )
    expect(valuation).toMatchObject({
      cashMicros: '1000000000',
      longMarketValueMicros: '200000000',
      shortMarketValueMicros: '-50000000',
      equityMicros: '1150000000',
    })
    expect(value(decideStoredValuation([valuation], valuation))).toEqual(valuation)
    expect(failure(decideStoredValuation([{ ...valuation, equityMicros: '1' }], valuation))).toMatchObject({
      failure: 'conflict',
      message: expect.stringContaining('deterministic replay'),
    })
    expect(
      failure(
        planValuation(
          { accountEventId: hash('account-event'), positionSnapshotId: plan.snapshotId },
          {
            event_id: hash('account-event'),
            account_id: accountId,
            cash_micros: 'not-an-integer',
            observed_at: sqlTimestamp(observedAt),
          },
          snapshot,
          rows,
          30_000,
        ),
      ),
    ).toEqual({
      failure: 'invariant',
      message: 'valuation account cash is invalid',
      cause: {
        _tag: 'ExecutionStoreIntegerFailure',
        source: 'account-cash',
        value: 'not-an-integer',
      },
    })
    expect(
      failure(
        planValuation(
          { accountEventId: hash('account-event'), positionSnapshotId: plan.snapshotId },
          {
            event_id: hash('account-event'),
            account_id: accountId,
            cash_micros: '1000000000',
            observed_at: sqlTimestamp(observedAt),
          },
          snapshot,
          [{ ...rows[0]!, market_value_micros: 'invalid-market-value' }, rows[1]!],
          30_000,
        ),
      ),
    ).toMatchObject({
      failure: 'invariant',
      message: 'valuation position market value is invalid',
      cause: {
        _tag: 'ExecutionStoreIntegerFailure',
        source: 'position-market-value',
        value: 'invalid-market-value',
        eventId: rows[0]?.event_id,
        symbol: rows[0]?.symbol,
      },
    })
    expect(
      failure(
        planValuation(
          { accountEventId: hash('account-event'), positionSnapshotId: plan.snapshotId },
          {
            event_id: hash('account-event'),
            account_id: accountId,
            cash_micros: '1000000000',
            observed_at: invalidSqlTimestamp(),
          },
          snapshot,
          rows,
          30_000,
        ),
      ),
    ).toEqual({
      failure: 'invariant',
      message: 'valuation timestamp evidence is invalid',
      cause: {
        _tag: 'ExecutionStoreTimestampFailure',
        source: 'account-observed-at',
        epochMillis: Number.NaN,
      },
    })
    expect(failure(decideStoredValuation([{ ...valuation, accountId: '\ud800' }], valuation))).toMatchObject({
      failure: 'invariant',
      cause: {
        _tag: 'ExecutionStoreHashFailure',
        operation: 'valuation-stored',
        cause: { reason: 'invalid-unicode-surrogate', path: '$.accountId' },
      },
    })
  })

  test('represents predecessor containment as a total Result decision', () => {
    expect(value(decidePredecessorCoverage(false))).toBeUndefined()
    expect(failure(decidePredecessorCoverage(true))).toMatchObject({
      failure: 'conflict',
      message: expect.stringContaining('earlier fill'),
    })
  })
})

import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import { OrderSide, OrderStatus, OrderType, TimeInForce, type Fill, type Order } from '../../execution/contracts'
import { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } from '../../execution/legacy-wire'
import { postgresQueryFixture } from '../../testing/postgres-fixture.test-support'
import {
  buildSessionProtectiveStopIntentQuery,
  readSessionProtectiveStopIntentIds,
  sameSessionNonStopLimitFilledIntentIds,
} from './stop-cooldown'
import type { AccountReconciliationCache } from './types'

const accountId = 'paper-account-stop-cooldown'
const reconciledAt = '2026-12-28T18:00:00.000Z'
const intentA = 'a'.repeat(64)
const intentB = 'b'.repeat(64)
const intentC = 'c'.repeat(64)

const limitOrder = (
  brokerOrderId: string,
  intentId: string | undefined,
  orderType: OrderType = OrderType.Limit,
): Order => ({
  schemaVersion: legacyOrderV2SchemaVersion,
  accountId,
  brokerOrderId,
  clientOrderId: `client-${brokerOrderId}`,
  ...(intentId === undefined ? {} : { intentId }),
  symbol: 'NVDA',
  side: OrderSide.Sell,
  orderType,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '10000000000',
  filledQuantityAtoms: '10000000000',
  limitPriceMicros: '140000000',
  ...(orderType === OrderType.StopLimit ? { stopPriceMicros: '140500000' } : {}),
  status: OrderStatus.Filled,
  observedAt: reconciledAt,
})

const fill = (fillId: string, brokerOrderId: string, occurredAt: string): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId,
  fillId,
  brokerOrderId,
  clientOrderId: `client-${brokerOrderId}`,
  symbol: 'NVDA',
  side: OrderSide.Sell,
  quantityAtoms: '10000000000',
  priceAtoms: '140000000000',
  feeMicros: '0',
  occurredAt,
})

describe('session protective stop intent reader', () => {
  test('collects only unique sorted intent IDs from same-session filled non-StopLimit orders', () => {
    const ids = sameSessionNonStopLimitFilledIntentIds({
      reconciledAt,
      orders: [
        limitOrder('o-b', intentB),
        limitOrder('o-a', intentA),
        limitOrder('o-a-dup', intentA),
        limitOrder('o-stop', intentC, OrderType.StopLimit),
        limitOrder('o-no-intent', undefined),
      ],
      fills: [
        fill('f1', 'o-b', '2026-12-28T15:30:00.000Z'),
        fill('f2', 'o-a', '2026-12-28T16:00:00.000Z'),
        fill('f3', 'o-a-dup', '2026-12-28T16:01:00.000Z'),
        fill('f4', 'o-stop', '2026-12-28T16:02:00.000Z'),
        fill('f5', 'o-no-intent', '2026-12-28T16:03:00.000Z'),
      ],
    })
    expect(ids).toEqual([intentA, intentB])
  })

  test('skips Postgres entirely when there are no same-session filled non-StopLimit orders', async () => {
    const sql = postgresQueryFixture(() => Effect.die(new Error('unexpected SQL query')))
    const cache: AccountReconciliationCache = {}
    const result = await Effect.runPromise(
      readSessionProtectiveStopIntentIds(
        sql,
        accountId,
        {
          reconciledAt,
          orders: [limitOrder('o-stop', intentA, OrderType.StopLimit)],
          fills: [
            fill('f-stop', 'o-stop', '2026-12-28T16:00:00.000Z'),
            fill('f-old', 'o-old', '2026-12-24T20:00:00.000Z'),
          ],
        },
        'fp-1',
        cache,
      ),
    )
    expect(result).toEqual([])
    expect(cache.protectiveStopIntents).toBeUndefined()
  })

  test('caches protective stop intent lookups by intents fingerprint and candidate IDs', async () => {
    let queryCount = 0
    const sql = postgresQueryFixture(() => {
      queryCount += 1
      return Effect.succeed([{ intent_id: intentA }])
    })
    const cache: AccountReconciliationCache = {}
    const snapshot = {
      reconciledAt,
      orders: [limitOrder('o-a', intentA)],
      fills: [fill('f-a', 'o-a', '2026-12-28T16:00:00.000Z')],
    }
    const first = await Effect.runPromise(readSessionProtectiveStopIntentIds(sql, accountId, snapshot, 'fp-1', cache))
    const second = await Effect.runPromise(readSessionProtectiveStopIntentIds(sql, accountId, snapshot, 'fp-1', cache))
    expect(first).toEqual([intentA])
    expect(second).toEqual([intentA])
    expect(queryCount).toBe(1)

    const afterFpChange = await Effect.runPromise(
      readSessionProtectiveStopIntentIds(sql, accountId, snapshot, 'fp-2', cache),
    )
    expect(afterFpChange).toEqual([intentA])
    expect(queryCount).toBe(2)

    const withNewCandidate = {
      reconciledAt,
      orders: [limitOrder('o-a', intentA), limitOrder('o-b', intentB)],
      fills: [fill('f-a', 'o-a', '2026-12-28T16:00:00.000Z'), fill('f-b', 'o-b', '2026-12-28T16:05:00.000Z')],
    }
    const afterCandidateChange = await Effect.runPromise(
      readSessionProtectiveStopIntentIds(sql, accountId, withNewCandidate, 'fp-2', cache),
    )
    expect(afterCandidateChange).toEqual([intentA])
    expect(queryCount).toBe(3)
  })

  test('compiles SQL matching closure, replan, and native cancel stop-release tables without triggering existing intent counter', () => {
    const compiler = PgClient.makeCompiler()
    const sql = postgresQueryFixture()
    const [compiled, params] = compiler.compile(buildSessionProtectiveStopIntentQuery(sql, accountId, [intentA]), false)
    expect(compiled).toContain('autonomous_cycle_paper_closures')
    expect(compiled).toContain('autonomous_cycle_paper_close_replans')
    expect(compiled).toContain('native_protection_cancel_commands')
    expect(compiled).toContain('PROTECTIVE_STOP')
    expect(compiled).toContain('PROTECTION_RELEASED')
    expect(compiled).toContain("NOT IN ('PROTECTIVE_STOP', 'PROTECTION_RELEASED')")
    expect(compiled).toContain(') AS stopped')
    expect(compiled).toContain('ORDER BY stopped.intent_id COLLATE "C" ASC')
    expect(compiled).not.toContain('FROM intents AS intent')
    expect(params).toEqual([accountId, intentA])
  })
})

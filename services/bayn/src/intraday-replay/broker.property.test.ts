import { expect, test } from 'bun:test'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { OrderStatus } from '../broker/alpaca/model'
import { MutationFailure } from '../broker/alpaca-mutations/model'
import { checkAsyncProperty } from '../testing/property-test-support'
import { utcInstantFromEpochMillis } from '../time'
import { makeReplayBroker } from './broker'
import { dayBrokerConfig, dayOrder, quote, start } from './day-order.test-support'
import { driveReplaySession } from './session'

test('property: DAY partial fills conserve the account across quote and order retries, cancellation and restart', async () => {
  await checkAsyncProperty(
    'day-order-lifetime',
    fc.asyncProperty(
      fc.record({
        quantity: fc.integer({ min: 1, max: 20 }),
        cancelBefore: fc.integer({ min: 0, max: 10 }),
        quotes: fc.array(
          fc.record({
            cents: fc.integer({ min: 9900, max: 10100 }),
            size: fc.integer({ min: 0, max: 5 }),
            elapsedSeconds: fc.integer({ min: 0, max: 2 }),
          }),
          { minLength: 2, maxLength: 10 },
        ),
      }),
      async (input) => {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(start)
            const retained = [quote(0, 101, 100, '0')]
            const config = dayBrokerConfig(retained)
            let broker = yield* makeReplayBroker(config)
            const order = dayOrder(broker.accountId, input.quantity)
            const submitted = yield* broker.mutation.submit(order)
            let now = start + 1_000
            for (const [index, next] of input.quotes.entries()) {
              now += next.elapsedSeconds * 1_000
              yield* TestClock.setTime(now)
              if (index === input.cancelBefore) yield* broker.mutation.cancel(submitted.order.brokerOrderId)
              const incoming = quote(now - start, next.cents / 100, next.size, String(index + 1))
              retained.push(incoming)
              yield* broker.observeMarket(now, incoming)
              const beforeRetry = yield* broker.snapshot
              const mark = yield* broker.valuationAt(utcInstantFromEpochMillis(now))
              expect(mark.openOrderCount).toBe(
                beforeRetry.orders.filter(({ order }) =>
                  [OrderStatus.New, OrderStatus.PartiallyFilled].includes(order.status),
                ).length,
              )
              expect(mark.equityMicros).toBe((yield* broker.read.account).value.equityMicros)
              expect(yield* broker.snapshot).toEqual(beforeRetry)
              yield* broker.observeMarket(now, incoming)
              expect(yield* broker.snapshot).toEqual(beforeRetry)
              if (index === Math.floor(input.quotes.length / 2)) {
                const checkpoint = yield* broker.checkpoint
                broker = yield* makeReplayBroker({
                  ...config,
                  restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
                })
                expect(yield* broker.snapshot).toEqual(beforeRetry)
                const retried = yield* broker.mutation.submit(order)
                expect(retried.order.brokerOrderId).toBe(submitted.order.brokerOrderId)
                const conflict = yield* Effect.result(
                  broker.mutation.submit(dayOrder(broker.accountId, input.quantity + 1)),
                )
                expect(conflict).toMatchObject({ _tag: 'Failure', failure: { failure: MutationFailure.Rejected } })
                expect(yield* broker.snapshot).toEqual(beforeRetry)
              }
            }
            const state = yield* broker.snapshot
            const filled = state.ledger.fills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
            const spent = state.ledger.fills.reduce((sum, fill) => sum + BigInt(fill.notionalMicros), 0n)
            expect(filled).toBeLessThanOrEqual(BigInt(order.quantityAtoms))
            expect(state.ledger.positions.reduce((sum, position) => sum + BigInt(position.quantityAtoms), 0n)).toBe(
              filled,
            )
            expect(BigInt(state.ledger.cashMicros) + spent + BigInt(state.ledger.executionFeesMicros)).toBe(
              BigInt(config.openingCashMicros),
            )
            for (const fill of state.ledger.fills) {
              const source = retained.find((entry) => entry.value.sourceOffset === fill.quoteSource.offset)
              if (source === undefined) throw new Error('Fill lost its source quote')
              expect(BigInt(fill.quantityAtoms)).toBeLessThanOrEqual(BigInt(source.value.askSize) * 1_000_000_000n)
              expect(BigInt(fill.priceMicros)).toBeLessThanOrEqual(100_000_000n)
            }
            expect(new Set(state.fills.map((fill) => fill.activityId)).size).toBe(state.fills.length)
            expect(new Set(state.fees.map((fee) => fee.activityId)).size).toBe(state.fees.length)
            yield* broker.checkpoint
          }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
        )
      },
    ),
  )
}, 150_000)

test('property: UTC reports preserve continuous production polls with measured command latency', async () => {
  await checkAsyncProperty(
    'continuous-report-polling',
    fc.asyncProperty(
      fc.record({
        before: fc.integer({ min: 1, max: 2000 }),
        after: fc.integer({ min: 1, max: 2000 }),
        delay: fc.integer({ min: 100, max: 500 }),
        latency: fc.integer({ min: 0, max: 25 }),
      }),
      async ({ before, after, delay, latency }) => {
        const boundary = Date.parse('2026-10-19T00:00:00.000Z')
        const open = boundary - before
        const close = boundary + after
        const execute = (split: boolean) =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(open)
              const polls: number[] = []
              const runtime = {
                nextDelayMs: delay,
                advance: Effect.gen(function* () {
                  const at = yield* Clock.currentTimeMillis
                  polls.push(at)
                  yield* TestClock.setTime(at + latency)
                  return {
                    observation: {
                      result: 'SUCCESS' as const,
                      outcome: 'WINDOW_CLOSED' as const,
                      observedAt: utcInstantFromEpochMillis(at),
                    },
                  }
                }),
              }
              let next = open
              if (split)
                next = (yield* driveReplaySession(runtime, (at) => TestClock.setTime(at), open, boundary, false))
                  .nextPollAtMs
              yield* driveReplaySession(
                runtime,
                (at) => TestClock.setTime(at),
                Math.max(next, yield* Clock.currentTimeMillis),
                close,
                true,
              )
              return polls
            }).pipe(Effect.provide(TestClock.layer())),
          )
        expect(await execute(true)).toEqual(await execute(false))
      },
    ),
  )
}, 150_000)

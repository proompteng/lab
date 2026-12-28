import { expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import type { ObjectContext } from '@restatedev/restate-sdk'
import { Effect } from 'effect'

import { makeJevRehearsalHandlers, nextJevRehearsal } from './restate-jev-rehearsal'
import { configuredJevRehearsal } from './restate-research-server'

const sourceRevision = 'a'.repeat(40)
const scheduledFor = '2026-12-28T13:40:00.000Z'
const at = Date.parse(scheduledFor)
const following = '2026-12-29T13:40:00.000Z'

test.each([
  ['2026-12-28T13:39:59.999Z', scheduledFor],
  [scheduledFor, following],
  ['2026-03-06T13:40:00.000Z', '2026-03-09T12:40:00.000Z'],
  ['2026-10-30T12:40:00.000Z', '2026-11-02T13:40:00.000Z'],
  ['2026-12-26T05:00:00.000Z', scheduledFor],
])('next weekday 08:40 New York after %s is %s', (now, next) => {
  expect(new Date(nextJevRehearsal(Date.parse(now))).toISOString()).toBe(next)
})

const fixture = (enabled = true) => {
  let now = at - 60_000
  const handlers = makeJevRehearsalHandlers({
    sourceRevision,
    ingressOrigin: 'http://localhost.invalid',
    now: () => now,
    probe: enabled
      ? async () => {
          throw new Error('No provider call expected')
        }
      : null,
  })
  const timers: unknown[] = []
  const context = (key: string, scope?: string) => {
    const state = new Map<string, unknown>()
    return {
      key,
      request: () => ({ scope, attemptCompletedSignal: new AbortController().signal }),
      console: { info: () => undefined },
      get: async (name: string) => state.get(name) ?? null,
      set: (name: string, value: unknown) => state.set(name, value),
      clear: (name: string) => state.delete(name),
      run: async (_name: string, action: () => unknown) => action(),
      genericSend: (send: unknown) => timers.push(send),
    } as unknown as ObjectContext
  }
  return {
    handlers,
    timers,
    context,
    clock: (time: number) => {
      now = time
    },
  }
}

test('an unbuilt process or disabled deployment cannot arm, reserve or consume even with a revision', async () => {
  const noMetadata = await Effect.runPromiseExit(configuredJevRehearsal(sourceRevision))
  expect(noMetadata._tag).toBe('Failure')
  const { handlers, context, timers, clock } = fixture(false)
  const daily = context('daily')
  await rejects(handlers.ensureScheduled(daily, { sourceRevision }), /disabled/)
  expect(await handlers.status(daily)).toEqual({
    enabled: false,
    sourceRevision,
    nextScheduledFor: null,
    lastReceipt: null,
  })
  clock(at)
  expect(await handlers.reserve(context('claim'), { scheduledFor })).toBeNull()
  expect(await handlers.consume(context('claim'), { scheduledFor, sourceRevision, nonce: 'fake' })).toBe(false)
  expect(timers).toHaveLength(0)
})

test('only the canonical unscoped owner can arm a future timer, with no caller-provided override', async () => {
  const { handlers, context, timers } = fixture()
  const daily = context('daily')
  await rejects(handlers.ensureScheduled(context('other'), { sourceRevision }), /owner/)
  await rejects(handlers.ensureScheduled(context('daily', 'other'), { sourceRevision }), /owner/)
  await rejects(handlers.ensureScheduled(daily, { sourceRevision: 'b'.repeat(40) }), /deployment/)
  await rejects(handlers.ensureScheduled(daily, { sourceRevision, scheduledFor }), /Invalid/)
  await handlers.ensureScheduled(daily, { sourceRevision })
  await handlers.ensureScheduled(daily, { sourceRevision })
  await handlers.runScheduled(daily, { scheduledFor })
  expect(timers).toHaveLength(1)
  expect(timers[0]).toMatchObject({
    service: 'BaynJevRehearsal',
    key: 'daily',
    method: 'runScheduled',
    delay: 60_000,
    parameter: { scheduledFor },
    idempotencyKey: 'jev-rehearsal-' + scheduledFor,
  })
  expect(await handlers.status(daily)).toEqual({
    enabled: true,
    sourceRevision,
    nextScheduledFor: scheduledFor,
    lastReceipt: null,
  })
})

test('a late wake consumes no claim and always schedules the following weekday', async () => {
  const { handlers, context, timers, clock } = fixture()
  const daily = context('daily')
  await handlers.ensureScheduled(daily, { sourceRevision })
  clock(at + 120_000)
  await handlers.runScheduled(daily, { scheduledFor })
  await handlers.runScheduled(daily, { scheduledFor })
  expect(timers).toHaveLength(2)
  expect(await handlers.status(daily)).toMatchObject({
    nextScheduledFor: following,
    lastReceipt: { scheduledFor, status: 'MISSED', usage: null, durationMs: 0 },
  })
})

test('the reservation binds one nonce, one build and one timely claim even after a retry', async () => {
  const { handlers, context, clock } = fixture()
  const guard = context('claim')
  expect(await handlers.reserve(guard, { scheduledFor })).toBeNull()
  clock(at + 119_999)
  const reservation = await handlers.reserve(guard, { scheduledFor })
  expect(reservation).toMatchObject({ scheduledFor, sourceRevision })
  expect(await handlers.reserve(guard, { scheduledFor })).toBeNull()
  expect(await handlers.consume(guard, { ...reservation, sourceRevision: 'b'.repeat(40) })).toBe(false)
  expect(await handlers.consume(guard, { ...reservation, nonce: 'forged' })).toBe(false)
  expect(await handlers.consume(guard, reservation)).toBe(true)
  expect(await handlers.consume(guard, reservation)).toBe(false)
  expect(await handlers.reserve(guard, { scheduledFor })).toBeNull()
  clock(Date.parse(following))
  const late = await handlers.reserve(guard, { scheduledFor: following })
  clock(Date.parse(following) + 120_000)
  expect(await handlers.consume(guard, late)).toBe(false)
})

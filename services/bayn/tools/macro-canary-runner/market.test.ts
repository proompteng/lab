import { expect, test } from 'bun:test'
import { Effect, Redacted } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { makeAlpaca, paperOrigin } from './alpaca'
import { readWindow } from './market'

const calendar = [
  { date: '2026-11-25', open: '09:30', close: '16:00' },
  { date: '2026-11-27', open: '09:30', close: '13:00' },
  { date: '2026-11-30', open: '09:30', close: '16:00' },
  { date: '2026-12-01', open: '09:30', close: '16:00' },
] as const
const mondayOpen = '2026-11-30T14:30:00.000Z'
const tuesdayOpen = '2026-12-01T14:30:00.000Z'
const fixtureCredential = Redacted.make('fixture')

const planningWindow = (timestamp: string, nextOpen = mondayOpen) => {
  const http = HttpClient.make((request, url) => {
    if (request.method !== 'GET') return Effect.die('Unexpected mutating request')
    switch (url.pathname) {
      case '/v2/calendar':
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(calendar)))
      case '/v2/clock':
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ timestamp, next_open: nextOpen, is_open: false })),
        )
      default:
        return Effect.die('Unexpected provider request')
    }
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      const alpaca = yield* makeAlpaca(paperOrigin, fixtureCredential, fixtureCredential)
      return yield* readWindow(alpaca, Date.parse(timestamp), calendar[0].date, 2)
    }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
  )
}

test.each(['2026-11-28T01:20:00.000Z', '2026-11-30T14:27:59.000Z'])(
  'uses the Black Friday close and Monday open at %s',
  async (timestamp) => {
    expect(await planningWindow(timestamp)).toMatchObject({
      lastDate: '2026-11-27',
      lastCloseAt: '2026-11-27T18:00:00.000Z',
      barEnd: '2026-11-27T18:00:00.000Z',
      executionDate: '2026-11-30',
      executionOpenAt: mondayOpen,
      cutoff: Date.parse('2026-11-30T14:28:00.000Z'),
    })
  },
)

test.each(['2026-11-28T01:14:59.000Z', '2026-11-30T14:28:00.000Z'])(
  'rejects planning outside the Black Friday to Monday window at %s',
  async (timestamp) => {
    await expect(planningWindow(timestamp)).rejects.toThrow('Outside the finalized-bar / next-open planning window')
  },
)

test('uses the Monday regular close for the Tuesday open', async () => {
  expect(await planningWindow('2026-12-01T01:20:00.000Z', tuesdayOpen)).toMatchObject({
    lastDate: '2026-11-30',
    lastCloseAt: '2026-11-30T21:00:00.000Z',
    executionDate: '2026-12-01',
    executionOpenAt: tuesdayOpen,
  })
})

import { expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { Effect } from 'effect'

import {
  alwaysReplay,
  deployRestate,
  describeRestate,
  json,
  localTargets,
} from '@/src/restate/local-restate.test-support'
import { history, panel } from '@/src/strategy/deterministic-intraday-core/core-test-support'
import { decide, settleCut, type Journal } from './book'
import { minuteMs, quoteWindowMs, type Market } from './data'
import { openChallenge } from './challenge'
import { ShadowQuoteError } from './quotes'
import { shadowHandlers, shadowKey, shadowService, resultKey, trialKey } from './runtime'

describeRestate('intraday shadow close', () => {
  test('replays a failed consolidated read at the same cut without issuing another trade or re-reading settled marks', async () => {
    const { admin, ingress } = localTargets()
    const tape = panel(210)
    const day = { session: tape.session, minutes: tape.minutes, openMs: Date.now() - 86_400_000 }
    const revision = 'a'.repeat(40)
    const quotes = (at: number) =>
      Object.fromEntries(
        ['AMD', 'QQQ'].map((s) => [
          s,
          { at: new Date(at + 1).toISOString(), bid: 100, ask: 100.1, bidSize: 20, askSize: 25 },
        ]),
      )
    const apply = (journal: Journal, through: number) => {
      const at = day.openMs + (through + 1) * minuteMs + 5000
      return settleCut(
        journal,
        {
          ...decide(tape, history, through, journal),
          through,
          at,
          revision,
          inputHash: 'b'.repeat(64),
          bars: { expected: 1, missing: 0, empty: false },
          late: false,
          skipped: 0,
          screen: null,
          gaps: {},
        },
        quotes(at),
      )
    }
    const journal = apply(
      apply(
        {
          session: day.session,
          openMs: day.openMs,
          minutes: day.minutes,
          historyHash: 'c'.repeat(64),
          cuts: [],
          tickets: [],
        },
        1,
      ),
      59,
    )
    const [entry, exit] = journal.cuts.map((cut) => cut.at)
    const plan = openChallenge(null, {
      session: day.session,
      previous: history.at(-1)!.session,
      openMs: day.openMs,
      now: day.openMs - 10_000,
      revision,
    })
    const requests: [string, number, number][] = []
    const unexpected = async (): Promise<never> => {
      throw new Error('Unexpected market access')
    }
    const future = day.openMs + 2 * 86_400_000
    const market: Market = {
      revision,
      calendar: async () => [
        ...history.map((h) => ({ ...day, session: h.session })),
        day,
        { ...day, session: '2026-11-30', openMs: future },
      ],
      bars: unexpected,
      closes: unexpected,
      indications: unexpected,
      quotes: unexpected,
      audit: async (names, at, end) => {
        expect(names).toHaveLength(1)
        const name = names[0]!
        requests.push([name, at, end])
        if (requests.length === 4)
          throw new ShadowQuoteError({ reason: 'status', status: 429, message: 'rate limited hedge' })
        return { [name]: quotes(at)[name]! }
      },
    }
    const handlers = shadowHandlers(market)
    const scheduled = day.openMs
    const owner = alwaysReplay(
      restate.object({
        name: shadowService,
        handlers: {
          ...handlers,
          seed: async (ctx: restate.ObjectContext) => {
            ctx.set('window', { day, previous: [] })
            ctx.set('next', scheduled)
            ctx.set('warm', { key: resultKey(day.session), hash: journal.historyHash, previousClose: {} })
            ctx.set(resultKey(day.session), journal)
            ctx.set(trialKey(day.session), { plan, close: null, failure: null })
          },
        },
      }),
    )
    const route = `${ingress}/${shadowService}/${shadowKey}`
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* deployRestate(admin, [owner])
          expect(yield* json(`${admin}/services/${shadowService}`)).toMatchObject({ inactivity_timeout: '0s' })
          yield* json(route + '/seed', {})
          yield* json(route + '/tick', scheduled)
          yield* json(route + '/tick', scheduled)
          const result = yield* json(route + '/results', { session: day.session })
          expect(result).toMatchObject({
            tickets: journal.tickets,
            comparison: { eligible: 1, matched: 1, missing: [] },
            complete: false,
            challenge: { plan, close: { session: day.session, marks: { 'W9-1': null } }, failure: null },
          })
          expect(yield* json(route + '/status', {})).toMatchObject({
            challenge: { plan: { session: '2026-11-30', sessions: 1, blocked: null, weights: {} }, close: null },
          })
          expect(requests).toEqual([
            ['AMD', entry, entry! + quoteWindowMs],
            ['QQQ', entry, entry! + quoteWindowMs],
            ['AMD', exit, exit! + quoteWindowMs],
            ['QQQ', exit, exit! + quoteWindowMs],
            ['QQQ', exit, exit! + quoteWindowMs],
          ])
        }),
      ),
    )
  }, 30000)
})

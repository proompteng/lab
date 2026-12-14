import { expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import { JevClient, JevError } from '../jev/client'
import { JevFailure } from '../jev/contract'
import { makeV48ShadowRuntime } from '../jev/runtime'
import { decodeV48Cut, prepareV48Cut } from '../jev/v48-cut'
import { completeV48Decision } from '../jev/v48-decision'
import { v48Failure } from '../jev/v48-source'
import {
  acknowledgment,
  atCut,
  clientFor,
  completedHalf,
  corporateActionsFor,
  feedFor,
  full,
  holdingCut,
  initialNames,
  priorDates,
  priorSource,
  stamp,
  v48Cut,
} from '../jev/v48.test-support'
import { bar } from '../strategy/deterministic-intraday-core/core-test-support'
import { describeNativeJevPostgres } from './jev-native-postgres.test-support'
import { postgresMigrations } from './postgres-migrations'
import { makeV48ShadowStore } from './v48-shadow-postgres'

const authority = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return yield* sql`SELECT s.maximum, s.effective, g.strategy_parameter_schema_version, s.kill_state,
    to_jsonb(s)::text AS state, to_jsonb(g)::text AS generation
    FROM authority_state s JOIN authority_generations g USING (generation_hash)`
})
const neverDispatch = () => {
  throw new Error('Unexpected second dispatch')
}
const cutAtMinute = (minute: number) => {
  const base = v48Cut(14)
  const fullDay = completedHalf()
  const calendar = fullDay.calendar
  const count = minute + 1
  const observedAt = stamp(calendar.regularOpenAt, count, 2)
  const one = Object.fromEntries(
    Object.keys(base.source.one).map((symbol) => [symbol, fullDay.one[symbol]!.slice(0, count)]),
  )
  const five = Object.fromEntries(
    Object.keys(base.source.five).map((symbol) => [symbol, fullDay.five[symbol]!.slice(0, Math.floor(count / 5))]),
  )
  return {
    ...base,
    decisionMinute: minute,
    source: { ...base.source, observedAt, corporateActions: corporateActionsFor(calendar.date, observedAt), one, five },
    subscriptions: Array.from({ length: count }, () => [acknowledgment(initialNames, calendar.regularOpenAt)]),
    quotes: base.quotes.map((quote) => ({ ...quote, event_at: observedAt, ingested_at: observedAt })),
    book: { ...base.book, asOf: observedAt },
  }
}
const shiftCutToCalendar = (cut: ReturnType<typeof v48Cut>, calendar: typeof full) => {
  const delta = Date.parse(calendar.regularOpenAt) - Date.parse(cut.source.calendar.regularOpenAt)
  const shift = (iso: string) => new Date(Date.parse(iso) + delta).toISOString()
  const shiftPanel = (panel: typeof cut.source.one) =>
    Object.fromEntries(
      Object.entries(panel).map(([symbol, series]) => [
        symbol,
        series.map((item) =>
          item === null ? null : { ...item, barStartAt: shift(item.barStartAt), receivedAt: shift(item.receivedAt) },
        ),
      ]),
    )
  const observedAt = shift(cut.source.observedAt)
  return {
    ...cut,
    source: {
      ...cut.source,
      calendar,
      observedAt,
      corporateActions: corporateActionsFor(calendar.date, observedAt, [], ['2026-11-27']),
      preOpen: shiftPanel(cut.source.preOpen!),
      one: shiftPanel(cut.source.one),
      five: shiftPanel(cut.source.five),
    },
    subscriptions: cut.subscriptions.map((entry) => {
      if (entry === null) return null
      const shifted = entry.map((ack) => ({
        ...ack,
        requestedAt: shift(ack.requestedAt),
        acknowledgedAt: shift(ack.acknowledgedAt),
      }))
      return [shifted[0]!, ...shifted.slice(1)] as const
    }),
    quotes: cut.quotes.map((quote) => ({
      ...quote,
      event_at: shift(quote.event_at),
      ingested_at: shift(quote.ingested_at),
    })),
    book: { ...cut.book, asOf: shift(cut.book.asOf) },
  }
}

describeNativeJevPostgres(
  (postgres) => {
    test('0247 runs without acquiring even a read lock on v47 PAPER authority and leaves the exact row unchanged', async () => {
      const before = await postgres.runtime.runPromise(authority)
      expect(before).toEqual([
        expect.objectContaining({
          maximum: 'PAPER',
          effective: 'PAPER',
          kill_state: 'CLEAR',
          strategy_parameter_schema_version: 'bayn.jev.protocol.v47',
        }),
      ])
      const challenger = postgres.makeAdditionalRuntime()
      try {
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* sql.withTransaction(
              Effect.gen(function* () {
                // A conflicting table lock in this disposable clone catches SELECT as well as UPDATE.
                yield* sql`LOCK TABLE authority_state, authority_generations IN ACCESS EXCLUSIVE MODE`
                yield* Effect.promise(() => challenger.runPromise(postgresMigrations))
              }),
            )
          }),
        )
      } finally {
        await challenger.dispose()
      }
      expect(await postgres.runtime.runPromise(authority)).toEqual(before)
    })

    test('prior-only reference settlement, one durable batch, cold retained replay and BE30 lineage share no funded journal', async () => {
      const before = await postgres.runtime.runPromise(authority)
      const cut = { ...v48Cut(), chartSymbol: 'AMD' }
      const day = cut.source.calendar.date
      let calls = 0
      const client = clientFor(cut)
      const original = await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          for (let i = 0; i < 40; i++) {
            const source = priorSource(i)
            const settled = yield* runtime.settle(source)
            expect(settled.returns).toHaveLength(4)
            if (i === 0) {
              expect(yield* runtime.settle(source)).toEqual(settled)
              const conflict = { ...source, previousClose: { ...source.previousClose, AMD: 99 } }
              expect(Result.isFailure(yield* Effect.result(runtime.settle(conflict)))).toBe(true)
            }
          }
          const store = yield* makeV48ShadowStore
          const second = priorSource(1).calendar
          expect(yield* store.prior(second.date, second.regularOpenAt)).toHaveLength(1)
          const run = runtime.run(cut, feedFor(cut)).pipe(
            Effect.provideService(JevClient, {
              evaluate: (input) => {
                calls++
                return client.evaluate(input)
              },
            }),
          )
          const first = yield* atCut(cut.source.observedAt, run)
          expect(first.replayed).toBe(false)
          expect(first.decision.status).toBe('admitted')
          const evidence = yield* store.read(day, 14)
          expect(evidence.history).toHaveLength(40)
          expect(evidence.document).toMatchObject({
            batch: { requestHash: first.decision.outcome.jev!.inference!.requestHash },
          })
          expect(evidence.decision).toEqual(first.decision)
          expect(yield* sql`SELECT document FROM v48_shadow_inferences`).toEqual([
            { document: first.decision.outcome.jev!.inference },
          ])
          expect(yield* atCut(cut.source.observedAt, run)).toEqual({ ...first, replayed: true })
          expect(calls).toBe(1)
          const [journals] = yield* sql`SELECT
            (SELECT count(*)::int FROM v48_shadow_cuts) AS cuts,
            (SELECT count(*)::int FROM v48_shadow_decisions) AS decisions,
            (SELECT count(*)::int FROM jev_evaluation_requests) AS requests,
            (SELECT count(*)::int FROM intents) AS intents`
          expect(journals).toEqual({ cuts: 1, decisions: 1, requests: 0, intents: 0 })
          return first
        }),
      )
      await postgres.restartRuntime()
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          expect(yield* runtime.replay(day, 14)).toEqual(original.decision)
          const next = holdingCut()
          const changed = {
            ...next,
            source: {
              ...next.source,
              one: { ...next.source.one, SPY: next.source.one['SPY']!.map((bar, i) => (i === 0 ? null : bar)) },
            },
          }
          const run = (input: typeof next) =>
            atCut(
              input.source.observedAt,
              runtime.run(input, feedFor(input)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
            )
          expect(Result.isFailure(yield* Effect.result(run(changed)))).toBe(true)
          const replacement = yield* run(next)
          expect(replacement.decision.management[0]).toMatchObject({ action: 'replace', keepExistingStopActive: true })
          expect(yield* runtime.replay(day, 16)).toEqual(replacement.decision)
          const unconfirmed = yield* run(holdingCut(17))
          expect(unconfirmed.decision.management[0]).toMatchObject({ action: 'reconcile' })
          expect(yield* runtime.replay(day, 17)).toEqual(unconfirmed.decision)
          expect(yield* sql`SELECT slot FROM v48_shadow_be30`).toEqual([{ slot: 2 }])
          const source = completedHalf()
          const revised = {
            ...source,
            one: { ...source.one, SPY: source.one['SPY']!.map((bar, i) => (i === 0 ? null : bar)) },
          }
          expect(Result.isFailure(yield* Effect.result(runtime.settle(revised)))).toBe(true)
          const daily = yield* runtime.settle(source)
          expect(daily.returns.some((value) => value !== 0)).toBe(true)
          expect(yield* runtime.replay(day, 14)).toEqual(original.decision)
          expect(Result.isFailure(yield* Effect.result(run(holdingCut(18))))).toBe(true)

          for (const name of [
            'v48_shadow_history',
            'v48_shadow_cuts',
            'v48_shadow_inferences',
            'v48_shadow_decisions',
            'v48_shadow_be30',
          ]) {
            expect(Result.isFailure(yield* Effect.result(sql`DELETE FROM ${sql(name)}`))).toBe(true)
          }
        }),
      )
      expect(await postgres.runtime.runPromise(authority)).toEqual(before)
    }, 60000)

    test('a lost IEX connection after inference retains the typed receipt without redispatch or targets', async () => {
      const cut = v48Cut(5, 9)
      let calls = 0
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))
          const loss = () => Effect.fail(v48Failure('Feed disconnected'))
          const run = atCut(
            cut.source.observedAt,
            runtime.run(cut, { change: loss, readOpen: loss }).pipe(
              Effect.provideService(JevClient, {
                evaluate: (input) => {
                  calls++
                  return clientFor(cut).evaluate(input)
                },
              }),
            ),
          )
          const result = yield* Effect.result(run)
          expect(result).toMatchObject({ _tag: 'Failure', failure: { message: 'Feed disconnected' } })
          expect(Result.isFailure(yield* Effect.result(run))).toBe(true)
          expect(calls).toBe(1)
          expect(
            yield* sql`SELECT i.document->>'requestHash' AS request, c.document->'batch'->>'requestHash' AS reservation
          FROM v48_shadow_inferences i JOIN v48_shadow_cuts c USING(cut_hash)`,
          ).toEqual([
            { request: expect.stringMatching(/^[a-f0-9]{64}$/), reservation: expect.stringMatching(/^[a-f0-9]{64}$/) },
          ])
          expect(
            yield* sql`SELECT 1 FROM v48_shadow_inferences i JOIN v48_shadow_cuts c USING(cut_hash)
          WHERE i.document->>'requestHash' = c.document->'batch'->>'requestHash'`,
          ).toHaveLength(1)
          expect(yield* sql`SELECT 1 FROM v48_shadow_decisions`).toHaveLength(0)
          expect(yield* sql`SELECT 1 FROM intents`).toHaveLength(0)
        }),
      )
    }, 30000)

    test('a failed single dispatch leaves an immutable reservation, never a retry or fabricated decision', async () => {
      const cut = v48Cut(5, 9)
      let attempts = 0
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const runtime = yield* makeV48ShadowRuntime
          // A gap or breakout needs at least fourteen complete prior opening sessions.
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))
          const run = atCut(
            cut.source.observedAt,
            runtime.run(cut, feedFor(cut)).pipe(
              Effect.provideService(JevClient, {
                evaluate: () => {
                  attempts++
                  return Effect.fail(
                    new JevError({ message: 'fixture contract violation', failure: JevFailure.Response }),
                  )
                },
              }),
            ),
          )
          const results = yield* Effect.all([Effect.result(run), Effect.result(run)], { concurrency: 2 })
          expect(results.every(Result.isFailure)).toBe(true)
          expect(attempts).toBe(1)
          const sql = yield* PgClient.PgClient
          expect(yield* sql`SELECT decision_minute FROM v48_shadow_cuts`).toEqual([{ decision_minute: 5 }])
          expect(yield* sql`SELECT decision_hash FROM v48_shadow_decisions`).toHaveLength(0)
        }),
      )
    }, 30000)

    test('BE30 replacement lineage fences in-flight and stale reservations and rejects contradictory replay rows', async () => {
      const before = await postgres.runtime.runPromise(authority)
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          const store = yield* makeV48ShadowStore
          for (let i = 0; i < 40; i++) yield* runtime.settle(priorSource(i))
          const cut16 = holdingCut(16)
          const cut17 = holdingCut(17)
          const day = cut16.source.calendar.date
          const history = yield* store.prior(day, cut16.source.calendar.regularOpenAt)
          const prep16 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut16)), history, [], cut16.source.observedAt),
          )
          const prep17Stale = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut17)), history, [], cut17.source.observedAt),
          )
          expect(prep16.document.management[0]).toMatchObject({ action: 'replace', slot: 2 })
          expect(prep17Stale.document.management[0]).toMatchObject({ action: 'replace', slot: 2 })

          // Reserve minute 16 (plans BE30 replace) without completing yet: minute 17 holding cut must fail closed.
          expect(yield* store.reserve(prep16)).toBe(true)
          expect(Result.isFailure(yield* Effect.result(store.reserve(prep17Stale)))).toBe(true)
          expect(yield* sql`SELECT decision_minute FROM v48_shadow_cuts`).toEqual([{ decision_minute: 16 }])

          // Committing decision 16 without v48_shadow_be30 must roll back at transaction commit.
          const decision16 = Result.getOrThrow(
            completeV48Decision(
              prep16,
              {
                dispatchAt: cut16.source.observedAt,
                assessedAt: cut16.source.observedAt,
                finishedAt: cut16.source.observedAt,
                jev: null,
                acknowledgments: [],
                open: null,
              },
              null,
            ),
          )
          const omittedBe30 = yield* Effect.result(
            sql.withTransaction(
              sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
                VALUES (${prep16.cutHash}, ${decision16.decisionHash}, ${sql.json(decision16.decision)})`,
            ),
          )
          expect(Result.isFailure(omittedBe30)).toBe(true)
          expect(yield* sql`SELECT 1 FROM v48_shadow_decisions`).toHaveLength(0)

          // Complete minute 16 properly through store.complete: stale prep17 (replacements=[]) must still be rejected.
          yield* store.complete(prep16, decision16)
          expect(Result.isFailure(yield* Effect.result(store.reserve(prep17Stale)))).toBe(true)
          expect(yield* sql`SELECT decision_minute FROM v48_shadow_cuts`).toEqual([{ decision_minute: 16 }])

          // Fresh minute 17 sees committed slot 2 and plans reconcile instead of a second replace.
          const fresh17 = yield* atCut(
            cut17.source.observedAt,
            runtime.run(cut17, feedFor(cut17)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
          )
          expect(fresh17.decision.management[0]).toMatchObject({ action: 'reconcile', slot: 2 })
          expect(yield* runtime.replay(day, 16)).toEqual(decision16.decision)
          expect(yield* runtime.replay(day, 17)).toEqual(fresh17.decision)

          // Defense-in-depth: even if triggers were bypassed to insert a forged cut 18 with empty replacements, store.read rejects it.
          const cut18 = holdingCut(18)
          const flatAt = stamp(cut18.source.calendar.regularCloseAt, -5)
          const prep18Forged = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut18)), history, [], flatAt),
          )
          const dec18Forged = Result.getOrThrow(
            completeV48Decision(
              prep18Forged,
              {
                dispatchAt: flatAt,
                assessedAt: flatAt,
                finishedAt: flatAt,
                jev: null,
                acknowledgments: [],
                open: null,
              },
              null,
            ),
          )
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
                  VALUES (${prep18Forged.document.identity.protocolHash}, ${day}::date, 18, ${prep18Forged.cutHash}, ${sql.json(prep18Forged.document)})`,
              ),
            ),
          ).toBe(true)
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`ALTER TABLE v48_shadow_cuts DISABLE TRIGGER v48_shadow_cuts_insert_guard`
                yield* sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
                VALUES (${prep18Forged.document.identity.protocolHash}, ${day}::date, 18, ${prep18Forged.cutHash}, ${sql.json(prep18Forged.document)})`
                yield* sql`ALTER TABLE v48_shadow_cuts ENABLE TRIGGER v48_shadow_cuts_insert_guard`
                yield* sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
                VALUES (${prep18Forged.cutHash}, ${dec18Forged.decisionHash}, ${sql.json(dec18Forged.decision)})`
                expect(Result.isFailure(yield* Effect.result(store.read(day, 18)))).toBe(true)
                return yield* Effect.fail('rollback')
              }),
            )
            .pipe(Effect.flip)
        }),
      )
      expect(await postgres.runtime.runPromise(authority)).toEqual(before)
    }, 60000)

    test('stale hard_flat cuts and 120-bar openingOnly settlements succeed while retroactive bars and post-flat entries fail', async () => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const runtime = yield* makeV48ShadowRuntime
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))
          const cut14 = v48Cut(14)
          const day = cut14.source.calendar.date
          yield* atCut(
            cut14.source.observedAt,
            runtime.run(cut14, feedFor(cut14)).pipe(Effect.provideService(JevClient, clientFor(cut14))),
          )

          // Retroactive intraday bar injection for a symbol omitted at minute 14 must be rejected.
          const cut16 = v48Cut(16)
          const injectedCoin = Array.from({ length: 17 }, (_, i) => ({
            ...bar(100),
            barStartAt: stamp(cut16.source.calendar.regularOpenAt, i),
            receivedAt: stamp(cut16.source.calendar.regularOpenAt, i + 1),
          }))
          const retroactive = {
            ...cut16,
            source: { ...cut16.source, one: { ...cut16.source.one, COIN: injectedCoin } },
          }
          expect(
            Result.isFailure(
              yield* Effect.result(
                atCut(
                  retroactive.source.observedAt,
                  runtime
                    .run(retroactive, feedFor(retroactive))
                    .pipe(Effect.provideService(JevClient, clientFor(retroactive))),
                ),
              ),
            ),
          ).toBe(true)

          // Newly subscribed symbol with explicit null history for minutes 0..14 and fresh bars for 15..16 is accepted.
          const causalCoin = injectedCoin.map((item, i) => (i <= 14 ? null : item))
          const causalNewSymbol = {
            ...cut16,
            source: { ...cut16.source, one: { ...cut16.source.one, COIN: causalCoin } },
          }
          const added = yield* atCut(
            causalNewSymbol.source.observedAt,
            runtime
              .run(causalNewSymbol, feedFor(causalNewSymbol))
              .pipe(Effect.provideService(JevClient, clientFor(causalNewSymbol))),
          )
          expect(added.replayed).toBe(false)

          // Cut at decisionMinute 125 (126 one-minute bars) followed by stale-evidence hard_flat at closing deadline.
          const cut125 = cutAtMinute(125)
          const cut125WithCoin = {
            ...cut125,
            source: {
              ...cut125.source,
              one: {
                ...cut125.source.one,
                TSLA: cut125.source.one['TSLA']!.map((item, i) => (i === 16 ? cut16.source.one['TSLA']![16]! : item)),
                COIN: Array.from({ length: 126 }, (_, i) => (i <= 14 ? null : i <= 16 ? causalCoin[i]! : null)),
              },
            },
          }
          yield* atCut(
            cut125WithCoin.source.observedAt,
            runtime
              .run(cut125WithCoin, feedFor(cut125WithCoin))
              .pipe(Effect.provideService(JevClient, clientFor(cut125WithCoin))),
          )

          const held = holdingCut(16)
          const calendar = cut14.source.calendar
          const flatAt = stamp(calendar.regularCloseAt, -5)
          const flatMinute = (Date.parse(flatAt) - Date.parse(calendar.regularOpenAt)) / 60_000 - 1
          const flatCut = {
            ...held,
            source: { ...held.source, calendar, observedAt: flatAt, one: {}, five: {}, preOpen: {} },
            decisionMinute: flatMinute,
            quotes: [],
            subscriptions: [],
            book: { ...held.book, asOf: flatAt },
          }
          const flattened = yield* atCut(
            flatAt,
            runtime.run(flatCut, feedFor(held)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
          )
          expect(flattened.decision.status).toBe('hard_flat')
          expect(flattened.decision.management).toEqual([
            { action: 'flatten', slot: 2, symbol: 'TSLA', closeHedge: false },
          ])
          expect(yield* runtime.replay(day, flatMinute)).toEqual(flattened.decision)

          // After hard_flat, a non-flat cut with a stepped-back clock must fail closed.
          const postFlatNonFlat = cutAtMinute(flatMinute + 1)
          expect(
            Result.isFailure(
              yield* Effect.result(
                atCut(
                  postFlatNonFlat.source.observedAt,
                  runtime
                    .run(postFlatNonFlat, feedFor(postFlatNonFlat))
                    .pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
                ),
              ),
            ),
          ).toBe(true)

          // Settlement after hard_flat still rejects revised earlier bars, and accepts valid 120-bar openingOnly settlement.
          const fullSettlement = completedHalf()
          const openingOne: Record<string, (typeof fullSettlement.one)[string]> = {
            ...Object.fromEntries(Object.entries(fullSettlement.one).map(([k, v]) => [k, v.slice(0, 120)])),
            TSLA: fullSettlement.one['TSLA']!.slice(0, 120).map((item, i) =>
              i === 16 ? cut16.source.one['TSLA']![16]! : item,
            ),
            COIN: Array.from({ length: 120 }, (_, i) => (i <= 14 ? null : i <= 16 ? causalCoin[i]! : null)),
          }
          const openingOnly = { ...fullSettlement, one: openingOne }
          const revisedOpening = {
            ...openingOnly,
            one: { ...openingOne, SPY: openingOne['SPY']!.map((item, i) => (i === 0 ? null : item)) },
          }
          expect(
            Result.isFailure(yield* Effect.result(atCut(revisedOpening.observedAt, runtime.settle(revisedOpening)))),
          ).toBe(true)
          const settled = yield* atCut(openingOnly.observedAt, runtime.settle(openingOnly))
          expect(settled.session).toBe(day)
          expect(settled.returns).toHaveLength(4)
          expect(yield* runtime.replay(day, flatMinute)).toEqual(flattened.decision)
        }),
      )
    }, 30000)

    test('post-settlement and post-decision fences prevent late inference/decision writes and session backfill', async () => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          const store = yield* makeV48ShadowStore
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))

          // 1. Late recordInference after a fallback decision committed must fail and never poison replay.
          const cut5 = v48Cut(5)
          const day = cut5.source.calendar.date
          const fallbackRes = yield* atCut(
            cut5.source.observedAt,
            runtime.run(cut5, feedFor(cut5)).pipe(
              Effect.provideService(JevClient, {
                evaluate: () =>
                  Effect.fail(new JevError({ message: 'rate limited', failure: JevFailure.Status, status: 429 })),
              }),
            ),
          )
          expect(fallbackRes.decision.outcome.jev).toEqual({
            inference: null,
            unavailable: JevFailure.Status,
            status: 429,
          })
          const history = yield* store.prior(day, cut5.source.calendar.regularOpenAt)
          const prep5 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut5)), history, [], cut5.source.observedAt),
          )
          const inf5 = yield* clientFor(cut5).evaluate(prep5.entries!.batch!.request)
          expect(
            Result.isFailure(yield* Effect.result(store.recordInference(fallbackRes.decision.cutHash, inf5))),
          ).toBe(true)
          expect(yield* runtime.replay(day, 5)).toEqual(fallbackRes.decision)

          // 2. Reserve minute 14, then settle the session before minute 14 finishes: late recordInference and complete must fail.
          const cut14 = v48Cut(14)
          const prep14 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut14)), history, [], cut14.source.observedAt),
          )
          expect(yield* store.reserve(prep14)).toBe(true)
          const fullSettlement = completedHalf()
          yield* atCut(fullSettlement.observedAt, runtime.settle(fullSettlement))
          const expired14 = Result.getOrThrow(
            completeV48Decision(
              prep14,
              {
                dispatchAt: prep14.document.deadline,
                assessedAt: prep14.document.deadline,
                finishedAt: prep14.document.deadline,
                jev: null,
                acknowledgments: [],
                open: null,
              },
              null,
            ),
          )
          expect(Result.isFailure(yield* Effect.result(store.complete(prep14, expired14)))).toBe(true)
          expect(yield* sql`SELECT 1 FROM v48_shadow_decisions WHERE cut_hash = ${prep14.cutHash}`).toHaveLength(0)

          // 3. Also test post-settlement recordInference on a reserved batch cut (minute 6 on a fresh day) directly:
          const cutLater5 = shiftCutToCalendar(v48Cut(5), full)
          const laterHistory = yield* store.prior(full.date, full.regularOpenAt)
          const prepLater5 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cutLater5)), laterHistory, [], cutLater5.source.observedAt),
          )
          expect(prepLater5.entries?.batch).not.toBeNull()
          expect(yield* store.reserve(prepLater5)).toBe(true)
          const infLater5 = yield* clientFor(cutLater5).evaluate(prepLater5.entries!.batch!.request)
          const laterFullObservedAt = stamp(full.regularCloseAt, 0, 2)
          const laterFullSettlement = {
            ...fullSettlement,
            calendar: full,
            observedAt: laterFullObservedAt,
            corporateActions: corporateActionsFor(full.date, laterFullObservedAt, [], ['2026-11-27']),
            preOpen: Object.fromEntries(
              Object.entries(fullSettlement.preOpen ?? {}).map(([symbol, series]) => [
                symbol,
                series.map((item, i) =>
                  item === null
                    ? null
                    : {
                        ...item,
                        barStartAt: stamp(full.regularOpenAt, i - 5),
                        receivedAt: stamp(full.regularOpenAt, i - 4),
                      },
                ),
              ]),
            ),
            one: Object.fromEntries(
              Object.entries(fullSettlement.one).map(([symbol, series]) => [
                symbol,
                series.slice(0, 120).map((item, i) =>
                  item === null
                    ? null
                    : {
                        ...item,
                        barStartAt: stamp(full.regularOpenAt, i),
                        receivedAt: stamp(full.regularOpenAt, i + 1),
                      },
                ),
              ]),
            ),
            five: Object.fromEntries(
              Object.entries(fullSettlement.five).map(([symbol, series]) => [
                symbol,
                Array.from({ length: 78 }, (_, i) => {
                  const base = series[i] ?? null
                  return base === null
                    ? null
                    : {
                        ...base,
                        barStartAt: stamp(full.regularOpenAt, 5 * i),
                        receivedAt: stamp(full.regularOpenAt, 5 * i + 5),
                      }
                }),
              ]),
            ),
          }
          yield* atCut(laterFullSettlement.observedAt, runtime.settle(laterFullSettlement))
          expect(Result.isFailure(yield* Effect.result(store.recordInference(prepLater5.cutHash, infLater5)))).toBe(
            true,
          )
          expect(yield* sql`SELECT 1 FROM v48_shadow_inferences WHERE cut_hash = ${prepLater5.cutHash}`).toHaveLength(0)
        }),
      )
    }, 30000)

    test('0247 enforces cross-table day/protocol/hash bindings, session chronology and defense-in-depth replay window checks', async () => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          const store = yield* makeV48ShadowStore
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))

          // Reserve on later session 2026-11-30 first (unsettled): backfilling earlier 2026-11-27 must fail closed.
          const cutEarly = v48Cut(5)
          const cutLater = shiftCutToCalendar(cutEarly, full)
          const laterRes = yield* atCut(
            cutLater.source.observedAt,
            runtime.run(cutLater, feedFor(cutLater)).pipe(Effect.provideService(JevClient, clientFor(cutLater))),
          )
          expect(laterRes.decision.status).toBe('admitted')
          expect(
            Result.isFailure(
              yield* Effect.result(
                atCut(
                  cutEarly.source.observedAt,
                  runtime.run(cutEarly, feedFor(cutEarly)).pipe(Effect.provideService(JevClient, clientFor(cutEarly))),
                ),
              ),
            ),
          ).toBe(true)

          // Cross-protocol / cross-day / non-replace v48_shadow_be30 insert must fail.
          const [{ protocol_hash: storedProtocol }] = yield* sql<{ protocol_hash: string }>`
            SELECT protocol_hash FROM v48_shadow_cuts LIMIT 1`
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_be30 (protocol_hash, session_date, slot, cut_hash)
                  VALUES (${'f'.repeat(64)}, '2099-01-01'::date, 9, ${laterRes.decision.cutHash})`,
              ),
            ),
          ).toBe(true)
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_be30 (protocol_hash, session_date, slot, cut_hash)
                  VALUES (${storedProtocol}, ${full.date}::date, 9, ${laterRes.decision.cutHash})`,
              ),
            ),
          ).toBe(true)

          // Decision contradicting v48_shadow_inferences (discarding a recorded inference) must fail at DB trigger.
          const cutLater6 = shiftCutToCalendar(v48Cut(6), full)
          const history = yield* store.prior(full.date, full.regularOpenAt)
          const prepLater6 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cutLater6)), history, [], cutLater6.source.observedAt),
          )
          expect(yield* store.reserve(prepLater6)).toBe(true)
          const cutLater6Batch = prepLater6.entries?.batch
          if (cutLater6Batch != null) {
            const infLater6 = yield* clientFor(cutLater6).evaluate(cutLater6Batch.request)
            yield* store.recordInference(prepLater6.cutHash, infLater6)
            const fabricatedNullDec = Result.getOrThrow(
              completeV48Decision(
                prepLater6,
                {
                  dispatchAt: prepLater6.document.deadline,
                  assessedAt: prepLater6.document.deadline,
                  finishedAt: prepLater6.document.deadline,
                  jev: null,
                  acknowledgments: [],
                  open: null,
                },
                null,
              ),
            )
            expect(
              Result.isFailure(
                yield* Effect.result(
                  sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
                    VALUES (${prepLater6.cutHash}, ${fabricatedNullDec.decisionHash}, ${sql.json(fabricatedNullDec.decision)})`,
                ),
              ),
            ).toBe(true)
          }

          // Inference on a null-batch cut (minute 15 expired) and mismatched requestHash must fail.
          const cutLater15 = shiftCutToCalendar(v48Cut(15), full)
          const prepLater15 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cutLater15)), history, [], stamp(full.regularOpenAt, 17)),
          )
          expect(prepLater15.document.status).toBe('expired')
          expect(prepLater15.document.batch).toBeNull()
          expect(yield* store.reserve(prepLater15)).toBe(true)
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_inferences (cut_hash, document)
                  VALUES (${prepLater15.cutHash}, ${sql.json({
                    requestHash: 'a'.repeat(64),
                    responseHash: 'b'.repeat(64),
                    response: { answers: {} },
                  })})`,
              ),
            ),
          ).toBe(true)

          // String roundTripBps "2" and forged priorHashes in v48_shadow_history must fail at DB layer.
          const [{ document: sampleHistoryDoc }] = yield* sql<{ document: Record<string, unknown> }>`
            SELECT document FROM v48_shadow_history ORDER BY session_date DESC LIMIT 1`
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_history (protocol_hash, session_date, history_hash, document)
                  VALUES (${storedProtocol}, '2026-12-01'::date, ${'a'.repeat(64)}, ${sql.json({
                    ...sampleHistoryDoc,
                    roundTripBps: '2',
                    source: {
                      ...(sampleHistoryDoc['source'] as Record<string, unknown>),
                      calendar: {
                        date: '2026-12-01',
                        sessionOpenAt: '2026-12-01T13:00:00.000Z',
                        regularOpenAt: '2026-12-01T14:30:00.000Z',
                        regularCloseAt: '2026-12-01T21:00:00.000Z',
                        sessionCloseAt: '2026-12-01T22:00:00.000Z',
                      },
                      observedAt: '2026-12-01T21:00:00.002Z',
                    },
                  })})`,
              ),
            ),
          ).toBe(true)
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_history (protocol_hash, session_date, history_hash, document)
                  VALUES (${storedProtocol}, '2026-12-01'::date, ${'b'.repeat(64)}, ${sql.json({
                    ...sampleHistoryDoc,
                    priorHashes: [],
                    source: {
                      ...(sampleHistoryDoc['source'] as Record<string, unknown>),
                      calendar: {
                        date: '2026-12-01',
                        sessionOpenAt: '2026-12-01T13:00:00.000Z',
                        regularOpenAt: '2026-12-01T14:30:00.000Z',
                        regularCloseAt: '2026-12-01T21:00:00.000Z',
                        sessionCloseAt: '2026-12-01T22:00:00.000Z',
                      },
                      observedAt: '2026-12-01T21:00:00.002Z',
                    },
                  })})`,
              ),
            ),
          ).toBe(true)

          // Direct SQL out-of-order decision_minute (< 15) and truncated history=[] cut must fail.
          const cutLater10 = shiftCutToCalendar(v48Cut(10), full)
          const prepLater10 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cutLater10)), history, [], stamp(full.regularOpenAt, 17)),
          )
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
                  VALUES (${prepLater10.document.identity.protocolHash}, ${full.date}::date, 10, ${prepLater10.cutHash}, ${sql.json(prepLater10.document)})`,
              ),
            ),
          ).toBe(true)
          const cutLater16 = shiftCutToCalendar(v48Cut(16), full)
          const prepLater16Truncated = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cutLater16)), [], [], stamp(full.regularOpenAt, 18)),
          )
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
                  VALUES (${prepLater16Truncated.document.identity.protocolHash}, ${full.date}::date, 16, ${prepLater16Truncated.cutHash}, ${sql.json(prepLater16Truncated.document)})`,
              ),
            ),
          ).toBe(true)

          // Defense-in-depth: even if insert trigger were bypassed for a truncated history cut, store.read rejects it.
          const decLater16Truncated = Result.getOrThrow(
            completeV48Decision(
              prepLater16Truncated,
              {
                dispatchAt: stamp(full.regularOpenAt, 18),
                assessedAt: stamp(full.regularOpenAt, 18),
                finishedAt: stamp(full.regularOpenAt, 18),
                jev: null,
                acknowledgments: [],
                open: null,
              },
              null,
            ),
          )
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`ALTER TABLE v48_shadow_cuts DISABLE TRIGGER v48_shadow_cuts_insert_guard`
                yield* sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
                VALUES (${prepLater16Truncated.document.identity.protocolHash}, ${full.date}::date, 16, ${prepLater16Truncated.cutHash}, ${sql.json(prepLater16Truncated.document)})`
                yield* sql`ALTER TABLE v48_shadow_cuts ENABLE TRIGGER v48_shadow_cuts_insert_guard`
                yield* sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
                VALUES (${prepLater16Truncated.cutHash}, ${decLater16Truncated.decisionHash}, ${sql.json(decLater16Truncated.decision)})`
                expect(Result.isFailure(yield* Effect.result(store.read(full.date, 16)))).toBe(true)
                return yield* Effect.fail('rollback')
              }),
            )
            .pipe(Effect.flip)
        }),
      )
    }, 30000)

    test('concurrent multi-connection BE30 races, concurrent settlements and read-only replay preserve exact invariants', async () => {
      const peer = postgres.makeAdditionalRuntime()
      try {
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            yield* postgresMigrations
            const runtime = yield* makeV48ShadowRuntime
            for (let i = 0; i < 40; i++) yield* runtime.settle(priorSource(i))
          }),
        )
        const cut16 = holdingCut(16)
        const cut17 = holdingCut(17)
        const day = cut16.source.calendar.date
        const runOn = (rt: typeof postgres.runtime, cut: typeof cut16) =>
          rt.runPromise(
            Effect.result(
              atCut(
                cut.source.observedAt,
                Effect.flatMap(makeV48ShadowRuntime, (runtime) =>
                  runtime.run(cut, feedFor(cut)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
                ),
              ),
            ),
          )
        const [r16, r17] = await Promise.all([runOn(postgres.runtime, cut16), runOn(peer, cut17)])
        // Exactly one cut commits the single BE30 replacement slot; never two replaces or a wedged contradictory row.
        expect([r16, r17].some(Result.isSuccess)).toBe(true)
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            expect(yield* sql`SELECT slot FROM v48_shadow_be30`).toEqual([{ slot: 2 }])
            const cuts = yield* sql<{ decision_minute: number }>`
              SELECT decision_minute FROM v48_shadow_cuts ORDER BY decision_minute`
            const decisions = yield* sql<{ cut_hash: string }>`SELECT cut_hash FROM v48_shadow_decisions`
            expect(decisions).toHaveLength(cuts.length)
            // If minute 16 won the race and 17 was rejected for stale lineage, a fresh sequential 17 now reconciles cleanly.
            if (Result.isSuccess(r16) && Result.isFailure(r17)) {
              const runtime = yield* makeV48ShadowRuntime
              const next17 = yield* atCut(
                cut17.source.observedAt,
                runtime.run(cut17, feedFor(cut17)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
              )
              expect(next17.decision.management[0]).toMatchObject({ action: 'reconcile', slot: 2 })
            }
          }),
        )

        // Concurrent identical + conflicting settlements across two connections serialize cleanly.
        const source = completedHalf()
        const conflict = { ...source, previousClose: { ...source.previousClose, AMD: 99 } }
        const settleOn = (rt: typeof postgres.runtime, payload: typeof source) =>
          rt.runPromise(
            Effect.result(
              atCut(
                payload.observedAt,
                Effect.flatMap(makeV48ShadowRuntime, (runtime) => runtime.settle(payload)),
              ),
            ),
          )
        const [s1, s2, sConflict] = await Promise.all([
          settleOn(postgres.runtime, source),
          settleOn(peer, source),
          settleOn(peer, conflict),
        ])
        expect(Result.isSuccess(s1)).toBe(true)
        expect(Result.isSuccess(s2)).toBe(true)
        if (Result.isSuccess(s1) && Result.isSuccess(s2)) expect(s1.success).toEqual(s2.success)
        expect(Result.isFailure(sConflict)).toBe(true)

        // Verify read-only replay succeeds under SET TRANSACTION READ ONLY (matching --v48-shadow --replay).
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const runtime = yield* makeV48ShadowRuntime
            const store = yield* makeV48ShadowStore
            const [{ decision_minute: recordedMinute }] = yield* sql<{ decision_minute: number }>`
              SELECT decision_minute FROM v48_shadow_cuts WHERE session_date = ${day}::date ORDER BY decision_minute LIMIT 1`
            const replayed = yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`SET TRANSACTION READ ONLY`
                return yield* runtime.replay(day, recordedMinute)
              }),
            )
            expect(replayed.management[0]).toMatchObject({ action: 'replace', slot: 2 })

            // Cache eviction regression: fill 40-entry cache with sessions 1..40 (days 1..40), then load older window 0..39.
            const latestWindow = yield* store.prior('2026-12-01', '2026-12-01T14:30:00.000Z')
            expect(latestWindow).toHaveLength(40)
            const olderWindow = yield* store.prior(day, cut16.source.calendar.regularOpenAt)
            expect(olderWindow).toHaveLength(40)
            expect(olderWindow.every((entry) => entry !== undefined && entry.tape.session < day)).toBe(true)
            expect(olderWindow[0]!.tape.session).toBe(priorSource(0).calendar.date)
            expect(olderWindow[1]!.tape.session).toBe(priorSource(1).calendar.date)
          }),
        )
      } finally {
        await peer.dispose()
      }
    }, 60000)

    test('unfinished BE30 replacement cut cannot complete after a closing hard_flat cut or break flat replay', async () => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          const store = yield* makeV48ShadowStore
          for (let i = 0; i < 40; i++) yield* runtime.settle(priorSource(i))
          const cut16 = holdingCut(16)
          const day = cut16.source.calendar.date
          const history = yield* store.prior(day, cut16.source.calendar.regularOpenAt)
          const prep16 = Result.getOrThrow(
            prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut16)), history, [], cut16.source.observedAt),
          )
          expect(prep16.document.management[0]).toMatchObject({ action: 'replace', slot: 2 })
          expect(yield* store.reserve(prep16)).toBe(true)

          // Safety flatten at closing deadline succeeds despite unfinished minute 16 replacement.
          const calendar = cut16.source.calendar
          const flatAt = stamp(calendar.regularCloseAt, -5)
          const flatMinute = (Date.parse(flatAt) - Date.parse(calendar.regularOpenAt)) / 60_000 - 1
          const flatCut = {
            ...cut16,
            source: { ...cut16.source, calendar, observedAt: flatAt, one: {}, five: {}, preOpen: {} },
            decisionMinute: flatMinute,
            quotes: [],
            subscriptions: [],
            book: { ...cut16.book, asOf: flatAt },
          }
          const flattened = yield* atCut(
            flatAt,
            runtime.run(flatCut, feedFor(cut16)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
          )
          expect(flattened.decision.status).toBe('hard_flat')

          // Late completion of unfinished minute 16 must fail closed (store.complete and direct SQL), preserving flat replay.
          const lateDecision16 = Result.getOrThrow(
            completeV48Decision(
              prep16,
              {
                dispatchAt: cut16.source.observedAt,
                assessedAt: cut16.source.observedAt,
                finishedAt: cut16.source.observedAt,
                jev: null,
                acknowledgments: [],
                open: null,
              },
              null,
            ),
          )
          expect(Result.isFailure(yield* Effect.result(store.complete(prep16, lateDecision16)))).toBe(true)
          expect(
            Result.isFailure(
              yield* Effect.result(
                sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
                  VALUES (${prep16.cutHash}, ${lateDecision16.decisionHash}, ${sql.json(lateDecision16.decision)})`,
              ),
            ),
          ).toBe(true)
          expect(yield* sql`SELECT 1 FROM v48_shadow_be30`).toHaveLength(0)
          expect(yield* runtime.replay(day, flatMinute)).toEqual(flattened.decision)
        }),
      )
    }, 60000)

    test('PG replay across composed forward/reverse splits, legacy protocolHash separation, and mid-day CA outage held-risk continuity', async () => {
      const before = await postgres.runtime.runPromise(authority)
      const legacyProtocolHash = '1cf5103858b662b847f86495b0e6ae22e46910763f8bce91476642c6eb86c008'
      const priorIexContinuityProtocolHash = '6b3a1ea876fab8eac9d4cc44a9b639bac633ed70321d82aa075fec505b20ab92'
      const splits = [
        { symbol: 'AMD', session: priorDates[25]!, fromShares: 1, toShares: 2 },
        { symbol: 'AMD', session: priorDates[35]!, fromShares: 2, toShares: 3 },
        { symbol: 'TSLA', session: '2026-11-27' as const, fromShares: 5, toShares: 1 },
      ]
      const scaleSource = (src: ReturnType<typeof priorSource>) => {
        const date = src.calendar.date
        const ratioFor = (symbol: string, inclusive: boolean) => {
          let price = 1
          let volume = 1
          for (const s of splits) {
            if (s.symbol === symbol && (inclusive ? s.session >= date : s.session > date)) {
              price *= s.toShares / s.fromShares
              volume *= s.fromShares / s.toShares
            }
          }
          return { price, volume }
        }
        const scalePanel = (panel: typeof src.one) =>
          Object.fromEntries(
            Object.entries(panel).map(([sym, series]) => {
              const { price, volume } = ratioFor(sym, false)
              return [
                sym,
                price === 1 && volume === 1
                  ? series
                  : series.map((b) =>
                      b === null
                        ? null
                        : {
                            ...b,
                            open: b.open * price,
                            high: b.high * price,
                            low: b.low * price,
                            close: b.close * price,
                            vwap: b.vwap * price,
                            volume: b.volume * volume,
                          },
                    ),
              ]
            }),
          )
        return {
          ...src,
          corporateActions: corporateActionsFor(
            date,
            src.observedAt,
            splits
              .filter((s) => s.session <= date)
              .map((s) => ({
                symbol: s.symbol,
                session: s.session,
                knownAt: `${s.session}T12:00:00.000Z`,
                kind: 'split' as const,
                split: { fromShares: s.fromShares, toShares: s.toShares },
              })),
          ),
          previousClose: Object.fromEntries(
            Object.entries(src.previousClose).map(([sym, close]) => [
              sym,
              close === null ? null : close * ratioFor(sym, true).price,
            ]),
          ),
          ...(src.preOpen === undefined ? {} : { preOpen: scalePanel(src.preOpen) }),
          one: scalePanel(src.one),
          five: scalePanel(src.five),
        }
      }

      const day = '2026-11-27'
      const baseCut14 = v48Cut(14)
      const splitCut14 = { ...baseCut14, source: scaleSource(baseCut14.source) }
      const legacyRowDoc = (() => {
        const { corporateActions: _omit, ...legacySrc } = priorSource(0)
        return {
          protocolHash: legacyProtocolHash,
          source: legacySrc,
          roundTripBps: 2,
          returns: [0, 0, 0, 0],
          priorHashes: [],
        }
      })()
      const legacyHistoryHash = 'c'.repeat(64)
      const priorIexRowDoc = { ...legacyRowDoc, protocolHash: priorIexContinuityProtocolHash }
      const priorIexHistoryHash = 'd'.repeat(64)

      const recorded = await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          // Seed pre-split-hygiene legacy v48 rows under both earlier protocolHashes (no corporateActions field).
          yield* sql`INSERT INTO v48_shadow_history (protocol_hash, session_date, history_hash, document)
            VALUES
              (${legacyProtocolHash}, ${priorDates[0]!}::date, ${legacyHistoryHash}, ${sql.json(legacyRowDoc)}),
              (${priorIexContinuityProtocolHash}, ${priorDates[0]!}::date, ${priorIexHistoryHash}, ${sql.json(priorIexRowDoc)})`

          const runtime = yield* makeV48ShadowRuntime
          const settledHashes: string[] = []
          for (let i = 0; i < 40; i++) {
            const settled = yield* runtime.settle(scaleSource(priorSource(i)))
            settledHashes.push(settled.hash)
          }
          const first = yield* atCut(
            splitCut14.source.observedAt,
            runtime.run(splitCut14, feedFor(splitCut14)).pipe(Effect.provideService(JevClient, clientFor(splitCut14))),
          )
          expect(first.decision.status).toBe('admitted')

          // Mid-day corporate-action outage (corporateActions: null) while holding TSLA still flattens on live stop breach.
          const baseHold16 = holdingCut(16)
          const outageHold16 = {
            ...baseHold16,
            source: { ...scaleSource(baseHold16.source), corporateActions: null },
            quotes: baseHold16.quotes.map((q) => ({ ...q, bid_price: 99.6, ask_price: 99.62 })),
          }
          const outageResult = yield* atCut(
            outageHold16.source.observedAt,
            runtime
              .run(outageHold16, feedFor(outageHold16))
              .pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
          )
          expect(outageResult.decision.status).toBe('manage')
          expect(outageResult.decision.management).toEqual([
            { slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false },
          ])

          // Contradicting minute 14's split evidence across the null-outage gap at minute 17 must fail closed!
          const baseHold17 = holdingCut(17)
          const contradicting17 = {
            ...baseHold17,
            source: {
              ...scaleSource(baseHold17.source),
              corporateActions: corporateActionsFor(
                day,
                baseHold17.source.observedAt,
                splits
                  .filter((s) => s.session < day)
                  .map((s) => ({
                    symbol: s.symbol,
                    session: s.session,
                    knownAt: `${s.session}T12:00:00.000Z`,
                    kind: 'split' as const,
                    split: { fromShares: s.fromShares, toShares: s.toShares },
                  })),
              ),
            },
          }
          expect(
            Result.isFailure(
              yield* Effect.result(
                atCut(
                  contradicting17.source.observedAt,
                  runtime
                    .run(contradicting17, feedFor(contradicting17))
                    .pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
                ),
              ),
            ),
          ).toBe(true)

          // Compatible recovery at minute 17 succeeds; settlement contradicting minute 14 fails; compatible settlement succeeds.
          const recovered17 = { ...baseHold17, source: scaleSource(baseHold17.source) }
          const recoveredResult = yield* atCut(
            recovered17.source.observedAt,
            runtime
              .run(recovered17, feedFor(recovered17))
              .pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
          )
          expect(recoveredResult.decision.status).toBe('manage')

          const halfSource = scaleSource(completedHalf())
          const revisedHalf = {
            ...halfSource,
            corporateActions: {
              ...halfSource.corporateActions!,
              asOf: stamp(splitCut14.source.observedAt, 0, -1),
            },
          }
          expect(
            Result.isFailure(yield* Effect.result(atCut(revisedHalf.observedAt, runtime.settle(revisedHalf)))),
          ).toBe(true)
          const settledDay = yield* atCut(halfSource.observedAt, runtime.settle(halfSource))
          expect(settledDay.session).toBe(day)
          return { first, outageResult, recoveredResult, settledHashes }
        }),
      )

      await postgres.restartRuntime()
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          // Cold SET TRANSACTION READ ONLY replay reproduces both the split cut and the mid-day outage manage cut.
          const [replayed14, replayed16, replayed17] = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SET TRANSACTION READ ONLY`
              return [
                yield* runtime.replay(day, 14),
                yield* runtime.replay(day, 16),
                yield* runtime.replay(day, 17),
              ] as const
            }),
          )
          expect(replayed14).toEqual(recorded.first.decision)
          expect(replayed16).toEqual(recorded.outageResult.decision)
          expect(replayed17).toEqual(recorded.recoveredResult.decision)

          // Both legacy protocolHash rows remain completely isolated and byte-identical; prior history rows remained immutable.
          const legacyRows = yield* sql<{ protocol_hash: string; history_hash: string; document: unknown }>`
            SELECT protocol_hash, history_hash, document FROM v48_shadow_history
            WHERE protocol_hash IN (${legacyProtocolHash}, ${priorIexContinuityProtocolHash})
            ORDER BY protocol_hash ASC`
          expect(legacyRows).toEqual([
            { protocol_hash: legacyProtocolHash, history_hash: legacyHistoryHash, document: legacyRowDoc },
            {
              protocol_hash: priorIexContinuityProtocolHash,
              history_hash: priorIexHistoryHash,
              document: priorIexRowDoc,
            },
          ])
          const newHistoryRows = yield* sql<{ history_hash: string }>`
            SELECT history_hash FROM v48_shadow_history
            WHERE protocol_hash NOT IN (${legacyProtocolHash}, ${priorIexContinuityProtocolHash})
              AND session_date < ${day}::date
            ORDER BY session_date ASC`
          expect(newHistoryRows.map((r) => r.history_hash)).toEqual(recorded.settledHashes)
        }),
      )
      expect(await postgres.runtime.runPromise(authority)).toEqual(before)
    }, 60000)
  },
  true,
  246,
)

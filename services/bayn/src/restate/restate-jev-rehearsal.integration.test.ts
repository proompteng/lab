import { expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { Effect } from 'effect'

import { alwaysReplay, deployRestate, describeRestate, json, localTargets } from './local-restate.test-support'
import { bootstrapJevRehearsal, makeBaynJevRehearsal, nextJevRehearsal } from './restate-jev-rehearsal'

const sourceRevision = 'f'.repeat(40)
const iso = (ms: number) => new Date(ms).toISOString()

describeRestate('Jev premarket rehearsal on local always-replay Restate', () => {
  test('one timer and one claim per slot, including a lost result after the probe', async () => {
    const { admin, ingress } = localTargets()
    const url = ingress + '/BaynJevRehearsal'
    const daily = url + '/daily'
    let time = 0
    let skewedDispatch = false
    let calls = 0
    let lostResult = false
    let attempted = 0
    let duration = 196
    let rejected = false
    const rehearsal = alwaysReplay(
      makeBaynJevRehearsal(
        {
          sourceRevision,
          ingressOrigin: ingress,
          now: () => {
            if (skewedDispatch) {
              skewedDispatch = false
              return time - 1_500
            }
            return time
          },
          probe: async () => {
            calls++
            const startedAt = iso(time)
            time += duration
            if (rejected) return null
            return { model: 'jev-1.16.0', startedAt, inputTokens: 1100, outputTokens: 80 }
          },
        },
        [
          () => ({
            interceptor: {
              run: async (name, next) => {
                await next()
                if (name === 'synthetic-jev') {
                  attempted++
                  if (lostResult) {
                    lostResult = false
                    throw new Error('Simulated lost receipt after Jev returned')
                  }
                }
              },
            },
          }),
        ],
      ),
    )
    const timer = alwaysReplay(
      restate.service({
        name: 'TestJevRehearsalTimer',
        handlers: {
          wake: async (ctx: restate.Context, parameter: unknown) => {
            await ctx.genericCall({
              service: rehearsal.name,
              key: 'daily',
              method: 'runScheduled',
              parameter,
              inputSerde: restate.serde.json.schema<unknown>({}),
            })
            return true
          },
        },
      }),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* deployRestate(admin, [rehearsal, timer])
        const read = json(daily + '/status', {})
        const state = (yield* read) as { nextScheduledFor: string | null }
        const at = nextJevRehearsal(Date.parse(state.nextScheduledFor ?? '2026-12-25T13:40:00.000Z'))
        const scheduledFor = iso(at)
        const tomorrow = nextJevRehearsal(at)
        const wake = (value: string) => json(ingress + '/' + timer.name + '/wake', { scheduledFor: value })
        for (const request of [
          json(daily + '/runScheduled', { scheduledFor }),
          json(url + '/claim/reserve', { scheduledFor }),
          json(daily + '/ensureScheduled', { sourceRevision, scheduledFor }),
          json(daily + '/ensureScheduled', { sourceRevision: 'e'.repeat(40) }),
          json(url + '/other/ensureScheduled', { sourceRevision }),
        ])
          expect((yield* request.pipe(Effect.exit))._tag).toBe('Failure')
        expect(yield* json(url + '/claim/consume', { sourceRevision, scheduledFor, nonce: 'untrusted' })).toBe(false)
        time = at - 700
        yield* bootstrapJevRehearsal(ingress, sourceRevision)
        expect(yield* json(daily + '/ensureScheduled', { sourceRevision })).toEqual({
          sourceRevision,
          enabled: true,
          nextScheduledFor: scheduledFor,
        })
        expect(calls).toBe(0)
        // Simulate an armed timer reaching a replacement pod with a slower clock.
        time = at
        skewedDispatch = true
        for (let check = 0; check < 100; check++) {
          const observed = (yield* read) as { lastReceipt: { scheduledFor: string } | null }
          if (observed.lastReceipt?.scheduledFor === scheduledFor) break
          yield* Effect.sleep('50 millis')
        }
        const expected = {
          sourceRevision,
          enabled: true,
          nextScheduledFor: iso(tomorrow),
          lastReceipt: {
            check: 'bayn-jev-rehearsal',
            scheduledFor,
            revision: sourceRevision,
            startedAt: scheduledFor,
            completedAt: iso(at + 196),
            durationMs: 196,
            status: 'PASS',
            usage: { model: 'jev-1.16.0', startedAt: scheduledFor, inputTokens: 1100, outputTokens: 80 },
          },
        }
        expect(yield* read).toEqual(expected)
        yield* wake(scheduledFor)
        yield* wake(iso(tomorrow))
        expect(yield* read).toEqual(expected)
        expect(calls).toBe(1)
        time = tomorrow
        lostResult = true
        yield* wake(iso(tomorrow))
        yield* wake(iso(tomorrow))
        expect(yield* read).toMatchObject({
          sourceRevision,
          enabled: true,
          nextScheduledFor: iso(nextJevRehearsal(tomorrow)),
          lastReceipt: { scheduledFor: iso(tomorrow), status: 'AMBIGUOUS', usage: null },
        })
        expect(attempted).toBe(3)
        expect(calls).toBe(2)
        // Preserve the ten-second validity boundary and unknown usage for failed responses.
        time = nextJevRehearsal(tomorrow)
        duration = 10_000
        yield* wake(iso(time))
        expect(yield* read).toMatchObject({
          lastReceipt: { status: 'FAIL', durationMs: 10_000, usage: { inputTokens: 1100 } },
        })
        time = nextJevRehearsal(time)
        duration = 100
        rejected = true
        yield* wake(iso(time))
        expect(yield* read).toMatchObject({ lastReceipt: { status: 'FAIL', durationMs: 100, usage: null } })
        expect(calls).toBe(4)
      }).pipe(Effect.scoped, Effect.timeout('18 seconds')),
    )
  }, 25_000)
})

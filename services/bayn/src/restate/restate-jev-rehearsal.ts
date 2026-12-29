import { randomUUID } from 'node:crypto'
import * as restate from '@restatedev/restate-sdk'
import { Clock, DateTime, Effect, Result, Schema } from 'effect'

import type { JevRehearsalUsage } from '../jev-rehearsal'
import { jevModel } from '../jev/contract'
import { candidateJevProtocolV60Document } from '../jev/protocol'
import { GitSourceRevisionSchema, strictParseOptions, UtcSourceTimestampSchema } from '../schemas'
import { utcInstantFromEpochMillis as iso } from '../time'

const service = 'BaynJevRehearsal'
const owner = 'daily'
const guard = 'claim'
const gateMs = 120_000
const budgetMs = candidateJevProtocolV60Document.inferenceValidityMs
const json = restate.serde.json.schema<unknown>({})
const slot = Schema.Struct({ scheduledFor: UtcSourceTimestampSchema })
const revision = Schema.Struct({ sourceRevision: GitSourceRevisionSchema })
const ticket = Schema.Struct({ ...slot.fields, ...revision.fields, nonce: Schema.String })
const decode = <T>(schema: Schema.Codec<T>, value: unknown): T => {
  const result = Schema.decodeUnknownResult(schema, strictParseOptions)(value)
  if (Result.isFailure(result)) throw new restate.TerminalError('Invalid Jev rehearsal request', { errorCode: 400 })
  return result.success
}

export interface JevRehearsalRuntime {
  readonly sourceRevision: string
  readonly ingressOrigin: string
  readonly probe: ((signal: AbortSignal) => Promise<JevRehearsalUsage | null>) | null
  readonly now?: () => number
}

export const nextJevRehearsal = (now: number): number => {
  const local = DateTime.makeZonedUnsafe(now, { timeZone: 'America/New_York' })
  let at = DateTime.setParts(local, { hour: 8, minute: 40, second: 0, millisecond: 0 })
  while (DateTime.toEpochMillis(at) <= now || [0, 6].includes(DateTime.toParts(at).weekDay))
    at = DateTime.add(at, { days: 1 })
  return DateTime.toEpochMillis(at)
}

const verifyKey = (ctx: restate.ObjectSharedContext, expected: string) => {
  if (ctx.key !== expected || ctx.request().scope !== undefined)
    throw new restate.TerminalError('Invalid Jev rehearsal owner', { errorCode: 403 })
}

const validSlot = (scheduledFor: string) => {
  const at = Date.parse(scheduledFor)
  return Number.isFinite(at) && iso(nextJevRehearsal(at - 1)) === scheduledFor
}
const withinGate = (scheduledFor: string, now: number) =>
  now >= Date.parse(scheduledFor) && now < Date.parse(scheduledFor) + gateMs

const timerKey = (scheduledFor: string) => 'jev-rehearsal-' + scheduledFor

const arm = (ctx: restate.ObjectContext, now: number) => {
  const at = nextJevRehearsal(now)
  const scheduledFor = iso(at)
  ctx.set('nextScheduledFor', scheduledFor)
  ctx.genericSend({
    service,
    key: owner,
    method: 'runScheduled',
    parameter: { scheduledFor },
    inputSerde: json,
    delay: at - now,
    idempotencyKey: timerKey(scheduledFor),
  })
  return scheduledFor
}

const post = async (url: string, body: unknown, signal: AbortSignal): Promise<unknown> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    redirect: 'error',
  })
  if (!response.ok) throw new Error('Jev rehearsal ingress returned HTTP ' + response.status)
  return response.json()
}

const receipt = (
  revision: string,
  scheduledFor: string,
  start: number,
  end: number,
  status: 'PASS' | 'FAIL' | 'MISSED' | 'AMBIGUOUS',
  usage: JevRehearsalUsage | null = null,
) => ({
  check: 'bayn-jev-rehearsal',
  revision,
  scheduledFor,
  startedAt: iso(start),
  completedAt: iso(end),
  status,
  durationMs: end - start,
  usage,
})

export const makeJevRehearsalHandlers = (runtime: JevRehearsalRuntime) => {
  const {
    sourceRevision,
    ingressOrigin,
    probe,
    now = () => Clock.Clock.defaultValue().currentTimeMillisUnsafe(),
  } = runtime
  const enabled = typeof probe === 'function'
  return {
    status: async (ctx: restate.ObjectSharedContext) => {
      verifyKey(ctx, owner)
      return {
        sourceRevision,
        enabled,
        nextScheduledFor: await ctx.get<string>('nextScheduledFor'),
        lastReceipt: await ctx.get<ReturnType<typeof receipt>>('lastReceipt'),
      }
    },
    ensureScheduled: async (ctx: restate.ObjectContext, input: unknown) => {
      verifyKey(ctx, owner)
      if (!enabled || decode(revision, input).sourceRevision !== sourceRevision)
        throw new restate.TerminalError('Jev rehearsal disabled or different deployment', { errorCode: 409 })
      const current = await ctx.get<string>('nextScheduledFor')
      const time = await ctx.run('schedule-clock', now)
      const nextScheduledFor =
        current !== null && validSlot(current) && time < Date.parse(current) + gateMs ? current : arm(ctx, time)
      return { sourceRevision, enabled, nextScheduledFor }
    },
    reserve: async (ctx: restate.ObjectContext, input: unknown) => {
      verifyKey(ctx, guard)
      const { scheduledFor } = decode(slot, input)
      const previous = await ctx.get<string>('lastReserved')
      if (
        !enabled ||
        !validSlot(scheduledFor) ||
        (previous !== null && previous >= scheduledFor) ||
        !withinGate(scheduledFor, await ctx.run('reserve-clock', now))
      )
        return null
      const nonce = await ctx.run('one-use-nonce', () => randomUUID())
      ctx.set('lastReserved', scheduledFor)
      ctx.set('nonce', nonce)
      return { scheduledFor, sourceRevision, nonce }
    },
    consume: async (ctx: restate.ObjectContext, input: unknown) => {
      verifyKey(ctx, guard)
      const request = decode(ticket, input)
      if (
        !enabled ||
        request.sourceRevision !== sourceRevision ||
        request.scheduledFor !== (await ctx.get<string>('lastReserved')) ||
        request.nonce !== (await ctx.get<string>('nonce')) ||
        !withinGate(request.scheduledFor, await ctx.run('consume-clock', now))
      )
        return false
      ctx.clear('nonce')
      return true
    },
    runScheduled: async (ctx: restate.ObjectContext, input: unknown) => {
      verifyKey(ctx, owner)
      const { scheduledFor } = decode(slot, input)
      if (!validSlot(scheduledFor) || scheduledFor !== (await ctx.get<string>('nextScheduledFor'))) return
      if (!enabled) {
        ctx.clear('nextScheduledFor')
        return
      }
      let time = await ctx.run('dispatch-clock', now)
      const at = Date.parse(scheduledFor)
      // A replacement pod can lag the clock that armed this timer. Keep the original
      // invocation alive until the slot so its sole wake cannot be lost.
      while (time < at) {
        if (ctx.request().idempotencyKey !== timerKey(scheduledFor)) return
        await ctx.sleep(at - time)
        time = await ctx.run('recheck-clock', now)
      }
      arm(ctx, time)
      const record = (value: ReturnType<typeof receipt>) => {
        ctx.set('lastReceipt', value)
        ctx.console.info('Bayn Jev rehearsal completed', value)
      }
      if (!withinGate(scheduledFor, time)) {
        record(receipt(sourceRevision, scheduledFor, time, time, 'MISSED'))
        return
      }
      const reserved = await ctx.genericCall({
        service,
        key: guard,
        method: 'reserve',
        parameter: { scheduledFor },
        inputSerde: json,
        outputSerde: json,
      })
      if (reserved === null) {
        record(receipt(sourceRevision, scheduledFor, time, time, 'AMBIGUOUS'))
        return
      }
      const claim = decode(ticket, reserved)
      const signal = ctx.request().attemptCompletedSignal
      // Restate can re-execute a run after a crash before its result is journaled.
      // Consume on a second exclusive key *inside* the paid run, without HTTP idempotency.
      // A retry cannot replay an acknowledgement or spend the slot twice.
      record(
        await ctx.run(
          'synthetic-jev',
          async () => {
            let start = now()
            try {
              if (
                claim.sourceRevision !== sourceRevision ||
                claim.scheduledFor !== scheduledFor ||
                (await post(ingressOrigin + '/' + service + '/' + guard + '/consume', claim, signal)) !== true
              )
                return receipt(sourceRevision, scheduledFor, start, now(), 'AMBIGUOUS')
              start = now()
              if (!withinGate(scheduledFor, start)) return receipt(sourceRevision, scheduledFor, start, start, 'MISSED')
              signal.throwIfAborted()
              const remainingMs = Math.min(budgetMs, Date.parse(scheduledFor) + gateMs - start)
              const usage = await probe(AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]))
              const end = now()
              const passed =
                usage !== null &&
                usage.model === jevModel &&
                usage.inputTokens > 0 &&
                usage.outputTokens > 0 &&
                end > start &&
                end - start < remainingMs &&
                Date.parse(usage.startedAt) >= start &&
                Date.parse(usage.startedAt) <= end
              return receipt(sourceRevision, scheduledFor, start, end, passed ? 'PASS' : 'FAIL', usage)
            } catch {
              return receipt(sourceRevision, scheduledFor, start, now(), 'AMBIGUOUS')
            }
          },
          { maxRetryAttempts: 2 },
        ),
      )
    },
  }
}

export const makeBaynJevRehearsal = (runtime: JevRehearsalRuntime, hooks: readonly restate.HooksProvider[] = []) => {
  const handlers = makeJevRehearsalHandlers(runtime)
  return restate.object({
    name: service,
    options: { inactivityTimeout: gateMs, abortTimeout: budgetMs, hooks: [...hooks] },
    metadata: { 'bayn.source-revision': runtime.sourceRevision },
    handlers: {
      status: restate.handlers.object.shared({ ingressPrivate: false }, handlers.status),
      ensureScheduled: restate.handlers.object.exclusive({ ingressPrivate: false }, handlers.ensureScheduled),
      runScheduled: restate.handlers.object.exclusive({ ingressPrivate: true }, handlers.runScheduled),
      reserve: restate.handlers.object.exclusive({ ingressPrivate: true }, handlers.reserve),
      consume: restate.handlers.object.exclusive({ ingressPrivate: false }, handlers.consume),
    },
  })
}

const acknowledgement = Schema.Struct({
  ...revision.fields,
  enabled: Schema.Literal(true),
  nextScheduledFor: UtcSourceTimestampSchema,
})

export const bootstrapJevRehearsal = (ingressOrigin: string, sourceRevision: string) =>
  Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const result = yield* Effect.tryPromise({
        try: async (signal) => {
          const answer = decode(
            acknowledgement,
            await post(ingressOrigin + '/' + service + '/' + owner + '/ensureScheduled', { sourceRevision }, signal),
          )
          return answer.sourceRevision === sourceRevision && validSlot(answer.nextScheduledFor)
        },
        catch: () => false,
      }).pipe(Effect.result)
      if (Result.isSuccess(result) && result.success) {
        yield* Effect.logInfo('Bayn Jev rehearsal armed via Restate', { sourceRevision })
        return
      }
      yield* Effect.logWarning('Waiting for Jev rehearsal registration', { sourceRevision, attempt })
      yield* Effect.sleep(attempt < 24 ? '5 seconds' : '30 seconds')
    }
  })

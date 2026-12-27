import { Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { operationalError } from '../../errors'
import { IsoDateSchema, Sha256Schema, strictParseOptions, type IsoDate } from '../../schemas'
import {
  type IntradayAlphaPolicy,
  isPureEtfPolicy,
  intradayAlphaStrategyIdentity,
} from '../../strategy/intraday-alpha/policy'
import { PriorSessionCheckpointSummarySchema, PriorSessionDailySummarySchema } from '../intraday/baseline-acquisition'
import {
  buildTrailingBaseline,
  TrailingBaselineInsufficientCoverage,
  trailingBaselineLookbackCalendarDays,
} from '../intraday/trailing-baseline'

export const modeledAlphaDevelopmentCutoff = '2023-12-29'

export const ModeledAlphaWarmupSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.modeled-alpha-warmup.v1'),
  protocolHash: Sha256Schema,
  targetSessions: Schema.Array(IsoDateSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  calendarStartDate: IsoDateSchema,
  calendar: MarketCalendarObservationSchema.fields.sessions,
  barChunks: Schema.Array(Schema.Struct({ sessionDate: IsoDateSchema, sha256: Sha256Schema })).check(
    Schema.isMinLength(1),
  ),
  dailyRows: Schema.Array(PriorSessionDailySummarySchema),
  checkpointRows: Schema.Array(PriorSessionCheckpointSummarySchema),
})
export type ModeledAlphaWarmup = typeof ModeledAlphaWarmupSchema.Type

const fail = (message: string) =>
  Result.fail(operationalError({ component: 'market-data', operation: 'modeled-alpha-warmup', message }))

export const modeledAlphaWarmupStart = (date: IsoDate, lookbackSessions: number) =>
  new Date(Date.parse(date) - trailingBaselineLookbackCalendarDays(lookbackSessions) * 86_400_000)
    .toISOString()
    .slice(0, 10)

/** This REST-derived history is available only on the simulated calendar. It has no original acquisition witness. */
export const deriveModeledAlphaBaselines = (raw: unknown, policy: IntradayAlphaPolicy) =>
  Result.gen(function* () {
    const warmup = yield* Schema.decodeUnknownResult(ModeledAlphaWarmupSchema, strictParseOptions)(raw)
    const identity = yield* intradayAlphaStrategyIdentity(policy)
    if (!isPureEtfPolicy(policy) || warmup.protocolHash !== identity.protocolHash)
      return yield* fail('Modeled history requires the exact Pure ETF protocol')
    const first = warmup.targetSessions[0]
    const last = warmup.targetSessions.at(-1)
    if (
      first === undefined ||
      last === undefined ||
      last > modeledAlphaDevelopmentCutoff ||
      warmup.calendarStartDate !== modeledAlphaWarmupStart(first, policy.trailingBaseline.lookbackSessions) ||
      warmup.targetSessions.some((date, index) => index > 0 && date <= (warmup.targetSessions[index - 1] ?? ''))
    )
      return yield* fail('Modeled history must declare its ordered development sessions and complete calendar lookback')
    if (
      warmup.calendar.some(
        (session, index) =>
          session.date < warmup.calendarStartDate ||
          session.date > last ||
          (index > 0 && session.date <= (warmup.calendar[index - 1]?.date ?? '')),
      )
    )
      return yield* fail('Modeled history calendar leaves its declared development scope')
    const calendar = new Map(warmup.calendar.map((session) => [session.date, session]))
    const history = warmup.calendar.filter((session) => session.date < last)
    if (
      warmup.targetSessions.some((date) => !calendar.has(date)) ||
      warmup.barChunks.length !== history.length ||
      warmup.barChunks.some((chunk, index) => chunk.sessionDate !== history[index]?.date)
    )
      return yield* fail('Modeled history must bind one retained bar chunk for every warm-up session')
    const priorSymbols = new Set<string>(policy.candidateSymbols)
    const checkpoints = new Set<number>(policy.noiseArea.checkpointMinutesFromOpen)
    const dailyKeys = new Set(warmup.dailyRows.map((row) => `${row.symbol}|${row.sessionDate}`))
    const checkpointKeys = new Set(
      warmup.checkpointRows.map((row) => `${row.symbol}|${row.sessionDate}|${row.minuteFromOpen}`),
    )
    if (
      dailyKeys.size !== warmup.dailyRows.length ||
      checkpointKeys.size !== warmup.checkpointRows.length ||
      [...warmup.dailyRows, ...warmup.checkpointRows].some(
        (row) => row.sessionDate >= last || !calendar.has(row.sessionDate) || !priorSymbols.has(row.symbol),
      ) ||
      warmup.checkpointRows.some((row) => {
        const session = calendar.get(row.sessionDate)
        return (
          session === undefined ||
          !checkpoints.has(row.minuteFromOpen) ||
          row.minuteFromOpen * 60_000 > Date.parse(session.closeAt) - Date.parse(session.openAt)
        )
      })
    )
      return yield* fail('Modeled history has duplicate, out-of-scope, or unreachable prior-session rows')

    return yield* Result.all(
      warmup.targetSessions.map((sessionDate) => {
        const session = calendar.get(sessionDate)
        if (session === undefined) return fail('Modeled baseline target is absent from the provider calendar')
        const startDate = modeledAlphaWarmupStart(sessionDate, policy.trailingBaseline.lookbackSessions)
        const prior = (date: IsoDate) => date >= startDate && date < sessionDate
        const built = buildTrailingBaseline({
          sessionDate,
          symbols: policy.candidateSymbols,
          noiseAreaSymbols: policy.noiseAreaSymbols,
          ...policy.trailingBaseline,
          checkpointMinutesFromOpen: policy.noiseArea.checkpointMinutesFromOpen,
          historySessions: history.filter((row) => prior(row.date)),
          dailyRows: warmup.dailyRows.filter((row) => prior(row.sessionDate)),
          checkpointRows: warmup.checkpointRows.filter((row) => prior(row.sessionDate)),
        })
        if (Result.isFailure(built) && !(built.failure.cause instanceof TrailingBaselineInsufficientCoverage))
          return Result.fail(built.failure)
        return Result.succeed({
          sessionDate,
          availableAt: session.openAt,
          baseline: Result.isSuccess(built) ? built.success : null,
        })
      }),
    )
  })

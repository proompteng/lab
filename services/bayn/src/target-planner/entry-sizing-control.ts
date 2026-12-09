import { DateTime, Option, Schema } from 'effect'

import { IsoDateSchema, PositiveIntegerSchema, StrictNonEmptyStringSchema } from '../schemas'

export const replayEntrySizingControlSchemaVersion = 'bayn.replay-entry-sizing-control.v1' as const

const PPM_SCALE = 1_000_000n

export const LocalClockTimeSchema = Schema.String.check(
  Schema.isPattern(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}$/),
)
export type LocalClockTime = typeof LocalClockTimeSchema.Type

export const ReplayEntrySizingSessionRuleSchema = Schema.Struct({
  sessionDate: IsoDateSchema,
  effectiveFromLocalTime: LocalClockTimeSchema,
  scalePpm: PositiveIntegerSchema.check(Schema.isLessThan(1_000_000)),
})
export type ReplayEntrySizingSessionRule = typeof ReplayEntrySizingSessionRuleSchema.Type

export const resolveSessionRuleCutoffEpochMs = (
  sessionDate: string,
  effectiveFromLocalTime: string,
  timeZone: string,
): Option.Option<number> => {
  const zoned = DateTime.makeZoned(
    {
      year: Number(sessionDate.slice(0, 4)),
      month: Number(sessionDate.slice(5, 7)),
      day: Number(sessionDate.slice(8, 10)),
      hour: Number(effectiveFromLocalTime.slice(0, 2)),
      minute: Number(effectiveFromLocalTime.slice(3, 5)),
      second: Number(effectiveFromLocalTime.slice(6, 8)),
      millisecond: Number(effectiveFromLocalTime.slice(9, 12)),
    },
    { timeZone, adjustForTimeZone: true, disambiguation: 'reject' },
  )
  return Option.filter(zoned, (value) => DateTime.formatIsoDate(value) === sessionDate).pipe(
    Option.map(DateTime.toEpochMillis),
  )
}

const ReplayEntrySizingControlBase = Schema.Struct({
  schemaVersion: Schema.Literal(replayEntrySizingControlSchemaVersion),
  timeZone: StrictNonEmptyStringSchema,
  sessions: Schema.Array(ReplayEntrySizingSessionRuleSchema).check(Schema.isMinLength(1)),
})

const replayEntrySizingControlIssues = (
  control: typeof ReplayEntrySizingControlBase.Type,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  let previousDate: string | undefined
  for (const [index, rule] of control.sessions.entries()) {
    if (previousDate !== undefined && rule.sessionDate <= previousDate) {
      issues.push({
        path: ['sessions', index, 'sessionDate'],
        issue: 'session rules must have strictly increasing unique session dates',
      })
    }
    previousDate = rule.sessionDate
    if (
      Option.isNone(resolveSessionRuleCutoffEpochMs(rule.sessionDate, rule.effectiveFromLocalTime, control.timeZone))
    ) {
      issues.push({
        path: ['sessions', index],
        issue: 'session cutoff must resolve unambiguously in the declared time zone',
      })
    }
  }
  return issues
}

export const ReplayEntrySizingControlSchema = ReplayEntrySizingControlBase.check(
  Schema.makeFilter(replayEntrySizingControlIssues),
)
export type ReplayEntrySizingControl = typeof ReplayEntrySizingControlSchema.Type

/** Returns the active conservative ppm scale at observedAt on its half-open local-time rule, or undefined if unchanged. */
export const activeReplayEntrySizingScalePpm = (
  control: ReplayEntrySizingControl,
  observedAt: string,
): number | undefined => {
  const observed = DateTime.makeZoned(observedAt, { timeZone: control.timeZone })
  if (Option.isNone(observed)) return undefined
  const localDate = DateTime.formatIsoDate(observed.value)
  const rule = control.sessions.find((candidate) => candidate.sessionDate === localDate)
  if (rule === undefined) return undefined
  const cutoffMs = resolveSessionRuleCutoffEpochMs(rule.sessionDate, rule.effectiveFromLocalTime, control.timeZone)
  if (Option.isNone(cutoffMs)) return undefined
  return DateTime.toEpochMillis(observed.value) >= cutoffMs.value ? rule.scalePpm : undefined
}

/** Conservative floor of an incumbent entry delta to an exact multiple of the instrument's allowed lot increment. */
export const scaleReplayEntryQuantityAtoms = (
  incumbentDeltaAtoms: bigint,
  lotIncrementAtoms: bigint,
  scalePpm: number,
): bigint => {
  if (incumbentDeltaAtoms === 0n || lotIncrementAtoms <= 0n) return 0n
  const magnitude = incumbentDeltaAtoms < 0n ? -incumbentDeltaAtoms : incumbentDeltaAtoms
  const scaledAtoms = (magnitude * BigInt(scalePpm)) / PPM_SCALE
  const flooredMagnitude = (scaledAtoms / lotIncrementAtoms) * lotIncrementAtoms
  return incumbentDeltaAtoms < 0n ? -flooredMagnitude : flooredMagnitude
}

import { Effect, Option, Result } from 'effect'

import type { EntryWindowContext, EntryWindowReadiness } from '../cycle/runner/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { jevSignalDueAtMs, jevSignalIntervalMs, jevSignalWindowEndMs } from '../jev/observation-query'
import { isXenonProtocol } from '../jev/protocol-features'
import { JevPurpose } from '../jev/portfolio'
import type { JevProtocol } from '../jev/protocol'
import { jevEquityEntryCutoffMs } from '../jev/v47-equity-policy'
import { JevAwaitingEvidence } from '../jev/runtime'
import type { CompiledSessionSchedule } from '../jev/setups/types'
import { nextXenonEntryWindowDueAtMs } from '../jev/xenon-window'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { alphaObservationVersion, isPureEtfPolicy, type IntradayAlphaPolicy } from '../strategy/intraday-alpha/policy'
import { makeIntradayAlphaEntryQuery } from '../strategy/intraday-alpha/runtime'
import { utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'

/** An eligible time follows retained consumption; the eventual decision still verifies actual source arrival. */
export const nextJevEntryWindowDueAt = (
  cycleId: string,
  protocol: Pick<JevProtocol, 'decisionDelaySeconds'>,
  schemaVersion?:
    | 'bayn.jev-observation.v1'
    | 'bayn.intraday-alpha-observation.v1'
    | 'bayn.intraday-alpha-observation.v2'
    | 'bayn.intraday-alpha-observation.v3'
    | 'bayn.intraday-alpha-observation.v4',
) =>
  CandidateObservationStore.pipe(
    Effect.flatMap((store) =>
      store.latestJevWindowEnd({
        cycleId,
        purpose: JevPurpose.Entry,
        ...(schemaVersion === undefined ? {} : { schemaVersion }),
      }),
    ),
    Effect.map(
      Option.map((windowEndAt) =>
        utcInstantFromEpochMillis(jevSignalDueAtMs(Date.parse(windowEndAt) + jevSignalIntervalMs, protocol)),
      ),
    ),
  )

/** Keep an expired lease terminal while its strategy has no eligible checkpoint. Recovery retains its own owner. */
export const nextEntryWindowReadiness = (
  cycleId: string | undefined,
  protocol: JevProtocol,
  context: EntryWindowContext,
  intradayPolicy?: IntradayAlphaPolicy,
  setupSchedule?: CompiledSessionSchedule,
) =>
  Effect.gen(function* () {
    const consumed =
      cycleId === undefined
        ? Option.none<string>()
        : yield* nextJevEntryWindowDueAt(
            cycleId,
            protocol,
            intradayPolicy === undefined ? undefined : alphaObservationVersion(intradayPolicy),
          )
    const now = Date.parse(context.observedAt)
    const earliest = Math.max(now, Option.isSome(consumed) ? Date.parse(consumed.value) : now)
    if (
      intradayPolicy === undefined &&
      protocol.entryMaxMinutesFromOpen !== undefined &&
      !isContinuousMarket(context.calendar)
    ) {
      const session = regularEquitySessions(context.calendar).find((entry) => entry.date === context.sessionDate)
      if (session !== undefined) {
        const morningCutoffMs = jevEquityEntryCutoffMs(protocol, session)
        const closeCutoffMs = Date.parse(session.closeAt) - protocol.entryCutoffMinutesBeforeClose * 60_000
        if (earliest >= morningCutoffMs && closeCutoffMs > now)
          return Option.some<EntryWindowReadiness>({
            reason: DecisionReadinessReason.EntryWindowClosed,
            message: 'Jev morning equity entry window has closed',
            availableAt: utcInstantFromEpochMillis(closeCutoffMs),
          })
      }
    }
    if (intradayPolicy !== undefined && isPureEtfPolicy(intradayPolicy)) {
      // Reuse the actual strategy query so early closes, the decision delay and the final checkpoint stay identical.
      const query = makeIntradayAlphaEntryQuery({
        policy: intradayPolicy,
        calendar: context.calendar,
        sessionDate: context.sessionDate,
        observedAtMs: earliest,
      })
      if (Result.isFailure(query)) {
        if (!(query.failure instanceof JevAwaitingEvidence)) return yield* query.failure
        const availableAt = query.failure.availableAt
        if (availableAt !== undefined && Date.parse(availableAt) > now)
          return Option.some<EntryWindowReadiness>({
            reason: DecisionReadinessReason.NoEligibleCandidate,
            message: query.failure.message,
            availableAt,
          })
      }
    }
    if (intradayPolicy === undefined && isXenonProtocol(protocol) && !isContinuousMarket(context.calendar)) {
      const session = regularEquitySessions(context.calendar).find((entry) => entry.date === context.sessionDate)
      if (session !== undefined) {
        if (cycleId !== undefined && Option.isSome(consumed)) {
          const end = jevSignalWindowEndMs(now, protocol)
          if (Date.parse(consumed.value) === jevSignalDueAtMs(end + jevSignalIntervalMs, protocol)) {
            const { readXenonWindow } = yield* CandidateObservationStore
            const fills =
              readXenonWindow === undefined
                ? null
                : yield* readXenonWindow({
                    cycleId,
                    session,
                    protocol,
                    rangeEndAt: utcInstantFromEpochMillis(end),
                    ...(setupSchedule === undefined ? {} : { setupSchedule }),
                  })
            if (fills !== null && fills.length > 0 && fills.length < protocol.maximumPositions)
              return Option.none<EntryWindowReadiness>()
          }
        }
        const nextDueMs = nextXenonEntryWindowDueAtMs(session, protocol, earliest, setupSchedule)
        const closeCutoffMs = Date.parse(session.closeAt) - protocol.entryCutoffMinutesBeforeClose * 60_000
        if (nextDueMs === null || nextDueMs >= closeCutoffMs) {
          if (closeCutoffMs > now)
            return Option.some<EntryWindowReadiness>({
              reason: DecisionReadinessReason.EntryWindowClosed,
              message: 'Xenon entry checkpoints have closed for this session',
              availableAt: utcInstantFromEpochMillis(closeCutoffMs),
            })
        } else if (nextDueMs > now) {
          if (Option.isSome(consumed) && nextDueMs === Date.parse(consumed.value))
            return Option.some<EntryWindowReadiness>({
              reason: DecisionReadinessReason.SignalWindowObserved,
              message:
                'The current entry signal window is already consumed; successor admission awaits the next due window',
              availableAt: consumed.value,
            })
          return Option.some<EntryWindowReadiness>({
            reason: DecisionReadinessReason.NoEligibleCandidate,
            message: 'Xenon awaits its next scheduled entry checkpoint',
            availableAt: utcInstantFromEpochMillis(nextDueMs),
          })
        }
      }
    }
    return Option.map(
      consumed,
      (availableAt): EntryWindowReadiness => ({
        reason: DecisionReadinessReason.SignalWindowObserved,
        message: 'The current entry signal window is already consumed; successor admission awaits the next due window',
        availableAt,
      }),
    )
  })

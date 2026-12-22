import { Effect, Option, Result } from 'effect'

import type { EntryWindowContext, EntryWindowReadiness } from '../cycle/runner/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { jevSignalDueAtMs, jevSignalIntervalMs, jevSignalWindowEndMs } from '../jev/observation-query'
import { isJevProtocolV59, isXenonProtocol } from '../jev/protocol-features'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV59Identity, type JevProtocol } from '../jev/protocol'
import { originatingXenonDecisionMinute } from '../jev/xenon-signals'
import { jevEquityEntryCutoffMs } from '../jev/v47-equity-policy'
import { JevAwaitingEvidence } from '../jev/runtime'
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
  cycleId: string,
  protocol: JevProtocol,
  context: EntryWindowContext,
  intradayPolicy?: IntradayAlphaPolicy,
) =>
  Effect.gen(function* () {
    const consumed = yield* nextJevEntryWindowDueAt(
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
    if (intradayPolicy === undefined && isXenonProtocol(protocol) && Option.isSome(consumed)) {
      const end = jevSignalWindowEndMs(now, protocol)
      if (Date.parse(consumed.value) === jevSignalDueAtMs(end + jevSignalIntervalMs, protocol)) {
        const { readXenonWindow } = yield* CandidateObservationStore
        const endAt = utcInstantFromEpochMillis(end)
        let windowInput: {
          readonly cycleId: string
          readonly rangeEndAt: string
          readonly strategyProtocolHash?: string
          readonly rangeEndAtWindow?: { readonly startAt: string; readonly endAt: string }
        } = { cycleId, rangeEndAt: endAt }
        if (isJevProtocolV59(protocol) && !isContinuousMarket(context.calendar)) {
          const session = regularEquitySessions(context.calendar).find((entry) => entry.date === context.sessionDate)
          if (session !== undefined) {
            const openMs = Date.parse(session.openAt)
            const totalMinutes = (Date.parse(session.closeAt) - openMs) / 60_000
            const minute = (end - openMs) / 60_000 - 1
            const originatingMinute = Number.isInteger(minute)
              ? originatingXenonDecisionMinute(minute, 2, protocol, totalMinutes)
              : null
            if (originatingMinute !== null) {
              const startAt = utcInstantFromEpochMillis(openMs + (originatingMinute + 1) * 60_000)
              windowInput = {
                cycleId,
                rangeEndAt: startAt,
                strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
                rangeEndAtWindow: { startAt, endAt },
              }
            }
          }
        }
        const fills = readXenonWindow === undefined ? null : yield* readXenonWindow(windowInput)
        if (fills !== null && fills.length > 0 && fills.length < protocol.maximumPositions)
          return Option.none<EntryWindowReadiness>()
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

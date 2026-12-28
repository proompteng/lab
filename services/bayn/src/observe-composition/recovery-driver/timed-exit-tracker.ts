import { Effect, Ref } from 'effect'

import type { AutonomousCycle } from '../../cycle/model'
import { isPostMutationReconciliation } from '../execution-cycle'
import type { RecoveryFirstCyclePassResult } from '../model'

const MAX_TIMED_EXIT_TRACKS = 64

export type TimedExitTrackPhase =
  | 'Watching'
  | 'WindowMissed'
  | 'WindowRecovered'
  | 'DeadlineMissed'
  | 'DeadlineRecovered'

export type TimedExitTrackEvent = 'window-miss' | 'deadline-miss' | 'observe-healthy'
export type TimedExitTrackEmission = 'none' | 'window-miss' | 'deadline-miss' | 'recovered'

export type TimedExitWindowTrack = {
  readonly cycleId: string
  readonly maximumHoldDueAt: string
  readonly maximumHoldExitAt: string
  readonly phase: TimedExitTrackPhase
}

export const transitionTimedExitPhase = (
  phase: TimedExitTrackPhase,
  event: TimedExitTrackEvent,
): { readonly phase: TimedExitTrackPhase; readonly emission: TimedExitTrackEmission } => {
  switch (event) {
    case 'window-miss':
      return phase === 'Watching' ? { phase: 'WindowMissed', emission: 'window-miss' } : { phase, emission: 'none' }
    case 'deadline-miss':
      return phase === 'DeadlineMissed' || phase === 'DeadlineRecovered'
        ? { phase, emission: 'none' }
        : { phase: 'DeadlineMissed', emission: 'deadline-miss' }
    case 'observe-healthy':
      if (phase === 'WindowMissed') return { phase: 'WindowRecovered', emission: 'recovered' }
      if (phase === 'DeadlineMissed') return { phase: 'DeadlineRecovered', emission: 'recovered' }
      return { phase, emission: 'none' }
  }
}

export const makeTimedExitTracker = Effect.gen(function* () {
  // In-process observability state only: emit one warning/error per missed timed-exit boundary per cycle without changing authority.
  const timedExitTracks = yield* Ref.make<ReadonlyMap<string, TimedExitWindowTrack>>(new Map())
  const upsert = (track: TimedExitWindowTrack) =>
    Ref.update(timedExitTracks, (tracks) => {
      const next = new Map(tracks)
      next.delete(track.cycleId)
      next.set(track.cycleId, track)
      while (next.size > MAX_TIMED_EXIT_TRACKS) {
        const oldestKey = next.keys().next().value
        if (oldestKey === undefined) break
        next.delete(oldestKey)
      }
      return next
    })
  const remove = (cycleId: string) =>
    Ref.update(timedExitTracks, (tracks) => {
      if (!tracks.has(cycleId)) return tracks
      const next = new Map(tracks)
      next.delete(cycleId)
      return next
    })
  const logObservationMiss = (observedAt: string, reason: string, cycleId?: string) =>
    Effect.gen(function* () {
      const tracks = yield* Ref.get(timedExitTracks)
      const targets = cycleId !== undefined ? (tracks.has(cycleId) ? [tracks.get(cycleId)!] : []) : [...tracks.values()]
      for (const track of targets) {
        if (observedAt < track.maximumHoldExitAt) continue
        const event: TimedExitTrackEvent = observedAt >= track.maximumHoldDueAt ? 'deadline-miss' : 'window-miss'
        const transition = transitionTimedExitPhase(track.phase, event)
        if (transition.emission === 'deadline-miss') {
          yield* Effect.logError('Jev timed exit broker evidence missing at deadline').pipe(
            Effect.annotateLogs({
              service: 'bayn',
              cycleId: track.cycleId,
              maximumHoldExitAt: track.maximumHoldExitAt,
              maximumHoldDueAt: track.maximumHoldDueAt,
              observedAt,
              fillTiming: 'UNVERIFIED',
              deadlineOverrunMs: Math.max(0, Date.parse(observedAt) - Date.parse(track.maximumHoldDueAt)),
              reason,
            }),
          )
          yield* upsert({ ...track, phase: transition.phase })
        } else if (transition.emission === 'window-miss') {
          yield* Effect.logWarning('Jev timed exit broker evidence missing in exit window').pipe(
            Effect.annotateLogs({
              service: 'bayn',
              cycleId: track.cycleId,
              maximumHoldExitAt: track.maximumHoldExitAt,
              maximumHoldDueAt: track.maximumHoldDueAt,
              observedAt,
              fillTiming: 'UNVERIFIED',
              windowElapsedMs: Math.max(0, Date.parse(observedAt) - Date.parse(track.maximumHoldExitAt)),
              remainingBudgetMs: Math.max(0, Date.parse(track.maximumHoldDueAt) - Date.parse(observedAt)),
              reason,
            }),
          )
          yield* upsert({ ...track, phase: transition.phase })
        }
      }
    })
  const pruneToCycles = (cycles: readonly AutonomousCycle[]) => {
    const unfinishedIds = new Set(cycles.map((candidate) => candidate.identity.cycleId))
    return Ref.update(timedExitTracks, (tracks) => {
      let changed = false
      const next = new Map(tracks)
      for (const cycleId of next.keys()) {
        if (!unfinishedIds.has(cycleId)) {
          next.delete(cycleId)
          changed = true
        }
      }
      return changed ? next : tracks
    })
  }
  const observePassResult = (result: RecoveryFirstCyclePassResult, observedAt: string) =>
    Effect.gen(function* () {
      const tracks = yield* Ref.get(timedExitTracks)
      const emitTimedExitRecovery = (track: TimedExitWindowTrack) =>
        Effect.logInfo('Jev timed exit observation gap ended').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            cycleId: track.cycleId,
            maximumHoldExitAt: track.maximumHoldExitAt,
            maximumHoldDueAt: track.maximumHoldDueAt,
            observedAt,
            deadlineOverrunMs: Math.max(0, Date.parse(observedAt) - Date.parse(track.maximumHoldDueAt)),
            recoveredAfterDeadline: observedAt >= track.maximumHoldDueAt,
          }),
        )
      const waiting =
        !isPostMutationReconciliation(result) && result.outcome === 'RECOVERED' && result.action === 'WAITING'
      if (waiting && result.maximumHoldDueAt === undefined) {
        // A terminal refresh can lose the broker view without repeating the original deadline.
        if (result.waitReason === 'BROKER_OBSERVATION_PENDING') {
          return yield* logObservationMiss(observedAt, result.waitReason, result.cycle.identity.cycleId)
        }
        if (
          result.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION' ||
          result.waitReason === 'PROTECTION_AWAITING_RECONCILIATION' ||
          result.waitReason === 'CLOSE_RECONCILIATION_PENDING' ||
          result.waitReason === 'COMPLETION_EVIDENCE_PENDING'
        )
          return
      }
      if (waiting && result.maximumHoldDueAt !== undefined) {
        const maximumHoldExitAt = result.maximumHoldExitAt ?? result.maximumHoldDueAt
        const maximumHoldCycleId = result.maximumHoldCycleId ?? result.cycle.identity.cycleId
        const previousTrack = tracks.get(maximumHoldCycleId)
        const sameWindow =
          previousTrack?.cycleId === maximumHoldCycleId &&
          previousTrack.maximumHoldDueAt === result.maximumHoldDueAt &&
          previousTrack.maximumHoldExitAt === maximumHoldExitAt
        const nextTrack: TimedExitWindowTrack = {
          cycleId: maximumHoldCycleId,
          maximumHoldDueAt: result.maximumHoldDueAt,
          maximumHoldExitAt,
          phase: sameWindow ? previousTrack.phase : 'Watching',
        }
        yield* upsert(nextTrack)
        if (result.waitReason === 'BROKER_OBSERVATION_PENDING') {
          yield* logObservationMiss(observedAt, result.waitReason, maximumHoldCycleId)
        } else if (result.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION') {
          yield* logObservationMiss(observedAt, 'STALE_BROKER_EVIDENCE', maximumHoldCycleId)
        } else if (sameWindow) {
          const transition = transitionTimedExitPhase(nextTrack.phase, 'observe-healthy')
          if (transition.emission === 'recovered') {
            yield* emitTimedExitRecovery(nextTrack)
            yield* upsert({ ...nextTrack, phase: transition.phase })
          }
        }
      } else if (tracks.size > 0) {
        if (!isPostMutationReconciliation(result) && result.outcome === 'WINDOW_CLOSED') {
          for (const track of tracks.values()) {
            if (transitionTimedExitPhase(track.phase, 'observe-healthy').emission === 'recovered') {
              yield* emitTimedExitRecovery(track)
            }
          }
          yield* Ref.set(timedExitTracks, new Map())
        } else {
          const resultCycleId = isPostMutationReconciliation(result)
            ? result.cycle.identity.cycleId
            : 'cycle' in result
              ? result.cycle.identity.cycleId
              : undefined
          const previousTrack = resultCycleId === undefined ? undefined : tracks.get(resultCycleId)
          if (previousTrack !== undefined) {
            const sameCycleInFlight = isPostMutationReconciliation(result)
              ? result.cycle.identity.cycleId === previousTrack.cycleId
              : result.outcome === 'RECOVERED' &&
                result.action === 'WAITING' &&
                result.cycle.identity.cycleId === previousTrack.cycleId
            const trackedCycleTerminal =
              !isPostMutationReconciliation(result) &&
              ((result.outcome === 'ALREADY_TERMINAL' && result.cycle.identity.cycleId === previousTrack.cycleId) ||
                (result.outcome === 'RECOVERED' &&
                  result.cycle.identity.cycleId === previousTrack.cycleId &&
                  (result.action === 'COMPLETED' || result.action === 'BLOCKED' || result.action === 'NO_TRADE')))
            if (sameCycleInFlight) {
              const transition = transitionTimedExitPhase(previousTrack.phase, 'observe-healthy')
              if (transition.emission === 'recovered') {
                yield* emitTimedExitRecovery(previousTrack)
                yield* upsert({ ...previousTrack, phase: transition.phase })
              }
            } else if (trackedCycleTerminal) {
              if (transitionTimedExitPhase(previousTrack.phase, 'observe-healthy').emission === 'recovered') {
                yield* emitTimedExitRecovery(previousTrack)
              }
              yield* remove(previousTrack.cycleId)
            }
          }
        }
      }
    })
  return { logObservationMiss, pruneToCycles, observePassResult }
})

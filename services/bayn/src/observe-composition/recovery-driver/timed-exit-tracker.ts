import { Effect, Ref } from 'effect'

import type { AutonomousCycle } from '../../cycle/model'
import { isPostMutationReconciliation } from '../execution-cycle'
import type { RecoveryFirstCyclePassResult } from '../model'

const MAX_TIMED_EXIT_TRACKS = 64

export type TimedExitWindowTrack = {
  readonly cycleId: string
  readonly maximumHoldDueAt: string
  readonly maximumHoldExitAt: string
  readonly windowMissLogged: boolean
  readonly deadlineMissLogged: boolean
  readonly recoveryLogged: boolean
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
        if (observedAt >= track.maximumHoldDueAt) {
          if (track.deadlineMissLogged) continue
          yield* Effect.logError('Jev timed exit hard deadline missed due to unavailable broker observation').pipe(
            Effect.annotateLogs({
              service: 'bayn',
              cycleId: track.cycleId,
              maximumHoldExitAt: track.maximumHoldExitAt,
              maximumHoldDueAt: track.maximumHoldDueAt,
              observedAt,
              deadlineOverrunMs: Math.max(0, Date.parse(observedAt) - Date.parse(track.maximumHoldDueAt)),
              reason,
            }),
          )
          yield* upsert({
            ...track,
            windowMissLogged: true,
            deadlineMissLogged: true,
            recoveryLogged: false,
          })
          continue
        }
        if (track.windowMissLogged) continue
        yield* Effect.logWarning('Jev timed exit window missed due to unavailable broker observation').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            cycleId: track.cycleId,
            maximumHoldExitAt: track.maximumHoldExitAt,
            maximumHoldDueAt: track.maximumHoldDueAt,
            observedAt,
            windowElapsedMs: Math.max(0, Date.parse(observedAt) - Date.parse(track.maximumHoldExitAt)),
            remainingBudgetMs: Math.max(0, Date.parse(track.maximumHoldDueAt) - Date.parse(observedAt)),
            reason,
          }),
        )
        yield* upsert({ ...track, windowMissLogged: true, recoveryLogged: false })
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
        Effect.logInfo('Jev timed exit observation recovered after missed window').pipe(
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
      if (
        !isPostMutationReconciliation(result) &&
        result.outcome === 'RECOVERED' &&
        result.action === 'WAITING' &&
        result.maximumHoldDueAt !== undefined
      ) {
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
          windowMissLogged: sameWindow ? previousTrack.windowMissLogged : false,
          deadlineMissLogged: sameWindow ? previousTrack.deadlineMissLogged : false,
          recoveryLogged: sameWindow ? previousTrack.recoveryLogged : false,
        }
        yield* upsert(nextTrack)
        if (result.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION') {
          yield* logObservationMiss(observedAt, 'STALE_BROKER_EVIDENCE', maximumHoldCycleId)
        } else if (
          sameWindow &&
          (previousTrack.windowMissLogged || previousTrack.deadlineMissLogged) &&
          !previousTrack.recoveryLogged
        ) {
          yield* emitTimedExitRecovery(nextTrack)
          yield* upsert({ ...nextTrack, recoveryLogged: true })
        }
      } else if (tracks.size > 0) {
        if (!isPostMutationReconciliation(result) && result.outcome === 'WINDOW_CLOSED') {
          for (const track of tracks.values()) {
            if ((track.windowMissLogged || track.deadlineMissLogged) && !track.recoveryLogged) {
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
              if (
                (previousTrack.windowMissLogged || previousTrack.deadlineMissLogged) &&
                !previousTrack.recoveryLogged
              ) {
                yield* emitTimedExitRecovery(previousTrack)
                yield* upsert({ ...previousTrack, recoveryLogged: true })
              }
            } else if (trackedCycleTerminal) {
              if (
                (previousTrack.windowMissLogged || previousTrack.deadlineMissLogged) &&
                !previousTrack.recoveryLogged
              ) {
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

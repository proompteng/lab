import { Deferred, Duration, Effect, Exit, Queue, Result, Schedule } from 'effect'

import { MarketChangeReason, marketChangedEventId, type MarketChangedWakeup } from '../../execution/events'

// These are retries of retained work, never discovery of new market inputs.
export const marketHintRecoverySchedule = Schedule.exponential('1 second').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(30)))),
)

export const marketHintSupersededControlMaxRetries = 10

const isControlReason = (reason: MarketChangeReason): boolean => reason !== MarketChangeReason.Data

const isNonRetryableError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'retryable' in error && error.retryable === false

/** Private-wake completion releases one immutable hint; newer changes occupy one priority-merged slot. */
export const makeMarketHints = (sourceRevision: string, producerId: string) =>
  Effect.gen(function* () {
    const changed = yield* Queue.dropping<void>(1)
    let sequence = 0
    let latest: MarketChangedWakeup | undefined
    let activeEvent: MarketChangedWakeup | undefined
    let cancelRetryWait: Deferred.Deferred<void> | undefined
    return {
      changed: (reason: MarketChangedWakeup['reason']) =>
        Effect.sync(() => {
          sequence += 1
          // Priority-merge Control (Startup/Ready/Recovery) > Data so a Data burst never downgrades a queued control hint.
          const mergedReason =
            latest !== undefined && isControlReason(latest.reason) && !isControlReason(reason) ? latest.reason : reason
          latest = Object.freeze({
            schemaVersion: 'bayn.execution-wakeup.v1',
            _tag: 'MarketChanged',
            sourceRevision,
            producerId,
            sequence,
            reason: mergedReason,
            eventId: marketChangedEventId(producerId, sequence),
          })
          Queue.offerUnsafe(changed, undefined)
          if (activeEvent !== undefined && !isControlReason(activeEvent.reason) && cancelRetryWait !== undefined) {
            Deferred.doneUnsafe(cancelRetryWait, Exit.void)
          }
        }),
      serve: <E>(deliver: (event: MarketChangedWakeup) => Effect.Effect<void, E>) =>
        Effect.forever(
          Queue.take(changed).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                while (latest !== undefined) {
                  const event = latest
                  latest = undefined
                  activeEvent = event
                  const control = isControlReason(event.reason)
                  yield* Effect.gen(function* () {
                    let retryCount = 0
                    let retryDelayMs = 1_000
                    while (true) {
                      const result = yield* Effect.result(deliver(event))
                      if (Result.isSuccess(result)) return
                      if (isNonRetryableError(result.failure)) return
                      if (latest !== undefined) {
                        if (!control || retryCount >= marketHintSupersededControlMaxRetries) return
                      }
                      const waitSignal = yield* Deferred.make<void>()
                      cancelRetryWait = waitSignal
                      yield* Effect.raceFirst(
                        Effect.sleep(Duration.millis(retryDelayMs)),
                        Deferred.await(waitSignal),
                      ).pipe(
                        Effect.ensuring(
                          Effect.sync(() => {
                            if (cancelRetryWait === waitSignal) cancelRetryWait = undefined
                          }),
                        ),
                      )
                      retryCount += 1
                      retryDelayMs = Math.min(retryDelayMs * 2, 30_000)
                      if (latest !== undefined && !control) return
                    }
                  }).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        activeEvent = undefined
                      }),
                    ),
                  )
                }
              }),
            ),
          ),
        ),
    }
  })

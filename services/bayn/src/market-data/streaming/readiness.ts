import { Deferred, Duration, Effect, Exit, Queue, Result, Schedule } from 'effect'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import { MarketChangeReason, marketChangedEventId, type MarketChangedWakeup } from '../../execution/events'

// These are retries of retained work, never discovery of new market inputs.
export const marketHintRecoverySchedule = Schedule.exponential('1 second').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(30)))),
)

export const marketHintSupersededControlMaxRetries = 10
export const marketHintInitialRetryDelayMs = 1_000
export const marketHintMaxRetryDelayMs = 30_000

const isControlReason = (reason: MarketChangeReason): boolean => reason !== MarketChangeReason.Data

const isNonRetryableError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'retryable' in error && error.retryable === false

// Priority-merge Control (Startup/Ready/Recovery) > Data so a Data burst never downgrades a queued control hint.
const mergeQueuedHint = (
  current: MarketChangedWakeup | undefined,
  incoming: MarketChangedWakeup,
): MarketChangedWakeup =>
  current !== undefined && isControlReason(current.reason) && !isControlReason(incoming.reason)
    ? Object.freeze({ ...incoming, reason: current.reason })
    : incoming

export interface MarketHintDeliveryContext {
  readonly active: MarketChangedWakeup | undefined
  readonly queued: MarketChangedWakeup | undefined
  readonly retryCount: number
  readonly retryDelayMs: number
}

export type MarketHintDeliveryEvent =
  | { readonly type: 'ENQUEUE'; readonly event: MarketChangedWakeup }
  | { readonly type: 'TAKE_NEXT' }
  | { readonly type: 'DELIVERY_SUCCEEDED' }
  | { readonly type: 'DELIVERY_FAILED'; readonly retryable: boolean }
  | { readonly type: 'RETRY_ELAPSED' }
  | { readonly type: 'INTERRUPTED' }

const resetRetryState = {
  retryCount: () => 0,
  retryDelayMs: () => marketHintInitialRetryDelayMs,
}

const isAbandonableFailure = (context: MarketHintDeliveryContext, event: MarketHintDeliveryEvent): boolean =>
  event.type === 'DELIVERY_FAILED' &&
  (!event.retryable ||
    (context.queued !== undefined &&
      (context.active === undefined ||
        !isControlReason(context.active.reason) ||
        context.retryCount >= marketHintSupersededControlMaxRetries)))

export const marketHintDeliveryMachine = setup({
  types: {
    context: {} as MarketHintDeliveryContext,
    events: {} as MarketHintDeliveryEvent,
  },
  guards: {
    hasQueued: ({ context }) => context.queued !== undefined,
    activeIsData: ({ context }) => context.active !== undefined && !isControlReason(context.active.reason),
    abandonToQueued: ({ context, event }) => context.queued !== undefined && isAbandonableFailure(context, event),
    abandonToIdle: ({ context, event }) => context.queued === undefined && isAbandonableFailure(context, event),
  },
  actions: {
    enqueueHint: assign({
      queued: ({ context, event }) =>
        event.type === 'ENQUEUE' ? mergeQueuedHint(context.queued, event.event) : context.queued,
    }),
    preemptWithQueued: assign({
      active: () => undefined,
      queued: ({ context, event }) =>
        event.type === 'ENQUEUE' ? mergeQueuedHint(context.queued, event.event) : context.queued,
      ...resetRetryState,
    }),
    takeNext: assign({
      active: ({ context }) => context.queued,
      queued: () => undefined,
      ...resetRetryState,
    }),
    clearActiveKeepQueued: assign({
      active: () => undefined,
      ...resetRetryState,
    }),
    clearAll: assign({
      active: () => undefined,
      queued: () => undefined,
      ...resetRetryState,
    }),
    advanceRetry: assign({
      retryCount: ({ context }) => Math.min(context.retryCount + 1, marketHintSupersededControlMaxRetries),
      retryDelayMs: ({ context }) => Math.min(context.retryDelayMs * 2, marketHintMaxRetryDelayMs),
    }),
  },
}).createMachine({
  id: 'marketHintDelivery',
  context: {
    active: undefined,
    queued: undefined,
    retryCount: 0,
    retryDelayMs: marketHintInitialRetryDelayMs,
  },
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        ENQUEUE: { target: 'Queued', actions: 'enqueueHint' },
      },
    },
    Queued: {
      on: {
        ENQUEUE: { target: 'Queued', actions: 'enqueueHint' },
        TAKE_NEXT: { target: 'Delivering', actions: 'takeNext' },
      },
    },
    Delivering: {
      on: {
        ENQUEUE: { target: 'Delivering', actions: 'enqueueHint' },
        DELIVERY_SUCCEEDED: [
          { guard: 'hasQueued', target: 'Queued', actions: 'clearActiveKeepQueued' },
          { target: 'Idle', actions: 'clearAll' },
        ],
        DELIVERY_FAILED: [
          { guard: 'abandonToQueued', target: 'Queued', actions: 'clearActiveKeepQueued' },
          { guard: 'abandonToIdle', target: 'Idle', actions: 'clearAll' },
          { target: 'WaitingRetry' },
        ],
        INTERRUPTED: [
          { guard: 'hasQueued', target: 'Queued', actions: 'clearActiveKeepQueued' },
          { target: 'Idle', actions: 'clearAll' },
        ],
      },
    },
    WaitingRetry: {
      on: {
        ENQUEUE: [
          { guard: 'activeIsData', target: 'Queued', actions: 'preemptWithQueued' },
          { target: 'WaitingRetry', actions: 'enqueueHint' },
        ],
        RETRY_ELAPSED: { target: 'Delivering', actions: 'advanceRetry' },
        INTERRUPTED: [
          { guard: 'hasQueued', target: 'Queued', actions: 'clearActiveKeepQueued' },
          { target: 'Idle', actions: 'clearAll' },
        ],
      },
    },
  },
})

/** Private-wake completion releases one immutable hint; newer changes occupy one priority-merged slot. */
export const makeMarketHints = (sourceRevision: string, producerId: string) =>
  Effect.gen(function* () {
    const changed = yield* Queue.dropping<void>(1)
    let sequence = 0
    let state: SnapshotFrom<typeof marketHintDeliveryMachine> = initialTransition(marketHintDeliveryMachine)[0]
    let cancelRetryWait: Deferred.Deferred<void> | undefined
    const step = (event: MarketHintDeliveryEvent) => {
      state = getNextSnapshot(marketHintDeliveryMachine, state, event)
      return state
    }
    return {
      changed: (reason: MarketChangedWakeup['reason']) =>
        Effect.sync(() => {
          sequence += 1
          const incoming = Object.freeze({
            schemaVersion: 'bayn.execution-wakeup.v1',
            _tag: 'MarketChanged',
            sourceRevision,
            producerId,
            sequence,
            reason,
            eventId: marketChangedEventId(producerId, sequence),
          })
          const wasWaitingRetry = state.matches('WaitingRetry')
          const next = step({ type: 'ENQUEUE', event: incoming })
          Queue.offerUnsafe(changed, undefined)
          if (wasWaitingRetry && next.matches('Queued') && cancelRetryWait !== undefined) {
            Deferred.doneUnsafe(cancelRetryWait, Exit.void)
          }
        }),
      serve: <E>(deliver: (event: MarketChangedWakeup) => Effect.Effect<void, E>) =>
        Effect.forever(
          Queue.take(changed).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                while (state.matches('Queued')) {
                  const started = step({ type: 'TAKE_NEXT' })
                  const event = started.context.active
                  if (event === undefined) continue
                  yield* Effect.gen(function* () {
                    while (state.matches('Delivering') && state.context.active === event) {
                      const result = yield* Effect.result(deliver(event))
                      if (Result.isSuccess(result)) {
                        step({ type: 'DELIVERY_SUCCEEDED' })
                        return
                      }
                      const afterFailure = step({
                        type: 'DELIVERY_FAILED',
                        retryable: !isNonRetryableError(result.failure),
                      })
                      if (!afterFailure.matches('WaitingRetry')) return
                      const waitSignal = yield* Deferred.make<void>()
                      cancelRetryWait = waitSignal
                      yield* Effect.raceFirst(
                        Effect.sleep(Duration.millis(afterFailure.context.retryDelayMs)),
                        Deferred.await(waitSignal),
                      ).pipe(
                        Effect.ensuring(
                          Effect.sync(() => {
                            if (cancelRetryWait === waitSignal) cancelRetryWait = undefined
                          }),
                        ),
                      )
                      if (state.matches('WaitingRetry') && state.context.active === event) {
                        step({ type: 'RETRY_ELAPSED' })
                      }
                    }
                  }).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (
                          (state.matches('Delivering') || state.matches('WaitingRetry')) &&
                          state.context.active === event
                        ) {
                          step({ type: 'INTERRUPTED' })
                        }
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
